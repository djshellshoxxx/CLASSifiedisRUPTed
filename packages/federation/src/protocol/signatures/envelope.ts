// F11.S01.M03 Protocol Envelope Signatures (PS-085).
// Consumes JCS, strict JSON, Ed25519, SHA-256, base64url, and did:key solely from @classrup/security.
import {
  appError,
  canonicalJson,
  defineErrors,
  err,
  ok,
  type AppError,
  type Counter,
  type Histogram,
  type Logger,
  type MetricsRegistry,
  type Result,
} from '@classrup/kernel';
import {
  canonicalizeBytes,
  decodeBase64url,
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign as secEd25519Sign,
  ed25519VerifyStrict as secEd25519VerifyStrict,
  ed25519VerifyStrictAsync as secEd25519VerifyStrictAsync,
  encodeBase64url,
  parseStrictJson,
  publicKeyFromDid,
  sha256 as secSha256,
  sha256Base64url as secSha256Base64url,
} from '@classrup/security';

export const MAX_PROTOCOL_ENVELOPE_BYTES = 262144;
export const MAX_PROTOCOL_ENVELOPE_DEPTH = 32;
export const MAX_EXT_BYTES = 4096;
export const MAX_CRIT_ITEMS = 16;

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true });
const CID_RE = /^sha256-[A-Za-z0-9_-]{43}$/;

export const federationSignatureErrors = defineErrors({
  FED_SIGNATURE_INVALID: { status: 400, retryable: false },
  FEDERATION_REQUEST_SIGNATURE_INVALID: { status: 401, retryable: false },
  FEDERATION_CID_MISMATCH: { status: 422, retryable: false },
  FEDERATION_ENVELOPE_NOT_CANONICALIZABLE: { status: 422, retryable: false },
  FEDERATION_DID_UNSUPPORTED: { status: 422, retryable: false },
});

export type FederationSignatureErrorCode = keyof typeof federationSignatureErrors.codes;

/** Mutable hook surface for cryptographic delegation verification in tests. */
export const federationCryptoOps = {
  sha256: (bytes: Uint8Array): Uint8Array => secSha256(bytes),
  sha256Base64url: (bytes: Uint8Array): string => encodeBase64url(federationCryptoOps.sha256(bytes)),
  ed25519Sign: (message: Uint8Array, privateKey: Uint8Array): Uint8Array => secEd25519Sign(message, privateKey),
  ed25519VerifyStrict: (signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean =>
    secEd25519VerifyStrict(signature, message, publicKey),
  ed25519VerifyStrictAsync: (signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): Promise<boolean> =>
    secEd25519VerifyStrictAsync(signature, message, publicKey),
};

export interface ProtocolEnvelopeExt {
  readonly stream?: string;
  readonly audience?: string;
  readonly signerKey?: string;
  readonly crit?: readonly string[];
  readonly [key: string]: unknown;
}

export type ProtocolEnvelopeDraft = {
  readonly v: number;
  readonly type: string;
  readonly author: string;
  readonly createdAt: string;
  readonly seq: number;
  readonly prev: string | null;
  readonly payload: unknown;
  readonly ext?: ProtocolEnvelopeExt;
};

export type ProtocolEnvelope = ProtocolEnvelopeDraft & {
  readonly v: 1;
  readonly cid: string;
  readonly sig: string;
};

declare const STRICT_ENVELOPE_BRAND: unique symbol;
export type StrictParsedEnvelope = Record<string, unknown> & {
  readonly [STRICT_ENVELOPE_BRAND]?: 'strict-parsed';
};

export interface ParseStrictOptions {
  readonly understoodExt?: ReadonlySet<string> | readonly string[];
}

export interface ProtocolVerifyObservability {
  readonly metrics?: MetricsRegistry;
  readonly logger?: Logger;
  readonly correlationId?: string;
}

export interface VerifyProtocolEnvelopeOptions {
  readonly understoodExt?: ReadonlySet<string> | readonly string[];
  readonly observability?: ProtocolVerifyObservability;
}

export interface VerifiedProtocolEnvelope {
  readonly cid: string;
  readonly author: string;
  readonly signerKey: string;
}

const STRICT_PARSED_ENVELOPES = new WeakSet<object>();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function deepFreeze<T>(value: T, seen = new Set<object>()): T {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) deepFreeze(value[i], seen);
  } else {
    for (const k of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[k], seen);
    }
  }
  seen.delete(value);
  return Object.freeze(value);
}

const EMPTY_UNDERSTOOD_SET: ReadonlySet<string> = new Set<string>();

function toUnderstoodSet(input?: ReadonlySet<string> | readonly string[]): ReadonlySet<string> {
  if (!input) return EMPTY_UNDERSTOOD_SET;
  if (Array.isArray(input)) return input.length === 0 ? EMPTY_UNDERSTOOD_SET : new Set(input);
  return input as ReadonlySet<string>;
}

const CID_ENCODE_SCRATCH = new Uint8Array(16384);
const CID_ENCODE_SCRATCH_MAX_CHARS = 5460; // 5460 * 3 = 16380 <= 16384

function validateExt(
  ext: unknown,
  understood: ReadonlySet<string>,
  alreadyStrictJson = false,
): Result<string | undefined, AppError> {
  if (ext === undefined) return ok(undefined);
  if (!isPlainObject(ext)) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'ext', code: 'INVALID_TYPE' }] }));
  }
  let extJson: string | undefined;
  if (alreadyStrictJson) {
    try {
      extJson = canonicalJson(ext);
    } catch {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'ext', code: 'NOT_CANONICALIZABLE' }] }));
    }
    // Every well-formed UTF-16 code unit encodes to <= 3 UTF-8 bytes, so <= 1365 chars is guaranteed <= 4096 bytes.
    if (
      extJson.length > MAX_EXT_BYTES ||
      (extJson.length > 1365 && TEXT_ENCODER.encode(extJson).length > MAX_EXT_BYTES)
    ) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'ext', code: 'MAX_BYTES_EXCEEDED' }] }));
    }
  } else {
    let extBytes: Uint8Array;
    try {
      extBytes = canonicalizeBytes(ext, { maxDepth: MAX_PROTOCOL_ENVELOPE_DEPTH });
    } catch {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'ext', code: 'NOT_CANONICALIZABLE' }] }));
    }
    if (extBytes.length > MAX_EXT_BYTES) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'ext', code: 'MAX_BYTES_EXCEEDED' }] }));
    }
  }
  if (Object.hasOwn(ext, 'crit') && ext['crit'] !== undefined) {
    const crit = ext['crit'];
    if (!Array.isArray(crit) || crit.length < 1 || crit.length > MAX_CRIT_ITEMS) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'ext.crit', code: 'INVALID_CRIT_ARRAY' }] }));
    }
    const seen = new Set<string>();
    for (const member of crit) {
      if (typeof member !== 'string' || member.length === 0 || seen.has(member)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'ext.crit', code: 'INVALID_CRIT_MEMBER' }] }));
      }
      seen.add(member);
      if (!Object.hasOwn(ext, member)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'ext.crit', code: 'MISSING_CRIT_TARGET' }] }));
      }
      if (!understood.has(member)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'ext.crit', code: 'UNKNOWN_CRITICAL_EXT' }] }));
      }
    }
  }
  return ok(extJson);
}

export function didKeyEncode(pub32: Uint8Array): Result<string, AppError> {
  try {
    return ok(didFromPublicKey(pub32));
  } catch {
    return err(federationSignatureErrors.make('FEDERATION_DID_UNSUPPORTED'));
  }
}

export function didKeyDecode(did: string): Result<Uint8Array<ArrayBuffer>, AppError> {
  try {
    return ok(publicKeyFromDid(did));
  } catch {
    return err(federationSignatureErrors.make('FEDERATION_DID_UNSUPPORTED'));
  }
}

export function canonicalize(value: unknown, options: { maxBytes?: number; maxDepth?: number } = {}): Uint8Array {
  return canonicalizeBytes(value, options);
}

const STANDARD_ENVELOPE_KEYS = new Set([
  'author',
  'cid',
  'createdAt',
  'ext',
  'payload',
  'prev',
  'seq',
  'type',
  'v',
  'sig',
]);

function parseStrictRaw(
  text: string | Uint8Array,
  understood: ReadonlySet<string>,
  freezeOutput: boolean,
): Result<{ obj: Record<string, unknown>; extJson?: string }, AppError> {
  let str: string;
  if (typeof text === 'string') {
    str = text;
  } else if (text instanceof Uint8Array) {
    if (text.length > MAX_PROTOCOL_ENVELOPE_BYTES * 4) {
      return err(federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE'));
    }
    try {
      str = TEXT_DECODER.decode(text);
    } catch {
      return err(federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE'));
    }
  } else {
    return err(federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE'));
  }

  let parsed: unknown;
  try {
    parsed = parseStrictJson(str, {
      maxBytes: MAX_PROTOCOL_ENVELOPE_BYTES,
      maxDepth: MAX_PROTOCOL_ENVELOPE_DEPTH,
      maxRawBytes: MAX_PROTOCOL_ENVELOPE_BYTES * 4,
    });
  } catch {
    return err(federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE'));
  }

  if (!isPlainObject(parsed)) {
    return err(federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE'));
  }

  const extRes = validateExt(parsed['ext'], understood, true);
  if (!extRes.ok) {
    return err(extRes.error);
  }

  // Reserved top-level member (IR-014 / KD-56 / OD-34 Option B): after strict parse and ext checks, before version/structure.
  if (Object.hasOwn(parsed, '__proto__')) {
    return err(federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE', { params: { reason: 'reserved_member' } }));
  }

  if (!freezeOutput) {
    return ok({ obj: parsed, extJson: extRes.value });
  }
  const frozen = deepFreeze(parsed) as StrictParsedEnvelope;
  STRICT_PARSED_ENVELOPES.add(frozen);
  return ok({ obj: frozen, extJson: extRes.value });
}

export function parseStrict(
  text: string | Uint8Array,
  options: ParseStrictOptions = {},
): Result<StrictParsedEnvelope, AppError> {
  const res = parseStrictRaw(text, toUnderstoodSet(options.understoodExt), true);
  if (!res.ok) return err(res.error);
  return ok(res.value.obj as StrictParsedEnvelope);
}

export function cidOf(envelope: Readonly<Record<string, unknown>>): Result<string, AppError> {
  if (!isPlainObject(envelope)) {
    return err(federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE'));
  }
  if (Object.hasOwn(envelope, '__proto__')) {
    return err(federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE', { params: { reason: 'reserved_member' } }));
  }
  const unsignedBody: Record<string, unknown> = {};
  for (const k of Object.keys(envelope)) {
    if (k === 'cid' || k === 'sig') continue;
    Object.defineProperty(unsignedBody, k, {
      value: envelope[k],
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  let bytes: Uint8Array;
  try {
    bytes = canonicalizeBytes(unsignedBody, {
      maxBytes: MAX_PROTOCOL_ENVELOPE_BYTES,
      maxDepth: MAX_PROTOCOL_ENVELOPE_DEPTH,
    });
  } catch {
    return err(federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE'));
  }
  return ok(`sha256-${federationCryptoOps.sha256Base64url(bytes)}`);
}

export function signProtocolEnvelope(
  draft: ProtocolEnvelopeDraft,
  signingKey: Uint8Array,
  signerKey?: string,
): Result<ProtocolEnvelope, AppError> {
  if (!isPlainObject(draft)) {
    return err(federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE'));
  }
  if (Object.hasOwn(draft, '__proto__')) {
    return err(federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE', { params: { reason: 'reserved_member' } }));
  }
  if (!(signingKey instanceof Uint8Array) || signingKey.length !== 32) {
    return err(federationSignatureErrors.make('FED_SIGNATURE_INVALID'));
  }
  if (draft.v !== 1) {
    return err(appError('UNSUPPORTED_SCHEMA_VERSION'));
  }
  if (
    typeof draft.type !== 'string' ||
    draft.type.length === 0 ||
    typeof draft.createdAt !== 'string' ||
    !Number.isFinite(Date.parse(draft.createdAt)) ||
    typeof draft.seq !== 'number' ||
    !Number.isInteger(draft.seq) ||
    draft.seq < 1 ||
    (draft.prev !== null && typeof draft.prev !== 'string') ||
    !Object.hasOwn(draft, 'payload') ||
    draft.payload === undefined
  ) {
    return err(federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE'));
  }
  const authorCheck = didKeyDecode(draft.author);
  if (!authorCheck.ok) return err(authorCheck.error);

  let extObj: Record<string, unknown> | undefined;
  if (draft.ext !== undefined) {
    if (!isPlainObject(draft.ext)) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'ext', code: 'INVALID_TYPE' }] }));
    }
    extObj = { ...draft.ext };
  }
  if (signerKey !== undefined) {
    const skCheck = didKeyDecode(signerKey);
    if (!skCheck.ok) return err(skCheck.error);
    extObj = { ...(extObj ?? {}), signerKey };
  } else if (extObj && extObj['signerKey'] !== undefined) {
    if (typeof extObj['signerKey'] !== 'string') {
      return err(federationSignatureErrors.make('FEDERATION_DID_UNSUPPORTED'));
    }
    const skCheck = didKeyDecode(extObj['signerKey']);
    if (!skCheck.ok) return err(skCheck.error);
  }

  if (extObj !== undefined) {
    const extRes = validateExt(extObj, new Set(Array.isArray(extObj['crit']) ? (extObj['crit'] as string[]) : []));
    if (!extRes.ok) return err(extRes.error);
  }

  const body: Record<string, unknown> = {
    v: 1,
    type: draft.type,
    author: draft.author,
    createdAt: draft.createdAt,
    seq: draft.seq,
    prev: draft.prev,
    payload: draft.payload,
  };
  if (extObj !== undefined) body['ext'] = extObj;

  let unsignedBytes: Uint8Array;
  try {
    unsignedBytes = canonicalizeBytes(body, {
      maxBytes: MAX_PROTOCOL_ENVELOPE_BYTES,
      maxDepth: MAX_PROTOCOL_ENVELOPE_DEPTH,
    });
  } catch {
    return err(federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE'));
  }

  const cid = `sha256-${federationCryptoOps.sha256Base64url(unsignedBytes)}`;
  const withCid: Record<string, unknown> = { ...body, cid };
  const prefixLen = 12 + draft.author.length;
  let signBytes: Uint8Array | null = null;
  if (unsignedBytes.length > prefixLen && unsignedBytes[prefixLen] === 0x2c) {
    signBytes = spliceCidIntoBytes(unsignedBytes, prefixLen, cid);
    if (!signBytes) {
      return err(federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE'));
    }
  } else {
    try {
      signBytes = canonicalizeBytes(withCid, {
        maxBytes: MAX_PROTOCOL_ENVELOPE_BYTES,
        maxDepth: MAX_PROTOCOL_ENVELOPE_DEPTH,
      });
    } catch {
      return err(federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE'));
    }
  }

  // Final serialized envelope includes ,"sig":"<86 base64url chars>" (95 ASCII bytes).
  if (signBytes.length + 95 > MAX_PROTOCOL_ENVELOPE_BYTES) {
    return err(federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE'));
  }

  let sigBytes: Uint8Array;
  try {
    sigBytes = federationCryptoOps.ed25519Sign(signBytes, signingKey);
  } catch {
    return err(federationSignatureErrors.make('FED_SIGNATURE_INVALID'));
  }

  const signed = deepFreeze({
    ...withCid,
    sig: encodeBase64url(sigBytes),
  }) as unknown as ProtocolEnvelope;
  STRICT_PARSED_ENVELOPES.add(signed);
  return ok(signed);
}

const CID_FIELD_PREFIX = new Uint8Array([0x2c, 0x22, 0x63, 0x69, 0x64, 0x22, 0x3a, 0x22]); // ,"cid":"

function spliceCidIntoBytes(unsignedBytes: Uint8Array, prefixLen: number, cid: string): Uint8Array | null {
  const cidLen = cid.length;
  const insertLen = 9 + cidLen;
  const total = unsignedBytes.length + insertLen;
  if (total > MAX_PROTOCOL_ENVELOPE_BYTES) return null;
  const signedBytes = new Uint8Array(total);
  signedBytes.set(unsignedBytes.subarray(0, prefixLen), 0);
  signedBytes.set(CID_FIELD_PREFIX, prefixLen);
  const cidStart = prefixLen + 8;
  for (let i = 0; i < cidLen; i++) {
    signedBytes[cidStart + i] = cid.charCodeAt(i);
  }
  signedBytes[cidStart + cidLen] = 0x22;
  signedBytes.set(unsignedBytes.subarray(prefixLen), prefixLen + insertLen);
  return signedBytes;
}

type VerifyOutcomeLabel = 'ok' | 'invalid' | 'cid_mismatch' | 'malformed' | 'unsupported_did';

const OUTCOME_LABELS: Record<VerifyOutcomeLabel, { readonly outcome: VerifyOutcomeLabel }> = {
  ok: { outcome: 'ok' },
  invalid: { outcome: 'invalid' },
  cid_mismatch: { outcome: 'cid_mismatch' },
  malformed: { outcome: 'malformed' },
  unsupported_did: { outcome: 'unsupported_did' },
};

interface CachedVerifyMetrics {
  readonly counter: Counter;
  readonly histogram: Histogram;
}

const VERIFY_METRICS_CACHE = new WeakMap<MetricsRegistry, CachedVerifyMetrics>();

function getVerifyMetrics(registry: MetricsRegistry): CachedVerifyMetrics {
  let cached = VERIFY_METRICS_CACHE.get(registry);
  if (!cached) {
    cached = {
      counter: registry.counter({
        name: 'classrup_federation_signature_verify_total',
        help: 'Federation protocol envelope verification outcomes.',
        labels: ['outcome'],
      }),
      histogram: registry.histogram({
        name: 'classrup_federation_signature_verify_duration_ms',
        help: 'Federation protocol envelope verification duration in milliseconds.',
        labels: ['outcome'],
      }),
    };
    VERIFY_METRICS_CACHE.set(registry, cached);
  }
  return cached;
}

function outcomeForError(code: string): VerifyOutcomeLabel {
  if (code === 'FEDERATION_CID_MISMATCH') return 'cid_mismatch';
  if (code === 'FEDERATION_DID_UNSUPPORTED') return 'unsupported_did';
  if (code === 'FEDERATION_ENVELOPE_NOT_CANONICALIZABLE' || code === 'VALIDATION_FAILED' || code === 'UNSUPPORTED_SCHEMA_VERSION') {
    return 'malformed';
  }
  return 'invalid';
}

function recordVerifyObservability(
  obs: ProtocolVerifyObservability | undefined,
  outcome: VerifyOutcomeLabel,
  durationMs: number,
  envObj: Record<string, unknown> | undefined,
  errorCode?: string,
): void {
  if (!obs) return;
  if (obs.metrics) {
    const handles = getVerifyMetrics(obs.metrics);
    const label = OUTCOME_LABELS[outcome];
    handles.counter.inc(label);
    handles.histogram.observe(label, durationMs);
  }
  if (obs.logger && errorCode !== undefined) {
    const cidVal = typeof envObj?.['cid'] === 'string' ? envObj['cid'].slice(0, 12) : 'unknown';
    const authorVal = typeof envObj?.['author'] === 'string' ? envObj['author'].slice(0, 16) : 'unknown';
    obs.logger.warn('federation.signature.invalid', {
      cidPrefix: cidVal,
      authorPrefix: authorVal,
      code: errorCode,
      ...(obs.correlationId ? { correlationId: obs.correlationId } : {}),
    });
  }
}

interface PreparedProtocolVerification {
  readonly envObj: Record<string, unknown>;
  readonly claimedCid: string;
  readonly author: string;
  readonly signerKey: string;
  readonly verifyPub: Uint8Array;
  readonly sigBytes: Uint8Array;
  readonly signedBytes: Uint8Array;
}

function prepareProtocolVerification(
  envelope: StrictParsedEnvelope | string | Uint8Array,
  options: VerifyProtocolEnvelopeOptions,
): Result<PreparedProtocolVerification, { error: AppError; envObj?: Record<string, unknown> }> {
  const understood = toUnderstoodSet(options.understoodExt);

  let envObj: Record<string, unknown>;
  let extJson: string | undefined;
  if (typeof envelope === 'string' || envelope instanceof Uint8Array) {
    const parsed = parseStrictRaw(envelope, understood, false);
    if (!parsed.ok) return err({ error: parsed.error });
    envObj = parsed.value.obj;
    extJson = parsed.value.extJson;
  } else if (isPlainObject(envelope) && STRICT_PARSED_ENVELOPES.has(envelope)) {
    envObj = envelope;
    const extRes = validateExt(envObj['ext'], understood, true);
    if (!extRes.ok) return err({ error: extRes.error, envObj });
    extJson = extRes.value;
  } else {
    return err({
      error: federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE', { params: { reason: 'unparsed_object' } }),
    });
  }

  // Reserved top-level member (IR-014 / KD-56 / OD-34 Option B): reject before version/structure checks.
  if (Object.hasOwn(envObj, '__proto__')) {
    return err({
      error: federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE', { params: { reason: 'reserved_member' } }),
      envObj,
    });
  }

  // Schema version & required structure
  if (envObj['v'] === undefined) {
    return err({ error: federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE'), envObj });
  }
  if (envObj['v'] !== 1) {
    return err({ error: appError('UNSUPPORTED_SCHEMA_VERSION'), envObj });
  }
  const typeVal = envObj['type'];
  const authorVal = envObj['author'];
  const createdAtVal = envObj['createdAt'];
  const seqVal = envObj['seq'];
  const prevVal = envObj['prev'];
  if (
    typeof typeVal !== 'string' ||
    typeVal.length === 0 ||
    typeof authorVal !== 'string' ||
    typeof createdAtVal !== 'string' ||
    !Number.isFinite(Date.parse(createdAtVal)) ||
    typeof seqVal !== 'number' ||
    !Number.isInteger(seqVal) ||
    seqVal < 1 ||
    (prevVal !== null && typeof prevVal !== 'string')
  ) {
    return err({ error: federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE'), envObj });
  }

  // V03: author must be Ed25519 did:key
  const authorRes = didKeyDecode(authorVal);
  if (!authorRes.ok) return err({ error: authorRes.error, envObj });

  // V07: ext.signerKey, if present, must be Ed25519 did:key
  let signerKey = authorVal;
  let verifyPub = authorRes.value;
  const ext = envObj['ext'];
  if (isPlainObject(ext) && ext['signerKey'] !== undefined) {
    if (typeof ext['signerKey'] !== 'string') {
      return err({ error: federationSignatureErrors.make('FEDERATION_DID_UNSUPPORTED'), envObj });
    }
    const signerRes = didKeyDecode(ext['signerKey']);
    if (!signerRes.ok) return err({ error: signerRes.error, envObj });
    signerKey = ext['signerKey'];
    verifyPub = signerRes.value;
  }

  // V02: sig must be unpadded base64url decoding to exactly 64 bytes
  const sigStr = envObj['sig'];
  if (typeof sigStr !== 'string') {
    return err({ error: federationSignatureErrors.make('FED_SIGNATURE_INVALID'), envObj });
  }
  let sigBytes: Uint8Array;
  try {
    sigBytes = decodeBase64url(sigStr, 64);
    if (sigBytes.length !== 64) {
      return err({ error: federationSignatureErrors.make('FED_SIGNATURE_INVALID'), envObj });
    }
  } catch {
    return err({ error: federationSignatureErrors.make('FED_SIGNATURE_INVALID'), envObj });
  }

  // V05: claimed cid must match recomputed cid over envelope minus sig and cid
  const claimedCid = envObj['cid'];
  if (typeof claimedCid !== 'string' || !CID_RE.test(claimedCid)) {
    return err({ error: federationSignatureErrors.make('FEDERATION_CID_MISMATCH'), envObj });
  }

  let allStandardKeys = true;
  let hasPayload = false;
  for (const k in envObj) {
    if (!Object.hasOwn(envObj, k)) continue;
    if (k === 'payload') {
      hasPayload = true;
    } else if (!STANDARD_ENVELOPE_KEYS.has(k)) {
      allStandardKeys = false;
      break;
    }
  }

  let unsignedJson: string;
  let unsignedBody: Record<string, unknown> | null = null;
  const directStandard = allStandardKeys && hasPayload;
  try {
    // envObj already passed parseStrictJson or STRICT_PARSED_ENVELOPES domain validation and depth <= 32.
    if (directStandard) {
      const prevJson = prevVal === null ? 'null' : JSON.stringify(prevVal);
      const extPart = extJson !== undefined ? `"ext":${extJson},` : '';
      unsignedJson =
        `{"author":"${authorVal}","createdAt":${JSON.stringify(createdAtVal)},${extPart}` +
        `"payload":${canonicalJson(envObj['payload'])},"prev":${prevJson},` +
        `"seq":${JSON.stringify(seqVal)},"type":${JSON.stringify(typeVal)},"v":1}`;
    } else {
      // Top-level own __proto__ was already rejected above, so a fast-mode plain object is prototype-safe.
      unsignedBody = {};
      for (const k in envObj) {
        if (!Object.hasOwn(envObj, k) || k === 'cid' || k === 'sig') continue;
        unsignedBody[k] = envObj[k];
      }
      unsignedJson = canonicalJson(unsignedBody);
    }
  } catch {
    return err({ error: federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE'), envObj });
  }

  let unsignedBytes: Uint8Array;
  if (unsignedJson.length <= CID_ENCODE_SCRATCH_MAX_CHARS) {
    const { written } = TEXT_ENCODER.encodeInto(unsignedJson, CID_ENCODE_SCRATCH);
    unsignedBytes = CID_ENCODE_SCRATCH.subarray(0, written);
  } else {
    unsignedBytes = TEXT_ENCODER.encode(unsignedJson);
  }
  if (unsignedBytes.length > MAX_PROTOCOL_ENVELOPE_BYTES) {
    return err({ error: federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE'), envObj });
  }

  const computedCid = `sha256-${federationCryptoOps.sha256Base64url(unsignedBytes)}`;
  if (computedCid !== claimedCid) {
    return err({ error: federationSignatureErrors.make('FEDERATION_CID_MISMATCH'), envObj });
  }

  // Build JCS(envelope minus sig): splice "cid":"..." directly for standard-key envelopes, else full JCS
  let signedBytes: Uint8Array | null = null;
  if (directStandard) {
    // authorVal passed didKeyDecode so it is pure ASCII base58 with no JSON escapes; `{"author":"` is 11 bytes + `"` = 12.
    signedBytes = spliceCidIntoBytes(unsignedBytes, 12 + authorVal.length, claimedCid);
    if (!signedBytes) {
      return err({ error: federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE'), envObj });
    }
  } else if (allStandardKeys) {
    const authorPrefixStr = `{"author":"${authorVal}"`;
    const prefixLen = authorPrefixStr.length;
    if (unsignedJson.startsWith(authorPrefixStr) && unsignedJson.charCodeAt(prefixLen) === 0x2c) {
      signedBytes = spliceCidIntoBytes(unsignedBytes, prefixLen, claimedCid);
      if (!signedBytes) {
        return err({ error: federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE'), envObj });
      }
    } else {
      allStandardKeys = false;
    }
  }
  if (!signedBytes) {
    unsignedBody!['cid'] = claimedCid;
    try {
      signedBytes = TEXT_ENCODER.encode(canonicalJson(unsignedBody!));
    } catch {
      return err({ error: federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE'), envObj });
    }
    if (signedBytes.length > MAX_PROTOCOL_ENVELOPE_BYTES) {
      return err({ error: federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE'), envObj });
    }
  }

  return ok({
    envObj,
    claimedCid,
    author: authorVal,
    signerKey,
    verifyPub,
    sigBytes,
    signedBytes,
  });
}

export function verifyProtocolEnvelope(
  envelope: StrictParsedEnvelope | string | Uint8Array,
  options: VerifyProtocolEnvelopeOptions = {},
): Result<VerifiedProtocolEnvelope, AppError> {
  const obs = options.observability;
  const started = obs?.metrics ? performance.now() : 0;
  const prep = prepareProtocolVerification(envelope, options);
  if (!prep.ok) {
    recordVerifyObservability(
      obs,
      outcomeForError(prep.error.error.code),
      obs?.metrics ? performance.now() - started : 0,
      prep.error.envObj,
      prep.error.error.code,
    );
    return err(prep.error.error);
  }
  const { envObj, claimedCid, author, signerKey, verifyPub, sigBytes, signedBytes } = prep.value;
  if (!federationCryptoOps.ed25519VerifyStrict(sigBytes, signedBytes, verifyPub)) {
    const sigErr = federationSignatureErrors.make('FED_SIGNATURE_INVALID');
    recordVerifyObservability(obs, 'invalid', obs?.metrics ? performance.now() - started : 0, envObj, sigErr.code);
    return err(sigErr);
  }
  recordVerifyObservability(obs, 'ok', obs?.metrics ? performance.now() - started : 0, envObj);
  return ok({ cid: claimedCid, author, signerKey });
}

export async function verifyProtocolEnvelopeAsync(
  envelope: StrictParsedEnvelope | string | Uint8Array,
  options: VerifyProtocolEnvelopeOptions = {},
): Promise<Result<VerifiedProtocolEnvelope, AppError>> {
  const obs = options.observability;
  const started = obs?.metrics ? performance.now() : 0;
  const prep = prepareProtocolVerification(envelope, options);
  if (!prep.ok) {
    recordVerifyObservability(
      obs,
      outcomeForError(prep.error.error.code),
      obs?.metrics ? performance.now() - started : 0,
      prep.error.envObj,
      prep.error.error.code,
    );
    return err(prep.error.error);
  }
  const { envObj, claimedCid, author, signerKey, verifyPub, sigBytes, signedBytes } = prep.value;
  if (!(await federationCryptoOps.ed25519VerifyStrictAsync(sigBytes, signedBytes, verifyPub))) {
    const sigErr = federationSignatureErrors.make('FED_SIGNATURE_INVALID');
    recordVerifyObservability(obs, 'invalid', obs?.metrics ? performance.now() - started : 0, envObj, sigErr.code);
    return err(sigErr);
  }
  recordVerifyObservability(obs, 'ok', obs?.metrics ? performance.now() - started : 0, envObj);
  return ok({ cid: claimedCid, author, signerKey });
}

export interface RelaySigningServiceConfig {
  readonly privateKey: Uint8Array;
  readonly keyId?: string;
}

export interface RelaySigningDiagnostics {
  readonly keyId: string;
  readonly signedEnvelopes: number;
  readonly signedRequests: number;
}

export interface SignableHttpRequestInput {
  readonly method: string;
  readonly targetUri: string;
  readonly body?: Uint8Array | string;
  readonly headers?: Readonly<Record<string, string>>;
}

export type SignHttpRequestFn = (
  req: SignableHttpRequestInput,
  key: Uint8Array,
  keyid: string,
  nonce: string,
  nowMs: number,
  options?: { readonly profile?: 'device' | 'relay'; readonly expiresInSec?: number },
) => Result<{ 'Signature-Input': string; Signature: string; 'Content-Digest': string }, AppError>;

export function createRelaySigningServiceWithRequestSigner(
  config: RelaySigningServiceConfig,
  signRequestFn: SignHttpRequestFn,
) {
  if (!(config.privateKey instanceof Uint8Array) || config.privateKey.length !== 32) {
    throw new Error('Relay privateKey must be 32 bytes');
  }
  const keyCopy = new Uint8Array(config.privateKey);
  const pubKey = ed25519GetPublicKey(keyCopy);
  const keyId = config.keyId ?? didFromPublicKey(pubKey);
  let signedEnvelopes = 0;
  let signedRequests = 0;

  return Object.freeze({
    keyId,
    get publicKey(): Uint8Array {
      return new Uint8Array(pubKey);
    },
    signEnvelope(draft: ProtocolEnvelopeDraft): Result<ProtocolEnvelope, AppError> {
      const res = signProtocolEnvelope(draft, keyCopy);
      if (res.ok) signedEnvelopes++;
      return res;
    },
    signRequest(
      req: SignableHttpRequestInput,
      nonce: string,
      nowMs: number,
      options: { readonly profile?: 'device' | 'relay'; readonly expiresInSec?: number } = { profile: 'relay' },
    ): Result<{ 'Signature-Input': string; Signature: string; 'Content-Digest': string }, AppError> {
      const res = signRequestFn(req, keyCopy, keyId, nonce, nowMs, options);
      if (res.ok) signedRequests++;
      return res;
    },
    diagnostics(): RelaySigningDiagnostics {
      return Object.freeze({
        keyId,
        signedEnvelopes,
        signedRequests,
      });
    },
    toJSON(): RelaySigningDiagnostics {
      return Object.freeze({
        keyId,
        signedEnvelopes,
        signedRequests,
      });
    },
  });
}
