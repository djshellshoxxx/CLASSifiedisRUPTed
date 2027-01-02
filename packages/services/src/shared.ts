// Shared domain helpers, schemas, and ports for @classrup/services (F03, Layer 3).
// Noncustodial (ADR-0009): never holds funds or escrow; delegates all cryptographic & money primitives to lower layers.
import {
  appError,
  boundedString,
  codePointLength,
  err,
  messageKeyFor,
  money as kernelMoneySchema,
  ok,
  timestamp,
  uuidV8FromDigest,
  z,
  type AppError,
  type AppErrorExtra,
  type CommandContext,
  type ConsumerContext,
  type ErrorRegistry,
  type ErrorSpec,
  type ReadScope,
  type Result,
  type WriteScope,
} from '@classrup/kernel';
import {
  capFee,
  cleanPlainText,
  convert,
  currencySeedRepo,
  money as commerceMoney,
  percentBps,
  resolveCurrency,
  signerIsAuthor,
  storedStatementEnvelopeSchema,
  toWire,
  UUID_ANY_RE,
  verifyStatementSignature,
  type StoredStatementEnvelope,
} from '@classrup/commerce';
import { consent } from '@classrup/privacy';
import {
  canonicalizeBytes,
  sha256,
  sha256Base64url,
} from '@classrup/security';

export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
export const MAX_SERVICES_MINOR_AMOUNT = 1_000_000_000_000n;
export const MAX_RELAYS_PER_PUBLISH = 5;
export const CLOCK_SKEW_TOLERANCE_MS = 5 * MINUTE_MS;

export const CID_RE = /^sha256-[A-Za-z0-9_-]{43}$/;
export const HEX_DIGEST_RE = /^[0-9a-f]{64}$/;
export const GEOHASH_ALPHABET_RE = /^[0123456789bcdefghjkmnpqrstuvwxyz]+$/;
export const SERVICES_UUID_RE = UUID_ANY_RE;

const UTF8 = new TextEncoder();

export const cidSchema = z.string().min(1).max(200).refine((v) => CID_RE.test(v), {
  params: { code: 'INVALID_CID' },
});

export const hexDigestSchema = z.string().length(64).refine((v) => HEX_DIGEST_RE.test(v), {
  params: { code: 'INVALID_HEX_DIGEST' },
});

export const uuidAnySchema = z.string().max(36).refine((v) => SERVICES_UUID_RE.test(v), {
  params: { code: 'INVALID_UUID' },
});

export const actorDidSchema = z.string().min(1).max(200);

export const positiveServiceMoneySchema = kernelMoneySchema({ sign: 'positive' }).refine(
  (m) => {
    try {
      const n = BigInt(m.amount);
      return n > 0n && n <= MAX_SERVICES_MINOR_AMOUNT;
    } catch {
      return false;
    }
  },
  { params: { code: 'AMOUNT_OUT_OF_RANGE' } },
);

export const nonNegativeServiceMoneySchema = kernelMoneySchema({ sign: 'nonNegative' }).refine(
  (m) => {
    try {
      const n = BigInt(m.amount);
      return n >= 0n && n <= MAX_SERVICES_MINOR_AMOUNT;
    } catch {
      return false;
    }
  },
  { params: { code: 'AMOUNT_OUT_OF_RANGE' } },
);

export type ServiceMoneyWire = z.output<typeof positiveServiceMoneySchema>;

export const relaySyncStatusSchema = z.enum([
  'prepared',
  'transport_acknowledged',
  'peer_accepted',
  'refused',
]);
export type RelaySyncStatus = z.output<typeof relaySyncStatusSchema>;

export const peerSyncStatusSchema = z.enum([
  'prepared',
  'transport_acknowledged',
  'peer_accepted',
]);
export type PeerSyncStatus = z.output<typeof peerSyncStatusSchema>;

export const relaySyncRecordSchema = z.strictObject({
  state: relaySyncStatusSchema,
  at: timestamp(),
  relayStatement: z.string().max(1000).optional(),
});
export type RelaySyncRecord = z.output<typeof relaySyncRecordSchema>;

export const peerSyncRecordSchema = z.strictObject({
  state: peerSyncStatusSchema,
  at: timestamp(),
});
export type PeerSyncRecord = z.output<typeof peerSyncRecordSchema>;

export function plainTextField(min: number, max: number) {
  return boundedString({ min, max }).refine((v) => cleanPlainText(v), {
    params: { code: 'INVALID_PLAIN_TEXT' },
  });
}

export function isPlainTextBounded(value: string, min: number, max: number): boolean {
  const len = codePointLength(value);
  return len >= min && len <= max && cleanPlainText(value);
}

/** Content-addressed digest CID over JCS-canonicalized value (CTR-ID-001 ID-3). */
export function contentDigestCid(value: unknown): string {
  return `sha256-${sha256Base64url(canonicalizeBytes(value))}`;
}

/** Hex-encoded 32-byte digest of a JCS-canonicalized payload (e.g. consent subjectRevisionHash). */
export function revisionDigestHex(value: unknown): string {
  const bytes = sha256(canonicalizeBytes(value));
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

/** Deterministic UUIDv8 derived from UTF-8 seed bytes via SHA-256 (CTR-ID-001 ID-10). */
export function deriveUuidFromSeed(seed: string): string {
  return uuidV8FromDigest(sha256(UTF8.encode(seed)));
}

/** Deterministic milestoneId = uuid(sha256(bookingId + ':' + seq)) (F03.S02.M01 / F03.S02.M02). */
export function deriveMilestoneId(bookingId: string, seq: number): string {
  return deriveUuidFromSeed(`${bookingId}:${seq}`);
}

/** Deterministic bookingId derived from the client's quote_acceptance CID so both vaults agree. */
export function deriveBookingId(acceptanceCid: string): string {
  return deriveUuidFromSeed(`services.booking:${acceptanceCid}`);
}

/** Exact integer hourly estimate via F09.S03.M03 HALF_EVEN rounding: rate * estimatedMinutes / 60. */
export function computeHourlyEstimate(
  rate: ServiceMoneyWire,
  estimatedMinutes: number,
): Result<ServiceMoneyWire, AppError> {
  if (!Number.isInteger(estimatedMinutes) || estimatedMinutes < 15 || estimatedMinutes > 14_400) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'estimatedMinutes', code: 'OUT_OF_RANGE' }] }));
  }
  const m = commerceMoney(rate.amount, rate.currency);
  if (!m.ok) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'rate', code: 'INVALID_MONEY' }] }));
  const converted = convert(
    m.value,
    { base: rate.currency, quote: rate.currency, rate: { num: String(estimatedMinutes), den: '60' } },
    0,
    0,
    'HALF_EVEN',
  );
  if (!converted.ok) return err(appError('VALIDATION_FAILED'));
  const wire = toWire(converted.value);
  return wire.ok ? ok(wire.value) : err(appError('VALIDATION_FAILED'));
}

/** Advisory late-cancellation fee via F09.S03.M03 percentBps (HALF_EVEN) capped at total * lateFeeBps / 10000. */
export function computeAdvisoryLateFee(
  total: ServiceMoneyWire,
  lateFeeBps: number,
): Result<ServiceMoneyWire, AppError> {
  if (!Number.isInteger(lateFeeBps) || lateFeeBps < 0 || lateFeeBps > 5000) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'cancellationPolicy.lateFeeBps', code: 'OUT_OF_RANGE' }] }));
  }
  const m = commerceMoney(total.amount, total.currency);
  if (!m.ok) return err(appError('VALIDATION_FAILED'));
  const fee = percentBps(m.value, BigInt(lateFeeBps), 'HALF_EVEN');
  if (!fee.ok) return err(appError('VALIDATION_FAILED'));
  const capped = capFee(fee.value, m.value);
  if (!capped.ok) return err(appError('VALIDATION_FAILED'));
  const wire = toWire(capped.value);
  return wire.ok ? ok(wire.value) : err(appError('VALIDATION_FAILED'));
}

/** Pages through all rows of a bounded local vault index query. */
export function allRows<T>(
  query: (cursor?: string) => Result<{ readonly items: readonly T[]; readonly nextCursor?: string }, AppError>,
): T[] {
  const rows: T[] = [];
  let cursor: string | undefined;
  do {
    const page = query(cursor);
    if (!page.ok) throw new Error(`services repo query failed: ${page.error.code}`);
    rows.push(...page.value.items);
    cursor = page.value.nextCursor;
  } while (cursor);
  return rows;
}

export function isLocalPrincipal(ctx: { readonly actor: CommandContext['actor'] }, localPrincipal: () => string): boolean {
  return ctx.actor.kind === 'user' && ctx.actor.id === localPrincipal();
}

export function asLocalCommandContext(ctx: ConsumerContext, localPrincipal: () => string): CommandContext {
  return {
    ...ctx,
    actor: { kind: 'user', id: localPrincipal(), roles: ['member'] },
    commandId: ctx.causationId,
    expectedRevision: undefined,
  };
}

/**
 * Checks whether a currency is registered in the local vault currency registry (F09.S03.M01) or via an injected port.
 * Returns `ok(true)` if valid, `err(VALIDATION_FAILED)` with field path if unknown/disabled,
 * or `err(DEPENDENCY_UNAVAILABLE)` if the registry port explicitly reports unavailable.
 */
export interface ServicesCurrencyPort {
  isRegistered(tx: ReadScope, currency: string): Result<boolean, AppError> | boolean;
}

export function checkRegisteredCurrency(
  tx: ReadScope,
  currency: string,
  fieldPath: string,
  port?: ServicesCurrencyPort,
): Result<void, AppError> {
  if (!/^[A-Z][A-Z0-9]{2,9}$/.test(currency)) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: fieldPath, code: 'INVALID_CURRENCY' }] }));
  }
  if (port) {
    const res = port.isRegistered(tx, currency);
    if (typeof res === 'boolean') {
      return res
        ? ok(undefined)
        : err(appError('VALIDATION_FAILED', { fields: [{ path: fieldPath, code: 'UNKNOWN_CURRENCY' }] }));
    }
    if (!res.ok) return res;
    return res.value
      ? ok(undefined)
      : err(appError('VALIDATION_FAILED', { fields: [{ path: fieldPath, code: 'UNKNOWN_CURRENCY' }] }));
  }
  // If F09.S03.M01 currencySeedRepo is seeded in this vault, enforce exact membership against it.
  if (tx.repo(currencySeedRepo).get('seed')) {
    const resolved = resolveCurrency(tx, currency, true);
    if (!resolved.ok) {
      if (resolved.error.code === 'DEPENDENCY_UNAVAILABLE') return resolved;
      return err(appError('VALIDATION_FAILED', { fields: [{ path: fieldPath, code: 'UNKNOWN_CURRENCY' }] }));
    }
  }
  return ok(undefined);
}

/** F07.S02.M02 bidirectional block check port. */
export interface ServicesBlockPort {
  isBlockedEither(a: string, b: string): boolean;
}

export const defaultBlockPort: ServicesBlockPort = {
  isBlockedEither: () => false,
};

/** F10.S01.M01 federation_publish consent check port. */
export interface ServicesConsentPort {
  hasFederationPublishConsent(tx: ReadScope, relayId: string): Result<boolean, AppError> | boolean;
}

/** Default consent check reads F10.S01.M01 consentRepo directly inside the caller transaction. */
export function checkFederationPublishConsent(
  tx: ReadScope,
  relayId: string,
  port?: ServicesConsentPort,
): Result<boolean, AppError> {
  if (port) {
    const res = port.hasFederationPublishConsent(tx, relayId);
    return typeof res === 'boolean' ? ok(res) : res;
  }
  const key = `federation_publish\u0001${consent.scopeKeyFor('federation_publish', { relayId })}`;
  const page = tx.repo(consent.consentRepo).query({ where: { activeKey: key }, limit: 1 });
  if (!page.ok) return page;
  return ok(page.value.items.length > 0);
}

/**
 * F11.S01.M01 StatementPublisherPort shape for public P0 statements (e.g. offerings, public summaries).
 * Implemented by F11.S01.M02, which signs with an authorized device key and allocates the envelope chain seq/prev.
 */
export interface PublicStatementPublishRequest {
  readonly type: string;
  readonly audience: 'public';
  readonly payload: unknown;
  readonly relayIds?: readonly string[];
}

export interface PublicStatementPublishResult {
  readonly cid: string;
  readonly seq: number;
  readonly chainKey?: string;
  readonly signerKeyId?: string;
  readonly envelope?: StoredStatementEnvelope;
}

export interface PublicStatementPublisherPort {
  publish(tx: WriteScope, req: PublicStatementPublishRequest): Result<PublicStatementPublishResult, AppError>;
}

/**
 * Participant-scoped P2 E2EE statement publisher port (quotes, bookings, milestones, disputes, client summaries).
 * Keeps signing keys strictly outside @classrup/services while recording real CIDs and envelopes.
 */
export interface ParticipantStatementPublishRequest {
  readonly type: string;
  readonly audience: 'participants';
  readonly payload: unknown;
  readonly recipients: readonly string[];
  readonly stream?: string;
}

export interface ParticipantStatementPublishResult {
  readonly cid: string;
  readonly seq: number;
  readonly prev: string | null;
  readonly envelope?: StoredStatementEnvelope;
}

export interface ParticipantStatementPublisherPort {
  publish(tx: WriteScope, req: ParticipantStatementPublishRequest): Result<ParticipantStatementPublishResult, AppError>;
}

/** Verified inbound envelope returned by an injected F11 verifier or strict local Ed25519 verification. */
export interface VerifiedInboundEnvelope {
  readonly cid: string;
  readonly type: string;
  readonly author: string;
  readonly createdAt: string;
  readonly seq: number;
  readonly prev: string | null;
  readonly payload: unknown;
  readonly ext?: Readonly<Record<string, unknown>>;
  readonly envelope: StoredStatementEnvelope;
}

export type StatementVerifyPort = (
  envelope: unknown,
) => Promise<VerifiedInboundEnvelope | null | undefined> | VerifiedInboundEnvelope | null | undefined;

/**
 * Validates envelope shape, schema version (v === 1), signer-is-author binding, and strict Ed25519 signature
 * via @classrup/commerce `verifyStatementSignature` (backed by @classrup/security `ed25519VerifyStrict`) or an injected verifier.
 */
export async function verifyInboundStatementEnvelope(
  raw: unknown,
  verifyPort?: StatementVerifyPort,
): Promise<Result<VerifiedInboundEnvelope, AppError>> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return err(appError('VALIDATION_FAILED'));
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj['v'] === 'number' && obj['v'] !== 1) {
    return err(appError('UNSUPPORTED_SCHEMA_VERSION'));
  }
  if (typeof obj['type'] === 'string' && /\/v(\d+)$/.test(obj['type']) && !obj['type'].endsWith('/v1')) {
    return err(appError('UNSUPPORTED_SCHEMA_VERSION'));
  }
  const parsed = storedStatementEnvelopeSchema.safeParse(raw);
  if (!parsed.success) {
    return err(appError('VALIDATION_FAILED'));
  }
  const env = parsed.data;
  if (verifyPort) {
    try {
      const verified = await verifyPort(structuredClone(raw));
      if (
        !verified ||
        verified.cid !== env.cid ||
        verified.author !== env.author ||
        verified.type !== env.type ||
        !signerIsAuthor(env)
      ) {
        return err(appError('VALIDATION_FAILED', { params: { reason: 'signature_invalid' } }));
      }
      return ok({ ...verified, envelope: env });
    } catch {
      return err(appError('VALIDATION_FAILED', { params: { reason: 'signature_invalid' } }));
    }
  }
  if (!verifyStatementSignature(env)) {
    return err(appError('VALIDATION_FAILED', { params: { reason: 'signature_invalid' } }));
  }
  return ok({
    cid: env.cid,
    type: env.type,
    author: env.author,
    createdAt: env.createdAt,
    seq: env.seq,
    prev: env.prev,
    payload: env.payload,
    ...(env.ext !== undefined ? { ext: env.ext } : {}),
    envelope: env,
  });
}

/** Deterministic fallback participant publisher when no F11 publisher is injected (local-only offline tests). */
export function createDeterministicParticipantPublisher(): ParticipantStatementPublisherPort {
  let seq = 0;
  let prev: string | null = null;
  return {
    publish(_tx, req) {
      seq += 1;
      const cid = contentDigestCid({ type: req.type, payload: req.payload, seq, prev });
      const prevUsed = prev;
      prev = cid;
      return ok({ cid, seq, prev: prevUsed });
    },
  };
}

/**
 * Validates that a geohash cell is strictly L2 (length exactly 5) and contains only base32 geohash characters.
 * Returns `'too_precise'` when length > 5 (caller returns SERVICES_AREA_TOO_PRECISE — never silently truncated!),
 * `'invalid'` when length < 5 or invalid characters (caller returns VALIDATION_FAILED — never padded!).
 */
export function checkL2PublicCell(cell: string): 'ok' | 'too_precise' | 'invalid' {
  if (typeof cell !== 'string' || cell.length === 0 || !GEOHASH_ALPHABET_RE.test(cell)) {
    return 'invalid';
  }
  if (cell.length > 5) return 'too_precise';
  if (cell.length < 5) return 'invalid';
  return 'ok';
}

/** F06.S02.M01 assertPublicCell port. */
export interface PublicCellPort {
  assertPublicCell(cell: string): Result<void, AppError> | boolean;
}

/** Check street-address heuristic (P2 privacy nudge in services.quote.request; never blocks valid tasks). */
const ADDRESS_PATTERN_RE =
  /\b(?:\d{1,5}\s+[A-Za-z][A-Za-z0-9'.-]{1,30}\s+(?:st(?:reet)?|ave(?:nue)?|rd|road|blvd|boulevard|ln|lane|dr(?:ive)?|ct|court|way|pl(?:ace)?|pkwy|str(?:a(?:ss|ß)e)?|rue|calle|via)\b|(?:apt|apartment|suite|ste|unit|#)\s*[A-Za-z0-9-]{1,10}\b|\b\d{5}(?:-\d{4})?\b)/i;

export function looksLikeStreetAddress(text: string): boolean {
  return ADDRESS_PATTERN_RE.test(text);
}

/**
 * Simple sliding-window local rate counter stored in a repo (no memory leaks across vault restarts).
 */
export const rateWindowRecordSchema = z.strictObject({
  timestamps: z.array(z.int().min(0)).max(2000),
});
export type RateWindowRecord = z.output<typeof rateWindowRecordSchema>;

export function checkAndRecordRateWindow(
  tx: WriteScope,
  repo: {
    get(id: string): { readonly revision: number; readonly data: RateWindowRecord } | undefined;
    put(id: string, data: RateWindowRecord, opts: { readonly expectedRevision: number }): Result<unknown, AppError>;
  },
  key: string,
  nowMs: number,
  windowMs: number,
  limit: number,
): Result<void, AppError> {
  const existing = repo.get(key);
  const cutoff = nowMs - windowMs;
  const active = (existing?.data.timestamps ?? []).filter((t) => t > cutoff);
  if (active.length >= limit) {
    return err(appError('RATE_LIMITED', { retryAfterMs: windowMs }));
  }
  active.push(nowMs);
  const saved = repo.put(key, { timestamps: active }, { expectedRevision: existing?.revision ?? 0 });
  return saved.ok ? ok(undefined) : saved;
}

/**
 * Declares SERVICES_* domain error codes with the exact kernel ErrorRegistry<C> / AppError shape (CTR-ERR-001).
 * Works standalone prior to 'SERVICES' being added to kernel's CODE_PREFIXES table during Wave 2 integration.
 */
export function defineServicesErrors<const C extends string>(
  table: Readonly<Record<C, ErrorSpec>>,
): ErrorRegistry<C> {
  for (const [code, spec] of Object.entries<ErrorSpec>(table)) {
    if (!/^SERVICES_[A-Z0-9]+(_[A-Z0-9]+)*$/.test(code)) {
      throw new Error(`defineServicesErrors: invalid SERVICES_* code ${code}`);
    }
    if (!Number.isInteger(spec.status) || spec.status < 400 || spec.status > 599) {
      throw new Error(`defineServicesErrors: ${code} status ${spec.status}`);
    }
  }
  return {
    codes: table,
    make(code: C, extra?: AppErrorExtra): AppError {
      const spec = table[code];
      const base: AppError = {
        code,
        status: spec.status,
        retryable: spec.retryable,
        messageKey: messageKeyFor(code),
        params: extra?.params ?? {},
      };
      const withFields: AppError =
        extra?.fields && extra.fields.length > 0 ? { ...base, fields: extra.fields } : base;
      return extra?.retryAfterMs !== undefined ? { ...withFields, retryAfterMs: extra.retryAfterMs } : withFields;
    },
    has: (code): code is C => Object.hasOwn(table, code),
  };
}

