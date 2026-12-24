import {
  appError,
  defineCommand,
  defineErrors,
  defineEvent,
  defineQuery,
  defineRepo,
  defineSubscriber,
  err,
  ok,
  timestamp,
  uuidv7,
  z,
  type Actor,
  type AppError,
  type AuditEntry,
  type CommandContext,
  type MetricsRegistry,
  type QueryContext,
  type ReadScope,
  type Result,
  type SignedEnvelope,
  type StoredRecord,
  type WriteScope,
} from '@classrup/kernel';
import {
  canonicalizeBytes,
  decodeBase64url,
  ed25519VerifyStrict,
  encodeBase64url,
  publicKeyFromDid,
  sha256Base64url,
} from '@classrup/security';
import { convert, type Money, type Rational } from '../precision/index.ts';
import { currencySeedRepo, resolveCurrency, resolvePrecisionCurrency, type CurrencyDef } from '../currency/index.ts';
import {
  CURRENCY_CODE_RE,
  FX_QUOTE_REVOCATION_SCHEMA,
  FX_QUOTE_SCHEMA,
  POSITIVE_INT_40_RE,
  assetDescriptorSchema,
  embeddedFxQuoteInputSchema,
  exceedsDeviationLimit,
  fxPurposeSchema,
  fxQuoteRecordSchema,
  fxQuoteSigningBytes,
  parseDecimalRateToRational,
  parseEcbDailyXml,
  quoteLabelSchema,
  rationalDeviationBps,
  reduceRational,
  type EmbeddedFxQuoteInput,
  type FxAssetDescriptor,
  type FxPurpose,
  type FxQuote,
  type FxReDerived,
  type FxStatus,
  type FxVerificationLabel,
  type QuoteLabel,
} from './schema.ts';

export * from './schema.ts';

const MODULE = 'F09.S03.M02' as const;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const DEFAULT_VALID_MS = 900_000; // 15 min
const MIN_PROVIDER_VALID_MS = 60_000; // 1 min
const MAX_GENERAL_VALID_MS = 3_600_000; // 60 min
const MIN_MANUAL_VALID_MS = 900_000; // 15 min
const MAX_BARTER_VALID_MS = 86_400_000; // 24 h
const FIAT_STALE_MS = 96 * HOUR_MS;
const CRYPTO_STALE_MS = 5 * 60_000;
const CACHE_TTL_MS = 60_000;
const SKEW_THRESHOLD_MS = 10 * 60_000;
const UNREFERENCED_RETENTION_MS = 30 * DAY_MS;
const REFERENCED_RETENTION_MS = 730 * DAY_MS;
const QUARANTINE_CAP = 100;
const BUFFER_TTL_MS = 24 * HOUR_MS;
const PROVIDER_MAX_ATTEMPTS = 3;

export const ratesErrors = defineErrors({
  COMMERCE_RATE_PAIR_INVALID: { status: 422, retryable: false },
  COMMERCE_RATE_SIGNATURE_INVALID: { status: 422, retryable: false },
  COMMERCE_RATE_UNAVAILABLE: { status: 422, retryable: false },
  COMMERCE_RATE_STALE: { status: 422, retryable: true },
  COMMERCE_RATE_SUSPECT: { status: 422, retryable: false },
  COMMERCE_CURRENCY_MISMATCH: { status: 422, retryable: false },
});

export const fxQuoteRepo = defineRepo({
  type: 'commerce.fx_quote',
  schema: fxQuoteRecordSchema,
  indexes: {
    pair: (d) => `${d.base}/${d.quote}`,
    status: (d) => d.status,
    created: (d) => d.createdAt,
    expiring: (d) => (d.status === 'issued' ? d.expiresAt : null),
  },
});

export const fxQuoteIssuedEvent = defineEvent(
  'commerce.fx_quote.issued',
  1,
  'P1',
  z.strictObject({
    quoteId: uuidv7(),
    base: z.string().regex(CURRENCY_CODE_RE),
    quote: z.string().regex(CURRENCY_CODE_RE),
    rate: z.strictObject({ num: z.string().regex(POSITIVE_INT_40_RE), den: z.string().regex(POSITIVE_INT_40_RE) }),
    source: z.string().max(256).min(1),
    sourceKind: z.enum(['provider', 'manual', 'derived']),
    purpose: fxPurposeSchema,
    issuerRef: z.string().max(512).min(1),
    sourceSigned: z.boolean(),
    issuerSigned: z.boolean(),
    expiresAt: timestamp(),
  }),
);

export const fxQuoteRevokedEvent = defineEvent(
  'commerce.fx_quote.revoked',
  1,
  'P1',
  z.strictObject({
    quoteId: uuidv7(),
    base: z.string().regex(CURRENCY_CODE_RE),
    quote: z.string().regex(CURRENCY_CODE_RE),
    issuerRef: z.string().max(512).min(1),
    revocationCid: z.string().max(512).optional(),
  }),
);

const currencyRegisteredView = defineEvent(
  'commerce.currency.registered',
  1,
  'P0',
  z.object({ code: z.string().max(256) }),
);
const currencyStatusChangedView = defineEvent(
  'commerce.currency.status_changed',
  1,
  'P0',
  z.object({ code: z.string().max(256), to: z.string().max(64) }),
);
const deletionCompletedView = defineEvent(
  'privacy.deletion.completed',
  1,
  'P1',
  z.object({ deletedDid: z.string().max(512).optional(), pseudonym: z.string().max(512).optional() }),
);

export interface RatePairRequest {
  readonly base: string;
  readonly quote: string;
}

export interface RateFetchValue {
  readonly rateToken?: string;
  readonly rational?: Rational;
  readonly asOf: string;
  readonly source: string;
  readonly derived?: boolean;
  readonly relaySignedQuote?: EmbeddedFxQuoteInput;
  readonly relayDisplayName?: string;
}

export interface RateSourcePort {
  readonly id: string;
  readonly endpointHost?: string;
  supportsPair(base: string, quote: string): boolean;
  fetchRate(pair: RatePairRequest): Promise<Result<RateFetchValue, AppError>> | Result<RateFetchValue, AppError>;
}

export interface TrustedRelayKey {
  readonly keyId: string;
  readonly publicKey: Uint8Array;
  readonly displayName: string;
  readonly enabled: boolean;
}

export interface TrustedRelayKeyPort {
  get(keyId: string): TrustedRelayKey | undefined;
}

export interface RatesKeyStatusPort {
  isActive(did: string, keyId?: string, atMs?: number): boolean;
}

export interface RatesBlockPort {
  isBlockedEither(a: string, b: string): boolean;
}

export interface RatesPseudonymPort {
  displayName(did: string): string;
}

export interface RatesRelayPolicyPort {
  isQuoteServiceEnabled(): boolean;
  isRegisteredDeviceKey(did: string): boolean;
}

export interface ApproxFormatPort {
  formatApprox(
    money: { readonly amount: string; readonly currency: string },
    spec: { readonly code: string; readonly exponent: number; readonly kind: string },
    quoteLabel: QuoteLabel,
    locale: string,
    options: { readonly timeZone: string; readonly now: number; readonly translate: (key: string, params: Readonly<Record<string, string | number>>) => string },
  ): Result<string, AppError>;
}

export interface RatesReferenceTrackerPort {
  isReferenced(quoteId: string): boolean;
  lastActivityAt?(quoteId: string): number | undefined;
  isLegalHold?(quoteId: string): boolean;
}

export interface RatesOptions {
  localPrincipal(): string;
  readonly vaultId: string;
  signWithDeviceKey?(bytes: Uint8Array): Uint8Array;
  signWithRelayKey?(bytes: Uint8Array): { readonly keyId: string; readonly sig: Uint8Array };
  readonly adapters?: readonly RateSourcePort[];
  readonly trustedRelayKeys?: TrustedRelayKeyPort;
  readonly keyStatus?: RatesKeyStatusPort;
  readonly blockPort?: RatesBlockPort;
  readonly pseudonymPort?: RatesPseudonymPort;
  readonly relayPolicy?: RatesRelayPolicyPort;
  readonly approxFormat?: ApproxFormatPort;
  readonly auditLog?: AuditEntry[];
  readonly metrics?: MetricsRegistry;
  readonly referenceTracker?: RatesReferenceTrackerPort;
  readonly revocationDestinations?: readonly string[];
  readonly relaySupportedCurrencies?: ReadonlySet<string>;
}

const CATALOG_ADAPTER_IDS = new Set(['ecb-daily']);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isAllowedAdapterHost(adapter: RateSourcePort): boolean {
  if (!adapter.endpointHost) return true;
  return /^[a-z0-9.-]+$/i.test(adapter.endpointHost) && !adapter.endpointHost.includes('://');
}

function codePointLen(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

function cleanPlainText(s: string): boolean {
  return !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(s);
}

function descriptorFromCurrencyDef(def: CurrencyDef): FxAssetDescriptor {
  return {
    code: def.code,
    kind: def.kind,
    decimals: def.decimals,
    ...(def.chainId !== undefined ? { chainId: def.chainId } : {}),
    ...(def.contract !== undefined ? { contract: def.contract } : {}),
  };
}

function descriptorMatches(desc: FxAssetDescriptor, def: CurrencyDef): boolean {
  return (
    desc.code === def.code &&
    desc.kind === def.kind &&
    desc.decimals === def.decimals &&
    (desc.chainId ?? undefined) === (def.chainId ?? undefined) &&
    (desc.contract ?? undefined) === (def.contract ?? undefined)
  );
}

function validateCurrencyPair(tx: ReadScope, base: string, quote: string): Result<{ readonly baseDef: CurrencyDef; readonly quoteDef: CurrencyDef }, AppError> {
  if (!CURRENCY_CODE_RE.test(base) || !CURRENCY_CODE_RE.test(quote) || base === quote) {
    return err(ratesErrors.make('COMMERCE_RATE_PAIR_INVALID'));
  }
  const b = resolveCurrency(tx, base, true);
  if (!b.ok) return err(ratesErrors.make('COMMERCE_RATE_PAIR_INVALID'));
  const q = resolveCurrency(tx, quote, true);
  if (!q.ok) return err(ratesErrors.make('COMMERCE_RATE_PAIR_INVALID'));
  return ok({ baseDef: b.value, quoteDef: q.value });
}

function verifyEd25519OverBytes(sigB64u: string, bytes: Uint8Array, pub: Uint8Array): boolean {
  try {
    const sig = decodeBase64url(sigB64u, 64);
    if (sig.length !== 64) return false;
    return ed25519VerifyStrict(sig, bytes, pub);
  } catch {
    return false;
  }
}

function verifyDidSignature(sigB64u: string, bytes: Uint8Array, did: string): boolean {
  try {
    const pub = publicKeyFromDid(did);
    return verifyEd25519OverBytes(sigB64u, bytes, pub);
  } catch {
    return false;
  }
}

function composeQuoteLabelString(
  verificationLabel: FxVerificationLabel,
  opts: {
    readonly source: string;
    readonly relayDisplayName?: string;
    readonly issuerPseudonym?: string;
    readonly reason?: string;
    readonly purpose: FxPurpose;
  },
): string {
  let core: string;
  switch (verificationLabel) {
    case 'relay_signed':
      core = `signed by relay ${opts.relayDisplayName ?? opts.source}; its asOf and expiry are that relay's claim`;
      break;
    case 'issuer_signed':
      core = `manual rate by ${opts.issuerPseudonym ?? 'unknown'}${opts.reason ? `: ${opts.reason}` : ''}`;
      break;
    case 'fetched_here':
      core = `fetched by you from ${opts.source}`;
      break;
    case 'asserted_unverified':
      core = `source asserted by ${opts.issuerPseudonym ?? 'unknown'}, not verifiable`;
      break;
  }
  return opts.purpose === 'barter_normalization' ? `${core}; pinned rate agreed by all parties` : core;
}

/** Pure chip formatter delegating exclusively to the injected ApproxFormatPort (F14.S02.M02). */
export interface PinnedConversion {
  readonly amount: Money;
  readonly quoteId: string;
  readonly source: string;
  readonly asOf: string;
  readonly expiresAt: string;
}

/**
 * CTR-MNY-001 MNY-4: the conversion a proposal pins by quote id. Exponents come from this vault's
 * registry (MNY-2), a lapsed quote is EXPIRED, and a value in another currency throws (MNY-6).
 */
export function convertPinned(tx: ReadScope, quoteId: string, value: Money, nowMs: number): Result<PinnedConversion, AppError> {
  const quote = tx.repo(fxQuoteRepo).get(quoteId)?.data;
  if (!quote) return err(appError('NOT_FOUND'));
  if (quote.status === 'revoked') return err(appError('CONFLICT_STATE', { params: { quoteId, status: 'revoked' } }));
  if (quote.status === 'expired' || !(Date.parse(quote.expiresAt) > nowMs)) {
    return err(appError('EXPIRED', { params: { quoteId, status: 'expired', expiresAt: quote.expiresAt } }));
  }
  const base = resolvePrecisionCurrency(tx, quote.base);
  if (!base.ok) return base;
  const target = resolvePrecisionCurrency(tx, quote.quote);
  if (!target.ok) return target;
  const converted = convert(value, { base: quote.base, quote: quote.quote, rate: { num: quote.rateNum, den: quote.rateDen } }, base.value.decimals, target.value.decimals);
  return converted.ok
    ? ok(Object.freeze({ amount: converted.value, quoteId, source: quote.source, asOf: quote.asOf, expiresAt: quote.expiresAt }))
    : converted;
}

export function renderRateChip(
  approxPort: ApproxFormatPort,
  money: { readonly amount: string; readonly currency: string },
  spec: { readonly code: string; readonly exponent: number; readonly kind: string },
  quoteLabel: QuoteLabel,
  locale: string,
  options: { readonly timeZone: string; readonly now: number; readonly translate: (key: string, params: Readonly<Record<string, string | number>>) => string },
): Result<string, AppError> {
  return approxPort.formatApprox(money, spec, quoteLabel, locale, options);
}

interface CachedPairRate {
  readonly rational: Rational;
  readonly asOf: string;
  readonly source: string;
  readonly derived: boolean;
  readonly fetchedAt: number;
  readonly relayDisplayName?: string;
  readonly relaySignedQuote?: EmbeddedFxQuoteInput;
}

interface QuarantinedRevocation {
  readonly cid: string;
  readonly reason: string;
  readonly storedAt: number;
  readonly envelope: unknown;
}

interface BufferedRevocation {
  readonly cid: string;
  readonly quoteId: string;
  readonly receivedAt: number;
  readonly envelope: unknown;
}

export function ratesDefinitions(options: RatesOptions) {
  const vaultId = uuidv7().parse(options.vaultId);
  const adapters = options.adapters ?? [];
  const localUserId = (ctx: { readonly actor: Actor; readonly tenantId: string }): string | undefined =>
    ctx.actor.kind === 'user' && ctx.actor.id === options.localPrincipal() && ctx.tenantId === vaultId
      ? ctx.actor.id
      : undefined;
  const local = (ctx: { readonly actor: Actor; readonly tenantId: string }): boolean =>
    localUserId(ctx) !== undefined;

  const pairCache = new Map<string, CachedPairRate>();
  const inflightFetches = new Map<string, Promise<Result<CachedPairRate, AppError>>>();
  const vaultFetchWindow: number[] = [];
  const relayDeviceWindows = new Map<string, number[]>();
  const relayGlobalWindow: number[] = [];
  const issuerRevokeWindows = new Map<string, number[]>();
  const seenRevocationCids = new Map<string, string>();
  const quarantinedRevocations: QuarantinedRevocation[] = [];
  const bufferedRevocations: BufferedRevocation[] = [];

  const relayQuotesCounter = options.metrics?.counter({
    name: 'classrup_commerce_fx_quotes_total',
    help: 'Relay FX quotes by sourceKind and outcome.',
    labels: ['module', 'outcome'],
  });
  const manualQuotesCounter = options.metrics?.counter({
    name: 'classrup_commerce_fx_manual_quotes_total',
    help: 'Local manual FX quote counts.',
    labels: ['module', 'outcome'],
  });
  const embeddedChecksCounter = options.metrics?.counter({
    name: 'classrup_commerce_fx_embedded_checks_total',
    help: 'Embedded FX quote verification outcomes.',
    labels: ['module', 'outcome'],
  });
  const providerLatency = options.metrics?.histogram({
    name: 'classrup_commerce_fx_provider_latency_ms',
    help: 'FX provider latency in milliseconds.',
    labels: ['module', 'code'],
  });
  const cacheAgeGauge = options.metrics?.gauge({
    name: 'classrup_commerce_fx_cache_age_ms',
    help: 'FX rate cache age in milliseconds.',
    labels: ['module', 'code'],
  });

  function checkWindowLimit(timestamps: number[], nowMs: number, limit: number): boolean {
    const cutoff = nowMs - HOUR_MS;
    while (timestamps.length > 0 && timestamps[0]! <= cutoff) timestamps.shift();
    if (timestamps.length >= limit) return false;
    timestamps.push(nowMs);
    return true;
  }

  function lastAcceptedQuoteWithin24h(tx: ReadScope, base: string, quote: string, nowMs: number): FxQuote | undefined {
    const page = tx.repo(fxQuoteRepo).query({ where: { pair: `${base}/${quote}` }, orderBy: 'created', dir: 'desc', limit: 20 });
    if (!page.ok) return undefined;
    const cutoff = nowMs - DAY_MS;
    for (const r of page.value.items) {
      if (r.data.status !== 'revoked' && Date.parse(r.data.createdAt) >= cutoff) return r.data;
    }
    return undefined;
  }

  function findLiveManualQuote(tx: ReadScope, base: string, quote: string, nowMs: number): FxQuote | undefined {
    const page = tx.repo(fxQuoteRepo).query({ where: { pair: `${base}/${quote}` }, orderBy: 'created', dir: 'desc', limit: 20 });
    if (!page.ok) return undefined;
    for (const r of page.value.items) {
      if (r.data.sourceKind === 'manual' && r.data.status === 'issued' && Date.parse(r.data.expiresAt) > nowMs) {
        return r.data;
      }
    }
    return undefined;
  }

  function effectiveStatus(q: FxQuote, nowMs: number): FxStatus {
    if (q.status === 'revoked') return 'revoked';
    if (q.status === 'expired' || Date.parse(q.expiresAt) <= nowMs) return 'expired';
    return 'issued';
  }

  async function fetchFromAdapterWithRetry(
    adapter: RateSourcePort,
    base: string,
    quote: string,
    nowMs: number,
  ): Promise<Result<CachedPairRate, AppError>> {
    if (!isAllowedAdapterHost(adapter)) return err(ratesErrors.make('COMMERCE_RATE_UNAVAILABLE'));
    const cacheKey = `${adapter.id}:${base}/${quote}`;
    const cached = pairCache.get(cacheKey);
    if (cached && nowMs - cached.fetchedAt < CACHE_TTL_MS) {
      cacheAgeGauge?.set({ module: MODULE, code: `${base}/${quote}` }, nowMs - cached.fetchedAt);
      return ok(cached);
    }
    const existingFlight = inflightFetches.get(cacheKey);
    if (existingFlight) return existingFlight;

    const run = (async (): Promise<Result<CachedPairRate, AppError>> => {
      const t0 = globalThis.performance.now();
      let lastErr: AppError | undefined;
      for (let attempt = 0; attempt < PROVIDER_MAX_ATTEMPTS; attempt++) {
        try {
          const res = await adapter.fetchRate({ base, quote });
          if (res.ok) {
            const v = res.value;
            if (v.relaySignedQuote) {
              const rq = v.relaySignedQuote;
              const trusted = options.trustedRelayKeys?.get(rq.issuerRef);
              if (!trusted || !trusted.enabled || !rq.sig || !verifyEd25519OverBytes(rq.sig, fxQuoteSigningBytes(rq), trusted.publicKey)) {
                return err(ratesErrors.make('COMMERCE_RATE_SIGNATURE_INVALID'));
              }
              const entry: CachedPairRate = {
                rational: { num: rq.rateNum, den: rq.rateDen },
                asOf: rq.asOf,
                source: rq.source,
                derived: rq.sourceKind === 'derived',
                fetchedAt: nowMs,
                relayDisplayName: trusted.displayName,
                relaySignedQuote: rq,
              };
              pairCache.set(cacheKey, entry);
              cacheAgeGauge?.set({ module: MODULE, code: `${base}/${quote}` }, 0);
              providerLatency?.observe({ module: MODULE, code: adapter.id }, Math.max(0, globalThis.performance.now() - t0));
              return ok(entry);
            }
            let rational: Rational;
            if (v.rational) {
              const r = reduceRational(BigInt(v.rational.num), BigInt(v.rational.den));
              if (!r.ok) return r;
              rational = r.value;
            } else if (v.rateToken !== undefined) {
              const r = parseDecimalRateToRational(v.rateToken);
              if (!r.ok) return r;
              rational = r.value;
            } else {
              return err(appError('VALIDATION_FAILED'));
            }
            const entry: CachedPairRate = {
              rational,
              asOf: v.asOf,
              source: v.source,
              derived: v.derived === true,
              fetchedAt: nowMs,
              ...(v.relayDisplayName ? { relayDisplayName: v.relayDisplayName } : {}),
            };
            pairCache.set(cacheKey, entry);
            cacheAgeGauge?.set({ module: MODULE, code: `${base}/${quote}` }, 0);
            providerLatency?.observe({ module: MODULE, code: adapter.id }, Math.max(0, globalThis.performance.now() - t0));
            return ok(entry);
          }
          lastErr = res.error;
          if (!res.error.retryable && res.error.code !== 'DEPENDENCY_UNAVAILABLE') {
            return err(res.error);
          }
        } catch (caught) {
          lastErr = appError('DEPENDENCY_UNAVAILABLE', { params: { reason: caught instanceof Error ? caught.message : 'adapter_error' } });
        }
      }
      return err(lastErr ?? appError('DEPENDENCY_UNAVAILABLE'));
    })();

    inflightFetches.set(cacheKey, run);
    try {
      return await run;
    } finally {
      inflightFetches.delete(cacheKey);
    }
  }

  function validateFreshnessAndDeviation(
    tx: ReadScope,
    baseDef: CurrencyDef,
    quoteDef: CurrencyDef,
    rational: Rational,
    asOf: string,
    nowMs: number,
  ): Result<void, AppError> {
    const asOfMs = Date.parse(asOf);
    if (Number.isNaN(asOfMs)) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'asOf', code: 'INVALID_TIMESTAMP' }] }));
    const isCryptoPair = baseDef.kind === 'crypto' || quoteDef.kind === 'crypto';
    const maxAgeMs = isCryptoPair ? CRYPTO_STALE_MS : FIAT_STALE_MS;
    if (nowMs - asOfMs > maxAgeMs) {
      return err(ratesErrors.make('COMMERCE_RATE_STALE'));
    }
    const prev = lastAcceptedQuoteWithin24h(tx, baseDef.code, quoteDef.code, nowMs);
    if (prev && exceedsDeviationLimit(rational, { num: prev.rateNum, den: prev.rateDen }, 50n)) {
      return err(ratesErrors.make('COMMERCE_RATE_SUSPECT'));
    }
    return ok(undefined);
  }

  function addQuarantine(entry: QuarantinedRevocation): void {
    while (quarantinedRevocations.length >= QUARANTINE_CAP) {
      quarantinedRevocations.shift();
    }
    quarantinedRevocations.push(entry);
  }

  function applyRevocationToQuote(
    ctx: CommandContext,
    row: StoredRecord<FxQuote>,
    revocationCid?: string,
    isIngest = false,
  ): Result<{ readonly quoteId: string; readonly revision: number; readonly status: 'revoked' }, AppError> {
    const q = row.data;
    if (q.sourceKind !== 'manual') return err(appError('CONFLICT_STATE', { params: { reason: 'not_manual' } }));
    if (q.status === 'revoked') {
      return ok({ quoteId: row.id, revision: row.revision, status: 'revoked' });
    }
    if (effectiveStatus(q, ctx.clock.now()) === 'expired') {
      return err(appError('CONFLICT_STATE', { params: { reason: 'already_expired' } }));
    }
    const updated: FxQuote = { ...q, status: 'revoked', revision: row.revision + 1 };
    const saved = ctx.tx.repo(fxQuoteRepo).put(row.id, updated, { expectedRevision: row.revision });
    if (!saved.ok) return saved;
    manualQuotesCounter?.inc({ module: MODULE, outcome: isIngest ? 'ingested_revocation' : 'revoked' });
    ctx.emit(fxQuoteRevokedEvent, {
      aggregate: { type: 'fx_quote', id: row.id },
      revision: saved.value.revision,
      payload: {
        quoteId: uuidv7().parse(row.id),
        base: q.base,
        quote: q.quote,
        issuerRef: q.issuerRef,
        ...(revocationCid ? { revocationCid } : {}),
      },
    });
    return ok({ quoteId: row.id, revision: saved.value.revision, status: 'revoked' });
  }

  // ------------------------------------------------------------------ commands

  const request = defineCommand({
    name: 'commerce.fx_quote.request',
    module: MODULE,
    capability: 'commerce.fx_quote.request',
    idempotent: true,
    input: z.strictObject({
      base: z.string().regex(CURRENCY_CODE_RE),
      quote: z.string().regex(CURRENCY_CODE_RE),
      purpose: fxPurposeSchema.default('general'),
      validForMs: z.int().min(1).max(MAX_BARTER_VALID_MS).default(DEFAULT_VALID_MS),
      sourceId: z.string().min(1).max(80).optional(),
    }),
    handler: async (ctx, input) => {
      const actorId = localUserId(ctx);
      if (!actorId) return err(appError('FORBIDDEN'));
      const maxValid = input.purpose === 'general' ? MAX_GENERAL_VALID_MS : MAX_BARTER_VALID_MS;
      if (input.validForMs < MIN_PROVIDER_VALID_MS || input.validForMs > maxValid) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'validForMs', code: 'OUT_OF_RANGE' }] }));
      }
      const pair = validateCurrencyPair(ctx.tx, input.base, input.quote);
      if (!pair.ok) return pair;
      const { baseDef, quoteDef } = pair.value;
      const nowMs = ctx.clock.now();

      const adapter = input.sourceId !== undefined
        ? adapters.find((a) => a.id === input.sourceId && a.supportsPair(baseDef.code, quoteDef.code))
        : adapters.find((a) => a.supportsPair(baseDef.code, quoteDef.code));

      if (!adapter) {
        const manualFallback = findLiveManualQuote(ctx.tx, baseDef.code, quoteDef.code, nowMs);
        if (manualFallback) return ok(manualFallback);
        return err(ratesErrors.make('COMMERCE_RATE_UNAVAILABLE'));
      }

      const cacheKey = `${adapter.id}:${baseDef.code}/${quoteDef.code}`;
      const cachedHit = pairCache.get(cacheKey);
      const isCacheHit = cachedHit !== undefined && nowMs - cachedHit.fetchedAt < CACHE_TTL_MS;
      if (!isCacheHit && !checkWindowLimit(vaultFetchWindow, nowMs, 30)) {
        return err(appError('RATE_LIMITED', { retryAfterMs: HOUR_MS }));
      }

      const fetchedRes = isCacheHit
        ? ok(cachedHit)
        : await fetchFromAdapterWithRetry(adapter, baseDef.code, quoteDef.code, nowMs);

      if (!fetchedRes.ok) {
        if (fetchedRes.error.code === 'DEPENDENCY_UNAVAILABLE') {
          const manualFallback = findLiveManualQuote(ctx.tx, baseDef.code, quoteDef.code, nowMs);
          if (manualFallback) return ok(manualFallback);
        }
        return fetchedRes;
      }

      const rateData = fetchedRes.value;
      const relayQuote = rateData.relaySignedQuote;
      const sanity = validateFreshnessAndDeviation(ctx.tx, baseDef, quoteDef, rateData.rational, rateData.asOf, nowMs);
      if (!sanity.ok) return sanity;

      const repo = ctx.tx.repo(fxQuoteRepo);
      const id = relayQuote && !repo.get(relayQuote.id) ? relayQuote.id : ctx.ids.next();
      const createdAt = ctx.clock.iso();
      const expiresAt = relayQuote?.expiresAt ?? new Date(nowMs + input.validForMs).toISOString();
      const descriptors: FxAssetDescriptor[] = [];
      if (baseDef.kind === 'crypto' || baseDef.snapshotVersion === undefined) descriptors.push(descriptorFromCurrencyDef(baseDef));
      if (quoteDef.kind === 'crypto' || quoteDef.snapshotVersion === undefined) descriptors.push(descriptorFromCurrencyDef(quoteDef));

      const isRelay = relayQuote !== undefined;
      const quoteRec: FxQuote = {
        id,
        vaultId,
        base: baseDef.code,
        quote: quoteDef.code,
        rateNum: rateData.rational.num,
        rateDen: rateData.rational.den,
        source: rateData.source,
        sourceKind: rateData.derived ? 'derived' : 'provider',
        purpose: input.purpose,
        asOf: rateData.asOf,
        expiresAt,
        status: effectiveStatus({ status: 'issued', expiresAt } as FxQuote, nowMs),
        issuerRef: relayQuote ? relayQuote.issuerRef : actorId,
        ...(relayQuote?.sig ? { sig: relayQuote.sig } : {}),
        sourceSigned: isRelay,
        issuerSigned: false,
        verificationLabel: isRelay ? 'relay_signed' : 'fetched_here',
        ...(descriptors.length > 0 ? { assetDescriptors: descriptors } : {}),
        ...(rateData.relayDisplayName ? { relayDisplayName: rateData.relayDisplayName } : {}),
        revision: 1,
        createdAt,
      };

      const saved = ctx.tx.repo(fxQuoteRepo).put(id, quoteRec, { expectedRevision: 0 });
      if (!saved.ok) return saved;
      ctx.log.info('fx_quote.issued', {
        quoteId: id,
        base: quoteRec.base,
        quote: quoteRec.quote,
        sourceKind: quoteRec.sourceKind,
        purpose: quoteRec.purpose,
        correlationId: ctx.correlationId,
      });
      ctx.emit(fxQuoteIssuedEvent, {
        aggregate: { type: 'fx_quote', id },
        revision: 1,
        payload: {
          quoteId: uuidv7().parse(id),
          base: quoteRec.base,
          quote: quoteRec.quote,
          rate: { num: quoteRec.rateNum, den: quoteRec.rateDen },
          source: quoteRec.source,
          sourceKind: quoteRec.sourceKind,
          purpose: quoteRec.purpose,
          issuerRef: quoteRec.issuerRef,
          sourceSigned: quoteRec.sourceSigned,
          issuerSigned: quoteRec.issuerSigned,
          expiresAt: quoteRec.expiresAt,
        },
      });
      return ok(saved.value.data);
    },
  });

  const issueManual = defineCommand({
    name: 'commerce.fx_quote.issue_manual',
    module: MODULE,
    capability: 'commerce.fx_quote.issue_manual',
    idempotent: true,
    input: z.strictObject({
      base: z.string().regex(CURRENCY_CODE_RE),
      quote: z.string().regex(CURRENCY_CODE_RE),
      rate: z.strictObject({
        num: z.string().regex(POSITIVE_INT_40_RE),
        den: z.string().regex(POSITIVE_INT_40_RE),
      }),
      reason: z.string().max(4096).refine((s) => codePointLen(s.trim()) >= 1 && codePointLen(s) <= 200 && cleanPlainText(s), { params: { code: 'INVALID_REASON' } }),
      purpose: fxPurposeSchema.default('general'),
      validForMs: z.int().min(1).max(MAX_BARTER_VALID_MS).default(DEFAULT_VALID_MS),
    }),
    handler: (ctx, input) => {
      const actorId = localUserId(ctx);
      if (!actorId) return err(appError('FORBIDDEN'));
      if (input.validForMs < MIN_MANUAL_VALID_MS || input.validForMs > MAX_BARTER_VALID_MS) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'validForMs', code: 'OUT_OF_RANGE' }] }));
      }
      const pair = validateCurrencyPair(ctx.tx, input.base, input.quote);
      if (!pair.ok) return pair;
      const { baseDef, quoteDef } = pair.value;
      const reduced = reduceRational(BigInt(input.rate.num), BigInt(input.rate.den));
      if (!reduced.ok) return reduced;

      const nowMs = ctx.clock.now();
      const id = ctx.ids.next();
      const createdAt = ctx.clock.iso();
      const expiresAt = new Date(nowMs + input.validForMs).toISOString();
      const issuerDid = actorId;
      const issuerPseudonym = options.pseudonymPort?.displayName(issuerDid) ?? issuerDid;
      const label = `manual rate by ${issuerPseudonym}: ${input.reason}`;
      const descriptors: FxAssetDescriptor[] = [];
      if (baseDef.kind === 'crypto' || baseDef.snapshotVersion === undefined) descriptors.push(descriptorFromCurrencyDef(baseDef));
      if (quoteDef.kind === 'crypto' || quoteDef.snapshotVersion === undefined) descriptors.push(descriptorFromCurrencyDef(quoteDef));

      const unsignedBody = {
        id,
        base: baseDef.code,
        quote: quoteDef.code,
        rateNum: reduced.value.num,
        rateDen: reduced.value.den,
        source: `manual:${issuerDid}`,
        sourceKind: 'manual' as const,
        purpose: input.purpose,
        label,
        reason: input.reason,
        asOf: createdAt,
        expiresAt,
        issuerRef: issuerDid,
        ...(descriptors.length > 0 ? { assetDescriptors: descriptors } : {}),
        createdAt,
      };
      const sig = options.signWithDeviceKey ? encodeBase64url(options.signWithDeviceKey(fxQuoteSigningBytes(unsignedBody))) : undefined;
      const quoteRec: FxQuote = {
        ...unsignedBody,
        vaultId,
        status: 'issued',
        ...(sig ? { sig } : {}),
        sourceSigned: false,
        issuerSigned: sig !== undefined,
        verificationLabel: 'issuer_signed',
        issuerPseudonym,
        revision: 1,
        createdAt,
      };

      const saved = ctx.tx.repo(fxQuoteRepo).put(id, quoteRec, { expectedRevision: 0 });
      if (!saved.ok) return saved;
      manualQuotesCounter?.inc({ module: MODULE, outcome: 'issued' });
      ctx.log.info('fx_quote.issued', {
        quoteId: id,
        base: quoteRec.base,
        quote: quoteRec.quote,
        reason: input.reason,
        sourceKind: 'manual',
        purpose: quoteRec.purpose,
        correlationId: ctx.correlationId,
      });
      ctx.emit(fxQuoteIssuedEvent, {
        aggregate: { type: 'fx_quote', id },
        revision: 1,
        payload: {
          quoteId: uuidv7().parse(id),
          base: quoteRec.base,
          quote: quoteRec.quote,
          rate: { num: quoteRec.rateNum, den: quoteRec.rateDen },
          source: quoteRec.source,
          sourceKind: 'manual',
          purpose: quoteRec.purpose,
          issuerRef: quoteRec.issuerRef,
          sourceSigned: false,
          issuerSigned: quoteRec.issuerSigned,
          expiresAt: quoteRec.expiresAt,
        },
      });
      return ok(saved.value.data);
    },
  });

  const relayIssue = defineCommand({
    name: 'commerce.fx_quote.relay_issue',
    module: MODULE,
    capability: 'commerce.fx_quote.relay_issue',
    idempotent: true,
    surface: 'relay',
    input: z.strictObject({
      base: z.string().regex(CURRENCY_CODE_RE),
      quote: z.string().regex(CURRENCY_CODE_RE),
      purpose: fxPurposeSchema.default('general'),
      validForMs: z.int().min(1).max(MAX_BARTER_VALID_MS).default(DEFAULT_VALID_MS),
      sourceId: z.string().min(1).max(80).optional(),
    }),
    handler: async (ctx, input) => {
      if (options.relayPolicy && !options.relayPolicy.isQuoteServiceEnabled()) {
        return err(appError('FEATURE_DISABLED'));
      }
      if (ctx.actor.kind !== 'user' || (options.relayPolicy && !options.relayPolicy.isRegisteredDeviceKey(ctx.actor.id))) {
        return err(appError('FORBIDDEN'));
      }
      if (!options.signWithRelayKey) {
        return err(appError('DEPENDENCY_UNAVAILABLE'));
      }
      const maxValid = input.purpose === 'general' ? MAX_GENERAL_VALID_MS : MAX_BARTER_VALID_MS;
      if (input.validForMs < MIN_PROVIDER_VALID_MS || input.validForMs > maxValid) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'validForMs', code: 'OUT_OF_RANGE' }] }));
      }
      const nowMs = ctx.clock.now();
      const deviceWin = relayDeviceWindows.get(ctx.actor.id) ?? [];
      relayDeviceWindows.set(ctx.actor.id, deviceWin);
      if (!checkWindowLimit(deviceWin, nowMs, 30) || !checkWindowLimit(relayGlobalWindow, nowMs, 600)) {
        return err(appError('RATE_LIMITED', { retryAfterMs: HOUR_MS }));
      }

      // Validate currencies via vault registry when seeded, or relaySupportedCurrencies
      let baseDef: CurrencyDef | undefined;
      let quoteDef: CurrencyDef | undefined;
      if (ctx.tx.repo(currencySeedRepo).get('seed')) {
        const pair = validateCurrencyPair(ctx.tx, input.base, input.quote);
        if (!pair.ok) {
          relayQuotesCounter?.inc({ module: MODULE, outcome: 'unavailable' });
          return pair;
        }
        baseDef = pair.value.baseDef;
        quoteDef = pair.value.quoteDef;
      } else if (options.relaySupportedCurrencies) {
        if (input.base === input.quote || !options.relaySupportedCurrencies.has(input.base) || !options.relaySupportedCurrencies.has(input.quote)) {
          return err(ratesErrors.make('COMMERCE_RATE_PAIR_INVALID'));
        }
      } else if (input.base === input.quote) {
        return err(ratesErrors.make('COMMERCE_RATE_PAIR_INVALID'));
      }

      const adapter = input.sourceId !== undefined
        ? adapters.find((a) => a.id === input.sourceId && a.supportsPair(input.base, input.quote))
        : adapters.find((a) => a.supportsPair(input.base, input.quote));
      if (!adapter) {
        relayQuotesCounter?.inc({ module: MODULE, outcome: 'unavailable' });
        return err(ratesErrors.make('COMMERCE_RATE_UNAVAILABLE'));
      }

      const fetched = await fetchFromAdapterWithRetry(adapter, input.base, input.quote, nowMs);
      if (!fetched.ok) {
        relayQuotesCounter?.inc({ module: MODULE, outcome: 'unavailable' });
        return fetched;
      }

      const isCrypto = baseDef?.kind === 'crypto' || quoteDef?.kind === 'crypto';
      const asOfMs = Date.parse(fetched.value.asOf);
      if (nowMs - asOfMs > (isCrypto ? CRYPTO_STALE_MS : FIAT_STALE_MS)) {
        relayQuotesCounter?.inc({ module: MODULE, outcome: 'stale' });
        return err(ratesErrors.make('COMMERCE_RATE_STALE'));
      }

      const id = ctx.ids.next();
      const createdAt = ctx.clock.iso();
      const expiresAt = new Date(nowMs + input.validForMs).toISOString();
      const signedKeyPlaceholder = options.signWithRelayKey(new Uint8Array(0)).keyId;
      const trusted = options.trustedRelayKeys?.get(signedKeyPlaceholder);
      const unsignedBody = {
        id,
        base: input.base,
        quote: input.quote,
        rateNum: fetched.value.rational.num,
        rateDen: fetched.value.rational.den,
        source: fetched.value.source,
        sourceKind: (fetched.value.derived ? 'derived' : 'provider') as 'provider' | 'derived',
        purpose: input.purpose,
        asOf: fetched.value.asOf,
        expiresAt,
        issuerRef: signedKeyPlaceholder,
        createdAt,
      };
      const signed = options.signWithRelayKey(fxQuoteSigningBytes(unsignedBody));
      const relayQuote: FxQuote = {
        ...unsignedBody,
        vaultId,
        status: 'issued',
        sig: encodeBase64url(signed.sig),
        sourceSigned: true,
        issuerSigned: false,
        verificationLabel: 'relay_signed',
        ...(trusted ? { relayDisplayName: trusted.displayName } : {}),
        revision: 1,
        createdAt,
      };
      relayQuotesCounter?.inc({ module: MODULE, outcome: `issued_${relayQuote.sourceKind}` });
      return ok(relayQuote);
    },
  });

  const revoke = defineCommand({
    name: 'commerce.fx_quote.revoke',
    module: MODULE,
    capability: 'commerce.fx_quote.revoke',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      quoteId: uuidv7(),
      expectedRevision: z.int().min(1),
    }),
    handler: (ctx, input) => {
      const actorId = localUserId(ctx);
      if (!actorId) return err(appError('FORBIDDEN'));
      const row = ctx.tx.repo(fxQuoteRepo).get(input.quoteId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      if (row.data.sourceKind !== 'manual') return err(appError('CONFLICT_STATE', { params: { reason: 'not_manual' } }));
      if (row.data.issuerRef !== actorId) return err(appError('FORBIDDEN'));

      let revocationCid: string | undefined;
      let signedEnv: SignedEnvelope | undefined;
      if (options.signWithDeviceKey) {
        const body = {
          v: 1,
          type: FX_QUOTE_REVOCATION_SCHEMA,
          author: actorId,
          createdAt: ctx.clock.iso(),
          seq: row.revision,
          prev: null,
          payload: { quoteId: row.id },
          ext: { signerKey: actorId },
        };
        const cid = `sha256-${sha256Base64url(canonicalizeBytes(body))}`;
        const withCid = { ...body, cid };
        const sig = encodeBase64url(options.signWithDeviceKey(canonicalizeBytes(withCid)));
        revocationCid = cid;
        signedEnv = { ...withCid, sig } as unknown as SignedEnvelope;
      }

      const applied = applyRevocationToQuote(ctx, row, revocationCid, false);
      if (!applied.ok) return applied;
      if (signedEnv) {
        for (const dest of options.revocationDestinations ?? ['peers']) {
          ctx.tx.sync.enqueue(dest, signedEnv);
        }
      }
      return applied;
    },
  });

  const ingestRevocation = defineCommand({
    name: 'commerce.fx_quote.ingest_revocation',
    module: MODULE,
    capability: 'commerce.fx_quote.ingest',
    idempotent: true,
    input: z.strictObject({
      envelope: z.record(z.string().max(512), z.unknown()),
    }),
    handler: (
      ctx,
      input,
    ): Result<
      {
        readonly outcome: 'dropped' | 'duplicate' | 'buffered' | 'quarantined' | 'applied';
        readonly reason?: 'blocked' | 'quote_unknown' | 'not_manual' | 'signer_not_issuer';
      },
      AppError
    > => {
      const actorId = localUserId(ctx);
      if (!actorId) return err(appError('FORBIDDEN'));
      const env = input.envelope;
      if (env['v'] !== 1) return err(appError('UNSUPPORTED_SCHEMA_VERSION'));
      const parsed = z.strictObject({
        v: z.literal(1),
        type: z.literal(FX_QUOTE_REVOCATION_SCHEMA),
        cid: z.string().regex(/^sha256-[A-Za-z0-9_-]{43}$/),
        author: z.string().max(512).min(1),
        createdAt: timestamp(),
        seq: z.int().min(1),
        prev: z.string().max(512).nullable(),
        payload: z.strictObject({ quoteId: uuidv7() }),
        ext: z.record(z.string().max(512), z.unknown()).optional(),
        sig: z.string().max(512).min(1),
      }).safeParse(env);
      if (!parsed.success) return err(appError('VALIDATION_FAILED'));

      const e = parsed.data;
      if (options.blockPort?.isBlockedEither(actorId, e.author)) {
        return ok({ outcome: 'dropped' as const, reason: 'blocked' as const });
      }
      if (seenRevocationCids.has(e.cid)) {
        return ok({ outcome: 'duplicate' as const });
      }

      // Verify FED-2 CID and Ed25519 signature
      const { cid: claimedCid, sig: claimedSig, ...unsignedNoCid } = e;
      const computedCid = `sha256-${sha256Base64url(canonicalizeBytes(unsignedNoCid))}`;
      if (computedCid !== claimedCid) return err(ratesErrors.make('COMMERCE_RATE_SIGNATURE_INVALID'));
      // The issuer check below reads `author`, and no delegation can be checked here, so another signerKey is refused.
      const foreignKey = e.ext !== undefined && Object.hasOwn(e.ext, 'signerKey') && e.ext['signerKey'] !== e.author;
      if (foreignKey || (options.keyStatus && !options.keyStatus.isActive(e.author, e.author, ctx.clock.now()))) {
        return err(ratesErrors.make('COMMERCE_RATE_SIGNATURE_INVALID'));
      }
      if (!verifyDidSignature(claimedSig, canonicalizeBytes({ ...unsignedNoCid, cid: claimedCid }), e.author)) {
        return err(ratesErrors.make('COMMERCE_RATE_SIGNATURE_INVALID'));
      }

      const row = ctx.tx.repo(fxQuoteRepo).get(e.payload.quoteId);
      if (!row) {
        seenRevocationCids.set(e.cid, 'buffered');
        bufferedRevocations.push({ cid: e.cid, quoteId: e.payload.quoteId, receivedAt: ctx.clock.now(), envelope: e });
        return ok({ outcome: 'buffered' as const, reason: 'quote_unknown' as const });
      }
      if (row.data.sourceKind !== 'manual') {
        seenRevocationCids.set(e.cid, 'quarantined');
        addQuarantine({ cid: e.cid, reason: 'not_manual', storedAt: ctx.clock.now(), envelope: e });
        return ok({ outcome: 'quarantined' as const, reason: 'not_manual' as const });
      }
      if (e.author !== row.data.issuerRef) {
        seenRevocationCids.set(e.cid, 'quarantined');
        addQuarantine({ cid: e.cid, reason: 'signer_not_issuer', storedAt: ctx.clock.now(), envelope: e });
        return ok({ outcome: 'quarantined' as const, reason: 'signer_not_issuer' as const });
      }

      // Known issuer rate limit: 20/hr
      const win = issuerRevokeWindows.get(e.author) ?? [];
      issuerRevokeWindows.set(e.author, win);
      if (!checkWindowLimit(win, ctx.clock.now(), 20)) {
        return err(appError('RATE_LIMITED', { retryAfterMs: HOUR_MS }));
      }

      seenRevocationCids.set(e.cid, 'applied');
      const applied = applyRevocationToQuote(ctx, row, e.cid, true);
      if (!applied.ok) return applied;
      return ok({ outcome: 'applied' as const });
    },
  });

  // ------------------------------------------------------------------ queries

  const check = defineQuery({
    name: 'commerce.fx_quote.check',
    module: MODULE,
    capability: 'commerce.fx_quote.read',
    input: z.strictObject({
      quoteId: uuidv7(),
      minRemainingMs: z.int().min(0).optional(),
    }),
    handler: (
      ctx,
      input,
    ): Result<
      {
        readonly valid: boolean;
        readonly status: FxStatus;
        readonly expiresAt: string;
        readonly msRemaining: number;
        readonly label: string;
      },
      AppError
    > => {
      if (!local(ctx)) return err(appError('FORBIDDEN'));
      const row = ctx.tx.repo(fxQuoteRepo).get(input.quoteId);
      if (!row) return err(appError('NOT_FOUND'));
      const q = row.data;
      const nowMs = ctx.clock.now();
      const status = effectiveStatus(q, nowMs);
      const label = composeQuoteLabelString(q.verificationLabel, {
        source: q.source,
        relayDisplayName: q.relayDisplayName,
        issuerPseudonym: q.issuerPseudonym ?? options.pseudonymPort?.displayName(q.issuerRef),
        reason: q.reason,
        purpose: q.purpose,
      });
      if (status === 'expired') {
        return err(appError('EXPIRED', { params: { quoteId: q.id, status: 'expired', expiresAt: q.expiresAt } }));
      }
      if (status === 'revoked') {
        return ok({ valid: false, status: 'revoked' as const, expiresAt: q.expiresAt, msRemaining: 0, label });
      }
      const msRemaining = Math.max(0, Date.parse(q.expiresAt) - nowMs);
      const minNeed = input.minRemainingMs ?? 0;
      if (msRemaining < minNeed) {
        return err(appError('EXPIRED', { params: { quoteId: q.id, status: 'expired', expiresAt: q.expiresAt, msRemaining } }));
      }
      return ok({ valid: true, status: 'issued' as const, expiresAt: q.expiresAt, msRemaining, label });
    },
  });

  const get = defineQuery({
    name: 'commerce.fx_quote.get',
    module: MODULE,
    capability: 'commerce.fx_quote.read',
    input: z.strictObject({ quoteId: uuidv7() }),
    handler: (ctx, input) => {
      if (!local(ctx)) return err(appError('FORBIDDEN'));
      const row = ctx.tx.repo(fxQuoteRepo).get(input.quoteId);
      return row ? ok(row.data) : err(appError('NOT_FOUND'));
    },
  });

  async function verifyEmbeddedInternal(
    ctx: QueryContext,
    input: {
      readonly quote: EmbeddedFxQuoteInput;
      readonly embeddingSignerId: string;
      readonly embeddingReceivedAt: string;
      readonly embeddingSignedAt?: string;
      readonly reDerive?: boolean;
    },
  ): Promise<Result<{
    readonly sourceSigned: boolean;
    readonly issuerSigned: boolean;
    readonly verificationLabel: FxVerificationLabel;
    readonly label: string;
    readonly expired: boolean;
    readonly skewNote?: string;
    readonly issuerPseudonym: string;
    readonly reDerived?: FxReDerived;
    readonly embeddedRecord: FxQuote;
  }, AppError>> {
    const q = input.quote;
    if (q.base === q.quote) return err(ratesErrors.make('COMMERCE_RATE_PAIR_INVALID'));
    const bDef = resolveCurrency(ctx.tx, q.base, false);
    const qDef = resolveCurrency(ctx.tx, q.quote, false);
    if (!bDef.ok || !qDef.ok) return err(ratesErrors.make('COMMERCE_RATE_PAIR_INVALID'));

    // V13: asset descriptors required & must match local CurrencyDef for crypto or non-snapshot currencies
    for (const def of [bDef.value, qDef.value]) {
      if (def.kind === 'crypto' || def.snapshotVersion === undefined) {
        const found = q.assetDescriptors?.find((d) => d.code === def.code);
        if (!found || !descriptorMatches(found, def)) {
          embeddedChecksCounter?.inc({ module: MODULE, outcome: 'rejected' });
          return err(ratesErrors.make('COMMERCE_CURRENCY_MISMATCH'));
        }
      }
    }

    const signingBytes = fxQuoteSigningBytes(q);
    let sourceSigned = false;
    let issuerSigned = false;
    let verificationLabel: FxVerificationLabel = 'asserted_unverified';
    let relayDisplayName = q.relayDisplayName;

    if (q.sourceKind === 'manual') {
      // V11: manual quotes MUST be signed by issuerRef's active device key
      const keyActive = options.keyStatus ? options.keyStatus.isActive(q.issuerRef, undefined, ctx.clock.now()) : true;
      if (!q.sig || !keyActive || !verifyDidSignature(q.sig, signingBytes, q.issuerRef)) {
        embeddedChecksCounter?.inc({ module: MODULE, outcome: 'rejected' });
        return err(ratesErrors.make('COMMERCE_RATE_SIGNATURE_INVALID'));
      }
      issuerSigned = true;
      sourceSigned = false;
      verificationLabel = 'issuer_signed';
    } else if (q.sig !== undefined) {
      // Relay-signed quote: sig MUST verify under a trusted relay key (V09)
      const trusted = options.trustedRelayKeys?.get(q.issuerRef);
      if (!trusted || !trusted.enabled || !verifyEd25519OverBytes(q.sig, signingBytes, trusted.publicKey)) {
        embeddedChecksCounter?.inc({ module: MODULE, outcome: 'rejected' });
        return err(ratesErrors.make('COMMERCE_RATE_SIGNATURE_INVALID'));
      }
      sourceSigned = true;
      verificationLabel = 'relay_signed';
      relayDisplayName = trusted.displayName;
    } else {
      // Unsigned direct-provider quote embedded by peer: asserted_unverified (sourceSigned false)
      sourceSigned = false;
      issuerSigned = false;
      verificationLabel = 'asserted_unverified';
    }

    const issuerPseudonym = q.issuerPseudonym ?? options.pseudonymPort?.displayName(q.issuerRef) ?? options.pseudonymPort?.displayName(input.embeddingSignerId) ?? q.issuerRef;
    const nowMs = ctx.clock.now();
    const expired = Date.parse(q.expiresAt) <= nowMs || q.status === 'expired' || q.status === 'revoked';

    const receivedMs = Date.parse(input.embeddingReceivedAt);
    const asOfSkew = Math.abs(Date.parse(q.asOf) - (Number.isFinite(receivedMs) ? receivedMs : nowMs));
    const signedSkew = input.embeddingSignedAt ? Math.abs(Date.parse(input.embeddingSignedAt) - (Number.isFinite(receivedMs) ? receivedMs : nowMs)) : 0;
    const skewNote = asOfSkew > SKEW_THRESHOLD_MS || signedSkew > SKEW_THRESHOLD_MS
      ? 'Clock skew > 10 minutes between claimed time and local clock; expiry evaluated on local clock'
      : undefined;

    let reDerived: FxReDerived | undefined;
    if (input.reDerive && bDef.value.kind === 'fiat' && qDef.value.kind === 'fiat') {
      const ecb = adapters.find((a) => a.id === 'ecb-daily' && a.supportsPair(q.base, q.quote));
      if (ecb) {
        const fetched = await fetchFromAdapterWithRetry(ecb, q.base, q.quote, nowMs);
        if (fetched.ok) {
          const deviationBps = rationalDeviationBps({ num: q.rateNum, den: q.rateDen }, fetched.value.rational);
          reDerived = {
            referenceRate: fetched.value.rational,
            referenceSource: 'ecb-daily',
            deviationBps,
            checkedAt: ctx.clock.iso(),
          };
        }
      }
    }

    const label = composeQuoteLabelString(verificationLabel, {
      source: q.source,
      relayDisplayName,
      issuerPseudonym,
      reason: q.reason,
      purpose: q.purpose,
    });
    embeddedChecksCounter?.inc({ module: MODULE, outcome: verificationLabel });

    const embeddedRecord: FxQuote = {
      id: q.id,
      vaultId,
      base: q.base,
      quote: q.quote,
      rateNum: q.rateNum,
      rateDen: q.rateDen,
      source: q.source,
      sourceKind: q.sourceKind,
      purpose: q.purpose,
      ...(q.label !== undefined ? { label: q.label } : {}),
      ...(q.reason !== undefined ? { reason: q.reason } : {}),
      asOf: q.asOf,
      expiresAt: q.expiresAt,
      status: q.status === 'revoked' ? 'revoked' : expired ? 'expired' : 'issued',
      ...(q.derivedFrom !== undefined ? { derivedFrom: q.derivedFrom } : {}),
      issuerRef: q.issuerRef,
      ...(q.sig !== undefined ? { sig: q.sig } : {}),
      sourceSigned,
      issuerSigned,
      verificationLabel,
      receivedFrom: input.embeddingSignerId,
      receivedAt: input.embeddingReceivedAt,
      ...(reDerived ? { reDerived } : {}),
      ...(q.assetDescriptors ? { assetDescriptors: q.assetDescriptors } : {}),
      ...(relayDisplayName ? { relayDisplayName } : {}),
      issuerPseudonym,
      revision: q.revision ?? 1,
      createdAt: q.createdAt,
    };

    return ok({
      sourceSigned,
      issuerSigned,
      verificationLabel,
      label,
      expired,
      ...(skewNote ? { skewNote } : {}),
      issuerPseudonym,
      ...(reDerived ? { reDerived } : {}),
      embeddedRecord,
    });
  }

  const verifyEmbedded = defineQuery({
    name: 'commerce.fx_quote.verify_embedded',
    module: MODULE,
    capability: 'commerce.fx_quote.read',
    input: z.strictObject({
      quote: embeddedFxQuoteInputSchema,
      embeddingSignerId: z.string().max(512).min(1),
      embeddingReceivedAt: timestamp(),
      embeddingSignedAt: timestamp().optional(),
      reDerive: z.boolean().optional(),
    }),
    handler: (ctx, input) => {
      if (!local(ctx)) return err(appError('FORBIDDEN'));
      return verifyEmbeddedInternal(ctx, input);
    },
  });

  function buildQuoteLabelFromRecord(q: FxQuote, nowMs: number, pinned?: { readonly consentCollected: boolean }): QuoteLabel {
    const status = effectiveStatus(q, nowMs);
    const signatureVerified =
      q.verificationLabel === 'relay_signed' ? q.sourceSigned :
      q.verificationLabel === 'issuer_signed' ? q.issuerSigned :
      q.verificationLabel === 'fetched_here';
    const issuerDisplay =
      q.sourceKind === 'manual' ? (q.issuerPseudonym ?? options.pseudonymPort?.displayName(q.issuerRef) ?? q.issuerRef) :
      q.verificationLabel === 'relay_signed' ? (q.relayDisplayName ?? q.issuerRef) :
      !CATALOG_ADAPTER_IDS.has(q.source) ? (q.issuerPseudonym ?? options.pseudonymPort?.displayName(q.issuerRef) ?? q.issuerRef) :
      undefined;
    const baseText = composeQuoteLabelString(q.verificationLabel, {
      source: q.source,
      relayDisplayName: q.relayDisplayName,
      issuerPseudonym: q.issuerPseudonym ?? options.pseudonymPort?.displayName(q.issuerRef),
      reason: q.reason,
      purpose: q.purpose,
    });
    const labelText = pinned?.consentCollected ? `${baseText}; pinned rate agreed by all parties` : (q.label ?? baseText);
    const rawSource = q.source.length > 80 ? q.source.slice(0, 80) : q.source;

    return quoteLabelSchema.parse({
      source: rawSource,
      sourceKind: q.sourceKind,
      ...(issuerDisplay ? { issuerDisplay: issuerDisplay.slice(0, 80) } : {}),
      ...(labelText ? { label: labelText.slice(0, 320) } : {}),
      signatureVerified,
      asOf: q.asOf,
      expiresAt: q.expiresAt,
      status,
      ...(pinned ? { pinned } : {}),
    });
  }

  const quoteLabelQuery = defineQuery({
    name: 'commerce.fx_quote.quote_label',
    module: MODULE,
    capability: 'commerce.fx_quote.read',
    input: z.union([
      z.strictObject({
        quoteId: uuidv7(),
        pinned: z.strictObject({ consentCollected: z.boolean() }).optional(),
      }),
      z.strictObject({
        quote: embeddedFxQuoteInputSchema,
        embeddingSignerId: z.string().max(512).min(1),
        embeddingReceivedAt: timestamp(),
        pinned: z.strictObject({ consentCollected: z.boolean() }).optional(),
      }),
    ]),
    handler: async (ctx, input) => {
      if (!local(ctx)) return err(appError('FORBIDDEN'));
      const nowMs = ctx.clock.now();
      if ('quoteId' in input) {
        const row = ctx.tx.repo(fxQuoteRepo).get(input.quoteId);
        if (!row) return err(appError('NOT_FOUND'));
        return ok(buildQuoteLabelFromRecord(row.data, nowMs, input.pinned));
      }
      const verified = await verifyEmbeddedInternal(ctx, {
        quote: input.quote,
        embeddingSignerId: input.embeddingSignerId,
        embeddingReceivedAt: input.embeddingReceivedAt,
      });
      if (!verified.ok) return verified;
      return ok(buildQuoteLabelFromRecord(verified.value.embeddedRecord, nowMs, input.pinned));
    },
  });

  // ------------------------------------------------------------------ subscribers

  const onCurrencyRegistered = defineSubscriber({
    name: 'commerce.rates_currency_registered',
    module: MODULE,
    events: [currencyRegisteredView],
    handler: (_ctx, _env) => ok(undefined),
  });

  const onCurrencyStatusChanged = defineSubscriber({
    name: 'commerce.rates_currency_status_changed',
    module: MODULE,
    events: [currencyStatusChangedView],
    handler: (_ctx, env) => {
      for (const key of [...pairCache.keys()]) {
        if (key.includes(`:${env.payload.code}/`) || key.endsWith(`/${env.payload.code}`)) {
          pairCache.delete(key);
        }
      }
      return ok(undefined);
    },
  });

  const onDeletionCompleted = defineSubscriber({
    name: 'commerce.rates_deletion_completed',
    module: MODULE,
    events: [deletionCompletedView],
    handler: (_ctx, _env) => ok(undefined), // N6a: notification only; DeletionPort handles pseudonymization
  });

  // ------------------------------------------------------------------ maintenance & privacy ports

  function sweepExpired(ctx: Pick<CommandContext, 'tx' | 'clock'>): Result<{ readonly expired: number; readonly droppedBuffered: number }, AppError> {
    const nowMs = ctx.clock.now();
    const nowIso = ctx.clock.iso();
    const repo = ctx.tx.repo(fxQuoteRepo);
    let expired = 0;
    for (;;) {
      const page = repo.query({ where: { expiring: { lte: nowIso } }, limit: 500 });
      if (!page.ok) return page;
      const items = page.value.items;
      if (items.length === 0) break;
      for (const rec of items) {
        const put = repo.put(rec.id, { ...rec.data, status: 'expired', revision: rec.revision + 1 }, { expectedRevision: rec.revision });
        if (!put.ok) return put;
        expired++;
      }
      if (items.length < 500) break;
    }

    let droppedBuffered = 0;
    for (let i = bufferedRevocations.length - 1; i >= 0; i--) {
      if (nowMs - bufferedRevocations[i]!.receivedAt > BUFFER_TTL_MS) {
        bufferedRevocations.splice(i, 1);
        droppedBuffered++;
      }
    }
    return ok({ expired, droppedBuffered });
  }

  const exportSection = {
    section: 'commerce.fx_quotes',
    exportRows(tx: ReadScope, _vaultId: string): FxQuote[] {
      const out: FxQuote[] = [];
      let cursor: string | undefined;
      do {
        const page = tx.repo(fxQuoteRepo).query({ limit: 500, ...(cursor ? { cursor } : {}) });
        if (!page.ok) break;
        for (const rec of page.value.items) {
          if (!options.referenceTracker || options.referenceTracker.isReferenced(rec.id)) {
            out.push(rec.data);
          }
        }
        cursor = page.value.nextCursor;
      } while (cursor);
      return out;
    },
    importRows(tx: WriteScope, targetVaultId: string, rawRows: readonly unknown[], nowMs: number): Result<{ readonly imported: number }, AppError> {
      const repo = tx.repo(fxQuoteRepo);
      let imported = 0;
      for (const item of rawRows) {
        if (!isPlainObject(item)) return err(appError('VALIDATION_FAILED'));
        const normalized = {
          ...item,
          vaultId: targetVaultId,
          purpose: item['purpose'] ?? 'general',
        };
        const parsed = fxQuoteRecordSchema.safeParse(normalized);
        if (!parsed.success) return err(appError('VALIDATION_FAILED'));
        const q = parsed.data;
        let sourceSigned = false;
        let issuerSigned = q.issuerSigned;
        if (q.sig && q.sourceKind !== 'manual') {
          const trusted = options.trustedRelayKeys?.get(q.issuerRef);
          sourceSigned = Boolean(trusted?.enabled && verifyEd25519OverBytes(q.sig, fxQuoteSigningBytes(q), trusted.publicKey));
        } else if (q.sig && q.sourceKind === 'manual') {
          issuerSigned = verifyDidSignature(q.sig, fxQuoteSigningBytes(q), q.issuerRef);
        }
        const status = effectiveStatus(q, nowMs);
        const recToStore: FxQuote = { ...q, status, sourceSigned, issuerSigned };
        const existing = repo.get(q.id);
        if (existing) {
          if (existing.data.rateNum !== recToStore.rateNum || existing.data.rateDen !== recToStore.rateDen) {
            return err(appError('CONFLICT_REVISION'));
          }
          continue;
        }
        const put = repo.put(q.id, recToStore, { expectedRevision: 0 });
        if (!put.ok) return put;
        imported++;
      }
      return ok({ imported });
    },
  };

  const deletionPort = {
    pseudonymize(tx: WriteScope, _vaultId: string, deletedDid: string, pseudonym: string): Result<{ readonly updated: number }, AppError> {
      const repo = tx.repo(fxQuoteRepo);
      let updated = 0;
      let cursor: string | undefined;
      do {
        const page = repo.query({ limit: 500, ...(cursor ? { cursor } : {}) });
        if (!page.ok) return page;
        for (const rec of page.value.items) {
          const q = rec.data;
          const matchIssuer = q.issuerRef === deletedDid;
          const matchReceived = q.receivedFrom === deletedDid;
          if (!matchIssuer && !matchReceived) continue;
          const next: FxQuote = {
            ...q,
            ...(matchIssuer ? { issuerRef: pseudonym, issuerPseudonym: pseudonym } : {}),
            ...(matchReceived ? { receivedFrom: pseudonym } : {}),
            ...(q.sig ? { signatureUnverifiableAfterPseudonymization: true } : {}),
            revision: rec.revision + 1,
          };
          const put = repo.put(rec.id, next, { expectedRevision: rec.revision });
          if (!put.ok) return put;
          updated++;
        }
        cursor = page.value.nextCursor;
      } while (cursor);
      return ok({ updated });
    },
  };

  const retentionPort = {
    retentionClass: 'RET-EVIDENCE' as const,
    purge(tx: WriteScope, _vaultId: string, nowMs: number): Result<{ readonly purgedIds: readonly string[] }, AppError> {
      const repo = tx.repo(fxQuoteRepo);
      const purgedIds: string[] = [];
      let cursor: string | undefined;
      const toRemove: StoredRecord<FxQuote>[] = [];
      do {
        const page = repo.query({ limit: 500, ...(cursor ? { cursor } : {}) });
        if (!page.ok) return page;
        for (const rec of page.value.items) {
          if (options.referenceTracker?.isLegalHold?.(rec.id)) continue;
          const ref = options.referenceTracker?.isReferenced(rec.id) ?? false;
          if (!ref) {
            if (nowMs - Date.parse(rec.data.createdAt) > UNREFERENCED_RETENTION_MS) toRemove.push(rec);
          } else {
            const last = options.referenceTracker?.lastActivityAt?.(rec.id) ?? Date.parse(rec.data.createdAt);
            if (nowMs - last > REFERENCED_RETENTION_MS) toRemove.push(rec);
          }
        }
        cursor = page.value.nextCursor;
      } while (cursor);

      for (const rec of toRemove) {
        const rm = repo.remove(rec.id, { expectedRevision: rec.revision });
        if (!rm.ok) return rm;
        purgedIds.push(rec.id);
      }
      return ok({ purgedIds });
    },
  };

  return {
    all: [
      request,
      issueManual,
      relayIssue,
      revoke,
      ingestRevocation,
      check,
      get,
      verifyEmbedded,
      quoteLabelQuery,
      onCurrencyRegistered,
      onCurrencyStatusChanged,
      onDeletionCompleted,
    ] as const,
    request,
    issueManual,
    relayIssue,
    revoke,
    ingestRevocation,
    check,
    get,
    verifyEmbedded,
    quoteLabel: quoteLabelQuery,
    onCurrencyRegistered,
    onCurrencyStatusChanged,
    onDeletionCompleted,
    sweepExpired,
    exportSection,
    deletionPort,
    retentionPort,
    quarantineStats: () => ({ quarantined: quarantinedRevocations.length, buffered: bufferedRevocations.length }),
  };
}
