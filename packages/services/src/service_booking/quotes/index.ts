// F03.S02.M01 Service quotes and booking: noncustodial signed quotes, bilateral confirmations,
// cancellation policy/advisory late-fee claims, mutual consent cancellation, and conflict handling.
// Never opens a Deal or takes payment (ADR-0009); milestone Deals are opened by F03.S02.M02 on approval.
import {
  appError,
  defineCommand,
  defineQuery,
  defineSubscriber,
  err,
  ok,
  timestamp,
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
import {
  allRows,
  asLocalCommandContext,
  checkAndRecordRateWindow,
  checkRegisteredCurrency,
  CLOCK_SKEW_TOLERANCE_MS,
  computeAdvisoryLateFee,
  contentDigestCid,
  createDeterministicParticipantPublisher,
  DAY_MS,
  defaultBlockPort,
  deriveBookingId,
  HOUR_MS,
  isLocalPrincipal,
  looksLikeStreetAddress,
  MINUTE_MS,
  plainTextField,
  positiveServiceMoneySchema,
  revisionDigestHex,
  uuidAnySchema,
  verifyInboundStatementEnvelope,
  type ParticipantStatementPublisherPort,
  type PeerSyncRecord,
  type ServiceMoneyWire,
  type ServicesBlockPort,
  type ServicesCurrencyPort,
  type StatementVerifyPort,
} from '../../shared.ts';
import {
  availabilityErrors,
  commitHoldInTx,
  extendHoldInTx,
  findCalendarForProvider,
  holdSlotInTx,
  releaseHoldInTx,
  slotHoldRepo,
} from '../../service_catalog/availability/index.ts';
import { resolveBookableOffering } from '../../service_catalog/skills/index.ts';
import {
  BOOKING_CANCELLATION_STATEMENT,
  BOOKING_CONFIRMATION_STATEMENT,
  bookingCancelledEvent,
  bookingCancellationStatementPayloadSchema,
  bookingConfirmedEvent,
  bookingConfirmationStatementPayloadSchema,
  bookingInboxRateRepo,
  bookingQuarantineRepo,
  bookingRepo,
  bookingStatementRepo,
  bookingStatusSchema,
  CANCEL_PROPOSAL_LAPSE_DAYS,
  cancellationPolicySchema,
  CONFIRM_TIMEOUT_MS,
  CONSENT_KEY_ACCEPT,
  CONSENT_KEY_CANCEL,
  CONSENT_KEY_RESUME,
  CONSENT_SUBJECT_TYPE,
  DEFAULT_QUOTE_VALID_HOURS,
  materializeBookedMilestones,
  MAX_FIRST_CONTACT_REQUESTS_PER_DAY,
  MAX_INBOUND_REQUESTS_PER_DAY,
  MAX_INBOUND_REQUESTS_PER_SENDER_DAY,
  MAX_MILESTONES,
  MAX_OPEN_REQUESTS_PER_PROVIDER,
  MAX_OPEN_REQUESTS_TOTAL,
  MAX_QUOTE_VALID_DAYS,
  MAX_REQUEST_ATTACHMENTS,
  MAX_SLOT_QUOTE_VALID_HOURS,
  milestoneDraftSchema,
  milestonePlansEqual,
  pricingBasisSchema,
  PROVIDER_CONFIRM_CUTOFF_MS,
  QUOTE_ACCEPTANCE_STATEMENT,
  QUOTE_DECLINE_STATEMENT,
  QUOTE_REQUEST_STATEMENT,
  QUOTE_STATEMENT,
  quoteAcceptedEvent,
  quoteAcceptanceStatementPayloadSchema,
  quoteDeclinedEvent,
  quoteDeclineStatementPayloadSchema,
  quoteExpiredEvent,
  quoteIssuedEvent,
  quoteRequestRepo,
  quoteRequestedEvent,
  quoteRequestStatementPayloadSchema,
  quoteRequestStatusSchema,
  QUOTES_MODULE,
  quotesAvailabilityChangedView,
  quotesBlockAddedView,
  quotesBookingCompletedView,
  quotesCommerceDisputeResolvedView,
  quotesCommerceDisputeWithdrawnView,
  quotesDeletionCompletedView,
  quotesDisputeOpenedView,
  quotesErrors,
  quotesMilestoneApprovedView,
  quotesMilestoneSubmittedView,
  quotesOfferingWithdrawnView,
  quoteStatementPayloadSchema,
  REQUEST_EXPIRY_DAYS,
  serviceQuoteRepo,
  validateMilestonePlan,
  type Booking,
  type BookingCancelReason,
  type CancellationPolicy,
  type LateFeeEvidence,
  type QuoteRequest,
  type ServiceQuote,
} from './schema.ts';

export * from './schema.ts';

/** F08.S02.M02 consent port for booking acceptance, mutual cancellation, and conflict resume. */
export interface BookingConsentSignInput {
  readonly subjectType: typeof CONSENT_SUBJECT_TYPE;
  readonly subjectRef: string;
  readonly subjectRevisionHash: string;
  readonly statementKey: typeof CONSENT_KEY_ACCEPT | typeof CONSENT_KEY_CANCEL | typeof CONSENT_KEY_RESUME;
  readonly kind: 'consent' | 'decline';
  readonly signerDid: string;
}

export interface BookingConsentVerifyInput {
  readonly subjectType: typeof CONSENT_SUBJECT_TYPE;
  readonly subjectRef: string;
  readonly subjectRevisionHash: string;
  readonly signerDid: string;
  readonly statementKey: typeof CONSENT_KEY_ACCEPT | typeof CONSENT_KEY_CANCEL | typeof CONSENT_KEY_RESUME;
  readonly consentId?: string;
}

export interface BookingConsentPort {
  sign(ctx: CommandContext, input: BookingConsentSignInput): Promise<Result<{ readonly consentId: string }, AppError>> | Result<{ readonly consentId: string }, AppError>;
  verify(
    ctx: CommandContext,
    input: BookingConsentVerifyInput,
  ):
    | Promise<Result<{ readonly result: 'valid' | 'stale' | 'revoked' | 'conflicted' | 'missing'; readonly consentId?: string }, AppError>>
    | Result<{ readonly result: 'valid' | 'stale' | 'revoked' | 'conflicted' | 'missing'; readonly consentId?: string }, AppError>;
}

/** Optional F08.S01.M03 attachment validation port for quote request attachments. */
export interface QuoteAttachmentPort {
  isValidAttachment(tx: ReadScope, attachmentId: string): boolean;
}

export interface QuotesOptions {
  localPrincipal(): string;
  readonly publisher?: ParticipantStatementPublisherPort;
  readonly verifyStatement?: StatementVerifyPort;
  readonly blocks?: ServicesBlockPort;
  readonly currency?: ServicesCurrencyPort;
  readonly consent?: BookingConsentPort;
  readonly attachments?: QuoteAttachmentPort;
}

/** Canonical SubjectCanonicalizerPort hash for a Booking (used by F08.S02.M02 consent statements). */
export function bookingRevisionHash(booking: Pick<Booking, 'id' | 'quoteCid' | 'acceptanceCid' | 'confirmationCid' | 'revision' | 'status'>): string {
  return revisionDigestHex({
    subjectType: CONSENT_SUBJECT_TYPE,
    bookingId: booking.id,
    quoteCid: booking.quoteCid,
    acceptanceCid: booking.acceptanceCid,
    confirmationCid: booking.confirmationCid ?? null,
    status: booking.status,
    revision: booking.revision,
  });
}

/** Computes advisory late fee (or undefined if within free cancellation window or zero bps). */
export function evaluateCancellationFee(params: {
  readonly total: ServiceMoneyWire;
  readonly policy: CancellationPolicy;
  readonly startUtc: string | undefined;
  readonly effectiveAtMs: number;
  readonly reason: BookingCancelReason;
}): Result<ServiceMoneyWire | undefined, AppError> {
  if (!params.startUtc || params.policy.lateFeeBps === 0) return ok(undefined);
  if (params.reason !== 'client_request') return ok(undefined);
  const startMs = Date.parse(params.startUtc);
  const freeCutoffMs = startMs - params.policy.freeUntilHoursBefore * HOUR_MS;
  if (params.effectiveAtMs <= freeCutoffMs) return ok(undefined);
  return computeAdvisoryLateFee(params.total, params.policy.lateFeeBps);
}

/**
 * Evaluates late-fee delivery evidence in the receiving vault:
 * `effectiveAt` is the earlier of `vaultReceiptMs` and earliest `relayReceipt.receivedAt`;
 * `claimedAt` replaces it ONLY when within 5 minutes of that evidence time.
 */
export function evaluateLateFeeDeliveryEvidence(params: {
  readonly total: ServiceMoneyWire;
  readonly policy: CancellationPolicy;
  readonly startUtc: string | undefined;
  readonly reason: BookingCancelReason;
  readonly claimedAt: string;
  readonly claimedFee: ServiceMoneyWire | undefined;
  readonly vaultReceiptMs: number;
  readonly relayReceipt?: { readonly relayId: string; readonly receivedAt: string };
}): Result<{ readonly effectiveAt: string; readonly evidence?: LateFeeEvidence }, AppError> {
  let evidenceMs = params.vaultReceiptMs;
  let source: 'relay_receipt' | 'vault_receipt' = 'vault_receipt';
  let relayId: string | undefined;
  if (params.relayReceipt) {
    const relayMs = Date.parse(params.relayReceipt.receivedAt);
    if (!Number.isNaN(relayMs) && relayMs < evidenceMs) {
      evidenceMs = relayMs;
      source = 'relay_receipt';
      relayId = params.relayReceipt.relayId;
    }
  }
  const claimedMs = Date.parse(params.claimedAt);
  const effectiveMs = !Number.isNaN(claimedMs) && Math.abs(claimedMs - evidenceMs) <= CLOCK_SKEW_TOLERANCE_MS
    ? claimedMs
    : evidenceMs;
  const effectiveAt = new Date(effectiveMs).toISOString();

  if (!params.startUtc || params.reason !== 'client_request') {
    return ok({ effectiveAt });
  }
  const computed = evaluateCancellationFee({
    total: params.total,
    policy: params.policy,
    startUtc: params.startUtc,
    effectiveAtMs: effectiveMs,
    reason: params.reason,
  });
  if (!computed.ok) return computed;
  const computedFee: ServiceMoneyWire = computed.value ?? { amount: '0', currency: params.total.currency };
  const claimedAmount = params.claimedFee?.amount ?? '0';
  const agrees = computedFee.amount === claimedAmount && computedFee.currency === (params.claimedFee?.currency ?? computedFee.currency);

  return ok({
    effectiveAt,
    evidence: {
      evidenceTime: new Date(evidenceMs).toISOString(),
      source,
      ...(relayId ? { relayId } : {}),
      claimedAt: params.claimedAt,
      computedFee,
      agrees,
    },
  });
}

function createDefaultConsentPort(): BookingConsentPort {
  return {
    sign(_ctx, input) {
      const consentId = contentDigestCid({
        schema: 'classrup.comms.consent/v1',
        ...input,
      });
      return ok({ consentId });
    },
    verify(_ctx, input) {
      if (!input.consentId) return ok({ result: 'missing' as const });
      return ok({ result: 'valid' as const, consentId: input.consentId });
    },
  };
}

function recordStatement(
  tx: WriteScope,
  params: {
    readonly cid: string;
    readonly subjectId: string;
    readonly type: string;
    readonly author: string;
    readonly payload: unknown;
    readonly envelope?: z.output<typeof bookingStatementRepo.schema>['envelope'];
    readonly at: string;
  },
): Result<void, AppError> {
  if (tx.repo(bookingStatementRepo).get(params.cid)) return ok(undefined);
  const saved = tx.repo(bookingStatementRepo).put(
    params.cid,
    {
      cid: params.cid,
      subjectId: params.subjectId,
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

const quoteRequestInput = z.strictObject({
  offeringId: uuidv7String(),
  description: plainTextField(10, 2000),
  preferredFromUtc: timestamp().optional(),
  preferredToUtc: timestamp().optional(),
  budget: positiveServiceMoneySchema.optional(),
  attachmentIds: z.array(uuidv7String()).max(MAX_REQUEST_ATTACHMENTS).optional(),
});

const quoteIssueInput = z.strictObject({
  requestId: uuidv7String(),
  total: positiveServiceMoneySchema,
  pricingBasis: pricingBasisSchema,
  estimatedMinutes: z.int().min(15).max(14_400).optional(),
  milestonePlan: z.array(milestoneDraftSchema).max(MAX_MILESTONES).optional(),
  proposedStartUtc: timestamp().optional(),
  durationMinutes: z.int().min(15).max(1440).optional(),
  validUntil: timestamp().optional(),
  cancellationPolicy: cancellationPolicySchema,
});

const quoteAcceptInput = z.strictObject({
  quoteId: uuidv7String(),
  expectedRevision: z.int().min(1),
});

const quoteDeclineInput = z.strictObject({
  quoteId: uuidv7String().optional(),
  requestId: uuidv7String().optional(),
  expectedRevision: z.int().min(1).optional(),
  reason: z.enum(['client_declined', 'request_cancelled', 'provider_request', 'offering_withdrawn']),
});

const bookingConfirmInput = z.strictObject({
  bookingId: uuidAnySchema,
  expectedRevision: z.int().min(1),
});

const bookingCancelInput = z.strictObject({
  bookingId: uuidAnySchema,
  expectedRevision: z.int().min(1),
  reason: z.enum([
    'client_request',
    'provider_request',
    'slot_taken',
    'quote_expired',
    'quote_superseded',
    'confirmation_timeout',
  ]),
});

const bookingProposeCancellationInput = z.strictObject({
  bookingId: uuidAnySchema,
  expectedRevision: z.int().min(1),
  decision: z.enum(['propose', 'agree', 'decline']),
});

const bookingResolveConflictInput = z.strictObject({
  bookingId: uuidAnySchema,
  expectedRevision: z.int().min(1),
  action: z.enum(['cancel', 'resume']),
});

const statementReceiveInput = z.strictObject({
  envelope: z.unknown(),
  via: z.string().min(1).max(256).optional(),
  relayReceipt: z
    .strictObject({
      relayId: z.string().min(1).max(256),
      receivedAt: timestamp(),
      sig: z.string().min(1).max(256).optional(),
    })
    .optional(),
});

const quoteGetInput = z.strictObject({
  quoteId: uuidv7String(),
});

const quoteListMineInput = z.strictObject({
  role: z.enum(['client', 'provider']).optional(),
  status: quoteRequestStatusSchema.optional(),
  firstContact: z.boolean().optional(),
  cursor: z.string().max(512).optional(),
  limit: z.int().min(1).max(50).optional(),
});

const bookingListMineInput = z.strictObject({
  status: bookingStatusSchema.optional(),
  fromUtc: timestamp().optional(),
  toUtc: timestamp().optional(),
  cursor: z.string().max(512).optional(),
  limit: z.int().min(1).max(50).optional(),
});

/** Local sweep for request/quote expiries, 24h confirmation timeouts, and 7d cancel proposal lapses. */
export function sweepBookingTimeouts(
  ctx: CommandContext,
  options: Pick<QuotesOptions, 'localPrincipal' | 'publisher'>,
): Result<{ readonly expiredRequests: number; readonly expiredQuotes: number; readonly timedOutBookings: number }, AppError> {
  const me = options.localPrincipal();
  const publisher = options.publisher ?? createDeterministicParticipantPublisher();
  const nowMs = ctx.clock.now();
  const nowIso = ctx.clock.iso();
  let expiredRequests = 0;
  let expiredQuotes = 0;
  let timedOutBookings = 0;

  // 1. Open requests past 14 days -> expired.
  const openReqs = allRows((c) => ctx.tx.repo(quoteRequestRepo).query({ where: { status: 'open' }, limit: 500, ...(c ? { cursor: c } : {}) }));
  for (const row of openReqs) {
    if (Date.parse(row.data.expiresAt) > nowMs) continue;
    const saved = ctx.tx.repo(quoteRequestRepo).put(
      row.id,
      { ...row.data, status: 'expired', revision: row.revision + 1, updatedAt: nowIso },
      { expectedRevision: row.revision },
    );
    if (!saved.ok) return saved;
    expiredRequests += 1;
  }

  // 2. Issued quotes past validUntil + 5 minutes -> expired; request returns to open; hold released.
  const quotes = allRows((c) => ctx.tx.repo(serviceQuoteRepo).query({ limit: 500, ...(c ? { cursor: c } : {}) }));
  for (const row of quotes) {
    if (row.data.status !== 'issued') continue;
    if (Date.parse(row.data.validUntil) + CLOCK_SKEW_TOLERANCE_MS > nowMs) continue;
    const saved = ctx.tx.repo(serviceQuoteRepo).put(
      row.id,
      { ...row.data, status: 'expired', revision: row.revision + 1, updatedAt: nowIso },
      { expectedRevision: row.revision },
    );
    if (!saved.ok) return saved;
    if (row.data.slotHoldId && row.data.providerId === me) {
      releaseHoldInTx(ctx, { holdId: row.data.slotHoldId, reason: 'quote_expired' });
    }
    const req = ctx.tx.repo(quoteRequestRepo).get(row.data.requestId);
    if (req && req.data.status === 'quoted') {
      ctx.tx.repo(quoteRequestRepo).put(
        req.id,
        { ...req.data, status: 'open', revision: req.revision + 1, updatedAt: nowIso },
        { expectedRevision: req.revision },
      );
    }
    ctx.emit(quoteExpiredEvent, {
      aggregate: { type: 'service_quote', id: row.id },
      revision: saved.value.revision,
      payload: {
        quoteId: row.id,
        requestId: row.data.requestId,
        clientId: row.data.clientId,
        providerId: row.data.providerId,
      },
    });
    expiredQuotes += 1;
  }

  // 3. Awaiting confirmation bookings past 24h timeout -> sign confirmation_timeout cancellation.
  const awaiting = allRows((c) =>
    ctx.tx.repo(bookingRepo).query({ where: { status: 'awaiting_confirmation' }, limit: 500, ...(c ? { cursor: c } : {}) }),
  );
  for (const row of awaiting) {
    const b = row.data;
    const isClient = b.clientId === me;
    const baseIso = isClient ? b.acceptanceSignedAt ?? b.createdAt : b.acceptanceReceivedAt ?? b.createdAt;
    if (Date.parse(baseIso) + CONFIRM_TIMEOUT_MS > nowMs) continue;

    const peerDid = isClient ? b.providerId : b.clientId;
    const payload = {
      bookingId: b.id,
      quoteId: b.quoteId,
      reason: 'confirmation_timeout' as const,
      claimedAt: nowIso,
    };
    const sent = publisher.publish(ctx.tx, {
      type: BOOKING_CANCELLATION_STATEMENT,
      audience: 'participants',
      payload,
      recipients: [peerDid],
    });
    if (!sent.ok) return sent;
    recordStatement(ctx.tx, {
      cid: sent.value.cid,
      subjectId: b.id,
      type: BOOKING_CANCELLATION_STATEMENT,
      author: me,
      payload,
      envelope: sent.value.envelope,
      at: nowIso,
    });
    if (b.slotHoldId && b.providerId === me) {
      releaseHoldInTx(ctx, { holdId: b.slotHoldId, reason: 'booking_cancelled', allowCommitted: true });
    }
    const saved = ctx.tx.repo(bookingRepo).put(
      row.id,
      {
        ...b,
        status: 'cancelled',
        cancelledBy: isClient ? 'client' : 'provider',
        cancelReason: 'confirmation_timeout',
        cancellationCid: sent.value.cid,
        cancelledAt: nowIso,
        syncState: { ...b.syncState, [peerDid]: { state: 'prepared', at: nowIso } },
        revision: row.revision + 1,
        updatedAt: nowIso,
      },
      { expectedRevision: row.revision },
    );
    if (!saved.ok) return saved;
    ctx.emit(bookingCancelledEvent, {
      aggregate: { type: 'service_booking', id: b.id },
      revision: saved.value.revision,
      payload: {
        bookingId: b.id,
        quoteId: b.quoteId,
        ...(b.slotHoldId ? { slotHoldId: b.slotHoldId } : {}),
        clientId: b.clientId,
        providerId: b.providerId,
        cancelledBy: isClient ? 'client' : 'provider',
        reason: 'confirmation_timeout',
        effectiveAt: nowIso,
        cancellationCid: sent.value.cid,
      },
    });
    timedOutBookings += 1;
  }

  // 4. Confirmed bookings whose startUtc has passed -> in_progress; lapsed cancellation_proposed -> in_progress.
  const confirmed = allRows((c) => ctx.tx.repo(bookingRepo).query({ where: { status: 'confirmed' }, limit: 500, ...(c ? { cursor: c } : {}) }));
  for (const row of confirmed) {
    if (row.data.startUtc && Date.parse(row.data.startUtc) <= nowMs) {
      ctx.tx.repo(bookingRepo).put(
        row.id,
        { ...row.data, status: 'in_progress', revision: row.revision + 1, updatedAt: nowIso },
        { expectedRevision: row.revision },
      );
    }
  }
  const proposed = allRows((c) =>
    ctx.tx.repo(bookingRepo).query({ where: { status: 'cancellation_proposed' }, limit: 500, ...(c ? { cursor: c } : {}) }),
  );
  for (const row of proposed) {
    if (row.data.cancelProposal && Date.parse(row.data.cancelProposal.expiresAt) <= nowMs) {
      const next: Booking = { ...row.data, status: 'in_progress', revision: row.revision + 1, updatedAt: nowIso };
      delete (next as { cancelProposal?: unknown }).cancelProposal;
      ctx.tx.repo(bookingRepo).put(row.id, next, { expectedRevision: row.revision });
    }
  }

  return ok({ expiredRequests, expiredQuotes, timedOutBookings });
}

export function quotesDefinitions(options: QuotesOptions) {
  const me = () => options.localPrincipal();
  const blocks = options.blocks ?? defaultBlockPort;
  const publisher: ParticipantStatementPublisherPort = options.publisher ?? createDeterministicParticipantPublisher();
  const consentPort: BookingConsentPort = options.consent ?? createDefaultConsentPort();

  function hasPriorInteraction(tx: ReadScope, clientId: string, providerId: string): boolean {
    const reqs = allRows((c) => tx.repo(quoteRequestRepo).query({ where: { client: clientId }, limit: 100, ...(c ? { cursor: c } : {}) }));
    if (reqs.some((r) => r.data.providerId === providerId && r.data.status !== 'cancelled')) return true;
    const bookings = allRows((c) => tx.repo(bookingRepo).query({ where: { client: clientId }, limit: 100, ...(c ? { cursor: c } : {}) }));
    return bookings.some((b) => b.data.providerId === providerId);
  }

  function checkClientOpenRequestLimits(
    tx: ReadScope,
    clientId: string,
    providerId: string,
    offeringId: string,
    nowMs: number,
  ): Result<void, AppError> {
    const reqs = allRows((c) => tx.repo(quoteRequestRepo).query({ where: { client: clientId }, limit: 500, ...(c ? { cursor: c } : {}) }));
    let openTotal = 0;
    let openForProvider = 0;
    for (const r of reqs) {
      if (r.data.status !== 'open' && r.data.status !== 'quoted') continue;
      if (r.data.status === 'open' && Date.parse(r.data.expiresAt) <= nowMs) continue;
      openTotal += 1;
      if (r.data.providerId === providerId) openForProvider += 1;
      if (r.data.offeringId === offeringId) {
        return err(quotesErrors.make('SERVICES_REQUEST_LIMIT', { params: { reason: 'duplicate_offering_request' } }));
      }
    }
    if (openTotal >= MAX_OPEN_REQUESTS_TOTAL || openForProvider >= MAX_OPEN_REQUESTS_PER_PROVIDER) {
      return err(quotesErrors.make('SERVICES_REQUEST_LIMIT'));
    }
    return ok(undefined);
  }

  function quarantineStatement(
    ctx: CommandContext,
    code: string,
    cid?: string,
    author?: string,
  ): Result<{ readonly accepted: false; readonly quarantined: true; readonly code: string; readonly appliedIds: readonly string[] }, AppError> {
    const saved = ctx.tx.repo(bookingQuarantineRepo).put(
      ctx.ids.next(),
      {
        ...(cid ? { cid } : {}),
        ...(author ? { author } : {}),
        code,
        at: ctx.clock.iso(),
      },
      { expectedRevision: 0 },
    );
    if (!saved.ok) return saved;
    return ok({ accepted: false as const, quarantined: true as const, code, appliedIds: [] as const });
  }

  // 1. services.quote.request
  const requestQuote = defineCommand({
    name: 'services.quote.request',
    module: QUOTES_MODULE,
    capability: 'services.quote.request',
    idempotent: true,
    deliveryEligible: true,
    input: quoteRequestInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const clientId = me();
      const offering = resolveBookableOffering(ctx.tx, input.offeringId);
      if (!offering || offering.providerId === clientId) {
        return err(quotesErrors.make('SERVICES_OFFERING_NOT_BOOKABLE'));
      }
      if (blocks.isBlockedEither(clientId, offering.providerId)) {
        return err(appError('BLOCKED_PARTY'));
      }
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();

      if (input.preferredFromUtc && input.preferredToUtc) {
        const fromMs = Date.parse(input.preferredFromUtc);
        const toMs = Date.parse(input.preferredToUtc);
        if (toMs <= fromMs || toMs > nowMs + 90 * DAY_MS) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'preferredToUtc', code: 'OUT_OF_RANGE' }] }));
        }
      } else if (input.preferredToUtc && Date.parse(input.preferredToUtc) > nowMs + 90 * DAY_MS) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'preferredToUtc', code: 'OUT_OF_RANGE' }] }));
      }
      if (input.budget) {
        const currOk = checkRegisteredCurrency(ctx.tx, input.budget.currency, 'budget.currency', options.currency);
        if (!currOk.ok) return currOk;
      }
      const attachmentIds = input.attachmentIds ?? [];
      if (options.attachments) {
        for (const attId of attachmentIds) {
          if (!options.attachments.isValidAttachment(ctx.tx, attId)) {
            return err(appError('VALIDATION_FAILED', { fields: [{ path: 'attachmentIds', code: 'INVALID_ATTACHMENT' }] }));
          }
        }
      }

      const limitsOk = checkClientOpenRequestLimits(ctx.tx, clientId, offering.providerId, input.offeringId, nowMs);
      if (!limitsOk.ok) return limitsOk;

      const requestId = ctx.ids.next();
      const expiresAt = new Date(nowMs + REQUEST_EXPIRY_DAYS * DAY_MS).toISOString();
      const payload = {
        requestId,
        offeringId: input.offeringId,
        clientId,
        providerId: offering.providerId,
        description: input.description,
        ...(input.preferredFromUtc ? { preferredFromUtc: input.preferredFromUtc } : {}),
        ...(input.preferredToUtc ? { preferredToUtc: input.preferredToUtc } : {}),
        ...(input.budget ? { budget: input.budget } : {}),
        attachmentIds,
        expiresAt,
      };

      const sent = publisher.publish(ctx.tx, {
        type: QUOTE_REQUEST_STATEMENT,
        audience: 'participants',
        payload,
        recipients: [offering.providerId],
      });
      if (!sent.ok) return sent;

      const syncState: Record<string, PeerSyncRecord> = {
        [offering.providerId]: { state: 'prepared', at: nowIso },
      };
      const reqRecord: QuoteRequest = {
        id: requestId,
        offeringId: input.offeringId,
        clientId,
        providerId: offering.providerId,
        description: input.description,
        ...(input.preferredFromUtc ? { preferredFromUtc: input.preferredFromUtc } : {}),
        ...(input.preferredToUtc ? { preferredToUtc: input.preferredToUtc } : {}),
        ...(input.budget ? { budget: input.budget } : {}),
        attachmentIds,
        status: 'open',
        firstContact: false,
        cid: sent.value.cid,
        syncState,
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
        expiresAt,
      };
      const saved = ctx.tx.repo(quoteRequestRepo).put(requestId, reqRecord, { expectedRevision: 0 });
      if (!saved.ok) return saved;
      recordStatement(ctx.tx, {
        cid: sent.value.cid,
        subjectId: requestId,
        type: QUOTE_REQUEST_STATEMENT,
        author: clientId,
        payload,
        envelope: sent.value.envelope,
        at: nowIso,
      });

      ctx.emit(quoteRequestedEvent, {
        aggregate: { type: 'quote_request', id: requestId },
        revision: saved.value.revision,
        payload: {
          requestId,
          offeringId: input.offeringId,
          clientId,
          providerId: offering.providerId,
          cid: sent.value.cid,
          firstContact: false,
        },
      });

      return ok({
        requestId,
        cid: sent.value.cid,
        syncState,
        addressWarning: looksLikeStreetAddress(input.description),
      });
    },
  });

  // 2. services.quote.issue
  const issueQuote = defineCommand({
    name: 'services.quote.issue',
    module: QUOTES_MODULE,
    capability: 'services.quote.issue',
    idempotent: true,
    deliveryEligible: true,
    input: quoteIssueInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const providerId = me();
      const reqRow = ctx.tx.repo(quoteRequestRepo).get(input.requestId);
      if (!reqRow) return err(appError('NOT_FOUND'));
      const req = reqRow.data;
      if (req.providerId !== providerId) return err(appError('FORBIDDEN'));
      if (req.status !== 'open' && req.status !== 'quoted') return err(appError('CONFLICT_STATE'));

      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      if (Date.parse(req.expiresAt) <= nowMs) return err(appError('EXPIRED'));
      if (blocks.isBlockedEither(providerId, req.clientId)) return err(appError('BLOCKED_PARTY'));

      const offering = resolveBookableOffering(ctx.tx, req.offeringId);
      if (!offering || offering.providerId !== providerId) {
        return err(quotesErrors.make('SERVICES_OFFERING_NOT_BOOKABLE'));
      }

      const currOk = checkRegisteredCurrency(ctx.tx, input.total.currency, 'total.currency', options.currency);
      if (!currOk.ok) return currOk;

      if (input.pricingBasis === 'hourly_estimate' && input.estimatedMinutes === undefined) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'estimatedMinutes', code: 'REQUIRED' }] }));
      }
      const milestonePlan = input.milestonePlan ?? [];
      if (!validateMilestonePlan(milestonePlan, input.total)) {
        return err(quotesErrors.make('SERVICES_MILESTONE_SUM_MISMATCH'));
      }

      // V05: validUntil within 1h..14d (at most 72h when proposedStartUtc is set).
      const validUntilIso = input.validUntil ?? new Date(nowMs + DEFAULT_QUOTE_VALID_HOURS * HOUR_MS).toISOString();
      const validUntilMs = Date.parse(validUntilIso);
      const minValidMs = nowMs + HOUR_MS;
      const maxValidMs = input.proposedStartUtc
        ? nowMs + MAX_SLOT_QUOTE_VALID_HOURS * HOUR_MS
        : nowMs + MAX_QUOTE_VALID_DAYS * DAY_MS;
      if (validUntilMs < minValidMs || validUntilMs > maxValidMs) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'validUntil', code: 'OUT_OF_RANGE' }] }));
      }
      if (input.proposedStartUtc !== undefined && input.durationMinutes === undefined) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'durationMinutes', code: 'REQUIRED' }] }));
      }

      // Supersede any existing issued quote for the same request and release its hold atomically.
      const existingQuotes = allRows((c) =>
        ctx.tx.repo(serviceQuoteRepo).query({ where: { request: req.id }, limit: 100, ...(c ? { cursor: c } : {}) }),
      );
      let supersededQuoteId: string | undefined;
      for (const oldRow of existingQuotes) {
        if (oldRow.data.status !== 'issued') continue;
        supersededQuoteId = oldRow.id;
        if (oldRow.data.slotHoldId) {
          const rel = releaseHoldInTx(ctx, { holdId: oldRow.data.slotHoldId, reason: 'superseded' });
          if (!rel.ok && rel.error.code !== 'CONFLICT_STATE') return rel;
        }
        const supSaved = ctx.tx.repo(serviceQuoteRepo).put(
          oldRow.id,
          { ...oldRow.data, status: 'superseded', revision: oldRow.revision + 1, updatedAt: nowIso },
          { expectedRevision: oldRow.revision },
        );
        if (!supSaved.ok) return supSaved;
        ctx.emit(quoteDeclinedEvent, {
          aggregate: { type: 'service_quote', id: oldRow.id },
          revision: supSaved.value.revision,
          payload: {
            quoteId: oldRow.id,
            requestId: req.id,
            clientId: req.clientId,
            providerId,
            declinedBy: 'provider',
            reason: 'superseded',
          },
        });
      }

      const quoteId = ctx.ids.next();
      const cal = findCalendarForProvider(ctx.tx, providerId, req.offeringId);
      const providerTimeZone = cal?.data.timeZone ?? offering.providerTimeZone;

      let slotHoldId: string | undefined;
      let holdExpiresAt: string | undefined;
      if (input.proposedStartUtc && input.durationMinutes) {
        if (!cal) {
          return err(appError('PRECONDITION_FAILED', { params: { reason: 'calendar_missing' } }));
        }
        const ttlMs = validUntilMs - nowMs + CLOCK_SKEW_TOLERANCE_MS;
        const held = holdSlotInTx(
          ctx,
          {
            calendarId: cal.id,
            startUtc: input.proposedStartUtc,
            durationMinutes: input.durationMinutes,
            holderId: req.clientId,
            quoteId,
            ttlMs,
          },
          blocks,
        );
        if (!held.ok) return held;
        slotHoldId = held.value.holdId;
        holdExpiresAt = held.value.expiresAt;
      }

      const payload = {
        quoteId,
        requestId: req.id,
        offeringId: req.offeringId,
        providerId,
        clientId: req.clientId,
        total: input.total,
        pricingBasis: input.pricingBasis,
        ...(input.estimatedMinutes !== undefined ? { estimatedMinutes: input.estimatedMinutes } : {}),
        milestonePlan,
        ...(input.proposedStartUtc ? { proposedStartUtc: input.proposedStartUtc } : {}),
        ...(input.durationMinutes !== undefined ? { durationMinutes: input.durationMinutes } : {}),
        providerTimeZone,
        validUntil: validUntilIso,
        cancellationPolicy: input.cancellationPolicy,
        ...(supersededQuoteId ? { supersedes: supersededQuoteId } : {}),
      };

      const sent = publisher.publish(ctx.tx, {
        type: QUOTE_STATEMENT,
        audience: 'participants',
        payload,
        recipients: [req.clientId],
      });
      if (!sent.ok) return sent;

      const syncState: Record<string, PeerSyncRecord> = {
        [req.clientId]: { state: 'prepared', at: nowIso },
      };
      const quote: ServiceQuote = {
        id: quoteId,
        requestId: req.id,
        offeringId: req.offeringId,
        providerId,
        clientId: req.clientId,
        total: input.total,
        pricingBasis: input.pricingBasis,
        ...(input.estimatedMinutes !== undefined ? { estimatedMinutes: input.estimatedMinutes } : {}),
        milestonePlan,
        ...(input.proposedStartUtc ? { proposedStartUtc: input.proposedStartUtc } : {}),
        ...(input.durationMinutes !== undefined ? { durationMinutes: input.durationMinutes } : {}),
        providerTimeZone,
        validUntil: validUntilIso,
        cancellationPolicy: input.cancellationPolicy,
        ...(slotHoldId ? { slotHoldId } : {}),
        needsReconfirmation: false,
        ...(supersededQuoteId ? { supersedes: supersededQuoteId } : {}),
        status: 'issued',
        cid: sent.value.cid,
        syncState,
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const savedQuote = ctx.tx.repo(serviceQuoteRepo).put(quoteId, quote, { expectedRevision: 0 });
      if (!savedQuote.ok) return savedQuote;

      const savedReq = ctx.tx.repo(quoteRequestRepo).put(
        reqRow.id,
        { ...req, status: 'quoted', revision: reqRow.revision + 1, updatedAt: nowIso },
        { expectedRevision: reqRow.revision },
      );
      if (!savedReq.ok) return savedReq;

      recordStatement(ctx.tx, {
        cid: sent.value.cid,
        subjectId: quoteId,
        type: QUOTE_STATEMENT,
        author: providerId,
        payload,
        envelope: sent.value.envelope,
        at: nowIso,
      });

      ctx.emit(quoteIssuedEvent, {
        aggregate: { type: 'service_quote', id: quoteId },
        revision: savedQuote.value.revision,
        payload: {
          quoteId,
          requestId: req.id,
          clientId: req.clientId,
          providerId,
          total: input.total,
          validUntil: validUntilIso,
          cid: sent.value.cid,
          ...(supersededQuoteId ? { supersedes: supersededQuoteId } : {}),
        },
      });

      return ok({
        quoteId,
        cid: sent.value.cid,
        ...(slotHoldId ? { slotHoldId } : {}),
        ...(holdExpiresAt ? { holdExpiresAt } : {}),
        ...(supersededQuoteId ? { supersededQuoteId } : {}),
        syncState,
      });
    },
  });

  // 3. services.quote.accept
  const acceptQuote = defineCommand({
    name: 'services.quote.accept',
    module: QUOTES_MODULE,
    capability: 'services.quote.accept',
    idempotent: true,
    deliveryEligible: true,
    input: quoteAcceptInput,
    async handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const clientId = me();
      const quoteRow = ctx.tx.repo(serviceQuoteRepo).get(input.quoteId);
      if (!quoteRow) return err(appError('NOT_FOUND'));
      const quote = quoteRow.data;
      if (quote.clientId !== clientId) return err(appError('FORBIDDEN'));
      if (blocks.isBlockedEither(clientId, quote.providerId)) return err(appError('BLOCKED_PARTY'));
      if (quote.status !== 'issued') {
        if (quote.status === 'superseded' || quote.status === 'withdrawn') {
          return err(quotesErrors.make('SERVICES_QUOTE_NOT_ACCEPTABLE'));
        }
        return err(appError('CONFLICT_STATE'));
      }
      if (quoteRow.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: quoteRow.revision } }));
      }
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      if (Date.parse(quote.validUntil) + CLOCK_SKEW_TOLERANCE_MS < nowMs) {
        return err(appError('EXPIRED'));
      }

      const subjectRevisionHash = revisionDigestHex({ quoteCid: quote.cid });
      const signedConsent = await consentPort.sign(ctx, {
        subjectType: CONSENT_SUBJECT_TYPE,
        subjectRef: quote.id,
        subjectRevisionHash,
        statementKey: CONSENT_KEY_ACCEPT,
        kind: 'consent',
        signerDid: clientId,
      });
      if (!signedConsent.ok) return signedConsent;
      const consentId = signedConsent.value.consentId;

      const verifiedConsent = await consentPort.verify(ctx, {
        subjectType: CONSENT_SUBJECT_TYPE,
        subjectRef: quote.id,
        subjectRevisionHash,
        signerDid: clientId,
        statementKey: CONSENT_KEY_ACCEPT,
        consentId,
      });
      if (!verifiedConsent.ok || verifiedConsent.value.result !== 'valid') {
        return err(quotesErrors.make('SERVICES_QUOTE_NOT_ACCEPTABLE'));
      }

      const acceptPayload = {
        quoteId: quote.id,
        quoteCid: quote.cid,
        requestId: quote.requestId,
        consentId,
        signedAt: nowIso,
      };
      const sent = publisher.publish(ctx.tx, {
        type: QUOTE_ACCEPTANCE_STATEMENT,
        audience: 'participants',
        payload: acceptPayload,
        recipients: [quote.providerId],
      });
      if (!sent.ok) return sent;

      const acceptanceCid = sent.value.cid;
      const bookingId = deriveBookingId(acceptanceCid);
      const bookedPlan = materializeBookedMilestones(bookingId, quote.milestonePlan, quote.total);
      const endUtc =
        quote.proposedStartUtc && quote.durationMinutes
          ? new Date(Date.parse(quote.proposedStartUtc) + quote.durationMinutes * MINUTE_MS).toISOString()
          : undefined;
      const syncState: Record<string, PeerSyncRecord> = {
        [quote.providerId]: { state: 'prepared', at: nowIso },
      };

      const booking: Booking = {
        id: bookingId,
        quoteId: quote.id,
        quoteCid: quote.cid,
        acceptanceCid,
        consentId,
        clientId: quote.clientId,
        providerId: quote.providerId,
        ...(quote.proposedStartUtc ? { startUtc: quote.proposedStartUtc } : {}),
        ...(endUtc ? { endUtc } : {}),
        total: quote.total,
        milestonePlan: bookedPlan,
        dealIds: [],
        cancellationPolicy: quote.cancellationPolicy,
        acceptanceSignedAt: nowIso,
        status: 'awaiting_confirmation',
        milestoneSubmitted: false,
        syncState,
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const savedBooking = ctx.tx.repo(bookingRepo).put(bookingId, booking, { expectedRevision: 0 });
      if (!savedBooking.ok) return savedBooking;

      const savedQuote = ctx.tx.repo(serviceQuoteRepo).put(
        quoteRow.id,
        { ...quote, status: 'accepted', revision: quoteRow.revision + 1, updatedAt: nowIso },
        { expectedRevision: quoteRow.revision },
      );
      if (!savedQuote.ok) return savedQuote;

      const reqRow = ctx.tx.repo(quoteRequestRepo).get(quote.requestId);
      if (reqRow && reqRow.data.status === 'quoted') {
        const savedReq = ctx.tx.repo(quoteRequestRepo).put(
          reqRow.id,
          { ...reqRow.data, status: 'accepted', revision: reqRow.revision + 1, updatedAt: nowIso },
          { expectedRevision: reqRow.revision },
        );
        if (!savedReq.ok) return savedReq;
      }

      recordStatement(ctx.tx, {
        cid: acceptanceCid,
        subjectId: bookingId,
        type: QUOTE_ACCEPTANCE_STATEMENT,
        author: clientId,
        payload: acceptPayload,
        envelope: sent.value.envelope,
        at: nowIso,
      });

      ctx.emit(quoteAcceptedEvent, {
        aggregate: { type: 'service_quote', id: quote.id },
        revision: savedQuote.value.revision,
        payload: {
          quoteId: quote.id,
          requestId: quote.requestId,
          bookingId,
          clientId: quote.clientId,
          providerId: quote.providerId,
          acceptanceCid,
        },
      });

      return ok({
        bookingId,
        status: 'awaiting_confirmation' as const,
        acceptanceCid,
        consentId,
        syncState,
      });
    },
  });

  // 4. services.quote.decline
  const declineQuote = defineCommand({
    name: 'services.quote.decline',
    module: QUOTES_MODULE,
    capability: 'services.quote.decline',
    idempotent: true,
    deliveryEligible: true,
    input: quoteDeclineInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      if (!input.quoteId && !input.requestId) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'quoteId', code: 'REQUIRED' }] }));
      }
      const actor = me();
      const nowIso = ctx.clock.iso();

      if (input.quoteId) {
        const qRow = ctx.tx.repo(serviceQuoteRepo).get(input.quoteId);
        if (!qRow) return err(appError('NOT_FOUND'));
        const q = qRow.data;
        if (q.clientId !== actor && q.providerId !== actor) return err(appError('FORBIDDEN'));
        const role: 'client' | 'provider' = q.clientId === actor ? 'client' : 'provider';

        // Role-specific reason check.
        const allowed =
          role === 'client'
            ? input.reason === 'client_declined' || input.reason === 'request_cancelled'
            : input.reason === 'provider_request' || input.reason === 'request_cancelled' || input.reason === 'offering_withdrawn';
        if (!allowed) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'reason', code: 'ROLE_MISMATCH' }] }));
        if (q.status !== 'issued') return err(appError('CONFLICT_STATE'));
        if (input.expectedRevision !== undefined && qRow.revision !== input.expectedRevision) {
          return err(appError('CONFLICT_REVISION', { params: { currentRevision: qRow.revision } }));
        }

        const peerDid = role === 'client' ? q.providerId : q.clientId;
        const payload = { quoteId: q.id, requestId: q.requestId, reason: input.reason };
        const sent = publisher.publish(ctx.tx, {
          type: QUOTE_DECLINE_STATEMENT,
          audience: 'participants',
          payload,
          recipients: [peerDid],
        });
        if (!sent.ok) return sent;

        if (q.slotHoldId && role === 'provider') {
          const holdReason =
            input.reason === 'offering_withdrawn'
              ? 'offering_withdrawn'
              : input.reason === 'request_cancelled'
                ? 'request_cancelled'
                : 'quote_withdrawn';
          releaseHoldInTx(ctx, { holdId: q.slotHoldId, reason: holdReason });
        }

        const nextStatus = role === 'client' ? 'declined' : 'withdrawn';
        const savedQ = ctx.tx.repo(serviceQuoteRepo).put(
          qRow.id,
          {
            ...q,
            status: nextStatus,
            ...(role === 'provider' && input.reason !== 'client_declined' ? { withdrawReason: input.reason } : {}),
            revision: qRow.revision + 1,
            updatedAt: nowIso,
          },
          { expectedRevision: qRow.revision },
        );
        if (!savedQ.ok) return savedQ;

        const reqRow = ctx.tx.repo(quoteRequestRepo).get(q.requestId);
        if (reqRow && (reqRow.data.status === 'quoted' || reqRow.data.status === 'open')) {
          const cancelReq = input.reason === 'request_cancelled' || input.reason === 'offering_withdrawn';
          ctx.tx.repo(quoteRequestRepo).put(
            reqRow.id,
            {
              ...reqRow.data,
              status: cancelReq ? 'cancelled' : 'open',
              ...(cancelReq
                ? { cancelReason: input.reason === 'offering_withdrawn' ? 'offering_withdrawn' : 'client_cancelled' }
                : {}),
              revision: reqRow.revision + 1,
              updatedAt: nowIso,
            },
            { expectedRevision: reqRow.revision },
          );
        }

        recordStatement(ctx.tx, {
          cid: sent.value.cid,
          subjectId: q.id,
          type: QUOTE_DECLINE_STATEMENT,
          author: actor,
          payload,
          envelope: sent.value.envelope,
          at: nowIso,
        });

        ctx.emit(quoteDeclinedEvent, {
          aggregate: { type: 'service_quote', id: q.id },
          revision: savedQ.value.revision,
          payload: {
            quoteId: q.id,
            requestId: q.requestId,
            clientId: q.clientId,
            providerId: q.providerId,
            declinedBy: role,
            reason: input.reason,
          },
        });
        return ok({ id: q.id, revision: savedQ.value.revision, declinedBy: role });
      }

      // Request-level cancellation (no quoteId given).
      const reqRow = ctx.tx.repo(quoteRequestRepo).get(input.requestId!);
      if (!reqRow) return err(appError('NOT_FOUND'));
      const req = reqRow.data;
      if (req.clientId !== actor && req.providerId !== actor) return err(appError('FORBIDDEN'));
      const role: 'client' | 'provider' = req.clientId === actor ? 'client' : 'provider';
      if (role === 'client' && input.reason !== 'request_cancelled') {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'reason', code: 'ROLE_MISMATCH' }] }));
      }
      if (role === 'provider' && input.reason !== 'offering_withdrawn' && input.reason !== 'request_cancelled') {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'reason', code: 'ROLE_MISMATCH' }] }));
      }
      if (req.status !== 'open' && req.status !== 'quoted') return err(appError('CONFLICT_STATE'));
      if (input.expectedRevision !== undefined && reqRow.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: reqRow.revision } }));
      }

      const peerDid = role === 'client' ? req.providerId : req.clientId;
      const payload = { requestId: req.id, reason: input.reason };
      const sent = publisher.publish(ctx.tx, {
        type: QUOTE_DECLINE_STATEMENT,
        audience: 'participants',
        payload,
        recipients: [peerDid],
      });
      if (!sent.ok) return sent;

      // Withdraw any open issued quote on this request.
      const quotes = allRows((c) =>
        ctx.tx.repo(serviceQuoteRepo).query({ where: { request: req.id }, limit: 100, ...(c ? { cursor: c } : {}) }),
      );
      for (const qr of quotes) {
        if (qr.data.status !== 'issued') continue;
        if (qr.data.slotHoldId && role === 'provider') {
          releaseHoldInTx(ctx, {
            holdId: qr.data.slotHoldId,
            reason: input.reason === 'offering_withdrawn' ? 'offering_withdrawn' : 'request_cancelled',
          });
        }
        ctx.tx.repo(serviceQuoteRepo).put(
          qr.id,
          {
            ...qr.data,
            status: 'withdrawn',
            withdrawReason: input.reason === 'offering_withdrawn' ? 'offering_withdrawn' : 'request_cancelled',
            revision: qr.revision + 1,
            updatedAt: nowIso,
          },
          { expectedRevision: qr.revision },
        );
      }

      const savedReq = ctx.tx.repo(quoteRequestRepo).put(
        reqRow.id,
        {
          ...req,
          status: 'cancelled',
          cancelReason: input.reason === 'offering_withdrawn' ? 'offering_withdrawn' : 'client_cancelled',
          revision: reqRow.revision + 1,
          updatedAt: nowIso,
        },
        { expectedRevision: reqRow.revision },
      );
      if (!savedReq.ok) return savedReq;

      recordStatement(ctx.tx, {
        cid: sent.value.cid,
        subjectId: req.id,
        type: QUOTE_DECLINE_STATEMENT,
        author: actor,
        payload,
        envelope: sent.value.envelope,
        at: nowIso,
      });

      ctx.emit(quoteDeclinedEvent, {
        aggregate: { type: 'quote_request', id: req.id },
        revision: savedReq.value.revision,
        payload: {
          requestId: req.id,
          clientId: req.clientId,
          providerId: req.providerId,
          declinedBy: role,
          reason: input.reason,
        },
      });
      return ok({ id: req.id, revision: savedReq.value.revision, declinedBy: role });
    },
  });

  // 5. services.booking.confirm
  const confirmBooking = defineCommand({
    name: 'services.booking.confirm',
    module: QUOTES_MODULE,
    capability: 'services.booking.confirm',
    idempotent: true,
    deliveryEligible: true,
    input: bookingConfirmInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const providerId = me();
      const bRow = ctx.tx.repo(bookingRepo).get(input.bookingId);
      if (!bRow) return err(appError('NOT_FOUND'));
      const b = bRow.data;
      if (b.providerId !== providerId) return err(appError('FORBIDDEN'));
      if (b.status !== 'awaiting_confirmation') return err(appError('CONFLICT_STATE'));
      if (bRow.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: bRow.revision } }));
      }

      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      // V11: provider refuses to confirm after acceptanceReceivedAt + 24h - 5min.
      const baseIso = b.acceptanceReceivedAt ?? b.acceptanceSignedAt ?? b.createdAt;
      if (nowMs > Date.parse(baseIso) + PROVIDER_CONFIRM_CUTOFF_MS) {
        return err(appError('EXPIRED'));
      }

      const quoteRow = ctx.tx.repo(serviceQuoteRepo).get(b.quoteId);
      if (quoteRow?.data.needsReconfirmation) {
        return err(availabilityErrors.make('SERVICES_SLOT_UNAVAILABLE'));
      }

      // V09: commit (or re-hold if expired & still free, then commit) the slot in the SAME transaction.
      let committedHoldId = b.slotHoldId ?? quoteRow?.data.slotHoldId;
      if (committedHoldId || b.startUtc) {
        let holdRow = committedHoldId ? ctx.tx.repo(slotHoldRepo).get(committedHoldId) : undefined;
        if (holdRow && holdRow.data.status === 'held' && Date.parse(holdRow.data.expiresAt) > nowMs) {
          const committed = commitHoldInTx(ctx, { holdId: holdRow.id, expectedRevision: holdRow.revision });
          if (!committed.ok) return committed;
          committedHoldId = holdRow.id;
        } else if (b.startUtc && b.endUtc) {
          // Hold expired or released: attempt a re-hold on the same interval if still free.
          const cal = findCalendarForProvider(ctx.tx, providerId, quoteRow?.data.offeringId);
          if (!cal) {
            return err(availabilityErrors.make('SERVICES_SLOT_UNAVAILABLE'));
          }
          const durationMinutes = Math.round((Date.parse(b.endUtc) - Date.parse(b.startUtc)) / MINUTE_MS);
          const reheld = holdSlotInTx(
            ctx,
            {
              calendarId: cal.id,
              startUtc: b.startUtc,
              durationMinutes,
              holderId: b.clientId,
              quoteId: b.quoteId,
              ttlMs: 900_000,
              ...(holdRow ? { reholdOf: holdRow.id } : {}),
            },
            blocks,
          );
          if (!reheld.ok) return reheld;
          const committed = commitHoldInTx(ctx, { holdId: reheld.value.holdId, expectedRevision: reheld.value.revision });
          if (!committed.ok) return committed;
          committedHoldId = reheld.value.holdId;
        } else {
          return err(availabilityErrors.make('SERVICES_SLOT_UNAVAILABLE'));
        }
      }

      // Exact milestone plan derived from the client-signed quote (never altered!).
      const plan = quoteRow
        ? materializeBookedMilestones(b.id, quoteRow.data.milestonePlan, quoteRow.data.total)
        : b.milestonePlan;

      const confirmPayload = {
        bookingId: b.id,
        quoteId: b.quoteId,
        quoteCid: b.quoteCid,
        acceptanceCid: b.acceptanceCid,
        milestonePlan: plan,
        ...(b.startUtc ? { startUtc: b.startUtc } : {}),
        ...(b.endUtc ? { endUtc: b.endUtc } : {}),
        confirmedAt: nowIso,
      };
      const sent = publisher.publish(ctx.tx, {
        type: BOOKING_CONFIRMATION_STATEMENT,
        audience: 'participants',
        payload: confirmPayload,
        recipients: [b.clientId],
      });
      if (!sent.ok) return sent;

      const confirmationCid = sent.value.cid;
      const syncState: Record<string, PeerSyncRecord> = {
        ...b.syncState,
        [b.clientId]: { state: 'prepared', at: nowIso },
      };
      const saved = ctx.tx.repo(bookingRepo).put(
        bRow.id,
        {
          ...b,
          confirmationCid,
          milestonePlan: plan,
          ...(committedHoldId ? { slotHoldId: committedHoldId } : {}),
          status: 'confirmed',
          syncState,
          revision: bRow.revision + 1,
          updatedAt: nowIso,
        },
        { expectedRevision: bRow.revision },
      );
      if (!saved.ok) return saved;

      recordStatement(ctx.tx, {
        cid: confirmationCid,
        subjectId: b.id,
        type: BOOKING_CONFIRMATION_STATEMENT,
        author: providerId,
        payload: confirmPayload,
        envelope: sent.value.envelope,
        at: nowIso,
      });

      // Emit services.booking.confirmed with full N3 / F07.S03.M01 bilateral opening fields.
      ctx.emit(bookingConfirmedEvent, {
        aggregate: { type: 'service_booking', id: b.id },
        revision: saved.value.revision,
        payload: {
          bookingId: b.id,
          contextId: b.id,
          contextType: 'booking',
          quoteId: b.quoteId,
          quoteCid: b.quoteCid,
          confirmationCid,
          contextCid: confirmationCid,
          clientId: b.clientId,
          providerId: b.providerId,
          parties: [
            { did: b.clientId, role: 'client' },
            { did: b.providerId, role: 'provider' },
          ],
          ...(b.startUtc ? { startUtc: b.startUtc } : {}),
          ...(b.endUtc ? { endUtc: b.endUtc } : {}),
          total: b.total,
          milestonePlan: plan,
        },
      });

      return ok({
        bookingId: b.id,
        revision: saved.value.revision,
        confirmationCid,
        ...(committedHoldId ? { slotHoldId: committedHoldId } : {}),
        syncState,
      });
    },
  });

  // 6. services.booking.cancel
  const cancelBooking = defineCommand({
    name: 'services.booking.cancel',
    module: QUOTES_MODULE,
    capability: 'services.booking.cancel',
    idempotent: true,
    deliveryEligible: true,
    input: bookingCancelInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const actor = me();
      const bRow = ctx.tx.repo(bookingRepo).get(input.bookingId);
      if (!bRow) return err(appError('NOT_FOUND'));
      const b = bRow.data;
      if (b.clientId !== actor && b.providerId !== actor) return err(appError('FORBIDDEN'));

      // V13: in_progress and disputed bookings may only be cancelled through mutual consent.
      if (b.status !== 'awaiting_confirmation' && b.status !== 'confirmed') {
        return err(appError('CONFLICT_STATE'));
      }
      if (bRow.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: bRow.revision } }));
      }

      const role: 'client' | 'provider' = b.clientId === actor ? 'client' : 'provider';
      // V12: reason must be allowed for signer role.
      const reasonAllowed =
        role === 'client'
          ? input.reason === 'client_request' || input.reason === 'confirmation_timeout'
          : input.reason === 'provider_request' ||
            input.reason === 'slot_taken' ||
            input.reason === 'quote_expired' ||
            input.reason === 'quote_superseded' ||
            input.reason === 'confirmation_timeout';
      if (!reasonAllowed) {
        return err(quotesErrors.make('SERVICES_STATEMENT_INVALID', { params: { reason: 'reason_role_mismatch' } }));
      }
      if (input.reason === 'confirmation_timeout') {
        const baseIso = role === 'client' ? b.acceptanceSignedAt ?? b.createdAt : b.acceptanceReceivedAt ?? b.createdAt;
        if (b.status !== 'awaiting_confirmation' || ctx.clock.now() < Date.parse(baseIso) + CONFIRM_TIMEOUT_MS) {
          return err(appError('CONFLICT_STATE', { params: { reason: 'timeout_not_elapsed' } }));
        }
      }

      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const feeRes =
        b.status === 'confirmed'
          ? evaluateCancellationFee({
              total: b.total,
              policy: b.cancellationPolicy,
              startUtc: b.startUtc,
              effectiveAtMs: nowMs,
              reason: input.reason,
            })
          : ok(undefined);
      if (!feeRes.ok) return feeRes;
      const lateFeeClaim = feeRes.value;

      const peerDid = role === 'client' ? b.providerId : b.clientId;
      const cancelPayload = {
        bookingId: b.id,
        quoteId: b.quoteId,
        reason: input.reason,
        claimedAt: nowIso,
        ...(lateFeeClaim ? { lateFeeClaim } : {}),
      };
      const sent = publisher.publish(ctx.tx, {
        type: BOOKING_CANCELLATION_STATEMENT,
        audience: 'participants',
        payload: cancelPayload,
        recipients: [peerDid],
      });
      if (!sent.ok) return sent;

      if (b.slotHoldId && role === 'provider') {
        releaseHoldInTx(ctx, { holdId: b.slotHoldId, reason: 'booking_cancelled', allowCommitted: true });
      }

      const saved = ctx.tx.repo(bookingRepo).put(
        bRow.id,
        {
          ...b,
          status: 'cancelled',
          cancelledBy: role,
          cancelReason: input.reason,
          cancellationCid: sent.value.cid,
          cancelledAt: nowIso,
          ...(lateFeeClaim ? { lateFeeClaim } : {}),
          syncState: { ...b.syncState, [peerDid]: { state: 'prepared', at: nowIso } },
          revision: bRow.revision + 1,
          updatedAt: nowIso,
        },
        { expectedRevision: bRow.revision },
      );
      if (!saved.ok) return saved;

      recordStatement(ctx.tx, {
        cid: sent.value.cid,
        subjectId: b.id,
        type: BOOKING_CANCELLATION_STATEMENT,
        author: actor,
        payload: cancelPayload,
        envelope: sent.value.envelope,
        at: nowIso,
      });

      ctx.emit(bookingCancelledEvent, {
        aggregate: { type: 'service_booking', id: b.id },
        revision: saved.value.revision,
        payload: {
          bookingId: b.id,
          quoteId: b.quoteId,
          ...(b.slotHoldId ? { slotHoldId: b.slotHoldId } : {}),
          clientId: b.clientId,
          providerId: b.providerId,
          cancelledBy: role,
          reason: input.reason,
          ...(lateFeeClaim ? { lateFeeClaim } : {}),
          effectiveAt: nowIso,
          cancellationCid: sent.value.cid,
        },
      });

      return ok({
        bookingId: b.id,
        revision: saved.value.revision,
        ...(lateFeeClaim ? { lateFeeClaim } : {}),
        effectiveAt: nowIso,
        feeComputedAtDelivery: true,
      });
    },
  });

  // 7. services.booking.propose_cancellation
  const proposeCancellation = defineCommand({
    name: 'services.booking.propose_cancellation',
    module: QUOTES_MODULE,
    capability: 'services.booking.cancel',
    idempotent: true,
    deliveryEligible: true,
    input: bookingProposeCancellationInput,
    async handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const actor = me();
      const bRow = ctx.tx.repo(bookingRepo).get(input.bookingId);
      if (!bRow) return err(appError('NOT_FOUND'));
      const b = bRow.data;
      if (b.clientId !== actor && b.providerId !== actor) return err(appError('FORBIDDEN'));
      if (bRow.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: bRow.revision } }));
      }
      const role: 'client' | 'provider' = b.clientId === actor ? 'client' : 'provider';
      const nowIso = ctx.clock.iso();
      const nowMs = ctx.clock.now();

      if (input.decision === 'propose') {
        if (b.status !== 'in_progress' && b.status !== 'disputed') {
          return err(appError('CONFLICT_STATE'));
        }
        const revHash = bookingRevisionHash(b);
        const signed = await consentPort.sign(ctx, {
          subjectType: CONSENT_SUBJECT_TYPE,
          subjectRef: b.id,
          subjectRevisionHash: revHash,
          statementKey: CONSENT_KEY_CANCEL,
          kind: 'consent',
          signerDid: actor,
        });
        if (!signed.ok) return signed;

        const proposal = {
          proposedBy: role,
          proposedAt: nowIso,
          expiresAt: new Date(nowMs + CANCEL_PROPOSAL_LAPSE_DAYS * DAY_MS).toISOString(),
          revisionHash: revHash,
          ...(role === 'client' ? { clientConsentId: signed.value.consentId } : { providerConsentId: signed.value.consentId }),
        };
        const nextStatus = b.status === 'disputed' ? 'disputed' : 'cancellation_proposed';
        const saved = ctx.tx.repo(bookingRepo).put(
          bRow.id,
          { ...b, status: nextStatus, cancelProposal: proposal, revision: bRow.revision + 1, updatedAt: nowIso },
          { expectedRevision: bRow.revision },
        );
        if (!saved.ok) return saved;
        return ok({ bookingId: b.id, revision: saved.value.revision, status: nextStatus, consentId: signed.value.consentId });
      }

      if (input.decision === 'decline') {
        if (b.status !== 'cancellation_proposed' && !(b.status === 'disputed' && b.cancelProposal)) {
          return err(appError('CONFLICT_STATE'));
        }
        const revHash = b.cancelProposal?.revisionHash ?? bookingRevisionHash(b);
        const signed = await consentPort.sign(ctx, {
          subjectType: CONSENT_SUBJECT_TYPE,
          subjectRef: b.id,
          subjectRevisionHash: revHash,
          statementKey: CONSENT_KEY_CANCEL,
          kind: 'decline',
          signerDid: actor,
        });
        if (!signed.ok) return signed;
        const nextStatus = b.status === 'disputed' ? 'disputed' : 'in_progress';
        const next: Booking = { ...b, status: nextStatus, revision: bRow.revision + 1, updatedAt: nowIso };
        delete (next as { cancelProposal?: unknown }).cancelProposal;
        const saved = ctx.tx.repo(bookingRepo).put(bRow.id, next, { expectedRevision: bRow.revision });
        if (!saved.ok) return saved;
        return ok({ bookingId: b.id, revision: saved.value.revision, status: nextStatus, consentId: signed.value.consentId });
      }

      // decision === 'agree'
      if (
        (b.status !== 'cancellation_proposed' && b.status !== 'disputed') ||
        !b.cancelProposal ||
        Date.parse(b.cancelProposal.expiresAt) <= nowMs
      ) {
        return err(appError('CONFLICT_STATE'));
      }
      if (b.cancelProposal.proposedBy === role) {
        return err(appError('CONFLICT_STATE', { params: { reason: 'awaiting_counterparty' } }));
      }

      const revHash = b.cancelProposal.revisionHash;
      const signed = await consentPort.sign(ctx, {
        subjectType: CONSENT_SUBJECT_TYPE,
        subjectRef: b.id,
        subjectRevisionHash: revHash,
        statementKey: CONSENT_KEY_CANCEL,
        kind: 'consent',
        signerDid: actor,
      });
      if (!signed.ok) return signed;

      const clientConsentId = role === 'client' ? signed.value.consentId : b.cancelProposal.clientConsentId;
      const providerConsentId = role === 'provider' ? signed.value.consentId : b.cancelProposal.providerConsentId;

      const verifyClient = await consentPort.verify(ctx, {
        subjectType: CONSENT_SUBJECT_TYPE,
        subjectRef: b.id,
        subjectRevisionHash: revHash,
        signerDid: b.clientId,
        statementKey: CONSENT_KEY_CANCEL,
        ...(clientConsentId ? { consentId: clientConsentId } : {}),
      });
      const verifyProvider = await consentPort.verify(ctx, {
        subjectType: CONSENT_SUBJECT_TYPE,
        subjectRef: b.id,
        subjectRevisionHash: revHash,
        signerDid: b.providerId,
        statementKey: CONSENT_KEY_CANCEL,
        ...(providerConsentId ? { consentId: providerConsentId } : {}),
      });
      if (!verifyClient.ok) return verifyClient;
      if (!verifyProvider.ok) return verifyProvider;

      if (verifyClient.value.result === 'conflicted' || verifyProvider.value.result === 'conflicted') {
        const conflicted = ctx.tx.repo(bookingRepo).put(
          bRow.id,
          {
            ...b,
            status: 'conflicted',
            conflict: { kind: 'consent_conflicted', statementCids: [signed.value.consentId] },
            revision: bRow.revision + 1,
            updatedAt: nowIso,
          },
          { expectedRevision: bRow.revision },
        );
        if (!conflicted.ok) return conflicted;
        return ok({
          bookingId: b.id,
          revision: conflicted.value.revision,
          status: 'conflicted' as const,
          consentId: signed.value.consentId,
        });
      }
      if (verifyClient.value.result !== 'valid' || verifyProvider.value.result !== 'valid') {
        return err(appError('CONFLICT_STATE'));
      }

      if (b.slotHoldId && b.providerId === actor) {
        releaseHoldInTx(ctx, { holdId: b.slotHoldId, reason: 'booking_cancelled', allowCommitted: true });
      }
      const next: Booking = {
        ...b,
        status: 'cancelled',
        cancelledBy: 'both',
        cancelReason: 'mutual',
        ...(signed.value.consentId.startsWith('sha256-') ? { cancellationCid: signed.value.consentId } : {}),
        cancelledAt: nowIso,
        revision: bRow.revision + 1,
        updatedAt: nowIso,
      };
      delete (next as { cancelProposal?: unknown }).cancelProposal;
      const saved = ctx.tx.repo(bookingRepo).put(bRow.id, next, { expectedRevision: bRow.revision });
      if (!saved.ok) return saved;

      ctx.emit(bookingCancelledEvent, {
        aggregate: { type: 'service_booking', id: b.id },
        revision: saved.value.revision,
        payload: {
          bookingId: b.id,
          quoteId: b.quoteId,
          ...(b.slotHoldId ? { slotHoldId: b.slotHoldId } : {}),
          clientId: b.clientId,
          providerId: b.providerId,
          cancelledBy: 'both',
          reason: 'mutual',
          effectiveAt: nowIso,
          ...(next.cancellationCid ? { cancellationCid: next.cancellationCid } : {}),
        },
      });

      return ok({
        bookingId: b.id,
        revision: saved.value.revision,
        status: 'cancelled' as const,
        consentId: signed.value.consentId,
      });
    },
  });

  // 8. services.booking.resolve_conflict
  const resolveConflict = defineCommand({
    name: 'services.booking.resolve_conflict',
    module: QUOTES_MODULE,
    capability: 'services.booking.cancel',
    idempotent: true,
    deliveryEligible: true,
    input: bookingResolveConflictInput,
    async handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const actor = me();
      const bRow = ctx.tx.repo(bookingRepo).get(input.bookingId);
      if (!bRow) return err(appError('NOT_FOUND'));
      const b = bRow.data;
      if (b.clientId !== actor && b.providerId !== actor) return err(appError('FORBIDDEN'));
      if (b.status !== 'conflicted') return err(appError('CONFLICT_STATE'));
      if (bRow.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: bRow.revision } }));
      }
      const role: 'client' | 'provider' = b.clientId === actor ? 'client' : 'provider';
      const otherRole: 'client' | 'provider' = role === 'client' ? 'provider' : 'client';
      const nowIso = ctx.clock.iso();

      // Resume is forbidden when the conflict is a crossing confirmation_after_timeout cancellation.
      if (input.action === 'resume' && b.conflict?.kind === 'confirmation_after_timeout') {
        return err(appError('CONFLICT_STATE', { params: { reason: 'timeout_conflict_cannot_resume' } }));
      }

      // Provider accepting a crossing timeout cancellation signs booking_cancellation(confirmation_timeout) directly.
      if (input.action === 'cancel' && b.conflict?.kind === 'confirmation_after_timeout' && role === 'provider') {
        const cancelPayload = {
          bookingId: b.id,
          quoteId: b.quoteId,
          reason: 'confirmation_timeout' as const,
          claimedAt: nowIso,
        };
        const sent = publisher.publish(ctx.tx, {
          type: BOOKING_CANCELLATION_STATEMENT,
          audience: 'participants',
          payload: cancelPayload,
          recipients: [b.clientId],
        });
        if (!sent.ok) return sent;
        if (b.slotHoldId) {
          releaseHoldInTx(ctx, { holdId: b.slotHoldId, reason: 'booking_cancelled', allowCommitted: true });
        }
        const saved = ctx.tx.repo(bookingRepo).put(
          bRow.id,
          {
            ...b,
            status: 'cancelled',
            cancelledBy: 'both',
            cancelReason: 'confirmation_timeout',
            cancellationCid: sent.value.cid,
            cancelledAt: nowIso,
            revision: bRow.revision + 1,
            updatedAt: nowIso,
          },
          { expectedRevision: bRow.revision },
        );
        if (!saved.ok) return saved;
        recordStatement(ctx.tx, {
          cid: sent.value.cid,
          subjectId: b.id,
          type: BOOKING_CANCELLATION_STATEMENT,
          author: actor,
          payload: cancelPayload,
          envelope: sent.value.envelope,
          at: nowIso,
        });
        ctx.emit(bookingCancelledEvent, {
          aggregate: { type: 'service_booking', id: b.id },
          revision: saved.value.revision,
          payload: {
            bookingId: b.id,
            quoteId: b.quoteId,
            ...(b.slotHoldId ? { slotHoldId: b.slotHoldId } : {}),
            clientId: b.clientId,
            providerId: b.providerId,
            cancelledBy: 'both',
            reason: 'confirmation_timeout',
            effectiveAt: nowIso,
            cancellationCid: sent.value.cid,
          },
        });
        return ok({ bookingId: b.id, revision: saved.value.revision, status: 'cancelled' as const });
      }

      // Bilateral consent resolution (cancel or resume).
      const statementKey = input.action === 'cancel' ? CONSENT_KEY_CANCEL : CONSENT_KEY_RESUME;
      const existingRes = b.conflictResolution && b.conflictResolution.action === input.action ? b.conflictResolution : undefined;
      const revHash = existingRes?.revisionHash ?? bookingRevisionHash(b);
      const signed = await consentPort.sign(ctx, {
        subjectType: CONSENT_SUBJECT_TYPE,
        subjectRef: b.id,
        subjectRevisionHash: revHash,
        statementKey,
        kind: 'consent',
        signerDid: actor,
      });
      if (!signed.ok) return signed;

      const clientConsentId = role === 'client' ? signed.value.consentId : existingRes?.clientConsentId;
      const providerConsentId = role === 'provider' ? signed.value.consentId : existingRes?.providerConsentId;

      if (!clientConsentId || !providerConsentId) {
        const saved = ctx.tx.repo(bookingRepo).put(
          bRow.id,
          {
            ...b,
            conflictResolution: {
              action: input.action,
              revisionHash: revHash,
              ...(clientConsentId ? { clientConsentId } : {}),
              ...(providerConsentId ? { providerConsentId } : {}),
            },
            revision: bRow.revision + 1,
            updatedAt: nowIso,
          },
          { expectedRevision: bRow.revision },
        );
        if (!saved.ok) return saved;
        return ok({
          bookingId: b.id,
          revision: saved.value.revision,
          status: 'conflicted' as const,
          waitingFor: otherRole,
        });
      }

      // Both parties signed — verify consents and complete transition.
      const vClient = await consentPort.verify(ctx, {
        subjectType: CONSENT_SUBJECT_TYPE,
        subjectRef: b.id,
        subjectRevisionHash: revHash,
        signerDid: b.clientId,
        statementKey,
        consentId: clientConsentId,
      });
      const vProvider = await consentPort.verify(ctx, {
        subjectType: CONSENT_SUBJECT_TYPE,
        subjectRef: b.id,
        subjectRevisionHash: revHash,
        signerDid: b.providerId,
        statementKey,
        consentId: providerConsentId,
      });
      if (!vClient.ok || !vProvider.ok || vClient.value.result !== 'valid' || vProvider.value.result !== 'valid') {
        return err(appError('CONFLICT_STATE'));
      }

      if (input.action === 'cancel') {
        if (b.slotHoldId && b.providerId === actor) {
          releaseHoldInTx(ctx, { holdId: b.slotHoldId, reason: 'booking_cancelled', allowCommitted: true });
        }
        const next: Booking = {
          ...b,
          status: 'cancelled',
          cancelledBy: 'both',
          cancelReason: 'mutual',
          ...(signed.value.consentId.startsWith('sha256-') ? { cancellationCid: signed.value.consentId } : {}),
          cancelledAt: nowIso,
          revision: bRow.revision + 1,
          updatedAt: nowIso,
        };
        delete (next as { conflictResolution?: unknown }).conflictResolution;
        const saved = ctx.tx.repo(bookingRepo).put(bRow.id, next, { expectedRevision: bRow.revision });
        if (!saved.ok) return saved;
        ctx.emit(bookingCancelledEvent, {
          aggregate: { type: 'service_booking', id: b.id },
          revision: saved.value.revision,
          payload: {
            bookingId: b.id,
            quoteId: b.quoteId,
            ...(b.slotHoldId ? { slotHoldId: b.slotHoldId } : {}),
            clientId: b.clientId,
            providerId: b.providerId,
            cancelledBy: 'both',
            reason: 'mutual',
            effectiveAt: nowIso,
            ...(next.cancellationCid ? { cancellationCid: next.cancellationCid } : {}),
          },
        });
        return ok({ bookingId: b.id, revision: saved.value.revision, status: 'cancelled' as const });
      }

      // action === 'resume'
      const resumedStatus = b.milestoneSubmitted ? 'in_progress' : 'confirmed';
      const next: Booking = { ...b, status: resumedStatus, revision: bRow.revision + 1, updatedAt: nowIso };
      delete (next as { conflict?: unknown }).conflict;
      delete (next as { conflictResolution?: unknown }).conflictResolution;
      const saved = ctx.tx.repo(bookingRepo).put(bRow.id, next, { expectedRevision: bRow.revision });
      if (!saved.ok) return saved;
      return ok({ bookingId: b.id, revision: saved.value.revision, status: resumedStatus });
    },
  });

  // 9. services.statement.receive
  const receiveStatement = defineCommand({
    name: 'services.statement.receive',
    module: QUOTES_MODULE,
    capability: 'services.statement.receive',
    idempotent: true,
    input: statementReceiveInput,
    async handler(
      ctx,
      input,
    ): Promise<
      Result<
        {
          readonly accepted: boolean;
          readonly dropped?: boolean;
          readonly quarantined?: boolean;
          readonly code?: string;
          readonly appliedIds: readonly string[];
        },
        AppError
      >
    > {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const local = me();
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();

      // 1. Block check FIRST if author is readable, before returning any error that could leak block status (N7).
      if (input.envelope && typeof input.envelope === 'object' && !Array.isArray(input.envelope)) {
        const rawAuthor = (input.envelope as Record<string, unknown>)['author'];
        if (typeof rawAuthor === 'string' && blocks.isBlockedEither(local, rawAuthor)) {
          return ok({ accepted: false, dropped: true, appliedIds: [] as string[] });
        }
      }

      // 2. Schema version, envelope structure, signer-is-author, and strict Ed25519 signature verification.
      const verified = await verifyInboundStatementEnvelope(input.envelope, options.verifyStatement);
      if (!verified.ok) {
        const code = verified.error.code === 'UNSUPPORTED_SCHEMA_VERSION' ? 'UNSUPPORTED_SCHEMA_VERSION' : 'SERVICES_STATEMENT_INVALID';
        return quarantineStatement(ctx, code);
      }
      const env = verified.value;
      if (blocks.isBlockedEither(local, env.author)) {
        return ok({ accepted: false, dropped: true, appliedIds: [] as string[] });
      }

      // 3. Deduplicate by cid (EVT-3).
      if (ctx.tx.repo(bookingStatementRepo).get(env.cid)) {
        return ok({ accepted: true, appliedIds: [] as string[] });
      }

      // 4. Dispatch by statement type; signer role derived strictly from env.author!
      if (env.type === QUOTE_REQUEST_STATEMENT) {
        const parsed = quoteRequestStatementPayloadSchema.safeParse(env.payload);
        if (!parsed.success) return quarantineStatement(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        const p = parsed.data;
        // Signer MUST be clientId, and providerId MUST be local principal.
        if (env.author !== p.clientId || p.providerId !== local || p.clientId === p.providerId) {
          return quarantineStatement(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        }
        const offering = resolveBookableOffering(ctx.tx, p.offeringId);
        if (!offering || offering.providerId !== local) {
          return quarantineStatement(ctx, 'SERVICES_OFFERING_NOT_BOOKABLE', env.cid, env.author);
        }
        if (Date.parse(p.expiresAt) <= nowMs) {
          return quarantineStatement(ctx, 'EXPIRED', env.cid, env.author);
        }
        // V14: receiving-vault caps (50/day overall, 10/day first-contact, 20/day per sender).
        const firstContact = !hasPriorInteraction(ctx.tx, p.clientId, local);
        const rateOverall = checkAndRecordRateWindow(ctx.tx, ctx.tx.repo(bookingInboxRateRepo), 'req:all', nowMs, DAY_MS, MAX_INBOUND_REQUESTS_PER_DAY);
        if (!rateOverall.ok) return quarantineStatement(ctx, 'RATE_LIMITED', env.cid, env.author);
        const rateSender = checkAndRecordRateWindow(ctx.tx, ctx.tx.repo(bookingInboxRateRepo), `req:sender:${p.clientId}`, nowMs, DAY_MS, MAX_INBOUND_REQUESTS_PER_SENDER_DAY);
        if (!rateSender.ok) return quarantineStatement(ctx, 'RATE_LIMITED', env.cid, env.author);
        if (firstContact) {
          const rateFc = checkAndRecordRateWindow(ctx.tx, ctx.tx.repo(bookingInboxRateRepo), 'req:first_contact', nowMs, DAY_MS, MAX_FIRST_CONTACT_REQUESTS_PER_DAY);
          if (!rateFc.ok) return quarantineStatement(ctx, 'RATE_LIMITED', env.cid, env.author);
        }
        // V07: client open request limits enforced again on ingest in provider vault.
        const limitsOk = checkClientOpenRequestLimits(ctx.tx, p.clientId, local, p.offeringId, nowMs);
        if (!limitsOk.ok) return quarantineStatement(ctx, 'SERVICES_REQUEST_LIMIT', env.cid, env.author);

        if (ctx.tx.repo(quoteRequestRepo).get(p.requestId)) {
          return quarantineStatement(ctx, 'CONFLICT_STATE', env.cid, env.author);
        }
        const reqRecord: QuoteRequest = {
          id: p.requestId,
          offeringId: p.offeringId,
          clientId: p.clientId,
          providerId: p.providerId,
          description: p.description,
          ...(p.preferredFromUtc ? { preferredFromUtc: p.preferredFromUtc } : {}),
          ...(p.preferredToUtc ? { preferredToUtc: p.preferredToUtc } : {}),
          ...(p.budget ? { budget: p.budget } : {}),
          attachmentIds: p.attachmentIds,
          status: 'open',
          firstContact,
          cid: env.cid,
          syncState: { [p.clientId]: { state: 'peer_accepted', at: nowIso } },
          revision: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
          expiresAt: p.expiresAt,
        };
        const saved = ctx.tx.repo(quoteRequestRepo).put(p.requestId, reqRecord, { expectedRevision: 0 });
        if (!saved.ok) return saved;
        recordStatement(ctx.tx, { cid: env.cid, subjectId: p.requestId, type: env.type, author: env.author, payload: p, envelope: env.envelope, at: nowIso });
        ctx.emit(quoteRequestedEvent, {
          aggregate: { type: 'quote_request', id: p.requestId },
          revision: saved.value.revision,
          payload: { requestId: p.requestId, offeringId: p.offeringId, clientId: p.clientId, providerId: p.providerId, cid: env.cid, firstContact },
        });
        return ok({ accepted: true, appliedIds: [p.requestId] });
      }

      if (env.type === QUOTE_STATEMENT) {
        const parsed = quoteStatementPayloadSchema.safeParse(env.payload);
        if (!parsed.success) return quarantineStatement(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        const p = parsed.data;
        const reqRow = ctx.tx.repo(quoteRequestRepo).get(p.requestId);
        if (!reqRow) return quarantineStatement(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        // Signer MUST be providerId of the request.
        if (env.author !== reqRow.data.providerId || p.providerId !== reqRow.data.providerId || p.clientId !== reqRow.data.clientId) {
          return quarantineStatement(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        }
        if (reqRow.data.status !== 'open' && reqRow.data.status !== 'quoted') {
          return quarantineStatement(ctx, 'CONFLICT_STATE', env.cid, env.author);
        }
        if (!validateMilestonePlan(p.milestonePlan, p.total)) {
          return quarantineStatement(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        }

        // Supersede previous issued quote if any.
        const existing = allRows((c) => ctx.tx.repo(serviceQuoteRepo).query({ where: { request: p.requestId }, limit: 100, ...(c ? { cursor: c } : {}) }));
        for (const old of existing) {
          if (old.data.status !== 'issued') continue;
          ctx.tx.repo(serviceQuoteRepo).put(
            old.id,
            { ...old.data, status: 'superseded', revision: old.revision + 1, updatedAt: nowIso },
            { expectedRevision: old.revision },
          );
        }

        const quote: ServiceQuote = {
          id: p.quoteId,
          requestId: p.requestId,
          offeringId: p.offeringId,
          providerId: p.providerId,
          clientId: p.clientId,
          total: p.total,
          pricingBasis: p.pricingBasis,
          ...(p.estimatedMinutes !== undefined ? { estimatedMinutes: p.estimatedMinutes } : {}),
          milestonePlan: p.milestonePlan,
          ...(p.proposedStartUtc ? { proposedStartUtc: p.proposedStartUtc } : {}),
          ...(p.durationMinutes !== undefined ? { durationMinutes: p.durationMinutes } : {}),
          providerTimeZone: p.providerTimeZone,
          validUntil: p.validUntil,
          cancellationPolicy: p.cancellationPolicy,
          needsReconfirmation: false,
          ...(p.supersedes ? { supersedes: p.supersedes } : {}),
          status: 'issued',
          cid: env.cid,
          syncState: { [p.providerId]: { state: 'peer_accepted', at: nowIso } },
          revision: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        const savedQ = ctx.tx.repo(serviceQuoteRepo).put(p.quoteId, quote, { expectedRevision: 0 });
        if (!savedQ.ok) return savedQ;
        ctx.tx.repo(quoteRequestRepo).put(
          reqRow.id,
          { ...reqRow.data, status: 'quoted', revision: reqRow.revision + 1, updatedAt: nowIso },
          { expectedRevision: reqRow.revision },
        );
        recordStatement(ctx.tx, { cid: env.cid, subjectId: p.quoteId, type: env.type, author: env.author, payload: p, envelope: env.envelope, at: nowIso });
        ctx.emit(quoteIssuedEvent, {
          aggregate: { type: 'service_quote', id: p.quoteId },
          revision: savedQ.value.revision,
          payload: {
            quoteId: p.quoteId,
            requestId: p.requestId,
            clientId: p.clientId,
            providerId: p.providerId,
            total: p.total,
            validUntil: p.validUntil,
            cid: env.cid,
            ...(p.supersedes ? { supersedes: p.supersedes } : {}),
          },
        });
        return ok({ accepted: true, appliedIds: [p.quoteId] });
      }

      if (env.type === QUOTE_ACCEPTANCE_STATEMENT) {
        const parsed = quoteAcceptanceStatementPayloadSchema.safeParse(env.payload);
        if (!parsed.success) return quarantineStatement(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        const p = parsed.data;
        const qRow = ctx.tx.repo(serviceQuoteRepo).get(p.quoteId);
        if (!qRow) return quarantineStatement(ctx, 'SERVICES_QUOTE_NOT_ACCEPTABLE', env.cid, env.author);
        const q = qRow.data;
        // Signer MUST be clientId of the quote, and quoteCid MUST match exact quote.cid.
        if (env.author !== q.clientId || p.quoteCid !== q.cid) {
          return quarantineStatement(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        }
        // Check consent verification.
        const subjectRevisionHash = revisionDigestHex({ quoteCid: q.cid });
        const vConsent = await consentPort.verify(ctx, {
          subjectType: CONSENT_SUBJECT_TYPE,
          subjectRef: q.id,
          subjectRevisionHash,
          signerDid: q.clientId,
          statementKey: CONSENT_KEY_ACCEPT,
          consentId: p.consentId,
        });
        if (!vConsent.ok || vConsent.value.result !== 'valid') {
          return quarantineStatement(ctx, 'SERVICES_QUOTE_NOT_ACCEPTABLE', env.cid, env.author);
        }
        if (q.status === 'superseded') {
          return quarantineStatement(ctx, 'SERVICES_QUOTE_NOT_ACCEPTABLE', env.cid, env.author);
        }
        if (q.status !== 'issued') {
          return quarantineStatement(ctx, 'CONFLICT_STATE', env.cid, env.author);
        }
        if (Date.parse(q.validUntil) + CLOCK_SKEW_TOLERANCE_MS < nowMs) {
          return quarantineStatement(ctx, 'EXPIRED', env.cid, env.author);
        }

        // Extend or re-hold the provider's slot hold on acceptance receipt (F03.S01.M02).
        let activeHoldId = q.slotHoldId;
        if (activeHoldId && q.providerId === local) {
          const holdRow = ctx.tx.repo(slotHoldRepo).get(activeHoldId);
          if (holdRow && holdRow.data.status === 'held' && Date.parse(holdRow.data.expiresAt) > nowMs) {
            const ext = extendHoldInTx(ctx, { holdId: holdRow.id, expectedRevision: holdRow.revision, acceptanceReceivedAt: nowIso });
            if (!ext.ok) return ext;
          } else if (q.proposedStartUtc && q.durationMinutes) {
            const cal = findCalendarForProvider(ctx.tx, local, q.offeringId);
            if (cal) {
              const reheld = holdSlotInTx(
                ctx,
                {
                  calendarId: cal.id,
                  startUtc: q.proposedStartUtc,
                  durationMinutes: q.durationMinutes,
                  holderId: q.clientId,
                  quoteId: q.id,
                  ttlMs: CONFIRM_TIMEOUT_MS,
                  ...(holdRow ? { reholdOf: holdRow.id } : {}),
                },
                blocks,
              );
              if (!reheld.ok) {
                return quarantineStatement(ctx, 'SERVICES_SLOT_UNAVAILABLE', env.cid, env.author);
              }
              activeHoldId = reheld.value.holdId;
            }
          }
        }

        const bookingId = deriveBookingId(env.cid);
        const bookedPlan = materializeBookedMilestones(bookingId, q.milestonePlan, q.total);
        const endUtc =
          q.proposedStartUtc && q.durationMinutes
            ? new Date(Date.parse(q.proposedStartUtc) + q.durationMinutes * MINUTE_MS).toISOString()
            : undefined;
        const booking: Booking = {
          id: bookingId,
          quoteId: q.id,
          quoteCid: q.cid,
          acceptanceCid: env.cid,
          consentId: p.consentId,
          clientId: q.clientId,
          providerId: q.providerId,
          ...(q.proposedStartUtc ? { startUtc: q.proposedStartUtc } : {}),
          ...(endUtc ? { endUtc } : {}),
          total: q.total,
          milestonePlan: bookedPlan,
          dealIds: [],
          cancellationPolicy: q.cancellationPolicy,
          ...(activeHoldId ? { slotHoldId: activeHoldId } : {}),
          acceptanceSignedAt: p.signedAt,
          acceptanceReceivedAt: nowIso,
          status: 'awaiting_confirmation',
          milestoneSubmitted: false,
          syncState: { [q.clientId]: { state: 'peer_accepted', at: nowIso } },
          revision: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        const savedB = ctx.tx.repo(bookingRepo).put(bookingId, booking, { expectedRevision: 0 });
        if (!savedB.ok) return savedB;
        const savedQ = ctx.tx.repo(serviceQuoteRepo).put(
          qRow.id,
          { ...q, status: 'accepted', ...(activeHoldId ? { slotHoldId: activeHoldId } : {}), revision: qRow.revision + 1, updatedAt: nowIso },
          { expectedRevision: qRow.revision },
        );
        if (!savedQ.ok) return savedQ;
        const reqRow = ctx.tx.repo(quoteRequestRepo).get(q.requestId);
        if (reqRow && reqRow.data.status === 'quoted') {
          ctx.tx.repo(quoteRequestRepo).put(
            reqRow.id,
            { ...reqRow.data, status: 'accepted', revision: reqRow.revision + 1, updatedAt: nowIso },
            { expectedRevision: reqRow.revision },
          );
        }
        recordStatement(ctx.tx, { cid: env.cid, subjectId: bookingId, type: env.type, author: env.author, payload: p, envelope: env.envelope, at: nowIso });
        ctx.emit(quoteAcceptedEvent, {
          aggregate: { type: 'service_quote', id: q.id },
          revision: savedQ.value.revision,
          payload: { quoteId: q.id, requestId: q.requestId, bookingId, clientId: q.clientId, providerId: q.providerId, acceptanceCid: env.cid },
        });
        return ok({ accepted: true, appliedIds: [bookingId] });
      }

      if (env.type === QUOTE_DECLINE_STATEMENT) {
        const parsed = quoteDeclineStatementPayloadSchema.safeParse(env.payload);
        if (!parsed.success) return quarantineStatement(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        const p = parsed.data;
        if (!p.quoteId && !p.requestId) return quarantineStatement(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);

        if (p.quoteId) {
          const qRow = ctx.tx.repo(serviceQuoteRepo).get(p.quoteId);
          if (!qRow) return quarantineStatement(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
          const q = qRow.data;
          // Derive signer role strictly from env.author!
          const signerRole = env.author === q.clientId ? 'client' : env.author === q.providerId ? 'provider' : null;
          if (!signerRole) return quarantineStatement(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
          const validReason =
            signerRole === 'client'
              ? p.reason === 'client_declined' || p.reason === 'request_cancelled'
              : p.reason === 'provider_request' || p.reason === 'request_cancelled' || p.reason === 'offering_withdrawn';
          if (!validReason) return quarantineStatement(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
          if (q.status !== 'issued') return quarantineStatement(ctx, 'CONFLICT_STATE', env.cid, env.author);

          if (q.slotHoldId && q.providerId === local) {
            releaseHoldInTx(ctx, { holdId: q.slotHoldId, reason: signerRole === 'client' ? 'quote_declined' : 'quote_withdrawn' });
          }
          const savedQ = ctx.tx.repo(serviceQuoteRepo).put(
            qRow.id,
            { ...q, status: signerRole === 'client' ? 'declined' : 'withdrawn', revision: qRow.revision + 1, updatedAt: nowIso },
            { expectedRevision: qRow.revision },
          );
          if (!savedQ.ok) return savedQ;
          const reqRow = ctx.tx.repo(quoteRequestRepo).get(q.requestId);
          if (reqRow && (reqRow.data.status === 'quoted' || reqRow.data.status === 'open')) {
            const cancelReq = p.reason === 'request_cancelled' || p.reason === 'offering_withdrawn';
            ctx.tx.repo(quoteRequestRepo).put(
              reqRow.id,
              {
                ...reqRow.data,
                status: cancelReq ? 'cancelled' : 'open',
                ...(cancelReq ? { cancelReason: p.reason === 'offering_withdrawn' ? 'offering_withdrawn' : 'client_cancelled' } : {}),
                revision: reqRow.revision + 1,
                updatedAt: nowIso,
              },
              { expectedRevision: reqRow.revision },
            );
          }
          recordStatement(ctx.tx, { cid: env.cid, subjectId: q.id, type: env.type, author: env.author, payload: p, envelope: env.envelope, at: nowIso });
          ctx.emit(quoteDeclinedEvent, {
            aggregate: { type: 'service_quote', id: q.id },
            revision: savedQ.value.revision,
            payload: { quoteId: q.id, requestId: q.requestId, clientId: q.clientId, providerId: q.providerId, declinedBy: signerRole, reason: p.reason },
          });
          return ok({ accepted: true, appliedIds: [q.id] });
        }

        const reqRow = ctx.tx.repo(quoteRequestRepo).get(p.requestId!);
        if (!reqRow) return quarantineStatement(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        const req = reqRow.data;
        const signerRole = env.author === req.clientId ? 'client' : env.author === req.providerId ? 'provider' : null;
        if (!signerRole) return quarantineStatement(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        if (signerRole === 'client' && p.reason !== 'request_cancelled') {
          return quarantineStatement(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        }
        if (req.status !== 'open' && req.status !== 'quoted') {
          return quarantineStatement(ctx, 'CONFLICT_STATE', env.cid, env.author);
        }
        const savedReq = ctx.tx.repo(quoteRequestRepo).put(
          reqRow.id,
          {
            ...req,
            status: 'cancelled',
            cancelReason: p.reason === 'offering_withdrawn' ? 'offering_withdrawn' : 'client_cancelled',
            revision: reqRow.revision + 1,
            updatedAt: nowIso,
          },
          { expectedRevision: reqRow.revision },
        );
        if (!savedReq.ok) return savedReq;
        recordStatement(ctx.tx, { cid: env.cid, subjectId: req.id, type: env.type, author: env.author, payload: p, envelope: env.envelope, at: nowIso });
        ctx.emit(quoteDeclinedEvent, {
          aggregate: { type: 'quote_request', id: req.id },
          revision: savedReq.value.revision,
          payload: { requestId: req.id, clientId: req.clientId, providerId: req.providerId, declinedBy: signerRole, reason: p.reason },
        });
        return ok({ accepted: true, appliedIds: [req.id] });
      }

      if (env.type === BOOKING_CONFIRMATION_STATEMENT) {
        const parsed = bookingConfirmationStatementPayloadSchema.safeParse(env.payload);
        if (!parsed.success) return quarantineStatement(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        const p = parsed.data;
        const bRow = ctx.tx.repo(bookingRepo).get(p.bookingId);
        if (!bRow) return quarantineStatement(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        const b = bRow.data;
        // Signer MUST be providerId, and quoteCid + acceptanceCid + exact milestonePlan MUST match (V01, V10).
        if (env.author !== b.providerId || p.quoteCid !== b.quoteCid || p.acceptanceCid !== b.acceptanceCid) {
          return quarantineStatement(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        }
        if (!milestonePlansEqual(p.milestonePlan, b.milestonePlan)) {
          return quarantineStatement(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        }

        // Forked confirmation detection: already confirmed with a DIFFERENT confirmationCid -> conflicted!
        if (b.status === 'confirmed' && b.confirmationCid && b.confirmationCid !== env.cid) {
          recordStatement(ctx.tx, { cid: env.cid, subjectId: b.id, type: env.type, author: env.author, payload: p, envelope: env.envelope, at: nowIso });
          const saved = ctx.tx.repo(bookingRepo).put(
            bRow.id,
            {
              ...b,
              status: 'conflicted',
              conflict: { kind: 'forked_confirmation', statementCids: [b.confirmationCid, env.cid] },
              revision: bRow.revision + 1,
              updatedAt: nowIso,
            },
            { expectedRevision: bRow.revision },
          );
          return saved.ok ? ok({ accepted: true, appliedIds: [b.id] }) : saved;
        }

        // Crossing confirmation arriving at a client vault that already cancelled due to confirmation_timeout:
        // Store as evidence and record conflict on the cancelled booking; NEVER quarantine!
        if (b.status === 'cancelled' && b.cancelReason === 'confirmation_timeout') {
          recordStatement(ctx.tx, { cid: env.cid, subjectId: b.id, type: env.type, author: env.author, payload: p, envelope: env.envelope, at: nowIso });
          const cids = [...(b.cancellationCid ? [b.cancellationCid] : []), env.cid];
          const saved = ctx.tx.repo(bookingRepo).put(
            bRow.id,
            {
              ...b,
              confirmationCid: env.cid,
              conflict: { kind: 'confirmation_after_timeout', statementCids: cids },
              revision: bRow.revision + 1,
              updatedAt: nowIso,
            },
            { expectedRevision: bRow.revision },
          );
          return saved.ok ? ok({ accepted: true, appliedIds: [b.id] }) : saved;
        }

        if (b.status !== 'awaiting_confirmation') {
          return quarantineStatement(ctx, 'CONFLICT_STATE', env.cid, env.author);
        }

        const saved = ctx.tx.repo(bookingRepo).put(
          bRow.id,
          {
            ...b,
            confirmationCid: env.cid,
            status: 'confirmed',
            syncState: { ...b.syncState, [b.providerId]: { state: 'peer_accepted', at: nowIso } },
            revision: bRow.revision + 1,
            updatedAt: nowIso,
          },
          { expectedRevision: bRow.revision },
        );
        if (!saved.ok) return saved;
        recordStatement(ctx.tx, { cid: env.cid, subjectId: b.id, type: env.type, author: env.author, payload: p, envelope: env.envelope, at: nowIso });

        ctx.emit(bookingConfirmedEvent, {
          aggregate: { type: 'service_booking', id: b.id },
          revision: saved.value.revision,
          payload: {
            bookingId: b.id,
            contextId: b.id,
            contextType: 'booking',
            quoteId: b.quoteId,
            quoteCid: b.quoteCid,
            confirmationCid: env.cid,
            contextCid: env.cid,
            clientId: b.clientId,
            providerId: b.providerId,
            parties: [
              { did: b.clientId, role: 'client' },
              { did: b.providerId, role: 'provider' },
            ],
            ...(b.startUtc ? { startUtc: b.startUtc } : {}),
            ...(b.endUtc ? { endUtc: b.endUtc } : {}),
            total: b.total,
            milestonePlan: b.milestonePlan,
          },
        });
        return ok({ accepted: true, appliedIds: [b.id] });
      }

      if (env.type === BOOKING_CANCELLATION_STATEMENT) {
        const parsed = bookingCancellationStatementPayloadSchema.safeParse(env.payload);
        if (!parsed.success) return quarantineStatement(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        const p = parsed.data;
        const bRow = ctx.tx.repo(bookingRepo).get(p.bookingId);
        if (!bRow) return quarantineStatement(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        const b = bRow.data;

        // V01 + V12: derive signer role strictly from env.author and verify reason allowed for that role!
        const signerRole = env.author === b.clientId ? 'client' : env.author === b.providerId ? 'provider' : null;
        if (!signerRole) return quarantineStatement(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
        const reasonAllowed =
          signerRole === 'client'
            ? p.reason === 'client_request' || p.reason === 'confirmation_timeout'
            : p.reason === 'provider_request' ||
              p.reason === 'slot_taken' ||
              p.reason === 'quote_expired' ||
              p.reason === 'quote_superseded' ||
              p.reason === 'confirmation_timeout';
        if (!reasonAllowed) return quarantineStatement(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);

        // Crossing confirmation_timeout from client arriving AFTER provider already confirmed -> conflicted!
        if (b.status === 'confirmed' && p.reason === 'confirmation_timeout' && signerRole === 'client') {
          recordStatement(ctx.tx, { cid: env.cid, subjectId: b.id, type: env.type, author: env.author, payload: p, envelope: env.envelope, at: nowIso });
          const cids = [...(b.confirmationCid ? [b.confirmationCid] : []), env.cid];
          const saved = ctx.tx.repo(bookingRepo).put(
            bRow.id,
            {
              ...b,
              status: 'conflicted',
              conflict: { kind: 'confirmation_after_timeout', statementCids: cids },
              revision: bRow.revision + 1,
              updatedAt: nowIso,
            },
            { expectedRevision: bRow.revision },
          );
          return saved.ok ? ok({ accepted: true, appliedIds: [b.id] }) : saved;
        }

        // Consistent confirmation_timeout from both vaults dedupes cleanly (and clears conflict banner on client!).
        if (b.status === 'cancelled' && b.cancelReason === 'confirmation_timeout' && p.reason === 'confirmation_timeout') {
          recordStatement(ctx.tx, { cid: env.cid, subjectId: b.id, type: env.type, author: env.author, payload: p, envelope: env.envelope, at: nowIso });
          const next: Booking = { ...b, cancelledBy: 'both', revision: bRow.revision + 1, updatedAt: nowIso };
          delete (next as { conflict?: unknown }).conflict;
          const saved = ctx.tx.repo(bookingRepo).put(bRow.id, next, { expectedRevision: bRow.revision });
          return saved.ok ? ok({ accepted: true, appliedIds: [b.id] }) : saved;
        }

        if (b.status !== 'awaiting_confirmation' && b.status !== 'confirmed') {
          return quarantineStatement(ctx, 'CONFLICT_STATE', env.cid, env.author);
        }

        // Evaluate late-fee delivery evidence in the receiving vault.
        const evRes = evaluateLateFeeDeliveryEvidence({
          total: b.total,
          policy: b.cancellationPolicy,
          startUtc: b.startUtc,
          reason: p.reason,
          claimedAt: p.claimedAt,
          claimedFee: p.lateFeeClaim,
          vaultReceiptMs: nowMs,
          ...(input.relayReceipt ? { relayReceipt: input.relayReceipt } : {}),
        });
        if (!evRes.ok) return evRes;

        if (b.slotHoldId && b.providerId === local) {
          releaseHoldInTx(ctx, { holdId: b.slotHoldId, reason: 'booking_cancelled', allowCommitted: true });
        }
        const saved = ctx.tx.repo(bookingRepo).put(
          bRow.id,
          {
            ...b,
            status: 'cancelled',
            cancelledBy: signerRole,
            cancelReason: p.reason,
            cancellationCid: env.cid,
            cancelledAt: evRes.value.effectiveAt,
            ...(p.lateFeeClaim ? { lateFeeClaim: p.lateFeeClaim } : {}),
            ...(evRes.value.evidence ? { lateFeeEvidence: evRes.value.evidence } : {}),
            revision: bRow.revision + 1,
            updatedAt: nowIso,
          },
          { expectedRevision: bRow.revision },
        );
        if (!saved.ok) return saved;
        recordStatement(ctx.tx, { cid: env.cid, subjectId: b.id, type: env.type, author: env.author, payload: p, envelope: env.envelope, at: nowIso });

        ctx.emit(bookingCancelledEvent, {
          aggregate: { type: 'service_booking', id: b.id },
          revision: saved.value.revision,
          payload: {
            bookingId: b.id,
            quoteId: b.quoteId,
            ...(b.slotHoldId ? { slotHoldId: b.slotHoldId } : {}),
            clientId: b.clientId,
            providerId: b.providerId,
            cancelledBy: signerRole,
            reason: p.reason,
            ...(p.lateFeeClaim ? { lateFeeClaim: p.lateFeeClaim } : {}),
            effectiveAt: evRes.value.effectiveAt,
            cancellationCid: env.cid,
          },
        });
        return ok({ accepted: true, appliedIds: [b.id] });
      }

      return quarantineStatement(ctx, 'SERVICES_STATEMENT_INVALID', env.cid, env.author);
    },
  });

  // 10. services.quote.get
  const getQuote = defineQuery({
    name: 'services.quote.get',
    module: QUOTES_MODULE,
    capability: 'services.quote.read_own',
    input: quoteGetInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const actor = me();
      const qRow = ctx.tx.repo(serviceQuoteRepo).get(input.quoteId);
      if (!qRow) return err(appError('NOT_FOUND'));
      if (qRow.data.clientId !== actor && qRow.data.providerId !== actor) return err(appError('NOT_FOUND'));
      const reqRow = ctx.tx.repo(quoteRequestRepo).get(qRow.data.requestId);
      if (!reqRow) return err(appError('NOT_FOUND'));
      return ok({ quote: qRow.data, request: reqRow.data });
    },
  });

  // 11. services.quote.list_mine
  const listMyQuotes = defineQuery({
    name: 'services.quote.list_mine',
    module: QUOTES_MODULE,
    capability: 'services.quote.read_own',
    input: quoteListMineInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const actor = me();
      const limit = input.limit ?? 50;
      const clientRows =
        input.role === 'provider'
          ? []
          : allRows((c) => ctx.tx.repo(quoteRequestRepo).query({ where: { client: actor }, limit: 500, ...(c ? { cursor: c } : {}) }));
      const providerRows =
        input.role === 'client'
          ? []
          : allRows((c) => ctx.tx.repo(quoteRequestRepo).query({ where: { provider: actor }, limit: 500, ...(c ? { cursor: c } : {}) }));

      const byId = new Map<string, StoredRecord<QuoteRequest>>();
      for (const r of [...clientRows, ...providerRows]) byId.set(r.id, r);

      let filtered = [...byId.values()].map((r) => r.data);
      if (input.status) filtered = filtered.filter((r) => r.status === input.status);
      if (input.firstContact !== undefined) filtered = filtered.filter((r) => r.firstContact === input.firstContact);
      filtered.sort((a, b) => a.id.localeCompare(b.id));
      if (input.cursor) filtered = filtered.filter((r) => r.id > input.cursor!);

      const page = filtered.slice(0, limit);
      const nextCursor = filtered.length > limit ? page[page.length - 1]?.id : undefined;

      const items = page.map((request) => {
        const quotes = allRows((c) =>
          ctx.tx.repo(serviceQuoteRepo).query({ where: { request: request.id }, limit: 50, ...(c ? { cursor: c } : {}) }),
        )
          .map((r) => r.data)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        return { request, ...(quotes[0] ? { latestQuote: quotes[0] } : {}) };
      });

      return ok({ items, ...(nextCursor ? { nextCursor } : {}) });
    },
  });

  // 12. services.booking.list_mine
  const listMyBookings = defineQuery({
    name: 'services.booking.list_mine',
    module: QUOTES_MODULE,
    capability: 'services.booking.read_own',
    input: bookingListMineInput,
    handler(ctx, input) {
      if (!isLocalPrincipal(ctx, me)) return err(appError('FORBIDDEN'));
      const actor = me();
      const limit = input.limit ?? 50;
      const clientRows = allRows((c) =>
        ctx.tx.repo(bookingRepo).query({ where: { client: actor }, limit: 500, ...(c ? { cursor: c } : {}) }),
      );
      const providerRows = allRows((c) =>
        ctx.tx.repo(bookingRepo).query({ where: { provider: actor }, limit: 500, ...(c ? { cursor: c } : {}) }),
      );
      const byId = new Map<string, Booking>();
      for (const r of [...clientRows, ...providerRows]) byId.set(r.id, r.data);

      let items = [...byId.values()];
      if (input.status) items = items.filter((b) => b.status === input.status);
      if (input.fromUtc) {
        const fromMs = Date.parse(input.fromUtc);
        items = items.filter((b) => b.startUtc === undefined || Date.parse(b.startUtc) >= fromMs);
      }
      if (input.toUtc) {
        const toMs = Date.parse(input.toUtc);
        items = items.filter((b) => b.startUtc === undefined || Date.parse(b.startUtc) <= toMs);
      }
      items.sort((a, b) => a.id.localeCompare(b.id));
      if (input.cursor) items = items.filter((b) => b.id > input.cursor!);

      const page = items.slice(0, limit);
      const nextCursor = items.length > limit ? page[page.length - 1]?.id : undefined;
      return ok({ items: page, ...(nextCursor ? { nextCursor } : {}) });
    },
  });

  // 10 Event Subscribers
  const onMilestoneSubmitted = defineSubscriber({
    name: 'services.quotes_milestone_submitted',
    module: QUOTES_MODULE,
    events: [quotesMilestoneSubmittedView],
    handler(ctx, env) {
      const row = ctx.tx.repo(bookingRepo).get(env.payload.bookingId);
      if (!row) return ok(undefined);
      const b = row.data;
      if (b.status === 'confirmed') {
        const saved = ctx.tx.repo(bookingRepo).put(
          row.id,
          { ...b, status: 'in_progress', milestoneSubmitted: true, revision: row.revision + 1, updatedAt: ctx.clock.iso() },
          { expectedRevision: row.revision },
        );
        return saved.ok ? ok(undefined) : saved;
      }
      if (!b.milestoneSubmitted) {
        const saved = ctx.tx.repo(bookingRepo).put(
          row.id,
          { ...b, milestoneSubmitted: true, revision: row.revision + 1, updatedAt: ctx.clock.iso() },
          { expectedRevision: row.revision },
        );
        return saved.ok ? ok(undefined) : saved;
      }
      return ok(undefined);
    },
  });

  const onMilestoneApproved = defineSubscriber({
    name: 'services.quotes_milestone_approved',
    module: QUOTES_MODULE,
    events: [quotesMilestoneApprovedView],
    handler(ctx, env) {
      const row = ctx.tx.repo(bookingRepo).get(env.payload.bookingId);
      if (!row || row.data.dealIds.includes(env.payload.dealId)) return ok(undefined);
      const saved = ctx.tx.repo(bookingRepo).put(
        row.id,
        {
          ...row.data,
          dealIds: [...row.data.dealIds, env.payload.dealId],
          revision: row.revision + 1,
          updatedAt: ctx.clock.iso(),
        },
        { expectedRevision: row.revision },
      );
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onBookingCompleted = defineSubscriber({
    name: 'services.quotes_booking_completed',
    module: QUOTES_MODULE,
    events: [quotesBookingCompletedView],
    handler(ctx, env) {
      const row = ctx.tx.repo(bookingRepo).get(env.payload.bookingId);
      if (!row) return ok(undefined);
      if (row.data.status !== 'in_progress' && row.data.status !== 'disputed' && row.data.status !== 'confirmed') {
        return ok(undefined);
      }
      const saved = ctx.tx.repo(bookingRepo).put(
        row.id,
        { ...row.data, status: 'completed', revision: row.revision + 1, updatedAt: ctx.clock.iso() },
        { expectedRevision: row.revision },
      );
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onDisputeOpened = defineSubscriber({
    name: 'services.quotes_dispute_opened',
    module: QUOTES_MODULE,
    events: [quotesDisputeOpenedView],
    handler(ctx, env) {
      const row = ctx.tx.repo(bookingRepo).get(env.payload.bookingId);
      if (!row) return ok(undefined);
      const b = row.data;
      if (b.status === 'confirmed' || b.status === 'in_progress') {
        const saved = ctx.tx.repo(bookingRepo).put(
          row.id,
          {
            ...b,
            status: 'disputed',
            preDisputeStatus: b.status,
            disputeCaseId: env.payload.disputeCaseId,
            openDisputeLinkId: env.payload.linkId,
            revision: row.revision + 1,
            updatedAt: ctx.clock.iso(),
          },
          { expectedRevision: row.revision },
        );
        return saved.ok ? ok(undefined) : saved;
      }
      // For completed, cancelled, etc., only set overlay (never reopen terminal status).
      const saved = ctx.tx.repo(bookingRepo).put(
        row.id,
        {
          ...b,
          disputeCaseId: env.payload.disputeCaseId,
          openDisputeLinkId: env.payload.linkId,
          revision: row.revision + 1,
          updatedAt: ctx.clock.iso(),
        },
        { expectedRevision: row.revision },
      );
      return saved.ok ? ok(undefined) : saved;
    },
  });

  function liftBookingDispute(
    tx: WriteScope,
    caseId: string,
    nowIso: string,
    waivedForDid?: string,
  ): Result<void, AppError> {
    const bookings = allRows((c) => tx.repo(bookingRepo).query({ limit: 500, ...(c ? { cursor: c } : {}) }));
    for (const row of bookings) {
      const b = row.data;
      if (b.disputeCaseId !== caseId) continue;
      const nextStatus = b.status === 'disputed' ? (b.preDisputeStatus ?? 'confirmed') : b.status;
      const next: Booking = {
        ...b,
        status: nextStatus,
        ...(waivedForDid && (waivedForDid === b.clientId || waivedForDid === b.providerId) && b.lateFeeClaim
          ? { lateFeeWaivedForDid: waivedForDid }
          : {}),
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      delete (next as { preDisputeStatus?: unknown }).preDisputeStatus;
      delete (next as { disputeCaseId?: unknown }).disputeCaseId;
      delete (next as { openDisputeLinkId?: unknown }).openDisputeLinkId;
      const saved = tx.repo(bookingRepo).put(row.id, next, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
    }
    return ok(undefined);
  }

  const onCommerceDisputeResolved = defineSubscriber({
    name: 'services.quotes_commerce_dispute_resolved',
    module: QUOTES_MODULE,
    events: [quotesCommerceDisputeResolvedView],
    handler(ctx, env) {
      const waivedForDid =
        env.payload.disposition?.kind === 'waived' ? env.payload.disposition.favouredDid : undefined;
      return liftBookingDispute(ctx.tx, env.payload.caseId, ctx.clock.iso(), waivedForDid);
    },
  });

  const onCommerceDisputeWithdrawn = defineSubscriber({
    name: 'services.quotes_commerce_dispute_withdrawn',
    module: QUOTES_MODULE,
    events: [quotesCommerceDisputeWithdrawnView],
    handler(ctx, env) {
      return liftBookingDispute(ctx.tx, env.payload.caseId, ctx.clock.iso());
    },
  });

  const onBlockAdded = defineSubscriber({
    name: 'services.quotes_block_added',
    module: QUOTES_MODULE,
    events: [quotesBlockAddedView],
    handler(ctx, env) {
      const blockedDid = env.payload.blockedDid;
      const nowIso = ctx.clock.iso();
      const localCtx = asLocalCommandContext(ctx, me);

      // Cancel open/quoted requests between local principal and blockedDid locally (no statement sent!).
      const reqs = allRows((c) => ctx.tx.repo(quoteRequestRepo).query({ limit: 500, ...(c ? { cursor: c } : {}) }));
      for (const row of reqs) {
        const r = row.data;
        if ((r.status !== 'open' && r.status !== 'quoted') || (r.clientId !== blockedDid && r.providerId !== blockedDid)) {
          continue;
        }
        const quotes = allRows((c) => ctx.tx.repo(serviceQuoteRepo).query({ where: { request: r.id }, limit: 100, ...(c ? { cursor: c } : {}) }));
        for (const qr of quotes) {
          if (qr.data.status !== 'issued') continue;
          if (qr.data.slotHoldId && qr.data.providerId === me()) {
            releaseHoldInTx(localCtx, { holdId: qr.data.slotHoldId, reason: 'blocked' });
          }
          ctx.tx.repo(serviceQuoteRepo).put(
            qr.id,
            { ...qr.data, status: 'withdrawn', withdrawReason: 'blocked', revision: qr.revision + 1, updatedAt: nowIso },
            { expectedRevision: qr.revision },
          );
        }
        const saved = ctx.tx.repo(quoteRequestRepo).put(
          row.id,
          { ...r, status: 'cancelled', cancelReason: 'blocked', revision: row.revision + 1, updatedAt: nowIso },
          { expectedRevision: row.revision },
        );
        if (!saved.ok) return saved;
        ctx.emit(quoteDeclinedEvent, {
          aggregate: { type: 'quote_request', id: r.id },
          revision: saved.value.revision,
          payload: { requestId: r.id, clientId: r.clientId, providerId: r.providerId, declinedBy: 'system', reason: 'blocked' },
        });
      }

      // Cancel unconfirmed bookings locally (no statement sent!). Confirmed bookings remain!
      const awaiting = allRows((c) =>
        ctx.tx.repo(bookingRepo).query({ where: { status: 'awaiting_confirmation' }, limit: 500, ...(c ? { cursor: c } : {}) }),
      );
      for (const row of awaiting) {
        const b = row.data;
        if (b.clientId !== blockedDid && b.providerId !== blockedDid) continue;
        if (b.slotHoldId && b.providerId === me()) {
          releaseHoldInTx(localCtx, { holdId: b.slotHoldId, reason: 'blocked' });
        }
        const saved = ctx.tx.repo(bookingRepo).put(
          row.id,
          {
            ...b,
            status: 'cancelled',
            cancelledBy: 'system',
            cancelReason: 'blocked',
            cancelledAt: nowIso,
            revision: row.revision + 1,
            updatedAt: nowIso,
          },
          { expectedRevision: row.revision },
        );
        if (!saved.ok) return saved;
        ctx.emit(bookingCancelledEvent, {
          aggregate: { type: 'service_booking', id: b.id },
          revision: saved.value.revision,
          payload: {
            bookingId: b.id,
            quoteId: b.quoteId,
            ...(b.slotHoldId ? { slotHoldId: b.slotHoldId } : {}),
            clientId: b.clientId,
            providerId: b.providerId,
            cancelledBy: 'system',
            reason: 'blocked',
            effectiveAt: nowIso,
          },
        });
      }
      return ok(undefined);
    },
  });

  const onOfferingWithdrawn = defineSubscriber({
    name: 'services.quotes_offering_withdrawn',
    module: QUOTES_MODULE,
    events: [quotesOfferingWithdrawnView],
    deliveryEligible: true,
    handler(ctx, env) {
      const providerId = me();
      const nowIso = ctx.clock.iso();
      const localCtx = asLocalCommandContext(ctx, me);

      // Cancel open/quoted requests and withdraw issued quotes with provider-signed quote_decline; confirmed bookings untouched!
      const reqs = allRows((c) =>
        ctx.tx.repo(quoteRequestRepo).query({ where: { offering: env.payload.offeringId }, limit: 500, ...(c ? { cursor: c } : {}) }),
      );
      for (const reqRow of reqs) {
        const req = reqRow.data;
        if (req.providerId !== providerId || (req.status !== 'open' && req.status !== 'quoted')) continue;

        const quotes = allRows((c) =>
          ctx.tx.repo(serviceQuoteRepo).query({ where: { request: req.id }, limit: 100, ...(c ? { cursor: c } : {}) }),
        );
        for (const qRow of quotes) {
          if (qRow.data.status !== 'issued') continue;
          const q = qRow.data;
          if (q.slotHoldId) {
            releaseHoldInTx(localCtx, { holdId: q.slotHoldId, reason: 'offering_withdrawn' });
          }
          const declinePayload = { quoteId: q.id, requestId: req.id, reason: 'offering_withdrawn' as const };
          const sent = publisher.publish(ctx.tx, {
            type: QUOTE_DECLINE_STATEMENT,
            audience: 'participants',
            payload: declinePayload,
            recipients: [q.clientId],
          });
          if (!sent.ok) return sent;
          recordStatement(ctx.tx, {
            cid: sent.value.cid,
            subjectId: q.id,
            type: QUOTE_DECLINE_STATEMENT,
            author: providerId,
            payload: declinePayload,
            envelope: sent.value.envelope,
            at: nowIso,
          });
          const savedQ = ctx.tx.repo(serviceQuoteRepo).put(
            qRow.id,
            { ...q, status: 'withdrawn', withdrawReason: 'offering_withdrawn', revision: qRow.revision + 1, updatedAt: nowIso },
            { expectedRevision: qRow.revision },
          );
          if (!savedQ.ok) return savedQ;
          ctx.emit(quoteDeclinedEvent, {
            aggregate: { type: 'service_quote', id: q.id },
            revision: savedQ.value.revision,
            payload: {
              quoteId: q.id,
              requestId: req.id,
              clientId: req.clientId,
              providerId,
              declinedBy: 'provider',
              reason: 'offering_withdrawn',
            },
          });
        }

        const savedReq = ctx.tx.repo(quoteRequestRepo).put(
          reqRow.id,
          { ...req, status: 'cancelled', cancelReason: 'offering_withdrawn', revision: reqRow.revision + 1, updatedAt: nowIso },
          { expectedRevision: reqRow.revision },
        );
        if (!savedReq.ok) return savedReq;
      }
      return ok(undefined);
    },
  });

  const onAvailabilityChanged = defineSubscriber({
    name: 'services.quotes_availability_changed',
    module: QUOTES_MODULE,
    events: [quotesAvailabilityChangedView],
    handler(ctx, env) {
      if (env.payload.affectedHoldIds.length === 0) return ok(undefined);
      const affected = new Set(env.payload.affectedHoldIds);
      const quotes = allRows((c) =>
        ctx.tx.repo(serviceQuoteRepo).query({ where: { provider: me() }, limit: 500, ...(c ? { cursor: c } : {}) }),
      );
      for (const row of quotes) {
        if (row.data.status !== 'issued' || !row.data.slotHoldId || !affected.has(row.data.slotHoldId)) continue;
        if (row.data.needsReconfirmation) continue;
        const saved = ctx.tx.repo(serviceQuoteRepo).put(
          row.id,
          { ...row.data, needsReconfirmation: true, revision: row.revision + 1, updatedAt: ctx.clock.iso() },
          { expectedRevision: row.revision },
        );
        if (!saved.ok) return saved;
      }
      return ok(undefined);
    },
  });

  const onDeletionCompleted = defineSubscriber({
    name: 'services.quotes_deletion_completed',
    module: QUOTES_MODULE,
    events: [quotesDeletionCompletedView],
    handler(ctx, env) {
      const erasedDid = env.payload.did;
      const pseudonym = env.payload.pseudonym ?? `deleted:${env.payload.requestId ?? 'principal'}`;
      if (!erasedDid) return ok(undefined);
      const nowIso = ctx.clock.iso();
      const replace = (d: string) => (d === erasedDid ? pseudonym : d);

      for (const row of allRows((c) => ctx.tx.repo(quoteRequestRepo).query({ limit: 500, ...(c ? { cursor: c } : {}) }))) {
        if (row.data.clientId !== erasedDid && row.data.providerId !== erasedDid) continue;
        ctx.tx.repo(quoteRequestRepo).put(
          row.id,
          {
            ...row.data,
            clientId: replace(row.data.clientId),
            providerId: replace(row.data.providerId),
            signatureUnverifiableAfterPseudonymization: true,
            revision: row.revision + 1,
            updatedAt: nowIso,
          },
          { expectedRevision: row.revision },
        );
      }
      for (const row of allRows((c) => ctx.tx.repo(serviceQuoteRepo).query({ limit: 500, ...(c ? { cursor: c } : {}) }))) {
        if (row.data.clientId !== erasedDid && row.data.providerId !== erasedDid) continue;
        ctx.tx.repo(serviceQuoteRepo).put(
          row.id,
          {
            ...row.data,
            clientId: replace(row.data.clientId),
            providerId: replace(row.data.providerId),
            signatureUnverifiableAfterPseudonymization: true,
            revision: row.revision + 1,
            updatedAt: nowIso,
          },
          { expectedRevision: row.revision },
        );
      }
      for (const row of allRows((c) => ctx.tx.repo(bookingRepo).query({ limit: 500, ...(c ? { cursor: c } : {}) }))) {
        if (row.data.clientId !== erasedDid && row.data.providerId !== erasedDid) continue;
        ctx.tx.repo(bookingRepo).put(
          row.id,
          {
            ...row.data,
            clientId: replace(row.data.clientId),
            providerId: replace(row.data.providerId),
            signatureUnverifiableAfterPseudonymization: true,
            revision: row.revision + 1,
            updatedAt: nowIso,
          },
          { expectedRevision: row.revision },
        );
      }
      return ok(undefined);
    },
  });

  const all: readonly AnyDefinition[] = [
    requestQuote,
    issueQuote,
    acceptQuote,
    declineQuote,
    confirmBooking,
    cancelBooking,
    proposeCancellation,
    resolveConflict,
    receiveStatement,
    getQuote,
    listMyQuotes,
    listMyBookings,
    onMilestoneSubmitted,
    onMilestoneApproved,
    onBookingCompleted,
    onDisputeOpened,
    onCommerceDisputeResolved,
    onCommerceDisputeWithdrawn,
    onBlockAdded,
    onOfferingWithdrawn,
    onAvailabilityChanged,
    onDeletionCompleted,
  ];

  return {
    requestQuote,
    issueQuote,
    acceptQuote,
    declineQuote,
    confirmBooking,
    cancelBooking,
    proposeCancellation,
    resolveConflict,
    receiveStatement,
    getQuote,
    listMyQuotes,
    listMyBookings,
    onMilestoneSubmitted,
    onMilestoneApproved,
    onBookingCompleted,
    onDisputeOpened,
    onCommerceDisputeResolved,
    onCommerceDisputeWithdrawn,
    onBlockAdded,
    onOfferingWithdrawn,
    onAvailabilityChanged,
    onDeletionCompleted,
    all,
  };
}
