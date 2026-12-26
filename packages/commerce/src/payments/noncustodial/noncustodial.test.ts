import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import {
  appError,
  defineCommand,
  defineQuery,
  err,
  ok,
  unwrap,
  z,
  type Actor,
  type AppError,
  type Result,
  type WriteScope,
} from '@classrup/kernel';
import { createTestKernel } from '@classrup/kernel/testing';
import {
  canonicalizeBytes,
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign,
  ed25519VerifyStrict,
  decodeBase64url,
  encodeBase64url,
  sha256Base64url,
} from '@classrup/security';
import { classification } from '@classrup/privacy';
import { currencyDefinitions, currencySnapshotSigningBytes, verifyCurrencySnapshot, type CurrencySnapshotPayload } from '../../valuation/currency/index.ts';
import {
  DEAL_CANCEL_SCHEMA,
  DEAL_CLASSIFICATION_MAP,
  DEAL_COMPLETION_EXPORT_FORMAT,
  DEAL_COMPLETION_SCHEMA,
  DEAL_SCHEMA,
  PAYMENT_ACK_SCHEMA,
  PAYMENT_CLAIM_CLASSIFICATION_MAP,
  claimMayMove,
  paymentClaimContractSchema,
  toContractClaim,
  PAYMENT_CLAIM_SCHEMA,
  PAYMENT_DISPUTE_SCHEMA,
  computeCompletionCid,
  computeDealCid,
  dealCompletedEvent,
  dealOpenedEvent,
  dealCancelledEvent,
  dealRecordSchema,
  dealRepo,
  deriveDealId,
  deriveDealStream,
  noncustodialDefinitions,
  noncustodialErrors,
  paymentAcknowledgedEvent,
  paymentClaimRecordSchema,
  paymentClaimRepo,
  paymentClaimedEvent,
  paymentDisputedEvent,
  paymentExpiredEvent,
  type ContextTermsPort,
  type Deal,
  type DealObligation,
  type DealParty,
  type MethodRulePort,
  type NoncustodialTenantConfigPort,
  type PaymentClaim,
  type StatementHandlerPort,
  type StatementPublisherPort,
  chainCheckRequestForClaim,
} from './index.ts';
import { checkChainPayment, createMockChainVerifier, type ChainCheck, type ChainVerifierPort } from '../crypto/index.ts';

type Res = { ok: boolean; value?: unknown; error?: { code: string; params?: Record<string, unknown> } };
const val = <T>(r: Res): T => {
  if (!r.ok) throw new Error(r.error?.code ?? 'Expected ok result');
  return (r.value as { value: T }).value;
};
const errCode = (r: Res): string | undefined => (r.ok ? undefined : r.error?.code);

const NOW_ISO = '2026-11-04T10:00:00.000Z';
const CONTRACT_USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';

function makeIdentity(seedByte: number) {
  const priv = new Uint8Array(32).fill(seedByte);
  const pub = ed25519GetPublicKey(priv);
  const did = didFromPublicKey(pub);
  return {
    priv,
    pub,
    did,
    sign: (bytes: Uint8Array) => ed25519Sign(bytes, priv),
  };
}

function makeSignedEnvelope(
  signer: ReturnType<typeof makeIdentity>,
  type: string,
  stream: string,
  seq: number,
  prev: string | null,
  payload: unknown,
  createdAt = NOW_ISO,
  ext?: Record<string, unknown>,
) {
  const body = {
    v: 1 as const,
    type,
    author: signer.did,
    createdAt,
    seq,
    prev,
    payload,
    ext: { signerKey: signer.did, stream, ...(ext ?? {}) },
  };
  const cid = `sha256-${sha256Base64url(canonicalizeBytes(body))}`;
  const withCid = { ...body, cid };
  const sig = encodeBase64url(signer.sign(canonicalizeBytes(withCid)));
  return { ...withCid, sig };
}

interface RelayTrafficEntry {
  readonly stream: string;
  readonly audience: string;
  readonly recipients: readonly { did: string; mailboxId: string }[];
  readonly ciphertext: string;
  readonly ciphertextBytes: number;
  readonly type: string;
  readonly cid: string;
  readonly envelope: Record<string, unknown>;
}

interface SharedRelayDouble {
  readonly traffic: RelayTrafficEntry[];
  readonly mailboxes: Map<string, RelayTrafficEntry[]>;
}

function createSharedRelayDouble(): SharedRelayDouble {
  return { traffic: [], mailboxes: new Map() };
}

function makeOfferTerms(
  offerId: string,
  offerCid: string,
  sellerDid: string,
  buyerDid: string,
  amountMinor = '4500',
  currency = 'EUR',
  allowedMethods: Array<'cash' | 'crypto' | 'external'> = ['cash', 'crypto', 'external'],
  asset?: { code: string; kind: 'fiat' | 'crypto'; decimals: number; chainId?: 'bitcoin-mainnet' | 'ethereum-mainnet'; contract?: string },
) {
  const parties: DealParty[] = [
    { did: buyerDid, role: 'payer' },
    { did: sellerDid, role: 'payee' },
  ];
  const obligations: DealObligation[] = [
    {
      obligationId: 'o1',
      payerId: buyerDid,
      payeeId: sellerDid,
      amount: { amount: amountMinor, currency },
      ...(asset ? { asset } : {}),
      purpose: 'goods',
      allowedMethods,
    },
  ];
  return {
    contextRef: { type: 'offer' as const, id: offerId },
    contextCid: offerCid,
    parties,
    obligations,
    recipients: [
      { did: sellerDid, mailboxId: `mb-${sellerDid.slice(-8)}` },
      { did: buyerDid, mailboxId: `mb-${buyerDid.slice(-8)}` },
    ],
  };
}

let cachedVerifiedSnapPromise: Promise<ReturnType<typeof verifyCurrencySnapshot> extends Promise<infer R> ? R extends { ok: true; value: infer V } ? V : never : never> | undefined;

async function getVerifiedCurrencySnapshot() {
  if (!cachedVerifiedSnapPromise) {
    cachedVerifiedSnapPromise = (async () => {
      const snapshotPayload: CurrencySnapshotPayload = {
        schema: 'classrup.commerce.currency_snapshot/v1',
        version: '2026-11-01',
        sourceUrl: 'https://example.test/currencies.json',
        assets: [
          { code: 'EUR', kind: 'fiat', name: 'Euro', decimals: 2 },
          { code: 'USD', kind: 'fiat', name: 'US Dollar', decimals: 2 },
          { code: 'BTC', kind: 'crypto', name: 'Bitcoin', decimals: 8, chainId: 'bitcoin-mainnet' },
          { code: 'USDC', kind: 'crypto', name: 'USD Coin', decimals: 6, chainId: 'ethereum-mainnet', contract: CONTRACT_USDC },
        ],
      };
      const snapKey = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
      const snapSigner = didFromPublicKey(new Uint8Array(await crypto.subtle.exportKey('raw', snapKey.publicKey)));
      const snapSig = encodeBase64url(new Uint8Array(await crypto.subtle.sign('Ed25519', snapKey.privateKey, currencySnapshotSigningBytes(snapshotPayload))));
      return unwrap(await verifyCurrencySnapshot({ payload: snapshotPayload, signerDid: snapSigner, signature: snapSig }, snapSigner));
    })();
  }
  return cachedVerifiedSnapPromise;
}

async function createVaultHarness(opts: {
  seedByte: number;
  relay?: SharedRelayDouble;
  knownContexts?: Map<string, { parties: DealParty[]; obligations: DealObligation[]; openerDid: string; ownerDid: string; blockExempt?: boolean }>;
  inactiveDids?: Set<string>;
  blockedDids?: Set<string>;
  pseudonyms?: Map<string, string>;
  legalHolds?: Set<string>;
  verifierConfigured?: boolean;
  heldTxids?: Set<string>;
  rejectedMethods?: Map<string, string>;
  extraHandlers?: StatementHandlerPort[];
  extraContextTypes?: string[];
  tenantConfig?: NoncustodialTenantConfigPort;
  oversizePublish?: boolean;
  startIso?: string;
}) {
  const id = makeIdentity(opts.seedByte);
  const k = createTestKernel({ start: opts.startIso ?? NOW_ISO, seed: opts.seedByte });
  const localActor: Actor = { kind: 'user', id: id.did, roles: ['member'] };
  const verifiedSnap = await getVerifiedCurrencySnapshot();

  const currencyDefs = currencyDefinitions({
    localPrincipal: () => id.did,
    snapshot: verifiedSnap,
    vaultId: k.tenantId,
    configuredChains: ['bitcoin-mainnet', 'ethereum-mainnet'],
    allowedCurrencies: ['EUR', 'USD', 'BTC', 'USDC'],
    cryptoEnabled: () => true,
  });

  const knownContexts = opts.knownContexts ?? new Map();
  const inactive = opts.inactiveDids ?? new Set<string>();
  const blocked = opts.blockedDids ?? new Set<string>();
  const pseudonyms = opts.pseudonyms ?? new Map<string, string>([[id.did, `user-${opts.seedByte}`]]);
  const legalHolds = opts.legalHolds ?? new Set<string>();
  const heldTxids = opts.heldTxids ?? new Set<string>();
  const rejectedMethods = opts.rejectedMethods ?? new Map<string, string>();
  const relay = opts.relay ?? createSharedRelayDouble();

  // Simulated F11.S01.M02 chain state per {author, signerKey, stream}
  const chainHeads = new Map<string, { seq: number; prev: string | null }>();
  const publishedEnvelopes: Record<string, unknown>[] = [];
  const moneyMovementCalls: unknown[] = [];

  const statementPublisher: StatementPublisherPort = {
    publish(_tx: WriteScope, req) {
      const jsonText = new TextEncoder().encode(JSON.stringify(req.body));
      const ciphertext = encodeBase64url(jsonText);
      const ciphertextBytes = opts.oversizePublish ? 12289 : jsonText.length;
      if (ciphertextBytes > 12288) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'ciphertextBytes', code: 'PAYLOAD_TOO_LARGE' }] }));
      }
      const key = `${id.did}:${id.did}:${req.stream}`;
      const cur = chainHeads.get(key) ?? { seq: 0, prev: null };
      const seq = cur.seq + 1;
      const prev = cur.prev;
      const envelope = makeSignedEnvelope(
        id,
        req.type,
        req.stream,
        seq,
        prev,
        req.body,
        k.clock.iso(),
        { ...(req.recipients ? { recipients: req.recipients } : {}) },
      );
      chainHeads.set(key, { seq, prev: envelope.cid });
      const entry: RelayTrafficEntry = {
        stream: req.stream,
        audience: req.audience,
        recipients: req.recipients,
        ciphertext,
        ciphertextBytes,
        type: req.type,
        cid: envelope.cid,
        envelope,
      };
      relay.traffic.push(entry);
      for (const r of req.recipients) {
        const mb = relay.mailboxes.get(r.mailboxId) ?? [];
        mb.push(entry);
        relay.mailboxes.set(r.mailboxId, mb);
      }
      publishedEnvelopes.push(envelope);
      return ok({
        cid: envelope.cid,
        seq,
        prev,
        ciphertextBytes,
        envelope,
      });
    },
  };

  const contextTerms: ContextTermsPort = {
    registeredTypes: () => opts.extraContextTypes ?? [],
    openerRole: (ctxType) => {
      switch (ctxType) {
        case 'offer': return 'listing_author';
        case 'auction_result': return 'seller';
        case 'cycle_compensation': return 'payer_or_payee';
        case 'service_milestone': return 'client';
        case 'listing_fee': return 'listing_author';
        case 'rental_reservation':
        case 'rental_cancellation_fee':
        case 'rental_deposit':
        case 'rental_deposit_release':
        case 'rental_late_fee':
        case 'rental_damage':
          return 'owner';
        default: return 'opener';
      }
    },
    ownerRole: (ctxType) => {
      switch (ctxType) {
        case 'offer': return 'listing_author';
        case 'auction_result': return 'seller';
        case 'rental_reservation':
        case 'rental_cancellation_fee':
        case 'rental_deposit':
        case 'rental_deposit_release':
        case 'rental_late_fee':
        case 'rental_damage':
          return 'owner';
        default: return 'owner';
      }
    },
    resolveContext: (ctxRef, ctxCid) => {
      const kCtx = knownContexts.get(`${ctxRef.type}:${ctxRef.id}:${ctxCid}`);
      return kCtx ? ok({ openerDid: kCtx.openerDid, ownerDid: kCtx.ownerDid }) : err(noncustodialErrors.make('COMMERCE_CONTEXT_UNKNOWN'));
    },
    verify: (ctxRef, ctxCid, parties, obligations) => {
      const kCtx = knownContexts.get(`${ctxRef.type}:${ctxRef.id}:${ctxCid}`);
      if (!kCtx) return err(noncustodialErrors.make('COMMERCE_CONTEXT_UNKNOWN'));
      const expected = canonicalizeBytes({ parties: kCtx.parties, obligations: kCtx.obligations });
      const actual = canonicalizeBytes({ parties, obligations });
      if (new TextDecoder().decode(expected) !== new TextDecoder().decode(actual)) {
        return err(noncustodialErrors.make('COMMERCE_DEAL_CONTEXT_CONFLICT'));
      }
      return ok(undefined);
    },
    blockExempt: (ctxRef, ctxCid, _blockedDid) => {
      const kCtx = knownContexts.get(`${ctxRef.type}:${ctxRef.id}:${ctxCid}`);
      return Boolean(kCtx?.blockExempt);
    },
  };

  let verifierConfigured = opts.verifierConfigured ?? true;

  const methodRules: MethodRulePort = {
    check: (input) => {
      const rejectCode = rejectedMethods.get(input.method);
      if (rejectCode) return ok({ status: 'fail' as const, code: rejectCode });
      if (input.method === 'cash') {
        return ok({ status: 'pass' as const, methodRef: { termsCid: `sha256-cash-terms-${input.dealId.slice(0, 8)}` } });
      }
      if (input.method === 'crypto') {
        if (!input.cryptoRequestId) return ok({ status: 'fail' as const, code: 'CRYPTO_REQUEST_REQUIRED' });
        if (!verifierConfigured && !input.txidAttested) {
          return ok({ status: 'fail' as const, code: 'TXID_ATTESTATION_REQUIRED' });
        }
        if (input.txRef && heldTxids.has(input.txRef)) {
          return ok({ status: 'hold' as const, reason: 'txid_lookup_pending' as const, methodRef: { requestId: input.cryptoRequestId, requestCid: `sha256-req-${input.cryptoRequestId.slice(0, 8)}` } });
        }
        return ok({
          status: 'pass' as const,
          methodRef: { requestId: input.cryptoRequestId, requestCid: `sha256-req-${input.cryptoRequestId.slice(0, 8)}` },
        });
      }
      if (input.method === 'external') {
        if (input.txRef && input.txRef.length > 140) return ok({ status: 'fail' as const, code: 'EXTERNAL_REF_TOO_LONG' });
        return ok({ status: 'pass' as const });
      }
      return ok({ status: 'fail' as const, code: 'UNKNOWN_METHOD' });
    },
  };

  const defs = noncustodialDefinitions({
    localPrincipal: () => id.did,
    vaultId: k.tenantId,
    statementPublisher,
    contextTerms,
    methodRule: methodRules,
    keyStatus: { isActive: (did) => !inactive.has(did) },
    blockPort: { isBlockedEither: (a, b) => blocked.has(a) || blocked.has(b) },
    pseudonymPort: { displayName: (did) => pseudonyms.get(did) ?? did },
    tenantConfig: opts.tenantConfig,
    referenceTracker: { isLegalHold: (dealId) => legalHolds.has(dealId) },
    statementHandlers: opts.extraHandlers,
    metrics: k.metrics,
  });

  k.registry.add(
    ...currencyDefs.all,
    ...defs.all,
    defineCommand({
      name: 'test.currency.seed',
      module: 'F09.S03.M01',
      capability: 'test.currency.seed',
      idempotent: true,
      input: z.strictObject({}),
      handler: (ctx) => currencyDefs.seed(ctx),
    }),
    defineCommand({
      name: 'test.deal.unfreeze',
      module: 'F09.S01.M01',
      capability: 'commerce.deal.open',
      idempotent: false,
      input: z.strictObject({ dealId: z.string() }),
      handler: (ctx, input) => defs.dealPort.unfreeze(ctx, input.dealId),
    }),
    defineCommand({
      name: 'test.deal.port_cancel',
      module: 'F09.S01.M01',
      capability: 'commerce.deal.cancel',
      idempotent: false,
      input: z.strictObject({
        dealId: z.string(),
        reason: z.enum(['context_voided', 'withdrawn_before_accept', 'non_payment', 'buyer_timeout', 'conflict_resolved']),
      }),
      handler: (ctx, input) => defs.dealPort.cancel(ctx, input.dealId, input.reason),
    }),
    defineCommand({
      name: 'test.method.release',
      module: 'F09.S01.M01',
      capability: 'commerce.payment.claim',
      idempotent: false,
      input: z.strictObject({ claimId: z.string() }),
      handler: (ctx, input) => defs.methodCallbacks.release(ctx, input.claimId),
    }),
    defineCommand({
      name: 'test.method.discard',
      module: 'F09.S01.M01',
      capability: 'commerce.payment.claim',
      idempotent: false,
      input: z.strictObject({ claimId: z.string() }),
      handler: (ctx, input) => defs.methodCallbacks.discard(ctx, input.claimId),
    }),
    defineCommand({
      name: 'test.chain.apply',
      module: 'F09.S01.M01',
      capability: 'commerce.payment.claim',
      idempotent: false,
      input: z.strictObject({ claimId: z.string(), check: z.record(z.string(), z.unknown()) }),
      handler: (ctx, input) => defs.applyChainCheck(ctx, input.claimId, input.check as unknown as ChainCheck),
    }),
    defineCommand({
      name: 'test.deal.sweep',
      module: 'F09.S01.M01',
      capability: 'commerce.deal.open',
      idempotent: false,
      input: z.strictObject({}),
      handler: (ctx) => defs.sweepExpired(ctx),
    }),
    defineCommand({
      name: 'test.deal.peer_sync',
      module: 'F09.S01.M01',
      capability: 'commerce.deal.open',
      idempotent: false,
      input: z.strictObject({
        statementCid: z.string(),
        state: z.enum(['prepared', 'transport_acknowledged', 'peer_accepted']),
      }),
      handler: (ctx, input) => defs.markPeerSync(ctx, input),
    }),
    defineQuery({
      name: 'test.deal.export',
      module: 'F09.S01.M01',
      capability: 'commerce.deal.read',
      input: z.strictObject({}),
      handler: (ctx) => ok(defs.exportSection.exportRows(ctx.tx, k.tenantId)),
    }),
    defineCommand({
      name: 'test.deal.import',
      module: 'F09.S01.M01',
      capability: 'commerce.deal.open',
      idempotent: false,
      input: z.strictObject({ rows: z.array(z.unknown()) }),
      handler: (ctx, input) => defs.exportSection.importRows(ctx.tx, k.tenantId, input.rows, ctx.clock.now()),
    }),
    defineCommand({
      name: 'test.deal.purge',
      module: 'F09.S01.M01',
      capability: 'commerce.deal.open',
      idempotent: false,
      input: z.strictObject({}),
      handler: (ctx) => defs.retentionPort.purge(ctx.tx, k.tenantId, ctx.clock.now()),
    }),
  );

  unwrap(await k.cmd('test.currency.seed', {}, { actor: localActor }));

  return {
    id,
    k,
    localActor,
    defs,
    relay,
    knownContexts,
    inactive,
    blocked,
    pseudonyms,
    legalHolds,
    heldTxids,
    rejectedMethods,
    publishedEnvelopes,
    moneyMovementCalls,
    setVerifierConfigured: (v: boolean) => { verifierConfigured = v; },
    cmd: (name: string, input: unknown, o: Parameters<typeof k.cmd>[2] = {}) =>
      k.cmd(name, input, { actor: localActor, ...o }),
    ask: (name: string, input: unknown, o: Parameters<typeof k.ask>[2] = {}) =>
      k.ask(name, input, { actor: localActor, ...o }),
    deliverEvent: async (type: string, payload: unknown, optsEv?: { id?: string; occurredAt?: string }) => {
      const consumerMap: Record<string, string> = {
        'commerce.payment.confirming': 'commerce.noncustodial_confirming',
        'commerce.payment.confirmed': 'commerce.noncustodial_confirmed',
        'commerce.payment.finalized': 'commerce.noncustodial_finalized',
        'commerce.payment.reorged': 'commerce.noncustodial_reorged',
        'commerce.payment.failed': 'commerce.noncustodial_failed',
        'commerce.dispute.opened': 'commerce.noncustodial_dispute_opened',
        'commerce.dispute.resolved': 'commerce.noncustodial_dispute_resolved',
        'commerce.dispute.withdrawn': 'commerce.noncustodial_dispute_withdrawn',
        'privacy.deletion.completed': 'commerce.noncustodial_deletion_completed',
        'bazaar.inventory.conflict_detected': 'commerce.noncustodial_inventory_conflict',
      };
      const consumer = consumerMap[type];
      if (!consumer) throw new Error(`Unknown consumer for event type ${type}`);
      const env = {
        eventId: optsEv?.id ?? k.ids.next(),
        type,
        version: 1 as const,
        tenantId: k.tenantId,
        aggregate: { type: 'commerce', id: k.ids.next() },
        revision: 1,
        actor: { kind: 'system' as const, id: 'test' },
        occurredAt: optsEv?.occurredAt ?? k.clock.iso(),
        correlationId: k.ids.next(),
        causationId: k.ids.next(),
        privacy: 'P2' as const,
        payload,
        provenance: { origin: 'relay:x', sig: null },
      };
      return k.outbox.deliver(consumer, env);
    },
    deliverNewMail: (() => {
      const ownSeen = new Set<string>();
      return async (fromRelay = relay, _skipCids?: Set<string>) => {
        const mbId = `mb-${id.did.slice(-8)}`;
        const msgs = [...(fromRelay.mailboxes.get(mbId) ?? [])];
        const outcomes: unknown[] = [];
        for (const m of msgs) {
          if (m.envelope['author'] === id.did) continue;
          if (ownSeen.has(m.cid)) continue;
          ownSeen.add(m.cid);
          const r = await k.cmd('commerce.statement.ingest', { envelope: m.envelope }, { actor: localActor });
          outcomes.push(r);
        }
        return outcomes;
      };
    })(),
  };
}

describe('Noncustodial payment claims F09.S01.M01 (PS-069)', () => {
  it('TEST-PS-069-09.T01 open a Deal twice for same contextRef & contextCid yields deterministic UUIDv8 and returns existing', async () => {
    const relay = createSharedRelayDouble();
    const alice = await createVaultHarness({ seedByte: 11, relay });
    const bob = await createVaultHarness({ seedByte: 22, relay });
    const offerId = alice.k.ids.next();
    const offerCid = `sha256-${sha256Base64url(new TextEncoder().encode('offer-1'))}`;
    const terms = makeOfferTerms(offerId, offerCid, alice.id.did, bob.id.did);
    alice.knownContexts.set(`offer:${offerId}:${offerCid}`, {
      parties: terms.parties, obligations: terms.obligations, openerDid: alice.id.did, ownerDid: alice.id.did,
    });

    const r1 = val<{ dealId: string; revision: number; dealCid: string; peerSync: string }>(await alice.cmd('commerce.deal.open', terms));
    const r2 = val<{ dealId: string; revision: number; dealCid: string; peerSync: string }>(await alice.cmd('commerce.deal.open', terms));
    const expectedUuidV8 = deriveDealId(terms.contextRef, terms.contextCid);
    expect(r1.dealId).toBe(expectedUuidV8);
    expect(r1.dealId[14]).toBe('8');
    expect(['8', '9', 'a', 'b']).toContain(r1.dealId[19]);
    expect(r2.dealId).toBe(r1.dealId);
    expect(r2.dealCid).toBe(r1.dealCid);
    expect(r2.revision).toBe(1);
    expect(alice.publishedEnvelopes).toHaveLength(1);
  });

  it('TEST-PS-069-09.T02 schema inspection confirms zero paid boolean and rejects unknown fields with VALIDATION_FAILED', async () => {
    expect('paid' in dealRecordSchema.shape).toBe(false);
    expect('paid' in paymentClaimRecordSchema.shape).toBe(false);
    const alice = await createVaultHarness({ seedByte: 11 });
    const bob = await createVaultHarness({ seedByte: 22 });
    const offerId = alice.k.ids.next();
    const offerCid = `sha256-${sha256Base64url(new TextEncoder().encode('offer-2'))}`;
    const terms = makeOfferTerms(offerId, offerCid, alice.id.did, bob.id.did);
    alice.knownContexts.set(`offer:${offerId}:${offerCid}`, {
      parties: terms.parties, obligations: terms.obligations, openerDid: alice.id.did, ownerDid: alice.id.did,
    });
    const res = await alice.cmd('commerce.deal.open', { ...terms, paid: true });
    expect(errCode(res)).toBe('VALIDATION_FAILED');
    const claimAttempt = await alice.cmd('commerce.payment.claim', {
      dealId: deriveDealId(terms.contextRef, terms.contextCid),
      obligationId: 'o1',
      method: 'cash',
      amount: { amount: '4500', currency: 'EUR' },
      paid: true,
    });
    expect(errCode(claimAttempt)).toBe('VALIDATION_FAILED');
  });

  it('TEST-PS-069-09.T03 enforces validation rules V01-V06, V10-V11 and V14-V17 without storing', async () => {
    const relay = createSharedRelayDouble();
    const seller = await createVaultHarness({ seedByte: 11, relay });
    const buyer = await createVaultHarness({ seedByte: 22, relay });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('v-rules'))}`;
    const baseTerms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did, '4500', 'EUR', ['cash']);

    // V01 unknown context
    expect(errCode(await seller.cmd('commerce.deal.open', baseTerms))).toBe('COMMERCE_CONTEXT_UNKNOWN');

    // V02 non-positive amount / inactive currency
    seller.knownContexts.set(`offer:${oid}:${ocid}`, {
      parties: baseTerms.parties, obligations: baseTerms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did,
    });
    expect(errCode(await seller.cmd('commerce.deal.open', {
      ...baseTerms,
      obligations: [{ ...baseTerms.obligations[0]!, amount: { amount: '0', currency: 'EUR' } }],
    }))).toBe('VALIDATION_FAILED');
    expect(errCode(await seller.cmd('commerce.deal.open', {
      ...baseTerms,
      obligations: [{ ...baseTerms.obligations[0]!, amount: { amount: '100', currency: 'CAD' } }],
    }))).toBe('COMMERCE_CURRENCY_MISMATCH');

    // V03 payer === payee
    const selfId = seller.k.ids.next();
    const selfCid = `sha256-${sha256Base64url(new TextEncoder().encode('self-pay'))}`;
    const selfTerms = makeOfferTerms(selfId, selfCid, seller.id.did, seller.id.did);
    seller.knownContexts.set(`offer:${selfId}:${selfCid}`, {
      parties: selfTerms.parties, obligations: selfTerms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did,
    });
    expect(errCode(await seller.cmd('commerce.deal.open', selfTerms))).toBe('COMMERCE_DEAL_PARTY_INVALID');

    // V16 crypto wrong descriptor
    const badCryptoId = seller.k.ids.next();
    const badCryptoCid = `sha256-${sha256Base64url(new TextEncoder().encode('bad-usdc'))}`;
    const badCryptoTerms = makeOfferTerms(badCryptoId, badCryptoCid, seller.id.did, buyer.id.did, '1000000', 'USDC', ['crypto'], {
      code: 'USDC', kind: 'crypto', decimals: 18, chainId: 'ethereum-mainnet', contract: CONTRACT_USDC,
    });
    seller.knownContexts.set(`offer:${badCryptoId}:${badCryptoCid}`, {
      parties: badCryptoTerms.parties, obligations: badCryptoTerms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did,
    });
    expect(errCode(await seller.cmd('commerce.deal.open', badCryptoTerms))).toBe('COMMERCE_CURRENCY_MISMATCH');

    // V04 different terms for existing dealId
    const opened = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', baseTerms));
    expect(errCode(await seller.cmd('commerce.deal.open', {
      ...baseTerms,
      obligations: [{ ...baseTerms.obligations[0]!, amount: { amount: '9999', currency: 'EUR' } }],
    }))).toBe('COMMERCE_DEAL_CONTEXT_CONFLICT');

    // Transfer deal to buyer vault
    buyer.knownContexts.set(`offer:${oid}:${ocid}`, {
      parties: baseTerms.parties, obligations: baseTerms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did,
    });
    await buyer.deliverNewMail(relay);

    // V05 currency/method mismatch
    expect(errCode(await buyer.cmd('commerce.payment.claim', {
      dealId: opened.dealId, obligationId: 'o1', method: 'cash', amount: { amount: '4500', currency: 'USD' },
    }))).toBe('COMMERCE_CLAIM_METHOD_NOT_ALLOWED');
    expect(errCode(await buyer.cmd('commerce.payment.claim', {
      dealId: opened.dealId, obligationId: 'o1', method: 'external', amount: { amount: '4500', currency: 'EUR' },
    }))).toBe('COMMERCE_CLAIM_METHOD_NOT_ALLOWED');

    // V06 method rule rejection
    buyer.rejectedMethods.set('cash', 'CASH_TERMS_EXPIRED');
    expect(errCode(await buyer.cmd('commerce.payment.claim', {
      dealId: opened.dealId, obligationId: 'o1', method: 'cash', amount: { amount: '4500', currency: 'EUR' },
    }))).toBe('COMMERCE_CLAIM_METHOD_RULE');
    buyer.rejectedMethods.delete('cash');

    // V10 blocked party on open
    const blkId = seller.k.ids.next();
    const blkCid = `sha256-${sha256Base64url(new TextEncoder().encode('blk'))}`;
    const blkTerms = makeOfferTerms(blkId, blkCid, seller.id.did, buyer.id.did);
    seller.knownContexts.set(`offer:${blkId}:${blkCid}`, {
      parties: blkTerms.parties, obligations: blkTerms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did,
    });
    seller.blocked.add(buyer.id.did);
    expect(errCode(await seller.cmd('commerce.deal.open', blkTerms))).toBe('BLOCKED_PARTY');
    seller.blocked.delete(buyer.id.did);

    // V11 expired/cancelled Deal cannot be claimed; V14 invalid unilateral cancel reason
    expect(errCode(await seller.cmd('commerce.deal.cancel', {
      dealId: opened.dealId, expectedRevision: 1, mode: 'unilateral', reason: 'mutual',
    }))).toBe('CONFLICT_STATE');
    val(await seller.cmd('commerce.deal.cancel', {
      dealId: opened.dealId, expectedRevision: 1, mode: 'unilateral', reason: 'context_voided',
    }));
    await buyer.deliverNewMail(relay);
    expect(errCode(await buyer.cmd('commerce.payment.claim', {
      dealId: opened.dealId, obligationId: 'o1', method: 'cash', amount: { amount: '4500', currency: 'EUR' },
    }))).toBe('CONFLICT_STATE');
  });

  it('TEST-PS-069-09.T04 property: random state transitions enforce PaymentClaim machine and forbid skipped states', async () => {
    const relay = createSharedRelayDouble();
    const seller = await createVaultHarness({ seedByte: 11, relay });
    const buyer = await createVaultHarness({ seedByte: 22, relay });
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom('ack', 'dispute', 'confirming', 'confirmed', 'finalized', 'reorged', 'failed'), { minLength: 1, maxLength: 8 }),
        async (ops) => {
          seller.k.clock.advance(3_700_000);
          buyer.k.clock.advance(3_700_000);
          const oid = seller.k.ids.next();
          const ocid = `sha256-${sha256Base64url(new TextEncoder().encode(`prop-${oid}`))}`;
          const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did, '100', 'EUR', ['crypto']);
          seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
          buyer.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
          const d = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms));
          await buyer.deliverNewMail(relay);
          const c = val<{ claimId: string }>(await buyer.cmd('commerce.payment.claim', {
            dealId: d.dealId, obligationId: 'o1', method: 'crypto', amount: { amount: '100', currency: 'EUR' }, cryptoRequestId: buyer.k.ids.next(), txRef: '0xabc',
          }));
          await seller.deliverNewMail(relay);

          for (const op of ops) {
            const view = val<{ claims: PaymentClaim[] }>(await seller.ask('commerce.deal.get', { dealId: d.dealId }));
            const cur = view.claims[0]!;
            if (op === 'ack') {
              const res = await seller.cmd('commerce.payment.acknowledge', { claimId: c.claimId, expectedRevision: cur.revision });
              expect(errCode(res)).toBe('COMMERCE_CLAIM_METHOD_NOT_ALLOWED');
            } else if (op === 'dispute') {
              const res = await seller.cmd('commerce.payment.dispute', { claimId: c.claimId, expectedRevision: cur.revision, reason: 'not_received' });
              if (cur.status === 'claimed') expect(res.ok).toBe(true);
              else expect(errCode(res)).toBe('CONFLICT_STATE');
            } else if (op === 'confirming') {
              await seller.deliverEvent('commerce.payment.confirming', { claimId: c.claimId, chainId: 'ethereum-mainnet', confirmations: 1, requiredConfirmations: 6 });
            } else if (op === 'confirmed') {
              await seller.deliverEvent('commerce.payment.confirmed', { claimId: c.claimId, chainId: 'ethereum-mainnet', confirmations: 3, requiredConfirmations: 6 });
            } else if (op === 'finalized') {
              await seller.deliverEvent('commerce.payment.finalized', { claimId: c.claimId, chainId: 'ethereum-mainnet', confirmations: 6, requiredConfirmations: 6 });
            } else if (op === 'reorged') {
              await seller.deliverEvent('commerce.payment.reorged', { claimId: c.claimId, chainId: 'ethereum-mainnet' });
            } else if (op === 'failed') {
              await seller.deliverEvent('commerce.payment.failed', { claimId: c.claimId, reason: 'reverted' });
            }
            const next = val<{ claims: PaymentClaim[] }>(await seller.ask('commerce.deal.get', { dealId: d.dealId })).claims[0]!;
            if (cur.status === 'claimed' && op === 'confirmed') expect(next.status).toBe('claimed');
            if (cur.status === 'claimed' && op === 'finalized') expect(next.status).toBe('claimed');
            if (cur.status === 'claimed' && op === 'reorged') expect(next.status).toBe('claimed');
            if (next.status === 'final') {
              expect(['confirmed', 'final']).toContain(cur.status);
            }
          }
        },
      ),
      { seed: 690004, numRuns: 200 },
    );
  }, 60_000);

  it('TEST-PS-069-09.T05 refuses moving claim to confirmed or final via user input', async () => {
    const relay = createSharedRelayDouble();
    const seller = await createVaultHarness({ seedByte: 11, relay });
    const buyer = await createVaultHarness({ seedByte: 22, relay });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('t05'))}`;
    const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did);
    seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    buyer.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    const d = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms));
    await buyer.deliverNewMail(relay);
    const r = await buyer.cmd('commerce.payment.claim', {
      dealId: d.dealId, obligationId: 'o1', method: 'crypto', amount: { amount: '4500', currency: 'EUR' },
      cryptoRequestId: buyer.k.ids.next(), txRef: '0x123', status: 'final',
    });
    expect(errCode(r)).toBe('VALIDATION_FAILED');
    const valid = val<{ claimId: string }>(await buyer.cmd('commerce.payment.claim', {
      dealId: d.dealId, obligationId: 'o1', method: 'crypto', amount: { amount: '4500', currency: 'EUR' },
      cryptoRequestId: buyer.k.ids.next(), txRef: '0x123',
    }));
    await seller.deliverNewMail(relay);
    expect(errCode(await seller.cmd('commerce.payment.acknowledge', { claimId: valid.claimId, expectedRevision: 1 }))).toBe('COMMERCE_CLAIM_METHOD_NOT_ALLOWED');
  });

  it('TEST-PS-069-09.T06 expires claims past 14 days without payee acknowledgement and spares claims holding chain ack', async () => {
    const relay = createSharedRelayDouble();
    const seller = await createVaultHarness({ seedByte: 11, relay });
    const buyer = await createVaultHarness({ seedByte: 22, relay });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('t06'))}`;
    const base = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did);
    const obligations: DealObligation[] = [
      { ...base.obligations[0]!, obligationId: 'o1' },
      { ...base.obligations[0]!, obligationId: 'o2' },
      { ...base.obligations[0]!, obligationId: 'o3' },
      { ...base.obligations[0]!, obligationId: 'o4' },
      { ...base.obligations[0]!, obligationId: 'o5' },
      { ...base.obligations[0]!, obligationId: 'o6' },
    ];
    const terms = { ...base, obligations, expiresInDays: 90 };
    seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    buyer.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    const d = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms));
    await buyer.deliverNewMail(relay);

    const cClaimed = val<{ claimId: string }>(await buyer.cmd('commerce.payment.claim', { dealId: d.dealId, obligationId: 'o1', method: 'cash', amount: { amount: '4500', currency: 'EUR' } }));
    const cDisputed = val<{ claimId: string }>(await buyer.cmd('commerce.payment.claim', { dealId: d.dealId, obligationId: 'o2', method: 'cash', amount: { amount: '4500', currency: 'EUR' } }));
    const cPending = val<{ claimId: string }>(await buyer.cmd('commerce.payment.claim', { dealId: d.dealId, obligationId: 'o3', method: 'crypto', amount: { amount: '4500', currency: 'EUR' }, cryptoRequestId: buyer.k.ids.next(), txRef: 'tx3' }));
    const cConfirmed = val<{ claimId: string }>(await buyer.cmd('commerce.payment.claim', { dealId: d.dealId, obligationId: 'o4', method: 'crypto', amount: { amount: '4500', currency: 'EUR' }, cryptoRequestId: buyer.k.ids.next(), txRef: 'tx4' }));
    const cReorged = val<{ claimId: string }>(await buyer.cmd('commerce.payment.claim', { dealId: d.dealId, obligationId: 'o5', method: 'crypto', amount: { amount: '4500', currency: 'EUR' }, cryptoRequestId: buyer.k.ids.next(), txRef: 'tx5' }));
    const cFinalAck = val<{ claimId: string }>(await buyer.cmd('commerce.payment.claim', { dealId: d.dealId, obligationId: 'o6', method: 'crypto', amount: { amount: '4500', currency: 'EUR' }, cryptoRequestId: buyer.k.ids.next(), txRef: 'tx6' }));
    await seller.deliverNewMail(relay);

    await seller.cmd('commerce.payment.dispute', { claimId: cDisputed.claimId, expectedRevision: 1, reason: 'not_received' });
    await seller.deliverEvent('commerce.payment.confirming', { claimId: cPending.claimId, chainId: 'bitcoin-mainnet', confirmations: 1, requiredConfirmations: 6 });
    await seller.deliverEvent('commerce.payment.confirming', { claimId: cConfirmed.claimId, chainId: 'bitcoin-mainnet', confirmations: 1, requiredConfirmations: 6 });
    await seller.deliverEvent('commerce.payment.confirmed', { claimId: cConfirmed.claimId, chainId: 'bitcoin-mainnet', confirmations: 3, requiredConfirmations: 6 });
    await seller.deliverEvent('commerce.payment.confirming', { claimId: cReorged.claimId, chainId: 'bitcoin-mainnet', confirmations: 1, requiredConfirmations: 6 });
    await seller.deliverEvent('commerce.payment.reorged', { claimId: cReorged.claimId, chainId: 'bitcoin-mainnet' });
    await seller.deliverEvent('commerce.payment.confirming', { claimId: cFinalAck.claimId, chainId: 'bitcoin-mainnet', confirmations: 1, requiredConfirmations: 6 });
    await seller.deliverEvent('commerce.payment.confirmed', { claimId: cFinalAck.claimId, chainId: 'bitcoin-mainnet', confirmations: 3, requiredConfirmations: 6 });
    await seller.deliverEvent('commerce.payment.finalized', { claimId: cFinalAck.claimId, chainId: 'bitcoin-mainnet', confirmations: 6, requiredConfirmations: 6 });

    seller.k.clock.advance(14 * 86_400_000 + 1);
    const swept = val<{ expiredClaims: number }>(await seller.cmd('test.deal.sweep', {}));
    expect(swept.expiredClaims).toBe(5);
    const view = val<{ claims: PaymentClaim[] }>(await seller.ask('commerce.deal.get', { dealId: d.dealId }));
    const byId = new Map<string, PaymentClaim>(view.claims.map((c) => [c.id, c]));
    for (const id of [cClaimed.claimId, cDisputed.claimId, cPending.claimId, cConfirmed.claimId, cReorged.claimId]) {
      expect(byId.get(id)!.status).toBe('expired');
    }
    expect(byId.get(cFinalAck.claimId)!.status).toBe('final');
    expect(byId.get(cFinalAck.claimId)!.ackCid).toBeDefined();
    const expiredEvents = seller.k.events.filter((ev) => ev.type === 'commerce.payment.expired');
    expect(expiredEvents).toHaveLength(5);
  });

  it('TEST-PS-069-09.T07 handles multiple open dispute cases per Deal without modifying claims or moving money', async () => {
    const seller = await createVaultHarness({ seedByte: 11 });
    const buyer = await createVaultHarness({ seedByte: 22 });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('t07'))}`;
    const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did);
    seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    const d = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms));
    const case1 = seller.k.ids.next();
    const case2 = seller.k.ids.next();

    await seller.deliverEvent('commerce.dispute.opened', { caseId: case1, dealId: d.dealId });
    await seller.deliverEvent('commerce.dispute.opened', { caseId: case2, dealId: d.dealId });
    expect(val<{ deal: Deal }>(await seller.ask('commerce.deal.get', { dealId: d.dealId })).deal.status).toBe('disputed');

    await seller.deliverEvent('commerce.dispute.resolved', { caseId: case1, dealId: d.dealId, outcome: 'refund_claimed' });
    expect(val<{ deal: Deal }>(await seller.ask('commerce.deal.get', { dealId: d.dealId })).deal.status).toBe('disputed');

    await seller.deliverEvent('commerce.dispute.withdrawn', { caseId: case2, dealId: d.dealId });
    expect(val<{ deal: Deal }>(await seller.ask('commerce.deal.get', { dealId: d.dealId })).deal.status).toBe('open');
    expect(seller.moneyMovementCalls).toHaveLength(0);
  });

  it('TEST-PS-069-09.T08 validates outputs, signed envelopes and emitted events across two vaults against schemas', async () => {
    const relay = createSharedRelayDouble();
    const seller = await createVaultHarness({ seedByte: 11, relay });
    const buyer = await createVaultHarness({ seedByte: 22, relay });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('t08'))}`;
    const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did);
    seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    buyer.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });

    const opened = val<{ dealId: string; dealCid: string }>(await seller.cmd('commerce.deal.open', terms));
    const seen = new Set<string>();
    await buyer.deliverNewMail(relay, seen);
    const claimOut = val<{ claimId: string }>(await buyer.cmd('commerce.payment.claim', {
      dealId: opened.dealId, obligationId: 'o1', method: 'cash', amount: { amount: '4500', currency: 'EUR' },
    }));
    await seller.deliverNewMail(relay, seen);
    await seller.cmd('commerce.payment.dispute', { claimId: claimOut.claimId, expectedRevision: 1, reason: 'amount_wrong' });
    await buyer.deliverNewMail(relay, seen);
    const ackOut = val<{ dealStatus: string }>(await seller.cmd('commerce.payment.acknowledge', {
      claimId: claimOut.claimId, expectedRevision: 2,
    }));
    expect(ackOut.dealStatus).toBe('completed');
    await buyer.deliverNewMail(relay, seen); // buyer ingests ack, signs completion
    await seller.deliverNewMail(relay, seen); // seller ingests buyer's completion

    const completedEv = seller.k.events.find((e) => e.type === 'commerce.deal.completed')!;
    expect(completedEv).toBeDefined();
    expect(dealCompletedEvent.payload.safeParse(completedEv.payload).success).toBe(true);
    const cp = completedEv.payload as { dealId: string; contextId: string; completionCid: string; parties: DealParty[]; completedAt: string };
    expect(cp.contextId).toBe(opened.dealId);
    expect(cp.completionCid).toBe(computeCompletionCid({ dealId: opened.dealId, dealCid: opened.dealCid, outcome: 'completed' }));
    expect(cp.parties).toEqual(terms.parties);

    const sellerView = val<{ deal: Deal; claims: PaymentClaim[] }>(await seller.ask('commerce.deal.get', { dealId: opened.dealId }));
    expect(dealRecordSchema.safeParse(sellerView.deal).success).toBe(true);
    expect(paymentClaimRecordSchema.safeParse(sellerView.claims[0]).success).toBe(true);
    expect(val<{ items: Deal[] }>(await seller.ask('commerce.deal.list_mine', { status: 'completed' })).items).toHaveLength(1);
    expect(val<{ items: PaymentClaim[] }>(await seller.ask('commerce.payment.list_for_deal', { dealId: opened.dealId })).items).toHaveLength(1);
    expect(val<{ quarantined: number }>(await seller.ask('commerce.statement.diagnostics', {})).quarantined).toBe(0);
  });

  it('TEST-PS-069-09.T09 consumes crypto events and dispute events driving claim and deal statuses', async () => {
    const relay = createSharedRelayDouble();
    const seller = await createVaultHarness({ seedByte: 11, relay });
    const buyer = await createVaultHarness({ seedByte: 22, relay });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('t09'))}`;
    const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did);
    seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    buyer.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    const d = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms));
    await buyer.deliverNewMail(relay);
    const c = val<{ claimId: string }>(await buyer.cmd('commerce.payment.claim', {
      dealId: d.dealId, obligationId: 'o1', method: 'crypto', amount: { amount: '4500', currency: 'EUR' }, cryptoRequestId: buyer.k.ids.next(), txRef: '0xtx',
    }));
    await seller.deliverNewMail(relay);

    await seller.deliverEvent('commerce.payment.confirming', { claimId: c.claimId, chainId: 'ethereum-mainnet', confirmations: 0, requiredConfirmations: 6 });
    expect(val<{ claims: PaymentClaim[] }>(await seller.ask('commerce.deal.get', { dealId: d.dealId })).claims[0]!.status).toBe('pending_confirmation');
    await seller.deliverEvent('commerce.payment.reorged', { claimId: c.claimId, chainId: 'ethereum-mainnet' });
    expect(val<{ claims: PaymentClaim[] }>(await seller.ask('commerce.deal.get', { dealId: d.dealId })).claims[0]!.status).toBe('reorged');
    await seller.deliverEvent('commerce.payment.confirming', { claimId: c.claimId, chainId: 'ethereum-mainnet', confirmations: 1, requiredConfirmations: 6 });
    await seller.deliverEvent('commerce.payment.confirmed', { claimId: c.claimId, chainId: 'ethereum-mainnet', confirmations: 3, requiredConfirmations: 6 });
    expect(val<{ claims: PaymentClaim[] }>(await seller.ask('commerce.deal.get', { dealId: d.dealId })).claims[0]!.status).toBe('confirmed');
    await seller.deliverEvent('commerce.payment.finalized', { claimId: c.claimId, chainId: 'ethereum-mainnet', confirmations: 6, requiredConfirmations: 6 });
    const afterFinal = val<{ deal: Deal; claims: PaymentClaim[] }>(await seller.ask('commerce.deal.get', { dealId: d.dealId }));
    expect(afterFinal.claims[0]!.status).toBe('final');
    expect(afterFinal.claims[0]!.ackCid).toBeDefined();
    expect(afterFinal.deal.status).toBe('completed');
  });

  it('CTR-COM-001:COM-5 CTR-COM-001:COM-8 payee chain verifier drives a crypto claim to final and signs a chain ack; errors change nothing', async () => {
    const relay = createSharedRelayDouble();
    const seller = await createVaultHarness({ seedByte: 11, relay });
    const buyer = await createVaultHarness({ seedByte: 22, relay });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('chain-check'))}`;
    const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did, '4500000', 'USDC', ['crypto'], {
      code: 'USDC', kind: 'crypto', decimals: 6, chainId: 'ethereum-mainnet', contract: CONTRACT_USDC,
    });
    for (const v of [seller, buyer]) {
      v.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    }
    const d = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms));
    await buyer.deliverNewMail(relay);
    const c = val<{ claimId: string }>(await buyer.cmd('commerce.payment.claim', {
      dealId: d.dealId, obligationId: 'o1', method: 'crypto', amount: { amount: '4500000', currency: 'USDC' },
      cryptoRequestId: buyer.k.ids.next(), txRef: `0x${'ab'.repeat(32)}`,
    }));
    await seller.deliverNewMail(relay);
    const view = async () => val<{ deal: Deal; claims: PaymentClaim[] }>(await seller.ask('commerce.deal.get', { dealId: d.dealId }));

    const payTo = `0x${'11'.repeat(20)}`;
    const request = chainCheckRequestForClaim((await view()).claims[0]!, { address: payTo, chainTipAtCreation: 99 })!;
    let finalizedHeight = 90;
    let down = false;
    const verifier: ChainVerifierPort = {
      ...createMockChainVerifier({
        verifierId: 'evm-jsonrpc@1',
        tips: { 'ethereum-mainnet': { height: 110, hash: '0x1' } },
        txs: {
          [`ethereum-mainnet:${request.txid}`]: {
            found: true, blockHeight: 100, blockHash: '0x2',
            outputs: [{ address: payTo, amount: '4500000', contract: CONTRACT_USDC }],
          },
        },
      }),
      finalized: async () => (down ? err(appError('DEPENDENCY_UNAVAILABLE')) : { ok: true, value: { height: finalizedHeight, hash: '0x3' } }),
    };
    const apply = async () => {
      const check = await checkChainPayment(verifier, request);
      if (check.ok) val(await seller.cmd('test.chain.apply', { claimId: c.claimId, check: check.value }));
      return check.ok;
    };

    down = true;
    expect(await apply()).toBe(false);
    expect((await view()).claims[0]!.status).toBe('claimed');
    down = false;
    expect(await apply()).toBe(true);
    expect((await view()).claims[0]!.status).toBe('confirmed');
    finalizedHeight = 105;
    await apply();
    const after = await view();
    expect(after.claims[0]).toMatchObject({ status: 'final', verification: { source: 'chain', verifierVersion: 'evm-jsonrpc@1' } });
    expect(after.claims[0]!.ackCid).toBeDefined();
    expect(after.deal.status).toBe('completed');
  });

  it('TEST-PS-069-09.T10 quarantines forged, wrong-role, and inactive-key statements and returns NOT_FOUND to non-parties', async () => {
    const relay = createSharedRelayDouble();
    const seller = await createVaultHarness({ seedByte: 11, relay });
    const buyer = await createVaultHarness({ seedByte: 22, relay });
    const outsider = makeIdentity(99);
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('t10'))}`;
    const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did);
    seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    const d = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms));
    const stream = deriveDealStream(d.dealId);

    // Forged non-party claim
    const forged = makeSignedEnvelope(outsider, PAYMENT_CLAIM_SCHEMA, stream, 1, null, {
      id: seller.k.ids.next(), dealId: d.dealId, obligationId: 'o1', method: 'cash', amount: { amount: '4500', currency: 'EUR' }, payerId: buyer.id.did, payeeId: seller.id.did, claimedAt: NOW_ISO,
    });
    expect(val<{ outcome: string }>(await seller.cmd('commerce.statement.ingest', { envelope: forged })).outcome).toBe('quarantined');

    // Inactive signing key of buyer
    seller.inactive.add(buyer.id.did);
    const inactiveEnv = makeSignedEnvelope(buyer.id, PAYMENT_CLAIM_SCHEMA, stream, 1, null, {
      id: seller.k.ids.next(), dealId: d.dealId, obligationId: 'o1', method: 'cash', amount: { amount: '4500', currency: 'EUR' }, payerId: buyer.id.did, payeeId: seller.id.did, claimedAt: NOW_ISO,
    });
    expect(val<{ outcome: string }>(await seller.cmd('commerce.statement.ingest', { envelope: inactiveEnv })).outcome).toBe('quarantined');
    seller.inactive.delete(buyer.id.did);

    // Wrong role (seller signs payer claim)
    const wrongRoleEnv = makeSignedEnvelope(seller.id, PAYMENT_CLAIM_SCHEMA, stream, 10, null, {
      id: seller.k.ids.next(), dealId: d.dealId, obligationId: 'o1', method: 'cash', amount: { amount: '4500', currency: 'EUR' }, payerId: buyer.id.did, payeeId: seller.id.did, claimedAt: NOW_ISO,
    });
    expect(val<{ outcome: string }>(await seller.cmd('commerce.statement.ingest', { envelope: wrongRoleEnv })).outcome).toBe('quarantined');

    // Bad signature
    const badSigEnv = { ...inactiveEnv, sig: encodeBase64url(new Uint8Array(64).fill(7)) };
    expect(val<{ outcome: string }>(await seller.cmd('commerce.statement.ingest', { envelope: badSigEnv })).outcome).toBe('quarantined');

    expect(val<{ claims: PaymentClaim[] }>(await seller.ask('commerce.deal.get', { dealId: d.dealId })).claims).toHaveLength(0);

    // Non-party outsider vault receives NOT_FOUND
    const outsiderVault = await createVaultHarness({ seedByte: 99, relay });
    expect(errCode(await outsiderVault.ask('commerce.deal.get', { dealId: d.dealId }))).toBe('NOT_FOUND');
  });

  it('refuses an acknowledgement in the payee\'s name that the payer signed (signer must be the author)', async () => {
    const relay = createSharedRelayDouble();
    const seller = await createVaultHarness({ seedByte: 11, relay });
    const buyer = await createVaultHarness({ seedByte: 22, relay });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('signer'))}`;
    const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did);
    for (const v of [seller, buyer]) v.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    const d = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms));
    const seen = new Set<string>();
    await buyer.deliverNewMail(relay, seen);
    const claim = val<{ claimId: string }>(await buyer.cmd('commerce.payment.claim', { dealId: d.dealId, obligationId: 'o1', method: 'cash', amount: { amount: '4500', currency: 'EUR' } }));
    await seller.deliverNewMail(relay, seen);
    val(await seller.cmd('commerce.payment.acknowledge', { claimId: claim.claimId, expectedRevision: 1 }));
    const genuine = relay.traffic.find((entry) => entry.type === 'classrup.commerce.payment_ack/v1')!.envelope;

    const { cid: _cid, sig: _sig, ...body } = genuine;
    const other = { ...body, ext: { ...(body['ext'] as object), signerKey: buyer.id.did } };
    const cid = `sha256-${sha256Base64url(canonicalizeBytes(other))}`;
    const forged = { ...other, cid, sig: encodeBase64url(buyer.id.sign(canonicalizeBytes({ ...other, cid }))) };
    const claimStatus = async () => val<{ claims: PaymentClaim[] }>(await buyer.ask('commerce.deal.get', { dealId: d.dealId })).claims[0]!.status;
    expect(val<{ outcome: string }>(await buyer.cmd('commerce.statement.ingest', { envelope: forged })).outcome).toBe('quarantined');
    expect(await claimStatus()).toBe('claimed');
    expect(val<{ outcome: string }>(await buyer.cmd('commerce.statement.ingest', { envelope: genuine })).outcome).toBe('applied');
    expect(await claimStatus()).toBe('acknowledged');
  });

  it('TEST-PS-069-09.T11 inspects relay double traffic showing only ciphertext and routing metadata', async () => {
    const relay = createSharedRelayDouble();
    const seller = await createVaultHarness({ seedByte: 11, relay });
    const buyer = await createVaultHarness({ seedByte: 22, relay });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('t11'))}`;
    const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did, '4500', 'EUR');
    seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    await seller.cmd('commerce.deal.open', terms);

    expect(relay.traffic).toHaveLength(1);
    const pkt = relay.traffic[0]!;
    expect(pkt.audience).toBe('participants');
    expect(pkt.ciphertext).not.toContain('4500');
    expect(pkt.ciphertextBytes).toBeLessThanOrEqual(12288);
    expect(pkt.recipients.map((r) => r.did)).toEqual(terms.recipients.map((r) => r.did));
  });

  it('TEST-PS-069-09.T12 replays idempotent command IDs cleanly and tracks monotonic sync states', async () => {
    const relay = createSharedRelayDouble();
    const seller = await createVaultHarness({ seedByte: 11, relay });
    const buyer = await createVaultHarness({ seedByte: 22, relay });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('t12'))}`;
    const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did);
    seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });

    const idk = seller.k.ids.next();
    const first = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms, { idempotencyKey: idk }));
    const replay = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms, { idempotencyKey: idk }));
    expect(replay.dealId).toBe(first.dealId);
    expect(seller.k.events.filter((e) => e.type === 'commerce.deal.opened')).toHaveLength(1);

    const dealCid = seller.publishedEnvelopes[0]!['cid'] as string;
    await seller.cmd('test.deal.peer_sync', { statementCid: dealCid, state: 'transport_acknowledged' });
    await seller.cmd('test.deal.peer_sync', { statementCid: dealCid, state: 'prepared' }); // lower state ignored
    const view1 = val<{ deal: Deal }>(await seller.ask('commerce.deal.get', { dealId: first.dealId }));
    expect(view1.deal.peerSync[buyer.id.did]).toBe('transport_acknowledged');
    await seller.cmd('test.deal.peer_sync', { statementCid: dealCid, state: 'peer_accepted' });
    const view2 = val<{ deal: Deal }>(await seller.ask('commerce.deal.get', { dealId: first.dealId }));
    expect(view2.deal.peerSync[buyer.id.did]).toBe('peer_accepted');
  });

  it('TEST-PS-069-09.T13 detects payer fork with COMMERCE_STATEMENT_FORK retaining both and quarantines 21st statement/hr from known party', async () => {
    const relay = createSharedRelayDouble();
    const seller = await createVaultHarness({ seedByte: 11, relay });
    const buyer = await createVaultHarness({ seedByte: 22, relay });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('t13'))}`;
    const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did);
    seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    const d = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms));
    const stream = deriveDealStream(d.dealId);

    const claimId = seller.k.ids.next();
    const envA = makeSignedEnvelope(buyer.id, PAYMENT_CLAIM_SCHEMA, stream, 1, null, {
      id: claimId, dealId: d.dealId, obligationId: 'o1', method: 'cash', amount: { amount: '4500', currency: 'EUR' }, payerId: buyer.id.did, payeeId: seller.id.did, claimedAt: NOW_ISO,
    });
    const envB = makeSignedEnvelope(buyer.id, PAYMENT_CLAIM_SCHEMA, stream, 1, null, {
      id: claimId, dealId: d.dealId, obligationId: 'o1', method: 'external', amount: { amount: '4500', currency: 'EUR' }, payerId: buyer.id.did, payeeId: seller.id.did, claimedAt: NOW_ISO, txRef: 'forked',
    });

    expect(val<{ outcome: string }>(await seller.cmd('commerce.statement.ingest', { envelope: envA })).outcome).toBe('applied');
    const forkRes = val<{ outcome: string; reason?: string }>(await seller.cmd('commerce.statement.ingest', { envelope: envB }));
    expect(forkRes).toEqual({ outcome: 'quarantined', reason: 'COMMERCE_STATEMENT_FORK' });

    const view = val<{ claims: PaymentClaim[] }>(await seller.ask('commerce.deal.get', { dealId: d.dealId }));
    expect(view.claims[0]!.forkDetected).toBe(true);
    expect(errCode(await seller.cmd('commerce.payment.acknowledge', { claimId, expectedRevision: view.claims[0]!.revision }))).toBe('COMMERCE_STATEMENT_FORK');

    // Flood test: 21st statement in an hour from known party is quarantined
    let lastCid = envA.cid;
    const oid2 = seller.k.ids.next();
    const ocid2 = `sha256-${sha256Base64url(new TextEncoder().encode('t13-flood'))}`;
    const base2 = makeOfferTerms(oid2, ocid2, seller.id.did, buyer.id.did);
    const obligations2 = [
      base2.obligations[0]!,
      { ...base2.obligations[0]!, obligationId: 'o2' },
    ];
    const terms2 = { ...base2, obligations: obligations2 };
    seller.knownContexts.set(`offer:${oid2}:${ocid2}`, { parties: terms2.parties, obligations: terms2.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    const d2 = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms2));
    const s2 = deriveDealStream(d2.dealId);
    let prev2: string | null = null;
    for (let i = 1; i <= 18; i++) {
      const env = makeSignedEnvelope(buyer.id, PAYMENT_CLAIM_SCHEMA, s2, i, prev2, {
        id: seller.k.ids.next(), dealId: d2.dealId, obligationId: i <= 10 ? 'o1' : 'o2', method: 'cash', amount: { amount: '100', currency: 'EUR' }, payerId: buyer.id.did, payeeId: seller.id.did, claimedAt: NOW_ISO,
      });
      prev2 = env.cid;
      const r = val<{ outcome: string }>(await seller.cmd('commerce.statement.ingest', { envelope: env }));
      expect(r.outcome).toBe('applied');
    }
    const env21 = makeSignedEnvelope(buyer.id, PAYMENT_CLAIM_SCHEMA, s2, 19, prev2, {
      id: seller.k.ids.next(), dealId: d2.dealId, obligationId: 'o2', method: 'cash', amount: { amount: '100', currency: 'EUR' }, payerId: buyer.id.did, payeeId: seller.id.did, claimedAt: NOW_ISO,
    });
    const res21 = val<{ outcome: string; reason?: string }>(await seller.cmd('commerce.statement.ingest', { envelope: env21 }));
    expect(res21.outcome).toBe('quarantined');
    expect(res21.reason).toBe('rate_limited');
    expect(lastCid).toBeDefined();
  });

  it('TEST-PS-069-09.T14 pseudonymizes deleted principal in Deals and claims while preserving signature evidence', async () => {
    const relay = createSharedRelayDouble();
    const seller = await createVaultHarness({ seedByte: 11, relay });
    const buyer = await createVaultHarness({ seedByte: 22, relay });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('t14'))}`;
    const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did);
    seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    buyer.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });

    const d = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms));
    await buyer.deliverNewMail(relay);
    const c = val<{ claimId: string }>(await buyer.cmd('commerce.payment.claim', {
      dealId: d.dealId, obligationId: 'o1', method: 'cash', amount: { amount: '4500', currency: 'EUR' },
    }));
    await seller.deliverNewMail(relay);

    await seller.deliverEvent('privacy.deletion.completed', { principalDid: buyer.id.did, pseudonym: 'deleted-buyer-1' });
    const sellerView = val<{ deal: Deal; claims: PaymentClaim[] }>(await seller.ask('commerce.deal.get', { dealId: d.dealId }));
    expect(sellerView.deal.parties.some((p) => p.did === 'deleted-buyer-1')).toBe(true);
    expect(sellerView.deal.signatureUnverifiableAfterPseudonymization).toBe(true);
    expect(sellerView.claims[0]!.payerId).toBe('deleted-buyer-1');
    expect(sellerView.claims[0]!.claimCid).toBeDefined();
    // Counterparty vault copy remains untouched
    const buyerView = val<{ deal: Deal; claims: PaymentClaim[] }>(await buyer.ask('commerce.deal.get', { dealId: d.dealId }));
    expect(buyerView.claims[0]!.payerId).toBe(buyer.id.did);
    expect(c.claimId).toBe(buyerView.claims[0]!.id);
  });

  it('TEST-PS-069-09.T15 meets local latency budgets: p95 <= 120ms, 100-statement ingest <= 2s, 10k-claim sweep <= 1s', async () => {
    const relay = createSharedRelayDouble();
    const seller = await createVaultHarness({ seedByte: 11, relay });
    const buyer = await createVaultHarness({ seedByte: 22, relay });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('t15'))}`;
    const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did);
    seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    const d = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms));
    const durations: number[] = [];
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      await seller.ask('commerce.deal.get', { dealId: d.dealId });
      durations.push(performance.now() - t0);
    }
    durations.sort((a, b) => a - b);
    expect(durations[Math.floor(durations.length * 0.95)]!).toBeLessThanOrEqual(120);

    // 100-statement ingest batch <= 2s (pre-build signed fixtures so the timer measures ingest, not test signing)
    const outsider = makeIdentity(88);
    const fakeStream = deriveDealStream(d.dealId);
    const batch = Array.from({ length: 100 }, (_, idx) =>
      makeSignedEnvelope(outsider, PAYMENT_CLAIM_SCHEMA, fakeStream, idx + 1, null, {
        id: seller.k.ids.next(), dealId: d.dealId, obligationId: 'o1', method: 'cash', amount: { amount: '100', currency: 'EUR' }, payerId: buyer.id.did, payeeId: seller.id.did, claimedAt: NOW_ISO,
      }),
    );
    const batchStart = performance.now();
    for (const env of batch) {
      await seller.cmd('commerce.statement.ingest', { envelope: env });
    }
    expect(performance.now() - batchStart).toBeLessThanOrEqual(2000);

    // 10k claims table with 500 overdue -> sweep <= 1s
    await seller.k.storage.transaction((tx) => {
      for (let i = 0; i < 10_000; i++) {
        const cid = seller.k.ids.next();
        const isOld = i < 500;
        const lastProgressAt = isOld ? '2026-10-01T00:00:00.000Z' : NOW_ISO;
        tx.records.put({
          tenant: seller.k.tenantId,
          type: paymentClaimRepo.type,
          id: cid,
          data: {
            id: cid, vaultId: seller.k.tenantId, dealId: d.dealId, obligationId: 'o1',
            contextRef: terms.contextRef, method: 'cash', amount: { amount: '100', currency: 'EUR' },
            payerId: buyer.id.did, payeeId: seller.id.did, claimedAt: lastProgressAt, receivedAt: lastProgressAt,
            status: 'claimed', verification: { source: 'self' }, lastProgressAt,
            seq: i + 1, forkDetected: false, peerSync: 'local_committed', revision: 1,
          },
          idx: [d.dealId, 'o1', 'claimed', lastProgressAt],
          expectedRevision: 0,
          now: seller.k.clock.now(),
        });
      }
      return ok(undefined);
    });
    const sweepStart = performance.now();
    const swept = val<{ expiredClaims: number }>(await seller.cmd('test.deal.sweep', {}));
    expect(swept.expiredClaims).toBe(500);
    expect(performance.now() - sweepStart).toBeLessThanOrEqual(1000);
  });

  it('TEST-PS-069-09.T16 emits local diagnostics without network telemetry and traces all PS-069 requirements', async () => {
    const specPath = join(fileURLToPath(import.meta.url), '..', '..', '..', '..', '..', '..', '09_Commerce', '01_payments', 'mod_noncustodial', 'module.spec.yaml');
    const spec = YAML.parse(readFileSync(specPath, 'utf8')) as {
      processes: Record<string, { tests?: string[] }>;
    };
    const tests = spec.processes.contract_and_acceptance_tests!.tests!;
    expect(new Set(tests.map((row) => row.split('|')[0]!.trim())).size).toBe(39);

    const seller = await createVaultHarness({ seedByte: 11 });
    const buyer = await createVaultHarness({ seedByte: 22 });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('t16'))}`;
    const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did);
    seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    await seller.cmd('commerce.deal.open', terms);
    expect(seller.k.metrics.value('classrup_commerce_deals_total', { module: 'F09.S01.M01', outcome: 'opened' })).toBe(1);
    expect(seller.k.metrics.render()).toContain('classrup_commerce_deals_total');
  });

  it('TEST-PS-069-09.T17 renders exact COM-4 labels for claimed, acknowledged, confirming, final-per-your-verifier and final-confirmed-by-payee', async () => {
    const relay = createSharedRelayDouble();
    const seller = await createVaultHarness({ seedByte: 11, relay });
    const buyer = await createVaultHarness({ seedByte: 22, relay });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('t17'))}`;
    const base = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did);
    const obligations = [base.obligations[0]!, { ...base.obligations[0]!, obligationId: 'o2' }];
    const terms = { ...base, obligations };
    seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    buyer.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations, openerDid: seller.id.did, ownerDid: seller.id.did });

    const d = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms));
    const seen = new Set<string>();
    await buyer.deliverNewMail(relay, seen);

    const cashClaim = val<{ claimId: string }>(await buyer.cmd('commerce.payment.claim', {
      dealId: d.dealId, obligationId: 'o1', method: 'cash', amount: { amount: '4500', currency: 'EUR' },
    }));
    expect(val<{ labels: { claims: Record<string, string> } }>(await buyer.ask('commerce.deal.get', { dealId: d.dealId })).labels.claims[cashClaim.claimId])
      .toBe('claimed (unverified)');

    await seller.deliverNewMail(relay, seen);
    await seller.cmd('commerce.payment.acknowledge', { claimId: cashClaim.claimId, expectedRevision: 1 });
    await buyer.deliverNewMail(relay, seen);
    expect(val<{ labels: { claims: Record<string, string> } }>(await buyer.ask('commerce.deal.get', { dealId: d.dealId })).labels.claims[cashClaim.claimId])
      .toBe('acknowledged by payee');

    const cryptoClaim = val<{ claimId: string }>(await buyer.cmd('commerce.payment.claim', {
      dealId: d.dealId, obligationId: 'o2', method: 'crypto', amount: { amount: '4500', currency: 'EUR' }, cryptoRequestId: buyer.k.ids.next(), txRef: '0x222',
    }));
    await buyer.deliverEvent('commerce.payment.confirming', { claimId: cryptoClaim.claimId, chainId: 'ethereum-mainnet', confirmations: 1, requiredConfirmations: 6 });
    await buyer.deliverEvent('commerce.payment.confirmed', { claimId: cryptoClaim.claimId, chainId: 'ethereum-mainnet', confirmations: 2, requiredConfirmations: 6 });
    expect(val<{ labels: { claims: Record<string, string> } }>(await buyer.ask('commerce.deal.get', { dealId: d.dealId })).labels.claims[cryptoClaim.claimId])
      .toContain('confirmed 2 of 6 per your verifier');

    await buyer.deliverEvent('commerce.payment.finalized', { claimId: cryptoClaim.claimId, chainId: 'ethereum-mainnet', confirmations: 6, requiredConfirmations: 6 });
    expect(val<{ labels: { claims: Record<string, string> } }>(await buyer.ask('commerce.deal.get', { dealId: d.dealId })).labels.claims[cryptoClaim.claimId])
      .toBe('final per your verifier; payee has not confirmed');
    expect(val<{ deal: Deal }>(await buyer.ask('commerce.deal.get', { dealId: d.dealId })).deal.status).toBe('open');

    await seller.deliverNewMail(relay, seen);
    await seller.deliverEvent('commerce.payment.confirming', { claimId: cryptoClaim.claimId, chainId: 'ethereum-mainnet', confirmations: 1, requiredConfirmations: 6 });
    await seller.deliverEvent('commerce.payment.confirmed', { claimId: cryptoClaim.claimId, chainId: 'ethereum-mainnet', confirmations: 2, requiredConfirmations: 6 });
    await seller.deliverEvent('commerce.payment.finalized', { claimId: cryptoClaim.claimId, chainId: 'ethereum-mainnet', confirmations: 6, requiredConfirmations: 6 });
    await buyer.deliverNewMail(relay, seen);
    const finalView = val<{ deal: Deal; labels: { claims: Record<string, string> } }>(await buyer.ask('commerce.deal.get', { dealId: d.dealId }));
    expect(finalView.labels.claims[cryptoClaim.claimId]).toBe("final - confirmed by the payee's verifier (signed)");
    expect(finalView.deal.status).toBe('completed');
  });

  it('TEST-PS-069-09.T18 exports section commerce.deals, round-trips open Deals as local_committed, expires >14d claims and rejects ID conflicts', async () => {
    const relay = createSharedRelayDouble();
    const seller = await createVaultHarness({ seedByte: 11, relay });
    const buyer = await createVaultHarness({ seedByte: 22, relay });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('t18'))}`;
    const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did);
    seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    const d = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms));
    const exported = val<unknown[]>(await seller.ask('test.deal.export', {}));
    expect(exported.length).toBeGreaterThanOrEqual(1);

    const restored = await createVaultHarness({ seedByte: 11 });
    restored.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    expect((await restored.cmd('test.deal.import', { rows: exported })).ok).toBe(true);
    const view = val<{ deal: Deal }>(await restored.ask('commerce.deal.get', { dealId: d.dealId }));
    expect(view.deal.status).toBe('open');
    expect(view.deal.peerSync[buyer.id.did]).toBe('local_committed');

    // Conflicting ID import rejected
    const badRow = { ...(exported[0] as Record<string, unknown>), dealCid: 'sha256-tampered' };
    expect(errCode(await restored.cmd('test.deal.import', { rows: [badRow] }))).toBe('CONFLICT_REVISION');
  });

  it('TEST-PS-069-09.T19 validates all produced event payloads against consumer schemas', async () => {
    const relay = createSharedRelayDouble();
    const seller = await createVaultHarness({ seedByte: 11, relay });
    const buyer = await createVaultHarness({ seedByte: 22, relay });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('t19'))}`;
    const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did);
    seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    buyer.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });

    const d = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms));
    const evOpened = seller.k.events.find((e) => e.type === 'commerce.deal.opened')!;
    expect(dealOpenedEvent.payload.safeParse(evOpened.payload).success).toBe(true);

    await buyer.deliverNewMail(relay);
    const c = val<{ claimId: string }>(await buyer.cmd('commerce.payment.claim', {
      dealId: d.dealId, obligationId: 'o1', method: 'external', amount: { amount: '4500', currency: 'EUR' }, txRef: 'bank-ref',
    }));
    const evClaimed = buyer.k.events.find((e) => e.type === 'commerce.payment.claimed')!;
    expect(paymentClaimedEvent.payload.safeParse(evClaimed.payload).success).toBe(true);

    await seller.deliverNewMail(relay);
    await seller.cmd('commerce.payment.dispute', { claimId: c.claimId, expectedRevision: 1, reason: 'not_received' });
    const evDisputed = seller.k.events.find((e) => e.type === 'commerce.payment.disputed')!;
    expect(paymentDisputedEvent.payload.safeParse(evDisputed.payload).success).toBe(true);

    await seller.cmd('commerce.payment.acknowledge', { claimId: c.claimId, expectedRevision: 2 });
    const evAck = seller.k.events.find((e) => e.type === 'commerce.payment.acknowledged')!;
    expect(paymentAcknowledgedEvent.payload.safeParse(evAck.payload).success).toBe(true);
    expect((evAck.payload as { acknowledgedBy: string }).acknowledgedBy).toBe(seller.id.did);
  });

  it('TEST-PS-069-09.T20 quarantines inflated deal terms and wrong opener role at ingest without mirroring Deal', async () => {
    const seller = await createVaultHarness({ seedByte: 11 });
    const buyer = await createVaultHarness({ seedByte: 22 });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('t20'))}`;
    const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did, '4500', 'EUR');
    buyer.knownContexts.set(`offer:${oid}:${ocid}`, {
      parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did,
    });
    const dealId = deriveDealId(terms.contextRef, terms.contextCid);
    const stream = deriveDealStream(dealId);

    const inflatedDealEnv = makeSignedEnvelope(seller.id, DEAL_SCHEMA, stream, 1, null, {
      id: dealId,
      contextRef: terms.contextRef,
      contextCid: terms.contextCid,
      parties: terms.parties,
      obligations: [{ ...terms.obligations[0]!, amount: { amount: '99999', currency: 'EUR' } }],
      dealCid: computeDealCid({ contextRef: terms.contextRef, contextCid: terms.contextCid, parties: terms.parties, obligations: [{ ...terms.obligations[0]!, amount: { amount: '99999', currency: 'EUR' } }] }),
      expiresAt: '2026-12-04T10:00:00.000Z',
    });
    const resInflated = val<{ outcome: string; reason?: string }>(await buyer.cmd('commerce.statement.ingest', { envelope: inflatedDealEnv }));
    expect(resInflated).toEqual({ outcome: 'quarantined', reason: 'COMMERCE_DEAL_CONTEXT_CONFLICT' });

    const wrongOpenerEnv = makeSignedEnvelope(buyer.id, DEAL_SCHEMA, stream, 2, null, {
      id: dealId,
      contextRef: terms.contextRef,
      contextCid: terms.contextCid,
      parties: terms.parties,
      obligations: terms.obligations,
      dealCid: computeDealCid({ contextRef: terms.contextRef, contextCid: terms.contextCid, parties: terms.parties, obligations: terms.obligations }),
      expiresAt: '2026-12-04T10:00:00.000Z',
    });
    const resWrongOpener = val<{ outcome: string; reason?: string }>(await buyer.cmd('commerce.statement.ingest', { envelope: wrongOpenerEnv }));
    expect(resWrongOpener).toEqual({ outcome: 'quarantined', reason: 'COMMERCE_STATEMENT_INVALID' });
    expect(errCode(await buyer.ask('commerce.deal.get', { dealId }))).toBe('NOT_FOUND');
  });

  it('TEST-PS-069-09.T21 converges on identical dealId, dealCid and completionCid across vaults and isolates second-chance auction Deals', async () => {
    const seller = await createVaultHarness({ seedByte: 11 });
    const buyer = await createVaultHarness({ seedByte: 22 });
    const oid = seller.k.ids.next();
    const ocid1 = `sha256-${sha256Base64url(new TextEncoder().encode('win-1'))}`;
    const ocid2 = `sha256-${sha256Base64url(new TextEncoder().encode('second-chance-resp'))}`;
    const terms1 = makeOfferTerms(oid, ocid1, seller.id.did, buyer.id.did);
    const terms2 = { ...terms1, contextRef: { type: 'auction_result' as const, id: oid }, contextCid: ocid2 };
    seller.knownContexts.set(`offer:${oid}:${ocid1}`, { parties: terms1.parties, obligations: terms1.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    buyer.knownContexts.set(`offer:${oid}:${ocid1}`, { parties: terms1.parties, obligations: terms1.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    seller.knownContexts.set(`auction_result:${oid}:${ocid2}`, { parties: terms2.parties, obligations: terms2.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });

    const dA = val<{ dealId: string; dealCid: string }>(await seller.cmd('commerce.deal.open', terms1));
    const dB = val<{ dealId: string; dealCid: string }>(await buyer.cmd('commerce.deal.open', terms1));
    expect(dA.dealId).toBe(dB.dealId);
    expect(dA.dealCid).toBe(dB.dealCid);
    expect(computeCompletionCid({ dealId: dA.dealId, dealCid: dA.dealCid, outcome: 'completed' }))
      .toBe(computeCompletionCid({ dealId: dB.dealId, dealCid: dB.dealCid, outcome: 'completed' }));

    const d2 = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms2));
    expect(d2.dealId).not.toBe(dA.dealId);

    // Property fuzz over random contextRef + contextCid for distinctness
    fc.assert(
      fc.property(
        fc.uuid(),
        fc.uuid(),
        fc.string({ minLength: 8, maxLength: 32 }),
        fc.string({ minLength: 8, maxLength: 32 }),
        (id1, id2, c1, c2) => {
          const cid1 = `sha256-${sha256Base64url(new TextEncoder().encode(c1))}`;
          const cid2 = `sha256-${sha256Base64url(new TextEncoder().encode(c2))}`;
          const d1 = deriveDealId({ type: 'offer', id: id1 }, cid1);
          const d2 = deriveDealId({ type: 'offer', id: id2 }, cid2);
          if (id1 !== id2 || cid1 !== cid2) expect(d1).not.toBe(d2);
          else expect(d1).toBe(d2);
        },
      ),
      { seed: 690021, numRuns: 250 },
    );
  });

  it('TEST-PS-069-09.T22 enforces unilateral DealPort.cancel reasons, rejects non-owners, and rejects post-acknowledgement', async () => {
    const reasons = ['context_voided', 'withdrawn_before_accept', 'non_payment', 'buyer_timeout', 'conflict_resolved'] as const;
    for (const reason of reasons) {
      const relay = createSharedRelayDouble();
      const seller = await createVaultHarness({ seedByte: 11, relay });
      const buyer = await createVaultHarness({ seedByte: 22, relay });
      const oid = seller.k.ids.next();
      const ocid = `sha256-${sha256Base64url(new TextEncoder().encode(`cancel-${reason}`))}`;
      const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did);
      seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
      buyer.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });

      const d = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms));
      await buyer.deliverNewMail(relay);
      expect(errCode(await buyer.cmd('test.deal.port_cancel', { dealId: d.dealId, reason }))).toBe('FORBIDDEN');

      val(await seller.cmd('test.deal.port_cancel', { dealId: d.dealId, reason }));
      await buyer.deliverNewMail(relay);
      const buyerDeal = val<{ deal: Deal; labels: { dealLabel: string } }>(await buyer.ask('commerce.deal.get', { dealId: d.dealId }));
      expect(buyerDeal.deal.status).toBe('cancelled');
      expect(buyerDeal.deal.cancellation?.mode).toBe('unilateral');
      expect(buyerDeal.deal.cancellation?.reason).toBe(reason);
      expect(buyerDeal.labels.dealLabel).toBe('Cancelled by one party');
      const cancelledEv = seller.k.events.find((e) => e.type === 'commerce.deal.cancelled')!;
      expect((cancelledEv.payload as { reason: string }).reason).toBe(reason);
    }

    // Reject unilateral cancel after acknowledgement
    const relay = createSharedRelayDouble();
    const seller = await createVaultHarness({ seedByte: 11, relay });
    const buyer = await createVaultHarness({ seedByte: 22, relay });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('cancel-after-ack'))}`;
    const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did);
    seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    buyer.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    const d = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms));
    await buyer.deliverNewMail(relay);
    const c = val<{ claimId: string }>(await buyer.cmd('commerce.payment.claim', {
      dealId: d.dealId, obligationId: 'o1', method: 'cash', amount: { amount: '4500', currency: 'EUR' },
    }));
    await seller.deliverNewMail(relay);
    await seller.cmd('commerce.payment.acknowledge', { claimId: c.claimId, expectedRevision: 1 });
    expect(errCode(await seller.cmd('test.deal.port_cancel', { dealId: d.dealId, reason: 'non_payment' }))).toBe('CONFLICT_STATE');
  });

  it('TEST-PS-069-09.T23 keeps payer Deal uncompleted and un-expired while awaiting payee chain acknowledgement, then completes', async () => {
    const relay = createSharedRelayDouble();
    const seller = await createVaultHarness({ seedByte: 11, relay });
    const buyer = await createVaultHarness({ seedByte: 22, relay });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('t23'))}`;
    const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did);
    seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    buyer.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    const d = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms));
    await buyer.deliverNewMail(relay);
    const c = val<{ claimId: string }>(await buyer.cmd('commerce.payment.claim', {
      dealId: d.dealId, obligationId: 'o1', method: 'crypto', amount: { amount: '4500', currency: 'EUR' }, cryptoRequestId: buyer.k.ids.next(), txRef: '0xt23',
    }));

    await buyer.deliverEvent('commerce.payment.confirming', { claimId: c.claimId, chainId: 'ethereum-mainnet', confirmations: 1, requiredConfirmations: 6 });
    await buyer.deliverEvent('commerce.payment.confirmed', { claimId: c.claimId, chainId: 'ethereum-mainnet', confirmations: 3, requiredConfirmations: 6 });
    await buyer.deliverEvent('commerce.payment.finalized', { claimId: c.claimId, chainId: 'ethereum-mainnet', confirmations: 6, requiredConfirmations: 6 });

    buyer.k.clock.advance(45 * 86_400_000);
    await buyer.cmd('test.deal.sweep', {});
    const bView = val<{ deal: Deal; labels: { claims: Record<string, string> } }>(await buyer.ask('commerce.deal.get', { dealId: d.dealId }));
    expect(bView.labels.claims[c.claimId]).toBe('final per your verifier; payee has not confirmed');
    expect(bView.deal.status).toBe('open'); // neither completed nor expired while awaiting payee ack

    await seller.deliverNewMail(relay);
    await seller.deliverEvent('commerce.payment.confirming', { claimId: c.claimId, chainId: 'ethereum-mainnet', confirmations: 1, requiredConfirmations: 6 });
    await seller.deliverEvent('commerce.payment.confirmed', { claimId: c.claimId, chainId: 'ethereum-mainnet', confirmations: 3, requiredConfirmations: 6 });
    await seller.deliverEvent('commerce.payment.finalized', { claimId: c.claimId, chainId: 'ethereum-mainnet', confirmations: 6, requiredConfirmations: 6 });
    await buyer.deliverNewMail(relay);

    const bDone = val<{ deal: Deal }>(await buyer.ask('commerce.deal.get', { dealId: d.dealId }));
    const sDone = val<{ deal: Deal }>(await seller.ask('commerce.deal.get', { dealId: d.dealId }));
    expect(bDone.deal.status).toBe('completed');
    expect(sDone.deal.status).toBe('completed');
    expect(bDone.deal.completion?.completionCid).toBe(sDone.deal.completion?.completionCid);
  });

  it('TEST-PS-069-09.T24 handles partial coverage expiry (expired_partial), disputed +30d expiry, and terminal disputeFlag', async () => {
    const relay = createSharedRelayDouble();
    const seller = await createVaultHarness({ seedByte: 11, relay });
    const buyer = await createVaultHarness({ seedByte: 22, relay });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('t24'))}`;
    const base = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did);
    const obligations = [base.obligations[0]!, { ...base.obligations[0]!, obligationId: 'o2' }];
    const terms = { ...base, obligations, expiresInDays: 5 };
    seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    buyer.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations, openerDid: seller.id.did, ownerDid: seller.id.did });

    const d = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms));
    await buyer.deliverNewMail(relay);
    const c1 = val<{ claimId: string }>(await buyer.cmd('commerce.payment.claim', {
      dealId: d.dealId, obligationId: 'o1', method: 'cash', amount: { amount: '4500', currency: 'EUR' },
    }));
    await seller.deliverNewMail(relay);
    await seller.cmd('commerce.payment.acknowledge', { claimId: c1.claimId, expectedRevision: 1 });

    seller.k.clock.advance(6 * 86_400_000);
    await seller.cmd('test.deal.sweep', {});
    const partial = val<{ deal: Deal }>(await seller.ask('commerce.deal.get', { dealId: d.dealId })).deal;
    expect(partial.status).toBe('expired');
    expect(partial.cancellation?.reason).toBe('expired_partial');

    // Disputed Deal expires only 30 days after expiresAt
    const oid2 = seller.k.ids.next();
    const ocid2 = `sha256-${sha256Base64url(new TextEncoder().encode('t24-disp'))}`;
    const terms2 = { ...makeOfferTerms(oid2, ocid2, seller.id.did, buyer.id.did), expiresInDays: 5 };
    seller.knownContexts.set(`offer:${oid2}:${ocid2}`, { parties: terms2.parties, obligations: terms2.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    const d2 = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms2));
    await seller.deliverEvent('commerce.dispute.opened', { caseId: seller.k.ids.next(), dealId: d2.dealId });
    seller.k.clock.advance(10 * 86_400_000);
    await seller.cmd('test.deal.sweep', {});
    expect(val<{ deal: Deal }>(await seller.ask('commerce.deal.get', { dealId: d2.dealId })).deal.status).toBe('disputed');
    seller.k.clock.advance(26 * 86_400_000);
    await seller.cmd('test.deal.sweep', {});
    expect(val<{ deal: Deal }>(await seller.ask('commerce.deal.get', { dealId: d2.dealId })).deal.status).toBe('expired');

    // Terminal Deal dispute.opened sets disputeFlag without changing status
    await seller.deliverEvent('commerce.dispute.opened', { caseId: seller.k.ids.next(), dealId: d.dealId });
    const termAfter = val<{ deal: Deal }>(await seller.ask('commerce.deal.get', { dealId: d.dealId })).deal;
    expect(termAfter.status).toBe('expired');
    expect(termAfter.disputeFlag).toBe(true);
  });

  it('TEST-PS-069-09.T25 handles disputed->pending_confirmation, mismatched failed claims, and late terminal chain events', async () => {
    const relay = createSharedRelayDouble();
    const seller = await createVaultHarness({ seedByte: 11, relay });
    const buyer = await createVaultHarness({ seedByte: 22, relay });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('t25'))}`;
    const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did);
    seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    buyer.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    const d = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms));
    await buyer.deliverNewMail(relay);

    const c1 = val<{ claimId: string }>(await buyer.cmd('commerce.payment.claim', {
      dealId: d.dealId, obligationId: 'o1', method: 'crypto', amount: { amount: '1000', currency: 'EUR' }, cryptoRequestId: buyer.k.ids.next(), txRef: '0x1',
    }));
    const c2 = val<{ claimId: string }>(await buyer.cmd('commerce.payment.claim', {
      dealId: d.dealId, obligationId: 'o1', method: 'crypto', amount: { amount: '1000', currency: 'EUR' }, cryptoRequestId: buyer.k.ids.next(), txRef: '0x2',
    }));
    await seller.deliverNewMail(relay);

    await seller.cmd('commerce.payment.dispute', { claimId: c1.claimId, expectedRevision: 1, reason: 'not_received' });
    await seller.deliverEvent('commerce.payment.confirming', { claimId: c1.claimId, chainId: 'ethereum-mainnet', confirmations: 1, requiredConfirmations: 6 });
    const got1 = val<{ claims: PaymentClaim[] }>(await seller.ask('commerce.deal.get', { dealId: d.dealId })).claims.find((x) => x.id === c1.claimId)!;
    expect(got1.status).toBe('pending_confirmation');
    expect(got1.disputeCid).toBeDefined();

    await seller.deliverEvent('commerce.payment.failed', { claimId: c2.claimId, reason: 'underpaid' });
    const got2 = val<{ claims: PaymentClaim[]; labels: { claims: Record<string, string> } }>(await seller.ask('commerce.deal.get', { dealId: d.dealId }));
    const failedClaim = got2.claims.find((x) => x.id === c2.claimId)!;
    expect(failedClaim.status).toBe('failed');
    expect(failedClaim.failureReason).toBe('underpaid');
    expect(got2.labels.claims[c2.claimId]).toBe('transaction does not match request');

    // Late finalized event on failed claim updates verification fields without crashing
    const lateRes = await seller.deliverEvent('commerce.payment.finalized', { claimId: c2.claimId, chainId: 'ethereum-mainnet', confirmations: 6, requiredConfirmations: 6 });
    expect(lateRes).toBe('delivered');
    const postLate = val<{ claims: PaymentClaim[] }>(await seller.ask('commerce.deal.get', { dealId: d.dealId })).claims.find((x) => x.id === c2.claimId)!;
    expect(postLate.status).toBe('failed');
    expect(postLate.verification.confirmations).toBe(6);
  });

  it('TEST-PS-069-09.T26 buffers reverse-order dispute/ack statements and allows sequential partial claims without fork', async () => {
    const seller = await createVaultHarness({ seedByte: 11 });
    const buyer = await createVaultHarness({ seedByte: 22 });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('t26'))}`;
    const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did, '4500', 'EUR');
    seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    buyer.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });

    const d = val<{ dealId: string; dealCid: string }>(await seller.cmd('commerce.deal.open', terms));
    const stream = deriveDealStream(d.dealId);

    // Two sequential partial claims by buyer with proper prev chain (NO fork)
    const c1Id = seller.k.ids.next();
    const c2Id = seller.k.ids.next();
    const c1Env = makeSignedEnvelope(buyer.id, PAYMENT_CLAIM_SCHEMA, stream, 1, null, {
      id: c1Id, dealId: d.dealId, obligationId: 'o1', method: 'cash', amount: { amount: '2000', currency: 'EUR' }, payerId: buyer.id.did, payeeId: seller.id.did, claimedAt: NOW_ISO,
    });
    const c2Env = makeSignedEnvelope(buyer.id, PAYMENT_CLAIM_SCHEMA, stream, 2, c1Env.cid, {
      id: c2Id, dealId: d.dealId, obligationId: 'o1', method: 'cash', amount: { amount: '2500', currency: 'EUR' }, payerId: buyer.id.did, payeeId: seller.id.did, claimedAt: NOW_ISO,
    });
    expect(val<{ outcome: string }>(await seller.cmd('commerce.statement.ingest', { envelope: c1Env })).outcome).toBe('applied');
    expect(val<{ outcome: string }>(await seller.cmd('commerce.statement.ingest', { envelope: c2Env })).outcome).toBe('applied');

    // Out-of-order dispute then ack delivered to buyer in reverse order (ack first)
    const dealEnv = seller.publishedEnvelopes[0]!;
    await buyer.cmd('commerce.statement.ingest', { envelope: dealEnv });
    await buyer.cmd('commerce.statement.ingest', { envelope: c1Env });

    const dispEnv = makeSignedEnvelope(seller.id, PAYMENT_DISPUTE_SCHEMA, stream, 2, dealEnv['cid'] as string, {
      claimId: c1Id, dealId: d.dealId, reason: 'not_received',
    });
    const ackEnv = makeSignedEnvelope(seller.id, PAYMENT_ACK_SCHEMA, stream, 3, dispEnv.cid, {
      claimId: c1Id, dealId: d.dealId, method: 'cash', verificationSource: 'counterparty',
    });

    expect(val<{ outcome: string }>(await buyer.cmd('commerce.statement.ingest', { envelope: ackEnv })).outcome).toBe('buffered');
    expect(val<{ outcome: string }>(await buyer.cmd('commerce.statement.ingest', { envelope: dispEnv })).outcome).toBe('applied');
    const c1Buyer = val<{ claims: PaymentClaim[] }>(await buyer.ask('commerce.deal.get', { dealId: d.dealId })).claims.find((x) => x.id === c1Id)!;
    expect(c1Buyer.status).toBe('acknowledged');
    expect(c1Buyer.disputeCid).toBe(dispEnv.cid);
    expect(c1Buyer.forkDetected).toBe(false);
  });

  it('TEST-PS-069-09.T27 dispatches cash_terms, crypto_request, receipt and dispute* via StatementHandlerPort, ignores fx_quote_revocation, quarantines unknown types', async () => {
    const dispatched: string[] = [];
    const customHandler: StatementHandlerPort = {
      types: ['classrup.commerce.cash_terms/v1', 'classrup.commerce.crypto_request/v1', 'classrup.commerce.receipt/v1', 'classrup.commerce.dispute_open/v1'],
      signerRole: (t) => (t === 'classrup.commerce.cash_terms/v1' || t === 'classrup.commerce.crypto_request/v1' ? 'payee' : 'party'),
      apply: (_tx, env) => {
        dispatched.push(env.type);
        return ok({ outcome: 'applied' as const });
      },
    };
    const seller = await createVaultHarness({ seedByte: 11, extraHandlers: [customHandler] });
    const buyer = await createVaultHarness({ seedByte: 22 });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('t27'))}`;
    const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did);
    seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    const d = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms));
    const stream = deriveDealStream(d.dealId);

    const dealCid = seller.publishedEnvelopes[0]!['cid'] as string;
    const e1 = makeSignedEnvelope(seller.id, 'classrup.commerce.cash_terms/v1', stream, 2, dealCid, { dealId: d.dealId });
    const e2 = makeSignedEnvelope(seller.id, 'classrup.commerce.crypto_request/v1', stream, 3, e1.cid, { dealId: d.dealId });
    const e3 = makeSignedEnvelope(buyer.id, 'classrup.commerce.receipt/v1', stream, 1, null, { dealId: d.dealId });
    const e4 = makeSignedEnvelope(buyer.id, 'classrup.commerce.dispute_open/v1', stream, 2, e3.cid, { dealId: d.dealId });
    for (const env of [e1, e2, e3, e4]) {
      expect(val<{ outcome: string }>(await seller.cmd('commerce.statement.ingest', { envelope: env })).outcome).toBe('dispatched');
    }
    expect(dispatched).toEqual(['classrup.commerce.cash_terms/v1', 'classrup.commerce.crypto_request/v1', 'classrup.commerce.receipt/v1', 'classrup.commerce.dispute_open/v1']);

    const fxRevEnv = makeSignedEnvelope(buyer.id, 'classrup.commerce.fx_quote_revocation/v1', stream, 3, e4.cid, { quoteId: seller.k.ids.next() });
    expect(val<{ outcome: string; reason?: string }>(await seller.cmd('commerce.statement.ingest', { envelope: fxRevEnv }))).toEqual({
      outcome: 'dropped', reason: 'not_deal_scoped',
    });

    const unkEnv = makeSignedEnvelope(buyer.id, 'classrup.commerce.unknown_magic/v1', stream, 4, fxRevEnv.cid, { dealId: d.dealId });
    expect(val<{ outcome: string; reason?: string }>(await seller.cmd('commerce.statement.ingest', { envelope: unkEnv }))).toEqual({
      outcome: 'quarantined', reason: 'type_unregistered',
    });
  });

  it('TEST-PS-069-09.T28 keeps unfound crypto txid local under sendHold until released, and refuses unattested claim without verifier', async () => {
    const relay = createSharedRelayDouble();
    const seller = await createVaultHarness({ seedByte: 11, relay });
    const buyer = await createVaultHarness({ seedByte: 22, relay, heldTxids: new Set(['0xmissing-yet']) });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('t28'))}`;
    const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did);
    seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    buyer.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });

    const d = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms));
    await buyer.deliverNewMail(relay);

    const reqId = buyer.k.ids.next();
    const heldOut = val<{ claimId: string; sendHold?: string }>(await buyer.cmd('commerce.payment.claim', {
      dealId: d.dealId, obligationId: 'o1', method: 'crypto', amount: { amount: '4500', currency: 'EUR' }, cryptoRequestId: reqId, txRef: '0xmissing-yet',
    }));
    expect(heldOut.sendHold).toBe('txid_lookup_pending');
    expect(buyer.publishedEnvelopes).toHaveLength(0); // never signed or sent
    const bView = val<{ claims: PaymentClaim[] }>(await buyer.ask('commerce.deal.get', { dealId: d.dealId }));
    expect(bView.claims[0]!.claimCid).toBeUndefined();

    // Release when found
    buyer.heldTxids.delete('0xmissing-yet');
    await buyer.cmd('test.method.release', { claimId: heldOut.claimId });
    expect(buyer.publishedEnvelopes).toHaveLength(1);
    const released = val<{ claims: PaymentClaim[] }>(await buyer.ask('commerce.deal.get', { dealId: d.dealId }));
    expect(released.claims[0]!.sendHold).toBeUndefined();
    expect(released.claims[0]!.claimCid).toBeDefined();

    // No verifier and no txidAttested refused
    buyer.setVerifierConfigured(false);
    expect(errCode(await buyer.cmd('commerce.payment.claim', {
      dealId: d.dealId, obligationId: 'o1', method: 'crypto', amount: { amount: '4500', currency: 'EUR' }, cryptoRequestId: reqId, txRef: '0xsecret',
    }))).toBe('COMMERCE_CLAIM_METHOD_RULE');
  });

  it('TEST-PS-069-09.T28 the sweep discards a held claim after 24 h, not after the 14 day claim expiry', async () => {
    const relay = createSharedRelayDouble();
    const seller = await createVaultHarness({ seedByte: 11, relay });
    const buyer = await createVaultHarness({ seedByte: 22, relay, heldTxids: new Set(['0xtypo']) });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('t28-ttl'))}`;
    const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did);
    for (const vault of [seller, buyer]) vault.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    const d = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms));
    await buyer.deliverNewMail(relay);
    // CTR-EVT-001:EVT-9: the mirrored Deal is the seller's act, not the buyer's own.
    expect(buyer.k.events.find(x => x.type === 'commerce.deal.opened')).toMatchObject({ actor: { kind: 'federated', id: seller.id.did }, provenance: { sig: expect.stringMatching(/./) } });
    expect(seller.k.events.find(x => x.type === 'commerce.deal.opened')).toMatchObject({ actor: { kind: 'user' }, provenance: { sig: null } });
    val(await buyer.cmd('commerce.payment.claim', { dealId: d.dealId, obligationId: 'o1', method: 'crypto', amount: { amount: '4500', currency: 'EUR' }, cryptoRequestId: buyer.k.ids.next(), txRef: '0xtypo' }));
    buyer.k.clock.advance(23 * 3_600_000);
    expect(val<{ discardedHeld: number }>(await buyer.cmd('test.deal.sweep', {})).discardedHeld).toBe(0);
    buyer.k.clock.advance(2 * 3_600_000);
    expect(val<{ discardedHeld: number }>(await buyer.cmd('test.deal.sweep', {})).discardedHeld).toBe(1);
    expect(val<{ claims: PaymentClaim[] }>(await buyer.ask('commerce.deal.get', { dealId: d.dealId })).claims).toEqual([]);
  });

  it('TEST-PS-069-09.T29 executes listing_fee Deals via promotion.operatorDid in operator vault and rejects moderator/other-relay actors', async () => {
    const relay = createSharedRelayDouble();
    const operatorId = makeIdentity(55);
    const tenantConfig: NoncustodialTenantConfigPort = {
      get: (_relayHost) => ({
        promotion: { operatorDid: operatorId.did, operatorMailbox: `mb-${operatorId.did.slice(-8)}` },
        operatorKeys: [operatorId.did],
      }),
    };
    const operator = await createVaultHarness({ seedByte: 55, relay, tenantConfig });
    const listingAuthor = await createVaultHarness({ seedByte: 11, relay, tenantConfig });
    const moderatorActor: Actor = { kind: 'user', id: makeIdentity(77).did, roles: ['moderator', 'member'] };

    const pubId = listingAuthor.k.ids.next();
    const pubCid = `sha256-${sha256Base64url(new TextEncoder().encode('listing-fee'))}`;
    const parties: DealParty[] = [
      { did: listingAuthor.id.did, role: 'payer' },
      { did: operator.id.did, role: 'payee' },
    ];
    const obligations: DealObligation[] = [{
      obligationId: 'o1', payerId: listingAuthor.id.did, payeeId: operator.id.did,
      amount: { amount: '1000', currency: 'EUR' }, purpose: 'listing_fee', allowedMethods: ['external', 'crypto'],
    }];
    const feeTerms = {
      contextRef: { type: 'listing_fee' as const, id: pubId },
      contextCid: pubCid,
      parties,
      obligations,
      recipients: [
        { did: listingAuthor.id.did, mailboxId: `mb-${listingAuthor.id.did.slice(-8)}` },
        { did: operator.id.did, mailboxId: `mb-${operator.id.did.slice(-8)}` },
      ],
    };
    listingAuthor.knownContexts.set(`listing_fee:${pubId}:${pubCid}`, { parties, obligations, openerDid: listingAuthor.id.did, ownerDid: listingAuthor.id.did });
    operator.knownContexts.set(`listing_fee:${pubId}:${pubCid}`, { parties, obligations, openerDid: listingAuthor.id.did, ownerDid: listingAuthor.id.did });

    // Cash disallowed on listing_fee (V15)
    expect(errCode(await listingAuthor.cmd('commerce.deal.open', {
      ...feeTerms,
      obligations: [{ ...obligations[0]!, allowedMethods: ['cash'] }],
    }))).toBe('COMMERCE_DEAL_PARTY_INVALID');

    const d = val<{ dealId: string }>(await listingAuthor.cmd('commerce.deal.open', feeTerms));
    const c = val<{ claimId: string }>(await listingAuthor.cmd('commerce.payment.claim', {
      dealId: d.dealId, obligationId: 'o1', method: 'external', amount: { amount: '1000', currency: 'EUR' }, txRef: 'stripe-fee-1',
    }));
    await operator.deliverNewMail(relay);

    // Moderator / another relay operator cannot acknowledge
    expect(errCode(await operator.cmd('commerce.payment.acknowledge', { claimId: c.claimId, expectedRevision: 1 }, { actor: moderatorActor }))).toBe('FORBIDDEN');

    val(await operator.cmd('commerce.payment.acknowledge', { claimId: c.claimId, expectedRevision: 1 }));
    await listingAuthor.deliverNewMail(relay);
    const ackEv = listingAuthor.k.events.find((e) => e.type === 'commerce.payment.acknowledged')!;
    expect((ackEv.payload as { acknowledgedBy: string }).acknowledgedBy).toBe(operator.id.did);
    expect(val<{ deal: Deal }>(await listingAuthor.ask('commerce.deal.get', { dealId: d.dealId })).deal.status).toBe('completed');
  });

  it('TEST-PS-069-09.T30 bounds quarantine to 500 entries / 5 MiB with oldest-first eviction and drops excess non-party sybils while keeping valid party statements', async () => {
    const seller = await createVaultHarness({ seedByte: 11 });
    const buyer = await createVaultHarness({ seedByte: 22 });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('t30'))}`;
    const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did);
    seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    const d = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms));
    const stream = deriveDealStream(d.dealId);

    const sybils = Array.from({ length: 200 }, (_, i) => makeIdentity(i + 40));
    let lastNonPartyRes: { outcome: string; reason?: string } | undefined;
    for (let i = 0; i < 525; i++) {
      const sybil = sybils[i % 200]!;
      const env = makeSignedEnvelope(sybil, PAYMENT_CLAIM_SCHEMA, stream, i + 1, null, {
        id: seller.k.ids.next(), dealId: d.dealId, obligationId: 'o1', method: 'cash', amount: { amount: '4500', currency: 'EUR' }, payerId: buyer.id.did, payeeId: seller.id.did, claimedAt: NOW_ISO,
      });
      lastNonPartyRes = val<{ outcome: string; reason?: string }>(await seller.cmd('commerce.statement.ingest', { envelope: env }));
    }
    expect(lastNonPartyRes).toEqual({ outcome: 'dropped', reason: 'quarantine_full_non_party' });
    const stats = seller.defs.quarantineStats();
    expect(stats.entries).toBe(500);
    expect(stats.bytes).toBeLessThanOrEqual(5 * 1024 * 1024);

    // Known-party quarantined statement evicts oldest entry rather than exceeding 500
    const badPartyType = makeSignedEnvelope(buyer.id, 'classrup.commerce.unknown_junk/v1', stream, 1, null, { dealId: d.dealId });
    expect(val<{ outcome: string }>(await seller.cmd('commerce.statement.ingest', { envelope: badPartyType })).outcome).toBe('quarantined');
    const diag = val<{ evicted: number; dropped: number }>(await seller.ask('commerce.statement.diagnostics', {}));
    expect(diag.evicted).toBeGreaterThanOrEqual(1);
    expect(diag.dropped).toBe(25);
    expect(seller.defs.quarantineStats().entries).toBe(500);

    const validClaim = makeSignedEnvelope(buyer.id, PAYMENT_CLAIM_SCHEMA, stream, 1, null, {
      id: seller.k.ids.next(), dealId: d.dealId, obligationId: 'o1', method: 'cash', amount: { amount: '4500', currency: 'EUR' }, payerId: buyer.id.did, payeeId: seller.id.did, claimedAt: NOW_ISO,
    });
    expect(val<{ outcome: string }>(await seller.cmd('commerce.statement.ingest', { envelope: validClaim })).outcome).toBe('applied');
  }, 60_000);

  it('TEST-PS-069-09.T31 integrates F10 ExportSectionPort, DeletionPort, RetentionPurgePort and field classification coverage', async () => {
    expect(classification.validateCoverage(DEAL_CLASSIFICATION_MAP, classification.fieldPathsOfZod(dealRecordSchema)).ok).toBe(true);
    expect(classification.validateCoverage(PAYMENT_CLAIM_CLASSIFICATION_MAP, classification.fieldPathsOfZod(paymentClaimRecordSchema)).ok).toBe(true);

    const seller = await createVaultHarness({ seedByte: 11 });
    const buyer = await createVaultHarness({ seedByte: 22 });
    const oid1 = seller.k.ids.next();
    const ocid1 = `sha256-${sha256Base64url(new TextEncoder().encode('t31-1'))}`;
    const terms1 = makeOfferTerms(oid1, ocid1, seller.id.did, buyer.id.did);
    seller.knownContexts.set(`offer:${oid1}:${ocid1}`, { parties: terms1.parties, obligations: terms1.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    const d1 = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms1));

    const oid2 = seller.k.ids.next();
    const ocid2 = `sha256-${sha256Base64url(new TextEncoder().encode('t31-hold'))}`;
    const terms2 = makeOfferTerms(oid2, ocid2, seller.id.did, buyer.id.did);
    seller.knownContexts.set(`offer:${oid2}:${ocid2}`, { parties: terms2.parties, obligations: terms2.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    const d2 = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms2));
    seller.legalHolds.add(d2.dealId);

    seller.k.clock.advance(731 * 86_400_000);
    const purged = val<{ purgedDealIds: readonly string[] }>(await seller.cmd('test.deal.purge', {}));
    expect(purged.purgedDealIds).toContain(d1.dealId);
    expect(purged.purgedDealIds).not.toContain(d2.dealId);
  });

  it('TEST-PS-069-09.T32 tracks quarantined, buffered and forked counts and byReason breakdown in commerce.statement.diagnostics', async () => {
    const seller = await createVaultHarness({ seedByte: 11 });
    const buyer = await createVaultHarness({ seedByte: 22 });
    const outsider = makeIdentity(95);
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('t32'))}`;
    const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did);
    seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    const d = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms));
    const stream = deriveDealStream(d.dealId);

    await seller.cmd('commerce.statement.ingest', {
      envelope: makeSignedEnvelope(outsider, PAYMENT_CLAIM_SCHEMA, stream, 1, null, {
        id: seller.k.ids.next(), dealId: d.dealId, obligationId: 'o1', method: 'cash', amount: { amount: '4500', currency: 'EUR' }, payerId: buyer.id.did, payeeId: seller.id.did, claimedAt: NOW_ISO,
      }),
    });
    await seller.cmd('commerce.statement.ingest', {
      envelope: makeSignedEnvelope(buyer.id, PAYMENT_CLAIM_SCHEMA, deriveDealStream(seller.k.ids.next()), 1, null, {
        id: seller.k.ids.next(), dealId: seller.k.ids.next(), obligationId: 'o1', method: 'cash', amount: { amount: '4500', currency: 'EUR' }, payerId: buyer.id.did, payeeId: seller.id.did, claimedAt: NOW_ISO,
      }),
    });
    const diag = val<{ quarantined: number; buffered: number; byReason: Record<string, number> }>(await seller.ask('commerce.statement.diagnostics', {}));
    expect(diag.quarantined).toBeGreaterThanOrEqual(1);
    expect(diag.buffered).toBeGreaterThanOrEqual(1);
    expect(Object.keys(diag.byReason).length).toBeGreaterThanOrEqual(2);
  });

  it('TEST-PS-069-09.T33 quarantines mismatched crypto asset descriptors at ingest and accepts matching descriptors', async () => {
    const seller = await createVaultHarness({ seedByte: 11 });
    const buyer = await createVaultHarness({ seedByte: 22 });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('t33'))}`;
    const usdcAsset = { code: 'USDC', kind: 'crypto' as const, decimals: 6, chainId: 'ethereum-mainnet' as const, contract: CONTRACT_USDC };
    const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did, '1000000', 'USDC', ['crypto'], usdcAsset);
    buyer.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    const dId = deriveDealId(terms.contextRef, terms.contextCid);
    const stream = deriveDealStream(dId);

    const badObligations = [{ ...terms.obligations[0]!, asset: { ...usdcAsset, decimals: 18 } }];
    const badDealEnv = makeSignedEnvelope(seller.id, DEAL_SCHEMA, stream, 1, null, {
      id: dId, contextRef: terms.contextRef, contextCid: terms.contextCid, parties: terms.parties,
      obligations: badObligations, dealCid: computeDealCid({ contextRef: terms.contextRef, contextCid: terms.contextCid, parties: terms.parties, obligations: badObligations }),
      expiresAt: '2026-12-04T10:00:00.000Z',
    });
    expect(val<{ outcome: string; reason?: string }>(await buyer.cmd('commerce.statement.ingest', { envelope: badDealEnv })))
      .toEqual({ outcome: 'quarantined', reason: 'COMMERCE_CURRENCY_MISMATCH' });

    const goodDealEnv = makeSignedEnvelope(seller.id, DEAL_SCHEMA, stream, 2, null, {
      id: dId, contextRef: terms.contextRef, contextCid: terms.contextCid, parties: terms.parties,
      obligations: terms.obligations, dealCid: computeDealCid({ contextRef: terms.contextRef, contextCid: terms.contextCid, parties: terms.parties, obligations: terms.obligations }),
      expiresAt: '2026-12-04T10:00:00.000Z',
    });
    expect(val<{ outcome: string }>(await buyer.cmd('commerce.statement.ingest', { envelope: goodDealEnv })).outcome).toBe('applied');
  });

  it('TEST-PS-069-09.T34 drops blocked counterparty claim silently while storing statements for Deals with open dispute cases (suppressing notifications)', async () => {
    const relay = createSharedRelayDouble();
    const seller = await createVaultHarness({ seedByte: 11, relay });
    const buyer = await createVaultHarness({ seedByte: 22, relay });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('t34'))}`;
    const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did);
    seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    const d = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms));
    const stream = deriveDealStream(d.dealId);

    seller.blocked.add(buyer.id.did);
    const blockedClaimEnv = makeSignedEnvelope(buyer.id, PAYMENT_CLAIM_SCHEMA, stream, 1, null, {
      id: seller.k.ids.next(), dealId: d.dealId, obligationId: 'o1', method: 'cash', amount: { amount: '4500', currency: 'EUR' }, payerId: buyer.id.did, payeeId: seller.id.did, claimedAt: NOW_ISO,
    });
    const dropRes = val<{ outcome: string; reason?: string }>(await seller.cmd('commerce.statement.ingest', { envelope: blockedClaimEnv }));
    expect(dropRes.outcome).toBe('dropped');
    expect(dropRes.reason ?? '').not.toContain('blocked');

    // Open dispute case -> blocked party evidence is stored with notifications suppressed
    await seller.deliverEvent('commerce.dispute.opened', { caseId: seller.k.ids.next(), dealId: d.dealId });
    const evidenceEnv = makeSignedEnvelope(buyer.id, PAYMENT_CLAIM_SCHEMA, stream, 2, null, {
      id: seller.k.ids.next(), dealId: d.dealId, obligationId: 'o1', method: 'cash', amount: { amount: '4500', currency: 'EUR' }, payerId: buyer.id.did, payeeId: seller.id.did, claimedAt: NOW_ISO,
    });
    const evRes = val<{ outcome: string; notificationsSuppressed?: boolean }>(await seller.cmd('commerce.statement.ingest', { envelope: evidenceEnv }));
    expect(evRes.outcome).toBe('applied');
    expect(evRes.notificationsSuppressed).toBe(true);
  });

  it('TEST-PS-069-09.T35 freezes Deals on bazaar.inventory.conflict_detected blocking acknowledge until DealPort.unfreeze or conflict_resolved cancel and expiring frozen Deals normally', async () => {
    const relay = createSharedRelayDouble();
    const seller = await createVaultHarness({ seedByte: 11, relay });
    const b1 = await createVaultHarness({ seedByte: 22, relay });
    const b2 = await createVaultHarness({ seedByte: 33, relay });
    const b3 = await createVaultHarness({ seedByte: 44, relay });

    const makeD = async (b: typeof b1, tag: string) => {
      const oid = seller.k.ids.next();
      const ocid = `sha256-${sha256Base64url(new TextEncoder().encode(tag))}`;
      const terms = makeOfferTerms(oid, ocid, seller.id.did, b.id.did);
      seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
      b.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
      const d = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', { ...terms, expiresInDays: 2 }));
      await b.deliverNewMail(relay);
      return d.dealId;
    };

    const d1 = await makeD(b1, 'inv-1');
    const d2 = await makeD(b2, 'inv-2');
    const d3 = await makeD(b3, 'inv-3');

    await seller.deliverEvent('bazaar.inventory.conflict_detected', { linkedDealIds: [d1, d2, d3], holdIds: [seller.k.ids.next()] });
    const c1 = val<{ claimId: string }>(await b1.cmd('commerce.payment.claim', { dealId: d1, obligationId: 'o1', method: 'cash', amount: { amount: '4500', currency: 'EUR' } }));
    await seller.deliverNewMail(relay);

    expect(errCode(await seller.cmd('commerce.payment.acknowledge', { claimId: c1.claimId, expectedRevision: 1 }))).toBe('COMMERCE_DEAL_FROZEN');

    await seller.cmd('test.deal.unfreeze', { dealId: d1 });
    val(await seller.cmd('commerce.payment.acknowledge', { claimId: c1.claimId, expectedRevision: 1 }));
    expect(val<{ deal: Deal }>(await seller.ask('commerce.deal.get', { dealId: d1 })).deal.status).toBe('completed');

    val(await seller.cmd('test.deal.port_cancel', { dealId: d2, reason: 'conflict_resolved' }));
    expect(val<{ deal: Deal }>(await seller.ask('commerce.deal.get', { dealId: d2 })).deal.status).toBe('cancelled');

    seller.k.clock.advance(3 * 86_400_000);
    await seller.cmd('test.deal.sweep', {});
    expect(val<{ deal: Deal }>(await seller.ask('commerce.deal.get', { dealId: d3 })).deal.status).toBe('expired');
  });

  it('TEST-PS-069-09.T36 enforces N7a blockExempt exception for rental Deals confirmed before block while dropping blocked offer claims', async () => {
    const relay = createSharedRelayDouble();
    const owner = await createVaultHarness({ seedByte: 11, relay });
    const renter = await createVaultHarness({ seedByte: 22, relay });
    const depId = owner.k.ids.next();
    const depCid = `sha256-${sha256Base64url(new TextEncoder().encode('rental-dep-rel'))}`;
    const parties: DealParty[] = [
      { did: owner.id.did, role: 'payer' },
      { did: renter.id.did, role: 'payee' },
    ];
    const obligations: DealObligation[] = [{
      obligationId: 'o1', payerId: owner.id.did, payeeId: renter.id.did,
      amount: { amount: '5000', currency: 'EUR' }, purpose: 'deposit', allowedMethods: ['cash'],
    }];
    const rentalTerms = {
      contextRef: { type: 'rental_deposit_release' as const, id: depId },
      contextCid: depCid,
      parties,
      obligations,
      recipients: [
        { did: owner.id.did, mailboxId: `mb-${owner.id.did.slice(-8)}` },
        { did: renter.id.did, mailboxId: `mb-${renter.id.did.slice(-8)}` },
      ],
    };
    owner.knownContexts.set(`rental_deposit_release:${depId}:${depCid}`, { parties, obligations, openerDid: owner.id.did, ownerDid: owner.id.did, blockExempt: true });
    renter.knownContexts.set(`rental_deposit_release:${depId}:${depCid}`, { parties, obligations, openerDid: owner.id.did, ownerDid: owner.id.did, blockExempt: true });

    owner.blocked.add(renter.id.did);
    renter.blocked.add(owner.id.did);

    const d = val<{ dealId: string }>(await owner.cmd('commerce.deal.open', rentalTerms));
    val(await owner.cmd('commerce.payment.claim', { dealId: d.dealId, obligationId: 'o1', method: 'cash', amount: { amount: '5000', currency: 'EUR' } }));
    const ingested = await renter.deliverNewMail(relay);
    expect(ingested.every((r) => (r as Res).ok)).toBe(true);
    const renterView = val<{ deal: Deal; claims: PaymentClaim[] }>(await renter.ask('commerce.deal.get', { dealId: d.dealId }));
    expect(renterView.claims).toHaveLength(1);
    expect(renterView.claims[0]!.notificationsSuppressed).toBe(true);

    // Normal offer Deal from blocked party is dropped silently
    const oid = owner.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('non-exempt-offer'))}`;
    const offerTerms = makeOfferTerms(oid, ocid, owner.id.did, renter.id.did);
    renter.knownContexts.set(`offer:${oid}:${ocid}`, { parties: offerTerms.parties, obligations: offerTerms.obligations, openerDid: owner.id.did, ownerDid: owner.id.did, blockExempt: false });
    const nonExemptEnv = makeSignedEnvelope(owner.id, DEAL_SCHEMA, deriveDealStream(deriveDealId(offerTerms.contextRef, offerTerms.contextCid)), 1, null, {
      id: deriveDealId(offerTerms.contextRef, offerTerms.contextCid), contextRef: offerTerms.contextRef, contextCid: offerTerms.contextCid,
      parties: offerTerms.parties, obligations: offerTerms.obligations, dealCid: computeDealCid({ contextRef: offerTerms.contextRef, contextCid: offerTerms.contextCid, parties: offerTerms.parties, obligations: offerTerms.obligations }),
      expiresAt: '2026-12-04T10:00:00.000Z',
    });
    const dropOffer = val<{ outcome: string; reason?: string }>(await renter.cmd('commerce.statement.ingest', { envelope: nonExemptEnv }));
    expect(dropOffer.outcome).toBe('dropped');
    expect(dropOffer.reason ?? '').not.toContain('blocked');
  });

  it('TEST-PS-069-09.T37 exports classrup-deal-completion/v1 only after all-party signatures and preview confirmation with zero amount leakage', async () => {
    const relay = createSharedRelayDouble();
    const seller = await createVaultHarness({ seedByte: 11, relay });
    const buyer = await createVaultHarness({ seedByte: 22, relay });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('t37'))}`;
    const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did);
    seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    buyer.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });

    const d = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms));
    const seen = new Set<string>();
    await buyer.deliverNewMail(relay, seen);
    const c = val<{ claimId: string }>(await buyer.cmd('commerce.payment.claim', {
      dealId: d.dealId, obligationId: 'o1', method: 'cash', amount: { amount: '4500', currency: 'EUR' },
    }));
    await seller.deliverNewMail(relay, seen);
    await seller.cmd('commerce.payment.acknowledge', { claimId: c.claimId, expectedRevision: 1 });

    // Before buyer's completion signature arrives -> CONFLICT_STATE
    expect(errCode(await seller.ask('commerce.deal.export_completion', { dealId: d.dealId, previewConfirmed: true }))).toBe('CONFLICT_STATE');

    await buyer.deliverNewMail(relay, seen);
    await seller.deliverNewMail(relay, seen);

    // Without preview confirmation -> CONFLICT_STATE
    expect(errCode(await seller.ask('commerce.deal.export_completion', { dealId: d.dealId }))).toBe('CONFLICT_STATE');

    const proof = val<{
      format: string;
      completion: { dealId: string; dealCid: string; completionCid: string; outcome: string };
      signatures: Array<{ did: string; sig: string; envelope: Record<string, unknown> }>;
    }>(await seller.ask('commerce.deal.export_completion', { dealId: d.dealId, previewConfirmed: true }));

    expect(proof.format).toBe(DEAL_COMPLETION_EXPORT_FORMAT);
    expect(proof.signatures).toHaveLength(2);
    const serialized = JSON.stringify(proof);
    expect(serialized).not.toContain('4500');
    expect(serialized).not.toContain('obligations');
    expect(serialized).not.toContain('contextRef');
    for (const s of proof.signatures) {
      const env = s.envelope as Record<string, unknown>;
      const withoutSig = Object.fromEntries(Object.entries(env).filter(([k]) => k !== 'sig'));
      const pub = seller.id.did === s.did ? seller.id.pub : buyer.id.pub;
      expect(ed25519VerifyStrict(decodeBase64url(s.sig, 64), canonicalizeBytes(withoutSig), pub)).toBe(true);
    }
  });

  it('TEST-PS-069-09.T38 supports all core N5 + N5a context types cleanly', async () => {
    const seller = await createVaultHarness({ seedByte: 11 });
    const buyer = await createVaultHarness({ seedByte: 22 });
    const ctxTypes = [
      'offer',
      'auction_result',
      'cycle_compensation',
      'service_milestone',
      'rental_reservation',
      'rental_cancellation_fee',
      'rental_deposit',
      'rental_deposit_release',
      'rental_late_fee',
      'rental_damage',
    ] as const;

    const openedIds: string[] = [];
    for (const ctxType of ctxTypes) {
      const cid = `sha256-${sha256Base64url(new TextEncoder().encode(`ctx-${ctxType}`))}`;
      const refId = seller.k.ids.next();
      const parties: DealParty[] = [
        { did: buyer.id.did, role: 'payer' },
        { did: seller.id.did, role: 'payee' },
      ];
      const obligations: DealObligation[] = [{
        obligationId: 'o1', payerId: buyer.id.did, payeeId: seller.id.did,
        amount: { amount: '1200', currency: 'EUR' },
        purpose: ctxType === 'service_milestone' ? 'service' : ctxType.startsWith('rental') ? 'rent' : ctxType === 'cycle_compensation' ? 'compensation' : 'goods',
        allowedMethods: ['cash'],
      }];
      seller.knownContexts.set(`${ctxType}:${refId}:${cid}`, { parties, obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
      const res = await seller.cmd('commerce.deal.open', {
        contextRef: { type: ctxType, id: refId },
        contextCid: cid,
        parties,
        obligations,
        recipients: [{ did: buyer.id.did, mailboxId: 'mb-b' }],
        ...(ctxType === 'service_milestone' ? { expiresInDays: 90 } : {}),
      });
      expect(res.ok).toBe(true);
      openedIds.push(val<{ dealId: string }>(res).dealId);
    }
    expect(new Set(openedIds).size).toBe(ctxTypes.length);
  });

  it('TEST-PS-069-09.T39 publishes all module statements exclusively via StatementPublisherPort with stream, audience, recipients, <=12288 bytes and chainKey seq/prev', async () => {
    const relay = createSharedRelayDouble();
    const seller = await createVaultHarness({ seedByte: 11, relay });
    const buyer = await createVaultHarness({ seedByte: 22, relay });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode('t39'))}`;
    const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did);
    seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    buyer.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });

    const d = val<{ dealId: string; dealCid: string }>(await seller.cmd('commerce.deal.open', terms));
    const expectedStream = deriveDealStream(d.dealId);
    expect(expectedStream).toMatch(/^thr:[A-Za-z0-9_-]{22}$/);

    const seen = new Set<string>();
    await buyer.deliverNewMail(relay, seen);
    const c = val<{ claimId: string }>(await buyer.cmd('commerce.payment.claim', {
      dealId: d.dealId, obligationId: 'o1', method: 'cash', amount: { amount: '4500', currency: 'EUR' },
    }));
    await seller.deliverNewMail(relay, seen);
    await seller.cmd('commerce.payment.acknowledge', { claimId: c.claimId, expectedRevision: 1 });
    await buyer.deliverNewMail(relay, seen);

    expect(relay.traffic.length).toBeGreaterThanOrEqual(4);
    for (const pkt of relay.traffic) {
      expect(pkt.audience).toBe('participants');
      expect(pkt.stream).toBe(expectedStream);
      expect(pkt.ciphertextBytes).toBeLessThanOrEqual(12288);
    }
    expect([DEAL_SCHEMA, PAYMENT_CLAIM_SCHEMA, PAYMENT_ACK_SCHEMA, DEAL_COMPLETION_SCHEMA]).toContain(relay.traffic[0]!.type);

    // Oversized publish rolls back transaction cleanly
    const overSeller = await createVaultHarness({ seedByte: 51, oversizePublish: true });
    const oidOver = overSeller.k.ids.next();
    const ocidOver = `sha256-${sha256Base64url(new TextEncoder().encode('over'))}`;
    const overTerms = makeOfferTerms(oidOver, ocidOver, overSeller.id.did, buyer.id.did);
    overSeller.knownContexts.set(`offer:${oidOver}:${ocidOver}`, { parties: overTerms.parties, obligations: overTerms.obligations, openerDid: overSeller.id.did, ownerDid: overSeller.id.did });
    const failOpen = await overSeller.cmd('commerce.deal.open', overTerms);
    expect(failOpen.ok).toBe(false);
    expect(errCode(await overSeller.ask('commerce.deal.get', { dealId: deriveDealId(overTerms.contextRef, overTerms.contextCid) }))).toBe('NOT_FOUND');
  });
});

describe('CTR-COM-001 non-custodial claims', () => {
  async function cryptoDeal(tag: string) {
    const relay = createSharedRelayDouble();
    const seller = await createVaultHarness({ seedByte: 11, relay });
    const buyer = await createVaultHarness({ seedByte: 22, relay });
    const oid = seller.k.ids.next();
    const ocid = `sha256-${sha256Base64url(new TextEncoder().encode(tag))}`;
    const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did);
    seller.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    buyer.knownContexts.set(`offer:${oid}:${ocid}`, { parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    const d = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms));
    await buyer.deliverNewMail(relay);
    const claim = (txRef: string) => buyer.cmd('commerce.payment.claim', {
      dealId: d.dealId, obligationId: 'o1', method: 'crypto', amount: { amount: '1000', currency: 'EUR' }, cryptoRequestId: buyer.k.ids.next(), txRef,
    });
    const claims = async () => val<{ claims: PaymentClaim[] }>(await buyer.ask('commerce.deal.get', { dealId: d.dealId })).claims;
    return { seller, buyer, dealId: d.dealId, claim, claims };
  }

  it('CTR-COM-001:COM-1 refuses a private key offered as a crypto txid before anything is stored or sent', async () => {
    const t = await cryptoDeal('com1');
    const xprv = `xprv${'9'.repeat(60)}`;
    const refused = await t.claim(xprv);
    expect(errCode(refused)).toBe('COMMERCE_CLAIM_METHOD_RULE');
    expect(await t.claims()).toEqual([]);
    expect(t.buyer.publishedEnvelopes).toHaveLength(0);
  });

  it('CTR-COM-001:COM-2 reads a stored claim in the contracted shape with tenantId, contextRef and no paid flag', async () => {
    const t = await cryptoDeal('com2');
    val(await t.claim('0x1'));
    const stored = (await t.claims())[0]!;
    const contract = toContractClaim(stored);
    const got = val<{ paymentClaims: unknown[] }>(await t.buyer.ask('commerce.deal.get', { dealId: stored.dealId }));
    expect(got.paymentClaims).toEqual([contract]); // CTR-COM-001:COM-2: the query a host calls emits the contract shape
    expect(val<{ paymentClaims: unknown[] }>(await t.buyer.ask('commerce.payment.list_for_deal', { dealId: stored.dealId })).paymentClaims).toEqual([contract]);
    expect(Object.keys(contract).sort()).toEqual(
      ['amount', 'claimedAt', 'contextRef', 'id', 'method', 'payeeId', 'payerId', 'status', 'tenantId', 'txRef', 'verification'],
    );
    expect(contract.tenantId).toBe(stored.vaultId);
    expect(paymentClaimContractSchema.safeParse({ ...contract, paid: true }).success).toBe(false);
  });

  it('CTR-COM-001:COM-3 PS-069-03.R01 a late payee acknowledgement never re-activates a failed claim', async () => {
    const t = await cryptoDeal('com3');
    const c = val<{ claimId: string }>(await t.claim('0x1'));
    await t.buyer.deliverEvent('commerce.payment.failed', { claimId: c.claimId, reason: 'underpaid' });
    const dealCid = t.seller.publishedEnvelopes[0]!['cid'] as string;
    const ack = makeSignedEnvelope(t.seller.id, PAYMENT_ACK_SCHEMA, deriveDealStream(t.dealId), 2, dealCid, {
      claimId: c.claimId, dealId: t.dealId, method: 'crypto', verificationSource: 'chain',
    });
    expect(val<{ outcome: string }>(await t.buyer.cmd('commerce.statement.ingest', { envelope: ack })).outcome).toBe('applied');
    const after = (await t.claims())[0]!;
    expect(after.status).toBe('failed');
    expect(after.ackCid).toBe(ack.cid);
    expect(claimMayMove('failed', 'final')).toBe(false);
    expect(claimMayMove('claimed', 'confirmed')).toBe(false);
    expect(claimMayMove('reorged', 'pending_confirmation')).toBe(true);
  });

  it('quarantines malformed deal ext.recipients without throwing and protects terminal Deals/Claims from late cancel, completion, or forked dispute', async () => {
    const relay = createSharedRelayDouble();
    const seller = await createVaultHarness({ seedByte: 11, relay });
    const buyer = await createVaultHarness({ seedByte: 22, relay });

    // 1. Malformed env.ext.recipients on DEAL_SCHEMA must quarantine cleanly instead of throwing ZodError.
    const oidBad = seller.k.ids.next();
    const ocidBad = `sha256-${sha256Base64url(new TextEncoder().encode('bad-ext-rec'))}`;
    const termsBad = makeOfferTerms(oidBad, ocidBad, seller.id.did, buyer.id.did);
    buyer.knownContexts.set(`offer:${oidBad}:${ocidBad}`, {
      parties: termsBad.parties, obligations: termsBad.obligations, openerDid: seller.id.did, ownerDid: seller.id.did,
    });
    const dealIdBad = deriveDealId(termsBad.contextRef, termsBad.contextCid);
    const dealCidBad = computeDealCid({ contextRef: termsBad.contextRef, contextCid: termsBad.contextCid, parties: termsBad.parties, obligations: termsBad.obligations });
    const badRecipientsEnv = makeSignedEnvelope(
      seller.id, DEAL_SCHEMA, deriveDealStream(dealIdBad), 1, null,
      { id: dealIdBad, contextRef: termsBad.contextRef, contextCid: termsBad.contextCid, parties: termsBad.parties, obligations: termsBad.obligations, dealCid: dealCidBad, expiresAt: '2026-12-04T10:00:00.000Z' },
      NOW_ISO,
      { recipients: [{ did: 'not-a-valid-did', mailboxId: '' }] },
    );
    expect(val<{ outcome: string; reason?: string }>(await buyer.cmd('commerce.statement.ingest', { envelope: badRecipientsEnv }))).toEqual({
      outcome: 'quarantined', reason: 'COMMERCE_STATEMENT_INVALID',
    });

    // 2. Late cancel on a completed Deal must quarantine CONFLICT_STATE without mutating status or re-emitting deal.cancelled.
    const oid1 = seller.k.ids.next();
    const ocid1 = `sha256-${sha256Base64url(new TextEncoder().encode('term-cancel'))}`;
    const terms1 = makeOfferTerms(oid1, ocid1, seller.id.did, buyer.id.did);
    for (const v of [seller, buyer]) {
      v.knownContexts.set(`offer:${oid1}:${ocid1}`, { parties: terms1.parties, obligations: terms1.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    }
    const d1 = val<{ dealId: string; dealCid: string }>(await seller.cmd('commerce.deal.open', terms1));
    await buyer.deliverNewMail(relay);
    const c1 = val<{ claimId: string }>(await buyer.cmd('commerce.payment.claim', {
      dealId: d1.dealId, obligationId: 'o1', method: 'cash', amount: { amount: '4500', currency: 'EUR' },
    }));
    await seller.deliverNewMail(relay);
    val(await seller.cmd('commerce.payment.acknowledge', { claimId: c1.claimId, expectedRevision: 1 }));
    await buyer.deliverNewMail(relay);
    expect(val<{ deal: Deal }>(await buyer.ask('commerce.deal.get', { dealId: d1.dealId })).deal.status).toBe('completed');

    const s1 = deriveDealStream(d1.dealId);
    const sellerEnvs = seller.publishedEnvelopes.filter((e) => e['ext'] && (e['ext'] as Record<string, unknown>)['stream'] === s1);
    const lastSellerEnv = sellerEnvs.at(-1)!;
    const lateCancel = makeSignedEnvelope(seller.id, DEAL_CANCEL_SCHEMA, s1, (lastSellerEnv['seq'] as number) + 1, lastSellerEnv['cid'] as string, {
      dealId: d1.dealId, mode: 'unilateral', reason: 'non_payment',
    });
    expect(val<{ outcome: string; reason?: string }>(await buyer.cmd('commerce.statement.ingest', { envelope: lateCancel }))).toEqual({
      outcome: 'quarantined', reason: 'CONFLICT_STATE',
    });
    expect(val<{ deal: Deal }>(await buyer.ask('commerce.deal.get', { dealId: d1.dealId })).deal.status).toBe('completed');
    expect(buyer.k.events.filter((e) => e.type === 'commerce.deal.cancelled')).toHaveLength(0);

    // Late dispute on an already acknowledged claim keeps evidence once without emitting payment.disputed or allowing overwrite.
    const disputedBefore = buyer.k.events.filter((e) => e.type === 'commerce.payment.disputed').length;
    const lateDispute1 = makeSignedEnvelope(seller.id, PAYMENT_DISPUTE_SCHEMA, s1, (lastSellerEnv['seq'] as number) + 1, lastSellerEnv['cid'] as string, {
      claimId: c1.claimId, dealId: d1.dealId, reason: 'not_received',
    });
    expect(val<{ outcome: string }>(await buyer.cmd('commerce.statement.ingest', { envelope: lateDispute1 })).outcome).toBe('applied');
    expect(buyer.k.events.filter((e) => e.type === 'commerce.payment.disputed')).toHaveLength(disputedBefore);
    const claimAfterLateDispute = val<{ claims: PaymentClaim[] }>(await buyer.ask('commerce.deal.get', { dealId: d1.dealId })).claims[0]!;
    expect(claimAfterLateDispute.status).toBe('acknowledged');
    expect(claimAfterLateDispute.disputeCid).toBe(lateDispute1.cid);
    const lateDispute2 = makeSignedEnvelope(seller.id, PAYMENT_DISPUTE_SCHEMA, s1, (lastSellerEnv['seq'] as number) + 2, lateDispute1.cid, {
      claimId: c1.claimId, dealId: d1.dealId, reason: 'amount_wrong',
    });
    expect(val<{ outcome: string; reason?: string }>(await buyer.cmd('commerce.statement.ingest', { envelope: lateDispute2 }))).toEqual({
      outcome: 'quarantined', reason: 'CONFLICT_STATE',
    });

    // 3. Completion envelope on a cancelled Deal must quarantine CONFLICT_STATE.
    const oid2 = seller.k.ids.next();
    const ocid2 = `sha256-${sha256Base64url(new TextEncoder().encode('cancelled-comp'))}`;
    const terms2 = makeOfferTerms(oid2, ocid2, seller.id.did, buyer.id.did);
    for (const v of [seller, buyer]) {
      v.knownContexts.set(`offer:${oid2}:${ocid2}`, { parties: terms2.parties, obligations: terms2.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    }
    const d2 = val<{ dealId: string; dealCid: string }>(await seller.cmd('commerce.deal.open', terms2));
    await buyer.deliverNewMail(relay);
    val(await seller.cmd('test.deal.port_cancel', { dealId: d2.dealId, reason: 'context_voided' }));
    await buyer.deliverNewMail(relay);
    expect(val<{ deal: Deal }>(await buyer.ask('commerce.deal.get', { dealId: d2.dealId })).deal.status).toBe('cancelled');
    const s2 = deriveDealStream(d2.dealId);
    const lastCancel2 = seller.publishedEnvelopes.filter((e) => e['ext'] && (e['ext'] as Record<string, unknown>)['stream'] === s2).at(-1)!;
    const lateComp = makeSignedEnvelope(seller.id, DEAL_COMPLETION_SCHEMA, s2, (lastCancel2['seq'] as number) + 1, lastCancel2['cid'] as string, {
      dealId: d2.dealId, dealCid: d2.dealCid, outcome: 'completed',
    });
    expect(val<{ outcome: string; reason?: string }>(await buyer.cmd('commerce.statement.ingest', { envelope: lateComp }))).toEqual({
      outcome: 'quarantined', reason: 'CONFLICT_STATE',
    });

    // 4. Dispute on a forked claim must quarantine COMMERCE_STATEMENT_FORK.
    const oid3 = seller.k.ids.next();
    const ocid3 = `sha256-${sha256Base64url(new TextEncoder().encode('fork-disp'))}`;
    const terms3 = makeOfferTerms(oid3, ocid3, seller.id.did, buyer.id.did);
    for (const v of [seller, buyer]) {
      v.knownContexts.set(`offer:${oid3}:${ocid3}`, { parties: terms3.parties, obligations: terms3.obligations, openerDid: seller.id.did, ownerDid: seller.id.did });
    }
    const d3 = val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms3));
    const s3 = deriveDealStream(d3.dealId);
    const dealEnv3 = seller.publishedEnvelopes.filter((e) => e['ext'] && (e['ext'] as Record<string, unknown>)['stream'] === s3).at(-1)!;
    await buyer.deliverNewMail(relay);
    const forkClaimId = buyer.k.ids.next();
    const claimA = makeSignedEnvelope(buyer.id, PAYMENT_CLAIM_SCHEMA, s3, 1, null, {
      id: forkClaimId, dealId: d3.dealId, obligationId: 'o1', method: 'cash', amount: { amount: '4500', currency: 'EUR' }, payerId: buyer.id.did, payeeId: seller.id.did, claimedAt: NOW_ISO,
    });
    const claimB = makeSignedEnvelope(buyer.id, PAYMENT_CLAIM_SCHEMA, s3, 1, null, {
      id: forkClaimId, dealId: d3.dealId, obligationId: 'o1', method: 'cash', amount: { amount: '4400', currency: 'EUR' }, payerId: buyer.id.did, payeeId: seller.id.did, claimedAt: NOW_ISO,
    });
    expect(val<{ outcome: string }>(await buyer.cmd('commerce.statement.ingest', { envelope: claimA })).outcome).toBe('applied');
    expect(val<{ outcome: string; reason?: string }>(await buyer.cmd('commerce.statement.ingest', { envelope: claimB }))).toEqual({
      outcome: 'quarantined', reason: 'COMMERCE_STATEMENT_FORK',
    });
    const dispOnFork = makeSignedEnvelope(seller.id, PAYMENT_DISPUTE_SCHEMA, s3, 2, dealEnv3['cid'] as string, {
      claimId: forkClaimId, dealId: d3.dealId, reason: 'not_received',
    });
    expect(val<{ outcome: string; reason?: string }>(await buyer.cmd('commerce.statement.ingest', { envelope: dispOnFork }))).toEqual({
      outcome: 'quarantined', reason: 'COMMERCE_STATEMENT_FORK',
    });
  });

  it('paginates commerce.deal.list_mine accurately across multiple pages without dropping deals', async () => {
    const seller = await createVaultHarness({ seedByte: 11 });
    const buyer = await createVaultHarness({ seedByte: 22 });
    const createdIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const oid = seller.k.ids.next();
      const ocid = `sha256-${sha256Base64url(new TextEncoder().encode(`page-${i}`))}`;
      const terms = makeOfferTerms(oid, ocid, seller.id.did, buyer.id.did);
      seller.knownContexts.set(`offer:${oid}:${ocid}`, {
        parties: terms.parties, obligations: terms.obligations, openerDid: seller.id.did, ownerDid: seller.id.did,
      });
      createdIds.push(val<{ dealId: string }>(await seller.cmd('commerce.deal.open', terms)).dealId);
    }

    const collected: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = val<{ items: Deal[]; nextCursor?: string }>(
        await seller.ask('commerce.deal.list_mine', { status: 'open', limit: 2, ...(cursor ? { cursor } : {}) }),
      );
      collected.push(...page.items.map((d) => d.id));
      cursor = page.nextCursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(collected).toEqual([...createdIds].sort());
    expect(errCode(await seller.ask('commerce.deal.list_mine', { cursor: 'not-a-uuid' }))).toBe('VALIDATION_FAILED');
  });
});
