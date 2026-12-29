// F03.S02.M01 Service quotes and booking domain model, schemas, state machines, errors, events, and repositories.
import {
  defineEvent,
  defineMachine,
  defineRepo,
  timestamp,
  uuidv7String,
  z,
} from '@classrup/kernel';
import { storedStatementEnvelopeSchema } from '@classrup/commerce';
import {
  actorDidSchema,
  cidSchema,
  defineServicesErrors,
  deriveMilestoneId,
  nonNegativeServiceMoneySchema,
  peerSyncRecordSchema,
  plainTextField,
  positiveServiceMoneySchema,
  rateWindowRecordSchema,
  uuidAnySchema,
  type ServiceMoneyWire,
} from '../../shared.ts';

export const QUOTES_MODULE = 'F03.S02.M01' as const;

export const QUOTE_REQUEST_STATEMENT = 'classrup.services.quote_request/v1' as const;
export const QUOTE_STATEMENT = 'classrup.services.quote/v1' as const;
export const QUOTE_ACCEPTANCE_STATEMENT = 'classrup.services.quote_acceptance/v1' as const;
export const QUOTE_DECLINE_STATEMENT = 'classrup.services.quote_decline/v1' as const;
export const BOOKING_CONFIRMATION_STATEMENT = 'classrup.services.booking_confirmation/v1' as const;
export const BOOKING_CANCELLATION_STATEMENT = 'classrup.services.booking_cancellation/v1' as const;
export const BOOKING_SCHEMA = 'classrup.services.booking/v1' as const;

export const CONSENT_SUBJECT_TYPE = 'services_booking' as const;
export const CONSENT_KEY_ACCEPT = 'consent.services.booking.accept.v1' as const;
export const CONSENT_KEY_CANCEL = 'consent.services.booking.cancel.v1' as const;
export const CONSENT_KEY_RESUME = 'consent.services.booking.resume.v1' as const;

export const MAX_OPEN_REQUESTS_TOTAL = 5;
export const MAX_OPEN_REQUESTS_PER_PROVIDER = 2;
export const MAX_INBOUND_REQUESTS_PER_DAY = 50;
export const MAX_FIRST_CONTACT_REQUESTS_PER_DAY = 10;
export const MAX_INBOUND_REQUESTS_PER_SENDER_DAY = 20;
export const MAX_MILESTONES = 10;
export const MAX_REQUEST_ATTACHMENTS = 5;
export const REQUEST_EXPIRY_DAYS = 14;
export const DEFAULT_QUOTE_VALID_HOURS = 72;
export const MAX_QUOTE_VALID_DAYS = 14;
export const MAX_SLOT_QUOTE_VALID_HOURS = 72;
export const CONFIRM_TIMEOUT_MS = 24 * 3_600_000;
export const PROVIDER_CONFIRM_CUTOFF_MS = 24 * 3_600_000 - 5 * 60_000;
export const CANCEL_PROPOSAL_LAPSE_DAYS = 7;

export const quotesErrors = defineServicesErrors({
  SERVICES_STATEMENT_INVALID: { status: 422, retryable: false },
  SERVICES_OFFERING_NOT_BOOKABLE: { status: 409, retryable: false },
  SERVICES_QUOTE_NOT_ACCEPTABLE: { status: 409, retryable: false },
  SERVICES_MILESTONE_SUM_MISMATCH: { status: 422, retryable: false },
  SERVICES_REQUEST_LIMIT: { status: 409, retryable: false },
});

export const quoteRequestStatusSchema = z.enum(['open', 'quoted', 'accepted', 'cancelled', 'expired']);
export type QuoteRequestStatus = z.output<typeof quoteRequestStatusSchema>;

export const quoteRequestCancelReasonSchema = z.enum(['client_cancelled', 'blocked', 'offering_withdrawn']);
export type QuoteRequestCancelReason = z.output<typeof quoteRequestCancelReasonSchema>;

export const quoteStatusSchema = z.enum(['issued', 'accepted', 'declined', 'withdrawn', 'expired', 'superseded']);
export type QuoteStatus = z.output<typeof quoteStatusSchema>;

export const quoteDeclineReasonSchema = z.enum([
  'client_declined',
  'provider_request',
  'superseded',
  'request_cancelled',
  'offering_withdrawn',
  'blocked',
]);
export type QuoteDeclineReason = z.output<typeof quoteDeclineReasonSchema>;

export const bookingStatusSchema = z.enum([
  'awaiting_confirmation',
  'confirmed',
  'in_progress',
  'cancellation_proposed',
  'conflicted',
  'disputed',
  'completed',
  'cancelled',
]);
export type BookingStatus = z.output<typeof bookingStatusSchema>;

export const bookingCancelReasonSchema = z.enum([
  'client_request',
  'provider_request',
  'slot_taken',
  'quote_expired',
  'quote_superseded',
  'confirmation_timeout',
  'blocked',
  'mutual',
]);
export type BookingCancelReason = z.output<typeof bookingCancelReasonSchema>;

export const bookingCancelledBySchema = z.enum(['client', 'provider', 'both', 'system']);
export type BookingCancelledBy = z.output<typeof bookingCancelledBySchema>;

export const pricingBasisSchema = z.enum(['fixed', 'hourly_estimate']);
export type PricingBasis = z.output<typeof pricingBasisSchema>;

export const cancellationPolicySchema = z.strictObject({
  freeUntilHoursBefore: z.int().min(0).max(720),
  lateFeeBps: z.int().min(0).max(5000),
});
export type CancellationPolicy = z.output<typeof cancellationPolicySchema>;

export const milestoneDraftSchema = z.strictObject({
  seq: z.int().min(1).max(MAX_MILESTONES),
  title: plainTextField(1, 120),
  amount: positiveServiceMoneySchema,
  dueAt: timestamp().optional(),
  parallel: z.boolean().optional(),
});
export type MilestoneDraft = z.output<typeof milestoneDraftSchema>;

export const bookedMilestoneSchema = z.strictObject({
  milestoneId: uuidAnySchema,
  seq: z.int().min(1).max(MAX_MILESTONES),
  title: plainTextField(1, 120),
  amount: positiveServiceMoneySchema,
  dueAt: timestamp().optional(),
  parallel: z.boolean(),
});
export type BookedMilestone = z.output<typeof bookedMilestoneSchema>;

export const quoteRequestMachine = defineMachine({
  initial: 'open' as const,
  terminal: ['accepted', 'cancelled', 'expired'] as const,
  transitions: [
    { from: 'open', on: 'issue', to: 'quoted' },
    { from: 'quoted', on: 'supersede', to: 'quoted' },
    { from: 'quoted', on: 'quote_closed', to: 'open' },
    { from: 'quoted', on: 'accept', to: 'accepted' },
    { from: 'open', on: 'cancel', to: 'cancelled' },
    { from: 'quoted', on: 'cancel', to: 'cancelled' },
    { from: 'open', on: 'expire', to: 'expired' },
  ],
});

export const serviceQuoteMachine = defineMachine({
  initial: 'issued' as const,
  terminal: ['accepted', 'declined', 'withdrawn', 'expired', 'superseded'] as const,
  transitions: [
    { from: 'issued', on: 'accept', to: 'accepted' },
    { from: 'issued', on: 'decline', to: 'declined' },
    { from: 'issued', on: 'withdraw', to: 'withdrawn' },
    { from: 'issued', on: 'expire', to: 'expired' },
    { from: 'issued', on: 'supersede', to: 'superseded' },
  ],
});

export const bookingMachine = defineMachine({
  initial: 'awaiting_confirmation' as const,
  terminal: ['completed', 'cancelled'] as const,
  transitions: [
    { from: 'awaiting_confirmation', on: 'confirm', to: 'confirmed' },
    { from: 'awaiting_confirmation', on: 'cancel', to: 'cancelled' },
    { from: 'awaiting_confirmation', on: 'conflict', to: 'conflicted' },
    { from: 'confirmed', on: 'start', to: 'in_progress' },
    { from: 'confirmed', on: 'cancel', to: 'cancelled' },
    { from: 'confirmed', on: 'conflict', to: 'conflicted' },
    { from: 'confirmed', on: 'dispute', to: 'disputed' },
    { from: 'in_progress', on: 'propose_cancel', to: 'cancellation_proposed' },
    { from: 'in_progress', on: 'complete', to: 'completed' },
    { from: 'in_progress', on: 'dispute', to: 'disputed' },
    { from: 'cancellation_proposed', on: 'mutual_cancel', to: 'cancelled' },
    { from: 'cancellation_proposed', on: 'decline_cancel', to: 'in_progress' },
    { from: 'cancellation_proposed', on: 'conflict', to: 'conflicted' },
    { from: 'disputed', on: 'restore_confirmed', to: 'confirmed' },
    { from: 'disputed', on: 'restore_in_progress', to: 'in_progress' },
    { from: 'disputed', on: 'complete', to: 'completed' },
    { from: 'disputed', on: 'mutual_cancel', to: 'cancelled' },
    { from: 'conflicted', on: 'resolve_cancel', to: 'cancelled' },
    { from: 'conflicted', on: 'resolve_confirmed', to: 'confirmed' },
    { from: 'conflicted', on: 'resolve_in_progress', to: 'in_progress' },
  ],
});

export const quoteRequestSchema = z.strictObject({
  id: uuidv7String(),
  offeringId: uuidv7String(),
  clientId: actorDidSchema,
  providerId: actorDidSchema,
  description: plainTextField(10, 2000),
  preferredFromUtc: timestamp().optional(),
  preferredToUtc: timestamp().optional(),
  budget: positiveServiceMoneySchema.optional(),
  attachmentIds: z.array(uuidv7String()).max(MAX_REQUEST_ATTACHMENTS),
  status: quoteRequestStatusSchema,
  cancelReason: quoteRequestCancelReasonSchema.optional(),
  firstContact: z.boolean(),
  cid: cidSchema,
  syncState: z.record(z.string().max(256), peerSyncRecordSchema),
  signatureUnverifiableAfterPseudonymization: z.boolean().optional(),
  revision: z.int().min(1),
  createdAt: timestamp(),
  updatedAt: timestamp(),
  expiresAt: timestamp(),
});
export type QuoteRequest = z.output<typeof quoteRequestSchema>;

export const serviceQuoteSchema = z.strictObject({
  id: uuidv7String(),
  requestId: uuidv7String(),
  offeringId: uuidv7String(),
  providerId: actorDidSchema,
  clientId: actorDidSchema,
  total: positiveServiceMoneySchema,
  pricingBasis: pricingBasisSchema,
  estimatedMinutes: z.int().min(15).max(14_400).optional(),
  milestonePlan: z.array(milestoneDraftSchema).max(MAX_MILESTONES),
  proposedStartUtc: timestamp().optional(),
  durationMinutes: z.int().min(15).max(1440).optional(),
  providerTimeZone: z.string().min(1).max(64),
  validUntil: timestamp(),
  cancellationPolicy: cancellationPolicySchema,
  slotHoldId: uuidv7String().optional(),
  needsReconfirmation: z.boolean(),
  supersedes: uuidv7String().optional(),
  status: quoteStatusSchema,
  withdrawReason: z.enum(['provider_request', 'request_cancelled', 'offering_withdrawn', 'blocked']).optional(),
  cid: cidSchema,
  syncState: z.record(z.string().max(256), peerSyncRecordSchema),
  signatureUnverifiableAfterPseudonymization: z.boolean().optional(),
  revision: z.int().min(1),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type ServiceQuote = z.output<typeof serviceQuoteSchema>;

export const lateFeeEvidenceSchema = z.strictObject({
  evidenceTime: timestamp(),
  source: z.enum(['relay_receipt', 'vault_receipt']),
  relayId: z.string().min(1).max(256).optional(),
  claimedAt: timestamp(),
  computedFee: nonNegativeServiceMoneySchema,
  agrees: z.boolean(),
});
export type LateFeeEvidence = z.output<typeof lateFeeEvidenceSchema>;

export const bookingConflictSchema = z.strictObject({
  kind: z.enum(['confirmation_after_timeout', 'forked_confirmation', 'consent_conflicted']),
  statementCids: z.array(cidSchema).min(1).max(10),
});
export type BookingConflict = z.output<typeof bookingConflictSchema>;

export const bookingCancelProposalSchema = z.strictObject({
  proposedBy: z.enum(['client', 'provider']),
  proposedAt: timestamp(),
  expiresAt: timestamp(),
  revisionHash: z.string().min(1).max(128),
  clientConsentId: z.string().min(1).max(256).optional(),
  providerConsentId: z.string().min(1).max(256).optional(),
});
export type BookingCancelProposal = z.output<typeof bookingCancelProposalSchema>;

export const bookingConflictResolutionStateSchema = z.strictObject({
  action: z.enum(['cancel', 'resume']),
  revisionHash: z.string().min(1).max(128),
  clientConsentId: z.string().min(1).max(256).optional(),
  providerConsentId: z.string().min(1).max(256).optional(),
});

export const bookingSchema = z.strictObject({
  id: uuidAnySchema,
  quoteId: uuidv7String(),
  quoteCid: cidSchema,
  acceptanceCid: cidSchema,
  consentId: z.string().min(1).max(256),
  confirmationCid: cidSchema.optional(),
  clientId: actorDidSchema,
  providerId: actorDidSchema,
  startUtc: timestamp().optional(),
  endUtc: timestamp().optional(),
  total: positiveServiceMoneySchema,
  milestonePlan: z.array(bookedMilestoneSchema).min(1).max(MAX_MILESTONES),
  dealIds: z.array(uuidAnySchema).max(MAX_MILESTONES),
  cancellationPolicy: cancellationPolicySchema,
  slotHoldId: uuidv7String().optional(),
  acceptanceSignedAt: timestamp().optional(),
  acceptanceReceivedAt: timestamp().optional(),
  status: bookingStatusSchema,
  cancelledBy: bookingCancelledBySchema.optional(),
  cancelReason: bookingCancelReasonSchema.optional(),
  cancellationCid: cidSchema.optional(),
  cancelledAt: timestamp().optional(),
  lateFeeClaim: nonNegativeServiceMoneySchema.optional(),
  lateFeeWaivedForDid: actorDidSchema.optional(),
  lateFeeEvidence: lateFeeEvidenceSchema.optional(),
  conflict: bookingConflictSchema.optional(),
  cancelProposal: bookingCancelProposalSchema.optional(),
  conflictResolution: bookingConflictResolutionStateSchema.optional(),
  preDisputeStatus: z.enum(['confirmed', 'in_progress']).optional(),
  disputeCaseId: uuidAnySchema.optional(),
  openDisputeLinkId: uuidv7String().optional(),
  milestoneSubmitted: z.boolean().default(false),
  syncState: z.record(z.string().max(256), peerSyncRecordSchema),
  signatureUnverifiableAfterPseudonymization: z.boolean().optional(),
  revision: z.int().min(1),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type Booking = z.output<typeof bookingSchema>;

// Inbound/outbound statement payload schemas
export const quoteRequestStatementPayloadSchema = z.strictObject({
  requestId: uuidv7String(),
  offeringId: uuidv7String(),
  clientId: actorDidSchema,
  providerId: actorDidSchema,
  description: plainTextField(10, 2000),
  preferredFromUtc: timestamp().optional(),
  preferredToUtc: timestamp().optional(),
  budget: positiveServiceMoneySchema.optional(),
  attachmentIds: z.array(uuidv7String()).max(MAX_REQUEST_ATTACHMENTS),
  expiresAt: timestamp(),
});

export const quoteStatementPayloadSchema = z.strictObject({
  quoteId: uuidv7String(),
  requestId: uuidv7String(),
  offeringId: uuidv7String(),
  providerId: actorDidSchema,
  clientId: actorDidSchema,
  total: positiveServiceMoneySchema,
  pricingBasis: pricingBasisSchema,
  estimatedMinutes: z.int().min(15).max(14_400).optional(),
  milestonePlan: z.array(milestoneDraftSchema).max(MAX_MILESTONES),
  proposedStartUtc: timestamp().optional(),
  durationMinutes: z.int().min(15).max(1440).optional(),
  providerTimeZone: z.string().min(1).max(64),
  validUntil: timestamp(),
  cancellationPolicy: cancellationPolicySchema,
  supersedes: uuidv7String().optional(),
});

export const quoteAcceptanceStatementPayloadSchema = z.strictObject({
  quoteId: uuidv7String(),
  quoteCid: cidSchema,
  requestId: uuidv7String(),
  consentId: z.string().min(1).max(256),
  signedAt: timestamp(),
});

export const quoteDeclineStatementPayloadSchema = z.strictObject({
  quoteId: uuidv7String().optional(),
  requestId: uuidv7String().optional(),
  reason: z.enum(['client_declined', 'request_cancelled', 'provider_request', 'offering_withdrawn']),
});

export const bookingConfirmationStatementPayloadSchema = z.strictObject({
  bookingId: uuidAnySchema,
  quoteId: uuidv7String(),
  quoteCid: cidSchema,
  acceptanceCid: cidSchema,
  milestonePlan: z.array(bookedMilestoneSchema).min(1).max(MAX_MILESTONES),
  startUtc: timestamp().optional(),
  endUtc: timestamp().optional(),
  confirmedAt: timestamp(),
});

export const bookingCancellationStatementPayloadSchema = z.strictObject({
  bookingId: uuidAnySchema,
  quoteId: uuidv7String(),
  reason: z.enum([
    'client_request',
    'provider_request',
    'slot_taken',
    'quote_expired',
    'quote_superseded',
    'confirmation_timeout',
  ]),
  claimedAt: timestamp(),
  lateFeeClaim: nonNegativeServiceMoneySchema.optional(),
});

export const bookingStatementRecordSchema = z.strictObject({
  cid: cidSchema,
  subjectId: uuidAnySchema,
  type: z.string().min(1).max(160),
  author: actorDidSchema,
  payload: z.unknown(),
  envelope: storedStatementEnvelopeSchema.optional(),
  recordedAt: timestamp(),
});
export type BookingStatementRecord = z.output<typeof bookingStatementRecordSchema>;

export const bookingQuarantineRecordSchema = z.strictObject({
  cid: z.string().max(200).optional(),
  author: z.string().max(200).optional(),
  code: z.string().min(1).max(120),
  at: timestamp(),
});
export type BookingQuarantineRecord = z.output<typeof bookingQuarantineRecordSchema>;

export const quoteRequestRepo = defineRepo({
  type: 'services.quote_request',
  schema: quoteRequestSchema,
  indexes: {
    client: (r) => r.clientId,
    provider: (r) => r.providerId,
    offering: (r) => r.offeringId,
    status: (r) => r.status,
  },
});

export const serviceQuoteRepo = defineRepo({
  type: 'services.quote',
  schema: serviceQuoteSchema,
  indexes: {
    request: (q) => q.requestId,
    provider: (q) => q.providerId,
    client: (q) => q.clientId,
    offering: (q) => q.offeringId,
  },
});

export const bookingRepo = defineRepo({
  type: 'services.booking',
  schema: bookingSchema,
  indexes: {
    quote: (b) => b.quoteId,
    client: (b) => b.clientId,
    provider: (b) => b.providerId,
    status: (b) => b.status,
  },
});

export const bookingStatementRepo = defineRepo({
  type: 'services.booking_statement',
  schema: bookingStatementRecordSchema,
  indexes: {
    subject: (s) => s.subjectId,
    type: (s) => s.type,
    author: (s) => s.author,
  },
});

export const bookingQuarantineRepo = defineRepo({
  type: 'services.booking_quarantine',
  schema: bookingQuarantineRecordSchema,
  indexes: {
    at: (q) => q.at,
    author: (q) => q.author ?? null,
  },
});

export const bookingInboxRateRepo = defineRepo({
  type: 'services.booking_inbox_rate',
  schema: rateWindowRecordSchema,
  indexes: {},
});

/** Validates milestonePlan: 0..10 items, contiguous seq 1..n, single currency summing exactly to total. */
export function validateMilestonePlan(
  plan: readonly MilestoneDraft[],
  total: ServiceMoneyWire,
): boolean {
  if (plan.length === 0) return true;
  if (plan.length > MAX_MILESTONES) return false;
  let sum = 0n;
  for (let i = 0; i < plan.length; i += 1) {
    const item = plan[i]!;
    if (item.seq !== i + 1) return false;
    if (item.amount.currency !== total.currency) return false;
    sum += BigInt(item.amount.amount);
  }
  return sum === BigInt(total.amount);
}

/** Materializes deterministic BookedMilestone[] from a client-signed quote plan (implicit seq 1 when empty). */
export function materializeBookedMilestones(
  bookingId: string,
  plan: readonly MilestoneDraft[],
  total: ServiceMoneyWire,
): BookedMilestone[] {
  if (plan.length === 0) {
    return [
      {
        milestoneId: deriveMilestoneId(bookingId, 1),
        seq: 1,
        title: 'Service delivery',
        amount: { amount: total.amount, currency: total.currency },
        parallel: false,
      },
    ];
  }
  return plan.map((item) => ({
    milestoneId: deriveMilestoneId(bookingId, item.seq),
    seq: item.seq,
    title: item.title,
    amount: { amount: item.amount.amount, currency: item.amount.currency },
    ...(item.dueAt !== undefined ? { dueAt: item.dueAt } : {}),
    parallel: item.parallel ?? false,
  }));
}

/** Checks exact plan equality between confirmation milestonePlan and materialized client-signed quote plan (V10). */
export function milestonePlansEqual(a: readonly BookedMilestone[], b: readonly BookedMilestone[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.milestoneId !== y.milestoneId ||
      x.seq !== y.seq ||
      x.title !== y.title ||
      x.amount.amount !== y.amount.amount ||
      x.amount.currency !== y.amount.currency ||
      (x.dueAt ?? null) !== (y.dueAt ?? null) ||
      x.parallel !== y.parallel
    ) {
      return false;
    }
  }
  return true;
}

// 7 Events produced by F03.S02.M01 (all carry clientId + providerId for F13 routing)
export const quoteRequestedEvent = defineEvent(
  'services.quote.requested',
  1,
  'P2',
  z.strictObject({
    requestId: uuidv7String(),
    offeringId: uuidv7String(),
    clientId: actorDidSchema,
    providerId: actorDidSchema,
    cid: cidSchema,
    firstContact: z.boolean(),
  }),
);

export const quoteIssuedEvent = defineEvent(
  'services.quote.issued',
  1,
  'P2',
  z.strictObject({
    quoteId: uuidv7String(),
    requestId: uuidv7String(),
    clientId: actorDidSchema,
    providerId: actorDidSchema,
    total: positiveServiceMoneySchema,
    validUntil: timestamp(),
    cid: cidSchema,
    supersedes: uuidv7String().optional(),
  }),
);

export const quoteAcceptedEvent = defineEvent(
  'services.quote.accepted',
  1,
  'P2',
  z.strictObject({
    quoteId: uuidv7String(),
    requestId: uuidv7String(),
    bookingId: uuidAnySchema,
    clientId: actorDidSchema,
    providerId: actorDidSchema,
    acceptanceCid: cidSchema,
  }),
);

export const bookingConfirmedEvent = defineEvent(
  'services.booking.confirmed',
  1,
  'P2',
  z.strictObject({
    bookingId: uuidAnySchema,
    contextId: uuidAnySchema,
    contextType: z.literal('booking'),
    quoteId: uuidv7String(),
    quoteCid: cidSchema,
    confirmationCid: cidSchema,
    contextCid: cidSchema,
    clientId: actorDidSchema,
    providerId: actorDidSchema,
    parties: z
      .array(z.strictObject({ did: actorDidSchema, role: z.enum(['client', 'provider']) }))
      .length(2),
    startUtc: timestamp().optional(),
    endUtc: timestamp().optional(),
    total: positiveServiceMoneySchema,
    milestonePlan: z.array(bookedMilestoneSchema).min(1).max(MAX_MILESTONES),
  }),
);

export const bookingCancelledEvent = defineEvent(
  'services.booking.cancelled',
  1,
  'P2',
  z.strictObject({
    bookingId: uuidAnySchema,
    quoteId: uuidv7String(),
    slotHoldId: uuidv7String().optional(),
    clientId: actorDidSchema,
    providerId: actorDidSchema,
    cancelledBy: bookingCancelledBySchema,
    reason: bookingCancelReasonSchema,
    lateFeeClaim: nonNegativeServiceMoneySchema.optional(),
    effectiveAt: timestamp(),
    cancellationCid: cidSchema.optional(),
  }),
);

export const quoteDeclinedEvent = defineEvent(
  'services.quote.declined',
  1,
  'P2',
  z.strictObject({
    quoteId: uuidv7String().optional(),
    requestId: uuidv7String(),
    clientId: actorDidSchema,
    providerId: actorDidSchema,
    declinedBy: z.enum(['client', 'provider', 'system']),
    reason: quoteDeclineReasonSchema,
  }),
);

export const quoteExpiredEvent = defineEvent(
  'services.quote.expired',
  1,
  'P2',
  z.strictObject({
    quoteId: uuidv7String(),
    requestId: uuidv7String(),
    clientId: actorDidSchema,
    providerId: actorDidSchema,
  }),
);

// 10 Inbound event views consumed by F03.S02.M01
export const quotesMilestoneSubmittedView = defineEvent(
  'services.milestone.submitted',
  1,
  'P2',
  z.looseObject({ bookingId: uuidAnySchema }),
);

export const quotesMilestoneApprovedView = defineEvent(
  'services.milestone.approved',
  1,
  'P2',
  z.looseObject({ bookingId: uuidAnySchema, dealId: uuidAnySchema }),
);

export const quotesBookingCompletedView = defineEvent(
  'services.booking.completed',
  1,
  'P2',
  z.looseObject({ bookingId: uuidAnySchema, completionCid: cidSchema }),
);

export const quotesDisputeOpenedView = defineEvent(
  'services.dispute.opened',
  1,
  'P2',
  z.looseObject({
    linkId: uuidv7String(),
    bookingId: uuidAnySchema,
    disputeCaseId: uuidAnySchema,
  }),
);

export const quotesCommerceDisputeResolvedView = defineEvent(
  'commerce.dispute.resolved',
  1,
  'P2',
  z.looseObject({
    caseId: uuidAnySchema,
    resolution: z.string().max(64),
    outcomeType: z.string().max(64).optional(),
    disposition: z
      .looseObject({
        kind: z.enum(['continue', 'settled', 'cancelled', 'waived']),
        favouredDid: z.string().max(256).optional(),
      })
      .optional(),
  }),
);

export const quotesCommerceDisputeWithdrawnView = defineEvent(
  'commerce.dispute.withdrawn',
  1,
  'P2',
  z.looseObject({ caseId: uuidAnySchema }),
);

export const quotesBlockAddedView = defineEvent(
  'identity.block.added',
  1,
  'P3',
  z.looseObject({
    blockerDid: z.string().max(256).optional(),
    blockedDid: z.string().max(256),
  }),
);

export const quotesOfferingWithdrawnView = defineEvent(
  'services.offering.withdrawn',
  1,
  'P0',
  z.looseObject({ offeringId: uuidv7String() }),
);

export const quotesAvailabilityChangedView = defineEvent(
  'services.availability.changed',
  1,
  'P3',
  z.looseObject({
    calendarId: uuidv7String(),
    affectedHoldIds: z.array(uuidv7String()).max(500),
  }),
);

export const quotesDeletionCompletedView = defineEvent(
  'privacy.deletion.completed',
  1,
  'P1',
  z.looseObject({
    requestId: z.string().max(256).optional(),
    did: z.string().max(256).optional(),
    pseudonym: z.string().max(256).optional(),
  }),
);
