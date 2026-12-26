import { describe, expect, it } from 'vitest';
import { didFromPublicKey, type UnlockedIdentity } from '@classrup/identity';
import { signEnvelope } from '@classrup/federation';
import {
  admitSignedGraph, admitSignedGraphWithDiagnostics, filterEngineDomainEdges, isEngineCompatibleEdge, isEngineValueMinor, WANT_TYPE,
} from './admission.ts';
import { discoverCycles, type MatchEdge } from './index.ts';
const now = Date.parse('2026-11-09T10:00:00Z');
const old = new Date(now - 3600000).toISOString();
async function identity(): Promise<UnlockedIdentity> {
  const keys = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair;
  return { principal: didFromPublicKey(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey))), sign: async bytes => new Uint8Array(await crypto.subtle.sign('Ed25519', keys.privateKey, bytes.slice())), lock() {} };
}
async function fixture() {
  const a = await identity(); const b = await identity();
  const makeListing = async (owner: UnlockedIdentity, suffix: string) => signEnvelope(owner, { type: 'classrup.bazaar.listing/v1', createdAt: old, seq: 1, prev: null, payload: { listingId: `0192f3a4-0000-7000-8000-${suffix.padStart(12, '0')}`, ownerId: owner.principal, revision: 1, kind: 'sell', title: 'An item', description: 'A legitimate public description', categoryId: '0192f3a4-0000-7000-8000-000000000999', condition: 'good', tags: [], locale: 'en-CA', regionCell: 'c2b2q', barterOptIn: true, availability: 'available', value: { amount: '100', currency: 'CAD' }, expiresAt: new Date(now + 86400000).toISOString() } });
  const la = await makeListing(a, '1'); const lb = await makeListing(b, '2');
  const wa = await signEnvelope(a, { type: WANT_TYPE, createdAt: old, seq: 1, prev: null, payload: { offeringListingCid: la.cid, requestedListingCid: lb.cid, expiresAt: new Date(now + 86400000).toISOString() } });
  const wb = await signEnvelope(b, { type: WANT_TYPE, createdAt: old, seq: 1, prev: null, payload: { offeringListingCid: lb.cid, requestedListingCid: la.cid, expiresAt: new Date(now + 86400000).toISOString() } });
  return { a, b, la, lb, wa, wb, options: { now, localPrincipal: a.principal, optedIn: true, includeUnknownIdentities: true } };
}
describe('signed exact-item alpha graph admission', () => {
  it('feeds actual verified signatures to two-party matching', async () => {
    const f = await fixture();
    const graph = await admitSignedGraph([f.la, f.lb], [f.wa, f.wb], f.options);
    expect(graph.edges).toHaveLength(2);
    const cycles = await discoverCycles(graph.edges, { now, monotonicNow: () => 0 });
    expect(cycles.suggestions).toHaveLength(1);
    expect(cycles.suggestions[0]!.legs).toHaveLength(2);
  });
  it('excludes unknown identities by default and local blocks', async () => {
    const f = await fixture();
    expect((await admitSignedGraph([f.la, f.lb], [f.wa, f.wb], { ...f.options, includeUnknownIdentities: false })).edges).toHaveLength(0);
    expect((await admitSignedGraph([f.la, f.lb], [f.wa, f.wb], { ...f.options, blockedOwners: [f.b.principal] })).edges).toHaveLength(0);
  });
  it('rejects signature substitution and unauthorized offered listing', async () => {
    const f = await fixture();
    await expect(admitSignedGraph([f.la, { ...f.lb, author: f.a.principal }], [f.wa], f.options)).rejects.toThrow();
    const bad = await signEnvelope(f.a, { type: WANT_TYPE, createdAt: old, seq: 1, prev: null, payload: f.wb.payload });
    await expect(admitSignedGraph([f.la, f.lb], [bad], f.options)).rejects.toThrow('unauthorized');
  });
  it('excludes missing references without accepting an unauthorized present offer', async () => {
    const f = await fixture();
    expect(await admitSignedGraph([f.la], [f.wa, f.wb], f.options)).toMatchObject({ edges: [], rejected: 2, oldestProjectionAt: null });
    const bad = await signEnvelope(f.a, { type: WANT_TYPE, createdAt: old, seq: 1, prev: null, payload: f.wb.payload });
    await expect(admitSignedGraph([f.lb], [bad], f.options)).rejects.toThrow('unauthorized');
    await expect(admitSignedGraph([], [{ ...f.wa, author: f.b.principal }], f.options)).rejects.toThrow();
  });
  it('excludes tombstoned and same revision forked listings', async () => {
    const f = await fixture();
    const tombstone = await signEnvelope(f.a, { type: 'classrup.alpha.tombstone/v1', createdAt: old, seq: 2, prev: f.la.cid, payload: { target: f.la.cid, reason: 'archived', listingId: (f.la.payload as {listingId:string}).listingId, ownerId: f.a.principal, revision: 2 } });
    expect((await admitSignedGraph([f.la, f.lb, tombstone], [f.wa, f.wb], f.options)).edges).toHaveLength(0);
    const fork = await signEnvelope(f.a, { type: f.la.type, createdAt: old, seq: 1, prev: null, payload: { ...f.la.payload as Record<string, unknown>, title: 'Forked item' } });
    expect((await admitSignedGraph([f.la, f.lb, fork], [f.wa, f.wb], f.options)).edges).toHaveLength(0);
  });
  it('does not infer wants; fresh signed wants wait the specified minimum age', async () => {
    const f = await fixture();
    expect((await admitSignedGraph([f.la, f.lb], [], f.options)).edges).toHaveLength(0);
    const fresh = await signEnvelope(f.a, { type: WANT_TYPE, createdAt: new Date(now).toISOString(), seq: 1, prev: null, payload: f.wa.payload });
    expect((await admitSignedGraph([f.la, f.lb], [fresh], f.options)).edges).toHaveLength(0);
  });

  it('isolates hostile OD-26 >30-digit amounts and 4-char currencies when strictEngineDomain is enabled while preserving default behavior', async () => {
    const f = await fixture();
    const h1 = await identity();
    const h2 = await identity();
    const h3 = await identity();
    const h4 = await identity();
    const mk = async (owner: UnlockedIdentity, suffix: string, amount: string, currency: string) => signEnvelope(owner, {
      type: 'classrup.bazaar.listing/v1', createdAt: old, seq: 1, prev: null,
      payload: {
        listingId: `0192f3a4-0000-7000-8000-${suffix.padStart(12, '0')}`, ownerId: owner.principal, revision: 1,
        kind: 'sell', title: 'Hostile', description: 'Hostile edge domain probe',
        categoryId: '0192f3a4-0000-7000-8000-000000000999', condition: 'good', tags: [], locale: 'en-CA',
        regionCell: 'c2b2q', barterOptIn: true, availability: 'available',
        value: { amount, currency }, expiresAt: new Date(now + 86400000).toISOString(),
      },
    });
    const big1 = await mk(h1, '10', `1${'0'.repeat(30)}`, 'CAD');
    const big2 = await mk(h2, '11', `1${'0'.repeat(30)}`, 'CAD');
    const wBig1 = await signEnvelope(h1, { type: WANT_TYPE, createdAt: old, seq: 1, prev: null, payload: { offeringListingCid: big1.cid, requestedListingCid: big2.cid, expiresAt: new Date(now + 86400000).toISOString() } });
    const wBig2 = await signEnvelope(h2, { type: WANT_TYPE, createdAt: old, seq: 1, prev: null, payload: { offeringListingCid: big2.cid, requestedListingCid: big1.cid, expiresAt: new Date(now + 86400000).toISOString() } });

    const cur1 = await mk(h3, '12', '100', 'GOLD');
    const cur2 = await mk(h4, '13', '100', 'GOLD');
    const wCur1 = await signEnvelope(h3, { type: WANT_TYPE, createdAt: old, seq: 1, prev: null, payload: { offeringListingCid: cur1.cid, requestedListingCid: cur2.cid, expiresAt: new Date(now + 86400000).toISOString() } });
    const wCur2 = await signEnvelope(h4, { type: WANT_TYPE, createdAt: old, seq: 1, prev: null, payload: { offeringListingCid: cur2.cid, requestedListingCid: cur1.cid, expiresAt: new Date(now + 86400000).toISOString() } });

    const listings = [f.la, f.lb, big1, big2, cur1, cur2];
    const wants = [f.wa, f.wb, wBig1, wBig2, wCur1, wCur2];

    // Default behavior (strictEngineDomain omitted/false) stays 100% backward-compatible with OD-26:
    const defaultGraph = await admitSignedGraph(listings, wants, f.options);
    expect(defaultGraph.edges).toHaveLength(6);
    await expect(discoverCycles(defaultGraph.edges, { now, monotonicNow: () => 0 })).rejects.toThrow('Invalid edge money');

    // With strictEngineDomain: true, hostile edges are cleanly isolated and valid participants still match:
    const strictGraph = await admitSignedGraph(listings, wants, { ...f.options, strictEngineDomain: true });
    expect(strictGraph.edges).toHaveLength(2);
    expect(strictGraph.rejected).toBe(4);
    expect(strictGraph.rejectedBreakdown).toMatchObject({ engineMoneyDomain: 4, engineIdentityOrCidLength: 0 });
    const cycles = await discoverCycles(strictGraph.edges, { now, monotonicNow: () => 0 });
    expect(cycles.suggestions).toHaveLength(1);
    expect(cycles.suggestions[0]!.legs).toHaveLength(2);

    // admitSignedGraphWithDiagnostics always returns breakdown even when strictEngineDomain is false
    const diag = await admitSignedGraphWithDiagnostics(listings, wants, f.options);
    expect(diag.edges).toHaveLength(6);
    expect(diag.rejectedBreakdown).toMatchObject({ missingReference: 0, unusableOrExpired: 0, regionOrCurrencyMismatch: 0, distanceExceeded: 0, engineMoneyDomain: 0, engineIdentityOrCidLength: 0 });
  });

  it('isEngineCompatibleEdge and filterEngineDomainEdges enforce money domain and AUD-12 <= 512 UTF-16 CID bound', () => {
    const valid: MatchEdge = {
      giverId: 'alice', receiverId: 'bob', inventoryItemId: 'item-1', listingCid: 'cid-1', wantCid: 'want-1',
      receiverOfferingListingCid: 'offer-1', valueMinor: '9'.repeat(30), currency: 'CAD', distanceBucket: 0, wantCreatedAt: 0,
    };
    const tooBigMoney: MatchEdge = { ...valid, valueMinor: `1${'0'.repeat(30)}` };
    const badCurrency: MatchEdge = { ...valid, currency: 'USDC' };
    const longOfferingCid: MatchEdge = { ...valid, receiverOfferingListingCid: 'x'.repeat(513) };
    const surrogateBoundaryOk: MatchEdge = { ...valid, receiverOfferingListingCid: 'x'.repeat(510) + '\u{1F600}' }; // 512 UTF-16 units
    const surrogateOver: MatchEdge = { ...valid, receiverOfferingListingCid: 'x'.repeat(511) + '\u{1F600}' }; // 513 UTF-16 units
    expect(isEngineCompatibleEdge(valid)).toBe(true);
    expect(isEngineCompatibleEdge(tooBigMoney)).toBe(false);
    expect(isEngineCompatibleEdge(badCurrency)).toBe(false);
    expect(isEngineCompatibleEdge(longOfferingCid)).toBe(false);
    expect(isEngineCompatibleEdge(surrogateBoundaryOk)).toBe(true);
    expect(isEngineCompatibleEdge(surrogateOver)).toBe(false);
    expect(isEngineCompatibleEdge(null as unknown as MatchEdge)).toBe(false);
    expect(isEngineCompatibleEdge(undefined as unknown as MatchEdge)).toBe(false);
    const filtered = filterEngineDomainEdges([valid, tooBigMoney, badCurrency, longOfferingCid, surrogateOver]);
    expect(filtered.accepted).toEqual([valid]);
    expect(filtered.rejected).toHaveLength(4);
  });

  it('isEngineValueMinor matches the exact cycle-engine minor-unit money grammar without regex duplication', () => {
    for (const okVal of ['0', '1', '9', '100', '9'.repeat(30), `1${'0'.repeat(29)}`]) {
      expect(isEngineValueMinor(okVal), okVal).toBe(true);
    }
    for (const badVal of ['', '00', '01', '-1', '+1', '1.0', '10a', 'a10', ' 10', '10 ', `1${'0'.repeat(30)}`, '\u0660']) {
      expect(isEngineValueMinor(badVal), JSON.stringify(badVal)).toBe(false);
    }
  });
});
