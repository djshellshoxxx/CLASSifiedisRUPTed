// F11.S01.M03 Protocol Envelope Signatures (PS-085).
// Consumes JCS, strict JSON, Ed25519, SHA-256, base64url, and did:key solely from @classrup/security.
import {
  appError,
  defineErrors,
  err,
  ok,
  type AppError,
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

function toUnderstoodSet(input?: ReadonlySet<string> | readonly string[]): ReadonlySet<string> {
  if (!input) return new Set<string>();
  return input instanceof Set ? input : new Set(input);
}

function validateExt(ext: unknown, understood: ReadonlySet<string>): Result<void, AppError> {
  if (ext === undefined) return ok(undefined);
  if (!isPlainObject(ext)) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'ext', code: 'INVALID_TYPE' }] }));
  }
  let extBytes: Uint8Array;
  try {
    extBytes = canonicalizeBytes(ext, { maxDepth: MAX_PROTOCOL_ENVELOPE_DEPTH });
  } catch {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'ext', code: 'NOT_CANONICALIZABLE' }] }));
  }
  if (extBytes.length > MAX_EXT_BYTES) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'ext', code: 'MAX_BYTES_EXCEEDED' }] }));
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
  return ok(undefined);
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
): Result<Record<string, unknown>, AppError> {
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

  const extRes = validateExt(parsed['ext'], understood);
  if (!extRes.ok) {
    return err(extRes.error);
  }

  // Reserved top-level member (IR-014 / KD-56 / OD-34 Option B): after strict parse and ext checks, before version/structure.
  if (Object.hasOwn(parsed, '__proto__')) {
    return err(federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE', { params: { reason: 'reserved_member' } }));
  }

  if (!freezeOutput) {
    return ok(parsed);
  }
  const frozen = deepFreeze(parsed) as StrictParsedEnvelope;
  STRICT_PARSED_ENVELOPES.add(frozen);
  return ok(frozen);
}

export function parseStrict(
  text: string | Uint8Array,
  options: ParseStrictOptions = {},
): Result<StrictParsedEnvelope, AppError> {
  return parseStrictRaw(text, toUnderstoodSet(options.understoodExt), true) as Result<StrictParsedEnvelope, AppError>;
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

  const cidRes = cidOf(body);
  if (!cidRes.ok) return err(cidRes.error);

  const withCid: Record<string, unknown> = { ...body, cid: cidRes.value };
  let signBytes: Uint8Array;
  try {
    signBytes = canonicalizeBytes(withCid, {
      maxBytes: MAX_PROTOCOL_ENVELOPE_BYTES,
      maxDepth: MAX_PROTOCOL_ENVELOPE_DEPTH,
    });
  } catch {
    return err(federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE'));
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

type VerifyOutcomeLabel = 'ok' | 'invalid' | 'cid_mismatch' | 'malformed' | 'unsupported_did';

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
    obs.metrics
      .counter({
        name: 'classrup_federation_signature_verify_total',
        help: 'Federation protocol envelope verification outcomes.',
        labels: ['outcome'],
      })
      .inc({ outcome });
    obs.metrics
      .histogram({
        name: 'classrup_federation_signature_verify_duration_ms',
        help: 'Federation protocol envelope verification duration in milliseconds.',
        labels: ['outcome'],
      })
      .observe({ outcome }, durationMs);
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
  if (typeof envelope === 'string' || envelope instanceof Uint8Array) {
    const parsed = parseStrictRaw(envelope, understood, false);
    if (!parsed.ok) return err({ error: parsed.error });
    envObj = parsed.value;
  } else if (isPlainObject(envelope) && STRICT_PARSED_ENVELOPES.has(envelope)) {
    envObj = envelope;
    const extRes = validateExt(envObj['ext'], understood);
    if (!extRes.ok) return err({ error: extRes.error, envObj });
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
  if (
    typeof envObj['type'] !== 'string' ||
    envObj['type'].length === 0 ||
    typeof envObj['author'] !== 'string' ||
    typeof envObj['createdAt'] !== 'string' ||
    !Number.isFinite(Date.parse(envObj['createdAt'])) ||
    typeof envObj['seq'] !== 'number' ||
    !Number.isInteger(envObj['seq']) ||
    envObj['seq'] < 1 ||
    (envObj['prev'] !== null && typeof envObj['prev'] !== 'string')
  ) {
    return err({ error: federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE'), envObj });
  }

  // V03: author must be Ed25519 did:key
  const authorRes = didKeyDecode(envObj['author']);
  if (!authorRes.ok) return err({ error: authorRes.error, envObj });

  // V07: ext.signerKey, if present, must be Ed25519 did:key
  let signerKey = envObj['author'];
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

  const unsignedBody: Record<string, unknown> = Object.create(null);
  let allStandardKeys = true;
  const keys = Object.keys(envObj);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    if (!STANDARD_ENVELOPE_KEYS.has(k)) allStandardKeys = false;
    if (k === 'cid' || k === 'sig') continue;
    unsignedBody[k] = envObj[k];
  }

  let unsignedBytes: Uint8Array;
  try {
    unsignedBytes = canonicalizeBytes(unsignedBody, {
      maxBytes: MAX_PROTOCOL_ENVELOPE_BYTES,
      maxDepth: MAX_PROTOCOL_ENVELOPE_DEPTH,
    });
  } catch {
    return err({ error: federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE'), envObj });
  }

  const computedCid = `sha256-${federationCryptoOps.sha256Base64url(unsignedBytes)}`;
  if (computedCid !== claimedCid) {
    return err({ error: federationSignatureErrors.make('FEDERATION_CID_MISMATCH'), envObj });
  }

  // Build JCS(envelope minus sig): splice "cid":"..." directly for standard-key envelopes, else full JCS
  let signedBytes: Uint8Array;
  if (allStandardKeys) {
    const authorPrefix = TEXT_ENCODER.encode(`{"author":"${envObj['author']}"`);
    const cidInsertion = TEXT_ENCODER.encode(`,"cid":"${claimedCid}"`);
    let matchesPrefix = unsignedBytes.length > authorPrefix.length && unsignedBytes[authorPrefix.length] === 0x2c;
    if (matchesPrefix) {
      for (let i = 0; i < authorPrefix.length; i++) {
        if (unsignedBytes[i] !== authorPrefix[i]) {
          matchesPrefix = false;
          break;
        }
      }
    }
    if (matchesPrefix) {
      const total = unsignedBytes.length + cidInsertion.length;
      if (total > MAX_PROTOCOL_ENVELOPE_BYTES) {
        return err({ error: federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE'), envObj });
      }
      signedBytes = new Uint8Array(total);
      signedBytes.set(authorPrefix, 0);
      signedBytes.set(cidInsertion, authorPrefix.length);
      signedBytes.set(unsignedBytes.subarray(authorPrefix.length), authorPrefix.length + cidInsertion.length);
    } else {
      allStandardKeys = false;
    }
  }
  if (!allStandardKeys) {
    const signedBody: Record<string, unknown> = { ...unsignedBody, cid: claimedCid };
    try {
      signedBytes = canonicalizeBytes(signedBody, {
        maxBytes: MAX_PROTOCOL_ENVELOPE_BYTES,
        maxDepth: MAX_PROTOCOL_ENVELOPE_DEPTH,
      });
    } catch {
      return err({ error: federationSignatureErrors.make('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE'), envObj });
    }
  }

  return ok({
    envObj,
    claimedCid,
    author: envObj['author'],
    signerKey,
    verifyPub,
    sigBytes,
    signedBytes: signedBytes!,
  });
}

export function verifyProtocolEnvelope(
  envelope: StrictParsedEnvelope | string | Uint8Array,
  options: VerifyProtocolEnvelopeOptions = {},
): Result<VerifiedProtocolEnvelope, AppError> {
  const started = performance.now();
  const prep = prepareProtocolVerification(envelope, options);
  if (!prep.ok) {
    recordVerifyObservability(
      options.observability,
      outcomeForError(prep.error.error.code),
      performance.now() - started,
      prep.error.envObj,
      prep.error.error.code,
    );
    return err(prep.error.error);
  }
  const { envObj, claimedCid, author, signerKey, verifyPub, sigBytes, signedBytes } = prep.value;
  if (!federationCryptoOps.ed25519VerifyStrict(sigBytes, signedBytes, verifyPub)) {
    const sigErr = federationSignatureErrors.make('FED_SIGNATURE_INVALID');
    recordVerifyObservability(options.observability, 'invalid', performance.now() - started, envObj, sigErr.code);
    return err(sigErr);
  }
  recordVerifyObservability(options.observability, 'ok', performance.now() - started, envObj);
  return ok({ cid: claimedCid, author, signerKey });
}

export async function verifyProtocolEnvelopeAsync(
  envelope: StrictParsedEnvelope | string | Uint8Array,
  options: VerifyProtocolEnvelopeOptions = {},
): Promise<Result<VerifiedProtocolEnvelope, AppError>> {
  const started = performance.now();
  const prep = prepareProtocolVerification(envelope, options);
  if (!prep.ok) {
    recordVerifyObservability(
      options.observability,
      outcomeForError(prep.error.error.code),
      performance.now() - started,
      prep.error.envObj,
      prep.error.error.code,
    );
    return err(prep.error.error);
  }
  const { envObj, claimedCid, author, signerKey, verifyPub, sigBytes, signedBytes } = prep.value;
  if (!(await federationCryptoOps.ed25519VerifyStrictAsync(sigBytes, signedBytes, verifyPub))) {
    const sigErr = federationSignatureErrors.make('FED_SIGNATURE_INVALID');
    recordVerifyObservability(options.observability, 'invalid', performance.now() - started, envObj, sigErr.code);
    return err(sigErr);
  }
  recordVerifyObservability(options.observability, 'ok', performance.now() - started, envObj);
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
