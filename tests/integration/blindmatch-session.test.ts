import { testDid } from '../../packages/kernel/src/testing/did.ts';
import { describe, expect, it, vi } from 'vitest';
import { createFakeClock, createMemoryDriver, createStorage, type AppError, type Result } from '../../packages/kernel/src/index.ts';
import { publicListingSchema, type RetainedListing } from '../../packages/discovery/src/index.ts';
import { createLocalIntentStore, createLocalMatchSession,
  type LocalCandidateRequest, type LocalIntentStore, type LocalMatchSessionOptions } from '../../packages/blindmatch/src/index.ts';

const NOW = Date.UTC(2026, 10, 26, 12);
const OWNER = testDid('local-owner');
const PEER = testDid('public-peer');
const INTENT_ID = '00000000-0000-4000-8000-000000000001';
const LISTING_ID = '0195aaaa-0000-7000-8000-000000000001';
const EXPIRY = new Date(NOW + 60_000).toISOString();
const content = { criteria: { query: 'private-canary', price: { currency: 'CAD', max: '9007199254740993' } }, expiresAt: EXPIRY };
function value<T>(result: Result<T, AppError>): T { if (!result.ok) throw new Error(result.error.code); return result.value; }
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(accept => { resolve = accept; });
  return { promise, resolve };
}
/** A synthetic output from the verified public-cache boundary, not cryptographic verification. */
function candidate(expiresAt = EXPIRY): RetainedListing {
  const projection = publicListingSchema.parse({ listingId: LISTING_ID, ownerId: PEER, revision: 1,
    kind: 'sell', title: 'Private-canary bicycle', description: 'Synthetic public description',
    categoryId: '0195aaaa-0000-7000-8000-000000000002', condition: 'good', tags: ['bicycle'],
    locale: 'en', regionCell: 'u4pru', barterOptIn: false, availability: 'available',
    value: { currency: 'CAD', amount: '100' }, expiresAt });
  return { ownerId: PEER, listingId: LISTING_ID, remoteRevision: 1, cid: 'synthetic-public-cid', projection,
    envelopes: [{ syntheticFixture: true }], evidenceCids: ['synthetic-public-cid'],
    observedAt: new Date(NOW - 1000).toISOString(), conflicted: false };
}
const refs = [{ ownerId: PEER, listingId: LISTING_ID, revision: 1, cid: 'synthetic-public-cid' }];

async function setup() {
  const clock = createFakeClock(NOW), durable = new Map<string, unknown>();
  const storage = createStorage(createMemoryDriver({ async persist(changes) {
    for (const change of changes) {
      const key = `${change.table}/${change.key}`;
      if (change.row === undefined) durable.delete(key); else durable.set(key, structuredClone(change.row));
    }
  } }));
  let current = true;
  const isCurrent = () => current;
  const store = createLocalIntentStore({ storage, principal: OWNER, clock, isCurrent, enabled: true, randomId: () => INTENT_ID });
  const created = value(await store.create(content));
  const active = value(await store.setState({ id: created.id, expectedRevision: created.revision, state: 'active' }));
  const request = { id: active.id, expectedRevision: active.revision };
  const session = (overrides: Partial<LocalMatchSessionOptions> = {}) => createLocalMatchSession({
    intents: store, principal: OWNER, clock, isCurrent, enabled: true,
    loadCandidates: async () => [candidate()], ...overrides,
  });
  return { clock, storage, durable, store, active, request, isCurrent, session, lock: () => { current = false; } };
}

describe('private local matching session composition', () => {
  it('defaults disabled, refuses confidential modes and performs no candidate load', async () => {
    const h = await setup(), loader = vi.fn(async (_request: LocalCandidateRequest) => [candidate()]);
    const disabled = createLocalMatchSession({ intents: h.store, principal: OWNER, clock: h.clock,
      isCurrent: h.isCurrent, loadCandidates: loader });
    expect(await disabled.match(h.request)).toMatchObject({ ok: false, error: { code: 'FEATURE_DISABLED' } });
    const enabled = h.session({ loadCandidates: loader });
    for (const mode of ['bilateral-confidential', 'advanced-confidential']) {
      expect(await enabled.match({ ...h.request, mode })).toMatchObject({ ok: false, error: { code: 'DEPENDENCY_UNAVAILABLE' } });
    }
    expect(loader).not.toHaveBeenCalled();
  });

  it('requires literal true enablement and rejects truthy malformed configuration before reads or loads', async () => {
    const h = await setup(), loader = vi.fn(async () => [candidate()]);
    const read = vi.spyOn(h.store, 'read');
    for (const enabled of ['false', {}, 1]) {
      const session = h.session({ enabled: enabled as unknown as boolean, loadCandidates: loader });
      expect(await session.match(h.request)).toMatchObject({ ok: false, error: { code: 'FEATURE_DISABLED' } });
    }
    expect(read).not.toHaveBeenCalled();
    expect(loader).not.toHaveBeenCalled();
  });

  it('loads with only a fixed limit and cancellation signal, returns public references and persists nothing', async () => {
    const h = await setup(), loader = vi.fn(async (_request: LocalCandidateRequest) => [candidate()]);
    const network = vi.spyOn(globalThis, 'fetch');
    const log = vi.spyOn(console, 'log'), warn = vi.spyOn(console, 'warn'), error = vi.spyOn(console, 'error');
    const before = value(await h.store.read(INTENT_ID)), beforePersistence = structuredClone([...h.durable]);
    try {
      const result = await h.session({ loadCandidates: loader }).match(h.request);
      expect(result).toEqual({ ok: true, value: { mode: 'local', intentRevision: 2, items: refs } });
      expect(loader).toHaveBeenCalledTimes(1);
      const args = loader.mock.calls[0]!;
      expect(args).toHaveLength(1);
      expect(Object.keys(args[0]!).sort()).toEqual(['limit', 'signal']);
      expect(args[0]).toMatchObject({ limit: 128, signal: expect.any(AbortSignal) });
      expect(JSON.stringify(args)).not.toMatch(/private-canary|9007199254740993|00000000-0000-4000-8000-000000000001/);
      expect(JSON.stringify(result)).not.toMatch(/private-canary|9007199254740993|criteria|reason|score/);
      expect(value(await h.store.read(INTENT_ID))).toEqual(before);
      expect([...h.durable]).toEqual(beforePersistence);
      expect(await h.storage.read(tx => tx.sync.list({}))).toEqual([]);
      expect(network).not.toHaveBeenCalled(); expect(log).not.toHaveBeenCalled(); expect(warn).not.toHaveBeenCalled(); expect(error).not.toHaveBeenCalled();
    } finally { network.mockRestore(); log.mockRestore(); warn.mockRestore(); error.mockRestore(); }
  });

  it('CTR-ERR-001:ERR-4 requires an owned active, current revision before loading candidates', async () => {
    const h = await setup(), loader = vi.fn(async () => [candidate()]);
    const session = h.session({ loadCandidates: loader });
    expect(await session.match({ ...h.request, expectedRevision: 1 })).toMatchObject({ ok: false, error: { code: 'CONFLICT_REVISION' } });
    const other = h.session({ principal: testDid('other'), loadCandidates: loader });
    // CTR-ERR-001:ERR-4: a private intent of another principal is hidden, not refused.
    expect(await other.match(h.request)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    const paused = value(await h.store.setState({ ...h.request, state: 'paused' }));
    expect(await session.match({ id: paused.id, expectedRevision: paused.revision })).toMatchObject({ ok: false, error: { code: 'PRECONDITION_FAILED' } });
    expect(loader).not.toHaveBeenCalled();
  });

  it.each(['lock', 'pause', 'erase', 'revise', 'expire'] as const)('rejects a candidate result delayed past %s', async action => {
    const h = await setup(), ready = deferred<void>(), loaded = deferred<readonly unknown[]>();
    const session = h.session({ loadCandidates: async () => { ready.resolve(); return loaded.promise; } });
    const pending = session.match(h.request);
    await ready.promise;
    if (action === 'lock') h.lock();
    if (action === 'pause') value(await h.store.setState({ ...h.request, state: 'paused' }));
    if (action === 'erase') value(await h.store.erase(h.request));
    if (action === 'revise') value(await h.store.revise({ ...h.request, ...content, criteria: { query: 'changed' } }));
    if (action === 'expire') h.clock.set(EXPIRY);
    loaded.resolve([candidate()]);
    const result = await pending;
    expect(result).toMatchObject({ ok: false, error: { code: action === 'expire' ? 'EXPIRED' : 'PRECONDITION_FAILED' } });
    expect(result).not.toHaveProperty('value');
  });

  it('rereads the durable revision after a second store changes the same intent', async () => {
    const h = await setup(), ready = deferred<void>(), loaded = deferred<readonly unknown[]>();
    const session = h.session({ loadCandidates: async () => { ready.resolve(); return loaded.promise; } });
    const pending = session.match(h.request);
    await ready.promise;
    const second = createLocalIntentStore({ storage: h.storage, principal: OWNER, clock: h.clock, isCurrent: h.isCurrent, enabled: true });
    const revised = value(await second.revise({ ...h.request, ...content, criteria: { query: 'other criteria' } }));
    value(await second.setState({ id: revised.id, expectedRevision: revised.revision, state: 'active' }));
    loaded.resolve([candidate()]);
    expect(await pending).toMatchObject({ ok: false, error: { code: 'CONFLICT_REVISION' } });
  });

  it('settles cancellation even when the candidate adapter never resolves or honors abort', async () => {
    const h = await setup(), ready = deferred<void>();
    let observed: AbortSignal | undefined;
    const session = h.session({ loadCandidates: async request => { observed = request.signal; ready.resolve(); return new Promise(() => undefined); } });
    const pending = session.match(h.request);
    await ready.promise;
    session.cancel();
    expect(await pending).toMatchObject({ ok: false, error: { code: 'PRECONDITION_FAILED' } });
    expect(observed?.aborted).toBe(true);
  });

  it.each([1, 2])('settles cancellation during intent read %s without awaiting that read or releasing late results', async heldRead => {
    const h = await setup(), ready = deferred<void>(), release = deferred<void>();
    let reads = 0;
    const delayed: LocalIntentStore = { ...h.store, async read(id) {
      const result = await h.store.read(id);
      if (++reads === heldRead) { ready.resolve(); await release.promise; }
      return result;
    } };
    const loader = vi.fn(async () => [candidate()]);
    const session = h.session({ intents: delayed, loadCandidates: loader });
    const pending = session.match(h.request);
    await ready.promise;
    session.cancel();
    try {
      // Cancellation is locally settled in microtasks; the underlying read remains deliberately held.
      const settled = await Promise.race([pending, new Promise<'still-pending'>(resolve => setTimeout(() => resolve('still-pending'), 0))]);
      expect(settled).toMatchObject({ ok: false, error: { code: 'PRECONDITION_FAILED' } });
      expect(settled).not.toHaveProperty('value');
      expect(loader).toHaveBeenCalledTimes(heldRead - 1);
    } finally { release.resolve(); }
    expect(await pending).toMatchObject({ ok: false, error: { code: 'PRECONDITION_FAILED' } });
    // A late completion of the cancelled read cannot prevent a fresh explicit request.
    expect(await session.match(h.request)).toEqual({ ok: true, value: { mode: 'local', intentRevision: 2, items: refs } });
    expect(loader).toHaveBeenCalledTimes(heldRead);
  });

  it('honors pre-existing and in-flight caller AbortSignals without waiting for the adapter', async () => {
    const h = await setup(), ready = deferred<void>();
    const loader = vi.fn(async () => { ready.resolve(); return new Promise<readonly unknown[]>(() => undefined); });
    const session = h.session({ loadCandidates: loader });
    const early = new AbortController(); early.abort('private abort reason');
    expect(await session.match(h.request, { signal: early.signal })).toMatchObject({ ok: false, error: { code: 'PRECONDITION_FAILED' } });
    expect(loader).not.toHaveBeenCalled();
    const later = new AbortController();
    const pending = session.match(h.request, { signal: later.signal });
    await ready.promise;
    later.abort('private abort reason');
    const result = await pending;
    expect(result).toMatchObject({ ok: false, error: { code: 'PRECONDITION_FAILED' } });
    expect(JSON.stringify(result)).not.toContain('private abort reason');
  });

  it('supersedes a stuck request and lets only the current request return', async () => {
    const h = await setup(), ready = deferred<void>();
    let calls = 0;
    const session = h.session({ loadCandidates: async () => {
      if (++calls === 1) { ready.resolve(); return new Promise(() => undefined); }
      return [candidate()];
    } });
    const first = session.match(h.request);
    await ready.promise;
    const second = session.match(h.request);
    expect(await first).toMatchObject({ ok: false, error: { code: 'PRECONDITION_FAILED' } });
    expect(await second).toEqual({ ok: true, value: { mode: 'local', intentRevision: 2, items: refs } });
    expect(calls).toBe(2);
  });

  it('withholds matches when the configured block policy returns no list', async () => {
    const h = await setup();
    const session = h.session({ blockedOwners: () => undefined as unknown as readonly string[] });
    expect(await session.match(h.request)).toMatchObject({ ok: false, error: { code: 'DEPENDENCY_UNAVAILABLE' } });
  });

  it('contains malformed request getters, adapter errors and policy exceptions', async () => {
    const h = await setup(), loader = vi.fn(async () => [candidate()]);
    const bad = { get id() { throw new Error('private getter canary'); }, expectedRevision: 2 };
    const malformed = await h.session({ loadCandidates: loader }).match(bad);
    expect(malformed).toMatchObject({ ok: false, error: { code: 'VALIDATION_FAILED' } });
    expect(loader).not.toHaveBeenCalled();
    const unavailable = await h.session({ loadCandidates: async () => { throw new Error('private adapter canary'); } }).match(h.request);
    expect(unavailable).toMatchObject({ ok: false, error: { code: 'DEPENDENCY_UNAVAILABLE' } });
    const failedPolicy = await h.session({ blockedOwners: () => { throw new Error('private policy canary'); } }).match(h.request);
    expect(failedPolicy).toMatchObject({ ok: false, error: { code: 'DEPENDENCY_UNAVAILABLE' } });
    expect(JSON.stringify([malformed, unavailable, failedPolicy])).not.toContain('canary');
  });

  it('refuses an already expired intent before reading candidates or block policy', async () => {
    const h = await setup(), loader = vi.fn(async () => [candidate()]), policy = vi.fn(() => []);
    h.clock.set(EXPIRY);
    const result = await h.session({ loadCandidates: loader, blockedOwners: policy }).match(h.request);
    expect(result).toMatchObject({ ok: false, error: { code: 'EXPIRED' } });
    expect(loader).not.toHaveBeenCalled();
    expect(policy).not.toHaveBeenCalled();
  });

  it.each([-1, 0, 1])('checks intent expiry after the final block policy read (expiry offset %i ms)', async offset => {
    const h = await setup(), expiry = Date.parse(EXPIRY);
    const session = h.session({
      loadCandidates: async () => [candidate(new Date(expiry + 60_000).toISOString())],
      blockedOwners: () => { h.clock.set(expiry + offset); return []; },
    });
    const result = await session.match(h.request);
    if (offset < 0) expect(result).toEqual({ ok: true, value: { mode: 'local', intentRevision: 2, items: refs } });
    else expect(result).toMatchObject({ ok: false, error: { code: 'EXPIRED' } });
  });

  it('filters a listing expiring during the final block policy read while the intent remains active', async () => {
    const h = await setup();
    const session = h.session({
      loadCandidates: async () => [candidate(new Date(NOW + 1000).toISOString())],
      blockedOwners: () => { h.clock.advance(1000); return []; },
    });
    expect(await session.match(h.request)).toEqual({ ok: true, value: { mode: 'local', intentRevision: 2, items: [] } });
  });

  it.each(['candidate-expiry', 'block'] as const)('applies %s that changes during the final awaited read', async change => {
    const h = await setup(), finalRead = deferred<void>(), release = deferred<void>();
    let reads = 0, blocked: readonly string[] = [];
    const delayed: LocalIntentStore = { ...h.store, async read(id) {
      const result = await h.store.read(id);
      if (++reads === 2) { finalRead.resolve(); await release.promise; }
      return result;
    } };
    const session = h.session({ intents: delayed, blockedOwners: () => blocked,
      loadCandidates: async () => [candidate(new Date(NOW + 1000).toISOString())] });
    const pending = session.match(h.request);
    await finalRead.promise;
    if (change === 'candidate-expiry') h.clock.advance(1000);
    else blocked = [PEER];
    release.resolve();
    expect(await pending).toEqual({ ok: true, value: { mode: 'local', intentRevision: 2, items: [] } });
  });

  it.each(['load', 'read', 'policy', 'restored-after-load', 'forward-then-back'] as const)('refuses an observed in-flight clock rollback at %s', async phase => {
    const h = await setup();
    let reads = 0;
    const delayed: LocalIntentStore = { ...h.store, async read(id) {
      const row = await h.store.read(id);
      if (++reads === 2) {
        if (phase === 'read') h.clock.set(NOW - 1000);
        if (phase === 'restored-after-load') h.clock.set(NOW);
      }
      return row;
    } };
    const session = h.session({ intents: delayed,
      loadCandidates: async () => {
        if (phase === 'load' || phase === 'restored-after-load') h.clock.set(NOW - 1000);
        if (phase === 'forward-then-back') h.clock.set(NOW + 10000);
        return [candidate(new Date(NOW - 1).toISOString())];
      },
      blockedOwners: () => {
        if (phase === 'policy') h.clock.set(NOW - 1000);
        if (phase === 'forward-then-back') h.clock.set(NOW + 1000);
        return [];
      },
    });
    const before = structuredClone([...h.durable]);
    const result = await session.match(h.request);
    expect(result).toMatchObject({ ok: false, error: { code: 'PRECONDITION_FAILED' } });
    expect(result).not.toHaveProperty('value');
    expect([...h.durable]).toEqual(before);
  });

  it.each(['load', 'read'] as const)('does not revive an intent observed expired after %s', async phase => {
    const h = await setup();
    let reads = 0;
    const delayed: LocalIntentStore = { ...h.store, async read(id) {
      const row = await h.store.read(id);
      if (++reads === 2 && phase === 'read') h.clock.set(EXPIRY);
      return row;
    } };
    const session = h.session({ intents: delayed,
      loadCandidates: async () => { if (phase === 'load') h.clock.set(EXPIRY); return [candidate()]; },
      blockedOwners: () => { h.clock.set(NOW + 1); return []; },
    });
    expect(await session.match(h.request)).toMatchObject({ ok: false, error: { code: 'EXPIRED' } });
  });

  it('allows a fresh explicit match after a failed rollback job without persisting clock history', async () => {
    const h = await setup();
    let first = true;
    const before = structuredClone([...h.durable]);
    const session = h.session({ loadCandidates: async () => {
      if (first) { first = false; h.clock.set(NOW - 1000); }
      return [candidate()];
    } });
    expect(await session.match(h.request)).toMatchObject({ ok: false, error: { code: 'PRECONDITION_FAILED' } });
    h.clock.set(NOW);
    expect(await session.match(h.request)).toEqual({ ok: true, value: { mode: 'local', intentRevision: 2, items: refs } });
    expect([...h.durable]).toEqual(before);
  });

  it.each([NOW, NOW + 60_000])('refuses rollback across the first durable intent read from %s', async start => {
    const h = await setup();
    const clock = createFakeClock(start);
    const loader = vi.fn(async () => [candidate(new Date(NOW - 1).toISOString())]);
    const delayed: LocalIntentStore = { ...h.store, async read(id) {
      const result = await h.store.read(id);
      clock.set(NOW - 1000);
      return result;
    } };
    const before = structuredClone([...h.durable]);
    const session = h.session({ intents: delayed, clock, loadCandidates: loader });
    const result = await session.match(h.request);
    expect(result).toMatchObject({ ok: false, error: { code: 'PRECONDITION_FAILED' } });
    expect(result).not.toHaveProperty('value');
    expect(loader).not.toHaveBeenCalled();
    expect([...h.durable]).toEqual(before);
  });

  it.each([NaN, Infinity, -1, NOW + 0.5, 8_640_000_000_000_001])('rejects invalid initial session time %s before a durable read', async start => {
    const h = await setup();
    const clock = createFakeClock(start);
    const read = vi.fn(async (id: unknown) => { clock.set(NOW); return h.store.read(id); });
    const loader = vi.fn(async () => [candidate()]);
    const session = h.session({ intents: { ...h.store, read }, clock, loadCandidates: loader });
    expect(await session.match(h.request)).toMatchObject({ ok: false, error: { code: 'VALIDATION_FAILED' } });
    expect(read).not.toHaveBeenCalled();
    expect(loader).not.toHaveBeenCalled();
  });

  it.each([NOW, NOW + 1, NOW + 60_000])('preserves forward-time admission across the first read at %s', async end => {
    const h = await setup();
    const clock = createFakeClock(NOW);
    const delayed: LocalIntentStore = { ...h.store, async read(id) {
      const result = await h.store.read(id);
      clock.set(end);
      return result;
    } };
    const loader = vi.fn(async () => [candidate()]);
    const result = await h.session({ intents: delayed, clock, loadCandidates: loader }).match(h.request);
    if (end >= Date.parse(EXPIRY)) {
      expect(result).toMatchObject({ ok: false, error: { code: 'EXPIRED' } });
      expect(loader).not.toHaveBeenCalled();
    } else {
      expect(result).toEqual({ ok: true, value: { mode: 'local', intentRevision: 2, items: refs } });
      expect(loader).toHaveBeenCalledTimes(1);
    }
  });
});

describe('local matching reentrant cancellation and epoch-port failure', () => {
  const stopped = { ok: false, error: { code: 'PRECONDITION_FAILED' } };
  const matched = { ok: true, value: { mode: 'local', intentRevision: 2, items: refs } };

  it.each(['cancel', 'supersede'] as const)('keeps the newest explicitly requested job across %s abort callbacks', async action => {
    const h = await setup(), ready = deferred<void>();
    let nested: ReturnType<ReturnType<typeof createLocalMatchSession>['match']> | undefined;
    let loads = 0;
    const session = h.session({ loadCandidates: async ({ signal }) => {
      if (++loads === 1) {
        signal.addEventListener('abort', () => { nested = session.match(h.request); }, { once: true });
        ready.resolve();
        return new Promise<readonly unknown[]>(() => undefined);
      }
      return [candidate()];
    } });
    const before = structuredClone([...h.durable]);
    const old = session.match(h.request);
    await ready.promise;
    const middle = action === 'supersede' ? session.match(h.request) : undefined;
    if (action === 'cancel') session.cancel();
    expect(await old).toMatchObject(stopped);
    if (middle) expect(await middle).toMatchObject(stopped);
    expect(nested).toBeDefined();
    expect(await nested).toEqual(matched);
    expect(loads).toBe(2);
    expect([...h.durable]).toEqual(before);
  });

  it('keeps a cancellation issued by an abort listener during supersession', async () => {
    const h = await setup(), ready = deferred<void>();
    let loads = 0;
    const session = h.session({ loadCandidates: async ({ signal }) => {
      if (++loads === 1) {
        signal.addEventListener('abort', () => session.cancel(), { once: true });
        ready.resolve();
        return new Promise<readonly unknown[]>(() => undefined);
      }
      return [candidate()];
    } });
    const old = session.match(h.request);
    await ready.promise;
    const next = session.match(h.request);
    expect(await old).toMatchObject(stopped);
    expect(await next).toMatchObject(stopped);
    expect(loads).toBe(1);
  });

  it('contains an initial epoch port failure, removes the abort listener and permits a fresh call', async () => {
    const h = await setup(), external = new AbortController();
    const add = vi.spyOn(external.signal, 'addEventListener'), remove = vi.spyOn(external.signal, 'removeEventListener');
    const loader = vi.fn(async () => [candidate()]);
    let first = true;
    const intents: LocalIntentStore = { ...h.store, epoch() {
      if (first) { first = false; throw new Error('synthetic-private-fixture'); }
      return h.store.epoch();
    } };
    const session = h.session({ intents, loadCandidates: loader });
    try {
      expect(await session.match(h.request, { signal: external.signal })).toMatchObject({ ok: false, error: { code: 'DEPENDENCY_UNAVAILABLE' } });
      expect(add).toHaveBeenCalledTimes(1);
      expect(remove).toHaveBeenCalledTimes(1);
      expect(remove.mock.calls[0]?.slice(0, 2)).toEqual(add.mock.calls[0]?.slice(0, 2));
      expect(loader).not.toHaveBeenCalled();
      expect(await session.match(h.request)).toEqual(matched);
    } finally { add.mockRestore(); remove.mockRestore(); }
  });

  it.each(['throw', 'cancel'] as const)('does not release references when the final epoch port causes %s', async action => {
    const h = await setup();
    let samples = 0;
    const intents: LocalIntentStore = { ...h.store, epoch() {
      if (++samples >= 5) {
        if (action === 'throw') throw new Error('synthetic-private-fixture');
        session.cancel();
      }
      return h.store.epoch();
    } };
    const session = h.session({ intents });
    const before = structuredClone([...h.durable]);
    const result = await session.match(h.request);
    expect(result).toMatchObject(stopped);
    expect(result).not.toHaveProperty('value');
    expect([...h.durable]).toEqual(before);
  });

  it('does not read or load when an external abort occurs during initial epoch capture', async () => {
    const h = await setup(), external = new AbortController();
    const read = vi.fn((id: unknown) => h.store.read(id)), loader = vi.fn(async () => [candidate()]);
    const intents: LocalIntentStore = { ...h.store, read, epoch() { external.abort(); return h.store.epoch(); } };
    const session = h.session({ intents, loadCandidates: loader });
    expect(await session.match(h.request, { signal: external.signal })).toMatchObject(stopped);
    expect(read).not.toHaveBeenCalled();
    expect(loader).not.toHaveBeenCalled();
  });
});

// Regression cases prepared from the isolated late-settlement qualification.
// The setup below is the existing native memory-backed intent-store fixture.
describe('local matching retired dependency settlement', () => {
  const stopped = { ok: false, error: { code: 'PRECONDITION_FAILED' } };
  const matched = { ok: true, value: { mode: 'local', intentRevision: 2, items: refs } };
  const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

  it.each([
    ['cancel', 'resolve'], ['cancel', 'reject'],
    ['supersede', 'resolve'], ['supersede', 'reject'],
  ] as const)('keeps the reentrant successor pending after %s and retired load %s', async (action, settlement) => {
    const h = await setup(), ready = deferred<void>(), successorReady = deferred<void>();
    const retired = deferred<readonly unknown[]>(), successor = deferred<readonly unknown[]>();
    let rejectRetired!: (reason: Error) => void;
    const retiredFailure = new Promise<never>((_, reject) => { rejectRetired = reject; });
    let nested: ReturnType<ReturnType<typeof createLocalMatchSession>['match']> | undefined;
    let loads = 0, reads = 0, successorSignal: AbortSignal | undefined;
    const before = structuredClone([...h.durable]);
    const intents: LocalIntentStore = { ...h.store, read(id) { reads++; return h.store.read(id); } };
    const session = h.session({ intents, loadCandidates: async ({ signal, limit }) => {
      expect(limit).toBe(128);
      if (++loads === 1) {
        signal.addEventListener('abort', () => { nested = session.match(h.request); }, { once: true });
        ready.resolve();
        return Promise.race([retired.promise, retiredFailure]);
      }
      if (loads === 2) {
        successorSignal = signal;
        successorReady.resolve();
        return successor.promise;
      }
      throw new Error('unexpected fixture load');
    } });
    const old = session.match(h.request);
    try {
      await ready.promise;
      const middle = action === 'supersede' ? session.match(h.request) : undefined;
      if (action === 'cancel') session.cancel();
      expect(await old).toMatchObject(stopped);
      expect(nested).toBeDefined();
      if (!nested) throw new Error('successor was not requested');
      expect(await Promise.race([successorReady.promise.then(() => 'ready'), nested.then(() => 'settled')])).toBe('ready');
      if (middle) expect(await middle).toMatchObject(stopped);
      let settled = false;
      void nested.then(() => { settled = true; });
      if (settlement === 'resolve') retired.resolve([candidate()]);
      else rejectRetired(new Error('synthetic retired dependency failure'));
      await flush();
      expect(settled).toBe(false);
      expect(successorSignal?.aborted).toBe(false);
      expect(reads).toBe(2);
      expect([...h.durable]).toEqual(before);
      successor.resolve([candidate()]);
      expect(await nested).toEqual(matched);
      expect(reads).toBe(3);
      expect(loads).toBe(2);
      expect([...h.durable]).toEqual(before);
    } finally { retired.resolve([]); successor.resolve([]); session.cancel(); }
  });

  it.each([
    [1, 'cancel', 'resolve'], [1, 'cancel', 'reject'],
    [1, 'supersede', 'resolve'], [1, 'supersede', 'reject'],
    [2, 'cancel', 'resolve'], [2, 'cancel', 'reject'],
    [2, 'supersede', 'resolve'], [2, 'supersede', 'reject'],
  ] as const)('keeps a successor isolated from retired intent read %i after %s and %s', async (heldRead, action, settlement) => {
    const h = await setup(), ready = deferred<void>(), successorReady = deferred<void>();
    const retired = deferred<void>(), successor = deferred<readonly unknown[]>();
    let rejectRetired!: (reason: Error) => void;
    const retiredFailure = new Promise<never>((_, reject) => { rejectRetired = reject; });
    let loads = 0, reads = 0, successorSignal: AbortSignal | undefined;
    const before = structuredClone([...h.durable]);
    const intents: LocalIntentStore = { ...h.store, async read(id) {
      const number = ++reads;
      const result = await h.store.read(id);
      if (number === heldRead) {
        ready.resolve();
        await Promise.race([retired.promise, retiredFailure]);
      }
      return result;
    } };
    const session = h.session({ intents, loadCandidates: async ({ signal }) => {
      if (++loads < heldRead) return [candidate()];
      if (loads === heldRead) {
        successorSignal = signal;
        successorReady.resolve();
        return successor.promise;
      }
      throw new Error('unexpected fixture load');
    } });
    const old = session.match(h.request);
    try {
      await ready.promise;
      if (action === 'cancel') session.cancel();
      const next = session.match(h.request);
      expect(await old).toMatchObject(stopped);
      expect(await Promise.race([successorReady.promise.then(() => 'ready'), next.then(() => 'settled')])).toBe('ready');
      let settled = false;
      void next.then(() => { settled = true; });
      if (settlement === 'resolve') retired.resolve();
      else rejectRetired(new Error('synthetic retired intent read failure'));
      await flush();
      expect(settled).toBe(false);
      expect(successorSignal?.aborted).toBe(false);
      expect(reads).toBe(heldRead + 1);
      expect(loads).toBe(heldRead);
      expect([...h.durable]).toEqual(before);
      successor.resolve([candidate()]);
      expect(await next).toEqual(matched);
      expect(reads).toBe(heldRead + 2);
      expect(loads).toBe(heldRead);
      expect([...h.durable]).toEqual(before);
    } finally { retired.resolve(); successor.resolve([]); session.cancel(); }
  });
});

describe('local matching release-time intent admission', () => {
  it.each([
    ['expiry', Date.parse(EXPIRY), 'EXPIRED'],
    ['past expiry', Date.parse(EXPIRY) + 1, 'EXPIRED'],
    ['rollback', NOW - 1, 'PRECONDITION_FAILED'],
    ['valid', NOW + 2, null],
  ] as const)('rechecks observed time after synchronous matching: %s', async (_label, end, code) => {
    const h = await setup();
    let afterPolicy = false, samples = 0;
    const clock = { ...h.clock, now() {
      if (!afterPolicy) return NOW;
      return ++samples === 1 ? NOW + 1 : end;
    } };
    const before = structuredClone([...h.durable]);
    const session = h.session({ clock, blockedOwners: () => { afterPolicy = true; return []; },
      loadCandidates: async () => [candidate(new Date(Date.parse(EXPIRY) + 60_000).toISOString())] });
    const result = await session.match(h.request);
    if (code) {
      expect(result).toMatchObject({ ok: false, error: { code } });
      expect(result).not.toHaveProperty('value');
    } else {
      expect(result).toEqual({ ok: true, value: { mode: 'local', intentRevision: 2, items: refs } });
    }
    expect([...h.durable]).toEqual(before);
  });
});

describe('local matching final clock failure and cancellation', () => {
  it.each(['invalid', 'throw', 'cancel', 'caller-abort'] as const)('contains %s at release and allows a fresh explicit match', async action => {
    const h = await setup(), external = new AbortController();
    let afterPolicy = false, samples = 0, first = true;
    const clock = { ...h.clock, now() {
      if (!afterPolicy || ++samples === 1 || !first) return NOW;
      if (action === 'invalid') return NaN;
      if (action === 'throw') throw new Error('synthetic-private-clock');
      if (action === 'cancel') session.cancel();
      else external.abort('synthetic-private-clock');
      return Date.parse(EXPIRY);
    } };
    const before = structuredClone([...h.durable]);
    const session: ReturnType<typeof createLocalMatchSession> = h.session({ clock, blockedOwners: () => { afterPolicy = true; return []; } });
    const result = await session.match(h.request, { signal: external.signal });
    const code = action === 'invalid' ? 'VALIDATION_FAILED' : action === 'throw' ? 'DEPENDENCY_UNAVAILABLE' : 'PRECONDITION_FAILED';
    expect(result).toMatchObject({ ok: false, error: { code } });
    expect(result).not.toHaveProperty('value');
    expect(JSON.stringify(result)).not.toContain('synthetic-private-clock');
    expect([...h.durable]).toEqual(before);
    first = false; afterPolicy = false; samples = 0;
    expect(await session.match(h.request)).toEqual({ ok: true, value: { mode: 'local', intentRevision: 2, items: refs } });
    expect([...h.durable]).toEqual(before);
  });
});

describe('local matching release-time listing admission', () => {
  it.each([-1, 0, 1])('omits listings expiring at or before the final observed time (%i ms)', async offset => {
    const h = await setup(), expiry = NOW + 10;
    let afterPolicy = false, samples = 0;
    const clock = { ...h.clock, now() {
      if (!afterPolicy) return NOW;
      return ++samples === 1 ? NOW + 1 : expiry + offset;
    } };
    const before = structuredClone([...h.durable]);
    const loadCandidates = vi.fn(async () => [candidate(new Date(expiry).toISOString())]);
    const session = h.session({ clock, loadCandidates, blockedOwners: () => { afterPolicy = true; return []; } });
    expect(await session.match(h.request)).toEqual({ ok: true, value: {
      mode: 'local', intentRevision: 2, items: offset < 0 ? refs : [],
    } });
    expect(loadCandidates).toHaveBeenCalledTimes(1);
    expect([...h.durable]).toEqual(before);
  });

  it('keeps only live minimal references in a mixed snapshot without reloading candidates', async () => {
    const h = await setup(), expiry = NOW + 10;
    const expired = candidate(new Date(expiry).toISOString());
    const live = candidate(new Date(expiry + 1).toISOString());
    const listingId = '0195aaaa-0000-7000-8000-000000000003';
    const cid = 'synthetic-public-cid-live';
    if (!live.projection) throw new Error('Expected synthetic public projection');
    const other: RetainedListing = { ...live, listingId, cid, evidenceCids: [cid],
      projection: publicListingSchema.parse({ ...live.projection, listingId }) };
    let afterPolicy = false, samples = 0;
    const clock = { ...h.clock, now() {
      if (!afterPolicy) return NOW;
      return ++samples === 1 ? NOW + 1 : expiry;
    } };
    const before = structuredClone([...h.durable]);
    const loadCandidates = vi.fn(async () => [other, expired]);
    const session = h.session({ clock, loadCandidates, blockedOwners: () => { afterPolicy = true; return []; } });
    expect(await session.match(h.request)).toEqual({ ok: true, value: {
      mode: 'local', intentRevision: 2, items: [{ ownerId: PEER, listingId, revision: 1, cid }],
    } });
    expect(loadCandidates).toHaveBeenCalledTimes(1);
    expect([...h.durable]).toEqual(before);
  });

  it('ignores post-match snapshot mutation and preserves code-point order among surviving listings', async () => {
    const h = await setup(), expiry = NOW + 10;
    const expired = candidate(new Date(expiry).toISOString());
    const makeLive = (listingId: string, cid: string, expiresAtMs: number): RetainedListing => {
      const base = candidate(new Date(expiresAtMs).toISOString());
      if (!base.projection) throw new Error('Expected synthetic public projection');
      return { ...base, listingId, cid, evidenceCids: [cid],
        projection: publicListingSchema.parse({ ...base.projection, listingId }) };
    };
    const lowId = '0195aaaa-0000-7000-8000-000000000003', lowCid = 'synthetic-public-cid-live-low';
    const highId = '0195aaaa-0000-7000-8000-000000000004', highCid = 'synthetic-public-cid-live-high';
    const liveLow = makeLive(lowId, lowCid, expiry + 2);
    const liveHigh = makeLive(highId, highCid, expiry + 1);
    let afterPolicy = false, samples = 0;
    const clock = { ...h.clock, now() {
      if (!afterPolicy) return NOW;
      if (++samples === 1) return NOW + 1;
      if (expired.projection) expired.projection.expiresAt = new Date(expiry + 60_000).toISOString();
      return expiry;
    } };
    const before = structuredClone([...h.durable]);
    const loadCandidates = vi.fn(async () => [liveHigh, expired, liveLow]);
    const session = h.session({ clock, loadCandidates, blockedOwners: () => { afterPolicy = true; return []; } });
    expect(await session.match(h.request)).toEqual({ ok: true, value: {
      mode: 'local', intentRevision: 2, items: [
        { ownerId: PEER, listingId: lowId, revision: 1, cid: lowCid },
        { ownerId: PEER, listingId: highId, revision: 1, cid: highCid },
      ],
    } });
    expect(loadCandidates).toHaveBeenCalledTimes(1);
    expect([...h.durable]).toEqual(before);
  });

  it('keeps the internal expiry helper unexported from the public package barrel', async () => {
    const barrel = await import('../../packages/blindmatch/src/index.ts');
    expect('matchLocalCandidatesWithExpiry' in barrel).toBe(false);
    expect(typeof barrel.matchLocalCandidates).toBe('function');
    expect(barrel.MAX_LOCAL_MATCH_CANDIDATES).toBe(128);
  });
});
