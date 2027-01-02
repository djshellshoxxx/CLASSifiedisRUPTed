// F01.S02.M02 Wanted listing type: structured buyer wants with private-by-default max budget.
import {
  appError, boundedString, codePointLength, defineCommand, defineErrors, defineEvent, defineQuery, defineRepo,
  defineSubscriber, err, money, ok, timestamp, uuidv7, z,
  type AppError, type CommandContext, type QueryContext, type ReadScope, type Result, type StoredRecord,
} from '@classrup/kernel';
import { classification } from '@classrup/privacy';
import { listingDeletedEvent, listingRepo, recordListingRevision, type ListingHistoryOptions } from '../../listings/index.ts';
import { containsPublicPaymentDetails, maxMinorAmountForDecimals, resolveCurrencyDecimals } from '../sell/index.ts';

const DAY_MS = 86_400_000;
const MAX_OPEN_WANTS = 100;
const CONTACT_RE = /(?:\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b|\b\+?\d[\d\s().-]{7,18}\d\b)/i;

export const WANT_SPEC_SCHEMA = 'classrup.bazaar.want_spec/v1';

export const wantErrors = defineErrors({
  BAZAAR_WANT_CATEGORY_INVALID: { status: 422, retryable: false },
  BAZAAR_WANT_CURRENCY_UNKNOWN: { status: 422, retryable: false },
  BAZAAR_WANT_LIMIT: { status: 409, retryable: false },
});

export const wantConditionSchema = z.enum(['new', 'like_new', 'good', 'fair', 'poor', 'for_parts']);
export const wantDistanceBucketSchema = z.enum(['lt_5km', '5_10km', '10_25km', '25_50km', 'gt_50km']);
export const wantStatusSchema = z.enum(['draft', 'open', 'paused', 'fulfilled', 'withdrawn']);
export const wantPauseReasonSchema = z.enum(['listing_unpublished', 'listing_expired', 'needed_by_passed']);
export const wantWithdrawReasonSchema = z.enum(['owner', 'listing_closed', 'listing_archived', 'listing_deleted']);

const positiveMoneySchema = money({ sign: 'positive' });
const isoDateSchema = z.iso.date();
const barterNoteSchema = boundedString({ max: 280 }).refine(v => !/[\p{Cc}\p{Cf}]/u.test(v));

export const wantSpecSchema = z.strictObject({
  listingId: uuidv7(),
  ownerId: z.string().min(1).max(512),
  categoryId: uuidv7(),
  keywords: z.array(boundedString({ min: 2, max: 40 })).min(1).max(10),
  minCondition: wantConditionSchema,
  quantityWanted: z.int().min(1).max(100),
  maxBudget: positiveMoneySchema.optional(),
  budgetVisible: z.boolean(),
  barterAcceptable: z.boolean(),
  barterNote: barterNoteSchema.optional(),
  maxDistanceBucket: wantDistanceBucketSchema.optional(),
  neededBy: isoDateSchema.optional(),
  status: wantStatusSchema,
  pauseReason: wantPauseReasonSchema.optional(),
  withdrawReason: wantWithdrawReasonSchema.optional(),
  deletedAt: timestamp().optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type WantSpec = z.output<typeof wantSpecSchema>;

export const wantSpecRepo = defineRepo({
  type: 'bazaar.want_spec',
  schema: wantSpecSchema,
  indexes: {
    listing: (d) => d.listingId,
    owner: (d) => d.ownerId,
    status: (d) => d.status,
    category: (d) => d.categoryId,
  },
});

export const wantDeclaredEvent = defineEvent('bazaar.want.declared', 1, 'P1', z.strictObject({
  wantId: uuidv7(),
  listingId: uuidv7(),
  ownerId: z.string().min(1).max(512),
  categoryId: uuidv7(),
  barterAcceptable: z.boolean(),
  revision: z.int().min(1),
}));

export const wantWithdrawnEvent = defineEvent('bazaar.want.withdrawn', 1, 'P1', z.strictObject({
  wantId: uuidv7(),
  listingId: uuidv7(),
  ownerId: z.string().min(1).max(512),
  reason: wantWithdrawReasonSchema,
}));

export const wantFulfilledEvent = defineEvent('bazaar.want.fulfilled', 1, 'P1', z.strictObject({
  wantId: uuidv7(),
  listingId: uuidv7(),
  ownerId: z.string().min(1).max(512),
}));

const listingPublishedView = defineEvent('bazaar.listing.published', 1, 'P0', z.object({ listingId: z.string().max(512) }));
const listingUnpublishedView = defineEvent('bazaar.listing.unpublished', 1, 'P0', z.object({ listingId: z.string().max(512) }));
const listingExpiredView = defineEvent('bazaar.listing.expired', 1, 'P0', z.object({ listingId: z.string().max(512) }));
const listingClosedView = defineEvent('bazaar.listing.closed', 1, 'P0', z.object({ listingId: z.string().max(512), closeReason: z.string().max(64) }));
const listingArchivedView = defineEvent('bazaar.listing.archived', 1, 'P1', z.object({ listingId: z.string().max(512) }));

export interface WantOptions {
  readonly categoryAllowed?: (categoryId: string) => boolean;
  readonly currencyDecimals?: (tx: ReadScope, code: string) => number | undefined;
  readonly history?: ListingHistoryOptions;
}

export function readWantSpecForListing(tx: ReadScope, listingId: string): StoredRecord<WantSpec> | undefined {
  const page = tx.repo(wantSpecRepo).query({ where: { listing: listingId }, limit: 1 });
  if (!page.ok) return undefined;
  const row = page.value.items[0];
  return row && !row.data.deletedAt ? row : undefined;
}

function normalizeKeywords(raw: readonly string[]): Result<string[], AppError> {
  if (raw.length < 1 || raw.length > 10) return err(appError('VALIDATION_FAILED'));
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const clean = item.normalize('NFKC').trim().toLowerCase();
    const len = codePointLength(clean);
    if (len < 2 || len > 40 || /[\p{Cc}\p{Cf}]/u.test(clean) || seen.has(clean)) {
      return err(appError('VALIDATION_FAILED'));
    }
    seen.add(clean);
    normalized.push(clean);
  }
  return ok(normalized);
}

function neededByPastGrace(neededBy: string | undefined, nowMs: number): boolean {
  if (!neededBy) return false;
  const endOfDay = Date.parse(`${neededBy}T23:59:59.999Z`);
  return nowMs > endOfDay + 7 * DAY_MS;
}

function allWants(tx: ReadScope, where: Record<string, string>): StoredRecord<WantSpec>[] {
  const out: StoredRecord<WantSpec>[] = [];
  let cursor: string | undefined;
  do {
    const page = tx.repo(wantSpecRepo).query({ where, limit: 500, ...(cursor ? { cursor } : {}) });
    if (!page.ok) throw new Error('invalid want query');
    out.push(...page.value.items);
    cursor = page.value.nextCursor;
  } while (cursor);
  return out;
}

export function wantDefinitions(options: WantOptions = {}) {
  const categoryAllowed = options.categoryAllowed ?? (() => true);

  function ownedWant(ctx: CommandContext | QueryContext, wantId: string): Result<StoredRecord<WantSpec>, AppError> {
    const row = ctx.tx.repo(wantSpecRepo).get(wantId);
    if (!row || row.data.deletedAt) return err(appError('NOT_FOUND'));
    if (ctx.actor.kind === 'user' && row.data.ownerId !== ctx.actor.id) return err(appError('NOT_FOUND'));
    if (ctx.actor.kind !== 'user' && ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));
    return ok(row);
  }

  const define = defineCommand({
    name: 'bazaar.want.define',
    module: 'F01.S02.M02',
    capability: 'bazaar.want.define',
    idempotent: true,
    input: z.strictObject({
      listingId: uuidv7(),
      expectedRevision: z.int().min(1).optional(),
      categoryId: uuidv7(),
      keywords: z.array(z.string().max(120)).min(1).max(10),
      minCondition: wantConditionSchema,
      quantityWanted: z.int().min(1).max(100).default(1),
      maxBudget: positiveMoneySchema.optional(),
      budgetVisible: z.boolean().default(false),
      barterAcceptable: z.boolean().default(false),
      barterNote: barterNoteSchema.optional(),
      maxDistanceBucket: wantDistanceBucketSchema.optional(),
      neededBy: isoDateSchema.optional(),
    }),
    async handler(ctx, input) {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const listing = ctx.tx.repo(listingRepo).get(input.listingId);
      if (!listing || listing.data.ownerId !== ctx.actor.id) return err(appError('NOT_FOUND'));
      if (listing.data.kind !== 'wanted' || !['draft', 'published', 'unpublished'].includes(listing.data.status)) {
        return err(appError('CONFLICT_STATE'));
      }
      if (!categoryAllowed(input.categoryId)) return err(wantErrors.make('BAZAAR_WANT_CATEGORY_INVALID'));
      const keywords = normalizeKeywords(input.keywords);
      if (!keywords.ok) return keywords;

      if (input.maxBudget) {
        const decimals = resolveCurrencyDecimals(ctx.tx, input.maxBudget.currency, options.currencyDecimals);
        if (decimals === undefined || BigInt(input.maxBudget.amount) > maxMinorAmountForDecimals(decimals)) {
          return err(wantErrors.make('BAZAAR_WANT_CURRENCY_UNKNOWN'));
        }
      }
      if (input.barterNote && (containsPublicPaymentDetails(input.barterNote) || CONTACT_RE.test(input.barterNote))) {
        return err(appError('VALIDATION_FAILED'));
      }

      const now = ctx.clock.now();
      if (input.neededBy) {
        const todayStart = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
        const targetMs = Date.parse(`${input.neededBy}T00:00:00.000Z`);
        if (Number.isNaN(targetMs) || targetMs < todayStart || targetMs > todayStart + 365 * DAY_MS) {
          return err(appError('VALIDATION_FAILED'));
        }
      }

      const existing = readWantSpecForListing(ctx.tx, listing.id);
      if (existing) {
        if (existing.data.status === 'fulfilled' || existing.data.status === 'withdrawn') {
          return err(appError('CONFLICT_STATE'));
        }
        if (input.expectedRevision === undefined || existing.revision !== input.expectedRevision) {
          return err(appError('CONFLICT_REVISION', { params: { currentRevision: existing.revision } }));
        }
      } else if (input.expectedRevision !== undefined) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: 0 } }));
      }

      const willBeOpen = listing.data.status === 'published' && !neededByPastGrace(input.neededBy, now);
      if (willBeOpen && existing?.data.status !== 'open') {
        const openCount = allWants(ctx.tx, { owner: ctx.actor.id, status: 'open' }).filter(r => !r.data.deletedAt).length;
        if (openCount >= MAX_OPEN_WANTS) return err(wantErrors.make('BAZAAR_WANT_LIMIT'));
      }

      const nextStatus: WantSpec['status'] = willBeOpen
        ? 'open'
        : listing.data.status === 'draft'
          ? 'draft'
          : 'paused';
      const pauseReason: WantSpec['pauseReason'] | undefined = nextStatus === 'paused'
        ? (listing.data.status === 'published' ? 'needed_by_passed' : 'listing_unpublished')
        : undefined;

      const nowIso = ctx.clock.iso();
      const wantId = existing ? existing.id : ctx.ids.next();
      const recordData: WantSpec = {
        listingId: input.listingId,
        ownerId: listing.data.ownerId,
        categoryId: input.categoryId,
        keywords: keywords.value,
        minCondition: input.minCondition,
        quantityWanted: input.quantityWanted,
        ...(input.maxBudget ? { maxBudget: input.maxBudget } : {}),
        budgetVisible: input.budgetVisible,
        barterAcceptable: input.barterAcceptable,
        ...(input.barterNote !== undefined ? { barterNote: input.barterNote } : {}),
        ...(input.maxDistanceBucket !== undefined ? { maxDistanceBucket: input.maxDistanceBucket } : {}),
        ...(input.neededBy !== undefined ? { neededBy: input.neededBy } : {}),
        status: nextStatus,
        ...(pauseReason ? { pauseReason } : {}),
        createdAt: existing?.data.createdAt ?? nowIso,
        updatedAt: nowIso,
      };
      const saved = ctx.tx.repo(wantSpecRepo).put(wantId, recordData, { expectedRevision: existing?.revision ?? 0 });
      if (!saved.ok) return saved;

      let listingRevision: number | undefined;
      const wasPublished = listing.data.status === 'published' || listing.data.publishedAt !== undefined || listing.data.publicationCid !== undefined;
      if (wasPublished && existing) {
        const changedFields: Array<'categoryId' | 'keywords' | 'minCondition' | 'price' | 'budgetVisible'> = [];
        if (existing.data.categoryId !== recordData.categoryId) changedFields.push('categoryId');
        if (JSON.stringify(existing.data.keywords) !== JSON.stringify(recordData.keywords)) changedFields.push('keywords');
        if (existing.data.minCondition !== recordData.minCondition) changedFields.push('minCondition');
        if (existing.data.budgetVisible !== recordData.budgetVisible) changedFields.push('budgetVisible');
        if (recordData.budgetVisible && JSON.stringify(existing.data.maxBudget) !== JSON.stringify(recordData.maxBudget)) changedFields.push('price');
        if (changedFields.length > 0) {
          const bumped = ctx.tx.repo(listingRepo).put(listing.id, listing.data, { expectedRevision: listing.revision });
          if (!bumped.ok) return bumped;
          const rev = await recordListingRevision(ctx, bumped.value, 'wanted_spec', changedFields, options.history);
          if (!rev.ok) return rev;
          listingRevision = bumped.value.revision;
        }
      }

      if (nextStatus === 'open' && existing?.data.status !== 'open') {
        ctx.emit(wantDeclaredEvent, {
          aggregate: { type: 'want_spec', id: saved.value.id },
          revision: saved.value.revision,
          payload: {
            wantId: uuidv7().parse(saved.value.id),
            listingId: input.listingId,
            ownerId: listing.data.ownerId,
            categoryId: input.categoryId,
            barterAcceptable: input.barterAcceptable,
            revision: saved.value.revision,
          },
        });
      }

      return ok({
        wantId: saved.value.id,
        revision: saved.value.revision,
        status: saved.value.data.status,
        ...(listingRevision !== undefined ? { listingRevision } : {}),
        unsentChanges: listing.data.status === 'published' && listingRevision !== undefined,
      });
    },
  });

  const markFulfilled = defineCommand({
    name: 'bazaar.want.mark_fulfilled',
    module: 'F01.S02.M02',
    capability: 'bazaar.want.close',
    idempotent: true,
    input: z.strictObject({ wantId: uuidv7(), expectedRevision: z.int().min(1) }),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const found = ownedWant(ctx, input.wantId);
      if (!found.ok) return found;
      const row = found.value;
      if (row.data.status !== 'open' && row.data.status !== 'paused') return err(appError('CONFLICT_STATE'));
      if (row.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      const { pauseReason: _pause, ...rest } = row.data;
      const saved = ctx.tx.repo(wantSpecRepo).put(
        row.id,
        { ...rest, status: 'fulfilled', updatedAt: ctx.clock.iso() },
        { expectedRevision: input.expectedRevision },
      );
      if (!saved.ok) return saved;
      ctx.emit(wantFulfilledEvent, {
        aggregate: { type: 'want_spec', id: row.id },
        revision: saved.value.revision,
        payload: { wantId: input.wantId, listingId: row.data.listingId, ownerId: row.data.ownerId },
      });
      return ok({ wantId: row.id, revision: saved.value.revision, status: 'fulfilled' as const });
    },
  });

  const withdraw = defineCommand({
    name: 'bazaar.want.withdraw',
    module: 'F01.S02.M02',
    capability: 'bazaar.want.close',
    idempotent: true,
    input: z.strictObject({ wantId: uuidv7(), expectedRevision: z.int().min(1) }),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const found = ownedWant(ctx, input.wantId);
      if (!found.ok) return found;
      const row = found.value;
      if (row.data.status === 'fulfilled' || row.data.status === 'withdrawn') return err(appError('CONFLICT_STATE'));
      if (row.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      const wasDeclared = row.data.status !== 'draft';
      const { pauseReason: _pause, ...rest } = row.data;
      const saved = ctx.tx.repo(wantSpecRepo).put(
        row.id,
        { ...rest, status: 'withdrawn', withdrawReason: 'owner', updatedAt: ctx.clock.iso() },
        { expectedRevision: input.expectedRevision },
      );
      if (!saved.ok) return saved;
      if (wasDeclared) {
        ctx.emit(wantWithdrawnEvent, {
          aggregate: { type: 'want_spec', id: row.id },
          revision: saved.value.revision,
          payload: { wantId: input.wantId, listingId: row.data.listingId, ownerId: row.data.ownerId, reason: 'owner' },
        });
      }
      return ok({ wantId: row.id, revision: saved.value.revision, status: 'withdrawn' as const });
    },
  });

  const get = defineQuery({
    name: 'bazaar.want.get',
    module: 'F01.S02.M02',
    capability: 'bazaar.want.read',
    input: z.strictObject({ wantId: uuidv7().optional(), listingId: uuidv7().optional() })
      .refine(d => (d.wantId === undefined) !== (d.listingId === undefined), { path: ['wantId'], message: 'Provide wantId or listingId.' }),
    handler(ctx, input) {
      if (input.wantId) {
        const found = ownedWant(ctx, input.wantId);
        return found.ok ? ok({ want: found.value }) : found;
      }
      const row = readWantSpecForListing(ctx.tx, input.listingId!);
      if (!row) return err(appError('NOT_FOUND'));
      if (ctx.actor.kind === 'user' && row.data.ownerId !== ctx.actor.id) return err(appError('NOT_FOUND'));
      if (ctx.actor.kind !== 'user' && ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));
      return ok({ want: row });
    },
  });

  const listOpen = defineQuery({
    name: 'bazaar.want.list_open',
    module: 'F01.S02.M02',
    capability: 'bazaar.want.read',
    input: z.strictObject({
      categoryId: uuidv7().optional(),
      barterAcceptable: z.boolean().optional(),
      cursor: z.string().regex(/^\d{1,9}$/).optional(),
      limit: z.int().min(1).max(200).default(50),
    }),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user' && ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));
      const where: Record<string, string> = { status: 'open' };
      if (ctx.actor.kind === 'user') where['owner'] = ctx.actor.id;
      if (input.categoryId) where['category'] = input.categoryId;
      const rows = allWants(ctx.tx, where)
        .filter(r => !r.data.deletedAt && (input.barterAcceptable === undefined || r.data.barterAcceptable === input.barterAcceptable))
        .sort((a, b) => Date.parse(b.data.updatedAt) - Date.parse(a.data.updatedAt) || b.id.localeCompare(a.id));
      const from = Number(input.cursor ?? 0);
      const items = rows.slice(from, from + input.limit).map(r => ({
        wantId: r.id,
        listingId: r.data.listingId,
        categoryId: r.data.categoryId,
        keywords: r.data.keywords,
        minCondition: r.data.minCondition,
        quantityWanted: r.data.quantityWanted,
        ...(r.data.maxBudget ? { maxBudget: r.data.maxBudget } : {}),
        budgetVisible: r.data.budgetVisible,
        barterAcceptable: r.data.barterAcceptable,
        ...(r.data.maxDistanceBucket ? { maxDistanceBucket: r.data.maxDistanceBucket } : {}),
        ...(r.data.neededBy ? { neededBy: r.data.neededBy } : {}),
      }));
      return ok({ items, ...(from + input.limit < rows.length ? { nextCursor: String(from + input.limit) } : {}) });
    },
  });

  const onListingPublished = defineSubscriber({
    name: 'bazaar.want.listing_published',
    module: 'F01.S02.M02',
    events: [listingPublishedView],
    handler(ctx, event) {
      const row = readWantSpecForListing(ctx.tx, event.payload.listingId);
      if (!row || (row.data.status !== 'draft' && row.data.status !== 'paused')) return ok(undefined);
      if (neededByPastGrace(row.data.neededBy, ctx.clock.now())) return ok(undefined);
      const { pauseReason: _p, ...rest } = row.data;
      const saved = ctx.tx.repo(wantSpecRepo).put(row.id, { ...rest, status: 'open', updatedAt: ctx.clock.iso() }, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      ctx.emit(wantDeclaredEvent, {
        aggregate: { type: 'want_spec', id: row.id },
        revision: saved.value.revision,
        payload: {
          wantId: uuidv7().parse(row.id),
          listingId: row.data.listingId,
          ownerId: row.data.ownerId,
          categoryId: row.data.categoryId,
          barterAcceptable: row.data.barterAcceptable,
          revision: saved.value.revision,
        },
      });
      return ok(undefined);
    },
  });

  const onListingUnpublished = defineSubscriber({
    name: 'bazaar.want.listing_unpublished',
    module: 'F01.S02.M02',
    events: [listingUnpublishedView],
    handler(ctx, event) {
      const row = readWantSpecForListing(ctx.tx, event.payload.listingId);
      if (!row || row.data.status !== 'open') return ok(undefined);
      const saved = ctx.tx.repo(wantSpecRepo).put(row.id, { ...row.data, status: 'paused', pauseReason: 'listing_unpublished', updatedAt: ctx.clock.iso() }, { expectedRevision: row.revision });
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onListingExpired = defineSubscriber({
    name: 'bazaar.want.listing_expired',
    module: 'F01.S02.M02',
    events: [listingExpiredView],
    handler(ctx, event) {
      const row = readWantSpecForListing(ctx.tx, event.payload.listingId);
      if (!row || row.data.status !== 'open') return ok(undefined);
      const saved = ctx.tx.repo(wantSpecRepo).put(row.id, { ...row.data, status: 'paused', pauseReason: 'listing_expired', updatedAt: ctx.clock.iso() }, { expectedRevision: row.revision });
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onListingClosed = defineSubscriber({
    name: 'bazaar.want.listing_closed',
    module: 'F01.S02.M02',
    events: [listingClosedView],
    handler(ctx, event) {
      const row = readWantSpecForListing(ctx.tx, event.payload.listingId);
      if (!row || row.data.status === 'fulfilled' || row.data.status === 'withdrawn') return ok(undefined);
      const { pauseReason: _p, ...rest } = row.data;
      if (event.payload.closeReason === 'fulfilled' && (row.data.status === 'open' || row.data.status === 'paused')) {
        const saved = ctx.tx.repo(wantSpecRepo).put(row.id, { ...rest, status: 'fulfilled', updatedAt: ctx.clock.iso() }, { expectedRevision: row.revision });
        if (!saved.ok) return saved;
        ctx.emit(wantFulfilledEvent, { aggregate: { type: 'want_spec', id: row.id }, revision: saved.value.revision, payload: { wantId: uuidv7().parse(row.id), listingId: row.data.listingId, ownerId: row.data.ownerId } });
        return ok(undefined);
      }
      const wasDeclared = row.data.status !== 'draft';
      const saved = ctx.tx.repo(wantSpecRepo).put(row.id, { ...rest, status: 'withdrawn', withdrawReason: 'listing_closed', updatedAt: ctx.clock.iso() }, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      if (wasDeclared) ctx.emit(wantWithdrawnEvent, { aggregate: { type: 'want_spec', id: row.id }, revision: saved.value.revision, payload: { wantId: uuidv7().parse(row.id), listingId: row.data.listingId, ownerId: row.data.ownerId, reason: 'listing_closed' } });
      return ok(undefined);
    },
  });

  const onListingArchived = defineSubscriber({
    name: 'bazaar.want.listing_archived',
    module: 'F01.S02.M02',
    events: [listingArchivedView],
    handler(ctx, event) {
      const row = readWantSpecForListing(ctx.tx, event.payload.listingId);
      if (!row || row.data.status === 'fulfilled' || row.data.status === 'withdrawn') return ok(undefined);
      const wasDeclared = row.data.status !== 'draft';
      const { pauseReason: _p, ...rest } = row.data;
      const saved = ctx.tx.repo(wantSpecRepo).put(row.id, { ...rest, status: 'withdrawn', withdrawReason: 'listing_archived', updatedAt: ctx.clock.iso() }, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      if (wasDeclared) ctx.emit(wantWithdrawnEvent, { aggregate: { type: 'want_spec', id: row.id }, revision: saved.value.revision, payload: { wantId: uuidv7().parse(row.id), listingId: row.data.listingId, ownerId: row.data.ownerId, reason: 'listing_archived' } });
      return ok(undefined);
    },
  });

  const onListingDeleted = defineSubscriber({
    name: 'bazaar.want.listing_deleted',
    module: 'F01.S02.M02',
    events: [listingDeletedEvent],
    handler(ctx, event) {
      const row = readWantSpecForListing(ctx.tx, event.payload.listingId);
      if (!row) return ok(undefined);
      const wasDeclared = row.data.status === 'open' || row.data.status === 'paused';
      const { pauseReason: _p, ...rest } = row.data;
      const saved = ctx.tx.repo(wantSpecRepo).put(
        row.id,
        { ...rest, status: 'withdrawn', withdrawReason: 'listing_deleted', deletedAt: ctx.clock.iso(), updatedAt: ctx.clock.iso() },
        { expectedRevision: row.revision },
      );
      if (!saved.ok) return saved;
      if (wasDeclared) ctx.emit(wantWithdrawnEvent, { aggregate: { type: 'want_spec', id: row.id }, revision: saved.value.revision, payload: { wantId: uuidv7().parse(row.id), listingId: row.data.listingId, ownerId: row.data.ownerId, reason: 'listing_deleted' } });
      return ok(undefined);
    },
  });

  const subscribers = [onListingPublished, onListingUnpublished, onListingExpired, onListingClosed, onListingArchived, onListingDeleted] as const;
  return { define, markFulfilled, withdraw, get, listOpen, subscribers, all: [define, markFulfilled, withdraw, get, listOpen, ...subscribers] as const };
}

const WANT_CLASSIFICATION: classification.ClassificationMap = {
  schema: WANT_SPEC_SCHEMA,
  fields: Object.fromEntries(classification.fieldPathsOfZod(wantSpecSchema).map((path) => [path, { class: 'P3' as const }])),
};
try { classification.registerClassification(WANT_CLASSIFICATION); } catch { /* already registered */ }
