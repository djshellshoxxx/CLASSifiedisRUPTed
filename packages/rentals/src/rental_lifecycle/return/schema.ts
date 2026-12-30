// F05.S02.M02 Rental return — schemas, repos, events, state machine, late-fee & effective return time math.
import {
  defineEvent,
  defineMachine,
  defineRepo,
  intakeQuarantineSchema,
  parseIso,
  timestamp,
  uuidv7String,
  z,
} from '@classrup/kernel';
import {
  CLOCK_SKEW_MS,
  MINUTE_MS,
  RECEIPT_BOUND_MS,
  actorDidSchema,
  boundedPlainNote,
  checklistItemSchema,
  cidSchema,
  computeObjectCid,
  defineRentalsErrors,
  lateFeeTermsSchema,
  moneyWireFromBigInt,
  moneyWireToBigInt,
  nonNegativeMoneySchema,
  photoRefSchema,
  syncStateMapSchema,
  uuidAnySchema,
  type LateFeeTerms,
  type MoneyWire,
} from '../../rental_catalog/availability/index.ts';

export const RETURN_MODULE = 'F05.S02.M02' as const;

export const RETURN_REPORT_SCHEMA = 'classrup.rentals.return_report/v1' as const;
export const RETURN_ATTESTATION_SCHEMA = 'classrup.rentals.return_attestation/v1' as const;
export const OWNER_RECEIPT_SCHEMA = 'classrup.rentals.owner_receipt/v1' as const;
export const LATE_FEE_ADJUSTMENT_SCHEMA = 'classrup.rentals.late_fee_adjustment/v1' as const;
export const RETURN_WAIVER_SCHEMA = 'classrup.rentals.return_waiver/v1' as const;
export const NOT_RETURNED_DECLARATION_SCHEMA = 'classrup.rentals.not_returned_declaration/v1' as const;
export const RETURN_RENEGOTIATION_SCHEMA = 'classrup.rentals.return_renegotiation/v1' as const;
export const RENTAL_COMPLETION_SCHEMA = 'classrup.rentals.rental_completion/v1' as const;

export const RETURN_INBOUND_STATEMENT_TYPES = [
  RETURN_REPORT_SCHEMA,
  RETURN_ATTESTATION_SCHEMA,
  OWNER_RECEIPT_SCHEMA,
  LATE_FEE_ADJUSTMENT_SCHEMA,
  RETURN_WAIVER_SCHEMA,
  NOT_RETURNED_DECLARATION_SCHEMA,
  RETURN_RENEGOTIATION_SCHEMA,
  RENTAL_COMPLETION_SCHEMA,
] as const;

export const rentalsReturnErrors = defineRentalsErrors({
  RENTALS_FEE_ADJUST_INVALID: { status: 422, retryable: false },
});

export const returnStateSchema = z.enum([
  'due',
  'overdue',
  'awaiting_owner',
  'renter_reported_unconfirmed',
  'contested',
  'attested',
  'completion_pending',
  'frozen',
  'closed',
]);
export type ReturnState = z.output<typeof returnStateSchema>;

export const receiptVerdictSchema = z.enum(['received', 'not_received', 'differs']);
export type ReceiptVerdict = z.output<typeof receiptVerdictSchema>;

export const attestedBySchema = z.enum(['both', 'owner_only', 'owner_differs']);
export type AttestedBy = z.output<typeof attestedBySchema>;

export const conditionVerdictSchema = z.enum(['matches_handoff', 'differences_noted']);
export type ConditionVerdict = z.output<typeof conditionVerdictSchema>;

export const completionKindSchema = z.enum(['rental_completion', 'return_attestation']);
export type CompletionKind = z.output<typeof completionKindSchema>;

export const closeReasonSchema = z.enum([
  'completed',
  'deposit_unsettled',
  'not_returned',
  'owner_silent',
  'unresolved',
]);
export type CloseReason = z.output<typeof closeReasonSchema>;

export const deliveryLabelSchema = z.enum([
  'not_yet_delivered',
  'relay_received',
  'owner_responded',
]);
export type DeliveryLabel = z.output<typeof deliveryLabelSchema>;

export const rentalReturnMachine = defineMachine({
  initial: 'due',
  terminal: ['closed'],
  transitions: [
    { from: 'due', on: 'overdue', to: 'overdue' },
    { from: 'due', on: 'report', to: 'awaiting_owner' },
    { from: 'due', on: 'record_received', to: 'attested' },
    { from: 'overdue', on: 'report', to: 'awaiting_owner' },
    { from: 'overdue', on: 'record_received', to: 'attested' },
    { from: 'overdue', on: 'not_returned_close', to: 'closed' },
    { from: 'awaiting_owner', on: 'attest', to: 'attested' },
    { from: 'awaiting_owner', on: 'contest_differs', to: 'attested' },
    { from: 'awaiting_owner', on: 'contest_not_received', to: 'contested' },
    { from: 'awaiting_owner', on: 'owner_silent', to: 'renter_reported_unconfirmed' },
    { from: 'awaiting_owner', on: 'freeze', to: 'frozen' },
    { from: 'renter_reported_unconfirmed', on: 'attest', to: 'attested' },
    { from: 'renter_reported_unconfirmed', on: 'contest_not_received', to: 'contested' },
    { from: 'renter_reported_unconfirmed', on: 'close_owner_silent', to: 'closed' },
    { from: 'renter_reported_unconfirmed', on: 'freeze', to: 'frozen' },
    { from: 'contested', on: 'record_received', to: 'attested' },
    { from: 'contested', on: 'not_returned_close', to: 'closed' },
    { from: 'attested', on: 'offer_completion', to: 'completion_pending' },
    { from: 'attested', on: 'freeze', to: 'frozen' },
    { from: 'completion_pending', on: 'complete', to: 'closed' },
    { from: 'frozen', on: 'renegotiate_attested', to: 'attested' },
    { from: 'frozen', on: 'renegotiate_awaiting', to: 'awaiting_owner' },
    { from: 'frozen', on: 'close_unresolved', to: 'closed' },
  ],
});

export const transportAckSchema = z.strictObject({
  relayId: z.string().min(1).max(256),
  at: timestamp(),
});

export const closureChecksSchema = z.strictObject({
  attested: z.boolean(),
  damageWindowOver: z.boolean(),
  ownerWaivedDamage: z.boolean(),
  noOpenDamageClaim: z.boolean(),
  depositSettled: z.boolean(),
});
export type ClosureChecks = z.output<typeof closureChecksSchema>;

export const completionSignatureSchema = z.strictObject({
  did: actorDidSchema,
  statementCid: cidSchema,
  closedAtClaim: timestamp(),
});

export const returnPendingRenegotiationSchema = z.strictObject({
  renegotiationCid: cidSchema,
  standingCid: cidSchema.optional(),
  voidCids: z.array(cidSchema).max(10),
  signers: z.array(actorDidSchema).min(1).max(2),
});

export const rentalReturnRecordSchema = z.strictObject({
  id: uuidv7String(),
  tenantId: z.string().min(1).max(128),
  reservationId: uuidv7String(),
  ownerId: actorDidSchema,
  renterId: actorDidSchema,
  handoffReportCid: cidSchema,
  dueAt: timestamp(),
  graceUntil: timestamp(),
  lateFeeTerms: lateFeeTermsSchema,
  checklist: z.array(checklistItemSchema).max(30).default([]),
  renterChecklist: z.array(checklistItemSchema).max(30).optional(),
  photos: z.array(photoRefSchema).max(20).default([]),
  notes: boundedPlainNote(1000).optional(),
  reportCid: cidSchema.optional(),
  reportCreatedAt: timestamp().optional(),
  transportAck: transportAckSchema.optional(),
  returnedAtClaim: timestamp().optional(),
  evidenceAt: timestamp().optional(),
  effectiveReturnedAt: timestamp().optional(),
  silenceDeadline: timestamp().optional(),
  receiptCid: cidSchema.optional(),
  receiptVerdict: receiptVerdictSchema.optional(),
  attestationCid: cidSchema.optional(),
  attestedAtClaim: timestamp().optional(),
  returnConditionCid: cidSchema.optional(),
  attestedBy: attestedBySchema.optional(),
  conflictingReportCid: cidSchema.optional(),
  conditionVerdict: conditionVerdictSchema.optional(),
  lateMinutes: z.int().min(0).default(0),
  lateFee: nonNegativeMoneySchema,
  lateFeeAdjustedByOwner: z.boolean().default(false),
  lateFeeDealId: uuidAnySchema.optional(),
  dealCancelPending: z.boolean().optional(),
  damageWindowEndsAt: timestamp().optional(),
  waiverCid: cidSchema.optional(),
  declarationCid: cidSchema.optional(),
  openDamageClaimIds: z.array(uuidv7String()).max(10).default([]),
  depositPending: z.boolean().default(false),
  overdueEmitted: z.boolean().default(false),
  overdueDetectedAt: timestamp().optional(),
  closureChecks: closureChecksSchema,
  completionCid: cidSchema.optional(),
  completionKind: completionKindSchema.optional(),
  completionSignatures: z.array(completionSignatureSchema).max(2).default([]),
  completionOfferedAt: timestamp().optional(),
  closeReason: closeReasonSchema.optional(),
  closedAt: timestamp().optional(),
  frozenFrom: z.enum(['awaiting_owner', 'renter_reported_unconfirmed', 'attested']).optional(),
  frozenAt: timestamp().optional(),
  pendingRenegotiation: returnPendingRenegotiationSchema.optional(),
  state: returnStateSchema,
  notificationsSuppressed: z.boolean().optional(),
  syncState: syncStateMapSchema.default({}),
  revision: z.int().min(1),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type RentalReturn = z.output<typeof rentalReturnRecordSchema>;

// ---------------- Repositories (single-quoted literal type strings) ----------------

export const rentalReturnRepo = defineRepo({
  type: 'rentals.return',
  schema: rentalReturnRecordSchema,
  indexes: {
    reservationId: (r) => r.reservationId,
    state: (r) => r.state,
    ownerId: (r) => r.ownerId,
    renterId: (r) => r.renterId,
  },
});

export const rentalReturnQuarantineRepo = defineRepo({
  type: 'rentals.return_quarantine',
  schema: intakeQuarantineSchema,
  indexes: {
    at: (q) => q.refusedAt,
  },
});

// ---------------- Events Produced (F05.S02.M02) ----------------

export const rentalReturnAttestedEvent = defineEvent(
  'rentals.return.attested',
  1,
  'P2',
  z.strictObject({
    returnId: uuidv7String(),
    reservationId: uuidv7String(),
    ownerId: actorDidSchema,
    renterId: actorDidSchema,
    reportCid: cidSchema.optional(),
    returnConditionCid: cidSchema,
    attestationCid: cidSchema,
    attestedAtClaim: timestamp(),
    effectiveReturnedAt: timestamp(),
    attestedBy: attestedBySchema,
    conditionVerdict: conditionVerdictSchema,
    conflictingReportCid: cidSchema.optional(),
    lateMinutes: z.int().min(0),
    lateFee: nonNegativeMoneySchema,
  }),
);

export const rentalOverdueEvent = defineEvent(
  'rentals.rental.overdue',
  1,
  'P2',
  z.strictObject({
    reservationId: uuidv7String(),
    returnId: uuidv7String(),
    ownerId: actorDidSchema,
    renterId: actorDidSchema,
    dueAt: timestamp(),
    graceUntil: timestamp(),
    detectedAt: timestamp(),
  }),
);

export const rentalClosedEvent = defineEvent(
  'rentals.rental.closed',
  1,
  'P2',
  z.strictObject({
    contextId: uuidv7String(),
    reservationId: uuidv7String(),
    returnId: uuidv7String(),
    completionCid: cidSchema.optional(),
    completionKind: completionKindSchema.optional(),
    oneSided: z.boolean(),
    parties: z
      .array(z.strictObject({ did: actorDidSchema, role: z.enum(['owner', 'renter']) }))
      .length(2),
    ownerId: actorDidSchema,
    renterId: actorDidSchema,
    closedAt: timestamp(),
    reason: closeReasonSchema,
  }),
);

// ---------------- Pure Late-Fee & Evidence-Bounded Time Math ----------------

/**
 * Compute evidence-bounded effectiveReturnedAt:
 * returnedAtClaim is honored iff `evidenceAt - 72h <= returnedAtClaim <= evidenceAt + 5m`, else evidenceAt.
 */
export function computeEffectiveReturnedAt(
  returnedAtClaimIso: string | undefined,
  evidenceAtIso: string,
): string {
  if (!returnedAtClaimIso) return evidenceAtIso;
  const claimMs = parseIso(returnedAtClaimIso);
  const evMs = parseIso(evidenceAtIso);
  if (!Number.isFinite(claimMs) || !Number.isFinite(evMs)) return evidenceAtIso;
  if (claimMs >= evMs - RECEIPT_BOUND_MS && claimMs <= evMs + CLOCK_SKEW_MS) {
    return returnedAtClaimIso;
  }
  return evidenceAtIso;
}

/**
 * Compute exact integer minor-unit late fee:
 * `lateMinutes = max(0, ceil((effectiveReturnedAt - graceUntil) / 60_000))`
 * `lateFee = min(capAmount, ceil(lateMinutes / 60) * ratePerHour)`.
 */
export function computeLateFee(
  graceUntilIso: string,
  effectiveReturnedAtIso: string,
  terms: LateFeeTerms,
): { readonly lateMinutes: number; readonly lateFee: MoneyWire } {
  const graceMs = parseIso(graceUntilIso);
  const retMs = parseIso(effectiveReturnedAtIso);
  const currency = terms.ratePerHour.currency;
  if (!Number.isFinite(graceMs) || !Number.isFinite(retMs) || retMs <= graceMs) {
    return { lateMinutes: 0, lateFee: { amount: '0', currency } };
  }
  const lateMs = retMs - graceMs;
  const lateMinutes = Math.ceil(lateMs / MINUTE_MS);
  const billableHours = (BigInt(lateMinutes) + 59n) / 60n;
  const rateMinor = moneyWireToBigInt(terms.ratePerHour);
  const capMinor = moneyWireToBigInt(terms.capAmount);
  if (!rateMinor.ok || !capMinor.ok) {
    return { lateMinutes, lateFee: { amount: '0', currency } };
  }
  const raw = billableHours * rateMinor.value;
  const capped = raw > capMinor.value ? capMinor.value : raw;
  const wired = moneyWireFromBigInt(capped, currency);
  return {
    lateMinutes,
    lateFee: wired.ok ? wired.value : { amount: '0', currency },
  };
}

/** Deterministic completionCid = sha256(JCS({ reservationId, handoffReportCid, returnConditionCid, attestationCid })). */
export function computeRentalCompletionCid(input: {
  readonly reservationId: string;
  readonly handoffReportCid: string;
  readonly returnConditionCid: string;
  readonly attestationCid: string;
}): string {
  return computeObjectCid({
    reservationId: input.reservationId,
    handoffReportCid: input.handoffReportCid,
    returnConditionCid: input.returnConditionCid,
    attestationCid: input.attestationCid,
  });
}
