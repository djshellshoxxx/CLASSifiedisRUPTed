import { expect, it } from 'vitest';
import { createTestKernel } from '../../packages/kernel/src/testing/index.ts';
import { didFromPublicKey, type UnlockedIdentity } from '../../packages/identity/src/index.ts';
import { signEnvelope, verifyEnvelope } from '../../packages/federation/src/index.ts';
import { ok, type ReadScope } from '../../packages/kernel/src/index.ts';
import { writeRepo } from '../../packages/kernel/src/storage/repo.ts';
import { bazaarDefinitions, inventoryHoldRepo } from '../../packages/bazaar/src/index.ts';
import { discoveryDefinitions } from '../../packages/discovery/src/index.ts';
import { admitSignedGraph, WANT_TYPE, wantRepo } from '../../packages/mutiny/src/index.ts';
import { barterInputs, createBarterRuntime, recoveryHolds, type BarterInputs } from '../../apps/pwa/src/barter-runtime.ts';

async function identity(): Promise<UnlockedIdentity> {
  const keys = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair;
  return {
    principal: didFromPublicKey(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey))),
    async sign(bytes) { return new Uint8Array(await crypto.subtle.sign('Ed25519', keys.privateKey, bytes.slice())); },
    lock() {},
  };
}

it('retains authenticated local publication and withdrawal history through the actual registered graph query', async () => {
  const owner = await identity();
  const peer = await identity();
  const k = createTestKernel({ start: Date.parse('2026-11-09T10:00:00Z'), authz: { authorize: (actor, _cap, _resource, ctx) =>
    actor.kind === 'user' && actor.id === owner.principal && ctx.tenantId === owner.principal
      ? { allow: true } : { allow: false, code: 'FORBIDDEN' } } });
  try {
    const runtime = createBarterRuntime({ principal: owner.principal, identity: owner });
    const categoryId = k.ids.next();
    k.registry.add(...runtime.definitions, ...bazaarDefinitions({ categoryAllowed: id => id === categoryId,
      signProjection: async (type, payload, seq, prev) => ({ ...await signEnvelope(owner, { type, payload, seq, prev, createdAt: k.clock.iso() }) }),
      verifyProjection: input => verifyEnvelope(input, { now: k.clock.now() }),
    }).all, ...discoveryDefinitions({ verifyEnvelope: input => verifyEnvelope(input, { now: k.clock.now() }) }).all);
    const context = { actor: { kind: 'user' as const, id: owner.principal, roles: ['member'] }, tenantId: owner.principal };
    async function command(name: string, input: unknown) {
      const result = await k.cmd(name, input, context);
      if (!result.ok) throw new Error(`${name}: ${result.error.code}`);
      return result.value.value;
    }
    async function readInputs(): Promise<BarterInputs> {
      const result = await k.ask('mutiny.alpha.inputs', {}, context);
      if (!result.ok) throw new Error(result.error.code);
      return result.value.value as BarterInputs;
    }
    async function envelope(name: string, input: unknown) {
      const result = await command(name, input) as { envelope: unknown };
      return verifyEnvelope(result.envelope, { now: k.clock.now() });
    }
    const listingId = k.ids.next();
    const fields = { kind: 'sell' as const, title: 'History item', description: 'Ordinary signed public publication history', categoryId,
      condition: 'good' as const, regionCell: 'c2b2q', barterOptIn: true, value: { amount: '100', currency: 'CAD' } };
    await command('bazaar.listing.create', { ...fields, listingId });
    const first = await envelope('bazaar.listing.publish', { listingId, expectedRevision: 1 });
    const withdrawn = await envelope('bazaar.listing.unpublish', { listingId, expectedRevision: 2 });
    const republished = await envelope('bazaar.listing.publish', { listingId, expectedRevision: 3 });
    const remote = await signEnvelope(peer, { type: 'classrup.bazaar.listing/v1', createdAt: k.clock.iso(), seq: 1, prev: null,
      payload: { ...fields, listingId: k.ids.next(), ownerId: peer.principal, revision: 1, tags: [], locale: 'en', availability: 'available',
        expiresAt: new Date(k.clock.now() + 86400000).toISOString() } });
    await command('discovery.listing.retain', { envelope: remote });
    // A normal retained copy of our current signed publication must not consume a second graph slot.
    await command('discovery.listing.retain', { envelope: republished });
    for (const local of [first, republished]) {
      for (const [signer, offer, requested] of [[owner, local, remote], [peer, remote, local]] as const) {
        const want = await signEnvelope(signer, { type: WANT_TYPE, createdAt: k.clock.iso(), seq: 1, prev: null,
          payload: { offeringListingCid: offer.cid, requestedListingCid: requested.cid, expiresAt: new Date(k.clock.now() + 86400000).toISOString() } });
        await command('mutiny.want.retain', { envelope: want });
      }
    }
    k.clock.advance(3600000);
    const input = await readInputs();
    const verified = await Promise.all(input.listingStatements.map(e => verifyEnvelope(e, { now: k.clock.now() })));
    expect(verified.map(e => e.cid)).toEqual(expect.arrayContaining([first.cid, withdrawn.cid, republished.cid, remote.cid]));
    expect(verified).toHaveLength(4);
    expect(verified.filter(e => e.cid === republished.cid)).toHaveLength(1);
    const options = { now: k.clock.now(), localPrincipal: owner.principal, optedIn: true, includeUnknownIdentities: true };
    const graph = await admitSignedGraph(input.listingStatements, input.wantStatements, options);
    expect(graph.edges).toHaveLength(2);
    expect(graph.rejected).toBe(2);
    expect(graph.edges.every(e => e.listingCid !== first.cid && e.receiverOfferingListingCid !== first.cid)).toBe(true);
    expect(graph.edges.some(e => e.listingCid === republished.cid)).toBe(true);
  } finally {
    owner.lock(); peer.lock(); await k.storage.close();
  }
});

// Direct storage seeding is intentional: test a valid signed retained-want
// history beyond the ordinary collector ceiling, without running matching.
it('reads only own live recovery holds through the registered query even when graph collection refuses', async () => {
  const owner = await identity();
  const peer = await identity();
  const k = createTestKernel({ start: Date.parse('2026-12-10T10:00:00Z') });
  try {
    k.registry.add(...createBarterRuntime({ principal: owner.principal, identity: owner }).definitions);
    const context = { actor: { kind: 'user' as const, id: owner.principal, roles: ['member'] }, tenantId: owner.principal };
    const future = new Date(k.clock.now() + 86400000).toISOString();
    const wants: Awaited<ReturnType<typeof signEnvelope>>[] = [];
    for (let i = 0; i < 501; i++) {
      wants.push(await signEnvelope(owner, { type: WANT_TYPE, createdAt: k.clock.iso(), seq: 1, prev: null,
        payload: { offeringListingCid: 'sha256-' + i.toString(16).padStart(64, '0'), requestedListingCid: 'sha256-' + 'f'.repeat(64), expiresAt: future } }));
    }
    const ownIds: string[] = [];
    const seeded = await k.storage.transaction(tx => {
      const scope = { tx, tenantId: owner.principal, now: () => k.clock.now() };
      const holds = writeRepo(scope, inventoryHoldRepo);
      const wantRecords = writeRepo(scope, wantRepo);
      const base = { listingId: k.ids.next(), subjectId: k.ids.next(), revisionHash: 'synthetic-revision', ownerId: owner.principal, expiresAt: future, state: 'active' as const };
      for (let i = 0; i < 501; i++) {
        const id = k.ids.next();
        ownIds.push(id);
        expect(holds.put(id, base, { expectedRevision: 0 }).ok).toBe(true);
      }
      expect(holds.put(k.ids.next(), { ...base, ownerId: peer.principal }, { expectedRevision: 0 }).ok).toBe(true);
      expect(holds.put(k.ids.next(), { ...base, state: 'released' }, { expectedRevision: 0 }).ok).toBe(true);
      expect(holds.put(k.ids.next(), { ...base, expiresAt: k.clock.iso() }, { expectedRevision: 0 }).ok).toBe(true);
      for (const envelope of wants) {
        expect(wantRecords.put(envelope.cid, { ownerId: owner.principal, envelope, receivedAtLocal: k.clock.now() }, { expectedRevision: 0 }).ok).toBe(true);
      }
      return ok(undefined);
    });
    expect(seeded.ok).toBe(true);
    expect((await k.ask('mutiny.alpha.inputs', {}, context)).ok).toBe(false);
    const result = await k.ask('mutiny.alpha.recovery_holds', {}, context);
    if (!result.ok) throw new Error(result.error.code);
    const rows = result.value.value as BarterInputs['holds'];
    expect(rows.map(r => r.id).sort()).toEqual(ownIds.sort());
    expect(rows.every(r => r.revision === 1 && r.data.ownerId === owner.principal)).toBe(true);
    const foreign = await k.ask('mutiny.alpha.recovery_holds', {}, { actor: { kind: 'user', id: peer.principal, roles: ['member'] }, tenantId: peer.principal });
    expect(foreign.ok).toBe(false);
  } finally {
    owner.lock(); peer.lock(); await k.storage.close();
  }
}, 15000);

// Model the repository page contract at the collector boundary. Real signed
// storage and recovery are separately exercised by the registered queries above.
function collectorPage(count: number, nextCursor?: string, offset = 0) {
  return { ok: true as const, value: { items: Array.from({ length: count }, (_, i) => ({ id: String(offset + i) })), ...(nextCursor === undefined ? {} : { nextCursor }) } };
}
function collectorFixture(repoType: string, ...pages: (ReturnType<typeof collectorPage> | { ok: false })[]) {
  const calls: { limit: number; cursor?: string }[] = [];
  const scope = { repo: (repo: { type: string }) => ({
    query(q: { limit: number; cursor?: string }) {
      if (repo.type !== repoType) return collectorPage(0);
      calls.push(q);
      const page = pages.shift();
      if (!page) throw new Error('Unexpected additional repository read');
      return page;
    },
  }) } as unknown as ReadScope;
  return { calls, read: () => barterInputs(scope) };
}

it('collects empty and complete multi-page matching input without dropping rows', () => {
  const empty = collectorFixture(inventoryHoldRepo.type, collectorPage(0));
  expect(empty.read().holds).toEqual([]);
  const f = collectorFixture(inventoryHoldRepo.type, collectorPage(500, 'a'), collectorPage(1, undefined, 500));
  const result = f.read();
  expect(result.holds.map(r => r.id)).toEqual(Array.from({ length: 501 }, (_, i) => String(i)));
  expect(f.calls).toEqual([{ limit: 500 }, { limit: 500, cursor: 'a' }]);
});

it('accepts exactly the existing hold ceiling without another read', () => {
  const f = collectorFixture(inventoryHoldRepo.type, ...Array.from({ length: 20 }, (_, i) =>
    collectorPage(500, i === 19 ? undefined : String(i), i * 500)));
  expect(f.read().holds).toHaveLength(10000);
  expect(f.calls).toHaveLength(20);
});

it('refuses a continuation at the existing want ceiling before reading another page', () => {
  const f = collectorFixture(wantRepo.type, collectorPage(500, 'a'), collectorPage(1));
  expect(f.read).toThrow('Barter record limit exceeded');
  expect(f.calls).toHaveLength(1);
});

it('refuses oversized, short and empty nonterminal pages', () => {
  const cases = [
    [collectorPage(501)],
    [collectorPage(1, 'a'), collectorPage(1)],
    [collectorPage(0, 'a'), collectorPage(0)],
  ];
  for (const pages of cases) {
    const f = collectorFixture(inventoryHoldRepo.type, ...pages);
    expect(f.read).toThrow('Invalid barter pagination');
    expect(f.calls).toHaveLength(1);
  }
});

it('refuses non-string and empty matching continuation cursors before another read', () => {
  for (const invalid of ['', null, 0, 42, false, {}]) {
    const f = collectorFixture(inventoryHoldRepo.type, collectorPage(500, invalid as unknown as string), collectorPage(0));
    expect(f.read).toThrow('Invalid barter pagination');
    expect(f.calls).toHaveLength(1);
  }
});

it('refuses repeated and cyclic continuation cursors without partial success', () => {
  const repeated = collectorFixture(inventoryHoldRepo.type, collectorPage(500, 'a'), collectorPage(500, 'a', 500), collectorPage(1));
  expect(repeated.read).toThrow('Invalid barter pagination');
  expect(repeated.calls).toHaveLength(2);
  const cycle = collectorFixture(inventoryHoldRepo.type, collectorPage(500, 'a'), collectorPage(500, 'b', 500), collectorPage(500, 'a', 1000), collectorPage(1));
  expect(cycle.read).toThrow('Invalid barter pagination');
  expect(cycle.calls).toHaveLength(3);
});

it('does not return partial matching evidence after a storage read fails', () => {
  const f = collectorFixture(inventoryHoldRepo.type, collectorPage(500, 'a'), { ok: false });
  expect(f.read).toThrow('Could not read barter records');
  expect(f.calls).toHaveLength(2);
});

const recoveryNow = Date.parse('2026-12-10T12:00:00Z');
function recoveryPage(count: number, nextCursor?: unknown, offset = 0, ownerId = 'owner') {
  return { ok: true as const, value: {
    items: Array.from({ length: count }, (_, i) => ({ id: String(offset + i), revision: 7,
      data: { ownerId, state: 'active', expiresAt: new Date(recoveryNow + 1000).toISOString() } })),
    ...(nextCursor === undefined ? {} : { nextCursor }),
  } };
}
function recoveryFixture(...pages: unknown[]) {
  const calls: { limit: number; cursor?: string }[] = [];
  const scope = { repo: (repo: { type: string }) => {
    expect(repo.type).toBe(inventoryHoldRepo.type);
    return { query(q: { limit: number; cursor?: string }) {
      calls.push(q);
      expect(q.limit).toBe(500);
      if (!pages.length) throw new Error('Unexpected recovery read');
      return pages.shift();
    } };
  } } as unknown as ReadScope;
  return { calls, read: () => recoveryHolds(scope, 'owner', recoveryNow) };
}

it('rejects malformed recovery pagination before exposing partial inventory', () => {
  for (const page of [recoveryPage(501), recoveryPage(499, 'a'), recoveryPage(0, 'a'),
    recoveryPage(500, ''), recoveryPage(500, null), recoveryPage(500, 42)]) {
    const f = recoveryFixture(page);
    expect(f.read()).toMatchObject({ ok: false, error: { code: 'PRECONDITION_FAILED' } });
    expect(f.calls).toHaveLength(1);
  }
});

it('rejects repeated and nonadjacent cyclic recovery cursors', () => {
  const repeated = recoveryFixture(recoveryPage(500, 'a'), recoveryPage(500, 'a', 500));
  expect(repeated.read()).toMatchObject({ ok: false, error: { code: 'PRECONDITION_FAILED' } });
  expect(repeated.calls).toHaveLength(2);
  const cycle = recoveryFixture(recoveryPage(500, 'a'), recoveryPage(500, 'b', 500), recoveryPage(500, 'a', 1000));
  expect(cycle.read()).toMatchObject({ ok: false, error: { code: 'PRECONDITION_FAILED' } });
  expect(cycle.calls).toHaveLength(3);
});

it('preserves complete recovery pages and propagates storage errors', () => {
  const f = recoveryFixture(recoveryPage(500, 'a'), recoveryPage(1, undefined, 500));
  const result = f.read();
  if (!result.ok) throw new Error(result.error.code);
  expect(result.value.map(r => r.id)).toEqual(Array.from({ length: 501 }, (_, i) => String(i)));
  expect(result.value.every(r => r.revision === 7)).toBe(true);
  expect(f.calls[1]?.cursor).toBe('a');
  const failure = { ok: false, error: { code: 'PRECONDITION_FAILED' } };
  const interrupted = recoveryFixture(recoveryPage(500, 'a'), failure);
  expect(interrupted.read()).toEqual(failure);
  expect(interrupted.calls).toHaveLength(2);
});

it('preserves the exact recovery ceiling and refuses incomplete foreign-row scans', () => {
  const complete = recoveryFixture(...Array.from({ length: 20 }, (_, i) =>
    recoveryPage(500, i === 19 ? undefined : String(i), i * 500)));
  const result = complete.read();
  if (!result.ok) throw new Error(result.error.code);
  expect(result.value).toHaveLength(10000);
  expect(complete.calls).toHaveLength(20);
  const incomplete = recoveryFixture(...Array.from({ length: 20 }, (_, i) =>
    recoveryPage(500, String(i), i * 500, 'foreign')));
  expect(incomplete.read()).toMatchObject({ ok: false, error: { code: 'PRECONDITION_FAILED' } });
  expect(incomplete.calls).toHaveLength(20);
});
