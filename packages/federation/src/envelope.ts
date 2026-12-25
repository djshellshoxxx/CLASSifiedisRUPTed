import { canonicalJson, sha256Hex } from '@classrup/kernel';
import { decodeBase64url, ed25519VerifyStrict, ed25519VerifyStrictAsync, encodeBase64url, publicKeyFromDid, type StatementSigner } from '@classrup/security';

export const MAX_ENVELOPE_BYTES = 1024 * 1024;
const encoder = new TextEncoder();
const CID = /^sha256-[a-f0-9]{64}$/;
/**
 * Positive-only memo of fully verified signatures. Key = author | cid | sig. The CID check runs before every lookup, so a
 * hit means the exact signed bytes (content + cid) and exact signature were already strictly verified for this author:
 * pure function of its inputs, so a memo hit cannot change a verdict. Failures are never cached. Bounded, FIFO eviction.
 * Without it, repeated re-verification of the same stored evidence (O(n^2) ingest) paid the JS strict leg every time.
 */
const VERIFIED_SIGNATURES = new Set<string>();
const VERIFIED_SIGNATURES_LIMIT = 4096;
function rememberVerified(key: string): void {
  if (VERIFIED_SIGNATURES.size >= VERIFIED_SIGNATURES_LIMIT) {
    const oldest = VERIFIED_SIGNATURES.values().next().value;
    if (oldest !== undefined) VERIFIED_SIGNATURES.delete(oldest);
  }
  VERIFIED_SIGNATURES.add(key);
}
/**
 * Stable codes of this envelope's errors, one table (DIV-09). The app matches on the message text, so keep it. A bad
 * Ed25519 signature is FED_SIGNATURE_INVALID here and in `protocol/signatures` (400); `@classrup/security` calls the
 * same failure on its own statement format SECURITY_SIGNATURE_INVALID (422). The two name one condition.
 */
export const ENVELOPE_ERROR_CODES = Object.freeze({
  'Invalid signature': 'FED_SIGNATURE_INVALID',
  'Invalid signature encoding': 'FED_SIGNATURE_INVALID',
  'CID mismatch': 'FEDERATION_CID_MISMATCH',
  'Invalid canonical limits': 'FEDERATION_ENVELOPE_LIMITS_INVALID',
  'Envelope too large': 'FEDERATION_ENVELOPE_TOO_LARGE',
  'JSON complexity exceeded': 'FEDERATION_ENVELOPE_TOO_COMPLEX',
  'Invalid Unicode': 'FEDERATION_ENVELOPE_NOT_CANONICALIZABLE',
  'Not a JSON value': 'FEDERATION_ENVELOPE_NOT_CANONICALIZABLE',
  'Cyclic JSON': 'FEDERATION_ENVELOPE_NOT_CANONICALIZABLE',
  'Sparse or decorated array': 'FEDERATION_ENVELOPE_NOT_CANONICALIZABLE',
  'Invalid array element': 'FEDERATION_ENVELOPE_NOT_CANONICALIZABLE',
  'Not a JSON object': 'FEDERATION_ENVELOPE_NOT_CANONICALIZABLE',
  'Invalid object property': 'FEDERATION_ENVELOPE_NOT_CANONICALIZABLE',
  'Invalid envelope fields': 'FEDERATION_ENVELOPE_FIELDS_INVALID',
  'Unsupported envelope type/version': 'FEDERATION_ENVELOPE_TYPE_UNSUPPORTED',
  'Invalid envelope identity': 'FEDERATION_ENVELOPE_IDENTITY_INVALID',
  'Invalid timestamp': 'FEDERATION_ENVELOPE_TIME_INVALID',
  'Invalid sequence': 'FEDERATION_ENVELOPE_SEQUENCE_INVALID',
  'Invalid previous CID': 'FEDERATION_ENVELOPE_SEQUENCE_INVALID',
  'Invalid extensions': 'FEDERATION_ENVELOPE_EXT_INVALID',
  'Wrong statement type': 'FEDERATION_ENVELOPE_TYPE_MISMATCH',
  'Unauthorized author': 'FEDERATION_ENVELOPE_AUTHOR_MISMATCH',
  'Invalid verification clock': 'FEDERATION_ENVELOPE_CLOCK_INVALID',
  'Statement outside validity window': 'FEDERATION_ENVELOPE_OUTSIDE_WINDOW',
} as const);

/** An `Error` with its unchanged message and the code from the table; the code is not enumerable, so equality is too. */
function fail(message: keyof typeof ENVELOPE_ERROR_CODES): Error {
  return Object.defineProperty(new Error(message), 'code', { value: ENVELOPE_ERROR_CODES[message] });
}
declare const verified: unique symbol;
export interface Envelope {
  readonly v: 1;
  readonly type: string;
  readonly cid: string;
  readonly author: string;
  readonly createdAt: string;
  readonly seq: number;
  readonly prev: string | null;
  readonly payload: unknown;
  readonly ext: Readonly<Record<string, unknown>>;
  readonly sig: string;
}
export type VerifiedEnvelope = Envelope & { readonly [verified]: true };
export interface EnvelopeInput {
  readonly type: string;
  readonly createdAt: string;
  readonly seq: number;
  readonly prev: string | null;
  readonly payload: unknown;
  readonly ext?: Readonly<Record<string, unknown>>;
}
export interface CanonicalLimits {
  readonly maxBytes?: number;
  readonly maxNodes?: number;
}
export interface VerificationOptions extends CanonicalLimits {
  readonly expectedType?: string;
  readonly expectedAuthor?: string;
  readonly now?: number;
  readonly maxAgeMs?: number;
}
export interface SignOptions extends CanonicalLimits {}

/** Reject values outside RFC 8785's JSON domain, not just values JSON.stringify happens to accept. */
export function strictCanonicalJson(input: unknown, limits: CanonicalLimits = {}): string {
  const maxBytes = limits.maxBytes ?? MAX_ENVELOPE_BYTES;
  const maxNodes = limits.maxNodes ?? 50000;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || !Number.isSafeInteger(maxNodes) || maxNodes < 1) {
    throw fail('Invalid canonical limits');
  }
  let nodes = 0;
  let size = 0;
  const seen = new Set<object>();
  const string = (s: string): void => {
    if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(s)) throw fail('Invalid Unicode');
    size += s.length;
    if (size > maxBytes) throw fail('Envelope too large');
  };
  const visit = (v: unknown, depth: number): void => {
    if (++nodes > maxNodes || depth > 32) throw fail('JSON complexity exceeded');
    if (typeof v === 'string') { string(v); return; }
    if (v === null || typeof v === 'boolean') return;
    if (typeof v === 'number' && Number.isFinite(v)) return;
    if (typeof v !== 'object' || v === null) throw fail('Not a JSON value');
    if (seen.has(v)) throw fail('Cyclic JSON');
    seen.add(v);
    if (Object.getOwnPropertySymbols(v).length > 0) throw fail('Not a JSON value');
    if (Array.isArray(v)) {
      if (v.length > maxNodes || Object.getPrototypeOf(v) !== Array.prototype || Object.getOwnPropertyNames(v).length !== v.length + 1 || Object.keys(v).length !== v.length) throw fail('Sparse or decorated array');
      for (let i = 0; i < v.length; i++) {
        const d = Object.getOwnPropertyDescriptor(v, String(i));
        if (!d || !('value' in d) || !d.enumerable) throw fail('Invalid array element');
        visit(d.value, depth + 1);
      }
    } else {
      if (Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) throw fail('Not a JSON object');
      for (const k of Object.getOwnPropertyNames(v)) {
        string(k);
        const d = Object.getOwnPropertyDescriptor(v, k);
        if (!d || !('value' in d) || !d.enumerable) throw fail('Invalid object property');
        visit(d.value, depth + 1);
      }
    }
    seen.delete(v);
  };
  visit(input, 0);
  const text = canonicalJson(input);
  if (encoder.encode(text).length > maxBytes) throw fail('Envelope too large');
  return text;
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) freeze(v);
    Object.freeze(value);
  }
  return value;
}

function parse(input: unknown, limits: CanonicalLimits): Envelope {
  // Detach before asynchronous hashing and verification, preventing caller mutation races.
  const value = JSON.parse(strictCanonicalJson(input, limits)) as Record<string, unknown>;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'author,cid,createdAt,ext,payload,prev,seq,sig,type,v') throw fail('Invalid envelope fields');
  if (value.v !== 1 || typeof value.type !== 'string' || !/^classrup\.[a-z][a-z0-9_.]{0,100}\/v1$/.test(value.type)) throw fail('Unsupported envelope type/version');
  if (typeof value.cid !== 'string' || !CID.test(value.cid) || typeof value.author !== 'string') throw fail('Invalid envelope identity');
  publicKeyFromDid(value.author);
  if (typeof value.createdAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value.createdAt) || !Number.isFinite(Date.parse(value.createdAt)) || new Date(value.createdAt).toISOString() !== value.createdAt) throw fail('Invalid timestamp');
  if (!Number.isSafeInteger(value.seq) || (value.seq as number) < 1) throw fail('Invalid sequence');
  if (value.seq === 1 ? value.prev !== null : typeof value.prev !== 'string' || !CID.test(value.prev)) throw fail('Invalid previous CID');
  if (!value.ext || typeof value.ext !== 'object' || Array.isArray(value.ext)) throw fail('Invalid extensions');
  if (decodeBase64url(value.sig, 64).length !== 64) throw fail('Invalid signature encoding');
  return value as unknown as Envelope;
}

function content(envelope: Envelope): Omit<Envelope, 'cid' | 'sig'> {
  const { cid: _cid, sig: _sig, ...body } = envelope;
  return body;
}

/** CID hashes JCS(content excluding cid and sig); signature covers JCS(envelope excluding sig). */
export async function verifyEnvelope(input: unknown, options: VerificationOptions = {}): Promise<VerifiedEnvelope> {
  const limits: CanonicalLimits = { maxBytes: options.maxBytes, maxNodes: options.maxNodes };
  const envelope = parse(input, limits);
  if (options.expectedType !== undefined && envelope.type !== options.expectedType) throw fail('Wrong statement type');
  if (options.expectedAuthor !== undefined && envelope.author !== options.expectedAuthor) throw fail('Unauthorized author');
  const now = options.now ?? Date.now();
  if (!Number.isFinite(now) || options.maxAgeMs !== undefined && (!Number.isFinite(options.maxAgeMs) || options.maxAgeMs < 0)) throw fail('Invalid verification clock');
  const issued = Date.parse(envelope.createdAt);
  if (issued > now + 5 * 60 * 1000 || options.maxAgeMs !== undefined && now - issued > options.maxAgeMs) throw fail('Statement outside validity window');
  const cid = `sha256-${await sha256Hex(strictCanonicalJson(content(envelope), limits))}`;
  if (cid !== envelope.cid) throw fail('CID mismatch');
  const { sig, ...unsigned } = envelope;
  // P1: raw crypto.subtle.verify is engine dependent (small-order/mixed-order keys, non-canonical points).
  // Sync noble strict check is the authority (engine independent). Async strict leg stays: engine can only
  // further reject, and callers' cancel/revoke race handling relies on an async yield at the signature check.
  const signature = decodeBase64url(sig, 64);
  const signed = encoder.encode(strictCanonicalJson(unsigned, limits));
  const publicKey = publicKeyFromDid(envelope.author);
  const memoKey = `${envelope.author}|${envelope.cid}|${sig}`;
  const strictOk = VERIFIED_SIGNATURES.has(memoKey) || ed25519VerifyStrict(signature, signed, publicKey);
  if (!strictOk || !await ed25519VerifyStrictAsync(signature, signed, publicKey)) throw fail('Invalid signature');
  rememberVerified(memoKey);
  return freeze(envelope) as VerifiedEnvelope;
}

export async function signEnvelope(identity: StatementSigner, input: EnvelopeInput, options: SignOptions = {}): Promise<VerifiedEnvelope> {
  const limits: CanonicalLimits = { maxBytes: options.maxBytes, maxNodes: options.maxNodes };
  const body = JSON.parse(strictCanonicalJson({
    v: 1, author: identity.principal, type: input.type, createdAt: input.createdAt,
    seq: input.seq, prev: input.prev, payload: input.payload, ext: input.ext ?? {},
  }, limits)) as Omit<Envelope, 'cid' | 'sig'>;
  const cid = `sha256-${await sha256Hex(strictCanonicalJson(body, limits))}`;
  const unsigned = { ...body, cid };
  const sig = encodeBase64url(await identity.sign(encoder.encode(strictCanonicalJson(unsigned, limits))));
  return verifyEnvelope({ ...unsigned, sig }, { now: Date.parse(body.createdAt), ...limits });
}
