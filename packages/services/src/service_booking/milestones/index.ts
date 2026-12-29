// F03.S02.M02 Service milestones: deterministic milestones from client-signed quote plans,
// provider submissions with deliverable hashes, client approvals opening F09 Deals,
// noncustodial payee-ack settlement (N30), and bilateral completion signing.
import {
  appError,
  defineCommand,
  defineQuery,
  defineSubscriber,
  err,
  ok,
  z,
  type AnyDefinition,
  type AppError,
  type CommandContext,
  type EventDef,
  type ReadScope,
  type Result,
  type StoredRecord,
  type WriteScope,
} from '@classrup/kernel';
import {
  deriveDealId,
  type DealPort,
  type DealRecipient,
  type PaymentMethod,
} from '@classrup/commerce';
import {
  allRows,
  checkAndRecordRateWindow,
  cidSchema,
  contentDigestCid,
  createDeterministicParticipantPublisher,
  DAY_MS,
  defaultBlockPort,
  deriveMilestoneId,
  isLocalPrincipal,
  plainTextField,
  uuidAnySchema,
  verifyInboundStatementEnvelope,
  type ParticipantStatementPublisherPort,
  type PeerSyncRecord,
  type ServiceMoneyWire,
  type ServicesBlockPort,
  type StatementVerifyPort,
} from '../../shared.ts';
import {
  bookingRepo,
  materializeBookedMilestones,
  milestonePlansEqual,
  serviceQuoteRepo,
  type Booking,
} from '../quotes/index.ts';
import {
  BOOKING_COMPLETION_STATEMENT,
  bookingCompletedEvent,
  bookingCompletionStatementPayloadSchema,
  deliverableSchema,
  MAX_CHANGE_ROUNDS,
  MAX_DELIVERABLES_PER_SUBMISSION,
  MAX_INBOUND_MILESTONE_STATEMENTS_PER_DAY,
  MAX_SUBMISSIONS_PER_MILESTONE,
  MILESTONE_APPROVAL_STATEMENT,
  MILESTONE_CHANGES_REQUEST_STATEMENT,
  MILESTONE_DEAL_EXPIRES_DAYS,
  MILESTONE_SUBMISSION_STATEMENT,
  milestoneApprovedEvent,
  milestoneApprovalStatementPayloadSchema,
  milestoneChangesRequestedEvent,
  milestoneChangesRequestStatementPayloadSchema,
  milestoneInboxRateRepo,
  milestoneQuarantineRepo,
  milestoneRepo,
  MILESTONES_MODULE,
  milestonesBookingCancelledView,
  milestonesBookingConfirmedView,
  milestonesCommerceDisputeResolvedView,
  milestonesCommerceDisputeWithdrawnView,
  milestonesDealCancelledView,
  milestonesDeletionCompletedView,
  milestonesDisputeOpenedView,
  milestonesErrors,
  milestonesPaymentAcknowledgedView,
  milestonesPaymentClaimedView,
  milestonesPaymentConfirmedView,
  milestonesPaymentConfirmingView,
  milestonesPaymentDisputedView,
  milestonesPaymentExpiredView,
  milestonesPaymentFailedView,
  milestonesPaymentFinalizedView,
  milestonesPaymentReorgedView,
  milestoneSettledEvent,
  milestoneStatementRepo,
  milestoneSubmissionStatementPayloadSchema,
  milestoneSubmittedEvent,
  paymentEventBase,
  validateDeliverables,
  type Milestone,
} from './schema.ts';

export * from './schema.ts';

export interface MilestonesOptions {
  localPrincipal(): string;
  readonly publisher?: ParticipantStatementPublisherPort;
  readonly verifyStatement?: StatementVerifyPort;
  readonly blocks?: ServicesBlockPort;
  /** F09.S01.M01 DealPort for opening one noncustodial Deal per approved milestone. */
  readonly deals?: Pick<DealPort, 'open'>;
  /** Optional allowed payment methods for opened milestone Deals (default: ['cash', 'external', 'crypto']). */
  readonly allowedPaymentMethods?: readonly PaymentMethod[];
  /** Optional mailbox resolver for F09 Deal recipients. */
  dealRecipients?(tx: ReadScope, clientId: string, providerId: string): readonly DealRecipient[];
}

function recordMilestoneStatement(
  tx: WriteScope,
  params: {
    readonly cid: string;
    readonly bookingId: string;
    readonly milestoneId?: string;
    readonly type: string;
    readonly author: string;
    readonly payload: unknown;
    readonly envelope?: z.output<typeof milestoneStatementRepo.schema>['envelope'];
    readonly at: string;
  },
): Result<void, AppError> {
  if (tx.repo(milestoneStatementRepo).get(params.cid)) return ok(undefined);
  const saved = tx.repo(milestoneStatementRepo).put(
    params.cid,
    {
      cid: params.cid,
      bookingId: params.bookingId,
      ...(params.milestoneId ? { milestoneId: params.milestoneId } : {}),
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

function bookingMilestones(tx: ReadScope, bookingId: string): StoredRecord<Milestone>[] {
  return allRows((c) =>
    tx.repo(milestoneRepo).query({ where: { booking: bookingId }, limit: 50, ...(c ? { cursor: c } : {}) }),
  ).sort((a, b) => a.data.seq - b.data.seq);
}

/** Computes the deterministic completionCid over all settled milestones of a booking. */
export function computeBookingCompletionSummary(
  booking: Booking,
  milestones: readonly Milestone[],
): {
  readonly ready: boolean;
  readonly completionCid?: string;
  readonly settledAmount: ServiceMoneyWire;
  readonly settledCount: number;
  readonly totalCount: number;
} {
  const nonCancelled = milestones.filter((m) => m.status !== 'cancelled').sort((a, b) => a.seq - b.seq);
  const settled = nonCancelled.filter((m) => m.status === 'settled');
  let settledMinor = 0n;
  for (const m of settled) settledMinor += BigInt(m.amount.amount);
  const settledAmount: ServiceMoneyWire = { amount: settledMinor.toString(), currency: booking.total.currency };
  const ready =
    nonCancelled.length > 0 &&
    settled.length === nonCancelled.length &&
    booking.confirmationCid !== undefined &&
    settled.every((m) => m.approvalCid !== undefined && m.dealId !== undefined);
  if (!ready || !booking.confirmationCid) {
    return { ready: false, settledAmount, settledCount: settled.length, totalCount: nonCancelled.length };
  }
  const completionCid = contentDigestCid({
    bookingId: booking.id,
    quoteCid: booking.quoteCid,
    confirmationCid: booking.confirmationCid,
    milestones: settled.map((m) => ({
      milestoneId: m.id,
      seq: m.seq,
      approvalCid: m.approvalCid!,
      dealId: m.dealId!,
      proof: m.payment.proof,
    })),
    settledAmount,
  });
  return {
    ready: true,
    completionCid,
    settledAmount,
    settledCount: settled.length,
    totalCount: nonCancelled.length,
  };
}

/** Verifies booking is active (confirmed or in_progress; not disputed, conflicted, or cancelled). */
function assertBookingActive(booking: Booking | undefined, milestone: Milestone): Result<Booking, AppError> {
  if (!booking) return err(appError('NOT_FOUND'));
  if (
    (booking.status !== 'confirmed' && booking.status !== 'in_progress') ||
    milestone.status === 'disputed' ||
    milestone.forked
  ) {
    return err(milestonesErrors.make('SERVICES_BOOKING_NOT_ACTIVE'));
  }
  return ok(booking);
}

/** Checks V06: sequential submission order unless the milestone is marked parallel in the quote plan. */
function assertMilestoneOrder(allForBooking: readonly StoredRecord<Milestone>[], target: Milestone): Result<void, AppError> {
  if (target.parallel) return ok(undefined);
  for (const row of allForBooking) {
    const m = row.data;
    if (m.seq >= target.seq) continue;
    if (m.status === 'cancelled') continue;
    if (m.status !== 'approved' && m.status !== 'settled') {
      return err(milestonesErrors.make('SERVICES_MILESTONE_ORDER'));
    }
  }
  return ok(undefined);
}

const submitMilestoneInput = z.strictObject({
  milestoneId: uuidAnySchema,
  expectedRevision: z.int().min(1),
  deliverables: z.array(deliverableSchema).min(1).max(MAX_DELIVERABLES_PER_SUBMISSION),
  note: plainTextField(0, 2000),
});

const approveMilestoneInput = z.strictObject({
  milestoneId: uuidAnySchema,
  expectedRevision: z.int().min(1),
  submissionCid: cidSchema,
});

const requestChangesInput = z.strictObject({
  milestoneId: uuidAnySchema,
  expectedRevision: z.int().min(1),
  submissionCid: cidSchema,
  reason: plainTextField(10, 1000),
});

const signCompletionInput = z.strictObject({
  bookingId: uuidAnySchema,
});

const receiveMilestoneInput = z.strictObject({
  envelope: z.unknown(),
  via: z.string().min(1).max(256).optional(),
});

const listForBookingInput = z.strictObject({
  bookingId: uuidAnySchema,
});

const getMilestoneInput = z.strictObject({
  milestoneId: uuidAnySchema,
});

export function milestonesDefinitions(options: MilestonesOptions) {
  const me = () => options.localPrincipal();
  const blocks = options.blocks ?? defaultBlockPort;
  const publisher: ParticipantStatementPublisherPort = options.publisher ?? createDeterministicParticipantPublisher();
  const allowedMethods: readonly PaymentMethod[] = options.allowedPaymentMethods ?? ['cash', 'external', 'crypto'];

  function quarantineMilestone(
    ctx: CommandContext,
    code: string,
    cid?: string,
    author?: string,
  ): Result<{ readonly accepted: false; readonly quarantined: true; readonly code: string }, AppError> {
    const saved = ctx.tx.repo(milestoneQuarantineRepo).put(
      ctx.ids.next(),
      { ...(cid ? { cid } : {}), ...(author ? { author } : {}), code, at: ctx.clock.iso() },
      { expectedRevision: 0 },
    );
    if (!saved.ok) return saved;
    return ok({ accepted: false as const, quarantined: true as const, code });
  }

  async function openMilestoneDeal(
    ctx: CommandContext,
    milestone: Milestone,
    approvalCid: string,
  ): Promise<Result<string, AppError>> {
    const contextRef = { type: 'service_milestone', id: milestone.id } as const;
    if (!options.deals) {
      return ok(deriveDealId(contextRef, approvalCid));
    }
    const recipients: readonly DealRecipient[] = options.dealRecipients
      ? options.dealRecipients(ctx.tx, milestone.clientId, milestone.providerId)
      : [
          { did: milestone.clientId, mailboxId: `mb:${milestone.clientId}` },
          { did: milestone.providerId, mailboxId: `mb:${milestone.providerId}` },
        ];
    const opened = await options.deals.open(ctx, {
      contextRef,
      contextCid: approvalCid,
      parties: [
        { did: milestone.clientId, role: 'payer' },
        { did: milestone.providerId, role: 'payee' },
      ],
      obligations: [
        {
          obligationId: `ms-${milestone.seq}`,
          payerId: milestone.clientId,
          payeeId: milestone.providerId,
          amount: milestone.amount,
          purpose: 'service',
          allowedMethods: [...allowedMethods],
        },
      ],
      recipients,
      expiresInDays: MILESTONE_DEAL_EXPIRES_DAYS,
    });
    if (!opened.ok) return opened;
    return ok(opened.value.dealId);
  }

  function applyCompletionSignature(
    ctx: CommandContext,
    booking: Booking,
    rows: readonly StoredRecord<Milestone>[],
    completionCid: string,
    signerRole: 'client' | 'provider',
    signatureCid: string,
    settledAmount: ServiceMoneyWire,
    nowIso: string,
  ): Result<{ readonly signedBy: readonly ('client' | 'provider')[]; readonly completed: boolean }, AppError> {
    const first = rows[0]?.data;
    const prevCompletion = first?.completion;
    const clientSignatureCid =
      signerRole === 'client' ? signatureCid : prevCompletion?.completionCid === completionCid ? prevCompletion.clientSignatureCid : undefined;
    const providerSignatureCid =
      signerRole === 'provider' ? signatureCid : prevCompletion?.completionCid === completionCid ? prevCompletion.providerSignatureCid : undefined;

    const completion = {
      completionCid,
      ...(clientSignatureCid ? { clientSignatureCid } : {}),
      ...(providerSignatureCid ? { providerSignatureCid } : {}),
    };

    for (const row of rows) {
      const saved = ctx.tx.repo(milestoneRepo).put(
        row.id,
        {
          ...row.data,
          completion,
          revision: row.revision + 1,
          updatedAt: nowIso,
        },
        { expectedRevision: row.revision },
      );
      if (!saved.ok) return saved;
    }

    const signedBy: ('client' | 'provider')[] = [];
    if (clientSignatureCid) signedBy.push('client');
    if (providerSignatureCid) signedBy.push('provider');
    const completed = clientSignatureCid !== undefined && providerSignatureCid !== undefined;

    if (completed) {
      const nonCancelledCount = rows.filter((r) => r.data.status !== 'cancelled').length;
      ctx.emit(bookingCompletedEvent, {
        aggregate: { type: 'service_booking', id: booking.id },
        revision: (rows[0]?.revision ?? 0) + 1,
        payload: {
          contextId: booking.id,
          contextType: 'booking',
          bookingId: booking.id,
          completionCid,
          parties: [
            { did: booking.clientId, role: 'client' },
            { did: booking.providerId, role: 'provider' },
          ],
          settledAmount,
          milestoneCount: nonCancelledCount,
          completedAt: nowIso,
        },
      });
    }

    return ok({ signedBy, completed });
  }

  // 1. services.milestone.submit
  const submit = defineCommand({
    name: 'services.milestone.submit',
    module: MILESTONES_MODULE,
    capability: 'services.milestone.submit',
    idempotent: true,
    deliveryEligible: true,
    input: submitMilestoneInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const providerId = me();
      const row = ctx.tx.repo(milestoneRepo).get(input.milestoneId);
      if (!row) return err(appError('NOT_FOUND'));
      const m = row.data;
      if (m.providerId !== providerId) return err(appError('FORBIDDEN'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }

      const booking = ctx.tx.repo(bookingRepo).get(m.bookingId)?.data;
      const activeOk = assertBookingActive(booking, m);
      if (!activeOk.ok) return activeOk;

      if (m.status !== 'pending' && m.status !== 'changes_requested') {
        return err(appError('CONFLICT_STATE'));
      }
      if (m.submissions.length >= MAX_SUBMISSIONS_PER_MILESTONE) {
        return err(appError('CONFLICT_STATE', { params: { reason: 'submission_limit' } }));
      }
      if (!validateDeliverables(input.deliverables)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'deliverables', code: 'INVALID_DELIVERABLE' }] }));
      }

      const allForBooking = bookingMilestones(ctx.tx, m.bookingId);
      const orderOk = assertMilestoneOrder(allForBooking, m);
      if (!orderOk.ok) return orderOk;

      const nowIso = ctx.clock.iso();
      const prevSubmissionCid = m.submissions[m.submissions.length - 1]?.cid ?? null;
      const payload = {
        milestoneId: m.id,
        bookingId: m.bookingId,
        prevSubmissionCid,
        deliverables: input.deliverables,
        note: input.note,
        claimedAt: nowIso,
      };
      const sent = publisher.publish(ctx.tx, {
        type: MILESTONE_SUBMISSION_STATEMENT,
        audience: 'participants',
        payload,
        recipients: [m.clientId],
      });
      if (!sent.ok) return sent;

      const submissionCid = sent.value.cid;
      const syncState: Record<string, PeerSyncRecord> = {
        ...m.syncState,
        [m.clientId]: { state: 'prepared', at: nowIso },
      };
      const nextSubmissions = [
        ...m.submissions,
        {
          cid: submissionCid,
          prevCid: prevSubmissionCid,
          deliverables: input.deliverables,
          note: input.note,
          claimedAt: nowIso,
        },
      ];
      const saved = ctx.tx.repo(milestoneRepo).put(
        row.id,
        {
          ...m,
          status: 'submitted',
          submissions: nextSubmissions,
          syncState,
          revision: row.revision + 1,
          updatedAt: nowIso,
        },
        { expectedRevision: row.revision },
      );
      if (!saved.ok) return saved;

      recordMilestoneStatement(ctx.tx, {
        cid: submissionCid,
        bookingId: m.bookingId,
        milestoneId: m.id,
        type: MILESTONE_SUBMISSION_STATEMENT,
        author: providerId,
        payload,
        envelope: sent.value.envelope,
        at: nowIso,
      });

      ctx.emit(milestoneSubmittedEvent, {
        aggregate: { type: 'service_milestone', id: m.id },
        revision: saved.value.revision,
        payload: {
          milestoneId: m.id,
          bookingId: m.bookingId,
          clientId: m.clientId,
          providerId: m.providerId,
          submissionCid,
          deliverableCount: input.deliverables.length,
        },
      });

      return ok({ milestoneId: m.id, revision: saved.value.revision, submissionCid, syncState });
    },
  });

  // 2. services.milestone.approve
  const approve = defineCommand({
    name: 'services.milestone.approve',
    module: MILESTONES_MODULE,
    capability: 'services.milestone.approve',
    idempotent: true,
    deliveryEligible: true,
    input: approveMilestoneInput,
    async handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const clientId = me();
      const row = ctx.tx.repo(milestoneRepo).get(input.milestoneId);
      if (!row) return err(appError('NOT_FOUND'));
      const m = row.data;
      if (m.clientId !== clientId) return err(appError('FORBIDDEN'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }

      const booking = ctx.tx.repo(bookingRepo).get(m.bookingId)?.data;
      const activeOk = assertBookingActive(booking, m);
      if (!activeOk.ok) return activeOk;

      if (m.status !== 'submitted') return err(appError('CONFLICT_STATE'));

      // V03: approval MUST name the cid of the latest submission.
      const latest = m.submissions[m.submissions.length - 1];
      if (!latest || latest.cid !== input.submissionCid) {
        return err(milestonesErrors.make('SERVICES_SUBMISSION_STALE'));
      }

      const nowIso = ctx.clock.iso();
      const approvalPayload = {
        milestoneId: m.id,
        bookingId: m.bookingId,
        submissionCid: input.submissionCid,
        approvedAt: nowIso,
      };
      // Pre-compute deterministic contextCid if opening Deal BEFORE publishing, or publish & open atomically in same tx.
      // Per PS-031-03.R04: if commerce.deal.open fails, approval is not signed and milestone stays submitted!
      const provisionalApprovalCid = contentDigestCid({
        type: MILESTONE_APPROVAL_STATEMENT,
        author: clientId,
        payload: approvalPayload,
      });

      const dealRes = await openMilestoneDeal(ctx, m, provisionalApprovalCid);
      if (!dealRes.ok) {
        return err(appError('DEPENDENCY_UNAVAILABLE', { params: { cause: dealRes.error.code } }));
      }

      const sent = publisher.publish(ctx.tx, {
        type: MILESTONE_APPROVAL_STATEMENT,
        audience: 'participants',
        payload: approvalPayload,
        recipients: [m.providerId],
      });
      if (!sent.ok) return sent;

      const approvalCid = sent.value.cid;
      // If publisher produced a different CID and deals port is NOT injected, align deterministic dealId with approvalCid.
      const dealId = options.deals ? dealRes.value : deriveDealId({ type: 'service_milestone', id: m.id }, approvalCid);
      const syncState: Record<string, PeerSyncRecord> = {
        ...m.syncState,
        [m.providerId]: { state: 'prepared', at: nowIso },
      };

      const saved = ctx.tx.repo(milestoneRepo).put(
        row.id,
        {
          ...m,
          status: 'approved',
          approvalCid,
          dealId,
          syncState,
          revision: row.revision + 1,
          updatedAt: nowIso,
        },
        { expectedRevision: row.revision },
      );
      if (!saved.ok) return saved;

      recordMilestoneStatement(ctx.tx, {
        cid: approvalCid,
        bookingId: m.bookingId,
        milestoneId: m.id,
        type: MILESTONE_APPROVAL_STATEMENT,
        author: clientId,
        payload: approvalPayload,
        envelope: sent.value.envelope,
        at: nowIso,
      });

      ctx.emit(milestoneApprovedEvent, {
        aggregate: { type: 'service_milestone', id: m.id },
        revision: saved.value.revision,
        payload: {
          milestoneId: m.id,
          bookingId: m.bookingId,
          clientId: m.clientId,
          providerId: m.providerId,
          approvalCid,
          amount: m.amount,
          dealId,
        },
      });

      return ok({ milestoneId: m.id, revision: saved.value.revision, approvalCid, dealId, syncState });
    },
  });

  // 3. services.milestone.request_changes
  const requestChanges = defineCommand({
    name: 'services.milestone.request_changes',
    module: MILESTONES_MODULE,
    capability: 'services.milestone.request_changes',
    idempotent: true,
    deliveryEligible: true,
    input: requestChangesInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const clientId = me();
      const row = ctx.tx.repo(milestoneRepo).get(input.milestoneId);
      if (!row) return err(appError('NOT_FOUND'));
      const m = row.data;
      if (m.clientId !== clientId) return err(appError('FORBIDDEN'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      if (m.status !== 'submitted') return err(appError('CONFLICT_STATE'));

      const latest = m.submissions[m.submissions.length - 1];
      if (!latest || latest.cid !== input.submissionCid) {
        return err(milestonesErrors.make('SERVICES_SUBMISSION_STALE'));
      }
      if (m.changeRounds >= MAX_CHANGE_ROUNDS) {
        return err(milestonesErrors.make('SERVICES_CHANGE_LIMIT'));
      }

      const nowIso = ctx.clock.iso();
      const nextRound = m.changeRounds + 1;
      const payload = {
        milestoneId: m.id,
        bookingId: m.bookingId,
        submissionCid: input.submissionCid,
        reason: input.reason,
        round: nextRound,
        requestedAt: nowIso,
      };
      const sent = publisher.publish(ctx.tx, {
        type: MILESTONE_CHANGES_REQUEST_STATEMENT,
        audience: 'participants',
        payload,
        recipients: [m.providerId],
      });
      if (!sent.ok) return sent;

      const syncState: Record<string, PeerSyncRecord> = {
        ...m.syncState,
        [m.providerId]: { state: 'prepared', at: nowIso },
      };
      const saved = ctx.tx.repo(milestoneRepo).put(
        row.id,
        {
          ...m,
          status: 'changes_requested',
          changeRounds: nextRound,
          syncState,
          revision: row.revision + 1,
          updatedAt: nowIso,
        },
        { expectedRevision: row.revision },
      );
      if (!saved.ok) return saved;

      recordMilestoneStatement(ctx.tx, {
        cid: sent.value.cid,
        bookingId: m.bookingId,
        milestoneId: m.id,
        type: MILESTONE_CHANGES_REQUEST_STATEMENT,
        author: clientId,
        payload,
        envelope: sent.value.envelope,
        at: nowIso,
      });

      ctx.emit(milestoneChangesRequestedEvent, {
        aggregate: { type: 'service_milestone', id: m.id },
        revision: saved.value.revision,
        payload: {
          milestoneId: m.id,
          bookingId: m.bookingId,
          clientId: m.clientId,
          providerId: m.providerId,
          round: nextRound,
        },
      });

      return ok({ milestoneId: m.id, revision: saved.value.revision, syncState });
    },
  });

  // 4. services.completion.sign
  const signCompletion = defineCommand({
    name: 'services.completion.sign',
    module: MILESTONES_MODULE,
    capability: 'services.completion.sign',
    idempotent: true,
    deliveryEligible: true,
    input: signCompletionInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const actor = me();
      const bRow = ctx.tx.repo(bookingRepo).get(input.bookingId);
      if (!bRow) return err(appError('NOT_FOUND'));
      const b = bRow.data;
      if (b.clientId !== actor && b.providerId !== actor) return err(appError('FORBIDDEN'));
      if (b.status === 'cancelled' || b.status === 'awaiting_confirmation' || b.status === 'conflicted') {
        return err(appError('CONFLICT_STATE'));
      }

      const rows = bookingMilestones(ctx.tx, b.id);
      const summary = computeBookingCompletionSummary(
        b,
        rows.map((r) => r.data),
      );
      if (!summary.ready || !summary.completionCid) {
        return err(milestonesErrors.make('SERVICES_COMPLETION_NOT_READY'));
      }

      const role: 'client' | 'provider' = b.clientId === actor ? 'client' : 'provider';
      const peerDid = role === 'client' ? b.providerId : b.clientId;
      const nowIso = ctx.clock.iso();
      const payload = {
        bookingId: b.id,
        completionCid: summary.completionCid,
        signedAt: nowIso,
      };
      const sent = publisher.publish(ctx.tx, {
        type: BOOKING_COMPLETION_STATEMENT,
        audience: 'participants',
        payload,
        recipients: [peerDid],
      });
      if (!sent.ok) return sent;

      recordMilestoneStatement(ctx.tx, {
        cid: sent.value.cid,
        bookingId: b.id,
        type: BOOKING_COMPLETION_STATEMENT,
        author: actor,
        payload,
        envelope: sent.value.envelope,
        at: nowIso,
      });

      const applied = applyCompletionSignature(
        ctx,
        b,
        rows,
        summary.completionCid,
        role,
        sent.value.cid,
        summary.settledAmount,
        nowIso,
      );
      if (!applied.ok) return applied;

      const syncState: Record<string, PeerSyncRecord> = {
        [peerDid]: { state: 'prepared', at: nowIso },
      };
      return ok({
        bookingId: b.id,
        completionCid: summary.completionCid,
        signedBy: applied.value.signedBy,
        completed: applied.value.completed,
        syncState,
      });
    },
  });

  // 5. services.milestone.receive
  const receive = defineCommand({
    name: 'services.milestone.receive',
    module: MILESTONES_MODULE,
    capability: 'services.milestone.receive',
    idempotent: true,
    input: receiveMilestoneInput,
    async handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const local = me();
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();

      // N7: drop statements from blocked DIDs silently BEFORE emitting any error or state change.
      if (input.envelope && typeof input.envelope === 'object' && !Array.isArray(input.envelope)) {
        const rawAuthor = (input.envelope as Record<string, unknown>)['author'];
        if (typeof rawAuthor === 'string' && blocks.isBlockedEither(local, rawAuthor)) {
          return ok({ accepted: false, dropped: true });
        }
      }

      // Fixed validation order (PS-031-02.R01): schema -> signature -> signer role -> references -> cid binding -> business rules.
      const verified = await verifyInboundStatementEnvelope(input.envelope, options.verifyStatement);
      if (!verified.ok) {
        const code =
          verified.error.code === 'UNSUPPORTED_SCHEMA_VERSION'
            ? 'UNSUPPORTED_SCHEMA_VERSION'
            : verified.error.params?.['reason'] === 'signature_invalid'
              ? 'SERVICES_STATEMENT_INVALID'
              : 'VALIDATION_FAILED';
        return quarantineMilestone(ctx, code);
      }
      const env = verified.value;
      if (blocks.isBlockedEither(local, env.author)) {
        return ok({ accepted: false, dropped: true });
      }
      if (ctx.tx.repo(milestoneStatementRepo).get(env.cid)) {
        return ok({ accepted: true });
      }

      // Per-sender quota: 100 inbound milestone statements/day per counterparty.
      const rateOk = checkAndRecordRateWindow(
        ctx.tx,
        ctx.tx.repo(milestoneInboxRateRepo),
        `ms:${env.author}`,
        nowMs,
        DAY_MS,
        MAX_INBOUND_MILESTONE_STATEMENTS_PER_DAY,
      );
      if (!rateOk.ok) {
        return quarantineMilestone(ctx, 'RATE_LIMITED', env.cid, env.author);
      }

      if (env.type === MILESTONE_SUBMISSION_STATEMENT) {
        const parsed = milestoneSubmissionStatementPayloadSchema.safeParse(env.payload);
        if (!parsed.success || !validateDeliverables(parsed.data.deliverables)) {
          return quarantineMilestone(ctx, 'VALIDATION_FAILED', env.cid, env.author);
        }
        const p = parsed.data;
        const mRow = ctx.tx.repo(milestoneRepo).get(p.milestoneId);
        if (!mRow || mRow.data.bookingId !== p.bookingId) {
          return quarantineMilestone(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        }
        const m = mRow.data;
        if (env.author !== m.providerId) {
          return quarantineMilestone(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        }
        // Fork detection: two different submissions with the same prevSubmissionCid -> freeze milestone!
        if (m.submissions.some((s) => (s.prevCid ?? null) === p.prevSubmissionCid && s.cid !== env.cid)) {
          recordMilestoneStatement(ctx.tx, { cid: env.cid, bookingId: m.bookingId, milestoneId: m.id, type: env.type, author: env.author, payload: p, envelope: env.envelope, at: nowIso });
          ctx.tx.repo(milestoneRepo).put(
            mRow.id,
            { ...m, forked: true, conflictingCids: [...(m.conflictingCids ?? []), env.cid], revision: mRow.revision + 1, updatedAt: nowIso },
            { expectedRevision: mRow.revision },
          );
          return ok({ accepted: true });
        }
        if (m.status !== 'pending' && m.status !== 'changes_requested') {
          return quarantineMilestone(ctx, 'CONFLICT_STATE', env.cid, env.author);
        }
        const expectedPrev = m.submissions[m.submissions.length - 1]?.cid ?? null;
        if (p.prevSubmissionCid !== expectedPrev) {
          return quarantineMilestone(ctx, 'SERVICES_SUBMISSION_STALE', env.cid, env.author);
        }

        const saved = ctx.tx.repo(milestoneRepo).put(
          mRow.id,
          {
            ...m,
            status: 'submitted',
            submissions: [
              ...m.submissions,
              { cid: env.cid, prevCid: p.prevSubmissionCid, deliverables: p.deliverables, note: p.note, claimedAt: p.claimedAt },
            ],
            syncState: { ...m.syncState, [m.providerId]: { state: 'peer_accepted', at: nowIso } },
            revision: mRow.revision + 1,
            updatedAt: nowIso,
          },
          { expectedRevision: mRow.revision },
        );
        if (!saved.ok) return saved;
        recordMilestoneStatement(ctx.tx, { cid: env.cid, bookingId: m.bookingId, milestoneId: m.id, type: env.type, author: env.author, payload: p, envelope: env.envelope, at: nowIso });
        ctx.emit(milestoneSubmittedEvent, {
          aggregate: { type: 'service_milestone', id: m.id },
          revision: saved.value.revision,
          payload: {
            milestoneId: m.id,
            bookingId: m.bookingId,
            clientId: m.clientId,
            providerId: m.providerId,
            submissionCid: env.cid,
            deliverableCount: p.deliverables.length,
          },
        });
        return ok({ accepted: true });
      }

      if (env.type === MILESTONE_APPROVAL_STATEMENT) {
        const parsed = milestoneApprovalStatementPayloadSchema.safeParse(env.payload);
        if (!parsed.success) return quarantineMilestone(ctx, 'VALIDATION_FAILED', env.cid, env.author);
        const p = parsed.data;
        const mRow = ctx.tx.repo(milestoneRepo).get(p.milestoneId);
        if (!mRow || mRow.data.bookingId !== p.bookingId) {
          return quarantineMilestone(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        }
        const m = mRow.data;
        if (env.author !== m.clientId) {
          return quarantineMilestone(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        }
        // Fork detection: approval for a different submissionCid after already approved -> freeze!
        if (m.status === 'approved' && m.approvalCid && m.approvalCid !== env.cid) {
          recordMilestoneStatement(ctx.tx, { cid: env.cid, bookingId: m.bookingId, milestoneId: m.id, type: env.type, author: env.author, payload: p, envelope: env.envelope, at: nowIso });
          ctx.tx.repo(milestoneRepo).put(
            mRow.id,
            { ...m, forked: true, conflictingCids: [...(m.conflictingCids ?? []), env.cid], revision: mRow.revision + 1, updatedAt: nowIso },
            { expectedRevision: mRow.revision },
          );
          return ok({ accepted: true });
        }
        if (m.status !== 'submitted') return quarantineMilestone(ctx, 'CONFLICT_STATE', env.cid, env.author);
        const latest = m.submissions[m.submissions.length - 1];
        if (!latest || latest.cid !== p.submissionCid) {
          return quarantineMilestone(ctx, 'SERVICES_SUBMISSION_STALE', env.cid, env.author);
        }

        const dealId = deriveDealId({ type: 'service_milestone', id: m.id }, env.cid);
        const saved = ctx.tx.repo(milestoneRepo).put(
          mRow.id,
          {
            ...m,
            status: 'approved',
            approvalCid: env.cid,
            dealId,
            syncState: { ...m.syncState, [m.clientId]: { state: 'peer_accepted', at: nowIso } },
            revision: mRow.revision + 1,
            updatedAt: nowIso,
          },
          { expectedRevision: mRow.revision },
        );
        if (!saved.ok) return saved;
        recordMilestoneStatement(ctx.tx, { cid: env.cid, bookingId: m.bookingId, milestoneId: m.id, type: env.type, author: env.author, payload: p, envelope: env.envelope, at: nowIso });
        ctx.emit(milestoneApprovedEvent, {
          aggregate: { type: 'service_milestone', id: m.id },
          revision: saved.value.revision,
          payload: {
            milestoneId: m.id,
            bookingId: m.bookingId,
            clientId: m.clientId,
            providerId: m.providerId,
            approvalCid: env.cid,
            amount: m.amount,
            dealId,
          },
        });
        return ok({ accepted: true });
      }

      if (env.type === MILESTONE_CHANGES_REQUEST_STATEMENT) {
        const parsed = milestoneChangesRequestStatementPayloadSchema.safeParse(env.payload);
        if (!parsed.success) return quarantineMilestone(ctx, 'VALIDATION_FAILED', env.cid, env.author);
        const p = parsed.data;
        const mRow = ctx.tx.repo(milestoneRepo).get(p.milestoneId);
        if (!mRow || mRow.data.bookingId !== p.bookingId) {
          return quarantineMilestone(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        }
        const m = mRow.data;
        if (env.author !== m.clientId) {
          return quarantineMilestone(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        }
        if (m.status !== 'submitted') return quarantineMilestone(ctx, 'CONFLICT_STATE', env.cid, env.author);
        const latest = m.submissions[m.submissions.length - 1];
        if (!latest || latest.cid !== p.submissionCid) {
          return quarantineMilestone(ctx, 'SERVICES_SUBMISSION_STALE', env.cid, env.author);
        }
        if (m.changeRounds >= MAX_CHANGE_ROUNDS) {
          return quarantineMilestone(ctx, 'SERVICES_CHANGE_LIMIT', env.cid, env.author);
        }

        const nextRound = m.changeRounds + 1;
        const saved = ctx.tx.repo(milestoneRepo).put(
          mRow.id,
          {
            ...m,
            status: 'changes_requested',
            changeRounds: nextRound,
            syncState: { ...m.syncState, [m.clientId]: { state: 'peer_accepted', at: nowIso } },
            revision: mRow.revision + 1,
            updatedAt: nowIso,
          },
          { expectedRevision: mRow.revision },
        );
        if (!saved.ok) return saved;
        recordMilestoneStatement(ctx.tx, { cid: env.cid, bookingId: m.bookingId, milestoneId: m.id, type: env.type, author: env.author, payload: p, envelope: env.envelope, at: nowIso });
        ctx.emit(milestoneChangesRequestedEvent, {
          aggregate: { type: 'service_milestone', id: m.id },
          revision: saved.value.revision,
          payload: {
            milestoneId: m.id,
            bookingId: m.bookingId,
            clientId: m.clientId,
            providerId: m.providerId,
            round: nextRound,
          },
        });
        return ok({ accepted: true });
      }

      if (env.type === BOOKING_COMPLETION_STATEMENT) {
        const parsed = bookingCompletionStatementPayloadSchema.safeParse(env.payload);
        if (!parsed.success) return quarantineMilestone(ctx, 'VALIDATION_FAILED', env.cid, env.author);
        const p = parsed.data;
        const bRow = ctx.tx.repo(bookingRepo).get(p.bookingId);
        if (!bRow) return quarantineMilestone(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        const b = bRow.data;
        const role = env.author === b.clientId ? 'client' : env.author === b.providerId ? 'provider' : null;
        if (!role) return quarantineMilestone(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);

        const rows = bookingMilestones(ctx.tx, b.id);
        const summary = computeBookingCompletionSummary(
          b,
          rows.map((r) => r.data),
        );
        // V09: completion statement must match locally derived completionCid over settled milestones.
        if (!summary.ready || summary.completionCid !== p.completionCid) {
          return quarantineMilestone(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        }

        recordMilestoneStatement(ctx.tx, { cid: env.cid, bookingId: b.id, type: env.type, author: env.author, payload: p, envelope: env.envelope, at: nowIso });
        const applied = applyCompletionSignature(
          ctx,
          b,
          rows,
          summary.completionCid,
          role,
          env.cid,
          summary.settledAmount,
          nowIso,
        );
        return applied.ok ? ok({ accepted: true }) : applied;
      }

      return quarantineMilestone(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
    },
  });

  // 6. services.milestone.list_for_booking
  const listForBooking = defineQuery({
    name: 'services.milestone.list_for_booking',
    module: MILESTONES_MODULE,
    capability: 'services.milestone.read_own',
    input: listForBookingInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const actor = me();
      const bRow = ctx.tx.repo(bookingRepo).get(input.bookingId);
      if (!bRow) return err(appError('NOT_FOUND'));
      const b = bRow.data;
      if (b.clientId !== actor && b.providerId !== actor) return err(appError('NOT_FOUND'));

      const items = bookingMilestones(ctx.tx, b.id).map((r) => r.data);
      const summary = computeBookingCompletionSummary(b, items);
      const comp = items[0]?.completion;
      let completion: 'awaiting_client' | 'awaiting_provider' | 'completed' | 'not_ready' = 'not_ready';
      if (summary.ready) {
        if (comp?.clientSignatureCid && comp?.providerSignatureCid) completion = 'completed';
        else if (comp?.clientSignatureCid) completion = 'awaiting_provider';
        else completion = 'awaiting_client';
      }

      return ok({
        items,
        bookingProgress: {
          settledCount: summary.settledCount,
          totalCount: summary.totalCount,
          settledAmount: summary.settledAmount,
          completion,
        },
      });
    },
  });

  // 7. services.milestone.get
  const get = defineQuery({
    name: 'services.milestone.get',
    module: MILESTONES_MODULE,
    capability: 'services.milestone.read_own',
    input: getMilestoneInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const actor = me();
      const row = ctx.tx.repo(milestoneRepo).get(input.milestoneId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.data.clientId !== actor && row.data.providerId !== actor) return err(appError('NOT_FOUND'));
      return ok({ milestone: row.data });
    },
  });

  // Helper to resolve milestone matching a payment/deal event (V08).
  function findMilestoneByDeal(
    tx: ReadScope,
    dealId: string,
    amount?: ServiceMoneyWire,
  ): StoredRecord<Milestone> | undefined {
    const page = tx.repo(milestoneRepo).query({ where: { deal: dealId }, limit: 2 });
    if (!page.ok || page.value.items.length !== 1) return undefined;
    const row = page.value.items[0]!;
    if (amount && (amount.amount !== row.data.amount.amount || amount.currency !== row.data.amount.currency)) {
      return undefined;
    }
    return row;
  }

  // 16 Event Subscribers
  const onBookingConfirmed = defineSubscriber({
    name: 'services.milestones_booking_confirmed',
    module: MILESTONES_MODULE,
    events: [milestonesBookingConfirmedView],
    handler(ctx, env) {
      const p = env.payload;
      // Derive milestones strictly from the client-signed quote plan (never trust an altered confirmation!).
      const quoteRow = ctx.tx.repo(serviceQuoteRepo).get(p.quoteId);
      const expectedPlan = quoteRow
        ? materializeBookedMilestones(p.bookingId, quoteRow.data.milestonePlan, quoteRow.data.total)
        : p.milestonePlan.map((item) => ({
            milestoneId: deriveMilestoneId(p.bookingId, item.seq),
            seq: item.seq,
            title: item.title,
            amount: item.amount,
            ...(item.dueAt ? { dueAt: item.dueAt } : {}),
            parallel: item.parallel,
          }));

      // Verify exact plan equality & deterministic IDs & sum === total (V07).
      if (quoteRow && quoteRow.data.cid !== p.quoteCid) {
        return err(milestonesErrors.make('SERVICES_STATEMENT_INVALID'));
      }
      if (!milestonePlansEqual(p.milestonePlan, expectedPlan)) {
        return err(milestonesErrors.make('SERVICES_MILESTONE_SUM_MISMATCH'));
      }
      let sum = 0n;
      for (const item of expectedPlan) {
        if (item.milestoneId !== deriveMilestoneId(p.bookingId, item.seq)) {
          return err(milestonesErrors.make('SERVICES_MILESTONE_SUM_MISMATCH'));
        }
        if (item.amount.currency !== p.total.currency) {
          return err(milestonesErrors.make('SERVICES_MILESTONE_SUM_MISMATCH'));
        }
        sum += BigInt(item.amount.amount);
      }
      if (sum !== BigInt(p.total.amount)) {
        return err(milestonesErrors.make('SERVICES_MILESTONE_SUM_MISMATCH'));
      }

      const nowIso = ctx.clock.iso();
      for (const item of expectedPlan) {
        if (ctx.tx.repo(milestoneRepo).get(item.milestoneId)) continue; // Idempotent on duplicate delivery!
        const milestone: Milestone = {
          id: item.milestoneId,
          bookingId: p.bookingId,
          quoteCid: p.quoteCid,
          seq: item.seq,
          parallel: item.parallel,
          title: item.title,
          amount: item.amount,
          ...(item.dueAt ? { dueAt: item.dueAt } : {}),
          clientId: p.clientId,
          providerId: p.providerId,
          status: 'pending',
          submissions: [],
          changeRounds: 0,
          payment: { claimIds: [], proof: 'none', payeeAckReceived: false },
          forked: false,
          syncState: {},
          revision: 1,
          updatedAt: nowIso,
        };
        const saved = ctx.tx.repo(milestoneRepo).put(item.milestoneId, milestone, { expectedRevision: 0 });
        if (!saved.ok) return saved;
      }
      return ok(undefined);
    },
  });

  const onBookingCancelled = defineSubscriber({
    name: 'services.milestones_booking_cancelled',
    module: MILESTONES_MODULE,
    events: [milestonesBookingCancelledView],
    handler(ctx, env) {
      const nowIso = ctx.clock.iso();
      const rows = bookingMilestones(ctx.tx, env.payload.bookingId);
      for (const row of rows) {
        const m = row.data;
        const shouldCancel =
          m.status === 'pending' ||
          m.status === 'submitted' ||
          m.status === 'changes_requested' ||
          (m.status === 'disputed' && m.preDisputeStatus === 'submitted' && env.payload.reason === 'mutual');
        if (!shouldCancel) continue; // Approved & settled milestones KEEP their Deal and obligation!
        const saved = ctx.tx.repo(milestoneRepo).put(
          row.id,
          { ...m, status: 'cancelled', revision: row.revision + 1, updatedAt: nowIso },
          { expectedRevision: row.revision },
        );
        if (!saved.ok) return saved;
      }
      return ok(undefined);
    },
  });

  const onPaymentClaimed = defineSubscriber({
    name: 'services.milestones_payment_claimed',
    module: MILESTONES_MODULE,
    events: [milestonesPaymentClaimedView],
    handler(ctx, env) {
      const row = findMilestoneByDeal(ctx.tx, env.payload.dealId, env.payload.amount);
      if (!row || (row.data.status !== 'approved' && row.data.status !== 'disputed')) return ok(undefined);
      const claimIds = env.payload.claimId && !row.data.payment.claimIds.includes(env.payload.claimId)
        ? [...row.data.payment.claimIds, env.payload.claimId]
        : row.data.payment.claimIds;
      const saved = ctx.tx.repo(milestoneRepo).put(
        row.id,
        {
          ...row.data,
          payment: { ...row.data.payment, claimIds, proof: 'claimed' },
          revision: row.revision + 1,
          updatedAt: ctx.clock.iso(),
        },
        { expectedRevision: row.revision },
      );
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onPaymentAcknowledged = defineSubscriber({
    name: 'services.milestones_payment_acknowledged',
    module: MILESTONES_MODULE,
    events: [milestonesPaymentAcknowledgedView],
    handler(ctx, env) {
      // N30: settle ONLY on provider-signed payment_ack (verificationSource counterparty or chain)!
      const src = env.payload.verificationSource;
      if (src !== 'counterparty' && src !== 'chain') return ok(undefined);
      const row = findMilestoneByDeal(ctx.tx, env.payload.dealId, env.payload.amount);
      if (!row) return ok(undefined);
      const m = row.data;
      if (m.status === 'settled' || m.status === 'cancelled') return ok(undefined);
      const proof = src === 'chain' && m.payment.proof === 'final' ? 'final' : 'acknowledged';
      const nowIso = ctx.clock.iso();

      if (m.status === 'disputed' && m.preDisputeStatus === 'approved') {
        // Record payee ack while frozen; settles immediately when dispute lifts.
        const saved = ctx.tx.repo(milestoneRepo).put(
          row.id,
          {
            ...m,
            payment: { ...m.payment, proof, payeeAckReceived: true },
            revision: row.revision + 1,
            updatedAt: nowIso,
          },
          { expectedRevision: row.revision },
        );
        return saved.ok ? ok(undefined) : saved;
      }
      if (m.status !== 'approved') return ok(undefined);

      const saved = ctx.tx.repo(milestoneRepo).put(
        row.id,
        {
          ...m,
          status: 'settled',
          payment: { ...m.payment, proof, payeeAckReceived: true },
          revision: row.revision + 1,
          updatedAt: nowIso,
        },
        { expectedRevision: row.revision },
      );
      if (!saved.ok) return saved;
      ctx.emit(milestoneSettledEvent, {
        aggregate: { type: 'service_milestone', id: m.id },
        revision: saved.value.revision,
        payload: {
          milestoneId: m.id,
          bookingId: m.bookingId,
          clientId: m.clientId,
          providerId: m.providerId,
          dealId: env.payload.dealId,
          proof,
        },
      });
      return ok(undefined);
    },
  });

  function makeProofUpdater<T extends string>(
    name: string,
    eventDef: EventDef<T, typeof paymentEventBase>,
    proof: 'confirming' | 'confirmed' | 'final' | 'reorged' | 'failed' | 'disputed' | 'expired',
  ) {
    return defineSubscriber({
      name,
      module: MILESTONES_MODULE,
      events: [eventDef],
      handler(ctx, env) {
        const row = findMilestoneByDeal(ctx.tx, env.payload.dealId, env.payload.amount);
        if (!row || (row.data.status !== 'approved' && row.data.status !== 'disputed')) return ok(undefined);
        // Never settle on finalized/confirmed/etc. alone! (N30 / COM-4)
        const saved = ctx.tx.repo(milestoneRepo).put(
          row.id,
          {
            ...row.data,
            payment: {
              ...row.data.payment,
              proof,
              ...(env.payload.confirmations !== undefined ? { confirmations: env.payload.confirmations } : {}),
              ...(env.payload.requiredConfirmations !== undefined
                ? { requiredConfirmations: env.payload.requiredConfirmations }
                : {}),
              ...(env.payload.finalityPolicy !== undefined ? { finalityPolicy: env.payload.finalityPolicy } : {}),
            },
            revision: row.revision + 1,
            updatedAt: ctx.clock.iso(),
          },
          { expectedRevision: row.revision },
        );
        return saved.ok ? ok(undefined) : saved;
      },
    });
  }

  const onPaymentConfirming = makeProofUpdater('services.milestones_payment_confirming', milestonesPaymentConfirmingView, 'confirming');
  const onPaymentConfirmed = makeProofUpdater('services.milestones_payment_confirmed', milestonesPaymentConfirmedView, 'confirmed');
  const onPaymentFinalized = makeProofUpdater('services.milestones_payment_finalized', milestonesPaymentFinalizedView, 'final');
  const onPaymentReorged = makeProofUpdater('services.milestones_payment_reorged', milestonesPaymentReorgedView, 'reorged');
  const onPaymentFailed = makeProofUpdater('services.milestones_payment_failed', milestonesPaymentFailedView, 'failed');
  const onPaymentDisputed = makeProofUpdater('services.milestones_payment_disputed', milestonesPaymentDisputedView, 'disputed');
  const onPaymentExpired = makeProofUpdater('services.milestones_payment_expired', milestonesPaymentExpiredView, 'expired');

  const onDealCancelled = defineSubscriber({
    name: 'services.milestones_deal_cancelled',
    module: MILESTONES_MODULE,
    events: [milestonesDealCancelledView],
    handler(ctx, env) {
      const row = findMilestoneByDeal(ctx.tx, env.payload.dealId);
      if (!row || row.data.status !== 'approved') return ok(undefined);
      const nowIso = ctx.clock.iso();
      if (env.payload.reason === 'mutual') {
        const saved = ctx.tx.repo(milestoneRepo).put(
          row.id,
          { ...row.data, status: 'cancelled', revision: row.revision + 1, updatedAt: nowIso },
          { expectedRevision: row.revision },
        );
        return saved.ok ? ok(undefined) : saved;
      }
      if (env.payload.reason === 'expired') {
        const saved = ctx.tx.repo(milestoneRepo).put(
          row.id,
          { ...row.data, payment: { ...row.data.payment, proof: 'expired' }, revision: row.revision + 1, updatedAt: nowIso },
          { expectedRevision: row.revision },
        );
        return saved.ok ? ok(undefined) : saved;
      }
      return ok(undefined);
    },
  });

  const onDisputeOpened = defineSubscriber({
    name: 'services.milestones_dispute_opened',
    module: MILESTONES_MODULE,
    events: [milestonesDisputeOpenedView],
    handler(ctx, env) {
      const nowIso = ctx.clock.iso();
      const targets = env.payload.milestoneId
        ? (() => {
            const r = ctx.tx.repo(milestoneRepo).get(env.payload.milestoneId!);
            return r ? [r] : [];
          })()
        : bookingMilestones(ctx.tx, env.payload.bookingId);

      for (const row of targets) {
        const m = row.data;
        if (m.status === 'submitted' || m.status === 'approved') {
          const saved = ctx.tx.repo(milestoneRepo).put(
            row.id,
            {
              ...m,
              status: 'disputed',
              preDisputeStatus: m.status,
              disputeCaseId: env.payload.disputeCaseId,
              openDisputeLinkId: env.payload.linkId,
              revision: row.revision + 1,
              updatedAt: nowIso,
            },
            { expectedRevision: row.revision },
          );
          if (!saved.ok) return saved;
        } else {
          const saved = ctx.tx.repo(milestoneRepo).put(
            row.id,
            {
              ...m,
              disputeCaseId: env.payload.disputeCaseId,
              openDisputeLinkId: env.payload.linkId,
              revision: row.revision + 1,
              updatedAt: nowIso,
            },
            { expectedRevision: row.revision },
          );
          if (!saved.ok) return saved;
        }
      }
      return ok(undefined);
    },
  });

  function liftMilestoneDispute(
    ctx: { tx: WriteScope; emit: CommandContext['emit']; clock: CommandContext['clock'] },
    caseId: string,
    waivedForDid?: string,
  ): Result<void, AppError> {
    const nowIso = ctx.clock.iso();
    const rows = allRows((c) =>
      ctx.tx.repo(milestoneRepo).query({ where: { disputeCase: caseId }, limit: 100, ...(c ? { cursor: c } : {}) }),
    );
    for (const row of rows) {
      const m = row.data;
      const restoredStatus =
        m.status === 'disputed'
          ? m.preDisputeStatus === 'approved' && m.payment.payeeAckReceived
            ? 'settled'
            : (m.preDisputeStatus ?? 'submitted')
          : m.status;
      const next: Milestone = {
        ...m,
        status: restoredStatus,
        ...(waivedForDid && (waivedForDid === m.clientId || waivedForDid === m.providerId)
          ? { paymentWaivedForDid: waivedForDid }
          : {}),
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      delete (next as { preDisputeStatus?: unknown }).preDisputeStatus;
      delete (next as { disputeCaseId?: unknown }).disputeCaseId;
      delete (next as { openDisputeLinkId?: unknown }).openDisputeLinkId;
      const saved = ctx.tx.repo(milestoneRepo).put(row.id, next, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      if (m.status === 'disputed' && restoredStatus === 'settled' && m.dealId) {
        ctx.emit(milestoneSettledEvent, {
          aggregate: { type: 'service_milestone', id: m.id },
          revision: saved.value.revision,
          payload: {
            milestoneId: m.id,
            bookingId: m.bookingId,
            clientId: m.clientId,
            providerId: m.providerId,
            dealId: m.dealId,
            proof: m.payment.proof,
          },
        });
      }
    }
    return ok(undefined);
  }

  const onCommerceDisputeResolved = defineSubscriber({
    name: 'services.milestones_commerce_dispute_resolved',
    module: MILESTONES_MODULE,
    events: [milestonesCommerceDisputeResolvedView],
    handler(ctx, env) {
      const waivedForDid =
        env.payload.disposition?.kind === 'waived' ? env.payload.disposition.favouredDid : undefined;
      return liftMilestoneDispute(ctx, env.payload.caseId, waivedForDid);
    },
  });

  const onCommerceDisputeWithdrawn = defineSubscriber({
    name: 'services.milestones_commerce_dispute_withdrawn',
    module: MILESTONES_MODULE,
    events: [milestonesCommerceDisputeWithdrawnView],
    handler(ctx, env) {
      return liftMilestoneDispute(ctx, env.payload.caseId);
    },
  });

  const onDeletionCompleted = defineSubscriber({
    name: 'services.milestones_deletion_completed',
    module: MILESTONES_MODULE,
    events: [milestonesDeletionCompletedView],
    handler(ctx, env) {
      const erasedDid = env.payload.did;
      const pseudonym = env.payload.pseudonym ?? `deleted:${env.payload.requestId ?? 'principal'}`;
      if (!erasedDid) return ok(undefined);
      const nowIso = ctx.clock.iso();
      const rows = allRows((c) => ctx.tx.repo(milestoneRepo).query({ limit: 500, ...(c ? { cursor: c } : {}) }));
      for (const row of rows) {
        if (row.data.clientId !== erasedDid && row.data.providerId !== erasedDid) continue;
        const saved = ctx.tx.repo(milestoneRepo).put(
          row.id,
          {
            ...row.data,
            clientId: row.data.clientId === erasedDid ? pseudonym : row.data.clientId,
            providerId: row.data.providerId === erasedDid ? pseudonym : row.data.providerId,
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
    submit,
    approve,
    requestChanges,
    signCompletion,
    receive,
    listForBooking,
    get,
    onBookingConfirmed,
    onBookingCancelled,
    onPaymentClaimed,
    onPaymentAcknowledged,
    onPaymentConfirming,
    onPaymentConfirmed,
    onPaymentFinalized,
    onPaymentReorged,
    onPaymentFailed,
    onPaymentDisputed,
    onPaymentExpired,
    onDealCancelled,
    onDisputeOpened,
    onCommerceDisputeResolved,
    onCommerceDisputeWithdrawn,
    onDeletionCompleted,
  ];

  return {
    submit,
    approve,
    requestChanges,
    signCompletion,
    receive,
    listForBooking,
    get,
    onBookingConfirmed,
    onBookingCancelled,
    onPaymentClaimed,
    onPaymentAcknowledged,
    onPaymentConfirming,
    onPaymentConfirmed,
    onPaymentFinalized,
    onPaymentReorged,
    onPaymentFailed,
    onPaymentDisputed,
    onPaymentExpired,
    onDealCancelled,
    onDisputeOpened,
    onCommerceDisputeResolved,
    onCommerceDisputeWithdrawn,
    onDeletionCompleted,
    all,
  };
}
