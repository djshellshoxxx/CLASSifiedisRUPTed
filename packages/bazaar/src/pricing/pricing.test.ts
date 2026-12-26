// Two-vault flows for F01.S04.M01/M02 over the real consent core and noncustodial DealPort. Transport is a test double.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { appError, canonicalJson, defineCommand, err, ok, unwrap, z } from '@classrup/kernel';
import { createTestKernel } from '@classrup/kernel/testing';
import {
  currencyDefinitions, currencySnapshotSigningBytes, dealCompletedEvent, dealLiveUntil, dealRepo, deriveDealId, noncustodialDefinitions, verifyCurrencySnapshot,
  type CurrencySnapshotPayload, type StatementPublisherPort, type StoredStatementEnvelope,
} from '@classrup/commerce';
import { consent } from '@classrup/comms';
import { decodeBase64url, didFromPublicKey, ed25519GetPublicKey, ed25519Sign, ed25519VerifyStrict, encodeBase64url, publicKeyFromDid } from '@classrup/security';
import { bazaarDefinitions } from '../listings/index.ts';
import {
  consentPortFrom, createOfferContextTerms, offerConsentSubject, offerConsentWording, offerDefinitions, offerRepo, offerSchema,
  type ListingView, type Offer,
} from './offers/index.ts';
import { negotiationConsentSubject, negotiationConsentWording, negotiationDefinitions, negotiationTerms, type Negotiation } from './negotiation/index.ts';

const TEXT_HASH = 'a'.repeat(64);
const bytes = (value: unknown) => new TextEncoder().encode(canonicalJson(value));
const digest = (value: unknown) => `sha256-${createHash('sha256').update(canonicalJson(value)).digest('hex')}`;

function identity(seed: number) {
  const key = new Uint8Array(32).fill(seed);
  return { did: didFromPublicKey(ed25519GetPublicKey(key)), sign: (data: Uint8Array) => ed25519Sign(data, key) };
}
function envelope(who: ReturnType<typeof identity>, type: string, payload: unknown, seq: number, prev: string | null, createdAt: string): StoredStatementEnvelope {
  const body = { v: 1 as const, type, author: who.did, createdAt, seq, prev, payload };
  const cid = digest(body);
  return { ...body, cid, sig: encodeBase64url(who.sign(bytes({ ...body, cid }))) };
}
async function verify(input: unknown) {
  const value = input as StoredStatementEnvelope;
  const { sig, cid, ...body } = value;
  if (digest(body) !== cid || !ed25519VerifyStrict(decodeBase64url(sig), bytes({ ...body, cid }), publicKeyFromDid(value.author))) throw new Error('bad signature');
  return { author: value.author, type: value.type, payload: value.payload, cid, seq: value.seq, prev: value.prev };
}

async function currencySnapshot() {
  const payload: CurrencySnapshotPayload = { schema: 'classrup.commerce.currency_snapshot/v1', version: '2026-11-01',
    sourceUrl: 'https://example.test/currencies.json', assets: [{ code: 'EUR', kind: 'fiat', name: 'Euro', decimals: 2 }] };
  const issuer = identity(9);
  const signature = encodeBase64url(issuer.sign(currencySnapshotSigningBytes(payload)));
  return unwrap(await verifyCurrencySnapshot({ payload, signerDid: issuer.did, signature }, issuer.did));
}

interface World { view?: ListingView }

async function vault(seed: number, world: World) {
  const who = identity(seed);
  const k = createTestKernel({ seed });
  const actor = { kind: 'user' as const, id: who.did, roles: ['member'] };
  const sent: StoredStatementEnvelope[] = [];
  const faults = { deal: false };
  const blocked = new Set<string>();
  let seq = 0;
  const publisher: StatementPublisherPort = {
    publish(_tx, request) {
      const signed = envelope(who, request.type, request.body, ++seq, null, k.clock.iso());
      sent.push(signed);
      return ok({ cid: signed.cid, seq, prev: null, ciphertextBytes: 1, envelope: signed });
    },
  };
  const terms = createOfferContextTerms();
  const commerce = noncustodialDefinitions({ localPrincipal: () => who.did, vaultId: k.tenantId, statementPublisher: publisher, contextTerms: terms.port });
  const consentDefs = consent.consentDefinitions({
    localPrincipal: () => who.did,
    signer: { principal: who.did, sign: async (data) => new Uint8Array(who.sign(data)), lock() {} },
    wording: [offerConsentWording(TEXT_HASH), negotiationConsentWording(TEXT_HASH)],
    subject: (tx, type, ref, revision) => (type === 'bazaar_offer' ? offerConsentSubject(tx, ref, revision) : negotiationConsentSubject(tx, ref, revision)),
  });
  const listings = bazaarDefinitions({ categoryAllowed: () => true,
    signProjection: async (type, payload, sequence, prev) => ({ ...envelope(who, type, payload, sequence, prev, k.clock.iso()) }),
    verifyProjection: verify });
  const ports = {
    localPrincipal: () => who.did, publisher, verifyStatement: verify, contextTerms: terms,
    conflicts: { isFrozen: () => ok({ frozen: false }) }, blocks: { isBlockedEither: (a: string, b: string) => blocked.has(a) || blocked.has(b) },
    maxAmount: (currency: string) => (currency === 'EUR' ? 10n ** 12n : undefined),
    sellTerms: () => ({ acceptedCurrencies: ['EUR'], minOffer: { amount: '3500', currency: 'EUR' }, negotiable: true, paymentMethods: ['cash' as const] }),
    listingView: () => world.view,
    ownMailboxes: () => [{ relayId: 'relay.example', mailboxId: `mailbox-${seed}` }],
    deals: {
      open: (...args: Parameters<typeof commerce.dealPort.open>) => (faults.deal ? err(appError('DEPENDENCY_UNAVAILABLE')) : commerce.dealPort.open(...args)),
      cancel: commerce.dealPort.cancel,
      liveUntil: (ctx: Parameters<typeof commerce.dealPort.open>[0], dealId: string) => dealLiveUntil(ctx.tx, dealId, ctx.clock.now()),
    },
    consent: consentPortFrom(consentDefs), consentTextHash: () => TEXT_HASH,
  };
  const offers = offerDefinitions(ports);
  const negotiation = negotiationDefinitions({ ...ports, closeRootOffer: offers.closeAsCountered });
  const currencies = currencyDefinitions({ localPrincipal: () => who.did, snapshot: await currencySnapshot(), vaultId: k.tenantId,
    configuredChains: [], allowedCurrencies: ['EUR'], cryptoEnabled: () => false });
  const seedCurrencies = defineCommand({ name: 'test.currency.seed', module: 'F09.S03.M01', capability: 'test.currency.seed', idempotent: true,
    input: z.strictObject({}), handler: (ctx) => currencies.seed(ctx) });
  // Stands in for noncustodial payments settling the Deal, and for the DealPort asking whether a round binds.
  const completeDeal = defineCommand({ name: 'test.deal.complete', module: 'F09.S01.M01', capability: 'test.deal.complete', idempotent: true,
    input: z.strictObject({ dealId: z.string() }), handler(ctx, { dealId }) {
      const deal = ctx.tx.repo(dealRepo).get(dealId)!.data;
      ctx.emit(dealCompletedEvent, { aggregate: { type: 'commerce.deal', id: dealId }, revision: deal.revision, payload: { dealId,
        contextRef: deal.contextRef, contextId: dealId, completionCid: digest(dealId), parties: deal.parties, completedAt: ctx.clock.iso() } });
      return ok({});
    } });
  const roundTerms = defineCommand({ name: 'test.round.terms', module: 'F01.S04.M02', capability: 'test.round.terms', idempotent: true,
    input: z.strictObject({ rootOfferId: z.string(), roundCid: z.string() }),
    handler: (ctx, input) => ok({ agreeable: negotiationTerms.terms(ctx.tx, input.rootOfferId, input.roundCid)?.agreeable ?? false }) });
  // Stands in for a dispute case: the Deal then outlives the first lease of its sale hold.
  const disputeDeal = defineCommand({ name: 'test.deal.dispute', module: 'F09.S01.M01', capability: 'test.deal.dispute', idempotent: true,
    input: z.strictObject({ dealId: z.string() }), handler(ctx, { dealId }) {
      const row = ctx.tx.repo(dealRepo).get(dealId)!;
      return ctx.tx.repo(dealRepo).put(dealId, { ...row.data, status: 'disputed', revision: row.revision + 1 }, { expectedRevision: row.revision });
    } });
  k.registry.add(...listings.all, ...consentDefs.all, ...offers.all, ...negotiation.all, seedCurrencies, completeDeal, disputeDeal, roundTerms);
  unwrap(await k.cmd('test.currency.seed', {}, { actor }));

  async function run<T = Record<string, unknown>>(name: string, input: unknown): Promise<T> {
    const result = await k.cmd(name, input, { actor });
    if (!result.ok) throw new Error(`${name}: ${result.error.code} ${JSON.stringify(result.error.params)} ${JSON.stringify(result.error.fields ?? [])}`);
    await k.drainOutbox();
    return result.value.value as T;
  }
  const code = async (name: string, input: unknown) => { const result = await k.cmd(name, input, { actor }); return result.ok ? 'OK' : result.error.code; };
  const read = <T>(type: string, id: string) => k.storage.read((tx) => tx.records.get(k.tenantId, type, id)) as Promise<{ revision: number; data: T } | undefined>;
  let delivered = 0;
  /** Hands every undelivered statement of `from` to this vault. */
  async function receive(from: { sent: StoredStatementEnvelope[] }, cursor = delivered) {
    for (const message of from.sent.slice(cursor)) {
      if (message.type === 'classrup.comms.consent/v1') await run('comms.consent.accept', { statement: message.payload, provenance: {} });
      else if (/bazaar\.offer/.test(message.type)) await run('bazaar.offer.receive', { envelope: message });
      else if (/bazaar\.negotiation_/.test(message.type)) await run('bazaar.negotiation.receive', { envelope: message });
    }
    delivered = from.sent.length;
  }
  return { who, k, actor, sent, faults, blocked, run, code, read, receive, offer: (id: string) => read<Offer>(offerRepo.type, id), chain: (id: string) => read<Negotiation>('bazaar.negotiation', id) };
}

async function market() {
  const world: World = {};
  const seller = await vault(1, world);
  const buyer = await vault(2, world);
  const listingId = seller.k.ids.next();
  await seller.run('bazaar.listing.create', { listingId, kind: 'sell', title: 'City bicycle', description: 'A well kept city bicycle', categoryId: seller.k.ids.next(),
    condition: 'good', regionCell: 'c2b2', value: { amount: '5000', currency: 'EUR' } });
  async function publish(expectedRevision: number) {
    const out = await seller.run<{ envelope: StoredStatementEnvelope }>('bazaar.listing.publish', { listingId, expectedRevision });
    const projection = out.envelope.payload as { revision: number; categoryId: string; condition: string; value: { amount: string; currency: string }; expiresAt: string };
    world.view = { sellerId: seller.who.did, listingCid: out.envelope.cid, revision: projection.revision, kind: 'sell', categoryId: projection.categoryId,
      condition: projection.condition, value: projection.value, acceptedCurrencies: ['EUR'], negotiable: true, paymentMethods: ['cash'], inStock: true,
      expiresAt: projection.expiresAt, tombstoned: false, mailboxes: [{ relayId: 'relay.example', mailboxId: 'mailbox-1' }] };
  }
  await publish(1);
  const makeInput = (amount: string) => ({ listingId, listingCid: world.view!.listingCid, amount: { amount, currency: 'EUR' } });
  return { world, seller, buyer, listingId, publish, makeInput };
}

const holds = (v: Awaited<ReturnType<typeof vault>>) => v.k.events.filter((event) => event.type === 'bazaar.inventory.changed').length;

describe('purchase offers', () => {
  it('TEST-PS-011-09.T04/T05: acceptance is atomic, reserves the item, converges both vaults and supersedes other offers', async () => {
    const { world, seller, buyer, makeInput } = await market();
    const rival = await vault(3, world);
    const first = await buyer.run<{ offerId: string }>('bazaar.offer.make', makeInput('4500'));
    const second = await rival.run<{ offerId: string }>('bazaar.offer.make', makeInput('4600'));
    await seller.receive(buyer, 0);
    await seller.receive(rival, 0);
    const accept = { offerId: first.offerId, expectedRevision: 1, readConfirmed: true };

    seller.faults.deal = true;
    expect(await seller.code('bazaar.offer.accept', accept)).toBe('DEPENDENCY_UNAVAILABLE');
    expect((await seller.offer(first.offerId))?.data.status).toBe('made');
    expect(holds(seller)).toBe(0);
    seller.faults.deal = false;

    const accepted = await seller.run<{ dealId: string }>('bazaar.offer.accept', accept);
    const mine = (await seller.offer(first.offerId))!.data;
    expect(accepted.dealId).toBe(deriveDealId({ type: 'offer', id: first.offerId }, mine.offerCid));
    expect(await seller.read(dealRepo.type, accepted.dealId)).toBeDefined();
    expect(holds(seller)).toBe(1);
    expect((await seller.offer(second.offerId))?.data).toMatchObject({ status: 'expired', decisionReason: 'superseded' });
    expect(await seller.code('bazaar.offer.accept', { offerId: second.offerId, expectedRevision: 1, readConfirmed: true })).toBe('CONFLICT_STATE');

    await buyer.receive(seller, 0);
    expect((await buyer.offer(first.offerId))?.data).toMatchObject({ status: 'accepted', dealId: accepted.dealId });
    await rival.run('bazaar.offer.receive', { envelope: seller.sent.find((s) => s.type === 'classrup.bazaar.offer_decision/v1') });
    expect((await rival.offer(second.offerId))?.data).toMatchObject({ status: 'expired', decisionReason: 'superseded' });
  });

  it('PS-008-03.R05: a completed Deal converts the sale hold, so the sold item cannot be offered on after the hold would lapse', async () => {
    const { world, seller, buyer, listingId, makeInput } = await market();
    const rival = await vault(3, world);
    const made = await buyer.run<{ offerId: string }>('bazaar.offer.make', makeInput('4500'));
    await seller.receive(buyer);
    const accepted = await seller.run<{ dealId: string; holdId: string }>('bazaar.offer.accept', { offerId: made.offerId, expectedRevision: 1, readConfirmed: true });
    await seller.run('test.deal.complete', { dealId: accepted.dealId });
    expect((await seller.read('bazaar.inventory_hold', accepted.holdId))?.data).toMatchObject({ state: 'converted' });
    expect((await seller.read('bazaar.listing', listingId))?.data).toMatchObject({ onHand: 0 });
    seller.k.clock.advance(8 * 86_400_000);
    rival.k.clock.advance(8 * 86_400_000);
    await rival.run('bazaar.offer.make', makeInput('4600'));
    expect(await seller.code('bazaar.offer.receive', { envelope: rival.sent[0] })).toBe('VALIDATION_FAILED');
    // CTR-CAP-001:CAP-8: the refusal is on record with its reason.
    const refused = await seller.k.storage.read((tx) => tx.records.listTypes(seller.k.tenantId, 100).find((entry) => entry.type === 'bazaar.intake_quarantine')?.count);
    expect(refused).toBe(1);
  });

  it('PS-008-03.R05: the sweep renews a sale hold only while its Deal lives, and never touches a converted one', async () => {
    const { seller, buyer, makeInput } = await market();
    const made = await buyer.run<{ offerId: string }>('bazaar.offer.make', makeInput('4500'));
    await seller.receive(buyer);
    // CTR-EVT-001:EVT-9: an event caused by the buyer's verified statement is federated and carries its signature.
    expect(seller.k.events.find((event) => event.type === 'bazaar.offer.made')).toMatchObject({
      actor: { kind: 'federated', id: buyer.who.did }, provenance: { sig: buyer.sent[0]!.sig } });
    // CTR-IDM-001:IDM-2
    const stale = await seller.k.cmd('bazaar.offer.accept', { offerId: made.offerId, expectedRevision: 9, readConfirmed: true }, { actor: seller.actor });
    expect(!stale.ok && stale.error.params).toMatchObject({ currentRevision: 1 });
    const accepted = await seller.run<{ dealId: string; holdId: string }>('bazaar.offer.accept', { offerId: made.offerId, expectedRevision: 1, readConfirmed: true });
    const hold = async () => (await seller.read<{ state: string; expiresAt: string }>('bazaar.inventory_hold', accepted.holdId))!.data;
    const first = await hold();

    seller.k.clock.advance(6.5 * 86_400_000);
    await seller.run('bazaar.offer.sweep', {});
    // An open Deal ends with its hold, so there is nothing to extend.
    expect(await hold()).toEqual(first);
    await seller.run('test.deal.dispute', { dealId: accepted.dealId });
    expect(await seller.run('bazaar.offer.sweep', {})).toMatchObject({ renewed: 1 });
    const renewed = await hold();
    expect(Date.parse(renewed.expiresAt)).toBe(seller.k.clock.now() + 7 * 86_400_000);

    await seller.run('test.deal.complete', { dealId: accepted.dealId });
    seller.k.clock.advance(30 * 86_400_000);
    await seller.run('bazaar.offer.sweep', {});
    expect(await hold()).toEqual({ ...renewed, state: 'converted' });
  });

  it('DIV-06: an offer record takes a did:key or a deletion pseudonym, and no malformed DID', () => {
    for (const [value, ok_] of [[identity(1).did, true], ['deleted-buyer-1', true], ['pseudonym:del-1', true], ['did:key:abc', false], ['did:web:example.org', false]] as const) {
      expect(offerSchema.shape.buyerId.safeParse(value).success, value).toBe(ok_);
    }
  });

  it('TEST-PS-011-09.T07 (PS-011-04.R03): a material listing change blocks acceptance until the buyer reconfirms', async () => {
    const { seller, buyer, listingId, publish, makeInput } = await market();
    const made = await buyer.run<{ offerId: string }>('bazaar.offer.make', makeInput('4500'));
    await seller.receive(buyer);
    const current = (await seller.read<{ categoryId: string }>('bazaar.listing', listingId))!;
    await seller.run('bazaar.listing.edit', { listingId, expectedRevision: current.revision, title: 'City bicycle', description: 'A well kept city bicycle',
      categoryId: current.data.categoryId, condition: 'fair', regionCell: 'c2b2', value: { amount: '5000', currency: 'EUR' } });
    const flagged = (await seller.offer(made.offerId))!;
    expect(flagged.data.listingChangedSinceOffer).toBe(true);
    expect(await seller.code('bazaar.offer.accept', { offerId: made.offerId, expectedRevision: flagged.revision, readConfirmed: true })).toBe('CONFLICT_STATE');

    await publish((await seller.read('bazaar.listing', listingId))!.revision);
    const again = await buyer.run<{ offerId: string }>('bazaar.offer.reconfirm', { offerId: made.offerId, expectedRevision: 1, listingCid: makeInput('1').listingCid });
    await seller.receive(buyer);
    expect((await seller.offer(made.offerId))?.data.status).toBe('withdrawn');
    await seller.run('bazaar.offer.accept', { offerId: again.offerId, expectedRevision: 1, readConfirmed: true });
    expect((await seller.offer(again.offerId))?.data.status).toBe('accepted');
  });

  it('TEST-PS-011-09.T20 (PS-011-02.R04): an offer below the private minimum is hidden and looks unanswered', async () => {
    const { seller, buyer, listingId, makeInput } = await market();
    const made = await buyer.run<{ offerId: string }>('bazaar.offer.make', makeInput('3000'));
    await seller.receive(buyer);
    expect(seller.sent).toHaveLength(0);
    const listed = await seller.k.ask('bazaar.offer.list_for_listing', { listingId, status: 'all' }, { actor: seller.actor });
    expect(listed.ok && listed.value.value).toEqual({ items: [] });
    buyer.k.clock.advance(73 * 3_600_000);
    await buyer.run('bazaar.offer.sweep', {});
    expect((await buyer.offer(made.offerId))?.data).toMatchObject({ status: 'expired', decisionReason: 'timeout' });
  });
});

describe('price negotiation', () => {
  it('TEST-PS-010-09.T24 (PS-010-04.R05): the seller accepts the buyer\'s round and the buyer confirms only with the seller consent', async () => {
    const { seller, buyer, makeInput } = await market();
    const made = await buyer.run<{ offerId: string }>('bazaar.offer.make', makeInput('4000'));
    await seller.receive(buyer);
    const money = (amount: string) => ({ amount, currency: 'EUR' });
    const { negotiationId: id } = await seller.run<{ negotiationId: string }>('bazaar.negotiation.counter', { offerId: made.offerId, amount: money('4800') });
    await buyer.receive(seller);
    await buyer.run('bazaar.negotiation.counter', { negotiationId: id, expectedRevision: 1, amount: money('4400') });
    await seller.receive(buyer);
    const open = (await seller.chain(id))!;
    await seller.run('bazaar.negotiation.accept', { negotiationId: id, expectedRevision: open.revision, roundNo: 2, roundCid: open.data.lastRoundCid,
      listingRevision: open.data.listingRevision, readConfirmed: true });
    await buyer.receive(seller);
    const agreed = (await seller.chain(id))!.data;
    expect((await buyer.chain(id))?.data).toMatchObject({ status: 'accepted', dealId: agreed.dealId, acceptanceConsentCid: agreed.acceptanceConsentCid });
  });

  it('TEST-PS-010-09.T05/T23/T27: counters converge, the buyer accepts and the seller confirms with a hold and Deal', async () => {
    const { world, seller, buyer, makeInput } = await market();
    const made = await buyer.run<{ offerId: string }>('bazaar.offer.make', makeInput('4000'));
    await seller.receive(buyer);
    const money = (amount: string) => ({ amount, currency: 'EUR' });
    const first = await seller.run<{ negotiationId: string }>('bazaar.negotiation.counter', { offerId: made.offerId, amount: money('4800') });
    const id = first.negotiationId;
    expect((await seller.offer(made.offerId))?.data).toMatchObject({ status: 'rejected', decisionReason: 'countered' });
    expect(seller.sent.map((s) => s.type)).toEqual(['classrup.bazaar.negotiation_round/v1']);
    await buyer.receive(seller);
    expect((await buyer.offer(made.offerId))?.data.decisionReason).toBe('countered');
    expect(await buyer.code('bazaar.negotiation.counter', { negotiationId: id, expectedRevision: 1, amount: money('3900') })).toBe('BAZAAR_NEGOTIATION_NOT_CONVERGING');
    await buyer.run('bazaar.negotiation.counter', { negotiationId: id, expectedRevision: 1, amount: money('4400') });
    await seller.receive(buyer);
    await seller.run('bazaar.negotiation.counter', { negotiationId: id, expectedRevision: (await seller.chain(id))!.revision, amount: money('4700') });
    await buyer.receive(seller);

    const open = (await buyer.chain(id))!;
    const onSellerRound = { rootOfferId: made.offerId, roundCid: open.data.lastRoundCid };
    // PS-010-03.R02: the seller's own counter binds nobody until the buyer signs consent to it.
    expect(await buyer.run('test.round.terms', onSellerRound)).toEqual({ agreeable: false });
    expect(await seller.run('test.round.terms', onSellerRound)).toEqual({ agreeable: true });
    const sentAccept = await buyer.run<{ status: string }>('bazaar.negotiation.accept', { negotiationId: id, expectedRevision: open.revision, roundNo: 3,
      roundCid: open.data.lastRoundCid, listingRevision: open.data.listingRevision, readConfirmed: true });
    expect(sentAccept.status).toBe('accept_sent');
    expect(await buyer.run('test.round.terms', onSellerRound)).toEqual({ agreeable: true });
    await seller.receive(buyer);
    const agreed = (await seller.chain(id))!.data;
    expect(agreed).toMatchObject({ status: 'accepted', dealId: deriveDealId({ type: 'offer', id: made.offerId }, open.data.lastRoundCid) });
    expect(holds(seller)).toBe(1);
    expect(await seller.read(dealRepo.type, agreed.dealId!)).toBeDefined();
    await buyer.receive(seller);
    expect((await buyer.chain(id))?.data).toMatchObject({ status: 'accepted', dealId: agreed.dealId });
    // The hold lapses while the Deal is still open and another buyer offers: completing the sale ends that offer.
    const rival = await vault(3, world);
    seller.k.clock.advance(8 * 86_400_000);
    rival.k.clock.advance(8 * 86_400_000);
    const late = await rival.run<{ offerId: string }>('bazaar.offer.make', makeInput('4600'));
    await seller.run('bazaar.offer.receive', { envelope: rival.sent[0] });
    await seller.run('test.deal.complete', { dealId: agreed.dealId });
    expect((await seller.read('bazaar.inventory_hold', agreed.holdId!))?.data).toMatchObject({ state: 'converted' });
    expect((await seller.offer(late.offerId))?.data).toMatchObject({ status: 'expired', decisionReason: 'listing_unavailable' });
  });

  it('refuses already-expired inbound offers, deduplicates offer replay, suppresses blocked receiveConfirm, and filters/paginates negotiation.list_mine', async () => {
    const { world, seller, buyer, listingId, makeInput } = await market();
    const rival = await vault(3, world);

    // 1. Already-expired inbound offer is refused with EXPIRED and emits no offer.made notification.
    const expiredMade = await rival.run<{ offerId: string }>('bazaar.offer.make', { ...makeInput('4200'), expiresInMs: 3_600_000 });
    seller.k.clock.advance(3_600_000);
    const eventsBefore = seller.k.events.length;
    expect(await seller.code('bazaar.offer.receive', { envelope: rival.sent[0] })).toBe('EXPIRED');
    expect(await seller.offer(expiredMade.offerId)).toBeUndefined();
    expect(seller.k.events.length).toBe(eventsBefore);

    // 2. Duplicate valid offer replay is idempotent without duplicating records or events.
    buyer.k.clock.advance(3_600_000);
    const valid = await buyer.run<{ offerId: string }>('bazaar.offer.make', makeInput('4400'));
    const validEnv = buyer.sent.at(-1)!;
    expect(await seller.run('bazaar.offer.receive', { envelope: validEnv })).toMatchObject({ offerId: valid.offerId, accepted: true, status: 'made' });
    const afterFirst = seller.k.events.filter((e) => e.type === 'bazaar.offer.made').length;
    expect(await seller.run('bazaar.offer.receive', { envelope: validEnv })).toEqual({ accepted: false, quarantineReason: 'duplicate' });
    expect(seller.k.events.filter((e) => e.type === 'bazaar.offer.made').length).toBe(afterFirst);

    // 3. negotiation.list_mine filters by status/listingId, paginates cleanly, and hides non-local records;
    //    receiveConfirm silently drops confirmation from a blocked seller.
    const counter = await seller.run<{ negotiationId: string }>('bazaar.negotiation.counter', { offerId: valid.offerId, amount: { amount: '4800', currency: 'EUR' } });
    await buyer.receive(seller);
    const openChain = (await buyer.chain(counter.negotiationId))!;
    await buyer.run('bazaar.negotiation.accept', {
      negotiationId: counter.negotiationId, expectedRevision: openChain.revision, roundNo: 1,
      roundCid: openChain.data.lastRoundCid, listingRevision: openChain.data.listingRevision, readConfirmed: true,
    });
    await seller.receive(buyer);

    // Verify list_mine returns local negotiation with pagination & filter support.
    const listed = await buyer.k.ask('bazaar.negotiation.list_mine', { status: 'accept_sent', listingId, limit: 1 }, { actor: buyer.actor });
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      const page = listed.value.value as { items: Array<{ id: string }>; nextCursor?: string };
      expect(page.items.map((r) => r.id)).toEqual([counter.negotiationId]);
      expect(page.nextCursor).toBeUndefined();
    }
    expect((await buyer.k.ask('bazaar.negotiation.list_mine', { cursor: 'bad-cursor' }, { actor: buyer.actor })).ok).toBe(false);

    // Block seller before delivering seller's confirmation: buyer drops it silently and stays in accept_sent.
    buyer.blocked.add(seller.who.did);
    const confirmEnv = seller.sent.find((s) => s.type === 'classrup.bazaar.negotiation_confirm/v1')!;
    expect(confirmEnv).toBeDefined();
    expect(await buyer.run('bazaar.negotiation.receive', { envelope: confirmEnv })).toEqual({ accepted: false });
    expect((await buyer.chain(counter.negotiationId))?.data.status).toBe('accept_sent');
  });
});
