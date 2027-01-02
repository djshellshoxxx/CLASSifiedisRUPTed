import { describe, expect, it } from 'vitest';
import { defineCommand, ok, unwrap, z, type Actor } from '@classrup/kernel';
import { createTestKernel, testDid } from '@classrup/kernel/testing';
import { didFromPublicKey, encodeBase64url } from '@classrup/security';
import { currencyDefinitions, currencySnapshotSigningBytes, verifyCurrencySnapshot, type CurrencySnapshotPayload } from '../../valuation/currency/index.ts';
import {
  dealRepo,
  noncustodialDefinitions,
  paymentClaimRepo,
  paymentClaimedEvent,
  type Deal,
  type PaymentClaim,
  type StatementPublisherPort,
  type StoredStatementEnvelope,
} from '../noncustodial/index.ts';
import {
  createCryptoCheckDriver,
  createEsploraChainVerifier,
  cryptoMethodRule,
  cryptoRequestDefinitions,
  cryptoRequestRepo,
  cryptoRequestStatementHandler,
  isValidReceivingAddress,
  type ApplyOutcome,
  type ChainObservation,
  type CryptoPaymentRequest,
} from './index.ts';

const GENESIS = '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f';
const TIP = 'c'.repeat(64);
const TXID = 'a'.repeat(64);
const ADDR = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq';
const BTC = { code: 'BTC', kind: 'crypto' as const, decimals: 8, chainId: 'bitcoin-mainnet' as const };
const PAYER = testDid('z6MkPayer');

type Res = { ok: boolean; value?: unknown; error?: { code: string } };
const val = <T>(r: Res): T => {
  if (!r.ok) throw new Error(r.error?.code ?? 'Expected ok result');
  return (r.value as { value: T }).value;
};

async function vault(opts: { readonly payer?: boolean; readonly verifier?: boolean } = {}) {
  const k = createTestKernel();
  const payee = testDid('z6MkPayee');
  const me = opts.payer ? PAYER : payee;
  const actor: Actor = { kind: 'user', id: me, roles: ['member'] };

  const payload: CurrencySnapshotPayload = {
    schema: 'classrup.commerce.currency_snapshot/v1', version: '2026-11-01', sourceUrl: 'https://example.test/c.json',
    assets: [{ name: 'Bitcoin', ...BTC }],
  };
  const key = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const signer = didFromPublicKey(new Uint8Array(await crypto.subtle.exportKey('raw', key.publicKey)));
  const sig = encodeBase64url(new Uint8Array(await crypto.subtle.sign('Ed25519', key.privateKey, currencySnapshotSigningBytes(payload))));
  const currencies = currencyDefinitions({
    localPrincipal: () => me, vaultId: k.tenantId, configuredChains: ['bitcoin-mainnet'], allowedCurrencies: ['BTC'],
    cryptoEnabled: () => true, snapshot: unwrap(await verifyCurrencySnapshot({ payload, signerDid: signer, signature: sig }, signer)),
  });

  let seq = 0;
  const statementPublisher: StatementPublisherPort = {
    publish: (_tx, req) => {
      const cid = `sha256-${++seq}`;
      const envelope = { v: 1 as const, type: req.type, author: me, createdAt: k.clock.iso(), seq, prev: null, payload: req.body, cid, sig: 'sig' };
      return ok({ cid, seq, prev: null, ciphertextBytes: 100, envelope });
    },
  };
  const claims = noncustodialDefinitions({
    localPrincipal: () => me, vaultId: k.tenantId, statementPublisher,
    contextTerms: { resolveContext: () => ok({ openerDid: me, ownerDid: me }), verify: () => ok(undefined) },
    ...(opts.payer ? { methodRule: cryptoMethodRule({ verifierConfigured: () => opts.verifier ?? true }) } : {}),
  });
  const requests = cryptoRequestDefinitions({ localPrincipal: () => me, vaultId: k.tenantId, statementPublisher, claims, clock: k.clock });

  k.registry.add(
    ...currencies.all, ...claims.all, ...requests.all,
    defineCommand({ name: 'test.currency.seed', module: 'F09.S03.M01', capability: 'test.currency.seed', idempotent: false, input: z.strictObject({}), handler: (ctx) => currencies.seed(ctx) }),
    defineCommand({
      name: 'test.deal.seed', module: 'F09.S01.M01', capability: 'test.deal.seed', idempotent: false,
      input: z.strictObject({ deal: z.record(z.string(), z.unknown()) }),
      handler: (ctx, input) => ctx.tx.repo(dealRepo).put(String(input.deal['id']), input.deal as unknown as Deal, { expectedRevision: 0 }),
    }),
    defineCommand({
      name: 'test.claim.seed', module: 'F09.S01.M01', capability: 'test.claim.seed', idempotent: false,
      input: z.strictObject({ claim: z.record(z.string(), z.unknown()) }),
      handler: (ctx, input) => {
        const claim = input.claim as unknown as PaymentClaim;
        const saved = ctx.tx.repo(paymentClaimRepo).put(claim.id, claim, { expectedRevision: 0 });
        if (!saved.ok) return saved;
        ctx.emit(paymentClaimedEvent, {
          aggregate: { type: 'commerce.payment_claim', id: claim.id }, revision: 1,
          payload: {
            claimId: claim.id, dealId: claim.dealId, contextRef: claim.contextRef, obligationId: claim.obligationId, method: 'crypto',
            amount: claim.amount, payerId: PAYER, payeeId: me, parties: [{ did: PAYER, role: 'payer' }, { did: me, role: 'payee' }],
            ...(claim.methodRef ? { methodRef: claim.methodRef } : {}),
          },
        });
        return ok(undefined);
      },
    }),
    // Stands in for a second vault: forgets the request, then applies its statement as ingest would.
    defineCommand({
      name: 'test.request.mirror', module: 'F09.S01.M03', capability: 'test.request.mirror', idempotent: false,
      input: z.strictObject({ dealId: z.string(), envelope: z.record(z.string(), z.unknown()) }),
      handler: (ctx, input) => {
        const envelope = input.envelope as unknown as StoredStatementEnvelope;
        const id = (envelope.payload as { id: string }).id;
        const own = ctx.tx.repo(cryptoRequestRepo).get(id);
        if (own?.data.origin === 'local') {
          const removed = ctx.tx.repo(cryptoRequestRepo).remove(id, { expectedRevision: own.revision });
          if (!removed.ok) return removed;
        }
        const res = cryptoRequestStatementHandler(k.tenantId).apply(ctx.tx, envelope, ctx.tx.repo(dealRepo).get(input.dealId)!.data);
        return res.ok ? ok({ ...res.value, origin: ctx.tx.repo(cryptoRequestRepo).get(id)?.data.origin }) : res;
      },
    }),
    defineCommand({
      name: 'test.request.put', module: 'F09.S01.M03', capability: 'test.request.put', idempotent: false,
      input: z.strictObject({ request: z.record(z.string(), z.unknown()) }),
      handler: (ctx, input) => ctx.tx.repo(cryptoRequestRepo).put(String(input.request['id']), input.request as unknown as CryptoPaymentRequest, { expectedRevision: 0 }),
    }),
    defineCommand({
      name: 'test.deal.freeze', module: 'F09.S01.M01', capability: 'test.deal.freeze', idempotent: false, input: z.strictObject({ id: z.string() }),
      handler: (ctx, input) => {
        const row = ctx.tx.repo(dealRepo).get(input.id)!;
        return ctx.tx.repo(dealRepo).put(input.id, { ...row.data, frozen: { reason: 'inventory_conflict', since: k.clock.iso(), holdIds: [] } }, { expectedRevision: row.revision });
      },
    }),
    defineCommand({ name: 'test.claim.read', module: 'F09.S01.M01', capability: 'test.claim.read', idempotent: false, input: z.strictObject({ id: z.string() }), handler: (ctx, input) => ok(ctx.tx.repo(paymentClaimRepo).get(input.id)!.data) }),
    defineCommand({ name: 'test.deal.read', module: 'F09.S01.M01', capability: 'test.deal.read', idempotent: false, input: z.strictObject({ id: z.string() }), handler: (ctx, input) => ok(ctx.tx.repo(dealRepo).get(input.id)!.data) }),
  );
  const cmd = (name: string, input: unknown) => k.cmd(name, input, { actor });
  val(await cmd('test.currency.seed', {}));

  // Fake Esplora: a mutable chain behind the real adapter.
  const chain = { tip: 100, mined: 101 as number | undefined, blockHash: 'b'.repeat(64), paid: 125_000, consent: true, lookups: 0 };
  const reply = (body: unknown) => ({ status: 200, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const verifier = createEsploraChainVerifier({
    url: 'https://esplora.test',
    transport: async (req) => {
      chain.lookups++;
      const path = req.url.slice('https://esplora.test'.length);
      if (path === '/block-height/0') return reply(GENESIS);
      if (path === '/blocks/tip/hash') return reply(TIP);
      if (path === `/block/${TIP}`) return reply({ id: TIP, height: chain.tip });
      if (path === `/block-height/${chain.mined}`) return reply(chain.blockHash);
      if (path === `/tx/${TXID}`) {
        const status = chain.mined === undefined ? { confirmed: false } : { confirmed: true, block_height: chain.mined, block_hash: chain.blockHash };
        return reply({ txid: TXID, vout: [{ scriptpubkey_address: ADDR, value: chain.paid }], status });
      }
      if (path.startsWith('/tx/')) return { status: 404, body: 'Transaction not found' };
      return { status: 404, body: 'no route' };
    },
  });
  const driver = createCryptoCheckDriver({
    requests, clock: k.clock,
    consent: { check: () => ({ granted: chain.consent }) },
    verifierFor: () => ({ verifier, endpoint: 'https://esplora.test', trust: 'user-endpoint' }),
    run: async (name, input, options) => {
      const res = k.registry.query(name)
        ? await k.ask(name, input, { actor })
        : await k.cmd(name, input, { actor, ...(options?.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}) });
      return res.ok ? ok((res.value as { value: unknown }).value) : res;
    },
  });

  const deal = async (over: Partial<Deal> = {}) => {
    const id = k.ids.next();
    val(await cmd('test.deal.seed', {
      deal: {
        id, vaultId: k.tenantId, contextRef: { type: 'offer', id: k.ids.next() }, contextCid: 'sha256-ctx',
        parties: [{ did: PAYER, role: 'payer' }, { did: payee, role: 'payee' }], recipients: [{ did: PAYER, mailboxId: 'mb' }],
        openerRole: 'seller', status: 'open', openCaseIds: [], disputeFlag: false, expiresAt: '2026-12-04T10:00:00.000Z',
        obligations: [{ obligationId: 'o1', payerId: PAYER, payeeId: payee, amount: { amount: '125000', currency: 'BTC' }, asset: BTC, purpose: 'goods', allowedMethods: ['crypto'] }],
        dealCid: 'sha256-deal', peerSync: {}, cancelSigners: [], lastActivityAt: k.clock.iso(), revision: 1, createdAt: k.clock.iso(), updatedAt: k.clock.iso(), ...over,
      },
    }));
    return id;
  };
  const request = (dealId: string, address = ADDR) =>
    driver.createRequest(
      { dealId, obligationId: 'o1', chainId: 'bitcoin-mainnet', asset: 'BTC', address, amount: { amount: '125000', currency: 'BTC' } },
      { idempotencyKey: k.ids.next() },
    );
  const claim = async (dealId: string, requestId: string, named = true) => {
    const id = k.ids.next();
    const read = val<{ request: CryptoPaymentRequest }>(await k.ask('commerce.crypto_request.get', { requestId }, { actor }));
    val(await cmd('test.claim.seed', {
      claim: {
        id, vaultId: k.tenantId, dealId, obligationId: 'o1', contextRef: read.request.contextRef, method: 'crypto',
        amount: { amount: '125000', currency: 'BTC' }, asset: BTC,
        ...(named ? { methodRef: { requestId, requestCid: read.request.requestCid } } : {}),
        payerId: PAYER, payeeId: me, claimedAt: k.clock.iso(), receivedAt: k.clock.iso(), txRef: TXID, status: 'claimed',
        verification: { source: 'self' }, lastProgressAt: k.clock.iso(), seq: 0, forkDetected: false, peerSync: 'peer_accepted', revision: 1,
      },
    }));
    await k.drainOutbox();
    return id;
  };
  const view = async (requestId: string) =>
    val<{ request: CryptoPaymentRequest; observations: ChainObservation[] }>(await k.ask('commerce.crypto_request.get', { requestId }, { actor }));
  const readClaim = async (id: string) => val<PaymentClaim>(await cmd('test.claim.read', { id }));
  const readDeal = async (id: string) => val<Deal>(await cmd('test.deal.read', { id }));
  const emitted = () => k.events.map((e) => e.type).filter((t) => /payment\.(confirming|confirmed|finalized|reorged|failed)$/.test(t));
  /** What a payer vault does with the payee's signed statement. */
  const mirror = async (dealId: string, requestId: string, author?: string) => {
    const { request: sent } = await view(requestId);
    const envelope = { ...sent.requestEnvelope, ...(author ? { author } : {}) };
    return val<{ outcome: string; reason?: string; origin?: string }>(await cmd('test.request.mirror', { dealId, envelope }));
  };
  /** A payer vault holds the payee's request as a mirrored (peer) record. */
  const peerRequest = async (dealId: string) => {
    const id = k.ids.next();
    val(await cmd('test.request.put', {
      request: {
        id, vaultId: k.tenantId, dealId, obligationId: 'o1', contextRef: { type: 'offer', id: k.ids.next() }, payeeId: payee, payerId: PAYER,
        chainId: 'bitcoin-mainnet', asset: 'BTC', assetDescriptor: BTC, address: ADDR, amount: { amount: '125000', currency: 'BTC' },
        coveredAmount: { amount: '0', currency: 'BTC' }, claimIds: [], origin: 'peer', expiresAt: '2026-12-04T10:00:00.000Z', status: 'open',
        requestCid: 'sha256-req', peerSync: 'peer_accepted', revision: 1, createdAt: k.clock.iso(),
        requestEnvelope: { v: 1, type: 'classrup.commerce.crypto_request/v1', author: payee, createdAt: k.clock.iso(), seq: 1, prev: null, payload: {}, cid: 'sha256-req', sig: 'sig' },
      },
    }));
    return id;
  };
  const pay = async (dealId: string, txRef: string, extra: { amount?: string; txidAttested?: boolean } = {}) => {
    const res = await k.cmd('commerce.payment.claim', {
      dealId, obligationId: 'o1', method: 'crypto', amount: { amount: extra.amount ?? '125000', currency: 'BTC' }, txRef,
      ...(extra.txidAttested ? { txidAttested: true } : {}),
    }, { actor, idempotencyKey: k.ids.next() });
    await k.drainOutbox();
    return res.ok
      ? { ...(res.value as { value: { claimId: string; sendHold?: string } }).value, rejected: undefined }
      : { claimId: '', sendHold: undefined, rejected: String(res.error.params['code'] ?? res.error.code) };
  };
  const freeze = async (dealId: string) => val(await cmd('test.deal.freeze', { id: dealId }));
  return { k, cmd, chain, driver, deal, request, claim, view, readClaim, readDeal, emitted, mirror, peerRequest, pay, freeze };
}

const created = (r: { ok: boolean; value?: unknown; error?: { code: string } }) => {
  if (!r.ok) throw new Error(r.error?.code);
  return r.value as { requestId: string; chainTipAtCreation?: number };
};
const outcome = (r: { ok: boolean; value?: ApplyOutcome; error?: { code: string } }) => (r.ok ? r.value!.outcome : r.error!.code);

describe('F09.S01.M03 payee payment requests and chain check driver', () => {
  it('PS-068-03.R05 PS-068-07.R04 CTR-COM-001:COM-8 request to claim to confirmed, reorged, final and settled; no lookup without consent', async () => {
    const v = await vault();
    const dealId = await v.deal();
    const req = created(await v.request(dealId));
    expect(req.chainTipAtCreation).toBe(100);
    const claimId = await v.claim(dealId, req.requestId);
    expect((await v.view(req.requestId)).request).toMatchObject({ status: 'claimed', claimIds: [claimId] });

    v.chain.consent = false;
    const before = v.chain.lookups;
    expect(outcome(await v.driver.refresh(claimId))).toBe('PRECONDITION_FAILED');
    expect(v.chain.lookups).toBe(before);
    v.chain.consent = true;
    // A result can only come from the driver's own lookup.
    expect((await v.cmd('commerce.crypto_observation.apply', { token: '999' })).ok).toBe(false);

    v.chain.tip = 101;
    expect(await v.driver.tick()).toMatchObject({ ok: true, value: { checked: 1, applied: 1, skipped: [] } });
    await v.k.drainOutbox();
    expect((await v.readClaim(claimId)).status).toBe('confirmed');
    expect(v.emitted()).toEqual(['commerce.payment.confirming', 'commerce.payment.confirmed']);

    v.k.clock.advance(1000);
    v.chain.blockHash = 'd'.repeat(64);
    await v.driver.tick();
    await v.k.drainOutbox();
    expect((await v.readClaim(claimId)).status).toBe('reorged');
    expect(v.emitted().at(-1)).toBe('commerce.payment.reorged');

    v.chain.tip = 106;
    await v.driver.tick();
    await v.k.drainOutbox();
    const claim = await v.readClaim(claimId);
    expect(claim).toMatchObject({ status: 'final', verification: { source: 'chain' } });
    expect(claim.ackCid).toBeDefined();
    expect((await v.readDeal(dealId)).status).toBe('completed');
    const settled = await v.view(req.requestId);
    expect(settled.request).toMatchObject({ status: 'settled', coveredAmount: { amount: '125000' } });
    expect(settled.observations).toEqual([
      expect.objectContaining({ status: 'final', matchResult: 'match', confirmations: 6, reorgCount: 1, verifierTrust: 'user-endpoint' }),
    ]);
    expect(v.emitted().at(-1)).toBe('commerce.payment.finalized');
  });

  it('CTR-PRV-001:PRV-10 account deletion pseudonymizes a stored crypto request', async () => {
    const v = await vault();
    const req = created(await v.request(await v.deal()));
    const delivered = await v.k.outbox.deliver('commerce.crypto_request_deletion_completed', {
      eventId: v.k.ids.next(), type: 'privacy.deletion.completed', version: 1, tenantId: v.k.tenantId,
      aggregate: { type: 'deletion', id: v.k.ids.next() }, revision: 1, actor: { kind: 'system', id: 'test' },
      occurredAt: v.k.clock.iso(), correlationId: v.k.ids.next(), causationId: v.k.ids.next(), privacy: 'P1',
      payload: { principalDid: PAYER, pseudonym: 'pseudonym:del-1' }, provenance: { origin: 'vault:test', sig: null },
    });
    expect(delivered).toBe('delivered');
    expect((await v.view(req.requestId)).request.payerId).toBe('pseudonym:del-1');
  });

  it('PS-068-04.R04 PS-068-05.R02 a payer vault mirrors only the payee-signed request', async () => {
    const v = await vault();
    const dealId = await v.deal();
    const req = created(await v.request(dealId));
    const sent = (await v.view(req.requestId)).request;
    expect(await v.mirror(dealId, req.requestId)).toEqual({ outcome: 'applied', origin: 'peer' });
    expect(await v.mirror(dealId, req.requestId)).toEqual({ outcome: 'duplicate', origin: 'peer' });
    expect((await v.view(req.requestId)).request).toMatchObject({ address: sent.address, requestCid: sent.requestCid });
    expect(await v.mirror(dealId, req.requestId, PAYER)).toMatchObject({ outcome: 'quarantined', reason: 'signer_not_payee' });
  });

  it('PS-068-02.R02 PS-068-02.R05 PS-068-01.R04 refuses secrets, bad and reused addresses; underpaid and pre-request payments never confirm', async () => {
    const v = await vault();
    const dealId = await v.deal();
    const code = async (address: string) => {
      const r = await v.request(await v.deal(), address);
      return r.ok ? 'ok' : r.error.code;
    };
    expect(await code('e'.repeat(64))).toBe('COMMERCE_CRYPTO_SECRET_REJECTED');
    expect(await code(`${ADDR.slice(0, -1)}p`)).toBe('COMMERCE_CRYPTO_ADDRESS_INVALID');
    const req = created(await v.request(dealId));
    expect(await code(ADDR.toUpperCase())).toBe('COMMERCE_CRYPTO_ADDRESS_REUSED');
    expect(isValidReceivingAddress('bitcoin-mainnet', '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa')).toBe(true);
    expect(isValidReceivingAddress('bitcoin-mainnet', 'bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0')).toBe(true);
    expect(isValidReceivingAddress('ethereum-mainnet', '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48')).toBe(true);
    expect(isValidReceivingAddress('ethereum-mainnet', '0xa0B86991c6218b36c1d19D4a2e9Eb0cE3606eB48')).toBe(false);

    const early = await v.claim(dealId, req.requestId);
    v.chain.mined = 100;
    await v.driver.tick();
    await v.k.drainOutbox();
    expect(await v.readClaim(early)).toMatchObject({ status: 'failed', failureReason: 'before_request' });
    expect((await v.view(req.requestId)).request.status).toBe('open');

    // Without a payer-side method rule a claim names no request; it still finds the obligation's one.
    const short = await v.claim(dealId, req.requestId, false);
    v.chain.mined = 101;
    v.chain.tip = 101;
    v.chain.paid = 121_000;
    await v.driver.tick();
    await v.k.drainOutbox();
    expect(await v.readClaim(short)).toMatchObject({ status: 'failed', failureReason: 'underpaid' });
    const after = await v.view(req.requestId);
    expect(after.request).toMatchObject({ status: 'open', coveredAmount: { amount: '0' } });
    expect(after.observations.find((o) => o.claimId === short)).toMatchObject({ status: 'mismatched', receivedAmount: { amount: '121000' } });
    expect(v.emitted()).toEqual(['commerce.payment.failed', 'commerce.payment.failed']);
  });
});

describe('F09.S01.M03 crypto method rule', () => {
  it('PS-068-04.R06 rejects a secret-looking transaction id and invalid or out-of-request input before anything is stored', async () => {
    const v = await vault({ payer: true });
    const dealId = await v.deal();
    expect((await v.pay(dealId, 'e'.repeat(64))).rejected).toBe('COMMERCE_CRYPTO_REQUEST_NOT_OPEN');
    await v.peerRequest(dealId);
    for (const secret of [`0x${'a'.repeat(64)}`, `K${'1'.repeat(51)}`, `xprv${'9'.repeat(60)}`]) {
      expect((await v.pay(dealId, secret)).rejected).toBe('COMMERCE_CRYPTO_SECRET_REJECTED');
    }
    expect((await v.pay(dealId, 'not-a-txid')).rejected).toBe('COMMERCE_CRYPTO_TXID_INVALID');
    expect((await v.pay(dealId, TXID, { amount: '125001' })).rejected).toBe('COMMERCE_CRYPTO_REQUEST_NOT_OPEN');
  });

  it('PS-068-04.R06 holds an unseen txid, releases it once the verifier finds it, and refuses its reuse', async () => {
    const v = await vault({ payer: true });
    const dealId = await v.deal();
    await v.peerRequest(dealId);
    const unseen = await v.pay(dealId, 'd'.repeat(64));
    const real = await v.pay(dealId, TXID);
    expect([unseen.sendHold, real.sendHold]).toEqual(['txid_lookup_pending', 'txid_lookup_pending']);

    const tick = await v.driver.tick();
    expect(tick.ok && tick.value.skipped).toEqual([{ claimId: unseen.claimId, reason: 'txid_lookup_pending' }]);
    expect((await v.readClaim(unseen.claimId)).claimCid).toBeUndefined();
    const released = await v.readClaim(real.claimId);
    expect(released.sendHold).toBeUndefined();
    expect(released.claimCid).toBeDefined();
    expect((await v.pay(dealId, TXID)).rejected).toBe('COMMERCE_CRYPTO_TX_REUSED');
  });

  it('CTR-ERR-001:ERR-4 answers NOT_FOUND to a principal that is not a party of the deal, whatever revision it guesses', async () => {
    const v = await vault({ payer: true });
    const dealId = await v.deal({ parties: [{ did: testDid('stranger-a'), role: 'payer' }, { did: testDid('stranger-b'), role: 'payee' }] });
    const refused = { ok: false, error: { code: 'NOT_FOUND' } };
    expect(await v.cmd('commerce.deal.cancel', { dealId, expectedRevision: 99, mode: 'unilateral', reason: 'context_voided' })).toMatchObject(refused);
    expect(await v.cmd('commerce.payment.claim', { dealId, obligationId: 'o1', method: 'cash', amount: { amount: '125000', currency: 'BTC' } })).toMatchObject(refused);
  });

  it('PS-068-04.R06 never signs a held claim once its deal is frozen', async () => {
    const v = await vault({ payer: true });
    const dealId = await v.deal();
    await v.peerRequest(dealId);
    const held = await v.pay(dealId, TXID);
    await v.freeze(dealId);
    const tick = await v.driver.tick();
    expect(tick.ok && tick.value.applied).toBe(0);
    expect(await v.readClaim(held.claimId)).toMatchObject({ sendHold: 'txid_lookup_pending' });
  });

  it('PS-068-04.R06 without a verifier refuses the claim until the payer attests the value is a transaction id', async () => {
    const v = await vault({ payer: true, verifier: false });
    const dealId = await v.deal();
    await v.peerRequest(dealId);
    expect((await v.pay(dealId, TXID)).rejected).toBe('COMMERCE_CLAIM_METHOD_RULE');
    const sent = await v.pay(dealId, TXID, { txidAttested: true });
    expect(sent.rejected).toBeUndefined();
    expect((await v.readClaim(sent.claimId)).claimCid).toBeDefined();
  });
});

describe('F09.S01.M03 verifier configure, observation refresh, get_for_claim and diagnostics', () => {
  async function liveVault(opts: { readonly withVerifier?: boolean; readonly consent?: boolean } = {}) {
    const k = createTestKernel();
    const payee = testDid('z6MkPayeeLive');
    const actor: Actor = { kind: 'user', id: payee, roles: ['member'] };
    const payload: CurrencySnapshotPayload = {
      schema: 'classrup.commerce.currency_snapshot/v1', version: '2026-11-01', sourceUrl: 'https://example.test/c.json',
      assets: [{ name: 'Bitcoin', ...BTC }],
    };
    const key = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
    const signer = didFromPublicKey(new Uint8Array(await crypto.subtle.exportKey('raw', key.publicKey)));
    const sig = encodeBase64url(new Uint8Array(await crypto.subtle.sign('Ed25519', key.privateKey, currencySnapshotSigningBytes(payload))));
    const currencies = currencyDefinitions({
      localPrincipal: () => payee, vaultId: k.tenantId, configuredChains: ['bitcoin-mainnet'], allowedCurrencies: ['BTC'],
      cryptoEnabled: () => true, snapshot: unwrap(await verifyCurrencySnapshot({ payload, signerDid: signer, signature: sig }, signer)),
    });
    let seq = 0;
    const statementPublisher: StatementPublisherPort = {
      publish: (_tx, req) => {
        const cid = `sha256-${++seq}`;
        const envelope = { v: 1 as const, type: req.type, author: payee, createdAt: k.clock.iso(), seq, prev: null, payload: req.body, cid, sig: 'sig' };
        return ok({ cid, seq, prev: null, ciphertextBytes: 100, envelope });
      },
    };
    const chain = { tip: 100, mined: 101 as number | undefined, blockHash: 'b'.repeat(64), paid: 125_000, consent: opts.consent ?? true, probed: 0 };
    const reply = (body: unknown) => ({ status: 200, body: typeof body === 'string' ? body : JSON.stringify(body) });
    const verifier = createEsploraChainVerifier({
      url: 'https://esplora.test',
      transport: async (req) => {
        const path = req.url.slice('https://esplora.test'.length);
        if (path === '/block-height/0') return reply(GENESIS);
        if (path === '/blocks/tip/hash') return reply(TIP);
        if (path === `/block/${TIP}`) return reply({ id: TIP, height: chain.tip });
        if (path === `/block-height/${chain.mined}`) return reply(chain.blockHash);
        if (path === `/tx/${TXID}`) {
          const status = chain.mined === undefined ? { confirmed: false } : { confirmed: true, block_height: chain.mined, block_hash: chain.blockHash };
          return reply({ txid: TXID, vout: [{ scriptpubkey_address: ADDR, value: chain.paid }], status });
        }
        return { status: 404, body: 'not found' };
      },
    });
    const claims = noncustodialDefinitions({
      localPrincipal: () => payee, vaultId: k.tenantId, statementPublisher,
      contextTerms: { resolveContext: () => ok({ openerDid: payee, ownerDid: payee }), verify: () => ok(undefined) },
    });
    const requests = cryptoRequestDefinitions({
      localPrincipal: () => payee,
      vaultId: k.tenantId,
      statementPublisher,
      claims,
      clock: k.clock,
      consent: { check: () => ({ granted: chain.consent }) },
      ...(opts.withVerifier !== false ? { verifierFor: () => ({ verifier, endpoint: 'https://esplora.test', trust: 'user-endpoint' }) } : {}),
      testEndpoint: async () => {
        chain.probed++;
        return ok({ ok: true });
      },
    });
    k.registry.add(
      ...currencies.all, ...claims.all, ...requests.all,
      defineCommand({ name: 'test.currency.seed', module: 'F09.S03.M01', capability: 'test.currency.seed', idempotent: false, input: z.strictObject({}), handler: (ctx) => currencies.seed(ctx) }),
      defineCommand({
        name: 'test.deal.seed', module: 'F09.S01.M01', capability: 'test.deal.seed', idempotent: false,
        input: z.strictObject({ deal: z.record(z.string(), z.unknown()) }),
        handler: (ctx, input) => ctx.tx.repo(dealRepo).put(String(input.deal['id']), input.deal as unknown as Deal, { expectedRevision: 0 }),
      }),
      defineCommand({
        name: 'test.claim.seed', module: 'F09.S01.M01', capability: 'test.claim.seed', idempotent: false,
        input: z.strictObject({ claim: z.record(z.string(), z.unknown()) }),
        handler: (ctx, input) => {
          const c = input.claim as unknown as PaymentClaim;
          const saved = ctx.tx.repo(paymentClaimRepo).put(c.id, c, { expectedRevision: 0 });
          if (!saved.ok) return saved;
          ctx.emit(paymentClaimedEvent, {
            aggregate: { type: 'commerce.payment_claim', id: c.id }, revision: 1,
            payload: {
              claimId: c.id, dealId: c.dealId, contextRef: c.contextRef, obligationId: c.obligationId, method: 'crypto',
              amount: c.amount, payerId: PAYER, payeeId: payee, parties: [{ did: PAYER, role: 'payer' }, { did: payee, role: 'payee' }],
              ...(c.methodRef ? { methodRef: c.methodRef } : {}),
            },
          });
          return ok(undefined);
        },
      }),
    );
    const cmd = (name: string, input: unknown) => k.cmd(name, input, { actor });
    const ask = (name: string, input: unknown) => k.ask(name, input, { actor });
    val(await cmd('test.currency.seed', {}));
    const dealId = k.ids.next();
    val(await cmd('test.deal.seed', {
      deal: {
        id: dealId, vaultId: k.tenantId, contextRef: { type: 'offer', id: k.ids.next() }, contextCid: 'sha256-ctx',
        parties: [{ did: PAYER, role: 'payer' }, { did: payee, role: 'payee' }], recipients: [{ did: PAYER, mailboxId: 'mb' }],
        openerRole: 'seller', status: 'open', openCaseIds: [], disputeFlag: false, expiresAt: '2026-12-04T10:00:00.000Z',
        obligations: [{ obligationId: 'o1', payerId: PAYER, payeeId: payee, amount: { amount: '125000', currency: 'BTC' }, asset: BTC, purpose: 'goods', allowedMethods: ['crypto'] }],
        dealCid: 'sha256-deal', peerSync: {}, cancelSigners: [], lastActivityAt: k.clock.iso(), revision: 1, createdAt: k.clock.iso(), updatedAt: k.clock.iso(),
      },
    }));
    requests.noteTip('bitcoin-mainnet', 100);
    const req = val<{ requestId: string; requestCid: string }>(await cmd('commerce.crypto_request.create', {
      dealId, obligationId: 'o1', chainId: 'bitcoin-mainnet', asset: 'BTC', address: ADDR, amount: { amount: '125000', currency: 'BTC' },
    }));
    const claimId = k.ids.next();
    val(await cmd('test.claim.seed', {
      claim: {
        id: claimId, vaultId: k.tenantId, dealId, obligationId: 'o1', contextRef: { type: 'offer', id: k.ids.next() }, method: 'crypto',
        amount: { amount: '125000', currency: 'BTC' }, asset: BTC, methodRef: { requestId: req.requestId, requestCid: req.requestCid },
        payerId: PAYER, payeeId: payee, claimedAt: k.clock.iso(), receivedAt: k.clock.iso(), txRef: TXID, status: 'claimed',
        verification: { source: 'self' }, lastProgressAt: k.clock.iso(), seq: 0, forkDetected: false, peerSync: 'peer_accepted', revision: 1,
      },
    }));
    await k.drainOutbox();
    return { k, cmd, ask, chain, claimId, req };
  }

  it('commerce.crypto_verifier.configure enforces HTTPS, chain enablement, quorum, secrets and chain_lookup consent', async () => {
    const v = await liveVault({ consent: false });
    expect(await v.cmd('commerce.crypto_verifier.configure', {
      chainId: 'solana-mainnet',
      endpoints: [{ kind: 'esplora', url: 'https://esplora.test' }],
    })).toMatchObject({ ok: false, error: { code: 'COMMERCE_CRYPTO_CHAIN_DISABLED' } });

    expect(await v.cmd('commerce.crypto_verifier.configure', {
      chainId: 'bitcoin-mainnet',
      endpoints: [{ kind: 'esplora', url: 'http://insecure.test' }],
    })).toMatchObject({ ok: false, error: { code: 'VALIDATION_FAILED' } });

    expect(await v.cmd('commerce.crypto_verifier.configure', {
      chainId: 'bitcoin-mainnet',
      endpoints: [{ kind: 'esplora', url: 'https://esplora.test' }],
      quorum: 2,
    })).toMatchObject({ ok: false, error: { code: 'VALIDATION_FAILED' } });

    // Without consent: never probes endpoint and reports consent: 'missing', ok: false
    const noConsent = val<{ ok: boolean; consent: string }>(await v.cmd('commerce.crypto_verifier.configure', {
      chainId: 'bitcoin-mainnet',
      endpoints: [{ kind: 'esplora', url: 'https://esplora.test' }],
    }));
    expect(noConsent).toMatchObject({ ok: false, consent: 'missing' });
    expect(v.chain.probed).toBe(0);

    // With consent: probes endpoint and reports consent: 'granted', ok: true
    v.chain.consent = true;
    const withConsent = val<{ ok: boolean; consent: string }>(await v.cmd('commerce.crypto_verifier.configure', {
      chainId: 'bitcoin-mainnet',
      endpoints: [{ kind: 'esplora', url: 'https://esplora.test' }],
    }));
    expect(withConsent).toMatchObject({ ok: true, consent: 'granted' });
    expect(v.chain.probed).toBe(1);
  });

  it('commerce.crypto_observation.refresh, get_for_claim, deep-reorg watch, rate limits and diagnostics', async () => {
    // No verifier -> COMMERCE_CRYPTO_NO_VERIFIER
    const noV = await liveVault({ withVerifier: false });
    expect(await noV.cmd('commerce.crypto_observation.refresh', { claimId: noV.claimId }))
      .toMatchObject({ ok: false, error: { code: 'COMMERCE_CRYPTO_NO_VERIFIER' } });

    const v = await liveVault({ withVerifier: true, consent: false });
    // Missing consent -> PRECONDITION_FAILED
    expect(await v.cmd('commerce.crypto_observation.refresh', { claimId: v.claimId }))
      .toMatchObject({ ok: false, error: { code: 'PRECONDITION_FAILED' } });
    // No observation yet -> NOT_FOUND
    expect(await v.ask('commerce.crypto_observation.get_for_claim', { claimId: v.claimId }))
      .toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });

    // Grant consent and advance to 2 confirmations
    v.chain.consent = true;
    v.chain.tip = 102;
    const r1 = val<{ status: string; confirmations: number; label: string }>(
      await v.cmd('commerce.crypto_observation.refresh', { claimId: v.claimId }),
    );
    expect(r1).toMatchObject({ status: 'confirmed', confirmations: 2, label: 'confirmed 2 of 6 per your verifier' });

    const got1 = val<{ observation: ChainObservation; label: string }>(
      await v.ask('commerce.crypto_observation.get_for_claim', { claimId: v.claimId }),
    );
    expect(got1.observation.status).toBe('confirmed');
    expect(got1.label).toBe('confirmed 2 of 6 per your verifier');

    // Finalize at 6 confirmations (tip 106, block 101)
    v.chain.tip = 106;
    const r2 = val<{ status: string; confirmations: number }>(
      await v.cmd('commerce.crypto_observation.refresh', { claimId: v.claimId }),
    );
    expect(r2).toMatchObject({ status: 'final', confirmations: 6 });

    // Deep-reorg watch within 100 blocks: block replaced -> keeps status final and raises deepReorgAlert
    v.chain.tip = 140;
    v.chain.blockHash = 'f'.repeat(64);
    const r3 = val<{ status: string; label: string }>(
      await v.cmd('commerce.crypto_observation.refresh', { claimId: v.claimId }),
    );
    expect(r3).toMatchObject({ status: 'final', label: 'deep-reorg alert' });

    const gotFinal = val<{ observation: ChainObservation; label: string; deepReorgAlert?: string }>(
      await v.ask('commerce.crypto_observation.get_for_claim', { claimId: v.claimId }),
    );
    expect(gotFinal.observation.status).toBe('final');
    expect(gotFinal.deepReorgAlert).toBeDefined();

    // 4th manual refresh within the same minute -> RATE_LIMITED (V10)
    expect(await v.cmd('commerce.crypto_observation.refresh', { claimId: v.claimId }))
      .toMatchObject({ ok: false, error: { code: 'RATE_LIMITED' } });

    const diag = val<{ polls: number; disagreements: number; reorgs: number; deepReorgAlerts: number; mismatches: number; budgetUsed: number; budgetPaused: number }>(
      await v.ask('commerce.crypto_observation.diagnostics', {}),
    );
    expect(diag.polls).toBe(3);
    expect(diag.deepReorgAlerts).toBe(1);
    expect(diag.budgetUsed).toBe(3);
    expect(diag.budgetPaused).toBe(0);
  });
});
