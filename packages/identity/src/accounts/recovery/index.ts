import { appError, defineErrors, err, isUuidV7, ok, timestamp, z, type AppError, type Result, decodableDid } from '@classrup/kernel';
import { metadata } from '@classrup/privacy';
import {
  decodeBase64url,
  ed25519VerifyStrict,
  encodeBase64url,
  jcs,
  publicKeyFromDid,
  sha256,
  sha256Base64url,
  type StatementSigner,
} from '@classrup/security';

export const RECOVERY_KIT_TYPE = 'classrup.identity.recovery_kit/v1';
export const RECOVERY_NOTICE_PREFIX = 'classrup-recovery-notice:v1';
export const RECOVERY_DISPUTE_PREFIX = 'classrup-recovery-dispute:v1';
export const RECOVERY_WINDOW_MS = 72 * 3_600_000;
export const CONTESTED_WINDOW_MS = 7 * 86_400_000;
export const REQUIRED_SCRYPT_N = 131072;
export const REQUIRED_SCRYPT_R = 8;
export const REQUIRED_SCRYPT_P = 1;
export const SALT_BYTES = 16;
export const NONCE_BYTES = 24;
export const MAX_ACTIVE_DEVICE_KEYS = 10;
export const MAX_DISPUTES = 8;
export const RECOVERY_BACKOFF_FAILURES = 5;
export const RECOVERY_BACKOFF_BASE_MS = 60_000;
export const RECOVERY_BACKOFF_MAX_MS = 900_000;
const HOUR_MS = 3_600_000;

export const recoveryErrors = defineErrors({
  IDENTITY_KIT_PARAMS_INVALID: { status: 422, retryable: false },
  IDENTITY_KIT_WORDS_INVALID: { status: 422, retryable: false },
  IDENTITY_KIT_CORRUPT: { status: 422, retryable: false },
  IDENTITY_RECOVERY_WINDOW_OPEN: { status: 409, retryable: true },
  IDENTITY_RECOVERY_STATEMENT_INVALID: { status: 422, retryable: false },
  IDENTITY_DEVICE_LIMIT: { status: 409, retryable: false },
});

const encoder = new TextEncoder();
const CID_RE = /^sha256-[A-Za-z0-9_-]{43}$/;
const B64URL_32_RE = /^[A-Za-z0-9_-]{43}$/;
const B64URL_64_RE = /^[A-Za-z0-9_-]{86}$/;

export interface RecoveryKitCore {
  readonly kdf: {
    readonly name: string;
    readonly N: number;
    readonly r: number;
    readonly p: number;
    readonly saltB64: string;
  };
  readonly cipher: {
    readonly name: string;
    readonly nonceB64: string;
  };
  readonly encryptedAccountKey: string;
  readonly verifierPublicKey: string;
  readonly docHint: {
    readonly did: string;
    readonly seq: number;
    readonly cid: string;
    readonly relays: readonly string[];
  };
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

/** SHA-256 hex digest over JCS bytes of the kit core (reuses @classrup/security). */
export function computeKitCoreChecksum(core: RecoveryKitCore): string {
  return bytesToHex(sha256(encoder.encode(jcs(core))));
}

/** Validates V01 KDF/cipher parameters and V04 checksum integrity. */
export function validateRecoveryKitCore(
  input: unknown,
  expectedChecksumHex: string,
): Result<RecoveryKitCore, AppError> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return err(recoveryErrors.make('IDENTITY_KIT_PARAMS_INVALID'));
  }
  const core = input as RecoveryKitCore;
  if (
    !core.kdf ||
    core.kdf.name !== 'scrypt' ||
    core.kdf.N !== REQUIRED_SCRYPT_N ||
    core.kdf.r !== REQUIRED_SCRYPT_R ||
    core.kdf.p !== REQUIRED_SCRYPT_P
  ) {
    return err(recoveryErrors.make('IDENTITY_KIT_PARAMS_INVALID'));
  }
  try {
    if (decodeBase64url(core.kdf.saltB64, SALT_BYTES).length !== SALT_BYTES) {
      return err(recoveryErrors.make('IDENTITY_KIT_PARAMS_INVALID'));
    }
    if (!core.cipher || core.cipher.name !== 'xchacha20poly1305') {
      return err(recoveryErrors.make('IDENTITY_KIT_PARAMS_INVALID'));
    }
    if (decodeBase64url(core.cipher.nonceB64, NONCE_BYTES).length !== NONCE_BYTES) {
      return err(recoveryErrors.make('IDENTITY_KIT_PARAMS_INVALID'));
    }
  } catch {
    return err(recoveryErrors.make('IDENTITY_KIT_PARAMS_INVALID'));
  }
  if (!/^[a-f0-9]{64}$/.test(expectedChecksumHex)) {
    return err(recoveryErrors.make('IDENTITY_KIT_CORRUPT'));
  }
  try {
    if (computeKitCoreChecksum(core) !== expectedChecksumHex) {
      return err(recoveryErrors.make('IDENTITY_KIT_CORRUPT'));
    }
  } catch {
    return err(recoveryErrors.make('IDENTITY_KIT_CORRUPT'));
  }
  return ok(core);
}

/** Enforces V06: 72h wait after begin, extended to 7 days when contested. */
export function assertCanCompleteRecovery(
  requestedAtIso: string,
  nowMs: number,
  contested: boolean,
): Result<void, AppError> {
  const startMs = Date.parse(requestedAtIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(nowMs)) {
    return err(appError('VALIDATION_FAILED'));
  }
  const waitMs = contested ? CONTESTED_WINDOW_MS : RECOVERY_WINDOW_MS;
  if (nowMs < startMs + waitMs) {
    return err(recoveryErrors.make('IDENTITY_RECOVERY_WINDOW_OPEN'));
  }
  return ok(undefined);
}

export const recoveryNoticePayloadSchema = z.strictObject({
  did: decodableDid(),
  newDevicePublicKey: z.string().regex(B64URL_32_RE),
  notBeforeClaim: timestamp(),
  issuedAt: timestamp(),
});
export type RecoveryNoticePayload = z.output<typeof recoveryNoticePayloadSchema>;

export const recoveryNoticeSchema = z.strictObject({
  prefix: z.literal(RECOVERY_NOTICE_PREFIX),
  author: decodableDid(),
  payload: recoveryNoticePayloadSchema,
  cid: z.string().regex(CID_RE),
  sig: z.string().regex(B64URL_64_RE),
});
export type RecoveryNoticeStatement = z.output<typeof recoveryNoticeSchema>;

export async function signRecoveryNotice(
  signer: StatementSigner,
  payloadInput: RecoveryNoticePayload,
): Promise<RecoveryNoticeStatement> {
  const payload = recoveryNoticePayloadSchema.parse(payloadInput);
  const unsigned = { prefix: RECOVERY_NOTICE_PREFIX as typeof RECOVERY_NOTICE_PREFIX, author: signer.principal, payload };
  const cid = `sha256-${sha256Base64url(encoder.encode(jcs(unsigned)))}`;
  const sig = encodeBase64url(await signer.sign(encoder.encode(jcs({ ...unsigned, cid }))));
  return Object.freeze({ ...unsigned, cid, sig });
}

/** V09: Recovery notice must be signed by the DID root key. */
export async function verifyRecoveryNotice(input: unknown): Promise<Result<RecoveryNoticeStatement, AppError>> {
  const parsed = recoveryNoticeSchema.safeParse(input);
  if (!parsed.success) return err(recoveryErrors.make('IDENTITY_RECOVERY_STATEMENT_INVALID'));
  const notice = parsed.data;
  if (notice.author !== notice.payload.did) {
    return err(recoveryErrors.make('IDENTITY_RECOVERY_STATEMENT_INVALID'));
  }
  const notBeforeMs = Date.parse(notice.payload.notBeforeClaim);
  const issuedMs = Date.parse(notice.payload.issuedAt);
  if (!Number.isFinite(notBeforeMs) || !Number.isFinite(issuedMs) || notBeforeMs < issuedMs) {
    return err(recoveryErrors.make('IDENTITY_RECOVERY_STATEMENT_INVALID'));
  }
  try {
    const pub = publicKeyFromDid(notice.payload.did);
    const { cid: _cid, sig, ...unsigned } = notice;
    if (`sha256-${sha256Base64url(encoder.encode(jcs(unsigned)))}` !== notice.cid) {
      return err(recoveryErrors.make('IDENTITY_RECOVERY_STATEMENT_INVALID'));
    }
    const valid = ed25519VerifyStrict(decodeBase64url(sig, 64), encoder.encode(jcs({ ...unsigned, cid: notice.cid })), pub);
    if (!valid) return err(recoveryErrors.make('IDENTITY_RECOVERY_STATEMENT_INVALID'));
  } catch {
    return err(recoveryErrors.make('IDENTITY_RECOVERY_STATEMENT_INVALID'));
  }
  return ok(notice);
}

export const recoveryDisputePayloadSchema = z.strictObject({
  did: decodableDid(),
  noticeCid: z.string().regex(CID_RE),
  signerDid: decodableDid(),
  reason: z.string().min(1).max(160),
  issuedAt: timestamp(),
});
export type RecoveryDisputePayload = z.output<typeof recoveryDisputePayloadSchema>;

export const recoveryDisputeSchema = z.strictObject({
  prefix: z.literal(RECOVERY_DISPUTE_PREFIX),
  author: decodableDid(),
  payload: recoveryDisputePayloadSchema,
  cid: z.string().regex(CID_RE),
  sig: z.string().regex(B64URL_64_RE),
});
export type RecoveryDisputeStatement = z.output<typeof recoveryDisputeSchema>;

export async function signRecoveryDispute(
  deviceSigner: StatementSigner,
  payloadInput: RecoveryDisputePayload,
): Promise<RecoveryDisputeStatement> {
  const payload = recoveryDisputePayloadSchema.parse(payloadInput);
  const unsigned = { prefix: RECOVERY_DISPUTE_PREFIX as typeof RECOVERY_DISPUTE_PREFIX, author: deviceSigner.principal, payload };
  const cid = `sha256-${sha256Base64url(encoder.encode(jcs(unsigned)))}`;
  const sig = encodeBase64url(await deviceSigner.sign(encoder.encode(jcs({ ...unsigned, cid }))));
  return Object.freeze({ ...unsigned, cid, sig });
}

/** V09: Dispute must be signed by an active device key that is NOT the new recovery device key. */
export async function verifyRecoveryDispute(
  input: unknown,
  options: { readonly activeDeviceDids: ReadonlySet<string>; readonly newDeviceDid: string; readonly expectedDid?: string },
): Promise<Result<RecoveryDisputeStatement, AppError>> {
  const parsed = recoveryDisputeSchema.safeParse(input);
  if (!parsed.success) return err(recoveryErrors.make('IDENTITY_RECOVERY_STATEMENT_INVALID'));
  const dispute = parsed.data;
  if (
    dispute.author !== dispute.payload.signerDid ||
    dispute.author === options.newDeviceDid ||
    !options.activeDeviceDids.has(dispute.author) ||
    (options.expectedDid !== undefined && dispute.payload.did !== options.expectedDid)
  ) {
    return err(recoveryErrors.make('IDENTITY_RECOVERY_STATEMENT_INVALID'));
  }
  try {
    const pub = publicKeyFromDid(dispute.author);
    const { cid: _cid, sig, ...unsigned } = dispute;
    if (`sha256-${sha256Base64url(encoder.encode(jcs(unsigned)))}` !== dispute.cid) {
      return err(recoveryErrors.make('IDENTITY_RECOVERY_STATEMENT_INVALID'));
    }
    const valid = ed25519VerifyStrict(decodeBase64url(sig, 64), encoder.encode(jcs({ ...unsigned, cid: dispute.cid })), pub);
    if (!valid) return err(recoveryErrors.make('IDENTITY_RECOVERY_STATEMENT_INVALID'));
  } catch {
    return err(recoveryErrors.make('IDENTITY_RECOVERY_STATEMENT_INVALID'));
  }
  return ok(dispute);
}

/** V07: 60s doubling up to 900s after 5 failed recovery attempts. */
export function createRecoveryBackoff(now: () => number = () => Date.now()) {
  let failures = 0;
  let blockedUntil = 0;
  return {
    check(): Result<void, AppError> {
      const remaining = blockedUntil - now();
      if (remaining > 0) return err(appError('RATE_LIMITED', { retryAfterMs: remaining }));
      return ok(undefined);
    },
    failed(): void {
      failures++;
      if (failures >= RECOVERY_BACKOFF_FAILURES) {
        const exp = failures - RECOVERY_BACKOFF_FAILURES;
        blockedUntil = now() + Math.min(RECOVERY_BACKOFF_MAX_MS, RECOVERY_BACKOFF_BASE_MS * 2 ** exp);
      }
    },
    succeeded(): void {
      failures = 0;
      blockedUntil = 0;
    },
  };
}

/** CTR-ID-001:ID-8: Public (P0) UUIDv7 with embedded timestamp floored to the hour using F10.S02.M03 publicTime. */
export function createHourlyPublicUuidV7(nowMs: number = Date.now()): string {
  if (!Number.isFinite(nowMs) || nowMs < 0) {
    throw new RangeError('Invalid timestamp for hourly public UUIDv7');
  }
  const floored = metadata.publicTime(new Date(nowMs).toISOString());
  const hourMs = floored.ok ? Date.parse(floored.value) : Math.floor(nowMs / HOUR_MS) * HOUR_MS;
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const msBig = BigInt(hourMs);
  bytes[0] = Number((msBig >> 40n) & 0xffn);
  bytes[1] = Number((msBig >> 32n) & 0xffn);
  bytes[2] = Number((msBig >> 24n) & 0xffn);
  bytes[3] = Number((msBig >> 16n) & 0xffn);
  bytes[4] = Number((msBig >> 8n) & 0xffn);
  bytes[5] = Number(msBig & 0xffn);
  bytes[6] = (bytes[6]! & 0x0f) | 0x70; // version 7
  bytes[8] = (bytes[8]! & 0x3f) | 0x80; // variant 10
  const hex = bytesToHex(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Verifies CTR-ID-001:ID-8: valid UUIDv7 whose embedded timestamp is floored to an exact UTC hour. */
export function isHourlyPublicUuidV7(id: string): boolean {
  if (!isUuidV7(id)) return false;
  const ms = Number.parseInt(id.replace(/-/g, '').slice(0, 12), 16);
  return Number.isSafeInteger(ms) && ms >= 0 && ms % HOUR_MS === 0;
}

export {
  RECOVERY_WORD_COUNT,
  createRecoveryKitCore,
  decryptRecoveryKitCore,
  deriveRecoveryKeyMaterial,
  generateRecoveryWords,
  parseRecoveryWordsInput,
  validateRecoveryWords,
} from './mnemonic.ts';

export {
  CONTESTED_RECOVERY_EXPIRY_MS,
  NOTICE_RATE_WINDOW_MS,
  OBSERVED_NOTICE_EXPIRY_MS,
  PENDING_RECOVERY_EXPIRY_MS,
  RECOVERY_KIT_NOTICE_PREFIX,
  RECOVERY_KIT_NOTICE_TYPE,
  RECOVERY_MODULE,
  VERIFY_REMINDER_MS,
  hasVerifiedRecoveryKit,
  recoveryCancelledEvent,
  recoveryCompletedEvent,
  recoveryDefinitions,
  recoveryKitCreatedEvent,
  recoveryKitNoticePayloadSchema,
  recoveryKitNoticeSchema,
  recoveryKitRecordSchema,
  recoveryKitRepo,
  recoveryRequestedEvent,
  signRecoveryKitNotice,
  sweepExpiredRecoveries,
  verifyRecoveryKitNotice,
  type RecoveryKitData,
  type RecoveryKitNoticePayload,
  type RecoveryKitNoticeStatement,
  type RecoveryOptions,
  type RecoveryPortablePort,
} from './commands.ts';

