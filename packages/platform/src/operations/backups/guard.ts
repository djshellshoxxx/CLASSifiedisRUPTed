// F15.S03.M02 encrypted-at-rest guard (CTR-IOX-001 IOX-3 "encrypted at rest (operator-supplied key, never in repo)").
// The artifact sink the relay writes backups through is wrapped so that a plaintext artifact is never written: the descriptor
// must declare AES-256-GCM with a per-artifact salt and the fingerprint of the operator key, the byte stream must look like
// ciphertext (no SQLite or WAL signature, no readable text, no low-entropy pattern) and follow the 1 MiB chunk geometry. The key
// itself comes from a port, is never read here and never appears in a descriptor, record or error.
import { appError, err, isUuidV7, ok, strictObject, z, type AppError, type Result } from '@classrup/kernel';
import {
  BACKUP_KINDS,
  CHUNK_BYTES,
  ENCRYPTION_ALGORITHM,
  GCM_TAG_BYTES,
  backupErrors,
  isKeyFingerprint,
  type BackupKind,
} from './schema.ts';

/** Supplies the fingerprint of the operator key (RELAY_BACKUP_KEY_FILE). undefined means the key is missing or unreadable. */
export interface BackupKeyPort {
  fingerprint(): Promise<string | undefined> | string | undefined;
}

export interface ArtifactDescriptor {
  readonly backupId: string;
  readonly kind: BackupKind;
  /** Size of the plaintext before encryption. */
  readonly plainBytes: number;
  /** Size of the encrypted artifact: plaintext plus one 16-byte tag per chunk. */
  readonly sizeBytes: number;
  readonly encryption: {
    readonly algorithm: typeof ENCRYPTION_ALGORITHM;
    /** base64url of the 32 random bytes the per-artifact key is derived with. */
    readonly salt: string;
    readonly keyFingerprint: string;
    readonly chunkBytes: number;
  };
}

/**
 * Where encrypted artifacts go. put() must write to a .partial name, fsync and rename only after the stream completed; a stream
 * that throws must leave nothing visible. IO failures are returned as values.
 */
export interface ArtifactSinkPort {
  put(descriptor: ArtifactDescriptor, chunks: AsyncIterable<Uint8Array>): Promise<Result<void, AppError>>;
}

// base64url without padding: 32 bytes are 43 characters whose last character carries only 4 payload bits.
const SALT_RE = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const descriptorSchema = strictObject({
  backupId: z.string().refine((v): boolean => isUuidV7(v)),
  kind: z.enum(BACKUP_KINDS),
  plainBytes: z.int().min(0),
  sizeBytes: z.int().min(1),
  encryption: strictObject({
    algorithm: z.literal(ENCRYPTION_ALGORITHM),
    salt: z.string().regex(SALT_RE),
    keyFingerprint: z.string().refine(isKeyFingerprint),
    chunkBytes: z.literal(CHUNK_BYTES),
  }),
});

/** Encrypted size of a plaintext of the given length: one tag per 1 MiB chunk, at least one (final) chunk. */
export function expectedCipherBytes(plainBytes: number): number {
  return plainBytes + GCM_TAG_BYTES * Math.max(1, Math.ceil(plainBytes / CHUNK_BYTES));
}

export type PlaintextSignature = 'sqlite' | 'wal' | 'text' | 'low_entropy';
const SQLITE_MAGIC = [...'SQLite format 3'].map((c) => c.charCodeAt(0)).concat(0);

/**
 * Defense in depth against an adapter that claims encryption but streams plaintext. Real AES-GCM output is indistinguishable from
 * random bytes, so none of these tests can fire on it in practice (16-byte, 64-byte and entropy tests; the 4-byte WAL magic has
 * a 2^-31 chance, which only costs one retried run because the next artifact has a fresh salt).
 */
export function detectPlaintext(head: Uint8Array): PlaintextSignature | undefined {
  if (head.length >= SQLITE_MAGIC.length && SQLITE_MAGIC.every((b, i) => head[i] === b)) return 'sqlite';
  if (head.length >= 4 && head[0] === 0x37 && head[1] === 0x7f && head[2] === 0x06 && (head[3] === 0x82 || head[3] === 0x83)) return 'wal';
  if (head.length >= 32) {
    const sample = head.subarray(0, 64);
    if (sample.every((b) => b === 0x09 || b === 0x0a || b === 0x0d || (b >= 0x20 && b <= 0x7e))) return 'text';
  }
  if (head.length >= 512) {
    const sample = head.subarray(0, 4096);
    const counts = new Array<number>(256).fill(0);
    for (const b of sample) counts[b] = (counts[b] ?? 0) + 1;
    let entropy = 0;
    for (const c of counts) if (c > 0) entropy -= (c / sample.length) * Math.log2(c / sample.length);
    if (entropy < 7.0) return 'low_entropy';
  }
  return undefined;
}

const verifyFailed = (reason: string, extra: Record<string, unknown> = {}) => err(backupErrors.make('PLATFORM_BACKUP_VERIFY_FAILED', { params: { reason, ...extra } }));

/**
 * Structural check of an artifact before anything is written. Order: key available (V01), declared as AES-256-GCM, descriptor
 * well formed and free of unknown fields (so no key material can ride along), key fingerprint equals the operator key (V04),
 * size fits the chunk geometry, first bytes do not look like plaintext. Fails closed on any doubt.
 */
export function checkEncryptedAtRest(descriptor: unknown, head: Uint8Array, keyFingerprint: string | undefined): Result<ArtifactDescriptor, AppError> {
  if (!isKeyFingerprint(keyFingerprint)) return err(backupErrors.make('PLATFORM_BACKUP_CONFIG_INVALID', { params: { reason: 'key_unavailable' } }));
  const enc = typeof descriptor === 'object' && descriptor !== null ? (descriptor as { encryption?: unknown }).encryption : undefined;
  if (typeof enc !== 'object' || enc === null || (enc as { algorithm?: unknown }).algorithm !== ENCRYPTION_ALGORITHM) return verifyFailed('not_encrypted');
  const parsed = descriptorSchema.safeParse(descriptor);
  // only paths and issue codes are reported, never values
  if (!parsed.success) return verifyFailed('descriptor_invalid', { fields: parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}:${i.code}`) });
  const d = parsed.data as ArtifactDescriptor;
  if (d.encryption.keyFingerprint !== keyFingerprint) return err(backupErrors.make('PLATFORM_BACKUP_DECRYPT_FAILED', { params: { reason: 'key_fingerprint_mismatch' } }));
  if (d.sizeBytes !== expectedCipherBytes(d.plainBytes)) return verifyFailed('size_mismatch');
  const signature = detectPlaintext(head);
  if (signature) return verifyFailed('plaintext_detected', { signature });
  return ok(d);
}

class GuardViolation extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.name = 'GuardViolation';
    this.reason = reason;
  }
}

/**
 * Wraps a sink so that only structurally encrypted artifacts reach it. A refused artifact never starts a write; a stream that
 * breaks the chunk geometry (short or oversized chunk, missing or truncated final chunk, total different from the declared size)
 * is aborted by throwing into the sink's iteration, which by the port contract leaves no visible artifact.
 */
export function guardArtifactSink(inner: ArtifactSinkPort, key: BackupKeyPort): ArtifactSinkPort {
  return {
    async put(descriptor, chunks) {
      let fingerprint: string | undefined;
      try {
        fingerprint = await key.fingerprint();
      } catch {
        fingerprint = undefined; // the adapter error can carry file paths; it is not reported
      }
      const iterator = chunks[Symbol.asyncIterator]();
      let violation: GuardViolation | undefined;
      try {
        const first = await iterator.next();
        if (first.done) {
          const header = checkEncryptedAtRest(descriptor, new Uint8Array(0), fingerprint);
          return header.ok ? verifyFailed('empty_artifact') : header;
        }
        const checked = checkEncryptedAtRest(descriptor, first.value, fingerprint);
        if (!checked.ok) return checked;
        const fullChunk = CHUNK_BYTES + GCM_TAG_BYTES;
        const verified = async function* (): AsyncGenerator<Uint8Array> {
          let held = first.value;
          let total = 0;
          for (;;) {
            const next = await iterator.next();
            if (next.done) break;
            if (held.length !== fullChunk) throw new GuardViolation('chunk_size');
            total += held.length;
            yield held;
            held = next.value;
          }
          if (held.length < GCM_TAG_BYTES || held.length > fullChunk) throw new GuardViolation('chunk_size');
          total += held.length;
          if (total !== checked.value.sizeBytes) throw new GuardViolation('size_mismatch');
          yield held;
        };
        const stream = verified();
        const result = await inner.put(checked.value, {
          [Symbol.asyncIterator]: () => ({
            next: async () => {
              try {
                return await stream.next();
              } catch (e) {
                if (e instanceof GuardViolation) violation = e;
                throw e;
              }
            },
            return: async () => stream.return(undefined),
          }),
        });
        // a sink that swallowed the abort must not turn a refused artifact into a success
        return violation ? verifyFailed(violation.reason) : result;
      } catch (e) {
        if (e instanceof GuardViolation) return verifyFailed(e.reason);
        return err(appError('INTERNAL', { params: { reason: 'sink_failed' } }));
      } finally {
        await iterator.return?.().catch(() => undefined);
      }
    },
  };
}
