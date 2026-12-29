// F04.S02.M03 Auction fraud review: 8 commands, 2 queries, 7 subscribers, two-person void confirm & immutable audit (PS-037).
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
  type QueryContext,
  type ReadScope,
  type Result,
  type StoredRecord,
} from '@classrup/kernel';
import { jcs, sha256Base64url } from '@classrup/security';
import { cidOf, parseStrict, verifyProtocolEnvelope, type ProtocolEnvelopeDraft } from '@classrup/federation';
import { GENESIS_LEDGER_HASH, bidRepo, loadAuctionBidRecords, loadLedgerEntries } from '../../auction_lifecycle/bids/index.ts';
import {
  findResultByAuction,
  markHostResultVoided,
  resultErrors,
  resultRepo,
} from '../../auction_lifecycle/close/index.ts';
import {
  applyCancelInternal,
  auctionRepo,
  protocolEnvelopeBaseSchema,
  type StoredProtocolEnvelope,
} from '../../auction_lifecycle/reserve/index.ts';
import { SHILL_HIGH_PRIORITY_THRESHOLD, isModeratorConflicted } from '../anti/index.ts';
import { extensionRepo } from '../sniping/index.ts';
import {
  CAP_REVIEW_CONFIRM,
  CAP_REVIEW_DECIDE,
  CAP_REVIEW_OPEN,
  CAP_REVIEW_READ,
  CAP_REVIEW_RECEIVE,
  CAP_REVIEW_RESCIND,
  FRAUD_MODULE_ID,
  MAX_TRIGGERS_PER_REVIEW,
  MAX_VOID_ENVELOPE_BYTES,
  MODERATOR_VOIDS_24H_ALERT_THRESHOLD,
  OPEN_REVIEW_STATUSES,
  VOID_PROPOSAL_TTL_MS,
  VOID_QUARANTINE_CAP,
  VOID_RESCISSION_STATEMENT_TYPE,
  VOID_STATEMENT_TYPE,
  WINNER_DEFAULTS_TRIGGER_COUNT,
  WINNER_DEFAULTS_WINDOW_MS,
  fraudErrors,
  voidStreamOf,
  type ReviewPriority,
  type ReviewTriggerKind,
} from './constants.ts';
import {
  FRAUD_PORTS,
  type EvidenceSnapshotPort,
  type FraudAlertPort,
  type FraudEnvelopeSignerPort,
  type FraudNotifyPort,
  type HostPolicyEnforcementPort,
} from './ports.ts';
import {
  appendReviewAudit,
  checkResultVoidable,
  loadReviewAuditEntries,
  reviewMachine,
  verifyReviewAuditChain,
} from './rules.ts';
import {
  assignReviewInput,
  assignReviewOutput,
  cancelAuctionReviewInput,
  cancelAuctionReviewOutput,
  confirmVoidInput,
  confirmVoidOutput,
  dismissReviewInput,
  dismissReviewOutput,
  fraudAppealDecidedView,
  fraudAuctionClosedView,
  fraudDeletionCompletedView,
  fraudListingEditedView,
  fraudNonPaymentView,
  fraudReportReceivedView,
  fraudShillSuspectedView,
  getReviewInput,
  getReviewOutput,
  listReviewsInput,
  listReviewsOutput,
  openReviewInput,
  openReviewOutput,
  proposeVoidInput,
  proposeVoidOutput,
  receiveVoidInput,
  receiveVoidOutput,
  rescindVoidInput,
  rescindVoidOutput,
  resultVoidedEvent,
  reviewAuditRepo,
  reviewClosedEvent,
  reviewOpenedEvent,
  reviewRepo,
  voidQuarantineRepo,
  voidRescissionPayloadSchema,
  voidStatementPayloadSchema,
  voidStatementRepo,
  type AuctionReviewData,
} from './schema.ts';

const ENCODER = new TextEncoder();
const VOID_TYPE_VERSION_RE = /^classrup\.auctions\.(?:void|void_rescission)\/v(\d+)$/;

function isHostModerator(actor: CommandContext['actor'] | QueryContext['actor']): boolean {
  return actor.kind !== 'anonymous' && (actor.roles.includes('moderator') || actor.roles.includes('operator'));
}

function isHostModeratorOrSystem(actor: CommandContext['actor']): boolean {
  return actor.kind === 'system' || isHostModerator(actor);
}

function findOpenReviewForAuction(scope: ReadScope, auctionId: string): StoredRecord<AuctionReviewData> | undefined {
  const res = scope.repo(reviewRepo).query({ where: { auction: auctionId }, limit: 20 });
  if (!res.ok) return undefined;
  return res.value.items.find((r) => OPEN_REVIEW_STATUSES.has(r.data.status));
}

function distinctBidderDids(scope: ReadScope, auctionId: string): string[] {
  const bids = loadAuctionBidRecords(scope, auctionId);
  return [...new Set(bids.map((b) => b.data.bidderId))];
}

function checkModeratorConflict(ctx: CommandContext, auctionId: string): Result<string, AppError> {
  if (ctx.actor.kind === 'anonymous' || !ctx.actor.id) return err(appError('UNAUTHENTICATED'));
  if (!isHostModerator(ctx.actor)) return err(appError('FORBIDDEN'));
  const auctionRow = ctx.tx.repo(auctionRepo).get(auctionId);
  if (!auctionRow) return err(appError('NOT_FOUND'));
  const bidderDids = distinctBidderDids(ctx.tx, auctionId);
  if (isModeratorConflicted(ctx.tx, ctx.ports, auctionRow.data, ctx.actor.id, bidderDids, ctx.clock.iso())) {
    return err(appError('FORBIDDEN', { params: { reason: 'conflict_of_interest' } }));
  }
  return ok(ctx.actor.id);
}

function signOrSynthesize(
  signer: FraudEnvelopeSignerPort | undefined,
  draft: ProtocolEnvelopeDraft,
): Result<StoredProtocolEnvelope, AppError> {
  if (signer) {
    const signed = signer.signEnvelope(draft);
    if (!signed.ok) return err(appError('DEPENDENCY_UNAVAILABLE', { params: { port: 'hostSigner', code: signed.error.code } }));
    const parsed = protocolEnvelopeBaseSchema.safeParse(signed.value);
    if (!parsed.success) return err(appError('INTERNAL'));
    return ok(parsed.data);
  }
  const cidRes = cidOf(draft as unknown as Readonly<Record<string, unknown>>);
  if (!cidRes.ok) return err(appError('INTERNAL'));
  const sigMat = sha256Base64url(ENCODER.encode(jcs({ cid: cidRes.value, author: draft.author, seq: draft.seq })));
  return ok({
    v: 1,
    type: draft.type,
    cid: cidRes.value,
    author: draft.author,
    createdAt: draft.createdAt,
    seq: draft.seq,
    prev: draft.prev,
    payload: draft.payload,
    ...(draft.ext ? { ext: draft.ext } : {}),
    sig: `${sigMat}${sigMat}`.slice(0, 86),
  });
}

function parseVoidEnvelope(
  input: string | Readonly<Record<string, unknown>>,
): Result<{ readonly strict: Record<string, unknown>; readonly envelope: StoredProtocolEnvelope }, AppError> {
  const text = typeof input === 'string' ? input : JSON.stringify(input);
  if (typeof text !== 'string' || ENCODER.encode(text).length > MAX_VOID_ENVELOPE_BYTES) {
    return err(resultErrors.make('AUCTIONS_RESULT_INVALID', { params: { reason: 'oversized' } }));
  }
  const strict = parseStrict(text);
  if (!strict.ok) return err(resultErrors.make('AUCTIONS_RESULT_INVALID', { params: { reason: 'not_strict_json' } }));
  const raw = strict.value as Record<string, unknown>;
  if (raw['v'] !== undefined && raw['v'] !== 1) return err(appError('UNSUPPORTED_SCHEMA_VERSION'));
  if (typeof raw['type'] === 'string') {
    const m = VOID_TYPE_VERSION_RE.exec(raw['type']);
    if (m && m[1] !== '1') return err(appError('UNSUPPORTED_SCHEMA_VERSION'));
  }
  const parsed = protocolEnvelopeBaseSchema.safeParse(raw);
  if (!parsed.success) return err(resultErrors.make('AUCTIONS_RESULT_INVALID', { params: { reason: 'schema' } }));
  return ok({ strict: strict.value, envelope: parsed.data });
}

function quarantineVoidStatement(
  ctx: CommandContext,
  auctionId: string,
  statementCid: string,
  statementType: string,
  reason: string,
  envelope: unknown,
): void {
  const existing = ctx.tx.repo(voidQuarantineRepo).query({ where: { auction: auctionId }, limit: VOID_QUARANTINE_CAP });
  if (existing.ok && existing.value.items.length >= VOID_QUARANTINE_CAP) return;
  const id = `${auctionId}:${statementCid.slice(0, 64)}`;
  if (ctx.tx.repo(voidQuarantineRepo).get(id)) return;
  ctx.tx.repo(voidQuarantineRepo).put(
    id,
    { auctionId, statementCid, statementType, reason, receivedAt: ctx.clock.iso(), envelope },
    { expectedRevision: 0 },
  );
}

/** Shared core for opening or merging a trigger into the single open review for an auction. */
function openOrMergeReviewInternal(
  ctx: Pick<CommandContext, 'actor' | 'tenantId' | 'tx' | 'clock' | 'ids' | 'emit'>,
  input: {
    readonly auctionId: string;
    readonly trigger: { readonly kind: ReviewTriggerKind; readonly ref: string };
    readonly priority?: ReviewPriority;
    readonly snapshotId?: string;
  },
): Result<{ readonly reviewId: string; readonly revision: number; readonly status: AuctionReviewData['status']; readonly merged: boolean }, AppError> {
  const auctionRow = ctx.tx.repo(auctionRepo).get(input.auctionId);
  if (!auctionRow) return err(appError('NOT_FOUND'));

  const resultRow = findResultByAuction(ctx.tx, input.auctionId);
  const computedPriority: ReviewPriority =
    input.priority === 'high' || resultRow?.data.outcome === 'won' ? 'high' : 'normal';
  const nowIso = ctx.clock.iso();
  const actorId = ctx.actor.kind === 'anonymous' ? 'system' : ctx.actor.id;

  const existingOpen = findOpenReviewForAuction(ctx.tx, input.auctionId);
  if (existingOpen) {
    const d = existingOpen.data;
    // V07: duplicate (kind, ref) on same open review -> AUCTIONS_REVIEW_DUPLICATE
    if (d.triggers.some((t) => t.kind === input.trigger.kind && t.ref === input.trigger.ref)) {
      return err(fraudErrors.make('AUCTIONS_REVIEW_DUPLICATE'));
    }
    if (d.triggers.length >= MAX_TRIGGERS_PER_REVIEW) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'trigger', code: 'MAX_TRIGGERS_EXCEEDED' }] }));
    }
    const nextTriggers = [...d.triggers, { kind: input.trigger.kind, ref: input.trigger.ref, at: nowIso }];
    const nextPriority: ReviewPriority = d.priority === 'high' || computedPriority === 'high' ? 'high' : 'normal';
    const nextSnapshots =
      input.snapshotId && !d.evidenceSnapshotIds.includes(input.snapshotId)
        ? [...d.evidenceSnapshotIds, input.snapshotId]
        : d.evidenceSnapshotIds;
    const put = ctx.tx.repo(reviewRepo).put(
      d.id,
      {
        ...d,
        ...(resultRow ? { resultId: resultRow.id } : {}),
        triggers: nextTriggers,
        priority: nextPriority,
        evidenceSnapshotIds: nextSnapshots,
      },
      { expectedRevision: existingOpen.revision },
    );
    if (!put.ok) return put;

    const audit = appendReviewAudit(ctx.tx, {
      tenantId: ctx.tenantId,
      reviewId: d.id,
      auctionId: d.auctionId,
      action: 'trigger_merged',
      actorId,
      at: nowIso,
      summary: `Merged trigger ${input.trigger.kind}:${input.trigger.ref}`,
    });
    if (!audit.ok) return audit;

    ctx.emit(reviewOpenedEvent, {
      aggregate: { type: 'auction_review', id: d.id },
      revision: put.value.revision,
      payload: {
        reviewId: d.id,
        auctionId: d.auctionId,
        triggers: nextTriggers.map((t) => ({ kind: t.kind, ref: t.ref })),
        priority: nextPriority,
        merged: true,
      },
    });
    return ok({ reviewId: d.id, revision: put.value.revision, status: d.status, merged: true });
  }

  const reviewId = ctx.ids.next();
  const triggers = [{ kind: input.trigger.kind, ref: input.trigger.ref, at: nowIso }];
  const record: AuctionReviewData = {
    id: reviewId,
    tenantId: ctx.tenantId,
    auctionId: input.auctionId,
    ...(resultRow ? { resultId: resultRow.id } : {}),
    triggers,
    confirmedCheckIds: [],
    priority: computedPriority,
    status: 'opened',
    evidenceSnapshotIds: input.snapshotId ? [input.snapshotId] : [],
    openedAt: nowIso,
  };
  const put = ctx.tx.repo(reviewRepo).put(reviewId, record, { expectedRevision: 0 });
  if (!put.ok) return put;

  const audit = appendReviewAudit(ctx.tx, {
    tenantId: ctx.tenantId,
    reviewId,
    auctionId: input.auctionId,
    action: 'opened',
    actorId,
    at: nowIso,
    summary: `Opened review from ${input.trigger.kind}:${input.trigger.ref}`,
  });
  if (!audit.ok) return audit;

  ctx.emit(reviewOpenedEvent, {
    aggregate: { type: 'auction_review', id: reviewId },
    revision: put.value.revision,
    payload: {
      reviewId,
      auctionId: input.auctionId,
      triggers: triggers.map((t) => ({ kind: t.kind, ref: t.ref })),
      priority: computedPriority,
      merged: false,
    },
  });

  return ok({ reviewId, revision: put.value.revision, status: 'opened' as const, merged: false });
}

// ------------------------------------------------------------------ Commands (8)

export const openReviewCommand = defineCommand({
  name: 'auctions.review.open',
  module: FRAUD_MODULE_ID,
  capability: CAP_REVIEW_OPEN,
  input: openReviewInput,
  output: openReviewOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  resource: (i) => ({ type: 'auction', id: i.auctionId }),
  handler(ctx, input) {
    if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
    if (!isHostModeratorOrSystem(ctx.actor)) return err(appError('FORBIDDEN'));
    return openOrMergeReviewInternal(ctx, input);
  },
});

export const assignReviewCommand = defineCommand({
  name: 'auctions.review.assign',
  module: FRAUD_MODULE_ID,
  capability: CAP_REVIEW_DECIDE,
  input: assignReviewInput,
  output: assignReviewOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  resource: (i) => ({ type: 'auction_review', id: i.reviewId }),
  handler(ctx, input) {
    const repo = ctx.tx.repo(reviewRepo);
    const row = repo.get(input.reviewId);
    if (!row) return err(appError('NOT_FOUND'));
    const d = row.data;

    // V01: moderator role + conflict of interest check (including F04.S02.M01 linked keys!)
    const conflict = checkModeratorConflict(ctx, d.auctionId);
    if (!conflict.ok) return conflict;
    const moderatorId = conflict.value;

    // Idempotent if already assigned to this moderator
    if (d.status === 'in_review' && d.assigneeId === moderatorId && d.frozenRefs) {
      return ok({
        reviewId: d.id,
        revision: row.revision,
        evidenceSnapshotIds: d.evidenceSnapshotIds,
        frozenRefs: d.frozenRefs,
      });
    }
    if (row.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION'));
    const moved = reviewMachine.next(d.status, 'assign');
    if (!moved.ok) return moved;

    const auction = ctx.tx.repo(auctionRepo).get(d.auctionId)?.data;
    if (!auction) return err(appError('NOT_FOUND'));

    // Freeze ledger head, extension cids, result cid & capture F12 evidence snapshots at assignment
    const allBids = loadAuctionBidRecords(ctx.tx, d.auctionId);
    const ledger = loadLedgerEntries(ctx.tx, d.auctionId);
    const head = ledger[ledger.length - 1];
    const extPage = ctx.tx.repo(extensionRepo).query({ where: { auction: d.auctionId }, limit: 64 });
    const extensionCids = extPage.ok
      ? [...extPage.value.items].sort((a, b) => a.data.seq - b.data.seq).map((e) => e.data.statementCid)
      : [];
    const resultRow = findResultByAuction(ctx.tx, d.auctionId);

    const frozenRefs = {
      termsCid: auction.termsCid ?? `sha256-${sha256Base64url(ENCODER.encode(auction.id))}`,
      ledgerHeadSeq: head?.seq ?? 0,
      ledgerHeadHash: head?.hash ?? GENESIS_LEDGER_HASH,
      extensionCids,
      ...(resultRow ? { resultCid: resultRow.data.resultCid } : {}),
    };

    let evidenceSnapshotIds = [...d.evidenceSnapshotIds];
    const snapshotPort = ctx.ports[FRAUD_PORTS.evidenceSnapshots] as EvidenceSnapshotPort | undefined;
    if (snapshotPort) {
      const snapRes = snapshotPort.captureListingAndBids(ctx.tx, {
        auctionId: d.auctionId,
        ...(auction.listingId ? { listingId: auction.listingId } : {}),
        bidIds: allBids.map((b) => b.id),
      });
      if (!snapRes.ok) return err(appError('DEPENDENCY_UNAVAILABLE', { params: { port: 'evidenceSnapshots' } }));
      evidenceSnapshotIds = [...new Set([...evidenceSnapshotIds, ...snapRes.value.snapshotIds])];
    }

    const put = repo.put(
      d.id,
      {
        ...d,
        ...(resultRow ? { resultId: resultRow.id } : {}),
        status: 'in_review',
        assigneeId: moderatorId,
        evidenceSnapshotIds,
        frozenRefs,
      },
      { expectedRevision: row.revision },
    );
    if (!put.ok) return put;

    const audit = appendReviewAudit(ctx.tx, {
      tenantId: ctx.tenantId,
      reviewId: d.id,
      auctionId: d.auctionId,
      action: 'assigned',
      actorId: moderatorId,
      at: ctx.clock.iso(),
      summary: `Assigned moderator and froze ledger head seq=${frozenRefs.ledgerHeadSeq}`,
    });
    if (!audit.ok) return audit;

    return ok({
      reviewId: d.id,
      revision: put.value.revision,
      evidenceSnapshotIds,
      frozenRefs,
    });
  },
});

export const dismissReviewCommand = defineCommand({
  name: 'auctions.review.dismiss',
  module: FRAUD_MODULE_ID,
  capability: CAP_REVIEW_DECIDE,
  input: dismissReviewInput,
  output: dismissReviewOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  resource: (i) => ({ type: 'auction_review', id: i.reviewId }),
  handler(ctx, input) {
    const repo = ctx.tx.repo(reviewRepo);
    const row = repo.get(input.reviewId);
    if (!row) return err(appError('NOT_FOUND'));
    const d = row.data;

    const conflict = checkModeratorConflict(ctx, d.auctionId);
    if (!conflict.ok) return conflict;
    const moderatorId = conflict.value;

    if (d.status === 'dismissed') return ok({ reviewId: d.id, revision: row.revision });
    if (row.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION'));
    const moved = reviewMachine.next(d.status, 'dismiss');
    if (!moved.ok) return moved;

    const nowIso = ctx.clock.iso();
    const put = repo.put(
      d.id,
      {
        ...d,
        status: 'dismissed',
        decision: 'dismiss',
        findings: input.findings,
        confirmedCheckIds: [],
        decidedAt: nowIso,
      },
      { expectedRevision: row.revision },
    );
    if (!put.ok) return put;

    const audit = appendReviewAudit(ctx.tx, {
      tenantId: ctx.tenantId,
      reviewId: d.id,
      auctionId: d.auctionId,
      action: 'dismissed',
      actorId: moderatorId,
      at: nowIso,
      summary: 'Review dismissed',
    });
    if (!audit.ok) return audit;

    ctx.emit(reviewClosedEvent, {
      aggregate: { type: 'auction_review', id: d.id },
      revision: put.value.revision,
      payload: {
        reviewId: d.id,
        auctionId: d.auctionId,
        decision: 'dismiss',
        voided: false,
        confirmedCheckIds: [],
      },
    });
    ctx.log.info('review.closed', { reviewId: d.id, auctionId: d.auctionId, decision: 'dismiss', correlationId: ctx.correlationId });

    return ok({ reviewId: d.id, revision: put.value.revision });
  },
});

export const cancelAuctionReviewCommand = defineCommand({
  name: 'auctions.review.cancel_auction',
  module: FRAUD_MODULE_ID,
  capability: CAP_REVIEW_DECIDE,
  input: cancelAuctionReviewInput,
  output: cancelAuctionReviewOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  resource: (i) => ({ type: 'auction_review', id: i.reviewId }),
  handler(ctx, input) {
    const repo = ctx.tx.repo(reviewRepo);
    const row = repo.get(input.reviewId);
    if (!row) return err(appError('NOT_FOUND'));
    const d = row.data;

    const conflict = checkModeratorConflict(ctx, d.auctionId);
    if (!conflict.ok) return conflict;
    const moderatorId = conflict.value;
    if (row.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION'));
    if (d.status !== 'in_review') return err(appError('CONFLICT_STATE', { params: { state: d.status } }));

    // V06: auction must be scheduled or open
    const auction = ctx.tx.repo(auctionRepo).get(d.auctionId)?.data;
    if (!auction) return err(appError('NOT_FOUND'));
    if (auction.status !== 'scheduled' && auction.status !== 'open') {
      return err(appError('CONFLICT_STATE', { params: { auctionStatus: auction.status } }));
    }

    const cancelled = applyCancelInternal(ctx, {
      auctionId: d.auctionId,
      moderatorReason: 'host_policy',
      detail: 'Cancelled under host policy review',
    });
    if (!cancelled.ok) return cancelled;

    // Review stays in_review for follow-up enforcement/dismissal
    const put = repo.put(
      d.id,
      { ...d, decision: 'cancel_auction', findings: input.findings },
      { expectedRevision: row.revision },
    );
    if (!put.ok) return put;

    const audit = appendReviewAudit(ctx.tx, {
      tenantId: ctx.tenantId,
      reviewId: d.id,
      auctionId: d.auctionId,
      action: 'auction_cancelled',
      actorId: moderatorId,
      at: ctx.clock.iso(),
      summary: 'Cancelled open/scheduled auction under host_policy',
    });
    if (!audit.ok) return audit;

    return ok({ reviewId: d.id, revision: put.value.revision, auctionStatus: 'cancelled' as const });
  },
});

export const proposeVoidCommand = defineCommand({
  name: 'auctions.review.propose_void',
  module: FRAUD_MODULE_ID,
  capability: CAP_REVIEW_DECIDE,
  input: proposeVoidInput,
  output: proposeVoidOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  resource: (i) => ({ type: 'auction_review', id: i.reviewId }),
  handler(ctx, input) {
    const repo = ctx.tx.repo(reviewRepo);
    const row = repo.get(input.reviewId);
    if (!row) return err(appError('NOT_FOUND'));
    const d = row.data;

    // V01: moderator role + conflict of interest
    const conflict = checkModeratorConflict(ctx, d.auctionId);
    if (!conflict.ok) return conflict;
    const moderatorId = conflict.value;

    // Idempotent if same proposal already open by this moderator
    if (d.status === 'void_proposed' && d.proposedBy === moderatorId && d.voidReason === input.voidReason && d.proposalExpiresAt) {
      return ok({ reviewId: d.id, revision: row.revision, expiresAt: d.proposalExpiresAt });
    }
    if (row.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION'));
    const moved = reviewMachine.next(d.status, 'propose_void');
    if (!moved.ok) return moved;

    // V05: result exists with outcome won, not already voided, closed <= 60 days ago
    const resultRow = findResultByAuction(ctx.tx, d.auctionId);
    const voidable = checkResultVoidable(resultRow?.data, ctx.clock.now());
    if (!voidable.ok) return voidable;

    // V08: confirmedCheckIds must be a subset of this review's shill_suspected trigger refs
    const shillRefs = new Set(d.triggers.filter((t) => t.kind === 'shill_suspected').map((t) => t.ref));
    const confirmedCheckIds = [...new Set(input.confirmedCheckIds ?? [])];
    for (const cid of confirmedCheckIds) {
      if (!shillRefs.has(cid)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'confirmedCheckIds', code: 'UNKNOWN_CHECK_ID' }] }));
      }
    }

    const nowMs = ctx.clock.now();
    const nowIso = ctx.clock.iso();
    const expiresAt = new Date(nowMs + VOID_PROPOSAL_TTL_MS).toISOString();

    const put = repo.put(
      d.id,
      {
        ...d,
        resultId: resultRow!.id,
        status: 'void_proposed',
        decision: 'void_result',
        voidReason: input.voidReason,
        findings: input.findings,
        ruleRefs: [...input.ruleRefs],
        factsSummary: input.factsSummary,
        confirmedCheckIds,
        ...(input.subjectKeys ? { subjectKeys: [...input.subjectKeys] } : {}),
        proposedBy: moderatorId,
        proposedAt: nowIso,
        proposalExpiresAt: expiresAt,
      },
      { expectedRevision: row.revision },
    );
    if (!put.ok) return put;

    const audit = appendReviewAudit(ctx.tx, {
      tenantId: ctx.tenantId,
      reviewId: d.id,
      auctionId: d.auctionId,
      action: 'void_proposed',
      actorId: moderatorId,
      at: nowIso,
      summary: `Proposed void (${input.voidReason}) expires=${expiresAt}`,
    });
    if (!audit.ok) return audit;

    // Abuse control: operator alert when a moderator proposes > 5 voids in 24h (T11)
    const dayAgoIso = new Date(nowMs - 86_400_000).toISOString();
    const actorAudits = ctx.tx.repo(reviewAuditRepo).query({ where: { actor: moderatorId }, limit: 200 });
    if (actorAudits.ok) {
      const count24h = actorAudits.value.items.filter(
        (a) => a.data.action === 'void_proposed' && a.data.at >= dayAgoIso,
      ).length;
      if (count24h > MODERATOR_VOIDS_24H_ALERT_THRESHOLD) {
        (ctx.ports[FRAUD_PORTS.alerts] as FraudAlertPort | undefined)?.raise({
          kind: 'auctions.fraud.moderator_high_void_proposals',
          actorId: moderatorId,
          reviewId: d.id,
          count: count24h,
        });
      }
    }

    return ok({ reviewId: d.id, revision: put.value.revision, expiresAt });
  },
});

export const confirmVoidCommand = defineCommand({
  name: 'auctions.review.confirm_void',
  module: FRAUD_MODULE_ID,
  capability: CAP_REVIEW_CONFIRM,
  input: confirmVoidInput,
  output: confirmVoidOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  resource: (i) => ({ type: 'auction_review', id: i.reviewId }),
  handler(ctx, input) {
    const repo = ctx.tx.repo(reviewRepo);
    const row = repo.get(input.reviewId);
    if (!row) return err(appError('NOT_FOUND'));
    const d = row.data;

    // V01: moderator role + conflict of interest
    const conflict = checkModeratorConflict(ctx, d.auctionId);
    if (!conflict.ok) return conflict;
    const moderatorId = conflict.value;

    // Idempotent repeat if already voided
    if (d.status === 'voided' && d.voidCid && input.confirm) {
      return ok({
        reviewId: d.id,
        revision: row.revision,
        voidCid: d.voidCid,
        ...(d.enforcementActionId ? { enforcementActionId: d.enforcementActionId } : {}),
        ...(d.moderationCaseId ? { moderationCaseId: d.moderationCaseId } : {}),
        status: 'voided' as const,
      });
    }

    if (row.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION'));
    if (d.status !== 'void_proposed' || !d.proposedBy || !d.voidReason) {
      return err(appError('CONFLICT_STATE', { params: { state: d.status } }));
    }

    // V04: two-person confirmation rule — confirming moderator MUST differ from proposing moderator!
    if (moderatorId === d.proposedBy) {
      return err(appError('FORBIDDEN', { params: { reason: 'two_moderator_rule' } }));
    }

    const nowMs = ctx.clock.now();
    const nowIso = ctx.clock.iso();

    // Check 72h proposal lapse (T03)
    if (d.proposalExpiresAt && nowMs > parseIso(d.proposalExpiresAt)) {
      const next: AuctionReviewData = { ...d, status: 'in_review' };
      delete next.proposedBy;
      delete next.proposedAt;
      delete next.proposalExpiresAt;
      delete next.voidReason;
      const lapsed = repo.put(d.id, next, { expectedRevision: row.revision });
      if (!lapsed.ok) return lapsed;
      appendReviewAudit(ctx.tx, {
        tenantId: ctx.tenantId,
        reviewId: d.id,
        auctionId: d.auctionId,
        action: 'void_lapsed',
        actorId: moderatorId,
        at: nowIso,
        summary: 'Void proposal lapsed after 72h',
      });
      return err(appError('CONFLICT_STATE', { params: { reason: 'proposal_lapsed' } }));
    }

    // Second moderator rejects proposal -> return to in_review
    if (!input.confirm) {
      const next: AuctionReviewData = { ...d, status: 'in_review' };
      delete next.proposedBy;
      delete next.proposedAt;
      delete next.proposalExpiresAt;
      delete next.voidReason;
      const put = repo.put(d.id, next, { expectedRevision: row.revision });
      if (!put.ok) return put;
      const audit = appendReviewAudit(ctx.tx, {
        tenantId: ctx.tenantId,
        reviewId: d.id,
        auctionId: d.auctionId,
        action: 'void_rejected',
        actorId: moderatorId,
        at: nowIso,
        summary: 'Second moderator rejected void proposal',
      });
      if (!audit.ok) return audit;
      return ok({ reviewId: d.id, revision: put.value.revision, status: 'in_review' as const });
    }

    // Re-check V05 voidability before signing
    const resultRow = findResultByAuction(ctx.tx, d.auctionId);
    const voidable = checkResultVoidable(resultRow?.data, nowMs);
    if (!voidable.ok) return voidable;
    const result = voidable.value;

    const auction = ctx.tx.repo(auctionRepo).get(d.auctionId)?.data;
    if (!auction || !auction.termsCid) return err(appError('NOT_FOUND'));

    // Record F12.S02.M01 host-policy EnforcementAction atomically; failure leaves review in void_proposed! (T16)
    const enforcementPort = ctx.ports[FRAUD_PORTS.hostPolicyEnforcement] as HostPolicyEnforcementPort | undefined;
    let enforcementActionId: string;
    let moderationCaseId: string;
    if (enforcementPort) {
      const rec = enforcementPort.recordHostPolicy(ctx.tx, {
        source: 'auction_review',
        hostRef: d.id,
        kind: 'remove_from_index',
        targetRef: d.auctionId,
        subject: auction.sellerId,
        proposerKey: d.proposedBy,
        deciderKey: moderatorId,
        reason: d.voidReason,
        ruleRefs: d.ruleRefs ?? ['host-policy/v1'],
        factsSummary: d.factsSummary ?? 'Host voided auction result under published hosting policy.',
      });
      if (!rec.ok) return err(appError('DEPENDENCY_UNAVAILABLE', { params: { port: 'hostPolicyEnforcement' } }));
      enforcementActionId = rec.value.actionId;
      moderationCaseId = rec.value.caseId;
    } else {
      enforcementActionId = ctx.ids.next();
      moderationCaseId = ctx.ids.next();
    }

    // Sign host void statement (classrup.auctions.void/v1): names NO individual, reason category only!
    const hostSigner = ctx.ports[FRAUD_PORTS.hostSigner] as FraudEnvelopeSignerPort | undefined;
    const signedVoid = signOrSynthesize(hostSigner, {
      v: 1,
      type: VOID_STATEMENT_TYPE,
      author: auction.hostKeyId,
      createdAt: nowIso,
      seq: 1,
      prev: result.resultCid,
      payload: {
        auctionId: d.auctionId,
        termsCid: auction.termsCid,
        resultCid: result.resultCid,
        resultId: result.id,
        reason: d.voidReason,
        decidedAt: nowIso,
      },
      ext: { stream: voidStreamOf(d.auctionId) },
    });
    if (!signedVoid.ok) return signedVoid;

    // Move host's own result row to voided in the same host transaction
    const voidedResult = markHostResultVoided(ctx.tx, {
      auctionId: d.auctionId,
      voidCid: signedVoid.value.cid,
      reason: d.voidReason,
    });
    if (!voidedResult.ok) return voidedResult;

    const put = repo.put(
      d.id,
      {
        ...d,
        status: 'voided',
        decision: 'void_result',
        confirmedBy: moderatorId,
        voidCid: signedVoid.value.cid,
        voidEnvelope: signedVoid.value,
        enforcementActionId,
        moderationCaseId,
        decidedAt: nowIso,
      },
      { expectedRevision: row.revision },
    );
    if (!put.ok) return put;

    const audit = appendReviewAudit(ctx.tx, {
      tenantId: ctx.tenantId,
      reviewId: d.id,
      auctionId: d.auctionId,
      action: 'void_confirmed',
      actorId: moderatorId,
      at: nowIso,
      summary: `Confirmed void (${d.voidReason}) voidCid=${signedVoid.value.cid}`,
    });
    if (!audit.ok) return audit;

    // Build participant list for host-local auctions.result.voided
    const bidderDids = distinctBidderDids(ctx.tx, d.auctionId);
    const parties: { did: string; role: 'seller' | 'winner' | 'bidder' }[] = [
      { did: auction.sellerId, role: 'seller' },
    ];
    if (result.winnerId) parties.push({ did: result.winnerId, role: 'winner' });
    for (const did of bidderDids) {
      if (did !== auction.sellerId && did !== result.winnerId) parties.push({ did, role: 'bidder' });
    }

    ctx.emit(resultVoidedEvent, {
      aggregate: { type: 'auction', id: d.auctionId },
      revision: put.value.revision,
      payload: {
        auctionId: d.auctionId,
        resultId: result.id,
        sellerId: auction.sellerId,
        ...(result.winnerId ? { winnerId: result.winnerId } : {}),
        parties,
        reason: d.voidReason,
        voidCid: signedVoid.value.cid,
        decidedAt: nowIso,
        ...(d.subjectKeys ? { subjectKeys: d.subjectKeys } : {}),
      },
    });

    ctx.emit(reviewClosedEvent, {
      aggregate: { type: 'auction_review', id: d.id },
      revision: put.value.revision,
      payload: {
        reviewId: d.id,
        auctionId: d.auctionId,
        decision: 'void_result',
        voided: true,
        voidReason: d.voidReason,
        confirmedCheckIds: d.confirmedCheckIds,
      },
    });

    const notify = ctx.ports[FRAUD_PORTS.notify] as FraudNotifyPort | undefined;
    if (notify) {
      for (const party of parties) {
        notify.dispatch({
          userDid: party.did,
          channel: 'push',
          category: 'auctions',
          templateKey: 'notify.tpl.auctions.voided',
          ref: { type: 'auction', id: d.auctionId },
          collapseKey: `${d.auctionId}:void`,
          hookSource: 'auction_host',
        });
      }
    }
    ctx.log.info('review.closed', { reviewId: d.id, auctionId: d.auctionId, decision: 'void_result', correlationId: ctx.correlationId });

    return ok({
      reviewId: d.id,
      revision: put.value.revision,
      voidCid: signedVoid.value.cid,
      enforcementActionId,
      moderationCaseId,
      status: 'voided' as const,
    });
  },
});

export const rescindVoidCommand = defineCommand({
  name: 'auctions.review.rescind_void',
  module: FRAUD_MODULE_ID,
  capability: CAP_REVIEW_RESCIND,
  input: rescindVoidInput,
  output: rescindVoidOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  resource: (i) => ({ type: 'auction_review', id: i.reviewId }),
  handler(ctx, input) {
    if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
    if (ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));

    const repo = ctx.tx.repo(reviewRepo);
    const row = repo.get(input.reviewId);
    if (!row) return err(appError('NOT_FOUND'));
    const d = row.data;

    // Idempotent if rescission already signed
    if (d.rescissionCid) return ok({ reviewId: d.id, rescissionCid: d.rescissionCid });

    // V09: only after appealOutcome === overturned on a voided review
    if (d.status !== 'voided' || !d.voidCid || d.appealOutcome !== 'overturned') {
      return err(appError('CONFLICT_STATE', { params: { state: d.status, appealOutcome: d.appealOutcome } }));
    }

    const auction = ctx.tx.repo(auctionRepo).get(d.auctionId)?.data;
    if (!auction) return err(appError('NOT_FOUND'));

    const nowIso = ctx.clock.iso();
    const hostSigner = ctx.ports[FRAUD_PORTS.hostSigner] as FraudEnvelopeSignerPort | undefined;
    const signedRescission = signOrSynthesize(hostSigner, {
      v: 1,
      type: VOID_RESCISSION_STATEMENT_TYPE,
      author: auction.hostKeyId,
      createdAt: nowIso,
      seq: 2,
      prev: d.voidCid,
      payload: {
        voidCid: d.voidCid,
        auctionId: d.auctionId,
        appealDecisionCid: input.appealDecisionCid,
        decidedAt: nowIso,
      },
      ext: { stream: voidStreamOf(d.auctionId) },
    });
    if (!signedRescission.ok) return signedRescission;

    // Advisory only — terminal status stays 'voided' and sale is NOT reopened!
    const put = repo.put(
      d.id,
      {
        ...d,
        rescissionCid: signedRescission.value.cid,
        rescissionEnvelope: signedRescission.value,
      },
      { expectedRevision: row.revision },
    );
    if (!put.ok) return put;

    const audit = appendReviewAudit(ctx.tx, {
      tenantId: ctx.tenantId,
      reviewId: d.id,
      auctionId: d.auctionId,
      action: 'void_rescinded',
      actorId: ctx.actor.id ?? 'system',
      at: nowIso,
      summary: `Issued advisory rescission for appeal=${input.appealId}`,
    });
    if (!audit.ok) return audit;

    return ok({ reviewId: d.id, rescissionCid: signedRescission.value.cid });
  },
});

export const receiveVoidCommand = defineCommand({
  name: 'auctions.review.receive_void',
  module: FRAUD_MODULE_ID,
  capability: CAP_REVIEW_RECEIVE,
  input: receiveVoidInput,
  output: receiveVoidOutput,
  idempotent: true,
  surface: 'vault',
  auth: 'required',
  handler(ctx, input) {
    if (ctx.actor.kind === 'anonymous' || !ctx.actor.id) return err(appError('UNAUTHENTICATED'));
    const parsed = parseVoidEnvelope(input.envelope);
    if (!parsed.ok) return parsed;
    const { strict, envelope } = parsed.value;

    const rawPayload = envelope.payload as Record<string, unknown>;
    const auctionId = typeof rawPayload?.['auctionId'] === 'string' ? rawPayload['auctionId'] : undefined;
    if (!auctionId) return err(resultErrors.make('AUCTIONS_RESULT_INVALID'));

    const auction = ctx.tx.repo(auctionRepo).get(auctionId)?.data;
    const verified = verifyProtocolEnvelope(strict);
    if (
      !verified.ok ||
      verified.value.cid !== envelope.cid ||
      (auction && (verified.value.author !== auction.hostKeyId || verified.value.signerKey !== auction.hostKeyId))
    ) {
      quarantineVoidStatement(ctx, auctionId, envelope.cid, envelope.type, 'host_sig_invalid', envelope);
      return err(resultErrors.make('AUCTIONS_RESULT_INVALID', { params: { reason: 'host_sig_invalid' } }));
    }

    if (envelope.type === VOID_STATEMENT_TYPE) {
      const vp = voidStatementPayloadSchema.safeParse(envelope.payload);
      if (!vp.success || (auction?.termsCid && vp.data.termsCid !== auction.termsCid)) {
        quarantineVoidStatement(ctx, auctionId, envelope.cid, envelope.type, 'void_payload_invalid', envelope);
        return err(resultErrors.make('AUCTIONS_RESULT_INVALID'));
      }
      const existing = ctx.tx.repo(voidStatementRepo).get(envelope.cid);
      if (existing) return ok({ accepted: true, kind: 'void' as const });

      const resultRow = findResultByAuction(ctx.tx, vp.data.auctionId);
      const resolvedResultId = vp.data.resultId ?? resultRow?.id ?? vp.data.auctionId;
      const put = ctx.tx.repo(voidStatementRepo).put(
        envelope.cid,
        {
          id: envelope.cid,
          tenantId: ctx.tenantId,
          auctionId: vp.data.auctionId,
          ...(resultRow ? { resultId: resultRow.id } : vp.data.resultId ? { resultId: vp.data.resultId } : {}),
          kind: 'void',
          statementCid: envelope.cid,
          voidCid: envelope.cid,
          reason: vp.data.reason,
          decidedAt: vp.data.decidedAt,
          receivedAt: ctx.clock.iso(),
          envelope,
        },
        { expectedRevision: 0 },
      );
      if (!put.ok) return put;

      // Vault-derived auctions.result.voided: local principal only, NEVER subjectKeys!
      const role: 'seller' | 'winner' | 'bidder' =
        auction && ctx.actor.id === auction.sellerId
          ? 'seller'
          : resultRow?.data.winnerId === ctx.actor.id
            ? 'winner'
            : 'bidder';
      ctx.emit(resultVoidedEvent, {
        aggregate: { type: 'auction', id: vp.data.auctionId },
        revision: put.value.revision,
        payload: {
          auctionId: vp.data.auctionId,
          resultId: resolvedResultId,
          ...(auction ? { sellerId: auction.sellerId } : {}),
          ...(resultRow?.data.winnerId ? { winnerId: resultRow.data.winnerId } : {}),
          parties: [{ did: ctx.actor.id, role }],
          reason: vp.data.reason,
          voidCid: envelope.cid,
          decidedAt: vp.data.decidedAt,
        },
      });
      return ok({ accepted: true, kind: 'void' as const });
    }

    if (envelope.type === VOID_RESCISSION_STATEMENT_TYPE) {
      const rp = voidRescissionPayloadSchema.safeParse(envelope.payload);
      if (!rp.success) {
        quarantineVoidStatement(ctx, auctionId, envelope.cid, envelope.type, 'rescission_payload_invalid', envelope);
        return err(resultErrors.make('AUCTIONS_RESULT_INVALID'));
      }
      const existing = ctx.tx.repo(voidStatementRepo).get(envelope.cid);
      if (existing) return ok({ accepted: true, kind: 'rescission' as const });

      const resultRow = findResultByAuction(ctx.tx, rp.data.auctionId);
      const put = ctx.tx.repo(voidStatementRepo).put(
        envelope.cid,
        {
          id: envelope.cid,
          tenantId: ctx.tenantId,
          auctionId: rp.data.auctionId,
          ...(resultRow ? { resultId: resultRow.id } : {}),
          kind: 'rescission',
          statementCid: envelope.cid,
          voidCid: rp.data.voidCid,
          appealDecisionCid: rp.data.appealDecisionCid,
          decidedAt: rp.data.decidedAt,
          receivedAt: ctx.clock.iso(),
          envelope,
        },
        { expectedRevision: 0 },
      );
      if (!put.ok) return put;

      // Attach advisory rescissionCid to local AuctionResult without changing its state
      if (resultRow?.data.hostVoid && resultRow.data.hostVoid.voidCid === rp.data.voidCid) {
        ctx.tx.repo(resultRepo).put(
          resultRow.id,
          {
            ...resultRow.data,
            hostVoid: { ...resultRow.data.hostVoid, rescissionCid: envelope.cid },
          },
          { expectedRevision: resultRow.revision },
        );
      }
      return ok({ accepted: true, kind: 'rescission' as const });
    }

    return err(resultErrors.make('AUCTIONS_RESULT_INVALID', { params: { reason: 'unknown_statement_type' } }));
  },
});

// ------------------------------------------------------------------ Queries (2)

export const listReviewsQuery = defineQuery({
  name: 'auctions.review.list',
  module: FRAUD_MODULE_ID,
  capability: CAP_REVIEW_READ,
  input: listReviewsInput,
  output: listReviewsOutput,
  surface: 'relay',
  auth: 'required',
  handler(ctx: QueryContext, input) {
    if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
    if (!isHostModerator(ctx.actor) && ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));

    const page = ctx.tx.repo(reviewRepo).query({
      where: {
        ...(input.status ? { status: input.status } : {}),
        ...(input.priority ? { priority: input.priority } : {}),
      },
      ...(input.cursor ? { cursor: input.cursor } : {}),
      limit: input.limit ?? 50,
    });
    if (!page.ok) return page;
    return ok({
      items: page.value.items.map((r) => ({ ...r.data, revision: r.revision })),
      ...(page.value.nextCursor ? { nextCursor: page.value.nextCursor } : {}),
    });
  },
});

export const getReviewQuery = defineQuery({
  name: 'auctions.review.get',
  module: FRAUD_MODULE_ID,
  capability: CAP_REVIEW_READ,
  input: getReviewInput,
  output: getReviewOutput,
  surface: 'relay',
  auth: 'required',
  handler(ctx: QueryContext, input) {
    if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
    if (!isHostModerator(ctx.actor) && ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));

    const row = ctx.tx.repo(reviewRepo).get(input.reviewId);
    if (!row) return err(appError('NOT_FOUND'));
    const audits = loadReviewAuditEntries(ctx.tx, row.id);
    return ok({
      review: { ...row.data, revision: row.revision },
      evidenceSummary: {
        snapshotCount: row.data.evidenceSnapshotIds.length,
        auditCount: audits.length,
        auditChainValid: verifyReviewAuditChain(audits),
        ...(row.data.frozenRefs ? { frozenRefs: row.data.frozenRefs } : {}),
      },
    });
  },
});

// ------------------------------------------------------------------ Subscribers (7)

export const onShillSuspectedFraudSubscriber = defineSubscriber({
  name: 'auctions.fraud_shill_suspected',
  module: FRAUD_MODULE_ID,
  events: [fraudShillSuspectedView],
  handler(ctx, env) {
    // Only high-priority scores (>= 85) auto-open/merge a review; 60..84 stay in anti-shill queue
    if (env.payload.score < SHILL_HIGH_PRIORITY_THRESHOLD) return ok(undefined);
    const res = openOrMergeReviewInternal(ctx, {
      auctionId: env.payload.auctionId,
      trigger: { kind: 'shill_suspected', ref: env.payload.checkId },
      priority: 'high',
    });
    if (!res.ok && res.error.code === 'AUCTIONS_REVIEW_DUPLICATE') return ok(undefined);
    return res.ok ? ok(undefined) : res;
  },
});

export const onReportReceivedFraudSubscriber = defineSubscriber({
  name: 'auctions.fraud_report_received',
  module: FRAUD_MODULE_ID,
  events: [fraudReportReceivedView],
  handler(ctx, env) {
    const p = env.payload;
    let auctionId: string | undefined;
    if (p.targetType === 'auction') {
      if (ctx.tx.repo(auctionRepo).get(p.targetId)) auctionId = p.targetId;
    } else if (p.targetType === 'listing') {
      const page = ctx.tx.repo(auctionRepo).query({ where: { listing: p.targetId }, limit: 10 });
      if (page.ok && page.value.items[0]) auctionId = page.value.items[0].id;
    } else if (p.targetType === 'bid') {
      const bid = ctx.tx.repo(bidRepo).get(p.targetId);
      if (bid && ctx.tx.repo(auctionRepo).get(bid.data.auctionId)) auctionId = bid.data.auctionId;
    }
    if (!auctionId) return ok(undefined);

    const res = openOrMergeReviewInternal(ctx, {
      auctionId,
      trigger: { kind: 'report', ref: p.receiptId },
      priority: 'normal',
      ...(p.snapshotId ? { snapshotId: p.snapshotId } : {}),
    });
    if (!res.ok && res.error.code === 'AUCTIONS_REVIEW_DUPLICATE') return ok(undefined);
    return res.ok ? ok(undefined) : res;
  },
});

export const onNonPaymentFraudSubscriber = defineSubscriber({
  name: 'auctions.fraud_non_payment',
  module: FRAUD_MODULE_ID,
  events: [fraudNonPaymentView],
  handler(ctx, env) {
    // Open or merge winner_defaults trigger when winner has >= 2 non-payment reports in 30 days
    const cutoffIso = new Date(ctx.clock.now() - WINNER_DEFAULTS_WINDOW_MS).toISOString();
    const page = ctx.tx.repo(resultRepo).query({ limit: 500 });
    if (!page.ok) return page;
    const count = page.value.items.filter(
      (r) =>
        r.data.winnerId === env.payload.winnerId &&
        r.data.nonPaymentReportCid !== undefined &&
        (r.data.nonPaymentRecordedAt ?? r.data.closedAtHost) >= cutoffIso,
    ).length;
    if (count < WINNER_DEFAULTS_TRIGGER_COUNT) return ok(undefined);

    const res = openOrMergeReviewInternal(ctx, {
      auctionId: env.payload.auctionId,
      trigger: { kind: 'winner_defaults', ref: env.payload.reportCid },
      priority: 'normal',
    });
    if (!res.ok && res.error.code === 'AUCTIONS_REVIEW_DUPLICATE') return ok(undefined);
    return res.ok ? ok(undefined) : res;
  },
});

export const onAuctionClosedFraudSubscriber = defineSubscriber({
  name: 'auctions.fraud_auction_closed',
  module: FRAUD_MODULE_ID,
  events: [fraudAuctionClosedView],
  handler(ctx, env) {
    const open = findOpenReviewForAuction(ctx.tx, env.payload.auctionId);
    if (!open || open.data.resultId === env.payload.resultId) return ok(undefined);
    const nextPriority: ReviewPriority = env.payload.outcome === 'won' ? 'high' : open.data.priority;
    const put = ctx.tx.repo(reviewRepo).put(
      open.id,
      { ...open.data, resultId: env.payload.resultId, priority: nextPriority },
      { expectedRevision: open.revision },
    );
    return put.ok ? ok(undefined) : put;
  },
});

export const onListingEditedFraudSubscriber = defineSubscriber({
  name: 'auctions.fraud_listing_edited',
  module: FRAUD_MODULE_ID,
  events: [fraudListingEditedView],
  handler(ctx, env) {
    const page = ctx.tx.repo(auctionRepo).query({ where: { listing: env.payload.listingId }, limit: 20 });
    if (!page.ok) return page;
    for (const row of page.value.items) {
      if (row.data.bidCount <= 0) continue;
      if (env.payload.listingCid && !row.data.listingCidHistory.includes(env.payload.listingCid)) {
        ctx.tx.repo(auctionRepo).put(
          row.id,
          { ...row.data, listingCidHistory: [...row.data.listingCidHistory, env.payload.listingCid] },
          { expectedRevision: row.revision },
        );
      }
      const res = openOrMergeReviewInternal(ctx, {
        auctionId: row.id,
        trigger: { kind: 'listing_changed', ref: env.payload.listingCid ?? env.eventId },
        priority: env.payload.material ? 'high' : 'normal',
      });
      if (!res.ok && res.error.code !== 'AUCTIONS_REVIEW_DUPLICATE') return res;
    }
    return ok(undefined);
  },
});

export const onAppealDecidedFraudSubscriber = defineSubscriber({
  name: 'auctions.fraud_appeal_decided',
  module: FRAUD_MODULE_ID,
  events: [fraudAppealDecidedView],
  handler(ctx, env) {
    // Ignore vault-origin copies; only relay-origin appeal decisions apply on the host!
    if (env.payload.origin === 'vault' || env.provenance.origin.startsWith('vault:')) return ok(undefined);

    const page = ctx.tx.repo(reviewRepo).query({ where: { enforcementAction: env.payload.actionId }, limit: 5 });
    if (!page.ok) return page;
    const row = page.value.items[0];
    if (!row) return ok(undefined);
    const d = row.data;

    const nowIso = ctx.clock.iso();
    let rescissionCid = d.rescissionCid;
    let rescissionEnvelope = d.rescissionEnvelope;

    if (env.payload.outcome === 'overturned' && d.status === 'voided' && d.voidCid && !d.rescissionCid) {
      const auction = ctx.tx.repo(auctionRepo).get(d.auctionId)?.data;
      if (auction) {
        const hostSigner = ctx.ports[FRAUD_PORTS.hostSigner] as FraudEnvelopeSignerPort | undefined;
        const signed = signOrSynthesize(hostSigner, {
          v: 1,
          type: VOID_RESCISSION_STATEMENT_TYPE,
          author: auction.hostKeyId,
          createdAt: nowIso,
          seq: 2,
          prev: d.voidCid,
          payload: {
            voidCid: d.voidCid,
            auctionId: d.auctionId,
            appealDecisionCid: env.payload.appealDecisionCid ?? env.payload.appealId,
            decidedAt: nowIso,
          },
          ext: { stream: voidStreamOf(d.auctionId) },
        });
        if (signed.ok) {
          rescissionCid = signed.value.cid;
          rescissionEnvelope = signed.value;
        }
      }
    }

    const put = ctx.tx.repo(reviewRepo).put(
      d.id,
      {
        ...d,
        appealOutcome: env.payload.outcome,
        ...(env.payload.outcome === 'reduced' && env.payload.reducedTo ? { appealReducedTo: env.payload.reducedTo } : {}),
        ...(rescissionCid ? { rescissionCid } : {}),
        ...(rescissionEnvelope ? { rescissionEnvelope } : {}),
      },
      { expectedRevision: row.revision },
    );
    if (!put.ok) return put;

    const audit = appendReviewAudit(ctx.tx, {
      tenantId: ctx.tenantId,
      reviewId: d.id,
      auctionId: d.auctionId,
      action: env.payload.outcome === 'overturned' ? 'void_rescinded' : 'appeal_recorded',
      actorId: 'system',
      at: nowIso,
      summary: `Appeal ${env.payload.appealId} decided: ${env.payload.outcome}`,
    });
    return audit.ok ? ok(undefined) : audit;
  },
});

export const onDeletionCompletedFraudSubscriber = defineSubscriber({
  name: 'auctions.fraud_deletion_completed',
  module: FRAUD_MODULE_ID,
  events: [fraudDeletionCompletedView],
  handler(ctx, env) {
    const did = env.payload.did;
    const pseudonym = env.payload.pseudonym ?? `deleted:${env.payload.requestId ?? 'erased'}`;
    if (!did) return ok(undefined);
    const repo = ctx.tx.repo(reviewRepo);
    const page = repo.query({ limit: 500 });
    if (!page.ok) return page;
    for (const row of page.value.items) {
      const d = row.data;
      const touched =
        d.assigneeId === did ||
        d.proposedBy === did ||
        d.confirmedBy === did ||
        d.subjectKeys?.includes(did) === true;
      if (!touched) continue;
      const put = repo.put(
        row.id,
        {
          ...d,
          ...(d.assigneeId ? { assigneeId: d.assigneeId === did ? pseudonym : d.assigneeId } : {}),
          ...(d.proposedBy ? { proposedBy: d.proposedBy === did ? pseudonym : d.proposedBy } : {}),
          ...(d.confirmedBy ? { confirmedBy: d.confirmedBy === did ? pseudonym : d.confirmedBy } : {}),
          ...(d.subjectKeys ? { subjectKeys: d.subjectKeys.map((k) => (k === did ? pseudonym : k)) } : {}),
        },
        { expectedRevision: row.revision },
      );
      if (!put.ok) return put;
    }
    return ok(undefined);
  },
});

export const fraudCommands = [
  openReviewCommand,
  assignReviewCommand,
  dismissReviewCommand,
  cancelAuctionReviewCommand,
  proposeVoidCommand,
  confirmVoidCommand,
  rescindVoidCommand,
  receiveVoidCommand,
] as const;

export const fraudQueries = [listReviewsQuery, getReviewQuery] as const;

export const fraudSubscribers = [
  onShillSuspectedFraudSubscriber,
  onReportReceivedFraudSubscriber,
  onNonPaymentFraudSubscriber,
  onAuctionClosedFraudSubscriber,
  onListingEditedFraudSubscriber,
  onAppealDecidedFraudSubscriber,
  onDeletionCompletedFraudSubscriber,
] as const;

export const fraudDefinitions = [...fraudCommands, ...fraudQueries, ...fraudSubscribers] as const;
