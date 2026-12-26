import { appError, err, ok, uuidv7, z, type AppError, type CommandContext, type Gauge, type Counter, type Id, type ReadScope, type Result, type WriteScope, receivedFrom } from '@classrup/kernel';
import { resolveCurrency, type CurrencyDef } from '../../valuation/currency/index.ts';
import {
  CORE_CONTEXT_TYPES,
  DEAL_CANCEL_SCHEMA,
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
  claimStatusSchema,
  cleanPlainText,
  codePointLen,
  computeCompletionCid,
  computeDealCid,
  contextRefSchema,
  dealAssetDescriptorSchema,
  dealObligationSchema,
  dealPartySchema,
  dealRecipientSchema,
  deriveDealId,
  deriveDealStream,
  disputeClaimReasonSchema,
  moneyWireSchema,
  noncustodialErrors,
  paymentMethodSchema,
  storedStatementEnvelopeSchema,
  verifyStatementSignature,
  type Deal,
  type DealAssetDescriptor,
  type DealContextRef,
  type DealObligation,
  type DealParty,
  type DealRecipient,
  type PaymentClaim,
  type PeerSyncState,
  type StoredStatementEnvelope,
} from './schema.ts';
import type {
  NoncustodialOptions,
  QuarantineState,
  StatementHandlerPort,
  StatementIngestResult,
} from './types.ts';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
export const QUARANTINE_MAX_ENTRIES = 500;
export const QUARANTINE_MAX_BYTES = 5 * 1024 * 1024;
const PARTY_HOURLY_LIMIT = 20;
const PARTY_DAILY_LIMIT = 200;

export function createQuarantineState(): QuarantineState {
  return {
    entries: [],
    totalBytes: 0,
    buffered: [],
    seenCids: new Set(),
    knownPartyDids: new Set(),
    chainMap: new Map(),
    partyHourWindows: new Map(),
    partyDayWindows: new Map(),
    quarantinedCount: 0,
    forksCount: 0,
    droppedCount: 0,
    evictedCount: 0,
    byReason: new Map(),
  };
}

export function descriptorMatchesCurrency(desc: DealAssetDescriptor, def: CurrencyDef): boolean {
  if (desc.code !== def.code || desc.kind !== def.kind || desc.decimals !== def.decimals) return false;
  if ((desc.chainId ?? undefined) !== (def.chainId ?? undefined)) return false;
  if ((desc.contract ?? undefined) !== (def.contract ?? undefined)) return false;
  return true;
}

export function validateObligationCurrencies(
  tx: ReadScope,
  obligations: readonly DealObligation[],
): Result<void, AppError> {
  for (const ob of obligations) {
    const resolved = resolveCurrency(tx, ob.amount.currency, true);
    if (!resolved.ok) {
      return err(noncustodialErrors.make('COMMERCE_CURRENCY_MISMATCH', { params: { currency: ob.amount.currency } }));
    }
    const def = resolved.value;
    if (def.kind === 'crypto' || def.snapshotVersion === undefined) {
      if (!ob.asset || !descriptorMatchesCurrency(ob.asset, def)) {
        return err(noncustodialErrors.make('COMMERCE_CURRENCY_MISMATCH', { params: { currency: ob.amount.currency } }));
      }
    } else if (ob.asset && !descriptorMatchesCurrency(ob.asset, def)) {
      return err(noncustodialErrors.make('COMMERCE_CURRENCY_MISMATCH', { params: { currency: ob.amount.currency } }));
    }
  }
  return ok(undefined);
}

export function isContextTypeSupported(ctxType: string, options: NoncustodialOptions): boolean {
  if ((CORE_CONTEXT_TYPES as readonly string[]).includes(ctxType)) return true;
  const registered = options.contextTerms.registeredTypes?.() ?? [];
  return registered.includes(ctxType);
}

export function checkListingFeeInvariants(
  contextRef: DealContextRef,
  obligations: readonly DealObligation[],
  options: NoncustodialOptions,
): Result<void, AppError> {
  if (contextRef.type !== 'listing_fee') return ok(undefined);
  const tc = options.tenantConfig?.get(options.relayHost);
  if (!tc || !tc.promotion.operatorDid || !tc.operatorKeys.includes(tc.promotion.operatorDid)) {
    return err(noncustodialErrors.make('COMMERCE_DEAL_PARTY_INVALID', { params: { reason: 'operator_unconfigured' } }));
  }
  for (const ob of obligations) {
    if (ob.payeeId !== tc.promotion.operatorDid) {
      return err(noncustodialErrors.make('COMMERCE_DEAL_PARTY_INVALID', { params: { reason: 'listing_fee_payee_not_operator' } }));
    }
    if (!ob.allowedMethods.every((m) => m === 'crypto' || m === 'external')) {
      return err(noncustodialErrors.make('COMMERCE_DEAL_PARTY_INVALID', { params: { reason: 'listing_fee_cash_disallowed' } }));
    }
  }
  return ok(undefined);
}

export function validateDealPartiesAndObligations(
  parties: readonly DealParty[],
  obligations: readonly DealObligation[],
): Result<void, AppError> {
  const byDid = new Map<string, DealParty['role']>();
  for (const p of parties) {
    if (byDid.has(p.did)) return err(noncustodialErrors.make('COMMERCE_DEAL_PARTY_INVALID', { params: { reason: 'duplicate_party' } }));
    byDid.set(p.did, p.role);
  }
  for (const ob of obligations) {
    if (ob.payerId === ob.payeeId) {
      return err(noncustodialErrors.make('COMMERCE_DEAL_PARTY_INVALID', { params: { reason: 'payer_equals_payee' } }));
    }
    const payerRole = byDid.get(ob.payerId);
    const payeeRole = byDid.get(ob.payeeId);
    if (!payerRole || (payerRole !== 'payer' && payerRole !== 'both')) {
      return err(noncustodialErrors.make('COMMERCE_DEAL_PARTY_INVALID', { params: { reason: 'invalid_payer_party' } }));
    }
    if (!payeeRole || (payeeRole !== 'payee' && payeeRole !== 'both')) {
      return err(noncustodialErrors.make('COMMERCE_DEAL_PARTY_INVALID', { params: { reason: 'invalid_payee_party' } }));
    }
  }
  return ok(undefined);
}

export function bumpReason(q: QuarantineState, reason: string): void {
  q.byReason.set(reason, (q.byReason.get(reason) ?? 0) + 1);
}

export function recordChainPosition(q: QuarantineState, env: StoredStatementEnvelope, stream: string): void {
  q.seenCids.add(env.cid);
  const signerKey = typeof env.ext?.['signerKey'] === 'string' ? env.ext['signerKey'] : env.author;
  const cKey = `${env.author}:${signerKey}:${stream}`;
  let entry = q.chainMap.get(cKey);
  if (!entry) {
    entry = { bySeq: new Map(), byPrev: new Map() };
    q.chainMap.set(cKey, entry);
  }
  entry.bySeq.set(env.seq, env.cid);
  entry.byPrev.set(env.prev ?? 'ROOT', env.cid);
}

export function checkChainPosition(
  q: QuarantineState,
  env: StoredStatementEnvelope,
  stream: string,
): 'ok' | 'duplicate' | 'fork' | 'missing_prev' {
  if (q.seenCids.has(env.cid)) return 'duplicate';
  const signerKey = typeof env.ext?.['signerKey'] === 'string' ? env.ext['signerKey'] : env.author;
  const cKey = `${env.author}:${signerKey}:${stream}`;
  const entry = q.chainMap.get(cKey);
  if (entry) {
    const atSeq = entry.bySeq.get(env.seq);
    if (atSeq !== undefined && atSeq !== env.cid) return 'fork';
    const prevKey = env.prev ?? 'ROOT';
    const atPrev = entry.byPrev.get(prevKey);
    if (atPrev !== undefined && atPrev !== env.cid) return 'fork';
  }
  if (env.prev !== null && !q.seenCids.has(env.prev)) {
    return 'missing_prev';
  }
  return 'ok';
}

function checkWindow(map: Map<string, number[]>, did: string, nowMs: number, windowMs: number, limit: number): boolean {
  let list = map.get(did);
  if (!list) {
    list = [];
    map.set(did, list);
  }
  const cutoff = nowMs - windowMs;
  while (list.length > 0 && list[0]! <= cutoff) list.shift();
  if (list.length >= limit) return false;
  list.push(nowMs);
  return true;
}

export function checkPartyRateLimit(q: QuarantineState, did: string, nowMs: number): boolean {
  const hrOk = checkWindow(q.partyHourWindows, did, nowMs, HOUR_MS, PARTY_HOURLY_LIMIT);
  if (!hrOk) return false;
  return checkWindow(q.partyDayWindows, did, nowMs, DAY_MS, PARTY_DAILY_LIMIT);
}

export interface IngestHooks {
  readonly qState: QuarantineState;
  readonly options: NoncustodialOptions;
  readonly vaultId: Id<string>;
  readonly findDeal: (tx: ReadScope, dealId: string) => Deal | undefined;
  readonly putDeal: (tx: WriteScope, deal: Deal, expectedRevision: number) => Result<Deal, AppError>;
  readonly findClaim: (tx: ReadScope, claimId: string) => { data: PaymentClaim; revision: number } | undefined;
  readonly findClaimsForDeal: (tx: ReadScope, dealId: string) => PaymentClaim[];
  readonly putClaim: (tx: WriteScope, claim: PaymentClaim, expectedRevision: number) => Result<PaymentClaim, AppError>;
  readonly findAnyKnownPartyDeal: (tx: ReadScope, did: string) => boolean;
  readonly evaluateAndCompleteDeal: (
    ctx: Pick<CommandContext, 'tx' | 'clock' | 'ids' | 'emit' | 'log'>,
    deal: Deal,
  ) => Result<Deal, AppError>;
  readonly emitDealOpened: (ctx: Pick<CommandContext, 'emit'>, deal: Deal, openedById: string) => void;
  readonly emitDealCancelled: (ctx: Pick<CommandContext, 'emit'>, deal: Deal) => void;
  readonly emitClaimed: (ctx: Pick<CommandContext, 'emit'>, claim: PaymentClaim, deal: Deal) => void;
  readonly emitAcknowledged: (ctx: Pick<CommandContext, 'emit'>, claim: PaymentClaim, deal: Deal, acknowledgedBy: string, source: 'counterparty' | 'chain') => void;
  readonly emitDisputed: (ctx: Pick<CommandContext, 'emit'>, claim: PaymentClaim, deal: Deal, actorId: string, reason: 'not_received' | 'amount_wrong' | 'other') => void;
  readonly handlers: ReadonlyMap<string, StatementHandlerPort>;
  readonly metrics: {
    readonly dealsCounter?: Counter;
    readonly claimsCounter?: Counter;
    readonly statementsCounter?: Counter;
    readonly quarantineEntriesGauge?: Gauge;
    readonly quarantineBytesGauge?: Gauge;
  };
}

const dealPayloadSchema = z.strictObject({
  id: z.string().regex(UUID_ANY_RE),
  contextRef: contextRefSchema,
  contextCid: z.string().min(1).max(200),
  parties: z.array(dealPartySchema).min(2).max(20),
  obligations: z.array(dealObligationSchema).min(1).max(10),
  dealCid: z.string().min(1).max(200),
  expiresAt: z.string().min(1).max(64),
  openerRole: z.string().min(1).max(64).optional(),
  recipients: z.array(dealRecipientSchema).max(20).optional(),
});

const claimPayloadSchema = z.strictObject({
  id: uuidv7(),
  dealId: z.string().regex(UUID_ANY_RE),
  obligationId: z.string().min(1).max(64),
  method: paymentMethodSchema,
  amount: moneyWireSchema,
  payerId: z.string().min(1).max(200),
  payeeId: z.string().min(1).max(200),
  claimedAt: z.string().min(1).max(64),
  txRef: z.string().max(140).optional(),
  note: z.string().max(1120).optional(),
  methodRef: z.union([
    z.strictObject({ termsCid: z.string().min(1).max(200) }),
    z.strictObject({ requestId: z.string().regex(UUID_ANY_RE), requestCid: z.string().min(1).max(200) }),
  ]).optional(),
  asset: dealAssetDescriptorSchema.optional(),
});

const ackPayloadSchema = z.strictObject({
  claimId: uuidv7(),
  dealId: z.string().regex(UUID_ANY_RE),
  method: paymentMethodSchema,
  verificationSource: z.enum(['counterparty', 'chain']),
  verification: z.strictObject({
    chainId: z.string().min(1).max(64).optional(),
    confirmations: z.int().min(0).optional(),
    requiredConfirmations: z.int().min(1).optional(),
    finalityPolicy: z.string().min(1).max(64).optional(),
    checkedAt: z.string().max(64).optional(),
    verifierVersion: z.string().max(256).optional(),
  }).optional(),
  note: z.string().max(1120).optional(),
});

const disputePayloadSchema = z.strictObject({
  claimId: uuidv7(),
  dealId: z.string().regex(UUID_ANY_RE),
  reason: disputeClaimReasonSchema,
  note: z.string().max(1120).optional(),
});

const cancelPayloadSchema = z.strictObject({
  dealId: z.string().regex(UUID_ANY_RE),
  mode: cancelModeSchema,
  reason: cancelReasonSchema,
});

const completionPayloadSchema = z.strictObject({
  dealId: z.string().regex(UUID_ANY_RE),
  dealCid: z.string().min(1).max(200),
  outcome: z.literal('completed'),
});

function updateQuarantineGauges(hooks: IngestHooks): void {
  hooks.metrics.quarantineEntriesGauge?.set({ module: NONCUSTODIAL_MODULE }, hooks.qState.entries.length);
  hooks.metrics.quarantineBytesGauge?.set({ module: NONCUSTODIAL_MODULE }, hooks.qState.totalBytes);
}

function quarantineStatement(
  ctx: Pick<CommandContext, 'log' | 'correlationId' | 'clock'>,
  hooks: IngestHooks,
  env: StoredStatementEnvelope,
  reason: string,
  isKnownParty: boolean,
): StatementIngestResult {
  const size = new TextEncoder().encode(JSON.stringify(env)).length;
  const full = hooks.qState.entries.length >= QUARANTINE_MAX_ENTRIES || hooks.qState.totalBytes + size > QUARANTINE_MAX_BYTES;
  if (full && !isKnownParty) {
    hooks.qState.droppedCount++;
    bumpReason(hooks.qState, 'quarantine_full_non_party');
    hooks.metrics.statementsCounter?.inc({ module: NONCUSTODIAL_MODULE, outcome: 'dropped' });
    return { outcome: 'dropped', reason: 'quarantine_full_non_party' };
  }
  while (hooks.qState.entries.length >= QUARANTINE_MAX_ENTRIES || hooks.qState.totalBytes + size > QUARANTINE_MAX_BYTES) {
    const oldest = hooks.qState.entries.shift();
    if (!oldest) break;
    hooks.qState.totalBytes -= oldest.bytes;
    hooks.qState.evictedCount++;
  }
  hooks.qState.entries.push({
    cid: env.cid,
    bytes: size,
    reason,
    author: env.author,
    storedAt: ctx.clock.now(),
    envelope: env,
  });
  hooks.qState.totalBytes += size;
  hooks.qState.quarantinedCount++;
  bumpReason(hooks.qState, reason);
  hooks.metrics.statementsCounter?.inc({ module: NONCUSTODIAL_MODULE, outcome: 'quarantined' });
  updateQuarantineGauges(hooks);
  ctx.log.warn('statement.quarantined', { cid: env.cid, reason, correlationId: ctx.correlationId });
  return { outcome: 'quarantined', reason };
}

function bufferStatement(
  hooks: IngestHooks,
  env: StoredStatementEnvelope,
  dealId: string,
  reason: 'deal_unknown' | 'parent_unknown' | 'context_unavailable',
  nowMs: number,
): StatementIngestResult {
  if (!hooks.qState.buffered.some((b) => b.cid === env.cid)) {
    hooks.qState.buffered.push({ cid: env.cid, dealId, reason, receivedAt: nowMs, envelope: env });
    bumpReason(hooks.qState, reason);
  }
  hooks.metrics.statementsCounter?.inc({ module: NONCUSTODIAL_MODULE, outcome: 'buffered' });
  return { outcome: 'buffered', reason };
}

function extractDealIdFromEnvelope(env: StoredStatementEnvelope, hooks: IngestHooks, tx: ReadScope): string | undefined {
  const p = env.payload;
  if (p !== null && typeof p === 'object' && !Array.isArray(p)) {
    const obj = p as Record<string, unknown>;
    if (env.type === DEAL_SCHEMA && typeof obj['id'] === 'string') return obj['id'];
    if (typeof obj['dealId'] === 'string') return obj['dealId'];
    if (typeof obj['claimId'] === 'string') {
      const claim = hooks.findClaim(tx, obj['claimId']);
      if (claim) return claim.data.dealId;
    }
  }
  return undefined;
}

export function ingestStatement(
  ctx: Pick<CommandContext, 'tx' | 'clock' | 'ids' | 'emit' | 'log' | 'correlationId'>,
  hooks: IngestHooks,
  rawEnvelope: unknown,
  fromBuffer = false,
): Result<StatementIngestResult, AppError> {
  if (rawEnvelope !== null && typeof rawEnvelope === 'object' && !Array.isArray(rawEnvelope)) {
    const typeField = (rawEnvelope as Record<string, unknown>)['type'];
    if (typeField === 'classrup.commerce.fx_quote_revocation/v1') {
      hooks.qState.droppedCount++;
      bumpReason(hooks.qState, 'not_deal_scoped');
      hooks.metrics.statementsCounter?.inc({ module: NONCUSTODIAL_MODULE, outcome: 'dropped' });
      return ok({ outcome: 'dropped', reason: 'not_deal_scoped' });
    }
    const verField = (rawEnvelope as Record<string, unknown>)['v'];
    if (verField !== undefined && verField !== 1) {
      hooks.qState.quarantinedCount++;
      bumpReason(hooks.qState, 'UNSUPPORTED_SCHEMA_VERSION');
      return ok({ outcome: 'quarantined', reason: 'UNSUPPORTED_SCHEMA_VERSION' });
    }
  }

  const parsedEnv = storedStatementEnvelopeSchema.safeParse(rawEnvelope);
  if (!parsedEnv.success) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'envelope', code: 'INVALID_ENVELOPE' }] }));
  }
  const env = parsedEnv.data;
  const nowMs = ctx.clock.now();
  const nowIso = ctx.clock.iso();

  if (hooks.qState.seenCids.has(env.cid)) {
    hooks.metrics.statementsCounter?.inc({ module: NONCUSTODIAL_MODULE, outcome: 'duplicate' });
    return ok({ outcome: 'duplicate' });
  }

  const knownParty = hooks.findAnyKnownPartyDeal(ctx.tx, env.author);

  // DoS guard: when a non-Deal statement targets a locally known Deal and its unblocked author is neither a party to
  // this Deal nor any local Deal, it is quarantined with COMMERCE_STATEMENT_INVALID regardless of signature validity.
  if (env.type !== DEAL_SCHEMA && !knownParty) {
    const preDealId = extractDealIdFromEnvelope(env, hooks, ctx.tx);
    const preDeal = preDealId && UUID_ANY_RE.test(preDealId) ? hooks.findDeal(ctx.tx, preDealId) : undefined;
    if (
      preDeal
      && !preDeal.parties.some((p) => p.did === env.author)
      && !(hooks.options.blockPort?.isBlockedEither(hooks.options.localPrincipal(), env.author) ?? false)
    ) {
      return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_STATEMENT_INVALID', false));
    }
  }

  if (!verifyStatementSignature(env)) {
    return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_STATEMENT_INVALID', knownParty));
  }
  const keyActive = hooks.options.keyStatus ? hooks.options.keyStatus.isActive(env.author, undefined, nowMs) : true;
  if (!keyActive) {
    return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_STATEMENT_INVALID', knownParty));
  }
  // EVT-9: from here on the statement is verified, and what it changes is the sender's doing.
  ctx = receivedFrom(ctx, env, hooks.options.localPrincipal());

  // Handle Deal creation/mirroring statements
  if (env.type === DEAL_SCHEMA) {
    const pRes = dealPayloadSchema.safeParse(env.payload);
    if (!pRes.success) {
      return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_STATEMENT_INVALID', knownParty));
    }
    const dp = pRes.data;
    const expectedDealId = deriveDealId(dp.contextRef, dp.contextCid);
    const expectedDealCid = computeDealCid({
      contextRef: dp.contextRef,
      contextCid: dp.contextCid,
      parties: dp.parties,
      obligations: dp.obligations,
    });
    if (dp.id !== expectedDealId || dp.dealCid !== expectedDealCid) {
      return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_DEAL_CONTEXT_CONFLICT', knownParty));
    }
    if (env.ext?.['stream'] !== undefined && env.ext['stream'] !== deriveDealStream(dp.id)) {
      return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_STATEMENT_INVALID', knownParty));
    }
    if (!isContextTypeSupported(dp.contextRef.type, hooks.options)) {
      return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_CONTEXT_UNKNOWN', knownParty));
    }

    // N7 / N7a block check before mirroring
    const localDid = hooks.options.localPrincipal();
    const blocked = hooks.options.blockPort?.isBlockedEither(localDid, env.author) ?? false;
    const exempt = hooks.options.contextTerms.blockExempt?.(dp.contextRef, dp.contextCid, env.author) ?? false;
    if (blocked && !exempt) {
      hooks.qState.droppedCount++;
      bumpReason(hooks.qState, 'dropped_silent');
      hooks.metrics.statementsCounter?.inc({ module: NONCUSTODIAL_MODULE, outcome: 'dropped' });
      return ok({ outcome: 'dropped', reason: 'dropped_silent' });
    }

    const ctxResolved = hooks.options.contextTerms.resolveContext(dp.contextRef, dp.contextCid, ctx.tx);
    if (!ctxResolved.ok) {
      if (ctxResolved.error.code === 'DEPENDENCY_UNAVAILABLE') {
        return ok(bufferStatement(hooks, env, dp.id, 'context_unavailable', nowMs));
      }
      return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_CONTEXT_UNKNOWN', knownParty));
    }

    // V13 opener role check
    if (env.author !== ctxResolved.value.openerDid) {
      return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_STATEMENT_INVALID', knownParty));
    }

    // V03 + V15 + V16 before contextTerms.verify
    const pCheck = validateDealPartiesAndObligations(dp.parties, dp.obligations);
    if (!pCheck.ok) {
      return ok(quarantineStatement(ctx, hooks, env, pCheck.error.code, knownParty));
    }
    const feeCheck = checkListingFeeInvariants(dp.contextRef, dp.obligations, hooks.options);
    if (!feeCheck.ok) {
      return ok(quarantineStatement(ctx, hooks, env, feeCheck.error.code, knownParty));
    }
    const curCheck = validateObligationCurrencies(ctx.tx, dp.obligations);
    if (!curCheck.ok) {
      return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_CURRENCY_MISMATCH', knownParty));
    }

    // V12 ContextTermsPort verify
    const verified = hooks.options.contextTerms.verify(dp.contextRef, dp.contextCid, dp.parties, dp.obligations, ctx.tx);
    if (!verified.ok) {
      return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_DEAL_CONTEXT_CONFLICT', knownParty));
    }

    const existing = hooks.findDeal(ctx.tx, dp.id);
    if (existing) {
      if (existing.dealCid !== dp.dealCid) {
        return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_DEAL_CONTEXT_CONFLICT', true));
      }
      recordChainPosition(hooks.qState, env, deriveDealStream(dp.id));
      return ok({ outcome: 'duplicate' });
    }

    let extRecipients: readonly DealRecipient[];
    if (Array.isArray(dp.recipients) && dp.recipients.length > 0) {
      extRecipients = dp.recipients;
    } else if (env.ext?.['recipients'] !== undefined) {
      const parsedRecipients = z.array(dealRecipientSchema).max(20).safeParse(env.ext['recipients']);
      if (!parsedRecipients.success) {
        return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_STATEMENT_INVALID', true));
      }
      extRecipients = parsedRecipients.data;
    } else {
      extRecipients = dp.parties.filter((p) => p.did !== localDid).map((p) => ({ did: p.did, mailboxId: `mb-${p.did.slice(-8)}` }));
    }

    const peerSync: Record<string, PeerSyncState> = {};
    for (const r of extRecipients) peerSync[r.did] = 'peer_accepted';
    peerSync[env.author] = 'peer_accepted';

    const deal: Deal = {
      id: dp.id,
      vaultId: hooks.vaultId,
      contextRef: dp.contextRef,
      contextCid: dp.contextCid,
      parties: dp.parties,
      recipients: extRecipients.length > 0 ? [...extRecipients] : [{ did: env.author, mailboxId: `mb-${env.author.slice(-8)}` }],
      openerRole: dp.openerRole ?? hooks.options.contextTerms.openerRole?.(dp.contextRef.type) ?? 'opener',
      obligations: dp.obligations,
      status: 'open',
      openCaseIds: [],
      disputeFlag: false,
      expiresAt: dp.expiresAt,
      dealCid: dp.dealCid,
      peerSync,
      cancelSigners: [],
      dealEnvelope: env,
      notificationsSuppressed: blocked && exempt ? true : undefined,
      lastActivityAt: nowIso,
      revision: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const saved = hooks.putDeal(ctx.tx, deal, 0);
    if (!saved.ok) return saved;
    recordChainPosition(hooks.qState, env, deriveDealStream(deal.id));
    hooks.emitDealOpened(ctx, deal, env.author);
    hooks.metrics.dealsCounter?.inc({ module: NONCUSTODIAL_MODULE, outcome: 'opened' });
    hooks.metrics.statementsCounter?.inc({ module: NONCUSTODIAL_MODULE, outcome: 'applied' });
    drainBufferedForDeal(ctx, hooks, deal.id);
    return ok({ outcome: 'applied', ...(blocked && exempt ? { notificationsSuppressed: true } : {}) });
  }

  // Non-deal statements: resolve Deal
  const dealId = extractDealIdFromEnvelope(env, hooks, ctx.tx);
  if (!dealId || !UUID_ANY_RE.test(dealId)) {
    return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_STATEMENT_INVALID', knownParty));
  }
  const deal = hooks.findDeal(ctx.tx, dealId);
  if (!deal) {
    // Check blocked non-exempt before buffering
    const localDid = hooks.options.localPrincipal();
    if (hooks.options.blockPort?.isBlockedEither(localDid, env.author)) {
      hooks.qState.droppedCount++;
      bumpReason(hooks.qState, 'dropped_silent');
      hooks.metrics.statementsCounter?.inc({ module: NONCUSTODIAL_MODULE, outcome: 'dropped' });
      return ok({ outcome: 'dropped', reason: 'dropped_silent' });
    }
    const isSupportedType =
      env.type === PAYMENT_CLAIM_SCHEMA
      || env.type === PAYMENT_ACK_SCHEMA
      || env.type === PAYMENT_DISPUTE_SCHEMA
      || env.type === DEAL_CANCEL_SCHEMA
      || env.type === DEAL_COMPLETION_SCHEMA
      || hooks.handlers.has(env.type);
    if (!isSupportedType) {
      return ok(quarantineStatement(ctx, hooks, env, 'type_unregistered', knownParty));
    }
    const isPartyToAny = knownParty;
    const capFull = hooks.qState.entries.length >= QUARANTINE_MAX_ENTRIES || hooks.qState.totalBytes >= QUARANTINE_MAX_BYTES;
    if (capFull && !isPartyToAny) {
      hooks.qState.droppedCount++;
      bumpReason(hooks.qState, 'quarantine_full_non_party');
      return ok({ outcome: 'dropped', reason: 'quarantine_full_non_party' });
    }
    return ok(bufferStatement(hooks, env, dealId, 'deal_unknown', nowMs));
  }

  // Deal exists locally: check party membership & N7 / N7a block rule
  const isDealParty = deal.parties.some((p) => p.did === env.author);
  const localDid = hooks.options.localPrincipal();
  const isBlocked = hooks.options.blockPort?.isBlockedEither(localDid, env.author) ?? false;
  const openDispute = deal.openCaseIds.length > 0;
  const exempt = hooks.options.contextTerms.blockExempt?.(deal.contextRef, deal.contextCid, env.author) ?? false;
  if (isBlocked && !openDispute && !exempt) {
    hooks.qState.droppedCount++;
    bumpReason(hooks.qState, 'dropped_silent');
    hooks.metrics.statementsCounter?.inc({ module: NONCUSTODIAL_MODULE, outcome: 'dropped' });
    return ok({ outcome: 'dropped', reason: 'dropped_silent' });
  }
  const suppressNotify = isBlocked && (openDispute || exempt);

  if (!isDealParty) {
    return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_STATEMENT_INVALID', false));
  }

  // Verify stream matches Deal stream
  const expectedStream = deriveDealStream(deal.id);
  if (env.ext?.['stream'] !== undefined && env.ext['stream'] !== expectedStream) {
    return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_STATEMENT_INVALID', true));
  }

  // Known-party rate limit (skip on buffered replay so replayed queue items aren't double-counted)
  if (!fromBuffer && !checkPartyRateLimit(hooks.qState, env.author, nowMs)) {
    return ok(quarantineStatement(ctx, hooks, env, 'rate_limited', true));
  }

  // Known statement type check BEFORE chain fork check so unknown types quarantine cleanly
  const isCoreNonDeal =
    env.type === PAYMENT_CLAIM_SCHEMA
    || env.type === PAYMENT_ACK_SCHEMA
    || env.type === PAYMENT_DISPUTE_SCHEMA
    || env.type === DEAL_CANCEL_SCHEMA
    || env.type === DEAL_COMPLETION_SCHEMA;
  const customHandler = hooks.handlers.get(env.type);
  if (!isCoreNonDeal && !customHandler) {
    return ok(quarantineStatement(ctx, hooks, env, 'type_unregistered', true));
  }

  // Chain fork / ordering check
  const chainPos = checkChainPosition(hooks.qState, env, expectedStream);
  if (chainPos === 'duplicate') {
    hooks.metrics.statementsCounter?.inc({ module: NONCUSTODIAL_MODULE, outcome: 'duplicate' });
    return ok({ outcome: 'duplicate' });
  }
  if (chainPos === 'fork') {
    hooks.qState.forksCount++;
    hooks.qState.quarantinedCount++;
    bumpReason(hooks.qState, 'COMMERCE_STATEMENT_FORK');
    hooks.metrics.statementsCounter?.inc({ module: NONCUSTODIAL_MODULE, outcome: 'fork' });

    // Freeze any affected claim (by claimId in payload or matching author's seq/prev claim)
    const pObj = (env.payload !== null && typeof env.payload === 'object' ? env.payload : {}) as Record<string, unknown>;
    const targetClaimId = typeof pObj['claimId'] === 'string'
      ? pObj['claimId']
      : typeof pObj['id'] === 'string'
        ? pObj['id']
        : undefined;
    if (targetClaimId) {
      const existingClaim = hooks.findClaim(ctx.tx, targetClaimId);
      if (existingClaim && !existingClaim.data.forkDetected) {
        const conf = new Set(existingClaim.data.conflictingCids ?? []);
        if (existingClaim.data.claimCid) conf.add(existingClaim.data.claimCid);
        conf.add(env.cid);
        const putRes = hooks.putClaim(ctx.tx, {
          ...existingClaim.data,
          forkDetected: true,
          conflictingCids: [...conf].slice(0, 10),
          revision: existingClaim.revision + 1,
        }, existingClaim.revision);
        if (!putRes.ok) return putRes;
      }
    }
    return ok({ outcome: 'quarantined', reason: 'COMMERCE_STATEMENT_FORK' });
  }
  if (chainPos === 'missing_prev') {
    return ok(bufferStatement(hooks, env, deal.id, 'parent_unknown', nowMs));
  }

  // Dispatch registered handler (F09.S01.M02, F09.S01.M03, F09.S02.M01, F09.S02.M02)
  if (customHandler) {
    const reqRole = customHandler.signerRole(env.type);
    const hasRole = reqRole === 'party' || reqRole === 'mediator_or_party'
      ? isDealParty
      : deal.parties.some((p) => p.did === env.author && (p.role === reqRole || p.role === 'both'));
    if (!hasRole) {
      return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_STATEMENT_INVALID', true));
    }
    const hRes = customHandler.apply(ctx.tx, env, deal);
    if (!hRes.ok) return hRes;
    if (hRes.value.outcome === 'quarantined') {
      return ok(quarantineStatement(ctx, hooks, env, hRes.value.reason ?? 'COMMERCE_STATEMENT_INVALID', true));
    }
    if (hRes.value.outcome === 'duplicate') {
      return ok({ outcome: 'duplicate', handler: env.type });
    }
    recordChainPosition(hooks.qState, env, expectedStream);
    hooks.metrics.statementsCounter?.inc({ module: NONCUSTODIAL_MODULE, outcome: 'dispatched' });
    drainBufferedForDeal(ctx, hooks, deal.id);
    return ok({ outcome: 'dispatched', handler: env.type, ...(suppressNotify ? { notificationsSuppressed: true } : {}) });
  }

  // Core statement handlers
  if (env.type === PAYMENT_CLAIM_SCHEMA) {
    const pRes = claimPayloadSchema.safeParse(env.payload);
    if (!pRes.success) return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_STATEMENT_INVALID', true));
    const cp = pRes.data;
    const ob = deal.obligations.find((o) => o.obligationId === cp.obligationId);
    if (!ob || cp.payerId !== env.author || ob.payerId !== cp.payerId || ob.payeeId !== cp.payeeId) {
      return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_STATEMENT_INVALID', true));
    }
    if (cp.amount.currency !== ob.amount.currency || !ob.allowedMethods.includes(cp.method)) {
      return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_CLAIM_METHOD_NOT_ALLOWED', true));
    }
    const curCheck = validateObligationCurrencies(ctx.tx, [{ ...ob, amount: cp.amount, ...(cp.asset ? { asset: cp.asset } : {}) }]);
    if (!curCheck.ok) {
      return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_CURRENCY_MISMATCH', true));
    }
    const existingClaim = hooks.findClaim(ctx.tx, cp.id);
    if (existingClaim) {
      if (existingClaim.data.claimCid && existingClaim.data.claimCid !== env.cid) {
        // Different claim body under same claim ID -> fork
        const conf = new Set(existingClaim.data.conflictingCids ?? []);
        conf.add(existingClaim.data.claimCid);
        conf.add(env.cid);
        const putRes = hooks.putClaim(ctx.tx, {
          ...existingClaim.data,
          forkDetected: true,
          conflictingCids: [...conf].slice(0, 10),
          revision: existingClaim.revision + 1,
        }, existingClaim.revision);
        if (!putRes.ok) return putRes;
        hooks.qState.forksCount++;
        bumpReason(hooks.qState, 'COMMERCE_STATEMENT_FORK');
        return ok({ outcome: 'quarantined', reason: 'COMMERCE_STATEMENT_FORK' });
      }
      recordChainPosition(hooks.qState, env, expectedStream);
      return ok({ outcome: 'duplicate' });
    }
    const existingForOb = hooks.findClaimsForDeal(ctx.tx, deal.id).filter((c) => c.obligationId === cp.obligationId);
    if (existingForOb.length >= 10) {
      return ok(quarantineStatement(ctx, hooks, env, 'rate_limited', true));
    }

    const newClaim: PaymentClaim = {
      id: cp.id,
      vaultId: hooks.vaultId,
      dealId: deal.id,
      obligationId: cp.obligationId,
      contextRef: deal.contextRef,
      method: cp.method,
      amount: cp.amount,
      ...(cp.asset ? { asset: cp.asset } : {}),
      ...(cp.methodRef ? { methodRef: cp.methodRef } : {}),
      payerId: cp.payerId,
      payeeId: cp.payeeId,
      claimedAt: cp.claimedAt,
      receivedAt: nowIso,
      ...(cp.txRef ? { txRef: cp.txRef } : {}),
      ...(cp.note ? { note: cp.note } : {}),
      status: 'claimed',
      verification: { source: 'self' },
      lastProgressAt: nowIso,
      claimCid: env.cid,
      seq: env.seq,
      ...(env.prev ? { prev: env.prev } : {}),
      forkDetected: false,
      claimEnvelope: env,
      ...(suppressNotify ? { notificationsSuppressed: true } : {}),
      peerSync: 'peer_accepted',
      revision: 1,
    };
    const saved = hooks.putClaim(ctx.tx, newClaim, 0);
    if (!saved.ok) return saved;
    recordChainPosition(hooks.qState, env, expectedStream);
    hooks.emitClaimed(ctx, newClaim, deal);
    hooks.metrics.claimsCounter?.inc({ module: NONCUSTODIAL_MODULE, outcome: 'claimed' });
    hooks.metrics.statementsCounter?.inc({ module: NONCUSTODIAL_MODULE, outcome: 'applied' });
    drainBufferedForDeal(ctx, hooks, deal.id);
    return ok({ outcome: 'applied', ...(suppressNotify ? { notificationsSuppressed: true } : {}) });
  }

  if (env.type === PAYMENT_ACK_SCHEMA) {
    const pRes = ackPayloadSchema.safeParse(env.payload);
    if (!pRes.success) return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_STATEMENT_INVALID', true));
    const ap = pRes.data;
    const claimRec = hooks.findClaim(ctx.tx, ap.claimId);
    if (!claimRec) {
      return ok(bufferStatement(hooks, env, deal.id, 'parent_unknown', nowMs));
    }
    const c = claimRec.data;
    if (c.dealId !== deal.id || env.author !== c.payeeId) {
      return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_STATEMENT_INVALID', true));
    }
    if (c.method === 'crypto' && ap.verificationSource !== 'chain') {
      return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_CLAIM_METHOD_NOT_ALLOWED', true));
    }
    if (c.method !== 'crypto' && ap.verificationSource !== 'counterparty') {
      return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_CLAIM_METHOD_NOT_ALLOWED', true));
    }
    if (c.forkDetected) {
      return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_STATEMENT_FORK', true));
    }
    if (c.ackCid === env.cid) {
      recordChainPosition(hooks.qState, env, expectedStream);
      return ok({ outcome: 'duplicate' });
    }

    // Late ack on a claim this vault already expired or failed: keep it as evidence, never re-activate.
    if (c.status === 'expired' || c.status === 'failed') {
      const updated = hooks.putClaim(ctx.tx, {
        ...c,
        ackCid: env.cid,
        ackEnvelope: env,
        ...(suppressNotify ? { notificationsSuppressed: true } : {}),
        revision: claimRec.revision + 1,
      }, claimRec.revision);
      if (!updated.ok) return updated;
      recordChainPosition(hooks.qState, env, expectedStream);
      return ok({ outcome: 'applied', ...(suppressNotify ? { notificationsSuppressed: true } : {}) });
    }

    const nextStatus = c.method === 'crypto' ? 'final' : 'acknowledged';
    const nextClaim: PaymentClaim = {
      ...c,
      status: nextStatus,
      verification: {
        ...c.verification,
        source: ap.verificationSource,
        ...(ap.verification?.chainId ? { chainId: ap.verification.chainId } : {}),
        ...(ap.verification?.confirmations !== undefined ? { confirmations: ap.verification.confirmations } : {}),
        ...(ap.verification?.requiredConfirmations !== undefined ? { requiredConfirmations: ap.verification.requiredConfirmations } : {}),
        ...(ap.verification?.finalityPolicy ? { finalityPolicy: ap.verification.finalityPolicy } : {}),
        checkedAt: ap.verification?.checkedAt ?? nowIso,
      },
      ackCid: env.cid,
      ackEnvelope: env,
      lastProgressAt: nowIso,
      ...(suppressNotify ? { notificationsSuppressed: true } : {}),
      revision: claimRec.revision + 1,
    };
    const putClaimRes = hooks.putClaim(ctx.tx, nextClaim, claimRec.revision);
    if (!putClaimRes.ok) return putClaimRes;
    recordChainPosition(hooks.qState, env, expectedStream);
    hooks.emitAcknowledged(ctx, nextClaim, deal, env.author, ap.verificationSource);
    const compRes = hooks.evaluateAndCompleteDeal(ctx, deal);
    if (!compRes.ok) return compRes;
    hooks.metrics.statementsCounter?.inc({ module: NONCUSTODIAL_MODULE, outcome: 'applied' });
    drainBufferedForDeal(ctx, hooks, deal.id);
    return ok({ outcome: 'applied', ...(suppressNotify ? { notificationsSuppressed: true } : {}) });
  }

  if (env.type === PAYMENT_DISPUTE_SCHEMA) {
    const pRes = disputePayloadSchema.safeParse(env.payload);
    if (!pRes.success) return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_STATEMENT_INVALID', true));
    const dp = pRes.data;
    const claimRec = hooks.findClaim(ctx.tx, dp.claimId);
    if (!claimRec) {
      return ok(bufferStatement(hooks, env, deal.id, 'parent_unknown', nowMs));
    }
    const c = claimRec.data;
    if (c.dealId !== deal.id || env.author !== c.payeeId) {
      return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_STATEMENT_INVALID', true));
    }
    if (c.forkDetected) {
      return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_STATEMENT_FORK', true));
    }
    if (c.disputeCid === env.cid) {
      recordChainPosition(hooks.qState, env, expectedStream);
      return ok({ outcome: 'duplicate' });
    }
    if (c.disputeCid !== undefined) {
      return ok(quarantineStatement(ctx, hooks, env, 'CONFLICT_STATE', true));
    }
    // Late dispute on an already terminal claim: keep as evidence without mutating status/progress or re-notifying.
    if (c.status === 'acknowledged' || c.status === 'final' || c.status === 'failed' || c.status === 'expired') {
      const updated = hooks.putClaim(ctx.tx, {
        ...c,
        disputeCid: env.cid,
        disputeEnvelope: env,
        ...(suppressNotify ? { notificationsSuppressed: true } : {}),
        revision: claimRec.revision + 1,
      }, claimRec.revision);
      if (!updated.ok) return updated;
      recordChainPosition(hooks.qState, env, expectedStream);
      hooks.metrics.statementsCounter?.inc({ module: NONCUSTODIAL_MODULE, outcome: 'applied' });
      drainBufferedForDeal(ctx, hooks, deal.id);
      return ok({ outcome: 'applied', ...(suppressNotify ? { notificationsSuppressed: true } : {}) });
    }
    const nextClaim: PaymentClaim = {
      ...c,
      status: c.status === 'claimed' ? 'disputed' : c.status,
      disputeCid: env.cid,
      disputeEnvelope: env,
      lastProgressAt: nowIso,
      ...(suppressNotify ? { notificationsSuppressed: true } : {}),
      revision: claimRec.revision + 1,
    };
    const putRes = hooks.putClaim(ctx.tx, nextClaim, claimRec.revision);
    if (!putRes.ok) return putRes;
    recordChainPosition(hooks.qState, env, expectedStream);
    hooks.emitDisputed(ctx, nextClaim, deal, env.author, dp.reason);
    hooks.metrics.statementsCounter?.inc({ module: NONCUSTODIAL_MODULE, outcome: 'applied' });
    drainBufferedForDeal(ctx, hooks, deal.id);
    return ok({ outcome: 'applied', ...(suppressNotify ? { notificationsSuppressed: true } : {}) });
  }

  if (env.type === DEAL_CANCEL_SCHEMA) {
    const pRes = cancelPayloadSchema.safeParse(env.payload);
    if (!pRes.success) return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_STATEMENT_INVALID', true));
    const cp = pRes.data;
    if (deal.cancelEnvelopes?.[env.author]?.cid === env.cid) {
      recordChainPosition(hooks.qState, env, expectedStream);
      return ok({ outcome: 'duplicate' });
    }
    if (deal.status === 'completed' || deal.status === 'cancelled' || deal.status === 'expired') {
      return ok(quarantineStatement(ctx, hooks, env, 'CONFLICT_STATE', true));
    }
    const claims = hooks.findClaimsForDeal(ctx.tx, deal.id);
    if (cp.mode === 'unilateral') {
      const ctxInfo = hooks.options.contextTerms.resolveContext(deal.contextRef, deal.contextCid, ctx.tx);
      if (!ctxInfo.ok || ctxInfo.value.ownerDid !== env.author) {
        return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_STATEMENT_INVALID', true));
      }
      if (claims.some((c) => c.status === 'acknowledged' || c.status === 'final' || Boolean(c.ackCid))) {
        return ok(quarantineStatement(ctx, hooks, env, 'CONFLICT_STATE', true));
      }
      const nextDeal: Deal = {
        ...deal,
        status: 'cancelled',
        cancelSigners: Array.from(new Set([...deal.cancelSigners, env.author])),
        cancelEnvelopes: { ...(deal.cancelEnvelopes ?? {}), [env.author]: env },
        cancellation: {
          mode: 'unilateral',
          reason: cp.reason,
          byDid: env.author,
          cancelCids: [env.cid],
        },
        lastActivityAt: nowIso,
        updatedAt: nowIso,
        revision: deal.revision + 1,
      };
      const putRes = hooks.putDeal(ctx.tx, nextDeal, deal.revision);
      if (!putRes.ok) return putRes;
      recordChainPosition(hooks.qState, env, expectedStream);
      hooks.emitDealCancelled(ctx, nextDeal);
      hooks.metrics.dealsCounter?.inc({ module: NONCUSTODIAL_MODULE, outcome: 'cancelled' });
      hooks.metrics.statementsCounter?.inc({ module: NONCUSTODIAL_MODULE, outcome: 'applied' });
      return ok({ outcome: 'applied', ...(suppressNotify ? { notificationsSuppressed: true } : {}) });
    }

    // Mutual cancel
    if (claims.some((c) => c.status === 'acknowledged' || c.status === 'final' || Boolean(c.ackCid))) {
      return ok(quarantineStatement(ctx, hooks, env, 'CONFLICT_STATE', true));
    }
    const signers = Array.from(new Set([...deal.cancelSigners, env.author]));
    const cancelEnvs = { ...(deal.cancelEnvelopes ?? {}), [env.author]: env };
    const allSigned = deal.parties.every((p) => signers.includes(p.did));
    const nextDeal: Deal = {
      ...deal,
      ...(allSigned ? { status: 'cancelled' as const } : {}),
      cancelSigners: signers,
      cancelEnvelopes: cancelEnvs,
      ...(allSigned
        ? {
            cancellation: {
              mode: 'mutual' as const,
              reason: 'mutual' as const,
              cancelCids: Object.values(cancelEnvs).map((e) => e.cid),
            },
          }
        : {}),
      lastActivityAt: nowIso,
      updatedAt: nowIso,
      revision: deal.revision + 1,
    };
    const putRes = hooks.putDeal(ctx.tx, nextDeal, deal.revision);
    if (!putRes.ok) return putRes;
    recordChainPosition(hooks.qState, env, expectedStream);
    if (allSigned) {
      hooks.emitDealCancelled(ctx, nextDeal);
      hooks.metrics.dealsCounter?.inc({ module: NONCUSTODIAL_MODULE, outcome: 'cancelled' });
    }
    hooks.metrics.statementsCounter?.inc({ module: NONCUSTODIAL_MODULE, outcome: 'applied' });
    return ok({ outcome: 'applied', ...(suppressNotify ? { notificationsSuppressed: true } : {}) });
  }

  if (env.type === DEAL_COMPLETION_SCHEMA) {
    const pRes = completionPayloadSchema.safeParse(env.payload);
    if (!pRes.success) return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_STATEMENT_INVALID', true));
    const cp = pRes.data;
    if (cp.dealId !== deal.id || cp.dealCid !== deal.dealCid) {
      return ok(quarantineStatement(ctx, hooks, env, 'COMMERCE_DEAL_CONTEXT_CONFLICT', true));
    }
    const existingEnvs = deal.completionEnvelopes ?? {};
    if (existingEnvs[env.author]?.cid === env.cid) {
      recordChainPosition(hooks.qState, env, expectedStream);
      return ok({ outcome: 'duplicate' });
    }
    if (deal.status === 'cancelled' || deal.status === 'expired') {
      return ok(quarantineStatement(ctx, hooks, env, 'CONFLICT_STATE', true));
    }
    const nextEnvs = { ...existingEnvs, [env.author]: env };
    const completionCid = computeCompletionCid({ dealId: deal.id, dealCid: deal.dealCid, outcome: 'completed' });
    const signedBy = Array.from(new Set([...(deal.completion?.signedBy ?? []), env.author]));
    const nextDeal: Deal = {
      ...deal,
      completionEnvelopes: nextEnvs,
      ...(deal.completion ? { completion: { ...deal.completion, signedBy } } : deal.status === 'completed' ? { completion: { completionCid, signedBy, completedAt: nowIso } } : {}),
      lastActivityAt: nowIso,
      updatedAt: nowIso,
      revision: deal.revision + 1,
    };
    const putRes = hooks.putDeal(ctx.tx, nextDeal, deal.revision);
    if (!putRes.ok) return putRes;
    recordChainPosition(hooks.qState, env, expectedStream);
    hooks.metrics.statementsCounter?.inc({ module: NONCUSTODIAL_MODULE, outcome: 'applied' });
    return ok({ outcome: 'applied', ...(suppressNotify ? { notificationsSuppressed: true } : {}) });
  }

  return ok(quarantineStatement(ctx, hooks, env, 'type_unregistered', true));
}

export function drainBufferedForDeal(
  ctx: Pick<CommandContext, 'tx' | 'clock' | 'ids' | 'emit' | 'log' | 'correlationId'>,
  hooks: IngestHooks,
  dealId: string,
): void {
  let progressed = true;
  while (progressed) {
    progressed = false;
    const candidates = hooks.qState.buffered.filter((b) => b.dealId === dealId);
    for (const item of candidates) {
      const idx = hooks.qState.buffered.indexOf(item);
      if (idx === -1) continue;
      hooks.qState.buffered.splice(idx, 1);
      const res = ingestStatement(ctx, hooks, item.envelope, true);
      if (res.ok && res.value.outcome !== 'buffered') {
        progressed = true;
      }
    }
  }
}
