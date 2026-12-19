// App boundary over ProtocolPort.verifyEnvelope: turns the port's Result values into the thrown Errors, messages and
// verified-envelope shape that PWA callers already depend on (publication/retained backup, BlindMatch candidates).
// Only a TYPE import of the port lives here: the adapter is chosen in ./protocol-port-wire.ts and nowhere else.
//
// Division of labour (fail closed; ADR-0016 Decision 4: every receiving vault verifies signed statements itself):
//   - the PORT owns every cryptographic and protocol verdict (strict parse, JCS, CID, DID, Ed25519 strict verify);
//   - this module owns PWA POLICY the port deliberately does not have. It applies the same rule set as the legacy hex-CID
//     verifier (packages/federation/src/envelope.ts, TEMP_ADAPTERS T-02): input limits, the exact field set, type-name
//     grammar, strict timestamp form, chain-position rule, expectedType/expectedAuthor, the clock window, and "an author
//     is proved only by its own key". Messages follow the legacy messages except where the port collapses or differs
//     (out-of-domain values such as lone surrogates/accessors, bad sig encoding, unsupported DID codec, 256 KiB vs 1 MiB).
//     With several faults at once the FIRST reported reason can differ for DID/sig-format faults. The verdict (reject)
//     never differs. This module can only REJECT more than the port, never less;
//   - the verified CONTENT is the port's `PortVerifiedEnvelope.envelope`, detached via `structuredClone`, policy-checked AS
//     COPIED, cross-checked for canonical byte equality with the verified `bytes` (E-01), and returned deep-frozen.
//     A cheap policy PRE-screen on the caller's input runs before the port verifies, so a wrong type, author or clock is
//     refused without spending a signature check; it is reject-only and not authoritative.
//
// STATUS: not wired to live data. The port speaks the CTR-FED-001 wire (base64url CID); every stored PWA record and
// every signing path still emits the hex CID (IR-002). See ./protocol.ts and ./protocol-port-wire.ts.
import type { PortErrorCode, PortResult, ProtocolPort } from '../../../packages/protocol-port/src/index.ts';

export interface AppVerifyOptions {
  readonly expectedType?: string;
  readonly expectedAuthor?: string;
  /** Verification clock (ms since epoch). Default `Date.now()`. */
  readonly now?: number;
  readonly maxAgeMs?: number;
}

/** The signed file itself (what main.ts downloads), deep frozen. Same shape as the legacy verifier returns. */
export interface AppVerifiedEnvelope {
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

export type AppEnvelopeVerifier = (input: unknown, options?: AppVerifyOptions) => Promise<AppVerifiedEnvelope>;

const UNAVAILABLE = 'Envelope verification unavailable';

/**
 * Closed over PortErrorCode: a new port code is a compile error here, not a silent fallthrough. Messages are the legacy
 * (live verifier) text for the same fault. Used for verifyEnvelope(); the canonicalize() step has its own two data verdicts
 * (see rejectValue), because there the in-memory value is hostile data, not a caller bug.
 */
const MESSAGE: Readonly<Record<PortErrorCode, string>> = Object.freeze({
  PORT_SIGNATURE_INVALID: 'Invalid signature',
  PORT_NOT_CANONICAL: 'Invalid envelope fields', // wire text unparseable; cannot arise from our own canonical bytes
  PORT_CANONICALIZATION_FAILED: UNAVAILABLE, // an in-memory value outside the JSON domain; verify() is handed bytes, so this is a defect
  PORT_ENVELOPE_INVALID: 'Invalid envelope fields',
  PORT_LIMIT_EXCEEDED: 'Envelope too large', // 262144 B on the port wire (legacy allows 1 MiB, see checkBounds)
  PORT_CID_MISMATCH: 'CID mismatch',
  PORT_UNSUPPORTED_VERSION: 'Unsupported envelope type/version',
  PORT_DID_UNSUPPORTED: 'Unsupported DID',
  PORT_EXT_REJECTED: 'Invalid extensions',
  PORT_INVALID_INPUT: UNAVAILABLE, // caller bug / adapter defect, never wire data
  PORT_INTERNAL: UNAVAILABLE,
});

/** A rejection verdict. `portCode` is set when the port produced it, so apps can branch on the code (IR-004), not the text. */
export class EnvelopeVerifyError extends Error {
  readonly portCode: PortErrorCode | undefined;
  constructor(message: string, portCode?: PortErrorCode, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'EnvelopeVerifyError';
    this.portCode = portCode;
  }
}

const fail = (message: string): never => { throw new EnvelopeVerifyError(message); };
/** Adapter defect: fail closed and tell apps to treat it as internal, not as a protocol verdict about the envelope. */
const internal = (cause?: unknown): never => { throw new EnvelopeVerifyError(UNAVAILABLE, 'PORT_INTERNAL', cause); };

// PWA POLICY, copied from the legacy hex-CID verifier for T-02 parity. NOT CTR-FED-001 and NOT enforced by the port: the
// port accepts any `type`, RFC 3339 offset timestamps, any `prev` string, an absent `ext`, and has no clock skew rule.
// Only the CID alphabet differs from legacy (base64url instead of hex). One place, so the IR-002 flip is one edit.
const CID = /^sha256-[A-Za-z0-9_-]{43}$/;
const TYPE = /^classrup\.[a-z][a-z0-9_.]{0,100}\/v1$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const FIELDS = 'author,cid,createdAt,ext,payload,prev,seq,sig,type,v';
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
// Legacy input limits (strictCanonicalJson defaults), applied BEFORE any adapter call so hostile input costs bounded work.
const MAX_BYTES = 1024 * 1024;
const MAX_NODES = 50_000;
const MAX_DEPTH = 32;

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

function isPortResult(x: unknown): x is PortResult<unknown> {
  if (!isRecord(x)) return false;
  if (x['ok'] === true) return 'value' in x;
  return x['ok'] === false && isRecord(x['error']) && typeof x['error']['code'] === 'string';
}

interface Verdict {
  readonly cid: string;
  readonly author: string;
  readonly signerKey: string;
  readonly signerIsAuthor: boolean;
  readonly envelope: unknown;
}

/** One read of each member of the port's verdict (a getter or proxy cannot answer twice differently), or null when it is not one. */
function readVerdict(x: unknown): Verdict | null {
  if (!isRecord(x)) return null;
  const { cid, author, signerKey, signerIsAuthor, envelope } = x as Record<string, unknown>;
  if (typeof cid !== 'string' || typeof author !== 'string' || typeof signerKey !== 'string' || typeof signerIsAuthor !== 'boolean' || !isRecord(envelope)) return null;
  return { cid, author, signerKey, signerIsAuthor, envelope };
}

/** The same fault carries the same port code whichever layer caught it: size/complexity is LIMIT_EXCEEDED, non-JSON shapes are CANONICALIZATION_FAILED. */
const limit = (message: string, code: PortErrorCode = 'PORT_LIMIT_EXCEEDED'): never => { throw new EnvelopeVerifyError(message, code); };

/**
 * Bounded pre-walk over the UNTRUSTED input, same limits and messages as legacy `strictCanonicalJson`. Reads data
 * properties only (a getter is never invoked, an accessor is left for the port to refuse), never enumerates a non-plain
 * object, a sparse array or a typed array, and stops at the first limit, so a hostile input costs O(limits), not O(input).
 */
function checkBounds(input: unknown): void {
  let nodes = 0;
  let size = 0;
  const path = new Set<object>();
  const text = (s: string): void => { size += s.length; if (size > MAX_BYTES) limit('Envelope too large'); };
  const visit = (v: unknown, depth: number): void => {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) limit('JSON complexity exceeded');
    if (typeof v === 'string') return text(v);
    if (typeof v !== 'object' || v === null) return;
    if (path.has(v)) limit('Cyclic JSON', 'PORT_CANONICALIZATION_FAILED');
    path.add(v);
    if (Array.isArray(v)) {
      if (v.length > MAX_NODES) limit('Sparse or decorated array'); // legacy wording for an over-long array, so also a LIMIT verdict
      if (Object.getPrototypeOf(v) !== Array.prototype || Object.getOwnPropertyNames(v).length !== v.length + 1 || Object.keys(v).length !== v.length) {
        limit('Sparse or decorated array', 'PORT_CANONICALIZATION_FAILED');
      }
      for (let i = 0; i < v.length; i++) {
        const d = Object.getOwnPropertyDescriptor(v, String(i));
        if (!d || !('value' in d) || !d.enumerable) return limit('Invalid array element', 'PORT_CANONICALIZATION_FAILED');
        visit(d.value, depth + 1);
      }
    } else {
      const proto: unknown = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) limit('Not a JSON object', 'PORT_CANONICALIZATION_FAILED');
      for (const k of Object.getOwnPropertyNames(v)) {
        text(k);
        const d = Object.getOwnPropertyDescriptor(v, k);
        if (d && 'value' in d) visit(d.value, depth + 1);
      }
    }
    path.delete(v);
  };
  visit(input, 0);
}

/** The legacy hex-CID `parse()` rule set and messages (T-02), adjusted only for the CID alphabet. Reject-only. */
function checkStructure(value: unknown): Record<string, unknown> & AppVerifiedEnvelope {
  if (!isRecord(value) || Object.keys(value).sort().join(',') !== FIELDS) return fail('Invalid envelope fields');
  if (value['v'] !== 1 || typeof value['type'] !== 'string' || !TYPE.test(value['type'])) return fail('Unsupported envelope type/version');
  if (typeof value['cid'] !== 'string' || !CID.test(value['cid']) || typeof value['author'] !== 'string') return fail('Invalid envelope identity');
  const createdAt = value['createdAt'];
  if (typeof createdAt !== 'string' || !TIMESTAMP.test(createdAt) || !Number.isFinite(Date.parse(createdAt)) || new Date(createdAt).toISOString() !== createdAt) return fail('Invalid timestamp');
  const seq = value['seq'];
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) return fail('Invalid sequence');
  const prev = value['prev'];
  if (seq === 1 ? prev !== null : typeof prev !== 'string' || !CID.test(prev)) return fail('Invalid previous CID');
  if (!isRecord(value['ext'])) return fail('Invalid extensions');
  if (typeof value['sig'] !== 'string') return fail('Invalid signature');
  return value as Record<string, unknown> & AppVerifiedEnvelope;
}

function checkPolicy(envelope: AppVerifiedEnvelope, options: AppVerifyOptions): void {
  if (options.expectedType !== undefined && envelope.type !== options.expectedType) fail('Wrong statement type');
  if (options.expectedAuthor !== undefined && envelope.author !== options.expectedAuthor) fail('Unauthorized author');
  const now = options.now ?? Date.now();
  if (!Number.isFinite(now) || (options.maxAgeMs !== undefined && (!Number.isFinite(options.maxAgeMs) || options.maxAgeMs < 0))) fail('Invalid verification clock');
  const issued = Date.parse(envelope.createdAt);
  if (issued > now + MAX_FUTURE_SKEW_MS || (options.maxAgeMs !== undefined && now - issued > options.maxAgeMs)) fail('Statement outside validity window');
}

/** Run one adapter call; a throw, a rejection or a non-Result is an adapter defect and fails closed (PORT_INTERNAL). */
async function call<T>(f: () => Promise<PortResult<T>>): Promise<PortResult<T>> {
  let result: PortResult<T>;
  try { result = await f(); } catch (cause) { return internal(cause); }
  if (!isPortResult(result)) return internal();
  return result;
}

/** Translate a verifyEnvelope error. An unknown code (adapter defect) is PORT_INTERNAL, never a verdict. */
function reject(error: { readonly code: PortErrorCode; readonly cause?: unknown }): never {
  const known = Object.hasOwn(MESSAGE, error.code);
  throw new EnvelopeVerifyError(known ? MESSAGE[error.code] : UNAVAILABLE, known ? error.code : 'PORT_INTERNAL', error.cause);
}

/**
 * Translate a canonicalize() error. The value being canonicalized is the caller's in-memory input, i.e. hostile DATA here:
 * "outside the JSON domain" and "too deep" are verdicts about it (legacy messages), anything else is an adapter defect.
 */
function rejectValue(error: { readonly code: PortErrorCode; readonly cause?: unknown }): never {
  if (error.code === 'PORT_CANONICALIZATION_FAILED') throw new EnvelopeVerifyError('Not a JSON value', error.code, error.cause);
  if (error.code === 'PORT_LIMIT_EXCEEDED') throw new EnvelopeVerifyError('JSON complexity exceeded', error.code, error.cause);
  return internal(error.cause);
}

/**
 * Build the verifier for the PORT wire (base64url CID). `port` is whatever `createAppProtocolPort()` returned; this module
 * never constructs an adapter. Resolves to the verified envelope or throws `EnvelopeVerifyError` (an `Error`).
 */
export function createPortEnvelopeVerifier(port: ProtocolPort): AppEnvelopeVerifier {
  return async (input, options = {}) => {
    // The clock is read once, so the pre-screen and the authoritative check below judge against the same instant.
    const policy: AppVerifyOptions = { ...options, now: options.now ?? Date.now() };

    // 1. Bounded work first, then the JSON domain gate through the port: out-of-domain values are refused, never serialized
    //    away (JSON.stringify would drop undefined members and turn NaN into null). These are the bytes the port verifies.
    checkBounds(input);
    const canonical = await call(() => port.canonicalize(input));
    if (!canonical.ok) return rejectValue(canonical.error);
    const bytes = canonical.value;
    if (!(bytes instanceof Uint8Array)) return internal();

    // 2. PWA policy PRE-screen on the caller's input, in the legacy order: refuse a wrong type/author/clock before a
    //    signature is checked. Reject-only (the input is not the verified content), so a mutated input cannot grant trust.
    checkPolicy(checkStructure(input), policy);

    // 3. Protocol verdict. The app understands no critical extension (understoodExt: []).
    const verdict = await call(() => port.verifyEnvelope(bytes, { understoodExt: [] }));
    if (!verdict.ok) return reject(verdict.error);
    const verified = readVerdict(verdict.value);
    if (verified === null) return internal(); // includes an adapter that predates `envelope`

    // 4. The verified content is the port's `.envelope`. Detach it FIRST and judge the copy, so what is checked is what is
    //    returned (nothing the adapter still holds can change it afterwards), then re-apply the policy to it: only this
    //    object is covered by the signature, the pre-screen above was about the caller's input.
    let copy: unknown;
    try { copy = structuredClone(verified.envelope); } catch (cause) { return internal(cause); }
    const envelope = checkStructure(copy);
    checkPolicy(envelope, policy);
    if (verified.cid !== envelope.cid || verified.author !== envelope.author) return internal();
    const reCanonical = await call(() => port.canonicalize(copy));
    if (!reCanonical.ok || !(reCanonical.value instanceof Uint8Array)) return internal();
    if (reCanonical.value.length !== bytes.length) return internal();
    for (let i = 0; i < bytes.length; i++) {
      if (reCanonical.value[i] !== bytes[i]) return internal();
    }

    // 5. The author must be proved by its own key. The port resolves no device-to-principal delegation, so a different
    //    signerKey leaves `author` an unauthenticated claim: refuse.
    if (!verified.signerIsAuthor || verified.signerKey !== envelope.author) return fail('Unauthorized author');
    return deepFreeze(envelope);
  };
}
