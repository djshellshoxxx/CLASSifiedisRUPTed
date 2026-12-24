import { appError, defineErrors, err, ok, z, type AppError, type Result, decodableDid } from '@classrup/kernel';
import {
  decodeBase64url,
  ed25519VerifyStrict,
  encodeBase64url,
  jcs,
  publicKeyFromDid,
  sha256,
  sha256Base64url,
} from '@classrup/security';

export const PORTABLE_DOC_TYPE = 'classrup.identity.portable_doc/v1';
export const MAX_PORTABLE_DOC_BYTES = 8192;
export const MAX_DEVICE_KEY_ENTRIES = 20;
export const MAX_ACTIVE_DEVICE_KEYS = 10;
export const MAX_REVOKED_KEY_HASHES = 64;
export const MAX_RELAYS = 5;
export const CLOCK_SKEW_MS = 10 * 60_000;
export const EXPIRY_MS = 180 * 86_400_000;
export const REVOCATION_CLAMP_MS = 30 * 86_400_000;
export const GAP_BUFFER_MS = 24 * 3_600_000;
export const RECOVERY_WAIT_MS = 72 * 3_600_000;
export const RECOVERY_MISSING_NOTICE_MS = 24 * 3_600_000;

export const portableDocErrors = defineErrors({
  IDENTITY_DOC_SIGNATURE_INVALID: { status: 422, retryable: false },
  IDENTITY_DOC_CHAIN_INVALID: { status: 409, retryable: false },
  IDENTITY_LINK_INVALID: { status: 422, retryable: false },
  IDENTITY_ROOT_KEY_REQUIRED: { status: 403, retryable: false },
});

const encoder = new TextEncoder();
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const B64URL_32_RE = /^[A-Za-z0-9_-]{43}$/;
const B64URL_16_RE = /^[A-Za-z0-9_-]{22}$/;
const B64URL_64_RE = /^[A-Za-z0-9_-]{86}$/;
const CID_RE = /^sha256-[A-Za-z0-9_-]{43}$/;

export const REVOKE_REASONS = ['lost', 'stolen', 'retired', 'compromised', 'recovery', 'superseded'] as const;
export type RevokeReason = (typeof REVOKE_REASONS)[number];

const isoTimestamp = z.string().regex(ISO_UTC_RE).refine(v => {
  const ms = Date.parse(v);
  if (!Number.isFinite(ms)) return false;
  const canonical = new Date(ms).toISOString();
  return v === canonical || (v.length === 20 && `${v.slice(0, 19)}.000Z` === canonical);
});

export const deviceKeyEntrySchema = z.strictObject({
  publicKey: z.string().regex(B64URL_32_RE),
  status: z.enum(['active', 'revoked']),
  addedAt: isoTimestamp,
  linkNonce: z.string().min(1).max(256),
  possessionSig: z.string().regex(B64URL_64_RE).optional(),
  revokedAt: isoTimestamp.optional(),
  revokesEffectiveAt: isoTimestamp.optional(),
  revokeReason: z.enum(REVOKE_REASONS).optional(),
  recoveryNoticeCid: z.string().regex(CID_RE).optional(),
});
export type DeviceKeyEntry = z.output<typeof deviceKeyEntrySchema>;

function isValidRelayUrl(raw: string): boolean {
  if (raw.length === 0 || raw.length > 255) return false;
  try {
    const parsed = new URL(raw);
    return (
      parsed.protocol === 'https:' &&
      parsed.username === '' &&
      parsed.password === '' &&
      parsed.search === '' &&
      parsed.hash === ''
    );
  } catch {
    return false;
  }
}

export const portableDocPayloadSchema = z.strictObject({
  pseudonym: z.string().max(64).refine(s => {
    const len = [...s].length;
    return len >= 3 && len <= 32;
  }),
  deviceKeys: z.array(deviceKeyEntrySchema).max(100000),
  revokedKeyHashes: z.array(z.string().regex(B64URL_16_RE)).max(100000),
  relays: z.array(z.string().max(4096)).max(100000),
  issuedAt: isoTimestamp,
  expiresAt: isoTimestamp,
});
export type PortableDocPayload = z.output<typeof portableDocPayloadSchema>;

export const portableIdentityEnvelopeSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal(PORTABLE_DOC_TYPE),
  author: decodableDid(),
  createdAt: isoTimestamp,
  seq: z.int().min(1),
  prev: z.string().regex(CID_RE).nullable(),
  payload: portableDocPayloadSchema,
  ext: z.strictObject({
    stream: z.literal('pub'),
    audience: z.literal('public'),
  }),
  cid: z.string().regex(CID_RE),
  sig: z.string().regex(B64URL_64_RE),
});
export type PortableIdentityEnvelope = z.output<typeof portableIdentityEnvelopeSchema>;

/** First 16 bytes of SHA-256 over the raw 32-byte Ed25519 public key, base64url encoded. */
export function revokedKeyHash(publicKeyB64: string): string {
  const raw = decodeBase64url(publicKeyB64, 32);
  if (raw.length !== 32) throw new Error('Ed25519 public key must have 32 bytes');
  return encodeBase64url(sha256(raw).subarray(0, 16));
}

export function deviceLinkSigningBytes(did: string, publicKeyB64: string, linkNonce: string): Uint8Array {
  return encoder.encode(`classrup-device-link:v1:${did}:${publicKeyB64}:${linkNonce}`);
}

export function verifyDevicePossessionSig(did: string, entry: DeviceKeyEntry): boolean {
  if (entry.status !== 'active' || !entry.possessionSig) return false;
  try {
    const pub = decodeBase64url(entry.publicKey, 32);
    const sig = decodeBase64url(entry.possessionSig, 64);
    if (pub.length !== 32 || sig.length !== 64) return false;
    return ed25519VerifyStrict(sig, deviceLinkSigningBytes(did, entry.publicKey, entry.linkNonce), pub);
  } catch {
    return false;
  }
}

export function clampRevokesEffectiveAt(
  claimedIso: string,
  earliestEvidenceIso: string,
): { readonly effectiveRevokedAt: string; readonly clamped: boolean } {
  const claimedMs = Date.parse(claimedIso);
  const evidenceMs = Date.parse(earliestEvidenceIso);
  if (!Number.isFinite(claimedMs) || !Number.isFinite(evidenceMs)) {
    throw new Error('Invalid revocation timestamp');
  }
  const lowerMs = evidenceMs - REVOCATION_CLAMP_MS;
  if (claimedMs < lowerMs) {
    return { effectiveRevokedAt: new Date(lowerMs).toISOString(), clamped: true };
  }
  if (claimedMs > evidenceMs) {
    return { effectiveRevokedAt: new Date(evidenceMs).toISOString(), clamped: true };
  }
  return { effectiveRevokedAt: new Date(claimedMs).toISOString(), clamped: false };
}

/** Matches F11.S01.M03 golden vector definition: "sha256-" + base64url(SHA-256(JCS(envelope minus cid and sig))). */
export function computePortableDocCid(envelope: Record<string, unknown>): string {
  const { cid: _cid, sig: _sig, ...unsigned } = envelope;
  return `sha256-${sha256Base64url(encoder.encode(jcs(unsigned)))}`;
}

export function signPortableDoc(params: {
  readonly authorDid: string;
  readonly sign: (bytes: Uint8Array) => Uint8Array;
  readonly createdAt: string;
  readonly seq: number;
  readonly prev: string | null;
  readonly payload: PortableDocPayload;
}): PortableIdentityEnvelope {
  publicKeyFromDid(params.authorDid);
  const unsigned = {
    v: 1 as const,
    type: PORTABLE_DOC_TYPE as typeof PORTABLE_DOC_TYPE,
    author: params.authorDid,
    createdAt: params.createdAt,
    seq: params.seq,
    prev: params.prev,
    payload: params.payload,
    ext: { stream: 'pub' as const, audience: 'public' as const },
  };
  const cid = computePortableDocCid(unsigned);
  const withCid = { ...unsigned, cid };
  const sig = encodeBase64url(params.sign(encoder.encode(jcs(withCid))));
  return Object.freeze({ ...withCid, sig });
}

export interface VerifyPortableDocOptions {
  readonly now: string | number;
}

export function verifyPortableDoc(
  input: unknown,
  options: VerifyPortableDocOptions,
): Result<PortableIdentityEnvelope, AppError> {
  const nowMs = typeof options.now === 'number' ? options.now : Date.parse(options.now);
  if (!Number.isFinite(nowMs)) return err(appError('VALIDATION_FAILED'));

  let serializedBytes: number;
  try {
    serializedBytes = encoder.encode(JSON.stringify(input)).length;
  } catch {
    return err(appError('VALIDATION_FAILED'));
  }
  if (serializedBytes > MAX_PORTABLE_DOC_BYTES) {
    return err(appError('VALIDATION_FAILED'));
  }

  const parsed = portableIdentityEnvelopeSchema.safeParse(input);
  if (!parsed.success) {
    return err(appError('VALIDATION_FAILED'));
  }
  const doc = parsed.data;

  // V01: author must be a valid Ed25519 did:key, CID must match, and sig must verify over JCS(envelope minus sig).
  let rootPub: Uint8Array;
  try {
    rootPub = publicKeyFromDid(doc.author);
  } catch {
    return err(portableDocErrors.make('IDENTITY_DOC_SIGNATURE_INVALID'));
  }

  let expectedCid: string;
  let signedBytes: Uint8Array;
  try {
    expectedCid = computePortableDocCid(doc);
    const { sig: _sig, ...withCid } = doc;
    signedBytes = encoder.encode(jcs(withCid));
  } catch {
    return err(portableDocErrors.make('IDENTITY_DOC_SIGNATURE_INVALID'));
  }

  if (doc.cid !== expectedCid) {
    return err(portableDocErrors.make('IDENTITY_DOC_SIGNATURE_INVALID'));
  }

  let sigValid = false;
  try {
    sigValid = ed25519VerifyStrict(decodeBase64url(doc.sig, 64), signedBytes, rootPub);
  } catch {
    sigValid = false;
  }
  if (!sigValid) {
    return err(portableDocErrors.make('IDENTITY_DOC_SIGNATURE_INVALID'));
  }

  // V02: entry caps, active cap, hash cap, HTTPS relay URL validation without credentials/query.
  const { deviceKeys, revokedKeyHashes, relays, issuedAt, expiresAt } = doc.payload;
  const activeCount = deviceKeys.filter(k => k.status === 'active').length;
  if (
    deviceKeys.length > MAX_DEVICE_KEY_ENTRIES ||
    activeCount > MAX_ACTIVE_DEVICE_KEYS ||
    revokedKeyHashes.length > MAX_REVOKED_KEY_HASHES ||
    relays.length > MAX_RELAYS ||
    relays.some(url => !isValidRelayUrl(url))
  ) {
    return err(appError('VALIDATION_FAILED'));
  }

  // V04: issuedAt <= now + 10 min, expiresAt === issuedAt + 180 days, and not expired.
  const issuedMs = Date.parse(issuedAt);
  const expiresMs = Date.parse(expiresAt);
  if (issuedMs > nowMs + CLOCK_SKEW_MS || expiresMs !== issuedMs + EXPIRY_MS) {
    return err(appError('VALIDATION_FAILED'));
  }
  if (nowMs >= expiresMs) {
    return err(appError('EXPIRED'));
  }

  // V13: every revoked entry carries a valid revokesEffectiveAt timestamp, and deviceKeys has unique publicKeys.
  const seenDeviceKeys = new Set<string>();
  for (const entry of deviceKeys) {
    if (seenDeviceKeys.has(entry.publicKey)) {
      return err(appError('VALIDATION_FAILED'));
    }
    seenDeviceKeys.add(entry.publicKey);
    if (entry.status === 'revoked' && !entry.revokesEffectiveAt) {
      return err(appError('VALIDATION_FAILED'));
    }
    if (entry.status === 'active') {
      // V07: every active deviceKeys entry carries a valid possession signature.
      if (!verifyDevicePossessionSig(doc.author, entry)) {
        return err(portableDocErrors.make('IDENTITY_LINK_INVALID'));
      }
    }
  }

  return ok(doc);
}
