// F01.S02.M01 Sell listing type: commercial terms for sell listings (no checkout, no custody).
import {
  appError, boundedString, defineCommand, defineErrors, defineEvent, defineQuery, defineRepo, defineSubscriber,
  err, money, ok, timestamp, uuidv7, z,
  type AppError, type CommandContext, type QueryContext, type ReadScope, type Result, type StoredRecord,
} from '@classrup/kernel';
import { currencyRepo, paymentMethodSchema, type PaymentMethod } from '@classrup/commerce';
import { classification } from '@classrup/privacy';
import { listingDeletedEvent, listingRepo, recordListingRevision, type ListingHistoryOptions } from '../../listings/index.ts';

const DAY_MS = 86_400_000;
const MAX_PRICE_CHANGES_24H = 10;
const CURRENCY_CODE_RE = /^[A-Z][A-Z0-9]{2,9}$/;
const DEFAULT_DECIMALS: Readonly<Record<string, number>> = { JPY: 0, KRW: 0, VND: 0, BTC: 8, ETH: 18, USDC: 6, USDT: 6 };

const IBAN_RE = /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/;
const CARD_RE = /\b(?:\d[ -]?){13,19}\b/;
const BTC_RE = /\b(?:bc1[ac-hj-np-z02-9]{25,62}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})\b/;
const ETH_RE = /\b0x[a-fA-F0-9]{40}\b/;

export const SELL_TERMS_SCHEMA = 'classrup.bazaar.sell_terms/v1';

export const sellTermsErrors = defineErrors({
  BAZAAR_SELL_CURRENCY_UNKNOWN: { status: 422, retryable: false },
  BAZAAR_SELL_CRYPTO_ASSET_REQUIRED: { status: 422, retryable: false },
  BAZAAR_SELL_MIN_OFFER_INVALID: { status: 422, retryable: false },
  BAZAAR_SELL_PAYMENT_DETAILS_PUBLIC: { status: 422, retryable: false },
});

const currencyCodeSchema = z.string().regex(CURRENCY_CODE_RE);
const positiveMoneySchema = money({ sign: 'positive' });
const deliveryNoteSchema = boundedString({ max: 280 }).refine(v => !/[\p{Cc}\p{Cf}]/u.test(v));

export const sellTermsSchema = z.strictObject({
  listingId: uuidv7(),
  ownerId: z.string().min(1).max(512),
  askingPrice: positiveMoneySchema,
  acceptedCurrencies: z.array(currencyCodeSchema).min(1).max(5),
  paymentMethods: z.array(paymentMethodSchema).min(1).max(3),
  cryptoAssets: z.array(currencyCodeSchema).min(1).max(5).optional(),
  negotiable: z.boolean(),
  barterAcceptable: z.boolean(),
  minOffer: positiveMoneySchema.optional(),
  pickup: z.boolean(),
  delivery: z.boolean(),
  deliveryNote: deliveryNoteSchema.optional(),
  priceChangeCount24h: z.int().min(0).max(MAX_PRICE_CHANGES_24H),
  priceChangeTimestamps: z.array(timestamp()).max(MAX_PRICE_CHANGES_24H),
  deletedAt: timestamp().optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type SellTermsRecord = z.output<typeof sellTermsSchema>;

export const sellTermsRepo = defineRepo({
  type: 'bazaar.sell_terms',
  schema: sellTermsSchema,
  indexes: {
    listing: (d) => d.listingId,
    owner: (d) => d.ownerId,
  },
});

export const sellTermsSetEvent = defineEvent('bazaar.sell_terms.set', 1, 'P0', z.strictObject({
  listingId: uuidv7(),
  ownerId: z.string().min(1).max(512),
  revision: z.int().min(1),
  askingPrice: positiveMoneySchema,
  acceptedCurrencies: z.array(currencyCodeSchema).min(1).max(5),
  paymentMethods: z.array(paymentMethodSchema).min(1).max(3),
  negotiable: z.boolean(),
  barterAcceptable: z.boolean(),
  priceChanged: z.boolean(),
}));

export interface SellTermsOptions {
  /** Resolve registered currency decimals; return undefined when the currency is unknown or disabled. */
  readonly currencyDecimals?: (tx: ReadScope, code: string) => number | undefined;
  readonly history?: ListingHistoryOptions;
}

export function containsPublicPaymentDetails(text: string): boolean {
  return IBAN_RE.test(text) || CARD_RE.test(text) || BTC_RE.test(text) || ETH_RE.test(text);
}

/** Per-currency maximum amount: 10^(10 + decimals) minor units (F09.S03.M03 / F01.S02.M01). */
export function maxMinorAmountForDecimals(decimals: number): bigint {
  return 10n ** BigInt(10 + decimals);
}

export function resolveCurrencyDecimals(tx: ReadScope, code: string, custom?: (tx: ReadScope, code: string) => number | undefined): number | undefined {
  if (!CURRENCY_CODE_RE.test(code)) return undefined;
  if (custom) return custom(tx, code);
  const page = tx.repo(currencyRepo).query({ where: { code }, limit: 1 });
  if (page.ok && page.value.items.length > 0) {
    const found = page.value.items[0]!;
    return found.data.status === 'active' ? found.data.decimals : undefined;
  }
  const any = tx.repo(currencyRepo).query({ limit: 1 });
  if (any.ok && any.value.items.length > 0) return undefined;
  return DEFAULT_DECIMALS[code] ?? 2;
}

export function readSellTermsForListing(tx: ReadScope, listingId: string): StoredRecord<SellTermsRecord> | undefined {
  const page = tx.repo(sellTermsRepo).query({ where: { listing: listingId }, limit: 1 });
  if (!page.ok) return undefined;
  const row = page.value.items[0];
  return row && !row.data.deletedAt ? row : undefined;
}

function ownedListing(ctx: CommandContext | QueryContext, listingId: string) {
  const row = ctx.tx.repo(listingRepo).get(listingId);
  if (!row) return err(appError('NOT_FOUND'));
  if (ctx.actor.kind === 'user' && row.data.ownerId !== ctx.actor.id) return err(appError('NOT_FOUND'));
  if (ctx.actor.kind !== 'user' && ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));
  return ok(row);
}

export function sellTermsDefinitions(options: SellTermsOptions = {}) {
  const define = defineCommand({
    name: 'bazaar.sell_terms.define',
    module: 'F01.S02.M01',
    capability: 'bazaar.sell_terms.define',
    idempotent: true,
    input: z.strictObject({
      listingId: uuidv7(),
      expectedRevision: z.int().min(1).optional(),
      askingPrice: positiveMoneySchema,
      acceptedCurrencies: z.array(currencyCodeSchema).min(1).max(5),
      paymentMethods: z.array(paymentMethodSchema).min(1).max(3),
      cryptoAssets: z.array(currencyCodeSchema).min(1).max(5).optional(),
      negotiable: z.boolean().default(true),
      barterAcceptable: z.boolean().default(false),
      minOffer: positiveMoneySchema.optional(),
      pickup: z.boolean().default(true),
      delivery: z.boolean().default(false),
      deliveryNote: deliveryNoteSchema.optional(),
    }),
    async handler(ctx, input): Promise<Result<{
      readonly sellTermsId: string;
      readonly revision: number;
      readonly priceChanged: boolean;
      readonly unsentChanges: boolean;
    }, AppError>> {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const foundListing = ownedListing(ctx, input.listingId);
      if (!foundListing.ok) return foundListing;
      const listing = foundListing.value;
      if (listing.data.kind !== 'sell' || !['draft', 'published', 'unpublished'].includes(listing.data.status)) {
        return err(appError('CONFLICT_STATE'));
      }
      if (!input.pickup && !input.delivery) return err(appError('VALIDATION_FAILED'));
      if (new Set(input.acceptedCurrencies).size !== input.acceptedCurrencies.length) return err(appError('VALIDATION_FAILED'));
      if (new Set(input.paymentMethods).size !== input.paymentMethods.length) return err(appError('VALIDATION_FAILED'));
      if (!input.acceptedCurrencies.includes(input.askingPrice.currency)) return err(appError('VALIDATION_FAILED'));

      const askingDecimals = resolveCurrencyDecimals(ctx.tx, input.askingPrice.currency, options.currencyDecimals);
      if (askingDecimals === undefined) return err(sellTermsErrors.make('BAZAAR_SELL_CURRENCY_UNKNOWN'));
      if (BigInt(input.askingPrice.amount) > maxMinorAmountForDecimals(askingDecimals)) return err(appError('VALIDATION_FAILED'));
      for (const code of input.acceptedCurrencies) {
        if (resolveCurrencyDecimals(ctx.tx, code, options.currencyDecimals) === undefined) {
          return err(sellTermsErrors.make('BAZAAR_SELL_CURRENCY_UNKNOWN'));
        }
      }

      const hasCrypto = input.paymentMethods.includes('crypto');
      if (hasCrypto !== (input.cryptoAssets !== undefined && input.cryptoAssets.length > 0)) {
        return err(sellTermsErrors.make('BAZAAR_SELL_CRYPTO_ASSET_REQUIRED'));
      }
      if (input.cryptoAssets) {
        if (new Set(input.cryptoAssets).size !== input.cryptoAssets.length) return err(appError('VALIDATION_FAILED'));
        for (const asset of input.cryptoAssets) {
          if (resolveCurrencyDecimals(ctx.tx, asset, options.currencyDecimals) === undefined) {
            return err(sellTermsErrors.make('BAZAAR_SELL_CRYPTO_ASSET_REQUIRED'));
          }
        }
      }

      if (input.minOffer) {
        if (input.minOffer.currency !== input.askingPrice.currency || BigInt(input.minOffer.amount) > BigInt(input.askingPrice.amount)) {
          return err(sellTermsErrors.make('BAZAAR_SELL_MIN_OFFER_INVALID'));
        }
      }
      if (input.deliveryNote && containsPublicPaymentDetails(input.deliveryNote)) {
        return err(sellTermsErrors.make('BAZAAR_SELL_PAYMENT_DETAILS_PUBLIC'));
      }

      const existing = readSellTermsForListing(ctx.tx, listing.id);
      if (existing) {
        if (input.expectedRevision === undefined || existing.revision !== input.expectedRevision) {
          return err(appError('CONFLICT_REVISION', { params: { currentRevision: existing.revision } }));
        }
      } else if (input.expectedRevision !== undefined) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: 0 } }));
      }

      const now = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const priceChanged = !!existing && (
        existing.data.askingPrice.amount !== input.askingPrice.amount
        || existing.data.askingPrice.currency !== input.askingPrice.currency
      );
      const recentChanges = (existing?.data.priceChangeTimestamps ?? []).filter(ts => Date.parse(ts) > now - DAY_MS);
      if (priceChanged && listing.data.status === 'published' && recentChanges.length >= MAX_PRICE_CHANGES_24H) {
        const oldest = Date.parse(recentChanges[0]!);
        return err(appError('RATE_LIMITED', { retryAfterMs: Math.max(1000, oldest + DAY_MS - now) }));
      }
      const nextTimestamps = priceChanged && listing.data.status === 'published' ? [...recentChanges, nowIso] : recentChanges;

      const sellTermsId = existing ? existing.id : ctx.ids.next();
      const recordData: SellTermsRecord = {
        listingId: input.listingId,
        ownerId: listing.data.ownerId,
        askingPrice: input.askingPrice,
        acceptedCurrencies: [...input.acceptedCurrencies],
        paymentMethods: [...input.paymentMethods] as PaymentMethod[],
        ...(input.cryptoAssets ? { cryptoAssets: [...input.cryptoAssets] } : {}),
        negotiable: input.negotiable,
        barterAcceptable: input.barterAcceptable,
        ...(input.minOffer ? { minOffer: input.minOffer } : {}),
        pickup: input.pickup,
        delivery: input.delivery,
        ...(input.deliveryNote !== undefined ? { deliveryNote: input.deliveryNote } : {}),
        priceChangeCount24h: nextTimestamps.length,
        priceChangeTimestamps: nextTimestamps,
        createdAt: existing?.data.createdAt ?? nowIso,
        updatedAt: nowIso,
      };
      const saved = ctx.tx.repo(sellTermsRepo).put(sellTermsId, recordData, { expectedRevision: existing?.revision ?? 0 });
      if (!saved.ok) return saved;

      const unsentChanges = listing.data.status === 'published';
      if (priceChanged && listing.data.status === 'published') {
        const bumped = ctx.tx.repo(listingRepo).put(listing.id, { ...listing.data, value: input.askingPrice }, { expectedRevision: listing.revision });
        if (!bumped.ok) return bumped;
        const rev = await recordListingRevision(ctx, bumped.value, 'sell_terms', ['price'], options.history);
        if (!rev.ok) return rev;
      }

      if (listing.data.status === 'published' || listing.data.status === 'unpublished') {
        ctx.emit(sellTermsSetEvent, {
          aggregate: { type: 'sell_terms', id: saved.value.id },
          revision: saved.value.revision,
          payload: {
            listingId: input.listingId,
            ownerId: listing.data.ownerId,
            revision: saved.value.revision,
            askingPrice: saved.value.data.askingPrice,
            acceptedCurrencies: saved.value.data.acceptedCurrencies,
            paymentMethods: saved.value.data.paymentMethods,
            negotiable: saved.value.data.negotiable,
            barterAcceptable: saved.value.data.barterAcceptable,
            priceChanged,
          },
        });
      }

      return ok({
        sellTermsId: saved.value.id,
        revision: saved.value.revision,
        priceChanged,
        unsentChanges,
      });
    },
  });

  const get = defineQuery({
    name: 'bazaar.sell_terms.get',
    module: 'F01.S02.M01',
    capability: 'bazaar.sell_terms.read',
    input: z.strictObject({ listingId: uuidv7() }),
    handler(ctx, input) {
      const foundListing = ownedListing(ctx, input.listingId);
      if (!foundListing.ok) return foundListing;
      const terms = readSellTermsForListing(ctx.tx, input.listingId);
      if (!terms) return err(appError('NOT_FOUND'));
      return ok({ terms });
    },
  });

  const accepts = defineQuery({
    name: 'bazaar.sell_terms.accepts',
    module: 'F01.S02.M01',
    capability: 'bazaar.sell_terms.read',
    input: z.strictObject({ listingId: uuidv7(), currency: currencyCodeSchema }),
    handler(ctx, input) {
      const foundListing = ownedListing(ctx, input.listingId);
      if (!foundListing.ok) return foundListing;
      const terms = readSellTermsForListing(ctx.tx, input.listingId);
      if (!terms) return err(appError('NOT_FOUND'));
      return ok({
        accepted: terms.data.acceptedCurrencies.includes(input.currency),
        negotiable: terms.data.negotiable,
      });
    },
  });

  const onListingDeleted = defineSubscriber({
    name: 'bazaar.sell_terms.listing_deleted',
    module: 'F01.S02.M01',
    events: [listingDeletedEvent],
    handler(ctx, event) {
      const existing = readSellTermsForListing(ctx.tx, event.payload.listingId);
      if (!existing) return ok(undefined);
      const saved = ctx.tx.repo(sellTermsRepo).put(
        existing.id,
        { ...existing.data, deletedAt: ctx.clock.iso(), updatedAt: ctx.clock.iso() },
        { expectedRevision: existing.revision },
      );
      return saved.ok ? ok(undefined) : saved;
    },
  });

  return { define, get, accepts, onListingDeleted, all: [define, get, accepts, onListingDeleted] as const };
}

const SELL_TERMS_CLASSIFICATION: classification.ClassificationMap = {
  schema: SELL_TERMS_SCHEMA,
  fields: Object.fromEntries(classification.fieldPathsOfZod(sellTermsSchema).map((path) => [path, { class: 'P3' as const }])),
};
try { classification.registerClassification(SELL_TERMS_CLASSIFICATION); } catch { /* already registered */ }
