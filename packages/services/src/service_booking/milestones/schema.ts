// F03.S02.M02 Service milestones domain model, schemas, state machine, errors, events, and repositories.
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
  hexDigestSchema,
  nonNegativeServiceMoneySchema,
  peerSyncRecordSchema,
  plainTextField,
  positiveServiceMoneySchema,
  rateWindowRecordSchema,
  uuidAnySchema,
} from '../../shared.ts';

export const MILESTONES_MODULE = 'F03.S02.M02' as const;

export const MILESTONE_SCHEMA = 'classrup.services.milestone/v1' as const;
export const MILESTONE_SUBMISSION_STATEMENT = 'classrup.services.milestone_submission/v1' as const;
export const MILESTONE_APPROVAL_STATEMENT = 'classrup.services.milestone_approval/v1' as const;
export const MILESTONE_CHANGES_REQUEST_STATEMENT = 'classrup.services.milestone_changes_request/v1' as const;
export const BOOKING_COMPLETION_STATEMENT = 'classrup.services.booking_completion/v1' as const;

export const MAX_DELIVERABLES_PER_SUBMISSION = 10;
export const MAX_SUBMISSIONS_PER_MILESTONE = 4;
export const MAX_CHANGE_ROUNDS = 3;
export const MAX_IMAGE_ATTACHMENT_BYTES = 5 * 1024 * 1024; // 5 MiB
export const MILESTONE_DEAL_EXPIRES_DAYS = 90;
export const MAX_INBOUND_MILESTONE_STATEMENTS_PER_DAY = 100;

export const ALLOWED_ATTACHMENT_MEDIA_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;

export const milestonesErrors = defineServicesErrors({
  SERVICES_SUBMISSION_STALE: { status: 409, retryable: false },
  SERVICES_CHANGE_LIMIT: { status: 409, retryable: false },
  SERVICES_BOOKING_NOT_ACTIVE: { status: 409, retryable: false },
  SERVICES_MILESTONE_ORDER: { status: 409, retryable: false },
  SERVICES_COMPLETION_NOT_READY: { status: 409, retryable: false },
  SERVICES_STATEMENT_INVALID: { status: 422, retryable: false },
  SERVICES_MILESTONE_SUM_MISMATCH: { status: 422, retryable: false },
});

export const milestoneStatusSchema = z.enum([
  'pending',
  'submitted',
  'changes_requested',
  'approved',
  'settled',
  'disputed',
  'cancelled',
]);
export type MilestoneStatus = z.output<typeof milestoneStatusSchema>;

export const milestonePaymentProofSchema = z.enum([
  'none',
  'claimed',
  'acknowledged',
  'confirming',
  'confirmed',
  'final',
  'reorged',
  'failed',
  'disputed',
  'expired',
]);
export type MilestonePaymentProof = z.output<typeof milestonePaymentProofSchema>;

export const milestoneMachine = defineMachine({
  initial: 'pending' as const,
  terminal: ['settled', 'cancelled'] as const,
  transitions: [
    { from: 'pending', on: 'submit', to: 'submitted' },
    { from: 'changes_requested', on: 'submit', to: 'submitted' },
    { from: 'submitted', on: 'request_changes', to: 'changes_requested' },
    { from: 'submitted', on: 'approve', to: 'approved' },
    { from: 'approved', on: 'settle', to: 'settled' },
    { from: 'approved', on: 'deal_cancelled_mutual', to: 'cancelled' },
    { from: 'submitted', on: 'dispute', to: 'disputed' },
    { from: 'approved', on: 'dispute', to: 'disputed' },
    { from: 'disputed', on: 'restore_submitted', to: 'submitted' },
    { from: 'disputed', on: 'restore_approved', to: 'approved' },
    { from: 'disputed', on: 'cancel_mutual', to: 'cancelled' },
    { from: 'pending', on: 'booking_cancelled', to: 'cancelled' },
    { from: 'submitted', on: 'booking_cancelled', to: 'cancelled' },
    { from: 'changes_requested', on: 'booking_cancelled', to: 'cancelled' },
  ],
});

export const deliverableSchema = z.strictObject({
  kind: z.enum(['attachment', 'external_hash']),
  attachmentId: uuidv7String().optional(),
  sha256: hexDigestSchema,
  name: plainTextField(1, 120),
  sizeBytes: z.int().min(1),
  mediaType: z.string().min(3).max(120),
});
export type Deliverable = z.output<typeof deliverableSchema>;

export function validateDeliverables(deliverables: readonly Deliverable[]): boolean {
  if (deliverables.length < 1 || deliverables.length > MAX_DELIVERABLES_PER_SUBMISSION) return false;
  for (const d of deliverables) {
    if (d.kind === 'attachment') {
      if (!d.attachmentId) return false;
      if (d.sizeBytes > MAX_IMAGE_ATTACHMENT_BYTES) return false;
      if (!(ALLOWED_ATTACHMENT_MEDIA_TYPES as readonly string[]).includes(d.mediaType)) return false;
    } else {
      // external_hash carries no ClassRup attachment ref or bytes.
      if (d.attachmentId !== undefined) return false;
    }
  }
  return true;
}

export const milestoneSubmissionSchema = z.strictObject({
  cid: cidSchema,
  prevCid: cidSchema.nullable().optional(),
  deliverables: z.array(deliverableSchema).min(1).max(MAX_DELIVERABLES_PER_SUBMISSION),
  note: plainTextField(0, 2000),
  claimedAt: timestamp(),
});
export type MilestoneSubmission = z.output<typeof milestoneSubmissionSchema>;

export const milestonePaymentSchema = z.strictObject({
  claimIds: z.array(z.string().min(1).max(128)).max(100),
  proof: milestonePaymentProofSchema,
  confirmations: z.int().min(0).optional(),
  requiredConfirmations: z.int().min(1).optional(),
  finalityPolicy: z.string().min(1).max(64).optional(),
  payeeAckReceived: z.boolean().default(false),
});
export type MilestonePaymentState = z.output<typeof milestonePaymentSchema>;

export const milestoneCompletionSchema = z.strictObject({
  completionCid: cidSchema,
  clientSignatureCid: cidSchema.optional(),
  providerSignatureCid: cidSchema.optional(),
});
export type MilestoneCompletionState = z.output<typeof milestoneCompletionSchema>;

export const milestoneSchema = z.strictObject({
  id: uuidAnySchema,
  bookingId: uuidAnySchema,
  quoteCid: cidSchema,
  seq: z.int().min(1).max(10),
  parallel: z.boolean(),
  title: plainTextField(1, 120),
  amount: positiveServiceMoneySchema,
  dueAt: timestamp().optional(),
  clientId: actorDidSchema,
  providerId: actorDidSchema,
  status: milestoneStatusSchema,
  preDisputeStatus: z.enum(['submitted', 'approved']).optional(),
  disputeCaseId: uuidAnySchema.optional(),
  openDisputeLinkId: uuidv7String().optional(),
  paymentWaivedForDid: actorDidSchema.optional(),
  submissions: z.array(milestoneSubmissionSchema).max(MAX_SUBMISSIONS_PER_MILESTONE),
  changeRounds: z.int().min(0).max(MAX_CHANGE_ROUNDS),
  approvalCid: cidSchema.optional(),
  dealId: uuidAnySchema.optional(),
  payment: milestonePaymentSchema,
  completion: milestoneCompletionSchema.optional(),
  forked: z.boolean().default(false),
  conflictingCids: z.array(cidSchema).max(10).optional(),
  syncState: z.record(z.string().max(256), peerSyncRecordSchema),
  signatureUnverifiableAfterPseudonymization: z.boolean().optional(),
  revision: z.int().min(1),
  updatedAt: timestamp(),
});
export type Milestone = z.output<typeof milestoneSchema>;

// Inbound/outbound statement payload schemas
export const milestoneSubmissionStatementPayloadSchema = z.strictObject({
  milestoneId: uuidAnySchema,
  bookingId: uuidAnySchema,
  prevSubmissionCid: cidSchema.nullable(),
  deliverables: z.array(deliverableSchema).min(1).max(MAX_DELIVERABLES_PER_SUBMISSION),
  note: plainTextField(0, 2000),
  claimedAt: timestamp(),
});

export const milestoneApprovalStatementPayloadSchema = z.strictObject({
  milestoneId: uuidAnySchema,
  bookingId: uuidAnySchema,
  submissionCid: cidSchema,
  approvedAt: timestamp(),
});

export const milestoneChangesRequestStatementPayloadSchema = z.strictObject({
  milestoneId: uuidAnySchema,
  bookingId: uuidAnySchema,
  submissionCid: cidSchema,
  reason: plainTextField(10, 1000),
  round: z.int().min(1).max(MAX_CHANGE_ROUNDS),
  requestedAt: timestamp(),
});

export const bookingCompletionStatementPayloadSchema = z.strictObject({
  bookingId: uuidAnySchema,
  completionCid: cidSchema,
  signedAt: timestamp(),
});

export const milestoneStatementRecordSchema = z.strictObject({
  cid: cidSchema,
  bookingId: uuidAnySchema,
  milestoneId: uuidAnySchema.optional(),
  type: z.string().min(1).max(160),
  author: actorDidSchema,
  payload: z.unknown(),
  envelope: storedStatementEnvelopeSchema.optional(),
  recordedAt: timestamp(),
});
export type MilestoneStatementRecord = z.output<typeof milestoneStatementRecordSchema>;

export const milestoneQuarantineRecordSchema = z.strictObject({
  cid: z.string().max(200).optional(),
  author: z.string().max(200).optional(),
  code: z.string().min(1).max(120),
  at: timestamp(),
});

export const milestoneRepo = defineRepo({
  type: 'services.milestone',
  schema: milestoneSchema,
  indexes: {
    booking: (m) => m.bookingId,
    deal: (m) => m.dealId ?? null,
    disputeCase: (m) => m.disputeCaseId ?? null,
    status: (m) => m.status,
  },
});

export const milestoneStatementRepo = defineRepo({
  type: 'services.milestone_statement',
  schema: milestoneStatementRecordSchema,
  indexes: {
    booking: (s) => s.bookingId,
    milestone: (s) => s.milestoneId ?? null,
    type: (s) => s.type,
  },
});

export const milestoneQuarantineRepo = defineRepo({
  type: 'services.milestone_quarantine',
  schema: milestoneQuarantineRecordSchema,
  indexes: {
    at: (q) => q.at,
  },
});

export const milestoneInboxRateRepo = defineRepo({
  type: 'services.milestone_inbox_rate',
  schema: rateWindowRecordSchema,
  indexes: {},
});

// 5 Events produced by F03.S02.M02
export const milestoneSubmittedEvent = defineEvent(
  'services.milestone.submitted',
  1,
  'P2',
  z.strictObject({
    milestoneId: uuidAnySchema,
    bookingId: uuidAnySchema,
    clientId: actorDidSchema,
    providerId: actorDidSchema,
    submissionCid: cidSchema,
    deliverableCount: z.int().min(1).max(MAX_DELIVERABLES_PER_SUBMISSION),
  }),
);

export const milestoneApprovedEvent = defineEvent(
  'services.milestone.approved',
  1,
  'P2',
  z.strictObject({
    milestoneId: uuidAnySchema,
    bookingId: uuidAnySchema,
    clientId: actorDidSchema,
    providerId: actorDidSchema,
    approvalCid: cidSchema,
    amount: positiveServiceMoneySchema,
    dealId: uuidAnySchema,
  }),
);

export const bookingCompletedEvent = defineEvent(
  'services.booking.completed',
  1,
  'P2',
  z.strictObject({
    contextId: uuidAnySchema,
    contextType: z.literal('booking'),
    bookingId: uuidAnySchema,
    completionCid: cidSchema,
    parties: z
      .array(z.strictObject({ did: actorDidSchema, role: z.enum(['client', 'provider']) }))
      .length(2),
    settledAmount: nonNegativeServiceMoneySchema,
    milestoneCount: z.int().min(1).max(10),
    completedAt: timestamp(),
  }),
);

export const milestoneChangesRequestedEvent = defineEvent(
  'services.milestone.changes_requested',
  1,
  'P2',
  z.strictObject({
    milestoneId: uuidAnySchema,
    bookingId: uuidAnySchema,
    clientId: actorDidSchema,
    providerId: actorDidSchema,
    round: z.int().min(1).max(MAX_CHANGE_ROUNDS),
  }),
);

export const milestoneSettledEvent = defineEvent(
  'services.milestone.settled',
  1,
  'P2',
  z.strictObject({
    milestoneId: uuidAnySchema,
    bookingId: uuidAnySchema,
    clientId: actorDidSchema,
    providerId: actorDidSchema,
    dealId: uuidAnySchema,
    proof: milestonePaymentProofSchema,
  }),
);

// 16 Inbound event views consumed by F03.S02.M02
export const milestonesBookingConfirmedView = defineEvent(
  'services.booking.confirmed',
  1,
  'P2',
  z.looseObject({
    bookingId: uuidAnySchema,
    quoteId: uuidv7String(),
    quoteCid: cidSchema,
    clientId: actorDidSchema,
    providerId: actorDidSchema,
    total: positiveServiceMoneySchema,
    milestonePlan: z.array(
      z.looseObject({
        milestoneId: uuidAnySchema,
        seq: z.int().min(1).max(10),
        title: z.string().min(1).max(240),
        amount: positiveServiceMoneySchema,
        dueAt: timestamp().optional(),
        parallel: z.boolean(),
      }),
    ),
  }),
);

export const milestonesBookingCancelledView = defineEvent(
  'services.booking.cancelled',
  1,
  'P2',
  z.looseObject({
    bookingId: uuidAnySchema,
    reason: z.string().max(64).optional(),
  }),
);

export const paymentEventBase = z.looseObject({
  dealId: uuidAnySchema,
  claimId: z.string().max(128).optional(),
  amount: positiveServiceMoneySchema.optional(),
  verificationSource: z.enum(['self', 'counterparty', 'chain', 'provider']).optional(),
  confirmations: z.int().min(0).optional(),
  requiredConfirmations: z.int().min(1).optional(),
  finalityPolicy: z.string().max(64).optional(),
});

export const milestonesPaymentClaimedView = defineEvent('commerce.payment.claimed', 1, 'P2', paymentEventBase);
export const milestonesPaymentAcknowledgedView = defineEvent('commerce.payment.acknowledged', 1, 'P2', paymentEventBase);
export const milestonesPaymentConfirmingView = defineEvent('commerce.payment.confirming', 1, 'P2', paymentEventBase);
export const milestonesPaymentConfirmedView = defineEvent('commerce.payment.confirmed', 1, 'P2', paymentEventBase);
export const milestonesPaymentFinalizedView = defineEvent('commerce.payment.finalized', 1, 'P2', paymentEventBase);
export const milestonesPaymentReorgedView = defineEvent('commerce.payment.reorged', 1, 'P2', paymentEventBase);
export const milestonesPaymentFailedView = defineEvent('commerce.payment.failed', 1, 'P2', paymentEventBase);
export const milestonesPaymentDisputedView = defineEvent('commerce.payment.disputed', 1, 'P2', paymentEventBase);
export const milestonesPaymentExpiredView = defineEvent('commerce.payment.expired', 1, 'P2', paymentEventBase);

export const milestonesDealCancelledView = defineEvent(
  'commerce.deal.cancelled',
  1,
  'P2',
  z.looseObject({
    dealId: uuidAnySchema,
    reason: z.string().max(64).optional(),
  }),
);

export const milestonesDisputeOpenedView = defineEvent(
  'services.dispute.opened',
  1,
  'P2',
  z.looseObject({
    linkId: uuidv7String(),
    bookingId: uuidAnySchema,
    milestoneId: uuidAnySchema.optional(),
    disputeCaseId: uuidAnySchema,
  }),
);

export const milestonesCommerceDisputeResolvedView = defineEvent(
  'commerce.dispute.resolved',
  1,
  'P2',
  z.looseObject({
    caseId: uuidAnySchema,
    disposition: z
      .looseObject({
        kind: z.enum(['continue', 'settled', 'cancelled', 'waived']),
        favouredDid: z.string().max(256).optional(),
      })
      .optional(),
  }),
);

export const milestonesCommerceDisputeWithdrawnView = defineEvent(
  'commerce.dispute.withdrawn',
  1,
  'P2',
  z.looseObject({ caseId: uuidAnySchema }),
);

export const milestonesDeletionCompletedView = defineEvent(
  'privacy.deletion.completed',
  1,
  'P1',
  z.looseObject({
    requestId: z.string().max(256).optional(),
    did: z.string().max(256).optional(),
    pseudonym: z.string().max(256).optional(),
  }),
);
