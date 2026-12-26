import {
  appError,
  defineCommand,
  defineEvent,
  defineQuery,
  defineRepo,
  defineSubscriber,
  err,
  ok,
  timestamp,
  uuidv7,
  z,
  type Actor,
  type AppError,
  type CommandContext,
  type ConsumerContext,
  type ReadScope,
  type Result,
  type WriteScope,
} from '@classrup/kernel';
import {
  DEAL_CANCEL_SCHEMA,
  DEAL_COMPLETION_EXPORT_FORMAT,
  DEAL_COMPLETION_SCHEMA,
  DEAL_SCHEMA,
  NONCUSTODIAL_MODULE,
  PAYMENT_ACK_SCHEMA,
  PAYMENT_CLAIM_SCHEMA,
  PAYMENT_DISPUTE_SCHEMA,
  POSITIVE_MONEY_38_RE,
  UUID_ANY_RE,
  cancelModeSchema,
  cancelReasonSchema,
  claimMayMove,
  claimStatusMachine,
  claimStatusSchema,
  cleanPlainText,
  codePointLen,
  computeCompletionCid,
  computeDealCid,
  contextRefSchema,
  dealObligationSchema,
  dealPartySchema,
  dealRecipientSchema,
  dealRecordSchema,
  dealStatusSchema,
  deriveDealId,
  deriveDealStream,
  disputeClaimReasonSchema,
  failureReasonSchema,
  formatClaimLabel,
  formatDealLabel,
  moneyWireSchema,
  noncustodialErrors,
  paymentClaimRecordSchema,
  paymentMethodSchema,
  registerNoncustodialClassifications,
  unilateralCancelReasonSchema,
  type CancelReason,
  type ClaimStatus,
  type CompletionExportProof,
  type Deal,
  type DealContextRef,
  type DealObligation,
  type DealParty,
  type DealRecipient,
  type PaymentClaim,
  type PeerSyncState,
  type StoredStatementEnvelope,
  type UnilateralCancelReason,
  toContractClaim,
} from './schema.ts';
import { assertSameCurrency } from '../../valuation/precision/index.ts';
import { looksLikeSecretTxRef } from './secret-text.ts';
import type { ChainCheck } from '../crypto/index.ts';
import { chainCheckMatchesClaim } from './chain-check.ts';
import {
  checkListingFeeInvariants,
  createQuarantineState,
  ingestStatement,
  isContextTypeSupported,
  recordChainPosition,
  validateDealPartiesAndObligations,
  validateObligationCurrencies,
  type IngestHooks,
} from './ingest.ts';
import type {
  DealPort,
  NoncustodialOptions,
  StatementHandlerPort,
} from './types.ts';

export * from './schema.ts';
export * from './types.ts';
export * from './chain-check.ts';
export * from './secret-text.ts';

registerNoncustodialClassifications();

const MODULE = 'F09.S01.M01' as const;
const DAY_MS = 86_400_000;
export const CLAIM_EXPIRY_MS = 14 * DAY_MS;
export const DISPUTED_DEAL_GRACE_MS = 30 * DAY_MS;
const RET_EVIDENCE_MS = 730 * DAY_MS;
export const HOLD_TTL_MS = DAY_MS;
const BUFFER_TTL_MS = DAY_MS;

const EXPIRE_ELIGIBLE_CLAIM_STATUSES = new Set<ClaimStatus>([
  'claimed',
  'disputed',
  'pending_confirmation',
  'confirmed',
  'reorged',
]);

const TERMINAL_CLAIM_STATUSES = new Set<ClaimStatus>(['acknowledged', 'final', 'failed', 'expired']);

/** PS-068-03.R03: how long a reorged transaction may stay missing before the claim fails. */
const REORG_GRACE_MS: Readonly<Record<string, number>> = {
  'bitcoin-mainnet': 24 * 60 * 60 * 1000,
  'ethereum-mainnet': 6 * 60 * 60 * 1000,
};

const PEER_SYNC_RANK: Record<PeerSyncState, number> = {
  local_committed: 0,
  prepared: 1,
  transport_acknowledged: 2,
  peer_accepted: 3,
};

export const dealRepo = defineRepo({
  type: 'commerce.deal',
  schema: dealRecordSchema,
  indexes: {
    context: (d) => `${d.contextRef.type}:${d.contextRef.id}:${d.contextCid}`,
    status: (d) => d.status,
    expires: (d) => (d.status === 'open' || d.status === 'disputed' ? d.expiresAt : null),
  },
});

export const paymentClaimRepo = defineRepo({
  type: 'commerce.payment_claim',
  schema: paymentClaimRecordSchema,
  indexes: {
    dealId: (d) => d.dealId,
    obligation: (d) => `${d.dealId}:${d.obligationId}`,
    status: (d) => d.status,
    // A held claim lives 24 h, not 14 days, so its key is moved back to reach the sweep's cutoff that much sooner.
    expiring: (d) => {
      if (!EXPIRE_ELIGIBLE_CLAIM_STATUSES.has(d.status) || d.ackCid) return null;
      return d.sendHold ? new Date(Date.parse(d.receivedAt) - (CLAIM_EXPIRY_MS - HOLD_TTL_MS)).toISOString() : d.lastProgressAt;
    },
  },
});

/** A final crypto observation still awaiting the payee: the expiry sweep keeps the Deal until it is acknowledged. */
const awaitsPayee = (claim: PaymentClaim) => claim.method === 'crypto' && claim.status === 'final' && !claim.ackCid;
/** When the expiry sweep takes an open or disputed Deal; a disputed one gets its grace on top. */
const expiryDueAt = (deal: Deal) => Date.parse(deal.expiresAt) + (deal.status === 'disputed' ? DISPUTED_DEAL_GRACE_MS : 0);

/**
 * How long the expiry sweep still leaves a Deal open (Infinity while a final crypto observation awaits the payee), for
 * holds that must live as long as it does. Undefined once it is cancelled, completed, expired or due to expire.
 */
export function dealLiveUntil(tx: ReadScope, dealId: string, nowMs: number): number | undefined {
  const deal = tx.repo(dealRepo).get(dealId)?.data;
  if (!deal || (deal.status !== 'open' && deal.status !== 'disputed')) return undefined;
  let cursor: string | undefined;
  do {
    const page = tx.repo(paymentClaimRepo).query({ where: { dealId }, limit: 500, ...(cursor ? { cursor } : {}) });
    if (!page.ok) throw new Error('invalid claim query');
    if (page.value.items.some((row) => awaitsPayee(row.data))) return Infinity;
    cursor = page.value.nextCursor;
  } while (cursor);
  return expiryDueAt(deal) > nowMs ? expiryDueAt(deal) : undefined;
}

export const dealOpenedEvent = defineEvent(
  'commerce.deal.opened',
  1,
  'P2',
  z.strictObject({
    dealId: z.string().regex(UUID_ANY_RE),
    contextRef: contextRefSchema,
    contextCid: z.string().min(1).max(200),
    dealCid: z.string().min(1).max(200),
    parties: z.array(dealPartySchema).min(2).max(20),
    obligationCount: z.int().min(1).max(10),
    expiresAt: timestamp(),
    openedById: z.string().min(1).max(200).optional(),
    counterpartyId: z.string().min(1).max(200).optional(),
  }),
);

export const paymentClaimedEvent = defineEvent(
  'commerce.payment.claimed',
  1,
  'P2',
  z.strictObject({
    claimId: uuidv7(),
    dealId: z.string().regex(UUID_ANY_RE),
    contextRef: contextRefSchema,
    obligationId: z.string().min(1).max(64),
    method: paymentMethodSchema,
    amount: moneyWireSchema,
    payerId: z.string().min(1).max(200),
    payeeId: z.string().min(1).max(200),
    parties: z.array(dealPartySchema).min(2).max(20),
    txRef: z.string().max(140).optional(),
    cryptoRequestId: z.string().regex(UUID_ANY_RE).optional(),
    methodRef: z.union([
      z.strictObject({ termsCid: z.string().min(1).max(200) }),
      z.strictObject({ requestId: z.string().regex(UUID_ANY_RE), requestCid: z.string().min(1).max(200) }),
    ]).optional(),
  }),
);

export const paymentAcknowledgedEvent = defineEvent(
  'commerce.payment.acknowledged',
  1,
  'P2',
  z.strictObject({
    claimId: uuidv7(),
    dealId: z.string().regex(UUID_ANY_RE),
    contextRef: contextRefSchema,
    obligationId: z.string().min(1).max(64),
    method: paymentMethodSchema,
    payerId: z.string().min(1).max(200),
    payeeId: z.string().min(1).max(200),
    acknowledgedBy: z.string().min(1).max(200),
    parties: z.array(dealPartySchema).min(2).max(20),
    verificationSource: z.enum(['counterparty', 'chain']),
    ackCid: z.string().min(1).max(200),
  }),
);

export const paymentDisputedEvent = defineEvent(
  'commerce.payment.disputed',
  1,
  'P2',
  z.strictObject({
    claimId: uuidv7(),
    dealId: z.string().regex(UUID_ANY_RE),
    contextRef: contextRefSchema,
    obligationId: z.string().min(1).max(64),
    payerId: z.string().min(1).max(200),
    payeeId: z.string().min(1).max(200),
    actorId: z.string().min(1).max(200),
    partyIds: z.array(z.string().min(1).max(200)).min(2).max(20),
    parties: z.array(dealPartySchema).min(2).max(20),
    reason: disputeClaimReasonSchema,
  }),
);

export const paymentExpiredEvent = defineEvent(
  'commerce.payment.expired',
  1,
  'P2',
  z.strictObject({
    claimId: uuidv7(),
    dealId: z.string().regex(UUID_ANY_RE),
    contextRef: contextRefSchema,
    obligationId: z.string().min(1).max(64),
    payerId: z.string().min(1).max(200),
    payeeId: z.string().min(1).max(200),
    parties: z.array(dealPartySchema).min(2).max(20),
    lastStatus: claimStatusSchema,
  }),
);

export const dealCompletedEvent = defineEvent(
  'commerce.deal.completed',
  1,
  'P2',
  z.strictObject({
    dealId: z.string().regex(UUID_ANY_RE),
    contextRef: contextRefSchema,
    contextId: z.string().regex(UUID_ANY_RE),
    completionCid: z.string().min(1).max(200),
    parties: z.array(dealPartySchema).min(2).max(20),
    completedAt: timestamp(),
  }),
);

export const dealCancelledEvent = defineEvent(
  'commerce.deal.cancelled',
  1,
  'P2',
  z.strictObject({
    dealId: z.string().regex(UUID_ANY_RE),
    contextRef: contextRefSchema,
    contextCid: z.string().min(1).max(200),
    parties: z.array(dealPartySchema).min(2).max(20),
    mode: cancelModeSchema,
    reason: cancelReasonSchema,
    byDid: z.string().min(1).max(200).optional(),
  }),
);

// Inbound consumed event views (10)
const confirmingEventView = defineEvent('commerce.payment.confirming', 1, 'P2', z.object({
  claimId: uuidv7(),
  chainId: z.string().min(1).max(64).optional(),
  confirmations: z.int().min(0).optional(),
  requiredConfirmations: z.int().min(1).optional(),
  finalityPolicy: z.string().min(1).max(64).optional(),
  verifierVersion: z.string().max(256).optional(),
}));
const confirmedEventView = defineEvent('commerce.payment.confirmed', 1, 'P2', z.object({
  claimId: uuidv7(),
  chainId: z.string().min(1).max(64).optional(),
  confirmations: z.int().min(0).optional(),
  requiredConfirmations: z.int().min(1).optional(),
  finalityPolicy: z.string().min(1).max(64).optional(),
  verifierVersion: z.string().max(256).optional(),
}));
const finalizedEventView = defineEvent('commerce.payment.finalized', 1, 'P2', z.object({
  claimId: uuidv7(),
  chainId: z.string().min(1).max(64).optional(),
  confirmations: z.int().min(0).optional(),
  requiredConfirmations: z.int().min(1).optional(),
  finalityPolicy: z.string().min(1).max(64).optional(),
  verifierVersion: z.string().max(256).optional(),
}));
const reorgedEventView = defineEvent('commerce.payment.reorged', 1, 'P2', z.object({
  claimId: uuidv7(),
  chainId: z.string().min(1).max(64).optional(),
}));
const failedEventView = defineEvent('commerce.payment.failed', 1, 'P2', z.object({
  claimId: uuidv7(),
  reason: failureReasonSchema,
}));
const disputeOpenedView = defineEvent('commerce.dispute.opened', 1, 'P2', z.object({
  caseId: z.string().min(1).max(128),
  dealId: z.string().regex(UUID_ANY_RE).optional(),
  claimId: uuidv7().optional(),
  contextRef: z.object({ type: z.string().max(256), id: z.string().max(512) }).optional(),
}));
const disputeResolvedView = defineEvent('commerce.dispute.resolved', 1, 'P2', z.object({
  caseId: z.string().min(1).max(128),
  dealId: z.string().regex(UUID_ANY_RE).optional(),
  claimId: uuidv7().optional(),
  outcome: z.string().max(256).optional(),
}));
const disputeWithdrawnView = defineEvent('commerce.dispute.withdrawn', 1, 'P2', z.object({
  caseId: z.string().min(1).max(128),
  dealId: z.string().regex(UUID_ANY_RE).optional(),
  claimId: uuidv7().optional(),
}));
const deletionCompletedView = defineEvent('privacy.deletion.completed', 1, 'P1', z.object({
  principalDid: z.string().min(1).max(200),
  pseudonym: z.string().min(1).max(200),
}));
const inventoryConflictView = defineEvent('bazaar.inventory.conflict_detected', 1, 'P2', z.object({
  linkedDealIds: z.array(z.string().regex(UUID_ANY_RE)).max(50),
  holdIds: z.array(z.string().min(1).max(128)).max(50).optional(),
}));

export function noncustodialDefinitions(options: NoncustodialOptions) {
  const vaultId = uuidv7().parse(options.vaultId);
  const qState = createQuarantineState();
  const localClaimDayWindow: number[] = [];

  const handlerMap = new Map<string, StatementHandlerPort>();
  for (const h of options.statementHandlers ?? []) {
    for (const t of h.types) handlerMap.set(t, h);
  }

  const dealsCounter = options.metrics?.counter({
    name: 'classrup_commerce_deals_total',
    help: 'Deal lifecycle outcomes.',
    labels: ['module', 'outcome'],
  });
  const claimsCounter = options.metrics?.counter({
    name: 'classrup_commerce_claims_total',
    help: 'Payment claim counts.',
    labels: ['module', 'outcome'],
  });
  const statementsCounter = options.metrics?.counter({
    name: 'classrup_commerce_statements_total',
    help: 'Ingest statement outcomes.',
    labels: ['module', 'outcome'],
  });
  const quarantineEntriesGauge = options.metrics?.gauge({
    name: 'classrup_commerce_quarantine_entries',
    help: 'Current statement quarantine entry count.',
    labels: ['module'],
  });
  const quarantineBytesGauge = options.metrics?.gauge({
    name: 'classrup_commerce_quarantine_bytes',
    help: 'Current statement quarantine byte size.',
    labels: ['module'],
  });

  const localUserId = (ctx: { readonly actor: Actor; readonly tenantId: string }): string | undefined =>
    ctx.actor.kind === 'user' && ctx.actor.id === options.localPrincipal() && ctx.tenantId === vaultId
      ? ctx.actor.id
      : undefined;
  const isLocalUnlocked = (ctx: { readonly actor: Actor; readonly tenantId: string }): boolean =>
    localUserId(ctx) !== undefined;

  function findDeal(tx: ReadScope, dealId: string): Deal | undefined {
    return tx.repo(dealRepo).get(dealId)?.data;
  }

  function putDeal(tx: WriteScope, deal: Deal, expectedRevision: number): Result<Deal, AppError> {
    const saved = tx.repo(dealRepo).put(deal.id, deal, { expectedRevision });
    if (saved.ok) {
      for (const p of deal.parties) qState.knownPartyDids.add(p.did);
      return ok(saved.value.data);
    }
    return saved;
  }

  function findClaim(tx: ReadScope, claimId: string): { data: PaymentClaim; revision: number } | undefined {
    const r = tx.repo(paymentClaimRepo).get(claimId);
    return r ? { data: r.data, revision: r.revision } : undefined;
  }

  function findClaimsForDeal(tx: ReadScope, dealId: string): PaymentClaim[] {
    const out: PaymentClaim[] = [];
    let cursor: string | undefined;
    do {
      const page = tx.repo(paymentClaimRepo).query({ where: { dealId }, limit: 500, ...(cursor ? { cursor } : {}) });
      if (!page.ok) break;
      for (const r of page.value.items) out.push(r.data);
      cursor = page.value.nextCursor;
    } while (cursor);
    return out;
  }

  function putClaim(tx: WriteScope, claim: PaymentClaim, expectedRevision: number): Result<PaymentClaim, AppError> {
    // PS-069-03.R01: every write goes through the declared machine.
    const from = tx.repo(paymentClaimRepo).get(claim.id)?.data.status;
    if (from === undefined ? claim.status !== claimStatusMachine.initial : !claimMayMove(from, claim.status)) {
      return err(appError('CONFLICT_STATE', { params: { reason: 'claim_transition' } }));
    }
    const saved = tx.repo(paymentClaimRepo).put(claim.id, claim, { expectedRevision });
    return saved.ok ? ok(saved.value.data) : saved;
  }

  function findAnyKnownPartyDeal(_tx: ReadScope, did: string): boolean {
    return qState.knownPartyDids.has(did);
  }

  function publishStatement(
    tx: WriteScope,
    deal: Deal,
    type: string,
    body: unknown,
  ): Result<{ readonly cid: string; readonly seq: number; readonly prev: string | null; readonly envelope: StoredStatementEnvelope }, AppError> {
    const stream = deriveDealStream(deal.id);
    const pub = options.statementPublisher.publish(tx, {
      type,
      body,
      audience: 'participants',
      recipients: deal.recipients,
      stream,
      maxCiphertextBytes: 12288,
    });
    if (!pub.ok) return pub;
    if (pub.value.ciphertextBytes > 12288) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'ciphertextBytes', code: 'PAYLOAD_TOO_LARGE' }] }));
    }
    recordChainPosition(qState, pub.value.envelope, stream);
    return ok({
      cid: pub.value.cid,
      seq: pub.value.seq,
      prev: pub.value.prev,
      envelope: pub.value.envelope,
    });
  }

  /** openedById is the signer of the Deal statement: the local principal here, the sending peer on ingest. */
  function emitDealOpened(ctx: Pick<CommandContext, 'emit'>, deal: Deal, openedById = options.localPrincipal()): void {
    const others = deal.parties.filter((p) => p.did !== openedById);
    ctx.emit(dealOpenedEvent, {
      aggregate: { type: 'commerce.deal', id: deal.id },
      revision: deal.revision,
      payload: {
        dealId: deal.id,
        contextRef: deal.contextRef,
        contextCid: deal.contextCid,
        dealCid: deal.dealCid,
        parties: deal.parties,
        obligationCount: deal.obligations.length,
        expiresAt: deal.expiresAt,
        openedById,
        ...(others.length === 1 ? { counterpartyId: others[0]!.did } : {}),
      },
    });
  }

  function emitDealCancelled(ctx: Pick<CommandContext, 'emit'>, deal: Deal): void {
    ctx.emit(dealCancelledEvent, {
      aggregate: { type: 'commerce.deal', id: deal.id },
      revision: deal.revision,
      payload: {
        dealId: deal.id,
        contextRef: deal.contextRef,
        contextCid: deal.contextCid,
        parties: deal.parties,
        mode: deal.cancellation?.mode ?? 'unilateral',
        reason: deal.cancellation?.reason ?? 'expired',
        ...(deal.cancellation?.byDid ? { byDid: deal.cancellation.byDid } : {}),
      },
    });
  }

  function emitClaimed(ctx: Pick<CommandContext, 'emit'>, claim: PaymentClaim, deal: Deal): void {
    const cryptoReqId = claim.methodRef && 'requestId' in claim.methodRef ? claim.methodRef.requestId : undefined;
    ctx.emit(paymentClaimedEvent, {
      aggregate: { type: 'commerce.payment_claim', id: claim.id },
      revision: claim.revision,
      payload: {
        claimId: claim.id,
        dealId: claim.dealId,
        contextRef: claim.contextRef,
        obligationId: claim.obligationId,
        method: claim.method,
        amount: claim.amount,
        payerId: claim.payerId,
        payeeId: claim.payeeId,
        parties: deal.parties,
        ...(claim.txRef !== undefined ? { txRef: claim.txRef } : {}),
        ...(cryptoReqId !== undefined ? { cryptoRequestId: cryptoReqId } : {}),
        ...(claim.methodRef !== undefined ? { methodRef: claim.methodRef } : {}),
      },
    });
  }

  function emitAcknowledged(
    ctx: Pick<CommandContext, 'emit'>,
    claim: PaymentClaim,
    deal: Deal,
    acknowledgedBy: string,
    source: 'counterparty' | 'chain',
  ): void {
    ctx.emit(paymentAcknowledgedEvent, {
      aggregate: { type: 'commerce.payment_claim', id: claim.id },
      revision: claim.revision,
      payload: {
        claimId: claim.id,
        dealId: claim.dealId,
        contextRef: claim.contextRef,
        obligationId: claim.obligationId,
        method: claim.method,
        payerId: claim.payerId,
        payeeId: claim.payeeId,
        acknowledgedBy,
        parties: deal.parties,
        verificationSource: source,
        ackCid: claim.ackCid!,
      },
    });
  }

  function emitDisputed(
    ctx: Pick<CommandContext, 'emit'>,
    claim: PaymentClaim,
    deal: Deal,
    actorId: string,
    reason: 'not_received' | 'amount_wrong' | 'other',
  ): void {
    ctx.emit(paymentDisputedEvent, {
      aggregate: { type: 'commerce.payment_claim', id: claim.id },
      revision: claim.revision,
      payload: {
        claimId: claim.id,
        dealId: claim.dealId,
        contextRef: claim.contextRef,
        obligationId: claim.obligationId,
        payerId: claim.payerId,
        payeeId: claim.payeeId,
        actorId,
        partyIds: deal.parties.map((p) => p.did),
        parties: deal.parties,
        reason,
      },
    });
  }

  function coveredObligationCount(claims: readonly PaymentClaim[], deal: Deal): number {
    let covered = 0;
    for (const ob of deal.obligations) {
      let sum = 0n;
      for (const c of claims) {
        if (
          c.obligationId === ob.obligationId
          && !c.forkDetected
          && c.ackCid !== undefined
          && (
            ((c.method === 'cash' || c.method === 'external') && c.status === 'acknowledged' && c.verification.source === 'counterparty')
            || (c.method === 'crypto' && c.status === 'final' && c.verification.source === 'chain')
          )
        ) {
          assertSameCurrency(c.amount, ob.amount);
          sum += BigInt(c.amount.amount);
        }
      }
      if (sum >= BigInt(ob.amount.amount)) covered++;
    }
    return covered;
  }

  function evaluateAndCompleteDeal(
    ctx: Pick<CommandContext, 'tx' | 'clock' | 'ids' | 'emit' | 'log'>,
    dealInput: Deal,
  ): Result<Deal, AppError> {
    const latest = findDeal(ctx.tx, dealInput.id) ?? dealInput;
    if (latest.status !== 'open' || latest.frozen || latest.openCaseIds.length > 0) {
      return ok(latest);
    }
    const claims = findClaimsForDeal(ctx.tx, latest.id);
    if (coveredObligationCount(claims, latest) < latest.obligations.length) {
      return ok(latest);
    }
    const localDid = options.localPrincipal();
    const completionBody = { dealId: latest.id, dealCid: latest.dealCid, outcome: 'completed' as const };
    const completionCid = computeCompletionCid(completionBody);
    const pub = publishStatement(ctx.tx, latest, DEAL_COMPLETION_SCHEMA, completionBody);
    if (!pub.ok) return pub;
    const nowIso = ctx.clock.iso();
    const nextEnvs = { ...(latest.completionEnvelopes ?? {}), [localDid]: pub.value.envelope };
    const signedBy = Array.from(new Set([...(latest.completion?.signedBy ?? []), localDid]));
    const completedDeal: Deal = {
      ...latest,
      status: 'completed',
      completion: { completionCid, signedBy, completedAt: nowIso },
      completionEnvelopes: nextEnvs,
      lastActivityAt: nowIso,
      updatedAt: nowIso,
      revision: latest.revision + 1,
    };
    const saved = putDeal(ctx.tx, completedDeal, latest.revision);
    if (!saved.ok) return saved;
    dealsCounter?.inc({ module: MODULE, outcome: 'completed' });
    ctx.emit(dealCompletedEvent, {
      aggregate: { type: 'commerce.deal', id: completedDeal.id },
      revision: completedDeal.revision,
      payload: {
        dealId: completedDeal.id,
        contextRef: completedDeal.contextRef,
        contextId: completedDeal.id,
        completionCid,
        parties: completedDeal.parties,
        completedAt: nowIso,
      },
    });
    return ok(saved.value);
  }

  function signPayeeChainAckAndComplete(
    ctx: Pick<CommandContext, 'tx' | 'clock' | 'ids' | 'emit' | 'log'>,
    claim: PaymentClaim,
    deal: Deal,
  ): Result<PaymentClaim, AppError> {
    const localDid = options.localPrincipal();
    if (claim.payeeId !== localDid || claim.method !== 'crypto' || claim.status !== 'final' || claim.ackCid) {
      return ok(claim);
    }
    if (deal.frozen || claim.forkDetected) {
      return ok(claim);
    }
    const nowIso = ctx.clock.iso();
    const pub = publishStatement(ctx.tx, deal, PAYMENT_ACK_SCHEMA, {
      claimId: claim.id,
      dealId: deal.id,
      method: 'crypto',
      verificationSource: 'chain',
      verification: {
        ...(claim.verification.chainId ? { chainId: claim.verification.chainId } : {}),
        ...(claim.verification.confirmations !== undefined ? { confirmations: claim.verification.confirmations } : {}),
        ...(claim.verification.requiredConfirmations !== undefined ? { requiredConfirmations: claim.verification.requiredConfirmations } : {}),
        ...(claim.verification.finalityPolicy ? { finalityPolicy: claim.verification.finalityPolicy } : {}),
        checkedAt: nowIso,
      },
    });
    if (!pub.ok) return pub;
    const rec = findClaim(ctx.tx, claim.id);
    const rev = rec?.revision ?? claim.revision;
    const updatedClaim: PaymentClaim = {
      ...claim,
      ackCid: pub.value.cid,
      ackEnvelope: pub.value.envelope,
      verification: { ...claim.verification, source: 'chain', checkedAt: nowIso },
      lastProgressAt: nowIso,
      revision: rev + 1,
    };
    const saved = putClaim(ctx.tx, updatedClaim, rev);
    if (!saved.ok) return saved;
    emitAcknowledged(ctx, saved.value, deal, localDid, 'chain');
    const comp = evaluateAndCompleteDeal(ctx, deal);
    if (!comp.ok) return comp;
    return ok(saved.value);
  }

  const hooks: IngestHooks = {
    qState,
    options,
    vaultId,
    findDeal,
    putDeal,
    findClaim,
    findClaimsForDeal,
    putClaim,
    findAnyKnownPartyDeal,
    evaluateAndCompleteDeal,
    emitDealOpened,
    emitDealCancelled,
    emitClaimed,
    emitAcknowledged,
    emitDisputed,
    handlers: handlerMap,
    metrics: {
      dealsCounter,
      claimsCounter,
      statementsCounter,
      quarantineEntriesGauge,
      quarantineBytesGauge,
    },
  };

  function openDealCore(
    ctx: Pick<CommandContext, 'actor' | 'tenantId' | 'tx' | 'clock' | 'ids' | 'emit' | 'log'>,
    input: {
      readonly contextRef: DealContextRef;
      readonly contextCid: string;
      readonly parties: readonly DealParty[];
      readonly obligations: readonly DealObligation[];
      readonly recipients: readonly DealRecipient[];
      readonly expiresInDays?: number;
    },
  ): Result<{ readonly dealId: string; readonly revision: number; readonly dealCid: string; readonly peerSync: Record<string, PeerSyncState> }, AppError> {
    const actorId = localUserId(ctx);
    if (!actorId) return err(appError('FORBIDDEN'));
    if (!isContextTypeSupported(input.contextRef.type, options)) {
      return err(noncustodialErrors.make('COMMERCE_CONTEXT_UNKNOWN'));
    }
    const resolvedCtx = options.contextTerms.resolveContext(input.contextRef, input.contextCid, ctx.tx);
    if (!resolvedCtx.ok) {
      return err(noncustodialErrors.make('COMMERCE_CONTEXT_UNKNOWN'));
    }
    const partyCheck = validateDealPartiesAndObligations(input.parties, input.obligations);
    if (!partyCheck.ok) return err(noncustodialErrors.make('COMMERCE_DEAL_PARTY_INVALID'));
    if (!input.parties.some((p) => p.did === actorId)) {
      return err(appError('FORBIDDEN'));
    }
    const feeCheck = checkListingFeeInvariants(input.contextRef, input.obligations, options);
    if (!feeCheck.ok) return err(noncustodialErrors.make('COMMERCE_DEAL_PARTY_INVALID'));

    const curCheck = validateObligationCurrencies(ctx.tx, input.obligations);
    if (!curCheck.ok) return err(noncustodialErrors.make('COMMERCE_CURRENCY_MISMATCH'));

    const verifyCtx = options.contextTerms.verify(input.contextRef, input.contextCid, input.parties, input.obligations, ctx.tx);
    if (!verifyCtx.ok) return err(noncustodialErrors.make('COMMERCE_DEAL_CONTEXT_CONFLICT'));

    // N7 / N7a block check
    let blockedAnyExempt = false;
    for (const p of input.parties) {
      if (p.did === actorId) continue;
      if (options.blockPort?.isBlockedEither(actorId, p.did)) {
        if (options.contextTerms.blockExempt?.(input.contextRef, input.contextCid, p.did)) {
          blockedAnyExempt = true;
        } else {
          return err(appError('BLOCKED_PARTY'));
        }
      }
    }

    const dealId = deriveDealId(input.contextRef, input.contextCid);
    const dealCid = computeDealCid({
      contextRef: input.contextRef,
      contextCid: input.contextCid,
      parties: input.parties,
      obligations: input.obligations,
    });

    const existing = findDeal(ctx.tx, dealId);
    if (existing) {
      if (existing.dealCid !== dealCid) {
        return err(noncustodialErrors.make('COMMERCE_DEAL_CONTEXT_CONFLICT'));
      }
      return ok({
        dealId,
        revision: existing.revision,
        dealCid,
        peerSync: existing.peerSync,
      });
    }

    const nowMs = ctx.clock.now();
    const nowIso = ctx.clock.iso();
    const expiresAt = new Date(nowMs + (input.expiresInDays ?? 30) * DAY_MS).toISOString();
    const openerRole = options.contextTerms.openerRole?.(input.contextRef.type) ?? 'opener';
    const peerSync: Record<string, PeerSyncState> = {};
    for (const r of input.recipients) peerSync[r.did] = 'prepared';

    const dealDraft: Deal = {
      id: dealId,
      vaultId,
      contextRef: input.contextRef,
      contextCid: input.contextCid,
      parties: [...input.parties],
      recipients: [...input.recipients],
      openerRole,
      obligations: [...input.obligations],
      status: 'open',
      openCaseIds: [],
      disputeFlag: false,
      expiresAt,
      dealCid,
      peerSync,
      cancelSigners: [],
      ...(blockedAnyExempt ? { notificationsSuppressed: true } : {}),
      lastActivityAt: nowIso,
      revision: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const pub = publishStatement(ctx.tx, dealDraft, DEAL_SCHEMA, {
      id: dealId,
      contextRef: input.contextRef,
      contextCid: input.contextCid,
      parties: input.parties,
      obligations: input.obligations,
      dealCid,
      expiresAt,
      openerRole,
      recipients: input.recipients,
    });
    if (!pub.ok) return pub;

    const dealToStore: Deal = { ...dealDraft, dealEnvelope: pub.value.envelope };
    const saved = putDeal(ctx.tx, dealToStore, 0);
    if (!saved.ok) return saved;
    dealsCounter?.inc({ module: MODULE, outcome: 'opened' });
    emitDealOpened(ctx, saved.value);
    return ok({ dealId, revision: 1, dealCid, peerSync });
  }

  function cancelDealCore(
    ctx: Pick<CommandContext, 'actor' | 'tenantId' | 'tx' | 'clock' | 'emit'>,
    input: {
      readonly dealId: string;
      readonly expectedRevision: number;
      readonly mode: 'mutual' | 'unilateral';
      readonly reason?: CancelReason;
    },
  ): Result<{ readonly dealId: string; readonly revision: number; readonly status: string; readonly mode: 'mutual' | 'unilateral'; readonly cancelSigners: readonly string[] }, AppError> {
    const actorId = localUserId(ctx);
    if (!actorId) return err(appError('FORBIDDEN'));
    const rec = ctx.tx.repo(dealRepo).get(input.dealId);
    // ERR-4: to a non-party the Deal is indistinguishable from a missing one, whatever revision it sends.
    if (!rec || !rec.data.parties.some((p) => p.did === actorId)) return err(appError('NOT_FOUND'));
    if (rec.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));
    const deal = rec.data;
    if (deal.status === 'completed' || deal.status === 'cancelled' || deal.status === 'expired') {
      return err(appError('CONFLICT_STATE'));
    }
    const claims = findClaimsForDeal(ctx.tx, deal.id);
    const nowIso = ctx.clock.iso();

    if (input.mode === 'unilateral') {
      const ctxRes = options.contextTerms.resolveContext(deal.contextRef, deal.contextCid, ctx.tx);
      if (!ctxRes.ok || ctxRes.value.ownerDid !== actorId) {
        return err(appError('FORBIDDEN'));
      }
      const rParse = unilateralCancelReasonSchema.safeParse(input.reason);
      if (!rParse.success) return err(appError('CONFLICT_STATE'));
      if (claims.some((c) => c.status === 'acknowledged' || c.status === 'final' || Boolean(c.ackCid))) {
        return err(appError('CONFLICT_STATE'));
      }
      const pub = publishStatement(ctx.tx, deal, DEAL_CANCEL_SCHEMA, {
        dealId: deal.id,
        mode: 'unilateral',
        reason: rParse.data,
      });
      if (!pub.ok) return pub;
      const signers = Array.from(new Set([...deal.cancelSigners, actorId]));
      const nextDeal: Deal = {
        ...deal,
        status: 'cancelled',
        cancelSigners: signers,
        cancelEnvelopes: { ...(deal.cancelEnvelopes ?? {}), [actorId]: pub.value.envelope },
        cancellation: {
          mode: 'unilateral',
          reason: rParse.data,
          byDid: actorId,
          cancelCids: [pub.value.cid],
        },
        lastActivityAt: nowIso,
        updatedAt: nowIso,
        revision: rec.revision + 1,
      };
      const saved = putDeal(ctx.tx, nextDeal, rec.revision);
      if (!saved.ok) return saved;
      dealsCounter?.inc({ module: MODULE, outcome: 'cancelled' });
      emitDealCancelled(ctx, saved.value);
      return ok({ dealId: saved.value.id, revision: saved.value.revision, status: saved.value.status, mode: 'unilateral', cancelSigners: signers });
    }

    // Mutual cancel: no claim in claimed or later non-terminal/acknowledged state
    if (claims.some((c) => c.status !== 'failed' && c.status !== 'expired')) {
      return err(appError('CONFLICT_STATE'));
    }
    const pub = publishStatement(ctx.tx, deal, DEAL_CANCEL_SCHEMA, {
      dealId: deal.id,
      mode: 'mutual',
      reason: 'mutual',
    });
    if (!pub.ok) return pub;
    const signers = Array.from(new Set([...deal.cancelSigners, actorId]));
    const cancelEnvs = { ...(deal.cancelEnvelopes ?? {}), [actorId]: pub.value.envelope };
    const allSigned = deal.parties.every((p) => signers.includes(p.did));
    const nextDeal: Deal = {
      ...deal,
      ...(allSigned ? { status: 'cancelled' as const } : {}),
      cancelSigners: signers,
      cancelEnvelopes: cancelEnvs,
      ...(allSigned ? { cancellation: { mode: 'mutual' as const, reason: 'mutual' as const, cancelCids: Object.values(cancelEnvs).map((e) => (e as StoredStatementEnvelope).cid) } } : {}),
      lastActivityAt: nowIso,
      updatedAt: nowIso,
      revision: rec.revision + 1,
    };
    const saved = putDeal(ctx.tx, nextDeal, rec.revision);
    if (!saved.ok) return saved;
    if (allSigned) {
      dealsCounter?.inc({ module: MODULE, outcome: 'cancelled' });
      emitDealCancelled(ctx, saved.value);
    }
    return ok({ dealId: saved.value.id, revision: saved.value.revision, status: saved.value.status, mode: 'mutual', cancelSigners: signers });
  }

  // ------------------------------------------------------------------ 6 commands

  const open = defineCommand({
    name: 'commerce.deal.open',
    module: MODULE,
    capability: 'commerce.deal.open',
    idempotent: true,
    input: z.strictObject({
      contextRef: contextRefSchema,
      contextCid: z.string().min(1).max(200),
      parties: z.array(dealPartySchema).min(2).max(20),
      obligations: z.array(dealObligationSchema).min(1).max(10),
      recipients: z.array(dealRecipientSchema).min(1).max(20),
      expiresInDays: z.int().min(1).max(90).default(30),
    }),
    handler: (ctx, input) => openDealCore(ctx, input),
  });

  const cancel = defineCommand({
    name: 'commerce.deal.cancel',
    module: MODULE,
    capability: 'commerce.deal.cancel',
    idempotent: true,
    input: z.strictObject({
      dealId: z.string().regex(UUID_ANY_RE),
      expectedRevision: z.int().min(1),
      mode: cancelModeSchema.default('mutual'),
      reason: cancelReasonSchema.optional(),
    }),
    handler: (ctx, input) => cancelDealCore(ctx, input),
  });

  const claim = defineCommand({
    name: 'commerce.payment.claim',
    module: MODULE,
    capability: 'commerce.payment.claim',
    idempotent: true,
    input: z.strictObject({
      dealId: z.string().regex(UUID_ANY_RE),
      obligationId: z.string().min(1).max(64),
      method: paymentMethodSchema,
      amount: moneyWireSchema,
      txRef: z.string().max(140).optional(),
      note: z.string().max(4096).optional(),
      cryptoRequestId: z.string().regex(UUID_ANY_RE).optional(),
      txidAttested: z.boolean().optional(),
    }),
    handler: (ctx, input) => {
      const actorId = localUserId(ctx);
      if (!actorId) return err(appError('FORBIDDEN'));
      if (input.note !== undefined && (codePointLen(input.note) > 280 || !cleanPlainText(input.note))) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'note', code: 'INVALID_TEXT' }] }));
      }
      // COM-1: a key pasted where a txid belongs is never stored, signed or sent, whatever rule is composed.
      if (input.method === 'crypto' && input.txRef !== undefined && looksLikeSecretTxRef(input.txRef)) {
        return err(noncustodialErrors.make('COMMERCE_CLAIM_METHOD_RULE', { params: { code: 'COMMERCE_CRYPTO_SECRET_REJECTED' } }));
      }
      const deal = findDeal(ctx.tx, input.dealId);
      if (!deal || !deal.parties.some((p) => p.did === actorId)) return err(appError('NOT_FOUND'));
      if (deal.status !== 'open' || Date.parse(deal.expiresAt) <= ctx.clock.now()) {
        return err(appError('CONFLICT_STATE'));
      }
      if (deal.frozen) return err(noncustodialErrors.make('COMMERCE_DEAL_FROZEN'));

      const ob = deal.obligations.find((o) => o.obligationId === input.obligationId);
      if (!ob) return err(appError('NOT_FOUND'));
      if (ob.payerId !== actorId) return err(appError('FORBIDDEN'));

      let suppressNotify = false;
      if (options.blockPort?.isBlockedEither(ob.payerId, ob.payeeId)) {
        if (options.contextTerms.blockExempt?.(deal.contextRef, deal.contextCid, ob.payeeId)) {
          suppressNotify = true;
        } else {
          return err(appError('BLOCKED_PARTY'));
        }
      }

      if (input.amount.currency !== ob.amount.currency || !ob.allowedMethods.includes(input.method)) {
        return err(noncustodialErrors.make('COMMERCE_CLAIM_METHOD_NOT_ALLOWED'));
      }

      const curCheck = validateObligationCurrencies(ctx.tx, [ob]);
      if (!curCheck.ok) return err(noncustodialErrors.make('COMMERCE_CURRENCY_MISMATCH'));

      const obClaims = ctx.tx.repo(paymentClaimRepo).query({ where: { obligation: `${deal.id}:${ob.obligationId}` }, limit: 20 });
      if (obClaims.ok && obClaims.value.items.length >= 10) {
        return err(appError('RATE_LIMITED', { retryAfterMs: DAY_MS }));
      }

      const nowMs = ctx.clock.now();
      const cutoff = nowMs - DAY_MS;
      while (localClaimDayWindow.length > 0 && localClaimDayWindow[0]! <= cutoff) localClaimDayWindow.shift();
      if (localClaimDayWindow.length >= 1000) {
        return err(appError('RATE_LIMITED', { retryAfterMs: DAY_MS }));
      }
      localClaimDayWindow.push(nowMs);

      const ruleRes = options.methodRule
        ? options.methodRule.check({
            dealId: deal.id,
            obligationId: ob.obligationId,
            method: input.method,
            amount: input.amount,
            ...(input.txRef !== undefined ? { txRef: input.txRef } : {}),
            ...(input.note !== undefined ? { note: input.note } : {}),
            ...(input.cryptoRequestId !== undefined ? { cryptoRequestId: input.cryptoRequestId } : {}),
            ...(input.txidAttested !== undefined ? { txidAttested: input.txidAttested } : {}),
            tx: ctx.tx,
            nowMs: ctx.clock.now(),
          })
        : ok({ status: 'pass' as const });
      if (!ruleRes.ok) return ruleRes;
      if (ruleRes.value.status === 'fail') {
        return err(noncustodialErrors.make('COMMERCE_CLAIM_METHOD_RULE', { params: { code: ruleRes.value.code } }));
      }

      const claimId = ctx.ids.next();
      const nowIso = ctx.clock.iso();
      const held = ruleRes.value.status === 'hold';
      const methodRef = 'methodRef' in ruleRes.value ? ruleRes.value.methodRef : undefined;

      if (held) {
        const heldClaim: PaymentClaim = {
          id: claimId,
          vaultId,
          dealId: deal.id,
          obligationId: ob.obligationId,
          contextRef: deal.contextRef,
          method: input.method,
          amount: input.amount,
          ...(ob.asset ? { asset: ob.asset } : {}),
          ...(methodRef ? { methodRef } : {}),
          payerId: ob.payerId,
          payeeId: ob.payeeId,
          claimedAt: nowIso,
          receivedAt: nowIso,
          ...(input.txRef !== undefined ? { txRef: input.txRef } : {}),
          ...(input.note !== undefined ? { note: input.note } : {}),
          status: 'claimed',
          verification: { source: 'self' },
          sendHold: 'txid_lookup_pending',
          lastProgressAt: nowIso,
          seq: 0,
          forkDetected: false,
          ...(suppressNotify ? { notificationsSuppressed: true } : {}),
          peerSync: 'local_committed',
          revision: 1,
        };
        const saved = putClaim(ctx.tx, heldClaim, 0);
        if (!saved.ok) return saved;
        claimsCounter?.inc({ module: MODULE, outcome: 'held' });
        return ok({ claimId, revision: 1, status: 'claimed', peerSync: 'local_committed', sendHold: 'txid_lookup_pending' });
      }

      const pub = publishStatement(ctx.tx, deal, PAYMENT_CLAIM_SCHEMA, {
        id: claimId,
        dealId: deal.id,
        obligationId: ob.obligationId,
        method: input.method,
        amount: input.amount,
        payerId: ob.payerId,
        payeeId: ob.payeeId,
        claimedAt: nowIso,
        ...(input.txRef !== undefined ? { txRef: input.txRef } : {}),
        ...(input.note !== undefined ? { note: input.note } : {}),
        ...(methodRef ? { methodRef } : {}),
        ...(ob.asset ? { asset: ob.asset } : {}),
      });
      if (!pub.ok) return pub;

      const claimRec: PaymentClaim = {
        id: claimId,
        vaultId,
        dealId: deal.id,
        obligationId: ob.obligationId,
        contextRef: deal.contextRef,
        method: input.method,
        amount: input.amount,
        ...(ob.asset ? { asset: ob.asset } : {}),
        ...(methodRef ? { methodRef } : {}),
        payerId: ob.payerId,
        payeeId: ob.payeeId,
        claimedAt: nowIso,
        receivedAt: nowIso,
        ...(input.txRef !== undefined ? { txRef: input.txRef } : {}),
        ...(input.note !== undefined ? { note: input.note } : {}),
        status: 'claimed',
        verification: { source: 'self' },
        lastProgressAt: nowIso,
        claimCid: pub.value.cid,
        seq: pub.value.seq,
        ...(pub.value.prev ? { prev: pub.value.prev } : {}),
        forkDetected: false,
        claimEnvelope: pub.value.envelope,
        ...(suppressNotify ? { notificationsSuppressed: true } : {}),
        peerSync: 'prepared',
        revision: 1,
      };
      const saved = putClaim(ctx.tx, claimRec, 0);
      if (!saved.ok) return saved;
      claimsCounter?.inc({ module: MODULE, outcome: 'claimed' });
      emitClaimed(ctx, saved.value, deal);
      return ok({ claimId, revision: 1, status: 'claimed', peerSync: 'prepared' });
    },
  });

  const acknowledge = defineCommand({
    name: 'commerce.payment.acknowledge',
    module: MODULE,
    capability: 'commerce.payment.acknowledge',
    idempotent: true,
    input: z.strictObject({
      claimId: uuidv7(),
      expectedRevision: z.int().min(1),
      note: z.string().max(4096).optional(),
    }),
    handler: (ctx, input) => {
      const actorId = localUserId(ctx);
      if (!actorId) return err(appError('FORBIDDEN'));
      if (input.note !== undefined && (codePointLen(input.note) > 280 || !cleanPlainText(input.note))) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'note', code: 'INVALID_TEXT' }] }));
      }
      const cRec = findClaim(ctx.tx, input.claimId);
      if (!cRec || (cRec.data.payeeId !== actorId && cRec.data.payerId !== actorId)) return err(appError('NOT_FOUND'));
      if (cRec.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: cRec.revision } }));
      const c = cRec.data;
      if (c.payeeId !== actorId) return err(appError('FORBIDDEN'));

      const deal = findDeal(ctx.tx, c.dealId);
      if (!deal) return err(appError('NOT_FOUND'));
      if (c.method === 'crypto') return err(noncustodialErrors.make('COMMERCE_CLAIM_METHOD_NOT_ALLOWED'));
      if (deal.frozen) return err(noncustodialErrors.make('COMMERCE_DEAL_FROZEN'));
      if (c.forkDetected) return err(noncustodialErrors.make('COMMERCE_STATEMENT_FORK'));
      if ((c.status !== 'claimed' && c.status !== 'disputed') || c.sendHold) {
        return err(appError('CONFLICT_STATE'));
      }

      const nowIso = ctx.clock.iso();
      const pub = publishStatement(ctx.tx, deal, PAYMENT_ACK_SCHEMA, {
        claimId: c.id,
        dealId: deal.id,
        method: c.method,
        verificationSource: 'counterparty',
        ...(input.note !== undefined ? { note: input.note } : {}),
      });
      if (!pub.ok) return pub;

      const updated: PaymentClaim = {
        ...c,
        status: 'acknowledged',
        verification: { ...c.verification, source: 'counterparty', checkedAt: nowIso },
        ackCid: pub.value.cid,
        ackEnvelope: pub.value.envelope,
        lastProgressAt: nowIso,
        revision: cRec.revision + 1,
      };
      const saved = putClaim(ctx.tx, updated, cRec.revision);
      if (!saved.ok) return saved;
      claimsCounter?.inc({ module: MODULE, outcome: 'acknowledged' });
      ctx.log.info('claim.acknowledged', { claimId: c.id, dealId: deal.id, correlationId: ctx.correlationId });
      emitAcknowledged(ctx, saved.value, deal, actorId, 'counterparty');
      const dealAfter = evaluateAndCompleteDeal(ctx, deal);
      if (!dealAfter.ok) return dealAfter;
      return ok({ claimId: saved.value.id, revision: saved.value.revision, status: 'acknowledged', dealStatus: dealAfter.value.status });
    },
  });

  const dispute = defineCommand({
    name: 'commerce.payment.dispute',
    module: MODULE,
    capability: 'commerce.payment.dispute',
    idempotent: true,
    input: z.strictObject({
      claimId: uuidv7(),
      expectedRevision: z.int().min(1),
      reason: disputeClaimReasonSchema,
      note: z.string().max(4096).optional(),
    }),
    handler: (ctx, input) => {
      const actorId = localUserId(ctx);
      if (!actorId) return err(appError('FORBIDDEN'));
      if (input.note !== undefined && (codePointLen(input.note) > 280 || !cleanPlainText(input.note))) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'note', code: 'INVALID_TEXT' }] }));
      }
      const cRec = findClaim(ctx.tx, input.claimId);
      if (!cRec || (cRec.data.payeeId !== actorId && cRec.data.payerId !== actorId)) return err(appError('NOT_FOUND'));
      if (cRec.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: cRec.revision } }));
      const c = cRec.data;
      if (c.payeeId !== actorId) return err(appError('FORBIDDEN'));
      if (c.status !== 'claimed' || c.sendHold || c.forkDetected) return err(appError('CONFLICT_STATE'));

      const deal = findDeal(ctx.tx, c.dealId);
      if (!deal) return err(appError('NOT_FOUND'));

      const nowIso = ctx.clock.iso();
      const pub = publishStatement(ctx.tx, deal, PAYMENT_DISPUTE_SCHEMA, {
        claimId: c.id,
        dealId: deal.id,
        reason: input.reason,
        ...(input.note !== undefined ? { note: input.note } : {}),
      });
      if (!pub.ok) return pub;

      const updated: PaymentClaim = {
        ...c,
        status: 'disputed',
        disputeCid: pub.value.cid,
        disputeEnvelope: pub.value.envelope,
        lastProgressAt: nowIso,
        revision: cRec.revision + 1,
      };
      const saved = putClaim(ctx.tx, updated, cRec.revision);
      if (!saved.ok) return saved;
      claimsCounter?.inc({ module: MODULE, outcome: 'disputed' });
      emitDisputed(ctx, saved.value, deal, actorId, input.reason);
      return ok({ claimId: saved.value.id, revision: saved.value.revision, status: 'disputed' });
    },
  });

  const ingest = defineCommand({
    name: 'commerce.statement.ingest',
    module: MODULE,
    capability: 'commerce.statement.ingest',
    idempotent: true,
    input: z.strictObject({
      envelope: z.unknown(),
    }),
    handler: (ctx, input) => {
      if (!isLocalUnlocked(ctx)) return err(appError('FORBIDDEN'));
      return ingestStatement(ctx, hooks, input.envelope);
    },
  });

  // ------------------------------------------------------------------ 5 queries

  const get = defineQuery({
    name: 'commerce.deal.get',
    module: MODULE,
    capability: 'commerce.deal.read',
    input: z.strictObject({
      dealId: z.string().regex(UUID_ANY_RE),
    }),
    handler: (ctx, input) => {
      const actorId = localUserId(ctx);
      if (!actorId) return err(appError('FORBIDDEN'));
      const deal = findDeal(ctx.tx, input.dealId);
      if (!deal || !deal.parties.some((p) => p.did === actorId)) {
        return err(appError('NOT_FOUND'));
      }
      const claims = findClaimsForDeal(ctx.tx, deal.id);
      const claimLabels: Record<string, string> = {};
      for (const c of claims) claimLabels[c.id] = formatClaimLabel(c);
      const dLbl = formatDealLabel(deal);
      return ok({
        deal,
        claims,
        paymentClaims: claims.map(toContractClaim), // CTR-COM-001:COM-2 shape
        syncStates: deal.peerSync,
        labels: {
          dealLabel: dLbl.chip,
          disclosure: dLbl.disclosure,
          claims: claimLabels,
        },
      });
    },
  });

  const listMine = defineQuery({
    name: 'commerce.deal.list_mine',
    module: MODULE,
    capability: 'commerce.deal.read',
    input: z.strictObject({
      status: z.union([dealStatusSchema, z.literal('all')]).default('all'),
      contextType: z.string().min(1).max(64).optional(),
      cursor: z.string().max(4096).optional(),
      limit: z.int().min(1).max(50).default(20),
    }),
    handler: (ctx, input) => {
      const actorId = localUserId(ctx);
      if (!actorId) return err(appError('FORBIDDEN'));
      if (input.cursor !== undefined && !UUID_ANY_RE.test(input.cursor)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'cursor', code: 'INVALID_CURSOR' }] }));
      }
      const matched: Deal[] = [];
      let rawCursor: string | undefined;
      do {
        const page = ctx.tx.repo(dealRepo).query({
          ...(input.status !== 'all' ? { where: { status: input.status } } : {}),
          limit: 500,
          ...(rawCursor ? { cursor: rawCursor } : {}),
        });
        if (!page.ok) return page;
        for (const r of page.value.items) {
          const d = r.data;
          if (!d.parties.some((p) => p.did === actorId)) continue;
          if (input.contextType && d.contextRef.type !== input.contextType) continue;
          matched.push(d);
        }
        rawCursor = page.value.nextCursor;
      } while (rawCursor);
      matched.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const remaining = input.cursor !== undefined ? matched.filter((d) => d.id > input.cursor!) : matched;
      const items = remaining.slice(0, input.limit);
      const nextCursor = remaining.length > input.limit ? items.at(-1)?.id : undefined;
      return ok({ items, ...(nextCursor ? { nextCursor } : {}) });
    },
  });

  const listForDeal = defineQuery({
    name: 'commerce.payment.list_for_deal',
    module: MODULE,
    capability: 'commerce.deal.read',
    input: z.strictObject({
      dealId: z.string().regex(UUID_ANY_RE),
      status: claimStatusSchema.optional(),
      cursor: z.string().max(4096).optional(),
      limit: z.int().min(1).max(50).default(20),
    }),
    handler: (ctx, input) => {
      const actorId = localUserId(ctx);
      if (!actorId) return err(appError('FORBIDDEN'));
      const deal = findDeal(ctx.tx, input.dealId);
      if (!deal || !deal.parties.some((p) => p.did === actorId)) {
        return err(appError('NOT_FOUND'));
      }
      const page = ctx.tx.repo(paymentClaimRepo).query({
        where: input.status ? { dealId: input.dealId, status: input.status } : { dealId: input.dealId },
        limit: input.limit,
        ...(input.cursor ? { cursor: input.cursor } : {}),
      });
      if (!page.ok) return page;
      return ok({
        items: page.value.items.map((r) => r.data),
        paymentClaims: page.value.items.map((r) => toContractClaim(r.data)), // CTR-COM-001:COM-2 shape
        ...(page.value.nextCursor ? { nextCursor: page.value.nextCursor } : {}),
      });
    },
  });

  const diagnostics = defineQuery({
    name: 'commerce.statement.diagnostics',
    module: MODULE,
    capability: 'commerce.deal.read',
    input: z.strictObject({
      since: timestamp().optional(),
    }),
    handler: (ctx, _input) => {
      if (!isLocalUnlocked(ctx)) return err(appError('FORBIDDEN'));
      const byReasonObj: Record<string, number> = {};
      for (const [k, v] of qState.byReason.entries()) byReasonObj[k] = v;
      return ok({
        quarantined: qState.quarantinedCount,
        buffered: qState.buffered.length,
        forks: qState.forksCount,
        dropped: qState.droppedCount,
        evicted: qState.evictedCount,
        byReason: byReasonObj,
      });
    },
  });

  const exportCompletion = defineQuery({
    name: 'commerce.deal.export_completion',
    module: MODULE,
    capability: 'commerce.deal.export',
    input: z.strictObject({
      dealId: z.string().regex(UUID_ANY_RE),
      previewConfirmed: z.boolean().default(false),
    }),
    handler: (ctx, input): Result<CompletionExportProof, AppError> => {
      const actorId = localUserId(ctx);
      if (!actorId) return err(appError('FORBIDDEN'));
      const deal = findDeal(ctx.tx, input.dealId);
      if (!deal || !deal.parties.some((p) => p.did === actorId)) {
        return err(appError('NOT_FOUND'));
      }
      if (!input.previewConfirmed || deal.status !== 'completed' || !deal.completion) {
        return err(appError('CONFLICT_STATE'));
      }
      const envs = deal.completionEnvelopes ?? {};
      const signatures: Array<{ readonly did: string; readonly sig: string; readonly envelope: StoredStatementEnvelope }> = [];
      for (const party of deal.parties) {
        const env = envs[party.did];
        if (!env) return err(appError('CONFLICT_STATE'));
        signatures.push({ did: party.did, sig: env.sig, envelope: env });
      }
      return ok({
        format: DEAL_COMPLETION_EXPORT_FORMAT,
        completion: {
          dealId: deal.id,
          dealCid: deal.dealCid,
          completionCid: deal.completion.completionCid,
          outcome: 'completed',
        },
        signatures,
      });
    },
  });

  // ------------------------------------------------------------------ 10 subscribers

  function handleCryptoProgress(
    ctx: Pick<CommandContext, 'tx' | 'clock' | 'ids' | 'emit' | 'log'>,
    claimId: string,
    nextKind: 'confirming' | 'confirmed' | 'finalized' | 'reorged',
    fields: { chainId?: string; confirmations?: number; requiredConfirmations?: number; finalityPolicy?: string; verifierVersion?: string },
    /** Set for delivered events: one that predates a reorg must not undo it. */
    occurredAt?: string,
  ): Result<void, AppError> {
    const rec = findClaim(ctx.tx, claimId);
    if (!rec) return ok(undefined);
    const c = rec.data;
    if (c.method !== 'crypto') return ok(undefined);
    const nowIso = ctx.clock.iso();
    const updatedVerif = {
      ...c.verification,
      source: 'chain' as const,
      ...(fields.chainId !== undefined ? { chainId: fields.chainId } : {}),
      ...(fields.confirmations !== undefined ? { confirmations: fields.confirmations } : {}),
      ...(fields.requiredConfirmations !== undefined ? { requiredConfirmations: fields.requiredConfirmations } : {}),
      ...(fields.finalityPolicy !== undefined ? { finalityPolicy: fields.finalityPolicy } : {}),
      ...(fields.verifierVersion !== undefined ? { verifierVersion: fields.verifierVersion } : {}),
      checkedAt: nowIso,
    };

    // Terminal claim: update verification fields only and acknowledge event (T25)
    if (TERMINAL_CLAIM_STATUSES.has(c.status)) {
      const put = putClaim(ctx.tx, { ...c, verification: updatedVerif, revision: rec.revision + 1 }, rec.revision);
      return put.ok ? ok(undefined) : put;
    }
    if (c.forkDetected) return ok(undefined);
    if (nextKind === 'confirming' && c.status === 'reorged' && occurredAt !== undefined && Date.parse(occurredAt) < Date.parse(c.lastProgressAt)) {
      return ok(undefined);
    }

    let nextStatus: ClaimStatus = c.status;
    if (nextKind === 'confirming') {
      if (c.status === 'claimed' || c.status === 'disputed' || c.status === 'reorged') nextStatus = 'pending_confirmation';
      else if (c.status !== 'pending_confirmation' && c.status !== 'confirmed') return ok(undefined);
    } else if (nextKind === 'confirmed') {
      if (c.status === 'pending_confirmation' || c.status === 'confirmed') nextStatus = 'confirmed';
      else return ok(undefined);
    } else if (nextKind === 'finalized') {
      if (c.status === 'confirmed') nextStatus = 'final';
      else return ok(undefined);
    } else if (nextKind === 'reorged') {
      if (c.status === 'pending_confirmation' || c.status === 'confirmed') nextStatus = 'reorged';
      else return ok(undefined);
    }

    const updatedClaim: PaymentClaim = {
      ...c,
      status: nextStatus,
      verification: updatedVerif,
      // A repeated report is not progress and must not push back the 14-day expiry (COM-3).
      lastProgressAt: nextStatus !== c.status || (fields.confirmations ?? 0) > (c.verification.confirmations ?? 0) ? nowIso : c.lastProgressAt,
      revision: rec.revision + 1,
    };
    const saved = putClaim(ctx.tx, updatedClaim, rec.revision);
    if (!saved.ok) return saved;
    if (nextKind === 'finalized' && nextStatus === 'final') {
      const deal = findDeal(ctx.tx, c.dealId);
      if (deal) {
        const ackRes = signPayeeChainAckAndComplete(ctx, saved.value, deal);
        if (!ackRes.ok) return ackRes;
      }
    }
    return ok(undefined);
  }

  const onConfirming = defineSubscriber({
    name: 'commerce.noncustodial_confirming',
    module: MODULE,
    events: [confirmingEventView],
    handler: (ctx, env) => handleCryptoProgress(ctx, env.payload.claimId, 'confirming', env.payload, env.occurredAt),
  });

  const onConfirmed = defineSubscriber({
    name: 'commerce.noncustodial_confirmed',
    module: MODULE,
    events: [confirmedEventView],
    handler: (ctx, env) => handleCryptoProgress(ctx, env.payload.claimId, 'confirmed', env.payload, env.occurredAt),
  });

  const onFinalized = defineSubscriber({
    name: 'commerce.noncustodial_finalized',
    module: MODULE,
    events: [finalizedEventView],
    handler: (ctx, env) => handleCryptoProgress(ctx, env.payload.claimId, 'finalized', env.payload, env.occurredAt),
  });

  const onReorged = defineSubscriber({
    name: 'commerce.noncustodial_reorged',
    module: MODULE,
    events: [reorgedEventView],
    handler: (ctx, env) => handleCryptoProgress(ctx, env.payload.claimId, 'reorged', env.payload, env.occurredAt),
  });

  const onFailed = defineSubscriber({
    name: 'commerce.noncustodial_failed',
    module: MODULE,
    events: [failedEventView],
    handler: (ctx, env) => handleCryptoFailure(ctx, env.payload.claimId, env.payload.reason),
  });

  function handleCryptoFailure(
    ctx: Pick<CommandContext, 'tx' | 'clock'>,
    claimId: string,
    reason: z.output<typeof failureReasonSchema>,
  ): Result<void, AppError> {
    const rec = findClaim(ctx.tx, claimId);
    if (!rec) return ok(undefined);
    const c = rec.data;
    // `failed` is a chain outcome: a cash or external claim never reaches it.
    if (c.method !== 'crypto' || TERMINAL_CLAIM_STATUSES.has(c.status)) return ok(undefined);
    const saved = putClaim(ctx.tx, {
      ...c,
      status: 'failed',
      failureReason: reason,
      lastProgressAt: ctx.clock.iso(),
      revision: rec.revision + 1,
    }, rec.revision);
    return saved.ok ? ok(undefined) : saved;
  }

  /** A txid already behind another final claim in this vault must not pay a second one. */
  function txAlreadySettled(tx: ReadScope, claim: PaymentClaim): Result<boolean, AppError> {
    const txid = claim.txRef?.toLowerCase();
    let cursor: string | undefined;
    do {
      const page = tx.repo(paymentClaimRepo).query({ where: { status: 'final' }, limit: 500, ...(cursor ? { cursor } : {}) });
      if (!page.ok) return page;
      if (page.value.items.some((r) => r.data.id !== claim.id && r.data.txRef?.toLowerCase() === txid)) return ok(true);
      cursor = page.value.nextCursor;
    } while (cursor);
    return ok(false);
  }

  /**
   * Applies one read-only chain look (checkChainPayment, run outside the transaction) to a crypto claim.
   * In the payee's vault a final result signs payment_ack with verification.source chain (COM-8).
   * Unverified or inconclusive results change nothing.
   */
  function applyChainCheck(
    ctx: Pick<CommandContext, 'tx' | 'clock' | 'ids' | 'emit' | 'log'>,
    claimId: string,
    check: ChainCheck,
  ): Result<{ readonly status: ClaimStatus }, AppError> {
    const rec = findClaim(ctx.tx, claimId);
    if (!rec) return err(appError('NOT_FOUND'));
    const c = rec.data;
    if (!chainCheckMatchesClaim(c, check.request)) return err(appError('CONFLICT_STATE'));
    const unchanged = ok({ status: c.status });
    if (TERMINAL_CLAIM_STATUSES.has(c.status) || c.forkDetected || c.sendHold) return unchanged;
    if (check.verificationSource !== 'chain' || check.status === 'claimed' || check.matchResult === 'none') return unchanged;

    const fields = {
      chainId: check.request.chainId,
      confirmations: check.confirmations,
      ...(check.requiredConfirmations > 0 ? { requiredConfirmations: check.requiredConfirmations } : {}),
      ...(check.finalityPolicy ? { finalityPolicy: check.finalityPolicy } : {}),
      verifierVersion: check.verifierVersion,
    };
    const mined = c.status === 'pending_confirmation' || c.status === 'confirmed';
    let steps: ReadonlyArray<'confirming' | 'confirmed' | 'finalized' | 'reorged'> = [];
    let failure: z.output<typeof failureReasonSchema> | undefined;

    if (check.matchResult === 'absent') {
      // Never seen: stays claimed. Seen then gone: reorged, failed only after the grace period.
      if (mined) steps = ['reorged'];
      else if (c.status === 'reorged') {
        const grace = REORG_GRACE_MS[check.request.chainId];
        if (grace !== undefined && ctx.clock.now() - Date.parse(c.lastProgressAt) >= grace) failure = 'absent';
      }
    } else if (check.status === 'failed') {
      if (check.matchResult !== 'match') failure = check.matchResult;
    } else if (check.status === 'pending_confirmation') {
      // An unchanged answer is not progress: it must not push back the 14-day expiry (COM-3).
      if (c.status === 'pending_confirmation') return unchanged;
      steps = c.status === 'confirmed' ? ['reorged'] : ['confirming'];
    } else {
      // Without the request's starting tip an older payment to the same address cannot be ruled out (COM-7).
      if (check.request.chainTipAtCreation === undefined) return unchanged;
      if (check.status === 'confirmed' && c.status === 'confirmed' && check.confirmations <= (c.verification.confirmations ?? 0)) {
        return unchanged;
      }
      const settled = txAlreadySettled(ctx.tx, c);
      if (!settled.ok) return settled;
      if (settled.value) return unchanged;
      steps = check.status === 'final' ? ['confirming', 'confirmed', 'finalized'] : ['confirming', 'confirmed'];
    }

    if (failure) {
      const failed = handleCryptoFailure(ctx, claimId, failure);
      if (!failed.ok) return failed;
    }
    for (const step of steps) {
      const applied = handleCryptoProgress(ctx, claimId, step, fields);
      if (!applied.ok) return applied;
    }
    return ok({ status: findClaim(ctx.tx, claimId)?.data.status ?? c.status });
  }

  function resolveDealIdForDispute(tx: ReadScope, p: { dealId?: string; claimId?: string }): string | undefined {
    if (p.dealId) return p.dealId;
    if (p.claimId) return findClaim(tx, p.claimId)?.data.dealId;
    return undefined;
  }

  const onDisputeOpened = defineSubscriber({
    name: 'commerce.noncustodial_dispute_opened',
    module: MODULE,
    events: [disputeOpenedView],
    handler: (ctx, env) => {
      const dId = resolveDealIdForDispute(ctx.tx, env.payload);
      if (!dId) return ok(undefined);
      const rec = ctx.tx.repo(dealRepo).get(dId);
      if (!rec) return ok(undefined);
      const d = rec.data;
      const nowIso = ctx.clock.iso();
      if (d.status === 'completed' || d.status === 'cancelled' || d.status === 'expired') {
        const saved = putDeal(ctx.tx, { ...d, disputeFlag: true, updatedAt: nowIso, revision: rec.revision + 1 }, rec.revision);
        return saved.ok ? ok(undefined) : saved;
      }
      const cases = Array.from(new Set([...d.openCaseIds, env.payload.caseId]));
      const saved = putDeal(ctx.tx, {
        ...d,
        status: 'disputed',
        openCaseIds: cases,
        lastActivityAt: nowIso,
        updatedAt: nowIso,
        revision: rec.revision + 1,
      }, rec.revision);
      return saved.ok ? ok(undefined) : saved;
    },
  });

  function handleDisputeClosed(ctx: ConsumerContext, p: { caseId: string; dealId?: string; claimId?: string }): Result<void, AppError> {
    const dId = resolveDealIdForDispute(ctx.tx, p);
    if (!dId) return ok(undefined);
    const rec = ctx.tx.repo(dealRepo).get(dId);
    if (!rec) return ok(undefined);
    const d = rec.data;
    if (d.status !== 'disputed') return ok(undefined);
    const nextCases = d.openCaseIds.filter((c) => c !== p.caseId);
    const nowIso = ctx.clock.iso();
    const nextStatus = nextCases.length === 0 ? 'open' : 'disputed';
    const saved = putDeal(ctx.tx, {
      ...d,
      status: nextStatus,
      openCaseIds: nextCases,
      lastActivityAt: nowIso,
      updatedAt: nowIso,
      revision: rec.revision + 1,
    }, rec.revision);
    if (!saved.ok) return saved;
    if (nextStatus === 'open') {
      const comp = evaluateAndCompleteDeal(ctx, saved.value);
      if (!comp.ok) return comp;
    }
    return ok(undefined);
  }

  const onDisputeResolved = defineSubscriber({
    name: 'commerce.noncustodial_dispute_resolved',
    module: MODULE,
    events: [disputeResolvedView],
    handler: (ctx, env) => handleDisputeClosed(ctx, env.payload),
  });

  const onDisputeWithdrawn = defineSubscriber({
    name: 'commerce.noncustodial_dispute_withdrawn',
    module: MODULE,
    events: [disputeWithdrawnView],
    handler: (ctx, env) => handleDisputeClosed(ctx, env.payload),
  });

  const onDeletionCompleted = defineSubscriber({
    name: 'commerce.noncustodial_deletion_completed',
    module: MODULE,
    events: [deletionCompletedView],
    handler: (ctx, env) => {
      const res = deletionPort.pseudonymize(ctx.tx, vaultId, env.payload.principalDid, env.payload.pseudonym);
      return res.ok ? ok(undefined) : res;
    },
  });

  const onInventoryConflictDetected = defineSubscriber({
    name: 'commerce.noncustodial_inventory_conflict',
    module: MODULE,
    events: [inventoryConflictView],
    handler: (ctx, env) => {
      const nowIso = ctx.clock.iso();
      for (const dId of env.payload.linkedDealIds) {
        const rec = ctx.tx.repo(dealRepo).get(dId);
        if (!rec) continue;
        const d = rec.data;
        if (d.status === 'completed' || d.status === 'cancelled' || d.status === 'expired') continue;
        const saved = putDeal(ctx.tx, {
          ...d,
          frozen: {
            reason: 'inventory_conflict',
            since: nowIso,
            holdIds: env.payload.holdIds ?? [],
          },
          updatedAt: nowIso,
          revision: rec.revision + 1,
        }, rec.revision);
        if (!saved.ok) return saved;
      }
      return ok(undefined);
    },
  });

  // ------------------------------------------------------------------ Ports, sweeps, & F10 integrations

  const dealPort: DealPort = {
    open: (ctx, input) => openDealCore(ctx, input),
    cancel: (ctx, dealId, reason) => {
      const rec = ctx.tx.repo(dealRepo).get(dealId);
      if (!rec) return err(appError('NOT_FOUND'));
      return cancelDealCore(ctx, { dealId, expectedRevision: rec.revision, mode: 'unilateral', reason });
    },
    unfreeze: (ctx, dealId) => {
      const actorId = localUserId(ctx);
      if (!actorId) return err(appError('FORBIDDEN'));
      const rec = ctx.tx.repo(dealRepo).get(dealId);
      if (!rec) return err(appError('NOT_FOUND'));
      const d = rec.data;
      if (!d.parties.some((p) => p.did === actorId)) return err(appError('NOT_FOUND'));
      const ctxRes = options.contextTerms.resolveContext(d.contextRef, d.contextCid, ctx.tx);
      if (!ctxRes.ok || ctxRes.value.ownerDid !== actorId) return err(appError('FORBIDDEN'));
      if (!d.frozen) return ok({ dealId: d.id, unfrozen: false, dealStatus: d.status });
      const { frozen: _drop, ...rest } = d;
      const nowIso = ctx.clock.iso();
      const saved = putDeal(ctx.tx, { ...rest, updatedAt: nowIso, revision: rec.revision + 1 }, rec.revision);
      if (!saved.ok) return saved;
      // Trigger any deferred payee chain acknowledgements & completion
      const claims = findClaimsForDeal(ctx.tx, d.id);
      for (const c of claims) {
        if (c.status === 'final' && !c.ackCid && c.payeeId === options.localPrincipal()) {
          const ackRes = signPayeeChainAckAndComplete(ctx, c, saved.value);
          if (!ackRes.ok) return ackRes;
        }
      }
      const compRes = evaluateAndCompleteDeal(ctx, saved.value);
      if (!compRes.ok) return compRes;
      return ok({ dealId: d.id, unfrozen: true, dealStatus: compRes.value.status });
    },
  };

  const methodCallbacks = {
    release(ctx: CommandContext, claimId: string): Result<{ readonly claimId: string; readonly claimCid: string }, AppError> {
      const rec = findClaim(ctx.tx, claimId);
      if (!rec) return err(appError('NOT_FOUND'));
      const c = rec.data;
      if (!c.sendHold) return err(appError('CONFLICT_STATE'));
      const deal = findDeal(ctx.tx, c.dealId);
      if (!deal) return err(appError('NOT_FOUND'));
      const pub = publishStatement(ctx.tx, deal, PAYMENT_CLAIM_SCHEMA, {
        id: c.id,
        dealId: c.dealId,
        obligationId: c.obligationId,
        method: c.method,
        amount: c.amount,
        payerId: c.payerId,
        payeeId: c.payeeId,
        claimedAt: c.claimedAt,
        ...(c.txRef !== undefined ? { txRef: c.txRef } : {}),
        ...(c.note !== undefined ? { note: c.note } : {}),
        ...(c.methodRef !== undefined ? { methodRef: c.methodRef } : {}),
        ...(c.asset !== undefined ? { asset: c.asset } : {}),
      });
      if (!pub.ok) return pub;
      const { sendHold: _drop, ...rest } = c;
      const nowIso = ctx.clock.iso();
      const updated: PaymentClaim = {
        ...rest,
        claimCid: pub.value.cid,
        seq: pub.value.seq,
        ...(pub.value.prev ? { prev: pub.value.prev } : {}),
        claimEnvelope: pub.value.envelope,
        peerSync: 'prepared',
        lastProgressAt: nowIso,
        revision: rec.revision + 1,
      };
      const saved = putClaim(ctx.tx, updated, rec.revision);
      if (!saved.ok) return saved;
      emitClaimed(ctx, saved.value, deal);
      return ok({ claimId: saved.value.id, claimCid: pub.value.cid });
    },
    discard(ctx: Pick<CommandContext, 'tx'>, claimId: string): Result<{ readonly discarded: boolean }, AppError> {
      const rec = findClaim(ctx.tx, claimId);
      if (!rec || !rec.data.sendHold) return ok({ discarded: false });
      const rm = ctx.tx.repo(paymentClaimRepo).remove(claimId, { expectedRevision: rec.revision });
      return rm.ok ? ok({ discarded: true }) : rm;
    },
  };

  function markPeerSync(
    ctx: Pick<CommandContext, 'tx' | 'clock'>,
    input: { readonly statementCid: string; readonly state: PeerSyncState },
  ): Result<{ readonly updated: number }, AppError> {
    let updated = 0;
    const rank = PEER_SYNC_RANK[input.state];
    const nowIso = ctx.clock.iso();
    let cursor: string | undefined;
    do {
      const page = ctx.tx.repo(dealRepo).query({ limit: 500, ...(cursor ? { cursor } : {}) });
      if (!page.ok) return page;
      for (const rec of page.value.items) {
        const d = rec.data;
        const matchesDeal = d.dealEnvelope?.cid === input.statementCid
          || Object.values(d.cancelEnvelopes ?? {}).some((e) => e.cid === input.statementCid)
          || Object.values(d.completionEnvelopes ?? {}).some((e) => e.cid === input.statementCid);
        if (!matchesDeal) continue;
        const nextPeerSync: Record<string, PeerSyncState> = { ...d.peerSync };
        for (const r of d.recipients) {
          const cur = nextPeerSync[r.did] ?? 'local_committed';
          if (rank > PEER_SYNC_RANK[cur]) nextPeerSync[r.did] = input.state;
        }
        const put = putDeal(ctx.tx, { ...d, peerSync: nextPeerSync, updatedAt: nowIso, revision: rec.revision + 1 }, rec.revision);
        if (!put.ok) return put;
        updated++;
      }
      cursor = page.value.nextCursor;
    } while (cursor);
    return ok({ updated });
  }

  function sweepExpired(ctx: Pick<CommandContext, 'tx' | 'clock' | 'emit'>): Result<{ readonly expiredClaims: number; readonly expiredDeals: number; readonly droppedBuffered: number; readonly discardedHeld: number }, AppError> {
    const nowMs = ctx.clock.now();
    const nowIso = ctx.clock.iso();
    const claimCutoffIso = new Date(nowMs - CLAIM_EXPIRY_MS).toISOString();
    const cRepo = ctx.tx.repo(paymentClaimRepo);
    let expiredClaims = 0;
    let discardedHeld = 0;

    for (;;) {
      const page = cRepo.query({ where: { expiring: { lte: claimCutoffIso } }, orderBy: 'expiring', dir: 'asc', limit: 500 });
      if (!page.ok) return page;
      const items = page.value.items;
      if (items.length === 0) break;
      for (const rec of items) {
        const c = rec.data;
        if (c.sendHold) {
          // The index admits a held claim only once it is HOLD_TTL_MS old.
          const rm = cRepo.remove(c.id, { expectedRevision: rec.revision });
          if (!rm.ok) return rm;
          discardedHeld++;
          continue;
        }
        const deal = findDeal(ctx.tx, c.dealId);
        const lastStatus = c.status;
        const updated: PaymentClaim = { ...c, status: 'expired', revision: rec.revision + 1 };
        const put = cRepo.put(c.id, updated, { expectedRevision: rec.revision });
        if (!put.ok) return put;
        expiredClaims++;
        claimsCounter?.inc({ module: MODULE, outcome: 'expired' });
        if (deal) {
          ctx.emit(paymentExpiredEvent, {
            aggregate: { type: 'commerce.payment_claim', id: c.id },
            revision: put.value.revision,
            payload: {
              claimId: c.id,
              dealId: deal.id,
              contextRef: deal.contextRef,
              obligationId: c.obligationId,
              payerId: c.payerId,
              payeeId: c.payeeId,
              parties: deal.parties,
              lastStatus,
            },
          });
        }
      }
      if (items.length < 500) break;
    }

    // Deal expiry sweep
    const dRepo = ctx.tx.repo(dealRepo);
    let expiredDeals = 0;
    for (;;) {
      const dPage = dRepo.query({ where: { expires: { lte: nowIso } }, orderBy: 'expires', dir: 'asc', limit: 500 });
      if (!dPage.ok) return dPage;
      const dItems = dPage.value.items;
      if (dItems.length === 0) break;
      let mutatedAny = false;
      for (const rec of dItems) {
        const d = rec.data;
        if (d.status === 'disputed' && nowMs < expiryDueAt(d)) continue;
        const claims = findClaimsForDeal(ctx.tx, d.id);
        // Never expire Deal while local vault holds a final crypto observation awaiting payee ack
        if (claims.some(awaitsPayee)) {
          continue;
        }
        const covered = coveredObligationCount(claims, d);
        const reason: CancelReason = covered > 0 ? 'expired_partial' : 'expired';
        const nextDeal: Deal = {
          ...d,
          status: 'expired',
          cancellation: { mode: 'unilateral', reason, cancelCids: d.cancellation?.cancelCids ?? [] },
          updatedAt: nowIso,
          revision: rec.revision + 1,
        };
        const put = dRepo.put(d.id, nextDeal, { expectedRevision: rec.revision });
        if (!put.ok) return put;
        mutatedAny = true;
        expiredDeals++;
        dealsCounter?.inc({ module: MODULE, outcome: reason });
        emitDealCancelled(ctx, put.value.data);
      }
      if (!mutatedAny || dItems.length < 500) break;
    }

    let droppedBuffered = 0;
    for (let i = qState.buffered.length - 1; i >= 0; i--) {
      if (nowMs - qState.buffered[i]!.receivedAt > BUFFER_TTL_MS) {
        qState.buffered.splice(i, 1);
        droppedBuffered++;
      }
    }

    return ok({ expiredClaims, expiredDeals, droppedBuffered, discardedHeld });
  }

  const exportSection = {
    section: 'commerce.deals',
    exportRows(tx: ReadScope, _vaultId: string): Array<Deal | PaymentClaim> {
      const out: Array<Deal | PaymentClaim> = [];
      let dCursor: string | undefined;
      do {
        const p = tx.repo(dealRepo).query({ limit: 500, ...(dCursor ? { cursor: dCursor } : {}) });
        if (!p.ok) break;
        for (const r of p.value.items) out.push(r.data);
        dCursor = p.value.nextCursor;
      } while (dCursor);

      let cCursor: string | undefined;
      do {
        const p = tx.repo(paymentClaimRepo).query({ limit: 500, ...(cCursor ? { cursor: cCursor } : {}) });
        if (!p.ok) break;
        for (const r of p.value.items) {
          if (r.data.sendHold) continue;
          out.push(r.data);
        }
        cCursor = p.value.nextCursor;
      } while (cCursor);
      return out;
    },
    importRows(tx: WriteScope, targetVaultId: string, rawRows: readonly unknown[], nowMs: number): Result<{ readonly imported: number }, AppError> {
      const dRepo = tx.repo(dealRepo);
      const cRepo = tx.repo(paymentClaimRepo);
      let imported = 0;
      for (const raw of rawRows) {
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
          return err(appError('VALIDATION_FAILED'));
        }
        const item = { ...(raw as Record<string, unknown>), vaultId: targetVaultId };
        if ('obligations' in item) {
          const parsed = dealRecordSchema.safeParse(item);
          if (!parsed.success) return err(appError('VALIDATION_FAILED'));
          const d = parsed.data;
          const existing = dRepo.get(d.id);
          if (existing) {
            if (existing.data.dealCid !== d.dealCid) return err(appError('CONFLICT_REVISION', { params: { currentRevision: existing.revision } }));
            continue;
          }
          let nextSync = d.peerSync;
          if (d.status === 'open') {
            nextSync = Object.fromEntries(Object.keys(d.peerSync).map((k) => [k, 'local_committed' as const]));
          }
          const put = dRepo.put(d.id, { ...d, peerSync: nextSync }, { expectedRevision: 0 });
          if (!put.ok) return put;
          for (const p of d.parties) qState.knownPartyDids.add(p.did);
          imported++;
        } else if ('obligationId' in item) {
          const parsed = paymentClaimRecordSchema.safeParse(item);
          if (!parsed.success) return err(appError('VALIDATION_FAILED'));
          const c = parsed.data;
          const existing = cRepo.get(c.id);
          if (existing) {
            if (existing.data.claimCid !== c.claimCid) return err(appError('CONFLICT_REVISION', { params: { currentRevision: existing.revision } }));
            continue;
          }
          const staleProgress = nowMs - Date.parse(c.lastProgressAt) > CLAIM_EXPIRY_MS;
          const nextStatus: ClaimStatus = staleProgress && EXPIRE_ELIGIBLE_CLAIM_STATUSES.has(c.status) && !c.ackCid ? 'expired' : c.status;
          const put = cRepo.put(c.id, { ...c, status: nextStatus }, { expectedRevision: 0 });
          if (!put.ok) return put;
          imported++;
        } else {
          return err(appError('VALIDATION_FAILED'));
        }
      }
      return ok({ imported });
    },
  };

  const deletionPort = {
    pseudonymize(tx: WriteScope, _vaultId: string, deletedDid: string, pseudonym: string): Result<{ readonly updated: number }, AppError> {
      let updated = 0;
      const dRepo = tx.repo(dealRepo);
      let dCursor: string | undefined;
      do {
        const p = dRepo.query({ limit: 500, ...(dCursor ? { cursor: dCursor } : {}) });
        if (!p.ok) return p;
        for (const rec of p.value.items) {
          const d = rec.data;
          const touches = d.parties.some((x) => x.did === deletedDid) || d.obligations.some((o) => o.payerId === deletedDid || o.payeeId === deletedDid);
          if (!touches) continue;
          const nextSync = Object.fromEntries(Object.entries(d.peerSync).map(([k, v]) => [k === deletedDid ? pseudonym : k, v]));
          const nextDeal: Deal = {
            ...d,
            parties: d.parties.map((x) => (x.did === deletedDid ? { ...x, did: pseudonym } : x)),
            recipients: d.recipients.map((x) => (x.did === deletedDid ? { ...x, did: pseudonym } : x)),
            obligations: d.obligations.map((o) => ({
              ...o,
              payerId: o.payerId === deletedDid ? pseudonym : o.payerId,
              payeeId: o.payeeId === deletedDid ? pseudonym : o.payeeId,
            })),
            cancelSigners: d.cancelSigners.map((x) => (x === deletedDid ? pseudonym : x)),
            peerSync: nextSync,
            ...(d.dealEnvelope || d.completionEnvelopes || d.cancelEnvelopes ? { signatureUnverifiableAfterPseudonymization: true } : {}),
            revision: rec.revision + 1,
          };
          const put = dRepo.put(d.id, nextDeal, { expectedRevision: rec.revision });
          if (!put.ok) return put;
          updated++;
        }
        dCursor = p.value.nextCursor;
      } while (dCursor);

      const cRepo = tx.repo(paymentClaimRepo);
      let cCursor: string | undefined;
      do {
        const p = cRepo.query({ limit: 500, ...(cCursor ? { cursor: cCursor } : {}) });
        if (!p.ok) return p;
        for (const rec of p.value.items) {
          const c = rec.data;
          if (c.payerId !== deletedDid && c.payeeId !== deletedDid) continue;
          const nextClaim: PaymentClaim = {
            ...c,
            payerId: c.payerId === deletedDid ? pseudonym : c.payerId,
            payeeId: c.payeeId === deletedDid ? pseudonym : c.payeeId,
            ...(c.claimEnvelope || c.ackEnvelope || c.disputeEnvelope ? { signatureUnverifiableAfterPseudonymization: true } : {}),
            revision: rec.revision + 1,
          };
          const put = cRepo.put(c.id, nextClaim, { expectedRevision: rec.revision });
          if (!put.ok) return put;
          updated++;
        }
        cCursor = p.value.nextCursor;
      } while (cCursor);

      return ok({ updated });
    },
  };

  const retentionPort = {
    retentionClass: 'RET-EVIDENCE' as const,
    purge(tx: WriteScope, _vaultId: string, nowMs: number): Result<{ readonly purgedDealIds: readonly string[]; readonly purgedClaimIds: readonly string[] }, AppError> {
      const dRepo = tx.repo(dealRepo);
      const cRepo = tx.repo(paymentClaimRepo);
      const toRemoveDeals: Array<{ id: string; rev: number }> = [];
      let cursor: string | undefined;
      do {
        const p = dRepo.query({ limit: 500, ...(cursor ? { cursor } : {}) });
        if (!p.ok) return p;
        for (const rec of p.value.items) {
          if (options.referenceTracker?.isLegalHold?.(rec.id)) continue;
          if (nowMs - Date.parse(rec.data.lastActivityAt) > RET_EVIDENCE_MS) {
            toRemoveDeals.push({ id: rec.id, rev: rec.revision });
          }
        }
        cursor = p.value.nextCursor;
      } while (cursor);

      const purgedDealIds: string[] = [];
      const purgedClaimIds: string[] = [];
      for (const item of toRemoveDeals) {
        let cCursor: string | undefined;
        do {
          const cp = cRepo.query({ where: { dealId: item.id }, limit: 500, ...(cCursor ? { cursor: cCursor } : {}) });
          if (!cp.ok) return cp;
          for (const crec of cp.value.items) {
            const rmC = cRepo.remove(crec.id, { expectedRevision: crec.revision });
            if (!rmC.ok) return rmC;
            purgedClaimIds.push(crec.id);
          }
          cCursor = cp.value.nextCursor;
        } while (cCursor);
        const rmD = dRepo.remove(item.id, { expectedRevision: item.rev });
        if (!rmD.ok) return rmD;
        purgedDealIds.push(item.id);
      }
      return ok({ purgedDealIds, purgedClaimIds });
    },
  };

  const statementIngestTypes = [
    DEAL_SCHEMA,
    PAYMENT_CLAIM_SCHEMA,
    PAYMENT_ACK_SCHEMA,
    PAYMENT_DISPUTE_SCHEMA,
    DEAL_CANCEL_SCHEMA,
    DEAL_COMPLETION_SCHEMA,
  ] as const;

  return {
    all: [
      open,
      cancel,
      claim,
      acknowledge,
      dispute,
      ingest,
      get,
      listMine,
      listForDeal,
      diagnostics,
      exportCompletion,
      onConfirming,
      onConfirmed,
      onFinalized,
      onReorged,
      onFailed,
      onDisputeOpened,
      onDisputeResolved,
      onDisputeWithdrawn,
      onDeletionCompleted,
      onInventoryConflictDetected,
    ] as const,
    open,
    cancel,
    claim,
    acknowledge,
    dispute,
    ingest,
    get,
    listMine,
    listForDeal,
    diagnostics,
    exportCompletion,
    onConfirming,
    onConfirmed,
    onFinalized,
    onReorged,
    onFailed,
    onDisputeOpened,
    onDisputeResolved,
    onDisputeWithdrawn,
    onDeletionCompleted,
    onInventoryConflictDetected,
    dealPort,
    methodCallbacks,
    markPeerSync,
    applyChainCheck,
    sweepExpired,
    exportSection,
    deletionPort,
    retentionPort,
    statementIngestTypes,
    /** Chain positions live in memory, so a host replays its stored Deal statements after a restart. */
    restoreChainPosition: (envelope: StoredStatementEnvelope, dealId: string) => recordChainPosition(qState, envelope, deriveDealStream(dealId)),
    quarantineStats: () => ({ entries: qState.entries.length, bytes: qState.totalBytes, buffered: qState.buffered.length }),
  };
}
