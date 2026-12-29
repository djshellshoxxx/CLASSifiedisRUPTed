// F05.S01.M01 Rental availability — offerings, overlap-free reservation calendars,
// bilateral signed booking workflow, renegotiation, and F09 ContextTermsPort.
import {
  appError,
  defineCommand,
  defineEvent,
  defineQuery,
  defineSubscriber,
  err,
  ok,
  parseIso,
  quarantiningIntake,
  receivedFrom,
  timestamp,
  uuidv7String,
  z,
  type Actor,
  type AnyDefinition,
  type AppError,
  type CommandContext,
  type ReadScope,
  type Result,
  type StoredRecord,
  type WriteScope,
} from '@classrup/kernel';
import {
  deriveDealId,
  type ContextTermsPort,
  type DealContextRef,
  type DealObligation,
  type DealParty,
} from '@classrup/commerce';
import {
  AVAILABILITY_INBOUND_STATEMENT_TYPES,
  AVAILABILITY_MODULE,
  RENTAL_BUSY_BLOCKS_SCHEMA,
  RENTAL_CANCELLATION_SCHEMA,
  RENTAL_CONFIRMATION_SCHEMA,
  RENTAL_OFFERING_SCHEMA,
  RENTAL_REQUEST_SCHEMA,
  RENTAL_RESERVATION_FROZEN_SCHEMA,
  RENTAL_RESERVATION_RENEGOTIATION_SCHEMA,
  RESERVATION_CONFIRM_CONSENT_KEY,
  RESERVATION_CONFIRM_CONSENT_TEXT,
  RESERVATION_REQUEST_CONSENT_KEY,
  RESERVATION_REQUEST_CONSENT_TEXT,
  buildOfferingProjectionPayload,
  busyBlockSchema,
  cancellationPolicySchema,
  computeReservationTermsHash,
  lateFeeTermsSchema,
  offeringProjectionPayloadSchema,
  offeringTermsMatchReservation,
  offeringWithdrawReasonSchema,
  rateUnitSchema,
  rentalAvailabilityQuarantineRepo,
  rentalBusySummaryRepo,
  rentalOfferingPublishedEvent,
  rentalOfferingRepo,
  rentalOfferingWithdrawnEvent,
  rentalReservationCancelledEvent,
  rentalReservationConfirmedEvent,
  rentalReservationRepo,
  rentalReservationRequestedEvent,
  rentalStatementRepo,
  rentalsAvailabilityErrors,
  reservationCancelReasonSchema,
  reservationFrozenReasonSchema,
  reservationStatusSchema,
  validateOfferingMoneyInvariants,
  wireCancelReasonSchema,
  type RentalOffering,
  type RentalReservation,
  type ReservationCancelReason,
  type WireCancelReason,
} from './schema.ts';
import {
  CAPACITY_BLOCKING_STATUSES,
  MAX_BUFFER_PLUS_MIN_DURATION_MINUTES,
  MAX_BUSY_BLOCKS,
  MAX_DURATION_DAYS,
  MAX_HORIZON_DAYS,
  buildBusyBlocks,
  computeOccupiedInterval,
  computeRentalRent,
  fitsCapacity,
  hasCapacityExcess,
  isValidIanaTimeZone,
  touchesBlackoutDate,
} from './calendar.ts';
import {
  DAY_MS,
  HOUR_MS,
  ISO_DATE_RE,
  MINUTE_MS,
  RECEIPT_BOUND_MS,
  actorDidSchema,
  assertRentalPublicCell,
  boundedPlainNote,
  buildAndPublishStatement,
  checklistTemplateItemSchema,
  cidSchema,
  computeObjectCid,
  isWithinReceiptBound,
  makeDealParties,
  makeDealRecipients,
  makeRentalEventParties,
  makeSingleObligation,
  moneyWireToBigInt,
  moneyWiresEqual,
  positiveMoneySchema,
  rentalsBaseErrors,
  resolveLocalPrincipal,
  verifyInboundEnvelope,
  type CommsConsentVerifyStatus,
  type RentalsCommonPorts,
  type StoredStatementEnvelope,
  type SyncStateMap,
} from './common.ts';

export * from './common.ts';
export * from './calendar.ts';
export * from './schema.ts';

const MAX_OPEN_REQUESTS_TOTAL = 5;
const MAX_OPEN_REQUESTS_PER_OFFERING = 2;
const REQUEST_EXPIRY_WINDOW_MS = 48 * HOUR_MS;
const RENTER_LAPSE_ALLOWANCE_MS = 24 * HOUR_MS;
const HANDOFF_PENDING_AFTER_MS = 24 * HOUR_MS;
const NO_HANDOFF_AFTER_MS = 96 * HOUR_MS;
const BUSY_SUMMARY_TTL_MS = 24 * HOUR_MS;

const AVAILABILITY_QUARANTINE_CODES: readonly AppError['code'][] = [
  'RENTALS_STATEMENT_INVALID',
  'UNSUPPORTED_SCHEMA_VERSION',
  'RENTALS_INTERVAL_CONFLICT',
  'RENTALS_OFFERING_UNAVAILABLE',
  'RENTALS_BLACKOUT',
  'RENTALS_TERMS_CHANGED',
  'DISCOVERY_PRECISION_FORBIDDEN',
  'EXPIRED',
  'CONFLICT_STATE',
  'VALIDATION_FAILED',
];

// ---------------- Consumed event views ----------------

const handoffAttestedView = defineEvent(
  'rentals.handoff.attested',
  1,
  'P2',
  z.object({
    handoffId: uuidv7String(),
    reservationId: uuidv7String(),
    ownerId: actorDidSchema,
    renterId: actorDidSchema,
    attestedAt: timestamp(),
  }),
);

const rentalOverdueView = defineEvent(
  'rentals.rental.overdue',
  1,
  'P2',
  z.object({
    reservationId: uuidv7String(),
    returnId: uuidv7String(),
    detectedAt: timestamp(),
  }),
);

const returnAttestedView = defineEvent(
  'rentals.return.attested',
  1,
  'P2',
  z.object({
    returnId: uuidv7String(),
    reservationId: uuidv7String(),
    effectiveReturnedAt: timestamp(),
  }),
);

const rentalClosedView = defineEvent(
  'rentals.rental.closed',
  1,
  'P2',
  z.object({
    reservationId: uuidv7String(),
    closedAt: timestamp(),
    reason: z.enum(['completed', 'deposit_unsettled', 'not_returned', 'owner_silent', 'unresolved']),
  }),
);

const listingUnpublishedView = defineEvent(
  'bazaar.listing.unpublished',
  1,
  'P1',
  z.object({ listingId: uuidv7String() }),
);

const blockAddedView = defineEvent(
  'identity.block.added',
  1,
  'P3',
  z.object({ blockerDid: actorDidSchema, blockedDid: actorDidSchema }),
);

const consentRevokedView = defineEvent(
  'comms.consent.revoked',
  1,
  'P2',
  z.object({
    revocationId: z.string().min(1).max(128),
    subjectType: z.string().min(1).max(64),
    subjectRef: z.string().min(1).max(128),
    revokedIds: z.array(z.string().min(1).max(256)).max(100),
    afterCommit: z.boolean().optional(),
  }),
);

const dealCancelledView = defineEvent(
  'commerce.deal.cancelled',
  1,
  'P2',
  z.object({
    dealId: z.string().min(1).max(128),
    contextRef: z.object({ type: z.string(), id: z.string() }).optional(),
  }),
);

const privacyDeletionCompletedView = defineEvent(
  'privacy.deletion.completed',
  1,
  'P2',
  z.object({
    deletedDid: actorDidSchema,
    pseudonymDid: actorDidSchema,
  }),
);

// ---------------- Inbound payload schemas ----------------

const busyBlocksPayloadSchema = z.strictObject({
  offeringId: uuidv7String(),
  ownerId: actorDidSchema,
  fromUtc: timestamp(),
  toUtc: timestamp(),
  blocks: z.array(busyBlockSchema).max(MAX_BUSY_BLOCKS),
  expiresAt: timestamp(),
});

const rentalRequestPayloadSchema = z.strictObject({
  reservationId: uuidv7String(),
  offeringId: uuidv7String(),
  offeringRevision: z.int().min(1),
  projectionCid: cidSchema,
  renterId: actorDidSchema,
  ownerId: actorDidSchema,
  startsAt: timestamp(),
  endsAt: timestamp(),
  units: z.int().min(1).max(20),
  rateUnit: rateUnitSchema,
  rent: positiveMoneySchema,
  lateFeeTerms: lateFeeTermsSchema,
  cancellationPolicy: cancellationPolicySchema,
  declaredValue: positiveMoneySchema,
  expiresAt: timestamp(),
  requestConsentCid: cidSchema,
  note: boundedPlainNote(500).optional(),
});

const rentalConfirmationPayloadSchema = z.strictObject({
  reservationId: uuidv7String(),
  requestCid: cidSchema,
  termsHash: cidSchema,
  confirmConsentCid: cidSchema,
  checklistTemplate: z.array(checklistTemplateItemSchema).min(1).max(30),
});

const rentalCancellationPayloadSchema = z.strictObject({
  reservationId: uuidv7String(),
  requestCid: cidSchema,
  confirmationCid: cidSchema.optional(),
  reason: wireCancelReasonSchema,
});

const reservationFrozenPayloadSchema = z.strictObject({
  reservationId: uuidv7String(),
  requestCid: cidSchema,
  reason: reservationFrozenReasonSchema,
  conflictingCids: z.array(cidSchema).max(20).optional(),
});

const reservationRenegotiationPayloadSchema = z.strictObject({
  reservationId: uuidv7String(),
  kind: z.enum(['new_terms', 'accept_late_confirmation', 'cosign']),
  startsAt: timestamp().optional(),
  endsAt: timestamp().optional(),
  units: z.int().min(1).max(20).optional(),
  confirmationCid: cidSchema.optional(),
  renegotiationCid: cidSchema.optional(),
});

// ---------------- Helpers ----------------

function nextSeqForSubject(tx: ReadScope, subjectId: string, author: string): number {
  const res = tx.repo(rentalStatementRepo).query({ where: { subjectId }, limit: 500 });
  if (!res.ok) return 1;
  let maxSeq = 0;
  for (const row of res.value.items) {
    if (row.data.author === author && row.data.seq > maxSeq) {
      maxSeq = row.data.seq;
    }
  }
  return maxSeq + 1;
}

function lastCidForSubject(tx: ReadScope, subjectId: string, author: string): string | null {
  const res = tx.repo(rentalStatementRepo).query({ where: { subjectId }, limit: 500 });
  if (!res.ok) return null;
  let bestSeq = 0;
  let bestCid: string | null = null;
  for (const row of res.value.items) {
    if (row.data.author === author && row.data.seq > bestSeq) {
      bestSeq = row.data.seq;
      bestCid = row.data.cid;
    }
  }
  return bestCid;
}

function recordStatement(
  tx: WriteScope,
  subjectId: string,
  env: StoredStatementEnvelope,
  nowIso: string,
): Result<void, AppError> {
  const repo = tx.repo(rentalStatementRepo);
  if (repo.get(env.cid)) return ok(undefined);
  const saved = repo.put(
    env.cid,
    {
      cid: env.cid,
      subjectId,
      type: env.type,
      author: env.author,
      seq: env.seq,
      prev: env.prev,
      receivedAt: nowIso,
      envelope: env,
    },
    { expectedRevision: 0 },
  );
  return saved.ok ? ok(undefined) : saved;
}

function allReservationsForOffering(tx: ReadScope, offeringId: string): readonly StoredRecord<RentalReservation>[] {
  const res = tx.repo(rentalReservationRepo).query({ where: { offeringId }, limit: 500 });
  return res.ok ? res.value.items : [];
}

function evaluateReservationExpiryInPlace(
  res: RentalReservation,
  principal: string,
  nowMs: number,
): { readonly nextStatus: RentalReservation['status']; readonly cancelReason?: ReservationCancelReason; readonly changed: boolean } {
  const expiresMs = parseIso(res.expiresAt);
  const startsMs = parseIso(res.startsAt);
  const leadCutoffMs = startsMs - res.leadTimeMinutes * MINUTE_MS;
  const isOwner = res.ownerId === principal;

  if (res.status === 'requested') {
    if (isOwner && nowMs > expiresMs) {
      return { nextStatus: 'declined', cancelReason: 'expired', changed: true };
    }
    const renterLapseMs = Math.min(expiresMs + RENTER_LAPSE_ALLOWANCE_MS, leadCutoffMs);
    if (!isOwner && nowMs >= renterLapseMs) {
      return { nextStatus: 'lapsed', changed: true };
    }
  } else if (res.status === 'lapsed') {
    if (nowMs >= expiresMs + RECEIPT_BOUND_MS) {
      return { nextStatus: 'cancelled', cancelReason: 'expired', changed: true };
    }
  } else if (res.status === 'declined') {
    if (nowMs >= expiresMs + RECEIPT_BOUND_MS) {
      return { nextStatus: 'cancelled', cancelReason: res.cancelReason ?? 'declined', changed: true };
    }
  } else if (res.status === 'frozen') {
    if (nowMs >= leadCutoffMs) {
      return { nextStatus: 'cancelled', cancelReason: 'conflict', changed: true };
    }
  } else if (res.status === 'confirmed') {
    if (nowMs >= startsMs + HANDOFF_PENDING_AFTER_MS) {
      return { nextStatus: 'handoff_pending', changed: true };
    }
  }
  return { nextStatus: res.status, changed: false };
}

function checklistTemplateHasUniqueIds(items: readonly { readonly id: string }[]): boolean {
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
  }
  return true;
}

function validateReservationWindow(
  offering: RentalOffering,
  startsAtIso: string,
  endsAtIso: string,
  nowMs: number,
  checkLeadAndHorizon: boolean,
): Result<{ readonly startMs: number; readonly endMs: number }, AppError> {
  const startMs = parseIso(startsAtIso);
  const endMs = parseIso(endsAtIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'endsAt', code: 'invalid_interval' }] }));
  }
  const durationMs = endMs - startMs;
  if (durationMs < offering.minDurationMinutes * MINUTE_MS) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'endsAt', code: 'below_min_duration' }] }));
  }
  if (durationMs > offering.maxDurationDays * DAY_MS || durationMs > MAX_DURATION_DAYS * DAY_MS) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'endsAt', code: 'above_max_duration' }] }));
  }
  if (checkLeadAndHorizon) {
    if (startMs < nowMs + offering.leadTimeMinutes * MINUTE_MS) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'startsAt', code: 'inside_lead_time' }] }));
    }
    if (startMs > nowMs + Math.min(offering.horizonDays, MAX_HORIZON_DAYS) * DAY_MS) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'startsAt', code: 'beyond_horizon' }] }));
    }
  }
  return ok({ startMs, endMs });
}

function buildReservationTermsPayload(res: RentalReservation) {
  return {
    offeringId: res.offeringId,
    offeringRevision: res.offeringRevision,
    projectionCid: res.projectionCid,
    startsAt: res.startsAt,
    endsAt: res.endsAt,
    units: res.units,
    rateUnit: res.rateUnit,
    rent: res.rent,
    lateFeeTerms: res.lateFeeTerms,
    cancellationPolicy: res.cancellationPolicy,
    declaredValue: res.declaredValue,
    expiresAt: res.expiresAt,
  };
}

// ---------------- ContextTermsPort (F09.S01.M01) ----------------

export function createAvailabilityContextTermsPort(): ContextTermsPort {
  return {
    registeredTypes: () => ['rental_reservation', 'rental_cancellation_fee'],
    openerRole: () => 'payee',
    ownerRole: () => 'payee',
    resolveContext(contextRef: DealContextRef, _contextCid: string, tx?: ReadScope) {
      if (contextRef.type !== 'rental_reservation' && contextRef.type !== 'rental_cancellation_fee') {
        return err(appError('VALIDATION_FAILED'));
      }
      if (!tx) return err(appError('NOT_FOUND'));
      const row = tx.repo(rentalReservationRepo).get(contextRef.id);
      if (!row) return err(appError('NOT_FOUND'));
      return ok({ openerDid: row.data.ownerId, ownerDid: row.data.ownerId });
    },
    verify(
      contextRef: DealContextRef,
      contextCid: string,
      parties: readonly DealParty[],
      obligations: readonly DealObligation[],
      tx?: ReadScope,
    ) {
      if (contextRef.type !== 'rental_reservation' && contextRef.type !== 'rental_cancellation_fee') {
        return err(appError('VALIDATION_FAILED'));
      }
      if (!tx) return err(appError('NOT_FOUND'));
      const row = tx.repo(rentalReservationRepo).get(contextRef.id);
      if (!row) return err(appError('NOT_FOUND'));
      const r = row.data;
      if (obligations.length !== 1) return err(appError('VALIDATION_FAILED'));
      const ob = obligations[0]!;
      const hasOwner = parties.some((p) => p.did === r.ownerId);
      const hasRenter = parties.some((p) => p.did === r.renterId);
      if (!hasOwner || !hasRenter) return err(appError('VALIDATION_FAILED'));
      if (ob.payerId !== r.renterId || ob.payeeId !== r.ownerId) return err(appError('VALIDATION_FAILED'));

      if (contextRef.type === 'rental_reservation') {
        if (contextCid !== r.requestCid) return err(appError('VALIDATION_FAILED'));
        if (ob.purpose !== 'rent' || !moneyWiresEqual(ob.amount, r.rent)) {
          return err(appError('VALIDATION_FAILED'));
        }
        return ok(undefined);
      }
      // rental_cancellation_fee
      if (r.cancellationCid && contextCid !== r.cancellationCid) return err(appError('VALIDATION_FAILED'));
      if (ob.purpose !== 'other' || !moneyWiresEqual(ob.amount, r.cancellationPolicy.fee)) {
        return err(appError('VALIDATION_FAILED'));
      }
      return ok(undefined);
    },
  };
}

// ---------------- Module Options & Definitions ----------------

export type AvailabilityModuleOptions = RentalsCommonPorts;

const createOfferingInput = z.strictObject({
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
  blackoutDates: z.array(z.string().regex(ISO_DATE_RE)).max(100).optional(),
  lateFee: lateFeeTermsSchema,
  cancellationPolicy: cancellationPolicySchema,
  declaredValue: positiveMoneySchema,
  checklistTemplate: z.array(checklistTemplateItemSchema).min(1).max(30),
  autoConfirm: z.boolean(),
  pickupAreaCell: z.string().max(32),
});

const offeringPatchSchema = z.strictObject({
  hourlyRate: positiveMoneySchema.optional(),
  dailyRate: positiveMoneySchema.optional(),
  quantity: z.int().min(1).max(20).optional(),
  minDurationMinutes: z.int().min(60).max(1440).optional(),
  maxDurationDays: z.int().min(1).max(90).optional(),
  bufferBeforeMinutes: z.int().min(0).max(1440).optional(),
  bufferAfterMinutes: z.int().min(0).max(1440).optional(),
  leadTimeMinutes: z.int().min(0).max(43200).optional(),
  horizonDays: z.int().min(1).max(365).optional(),
  timeZone: z.string().min(1).max(100).optional(),
  blackoutDates: z.array(z.string().regex(ISO_DATE_RE)).max(100).optional(),
  lateFee: lateFeeTermsSchema.optional(),
  cancellationPolicy: cancellationPolicySchema.optional(),
  declaredValue: positiveMoneySchema.optional(),
  checklistTemplate: z.array(checklistTemplateItemSchema).min(1).max(30).optional(),
  autoConfirm: z.boolean().optional(),
  pickupAreaCell: z.string().max(32).optional(),
});

const reviseOfferingInput = z.strictObject({
  offeringId: uuidv7String(),
  expectedRevision: z.int().min(1),
  patch: offeringPatchSchema,
});

const publishOfferingInput = z.strictObject({
  offeringId: uuidv7String(),
  expectedRevision: z.int().min(1),
  relayIds: z.array(z.string().min(1).max(256)).max(5).optional(),
});

const withdrawOfferingInput = z.strictObject({
  offeringId: uuidv7String(),
  expectedRevision: z.int().min(1),
  to: z.enum(['paused', 'archived']),
});

const publishBusyInput = z.strictObject({
  offeringId: uuidv7String(),
  fromUtc: timestamp(),
  toUtc: timestamp(),
  relayIds: z.array(z.string().min(1).max(256)).max(5).optional(),
});

const requestReservationInput = z.strictObject({
  offeringId: uuidv7String(),
  offeringRevision: z.int().min(1),
  projectionCid: cidSchema,
  startsAt: timestamp(),
  endsAt: timestamp(),
  units: z.int().min(1).max(20),
  rateUnit: rateUnitSchema,
  note: boundedPlainNote(500).optional(),
});

const confirmReservationInput = z.strictObject({
  reservationId: uuidv7String(),
  expectedRevision: z.int().min(1),
});

const cancelReservationInput = z.strictObject({
  reservationId: uuidv7String(),
  expectedRevision: z.int().min(1),
  reason: reservationCancelReasonSchema,
});

const renegotiateReservationInput = z.strictObject({
  reservationId: uuidv7String(),
  expectedRevision: z.int().min(1),
  kind: z.enum(['new_terms', 'accept_late_confirmation', 'cosign']),
  startsAt: timestamp().optional(),
  endsAt: timestamp().optional(),
  units: z.int().min(1).max(20).optional(),
  renegotiationCid: cidSchema.optional(),
  confirmationCid: cidSchema.optional(),
});

const receiveReservationInput = z.strictObject({
  envelope: z.unknown(),
  via: z.string().min(1).max(256).optional(),
});

const getOfferingInput = z.strictObject({ offeringId: uuidv7String() });

const listBusyInput = z.strictObject({
  offeringId: uuidv7String(),
  fromUtc: timestamp(),
  toUtc: timestamp(),
});

const getReservationInput = z.strictObject({ reservationId: uuidv7String() });

const listMineInput = z.strictObject({
  role: z.enum(['owner', 'renter']).optional(),
  status: reservationStatusSchema.optional(),
  cursor: z.string().max(512).optional(),
  limit: z.int().min(1).max(50).optional(),
});

/** Build all 14 F05.S01.M01 commands & queries plus 9 lifecycle subscribers. */
export function availabilityDefinitions(options: AvailabilityModuleOptions = {}) {
  const me = (actor: Actor) => resolveLocalPrincipal(options, actor);

  function sweepOfferingReservations(ctx: CommandContext, offeringId: string): void {
    const nowMs = ctx.clock.now();
    const nowIso = ctx.clock.iso();
    const principal = me(ctx.actor);
    for (const row of allReservationsForOffering(ctx.tx, offeringId)) {
      const ev = evaluateReservationExpiryInPlace(row.data, principal, nowMs);
      if (!ev.changed) continue;
      const next: RentalReservation = {
        ...row.data,
        status: ev.nextStatus,
        ...(ev.cancelReason ? { cancelReason: ev.cancelReason, cancelledBy: principal } : {}),
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      const saved = ctx.tx.repo(rentalReservationRepo).put(row.id, next, { expectedRevision: row.revision });
      if (!saved.ok) continue;
      if (ev.nextStatus === 'declined' && ev.cancelReason === 'expired') {
        const pub = buildAndPublishStatement(ctx.tx, options, {
          type: RENTAL_CANCELLATION_SCHEMA,
          author: principal,
          createdAt: nowIso,
          seq: nextSeqForSubject(ctx.tx, row.id, principal),
          prev: lastCidForSubject(ctx.tx, row.id, principal),
          payload: {
            reservationId: row.id,
            requestCid: row.data.requestCid,
            reason: 'expired' as WireCancelReason,
          },
          recipients: [row.data.renterId],
        });
        if (pub.ok) recordStatement(ctx.tx, row.id, pub.value.envelope, nowIso);
        ctx.emit(rentalReservationCancelledEvent, {
          aggregate: { type: 'rental_reservation', id: row.id },
          revision: saved.value.revision,
          payload: {
            reservationId: row.id,
            ownerId: row.data.ownerId,
            renterId: row.data.renterId,
            cancelledBy: principal,
            reason: 'expired',
            freedFrom: row.data.occupiedFrom,
            freedUntil: row.data.occupiedUntil,
          },
        });
      } else if (ev.nextStatus === 'cancelled' && ev.cancelReason) {
        ctx.emit(rentalReservationCancelledEvent, {
          aggregate: { type: 'rental_reservation', id: row.id },
          revision: saved.value.revision,
          payload: {
            reservationId: row.id,
            ownerId: row.data.ownerId,
            renterId: row.data.renterId,
            cancelledBy: principal,
            reason: ev.cancelReason,
            freedFrom: row.data.occupiedFrom,
            freedUntil: row.data.occupiedUntil,
          },
        });
      }
    }
  }

  function validateOfferingFields(
    tx: ReadScope,
    fields: {
      readonly hourlyRate?: { readonly amount: string; readonly currency: string };
      readonly dailyRate?: { readonly amount: string; readonly currency: string };
      readonly minDurationMinutes: number;
      readonly bufferBeforeMinutes: number;
      readonly bufferAfterMinutes: number;
      readonly timeZone: string;
      readonly lateFee: z.output<typeof lateFeeTermsSchema>;
      readonly cancellationPolicy: z.output<typeof cancellationPolicySchema>;
      readonly declaredValue: { readonly amount: string; readonly currency: string };
      readonly checklistTemplate: readonly { readonly id: string; readonly label: string }[];
      readonly pickupAreaCell: string;
    },
  ): Result<string, AppError> {
    const cellCheck = assertRentalPublicCell(fields.pickupAreaCell);
    if (!cellCheck.ok) return cellCheck;
    if (!isValidIanaTimeZone(fields.timeZone)) {
      return err(rentalsAvailabilityErrors.make('RENTALS_TZ_UNKNOWN', { fields: [{ path: 'timeZone', code: 'tz_unknown' }] }));
    }
    if (
      fields.bufferBeforeMinutes + fields.bufferAfterMinutes + fields.minDurationMinutes >
      MAX_BUFFER_PLUS_MIN_DURATION_MINUTES
    ) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'bufferAfterMinutes', code: 'buffer_duration_exceeds_max' }] }));
    }
    if (!checklistTemplateHasUniqueIds(fields.checklistTemplate)) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'checklistTemplate', code: 'duplicate_item_id' }] }));
    }
    const moneyCheck = validateOfferingMoneyInvariants(fields);
    if (!moneyCheck.ok) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'declaredValue', code: moneyCheck.reason }] }));
    }
    if (options.currencyPort && !options.currencyPort.isRegisteredCurrency(tx, moneyCheck.currency)) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'currency', code: 'unknown_currency' }] }));
    }
    return ok(cellCheck.value);
  }

  async function checkPublishRelays(
    tx: ReadScope,
    relayIds: readonly string[] | undefined,
  ): Promise<Result<void, AppError>> {
    if (!relayIds || relayIds.length === 0 || !options.privacyConsentPort) return ok(undefined);
    for (const relayId of relayIds) {
      const decision = await options.privacyConsentPort.check(tx, {
        purpose: 'federation_publish',
        relayId,
      });
      if (!decision.ok) return decision;
      if (!decision.value.granted) {
        return err(rentalsAvailabilityErrors.make('RENTALS_PUBLISH_CONSENT_REQUIRED', { params: { relayId } }));
      }
    }
    return ok(undefined);
  }

  function declineOpenRequestsForOffering(
    ctx: CommandContext,
    offering: RentalOffering,
    reason: 'offering_unavailable',
  ): Result<string[], AppError> {
    const declinedIds: string[] = [];
    const nowIso = ctx.clock.iso();
    for (const row of allReservationsForOffering(ctx.tx, offering.id)) {
      if (row.data.status !== 'requested') continue;
      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: RENTAL_CANCELLATION_SCHEMA,
        author: offering.ownerId,
        createdAt: nowIso,
        seq: nextSeqForSubject(ctx.tx, row.id, offering.ownerId),
        prev: lastCidForSubject(ctx.tx, row.id, offering.ownerId),
        payload: {
          reservationId: row.id,
          requestCid: row.data.requestCid,
          reason,
        },
        recipients: [row.data.renterId],
      });
      if (!pub.ok) return pub;
      const rec = recordStatement(ctx.tx, row.id, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;
      const updated: RentalReservation = {
        ...row.data,
        status: 'declined',
        cancelReason: reason,
        cancelledBy: offering.ownerId,
        declineCid: pub.value.cid,
        syncState: { ...row.data.syncState, ...pub.value.syncState },
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      const saved = ctx.tx.repo(rentalReservationRepo).put(row.id, updated, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      declinedIds.push(row.id);
      ctx.emit(rentalReservationCancelledEvent, {
        aggregate: { type: 'rental_reservation', id: row.id },
        revision: saved.value.revision,
        payload: {
          reservationId: row.id,
          ownerId: row.data.ownerId,
          renterId: row.data.renterId,
          cancelledBy: offering.ownerId,
          reason,
          freedFrom: row.data.occupiedFrom,
          freedUntil: row.data.occupiedUntil,
        },
      });
    }
    return ok(declinedIds);
  }

  // ---------------- 1. rentals.offering.create ----------------
  const offeringCreate = defineCommand({
    name: 'rentals.offering.create',
    module: AVAILABILITY_MODULE,
    capability: 'rentals.offering.manage',
    input: createOfferingInput,
    idempotent: true,
    handler(ctx, input) {
      const ownerId = me(ctx.actor);
      const valid = validateOfferingFields(ctx.tx, input);
      if (!valid.ok) return valid;
      const nowIso = ctx.clock.iso();
      const offeringId = ctx.ids.next();
      const record: RentalOffering = {
        id: offeringId,
        tenantId: ctx.tenantId,
        ownerId,
        listingId: input.listingId,
        ...(input.hourlyRate ? { hourlyRate: input.hourlyRate } : {}),
        ...(input.dailyRate ? { dailyRate: input.dailyRate } : {}),
        quantity: input.quantity,
        minDurationMinutes: input.minDurationMinutes,
        maxDurationDays: input.maxDurationDays,
        bufferBeforeMinutes: input.bufferBeforeMinutes,
        bufferAfterMinutes: input.bufferAfterMinutes,
        leadTimeMinutes: input.leadTimeMinutes,
        horizonDays: input.horizonDays,
        timeZone: input.timeZone,
        blackoutDates: [...(input.blackoutDates ?? [])],
        lateFee: input.lateFee,
        cancellationPolicy: input.cancellationPolicy,
        declaredValue: input.declaredValue,
        checklistTemplate: [...input.checklistTemplate],
        autoConfirm: input.autoConfirm,
        pickupAreaCell: valid.value,
        status: 'draft',
        isForeignProjection: false,
        syncState: {},
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const saved = ctx.tx.repo(rentalOfferingRepo).put(offeringId, record, { expectedRevision: 0 });
      if (!saved.ok) return saved;
      return ok({ offeringId, revision: saved.value.revision, status: 'draft' as const });
    },
  });

  // ---------------- 2. rentals.offering.revise ----------------
  const offeringRevise = defineCommand({
    name: 'rentals.offering.revise',
    module: AVAILABILITY_MODULE,
    capability: 'rentals.offering.manage',
    input: reviseOfferingInput,
    idempotent: true,
    handler(ctx, input) {
      const ownerId = me(ctx.actor);
      const row = ctx.tx.repo(rentalOfferingRepo).get(input.offeringId);
      if (!row || row.data.isForeignProjection || row.data.ownerId !== ownerId) {
        return err(appError('NOT_FOUND'));
      }
      if (row.data.status === 'archived') return err(appError('CONFLICT_STATE'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const next: RentalOffering = {
        ...row.data,
        ...input.patch,
        revision: row.revision + 1,
        updatedAt: ctx.clock.iso(),
      };
      const valid = validateOfferingFields(ctx.tx, next);
      if (!valid.ok) return valid;
      const saved = ctx.tx.repo(rentalOfferingRepo).put(row.id, next, { expectedRevision: row.revision });
      if (!saved.ok) return saved;

      const affectedReservationIds: string[] = [];
      for (const r of allReservationsForOffering(ctx.tx, row.id)) {
        if (r.data.status === 'requested' && !offeringTermsMatchReservation(next, r.data)) {
          affectedReservationIds.push(r.id);
        }
      }
      return ok({ offeringId: row.id, revision: saved.value.revision, affectedReservationIds });
    },
  });

  // ---------------- 3. rentals.offering.publish ----------------
  const offeringPublish = defineCommand({
    name: 'rentals.offering.publish',
    module: AVAILABILITY_MODULE,
    capability: 'rentals.offering.publish',
    input: publishOfferingInput,
    idempotent: true,
    deliveryEligible: true,
    async handler(ctx, input) {
      const ownerId = me(ctx.actor);
      const row = ctx.tx.repo(rentalOfferingRepo).get(input.offeringId);
      if (!row || row.data.isForeignProjection || row.data.ownerId !== ownerId) {
        return err(appError('NOT_FOUND'));
      }
      if (row.data.status === 'archived') return err(appError('CONFLICT_STATE'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const cellCheck = assertRentalPublicCell(row.data.pickupAreaCell);
      if (!cellCheck.ok) return cellCheck;

      const consentCheck = await checkPublishRelays(ctx.tx, input.relayIds);
      if (!consentCheck.ok) return consentCheck;

      const nowIso = ctx.clock.iso();
      const nextRevision = row.revision + 1;
      const candidate: RentalOffering = {
        ...row.data,
        status: 'active',
        revision: nextRevision,
        updatedAt: nowIso,
      };
      delete (candidate as { withdrawReason?: unknown }).withdrawReason;
      const projectionPayload = buildOfferingProjectionPayload(candidate);
      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: RENTAL_OFFERING_SCHEMA,
        author: ownerId,
        createdAt: nowIso,
        seq: nextSeqForSubject(ctx.tx, row.id, ownerId),
        prev: lastCidForSubject(ctx.tx, row.id, ownerId),
        payload: projectionPayload,
        ...(input.relayIds ? { relays: input.relayIds } : {}),
      });
      if (!pub.ok) return pub;
      const rec = recordStatement(ctx.tx, row.id, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      const finalOffering: RentalOffering = {
        ...candidate,
        projectionCid: pub.value.cid,
        syncState: { ...row.data.syncState, ...pub.value.syncState },
      };
      const saved = ctx.tx.repo(rentalOfferingRepo).put(row.id, finalOffering, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      ctx.emit(rentalOfferingPublishedEvent, {
        aggregate: { type: 'rental_offering', id: row.id },
        revision: saved.value.revision,
        payload: {
          offeringId: row.id,
          ownerId,
          listingId: row.data.listingId,
          projectionCid: pub.value.cid,
        },
      });
      return ok({
        offeringId: row.id,
        revision: saved.value.revision,
        projectionCid: pub.value.cid,
        syncState: finalOffering.syncState,
      });
    },
  });

  // ---------------- 4. rentals.offering.withdraw ----------------
  const offeringWithdraw = defineCommand({
    name: 'rentals.offering.withdraw',
    module: AVAILABILITY_MODULE,
    capability: 'rentals.offering.manage',
    input: withdrawOfferingInput,
    idempotent: true,
    deliveryEligible: true,
    handler(ctx, input) {
      const ownerId = me(ctx.actor);
      const row = ctx.tx.repo(rentalOfferingRepo).get(input.offeringId);
      if (!row || row.data.isForeignProjection || row.data.ownerId !== ownerId) {
        return err(appError('NOT_FOUND'));
      }
      if (row.data.status === 'archived') return err(appError('CONFLICT_STATE'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const hadProjection = row.data.projectionCid;
      const wasActive = row.data.status === 'active';
      const next: RentalOffering = {
        ...row.data,
        status: input.to,
        withdrawReason: input.to,
        revision: row.revision + 1,
        updatedAt: ctx.clock.iso(),
      };
      const saved = ctx.tx.repo(rentalOfferingRepo).put(row.id, next, { expectedRevision: row.revision });
      if (!saved.ok) return saved;

      if (hadProjection && wasActive) {
        ctx.emit(rentalOfferingWithdrawnEvent, {
          aggregate: { type: 'rental_offering', id: row.id },
          revision: saved.value.revision,
          payload: {
            offeringId: row.id,
            ownerId,
            listingId: row.data.listingId,
            projectionCid: hadProjection,
            reason: input.to,
          },
        });
      }
      const declined = declineOpenRequestsForOffering(ctx, next, 'offering_unavailable');
      if (!declined.ok) return declined;

      return ok({
        offeringId: row.id,
        revision: saved.value.revision,
        status: input.to,
        declinedReservationIds: declined.value,
      });
    },
  });

  // ---------------- 5. rentals.availability.publish_busy ----------------
  const publishBusy = defineCommand({
    name: 'rentals.availability.publish_busy',
    module: AVAILABILITY_MODULE,
    capability: 'rentals.offering.publish',
    input: publishBusyInput,
    idempotent: true,
    deliveryEligible: true,
    async handler(ctx, input) {
      const ownerId = me(ctx.actor);
      const row = ctx.tx.repo(rentalOfferingRepo).get(input.offeringId);
      if (!row || row.data.isForeignProjection || row.data.ownerId !== ownerId) {
        return err(appError('NOT_FOUND'));
      }
      const fromMs = parseIso(input.fromUtc);
      const toMs = parseIso(input.toUtc);
      if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs || toMs - fromMs > MAX_HORIZON_DAYS * DAY_MS) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'toUtc', code: 'invalid_window' }] }));
      }
      const consentCheck = await checkPublishRelays(ctx.tx, input.relayIds);
      if (!consentCheck.ok) return consentCheck;

      sweepOfferingReservations(ctx, row.id);
      const reservations = allReservationsForOffering(ctx.tx, row.id).map((r) => r.data);
      const blocks = buildBusyBlocks(reservations, fromMs, toMs, MAX_BUSY_BLOCKS);
      const nowIso = ctx.clock.iso();
      const expiresAt = new Date(ctx.clock.now() + BUSY_SUMMARY_TTL_MS).toISOString();

      const payload = {
        offeringId: row.id,
        ownerId,
        fromUtc: input.fromUtc,
        toUtc: input.toUtc,
        blocks,
        expiresAt,
      };
      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: RENTAL_BUSY_BLOCKS_SCHEMA,
        author: ownerId,
        createdAt: nowIso,
        seq: nextSeqForSubject(ctx.tx, `busy:${row.id}`, ownerId),
        prev: lastCidForSubject(ctx.tx, `busy:${row.id}`, ownerId),
        payload,
        ...(input.relayIds ? { relays: input.relayIds } : {}),
      });
      if (!pub.ok) return pub;
      const rec = recordStatement(ctx.tx, `busy:${row.id}`, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      const existing = ctx.tx.repo(rentalBusySummaryRepo).get(row.id);
      const saved = ctx.tx.repo(rentalBusySummaryRepo).put(
        row.id,
        {
          id: row.id,
          offeringId: row.id,
          ownerId,
          fromUtc: input.fromUtc,
          toUtc: input.toUtc,
          blocks: [...blocks],
          summaryCid: pub.value.cid,
          asOf: nowIso,
          expiresAt,
          source: 'own',
        },
        { expectedRevision: existing?.revision ?? 0 },
      );
      if (!saved.ok) return saved;
      return ok({
        summaryCid: pub.value.cid,
        blockCount: blocks.length,
        syncState: pub.value.syncState,
      });
    },
  });

  // ---------------- 6. rentals.reservation.request ----------------
  const reservationRequest = defineCommand({
    name: 'rentals.reservation.request',
    module: AVAILABILITY_MODULE,
    capability: 'rentals.reservation.request',
    input: requestReservationInput,
    idempotent: true,
    deliveryEligible: true,
    async handler(ctx, input) {
      const renterId = me(ctx.actor);
      const offeringRow = ctx.tx.repo(rentalOfferingRepo).get(input.offeringId);
      if (!offeringRow || offeringRow.data.status !== 'active') {
        return err(rentalsAvailabilityErrors.make('RENTALS_OFFERING_UNAVAILABLE'));
      }
      const offering = offeringRow.data;
      if (offering.ownerId === renterId) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'offeringId', code: 'self_rental_forbidden' }] }));
      }
      if (input.offeringRevision !== offering.revision || (offering.projectionCid && input.projectionCid !== offering.projectionCid)) {
        return err(rentalsAvailabilityErrors.make('RENTALS_TERMS_CHANGED'));
      }
      if (options.blockPort?.isBlockedEither(renterId, offering.ownerId)) {
        return err(appError('BLOCKED_PARTY'));
      }

      sweepOfferingReservations(ctx, offering.id);

      // V07 open request limits (< 5 total, < 2 per offering)
      const renterRows = ctx.tx.repo(rentalReservationRepo).query({ where: { renterId }, limit: 500 });
      if (!renterRows.ok) return renterRows;
      let openTotal = 0;
      let openForOffering = 0;
      const nowMs = ctx.clock.now();
      for (const r of renterRows.value.items) {
        const eff = evaluateReservationExpiryInPlace(r.data, renterId, nowMs);
        if (eff.nextStatus === 'requested') {
          openTotal++;
          if (r.data.offeringId === offering.id) openForOffering++;
        }
      }
      if (openTotal >= MAX_OPEN_REQUESTS_TOTAL || openForOffering >= MAX_OPEN_REQUESTS_PER_OFFERING) {
        return err(rentalsAvailabilityErrors.make('RENTALS_REQUEST_LIMIT'));
      }

      if (input.units > offering.quantity) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'units', code: 'exceeds_quantity' }] }));
      }
      const win = validateReservationWindow(offering, input.startsAt, input.endsAt, nowMs, true);
      if (!win.ok) return win;

      if (touchesBlackoutDate(win.value.startMs, win.value.endMs, offering.timeZone, offering.blackoutDates)) {
        return err(rentalsAvailabilityErrors.make('RENTALS_BLACKOUT'));
      }

      const occ = computeOccupiedInterval(
        input.startsAt,
        input.endsAt,
        offering.bufferBeforeMinutes,
        offering.bufferAfterMinutes,
      );
      if (!occ.ok) return occ;

      const rent = computeRentalRent({
        startsAtIso: input.startsAt,
        endsAtIso: input.endsAt,
        units: input.units,
        rateUnit: input.rateUnit,
        ...(offering.hourlyRate ? { hourlyRate: offering.hourlyRate } : {}),
        ...(offering.dailyRate ? { dailyRate: offering.dailyRate } : {}),
      });
      if (!rent.ok) return rent;

      const nowIso = ctx.clock.iso();
      const leadCutoffMs = win.value.startMs - offering.leadTimeMinutes * MINUTE_MS;
      const expiresMs = Math.min(nowMs + REQUEST_EXPIRY_WINDOW_MS, leadCutoffMs);
      if (expiresMs <= nowMs) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'startsAt', code: 'already_expired' }] }));
      }
      const expiresAt = new Date(expiresMs).toISOString();
      const reservationId = ctx.ids.next();
      const termsHash = computeReservationTermsHash({
        offeringId: offering.id,
        offeringRevision: offering.revision,
        projectionCid: input.projectionCid,
        startsAt: input.startsAt,
        endsAt: input.endsAt,
        units: input.units,
        rateUnit: input.rateUnit,
        rent: rent.value,
        lateFeeTerms: offering.lateFee,
        cancellationPolicy: offering.cancellationPolicy,
        declaredValue: offering.declaredValue,
        expiresAt,
      });

      let requestConsentCid: string;
      if (options.consentPort) {
        const consent = await options.consentPort.sign(ctx.tx, {
          signerId: renterId,
          subjectType: 'rentals_reservation',
          subjectRef: reservationId,
          subjectRevision: 1,
          subjectRevisionHash: termsHash,
          statementKey: RESERVATION_REQUEST_CONSENT_KEY,
          statementTextHash: computeObjectCid({ key: RESERVATION_REQUEST_CONSENT_KEY, text: RESERVATION_REQUEST_CONSENT_TEXT }),
        });
        if (!consent.ok) return consent;
        requestConsentCid = consent.value.consentCid;
      } else {
        requestConsentCid = computeObjectCid({
          key: RESERVATION_REQUEST_CONSENT_KEY,
          reservationId,
          renterId,
          termsHash,
          at: nowIso,
        });
      }

      const payload = {
        reservationId,
        offeringId: offering.id,
        offeringRevision: offering.revision,
        projectionCid: input.projectionCid,
        renterId,
        ownerId: offering.ownerId,
        startsAt: input.startsAt,
        endsAt: input.endsAt,
        units: input.units,
        rateUnit: input.rateUnit,
        rent: rent.value,
        lateFeeTerms: offering.lateFee,
        cancellationPolicy: offering.cancellationPolicy,
        declaredValue: offering.declaredValue,
        expiresAt,
        requestConsentCid,
        ...(input.note !== undefined ? { note: input.note } : {}),
      };
      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: RENTAL_REQUEST_SCHEMA,
        author: renterId,
        createdAt: nowIso,
        seq: 1,
        prev: null,
        payload,
        recipients: [offering.ownerId],
      });
      if (!pub.ok) return pub;
      const rec = recordStatement(ctx.tx, reservationId, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      const reservation: RentalReservation = {
        id: reservationId,
        tenantId: ctx.tenantId,
        offeringId: offering.id,
        offeringRevision: offering.revision,
        projectionCid: input.projectionCid,
        renterId,
        ownerId: offering.ownerId,
        startsAt: input.startsAt,
        endsAt: input.endsAt,
        occupiedFrom: occ.value.occupiedFrom,
        occupiedUntil: occ.value.occupiedUntil,
        bufferBeforeMinutes: offering.bufferBeforeMinutes,
        bufferAfterMinutes: offering.bufferAfterMinutes,
        leadTimeMinutes: offering.leadTimeMinutes,
        units: input.units,
        rateUnit: input.rateUnit,
        rent: rent.value,
        lateFeeTerms: offering.lateFee,
        cancellationPolicy: offering.cancellationPolicy,
        declaredValue: offering.declaredValue,
        checklistTemplate: [...offering.checklistTemplate],
        ...(input.note !== undefined ? { note: input.note } : {}),
        expiresAt,
        status: 'requested',
        requestCid: pub.value.cid,
        requestConsentCid,
        renegotiationHistory: [],
        syncState: pub.value.syncState,
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const saved = ctx.tx.repo(rentalReservationRepo).put(reservationId, reservation, { expectedRevision: 0 });
      if (!saved.ok) return saved;
      ctx.emit(rentalReservationRequestedEvent, {
        aggregate: { type: 'rental_reservation', id: reservationId },
        revision: saved.value.revision,
        payload: {
          reservationId,
          offeringId: offering.id,
          renterId,
          ownerId: offering.ownerId,
          startsAt: input.startsAt,
          endsAt: input.endsAt,
          units: input.units,
          expiresAt,
          requestCid: pub.value.cid,
        },
      });
      return ok({
        reservationId,
        requestCid: pub.value.cid,
        requestConsentCid,
        rent: rent.value,
        expiresAt,
        syncState: pub.value.syncState,
      });
    },
  });

  // ---------------- 7. rentals.reservation.confirm ----------------
  const reservationConfirm = defineCommand({
    name: 'rentals.reservation.confirm',
    module: AVAILABILITY_MODULE,
    capability: 'rentals.reservation.decide',
    input: confirmReservationInput,
    idempotent: true,
    deliveryEligible: true,
    async handler(ctx, input) {
      const ownerId = me(ctx.actor);
      const row = ctx.tx.repo(rentalReservationRepo).get(input.reservationId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.data.ownerId !== ownerId) return err(appError('FORBIDDEN'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      if (row.data.status !== 'requested') return err(appError('CONFLICT_STATE'));

      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const expiresMs = parseIso(row.data.expiresAt);
      const leadCutoffMs = parseIso(row.data.startsAt) - row.data.leadTimeMinutes * MINUTE_MS;
      if (nowMs > expiresMs || nowMs > leadCutoffMs) {
        return err(appError('EXPIRED'));
      }

      const offeringRow = ctx.tx.repo(rentalOfferingRepo).get(row.data.offeringId);
      if (!offeringRow || offeringRow.data.status !== 'active' || offeringRow.data.ownerId !== ownerId) {
        return err(rentalsAvailabilityErrors.make('RENTALS_OFFERING_UNAVAILABLE'));
      }
      const offering = offeringRow.data;
      if (!offeringTermsMatchReservation(offering, row.data)) {
        return err(rentalsAvailabilityErrors.make('RENTALS_TERMS_CHANGED'));
      }
      if (touchesBlackoutDate(parseIso(row.data.startsAt), parseIso(row.data.endsAt), offering.timeZone, offering.blackoutDates)) {
        return err(rentalsAvailabilityErrors.make('RENTALS_BLACKOUT'));
      }

      // Sweep other reservations for this offering before capacity check (same vault transaction).
      sweepOfferingReservations(ctx, offering.id);

      const others = allReservationsForOffering(ctx.tx, offering.id).map((r) => r.data);
      const candFrom = parseIso(row.data.occupiedFrom);
      const candUntil = parseIso(row.data.occupiedUntil);
      if (!fitsCapacity(others, candFrom, candUntil, row.data.units, offering.quantity, row.id)) {
        return err(rentalsAvailabilityErrors.make('RENTALS_INTERVAL_CONFLICT'));
      }

      const termsHash = computeReservationTermsHash(buildReservationTermsPayload(row.data));

      // Verify renter's request consent before signing owner confirmation (V15).
      if (options.consentPort) {
        const verified = await options.consentPort.verify(ctx.tx, {
          consentCid: row.data.requestConsentCid,
          signerId: row.data.renterId,
          subjectType: 'rentals_reservation',
          subjectRef: row.id,
          subjectRevisionHash: termsHash,
          statementKey: RESERVATION_REQUEST_CONSENT_KEY,
        });
        if (!verified.ok) return verified;
        if (verified.value.status === 'missing' || verified.value.status === 'stale') {
          return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID', { params: { reason: 'consent_invalid' } }));
        }
        if (verified.value.status === 'conflicted' || verified.value.status === 'revoked') {
          const frozen: RentalReservation = {
            ...row.data,
            status: 'frozen',
            frozenReason: 'consent_conflict',
            revision: row.revision + 1,
            updatedAt: nowIso,
          };
          const fSaved = ctx.tx.repo(rentalReservationRepo).put(row.id, frozen, { expectedRevision: row.revision });
          if (!fSaved.ok) return fSaved;
          return err(appError('CONFLICT_STATE', { params: { reason: 'consent_conflict' } }));
        }
      }

      let confirmConsentCid: string;
      if (options.consentPort) {
        const consent = await options.consentPort.sign(ctx.tx, {
          signerId: ownerId,
          subjectType: 'rentals_reservation',
          subjectRef: row.id,
          subjectRevision: 1,
          subjectRevisionHash: termsHash,
          statementKey: RESERVATION_CONFIRM_CONSENT_KEY,
          statementTextHash: computeObjectCid({ key: RESERVATION_CONFIRM_CONSENT_KEY, text: RESERVATION_CONFIRM_CONSENT_TEXT }),
        });
        if (!consent.ok) return consent;
        confirmConsentCid = consent.value.consentCid;
      } else {
        confirmConsentCid = computeObjectCid({
          key: RESERVATION_CONFIRM_CONSENT_KEY,
          reservationId: row.id,
          ownerId,
          termsHash,
          at: nowIso,
        });
      }

      const checklistTemplate = [...offering.checklistTemplate];
      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: RENTAL_CONFIRMATION_SCHEMA,
        author: ownerId,
        createdAt: nowIso,
        seq: nextSeqForSubject(ctx.tx, row.id, ownerId),
        prev: lastCidForSubject(ctx.tx, row.id, ownerId),
        payload: {
          reservationId: row.id,
          requestCid: row.data.requestCid,
          termsHash,
          confirmConsentCid,
          checklistTemplate,
        },
        recipients: [row.data.renterId],
      });
      if (!pub.ok) return pub;
      const rec = recordStatement(ctx.tx, row.id, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      const updated: RentalReservation = {
        ...row.data,
        status: 'confirmed',
        confirmationCid: pub.value.cid,
        confirmConsentCid,
        checklistTemplate,
        syncState: { ...row.data.syncState, ...pub.value.syncState },
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      const saved = ctx.tx.repo(rentalReservationRepo).put(row.id, updated, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      ctx.emit(rentalReservationConfirmedEvent, {
        aggregate: { type: 'rental_reservation', id: row.id },
        revision: saved.value.revision,
        payload: {
          reservationId: row.id,
          offeringId: updated.offeringId,
          renterId: updated.renterId,
          ownerId: updated.ownerId,
          parties: [...makeRentalEventParties(updated.ownerId, updated.renterId)],
          startsAt: updated.startsAt,
          endsAt: updated.endsAt,
          occupiedFrom: updated.occupiedFrom,
          occupiedUntil: updated.occupiedUntil,
          rent: updated.rent,
          lateFeeTerms: updated.lateFeeTerms,
          cancellationPolicy: updated.cancellationPolicy,
          declaredValue: updated.declaredValue,
          checklistTemplate: updated.checklistTemplate,
          requestCid: updated.requestCid,
          confirmationCid: pub.value.cid,
        },
      });
      return ok({
        reservationId: row.id,
        revision: saved.value.revision,
        confirmationCid: pub.value.cid,
        confirmConsentCid,
        syncState: updated.syncState,
      });
    },
  });

  // ---------------- 8. rentals.reservation.cancel ----------------
  const reservationCancel = defineCommand({
    name: 'rentals.reservation.cancel',
    module: AVAILABILITY_MODULE,
    capability: 'rentals.reservation.cancel',
    input: cancelReservationInput,
    idempotent: true,
    deliveryEligible: true,
    async handler(ctx, input) {
      const principal = me(ctx.actor);
      const row = ctx.tx.repo(rentalReservationRepo).get(input.reservationId);
      if (!row) return err(appError('NOT_FOUND'));
      const isOwner = row.data.ownerId === principal;
      const isRenter = row.data.renterId === principal;
      if (!isOwner && !isRenter) return err(appError('FORBIDDEN'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      if (
        row.data.status === 'closed' ||
        row.data.status === 'cancelled' ||
        row.data.status === 'in_use' ||
        row.data.status === 'overdue' ||
        row.data.status === 'returned'
      ) {
        return err(appError('CONFLICT_STATE'));
      }

      // V10 role checks for cancellation reasons; 'blocked' never sent on wire.
      if (input.reason === 'blocked') {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'reason', code: 'blocked_reason_local_only' }] }));
      }
      if (input.reason === 'renter' && !isRenter) return err(appError('FORBIDDEN'));
      if (
        (input.reason === 'owner' ||
          input.reason === 'declined' ||
          input.reason === 'conflict' ||
          input.reason === 'offering_unavailable' ||
          input.reason === 'expired') &&
        !isOwner
      ) {
        return err(appError('FORBIDDEN'));
      }
      if (input.reason === 'no_handoff') {
        const startsMs = parseIso(row.data.startsAt);
        if (ctx.clock.now() < startsMs + NO_HANDOFF_AFTER_MS && row.data.status !== 'handoff_pending') {
          return err(appError('CONFLICT_STATE'));
        }
      }

      const nowIso = ctx.clock.iso();
      const nowMs = ctx.clock.now();
      const counterparty = isOwner ? row.data.renterId : row.data.ownerId;
      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: RENTAL_CANCELLATION_SCHEMA,
        author: principal,
        createdAt: nowIso,
        seq: nextSeqForSubject(ctx.tx, row.id, principal),
        prev: lastCidForSubject(ctx.tx, row.id, principal),
        payload: {
          reservationId: row.id,
          requestCid: row.data.requestCid,
          ...(row.data.confirmationCid ? { confirmationCid: row.data.confirmationCid } : {}),
          reason: input.reason,
        },
        recipients: [counterparty],
      });
      if (!pub.ok) return pub;
      const rec = recordStatement(ctx.tx, row.id, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      const isDecline =
        row.data.status === 'requested' &&
        isOwner &&
        (input.reason === 'declined' ||
          input.reason === 'offering_unavailable' ||
          input.reason === 'conflict' ||
          input.reason === 'expired');

      let feeDealId = row.data.feeDealId;
      const feeMinor = moneyWireToBigInt(row.data.cancellationPolicy.fee);
      const freeCutoffMs = parseIso(row.data.startsAt) - row.data.cancellationPolicy.freeUntilHours * HOUR_MS;
      const wasConfirmedOrPending =
        row.data.status === 'confirmed' || row.data.status === 'handoff_pending' || row.data.status === 'frozen';

      if (isRenter && input.reason === 'renter' && wasConfirmedOrPending && nowMs > freeCutoffMs && feeMinor.ok && feeMinor.value > 0n) {
        feeDealId = deriveDealId({ type: 'rental_cancellation_fee', id: row.id }, pub.value.cid);
      }

      const dealCancelPending = Boolean(row.data.dealId || (row.data.feeDealId && !feeDealId));
      const next: RentalReservation = {
        ...row.data,
        status: isDecline ? 'declined' : 'cancelled',
        cancelReason: input.reason,
        cancelledBy: principal,
        ...(isDecline ? { declineCid: pub.value.cid } : { cancellationCid: pub.value.cid }),
        ...(feeDealId ? { feeDealId } : {}),
        ...(dealCancelPending ? { dealCancelPending: true } : {}),
        syncState: { ...row.data.syncState, ...pub.value.syncState },
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      const saved = ctx.tx.repo(rentalReservationRepo).put(row.id, next, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      ctx.emit(rentalReservationCancelledEvent, {
        aggregate: { type: 'rental_reservation', id: row.id },
        revision: saved.value.revision,
        payload: {
          reservationId: row.id,
          ownerId: next.ownerId,
          renterId: next.renterId,
          cancelledBy: principal,
          reason: input.reason,
          freedFrom: next.occupiedFrom,
          freedUntil: next.occupiedUntil,
          ...(feeDealId ? { feeDealId } : {}),
        },
      });
      return ok({
        reservationId: row.id,
        revision: saved.value.revision,
        freedFrom: next.occupiedFrom,
        freedUntil: next.occupiedUntil,
        ...(feeDealId ? { feeDealId } : {}),
        ...(dealCancelPending ? { dealCancelPending: true } : {}),
      });
    },
  });

  // ---------------- 9. rentals.reservation.renegotiate ----------------
  const reservationRenegotiate = defineCommand({
    name: 'rentals.reservation.renegotiate',
    module: AVAILABILITY_MODULE,
    capability: 'rentals.reservation.renegotiate',
    input: renegotiateReservationInput,
    idempotent: true,
    deliveryEligible: true,
    handler(ctx, input): Result<{
      readonly reservationId: string;
      readonly revision: number;
      readonly renegotiationCid: string;
      readonly signatures: 1 | 2;
      readonly state: 'frozen' | 'confirmed';
      readonly syncState: SyncStateMap;
    }, AppError> {
      const principal = me(ctx.actor);
      const row = ctx.tx.repo(rentalReservationRepo).get(input.reservationId);
      if (!row) return err(appError('NOT_FOUND'));
      const isOwner = row.data.ownerId === principal;
      const isRenter = row.data.renterId === principal;
      if (!isOwner && !isRenter) return err(appError('FORBIDDEN'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      if (row.data.status !== 'frozen') return err(appError('CONFLICT_STATE'));

      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const leadCutoffMs = parseIso(row.data.startsAt) - row.data.leadTimeMinutes * MINUTE_MS;
      if (nowMs >= leadCutoffMs) return err(appError('EXPIRED'));

      const offeringRow = ctx.tx.repo(rentalOfferingRepo).get(row.data.offeringId);
      const counterparty = isOwner ? row.data.renterId : row.data.ownerId;

      if (input.kind === 'accept_late_confirmation') {
        if (!isRenter || row.data.frozenReason !== 'late_confirmation') {
          return err(appError('CONFLICT_STATE'));
        }
        const expectedConfirmationCid = input.confirmationCid ?? row.data.confirmationCid;
        if (!expectedConfirmationCid || expectedConfirmationCid !== row.data.confirmationCid) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'confirmationCid', code: 'confirmation_cid_mismatch' }] }));
        }
        if (offeringRow) {
          const others = allReservationsForOffering(ctx.tx, offeringRow.id).map((r) => r.data);
          if (
            !fitsCapacity(
              others,
              parseIso(row.data.occupiedFrom),
              parseIso(row.data.occupiedUntil),
              row.data.units,
              offeringRow.data.quantity,
              row.id,
            )
          ) {
            return err(rentalsAvailabilityErrors.make('RENTALS_INTERVAL_CONFLICT'));
          }
        }
        const pub = buildAndPublishStatement(ctx.tx, options, {
          type: RENTAL_RESERVATION_RENEGOTIATION_SCHEMA,
          author: principal,
          createdAt: nowIso,
          seq: nextSeqForSubject(ctx.tx, row.id, principal),
          prev: lastCidForSubject(ctx.tx, row.id, principal),
          payload: {
            reservationId: row.id,
            kind: 'accept_late_confirmation',
            confirmationCid: expectedConfirmationCid,
          },
          recipients: [counterparty],
        });
        if (!pub.ok) return pub;
        const rec = recordStatement(ctx.tx, row.id, pub.value.envelope, nowIso);
        if (!rec.ok) return rec;

        const updated: RentalReservation = {
          ...row.data,
          status: 'confirmed',
          renegotiationHistory: [...row.data.renegotiationHistory, pub.value.cid],
          syncState: { ...row.data.syncState, ...pub.value.syncState },
          revision: row.revision + 1,
          updatedAt: nowIso,
        };
        delete (updated as { frozenReason?: unknown }).frozenReason;
        delete (updated as { pendingRenegotiation?: unknown }).pendingRenegotiation;
        const saved = ctx.tx.repo(rentalReservationRepo).put(row.id, updated, { expectedRevision: row.revision });
        if (!saved.ok) return saved;
        ctx.emit(rentalReservationConfirmedEvent, {
          aggregate: { type: 'rental_reservation', id: row.id },
          revision: saved.value.revision,
          payload: {
            reservationId: row.id,
            offeringId: updated.offeringId,
            renterId: updated.renterId,
            ownerId: updated.ownerId,
            parties: [...makeRentalEventParties(updated.ownerId, updated.renterId)],
            startsAt: updated.startsAt,
            endsAt: updated.endsAt,
            occupiedFrom: updated.occupiedFrom,
            occupiedUntil: updated.occupiedUntil,
            rent: updated.rent,
            lateFeeTerms: updated.lateFeeTerms,
            cancellationPolicy: updated.cancellationPolicy,
            declaredValue: updated.declaredValue,
            checklistTemplate: updated.checklistTemplate,
            requestCid: updated.requestCid,
            confirmationCid: expectedConfirmationCid,
          },
        });
        return ok({
          reservationId: row.id,
          revision: saved.value.revision,
          renegotiationCid: pub.value.cid,
          signatures: 2 as const,
          state: 'confirmed' as const,
          syncState: updated.syncState,
        });
      }

      if (input.kind === 'new_terms') {
        const nextStarts = input.startsAt ?? row.data.startsAt;
        const nextEnds = input.endsAt ?? row.data.endsAt;
        const nextUnits = input.units ?? row.data.units;
        if (offeringRow) {
          if (nextUnits > offeringRow.data.quantity) {
            return err(appError('VALIDATION_FAILED', { fields: [{ path: 'units', code: 'exceeds_quantity' }] }));
          }
          const win = validateReservationWindow(offeringRow.data, nextStarts, nextEnds, nowMs, false);
          if (!win.ok) return win;
          if (touchesBlackoutDate(win.value.startMs, win.value.endMs, offeringRow.data.timeZone, offeringRow.data.blackoutDates)) {
            return err(rentalsAvailabilityErrors.make('RENTALS_BLACKOUT'));
          }
          const occ = computeOccupiedInterval(
            nextStarts,
            nextEnds,
            row.data.bufferBeforeMinutes,
            row.data.bufferAfterMinutes,
          );
          if (!occ.ok) return occ;
          const others = allReservationsForOffering(ctx.tx, offeringRow.id).map((r) => r.data);
          if (!fitsCapacity(others, occ.value.fromMs, occ.value.untilMs, nextUnits, offeringRow.data.quantity, row.id)) {
            return err(rentalsAvailabilityErrors.make('RENTALS_INTERVAL_CONFLICT'));
          }
        }
        const pub = buildAndPublishStatement(ctx.tx, options, {
          type: RENTAL_RESERVATION_RENEGOTIATION_SCHEMA,
          author: principal,
          createdAt: nowIso,
          seq: nextSeqForSubject(ctx.tx, row.id, principal),
          prev: lastCidForSubject(ctx.tx, row.id, principal),
          payload: {
            reservationId: row.id,
            kind: 'new_terms',
            startsAt: nextStarts,
            endsAt: nextEnds,
            units: nextUnits,
          },
          recipients: [counterparty],
        });
        if (!pub.ok) return pub;
        const rec = recordStatement(ctx.tx, row.id, pub.value.envelope, nowIso);
        if (!rec.ok) return rec;

        const updated: RentalReservation = {
          ...row.data,
          pendingRenegotiation: {
            renegotiationCid: pub.value.cid,
            kind: 'new_terms',
            proposerId: principal,
            startsAt: nextStarts,
            endsAt: nextEnds,
            units: nextUnits,
            signers: [principal],
          },
          syncState: { ...row.data.syncState, ...pub.value.syncState },
          revision: row.revision + 1,
          updatedAt: nowIso,
        };
        const saved = ctx.tx.repo(rentalReservationRepo).put(row.id, updated, { expectedRevision: row.revision });
        if (!saved.ok) return saved;
        return ok({
          reservationId: row.id,
          revision: saved.value.revision,
          renegotiationCid: pub.value.cid,
          signatures: 1 as const,
          state: 'frozen' as const,
          syncState: updated.syncState,
        });
      }

      // kind === 'cosign'
      const pending = row.data.pendingRenegotiation;
      if (!pending || !input.renegotiationCid || pending.renegotiationCid !== input.renegotiationCid) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'renegotiationCid', code: 'unknown_renegotiation' }] }));
      }
      if (pending.signers.includes(principal)) {
        return err(appError('CONFLICT_STATE', { params: { reason: 'already_signed' } }));
      }
      const nextStarts = pending.startsAt ?? row.data.startsAt;
      const nextEnds = pending.endsAt ?? row.data.endsAt;
      const nextUnits = pending.units ?? row.data.units;
      const occ = computeOccupiedInterval(
        nextStarts,
        nextEnds,
        row.data.bufferBeforeMinutes,
        row.data.bufferAfterMinutes,
      );
      if (!occ.ok) return occ;

      let nextRent = row.data.rent;
      if (offeringRow) {
        if (touchesBlackoutDate(parseIso(nextStarts), parseIso(nextEnds), offeringRow.data.timeZone, offeringRow.data.blackoutDates)) {
          return err(rentalsAvailabilityErrors.make('RENTALS_BLACKOUT'));
        }
        const others = allReservationsForOffering(ctx.tx, offeringRow.id).map((r) => r.data);
        if (!fitsCapacity(others, occ.value.fromMs, occ.value.untilMs, nextUnits, offeringRow.data.quantity, row.id)) {
          return err(rentalsAvailabilityErrors.make('RENTALS_INTERVAL_CONFLICT'));
        }
        const recomputed = computeRentalRent({
          startsAtIso: nextStarts,
          endsAtIso: nextEnds,
          units: nextUnits,
          rateUnit: row.data.rateUnit,
          ...(offeringRow.data.hourlyRate ? { hourlyRate: offeringRow.data.hourlyRate } : {}),
          ...(offeringRow.data.dailyRate ? { dailyRate: offeringRow.data.dailyRate } : {}),
        });
        if (recomputed.ok) nextRent = recomputed.value;
      }

      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: RENTAL_RESERVATION_RENEGOTIATION_SCHEMA,
        author: principal,
        createdAt: nowIso,
        seq: nextSeqForSubject(ctx.tx, row.id, principal),
        prev: lastCidForSubject(ctx.tx, row.id, principal),
        payload: {
          reservationId: row.id,
          kind: 'cosign',
          renegotiationCid: pending.renegotiationCid,
        },
        recipients: [counterparty],
      });
      if (!pub.ok) return pub;
      const rec = recordStatement(ctx.tx, row.id, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      const updated: RentalReservation = {
        ...row.data,
        startsAt: nextStarts,
        endsAt: nextEnds,
        occupiedFrom: occ.value.occupiedFrom,
        occupiedUntil: occ.value.occupiedUntil,
        units: nextUnits,
        rent: nextRent,
        status: 'confirmed',
        renegotiationHistory: [...row.data.renegotiationHistory, pending.renegotiationCid],
        syncState: { ...row.data.syncState, ...pub.value.syncState },
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      delete (updated as { frozenReason?: unknown }).frozenReason;
      delete (updated as { pendingRenegotiation?: unknown }).pendingRenegotiation;
      const saved = ctx.tx.repo(rentalReservationRepo).put(row.id, updated, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      ctx.emit(rentalReservationConfirmedEvent, {
        aggregate: { type: 'rental_reservation', id: row.id },
        revision: saved.value.revision,
        payload: {
          reservationId: row.id,
          offeringId: updated.offeringId,
          renterId: updated.renterId,
          ownerId: updated.ownerId,
          parties: [...makeRentalEventParties(updated.ownerId, updated.renterId)],
          startsAt: updated.startsAt,
          endsAt: updated.endsAt,
          occupiedFrom: updated.occupiedFrom,
          occupiedUntil: updated.occupiedUntil,
          rent: updated.rent,
          lateFeeTerms: updated.lateFeeTerms,
          cancellationPolicy: updated.cancellationPolicy,
          declaredValue: updated.declaredValue,
          checklistTemplate: updated.checklistTemplate,
          requestCid: updated.requestCid,
          confirmationCid: updated.confirmationCid ?? pending.renegotiationCid,
        },
      });
      return ok({
        reservationId: row.id,
        revision: saved.value.revision,
        renegotiationCid: pending.renegotiationCid,
        signatures: 2 as const,
        state: 'confirmed' as const,
        syncState: updated.syncState,
      });
    },
  });

  // ---------------- 10. rentals.reservation.receive ----------------
  const reservationReceive = defineCommand({
    name: 'rentals.reservation.receive',
    module: AVAILABILITY_MODULE,
    capability: 'rentals.reservation.receive',
    input: receiveReservationInput,
    idempotent: true,
    handler: quarantiningIntake(
      rentalAvailabilityQuarantineRepo,
      'rentals.reservation.receive',
      AVAILABILITY_QUARANTINE_CODES,
      async (ctx, input) => {
        const verified = verifyInboundEnvelope(input.envelope, AVAILABILITY_INBOUND_STATEMENT_TYPES);
        if (!verified.ok) return verified;
        const env = verified.value;
        const nowIso = ctx.clock.iso();
        const nowMs = ctx.clock.now();
        const principal = me(ctx.actor);

        // Dedupe by CID.
        if (ctx.tx.repo(rentalStatementRepo).get(env.cid)) {
          return ok({ accepted: true, appliedIds: [] as string[] });
        }

        // 1) Offering projection
        if (env.type === RENTAL_OFFERING_SCHEMA) {
          const parsed = offeringProjectionPayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          if (env.author !== p.ownerId) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const cell = assertRentalPublicCell(p.pickupAreaCell);
          if (!cell.ok) return cell;
          if (!isValidIanaTimeZone(p.timeZone)) return err(rentalsAvailabilityErrors.make('RENTALS_TZ_UNKNOWN'));
          const moneyOk = validateOfferingMoneyInvariants(p);
          if (!moneyOk.ok) return err(appError('VALIDATION_FAILED'));

          const existing = ctx.tx.repo(rentalOfferingRepo).get(p.offeringId);
          if (existing && existing.data.ownerId !== p.ownerId) {
            return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          }
          const rec = recordStatement(ctx.tx, p.offeringId, env, nowIso);
          if (!rec.ok) return rec;
          const stored: RentalOffering = {
            id: p.offeringId,
            tenantId: ctx.tenantId,
            ownerId: p.ownerId,
            listingId: p.listingId,
            ...(p.hourlyRate ? { hourlyRate: p.hourlyRate } : {}),
            ...(p.dailyRate ? { dailyRate: p.dailyRate } : {}),
            quantity: p.quantity,
            minDurationMinutes: p.minDurationMinutes,
            maxDurationDays: p.maxDurationDays,
            bufferBeforeMinutes: p.bufferBeforeMinutes,
            bufferAfterMinutes: p.bufferAfterMinutes,
            leadTimeMinutes: p.leadTimeMinutes,
            horizonDays: p.horizonDays,
            timeZone: p.timeZone,
            blackoutDates: [...p.blackoutDates],
            lateFee: p.lateFee,
            cancellationPolicy: p.cancellationPolicy,
            declaredValue: p.declaredValue,
            checklistTemplate: [...p.checklistTemplate],
            autoConfirm: false,
            pickupAreaCell: cell.value,
            status: 'active',
            projectionCid: env.cid,
            isForeignProjection: p.ownerId !== principal,
            syncState: {},
            revision: p.revision,
            createdAt: existing?.data.createdAt ?? env.createdAt,
            updatedAt: nowIso,
          };
          const saved = ctx.tx.repo(rentalOfferingRepo).put(p.offeringId, stored, { expectedRevision: existing?.revision ?? 0 });
          if (!saved.ok) return saved;
          return ok({ accepted: true, appliedIds: [p.offeringId] });
        }

        // 2) Signed busy summary
        if (env.type === RENTAL_BUSY_BLOCKS_SCHEMA) {
          const parsed = busyBlocksPayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          if (env.author !== p.ownerId) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const rec = recordStatement(ctx.tx, `busy:${p.offeringId}`, env, nowIso);
          if (!rec.ok) return rec;
          const existing = ctx.tx.repo(rentalBusySummaryRepo).get(p.offeringId);
          const saved = ctx.tx.repo(rentalBusySummaryRepo).put(
            p.offeringId,
            {
              id: p.offeringId,
              offeringId: p.offeringId,
              ownerId: p.ownerId,
              fromUtc: p.fromUtc,
              toUtc: p.toUtc,
              blocks: [...p.blocks],
              summaryCid: env.cid,
              asOf: env.createdAt,
              expiresAt: p.expiresAt,
              source: 'signed_summary',
            },
            { expectedRevision: existing?.revision ?? 0 },
          );
          if (!saved.ok) return saved;
          return ok({ accepted: true, appliedIds: [p.offeringId] });
        }

        // 3) Inbound rental_request
        if (env.type === RENTAL_REQUEST_SCHEMA) {
          const parsed = rentalRequestPayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          if (env.author !== p.renterId || p.renterId === p.ownerId) {
            return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          }
          // V08: inbound request from a blocked DID is dropped silently with no reply and no statement.
          if (options.blockPort?.isBlockedEither(principal, p.renterId)) {
            return ok({ accepted: false, appliedIds: [] as string[] });
          }
          const offeringRow = ctx.tx.repo(rentalOfferingRepo).get(p.offeringId);
          if (!offeringRow || offeringRow.data.status !== 'active' || offeringRow.data.ownerId !== p.ownerId) {
            return err(rentalsAvailabilityErrors.make('RENTALS_OFFERING_UNAVAILABLE'));
          }
          const offering = offeringRow.data;
          if (p.offeringRevision !== offering.revision || (offering.projectionCid && p.projectionCid !== offering.projectionCid)) {
            return err(rentalsAvailabilityErrors.make('RENTALS_TERMS_CHANGED'));
          }
          if (!isWithinReceiptBound(env.createdAt, nowMs) || nowMs > parseIso(p.expiresAt)) {
            return err(appError('EXPIRED'));
          }
          const win = validateReservationWindow(offering, p.startsAt, p.endsAt, nowMs, true);
          if (!win.ok) return win;
          if (touchesBlackoutDate(win.value.startMs, win.value.endMs, offering.timeZone, offering.blackoutDates)) {
            return err(rentalsAvailabilityErrors.make('RENTALS_BLACKOUT'));
          }
          const expectedRent = computeRentalRent({
            startsAtIso: p.startsAt,
            endsAtIso: p.endsAt,
            units: p.units,
            rateUnit: p.rateUnit,
            ...(offering.hourlyRate ? { hourlyRate: offering.hourlyRate } : {}),
            ...(offering.dailyRate ? { dailyRate: offering.dailyRate } : {}),
          });
          if (!expectedRent.ok || !moneyWiresEqual(expectedRent.value, p.rent)) {
            return err(appError('VALIDATION_FAILED'));
          }
          const occ = computeOccupiedInterval(p.startsAt, p.endsAt, offering.bufferBeforeMinutes, offering.bufferAfterMinutes);
          if (!occ.ok) return occ;

          const rec = recordStatement(ctx.tx, p.reservationId, env, nowIso);
          if (!rec.ok) return rec;
          const reservation: RentalReservation = {
            id: p.reservationId,
            tenantId: ctx.tenantId,
            offeringId: p.offeringId,
            offeringRevision: p.offeringRevision,
            projectionCid: p.projectionCid,
            renterId: p.renterId,
            ownerId: p.ownerId,
            startsAt: p.startsAt,
            endsAt: p.endsAt,
            occupiedFrom: occ.value.occupiedFrom,
            occupiedUntil: occ.value.occupiedUntil,
            bufferBeforeMinutes: offering.bufferBeforeMinutes,
            bufferAfterMinutes: offering.bufferAfterMinutes,
            leadTimeMinutes: offering.leadTimeMinutes,
            units: p.units,
            rateUnit: p.rateUnit,
            rent: p.rent,
            lateFeeTerms: p.lateFeeTerms,
            cancellationPolicy: p.cancellationPolicy,
            declaredValue: p.declaredValue,
            checklistTemplate: [...offering.checklistTemplate],
            ...(p.note !== undefined ? { note: p.note } : {}),
            expiresAt: p.expiresAt,
            status: 'requested',
            requestCid: env.cid,
            requestConsentCid: p.requestConsentCid,
            renegotiationHistory: [],
            syncState: { [p.renterId]: { state: 'peer_accepted', at: nowIso } },
            revision: 1,
            createdAt: env.createdAt,
            updatedAt: nowIso,
          };
          const saved = ctx.tx.repo(rentalReservationRepo).put(p.reservationId, reservation, { expectedRevision: 0 });
          if (!saved.ok) return saved;
          receivedFrom(ctx, env, me(ctx.actor)).emit(rentalReservationRequestedEvent, {
            aggregate: { type: 'rental_reservation', id: p.reservationId },
            revision: saved.value.revision,
            payload: {
              reservationId: p.reservationId,
              offeringId: p.offeringId,
              renterId: p.renterId,
              ownerId: p.ownerId,
              startsAt: p.startsAt,
              endsAt: p.endsAt,
              units: p.units,
              expiresAt: p.expiresAt,
              requestCid: env.cid,
            },
          });
          return ok({ accepted: true, appliedIds: [p.reservationId] });
        }

        // 4) Inbound rental_confirmation
        if (env.type === RENTAL_CONFIRMATION_SCHEMA) {
          const parsed = rentalConfirmationPayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          const row = ctx.tx.repo(rentalReservationRepo).get(p.reservationId);
          if (!row) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          if (env.author !== row.data.ownerId || p.requestCid !== row.data.requestCid) {
            return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          }
          const expectedHash = computeReservationTermsHash(buildReservationTermsPayload(row.data));
          if (p.termsHash !== expectedHash) {
            return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          }
          if (parseIso(env.createdAt) > parseIso(row.data.expiresAt) || !isWithinReceiptBound(env.createdAt, nowMs)) {
            return err(appError('EXPIRED'));
          }

          const rec = recordStatement(ctx.tx, row.id, env, nowIso);
          if (!rec.ok) return rec;

          // Owner equivocation: decline already held over same requestCid -> freeze!
          if (row.data.status === 'declined' || row.data.declineCid) {
            const frozen: RentalReservation = {
              ...row.data,
              status: 'frozen',
              frozenReason: 'equivocation',
              confirmationCid: env.cid,
              confirmConsentCid: p.confirmConsentCid,
              revision: row.revision + 1,
              updatedAt: nowIso,
            };
            const fSaved = ctx.tx.repo(rentalReservationRepo).put(row.id, frozen, { expectedRevision: row.revision });
            if (!fSaved.ok) return fSaved;
            return ok({ accepted: true, appliedIds: [row.id] });
          }

          // Late confirmation delivered to renter after lapse -> freeze for explicit acceptance!
          const eff = evaluateReservationExpiryInPlace(row.data, principal, nowMs);
          if (row.data.status === 'lapsed' || eff.nextStatus === 'lapsed') {
            const frozen: RentalReservation = {
              ...row.data,
              status: 'frozen',
              frozenReason: 'late_confirmation',
              confirmationCid: env.cid,
              confirmConsentCid: p.confirmConsentCid,
              checklistTemplate: [...p.checklistTemplate],
              revision: row.revision + 1,
              updatedAt: nowIso,
            };
            const fSaved = ctx.tx.repo(rentalReservationRepo).put(row.id, frozen, { expectedRevision: row.revision });
            if (!fSaved.ok) return fSaved;
            return ok({ accepted: true, appliedIds: [row.id] });
          }

          if (row.data.status !== 'requested' && row.data.status !== 'confirmed') {
            return err(appError('CONFLICT_STATE'));
          }

          // Fork check on owner device merge: if confirming exceeds offering quantity, freeze conflicting reservations!
          const offeringRow = ctx.tx.repo(rentalOfferingRepo).get(row.data.offeringId);
          const candidateConfirmed: RentalReservation = {
            ...row.data,
            status: 'confirmed',
            confirmationCid: env.cid,
            confirmConsentCid: p.confirmConsentCid,
            checklistTemplate: [...p.checklistTemplate],
            revision: row.revision + 1,
            updatedAt: nowIso,
          };
          if (offeringRow && offeringRow.data.ownerId === principal) {
            const others = allReservationsForOffering(ctx.tx, offeringRow.id);
            const allWithCand = others.map((r) => (r.id === row.id ? candidateConfirmed : r.data));
            if (hasCapacityExcess(allWithCand, offeringRow.data.quantity)) {
              const frozenSelf: RentalReservation = {
                ...candidateConfirmed,
                status: 'frozen',
                frozenReason: 'fork',
              };
              const s1 = ctx.tx.repo(rentalReservationRepo).put(row.id, frozenSelf, { expectedRevision: row.revision });
              if (!s1.ok) return s1;
              const applied = [row.id];
              for (const other of others) {
                if (other.id === row.id || !CAPACITY_BLOCKING_STATUSES.has(other.data.status)) continue;
                const overlaps =
                  parseIso(other.data.occupiedFrom) < parseIso(candidateConfirmed.occupiedUntil) &&
                  parseIso(candidateConfirmed.occupiedFrom) < parseIso(other.data.occupiedUntil);
                if (overlaps && other.data.status === 'confirmed') {
                  const sOther = ctx.tx.repo(rentalReservationRepo).put(
                    other.id,
                    {
                      ...other.data,
                      status: 'frozen',
                      frozenReason: 'fork',
                      revision: other.revision + 1,
                      updatedAt: nowIso,
                    },
                    { expectedRevision: other.revision },
                  );
                  if (sOther.ok) applied.push(other.id);
                }
              }
              return ok({ accepted: true, appliedIds: applied });
            }
          }

          const saved = ctx.tx.repo(rentalReservationRepo).put(row.id, candidateConfirmed, { expectedRevision: row.revision });
          if (!saved.ok) return saved;
          receivedFrom(ctx, env, me(ctx.actor)).emit(rentalReservationConfirmedEvent, {
            aggregate: { type: 'rental_reservation', id: row.id },
            revision: saved.value.revision,
            payload: {
              reservationId: row.id,
              offeringId: candidateConfirmed.offeringId,
              renterId: candidateConfirmed.renterId,
              ownerId: candidateConfirmed.ownerId,
              parties: [...makeRentalEventParties(candidateConfirmed.ownerId, candidateConfirmed.renterId)],
              startsAt: candidateConfirmed.startsAt,
              endsAt: candidateConfirmed.endsAt,
              occupiedFrom: candidateConfirmed.occupiedFrom,
              occupiedUntil: candidateConfirmed.occupiedUntil,
              rent: candidateConfirmed.rent,
              lateFeeTerms: candidateConfirmed.lateFeeTerms,
              cancellationPolicy: candidateConfirmed.cancellationPolicy,
              declaredValue: candidateConfirmed.declaredValue,
              checklistTemplate: candidateConfirmed.checklistTemplate,
              requestCid: candidateConfirmed.requestCid,
              confirmationCid: env.cid,
            },
          });
          return ok({ accepted: true, appliedIds: [row.id] });
        }

        // 5) Inbound rental_cancellation
        if (env.type === RENTAL_CANCELLATION_SCHEMA) {
          const parsed = rentalCancellationPayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          const row = ctx.tx.repo(rentalReservationRepo).get(p.reservationId);
          if (!row) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const fromOwner = env.author === row.data.ownerId;
          const fromRenter = env.author === row.data.renterId;
          if (!fromOwner && !fromRenter) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));

          // V10 role enforcement
          if (p.reason === 'renter' && !fromRenter) {
            return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          }
          if (
            (p.reason === 'owner' ||
              p.reason === 'declined' ||
              p.reason === 'conflict' ||
              p.reason === 'offering_unavailable' ||
              p.reason === 'expired') &&
            !fromOwner
          ) {
            return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          }

          const rec = recordStatement(ctx.tx, row.id, env, nowIso);
          if (!rec.ok) return rec;

          // Locally derived reasons 'expired' and 'no_handoff' never cancel on receipt alone; apply receiver's own deadline check.
          if (p.reason === 'expired') {
            if (nowMs <= parseIso(row.data.expiresAt)) {
              return ok({ accepted: true, appliedIds: [] as string[] });
            }
          }
          if (p.reason === 'no_handoff') {
            if (nowMs < parseIso(row.data.startsAt) + NO_HANDOFF_AFTER_MS) {
              return ok({ accepted: true, appliedIds: [] as string[] });
            }
          }

          // Owner equivocation: post-confirmation owner decline or owner cancellation missing confirmationCid -> freeze!
          if (
            fromOwner &&
            row.data.confirmationCid &&
            (p.reason === 'declined' || (p.reason === 'owner' && p.confirmationCid !== row.data.confirmationCid))
          ) {
            const frozen: RentalReservation = {
              ...row.data,
              status: 'frozen',
              frozenReason: 'equivocation',
              declineCid: env.cid,
              revision: row.revision + 1,
              updatedAt: nowIso,
            };
            const fSaved = ctx.tx.repo(rentalReservationRepo).put(row.id, frozen, { expectedRevision: row.revision });
            if (!fSaved.ok) return fSaved;
            return ok({ accepted: true, appliedIds: [row.id] });
          }

          if (row.data.status === 'closed' || row.data.status === 'cancelled') {
            return ok({ accepted: true, appliedIds: [] as string[] });
          }

          const isDecline =
            (row.data.status === 'requested' || row.data.status === 'lapsed') &&
            fromOwner &&
            (p.reason === 'declined' || p.reason === 'offering_unavailable' || p.reason === 'conflict' || p.reason === 'expired');

          // Fee Deal: owner vault opens fee Deal when accepting renter cancellation after free period.
          let feeDealId = row.data.feeDealId;
          const effCancelMs = isWithinReceiptBound(env.createdAt, nowMs) ? parseIso(env.createdAt) : nowMs;
          const freeCutoffMs = parseIso(row.data.startsAt) - row.data.cancellationPolicy.freeUntilHours * HOUR_MS;
          const feeMinor = moneyWireToBigInt(row.data.cancellationPolicy.fee);
          if (
            fromRenter &&
            p.reason === 'renter' &&
            (row.data.status === 'confirmed' || row.data.status === 'handoff_pending' || row.data.status === 'frozen') &&
            effCancelMs > freeCutoffMs &&
            feeMinor.ok &&
            feeMinor.value > 0n
          ) {
            feeDealId = deriveDealId({ type: 'rental_cancellation_fee', id: row.id }, env.cid);
            if (principal === row.data.ownerId && options.dealPort) {
              const opened = await options.dealPort.open(ctx, {
                contextRef: { type: 'rental_cancellation_fee', id: row.id },
                contextCid: env.cid,
                parties: makeDealParties(row.data.renterId, row.data.ownerId),
                obligations: makeSingleObligation({
                  obligationId: `fee:${row.id}`,
                  payerId: row.data.renterId,
                  payeeId: row.data.ownerId,
                  amount: row.data.cancellationPolicy.fee,
                  purpose: 'other',
                }),
                recipients: makeDealRecipients(row.data.ownerId, row.data.renterId),
                expiresInDays: 30,
              });
              if (opened.ok) feeDealId = opened.value.dealId;
            }
          }

          const next: RentalReservation = {
            ...row.data,
            status: isDecline ? 'declined' : 'cancelled',
            cancelReason: p.reason,
            cancelledBy: env.author,
            ...(isDecline ? { declineCid: env.cid } : { cancellationCid: env.cid }),
            ...(feeDealId ? { feeDealId } : {}),
            ...(row.data.dealId ? { dealCancelPending: true } : {}),
            revision: row.revision + 1,
            updatedAt: nowIso,
          };
          const saved = ctx.tx.repo(rentalReservationRepo).put(row.id, next, { expectedRevision: row.revision });
          if (!saved.ok) return saved;
          receivedFrom(ctx, env, me(ctx.actor)).emit(rentalReservationCancelledEvent, {
            aggregate: { type: 'rental_reservation', id: row.id },
            revision: saved.value.revision,
            payload: {
              reservationId: row.id,
              ownerId: next.ownerId,
              renterId: next.renterId,
              cancelledBy: env.author,
              reason: p.reason,
              freedFrom: next.occupiedFrom,
              freedUntil: next.occupiedUntil,
              ...(feeDealId ? { feeDealId } : {}),
            },
          });
          return ok({ accepted: true, appliedIds: [row.id] });
        }

        // 6) Inbound reservation_frozen
        if (env.type === RENTAL_RESERVATION_FROZEN_SCHEMA) {
          const parsed = reservationFrozenPayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          const row = ctx.tx.repo(rentalReservationRepo).get(p.reservationId);
          if (!row) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const expectedSigner = p.reason === 'late_confirmation' ? row.data.renterId : row.data.ownerId;
          if (env.author !== expectedSigner) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const rec = recordStatement(ctx.tx, row.id, env, nowIso);
          if (!rec.ok) return rec;
          const saved = ctx.tx.repo(rentalReservationRepo).put(
            row.id,
            {
              ...row.data,
              status: 'frozen',
              frozenReason: p.reason,
              revision: row.revision + 1,
              updatedAt: nowIso,
            },
            { expectedRevision: row.revision },
          );
          if (!saved.ok) return saved;
          return ok({ accepted: true, appliedIds: [row.id] });
        }

        // 7) Inbound reservation_renegotiation
        if (env.type === RENTAL_RESERVATION_RENEGOTIATION_SCHEMA) {
          const parsed = reservationRenegotiationPayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          const row = ctx.tx.repo(rentalReservationRepo).get(p.reservationId);
          if (!row) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          if (env.author !== row.data.ownerId && env.author !== row.data.renterId) {
            return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          }
          if (row.data.status !== 'frozen') return err(appError('CONFLICT_STATE'));
          const rec = recordStatement(ctx.tx, row.id, env, nowIso);
          if (!rec.ok) return rec;

          if (p.kind === 'accept_late_confirmation') {
            if (env.author !== row.data.renterId || p.confirmationCid !== row.data.confirmationCid) {
              return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
            }
            const next: RentalReservation = {
              ...row.data,
              status: 'confirmed',
              renegotiationHistory: [...row.data.renegotiationHistory, env.cid],
              revision: row.revision + 1,
              updatedAt: nowIso,
            };
            delete (next as { frozenReason?: unknown }).frozenReason;
            delete (next as { pendingRenegotiation?: unknown }).pendingRenegotiation;
            const saved = ctx.tx.repo(rentalReservationRepo).put(row.id, next, { expectedRevision: row.revision });
            if (!saved.ok) return saved;
            receivedFrom(ctx, env, me(ctx.actor)).emit(rentalReservationConfirmedEvent, {
              aggregate: { type: 'rental_reservation', id: row.id },
              revision: saved.value.revision,
              payload: {
                reservationId: row.id,
                offeringId: next.offeringId,
                renterId: next.renterId,
                ownerId: next.ownerId,
                parties: [...makeRentalEventParties(next.ownerId, next.renterId)],
                startsAt: next.startsAt,
                endsAt: next.endsAt,
                occupiedFrom: next.occupiedFrom,
                occupiedUntil: next.occupiedUntil,
                rent: next.rent,
                lateFeeTerms: next.lateFeeTerms,
                cancellationPolicy: next.cancellationPolicy,
                declaredValue: next.declaredValue,
                checklistTemplate: next.checklistTemplate,
                requestCid: next.requestCid,
                confirmationCid: next.confirmationCid!,
              },
            });
            return ok({ accepted: true, appliedIds: [row.id] });
          }

          if (p.kind === 'new_terms') {
            const saved = ctx.tx.repo(rentalReservationRepo).put(
              row.id,
              {
                ...row.data,
                pendingRenegotiation: {
                  renegotiationCid: env.cid,
                  kind: 'new_terms',
                  proposerId: env.author,
                  ...(p.startsAt ? { startsAt: p.startsAt } : {}),
                  ...(p.endsAt ? { endsAt: p.endsAt } : {}),
                  ...(p.units !== undefined ? { units: p.units } : {}),
                  signers: [env.author],
                },
                revision: row.revision + 1,
                updatedAt: nowIso,
              },
              { expectedRevision: row.revision },
            );
            if (!saved.ok) return saved;
            return ok({ accepted: true, appliedIds: [row.id] });
          }

          // cosign
          const pending = row.data.pendingRenegotiation;
          if (!pending || pending.renegotiationCid !== p.renegotiationCid || pending.signers.includes(env.author)) {
            return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          }
          const nextStarts = pending.startsAt ?? row.data.startsAt;
          const nextEnds = pending.endsAt ?? row.data.endsAt;
          const nextUnits = pending.units ?? row.data.units;
          const occ = computeOccupiedInterval(nextStarts, nextEnds, row.data.bufferBeforeMinutes, row.data.bufferAfterMinutes);
          if (!occ.ok) return occ;
          const offeringRow = ctx.tx.repo(rentalOfferingRepo).get(row.data.offeringId);
          if (offeringRow) {
            const others = allReservationsForOffering(ctx.tx, offeringRow.id).map((r) => r.data);
            if (!fitsCapacity(others, occ.value.fromMs, occ.value.untilMs, nextUnits, offeringRow.data.quantity, row.id)) {
              return err(rentalsAvailabilityErrors.make('RENTALS_INTERVAL_CONFLICT'));
            }
          }
          const next: RentalReservation = {
            ...row.data,
            startsAt: nextStarts,
            endsAt: nextEnds,
            occupiedFrom: occ.value.occupiedFrom,
            occupiedUntil: occ.value.occupiedUntil,
            units: nextUnits,
            status: 'confirmed',
            renegotiationHistory: [...row.data.renegotiationHistory, pending.renegotiationCid],
            revision: row.revision + 1,
            updatedAt: nowIso,
          };
          delete (next as { frozenReason?: unknown }).frozenReason;
          delete (next as { pendingRenegotiation?: unknown }).pendingRenegotiation;
          const saved = ctx.tx.repo(rentalReservationRepo).put(row.id, next, { expectedRevision: row.revision });
          if (!saved.ok) return saved;
          receivedFrom(ctx, env, me(ctx.actor)).emit(rentalReservationConfirmedEvent, {
            aggregate: { type: 'rental_reservation', id: row.id },
            revision: saved.value.revision,
            payload: {
              reservationId: row.id,
              offeringId: next.offeringId,
              renterId: next.renterId,
              ownerId: next.ownerId,
              parties: [...makeRentalEventParties(next.ownerId, next.renterId)],
              startsAt: next.startsAt,
              endsAt: next.endsAt,
              occupiedFrom: next.occupiedFrom,
              occupiedUntil: next.occupiedUntil,
              rent: next.rent,
              lateFeeTerms: next.lateFeeTerms,
              cancellationPolicy: next.cancellationPolicy,
              declaredValue: next.declaredValue,
              checklistTemplate: next.checklistTemplate,
              requestCid: next.requestCid,
              confirmationCid: next.confirmationCid ?? pending.renegotiationCid,
            },
          });
          return ok({ accepted: true, appliedIds: [row.id] });
        }

        return err(appError('UNSUPPORTED_SCHEMA_VERSION'));
      },
    ),
  });

  // ---------------- 11. rentals.offering.get ----------------
  const offeringGet = defineQuery({
    name: 'rentals.offering.get',
    module: AVAILABILITY_MODULE,
    capability: 'rentals.offering.read',
    auth: 'public',
    input: getOfferingInput,
    handler(ctx, input) {
      const row = ctx.tx.repo(rentalOfferingRepo).get(input.offeringId);
      if (!row) return err(appError('NOT_FOUND'));
      return ok({ offering: row.data });
    },
  });

  // ---------------- 12. rentals.availability.list_busy ----------------
  const listBusy = defineQuery({
    name: 'rentals.availability.list_busy',
    module: AVAILABILITY_MODULE,
    capability: 'rentals.offering.read',
    auth: 'public',
    input: listBusyInput,
    handler(ctx, input): Result<{
      readonly blocks: readonly { readonly fromUtc: string; readonly untilUtc: string; readonly units: number }[];
      readonly source: 'own' | 'signed_summary';
      readonly asOf: string;
    }, AppError> {
      const offeringRow = ctx.tx.repo(rentalOfferingRepo).get(input.offeringId);
      if (!offeringRow) return err(appError('NOT_FOUND'));
      const fromMs = parseIso(input.fromUtc);
      const toMs = parseIso(input.toUtc);
      if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs || toMs - fromMs > MAX_HORIZON_DAYS * DAY_MS) {
        return err(appError('VALIDATION_FAILED'));
      }
      const principal = me(ctx.actor);
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      if (!offeringRow.data.isForeignProjection && offeringRow.data.ownerId === principal) {
        const effective = allReservationsForOffering(ctx.tx, offeringRow.id).map((r) => {
          const ev = evaluateReservationExpiryInPlace(r.data, principal, nowMs);
          return ev.changed ? { ...r.data, status: ev.nextStatus } : r.data;
        });
        return ok({
          blocks: buildBusyBlocks(effective, fromMs, toMs, MAX_BUSY_BLOCKS),
          source: 'own' as const,
          asOf: nowIso,
        });
      }
      const summary = ctx.tx.repo(rentalBusySummaryRepo).get(offeringRow.id);
      if (!summary || parseIso(summary.data.expiresAt) <= nowMs) {
        return ok({ blocks: [], source: 'signed_summary' as const, asOf: nowIso });
      }
      const filtered = summary.data.blocks.filter(
        (b) => parseIso(b.fromUtc) < toMs && parseIso(b.untilUtc) > fromMs,
      );
      return ok({
        blocks: filtered.slice(0, MAX_BUSY_BLOCKS),
        source: 'signed_summary' as const,
        asOf: summary.data.asOf,
      });
    },
  });

  // ---------------- 13. rentals.reservation.get ----------------
  const reservationGet = defineQuery({
    name: 'rentals.reservation.get',
    module: AVAILABILITY_MODULE,
    capability: 'rentals.reservation.read_own',
    input: getReservationInput,
    async handler(ctx, input) {
      const principal = me(ctx.actor);
      const row = ctx.tx.repo(rentalReservationRepo).get(input.reservationId);
      if (!row || (row.data.ownerId !== principal && row.data.renterId !== principal)) {
        return err(appError('NOT_FOUND'));
      }
      const ev = evaluateReservationExpiryInPlace(row.data, principal, ctx.clock.now());
      const reservation = ev.changed ? { ...row.data, status: ev.nextStatus } : row.data;

      let consentStatus: CommsConsentVerifyStatus = 'valid';
      if (reservation.consentRevocationId) {
        consentStatus = 'conflicted';
      } else if (options.consentPort) {
        const termsHash = computeReservationTermsHash(buildReservationTermsPayload(reservation));
        const reqVer = await options.consentPort.verify(ctx.tx, {
          consentCid: reservation.requestConsentCid,
          signerId: reservation.renterId,
          subjectType: 'rentals_reservation',
          subjectRef: reservation.id,
          subjectRevisionHash: termsHash,
          statementKey: RESERVATION_REQUEST_CONSENT_KEY,
        });
        if (reqVer.ok && reqVer.value.status !== 'valid') {
          consentStatus = reqVer.value.status;
        } else if (reservation.confirmConsentCid) {
          const confVer = await options.consentPort.verify(ctx.tx, {
            consentCid: reservation.confirmConsentCid,
            signerId: reservation.ownerId,
            subjectType: 'rentals_reservation',
            subjectRef: reservation.id,
            subjectRevisionHash: termsHash,
            statementKey: RESERVATION_CONFIRM_CONSENT_KEY,
          });
          if (confVer.ok) consentStatus = confVer.value.status;
        }
      }
      return ok({ reservation, consentStatus });
    },
  });

  // ---------------- 14. rentals.reservation.list_mine ----------------
  const reservationListMine = defineQuery({
    name: 'rentals.reservation.list_mine',
    module: AVAILABILITY_MODULE,
    capability: 'rentals.reservation.read_own',
    input: listMineInput,
    handler(ctx, input) {
      const principal = me(ctx.actor);
      const limit = input.limit ?? 50;
      const nowMs = ctx.clock.now();

      const seen = new Map<string, RentalReservation>();
      const collect = (where: Partial<Record<'ownerId' | 'renterId' | 'status', string>>) => {
        const page = ctx.tx.repo(rentalReservationRepo).query({ where, limit: 500 });
        if (!page.ok) return;
        for (const r of page.value.items) {
          const ev = evaluateReservationExpiryInPlace(r.data, principal, nowMs);
          const item = ev.changed ? { ...r.data, status: ev.nextStatus } : r.data;
          if (input.status && item.status !== input.status) continue;
          seen.set(r.id, item);
        }
      };

      if (!input.role || input.role === 'owner') collect({ ownerId: principal });
      if (!input.role || input.role === 'renter') collect({ renterId: principal });

      const sorted = [...seen.values()].sort((a, b) => a.id.localeCompare(b.id));
      const startIdx = input.cursor ? sorted.findIndex((r) => r.id > input.cursor!) : 0;
      const slice = startIdx < 0 ? [] : sorted.slice(startIdx, startIdx + limit);
      const hasMore = startIdx >= 0 && startIdx + limit < sorted.length;
      const nextCursor = hasMore ? slice[slice.length - 1]?.id : undefined;
      return ok({ items: slice, ...(nextCursor ? { nextCursor } : {}) });
    },
  });

  // ---------------- Subscribers (9 consumed events) ----------------

  const onHandoffAttested = defineSubscriber({
    name: 'rentals.availability.on_handoff_attested',
    module: AVAILABILITY_MODULE,
    events: [handoffAttestedView],
    async handler(ctx, env) {
      const row = ctx.tx.repo(rentalReservationRepo).get(env.payload.reservationId);
      if (!row || (row.data.status !== 'confirmed' && row.data.status !== 'handoff_pending')) return ok(undefined);
      const principal = me(ctx.actor);
      let dealId = row.data.dealId ?? deriveDealId({ type: 'rental_reservation', id: row.id }, row.data.requestCid);
      if (principal === row.data.ownerId && options.dealPort) {
        const remainingDays = Math.max(1, Math.ceil((parseIso(row.data.endsAt) - ctx.clock.now()) / DAY_MS));
        const opened = await options.dealPort.open(ctx as unknown as CommandContext, {
          contextRef: { type: 'rental_reservation', id: row.id },
          contextCid: row.data.requestCid,
          parties: makeDealParties(row.data.renterId, row.data.ownerId),
          obligations: makeSingleObligation({
            obligationId: `rent:${row.id}`,
            payerId: row.data.renterId,
            payeeId: row.data.ownerId,
            amount: row.data.rent,
            purpose: 'rent',
          }),
          recipients: makeDealRecipients(row.data.ownerId, row.data.renterId),
          expiresInDays: Math.min(90, remainingDays + 14),
        });
        if (opened.ok) dealId = opened.value.dealId;
      }
      const saved = ctx.tx.repo(rentalReservationRepo).put(
        row.id,
        {
          ...row.data,
          status: 'in_use',
          dealId,
          revision: row.revision + 1,
          updatedAt: ctx.clock.iso(),
        },
        { expectedRevision: row.revision },
      );
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onRentalOverdue = defineSubscriber({
    name: 'rentals.availability.on_rental_overdue',
    module: AVAILABILITY_MODULE,
    events: [rentalOverdueView],
    handler(ctx, env) {
      const row = ctx.tx.repo(rentalReservationRepo).get(env.payload.reservationId);
      if (!row || row.data.status !== 'in_use') return ok(undefined);
      const extendedUntil = new Date(
        Math.max(parseIso(row.data.occupiedUntil), parseIso(env.payload.detectedAt) + row.data.bufferAfterMinutes * MINUTE_MS),
      ).toISOString();
      const saved = ctx.tx.repo(rentalReservationRepo).put(
        row.id,
        {
          ...row.data,
          status: 'overdue',
          occupiedUntil: extendedUntil,
          revision: row.revision + 1,
          updatedAt: ctx.clock.iso(),
        },
        { expectedRevision: row.revision },
      );
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onReturnAttested = defineSubscriber({
    name: 'rentals.availability.on_return_attested',
    module: AVAILABILITY_MODULE,
    events: [returnAttestedView],
    handler(ctx, env) {
      const row = ctx.tx.repo(rentalReservationRepo).get(env.payload.reservationId);
      if (!row || (row.data.status !== 'in_use' && row.data.status !== 'overdue')) return ok(undefined);
      const newOccupiedUntil = new Date(
        parseIso(env.payload.effectiveReturnedAt) + row.data.bufferAfterMinutes * MINUTE_MS,
      ).toISOString();
      const saved = ctx.tx.repo(rentalReservationRepo).put(
        row.id,
        {
          ...row.data,
          status: 'returned',
          occupiedUntil: newOccupiedUntil,
          revision: row.revision + 1,
          updatedAt: ctx.clock.iso(),
        },
        { expectedRevision: row.revision },
      );
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onRentalClosed = defineSubscriber({
    name: 'rentals.availability.on_rental_closed',
    module: AVAILABILITY_MODULE,
    events: [rentalClosedView],
    handler(ctx, env) {
      const row = ctx.tx.repo(rentalReservationRepo).get(env.payload.reservationId);
      if (!row || row.data.status === 'closed' || row.data.status === 'cancelled') return ok(undefined);
      const closedWithoutReturn =
        row.data.status === 'in_use' || row.data.status === 'overdue';
      const saved = ctx.tx.repo(rentalReservationRepo).put(
        row.id,
        {
          ...row.data,
          status: 'closed',
          ...(closedWithoutReturn ? { occupiedUntil: env.payload.closedAt } : {}),
          revision: row.revision + 1,
          updatedAt: ctx.clock.iso(),
        },
        { expectedRevision: row.revision },
      );
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onListingUnpublished = defineSubscriber({
    name: 'rentals.availability.on_listing_unpublished',
    module: AVAILABILITY_MODULE,
    events: [listingUnpublishedView],
    handler(ctx, env) {
      const offerings = ctx.tx.repo(rentalOfferingRepo).query({ where: { listingId: env.payload.listingId }, limit: 100 });
      if (!offerings.ok) return offerings;
      for (const row of offerings.value.items) {
        if (row.data.status !== 'active') continue;
        const next: RentalOffering = {
          ...row.data,
          status: 'paused',
          withdrawReason: 'listing_unavailable',
          revision: row.revision + 1,
          updatedAt: ctx.clock.iso(),
        };
        const saved = ctx.tx.repo(rentalOfferingRepo).put(row.id, next, { expectedRevision: row.revision });
        if (!saved.ok) return saved;
        if (row.data.projectionCid) {
          ctx.emit(rentalOfferingWithdrawnEvent, {
            aggregate: { type: 'rental_offering', id: row.id },
            revision: saved.value.revision,
            payload: {
              offeringId: row.id,
              ownerId: row.data.ownerId,
              listingId: row.data.listingId,
              projectionCid: row.data.projectionCid,
              reason: 'listing_unavailable',
            },
          });
        }
        const declined = declineOpenRequestsForOffering(ctx as unknown as CommandContext, next, 'offering_unavailable');
        if (!declined.ok) return declined;
      }
      return ok(undefined);
    },
  });

  const onBlockAdded = defineSubscriber({
    name: 'rentals.availability.on_block_added',
    module: AVAILABILITY_MODULE,
    events: [blockAddedView],
    handler(ctx, env) {
      const principal = me(ctx.actor);
      const { blockerDid, blockedDid } = env.payload;
      const all = ctx.tx.repo(rentalReservationRepo).query({ limit: 500 });
      if (!all.ok) return all;
      const nowIso = ctx.clock.iso();
      for (const row of all.value.items) {
        const pairMatch =
          (row.data.ownerId === blockerDid && row.data.renterId === blockedDid) ||
          (row.data.ownerId === blockedDid && row.data.renterId === blockerDid);
        if (!pairMatch) continue;
        if (row.data.status === 'requested') {
          if (principal === row.data.ownerId) {
            // Owner cancels locally with reason 'blocked' and sends NOTHING!
            const saved = ctx.tx.repo(rentalReservationRepo).put(
              row.id,
              {
                ...row.data,
                status: 'cancelled',
                cancelReason: 'blocked',
                cancelledBy: principal,
                revision: row.revision + 1,
                updatedAt: nowIso,
              },
              { expectedRevision: row.revision },
            );
            if (!saved.ok) return saved;
            ctx.emit(rentalReservationCancelledEvent, {
              aggregate: { type: 'rental_reservation', id: row.id },
              revision: saved.value.revision,
              payload: {
                reservationId: row.id,
                ownerId: row.data.ownerId,
                renterId: row.data.renterId,
                cancelledBy: principal,
                reason: 'blocked',
                freedFrom: row.data.occupiedFrom,
                freedUntil: row.data.occupiedUntil,
              },
            });
          } else if (principal === row.data.renterId) {
            // Renter cancels own request with signed reason 'renter' (never 'blocked').
            const pub = buildAndPublishStatement(ctx.tx, options, {
              type: RENTAL_CANCELLATION_SCHEMA,
              author: principal,
              createdAt: nowIso,
              seq: nextSeqForSubject(ctx.tx, row.id, principal),
              prev: lastCidForSubject(ctx.tx, row.id, principal),
              payload: { reservationId: row.id, requestCid: row.data.requestCid, reason: 'renter' },
              recipients: [row.data.ownerId],
            });
            if (pub.ok) recordStatement(ctx.tx, row.id, pub.value.envelope, nowIso);
            const saved = ctx.tx.repo(rentalReservationRepo).put(
              row.id,
              {
                ...row.data,
                status: 'cancelled',
                cancelReason: 'renter',
                cancelledBy: principal,
                revision: row.revision + 1,
                updatedAt: nowIso,
              },
              { expectedRevision: row.revision },
            );
            if (!saved.ok) return saved;
            ctx.emit(rentalReservationCancelledEvent, {
              aggregate: { type: 'rental_reservation', id: row.id },
              revision: saved.value.revision,
              payload: {
                reservationId: row.id,
                ownerId: row.data.ownerId,
                renterId: row.data.renterId,
                cancelledBy: principal,
                reason: 'renter',
                freedFrom: row.data.occupiedFrom,
                freedUntil: row.data.occupiedUntil,
              },
            });
          }
        } else {
          // Confirmed and later reservations are unaffected; only notifications are suppressed.
          const saved = ctx.tx.repo(rentalReservationRepo).put(
            row.id,
            {
              ...row.data,
              notificationsSuppressed: true,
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

  const onConsentRevoked = defineSubscriber({
    name: 'rentals.availability.on_consent_revoked',
    module: AVAILABILITY_MODULE,
    events: [consentRevokedView],
    async handler(ctx, env) {
      if (env.payload.subjectType !== 'rentals_reservation') return ok(undefined);
      const row = ctx.tx.repo(rentalReservationRepo).get(env.payload.subjectRef);
      if (!row) return ok(undefined);
      if (row.data.consentRevocationId === env.payload.revocationId) return ok(undefined);

      const matchedRequest = env.payload.revokedIds.includes(row.data.requestConsentCid);
      const matchedConfirm = Boolean(row.data.confirmConsentCid && env.payload.revokedIds.includes(row.data.confirmConsentCid));
      if (!matchedRequest && !matchedConfirm) return ok(undefined);

      // Cross-check with comms.consent.verify; never freeze on the event alone.
      let shouldFreeze = false;
      if (options.consentPort) {
        const termsHash = computeReservationTermsHash(buildReservationTermsPayload(row.data));
        const verifyTarget = matchedRequest
          ? { consentCid: row.data.requestConsentCid, signerId: row.data.renterId, statementKey: RESERVATION_REQUEST_CONSENT_KEY }
          : { consentCid: row.data.confirmConsentCid!, signerId: row.data.ownerId, statementKey: RESERVATION_CONFIRM_CONSENT_KEY };
        const res = await options.consentPort.verify(ctx.tx, {
          ...verifyTarget,
          subjectType: 'rentals_reservation',
          subjectRef: row.id,
          subjectRevisionHash: termsHash,
        });
        if (res.ok && (res.value.status === 'revoked' || res.value.status === 'conflicted')) {
          shouldFreeze = true;
        }
      }
      if (!shouldFreeze) return ok(undefined);

      const canFreeze =
        row.data.status === 'requested' || row.data.status === 'confirmed' || row.data.status === 'handoff_pending';
      if (!canFreeze) return ok(undefined);

      const saved = ctx.tx.repo(rentalReservationRepo).put(
        row.id,
        {
          ...row.data,
          status: 'frozen',
          frozenReason: 'consent_conflict',
          consentRevocationId: env.payload.revocationId,
          revision: row.revision + 1,
          updatedAt: ctx.clock.iso(),
        },
        { expectedRevision: row.revision },
      );
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onDealCancelled = defineSubscriber({
    name: 'rentals.availability.on_deal_cancelled',
    module: AVAILABILITY_MODULE,
    events: [dealCancelledView],
    handler(ctx, env) {
      const ref = env.payload.contextRef;
      if (!ref || (ref.type !== 'rental_reservation' && ref.type !== 'rental_cancellation_fee')) return ok(undefined);
      const row = ctx.tx.repo(rentalReservationRepo).get(ref.id);
      if (!row || !row.data.dealCancelPending) return ok(undefined);
      const next: RentalReservation = { ...row.data, revision: row.revision + 1, updatedAt: ctx.clock.iso() };
      delete (next as { dealCancelPending?: unknown }).dealCancelPending;
      const saved = ctx.tx.repo(rentalReservationRepo).put(row.id, next, { expectedRevision: row.revision });
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onPrivacyDeletion = defineSubscriber({
    name: 'rentals.availability.on_privacy_deletion',
    module: AVAILABILITY_MODULE,
    events: [privacyDeletionCompletedView],
    handler(ctx, env) {
      const { deletedDid, pseudonymDid } = env.payload;
      const all = ctx.tx.repo(rentalReservationRepo).query({ limit: 500 });
      if (!all.ok) return all;
      for (const row of all.value.items) {
        if (row.data.ownerId !== deletedDid && row.data.renterId !== deletedDid) continue;
        const saved = ctx.tx.repo(rentalReservationRepo).put(
          row.id,
          {
            ...row.data,
            ownerId: row.data.ownerId === deletedDid ? pseudonymDid : row.data.ownerId,
            renterId: row.data.renterId === deletedDid ? pseudonymDid : row.data.renterId,
            ...(row.data.cancelledBy === deletedDid ? { cancelledBy: pseudonymDid } : {}),
            revision: row.revision + 1,
            updatedAt: ctx.clock.iso(),
          },
          { expectedRevision: row.revision },
        );
        if (!saved.ok) return saved;
      }
      return ok(undefined);
    },
  });

  const commands = [
    offeringCreate,
    offeringRevise,
    offeringPublish,
    offeringWithdraw,
    publishBusy,
    reservationRequest,
    reservationConfirm,
    reservationCancel,
    reservationRenegotiate,
    reservationReceive,
  ] as const;

  const queries = [
    offeringGet,
    listBusy,
    reservationGet,
    reservationListMine,
  ] as const;

  const subscribers = [
    onHandoffAttested,
    onRentalOverdue,
    onReturnAttested,
    onRentalClosed,
    onListingUnpublished,
    onBlockAdded,
    onConsentRevoked,
    onDealCancelled,
    onPrivacyDeletion,
  ] as const;

  const all: readonly AnyDefinition[] = [...commands, ...queries, ...subscribers];
  return {
    commands,
    queries,
    subscribers,
    all,
    contextTermsPort: createAvailabilityContextTermsPort(),
  };
}
