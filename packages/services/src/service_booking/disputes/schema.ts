// F03.S02.M03 Service disputes domain model, schemas, state machine, resolution mapping, errors, events, and repositories.
import {
  defineEvent,
  defineMachine,
  defineRepo,
  timestamp,
  uuidv7String,
  z,
} from '@classrup/kernel';
import {
  disputeDispositionSchema,
  disputeOutcomeTypeSchema,
  disputeReasonSchema,
  disputeResolutionSchema,
  storedStatementEnvelopeSchema,
  type DisputeDisposition,
  type DisputeOutcomeType,
  type DisputeReason,
  type DisputeResolution,
} from '@classrup/commerce';
import {
  actorDidSchema,
  cidSchema,
  defineServicesErrors,
  hexDigestSchema,
  peerSyncRecordSchema,
  plainTextField,
  rateWindowRecordSchema,
  uuidAnySchema,
} from '../../shared.ts';

export const SERVICES_DISPUTES_MODULE = 'F03.S02.M03' as const;
export const DISPUTE_LINK_SCHEMA = 'classrup.services.dispute_link/v1' as const;
export const DISPUTE_NOTICE_STATEMENT = 'classrup.services.dispute_notice/v1' as const;
export const DISPUTE_WITHDRAWAL_STATEMENT = 'classrup.services.dispute_withdrawal/v1' as const;

export const DISPUTE_WINDOW_DAYS = 30;
export const DISPUTE_RECEIVE_CLOCK_TOLERANCE_HOURS = 24;
export const COUNTERPARTY_PENDING_FAIL_DAYS = 7;
export const MAX_DISPUTES_PER_BOOKING = 3;
export const MAX_EVIDENCE_ITEMS = 25;
export const MAX_EXTRA_EVIDENCE_ITEMS = 5;
export const MAX_OPEN_DISPUTES_PER_DAY = 5;
export const MAX_INBOUND_NOTICES_PER_SENDER_DAY = 10;
export const MAX_CASE_OPEN_RETRIES = 3;

export const servicesDisputesErrors = defineServicesErrors({
  SERVICES_DISPUTE_WINDOW_CLOSED: { status: 409, retryable: false },
  SERVICES_DISPUTE_DUPLICATE: { status: 409, retryable: false },
  SERVICES_DISPUTE_LIMIT: { status: 409, retryable: false },
  SERVICES_DISPUTE_NOT_ELIGIBLE: { status: 409, retryable: false },
  SERVICES_STATEMENT_INVALID: { status: 422, retryable: false },
});

export const disputeScopeSchema = z.enum([
  'not_delivered',
  'quality',
  'scope_change',
  'payment_not_received',
  'no_show',
  'cancellation_fee',
  'other',
]);
export type DisputeScope = z.output<typeof disputeScopeSchema>;

export const MILESTONE_REQUIRED_SCOPES: ReadonlySet<DisputeScope> = new Set([
  'not_delivered',
  'quality',
  'payment_not_received',
]);

export const SCOPE_TO_COMMERCE_REASON: Readonly<Record<DisputeScope, DisputeReason>> = Object.freeze({
  not_delivered: 'not_received',
  quality: 'not_as_described',
  payment_not_received: 'payment_not_acknowledged',
  no_show: 'no_show',
  scope_change: 'other',
  cancellation_fee: 'other',
  other: 'other',
});

export const disputeLinkStateSchema = z.enum([
  'pending_link',
  'linked',
  'resolved',
  'withdrawn',
  'link_failed',
]);
export type DisputeLinkState = z.output<typeof disputeLinkStateSchema>;

export const disputeCloseReasonSchema = z.enum([
  'resolved',
  'withdrawn',
  'case_withdrawn',
  'link_failed',
  'merged',
]);
export type DisputeCloseReason = z.output<typeof disputeCloseReasonSchema>;

export const disputeEffectSchema = z.enum(['restore', 'restore_then_renegotiate', 'none']);
export type DisputeEffect = z.output<typeof disputeEffectSchema>;

export const allowedNextStepSchema = z.enum([
  'mutual_cancellation',
  'mutual_deal_cancellation',
  'new_refund_deal',
  'new_settlement_deal',
  'none',
]);
export type AllowedNextStep = z.output<typeof allowedNextStepSchema>;

export const disputeLinkMachine = defineMachine({
  initial: 'pending_link' as const,
  terminal: ['resolved', 'withdrawn', 'link_failed'] as const,
  transitions: [
    { from: 'pending_link', on: 'link', to: 'linked' },
    { from: 'pending_link', on: 'withdraw', to: 'withdrawn' },
    { from: 'pending_link', on: 'fail', to: 'link_failed' },
    { from: 'linked', on: 'resolve', to: 'resolved' },
    { from: 'linked', on: 'withdraw', to: 'withdrawn' },
  ],
});

export const evidenceRefSchema = z.strictObject({
  kind: z.enum(['statement', 'attachment']),
  cid: cidSchema.optional(),
  attachmentId: uuidv7String().optional(),
  sha256: hexDigestSchema.optional(),
  missing: z.boolean().optional(),
});
export type EvidenceRef = z.output<typeof evidenceRefSchema>;

export const extraEvidenceInputSchema = z.strictObject({
  kind: z.enum(['statement', 'attachment']),
  cid: cidSchema.optional(),
  attachmentId: uuidv7String().optional(),
  sha256: hexDigestSchema,
});
export type ExtraEvidenceInput = z.output<typeof extraEvidenceInputSchema>;

export const preDisputeStateSchema = z.strictObject({
  bookingStatus: z.string().min(1).max(64),
  milestoneStatus: z.string().min(1).max(64).optional(),
});
export type PreDisputeState = z.output<typeof preDisputeStateSchema>;

export const serviceDisputeLinkSchema = z.strictObject({
  id: uuidv7String(),
  bookingId: uuidAnySchema,
  milestoneId: uuidAnySchema.optional(),
  scope: disputeScopeSchema,
  scopeKey: z.string().min(1).max(200),
  role: z.enum(['opener', 'counterparty']),
  openerId: actorDidSchema,
  counterpartyId: actorDidSchema,
  clientId: actorDidSchema,
  providerId: actorDidSchema,
  statement: plainTextField(20, 2000),
  evidencePack: z.array(evidenceRefSchema).min(1).max(MAX_EVIDENCE_ITEMS),
  disputeCaseId: uuidAnySchema.optional(),
  preDisputeState: preDisputeStateSchema.optional(),
  state: disputeLinkStateSchema,
  resolution: disputeResolutionSchema.optional(),
  outcomeType: disputeOutcomeTypeSchema.optional(),
  disposition: disputeDispositionSchema.optional(),
  dispositionIgnoredWarning: z.boolean().optional(),
  effect: disputeEffectSchema.optional(),
  allowedNextSteps: z.array(allowedNextStepSchema).max(5).optional(),
  closeReason: disputeCloseReasonSchema.optional(),
  noticeCid: cidSchema.optional(),
  withdrawalCid: cidSchema.optional(),
  syncState: z.record(z.string().max(256), peerSyncRecordSchema),
  retryCount: z.int().min(0).max(MAX_CASE_OPEN_RETRIES),
  pendingSince: timestamp(),
  clockSkewWarning: z.boolean().optional(),
  signatureUnverifiableAfterPseudonymization: z.boolean().optional(),
  revision: z.int().min(1),
  openedAt: timestamp(),
  updatedAt: timestamp(),
});
export type ServiceDisputeLink = z.output<typeof serviceDisputeLinkSchema>;

// Inbound/outbound statement payload schemas
export const disputeNoticeStatementPayloadSchema = z.strictObject({
  linkId: uuidv7String(),
  bookingId: uuidAnySchema,
  milestoneId: uuidAnySchema.optional(),
  scope: disputeScopeSchema,
  scopeKey: z.string().min(1).max(200),
  statement: plainTextField(20, 2000),
  evidencePack: z.array(evidenceRefSchema).min(1).max(MAX_EVIDENCE_ITEMS),
  disputeCaseId: uuidAnySchema.optional(),
  openedAt: timestamp(),
});

export const disputeWithdrawalStatementPayloadSchema = z.strictObject({
  linkId: uuidv7String(),
  bookingId: uuidAnySchema,
  noticeCid: cidSchema,
  withdrawnAt: timestamp(),
});

export const disputeStatementRecordSchema = z.strictObject({
  cid: cidSchema,
  linkId: uuidv7String(),
  bookingId: uuidAnySchema,
  type: z.string().min(1).max(160),
  author: actorDidSchema,
  payload: z.unknown(),
  envelope: storedStatementEnvelopeSchema.optional(),
  recordedAt: timestamp(),
});
export type DisputeStatementRecord = z.output<typeof disputeStatementRecordSchema>;

export const disputeQuarantineRecordSchema = z.strictObject({
  cid: z.string().max(200).optional(),
  author: z.string().max(200).optional(),
  code: z.string().min(1).max(120),
  forReview: z.boolean().default(false),
  at: timestamp(),
});

export const disputeLinkRepo = defineRepo({
  type: 'services.dispute_link',
  schema: serviceDisputeLinkSchema,
  indexes: {
    booking: (d) => d.bookingId,
    scopeKey: (d) => d.scopeKey,
    caseId: (d) => d.disputeCaseId ?? null,
    state: (d) => d.state,
  },
});

export const disputeStatementRepo = defineRepo({
  type: 'services.dispute_statement',
  schema: disputeStatementRecordSchema,
  indexes: {
    link: (s) => s.linkId,
    booking: (s) => s.bookingId,
    type: (s) => s.type,
  },
});

export const disputeQuarantineRepo = defineRepo({
  type: 'services.dispute_quarantine',
  schema: disputeQuarantineRecordSchema,
  indexes: {
    at: (q) => q.at,
  },
});

export const disputeRateRepo = defineRepo({
  type: 'services.dispute_rate',
  schema: rateWindowRecordSchema,
  indexes: {},
});

export function buildScopeKey(bookingId: string, scope: DisputeScope, milestoneId?: string): string {
  return `${bookingId}:${milestoneId ?? 'booking'}:${scope}`;
}

/**
 * F03.S02.M03 resolution mapping (strictly non-executable, ADR-0009):
 * Disposition takes precedence when present and its favouredDid (if set) is a booking party;
 * otherwise falls back to outcomeType / resolution mapping. Never mutates an obligation or Deal.
 */
export function resolveDisputeOutcomeMapping(params: {
  readonly resolution: DisputeResolution;
  readonly outcomeType?: DisputeOutcomeType;
  readonly disposition?: DisputeDisposition;
  readonly clientId: string;
  readonly providerId: string;
  readonly approvedMilestoneInScope: boolean;
}): {
  readonly effect: DisputeEffect;
  readonly allowedNextSteps: readonly AllowedNextStep[];
  readonly appliedDisposition?: DisputeDisposition;
  readonly dispositionIgnoredWarning: boolean;
} {
  const disp = params.disposition;
  const foreignFavoured =
    disp?.favouredDid !== undefined &&
    disp.favouredDid !== params.clientId &&
    disp.favouredDid !== params.providerId;

  if (disp && !foreignFavoured) {
    switch (disp.kind) {
      case 'continue':
        return { effect: 'restore', allowedNextSteps: ['none'], appliedDisposition: disp, dispositionIgnoredWarning: false };
      case 'settled':
        if (disp.agreedAmount) {
          const step: AllowedNextStep =
            disp.favouredDid === params.clientId ? 'new_refund_deal' : 'new_settlement_deal';
          return {
            effect: 'restore_then_renegotiate',
            allowedNextSteps: [step],
            appliedDisposition: disp,
            dispositionIgnoredWarning: false,
          };
        }
        return { effect: 'restore', allowedNextSteps: ['none'], appliedDisposition: disp, dispositionIgnoredWarning: false };
      case 'cancelled':
        return {
          effect: 'restore_then_renegotiate',
          allowedNextSteps: params.approvedMilestoneInScope
            ? ['mutual_cancellation', 'mutual_deal_cancellation']
            : ['mutual_cancellation'],
          appliedDisposition: disp,
          dispositionIgnoredWarning: false,
        };
      case 'waived':
        return {
          effect: params.approvedMilestoneInScope ? 'restore_then_renegotiate' : 'restore',
          allowedNextSteps: params.approvedMilestoneInScope ? ['mutual_deal_cancellation'] : ['none'],
          appliedDisposition: disp,
          dispositionIgnoredWarning: false,
        };
    }
  }

  // Fallback to outcome-type / resolution mapping.
  const effectiveOutcome = params.outcomeType ?? params.resolution;
  switch (effectiveOutcome) {
    case 'refund_claimed':
      return {
        effect: 'restore_then_renegotiate',
        allowedNextSteps: ['new_refund_deal'],
        dispositionIgnoredWarning: foreignFavoured,
      };
    case 'return_agreed':
      return {
        effect: 'restore_then_renegotiate',
        allowedNextSteps: params.approvedMilestoneInScope
          ? ['mutual_cancellation', 'mutual_deal_cancellation']
          : ['mutual_cancellation'],
        dispositionIgnoredWarning: foreignFavoured,
      };
    case 'no_fault_close':
    case 'enforcement_referral':
    case 'lapsed':
      return {
        effect: 'restore',
        allowedNextSteps: ['none'],
        dispositionIgnoredWarning: foreignFavoured,
      };
  }
}

// 2 Events produced by F03.S02.M03
export const servicesDisputeOpenedEvent = defineEvent(
  'services.dispute.opened',
  1,
  'P2',
  z.strictObject({
    linkId: uuidv7String(),
    bookingId: uuidAnySchema,
    milestoneId: uuidAnySchema.optional(),
    scope: disputeScopeSchema,
    openerId: actorDidSchema,
    counterpartyId: actorDidSchema,
    clientId: actorDidSchema,
    providerId: actorDidSchema,
    disputeCaseId: uuidAnySchema,
    preDisputeState: preDisputeStateSchema,
    origin: z.enum(['local', 'federated']),
  }),
);

export const servicesDisputeClosedEvent = defineEvent(
  'services.dispute.closed',
  1,
  'P2',
  z.strictObject({
    linkId: uuidv7String(),
    bookingId: uuidAnySchema,
    milestoneId: uuidAnySchema.optional(),
    disputeCaseId: uuidAnySchema.optional(),
    clientId: actorDidSchema,
    providerId: actorDidSchema,
    reason: disputeCloseReasonSchema,
    resolution: disputeResolutionSchema.optional(),
    outcomeType: disputeOutcomeTypeSchema.optional(),
    disposition: disputeDispositionSchema.optional(),
    effect: disputeEffectSchema,
  }),
);

// 4 Inbound event views consumed by F03.S02.M03
export const disputesCommerceOpenedView = defineEvent(
  'commerce.dispute.opened',
  1,
  'P2',
  z.looseObject({
    caseId: uuidAnySchema,
    contextRef: z.strictObject({ type: z.string().min(1).max(64), id: uuidAnySchema }),
    openerId: actorDidSchema,
    idempotencyRef: z.string().max(128).optional(),
  }),
);

export const disputesCommerceResolvedView = defineEvent(
  'commerce.dispute.resolved',
  1,
  'P2',
  z.looseObject({
    caseId: uuidAnySchema,
    resolution: disputeResolutionSchema,
    outcomeType: disputeOutcomeTypeSchema.optional(),
    disposition: disputeDispositionSchema.optional(),
  }),
);

export const disputesCommerceWithdrawnView = defineEvent(
  'commerce.dispute.withdrawn',
  1,
  'P2',
  z.looseObject({
    caseId: uuidAnySchema,
  }),
);

export const disputesDeletionCompletedView = defineEvent(
  'privacy.deletion.completed',
  1,
  'P1',
  z.looseObject({
    requestId: z.string().max(256).optional(),
    did: z.string().max(256).optional(),
    pseudonym: z.string().max(256).optional(),
  }),
);

export { disputeReasonSchema };
