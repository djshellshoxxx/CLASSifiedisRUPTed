// F02.S04.M02 Barter currency normalization (CTR-MNY-001, ADR-0006, ADR-0016 local-first).
import {
  appError,
  defineCommand,
  defineErrors,
  defineEvent,
  defineQuery,
  defineRepo,
  err,
  ok,
  z,
  type AppError,
  type CommandContext,
  type ReadScope,
  type Result,
} from '@classrup/kernel';
import { classification } from '@classrup/privacy';
import {
  convert as convertMoneyExact,
  money as makeCommerceMoney,
  ratesErrors,
  registryErrors,
  resolveCurrency,
  type Rational,
} from '@classrup/commerce';
import {
  CURRENCY_CODE_RE,
  MAX_CROSS_CURRENCY_WINDOW_MS,
  MINUTE_MS,
  computeContentCid,
  formatIsoMs,
  isBoundedPositiveMinor,
  mutinyCidSchema,
  mutinyDidSchema,
  mutinyIdSchema,
  mutinyTimestampSchema,
  positiveMoneySchema,
  requireUserActor,
  tryParseIsoMs,
  type MutinyMoney,
} from '../../shared.ts';
import { itemValuationRepo } from '../valuation/index.ts';

export const NORMALIZATION_MODULE = 'F02.S04.M02' as const;
export const NORMALIZATION_RECORD_SCHEMA = 'classrup.mutiny.normalization_record/v1' as const;
export const PINNED_RATE_LABEL = 'pinned rate agreed by all parties' as const;

const MIN_QUOTE_REMAINING_MS = 30 * MINUTE_MS;
const MAX_CURRENCIES = 5;
const MAX_QUOTES = 8;
const MAX_ITEMS = 16;

const FALLBACK_CURRENCY_DECIMALS: Readonly<Record<string, number>> = Object.freeze({
  EUR: 2,
  USD: 2,
  GBP: 2,
  CHF: 2,
  CAD: 2,
  AUD: 2,
  NZD: 2,
  SEK: 2,
  NOK: 2,
  DKK: 2,
  PLN: 2,
  CZK: 2,
  JPY: 0,
  KRW: 0,
  BTC: 8,
  ETH: 18,
  USDC: 6,
  USDT: 6,
});

export const normalizationErrors = defineErrors({
  MUTINY_NORMALIZATION_LIMIT: { status: 422, retryable: false },
  MUTINY_QUOTE_UNAVAILABLE: { status: 409, retryable: true },
  MUTINY_QUOTE_TOO_SHORT: { status: 422, retryable: false },
  MUTINY_QUOTE_SOURCE_UNLABELLED: { status: 422, retryable: false },
  MUTINY_NORMALIZATION_MISMATCH: { status: 409, retryable: false },
});

const POSITIVE_INT_STR_RE = /^[1-9][0-9]{0,39}$/;

export const rationalRateSchema = z.strictObject({
  num: z.string().regex(POSITIVE_INT_STR_RE),
  den: z.string().regex(POSITIVE_INT_STR_RE),
});

export const pinnedQuoteEntrySchema = z.strictObject({
  quoteId: mutinyIdSchema,
  base: z.string().regex(CURRENCY_CODE_RE),
  quote: z.string().regex(CURRENCY_CODE_RE),
  rate: rationalRateSchema,
  asOf: mutinyTimestampSchema,
  expiresAt: mutinyTimestampSchema,
  purpose: z.literal('barter_normalization'),
  source: z.string().min(1).max(256),
  sourceSigned: z.boolean(),
});
export type PinnedQuoteEntry = z.output<typeof pinnedQuoteEntrySchema>;

export const toleranceRefSchema = z.strictObject({
  quoteId: mutinyIdSchema,
  rate: rationalRateSchema,
  source: z.string().min(1).max(256),
});
export type ToleranceRef = z.output<typeof toleranceRefSchema>;

export const normalizedItemEntrySchema = z.strictObject({
  inventoryItemId: mutinyIdSchema,
  valuationId: mutinyIdSchema,
  declared: positiveMoneySchema,
  quoteId: mutinyIdSchema.optional(),
  converted: positiveMoneySchema,
  rounding: z.literal('HALF_EVEN'),
});
export type NormalizedItemEntry = z.output<typeof normalizedItemEntrySchema>;

export const quoteCheckResultSchema = z.strictObject({
  quoteId: mutinyIdSchema,
  sourceSigned: z.boolean(),
  issuerSigned: z.boolean(),
  verificationLabel: z.string().min(1).max(128),
  label: z.string().min(1).max(256),
  expired: z.boolean(),
  reDerivedDeviationBps: z.int().min(0).optional(),
});
export type QuoteCheckResult = z.output<typeof quoteCheckResultSchema>;

export const normalizationStatusSchema = z.enum(['current', 'superseded', 'expired', 'frozen', 'closed']);
export type NormalizationStatus = z.output<typeof normalizationStatusSchema>;

export const normalizationRecordSchema = z.strictObject({
  id: mutinyIdSchema,
  tenantId: mutinyIdSchema,
  subjectType: z.enum(['trade_proposal', 'cycle', 'suggestion']),
  subjectId: mutinyIdSchema,
  origin: z.enum(['local', 'peer_verified']),
  settlementCurrency: z.string().regex(CURRENCY_CODE_RE),
  items: z.array(normalizedItemEntrySchema).min(2).max(MAX_ITEMS),
  quotes: z.array(pinnedQuoteEntrySchema).max(MAX_QUOTES),
  earliestQuoteExpiry: mutinyTimestampSchema.optional(),
  toleranceRef: toleranceRefSchema.optional(),
  quoteChecks: z.array(quoteCheckResultSchema).max(MAX_QUOTES),
  normalizationHash: mutinyCidSchema,
  status: normalizationStatusSchema,
  mismatch: z.boolean(),
  revision: z.int().min(1),
  createdAt: mutinyTimestampSchema,
  updatedAt: mutinyTimestampSchema,
});
export type NormalizationRecord = z.output<typeof normalizationRecordSchema>;

export const normalizationRepo = defineRepo({
  type: 'mutiny.normalization_record',
  schema: normalizationRecordSchema,
  indexes: {
    subject: (d) => d.subjectId,
    subjectCurrent: (d) => (d.status === 'current' ? `${d.subjectType}\u0000${d.subjectId}` : null),
  },
});

export const NORMALIZATION_CLASSIFICATION_MAP: classification.ClassificationMap = Object.freeze({
  schema: NORMALIZATION_RECORD_SCHEMA,
  fields: Object.fromEntries(
    classification.fieldPathsOfZod(normalizationRecordSchema).map((path) => [path, { class: 'P2' as const }]),
  ),
});
try {
  classification.registerClassification(NORMALIZATION_CLASSIFICATION_MAP);
} catch {
  // Idempotent across repeated module loads.
}

export const valuesNormalizedEvent = defineEvent(
  'mutiny.values.normalized',
  1,
  'P2',
  z.strictObject({
    normalizationId: mutinyIdSchema,
    subjectType: z.enum(['trade_proposal', 'cycle', 'suggestion']),
    subjectId: mutinyIdSchema,
    settlementCurrency: z.string().regex(CURRENCY_CODE_RE),
    normalizationHash: mutinyCidSchema,
    quoteIds: z.array(mutinyIdSchema).max(MAX_QUOTES),
    earliestQuoteExpiry: mutinyTimestampSchema.optional(),
    origin: z.enum(['local', 'peer_verified']),
  }),
);

export const normalizationExpiredEvent = defineEvent(
  'mutiny.normalization.expired',
  1,
  'P2',
  z.strictObject({
    normalizationId: mutinyIdSchema,
    subjectType: z.enum(['trade_proposal', 'cycle', 'suggestion']),
    subjectId: mutinyIdSchema,
    earliestQuoteExpiry: mutinyTimestampSchema,
  }),
);

/** Computes deterministic ID-3 CID over `{ settlementCurrency, items, quotes }`. */
export function computeNormalizationHash(input: {
  readonly settlementCurrency: string;
  readonly items: readonly NormalizedItemEntry[];
  readonly quotes: readonly PinnedQuoteEntry[];
}): string {
  return computeContentCid({
    settlementCurrency: input.settlementCurrency,
    items: input.items,
    quotes: input.quotes,
  });
}

/**
 * Pure MNY-4 conversion using `@classrup/commerce` bigint arithmetic with a single HALF_EVEN rounding.
 * Never uses floating point.
 */
export function convertDeclaredAmountExact(
  declared: MutinyMoney,
  targetCurrency: string,
  rate: Rational | undefined,
  baseDecimals: number,
  quoteDecimals: number,
): Result<MutinyMoney, AppError> {
  if (!isBoundedPositiveMinor(declared.amount)) {
    return err(appError('VALIDATION_FAILED'));
  }
  if (declared.currency === targetCurrency) {
    return ok({ amount: declared.amount, currency: targetCurrency });
  }
  if (!rate) {
    return err(normalizationErrors.make('MUTINY_QUOTE_UNAVAILABLE'));
  }
  const src = makeCommerceMoney(declared.amount, declared.currency);
  if (!src.ok) return err(appError('VALIDATION_FAILED'));
  const converted = convertMoneyExact(
    src.value,
    { base: declared.currency, quote: targetCurrency, rate },
    baseDecimals,
    quoteDecimals,
    'HALF_EVEN',
  );
  if (!converted.ok) return err(appError('VALIDATION_FAILED'));
  const outAmount = converted.value.amount.toString();
  if (!isBoundedPositiveMinor(outAmount)) {
    return err(appError('VALIDATION_FAILED'));
  }
  return ok({ amount: outAmount, currency: targetCurrency });
}

/** Resolves currency decimals from F09 currency registry when seeded, falling back to ISO/crypto table. */
export function lookupCurrencyDecimals(
  tx: ReadScope,
  code: string,
  customResolver?: (code: string) => number | undefined,
): Result<number, AppError> {
  if (customResolver) {
    const dec = customResolver(code);
    return dec !== undefined
      ? ok(dec)
      : err(registryErrors.make('COMMERCE_CURRENCY_UNKNOWN', { params: { code } }));
  }
  const reg = resolveCurrency(tx, code, false);
  if (reg.ok) return ok(reg.value.decimals);
  // If currency registry seed isn't present in this standalone vault tx, fall back to known table.
  if (reg.error.code === 'DEPENDENCY_UNAVAILABLE') {
    const fallback = FALLBACK_CURRENCY_DECIMALS[code];
    if (fallback !== undefined) return ok(fallback);
  }
  return err(registryErrors.make('COMMERCE_CURRENCY_UNKNOWN', { params: { code } }));
}

export interface NormalizationQuotePort {
  requestQuote(input: {
    readonly base: string;
    readonly quote: string;
    readonly purpose: 'barter_normalization';
    readonly validForMs: number;
  }): Promise<Result<PinnedQuoteEntry & { readonly issuerSigned?: boolean; readonly verificationLabel?: string; readonly label?: string }, AppError>>
    | Result<PinnedQuoteEntry & { readonly issuerSigned?: boolean; readonly verificationLabel?: string; readonly label?: string }, AppError>;
}

export interface NormalizationVerifyEmbeddedPort {
  verifyEmbedded(input: {
    readonly quote: PinnedQuoteEntry;
    readonly embeddingSignerId: string;
    readonly embeddingReceivedAt: string;
    readonly embeddingSignedAt: string;
    readonly reDerive: boolean;
  }): Promise<Result<QuoteCheckResult, AppError>> | Result<QuoteCheckResult, AppError>;
}

export interface RevisionNormalizationPayload {
  readonly subjectType: 'trade_proposal' | 'cycle';
  readonly subjectId: string;
  readonly authorId: string;
  readonly createdAtClaim: string;
  readonly settlementCurrency: string;
  readonly items: readonly NormalizedItemEntry[];
  readonly quotes: readonly PinnedQuoteEntry[];
  readonly normalizationHash: string;
  readonly toleranceRef?: ToleranceRef;
}

export interface NormalizationOptions {
  readonly defaultSettlementCurrency?: string;
  readonly resolveCurrencyDecimals?: (code: string) => number | undefined;
  readonly quotePort?: NormalizationQuotePort;
  readonly verifyEmbeddedPort?: NormalizationVerifyEmbeddedPort;
  readonly getRevisionNormalization?: (ctx: CommandContext, revisionId: string) => RevisionNormalizationPayload | undefined;
}

export function normalizationDefinitions(options: NormalizationOptions = {}) {
  const defaultCurrency = options.defaultSettlementCurrency ?? 'EUR';

  const compute = defineCommand({
    name: 'mutiny.normalization.compute',
    module: NORMALIZATION_MODULE,
    capability: 'mutiny.normalization.compute',
    idempotent: true,
    input: z.strictObject({
      subjectType: z.enum(['trade_proposal', 'cycle', 'suggestion']),
      subjectId: mutinyIdSchema,
      items: z
        .array(
          z.strictObject({
            inventoryItemId: mutinyIdSchema,
            valuationId: mutinyIdSchema,
            actorId: mutinyDidSchema.optional(),
            receiverId: mutinyDidSchema.optional(),
            declared: positiveMoneySchema.optional(),
          }),
        )
        .min(2)
        .max(MAX_ITEMS),
      settlementCurrency: z.string().regex(CURRENCY_CODE_RE).optional(),
      consentDeadline: mutinyTimestampSchema,
    }),
    async handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const nowMs = ctx.clock.now();
      const nowIso = formatIsoMs(nowMs);
      const settlementCurrency = input.settlementCurrency ?? defaultCurrency;

      // V01: settlement currency must be registered.
      const settleDecRes = lookupCurrencyDecimals(ctx.tx, settlementCurrency, options.resolveCurrencyDecimals);
      if (!settleDecRes.ok) return settleDecRes;
      const settleDecimals = settleDecRes.value;

      const consentDeadlineMs = tryParseIsoMs(input.consentDeadline);
      if (consentDeadlineMs === null || consentDeadlineMs <= nowMs) {
        return err(appError('VALIDATION_FAILED', { params: { field: 'consentDeadline' } }));
      }

      // Resolve declared Money per item from valuationRepo or inline declared fallback.
      const valRepo = ctx.tx.repo(itemValuationRepo);
      const resolvedItems: {
        readonly inventoryItemId: string;
        readonly valuationId: string;
        readonly declared: MutinyMoney;
        readonly actorId?: string;
        readonly receiverId?: string;
      }[] = [];

      const distinctCurrencies = new Set<string>([settlementCurrency]);
      for (const item of input.items) {
        const storedVal = valRepo.get(item.valuationId)?.data;
        const declared = storedVal?.declared ?? item.declared;
        if (!declared || !isBoundedPositiveMinor(declared.amount)) {
          return err(appError('VALIDATION_FAILED', { params: { valuationId: item.valuationId } }));
        }
        const decCheck = lookupCurrencyDecimals(ctx.tx, declared.currency, options.resolveCurrencyDecimals);
        if (!decCheck.ok) return decCheck;
        distinctCurrencies.add(declared.currency);
        resolvedItems.push({
          inventoryItemId: item.inventoryItemId,
          valuationId: item.valuationId,
          declared,
          ...(item.actorId !== undefined ? { actorId: item.actorId } : {}),
          ...(item.receiverId !== undefined ? { receiverId: item.receiverId } : {}),
        });
      }

      // V02: at most 5 distinct currencies.
      if (distinctCurrencies.size > MAX_CURRENCIES) {
        return err(normalizationErrors.make('MUTINY_NORMALIZATION_LIMIT'));
      }

      const requiredBaseCurrencies = [...distinctCurrencies].filter((c) => c !== settlementCurrency).sort();
      const isCrossCurrency = requiredBaseCurrencies.length > 0;

      // V04: cross-currency consent deadline ≤ now + 24 h.
      if (isCrossCurrency && consentDeadlineMs - nowMs > MAX_CROSS_CURRENCY_WINDOW_MS) {
        return err(normalizationErrors.make('MUTINY_QUOTE_TOO_SHORT'));
      }

      // Request toleranceRef EUR -> settlementCurrency when settlementCurrency !== 'EUR'.
      let toleranceRef: ToleranceRef | undefined;
      if (settlementCurrency !== 'EUR' && options.quotePort) {
        const tolRes = await options.quotePort.requestQuote({
          base: 'EUR',
          quote: settlementCurrency,
          purpose: 'barter_normalization',
          validForMs: MAX_CROSS_CURRENCY_WINDOW_MS,
        });
        if (tolRes.ok) {
          toleranceRef = {
            quoteId: tolRes.value.quoteId,
            rate: tolRes.value.rate,
            source: tolRes.value.source,
          };
        }
      }

      // Single-currency fast path: no NormalizationRecord required.
      if (!isCrossCurrency) {
        const totals = computeActorTotals(
          resolvedItems.map((it) => ({
            actorId: it.actorId,
            receiverId: it.receiverId,
            amountMinor: BigInt(it.declared.amount),
          })),
        );
        return ok({
          settlementCurrency,
          effectiveConsentDeadline: input.consentDeadline,
          ...(toleranceRef !== undefined ? { toleranceRef } : {}),
          rateLabel: PINNED_RATE_LABEL,
          totals,
        });
      }

      // Cross-currency path: request pinned quotes with purpose barter_normalization and validForMs ≤ 24 h.
      if (!options.quotePort) {
        return err(normalizationErrors.make('MUTINY_QUOTE_UNAVAILABLE'));
      }
      if (requiredBaseCurrencies.length > MAX_QUOTES) {
        return err(normalizationErrors.make('MUTINY_NORMALIZATION_LIMIT'));
      }

      const requestedValidMs = Math.min(consentDeadlineMs - nowMs + MIN_QUOTE_REMAINING_MS, MAX_CROSS_CURRENCY_WINDOW_MS);
      const quoteByBase = new Map<string, PinnedQuoteEntry>();
      const quotes: PinnedQuoteEntry[] = [];
      const quoteChecks: QuoteCheckResult[] = [];
      let earliestExpiryMs: number | null = null;

      for (const base of requiredBaseCurrencies) {
        const qRes = await options.quotePort.requestQuote({
          base,
          quote: settlementCurrency,
          purpose: 'barter_normalization',
          validForMs: requestedValidMs,
        });
        if (!qRes.ok) {
          return err(normalizationErrors.make('MUTINY_QUOTE_UNAVAILABLE', { params: { base, quote: settlementCurrency } }));
        }
        const q = qRes.value;
        if (!q.source || q.source.trim().length === 0) {
          return err(normalizationErrors.make('MUTINY_QUOTE_SOURCE_UNLABELLED'));
        }
        const expMs = tryParseIsoMs(q.expiresAt);
        const asOfMs = tryParseIsoMs(q.asOf);
        if (expMs === null || asOfMs === null || expMs - nowMs < MIN_QUOTE_REMAINING_MS || expMs - nowMs > MAX_CROSS_CURRENCY_WINDOW_MS + MINUTE_MS) {
          return err(normalizationErrors.make('MUTINY_QUOTE_UNAVAILABLE', { params: { base, quote: settlementCurrency } }));
        }
        const pinned: PinnedQuoteEntry = {
          quoteId: q.quoteId,
          base: q.base,
          quote: q.quote,
          rate: q.rate,
          asOf: q.asOf,
          expiresAt: q.expiresAt,
          purpose: 'barter_normalization',
          source: q.source,
          sourceSigned: q.sourceSigned,
        };
        quoteByBase.set(base, pinned);
        quotes.push(pinned);
        quoteChecks.push({
          quoteId: q.quoteId,
          sourceSigned: q.sourceSigned,
          issuerSigned: q.issuerSigned ?? !q.sourceSigned,
          verificationLabel: q.verificationLabel ?? (q.sourceSigned ? 'relay_signed' : 'issuer_asserted'),
          label: q.label ?? q.source,
          expired: expMs <= nowMs,
        });
        earliestExpiryMs = earliestExpiryMs === null ? expMs : Math.min(earliestExpiryMs, expMs);
      }

      // V04: consentDeadline must be ≤ earliestQuoteExpiry.
      if (earliestExpiryMs !== null && consentDeadlineMs > earliestExpiryMs) {
        return err(normalizationErrors.make('MUTINY_QUOTE_TOO_SHORT'));
      }

      const normalizedItems: NormalizedItemEntry[] = [];
      const actorFlows: { readonly actorId?: string; readonly receiverId?: string; readonly amountMinor: bigint }[] = [];

      for (const item of resolvedItems) {
        const baseDecRes = lookupCurrencyDecimals(ctx.tx, item.declared.currency, options.resolveCurrencyDecimals);
        if (!baseDecRes.ok) return baseDecRes;
        const quote = item.declared.currency === settlementCurrency ? undefined : quoteByBase.get(item.declared.currency);
        const convRes = convertDeclaredAmountExact(
          item.declared,
          settlementCurrency,
          quote?.rate,
          baseDecRes.value,
          settleDecimals,
        );
        if (!convRes.ok) return convRes;
        normalizedItems.push({
          inventoryItemId: item.inventoryItemId,
          valuationId: item.valuationId,
          declared: item.declared,
          ...(quote ? { quoteId: quote.quoteId } : {}),
          converted: convRes.value,
          rounding: 'HALF_EVEN',
        });
        actorFlows.push({
          actorId: item.actorId,
          receiverId: item.receiverId,
          amountMinor: BigInt(convRes.value.amount),
        });
      }

      const normalizationHash = computeNormalizationHash({
        settlementCurrency,
        items: normalizedItems,
        quotes,
      });

      const repo = ctx.tx.repo(normalizationRepo);
      const currentRes = repo.query({
        where: { subjectCurrent: `${input.subjectType}\u0000${input.subjectId}` },
        limit: 5,
      });
      if (!currentRes.ok) return currentRes;
      const existingCurrent = currentRes.value.items[0];
      if (existingCurrent && existingCurrent.data.normalizationHash === normalizationHash) {
        return ok({
          normalizationId: existingCurrent.id,
          normalizationHash,
          settlementCurrency,
          earliestQuoteExpiry: existingCurrent.data.earliestQuoteExpiry,
          effectiveConsentDeadline: input.consentDeadline,
          ...(toleranceRef !== undefined ? { toleranceRef } : {}),
          rateLabel: PINNED_RATE_LABEL,
          totals: computeActorTotals(actorFlows),
        });
      }

      if (existingCurrent) {
        const supSave = repo.put(
          existingCurrent.id,
          { ...existingCurrent.data, status: 'superseded', revision: existingCurrent.revision + 1, updatedAt: nowIso },
          { expectedRevision: existingCurrent.revision },
        );
        if (!supSave.ok) return supSave;
      }

      const earliestQuoteExpiry = earliestExpiryMs !== null ? formatIsoMs(earliestExpiryMs) : undefined;
      const normalizationId = ctx.ids.next();
      const record: NormalizationRecord = {
        id: normalizationId,
        tenantId: ctx.tenantId,
        subjectType: input.subjectType,
        subjectId: input.subjectId,
        origin: 'local',
        settlementCurrency,
        items: normalizedItems,
        quotes,
        ...(earliestQuoteExpiry !== undefined ? { earliestQuoteExpiry } : {}),
        ...(toleranceRef !== undefined ? { toleranceRef } : {}),
        quoteChecks,
        normalizationHash,
        status: 'current',
        mismatch: false,
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const saved = repo.put(normalizationId, record, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      ctx.emit(valuesNormalizedEvent, {
        aggregate: { type: 'normalization_record', id: normalizationId },
        revision: saved.value.revision,
        payload: {
          normalizationId,
          subjectType: input.subjectType,
          subjectId: input.subjectId,
          settlementCurrency,
          normalizationHash,
          quoteIds: quotes.map((q) => q.quoteId),
          ...(earliestQuoteExpiry !== undefined ? { earliestQuoteExpiry } : {}),
          origin: 'local',
        },
      });

      return ok({
        normalizationId,
        normalizationHash,
        settlementCurrency,
        ...(earliestQuoteExpiry !== undefined ? { earliestQuoteExpiry } : {}),
        effectiveConsentDeadline: input.consentDeadline,
        ...(toleranceRef !== undefined ? { toleranceRef } : {}),
        rateLabel: PINNED_RATE_LABEL,
        totals: computeActorTotals(actorFlows),
      });
    },
  });

  const verify = defineCommand({
    name: 'mutiny.normalization.verify',
    module: NORMALIZATION_MODULE,
    capability: 'mutiny.normalization.verify',
    idempotent: true,
    input: z.strictObject({
      revisionId: mutinyIdSchema,
      payload: z
        .strictObject({
          subjectType: z.enum(['trade_proposal', 'cycle']),
          subjectId: mutinyIdSchema,
          authorId: mutinyDidSchema,
          createdAtClaim: mutinyTimestampSchema,
          settlementCurrency: z.string().regex(CURRENCY_CODE_RE),
          items: z.array(normalizedItemEntrySchema).min(2).max(MAX_ITEMS),
          quotes: z.array(pinnedQuoteEntrySchema).max(MAX_QUOTES),
          normalizationHash: mutinyCidSchema,
          toleranceRef: toleranceRefSchema.optional(),
        })
        .optional(),
    }),
    async handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const nowMs = ctx.clock.now();
      const nowIso = formatIsoMs(nowMs);

      const revPayload = input.payload ?? options.getRevisionNormalization?.(ctx, input.revisionId);
      if (!revPayload) return err(appError('NOT_FOUND'));

      const settleDecRes = lookupCurrencyDecimals(ctx.tx, revPayload.settlementCurrency, options.resolveCurrencyDecimals);
      if (!settleDecRes.ok) return settleDecRes;

      const quoteById = new Map<string, PinnedQuoteEntry>();
      const quoteChecks: QuoteCheckResult[] = [];
      let earliestExpiryMs: number | null = null;

      for (const q of revPayload.quotes) {
        if (!q.source || q.source.trim().length === 0) {
          return err(normalizationErrors.make('MUTINY_QUOTE_SOURCE_UNLABELLED'));
        }
        quoteById.set(q.quoteId, q);
        const expMs = tryParseIsoMs(q.expiresAt);
        if (expMs !== null) {
          earliestExpiryMs = earliestExpiryMs === null ? expMs : Math.min(earliestExpiryMs, expMs);
        }

        if (options.verifyEmbeddedPort) {
          const checkRes = await options.verifyEmbeddedPort.verifyEmbedded({
            quote: q,
            embeddingSignerId: revPayload.authorId,
            embeddingReceivedAt: nowIso,
            embeddingSignedAt: revPayload.createdAtClaim,
            reDerive: true,
          });
          if (!checkRes.ok) {
            return err(ratesErrors.make('COMMERCE_RATE_SIGNATURE_INVALID'));
          }
          // V07: presented sourceSigned=true must be confirmed by verify_embedded.
          if (q.sourceSigned && !checkRes.value.sourceSigned) {
            return err(normalizationErrors.make('MUTINY_QUOTE_SOURCE_UNLABELLED'));
          }
          quoteChecks.push(checkRes.value);
        } else {
          quoteChecks.push({
            quoteId: q.quoteId,
            sourceSigned: q.sourceSigned,
            issuerSigned: !q.sourceSigned,
            verificationLabel: q.sourceSigned ? 'relay_signed' : 'issuer_asserted',
            label: q.source,
            expired: expMs === null || expMs <= nowMs,
          });
        }
      }

      const differences: { readonly inventoryItemId: string; readonly expectedMinor: string; readonly presentedMinor: string }[] = [];
      for (const item of revPayload.items) {
        const baseDecRes = lookupCurrencyDecimals(ctx.tx, item.declared.currency, options.resolveCurrencyDecimals);
        if (!baseDecRes.ok) return baseDecRes;
        const quote = item.quoteId ? quoteById.get(item.quoteId) : undefined;
        const expectedRes = convertDeclaredAmountExact(
          item.declared,
          revPayload.settlementCurrency,
          quote?.rate,
          baseDecRes.value,
          settleDecRes.value,
        );
        if (!expectedRes.ok) return expectedRes;
        if (expectedRes.value.amount !== item.converted.amount || expectedRes.value.currency !== item.converted.currency) {
          differences.push({
            inventoryItemId: item.inventoryItemId,
            expectedMinor: expectedRes.value.amount,
            presentedMinor: item.converted.amount,
          });
        }
      }

      const recomputedHash = computeNormalizationHash({
        settlementCurrency: revPayload.settlementCurrency,
        items: revPayload.items,
        quotes: revPayload.quotes,
      });
      const hashMatches = recomputedHash === revPayload.normalizationHash;
      const matches = differences.length === 0 && hashMatches;

      const earliestQuoteExpiry = earliestExpiryMs !== null ? formatIsoMs(earliestExpiryMs) : undefined;
      const expiredNow = earliestExpiryMs !== null && earliestExpiryMs <= nowMs;
      const normalizationId = ctx.ids.next();
      const record: NormalizationRecord = {
        id: normalizationId,
        tenantId: ctx.tenantId,
        subjectType: revPayload.subjectType,
        subjectId: revPayload.subjectId,
        origin: 'peer_verified',
        settlementCurrency: revPayload.settlementCurrency,
        items: [...revPayload.items],
        quotes: [...revPayload.quotes],
        ...(earliestQuoteExpiry !== undefined ? { earliestQuoteExpiry } : {}),
        ...(revPayload.toleranceRef !== undefined ? { toleranceRef: revPayload.toleranceRef } : {}),
        quoteChecks,
        normalizationHash: recomputedHash,
        status: expiredNow ? 'expired' : 'current',
        mismatch: !matches,
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const saved = ctx.tx.repo(normalizationRepo).put(normalizationId, record, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      if (!matches) {
        return err(normalizationErrors.make('MUTINY_NORMALIZATION_MISMATCH', { params: { normalizationId } }));
      }

      ctx.emit(valuesNormalizedEvent, {
        aggregate: { type: 'normalization_record', id: normalizationId },
        revision: saved.value.revision,
        payload: {
          normalizationId,
          subjectType: revPayload.subjectType,
          subjectId: revPayload.subjectId,
          settlementCurrency: revPayload.settlementCurrency,
          normalizationHash: recomputedHash,
          quoteIds: revPayload.quotes.map((q) => q.quoteId),
          ...(earliestQuoteExpiry !== undefined ? { earliestQuoteExpiry } : {}),
          origin: 'peer_verified',
        },
      });

      return ok({ normalizationId, matches: true, differences, quoteChecks });
    },
  });

  const get = defineQuery({
    name: 'mutiny.normalization.get',
    module: NORMALIZATION_MODULE,
    capability: 'mutiny.normalization.read',
    input: z.strictObject({ normalizationId: mutinyIdSchema }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const found = ctx.tx.repo(normalizationRepo).get(input.normalizationId);
      if (!found) return err(appError('NOT_FOUND'));
      const expMs = found.data.earliestQuoteExpiry ? tryParseIsoMs(found.data.earliestQuoteExpiry) : null;
      const expiresInMs = expMs !== null ? Math.max(0, expMs - ctx.clock.now()) : undefined;
      return ok({
        record: found.data,
        ...(expiresInMs !== undefined ? { expiresInMs } : {}),
      });
    },
  });

  const currentForSubject = defineQuery({
    name: 'mutiny.normalization.current_for_subject',
    module: NORMALIZATION_MODULE,
    capability: 'mutiny.normalization.read',
    input: z.strictObject({
      subjectType: z.enum(['trade_proposal', 'cycle', 'suggestion']),
      subjectId: mutinyIdSchema,
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const res = ctx.tx.repo(normalizationRepo).query({
        where: { subjectCurrent: `${input.subjectType}\u0000${input.subjectId}` },
        limit: 5,
      });
      if (!res.ok) return res;
      const current = res.value.items[0]?.data;
      if (!current) return ok({});
      const expMs = current.earliestQuoteExpiry ? tryParseIsoMs(current.earliestQuoteExpiry) : null;
      const expiresInMs = expMs !== null ? Math.max(0, expMs - ctx.clock.now()) : undefined;
      return ok({
        record: current,
        ...(expiresInMs !== undefined ? { expiresInMs } : {}),
      });
    },
  });

  return {
    compute,
    verify,
    get,
    currentForSubject,
    all: [compute, verify, get, currentForSubject] as const,
  };
}

function computeActorTotals(
  flows: readonly { readonly actorId?: string; readonly receiverId?: string; readonly amountMinor: bigint }[],
): { readonly actorId: string; readonly givesMinor: string; readonly receivesMinor: string }[] {
  const gives = new Map<string, bigint>();
  const receives = new Map<string, bigint>();
  const actors = new Set<string>();
  for (const f of flows) {
    if (f.actorId) {
      actors.add(f.actorId);
      gives.set(f.actorId, (gives.get(f.actorId) ?? 0n) + f.amountMinor);
    }
    if (f.receiverId) {
      actors.add(f.receiverId);
      receives.set(f.receiverId, (receives.get(f.receiverId) ?? 0n) + f.amountMinor);
    }
  }
  return [...actors].sort().map((actorId) => ({
    actorId,
    givesMinor: (gives.get(actorId) ?? 0n).toString(),
    receivesMinor: (receives.get(actorId) ?? 0n).toString(),
  }));
}
