import { afterEach, describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { canonicalJson, createBus, createRegistry, createFakeClock, createDeterministicIds, type Bus, type Storage, type CommandContext, type IdGen, type Result, type CommandOutcome, type AppError } from '../../packages/kernel/src/index.ts';
import { openIndexedDbStorage } from '../../packages/kernel/src/storage/indexeddb.ts';
import { didFromPublicKey, type UnlockedIdentity } from '../../packages/identity/src/index.ts';
import { signEnvelope, verifyEnvelope, type VerifiedEnvelope } from '../../packages/federation/src/index.ts';
import { bazaarDefinitions, inventoryHoldRepo, ownReservationExists, publicationRepo } from '../../packages/bazaar/src/index.ts';
import { discoveryDefinitions, retainedListingId, retainedListingRepo, type RetainedListing } from '../../packages/discovery/src/index.ts';
import { admitSignedGraph, WANT_TYPE } from '../../packages/mutiny/src/cycle_matching/admission.ts';
import { discoverCycles } from '../../packages/mutiny/src/cycle_matching/index.ts';
import { prepareProposal, CONSENT_TYPE, PROPOSAL_TYPE, RESERVATION_TYPE, WITHDRAWAL_TYPE, type Proposal } from '../../packages/mutiny/src/trade_proposals/index.ts';
import { mutinyDefinitions, coordinationRepo, coordinationSchema, wantRepo, validateCoordinationRecord, normalizeCoordinationRecord } from '../../packages/mutiny/src/trade_proposals/repository.ts';
import { createOutboxDispatcher } from '../../packages/kernel/src/index.ts';
import { localNotificationDefinitions, inApp } from '../../packages/notify/src/index.ts';

const NOW = Date.parse('2026-11-09T12:00:00.000Z');
const HOUR = 3600000;
const DAY = 24 * HOUR;
const CATEGORY = '0192f3a4-0000-7000-8000-000000000999';
const openStores = new Set<Storage>();
afterEach(async () => { for (const store of openStores) await store.close(); openStores.clear(); });

// Real Ed25519 keys/signatures. This fixture deliberately does not test passphrase/key encryption.
async function realIdentity(): Promise<UnlockedIdentity> {
  const pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair;
  const principal = didFromPublicKey(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
  let unlocked = true;
  return { principal, sign: async bytes => {
    if (!unlocked) throw new Error('locked');
    return new Uint8Array(await crypto.subtle.sign('Ed25519', pair.privateKey, bytes.slice()));
  }, lock() { unlocked = false; } };
}
interface Peer {
  identity: UnlockedIdentity;
  ids: IdGen;
  clock: ReturnType<typeof createFakeClock>;
  sign(type: string, payload: unknown, seq?: number, prev?: string | null): Promise<VerifiedEnvelope>;
  command(name: string, input: unknown, key?: string): Promise<Result<CommandOutcome, AppError>>;
  must(name: string, input: unknown): Promise<unknown>;
  ingest(envelope: VerifiedEnvelope): Promise<unknown>;
  record(subjectId: string): Promise<{ revision: number; state: ReturnType<typeof coordinationSchema.parse> } | undefined>;
  listingId: string;
  listing: VerifiedEnvelope;
  readonly storage: Storage;
  restart(): Promise<void>;
}
async function scenario(size: number, failRelease: () => boolean = () => false, independentClocks = false, graphUnavailable: () => boolean = () => false, graphFeasible: () => boolean = () => true) {
  const clock = createFakeClock(NOW - HOUR);
  const sharedClock = clock;
  const factory = new IDBFactory();
  const identities = await Promise.all(Array.from({ length: size }, realIdentity));
  const peers: Peer[] = [];
  for (const [index, identity] of identities.entries()) {
    const clock = independentClocks ? createFakeClock(NOW - HOUR) : sharedClock;
    const ids = createDeterministicIds({ seed: index + 41, now: () => clock.now() });
    const name = `review-mutiny-${size}-${index}`;
    let storage = await openIndexedDbStorage({ name, indexedDB: factory, clock });
    openStores.add(storage);
    const context = { actor: { kind: 'user' as const, id: identity.principal, roles: ['member'] }, tenantId: identity.principal };
    const sign = (type: string, payload: unknown, seq = 1, prev: string | null = null) => signEnvelope(identity, { type, payload, seq, prev, createdAt: clock.iso() });
    const definitions = mutinyDefinitions({
      hasLocalReservation(ctx, proposal, principal) {
        const item = proposal.snapshot.legs.find(leg => leg.giverId === principal)?.inventoryItemId;
        return item !== undefined && ownReservationExists(ctx, proposal.snapshot.subjectId, proposal.revisionHash, item, proposal.snapshot.consentDeadline + proposal.snapshot.executionWindowMs);
      },
      async checkFeasibility(ctx, proposal) {
        if (graphUnavailable()) throw new Error('Injected unrelated graph read failure');
        const publications = ctx.tx.repo(publicationRepo).query({ limit: 500 });
        const retained = ctx.tx.repo(retainedListingRepo).query({ limit: 500 });
        const wants = ctx.tx.repo(wantRepo).query({ limit: 500 });
        if (!publications.ok || !retained.ok || !wants.ok) throw new Error('Repository read failed');
        const graph = await admitSignedGraph([
          ...publications.value.items.map(r => r.data.envelope).filter(e => e['type'] === 'classrup.bazaar.listing/v1' || e['type'] === 'classrup.alpha.tombstone/v1'),
          ...retained.value.items.flatMap(r => r.data.envelopes),
        ], wants.value.items.map(r => r.data.envelope), { now: clock.now(), localPrincipal: identity.principal, optedIn: true, includeUnknownIdentities: true });
        return { revisionHash: proposal.revisionHash, checkedAt: clock.now(), feasible: graphFeasible() && proposal.snapshot.legs.every(leg => graph.edges.some(edge => canonicalJson(edge) === canonicalJson(leg))) };
      },
      releaseLocalReservations(ctx: CommandContext, subjectId: string) {
        const repo = ctx.tx.repo(inventoryHoldRepo);
        const page = repo.query({ limit: 500 });
        if (!page.ok) throw new Error('Hold read failed');
        for (const hold of page.value.items) {
          if (hold.data.ownerId === identity.principal && hold.data.subjectId === subjectId && hold.data.state === 'active') {
            const result = repo.put(hold.id, { ...hold.data, state: 'released' }, { expectedRevision: hold.revision });
            if (!result.ok) throw new Error('Hold release failed');
          }
        }
        if (failRelease()) throw new Error('Injected release failure after hold mutation');
      },
    });
    const registry = createRegistry().add(...definitions.all, ...bazaarDefinitions({ categoryAllowed: id => id === CATEGORY, signProjection: async (type, payload, seq, prev) => ({ ...await sign(type, payload, seq, prev) }), verifyProjection: e => verifyEnvelope(e, { now: clock.now() }) }).all, ...discoveryDefinitions({ verifyEnvelope: e => verifyEnvelope(e, { now: clock.now() }) }).all);
    function attach(): Bus {
      return createBus({ registry, storage, clock, ids, authz: { authorize: (actor, _cap, _resource, ctx) => actor.kind === 'user' && actor.id === identity.principal && ctx.tenantId === identity.principal ? { allow: true } : { allow: false, code: 'FORBIDDEN' } } });
    }
    let bus = attach();
    async function command(name: string, input: unknown, key: string = ids.next()) {
      return bus.dispatch(context, name, input, { idempotencyKey: key });
    }
    async function must(name: string, input: unknown) {
      const result = await command(name, input);
      if (!result.ok) throw new Error(`${name}: ${JSON.stringify(result.error)}`);
      return result.value.value;
    }
    async function record(subjectId: string) {
      return storage.read(tx => {
        const r = tx.records.get(identity.principal, coordinationRepo.type, subjectId);
        return r ? { revision: r.revision, state: coordinationSchema.parse((r.data as { state: unknown }).state) } : undefined;
      });
    }
    async function ingest(envelope: VerifiedEnvelope) {
      const subjectId = (envelope.payload as { subjectId: string }).subjectId;
      return must('mutiny.coordination.ingest', { envelope, expectedRevision: (await record(subjectId))?.revision ?? 0 });
    }
    const listingId = ids.next();
    await must('bazaar.listing.create', { listingId, kind: 'sell', title: `Item ${index}`, description: `Public item description number ${index}`, categoryId: CATEGORY, condition: 'good', regionCell: 'c2b2q', barterOptIn: true, value: { amount: '100', currency: 'CAD' } });
    const published = await must('bazaar.listing.publish', { listingId, expectedRevision: 1 }) as { envelope: unknown };
    const listing = await verifyEnvelope(published.envelope, { now: clock.now() });
    peers.push({ identity, ids, clock, sign, command, must, ingest, record, listingId, listing, get storage() { return storage; },
      async restart() { await storage.close(); openStores.delete(storage); storage = await openIndexedDbStorage({ name, indexedDB: factory, clock }); openStores.add(storage); bus = attach(); },
    });
  }
  const wants: VerifiedEnvelope[] = [];
  for (const [i, peer] of peers.entries()) {
    wants.push(await peer.sign(WANT_TYPE, { offeringListingCid: peer.listing.cid, requestedListingCid: peers[(i + 1) % size]!.listing.cid, expiresAt: new Date(NOW + 7 * DAY).toISOString() }));
  }
  for (const peer of peers) {
    for (const listing of peers.map(p => p.listing)) await peer.must('discovery.listing.retain', { envelope: listing });
    for (const envelope of wants) await peer.must('mutiny.want.retain', { envelope });
  }
  clock.advance(HOUR);
  if (independentClocks) for (const peer of peers) peer.clock.advance(HOUR);
  const graph = await admitSignedGraph(peers.map(p => p.listing), wants, { now: NOW, localPrincipal: peers[0]!.identity.principal, optedIn: true, includeUnknownIdentities: true });
  const matches = await discoverCycles(graph.edges, { now: NOW, monotonicNow: () => 0 });
  expect(matches.suggestions).toHaveLength(1);
  const coordinator = peers[0]!;
  const proposal = await prepareProposal({ subjectId: coordinator.ids.next(), coordinatorId: coordinator.identity.principal, revisionNo: 1, previousHash: null, legs: matches.suggestions[0]!.legs, createdAt: NOW, consentDeadline: NOW + HOUR, executionWindowMs: DAY }, NOW);
  const opening = await coordinator.sign(PROPOSAL_TYPE, proposal.snapshot);
  for (const peer of peers) await peer.ingest(opening);
  async function reserveAll(p: Proposal = proposal) {
    const reservations: VerifiedEnvelope[] = [];
    const holds: string[] = [];
    for (const peer of peers) {
      const holdId = peer.ids.next(); holds.push(holdId);
      const result = await peer.must('bazaar.inventory.reserve', { listingId: peer.listingId, expectedRevision: 2, holdId, subjectId: p.snapshot.subjectId, revisionHash: p.revisionHash, expiresAt: new Date(p.snapshot.consentDeadline + p.snapshot.executionWindowMs).toISOString() }) as { envelope: unknown };
      reservations.push(await verifyEnvelope(result.envelope, { now: clock.now() }));
    }
    return { reservations, holds };
  }
  async function consents(p: Proposal = proposal) {
    return Promise.all(peers.map(peer => peer.sign(CONSENT_TYPE, { subjectId: p.snapshot.subjectId, revisionHash: p.revisionHash, revisionNo: p.snapshot.revisionNo })));
  }
  async function broadcast(envelopes: readonly VerifiedEnvelope[]) { for (const envelope of envelopes) for (const peer of peers) await peer.ingest(envelope); }
  return { peers, wants, clock, proposal, opening, reserveAll, consents, broadcast };
}

async function expectLocalFreezeToRemainStable(peer: Peer, subjectId: string, holdId: string,
  reason: 'local_reservation_lost' | 'reservation_expired'): Promise<void> {
  // The caller reached this state using actual signed coordination and inventory commands.
  const initial = (await peer.record(subjectId))!.state;
  expect(initial).toMatchObject({ status: 'frozen', reason });
  expect(initial.committedLocallyAt).not.toBeNull();
  expect(initial.commitFeasibility?.feasible).toBe(true);
  await peer.must('mutiny.coordination.refresh', {});
  expect((await peer.record(subjectId))!.state).toEqual(initial);
  await peer.restart();
  await peer.must('mutiny.coordination.refresh', {});
  const saved = (await peer.record(subjectId))!.state;
  expect(saved).toEqual(initial);
  const hold = await peer.storage.read(tx => tx.records.get(peer.identity.principal, inventoryHoldRepo.type, holdId));
  expect((hold!.data as { state: string }).state).toBe('released');
  const normalized = await normalizeCoordinationRecord({ ownerId: peer.identity.principal, state: saved });
  expect(normalized).toEqual({ ownerId: peer.identity.principal,
    state: { ...initial, committedLocallyAt: null, commitFeasibility: null } });
  expect(await normalizeCoordinationRecord(normalized)).toEqual(normalized);
  // Normalizing an export copy must not alter the live historical commitment.
  expect((await peer.record(subjectId))!.state).toEqual(initial);
}

describe('independent durable signed Mutiny verification', () => {
  it('keeps withdrawal and atomic hold release available when unrelated graph reads fail', async () => {
    let graphUnavailable = false, failRelease = false, graphAttempts = 0, releaseAttempts = 0;
    const f = await scenario(2, () => { releaseAttempts++; return failRelease; }, false, () => { graphAttempts++; return graphUnavailable; });
    const { reservations, holds } = await f.reserveAll();
    await f.broadcast(reservations);
    const peer = f.peers[0]!;
    const subjectId = f.proposal.snapshot.subjectId;
    const readHold = () => peer.storage.read(tx => tx.records.get(peer.identity.principal, inventoryHoldRepo.type, holds[0]!));
    expect((await readHold())?.data).toMatchObject({ state: 'active' });
    graphUnavailable = true;
    const attempts = graphAttempts;
    await peer.must('mutiny.coordination.refresh', {});
    expect((await peer.record(subjectId))?.state.status).toBe('proposed');
    expect(graphAttempts).toBe(attempts);
    const withdrawal = await f.peers[1]!.sign(WITHDRAWAL_TYPE, { subjectId, revisionHash: f.proposal.revisionHash, revisionNo: 1, reason: 'dropout' });
    const before = await peer.record(subjectId);
    failRelease = true;
    const releasesBeforeFailure = releaseAttempts;
    const failed = await peer.command('mutiny.coordination.ingest', { envelope: withdrawal, expectedRevision: before!.revision });
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error.code).toBe('VALIDATION_FAILED');
    expect(releaseAttempts).toBe(releasesBeforeFailure + 1);
    expect(graphAttempts).toBe(attempts);
    expect(await peer.record(subjectId)).toEqual(before);
    expect((await readHold())?.data).toMatchObject({ state: 'active' });
    failRelease = false;
    await peer.ingest(withdrawal);
    const saved = (await peer.record(subjectId))!.state;
    expect(saved.status).toBe('cancelled');
    expect(saved.evidence.at(-1)?.envelope.cid).toBe(withdrawal.cid);
    expect((await readHold())?.data).toMatchObject({ state: 'released' });
    await peer.restart();
    await peer.must('mutiny.coordination.refresh', {});
    expect((await peer.record(subjectId))?.state).toEqual(saved);
    expect((await readHold())?.data).toMatchObject({ state: 'released' });
    expect(graphAttempts).toBe(attempts);
  });

  it('still requires fresh feasibility for the final consent and rolls back a failed graph read', async () => {
    let graphUnavailable = false, graphAttempts = 0;
    const f = await scenario(2, () => false, false, () => { graphAttempts++; return graphUnavailable; });
    const { reservations, holds } = await f.reserveAll();
    await f.broadcast(reservations);
    const consent = await f.consents();
    await f.broadcast([consent[0]!]);
    const peer = f.peers[0]!;
    const subjectId = f.proposal.snapshot.subjectId;
    const before = (await peer.record(subjectId))!;
    expect(before.state.status).toBe('proposed');
    graphUnavailable = true;
    const attempts = graphAttempts;
    const failed = await peer.command('mutiny.coordination.ingest', { envelope: consent[1]!, expectedRevision: before.revision });
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error.code).toBe('VALIDATION_FAILED');
    expect(graphAttempts).toBe(attempts + 1);
    expect(await peer.record(subjectId)).toEqual(before);
    const readHold = () => peer.storage.read(tx => tx.records.get(peer.identity.principal, inventoryHoldRepo.type, holds[0]!));
    expect((await readHold())?.data).toMatchObject({ state: 'active' });
    graphUnavailable = false;
    await peer.ingest(consent[1]!);
    const saved = (await peer.record(subjectId))!.state;
    expect(saved.status).toBe('committed');
    expect(saved.commitFeasibility?.feasible).toBe(true);
    expect((await readHold())?.data).toMatchObject({ state: 'active' });
    graphUnavailable = true;
    const committedAttempts = graphAttempts;
    await peer.restart();
    await peer.must('mutiny.coordination.refresh', {});
    expect((await peer.record(subjectId))?.state).toEqual(saved);
    expect(graphAttempts).toBe(committedAttempts);
  });

  it('releases holds at consent timeout with complete evidence even when the graph is unavailable', async () => {
    let graphUnavailable = false, failRelease = false, graphAttempts = 0, releaseAttempts = 0;
    const f = await scenario(2, () => { releaseAttempts++; return failRelease; }, false, () => { graphAttempts++; return graphUnavailable; }, () => false);
    const { reservations, holds } = await f.reserveAll();
    await f.broadcast(reservations);
    await f.broadcast(await f.consents());
    const peer = f.peers[0]!;
    const subjectId = f.proposal.snapshot.subjectId;
    const before = (await peer.record(subjectId))!;
    const readHold = () => peer.storage.read(tx => tx.records.get(peer.identity.principal, inventoryHoldRepo.type, holds[0]!));
    expect(before.state.status).toBe('proposed');
    expect(Object.keys(before.state.consentCids)).toHaveLength(2);
    expect(Object.keys(before.state.reservationCids)).toHaveLength(2);
    expect((await readHold())?.data).toMatchObject({ state: 'active' });
    graphUnavailable = true;
    const graphBefore = graphAttempts;
    const notYetExpired = await peer.command('mutiny.coordination.refresh', {});
    expect(notYetExpired.ok).toBe(false);
    if (!notYetExpired.ok) expect(notYetExpired.error.code).toBe('VALIDATION_FAILED');
    expect(graphAttempts).toBe(graphBefore + 1);
    expect(await peer.record(subjectId)).toEqual(before);
    f.clock.advance(HOUR);
    const attempts = graphAttempts;
    const releases = releaseAttempts;
    failRelease = true;
    const failed = await peer.command('mutiny.coordination.refresh', {});
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error.code).toBe('VALIDATION_FAILED');
    expect(graphAttempts).toBe(attempts);
    expect(releaseAttempts).toBe(releases + 1);
    expect(await peer.record(subjectId)).toEqual(before);
    expect((await readHold())?.data).toMatchObject({ state: 'active' });
    await peer.restart();
    expect(await peer.record(subjectId)).toEqual(before);
    expect((await readHold())?.data).toMatchObject({ state: 'active' });
    failRelease = false;
    await peer.must('mutiny.coordination.refresh', {});
    const saved = (await peer.record(subjectId))!.state;
    expect(saved).toMatchObject({ status: 'cancelled', reason: 'consent_timeout', committedLocallyAt: null, commitFeasibility: null, lastObservedAt: f.proposal.snapshot.consentDeadline });
    expect((await readHold())?.data).toMatchObject({ state: 'released' });
    await peer.restart();
    await peer.must('mutiny.coordination.refresh', {});
    expect((await peer.record(subjectId))?.state).toEqual(saved);
    expect((await readHold())?.data).toMatchObject({ state: 'released' });
    expect(graphAttempts).toBe(attempts);
  });

  it('recovers an expired proposal independently of an unrelated graph failure without promoting live proposals', async () => {
    let graphUnavailable = false, failRelease = false, graphAttempts = 0;
    const f = await scenario(2, () => failRelease, false, () => { graphAttempts++; return graphUnavailable; }, () => false);
    const { reservations, holds } = await f.reserveAll();
    await f.broadcast(reservations);
    await f.broadcast(await f.consents());
    const peer = f.peers[0]!;
    const expiredSubject = f.proposal.snapshot.subjectId;
    // Use distinct published items and genuine signed claims in the same vaults.
    const secondListings = await Promise.all(f.peers.map(async (p, i) => {
      const listingId = p.ids.next();
      await p.must('bazaar.listing.create', { listingId, kind: 'sell', title: `Recovery item ${i}`, description: `Second public item ${i}`, categoryId: CATEGORY, condition: 'good', regionCell: 'c2b2q', barterOptIn: true, value: { amount: '100', currency: 'CAD' } });
      const published = await p.must('bazaar.listing.publish', { listingId, expectedRevision: 1 }) as { envelope: unknown };
      return { listingId, envelope: await verifyEnvelope(published.envelope, { now: f.clock.now() }) };
    }));
    const wants = await Promise.all(f.peers.map((p, i) => p.sign(WANT_TYPE, { offeringListingCid: secondListings[i]!.envelope.cid, requestedListingCid: secondListings[(i + 1) % 2]!.envelope.cid, expiresAt: new Date(NOW + 7 * DAY).toISOString() })));
    for (const p of f.peers) {
      for (const listing of secondListings) await p.must('discovery.listing.retain', { envelope: listing.envelope });
      for (const want of wants) await p.must('mutiny.want.retain', { envelope: want });
    }
    f.clock.advance(HOUR / 2);
    const now = f.clock.now();
    const graph = await admitSignedGraph(secondListings.map(l => l.envelope), wants, { now, localPrincipal: peer.identity.principal, optedIn: true, includeUnknownIdentities: true });
    const matching = await discoverCycles(graph.edges, { now, monotonicNow: () => 0 });
    expect(matching.suggestions).toHaveLength(1);
    const live = await prepareProposal({ subjectId: peer.ids.next(), coordinatorId: peer.identity.principal, revisionNo: 1, previousHash: null, legs: matching.suggestions[0]!.legs, createdAt: now, consentDeadline: now + HOUR, executionWindowMs: DAY }, now);
    await f.broadcast([await peer.sign(PROPOSAL_TYPE, live.snapshot)]);
    const liveHolds: string[] = [];
    for (const [i, p] of f.peers.entries()) {
      const holdId = p.ids.next(); liveHolds.push(holdId);
      const result = await p.must('bazaar.inventory.reserve', { listingId: secondListings[i]!.listingId, expectedRevision: 2, holdId, subjectId: live.snapshot.subjectId, revisionHash: live.revisionHash, expiresAt: new Date(live.snapshot.consentDeadline + live.snapshot.executionWindowMs).toISOString() }) as { envelope: unknown };
      await f.broadcast([await verifyEnvelope(result.envelope, { now: f.clock.now() })]);
    }
    await f.broadcast(await f.consents(live));
    const liveSubject = live.snapshot.subjectId;
    const beforeExpired = (await peer.record(expiredSubject))!;
    const beforeLive = (await peer.record(liveSubject))!;
    for (const before of [beforeExpired, beforeLive]) {
      expect(before.state.status).toBe('proposed');
      expect(Object.keys(before.state.consentCids)).toHaveLength(2);
      expect(Object.keys(before.state.reservationCids)).toHaveLength(2);
    }
    const readHold = (id: string) => peer.storage.read(tx => tx.records.get(peer.identity.principal, inventoryHoldRepo.type, id));
    f.clock.advance(HOUR / 2);
    graphUnavailable = true;
    const graphBefore = graphAttempts;
    const failed = await peer.command('mutiny.coordination.refresh', {});
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error.code).toBe('VALIDATION_FAILED');
    expect(graphAttempts).toBe(graphBefore + 1);
    expect(await peer.record(expiredSubject)).toEqual(beforeExpired);
    expect(await peer.record(liveSubject)).toEqual(beforeLive);
    const attempts = graphAttempts;
    failRelease = true;
    const rollback = await peer.command('mutiny.coordination.refresh', { recoveryOnly: true });
    expect(rollback.ok).toBe(false);
    expect(graphAttempts).toBe(attempts);
    expect(await peer.record(expiredSubject)).toEqual(beforeExpired);
    expect(await peer.record(liveSubject)).toEqual(beforeLive);
    expect((await readHold(holds[0]!))?.data).toMatchObject({ state: 'active' });
    expect((await readHold(liveHolds[0]!))?.data).toMatchObject({ state: 'active' });
    await peer.restart();
    failRelease = false;
    await peer.must('mutiny.coordination.refresh', { recoveryOnly: true });
    const expired = (await peer.record(expiredSubject))!.state;
    const pending = (await peer.record(liveSubject))!.state;
    expect(expired).toMatchObject({ status: 'cancelled', reason: 'consent_timeout', committedLocallyAt: null, commitFeasibility: null });
    expect(pending).toMatchObject({ status: 'proposed', committedLocallyAt: null, commitFeasibility: null });
    expect(pending.evidence).toEqual(beforeLive.state.evidence);
    expect((await readHold(holds[0]!))?.data).toMatchObject({ state: 'released' });
    expect((await readHold(liveHolds[0]!))?.data).toMatchObject({ state: 'active' });
    await peer.restart();
    await peer.must('mutiny.coordination.refresh', { recoveryOnly: true });
    expect((await peer.record(expiredSubject))?.state).toEqual(expired);
    expect((await peer.record(liveSubject))?.state).toEqual(pending);
    expect(graphAttempts).toBe(attempts);
  });

  it('routes only newly verified peer evidence to the local inbox and resumes without duplicate alerts', async () => {
    const f = await scenario(2);
    const [alice, bob] = f.peers as [Peer, Peer];
    async function attachInbox(peer: Peer, blocked: () => boolean = () => false) {
      const definitions = localNotificationDefinitions({ localPrincipal: () => peer.identity.principal, isBlocked: blocked, isThreadMuted: () => false });
      const registry = createRegistry().add(...definitions.all);
      const dispatcher = createOutboxDispatcher({ registry, storage: peer.storage, clock: f.clock, ids: peer.ids });
      await dispatcher.drain();
      return { dispatcher, rows: () => peer.storage.read(tx => tx.records.query<inApp.Notification>({ tenant: peer.identity.principal,
        type: inApp.notificationRepo.type, filters: [], orderSlot: 0, dir: 'asc', limit: 500 })) };
    }
    expect(await (await attachInbox(alice)).rows()).toEqual([]);
    let inbox = await attachInbox(bob);
    expect(await inbox.rows()).toMatchObject([{ data: { category: 'cycles', templateKey: 'notify.tpl.cycles.coordination_updated', count: 1,
      ref: { type: 'cycle', id: f.proposal.snapshot.subjectId } } }]);
    await bob.ingest(f.opening);
    await inbox.dispatcher.drain();
    expect((await inbox.rows())[0]!.data.count).toBe(1);
    const suffix = f.opening.sig.endsWith('AAA') ? 'BAA' : 'AAA';
    const forged = { ...f.opening, sig: f.opening.sig.slice(0, -3) + suffix };
    expect(forged.sig).not.toBe(f.opening.sig);
    expect((await bob.command('mutiny.coordination.ingest', { envelope: forged, expectedRevision: (await bob.record(f.proposal.snapshot.subjectId))!.revision })).ok).toBe(false);
    await inbox.dispatcher.drain();
    expect((await inbox.rows())[0]!.data.count).toBe(1);
    await bob.restart();
    inbox = await attachInbox(bob);
    expect((await inbox.rows())[0]!.data.count).toBe(1);
    const { reservations } = await f.reserveAll();
    await bob.ingest(reservations[0]!);
    await inbox.dispatcher.drain();
    expect((await inbox.rows())[0]!.data.count).toBe(2);
    expect(JSON.stringify((await inbox.rows())[0]!.data)).not.toContain(alice.identity.principal);
    await alice.ingest(reservations[1]!);
    expect(await (await attachInbox(alice, () => true)).rows()).toEqual([]);
    expect(await bob.storage.read(tx => tx.sync.list({}))).toEqual([]);
  });
  for (const size of [2, 3, 4]) it(`${size} actual principals retain signed listings/wants, reserve, consent, commit and survive IndexedDB adapter restart`, async () => {
    const f = await scenario(size);
    const { reservations } = await f.reserveAll();
    const consent = await f.consents();
    // Delivery ordering differs from author ordering, and one participant remains offline until last.
    await f.broadcast([...reservations].reverse());
    await f.broadcast(consent.slice(0, -1));
    for (const peer of f.peers) expect((await peer.record(f.proposal.snapshot.subjectId))!.state.status).toBe('proposed');
    await f.peers.at(-1)!.restart();
    await f.broadcast(consent.slice(-1));
    for (const peer of f.peers) {
      expect((await peer.record(f.proposal.snapshot.subjectId))!.state.status).toBe('committed');
      await peer.restart();
      const saved = (await peer.record(f.proposal.snapshot.subjectId))!;
      expect(saved.state.status).toBe('committed');
      const before = saved.state.evidence.length;
      await peer.ingest(consent[0]!);
      expect((await peer.record(f.proposal.snapshot.subjectId))!.state.evidence.length).toBe(before);
    }
  });

  // TEST-PS-021-09.T06: local deadline, delayed delivery, and durable hold release.
  it('does not commit a four-party cycle when final consent arrives after one vault local deadline', async () => {
    const f = await scenario(4, undefined, true);
    const { reservations, holds } = await f.reserveAll();
    const consents = await f.consents();
    const subjectId = f.proposal.snapshot.subjectId;
    const late = f.peers[0]!;
    const finalConsent = consents[3]!;
    await f.broadcast(reservations);
    await f.broadcast(consents.slice(0, -1));
    const pending = (await late.record(subjectId))!.state;
    expect(pending.status).toBe('proposed');
    expect(Object.keys(pending.consentCids)).toHaveLength(3);
    expect(Object.keys(pending.reservationCids)).toHaveLength(4);
    expect(Date.parse(finalConsent.createdAt)).toBeLessThan(f.proposal.snapshot.consentDeadline);
    for (const peer of f.peers.slice(1)) {
      await peer.ingest(finalConsent);
      expect((await peer.record(subjectId))!.state.status).toBe('committed');
    }

    late.clock.advance(HOUR + 1);
    expect(late.clock.now()).toBeGreaterThan(f.proposal.snapshot.consentDeadline);
    expect(f.peers[3]!.clock.now()).toBeLessThan(f.proposal.snapshot.consentDeadline);
    await late.ingest(finalConsent);
    const expired = (await late.record(subjectId))!.state;
    expect(expired).toMatchObject({ status: 'cancelled', reason: 'consent_timeout', committedLocallyAt: null, commitFeasibility: null });
    expect(expired.consentCids).toEqual(pending.consentCids);
    expect(expired.evidence).toEqual(pending.evidence);
    const hold = () => late.storage.read(tx => tx.records.get(late.identity.principal, inventoryHoldRepo.type, holds[0]!));
    expect((await hold())!.data).toMatchObject({ state: 'released' });

    await late.restart();
    await late.must('mutiny.coordination.refresh', {});
    await late.ingest(finalConsent);
    expect((await late.record(subjectId))!.state).toEqual(expired);
    expect((await hold())!.data).toMatchObject({ state: 'released' });
    for (const [index, peer] of f.peers.entries()) {
      if (index === 0) continue;
      expect((await peer.record(subjectId))!.state.status).toBe('committed');
      const active = await peer.storage.read(tx => tx.records.get(peer.identity.principal, inventoryHoldRepo.type, holds[index]!));
      expect(active!.data).toMatchObject({ state: 'active' });
    }
  });

  it('rejects unreserved local consent, stale optimistic revisions and mathematically valid outsider consent', async () => {
    const f = await scenario(2); const peer = f.peers[0]!; const subjectId = f.proposal.snapshot.subjectId;
    const consent = (await f.consents())[0]!;
    const before = (await peer.record(subjectId))!;
    const unreserved = await peer.command('mutiny.coordination.ingest', { envelope: consent, expectedRevision: before.revision });
    expect(unreserved.ok).toBe(false);
    const stale = await peer.command('mutiny.coordination.ingest', { envelope: consent, expectedRevision: 0 });
    expect(stale.ok ? '' : stale.error.code).toBe('CONFLICT_REVISION');
    const outsider = await realIdentity();
    const signed = await signEnvelope(outsider, { type: CONSENT_TYPE, payload: consent.payload, seq: 1, prev: null, createdAt: f.clock.iso() });
    const result = await peer.command('mutiny.coordination.ingest', { envelope: signed, expectedRevision: before.revision });
    expect(result.ok).toBe(false);
    expect(await peer.record(subjectId)).toEqual(before);
  });

  it('cannot reserve a local item twice and expiry releases incomplete coordination holds', async () => {
    const f = await scenario(2); const { reservations, holds } = await f.reserveAll();
    await f.broadcast(reservations); const peer = f.peers[0]!;
    const conflict = await peer.command('bazaar.inventory.reserve', { listingId: peer.listingId, expectedRevision: 2, holdId: peer.ids.next(), subjectId: peer.ids.next(), revisionHash: f.proposal.revisionHash, expiresAt: new Date(NOW + 2 * DAY).toISOString() });
    expect(conflict.ok ? '' : conflict.error.code).toBe('CONFLICT_STATE');
    f.clock.advance(HOUR + 1);
    await peer.must('mutiny.coordination.refresh', {});
    expect((await peer.record(f.proposal.snapshot.subjectId))!.state.status).toBe('cancelled');
    const hold = await peer.storage.read(tx => tx.records.get(peer.identity.principal, inventoryHoldRepo.type, holds[0]!));
    expect((hold!.data as { state: string }).state).toBe('released');
  });

  it('proposal revisions invalidate old consent and dropout persists with hold release', async () => {
    const f = await scenario(2); const { reservations, holds } = await f.reserveAll();
    await f.broadcast(reservations); const consent = await f.consents();
    await f.broadcast(consent.slice(0, 1));
    const coordinator = f.peers[0]!;
    const revised = await prepareProposal({ ...f.proposal.snapshot, revisionNo: 2, previousHash: f.proposal.revisionHash, consentDeadline: NOW + 2 * HOUR }, NOW);
    await f.broadcast([await coordinator.sign(PROPOSAL_TYPE, revised.snapshot)]);
    const before = (await coordinator.record(revised.snapshot.subjectId))!;
    expect(before.state.consentCids).toEqual({});
    expect(before.state.reservationCids).toEqual({});
    const stale = await coordinator.command('mutiny.coordination.ingest', { envelope: consent[1], expectedRevision: before.revision });
    expect(stale.ok).toBe(false);
    const withdrawal = await f.peers[1]!.sign(WITHDRAWAL_TYPE, { subjectId: revised.snapshot.subjectId, revisionHash: revised.revisionHash, revisionNo: 2, reason: 'dropout' });
    await f.broadcast([withdrawal]);
    for (const [index, peer] of f.peers.entries()) {
      await peer.restart();
      expect((await peer.record(revised.snapshot.subjectId))!.state.status).toBe('cancelled');
      const hold = await peer.storage.read(tx => tx.records.get(peer.identity.principal, inventoryHoldRepo.type, holds[index]!));
      expect((hold!.data as { state: string }).state).toBe('released');
    }
  });

  it('signed remote double-promises freeze both local subjects and survive restart', async () => {
    const f = await scenario(2); const coordinator = f.peers[0]!; const subjectId = f.proposal.snapshot.subjectId;
    const fork = await prepareProposal({ ...f.proposal.snapshot, subjectId: coordinator.ids.next() }, NOW);
    await coordinator.ingest(await coordinator.sign(PROPOSAL_TYPE, fork.snapshot));
    const remote = f.peers[1]!;
    const itemId = remote.listingId;
    const promises = await Promise.all([f.proposal, fork].map(p => remote.sign(RESERVATION_TYPE, { subjectId: p.snapshot.subjectId, revisionHash: p.revisionHash, giverId: remote.identity.principal, itemId, expiresAt: new Date(NOW + 2 * DAY).toISOString(), holdId: remote.ids.next() })));
    for (const envelope of promises) await coordinator.ingest(envelope);
    for (const id of [subjectId, fork.snapshot.subjectId]) expect((await coordinator.record(id))!.state.status).toBe('frozen');
    await coordinator.restart();
    for (const id of [subjectId, fork.snapshot.subjectId]) expect((await validateCoordinationRecord((await coordinator.record(id))!.state)).status).toBe('frozen');
  });

  it('final consent cannot commit after the actual local inventory hold was released', async () => {
    const f = await scenario(2); const { reservations, holds } = await f.reserveAll();
    await f.broadcast(reservations); const consent = await f.consents();
    await f.broadcast(consent.slice(0, 1));
    const peer = f.peers[0]!;
    await peer.must('bazaar.inventory.release', { holdId: holds[0], expectedRevision: 1 });
    await peer.ingest(consent[1]!);
    expect((await peer.record(f.proposal.snapshot.subjectId))!.state.status).not.toBe('committed');
  });

  it('restore normalization never trusts forged cached commitment or feasibility', async () => {
    const f = await scenario(2); const peer = f.peers[0]!;
    const saved = (await peer.record(f.proposal.snapshot.subjectId))!;
    const forged = { ...saved.state, status: 'committed', committedLocallyAt: NOW, commitFeasibility: { feasible: true, checkedAt: NOW, revisionHash: f.proposal.revisionHash } };
    const restored = await normalizeCoordinationRecord({ ownerId: peer.identity.principal, state: forged });
    expect(restored.state.status).toBe('frozen');
    expect(restored.state.reason).toBe('restore_requires_review');
    expect(restored.state.committedLocallyAt).toBeNull();
    expect(restored.state.commitFeasibility).toBeNull();
    const { reservations } = await f.reserveAll();
    await f.broadcast(reservations); await f.broadcast(await f.consents());
    const committed = (await peer.record(f.proposal.snapshot.subjectId))!.state;
    expect(committed.status).toBe('committed');
    expect((await normalizeCoordinationRecord({ ownerId: peer.identity.principal, state: committed })).state.status).toBe('frozen');
    await peer.restart(); f.clock.advance(HOUR + 1);
    await peer.must('mutiny.coordination.refresh', {});
    expect((await peer.record(f.proposal.snapshot.subjectId))!.state.status).toBe('committed');
  });

  it('previously committed coordination freezes when its actual local reservation disappears', async () => {
    const f = await scenario(2); const { reservations, holds } = await f.reserveAll();
    await f.broadcast(reservations); await f.broadcast(await f.consents());
    const peer = f.peers[0]!;
    await peer.must('bazaar.inventory.release', { holdId: holds[0], expectedRevision: 1 });
    await peer.restart(); await peer.must('mutiny.coordination.refresh', {});
    const state = (await peer.record(f.proposal.snapshot.subjectId))!.state;
    expect(state.status).toBe('frozen');
    expect(state.reason).toBe('local_reservation_lost');
    await expectLocalFreezeToRemainStable(peer, f.proposal.snapshot.subjectId, holds[0]!, 'local_reservation_lost');
  });

  it('committed coordination freezes after signed reservations expire and releases its hold', async () => {
    const f = await scenario(2); const { reservations, holds } = await f.reserveAll();
    await f.broadcast(reservations); await f.broadcast(await f.consents());
    f.clock.advance(DAY + HOUR + 1);
    const peer = f.peers[0]!;
    await peer.restart(); await peer.must('mutiny.coordination.refresh', {});
    const state = (await peer.record(f.proposal.snapshot.subjectId))!.state;
    expect(state.status).toBe('frozen');
    expect(state.reason).toBe('reservation_expired');
    const hold = await peer.storage.read(tx => tx.records.get(peer.identity.principal, inventoryHoldRepo.type, holds[0]!));
    expect((hold!.data as { state: string }).state).toBe('released');
    await expectLocalFreezeToRemainStable(peer, f.proposal.snapshot.subjectId, holds[0]!, 'reservation_expired');
  });

  it('a signed participant dropout after the consent deadline cancels committed coordination and releases holds', async () => {
    const f = await scenario(2); const { reservations, holds } = await f.reserveAll();
    await f.broadcast(reservations); await f.broadcast(await f.consents());
    f.clock.advance(HOUR + 10);
    const withdrawal = await f.peers[1]!.sign(WITHDRAWAL_TYPE, { subjectId: f.proposal.snapshot.subjectId, revisionHash: f.proposal.revisionHash, revisionNo: 1, reason: 'dropout' });
    await f.broadcast([withdrawal]);
    for (const [index, peer] of f.peers.entries()) {
      await peer.restart();
      expect((await peer.record(f.proposal.snapshot.subjectId))!.state.status).toBe('cancelled');
      const hold = await peer.storage.read(tx => tx.records.get(peer.identity.principal, inventoryHoldRepo.type, holds[index]!));
      expect((hold!.data as { state: string }).state).toBe('released');
    }
  });

  it('releases a committed cycle hold despite an unrelated stale retained want and stays cancelled after reopen', async () => {
    const f = await scenario(2); const { reservations, holds } = await f.reserveAll();
    await f.broadcast(reservations); await f.broadcast(await f.consents());
    const [local, remote] = f.peers as [Peer, Peer];
    const subjectId = f.proposal.snapshot.subjectId;
    const hold = () => local.storage.read(tx => tx.records.get(local.identity.principal, inventoryHoldRepo.type, holds[0]!));
    expect((await local.record(subjectId))!.state.status).toBe('committed');
    expect((await hold())!.data).toMatchObject({ state: 'active' });

    const unrelatedOwner = await realIdentity();
    try {
      const listingId = local.ids.next();
      const old = new Date(NOW - HOUR).toISOString();
      const unrelated = await signEnvelope(unrelatedOwner, {
        type: 'classrup.bazaar.listing/v1', createdAt: old, seq: 1, prev: null,
        payload: { ...local.listing.payload as Record<string, unknown>, listingId, ownerId: unrelatedOwner.principal, revision: 1, title: 'Unrelated item' },
      });
      const want = await signEnvelope(unrelatedOwner, {
        type: WANT_TYPE, createdAt: old, seq: 1, prev: null,
        payload: { offeringListingCid: unrelated.cid, requestedListingCid: local.listing.cid, expiresAt: new Date(NOW + 7 * DAY).toISOString() },
      });
      await local.must('discovery.listing.retain', { envelope: unrelated });
      await local.must('mutiny.want.retain', { envelope: want });
      const replacement = await signEnvelope(unrelatedOwner, {
        type: unrelated.type, createdAt: f.clock.iso(), seq: 2, prev: unrelated.cid,
        payload: { ...unrelated.payload as Record<string, unknown>, revision: 2, title: 'Revised unrelated item' },
      });
      await local.must('discovery.listing.retain', { envelope: replacement });
      const retained = await local.storage.read(tx => tx.records.get<RetainedListing>(local.identity.principal,
        retainedListingRepo.type, retainedListingId(unrelatedOwner.principal, listingId)));
      expect(retained!.data.envelopes).toEqual([replacement]);
      const savedWant = await local.storage.read(tx => tx.records.get(local.identity.principal, wantRepo.type, want.cid));
      expect(savedWant!.data).toMatchObject({ envelope: { cid: want.cid, payload: { offeringListingCid: unrelated.cid } } });

      const withdrawal = await remote.sign(WITHDRAWAL_TYPE, {
        subjectId, revisionHash: f.proposal.revisionHash, revisionNo: 1, reason: 'dropout',
      });
      await local.ingest(withdrawal);
      const cancelled = (await local.record(subjectId))!.state;
      expect(cancelled).toMatchObject({ status: 'cancelled', reason: 'dropout' });
      expect(cancelled.evidence.at(-1)!.envelope.cid).toBe(withdrawal.cid);
      expect((await hold())!.data).toMatchObject({ state: 'released' });

      await local.restart();
      await local.must('mutiny.coordination.refresh', {});
      await local.ingest(withdrawal);
      expect((await local.record(subjectId))!.state).toEqual(cancelled);
      expect((await hold())!.data).toMatchObject({ state: 'released' });
      expect((await remote.record(subjectId))!.state.status).toBe('committed');
      const remoteHold = await remote.storage.read(tx => tx.records.get(remote.identity.principal, inventoryHoldRepo.type, holds[1]!));
      expect(remoteHold!.data).toMatchObject({ state: 'active' });
    } finally { unrelatedOwner.lock(); }
  });

  it('keeps a withdrawal slot when repeated signed evidence exhausts the ordinary budget', async () => {
    const f = await scenario(2); const { reservations, holds } = await f.reserveAll();
    await f.broadcast(reservations);
    const peer = f.peers[0]!; const remote = f.peers[1]!;
    const subjectId = f.proposal.snapshot.subjectId;
    const payload = { subjectId, revisionHash: f.proposal.revisionHash, revisionNo: 1 };
    // Each valid statement has a different CID, so CID deduplication cannot stop this flood.
    for (let attempt = 0; attempt < 197; attempt++) {
      const envelope = await signEnvelope(remote.identity, { type: CONSENT_TYPE, payload, seq: 1, prev: null,
        createdAt: f.clock.iso(), ext: { attempt } });
      await peer.ingest(envelope);
    }
    const full = (await peer.record(subjectId))!;
    expect(full.state.evidence).toHaveLength(200);
    const extra = await signEnvelope(remote.identity, { type: CONSENT_TYPE, payload, seq: 1, prev: null,
      createdAt: f.clock.iso(), ext: { attempt: 197 } });
    const rejected = await peer.command('mutiny.coordination.ingest', { envelope: extra, expectedRevision: full.revision });
    expect(rejected.ok ? '' : rejected.error.code).toBe('PRECONDITION_FAILED');
    expect(await peer.record(subjectId)).toEqual(full);
    const outsider = await realIdentity();
    const forged = await signEnvelope(outsider, { type: WITHDRAWAL_TYPE, payload: { ...payload, reason: 'dropout' },
      seq: 1, prev: null, createdAt: f.clock.iso() });
    expect((await peer.command('mutiny.coordination.ingest', { envelope: forged, expectedRevision: full.revision })).ok).toBe(false);
    const withdrawal = await peer.sign(WITHDRAWAL_TYPE, { ...payload, reason: 'cancel' });
    await peer.ingest(withdrawal);
    const cancelled = (await peer.record(subjectId))!.state;
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.evidence).toHaveLength(201);
    expect(cancelled.evidence.at(-1)!.envelope.cid).toBe(withdrawal.cid);
    expect(coordinationSchema.safeParse({ ...cancelled, status: 'proposed' }).success).toBe(false);
    expect(coordinationSchema.safeParse({ ...cancelled, evidence: [...full.state.evidence, { envelope: extra, receivedAtLocal: NOW }] }).success).toBe(false);
    expect(coordinationSchema.safeParse({ ...cancelled, evidence: [...cancelled.evidence, cancelled.evidence.at(-1)!] }).success).toBe(false);
    expect((await validateCoordinationRecord(cancelled)).status).toBe('cancelled');
    await peer.restart();
    await peer.must('mutiny.coordination.refresh', {});
    expect((await peer.record(subjectId))!.state.status).toBe('cancelled');
    const hold = await peer.storage.read(tx => tx.records.get(peer.identity.principal, inventoryHoldRepo.type, holds[0]!));
    expect((hold!.data as { state: string }).state).toBe('released');
  }, 60000);

  it('a failure after hold release rolls back coordination and inventory together', async () => {
    let releaseFails = false;
    const f = await scenario(2, () => releaseFails); const { reservations, holds } = await f.reserveAll();
    await f.broadcast(reservations); await f.broadcast(await f.consents());
    const peer = f.peers[0]!; const subjectId = f.proposal.snapshot.subjectId;
    const before = (await peer.record(subjectId))!;
    const withdrawal = await f.peers[1]!.sign(WITHDRAWAL_TYPE, { subjectId, revisionHash: f.proposal.revisionHash, revisionNo: 1, reason: 'dropout' });
    releaseFails = true;
    const rejected = await peer.command('mutiny.coordination.ingest', { envelope: withdrawal, expectedRevision: before.revision });
    expect(rejected.ok).toBe(false);
    expect(await peer.record(subjectId)).toEqual(before);
    const hold = await peer.storage.read(tx => tx.records.get(peer.identity.principal, inventoryHoldRepo.type, holds[0]!));
    expect((hold!.data as { state: string }).state).toBe('active');
    releaseFails = false;
    await peer.ingest(withdrawal);
    expect((await peer.record(subjectId))!.state.status).toBe('cancelled');
  });

  it('actual Bazaar tombstone prevents matching after unpublish', async () => {
    const f = await scenario(2); const peer = f.peers[0]!;
    const result = await peer.must('bazaar.listing.unpublish', { listingId: peer.listingId, expectedRevision: 2 }) as { envelope: unknown };
    const graph = await admitSignedGraph([...f.peers.map(p => p.listing), result.envelope], f.wants, { now: NOW, localPrincipal: peer.identity.principal, optedIn: true, includeUnknownIdentities: true });
    expect(graph.edges).toHaveLength(0);
  });
});
