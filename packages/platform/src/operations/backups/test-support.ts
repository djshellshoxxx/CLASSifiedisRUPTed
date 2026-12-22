// Test fixtures for the F15.S03.M02 backup policy core. Not part of the public API and never imported by production code.
// Uses WebCrypto only (no node: imports). Keys are generated at run time: no key material is ever committed to the repository.
import { backupKeyFingerprint, sha256HexBytes } from './digest.ts';
import { CHUNK_BYTES, ENCRYPTION_ALGORITHM, GCM_TAG_BYTES, SALT_BYTES, type BackupKind } from './schema.ts';
import type { ArtifactDescriptor, ArtifactSinkPort } from './guard.ts';
import { ok, type AppError, type Result } from '@classrup/kernel';

const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();
const buf = (b: Uint8Array): BufferSource => b as unknown as BufferSource;

export function randomBytes(n: number): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(n));
}
/** A fresh 32-byte operator backup key (never persisted). */
export const makeBackupKey = (): Uint8Array => randomBytes(32);

export function toBase64Url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

/** Per-artifact key: HKDF-SHA256(backupKey, salt, info = "classrup-backup:v1:" + backupId). */
async function deriveArtifactKey(backupKey: Uint8Array, salt: Uint8Array, backupId: string): Promise<CryptoKey> {
  const base = await subtle.importKey('raw', buf(backupKey), 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: buf(salt), info: buf(enc.encode(`classrup-backup:v1:${backupId}`)) }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
const nonceOf = (index: number): Uint8Array => {
  const n = new Uint8Array(12);
  new DataView(n.buffer).setUint32(8, index, false);
  return n;
};
const aadOf = (backupId: string, index: number, final: boolean): Uint8Array => {
  const id = enc.encode(backupId);
  const out = new Uint8Array(id.length + 5);
  out.set(id);
  new DataView(out.buffer).setUint32(id.length, index, false);
  out[id.length + 4] = final ? 1 : 0;
  return out;
};

export interface SealedFixture {
  readonly descriptor: ArtifactDescriptor;
  readonly chunks: readonly Uint8Array[];
  readonly salt: Uint8Array;
}

/** Real AES-256-GCM chunked encryption per the spec: 1 MiB chunks, 96-bit chunk-counter nonce, AAD backupId || chunkIndex || finalFlag. */
export async function sealArtifact(args: { key: Uint8Array; backupId: string; kind?: BackupKind; plain: Uint8Array; salt?: Uint8Array }): Promise<SealedFixture> {
  const salt = args.salt ?? randomBytes(SALT_BYTES);
  const key = await deriveArtifactKey(args.key, salt, args.backupId);
  const total = Math.max(1, Math.ceil(args.plain.length / CHUNK_BYTES));
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < total; i += 1) {
    const part = args.plain.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES);
    const ct = await subtle.encrypt({ name: 'AES-GCM', iv: buf(nonceOf(i)), additionalData: buf(aadOf(args.backupId, i, i === total - 1)), tagLength: GCM_TAG_BYTES * 8 }, key, buf(part));
    chunks.push(new Uint8Array(ct));
  }
  const sizeBytes = chunks.reduce((n, c) => n + c.length, 0);
  return {
    salt,
    chunks,
    descriptor: {
      backupId: args.backupId,
      kind: args.kind ?? 'full',
      plainBytes: args.plain.length,
      sizeBytes,
      encryption: { algorithm: ENCRYPTION_ALGORITHM, salt: toBase64Url(salt), keyFingerprint: await backupKeyFingerprint(args.key), chunkBytes: CHUNK_BYTES },
    },
  };
}

/** Decrypts a sealed fixture; returns undefined when any chunk fails authentication (wrong key, splice, reorder, truncation). */
export async function openArtifact(args: { key: Uint8Array; backupId: string; salt: Uint8Array; chunks: readonly Uint8Array[] }): Promise<Uint8Array | undefined> {
  const key = await deriveArtifactKey(args.key, args.salt, args.backupId);
  const parts: Uint8Array[] = [];
  try {
    for (let i = 0; i < args.chunks.length; i += 1) {
      const pt = await subtle.decrypt({ name: 'AES-GCM', iv: buf(nonceOf(i)), additionalData: buf(aadOf(args.backupId, i, i === args.chunks.length - 1)), tagLength: GCM_TAG_BYTES * 8 }, key, buf(args.chunks[i]!));
      parts.push(new Uint8Array(pt));
    }
  } catch {
    return undefined;
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

export async function* asyncChunks(chunks: readonly Uint8Array[]): AsyncGenerator<Uint8Array> {
  for (const c of chunks) yield c;
}

/** Deterministic pseudo-random plaintext of a given size (a stand-in for a database image). */
export function syntheticDatabase(bytes: number, seed = 1): Uint8Array {
  const out = new Uint8Array(bytes);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < bytes; i += 1) {
    x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
    out[i] = x & 0xff;
  }
  return out;
}
export { sha256HexBytes };

export interface MemorySink extends ArtifactSinkPort {
  /** Artifacts that were fully written (the .partial name was renamed into place). */
  readonly committed: Map<string, Uint8Array>;
  /** put() calls started, including refused or aborted ones. */
  readonly puts: string[];
}
/** Sink with the production contract: bytes become visible only if the whole stream completes; an aborted stream leaves nothing. */
export function memorySink(): MemorySink {
  const committed = new Map<string, Uint8Array>();
  const puts: string[] = [];
  return {
    committed,
    puts,
    async put(descriptor, chunks): Promise<Result<void, AppError>> {
      puts.push(descriptor.backupId);
      const parts: Uint8Array[] = [];
      for await (const c of chunks) parts.push(c);
      const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let at = 0;
      for (const p of parts) { out.set(p, at); at += p.length; }
      committed.set(descriptor.backupId, out);
      return ok();
    },
  };
}
