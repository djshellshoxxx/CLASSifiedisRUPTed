// A statement is authorized by its author, so only the author's key may sign it. Each path the app imports refuses a
// foreign signer, while what the app signs itself still verifies after a restart and a backup restore.
import { expect, it } from 'vitest';
import { createTestKernel } from '../../packages/kernel/src/testing/index.ts';
import { sha256Hex, type AnyDefinition } from '../../packages/kernel/src/index.ts';
import { didFromPublicKey, type UnlockedIdentity } from '../../packages/identity/src/index.ts';
import { canonicalizeBytes, encodeBase64url } from '../../packages/security/src/index.ts';
import { signEnvelope, strictCanonicalJson, verifyEnvelope } from '../../packages/federation/src/index.ts';
import { bazaarDefinitions, offerRepo, pricingStatementRepo } from '../../packages/bazaar/src/index.ts';
import { discoveryDefinitions } from '../../packages/discovery/src/index.ts';
import { statementBodyCid, verifyStatementSignature, type StoredStatementEnvelope } from '../../packages/commerce/src/index.ts';
import { WANT_TYPE } from '../../packages/mutiny/src/index.ts';
import { createBarterRuntime } from '../../apps/pwa/src/barter-runtime.ts';
import { createMarketRuntime } from '../../apps/pwa/src/market-runtime.ts';
import { marketBackupCodecs } from '../../apps/pwa/src/market-backup.ts';
import { outboundRepo } from '../../apps/pwa/src/market-statements.ts';

async function realIdentity(): Promise<UnlockedIdentity> {
  const pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair;
  return {
    principal: didFromPublicKey(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))),
    sign: async (bytes: Uint8Array) => new Uint8Array(await crypto.subtle.sign('Ed25519', pair.privateKey, bytes.slice())),
    lock() {},
  };
}

/** The offers-and-payments envelope, naming `author` but signed with another person's key. */
async function forged(author: string, signer: UnlockedIdentity, type: string, payload: unknown): Promise<StoredStatementEnvelope> {
  const body = { v: 1 as const, type, author, createdAt: new Date().toISOString(), seq: 1, prev: null, payload, ext: { signerKey: signer.principal } };
  const cid = statementBodyCid(body);
  return { ...body, cid, sig: encodeBase64url(await signer.sign(canonicalizeBytes({ ...body, cid }))) };
}

/** The listing and barter envelope, naming `author` but signed with another person's key. */
async function forgedPublic(author: string, signer: UnlockedIdentity, type: string, payload: unknown) {
  const body = { v: 1, type, author, createdAt: new Date().toISOString(), seq: 1, prev: null, payload, ext: { signerKey: signer.principal } };
  const cid = `sha256-${await sha256Hex(strictCanonicalJson(body))}`;
  return { ...body, cid, sig: encodeBase64url(await signer.sign(new TextEncoder().encode(strictCanonicalJson({ ...body, cid })))) };
}

function vault(identity: UnlockedIdentity, seed: number, definitions: readonly AnyDefinition[], storageOf?: ReturnType<typeof createTestKernel>) {
  const k = storageOf ?? createTestKernel({ seed, start: Date.now() });
  k.registry.add(...definitions);
  const opts = { actor: { kind: 'user' as const, id: identity.principal, roles: ['member'] }, tenantId: identity.principal };
  return {
    k,
    async run<T = Record<string, unknown>>(name: string, input: unknown): Promise<T> {
      const result = await k.cmd(name, input, opts);
      if (!result.ok) throw new Error(`${name}: ${result.error.code}`);
      return result.value.value as T;
    },
    code: async (name: string, input: unknown) => { const result = await k.cmd(name, input, opts); return result.ok ? 'OK' : result.error.code; },
    async ask<T>(name: string, input: unknown): Promise<T> {
      const result = await k.ask(name, input, opts);
      if (!result.ok) throw new Error(`${name}: ${result.error.code}`);
      return result.value.value as T;
    },
    rows: <T>(type: string) => k.storage.read((tx) => tx.records.query<T>({ tenant: identity.principal, type, filters: [], orderSlot: 0, dir: 'asc', limit: 100 })),
  };
}

const definitionsFor = async (identity: UnlockedIdentity, categoryId: string) => [
  ...bazaarDefinitions({ categoryAllowed: (id) => id === categoryId,
    signProjection: async (type, payload, seq, prev) => ({ ...await signEnvelope(identity, { type, payload, seq, prev, createdAt: new Date().toISOString() }) }),
    verifyProjection: (envelope) => verifyEnvelope(envelope) }).all,
  ...discoveryDefinitions({ verifyEnvelope: (envelope) => verifyEnvelope(envelope) }).all,
  ...(await createMarketRuntime({ principal: identity.principal, identity }, () => false)).definitions,
];

it('refuses a foreign signer on imported market statements and keeps the app\'s own valid across restart and restore', async () => {
  const [seller, buyer] = [await realIdentity(), await realIdentity()];
  // Listing ids are publisher-chosen. This peer sorts before the seller, so a lookup by listingId alone would pick it.
  let shadow = await realIdentity();
  while (shadow.principal > seller.principal) shadow = await realIdentity();
  const categoryId = createTestKernel({ seed: 9, start: Date.now() }).ids.next();
  const s = vault(seller, 1, await definitionsFor(seller, categoryId));
  const b = vault(buyer, 2, await definitionsFor(buyer, categoryId));
  await s.run('market.pwa.prepare', {});
  await b.run('market.pwa.prepare', {});

  const listingId = s.k.ids.next();
  await s.run('bazaar.listing.create', { listingId, kind: 'sell', title: 'City bicycle', description: 'A well kept city bicycle', categoryId,
    condition: 'good', regionCell: 'c2b2', value: { amount: '5000', currency: 'CAD' } });
  const published = await s.run<{ envelope: { cid: string; payload: Record<string, unknown> } }>('bazaar.listing.publish', { listingId, expectedRevision: 1 });
  const lookalike = await signEnvelope(shadow, { type: 'classrup.bazaar.listing/v1', seq: 1, prev: null, createdAt: new Date().toISOString(),
    payload: { ...published.envelope.payload, ownerId: shadow.principal, title: 'Lookalike' } });

  // Peer listings: a listing naming the seller but signed by someone else is not retained.
  expect(await b.code('discovery.listing.retain', { envelope: await forgedPublic(seller.principal, shadow, 'classrup.bazaar.listing/v1', published.envelope.payload) }))
    .toBe('VALIDATION_FAILED');
  await b.run('discovery.listing.retain', { envelope: lookalike });
  await b.run('discovery.listing.retain', { envelope: published.envelope });
  await b.run('bazaar.offer.make', { listingId, listingCid: published.envelope.cid, amount: { amount: '4500', currency: 'CAD' } });

  type Overview = { offers: { title: string; data: { sellerId: string } }[]; statements: { envelope: StoredStatementEnvelope }[] };
  const view = await b.ask<Overview>('market.pwa.overview', {});
  expect(view.offers.map((offer) => [offer.title, offer.data.sellerId])).toEqual([['City bicycle', seller.principal]]);
  const sent = view.statements[0]!.envelope;
  expect(verifyStatementSignature(sent)).toBe(true);

  // Offers, negotiation and payments: the seller's vault refuses statements in the buyer's name.
  const fake = await forged(buyer.principal, shadow, sent.type, sent.payload);
  expect(verifyStatementSignature(fake)).toBe(false);
  for (const command of ['bazaar.offer.receive', 'bazaar.negotiation.receive']) {
    expect(await s.run(command, { envelope: fake })).toEqual({ accepted: false, quarantineReason: 'signature_invalid' });
  }
  expect(await s.run('commerce.statement.ingest', { envelope: await forged(buyer.principal, shadow, 'classrup.commerce.payment_claim/v1', {}) }))
    .toMatchObject({ outcome: 'quarantined' });
  expect((await s.rows(offerRepo.type))).toHaveLength(0);
  expect(await s.run('bazaar.offer.receive', { envelope: sent })).toMatchObject({ accepted: true, status: 'made' });

  // Restart over the same storage, then the checks a backup restore runs on the stored statements.
  const restarted = createTestKernel({ seed: 3, start: Date.now() });
  Object.assign(restarted.storage, b.k.storage);
  const again = vault(buyer, 3, await definitionsFor(buyer, categoryId), restarted);
  await again.run('market.pwa.prepare', {});
  expect(verifyStatementSignature((await again.ask<Overview>('market.pwa.overview', {})).statements[0]!.envelope)).toBe(true);
  for (const [owner, repo] of [[b, outboundRepo], [s, pricingStatementRepo]] as const) {
    const codec = marketBackupCodecs.find((item) => item.type === repo.type)!;
    const [row] = await owner.rows<{ envelope: StoredStatementEnvelope }>(repo.type);
    await expect(codec.validate!(row!.data)).resolves.toBeUndefined();
    await expect(codec.validate!({ ...row!.data, envelope: fake })).rejects.toThrow('Invalid signature');
  }
});

it('refuses a barter want signed by someone other than its author', async () => {
  const [me, peer, other] = [await realIdentity(), await realIdentity(), await realIdentity()];
  const runtime = createBarterRuntime({ principal: me.principal, identity: me } as Parameters<typeof createBarterRuntime>[0]);
  const v = vault(me, 4, runtime.definitions);
  const want = { offeringListingCid: `sha256-${'a'.repeat(64)}`, requestedListingCid: `sha256-${'b'.repeat(64)}`, expiresAt: new Date(Date.now() + 86_400_000).toISOString() };
  expect(await v.code('mutiny.want.retain', { envelope: await forgedPublic(peer.principal, other, WANT_TYPE, want) })).toBe('VALIDATION_FAILED');
  const genuine = await signEnvelope(peer, { type: WANT_TYPE, payload: want, seq: 1, prev: null, createdAt: new Date().toISOString() });
  expect(await v.code('mutiny.want.retain', { envelope: genuine })).toBe('OK');
});
