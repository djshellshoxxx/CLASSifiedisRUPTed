// F05.S02.M03 Rental damage claims — schemas, repos, events, state machine, and handoff-vs-return comparison.
import {
  defineEvent,
  defineMachine,
  defineRepo,
  intakeQuarantineSchema,
  timestamp,
  uuidv7String,
  z,
} from '@classrup/kernel';
import {
  actorDidSchema,
  boundedPlainNote,
  checklistConditionSchema,
  cidSchema,
  defineRentalsErrors,
  nonNegativeMoneySchema,
  positiveMoneySchema,
  syncStateMapSchema,
  uuidAnySchema,
  type ChecklistCondition,
  type ChecklistItem,
} from '../../rental_catalog/availability/index.ts';

export const DAMAGE_MODULE = 'F05.S02.M03' as const;

export const DAMAGE_CLAIM_SCHEMA = 'classrup.rentals.damage_claim/v1' as const;
export const DAMAGE_RESPONSE_SCHEMA = 'classrup.rentals.damage_response/v1' as const;
export const DAMAGE_COUNTER_ACCEPTANCE_SCHEMA = 'classrup.rentals.damage_counter_acceptance/v1' as const;
export const DAMAGE_WITHDRAWAL_SCHEMA = 'classrup.rentals.damage_withdrawal/v1' as const;
export const DAMAGE_ESCALATION_SCHEMA = 'classrup.rentals.damage_escalation/v1' as const;
export const DAMAGE_RENEGOTIATION_SCHEMA = 'classrup.rentals.damage_renegotiation/v1' as const;

export const DAMAGE_INBOUND_STATEMENT_TYPES = [
  DAMAGE_CLAIM_SCHEMA,
  DAMAGE_RESPONSE_SCHEMA,
  DAMAGE_COUNTER_ACCEPTANCE_SCHEMA,
  DAMAGE_WITHDRAWAL_SCHEMA,
  DAMAGE_ESCALATION_SCHEMA,
  DAMAGE_RENEGOTIATION_SCHEMA,
] as const;

export const rentalsDamageErrors = defineRentalsErrors({
  RENTALS_DAMAGE_WINDOW: { status: 409, retryable: false },
  RENTALS_DAMAGE_NO_BASIS: { status: 422, retryable: false },
  RENTALS_DAMAGE_EXCEEDS_VALUE: { status: 422, retryable: false },
  RENTALS_DAMAGE_DUPLICATE: { status: 409, retryable: false },
  RENTALS_DAMAGE_COUNTER_LIMIT: { status: 409, retryable: false },
});

export const damageKindSchema = z.enum(['damage', 'missing_parts', 'not_returned']);
export type DamageKind = z.output<typeof damageKindSchema>;

export const reportProvenanceSchema = z.enum(['bilateral', 'owner_only', 'renter_only']);
export type ReportProvenance = z.output<typeof reportProvenanceSchema>;

export const damageResponseKindSchema = z.enum(['accepted', 'counter', 'contest']);
export type DamageResponseKind = z.output<typeof damageResponseKindSchema>;

export const damageOutcomeSchema = z.enum([
  'accepted',
  'counter_accepted',
  'withdrawn',
  'refund_claimed',
  'return_agreed',
  'dispute_unresolved',
]);
export type DamageOutcome = z.output<typeof damageOutcomeSchema>;

export const damageStateSchema = z.enum([
  'claimed',
  'countered',
  'escalation_due',
  'escalated_pending',
  'escalated',
  'frozen',
  'accepted',
  'resolved',
  'resolved_unsettled',
  'withdrawn',
]);
export type DamageState = z.output<typeof damageStateSchema>;

export const TERMINAL_DAMAGE_STATES = new Set<DamageState>([
  'accepted',
  'resolved',
  'resolved_unsettled',
  'withdrawn',
]);

export const damageClaimMachine = defineMachine({
  initial: 'claimed',
  terminal: ['accepted', 'resolved', 'resolved_unsettled', 'withdrawn'],
  transitions: [
    { from: 'claimed', on: 'accept', to: 'accepted' },
    { from: 'claimed', on: 'counter', to: 'countered' },
    { from: 'claimed', on: 'escalate', to: 'escalated' },
    { from: 'claimed', on: 'escalate_notice', to: 'escalated_pending' },
    { from: 'claimed', on: 'escalation_due', to: 'escalation_due' },
    { from: 'claimed', on: 'withdraw', to: 'withdrawn' },
    { from: 'claimed', on: 'freeze', to: 'frozen' },
    { from: 'countered', on: 'accept_counter', to: 'accepted' },
    { from: 'countered', on: 'escalate', to: 'escalated' },
    { from: 'countered', on: 'escalate_notice', to: 'escalated_pending' },
    { from: 'countered', on: 'escalation_due', to: 'escalation_due' },
    { from: 'countered', on: 'withdraw', to: 'withdrawn' },
    { from: 'countered', on: 'freeze', to: 'frozen' },
    { from: 'escalation_due', on: 'escalate', to: 'escalated' },
    { from: 'escalation_due', on: 'escalate_notice', to: 'escalated_pending' },
    { from: 'escalation_due', on: 'withdraw', to: 'withdrawn' },
    { from: 'escalation_due', on: 'lapse', to: 'resolved_unsettled' },
    { from: 'escalated_pending', on: 'dispute_opened', to: 'escalated' },
    { from: 'escalated_pending', on: 'lapse', to: 'resolved_unsettled' },
    { from: 'escalated', on: 'resolve_agreed', to: 'resolved' },
    { from: 'escalated', on: 'resolve_unsettled', to: 'resolved_unsettled' },
    { from: 'escalated', on: 'withdraw_to_claimed', to: 'claimed' },
    { from: 'escalated', on: 'withdraw_to_countered', to: 'countered' },
    { from: 'escalated', on: 'withdraw_to_escalation_due', to: 'escalation_due' },
    { from: 'frozen', on: 'renegotiate_claimed', to: 'claimed' },
    { from: 'frozen', on: 'renegotiate_countered', to: 'countered' },
    { from: 'frozen', on: 'escalation_due', to: 'escalation_due' },
    { from: 'frozen', on: 'withdraw', to: 'withdrawn' },
  ],
});

export const damageClaimItemSchema = z.strictObject({
  checklistItemId: z.string().min(1).max(40).optional(),
  description: boundedPlainNote(300),
  estimatedCost: positiveMoneySchema,
  evidenceRefs: z.array(z.string().min(1).max(128)).min(1).max(5),
});
export type DamageClaimItem = z.output<typeof damageClaimItemSchema>;

export const damageBasisSchema = z.strictObject({
  handoffReportCid: cidSchema,
  returnConditionCid: cidSchema.optional(),
  provenance: reportProvenanceSchema,
  conflictingReportCid: cidSchema.optional(),
  worsenedItemIds: z.array(z.string().min(1).max(40)).max(30),
  overdueMinutes: z.int().min(0).optional(),
});
export type DamageBasis = z.output<typeof damageBasisSchema>;

export const damageResponseSchema = z.strictObject({
  kind: damageResponseKindSchema,
  counterAmount: positiveMoneySchema.optional(),
  note: boundedPlainNote(1000).optional(),
  responseCid: cidSchema,
  createdAtClaim: timestamp(),
});

export const damageDraftCaseSchema = z.strictObject({
  contextRef: z.strictObject({ type: z.literal('rental_damage'), id: uuidv7String() }),
  designatedOpener: z.enum(['owner', 'renter']),
  reason: z.enum(['not_received', 'not_as_described', 'payment_not_acknowledged', 'no_show', 'damage', 'other']),
  description: z.string().min(1).max(1000),
  evidenceRefs: z.array(z.string().min(1).max(128)).max(50),
  createdAt: timestamp(),
});
export type DamageDraftCase = z.output<typeof damageDraftCaseSchema>;

export const damagePendingRenegotiationSchema = z.strictObject({
  renegotiationCid: cidSchema,
  standingCids: z.array(cidSchema).min(1).max(10),
  signers: z.array(actorDidSchema).min(1).max(2),
});

export const damageClaimRecordSchema = z.strictObject({
  id: uuidv7String(),
  tenantId: z.string().min(1).max(128),
  reservationId: uuidv7String(),
  ownerId: actorDidSchema,
  renterId: actorDidSchema,
  kind: damageKindSchema,
  items: z.array(damageClaimItemSchema).min(1).max(10),
  totalClaimed: positiveMoneySchema,
  ownerDeclaredValue: positiveMoneySchema,
  basis: damageBasisSchema,
  claimCid: cidSchema,
  claimCreatedAt: timestamp(),
  respondBy: timestamp(),
  response: damageResponseSchema.optional(),
  counterAnswerBy: timestamp().optional(),
  counterAcceptanceCid: cidSchema.optional(),
  withdrawalCid: cidSchema.optional(),
  agreedAmount: nonNegativeMoneySchema.optional(),
  retainedFromDeposit: nonNegativeMoneySchema.optional(),
  excessDealId: uuidAnySchema.optional(),
  disputeCaseId: uuidAnySchema.optional(),
  disputeOpenerRole: z.enum(['owner', 'renter']).optional(),
  escalatedFrom: z.enum(['claimed', 'countered', 'escalation_due']).optional(),
  disputeResolution: z
    .enum(['no_fault_close', 'refund_claimed', 'return_agreed', 'enforcement_referral', 'lapsed'])
    .optional(),
  disputeOutcomeCid: cidSchema.optional(),
  escalationNoticeCid: cidSchema.optional(),
  escalationEnteredAt: timestamp().optional(),
  draftCase: damageDraftCaseSchema.optional(),
  frozenFrom: z.enum(['claimed', 'countered']).optional(),
  frozenAt: timestamp().optional(),
  frozenForkParty: z.enum(['owner', 'renter']).optional(),
  pendingRenegotiation: damagePendingRenegotiationSchema.optional(),
  settlement: z
    .strictObject({
      via: z.enum(['deposit_forfeit', 'payment_claim', 'none']),
      contextRef: z.strictObject({ type: z.string(), id: z.string() }).optional(),
      proof: z.enum(['none', 'claimed', 'acknowledged', 'confirming', 'final', 'disputed', 'expired']).optional(),
    })
    .optional(),
  outcome: damageOutcomeSchema.optional(),
  state: damageStateSchema,
  notificationsSuppressed: z.boolean().optional(),
  syncState: syncStateMapSchema.default({}),
  revision: z.int().min(1),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type DamageClaim = z.output<typeof damageClaimRecordSchema>;

// ---------------- Condition Worsening Comparison ----------------

const CONDITION_RANK: Readonly<Record<ChecklistCondition, number | null>> = {
  ok: 0,
  worn: 1,
  damaged: 2,
  missing: 3,
  na: null,
};

export interface ReportComparisonRow {
  readonly checklistItemId: string;
  readonly handoffCondition?: ChecklistCondition;
  readonly returnCondition?: ChecklistCondition;
  readonly worsened: boolean;
  readonly photoPairs: readonly { readonly handoffPhotoId?: string; readonly returnPhotoId?: string }[];
}

/** Pure deterministic comparison of handoff vs return checklists (ok < worn < damaged < missing). */
export function compareHandoffAndReturnChecklists(
  handoffChecklist: readonly ChecklistItem[],
  returnChecklist: readonly ChecklistItem[],
): { readonly rows: readonly ReportComparisonRow[]; readonly worsenedItemIds: readonly string[] } {
  const hMap = new Map<string, ChecklistItem>();
  for (const item of handoffChecklist) hMap.set(item.id, item);
  const rMap = new Map<string, ChecklistItem>();
  for (const item of returnChecklist) rMap.set(item.id, item);

  const ids = [...new Set([...hMap.keys(), ...rMap.keys()])].sort();
  const rows: ReportComparisonRow[] = [];
  const worsenedItemIds: string[] = [];

  for (const id of ids) {
    const h = hMap.get(id);
    const r = rMap.get(id);
    const hRank = h ? CONDITION_RANK[h.condition] : null;
    const rRank = r ? CONDITION_RANK[r.condition] : null;
    const worsened = hRank !== null && rRank !== null && rRank > hRank;
    if (worsened) worsenedItemIds.push(id);

    const hPhotos = h?.photoIds ?? [];
    const rPhotos = r?.photoIds ?? [];
    const maxLen = Math.max(hPhotos.length, rPhotos.length);
    const photoPairs: Array<{ readonly handoffPhotoId?: string; readonly returnPhotoId?: string }> = [];
    for (let i = 0; i < maxLen; i++) {
      photoPairs.push({
        ...(hPhotos[i] ? { handoffPhotoId: hPhotos[i] } : {}),
        ...(rPhotos[i] ? { returnPhotoId: rPhotos[i] } : {}),
      });
    }
    rows.push({
      checklistItemId: id,
      ...(h ? { handoffCondition: h.condition } : {}),
      ...(r ? { returnCondition: r.condition } : {}),
      worsened,
      photoPairs,
    });
  }
  return { rows, worsenedItemIds };
}

// ---------------- Repositories (single-quoted literal type strings) ----------------

export const rentalDamageClaimRepo = defineRepo({
  type: 'rentals.damage_claim',
  schema: damageClaimRecordSchema,
  indexes: {
    reservationId: (c) => c.reservationId,
    ownerId: (c) => c.ownerId,
    renterId: (c) => c.renterId,
    state: (c) => c.state,
  },
});

export const rentalDamageQuarantineRepo = defineRepo({
  type: 'rentals.damage_quarantine',
  schema: intakeQuarantineSchema,
  indexes: {
    at: (q) => q.refusedAt,
  },
});

// ---------------- Events Produced (F05.S02.M03) ----------------

export const rentalDamageClaimedEvent = defineEvent(
  'rentals.damage.claimed',
  1,
  'P2',
  z.strictObject({
    claimId: uuidv7String(),
    reservationId: uuidv7String(),
    ownerId: actorDidSchema,
    renterId: actorDidSchema,
    kind: damageKindSchema,
    totalClaimed: positiveMoneySchema,
    claimCid: cidSchema,
    respondBy: timestamp(),
  }),
);

export const rentalDamageResolvedEvent = defineEvent(
  'rentals.damage.resolved',
  1,
  'P2',
  z.strictObject({
    claimId: uuidv7String(),
    reservationId: uuidv7String(),
    ownerId: actorDidSchema,
    renterId: actorDidSchema,
    kind: damageKindSchema,
    outcome: damageOutcomeSchema,
    disputeResolution: z
      .enum(['no_fault_close', 'refund_claimed', 'return_agreed', 'enforcement_referral', 'lapsed'])
      .optional(),
    agreedAmount: nonNegativeMoneySchema.optional(),
    disputeCaseId: uuidAnySchema.optional(),
  }),
);

export { checklistConditionSchema };
