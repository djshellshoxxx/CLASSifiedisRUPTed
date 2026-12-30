// F06.S01.M01 Search index operations: SearchDocument store, coarse geohash-5 ceiling, rebuild,
// relay-only promotion statements, stats, and L1 cell feed.
import {
  appError,
  base64urlToBytes,
  boundedString,
  bytesToBase64url,
  canonicalJson,
  codePointLength,
  decodableDid,
  defineCommand,
  defineErrors,
  defineEvent,
  defineQuery,
  defineRepo,
  err,
  minorAmountPattern,
  ok,
  requestHash,
  timestamp,
  uuidv7String,
  z,
  type AppError,
  type CommandContext,
  type HandlerContext,
  type ReadRepo,
  type Result,
  type SignedEnvelope,
  type WriteScope,
} from '@classrup/kernel';
import { assertPublicCell, discoveryGeoErrors } from '../../geoprivacy/coarse/index.ts';
import { retainedListingRepo, type PublicListingProjection, type VerifiedStatement } from '../index.ts';

const MODULE = 'F06.S01.M01';
const DAY_MS = 86_400_000;
const CONTROL_OR_BIDI_RE = /[\p{Cc}\p{Cf}]/gu;
const CELL4_RE = /^[0123456789bcdefghjkmnpqrstuvwxyz]{4}$/;
const PUBLIC_CELL_RE = /^$|^[0123456789bcdefghjkmnpqrstuvwxyz]{4,5}$/;
const CELL4_OR_EMPTY_RE = /^$|^[0123456789bcdefghjkmnpqrstuvwxyz]{4}$/;
const CURRENCY_RE = /^[A-Z][A-Z0-9]{2,9}$/;
const NON_NEG_AMOUNT_RE = minorAmountPattern({ sign: 'nonNegative', maxDigits: 13 });

export const SEARCH_DOCUMENT_SCHEMA = 'classrup.discovery.search_document/v1';
export const PROMOTION_STATEMENT_TYPE = 'classrup.bazaar.promotion/v1';
export const DEAL_STATEMENT_TYPE = 'classrup.commerce.deal/v1';
export const PAYMENT_ACK_STATEMENT_TYPE = 'classrup.commerce.payment_ack/v1';
export const LISTING_STATEMENT_TYPE = 'classrup.bazaar.listing/v1';
export const SERVICE_OFFERING_STATEMENT_TYPE = 'classrup.services.offering/v1';
export const RENTAL_OFFERING_STATEMENT_TYPE = 'classrup.rentals.offering/v1';

export const VAULT_MAX_DOCUMENTS = 5000;
export const DEFAULT_MAX_LISTINGS_PER_PUBLISHER = 100;
export const MAX_DOCUMENT_LIFETIME_MS = 120 * DAY_MS;
export const REMOVED_PURGE_AGE_MS = 30 * DAY_MS;
export const STUB_RETENTION_MS = 180 * DAY_MS;
export const WITHDRAWN_PROMOTION_RETENTION_MS = 30 * DAY_MS;
export const CELL_FEED_CURSOR_TTL_MS = DAY_MS;
export const MAX_PRICE_AMOUNT = 1_000_000_000_000;

export const INDEX_LISTING_KINDS = ['sell', 'wanted', 'giveaway', 'service', 'rental', 'auction'] as const;
export type IndexListingKind = (typeof INDEX_LISTING_KINDS)[number];
export const INDEX_SCOPES = ['all', ...INDEX_LISTING_KINDS] as const;
export type IndexScope = (typeof INDEX_SCOPES)[number];
export const INDEX_ORIGINS = ['own', 'fetched', 'imported', 'relay_published'] as const;
export type IndexOrigin = (typeof INDEX_ORIGINS)[number];
export const INDEX_CONDITIONS = ['new', 'like_new', 'good', 'fair', 'poor', 'for_parts'] as const;
export type IndexCondition = (typeof INDEX_CONDITIONS)[number];
export const INDEX_REMOVED_REASONS = [
  'unpublished',
  'expired',
  'archived',
  'sold_out',
  'held',
  'tombstoned',
  'hosting_policy',
  'deleted',
  'auction_closed',
  'auction_cancelled',
  'withdrawn',
  'evicted',
  'author_cap',
] as const;
export type IndexRemovedReason = (typeof INDEX_REMOVED_REASONS)[number];
export const PROMOTION_TIERS = ['boost_7d', 'boost_14d'] as const;
export type PromotionTier = (typeof PROMOTION_TIERS)[number];
export const PROMOTION_TIER_DAYS: Readonly<Record<PromotionTier, number>> = Object.freeze({
  boost_7d: 7,
  boost_14d: 14,
});
export const STICKY_REMOVAL_REASONS: ReadonlySet<IndexRemovedReason> = new Set<IndexRemovedReason>([
  'tombstoned',
  'deleted',
  'author_cap',
  'hosting_policy',
]);

export const searchIndexErrors = defineErrors({
  DISCOVERY_PROJECTION_INVALID: { status: 422, retryable: false },
  DISCOVERY_SOURCE_STALE: { status: 409, retryable: false },
  DISCOVERY_REBUILD_IN_PROGRESS: { status: 409, retryable: false },
  DISCOVERY_INDEX_CAP: { status: 409, retryable: false },
  DISCOVERY_SOURCE_REMOVED: { status: 409, retryable: false },
  DISCOVERY_PROMOTION_CLAIM_NOT_FINAL: { status: 409, retryable: false },
  DISCOVERY_POLICY_BLOCKED: { status: 422, retryable: false },
  FEDERATION_CURRENCY_NOT_ALLOWED: { status: 422, retryable: false },
});

const offeringRefSchema = z.strictObject({
  kind: z.enum(['service', 'rental']),
  offeringId: uuidv7String(),
  projectionCid: z.string().min(1).max(200),
  version: z.int().min(1),
  publishedAt: timestamp(),
});

const promotionRefSchema = z.strictObject({
  publicationId: z.string().min(1).max(200),
  statementCid: z.string().min(1).max(200),
  tier: z.enum(PROMOTION_TIERS),
});

export const searchDocumentSchema = z.strictObject({
  id: uuidv7String(),
  tenantId: z.string().min(1).max(512),
  sourceKind: z.literal('listing'),
  sourceId: uuidv7String(),
  sourceRevision: z.int().min(1),
  authorDid: decodableDid(),
  projectionCid: z.string().min(1).max(200),
  origin: z.enum(INDEX_ORIGINS),
  provenanceRelays: z.array(z.string().min(1).max(200)).max(32),
  listingKind: z.enum(INDEX_LISTING_KINDS),
  title: z.string().min(1).max(480).nullable(),
  body: z.string().max(8000).nullable(),
  tags: z.array(boundedString({ min: 1, max: 60 })).max(10).default([]),
  categoryId: uuidv7String(),
  priceMinor: z.int().min(0).max(MAX_PRICE_AMOUNT).optional(),
  currency: z.string().regex(CURRENCY_RE).optional(),
  condition: z.enum(INDEX_CONDITIONS).optional(),
  barterAcceptable: z.boolean(),
  inStock: z.boolean(),
  wantMinCondition: z.enum(INDEX_CONDITIONS).nullable().optional(),
  geoCell: z.string().regex(PUBLIC_CELL_RE),
  geoCell4: z.string().regex(CELL4_OR_EMPTY_RE),
  offeringRef: offeringRefSchema.optional(),
  auctionId: uuidv7String().optional(),
  auctionPhase: z.enum(['scheduled', 'open']).nullable().optional(),
  claimedPublishedAt: timestamp(),
  firstSeenAt: timestamp(),
  authorFirstSeenAt: timestamp(),
  expiresAt: timestamp(),
  endsAt: timestamp().optional(),
  promotedUntil: timestamp().optional(),
  promotionClaimId: z.string().min(1).max(200).optional(),
  promotionStatementCid: z.string().min(1).max(200).optional(),
  promotionRef: promotionRefSchema.optional(),
  envelope: z.unknown().optional(),
  relayReceipt: z.unknown().optional(),
  status: z.enum(['active', 'removed', 'purged']),
  removedReason: z.enum(INDEX_REMOVED_REASONS).optional(),
  removedByActionId: uuidv7String().optional(),
  removedUntil: timestamp().optional(),
  removedAt: timestamp().optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
})
  .refine((d) => d.geoCell4 === (d.geoCell.length >= 4 ? d.geoCell.slice(0, 4) : ''), {
    message: 'geoCell4 must equal first 4 characters of geoCell',
  })
  .refine((d) => d.priceMinor === undefined || d.currency !== undefined, {
    message: 'currency required when priceMinor is set',
  })
  .refine((d) => (d.status === 'active' ? d.title !== null : d.title === null && d.body === null), {
    message: 'removed or purged documents must clear title and body; active documents require title',
  })
  .refine((d) => d.listingKind === 'wanted' || d.wantMinCondition === undefined || d.wantMinCondition === null, {
    message: 'wantMinCondition allowed only for wanted listings',
  });
export type SearchDocument = z.output<typeof searchDocumentSchema>;

export const searchDocStubSchema = z.strictObject({
  sourceKind: z.literal('listing'),
  sourceId: uuidv7String(),
  authorDid: decodableDid(),
  maxSourceRevision: z.int().min(1),
  removedReason: z.enum(INDEX_REMOVED_REASONS),
  projectionCid: z.string().min(1).max(200),
  removedByActionId: uuidv7String().optional(),
  until: timestamp(),
});
export type SearchDocStub = z.output<typeof searchDocStubSchema>;

export const searchAuthorSeenSchema = z.strictObject({
  authorDid: decodableDid(),
  firstSeenAt: timestamp(),
});
export type SearchAuthorSeen = z.output<typeof searchAuthorSeenSchema>;

export const searchDocViewSchema = z.strictObject({
  documentId: uuidv7String(),
  lastViewedAt: timestamp(),
});
export type SearchDocView = z.output<typeof searchDocViewSchema>;

export const promotionStatementPayloadSchema = z.strictObject({
  relayId: z.string().min(1).max(200),
  publicationId: z.string().min(1).max(200),
  statementCid: z.string().min(1).max(200),
  tier: z.enum(PROMOTION_TIERS),
  activeUntil: timestamp(),
  state: z.enum(['active', 'withdrawn']),
  reason: z.enum(['operator', 'claim_disputed', 'expired']).optional(),
});
export type PromotionStatementPayload = z.output<typeof promotionStatementPayloadSchema>;

export const searchPromotionRecordSchema = z.strictObject({
  authorDid: decodableDid(),
  sourceId: uuidv7String(),
  statementCid: z.string().min(1).max(200),
  signerDid: decodableDid(),
  state: z.enum(['active', 'withdrawn']),
  reason: z.enum(['operator', 'claim_disputed', 'expired']).optional(),
  recordedAt: timestamp(),
  envelope: z.unknown(),
});
export type SearchPromotionRecord = z.output<typeof searchPromotionRecordSchema>;

export const searchRebuildStateSchema = z.strictObject({
  inProgress: z.boolean(),
  currentRebuildId: uuidv7String().optional(),
  startedAt: timestamp().optional(),
  lastRebuildAt: timestamp().optional(),
  lastRebuildId: uuidv7String().optional(),
  lastScope: z.enum(INDEX_SCOPES).optional(),
});
export type SearchRebuildState = z.output<typeof searchRebuildStateSchema>;

export const searchDocumentRepo = defineRepo({
  type: 'discovery.search_document',
  schema: searchDocumentSchema,
  indexes: {
    status: (d) => d.status,
    author: (d) => d.authorDid,
    cell4: (d) => (d.geoCell4.length === 4 ? d.geoCell4 : null),
    listingKind: (d) => d.listingKind,
  },
});

export const searchDocStubRepo = defineRepo({
  type: 'discovery.search_doc_stub',
  schema: searchDocStubSchema,
  indexes: {
    author: (d) => d.authorDid,
    until: (d) => d.until,
  },
});

export const searchAuthorSeenRepo = defineRepo({
  type: 'discovery.author_seen',
  schema: searchAuthorSeenSchema,
  indexes: {},
});

export const searchDocViewRepo = defineRepo({
  type: 'discovery.doc_view',
  schema: searchDocViewSchema,
  indexes: {
    lastViewedAt: (d) => d.lastViewedAt,
  },
});

export const searchPromotionRepo = defineRepo({
  type: 'discovery.promotion_statement',
  schema: searchPromotionRecordSchema,
  indexes: {
    source: (d) => `${d.authorDid}/${d.sourceId}`,
    recordedAt: (d) => d.recordedAt,
  },
});

export const searchRebuildStateRepo = defineRepo({
  type: 'discovery.rebuild_state',
  schema: searchRebuildStateSchema,
  indexes: {},
});

export const searchIndexUpdatedEvent = defineEvent(
  'discovery.index.updated',
  1,
  'P0',
  z.strictObject({
    documentId: uuidv7String(),
    sourceKind: z.literal('listing'),
    sourceId: uuidv7String(),
    op: z.enum(['upsert', 'remove', 'rebuilt']),
    listingKind: z.enum(INDEX_LISTING_KINDS).optional(),
    categoryId: uuidv7String().optional(),
    geoCell: z.string().regex(PUBLIC_CELL_RE).optional(),
    authorDid: decodableDid().optional(),
    origin: z.enum(INDEX_ORIGINS).optional(),
    firstSeenAt: timestamp().optional(),
    claimedPublishedAt: timestamp().optional(),
    priceMinor: z.int().min(0).max(MAX_PRICE_AMOUNT).optional(),
    currency: z.string().regex(CURRENCY_RE).optional(),
    condition: z.enum(INDEX_CONDITIONS).optional(),
    barterAcceptable: z.boolean().optional(),
    inStock: z.boolean().optional(),
    wantMinCondition: z.enum(INDEX_CONDITIONS).nullable().optional(),
    promoted: z.boolean().optional(),
  }),
);

/** Canonical record key per (authorDid, sourceId) inside a tenant. */
export function searchDocumentKey(authorDid: string, sourceId: string): string {
  return `${authorDid}/${sourceId}`;
}

/** Normalizes text to NFC, removes control and bidi formatting characters, and slices to max code points. */
export function normalizeIndexText(raw: string, maxCodePoints: number): string {
  const cleaned = raw.normalize('NFC').replace(CONTROL_OR_BIDI_RE, '').trim();
  const points = [...cleaned];
  return points.length <= maxCodePoints ? cleaned : points.slice(0, maxCodePoints).join('');
}

export interface IndexProjectionInput {
  readonly sourceId: string;
  readonly sourceRevision: number;
  readonly authorDid: string;
  readonly projectionCid: string;
  readonly origin: IndexOrigin;
  readonly provenanceRelays?: readonly string[];
  readonly listingKind: IndexListingKind;
  readonly title: string;
  readonly description?: string;
  readonly tags?: readonly string[];
  readonly categoryId: string;
  readonly priceMinor?: number;
  readonly currency?: string;
  readonly acceptedCurrencies?: readonly string[];
  readonly condition?: IndexCondition;
  readonly barterAcceptable: boolean;
  readonly inStock: boolean;
  readonly wantMinCondition?: IndexCondition | null;
  readonly geoCell: string;
  readonly claimedPublishedAt: string;
  readonly expiresAt: string;
  readonly envelope?: unknown;
  readonly relayReceipt?: unknown;
}

export interface PromotionTierPrice {
  readonly amount: string;
  readonly currency: string;
}

export interface PromotionConfig {
  readonly relayId: string;
  readonly operatorDid: string;
  readonly operatorKeys: readonly string[];
  readonly tiers: Readonly<Record<PromotionTier, PromotionTierPrice>>;
}

export interface TenantIndexLimits {
  readonly maxIndexedListingsPerPublisher: number;
  readonly allowedCurrencies?: readonly string[];
}

export interface ProhibitedRuleVerdict {
  readonly verdict: 'allow' | 'review' | 'allow_with_notice' | 'block';
  readonly packsDigest?: string;
}

export interface SearchIndexOptions {
  /** 'vault' (default) or 'relay'. Promotion and cell-feed operations run only on 'relay'. */
  readonly surface?: 'vault' | 'relay';
  /** Vault mode: returns the unlocked local principal DID. */
  readonly localPrincipal?: () => string;
  /** Relay mode: id of the relay hosting this index. */
  readonly relayId?: string;
  /** Relay mode: DID of the relay key signing promotion statements. */
  readonly relayAuthor?: string;
  /** Relay mode: true only for an operator of this relay. */
  readonly isOperator?: (actorId: string, relayId: string) => boolean;
  /** Relay mode: promotion operator & tier pricing configuration. */
  readonly promotionConfig?: () => PromotionConfig | undefined;
  /** Envelope verifier (F11.S01.M03). */
  readonly verifyEnvelope?: (input: unknown) => Promise<VerifiedStatement>;
  /** Relay mode: signs classrup.bazaar.promotion/v1 with the relay key. */
  readonly signPromotionStatement?: (
    payload: PromotionStatementPayload,
  ) => Promise<SignedEnvelope> | SignedEnvelope;
  /** Relay mode: tenant limits (F15.S04.M03 TenantPort.limits). */
  readonly tenantLimits?: (tenantId: string) => TenantIndexLimits;
  /** Relay mode: operator prohibited-item pack evaluator (F18.S01.M02). Never called in a vault. */
  readonly evaluateProhibitedRule?: (input: {
    readonly kind: IndexListingKind;
    readonly categoryId: string;
    readonly title: string;
    readonly description: string;
    readonly tags: readonly string[];
  }) => Promise<ProhibitedRuleVerdict> | ProhibitedRuleVerdict;
  /** Optional secret for MAC-signing list_by_cell cursors on a relay. */
  readonly cursorSecret?: string;
  /** Optional source loader for rebuild beyond retainedListingRepo. */
  readonly loadSourceProjections?: (
    scope: IndexScope,
  ) => Promise<readonly IndexProjectionInput[]> | readonly IndexProjectionInput[];
}

function listAllRows<T, K extends string>(repo: ReadRepo<T, K>, maxRows = 10_000): { id: string; revision: number; data: T }[] {
  const out: { id: string; revision: number; data: T }[] = [];
  let cursor: string | undefined;
  do {
    const page = repo.query({ limit: 500, ...(cursor ? { cursor } : {}) });
    if (!page.ok) break;
    for (const item of page.value.items) {
      out.push({ id: item.id, revision: item.revision, data: item.data });
    }
    cursor = page.value.nextCursor;
  } while (cursor && out.length < maxRows);
  return out;
}

function authorizeIndexAdmin(ctx: HandlerContext, options: SearchIndexOptions): Result<'vault' | 'relay', AppError> {
  if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
  const surface = options.surface ?? 'vault';
  if (surface === 'relay') {
    const relayId = options.relayId;
    if (ctx.actor.kind === 'system') return ok('relay');
    if (ctx.actor.kind !== 'user' || !relayId || !options.isOperator?.(ctx.actor.id, relayId)) {
      return err(appError('FORBIDDEN'));
    }
    return ok('relay');
  }
  if (ctx.actor.kind === 'system') return ok('vault');
  const principal = options.localPrincipal?.();
  if (principal !== undefined && (ctx.actor.id !== principal || ctx.tenantId !== principal)) {
    return err(appError('FORBIDDEN'));
  }
  return ok('vault');
}

function authorizeRelayOperator(ctx: HandlerContext, options: SearchIndexOptions): Result<string, AppError> {
  if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
  if ((options.surface ?? 'vault') !== 'relay') return err(appError('FORBIDDEN'));
  const relayId = options.relayId;
  if (ctx.actor.kind !== 'user' || !relayId || !options.isOperator?.(ctx.actor.id, relayId)) {
    return err(appError('FORBIDDEN'));
  }
  return ok(relayId);
}

/** Upserts a validated projection into the SearchDocument store, enforcing geohash-5 ceiling and caps. */
export async function upsertSearchDocument(
  tx: WriteScope,
  ctx: Pick<CommandContext, 'tenantId' | 'clock' | 'ids' | 'emit'>,
  input: IndexProjectionInput,
  options: SearchIndexOptions = {},
): Promise<Result<{ readonly document: SearchDocument; readonly revision: number; readonly evictedId?: string }, AppError>> {
  const surface = options.surface ?? 'vault';
  const nowMs = ctx.clock.now();
  const nowIso = new Date(nowMs).toISOString();

  // V02: single public precision guard (N8) — length 0, 4, or 5 only.
  const checkedCell = assertPublicCell(input.geoCell);
  if (!checkedCell.ok) return checkedCell;
  const geoCell = checkedCell.value;
  const geoCell4 = geoCell.length >= 4 ? geoCell.slice(0, 4) : '';

  // V01: NFC normalize, strip control/bidi, check title 1..120 code points, truncate body to 2000 code points.
  const title = normalizeIndexText(input.title, 120);
  const titleLen = codePointLength(title);
  if (titleLen < 1 || titleLen > 120) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'title', code: 'INVALID_LENGTH' }] }));
  }
  const rawTitleCleaned = input.title.normalize('NFC').replace(CONTROL_OR_BIDI_RE, '').trim();
  if (codePointLength(rawTitleCleaned) > 120) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'title', code: 'TOO_LONG' }] }));
  }
  const body = normalizeIndexText(input.description ?? '', 2000);
  const tags = (input.tags ?? []).slice(0, 10).map((t) => normalizeIndexText(t, 60)).filter((t) => t.length > 0);

  // V05: price bounds and currency pairing.
  if (input.priceMinor !== undefined) {
    if (!Number.isSafeInteger(input.priceMinor) || input.priceMinor < 0 || input.priceMinor > MAX_PRICE_AMOUNT) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'priceMinor', code: 'OUT_OF_RANGE' }] }));
    }
    if (!input.currency || !CURRENCY_RE.test(input.currency)) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'currency', code: 'REQUIRED' }] }));
    }
  }

  // V15: inStock boolean and wantMinCondition for wanted listings.
  if (typeof input.inStock !== 'boolean') {
    return err(searchIndexErrors.make('DISCOVERY_PROJECTION_INVALID', { fields: [{ path: 'inStock', code: 'INVALID' }] }));
  }
  if (input.listingKind === 'wanted' && input.wantMinCondition !== undefined && input.wantMinCondition !== null) {
    if (!(INDEX_CONDITIONS as readonly string[]).includes(input.wantMinCondition)) {
      return err(searchIndexErrors.make('DISCOVERY_PROJECTION_INVALID', { fields: [{ path: 'wantMinCondition', code: 'INVALID' }] }));
    }
  }

  // V12: relay allowedCurrencies check.
  if (surface === 'relay' && options.tenantLimits) {
    const limits = options.tenantLimits(ctx.tenantId);
    if (limits.allowedCurrencies && limits.allowedCurrencies.length > 0) {
      const allowed = new Set(limits.allowedCurrencies);
      const usedCurrencies = [
        ...(input.currency ? [input.currency] : []),
        ...(input.acceptedCurrencies ?? []),
      ];
      for (const cur of usedCurrencies) {
        if (!allowed.has(cur)) {
          return err(searchIndexErrors.make('FEDERATION_CURRENCY_NOT_ALLOWED', { params: { currency: cur } }));
        }
      }
    }
  }

  const key = searchDocumentKey(input.authorDid, input.sourceId);
  const docRepo = tx.repo(searchDocumentRepo);
  const stubRepo = tx.repo(searchDocStubRepo);
  const existing = docRepo.get(key);
  const stub = stubRepo.get(key);

  // V08: sticky refusal stubs and sticky removal reasons.
  if (stub && Date.parse(stub.data.until) > nowMs && STICKY_REMOVAL_REASONS.has(stub.data.removedReason)) {
    return err(searchIndexErrors.make('DISCOVERY_SOURCE_REMOVED', { params: { reason: stub.data.removedReason } }));
  }
  if (existing && existing.data.status !== 'active' && existing.data.removedReason && STICKY_REMOVAL_REASONS.has(existing.data.removedReason)) {
    const expiredModeration =
      existing.data.removedReason === 'hosting_policy'
      && existing.data.removedUntil !== undefined
      && Date.parse(existing.data.removedUntil) <= nowMs;
    if (!expiredModeration) {
      return err(searchIndexErrors.make('DISCOVERY_SOURCE_REMOVED', { params: { reason: existing.data.removedReason } }));
    }
  }

  // V04: monotonic sourceRevision guard.
  if (existing && input.sourceRevision <= existing.data.sourceRevision && existing.data.status === 'active') {
    return err(searchIndexErrors.make('DISCOVERY_SOURCE_STALE', { params: { currentRevision: existing.data.sourceRevision } }));
  }

  // V16: relay-only operator prohibited-item pack evaluation (never evaluated in a vault).
  if (surface === 'relay' && options.evaluateProhibitedRule) {
    const verdict = await options.evaluateProhibitedRule({
      kind: input.listingKind,
      categoryId: input.categoryId,
      title,
      description: input.description ?? '',
      tags,
    });
    if (verdict.verdict === 'block') {
      return err(searchIndexErrors.make('DISCOVERY_POLICY_BLOCKED', {
        params: verdict.packsDigest ? { packsDigest: verdict.packsDigest } : {},
      }));
    }
  }

  // V07: storage caps (relay per-author cap; vault 5000 cap with fetched eviction).
  let evictedId: string | undefined;
  const allDocs = listAllRows(docRepo);
  if (surface === 'relay') {
    const maxPerAuthor = options.tenantLimits?.(ctx.tenantId).maxIndexedListingsPerPublisher ?? DEFAULT_MAX_LISTINGS_PER_PUBLISHER;
    const isNewActive = !existing || existing.data.status !== 'active';
    if (isNewActive) {
      const activeByAuthor = allDocs.filter((r) => r.data.authorDid === input.authorDid && r.data.status === 'active').length;
      if (activeByAuthor >= maxPerAuthor) {
        const stubUntil = new Date(nowMs + STUB_RETENTION_MS).toISOString();
        const stubSave = stubRepo.put(
          key,
          {
            sourceKind: 'listing',
            sourceId: input.sourceId,
            authorDid: input.authorDid,
            maxSourceRevision: input.sourceRevision,
            removedReason: 'author_cap',
            projectionCid: input.projectionCid,
            until: stubUntil,
          },
          { expectedRevision: stub?.revision ?? 0 },
        );
        if (!stubSave.ok) return stubSave;
        return err(searchIndexErrors.make('DISCOVERY_INDEX_CAP', { params: { reason: 'author_cap', limit: maxPerAuthor } }));
      }
    }
  } else if (!existing && allDocs.length >= VAULT_MAX_DOCUMENTS) {
    const views = new Map(listAllRows(tx.repo(searchDocViewRepo)).map((v) => [v.data.documentId, v.data.lastViewedAt]));
    const evictable = allDocs
      .filter((r) => r.data.origin === 'fetched')
      .sort((a, b) => {
        const va = views.get(a.data.id) ?? '';
        const vb = views.get(b.data.id) ?? '';
        if (va !== vb) return va < vb ? -1 : 1;
        if (a.data.firstSeenAt !== b.data.firstSeenAt) return a.data.firstSeenAt < b.data.firstSeenAt ? -1 : 1;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
    const victim = evictable[0];
    if (!victim) {
      return err(searchIndexErrors.make('DISCOVERY_INDEX_CAP', { params: { limit: VAULT_MAX_DOCUMENTS } }));
    }
    const rm = docRepo.remove(victim.id, { expectedRevision: victim.revision });
    if (!rm.ok) return rm;
    evictedId = victim.data.id;
  }

  // Preserve authorFirstSeenAt and document firstSeenAt across updates/rebuilds.
  const authorRepo = tx.repo(searchAuthorSeenRepo);
  const existingAuthor = authorRepo.get(input.authorDid);
  const authorFirstSeenAt = existingAuthor?.data.firstSeenAt ?? nowIso;
  if (!existingAuthor) {
    const savedAuthor = authorRepo.put(input.authorDid, { authorDid: input.authorDid, firstSeenAt: authorFirstSeenAt }, { expectedRevision: 0 });
    if (!savedAuthor.ok) return savedAuthor;
  }

  const firstSeenAt = existing?.data.firstSeenAt ?? nowIso;
  const provenanceRelays =
    surface === 'relay' || input.origin === 'own' || input.origin === 'imported'
      ? []
      : [...new Set([...(existing?.data.provenanceRelays ?? []), ...(input.provenanceRelays ?? [])])].sort();

  const doc: SearchDocument = {
    id: existing?.data.id ?? ctx.ids.next(),
    tenantId: ctx.tenantId,
    sourceKind: 'listing',
    sourceId: input.sourceId,
    sourceRevision: input.sourceRevision,
    authorDid: input.authorDid,
    projectionCid: input.projectionCid,
    origin: input.origin,
    provenanceRelays,
    listingKind: input.listingKind,
    title,
    body,
    tags,
    categoryId: input.categoryId,
    ...(input.priceMinor !== undefined ? { priceMinor: input.priceMinor, currency: input.currency! } : {}),
    ...(input.condition !== undefined ? { condition: input.condition } : {}),
    barterAcceptable: input.barterAcceptable,
    inStock: input.inStock,
    ...(input.listingKind === 'wanted' && input.wantMinCondition !== undefined ? { wantMinCondition: input.wantMinCondition } : {}),
    geoCell,
    geoCell4,
    claimedPublishedAt: input.claimedPublishedAt,
    firstSeenAt,
    authorFirstSeenAt,
    expiresAt: input.expiresAt,
    ...(surface === 'relay' && existing?.data.promotedUntil !== undefined ? { promotedUntil: existing.data.promotedUntil } : {}),
    ...(surface === 'relay' && existing?.data.promotionClaimId !== undefined ? { promotionClaimId: existing.data.promotionClaimId } : {}),
    ...(surface === 'relay' && existing?.data.promotionStatementCid !== undefined ? { promotionStatementCid: existing.data.promotionStatementCid } : {}),
    ...(surface === 'relay' && existing?.data.promotionRef !== undefined ? { promotionRef: existing.data.promotionRef } : {}),
    ...(input.envelope !== undefined ? { envelope: input.envelope } : {}),
    ...(input.relayReceipt !== undefined ? { relayReceipt: input.relayReceipt } : {}),
    status: 'active',
    createdAt: existing?.data.createdAt ?? nowIso,
    updatedAt: nowIso,
  };

  const saved = docRepo.put(key, doc, { expectedRevision: existing?.revision ?? 0 });
  if (!saved.ok) return saved;

  ctx.emit(searchIndexUpdatedEvent, {
    aggregate: { type: 'search_document', id: doc.id },
    revision: saved.value.revision,
    payload: {
      documentId: doc.id,
      sourceKind: 'listing',
      sourceId: doc.sourceId,
      op: 'upsert',
      listingKind: doc.listingKind,
      categoryId: doc.categoryId,
      geoCell: doc.geoCell,
      authorDid: doc.authorDid,
      origin: doc.origin,
      firstSeenAt: doc.firstSeenAt,
      claimedPublishedAt: doc.claimedPublishedAt,
      ...(doc.priceMinor !== undefined ? { priceMinor: doc.priceMinor, currency: doc.currency! } : {}),
      ...(doc.condition !== undefined ? { condition: doc.condition } : {}),
      barterAcceptable: doc.barterAcceptable,
      inStock: doc.inStock,
      ...(doc.wantMinCondition !== undefined ? { wantMinCondition: doc.wantMinCondition } : {}),
      promoted: surface === 'relay' && doc.promotedUntil !== undefined && Date.parse(doc.promotedUntil) > nowMs,
    },
  });

  return ok({ document: saved.value.data, revision: saved.value.revision, ...(evictedId ? { evictedId } : {}) });
}

/** Removes an active SearchDocument immediately clearing title & body, writing a 180-day stub for sticky reasons. */
export function removeSearchDocument(
  tx: WriteScope,
  ctx: Pick<CommandContext, 'clock' | 'emit'>,
  sourceKey: { readonly authorDid: string; readonly sourceId: string },
  reason: IndexRemovedReason,
  extra?: { readonly removedByActionId?: string; readonly removedUntil?: string },
): Result<{ readonly documentId: string; readonly revision: number }, AppError> {
  const key = searchDocumentKey(sourceKey.authorDid, sourceKey.sourceId);
  const docRepo = tx.repo(searchDocumentRepo);
  const existing = docRepo.get(key);
  if (!existing) return err(appError('NOT_FOUND'));

  const nowMs = ctx.clock.now();
  const nowIso = new Date(nowMs).toISOString();
  const {
    promotedUntil: _pu,
    promotionClaimId: _pc,
    ...rest
  } = existing.data;
  const removed: SearchDocument = {
    ...rest,
    title: null,
    body: null,
    status: 'removed',
    removedReason: reason,
    removedAt: nowIso,
    ...(extra?.removedByActionId ? { removedByActionId: extra.removedByActionId } : {}),
    ...(extra?.removedUntil ? { removedUntil: extra.removedUntil } : {}),
    updatedAt: nowIso,
  };
  const saved = docRepo.put(key, removed, { expectedRevision: existing.revision });
  if (!saved.ok) return saved;

  if (STICKY_REMOVAL_REASONS.has(reason)) {
    const stubRepo = tx.repo(searchDocStubRepo);
    const existingStub = stubRepo.get(key);
    const stubSaved = stubRepo.put(
      key,
      {
        sourceKind: 'listing',
        sourceId: existing.data.sourceId,
        authorDid: existing.data.authorDid,
        maxSourceRevision: Math.max(existing.data.sourceRevision, existingStub?.data.maxSourceRevision ?? 1),
        removedReason: reason,
        projectionCid: existing.data.projectionCid,
        ...(extra?.removedByActionId ? { removedByActionId: extra.removedByActionId } : {}),
        until: new Date(nowMs + STUB_RETENTION_MS).toISOString(),
      },
      { expectedRevision: existingStub?.revision ?? 0 },
    );
    if (!stubSaved.ok) return stubSaved;
  }

  ctx.emit(searchIndexUpdatedEvent, {
    aggregate: { type: 'search_document', id: removed.id },
    revision: saved.value.revision,
    payload: {
      documentId: removed.id,
      sourceKind: 'listing',
      sourceId: removed.sourceId,
      op: 'remove',
      authorDid: removed.authorDid,
      origin: removed.origin,
    },
  });

  return ok({ documentId: removed.id, revision: saved.value.revision });
}

interface FeedCursorPayload {
  readonly h: string;
  readonly k: string;
  readonly t: number;
  readonly m: string;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

async function computeFeedCursorTag(secret: string, cellsHash: string, lastKey: string, issuedAt: number): Promise<string> {
  return requestHash({ secret, cellsHash, lastKey, issuedAt });
}

async function encodeFeedCursor(secret: string, cells4: readonly string[], lastKey: string, nowMs: number): Promise<string> {
  const cellsHash = await requestHash({ cells4: [...cells4].sort() });
  const tag = await computeFeedCursorTag(secret, cellsHash, lastKey, nowMs);
  const payload: FeedCursorPayload = { h: cellsHash, k: lastKey, t: nowMs, m: tag };
  return bytesToBase64url(textEncoder.encode(canonicalJson(payload)));
}

async function decodeFeedCursor(
  secret: string,
  cursor: string,
  cells4: readonly string[],
  nowMs: number,
): Promise<Result<string, AppError>> {
  let parsed: unknown;
  try {
    const bytes = base64urlToBytes(cursor);
    if (!bytes) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'sinceCursor', code: 'INVALID_CURSOR' }] }));
    parsed = JSON.parse(textDecoder.decode(bytes));
  } catch {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'sinceCursor', code: 'INVALID_CURSOR' }] }));
  }
  if (
    !parsed || typeof parsed !== 'object' || Array.isArray(parsed)
    || typeof (parsed as Record<string, unknown>)['h'] !== 'string'
    || typeof (parsed as Record<string, unknown>)['k'] !== 'string'
    || typeof (parsed as Record<string, unknown>)['t'] !== 'number'
    || typeof (parsed as Record<string, unknown>)['m'] !== 'string'
  ) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'sinceCursor', code: 'INVALID_CURSOR' }] }));
  }
  const c = parsed as FeedCursorPayload;
  const expectedHash = await requestHash({ cells4: [...cells4].sort() });
  const expectedTag = await computeFeedCursorTag(secret, c.h, c.k, c.t);
  if (c.h !== expectedHash || c.m !== expectedTag) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'sinceCursor', code: 'INVALID_CURSOR' }] }));
  }
  if (nowMs - c.t > CELL_FEED_CURSOR_TTL_MS || c.t > nowMs + 60_000) {
    return err(appError('EXPIRED'));
  }
  return ok(c.k);
}

function parseDealForPromotion(payload: unknown): {
  readonly dealId?: string;
  readonly publicationId: string;
  readonly contextCid: string;
  readonly payeeDid: string;
  readonly amount: string;
  readonly currency?: string;
} | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const p = payload as Record<string, unknown>;
  const contextRef = p['contextRef'];
  if (!contextRef || typeof contextRef !== 'object' || Array.isArray(contextRef)) return undefined;
  const cr = contextRef as Record<string, unknown>;
  if (cr['type'] !== 'listing_fee' || typeof cr['id'] !== 'string' || cr['id'].length === 0) return undefined;
  const contextCid = p['contextCid'];
  if (typeof contextCid !== 'string' || contextCid.length === 0) return undefined;

  let payeeDid: string | undefined;
  if (typeof p['payeeDid'] === 'string') {
    payeeDid = p['payeeDid'];
  } else if (Array.isArray(p['parties'])) {
    const payee = p['parties'].find(
      (party): party is Record<string, unknown> =>
        Boolean(party) && typeof party === 'object' && (party as Record<string, unknown>)['role'] === 'payee',
    );
    if (payee && typeof payee['did'] === 'string') payeeDid = payee['did'];
  }
  if (!payeeDid) return undefined;

  const obligation = (p['obligation'] && typeof p['obligation'] === 'object' && !Array.isArray(p['obligation']))
    ? (p['obligation'] as Record<string, unknown>)
    : p;
  const rawAmount = obligation['amount'];
  const amount = typeof rawAmount === 'number' && Number.isSafeInteger(rawAmount) ? String(rawAmount) : rawAmount;
  if (typeof amount !== 'string' || !NON_NEG_AMOUNT_RE.test(amount)) return undefined;
  const currency = typeof obligation['currency'] === 'string' ? obligation['currency'] : undefined;
  const dealId = typeof p['dealId'] === 'string' ? p['dealId'] : typeof p['id'] === 'string' ? p['id'] : undefined;

  return {
    ...(dealId ? { dealId } : {}),
    publicationId: cr['id'],
    contextCid,
    payeeDid,
    amount,
    ...(currency ? { currency } : {}),
  };
}

function parseAckForPromotion(payload: unknown): {
  readonly dealId?: string;
  readonly verificationSource: 'counterparty' | 'chain';
} | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const p = payload as Record<string, unknown>;
  const src = p['verificationSource'];
  if (src !== 'counterparty' && src !== 'chain') return undefined;
  const dealId = typeof p['dealId'] === 'string' ? p['dealId'] : undefined;
  return { ...(dealId ? { dealId } : {}), verificationSource: src };
}

function projectionFromRetained(
  projection: PublicListingProjection,
  cid: string,
  observedAt: string,
  envelope: unknown,
  origin: IndexOrigin,
): IndexProjectionInput {
  return {
    sourceId: projection.listingId,
    sourceRevision: projection.revision,
    authorDid: projection.ownerId,
    projectionCid: cid,
    origin,
    listingKind: projection.kind,
    title: projection.title,
    description: projection.description,
    tags: projection.tags,
    categoryId: projection.categoryId,
    ...(projection.value ? { priceMinor: Number(projection.value.amount), currency: projection.value.currency } : {}),
    ...(projection.condition ? { condition: projection.condition } : {}),
    barterAcceptable: projection.barterOptIn,
    inStock: projection.availability === 'available',
    geoCell: projection.regionCell,
    claimedPublishedAt: observedAt,
    expiresAt: projection.expiresAt,
    envelope,
  };
}

/**
 * Defines all 6 canonical F06.S01.M01 Search Index operations:
 * - discovery.search_document.rebuild
 * - discovery.search_document.set_promotion
 * - discovery.search_document.clear_promotion
 * - discovery.search_document.list_promotions
 * - discovery.search_document.stats
 * - discovery.search_document.list_by_cell
 */
export function searchIndexDefinitions(options: SearchIndexOptions = {}) {
  const surface = options.surface ?? 'vault';
  const cursorSecret = options.cursorSecret ?? `relay-cell-feed:${options.relayId ?? 'local'}`;

  const rebuild = defineCommand({
    name: 'discovery.search_document.rebuild',
    module: MODULE,
    capability: 'discovery.search_document.rebuild',
    surface: 'both',
    idempotent: true,
    input: z.strictObject({
      scope: z.enum(INDEX_SCOPES).default('all'),
    }),
    async handler(ctx, input) {
      const auth = authorizeIndexAdmin(ctx, options);
      if (!auth.ok) return auth;

      const stateRepo = ctx.tx.repo(searchRebuildStateRepo);
      const stateRow = stateRepo.get('state');
      if (stateRow?.data.inProgress) {
        return err(searchIndexErrors.make('DISCOVERY_REBUILD_IN_PROGRESS'));
      }

      const nowMs = ctx.clock.now();
      const startedAt = new Date(nowMs).toISOString();
      const rebuildId = ctx.ids.next();

      // Mark rebuild running, then swap rebuilt rows atomically in the same transaction.
      const markStart = stateRepo.put(
        'state',
        {
          inProgress: true,
          currentRebuildId: rebuildId,
          startedAt,
          ...(stateRow?.data.lastRebuildAt ? { lastRebuildAt: stateRow.data.lastRebuildAt } : {}),
          ...(stateRow?.data.lastRebuildId ? { lastRebuildId: stateRow.data.lastRebuildId } : {}),
          lastScope: input.scope,
        },
        { expectedRevision: stateRow?.revision ?? 0 },
      );
      if (!markStart.ok) return markStart;

      const docRepo = ctx.tx.repo(searchDocumentRepo);
      const existingDocs = listAllRows(docRepo);
      const liveFirstSeen = new Map<string, { readonly firstSeenAt: string; readonly authorFirstSeenAt: string; readonly doc: SearchDocument; readonly revision: number }>();
      for (const row of existingDocs) {
        liveFirstSeen.set(row.id, {
          firstSeenAt: row.data.firstSeenAt,
          authorFirstSeenAt: row.data.authorFirstSeenAt,
          doc: row.data,
          revision: row.revision,
        });
      }

      // Gather projections from retainedListingRepo and optional external loader.
      const sources = new Map<string, IndexProjectionInput>();
      const retained = listAllRows(ctx.tx.repo(retainedListingRepo));
      for (const row of retained) {
        const p = row.data.projection;
        if (!p || row.data.conflicted) continue;
        if (Date.parse(p.expiresAt) <= nowMs) continue;
        if (input.scope !== 'all' && p.kind !== input.scope) continue;
        const key = searchDocumentKey(row.data.ownerId, row.data.listingId);
        const existing = liveFirstSeen.get(key);
        const origin: IndexOrigin =
          existing?.doc.origin ?? (surface === 'relay' ? 'relay_published' : 'fetched');
        sources.set(key, projectionFromRetained(p, row.data.cid, row.data.observedAt, row.data.envelopes[0], origin));
      }

      if (options.loadSourceProjections) {
        const loaded = await options.loadSourceProjections(input.scope);
        for (const proj of loaded) {
          if (input.scope !== 'all' && proj.listingKind !== input.scope) continue;
          if (Date.parse(proj.expiresAt) <= nowMs) continue;
          sources.set(searchDocumentKey(proj.authorDid, proj.sourceId), proj);
        }
      }

      // Re-normalize existing active documents in scope and upsert any new source projections,
      // preserving firstSeenAt and authorFirstSeenAt.
      for (const [key, proj] of sources) {
        const live = liveFirstSeen.get(key);
        const cellCheck = assertPublicCell(proj.geoCell);
        if (!cellCheck.ok) continue;
        const effectiveExpiry = Math.min(
          Date.parse(proj.expiresAt),
          Date.parse(live?.firstSeenAt ?? startedAt) + MAX_DOCUMENT_LIFETIME_MS,
        );
        if (effectiveExpiry <= nowMs) continue;

        if (live && live.doc.status === 'active' && live.doc.sourceRevision >= proj.sourceRevision) {
          // Existing live document is already at or ahead of this source revision: keep firstSeenAt intact.
          const title = normalizeIndexText(live.doc.title ?? proj.title, 120);
          const body = normalizeIndexText(live.doc.body ?? proj.description ?? '', 2000);
          const updated: SearchDocument = {
            ...live.doc,
            title,
            body,
            updatedAt: startedAt,
          };
          const put = docRepo.put(key, updated, { expectedRevision: live.revision });
          if (!put.ok) return put;
          continue;
        }

        // Upsert fresh source projection (skips V16 for already-live revisions; calls upsert for fresh ones).
        const upserted = await upsertSearchDocument(txFromCtx(ctx), ctx, proj, options);
        if (!upserted.ok) {
          // Skip invalid or sticky-removed projections during rebuild without aborting valid documents.
          continue;
        }
      }

      // Expire active documents in scope whose effective expiry has elapsed.
      for (const row of listAllRows(docRepo)) {
        if (row.data.status !== 'active') continue;
        if (input.scope !== 'all' && row.data.listingKind !== input.scope) continue;
        const effectiveExpiry = Math.min(
          Date.parse(row.data.expiresAt),
          Date.parse(row.data.firstSeenAt) + MAX_DOCUMENT_LIFETIME_MS,
        );
        if (effectiveExpiry <= nowMs) {
          removeSearchDocument(ctx.tx, ctx, { authorDid: row.data.authorDid, sourceId: row.data.sourceId }, 'expired');
        }
      }

      const markDone = stateRepo.put(
        'state',
        {
          inProgress: false,
          lastRebuildAt: startedAt,
          lastRebuildId: rebuildId,
          lastScope: input.scope,
        },
        { expectedRevision: markStart.value.revision },
      );
      if (!markDone.ok) return markDone;

      ctx.emit(searchIndexUpdatedEvent, {
        aggregate: { type: 'search_index', id: rebuildId },
        revision: markDone.value.revision,
        payload: {
          documentId: rebuildId,
          sourceKind: 'listing',
          sourceId: rebuildId,
          op: 'rebuilt',
        },
      });

      return ok({ rebuildId, startedAt, status: 'started' as const });
    },
  });

  const setPromotion = defineCommand({
    name: 'discovery.search_document.set_promotion',
    module: MODULE,
    capability: 'discovery.search_document.promote',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      sourceKey: z.strictObject({
        authorDid: decodableDid(),
        sourceId: uuidv7String(),
      }),
      until: timestamp(),
      tier: z.enum(PROMOTION_TIERS),
      dealEnvelope: z.unknown(),
      ackEnvelope: z.unknown(),
    }),
    async handler(ctx, input) {
      const relayAuth = authorizeRelayOperator(ctx, options);
      if (!relayAuth.ok) return relayAuth;
      const relayId = relayAuth.value;

      const key = searchDocumentKey(input.sourceKey.authorDid, input.sourceKey.sourceId);
      const docRepo = ctx.tx.repo(searchDocumentRepo);
      const row = docRepo.get(key);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.data.status !== 'active') return err(appError('CONFLICT_STATE'));

      // Deterministic promotion window bounds: strictly in the future and <= tier max days.
      const nowMs = ctx.clock.now();
      const untilMs = Date.parse(input.until);
      const maxWindowMs = PROMOTION_TIER_DAYS[input.tier] * DAY_MS;
      if (!Number.isFinite(untilMs) || untilMs <= nowMs || untilMs > nowMs + maxWindowMs) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'until', code: 'OUT_OF_RANGE' }] }));
      }

      const promoConfig = options.promotionConfig?.();
      if (!promoConfig || !options.verifyEnvelope || !options.signPromotionStatement) {
        return err(searchIndexErrors.make('DISCOVERY_PROMOTION_CLAIM_NOT_FINAL'));
      }

      let verifiedDeal: VerifiedStatement;
      let verifiedAck: VerifiedStatement;
      try {
        verifiedDeal = await options.verifyEnvelope(structuredClone(input.dealEnvelope));
        verifiedAck = await options.verifyEnvelope(structuredClone(input.ackEnvelope));
      } catch {
        return err(searchIndexErrors.make('DISCOVERY_PROMOTION_CLAIM_NOT_FINAL'));
      }

      if (verifiedDeal.type !== DEAL_STATEMENT_TYPE || verifiedAck.type !== PAYMENT_ACK_STATEMENT_TYPE) {
        return err(searchIndexErrors.make('DISCOVERY_PROMOTION_CLAIM_NOT_FINAL'));
      }

      const deal = parseDealForPromotion(verifiedDeal.payload);
      const ack = parseAckForPromotion(verifiedAck.payload);
      if (!deal || !ack) {
        return err(searchIndexErrors.make('DISCOVERY_PROMOTION_CLAIM_NOT_FINAL'));
      }

      const tierPrice = promoConfig.tiers[input.tier];
      const ackSignerAuthorized =
        verifiedAck.author === deal.payeeDid
        && verifiedAck.author === promoConfig.operatorDid
        && promoConfig.operatorKeys.includes(verifiedAck.author);
      const contextMatches = deal.contextCid === row.data.projectionCid;
      const dealIdMatches = deal.dealId === undefined || ack.dealId === undefined || deal.dealId === ack.dealId;
      const currencyMatches = deal.currency === undefined || deal.currency === tierPrice.currency;
      const amountSufficient = BigInt(deal.amount) >= BigInt(tierPrice.amount);

      if (!ackSignerAuthorized || !contextMatches || !dealIdMatches || !currencyMatches || !amountSufficient) {
        return err(searchIndexErrors.make('DISCOVERY_PROMOTION_CLAIM_NOT_FINAL'));
      }

      const statementPayload: PromotionStatementPayload = {
        relayId,
        publicationId: deal.publicationId,
        statementCid: row.data.projectionCid,
        tier: input.tier,
        activeUntil: input.until,
        state: 'active',
      };

      let promoEnvelope: SignedEnvelope;
      try {
        promoEnvelope = structuredClone(await options.signPromotionStatement(statementPayload));
      } catch {
        return err(appError('DEPENDENCY_UNAVAILABLE'));
      }

      const envAuthor = typeof promoEnvelope['author'] === 'string' ? promoEnvelope['author'] : undefined;
      const signerDid = options.relayAuthor ?? envAuthor;
      if (!signerDid || (options.relayAuthor && envAuthor !== options.relayAuthor)) {
        return err(appError('FORBIDDEN'));
      }

      const nowIso = new Date(nowMs).toISOString();
      const promoRepo = ctx.tx.repo(searchPromotionRepo);
      const existingPromo = promoRepo.get(promoEnvelope.cid);
      if (!existingPromo) {
        const promoSaved = promoRepo.put(
          promoEnvelope.cid,
          {
            authorDid: row.data.authorDid,
            sourceId: row.data.sourceId,
            statementCid: promoEnvelope.cid,
            signerDid,
            state: 'active',
            recordedAt: nowIso,
            envelope: promoEnvelope,
          },
          { expectedRevision: 0 },
        );
        if (!promoSaved.ok) return promoSaved;
      }

      const updated: SearchDocument = {
        ...row.data,
        promotedUntil: input.until,
        promotionClaimId: verifiedAck.cid,
        promotionStatementCid: promoEnvelope.cid,
        promotionRef: {
          publicationId: deal.publicationId,
          statementCid: row.data.projectionCid,
          tier: input.tier,
        },
        updatedAt: nowIso,
      };
      const saved = docRepo.put(key, updated, { expectedRevision: row.revision });
      if (!saved.ok) return saved;

      ctx.emit(searchIndexUpdatedEvent, {
        aggregate: { type: 'search_document', id: updated.id },
        revision: saved.value.revision,
        payload: {
          documentId: updated.id,
          sourceKind: 'listing',
          sourceId: updated.sourceId,
          op: 'upsert',
          listingKind: updated.listingKind,
          categoryId: updated.categoryId,
          geoCell: updated.geoCell,
          authorDid: updated.authorDid,
          origin: updated.origin,
          firstSeenAt: updated.firstSeenAt,
          claimedPublishedAt: updated.claimedPublishedAt,
          promoted: true,
        },
      });

      return ok({
        documentId: updated.id,
        promotedUntil: input.until,
        revision: saved.value.revision,
        promotionStatementCid: promoEnvelope.cid,
      });
    },
  });

  const clearPromotion = defineCommand({
    name: 'discovery.search_document.clear_promotion',
    module: MODULE,
    capability: 'discovery.search_document.promote',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      sourceKey: z.strictObject({
        authorDid: decodableDid(),
        sourceId: uuidv7String(),
      }),
      reason: z.enum(['operator', 'claim_disputed']),
    }),
    async handler(ctx, input) {
      const relayAuth = authorizeRelayOperator(ctx, options);
      if (!relayAuth.ok) return relayAuth;
      const relayId = relayAuth.value;

      const key = searchDocumentKey(input.sourceKey.authorDid, input.sourceKey.sourceId);
      const docRepo = ctx.tx.repo(searchDocumentRepo);
      const row = docRepo.get(key);
      if (!row) return err(appError('NOT_FOUND'));

      if (!options.signPromotionStatement) {
        return err(appError('DEPENDENCY_UNAVAILABLE'));
      }

      const nowIso = new Date(ctx.clock.now()).toISOString();
      const ref = row.data.promotionRef ?? {
        publicationId: row.data.sourceId,
        statementCid: row.data.projectionCid,
        tier: 'boost_7d' as PromotionTier,
      };
      const statementPayload: PromotionStatementPayload = {
        relayId,
        publicationId: ref.publicationId,
        statementCid: ref.statementCid,
        tier: ref.tier,
        activeUntil: row.data.promotedUntil ?? nowIso,
        state: 'withdrawn',
        reason: input.reason,
      };

      let withdrawnEnvelope: SignedEnvelope;
      try {
        withdrawnEnvelope = structuredClone(await options.signPromotionStatement(statementPayload));
      } catch {
        return err(appError('DEPENDENCY_UNAVAILABLE'));
      }

      const envAuthor = typeof withdrawnEnvelope['author'] === 'string' ? withdrawnEnvelope['author'] : undefined;
      const signerDid = options.relayAuthor ?? envAuthor;
      if (!signerDid || (options.relayAuthor && envAuthor !== options.relayAuthor)) {
        return err(appError('FORBIDDEN'));
      }

      const promoRepo = ctx.tx.repo(searchPromotionRepo);
      const existingPromo = promoRepo.get(withdrawnEnvelope.cid);
      if (!existingPromo) {
        const promoSaved = promoRepo.put(
          withdrawnEnvelope.cid,
          {
            authorDid: row.data.authorDid,
            sourceId: row.data.sourceId,
            statementCid: withdrawnEnvelope.cid,
            signerDid,
            state: 'withdrawn',
            reason: input.reason,
            recordedAt: nowIso,
            envelope: withdrawnEnvelope,
          },
          { expectedRevision: 0 },
        );
        if (!promoSaved.ok) return promoSaved;
      }

      const {
        promotedUntil: _pu,
        promotionClaimId: _pc,
        ...rest
      } = row.data;
      const updated: SearchDocument = {
        ...rest,
        promotionStatementCid: withdrawnEnvelope.cid,
        updatedAt: nowIso,
      };
      const saved = docRepo.put(key, updated, { expectedRevision: row.revision });
      if (!saved.ok) return saved;

      ctx.emit(searchIndexUpdatedEvent, {
        aggregate: { type: 'search_document', id: updated.id },
        revision: saved.value.revision,
        payload: {
          documentId: updated.id,
          sourceKind: 'listing',
          sourceId: updated.sourceId,
          op: 'upsert',
          listingKind: updated.listingKind,
          categoryId: updated.categoryId,
          geoCell: updated.geoCell,
          authorDid: updated.authorDid,
          origin: updated.origin,
          firstSeenAt: updated.firstSeenAt,
          claimedPublishedAt: updated.claimedPublishedAt,
          promoted: false,
        },
      });

      return ok({
        documentId: updated.id,
        revision: saved.value.revision,
        promotionStatementCid: withdrawnEnvelope.cid,
      });
    },
  });

  const listPromotions = defineQuery({
    name: 'discovery.search_document.list_promotions',
    module: MODULE,
    capability: 'discovery.search_document.read_promotions',
    surface: 'relay',
    auth: 'public',
    input: z.strictObject({
      authorDid: decodableDid(),
      sourceId: uuidv7String(),
    }),
    handler(ctx, input) {
      if (surface !== 'relay') return err(appError('FORBIDDEN'));
      const nowMs = ctx.clock.now();
      const source = `${input.authorDid}/${input.sourceId}`;
      const page = ctx.tx.repo(searchPromotionRepo).query({ where: { source }, orderBy: 'recordedAt', dir: 'asc', limit: 100 });
      if (!page.ok) return page;
      const items = page.value.items
        .map((r) => r.data)
        .filter((rec) => {
          if (options.relayAuthor && rec.signerDid !== options.relayAuthor) return false;
          if (rec.state === 'withdrawn' && Date.parse(rec.recordedAt) + WITHDRAWN_PROMOTION_RETENTION_MS <= nowMs) {
            return false;
          }
          return true;
        })
        .map((rec) => ({
          envelope: rec.envelope,
          state: rec.state,
          ...(rec.reason ? { reason: rec.reason } : {}),
        }));
      return ok({ items });
    },
  });

  const stats = defineQuery({
    name: 'discovery.search_document.stats',
    module: MODULE,
    capability: 'discovery.search_document.read_stats',
    surface: 'both',
    input: z.strictObject({
      scope: z.enum(INDEX_SCOPES).optional(),
    }),
    handler(ctx, input) {
      const auth = authorizeIndexAdmin(ctx, options);
      if (!auth.ok) return auth;

      const scope = input.scope ?? 'all';
      const docs = listAllRows(ctx.tx.repo(searchDocumentRepo)).map((r) => r.data);
      const stubs = listAllRows(ctx.tx.repo(searchDocStubRepo)).map((r) => r.data);
      const rebuildRow = ctx.tx.repo(searchRebuildStateRepo).get('state');

      const byListingKind: Record<IndexListingKind, number> = {
        sell: 0,
        wanted: 0,
        giveaway: 0,
        service: 0,
        rental: 0,
        auction: 0,
      };
      const byOrigin: Record<IndexOrigin, number> = {
        own: 0,
        fetched: 0,
        imported: 0,
        relay_published: 0,
      };

      let activeCount = 0;
      let removedCount = 0;
      for (const doc of docs) {
        if (scope !== 'all' && doc.listingKind !== scope) continue;
        if (doc.status === 'active') {
          activeCount++;
          byListingKind[doc.listingKind]++;
          byOrigin[doc.origin]++;
        } else if (doc.status === 'removed') {
          removedCount++;
        }
      }

      const nowMs = ctx.clock.now();
      const stubCount = stubs.filter((s) => Date.parse(s.until) > nowMs).length;

      return ok({
        activeCount,
        removedCount,
        stubCount,
        oldestPendingEventAgeMs: 0,
        ...(rebuildRow?.data.lastRebuildAt ? { lastRebuildAt: rebuildRow.data.lastRebuildAt } : {}),
        byListingKind,
        byOrigin,
      });
    },
  });

  const listByCell = defineQuery({
    name: 'discovery.search_document.list_by_cell',
    module: MODULE,
    capability: 'discovery.search_document.read_cell_feed',
    surface: 'relay',
    auth: 'public',
    input: z.strictObject({
      cells4: z.array(z.string().regex(CELL4_RE)).min(1).max(8),
      sinceCursor: z.string().max(1024).optional(),
      limit: z.int().min(1).max(100).default(50),
    }),
    async handler(ctx, input) {
      if (surface !== 'relay') return err(appError('FORBIDDEN'));
      const nowMs = ctx.clock.now();

      let afterKey: string | undefined;
      if (input.sinceCursor !== undefined) {
        const decoded = await decodeFeedCursor(cursorSecret, input.sinceCursor, input.cells4, nowMs);
        if (!decoded.ok) return decoded;
        afterKey = decoded.value;
      }

      const cellSet = new Set(input.cells4);
      const docs = listAllRows(ctx.tx.repo(searchDocumentRepo))
        .map((r) => r.data)
        .filter((doc) => {
          if (doc.status !== 'active') return false;
          if (!cellSet.has(doc.geoCell4)) return false;
          const effectiveExpiry = Math.min(Date.parse(doc.expiresAt), Date.parse(doc.firstSeenAt) + MAX_DOCUMENT_LIFETIME_MS);
          return effectiveExpiry > nowMs;
        })
        .sort((a, b) => {
          if (a.firstSeenAt !== b.firstSeenAt) return a.firstSeenAt < b.firstSeenAt ? -1 : 1;
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        });

      const keyOf = (d: SearchDocument): string => `${d.firstSeenAt}|${d.id}`;
      const filtered = afterKey ? docs.filter((d) => keyOf(d) > afterKey!) : docs;
      const pageDocs = filtered.slice(0, input.limit);
      const hasMore = filtered.length > input.limit;

      const items = pageDocs.map((d) => ({
        projectionCid: d.projectionCid,
        sourceRevision: d.sourceRevision,
        envelope: d.envelope ?? null,
        ...(d.relayReceipt !== undefined ? { relayReceipt: d.relayReceipt } : {}),
      }));

      const lastDoc = pageDocs[pageDocs.length - 1];
      const nextCursor =
        hasMore && lastDoc ? await encodeFeedCursor(cursorSecret, input.cells4, keyOf(lastDoc), nowMs) : undefined;

      return ok({
        items,
        ...(nextCursor !== undefined ? { nextCursor } : {}),
      });
    },
  });

  return {
    rebuild,
    setPromotion,
    clearPromotion,
    listPromotions,
    stats,
    listByCell,
    all: [rebuild, setPromotion, clearPromotion, listPromotions, stats, listByCell] as const,
  };
}

function txFromCtx(ctx: CommandContext): WriteScope {
  return ctx.tx;
}

/** Re-export precision error helper for callers validating coarse cells alongside index operations. */
export { discoveryGeoErrors };
