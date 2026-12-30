// F08.S01.M03 Encrypted Image Attachments:
// - Metadata stripping & verification via @classrup/privacy (EXIF, GPS, XMP, IPTC, ICC, thumbnails)
// - STREAM XChaCha20-Poly1305 encryption in 64 KiB chunks (nonce = 20B prefix || uint32BE index, last-chunk AAD)
// - Relay upload slots, chunked upload, hash-verified finalize into encrypted MediaBlob, bearer-token download, delete
// - AttachmentTransportPort (classrup.comms.attachment_share/v1) for dispute evidence
import {
  appError,
  blobRefOf,
  codePointLength,
  defineCommand,
  defineErrors,
  defineEvent,
  defineQuery,
  defineRepo,
  err,
  isDecodableDid,
  ok,
  timestamp,
  uuidv7String as uuidv7,
  z,
  type AppError,
  type CommandContext,
  type QueryContext,
  type Result,
  type WriteScope,
} from '@classrup/kernel';
import {
  aeadDecrypt,
  aeadEncrypt,
  decodeBase64url,
  ed25519VerifyStrict,
  encodeBase64url,
  generateE2eeKey,
  jcs,
  publicKeyFromDid,
  sha256,
  sha256Base64url,
  type StatementSigner,
} from '@classrup/security';
import { metadata } from '@classrup/privacy';
import { resolveEffectiveThread } from '../threads/index.ts';

export const ATTACHMENT_SCHEMA = 'classrup.comms.attachment/v1';
export const ATTACHMENT_SHARE_TYPE = 'classrup.comms.attachment_share/v1';

export const ALLOWED_ATTACHMENT_MIMES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export type AttachmentMime = (typeof ALLOWED_ATTACHMENT_MIMES)[number];

export const ATTACHMENT_CHUNK_SIZE = 65_536;
export const ATTACHMENT_CHUNK_TAG_BYTES = 16;
export const ATTACHMENT_MAX_CHUNK_CIPHER_BYTES = ATTACHMENT_CHUNK_SIZE + ATTACHMENT_CHUNK_TAG_BYTES;
export const ATTACHMENT_MAX_CHUNKS = 80;
export const ATTACHMENT_MAX_PLAIN_BYTES = 5_241_600;
export const ATTACHMENT_MAX_CIPHER_BYTES = 5_242_880; // 5 MiB
export const ATTACHMENT_MAX_SOURCE_BYTES = 25 * 1024 * 1024;
export const ATTACHMENT_MAX_SIDE_PX = 4096;
export const ATTACHMENT_MAX_ALT_TEXT_CHARS = 140;
export const ATTACHMENT_SLOT_TTL_MS = 3_600_000; // 1 hour
export const ATTACHMENT_RETENTION_MS = 30 * 86_400_000; // 30 days
export const ATTACHMENT_MAX_PENDING_SLOTS = 3;
export const ATTACHMENT_DAILY_QUOTA_BYTES = 50 * 1024 * 1024; // 50 MiB
export const ATTACHMENT_DAILY_SLOT_LIMIT = 60;
const DAY_MS = 86_400_000;

export const attachmentErrors = defineErrors({
  COMMS_ATTACHMENT_TYPE_UNSUPPORTED: { status: 422, retryable: false },
  COMMS_ATTACHMENT_TOO_LARGE: { status: 413, retryable: false },
  COMMS_ATTACHMENT_QUOTA: { status: 429, retryable: true },
  COMMS_ATTACHMENT_HASH_MISMATCH: { status: 422, retryable: false },
});

const encoder = new TextEncoder();
const B64URL_20_RE = /^[A-Za-z0-9_-]{27}$/;
const B64URL_32_RE = /^[A-Za-z0-9_-]{43}$/;
const B64URL_64_RE = /^[A-Za-z0-9_-]{86}$/;
const CID_RE = /^sha256-[A-Za-z0-9_-]{43}$/;
const BLOB_REF_RE = /^blob:sha256-[A-Za-z0-9_-]{43}$/;
const RELAY_ID_RE = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;
const verifiedDid = z.string().max(128).refine(isDecodableDid, { params: { code: 'INVALID_DID_KEY' } });

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  crypto.getRandomValues(out);
  return out;
}

function chunkNonce(prefix: Uint8Array, index: number): Uint8Array {
  const nonce = new Uint8Array(24);
  nonce.set(prefix, 0);
  const dv = new DataView(nonce.buffer);
  dv.setUint32(20, index, false);
  return nonce;
}

function chunkAad(attachmentId: string, chunkCount: number, index: number): Uint8Array {
  return encoder.encode(jcs({ attachmentId, chunkCount, index, last: index === chunkCount - 1 }));
}

export function expectedCipherSizeFor(plainSize: number): { readonly chunkCount: number; readonly cipherSize: number } {
  const chunkCount = Math.ceil(plainSize / ATTACHMENT_CHUNK_SIZE);
  return { chunkCount, cipherSize: plainSize + chunkCount * ATTACHMENT_CHUNK_TAG_BYTES };
}

export interface EncryptedAttachmentStream {
  readonly key: Uint8Array;
  readonly noncePrefix: Uint8Array;
  readonly chunks: readonly Uint8Array[];
  readonly ciphertext: Uint8Array;
  readonly cipherSha256: string;
  readonly cipherSize: number;
  readonly plainSize: number;
  readonly chunkCount: number;
  readonly downloadToken: string;
  readonly downloadTokenHash: string;
}

/**
 * Encrypts processed image bytes under a STREAM XChaCha20-Poly1305 construction:
 * 64 KiB chunks, nonce = 20-byte random prefix || uint32BE(index), AAD binds attachmentId,
 * chunkCount, index, and last-chunk flag so reordering, truncation, or dropping fails authentication.
 */
export function encryptAttachmentStream(params: {
  readonly attachmentId: string;
  readonly plaintext: Uint8Array;
  readonly key?: Uint8Array;
  readonly noncePrefix?: Uint8Array;
}): Result<EncryptedAttachmentStream, AppError> {
  if (params.plaintext.length < 1 || params.plaintext.length > ATTACHMENT_MAX_PLAIN_BYTES) {
    return err(attachmentErrors.make('COMMS_ATTACHMENT_TOO_LARGE'));
  }
  const { chunkCount, cipherSize } = expectedCipherSizeFor(params.plaintext.length);
  if (chunkCount < 1 || chunkCount > ATTACHMENT_MAX_CHUNKS || cipherSize > ATTACHMENT_MAX_CIPHER_BYTES) {
    return err(attachmentErrors.make('COMMS_ATTACHMENT_TOO_LARGE'));
  }

  const key = params.key ? params.key.slice() : generateE2eeKey();
  const noncePrefix = params.noncePrefix ? params.noncePrefix.slice() : randomBytes(20);
  if (key.length !== 32 || noncePrefix.length !== 20) {
    key.fill(0);
    return err(appError('VALIDATION_FAILED'));
  }

  const chunks: Uint8Array[] = [];
  const ciphertext = new Uint8Array(cipherSize);
  let offset = 0;

  for (let i = 0; i < chunkCount; i++) {
    const start = i * ATTACHMENT_CHUNK_SIZE;
    const end = Math.min(start + ATTACHMENT_CHUNK_SIZE, params.plaintext.length);
    const slice = params.plaintext.subarray(start, end);
    const enc = aeadEncrypt(key, slice, chunkAad(params.attachmentId, chunkCount, i), chunkNonce(noncePrefix, i));
    if (!enc.ok) {
      key.fill(0);
      return enc;
    }
    chunks.push(enc.value.ciphertext);
    ciphertext.set(enc.value.ciphertext, offset);
    offset += enc.value.ciphertext.length;
  }

  const cipherDigest = encodeBase64url(sha256(ciphertext));
  const downloadToken = encodeBase64url(randomBytes(32));
  const downloadTokenHash = encodeBase64url(sha256(encoder.encode(downloadToken)));

  return ok({
    key,
    noncePrefix,
    chunks,
    ciphertext,
    cipherSha256: cipherDigest,
    cipherSize,
    plainSize: params.plaintext.length,
    chunkCount,
    downloadToken,
    downloadTokenHash,
  });
}

/**
 * Verifies ciphertext length and SHA-256 BEFORE decrypting any chunk, then decrypts every STREAM
 * chunk checking nonce index and last-chunk AAD (V10). Any tampering returns COMMS_ATTACHMENT_HASH_MISMATCH.
 */
export function decryptAttachmentStream(params: {
  readonly attachmentId: string;
  readonly ciphertext: Uint8Array;
  readonly key: Uint8Array;
  readonly noncePrefix: Uint8Array;
  readonly expectedCipherSha256: string;
  readonly expectedCipherSize: number;
  readonly chunkCount: number;
}): Result<Uint8Array, AppError> {
  if (
    params.key.length !== 32 ||
    params.noncePrefix.length !== 20 ||
    params.chunkCount < 1 ||
    params.chunkCount > ATTACHMENT_MAX_CHUNKS ||
    params.expectedCipherSize > ATTACHMENT_MAX_CIPHER_BYTES ||
    params.ciphertext.length !== params.expectedCipherSize
  ) {
    return err(attachmentErrors.make('COMMS_ATTACHMENT_HASH_MISMATCH'));
  }
  let expectedDigestBytes: Uint8Array;
  try {
    expectedDigestBytes = decodeBase64url(params.expectedCipherSha256, 32);
  } catch {
    return err(attachmentErrors.make('COMMS_ATTACHMENT_HASH_MISMATCH'));
  }
  const actualDigestBytes = sha256(params.ciphertext);
  if (!constantTimeEqual(actualDigestBytes, expectedDigestBytes)) {
    return err(attachmentErrors.make('COMMS_ATTACHMENT_HASH_MISMATCH'));
  }

  const plainParts: Uint8Array[] = [];
  let offset = 0;
  let totalPlain = 0;

  for (let i = 0; i < params.chunkCount; i++) {
    const isLast = i === params.chunkCount - 1;
    const chunkLen = isLast ? params.ciphertext.length - offset : ATTACHMENT_MAX_CHUNK_CIPHER_BYTES;
    if (chunkLen < ATTACHMENT_CHUNK_TAG_BYTES + 1 || chunkLen > ATTACHMENT_MAX_CHUNK_CIPHER_BYTES || offset + chunkLen > params.ciphertext.length) {
      return err(attachmentErrors.make('COMMS_ATTACHMENT_HASH_MISMATCH'));
    }
    const ctSlice = params.ciphertext.subarray(offset, offset + chunkLen);
    const dec = aeadDecrypt(params.key, chunkNonce(params.noncePrefix, i), ctSlice, chunkAad(params.attachmentId, params.chunkCount, i));
    if (!dec.ok) {
      return err(attachmentErrors.make('COMMS_ATTACHMENT_HASH_MISMATCH'));
    }
    plainParts.push(dec.value);
    totalPlain += dec.value.length;
    offset += chunkLen;
  }

  if (offset !== params.ciphertext.length) {
    return err(attachmentErrors.make('COMMS_ATTACHMENT_HASH_MISMATCH'));
  }

  const plaintext = new Uint8Array(totalPlain);
  let pOff = 0;
  for (const part of plainParts) {
    plaintext.set(part, pOff);
    pOff += part.length;
  }
  return ok(plaintext);
}

/** Computes an opaque relay-side threadLabelHash = HMAC-SHA256(deviceSalt, threadId) as base64url. */
export async function computeThreadLabelHash(deviceSalt: Uint8Array, threadId: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', deviceSalt.slice(), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(`classrup.comms.att.label.v1\0${threadId}`));
  return encodeBase64url(new Uint8Array(mac));
}

// ------------------------------------------------------------------ schemas & repos

export const attachmentRecordSchema = z.strictObject({
  id: uuidv7(),
  tenantId: z.string().min(1).max(128),
  threadId: z.string().min(1).max(128).optional(),
  threadLabelHash: z.string().min(1).max(128),
  uploaderDid: verifiedDid,
  messageId: z.string().min(1).max(128).optional(),
  declaredType: z.enum(ALLOWED_ATTACHMENT_MIMES),
  plainSize: z.int().min(1).max(ATTACHMENT_MAX_PLAIN_BYTES),
  cipherSize: z.int().min(17).max(ATTACHMENT_MAX_CIPHER_BYTES),
  chunkSize: z.literal(ATTACHMENT_CHUNK_SIZE),
  chunkCount: z.int().min(1).max(ATTACHMENT_MAX_CHUNKS),
  cipherSha256: z.string().regex(B64URL_32_RE),
  blobRef: z.string().regex(BLOB_REF_RE).optional(),
  downloadTokenHash: z.string().regex(B64URL_32_RE),
  altText: z.string().max(ATTACHMENT_MAX_ALT_TEXT_CHARS * 4).optional(),
  decorative: z.boolean().optional(),
  status: z.enum(['pending', 'uploaded', 'deleted', 'delete_pending', 'expired']),
  uploadExpiresAt: timestamp(),
  retainUntil: timestamp().optional(),
  createdAt: timestamp(),
  deletedAt: timestamp().optional(),
});
export type AttachmentRecord = z.output<typeof attachmentRecordSchema>;

export const attachmentRepo = defineRepo({
  type: 'comms.attachment',
  schema: attachmentRecordSchema,
  indexes: {
    thread: d => d.threadId ?? '',
    uploader: d => d.uploaderDid,
    status: d => d.status,
  },
});

// Relay-side slot table: NEVER stores threadId, object key, nonce prefix, filenames, or plaintext metadata.
export const attachmentSlotSchema = z.strictObject({
  id: uuidv7(),
  tenantId: z.string().min(1).max(128),
  threadLabelHash: z.string().min(1).max(128),
  uploaderDid: verifiedDid,
  declaredType: z.enum(ALLOWED_ATTACHMENT_MIMES),
  plainSize: z.int().min(1).max(ATTACHMENT_MAX_PLAIN_BYTES),
  cipherSize: z.int().min(17).max(ATTACHMENT_MAX_CIPHER_BYTES),
  chunkSize: z.literal(ATTACHMENT_CHUNK_SIZE),
  chunkCount: z.int().min(1).max(ATTACHMENT_MAX_CHUNKS),
  receivedChunks: z.array(z.int().min(0).max(ATTACHMENT_MAX_CHUNKS - 1)).max(ATTACHMENT_MAX_CHUNKS),
  cipherSha256: z.string().regex(B64URL_32_RE).optional(),
  blobRef: z.string().regex(BLOB_REF_RE).optional(),
  downloadTokenHash: z.string().regex(B64URL_32_RE).optional(),
  status: z.enum(['pending', 'uploaded', 'deleted', 'expired']),
  uploadExpiresAt: timestamp(),
  retainUntil: timestamp().optional(),
  createdAt: timestamp(),
  deletedAt: timestamp().optional(),
});
export type AttachmentSlotRecord = z.output<typeof attachmentSlotSchema>;

export const attachmentSlotRepo = defineRepo({
  type: 'comms.attachment_slot',
  schema: attachmentSlotSchema,
  indexes: {
    uploader: d => d.uploaderDid,
    uploaderStatus: d => `${d.uploaderDid}/${d.status}`,
    status: d => d.status,
  },
});

export const attachmentChunkRepo = defineRepo({
  type: 'comms.attachment_chunk',
  schema: z.strictObject({
    attachmentId: uuidv7(),
    index: z.int().min(0).max(ATTACHMENT_MAX_CHUNKS - 1),
    bytesB64: z.string().max(Math.ceil(ATTACHMENT_MAX_CHUNK_CIPHER_BYTES / 3) * 4 + 4),
    digest: z.string().regex(B64URL_32_RE),
  }),
  indexes: {
    attachment: d => d.attachmentId,
  },
});

// Events emitted in the uploader vault only (N17).
export const attachmentUploadedEvent = defineEvent(
  'comms.attachment.uploaded',
  1,
  'P2',
  z.strictObject({
    attachmentId: uuidv7(),
    threadId: z.string().min(1).max(128).optional(),
    uploaderId: verifiedDid,
    cipherSize: z.int().min(17).max(ATTACHMENT_MAX_CIPHER_BYTES),
    declaredType: z.enum(ALLOWED_ATTACHMENT_MIMES),
    blobRef: z.string().regex(BLOB_REF_RE),
    retainUntil: timestamp(),
  }),
);

export const attachmentDeletedEvent = defineEvent(
  'comms.attachment.deleted',
  1,
  'P2',
  z.strictObject({
    attachmentId: uuidv7(),
    threadId: z.string().min(1).max(128).optional(),
    reason: z.enum(['sender', 'message_deleted', 'delivery_abandoned', 'expiry', 'vault_wipe']),
  }),
);

// Signed statement classrup.comms.attachment_share/v1 for F09.S02.M02 AttachmentTransportPort.
export const attachmentSharePayloadSchema = z.strictObject({
  attachmentId: uuidv7(),
  relayId: z.string().regex(RELAY_ID_RE),
  cipherBlobRef: z.string().regex(BLOB_REF_RE),
  plainBlobRef: z.string().regex(BLOB_REF_RE),
  recipients: z.array(verifiedDid).min(1).max(16),
  key: z.string().regex(B64URL_32_RE),
  noncePrefix: z.string().regex(B64URL_20_RE),
  cipherSha256: z.string().regex(B64URL_32_RE),
  cipherSize: z.int().min(17).max(ATTACHMENT_MAX_CIPHER_BYTES),
  plainSize: z.int().min(1).max(ATTACHMENT_MAX_PLAIN_BYTES),
  chunkCount: z.int().min(1).max(ATTACHMENT_MAX_CHUNKS),
  declaredType: z.enum(ALLOWED_ATTACHMENT_MIMES),
  downloadToken: z.string().regex(B64URL_32_RE),
  issuedAt: timestamp(),
});
export type AttachmentSharePayload = z.output<typeof attachmentSharePayloadSchema>;

export const attachmentShareStatementSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal(ATTACHMENT_SHARE_TYPE),
  author: verifiedDid,
  payload: attachmentSharePayloadSchema,
  cid: z.string().regex(CID_RE),
  sig: z.string().regex(B64URL_64_RE),
});
export type AttachmentShareStatement = z.output<typeof attachmentShareStatementSchema>;

function shareCid(unsigned: Record<string, unknown>): string {
  return `sha256-${sha256Base64url(encoder.encode(jcs(unsigned)))}`;
}

export async function signAttachmentShare(
  signer: StatementSigner,
  payloadInput: AttachmentSharePayload,
): Promise<AttachmentShareStatement> {
  const payload = attachmentSharePayloadSchema.parse(payloadInput);
  const unsigned = { v: 1 as const, type: ATTACHMENT_SHARE_TYPE as typeof ATTACHMENT_SHARE_TYPE, author: signer.principal, payload };
  const cid = shareCid(unsigned);
  const withCid = { ...unsigned, cid };
  const sig = encodeBase64url(await signer.sign(encoder.encode(jcs(withCid))));
  return Object.freeze({ ...withCid, sig });
}

export async function verifyAttachmentShare(
  input: unknown,
  options: {
    readonly expectedRecipientDid: string;
    readonly keyFor?: (stmt: AttachmentShareStatement) => Promise<Uint8Array | undefined>;
  },
): Promise<Result<AttachmentShareStatement, AppError>> {
  const parsed = attachmentShareStatementSchema.safeParse(input);
  if (!parsed.success) return err(attachmentErrors.make('COMMS_ATTACHMENT_HASH_MISMATCH'));
  const stmt = parsed.data;
  if (!stmt.payload.recipients.includes(options.expectedRecipientDid)) {
    return err(attachmentErrors.make('COMMS_ATTACHMENT_HASH_MISMATCH'));
  }
  try {
    const { cid: _cid, sig, ...unsigned } = stmt;
    if (shareCid(unsigned) !== stmt.cid) return err(attachmentErrors.make('COMMS_ATTACHMENT_HASH_MISMATCH'));
    const pub = options.keyFor ? await options.keyFor(stmt) : publicKeyFromDid(stmt.author);
    if (!pub || pub.length !== 32) return err(attachmentErrors.make('COMMS_ATTACHMENT_HASH_MISMATCH'));
    const valid = ed25519VerifyStrict(decodeBase64url(sig, 64), encoder.encode(jcs({ ...unsigned, cid: stmt.cid })), pub);
    if (!valid) return err(attachmentErrors.make('COMMS_ATTACHMENT_HASH_MISMATCH'));
  } catch {
    return err(attachmentErrors.make('COMMS_ATTACHMENT_HASH_MISMATCH'));
  }
  return ok(stmt);
}

/** Verifies downloaded evidence attachment plaintext matches the cited plainBlobRef (V13). */
export async function verifySharedAttachmentPlaintext(
  statement: AttachmentShareStatement,
  downloadedCiphertext: Uint8Array,
): Promise<Result<Uint8Array, AppError>> {
  const p = statement.payload;
  const decrypted = decryptAttachmentStream({
    attachmentId: p.attachmentId,
    ciphertext: downloadedCiphertext,
    key: decodeBase64url(p.key, 32),
    noncePrefix: decodeBase64url(p.noncePrefix, 20),
    expectedCipherSha256: p.cipherSha256,
    expectedCipherSize: p.cipherSize,
    chunkCount: p.chunkCount,
  });
  if (!decrypted.ok) return decrypted;
  const actualRef = await blobRefOf(decrypted.value);
  if (actualRef !== p.plainBlobRef) {
    return err(attachmentErrors.make('COMMS_ATTACHMENT_HASH_MISMATCH'));
  }
  return ok(decrypted.value);
}

export interface AttachmentOptions {
  // Vault-side options
  localPrincipal?(): string;
  deviceSalt?(): Uint8Array;
  downscale?: metadata.Downscale;
  /** Optional hook to deliver signed relay delete during comms.attachment.remove. */
  sendRelayDelete?(attachmentId: string, expectedRevision: number): Promise<Result<void, AppError>>;
  /** Optional callback invoked with key material when attach encrypts an image locally (P4 in memory / message body only). */
  onAttachmentEncrypted?(descriptor: {
    readonly attachmentId: string;
    readonly key: Uint8Array;
    readonly noncePrefix: Uint8Array;
    readonly cipherSha256: string;
    readonly cipherSize: number;
    readonly plainSize: number;
    readonly chunkCount: number;
    readonly declaredType: AttachmentMime;
    readonly downloadToken: string;
    readonly altText?: string;
    readonly decorative?: boolean;
  }): void;
  // Relay-side options
  readonly relayId?: string;
  relaySigner?(): StatementSigner;
  isOperator?(did: string): boolean;
  authenticatedDeviceDid?(ctx: CommandContext | QueryContext): string | undefined;
  /** Whether relay blob storage is enabled (fail closed when false). */
  readonly blobStorageEnabled?: boolean;
}

const bytesOrB64Input = z.union([
  z.instanceof(Uint8Array),
  z.string().min(1).max(Math.ceil(ATTACHMENT_MAX_SOURCE_BYTES / 3) * 4 + 4),
]);

function toBytes(input: Uint8Array | string, maxBytes: number): Result<Uint8Array, AppError> {
  if (input instanceof Uint8Array) {
    if (input.length > maxBytes) return err(attachmentErrors.make('COMMS_ATTACHMENT_TOO_LARGE'));
    return ok(input);
  }
  try {
    const bytes = decodeBase64url(input, maxBytes);
    if (bytes.length > maxBytes) return err(attachmentErrors.make('COMMS_ATTACHMENT_TOO_LARGE'));
    return ok(bytes);
  } catch {
    return err(appError('VALIDATION_FAILED'));
  }
}

export function attachmentDefinitions(options: AttachmentOptions = {}) {
  const isLocal = (ctx: CommandContext | QueryContext): boolean => {
    const me = options.localPrincipal?.();
    return Boolean(me && ctx.actor.kind === 'user' && ctx.actor.id === me);
  };

  const relayCaller = (ctx: CommandContext | QueryContext): string | undefined =>
    options.authenticatedDeviceDid?.(ctx) ?? (ctx.actor.kind === 'user' ? ctx.actor.id : undefined);

  // ------------------------------------------------------------------ 1. comms.attachment.attach
  const attach = defineCommand({
    name: 'comms.attachment.attach',
    module: 'F08.S01.M03',
    capability: 'comms.attachment.attach',
    surface: 'vault',
    idempotent: true,
    input: z.strictObject({
      attachmentId: uuidv7(),
      threadId: z.string().min(1).max(128),
      imageBytes: bytesOrB64Input,
      altText: z.string().max(ATTACHMENT_MAX_ALT_TEXT_CHARS * 4).optional(),
      decorative: z.boolean().optional(),
      /** True when attaching evidence for a context confirmed prior to a block (N7a). */
      evidenceForConfirmedContext: z.boolean().optional(),
    }),
    async handler(ctx, input) {
      if (!isLocal(ctx) || !options.localPrincipal) return err(appError('FORBIDDEN'));
      const me = options.localPrincipal();

      // V12: altText <= 140 code points; decorative true carries no altText.
      if (input.altText !== undefined) {
        if (codePointLength(input.altText) > ATTACHMENT_MAX_ALT_TEXT_CHARS) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'altText', code: 'too_long' }] }));
        }
        if (input.decorative === true) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'altText', code: 'decorative_forbids_alt_text' }] }));
        }
      }

      // Idempotent replay on attachmentId.
      const repo = ctx.tx.repo(attachmentRepo);
      const existing = repo.get(input.attachmentId);
      if (existing) {
        if (existing.data.uploaderDid !== me || existing.data.threadId !== input.threadId) {
          return err(appError('CONFLICT_STATE'));
        }
        return ok({
          attachmentId: existing.id,
          plainSize: existing.data.plainSize,
          chunkCount: existing.data.chunkCount,
          syncState: 'local_committed' as const,
        });
      }

      // V03: thread must exist and sender is participant; active OR blocked-archived when evidence (N7a).
      const threadRow = resolveEffectiveThread(ctx.tx, input.threadId, ctx.clock.now());
      if (!threadRow || !threadRow.data.participants.some(p => p.did === me && p.leftAt === undefined)) {
        return err(appError('NOT_FOUND'));
      }
      const allowedBlockedEvidence =
        input.evidenceForConfirmedContext === true &&
        threadRow.data.status === 'archived' &&
        threadRow.data.archiveReason === 'blocked';
      if (threadRow.data.status !== 'active' && !allowedBlockedEvidence) {
        return err(appError('NOT_FOUND'));
      }

      const rawRes = toBytes(input.imageBytes, ATTACHMENT_MAX_SOURCE_BYTES);
      if (!rawRes.ok) return rawRes;

      // Run F10.S02.M03 metadata stripping & clean verification BEFORE encryption (V01, V02, V11).
      const stripped = await metadata.stripImage(rawRes.value, {
        maxSide: ATTACHMENT_MAX_SIDE_PX,
        ...(options.downscale ? { downscale: options.downscale } : {}),
      });
      if (!stripped.ok) {
        if (stripped.error.code === 'PRIVACY_METADATA_IMAGE_TOO_LARGE') {
          return err(attachmentErrors.make('COMMS_ATTACHMENT_TOO_LARGE'));
        }
        return err(attachmentErrors.make('COMMS_ATTACHMENT_TYPE_UNSUPPORTED'));
      }
      const cleanImg = stripped.value;
      if (!(ALLOWED_ATTACHMENT_MIMES as readonly string[]).includes(cleanImg.mime)) {
        return err(attachmentErrors.make('COMMS_ATTACHMENT_TYPE_UNSUPPORTED'));
      }
      if (cleanImg.bytes.length > ATTACHMENT_MAX_PLAIN_BYTES) {
        return err(attachmentErrors.make('COMMS_ATTACHMENT_TOO_LARGE'));
      }
      const cleanCheck = metadata.verifyImageClean(cleanImg.bytes);
      if (!cleanCheck.clean) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'imageBytes', code: 'residual_metadata' }] }));
      }

      const encrypted = encryptAttachmentStream({
        attachmentId: input.attachmentId,
        plaintext: cleanImg.bytes,
      });
      if (!encrypted.ok) return encrypted;

      // Hold ciphertext locally as an encrypted MediaBlob (never fills the 5 MiB outbox cap).
      const storedBlob = await ctx.tx.blobs.put(encrypted.value.ciphertext, {
        contentType: 'application/octet-stream',
        privacy: 'P2',
        encrypted: true,
      });
      if (!storedBlob.ok) {
        encrypted.value.key.fill(0);
        return storedBlob;
      }

      const salt = options.deviceSalt?.() ?? encoder.encode(me);
      const threadLabelHash = await computeThreadLabelHash(salt, threadRow.id);
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();

      const saved = repo.put(
        input.attachmentId,
        {
          id: input.attachmentId,
          tenantId: ctx.tenantId,
          threadId: threadRow.id,
          threadLabelHash,
          uploaderDid: me,
          declaredType: cleanImg.mime as AttachmentMime,
          plainSize: encrypted.value.plainSize,
          cipherSize: encrypted.value.cipherSize,
          chunkSize: ATTACHMENT_CHUNK_SIZE,
          chunkCount: encrypted.value.chunkCount,
          cipherSha256: encrypted.value.cipherSha256,
          blobRef: storedBlob.value.ref,
          downloadTokenHash: encrypted.value.downloadTokenHash,
          ...(input.altText !== undefined ? { altText: input.altText } : {}),
          ...(input.decorative !== undefined ? { decorative: input.decorative } : {}),
          status: 'pending',
          uploadExpiresAt: new Date(nowMs + ATTACHMENT_SLOT_TTL_MS).toISOString(),
          createdAt: nowIso,
        },
        { expectedRevision: 0 },
      );
      if (!saved.ok) {
        encrypted.value.key.fill(0);
        return saved;
      }

      options.onAttachmentEncrypted?.({
        attachmentId: input.attachmentId,
        key: encrypted.value.key.slice(),
        noncePrefix: encrypted.value.noncePrefix.slice(),
        cipherSha256: encrypted.value.cipherSha256,
        cipherSize: encrypted.value.cipherSize,
        plainSize: encrypted.value.plainSize,
        chunkCount: encrypted.value.chunkCount,
        declaredType: cleanImg.mime as AttachmentMime,
        downloadToken: encrypted.value.downloadToken,
        ...(input.altText !== undefined ? { altText: input.altText } : {}),
        ...(input.decorative !== undefined ? { decorative: input.decorative } : {}),
      });
      encrypted.value.key.fill(0);

      return ok({
        attachmentId: input.attachmentId,
        plainSize: encrypted.value.plainSize,
        chunkCount: encrypted.value.chunkCount,
        syncState: 'local_committed' as const,
      });
    },
  });

  // ------------------------------------------------------------------ 2. comms.attachment.remove
  const remove = defineCommand({
    name: 'comms.attachment.remove',
    module: 'F08.S01.M03',
    capability: 'comms.attachment.remove',
    surface: 'vault',
    idempotent: true,
    input: z.strictObject({
      attachmentId: uuidv7(),
      expectedRevision: z.int().min(1),
    }),
    async handler(ctx, input) {
      if (!isLocal(ctx) || !options.localPrincipal) return err(appError('FORBIDDEN'));
      const me = options.localPrincipal();
      const repo = ctx.tx.repo(attachmentRepo);
      const row = repo.get(input.attachmentId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.data.uploaderDid !== me) return err(appError('FORBIDDEN'));
      if (row.data.status === 'deleted') {
        if (row.revision === input.expectedRevision) {
          return ok({ attachmentId: row.id, revision: row.revision, status: 'deleted' as const });
        }
        return err(appError('CONFLICT_STATE'));
      }
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }

      let nextStatus: 'deleted' | 'delete_pending' = 'deleted';
      if (options.sendRelayDelete && row.data.status === 'uploaded') {
        const res = await options.sendRelayDelete(row.id, row.revision);
        if (!res.ok) {
          if (res.error.code === 'DEPENDENCY_UNAVAILABLE') {
            nextStatus = 'delete_pending';
          } else {
            return res;
          }
        }
      }

      if (row.data.blobRef) {
        ctx.tx.blobs.detach(row.data.blobRef, `comms.attachment:${row.id}`);
      }
      const { blobRef: _br, ...rest } = row.data;
      const saved = repo.put(
        row.id,
        { ...rest, status: nextStatus, deletedAt: ctx.clock.iso() },
        { expectedRevision: row.revision },
      );
      if (!saved.ok) return saved;

      ctx.emit(attachmentDeletedEvent, {
        aggregate: { type: 'attachment', id: row.id },
        revision: saved.value.revision,
        payload: {
          attachmentId: row.id,
          ...(row.data.threadId !== undefined ? { threadId: row.data.threadId } : {}),
          reason: 'sender',
        },
      });

      return ok({ attachmentId: row.id, revision: saved.value.revision, status: nextStatus });
    },
  });

  // ------------------------------------------------------------------ 3. comms.attachment.create_slot
  const createSlot = defineCommand({
    name: 'comms.attachment.create_slot',
    module: 'F08.S01.M03',
    capability: 'comms.attachment.upload',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      attachmentId: uuidv7(),
      threadLabelHash: z.string().min(1).max(128),
      declaredType: z.string().min(1).max(64),
      plainSize: z.int().min(1),
      chunkCount: z.int().min(1),
    }),
    handler(ctx, input) {
      // Fail closed if relay blob storage is disabled.
      if (options.blobStorageEnabled === false) {
        return err(appError('FEATURE_DISABLED'));
      }
      // V09: valid relay access token of a registered device required before any other check.
      const uploaderDid = relayCaller(ctx);
      if (!uploaderDid || !isDecodableDid(uploaderDid)) {
        return err(appError('UNAUTHENTICATED'));
      }

      // V01: allowed declared media types only.
      if (!(ALLOWED_ATTACHMENT_MIMES as readonly string[]).includes(input.declaredType)) {
        return err(attachmentErrors.make('COMMS_ATTACHMENT_TYPE_UNSUPPORTED'));
      }

      // V02: plainSize 1..5_241_600, chunkCount === ceil(plainSize / 65536), cipherSize <= 5 MiB.
      if (input.plainSize < 1 || input.plainSize > ATTACHMENT_MAX_PLAIN_BYTES) {
        return err(attachmentErrors.make('COMMS_ATTACHMENT_TOO_LARGE'));
      }
      const { chunkCount: expectedChunks, cipherSize } = expectedCipherSizeFor(input.plainSize);
      if (input.chunkCount !== expectedChunks || cipherSize > ATTACHMENT_MAX_CIPHER_BYTES) {
        return err(attachmentErrors.make('COMMS_ATTACHMENT_TOO_LARGE'));
      }

      const repo = ctx.tx.repo(attachmentSlotRepo);
      const existing = repo.get(input.attachmentId);
      if (existing) {
        if (existing.data.uploaderDid !== uploaderDid) return err(appError('FORBIDDEN'));
        return ok({
          attachmentId: existing.id,
          uploadExpiresAt: existing.data.uploadExpiresAt,
          chunkSize: ATTACHMENT_CHUNK_SIZE,
        });
      }

      // V04 & V08: < 3 pending slots, < 50 MiB in 24h, <= 60 slots in 24h per device.
      const uploaderPage = repo.query({ where: { uploader: uploaderDid }, limit: 500 });
      if (!uploaderPage.ok) return uploaderPage;
      const nowMs = ctx.clock.now();
      let pendingCount = 0;
      let slotsLast24h = 0;
      let bytesLast24h = 0;
      for (const row of uploaderPage.value.items) {
        const createdMs = Date.parse(row.data.createdAt);
        const expiresMs = Date.parse(row.data.uploadExpiresAt);
        if (row.data.status === 'pending' && expiresMs > nowMs) {
          pendingCount += 1;
        }
        if (nowMs - createdMs < DAY_MS) {
          slotsLast24h += 1;
          if (row.data.status === 'uploaded' || (row.data.status === 'pending' && expiresMs > nowMs)) {
            bytesLast24h += row.data.cipherSize;
          }
        }
      }
      if (slotsLast24h >= ATTACHMENT_DAILY_SLOT_LIMIT) {
        return err(appError('RATE_LIMITED', { retryAfterMs: DAY_MS }));
      }
      if (pendingCount >= ATTACHMENT_MAX_PENDING_SLOTS || bytesLast24h + cipherSize > ATTACHMENT_DAILY_QUOTA_BYTES) {
        return err(attachmentErrors.make('COMMS_ATTACHMENT_QUOTA', { retryAfterMs: ATTACHMENT_SLOT_TTL_MS }));
      }

      const nowIso = ctx.clock.iso();
      const uploadExpiresAt = new Date(nowMs + ATTACHMENT_SLOT_TTL_MS).toISOString();
      const saved = repo.put(
        input.attachmentId,
        {
          id: input.attachmentId,
          tenantId: ctx.tenantId,
          threadLabelHash: input.threadLabelHash,
          uploaderDid,
          declaredType: input.declaredType as AttachmentMime,
          plainSize: input.plainSize,
          cipherSize,
          chunkSize: ATTACHMENT_CHUNK_SIZE,
          chunkCount: input.chunkCount,
          receivedChunks: [],
          status: 'pending',
          uploadExpiresAt,
          createdAt: nowIso,
        },
        { expectedRevision: 0 },
      );
      if (!saved.ok) return saved;

      return ok({
        attachmentId: input.attachmentId,
        uploadExpiresAt,
        chunkSize: ATTACHMENT_CHUNK_SIZE,
      });
    },
  });

  // ------------------------------------------------------------------ 4. comms.attachment.put_chunk
  const putChunk = defineCommand({
    name: 'comms.attachment.put_chunk',
    module: 'F08.S01.M03',
    capability: 'comms.attachment.upload',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      attachmentId: uuidv7(),
      index: z.int().min(0).max(ATTACHMENT_MAX_CHUNKS - 1),
      bytes: bytesOrB64Input,
    }),
    handler(ctx, input) {
      const uploaderDid = relayCaller(ctx);
      if (!uploaderDid) return err(appError('UNAUTHENTICATED'));

      const sRepo = ctx.tx.repo(attachmentSlotRepo);
      const slot = sRepo.get(input.attachmentId);
      if (!slot) return err(appError('NOT_FOUND'));
      if (slot.data.uploaderDid !== uploaderDid) return err(appError('FORBIDDEN'));
      if (slot.data.status !== 'pending') return err(appError('CONFLICT_STATE'));

      // V07: slot must not be expired.
      if (ctx.clock.now() >= Date.parse(slot.data.uploadExpiresAt)) {
        return err(appError('EXPIRED'));
      }

      // V05: index in range and exact chunk ciphertext length.
      if (input.index < 0 || input.index >= slot.data.chunkCount) {
        return err(appError('VALIDATION_FAILED'));
      }
      const bytesRes = toBytes(input.bytes, ATTACHMENT_MAX_CHUNK_CIPHER_BYTES);
      if (!bytesRes.ok) return err(appError('VALIDATION_FAILED'));
      const chunkBytes = bytesRes.value;
      const isLast = input.index === slot.data.chunkCount - 1;
      if (!isLast && chunkBytes.length !== ATTACHMENT_MAX_CHUNK_CIPHER_BYTES) {
        return err(appError('VALIDATION_FAILED'));
      }
      if (isLast && (chunkBytes.length < ATTACHMENT_CHUNK_TAG_BYTES + 1 || chunkBytes.length > ATTACHMENT_MAX_CHUNK_CIPHER_BYTES)) {
        return err(appError('VALIDATION_FAILED'));
      }

      const digest = encodeBase64url(sha256(chunkBytes));
      const chunkId = `${slot.id}/${input.index}`;
      const cRepo = ctx.tx.repo(attachmentChunkRepo);
      const existingChunk = cRepo.get(chunkId);
      if (existingChunk) {
        // Idempotent on identical bytes; conflicting repeat refused.
        if (existingChunk.data.digest !== digest) {
          return err(appError('CONFLICT_STATE'));
        }
        return ok({ attachmentId: slot.id, index: input.index, received: slot.data.receivedChunks.length });
      }

      const savedChunk = cRepo.put(
        chunkId,
        {
          attachmentId: slot.id,
          index: input.index,
          bytesB64: encodeBase64url(chunkBytes),
          digest,
        },
        { expectedRevision: 0 },
      );
      if (!savedChunk.ok) return savedChunk;

      const receivedChunks = [...new Set([...slot.data.receivedChunks, input.index])].sort((a, b) => a - b);
      const savedSlot = sRepo.put(
        slot.id,
        { ...slot.data, receivedChunks },
        { expectedRevision: slot.revision },
      );
      if (!savedSlot.ok) return savedSlot;

      return ok({ attachmentId: slot.id, index: input.index, received: receivedChunks.length });
    },
  });

  // ------------------------------------------------------------------ 5. comms.attachment.finalize
  const finalize = defineCommand({
    name: 'comms.attachment.finalize',
    module: 'F08.S01.M03',
    capability: 'comms.attachment.upload',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      attachmentId: uuidv7(),
      cipherSha256: z.string().regex(B64URL_32_RE),
      downloadTokenHash: z.string().regex(B64URL_32_RE),
      expectedRevision: z.int().min(1),
    }),
    async handler(ctx, input) {
      const uploaderDid = relayCaller(ctx);
      if (!uploaderDid) return err(appError('UNAUTHENTICATED'));

      const sRepo = ctx.tx.repo(attachmentSlotRepo);
      const slot = sRepo.get(input.attachmentId);
      if (!slot) return err(appError('NOT_FOUND'));
      if (slot.data.uploaderDid !== uploaderDid) return err(appError('FORBIDDEN'));

      // Idempotent replay when already finalized with same hash.
      if (slot.data.status === 'uploaded') {
        if (slot.data.cipherSha256 === input.cipherSha256 && slot.data.blobRef && slot.data.retainUntil) {
          const relaySig = options.relaySigner
            ? encodeBase64url(
                await options.relaySigner().sign(
                  encoder.encode(
                    jcs({
                      attachmentId: slot.id,
                      blobRef: slot.data.blobRef,
                      cipherSha256: slot.data.cipherSha256,
                      retainUntil: slot.data.retainUntil,
                    }),
                  ),
                ),
              )
            : encodeBase64url(new Uint8Array(64));
          return ok({
            attachmentId: slot.id,
            revision: slot.revision,
            cipherSize: slot.data.cipherSize,
            blobRef: slot.data.blobRef,
            retainUntil: slot.data.retainUntil,
            relaySig,
          });
        }
        return err(appError('CONFLICT_STATE'));
      }
      if (slot.data.status !== 'pending') return err(appError('CONFLICT_STATE'));
      if (ctx.clock.now() >= Date.parse(slot.data.uploadExpiresAt)) {
        return err(appError('EXPIRED'));
      }
      if (slot.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: slot.revision } }));
      }

      // Assemble all chunks in order and verify total length & SHA-256 (V06).
      const cRepo = ctx.tx.repo(attachmentChunkRepo);
      const parts: Uint8Array[] = [];
      let totalLen = 0;
      for (let i = 0; i < slot.data.chunkCount; i++) {
        const chunk = cRepo.get(`${slot.id}/${i}`);
        if (!chunk) return err(attachmentErrors.make('COMMS_ATTACHMENT_HASH_MISMATCH'));
        const bytes = decodeBase64url(chunk.data.bytesB64, ATTACHMENT_MAX_CHUNK_CIPHER_BYTES);
        parts.push(bytes);
        totalLen += bytes.length;
      }
      if (totalLen !== slot.data.cipherSize) {
        return err(attachmentErrors.make('COMMS_ATTACHMENT_HASH_MISMATCH'));
      }
      const fullCiphertext = new Uint8Array(totalLen);
      let off = 0;
      for (const part of parts) {
        fullCiphertext.set(part, off);
        off += part.length;
      }
      const actualDigest = sha256(fullCiphertext);
      const expectedDigest = decodeBase64url(input.cipherSha256, 32);
      if (!constantTimeEqual(actualDigest, expectedDigest)) {
        return err(attachmentErrors.make('COMMS_ATTACHMENT_HASH_MISMATCH'));
      }

      // Store ciphertext as encrypted F15.S02.M03 MediaBlob.
      const storedBlob = await ctx.tx.blobs.put(fullCiphertext, {
        contentType: 'application/octet-stream',
        privacy: 'P2',
        encrypted: true,
      });
      if (!storedBlob.ok) return storedBlob;
      const attachHolder = ctx.tx.blobs.attach(storedBlob.value.ref, `comms.attachment_slot:${slot.id}`);
      if (!attachHolder.ok) return attachHolder;

      // Erase temporary chunk rows.
      for (let i = 0; i < slot.data.chunkCount; i++) {
        const ch = cRepo.get(`${slot.id}/${i}`);
        if (ch) cRepo.remove(ch.id, { expectedRevision: ch.revision });
      }

      const retainUntil = new Date(ctx.clock.now() + ATTACHMENT_RETENTION_MS).toISOString();
      const saved = sRepo.put(
        slot.id,
        {
          ...slot.data,
          cipherSha256: input.cipherSha256,
          blobRef: storedBlob.value.ref,
          downloadTokenHash: input.downloadTokenHash,
          status: 'uploaded',
          retainUntil,
        },
        { expectedRevision: slot.revision },
      );
      if (!saved.ok) return saved;

      const relaySig = options.relaySigner
        ? encodeBase64url(
            await options.relaySigner().sign(
              encoder.encode(
                jcs({
                  attachmentId: slot.id,
                  blobRef: storedBlob.value.ref,
                  cipherSha256: input.cipherSha256,
                  retainUntil,
                }),
              ),
            ),
          )
        : encodeBase64url(new Uint8Array(64));

      return ok({
        attachmentId: slot.id,
        revision: saved.value.revision,
        cipherSize: slot.data.cipherSize,
        blobRef: storedBlob.value.ref,
        retainUntil,
        relaySig,
      });
    },
  });

  // ------------------------------------------------------------------ 6. comms.attachment.delete
  const deleteAttachment = defineCommand({
    name: 'comms.attachment.delete',
    module: 'F08.S01.M03',
    capability: 'comms.attachment.delete',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      attachmentId: uuidv7(),
      expectedRevision: z.int().min(1),
    }),
    async handler(ctx, input) {
      const caller = relayCaller(ctx);
      if (!caller) return err(appError('UNAUTHENTICATED'));

      const sRepo = ctx.tx.repo(attachmentSlotRepo);
      const slot = sRepo.get(input.attachmentId);
      if (!slot) return err(appError('NOT_FOUND'));
      if (slot.data.uploaderDid !== caller && !(options.isOperator?.(caller) ?? false)) {
        return err(appError('FORBIDDEN'));
      }
      if (slot.data.status === 'deleted') {
        const deletedAt = slot.data.deletedAt ?? ctx.clock.iso();
        const relaySig = options.relaySigner
          ? encodeBase64url(await options.relaySigner().sign(encoder.encode(jcs({ attachmentId: slot.id, deletedAt }))))
          : encodeBase64url(new Uint8Array(64));
        return ok({ attachmentId: slot.id, revision: slot.revision, deletedAt, relaySig });
      }
      if (slot.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: slot.revision } }));
      }

      // Detach/delete blob from relay's live store and clear any pending chunks.
      if (slot.data.blobRef) {
        ctx.tx.blobs.detach(slot.data.blobRef, `comms.attachment_slot:${slot.id}`);
      }
      const cRepo = ctx.tx.repo(attachmentChunkRepo);
      for (let i = 0; i < slot.data.chunkCount; i++) {
        const ch = cRepo.get(`${slot.id}/${i}`);
        if (ch) cRepo.remove(ch.id, { expectedRevision: ch.revision });
      }

      const deletedAt = ctx.clock.iso();
      const { blobRef: _br, ...rest } = slot.data;
      const saved = sRepo.put(
        slot.id,
        { ...rest, status: 'deleted', deletedAt },
        { expectedRevision: slot.revision },
      );
      if (!saved.ok) return saved;

      const relaySig = options.relaySigner
        ? encodeBase64url(await options.relaySigner().sign(encoder.encode(jcs({ attachmentId: slot.id, deletedAt }))))
        : encodeBase64url(new Uint8Array(64));

      return ok({ attachmentId: slot.id, revision: saved.value.revision, deletedAt, relaySig });
    },
  });

  // ------------------------------------------------------------------ 7. comms.attachment.download
  const download = defineQuery({
    name: 'comms.attachment.download',
    module: 'F08.S01.M03',
    capability: 'comms.attachment.read',
    surface: 'relay',
    auth: 'public',
    input: z.strictObject({
      attachmentId: uuidv7(),
      downloadToken: z.string().min(1).max(256),
      range: z
        .strictObject({
          startChunk: z.int().min(0).max(ATTACHMENT_MAX_CHUNKS - 1),
          endChunk: z.int().min(0).max(ATTACHMENT_MAX_CHUNKS - 1),
        })
        .optional(),
    }),
    handler(ctx, input) {
      const slot = ctx.tx.repo(attachmentSlotRepo).get(input.attachmentId);
      if (!slot || slot.data.status !== 'uploaded' || !slot.data.blobRef || !slot.data.downloadTokenHash || !slot.data.cipherSha256) {
        return err(appError('NOT_FOUND'));
      }
      if (slot.data.retainUntil && ctx.clock.now() >= Date.parse(slot.data.retainUntil)) {
        return err(appError('NOT_FOUND'));
      }

      // Constant-time verification of bearer download token against stored SHA-256 hash; wrong tokens return NOT_FOUND.
      const presentedHash = sha256(encoder.encode(input.downloadToken));
      let storedHash: Uint8Array;
      try {
        storedHash = decodeBase64url(slot.data.downloadTokenHash, 32);
      } catch {
        return err(appError('NOT_FOUND'));
      }
      if (!constantTimeEqual(presentedHash, storedHash)) {
        return err(appError('NOT_FOUND'));
      }

      const blob = ctx.tx.blobs.get(slot.data.blobRef);
      if (!blob) return err(appError('NOT_FOUND'));

      let bytes = blob.bytes;
      if (input.range) {
        if (input.range.startChunk > input.range.endChunk || input.range.endChunk >= slot.data.chunkCount) {
          return err(appError('VALIDATION_FAILED'));
        }
        const startByte = input.range.startChunk * ATTACHMENT_MAX_CHUNK_CIPHER_BYTES;
        const endByte = Math.min(bytes.length, (input.range.endChunk + 1) * ATTACHMENT_MAX_CHUNK_CIPHER_BYTES);
        bytes = bytes.subarray(startByte, endByte);
      }

      return ok({
        contentType: 'application/octet-stream' as const,
        etag: slot.data.cipherSha256,
        cipherSize: slot.data.cipherSize,
        chunkCount: slot.data.chunkCount,
        bytes,
      });
    },
  });

  return {
    attach,
    remove,
    createSlot,
    putChunk,
    finalize,
    delete: deleteAttachment,
    download,
    all: [attach, remove, createSlot, putChunk, finalize, deleteAttachment, download] as const,
  };
}

/** Relay sweep: expires pending slots past uploadExpiresAt (1h) and deletes uploaded blobs past retainUntil (30d). */
export function sweepRelayAttachments(
  tx: WriteScope,
  nowMs: number,
): Result<{ readonly expiredSlots: number; readonly expiredBlobs: number }, AppError> {
  const sRepo = tx.repo(attachmentSlotRepo);
  const cRepo = tx.repo(attachmentChunkRepo);
  const page = sRepo.query({ limit: 500 });
  if (!page.ok) return page;
  let expiredSlots = 0;
  let expiredBlobs = 0;
  const nowIso = new Date(nowMs).toISOString();

  for (const row of page.value.items) {
    if (row.data.status === 'pending' && nowMs >= Date.parse(row.data.uploadExpiresAt)) {
      for (let i = 0; i < row.data.chunkCount; i++) {
        const ch = cRepo.get(`${row.id}/${i}`);
        if (ch) cRepo.remove(ch.id, { expectedRevision: ch.revision });
      }
      const saved = sRepo.put(row.id, { ...row.data, status: 'expired' }, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      expiredSlots += 1;
    } else if (row.data.status === 'uploaded' && row.data.retainUntil && nowMs >= Date.parse(row.data.retainUntil)) {
      if (row.data.blobRef) {
        tx.blobs.detach(row.data.blobRef, `comms.attachment_slot:${row.id}`);
      }
      const { blobRef: _br, ...rest } = row.data;
      const saved = sRepo.put(row.id, { ...rest, status: 'deleted', deletedAt: nowIso }, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      expiredBlobs += 1;
    }
  }
  return ok({ expiredSlots, expiredBlobs });
}
