import { expect, test } from '@playwright/test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

// Native counterpart of the signed regressions in mutiny-persistence.test.ts.
// Actual identities, signatures, vault encryption and IndexedDB are used;
// graph and post-release failures are injected through the domain ports.
let bundle = '';
test.beforeAll(async () => {
  const result = await build({ stdin: { contents: `
import { canonicalJson, createBus, createRegistry, createFakeClock, createDeterministicIds, type Bus, type Storage, type CommandContext, type IdGen, type Result, type CommandOutcome, type AppError } from './packages/kernel/src/index.ts';
import { didFromPublicKey, type UnlockedIdentity } from './packages/identity/src/index.ts';
import { signEnvelope, verifyEnvelope, type VerifiedEnvelope } from './packages/federation/src/index.ts';
import { bazaarDefinitions, inventoryHoldRepo, ownReservationExists, publicationRepo, releaseSubjectReservations } from './packages/bazaar/src/index.ts';
import { discoveryDefinitions, retainedListingId, retainedListingRepo, type RetainedListing } from './packages/discovery/src/index.ts';
import { admitSignedGraph, WANT_TYPE } from './packages/mutiny/src/cycle_matching/admission.ts';
import { discoverCycles } from './packages/mutiny/src/cycle_matching/index.ts';
import { prepareProposal, CONSENT_TYPE, PROPOSAL_TYPE, RESERVATION_TYPE, WITHDRAWAL_TYPE, type Proposal } from './packages/mutiny/src/trade_proposals/index.ts';
import { mutinyDefinitions, coordinationRepo, coordinationSchema, wantRepo, validateCoordinationRecord, normalizeCoordinationRecord } from './packages/mutiny/src/trade_proposals/repository.ts';


import { openVault } from './packages/vault/src/index.ts';
const NOW = Date.parse('2026-11-09T12:00:00.000Z');
const HOUR = 3600000;
const DAY = 24 * HOUR;
const CATEGORY = '0192f3a4-0000-7000-8000-000000000999';
const passphrase = 'synthetic native Mutiny qualification only';
const vaults = [];
function check(condition, label) { if (!condition) throw new Error(label); }
// The reused domain cases assert primitives, plain canonical records, array length,
// and the shallow hold state. No unsupported matcher silently succeeds.
function expect(actual) {
  return {
    toBe(expected) { check(Object.is(actual, expected), 'primitive assertion failed'); },
    toEqual(expected) { check(Object.is(actual, expected) || (actual !== undefined && expected !== undefined && canonicalJson(actual) === canonicalJson(expected)), 'canonical equality failed'); },
    toHaveLength(expected) { check(Array.isArray(actual) && actual.length === expected, 'array length assertion failed'); },
    toMatchObject(expected) { check(actual != null && Object.entries(expected).every(([key, value]) => Object.hasOwn(actual, key) && Object.is(actual[key], value)), 'hold state assertion failed'); },
  };
}
async function rawRecords(name) {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open('classrup-vault:' + name);
    req.onupgradeneeded = () => req.transaction.abort();
    req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const req = db.transaction('records').objectStore('records').getAll();
      req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
    });
  } finally { db.close(); }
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
  const peers: Peer[] = [];
  for (let index = 0; index < size; index++) {
    const clock = independentClocks ? createFakeClock(NOW - HOUR) : sharedClock;
    const ids = createDeterministicIds({ seed: index + 41, now: () => clock.now() });
    const name = \`review-mutiny-\${size}-\${index}\`;
    let vault = await openVault({ name, indexedDB, clock });
    vaults.push(vault);
    let session = await vault.create(passphrase);
    let identity = session.identity;
    let storage = session.storage;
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
        const released = releaseSubjectReservations(ctx, subjectId);
        if (!released.ok) throw new Error('Hold release failed');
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
      if (!result.ok) throw new Error(\`\${name}: \${JSON.stringify(result.error)}\`);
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
    await must('bazaar.listing.create', { listingId, kind: 'sell', title: \`Item \${index}\`, description: \`Public item description number \${index}\`, categoryId: CATEGORY, condition: 'good', regionCell: 'c2b2q', barterOptIn: true, value: { amount: '100', currency: 'CAD' } });
    const published = await must('bazaar.listing.publish', { listingId, expectedRevision: 1 }) as { envelope: unknown };
    const listing = await verifyEnvelope(published.envelope, { now: clock.now() });
    peers.push({ get identity() { return identity; }, ids, clock, sign, command, must, ingest, record, listingId, listing, get storage() { return storage; },
      async restart() {
        const principal = identity.principal;
        const oldStorage = storage;
        await session.lock();
        let revoked = false;
        try { await oldStorage.read(() => null); } catch { revoked = true; }
        check(revoked, 'old vault session revoked');
        const rows = await rawRecords(name);
        check(rows.some(row => row?.format === 'classrup.storage-row/v1'), 'native encrypted records present');
        check(!JSON.stringify(rows).includes('Public item description number'), 'no synthetic listing plaintext');
        vault = await openVault({ name, indexedDB, clock });
        vaults.push(vault);
        session = await vault.unlock(passphrase);
        check(session.principal === principal, 'authenticated principal after reopen');
        identity = session.identity;
        storage = session.storage;
        bus = attach();
      },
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

async function withdrawal() {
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
    // Verify rollback after authenticated native reopen, then retry the same signed evidence.
    await peer.restart();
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
}

async function finalConsent() {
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
    await peer.restart();
    expect(await peer.record(subjectId)).toEqual(before);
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
}


async function consentTimeout() {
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
}

export async function run(mode) {
  try {
    check(indexedDB instanceof IDBFactory && isSecureContext, 'native secure browser');
    if (mode === 'withdrawal') await withdrawal();
    else if (mode === 'consent') await finalConsent();
    else if (mode === 'timeout') await consentTimeout();
    else throw new Error('Unexpected fixture mode');
    return { mode, native: true, secure: true };
  } finally { for (const vault of vaults) await vault.close(); }
}
`, loader: 'ts',
      resolveDir: fileURLToPath(new URL('../../', import.meta.url)) },
    bundle: true, platform: 'browser', target: 'es2022', format: 'iife',
    globalName: '__mutinyRecoveryNativeTest', write: false,
    define: { 'import.meta.url': 'document.baseURI' },
    footer: { js: "document.documentElement.dataset.mutinyRecoveryReady = 'true';" },
  });
  bundle = result.outputFiles[0]!.text;
});
for (const mode of ['withdrawal', 'consent', 'timeout'] as const) {
  test('native encrypted Mutiny recovery: ' + mode, async ({ page }) => {
    const production = await page.request.get('/');
    expect(production.ok()).toBe(true);
    const policy = production.headers()['content-security-policy'];
    expect(policy).toContain("script-src 'self'");
    expect(policy).not.toMatch(/'unsafe-(?:eval|inline)'/);
    const html = '<!doctype html><html lang="en"><head><meta charset="utf-8">'
      + '<script defer src="/__mutiny_recovery_native_test.js"></script></head><body></body></html>';
    await page.route('**/__mutiny_recovery_native_test.html', route => route.fulfill({ status: 200,
      headers: { ...production.headers(), 'content-length': String(Buffer.byteLength(html)) }, body: html }));
    await page.route('**/__mutiny_recovery_native_test.js', route => route.fulfill({ contentType: 'application/javascript', body: bundle }));
    const response = await page.goto('/__mutiny_recovery_native_test.html');
    expect(response?.headers()['content-security-policy']).toBe(policy);
    await expect(page.locator('html')).toHaveAttribute('data-mutiny-recovery-ready', 'true');
    expect(await page.evaluate(async mode => {
      const fixture = (window as unknown as { __mutinyRecoveryNativeTest: { run(mode: string): Promise<unknown> } }).__mutinyRecoveryNativeTest;
      return fixture.run(mode);
    }, mode)).toEqual({ mode, native: true, secure: true });
  });
}
