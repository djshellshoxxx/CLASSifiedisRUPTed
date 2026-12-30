// F03.S02.M03 Service disputes: scope-based eligibility, automatic evidence pack assembly,
// single-path F09.S02.M02 case opening/withdrawal, deterministic simultaneous-open merging,
// and strictly non-executable resolution mapping (ADR-0009).
import {
  appError,
  defineCommand,
  defineQuery,
  defineSubscriber,
  err,
  ok,
  uuidv7String,
  z,
  type AnyDefinition,
  type AppError,
  type CommandContext,
  type ReadScope,
  type Result,
  type StoredRecord,
  type WriteScope,
} from '@classrup/kernel';
import { deriveDisputeCaseId, type DisputeReason } from '@classrup/commerce';
import {
  allRows,
  checkAndRecordRateWindow,
  createDeterministicParticipantPublisher,
  DAY_MS,
  defaultBlockPort,
  HOUR_MS,
  isLocalPrincipal,
  plainTextField,
  uuidAnySchema,
  verifyInboundStatementEnvelope,
  type ParticipantStatementPublisherPort,
  type PeerSyncRecord,
  type ServicesBlockPort,
  type StatementVerifyPort,
} from '../../shared.ts';
import { bookingRepo, type Booking } from '../quotes/index.ts';
import { milestoneRepo, type Milestone } from '../milestones/index.ts';
import {
  buildScopeKey,
  COUNTERPARTY_PENDING_FAIL_DAYS,
  DISPUTE_NOTICE_STATEMENT,
  DISPUTE_RECEIVE_CLOCK_TOLERANCE_HOURS,
  DISPUTE_WINDOW_DAYS,
  DISPUTE_WITHDRAWAL_STATEMENT,
  disputeLinkRepo,
  disputeNoticeStatementPayloadSchema,
  disputeQuarantineRepo,
  disputeRateRepo,
  disputeScopeSchema,
  disputesCommerceOpenedView,
  disputesCommerceResolvedView,
  disputesCommerceWithdrawnView,
  disputesDeletionCompletedView,
  disputeStatementRepo,
  disputeWithdrawalStatementPayloadSchema,
  extraEvidenceInputSchema,
  MAX_CASE_OPEN_RETRIES,
  MAX_DISPUTES_PER_BOOKING,
  MAX_EVIDENCE_ITEMS,
  MAX_EXTRA_EVIDENCE_ITEMS,
  MAX_INBOUND_NOTICES_PER_SENDER_DAY,
  MAX_OPEN_DISPUTES_PER_DAY,
  MILESTONE_REQUIRED_SCOPES,
  resolveDisputeOutcomeMapping,
  SCOPE_TO_COMMERCE_REASON,
  SERVICES_DISPUTES_MODULE,
  servicesDisputeClosedEvent,
  servicesDisputeOpenedEvent,
  servicesDisputesErrors,
  type AllowedNextStep,
  type DisputeScope,
  type EvidenceRef,
  type ExtraEvidenceInput,
  type ServiceDisputeLink,
} from './schema.ts';

export * from './schema.ts';

/** Port to F09.S02.M02 commerce.dispute.open and commerce.dispute.withdraw (single case-creation path). */
export interface CommerceDisputePort {
  open(
    ctx: CommandContext,
    input: {
      readonly contextRef: { readonly type: 'booking'; readonly id: string };
      readonly reason: DisputeReason;
      readonly description: string;
      readonly respondentIds: readonly string[];
      readonly serviceScope: {
        readonly scope: DisputeScope;
        readonly scopeKey: string;
        readonly milestoneId?: string;
      };
      readonly idempotencyRef: string;
    },
  ): Promise<Result<{ readonly caseId: string }, AppError>> | Result<{ readonly caseId: string }, AppError>;
  withdraw(
    ctx: CommandContext,
    input: { readonly caseId: string },
  ): Promise<Result<void, AppError>> | Result<void, AppError>;
}

/** Optional attachment presence check so missing local files are flagged `{ missing: true }` in the evidence pack. */
export interface DisputeAttachmentCheckPort {
  hasAttachment(tx: ReadScope, attachmentId: string): boolean;
}

export interface ServicesDisputesOptions {
  localPrincipal(): string;
  readonly publisher?: ParticipantStatementPublisherPort;
  readonly verifyStatement?: StatementVerifyPort;
  readonly blocks?: ServicesBlockPort;
  readonly commerceDispute?: CommerceDisputePort;
  readonly attachmentCheck?: DisputeAttachmentCheckPort;
}

function recordDisputeStatement(
  tx: WriteScope,
  params: {
    readonly cid: string;
    readonly linkId: string;
    readonly bookingId: string;
    readonly type: string;
    readonly author: string;
    readonly payload: unknown;
    readonly envelope?: z.output<typeof disputeStatementRepo.schema>['envelope'];
    readonly at: string;
  },
): Result<void, AppError> {
  if (tx.repo(disputeStatementRepo).get(params.cid)) return ok(undefined);
  const saved = tx.repo(disputeStatementRepo).put(
    params.cid,
    {
      cid: params.cid,
      linkId: params.linkId,
      bookingId: params.bookingId,
      type: params.type,
      author: params.author,
      payload: params.payload,
      ...(params.envelope ? { envelope: params.envelope } : {}),
      recordedAt: params.at,
    },
    { expectedRevision: 0 },
  );
  return saved.ok ? ok(undefined) : saved;
}

function bookingDisputeLinks(tx: ReadScope, bookingId: string): StoredRecord<ServiceDisputeLink>[] {
  return allRows((c) =>
    tx.repo(disputeLinkRepo).query({ where: { booking: bookingId }, limit: 100, ...(c ? { cursor: c } : {}) }),
  );
}

function bookingMilestonesRead(tx: ReadScope, bookingId: string): Milestone[] {
  return allRows((c) =>
    tx.repo(milestoneRepo).query({ where: { booking: bookingId }, limit: 50, ...(c ? { cursor: c } : {}) }),
  ).map((r) => r.data);
}

/** Computes the 30-day dispute window end timestamp (later of booking end, last milestone activity, and cancellation). */
export function computeDisputeWindowEndsAt(booking: Booking, milestones: readonly Milestone[]): number {
  const candidates: number[] = [Date.parse(booking.createdAt)];
  if (booking.endUtc) candidates.push(Date.parse(booking.endUtc));
  if (booking.cancelledAt) candidates.push(Date.parse(booking.cancelledAt));
  for (const m of milestones) {
    candidates.push(Date.parse(m.updatedAt));
  }
  const latestActivity = Math.max(...candidates.filter((n) => !Number.isNaN(n)));
  return latestActivity + DISPUTE_WINDOW_DAYS * DAY_MS;
}

/** Automatically assembles the evidence pack (cids + hashes only, never deliverable bytes). */
export function assembleEvidencePack(
  tx: ReadScope,
  booking: Booking,
  milestones: readonly Milestone[],
  targetMilestone?: Milestone,
  extraEvidence?: readonly ExtraEvidenceInput[],
  attachmentCheck?: DisputeAttachmentCheckPort,
): EvidenceRef[] {
  const pack: EvidenceRef[] = [];
  const seenCids = new Set<string>();
  const addStmt = (cid: string | undefined) => {
    if (!cid || seenCids.has(cid) || pack.length >= MAX_EVIDENCE_ITEMS) return;
    seenCids.add(cid);
    pack.push({ kind: 'statement', cid });
  };

  // Invariant: ALWAYS includes booking confirmation and quote CIDs.
  addStmt(booking.quoteCid);
  addStmt(booking.acceptanceCid);
  addStmt(booking.confirmationCid);
  addStmt(booking.cancellationCid);

  const scopeMilestones = targetMilestone ? [targetMilestone] : milestones;
  for (const m of scopeMilestones) {
    for (const sub of m.submissions) {
      addStmt(sub.cid);
      for (const deliv of sub.deliverables) {
        if (pack.length >= MAX_EVIDENCE_ITEMS) break;
        if (deliv.kind === 'attachment' && deliv.attachmentId) {
          const present = attachmentCheck ? attachmentCheck.hasAttachment(tx, deliv.attachmentId) : true;
          pack.push({
            kind: 'attachment',
            attachmentId: deliv.attachmentId,
            sha256: deliv.sha256,
            ...(present ? {} : { missing: true }),
          });
        }
      }
    }
    addStmt(m.approvalCid);
  }

  for (const extra of extraEvidence ?? []) {
    if (pack.length >= MAX_EVIDENCE_ITEMS) break;
    if (extra.kind === 'statement' && extra.cid && seenCids.has(extra.cid)) continue;
    if (extra.cid) seenCids.add(extra.cid);
    const missing =
      extra.kind === 'attachment' && extra.attachmentId && attachmentCheck
        ? !attachmentCheck.hasAttachment(tx, extra.attachmentId)
        : false;
    pack.push({
      kind: extra.kind,
      ...(extra.cid ? { cid: extra.cid } : {}),
      ...(extra.attachmentId ? { attachmentId: extra.attachmentId } : {}),
      sha256: extra.sha256,
      ...(missing ? { missing: true } : {}),
    });
  }

  return pack;
}

/** Validates V01, V02, V03, V04, V06, V08, V09 eligibility for opening or ingesting a service dispute. */
function checkDisputeEligibility(params: {
  readonly tx: ReadScope;
  readonly booking: Booking;
  readonly actorDid: string;
  readonly scope: DisputeScope;
  readonly milestoneId?: string;
  readonly nowMs: number;
  readonly windowToleranceMs: number;
  readonly allowSimultaneousOpenFromOtherParty: boolean;
}): Result<{ readonly milestone?: Milestone; readonly windowEndsAt: string }, AppError> {
  const { tx, booking, actorDid, scope, milestoneId, nowMs, windowToleranceMs, allowSimultaneousOpenFromOtherParty } = params;

  // V01: party of the booking AND booking has a confirmation statement.
  if ((booking.clientId !== actorDid && booking.providerId !== actorDid) || !booking.confirmationCid) {
    return err(appError('FORBIDDEN'));
  }

  // V06: milestoneId present IFF scope in {not_delivered, quality, payment_not_received}.
  const needsMilestone = MILESTONE_REQUIRED_SCOPES.has(scope);
  if (needsMilestone && !milestoneId) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'milestoneId', code: 'REQUIRED_FOR_SCOPE' }] }));
  }
  if (!needsMilestone && milestoneId !== undefined) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'milestoneId', code: 'FORBIDDEN_FOR_SCOPE' }] }));
  }

  const milestones = bookingMilestonesRead(tx, booking.id);
  let targetMilestone: Milestone | undefined;
  if (milestoneId) {
    targetMilestone = milestones.find((m) => m.id === milestoneId);
    if (!targetMilestone) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'milestoneId', code: 'NOT_IN_BOOKING' }] }));
    }
  }

  // V02: within 30-day window (+ optional 24h receiving tolerance).
  const windowEndsMs = computeDisputeWindowEndsAt(booking, milestones);
  const windowEndsAt = new Date(windowEndsMs).toISOString();
  if (nowMs > windowEndsMs + windowToleranceMs) {
    return err(servicesDisputesErrors.make('SERVICES_DISPUTE_WINDOW_CLOSED'));
  }

  // V09: scope fits current booking and milestone state.
  let eligible = false;
  switch (scope) {
    case 'not_delivered':
    case 'quality':
      eligible =
        ['confirmed', 'in_progress', 'completed', 'cancelled', 'disputed'].includes(booking.status) &&
        targetMilestone !== undefined &&
        targetMilestone.status !== 'cancelled';
      break;
    case 'payment_not_received':
      eligible = targetMilestone !== undefined && targetMilestone.status === 'approved';
      break;
    case 'no_show':
      eligible = booking.startUtc !== undefined && Date.parse(booking.startUtc) < nowMs;
      break;
    case 'cancellation_fee':
      eligible = booking.status === 'cancelled' && booking.lateFeeClaim !== undefined;
      break;
    case 'scope_change':
    case 'other':
      eligible = booking.confirmationCid !== undefined;
      break;
  }
  if (!eligible) {
    return err(servicesDisputesErrors.make('SERVICES_DISPUTE_NOT_ELIGIBLE'));
  }

  const links = bookingDisputeLinks(tx, booking.id).map((r) => r.data);
  const scopeKey = buildScopeKey(booking.id, scope, milestoneId);

  // V03: unique scopeKey among non-withdrawn / non-link_failed links.
  if (links.some((l) => l.scopeKey === scopeKey && l.state !== 'withdrawn' && l.state !== 'link_failed')) {
    return err(servicesDisputesErrors.make('SERVICES_DISPUTE_DUPLICATE', { params: { reason: 'duplicate_scope' } }));
  }

  // V04: at most 3 disputes per booking counting linked or resolved.
  const counted = links.filter((l) => l.state === 'linked' || l.state === 'resolved').length;
  if (counted >= MAX_DISPUTES_PER_BOOKING) {
    return err(servicesDisputesErrors.make('SERVICES_DISPUTE_LIMIT'));
  }

  // V08: at most one open link (pending_link or linked) per booking (except simultaneous opens from opposite party).
  const openLink = links.find((l) => l.state === 'pending_link' || l.state === 'linked');
  if (openLink) {
    if (!allowSimultaneousOpenFromOtherParty || openLink.openerId === actorDid) {
      return err(servicesDisputesErrors.make('SERVICES_DISPUTE_DUPLICATE', { params: { reason: 'booking_already_open' } }));
    }
  }

  return ok({ ...(targetMilestone ? { milestone: targetMilestone } : {}), windowEndsAt });
}

const openDisputeInput = z.strictObject({
  bookingId: uuidAnySchema,
  milestoneId: uuidAnySchema.optional(),
  scope: disputeScopeSchema,
  statement: plainTextField(20, 2000),
  extraEvidence: z.array(extraEvidenceInputSchema).max(MAX_EXTRA_EVIDENCE_ITEMS).optional(),
});

const withdrawDisputeInput = z.strictObject({
  linkId: uuidv7String(),
  expectedRevision: z.int().min(1),
});

const receiveDisputeInput = z.strictObject({
  envelope: z.unknown(),
  via: z.string().min(1).max(256).optional(),
});

const getDisputeInput = z.strictObject({
  linkId: uuidv7String(),
});

const previewEvidenceInput = z.strictObject({
  bookingId: uuidAnySchema,
  milestoneId: uuidAnySchema.optional(),
  scope: disputeScopeSchema,
});

/** Retries F09 case opening for a pending_link in the opener vault; marks link_failed after 3 failures. */
export async function retryPendingDisputeLink(
  ctx: CommandContext,
  linkId: string,
  commerceDispute: CommerceDisputePort,
): Promise<Result<{ readonly state: 'linked' | 'pending_link' | 'link_failed'; readonly disputeCaseId?: string }, AppError>> {
  const row = ctx.tx.repo(disputeLinkRepo).get(linkId);
  if (!row) return err(appError('NOT_FOUND'));
  const l = row.data;
  if (l.state !== 'pending_link' || l.role !== 'opener') return err(appError('CONFLICT_STATE'));

  const nowIso = ctx.clock.iso();
  const opened = await commerceDispute.open(ctx, {
    contextRef: { type: 'booking', id: l.bookingId },
    reason: SCOPE_TO_COMMERCE_REASON[l.scope],
    description: l.statement.slice(0, 1000),
    respondentIds: [l.counterpartyId],
    serviceScope: {
      scope: l.scope,
      scopeKey: l.scopeKey,
      ...(l.milestoneId ? { milestoneId: l.milestoneId } : {}),
    },
    idempotencyRef: l.id,
  });

  if (opened.ok) {
    const booking = ctx.tx.repo(bookingRepo).get(l.bookingId)?.data;
    const milestone = l.milestoneId ? ctx.tx.repo(milestoneRepo).get(l.milestoneId)?.data : undefined;
    const preDisputeState = {
      bookingStatus: booking?.status ?? 'confirmed',
      ...(milestone ? { milestoneStatus: milestone.status } : {}),
    };
    const saved = ctx.tx.repo(disputeLinkRepo).put(
      row.id,
      {
        ...l,
        state: 'linked',
        disputeCaseId: opened.value.caseId,
        preDisputeState,
        revision: row.revision + 1,
        updatedAt: nowIso,
      },
      { expectedRevision: row.revision },
    );
    if (!saved.ok) return saved;
    ctx.emit(servicesDisputeOpenedEvent, {
      aggregate: { type: 'service_dispute_link', id: l.id },
      revision: saved.value.revision,
      payload: {
        linkId: l.id,
        bookingId: l.bookingId,
        ...(l.milestoneId ? { milestoneId: l.milestoneId } : {}),
        scope: l.scope,
        openerId: l.openerId,
        counterpartyId: l.counterpartyId,
        clientId: l.clientId,
        providerId: l.providerId,
        disputeCaseId: opened.value.caseId,
        preDisputeState,
        origin: 'local',
      },
    });
    return ok({ state: 'linked', disputeCaseId: opened.value.caseId });
  }

  const nextRetries = l.retryCount + 1;
  if (nextRetries >= MAX_CASE_OPEN_RETRIES) {
    const saved = ctx.tx.repo(disputeLinkRepo).put(
      row.id,
      {
        ...l,
        state: 'link_failed',
        closeReason: 'link_failed',
        effect: 'none',
        allowedNextSteps: ['none'],
        retryCount: MAX_CASE_OPEN_RETRIES,
        revision: row.revision + 1,
        updatedAt: nowIso,
      },
      { expectedRevision: row.revision },
    );
    if (!saved.ok) return saved;
    ctx.emit(servicesDisputeClosedEvent, {
      aggregate: { type: 'service_dispute_link', id: l.id },
      revision: saved.value.revision,
      payload: {
        linkId: l.id,
        bookingId: l.bookingId,
        ...(l.milestoneId ? { milestoneId: l.milestoneId } : {}),
        clientId: l.clientId,
        providerId: l.providerId,
        reason: 'link_failed',
        effect: 'none',
      },
    });
    return ok({ state: 'link_failed' });
  }

  const saved = ctx.tx.repo(disputeLinkRepo).put(
    row.id,
    { ...l, retryCount: nextRetries, revision: row.revision + 1, updatedAt: nowIso },
    { expectedRevision: row.revision },
  );
  return saved.ok ? ok({ state: 'pending_link' }) : saved;
}

/** Expires counterparty pending_link records older than 7 days with no matching commerce.dispute.opened. */
export function sweepStaleCounterpartyDisputeLinks(
  ctx: CommandContext,
): Result<{ readonly failedLinkIds: readonly string[] }, AppError> {
  const cutoffMs = ctx.clock.now() - COUNTERPARTY_PENDING_FAIL_DAYS * DAY_MS;
  const nowIso = ctx.clock.iso();
  const pending = allRows((c) =>
    ctx.tx.repo(disputeLinkRepo).query({ where: { state: 'pending_link' }, limit: 500, ...(c ? { cursor: c } : {}) }),
  );
  const failedLinkIds: string[] = [];
  for (const row of pending) {
    const l = row.data;
    if (l.role !== 'counterparty') continue;
    if (Date.parse(l.pendingSince) > cutoffMs) continue;
    const saved = ctx.tx.repo(disputeLinkRepo).put(
      row.id,
      {
        ...l,
        state: 'link_failed',
        closeReason: 'link_failed',
        effect: 'none',
        allowedNextSteps: ['none'],
        revision: row.revision + 1,
        updatedAt: nowIso,
      },
      { expectedRevision: row.revision },
    );
    if (!saved.ok) return saved;
    failedLinkIds.push(row.id);
    ctx.emit(servicesDisputeClosedEvent, {
      aggregate: { type: 'service_dispute_link', id: l.id },
      revision: saved.value.revision,
      payload: {
        linkId: l.id,
        bookingId: l.bookingId,
        ...(l.milestoneId ? { milestoneId: l.milestoneId } : {}),
        clientId: l.clientId,
        providerId: l.providerId,
        reason: 'link_failed',
        effect: 'none',
      },
    });
  }
  return ok({ failedLinkIds });
}

export function disputesDefinitions(options: ServicesDisputesOptions) {
  const me = () => options.localPrincipal();
  const blocks = options.blocks ?? defaultBlockPort;
  const publisher: ParticipantStatementPublisherPort = options.publisher ?? createDeterministicParticipantPublisher();

  function quarantineNotice(
    ctx: CommandContext,
    code: string,
    cid?: string,
    author?: string,
    forReview = false,
  ): Result<{ readonly accepted: false; readonly quarantined: true; readonly code: string }, AppError> {
    const saved = ctx.tx.repo(disputeQuarantineRepo).put(
      ctx.ids.next(),
      { ...(cid ? { cid } : {}), ...(author ? { author } : {}), code, forReview, at: ctx.clock.iso() },
      { expectedRevision: 0 },
    );
    if (!saved.ok) return saved;
    return ok({ accepted: false as const, quarantined: true as const, code });
  }

  // 1. services.dispute.open
  const open = defineCommand({
    name: 'services.dispute.open',
    module: SERVICES_DISPUTES_MODULE,
    capability: 'services.dispute.open',
    idempotent: true,
    deliveryEligible: true,
    input: openDisputeInput,
    async handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const openerId = me();
      const bRow = ctx.tx.repo(bookingRepo).get(input.bookingId);
      if (!bRow) return err(appError('NOT_FOUND'));
      const booking = bRow.data;
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();

      // Local quota: 5 disputes opened per day per vault.
      const rateOk = checkAndRecordRateWindow(
        ctx.tx,
        ctx.tx.repo(disputeRateRepo),
        `open:${openerId}`,
        nowMs,
        DAY_MS,
        MAX_OPEN_DISPUTES_PER_DAY,
      );
      if (!rateOk.ok) return rateOk;

      // Note: a local block does NOT remove the right to open a dispute (exception to N7).
      const elig = checkDisputeEligibility({
        tx: ctx.tx,
        booking,
        actorDid: openerId,
        scope: input.scope,
        ...(input.milestoneId ? { milestoneId: input.milestoneId } : {}),
        nowMs,
        windowToleranceMs: 0,
        allowSimultaneousOpenFromOtherParty: false,
      });
      if (!elig.ok) return elig;

      const counterpartyId = booking.clientId === openerId ? booking.providerId : booking.clientId;
      const scopeKey = buildScopeKey(booking.id, input.scope, input.milestoneId);
      const milestones = bookingMilestonesRead(ctx.tx, booking.id);
      const evidencePack = assembleEvidencePack(
        ctx.tx,
        booking,
        milestones,
        elig.value.milestone,
        input.extraEvidence,
        options.attachmentCheck,
      );

      const linkId = ctx.ids.next();
      const preDisputeState = {
        bookingStatus: booking.status,
        ...(elig.value.milestone ? { milestoneStatus: elig.value.milestone.status } : {}),
      };

      // Single case-creation path: call F09.S02.M02 commerce.dispute.open with idempotencyRef = linkId.
      let state: 'linked' | 'pending_link' = 'linked';
      let disputeCaseId: string | undefined;
      let retryCount = 0;

      if (options.commerceDispute) {
        const openedCase = await options.commerceDispute.open(ctx, {
          contextRef: { type: 'booking', id: booking.id },
          reason: SCOPE_TO_COMMERCE_REASON[input.scope],
          description: input.statement.slice(0, 1000),
          respondentIds: [counterpartyId],
          serviceScope: {
            scope: input.scope,
            scopeKey,
            ...(input.milestoneId ? { milestoneId: input.milestoneId } : {}),
          },
          idempotencyRef: linkId,
        });
        if (openedCase.ok) {
          disputeCaseId = openedCase.value.caseId;
          state = 'linked';
        } else {
          // Port failed: store as pending_link for retry (10s, 60s, 10m; fails after 3 attempts).
          state = 'pending_link';
          retryCount = 1;
        }
      } else {
        const priorCount = bookingDisputeLinks(ctx.tx, booking.id).length;
        disputeCaseId = deriveDisputeCaseId({ type: 'booking', id: booking.id }, openerId, priorCount + 1);
        state = 'linked';
      }

      const noticePayload = {
        linkId,
        bookingId: booking.id,
        ...(input.milestoneId ? { milestoneId: input.milestoneId } : {}),
        scope: input.scope,
        scopeKey,
        statement: input.statement,
        evidencePack,
        ...(disputeCaseId ? { disputeCaseId } : {}),
        openedAt: nowIso,
      };
      const sent = publisher.publish(ctx.tx, {
        type: DISPUTE_NOTICE_STATEMENT,
        audience: 'participants',
        payload: noticePayload,
        recipients: [counterpartyId],
      });
      if (!sent.ok) return sent;

      const noticeCid = sent.value.cid;
      const syncState: Record<string, PeerSyncRecord> = {
        [counterpartyId]: { state: 'prepared', at: nowIso },
      };

      const link: ServiceDisputeLink = {
        id: linkId,
        bookingId: booking.id,
        ...(input.milestoneId ? { milestoneId: input.milestoneId } : {}),
        scope: input.scope,
        scopeKey,
        role: 'opener',
        openerId,
        counterpartyId,
        clientId: booking.clientId,
        providerId: booking.providerId,
        statement: input.statement,
        evidencePack,
        ...(disputeCaseId ? { disputeCaseId } : {}),
        ...(state === 'linked' ? { preDisputeState } : {}),
        state,
        noticeCid,
        syncState,
        retryCount,
        pendingSince: nowIso,
        revision: 1,
        openedAt: nowIso,
        updatedAt: nowIso,
      };
      const saved = ctx.tx.repo(disputeLinkRepo).put(linkId, link, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      recordDisputeStatement(ctx.tx, {
        cid: noticeCid,
        linkId,
        bookingId: booking.id,
        type: DISPUTE_NOTICE_STATEMENT,
        author: openerId,
        payload: noticePayload,
        envelope: sent.value.envelope,
        at: nowIso,
      });

      // Emit services.dispute.opened ONLY once linked to a verified case (origin: 'local').
      if (state === 'linked' && disputeCaseId) {
        ctx.emit(servicesDisputeOpenedEvent, {
          aggregate: { type: 'service_dispute_link', id: linkId },
          revision: saved.value.revision,
          payload: {
            linkId,
            bookingId: booking.id,
            ...(input.milestoneId ? { milestoneId: input.milestoneId } : {}),
            scope: input.scope,
            openerId,
            counterpartyId,
            clientId: booking.clientId,
            providerId: booking.providerId,
            disputeCaseId,
            preDisputeState,
            origin: 'local',
          },
        });
      }

      return ok({
        linkId,
        state,
        ...(disputeCaseId ? { disputeCaseId } : {}),
        evidenceCount: evidencePack.length,
        noticeCid,
        syncState,
      });
    },
  });

  // 2. services.dispute.withdraw
  const withdraw = defineCommand({
    name: 'services.dispute.withdraw',
    module: SERVICES_DISPUTES_MODULE,
    capability: 'services.dispute.withdraw',
    idempotent: true,
    deliveryEligible: true,
    input: withdrawDisputeInput,
    async handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const openerId = me();
      const row = ctx.tx.repo(disputeLinkRepo).get(input.linkId);
      if (!row) return err(appError('NOT_FOUND'));
      const link = row.data;
      if (link.openerId !== openerId) return err(appError('FORBIDDEN'));
      if (link.state !== 'pending_link' && link.state !== 'linked') return err(appError('CONFLICT_STATE'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }

      // If already linked to an F09 DisputeCase, withdraw it via the port.
      if (link.state === 'linked' && link.disputeCaseId && options.commerceDispute) {
        const wCase = await options.commerceDispute.withdraw(ctx, { caseId: link.disputeCaseId });
        if (!wCase.ok) return wCase;
      }

      const nowIso = ctx.clock.iso();
      const withdrawalPayload = {
        linkId: link.id,
        bookingId: link.bookingId,
        noticeCid: link.noticeCid ?? '',
        withdrawnAt: nowIso,
      };
      const sent = publisher.publish(ctx.tx, {
        type: DISPUTE_WITHDRAWAL_STATEMENT,
        audience: 'participants',
        payload: withdrawalPayload,
        recipients: [link.counterpartyId],
      });
      if (!sent.ok) return sent;

      const withdrawalCid = sent.value.cid;
      const effect = link.state === 'linked' ? ('restore' as const) : ('none' as const);
      const saved = ctx.tx.repo(disputeLinkRepo).put(
        row.id,
        {
          ...link,
          state: 'withdrawn',
          closeReason: 'withdrawn',
          effect,
          allowedNextSteps: ['none'],
          withdrawalCid,
          syncState: { ...link.syncState, [link.counterpartyId]: { state: 'prepared', at: nowIso } },
          revision: row.revision + 1,
          updatedAt: nowIso,
        },
        { expectedRevision: row.revision },
      );
      if (!saved.ok) return saved;

      recordDisputeStatement(ctx.tx, {
        cid: withdrawalCid,
        linkId: link.id,
        bookingId: link.bookingId,
        type: DISPUTE_WITHDRAWAL_STATEMENT,
        author: openerId,
        payload: withdrawalPayload,
        envelope: sent.value.envelope,
        at: nowIso,
      });

      ctx.emit(servicesDisputeClosedEvent, {
        aggregate: { type: 'service_dispute_link', id: link.id },
        revision: saved.value.revision,
        payload: {
          linkId: link.id,
          bookingId: link.bookingId,
          ...(link.milestoneId ? { milestoneId: link.milestoneId } : {}),
          ...(link.disputeCaseId ? { disputeCaseId: link.disputeCaseId } : {}),
          clientId: link.clientId,
          providerId: link.providerId,
          reason: 'withdrawn',
          effect,
        },
      });

      return ok({ linkId: link.id, revision: saved.value.revision, state: 'withdrawn' as const, withdrawalCid });
    },
  });

  // 3. services.dispute.receive
  const receive = defineCommand({
    name: 'services.dispute.receive',
    module: SERVICES_DISPUTES_MODULE,
    capability: 'services.dispute.receive',
    idempotent: true,
    input: receiveDisputeInput,
    async handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const local = me();
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();

      const verified = await verifyInboundStatementEnvelope(input.envelope, options.verifyStatement);
      if (!verified.ok) {
        const code =
          verified.error.code === 'UNSUPPORTED_SCHEMA_VERSION'
            ? 'UNSUPPORTED_SCHEMA_VERSION'
            : 'SERVICES_STATEMENT_INVALID';
        return quarantineNotice(ctx, code);
      }
      const env = verified.value;
      if (ctx.tx.repo(disputeStatementRepo).get(env.cid)) {
        return ok({ accepted: true });
      }

      // Per-sender quota: 10 inbound notices/day.
      const rateOk = checkAndRecordRateWindow(
        ctx.tx,
        ctx.tx.repo(disputeRateRepo),
        `in:${env.author}`,
        nowMs,
        DAY_MS,
        MAX_INBOUND_NOTICES_PER_SENDER_DAY,
      );
      if (!rateOk.ok) {
        return quarantineNotice(ctx, 'RATE_LIMITED', env.cid, env.author);
      }

      if (env.type === DISPUTE_NOTICE_STATEMENT) {
        const parsed = disputeNoticeStatementPayloadSchema.safeParse(env.payload);
        if (!parsed.success) {
          return quarantineNotice(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        }
        const p = parsed.data;
        const bRow = ctx.tx.repo(bookingRepo).get(p.bookingId);
        if (!bRow) {
          return quarantineNotice(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        }
        const booking = bRow.data;
        // Signer MUST be the OTHER party of the booking.
        const expectedOther = booking.clientId === local ? booking.providerId : booking.providerId === local ? booking.clientId : null;
        if (!expectedOther || env.author !== expectedOther) {
          return quarantineNotice(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        }

        // Exception to N7: a notice from a locally blocked party of an existing booking is quarantined FOR REVIEW (not silently dropped).
        if (blocks.isBlockedEither(local, env.author)) {
          return quarantineNotice(ctx, 'BLOCKED_PARTY', env.cid, env.author, true);
        }

        if (p.scopeKey !== buildScopeKey(booking.id, p.scope, p.milestoneId)) {
          return quarantineNotice(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        }

        // Re-validate V01-V06, V08, V09 against receiving vault's own records & clock (+24h tolerance).
        const elig = checkDisputeEligibility({
          tx: ctx.tx,
          booking,
          actorDid: env.author,
          scope: p.scope,
          ...(p.milestoneId ? { milestoneId: p.milestoneId } : {}),
          nowMs,
          windowToleranceMs: DISPUTE_RECEIVE_CLOCK_TOLERANCE_HOURS * HOUR_MS,
          allowSimultaneousOpenFromOtherParty: true,
        });
        if (!elig.ok) {
          return quarantineNotice(ctx, elig.error.code, env.cid, env.author);
        }

        // Check simultaneous open merge rule: keep lexicographically smaller noticeCid!
        const openExisting = bookingDisputeLinks(ctx.tx, booking.id).find(
          (r) => r.data.state === 'pending_link' || r.data.state === 'linked',
        );
        if (openExisting && openExisting.data.noticeCid) {
          if (openExisting.data.noticeCid < env.cid) {
            // Existing local link wins; incoming notice loses -> record as withdrawn(merged).
            recordDisputeStatement(ctx.tx, {
              cid: env.cid,
              linkId: p.linkId,
              bookingId: booking.id,
              type: env.type,
              author: env.author,
              payload: p,
              envelope: env.envelope,
              at: nowIso,
            });
            const mergedLink: ServiceDisputeLink = {
              id: p.linkId,
              bookingId: booking.id,
              ...(p.milestoneId ? { milestoneId: p.milestoneId } : {}),
              scope: p.scope,
              scopeKey: p.scopeKey,
              role: 'counterparty',
              openerId: env.author,
              counterpartyId: local,
              clientId: booking.clientId,
              providerId: booking.providerId,
              statement: p.statement,
              evidencePack: p.evidencePack,
              state: 'withdrawn',
              closeReason: 'merged',
              effect: 'none',
              allowedNextSteps: ['none'],
              noticeCid: env.cid,
              syncState: { [env.author]: { state: 'peer_accepted', at: nowIso } },
              retryCount: 0,
              pendingSince: nowIso,
              revision: 1,
              openedAt: p.openedAt,
              updatedAt: nowIso,
            };
            const savedMerged = ctx.tx.repo(disputeLinkRepo).put(p.linkId, mergedLink, { expectedRevision: 0 });
            if (!savedMerged.ok) return savedMerged;
            ctx.emit(servicesDisputeClosedEvent, {
              aggregate: { type: 'service_dispute_link', id: p.linkId },
              revision: savedMerged.value.revision,
              payload: {
                linkId: p.linkId,
                bookingId: booking.id,
                ...(p.milestoneId ? { milestoneId: p.milestoneId } : {}),
                clientId: booking.clientId,
                providerId: booking.providerId,
                reason: 'merged',
                effect: 'none',
              },
            });
            return ok({ accepted: true, linkId: openExisting.id });
          }

          // Incoming noticeCid is lexicographically smaller -> withdraw our existing local link (merged)!
          if (openExisting.data.role === 'opener' && openExisting.data.disputeCaseId && options.commerceDispute) {
            await options.commerceDispute.withdraw(ctx, { caseId: openExisting.data.disputeCaseId });
          }
          const lostEffect = openExisting.data.state === 'linked' ? ('restore' as const) : ('none' as const);
          const savedLost = ctx.tx.repo(disputeLinkRepo).put(
            openExisting.id,
            {
              ...openExisting.data,
              state: 'withdrawn',
              closeReason: 'merged',
              effect: lostEffect,
              allowedNextSteps: ['none'],
              revision: openExisting.revision + 1,
              updatedAt: nowIso,
            },
            { expectedRevision: openExisting.revision },
          );
          if (!savedLost.ok) return savedLost;
          ctx.emit(servicesDisputeClosedEvent, {
            aggregate: { type: 'service_dispute_link', id: openExisting.id },
            revision: savedLost.value.revision,
            payload: {
              linkId: openExisting.id,
              bookingId: booking.id,
              ...(openExisting.data.milestoneId ? { milestoneId: openExisting.data.milestoneId } : {}),
              ...(openExisting.data.disputeCaseId ? { disputeCaseId: openExisting.data.disputeCaseId } : {}),
              clientId: booking.clientId,
              providerId: booking.providerId,
              reason: 'merged',
              effect: lostEffect,
            },
          });
        }

        const clockSkewWarning =
          Math.abs(Date.parse(p.openedAt) - nowMs) > DISPUTE_RECEIVE_CLOCK_TOLERANCE_HOURS * HOUR_MS;
        // Counterparty link starts in pending_link until matching commerce.dispute.opened arrives (no freeze yet!).
        const incomingLink: ServiceDisputeLink = {
          id: p.linkId,
          bookingId: booking.id,
          ...(p.milestoneId ? { milestoneId: p.milestoneId } : {}),
          scope: p.scope,
          scopeKey: p.scopeKey,
          role: 'counterparty',
          openerId: env.author,
          counterpartyId: local,
          clientId: booking.clientId,
          providerId: booking.providerId,
          statement: p.statement,
          evidencePack: p.evidencePack,
          ...(p.disputeCaseId ? { disputeCaseId: p.disputeCaseId } : {}),
          state: 'pending_link',
          noticeCid: env.cid,
          syncState: { [env.author]: { state: 'peer_accepted', at: nowIso } },
          retryCount: 0,
          pendingSince: nowIso,
          ...(clockSkewWarning ? { clockSkewWarning: true } : {}),
          revision: 1,
          openedAt: p.openedAt,
          updatedAt: nowIso,
        };
        const saved = ctx.tx.repo(disputeLinkRepo).put(p.linkId, incomingLink, { expectedRevision: 0 });
        if (!saved.ok) return saved;

        recordDisputeStatement(ctx.tx, {
          cid: env.cid,
          linkId: p.linkId,
          bookingId: booking.id,
          type: env.type,
          author: env.author,
          payload: p,
          envelope: env.envelope,
          at: nowIso,
        });
        return ok({ accepted: true, linkId: p.linkId });
      }

      if (env.type === DISPUTE_WITHDRAWAL_STATEMENT) {
        const parsed = disputeWithdrawalStatementPayloadSchema.safeParse(env.payload);
        if (!parsed.success) {
          return quarantineNotice(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        }
        const p = parsed.data;
        const row = ctx.tx.repo(disputeLinkRepo).get(p.linkId);
        if (!row) {
          return quarantineNotice(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        }
        const link = row.data;
        // Signer MUST be the opener of the referenced notice and noticeCid MUST match (V07).
        if (env.author !== link.openerId || (link.noticeCid && link.noticeCid !== p.noticeCid)) {
          return quarantineNotice(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        }
        if (link.state !== 'pending_link' && link.state !== 'linked') {
          return ok({ accepted: true, linkId: link.id });
        }

        const effect = link.state === 'linked' ? ('restore' as const) : ('none' as const);
        const saved = ctx.tx.repo(disputeLinkRepo).put(
          row.id,
          {
            ...link,
            state: 'withdrawn',
            closeReason: 'withdrawn',
            effect,
            allowedNextSteps: ['none'],
            withdrawalCid: env.cid,
            revision: row.revision + 1,
            updatedAt: nowIso,
          },
          { expectedRevision: row.revision },
        );
        if (!saved.ok) return saved;

        recordDisputeStatement(ctx.tx, {
          cid: env.cid,
          linkId: link.id,
          bookingId: link.bookingId,
          type: env.type,
          author: env.author,
          payload: p,
          envelope: env.envelope,
          at: nowIso,
        });

        ctx.emit(servicesDisputeClosedEvent, {
          aggregate: { type: 'service_dispute_link', id: link.id },
          revision: saved.value.revision,
          payload: {
            linkId: link.id,
            bookingId: link.bookingId,
            ...(link.milestoneId ? { milestoneId: link.milestoneId } : {}),
            ...(link.disputeCaseId ? { disputeCaseId: link.disputeCaseId } : {}),
            clientId: link.clientId,
            providerId: link.providerId,
            reason: 'withdrawn',
            effect,
          },
        });
        return ok({ accepted: true, linkId: link.id });
      }

      return quarantineNotice(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
    },
  });

  // 4. services.dispute.get
  const get = defineQuery({
    name: 'services.dispute.get',
    module: SERVICES_DISPUTES_MODULE,
    capability: 'services.dispute.read_own',
    input: getDisputeInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const actor = me();
      const row = ctx.tx.repo(disputeLinkRepo).get(input.linkId);
      if (!row) return err(appError('NOT_FOUND'));
      const link = row.data;
      if (link.clientId !== actor && link.providerId !== actor) return err(appError('NOT_FOUND'));
      const allowedNextSteps: readonly AllowedNextStep[] = link.allowedNextSteps ?? ['none'];
      return ok({ link, allowedNextSteps });
    },
  });

  // 5. services.dispute.preview_evidence
  const previewEvidence = defineQuery({
    name: 'services.dispute.preview_evidence',
    module: SERVICES_DISPUTES_MODULE,
    capability: 'services.dispute.read_own',
    input: previewEvidenceInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const actor = me();
      const bRow = ctx.tx.repo(bookingRepo).get(input.bookingId);
      if (!bRow) return err(appError('NOT_FOUND'));
      const booking = bRow.data;
      if (booking.clientId !== actor && booking.providerId !== actor) return err(appError('NOT_FOUND'));

      const milestones = bookingMilestonesRead(ctx.tx, booking.id);
      const windowEndsAt = new Date(computeDisputeWindowEndsAt(booking, milestones)).toISOString();
      const targetMilestone = input.milestoneId ? milestones.find((m) => m.id === input.milestoneId) : undefined;
      const evidencePack = assembleEvidencePack(
        ctx.tx,
        booking,
        milestones,
        targetMilestone,
        undefined,
        options.attachmentCheck,
      );

      const elig = checkDisputeEligibility({
        tx: ctx.tx,
        booking,
        actorDid: actor,
        scope: input.scope,
        ...(input.milestoneId ? { milestoneId: input.milestoneId } : {}),
        nowMs: ctx.clock.now(),
        windowToleranceMs: 0,
        allowSimultaneousOpenFromOtherParty: false,
      });

      if (!elig.ok) {
        return ok({
          eligible: false,
          reasonCode: elig.error.code,
          evidencePack,
          windowEndsAt,
        });
      }

      return ok({
        eligible: true,
        evidencePack,
        windowEndsAt: elig.value.windowEndsAt,
      });
    },
  });

  // 4 Event Subscribers
  const onCommerceDisputeOpened = defineSubscriber({
    name: 'services.disputes_commerce_opened',
    module: SERVICES_DISPUTES_MODULE,
    events: [disputesCommerceOpenedView],
    handler(ctx, env) {
      if (env.payload.contextRef.type !== 'booking') return ok(undefined);
      const bookingId = env.payload.contextRef.id;
      const links = bookingDisputeLinks(ctx.tx, bookingId);
      // Match pending_link on (bookingId, openerId) or stored disputeCaseId or idempotencyRef; NEVER create a link by itself!
      const match = links.find(
        (r) =>
          r.data.state === 'pending_link' &&
          (r.data.disputeCaseId === env.payload.caseId ||
            (env.payload.idempotencyRef && r.id === env.payload.idempotencyRef) ||
            r.data.openerId === env.payload.openerId),
      );
      if (!match) return ok(undefined);

      const link = match.data;
      const booking = ctx.tx.repo(bookingRepo).get(bookingId)?.data;
      const milestone = link.milestoneId ? ctx.tx.repo(milestoneRepo).get(link.milestoneId)?.data : undefined;
      const preDisputeState = {
        bookingStatus: booking?.status ?? 'confirmed',
        ...(milestone ? { milestoneStatus: milestone.status } : {}),
      };
      const nowIso = ctx.clock.iso();
      const saved = ctx.tx.repo(disputeLinkRepo).put(
        match.id,
        {
          ...link,
          state: 'linked',
          disputeCaseId: env.payload.caseId,
          preDisputeState,
          revision: match.revision + 1,
          updatedAt: nowIso,
        },
        { expectedRevision: match.revision },
      );
      if (!saved.ok) return saved;

      ctx.emit(servicesDisputeOpenedEvent, {
        aggregate: { type: 'service_dispute_link', id: link.id },
        revision: saved.value.revision,
        payload: {
          linkId: link.id,
          bookingId: link.bookingId,
          ...(link.milestoneId ? { milestoneId: link.milestoneId } : {}),
          scope: link.scope,
          openerId: link.openerId,
          counterpartyId: link.counterpartyId,
          clientId: link.clientId,
          providerId: link.providerId,
          disputeCaseId: env.payload.caseId,
          preDisputeState,
          origin: link.role === 'counterparty' ? 'federated' : 'local',
        },
      });
      return ok(undefined);
    },
  });

  const onCommerceDisputeResolved = defineSubscriber({
    name: 'services.disputes_commerce_resolved',
    module: SERVICES_DISPUTES_MODULE,
    events: [disputesCommerceResolvedView],
    handler(ctx, env) {
      const rows = allRows((c) =>
        ctx.tx.repo(disputeLinkRepo).query({ where: { caseId: env.payload.caseId }, limit: 10, ...(c ? { cursor: c } : {}) }),
      );
      const nowIso = ctx.clock.iso();
      for (const row of rows) {
        const link = row.data;
        if (link.state !== 'linked') continue;

        const targetMilestone = link.milestoneId ? ctx.tx.repo(milestoneRepo).get(link.milestoneId)?.data : undefined;
        const approvedMilestoneInScope =
          targetMilestone !== undefined &&
          (targetMilestone.status === 'approved' || targetMilestone.preDisputeStatus === 'approved');

        const mapped = resolveDisputeOutcomeMapping({
          resolution: env.payload.resolution,
          ...(env.payload.outcomeType ? { outcomeType: env.payload.outcomeType } : {}),
          ...(env.payload.disposition ? { disposition: env.payload.disposition } : {}),
          clientId: link.clientId,
          providerId: link.providerId,
          approvedMilestoneInScope,
        });

        const saved = ctx.tx.repo(disputeLinkRepo).put(
          row.id,
          {
            ...link,
            state: 'resolved',
            resolution: env.payload.resolution,
            ...(env.payload.outcomeType ? { outcomeType: env.payload.outcomeType } : {}),
            ...(mapped.appliedDisposition ? { disposition: mapped.appliedDisposition } : {}),
            ...(mapped.dispositionIgnoredWarning ? { dispositionIgnoredWarning: true } : {}),
            effect: mapped.effect,
            allowedNextSteps: [...mapped.allowedNextSteps],
            closeReason: 'resolved',
            revision: row.revision + 1,
            updatedAt: nowIso,
          },
          { expectedRevision: row.revision },
        );
        if (!saved.ok) return saved;

        ctx.emit(servicesDisputeClosedEvent, {
          aggregate: { type: 'service_dispute_link', id: link.id },
          revision: saved.value.revision,
          payload: {
            linkId: link.id,
            bookingId: link.bookingId,
            ...(link.milestoneId ? { milestoneId: link.milestoneId } : {}),
            ...(link.disputeCaseId ? { disputeCaseId: link.disputeCaseId } : {}),
            clientId: link.clientId,
            providerId: link.providerId,
            reason: 'resolved',
            resolution: env.payload.resolution,
            ...(env.payload.outcomeType ? { outcomeType: env.payload.outcomeType } : {}),
            ...(mapped.appliedDisposition ? { disposition: mapped.appliedDisposition } : {}),
            effect: mapped.effect,
          },
        });
      }
      return ok(undefined);
    },
  });

  const onCommerceDisputeWithdrawn = defineSubscriber({
    name: 'services.disputes_commerce_withdrawn',
    module: SERVICES_DISPUTES_MODULE,
    events: [disputesCommerceWithdrawnView],
    handler(ctx, env) {
      const rows = allRows((c) =>
        ctx.tx.repo(disputeLinkRepo).query({ where: { caseId: env.payload.caseId }, limit: 10, ...(c ? { cursor: c } : {}) }),
      );
      const nowIso = ctx.clock.iso();
      for (const row of rows) {
        const link = row.data;
        if (link.state !== 'linked') continue;
        const saved = ctx.tx.repo(disputeLinkRepo).put(
          row.id,
          {
            ...link,
            state: 'withdrawn',
            closeReason: 'case_withdrawn',
            effect: 'restore',
            allowedNextSteps: ['none'],
            revision: row.revision + 1,
            updatedAt: nowIso,
          },
          { expectedRevision: row.revision },
        );
        if (!saved.ok) return saved;

        ctx.emit(servicesDisputeClosedEvent, {
          aggregate: { type: 'service_dispute_link', id: link.id },
          revision: saved.value.revision,
          payload: {
            linkId: link.id,
            bookingId: link.bookingId,
            ...(link.milestoneId ? { milestoneId: link.milestoneId } : {}),
            ...(link.disputeCaseId ? { disputeCaseId: link.disputeCaseId } : {}),
            clientId: link.clientId,
            providerId: link.providerId,
            reason: 'case_withdrawn',
            effect: 'restore',
          },
        });
      }
      return ok(undefined);
    },
  });

  const onDeletionCompleted = defineSubscriber({
    name: 'services.disputes_deletion_completed',
    module: SERVICES_DISPUTES_MODULE,
    events: [disputesDeletionCompletedView],
    handler(ctx, env) {
      const erasedDid = env.payload.did;
      const pseudonym = env.payload.pseudonym ?? `deleted:${env.payload.requestId ?? 'principal'}`;
      if (!erasedDid) return ok(undefined);
      const nowIso = ctx.clock.iso();
      const replace = (d: string) => (d === erasedDid ? pseudonym : d);
      const rows = allRows((c) => ctx.tx.repo(disputeLinkRepo).query({ limit: 500, ...(c ? { cursor: c } : {}) }));
      for (const row of rows) {
        const l = row.data;
        if (l.openerId !== erasedDid && l.counterpartyId !== erasedDid && l.clientId !== erasedDid && l.providerId !== erasedDid) {
          continue;
        }
        const saved = ctx.tx.repo(disputeLinkRepo).put(
          row.id,
          {
            ...l,
            openerId: replace(l.openerId),
            counterpartyId: replace(l.counterpartyId),
            clientId: replace(l.clientId),
            providerId: replace(l.providerId),
            signatureUnverifiableAfterPseudonymization: true,
            revision: row.revision + 1,
            updatedAt: nowIso,
          },
          { expectedRevision: row.revision },
        );
        if (!saved.ok) return saved;
      }
      return ok(undefined);
    },
  });

  const all: readonly AnyDefinition[] = [
    open,
    withdraw,
    receive,
    get,
    previewEvidence,
    onCommerceDisputeOpened,
    onCommerceDisputeResolved,
    onCommerceDisputeWithdrawn,
    onDeletionCompleted,
  ];

  return {
    open,
    withdraw,
    receive,
    get,
    previewEvidence,
    onCommerceDisputeOpened,
    onCommerceDisputeResolved,
    onCommerceDisputeWithdrawn,
    onDeletionCompleted,
    all,
  };
}
