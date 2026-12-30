// F05.S01.M01 Rental availability — schemas, repos, events, state machine, and statement allowlist.
import {
  defineEvent,
  defineMachine,
  defineRepo,
  intakeQuarantineSchema,
  timestamp,
  uuidv7String,
  z,
} from '@classrup/kernel';
import { storedStatementEnvelopeSchema } from '@classrup/commerce';
import {
  ISO_DATE_RE,
  MAX_DECLARED_VALUE_MINOR,
  actorDidSchema,
  boundedPlainNote,
  checklistTemplateItemSchema,
  cidSchema,
  computeObjectCid,
  defineRentalsErrors,
  moneyWireToBigInt,
  nonNegativeMoneySchema,
  positiveMoneySchema,
  syncStateMapSchema,
  uuidAnySchema,
  type MoneyWire,
} from './common.ts';

export const AVAILABILITY_MODULE = 'F05.S01.M01' as const;

export const RENTAL_OFFERING_SCHEMA = 'classrup.rentals.offering/v1' as const;
export const RENTAL_BUSY_BLOCKS_SCHEMA = 'classrup.rentals.busy_blocks/v1' as const;
export const RENTAL_REQUEST_SCHEMA = 'classrup.rentals.rental_request/v1' as const;
export const RENTAL_CONFIRMATION_SCHEMA = 'classrup.rentals.rental_confirmation/v1' as const;
export const RENTAL_CANCELLATION_SCHEMA = 'classrup.rentals.rental_cancellation/v1' as const;
export const RENTAL_RESERVATION_FROZEN_SCHEMA = 'classrup.rentals.reservation_frozen/v1' as const;
export const RENTAL_RESERVATION_RENEGOTIATION_SCHEMA = 'classrup.rentals.reservation_renegotiation/v1' as const;

export const AVAILABILITY_INBOUND_STATEMENT_TYPES = [
  RENTAL_OFFERING_SCHEMA,
  RENTAL_BUSY_BLOCKS_SCHEMA,
  RENTAL_REQUEST_SCHEMA,
  RENTAL_CONFIRMATION_SCHEMA,
  RENTAL_CANCELLATION_SCHEMA,
  RENTAL_RESERVATION_FROZEN_SCHEMA,
  RENTAL_RESERVATION_RENEGOTIATION_SCHEMA,
] as const;

export const RESERVATION_REQUEST_CONSENT_KEY = 'consent.rentals.reservation.request.v1' as const;
export const RESERVATION_CONFIRM_CONSENT_KEY = 'consent.rentals.reservation.confirm.v1' as const;
export const RESERVATION_REQUEST_CONSENT_TEXT =
  'I request this rental on the exact rates, late-fee, cancellation, and declared-value terms shown. Payments happen directly between parties; ClassRup never holds funds.';
export const RESERVATION_CONFIRM_CONSENT_TEXT =
  'I confirm this rental reservation on the exact terms signed in the renter request.';

export const rentalsAvailabilityErrors = defineRentalsErrors({
  RENTALS_STATEMENT_INVALID: { status: 422, retryable: false },
  RENTALS_OFFERING_UNAVAILABLE: { status: 409, retryable: false },
  RENTALS_BLACKOUT: { status: 409, retryable: false },
  RENTALS_INTERVAL_CONFLICT: { status: 409, retryable: false },
  RENTALS_REQUEST_LIMIT: { status: 409, retryable: false },
  RENTALS_TZ_UNKNOWN: { status: 422, retryable: false },
  RENTALS_TERMS_CHANGED: { status: 409, retryable: false },
  RENTALS_PUBLISH_CONSENT_REQUIRED: { status: 409, retryable: false },
});

export const lateFeeTermsSchema = z.strictObject({
  graceMinutes: z.int().min(0).max(1440).default(60),
  ratePerHour: positiveMoneySchema,
  capAmount: positiveMoneySchema,
});
export type LateFeeTerms = z.output<typeof lateFeeTermsSchema>;

export const cancellationPolicySchema = z.strictObject({
  freeUntilHours: z.int().min(0).max(720),
  fee: nonNegativeMoneySchema,
});
export type CancellationPolicy = z.output<typeof cancellationPolicySchema>;

export const offeringStatusSchema = z.enum(['draft', 'active', 'paused', 'archived']);
export type OfferingStatus = z.output<typeof offeringStatusSchema>;

export const offeringWithdrawReasonSchema = z.enum(['paused', 'archived', 'listing_unavailable']);
export type OfferingWithdrawReason = z.output<typeof offeringWithdrawReasonSchema>;

export const rateUnitSchema = z.enum(['hour', 'day']);
export type RateUnit = z.output<typeof rateUnitSchema>;

export const reservationStatusSchema = z.enum([
  'requested',
  'lapsed',
  'declined',
  'confirmed',
  'frozen',
  'handoff_pending',
  'in_use',
  'overdue',
  'returned',
  'closed',
  'cancelled',
]);
export type ReservationStatus = z.output<typeof reservationStatusSchema>;

export const reservationFrozenReasonSchema = z.enum([
  'fork',
  'equivocation',
  'late_confirmation',
  'consent_conflict',
]);
export type ReservationFrozenReason = z.output<typeof reservationFrozenReasonSchema>;

export const reservationCancelReasonSchema = z.enum([
  'renter',
  'owner',
  'declined',
  'expired',
  'no_handoff',
  'conflict',
  'offering_unavailable',
  'blocked',
]);
export type ReservationCancelReason = z.output<typeof reservationCancelReasonSchema>;

/** Outbound wire cancellation reasons (NEVER 'blocked' per V10 & N7). */
export const wireCancelReasonSchema = z.enum([
  'renter',
  'owner',
  'declined',
  'expired',
  'no_handoff',
  'conflict',
  'offering_unavailable',
]);
export type WireCancelReason = z.output<typeof wireCancelReasonSchema>;

export const rentalReservationMachine = defineMachine({
  initial: 'requested',
  terminal: ['closed', 'cancelled'],
  transitions: [
    { from: 'requested', on: 'confirm', to: 'confirmed' },
    { from: 'requested', on: 'decline', to: 'declined' },
    { from: 'requested', on: 'cancel', to: 'cancelled' },
    { from: 'requested', on: 'lapse', to: 'lapsed' },
    { from: 'requested', on: 'freeze', to: 'frozen' },
    { from: 'lapsed', on: 'late_confirmation', to: 'frozen' },
    { from: 'lapsed', on: 'decline', to: 'declined' },
    { from: 'lapsed', on: 'cancel', to: 'cancelled' },
    { from: 'declined', on: 'settle_cancel', to: 'cancelled' },
    { from: 'declined', on: 'equivocation', to: 'frozen' },
    { from: 'confirmed', on: 'freeze', to: 'frozen' },
    { from: 'confirmed', on: 'cancel', to: 'cancelled' },
    { from: 'confirmed', on: 'handoff_window_passed', to: 'handoff_pending' },
    { from: 'confirmed', on: 'handoff_attested', to: 'in_use' },
    { from: 'frozen', on: 'renegotiate', to: 'confirmed' },
    { from: 'frozen', on: 'cancel', to: 'cancelled' },
    { from: 'handoff_pending', on: 'handoff_attested', to: 'in_use' },
    { from: 'handoff_pending', on: 'cancel', to: 'cancelled' },
    { from: 'handoff_pending', on: 'freeze', to: 'frozen' },
    { from: 'in_use', on: 'overdue', to: 'overdue' },
    { from: 'in_use', on: 'return_attested', to: 'returned' },
    { from: 'in_use', on: 'closed_without_return', to: 'closed' },
    { from: 'overdue', on: 'return_attested', to: 'returned' },
    { from: 'overdue', on: 'closed_without_return', to: 'closed' },
    { from: 'returned', on: 'closed', to: 'closed' },
  ],
});

export const rentalOfferingRecordSchema = z.strictObject({
  id: uuidv7String(),
  tenantId: z.string().min(1).max(128),
  ownerId: actorDidSchema,
  listingId: uuidv7String(),
  hourlyRate: positiveMoneySchema.optional(),
  dailyRate: positiveMoneySchema.optional(),
  quantity: z.int().min(1).max(20),
  minDurationMinutes: z.int().min(60).max(1440),
  maxDurationDays: z.int().min(1).max(90),
  bufferBeforeMinutes: z.int().min(0).max(1440),
  bufferAfterMinutes: z.int().min(0).max(1440),
  leadTimeMinutes: z.int().min(0).max(43200),
  horizonDays: z.int().min(1).max(365),
  timeZone: z.string().min(1).max(100),
  blackoutDates: z.array(z.string().regex(ISO_DATE_RE)).max(100),
  lateFee: lateFeeTermsSchema,
  cancellationPolicy: cancellationPolicySchema,
  declaredValue: positiveMoneySchema,
  checklistTemplate: z.array(checklistTemplateItemSchema).min(1).max(30),
  autoConfirm: z.boolean(),
  pickupAreaCell: z.string().min(4).max(5),
  status: offeringStatusSchema,
  withdrawReason: offeringWithdrawReasonSchema.optional(),
  projectionCid: cidSchema.optional(),
  isForeignProjection: z.boolean().default(false),
  syncState: syncStateMapSchema.default({}),
  revision: z.int().min(1),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type RentalOffering = z.output<typeof rentalOfferingRecordSchema>;

export const pendingRenegotiationSchema = z.strictObject({
  renegotiationCid: cidSchema,
  kind: z.enum(['new_terms', 'accept_late_confirmation']),
  proposerId: actorDidSchema,
  startsAt: timestamp().optional(),
  endsAt: timestamp().optional(),
  units: z.int().min(1).max(20).optional(),
  confirmationCid: cidSchema.optional(),
  signers: z.array(actorDidSchema).min(1).max(2),
});
export type PendingRenegotiation = z.output<typeof pendingRenegotiationSchema>;

export const rentalReservationRecordSchema = z.strictObject({
  id: uuidv7String(),
  tenantId: z.string().min(1).max(128),
  offeringId: uuidv7String(),
  offeringRevision: z.int().min(1),
  projectionCid: cidSchema,
  renterId: actorDidSchema,
  ownerId: actorDidSchema,
  startsAt: timestamp(),
  endsAt: timestamp(),
  occupiedFrom: timestamp(),
  occupiedUntil: timestamp(),
  bufferBeforeMinutes: z.int().min(0).max(1440),
  bufferAfterMinutes: z.int().min(0).max(1440),
  leadTimeMinutes: z.int().min(0).max(43200),
  units: z.int().min(1).max(20),
  rateUnit: rateUnitSchema,
  rent: positiveMoneySchema,
  lateFeeTerms: lateFeeTermsSchema,
  cancellationPolicy: cancellationPolicySchema,
  declaredValue: positiveMoneySchema,
  checklistTemplate: z.array(checklistTemplateItemSchema).min(1).max(30),
  note: boundedPlainNote(500).optional(),
  expiresAt: timestamp(),
  status: reservationStatusSchema,
  frozenReason: reservationFrozenReasonSchema.optional(),
  cancelReason: reservationCancelReasonSchema.optional(),
  cancelledBy: actorDidSchema.optional(),
  requestCid: cidSchema,
  requestConsentCid: cidSchema,
  confirmationCid: cidSchema.optional(),
  confirmConsentCid: cidSchema.optional(),
  declineCid: cidSchema.optional(),
  cancellationCid: cidSchema.optional(),
  consentRevocationId: z.string().min(1).max(128).optional(),
  dealId: uuidAnySchema.optional(),
  feeDealId: uuidAnySchema.optional(),
  dealCancelPending: z.boolean().optional(),
  pendingRenegotiation: pendingRenegotiationSchema.optional(),
  renegotiationHistory: z.array(cidSchema).max(50).default([]),
  notificationsSuppressed: z.boolean().optional(),
  syncState: syncStateMapSchema.default({}),
  revision: z.int().min(1),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type RentalReservation = z.output<typeof rentalReservationRecordSchema>;

export const busyBlockSchema = z.strictObject({
  fromUtc: timestamp(),
  untilUtc: timestamp(),
  units: z.int().min(1).max(20),
});

export const busySummaryRecordSchema = z.strictObject({
  id: z.string().min(1).max(128),
  offeringId: uuidv7String(),
  ownerId: actorDidSchema,
  fromUtc: timestamp(),
  toUtc: timestamp(),
  blocks: z.array(busyBlockSchema).max(500),
  summaryCid: cidSchema,
  asOf: timestamp(),
  expiresAt: timestamp(),
  source: z.enum(['own', 'signed_summary']),
});
export type BusySummaryRecord = z.output<typeof busySummaryRecordSchema>;

export const rentalStatementRecordSchema = z.strictObject({
  cid: cidSchema,
  subjectId: z.string().min(1).max(128),
  type: z.string().min(1).max(160),
  author: actorDidSchema,
  seq: z.int().min(1),
  prev: z.string().max(256).nullable(),
  receivedAt: timestamp(),
  envelope: storedStatementEnvelopeSchema,
});
export type RentalStatementRecord = z.output<typeof rentalStatementRecordSchema>;

// ---------------- Repositories (single-quoted literal type strings for IOX-5) ----------------

export const rentalOfferingRepo = defineRepo({
  type: 'rentals.offering',
  schema: rentalOfferingRecordSchema,
  indexes: {
    ownerId: (o) => o.ownerId,
    listingId: (o) => o.listingId,
    status: (o) => o.status,
  },
});

export const rentalReservationRepo = defineRepo({
  type: 'rentals.reservation',
  schema: rentalReservationRecordSchema,
  indexes: {
    offeringId: (r) => r.offeringId,
    status: (r) => r.status,
    renterId: (r) => r.renterId,
    ownerId: (r) => r.ownerId,
  },
});

export const rentalBusySummaryRepo = defineRepo({
  type: 'rentals.busy_summary',
  schema: busySummaryRecordSchema,
  indexes: {
    offeringId: (b) => b.offeringId,
    expiresAt: (b) => b.expiresAt,
  },
});

export const rentalStatementRepo = defineRepo({
  type: 'rentals.statement',
  schema: rentalStatementRecordSchema,
  indexes: {
    subjectId: (s) => s.subjectId,
    type: (s) => s.type,
    author: (s) => s.author,
  },
});

export const rentalAvailabilityQuarantineRepo = defineRepo({
  type: 'rentals.availability_quarantine',
  schema: intakeQuarantineSchema,
  indexes: {
    at: (q) => q.refusedAt,
  },
});

// ---------------- Events Produced (F05.S01.M01) ----------------

export const rentalReservationRequestedEvent = defineEvent(
  'rentals.reservation.requested',
  1,
  'P2',
  z.strictObject({
    reservationId: uuidv7String(),
    offeringId: uuidv7String(),
    renterId: actorDidSchema,
    ownerId: actorDidSchema,
    startsAt: timestamp(),
    endsAt: timestamp(),
    units: z.int().min(1).max(20),
    expiresAt: timestamp(),
    requestCid: cidSchema,
  }),
);

export const rentalReservationConfirmedEvent = defineEvent(
  'rentals.reservation.confirmed',
  1,
  'P2',
  z.strictObject({
    reservationId: uuidv7String(),
    offeringId: uuidv7String(),
    renterId: actorDidSchema,
    ownerId: actorDidSchema,
    parties: z
      .array(z.strictObject({ did: actorDidSchema, role: z.enum(['owner', 'renter']) }))
      .length(2),
    startsAt: timestamp(),
    endsAt: timestamp(),
    occupiedFrom: timestamp(),
    occupiedUntil: timestamp(),
    rent: positiveMoneySchema,
    lateFeeTerms: lateFeeTermsSchema,
    cancellationPolicy: cancellationPolicySchema,
    declaredValue: positiveMoneySchema,
    checklistTemplate: z.array(checklistTemplateItemSchema).min(1).max(30),
    requestCid: cidSchema,
    confirmationCid: cidSchema,
  }),
);

export const rentalReservationCancelledEvent = defineEvent(
  'rentals.reservation.cancelled',
  1,
  'P2',
  z.strictObject({
    reservationId: uuidv7String(),
    ownerId: actorDidSchema,
    renterId: actorDidSchema,
    cancelledBy: actorDidSchema,
    reason: reservationCancelReasonSchema,
    freedFrom: timestamp(),
    freedUntil: timestamp(),
    feeDealId: uuidAnySchema.optional(),
  }),
);

export const rentalOfferingPublishedEvent = defineEvent(
  'rentals.offering.published',
  1,
  'P0',
  z.strictObject({
    offeringId: uuidv7String(),
    ownerId: actorDidSchema,
    listingId: uuidv7String(),
    projectionCid: cidSchema,
  }),
);

export const rentalOfferingWithdrawnEvent = defineEvent(
  'rentals.offering.withdrawn',
  1,
  'P0',
  z.strictObject({
    offeringId: uuidv7String(),
    ownerId: actorDidSchema,
    listingId: uuidv7String(),
    projectionCid: cidSchema,
    reason: offeringWithdrawReasonSchema,
  }),
);

// ---------------- P0 Allowlisted Offering Projection ----------------

/** Exact F11.S01.M01 P0 allowlist for classrup.rentals.offering/v1 — zero exact-address or owner-private fields. */
export const offeringProjectionPayloadSchema = z.strictObject({
  offeringId: uuidv7String(),
  ownerId: actorDidSchema,
  listingId: uuidv7String(),
  hourlyRate: positiveMoneySchema.optional(),
  dailyRate: positiveMoneySchema.optional(),
  quantity: z.int().min(1).max(20),
  minDurationMinutes: z.int().min(60).max(1440),
  maxDurationDays: z.int().min(1).max(90),
  bufferBeforeMinutes: z.int().min(0).max(1440),
  bufferAfterMinutes: z.int().min(0).max(1440),
  leadTimeMinutes: z.int().min(0).max(43200),
  horizonDays: z.int().min(1).max(365),
  timeZone: z.string().min(1).max(100),
  blackoutDates: z.array(z.string().regex(ISO_DATE_RE)).max(100),
  lateFee: lateFeeTermsSchema,
  cancellationPolicy: cancellationPolicySchema,
  declaredValue: positiveMoneySchema,
  checklistTemplate: z.array(checklistTemplateItemSchema).min(1).max(30),
  pickupAreaCell: z.string().min(4).max(5),
  revision: z.int().min(1),
});
export type OfferingProjectionPayload = z.output<typeof offeringProjectionPayloadSchema>;

export function buildOfferingProjectionPayload(o: RentalOffering): OfferingProjectionPayload {
  return {
    offeringId: o.id,
    ownerId: o.ownerId,
    listingId: o.listingId,
    ...(o.hourlyRate ? { hourlyRate: o.hourlyRate } : {}),
    ...(o.dailyRate ? { dailyRate: o.dailyRate } : {}),
    quantity: o.quantity,
    minDurationMinutes: o.minDurationMinutes,
    maxDurationDays: o.maxDurationDays,
    bufferBeforeMinutes: o.bufferBeforeMinutes,
    bufferAfterMinutes: o.bufferAfterMinutes,
    leadTimeMinutes: o.leadTimeMinutes,
    horizonDays: o.horizonDays,
    timeZone: o.timeZone,
    blackoutDates: [...o.blackoutDates],
    lateFee: o.lateFee,
    cancellationPolicy: o.cancellationPolicy,
    declaredValue: o.declaredValue,
    checklistTemplate: [...o.checklistTemplate],
    pickupAreaCell: o.pickupAreaCell,
    revision: o.revision,
  };
}

/** Validate offering monetary invariants (V09 + single currency + declared value/cap <= 1e12). */
export function validateOfferingMoneyInvariants(input: {
  readonly hourlyRate?: MoneyWire;
  readonly dailyRate?: MoneyWire;
  readonly lateFee: LateFeeTerms;
  readonly cancellationPolicy: CancellationPolicy;
  readonly declaredValue: MoneyWire;
}): { readonly ok: true; readonly currency: string } | { readonly ok: false; readonly reason: string } {
  if (!input.hourlyRate && !input.dailyRate) {
    return { ok: false, reason: 'missing_rate' };
  }
  const currency = (input.hourlyRate ?? input.dailyRate)!.currency;
  const checkPositive = (w: MoneyWire, maxMinor?: bigint): boolean => {
    if (w.currency !== currency) return false;
    const n = moneyWireToBigInt(w);
    if (!n.ok || n.value <= 0n) return false;
    if (maxMinor !== undefined && n.value > maxMinor) return false;
    return true;
  };
  if (input.hourlyRate && !checkPositive(input.hourlyRate)) return { ok: false, reason: 'invalid_hourly_rate' };
  if (input.dailyRate && !checkPositive(input.dailyRate)) return { ok: false, reason: 'invalid_daily_rate' };
  if (!checkPositive(input.lateFee.ratePerHour)) return { ok: false, reason: 'invalid_late_fee_rate' };
  if (!checkPositive(input.lateFee.capAmount, MAX_DECLARED_VALUE_MINOR)) return { ok: false, reason: 'invalid_late_fee_cap' };
  if (!checkPositive(input.declaredValue, MAX_DECLARED_VALUE_MINOR)) return { ok: false, reason: 'invalid_declared_value' };
  if (input.cancellationPolicy.fee.currency !== currency) return { ok: false, reason: 'currency_mismatch' };
  const feeMinor = moneyWireToBigInt(input.cancellationPolicy.fee);
  if (!feeMinor.ok || feeMinor.value < 0n || feeMinor.value > MAX_DECLARED_VALUE_MINOR) {
    return { ok: false, reason: 'invalid_cancellation_fee' };
  }
  return { ok: true, currency };
}

/** Canonical terms hash bound in renter request & owner confirm consents (SubjectCanonicalizerPort). */
export function computeReservationTermsHash(terms: {
  readonly offeringId: string;
  readonly offeringRevision: number;
  readonly projectionCid: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly units: number;
  readonly rateUnit: RateUnit;
  readonly rent: MoneyWire;
  readonly lateFeeTerms: LateFeeTerms;
  readonly cancellationPolicy: CancellationPolicy;
  readonly declaredValue: MoneyWire;
  readonly expiresAt: string;
}): string {
  return computeObjectCid(terms);
}

/** Check if offering terms still match what the renter bound in a request (V11). */
export function offeringTermsMatchReservation(offering: RentalOffering, res: RentalReservation): boolean {
  if (offering.revision !== res.offeringRevision) return false;
  if (offering.projectionCid && offering.projectionCid !== res.projectionCid) return false;
  if (offering.lateFee.graceMinutes !== res.lateFeeTerms.graceMinutes) return false;
  if (offering.lateFee.ratePerHour.amount !== res.lateFeeTerms.ratePerHour.amount) return false;
  if (offering.lateFee.ratePerHour.currency !== res.lateFeeTerms.ratePerHour.currency) return false;
  if (offering.lateFee.capAmount.amount !== res.lateFeeTerms.capAmount.amount) return false;
  if (offering.lateFee.capAmount.currency !== res.lateFeeTerms.capAmount.currency) return false;
  if (offering.cancellationPolicy.freeUntilHours !== res.cancellationPolicy.freeUntilHours) return false;
  if (offering.cancellationPolicy.fee.amount !== res.cancellationPolicy.fee.amount) return false;
  if (offering.cancellationPolicy.fee.currency !== res.cancellationPolicy.fee.currency) return false;
  if (offering.declaredValue.amount !== res.declaredValue.amount) return false;
  if (offering.declaredValue.currency !== res.declaredValue.currency) return false;
  return true;
}
