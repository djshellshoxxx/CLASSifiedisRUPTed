// F05.S01.M02 Noncustodial rental deposits (ADR-0012) — schemas, repos, events, state machine, WaiverStatusPort.
import {
  defineEvent,
  defineMachine,
  defineRepo,
  intakeQuarantineSchema,
  timestamp,
  uuidv7String,
  z,
  type ReadScope,
} from '@classrup/kernel';
import {
  actorDidSchema,
  cidSchema,
  defineRentalsErrors,
  nonNegativeMoneySchema,
  positiveMoneySchema,
  syncStateMapSchema,
  uuidAnySchema,
} from '../availability/index.ts';

export const DEPOSITS_MODULE = 'F05.S01.M02' as const;

export const DEPOSIT_TERMS_SCHEMA = 'classrup.rentals.deposit_terms/v1' as const;
export const DEPOSIT_WITHDRAWAL_SCHEMA = 'classrup.rentals.deposit_withdrawal/v1' as const;
export const DEPOSIT_RELEASE_ATTESTATION_SCHEMA = 'classrup.rentals.deposit_release_attestation/v1' as const;
export const FORFEIT_CLAIM_SCHEMA = 'classrup.rentals.forfeit_claim/v1' as const;
export const FORFEIT_RESPONSE_SCHEMA = 'classrup.rentals.forfeit_response/v1' as const;
export const DEPOSIT_DISPUTE_NOTICE_SCHEMA = 'classrup.rentals.deposit_dispute_notice/v1' as const;
export const DEPOSIT_RENEGOTIATION_SCHEMA = 'classrup.rentals.deposit_renegotiation/v1' as const;
export const DEPOSIT_AGREE_STATEMENT_SCHEMA = 'classrup.comms.consent/v1' as const;

export const DEPOSIT_INBOUND_STATEMENT_TYPES = [
  DEPOSIT_TERMS_SCHEMA,
  DEPOSIT_AGREE_STATEMENT_SCHEMA,
  DEPOSIT_WITHDRAWAL_SCHEMA,
  DEPOSIT_RELEASE_ATTESTATION_SCHEMA,
  FORFEIT_CLAIM_SCHEMA,
  FORFEIT_RESPONSE_SCHEMA,
  DEPOSIT_DISPUTE_NOTICE_SCHEMA,
  DEPOSIT_RENEGOTIATION_SCHEMA,
] as const;

export const DEPOSIT_AGREE_CONSENT_KEY = 'consent.rentals.deposit.agree.v1' as const;
/** Mandatory ADR-0012 noncustodial disclosure bound into the renter's signed agreement consent. */
export const NONCUSTODIAL_DEPOSIT_NOTICE =
  'ClassRup does not hold, escrow, or move deposit funds. The owner holds the deposit directly under the agreed terms; payment, release, and forfeit are bilateral attestations evidenced by signed statements, and disagreements go to disputes.';

export const rentalsDepositErrors = defineRentalsErrors({
  RENTALS_DEPOSIT_DUPLICATE: { status: 409, retryable: false },
  RENTALS_DEPOSIT_TERMS_STALE: { status: 409, retryable: false },
  RENTALS_FORFEIT_EXCEEDS_DEPOSIT: { status: 422, retryable: false },
  RENTALS_DEPOSIT_WINDOW: { status: 409, retryable: false },
});

/** Port declared by F05.S01.M02 and registered by F05.S02.M02 so deposits never depends on return. */
export interface WaiverStatusPort {
  hasVerifiedDamageWaiver(tx: ReadScope, reservationId: string): boolean;
}

export const depositMethodSchema = z.enum(['cash', 'external', 'crypto']);
export type DepositMethod = z.output<typeof depositMethodSchema>;

export const depositStateSchema = z.enum([
  'proposed',
  'agreed',
  'funded',
  'release_pending',
  'forfeit_claimed',
  'escalation_due',
  'escalated_pending',
  'disputed',
  'frozen',
  'released',
  'forfeited',
  'withdrawn',
  'expired',
]);
export type DepositState = z.output<typeof depositStateSchema>;

export const TERMINAL_DEPOSIT_STATES = new Set<DepositState>([
  'released',
  'forfeited',
  'withdrawn',
  'expired',
]);

export const depositOutcomeSchema = z.enum([
  'released_full',
  'released_partial',
  'retained_full',
  'not_funded',
]);
export type DepositOutcome = z.output<typeof depositOutcomeSchema>;

export const depositProofSchema = z.enum([
  'none',
  'claimed',
  'acknowledged',
  'confirming',
  'final',
  'disputed',
  'expired',
]);
export type DepositProof = z.output<typeof depositProofSchema>;

export const forfeitReasonSchema = z.enum([
  'damage',
  'missing_parts',
  'late_return',
  'not_returned',
  'other',
]);
export type ForfeitReason = z.output<typeof forfeitReasonSchema>;

export const forfeitResponseKindSchema = z.enum(['accepted', 'partial', 'disputed']);
export type ForfeitResponseKind = z.output<typeof forfeitResponseKindSchema>;

export const depositDisputeResolutionSchema = z.enum([
  'no_fault_close',
  'refund_claimed',
  'return_agreed',
  'enforcement_referral',
  'lapsed',
]);

export const depositTermsMachine = defineMachine({
  initial: 'proposed',
  terminal: ['released', 'forfeited', 'withdrawn', 'expired'],
  transitions: [
    { from: 'proposed', on: 'agree', to: 'agreed' },
    { from: 'proposed', on: 'withdraw', to: 'withdrawn' },
    { from: 'proposed', on: 'expire', to: 'expired' },
    { from: 'proposed', on: 'freeze', to: 'frozen' },
    { from: 'agreed', on: 'funded', to: 'funded' },
    { from: 'agreed', on: 'withdraw', to: 'withdrawn' },
    { from: 'agreed', on: 'expire', to: 'expired' },
    { from: 'agreed', on: 'freeze', to: 'frozen' },
    { from: 'funded', on: 'attest_release', to: 'release_pending' },
    { from: 'funded', on: 'reservation_cancelled', to: 'release_pending' },
    { from: 'funded', on: 'claim_forfeit', to: 'forfeit_claimed' },
    { from: 'funded', on: 'dispute', to: 'disputed' },
    { from: 'funded', on: 'dispute_notice', to: 'escalated_pending' },
    { from: 'funded', on: 'freeze', to: 'frozen' },
    { from: 'release_pending', on: 'attest_release', to: 'release_pending' },
    { from: 'release_pending', on: 'released', to: 'released' },
    { from: 'release_pending', on: 'dispute', to: 'disputed' },
    { from: 'release_pending', on: 'dispute_notice', to: 'escalated_pending' },
    { from: 'release_pending', on: 'freeze', to: 'frozen' },
    { from: 'forfeit_claimed', on: 'accept_full', to: 'forfeited' },
    { from: 'forfeit_claimed', on: 'accept_partial', to: 'release_pending' },
    { from: 'forfeit_claimed', on: 'dispute', to: 'disputed' },
    { from: 'forfeit_claimed', on: 'dispute_notice', to: 'escalated_pending' },
    { from: 'forfeit_claimed', on: 'escalation_due', to: 'escalation_due' },
    { from: 'forfeit_claimed', on: 'freeze', to: 'frozen' },
    { from: 'escalation_due', on: 'dispute', to: 'disputed' },
    { from: 'escalation_due', on: 'dispute_notice', to: 'escalated_pending' },
    { from: 'escalation_due', on: 'attest_release', to: 'release_pending' },
    { from: 'escalation_due', on: 'lapse', to: 'funded' },
    { from: 'escalated_pending', on: 'dispute_opened', to: 'disputed' },
    { from: 'escalated_pending', on: 'lapse_funded', to: 'funded' },
    { from: 'escalated_pending', on: 'lapse_release', to: 'release_pending' },
    { from: 'disputed', on: 'resolve_release', to: 'release_pending' },
    { from: 'disputed', on: 'resolve_forfeit', to: 'forfeited' },
    { from: 'disputed', on: 'resolve_fallback', to: 'funded' },
    { from: 'disputed', on: 'withdraw_funded', to: 'funded' },
    { from: 'disputed', on: 'withdraw_release', to: 'release_pending' },
    { from: 'disputed', on: 'withdraw_forfeit', to: 'forfeit_claimed' },
    { from: 'frozen', on: 'renegotiate_proposed', to: 'proposed' },
    { from: 'frozen', on: 'renegotiate_agreed', to: 'agreed' },
    { from: 'frozen', on: 'renegotiate_funded', to: 'funded' },
    { from: 'frozen', on: 'renegotiate_release', to: 'release_pending' },
    { from: 'frozen', on: 'renegotiate_forfeit', to: 'forfeit_claimed' },
    { from: 'frozen', on: 'dispute', to: 'disputed' },
    { from: 'frozen', on: 'expire', to: 'expired' },
    { from: 'frozen', on: 'escalation_due', to: 'escalation_due' },
  ],
});

export const trackedDamageClaimSchema = z.strictObject({
  claimId: uuidv7String(),
  kind: z.enum(['damage', 'missing_parts', 'not_returned']),
  resolvedAt: timestamp().optional(),
  outcome: z.string().min(1).max(64).optional(),
  agreedAmount: nonNegativeMoneySchema.optional(),
});
export type TrackedDamageClaim = z.output<typeof trackedDamageClaimSchema>;

export const forfeitDetailsSchema = z.strictObject({
  amount: positiveMoneySchema,
  reason: forfeitReasonSchema,
  damageClaimId: uuidv7String().optional(),
  evidenceRefs: z.array(z.string().min(1).max(128)).min(1).max(10),
  claimCid: cidSchema,
  claimCreatedAt: timestamp(),
  respondBy: timestamp(),
  responseCid: cidSchema.optional(),
  response: forfeitResponseKindSchema.optional(),
  acceptedAmount: nonNegativeMoneySchema.optional(),
});
export type ForfeitDetails = z.output<typeof forfeitDetailsSchema>;

export const depositDraftCaseSchema = z.strictObject({
  contextRef: z.strictObject({ type: z.literal('rental_deposit'), id: uuidv7String() }),
  designatedOpener: z.enum(['owner', 'renter']),
  reason: z.enum(['not_received', 'not_as_described', 'payment_not_acknowledged', 'no_show', 'damage', 'other']),
  description: z.string().min(1).max(1000),
  evidenceRefs: z.array(z.string().min(1).max(128)).max(20),
  createdAt: timestamp(),
});
export type DepositDraftCase = z.output<typeof depositDraftCaseSchema>;

export const depositPendingRenegotiationSchema = z.strictObject({
  renegotiationCid: cidSchema,
  standingCids: z.array(cidSchema).min(1).max(10),
  releaseAmount: nonNegativeMoneySchema.optional(),
  signers: z.array(actorDidSchema).min(1).max(2),
});

export const depositTermsRecordSchema = z.strictObject({
  id: uuidv7String(),
  tenantId: z.string().min(1).max(128),
  reservationId: uuidv7String(),
  ownerId: actorDidSchema,
  renterId: actorDidSchema,
  amount: positiveMoneySchema,
  declaredValue: positiveMoneySchema,
  method: depositMethodSchema,
  dueBy: timestamp(),
  noncustodialDisclaimer: z.string().min(1).max(500),
  termsCid: cidSchema,
  agreementCid: cidSchema.optional(),
  agreementRevocationId: z.string().min(1).max(128).optional(),
  withdrawalCid: cidSchema.optional(),
  fundingDealId: uuidAnySchema.optional(),
  fundingClaimId: uuidv7String().optional(),
  fundingProof: depositProofSchema.default('none'),
  fundedAt: timestamp().optional(),
  returnAttestedAtClaim: timestamp().optional(),
  overdueSince: timestamp().optional(),
  damageClaims: z.array(trackedDamageClaimSchema).max(3).default([]),
  forfeit: forfeitDetailsSchema.optional(),
  usedDamageClaimIds: z.array(uuidv7String()).max(10).default([]),
  releaseAttestationCid: cidSchema.optional(),
  releaseDealId: uuidAnySchema.optional(),
  releaseClaimId: uuidv7String().optional(),
  releaseProof: depositProofSchema.default('none'),
  releaseAmount: nonNegativeMoneySchema.optional(),
  retainedAmount: nonNegativeMoneySchema.optional(),
  outcome: depositOutcomeSchema.optional(),
  disputeCaseId: uuidAnySchema.optional(),
  disputeOpenerRole: z.enum(['owner', 'renter']).optional(),
  disputedFrom: z.enum(['funded', 'release_pending', 'forfeit_claimed', 'escalation_due']).optional(),
  disputeResolution: depositDisputeResolutionSchema.optional(),
  disputeNoticeCid: cidSchema.optional(),
  draftCase: depositDraftCaseSchema.optional(),
  frozenFrom: z.enum(['proposed', 'agreed', 'funded', 'release_pending', 'forfeit_claimed']).optional(),
  frozenAt: timestamp().optional(),
  frozenForkParty: z.enum(['owner', 'renter']).optional(),
  pendingRenegotiation: depositPendingRenegotiationSchema.optional(),
  escalationEnteredAt: timestamp().optional(),
  decisionDueAt: timestamp().optional(),
  decisionOverdue: z.boolean().default(false),
  state: depositStateSchema,
  notificationsSuppressed: z.boolean().optional(),
  syncState: syncStateMapSchema.default({}),
  revision: z.int().min(1),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type DepositTerms = z.output<typeof depositTermsRecordSchema>;

// ---------------- Repositories (single-quoted literal type strings) ----------------

export const rentalDepositRepo = defineRepo({
  type: 'rentals.deposit',
  schema: depositTermsRecordSchema,
  indexes: {
    reservationId: (d) => d.reservationId,
    ownerId: (d) => d.ownerId,
    renterId: (d) => d.renterId,
    state: (d) => d.state,
  },
});

export const rentalDepositQuarantineRepo = defineRepo({
  type: 'rentals.deposit_quarantine',
  schema: intakeQuarantineSchema,
  indexes: {
    at: (q) => q.refusedAt,
  },
});

// ---------------- Events Produced (F05.S01.M02) ----------------

export const rentalDepositAgreedEvent = defineEvent(
  'rentals.deposit.agreed',
  1,
  'P2',
  z.strictObject({
    depositId: uuidv7String(),
    reservationId: uuidv7String(),
    ownerId: actorDidSchema,
    renterId: actorDidSchema,
    amount: positiveMoneySchema,
    method: depositMethodSchema,
    termsCid: cidSchema,
    agreementCid: cidSchema,
    fundingDealId: uuidAnySchema,
  }),
);

export const rentalDepositReleasedEvent = defineEvent(
  'rentals.deposit.released',
  1,
  'P2',
  z.strictObject({
    depositId: uuidv7String(),
    reservationId: uuidv7String(),
    ownerId: actorDidSchema,
    renterId: actorDidSchema,
    outcome: depositOutcomeSchema,
    releasedAmount: nonNegativeMoneySchema,
    retainedAmount: nonNegativeMoneySchema,
    damageClaimId: uuidv7String().optional(),
  }),
);

export const rentalDepositForfeitClaimedEvent = defineEvent(
  'rentals.deposit.forfeit_claimed',
  1,
  'P2',
  z.strictObject({
    depositId: uuidv7String(),
    reservationId: uuidv7String(),
    ownerId: actorDidSchema,
    renterId: actorDidSchema,
    amount: positiveMoneySchema,
    reason: forfeitReasonSchema,
    damageClaimId: uuidv7String().optional(),
    claimCid: cidSchema,
    respondBy: timestamp(),
  }),
);

export const rentalDepositFundedEvent = defineEvent(
  'rentals.deposit.funded',
  1,
  'P2',
  z.strictObject({
    depositId: uuidv7String(),
    reservationId: uuidv7String(),
    ownerId: actorDidSchema,
    renterId: actorDidSchema,
    amount: positiveMoneySchema,
    proof: depositProofSchema,
  }),
);
