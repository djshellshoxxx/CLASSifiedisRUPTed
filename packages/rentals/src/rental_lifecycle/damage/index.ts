// F05.S02.M03 Rental damage claims — itemized claims bound to handoff-vs-return comparison,
// declared value cap, single counter-offer, silence -> escalation_due draft, excess Deal & ContextTermsPort.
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
  disputeOpenedEvent,
  disputeResolvedEvent,
  disputeWithdrawnEvent,
  type ContextTermsPort,
  type DealContextRef,
  type DealObligation,
  type DealParty,
} from '@classrup/commerce';
import {
  DAY_MS,
  HOUR_MS,
  MINUTE_MS,
  RECEIPT_BOUND_MS,
  actorDidSchema,
  addMoneyWires,
  boundedPlainNote,
  buildAndPublishStatement,
  cidSchema,
  cmpMoneyWires,
  isWithinReceiptBound,
  makeDealParties,
  makeDealRecipients,
  makeRentalEventParties,
  makeSingleObligation,
  moneyWireFromBigInt,
  moneyWireToBigInt,
  moneyWiresEqual,
  positiveMoneySchema,
  rentalReservationRepo,
  rentalStatementRepo,
  rentalsBaseErrors,
  resolveLocalPrincipal,
  subMoneyWires,
  verifyInboundEnvelope,
  type MoneyWire,
  type RentalsCommonPorts,
  type StoredStatementEnvelope,
} from '../../rental_catalog/availability/index.ts';
import {
  rentalDepositReleasedEvent,
  rentalDepositRepo,
  type DepositTerms,
} from '../../rental_catalog/deposits/index.ts';
import {
  rentalHandoffAttestedEvent,
  rentalHandoffRepo,
  type RentalHandoff,
} from '../handoff/index.ts';
import {
  rentalClosedEvent,
  rentalOverdueEvent,
  rentalReturnAttestedEvent,
  rentalReturnRepo,
  type RentalReturn,
} from '../return/index.ts';
import {
  DAMAGE_CLAIM_SCHEMA,
  DAMAGE_COUNTER_ACCEPTANCE_SCHEMA,
  DAMAGE_ESCALATION_SCHEMA,
  DAMAGE_INBOUND_STATEMENT_TYPES,
  DAMAGE_MODULE,
  DAMAGE_RENEGOTIATION_SCHEMA,
  DAMAGE_RESPONSE_SCHEMA,
  DAMAGE_WITHDRAWAL_SCHEMA,
  TERMINAL_DAMAGE_STATES,
  compareHandoffAndReturnChecklists,
  damageBasisSchema,
  damageClaimItemSchema,
  damageKindSchema,
  damageResponseKindSchema,
  rentalDamageClaimRepo,
  rentalDamageClaimedEvent,
  rentalDamageQuarantineRepo,
  rentalDamageResolvedEvent,
  rentalsDamageErrors,
  type DamageBasis,
  type DamageClaim,
  type DamageClaimItem,
  type DamageKind,
  type ReportProvenance,
} from './schema.ts';

export * from './schema.ts';

const DAMAGE_CLAIM_WINDOW_MS = 7 * DAY_MS;
const RESPONSE_WINDOW_MS = 7 * DAY_MS + 72 * HOUR_MS;
const NOT_RETURNED_MIN_OVERDUE_MS = 14 * DAY_MS;
const NOT_RETURNED_MAX_AFTER_DUE_MS = 30 * DAY_MS;
const ESCALATION_LAPSE_MS = 30 * DAY_MS;
const FROZEN_ESCALATION_MS = 14 * DAY_MS;

const DAMAGE_QUARANTINE_CODES: readonly AppError['code'][] = [
  'RENTALS_STATEMENT_INVALID',
  'UNSUPPORTED_SCHEMA_VERSION',
  'RENTALS_DAMAGE_NO_BASIS',
  'RENTALS_DAMAGE_WINDOW',
  'RENTALS_DAMAGE_EXCEEDS_VALUE',
  'RENTALS_DAMAGE_DUPLICATE',
  'RENTALS_DAMAGE_COUNTER_LIMIT',
  'EXPIRED',
  'VALIDATION_FAILED',
  'CONFLICT_STATE',
];

// ---------------- Consumed event views ----------------

const paymentAcknowledgedView = defineEvent(
  'commerce.payment.acknowledged',
  1,
  'P2',
  z.object({ contextRef: z.object({ type: z.string(), id: z.string() }) }),
);

const paymentFinalizedView = defineEvent(
  'commerce.payment.finalized',
  1,
  'P2',
  z.object({ contextRef: z.object({ type: z.string(), id: z.string() }) }),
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

const damageClaimPayloadSchema = z.strictObject({
  claimId: uuidv7String(),
  reservationId: uuidv7String(),
  kind: damageKindSchema,
  items: z.array(damageClaimItemSchema).min(1).max(10),
  totalClaimed: positiveMoneySchema,
  ownerDeclaredValue: positiveMoneySchema,
  basis: damageBasisSchema,
  respondBy: timestamp(),
});

const damageResponsePayloadSchema = z.strictObject({
  claimId: uuidv7String(),
  claimCid: cidSchema,
  kind: damageResponseKindSchema,
  counterAmount: positiveMoneySchema.optional(),
  counterAnswerBy: timestamp().optional(),
  note: boundedPlainNote(1000).optional(),
});

const damageCounterAcceptancePayloadSchema = z.strictObject({
  claimId: uuidv7String(),
  responseCid: cidSchema,
});

const damageWithdrawalPayloadSchema = z.strictObject({
  claimId: uuidv7String(),
  claimCid: cidSchema,
});

const damageEscalationPayloadSchema = z.strictObject({
  claimId: uuidv7String(),
  openerRole: z.enum(['owner', 'renter']),
  statement: boundedPlainNote(1000),
  disputeCaseId: z.string().min(1).max(128).optional(),
});

const damageRenegotiationPayloadSchema = z.strictObject({
  claimId: uuidv7String(),
  standingCids: z.array(cidSchema).min(1).max(10),
  renegotiationCid: cidSchema.optional(),
});

// ---------------- Helpers ----------------

function nextSeq(tx: ReadScope, claimId: string, author: string): number {
  const res = tx.repo(rentalStatementRepo).query({ where: { subjectId: claimId }, limit: 500 });
  if (!res.ok) return 1;
  let maxSeq = 0;
  for (const row of res.value.items) {
    if (row.data.author === author && row.data.seq > maxSeq) maxSeq = row.data.seq;
  }
  return maxSeq + 1;
}

function lastCid(tx: ReadScope, claimId: string, author: string): string | null {
  const res = tx.repo(rentalStatementRepo).query({ where: { subjectId: claimId }, limit: 500 });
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

function storeStmt(tx: WriteScope, claimId: string, env: StoredStatementEnvelope, nowIso: string): Result<void, AppError> {
  if (tx.repo(rentalStatementRepo).get(env.cid)) return ok(undefined);
  const saved = tx.repo(rentalStatementRepo).put(
    env.cid,
    {
      cid: env.cid,
      subjectId: claimId,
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

function findHandoff(tx: ReadScope, reservationId: string): RentalHandoff | undefined {
  const res = tx.repo(rentalHandoffRepo).query({ where: { reservationId }, limit: 5 });
  return res.ok ? res.value.items[0]?.data : undefined;
}

function findReturn(tx: ReadScope, reservationId: string): RentalReturn | undefined {
  const res = tx.repo(rentalReturnRepo).query({ where: { reservationId }, limit: 5 });
  return res.ok ? res.value.items[0]?.data : undefined;
}

function findAgreedOrFundedDeposit(tx: ReadScope, reservationId: string): DepositTerms | undefined {
  const res = tx.repo(rentalDepositRepo).query({ where: { reservationId }, limit: 20 });
  if (!res.ok) return undefined;
  return res.value.items.find((d) => Boolean(d.data.agreementCid))?.data;
}

function findFundedDeposit(tx: ReadScope, reservationId: string): DepositTerms | undefined {
  const res = tx.repo(rentalDepositRepo).query({ where: { reservationId }, limit: 20 });
  if (!res.ok) return undefined;
  return res.value.items.find(
    (d) =>
      d.data.state === 'funded' ||
      d.data.state === 'forfeit_claimed' ||
      d.data.state === 'release_pending' ||
      d.data.state === 'escalation_due' ||
      d.data.state === 'escalated_pending' ||
      d.data.state === 'disputed',
  )?.data;
}

function findClaimsForReservation(tx: ReadScope, reservationId: string): readonly StoredRecord<DamageClaim>[] {
  const res = tx.repo(rentalDamageClaimRepo).query({ where: { reservationId }, limit: 20 });
  return res.ok ? res.value.items : [];
}

function computeProvenance(ret: RentalReturn | undefined): ReportProvenance {
  if (!ret) return 'owner_only';
  if (ret.attestedBy === 'both') return 'bilateral';
  if (ret.attestedBy === 'owner_only' || ret.attestedBy === 'owner_differs') return 'owner_only';
  if (ret.reportCid) return 'renter_only';
  return 'owner_only';
}

function sumClaimItems(items: readonly DamageClaimItem[], currency: string): Result<MoneyWire, AppError> {
  if (items.length < 1 || items.length > 10) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'items', code: 'invalid_item_count' }] }));
  }
  let acc: MoneyWire = { amount: '0', currency };
  for (const item of items) {
    if (item.estimatedCost.currency !== currency) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'items', code: 'currency_mismatch' }] }));
    }
    const added = addMoneyWires(acc, item.estimatedCost);
    if (!added.ok) return added;
    acc = added.value;
  }
  const minor = moneyWireToBigInt(acc);
  if (!minor.ok || minor.value <= 0n) return err(appError('VALIDATION_FAILED'));
  return ok(acc);
}

/** Resolve ownerDeclaredValue from agreed deposit terms or the reservation's signed request (NEVER user input!). */
function resolveBoundDeclaredValue(tx: ReadScope, reservationId: string): Result<MoneyWire, AppError> {
  const dep = findAgreedOrFundedDeposit(tx, reservationId);
  if (dep) return ok(dep.declaredValue);
  const resRow = tx.repo(rentalReservationRepo).get(reservationId);
  if (!resRow) return err(appError('NOT_FOUND'));
  return ok(resRow.data.declaredValue);
}

/** Compute comparison basis and check V02 window + V03 worsening basis for a claim. */
function computeAndCheckBasis(
  tx: ReadScope,
  reservationId: string,
  kind: DamageKind,
  atMs: number,
): Result<{ readonly basis: DamageBasis; readonly windowEndsAt: string }, AppError> {
  const handoff = findHandoff(tx, reservationId);
  const ret = findReturn(tx, reservationId);
  if (!handoff || handoff.state !== 'attested' || !handoff.reportCid || !ret) {
    return err(rentalsDamageErrors.make('RENTALS_DAMAGE_WINDOW'));
  }
  if (ret.state === 'closed') {
    return err(rentalsDamageErrors.make('RENTALS_DAMAGE_WINDOW', { params: { reason: 'rental_closed' } }));
  }
  // V02: refused while RentalReturn holds verified return_waiver
  if (ret.waiverCid) {
    return err(rentalsDamageErrors.make('RENTALS_DAMAGE_WINDOW', { params: { reason: 'damage_waived' } }));
  }

  if (kind === 'not_returned') {
    if (ret.state !== 'overdue' && ret.state !== 'contested') {
      return err(rentalsDamageErrors.make('RENTALS_DAMAGE_WINDOW', { params: { reason: 'not_overdue_or_contested' } }));
    }
    if (ret.attestationCid || (ret.reportCid && ret.receiptVerdict !== 'not_received')) {
      return err(rentalsDamageErrors.make('RENTALS_DAMAGE_WINDOW', { params: { reason: 'uncontested_return_report' } }));
    }
    const dueMs = parseIso(ret.dueAt);
    const overdueStartMs = ret.overdueDetectedAt ? parseIso(ret.overdueDetectedAt) : parseIso(ret.graceUntil);
    const minEligibleMs = overdueStartMs + NOT_RETURNED_MIN_OVERDUE_MS;
    const maxEligibleMs = dueMs + NOT_RETURNED_MAX_AFTER_DUE_MS;
    if (atMs < minEligibleMs || atMs > maxEligibleMs) {
      return err(rentalsDamageErrors.make('RENTALS_DAMAGE_WINDOW', { params: { reason: 'outside_not_returned_window' } }));
    }
    const overdueMinutes = Math.max(0, Math.floor((atMs - dueMs) / MINUTE_MS));
    const basis: DamageBasis = {
      handoffReportCid: handoff.reportCid,
      provenance: computeProvenance(ret),
      ...(ret.conflictingReportCid ? { conflictingReportCid: ret.conflictingReportCid } : {}),
      worsenedItemIds: [],
      overdueMinutes,
    };
    return ok({ basis, windowEndsAt: new Date(maxEligibleMs).toISOString() });
  }

  // damage | missing_parts: within 7 days of signed return attestation time
  if (!ret.attestedAtClaim || !ret.returnConditionCid) {
    return err(rentalsDamageErrors.make('RENTALS_DAMAGE_WINDOW', { params: { reason: 'return_not_attested' } }));
  }
  const attestedMs = parseIso(ret.attestedAtClaim);
  const windowEndMs = attestedMs + DAMAGE_CLAIM_WINDOW_MS;
  if (atMs < attestedMs || atMs > windowEndMs) {
    return err(rentalsDamageErrors.make('RENTALS_DAMAGE_WINDOW', { params: { reason: 'window_expired' } }));
  }

  const comparison = compareHandoffAndReturnChecklists(handoff.checklist, ret.checklist);
  if (comparison.worsenedItemIds.length === 0) {
    return err(rentalsDamageErrors.make('RENTALS_DAMAGE_NO_BASIS'));
  }

  const basis: DamageBasis = {
    handoffReportCid: handoff.reportCid,
    returnConditionCid: ret.returnConditionCid,
    provenance: computeProvenance(ret),
    ...(ret.conflictingReportCid ? { conflictingReportCid: ret.conflictingReportCid } : {}),
    worsenedItemIds: [...comparison.worsenedItemIds],
  };
  return ok({ basis, windowEndsAt: new Date(windowEndMs).toISOString() });
}

function basesEqual(a: DamageBasis, b: DamageBasis): boolean {
  if (a.handoffReportCid !== b.handoffReportCid) return false;
  if ((a.returnConditionCid ?? undefined) !== (b.returnConditionCid ?? undefined)) return false;
  if (a.provenance !== b.provenance) return false;
  if ((a.conflictingReportCid ?? undefined) !== (b.conflictingReportCid ?? undefined)) return false;
  if (a.worsenedItemIds.length !== b.worsenedItemIds.length) return false;
  const sa = [...a.worsenedItemIds].sort();
  const sb = [...b.worsenedItemIds].sort();
  return sa.every((v, i) => v === sb[i]);
}

function allEvidenceRefs(claim: DamageClaim): string[] {
  const refs = new Set<string>();
  for (const item of claim.items) {
    for (const ref of item.evidenceRefs) refs.add(ref);
  }
  return [...refs];
}

/** Apply deadlines on the fly (silence -> escalation_due draft, NEVER acceptance!). */
function evaluateDamageClocks(claim: DamageClaim, nowMs: number, nowIso: string): DamageClaim {
  if (TERMINAL_DAMAGE_STATES.has(claim.state)) return claim;

  if (claim.state === 'claimed') {
    if (nowMs >= parseIso(claim.respondBy) + RECEIPT_BOUND_MS) {
      return {
        ...claim,
        state: 'escalation_due',
        escalationEnteredAt: nowIso,
        draftCase: {
          contextRef: { type: 'rental_damage', id: claim.id },
          designatedOpener: 'owner',
          reason: claim.kind === 'not_returned' ? 'not_received' : 'damage',
          description: `Renter did not respond to ${claim.kind} claim before respondBy deadline.`,
          evidenceRefs: allEvidenceRefs(claim),
          createdAt: nowIso,
        },
        updatedAt: nowIso,
      };
    }
  }
  if (claim.state === 'countered' && claim.counterAnswerBy) {
    if (nowMs >= parseIso(claim.counterAnswerBy) + RECEIPT_BOUND_MS) {
      return {
        ...claim,
        state: 'escalation_due',
        escalationEnteredAt: nowIso,
        draftCase: {
          contextRef: { type: 'rental_damage', id: claim.id },
          designatedOpener: 'renter',
          reason: claim.kind === 'not_returned' ? 'not_received' : 'damage',
          description: `Owner did not respond to counter-offer before counterAnswerBy deadline.`,
          evidenceRefs: allEvidenceRefs(claim),
          createdAt: nowIso,
        },
        updatedAt: nowIso,
      };
    }
  }
  if (claim.state === 'frozen' && claim.frozenAt && nowMs >= parseIso(claim.frozenAt) + FROZEN_ESCALATION_MS) {
    const opener: 'owner' | 'renter' = claim.frozenForkParty === 'owner' ? 'renter' : 'owner';
    return {
      ...claim,
      state: 'escalation_due',
      escalationEnteredAt: nowIso,
      draftCase: {
        contextRef: { type: 'rental_damage', id: claim.id },
        designatedOpener: opener,
        reason: 'damage',
        description: 'Frozen damage claim unresolved after 14 days.',
        evidenceRefs: allEvidenceRefs(claim),
        createdAt: nowIso,
      },
      updatedAt: nowIso,
    };
  }
  if (
    (claim.state === 'escalation_due' || claim.state === 'escalated_pending') &&
    claim.escalationEnteredAt &&
    nowMs >= parseIso(claim.escalationEnteredAt) + ESCALATION_LAPSE_MS
  ) {
    const next: DamageClaim = {
      ...claim,
      outcome: 'dispute_unresolved',
      state: 'resolved_unsettled',
      updatedAt: nowIso,
    };
    delete (next as { agreedAmount?: unknown }).agreedAmount;
    return next;
  }
  return claim;
}

// ---------------- ContextTermsPort (F09.S01.M01) ----------------

export function createDamageContextTermsPort(): ContextTermsPort {
  return {
    registeredTypes: () => ['rental_damage'],
    openerRole: () => 'payee',
    ownerRole: () => 'payee',
    resolveContext(contextRef: DealContextRef, _contextCid: string, tx?: ReadScope) {
      if (contextRef.type !== 'rental_damage') return err(appError('VALIDATION_FAILED'));
      if (!tx) return err(appError('NOT_FOUND'));
      const row = tx.repo(rentalDamageClaimRepo).get(contextRef.id);
      if (!row) return err(appError('NOT_FOUND'));
      return ok({ openerDid: row.data.ownerId, ownerDid: row.data.ownerId });
    },
    verify(
      contextRef: DealContextRef,
      _contextCid: string,
      parties: readonly DealParty[],
      obligations: readonly DealObligation[],
      tx?: ReadScope,
    ) {
      if (contextRef.type !== 'rental_damage') return err(appError('VALIDATION_FAILED'));
      if (!tx) return err(appError('NOT_FOUND'));
      const row = tx.repo(rentalDamageClaimRepo).get(contextRef.id);
      if (!row) return err(appError('NOT_FOUND'));
      const c = row.data;
      const agreed = c.agreedAmount;
      if (!agreed) return err(appError('NOT_FOUND'));
      if (obligations.length !== 1) return err(appError('VALIDATION_FAILED'));
      const ob = obligations[0]!;
      const hasOwner = parties.some((p) => p.did === c.ownerId);
      const hasRenter = parties.some((p) => p.did === c.renterId);
      if (!hasOwner || !hasRenter) return err(appError('VALIDATION_FAILED'));
      if (ob.payerId !== c.renterId || ob.payeeId !== c.ownerId || ob.purpose !== 'damage') {
        return err(appError('VALIDATION_FAILED'));
      }
      const retained = c.retainedFromDeposit ?? { amount: '0', currency: agreed.currency };
      const expectedExcess = subMoneyWires(agreed, retained);
      if (!expectedExcess.ok || !moneyWiresEqual(ob.amount, expectedExcess.value)) {
        return err(appError('VALIDATION_FAILED'));
      }
      return ok(undefined);
    },
  };
}

// ---------------- Command / Query Input Schemas ----------------

export type DamageModuleOptions = RentalsCommonPorts;

const claimDamageInput = z.strictObject({
  reservationId: uuidv7String(),
  kind: damageKindSchema,
  items: z.array(damageClaimItemSchema).min(1).max(10),
});

const respondDamageInput = z.strictObject({
  claimId: uuidv7String(),
  expectedRevision: z.int().min(1),
  claimCid: cidSchema,
  kind: damageResponseKindSchema,
  counterAmount: positiveMoneySchema.optional(),
  note: boundedPlainNote(1000).optional(),
});

const acceptCounterInput = z.strictObject({
  claimId: uuidv7String(),
  expectedRevision: z.int().min(1),
  responseCid: cidSchema,
});

const withdrawDamageInput = z.strictObject({
  claimId: uuidv7String(),
  expectedRevision: z.int().min(1),
});

const escalateDamageInput = z.strictObject({
  claimId: uuidv7String(),
  expectedRevision: z.int().min(1),
  statement: boundedPlainNote(1000),
});

const renegotiateDamageInput = z.strictObject({
  claimId: uuidv7String(),
  expectedRevision: z.int().min(1),
  standingCids: z.array(cidSchema).min(1).max(10),
  renegotiationCid: cidSchema.optional(),
});

const receiveDamageInput = z.strictObject({
  envelope: z.unknown(),
  via: z.string().min(1).max(256).optional(),
});

const compareReportsInput = z.strictObject({ reservationId: uuidv7String() });
const getDamageInput = z.strictObject({ claimId: uuidv7String() });

/** Build all 9 F05.S02.M03 damage claim commands & queries plus 12 lifecycle subscribers. */
export function damageDefinitions(options: DamageModuleOptions = {}) {
  const me = (actor: Actor) => resolveLocalPrincipal(options, actor);

  /** Open excess payment Deal for `agreedAmount - retainedFromDeposit` (only when > 0, never double-recovering!). */
  async function maybeOpenExcessDeal(
    ctx: CommandContext,
    claim: DamageClaim,
    agreedAmount: MoneyWire,
    retainedFromDeposit: MoneyWire,
    contextCid: string,
  ): Promise<Result<string | undefined, AppError>> {
    const excess = subMoneyWires(agreedAmount, retainedFromDeposit);
    if (!excess.ok) return excess;
    const excessMinor = moneyWireToBigInt(excess.value);
    if (!excessMinor.ok || excessMinor.value <= 0n) return ok(undefined);

    const dealId = deriveDealId({ type: 'rental_damage', id: claim.id }, contextCid);
    if (options.dealPort && me(ctx.actor) === claim.ownerId) {
      const opened = await options.dealPort.open(ctx, {
        contextRef: { type: 'rental_damage', id: claim.id },
        contextCid,
        parties: makeDealParties(claim.renterId, claim.ownerId),
        obligations: makeSingleObligation({
          obligationId: `damage:${claim.id}`,
          payerId: claim.renterId,
          payeeId: claim.ownerId,
          amount: excess.value,
          purpose: 'damage',
        }),
        recipients: makeDealRecipients(claim.ownerId, claim.renterId),
        expiresInDays: 30,
      });
      if (!opened.ok) return opened;
      return ok(opened.value.dealId);
    }
    return ok(dealId);
  }

  // ---------------- 1. rentals.damage.claim ----------------
  const damageClaim = defineCommand({
    name: 'rentals.damage.claim',
    module: DAMAGE_MODULE,
    capability: 'rentals.damage.claim',
    input: claimDamageInput,
    idempotent: true,
    deliveryEligible: true,
    handler(ctx, input) {
      const ownerId = me(ctx.actor);
      const resRow = ctx.tx.repo(rentalReservationRepo).get(input.reservationId);
      if (!resRow) return err(appError('NOT_FOUND'));
      const res = resRow.data;
      if (res.ownerId !== ownerId) return err(appError('FORBIDDEN'));

      // V06: unique (reservationId, kind)
      const existingSameKind = findClaimsForReservation(ctx.tx, res.id).find((c) => c.data.kind === input.kind);
      if (existingSameKind) {
        return err(rentalsDamageErrors.make('RENTALS_DAMAGE_DUPLICATE'));
      }

      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      // V02 + V03: window, waiver, and comparison basis
      const basisCheck = computeAndCheckBasis(ctx.tx, res.id, input.kind, nowMs);
      if (!basisCheck.ok) return basisCheck;

      // V04 + V05: item sum in reservation currency
      const totalRes = sumClaimItems(input.items, res.rent.currency);
      if (!totalRes.ok) return totalRes;

      // V10 + V09: bound ownerDeclaredValue (deposit terms or signed request) and cap check
      const declaredRes = resolveBoundDeclaredValue(ctx.tx, res.id);
      if (!declaredRes.ok) return declaredRes;
      const cmpVal = cmpMoneyWires(totalRes.value, declaredRes.value);
      if (!cmpVal.ok || cmpVal.value > 0) {
        return err(rentalsDamageErrors.make('RENTALS_DAMAGE_EXCEEDS_VALUE'));
      }

      const claimId = ctx.ids.next();
      const respondBy = new Date(nowMs + RESPONSE_WINDOW_MS).toISOString();
      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: DAMAGE_CLAIM_SCHEMA,
        author: ownerId,
        createdAt: nowIso,
        seq: 1,
        prev: null,
        payload: {
          claimId,
          reservationId: res.id,
          kind: input.kind,
          items: [...input.items],
          totalClaimed: totalRes.value,
          ownerDeclaredValue: declaredRes.value,
          basis: basisCheck.value.basis,
          respondBy,
        },
        recipients: [res.renterId],
      });
      if (!pub.ok) return pub;
      const rec = storeStmt(ctx.tx, claimId, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      const record: DamageClaim = {
        id: claimId,
        tenantId: ctx.tenantId,
        reservationId: res.id,
        ownerId,
        renterId: res.renterId,
        kind: input.kind,
        items: [...input.items],
        totalClaimed: totalRes.value,
        ownerDeclaredValue: declaredRes.value,
        basis: basisCheck.value.basis,
        claimCid: pub.value.cid,
        claimCreatedAt: nowIso,
        respondBy,
        state: 'claimed',
        syncState: pub.value.syncState,
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const saved = ctx.tx.repo(rentalDamageClaimRepo).put(claimId, record, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      ctx.emit(rentalDamageClaimedEvent, {
        aggregate: { type: 'rental_damage_claim', id: claimId },
        revision: saved.value.revision,
        payload: {
          claimId,
          reservationId: res.id,
          ownerId,
          renterId: res.renterId,
          kind: input.kind,
          totalClaimed: totalRes.value,
          claimCid: pub.value.cid,
          respondBy,
        },
      });
      return ok({
        claimId,
        claimCid: pub.value.cid,
        basis: basisCheck.value.basis,
        ownerDeclaredValue: declaredRes.value,
        respondBy,
        syncState: pub.value.syncState,
      });
    },
  });

  // ---------------- 2. rentals.damage.respond ----------------
  const damageRespond = defineCommand({
    name: 'rentals.damage.respond',
    module: DAMAGE_MODULE,
    capability: 'rentals.damage.respond',
    input: respondDamageInput,
    idempotent: true,
    deliveryEligible: true,
    async handler(ctx, input) {
      const renterId = me(ctx.actor);
      const row = ctx.tx.repo(rentalDamageClaimRepo).get(input.claimId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.data.renterId !== renterId) return err(appError('FORBIDDEN'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const current = evaluateDamageClocks(row.data, nowMs, nowIso);
      if (current.state === 'countered' && input.kind === 'counter') {
        return err(rentalsDamageErrors.make('RENTALS_DAMAGE_COUNTER_LIMIT'));
      }
      if (current.state !== 'claimed') return err(appError('CONFLICT_STATE'));
      if (input.claimCid !== current.claimCid) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'claimCid', code: 'claim_cid_mismatch' }] }));
      }
      if (nowMs > parseIso(current.respondBy)) return err(appError('EXPIRED'));

      let counterAnswerBy: string | undefined;
      if (input.kind === 'counter') {
        if (!input.counterAmount) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'counterAmount', code: 'required_for_counter' }] }));
        }
        const cmpCounter = cmpMoneyWires(input.counterAmount, current.totalClaimed);
        const counterMinor = moneyWireToBigInt(input.counterAmount);
        if (!counterMinor.ok || counterMinor.value <= 0n || !cmpCounter.ok || cmpCounter.value >= 0) {
          return err(rentalsDamageErrors.make('RENTALS_DAMAGE_COUNTER_LIMIT'));
        }
        counterAnswerBy = new Date(nowMs + RESPONSE_WINDOW_MS).toISOString();
      }

      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: DAMAGE_RESPONSE_SCHEMA,
        author: renterId,
        createdAt: nowIso,
        seq: nextSeq(ctx.tx, row.id, renterId),
        prev: lastCid(ctx.tx, row.id, renterId),
        payload: {
          claimId: row.id,
          claimCid: input.claimCid,
          kind: input.kind,
          ...(input.counterAmount ? { counterAmount: input.counterAmount } : {}),
          ...(counterAnswerBy ? { counterAnswerBy } : {}),
          ...(input.note !== undefined ? { note: input.note } : {}),
        },
        recipients: [current.ownerId],
      });
      if (!pub.ok) return pub;
      const rec = storeStmt(ctx.tx, row.id, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      const response = {
        kind: input.kind,
        ...(input.counterAmount ? { counterAmount: input.counterAmount } : {}),
        ...(input.note !== undefined ? { note: input.note } : {}),
        responseCid: pub.value.cid,
        createdAtClaim: nowIso,
      };

      if (input.kind === 'accepted') {
        const fundedDeposit = findFundedDeposit(ctx.tx, current.reservationId);
        let excessDealId: string | undefined;
        if (!fundedDeposit) {
          const opened = await maybeOpenExcessDeal(
            ctx,
            current,
            current.totalClaimed,
            { amount: '0', currency: current.totalClaimed.currency },
            pub.value.cid,
          );
          if (!opened.ok) return opened;
          excessDealId = opened.value;
        }
        const next: DamageClaim = {
          ...current,
          response,
          agreedAmount: current.totalClaimed,
          ...(excessDealId ? { excessDealId } : {}),
          settlement: fundedDeposit
            ? { via: 'deposit_forfeit', contextRef: { type: 'rental_deposit', id: fundedDeposit.id } }
            : { via: 'payment_claim', contextRef: { type: 'rental_damage', id: row.id }, proof: 'none' },
          outcome: 'accepted',
          state: 'accepted',
          syncState: { ...current.syncState, ...pub.value.syncState },
          revision: row.revision + 1,
          updatedAt: nowIso,
        };
        const saved = ctx.tx.repo(rentalDamageClaimRepo).put(row.id, next, { expectedRevision: row.revision });
        if (!saved.ok) return saved;
        ctx.emit(rentalDamageResolvedEvent, {
          aggregate: { type: 'rental_damage_claim', id: row.id },
          revision: saved.value.revision,
          payload: {
            claimId: row.id,
            reservationId: next.reservationId,
            ownerId: next.ownerId,
            renterId: next.renterId,
            kind: next.kind,
            outcome: 'accepted',
            agreedAmount: next.totalClaimed,
          },
        });
        return ok({
          claimId: row.id,
          revision: saved.value.revision,
          state: 'accepted' as const,
          responseCid: pub.value.cid,
          syncState: next.syncState,
        });
      }

      if (input.kind === 'counter') {
        const next: DamageClaim = {
          ...current,
          response,
          counterAnswerBy,
          state: 'countered',
          syncState: { ...current.syncState, ...pub.value.syncState },
          revision: row.revision + 1,
          updatedAt: nowIso,
        };
        const saved = ctx.tx.repo(rentalDamageClaimRepo).put(row.id, next, { expectedRevision: row.revision });
        if (!saved.ok) return saved;
        return ok({
          claimId: row.id,
          revision: saved.value.revision,
          state: 'countered' as const,
          responseCid: pub.value.cid,
          syncState: next.syncState,
        });
      }

      // contest -> prefilled draft case for renter to explicitly escalate via rentals.damage.escalate
      const next: DamageClaim = {
        ...current,
        response,
        escalatedFrom: 'claimed',
        disputeOpenerRole: 'renter',
        draftCase: {
          contextRef: { type: 'rental_damage', id: row.id },
          designatedOpener: 'renter',
          reason: current.kind === 'not_returned' ? 'not_received' : 'damage',
          description: input.note ?? 'Renter contested damage claim.',
          evidenceRefs: allEvidenceRefs(current),
          createdAt: nowIso,
        },
        syncState: { ...current.syncState, ...pub.value.syncState },
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      const saved = ctx.tx.repo(rentalDamageClaimRepo).put(row.id, next, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      return ok({
        claimId: row.id,
        revision: saved.value.revision,
        state: next.state,
        responseCid: pub.value.cid,
        syncState: next.syncState,
      });
    },
  });

  // ---------------- 3. rentals.damage.accept_counter ----------------
  const damageAcceptCounter = defineCommand({
    name: 'rentals.damage.accept_counter',
    module: DAMAGE_MODULE,
    capability: 'rentals.damage.decide',
    input: acceptCounterInput,
    idempotent: true,
    deliveryEligible: true,
    async handler(ctx, input) {
      const ownerId = me(ctx.actor);
      const row = ctx.tx.repo(rentalDamageClaimRepo).get(input.claimId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.data.ownerId !== ownerId) return err(appError('FORBIDDEN'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const current = evaluateDamageClocks(row.data, nowMs, nowIso);
      if (current.state !== 'countered' || !current.response || current.response.kind !== 'counter' || !current.response.counterAmount) {
        return err(appError('CONFLICT_STATE'));
      }
      if (input.responseCid !== current.response.responseCid) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'responseCid', code: 'response_cid_mismatch' }] }));
      }
      if (current.counterAnswerBy && nowMs > parseIso(current.counterAnswerBy)) {
        return err(appError('EXPIRED'));
      }

      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: DAMAGE_COUNTER_ACCEPTANCE_SCHEMA,
        author: ownerId,
        createdAt: nowIso,
        seq: nextSeq(ctx.tx, row.id, ownerId),
        prev: lastCid(ctx.tx, row.id, ownerId),
        payload: {
          claimId: row.id,
          responseCid: input.responseCid,
        },
        recipients: [current.renterId],
      });
      if (!pub.ok) return pub;
      const rec = storeStmt(ctx.tx, row.id, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      const agreedAmount = current.response.counterAmount;
      const fundedDeposit = findFundedDeposit(ctx.tx, current.reservationId);
      let excessDealId: string | undefined;
      if (!fundedDeposit) {
        const opened = await maybeOpenExcessDeal(
          ctx,
          current,
          agreedAmount,
          { amount: '0', currency: agreedAmount.currency },
          pub.value.cid,
        );
        if (!opened.ok) return opened;
        excessDealId = opened.value;
      }

      const next: DamageClaim = {
        ...current,
        counterAcceptanceCid: pub.value.cid,
        agreedAmount,
        ...(excessDealId ? { excessDealId } : {}),
        settlement: fundedDeposit
          ? { via: 'deposit_forfeit', contextRef: { type: 'rental_deposit', id: fundedDeposit.id } }
          : { via: 'payment_claim', contextRef: { type: 'rental_damage', id: row.id }, proof: 'none' },
        outcome: 'counter_accepted',
        state: 'accepted',
        syncState: { ...current.syncState, ...pub.value.syncState },
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      const saved = ctx.tx.repo(rentalDamageClaimRepo).put(row.id, next, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      ctx.emit(rentalDamageResolvedEvent, {
        aggregate: { type: 'rental_damage_claim', id: row.id },
        revision: saved.value.revision,
        payload: {
          claimId: row.id,
          reservationId: next.reservationId,
          ownerId: next.ownerId,
          renterId: next.renterId,
          kind: next.kind,
          outcome: 'counter_accepted',
          agreedAmount,
        },
      });
      return ok({
        claimId: row.id,
        revision: saved.value.revision,
        agreedAmount,
        syncState: next.syncState,
      });
    },
  });

  // ---------------- 4. rentals.damage.withdraw ----------------
  const damageWithdraw = defineCommand({
    name: 'rentals.damage.withdraw',
    module: DAMAGE_MODULE,
    capability: 'rentals.damage.decide',
    input: withdrawDamageInput,
    idempotent: true,
    deliveryEligible: true,
    handler(ctx, input) {
      const ownerId = me(ctx.actor);
      const row = ctx.tx.repo(rentalDamageClaimRepo).get(input.claimId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.data.ownerId !== ownerId) return err(appError('FORBIDDEN'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const current = evaluateDamageClocks(row.data, nowMs, nowIso);
      if (
        current.state !== 'claimed' &&
        current.state !== 'countered' &&
        current.state !== 'escalation_due' &&
        current.state !== 'frozen'
      ) {
        return err(appError('CONFLICT_STATE'));
      }

      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: DAMAGE_WITHDRAWAL_SCHEMA,
        author: ownerId,
        createdAt: nowIso,
        seq: nextSeq(ctx.tx, row.id, ownerId),
        prev: lastCid(ctx.tx, row.id, ownerId),
        payload: {
          claimId: row.id,
          claimCid: current.claimCid,
        },
        recipients: [current.renterId],
      });
      if (!pub.ok) return pub;
      const rec = storeStmt(ctx.tx, row.id, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      const next: DamageClaim = {
        ...current,
        withdrawalCid: pub.value.cid,
        outcome: 'withdrawn',
        state: 'withdrawn',
        syncState: { ...current.syncState, ...pub.value.syncState },
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      const saved = ctx.tx.repo(rentalDamageClaimRepo).put(row.id, next, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      ctx.emit(rentalDamageResolvedEvent, {
        aggregate: { type: 'rental_damage_claim', id: row.id },
        revision: saved.value.revision,
        payload: {
          claimId: row.id,
          reservationId: next.reservationId,
          ownerId: next.ownerId,
          renterId: next.renterId,
          kind: next.kind,
          outcome: 'withdrawn',
        },
      });
      return ok({ claimId: row.id, revision: saved.value.revision });
    },
  });

  // ---------------- 5. rentals.damage.escalate ----------------
  const damageEscalate = defineCommand({
    name: 'rentals.damage.escalate',
    module: DAMAGE_MODULE,
    capability: 'rentals.damage.escalate',
    input: escalateDamageInput,
    idempotent: true,
    deliveryEligible: true,
    async handler(ctx, input) {
      const principal = me(ctx.actor);
      const row = ctx.tx.repo(rentalDamageClaimRepo).get(input.claimId);
      if (!row) return err(appError('NOT_FOUND'));
      const isOwner = row.data.ownerId === principal;
      const isRenter = row.data.renterId === principal;
      if (!isOwner && !isRenter) return err(appError('FORBIDDEN'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const current = evaluateDamageClocks(row.data, nowMs, nowIso);

      // Strictly enforce designated opener per state!
      let openerRole: 'owner' | 'renter';
      let escalatedFrom: 'claimed' | 'countered' | 'escalation_due';
      if (current.state === 'claimed') {
        // Contesting renter opens case from claimed.
        if (!isRenter) return err(appError('FORBIDDEN'));
        openerRole = 'renter';
        escalatedFrom = 'claimed';
      } else if (current.state === 'countered') {
        // Owner rejecting counter opens case from countered.
        if (!isOwner) return err(appError('FORBIDDEN'));
        openerRole = 'owner';
        escalatedFrom = 'countered';
      } else if (current.state === 'escalation_due') {
        const designated = current.draftCase?.designatedOpener ?? 'owner';
        if ((designated === 'owner' && !isOwner) || (designated === 'renter' && !isRenter)) {
          return err(appError('FORBIDDEN'));
        }
        openerRole = designated;
        escalatedFrom = 'escalation_due';
      } else {
        return err(appError('CONFLICT_STATE'));
      }

      // Open F09 case BEFORE state change so partial failure never leaves claim escalated without a case!
      let disputeCaseId = current.disputeCaseId;
      if (options.disputePort) {
        const opened = await options.disputePort.open(ctx, {
          contextRef: { type: 'rental_damage', id: row.id },
          contextCid: current.claimCid,
          parties: makeRentalEventParties(current.ownerId, current.renterId),
          reason: current.kind === 'not_returned' ? 'not_received' : 'damage',
          description: input.statement,
          evidenceRefs: allEvidenceRefs(current),
        });
        if (!opened.ok) return opened;
        disputeCaseId = opened.value.caseId;
      } else {
        disputeCaseId = disputeCaseId ?? ctx.ids.next();
      }

      const counterparty = isOwner ? current.renterId : current.ownerId;
      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: DAMAGE_ESCALATION_SCHEMA,
        author: principal,
        createdAt: nowIso,
        seq: nextSeq(ctx.tx, row.id, principal),
        prev: lastCid(ctx.tx, row.id, principal),
        payload: {
          claimId: row.id,
          openerRole,
          statement: input.statement,
          disputeCaseId,
        },
        recipients: [counterparty],
      });
      if (!pub.ok) return pub;
      const rec = storeStmt(ctx.tx, row.id, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      const next: DamageClaim = {
        ...current,
        disputeCaseId,
        disputeOpenerRole: openerRole,
        escalatedFrom,
        escalationNoticeCid: pub.value.cid,
        state: 'escalated',
        syncState: { ...current.syncState, ...pub.value.syncState },
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      const saved = ctx.tx.repo(rentalDamageClaimRepo).put(row.id, next, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      return ok({
        claimId: row.id,
        revision: saved.value.revision,
        disputeCaseId,
        noticeCid: pub.value.cid,
      });
    },
  });

  // ---------------- 6. rentals.damage.renegotiate ----------------
  const damageRenegotiate = defineCommand({
    name: 'rentals.damage.renegotiate',
    module: DAMAGE_MODULE,
    capability: 'rentals.damage.renegotiate',
    input: renegotiateDamageInput,
    idempotent: true,
    deliveryEligible: true,
    handler(ctx, input): Result<{
      readonly claimId: string;
      readonly revision: number;
      readonly renegotiationCid: string;
      readonly signatures: 1 | 2;
      readonly state: 'frozen' | 'claimed' | 'countered';
      readonly syncState: DamageClaim['syncState'];
    }, AppError> {
      const principal = me(ctx.actor);
      const row = ctx.tx.repo(rentalDamageClaimRepo).get(input.claimId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.data.ownerId !== principal && row.data.renterId !== principal) return err(appError('FORBIDDEN'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      if (row.data.state !== 'frozen') return err(appError('CONFLICT_STATE'));

      const nowIso = ctx.clock.iso();
      const counterparty = principal === row.data.ownerId ? row.data.renterId : row.data.ownerId;
      const pending = row.data.pendingRenegotiation;

      if (input.renegotiationCid && pending && pending.renegotiationCid === input.renegotiationCid) {
        if (pending.signers.includes(principal)) return err(appError('CONFLICT_STATE'));
        const pub = buildAndPublishStatement(ctx.tx, options, {
          type: DAMAGE_RENEGOTIATION_SCHEMA,
          author: principal,
          createdAt: nowIso,
          seq: nextSeq(ctx.tx, row.id, principal),
          prev: lastCid(ctx.tx, row.id, principal),
          payload: {
            claimId: row.id,
            standingCids: [...pending.standingCids],
            renegotiationCid: pending.renegotiationCid,
          },
          recipients: [counterparty],
        });
        if (!pub.ok) return pub;
        const rec = storeStmt(ctx.tx, row.id, pub.value.envelope, nowIso);
        if (!rec.ok) return rec;

        const restored = row.data.frozenFrom ?? 'claimed';
        const next: DamageClaim = {
          ...row.data,
          state: restored,
          syncState: { ...row.data.syncState, ...pub.value.syncState },
          revision: row.revision + 1,
          updatedAt: nowIso,
        };
        delete (next as { frozenFrom?: unknown }).frozenFrom;
        delete (next as { frozenAt?: unknown }).frozenAt;
        delete (next as { frozenForkParty?: unknown }).frozenForkParty;
        delete (next as { pendingRenegotiation?: unknown }).pendingRenegotiation;
        const saved = ctx.tx.repo(rentalDamageClaimRepo).put(row.id, next, { expectedRevision: row.revision });
        if (!saved.ok) return saved;
        return ok({
          claimId: row.id,
          revision: saved.value.revision,
          renegotiationCid: pending.renegotiationCid,
          signatures: 2 as const,
          state: restored,
          syncState: next.syncState,
        });
      }

      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: DAMAGE_RENEGOTIATION_SCHEMA,
        author: principal,
        createdAt: nowIso,
        seq: nextSeq(ctx.tx, row.id, principal),
        prev: lastCid(ctx.tx, row.id, principal),
        payload: {
          claimId: row.id,
          standingCids: [...input.standingCids],
        },
        recipients: [counterparty],
      });
      if (!pub.ok) return pub;
      const rec = storeStmt(ctx.tx, row.id, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      const next: DamageClaim = {
        ...row.data,
        pendingRenegotiation: {
          renegotiationCid: pub.value.cid,
          standingCids: [...input.standingCids],
          signers: [principal],
        },
        syncState: { ...row.data.syncState, ...pub.value.syncState },
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      const saved = ctx.tx.repo(rentalDamageClaimRepo).put(row.id, next, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      return ok({
        claimId: row.id,
        revision: saved.value.revision,
        renegotiationCid: pub.value.cid,
        signatures: 1 as const,
        state: 'frozen' as const,
        syncState: next.syncState,
      });
    },
  });

  // ---------------- 7. rentals.damage.receive ----------------
  const damageReceive = defineCommand({
    name: 'rentals.damage.receive',
    module: DAMAGE_MODULE,
    capability: 'rentals.damage.receive',
    input: receiveDamageInput,
    idempotent: true,
    handler: quarantiningIntake(
      rentalDamageQuarantineRepo,
      'rentals.damage.receive',
      DAMAGE_QUARANTINE_CODES,
      async (ctx, input) => {
        const verified = verifyInboundEnvelope(input.envelope, DAMAGE_INBOUND_STATEMENT_TYPES);
        if (!verified.ok) return verified;
        const env = verified.value;
        const nowMs = ctx.clock.now();
        const nowIso = ctx.clock.iso();

        if (ctx.tx.repo(rentalStatementRepo).get(env.cid)) {
          return ok({ accepted: true, appliedIds: [] as string[] });
        }

        // 1) damage_claim (owner)
        if (env.type === DAMAGE_CLAIM_SCHEMA) {
          const parsed = damageClaimPayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          const resRow = ctx.tx.repo(rentalReservationRepo).get(p.reservationId);
          if (!resRow) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const res = resRow.data;
          if (env.author !== res.ownerId) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));

          // V02: createdAt within window and received within 72h
          if (!isWithinReceiptBound(env.createdAt, nowMs)) {
            return err(rentalsDamageErrors.make('RENTALS_DAMAGE_WINDOW'));
          }
          const basisCheck = computeAndCheckBasis(ctx.tx, res.id, p.kind, parseIso(env.createdAt));
          if (!basisCheck.ok) return basisCheck;
          // V03: receiver's recomputed basis including provenance MUST match claimed basis!
          if (!basesEqual(basisCheck.value.basis, p.basis)) {
            return err(rentalsDamageErrors.make('RENTALS_DAMAGE_NO_BASIS'));
          }
          // V04 + V05: sum of items equals totalClaimed
          const computedSum = sumClaimItems(p.items, res.rent.currency);
          if (!computedSum.ok || !moneyWiresEqual(computedSum.value, p.totalClaimed)) {
            return err(appError('VALIDATION_FAILED'));
          }
          // V10 + V09: declared value matches bound value and totalClaimed <= ownerDeclaredValue
          const boundDeclared = resolveBoundDeclaredValue(ctx.tx, res.id);
          if (!boundDeclared.ok || !moneyWiresEqual(p.ownerDeclaredValue, boundDeclared.value)) {
            return err(appError('VALIDATION_FAILED'));
          }
          const cmpVal = cmpMoneyWires(p.totalClaimed, boundDeclared.value);
          if (!cmpVal.ok || cmpVal.value > 0) {
            return err(rentalsDamageErrors.make('RENTALS_DAMAGE_EXCEEDS_VALUE'));
          }
          // V06: unique (reservationId, kind)
          if (findClaimsForReservation(ctx.tx, res.id).some((c) => c.data.kind === p.kind)) {
            return err(rentalsDamageErrors.make('RENTALS_DAMAGE_DUPLICATE'));
          }

          const rec = storeStmt(ctx.tx, p.claimId, env, nowIso);
          if (!rec.ok) return rec;
          const record: DamageClaim = {
            id: p.claimId,
            tenantId: ctx.tenantId,
            reservationId: res.id,
            ownerId: res.ownerId,
            renterId: res.renterId,
            kind: p.kind,
            items: [...p.items],
            totalClaimed: p.totalClaimed,
            ownerDeclaredValue: p.ownerDeclaredValue,
            basis: p.basis,
            claimCid: env.cid,
            claimCreatedAt: env.createdAt,
            respondBy: p.respondBy,
            state: 'claimed',
            syncState: { [env.author]: { state: 'peer_accepted', at: nowIso } },
            revision: 1,
            createdAt: env.createdAt,
            updatedAt: nowIso,
          };
          const saved = ctx.tx.repo(rentalDamageClaimRepo).put(p.claimId, record, { expectedRevision: 0 });
          if (!saved.ok) return saved;
          receivedFrom(ctx, env, me(ctx.actor)).emit(rentalDamageClaimedEvent, {
            aggregate: { type: 'rental_damage_claim', id: p.claimId },
            revision: saved.value.revision,
            payload: {
              claimId: p.claimId,
              reservationId: res.id,
              ownerId: res.ownerId,
              renterId: res.renterId,
              kind: p.kind,
              totalClaimed: p.totalClaimed,
              claimCid: env.cid,
              respondBy: p.respondBy,
            },
          });
          return ok({ accepted: true, appliedIds: [p.claimId] });
        }

        // 2) damage_response (renter)
        if (env.type === DAMAGE_RESPONSE_SCHEMA) {
          const parsed = damageResponsePayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          const row = ctx.tx.repo(rentalDamageClaimRepo).get(p.claimId);
          if (!row) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          if (env.author !== row.data.renterId || p.claimCid !== row.data.claimCid) {
            return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          }
          // V08: createdAt <= respondBy and within 72h receipt bound
          if (parseIso(env.createdAt) > parseIso(row.data.respondBy) || !isWithinReceiptBound(env.createdAt, nowMs)) {
            return err(appError('EXPIRED'));
          }

          const rec = storeStmt(ctx.tx, row.id, env, nowIso);
          if (!rec.ok) return rec;

          // Contradictory second response -> freeze!
          if (row.data.response && row.data.response.responseCid !== env.cid) {
            const saved = ctx.tx.repo(rentalDamageClaimRepo).put(
              row.id,
              {
                ...row.data,
                state: 'frozen',
                frozenFrom: row.data.state === 'countered' ? 'countered' : 'claimed',
                frozenAt: nowIso,
                frozenForkParty: 'renter',
                revision: row.revision + 1,
                updatedAt: nowIso,
              },
              { expectedRevision: row.revision },
            );
            if (!saved.ok) return saved;
            return ok({ accepted: true, appliedIds: [row.id] });
          }

          const response = {
            kind: p.kind,
            ...(p.counterAmount ? { counterAmount: p.counterAmount } : {}),
            ...(p.note !== undefined ? { note: p.note } : {}),
            responseCid: env.cid,
            createdAtClaim: env.createdAt,
          };

          if (p.kind === 'accepted') {
            const fundedDeposit = findFundedDeposit(ctx.tx, row.data.reservationId);
            let excessDealId: string | undefined;
            if (!fundedDeposit) {
              const opened = await maybeOpenExcessDeal(
                ctx,
                row.data,
                row.data.totalClaimed,
                { amount: '0', currency: row.data.totalClaimed.currency },
                env.cid,
              );
              if (!opened.ok) return opened;
              excessDealId = opened.value;
            }
            const next: DamageClaim = {
              ...row.data,
              response,
              agreedAmount: row.data.totalClaimed,
              ...(excessDealId ? { excessDealId } : {}),
              settlement: fundedDeposit
                ? { via: 'deposit_forfeit', contextRef: { type: 'rental_deposit', id: fundedDeposit.id } }
                : { via: 'payment_claim', contextRef: { type: 'rental_damage', id: row.id }, proof: 'none' },
              outcome: 'accepted',
              state: 'accepted',
              revision: row.revision + 1,
              updatedAt: nowIso,
            };
            const saved = ctx.tx.repo(rentalDamageClaimRepo).put(row.id, next, { expectedRevision: row.revision });
            if (!saved.ok) return saved;
            receivedFrom(ctx, env, me(ctx.actor)).emit(rentalDamageResolvedEvent, {
              aggregate: { type: 'rental_damage_claim', id: row.id },
              revision: saved.value.revision,
              payload: {
                claimId: row.id,
                reservationId: next.reservationId,
                ownerId: next.ownerId,
                renterId: next.renterId,
                kind: next.kind,
                outcome: 'accepted',
                agreedAmount: next.totalClaimed,
              },
            });
            return ok({ accepted: true, appliedIds: [row.id] });
          }

          if (p.kind === 'counter') {
            if (!p.counterAmount) return err(appError('VALIDATION_FAILED'));
            const cmpCounter = cmpMoneyWires(p.counterAmount, row.data.totalClaimed);
            if (!cmpCounter.ok || cmpCounter.value >= 0) return err(rentalsDamageErrors.make('RENTALS_DAMAGE_COUNTER_LIMIT'));
            const saved = ctx.tx.repo(rentalDamageClaimRepo).put(
              row.id,
              {
                ...row.data,
                response,
                counterAnswerBy: p.counterAnswerBy ?? new Date(parseIso(env.createdAt) + RESPONSE_WINDOW_MS).toISOString(),
                state: 'countered',
                revision: row.revision + 1,
                updatedAt: nowIso,
              },
              { expectedRevision: row.revision },
            );
            if (!saved.ok) return saved;
            return ok({ accepted: true, appliedIds: [row.id] });
          }

          // contest -> owner vault moves to escalated_pending waiting for commerce.dispute.opened
          const saved = ctx.tx.repo(rentalDamageClaimRepo).put(
            row.id,
            {
              ...row.data,
              response,
              escalatedFrom: 'claimed',
              disputeOpenerRole: 'renter',
              escalationEnteredAt: nowIso,
              state: 'escalated_pending',
              revision: row.revision + 1,
              updatedAt: nowIso,
            },
            { expectedRevision: row.revision },
          );
          if (!saved.ok) return saved;
          return ok({ accepted: true, appliedIds: [row.id] });
        }

        // 3) damage_counter_acceptance (owner)
        if (env.type === DAMAGE_COUNTER_ACCEPTANCE_SCHEMA) {
          const parsed = damageCounterAcceptancePayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          const row = ctx.tx.repo(rentalDamageClaimRepo).get(p.claimId);
          if (!row) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          if (env.author !== row.data.ownerId) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));

          const rec = storeStmt(ctx.tx, row.id, env, nowIso);
          if (!rec.ok) return rec;

          // Acceptance naming unknown responseCid -> freeze!
          if (!row.data.response || row.data.response.responseCid !== p.responseCid || !row.data.response.counterAmount) {
            const saved = ctx.tx.repo(rentalDamageClaimRepo).put(
              row.id,
              {
                ...row.data,
                state: 'frozen',
                frozenFrom: 'countered',
                frozenAt: nowIso,
                frozenForkParty: 'owner',
                revision: row.revision + 1,
                updatedAt: nowIso,
              },
              { expectedRevision: row.revision },
            );
            if (!saved.ok) return saved;
            return ok({ accepted: true, appliedIds: [row.id] });
          }

          if (row.data.counterAnswerBy && (parseIso(env.createdAt) > parseIso(row.data.counterAnswerBy) || !isWithinReceiptBound(env.createdAt, nowMs))) {
            return err(appError('EXPIRED'));
          }

          const agreedAmount = row.data.response.counterAmount;
          const fundedDeposit = findFundedDeposit(ctx.tx, row.data.reservationId);
          const next: DamageClaim = {
            ...row.data,
            counterAcceptanceCid: env.cid,
            agreedAmount,
            settlement: fundedDeposit
              ? { via: 'deposit_forfeit', contextRef: { type: 'rental_deposit', id: fundedDeposit.id } }
              : { via: 'payment_claim', contextRef: { type: 'rental_damage', id: row.id }, proof: 'none' },
            outcome: 'counter_accepted',
            state: 'accepted',
            revision: row.revision + 1,
            updatedAt: nowIso,
          };
          const saved = ctx.tx.repo(rentalDamageClaimRepo).put(row.id, next, { expectedRevision: row.revision });
          if (!saved.ok) return saved;
          receivedFrom(ctx, env, me(ctx.actor)).emit(rentalDamageResolvedEvent, {
            aggregate: { type: 'rental_damage_claim', id: row.id },
            revision: saved.value.revision,
            payload: {
              claimId: row.id,
              reservationId: next.reservationId,
              ownerId: next.ownerId,
              renterId: next.renterId,
              kind: next.kind,
              outcome: 'counter_accepted',
              agreedAmount,
            },
          });
          return ok({ accepted: true, appliedIds: [row.id] });
        }

        // 4) damage_withdrawal (owner)
        if (env.type === DAMAGE_WITHDRAWAL_SCHEMA) {
          const parsed = damageWithdrawalPayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          const row = ctx.tx.repo(rentalDamageClaimRepo).get(p.claimId);
          if (!row) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          if (env.author !== row.data.ownerId) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          if (TERMINAL_DAMAGE_STATES.has(row.data.state) || row.data.state === 'escalated') {
            return err(appError('CONFLICT_STATE'));
          }
          const rec = storeStmt(ctx.tx, row.id, env, nowIso);
          if (!rec.ok) return rec;
          const saved = ctx.tx.repo(rentalDamageClaimRepo).put(
            row.id,
            {
              ...row.data,
              withdrawalCid: env.cid,
              outcome: 'withdrawn',
              state: 'withdrawn',
              revision: row.revision + 1,
              updatedAt: nowIso,
            },
            { expectedRevision: row.revision },
          );
          if (!saved.ok) return saved;
          receivedFrom(ctx, env, me(ctx.actor)).emit(rentalDamageResolvedEvent, {
            aggregate: { type: 'rental_damage_claim', id: row.id },
            revision: saved.value.revision,
            payload: {
              claimId: row.id,
              reservationId: row.data.reservationId,
              ownerId: row.data.ownerId,
              renterId: row.data.renterId,
              kind: row.data.kind,
              outcome: 'withdrawn',
            },
          });
          return ok({ accepted: true, appliedIds: [row.id] });
        }

        // 5) damage_escalation (designated opener)
        if (env.type === DAMAGE_ESCALATION_SCHEMA) {
          const parsed = damageEscalationPayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          const row = ctx.tx.repo(rentalDamageClaimRepo).get(p.claimId);
          if (!row) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const expectedAuthor = p.openerRole === 'owner' ? row.data.ownerId : row.data.renterId;
          if (env.author !== expectedAuthor) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));

          const rec = storeStmt(ctx.tx, row.id, env, nowIso);
          if (!rec.ok) return rec;
          const fromState =
            row.data.state === 'countered' || row.data.state === 'escalation_due' ? row.data.state : 'claimed';
          const saved = ctx.tx.repo(rentalDamageClaimRepo).put(
            row.id,
            {
              ...row.data,
              disputeOpenerRole: p.openerRole,
              escalatedFrom: fromState,
              ...(p.disputeCaseId ? { disputeCaseId: p.disputeCaseId } : {}),
              escalationNoticeCid: env.cid,
              escalationEnteredAt: nowIso,
              state: 'escalated_pending',
              revision: row.revision + 1,
              updatedAt: nowIso,
            },
            { expectedRevision: row.revision },
          );
          if (!saved.ok) return saved;
          return ok({ accepted: true, appliedIds: [row.id] });
        }

        // 6) damage_renegotiation
        if (env.type === DAMAGE_RENEGOTIATION_SCHEMA) {
          const parsed = damageRenegotiationPayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          const row = ctx.tx.repo(rentalDamageClaimRepo).get(p.claimId);
          if (!row) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          if (env.author !== row.data.ownerId && env.author !== row.data.renterId) {
            return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          }
          if (row.data.state !== 'frozen') return err(appError('CONFLICT_STATE'));

          const rec = storeStmt(ctx.tx, row.id, env, nowIso);
          if (!rec.ok) return rec;
          const pending = row.data.pendingRenegotiation;
          if (p.renegotiationCid && pending && pending.renegotiationCid === p.renegotiationCid && !pending.signers.includes(env.author)) {
            const restored = row.data.frozenFrom ?? 'claimed';
            const next: DamageClaim = {
              ...row.data,
              state: restored,
              revision: row.revision + 1,
              updatedAt: nowIso,
            };
            delete (next as { frozenFrom?: unknown }).frozenFrom;
            delete (next as { frozenAt?: unknown }).frozenAt;
            delete (next as { frozenForkParty?: unknown }).frozenForkParty;
            delete (next as { pendingRenegotiation?: unknown }).pendingRenegotiation;
            const saved = ctx.tx.repo(rentalDamageClaimRepo).put(row.id, next, { expectedRevision: row.revision });
            if (!saved.ok) return saved;
            return ok({ accepted: true, appliedIds: [row.id] });
          }
          const saved = ctx.tx.repo(rentalDamageClaimRepo).put(
            row.id,
            {
              ...row.data,
              pendingRenegotiation: {
                renegotiationCid: env.cid,
                standingCids: [...p.standingCids],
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

        return err(appError('UNSUPPORTED_SCHEMA_VERSION'));
      },
    ),
  });

  // ---------------- 8. rentals.damage.compare_reports ----------------
  const damageCompareReports = defineQuery({
    name: 'rentals.damage.compare_reports',
    module: DAMAGE_MODULE,
    capability: 'rentals.damage.read_own',
    input: compareReportsInput,
    handler(ctx, input) {
      const principal = me(ctx.actor);
      const resRow = ctx.tx.repo(rentalReservationRepo).get(input.reservationId);
      const handoff = findHandoff(ctx.tx, input.reservationId);
      const ret = findReturn(ctx.tx, input.reservationId);
      if (!handoff || !ret) return err(appError('NOT_FOUND'));
      if (handoff.ownerId !== principal && handoff.renterId !== principal) {
        return err(appError('NOT_FOUND'));
      }
      if (resRow && resRow.data.ownerId !== principal && resRow.data.renterId !== principal) {
        return err(appError('NOT_FOUND'));
      }

      const comparison = compareHandoffAndReturnChecklists(handoff.checklist, ret.checklist);
      const provenance = computeProvenance(ret);
      const waived = Boolean(ret.waiverCid);
      const nowMs = ctx.clock.now();
      const windowEndsAt = ret.attestedAtClaim
        ? new Date(parseIso(ret.attestedAtClaim) + DAMAGE_CLAIM_WINDOW_MS).toISOString()
        : new Date(parseIso(ret.dueAt) + NOT_RETURNED_MAX_AFTER_DUE_MS).toISOString();
      const windowOpen = ret.state !== 'closed' && nowMs <= parseIso(windowEndsAt);
      const eligible = !waived && windowOpen && comparison.worsenedItemIds.length > 0 && Boolean(ret.attestedAtClaim);

      return ok({
        rows: comparison.rows,
        worsenedItemIds: comparison.worsenedItemIds,
        provenance,
        ...(ret.conflictingReportCid ? { conflictingReportCid: ret.conflictingReportCid } : {}),
        eligible,
        windowEndsAt,
        waived,
      });
    },
  });

  // ---------------- 9. rentals.damage.get ----------------
  const damageGet = defineQuery({
    name: 'rentals.damage.get',
    module: DAMAGE_MODULE,
    capability: 'rentals.damage.read_own',
    input: getDamageInput,
    handler(ctx, input) {
      const principal = me(ctx.actor);
      const row = ctx.tx.repo(rentalDamageClaimRepo).get(input.claimId);
      if (!row || (row.data.ownerId !== principal && row.data.renterId !== principal)) {
        return err(appError('NOT_FOUND'));
      }
      const claim = evaluateDamageClocks(row.data, ctx.clock.now(), ctx.clock.iso());
      return ok({
        claim,
        ...(claim.settlement?.proof ? { paymentProof: claim.settlement.proof } : {}),
        ...(claim.draftCase ? { draftCase: claim.draftCase } : {}),
      });
    },
  });

  // ---------------- Subscribers (12 consumed events) ----------------

  const onHandoffAttested = defineSubscriber({
    name: 'rentals.damage.on_handoff_attested',
    module: DAMAGE_MODULE,
    events: [rentalHandoffAttestedEvent],
    handler(_ctx, _env) {
      return ok(undefined);
    },
  });

  const onReturnAttested = defineSubscriber({
    name: 'rentals.damage.on_return_attested',
    module: DAMAGE_MODULE,
    events: [rentalReturnAttestedEvent],
    handler(_ctx, _env) {
      return ok(undefined);
    },
  });

  const onRentalOverdue = defineSubscriber({
    name: 'rentals.damage.on_rental_overdue',
    module: DAMAGE_MODULE,
    events: [rentalOverdueEvent],
    handler(_ctx, _env) {
      return ok(undefined);
    },
  });

  const onRentalClosed = defineSubscriber({
    name: 'rentals.damage.on_rental_closed',
    module: DAMAGE_MODULE,
    events: [rentalClosedEvent],
    handler(_ctx, _env) {
      return ok(undefined);
    },
  });

  const onDepositReleased = defineSubscriber({
    name: 'rentals.damage.on_deposit_released',
    module: DAMAGE_MODULE,
    events: [rentalDepositReleasedEvent],
    async handler(ctx, env) {
      const claims = findClaimsForReservation(ctx.tx, env.payload.reservationId);
      for (const row of claims) {
        const c = row.data;
        if ((c.state !== 'accepted' && c.state !== 'resolved') || !c.agreedAmount || c.excessDealId) continue;
        const retained: MoneyWire =
          env.payload.damageClaimId === c.id
            ? env.payload.retainedAmount
            : { amount: '0', currency: c.agreedAmount.currency };
        const contextCid = c.counterAcceptanceCid ?? c.disputeOutcomeCid ?? c.response?.responseCid ?? c.claimCid;
        const opened = await maybeOpenExcessDeal(
          ctx as unknown as CommandContext,
          c,
          c.agreedAmount,
          retained,
          contextCid,
        );
        if (!opened.ok) return opened;
        const saved = ctx.tx.repo(rentalDamageClaimRepo).put(
          row.id,
          {
            ...c,
            retainedFromDeposit: retained,
            ...(opened.value ? { excessDealId: opened.value } : {}),
            settlement: opened.value
              ? { via: 'payment_claim', contextRef: { type: 'rental_damage', id: row.id }, proof: 'none' }
              : { via: 'deposit_forfeit', contextRef: { type: 'rental_deposit', id: env.payload.depositId }, proof: 'acknowledged' },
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

  const onDisputeOpened = defineSubscriber({
    name: 'rentals.damage.on_dispute_opened',
    module: DAMAGE_MODULE,
    events: [disputeOpenedEvent],
    handler(ctx, env) {
      if (env.payload.contextRef.type !== 'rental_damage') return ok(undefined);
      const row = ctx.tx.repo(rentalDamageClaimRepo).get(env.payload.contextRef.id);
      if (!row || row.data.state !== 'escalated_pending') return ok(undefined);
      const saved = ctx.tx.repo(rentalDamageClaimRepo).put(
        row.id,
        {
          ...row.data,
          disputeCaseId: env.payload.caseId,
          state: 'escalated',
          revision: row.revision + 1,
          updatedAt: ctx.clock.iso(),
        },
        { expectedRevision: row.revision },
      );
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onDisputeResolved = defineSubscriber({
    name: 'rentals.damage.on_dispute_resolved',
    module: DAMAGE_MODULE,
    events: [disputeResolvedEvent],
    async handler(ctx, env) {
      if (env.payload.contextRef.type !== 'rental_damage') return ok(undefined);
      const row = ctx.tx.repo(rentalDamageClaimRepo).get(env.payload.contextRef.id);
      if (!row || row.data.state !== 'escalated') return ok(undefined);
      const nowIso = ctx.clock.iso();
      const { resolution, advisoryRefund, acceptedBy, outcomeCid, caseId } = env.payload;
      const bothAccepted =
        acceptedBy.includes(row.data.ownerId) && acceptedBy.includes(row.data.renterId);

      if ((resolution === 'refund_claimed' || resolution === 'return_agreed') && bothAccepted) {
        let agreedAmount: MoneyWire = { amount: '0', currency: row.data.totalClaimed.currency };
        if (advisoryRefund && advisoryRefund.currency === row.data.totalClaimed.currency) {
          const advMinor = moneyWireToBigInt(advisoryRefund);
          const totalMinor = moneyWireToBigInt(row.data.totalClaimed);
          if (advMinor.ok && totalMinor.ok) {
            const clamped = advMinor.value > totalMinor.value ? totalMinor.value : advMinor.value;
            const wired = moneyWireFromBigInt(clamped < 0n ? 0n : clamped, row.data.totalClaimed.currency);
            if (wired.ok) agreedAmount = wired.value;
          }
        }
        const fundedDeposit = findFundedDeposit(ctx.tx, row.data.reservationId);
        let excessDealId: string | undefined;
        if (!fundedDeposit) {
          const opened = await maybeOpenExcessDeal(
            ctx as unknown as CommandContext,
            row.data,
            agreedAmount,
            { amount: '0', currency: agreedAmount.currency },
            outcomeCid ?? row.data.claimCid,
          );
          if (!opened.ok) return opened;
          excessDealId = opened.value;
        }
        const next: DamageClaim = {
          ...row.data,
          disputeResolution: resolution,
          ...(outcomeCid ? { disputeOutcomeCid: outcomeCid } : {}),
          agreedAmount,
          ...(excessDealId ? { excessDealId } : {}),
          outcome: resolution,
          state: 'resolved',
          revision: row.revision + 1,
          updatedAt: nowIso,
        };
        const saved = ctx.tx.repo(rentalDamageClaimRepo).put(row.id, next, { expectedRevision: row.revision });
        if (!saved.ok) return saved;
        ctx.emit(rentalDamageResolvedEvent, {
          aggregate: { type: 'rental_damage_claim', id: row.id },
          revision: saved.value.revision,
          payload: {
            claimId: row.id,
            reservationId: next.reservationId,
            ownerId: next.ownerId,
            renterId: next.renterId,
            kind: next.kind,
            outcome: resolution,
            disputeResolution: resolution,
            agreedAmount,
            disputeCaseId: caseId,
          },
        });
        return ok(undefined);
      }

      // no_fault_close, enforcement_referral, lapsed -> resolved_unsettled with NO agreedAmount!
      const next: DamageClaim = {
        ...row.data,
        disputeResolution: resolution,
        outcome: 'dispute_unresolved',
        state: 'resolved_unsettled',
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      delete (next as { agreedAmount?: unknown }).agreedAmount;
      const saved = ctx.tx.repo(rentalDamageClaimRepo).put(row.id, next, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      ctx.emit(rentalDamageResolvedEvent, {
        aggregate: { type: 'rental_damage_claim', id: row.id },
        revision: saved.value.revision,
        payload: {
          claimId: row.id,
          reservationId: next.reservationId,
          ownerId: next.ownerId,
          renterId: next.renterId,
          kind: next.kind,
          outcome: 'dispute_unresolved',
          disputeResolution: resolution,
          disputeCaseId: caseId,
        },
      });
      return ok(undefined);
    },
  });

  const onDisputeWithdrawn = defineSubscriber({
    name: 'rentals.damage.on_dispute_withdrawn',
    module: DAMAGE_MODULE,
    events: [disputeWithdrawnEvent],
    handler(ctx, env) {
      if (env.payload.contextRef.type !== 'rental_damage') return ok(undefined);
      const row = ctx.tx.repo(rentalDamageClaimRepo).get(env.payload.contextRef.id);
      if (!row || row.data.state !== 'escalated') return ok(undefined);
      const restore = row.data.escalatedFrom ?? 'claimed';
      const saved = ctx.tx.repo(rentalDamageClaimRepo).put(
        row.id,
        { ...row.data, state: restore, revision: row.revision + 1, updatedAt: ctx.clock.iso() },
        { expectedRevision: row.revision },
      );
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onPaymentAcknowledged = defineSubscriber({
    name: 'rentals.damage.on_payment_acknowledged',
    module: DAMAGE_MODULE,
    events: [paymentAcknowledgedView],
    handler(ctx, env) {
      if (env.payload.contextRef.type !== 'rental_damage') return ok(undefined);
      const row = ctx.tx.repo(rentalDamageClaimRepo).get(env.payload.contextRef.id);
      if (!row) return ok(undefined);
      const saved = ctx.tx.repo(rentalDamageClaimRepo).put(
        row.id,
        {
          ...row.data,
          settlement: {
            via: row.data.settlement?.via ?? 'payment_claim',
            contextRef: env.payload.contextRef,
            proof: 'acknowledged',
          },
          revision: row.revision + 1,
          updatedAt: ctx.clock.iso(),
        },
        { expectedRevision: row.revision },
      );
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onPaymentFinalized = defineSubscriber({
    name: 'rentals.damage.on_payment_finalized',
    module: DAMAGE_MODULE,
    events: [paymentFinalizedView],
    handler(ctx, env) {
      if (env.payload.contextRef.type !== 'rental_damage') return ok(undefined);
      const row = ctx.tx.repo(rentalDamageClaimRepo).get(env.payload.contextRef.id);
      if (!row) return ok(undefined);
      const saved = ctx.tx.repo(rentalDamageClaimRepo).put(
        row.id,
        {
          ...row.data,
          settlement: {
            via: row.data.settlement?.via ?? 'payment_claim',
            contextRef: env.payload.contextRef,
            proof: 'final',
          },
          revision: row.revision + 1,
          updatedAt: ctx.clock.iso(),
        },
        { expectedRevision: row.revision },
      );
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onBlockAdded = defineSubscriber({
    name: 'rentals.damage.on_block_added',
    module: DAMAGE_MODULE,
    events: [blockAddedView],
    handler(ctx, env) {
      const { blockerDid, blockedDid } = env.payload;
      const all = ctx.tx.repo(rentalDamageClaimRepo).query({ limit: 500 });
      if (!all.ok) return all;
      for (const row of all.value.items) {
        const match =
          (row.data.ownerId === blockerDid && row.data.renterId === blockedDid) ||
          (row.data.ownerId === blockedDid && row.data.renterId === blockerDid);
        if (!match) continue;
        const saved = ctx.tx.repo(rentalDamageClaimRepo).put(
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
    name: 'rentals.damage.on_privacy_deletion',
    module: DAMAGE_MODULE,
    events: [privacyDeletionCompletedView],
    handler(ctx, env) {
      const { deletedDid, pseudonymDid } = env.payload;
      const all = ctx.tx.repo(rentalDamageClaimRepo).query({ limit: 500 });
      if (!all.ok) return all;
      for (const row of all.value.items) {
        if (row.data.ownerId !== deletedDid && row.data.renterId !== deletedDid) continue;
        const saved = ctx.tx.repo(rentalDamageClaimRepo).put(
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
    damageClaim,
    damageRespond,
    damageAcceptCounter,
    damageWithdraw,
    damageEscalate,
    damageRenegotiate,
    damageReceive,
  ] as const;

  const queries = [damageCompareReports, damageGet] as const;

  const subscribers = [
    onHandoffAttested,
    onReturnAttested,
    onRentalOverdue,
    onRentalClosed,
    onDepositReleased,
    onDisputeOpened,
    onDisputeResolved,
    onDisputeWithdrawn,
    onPaymentAcknowledged,
    onPaymentFinalized,
    onBlockAdded,
    onPrivacyDeletion,
  ] as const;

  const all: readonly AnyDefinition[] = [...commands, ...queries, ...subscribers];
  return {
    commands,
    queries,
    subscribers,
    all,
    contextTermsPort: createDamageContextTermsPort(),
  };
}
