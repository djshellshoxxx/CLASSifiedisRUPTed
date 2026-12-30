// F01.S01.M03 Listing publication: local policy/spam/risk/consent/alt checks, closed P0 projection, per-relay state & promotions.
import {
  appError, canonicalJson, codePointLength, decodableDid, defineCommand, defineErrors, defineEvent, defineQuery,
  defineRepo, defineSubscriber, err, money, ok, sha256Hex, timestamp, uuidv7, z,
  type AppError, type CommandContext, type QueryContext, type ReadScope, type Result, type StoredRecord, type WriteScope,
} from '@classrup/kernel';
import {
  signerIsAuthor, storedStatementEnvelopeSchema, type ContextTermsPort, type DealPort, type PaymentMethod,
  type StoredStatementEnvelope,
} from '@classrup/commerce';
import { assertPublicCell, type VerifiedStatement } from '@classrup/discovery';
import { classification } from '@classrup/privacy';
import { encodeBase64url, sha256 } from '@classrup/security';
import { listingRepo, type Listing } from '../index.ts';
import { readSellTermsForListing } from '../../listing_types/sell/index.ts';
import { readWantSpecForListing } from '../../listing_types/wanted/index.ts';
import { readGiveawayTermsForListing } from '../../listing_types/giveaway/index.ts';
import { getItemAvailability, hasActiveHoldsOnListing } from '../../inventory/availability/index.ts';
import { contributeVariantsProjection } from '../../inventory/variants/index.ts';

const ENCODER = new TextEncoder();
const DAY_MS = 86_400_000;
const RENEW_WINDOW_MS = 7 * DAY_MS;
const RENEW_STEP_DAYS = 30;
const MAX_RENEWALS = 3;
const MAX_TOTAL_LIFE_DAYS = 120;
const MAX_ACTIVE_PUBLICATIONS = 100;
const CLOCK_SKEW_LIMIT_MS = DAY_MS;
const RECEIPT_WINDOW_MS = 7 * DAY_MS;
const POLICY_REMINDER_GRACE_MS = 7 * DAY_MS;

export const PUBLICATION_RECORD_SCHEMA = 'classrup.bazaar.publication/v1';
export const PUBLIC_LISTING_STATEMENT = 'classrup.bazaar.listing/v1';
export const RELAY_REMOVAL_STATEMENT = 'classrup.federation.relay_removal/v1';
export const MODERATION_REVERSAL_STATEMENT = 'classrup.moderation.reversal/v1';
export const PROMOTION_STATEMENT = 'classrup.bazaar.promotion/v1';

export const publicationErrors = defineErrors({
  BAZAAR_PUBLISH_NOT_ALLOWED: { status: 409, retryable: false },
  BAZAAR_PUBLISH_INCOMPLETE: { status: 422, retryable: false },
  BAZAAR_PUBLISH_BLOCKED: { status: 422, retryable: false },
  BAZAAR_PUBLISH_CONFIRMATION_REQUIRED: { status: 409, retryable: false },
  BAZAAR_PUBLISH_LIMIT: { status: 409, retryable: false },
  BAZAAR_PUBLISH_RENEW_NOT_ALLOWED: { status: 409, retryable: false },
  BAZAAR_PUBLISH_FEDERATION_CONSENT_REQUIRED: { status: 409, retryable: false },
  BAZAAR_PUBLISH_HOLDS_ACTIVE: { status: 409, retryable: false },
  BAZAAR_LISTING_MEDIA_ALT_MISSING: { status: 422, retryable: false },
  BAZAAR_PUBLISH_POLICY_ATTENTION: { status: 409, retryable: false },
  PRIVACY_DELETION_PENDING: { status: 409, retryable: false },
});

const cidSchema = z.string().min(1).max(200);
const didOrPseudoSchema = z.union([decodableDid(), z.string().min(1).max(200).regex(/^(?!did:)/)]);
export const canonicalRelayIdSchema = z.string().regex(/^relay:[a-z2-7]{26}$/);
export const profileRefSchema = z.strictObject({
  publisherId: decodableDid(),
  code: z.string().regex(/^[a-z0-9_-]{2,40}$/),
});
export type ProfileRef = z.output<typeof profileRefSchema>;

export const policyPackRefSchema = z.strictObject({
  publisherId: didOrPseudoSchema,
  packVersion: z.string().min(1).max(64),
  packCid: cidSchema,
});
export type PolicyPackRef = z.output<typeof policyPackRefSchema>;

export const matchedRuleSchema = z.strictObject({
  publisherId: didOrPseudoSchema,
  ruleKey: z.string().min(1).max(128),
  ruleId: z.string().min(1).max(128),
  action: z.enum(['allow', 'allow_with_notice', 'review', 'block']),
  reasonKey: z.string().min(1).max(128),
});
export type MatchedRule = z.output<typeof matchedRuleSchema>;

export const publicationStatusSchema = z.enum([
  'submitted', 'held_for_confirmation', 'active', 'policy_attention', 'frozen', 'blocked', 'withdrawn', 'unpublished', 'ended',
]);
export const policyVerdictSchema = z.enum(['allow', 'allow_with_notice', 'review', 'block']);
export const riskLevelSchema = z.enum(['low', 'medium', 'high']);
export const deliverySyncStateSchema = z.enum(['prepared', 'transport_acknowledged', 'relay_rejected', 'relay_removed']);

export const publicationDeliverySchema = z.strictObject({
  relayId: canonicalRelayIdSchema,
  syncState: deliverySyncStateSchema,
  receiptAt: timestamp().optional(),
  rejectReasonCid: cidSchema.optional(),
  hostingRemoved: z.strictObject({
    reasonCode: z.string().min(1).max(128),
    removalCid: cidSchema,
    statementOfReasons: z.string().max(1000),
  }).optional(),
  clockTrust: z.enum(['trusted', 'untrusted']),
});
export type PublicationDelivery = z.output<typeof publicationDeliverySchema>;

export const promotionTierSchema = z.enum(['boost_7d', 'boost_14d']);
export const promotionStateSchema = z.enum(['requested', 'claimed', 'acknowledged', 'active', 'revoked', 'ended', 'expired']);
export const publicationPromotionSchema = z.strictObject({
  relayId: canonicalRelayIdSchema,
  operatorDid: didOrPseudoSchema,
  tier: promotionTierSchema,
  price: money({ sign: 'positive' }).optional(),
  dealId: z.string().min(1).max(128),
  claimId: z.string().min(1).max(128).optional(),
  state: promotionStateSchema,
  promotionCid: cidSchema.optional(),
  activeUntil: timestamp().optional(),
  revokeReason: z.string().max(512).optional(),
  sellerVerifierFinal: z.boolean().optional(),
});
export type PublicationPromotion = z.output<typeof publicationPromotionSchema>;

export const policyAttentionSchema = z.strictObject({
  since: timestamp(),
  blockedRevision: z.int().min(1),
  matches: z.array(z.strictObject({
    publisherId: didOrPseudoSchema,
    ruleKey: z.string().min(1).max(128),
    ruleId: z.string().min(1).max(128),
    reasonKey: z.string().min(1).max(128),
  })).max(10),
  packsDigest: z.string().regex(/^sha256-[a-f0-9]{64}$/),
  reminderAt: timestamp(),
  remindedAt: timestamp().optional(),
  resolvedAt: timestamp().optional(),
  resolution: z.enum(['edited', 'verdict_cleared', 'owner_unpublished', 'expired']).optional(),
});

export const publicationRecordSchema = z.strictObject({
  listingId: uuidv7(),
  ownerId: didOrPseudoSchema,
  listingRevision: z.int().min(1),
  status: publicationStatusSchema,
  verdict: policyVerdictSchema,
  packs: z.array(policyPackRefSchema).min(1).max(20),
  packsDigest: z.string().regex(/^sha256-[a-f0-9]{64}$/),
  matchedRules: z.array(matchedRuleSchema).max(10).optional(),
  profileRefs: z.array(profileRefSchema).min(1).max(3).optional(),
  riskLevel: riskLevelSchema.optional(),
  acknowledgedNoticeIds: z.array(z.string().min(1).max(128)).max(10).optional(),
  ownerConfirmedAt: timestamp().optional(),
  expiresAt: timestamp(),
  renewals: z.int().min(0).max(MAX_RENEWALS),
  federationOptIn: z.boolean(),
  statementCid: cidSchema.optional(),
  statementSeq: z.int().min(1).optional(),
  deliveries: z.array(publicationDeliverySchema).max(10),
  promotion: publicationPromotionSchema.optional(),
  endReason: z.enum(['owner', 'policy_changed', 'expired', 'closed', 'archived', 'account_deleted']).optional(),
  policyAttention: policyAttentionSchema.optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type PublicationRecord = z.output<typeof publicationRecordSchema>;

export const publicationRecordRepo = defineRepo({
  type: 'bazaar.publication_record',
  schema: publicationRecordSchema,
  indexes: {
    listing: (d) => d.listingId,
    owner: (d) => d.ownerId,
    status: (d) => d.status,
    statement: (d) => d.statementCid ?? null,
  },
});

export const relayNoticeQuarantineRepo = defineRepo({
  type: 'bazaar.relay_notice_quarantine',
  schema: z.strictObject({
    cid: cidSchema.optional(),
    reason: z.enum(['signature_invalid', 'signer_not_relay', 'target_mismatch', 'unknown_relay', 'duplicate']),
    at: timestamp(),
  }),
  indexes: { at: (d) => d.at },
});

export const seenRelayNoticeRepo = defineRepo({
  type: 'bazaar.relay_notice_seen',
  schema: z.strictObject({
    publicationId: uuidv7(),
    type: z.string().min(1).max(128),
    seenAt: timestamp(),
  }),
  indexes: {},
});

export const listingPublishedEvent = defineEvent('bazaar.listing.published', 1, 'P0', z.strictObject({
  listingId: uuidv7(),
  publicationId: uuidv7(),
  ownerId: didOrPseudoSchema,
  kind: z.string().max(32),
  categoryId: uuidv7(),
  regionCell: z.string().max(5),
  listingRevision: z.int().min(1),
  publishedAt: timestamp(),
  expiresAt: timestamp(),
  federationOptIn: z.boolean(),
  barterAcceptable: z.boolean(),
  statementCid: cidSchema,
}));

export const listingUnpublishedEvent = defineEvent('bazaar.listing.unpublished', 1, 'P0', z.strictObject({
  listingId: uuidv7(),
  publicationId: uuidv7(),
  ownerId: didOrPseudoSchema,
  reason: z.enum(['owner', 'policy_changed', 'closed', 'archived', 'account_deleted']),
  tombstoneCid: cidSchema,
}));

export const publicationRenewedEvent = defineEvent('bazaar.publication.renewed', 1, 'P1', z.strictObject({
  listingId: uuidv7(),
  publicationId: uuidv7(),
  listingRevision: z.int().min(1),
  expiresAt: timestamp(),
  renewals: z.int().min(1).max(MAX_RENEWALS),
  statementCid: cidSchema,
  requestedBy: z.enum(['owner', 'expiry_deferral']),
}));

export const publicationPromotionActivatedEvent = defineEvent('bazaar.publication.promotion_activated', 1, 'P1', z.strictObject({
  listingId: uuidv7(),
  publicationId: uuidv7(),
  relayId: canonicalRelayIdSchema,
  tier: promotionTierSchema,
  activeUntil: timestamp(),
  promotionCid: cidSchema,
}));

export const publicationPolicyAttentionEvent = defineEvent('bazaar.publication.policy_attention', 1, 'P1', z.strictObject({
  listingId: uuidv7(),
  publicationId: uuidv7(),
  ownerId: didOrPseudoSchema,
  change: z.enum(['raised', 'reminder', 'resolved']),
  rules: z.array(z.strictObject({
    publisherId: didOrPseudoSchema,
    ruleKey: z.string().max(128),
    reasonKey: z.string().max(128),
  })).max(10),
  packsDigest: z.string().regex(/^sha256-[a-f0-9]{64}$/),
  since: timestamp(),
  reminderAt: timestamp(),
  resolution: z.enum(['edited', 'verdict_cleared', 'owner_unpublished', 'expired']).optional(),
}));

const relayRemovalPayloadSchema = z.strictObject({
  relayId: canonicalRelayIdSchema,
  targetCid: cidSchema,
  reasonCode: z.string().min(1).max(128),
  statementOfReasons: z.string().max(1000),
});

const moderationReversalPayloadSchema = z.strictObject({
  relayId: canonicalRelayIdSchema,
  targetCid: cidSchema,
  removalCid: cidSchema.optional(),
});

const promotionPayloadSchema = z.strictObject({
  relayId: canonicalRelayIdSchema,
  publicationId: uuidv7(),
  statementCid: cidSchema,
  tier: promotionTierSchema,
  activeUntil: timestamp(),
  state: z.enum(['active', 'withdrawn']),
  reason: z.string().max(512).optional(),
});

const prohibitedRuleChangedView = defineEvent('governance.prohibited_rule.changed', 1, 'P0', z.object({ packCid: z.string().max(200).optional() }));
const listingExpiredView = defineEvent('bazaar.listing.expired', 1, 'P0', z.object({ listingId: z.string().max(512), tombstoneCid: z.string().max(200).optional() }));
const paymentClaimedView = defineEvent('commerce.payment.claimed', 1, 'P2', z.object({ dealId: z.string().max(128), claimId: z.string().max(128) }));
const paymentAcknowledgedView = defineEvent('commerce.payment.acknowledged', 1, 'P2', z.object({ dealId: z.string().max(128), claimId: z.string().max(128), payeeId: z.string().max(512).optional(), verificationSource: z.string().max(64).optional() }));
const conflictDetectedView = defineEvent('federation.conflict.detected', 1, 'P2', z.object({ statementClass: z.string().max(64).optional(), candidateCids: z.array(z.string().max(200)).max(100).optional() }));
const conflictResolvedView = defineEvent('federation.conflict.resolved', 1, 'P2', z.object({ decision: z.string().max(64), candidateCids: z.array(z.string().max(200)).max(100).optional() }));

export interface PolicyEvaluationResult {
  readonly verdict: z.output<typeof policyVerdictSchema>;
  readonly packs: readonly PolicyPackRef[];
  readonly packsDigest: string;
  readonly matchedRules: readonly MatchedRule[];
  readonly requiredNoticeIds: readonly string[];
}

export interface PublicStatementPublisherPort {
  publishPublic(tx: WriteScope, req: {
    readonly type: string;
    readonly payload: unknown;
    readonly sourceRecordId: string;
    readonly relayIds: readonly string[];
    readonly federationOptIn: boolean;
  }): Result<{ readonly cid: string; readonly seq: number }, AppError>;
  issueTombstone(tx: WriteScope, req: {
    readonly targetCid: string;
    readonly reason: string;
    readonly relayIds: readonly string[];
  }): Result<{ readonly tombstoneCid: string }, AppError>;
}

export interface PublicationOptions {
  readonly localPrincipal?: () => string;
  readonly publisher?: PublicStatementPublisherPort;
  readonly verifyRelayStatement?: (envelope: unknown) => Promise<VerifiedStatement>;
  readonly pinnedRelayKey?: (relayId: string) => string | undefined;
  readonly evaluatePolicy?: (input: {
    readonly listing: Listing;
    readonly profileRefs?: readonly ProfileRef[];
  }) => Promise<Result<PolicyEvaluationResult, AppError>> | Result<PolicyEvaluationResult, AppError>;
  readonly evaluateSpam?: (input: {
    readonly subjectKey: string;
    readonly targetId: string;
    readonly text: string;
    readonly receivedAt: string;
  }) => Result<{ readonly score: number; readonly degraded?: boolean }, AppError>;
  readonly assessRisk?: (input: {
    readonly draftId: string;
    readonly spamScore: number;
    readonly publicationsLast24h: number;
  }) => Result<{ readonly level: 'low' | 'medium' | 'high' }, AppError>;
  readonly checkFederationConsent?: (tx: ReadScope, relayId: string) => Result<{ readonly granted: boolean }, AppError>;
  readonly assertDeletionNotPending?: (tx: ReadScope) => Result<void, AppError>;
  readonly ownMailboxes?: (tx: ReadScope) => readonly { readonly relayId: string; readonly mailboxId: string }[];
  readonly relayReceipts?: (tx: ReadScope) => readonly { readonly relayId: string; readonly receiptAt: string }[];
  readonly promotionTierConfig?: (relayId: string, tier: 'boost_7d' | 'boost_14d') => {
    readonly operatorDid: string;
    readonly operatorMailboxId: string;
    readonly price: { readonly amount: string; readonly currency: string };
    readonly allowedMethods: readonly PaymentMethod[];
  } | undefined;
  readonly deals?: Pick<DealPort, 'open'>;
}

const LIVE_STATUSES = new Set<PublicationRecord['status']>(['active', 'policy_attention', 'frozen', 'held_for_confirmation']);

function queryAll<T, K extends string>(
  tx: ReadScope,
  repo: { readonly type: string; readonly schema: z.ZodType<T>; readonly slots: Record<K, 1 | 2 | 3 | 4>; readonly indexes: Record<K, (d: T) => string | null | undefined> },
  where?: Partial<Record<K, string>>,
): StoredRecord<T>[] {
  const out: StoredRecord<T>[] = [];
  let cursor: string | undefined;
  do {
    const page = tx.repo(repo).query({ ...(where ? { where } : {}), limit: 500, ...(cursor ? { cursor } : {}) });
    if (!page.ok) throw new Error(`invalid query on ${repo.type}`);
    out.push(...page.value.items);
    cursor = page.value.nextCursor;
  } while (cursor);
  return out;
}

function findLivePublication(tx: ReadScope, listingId: string): StoredRecord<PublicationRecord> | undefined {
  return queryAll(tx, publicationRecordRepo, { listing: listingId }).find(p => LIVE_STATUSES.has(p.data.status));
}

function checkClockSanity(
  nowMs: number,
  receipts: readonly { readonly relayId: string; readonly receiptAt: string }[],
): { readonly ok: boolean; readonly clockWarning: boolean; readonly untrustedRelays: Set<string> } {
  const untrustedRelays = new Set<string>();
  const latestByRelay = new Map<string, number>();
  for (const r of receipts) {
    const ms = Date.parse(r.receiptAt);
    if (Number.isNaN(ms) || nowMs - ms > RECEIPT_WINDOW_MS) continue;
    const prev = latestByRelay.get(r.relayId);
    if (prev === undefined || ms > prev) latestByRelay.set(r.relayId, ms);
  }
  if (latestByRelay.size < 2) return { ok: true, clockWarning: true, untrustedRelays };
  const times = [...latestByRelay.values()].sort((a, b) => a - b);
  const median = times[Math.floor(times.length / 2)]!;
  const trusted: number[] = [];
  for (const [relayId, ms] of latestByRelay) {
    if (ms - median > CLOCK_SKEW_LIMIT_MS) {
      untrustedRelays.add(relayId);
    } else {
      trusted.push(ms);
    }
  }
  if (trusted.length < 2) return { ok: true, clockWarning: true, untrustedRelays };
  trusted.sort((a, b) => a - b);
  const trustedMedian = trusted[Math.floor(trusted.length / 2)]!;
  return { ok: Math.abs(nowMs - trustedMedian) <= CLOCK_SKEW_LIMIT_MS, clockWarning: false, untrustedRelays };
}

/** Build the strictly allowlisted P0 projection payload (classrup.bazaar.listing/v1). Never includes P1-P4 or private fields. */
export function buildPublicListingProjection(
  tx: ReadScope,
  tenantId: string,
  listing: StoredRecord<Listing>,
  params: {
    readonly publishedAt: string;
    readonly expiresAt: string;
    readonly federationOptIn: boolean;
    readonly mailboxes: readonly { readonly relayId: string; readonly mailboxId: string }[];
    readonly nowMs: number;
  },
): Result<Record<string, unknown>, AppError> {
  const d = listing.data;
  const sell = d.kind === 'sell' ? readSellTermsForListing(tx, listing.id)?.data : undefined;
  const want = d.kind === 'wanted' ? readWantSpecForListing(tx, listing.id)?.data : undefined;
  const giveaway = d.kind === 'giveaway' ? readGiveawayTermsForListing(tx, listing.id)?.data : undefined;
  const variants = contributeVariantsProjection(tx, listing.id, params.nowMs);
  const itemStock = getItemAvailability(tx, listing.id, undefined, params.nowMs);
  const inStock = variants.length > 0
    ? variants.some(v => v.inStock)
    : itemStock.item ? itemStock.available > 0 : d.onHand > 0;
  const barterAcceptable = sell?.barterAcceptable ?? want?.barterAcceptable ?? d.barterOptIn;

  const projection: Record<string, unknown> = {
    listingId: listing.id,
    kind: d.kind,
    title: d.title,
    description: d.description,
    categoryId: d.categoryId,
    ...(d.condition ? { condition: d.condition } : {}),
    media: (d.media ?? []).map(m => ({
      ref: m.ref,
      ...(m.alt !== undefined ? { alt: m.alt } : {}),
      ...(m.decorative !== undefined ? { decorative: m.decorative } : {}),
    })),
    tags: [...d.tags],
    locale: d.locale,
    regionCell: d.regionCell,
    ...(d.subtypeRef ? { subtypeRef: d.subtypeRef } : {}),
    tenantId,
    listingRevision: listing.revision,
    publishedAt: params.publishedAt,
    expiresAt: params.expiresAt,
    inStock,
    barterAcceptable,
    mailboxHints: params.mailboxes.slice(0, 3).map(m => ({ relayId: m.relayId, mailboxId: m.mailboxId })),
    federationOptIn: params.federationOptIn,
  };

  if (variants.length > 0) projection['variants'] = variants;
  if (d.kind === 'sell' && sell) {
    projection['sell'] = {
      askingPrice: sell.askingPrice,
      acceptedCurrencies: [...sell.acceptedCurrencies],
      paymentMethods: [...sell.paymentMethods],
      ...(sell.cryptoAssets ? { cryptoAssets: [...sell.cryptoAssets] } : {}),
      negotiable: sell.negotiable,
      pickup: sell.pickup,
      delivery: sell.delivery,
      ...(sell.deliveryNote !== undefined ? { deliveryNote: sell.deliveryNote } : {}),
    };
  } else if (d.kind === 'wanted' && want) {
    projection['want'] = {
      categoryId: want.categoryId,
      keywords: [...want.keywords],
      minCondition: want.minCondition,
      quantityWanted: want.quantityWanted,
      barterAcceptable: want.barterAcceptable,
      ...(want.barterNote !== undefined ? { barterNote: want.barterNote } : {}),
      ...(want.maxDistanceBucket !== undefined ? { maxDistanceBucket: want.maxDistanceBucket } : {}),
      ...(want.neededBy !== undefined ? { neededBy: want.neededBy } : {}),
      ...(want.budgetVisible && want.maxBudget ? { maxBudget: want.maxBudget } : {}),
    };
  } else if (d.kind === 'giveaway' && giveaway) {
    projection['giveaway'] = {
      selectionMode: giveaway.selectionMode,
      queueLimit: giveaway.queueLimit,
      ...(giveaway.closesAt ? { closesAt: giveaway.closesAt } : {}),
    };
  }

  return ok(projection);
}

/** F09.S01.M01 ContextTermsPort for Deal context type `listing_fee` (F01.S01.M03). */
export function createListingFeeContextTermsPort(options: Pick<PublicationOptions, 'promotionTierConfig'> = {}): ContextTermsPort {
  return {
    registeredTypes: () => ['listing_fee'],
    openerRole: () => 'listing_author',
    ownerRole: () => 'listing_author',
    resolveContext(contextRef, contextCid, tx) {
      if (contextRef.type !== 'listing_fee' || !tx) return err(appError('VALIDATION_FAILED'));
      const pub = tx.repo(publicationRecordRepo).get(contextRef.id);
      if (!pub || pub.data.statementCid !== contextCid) return err(appError('NOT_FOUND'));
      return ok({ openerDid: pub.data.ownerId, ownerDid: pub.data.ownerId });
    },
    verify(contextRef, contextCid, parties, obligations, tx) {
      if (contextRef.type !== 'listing_fee' || !tx) return err(appError('VALIDATION_FAILED'));
      const pub = tx.repo(publicationRecordRepo).get(contextRef.id);
      if (!pub || pub.data.statementCid !== contextCid || !pub.data.promotion) return err(appError('NOT_FOUND'));
      const promo = pub.data.promotion;
      const tierCfg = options.promotionTierConfig?.(promo.relayId, promo.tier);
      const expectedPayee = tierCfg?.operatorDid ?? promo.operatorDid;
      const expectedPrice = tierCfg?.price ?? promo.price;
      const payerOk = parties.some(p => p.did === pub.data.ownerId && p.role === 'payer');
      const payeeOk = parties.some(p => p.did === expectedPayee && p.role === 'payee');
      if (!payerOk || !payeeOk || obligations.length !== 1) return err(appError('VALIDATION_FAILED'));
      const ob = obligations[0]!;
      if (ob.payerId !== pub.data.ownerId || ob.payeeId !== expectedPayee || ob.purpose !== 'listing_fee') {
        return err(appError('VALIDATION_FAILED'));
      }
      if (expectedPrice && (ob.amount.amount !== expectedPrice.amount || ob.amount.currency !== expectedPrice.currency)) {
        return err(appError('VALIDATION_FAILED'));
      }
      return ok(undefined);
    },
  };
}

export function publicationDefinitions(options: PublicationOptions = {}) {
  const me = (ctx: CommandContext | QueryContext): string | undefined =>
    options.localPrincipal?.() ?? (ctx.actor.kind === 'user' ? ctx.actor.id : undefined);

  async function defaultPolicyEval(listing: Listing, profileRefs?: readonly ProfileRef[]): Promise<Result<PolicyEvaluationResult, AppError>> {
    if (options.evaluatePolicy) return options.evaluatePolicy({ listing, ...(profileRefs ? { profileRefs } : {}) });
    const packs: PolicyPackRef[] = [{
      publisherId: listing.ownerId,
      packVersion: '1.0.0',
      packCid: 'sha256-default-local-pack',
    }];
    const packsDigest = `sha256-${await sha256Hex(canonicalJson(packs))}`;
    return ok({ verdict: 'allow', packs, packsDigest, matchedRules: [], requiredNoticeIds: [] });
  }

  function runPrePublishChecks(ctx: CommandContext, listing: StoredRecord<Listing>, relayIds: readonly string[]): Result<void, AppError> {
    if (options.assertDeletionNotPending) {
      const delCheck = options.assertDeletionNotPending(ctx.tx);
      if (!delCheck.ok) return err(publicationErrors.make('PRIVACY_DELETION_PENDING'));
    }
    const missingFields: string[] = [];
    if (codePointLength(listing.data.title) < 3) missingFields.push('title');
    if (codePointLength(listing.data.description) < 10) missingFields.push('description');
    if (!listing.data.regionCell) missingFields.push('regionCell');
    if (listing.data.kind === 'sell' && !readSellTermsForListing(ctx.tx, listing.id)) missingFields.push('sellTerms');
    if (listing.data.kind === 'wanted' && !readWantSpecForListing(ctx.tx, listing.id)) missingFields.push('wantSpec');
    if (listing.data.kind === 'giveaway' && !readGiveawayTermsForListing(ctx.tx, listing.id)) missingFields.push('giveawayTerms');
    if (missingFields.length > 0) {
      return err(publicationErrors.make('BAZAAR_PUBLISH_INCOMPLETE', { params: { fields: missingFields } }));
    }

    // V18: every photo has alt text or decorative true
    const missingAlt: number[] = [];
    (listing.data.media ?? []).forEach((m, idx) => {
      if (!m.decorative && (!m.alt || codePointLength(m.alt) === 0)) missingAlt.push(idx);
    });
    if (missingAlt.length > 0) {
      return err(publicationErrors.make('BAZAAR_LISTING_MEDIA_ALT_MISSING', { params: { mediaIndexes: missingAlt } }));
    }

    // V14: assertPublicCell on regionCell
    const cellCheck = assertPublicCell(listing.data.regionCell!);
    if (!cellCheck.ok) return cellCheck;

    // V13: federation_publish consent for every destination relay
    if (options.checkFederationConsent) {
      for (const relayId of relayIds) {
        const consentRes = options.checkFederationConsent(ctx.tx, relayId);
        if (!consentRes.ok) return consentRes;
        if (!consentRes.value.granted) {
          return err(publicationErrors.make('BAZAAR_PUBLISH_FEDERATION_CONSENT_REQUIRED', { params: { relayId } }));
        }
      }
    }
    return ok(undefined);
  }

  function publishProjectionStatement(
    ctx: CommandContext,
    listing: StoredRecord<Listing>,
    payload: Record<string, unknown>,
    relayIds: readonly string[],
    federationOptIn: boolean,
  ): Result<{ readonly cid: string; readonly seq: number }, AppError> {
    if (options.publisher) {
      return options.publisher.publishPublic(ctx.tx, {
        type: PUBLIC_LISTING_STATEMENT,
        payload,
        sourceRecordId: listing.id,
        relayIds,
        federationOptIn,
      });
    }
    const cid = `sha256-${encodeBase64url(sha256(ENCODER.encode(canonicalJson(payload))))}`;
    return ok({ cid, seq: listing.revision });
  }

  function issueTombstoneStatement(
    ctx: CommandContext,
    targetCid: string,
    reason: string,
    relayIds: readonly string[],
  ): Result<{ readonly tombstoneCid: string }, AppError> {
    if (options.publisher) {
      return options.publisher.issueTombstone(ctx.tx, { targetCid, reason, relayIds });
    }
    const tombstoneCid = `sha256-${encodeBase64url(sha256(ENCODER.encode(canonicalJson({ targetCid, reason }))))}`;
    return ok({ tombstoneCid });
  }

  const publish = defineCommand({
    name: 'bazaar.publication.publish',
    module: 'F01.S01.M03',
    capability: 'bazaar.publication.publish',
    idempotent: true,
    input: z.strictObject({
      listingId: uuidv7(),
      expectedRevision: z.int().min(1),
      relayIds: z.array(canonicalRelayIdSchema).min(1).max(10),
      expiresInDays: z.int().min(1).max(90).default(30),
      federationOptIn: z.boolean().default(false),
      acknowledgedNoticeIds: z.array(z.string().min(1).max(128)).max(10).default([]),
      profileRefs: z.array(profileRefSchema).min(1).max(3).optional(),
      confirmedRules: z.array(z.strictObject({ publisherId: decodableDid(), ruleKey: z.string().min(1).max(128) })).max(10).optional(),
      confirmedRisk: z.boolean().optional(),
    }).refine(d => new Set(d.relayIds).size === d.relayIds.length, { path: ['relayIds'], message: 'Duplicate relayIds.' })
      .refine(d => !d.profileRefs || new Set(d.profileRefs.map(p => `${p.publisherId}:${p.code}`)).size === d.profileRefs.length, { path: ['profileRefs'], message: 'Duplicate profileRefs.' }),
    async handler(ctx, input): Promise<Result<{
      readonly publicationId: string;
      readonly status: 'held_for_confirmation' | 'active';
      readonly verdict: z.output<typeof policyVerdictSchema>;
      readonly riskLevel: 'low' | 'medium' | 'high';
      readonly matchedRules?: MatchedRule[];
      readonly packsDigest: string;
      readonly statementCid?: string;
      readonly statementSeq?: number;
      readonly deliveries: PublicationDelivery[];
      readonly skippedRelays: string[];
      readonly clockWarning?: boolean;
    }, AppError>> {
      const ownerId = me(ctx);
      if (ctx.actor.kind !== 'user' || !ownerId) return err(appError('FORBIDDEN'));
      const listing = ctx.tx.repo(listingRepo).get(input.listingId);
      if (!listing || listing.data.ownerId !== ownerId) return err(appError('NOT_FOUND'));
      if (listing.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: listing.revision } }));
      }

      const live = findLivePublication(ctx.tx, listing.id);
      const isRepublishInPlace = listing.data.status === 'published' && live && (live.data.status === 'active' || live.data.status === 'policy_attention');

      // V21: policy_attention blocks re-publication of the unchanged revision
      if (live?.data.status === 'policy_attention' && live.data.policyAttention && listing.revision <= live.data.policyAttention.blockedRevision) {
        return err(publicationErrors.make('BAZAAR_PUBLISH_POLICY_ATTENTION', {
          params: { rules: live.data.policyAttention.matches, reminderAt: live.data.policyAttention.reminderAt },
        }));
      }

      // V01: check listing status & drop removed relays into skippedRelays
      const allowedStatus = ['draft', 'unpublished', 'expired'].includes(listing.data.status)
        || (isRepublishInPlace && listing.revision > live.data.listingRevision);
      if (!allowedStatus) return err(publicationErrors.make('BAZAAR_PUBLISH_NOT_ALLOWED'));

      const removedRelays = new Set(
        queryAll(ctx.tx, publicationRecordRepo, { listing: listing.id })
          .flatMap(p => p.data.deliveries.filter(d => d.hostingRemoved !== undefined).map(d => d.relayId)),
      );
      const skippedRelays = input.relayIds.filter(r => removedRelays.has(r));
      const activeRelays = input.relayIds.filter(r => !removedRelays.has(r));
      if (activeRelays.length === 0) return err(publicationErrors.make('BAZAAR_PUBLISH_NOT_ALLOWED'));

      const preCheck = runPrePublishChecks(ctx, listing, activeRelays);
      if (!preCheck.ok) return preCheck;

      // V09: active publication limit
      if (!isRepublishInPlace) {
        const activeCount = queryAll(ctx.tx, publicationRecordRepo, { owner: ownerId })
          .filter(p => p.data.status === 'active' || p.data.status === 'policy_attention').length;
        if (activeCount >= MAX_ACTIVE_PUBLICATIONS) return err(publicationErrors.make('BAZAAR_PUBLISH_LIMIT'));
      }

      // V10: clock sanity
      const now = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const clockCheck = checkClockSanity(now, options.relayReceipts?.(ctx.tx) ?? []);
      if (!clockCheck.ok) return err(appError('PRECONDITION_FAILED'));

      // V04/V05: policy evaluation
      const policyRes = await defaultPolicyEval(listing.data, input.profileRefs);
      if (!policyRes.ok) return policyRes;
      const policy = policyRes.value;
      const missingNotices = policy.requiredNoticeIds.filter(id => !input.acknowledgedNoticeIds.includes(id));
      if (missingNotices.length > 0) {
        return err(publicationErrors.make('BAZAAR_PUBLISH_BLOCKED', { params: { requiredNoticeIds: missingNotices } }));
      }

      // V12/V20: spam & risk
      let spamScore = 0;
      let spamDegraded = false;
      if (options.evaluateSpam) {
        const spamRes = options.evaluateSpam({
          subjectKey: ownerId,
          targetId: listing.id,
          text: `${listing.data.title}\n${listing.data.description}`,
          receivedAt: nowIso,
        });
        if (!spamRes.ok) return spamRes;
        spamScore = spamRes.value.score;
        spamDegraded = Boolean(spamRes.value.degraded);
      }
      let riskLevel: 'low' | 'medium' | 'high' = spamDegraded ? 'medium' : 'low';
      if (options.assessRisk) {
        const recent24h = queryAll(ctx.tx, publicationRecordRepo, { owner: ownerId })
          .filter(p => Date.parse(p.data.createdAt) > now - DAY_MS).length;
        const riskRes = options.assessRisk({ draftId: listing.id, spamScore, publicationsLast24h: recent24h });
        if (!riskRes.ok) return riskRes;
        if (riskRes.value.level === 'high' || (riskRes.value.level === 'medium' && riskLevel === 'low')) {
          riskLevel = riskRes.value.level;
        }
      }

      const expiresAt = new Date(now + input.expiresInDays * DAY_MS).toISOString();
      const deliveries: PublicationDelivery[] = activeRelays.map(relayId => ({
        relayId,
        syncState: 'prepared',
        clockTrust: clockCheck.untrustedRelays.has(relayId) ? 'untrusted' : 'trusted',
      }));

      if (policy.verdict === 'block') {
        const pubId = ctx.ids.next();
        ctx.tx.repo(publicationRecordRepo).put(pubId, {
          listingId: input.listingId,
          ownerId,
          listingRevision: listing.revision,
          status: 'blocked',
          verdict: policy.verdict,
          packs: [...policy.packs],
          packsDigest: policy.packsDigest,
          ...(policy.matchedRules.length ? { matchedRules: [...policy.matchedRules] } : {}),
          ...(input.profileRefs ? { profileRefs: [...input.profileRefs] } : {}),
          riskLevel,
          ...(input.acknowledgedNoticeIds.length ? { acknowledgedNoticeIds: [...input.acknowledgedNoticeIds] } : {}),
          expiresAt,
          renewals: 0,
          federationOptIn: input.federationOptIn,
          deliveries: [],
          createdAt: nowIso,
          updatedAt: nowIso,
        }, { expectedRevision: 0 });
        return err(publicationErrors.make('BAZAAR_PUBLISH_BLOCKED', {
          params: { rules: policy.matchedRules.map(r => ({ publisherId: r.publisherId, ruleKey: r.ruleKey })), reasonKeys: policy.matchedRules.map(r => r.reasonKey) },
        }));
      }

      const reviewRules = policy.matchedRules.filter(r => r.action === 'review');
      const needsReviewConfirm = policy.verdict === 'review' || reviewRules.length > 0;
      const needsRiskConfirm = riskLevel === 'medium' || riskLevel === 'high';
      const confirmedSet = new Set((input.confirmedRules ?? []).map(r => `${r.publisherId}:${r.ruleKey}`));
      const allRulesConfirmed = !needsReviewConfirm || reviewRules.every(r => confirmedSet.has(`${r.publisherId}:${r.ruleKey}`));
      const riskConfirmed = !needsRiskConfirm || input.confirmedRisk === true;

      if (needsReviewConfirm || needsRiskConfirm) {
        if (isRepublishInPlace) {
          if (!allRulesConfirmed || !riskConfirmed) {
            return err(publicationErrors.make('BAZAAR_PUBLISH_CONFIRMATION_REQUIRED'));
          }
        } else {
          const pubId = ctx.ids.next();
          const held = ctx.tx.repo(publicationRecordRepo).put(pubId, {
            listingId: input.listingId,
            ownerId,
            listingRevision: listing.revision,
            status: 'held_for_confirmation',
            verdict: policy.verdict,
            packs: [...policy.packs],
            packsDigest: policy.packsDigest,
            ...(policy.matchedRules.length ? { matchedRules: [...policy.matchedRules] } : {}),
            ...(input.profileRefs ? { profileRefs: [...input.profileRefs] } : {}),
            riskLevel,
            ...(input.acknowledgedNoticeIds.length ? { acknowledgedNoticeIds: [...input.acknowledgedNoticeIds] } : {}),
            expiresAt,
            renewals: 0,
            federationOptIn: input.federationOptIn,
            deliveries,
            createdAt: nowIso,
            updatedAt: nowIso,
          }, { expectedRevision: 0 });
          if (!held.ok) return held;
          return ok({
            publicationId: pubId,
            status: 'held_for_confirmation' as const,
            verdict: policy.verdict,
            riskLevel,
            ...(policy.matchedRules.length ? { matchedRules: [...policy.matchedRules] } : {}),
            packsDigest: policy.packsDigest,
            deliveries,
            skippedRelays,
            ...(clockCheck.clockWarning ? { clockWarning: true } : {}),
          });
        }
      }

      const mailboxes = options.ownMailboxes?.(ctx.tx) ?? [];
      const projection = buildPublicListingProjection(ctx.tx, ctx.tenantId, listing, {
        publishedAt: nowIso,
        expiresAt,
        federationOptIn: input.federationOptIn,
        mailboxes,
        nowMs: now,
      });
      if (!projection.ok) return projection;
      const published = publishProjectionStatement(ctx, listing, projection.value, activeRelays, input.federationOptIn);
      if (!published.ok) return published;

      const publicationId = isRepublishInPlace ? live.id : ctx.ids.next();
      const wasPolicyAttention = isRepublishInPlace && live.data.status === 'policy_attention';
      const resolvedAttention = wasPolicyAttention && live.data.policyAttention
        ? { ...live.data.policyAttention, resolvedAt: nowIso, resolution: 'edited' as const }
        : undefined;

      const savedPub = ctx.tx.repo(publicationRecordRepo).put(publicationId, {
        listingId: input.listingId,
        ownerId,
        listingRevision: listing.revision,
        status: 'active',
        verdict: policy.verdict,
        packs: [...policy.packs],
        packsDigest: policy.packsDigest,
        ...(policy.matchedRules.length ? { matchedRules: [...policy.matchedRules] } : {}),
        ...(input.profileRefs ? { profileRefs: [...input.profileRefs] } : {}),
        riskLevel,
        ...(input.acknowledgedNoticeIds.length ? { acknowledgedNoticeIds: [...input.acknowledgedNoticeIds] } : {}),
        ...(needsReviewConfirm || needsRiskConfirm ? { ownerConfirmedAt: nowIso } : {}),
        expiresAt,
        renewals: isRepublishInPlace ? live.data.renewals : 0,
        federationOptIn: input.federationOptIn,
        statementCid: published.value.cid,
        statementSeq: published.value.seq,
        deliveries,
        ...(isRepublishInPlace && live.data.promotion ? { promotion: live.data.promotion } : {}),
        ...(resolvedAttention ? { policyAttention: resolvedAttention } : {}),
        createdAt: isRepublishInPlace ? live.data.createdAt : nowIso,
        updatedAt: nowIso,
      }, { expectedRevision: isRepublishInPlace ? live.revision : 0 });
      if (!savedPub.ok) return savedPub;

      const savedListing = ctx.tx.repo(listingRepo).put(listing.id, {
        ...listing.data,
        status: 'published',
        currentPublicationId: uuidv7().parse(publicationId),
        publishedAt: listing.data.publishedAt ?? nowIso,
        expiresAt,
        publicationCid: published.value.cid,
      }, { expectedRevision: listing.revision });
      if (!savedListing.ok) return savedListing;

      ctx.emit(listingPublishedEvent, {
        aggregate: { type: 'publication', id: publicationId },
        revision: savedPub.value.revision,
        payload: {
          listingId: input.listingId,
          publicationId: uuidv7().parse(publicationId),
          ownerId,
          kind: listing.data.kind,
          categoryId: listing.data.categoryId,
          regionCell: listing.data.regionCell!,
          listingRevision: listing.revision,
          publishedAt: nowIso,
          expiresAt,
          federationOptIn: input.federationOptIn,
          barterAcceptable: Boolean(projection.value['barterAcceptable']),
          statementCid: published.value.cid,
        },
      });
      if (resolvedAttention) {
        ctx.emit(publicationPolicyAttentionEvent, {
          aggregate: { type: 'publication', id: publicationId },
          revision: savedPub.value.revision,
          payload: {
            listingId: input.listingId,
            publicationId: uuidv7().parse(publicationId),
            ownerId,
            change: 'resolved',
            rules: resolvedAttention.matches.map(m => ({ publisherId: m.publisherId, ruleKey: m.ruleKey, reasonKey: m.reasonKey })),
            packsDigest: resolvedAttention.packsDigest,
            since: resolvedAttention.since,
            reminderAt: resolvedAttention.reminderAt,
            resolution: 'edited',
          },
        });
      }

      return ok({
        publicationId,
        status: 'active' as const,
        verdict: policy.verdict,
        riskLevel,
        ...(policy.matchedRules.length ? { matchedRules: [...policy.matchedRules] } : {}),
        packsDigest: policy.packsDigest,
        statementCid: published.value.cid,
        statementSeq: published.value.seq,
        deliveries,
        skippedRelays,
        ...(clockCheck.clockWarning ? { clockWarning: true } : {}),
      });
    },
  });

  const confirm = defineCommand({
    name: 'bazaar.publication.confirm',
    module: 'F01.S01.M03',
    capability: 'bazaar.publication.confirm',
    idempotent: true,
    input: z.strictObject({
      publicationId: uuidv7(),
      expectedRevision: z.int().min(1),
      confirmedRules: z.array(z.strictObject({ publisherId: decodableDid(), ruleKey: z.string().min(1).max(128) })).max(10).default([]),
      confirmedRisk: z.boolean().optional(),
    }),
    handler(ctx, input) {
      const ownerId = me(ctx);
      if (ctx.actor.kind !== 'user' || !ownerId) return err(appError('FORBIDDEN'));
      if (options.assertDeletionNotPending && !options.assertDeletionNotPending(ctx.tx).ok) {
        return err(publicationErrors.make('PRIVACY_DELETION_PENDING'));
      }
      const pub = ctx.tx.repo(publicationRecordRepo).get(input.publicationId);
      if (!pub || pub.data.ownerId !== ownerId) return err(appError('NOT_FOUND'));
      if (pub.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: pub.revision } }));
      }
      if (pub.data.status !== 'held_for_confirmation') return err(appError('CONFLICT_STATE'));
      const now = ctx.clock.now();
      if (Date.parse(pub.data.createdAt) + 7 * DAY_MS <= now) return err(appError('EXPIRED'));

      const reviewRules = (pub.data.matchedRules ?? []).filter(r => r.action === 'review');
      const confirmedSet = new Set(input.confirmedRules.map(r => `${r.publisherId}:${r.ruleKey}`));
      if (!reviewRules.every(r => confirmedSet.has(`${r.publisherId}:${r.ruleKey}`))) {
        return err(publicationErrors.make('BAZAAR_PUBLISH_CONFIRMATION_REQUIRED'));
      }
      if ((pub.data.riskLevel === 'medium' || pub.data.riskLevel === 'high') && input.confirmedRisk !== true) {
        return err(publicationErrors.make('BAZAAR_PUBLISH_CONFIRMATION_REQUIRED'));
      }

      const listing = ctx.tx.repo(listingRepo).get(pub.data.listingId);
      if (!listing || listing.data.ownerId !== ownerId) return err(appError('NOT_FOUND'));

      const nowIso = ctx.clock.iso();
      const relayIds = pub.data.deliveries.map(d => d.relayId);
      const projection = buildPublicListingProjection(ctx.tx, ctx.tenantId, listing, {
        publishedAt: nowIso,
        expiresAt: pub.data.expiresAt,
        federationOptIn: pub.data.federationOptIn,
        mailboxes: options.ownMailboxes?.(ctx.tx) ?? [],
        nowMs: now,
      });
      if (!projection.ok) return projection;
      const published = publishProjectionStatement(ctx, listing, projection.value, relayIds, pub.data.federationOptIn);
      if (!published.ok) return published;

      const savedPub = ctx.tx.repo(publicationRecordRepo).put(pub.id, {
        ...pub.data,
        status: 'active',
        ownerConfirmedAt: nowIso,
        statementCid: published.value.cid,
        statementSeq: published.value.seq,
        updatedAt: nowIso,
      }, { expectedRevision: input.expectedRevision });
      if (!savedPub.ok) return savedPub;

      const savedListing = ctx.tx.repo(listingRepo).put(listing.id, {
        ...listing.data,
        status: 'published',
        currentPublicationId: input.publicationId,
        publishedAt: listing.data.publishedAt ?? nowIso,
        expiresAt: pub.data.expiresAt,
        publicationCid: published.value.cid,
      }, { expectedRevision: listing.revision });
      if (!savedListing.ok) return savedListing;

      ctx.emit(listingPublishedEvent, {
        aggregate: { type: 'publication', id: pub.id },
        revision: savedPub.value.revision,
        payload: {
          listingId: pub.data.listingId,
          publicationId: input.publicationId,
          ownerId,
          kind: listing.data.kind,
          categoryId: listing.data.categoryId,
          regionCell: listing.data.regionCell!,
          listingRevision: listing.revision,
          publishedAt: nowIso,
          expiresAt: pub.data.expiresAt,
          federationOptIn: pub.data.federationOptIn,
          barterAcceptable: Boolean(projection.value['barterAcceptable']),
          statementCid: published.value.cid,
        },
      });
      return ok({ publicationId: pub.id, status: 'active' as const, statementCid: published.value.cid });
    },
  });

  const unpublish = defineCommand({
    name: 'bazaar.publication.unpublish',
    module: 'F01.S01.M03',
    capability: 'bazaar.publication.unpublish',
    idempotent: true,
    input: z.strictObject({
      publicationId: uuidv7(),
      expectedRevision: z.int().min(1),
      confirmHolds: z.boolean().default(false),
    }),
    handler(ctx, input) {
      const ownerId = me(ctx);
      if (ctx.actor.kind !== 'user' || !ownerId) return err(appError('FORBIDDEN'));
      const pub = ctx.tx.repo(publicationRecordRepo).get(input.publicationId);
      if (!pub || pub.data.ownerId !== ownerId) return err(appError('NOT_FOUND'));
      if (pub.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: pub.revision } }));
      }
      if (pub.data.status !== 'active' && pub.data.status !== 'policy_attention') return err(appError('CONFLICT_STATE'));

      const activeHolds = hasActiveHoldsOnListing(ctx.tx, pub.data.listingId, ctx.clock.now());
      if (activeHolds > 0 && !input.confirmHolds) {
        return err(publicationErrors.make('BAZAAR_PUBLISH_HOLDS_ACTIVE', { params: { activeHolds } }));
      }

      const endReason = pub.data.status === 'policy_attention' ? 'policy_changed' as const : 'owner' as const;
      const targetCid = pub.data.statementCid ?? pub.id;
      const tomb = issueTombstoneStatement(ctx, targetCid, 'owner_withdrawn', pub.data.deliveries.map(d => d.relayId));
      if (!tomb.ok) return tomb;

      const nowIso = ctx.clock.iso();
      const resolvedAttention = pub.data.status === 'policy_attention' && pub.data.policyAttention
        ? { ...pub.data.policyAttention, resolvedAt: nowIso, resolution: 'owner_unpublished' as const }
        : pub.data.policyAttention;

      const savedPub = ctx.tx.repo(publicationRecordRepo).put(pub.id, {
        ...pub.data,
        status: 'unpublished',
        endReason,
        ...(resolvedAttention ? { policyAttention: resolvedAttention } : {}),
        ...(pub.data.promotion?.state === 'active' ? { promotion: { ...pub.data.promotion, state: 'ended' } } : {}),
        updatedAt: nowIso,
      }, { expectedRevision: input.expectedRevision });
      if (!savedPub.ok) return savedPub;

      const listing = ctx.tx.repo(listingRepo).get(pub.data.listingId);
      if (listing && listing.data.status === 'published') {
        const { expiresAt: _exp, ...rest } = listing.data;
        const savedListing = ctx.tx.repo(listingRepo).put(listing.id, { ...rest, status: 'unpublished' }, { expectedRevision: listing.revision });
        if (!savedListing.ok) return savedListing;
      }

      ctx.emit(listingUnpublishedEvent, {
        aggregate: { type: 'publication', id: pub.id },
        revision: savedPub.value.revision,
        payload: {
          listingId: pub.data.listingId,
          publicationId: input.publicationId,
          ownerId,
          reason: endReason,
          tombstoneCid: tomb.value.tombstoneCid,
        },
      });
      if (pub.data.status === 'policy_attention' && resolvedAttention) {
        ctx.emit(publicationPolicyAttentionEvent, {
          aggregate: { type: 'publication', id: pub.id },
          revision: savedPub.value.revision,
          payload: {
            listingId: pub.data.listingId,
            publicationId: input.publicationId,
            ownerId,
            change: 'resolved',
            rules: resolvedAttention.matches.map(m => ({ publisherId: m.publisherId, ruleKey: m.ruleKey, reasonKey: m.reasonKey })),
            packsDigest: resolvedAttention.packsDigest,
            since: resolvedAttention.since,
            reminderAt: resolvedAttention.reminderAt,
            resolution: 'owner_unpublished',
          },
        });
      }
      return ok({ publicationId: pub.id, status: 'unpublished' as const, tombstoneCid: tomb.value.tombstoneCid, activeHolds });
    },
  });

  const end = defineCommand({
    name: 'bazaar.publication.end',
    module: 'F01.S01.M03',
    capability: 'bazaar.publication.end',
    idempotent: true,
    input: z.strictObject({
      listingId: uuidv7(),
      reason: z.enum(['closed', 'archived', 'account_deleted', 'expired']),
    }),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user' && ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));
      const listing = ctx.tx.repo(listingRepo).get(input.listingId);
      if (!listing) return err(appError('NOT_FOUND'));
      if (ctx.actor.kind === 'user' && listing.data.ownerId !== ctx.actor.id) return err(appError('NOT_FOUND'));

      const live = findLivePublication(ctx.tx, listing.id);
      if (!live) return ok({ ended: false });
      if (live.data.status === 'held_for_confirmation') {
        const saved = ctx.tx.repo(publicationRecordRepo).put(
          live.id,
          { ...live.data, status: 'withdrawn', endReason: input.reason, updatedAt: ctx.clock.iso() },
          { expectedRevision: live.revision },
        );
        return saved.ok ? ok({ publicationId: live.id, ended: true }) : saved;
      }

      const tombReason = input.reason === 'expired'
        ? 'listing_expired'
        : input.reason === 'account_deleted'
          ? 'account_deleted'
          : 'owner_withdrawn';
      const tomb = issueTombstoneStatement(ctx, live.data.statementCid ?? live.id, tombReason, live.data.deliveries.map(d => d.relayId));
      if (!tomb.ok) return tomb;

      const nowIso = ctx.clock.iso();
      const nextStatus: PublicationRecord['status'] = input.reason === 'expired' ? 'ended' : 'unpublished';
      const resolvedAttention = live.data.status === 'policy_attention' && live.data.policyAttention
        ? { ...live.data.policyAttention, resolvedAt: nowIso, resolution: input.reason === 'expired' ? 'expired' as const : 'owner_unpublished' as const }
        : live.data.policyAttention;

      const saved = ctx.tx.repo(publicationRecordRepo).put(live.id, {
        ...live.data,
        status: nextStatus,
        endReason: input.reason,
        ...(resolvedAttention ? { policyAttention: resolvedAttention } : {}),
        ...(live.data.promotion?.state === 'active' ? { promotion: { ...live.data.promotion, state: 'ended' } } : {}),
        updatedAt: nowIso,
      }, { expectedRevision: live.revision });
      if (!saved.ok) return saved;

      if (input.reason !== 'expired') {
        ctx.emit(listingUnpublishedEvent, {
          aggregate: { type: 'publication', id: live.id },
          revision: saved.value.revision,
          payload: {
            listingId: input.listingId,
            publicationId: uuidv7().parse(live.id),
            ownerId: live.data.ownerId,
            reason: input.reason,
            tombstoneCid: tomb.value.tombstoneCid,
          },
        });
      }
      return ok({ publicationId: live.id, ended: true, tombstoneCid: tomb.value.tombstoneCid });
    },
  });

  const renew = defineCommand({
    name: 'bazaar.publication.renew',
    module: 'F01.S01.M03',
    capability: 'bazaar.publication.renew',
    idempotent: true,
    input: z.strictObject({
      publicationId: uuidv7(),
      expectedRevision: z.int().min(1),
      requestedBy: z.enum(['owner', 'expiry_deferral']).default('owner'),
    }),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user' && ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));
      if (options.assertDeletionNotPending && !options.assertDeletionNotPending(ctx.tx).ok) {
        return err(publicationErrors.make('PRIVACY_DELETION_PENDING'));
      }
      const pub = ctx.tx.repo(publicationRecordRepo).get(input.publicationId);
      if (!pub) return err(appError('NOT_FOUND'));
      if (ctx.actor.kind === 'user' && pub.data.ownerId !== ctx.actor.id) return err(appError('NOT_FOUND'));
      if (pub.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: pub.revision } }));
      }
      if (pub.data.status === 'policy_attention') {
        return err(publicationErrors.make('BAZAAR_PUBLISH_POLICY_ATTENTION', {
          params: { rules: pub.data.policyAttention?.matches ?? [], reminderAt: pub.data.policyAttention?.reminderAt },
        }));
      }
      if (pub.data.status !== 'active') return err(appError('CONFLICT_STATE'));

      const now = ctx.clock.now();
      const clockCheck = checkClockSanity(now, options.relayReceipts?.(ctx.tx) ?? []);
      if (!clockCheck.ok) return err(appError('PRECONDITION_FAILED'));

      const expiresMs = Date.parse(pub.data.expiresAt);
      const createdMs = Date.parse(pub.data.createdAt);
      const inWindow = input.requestedBy === 'expiry_deferral' || (expiresMs - now <= RENEW_WINDOW_MS);
      const nextExpiresMs = Math.max(expiresMs, now) + RENEW_STEP_DAYS * DAY_MS;
      if (!inWindow || pub.data.renewals >= MAX_RENEWALS || nextExpiresMs - createdMs > MAX_TOTAL_LIFE_DAYS * DAY_MS) {
        return err(publicationErrors.make('BAZAAR_PUBLISH_RENEW_NOT_ALLOWED'));
      }

      const listing = ctx.tx.repo(listingRepo).get(pub.data.listingId);
      if (!listing) return err(appError('NOT_FOUND'));

      const nowIso = ctx.clock.iso();
      const nextExpiresIso = new Date(nextExpiresMs).toISOString();
      const relayIds = pub.data.deliveries.filter(d => !d.hostingRemoved).map(d => d.relayId);
      const projection = buildPublicListingProjection(ctx.tx, ctx.tenantId, listing, {
        publishedAt: listing.data.publishedAt ?? pub.data.createdAt,
        expiresAt: nextExpiresIso,
        federationOptIn: pub.data.federationOptIn,
        mailboxes: options.ownMailboxes?.(ctx.tx) ?? [],
        nowMs: now,
      });
      if (!projection.ok) return projection;
      const published = publishProjectionStatement(ctx, listing, projection.value, relayIds, pub.data.federationOptIn);
      if (!published.ok) return published;

      const renewals = pub.data.renewals + 1;
      const savedPub = ctx.tx.repo(publicationRecordRepo).put(pub.id, {
        ...pub.data,
        expiresAt: nextExpiresIso,
        renewals,
        statementCid: published.value.cid,
        statementSeq: published.value.seq,
        updatedAt: nowIso,
      }, { expectedRevision: input.expectedRevision });
      if (!savedPub.ok) return savedPub;

      if (listing.data.status === 'published') {
        const savedListing = ctx.tx.repo(listingRepo).put(
          listing.id,
          { ...listing.data, expiresAt: nextExpiresIso, publicationCid: published.value.cid },
          { expectedRevision: listing.revision },
        );
        if (!savedListing.ok) return savedListing;
      }

      ctx.emit(publicationRenewedEvent, {
        aggregate: { type: 'publication', id: pub.id },
        revision: savedPub.value.revision,
        payload: {
          listingId: pub.data.listingId,
          publicationId: input.publicationId,
          listingRevision: pub.data.listingRevision,
          expiresAt: nextExpiresIso,
          renewals,
          statementCid: published.value.cid,
          requestedBy: input.requestedBy,
        },
      });
      return ok({ publicationId: pub.id, expiresAt: nextExpiresIso, renewals, statementCid: published.value.cid });
    },
  });

  const attachPromotion = defineCommand({
    name: 'bazaar.publication.attach_promotion',
    module: 'F01.S01.M03',
    capability: 'bazaar.publication.promote',
    idempotent: true,
    input: z.strictObject({
      publicationId: uuidv7(),
      relayId: canonicalRelayIdSchema,
      tier: promotionTierSchema,
      price: money({ sign: 'positive' }),
      operatorDid: decodableDid(),
    }),
    async handler(ctx, input) {
      const ownerId = me(ctx);
      if (ctx.actor.kind !== 'user' || !ownerId) return err(appError('FORBIDDEN'));
      const pub = ctx.tx.repo(publicationRecordRepo).get(input.publicationId);
      if (!pub || pub.data.ownerId !== ownerId) return err(appError('NOT_FOUND'));
      if (pub.data.status !== 'active' || !pub.data.statementCid) return err(appError('CONFLICT_STATE'));
      if (!pub.data.deliveries.some(d => d.relayId === input.relayId && !d.hostingRemoved)) {
        return err(appError('VALIDATION_FAILED'));
      }
      if (pub.data.promotion && ['requested', 'claimed', 'acknowledged', 'active'].includes(pub.data.promotion.state)) {
        return err(appError('CONFLICT_STATE'));
      }

      const tierCfg = options.promotionTierConfig?.(input.relayId, input.tier);
      if (tierCfg && (tierCfg.operatorDid !== input.operatorDid || tierCfg.price.amount !== input.price.amount || tierCfg.price.currency !== input.price.currency)) {
        return err(appError('VALIDATION_FAILED'));
      }

      let dealId: string;
      if (options.deals) {
        const opened = await options.deals.open(ctx, {
          contextRef: { type: 'listing_fee', id: pub.id },
          contextCid: pub.data.statementCid,
          parties: [
            { did: ownerId, role: 'payer' },
            { did: input.operatorDid, role: 'payee' },
          ],
          obligations: [{
            obligationId: 'o1',
            payerId: ownerId,
            payeeId: input.operatorDid,
            amount: input.price,
            purpose: 'listing_fee',
            allowedMethods: [...(tierCfg?.allowedMethods ?? ['crypto', 'external'])],
          }],
          recipients: [{ did: input.operatorDid, mailboxId: tierCfg?.operatorMailboxId ?? input.operatorDid }],
          expiresInDays: 14,
        });
        if (!opened.ok) return opened;
        dealId = opened.value.dealId;
      } else {
        dealId = ctx.ids.next();
      }

      const saved = ctx.tx.repo(publicationRecordRepo).put(pub.id, {
        ...pub.data,
        promotion: {
          relayId: input.relayId,
          operatorDid: input.operatorDid,
          tier: input.tier,
          price: input.price,
          dealId,
          state: 'requested',
        },
        updatedAt: ctx.clock.iso(),
      }, { expectedRevision: pub.revision });
      if (!saved.ok) return saved;
      return ok({ publicationId: pub.id, promotion: { state: 'requested' as const, dealId } });
    },
  });

  const receiveRelayNotice = defineCommand({
    name: 'bazaar.publication.receive_relay_notice',
    module: 'F01.S01.M03',
    capability: 'bazaar.publication.receive_relay_notice',
    idempotent: true,
    input: z.strictObject({
      envelope: z.unknown(),
      provenance: z.strictObject({
        relayId: canonicalRelayIdSchema.optional(),
        receivedAt: timestamp().optional(),
      }).optional(),
    }),
    async handler(ctx, input): Promise<Result<{
      readonly publicationId?: string;
      readonly accepted: boolean;
      readonly effect?: 'hosting_removed' | 'hosting_restored' | 'promotion_active' | 'promotion_withdrawn';
      readonly quarantineReason?: 'signature_invalid' | 'signer_not_relay' | 'target_mismatch' | 'unknown_relay' | 'duplicate';
    }, AppError>> {
      const ownerId = me(ctx);
      if (!ownerId) return err(appError('FORBIDDEN'));
      const parsedEnv = storedStatementEnvelopeSchema.safeParse(input.envelope);
      if (!parsedEnv.success) return err(appError('VALIDATION_FAILED'));
      const envelope: StoredStatementEnvelope = parsedEnv.data;

      if (envelope.type !== RELAY_REMOVAL_STATEMENT && envelope.type !== MODERATION_REVERSAL_STATEMENT && envelope.type !== PROMOTION_STATEMENT) {
        return err(appError('UNSUPPORTED_SCHEMA_VERSION'));
      }
      const nowIso = ctx.clock.iso();
      if (ctx.tx.repo(seenRelayNoticeRepo).get(envelope.cid)) {
        return ok({ accepted: false, quarantineReason: 'duplicate' as const });
      }
      if (!options.verifyRelayStatement) return err(appError('DEPENDENCY_UNAVAILABLE'));
      let verified: VerifiedStatement | undefined;
      try { verified = await options.verifyRelayStatement(structuredClone(input.envelope)); } catch { verified = undefined; }
      if (!verified || verified.cid !== envelope.cid || verified.author !== envelope.author || verified.type !== envelope.type || !signerIsAuthor(envelope)) {
        ctx.tx.repo(relayNoticeQuarantineRepo).put(ctx.ids.next(), { cid: envelope.cid, reason: 'signature_invalid', at: nowIso }, { expectedRevision: 0 });
        return ok({ accepted: false, quarantineReason: 'signature_invalid' as const });
      }

      if (envelope.type === RELAY_REMOVAL_STATEMENT) {
        const parsed = relayRemovalPayloadSchema.safeParse(envelope.payload);
        if (!parsed.success) return err(appError('VALIDATION_FAILED'));
        const { relayId, targetCid, reasonCode, statementOfReasons } = parsed.data;
        const pinnedKey = options.pinnedRelayKey?.(relayId);
        if (options.pinnedRelayKey && !pinnedKey) {
          ctx.tx.repo(relayNoticeQuarantineRepo).put(ctx.ids.next(), { cid: envelope.cid, reason: 'unknown_relay', at: nowIso }, { expectedRevision: 0 });
          return ok({ accepted: false, quarantineReason: 'unknown_relay' as const });
        }
        if (pinnedKey && pinnedKey !== envelope.author) {
          ctx.tx.repo(relayNoticeQuarantineRepo).put(ctx.ids.next(), { cid: envelope.cid, reason: 'signer_not_relay', at: nowIso }, { expectedRevision: 0 });
          return ok({ accepted: false, quarantineReason: 'signer_not_relay' as const });
        }
        const pub = queryAll(ctx.tx, publicationRecordRepo, { statement: targetCid }).find(p => p.data.ownerId === ownerId);
        if (!pub || !pub.data.deliveries.some(d => d.relayId === relayId)) {
          ctx.tx.repo(relayNoticeQuarantineRepo).put(ctx.ids.next(), { cid: envelope.cid, reason: 'target_mismatch', at: nowIso }, { expectedRevision: 0 });
          return ok({ accepted: false, quarantineReason: 'target_mismatch' as const });
        }
        const deliveries = pub.data.deliveries.map(d =>
          d.relayId === relayId
            ? { ...d, syncState: 'relay_removed' as const, hostingRemoved: { reasonCode, removalCid: envelope.cid, statementOfReasons } }
            : d,
        );
        ctx.tx.repo(seenRelayNoticeRepo).put(envelope.cid, { publicationId: uuidv7().parse(pub.id), type: envelope.type, seenAt: nowIso }, { expectedRevision: 0 });
        const saved = ctx.tx.repo(publicationRecordRepo).put(pub.id, { ...pub.data, deliveries, updatedAt: nowIso }, { expectedRevision: pub.revision });
        return saved.ok ? ok({ publicationId: pub.id, accepted: true, effect: 'hosting_removed' as const }) : saved;
      }

      if (envelope.type === MODERATION_REVERSAL_STATEMENT) {
        const parsed = moderationReversalPayloadSchema.safeParse(envelope.payload);
        if (!parsed.success) return err(appError('VALIDATION_FAILED'));
        const { relayId, targetCid } = parsed.data;
        const pinnedKey = options.pinnedRelayKey?.(relayId);
        if (options.pinnedRelayKey && !pinnedKey) {
          ctx.tx.repo(relayNoticeQuarantineRepo).put(ctx.ids.next(), { cid: envelope.cid, reason: 'unknown_relay', at: nowIso }, { expectedRevision: 0 });
          return ok({ accepted: false, quarantineReason: 'unknown_relay' as const });
        }
        if (pinnedKey && pinnedKey !== envelope.author) {
          ctx.tx.repo(relayNoticeQuarantineRepo).put(ctx.ids.next(), { cid: envelope.cid, reason: 'signer_not_relay', at: nowIso }, { expectedRevision: 0 });
          return ok({ accepted: false, quarantineReason: 'signer_not_relay' as const });
        }
        const pub = queryAll(ctx.tx, publicationRecordRepo, { statement: targetCid }).find(p => p.data.ownerId === ownerId);
        if (!pub || !pub.data.deliveries.some(d => d.relayId === relayId)) {
          ctx.tx.repo(relayNoticeQuarantineRepo).put(ctx.ids.next(), { cid: envelope.cid, reason: 'target_mismatch', at: nowIso }, { expectedRevision: 0 });
          return ok({ accepted: false, quarantineReason: 'target_mismatch' as const });
        }
        const deliveries = pub.data.deliveries.map(d => {
          if (d.relayId !== relayId) return d;
          const { hostingRemoved: _removed, ...rest } = d;
          return { ...rest, syncState: 'transport_acknowledged' as const };
        });
        ctx.tx.repo(seenRelayNoticeRepo).put(envelope.cid, { publicationId: uuidv7().parse(pub.id), type: envelope.type, seenAt: nowIso }, { expectedRevision: 0 });
        const saved = ctx.tx.repo(publicationRecordRepo).put(pub.id, { ...pub.data, deliveries, updatedAt: nowIso }, { expectedRevision: pub.revision });
        return saved.ok ? ok({ publicationId: pub.id, accepted: true, effect: 'hosting_restored' as const }) : saved;
      }

      const parsed = promotionPayloadSchema.safeParse(envelope.payload);
      if (!parsed.success) return err(appError('VALIDATION_FAILED'));
      const promo = parsed.data;
      const pinnedKey = options.pinnedRelayKey?.(promo.relayId);
      if (options.pinnedRelayKey && !pinnedKey) {
        ctx.tx.repo(relayNoticeQuarantineRepo).put(ctx.ids.next(), { cid: envelope.cid, reason: 'unknown_relay', at: nowIso }, { expectedRevision: 0 });
        return ok({ accepted: false, quarantineReason: 'unknown_relay' as const });
      }
      if (pinnedKey && pinnedKey !== envelope.author) {
        ctx.tx.repo(relayNoticeQuarantineRepo).put(ctx.ids.next(), { cid: envelope.cid, reason: 'signer_not_relay', at: nowIso }, { expectedRevision: 0 });
        return ok({ accepted: false, quarantineReason: 'signer_not_relay' as const });
      }
      const pub = ctx.tx.repo(publicationRecordRepo).get(promo.publicationId);
      if (!pub || pub.data.ownerId !== ownerId || pub.data.statementCid !== promo.statementCid || !pub.data.promotion || pub.data.promotion.relayId !== promo.relayId) {
        ctx.tx.repo(relayNoticeQuarantineRepo).put(ctx.ids.next(), { cid: envelope.cid, reason: 'target_mismatch', at: nowIso }, { expectedRevision: 0 });
        return ok({ accepted: false, quarantineReason: 'target_mismatch' as const });
      }
      ctx.tx.repo(seenRelayNoticeRepo).put(envelope.cid, { publicationId: uuidv7().parse(pub.id), type: envelope.type, seenAt: nowIso }, { expectedRevision: 0 });

      if (promo.state === 'active') {
        const nextPromo: PublicationPromotion = {
          ...pub.data.promotion,
          state: 'active',
          promotionCid: envelope.cid,
          activeUntil: promo.activeUntil,
        };
        const saved = ctx.tx.repo(publicationRecordRepo).put(pub.id, { ...pub.data, promotion: nextPromo, updatedAt: nowIso }, { expectedRevision: pub.revision });
        if (!saved.ok) return saved;
        ctx.emit(publicationPromotionActivatedEvent, {
          aggregate: { type: 'publication', id: pub.id },
          revision: saved.value.revision,
          payload: {
            listingId: pub.data.listingId,
            publicationId: uuidv7().parse(pub.id),
            relayId: promo.relayId,
            tier: promo.tier,
            activeUntil: promo.activeUntil,
            promotionCid: envelope.cid,
          },
        });
        return ok({ publicationId: pub.id, accepted: true, effect: 'promotion_active' as const });
      }

      const nextPromo: PublicationPromotion = {
        ...pub.data.promotion,
        state: 'revoked',
        ...(promo.reason ? { revokeReason: promo.reason } : {}),
      };
      const saved = ctx.tx.repo(publicationRecordRepo).put(pub.id, { ...pub.data, promotion: nextPromo, updatedAt: nowIso }, { expectedRevision: pub.revision });
      return saved.ok ? ok({ publicationId: pub.id, accepted: true, effect: 'promotion_withdrawn' as const }) : saved;
    },
  });

  const get = defineQuery({
    name: 'bazaar.publication.get',
    module: 'F01.S01.M03',
    capability: 'bazaar.publication.read',
    input: z.strictObject({ publicationId: uuidv7() }),
    handler(ctx, input) {
      const ownerId = me(ctx);
      if (ctx.actor.kind !== 'user' || !ownerId) return err(appError('FORBIDDEN'));
      const publication = ctx.tx.repo(publicationRecordRepo).get(input.publicationId);
      if (!publication || publication.data.ownerId !== ownerId) return err(appError('NOT_FOUND'));
      return ok({ publication });
    },
  });

  const listMine = defineQuery({
    name: 'bazaar.publication.list_mine',
    module: 'F01.S01.M03',
    capability: 'bazaar.publication.read',
    input: z.strictObject({
      status: publicationStatusSchema.optional(),
      cursor: z.string().regex(/^\d{1,9}$/).optional(),
      limit: z.int().min(1).max(50).default(50),
    }),
    handler(ctx, input) {
      const ownerId = me(ctx);
      if (ctx.actor.kind !== 'user' || !ownerId) return err(appError('FORBIDDEN'));
      const where: Partial<Record<'owner' | 'status', string>> = { owner: ownerId };
      if (input.status) where.status = input.status;
      const rows = queryAll(ctx.tx, publicationRecordRepo, where)
        .sort((a, b) => Date.parse(b.data.updatedAt) - Date.parse(a.data.updatedAt) || b.id.localeCompare(a.id));
      const from = Number(input.cursor ?? 0);
      const items = rows.slice(from, from + input.limit);
      return ok({ items, ...(from + input.limit < rows.length ? { nextCursor: String(from + input.limit) } : {}) });
    },
  });

  const previewPolicy = defineQuery({
    name: 'bazaar.publication.preview_policy',
    module: 'F01.S01.M03',
    capability: 'bazaar.publication.read',
    input: z.strictObject({
      listingId: uuidv7(),
      profileRefs: z.array(profileRefSchema).min(1).max(3).optional(),
    }).refine(d => !d.profileRefs || new Set(d.profileRefs.map(p => `${p.publisherId}:${p.code}`)).size === d.profileRefs.length, { path: ['profileRefs'], message: 'Duplicate profileRefs.' }),
    async handler(ctx, input) {
      const ownerId = me(ctx);
      if (ctx.actor.kind !== 'user' || !ownerId) return err(appError('FORBIDDEN'));
      const listing = ctx.tx.repo(listingRepo).get(input.listingId);
      if (!listing || listing.data.ownerId !== ownerId) return err(appError('NOT_FOUND'));

      const policyRes = await defaultPolicyEval(listing.data, input.profileRefs);
      if (!policyRes.ok) return policyRes;
      const policy = policyRes.value;

      const now = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      let spamScore = 0;
      let spamDegraded = false;
      if (options.evaluateSpam) {
        const s = options.evaluateSpam({ subjectKey: ownerId, targetId: listing.id, text: `${listing.data.title}\n${listing.data.description}`, receivedAt: nowIso });
        if (s.ok) { spamScore = s.value.score; spamDegraded = Boolean(s.value.degraded); }
      }
      let riskLevel: 'low' | 'medium' | 'high' = spamDegraded ? 'medium' : 'low';
      if (options.assessRisk) {
        const recent24h = queryAll(ctx.tx, publicationRecordRepo, { owner: ownerId })
          .filter(p => Date.parse(p.data.createdAt) > now - DAY_MS).length;
        const r = options.assessRisk({ draftId: listing.id, spamScore, publicationsLast24h: recent24h });
        if (r.ok && (r.value.level === 'high' || (r.value.level === 'medium' && riskLevel === 'low'))) {
          riskLevel = r.value.level;
        }
      }

      const projectionPreview = buildPublicListingProjection(ctx.tx, ctx.tenantId, listing, {
        publishedAt: nowIso,
        expiresAt: new Date(now + 30 * DAY_MS).toISOString(),
        federationOptIn: false,
        mailboxes: options.ownMailboxes?.(ctx.tx) ?? [],
        nowMs: now,
      });
      return ok({
        verdict: policy.verdict,
        riskLevel,
        matchedRules: [...policy.matchedRules],
        requiredNoticeIds: [...policy.requiredNoticeIds],
        packs: [...policy.packs],
        packsDigest: policy.packsDigest,
        projectionPreview: projectionPreview.ok ? projectionPreview.value : null,
      });
    },
  });

  const onProhibitedRuleChanged = defineSubscriber({
    name: 'bazaar.publication.policy_reevaluate',
    module: 'F01.S01.M03',
    events: [prohibitedRuleChangedView],
    async handler(ctx) {
      const candidates = [
        ...queryAll(ctx.tx, publicationRecordRepo, { status: 'active' }),
        ...queryAll(ctx.tx, publicationRecordRepo, { status: 'policy_attention' }),
      ];
      const now = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      for (const pub of candidates) {
        const listing = ctx.tx.repo(listingRepo).get(pub.data.listingId);
        if (!listing) continue;
        const evalRes = await defaultPolicyEval(listing.data, pub.data.profileRefs);
        if (!evalRes.ok) continue;
        const blocked = evalRes.value.verdict === 'block';
        if (pub.data.status === 'active' && blocked) {
          const reminderAt = new Date(now + POLICY_REMINDER_GRACE_MS).toISOString();
          const matches = evalRes.value.matchedRules.map(m => ({ publisherId: m.publisherId, ruleKey: m.ruleKey, ruleId: m.ruleId, reasonKey: m.reasonKey }));
          const saved = ctx.tx.repo(publicationRecordRepo).put(pub.id, {
            ...pub.data,
            status: 'policy_attention',
            policyAttention: {
              since: nowIso,
              blockedRevision: pub.data.listingRevision,
              matches,
              packsDigest: evalRes.value.packsDigest,
              reminderAt,
            },
            updatedAt: nowIso,
          }, { expectedRevision: pub.revision });
          if (!saved.ok) return saved;
          ctx.emit(publicationPolicyAttentionEvent, {
            aggregate: { type: 'publication', id: pub.id },
            revision: saved.value.revision,
            payload: {
              listingId: pub.data.listingId,
              publicationId: uuidv7().parse(pub.id),
              ownerId: pub.data.ownerId,
              change: 'raised',
              rules: matches.map(m => ({ publisherId: m.publisherId, ruleKey: m.ruleKey, reasonKey: m.reasonKey })),
              packsDigest: evalRes.value.packsDigest,
              since: nowIso,
              reminderAt,
            },
          });
        } else if (pub.data.status === 'policy_attention' && !blocked && pub.data.policyAttention) {
          const resolved = { ...pub.data.policyAttention, resolvedAt: nowIso, resolution: 'verdict_cleared' as const };
          const saved = ctx.tx.repo(publicationRecordRepo).put(pub.id, {
            ...pub.data,
            status: 'active',
            policyAttention: resolved,
            updatedAt: nowIso,
          }, { expectedRevision: pub.revision });
          if (!saved.ok) return saved;
          ctx.emit(publicationPolicyAttentionEvent, {
            aggregate: { type: 'publication', id: pub.id },
            revision: saved.value.revision,
            payload: {
              listingId: pub.data.listingId,
              publicationId: uuidv7().parse(pub.id),
              ownerId: pub.data.ownerId,
              change: 'resolved',
              rules: resolved.matches.map(m => ({ publisherId: m.publisherId, ruleKey: m.ruleKey, reasonKey: m.reasonKey })),
              packsDigest: resolved.packsDigest,
              since: resolved.since,
              reminderAt: resolved.reminderAt,
              resolution: 'verdict_cleared',
            },
          });
        }
      }
      return ok(undefined);
    },
  });

  const onListingExpired = defineSubscriber({
    name: 'bazaar.publication.listing_expired',
    module: 'F01.S01.M03',
    events: [listingExpiredView],
    async handler(ctx, event) {
      const live = findLivePublication(ctx.tx, event.payload.listingId);
      if (!live || (live.data.status !== 'active' && live.data.status !== 'policy_attention')) return ok(undefined);
      const localCtx: CommandContext = { ...ctx, actor: { kind: 'system', id: 'bazaar.publication', roles: ['system'] }, commandId: ctx.causationId, expectedRevision: undefined };
      const res = await end.handler(localCtx, { listingId: uuidv7().parse(event.payload.listingId), reason: 'expired' });
      return res.ok ? ok(undefined) : res;
    },
  });

  const onPaymentClaimed = defineSubscriber({
    name: 'bazaar.publication.payment_claimed',
    module: 'F01.S01.M03',
    events: [paymentClaimedView],
    handler(ctx, event) {
      const pubs = queryAll(ctx.tx, publicationRecordRepo).filter(p => p.data.promotion?.dealId === event.payload.dealId && p.data.promotion.state === 'requested');
      for (const pub of pubs) {
        const saved = ctx.tx.repo(publicationRecordRepo).put(pub.id, {
          ...pub.data,
          promotion: { ...pub.data.promotion!, claimId: event.payload.claimId, state: 'claimed' },
          updatedAt: ctx.clock.iso(),
        }, { expectedRevision: pub.revision });
        if (!saved.ok) return saved;
      }
      return ok(undefined);
    },
  });

  const onPaymentAcknowledged = defineSubscriber({
    name: 'bazaar.publication.payment_acknowledged',
    module: 'F01.S01.M03',
    events: [paymentAcknowledgedView],
    handler(ctx, event) {
      const pubs = queryAll(ctx.tx, publicationRecordRepo).filter(p => p.data.promotion?.dealId === event.payload.dealId && p.data.promotion.state === 'claimed');
      for (const pub of pubs) {
        if (event.payload.payeeId && event.payload.payeeId !== pub.data.promotion!.operatorDid) continue;
        if (event.payload.verificationSource && event.payload.verificationSource !== 'counterparty' && event.payload.verificationSource !== 'chain') continue;
        const saved = ctx.tx.repo(publicationRecordRepo).put(pub.id, {
          ...pub.data,
          promotion: { ...pub.data.promotion!, state: 'acknowledged' },
          updatedAt: ctx.clock.iso(),
        }, { expectedRevision: pub.revision });
        if (!saved.ok) return saved;
      }
      return ok(undefined);
    },
  });

  const onConflictDetected = defineSubscriber({
    name: 'bazaar.publication.conflict_detected',
    module: 'F01.S01.M03',
    events: [conflictDetectedView],
    handler(ctx, event) {
      const cids = new Set(event.payload.candidateCids ?? []);
      const active = queryAll(ctx.tx, publicationRecordRepo, { status: 'active' }).filter(p => p.data.statementCid && cids.has(p.data.statementCid));
      for (const pub of active) {
        const saved = ctx.tx.repo(publicationRecordRepo).put(pub.id, { ...pub.data, status: 'frozen', updatedAt: ctx.clock.iso() }, { expectedRevision: pub.revision });
        if (!saved.ok) return saved;
      }
      return ok(undefined);
    },
  });

  const onConflictResolved = defineSubscriber({
    name: 'bazaar.publication.conflict_resolved',
    module: 'F01.S01.M03',
    events: [conflictResolvedView],
    handler(ctx, event) {
      const cids = new Set(event.payload.candidateCids ?? []);
      const frozen = queryAll(ctx.tx, publicationRecordRepo, { status: 'frozen' }).filter(p => !cids.size || (p.data.statementCid && cids.has(p.data.statementCid)));
      for (const pub of frozen) {
        const nextStatus: PublicationRecord['status'] = event.payload.decision === 'drop_all' ? 'unpublished' : 'active';
        const saved = ctx.tx.repo(publicationRecordRepo).put(pub.id, { ...pub.data, status: nextStatus, updatedAt: ctx.clock.iso() }, { expectedRevision: pub.revision });
        if (!saved.ok) return saved;
      }
      return ok(undefined);
    },
  });

  const subscribers = [
    onProhibitedRuleChanged, onListingExpired, onPaymentClaimed, onPaymentAcknowledged,
    onConflictDetected, onConflictResolved,
  ] as const;

  return {
    publish, confirm, unpublish, end, renew, attachPromotion, receiveRelayNotice,
    get, listMine, previewPolicy, subscribers,
    all: [
      publish, confirm, unpublish, end, renew, attachPromotion, receiveRelayNotice,
      get, listMine, previewPolicy, ...subscribers,
    ] as const,
  };
}

const PUBLICATION_CLASSIFICATION: classification.ClassificationMap = {
  schema: PUBLICATION_RECORD_SCHEMA,
  fields: Object.fromEntries(classification.fieldPathsOfZod(publicationRecordSchema).map((path) => [path, { class: 'P1' as const }])),
};
try { classification.registerClassification(PUBLICATION_CLASSIFICATION); } catch { /* already registered */ }
