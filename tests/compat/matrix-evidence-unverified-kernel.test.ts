// Executed evidence for compliance-matrix rows that were `unverified` (scout-grep only): kernel contracts
// CTR-ID-001, CTR-IDM-001, CTR-ERR-001, CTR-SCH-001, CTR-EVT-001 and CTR-TST-001 (IR-017: every test title names the exact rule id).
// Every test calls real production code through package entry points: no copies and no mocks of the unit under test.
// Where production code does not meet the rule, the test is named `<ID> gap: ...` and pins the CURRENT behaviour so the gap is
// visible and breaks (on purpose) when it is fixed. No clock, id or random source here is real: fake clock, seeded ids, no network
// beyond one loopback relay server in SCH-6 (ephemeral port, 127.0.0.1).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  ANONYMOUS,
  appError,
  boundedString,
  buildEnvelope,
  collectingSink,
  createBus,
  createDeterministicIds,
  createFakeClock,
  createMemoryStorage,
  createOutboxDispatcher,
  createRegistry,
  createRoleTableAuthz,
  createSeededRandom,
  createUuidV7Generator,
  defineCommand,
  defineEvent,
  defineRepo,
  defineSubscriber,
  err,
  fullJitterDelay,
  MAX_DELIVERY_ATTEMPTS,
  ok,
  parseId,
  parseInput,
  requestHash,
  revision,
  unwrap,
  uuidv7,
  z,
  type AnyDefinition,
  type AppError,
  type AuthzPort,
  type EventEnvelope,
  type Id,
  type Result,
  type Storage,
} from '../../packages/kernel/src/index.ts';
import { createTestKernel } from '../../packages/kernel/src/testing/index.ts';
import { BODY_LIMIT_BYTES, createHttpHandler, openSqliteStorage, startHttpServer, type RunningServer } from '../../packages/kernel/src/node.ts';
import { openIndexedDbStorage } from '../../packages/kernel/src/browser.ts';
import { IDBFactory } from 'fake-indexeddb';
import { STATEMENT_REGISTRY, entryFor, signProtocolEnvelope, validateInbound, verifyProtocolEnvelope } from '../../packages/federation/src/index.ts';
import { RESERVATION_TYPE } from '../../packages/mutiny/src/index.ts';
import { didFromPublicKey, ed25519GetPublicKey } from '../../packages/security/src/index.ts';
import { DEFAULT_CAPABILITY_ENTRIES } from '../../packages/security/src/authz/authorization/index.ts';
import { classification } from '../../packages/privacy/src/index.ts';

const { canFlow, capLocation, redactForEvent } = classification;
import config from '../../vitest.config.ts';
// tools/trace is plain ESM JavaScript (no types); the traceability tool is the production artefact for TST-4.
// @ts-expect-error untyped .mjs tool
import { trace } from '../../tools/trace/trace.mjs';

const START = '2026-11-04T10:00:00.000Z';
const MODULE = 'F99.S01.M01';
const MIN = 60_000;

// ---------------------------------------------------------------------------------------------------------------------------------
// A tiny feature module built only from the kernel's public definition API (what a real feature package does).
// ---------------------------------------------------------------------------------------------------------------------------------
const noteRepo = defineRepo({ type: 'evid.note', schema: z.strictObject({ title: z.string() }) });
const effectRepo = defineRepo({ type: 'evid.effect', schema: z.strictObject({ n: z.int() }) });
const noteCreated = defineEvent('evid.note.created', 1, 'P1', z.strictObject({ noteId: z.string(), title: z.string() }));
const noteRenamed = defineEvent('evid.note.renamed', 1, 'P1', z.strictObject({ noteId: z.string(), title: z.string() }));
const leakyEvent = defineEvent('evid.note.exposed', 1, 'P0', z.strictObject({ noteId: z.string(), privateKey: z.string(), lat: z.number(), lon: z.number() }));

interface ModuleState {
  consumed: string[];
  failConsumer: number;
  failEffect: number;
  effectCalls: number;
  flaky: number;
}
const freshState = (): ModuleState => ({ consumed: [], failConsumer: 0, failEffect: 0, effectCalls: 0, flaky: 0 });
const agg = (id: string) => ({ type: 'note', id });

function noteDefinitions(state: ModuleState): AnyDefinition[] {
  const create = defineCommand({
    name: 'evid.note.create',
    module: MODULE,
    capability: 'evid.note.create',
    input: z.strictObject({ noteId: uuidv7(), title: z.string().min(1).max(40), mode: z.enum(['ok', 'err', 'throw']).optional() }),
    idempotent: true,
    handler: (ctx, input) => {
      const saved = ctx.tx.repo(noteRepo).put(input.noteId, { title: input.title }, { expectedRevision: 0 });
      if (!saved.ok) return saved;
      ctx.emit(noteCreated, { aggregate: agg(input.noteId), revision: saved.value.revision, payload: { noteId: input.noteId, title: input.title } });
      if (input.mode === 'err') return err(appError('CONFLICT_STATE', { params: { state: 'doomed' } }));
      if (input.mode === 'throw') throw new Error('boom: secret internal detail');
      return ok({ noteId: input.noteId, revision: saved.value.revision });
    },
  });
  const rename = defineCommand({
    name: 'evid.note.rename',
    module: MODULE,
    capability: 'evid.note.rename',
    input: z.strictObject({ noteId: uuidv7(), title: z.string().min(1).max(40), expectedRevision: revision() }),
    idempotent: true,
    hideForbidden: true,
    resource: (i) => ({ type: 'note', id: i.noteId }),
    handler: (ctx, input) => {
      const saved = ctx.tx.repo(noteRepo).put(input.noteId, { title: input.title }, { expectedRevision: input.expectedRevision });
      if (!saved.ok) return saved;
      ctx.emit(noteRenamed, { aggregate: agg(input.noteId), revision: saved.value.revision, payload: { noteId: input.noteId, title: input.title } });
      return ok({ noteId: input.noteId, revision: saved.value.revision });
    },
  });
  const archive = defineCommand({
    name: 'evid.note.archive',
    module: MODULE,
    capability: 'evid.note.archive',
    input: z.strictObject({ noteId: uuidv7() }),
    idempotent: true,
    resource: (i) => ({ type: 'note', id: i.noteId }),
    handler: (_ctx, input) => ok({ noteId: input.noteId }),
  });
  // Revision arrives out-of-band (HTTP If-Match style, ctx.expectedRevision).
  const retitle = defineCommand({
    name: 'evid.note.retitle',
    module: MODULE,
    capability: 'evid.note.retitle',
    input: z.strictObject({ noteId: uuidv7(), title: z.string().min(1).max(40) }),
    idempotent: false,
    handler: (ctx, input) => {
      const saved = ctx.tx.repo(noteRepo).put(input.noteId, { title: input.title }, { expectedRevision: ctx.expectedRevision as number });
      return saved.ok ? ok({ revision: saved.value.revision }) : saved;
    },
  });
  // Fails once with a retryable error, then succeeds: the same idempotency key must be reusable after a failure (IDM-9).
  const flaky = defineCommand({
    name: 'evid.note.flaky',
    module: MODULE,
    capability: 'evid.note.create',
    input: z.strictObject({ noteId: uuidv7() }),
    idempotent: true,
    handler: (ctx, input) => {
      if (state.flaky > 0) {
        state.flaky -= 1;
        return err(appError('DEPENDENCY_UNAVAILABLE'));
      }
      const saved = ctx.tx.repo(noteRepo).put(input.noteId, { title: 'flaky' }, { expectedRevision: 0 });
      return saved.ok ? ok({ revision: saved.value.revision }) : saved;
    },
  });
  const expose = defineCommand({
    name: 'evid.note.expose',
    module: MODULE,
    capability: 'evid.note.create',
    input: z.strictObject({ noteId: uuidv7() }),
    idempotent: true,
    handler: (ctx, input) => {
      ctx.emit(leakyEvent, { aggregate: agg(input.noteId), revision: 1, payload: { noteId: input.noteId, privateKey: 'P4-secret-key-material', lat: 52.520008, lon: 13.404954 } });
      return ok({ exposed: true });
    },
  });
  const badEvent = defineCommand({
    name: 'evid.note.bad_event',
    module: MODULE,
    capability: 'evid.note.create',
    input: z.strictObject({ noteId: uuidv7() }),
    idempotent: true,
    handler: (ctx, input) => {
      // A payload field the event schema does not declare (a session token riding along): programmer error, must not commit.
      ctx.emit(noteCreated, { aggregate: agg(input.noteId), revision: 1, payload: { noteId: input.noteId, title: 't', sessionToken: 'tok' } as never });
      return ok({});
    },
  });
  const lockInput = z.strictObject({ resourceId: z.string(), holder: z.string(), ttlMs: z.int().optional() });
  const lease = (name: string, op: 'acquire' | 'renew' | 'release') =>
    defineCommand({
      name,
      module: MODULE,
      capability: 'evid.cycle.lock',
      input: lockInput,
      idempotent: false,
      handler: (ctx, input): Result<Record<string, unknown>, AppError> => {
        if (op === 'release') {
          const r = ctx.tx.leases.release(input.resourceId, input.holder);
          return r.ok ? ok({ released: true }) : r;
        }
        const r = ctx.tx.leases[op](input.resourceId, input.holder, input.ttlMs);
        return r.ok ? ok({ expiresAt: r.value.expiresAt, acquiredAt: r.value.acquiredAt, fence: r.value.fence }) : r;
      },
    });
  const projection = defineSubscriber({
    name: 'evid.note_projection',
    module: MODULE,
    events: [noteCreated, noteRenamed],
    handler: (_ctx, env) => {
      if (state.failConsumer > 0) {
        state.failConsumer -= 1;
        return err(appError('DEPENDENCY_UNAVAILABLE'));
      }
      state.consumed.push(`${env.aggregate.id}:${env.revision}`);
      return ok(undefined);
    },
  });
  // A consumer with a persistent side effect, to prove effect and inbox mark commit (or roll back) together.
  const effect = defineSubscriber({
    name: 'evid.note_effect',
    module: MODULE,
    events: [noteCreated],
    handler: (ctx, env) => {
      state.effectCalls += 1;
      const written = ctx.tx.repo(effectRepo).put(env.eventId, { n: state.effectCalls }, { expectedRevision: 0 });
      if (!written.ok) return written;
      if (state.failEffect > 0) {
        state.failEffect -= 1;
        return err(appError('DEPENDENCY_UNAVAILABLE'));
      }
      return ok(undefined);
    },
  });
  return [create, rename, archive, retitle, flaky, expose, badEvent, lease('evid.cycle.lock', 'acquire'), lease('evid.cycle.renew', 'renew'), lease('evid.cycle.release', 'release'), projection, effect];
}

const ROLES = {
  'evid.note.create': ['member'],
  'evid.note.rename': ['editor'],
  'evid.note.archive': ['editor'],
  'evid.note.retitle': ['member'],
  'evid.cycle.lock': ['member'],
};

function kernel(opts: { authz?: AuthzPort | typeof ROLES; seed?: number; start?: string } = {}) {
  const state = freshState();
  const k = createTestKernel({
    definitions: noteDefinitions(state),
    authz: opts.authz ?? ROLES,
    start: opts.start ?? START,
    ...(opts.seed === undefined ? {} : { seed: opts.seed }),
  });
  return { k, state };
}

// Generic builder for tests that need their own storage (SQLite, IndexedDB): same bus + dispatcher, deterministic ports.
function build(storage: Storage, definitions: readonly AnyDefinition[]) {
  const clock = createFakeClock(START);
  const ids = createDeterministicIds({ seed: 11, now: () => clock.now() });
  const registry = createRegistry().add(...definitions);
  const sink = collectingSink();
  const authz = createRoleTableAuthz(ROLES);
  const bus = createBus({ registry, storage, clock, ids, authz, eventSink: sink, origin: 'vault:evidence' });
  const outbox = createOutboxDispatcher({ storage, registry, clock, ids, eventSink: sink, random: () => 0.5, origin: 'vault:evidence' });
  const tenantId = ids.next<'Tenant'>();
  const actor = { kind: 'user' as const, id: 'did:key:z6MkEvidenceUser', roles: ['member'] };
  const cmd = (name: string, input: unknown) => bus.dispatch({ actor, tenantId }, name, input, { idempotencyKey: ids.next() });
  return { clock, ids, registry, sink, bus, outbox, tenantId, actor, cmd, storage };
}

function envelopeOf(ids: { next(): string }, tenantId: string, noteId: string, rev: number, at: string): EventEnvelope {
  return {
    eventId: ids.next(),
    type: 'evid.note.renamed',
    version: 1,
    tenantId,
    aggregate: agg(noteId),
    revision: rev,
    actor: { kind: 'system', id: 'evidence' },
    occurredAt: at,
    correlationId: ids.next(),
    causationId: ids.next(),
    privacy: 'P1',
    payload: { noteId, title: `t${rev}` },
    provenance: { origin: 'vault:evidence', sig: null },
  };
}

const openStorages: Storage[] = [];
const tmpDirs: string[] = [];
const servers: RunningServer[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const s of servers.splice(0)) await s.close(1000);
  for (const s of openStorages.splice(0)) await s.close();
});
afterAll(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe('CTR-ID-001 identifiers, revisions and schema names', () => {
  it('CTR-ID-001:ID-2 Id<Entity> is a branded type: ids of different entity kinds are not interchangeable at compile time', () => {
    const gen = createDeterministicIds({ seed: 2, now: () => Date.parse(START) });
    const listing: Id<'Listing'> = gen.next<'Listing'>();
    const offer: Id<'Offer'> = gen.next<'Offer'>();
    // @ts-expect-error an Offer id must not be accepted where a Listing id is required
    const asListing: Id<'Listing'> = offer;
    // @ts-expect-error a bare string is not an Id
    const bare: Id<'Listing'> = 'not-branded';
    const parsed = parseId<'Offer'>(offer);
    expect(parsed.ok).toBe(true);
    // parseId keeps the brand of the requested entity (compile time) and returns the same canonical value (runtime).
    if (parsed.ok) {
      const stillOffer: Id<'Offer'> = parsed.value;
      // @ts-expect-error the parsed Offer id is still not a Listing id
      const nope: Id<'Listing'> = parsed.value;
      expect(stillOffer).toBe(offer);
      void nope;
    }
    // Distinct ids, canonical lowercase 8-4-4-4-12 UUIDv7 shape, and a non-v7 value is refused by the parser.
    expect(listing).not.toBe(offer);
    expect(listing).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const v4 = parseId('550e8400-e29b-41d4-a716-446655440000');
    expect(!v4.ok && v4.error.code).toBe('VALIDATION_FAILED');
    void asListing;
    void bare;
  });

  it('CTR-ID-001:ID-4 revision starts at 1 and each accepted state change increments it by exactly 1', async () => {
    const { k } = kernel();
    const editor = k.user(['editor']);
    const noteId = k.ids.next<'Note'>();
    const created = unwrap(await k.cmd('evid.note.create', { noteId, title: 'a' }));
    expect(created.value).toEqual({ noteId, revision: 1 });
    const second = unwrap(await k.cmd('evid.note.rename', { noteId, title: 'b', expectedRevision: 1 }, { actor: editor }));
    const third = unwrap(await k.cmd('evid.note.rename', { noteId, title: 'c', expectedRevision: 2 }, { actor: editor }));
    expect([second.value, third.value]).toEqual([
      { noteId, revision: 2 },
      { noteId, revision: 3 },
    ]);
    // The event envelope carries the same revision sequence as the aggregate (EVT envelope `revision`).
    expect(k.events.map((e) => e.revision)).toEqual([1, 2, 3]);
    // A rejected change does not consume a revision.
    const stale = await k.cmd('evid.note.rename', { noteId, title: 'x', expectedRevision: 1 }, { actor: editor });
    expect(!stale.ok && stale.error.code).toBe('CONFLICT_REVISION');
    const after = unwrap(await k.cmd('evid.note.rename', { noteId, title: 'd', expectedRevision: 3 }, { actor: editor }));
    expect(after.value).toEqual({ noteId, revision: 4 });
    // revision() (the schema every command uses for expectedRevision) is an integer >= 1.
    const schema = revision();
    expect([0, -1, 1.5, Number.NaN, '1'].map((v) => schema.safeParse(v).success)).toEqual([false, false, false, false, false]);
    expect([1, 2, 1000].map((v) => schema.safeParse(v).success)).toEqual([true, true, true]);
  });

  it('CTR-ID-001:ID-5 every registered federation schema name is classrup.<featureSlug>.<entity>/v<major> with a contract feature slug', () => {
    const slugs = 'bazaar mutiny services auctions rentals discovery identity comms commerce privacy federation moderation notify i18n platform security quality governance'.split(' ');
    const re = new RegExp(`^classrup\\.(${slugs.join('|')})\\.[a-z][a-z0-9_]*/v[1-9][0-9]*$`);
    const names = Object.keys(STATEMENT_REGISTRY);
    expect(names.length).toBeGreaterThan(100);
    expect(names.filter((n) => !re.test(n))).toEqual([]);
    // The contract's own examples are in the registry.
    expect(entryFor('classrup.bazaar.listing/v1')).toBeDefined();
  });

  it('CTR-ID-001:ID-5 gap: production signs statements under slug `alpha` (not in the ID-5 allowlist) and the envelope layer enforces no slug allowlist', () => {
    expect(RESERVATION_TYPE).toBe('classrup.alpha.reservation/v1');
    expect(entryFor(RESERVATION_TYPE)).toBeUndefined();
    const secretKey = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
    const author = didFromPublicKey(ed25519GetPublicKey(secretKey));
    const signed = unwrap(
      signProtocolEnvelope(
        { v: 1, type: 'classrup.notaslug.entity/v1', author, createdAt: '2026-12-16T12:00:00.000Z', seq: 1, prev: null, payload: {}, ext: {} },
        secretKey,
      ),
    );
    expect(verifyProtocolEnvelope(JSON.stringify(signed)).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe('CTR-IDM-001 idempotency, concurrency and leases', () => {
  it('CTR-IDM-001:IDM-2 a stale expectedRevision fails with CONFLICT_REVISION and currentRevision, and the stored aggregate is untouched (no last-writer-wins)', async () => {
    const { k } = kernel();
    const editor = k.user(['editor']);
    const noteId = k.ids.next<'Note'>();
    unwrap(await k.cmd('evid.note.create', { noteId, title: 'first' }));
    unwrap(await k.cmd('evid.note.rename', { noteId, title: 'second', expectedRevision: 1 }, { actor: editor }));
    const stale = await k.cmd('evid.note.rename', { noteId, title: 'lost-update', expectedRevision: 1 }, { actor: editor });
    expect(!stale.ok && stale.error).toMatchObject({ code: 'CONFLICT_REVISION', status: 409, retryable: false, params: { currentRevision: 2 } });
    const stored = await k.storage.read((tx) => tx.records.get(k.tenantId, 'evid.note', noteId));
    expect(stored).toMatchObject({ revision: 2, data: { title: 'second' } });
    // A revision ahead of the stored one conflicts too (create-only 0 against an existing aggregate as well).
    const ahead = await k.cmd('evid.note.rename', { noteId, title: 'x', expectedRevision: 9 }, { actor: editor });
    expect(!ahead.ok && ahead.error.params).toEqual({ currentRevision: 2 });
    const dup = await k.cmd('evid.note.create', { noteId, title: 'again' });
    expect(!dup.ok && dup.error).toMatchObject({ code: 'CONFLICT_REVISION', params: { currentRevision: 2 } });
    // Updating a missing aggregate is NOT_FOUND, not an implicit create.
    const missing = await k.cmd('evid.note.rename', { noteId: k.ids.next(), title: 'x', expectedRevision: 1 }, { actor: editor });
    expect(!missing.ok && missing.error.code).toBe('NOT_FOUND');
  });

  it('CTR-IDM-001:IDM-2 the revision may also arrive out of band (ctx.expectedRevision, e.g. If-Match) and an update that carries none is refused', async () => {
    const { k } = kernel();
    const noteId = k.ids.next<'Note'>();
    unwrap(await k.cmd('evid.note.create', { noteId, title: 'a' }));
    const ok1 = unwrap(await k.cmd('evid.note.retitle', { noteId, title: 'b' }, { expectedRevision: 1 }));
    expect(ok1.value).toEqual({ revision: 2 });
    const stale = await k.cmd('evid.note.retitle', { noteId, title: 'c' }, { expectedRevision: 1 });
    expect(!stale.ok && stale.error).toMatchObject({ code: 'CONFLICT_REVISION', params: { currentRevision: 2 } });
    // No expectedRevision at all: the repository refuses to write (programmer error, surfaced as INTERNAL), never last-writer-wins.
    const bare = await k.cmd('evid.note.retitle', { noteId, title: 'c' });
    expect(!bare.ok && bare.error.code).toBe('INTERNAL');
    const stored = await k.storage.read((tx) => tx.records.get(k.tenantId, 'evid.note', noteId));
    expect(stored).toMatchObject({ revision: 2, data: { title: 'b' } });
  });

  it('CTR-IDM-001:IDM-3 leases are compare-and-set, default to a 15 minute TTL, renew, expire automatically and are fenced', async () => {
    const { k } = kernel();
    const lock = (holder: string, extra: object = {}) => k.cmd('evid.cycle.lock', { resourceId: 'cycle:42', holder, ...extra });
    const first = unwrap(await lock('cycle-a'));
    expect(first.value).toEqual({ acquiredAt: '2026-11-04T10:00:00.000Z', expiresAt: '2026-11-04T10:15:00.000Z', fence: 1 });
    // A second holder cannot take a held resource.
    const denied = await lock('cycle-b');
    expect(!denied.ok && denied.error).toMatchObject({ code: 'PRECONDITION_FAILED', status: 412, params: { reason: 'lease_held', resourceId: 'cycle:42' } });
    // Only the holder renews; renewal extends from "now".
    k.clock.advance(10 * MIN);
    const foreign = await k.cmd('evid.cycle.renew', { resourceId: 'cycle:42', holder: 'cycle-b' });
    expect(!foreign.ok && foreign.error.code).toBe('PRECONDITION_FAILED');
    const renewed = unwrap(await k.cmd('evid.cycle.renew', { resourceId: 'cycle:42', holder: 'cycle-a' }));
    expect(renewed.value).toMatchObject({ expiresAt: '2026-11-04T10:25:00.000Z', fence: 1 });
    // Expiry releases automatically: after the TTL another holder acquires and the fencing counter increases.
    k.clock.advance(15 * MIN);
    const expired = await k.cmd('evid.cycle.renew', { resourceId: 'cycle:42', holder: 'cycle-a' });
    expect(!expired.ok && expired.error.code).toBe('EXPIRED');
    const taken = unwrap(await lock('cycle-b'));
    expect(taken.value).toMatchObject({ expiresAt: '2026-11-04T10:40:00.000Z', fence: 2 });
    // Explicit release by the holder frees it immediately; a non-holder cannot release.
    const badRelease = await k.cmd('evid.cycle.release', { resourceId: 'cycle:42', holder: 'cycle-a' });
    expect(!badRelease.ok && badRelease.error.code).toBe('PRECONDITION_FAILED');
    unwrap(await k.cmd('evid.cycle.release', { resourceId: 'cycle:42', holder: 'cycle-b' }));
    expect(unwrap(await lock('cycle-c')).value).toMatchObject({ fence: 3 });
    // TTL bounds (1 ms .. 24 h) are programmer-error checks.
    const tooLong = await lock('cycle-c', { resourceId: 'cycle:43', ttlMs: 24 * 60 * MIN + 1 });
    expect(!tooLong.ok && tooLong.error.code).toBe('INTERNAL');
  });

  it('CTR-IDM-001:IDM-3 two concurrent acquisitions of one resource: exactly one wins (atomic compare-and-set inside serialized transactions)', async () => {
    const { k } = kernel();
    const results = await Promise.all([
      k.cmd('evid.cycle.lock', { resourceId: 'auction:7', holder: 'proposal-1' }),
      k.cmd('evid.cycle.lock', { resourceId: 'auction:7', holder: 'proposal-2' }),
      k.cmd('evid.cycle.lock', { resourceId: 'auction:7', holder: 'proposal-3' }),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok).map((r) => (r.ok ? '' : r.error.code))).toEqual(['PRECONDITION_FAILED', 'PRECONDITION_FAILED']);
  });

  it('CTR-IDM-001:IDM-3 a user principal cannot hold a lease; the holder is a proposal or cycle id', async () => {
    const { k } = kernel();
    const asUser = await k.cmd('evid.cycle.lock', { resourceId: 'cycle:session-holder', holder: k.actor.kind === 'anonymous' ? 'anon' : k.actor.id });
    expect(!asUser.ok && asUser.error).toMatchObject({ code: 'VALIDATION_FAILED', fields: [{ path: 'holder', code: 'LEASE_HOLDER_IS_PRINCIPAL' }] });
    const asProposal = await k.cmd('evid.cycle.lock', { resourceId: 'cycle:session-holder', holder: k.ids.next() });
    expect(asProposal.ok).toBe(true);
  });

  it('CTR-IDM-001:IDM-8 leases are local reservations: scoped per tenant and per storage, there is no cross-vault distributed lock', async () => {
    const a = kernel();
    const b = kernel();
    const sameResource = { resourceId: 'cycle:shared', holder: 'proposal-1' };
    unwrap(await a.k.cmd('evid.cycle.lock', sameResource));
    // Same resource, different tenant inside one storage: independent.
    const otherTenant = await a.k.cmd('evid.cycle.lock', { ...sameResource, holder: 'proposal-2' }, { tenantId: a.k.ids.next() });
    expect(otherTenant.ok).toBe(true);
    // Same resource id in another vault (separate storage): holds concurrently; nothing coordinates the two.
    const otherVault = await b.k.cmd('evid.cycle.lock', { ...sameResource, holder: 'proposal-9' });
    expect(otherVault.ok).toBe(true);
    // Inside the first vault the original holder still excludes others.
    const clash = await a.k.cmd('evid.cycle.lock', { ...sameResource, holder: 'proposal-3' });
    expect(!clash.ok && clash.error.code).toBe('PRECONDITION_FAILED');
  });

  it('CTR-IDM-001:IDM-8 cross-vault coordination uses signed reservation statements: the types are registered, participant-addressed and commitments', () => {
    for (const type of ['classrup.bazaar.reservation/v1', 'classrup.bazaar.reservation_release/v1']) {
      const entry = entryFor(type);
      expect(entry, type).toBeDefined();
      expect(entry?.audience).toBe('participants');
    }
    expect(entryFor('classrup.bazaar.reservation/v1')?.commitment).toBe(true);
    expect(entryFor('classrup.mutiny.reservation_release/v1', { followAlias: true })?.type).toBe('classrup.bazaar.reservation_release/v1');
  });

  it('CTR-IDM-001:IDM-9 only committed results are recorded under an idempotency key; a failed command may be retried with the same key', async () => {
    const { k, state } = kernel();
    const key = k.ids.next();
    const noteId = k.ids.next<'Note'>();
    const ref = { tenant: k.tenantId, actor: k.actor.kind === 'anonymous' ? '' : k.actor.id, command: 'evid.note.flaky', key };
    state.flaky = 1;
    const failed = await k.cmd('evid.note.flaky', { noteId }, { idempotencyKey: key });
    expect(!failed.ok && failed.error).toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE', retryable: true });
    expect(await k.storage.read((tx) => tx.idempotency.lookup(ref, k.clock.now()))).toBeUndefined();
    // Same key, same input: executes again (not a replayed error) and succeeds.
    const retried = unwrap(await k.cmd('evid.note.flaky', { noteId }, { idempotencyKey: key }));
    expect(retried).toMatchObject({ replayed: false, value: { revision: 1 } });
    const recorded = await k.storage.read((tx) => tx.idempotency.lookup(ref, k.clock.now()));
    expect(recorded).toMatchObject({ requestHash: await requestHash({ noteId }), status: 200, response: { revision: 1 } });
    // Now committed: the same key replays the stored response and runs nothing.
    const replay = unwrap(await k.cmd('evid.note.flaky', { noteId }, { idempotencyKey: key }));
    expect(replay).toMatchObject({ replayed: true, value: { revision: 1 }, events: [] });
  });

  it('CTR-IDM-001:IDM-9 the request hash covers expectedRevision when it is part of the input: same key with another revision is IDEMPOTENCY_KEY_REUSED', async () => {
    const { k } = kernel();
    const editor = k.user(['editor']);
    const noteId = k.ids.next<'Note'>();
    unwrap(await k.cmd('evid.note.create', { noteId, title: 'a' }));
    const key = k.ids.next();
    const first = unwrap(await k.cmd('evid.note.rename', { noteId, title: 'b', expectedRevision: 1 }, { actor: editor, idempotencyKey: key }));
    expect(first.value).toEqual({ noteId, revision: 2 });
    const reused = await k.cmd('evid.note.rename', { noteId, title: 'b', expectedRevision: 2 }, { actor: editor, idempotencyKey: key });
    expect(!reused.ok && reused.error).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED', status: 422 });
    // Identical input replays (no second revision bump).
    const replay = unwrap(await k.cmd('evid.note.rename', { expectedRevision: 1, title: 'b', noteId }, { actor: editor, idempotencyKey: key }));
    expect(replay).toMatchObject({ replayed: true, value: { noteId, revision: 2 } });
    expect(await k.storage.read((tx) => tx.records.get(k.tenantId, 'evid.note', noteId))).toMatchObject({ revision: 2 });
    // The hash is the SHA-256 of canonical JSON of the raw input: key order is irrelevant, content is not.
    expect(await requestHash({ a: 1, b: 2 })).toBe(await requestHash({ b: 2, a: 1 }));
    expect(await requestHash({ expectedRevision: 1 })).not.toBe(await requestHash({ expectedRevision: 2 }));
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe('CTR-ERR-001 typed errors', () => {
  it('CTR-ERR-001:ERR-3 domain failures are Result values; a thrown exception is a programmer error mapped to INTERNAL without leaking detail', async () => {
    const { k } = kernel();
    const noteId = k.ids.next<'Note'>();
    // Domain failure: a value, never a throw, and the transaction rolls back (record and outbox).
    const domain = await k.cmd('evid.note.create', { noteId, title: 'doomed', mode: 'err' });
    expect(!domain.ok && domain.error).toMatchObject({ code: 'CONFLICT_STATE', params: { state: 'doomed' } });
    // Programmer error: thrown inside the handler -> INTERNAL, fixed shape, message not exposed.
    const thrown = await k.cmd('evid.note.create', { noteId: k.ids.next(), title: 'boom', mode: 'throw' });
    expect(!thrown.ok && thrown.error).toEqual({ code: 'INTERNAL', status: 500, retryable: true, messageKey: 'error.internal', params: {} });
    expect(JSON.stringify(thrown)).not.toContain('secret internal detail');
    // Invalid event payload (emit-time programmer error) also becomes INTERNAL and commits nothing.
    const bad = await k.cmd('evid.note.bad_event', { noteId: k.ids.next() });
    expect(!bad.ok && bad.error.code).toBe('INTERNAL');
    expect(k.events).toHaveLength(0);
    expect(await k.storage.read((tx) => tx.records.get(k.tenantId, 'evid.note', noteId))).toBeUndefined();
    // Kernel library functions follow the same split: parse functions return Results, builders throw on misuse.
    const parsed = parseInput(z.strictObject({ name: boundedString({ max: 3 }) }), { name: 'toolong' });
    expect(!parsed.ok && parsed.error).toMatchObject({ code: 'VALIDATION_FAILED', fields: [{ path: 'name', code: 'TOO_BIG' }] });
    expect(() => buildEnvelope(noteCreated, { aggregate: agg('a'), revision: 1, payload: { noteId: 1 as never, title: 't' } }, { eventId: 'e', tenantId: 't', actor: { kind: 'system', id: 's' }, occurredAt: START, correlationId: 'c', causationId: 'c', origin: 'o' })).toThrow('payload does not match its schema');
  });

  it('CTR-ERR-001:ERR-4 a forbidden command on a resource the actor may not know exists returns NOT_FOUND, indistinguishable from absence', async () => {
    const { k } = kernel();
    const editor = k.user(['editor']);
    const noteId = k.ids.next<'Note'>();
    unwrap(await k.cmd('evid.note.create', { noteId, title: 'secret' }));
    // The member lacks the editor capability: rename is declared hideForbidden -> NOT_FOUND.
    const denied = await k.cmd('evid.note.rename', { noteId, title: 'x', expectedRevision: 1 });
    const absent = await k.cmd('evid.note.rename', { noteId: k.ids.next(), title: 'x', expectedRevision: 1 }, { actor: editor });
    expect(!denied.ok && denied.error).toEqual(appError('NOT_FOUND'));
    expect(!absent.ok && absent.error).toEqual(appError('NOT_FOUND'));
    expect(!denied.ok && denied.error.status).toBe(404);
    // The audit trail keeps the real decision for operators.
    expect(k.audit.find((e) => e.operation === 'evid.note.rename' && e.decision === 'deny')).toMatchObject({ code: 'NOT_FOUND', outcome: 'denied' });
  });

  it('CTR-ERR-001:ERR-4 a definition that names a resource hides FORBIDDEN by default, so it does not confirm the resource exists', async () => {
    const { k } = kernel();
    const noteId = k.ids.next<'Note'>();
    unwrap(await k.cmd('evid.note.create', { noteId, title: 'secret' }));
    // archive declares a resource and leaves hideForbidden unset.
    const hidden = await k.cmd('evid.note.archive', { noteId });
    expect(!hidden.ok && hidden.error).toEqual(appError('NOT_FOUND'));
    const nowhere = await k.cmd('evid.note.archive', { noteId: k.ids.next() });
    expect(!nowhere.ok && nowhere.error).toEqual(appError('NOT_FOUND'));
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe('CTR-SCH-001 schema compatibility and size limits', () => {
  it('CTR-SCH-001:SCH-3 gap: only exactly registered majors are accepted (unknown next major -> UNSUPPORTED_SCHEMA_VERSION); no previous-major window exists and no schema has ever left /v1', () => {
    const base = { v: 1, author: 'did:key:z6MkEvidence', createdAt: '2026-12-01T12:00:00.000Z', seq: 1, prev: null, payload: {}, ext: {}, cid: 'sha256-x', sig: 'x' };
    const next = validateInbound({ ...base, type: 'classrup.bazaar.listing/v2' } as never);
    expect(!next.ok && next.error).toMatchObject({ code: 'UNSUPPORTED_SCHEMA_VERSION', status: 400, params: { target: 'classrup.bazaar.listing/v2' } });
    const wire = validateInbound({ ...base, v: 2, type: 'classrup.bazaar.listing/v1' } as never);
    expect(!wire.ok && wire.error.code).toBe('UNSUPPORTED_SCHEMA_VERSION');
    // No registered schema has a second major, so "current and previous major for 180 days" has never been exercised.
    expect(Object.keys(STATEMENT_REGISTRY).filter((n) => !n.endsWith('/v1'))).toEqual([]);
  });

  it('CTR-SCH-001:SCH-6 string fields are bounded in code points (not UTF-16 units) and report TOO_BIG / TOO_SMALL with the field path', () => {
    const schema = z.strictObject({ name: boundedString({ min: 1, max: 5 }) });
    const fiveEmoji = '\u{1F600}'.repeat(5); // 5 code points, 10 UTF-16 units
    expect(parseInput(schema, { name: fiveEmoji }).ok).toBe(true);
    const six = parseInput(schema, { name: '\u{1F600}'.repeat(6) });
    expect(!six.ok && six.error.fields).toEqual([{ path: 'name', code: 'TOO_BIG' }]);
    const empty = parseInput(schema, { name: '' });
    expect(!empty.ok && empty.error.fields).toEqual([{ path: 'name', code: 'TOO_SMALL' }]);
  });

  it('CTR-SCH-001:SCH-6 the relay HTTP adapter caps JSON bodies at 256 KiB: exactly the limit is read, one byte more is PAYLOAD_TOO_LARGE (413)', async () => {
    expect(BODY_LIMIT_BYTES).toBe(256 * 1024);
    const clock = createFakeClock(START);
    const ids = createDeterministicIds({ seed: 3, now: () => clock.now() });
    const ping = defineCommand({ name: 'evid.relay.ping', module: MODULE, capability: 'evid.relay.ping', input: z.strictObject({}), idempotent: false, surface: 'relay', auth: 'public', handler: () => ok({ pong: true }) });
    const authz = createRoleTableAuthz({ 'evid.relay.ping': ['anonymous'] });
    const storage = createMemoryStorage();
    openStorages.push(storage);
    const bus = createBus({ registry: createRegistry().add(ping), storage, clock, ids, authz, origin: 'relay:evidence' });
    const tenantId = ids.next();
    const handler = createHttpHandler({ bus, authz, ids, clock, sessions: { resolve: async () => ok({ actor: ANONYMOUS, tenantId }) } });
    const server = await startHttpServer(handler);
    servers.push(server);
    const post = (body: string) => fetch(`http://127.0.0.1:${server.port}/api/v1/cmd/evid.relay.ping`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    expect((await post('{}')).status).toBe(200);
    const jsonOfBytes = (n: number) => `"${'x'.repeat(n - 2)}"`; // a valid JSON string of exactly n bytes
    const atLimit = await post(jsonOfBytes(BODY_LIMIT_BYTES));
    expect(atLimit.status).toBe(422); // read in full, then rejected by input validation (not by the size gate)
    const over = await post(jsonOfBytes(BODY_LIMIT_BYTES + 1));
    expect(over.status).toBe(413);
    expect(over.headers.get('content-type')).toBe('application/problem+json');
    expect(await over.json()).toMatchObject({ code: 'PAYLOAD_TOO_LARGE', status: 413, params: { limitBytes: BODY_LIMIT_BYTES } });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe('CTR-EVT-001 domain events, outbox and consumers', () => {
  it('CTR-EVT-001:EVT-1 event types are <featureSlug>.<entity>.<verb> in lower snake/dot form and version is an integer >= 1', () => {
    const payload = z.strictObject({});
    const def = defineEvent('mutiny.cycle.consent_recorded', 1, 'P2', payload);
    expect(def).toMatchObject({ type: 'mutiny.cycle.consent_recorded', version: 1, privacy: 'P2' });
    for (const bad of ['Mutiny.Cycle.consent_recorded', 'mutiny.cycle', 'mutiny.cycle.a.b', 'mutiny.cycle-x.recorded', 'mutiny..recorded', '']) {
      expect(() => defineEvent(bad, 1, 'P0', payload), bad).toThrow('invalid type');
    }
    for (const version of [0, -1, 1.5, Number.NaN]) expect(() => defineEvent('mutiny.cycle.recorded', version, 'P0', payload)).toThrow('version must be an integer >= 1');
    // The envelope carries the declared type and version.
    const env = buildEnvelope(def, { aggregate: agg('a'), revision: 1, payload: {} }, { eventId: 'e', tenantId: 't', actor: { kind: 'user', id: 'u' }, occurredAt: START, correlationId: 'c', causationId: 'c', origin: 'vault:x' });
    expect(env).toMatchObject({ type: 'mutiny.cycle.consent_recorded', version: 1, privacy: 'P2' });
  });

  it('CTR-EVT-001:EVT-1 a consumer receives envelopes of the previous and the current version unchanged (delivery is version-agnostic)', async () => {
    const { k, state } = kernel();
    const noteId = k.ids.next<'Note'>();
    const env = (version: number, revisionNo: number): EventEnvelope => ({ ...envelopeOf(k.ids, k.tenantId, noteId, revisionNo, k.clock.iso()), version });
    for (const e of [env(1, 1), env(2, 2)]) {
      expect(await k.outbox.deliver('evid.note_projection', e)).toBe('delivered');
    }
    expect(state.consumed).toEqual([`${noteId}:1`, `${noteId}:2`]);
  });

  it('CTR-EVT-001:EVT-1 gap: defineEvent enforces neither the feature-slug allowlist nor a past-tense verb, and the kernel has no version gate for consumers', async () => {
    const slugless = defineEvent('zzz.cycle.record', 1, 'P0', z.strictObject({}));
    expect(slugless.type).toBe('zzz.cycle.record');
    const { k, state } = kernel();
    const farFuture = { ...envelopeOf(k.ids, k.tenantId, k.ids.next(), 1, k.clock.iso()), version: 99 };
    expect(await k.outbox.deliver('evid.note_projection', farFuture)).toBe('delivered');
    expect(state.consumed).toHaveLength(1);
  });

  it('CTR-EVT-001:EVT-2 the event is written in the same SQLite transaction as the state change: commit stores both, a failing command stores neither', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'classrup-evt2-'));
    tmpDirs.push(dir);
    const file = join(dir, 'relay.sqlite');
    const storage = openSqliteStorage({ path: file });
    openStorages.push(storage);
    const state = freshState();
    const kit = build(storage, noteDefinitions(state));
    const raw = new DatabaseSync(file, { readOnly: true });
    const count = (table: string) => Number((raw.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
    try {
      const doomed = await kit.cmd('evid.note.create', { noteId: kit.ids.next(), title: 'doomed', mode: 'err' });
      expect(!doomed.ok && doomed.error.code).toBe('CONFLICT_STATE');
      const exploded = await kit.cmd('evid.note.create', { noteId: kit.ids.next(), title: 'boom', mode: 'throw' });
      expect(!exploded.ok && exploded.error.code).toBe('INTERNAL');
      expect([count('records'), count('outbox')]).toEqual([0, 0]);
      expect(kit.sink.events).toHaveLength(0);
      const noteId = kit.ids.next();
      const good = unwrap(await kit.cmd('evid.note.create', { noteId, title: 'kept' }));
      expect([count('records'), count('outbox')]).toEqual([1, 1]);
      const row = raw.prepare('SELECT event_id, aggregate_id, revision, type FROM outbox').get() as { event_id: string; aggregate_id: string; revision: number; type: string };
      expect(row).toMatchObject({ aggregate_id: noteId, revision: 1, type: 'evid.note.created' });
      expect(good.events.map((e) => e.eventId)).toEqual([row.event_id]);
    } finally {
      raw.close();
    }
  });

  it('CTR-EVT-001:EVT-2 the dispatcher delivers at least once and in revision order per aggregate; a failing event blocks only its own aggregate', async () => {
    const storage = openSqliteStorage({ path: ':memory:' });
    openStorages.push(storage);
    const state = freshState();
    const kit = build(storage, noteDefinitions(state));
    const tenant = kit.tenantId;
    const a = kit.ids.next();
    const b = kit.ids.next();
    const at = kit.clock.iso();
    // Appended out of order on purpose; interleaves two aggregates.
    await storage.transaction((tx) => {
      for (const [id, rev] of [[a, 3], [b, 2], [a, 1], [b, 1], [a, 2]] as const) tx.outbox.append(envelopeOf(kit.ids, tenant, id, rev, at));
      return ok(undefined);
    });
    state.failConsumer = 1; // the first delivery attempt (aggregate a, revision 1) fails once
    await kit.outbox.runOnce();
    // b flows; a is held back at its failed head so revision 2 and 3 are NOT delivered ahead of 1.
    expect(state.consumed).toEqual([`${b}:1`, `${b}:2`]);
    kit.clock.advance(MIN);
    await kit.outbox.drain();
    const order = (id: string) => state.consumed.filter((c) => c.startsWith(id)).map((c) => Number(c.split(':')[1]));
    expect(order(a)).toEqual([1, 2, 3]);
    expect(order(b)).toEqual([1, 2]);
    // Redelivery after failure is the at-least-once path; nothing was delivered twice here because the inbox says done.
    expect(state.consumed).toHaveLength(5);
  });

  it('CTR-EVT-001:EVT-3 consumers are idempotent: the inbox mark commits with the side effect, a duplicate is acknowledged and skipped, a failure leaves no effect', async () => {
    const { k, state } = kernel();
    const noteId = k.ids.next<'Note'>();
    state.failEffect = 1;
    const created = unwrap(await k.cmd('evid.note.create', { noteId, title: 'a' }));
    const env = created.events[0] as EventEnvelope;
    await k.outbox.runOnce(); // effect consumer writes then fails -> its write must roll back
    const afterFail = await k.storage.read((tx) => ({ effect: tx.records.get(k.tenantId, 'evid.effect', env.eventId), inbox: tx.inbox.get('evid.note_effect', env.eventId) }));
    expect(afterFail.effect).toBeUndefined();
    expect(afterFail.inbox).toMatchObject({ status: 'retry', attempts: 1, lastError: 'DEPENDENCY_UNAVAILABLE' });
    k.clock.advance(MIN);
    await k.outbox.runOnce();
    const done = await k.storage.read((tx) => ({ effect: tx.records.get(k.tenantId, 'evid.effect', env.eventId), inbox: tx.inbox.get('evid.note_effect', env.eventId) }));
    expect(done.effect).toMatchObject({ revision: 1 });
    expect(done.inbox).toMatchObject({ status: 'done', attempts: 2, lastError: null });
    const calls = state.effectCalls;
    // Duplicate delivery of the very same event: acknowledged, side effect not run again.
    expect(await k.outbox.deliver('evid.note_effect', env)).toBe('duplicate');
    expect(await k.outbox.deliver('evid.note_effect', env)).toBe('duplicate');
    expect(state.effectCalls).toBe(calls);
    // Inbox rows are per consumer: the projection consumer got the same event exactly once through the dispatcher pass above.
    expect(state.consumed).toEqual([`${noteId}:1`]);
    expect(await k.storage.read((tx) => tx.inbox.get('evid.note_projection', env.eventId))).toMatchObject({ status: 'done' });
    expect(await k.outbox.deliver('evid.note_projection', env)).toBe('duplicate');
    expect(state.consumed).toEqual([`${noteId}:1`]);
  });

  it('CTR-EVT-001:EVT-5 event payload schemas are strict (undeclared fields cannot ride along) and P4 never flows to the event sink', async () => {
    const { k } = kernel();
    const rejected = await k.cmd('evid.note.bad_event', { noteId: k.ids.next() });
    expect(!rejected.ok && rejected.error.code).toBe('INTERNAL');
    expect(k.events).toHaveLength(0);
    expect(canFlow('P4', 'event')).toBe(false);
    const map = { schema: 'evid.note.exposed', fields: { noteId: { class: 'P0' as const }, privateKey: { class: 'P4' as const }, lat: { class: 'P3' as const, level: 'L4' as const }, lon: { class: 'P3' as const, level: 'L4' as const } } };
    const redacted = redactForEvent({ noteId: 'n', privateKey: 'P4-secret-key-material', lat: 52.520008, lon: 13.404954 }, map);
    expect(JSON.stringify(redacted.value)).not.toContain('P4-secret-key-material');
    expect(redacted.dropped).toContain('privateKey');
  });

  it('CTR-EVT-001:EVT-5 gap: the kernel emit path runs no payload classification check, so an event whose own schema declares a secret and exact coordinates is committed; the privacy library lets L4 reach the event sink', async () => {
    const { k } = kernel();
    const committed = unwrap(await k.cmd('evid.note.expose', { noteId: k.ids.next() }));
    expect(committed.events[0]?.payload).toMatchObject({ privateKey: 'P4-secret-key-material', lat: 52.520008, lon: 13.404954 });
    const pending = await k.storage.read((tx) => tx.outbox.pending('probe', ['evid.note.exposed'], k.clock.now(), 10));
    expect(pending).toHaveLength(1);
    expect(capLocation('L4', 'event')).toBe('L4');
  });

  it('CTR-EVT-001:EVT-6 after 8 attempts with CTR-IDM-001 backoff the event moves to dead_letter with its error code, and the storage requeue primitive replays it', async () => {
    expect(MAX_DELIVERY_ATTEMPTS).toBe(8);
    const { k, state } = kernel();
    state.failConsumer = 1000;
    const created = unwrap(await k.cmd('evid.note.create', { noteId: k.ids.next<'Note'>(), title: 'dlq' }));
    const env = created.events[0] as EventEnvelope;
    const inbox = () => k.storage.read((tx) => tx.inbox.get('evid.note_projection', env.eventId));
    const nextDelays: number[] = [];
    for (let attempt = 1; attempt <= 7; attempt++) {
      const stats = await k.outbox.runOnce();
      expect(stats.retried).toBe(1);
      const row = await inbox();
      expect(row).toMatchObject({ status: 'retry', attempts: attempt, lastError: 'DEPENDENCY_UNAVAILABLE' });
      nextDelays.push(Date.parse(row?.nextAttemptAt ?? '') - k.clock.now());
      k.clock.advance(31_000); // beyond the 30 s backoff cap
    }
    // Full jitter with the harness' fixed random 0.5: floor(0.5 * min(30 s, 500 ms * 2^(attempt-1))).
    expect(nextDelays).toEqual([1, 2, 3, 4, 5, 6, 7].map((n) => fullJitterDelay(n, () => 0.5)));
    expect(nextDelays).toEqual([250, 500, 1000, 2000, 4000, 8000, 15000]);
    const last = await k.outbox.runOnce();
    expect(last.deadLettered).toBe(1);
    expect(await inbox()).toMatchObject({ status: 'dead', attempts: 8 });
    const letters = await k.storage.read((tx) => tx.deadLetters.list('evid.note_projection'));
    expect(letters).toHaveLength(1);
    expect(letters[0]).toMatchObject({ consumer: 'evid.note_projection', eventId: env.eventId, attempts: 8, errorCode: 'DEPENDENCY_UNAVAILABLE', type: 'evid.note.created' });
    // A dead event is not delivered again by itself.
    expect((await k.outbox.runOnce()).delivered).toBe(0);
    // Operator replay primitive: requeue, fix the consumer, deliver.
    state.failConsumer = 0;
    unwrap(await k.storage.transaction((tx) => tx.deadLetters.requeue('evid.note_projection', env.eventId, k.clock.now())));
    expect((await k.outbox.runOnce()).delivered).toBeGreaterThanOrEqual(1);
    expect(await inbox()).toMatchObject({ status: 'done' });
    expect(await k.storage.read((tx) => tx.deadLetters.get('evid.note_projection', env.eventId))).toBeUndefined();
    expect(state.consumed).toContain(`${env.aggregate.id}:1`);
    // The replay capability is declared for relay operators; no command bound to it is registered in this repository.
    expect(DEFAULT_CAPABILITY_ENTRIES.find((e) => e.name === 'platform.deadletter.replay')).toMatchObject({ surface: 'relay', minRole: 'relay_operator', module: 'F16.S01.M01' });
  });

  it('CTR-EVT-001:EVT-8 vault events are written to the local IndexedDB outbox in the same transaction as the state change, drive local consumers and never reach the sync outbox by themselves', async () => {
    const factory = new IDBFactory();
    const open = () => openIndexedDbStorage({ name: 'classrup-vault:evidence', indexedDB: factory, clock: createFakeClock(START) });
    const first = await open();
    const state = freshState();
    const kit = build(first, noteDefinitions(state));
    const failed = await kit.cmd('evid.note.create', { noteId: kit.ids.next(), title: 'doomed', mode: 'err' });
    expect(!failed.ok).toBe(true);
    const noteId = kit.ids.next();
    unwrap(await kit.cmd('evid.note.create', { noteId, title: 'kept' }));
    await first.close();
    // Reopen the persisted IndexedDB: the state change and its event are both there, the rolled-back command left nothing.
    const reopened = await open();
    openStorages.push(reopened);
    const seen = await reopened.read((tx) => ({
      note: tx.records.get(kit.tenantId, 'evid.note', noteId),
      pending: tx.outbox.pending('probe', ['evid.note.created'], kit.clock.now(), 10),
      sync: tx.sync.list({ limit: 10 }),
    }));
    expect(seen.note).toMatchObject({ revision: 1, data: { title: 'kept' } });
    expect(seen.pending).toHaveLength(1);
    expect(seen.pending[0]?.envelope).toMatchObject({ type: 'evid.note.created', aggregate: { id: noteId }, revision: 1 });
    // Nothing was queued for any destination: events stay on the device unless an explicit command enqueues a signed statement.
    expect(seen.sync).toEqual([]);
    // Local consumers are driven from that outbox.
    const again = build(reopened, noteDefinitions(state));
    await again.outbox.drain();
    expect(state.consumed).toEqual([`${noteId}:1`]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe('CTR-TST-001 determinism and traceability', () => {
  it('CTR-TST-001:TST-3 the kernel test harness is deterministic: injected clock and id generator reproduce identical ids, events and timestamps, with no network', async () => {
    vi.stubGlobal('fetch', () => {
      throw new Error('network used in a unit test');
    });
    const run = async (seed: number) => {
      const { k } = kernel({ seed });
      const editor = k.user(['editor']);
      const noteId = k.ids.next<'Note'>();
      unwrap(await k.cmd('evid.note.create', { noteId, title: 'a' }));
      k.clock.advance(1234);
      unwrap(await k.cmd('evid.note.rename', { noteId, title: 'b', expectedRevision: 1 }, { actor: editor }));
      await k.drainOutbox();
      return { tenantId: k.tenantId, noteId, events: JSON.stringify(k.events), actorId: k.actor.kind === 'anonymous' ? '' : k.actor.id };
    };
    const a = await run(5);
    const b = await run(5);
    expect(b).toEqual(a);
    expect((await run(6)).events).not.toBe(a.events);
    expect(JSON.parse(a.events).map((e: EventEnvelope) => e.occurredAt)).toEqual([START, '2026-11-04T10:00:01.234Z']);
    // The fake clock never follows wall time; seeded randomness reproduces bytes; the UUIDv7 generator is a pure function of both.
    const clock = createFakeClock(START);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(clock.iso()).toBe(START);
    const bytes = (seed: number) => {
      const out = new Uint8Array(16);
      createSeededRandom(seed)(out);
      return [...out];
    };
    expect(bytes(42)).toEqual(bytes(42));
    expect(bytes(42)).not.toEqual(bytes(43));
    const gen = (seed: number) => createUuidV7Generator({ now: () => Date.parse(START), random: createSeededRandom(seed) });
    const g1 = gen(9);
    const g2 = gen(9);
    expect([g1.next(), g1.next(), g1.next()]).toEqual([g2.next(), g2.next(), g2.next()]);
  });

  it('CTR-TST-001:TST-3 gap: vitest is configured with no setup file, so nothing blocks the network in unit tests and no failing seed is recorded by the runner', () => {
    expect(config.test?.setupFiles).toBeUndefined();
    expect(config.test?.globalSetup).toBeUndefined();
    expect(config.test?.environment).toBe('node');
  });

  it('CTR-TST-001:TST-4 every requirement row of every module spec maps to at least one planned test id', () => {
    const t = trace();
    expect(t.rows.length).toBeGreaterThan(1000);
    expect(t.rows.filter((r: { tests: string[] }) => r.tests.length === 0)).toEqual([]);
  });

  it('CTR-TST-001:TST-4 gap: planned test ids are mostly absent from test sources and no row carries an untested_reason, so coverage is not yet complete or documented', () => {
    const t = trace();
    const present = t.rows.filter((r: { tests: string[] }) => r.tests.some((id) => t.found.has(id)));
    expect(present.length).toBeGreaterThan(0);
    expect(present.length).toBeLessThan(t.rows.length);
    // Without a supplied execution result nothing counts as passing coverage.
    expect(t.rows.filter((r: { passing: string[] }) => r.passing.length > 0)).toEqual([]);
    expect(t.rows.some((r: Record<string, unknown>) => 'untested_reason' in r)).toBe(false);
  });
});
