// Domain-separated signature envelope (classrup.security.envelope/v1) for F16.S02.M03.
// Imports all JCS, SHA-256, Ed25519, base64url, and did:key primitives exclusively from ../index.ts.
import {
  appError,
  defineErrors,
  err,
  ok,
  z,
  type AppError,
  type Logger,
  type MetricsRegistry,
  type Result,
} from '@classrup/kernel';
import {
  canonicalizeBytes,
  decodeBase64url,
  ed25519VerifyStrictAsync,
  encodeBase64url,
  jcs,
  parseStrictJson,
  publicKeyFromDid,
  sha256Base64url,
} from '../index.ts';
import { INVENTORY_BY_CONTEXT } from './inventory.ts';

export const ENVELOPE_FORMAT = 'classrup.security.envelope/v1';
export const MAX_PAYLOAD_BYTES = 65536;

const TEXT_ENCODER = new TextEncoder();
const HEADER_KEYS = new Set(['v', 'ctx', 'kid', 'alg', 'signedAt', 'payloadHash']);
const ENVELOPE_KEYS = new Set(['v', 'ctx', 'kid', 'alg', 'signedAt', 'payloadHash', 'payload', 'sig']);
const CID_RE = /^sha256-[A-Za-z0-9_-]{43}$/;
const SKEW_CLAIM_WINDOW_MS = 5 * 60 * 1000;
const RELAY_STATUS_MAX_AGE_MS = 60 * 1000;

export const securitySignatureErrors = defineErrors({
  SECURITY_SIGNATURE_INVALID: { status: 422, retryable: false },
  SECURITY_CONTEXT_MISMATCH: { status: 422, retryable: false },
  SECURITY_PAYLOAD_NOT_CANONICAL: { status: 422, retryable: false },
  SECURITY_SIGNER_UNKNOWN: { status: 422, retryable: false },
  SECURITY_BINDING_MISMATCH: { status: 422, retryable: false },
  SECURITY_KEY_REVOKED: { status: 422, retryable: false },
  SECURITY_PAYLOAD_HASH_MISMATCH: { status: 422, retryable: false },
});

export type SecuritySignatureErrorCode = keyof typeof securitySignatureErrors.codes;

export const SIGNATURE_HONESTY_NOTES: Readonly<Record<'en' | 'de' | 'fr' | 'es', string>> = Object.freeze({
  en: 'A valid signature shows only that the key holder asserted this statement. It is not proof of physical arrival, shipment, payment, or real-world identity.',
  de: 'Eine gültige Signatur belegt nur, dass der Schlüsselinhaber diese Aussage erklärt hat. Sie beweist weder physische Übergabe, Versand, Zahlung noch reale Identität.',
  fr: 'Une signature valide montre uniquement que le détenteur de la clé a affirmé cette déclaration. Elle ne prouve ni remise physique, ni envoi, ni paiement, ni identité réelle.',
  es: 'Una firma válida solo demuestra que el titular de la clave afirmó esta declaración. No prueba recepción física, envío, pago ni identidad real.',
});

export type KeyRole = 'device' | 'relay' | 'release' | 'root';

export interface KeyHandle {
  readonly kid: string;
  readonly role: KeyRole;
  readonly publicKey?: Uint8Array;
  sign(bytes: Uint8Array): Uint8Array | Promise<Uint8Array>;
}

export interface SecurityEnvelopeHeader {
  readonly v: 1;
  readonly ctx: string;
  readonly kid: string;
  readonly alg: 'ed25519';
  readonly signedAt: string;
  readonly payloadHash: string;
}

export interface SecurityEnvelope extends SecurityEnvelopeHeader {
  readonly payload?: unknown;
  readonly sig: string;
}

export interface SignOptions {
  readonly inline?: boolean;
  readonly signedAt?: string;
  readonly now?: number;
}

export type KeyStatusValue = 'active' | 'revocation_pending' | 'contested' | 'revoked' | 'expired' | 'unknown';
export type FreshnessClass = 'fresh' | 'stale' | 'unknown';
export type VerifyFlag = 'clockClaim' | 'finalStatement';

export interface KeyStatusInput {
  readonly status: KeyStatusValue;
  readonly keyId?: string;
  readonly publicKey?: Uint8Array | string;
  readonly freshnessClass?: FreshnessClass;
  readonly freshnessCheckedAt?: string;
  readonly freshnessIssuedAt?: string;
  readonly freshnessAgeMs?: number;
  readonly independentSources?: number;
  readonly finalListed?: boolean;
  readonly revocationReason?: string;
  readonly revokedAt?: string;
  readonly revocationEffectiveFrom?: string;
}

export type KeyStatusSource =
  | KeyStatusInput
  | null
  | undefined
  | Promise<KeyStatusInput | null | undefined>
  | (() => KeyStatusInput | null | undefined | Promise<KeyStatusInput | null | undefined>);

export interface VerifyExpectations {
  readonly expectedContext: string;
  readonly expectedBinding?: Readonly<Record<string, unknown>>;
}

export interface VerifyObservability {
  readonly metrics?: MetricsRegistry;
  readonly logger?: Logger;
  readonly correlationId?: string;
}

export interface VerifyOptions {
  readonly now?: number;
  readonly mode?: 'vault' | 'relay';
  readonly keyStatusTimeoutMs?: number;
  readonly observability?: VerifyObservability;
}

export interface VerifyResult {
  readonly accepted: boolean;
  readonly reason?: string;
  readonly error?: AppError;
  readonly signatureValid: boolean;
  readonly contextOk: boolean;
  readonly bindingOk: boolean;
  readonly payloadHashOk: boolean;
  readonly keyStatus: KeyStatusValue;
  readonly freshnessClass: FreshnessClass;
  readonly flags: readonly VerifyFlag[];
}

const CONTEXT_SCHEMAS: Readonly<Record<string, z.ZodType<unknown>>> = {
  'classrup/consent/v1': z.looseObject({
    subjectType: z.string().max(4096).min(1),
    subjectRef: z.string().max(4096).min(1),
    subjectRevision: z.number().int().nonnegative(),
    subjectRevisionHash: z.string().max(512).min(1),
    statementKey: z.string().max(512).min(1),
  }),
  'classrup/receipt/v1': z.looseObject({
    claimCid: z.string().max(512).min(1),
    dealId: z.string().max(512).min(1),
    contextCid: z.string().max(4096).min(1),
    amount: z.unknown(),
    method: z.string().max(256).min(1),
  }),
  'classrup/revocation-list/v1': z.looseObject({
    relayId: z.string().max(512).min(1),
    listSeq: z.number().int().nonnegative(),
    issuedAt: z.string().max(64).min(1),
    nextUpdateBy: z.string().max(512).min(1),
    headHash: z.string().max(512).min(1),
    entryCount: z.number().int().nonnegative(),
  }),
  'classrup/release-hold/v1': z.looseObject({
    releaseKeyId: z.string().max(512).min(1),
    heldBuildIds: z.array(z.string().max(512).min(1)).max(100000),
    reason: z.string().max(4096).min(1),
    issuedAt: z.string().max(64).min(1),
    expiresAt: z.string().max(64).min(1),
  }),
};

function isValidKeyHandle(handle: unknown): handle is KeyHandle {
  if (handle === null || typeof handle !== 'object' || handle instanceof Uint8Array || ArrayBuffer.isView(handle)) {
    return false;
  }
  const h = handle as Record<string, unknown>;
  if ('secretKey' in h || 'privateKey' in h || 'seed' in h || 'rawSecret' in h) return false;
  return (
    typeof h['kid'] === 'string' &&
    h['kid'].length > 0 &&
    typeof h['role'] === 'string' &&
    typeof h['sign'] === 'function'
  );
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Check non-index object keys are in UTF-16 lexicographic JCS order at every depth. */
function isCanonicalKeyOrder(value: unknown, seen = new Set<object>()): boolean {
  if (value === null || typeof value !== 'object') return true;
  if (seen.has(value)) return false;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (const item of value) {
        if (!isCanonicalKeyOrder(item, seen)) return false;
      }
      return true;
    }
    const keys = Object.keys(value);
    let prevNonIndex: string | undefined;
    for (const k of keys) {
      const isArrayIndex = /^(?:0|[1-9]\d*)$/.test(k) && Number(k) < 4294967295;
      if (!isArrayIndex) {
        if (prevNonIndex !== undefined && prevNonIndex > k) return false;
        prevNonIndex = k;
      }
      if (!isCanonicalKeyOrder((value as Record<string, unknown>)[k], seen)) return false;
    }
    return true;
  } finally {
    seen.delete(value);
  }
}

/** Extract the raw JSON value substring for top-level member "payload" from a strict JSON object string. */
function extractRawMemberSlice(jsonText: string, memberName: string): string | undefined {
  let pos = 0;
  const n = jsonText.length;
  const ws = () => {
    while (pos < n && (jsonText[pos] === ' ' || jsonText[pos] === '\t' || jsonText[pos] === '\n' || jsonText[pos] === '\r')) pos++;
  };
  const skipString = (): string => {
    const start = pos;
    pos++;
    while (pos < n) {
      const ch = jsonText[pos++];
      if (ch === '\\') pos++;
      else if (ch === '"') return JSON.parse(jsonText.slice(start, pos)) as string;
    }
    return '';
  };
  const skipValue = (): number => {
    ws();
    const start = pos;
    const ch = jsonText[pos];
    if (ch === '"') { skipString(); return pos; }
    if (ch === '{' || ch === '[') {
      let depth = 0;
      while (pos < n) {
        const c = jsonText[pos];
        if (c === '"') skipString();
        else if (c === '{' || c === '[') { depth++; pos++; }
        else if (c === '}' || c === ']') { depth--; pos++; if (depth === 0) return pos; }
        else pos++;
      }
      return pos;
    }
    while (pos < n && jsonText[pos] !== ',' && jsonText[pos] !== '}' && jsonText[pos] !== ']' && jsonText[pos] !== ' ' && jsonText[pos] !== '\t' && jsonText[pos] !== '\n' && jsonText[pos] !== '\r') {
      pos++;
    }
    return start === pos ? pos : pos;
  };

  ws();
  if (jsonText[pos] !== '{') return undefined;
  pos++;
  ws();
  if (jsonText[pos] === '}') return undefined;
  while (pos < n) {
    ws();
    if (jsonText[pos] !== '"') return undefined;
    const key = skipString();
    ws();
    if (jsonText[pos] !== ':') return undefined;
    pos++;
    ws();
    const valStart = pos;
    const valEnd = skipValue();
    if (key === memberName) return jsonText.slice(valStart, valEnd);
    ws();
    if (jsonText[pos] === ',') { pos++; continue; }
    if (jsonText[pos] === '}') return undefined;
    return undefined;
  }
  return undefined;
}

export function payloadHashOf(payload: unknown, options: { maxBytes?: number } = {}): Result<string, AppError> {
  const maxBytes = options.maxBytes ?? MAX_PAYLOAD_BYTES;
  try {
    const bytes = canonicalizeBytes(payload, { rejectFloats: true });
    if (bytes.length > maxBytes) {
      return err(appError('PAYLOAD_TOO_LARGE', { params: { maxBytes } }));
    }
    return ok(`sha256-${sha256Base64url(bytes)}`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : '';
    if (msg.includes('maxBytes')) return err(appError('PAYLOAD_TOO_LARGE', { params: { maxBytes } }));
    return err(securitySignatureErrors.make('SECURITY_PAYLOAD_NOT_CANONICAL'));
  }
}

export async function sign(
  context: string,
  payload: unknown,
  keyHandle: KeyHandle,
  options: SignOptions = {},
): Promise<Result<SecurityEnvelope, AppError>> {
  const entry = INVENTORY_BY_CONTEXT.get(context);
  if (!entry) {
    return err(securitySignatureErrors.make('SECURITY_CONTEXT_MISMATCH', { params: { context } }));
  }
  if (!isValidKeyHandle(keyHandle)) {
    return err(securitySignatureErrors.make('SECURITY_CONTEXT_MISMATCH', { params: { reason: 'invalid_key_handle' } }));
  }
  if (entry.allowedKeyRoles && !entry.allowedKeyRoles.includes(keyHandle.role)) {
    return err(securitySignatureErrors.make('SECURITY_CONTEXT_MISMATCH', { params: { reason: 'key_role_forbidden' } }));
  }
  const schema = CONTEXT_SCHEMAS[context];
  if (!schema || !schema.safeParse(payload).success) {
    return err(securitySignatureErrors.make('SECURITY_CONTEXT_MISMATCH', { params: { reason: 'schema_mismatch' } }));
  }

  let canonicalStr: string;
  let canonicalPayloadBytes: Uint8Array;
  try {
    canonicalStr = jcs(payload, { rejectFloats: true });
    canonicalPayloadBytes = TEXT_ENCODER.encode(canonicalStr);
  } catch {
    return err(securitySignatureErrors.make('SECURITY_PAYLOAD_NOT_CANONICAL'));
  }

  const maxBytes = entry.maxBytes ?? MAX_PAYLOAD_BYTES;
  if (canonicalPayloadBytes.length > maxBytes) {
    return err(appError('PAYLOAD_TOO_LARGE', { params: { maxBytes } }));
  }

  const opts = options && typeof options === 'object' ? options : {};
  if (opts.signedAt === undefined && opts.now !== undefined && !Number.isFinite(opts.now)) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'now', code: 'INVALID_TIMESTAMP' }] }));
  }
  if (opts.signedAt !== undefined && typeof opts.signedAt !== 'string') {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'signedAt', code: 'INVALID_TIMESTAMP' }] }));
  }
  const signedAt = opts.signedAt ?? new Date(opts.now ?? Date.now()).toISOString();
  if (!Number.isFinite(Date.parse(signedAt))) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'signedAt', code: 'INVALID_TIMESTAMP' }] }));
  }

  const payloadHash = `sha256-${sha256Base64url(canonicalPayloadBytes)}`;
  const header: SecurityEnvelopeHeader = {
    v: 1,
    ctx: context,
    kid: keyHandle.kid,
    alg: 'ed25519',
    signedAt,
    payloadHash,
  };
  const headerBytes = canonicalizeBytes(header);
  let sigBytes: Uint8Array;
  try {
    sigBytes = await keyHandle.sign(headerBytes);
  } catch {
    return err(securitySignatureErrors.make('SECURITY_SIGNATURE_INVALID'));
  }
  if (!(sigBytes instanceof Uint8Array) || sigBytes.length !== 64) {
    return err(securitySignatureErrors.make('SECURITY_SIGNATURE_INVALID'));
  }

  const sig = encodeBase64url(sigBytes);
  if (opts.inline) {
    return ok({ ...header, payload: JSON.parse(canonicalStr) as unknown, sig });
  }
  return ok({ ...header, sig });
}

function resolvePublicKeyBytes(kid: string, keyStatus: KeyStatusInput | undefined): Uint8Array | undefined {
  if (keyStatus?.publicKey !== undefined) {
    try {
      if (keyStatus.publicKey instanceof Uint8Array) {
        if (keyStatus.publicKey.length !== 32) return undefined;
        if (keyStatus.keyId !== undefined && keyStatus.keyId !== kid) return undefined;
        return keyStatus.publicKey;
      }
      if (typeof keyStatus.publicKey === 'string') {
        const bytes = keyStatus.publicKey.startsWith('did:key:')
          ? publicKeyFromDid(keyStatus.publicKey)
          : decodeBase64url(keyStatus.publicKey, 32);
        if (bytes.length !== 32) return undefined;
        if (keyStatus.keyId !== undefined && keyStatus.keyId !== kid) return undefined;
        return bytes;
      }
    } catch {
      return undefined;
    }
  }
  if (kid.startsWith('did:key:')) {
    try {
      return publicKeyFromDid(kid);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

const VALID_KEY_STATUSES: ReadonlySet<string> = new Set([
  'active',
  'revocation_pending',
  'contested',
  'revoked',
  'expired',
  'unknown',
]);
const VALID_FRESHNESS_CLASSES: ReadonlySet<string> = new Set(['fresh', 'stale', 'unknown']);

function normalizeKeyStatus(resolved: KeyStatusInput | unknown): {
  status: KeyStatusValue;
  freshnessClass: FreshnessClass;
  input?: KeyStatusInput;
} {
  if (!resolved || typeof resolved !== 'object') {
    return { status: 'unknown', freshnessClass: 'unknown' };
  }
  const r = resolved as KeyStatusInput;
  const status = VALID_KEY_STATUSES.has(r.status) ? r.status : 'unknown';
  const freshnessClass = r.freshnessClass && VALID_FRESHNESS_CLASSES.has(r.freshnessClass) ? r.freshnessClass : 'unknown';
  return { status, freshnessClass, input: r };
}

async function resolveKeyStatusSafe(
  source: KeyStatusSource,
  timeoutMs: number,
): Promise<{ status: KeyStatusValue; freshnessClass: FreshnessClass; input?: KeyStatusInput }> {
  if (source === null || source === undefined) {
    return { status: 'unknown', freshnessClass: 'unknown' };
  }
  if (typeof source === 'object' && typeof (source as PromiseLike<unknown>).then !== 'function') {
    return normalizeKeyStatus(source);
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const rawPromise = Promise.resolve().then(() => (typeof source === 'function' ? source() : source));
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('KeyStatus timeout')), timeoutMs);
    });
    const resolved = await Promise.race([rawPromise, timeoutPromise]);
    return normalizeKeyStatus(resolved);
  } catch {
    return { status: 'unknown', freshnessClass: 'unknown' };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function recordObservability(
  obs: VerifyObservability | undefined,
  context: string,
  result: VerifyResult,
  durationMs: number,
): void {
  if (!obs) return;
  const outcome = result.accepted ? 'accepted' : 'not_accepted';
  const code = result.reason ?? 'OK';
  if (obs.metrics) {
    obs.metrics
      .counter({
        name: 'classrup_security_signature_verifications_total',
        help: 'Security envelope verification outcomes.',
        labels: ['outcome', 'code'],
      })
      .inc({ outcome, code });
    obs.metrics
      .histogram({
        name: 'classrup_security_signature_verify_ms',
        help: 'Security envelope verification duration in milliseconds.',
        labels: ['outcome'],
      })
      .observe({ outcome }, durationMs);
    obs.metrics
      .counter({
        name: 'classrup_security_signature_freshness_total',
        help: 'Key status freshness classes observed during verification.',
        labels: ['outcome'],
      })
      .inc({ outcome: result.freshnessClass });
  }
  if (!result.accepted && obs.logger) {
    obs.logger.warn('signature.not_accepted', {
      context,
      code,
      ...(obs.correlationId ? { correlationId: obs.correlationId } : {}),
    });
  }
}

export async function verify(
  envelopeInput: unknown,
  expectations: VerifyExpectations,
  keyStatusSource: KeyStatusSource,
  payloadInput?: unknown,
  options: VerifyOptions = {},
): Promise<VerifyResult> {
  const started = performance.now();
  const opts = options && typeof options === 'object' ? options : {};
  const now = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();
  const timeoutMs = typeof opts.keyStatusTimeoutMs === 'number' && opts.keyStatusTimeoutMs > 0 ? opts.keyStatusTimeoutMs : 5000;
  const expectedContext =
    expectations && typeof expectations === 'object' && typeof expectations.expectedContext === 'string'
      ? expectations.expectedContext
      : undefined;

  const resolvedStatus = await resolveKeyStatusSafe(keyStatusSource, timeoutMs);
  let freshnessClass: FreshnessClass = resolvedStatus.freshnessClass;
  if (
    opts.mode === 'relay' &&
    freshnessClass === 'fresh' &&
    resolvedStatus.input?.freshnessAgeMs !== undefined &&
    resolvedStatus.input.freshnessAgeMs > RELAY_STATUS_MAX_AGE_MS
  ) {
    freshnessClass = 'stale';
  }
  const keyStatusVal = resolvedStatus.status;

  const finish = (
    partial: Omit<VerifyResult, 'keyStatus' | 'freshnessClass' | 'error'> & { error?: AppError },
    ctxLabel: string,
  ): VerifyResult => {
    const out: VerifyResult = {
      ...partial,
      keyStatus: keyStatusVal,
      freshnessClass,
    };
    recordObservability(opts.observability, ctxLabel, out, performance.now() - started);
    return out;
  };

  const fail = (
    code: SecuritySignatureErrorCode | 'PAYLOAD_TOO_LARGE' | 'UNSUPPORTED_SCHEMA_VERSION',
    flagsState: { signatureValid: boolean; contextOk: boolean; bindingOk: boolean; payloadHashOk: boolean; flags?: VerifyFlag[] },
    ctxLabel: string,
  ): VerifyResult => {
    const error =
      code === 'PAYLOAD_TOO_LARGE' || code === 'UNSUPPORTED_SCHEMA_VERSION'
        ? appError(code)
        : securitySignatureErrors.make(code);
    return finish(
      {
        accepted: false,
        reason: code,
        error,
        signatureValid: flagsState.signatureValid,
        contextOk: flagsState.contextOk,
        bindingOk: flagsState.bindingOk,
        payloadHashOk: flagsState.payloadHashOk,
        flags: flagsState.flags ?? [],
      },
      ctxLabel,
    );
  };

  // 1. Parse envelope if passed as raw string
  let rawEnvelopeString: string | undefined;
  let envObj: unknown = envelopeInput;
  if (typeof envelopeInput === 'string') {
    rawEnvelopeString = envelopeInput;
    const maxWireBytes = MAX_PAYLOAD_BYTES + 16384;
    if (TEXT_ENCODER.encode(envelopeInput).length > maxWireBytes) {
      return fail(
        'PAYLOAD_TOO_LARGE',
        { signatureValid: false, contextOk: false, bindingOk: false, payloadHashOk: false },
        expectedContext ?? 'unknown',
      );
    }
    try {
      envObj = parseStrictJson(envelopeInput, { maxBytes: maxWireBytes, maxRawBytes: maxWireBytes });
    } catch (e) {
      const msg = e instanceof Error ? e.message : '';
      const code =
        msg.includes('maxBytes') || msg.includes('exceeds limit') ? 'PAYLOAD_TOO_LARGE' : 'SECURITY_SIGNATURE_INVALID';
      return fail(
        code,
        { signatureValid: false, contextOk: false, bindingOk: false, payloadHashOk: false },
        expectedContext ?? 'unknown',
      );
    }
  }

  if (!isPlainObject(envObj)) {
    return fail(
      'SECURITY_SIGNATURE_INVALID',
      { signatureValid: false, contextOk: false, bindingOk: false, payloadHashOk: false },
      expectedContext ?? 'unknown',
    );
  }
  for (const k of Object.keys(envObj)) {
    if (!ENVELOPE_KEYS.has(k)) {
      return fail(
        'SECURITY_SIGNATURE_INVALID',
        { signatureValid: false, contextOk: false, bindingOk: false, payloadHashOk: false },
        typeof envObj['ctx'] === 'string' ? envObj['ctx'] : 'unknown',
      );
    }
  }

  const ctxLabel = typeof envObj['ctx'] === 'string' ? envObj['ctx'] : 'unknown';

  // 2. Version check (V08) — distinguish missing header fields vs unsupported schema version
  if (envObj['v'] === undefined) {
    return fail(
      'SECURITY_SIGNATURE_INVALID',
      { signatureValid: false, contextOk: false, bindingOk: false, payloadHashOk: false },
      ctxLabel,
    );
  }
  if (envObj['v'] !== 1) {
    return fail(
      'UNSUPPORTED_SCHEMA_VERSION',
      { signatureValid: false, contextOk: false, bindingOk: false, payloadHashOk: false },
      ctxLabel,
    );
  }

  // 3. Context check (V02)
  if (typeof envObj['ctx'] !== 'string') {
    return fail(
      'SECURITY_SIGNATURE_INVALID',
      { signatureValid: false, contextOk: false, bindingOk: false, payloadHashOk: false },
      ctxLabel,
    );
  }
  const ctxEntry = INVENTORY_BY_CONTEXT.get(envObj['ctx']);
  if (!ctxEntry || expectedContext === undefined || envObj['ctx'] !== expectedContext) {
    return fail(
      'SECURITY_CONTEXT_MISMATCH',
      { signatureValid: false, contextOk: false, bindingOk: false, payloadHashOk: false },
      ctxLabel,
    );
  }

  // 4. Header field syntax check (V09)
  const kid = envObj['kid'];
  const alg = envObj['alg'];
  const signedAt = envObj['signedAt'];
  const claimedHash = envObj['payloadHash'];
  const sigStr = envObj['sig'];

  if (
    typeof kid !== 'string' ||
    kid.length === 0 ||
    alg !== 'ed25519' ||
    typeof signedAt !== 'string' ||
    !Number.isFinite(Date.parse(signedAt)) ||
    typeof claimedHash !== 'string' ||
    !CID_RE.test(claimedHash) ||
    typeof sigStr !== 'string'
  ) {
    return fail(
      'SECURITY_SIGNATURE_INVALID',
      { signatureValid: false, contextOk: true, bindingOk: false, payloadHashOk: false },
      ctxLabel,
    );
  }

  let sigBytes: Uint8Array;
  try {
    sigBytes = decodeBase64url(sigStr, 64);
    if (sigBytes.length !== 64) {
      return fail(
        'SECURITY_SIGNATURE_INVALID',
        { signatureValid: false, contextOk: true, bindingOk: false, payloadHashOk: false },
        ctxLabel,
      );
    }
  } catch {
    return fail(
      'SECURITY_SIGNATURE_INVALID',
      { signatureValid: false, contextOk: true, bindingOk: false, payloadHashOk: false },
      ctxLabel,
    );
  }

  const flags: VerifyFlag[] = [];
  const signedAtMs = Date.parse(signedAt);
  if (Math.abs(signedAtMs - now) > SKEW_CLAIM_WINDOW_MS) {
    flags.push('clockClaim');
  }

  // 5. Payload canonicalization & size check (V01, V03) before cryptographic work
  const hasInlinePayload = Object.hasOwn(envObj, 'payload') && envObj['payload'] !== undefined;
  const maxPayloadBytes = ctxEntry.maxBytes ?? MAX_PAYLOAD_BYTES;

  let canonicalPayloadStr: string | undefined;
  let effectivePayloadObj: unknown;

  let canonicalPayloadBytes: Uint8Array | undefined;

  if (hasInlinePayload) {
    effectivePayloadObj = envObj['payload'];
    try {
      canonicalPayloadStr = jcs(effectivePayloadObj, { rejectFloats: true });
    } catch {
      return fail(
        'SECURITY_PAYLOAD_NOT_CANONICAL',
        { signatureValid: false, contextOk: true, bindingOk: false, payloadHashOk: false, flags },
        ctxLabel,
      );
    }
    if (rawEnvelopeString !== undefined) {
      const slice = extractRawMemberSlice(rawEnvelopeString, 'payload');
      if (slice === undefined || slice !== canonicalPayloadStr) {
        return fail(
          'SECURITY_PAYLOAD_NOT_CANONICAL',
          { signatureValid: false, contextOk: true, bindingOk: false, payloadHashOk: false, flags },
          ctxLabel,
        );
      }
    } else if (!isCanonicalKeyOrder(effectivePayloadObj)) {
      return fail(
        'SECURITY_PAYLOAD_NOT_CANONICAL',
        { signatureValid: false, contextOk: true, bindingOk: false, payloadHashOk: false, flags },
        ctxLabel,
      );
    }
    canonicalPayloadBytes = TEXT_ENCODER.encode(canonicalPayloadStr);
    if (canonicalPayloadBytes.length > maxPayloadBytes) {
      return fail(
        'PAYLOAD_TOO_LARGE',
        { signatureValid: false, contextOk: true, bindingOk: false, payloadHashOk: false, flags },
        ctxLabel,
      );
    }
  } else if (payloadInput !== undefined) {
    if (typeof payloadInput === 'string') {
      try {
        effectivePayloadObj = parseStrictJson(payloadInput, {
          rejectFloats: true,
          maxBytes: maxPayloadBytes,
          maxRawBytes: maxPayloadBytes * 2,
        });
        canonicalPayloadStr = jcs(effectivePayloadObj, { rejectFloats: true });
      } catch (e) {
        const msg = e instanceof Error ? e.message : '';
        if (msg.includes('maxBytes') || msg.includes('exceeds limit')) {
          return fail(
            'PAYLOAD_TOO_LARGE',
            { signatureValid: false, contextOk: true, bindingOk: false, payloadHashOk: false, flags },
            ctxLabel,
          );
        }
        return fail(
          'SECURITY_PAYLOAD_NOT_CANONICAL',
          { signatureValid: false, contextOk: true, bindingOk: false, payloadHashOk: false, flags },
          ctxLabel,
        );
      }
      if (payloadInput !== canonicalPayloadStr) {
        return fail(
          'SECURITY_PAYLOAD_NOT_CANONICAL',
          { signatureValid: false, contextOk: true, bindingOk: false, payloadHashOk: false, flags },
          ctxLabel,
        );
      }
    } else {
      effectivePayloadObj = payloadInput;
      try {
        canonicalPayloadStr = jcs(effectivePayloadObj, { rejectFloats: true });
      } catch {
        return fail(
          'SECURITY_PAYLOAD_NOT_CANONICAL',
          { signatureValid: false, contextOk: true, bindingOk: false, payloadHashOk: false, flags },
          ctxLabel,
        );
      }
    }
    canonicalPayloadBytes = TEXT_ENCODER.encode(canonicalPayloadStr);
    if (canonicalPayloadBytes.length > maxPayloadBytes) {
      return fail(
        'PAYLOAD_TOO_LARGE',
        { signatureValid: false, contextOk: true, bindingOk: false, payloadHashOk: false, flags },
        ctxLabel,
      );
    }
  }

  // 6. Signature verification (V04) over JCS({ v, ctx, kid, alg, signedAt, payloadHash })
  const pubKey = resolvePublicKeyBytes(kid, resolvedStatus.input);
  if (!pubKey) {
    if (keyStatusVal === 'unknown') {
      return fail(
        'SECURITY_SIGNER_UNKNOWN',
        { signatureValid: false, contextOk: true, bindingOk: false, payloadHashOk: false, flags },
        ctxLabel,
      );
    }
    return fail(
      'SECURITY_SIGNATURE_INVALID',
      { signatureValid: false, contextOk: true, bindingOk: false, payloadHashOk: false, flags },
      ctxLabel,
    );
  }

  // Ensure header-only fields
  const header: Record<string, unknown> = {};
  for (const hk of HEADER_KEYS) header[hk] = envObj[hk];
  const headerBytes = canonicalizeBytes(header);
  const sigValid = await ed25519VerifyStrictAsync(sigBytes, headerBytes, pubKey);
  if (!sigValid) {
    return fail(
      'SECURITY_SIGNATURE_INVALID',
      { signatureValid: false, contextOk: true, bindingOk: false, payloadHashOk: false, flags },
      ctxLabel,
    );
  }

  // 7. Payload hash check (V10)
  if (canonicalPayloadBytes === undefined) {
    return fail(
      'SECURITY_PAYLOAD_HASH_MISMATCH',
      { signatureValid: true, contextOk: true, bindingOk: false, payloadHashOk: false, flags },
      ctxLabel,
    );
  }
  const computedHash = `sha256-${sha256Base64url(canonicalPayloadBytes)}`;
  if (computedHash !== claimedHash) {
    return fail(
      'SECURITY_PAYLOAD_HASH_MISMATCH',
      { signatureValid: true, contextOk: true, bindingOk: false, payloadHashOk: false, flags },
      ctxLabel,
    );
  }

  // If both inline and external payload were supplied, ensure they match identically
  if (hasInlinePayload && payloadInput !== undefined) {
    const extHashRes = payloadHashOf(payloadInput, { maxBytes: maxPayloadBytes });
    if (!extHashRes.ok || extHashRes.value !== claimedHash) {
      return fail(
        'SECURITY_PAYLOAD_HASH_MISMATCH',
        { signatureValid: true, contextOk: true, bindingOk: false, payloadHashOk: false, flags },
        ctxLabel,
      );
    }
  }

  // 8. Binding check (V06)
  if (expectations.expectedBinding !== undefined) {
    if (!isPlainObject(expectations.expectedBinding) || !isPlainObject(effectivePayloadObj)) {
      return fail(
        'SECURITY_BINDING_MISMATCH',
        { signatureValid: true, contextOk: true, bindingOk: false, payloadHashOk: true, flags },
        ctxLabel,
      );
    }
    for (const [bk, bv] of Object.entries(expectations.expectedBinding)) {
      if (bv === undefined) continue;
      const actual = effectivePayloadObj[bk];
      if (Object.is(actual, bv)) continue;
      try {
        if (jcs(actual) !== jcs(bv)) {
          return fail(
            'SECURITY_BINDING_MISMATCH',
            { signatureValid: true, contextOk: true, bindingOk: false, payloadHashOk: true, flags },
            ctxLabel,
          );
        }
      } catch {
        return fail(
          'SECURITY_BINDING_MISMATCH',
          { signatureValid: true, contextOk: true, bindingOk: false, payloadHashOk: true, flags },
          ctxLabel,
        );
      }
    }
  }

  // 9. Key status check (V05, V07)
  if (keyStatusVal === 'unknown') {
    return fail(
      'SECURITY_SIGNER_UNKNOWN',
      { signatureValid: true, contextOk: true, bindingOk: true, payloadHashOk: true, flags },
      ctxLabel,
    );
  }
  if (keyStatusVal === 'revoked') {
    if (resolvedStatus.input?.finalListed === true) {
      flags.push('finalStatement');
    } else {
      return fail(
        'SECURITY_KEY_REVOKED',
        { signatureValid: true, contextOk: true, bindingOk: true, payloadHashOk: true, flags },
        ctxLabel,
      );
    }
  } else if (keyStatusVal === 'expired') {
    return fail(
      'SECURITY_KEY_REVOKED',
      { signatureValid: true, contextOk: true, bindingOk: true, payloadHashOk: true, flags },
      ctxLabel,
    );
  }

  return finish(
    {
      accepted: true,
      signatureValid: true,
      contextOk: true,
      bindingOk: true,
      payloadHashOk: true,
      flags,
    },
    ctxLabel,
  );
}
