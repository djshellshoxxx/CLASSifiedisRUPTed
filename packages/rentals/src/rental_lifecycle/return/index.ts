// F05.S02.M02 Rental return — return condition report, evidence-bounded late-fee math,
// owner receipt/contest/waiver, not-returned grace period, bilateral completion, WaiverStatusPort & ContextTermsPort.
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
  CLOCK_SKEW_MS,
  DAY_MS,
  HOUR_MS,
  MINUTE_MS,
  RECEIPT_BOUND_MS,
  actorDidSchema,
  boundedPlainNote,
  buildAndPublishStatement,
  checklistItemSchema,
  cidSchema,
  cmpMoneyWires,
  isWithinReceiptBound,
  makeDealParties,
  makeDealRecipients,
  makeRentalEventParties,
  makeSingleObligation,
  moneyWireToBigInt,
  moneyWiresEqual,
  nonNegativeMoneySchema,
  photoRefSchema,
  rentalReservationRepo,
  rentalStatementRepo,
  rentalsBaseErrors,
  resolveLocalPrincipal,
  verifyInboundEnvelope,
  verifyPhotoBytes,
  type ChecklistItem,
  type MoneyWire,
  type PhotoRef,
  type RentalsCommonPorts,
  type StoredStatementEnvelope,
} from '../../rental_catalog/availability/index.ts';
import {
  TERMINAL_DEPOSIT_STATES,
  rentalDepositAgreedEvent,
  rentalDepositFundedEvent,
  rentalDepositReleasedEvent,
  rentalDepositRepo,
  type WaiverStatusPort,
} from '../../rental_catalog/deposits/index.ts';
import {
  computeChecklistDiff,
  rentalHandoffAttestedEvent,
  rentalHandoffRepo,
  type RentalHandoff,
} from '../handoff/index.ts';
import {
  LATE_FEE_ADJUSTMENT_SCHEMA,
  NOT_RETURNED_DECLARATION_SCHEMA,
  OWNER_RECEIPT_SCHEMA,
  RENTAL_COMPLETION_SCHEMA,
  RETURN_ATTESTATION_SCHEMA,
  RETURN_INBOUND_STATEMENT_TYPES,
  RETURN_MODULE,
  RETURN_RENEGOTIATION_SCHEMA,
  RETURN_REPORT_SCHEMA,
  RETURN_WAIVER_SCHEMA,
  computeEffectiveReturnedAt,
  computeLateFee,
  computeRentalCompletionCid,
  conditionVerdictSchema,
  rentalClosedEvent,
  rentalOverdueEvent,
  rentalReturnAttestedEvent,
  rentalReturnQuarantineRepo,
  rentalReturnRepo,
  rentalsReturnErrors,
  type CloseReason,
  type ClosureChecks,
  type DeliveryLabel,
  type RentalReturn,
} from './schema.ts';

export * from './schema.ts';

const DAMAGE_WINDOW_MS = 7 * DAY_MS;
const OWNER_SILENCE_MS = 72 * HOUR_MS;
const NOT_RETURNED_GRACE_MS = 30 * DAY_MS;
const COMPLETION_FALLBACK_MS = 7 * DAY_MS;
const UNCONFIRMED_OR_FROZEN_CLOSE_MS = 30 * DAY_MS;

const RETURN_QUARANTINE_CODES: readonly AppError['code'][] = [
  'RENTALS_STATEMENT_INVALID',
  'UNSUPPORTED_SCHEMA_VERSION',
  'RENTALS_REPORT_STALE',
  'RENTALS_PHOTO_METADATA',
  'RENTALS_FEE_ADJUST_INVALID',
  'COMMS_ATTACHMENT_TOO_LARGE',
  'VALIDATION_FAILED',
  'CONFLICT_STATE',
];

const NOT_RETURNED_CLOSING_OUTCOMES = new Set<string>([
  'accepted',
  'counter_accepted',
  'refund_claimed',
  'dispute_unresolved',
]);

// ---------------- Consumed event views ----------------

const damageClaimedView = defineEvent(
  'rentals.damage.claimed',
  1,
  'P2',
  z.object({
    claimId: uuidv7String(),
    reservationId: uuidv7String(),
    kind: z.enum(['damage', 'missing_parts', 'not_returned']),
  }),
);

const damageResolvedView = defineEvent(
  'rentals.damage.resolved',
  1,
  'P2',
  z.object({
    claimId: uuidv7String(),
    reservationId: uuidv7String(),
    kind: z.enum(['damage', 'missing_parts', 'not_returned']),
    outcome: z.string().min(1).max(64),
  }),
);

const dealCancelledView = defineEvent(
  'commerce.deal.cancelled',
  1,
  'P2',
  z.object({
    dealId: z.string(),
    contextRef: z.object({ type: z.string(), id: z.string() }).optional(),
  }),
);

const blockAddedView = defineEvent(
  'identity.block.added',
  1,
  'P3',
  z.object({ blockerDid: actorDidSchema, blockedDid: actorDidSchema }),
);

const privacyDeletionCompletedView = defineEvent(
  'privacy.deletion.completed',
  1,
  'P2',
  z.object({ deletedDid: actorDidSchema, pseudonymDid: actorDidSchema }),
);

// ---------------- Inbound payload schemas ----------------

const returnReportPayloadSchema = z.strictObject({
  returnId: uuidv7String(),
  reservationId: uuidv7String(),
  checklist: z.array(checklistItemSchema).max(30),
  photos: z.array(photoRefSchema).max(20).default([]),
  notes: boundedPlainNote(1000).optional(),
  returnedAtClaim: timestamp(),
  transportAck: z.strictObject({ relayId: z.string().min(1).max(256), at: timestamp() }).optional(),
});

const returnAttestationPayloadSchema = z.strictObject({
  returnId: uuidv7String(),
  reservationId: uuidv7String(),
  reportCid: cidSchema,
  conditionVerdict: conditionVerdictSchema,
  lateFee: nonNegativeMoneySchema.optional(),
});

const ownerReceiptPayloadSchema = z.strictObject({
  returnId: uuidv7String(),
  reservationId: uuidv7String(),
  reportCid: cidSchema.optional(),
  verdict: z.enum(['received', 'not_received', 'differs']),
  receivedAtClaim: timestamp().optional(),
  checklist: z.array(checklistItemSchema).max(30).optional(),
  photos: z.array(photoRefSchema).max(20).default([]),
  notes: boundedPlainNote(1000).optional(),
  conditionVerdict: conditionVerdictSchema.optional(),
  lateFee: nonNegativeMoneySchema.optional(),
});

const lateFeeAdjustmentPayloadSchema = z.strictObject({
  returnId: uuidv7String(),
  reservationId: uuidv7String(),
  newLateFee: nonNegativeMoneySchema,
  reason: boundedPlainNote(500),
});

const returnWaiverPayloadSchema = z.strictObject({
  returnId: uuidv7String(),
  reservationId: uuidv7String(),
});

const notReturnedDeclarationPayloadSchema = z.strictObject({
  returnId: uuidv7String(),
  reservationId: uuidv7String(),
  note: boundedPlainNote(500).optional(),
});

const returnRenegotiationPayloadSchema = z.strictObject({
  returnId: uuidv7String(),
  standingCid: cidSchema.optional(),
  voidCids: z.array(cidSchema).max(10),
  renegotiationCid: cidSchema.optional(),
});

const rentalCompletionPayloadSchema = z.strictObject({
  returnId: uuidv7String(),
  reservationId: uuidv7String(),
  completionCid: cidSchema,
  closedAtClaim: timestamp(),
});

// ---------------- Helpers ----------------

function nextSeq(tx: ReadScope, returnId: string, author: string): number {
  const res = tx.repo(rentalStatementRepo).query({ where: { subjectId: returnId }, limit: 500 });
  if (!res.ok) return 1;
  let maxSeq = 0;
  for (const row of res.value.items) {
    if (row.data.author === author && row.data.seq > maxSeq) maxSeq = row.data.seq;
  }
  return maxSeq + 1;
}

function lastCid(tx: ReadScope, returnId: string, author: string): string | null {
  const res = tx.repo(rentalStatementRepo).query({ where: { subjectId: returnId }, limit: 500 });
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

function storeStmt(tx: WriteScope, returnId: string, env: StoredStatementEnvelope, nowIso: string): Result<void, AppError> {
  if (tx.repo(rentalStatementRepo).get(env.cid)) return ok(undefined);
  const saved = tx.repo(rentalStatementRepo).put(
    env.cid,
    {
      cid: env.cid,
      subjectId: returnId,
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

function findReturnByReservation(tx: ReadScope, reservationId: string): StoredRecord<RentalReturn> | undefined {
  const res = tx.repo(rentalReturnRepo).query({ where: { reservationId }, limit: 5 });
  return res.ok ? res.value.items[0] : undefined;
}

function findHandoffForReservation(tx: ReadScope, reservationId: string): StoredRecord<RentalHandoff> | undefined {
  const res = tx.repo(rentalHandoffRepo).query({ where: { reservationId }, limit: 5 });
  return res.ok ? res.value.items[0] : undefined;
}

function checkDepositClosureStatus(
  tx: ReadScope,
  reservationId: string,
  nowMs: number,
): { readonly settled: boolean; readonly unsettledDueToOverdue: boolean } {
  const deps = tx.repo(rentalDepositRepo).query({ where: { reservationId }, limit: 20 });
  if (!deps.ok || deps.value.items.length === 0) {
    return { settled: true, unsettledDueToOverdue: false };
  }
  const live = deps.value.items.find((d) => !TERMINAL_DEPOSIT_STATES.has(d.data.state));
  if (!live) return { settled: true, unsettledDueToOverdue: false };
  const decisionOverdue =
    live.data.decisionOverdue ||
    (live.data.state === 'funded' && live.data.decisionDueAt !== undefined && nowMs >= parseIso(live.data.decisionDueAt));
  if (decisionOverdue) {
    return { settled: true, unsettledDueToOverdue: true };
  }
  return { settled: false, unsettledDueToOverdue: false };
}

function computeClosureChecks(
  tx: ReadScope,
  ret: RentalReturn,
  nowMs: number,
): { readonly checks: ClosureChecks; readonly unsettledDueToOverdue: boolean; readonly readyToClose: boolean } {
  const attested = Boolean(ret.attestationCid && ret.returnConditionCid);
  const damageWindowOver = Boolean(
    ret.damageWindowEndsAt && nowMs >= parseIso(ret.damageWindowEndsAt) + RECEIPT_BOUND_MS,
  );
  const ownerWaivedDamage = Boolean(ret.waiverCid);
  const noOpenDamageClaim = ret.openDamageClaimIds.length === 0;
  const dep = checkDepositClosureStatus(tx, ret.reservationId, nowMs);
  const depositSettled = dep.settled && (!ret.depositPending || dep.settled);

  const checks: ClosureChecks = {
    attested,
    damageWindowOver,
    ownerWaivedDamage,
    noOpenDamageClaim,
    depositSettled,
  };
  const readyToClose = attested && (damageWindowOver || ownerWaivedDamage) && noOpenDamageClaim && depositSettled;
  return { checks, unsettledDueToOverdue: dep.unsettledDueToOverdue, readyToClose };
}

function deriveDeliveryLabel(ret: RentalReturn): DeliveryLabel {
  if (ret.attestationCid || ret.receiptCid) return 'owner_responded';
  if (ret.transportAck) return 'relay_received';
  return 'not_yet_delivered';
}

function validateChecklistIdsAgainstHandoff(
  checklist: readonly ChecklistItem[],
  handoff: RentalHandoff | undefined,
): boolean {
  if (!handoff) return checklist.length <= 30;
  const allowed = new Set(handoff.checklistTemplate.map((t) => t.id));
  const seen = new Set<string>();
  for (const item of checklist) {
    if (!allowed.has(item.id) || seen.has(item.id)) return false;
    seen.add(item.id);
  }
  return true;
}

async function verifyAndHoldReturnPhotos(
  tx: WriteScope,
  photos: readonly PhotoRef[],
  ports: RentalsCommonPorts,
): Promise<Result<{ readonly photos: readonly PhotoRef[]; readonly missingPhotos: readonly string[] }, AppError>> {
  const verified: PhotoRef[] = [];
  const missing: string[] = [];
  for (const p of photos) {
    if (p.heldLocally || ports.attachmentPort?.hasLocalCopy?.(tx, p.blobId)) {
      verified.push({ ...p, heldLocally: true });
      continue;
    }
    if (!ports.attachmentPort) {
      verified.push({ ...p });
      if (!p.heldLocally) missing.push(p.blobId);
      continue;
    }
    const dl = await ports.attachmentPort.download(tx, p.attachmentId, p.blobId);
    if (!dl.ok) {
      if (dl.error.code === 'NOT_FOUND') {
        verified.push({ ...p, heldLocally: false });
        missing.push(p.blobId);
        continue;
      }
      return dl;
    }
    const checked = verifyPhotoBytes(dl.value.bytes, p.blobId);
    if (!checked.ok) return checked;
    if (ports.attachmentPort.storeLocalCopy) {
      const stored = ports.attachmentPort.storeLocalCopy(tx, checked.value.blobId, checked.value.bytes);
      if (!stored.ok) return stored;
    }
    verified.push({ ...p, blobId: checked.value.blobId, heldLocally: true });
  }
  return ok({ photos: verified, missingPhotos: missing });
}

function evaluateReturnClocks(tx: ReadScope, ret: RentalReturn, nowMs: number, nowIso: string): RentalReturn {
  let cur = ret;
  if (cur.state === 'closed') return cur;

  if (cur.state === 'due' && nowMs >= parseIso(cur.graceUntil)) {
    cur = { ...cur, state: 'overdue', overdueDetectedAt: cur.overdueDetectedAt ?? nowIso, updatedAt: nowIso };
  }
  if (cur.state === 'awaiting_owner' && cur.silenceDeadline && nowMs >= parseIso(cur.silenceDeadline)) {
    // Owner silence stops late-fee accrual at effectiveReturnedAt; NEVER attests!
    cur = { ...cur, state: 'renter_reported_unconfirmed', updatedAt: nowIso };
  }
  if (
    cur.state === 'renter_reported_unconfirmed' &&
    cur.silenceDeadline &&
    cur.openDamageClaimIds.length === 0 &&
    nowMs >= parseIso(cur.silenceDeadline) + UNCONFIRMED_OR_FROZEN_CLOSE_MS
  ) {
    cur = { ...cur, state: 'closed', closeReason: 'owner_silent', closedAt: nowIso, updatedAt: nowIso };
  }
  if (cur.state === 'frozen' && cur.frozenAt && nowMs >= parseIso(cur.frozenAt) + UNCONFIRMED_OR_FROZEN_CLOSE_MS) {
    cur = { ...cur, state: 'closed', closeReason: 'unresolved', closedAt: nowIso, updatedAt: nowIso };
  }
  if (
    cur.state === 'completion_pending' &&
    cur.completionOfferedAt &&
    nowMs >= parseIso(cur.completionOfferedAt) + COMPLETION_FALLBACK_MS
  ) {
    const dep = checkDepositClosureStatus(tx, cur.reservationId, nowMs);
    const reason: CloseReason = dep.unsettledDueToOverdue ? 'deposit_unsettled' : 'completed';
    if (cur.attestedBy === 'both' && cur.reportCid) {
      cur = {
        ...cur,
        state: 'closed',
        closeReason: reason,
        completionCid: cur.reportCid,
        completionKind: 'return_attestation',
        closedAt: nowIso,
        updatedAt: nowIso,
      };
    } else {
      const next: RentalReturn = {
        ...cur,
        state: 'closed',
        closeReason: reason,
        closedAt: nowIso,
        updatedAt: nowIso,
      };
      delete (next as { completionCid?: unknown }).completionCid;
      delete (next as { completionKind?: unknown }).completionKind;
      cur = next;
    }
  }
  const { checks } = computeClosureChecks(tx, cur, nowMs);
  return { ...cur, closureChecks: checks };
}

// ---------------- Ports registered by F05.S02.M02 ----------------

/** WaiverStatusPort implementation registered with F05.S01.M02 Deposits. */
export function createReturnWaiverStatusPort(): WaiverStatusPort {
  return {
    hasVerifiedDamageWaiver(tx: ReadScope, reservationId: string): boolean {
      const row = findReturnByReservation(tx, reservationId);
      return Boolean(row?.data.waiverCid);
    },
  };
}

/** ContextTermsPort implementation for `rental_late_fee` registered with F09.S01.M01. */
export function createReturnContextTermsPort(): ContextTermsPort {
  return {
    registeredTypes: () => ['rental_late_fee'],
    openerRole: () => 'payee',
    ownerRole: () => 'payee',
    resolveContext(contextRef: DealContextRef, _contextCid: string, tx?: ReadScope) {
      if (contextRef.type !== 'rental_late_fee') return err(appError('VALIDATION_FAILED'));
      if (!tx) return err(appError('NOT_FOUND'));
      const row = tx.repo(rentalReturnRepo).get(contextRef.id);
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
      if (contextRef.type !== 'rental_late_fee') return err(appError('VALIDATION_FAILED'));
      if (!tx) return err(appError('NOT_FOUND'));
      const row = tx.repo(rentalReturnRepo).get(contextRef.id);
      if (!row) return err(appError('NOT_FOUND'));
      const r = row.data;
      if (obligations.length !== 1) return err(appError('VALIDATION_FAILED'));
      const ob = obligations[0]!;
      const hasOwner = parties.some((p) => p.did === r.ownerId);
      const hasRenter = parties.some((p) => p.did === r.renterId);
      if (!hasOwner || !hasRenter) return err(appError('VALIDATION_FAILED'));
      if (ob.payerId !== r.renterId || ob.payeeId !== r.ownerId || ob.purpose !== 'other') {
        return err(appError('VALIDATION_FAILED'));
      }
      if (r.attestationCid && contextCid !== r.attestationCid && r.receiptCid !== contextCid) {
        return err(appError('VALIDATION_FAILED'));
      }
      if (!moneyWiresEqual(ob.amount, r.lateFee)) {
        return err(appError('VALIDATION_FAILED'));
      }
      return ok(undefined);
    },
  };
}

// ---------------- Command / Query Input Schemas ----------------

export type ReturnModuleOptions = RentalsCommonPorts;

const reportReturnInput = z.strictObject({
  reservationId: uuidv7String(),
  checklist: z.array(checklistItemSchema).max(30),
  photos: z.array(photoRefSchema).max(20).optional(),
  notes: boundedPlainNote(1000).optional(),
  returnedAtClaim: timestamp(),
});

const attestReturnInput = z.strictObject({
  returnId: uuidv7String(),
  expectedRevision: z.int().min(1),
  reportCid: cidSchema,
  conditionVerdict: conditionVerdictSchema,
  lateFee: nonNegativeMoneySchema.optional(),
});

const recordReceivedInput = z.strictObject({
  returnId: uuidv7String(),
  expectedRevision: z.int().min(1),
  receivedAtClaim: timestamp(),
  checklist: z.array(checklistItemSchema).min(1).max(30),
  photos: z.array(photoRefSchema).max(20).optional(),
  notes: boundedPlainNote(1000).optional(),
  conditionVerdict: conditionVerdictSchema,
  lateFee: nonNegativeMoneySchema.optional(),
});

const contestReturnInput = z.strictObject({
  returnId: uuidv7String(),
  expectedRevision: z.int().min(1),
  reportCid: cidSchema,
  verdict: z.enum(['not_received', 'differs']),
  receivedAtClaim: timestamp().optional(),
  checklist: z.array(checklistItemSchema).min(1).max(30).optional(),
  photos: z.array(photoRefSchema).max(20).optional(),
  notes: boundedPlainNote(1000).optional(),
});

const adjustLateFeeInput = z.strictObject({
  returnId: uuidv7String(),
  expectedRevision: z.int().min(1),
  newLateFee: nonNegativeMoneySchema,
  reason: boundedPlainNote(500),
});

const waiveDamageInput = z.strictObject({
  returnId: uuidv7String(),
  expectedRevision: z.int().min(1),
});

const declareNotReturnedInput = z.strictObject({
  returnId: uuidv7String(),
  expectedRevision: z.int().min(1),
  note: boundedPlainNote(500).optional(),
});

const signCompletionInput = z.strictObject({
  returnId: uuidv7String(),
  expectedRevision: z.int().min(1),
  completionCid: cidSchema,
});

const renegotiateReturnInput = z.strictObject({
  returnId: uuidv7String(),
  expectedRevision: z.int().min(1),
  standingCid: cidSchema.optional(),
  voidCids: z.array(cidSchema).max(10),
  renegotiationCid: cidSchema.optional(),
});

const receiveReturnInput = z.strictObject({
  envelope: z.unknown(),
  via: z.string().min(1).max(256).optional(),
});

const getReturnInput = z.strictObject({ returnId: uuidv7String() });
const getForReservationInput = z.strictObject({ reservationId: uuidv7String() });

/** Build all 12 F05.S02.M02 return commands & queries plus 9 lifecycle subscribers. */
export function returnDefinitions(options: ReturnModuleOptions = {}) {
  const me = (actor: Actor) => resolveLocalPrincipal(options, actor);

  async function maybeOpenLateFeeDeal(
    ctx: CommandContext,
    ret: RentalReturn,
    contextCid: string,
    fee: MoneyWire,
  ): Promise<Result<string | undefined, AppError>> {
    const feeMinor = moneyWireToBigInt(fee);
    if (!feeMinor.ok || feeMinor.value <= 0n) return ok(undefined);
    const dealId = deriveDealId({ type: 'rental_late_fee', id: ret.id }, contextCid);
    if (options.dealPort && me(ctx.actor) === ret.ownerId) {
      const opened = await options.dealPort.open(ctx, {
        contextRef: { type: 'rental_late_fee', id: ret.id },
        contextCid,
        parties: makeDealParties(ret.renterId, ret.ownerId),
        obligations: makeSingleObligation({
          obligationId: `late_fee:${ret.id}`,
          payerId: ret.renterId,
          payeeId: ret.ownerId,
          amount: fee,
          purpose: 'other',
        }),
        recipients: makeDealRecipients(ret.ownerId, ret.renterId),
        expiresInDays: 30,
      });
      if (!opened.ok) return opened;
      return ok(opened.value.dealId);
    }
    return ok(dealId);
  }

  function ensureReturnRecord(
    ctx: CommandContext,
    reservationId: string,
  ): Result<StoredRecord<RentalReturn>, AppError> {
    const existing = findReturnByReservation(ctx.tx, reservationId);
    if (existing) return ok(existing);
    const resRow = ctx.tx.repo(rentalReservationRepo).get(reservationId);
    const handoffRow = findHandoffForReservation(ctx.tx, reservationId);
    if (!resRow || !handoffRow || handoffRow.data.state !== 'attested' || !handoffRow.data.reportCid) {
      return err(appError('CONFLICT_STATE'));
    }
    const res = resRow.data;
    const nowMs = ctx.clock.now();
    const nowIso = ctx.clock.iso();
    const graceUntil = new Date(parseIso(res.endsAt) + res.lateFeeTerms.graceMinutes * MINUTE_MS).toISOString();
    const isOverdue = nowMs >= parseIso(graceUntil);
    const returnId = ctx.ids.next();
    const record: RentalReturn = {
      id: returnId,
      tenantId: ctx.tenantId,
      reservationId: res.id,
      ownerId: res.ownerId,
      renterId: res.renterId,
      handoffReportCid: handoffRow.data.reportCid,
      dueAt: res.endsAt,
      graceUntil,
      lateFeeTerms: res.lateFeeTerms,
      checklist: [],
      photos: [],
      lateMinutes: 0,
      lateFee: { amount: '0', currency: res.lateFeeTerms.ratePerHour.currency },
      lateFeeAdjustedByOwner: false,
      openDamageClaimIds: [],
      depositPending: false,
      overdueEmitted: isOverdue,
      ...(isOverdue ? { overdueDetectedAt: nowIso } : {}),
      closureChecks: {
        attested: false,
        damageWindowOver: false,
        ownerWaivedDamage: false,
        noOpenDamageClaim: true,
        depositSettled: true,
      },
      completionSignatures: [],
      state: isOverdue ? 'overdue' : 'due',
      syncState: {},
      revision: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const saved = ctx.tx.repo(rentalReturnRepo).put(returnId, record, { expectedRevision: 0 });
    if (!saved.ok) return saved;
    if (isOverdue) {
      ctx.emit(rentalOverdueEvent, {
        aggregate: { type: 'rental_return', id: returnId },
        revision: 1,
        payload: {
          reservationId: res.id,
          returnId,
          ownerId: res.ownerId,
          renterId: res.renterId,
          dueAt: res.endsAt,
          graceUntil,
          detectedAt: nowIso,
        },
      });
    }
    return saved;
  }

  // ---------------- 1. rentals.return.report ----------------
  const returnReport = defineCommand({
    name: 'rentals.return.report',
    module: RETURN_MODULE,
    capability: 'rentals.return.report',
    input: reportReturnInput,
    idempotent: true,
    deliveryEligible: true,
    handler(ctx, input) {
      const renterId = me(ctx.actor);
      const ensured = ensureReturnRecord(ctx, input.reservationId);
      if (!ensured.ok) return ensured;
      const row = ensured.value;
      if (row.data.renterId !== renterId) return err(appError('FORBIDDEN'));

      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const current = evaluateReturnClocks(ctx.tx, row.data, nowMs, nowIso);
      if (current.state !== 'due' && current.state !== 'overdue') {
        return err(appError('CONFLICT_STATE'));
      }
      // V07: returnedAtClaim <= createdAt + 5 min
      if (parseIso(input.returnedAtClaim) > nowMs + CLOCK_SKEW_MS) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'returnedAtClaim', code: 'future_return_claim' }] }));
      }
      const handoff = findHandoffForReservation(ctx.tx, current.reservationId)?.data;
      if (!validateChecklistIdsAgainstHandoff(input.checklist, handoff)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'checklist', code: 'invalid_template_items' }] }));
      }

      const photos: PhotoRef[] = (input.photos ?? []).map((p) => ({ ...p, heldLocally: true }));
      const preview = computeLateFee(current.graceUntil, input.returnedAtClaim, current.lateFeeTerms);

      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: RETURN_REPORT_SCHEMA,
        author: renterId,
        createdAt: nowIso,
        seq: nextSeq(ctx.tx, row.id, renterId),
        prev: lastCid(ctx.tx, row.id, renterId),
        payload: {
          returnId: row.id,
          reservationId: current.reservationId,
          checklist: [...input.checklist],
          photos: photos.map((p) => ({
            blobId: p.blobId,
            attachmentId: p.attachmentId,
            ...(p.takenAtClaim ? { takenAtClaim: p.takenAtClaim } : {}),
            heldLocally: false,
          })),
          ...(input.notes !== undefined ? { notes: input.notes } : {}),
          returnedAtClaim: input.returnedAtClaim,
        },
        recipients: [current.ownerId],
      });
      if (!pub.ok) return pub;
      const rec = storeStmt(ctx.tx, row.id, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      const next: RentalReturn = {
        ...current,
        checklist: [...input.checklist],
        renterChecklist: [...input.checklist],
        photos,
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
        reportCid: pub.value.cid,
        reportCreatedAt: nowIso,
        returnedAtClaim: input.returnedAtClaim,
        lateMinutes: preview.lateMinutes,
        lateFee: preview.lateFee,
        state: 'awaiting_owner',
        syncState: { ...current.syncState, ...pub.value.syncState },
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      const saved = ctx.tx.repo(rentalReturnRepo).put(row.id, next, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      return ok({
        returnId: row.id,
        reportCid: pub.value.cid,
        lateMinutes: preview.lateMinutes,
        lateFee: preview.lateFee,
        syncState: next.syncState,
      });
    },
  });

  // ---------------- 2. rentals.return.attest ----------------
  const returnAttest = defineCommand({
    name: 'rentals.return.attest',
    module: RETURN_MODULE,
    capability: 'rentals.return.attest',
    input: attestReturnInput,
    idempotent: true,
    deliveryEligible: true,
    async handler(ctx, input) {
      const ownerId = me(ctx.actor);
      const row = ctx.tx.repo(rentalReturnRepo).get(input.returnId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.data.ownerId !== ownerId) return err(appError('FORBIDDEN'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const current = evaluateReturnClocks(ctx.tx, row.data, nowMs, nowIso);
      if (current.state !== 'awaiting_owner' && current.state !== 'renter_reported_unconfirmed') {
        return err(appError('CONFLICT_STATE'));
      }
      if (!current.reportCid || input.reportCid !== current.reportCid) {
        return err(rentalsBaseErrors.make('RENTALS_REPORT_STALE'));
      }

      const photoRes = await verifyAndHoldReturnPhotos(ctx.tx, current.photos, options);
      if (!photoRes.ok) return photoRes;
      if (photoRes.value.missingPhotos.length > 0) {
        return err(rentalsBaseErrors.make('RENTALS_EVIDENCE_MISSING'));
      }

      // Evidence-bounded effectiveReturnedAt: min(transportAck.at, owner attestation createdAt)
      const evidenceAt =
        current.transportAck && parseIso(current.transportAck.at) < nowMs ? current.transportAck.at : nowIso;
      const effectiveReturnedAt = computeEffectiveReturnedAt(current.returnedAtClaim, evidenceAt);
      const computed = computeLateFee(current.graceUntil, effectiveReturnedAt, current.lateFeeTerms);

      let finalFee = computed.lateFee;
      if (input.lateFee) {
        const cmpFee = cmpMoneyWires(input.lateFee, computed.lateFee);
        if (!cmpFee.ok || cmpFee.value > 0) {
          return err(rentalsReturnErrors.make('RENTALS_FEE_ADJUST_INVALID'));
        }
        finalFee = input.lateFee;
      }

      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: RETURN_ATTESTATION_SCHEMA,
        author: ownerId,
        createdAt: nowIso,
        seq: nextSeq(ctx.tx, row.id, ownerId),
        prev: lastCid(ctx.tx, row.id, ownerId),
        payload: {
          returnId: row.id,
          reservationId: current.reservationId,
          reportCid: input.reportCid,
          conditionVerdict: input.conditionVerdict,
          lateFee: finalFee,
        },
        recipients: [current.renterId],
      });
      if (!pub.ok) return pub;
      const rec = storeStmt(ctx.tx, row.id, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      const lateFeeDealRes = await maybeOpenLateFeeDeal(ctx, current, pub.value.cid, finalFee);
      if (!lateFeeDealRes.ok) return lateFeeDealRes;

      const damageWindowEndsAt = new Date(nowMs + DAMAGE_WINDOW_MS).toISOString();
      const completionCid = computeRentalCompletionCid({
        reservationId: current.reservationId,
        handoffReportCid: current.handoffReportCid,
        returnConditionCid: input.reportCid,
        attestationCid: pub.value.cid,
      });

      const nextBase: RentalReturn = {
        ...current,
        photos: [...photoRes.value.photos],
        evidenceAt,
        effectiveReturnedAt,
        attestationCid: pub.value.cid,
        attestedAtClaim: nowIso,
        returnConditionCid: input.reportCid,
        attestedBy: 'both',
        conditionVerdict: input.conditionVerdict,
        lateMinutes: computed.lateMinutes,
        lateFee: finalFee,
        ...(lateFeeDealRes.value ? { lateFeeDealId: lateFeeDealRes.value } : {}),
        damageWindowEndsAt,
        completionCid,
        state: 'attested',
        syncState: { ...current.syncState, ...pub.value.syncState },
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      const { checks } = computeClosureChecks(ctx.tx, nextBase, nowMs);
      const next: RentalReturn = { ...nextBase, closureChecks: checks };
      const saved = ctx.tx.repo(rentalReturnRepo).put(row.id, next, { expectedRevision: row.revision });
      if (!saved.ok) return saved;

      ctx.emit(rentalReturnAttestedEvent, {
        aggregate: { type: 'rental_return', id: row.id },
        revision: saved.value.revision,
        payload: {
          returnId: row.id,
          reservationId: next.reservationId,
          ownerId: next.ownerId,
          renterId: next.renterId,
          reportCid: input.reportCid,
          returnConditionCid: input.reportCid,
          attestationCid: pub.value.cid,
          attestedAtClaim: nowIso,
          effectiveReturnedAt,
          attestedBy: 'both',
          conditionVerdict: input.conditionVerdict,
          lateMinutes: computed.lateMinutes,
          lateFee: finalFee,
        },
      });
      return ok({
        returnId: row.id,
        revision: saved.value.revision,
        attestationCid: pub.value.cid,
        attestedAtClaim: nowIso,
        ...(lateFeeDealRes.value ? { lateFeeDealId: lateFeeDealRes.value } : {}),
        state: next.state,
        syncState: next.syncState,
      });
    },
  });

  // ---------------- 3. rentals.return.record_received ----------------
  const returnRecordReceived = defineCommand({
    name: 'rentals.return.record_received',
    module: RETURN_MODULE,
    capability: 'rentals.return.attest',
    input: recordReceivedInput,
    idempotent: true,
    deliveryEligible: true,
    async handler(ctx, input) {
      const ownerId = me(ctx.actor);
      const row = ctx.tx.repo(rentalReturnRepo).get(input.returnId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.data.ownerId !== ownerId) return err(appError('FORBIDDEN'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const current = evaluateReturnClocks(ctx.tx, row.data, nowMs, nowIso);
      if (
        current.state !== 'due' &&
        current.state !== 'overdue' &&
        current.state !== 'contested' &&
        current.state !== 'renter_reported_unconfirmed'
      ) {
        return err(appError('CONFLICT_STATE'));
      }
      const handoff = findHandoffForReservation(ctx.tx, current.reservationId)?.data;
      if (!validateChecklistIdsAgainstHandoff(input.checklist, handoff)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'checklist', code: 'invalid_template_items' }] }));
      }

      const photos: PhotoRef[] = (input.photos ?? []).map((p) => ({ ...p, heldLocally: true }));
      const evidenceAt =
        current.transportAck && parseIso(current.transportAck.at) < nowMs ? current.transportAck.at : nowIso;
      const effectiveReturnedAt = computeEffectiveReturnedAt(input.receivedAtClaim, evidenceAt);
      const computed = computeLateFee(current.graceUntil, effectiveReturnedAt, current.lateFeeTerms);

      let finalFee = computed.lateFee;
      if (input.lateFee) {
        const cmpFee = cmpMoneyWires(input.lateFee, computed.lateFee);
        if (!cmpFee.ok || cmpFee.value > 0) {
          return err(rentalsReturnErrors.make('RENTALS_FEE_ADJUST_INVALID'));
        }
        finalFee = input.lateFee;
      }

      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: OWNER_RECEIPT_SCHEMA,
        author: ownerId,
        createdAt: nowIso,
        seq: nextSeq(ctx.tx, row.id, ownerId),
        prev: lastCid(ctx.tx, row.id, ownerId),
        payload: {
          returnId: row.id,
          reservationId: current.reservationId,
          verdict: 'received',
          receivedAtClaim: input.receivedAtClaim,
          checklist: [...input.checklist],
          photos: photos.map((p) => ({
            blobId: p.blobId,
            attachmentId: p.attachmentId,
            ...(p.takenAtClaim ? { takenAtClaim: p.takenAtClaim } : {}),
            heldLocally: false,
          })),
          ...(input.notes !== undefined ? { notes: input.notes } : {}),
          conditionVerdict: input.conditionVerdict,
          lateFee: finalFee,
        },
        recipients: [current.renterId],
      });
      if (!pub.ok) return pub;
      const rec = storeStmt(ctx.tx, row.id, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      const lateFeeDealRes = await maybeOpenLateFeeDeal(ctx, current, pub.value.cid, finalFee);
      if (!lateFeeDealRes.ok) return lateFeeDealRes;

      const damageWindowEndsAt = new Date(nowMs + DAMAGE_WINDOW_MS).toISOString();
      const completionCid = computeRentalCompletionCid({
        reservationId: current.reservationId,
        handoffReportCid: current.handoffReportCid,
        returnConditionCid: pub.value.cid,
        attestationCid: pub.value.cid,
      });

      const nextBase: RentalReturn = {
        ...current,
        checklist: [...input.checklist],
        photos,
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
        evidenceAt,
        effectiveReturnedAt,
        receiptCid: pub.value.cid,
        receiptVerdict: 'received',
        attestationCid: pub.value.cid,
        attestedAtClaim: nowIso,
        returnConditionCid: pub.value.cid,
        attestedBy: 'owner_only',
        conditionVerdict: input.conditionVerdict,
        lateMinutes: computed.lateMinutes,
        lateFee: finalFee,
        ...(lateFeeDealRes.value ? { lateFeeDealId: lateFeeDealRes.value } : {}),
        damageWindowEndsAt,
        completionCid,
        state: 'attested',
        syncState: { ...current.syncState, ...pub.value.syncState },
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      const { checks } = computeClosureChecks(ctx.tx, nextBase, nowMs);
      const next: RentalReturn = { ...nextBase, closureChecks: checks };
      const saved = ctx.tx.repo(rentalReturnRepo).put(row.id, next, { expectedRevision: row.revision });
      if (!saved.ok) return saved;

      ctx.emit(rentalReturnAttestedEvent, {
        aggregate: { type: 'rental_return', id: row.id },
        revision: saved.value.revision,
        payload: {
          returnId: row.id,
          reservationId: next.reservationId,
          ownerId: next.ownerId,
          renterId: next.renterId,
          returnConditionCid: pub.value.cid,
          attestationCid: pub.value.cid,
          attestedAtClaim: nowIso,
          effectiveReturnedAt,
          attestedBy: 'owner_only',
          conditionVerdict: input.conditionVerdict,
          lateMinutes: computed.lateMinutes,
          lateFee: finalFee,
        },
      });
      return ok({
        returnId: row.id,
        revision: saved.value.revision,
        receiptCid: pub.value.cid,
        lateMinutes: computed.lateMinutes,
        lateFee: finalFee,
        ...(lateFeeDealRes.value ? { lateFeeDealId: lateFeeDealRes.value } : {}),
        syncState: next.syncState,
      });
    },
  });

  // ---------------- 4. rentals.return.contest ----------------
  const returnContest = defineCommand({
    name: 'rentals.return.contest',
    module: RETURN_MODULE,
    capability: 'rentals.return.attest',
    input: contestReturnInput,
    idempotent: true,
    deliveryEligible: true,
    async handler(ctx, input): Promise<Result<{
      readonly returnId: string;
      readonly revision: number;
      readonly receiptCid: string;
      readonly state: 'contested' | 'attested';
      readonly syncState: RentalReturn['syncState'];
    }, AppError>> {
      const ownerId = me(ctx.actor);
      const row = ctx.tx.repo(rentalReturnRepo).get(input.returnId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.data.ownerId !== ownerId) return err(appError('FORBIDDEN'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const current = evaluateReturnClocks(ctx.tx, row.data, nowMs, nowIso);
      if (current.state !== 'awaiting_owner' && current.state !== 'renter_reported_unconfirmed') {
        return err(appError('CONFLICT_STATE'));
      }
      if (!current.reportCid || input.reportCid !== current.reportCid) {
        return err(rentalsBaseErrors.make('RENTALS_REPORT_STALE'));
      }
      if (input.verdict === 'differs' && (!input.checklist || input.checklist.length === 0)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'checklist', code: 'checklist_required_for_differs' }] }));
      }

      const photoRes = await verifyAndHoldReturnPhotos(ctx.tx, current.photos, options);
      if (!photoRes.ok) return photoRes;
      if (photoRes.value.missingPhotos.length > 0) {
        return err(rentalsBaseErrors.make('RENTALS_EVIDENCE_MISSING'));
      }

      const ownerPhotos: PhotoRef[] = (input.photos ?? []).map((p) => ({ ...p, heldLocally: true }));
      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: OWNER_RECEIPT_SCHEMA,
        author: ownerId,
        createdAt: nowIso,
        seq: nextSeq(ctx.tx, row.id, ownerId),
        prev: lastCid(ctx.tx, row.id, ownerId),
        payload: {
          returnId: row.id,
          reservationId: current.reservationId,
          reportCid: input.reportCid,
          verdict: input.verdict,
          ...(input.receivedAtClaim ? { receivedAtClaim: input.receivedAtClaim } : {}),
          ...(input.checklist ? { checklist: [...input.checklist] } : {}),
          photos: ownerPhotos.map((p) => ({
            blobId: p.blobId,
            attachmentId: p.attachmentId,
            ...(p.takenAtClaim ? { takenAtClaim: p.takenAtClaim } : {}),
            heldLocally: false,
          })),
          ...(input.notes !== undefined ? { notes: input.notes } : {}),
        },
        recipients: [current.renterId],
      });
      if (!pub.ok) return pub;
      const rec = storeStmt(ctx.tx, row.id, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      if (input.verdict === 'not_received') {
        const next: RentalReturn = {
          ...current,
          photos: [...photoRes.value.photos],
          receiptCid: pub.value.cid,
          receiptVerdict: 'not_received',
          ...(input.notes !== undefined ? { notes: input.notes } : {}),
          state: 'contested',
          syncState: { ...current.syncState, ...pub.value.syncState },
          revision: row.revision + 1,
          updatedAt: nowIso,
        };
        const saved = ctx.tx.repo(rentalReturnRepo).put(row.id, next, { expectedRevision: row.revision });
        if (!saved.ok) return saved;
        return ok({
          returnId: row.id,
          revision: saved.value.revision,
          receiptCid: pub.value.cid,
          state: 'contested' as const,
          syncState: next.syncState,
        });
      }

      // verdict === 'differs' -> attested with attestedBy: 'owner_differs' and conflictingReportCid!
      const evidenceAt =
        current.transportAck && parseIso(current.transportAck.at) < nowMs ? current.transportAck.at : nowIso;
      const effectiveReturnedAt = computeEffectiveReturnedAt(input.receivedAtClaim ?? current.returnedAtClaim, evidenceAt);
      const computed = computeLateFee(current.graceUntil, effectiveReturnedAt, current.lateFeeTerms);
      const lateFeeDealRes = await maybeOpenLateFeeDeal(ctx, current, pub.value.cid, computed.lateFee);
      if (!lateFeeDealRes.ok) return lateFeeDealRes;

      const damageWindowEndsAt = new Date(nowMs + DAMAGE_WINDOW_MS).toISOString();
      const completionCid = computeRentalCompletionCid({
        reservationId: current.reservationId,
        handoffReportCid: current.handoffReportCid,
        returnConditionCid: pub.value.cid,
        attestationCid: pub.value.cid,
      });

      const nextBase: RentalReturn = {
        ...current,
        checklist: [...input.checklist!],
        photos: [...photoRes.value.photos, ...ownerPhotos].slice(0, 20),
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
        evidenceAt,
        effectiveReturnedAt,
        receiptCid: pub.value.cid,
        receiptVerdict: 'differs',
        attestationCid: pub.value.cid,
        attestedAtClaim: nowIso,
        returnConditionCid: pub.value.cid,
        attestedBy: 'owner_differs',
        conflictingReportCid: input.reportCid,
        conditionVerdict: 'differences_noted',
        lateMinutes: computed.lateMinutes,
        lateFee: computed.lateFee,
        ...(lateFeeDealRes.value ? { lateFeeDealId: lateFeeDealRes.value } : {}),
        damageWindowEndsAt,
        completionCid,
        state: 'attested',
        syncState: { ...current.syncState, ...pub.value.syncState },
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      const { checks } = computeClosureChecks(ctx.tx, nextBase, nowMs);
      const next: RentalReturn = { ...nextBase, closureChecks: checks };
      const saved = ctx.tx.repo(rentalReturnRepo).put(row.id, next, { expectedRevision: row.revision });
      if (!saved.ok) return saved;

      ctx.emit(rentalReturnAttestedEvent, {
        aggregate: { type: 'rental_return', id: row.id },
        revision: saved.value.revision,
        payload: {
          returnId: row.id,
          reservationId: next.reservationId,
          ownerId: next.ownerId,
          renterId: next.renterId,
          reportCid: input.reportCid,
          returnConditionCid: pub.value.cid,
          attestationCid: pub.value.cid,
          attestedAtClaim: nowIso,
          effectiveReturnedAt,
          attestedBy: 'owner_differs',
          conditionVerdict: 'differences_noted',
          conflictingReportCid: input.reportCid,
          lateMinutes: computed.lateMinutes,
          lateFee: computed.lateFee,
        },
      });
      return ok({
        returnId: row.id,
        revision: saved.value.revision,
        receiptCid: pub.value.cid,
        state: 'attested' as const,
        syncState: next.syncState,
      });
    },
  });

  // ---------------- 5. rentals.return.adjust_late_fee ----------------
  const returnAdjustLateFee = defineCommand({
    name: 'rentals.return.adjust_late_fee',
    module: RETURN_MODULE,
    capability: 'rentals.return.adjust_fee',
    input: adjustLateFeeInput,
    idempotent: true,
    deliveryEligible: true,
    handler(ctx, input) {
      const ownerId = me(ctx.actor);
      const row = ctx.tx.repo(rentalReturnRepo).get(input.returnId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.data.ownerId !== ownerId) return err(appError('FORBIDDEN'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      if (row.data.state === 'closed') return err(appError('CONFLICT_STATE'));

      // V05: only lower before Deal opened, or full waiver (0) afterwards!
      if (input.newLateFee.currency !== row.data.lateFee.currency) {
        return err(rentalsReturnErrors.make('RENTALS_FEE_ADJUST_INVALID'));
      }
      const newMinor = moneyWireToBigInt(input.newLateFee);
      const curMinor = moneyWireToBigInt(row.data.lateFee);
      if (!newMinor.ok || !curMinor.ok || newMinor.value < 0n || newMinor.value >= curMinor.value) {
        return err(rentalsReturnErrors.make('RENTALS_FEE_ADJUST_INVALID'));
      }
      if (row.data.lateFeeDealId && newMinor.value !== 0n) {
        return err(rentalsReturnErrors.make('RENTALS_FEE_ADJUST_INVALID'));
      }

      const nowIso = ctx.clock.iso();
      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: LATE_FEE_ADJUSTMENT_SCHEMA,
        author: ownerId,
        createdAt: nowIso,
        seq: nextSeq(ctx.tx, row.id, ownerId),
        prev: lastCid(ctx.tx, row.id, ownerId),
        payload: {
          returnId: row.id,
          reservationId: row.data.reservationId,
          newLateFee: input.newLateFee,
          reason: input.reason,
        },
        recipients: [row.data.renterId],
      });
      if (!pub.ok) return pub;
      const rec = storeStmt(ctx.tx, row.id, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      const dealCancelPending = Boolean(row.data.lateFeeDealId && newMinor.value === 0n);
      const next: RentalReturn = {
        ...row.data,
        lateFee: dealCancelPending ? row.data.lateFee : input.newLateFee,
        lateFeeAdjustedByOwner: true,
        ...(dealCancelPending ? { dealCancelPending: true } : {}),
        syncState: { ...row.data.syncState, ...pub.value.syncState },
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      const saved = ctx.tx.repo(rentalReturnRepo).put(row.id, next, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      return ok({
        returnId: row.id,
        revision: saved.value.revision,
        lateFee: next.lateFee,
        ...(dealCancelPending ? { dealCancelPending: true } : {}),
        syncState: next.syncState,
      });
    },
  });

  // ---------------- 6. rentals.return.waive_damage ----------------
  const returnWaiveDamage = defineCommand({
    name: 'rentals.return.waive_damage',
    module: RETURN_MODULE,
    capability: 'rentals.return.adjust_fee',
    input: waiveDamageInput,
    idempotent: true,
    deliveryEligible: true,
    handler(ctx, input) {
      const ownerId = me(ctx.actor);
      const row = ctx.tx.repo(rentalReturnRepo).get(input.returnId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.data.ownerId !== ownerId) return err(appError('FORBIDDEN'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      if (row.data.state !== 'attested' && row.data.state !== 'completion_pending') {
        return err(appError('CONFLICT_STATE'));
      }
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: RETURN_WAIVER_SCHEMA,
        author: ownerId,
        createdAt: nowIso,
        seq: nextSeq(ctx.tx, row.id, ownerId),
        prev: lastCid(ctx.tx, row.id, ownerId),
        payload: { returnId: row.id, reservationId: row.data.reservationId },
        recipients: [row.data.renterId],
      });
      if (!pub.ok) return pub;
      const rec = storeStmt(ctx.tx, row.id, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      const withWaiver: RentalReturn = {
        ...row.data,
        waiverCid: pub.value.cid,
        syncState: { ...row.data.syncState, ...pub.value.syncState },
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      const { checks } = computeClosureChecks(ctx.tx, withWaiver, nowMs);
      const next: RentalReturn = { ...withWaiver, closureChecks: checks };
      const saved = ctx.tx.repo(rentalReturnRepo).put(row.id, next, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      return ok({
        returnId: row.id,
        revision: saved.value.revision,
        waiverCid: pub.value.cid,
        closureChecks: checks,
        syncState: next.syncState,
      });
    },
  });

  // ---------------- 7. rentals.return.declare_not_returned ----------------
  const returnDeclareNotReturned = defineCommand({
    name: 'rentals.return.declare_not_returned',
    module: RETURN_MODULE,
    capability: 'rentals.return.declare',
    input: declareNotReturnedInput,
    idempotent: true,
    deliveryEligible: true,
    handler(ctx, input) {
      const ownerId = me(ctx.actor);
      const row = ctx.tx.repo(rentalReturnRepo).get(input.returnId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.data.ownerId !== ownerId) return err(appError('FORBIDDEN'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const current = evaluateReturnClocks(ctx.tx, row.data, nowMs, nowIso);

      // V08: >= 30 days after dueAt, no owner receipt/attestation held, and any renter report held was contested not_received.
      if (current.state !== 'overdue' && current.state !== 'contested') {
        return err(appError('CONFLICT_STATE'));
      }
      if (nowMs < parseIso(current.dueAt) + NOT_RETURNED_GRACE_MS) {
        return err(appError('PRECONDITION_FAILED', { params: { reason: 'grace_period_active' } }));
      }
      if (current.attestationCid || (current.reportCid && current.receiptVerdict !== 'not_received')) {
        return err(appError('PRECONDITION_FAILED', { params: { reason: 'uncontested_return_or_receipt' } }));
      }

      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: NOT_RETURNED_DECLARATION_SCHEMA,
        author: ownerId,
        createdAt: nowIso,
        seq: nextSeq(ctx.tx, row.id, ownerId),
        prev: lastCid(ctx.tx, row.id, ownerId),
        payload: {
          returnId: row.id,
          reservationId: current.reservationId,
          ...(input.note !== undefined ? { note: input.note } : {}),
        },
        recipients: [current.renterId],
      });
      if (!pub.ok) return pub;
      const rec = storeStmt(ctx.tx, row.id, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      const next: RentalReturn = {
        ...current,
        declarationCid: pub.value.cid,
        closeReason: 'not_returned',
        closedAt: nowIso,
        state: 'closed',
        syncState: { ...current.syncState, ...pub.value.syncState },
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      delete (next as { completionCid?: unknown }).completionCid;
      delete (next as { completionKind?: unknown }).completionKind;
      const saved = ctx.tx.repo(rentalReturnRepo).put(row.id, next, { expectedRevision: row.revision });
      if (!saved.ok) return saved;

      ctx.emit(rentalClosedEvent, {
        aggregate: { type: 'rental_return', id: row.id },
        revision: saved.value.revision,
        payload: {
          contextId: next.reservationId,
          reservationId: next.reservationId,
          returnId: row.id,
          oneSided: true,
          parties: [...makeRentalEventParties(next.ownerId, next.renterId)],
          ownerId: next.ownerId,
          renterId: next.renterId,
          closedAt: nowIso,
          reason: 'not_returned',
        },
      });
      return ok({
        returnId: row.id,
        revision: saved.value.revision,
        declarationCid: pub.value.cid,
        state: 'closed' as const,
        syncState: next.syncState,
      });
    },
  });

  // ---------------- 8. rentals.return.sign_completion ----------------
  const returnSignCompletion = defineCommand({
    name: 'rentals.return.sign_completion',
    module: RETURN_MODULE,
    capability: 'rentals.return.complete',
    input: signCompletionInput,
    idempotent: true,
    deliveryEligible: true,
    handler(ctx, input) {
      const principal = me(ctx.actor);
      const row = ctx.tx.repo(rentalReturnRepo).get(input.returnId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.data.ownerId !== principal && row.data.renterId !== principal) return err(appError('FORBIDDEN'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const current = evaluateReturnClocks(ctx.tx, row.data, nowMs, nowIso);
      if (current.state !== 'attested' && current.state !== 'completion_pending') {
        return err(appError('CONFLICT_STATE'));
      }
      // V06: closure checks must hold
      const { checks, unsettledDueToOverdue, readyToClose } = computeClosureChecks(ctx.tx, current, nowMs);
      if (!readyToClose) {
        return err(appError('PRECONDITION_FAILED', { params: { reason: 'closure_checks_incomplete' } }));
      }
      // V12: must match deterministic completionCid derived from held cids
      const expectedCompletionCid = computeRentalCompletionCid({
        reservationId: current.reservationId,
        handoffReportCid: current.handoffReportCid,
        returnConditionCid: current.returnConditionCid!,
        attestationCid: current.attestationCid!,
      });
      if (input.completionCid !== expectedCompletionCid) {
        return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID', { params: { reason: 'completion_cid_mismatch' } }));
      }

      const existingSig = current.completionSignatures.find((s) => s.did === principal);
      if (existingSig) {
        const sigCount: 1 | 2 = current.completionSignatures.length >= 2 ? 2 : 1;
        return ok({
          returnId: row.id,
          revision: row.revision,
          completionCid: expectedCompletionCid,
          signatures: sigCount,
          state: current.state,
          syncState: current.syncState,
        });
      }

      const counterparty = principal === current.ownerId ? current.renterId : current.ownerId;
      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: RENTAL_COMPLETION_SCHEMA,
        author: principal,
        createdAt: nowIso,
        seq: nextSeq(ctx.tx, row.id, principal),
        prev: lastCid(ctx.tx, row.id, principal),
        payload: {
          returnId: row.id,
          reservationId: current.reservationId,
          completionCid: expectedCompletionCid,
          closedAtClaim: nowIso,
        },
        recipients: [counterparty],
      });
      if (!pub.ok) return pub;
      const rec = storeStmt(ctx.tx, row.id, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      const signatures = [
        ...current.completionSignatures,
        { did: principal, statementCid: pub.value.cid, closedAtClaim: nowIso },
      ];
      const bothSigned =
        signatures.some((s) => s.did === current.ownerId) && signatures.some((s) => s.did === current.renterId);
      const reason: CloseReason = unsettledDueToOverdue ? 'deposit_unsettled' : 'completed';

      const next: RentalReturn = {
        ...current,
        closureChecks: checks,
        completionCid: expectedCompletionCid,
        ...(bothSigned ? { completionKind: 'rental_completion' as const, closeReason: reason, closedAt: nowIso } : {}),
        completionSignatures: signatures,
        completionOfferedAt: current.completionOfferedAt ?? nowIso,
        state: bothSigned ? 'closed' : 'completion_pending',
        syncState: { ...current.syncState, ...pub.value.syncState },
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      const saved = ctx.tx.repo(rentalReturnRepo).put(row.id, next, { expectedRevision: row.revision });
      if (!saved.ok) return saved;

      if (bothSigned) {
        ctx.emit(rentalClosedEvent, {
          aggregate: { type: 'rental_return', id: row.id },
          revision: saved.value.revision,
          payload: {
            contextId: next.reservationId,
            reservationId: next.reservationId,
            returnId: row.id,
            completionCid: expectedCompletionCid,
            completionKind: 'rental_completion',
            oneSided: false,
            parties: [...makeRentalEventParties(next.ownerId, next.renterId)],
            ownerId: next.ownerId,
            renterId: next.renterId,
            closedAt: nowIso,
            reason,
          },
        });
      }
      return ok({
        returnId: row.id,
        revision: saved.value.revision,
        completionCid: expectedCompletionCid,
        signatures: (bothSigned ? 2 : 1) as 1 | 2,
        state: next.state,
        syncState: next.syncState,
      });
    },
  });

  // ---------------- 9. rentals.return.renegotiate ----------------
  const returnRenegotiate = defineCommand({
    name: 'rentals.return.renegotiate',
    module: RETURN_MODULE,
    capability: 'rentals.return.renegotiate',
    input: renegotiateReturnInput,
    idempotent: true,
    deliveryEligible: true,
    handler(ctx, input): Result<{
      readonly returnId: string;
      readonly revision: number;
      readonly renegotiationCid: string;
      readonly signatures: 1 | 2;
      readonly state: 'frozen' | 'attested' | 'awaiting_owner';
      readonly syncState: RentalReturn['syncState'];
    }, AppError> {
      const principal = me(ctx.actor);
      const row = ctx.tx.repo(rentalReturnRepo).get(input.returnId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.data.ownerId !== principal && row.data.renterId !== principal) return err(appError('FORBIDDEN'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      if (row.data.state !== 'frozen') return err(appError('CONFLICT_STATE'));

      const nowIso = ctx.clock.iso();
      const nowMs = ctx.clock.now();
      const counterparty = principal === row.data.ownerId ? row.data.renterId : row.data.ownerId;
      const pending = row.data.pendingRenegotiation;

      if (input.renegotiationCid && pending && pending.renegotiationCid === input.renegotiationCid) {
        if (pending.signers.includes(principal)) return err(appError('CONFLICT_STATE'));
        const pub = buildAndPublishStatement(ctx.tx, options, {
          type: RETURN_RENEGOTIATION_SCHEMA,
          author: principal,
          createdAt: nowIso,
          seq: nextSeq(ctx.tx, row.id, principal),
          prev: lastCid(ctx.tx, row.id, principal),
          payload: {
            returnId: row.id,
            ...(pending.standingCid ? { standingCid: pending.standingCid } : {}),
            voidCids: [...pending.voidCids],
            renegotiationCid: pending.renegotiationCid,
          },
          recipients: [counterparty],
        });
        if (!pub.ok) return pub;
        const rec = storeStmt(ctx.tx, row.id, pub.value.envelope, nowIso);
        if (!rec.ok) return rec;

        const targetState = pending.standingCid ? 'attested' : 'awaiting_owner';
        const next: RentalReturn = {
          ...row.data,
          state: targetState,
          ...(targetState === 'attested' && pending.standingCid ? { attestationCid: pending.standingCid } : {}),
          ...(targetState === 'awaiting_owner' ? { silenceDeadline: new Date(nowMs + OWNER_SILENCE_MS).toISOString() } : {}),
          syncState: { ...row.data.syncState, ...pub.value.syncState },
          revision: row.revision + 1,
          updatedAt: nowIso,
        };
        delete (next as { frozenFrom?: unknown }).frozenFrom;
        delete (next as { frozenAt?: unknown }).frozenAt;
        delete (next as { pendingRenegotiation?: unknown }).pendingRenegotiation;
        const saved = ctx.tx.repo(rentalReturnRepo).put(row.id, next, { expectedRevision: row.revision });
        if (!saved.ok) return saved;
        return ok({
          returnId: row.id,
          revision: saved.value.revision,
          renegotiationCid: pending.renegotiationCid,
          signatures: 2 as const,
          state: targetState,
          syncState: next.syncState,
        });
      }

      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: RETURN_RENEGOTIATION_SCHEMA,
        author: principal,
        createdAt: nowIso,
        seq: nextSeq(ctx.tx, row.id, principal),
        prev: lastCid(ctx.tx, row.id, principal),
        payload: {
          returnId: row.id,
          ...(input.standingCid ? { standingCid: input.standingCid } : {}),
          voidCids: [...input.voidCids],
        },
        recipients: [counterparty],
      });
      if (!pub.ok) return pub;
      const rec = storeStmt(ctx.tx, row.id, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      const next: RentalReturn = {
        ...row.data,
        pendingRenegotiation: {
          renegotiationCid: pub.value.cid,
          ...(input.standingCid ? { standingCid: input.standingCid } : {}),
          voidCids: [...input.voidCids],
          signers: [principal],
        },
        syncState: { ...row.data.syncState, ...pub.value.syncState },
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      const saved = ctx.tx.repo(rentalReturnRepo).put(row.id, next, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      return ok({
        returnId: row.id,
        revision: saved.value.revision,
        renegotiationCid: pub.value.cid,
        signatures: 1 as const,
        state: 'frozen' as const,
        syncState: next.syncState,
      });
    },
  });

  // ---------------- 10. rentals.return.receive ----------------
  const returnReceive = defineCommand({
    name: 'rentals.return.receive',
    module: RETURN_MODULE,
    capability: 'rentals.return.receive',
    input: receiveReturnInput,
    idempotent: true,
    handler: quarantiningIntake(
      rentalReturnQuarantineRepo,
      'rentals.return.receive',
      RETURN_QUARANTINE_CODES,
      async (ctx, input) => {
        const verified = verifyInboundEnvelope(input.envelope, RETURN_INBOUND_STATEMENT_TYPES);
        if (!verified.ok) return verified;
        const env = verified.value;
        const nowMs = ctx.clock.now();
        const nowIso = ctx.clock.iso();

        if (ctx.tx.repo(rentalStatementRepo).get(env.cid)) {
          return ok({ accepted: true, appliedIds: [] as string[] });
        }
        // V07: createdAt <= now + 5 min and within 72h receipt bound
        if (!isWithinReceiptBound(env.createdAt, nowMs)) {
          return err(appError('VALIDATION_FAILED'));
        }

        // 1) return_report (renter)
        if (env.type === RETURN_REPORT_SCHEMA) {
          const parsed = returnReportPayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          const ensured = ensureReturnRecord(ctx, p.reservationId);
          if (!ensured.ok) return err(appError('CONFLICT_STATE'));
          const row = ensured.value;
          if (env.author !== row.data.renterId) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          if (parseIso(p.returnedAtClaim) > parseIso(env.createdAt) + CLOCK_SKEW_MS) {
            return err(appError('VALIDATION_FAILED'));
          }

          const photoRes = await verifyAndHoldReturnPhotos(ctx.tx, p.photos, options);
          if (!photoRes.ok) return photoRes;

          const rec = storeStmt(ctx.tx, row.id, env, nowIso);
          if (!rec.ok) return rec;

          const transportAck = p.transportAck ?? (input.via ? { relayId: input.via, at: nowIso } : undefined);
          const silenceDeadline = transportAck
            ? new Date(Math.max(parseIso(env.createdAt), parseIso(transportAck.at)) + OWNER_SILENCE_MS).toISOString()
            : undefined;
          const evidenceAt = transportAck ? transportAck.at : nowIso;
          const effectiveReturnedAt = computeEffectiveReturnedAt(p.returnedAtClaim, evidenceAt);
          const computed = computeLateFee(row.data.graceUntil, effectiveReturnedAt, row.data.lateFeeTerms);

          const next: RentalReturn = {
            ...row.data,
            checklist: row.data.attestedBy === 'owner_only' ? row.data.checklist : [...p.checklist],
            renterChecklist: [...p.checklist],
            photos: [...photoRes.value.photos],
            ...(p.notes !== undefined ? { notes: p.notes } : {}),
            reportCid: env.cid,
            reportCreatedAt: env.createdAt,
            ...(transportAck ? { transportAck } : {}),
            returnedAtClaim: p.returnedAtClaim,
            evidenceAt,
            effectiveReturnedAt,
            ...(silenceDeadline ? { silenceDeadline } : {}),
            ...(row.data.attestedBy === 'owner_only' ? { conflictingReportCid: env.cid } : {}),
            lateMinutes: computed.lateMinutes,
            lateFee: computed.lateFee,
            state: row.data.state === 'attested' || row.data.state === 'completion_pending' ? row.data.state : 'awaiting_owner',
            revision: row.revision + 1,
            updatedAt: nowIso,
          };
          const saved = ctx.tx.repo(rentalReturnRepo).put(row.id, next, { expectedRevision: row.revision });
          if (!saved.ok) return saved;
          return ok({ accepted: true, appliedIds: [row.id] });
        }

        // 2) return_attestation (owner)
        if (env.type === RETURN_ATTESTATION_SCHEMA) {
          const parsed = returnAttestationPayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          const row = ctx.tx.repo(rentalReturnRepo).get(p.returnId) ?? findReturnByReservation(ctx.tx, p.reservationId);
          if (!row) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          if (env.author !== row.data.ownerId) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          if (row.data.reportCid && p.reportCid !== row.data.reportCid) {
            return err(rentalsBaseErrors.make('RENTALS_REPORT_STALE'));
          }

          const rec = storeStmt(ctx.tx, row.id, env, nowIso);
          if (!rec.ok) return rec;

          // Fork check: owner already signed a different attestation/receipt -> freeze!
          if (row.data.attestationCid && row.data.attestationCid !== env.cid) {
            const saved = ctx.tx.repo(rentalReturnRepo).put(
              row.id,
              {
                ...row.data,
                state: 'frozen',
                frozenFrom: 'attested',
                frozenAt: nowIso,
                revision: row.revision + 1,
                updatedAt: nowIso,
              },
              { expectedRevision: row.revision },
            );
            if (!saved.ok) return saved;
            return ok({ accepted: true, appliedIds: [row.id] });
          }

          const evidenceAt =
            row.data.transportAck && parseIso(row.data.transportAck.at) < parseIso(env.createdAt)
              ? row.data.transportAck.at
              : env.createdAt;
          const effectiveReturnedAt = computeEffectiveReturnedAt(row.data.returnedAtClaim, evidenceAt);
          const computed = computeLateFee(row.data.graceUntil, effectiveReturnedAt, row.data.lateFeeTerms);
          const finalFee = p.lateFee ?? computed.lateFee;
          const damageWindowEndsAt = new Date(parseIso(env.createdAt) + DAMAGE_WINDOW_MS).toISOString();
          const completionCid = computeRentalCompletionCid({
            reservationId: row.data.reservationId,
            handoffReportCid: row.data.handoffReportCid,
            returnConditionCid: p.reportCid,
            attestationCid: env.cid,
          });
          const nextBase: RentalReturn = {
            ...row.data,
            evidenceAt,
            effectiveReturnedAt,
            attestationCid: env.cid,
            attestedAtClaim: env.createdAt,
            returnConditionCid: p.reportCid,
            attestedBy: 'both',
            conditionVerdict: p.conditionVerdict,
            lateMinutes: computed.lateMinutes,
            lateFee: finalFee,
            damageWindowEndsAt,
            completionCid,
            state: 'attested',
            revision: row.revision + 1,
            updatedAt: nowIso,
          };
          const { checks } = computeClosureChecks(ctx.tx, nextBase, nowMs);
          const saved = ctx.tx.repo(rentalReturnRepo).put(row.id, { ...nextBase, closureChecks: checks }, { expectedRevision: row.revision });
          if (!saved.ok) return saved;
          receivedFrom(ctx, env, me(ctx.actor)).emit(rentalReturnAttestedEvent, {
            aggregate: { type: 'rental_return', id: row.id },
            revision: saved.value.revision,
            payload: {
              returnId: row.id,
              reservationId: nextBase.reservationId,
              ownerId: nextBase.ownerId,
              renterId: nextBase.renterId,
              reportCid: p.reportCid,
              returnConditionCid: p.reportCid,
              attestationCid: env.cid,
              attestedAtClaim: env.createdAt,
              effectiveReturnedAt,
              attestedBy: 'both',
              conditionVerdict: p.conditionVerdict,
              lateMinutes: computed.lateMinutes,
              lateFee: finalFee,
            },
          });
          return ok({ accepted: true, appliedIds: [row.id] });
        }

        // 3) owner_receipt (owner: received | not_received | differs)
        if (env.type === OWNER_RECEIPT_SCHEMA) {
          const parsed = ownerReceiptPayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          const row = ctx.tx.repo(rentalReturnRepo).get(p.returnId) ?? findReturnByReservation(ctx.tx, p.reservationId);
          if (!row) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          if (env.author !== row.data.ownerId) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));

          const photoRes = await verifyAndHoldReturnPhotos(ctx.tx, p.photos, options);
          if (!photoRes.ok) return photoRes;

          const rec = storeStmt(ctx.tx, row.id, env, nowIso);
          if (!rec.ok) return rec;

          if (p.verdict === 'not_received') {
            const saved = ctx.tx.repo(rentalReturnRepo).put(
              row.id,
              {
                ...row.data,
                receiptCid: env.cid,
                receiptVerdict: 'not_received',
                state: 'contested',
                revision: row.revision + 1,
                updatedAt: nowIso,
              },
              { expectedRevision: row.revision },
            );
            if (!saved.ok) return saved;
            return ok({ accepted: true, appliedIds: [row.id] });
          }

          if (!p.checklist || p.checklist.length === 0) return err(appError('VALIDATION_FAILED'));
          const evidenceAt =
            row.data.transportAck && parseIso(row.data.transportAck.at) < parseIso(env.createdAt)
              ? row.data.transportAck.at
              : env.createdAt;
          const effectiveReturnedAt = computeEffectiveReturnedAt(p.receivedAtClaim ?? row.data.returnedAtClaim, evidenceAt);
          const computed = computeLateFee(row.data.graceUntil, effectiveReturnedAt, row.data.lateFeeTerms);
          const finalFee = p.lateFee ?? computed.lateFee;
          const attestedBy = p.verdict === 'differs' ? 'owner_differs' : 'owner_only';
          const conditionVerdict = p.conditionVerdict ?? (p.verdict === 'differs' ? 'differences_noted' : 'matches_handoff');
          const completionCid = computeRentalCompletionCid({
            reservationId: row.data.reservationId,
            handoffReportCid: row.data.handoffReportCid,
            returnConditionCid: env.cid,
            attestationCid: env.cid,
          });
          const nextBase: RentalReturn = {
            ...row.data,
            checklist: [...p.checklist],
            photos: [...photoRes.value.photos],
            evidenceAt,
            effectiveReturnedAt,
            receiptCid: env.cid,
            receiptVerdict: p.verdict,
            attestationCid: env.cid,
            attestedAtClaim: env.createdAt,
            returnConditionCid: env.cid,
            attestedBy,
            ...(p.verdict === 'differs' && p.reportCid ? { conflictingReportCid: p.reportCid } : {}),
            conditionVerdict,
            lateMinutes: computed.lateMinutes,
            lateFee: finalFee,
            damageWindowEndsAt: new Date(parseIso(env.createdAt) + DAMAGE_WINDOW_MS).toISOString(),
            completionCid,
            state: 'attested',
            revision: row.revision + 1,
            updatedAt: nowIso,
          };
          const { checks } = computeClosureChecks(ctx.tx, nextBase, nowMs);
          const saved = ctx.tx.repo(rentalReturnRepo).put(row.id, { ...nextBase, closureChecks: checks }, { expectedRevision: row.revision });
          if (!saved.ok) return saved;
          receivedFrom(ctx, env, me(ctx.actor)).emit(rentalReturnAttestedEvent, {
            aggregate: { type: 'rental_return', id: row.id },
            revision: saved.value.revision,
            payload: {
              returnId: row.id,
              reservationId: nextBase.reservationId,
              ownerId: nextBase.ownerId,
              renterId: nextBase.renterId,
              ...(p.reportCid ? { reportCid: p.reportCid } : {}),
              returnConditionCid: env.cid,
              attestationCid: env.cid,
              attestedAtClaim: env.createdAt,
              effectiveReturnedAt,
              attestedBy,
              conditionVerdict,
              ...(p.verdict === 'differs' && p.reportCid ? { conflictingReportCid: p.reportCid } : {}),
              lateMinutes: computed.lateMinutes,
              lateFee: finalFee,
            },
          });
          return ok({ accepted: true, appliedIds: [row.id] });
        }

        // 4) late_fee_adjustment (owner)
        if (env.type === LATE_FEE_ADJUSTMENT_SCHEMA) {
          const parsed = lateFeeAdjustmentPayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          const row = ctx.tx.repo(rentalReturnRepo).get(p.returnId);
          if (!row) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          if (env.author !== row.data.ownerId) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const cmpFee = cmpMoneyWires(p.newLateFee, row.data.lateFee);
          if (!cmpFee.ok || cmpFee.value >= 0) return err(rentalsReturnErrors.make('RENTALS_FEE_ADJUST_INVALID'));
          const rec = storeStmt(ctx.tx, row.id, env, nowIso);
          if (!rec.ok) return rec;
          const saved = ctx.tx.repo(rentalReturnRepo).put(
            row.id,
            { ...row.data, lateFee: p.newLateFee, lateFeeAdjustedByOwner: true, revision: row.revision + 1, updatedAt: nowIso },
            { expectedRevision: row.revision },
          );
          if (!saved.ok) return saved;
          return ok({ accepted: true, appliedIds: [row.id] });
        }

        // 5) return_waiver (owner)
        if (env.type === RETURN_WAIVER_SCHEMA) {
          const parsed = returnWaiverPayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          const row = ctx.tx.repo(rentalReturnRepo).get(p.returnId);
          if (!row) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          if (env.author !== row.data.ownerId) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const rec = storeStmt(ctx.tx, row.id, env, nowIso);
          if (!rec.ok) return rec;
          const nextBase: RentalReturn = { ...row.data, waiverCid: env.cid, revision: row.revision + 1, updatedAt: nowIso };
          const { checks } = computeClosureChecks(ctx.tx, nextBase, nowMs);
          const saved = ctx.tx.repo(rentalReturnRepo).put(row.id, { ...nextBase, closureChecks: checks }, { expectedRevision: row.revision });
          if (!saved.ok) return saved;
          return ok({ accepted: true, appliedIds: [row.id] });
        }

        // 6) not_returned_declaration (owner)
        if (env.type === NOT_RETURNED_DECLARATION_SCHEMA) {
          const parsed = notReturnedDeclarationPayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          const row = ctx.tx.repo(rentalReturnRepo).get(p.returnId);
          if (!row) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          if (env.author !== row.data.ownerId) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          if (parseIso(env.createdAt) < parseIso(row.data.dueAt) + NOT_RETURNED_GRACE_MS) {
            return err(appError('PRECONDITION_FAILED'));
          }
          if (row.data.attestationCid || (row.data.reportCid && row.data.receiptVerdict !== 'not_received')) {
            return err(appError('PRECONDITION_FAILED'));
          }
          const rec = storeStmt(ctx.tx, row.id, env, nowIso);
          if (!rec.ok) return rec;
          const next: RentalReturn = {
            ...row.data,
            declarationCid: env.cid,
            closeReason: 'not_returned',
            closedAt: nowIso,
            state: 'closed',
            revision: row.revision + 1,
            updatedAt: nowIso,
          };
          delete (next as { completionCid?: unknown }).completionCid;
          delete (next as { completionKind?: unknown }).completionKind;
          const saved = ctx.tx.repo(rentalReturnRepo).put(row.id, next, { expectedRevision: row.revision });
          if (!saved.ok) return saved;
          receivedFrom(ctx, env, me(ctx.actor)).emit(rentalClosedEvent, {
            aggregate: { type: 'rental_return', id: row.id },
            revision: saved.value.revision,
            payload: {
              contextId: next.reservationId,
              reservationId: next.reservationId,
              returnId: row.id,
              oneSided: true,
              parties: [...makeRentalEventParties(next.ownerId, next.renterId)],
              ownerId: next.ownerId,
              renterId: next.renterId,
              closedAt: nowIso,
              reason: 'not_returned',
            },
          });
          return ok({ accepted: true, appliedIds: [row.id] });
        }

        // 7) return_renegotiation
        if (env.type === RETURN_RENEGOTIATION_SCHEMA) {
          const parsed = returnRenegotiationPayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          const row = ctx.tx.repo(rentalReturnRepo).get(p.returnId);
          if (!row) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          if (env.author !== row.data.ownerId && env.author !== row.data.renterId) {
            return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          }
          if (row.data.state !== 'frozen') return err(appError('CONFLICT_STATE'));
          const rec = storeStmt(ctx.tx, row.id, env, nowIso);
          if (!rec.ok) return rec;
          const pending = row.data.pendingRenegotiation;
          if (p.renegotiationCid && pending && pending.renegotiationCid === p.renegotiationCid && !pending.signers.includes(env.author)) {
            const targetState = pending.standingCid ? 'attested' : 'awaiting_owner';
            const next: RentalReturn = {
              ...row.data,
              state: targetState,
              revision: row.revision + 1,
              updatedAt: nowIso,
            };
            delete (next as { frozenFrom?: unknown }).frozenFrom;
            delete (next as { frozenAt?: unknown }).frozenAt;
            delete (next as { pendingRenegotiation?: unknown }).pendingRenegotiation;
            const saved = ctx.tx.repo(rentalReturnRepo).put(row.id, next, { expectedRevision: row.revision });
            if (!saved.ok) return saved;
            return ok({ accepted: true, appliedIds: [row.id] });
          }
          const saved = ctx.tx.repo(rentalReturnRepo).put(
            row.id,
            {
              ...row.data,
              pendingRenegotiation: {
                renegotiationCid: env.cid,
                ...(p.standingCid ? { standingCid: p.standingCid } : {}),
                voidCids: [...p.voidCids],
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

        // 8) rental_completion (owner or renter)
        if (env.type === RENTAL_COMPLETION_SCHEMA) {
          const parsed = rentalCompletionPayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          const row = ctx.tx.repo(rentalReturnRepo).get(p.returnId);
          if (!row) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          if (env.author !== row.data.ownerId && env.author !== row.data.renterId) {
            return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          }
          if (!row.data.returnConditionCid || !row.data.attestationCid) return err(appError('CONFLICT_STATE'));
          // V12: completionCid must equal locally derived completionCid!
          const expected = computeRentalCompletionCid({
            reservationId: row.data.reservationId,
            handoffReportCid: row.data.handoffReportCid,
            returnConditionCid: row.data.returnConditionCid,
            attestationCid: row.data.attestationCid,
          });
          if (p.completionCid !== expected) {
            return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          }
          const rec = storeStmt(ctx.tx, row.id, env, nowIso);
          if (!rec.ok) return rec;
          if (row.data.completionSignatures.some((s) => s.did === env.author)) {
            return ok({ accepted: true, appliedIds: [] as string[] });
          }

          const signatures = [
            ...row.data.completionSignatures,
            { did: env.author, statementCid: env.cid, closedAtClaim: p.closedAtClaim },
          ];
          const bothSigned =
            signatures.some((s) => s.did === row.data.ownerId) && signatures.some((s) => s.did === row.data.renterId);
          const { checks, unsettledDueToOverdue } = computeClosureChecks(ctx.tx, row.data, nowMs);
          const reason: CloseReason = unsettledDueToOverdue ? 'deposit_unsettled' : 'completed';

          const next: RentalReturn = {
            ...row.data,
            closureChecks: checks,
            completionCid: expected,
            ...(bothSigned ? { completionKind: 'rental_completion' as const, closeReason: reason, closedAt: nowIso } : {}),
            completionSignatures: signatures,
            completionOfferedAt: row.data.completionOfferedAt ?? nowIso,
            state: bothSigned ? 'closed' : 'completion_pending',
            revision: row.revision + 1,
            updatedAt: nowIso,
          };
          const saved = ctx.tx.repo(rentalReturnRepo).put(row.id, next, { expectedRevision: row.revision });
          if (!saved.ok) return saved;
          if (bothSigned) {
            receivedFrom(ctx, env, me(ctx.actor)).emit(rentalClosedEvent, {
              aggregate: { type: 'rental_return', id: row.id },
              revision: saved.value.revision,
              payload: {
                contextId: next.reservationId,
                reservationId: next.reservationId,
                returnId: row.id,
                completionCid: expected,
                completionKind: 'rental_completion',
                oneSided: false,
                parties: [...makeRentalEventParties(next.ownerId, next.renterId)],
                ownerId: next.ownerId,
                renterId: next.renterId,
                closedAt: nowIso,
                reason,
              },
            });
          }
          return ok({ accepted: true, appliedIds: [row.id] });
        }

        return err(appError('UNSUPPORTED_SCHEMA_VERSION'));
      },
    ),
  });

  // ---------------- 11. rentals.return.get ----------------
  const returnGet = defineQuery({
    name: 'rentals.return.get',
    module: RETURN_MODULE,
    capability: 'rentals.return.read_own',
    input: getReturnInput,
    handler(ctx, input) {
      const principal = me(ctx.actor);
      const row = ctx.tx.repo(rentalReturnRepo).get(input.returnId);
      if (!row || (row.data.ownerId !== principal && row.data.renterId !== principal)) {
        return err(appError('NOT_FOUND'));
      }
      const ret = evaluateReturnClocks(ctx.tx, row.data, ctx.clock.now(), ctx.clock.iso());
      const handoff = findHandoffForReservation(ctx.tx, ret.reservationId)?.data;
      const diffFromHandoff = computeChecklistDiff(handoff?.checklist ?? [], ret.checklist);
      const missingPhotos = ret.photos
        .filter((p) => !p.heldLocally && !options.attachmentPort?.hasLocalCopy?.(ctx.tx, p.blobId))
        .map((p) => p.blobId);
      return ok({
        return: ret,
        diffFromHandoff,
        closureChecks: ret.closureChecks,
        deliveryLabel: deriveDeliveryLabel(ret),
        missingPhotos,
      });
    },
  });

  // ---------------- 12. rentals.return.get_for_reservation ----------------
  const returnGetForReservation = defineQuery({
    name: 'rentals.return.get_for_reservation',
    module: RETURN_MODULE,
    capability: 'rentals.return.read_own',
    input: getForReservationInput,
    handler(ctx, input) {
      const principal = me(ctx.actor);
      const resRow = ctx.tx.repo(rentalReservationRepo).get(input.reservationId);
      const row = findReturnByReservation(ctx.tx, input.reservationId);
      if (!resRow && !row) return err(appError('NOT_FOUND'));
      if (resRow && resRow.data.ownerId !== principal && resRow.data.renterId !== principal) {
        return err(appError('NOT_FOUND'));
      }
      if (!row) return ok({});
      if (row.data.ownerId !== principal && row.data.renterId !== principal) {
        return err(appError('NOT_FOUND'));
      }
      const ret = evaluateReturnClocks(ctx.tx, row.data, ctx.clock.now(), ctx.clock.iso());
      const provenance =
        ret.attestedBy === 'both'
          ? ('bilateral' as const)
          : ret.attestedBy === 'owner_only' || ret.attestedBy === 'owner_differs'
            ? ('owner_only' as const)
            : ret.reportCid
              ? ('renter_only' as const)
              : undefined;
      return ok({
        return: ret,
        ...(ret.waiverCid ? { waiverCid: ret.waiverCid } : {}),
        ...(provenance ? { provenance } : {}),
      });
    },
  });

  // ---------------- Subscribers (9 consumed events) ----------------

  const onHandoffAttested = defineSubscriber({
    name: 'rentals.return.on_handoff_attested',
    module: RETURN_MODULE,
    events: [rentalHandoffAttestedEvent],
    handler(ctx, env) {
      if (findReturnByReservation(ctx.tx, env.payload.reservationId)) return ok(undefined);
      const resRow = ctx.tx.repo(rentalReservationRepo).get(env.payload.reservationId);
      if (!resRow) return ok(undefined);
      const res = resRow.data;
      const nowIso = ctx.clock.iso();
      const graceUntil = new Date(parseIso(res.endsAt) + res.lateFeeTerms.graceMinutes * MINUTE_MS).toISOString();
      const returnId = ctx.ids.next();
      const record: RentalReturn = {
        id: returnId,
        tenantId: ctx.tenantId,
        reservationId: res.id,
        ownerId: env.payload.ownerId,
        renterId: env.payload.renterId,
        handoffReportCid: env.payload.reportCid,
        dueAt: res.endsAt,
        graceUntil,
        lateFeeTerms: res.lateFeeTerms,
        checklist: [],
        photos: [],
        lateMinutes: 0,
        lateFee: { amount: '0', currency: res.lateFeeTerms.ratePerHour.currency },
        lateFeeAdjustedByOwner: false,
        openDamageClaimIds: [],
        depositPending: false,
        overdueEmitted: false,
        closureChecks: {
          attested: false,
          damageWindowOver: false,
          ownerWaivedDamage: false,
          noOpenDamageClaim: true,
          depositSettled: true,
        },
        completionSignatures: [],
        state: 'due',
        syncState: {},
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const saved = ctx.tx.repo(rentalReturnRepo).put(returnId, record, { expectedRevision: 0 });
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onDamageClaimed = defineSubscriber({
    name: 'rentals.return.on_damage_claimed',
    module: RETURN_MODULE,
    events: [damageClaimedView],
    handler(ctx, env) {
      const row = findReturnByReservation(ctx.tx, env.payload.reservationId);
      if (!row || row.data.openDamageClaimIds.includes(env.payload.claimId)) return ok(undefined);
      const nextIds = [...row.data.openDamageClaimIds, env.payload.claimId];
      const nextBase: RentalReturn = { ...row.data, openDamageClaimIds: nextIds, revision: row.revision + 1, updatedAt: ctx.clock.iso() };
      const { checks } = computeClosureChecks(ctx.tx, nextBase, ctx.clock.now());
      const saved = ctx.tx.repo(rentalReturnRepo).put(row.id, { ...nextBase, closureChecks: checks }, { expectedRevision: row.revision });
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onDamageResolved = defineSubscriber({
    name: 'rentals.return.on_damage_resolved',
    module: RETURN_MODULE,
    events: [damageResolvedView],
    handler(ctx, env) {
      const row = findReturnByReservation(ctx.tx, env.payload.reservationId);
      if (!row) return ok(undefined);
      const nowIso = ctx.clock.iso();
      const nowMs = ctx.clock.now();
      const nextIds = row.data.openDamageClaimIds.filter((id) => id !== env.payload.claimId);

      // For kind not_returned with closing outcome -> close overdue/contested return with reason not_returned!
      if (
        env.payload.kind === 'not_returned' &&
        NOT_RETURNED_CLOSING_OUTCOMES.has(env.payload.outcome) &&
        (row.data.state === 'overdue' || row.data.state === 'contested')
      ) {
        const next: RentalReturn = {
          ...row.data,
          openDamageClaimIds: nextIds,
          closeReason: 'not_returned',
          closedAt: nowIso,
          state: 'closed',
          revision: row.revision + 1,
          updatedAt: nowIso,
        };
        delete (next as { completionCid?: unknown }).completionCid;
        delete (next as { completionKind?: unknown }).completionKind;
        const saved = ctx.tx.repo(rentalReturnRepo).put(row.id, next, { expectedRevision: row.revision });
        if (!saved.ok) return saved;
        ctx.emit(rentalClosedEvent, {
          aggregate: { type: 'rental_return', id: row.id },
          revision: saved.value.revision,
          payload: {
            contextId: next.reservationId,
            reservationId: next.reservationId,
            returnId: row.id,
            oneSided: true,
            parties: [...makeRentalEventParties(next.ownerId, next.renterId)],
            ownerId: next.ownerId,
            renterId: next.renterId,
            closedAt: nowIso,
            reason: 'not_returned',
          },
        });
        return ok(undefined);
      }

      const nextBase: RentalReturn = { ...row.data, openDamageClaimIds: nextIds, revision: row.revision + 1, updatedAt: nowIso };
      const { checks } = computeClosureChecks(ctx.tx, nextBase, nowMs);
      const saved = ctx.tx.repo(rentalReturnRepo).put(row.id, { ...nextBase, closureChecks: checks }, { expectedRevision: row.revision });
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onDepositAgreed = defineSubscriber({
    name: 'rentals.return.on_deposit_agreed',
    module: RETURN_MODULE,
    events: [rentalDepositAgreedEvent],
    handler(ctx, env) {
      const row = findReturnByReservation(ctx.tx, env.payload.reservationId);
      if (!row) return ok(undefined);
      const nextBase: RentalReturn = { ...row.data, depositPending: true, revision: row.revision + 1, updatedAt: ctx.clock.iso() };
      const { checks } = computeClosureChecks(ctx.tx, nextBase, ctx.clock.now());
      const saved = ctx.tx.repo(rentalReturnRepo).put(row.id, { ...nextBase, closureChecks: checks }, { expectedRevision: row.revision });
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onDepositFunded = defineSubscriber({
    name: 'rentals.return.on_deposit_funded',
    module: RETURN_MODULE,
    events: [rentalDepositFundedEvent],
    handler(ctx, env) {
      const row = findReturnByReservation(ctx.tx, env.payload.reservationId);
      if (!row) return ok(undefined);
      const nextBase: RentalReturn = { ...row.data, depositPending: true, revision: row.revision + 1, updatedAt: ctx.clock.iso() };
      const { checks } = computeClosureChecks(ctx.tx, nextBase, ctx.clock.now());
      const saved = ctx.tx.repo(rentalReturnRepo).put(row.id, { ...nextBase, closureChecks: checks }, { expectedRevision: row.revision });
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onDepositReleased = defineSubscriber({
    name: 'rentals.return.on_deposit_released',
    module: RETURN_MODULE,
    events: [rentalDepositReleasedEvent],
    handler(ctx, env) {
      const row = findReturnByReservation(ctx.tx, env.payload.reservationId);
      if (!row) return ok(undefined);
      const nextBase: RentalReturn = { ...row.data, depositPending: false, revision: row.revision + 1, updatedAt: ctx.clock.iso() };
      const { checks } = computeClosureChecks(ctx.tx, nextBase, ctx.clock.now());
      const saved = ctx.tx.repo(rentalReturnRepo).put(row.id, { ...nextBase, closureChecks: checks }, { expectedRevision: row.revision });
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onDealCancelled = defineSubscriber({
    name: 'rentals.return.on_deal_cancelled',
    module: RETURN_MODULE,
    events: [dealCancelledView],
    handler(ctx, env) {
      const ref = env.payload.contextRef;
      if (!ref || ref.type !== 'rental_late_fee') return ok(undefined);
      const row = ctx.tx.repo(rentalReturnRepo).get(ref.id);
      if (!row) return ok(undefined);
      const next: RentalReturn = {
        ...row.data,
        lateFee: { amount: '0', currency: row.data.lateFee.currency },
        revision: row.revision + 1,
        updatedAt: ctx.clock.iso(),
      };
      delete (next as { dealCancelPending?: unknown }).dealCancelPending;
      const saved = ctx.tx.repo(rentalReturnRepo).put(row.id, next, { expectedRevision: row.revision });
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onBlockAdded = defineSubscriber({
    name: 'rentals.return.on_block_added',
    module: RETURN_MODULE,
    events: [blockAddedView],
    handler(ctx, env) {
      const { blockerDid, blockedDid } = env.payload;
      const all = ctx.tx.repo(rentalReturnRepo).query({ limit: 500 });
      if (!all.ok) return all;
      for (const row of all.value.items) {
        const match =
          (row.data.ownerId === blockerDid && row.data.renterId === blockedDid) ||
          (row.data.ownerId === blockedDid && row.data.renterId === blockerDid);
        if (!match) continue;
        const saved = ctx.tx.repo(rentalReturnRepo).put(
          row.id,
          { ...row.data, notificationsSuppressed: true, revision: row.revision + 1, updatedAt: ctx.clock.iso() },
          { expectedRevision: row.revision },
        );
        if (!saved.ok) return saved;
      }
      return ok(undefined);
    },
  });

  const onPrivacyDeletion = defineSubscriber({
    name: 'rentals.return.on_privacy_deletion',
    module: RETURN_MODULE,
    events: [privacyDeletionCompletedView],
    handler(ctx, env) {
      const { deletedDid, pseudonymDid } = env.payload;
      const all = ctx.tx.repo(rentalReturnRepo).query({ limit: 500 });
      if (!all.ok) return all;
      for (const row of all.value.items) {
        if (row.data.ownerId !== deletedDid && row.data.renterId !== deletedDid) continue;
        const saved = ctx.tx.repo(rentalReturnRepo).put(
          row.id,
          {
            ...row.data,
            ownerId: row.data.ownerId === deletedDid ? pseudonymDid : row.data.ownerId,
            renterId: row.data.renterId === deletedDid ? pseudonymDid : row.data.renterId,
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
    returnReport,
    returnAttest,
    returnRecordReceived,
    returnContest,
    returnAdjustLateFee,
    returnWaiveDamage,
    returnDeclareNotReturned,
    returnSignCompletion,
    returnRenegotiate,
    returnReceive,
  ] as const;

  const queries = [returnGet, returnGetForReservation] as const;

  const subscribers = [
    onHandoffAttested,
    onDamageClaimed,
    onDamageResolved,
    onDepositAgreed,
    onDepositFunded,
    onDepositReleased,
    onDealCancelled,
    onBlockAdded,
    onPrivacyDeletion,
  ] as const;

  const all: readonly AnyDefinition[] = [...commands, ...queries, ...subscribers];
  return {
    commands,
    queries,
    subscribers,
    all,
    waiverStatusPort: createReturnWaiverStatusPort(),
    contextTermsPort: createReturnContextTermsPort(),
  };
}
