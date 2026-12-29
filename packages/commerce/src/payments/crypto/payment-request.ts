// Payee side of crypto payments (F09.S01.M03): payment requests, chain observations and the events
// they produce. Nothing here talks to a chain: check-driver.ts looks outside the storage transaction
// and hands the answer to commerce.crypto_observation.apply. Claim status is moved only by the claim
// owner (F09.S01.M01), in the same transaction.
import {
  appError,
  defineCommand,
  defineEvent,
  defineQuery,
  defineSubscriber,
  err,
  ok,
  timestamp,
  uuidv7,
  z,
  type Actor,
  type AppError,
  type CommandContext,
  type ReadScope,
  type Result,
  type WriteScope,
} from '@classrup/kernel';
import { resolveCurrency } from '../../valuation/currency/index.ts';
import { assertSameCurrency } from '../../valuation/precision/index.ts';
import {
  UUID_ANY_RE,
  chainCheckRequestForClaim,
  dealRepo,
  deriveDealStream,
  failureReasonSchema,
  looksLikeSecret,
  moneyWireSchema,
  noncustodialErrors,
  paymentClaimRepo,
  type ClaimStatus,
  type PaymentClaim,
  type StatementHandlerPort,
  type StatementPublisherPort,
} from '../noncustodial/index.ts';
import { canonicalAddress, isValidReceivingAddress } from './address.ts';
import {
  cryptoVerifierErrors,
  getChainFinalityPolicy,
  type ChainLookupConsentPort,
  type ConfiguredChainVerifier,
} from './chain-verifier.ts';
import { checkChainPayment, type ChainCheck, type ChainCheckRequest } from './check-payment.ts';
import {
  CRYPTO_REQUEST_CANCEL_SCHEMA,
  CRYPTO_REQUEST_SCHEMA,
  chainObservationRepo,
  cryptoAssetCodeSchema,
  cryptoChainIdSchema,
  cryptoConfirmedEvent,
  cryptoConfirmingEvent,
  cryptoFailedEvent,
  cryptoFinalizedEvent,
  cryptoReorgedEvent,
  cryptoRequestErrors,
  cryptoRequestRepo,
  cryptoRequestStatementSchema,
  cryptoVerifierConfigRepo,
  cryptoVerifierEndpointSchema,
  formatObservationLabel,
  type ChainObservation,
  type CryptoPaymentRequest,
  type CryptoVerifierEndpointConfig,
  type ObservationStatus,
  type VerifierTrust,
} from './request-schema.ts';

const MODULE = 'F09.S01.M03' as const;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const DEFAULT_VALIDITY_MS = 7 * 24 * HOUR_MS;
const MAX_VALIDITY_MS = 14 * 24 * HOUR_MS;
const MANUAL_REFRESH_PER_MINUTE = 3;
const HOURLY_POLL_BUDGET = 900;
const POST_FINAL_WATCH_BLOCKS = 100;
/** A looked-up chain tip older than this is not signed into a new request. */
const TIP_FRESH_MS = 60_000;

const LIVE_CLAIM = new Set<ClaimStatus>(['claimed', 'disputed', 'pending_confirmation', 'confirmed', 'reorged']);
const FINISHED_OBSERVATION = new Set<ObservationStatus>(['final', 'failed', 'mismatched', 'stopped']);
const MISMATCH = new Set(['underpaid', 'wrong_address', 'wrong_asset', 'before_request']);

export interface CryptoClaimOwner {
  /** noncustodialDefinitions().applyChainCheck: the only path by which a chain check moves a claim. */
  applyChainCheck(
    ctx: Pick<CommandContext, 'tx' | 'clock' | 'ids' | 'emit' | 'log'>,
    claimId: string,
    check: ChainCheck,
  ): Result<{ readonly status: ClaimStatus }, AppError>;
  /** F09.S01.M01 callbacks for a claim held until its txid is found (PS-068-04.R06). */
  readonly methodCallbacks?: {
    release(ctx: CommandContext, claimId: string): Result<{ readonly claimId: string; readonly claimCid: string }, AppError>;
  };
}

export interface CryptoRequestOptions {
  localPrincipal(): string;
  readonly vaultId: string;
  readonly statementPublisher: StatementPublisherPort;
  readonly claims: CryptoClaimOwner;
  readonly clock: { now(): number };
  /** Optional chain_lookup consent port used by commerce.crypto_verifier.configure and commerce.crypto_observation.refresh. */
  readonly consent?: ChainLookupConsentPort;
  /** Optional live verifier lookup used by commerce.crypto_observation.refresh. */
  verifierFor?(chainId: string): ConfiguredChainVerifier | undefined;
  /** Optional connectivity probe used by commerce.crypto_verifier.configure when chain_lookup consent is granted. */
  testEndpoint?(chainId: string, endpoint: CryptoVerifierEndpointConfig): Promise<Result<{ readonly ok: boolean }, AppError>> | Result<{ readonly ok: boolean }, AppError>;
}

export interface DueChainCheck {
  readonly claimId: string;
  readonly requestId: string;
  /** 0 before the first observation; a changed value at apply time discards the answer. */
  readonly observationRevision: number;
  readonly request: ChainCheckRequest;
}

/** A claim of this vault's payer that is not signed or sent until a verifier has seen its txid. */
export interface HeldTxid {
  readonly claimId: string;
  readonly chainId: string;
  readonly txid: string;
}

export interface StagedChainCheck {
  readonly claimId: string;
  readonly requestId: string;
  readonly observationRevision: number;
  readonly check: ChainCheck;
  readonly verifierTrust: VerifierTrust;
}

export interface ApplyOutcome {
  readonly outcome: 'applied' | 'unchanged' | 'stale' | 'disagreement' | 'tx_reused';
  readonly claimStatus?: ClaimStatus;
}

const claimedView = defineEvent('commerce.payment.claimed', 1, 'P2', z.object({
  claimId: uuidv7(),
  method: z.string().max(256),
  cryptoRequestId: z.string().max(512).optional(),
  methodRef: z.object({ requestId: z.string().max(512).optional(), requestCid: z.string().max(512).optional() }).optional(),
}));
const claimRefShape = z.object({ claimId: uuidv7() });
const acknowledgedView = defineEvent('commerce.payment.acknowledged', 1, 'P2', claimRefShape);
const expiredView = defineEvent('commerce.payment.expired', 1, 'P2', claimRefShape);
const finalizedView = defineEvent('commerce.payment.finalized', 1, 'P2', claimRefShape);
const failedView = defineEvent('commerce.payment.failed', 1, 'P2', z.object({ claimId: uuidv7(), reason: failureReasonSchema }));
const dealCancelledView = defineEvent('commerce.deal.cancelled', 1, 'P2', z.object({ dealId: z.string().regex(UUID_ANY_RE) }));
const deletionView = defineEvent('privacy.deletion.completed', 1, 'P1', z.object({
  principalDid: z.string().min(1).max(200),
  pseudonym: z.string().min(1).max(200),
}));

/** The signed asset descriptor has to be the local CurrencyDef (V14). */
function matchesLocalCurrency(tx: ReadScope, descriptor: CryptoPaymentRequest['assetDescriptor'], code: string, chainId: string): boolean {
  const currency = resolveCurrency(tx, code);
  return (
    currency.ok &&
    descriptor.code === code &&
    descriptor.kind === 'crypto' &&
    descriptor.chainId === chainId &&
    currency.value.kind === 'crypto' &&
    currency.value.chainId === chainId &&
    descriptor.decimals === currency.value.decimals &&
    descriptor.contract?.toLowerCase() === currency.value.contract?.toLowerCase()
  );
}

/**
 * PS-068-04.R04: pass to noncustodialDefinitions({ statementHandlers }). It mirrors the payee's
 * request in the payer's vault. Without it a request statement is quarantined and, because it sits
 * on the Deal stream, every later payee statement waits behind it.
 */
export function cryptoRequestStatementHandler(vaultId: string): StatementHandlerPort {
  const vault = uuidv7().parse(vaultId);
  const quarantined = (reason: string) => ok({ outcome: 'quarantined' as const, reason });
  const applied = ok({ outcome: 'applied' as const });
  const cancelShape = z.strictObject({ requestId: uuidv7(), dealId: z.string().regex(UUID_ANY_RE) });
  return {
    types: [CRYPTO_REQUEST_SCHEMA, CRYPTO_REQUEST_CANCEL_SCHEMA],
    signerRole: () => 'payee',
    apply(tx, envelope, deal) {
      const repo = tx.repo(cryptoRequestRepo);
      if (envelope.type === CRYPTO_REQUEST_CANCEL_SCHEMA) {
        const body = cancelShape.safeParse(envelope.payload);
        const current = body.success ? repo.get(body.data.requestId)?.data : undefined;
        if (!current || current.dealId !== deal.id) return quarantined('request_unknown');
        if (current.payeeId !== envelope.author) return quarantined('signer_not_payee');
        if (current.status !== 'open' && current.status !== 'claimed') return ok({ outcome: 'duplicate' as const });
        const saved = repo.put(
          current.id,
          { ...current, status: 'cancelled', cancelEnvelope: envelope, revision: current.revision + 1 },
          { expectedRevision: current.revision },
        );
        return saved.ok ? applied : saved;
      }
      const parsed = cryptoRequestStatementSchema.safeParse(envelope.payload);
      if (!parsed.success) return quarantined('COMMERCE_STATEMENT_INVALID');
      const body = parsed.data;
      const obligation = deal.obligations.find((o) => o.obligationId === body.obligationId);
      if (
        body.payeeId !== envelope.author ||
        !obligation ||
        obligation.payeeId !== envelope.author ||
        obligation.payerId !== body.payerId ||
        !obligation.allowedMethods.includes('crypto') ||
        body.dealId !== deal.id
      ) {
        return quarantined('signer_not_payee');
      }
      if (!isValidReceivingAddress(body.chainId, body.address)) return quarantined('address_invalid');
      if (
        body.amount.currency !== body.asset ||
        obligation.amount.currency !== body.asset ||
        body.amount.amount !== obligation.amount.amount ||
        !matchesLocalCurrency(tx, body.assetDescriptor, body.asset, body.chainId)
      ) {
        return quarantined('asset_mismatch');
      }
      const existing = repo.get(body.id)?.data;
      if (existing) return existing.requestCid === envelope.cid ? ok({ outcome: 'duplicate' as const }) : quarantined('COMMERCE_STATEMENT_INVALID');
      const saved = repo.put(
        body.id,
        {
          ...body,
          vaultId: vault,
          coveredAmount: { amount: '0', currency: body.asset },
          claimIds: [],
          origin: 'peer',
          status: 'open',
          requestCid: envelope.cid,
          requestEnvelope: envelope,
          peerSync: 'peer_accepted',
          revision: 1,
        },
        { expectedRevision: 0 },
      );
      return saved.ok ? applied : saved;
    },
  };
}

export function cryptoRequestDefinitions(options: CryptoRequestOptions) {
  const vaultId = uuidv7().parse(options.vaultId);
  // Lookup results are handed over in memory, so no command input can carry a chain tip or a check.
  const tips = new Map<string, { readonly height: number; readonly atMs: number }>();
  const staged = new Map<string, StagedChainCheck>();
  let stagedSeq = 0;
  /** Held claims whose txid the driver found; like `staged`, only this process can fill it. */
  const foundHeld = new Map<string, string>();
  /** Local diagnostics (OBS-7: never sent off-device) and V10 per-claim manual refresh rate windows. */
  const manualRefreshes = new Map<string, number[]>();
  const diag = {
    polls: [] as number[],
    disagreements: [] as number[],
    reorgs: [] as number[],
    deepReorgAlerts: [] as number[],
    mismatches: [] as number[],
  };

  const hasEndpointConsent = async (endpoint: string): Promise<boolean> => {
    if (!options.consent) return false;
    try {
      return (await options.consent.check({ purpose: 'chain_lookup', endpoint })).granted === true;
    } catch {
      return false;
    }
  };

  const isHttpsEndpointUrl = (raw: string): boolean => {
    try {
      const parsed = new URL(raw);
      return parsed.protocol === 'https:' && parsed.hostname.length > 0 && parsed.username === '' && parsed.password === '';
    } catch {
      return false;
    }
  };

  const local = (ctx: { readonly actor: Actor; readonly tenantId: string }): string | undefined =>
    ctx.actor.kind === 'user' && ctx.actor.id === options.localPrincipal() && ctx.tenantId === vaultId
      ? ctx.actor.id
      : undefined;

  function requestsBy(tx: ReadScope, where: Partial<Record<'status' | 'obligation' | 'address' | 'dealId', string>>): Result<CryptoPaymentRequest[], AppError> {
    const out: CryptoPaymentRequest[] = [];
    let cursor: string | undefined;
    do {
      const page = tx.repo(cryptoRequestRepo).query({ where, limit: 500, ...(cursor ? { cursor } : {}) });
      if (!page.ok) return page;
      out.push(...page.value.items.map((r) => r.data));
      cursor = page.value.nextCursor;
    } while (cursor);
    return ok(out);
  }

  function observationsBy(tx: ReadScope, where: Partial<Record<'claimId' | 'tx' | 'requestId', string>>): Result<ChainObservation[], AppError> {
    const out: ChainObservation[] = [];
    let cursor: string | undefined;
    do {
      const page = tx.repo(chainObservationRepo).query({ where, limit: 500, ...(cursor ? { cursor } : {}) });
      if (!page.ok) return page;
      out.push(...page.value.items.map((r) => r.data));
      cursor = page.value.nextCursor;
    } while (cursor);
    return ok(out);
  }

  const claimOf = (tx: ReadScope, claimId: string): PaymentClaim | undefined => tx.repo(paymentClaimRepo).get(claimId)?.data;
  const observationOf = (rows: readonly ChainObservation[], txid: string): ChainObservation | undefined =>
    rows.find((o) => o.txid.toLowerCase() === txid.toLowerCase());

  function saveRequest(tx: WriteScope, next: CryptoPaymentRequest): Result<CryptoPaymentRequest, AppError> {
    const saved = tx.repo(cryptoRequestRepo).put(next.id, { ...next, revision: next.revision + 1 }, { expectedRevision: next.revision });
    return saved.ok ? ok(saved.value.data) : saved;
  }

  /** coveredAmount and status follow from the attached claims and final observations, so replays are harmless. */
  function settle(tx: WriteScope, request: CryptoPaymentRequest): Result<void, AppError> {
    if (request.status !== 'open' && request.status !== 'claimed') return ok(undefined);
    const observations = observationsBy(tx, { requestId: request.id });
    if (!observations.ok) return observations;
    const due = BigInt(request.amount.amount);
    let covered = 0n;
    for (const o of observations.value) {
      if (o.status === 'final' && o.receivedAmount) {
        assertSameCurrency(o.receivedAmount, request.amount);
        covered += BigInt(o.receivedAmount.amount);
      }
    }
    if (covered > due) covered = due;
    const live = request.claimIds.some((id) => {
      const claim = claimOf(tx, id);
      return claim !== undefined && LIVE_CLAIM.has(claim.status);
    });
    const status = covered === due ? 'settled' : live ? 'claimed' : 'open';
    if (status === request.status && covered.toString() === request.coveredAmount.amount) return ok(undefined);
    const saved = saveRequest(tx, { ...request, status, coveredAmount: { ...request.coveredAmount, amount: covered.toString() } });
    return saved.ok ? ok(undefined) : saved;
  }

  function settleForClaim(tx: WriteScope, claimId: string): Result<void, AppError> {
    const claim = claimOf(tx, claimId);
    if (!claim) return ok(undefined);
    const requests = requestsBy(tx, { dealId: claim.dealId });
    if (!requests.ok) return requests;
    const request = requests.value.find((r) => r.claimIds.includes(claimId));
    return request ? settle(tx, request) : ok(undefined);
  }

  function stopObservations(tx: WriteScope, claimId: string): Result<void, AppError> {
    const rows = observationsBy(tx, { claimId });
    if (!rows.ok) return rows;
    for (const o of rows.value) {
      if (FINISHED_OBSERVATION.has(o.status)) continue;
      const saved = tx.repo(chainObservationRepo).put(o.id, { ...o, status: 'stopped', revision: o.revision + 1 }, { expectedRevision: o.revision });
      if (!saved.ok) return saved;
    }
    return ok(undefined);
  }

  const create = defineCommand({
    name: 'commerce.crypto_request.create',
    module: MODULE,
    capability: 'commerce.crypto_request.create',
    idempotent: true,
    input: z.strictObject({
      dealId: z.string().regex(UUID_ANY_RE),
      obligationId: z.string().min(1).max(64),
      chainId: z.string().min(1).max(64),
      asset: z.string().min(1).max(10),
      // Bounded loosely so that a pasted secret reaches the secret check instead of a schema message.
      address: z.string().min(1).max(400),
      amount: moneyWireSchema,
      validForMs: z.int().min(HOUR_MS).max(MAX_VALIDITY_MS).default(DEFAULT_VALIDITY_MS),
    }),
    handler: (ctx, input) => {
      const actorId = local(ctx);
      if (!actorId) return err(appError('FORBIDDEN'));
      if (looksLikeSecret(input.address)) return err(cryptoRequestErrors.make('COMMERCE_CRYPTO_SECRET_REJECTED'));

      const chainDisabled = () => err(cryptoVerifierErrors.make('COMMERCE_CRYPTO_CHAIN_DISABLED', { params: { chainId: input.chainId } }));
      const chain = cryptoChainIdSchema.safeParse(input.chainId);
      const asset = cryptoAssetCodeSchema.safeParse(input.asset);
      if (!chain.success || !asset.success || !getChainFinalityPolicy(input.chainId)?.enabled) return chainDisabled();
      const currency = resolveCurrency(ctx.tx, asset.data, true);
      if (!currency.ok) return currency;
      if (currency.value.kind !== 'crypto' || currency.value.chainId !== chain.data) return chainDisabled();
      if (!isValidReceivingAddress(chain.data, input.address)) {
        return err(cryptoRequestErrors.make('COMMERCE_CRYPTO_ADDRESS_INVALID'));
      }

      const deal = ctx.tx.repo(dealRepo).get(input.dealId)?.data;
      if (!deal || !deal.parties.some((p) => p.did === actorId)) return err(appError('NOT_FOUND'));
      const obligation = deal.obligations.find((o) => o.obligationId === input.obligationId);
      if (!obligation) return err(appError('NOT_FOUND'));
      if (obligation.payeeId !== actorId) return err(appError('FORBIDDEN'));
      if (
        !obligation.allowedMethods.includes('crypto') ||
        deal.status !== 'open' ||
        deal.frozen ||
        Date.parse(deal.expiresAt) <= ctx.clock.now()
      ) {
        return err(appError('CONFLICT_STATE'));
      }
      if (
        input.amount.currency !== asset.data ||
        obligation.amount.currency !== asset.data ||
        input.amount.amount !== obligation.amount.amount
      ) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'amount', code: 'OBLIGATION_MISMATCH' }] }));
      }
      const descriptor = obligation.asset;
      if (!descriptor || !matchesLocalCurrency(ctx.tx, descriptor, asset.data, chain.data)) {
        return err(noncustodialErrors.make('COMMERCE_CURRENCY_MISMATCH'));
      }

      const sameObligation = requestsBy(ctx.tx, { obligation: `${deal.id}:${obligation.obligationId}` });
      if (!sameObligation.ok) return sameObligation;
      if (sameObligation.value.some((r) => r.status === 'open' || r.status === 'claimed')) {
        return err(appError('CONFLICT_STATE'));
      }
      const sameAddress = requestsBy(ctx.tx, { address: `${chain.data}:${canonicalAddress(chain.data, input.address)}` });
      if (!sameAddress.ok) return sameAddress;
      if (sameAddress.value.some((r) => r.origin === 'local' && (r.status === 'open' || r.status === 'claimed'))) {
        return err(cryptoRequestErrors.make('COMMERCE_CRYPTO_ADDRESS_REUSED'));
      }

      const id = ctx.ids.next();
      const createdAt = ctx.clock.iso();
      const expiresAt = new Date(ctx.clock.now() + input.validForMs).toISOString();
      const tip = tips.get(chain.data);
      const chainTipAtCreation = tip && ctx.clock.now() - tip.atMs <= TIP_FRESH_MS ? tip.height : undefined;
      const body = {
        id,
        dealId: deal.id,
        obligationId: obligation.obligationId,
        contextRef: deal.contextRef,
        payeeId: actorId,
        payerId: obligation.payerId,
        chainId: chain.data,
        asset: asset.data,
        assetDescriptor: descriptor,
        address: input.address,
        amount: input.amount,
        ...(chainTipAtCreation !== undefined ? { chainTipAtCreation } : {}),
        expiresAt,
        createdAt,
      };
      const published = options.statementPublisher.publish(ctx.tx, {
        type: CRYPTO_REQUEST_SCHEMA,
        body,
        audience: 'participants',
        recipients: deal.recipients,
        stream: deriveDealStream(deal.id),
        maxCiphertextBytes: 12288,
      });
      if (!published.ok) return published;
      if (published.value.ciphertextBytes > 12288) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'ciphertextBytes', code: 'PAYLOAD_TOO_LARGE' }] }));
      }
      const saved = ctx.tx.repo(cryptoRequestRepo).put(
        id,
        {
          ...body,
          vaultId,
          coveredAmount: { amount: '0', currency: asset.data },
          claimIds: [],
          origin: 'local',
          status: 'open',
          requestCid: published.value.cid,
          requestEnvelope: published.value.envelope,
          peerSync: 'prepared',
          revision: 1,
        },
        { expectedRevision: 0 },
      );
      if (!saved.ok) return saved;
      return ok({
        requestId: id,
        revision: 1,
        requestCid: published.value.cid,
        expiresAt,
        ...(chainTipAtCreation !== undefined ? { chainTipAtCreation } : {}),
        peerSync: 'prepared' as const,
      });
    },
  });

  const cancel = defineCommand({
    name: 'commerce.crypto_request.cancel',
    module: MODULE,
    capability: 'commerce.crypto_request.cancel',
    idempotent: true,
    input: z.strictObject({ requestId: uuidv7(), expectedRevision: z.int().min(1) }),
    handler: (ctx, input) => {
      const actorId = local(ctx);
      if (!actorId) return err(appError('FORBIDDEN'));
      const request = ctx.tx.repo(cryptoRequestRepo).get(input.requestId)?.data;
      if (!request || (request.payeeId !== actorId && request.payerId !== actorId)) return err(appError('NOT_FOUND'));
      if (request.payeeId !== actorId || request.origin !== 'local') return err(appError('FORBIDDEN'));
      if (request.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: request.revision } }));
      if (request.status !== 'open') return err(appError('CONFLICT_STATE'));
      const deal = ctx.tx.repo(dealRepo).get(request.dealId)?.data;
      if (!deal) return err(appError('NOT_FOUND'));
      const published = options.statementPublisher.publish(ctx.tx, {
        type: CRYPTO_REQUEST_CANCEL_SCHEMA,
        body: { requestId: request.id, dealId: request.dealId },
        audience: 'participants',
        recipients: deal.recipients,
        stream: deriveDealStream(deal.id),
        maxCiphertextBytes: 12288,
      });
      if (!published.ok) return published;
      const saved = saveRequest(ctx.tx, { ...request, status: 'cancelled', cancelEnvelope: published.value.envelope });
      return saved.ok ? ok({ requestId: saved.value.id, revision: saved.value.revision, status: 'cancelled' as const }) : saved;
    },
  });

  function apply(ctx: CommandContext, item: StagedChainCheck): Result<ApplyOutcome, AppError> {
    const { check, claimId } = item;
    const stale = ok<ApplyOutcome>({ outcome: 'stale' });
    const request = ctx.tx.repo(cryptoRequestRepo).get(item.requestId)?.data;
    const claim = claimOf(ctx.tx, claimId);
    if (!request || request.origin !== 'local' || request.status !== 'claimed' || !request.claimIds.includes(claimId)) return stale;
    if (!claim || claim.method !== 'crypto' || !LIVE_CLAIM.has(claim.status) || claim.sendHold || claim.forkDetected) return stale;
    if (
      check.request.expectedAddress !== request.address ||
      check.request.chainId !== request.chainId ||
      check.request.chainTipAtCreation !== request.chainTipAtCreation
    ) {
      return stale;
    }
    const rows = observationsBy(ctx.tx, { claimId });
    if (!rows.ok) return rows;
    const prior = observationOf(rows.value, check.request.txid);
    if ((prior?.revision ?? 0) !== item.observationRevision || (prior && FINISHED_OBSERVATION.has(prior.status))) return stale;

    const unchanged = ok<ApplyOutcome>({ outcome: 'unchanged', claimStatus: claim.status });
    const policy = getChainFinalityPolicy(request.chainId);
    if (!policy || check.verificationSource !== 'chain' || check.matchResult === 'none' || check.status === 'claimed') return unchanged;
    if (check.verifierVersion === '' || check.tipHeight === undefined) return unchanged;

    const nowMs = ctx.clock.now();
    diag.polls.push(nowMs);
    // PS-068-06.R03: a tip that went backwards freezes progress instead of being believed.
    if (prior && check.tipHeight < prior.lastTipSeen) {
      diag.disagreements.push(nowMs);
      const saved = ctx.tx.repo(chainObservationRepo).put(prior.id, { ...prior, disagreement: true, revision: prior.revision + 1 }, { expectedRevision: prior.revision });
      return saved.ok ? ok<ApplyOutcome>({ outcome: 'disagreement', claimStatus: claim.status }) : saved;
    }
    // PS-068-02 V09: one transaction backs at most one claim that is matching or settled.
    const sameTx = observationsBy(ctx.tx, { tx: `${request.chainId}:${check.request.txid.toLowerCase()}` });
    if (!sameTx.ok) return sameTx;
    if (sameTx.value.some((o) => o.claimId !== claimId && ['pending', 'confirmed', 'final', 'reorged'].includes(o.status))) {
      return ok<ApplyOutcome>({ outcome: 'tx_reused', claimStatus: claim.status });
    }

    // A mined transaction that moved to another block is a reorg first; a later look re-confirms it.
    const moved = prior?.status === 'confirmed' && check.blockHash !== undefined && check.blockHash !== prior.blockHash;
    const effective: ChainCheck = moved ? { ...check, status: 'pending_confirmation', matchResult: 'match', confirmations: 0 } : check;
    const applied = options.claims.applyChainCheck(ctx, claimId, effective);
    if (!applied.ok) return applied;
    const before = claim.status;
    const after = applied.value.status;

    const status: ObservationStatus =
      after === 'pending_confirmation' ? 'pending'
      : after === 'confirmed' ? 'confirmed'
      : after === 'final' ? 'final'
      : after === 'reorged' ? 'reorged'
      : after === 'failed' ? (MISMATCH.has(check.matchResult) ? 'mismatched' : 'failed')
      : 'watching';
    // Absent, never seen: nothing was learned that the claim owner accepted.
    const matchResult = check.matchResult === 'absent' ? (after === 'failed' ? 'none' : (prior?.matchResult ?? 'none')) : check.matchResult;
    const mined = after === 'confirmed' || after === 'final';
    const confirmations = mined ? check.confirmations : 0;
    const progressed = before !== after || confirmations > (prior?.confirmations ?? 0);
    const reorged = after === 'reorged' && before !== 'reorged';
    if (reorged) diag.reorgs.push(nowMs);
    if (status === 'mismatched') diag.mismatches.push(nowMs);
    const nowIso = ctx.clock.iso();
    const firstSeenAt = prior?.firstSeenAt ?? (check.matchResult !== 'absent' ? nowIso : undefined);
    const received =
      check.receivedAmount !== undefined && check.receivedAmount !== '0'
        ? { amount: check.receivedAmount, currency: request.asset }
        : undefined;
    const postFinalWatchUntil =
      status === 'final' && check.blockHeight !== undefined ? check.blockHeight + POST_FINAL_WATCH_BLOCKS : undefined;
    const next: ChainObservation = {
      id: prior?.id ?? ctx.ids.next(),
      vaultId,
      requestId: request.id,
      claimId,
      chainId: request.chainId,
      txid: check.request.txid,
      status,
      matchResult,
      ...(received ? { receivedAmount: received } : {}),
      ...(mined && check.blockHash !== undefined ? { blockHash: check.blockHash } : {}),
      ...(mined && check.blockHeight !== undefined ? { blockHeight: check.blockHeight } : {}),
      confirmations,
      requiredConfirmations: policy.requiredConfirmations,
      finalityPolicy: policy.finalityPolicy,
      verifierId: check.verifierVersion,
      verifierTrust: item.verifierTrust,
      observerRole: 'payee',
      ...(firstSeenAt ? { firstSeenAt } : {}),
      checkedAt: nowIso,
      lastTipSeen: check.tipHeight,
      lastProgressAt: progressed || !prior ? nowIso : prior.lastProgressAt,
      reorgCount: (prior?.reorgCount ?? 0) + (reorged ? 1 : 0),
      disagreement: false,
      ...(postFinalWatchUntil !== undefined ? { postFinalWatchUntil } : {}),
      revision: (prior?.revision ?? 0) + 1,
    };
    const saved = ctx.tx.repo(chainObservationRepo).put(next.id, next, { expectedRevision: prior?.revision ?? 0 });
    if (!saved.ok) return saved;

    emitTransition(ctx, { claim, request, observation: saved.value.data, prior, before, after, check });
    const settled = settle(ctx.tx, request);
    if (!settled.ok) return settled;
    return ok<ApplyOutcome>({ outcome: before === after && !progressed ? 'unchanged' : 'applied', claimStatus: after });
  }

  /** The catalog events of one observation step, in workflow order (PS-068-03, PS-068-04.R05). */
  function emitTransition(
    ctx: CommandContext,
    t: {
      readonly claim: PaymentClaim;
      readonly request: CryptoPaymentRequest;
      readonly observation: ChainObservation;
      readonly prior: ChainObservation | undefined;
      readonly before: ClaimStatus;
      readonly after: ClaimStatus;
      readonly check: ChainCheck;
    },
  ): void {
    const { claim, request, observation, prior, before, after, check } = t;
    const meta = { aggregate: { type: 'commerce.chain_observation', id: observation.id }, revision: observation.revision };
    const routed = {
      claimId: claim.id,
      dealId: claim.dealId,
      contextRef: claim.contextRef,
      obligationId: claim.obligationId,
      payerId: claim.payerId,
      payeeId: claim.payeeId,
      chainId: request.chainId,
      txid: observation.txid,
    };
    if (after === 'failed' && before !== 'failed') {
      const reason = failureReasonSchema.safeParse(check.matchResult);
      if (reason.success) {
        ctx.emit(cryptoFailedEvent, {
          ...meta,
          payload: { ...routed, reason: reason.data, ...(observation.receivedAmount ? { receivedAmount: observation.receivedAmount } : {}) },
        });
      }
      return;
    }
    if (after === 'reorged') {
      if (before !== 'reorged') {
        ctx.emit(cryptoReorgedEvent, {
          ...meta,
          payload: { ...routed, ...(prior?.blockHash ? { previousBlockHash: prior.blockHash } : {}), reorgCount: observation.reorgCount },
        });
      }
      return;
    }
    if (after !== 'pending_confirmation' && after !== 'confirmed' && after !== 'final') return;

    const unseen = before === 'claimed' || before === 'disputed' || before === 'reorged';
    const deeper = before === 'confirmed' && after === 'confirmed' && observation.confirmations > (prior?.confirmations ?? 0);
    if (unseen || deeper) {
      ctx.emit(cryptoConfirmingEvent, {
        ...meta,
        payload: {
          ...routed,
          confirmations: observation.confirmations,
          ...(observation.requiredConfirmations > 0 ? { requiredConfirmations: observation.requiredConfirmations } : {}),
          finalityPolicy: observation.finalityPolicy,
          verifierId: observation.verifierId,
          label: check.label,
        },
      });
    }
    if (after !== 'pending_confirmation' && before !== 'confirmed' && observation.blockHeight !== undefined) {
      ctx.emit(cryptoConfirmedEvent, {
        ...meta,
        payload: { ...routed, confirmations: observation.confirmations, blockHeight: observation.blockHeight, verifierId: observation.verifierId },
      });
    }
    if (after === 'final') {
      ctx.emit(cryptoFinalizedEvent, {
        ...meta,
        payload: {
          ...routed,
          finalityPolicy: observation.finalityPolicy,
          checkedAt: observation.checkedAt,
          verifierId: observation.verifierId,
          observerRole: observation.observerRole,
        },
      });
    }
  }

  const applyObservation = defineCommand({
    name: 'commerce.crypto_observation.apply',
    module: MODULE,
    capability: 'commerce.crypto_observation.refresh',
    idempotent: false,
    input: z.strictObject({ token: z.string().min(1).max(32) }),
    handler: (ctx, input) => {
      if (!local(ctx)) return err(appError('FORBIDDEN'));
      const found = foundHeld.get(input.token);
      foundHeld.delete(input.token);
      if (found !== undefined) return release(ctx, found);
      const item = staged.get(input.token);
      staged.delete(input.token);
      // Only the driver in this process can stage a result.
      if (!item) return err(appError('PRECONDITION_FAILED'));
      return apply(ctx, item);
    },
  });

  function release(ctx: CommandContext, claimId: string): Result<ApplyOutcome, AppError> {
    const claim = claimOf(ctx.tx, claimId);
    if (!claim?.sendHold) return ok({ outcome: 'stale' });
    // The callback only signs. A deal that closed or froze during the hold takes no new statement.
    const deal = ctx.tx.repo(dealRepo).get(claim.dealId)?.data;
    if (!deal || deal.status !== 'open' || deal.frozen) return ok({ outcome: 'stale' });
    if (!options.claims.methodCallbacks) return err(appError('DEPENDENCY_UNAVAILABLE'));
    const released = options.claims.methodCallbacks.release(ctx, claimId);
    return released.ok ? ok({ outcome: 'applied', claimStatus: claim.status }) : released;
  }

  function heldTxids(tx: ReadScope, principal: string): Result<HeldTxid[], AppError> {
    const held: HeldTxid[] = [];
    let cursor: string | undefined;
    do {
      const page = tx.repo(paymentClaimRepo).query({ where: { status: 'claimed' }, limit: 500, ...(cursor ? { cursor } : {}) });
      if (!page.ok) return page;
      for (const { data } of page.value.items) {
        if (data.sendHold && data.method === 'crypto' && data.payerId === principal && data.asset?.chainId && data.txRef) {
          held.push({ claimId: data.id, chainId: data.asset.chainId, txid: data.txRef });
        }
      }
      cursor = page.value.nextCursor;
    } while (cursor);
    return ok(held);
  }

  const due = defineQuery({
    name: 'commerce.crypto_observation.due',
    module: MODULE,
    capability: 'commerce.crypto_request.read',
    input: z.strictObject({ claimId: uuidv7().optional() }),
    handler: (ctx, input): Result<{ readonly items: DueChainCheck[]; readonly held?: HeldTxid[] }, AppError> => {
      if (!local(ctx)) return err(appError('FORBIDDEN'));
      const requests = requestsBy(ctx.tx, { status: 'claimed' });
      if (!requests.ok) return requests;
      const items: Array<DueChainCheck & { readonly confirmations: number }> = [];
      for (const request of requests.value) {
        if (request.origin !== 'local') continue;
        for (const claimId of request.claimIds) {
          if (input.claimId !== undefined && claimId !== input.claimId) continue;
          const claim = claimOf(ctx.tx, claimId);
          if (!claim || !LIVE_CLAIM.has(claim.status) || claim.sendHold || claim.forkDetected) continue;
          const check = chainCheckRequestForClaim(claim, {
            address: request.address,
            ...(request.chainTipAtCreation !== undefined ? { chainTipAtCreation: request.chainTipAtCreation } : {}),
          });
          if (!check) continue;
          const rows = observationsBy(ctx.tx, { claimId });
          if (!rows.ok) return rows;
          const observation = observationOf(rows.value, check.txid);
          if (observation && FINISHED_OBSERVATION.has(observation.status)) continue;
          items.push({
            claimId,
            requestId: request.id,
            observationRevision: observation?.revision ?? 0,
            request: check,
            confirmations: observation?.confirmations ?? 0,
          });
        }
      }
      // Closest to finality first.
      items.sort((a, b) => b.confirmations - a.confirmations);
      const held = heldTxids(ctx.tx, options.localPrincipal());
      if (!held.ok) return held;
      const pending = held.value.filter((h) => input.claimId === undefined || h.claimId === input.claimId);
      return ok({ items: items.map(({ confirmations: _order, ...item }) => item), ...(pending.length ? { held: pending } : {}) });
    },
  });

  const get = defineQuery({
    name: 'commerce.crypto_request.get',
    module: MODULE,
    capability: 'commerce.crypto_request.read',
    input: z.strictObject({ requestId: uuidv7() }),
    handler: (ctx, input) => {
      const actorId = local(ctx);
      if (!actorId) return err(appError('FORBIDDEN'));
      const request = ctx.tx.repo(cryptoRequestRepo).get(input.requestId)?.data;
      if (!request || (request.payeeId !== actorId && request.payerId !== actorId)) return err(appError('NOT_FOUND'));
      const observations = observationsBy(ctx.tx, { requestId: request.id });
      return observations.ok ? ok({ request, observations: observations.value }) : observations;
    },
  });

  const configureVerifier = defineCommand({
    name: 'commerce.crypto_verifier.configure',
    module: MODULE,
    // Spec capability: commerce.crypto_verifier.configure; uses registered F09.S01.M03 write capability until domain-capabilities.ts adds it.
    capability: 'commerce.crypto_observation.refresh',
    idempotent: true,
    input: z.strictObject({
      chainId: z.string().min(1).max(64),
      endpoints: z.array(cryptoVerifierEndpointSchema).min(1).max(2),
      quorum: z.union([z.literal(1), z.literal(2)]).optional(),
    }),
    handler: async (ctx, input) => {
      if (!local(ctx)) return err(appError('FORBIDDEN'));
      const chain = cryptoChainIdSchema.safeParse(input.chainId);
      if (!chain.success || !getChainFinalityPolicy(input.chainId)?.enabled) {
        return err(cryptoVerifierErrors.make('COMMERCE_CRYPTO_CHAIN_DISABLED', { params: { chainId: input.chainId } }));
      }
      const quorum = input.quorum ?? 1;
      if (quorum === 2 && input.endpoints.length < 2) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'quorum', code: 'QUORUM_EXCEEDS_ENDPOINTS' }] }));
      }
      for (let i = 0; i < input.endpoints.length; i++) {
        const ep = input.endpoints[i]!;
        if (looksLikeSecret(ep.url) || (ep.apiKeyRef !== undefined && looksLikeSecret(ep.apiKeyRef))) {
          return err(cryptoRequestErrors.make('COMMERCE_CRYPTO_SECRET_REJECTED'));
        }
        if (!isHttpsEndpointUrl(ep.url)) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: `endpoints.${i}.url`, code: 'HTTPS_REQUIRED' }] }));
        }
      }

      let allConsented = options.consent !== undefined;
      if (options.consent !== undefined) {
        for (const ep of input.endpoints) {
          if (!(await hasEndpointConsent(ep.url))) {
            allConsented = false;
            break;
          }
        }
      }
      const consent = allConsented ? ('granted' as const) : ('missing' as const);
      let testedOk = consent === 'granted';
      if (consent === 'granted' && options.testEndpoint) {
        for (const ep of input.endpoints) {
          let probed: Result<{ readonly ok: boolean }, AppError>;
          try {
            probed = await options.testEndpoint(chain.data, ep);
          } catch {
            return err(appError('DEPENDENCY_UNAVAILABLE', { params: { reason: 'endpoint_unreachable' } }));
          }
          if (!probed.ok) return probed;
          if (!probed.value.ok) testedOk = false;
        }
      }

      const testedAt = ctx.clock.iso();
      const existing = ctx.tx.repo(cryptoVerifierConfigRepo).get(chain.data);
      const saved = ctx.tx.repo(cryptoVerifierConfigRepo).put(
        chain.data,
        {
          chainId: chain.data,
          endpoints: input.endpoints,
          quorum,
          testedAt,
          ok: testedOk,
          consent,
          revision: (existing?.revision ?? 0) + 1,
        },
        { expectedRevision: existing?.revision ?? 0 },
      );
      if (!saved.ok) return saved;
      return ok({
        chainId: chain.data,
        endpoints: input.endpoints,
        testedAt,
        ok: testedOk,
        consent,
      });
    },
  });

  function resolveRequestForClaim(tx: ReadScope, claim: PaymentClaim): Result<CryptoPaymentRequest | undefined, AppError> {
    const reqId = claim.methodRef && 'requestId' in claim.methodRef ? claim.methodRef.requestId : undefined;
    if (reqId) {
      return ok(tx.repo(cryptoRequestRepo).get(reqId)?.data);
    }
    const found = requestsBy(tx, { obligation: `${claim.dealId}:${claim.obligationId}` });
    if (!found.ok) return found;
    return ok(found.value.find((r) => r.claimIds.includes(claim.id)) ?? found.value[0]);
  }

  const refreshObservation = defineCommand({
    name: 'commerce.crypto_observation.refresh',
    module: MODULE,
    capability: 'commerce.crypto_observation.refresh',
    idempotent: true,
    input: z.strictObject({ claimId: uuidv7() }),
    handler: async (ctx, input) => {
      const actorId = local(ctx);
      if (!actorId) return err(appError('FORBIDDEN'));
      const claim = claimOf(ctx.tx, input.claimId);
      if (!claim || (claim.payerId !== actorId && claim.payeeId !== actorId) || claim.method !== 'crypto') {
        return err(appError('NOT_FOUND'));
      }
      const reqRes = resolveRequestForClaim(ctx.tx, claim);
      if (!reqRes.ok) return reqRes;
      const request = reqRes.value;
      if (!request) return err(appError('NOT_FOUND'));

      const nowMs = ctx.clock.now();
      const recentRefreshes = (manualRefreshes.get(claim.id) ?? []).filter((at) => nowMs - at < MINUTE_MS);
      if (recentRefreshes.length >= MANUAL_REFRESH_PER_MINUTE) {
        return err(appError('RATE_LIMITED', { retryAfterMs: MINUTE_MS - (nowMs - recentRefreshes[0]!) }));
      }

      const configured = options.verifierFor?.(request.chainId);
      if (!configured || configured.verifier.verifierId === '') {
        return err(cryptoVerifierErrors.make('COMMERCE_CRYPTO_NO_VERIFIER', { params: { chainId: request.chainId } }));
      }
      if (!(await hasEndpointConsent(configured.endpoint))) {
        return err(appError('PRECONDITION_FAILED', { params: { reason: 'chain_lookup_consent' } }));
      }

      const hourPolls = diag.polls.filter((at) => nowMs - at < HOUR_MS).length;
      if (hourPolls >= HOURLY_POLL_BUDGET) {
        return err(appError('RATE_LIMITED', { params: { reason: 'poll_budget_reached' }, retryAfterMs: HOUR_MS }));
      }

      manualRefreshes.set(claim.id, [...recentRefreshes, nowMs]);
      const checkReq = chainCheckRequestForClaim(claim, {
        address: request.address,
        ...(request.chainTipAtCreation !== undefined ? { chainTipAtCreation: request.chainTipAtCreation } : {}),
      });
      if (!checkReq) return err(appError('NOT_FOUND'));

      const checkRes = await checkChainPayment(configured.verifier, checkReq);
      if (!checkRes.ok) return checkRes;
      const check = checkRes.value;

      const existingRows = observationsBy(ctx.tx, { claimId: claim.id });
      if (!existingRows.ok) return existingRows;
      const prior = observationOf(existingRows.value, checkReq.txid);

      // Post-final 100-block deep-reorg watch (PS-068-03.R08): final never regresses; alert is raised if block replaced.
      if (prior?.status === 'final') {
        diag.polls.push(nowMs);
        const nowIso = ctx.clock.iso();
        const withinWatch =
          prior.postFinalWatchUntil !== undefined &&
          check.tipHeight !== undefined &&
          check.tipHeight <= prior.postFinalWatchUntil;
        const blockReplaced =
          withinWatch &&
          prior.blockHash !== undefined &&
          (check.blockHash !== prior.blockHash || check.matchResult === 'absent');
        if (blockReplaced && !prior.deepReorgAlertAt) {
          diag.deepReorgAlerts.push(nowMs);
        }
        const updated: ChainObservation = {
          ...prior,
          checkedAt: nowIso,
          lastTipSeen: check.tipHeight !== undefined ? Math.max(prior.lastTipSeen, check.tipHeight) : prior.lastTipSeen,
          ...(blockReplaced ? { deepReorgAlertAt: prior.deepReorgAlertAt ?? nowIso } : {}),
          revision: prior.revision + 1,
        };
        const saved = ctx.tx.repo(chainObservationRepo).put(updated.id, updated, { expectedRevision: prior.revision });
        if (!saved.ok) return saved;
        return ok({
          observationId: saved.value.data.id,
          status: saved.value.data.status,
          confirmations: saved.value.data.confirmations,
          checkedAt: saved.value.data.checkedAt,
          label: formatObservationLabel(saved.value.data, claim),
        });
      }

      if (request.origin === 'local' && request.status === 'claimed' && request.claimIds.includes(claim.id) && LIVE_CLAIM.has(claim.status) && !claim.sendHold && !claim.forkDetected) {
        const applied = apply(ctx, {
          claimId: claim.id,
          requestId: request.id,
          observationRevision: prior?.revision ?? 0,
          check,
          verifierTrust: configured.trust,
        });
        if (!applied.ok) return applied;
        const afterRows = observationsBy(ctx.tx, { claimId: claim.id });
        if (!afterRows.ok) return afterRows;
        const latestObs = observationOf(afterRows.value, checkReq.txid);
        const latestClaim = claimOf(ctx.tx, claim.id) ?? claim;
        if (latestObs) {
          return ok({
            observationId: latestObs.id,
            status: latestObs.status,
            confirmations: latestObs.confirmations,
            checkedAt: latestObs.checkedAt,
            label: formatObservationLabel(latestObs, latestClaim),
          });
        }
      }

      // Payer vault observation (or watching observation before first chain match): never mutates claim status directly.
      const policy = getChainFinalityPolicy(request.chainId)!;
      diag.polls.push(nowMs);
      const nowIso = ctx.clock.iso();
      const tipHeight = check.tipHeight ?? prior?.lastTipSeen ?? 0;
      if (prior && check.tipHeight !== undefined && check.tipHeight < prior.lastTipSeen) {
        diag.disagreements.push(nowMs);
        const flagged: ChainObservation = { ...prior, disagreement: true, checkedAt: nowIso, revision: prior.revision + 1 };
        const saved = ctx.tx.repo(chainObservationRepo).put(flagged.id, flagged, { expectedRevision: prior.revision });
        if (!saved.ok) return saved;
        return ok({
          observationId: saved.value.data.id,
          status: saved.value.data.status,
          confirmations: saved.value.data.confirmations,
          checkedAt: saved.value.data.checkedAt,
          label: formatObservationLabel(saved.value.data, claim),
        });
      }
      const payerReorged =
        prior?.status === 'confirmed' &&
        (check.matchResult === 'absent' || (check.blockHash !== undefined && check.blockHash !== prior.blockHash));
      const nextStatus: ObservationStatus =
        payerReorged ? 'reorged'
        : check.status === 'pending_confirmation' ? 'pending'
        : check.status === 'confirmed' ? 'confirmed'
        : check.status === 'final' ? 'final'
        : check.status === 'failed' ? (MISMATCH.has(check.matchResult) ? 'mismatched' : 'failed')
        : 'watching';
      if (nextStatus === 'mismatched') diag.mismatches.push(nowMs);
      if (nextStatus === 'reorged' && prior?.status !== 'reorged') diag.reorgs.push(nowMs);
      const nextMatchResult = check.matchResult === 'absent' ? (prior?.matchResult ?? 'none') : check.matchResult;
      const mined = nextStatus === 'confirmed' || nextStatus === 'final';
      const received =
        check.receivedAmount !== undefined && check.receivedAmount !== '0'
          ? { amount: check.receivedAmount, currency: request.asset }
          : undefined;
      const postFinalWatchUntil =
        nextStatus === 'final' && check.blockHeight !== undefined ? check.blockHeight + POST_FINAL_WATCH_BLOCKS : undefined;
      const obs: ChainObservation = {
        id: prior?.id ?? ctx.ids.next(),
        vaultId,
        requestId: request.id,
        claimId: claim.id,
        chainId: request.chainId,
        txid: checkReq.txid,
        status: nextStatus,
        matchResult: nextMatchResult,
        ...(received ? { receivedAmount: received } : {}),
        ...(mined && check.blockHash !== undefined ? { blockHash: check.blockHash } : {}),
        ...(mined && check.blockHeight !== undefined ? { blockHeight: check.blockHeight } : {}),
        confirmations: mined ? check.confirmations : 0,
        requiredConfirmations: policy.requiredConfirmations,
        finalityPolicy: policy.finalityPolicy,
        verifierId: check.verifierVersion || configured.verifier.verifierId,
        verifierTrust: configured.trust,
        observerRole: request.origin === 'local' ? 'payee' : 'payer',
        ...(prior?.firstSeenAt ? { firstSeenAt: prior.firstSeenAt } : check.matchResult !== 'absent' ? { firstSeenAt: nowIso } : {}),
        checkedAt: nowIso,
        lastTipSeen: tipHeight,
        lastProgressAt: !prior || prior.status !== nextStatus || check.confirmations > prior.confirmations ? nowIso : prior.lastProgressAt,
        reorgCount: (prior?.reorgCount ?? 0) + (nextStatus === 'reorged' && prior?.status !== 'reorged' ? 1 : 0),
        disagreement: false,
        ...(postFinalWatchUntil !== undefined ? { postFinalWatchUntil } : {}),
        revision: (prior?.revision ?? 0) + 1,
      };
      const saved = ctx.tx.repo(chainObservationRepo).put(obs.id, obs, { expectedRevision: prior?.revision ?? 0 });
      if (!saved.ok) return saved;
      return ok({
        observationId: saved.value.data.id,
        status: saved.value.data.status,
        confirmations: saved.value.data.confirmations,
        checkedAt: saved.value.data.checkedAt,
        label: formatObservationLabel(saved.value.data, claim),
      });
    },
  });

  const getObservationForClaim = defineQuery({
    name: 'commerce.crypto_observation.get_for_claim',
    module: MODULE,
    capability: 'commerce.crypto_request.read',
    input: z.strictObject({ claimId: uuidv7() }),
    handler: (ctx, input) => {
      const actorId = local(ctx);
      if (!actorId) return err(appError('FORBIDDEN'));
      const claim = claimOf(ctx.tx, input.claimId);
      if (!claim || (claim.payerId !== actorId && claim.payeeId !== actorId)) return err(appError('NOT_FOUND'));
      const rows = observationsBy(ctx.tx, { claimId: claim.id });
      if (!rows.ok) return rows;
      if (rows.value.length === 0) return err(appError('NOT_FOUND'));
      const matched = claim.txRef ? observationOf(rows.value, claim.txRef) : undefined;
      const observation = matched ?? [...rows.value].sort((a, b) => b.revision - a.revision)[0]!;
      return ok({
        observation,
        label: formatObservationLabel(observation, claim),
        ...(observation.deepReorgAlertAt ? { deepReorgAlert: observation.deepReorgAlertAt } : {}),
        ...(observation.budgetPausedAt ? { budgetPaused: observation.budgetPausedAt } : {}),
      });
    },
  });

  const observationDiagnostics = defineQuery({
    name: 'commerce.crypto_observation.diagnostics',
    module: MODULE,
    capability: 'commerce.crypto_request.read',
    input: z.strictObject({ since: timestamp().optional() }),
    handler: (ctx, input) => {
      if (!local(ctx)) return err(appError('FORBIDDEN'));
      const sinceMs = input.since !== undefined ? Date.parse(input.since) : undefined;
      const inRange = (ts: number) => sinceMs === undefined || ts >= sinceMs;
      const nowMs = ctx.clock.now();

      const allObs = observationsBy(ctx.tx, {});
      if (!allObs.ok) return allObs;
      const filteredObs = allObs.value.filter((o) => sinceMs === undefined || Date.parse(o.checkedAt) >= sinceMs);
      const storedDisagreements = filteredObs.filter((o) => o.disagreement).length;
      const storedReorgs = filteredObs.reduce((sum, o) => sum + o.reorgCount, 0);
      const storedDeepReorgs = filteredObs.filter((o) => o.deepReorgAlertAt !== undefined).length;
      const storedMismatches = filteredObs.filter((o) => o.status === 'mismatched').length;
      const budgetPaused = filteredObs.filter((o) => o.budgetPausedAt !== undefined).length;

      return ok({
        polls: diag.polls.filter(inRange).length,
        disagreements: Math.max(diag.disagreements.filter(inRange).length, storedDisagreements),
        reorgs: Math.max(diag.reorgs.filter(inRange).length, storedReorgs),
        deepReorgAlerts: Math.max(diag.deepReorgAlerts.filter(inRange).length, storedDeepReorgs),
        mismatches: Math.max(diag.mismatches.filter(inRange).length, storedMismatches),
        budgetUsed: diag.polls.filter((ts) => nowMs - ts < HOUR_MS).length,
        budgetPaused,
      });
    },
  });

  /** PS-068 V07: a claim joins a request only while the request can still take it. */
  function attach(tx: WriteScope, claimId: string, requestId: string | undefined, requestCid: string | undefined): Result<void, AppError> {
    const claim = claimOf(tx, claimId);
    if (!claim) return ok(undefined);
    // A claim that names no request belongs to the obligation's only open or claimed one.
    let request: CryptoPaymentRequest | undefined;
    if (requestId !== undefined) {
      request = tx.repo(cryptoRequestRepo).get(requestId)?.data;
    } else {
      const forObligation = requestsBy(tx, { obligation: `${claim.dealId}:${claim.obligationId}` });
      if (!forObligation.ok) return forObligation;
      request = forObligation.value.find((r) => r.origin === 'local' && (r.status === 'open' || r.status === 'claimed'));
    }
    if (!request || request.origin !== 'local') return ok(undefined);
    if (request.status !== 'open' && request.status !== 'claimed') return ok(undefined);
    if (request.claimIds.includes(claimId) || request.claimIds.length >= 10) return ok(undefined);
    const uncovered = BigInt(request.amount.amount) - BigInt(request.coveredAmount.amount);
    if (
      claim.method !== 'crypto' ||
      claim.dealId !== request.dealId ||
      claim.obligationId !== request.obligationId ||
      claim.payerId !== request.payerId ||
      claim.payeeId !== request.payeeId ||
      claim.amount.currency !== request.asset ||
      claim.asset?.chainId !== request.chainId ||
      claim.asset.contract?.toLowerCase() !== request.assetDescriptor.contract?.toLowerCase() ||
      (requestCid !== undefined && requestCid !== request.requestCid) ||
      Date.parse(claim.receivedAt) > Date.parse(request.expiresAt) ||
      BigInt(claim.amount.amount) > uncovered
    ) {
      return ok(undefined);
    }
    const txid = claim.txRef?.toLowerCase();
    const reused = request.claimIds.some((id) => {
      const other = claimOf(tx, id);
      return other !== undefined && other.status !== 'failed' && other.status !== 'expired' && other.txRef?.toLowerCase() === txid;
    });
    if (txid !== undefined && reused) return ok(undefined);
    const saved = saveRequest(tx, { ...request, status: 'claimed', claimIds: [...request.claimIds, claimId] });
    return saved.ok ? ok(undefined) : saved;
  }

  const onClaimed = defineSubscriber({
    name: 'commerce.crypto_request_claimed',
    module: MODULE,
    events: [claimedView],
    handler: (ctx, env) => {
      const requestId = env.payload.methodRef?.requestId ?? env.payload.cryptoRequestId;
      if (env.payload.method !== 'crypto') return ok(undefined);
      return attach(ctx.tx, env.payload.claimId, requestId, env.payload.methodRef?.requestCid);
    },
  });

  const onAcknowledged = defineSubscriber({
    name: 'commerce.crypto_request_acknowledged',
    module: MODULE,
    events: [acknowledgedView],
    handler: (ctx, env) => settleForClaim(ctx.tx, env.payload.claimId),
  });

  const onFinalized = defineSubscriber({
    name: 'commerce.crypto_request_finalized',
    module: MODULE,
    events: [finalizedView],
    handler: (ctx, env) => settleForClaim(ctx.tx, env.payload.claimId),
  });

  const onFailed = defineSubscriber({
    name: 'commerce.crypto_request_failed',
    module: MODULE,
    events: [failedView],
    handler: (ctx, env) => settleForClaim(ctx.tx, env.payload.claimId),
  });

  const onExpired = defineSubscriber({
    name: 'commerce.crypto_request_claim_expired',
    module: MODULE,
    events: [expiredView],
    handler: (ctx, env) => {
      const stopped = stopObservations(ctx.tx, env.payload.claimId);
      return stopped.ok ? settleForClaim(ctx.tx, env.payload.claimId) : stopped;
    },
  });

  const onDealCancelled = defineSubscriber({
    name: 'commerce.crypto_request_deal_cancelled',
    module: MODULE,
    events: [dealCancelledView],
    handler: (ctx, env) => {
      const requests = requestsBy(ctx.tx, { dealId: env.payload.dealId });
      if (!requests.ok) return requests;
      for (const request of requests.value) {
        if (request.status !== 'open' && request.status !== 'claimed') continue;
        for (const claimId of request.claimIds) {
          const stopped = stopObservations(ctx.tx, claimId);
          if (!stopped.ok) return stopped;
        }
        const saved = saveRequest(ctx.tx, { ...request, status: 'cancelled' });
        if (!saved.ok) return saved;
      }
      return ok(undefined);
    },
  });

  const onDeletionCompleted = defineSubscriber({
    name: 'commerce.crypto_request_deletion_completed',
    module: MODULE,
    events: [deletionView],
    handler: (ctx, env) => {
      const requests = requestsBy(ctx.tx, {});
      if (!requests.ok) return requests;
      const { principalDid, pseudonym } = env.payload;
      const rename = (value: string) => (value === principalDid ? pseudonym : value);
      for (const request of requests.value) {
        if (request.payeeId !== principalDid && request.payerId !== principalDid) continue;
        const saved = saveRequest(ctx.tx, { ...request, payeeId: rename(request.payeeId), payerId: rename(request.payerId) });
        if (!saved.ok) return saved;
      }
      return ok(undefined);
    },
  });

  /** open -> expired at expiresAt, only when no claim is still in play. The host runs this every 5 minutes. */
  function sweepExpired(ctx: Pick<CommandContext, 'tx' | 'clock'>): Result<{ readonly expired: number }, AppError> {
    const requests = requestsBy(ctx.tx, { status: 'open' });
    if (!requests.ok) return requests;
    let expired = 0;
    for (const request of requests.value) {
      if (Date.parse(request.expiresAt) > ctx.clock.now()) continue;
      const saved = saveRequest(ctx.tx, { ...request, status: 'expired' });
      if (!saved.ok) return saved;
      expired++;
    }
    return ok({ expired });
  }

  return {
    all: [
      create,
      cancel,
      configureVerifier,
      refreshObservation,
      applyObservation,
      due,
      get,
      getObservationForClaim,
      observationDiagnostics,
      onClaimed,
      onAcknowledged,
      onFinalized,
      onFailed,
      onExpired,
      onDealCancelled,
      onDeletionCompleted,
    ] as const,
    sweepExpired,
    /** For check-driver.ts: hand over what a lookup returned. */
    noteTip(chainId: string, height: number): void {
      tips.set(chainId, { height, atMs: options.clock.now() });
    },
    stage(item: StagedChainCheck): string {
      const token = String(++stagedSeq);
      staged.set(token, item);
      return token;
    },
    /** For check-driver.ts: a held claim's txid was found on chain, so it may be signed and sent. */
    stageRelease(claimId: string): string {
      const token = String(++stagedSeq);
      foundHeld.set(token, claimId);
      return token;
    },
    unstage(token: string): void {
      staged.delete(token);
      foundHeld.delete(token);
    },
  };
}

export type CryptoRequestModule = ReturnType<typeof cryptoRequestDefinitions>;
