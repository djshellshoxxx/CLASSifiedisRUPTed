// F05.S01.M02 Noncustodial rental deposits (ADR-0012) — zero platform custody,
// bilateral signed terms/release/forfeit attestations, F09 Deal & Dispute integration.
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
  RECEIPT_BOUND_MS,
  actorDidSchema,
  boundedPlainNote,
  buildAndPublishStatement,
  cidSchema,
  cmpMoneyWires,
  computeObjectCid,
  isWithinReceiptBound,
  makeDealParties,
  makeDealRecipients,
  makeRentalEventParties,
  makeSingleObligation,
  moneyWireFromBigInt,
  moneyWireToBigInt,
  moneyWiresEqual,
  nonNegativeMoneySchema,
  positiveMoneySchema,
  rentalReservationCancelledEvent,
  rentalReservationRepo,
  rentalStatementRepo,
  rentalsBaseErrors,
  resolveLocalPrincipal,
  subMoneyWires,
  verifyInboundEnvelope,
  type MoneyWire,
  type RentalsCommonPorts,
  type StoredStatementEnvelope,
} from '../availability/index.ts';
import {
  DEPOSITS_MODULE,
  DEPOSIT_AGREE_CONSENT_KEY,
  DEPOSIT_AGREE_STATEMENT_SCHEMA,
  DEPOSIT_DISPUTE_NOTICE_SCHEMA,
  DEPOSIT_INBOUND_STATEMENT_TYPES,
  DEPOSIT_RELEASE_ATTESTATION_SCHEMA,
  DEPOSIT_RENEGOTIATION_SCHEMA,
  DEPOSIT_TERMS_SCHEMA,
  DEPOSIT_WITHDRAWAL_SCHEMA,
  FORFEIT_CLAIM_SCHEMA,
  FORFEIT_RESPONSE_SCHEMA,
  NONCUSTODIAL_DEPOSIT_NOTICE,
  TERMINAL_DEPOSIT_STATES,
  depositMethodSchema,
  forfeitReasonSchema,
  forfeitResponseKindSchema,
  rentalDepositAgreedEvent,
  rentalDepositForfeitClaimedEvent,
  rentalDepositFundedEvent,
  rentalDepositQuarantineRepo,
  rentalDepositReleasedEvent,
  rentalDepositRepo,
  rentalsDepositErrors,
  type DepositProof,
  type DepositTerms,
  type WaiverStatusPort,
} from './schema.ts';

export * from './schema.ts';

const PROPOSAL_EXPIRY_MS = 72 * HOUR_MS;
const MAX_DUE_BY_OFFSET_MS = 75 * DAY_MS;
const SOFT_DECISION_CLOCK_MS = 7 * DAY_MS;
const FORFEIT_RESPONSE_WINDOW_MS = 14 * DAY_MS + 72 * HOUR_MS;
const FORFEIT_BASE_WINDOW_MS = 30 * DAY_MS;
const NOT_RETURNED_OVERDUE_WAIT_MS = 14 * DAY_MS;
const DAMAGE_RESOLVED_EXTENSION_MS = 14 * DAY_MS;
const ESCALATION_LAPSE_MS = 30 * DAY_MS;
const FROZEN_UNFUNDED_EXPIRY_MS = 72 * HOUR_MS;
const FROZEN_FUNDED_EXPIRY_MS = 14 * DAY_MS;

const DEPOSIT_QUARANTINE_CODES: readonly AppError['code'][] = [
  'RENTALS_STATEMENT_INVALID',
  'UNSUPPORTED_SCHEMA_VERSION',
  'RENTALS_DEPOSIT_TERMS_STALE',
  'RENTALS_DEPOSIT_DUPLICATE',
  'RENTALS_FORFEIT_EXCEEDS_DEPOSIT',
  'RENTALS_DEPOSIT_WINDOW',
  'CONFLICT_STATE',
  'EXPIRED',
  'VALIDATION_FAILED',
];

// ---------------- Consumed event views ----------------

const paymentClaimedView = defineEvent(
  'commerce.payment.claimed',
  1,
  'P2',
  z.object({
    claimId: uuidv7String().optional(),
    contextRef: z.object({ type: z.string(), id: z.string() }),
    amount: positiveMoneySchema.optional(),
  }),
);

const paymentAcknowledgedView = defineEvent(
  'commerce.payment.acknowledged',
  1,
  'P2',
  z.object({
    claimId: uuidv7String().optional(),
    contextRef: z.object({ type: z.string(), id: z.string() }),
    verificationSource: z.enum(['self', 'counterparty', 'chain', 'provider']).optional(),
    amount: positiveMoneySchema.optional(),
  }),
);

const paymentFinalizedView = defineEvent(
  'commerce.payment.finalized',
  1,
  'P2',
  z.object({
    claimId: uuidv7String().optional(),
    contextRef: z.object({ type: z.string(), id: z.string() }),
  }),
);

const paymentExpiredView = defineEvent(
  'commerce.payment.expired',
  1,
  'P2',
  z.object({
    claimId: uuidv7String().optional(),
    contextRef: z.object({ type: z.string(), id: z.string() }),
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

const returnAttestedView = defineEvent(
  'rentals.return.attested',
  1,
  'P2',
  z.object({
    returnId: uuidv7String(),
    reservationId: uuidv7String(),
    attestedAtClaim: timestamp(),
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
    agreedAmount: nonNegativeMoneySchema.optional(),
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

const depositTermsPayloadSchema = z.strictObject({
  depositId: uuidv7String(),
  reservationId: uuidv7String(),
  ownerId: actorDidSchema,
  renterId: actorDidSchema,
  amount: positiveMoneySchema,
  declaredValue: positiveMoneySchema,
  method: depositMethodSchema,
  dueBy: timestamp(),
  noncustodialDisclaimer: z.string().min(1).max(500),
});

const depositAgreePayloadSchema = z.strictObject({
  subjectType: z.literal('rentals_deposit'),
  subjectRef: uuidv7String(),
  subjectRevision: z.int().min(1),
  subjectRevisionHash: cidSchema,
  statementKey: z.literal(DEPOSIT_AGREE_CONSENT_KEY),
  termsCid: cidSchema,
});

const depositWithdrawalPayloadSchema = z.strictObject({
  depositId: uuidv7String(),
  termsCid: cidSchema,
  kind: z.enum(['withdrawal', 'decline']),
});

const depositReleasePayloadSchema = z.strictObject({
  depositId: uuidv7String(),
  releaseAmount: nonNegativeMoneySchema,
  noncustodialDisclaimer: z.string().min(1).max(500),
});

const forfeitClaimPayloadSchema = z.strictObject({
  depositId: uuidv7String(),
  amount: positiveMoneySchema,
  reason: forfeitReasonSchema,
  damageClaimId: uuidv7String().optional(),
  evidenceRefs: z.array(z.string().min(1).max(128)).min(1).max(10),
  respondBy: timestamp(),
});

const forfeitResponsePayloadSchema = z.strictObject({
  depositId: uuidv7String(),
  claimCid: cidSchema,
  response: forfeitResponseKindSchema,
  acceptedAmount: nonNegativeMoneySchema.optional(),
});

const depositDisputeNoticePayloadSchema = z.strictObject({
  depositId: uuidv7String(),
  openerRole: z.enum(['owner', 'renter']),
  statement: boundedPlainNote(1000),
  disputeCaseId: z.string().min(1).max(128).optional(),
});

const depositRenegotiationPayloadSchema = z.strictObject({
  depositId: uuidv7String(),
  standingCids: z.array(cidSchema).min(1).max(10),
  releaseAmount: nonNegativeMoneySchema.optional(),
  renegotiationCid: cidSchema.optional(),
});

// ---------------- Helpers ----------------

function zeroMoney(currency: string): MoneyWire {
  return { amount: '0', currency };
}

function nextSeq(tx: ReadScope, depositId: string, author: string): number {
  const res = tx.repo(rentalStatementRepo).query({ where: { subjectId: depositId }, limit: 500 });
  if (!res.ok) return 1;
  let maxSeq = 0;
  for (const row of res.value.items) {
    if (row.data.author === author && row.data.seq > maxSeq) maxSeq = row.data.seq;
  }
  return maxSeq + 1;
}

function lastCid(tx: ReadScope, depositId: string, author: string): string | null {
  const res = tx.repo(rentalStatementRepo).query({ where: { subjectId: depositId }, limit: 500 });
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

function storeStmt(tx: WriteScope, depositId: string, env: StoredStatementEnvelope, nowIso: string): Result<void, AppError> {
  if (tx.repo(rentalStatementRepo).get(env.cid)) return ok(undefined);
  const res = tx.repo(rentalStatementRepo).put(
    env.cid,
    {
      cid: env.cid,
      subjectId: depositId,
      type: env.type,
      author: env.author,
      seq: env.seq,
      prev: env.prev,
      receivedAt: nowIso,
      envelope: env,
    },
    { expectedRevision: 0 },
  );
  return res.ok ? ok(undefined) : res;
}

function findDepositsForReservation(tx: ReadScope, reservationId: string): readonly StoredRecord<DepositTerms>[] {
  const res = tx.repo(rentalDepositRepo).query({ where: { reservationId }, limit: 50 });
  return res.ok ? res.value.items : [];
}

function findLiveDepositForReservation(tx: ReadScope, reservationId: string): StoredRecord<DepositTerms> | undefined {
  return findDepositsForReservation(tx, reservationId).find((r) => !TERMINAL_DEPOSIT_STATES.has(r.data.state));
}

function computeDecisionOverdue(d: DepositTerms, nowMs: number): boolean {
  if (d.decisionOverdue) return true;
  if (d.state === 'funded' && d.decisionDueAt && nowMs >= parseIso(d.decisionDueAt)) {
    return true;
  }
  return false;
}

/** Check V06 forfeit window and V10 waiver rules. */
function checkForfeitEligibility(
  tx: ReadScope,
  d: DepositTerms,
  reason: z.output<typeof forfeitReasonSchema>,
  damageClaimId: string | undefined,
  amount: MoneyWire,
  nowMs: number,
  waiverPort?: WaiverStatusPort,
): Result<void, AppError> {
  // V05: positive and <= funded amount
  const cmpAmt = cmpMoneyWires(amount, d.amount);
  if (!cmpAmt.ok) return cmpAmt;
  const minor = moneyWireToBigInt(amount);
  if (!minor.ok || minor.value <= 0n || cmpAmt.value > 0) {
    return err(rentalsDepositErrors.make('RENTALS_FORFEIT_EXCEEDS_DEPOSIT'));
  }

  // V10: damage / missing_parts forfeit refused while return holds verified return_waiver
  if ((reason === 'damage' || reason === 'missing_parts') && waiverPort?.hasVerifiedDamageWaiver(tx, d.reservationId)) {
    return err(rentalsDepositErrors.make('RENTALS_DEPOSIT_WINDOW', { params: { reason: 'damage_waived' } }));
  }

  // V06 window check
  let baseWindowEndMs: number | undefined;
  if (d.returnAttestedAtClaim) {
    const retMs = parseIso(d.returnAttestedAtClaim);
    if (nowMs < retMs) {
      return err(rentalsDepositErrors.make('RENTALS_DEPOSIT_WINDOW', { params: { reason: 'before_return' } }));
    }
    baseWindowEndMs = retMs + FORFEIT_BASE_WINDOW_MS;
  } else if (reason === 'not_returned' && d.overdueSince) {
    const overdueMs = parseIso(d.overdueSince);
    const eligibleAt = overdueMs + NOT_RETURNED_OVERDUE_WAIT_MS;
    if (nowMs < eligibleAt) {
      return err(rentalsDepositErrors.make('RENTALS_DEPOSIT_WINDOW', { params: { reason: 'overdue_under_14d' } }));
    }
    baseWindowEndMs = eligibleAt + FORFEIT_BASE_WINDOW_MS;
  } else {
    return err(rentalsDepositErrors.make('RENTALS_DEPOSIT_WINDOW', { params: { reason: 'return_not_attested' } }));
  }

  let latestWindowEndMs = baseWindowEndMs;
  for (const dc of d.damageClaims) {
    if (dc.resolvedAt) {
      latestWindowEndMs = Math.max(latestWindowEndMs, parseIso(dc.resolvedAt) + DAMAGE_RESOLVED_EXTENSION_MS);
    }
  }
  if (nowMs > latestWindowEndMs) {
    return err(rentalsDepositErrors.make('RENTALS_DEPOSIT_WINDOW', { params: { reason: 'window_expired' } }));
  }

  // V09 damageClaimId binding
  const notReturnedClaim = d.damageClaims.find((c) => c.kind === 'not_returned');
  const needsDamageClaim =
    reason === 'damage' ||
    reason === 'missing_parts' ||
    (reason === 'not_returned' && notReturnedClaim !== undefined);
  if (needsDamageClaim && !damageClaimId) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'damageClaimId', code: 'damage_claim_required' }] }));
  }
  if (damageClaimId) {
    if (d.usedDamageClaimIds.includes(damageClaimId)) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'damageClaimId', code: 'damage_claim_already_used' }] }));
    }
    const matched = d.damageClaims.find((c) => c.claimId === damageClaimId);
    if (!matched) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'damageClaimId', code: 'damage_claim_unknown' }] }));
    }
    if (!matched.agreedAmount) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'damageClaimId', code: 'damage_claim_not_resolved' }] }));
    }
    const cmpAgreed = cmpMoneyWires(amount, matched.agreedAmount);
    if (!cmpAgreed.ok || cmpAgreed.value > 0) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'amount', code: 'exceeds_damage_agreed_amount' }] }));
    }
  }
  return ok(undefined);
}

/** Apply time-based transitions on the fly (never settles money by silence!). */
function evaluateDepositClocks(d: DepositTerms, nowMs: number, nowIso: string): DepositTerms {
  let cur = d;
  if (cur.state === 'proposed' && nowMs >= parseIso(cur.createdAt) + PROPOSAL_EXPIRY_MS) {
    return { ...cur, state: 'expired', updatedAt: nowIso };
  }
  if (cur.state === 'forfeit_claimed' && cur.forfeit) {
    const deadlineMs = parseIso(cur.forfeit.respondBy) + RECEIPT_BOUND_MS;
    if (nowMs >= deadlineMs) {
      // Silence moves to escalation_due with a prefilled local draft case; NEVER accepts the forfeit!
      return {
        ...cur,
        state: 'escalation_due',
        escalationEnteredAt: nowIso,
        draftCase: {
          contextRef: { type: 'rental_deposit', id: cur.id },
          designatedOpener: 'owner',
          reason: cur.forfeit.reason === 'damage' || cur.forfeit.reason === 'missing_parts' ? 'damage' : 'other',
          description: `Unanswered forfeit claim (${cur.forfeit.reason}) past respondBy deadline.`,
          evidenceRefs: [...cur.forfeit.evidenceRefs],
          createdAt: nowIso,
        },
        updatedAt: nowIso,
      };
    }
  }
  if (cur.state === 'escalation_due' && cur.escalationEnteredAt && nowMs >= parseIso(cur.escalationEnteredAt) + ESCALATION_LAPSE_MS) {
    return {
      ...cur,
      state: 'funded',
      decisionOverdue: true,
      updatedAt: nowIso,
    };
  }
  if (cur.state === 'escalated_pending' && cur.escalationEnteredAt && nowMs >= parseIso(cur.escalationEnteredAt) + ESCALATION_LAPSE_MS) {
    if (cur.disputedFrom === 'release_pending') {
      return { ...cur, state: 'release_pending', updatedAt: nowIso };
    }
    return { ...cur, state: 'funded', decisionOverdue: true, updatedAt: nowIso };
  }
  if (cur.state === 'frozen' && cur.frozenAt) {
    const frozenMs = parseIso(cur.frozenAt);
    if ((cur.frozenFrom === 'proposed' || cur.frozenFrom === 'agreed') && nowMs >= frozenMs + FROZEN_UNFUNDED_EXPIRY_MS) {
      return {
        ...cur,
        state: 'expired',
        ...(cur.frozenFrom === 'agreed' ? { outcome: 'not_funded' as const } : {}),
        updatedAt: nowIso,
      };
    }
    if (
      (cur.frozenFrom === 'funded' || cur.frozenFrom === 'release_pending' || cur.frozenFrom === 'forfeit_claimed') &&
      nowMs >= frozenMs + FROZEN_FUNDED_EXPIRY_MS
    ) {
      const opener: 'owner' | 'renter' = cur.frozenForkParty === 'owner' ? 'renter' : 'owner';
      return {
        ...cur,
        state: 'escalation_due',
        escalationEnteredAt: nowIso,
        draftCase: {
          contextRef: { type: 'rental_deposit', id: cur.id },
          designatedOpener: opener,
          reason: 'other',
          description: 'Frozen deposit unresolved after 14 days.',
          evidenceRefs: cur.forfeit ? [...cur.forfeit.evidenceRefs] : [],
          createdAt: nowIso,
        },
        updatedAt: nowIso,
      };
    }
  }
  const overdue = computeDecisionOverdue(cur, nowMs);
  if (overdue !== cur.decisionOverdue) {
    cur = { ...cur, decisionOverdue: overdue };
  }
  return cur;
}

// ---------------- ContextTermsPort (F09.S01.M01) ----------------

export function createDepositsContextTermsPort(): ContextTermsPort {
  return {
    registeredTypes: () => ['rental_deposit', 'rental_deposit_release'],
    openerRole: () => 'payee',
    ownerRole: () => 'payee',
    resolveContext(contextRef: DealContextRef, _contextCid: string, tx?: ReadScope) {
      if (contextRef.type !== 'rental_deposit' && contextRef.type !== 'rental_deposit_release') {
        return err(appError('VALIDATION_FAILED'));
      }
      if (!tx) return err(appError('NOT_FOUND'));
      const row = tx.repo(rentalDepositRepo).get(contextRef.id);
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
      if (contextRef.type !== 'rental_deposit' && contextRef.type !== 'rental_deposit_release') {
        return err(appError('VALIDATION_FAILED'));
      }
      if (!tx) return err(appError('NOT_FOUND'));
      const row = tx.repo(rentalDepositRepo).get(contextRef.id);
      if (!row) return err(appError('NOT_FOUND'));
      const d = row.data;
      if (obligations.length !== 1) return err(appError('VALIDATION_FAILED'));
      const ob = obligations[0]!;
      const hasOwner = parties.some((p) => p.did === d.ownerId);
      const hasRenter = parties.some((p) => p.did === d.renterId);
      if (!hasOwner || !hasRenter || ob.purpose !== 'deposit') return err(appError('VALIDATION_FAILED'));

      if (contextRef.type === 'rental_deposit') {
        if (!d.agreementCid || contextCid !== d.agreementCid) return err(appError('VALIDATION_FAILED'));
        if (ob.payerId !== d.renterId || ob.payeeId !== d.ownerId || !moneyWiresEqual(ob.amount, d.amount)) {
          return err(appError('VALIDATION_FAILED'));
        }
        return ok(undefined);
      }
      // rental_deposit_release
      if (!d.releaseAttestationCid || contextCid !== d.releaseAttestationCid || !d.releaseAmount) {
        return err(appError('VALIDATION_FAILED'));
      }
      if (ob.payerId !== d.ownerId || ob.payeeId !== d.renterId || !moneyWiresEqual(ob.amount, d.releaseAmount)) {
        return err(appError('VALIDATION_FAILED'));
      }
      return ok(undefined);
    },
  };
}

// ---------------- Module Options & Schemas ----------------

export interface DepositsModuleOptions extends RentalsCommonPorts {
  readonly waiverStatusPort?: WaiverStatusPort;
}

const proposeInput = z.strictObject({
  reservationId: uuidv7String(),
  amount: positiveMoneySchema,
  method: depositMethodSchema,
  dueBy: timestamp().optional(),
});

const agreeInput = z.strictObject({
  depositId: uuidv7String(),
  expectedRevision: z.int().min(1),
  termsCid: cidSchema,
});

const withdrawInput = z.strictObject({
  depositId: uuidv7String(),
  expectedRevision: z.int().min(1),
});

const attestReleaseInput = z.strictObject({
  depositId: uuidv7String(),
  expectedRevision: z.int().min(1),
  releaseAmount: positiveMoneySchema,
});

const claimForfeitInput = z.strictObject({
  depositId: uuidv7String(),
  expectedRevision: z.int().min(1),
  amount: positiveMoneySchema,
  reason: forfeitReasonSchema,
  damageClaimId: uuidv7String().optional(),
  evidenceRefs: z.array(z.string().min(1).max(128)).min(1).max(10),
});

const respondForfeitInput = z.strictObject({
  depositId: uuidv7String(),
  expectedRevision: z.int().min(1),
  claimCid: cidSchema,
  response: forfeitResponseKindSchema,
  acceptedAmount: nonNegativeMoneySchema.optional(),
});

const disputeDepositInput = z.strictObject({
  depositId: uuidv7String(),
  expectedRevision: z.int().min(1),
  statement: boundedPlainNote(1000),
});

const renegotiateDepositInput = z.strictObject({
  depositId: uuidv7String(),
  expectedRevision: z.int().min(1),
  standingCids: z.array(cidSchema).min(1).max(10),
  releaseAmount: nonNegativeMoneySchema.optional(),
  renegotiationCid: cidSchema.optional(),
});

const receiveDepositInput = z.strictObject({
  envelope: z.unknown(),
  via: z.string().min(1).max(256).optional(),
});

const getDepositInput = z.strictObject({ depositId: uuidv7String() });
const getForReservationInput = z.strictObject({ reservationId: uuidv7String() });

/** Build all 11 F05.S01.M02 noncustodial deposit commands & queries plus lifecycle subscribers. */
export function depositsDefinitions(options: DepositsModuleOptions = {}) {
  const me = (actor: Actor) => resolveLocalPrincipal(options, actor);

  function saveWithClock(ctx: CommandContext, row: StoredRecord<DepositTerms>, next: DepositTerms) {
    return ctx.tx.repo(rentalDepositRepo).put(row.id, next, { expectedRevision: row.revision });
  }

  // ---------------- 1. rentals.deposit.propose ----------------
  const depositPropose = defineCommand({
    name: 'rentals.deposit.propose',
    module: DEPOSITS_MODULE,
    capability: 'rentals.deposit.propose',
    input: proposeInput,
    idempotent: true,
    deliveryEligible: true,
    handler(ctx, input) {
      const ownerId = me(ctx.actor);
      const resRow = ctx.tx.repo(rentalReservationRepo).get(input.reservationId);
      if (!resRow) return err(appError('NOT_FOUND'));
      const res = resRow.data;
      if (res.ownerId !== ownerId) return err(appError('FORBIDDEN'));
      if (res.status !== 'confirmed') return err(appError('CONFLICT_STATE'));

      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const startsMs = parseIso(res.startsAt);
      if (nowMs >= startsMs) return err(appError('CONFLICT_STATE'));

      // V02: no live terms exist for this reservation (unless superseding a proposed one -> require withdraw or reject duplicate)
      const existingLive = findLiveDepositForReservation(ctx.tx, res.id);
      if (existingLive) {
        const evalLive = evaluateDepositClocks(existingLive.data, nowMs, nowIso);
        if (!TERMINAL_DEPOSIT_STATES.has(evalLive.state)) {
          return err(rentalsDepositErrors.make('RENTALS_DEPOSIT_DUPLICATE'));
        }
      }

      // V03: amount > 0, <= declaredValue, same currency as rent, dueBy <= startsAt and <= now + 75d
      if (input.amount.currency !== res.rent.currency || input.amount.currency !== res.declaredValue.currency) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'amount.currency', code: 'currency_mismatch' }] }));
      }
      const cmpVal = cmpMoneyWires(input.amount, res.declaredValue);
      if (!cmpVal.ok || cmpVal.value > 0) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'amount', code: 'exceeds_declared_value' }] }));
      }
      const dueBy = input.dueBy ?? res.startsAt;
      const dueByMs = parseIso(dueBy);
      if (!Number.isFinite(dueByMs) || dueByMs > startsMs || dueByMs > nowMs + MAX_DUE_BY_OFFSET_MS) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'dueBy', code: 'invalid_due_by' }] }));
      }

      const depositId = ctx.ids.next();
      const payload = {
        depositId,
        reservationId: res.id,
        ownerId,
        renterId: res.renterId,
        amount: input.amount,
        declaredValue: res.declaredValue,
        method: input.method,
        dueBy,
        noncustodialDisclaimer: NONCUSTODIAL_DEPOSIT_NOTICE,
      };
      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: DEPOSIT_TERMS_SCHEMA,
        author: ownerId,
        createdAt: nowIso,
        seq: 1,
        prev: null,
        payload,
        recipients: [res.renterId],
      });
      if (!pub.ok) return pub;
      const rec = storeStmt(ctx.tx, depositId, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      const record: DepositTerms = {
        id: depositId,
        tenantId: ctx.tenantId,
        reservationId: res.id,
        ownerId,
        renterId: res.renterId,
        amount: input.amount,
        declaredValue: res.declaredValue,
        method: input.method,
        dueBy,
        noncustodialDisclaimer: NONCUSTODIAL_DEPOSIT_NOTICE,
        termsCid: pub.value.cid,
        fundingProof: 'none',
        damageClaims: [],
        usedDamageClaimIds: [],
        releaseProof: 'none',
        decisionOverdue: false,
        state: 'proposed',
        syncState: pub.value.syncState,
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const saved = ctx.tx.repo(rentalDepositRepo).put(depositId, record, { expectedRevision: 0 });
      if (!saved.ok) return saved;
      return ok({ depositId, termsCid: pub.value.cid, syncState: pub.value.syncState });
    },
  });

  // ---------------- 2. rentals.deposit.agree ----------------
  const depositAgree = defineCommand({
    name: 'rentals.deposit.agree',
    module: DEPOSITS_MODULE,
    capability: 'rentals.deposit.agree',
    input: agreeInput,
    idempotent: true,
    deliveryEligible: true,
    async handler(ctx, input) {
      const renterId = me(ctx.actor);
      const row = ctx.tx.repo(rentalDepositRepo).get(input.depositId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.data.renterId !== renterId) return err(appError('FORBIDDEN'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const current = evaluateDepositClocks(row.data, nowMs, nowIso);
      if (current.state === 'expired') return err(appError('EXPIRED'));
      if (current.state !== 'proposed') return err(appError('CONFLICT_STATE'));

      // V04: agreement binds exact current termsCid
      if (input.termsCid !== current.termsCid) {
        return err(rentalsDepositErrors.make('RENTALS_DEPOSIT_TERMS_STALE'));
      }

      const termsHash = computeObjectCid({ depositId: row.id, termsCid: current.termsCid });
      const noticeHash = computeObjectCid({ key: DEPOSIT_AGREE_CONSENT_KEY, text: NONCUSTODIAL_DEPOSIT_NOTICE });

      let agreementCid: string;
      if (options.consentPort) {
        const consent = await options.consentPort.sign(ctx.tx, {
          signerId: renterId,
          subjectType: 'rentals_deposit',
          subjectRef: row.id,
          subjectRevision: 1,
          subjectRevisionHash: termsHash,
          statementKey: DEPOSIT_AGREE_CONSENT_KEY,
          statementTextHash: noticeHash,
        });
        if (!consent.ok) return consent;
        agreementCid = consent.value.consentCid;
      } else {
        const pub = buildAndPublishStatement(ctx.tx, options, {
          type: DEPOSIT_AGREE_STATEMENT_SCHEMA,
          author: renterId,
          createdAt: nowIso,
          seq: nextSeq(ctx.tx, row.id, renterId),
          prev: lastCid(ctx.tx, row.id, renterId),
          payload: {
            subjectType: 'rentals_deposit',
            subjectRef: row.id,
            subjectRevision: 1,
            subjectRevisionHash: termsHash,
            statementKey: DEPOSIT_AGREE_CONSENT_KEY,
            termsCid: current.termsCid,
          },
          recipients: [current.ownerId],
        });
        if (!pub.ok) return pub;
        const rec = storeStmt(ctx.tx, row.id, pub.value.envelope, nowIso);
        if (!rec.ok) return rec;
        agreementCid = pub.value.cid;
      }

      // Deterministic fundingDealId (owner vault opens commerce.deal.open on receipt; renter mirrors same UUIDv8).
      const fundingDealId = deriveDealId({ type: 'rental_deposit', id: row.id }, agreementCid);
      const next: DepositTerms = {
        ...current,
        agreementCid,
        fundingDealId,
        state: 'agreed',
        syncState: {
          ...current.syncState,
          [current.ownerId]: { state: 'prepared', at: nowIso },
        },
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      const saved = saveWithClock(ctx, row, next);
      if (!saved.ok) return saved;

      ctx.emit(rentalDepositAgreedEvent, {
        aggregate: { type: 'rental_deposit', id: row.id },
        revision: saved.value.revision,
        payload: {
          depositId: row.id,
          reservationId: current.reservationId,
          ownerId: current.ownerId,
          renterId: current.renterId,
          amount: current.amount,
          method: current.method,
          termsCid: current.termsCid,
          agreementCid,
          fundingDealId,
        },
      });
      return ok({
        depositId: row.id,
        revision: saved.value.revision,
        agreementCid,
        fundingDealId,
        syncState: next.syncState,
      });
    },
  });

  // ---------------- 3. rentals.deposit.withdraw ----------------
  const depositWithdraw = defineCommand({
    name: 'rentals.deposit.withdraw',
    module: DEPOSITS_MODULE,
    capability: 'rentals.deposit.withdraw',
    input: withdrawInput,
    idempotent: true,
    deliveryEligible: true,
    handler(ctx, input) {
      const principal = me(ctx.actor);
      const row = ctx.tx.repo(rentalDepositRepo).get(input.depositId);
      if (!row) return err(appError('NOT_FOUND'));
      const isOwner = row.data.ownerId === principal;
      const isRenter = row.data.renterId === principal;
      if (!isOwner && !isRenter) return err(appError('FORBIDDEN'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      if (row.data.state !== 'proposed' && !(row.data.state === 'agreed' && !row.data.fundingClaimId)) {
        return err(appError('CONFLICT_STATE'));
      }
      const nowIso = ctx.clock.iso();
      const counterparty = isOwner ? row.data.renterId : row.data.ownerId;
      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: DEPOSIT_WITHDRAWAL_SCHEMA,
        author: principal,
        createdAt: nowIso,
        seq: nextSeq(ctx.tx, row.id, principal),
        prev: lastCid(ctx.tx, row.id, principal),
        payload: {
          depositId: row.id,
          termsCid: row.data.termsCid,
          kind: isOwner ? 'withdrawal' : 'decline',
        },
        recipients: [counterparty],
      });
      if (!pub.ok) return pub;
      const rec = storeStmt(ctx.tx, row.id, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      const wasAgreed = row.data.state === 'agreed';
      const next: DepositTerms = {
        ...row.data,
        withdrawalCid: pub.value.cid,
        state: 'withdrawn',
        ...(wasAgreed ? { outcome: 'not_funded' as const } : {}),
        syncState: { ...row.data.syncState, ...pub.value.syncState },
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      const saved = saveWithClock(ctx, row, next);
      if (!saved.ok) return saved;
      if (wasAgreed) {
        const zero = zeroMoney(row.data.amount.currency);
        ctx.emit(rentalDepositReleasedEvent, {
          aggregate: { type: 'rental_deposit', id: row.id },
          revision: saved.value.revision,
          payload: {
            depositId: row.id,
            reservationId: row.data.reservationId,
            ownerId: row.data.ownerId,
            renterId: row.data.renterId,
            outcome: 'not_funded',
            releasedAmount: zero,
            retainedAmount: zero,
          },
        });
      }
      return ok({
        depositId: row.id,
        revision: saved.value.revision,
        withdrawalCid: pub.value.cid,
        syncState: next.syncState,
      });
    },
  });

  // ---------------- 4. rentals.deposit.attest_release ----------------
  const depositAttestRelease = defineCommand({
    name: 'rentals.deposit.attest_release',
    module: DEPOSITS_MODULE,
    capability: 'rentals.deposit.release',
    input: attestReleaseInput,
    idempotent: true,
    deliveryEligible: true,
    async handler(ctx, input) {
      const ownerId = me(ctx.actor);
      const row = ctx.tx.repo(rentalDepositRepo).get(input.depositId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.data.ownerId !== ownerId) return err(appError('FORBIDDEN'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const current = evaluateDepositClocks(row.data, nowMs, nowIso);

      // Releases are NEVER time-barred; allowed from funded, escalation_due, or release_pending (while no release Deal exists).
      const allowedState =
        current.state === 'funded' ||
        current.state === 'escalation_due' ||
        (current.state === 'release_pending' && !current.releaseDealId);
      if (!allowedState) return err(appError('CONFLICT_STATE'));

      // V07: releaseAmount must equal the amount fixed by the path (funded for full release, or pre-fixed releaseAmount).
      const expectedRelease =
        current.state === 'release_pending' && current.releaseAmount ? current.releaseAmount : current.amount;
      if (!moneyWiresEqual(input.releaseAmount, expectedRelease)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'releaseAmount', code: 'release_amount_mismatch' }] }));
      }

      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: DEPOSIT_RELEASE_ATTESTATION_SCHEMA,
        author: ownerId,
        createdAt: nowIso,
        seq: nextSeq(ctx.tx, row.id, ownerId),
        prev: lastCid(ctx.tx, row.id, ownerId),
        payload: {
          depositId: row.id,
          releaseAmount: input.releaseAmount,
          noncustodialDisclaimer: NONCUSTODIAL_DEPOSIT_NOTICE,
        },
        recipients: [current.renterId],
      });
      if (!pub.ok) return pub;
      const rec = storeStmt(ctx.tx, row.id, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      let releaseDealId = deriveDealId({ type: 'rental_deposit_release', id: row.id }, pub.value.cid);
      if (options.dealPort) {
        const opened = await options.dealPort.open(ctx, {
          contextRef: { type: 'rental_deposit_release', id: row.id },
          contextCid: pub.value.cid,
          parties: makeDealParties(current.ownerId, current.renterId),
          obligations: makeSingleObligation({
            obligationId: `release:${row.id}`,
            payerId: current.ownerId,
            payeeId: current.renterId,
            amount: input.releaseAmount,
            purpose: 'deposit',
            allowedMethods: [current.method],
          }),
          recipients: makeDealRecipients(current.ownerId, current.renterId),
          expiresInDays: 30,
        });
        if (!opened.ok) return opened;
        releaseDealId = opened.value.dealId;
      }

      const retainedAmount =
        current.retainedAmount ??
        (() => {
          const diff = subMoneyWires(current.amount, input.releaseAmount);
          return diff.ok ? diff.value : zeroMoney(current.amount.currency);
        })();

      const next: DepositTerms = {
        ...current,
        releaseAttestationCid: pub.value.cid,
        releaseDealId,
        releaseAmount: input.releaseAmount,
        retainedAmount,
        decisionOverdue: false,
        state: 'release_pending',
        syncState: { ...current.syncState, ...pub.value.syncState },
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      const saved = saveWithClock(ctx, row, next);
      if (!saved.ok) return saved;
      return ok({
        depositId: row.id,
        revision: saved.value.revision,
        releaseAttestationCid: pub.value.cid,
        releaseDealId,
        syncState: next.syncState,
      });
    },
  });

  // ---------------- 5. rentals.deposit.claim_forfeit ----------------
  const depositClaimForfeit = defineCommand({
    name: 'rentals.deposit.claim_forfeit',
    module: DEPOSITS_MODULE,
    capability: 'rentals.deposit.forfeit',
    input: claimForfeitInput,
    idempotent: true,
    deliveryEligible: true,
    handler(ctx, input) {
      const ownerId = me(ctx.actor);
      const row = ctx.tx.repo(rentalDepositRepo).get(input.depositId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.data.ownerId !== ownerId) return err(appError('FORBIDDEN'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const current = evaluateDepositClocks(row.data, nowMs, nowIso);
      if (current.state !== 'funded') return err(appError('CONFLICT_STATE'));

      const elig = checkForfeitEligibility(
        ctx.tx,
        current,
        input.reason,
        input.damageClaimId,
        input.amount,
        nowMs,
        options.waiverStatusPort,
      );
      if (!elig.ok) return elig;

      const respondBy = new Date(nowMs + FORFEIT_RESPONSE_WINDOW_MS).toISOString();
      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: FORFEIT_CLAIM_SCHEMA,
        author: ownerId,
        createdAt: nowIso,
        seq: nextSeq(ctx.tx, row.id, ownerId),
        prev: lastCid(ctx.tx, row.id, ownerId),
        payload: {
          depositId: row.id,
          amount: input.amount,
          reason: input.reason,
          ...(input.damageClaimId ? { damageClaimId: input.damageClaimId } : {}),
          evidenceRefs: [...input.evidenceRefs],
          respondBy,
        },
        recipients: [current.renterId],
      });
      if (!pub.ok) return pub;
      const rec = storeStmt(ctx.tx, row.id, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      const next: DepositTerms = {
        ...current,
        forfeit: {
          amount: input.amount,
          reason: input.reason,
          ...(input.damageClaimId ? { damageClaimId: input.damageClaimId } : {}),
          evidenceRefs: [...input.evidenceRefs],
          claimCid: pub.value.cid,
          claimCreatedAt: nowIso,
          respondBy,
        },
        usedDamageClaimIds: input.damageClaimId
          ? [...current.usedDamageClaimIds, input.damageClaimId]
          : current.usedDamageClaimIds,
        decisionOverdue: false,
        state: 'forfeit_claimed',
        syncState: { ...current.syncState, ...pub.value.syncState },
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      const saved = saveWithClock(ctx, row, next);
      if (!saved.ok) return saved;
      ctx.emit(rentalDepositForfeitClaimedEvent, {
        aggregate: { type: 'rental_deposit', id: row.id },
        revision: saved.value.revision,
        payload: {
          depositId: row.id,
          reservationId: current.reservationId,
          ownerId: current.ownerId,
          renterId: current.renterId,
          amount: input.amount,
          reason: input.reason,
          ...(input.damageClaimId ? { damageClaimId: input.damageClaimId } : {}),
          claimCid: pub.value.cid,
          respondBy,
        },
      });
      return ok({
        depositId: row.id,
        revision: saved.value.revision,
        claimCid: pub.value.cid,
        respondBy,
        syncState: next.syncState,
      });
    },
  });

  // ---------------- 6. rentals.deposit.respond_forfeit ----------------
  const depositRespondForfeit = defineCommand({
    name: 'rentals.deposit.respond_forfeit',
    module: DEPOSITS_MODULE,
    capability: 'rentals.deposit.respond',
    input: respondForfeitInput,
    idempotent: true,
    deliveryEligible: true,
    handler(ctx, input) {
      const renterId = me(ctx.actor);
      const row = ctx.tx.repo(rentalDepositRepo).get(input.depositId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.data.renterId !== renterId) return err(appError('FORBIDDEN'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const current = evaluateDepositClocks(row.data, nowMs, nowIso);
      if (current.state !== 'forfeit_claimed' || !current.forfeit) {
        return err(appError('CONFLICT_STATE'));
      }
      if (input.claimCid !== current.forfeit.claimCid) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'claimCid', code: 'claim_cid_mismatch' }] }));
      }
      if (nowMs > parseIso(current.forfeit.respondBy)) {
        return err(appError('EXPIRED'));
      }

      let acceptedAmount: MoneyWire | undefined;
      if (input.response === 'accepted') {
        acceptedAmount = current.forfeit.amount;
      } else if (input.response === 'partial') {
        if (!input.acceptedAmount) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'acceptedAmount', code: 'required_for_partial' }] }));
        }
        const m = moneyWireToBigInt(input.acceptedAmount);
        const cmpClaim = cmpMoneyWires(input.acceptedAmount, current.forfeit.amount);
        if (!m.ok || m.value <= 0n || !cmpClaim.ok || cmpClaim.value >= 0) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'acceptedAmount', code: 'invalid_partial_amount' }] }));
        }
        acceptedAmount = input.acceptedAmount;
      }

      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: FORFEIT_RESPONSE_SCHEMA,
        author: renterId,
        createdAt: nowIso,
        seq: nextSeq(ctx.tx, row.id, renterId),
        prev: lastCid(ctx.tx, row.id, renterId),
        payload: {
          depositId: row.id,
          claimCid: input.claimCid,
          response: input.response,
          ...(acceptedAmount ? { acceptedAmount } : {}),
        },
        recipients: [current.ownerId],
      });
      if (!pub.ok) return pub;
      const rec = storeStmt(ctx.tx, row.id, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      const updatedForfeit = {
        ...current.forfeit,
        responseCid: pub.value.cid,
        response: input.response,
        ...(acceptedAmount ? { acceptedAmount } : {}),
      };

      if (input.response === 'disputed') {
        const next: DepositTerms = {
          ...current,
          forfeit: updatedForfeit,
          disputedFrom: 'forfeit_claimed',
          disputeOpenerRole: 'renter',
          draftCase: {
            contextRef: { type: 'rental_deposit', id: row.id },
            designatedOpener: 'renter',
            reason: current.forfeit.reason === 'damage' || current.forfeit.reason === 'missing_parts' ? 'damage' : 'other',
            description: 'Renter contested deposit forfeit claim.',
            evidenceRefs: [...current.forfeit.evidenceRefs],
            createdAt: nowIso,
          },
          syncState: { ...current.syncState, ...pub.value.syncState },
          revision: row.revision + 1,
          updatedAt: nowIso,
        };
        const saved = saveWithClock(ctx, row, next);
        if (!saved.ok) return saved;
        return ok({
          depositId: row.id,
          revision: saved.value.revision,
          responseCid: pub.value.cid,
          state: next.state,
          syncState: next.syncState,
        });
      }

      // Accepted (full or partial): check if accepted equals full funded amount!
      const remainder = subMoneyWires(current.amount, acceptedAmount!);
      if (!remainder.ok) return remainder;
      const remMinor = moneyWireToBigInt(remainder.value);
      if (!remMinor.ok) return remMinor;

      if (remMinor.value === 0n) {
        // Full funded amount accepted by renter -> forfeited (retained_full)!
        const next: DepositTerms = {
          ...current,
          forfeit: updatedForfeit,
          retainedAmount: acceptedAmount!,
          releaseAmount: zeroMoney(current.amount.currency),
          outcome: 'retained_full',
          state: 'forfeited',
          syncState: { ...current.syncState, ...pub.value.syncState },
          revision: row.revision + 1,
          updatedAt: nowIso,
        };
        const saved = saveWithClock(ctx, row, next);
        if (!saved.ok) return saved;
        ctx.emit(rentalDepositReleasedEvent, {
          aggregate: { type: 'rental_deposit', id: row.id },
          revision: saved.value.revision,
          payload: {
            depositId: row.id,
            reservationId: current.reservationId,
            ownerId: current.ownerId,
            renterId: current.renterId,
            outcome: 'retained_full',
            releasedAmount: zeroMoney(current.amount.currency),
            retainedAmount: acceptedAmount!,
            ...(current.forfeit.damageClaimId ? { damageClaimId: current.forfeit.damageClaimId } : {}),
          },
        });
        return ok({
          depositId: row.id,
          revision: saved.value.revision,
          responseCid: pub.value.cid,
          state: 'forfeited' as const,
          syncState: next.syncState,
        });
      }

      // Retained < funded -> release_pending for exact remainder (funded - accepted), NEVER forfeited!
      const next: DepositTerms = {
        ...current,
        forfeit: updatedForfeit,
        retainedAmount: acceptedAmount!,
        releaseAmount: remainder.value,
        state: 'release_pending',
        syncState: { ...current.syncState, ...pub.value.syncState },
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      const saved = saveWithClock(ctx, row, next);
      if (!saved.ok) return saved;
      return ok({
        depositId: row.id,
        revision: saved.value.revision,
        responseCid: pub.value.cid,
        state: 'release_pending' as const,
        syncState: next.syncState,
      });
    },
  });

  // ---------------- 7. rentals.deposit.dispute ----------------
  const depositDispute = defineCommand({
    name: 'rentals.deposit.dispute',
    module: DEPOSITS_MODULE,
    capability: 'rentals.deposit.dispute',
    input: disputeDepositInput,
    idempotent: true,
    deliveryEligible: true,
    async handler(ctx, input) {
      const principal = me(ctx.actor);
      const row = ctx.tx.repo(rentalDepositRepo).get(input.depositId);
      if (!row) return err(appError('NOT_FOUND'));
      const isOwner = row.data.ownerId === principal;
      const isRenter = row.data.renterId === principal;
      if (!isOwner && !isRenter) return err(appError('FORBIDDEN'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const current = evaluateDepositClocks(row.data, nowMs, nowIso);

      // Exactly one designated opener per state!
      let openerRole: 'owner' | 'renter';
      let disputedFrom: 'funded' | 'release_pending' | 'forfeit_claimed' | 'escalation_due';
      if (current.state === 'funded' || current.state === 'release_pending' || current.state === 'forfeit_claimed') {
        if (!isRenter) return err(appError('FORBIDDEN'));
        openerRole = 'renter';
        disputedFrom = current.state;
      } else if (current.state === 'escalation_due') {
        const designated = current.draftCase?.designatedOpener ?? 'owner';
        if ((designated === 'owner' && !isOwner) || (designated === 'renter' && !isRenter)) {
          return err(appError('FORBIDDEN'));
        }
        openerRole = designated;
        disputedFrom = 'escalation_due';
      } else if (current.state === 'frozen') {
        const nonForker = current.frozenForkParty === 'owner' ? 'renter' : 'owner';
        if ((nonForker === 'owner' && !isOwner) || (nonForker === 'renter' && !isRenter)) {
          return err(appError('FORBIDDEN'));
        }
        openerRole = nonForker;
        disputedFrom = 'funded';
      } else {
        return err(appError('CONFLICT_STATE'));
      }

      let disputeCaseId = current.disputeCaseId;
      if (options.disputePort) {
        const opened = await options.disputePort.open(ctx, {
          contextRef: { type: 'rental_deposit', id: row.id },
          contextCid: current.agreementCid ?? current.termsCid,
          parties: makeRentalEventParties(current.ownerId, current.renterId),
          reason: current.forfeit?.reason === 'damage' || current.forfeit?.reason === 'missing_parts' ? 'damage' : 'other',
          description: input.statement,
          evidenceRefs: current.forfeit ? [...current.forfeit.evidenceRefs] : [],
        });
        if (!opened.ok) return opened;
        disputeCaseId = opened.value.caseId;
      } else {
        disputeCaseId = disputeCaseId ?? ctx.ids.next();
      }

      const counterparty = isOwner ? current.renterId : current.ownerId;
      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: DEPOSIT_DISPUTE_NOTICE_SCHEMA,
        author: principal,
        createdAt: nowIso,
        seq: nextSeq(ctx.tx, row.id, principal),
        prev: lastCid(ctx.tx, row.id, principal),
        payload: {
          depositId: row.id,
          openerRole,
          statement: input.statement,
          disputeCaseId,
        },
        recipients: [counterparty],
      });
      if (!pub.ok) return pub;
      const rec = storeStmt(ctx.tx, row.id, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      const next: DepositTerms = {
        ...current,
        disputeCaseId,
        disputeOpenerRole: openerRole,
        disputedFrom,
        disputeNoticeCid: pub.value.cid,
        state: 'disputed',
        syncState: { ...current.syncState, ...pub.value.syncState },
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      const saved = saveWithClock(ctx, row, next);
      if (!saved.ok) return saved;
      return ok({
        depositId: row.id,
        revision: saved.value.revision,
        disputeCaseId,
        noticeCid: pub.value.cid,
      });
    },
  });

  // ---------------- 8. rentals.deposit.renegotiate ----------------
  const depositRenegotiate = defineCommand({
    name: 'rentals.deposit.renegotiate',
    module: DEPOSITS_MODULE,
    capability: 'rentals.deposit.renegotiate',
    input: renegotiateDepositInput,
    idempotent: true,
    deliveryEligible: true,
    handler(ctx, input): Result<{
      readonly depositId: string;
      readonly revision: number;
      readonly renegotiationCid: string;
      readonly signatures: 1 | 2;
      readonly state: DepositTerms['state'];
      readonly syncState: DepositTerms['syncState'];
    }, AppError> {
      const principal = me(ctx.actor);
      const row = ctx.tx.repo(rentalDepositRepo).get(input.depositId);
      if (!row) return err(appError('NOT_FOUND'));
      const isOwner = row.data.ownerId === principal;
      const isRenter = row.data.renterId === principal;
      if (!isOwner && !isRenter) return err(appError('FORBIDDEN'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      if (row.data.state !== 'frozen') return err(appError('CONFLICT_STATE'));

      const nowIso = ctx.clock.iso();
      const counterparty = isOwner ? row.data.renterId : row.data.ownerId;
      const pending = row.data.pendingRenegotiation;

      if (input.renegotiationCid && pending && pending.renegotiationCid === input.renegotiationCid) {
        if (pending.signers.includes(principal)) return err(appError('CONFLICT_STATE'));
        const pub = buildAndPublishStatement(ctx.tx, options, {
          type: DEPOSIT_RENEGOTIATION_SCHEMA,
          author: principal,
          createdAt: nowIso,
          seq: nextSeq(ctx.tx, row.id, principal),
          prev: lastCid(ctx.tx, row.id, principal),
          payload: {
            depositId: row.id,
            standingCids: [...pending.standingCids],
            ...(pending.releaseAmount ? { releaseAmount: pending.releaseAmount } : {}),
            renegotiationCid: pending.renegotiationCid,
          },
          recipients: [counterparty],
        });
        if (!pub.ok) return pub;
        const rec = storeStmt(ctx.tx, row.id, pub.value.envelope, nowIso);
        if (!rec.ok) return rec;

        const restoredState = row.data.frozenFrom ?? 'funded';
        const next: DepositTerms = {
          ...row.data,
          state: restoredState,
          ...(pending.releaseAmount ? { releaseAmount: pending.releaseAmount } : {}),
          syncState: { ...row.data.syncState, ...pub.value.syncState },
          revision: row.revision + 1,
          updatedAt: nowIso,
        };
        delete (next as { frozenFrom?: unknown }).frozenFrom;
        delete (next as { frozenAt?: unknown }).frozenAt;
        delete (next as { frozenForkParty?: unknown }).frozenForkParty;
        delete (next as { pendingRenegotiation?: unknown }).pendingRenegotiation;
        const saved = saveWithClock(ctx, row, next);
        if (!saved.ok) return saved;
        return ok({
          depositId: row.id,
          revision: saved.value.revision,
          renegotiationCid: pending.renegotiationCid,
          signatures: 2 as const,
          state: restoredState,
          syncState: next.syncState,
        });
      }

      // First signature proposing standing CIDs.
      const pub = buildAndPublishStatement(ctx.tx, options, {
        type: DEPOSIT_RENEGOTIATION_SCHEMA,
        author: principal,
        createdAt: nowIso,
        seq: nextSeq(ctx.tx, row.id, principal),
        prev: lastCid(ctx.tx, row.id, principal),
        payload: {
          depositId: row.id,
          standingCids: [...input.standingCids],
          ...(input.releaseAmount ? { releaseAmount: input.releaseAmount } : {}),
        },
        recipients: [counterparty],
      });
      if (!pub.ok) return pub;
      const rec = storeStmt(ctx.tx, row.id, pub.value.envelope, nowIso);
      if (!rec.ok) return rec;

      const next: DepositTerms = {
        ...row.data,
        pendingRenegotiation: {
          renegotiationCid: pub.value.cid,
          standingCids: [...input.standingCids],
          ...(input.releaseAmount ? { releaseAmount: input.releaseAmount } : {}),
          signers: [principal],
        },
        syncState: { ...row.data.syncState, ...pub.value.syncState },
        revision: row.revision + 1,
        updatedAt: nowIso,
      };
      const saved = saveWithClock(ctx, row, next);
      if (!saved.ok) return saved;
      return ok({
        depositId: row.id,
        revision: saved.value.revision,
        renegotiationCid: pub.value.cid,
        signatures: 1 as const,
        state: 'frozen' as const,
        syncState: next.syncState,
      });
    },
  });

  // ---------------- 9. rentals.deposit.receive ----------------
  const depositReceive = defineCommand({
    name: 'rentals.deposit.receive',
    module: DEPOSITS_MODULE,
    capability: 'rentals.deposit.receive',
    input: receiveDepositInput,
    idempotent: true,
    handler: quarantiningIntake(
      rentalDepositQuarantineRepo,
      'rentals.deposit.receive',
      DEPOSIT_QUARANTINE_CODES,
      async (ctx, input) => {
        const verified = verifyInboundEnvelope(input.envelope, DEPOSIT_INBOUND_STATEMENT_TYPES);
        if (!verified.ok) return verified;
        const env = verified.value;
        const nowMs = ctx.clock.now();
        const nowIso = ctx.clock.iso();
        const principal = me(ctx.actor);

        if (ctx.tx.repo(rentalStatementRepo).get(env.cid)) {
          return ok({ accepted: true, appliedIds: [] as string[] });
        }

        // 1) deposit_terms
        if (env.type === DEPOSIT_TERMS_SCHEMA) {
          const parsed = depositTermsPayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          if (env.author !== p.ownerId) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const resRow = ctx.tx.repo(rentalReservationRepo).get(p.reservationId);
          if (!resRow || resRow.data.ownerId !== p.ownerId || resRow.data.renterId !== p.renterId) {
            return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          }
          if (!moneyWiresEqual(p.declaredValue, resRow.data.declaredValue)) {
            return err(appError('VALIDATION_FAILED'));
          }
          const cmpAmt = cmpMoneyWires(p.amount, p.declaredValue);
          if (!cmpAmt.ok || cmpAmt.value > 0) return err(appError('VALIDATION_FAILED'));

          const rec = storeStmt(ctx.tx, p.depositId, env, nowIso);
          if (!rec.ok) return rec;

          // Fork check: two live terms for one reservation -> freeze both!
          const live = findLiveDepositForReservation(ctx.tx, p.reservationId);
          if (live && live.id !== p.depositId) {
            const f1 = ctx.tx.repo(rentalDepositRepo).put(
              live.id,
              {
                ...live.data,
                state: 'frozen',
                frozenFrom: 'proposed',
                frozenAt: nowIso,
                frozenForkParty: 'owner',
                revision: live.revision + 1,
                updatedAt: nowIso,
              },
              { expectedRevision: live.revision },
            );
            if (!f1.ok) return f1;
            return ok({ accepted: true, appliedIds: [live.id] });
          }

          const record: DepositTerms = {
            id: p.depositId,
            tenantId: ctx.tenantId,
            reservationId: p.reservationId,
            ownerId: p.ownerId,
            renterId: p.renterId,
            amount: p.amount,
            declaredValue: p.declaredValue,
            method: p.method,
            dueBy: p.dueBy,
            noncustodialDisclaimer: p.noncustodialDisclaimer,
            termsCid: env.cid,
            fundingProof: 'none',
            damageClaims: [],
            usedDamageClaimIds: [],
            releaseProof: 'none',
            decisionOverdue: false,
            state: 'proposed',
            syncState: { [p.ownerId]: { state: 'peer_accepted', at: nowIso } },
            revision: 1,
            createdAt: env.createdAt,
            updatedAt: nowIso,
          };
          const saved = ctx.tx.repo(rentalDepositRepo).put(p.depositId, record, { expectedRevision: 0 });
          if (!saved.ok) return saved;
          return ok({ accepted: true, appliedIds: [p.depositId] });
        }

        // 2) deposit agreement consent (comms.consent/v1)
        if (env.type === DEPOSIT_AGREE_STATEMENT_SCHEMA) {
          const parsed = depositAgreePayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          const row = ctx.tx.repo(rentalDepositRepo).get(p.subjectRef);
          if (!row) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          if (env.author !== row.data.renterId) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          if (p.termsCid !== row.data.termsCid) return err(rentalsDepositErrors.make('RENTALS_DEPOSIT_TERMS_STALE'));
          // V12: agreement received after verified withdrawal/decline fails with CONFLICT_STATE
          if (row.data.withdrawalCid || row.data.state === 'withdrawn') {
            return err(appError('CONFLICT_STATE'));
          }
          if (row.data.state !== 'proposed') return err(appError('CONFLICT_STATE'));

          const rec = storeStmt(ctx.tx, row.id, env, nowIso);
          if (!rec.ok) return rec;

          let fundingDealId = deriveDealId({ type: 'rental_deposit', id: row.id }, env.cid);
          if (principal === row.data.ownerId && options.dealPort) {
            const daysUntilDue = Math.max(1, Math.ceil((parseIso(row.data.dueBy) - nowMs) / DAY_MS));
            const opened = await options.dealPort.open(ctx, {
              contextRef: { type: 'rental_deposit', id: row.id },
              contextCid: env.cid,
              parties: makeDealParties(row.data.renterId, row.data.ownerId),
              obligations: makeSingleObligation({
                obligationId: `deposit:${row.id}`,
                payerId: row.data.renterId,
                payeeId: row.data.ownerId,
                amount: row.data.amount,
                purpose: 'deposit',
                allowedMethods: [row.data.method],
              }),
              recipients: makeDealRecipients(row.data.ownerId, row.data.renterId),
              expiresInDays: Math.min(90, daysUntilDue + 14),
            });
            if (!opened.ok) return opened;
            fundingDealId = opened.value.dealId;
          }

          const next: DepositTerms = {
            ...row.data,
            agreementCid: env.cid,
            fundingDealId,
            state: 'agreed',
            revision: row.revision + 1,
            updatedAt: nowIso,
          };
          const saved = saveWithClock(ctx, row, next);
          if (!saved.ok) return saved;
          receivedFrom(ctx, env, me(ctx.actor)).emit(rentalDepositAgreedEvent, {
            aggregate: { type: 'rental_deposit', id: row.id },
            revision: saved.value.revision,
            payload: {
              depositId: row.id,
              reservationId: next.reservationId,
              ownerId: next.ownerId,
              renterId: next.renterId,
              amount: next.amount,
              method: next.method,
              termsCid: next.termsCid,
              agreementCid: env.cid,
              fundingDealId,
            },
          });
          return ok({ accepted: true, appliedIds: [row.id] });
        }

        // 3) deposit_withdrawal
        if (env.type === DEPOSIT_WITHDRAWAL_SCHEMA) {
          const parsed = depositWithdrawalPayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          const row = ctx.tx.repo(rentalDepositRepo).get(p.depositId);
          if (!row) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const expectedAuthor = p.kind === 'withdrawal' ? row.data.ownerId : row.data.renterId;
          if (env.author !== expectedAuthor || p.termsCid !== row.data.termsCid) {
            return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          }
          const rec = storeStmt(ctx.tx, row.id, env, nowIso);
          if (!rec.ok) return rec;

          if (row.data.state === 'agreed' && row.data.fundingClaimId) {
            // Withdrawal received after funding claim exists -> freeze!
            const saved = saveWithClock(ctx, row, {
              ...row.data,
              withdrawalCid: env.cid,
              state: 'frozen',
              frozenFrom: 'agreed',
              frozenAt: nowIso,
              frozenForkParty: 'owner',
              revision: row.revision + 1,
              updatedAt: nowIso,
            });
            if (!saved.ok) return saved;
            return ok({ accepted: true, appliedIds: [row.id] });
          }

          if (row.data.state !== 'proposed' && row.data.state !== 'agreed') {
            return err(appError('CONFLICT_STATE'));
          }
          const wasAgreed = row.data.state === 'agreed';
          const saved = saveWithClock(ctx, row, {
            ...row.data,
            withdrawalCid: env.cid,
            state: 'withdrawn',
            ...(wasAgreed ? { outcome: 'not_funded' as const } : {}),
            revision: row.revision + 1,
            updatedAt: nowIso,
          });
          if (!saved.ok) return saved;
          if (wasAgreed) {
            const zero = zeroMoney(row.data.amount.currency);
            receivedFrom(ctx, env, me(ctx.actor)).emit(rentalDepositReleasedEvent, {
              aggregate: { type: 'rental_deposit', id: row.id },
              revision: saved.value.revision,
              payload: {
                depositId: row.id,
                reservationId: row.data.reservationId,
                ownerId: row.data.ownerId,
                renterId: row.data.renterId,
                outcome: 'not_funded',
                releasedAmount: zero,
                retainedAmount: zero,
              },
            });
          }
          return ok({ accepted: true, appliedIds: [row.id] });
        }

        // 4) deposit_release_attestation
        if (env.type === DEPOSIT_RELEASE_ATTESTATION_SCHEMA) {
          const parsed = depositReleasePayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          const row = ctx.tx.repo(rentalDepositRepo).get(p.depositId);
          if (!row) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          if (env.author !== row.data.ownerId) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));

          const rec = storeStmt(ctx.tx, row.id, env, nowIso);
          if (!rec.ok) return rec;

          // Contradictory release attestation -> freeze!
          if (row.data.releaseAttestationCid && row.data.releaseAttestationCid !== env.cid) {
            const saved = saveWithClock(ctx, row, {
              ...row.data,
              state: 'frozen',
              frozenFrom: 'release_pending',
              frozenAt: nowIso,
              frozenForkParty: 'owner',
              revision: row.revision + 1,
              updatedAt: nowIso,
            });
            if (!saved.ok) return saved;
            return ok({ accepted: true, appliedIds: [row.id] });
          }

          const releaseDealId = deriveDealId({ type: 'rental_deposit_release', id: row.id }, env.cid);
          const saved = saveWithClock(ctx, row, {
            ...row.data,
            releaseAttestationCid: env.cid,
            releaseDealId,
            releaseAmount: p.releaseAmount,
            state: 'release_pending',
            decisionOverdue: false,
            revision: row.revision + 1,
            updatedAt: nowIso,
          });
          if (!saved.ok) return saved;
          return ok({ accepted: true, appliedIds: [row.id] });
        }

        // 5) forfeit_claim
        if (env.type === FORFEIT_CLAIM_SCHEMA) {
          const parsed = forfeitClaimPayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          const row = ctx.tx.repo(rentalDepositRepo).get(p.depositId);
          if (!row) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          if (env.author !== row.data.ownerId) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));

          const rec = storeStmt(ctx.tx, row.id, env, nowIso);
          if (!rec.ok) return rec;

          // Two conflicting forfeit claims -> freeze!
          if (row.data.state === 'forfeit_claimed' && row.data.forfeit && row.data.forfeit.claimCid !== env.cid) {
            const saved = saveWithClock(ctx, row, {
              ...row.data,
              state: 'frozen',
              frozenFrom: 'forfeit_claimed',
              frozenAt: nowIso,
              frozenForkParty: 'owner',
              revision: row.revision + 1,
              updatedAt: nowIso,
            });
            if (!saved.ok) return saved;
            return ok({ accepted: true, appliedIds: [row.id] });
          }

          if (row.data.state !== 'funded') return err(appError('CONFLICT_STATE'));
          const elig = checkForfeitEligibility(
            ctx.tx,
            row.data,
            p.reason,
            p.damageClaimId,
            p.amount,
            parseIso(env.createdAt),
            options.waiverStatusPort,
          );
          if (!elig.ok) return elig;

          const next: DepositTerms = {
            ...row.data,
            forfeit: {
              amount: p.amount,
              reason: p.reason,
              ...(p.damageClaimId ? { damageClaimId: p.damageClaimId } : {}),
              evidenceRefs: [...p.evidenceRefs],
              claimCid: env.cid,
              claimCreatedAt: env.createdAt,
              respondBy: p.respondBy,
            },
            usedDamageClaimIds: p.damageClaimId
              ? [...row.data.usedDamageClaimIds, p.damageClaimId]
              : row.data.usedDamageClaimIds,
            decisionOverdue: false,
            state: 'forfeit_claimed',
            revision: row.revision + 1,
            updatedAt: nowIso,
          };
          const saved = saveWithClock(ctx, row, next);
          if (!saved.ok) return saved;
          receivedFrom(ctx, env, me(ctx.actor)).emit(rentalDepositForfeitClaimedEvent, {
            aggregate: { type: 'rental_deposit', id: row.id },
            revision: saved.value.revision,
            payload: {
              depositId: row.id,
              reservationId: next.reservationId,
              ownerId: next.ownerId,
              renterId: next.renterId,
              amount: p.amount,
              reason: p.reason,
              ...(p.damageClaimId ? { damageClaimId: p.damageClaimId } : {}),
              claimCid: env.cid,
              respondBy: p.respondBy,
            },
          });
          return ok({ accepted: true, appliedIds: [row.id] });
        }

        // 6) forfeit_response
        if (env.type === FORFEIT_RESPONSE_SCHEMA) {
          const parsed = forfeitResponsePayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          const row = ctx.tx.repo(rentalDepositRepo).get(p.depositId);
          if (!row) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          if (env.author !== row.data.renterId) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          if (!row.data.forfeit) return err(appError('CONFLICT_STATE'));

          const rec = storeStmt(ctx.tx, row.id, env, nowIso);
          if (!rec.ok) return rec;

          // Response naming unknown claimCid or contradictory response -> freeze!
          if (p.claimCid !== row.data.forfeit.claimCid || (row.data.forfeit.responseCid && row.data.forfeit.responseCid !== env.cid)) {
            const saved = saveWithClock(ctx, row, {
              ...row.data,
              state: 'frozen',
              frozenFrom: 'forfeit_claimed',
              frozenAt: nowIso,
              frozenForkParty: 'renter',
              revision: row.revision + 1,
              updatedAt: nowIso,
            });
            if (!saved.ok) return saved;
            return ok({ accepted: true, appliedIds: [row.id] });
          }

          // V11: createdAt <= respondBy and received within 72h
          if (parseIso(env.createdAt) > parseIso(row.data.forfeit.respondBy) || !isWithinReceiptBound(env.createdAt, nowMs)) {
            return err(appError('EXPIRED'));
          }

          const updatedForfeit = {
            ...row.data.forfeit,
            responseCid: env.cid,
            response: p.response,
            ...(p.acceptedAmount ? { acceptedAmount: p.acceptedAmount } : {}),
          };

          if (p.response === 'disputed') {
            const saved = saveWithClock(ctx, row, {
              ...row.data,
              forfeit: updatedForfeit,
              disputedFrom: 'forfeit_claimed',
              disputeOpenerRole: 'renter',
              escalationEnteredAt: nowIso,
              state: 'escalated_pending',
              revision: row.revision + 1,
              updatedAt: nowIso,
            });
            if (!saved.ok) return saved;
            return ok({ accepted: true, appliedIds: [row.id] });
          }

          const acceptedAmt = p.response === 'accepted' ? row.data.forfeit.amount : p.acceptedAmount;
          if (!acceptedAmt) return err(appError('VALIDATION_FAILED'));
          const rem = subMoneyWires(row.data.amount, acceptedAmt);
          if (!rem.ok) return rem;
          const remMinor = moneyWireToBigInt(rem.value);
          if (!remMinor.ok || remMinor.value < 0n) return err(rentalsDepositErrors.make('RENTALS_FORFEIT_EXCEEDS_DEPOSIT'));

          if (remMinor.value === 0n) {
            const saved = saveWithClock(ctx, row, {
              ...row.data,
              forfeit: updatedForfeit,
              retainedAmount: acceptedAmt,
              releaseAmount: zeroMoney(row.data.amount.currency),
              outcome: 'retained_full',
              state: 'forfeited',
              revision: row.revision + 1,
              updatedAt: nowIso,
            });
            if (!saved.ok) return saved;
            receivedFrom(ctx, env, me(ctx.actor)).emit(rentalDepositReleasedEvent, {
              aggregate: { type: 'rental_deposit', id: row.id },
              revision: saved.value.revision,
              payload: {
                depositId: row.id,
                reservationId: row.data.reservationId,
                ownerId: row.data.ownerId,
                renterId: row.data.renterId,
                outcome: 'retained_full',
                releasedAmount: zeroMoney(row.data.amount.currency),
                retainedAmount: acceptedAmt,
                ...(row.data.forfeit.damageClaimId ? { damageClaimId: row.data.forfeit.damageClaimId } : {}),
              },
            });
            return ok({ accepted: true, appliedIds: [row.id] });
          }

          const saved = saveWithClock(ctx, row, {
            ...row.data,
            forfeit: updatedForfeit,
            retainedAmount: acceptedAmt,
            releaseAmount: rem.value,
            state: 'release_pending',
            revision: row.revision + 1,
            updatedAt: nowIso,
          });
          if (!saved.ok) return saved;
          return ok({ accepted: true, appliedIds: [row.id] });
        }

        // 7) deposit_dispute_notice
        if (env.type === DEPOSIT_DISPUTE_NOTICE_SCHEMA) {
          const parsed = depositDisputeNoticePayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          const row = ctx.tx.repo(rentalDepositRepo).get(p.depositId);
          if (!row) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const expectedAuthor = p.openerRole === 'owner' ? row.data.ownerId : row.data.renterId;
          if (env.author !== expectedAuthor) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));

          const rec = storeStmt(ctx.tx, row.id, env, nowIso);
          if (!rec.ok) return rec;
          const fromState =
            row.data.state === 'funded' ||
            row.data.state === 'release_pending' ||
            row.data.state === 'forfeit_claimed' ||
            row.data.state === 'escalation_due'
              ? row.data.state
              : 'funded';
          const saved = saveWithClock(ctx, row, {
            ...row.data,
            disputeOpenerRole: p.openerRole,
            disputedFrom: fromState,
            disputeNoticeCid: env.cid,
            ...(p.disputeCaseId ? { disputeCaseId: p.disputeCaseId } : {}),
            escalationEnteredAt: nowIso,
            state: 'escalated_pending',
            revision: row.revision + 1,
            updatedAt: nowIso,
          });
          if (!saved.ok) return saved;
          return ok({ accepted: true, appliedIds: [row.id] });
        }

        // 8) deposit_renegotiation
        if (env.type === DEPOSIT_RENEGOTIATION_SCHEMA) {
          const parsed = depositRenegotiationPayloadSchema.safeParse(env.payload);
          if (!parsed.success) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          const p = parsed.data;
          const row = ctx.tx.repo(rentalDepositRepo).get(p.depositId);
          if (!row) return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          if (env.author !== row.data.ownerId && env.author !== row.data.renterId) {
            return err(rentalsBaseErrors.make('RENTALS_STATEMENT_INVALID'));
          }
          if (row.data.state !== 'frozen') return err(appError('CONFLICT_STATE'));

          const rec = storeStmt(ctx.tx, row.id, env, nowIso);
          if (!rec.ok) return rec;

          const pending = row.data.pendingRenegotiation;
          if (p.renegotiationCid && pending && pending.renegotiationCid === p.renegotiationCid && !pending.signers.includes(env.author)) {
            const restored = row.data.frozenFrom ?? 'funded';
            const next: DepositTerms = {
              ...row.data,
              state: restored,
              ...(pending.releaseAmount ? { releaseAmount: pending.releaseAmount } : {}),
              revision: row.revision + 1,
              updatedAt: nowIso,
            };
            delete (next as { frozenFrom?: unknown }).frozenFrom;
            delete (next as { frozenAt?: unknown }).frozenAt;
            delete (next as { frozenForkParty?: unknown }).frozenForkParty;
            delete (next as { pendingRenegotiation?: unknown }).pendingRenegotiation;
            const saved = saveWithClock(ctx, row, next);
            if (!saved.ok) return saved;
            return ok({ accepted: true, appliedIds: [row.id] });
          }

          const saved = saveWithClock(ctx, row, {
            ...row.data,
            pendingRenegotiation: {
              renegotiationCid: env.cid,
              standingCids: [...p.standingCids],
              ...(p.releaseAmount ? { releaseAmount: p.releaseAmount } : {}),
              signers: [env.author],
            },
            revision: row.revision + 1,
            updatedAt: nowIso,
          });
          if (!saved.ok) return saved;
          return ok({ accepted: true, appliedIds: [row.id] });
        }

        return err(appError('UNSUPPORTED_SCHEMA_VERSION'));
      },
    ),
  });

  // ---------------- 10. rentals.deposit.get ----------------
  const depositGet = defineQuery({
    name: 'rentals.deposit.get',
    module: DEPOSITS_MODULE,
    capability: 'rentals.deposit.read_own',
    input: getDepositInput,
    handler(ctx, input) {
      const principal = me(ctx.actor);
      const row = ctx.tx.repo(rentalDepositRepo).get(input.depositId);
      if (!row || (row.data.ownerId !== principal && row.data.renterId !== principal)) {
        return err(appError('NOT_FOUND'));
      }
      const deposit = evaluateDepositClocks(row.data, ctx.clock.now(), ctx.clock.iso());
      const proof: DepositProof =
        deposit.state === 'release_pending' || deposit.state === 'released'
          ? deposit.releaseProof
          : deposit.state === 'disputed'
            ? 'disputed'
            : deposit.fundingProof;
      return ok({
        deposit,
        proof,
        decisionOverdue: computeDecisionOverdue(deposit, ctx.clock.now()),
      });
    },
  });

  // ---------------- 11. rentals.deposit.get_for_reservation ----------------
  const depositGetForReservation = defineQuery({
    name: 'rentals.deposit.get_for_reservation',
    module: DEPOSITS_MODULE,
    capability: 'rentals.deposit.read_own',
    input: getForReservationInput,
    handler(ctx, input) {
      const principal = me(ctx.actor);
      const resRow = ctx.tx.repo(rentalReservationRepo).get(input.reservationId);
      const rows = findDepositsForReservation(ctx.tx, input.reservationId);
      if (!resRow && rows.length === 0) return err(appError('NOT_FOUND'));
      if (resRow && resRow.data.ownerId !== principal && resRow.data.renterId !== principal) {
        return err(appError('NOT_FOUND'));
      }
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const chosen =
        rows.find((r) => !TERMINAL_DEPOSIT_STATES.has(r.data.state)) ??
        rows[rows.length - 1];
      if (!chosen) {
        return ok({ terminal: true, decisionOverdue: false });
      }
      if (chosen.data.ownerId !== principal && chosen.data.renterId !== principal) {
        return err(appError('NOT_FOUND'));
      }
      const deposit = evaluateDepositClocks(chosen.data, nowMs, nowIso);
      return ok({
        deposit,
        terminal: TERMINAL_DEPOSIT_STATES.has(deposit.state),
        decisionOverdue: computeDecisionOverdue(deposit, nowMs),
      });
    },
  });

  // ---------------- Subscribers ----------------

  const onPaymentClaimed = defineSubscriber({
    name: 'rentals.deposits.on_payment_claimed',
    module: DEPOSITS_MODULE,
    events: [paymentClaimedView],
    handler(ctx, env) {
      const ref = env.payload.contextRef;
      if (ref.type !== 'rental_deposit' && ref.type !== 'rental_deposit_release') return ok(undefined);
      const row = ctx.tx.repo(rentalDepositRepo).get(ref.id);
      if (!row) return ok(undefined);
      const patch =
        ref.type === 'rental_deposit'
          ? { fundingProof: 'claimed' as const, ...(env.payload.claimId ? { fundingClaimId: env.payload.claimId } : {}) }
          : { releaseProof: 'claimed' as const, ...(env.payload.claimId ? { releaseClaimId: env.payload.claimId } : {}) };
      const saved = ctx.tx.repo(rentalDepositRepo).put(
        row.id,
        { ...row.data, ...patch, revision: row.revision + 1, updatedAt: ctx.clock.iso() },
        { expectedRevision: row.revision },
      );
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onPaymentAcknowledged = defineSubscriber({
    name: 'rentals.deposits.on_payment_acknowledged',
    module: DEPOSITS_MODULE,
    events: [paymentAcknowledgedView],
    handler(ctx, env) {
      // N30: ONLY payee-signed payment_ack (counterparty or chain) moves deposit to funded/released!
      if (env.payload.verificationSource !== 'counterparty' && env.payload.verificationSource !== 'chain') {
        return ok(undefined);
      }
      const ref = env.payload.contextRef;
      if (ref.type !== 'rental_deposit' && ref.type !== 'rental_deposit_release') return ok(undefined);
      const row = ctx.tx.repo(rentalDepositRepo).get(ref.id);
      if (!row) return ok(undefined);
      const nowIso = ctx.clock.iso();

      if (ref.type === 'rental_deposit' && row.data.state === 'agreed') {
        if (env.payload.amount && !moneyWiresEqual(env.payload.amount, row.data.amount)) return ok(undefined);
        const next: DepositTerms = {
          ...row.data,
          state: 'funded',
          fundingProof: 'acknowledged',
          fundedAt: nowIso,
          ...(env.payload.claimId ? { fundingClaimId: env.payload.claimId } : {}),
          revision: row.revision + 1,
          updatedAt: nowIso,
        };
        const saved = ctx.tx.repo(rentalDepositRepo).put(row.id, next, { expectedRevision: row.revision });
        if (!saved.ok) return saved;
        ctx.emit(rentalDepositFundedEvent, {
          aggregate: { type: 'rental_deposit', id: row.id },
          revision: saved.value.revision,
          payload: {
            depositId: row.id,
            reservationId: next.reservationId,
            ownerId: next.ownerId,
            renterId: next.renterId,
            amount: next.amount,
            proof: 'acknowledged',
          },
        });
        return ok(undefined);
      }

      if (ref.type === 'rental_deposit_release' && row.data.state === 'release_pending') {
        const releaseAmt = row.data.releaseAmount ?? row.data.amount;
        if (env.payload.amount && !moneyWiresEqual(env.payload.amount, releaseAmt)) return ok(undefined);
        const retainedAmt = row.data.retainedAmount ?? zeroMoney(row.data.amount.currency);
        const retMinor = moneyWireToBigInt(retainedAmt);
        const outcome: 'released_full' | 'released_partial' =
          retMinor.ok && retMinor.value > 0n ? 'released_partial' : 'released_full';
        const next: DepositTerms = {
          ...row.data,
          state: 'released',
          releaseProof: 'acknowledged',
          releaseAmount: releaseAmt,
          retainedAmount: retainedAmt,
          outcome,
          ...(env.payload.claimId ? { releaseClaimId: env.payload.claimId } : {}),
          revision: row.revision + 1,
          updatedAt: nowIso,
        };
        const saved = ctx.tx.repo(rentalDepositRepo).put(row.id, next, { expectedRevision: row.revision });
        if (!saved.ok) return saved;
        ctx.emit(rentalDepositReleasedEvent, {
          aggregate: { type: 'rental_deposit', id: row.id },
          revision: saved.value.revision,
          payload: {
            depositId: row.id,
            reservationId: next.reservationId,
            ownerId: next.ownerId,
            renterId: next.renterId,
            outcome,
            releasedAmount: releaseAmt,
            retainedAmount: retainedAmt,
            ...(next.forfeit?.damageClaimId ? { damageClaimId: next.forfeit.damageClaimId } : {}),
          },
        });
        return ok(undefined);
      }
      return ok(undefined);
    },
  });

  const onPaymentFinalized = defineSubscriber({
    name: 'rentals.deposits.on_payment_finalized',
    module: DEPOSITS_MODULE,
    events: [paymentFinalizedView],
    handler(ctx, env) {
      // Proof label only — NEVER moves state without payee-signed payment_ack (T26)!
      const ref = env.payload.contextRef;
      if (ref.type !== 'rental_deposit' && ref.type !== 'rental_deposit_release') return ok(undefined);
      const row = ctx.tx.repo(rentalDepositRepo).get(ref.id);
      if (!row) return ok(undefined);
      const patch =
        ref.type === 'rental_deposit'
          ? { fundingProof: 'final' as const }
          : { releaseProof: 'final' as const };
      const saved = ctx.tx.repo(rentalDepositRepo).put(
        row.id,
        { ...row.data, ...patch, revision: row.revision + 1, updatedAt: ctx.clock.iso() },
        { expectedRevision: row.revision },
      );
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onPaymentExpired = defineSubscriber({
    name: 'rentals.deposits.on_payment_expired',
    module: DEPOSITS_MODULE,
    events: [paymentExpiredView],
    handler(ctx, env) {
      const ref = env.payload.contextRef;
      if (ref.type !== 'rental_deposit' && ref.type !== 'rental_deposit_release') return ok(undefined);
      const row = ctx.tx.repo(rentalDepositRepo).get(ref.id);
      if (!row) return ok(undefined);
      const patch =
        ref.type === 'rental_deposit'
          ? { fundingProof: 'expired' as const }
          : { releaseProof: 'expired' as const };
      const saved = ctx.tx.repo(rentalDepositRepo).put(
        row.id,
        { ...row.data, ...patch, revision: row.revision + 1, updatedAt: ctx.clock.iso() },
        { expectedRevision: row.revision },
      );
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onDisputeOpened = defineSubscriber({
    name: 'rentals.deposits.on_dispute_opened',
    module: DEPOSITS_MODULE,
    events: [disputeOpenedEvent],
    handler(ctx, env) {
      if (env.payload.contextRef.type !== 'rental_deposit') return ok(undefined);
      const row = ctx.tx.repo(rentalDepositRepo).get(env.payload.contextRef.id);
      if (!row || row.data.state !== 'escalated_pending') return ok(undefined);
      const saved = ctx.tx.repo(rentalDepositRepo).put(
        row.id,
        {
          ...row.data,
          disputeCaseId: env.payload.caseId,
          state: 'disputed',
          revision: row.revision + 1,
          updatedAt: ctx.clock.iso(),
        },
        { expectedRevision: row.revision },
      );
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onDisputeResolved = defineSubscriber({
    name: 'rentals.deposits.on_dispute_resolved',
    module: DEPOSITS_MODULE,
    events: [disputeResolvedEvent],
    handler(ctx, env) {
      if (env.payload.contextRef.type !== 'rental_deposit') return ok(undefined);
      const row = ctx.tx.repo(rentalDepositRepo).get(env.payload.contextRef.id);
      if (!row || row.data.state !== 'disputed') return ok(undefined);
      const nowIso = ctx.clock.iso();
      const { resolution, advisoryRefund, acceptedBy } = env.payload;
      const bothAccepted =
        acceptedBy.includes(row.data.ownerId) && acceptedBy.includes(row.data.renterId);

      // Explicit outcome mapping per F05.S01.M02 spec (silence / mediator-only never forfeits!).
      if ((resolution === 'refund_claimed' || resolution === 'return_agreed') && bothAccepted) {
        let releaseAmt: MoneyWire = row.data.amount;
        if (advisoryRefund && advisoryRefund.currency === row.data.amount.currency) {
          const advMinor = moneyWireToBigInt(advisoryRefund);
          const fundedMinor = moneyWireToBigInt(row.data.amount);
          if (advMinor.ok && fundedMinor.ok) {
            const clamped = advMinor.value < fundedMinor.value ? advMinor.value : fundedMinor.value;
            const wired = moneyWireFromBigInt(clamped < 0n ? 0n : clamped, row.data.amount.currency);
            if (wired.ok) releaseAmt = wired.value;
          }
        }
        const retained = subMoneyWires(row.data.amount, releaseAmt);
        const retainedAmt = retained.ok ? retained.value : zeroMoney(row.data.amount.currency);
        const relMinor = moneyWireToBigInt(releaseAmt);

        if (relMinor.ok && relMinor.value === 0n) {
          const saved = ctx.tx.repo(rentalDepositRepo).put(
            row.id,
            {
              ...row.data,
              disputeResolution: resolution,
              releaseAmount: zeroMoney(row.data.amount.currency),
              retainedAmount: row.data.amount,
              outcome: 'retained_full',
              state: 'forfeited',
              revision: row.revision + 1,
              updatedAt: nowIso,
            },
            { expectedRevision: row.revision },
          );
          if (!saved.ok) return saved;
          ctx.emit(rentalDepositReleasedEvent, {
            aggregate: { type: 'rental_deposit', id: row.id },
            revision: saved.value.revision,
            payload: {
              depositId: row.id,
              reservationId: row.data.reservationId,
              ownerId: row.data.ownerId,
              renterId: row.data.renterId,
              outcome: 'retained_full',
              releasedAmount: zeroMoney(row.data.amount.currency),
              retainedAmount: row.data.amount,
            },
          });
          return ok(undefined);
        }

        const saved = ctx.tx.repo(rentalDepositRepo).put(
          row.id,
          {
            ...row.data,
            disputeResolution: resolution,
            releaseAmount: releaseAmt,
            retainedAmount: retainedAmt,
            state: 'release_pending',
            revision: row.revision + 1,
            updatedAt: nowIso,
          },
          { expectedRevision: row.revision },
        );
        return saved.ok ? ok(undefined) : saved;
      }

      // no_fault_close, enforcement_referral, lapsed, or not both-accepted -> funded with decisionOverdue!
      const saved = ctx.tx.repo(rentalDepositRepo).put(
        row.id,
        {
          ...row.data,
          disputeResolution: resolution,
          decisionOverdue: true,
          state: 'funded',
          revision: row.revision + 1,
          updatedAt: nowIso,
        },
        { expectedRevision: row.revision },
      );
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onDisputeWithdrawn = defineSubscriber({
    name: 'rentals.deposits.on_dispute_withdrawn',
    module: DEPOSITS_MODULE,
    events: [disputeWithdrawnEvent],
    handler(ctx, env) {
      if (env.payload.contextRef.type !== 'rental_deposit') return ok(undefined);
      const row = ctx.tx.repo(rentalDepositRepo).get(env.payload.contextRef.id);
      if (!row || row.data.state !== 'disputed') return ok(undefined);
      const restore =
        row.data.disputedFrom === 'release_pending'
          ? 'release_pending'
          : row.data.disputedFrom === 'forfeit_claimed'
            ? 'forfeit_claimed'
            : 'funded';
      const saved = ctx.tx.repo(rentalDepositRepo).put(
        row.id,
        {
          ...row.data,
          state: restore,
          revision: row.revision + 1,
          updatedAt: ctx.clock.iso(),
        },
        { expectedRevision: row.revision },
      );
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onReservationCancelled = defineSubscriber({
    name: 'rentals.deposits.on_reservation_cancelled',
    module: DEPOSITS_MODULE,
    events: [rentalReservationCancelledEvent],
    handler(ctx, env) {
      const live = findLiveDepositForReservation(ctx.tx, env.payload.reservationId);
      if (!live) return ok(undefined);
      const nowIso = ctx.clock.iso();
      if (live.data.state === 'proposed') {
        const saved = ctx.tx.repo(rentalDepositRepo).put(
          live.id,
          { ...live.data, state: 'expired', revision: live.revision + 1, updatedAt: nowIso },
          { expectedRevision: live.revision },
        );
        return saved.ok ? ok(undefined) : saved;
      }
      if (live.data.state === 'agreed') {
        const zero = zeroMoney(live.data.amount.currency);
        const saved = ctx.tx.repo(rentalDepositRepo).put(
          live.id,
          { ...live.data, state: 'expired', outcome: 'not_funded', revision: live.revision + 1, updatedAt: nowIso },
          { expectedRevision: live.revision },
        );
        if (!saved.ok) return saved;
        ctx.emit(rentalDepositReleasedEvent, {
          aggregate: { type: 'rental_deposit', id: live.id },
          revision: saved.value.revision,
          payload: {
            depositId: live.id,
            reservationId: live.data.reservationId,
            ownerId: live.data.ownerId,
            renterId: live.data.renterId,
            outcome: 'not_funded',
            releasedAmount: zero,
            retainedAmount: zero,
          },
        });
        return ok(undefined);
      }
      if (live.data.state === 'funded') {
        const saved = ctx.tx.repo(rentalDepositRepo).put(
          live.id,
          {
            ...live.data,
            state: 'release_pending',
            releaseAmount: live.data.amount,
            retainedAmount: zeroMoney(live.data.amount.currency),
            revision: live.revision + 1,
            updatedAt: nowIso,
          },
          { expectedRevision: live.revision },
        );
        return saved.ok ? ok(undefined) : saved;
      }
      return ok(undefined);
    },
  });

  const onReturnAttested = defineSubscriber({
    name: 'rentals.deposits.on_return_attested',
    module: DEPOSITS_MODULE,
    events: [returnAttestedView],
    handler(ctx, env) {
      const live = findLiveDepositForReservation(ctx.tx, env.payload.reservationId);
      if (!live) return ok(undefined);
      const decisionDueAt = new Date(parseIso(env.payload.attestedAtClaim) + SOFT_DECISION_CLOCK_MS).toISOString();
      const saved = ctx.tx.repo(rentalDepositRepo).put(
        live.id,
        {
          ...live.data,
          returnAttestedAtClaim: env.payload.attestedAtClaim,
          decisionDueAt,
          revision: live.revision + 1,
          updatedAt: ctx.clock.iso(),
        },
        { expectedRevision: live.revision },
      );
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onRentalOverdue = defineSubscriber({
    name: 'rentals.deposits.on_rental_overdue',
    module: DEPOSITS_MODULE,
    events: [rentalOverdueView],
    handler(ctx, env) {
      const live = findLiveDepositForReservation(ctx.tx, env.payload.reservationId);
      if (!live || live.data.overdueSince) return ok(undefined);
      const saved = ctx.tx.repo(rentalDepositRepo).put(
        live.id,
        {
          ...live.data,
          overdueSince: env.payload.detectedAt,
          revision: live.revision + 1,
          updatedAt: ctx.clock.iso(),
        },
        { expectedRevision: live.revision },
      );
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onDamageClaimed = defineSubscriber({
    name: 'rentals.deposits.on_damage_claimed',
    module: DEPOSITS_MODULE,
    events: [damageClaimedView],
    handler(ctx, env) {
      const live = findLiveDepositForReservation(ctx.tx, env.payload.reservationId);
      if (!live) return ok(undefined);
      if (live.data.damageClaims.some((c) => c.claimId === env.payload.claimId)) return ok(undefined);
      const nextClaims = [...live.data.damageClaims, { claimId: env.payload.claimId, kind: env.payload.kind }].slice(0, 3);
      const saved = ctx.tx.repo(rentalDepositRepo).put(
        live.id,
        { ...live.data, damageClaims: nextClaims, revision: live.revision + 1, updatedAt: ctx.clock.iso() },
        { expectedRevision: live.revision },
      );
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onDamageResolved = defineSubscriber({
    name: 'rentals.deposits.on_damage_resolved',
    module: DEPOSITS_MODULE,
    events: [damageResolvedView],
    handler(ctx, env) {
      const live = findLiveDepositForReservation(ctx.tx, env.payload.reservationId);
      if (!live) return ok(undefined);
      const nowIso = ctx.clock.iso();
      let found = false;
      const updated = live.data.damageClaims.map((c) => {
        if (c.claimId !== env.payload.claimId) return c;
        found = true;
        return {
          ...c,
          resolvedAt: nowIso,
          outcome: env.payload.outcome,
          ...(env.payload.agreedAmount ? { agreedAmount: env.payload.agreedAmount } : {}),
        };
      });
      if (!found && updated.length < 3) {
        updated.push({
          claimId: env.payload.claimId,
          kind: env.payload.kind,
          resolvedAt: nowIso,
          outcome: env.payload.outcome,
          ...(env.payload.agreedAmount ? { agreedAmount: env.payload.agreedAmount } : {}),
        });
      }
      const saved = ctx.tx.repo(rentalDepositRepo).put(
        live.id,
        { ...live.data, damageClaims: updated, revision: live.revision + 1, updatedAt: nowIso },
        { expectedRevision: live.revision },
      );
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onConsentRevoked = defineSubscriber({
    name: 'rentals.deposits.on_consent_revoked',
    module: DEPOSITS_MODULE,
    events: [consentRevokedView],
    async handler(ctx, env) {
      if (env.payload.subjectType !== 'rentals_deposit') return ok(undefined);
      const row = ctx.tx.repo(rentalDepositRepo).get(env.payload.subjectRef);
      if (!row || !row.data.agreementCid) return ok(undefined);
      if (row.data.agreementRevocationId === env.payload.revocationId) return ok(undefined);
      if (!env.payload.revokedIds.includes(row.data.agreementCid)) return ok(undefined);

      let verifiedRevoked = false;
      if (options.consentPort) {
        const res = await options.consentPort.verify(ctx.tx, {
          consentCid: row.data.agreementCid,
          signerId: row.data.renterId,
          subjectType: 'rentals_deposit',
          subjectRef: row.id,
          subjectRevisionHash: computeObjectCid({ depositId: row.id, termsCid: row.data.termsCid }),
          statementKey: DEPOSIT_AGREE_CONSENT_KEY,
        });
        if (res.ok && (res.value.status === 'revoked' || res.value.status === 'conflicted')) {
          verifiedRevoked = true;
        }
      }
      if (!verifiedRevoked) return ok(undefined);

      const nowIso = ctx.clock.iso();
      // Agreed freezes; funded or later records the revocation as evidence without changing state!
      const next: DepositTerms =
        row.data.state === 'agreed'
          ? {
              ...row.data,
              agreementRevocationId: env.payload.revocationId,
              state: 'frozen',
              frozenFrom: 'agreed',
              frozenAt: nowIso,
              frozenForkParty: 'renter',
              revision: row.revision + 1,
              updatedAt: nowIso,
            }
          : {
              ...row.data,
              agreementRevocationId: env.payload.revocationId,
              revision: row.revision + 1,
              updatedAt: nowIso,
            };
      const saved = ctx.tx.repo(rentalDepositRepo).put(row.id, next, { expectedRevision: row.revision });
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onDealCancelled = defineSubscriber({
    name: 'rentals.deposits.on_deal_cancelled',
    module: DEPOSITS_MODULE,
    events: [dealCancelledView],
    handler(_ctx, _env) {
      return ok(undefined);
    },
  });

  const onBlockAdded = defineSubscriber({
    name: 'rentals.deposits.on_block_added',
    module: DEPOSITS_MODULE,
    events: [blockAddedView],
    handler(ctx, env) {
      const { blockerDid, blockedDid } = env.payload;
      const all = ctx.tx.repo(rentalDepositRepo).query({ limit: 500 });
      if (!all.ok) return all;
      for (const row of all.value.items) {
        const match =
          (row.data.ownerId === blockerDid && row.data.renterId === blockedDid) ||
          (row.data.ownerId === blockedDid && row.data.renterId === blockerDid);
        if (!match) continue;
        // Never strand a deposit on block — only suppress notifications!
        const saved = ctx.tx.repo(rentalDepositRepo).put(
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
    name: 'rentals.deposits.on_privacy_deletion',
    module: DEPOSITS_MODULE,
    events: [privacyDeletionCompletedView],
    handler(ctx, env) {
      const { deletedDid, pseudonymDid } = env.payload;
      const all = ctx.tx.repo(rentalDepositRepo).query({ limit: 500 });
      if (!all.ok) return all;
      for (const row of all.value.items) {
        if (row.data.ownerId !== deletedDid && row.data.renterId !== deletedDid) continue;
        const saved = ctx.tx.repo(rentalDepositRepo).put(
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
    depositPropose,
    depositAgree,
    depositWithdraw,
    depositAttestRelease,
    depositClaimForfeit,
    depositRespondForfeit,
    depositDispute,
    depositRenegotiate,
    depositReceive,
  ] as const;

  const queries = [depositGet, depositGetForReservation] as const;

  const subscribers = [
    onPaymentClaimed,
    onPaymentAcknowledged,
    onPaymentFinalized,
    onPaymentExpired,
    onDealCancelled,
    onDisputeOpened,
    onDisputeResolved,
    onDisputeWithdrawn,
    onConsentRevoked,
    onReservationCancelled,
    onReturnAttested,
    onRentalOverdue,
    onDamageClaimed,
    onDamageResolved,
    onBlockAdded,
    onPrivacyDeletion,
  ] as const;

  const all: readonly AnyDefinition[] = [...commands, ...queries, ...subscribers];
  return {
    commands,
    queries,
    subscribers,
    all,
    contextTermsPort: createDepositsContextTermsPort(),
  };
}
