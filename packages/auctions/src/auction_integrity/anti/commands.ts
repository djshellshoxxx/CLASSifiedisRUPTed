// F04.S02.M01 Anti-shill controls: 3 commands, 2 queries, 12 subscribers, and in-process sibling helpers (PS-036).
import {
  appError,
  defineCommand,
  defineQuery,
  defineSubscriber,
  err,
  ok,
  parseIso,
  type AppError,
  type CommandContext,
  type ConsumerContext,
  type MetricsRegistry,
  type QueryContext,
  type ReadScope,
  type Result,
} from '@classrup/kernel';
import {
  AUCTION_MAX_EXTENSION_MS,
  auctionRepo,
  type AuctionData,
} from '../../auction_lifecycle/reserve/index.ts';
import {
  ANTI_MODULE_ID,
  CAP_SHILL_ALLOW_PAIR,
  CAP_SHILL_CHECK,
  CAP_SHILL_READ_PUBLIC,
  CAP_SHILL_READ_REVIEW,
  CAP_SHILL_SCORE,
  DEFAULT_POLICY_CONTROLS,
  DEFAULT_POLICY_LIMITS,
  SHILL_DETERMINISTIC_SCORE,
  SHILL_SCORING_VERSION,
  SHILL_WINDOW_MS,
  type ShillReason,
} from './constants.ts';
import {
  ANTI_PORTS,
  type HostPolicyConfigPort,
  type HostRegistrationLinkPort,
  type IdentityLinkagePort,
  type ShillAlertPort,
} from './ports.ts';
import { computeShillScoreV1, evaluateDeterministicLinkage, shillCheckMachine } from './scoring.ts';
import {
  allowPairInput,
  allowPairOutput,
  antiAttestationAddedView,
  antiAttestationRevokedView,
  antiAuctionClosedView,
  antiAuctionScheduledView,
  antiAuctionWonView,
  antiBidOutbidView,
  antiBidPlacedView,
  antiBidRetractedView,
  antiDeletionCompletedView,
  antiPortableDocPublishedView,
  antiReviewClosedView,
  antiReviewOpenedView,
  getPolicyInput,
  getPolicyOutput,
  listForReviewInput,
  listForReviewOutput,
  shillActivityRepo,
  shillAllowListRepo,
  shillCheckInput,
  shillCheckOutput,
  shillCheckRepo,
  shillLinkageCacheRepo,
  shillScoreInput,
  shillScoreOutput,
  shillSuspectedEvent,
  type ShillCheckData,
  type ShillLinkageCacheData,
} from './schema.ts';

function isModeratorOrOperator(actor: CommandContext['actor'] | QueryContext['actor']): boolean {
  if (actor.kind === 'anonymous') return false;
  return actor.kind === 'system' || actor.roles.includes('moderator') || actor.roles.includes('operator');
}

function isOperator(actor: CommandContext['actor']): boolean {
  if (actor.kind === 'anonymous') return false;
  return actor.kind === 'system' || actor.roles.includes('operator');
}

/**
 * In-process synchronous eligibility evaluation called by F04.S01.M02 inside the bid transaction.
 * Allowed checks (without staleness) write no ShillCheck record; denials and linkage_stale flags do.
 */
export function evaluateShillEligibility(
  ctx: Pick<CommandContext, 'tenantId' | 'tx' | 'ports' | 'clock' | 'ids' | 'log' | 'correlationId'>,
  input: { readonly auctionId: string; readonly bidderId: string },
): Result<{ readonly verdict: 'allow' | 'deny'; readonly checkId?: string; readonly flags?: ('linkage_stale')[] }, AppError> {
  const auctionRow = ctx.tx.repo(auctionRepo).get(input.auctionId);
  if (!auctionRow) return err(appError('NOT_FOUND'));
  const auction = auctionRow.data;

  const linkagePort = ctx.ports[ANTI_PORTS.identityLinkage] as IdentityLinkagePort | undefined;
  const hostRegPort = ctx.ports[ANTI_PORTS.hostRegistration] as HostRegistrationLinkPort | undefined;
  const metrics = ctx.ports[ANTI_PORTS.metrics] as MetricsRegistry | undefined;
  const alerts = ctx.ports[ANTI_PORTS.alerts] as ShillAlertPort | undefined;
  const nowIso = ctx.clock.iso();

  const evalRes = evaluateDeterministicLinkage({
    scope: ctx.tx,
    auctionId: auction.id,
    sellerId: auction.sellerId,
    bidderId: input.bidderId,
    auctionScheduledAtIso: auction.createdAt,
    nowIso,
    ...(linkagePort ? { linkagePort } : {}),
    ...(hostRegPort ? { hostRegistrationPort: hostRegPort } : {}),
    applyAllowList: true,
  });

  if (evalRes.denied) {
    const checkId = ctx.ids.next();
    const record: ShillCheckData = {
      id: checkId,
      tenantId: ctx.tenantId,
      auctionId: auction.id,
      subjectId: input.bidderId,
      verdict: 'deny',
      reasons: evalRes.reasons,
      evidence: evalRes.evidence.slice(0, 10),
      score: SHILL_DETERMINISTIC_SCORE,
      scoringVersion: SHILL_SCORING_VERSION,
      status: 'denied',
      decidedAt: nowIso,
      retentionClass: 'RET-EVIDENCE',
    };
    const put = ctx.tx.repo(shillCheckRepo).put(checkId, record, { expectedRevision: 0 });
    if (!put.ok) return put;

    metrics?.counter({ name: 'classrup_auctions_shill_checks_total', help: 'Shill eligibility checks.' }).inc({ outcome: 'deny' });
    ctx.log.info('shill.denied', { auctionId: auction.id, checkId, correlationId: ctx.correlationId });
    return ok({ verdict: 'deny' as const, checkId });
  }

  metrics?.counter({ name: 'classrup_auctions_shill_checks_total', help: 'Shill eligibility checks.' }).inc({ outcome: 'allow' });

  if (evalRes.linkageStale) {
    metrics?.counter({ name: 'classrup_auctions_shill_linkage_stale_total', help: 'Linkage stale checks.' }).inc();
    alerts?.raise({ kind: 'auctions.shill.linkage_stale', auctionId: auction.id });

    // Reuse existing open check if one exists for (auctionId, subjectId)
    const existingOpen = ctx.tx.repo(shillCheckRepo).query({
      where: { auctionSubject: `${auction.id}\u0001${input.bidderId}` },
      limit: 10,
    });
    const openRow = existingOpen.ok
      ? existingOpen.value.items.find((r) => r.data.status === 'flagged' || r.data.status === 'under_review')
      : undefined;
    if (openRow) {
      return ok({ verdict: 'allow' as const, checkId: openRow.id, flags: ['linkage_stale' as const] });
    }
    const checkId = ctx.ids.next();
    const record: ShillCheckData = {
      id: checkId,
      tenantId: ctx.tenantId,
      auctionId: auction.id,
      subjectId: input.bidderId,
      verdict: 'flag',
      reasons: ['linkage_stale'],
      evidence: [],
      score: 0,
      scoringVersion: SHILL_SCORING_VERSION,
      status: 'flagged',
      decidedAt: nowIso,
      retentionClass: 'RET-SHORT',
    };
    const put = ctx.tx.repo(shillCheckRepo).put(checkId, record, { expectedRevision: 0 });
    if (!put.ok) return put;
    return ok({ verdict: 'allow' as const, checkId, flags: ['linkage_stale' as const] });
  }

  return ok({ verdict: 'allow' as const });
}

/**
 * Conflict-of-interest check for F04.S02.M03 fraud review moderators (V01):
 * true if `moderatorDid` is the seller, any bidder, or deterministically linked to any of them.
 */
export function isModeratorConflicted(
  scope: ReadScope,
  ports: CommandContext['ports'],
  auction: Pick<AuctionData, 'id' | 'sellerId' | 'createdAt'>,
  moderatorDid: string,
  bidderDids: readonly string[],
  nowIso: string,
): boolean {
  if (moderatorDid === auction.sellerId) return true;
  if (bidderDids.includes(moderatorDid)) return true;

  const linkagePort = ports[ANTI_PORTS.identityLinkage] as IdentityLinkagePort | undefined;
  const hostRegPort = ports[ANTI_PORTS.hostRegistration] as HostRegistrationLinkPort | undefined;
  const parties = new Set<string>([auction.sellerId, ...bidderDids]);
  for (const partyDid of parties) {
    const check = evaluateDeterministicLinkage({
      scope,
      auctionId: auction.id,
      sellerId: partyDid,
      bidderId: moderatorDid,
      auctionScheduledAtIso: auction.createdAt,
      nowIso,
      ...(linkagePort ? { linkagePort } : {}),
      ...(hostRegPort ? { hostRegistrationPort: hostRegPort } : {}),
      applyAllowList: false,
    });
    if (check.denied && check.reasons.some((r) => r !== 'revoked_key')) {
      return true;
    }
  }
  return false;
}

// ------------------------------------------------------------------ Commands (3)

export const shillCheckCommand = defineCommand({
  name: 'auctions.shill.check',
  module: ANTI_MODULE_ID,
  capability: CAP_SHILL_CHECK,
  input: shillCheckInput,
  output: shillCheckOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  resource: (i) => ({ type: 'auction', id: i.auctionId }),
  handler(ctx, input) {
    if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
    if (ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));
    return evaluateShillEligibility(ctx, input);
  },
});

export const shillScoreCommand = defineCommand({
  name: 'auctions.shill.score',
  module: ANTI_MODULE_ID,
  capability: CAP_SHILL_SCORE,
  input: shillScoreInput,
  output: shillScoreOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  resource: (i) => ({ type: 'auction', id: i.auctionId }),
  handler(ctx, input) {
    if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
    if (ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));

    const auctionRow = ctx.tx.repo(auctionRepo).get(input.auctionId);
    if (!auctionRow) return err(appError('NOT_FOUND'));
    const auction = auctionRow.data;

    // Idempotent check for same (auction, subject, triggerBidSeq)
    const existingForPair = ctx.tx.repo(shillCheckRepo).query({
      where: { auctionSubject: `${auction.id}\u0001${input.bidderId}` },
      limit: 20,
    });
    if (existingForPair.ok) {
      const exact = existingForPair.value.items.find(
        (r) => r.data.verdict === 'flag' && r.data.triggerBidSeq === input.triggerBidSeq,
      );
      if (exact) {
        return ok({
          score: exact.data.score,
          flagged: true,
          checkId: exact.id,
          scoringVersion: SHILL_SCORING_VERSION,
        });
      }
    }

    const nowMs = ctx.clock.now();
    const cutoffIso = new Date(nowMs - SHILL_WINDOW_MS).toISOString();

    const subjectActsRes = ctx.tx.repo(shillActivityRepo).query({ where: { subject: input.bidderId }, limit: 500 });
    const auctionActsRes = ctx.tx.repo(shillActivityRepo).query({ where: { auction: auction.id }, limit: 500 });
    const recentAllRes = ctx.tx.repo(shillActivityRepo).query({ where: { at: { gte: cutoffIso } }, limit: 500 });
    if (!subjectActsRes.ok) return subjectActsRes;
    if (!auctionActsRes.ok) return auctionActsRes;
    if (!recentAllRes.ok) return recentAllRes;

    const recentActivities = recentAllRes.value.items.map((r) => r.data);
    const subjectActivities = subjectActsRes.value.items.map((r) => r.data);
    const auctionActivities = auctionActsRes.value.items.map((r) => r.data);

    // Combine subject's own activities with recent closed/won/outbid context for price_pump & never_wins
    const combinedWindow = [...subjectActivities, ...recentActivities.filter((a) => a.kind === 'closed' || a.kind === 'won' || a.kind === 'outbid')];
    const distinctSellers30d = new Set(recentActivities.map((a) => a.sellerId)).size;
    const allBidsBySubject = subjectActivities.filter((a) => a.kind === 'bid' || a.kind === 'retraction');
    const firstBidAtMs = allBidsBySubject.reduce<number | undefined>((min, a) => {
      const ms = parseIso(a.at);
      return min === undefined || ms < min ? ms : min;
    }, undefined);
    const subjectDistinctSellers = new Set(allBidsBySubject.map((a) => a.sellerId)).size;

    const breakdown = computeShillScoreV1({
      auctionId: auction.id,
      sellerId: auction.sellerId,
      subjectId: input.bidderId,
      nowMs,
      subjectWindowActivities: combinedWindow,
      auctionActivities,
      distinctHostSellersLast30d: distinctSellers30d,
      ...(firstBidAtMs !== undefined ? { subjectFirstBidAtMs: firstBidAtMs } : {}),
      subjectDistinctSellersAllTime: subjectDistinctSellers,
    });

    if (!breakdown.flagged) {
      return ok({
        score: breakdown.score,
        flagged: false,
        scoringVersion: SHILL_SCORING_VERSION,
      });
    }

    const nowIso = ctx.clock.iso();
    // Enforce invariant: at most one open (flagged | under_review) ShillCheck per (auctionId, subjectId)
    const openRow = existingForPair.ok
      ? existingForPair.value.items.find((r) => r.data.status === 'flagged' || r.data.status === 'under_review')
      : undefined;

    if (openRow) {
      const updatedReasons: ShillReason[] = [...new Set([...openRow.data.reasons.filter((r) => r !== 'linkage_stale'), ...breakdown.reasons])].slice(0, 8);
      const updatedScore = Math.max(openRow.data.score, breakdown.score);
      const put = ctx.tx.repo(shillCheckRepo).put(
        openRow.id,
        {
          ...openRow.data,
          reasons: updatedReasons.length > 0 ? updatedReasons : breakdown.reasons,
          score: updatedScore,
          triggerBidSeq: input.triggerBidSeq,
          decidedAt: nowIso,
        },
        { expectedRevision: openRow.revision },
      );
      if (!put.ok) return put;

      ctx.emit(shillSuspectedEvent, {
        aggregate: { type: 'shill_check', id: openRow.id },
        revision: put.value.revision,
        payload: {
          checkId: openRow.id,
          auctionId: auction.id,
          subjectId: input.bidderId,
          score: updatedScore,
          reasons: breakdown.reasons,
          triggerBidSeq: input.triggerBidSeq,
          scoringVersion: SHILL_SCORING_VERSION,
        },
      });
      return ok({ score: updatedScore, flagged: true, checkId: openRow.id, scoringVersion: SHILL_SCORING_VERSION });
    }

    const checkId = ctx.ids.next();
    const record: ShillCheckData = {
      id: checkId,
      tenantId: ctx.tenantId,
      auctionId: auction.id,
      subjectId: input.bidderId,
      verdict: 'flag',
      reasons: breakdown.reasons,
      evidence: breakdown.reasons.map((r) => ({ type: r, ref: `${auction.id}:${input.triggerBidSeq}`, ageSeconds: 0 })),
      score: breakdown.score,
      scoringVersion: SHILL_SCORING_VERSION,
      triggerBidSeq: input.triggerBidSeq,
      status: 'flagged',
      decidedAt: nowIso,
      retentionClass: 'RET-SHORT',
    };
    const put = ctx.tx.repo(shillCheckRepo).put(checkId, record, { expectedRevision: 0 });
    if (!put.ok) return put;

    ctx.emit(shillSuspectedEvent, {
      aggregate: { type: 'shill_check', id: checkId },
      revision: put.value.revision,
      payload: {
        checkId,
        auctionId: auction.id,
        subjectId: input.bidderId,
        score: breakdown.score,
        reasons: breakdown.reasons,
        triggerBidSeq: input.triggerBidSeq,
        scoringVersion: SHILL_SCORING_VERSION,
      },
    });

    return ok({ score: breakdown.score, flagged: true, checkId, scoringVersion: SHILL_SCORING_VERSION });
  },
});

export const allowPairCommand = defineCommand({
  name: 'auctions.shill.allow_pair',
  module: ANTI_MODULE_ID,
  capability: CAP_SHILL_ALLOW_PAIR,
  input: allowPairInput,
  output: allowPairOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  resource: (i) => ({ type: 'auction', id: i.auctionId }),
  handler(ctx, input) {
    if (ctx.actor.kind === 'anonymous' || !ctx.actor.id) return err(appError('UNAUTHENTICATED'));
    if (!isOperator(ctx.actor)) return err(appError('FORBIDDEN'));

    const auctionRow = ctx.tx.repo(auctionRepo).get(input.auctionId);
    if (!auctionRow) return err(appError('NOT_FOUND'));
    const auction = auctionRow.data;

    // V06: allow-list NEVER applies to the seller's own key (V01) and never overrides V02 or V07
    if (input.bidderId === auction.sellerId) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'bidderId', code: 'SELLER_SELF_FORBIDDEN' }] }));
    }

    // Check idempotency for existing active allow-list entry
    const existing = ctx.tx.repo(shillAllowListRepo).query({
      where: { auctionBidder: `${auction.id}\u0001${input.bidderId}` },
      limit: 5,
    });
    if (existing.ok && existing.value.items.length > 0) {
      const first = existing.value.items[0]!;
      return ok({ allowListId: first.id, expiresAt: first.data.expiresAt });
    }

    const expiresAt = new Date(parseIso(auction.scheduledEndsAt) + AUCTION_MAX_EXTENSION_MS).toISOString();
    const allowListId = ctx.ids.next();
    const put = ctx.tx.repo(shillAllowListRepo).put(
      allowListId,
      {
        id: allowListId,
        tenantId: ctx.tenantId,
        auctionId: auction.id,
        bidderId: input.bidderId,
        coveredReasons: [...new Set(input.coveredReasons)],
        reason: input.reason,
        grantedBy: ctx.actor.id,
        grantedAt: ctx.clock.iso(),
        expiresAt,
      },
      { expectedRevision: 0 },
    );
    if (!put.ok) return put;
    return ok({ allowListId, expiresAt });
  },
});

// ------------------------------------------------------------------ Queries (2)

export const listForReviewQuery = defineQuery({
  name: 'auctions.shill.list_for_review',
  module: ANTI_MODULE_ID,
  capability: CAP_SHILL_READ_REVIEW,
  input: listForReviewInput,
  output: listForReviewOutput,
  surface: 'relay',
  auth: 'required',
  handler(ctx: QueryContext, input) {
    if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
    if (!isModeratorOrOperator(ctx.actor)) return err(appError('FORBIDDEN'));

    const page = ctx.tx.repo(shillCheckRepo).query({
      ...(input.status ? { where: { status: input.status } } : {}),
      limit: 500,
    });
    if (!page.ok) return page;

    let items = page.value.items.filter((r) => {
      if (!input.status && r.data.status !== 'flagged' && r.data.status !== 'under_review') return false;
      if (input.reason && !r.data.reasons.includes(input.reason)) return false;
      if (input.minScore !== undefined && r.data.score < input.minScore) return false;
      return true;
    });

    items.sort((a, b) => (b.data.score !== a.data.score ? b.data.score - a.data.score : a.id < b.id ? -1 : 1));
    const limit = input.limit ?? 50;
    const sliced = items.slice(0, limit);
    return ok({
      items: sliced.map((r) => ({ ...r.data, revision: r.revision })),
    });
  },
});

export const getPolicyQuery = defineQuery({
  name: 'auctions.shill.get_policy',
  module: ANTI_MODULE_ID,
  capability: CAP_SHILL_READ_PUBLIC,
  input: getPolicyInput,
  output: getPolicyOutput,
  surface: 'both',
  auth: 'public',
  handler(ctx: QueryContext, input) {
    const policyPort = ctx.ports[ANTI_PORTS.policyConfig] as HostPolicyConfigPort | undefined;
    const configured = policyPort?.getPolicy(input.hostRelayId);
    if (policyPort && !configured) return err(appError('NOT_FOUND'));
    return ok({
      controls: [...(configured?.controls ?? DEFAULT_POLICY_CONTROLS)],
      limits: [...(configured?.limits ?? DEFAULT_POLICY_LIMITS)],
      scoringVersion: SHILL_SCORING_VERSION,
      thresholds: { flag: 60 as const, highPriority: 85 as const },
      appealContact: configured?.appealContact ?? `operator@${input.hostRelayId}`,
    });
  },
});

// ------------------------------------------------------------------ Subscribers (12)

function upsertLinkageCache(
  ctx: ConsumerContext,
  did: string,
  updater: (current: ShillLinkageCacheData) => ShillLinkageCacheData,
): Result<void, AppError> {
  const repo = ctx.tx.repo(shillLinkageCacheRepo);
  const existing = repo.get(did);
  const base: ShillLinkageCacheData = existing?.data ?? {
    did,
    activeKeys: [],
    revokedKeys: [],
    removedKeys: [],
    attestations: [],
    hostRegisteredWith: [],
    refreshedAt: ctx.clock.iso(),
  };
  const put = repo.put(did, updater(base), { expectedRevision: existing?.revision ?? 0 });
  return put.ok ? ok(undefined) : put;
}

export const onBidPlacedAntiSubscriber = defineSubscriber({
  name: 'auctions.anti_bid_placed',
  module: ANTI_MODULE_ID,
  events: [antiBidPlacedView],
  handler(ctx, env) {
    const p = env.payload;
    if (!p.bidderId) return ok(undefined);
    const id = `bid:${p.auctionId}:${p.seq}`;
    if (ctx.tx.repo(shillActivityRepo).get(id)) return ok(undefined);
    const put = ctx.tx.repo(shillActivityRepo).put(
      id,
      {
        id,
        auctionId: p.auctionId,
        sellerId: p.sellerId,
        subjectId: p.bidderId,
        kind: p.kind === 'auto' ? 'auto' : p.kind === 'retraction' ? 'retraction' : 'bid',
        seq: p.seq,
        ...(p.leaderChanged !== undefined ? { leaderChanged: p.leaderChanged } : {}),
        ...(p.atMinNextBid !== undefined ? { atMinNextBid: p.atMinNextBid } : {}),
        at: p.hostTime,
      },
      { expectedRevision: 0 },
    );
    return put.ok ? ok(undefined) : put;
  },
});

export const onBidOutbidAntiSubscriber = defineSubscriber({
  name: 'auctions.anti_bid_outbid',
  module: ANTI_MODULE_ID,
  events: [antiBidOutbidView],
  handler(ctx, env) {
    const p = env.payload;
    const auction = ctx.tx.repo(auctionRepo).get(p.auctionId)?.data;
    const id = `outbid:${p.auctionId}:${p.seq}:${p.outbidderId}`;
    if (ctx.tx.repo(shillActivityRepo).get(id)) return ok(undefined);
    const put = ctx.tx.repo(shillActivityRepo).put(
      id,
      {
        id,
        auctionId: p.auctionId,
        sellerId: auction?.sellerId ?? p.outbidderId,
        subjectId: p.outbidderId,
        kind: 'outbid',
        seq: p.seq,
        at: ctx.clock.iso(),
      },
      { expectedRevision: 0 },
    );
    return put.ok ? ok(undefined) : put;
  },
});

export const onBidRetractedAntiSubscriber = defineSubscriber({
  name: 'auctions.anti_bid_retracted',
  module: ANTI_MODULE_ID,
  events: [antiBidRetractedView],
  handler(ctx, env) {
    const p = env.payload;
    const auction = ctx.tx.repo(auctionRepo).get(p.auctionId)?.data;
    const id = `retract:${p.auctionId}:${p.seq}`;
    if (ctx.tx.repo(shillActivityRepo).get(id)) return ok(undefined);
    const put = ctx.tx.repo(shillActivityRepo).put(
      id,
      {
        id,
        auctionId: p.auctionId,
        sellerId: auction?.sellerId ?? p.bidderId,
        subjectId: p.bidderId,
        kind: 'retraction',
        seq: p.seq,
        at: p.hostTime,
      },
      { expectedRevision: 0 },
    );
    return put.ok ? ok(undefined) : put;
  },
});

export const onAuctionClosedAntiSubscriber = defineSubscriber({
  name: 'auctions.anti_auction_closed',
  module: ANTI_MODULE_ID,
  events: [antiAuctionClosedView],
  handler(ctx, env) {
    const p = env.payload;
    const id = `closed:${p.auctionId}`;
    if (ctx.tx.repo(shillActivityRepo).get(id)) return ok(undefined);
    const put = ctx.tx.repo(shillActivityRepo).put(
      id,
      {
        id,
        auctionId: p.auctionId,
        sellerId: p.sellerId,
        subjectId: p.sellerId,
        kind: 'closed',
        seq: 0,
        at: p.closedAtHost,
      },
      { expectedRevision: 0 },
    );
    return put.ok ? ok(undefined) : put;
  },
});

export const onAuctionWonAntiSubscriber = defineSubscriber({
  name: 'auctions.anti_auction_won',
  module: ANTI_MODULE_ID,
  events: [antiAuctionWonView],
  handler(ctx, env) {
    const p = env.payload;
    if (!p.winnerId) return ok(undefined);
    const id = `won:${p.auctionId}`;
    if (ctx.tx.repo(shillActivityRepo).get(id)) return ok(undefined);
    const put = ctx.tx.repo(shillActivityRepo).put(
      id,
      {
        id,
        auctionId: p.auctionId,
        sellerId: p.sellerId,
        subjectId: p.winnerId,
        kind: 'won',
        seq: 0,
        winnerId: p.winnerId,
        at: ctx.clock.iso(),
      },
      { expectedRevision: 0 },
    );
    return put.ok ? ok(undefined) : put;
  },
});

export const onAuctionScheduledAntiSubscriber = defineSubscriber({
  name: 'auctions.anti_auction_scheduled',
  module: ANTI_MODULE_ID,
  events: [antiAuctionScheduledView],
  handler() {
    // Scheduling timestamp is stored on auctionRepo; no duplicate record required.
    return ok(undefined);
  },
});

export const onReviewOpenedAntiSubscriber = defineSubscriber({
  name: 'auctions.anti_review_opened',
  module: ANTI_MODULE_ID,
  events: [antiReviewOpenedView],
  handler(ctx, env) {
    const repo = ctx.tx.repo(shillCheckRepo);
    for (const trig of env.payload.triggers) {
      if (trig.kind !== 'shill_suspected') continue;
      const row = repo.get(trig.ref);
      if (!row || row.data.status !== 'flagged') continue;
      const moved = shillCheckMachine.next(row.data.status, 'open_review');
      if (!moved.ok) continue;
      const put = repo.put(
        row.id,
        { ...row.data, status: 'under_review', reviewId: env.payload.reviewId },
        { expectedRevision: row.revision },
      );
      if (!put.ok) return put;
    }
    return ok(undefined);
  },
});

export const onReviewClosedAntiSubscriber = defineSubscriber({
  name: 'auctions.anti_review_closed',
  module: ANTI_MODULE_ID,
  events: [antiReviewClosedView],
  handler(ctx, env) {
    const confirmedSet = new Set(env.payload.confirmedCheckIds);
    const repo = ctx.tx.repo(shillCheckRepo);
    const page = repo.query({ where: { auction: env.payload.auctionId }, limit: 200 });
    if (!page.ok) return page;
    for (const row of page.value.items) {
      if (row.data.status !== 'under_review' || row.data.reviewId !== env.payload.reviewId) continue;
      const isConfirmed = confirmedSet.has(row.id);
      const nextStatus = isConfirmed ? 'confirmed' : 'dismissed';
      const put = repo.put(
        row.id,
        {
          ...row.data,
          status: nextStatus,
          retentionClass: isConfirmed ? 'RET-EVIDENCE' : 'RET-SHORT',
        },
        { expectedRevision: row.revision },
      );
      if (!put.ok) return put;
    }
    return ok(undefined);
  },
});

export const onAttestationAddedAntiSubscriber = defineSubscriber({
  name: 'auctions.anti_attestation_added',
  module: ANTI_MODULE_ID,
  events: [antiAttestationAddedView],
  handler(ctx, env) {
    const p = env.payload;
    if (p.kind !== 'same_owner' || p.dualSigned !== true) return ok(undefined);
    const nowIso = ctx.clock.iso();
    const r1 = upsertLinkageCache(ctx, p.subjectDid, (cur) => ({
      ...cur,
      attestations: [
        ...cur.attestations.filter((a) => a.attestationId !== p.attestationId),
        { peerDid: p.issuerDid, attestationId: p.attestationId, dualSigned: true },
      ],
      refreshedAt: nowIso,
    }));
    if (!r1.ok) return r1;
    return upsertLinkageCache(ctx, p.issuerDid, (cur) => ({
      ...cur,
      attestations: [
        ...cur.attestations.filter((a) => a.attestationId !== p.attestationId),
        { peerDid: p.subjectDid, attestationId: p.attestationId, dualSigned: true },
      ],
      refreshedAt: nowIso,
    }));
  },
});

export const onAttestationRevokedAntiSubscriber = defineSubscriber({
  name: 'auctions.anti_attestation_revoked',
  module: ANTI_MODULE_ID,
  events: [antiAttestationRevokedView],
  handler(ctx, env) {
    const p = env.payload;
    const mark = (did: string) =>
      upsertLinkageCache(ctx, did, (cur) => ({
        ...cur,
        attestations: cur.attestations.map((a) =>
          a.attestationId === p.attestationId ? { ...a, revokedAt: p.revokedAt } : a,
        ),
        refreshedAt: ctx.clock.iso(),
      }));
    const r1 = mark(p.subjectDid);
    if (!r1.ok) return r1;
    return p.issuerDid ? mark(p.issuerDid) : ok(undefined);
  },
});

export const onPortableDocPublishedAntiSubscriber = defineSubscriber({
  name: 'auctions.anti_portable_doc_published',
  module: ANTI_MODULE_ID,
  events: [antiPortableDocPublishedView],
  handler(ctx, env) {
    const p = env.payload;
    return upsertLinkageCache(ctx, p.did, (cur) => {
      const nextActive = p.activeKeys ?? cur.activeKeys;
      const dropped = cur.activeKeys.filter((k) => !nextActive.includes(k));
      const mergedRevoked = [...new Set([...cur.revokedKeys, ...(p.revokedKeys ?? []), ...dropped])];
      const mergedRemoved = [...new Set([...cur.removedKeys, ...(p.removedKeys ?? [])])];
      return {
        ...cur,
        activeKeys: [...nextActive],
        revokedKeys: mergedRevoked,
        removedKeys: mergedRemoved,
        refreshedAt: ctx.clock.iso(),
      };
    });
  },
});

export const onDeletionCompletedAntiSubscriber = defineSubscriber({
  name: 'auctions.anti_deletion_completed',
  module: ANTI_MODULE_ID,
  events: [antiDeletionCompletedView],
  handler(ctx, env) {
    const did = env.payload.did;
    const pseudonym = env.payload.pseudonym ?? `deleted:${env.payload.requestId ?? 'erased'}`;
    if (!did) return ok(undefined);
    const repo = ctx.tx.repo(shillCheckRepo);
    const page = repo.query({ where: { subject: did }, limit: 500 });
    if (!page.ok) return page;
    for (const row of page.value.items) {
      const put = repo.put(row.id, { ...row.data, subjectId: pseudonym }, { expectedRevision: row.revision });
      if (!put.ok) return put;
    }
    return ok(undefined);
  },
});

export const antiCommands = [shillCheckCommand, shillScoreCommand, allowPairCommand] as const;
export const antiQueries = [listForReviewQuery, getPolicyQuery] as const;
export const antiSubscribers = [
  onBidPlacedAntiSubscriber,
  onBidOutbidAntiSubscriber,
  onBidRetractedAntiSubscriber,
  onAuctionClosedAntiSubscriber,
  onAuctionWonAntiSubscriber,
  onAuctionScheduledAntiSubscriber,
  onReviewOpenedAntiSubscriber,
  onReviewClosedAntiSubscriber,
  onAttestationAddedAntiSubscriber,
  onAttestationRevokedAntiSubscriber,
  onPortableDocPublishedAntiSubscriber,
  onDeletionCompletedAntiSubscriber,
] as const;
export const antiDefinitions = [...antiCommands, ...antiQueries, ...antiSubscribers] as const;
