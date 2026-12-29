// F01.S03.M02 Listing variants: up to 50 variants per listing with synchronous inventory upsert and material revision reporting.
import {
  appError, boundedString, canonicalJson, defineCommand, defineErrors, defineEvent, defineQuery, defineRepo,
  defineSubscriber, err, money, ok, sha256Hex, timestamp, uuidv7, z,
  type AppError, type CommandContext, type QueryContext, type ReadScope, type Result, type StoredRecord,
} from '@classrup/kernel';
import { classification } from '@classrup/privacy';
import { listingDeletedEvent, listingRepo, recordListingRevision, type ListingHistoryOptions } from '../../listings/index.ts';
import {
  findActiveInventoryItem, getItemAvailability, listActiveOrFrozenHoldsForItem, setQuantityInTx,
} from '../availability/index.ts';
import { maxMinorAmountForDecimals, readSellTermsForListing, resolveCurrencyDecimals } from '../../listing_types/sell/index.ts';
import { offerRepo } from '../../pricing/offers/index.ts';

const DAY_MS = 86_400_000;
const MAX_VARIANTS = 50;
const MAX_PRICE_CHANGES_24H = 10;
const MAX_QUANTITY = 100_000;

export const VARIANT_SCHEMA = 'classrup.bazaar.variant/v1';

export const variantErrors = defineErrors({
  BAZAAR_VARIANT_LIMIT: { status: 409, retryable: false },
  BAZAAR_VARIANT_DUPLICATE: { status: 409, retryable: false },
  BAZAAR_VARIANT_CURRENCY_MISMATCH: { status: 422, retryable: false },
  BAZAAR_VARIANT_IN_USE: { status: 409, retryable: false },
  BAZAAR_VARIANT_LISTING_HELD: { status: 409, retryable: false },
});

const cleanText = (min: number, max: number) =>
  boundedString({ min, max }).refine(v => v === v.normalize('NFC') && !/[\p{Cc}\p{Cf}]/u.test(v));

export const variantAttributeKeySchema = z.enum(['size', 'colour', 'condition', 'material', 'model', 'other']);
export const variantAttributesSchema = z.strictObject({
  size: cleanText(1, 40).optional(),
  colour: cleanText(1, 40).optional(),
  condition: cleanText(1, 40).optional(),
  material: cleanText(1, 40).optional(),
  model: cleanText(1, 40).optional(),
  other: cleanText(1, 40).optional(),
}).refine(
  (attrs) => {
    const count = Object.values(attrs).filter(v => v !== undefined).length;
    return count >= 1 && count <= 5;
  },
  { message: 'Variant must declare between 1 and 5 attributes.' },
);
export type VariantAttributes = z.output<typeof variantAttributesSchema>;

const positiveMoneySchema = money({ sign: 'positive' });
export const variantStatusSchema = z.enum(['active', 'retired', 'deleted']);

export const variantSchema = z.strictObject({
  listingId: uuidv7(),
  ownerId: z.string().min(1).max(512),
  label: cleanText(1, 60),
  attributes: variantAttributesSchema,
  price: positiveMoneySchema.optional(),
  position: z.int().min(0).max(49),
  status: variantStatusSchema,
  attributesHash: z.string().regex(/^sha256-[a-f0-9]{64}$/),
  priceChangeTimestamps: z.array(timestamp()).max(MAX_PRICE_CHANGES_24H).optional(),
  deletedAt: timestamp().optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type Variant = z.output<typeof variantSchema>;

export const variantRepo = defineRepo({
  type: 'bazaar.variant',
  schema: variantSchema,
  indexes: {
    listing: (d) => d.listingId,
    owner: (d) => d.ownerId,
    status: (d) => d.status,
    attrs: (d) => `${d.listingId}:${d.attributesHash}`,
  },
});

export const variantChangedEvent = defineEvent('bazaar.variant.changed', 1, 'P1', z.strictObject({
  listingId: uuidv7(),
  variantId: uuidv7(),
  ownerId: z.string().min(1).max(512),
  change: z.enum(['added', 'updated', 'retired', 'reactivated', 'removed']),
  priceChanged: z.boolean(),
  revision: z.int().min(1),
}));

export interface VariantOptions {
  readonly currencyDecimals?: (tx: ReadScope, code: string) => number | undefined;
  readonly history?: ListingHistoryOptions;
}

export interface VariantProjectionItem {
  readonly variantId: string;
  readonly label: string;
  readonly attributes: VariantAttributes;
  readonly price?: { readonly amount: string; readonly currency: string };
  readonly inStock: boolean;
}

function listVariantsRaw(tx: ReadScope, listingId: string): StoredRecord<Variant>[] {
  const out: StoredRecord<Variant>[] = [];
  let cursor: string | undefined;
  do {
    const page = tx.repo(variantRepo).query({ where: { listing: listingId }, limit: 100, ...(cursor ? { cursor } : {}) });
    if (!page.ok) throw new Error('invalid variant query');
    out.push(...page.value.items);
    cursor = page.value.nextCursor;
  } while (cursor);
  return out;
}

/** F01.S01.M03 ProjectionContributorPort for variants: active variants with boolean inStock only, never quantities. */
export function contributeVariantsProjection(tx: ReadScope, listingId: string, nowMs: number): VariantProjectionItem[] {
  return listVariantsRaw(tx, listingId)
    .filter(v => v.data.status === 'active')
    .sort((a, b) => a.data.position - b.data.position || a.id.localeCompare(b.id))
    .map((v) => {
      const stock = getItemAvailability(tx, listingId, v.id, nowMs);
      return {
        variantId: v.id,
        label: v.data.label,
        attributes: v.data.attributes,
        ...(v.data.price ? { price: v.data.price } : {}),
        inStock: stock.available > 0,
      };
    });
}

async function computeAttributesDigest(attributes: VariantAttributes): Promise<string> {
  const cleaned = Object.fromEntries(Object.entries(attributes).filter(([, v]) => v !== undefined));
  return `sha256-${await sha256Hex(canonicalJson(cleaned))}`;
}

function hasOpenOffersForVariant(tx: ReadScope, listingId: string, variantId: string): boolean {
  let cursor: string | undefined;
  do {
    const page = tx.repo(offerRepo).query({ where: { listing: listingId }, limit: 500, ...(cursor ? { cursor } : {}) });
    if (!page.ok) throw new Error('invalid offer query');
    if (page.value.items.some(o => o.data.status === 'made' && o.data.variantId === variantId)) return true;
    cursor = page.value.nextCursor;
  } while (cursor);
  return false;
}

function checkVariantInUse(tx: ReadScope, listingId: string, variantId: string, nowMs: number): boolean {
  const item = findActiveInventoryItem(tx, listingId, variantId);
  if (item && listActiveOrFrozenHoldsForItem(tx, item.id, nowMs).length > 0) return true;
  return hasOpenOffersForVariant(tx, listingId, variantId);
}

export function variantDefinitions(options: VariantOptions = {}) {
  function validatePrice(
    tx: ReadScope,
    listingId: string,
    listingValueCurrency: string | undefined,
    price: { readonly amount: string; readonly currency: string },
  ): Result<void, AppError> {
    const sellTerms = readSellTermsForListing(tx, listingId);
    const expectedCurrency = sellTerms?.data.askingPrice.currency ?? listingValueCurrency;
    if (expectedCurrency && price.currency !== expectedCurrency) {
      return err(variantErrors.make('BAZAAR_VARIANT_CURRENCY_MISMATCH'));
    }
    const decimals = resolveCurrencyDecimals(tx, price.currency, options.currencyDecimals);
    if (decimals === undefined || BigInt(price.amount) > maxMinorAmountForDecimals(decimals)) {
      return err(appError('VALIDATION_FAILED'));
    }
    return ok(undefined);
  }

  function ownedVariant(ctx: CommandContext | QueryContext, variantId: string): Result<StoredRecord<Variant>, AppError> {
    const row = ctx.tx.repo(variantRepo).get(variantId);
    if (!row || row.data.status === 'deleted') return err(appError('NOT_FOUND'));
    if (ctx.actor.kind === 'user' && row.data.ownerId !== ctx.actor.id) return err(appError('NOT_FOUND'));
    if (ctx.actor.kind !== 'user' && ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));
    return ok(row);
  }

  const add = defineCommand({
    name: 'bazaar.variant.add',
    module: 'F01.S03.M02',
    capability: 'bazaar.variant.add',
    idempotent: true,
    input: z.strictObject({
      listingId: uuidv7(),
      label: cleanText(1, 60),
      attributes: variantAttributesSchema,
      price: positiveMoneySchema.optional(),
      quantity: z.int().min(0).max(MAX_QUANTITY),
      position: z.int().min(0).max(49).optional(),
    }),
    async handler(ctx, input) {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const listing = ctx.tx.repo(listingRepo).get(input.listingId);
      if (!listing || listing.data.ownerId !== ctx.actor.id) return err(appError('NOT_FOUND'));
      if (!['sell', 'giveaway', 'rental'].includes(listing.data.kind) || !['draft', 'published', 'unpublished'].includes(listing.data.status)) {
        return err(appError('CONFLICT_STATE'));
      }
      if (input.price) {
        const priceOk = validatePrice(ctx.tx, listing.id, listing.data.value?.currency, input.price);
        if (!priceOk.ok) return priceOk;
      }

      const existing = listVariantsRaw(ctx.tx, listing.id).filter(v => v.data.status !== 'deleted');
      if (existing.length >= MAX_VARIANTS) return err(variantErrors.make('BAZAAR_VARIANT_LIMIT'));

      const attributesHash = await computeAttributesDigest(input.attributes);
      if (existing.some(v => v.data.attributesHash === attributesHash)) {
        return err(variantErrors.make('BAZAAR_VARIANT_DUPLICATE'));
      }

      if (existing.length === 0) {
        const listingItem = findActiveInventoryItem(ctx.tx, listing.id, undefined);
        if (listingItem && listActiveOrFrozenHoldsForItem(ctx.tx, listingItem.id, ctx.clock.now()).length > 0) {
          return err(variantErrors.make('BAZAAR_VARIANT_LISTING_HELD'));
        }
      }

      const usedPositions = new Set(existing.map(v => v.data.position));
      let position = input.position;
      if (position === undefined) {
        position = 0;
        while (usedPositions.has(position) && position < MAX_VARIANTS) position++;
      } else if (usedPositions.has(position)) {
        return err(appError('CONFLICT_STATE'));
      }
      if (position >= MAX_VARIANTS) return err(variantErrors.make('BAZAAR_VARIANT_LIMIT'));

      const variantId = ctx.ids.next();
      const nowIso = ctx.clock.iso();
      const saved = ctx.tx.repo(variantRepo).put(variantId, {
        listingId: input.listingId,
        ownerId: listing.data.ownerId,
        label: input.label,
        attributes: input.attributes,
        ...(input.price ? { price: input.price } : {}),
        position,
        status: 'active',
        attributesHash,
        priceChangeTimestamps: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      }, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      const inv = setQuantityInTx(ctx, { listingId: input.listingId, variantId, onHand: input.quantity });
      if (!inv.ok) {
        if (inv.error.code === 'CONFLICT_STATE') return err(variantErrors.make('BAZAAR_VARIANT_LISTING_HELD'));
        return inv;
      }

      ctx.emit(variantChangedEvent, {
        aggregate: { type: 'variant', id: variantId },
        revision: saved.value.revision,
        payload: {
          listingId: input.listingId,
          variantId: uuidv7().parse(variantId),
          ownerId: listing.data.ownerId,
          change: 'added',
          priceChanged: false,
          revision: saved.value.revision,
        },
      });

      return ok({ variantId, inventoryItemId: inv.value.itemId, revision: saved.value.revision });
    },
  });

  const update = defineCommand({
    name: 'bazaar.variant.update',
    module: 'F01.S03.M02',
    capability: 'bazaar.variant.update',
    idempotent: true,
    input: z.strictObject({
      variantId: uuidv7(),
      expectedRevision: z.int().min(1),
      label: cleanText(1, 60).optional(),
      attributes: variantAttributesSchema.optional(),
      price: positiveMoneySchema.optional(),
      quantity: z.int().min(0).max(MAX_QUANTITY).optional(),
      position: z.int().min(0).max(49).optional(),
    }),
    async handler(ctx, input) {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const found = ownedVariant(ctx, input.variantId);
      if (!found.ok) return found;
      const row = found.value;
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const listing = ctx.tx.repo(listingRepo).get(row.data.listingId);
      if (!listing || !['draft', 'published', 'unpublished'].includes(listing.data.status)) {
        return err(appError('CONFLICT_STATE'));
      }

      const siblings = listVariantsRaw(ctx.tx, row.data.listingId).filter(v => v.data.status !== 'deleted' && v.id !== row.id);
      const nextAttrs = input.attributes ?? row.data.attributes;
      const nextHash = input.attributes ? await computeAttributesDigest(input.attributes) : row.data.attributesHash;
      if (siblings.some(v => v.data.attributesHash === nextHash)) {
        return err(variantErrors.make('BAZAAR_VARIANT_DUPLICATE'));
      }
      const nextPos = input.position ?? row.data.position;
      if (input.position !== undefined && siblings.some(v => v.data.position === nextPos)) {
        return err(appError('CONFLICT_STATE'));
      }
      if (input.price) {
        const priceOk = validatePrice(ctx.tx, listing.id, listing.data.value?.currency, input.price);
        if (!priceOk.ok) return priceOk;
      }

      const now = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const priceChanged = input.price !== undefined && (
        row.data.price?.amount !== input.price.amount || row.data.price?.currency !== input.price.currency
      );
      const recentChanges = (row.data.priceChangeTimestamps ?? []).filter(ts => Date.parse(ts) > now - DAY_MS);
      if (priceChanged && recentChanges.length >= MAX_PRICE_CHANGES_24H) {
        const oldest = Date.parse(recentChanges[0]!);
        return err(appError('RATE_LIMITED', { retryAfterMs: Math.max(1000, oldest + DAY_MS - now) }));
      }
      const nextTimestamps = priceChanged ? [...recentChanges, nowIso] : recentChanges;

      if (input.quantity !== undefined) {
        const inv = setQuantityInTx(ctx, { listingId: row.data.listingId, variantId: row.id, onHand: input.quantity });
        if (!inv.ok) return inv;
      }

      const saved = ctx.tx.repo(variantRepo).put(row.id, {
        ...row.data,
        label: input.label ?? row.data.label,
        attributes: nextAttrs,
        attributesHash: nextHash,
        ...(input.price !== undefined ? { price: input.price } : {}),
        position: nextPos,
        priceChangeTimestamps: nextTimestamps,
        updatedAt: nowIso,
      }, { expectedRevision: input.expectedRevision });
      if (!saved.ok) return saved;

      if (priceChanged && listing.data.status === 'published') {
        const bumped = ctx.tx.repo(listingRepo).put(listing.id, listing.data, { expectedRevision: listing.revision });
        if (!bumped.ok) return bumped;
        const rev = await recordListingRevision(ctx, bumped.value, 'variant', ['variant_price'], options.history);
        if (!rev.ok) return rev;
      }

      ctx.emit(variantChangedEvent, {
        aggregate: { type: 'variant', id: row.id },
        revision: saved.value.revision,
        payload: {
          listingId: row.data.listingId,
          variantId: input.variantId,
          ownerId: row.data.ownerId,
          change: 'updated',
          priceChanged,
          revision: saved.value.revision,
        },
      });
      return ok({ variantId: row.id, revision: saved.value.revision, priceChanged });
    },
  });

  const retire = defineCommand({
    name: 'bazaar.variant.retire',
    module: 'F01.S03.M02',
    capability: 'bazaar.variant.retire',
    idempotent: true,
    input: z.strictObject({ variantId: uuidv7(), expectedRevision: z.int().min(1) }),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const found = ownedVariant(ctx, input.variantId);
      if (!found.ok) return found;
      const row = found.value;
      if (row.data.status !== 'active') return err(appError('CONFLICT_STATE'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      if (checkVariantInUse(ctx.tx, row.data.listingId, row.id, ctx.clock.now())) {
        return err(variantErrors.make('BAZAAR_VARIANT_IN_USE'));
      }
      const saved = ctx.tx.repo(variantRepo).put(row.id, { ...row.data, status: 'retired', updatedAt: ctx.clock.iso() }, { expectedRevision: input.expectedRevision });
      if (!saved.ok) return saved;
      ctx.emit(variantChangedEvent, {
        aggregate: { type: 'variant', id: row.id },
        revision: saved.value.revision,
        payload: { listingId: row.data.listingId, variantId: input.variantId, ownerId: row.data.ownerId, change: 'retired', priceChanged: false, revision: saved.value.revision },
      });
      return ok({ variantId: row.id, revision: saved.value.revision });
    },
  });

  const reactivate = defineCommand({
    name: 'bazaar.variant.reactivate',
    module: 'F01.S03.M02',
    capability: 'bazaar.variant.retire',
    idempotent: true,
    input: z.strictObject({ variantId: uuidv7(), expectedRevision: z.int().min(1) }),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const found = ownedVariant(ctx, input.variantId);
      if (!found.ok) return found;
      const row = found.value;
      if (row.data.status !== 'retired') return err(appError('CONFLICT_STATE'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const siblings = listVariantsRaw(ctx.tx, row.data.listingId).filter(v => v.data.status !== 'deleted' && v.id !== row.id);
      if (siblings.length >= MAX_VARIANTS) return err(variantErrors.make('BAZAAR_VARIANT_LIMIT'));
      if (siblings.some(v => v.data.attributesHash === row.data.attributesHash)) return err(variantErrors.make('BAZAAR_VARIANT_DUPLICATE'));
      const saved = ctx.tx.repo(variantRepo).put(row.id, { ...row.data, status: 'active', updatedAt: ctx.clock.iso() }, { expectedRevision: input.expectedRevision });
      if (!saved.ok) return saved;
      ctx.emit(variantChangedEvent, {
        aggregate: { type: 'variant', id: row.id },
        revision: saved.value.revision,
        payload: { listingId: row.data.listingId, variantId: input.variantId, ownerId: row.data.ownerId, change: 'reactivated', priceChanged: false, revision: saved.value.revision },
      });
      return ok({ variantId: row.id, revision: saved.value.revision });
    },
  });

  const remove = defineCommand({
    name: 'bazaar.variant.remove',
    module: 'F01.S03.M02',
    capability: 'bazaar.variant.retire',
    idempotent: true,
    input: z.strictObject({ variantId: uuidv7(), expectedRevision: z.int().min(1) }),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const found = ownedVariant(ctx, input.variantId);
      if (!found.ok) return found;
      const row = found.value;
      if (row.data.status !== 'retired') return err(appError('CONFLICT_STATE'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      if (checkVariantInUse(ctx.tx, row.data.listingId, row.id, ctx.clock.now())) {
        return err(variantErrors.make('BAZAAR_VARIANT_IN_USE'));
      }
      const deletedAt = ctx.clock.iso();
      const saved = ctx.tx.repo(variantRepo).put(row.id, { ...row.data, status: 'deleted', deletedAt, updatedAt: deletedAt }, { expectedRevision: input.expectedRevision });
      if (!saved.ok) return saved;
      ctx.emit(variantChangedEvent, {
        aggregate: { type: 'variant', id: row.id },
        revision: saved.value.revision,
        payload: { listingId: row.data.listingId, variantId: input.variantId, ownerId: row.data.ownerId, change: 'removed', priceChanged: false, revision: saved.value.revision },
      });
      return ok({ variantId: row.id, deletedAt });
    },
  });

  const list = defineQuery({
    name: 'bazaar.variant.list',
    module: 'F01.S03.M02',
    capability: 'bazaar.variant.read',
    input: z.strictObject({ listingId: uuidv7(), status: z.enum(['active', 'all']).default('active') }),
    handler(ctx, input) {
      const listing = ctx.tx.repo(listingRepo).get(input.listingId);
      if (!listing) return err(appError('NOT_FOUND'));
      if (ctx.actor.kind === 'user' && listing.data.ownerId !== ctx.actor.id) return err(appError('NOT_FOUND'));
      if (ctx.actor.kind !== 'user' && ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));
      const now = ctx.clock.now();
      const items = listVariantsRaw(ctx.tx, input.listingId)
        .filter(v => input.status === 'all' ? v.data.status !== 'deleted' : v.data.status === 'active')
        .sort((a, b) => a.data.position - b.data.position || a.id.localeCompare(b.id))
        .map((variant) => {
          const stock = getItemAvailability(ctx.tx, input.listingId, variant.id, now);
          return { variant, onHand: stock.onHand, reserved: stock.reserved, available: stock.available };
        });
      return ok({ items });
    },
  });

  const get = defineQuery({
    name: 'bazaar.variant.get',
    module: 'F01.S03.M02',
    capability: 'bazaar.variant.read',
    input: z.strictObject({ variantId: uuidv7() }),
    handler(ctx, input) {
      const found = ownedVariant(ctx, input.variantId);
      if (!found.ok) return found;
      const stock = getItemAvailability(ctx.tx, found.value.data.listingId, found.value.id, ctx.clock.now());
      return ok({ variant: found.value, onHand: stock.onHand, reserved: stock.reserved, available: stock.available });
    },
  });

  const onListingDeleted = defineSubscriber({
    name: 'bazaar.variant.listing_deleted',
    module: 'F01.S03.M02',
    events: [listingDeletedEvent],
    handler(ctx, event) {
      const deletedAt = ctx.clock.iso();
      for (const v of listVariantsRaw(ctx.tx, event.payload.listingId)) {
        if (v.data.status === 'deleted') continue;
        const saved = ctx.tx.repo(variantRepo).put(v.id, { ...v.data, status: 'deleted', deletedAt, updatedAt: deletedAt }, { expectedRevision: v.revision });
        if (!saved.ok) return saved;
      }
      return ok(undefined);
    },
  });

  return { add, update, retire, reactivate, remove, list, get, onListingDeleted, all: [add, update, retire, reactivate, remove, list, get, onListingDeleted] as const };
}

const VARIANT_CLASSIFICATION: classification.ClassificationMap = {
  schema: VARIANT_SCHEMA,
  fields: Object.fromEntries(classification.fieldPathsOfZod(variantSchema).map((path) => [path, { class: 'P3' as const }])),
};
try { classification.registerClassification(VARIANT_CLASSIFICATION); } catch { /* already registered */ }
