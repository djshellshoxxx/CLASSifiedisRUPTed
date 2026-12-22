// F12.S03.M02 relay-wide RET-SIGNAL sweeper (CTR-PRV-001 PRV-8): expiry + counts-only rollup retention over a bounded batch,
// injected clock and store port. Port-level tests use an in-memory transactional store; the differential tests run the sweeper
// on the real kernel repos next to the existing purgeExpiredSignals and require identical results.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { appError, createFakeClock, defineCommand, defineQuery, err, ok, z, type AppError, type Result } from '@classrup/kernel';
import { createTestKernel } from '@classrup/kernel/testing';
import {
  SIGNAL_SWEEP_DEFAULT_BATCH,
  SIGNAL_SWEEP_MAX_BATCH,
  kernelSignalSweepStore,
  nextSignalSweepAtMs,
  planRollupWrite,
  rollupIdOf,
  runSignalSweepTick,
  signalSweepDue,
  sweepSignalRetention,
  type SignalSweepStore,
  type SignalSweepTx,
  type SweepRollupRow,
  type SweepSignalRow,
} from './sweep.ts';
import { purgeExpiredSignals, signalRepo, signalRollupRepo, signalsDefinitions, type Signal } from './index.ts';

const DAY = 86_400_000;
const START = '2026-11-04T10:00:00.000Z';
const NOW = Date.parse(START);
const SUBJECT = 'did:key:z6MkSubjectB';
const OTHER = 'did:key:z6MkSubjectOther';
const iso = (ms: number) => new Date(ms).toISOString();

// ---------------------------------------------------------------------------------------------- in-memory transactional store

interface Mem {
  readonly signals: Map<string, SweepSignalRow>;
  readonly rollups: Map<string, SweepRollupRow>;
}
function memoryStore(opts: { failPutOn?: number } = {}) {
  const state: Mem = { signals: new Map(), rollups: new Map() };
  let puts = 0;
  let removals = 0;
  const tx: SignalSweepTx = {
    expiredRollups: (nowIso, limit) => [...state.rollups.values()].filter((r) => r.expiresAt <= nowIso).sort((a, b) => (a.expiresAt === b.expiresAt ? a.id.localeCompare(b.id) : a.expiresAt < b.expiresAt ? -1 : 1)).slice(0, limit),
    expiredSignals: (nowIso, limit) => [...state.signals.values()].filter((s) => s.expiresAt <= nowIso).sort((a, b) => (a.expiresAt === b.expiresAt ? a.id.localeCompare(b.id) : a.expiresAt < b.expiresAt ? -1 : 1)).slice(0, limit),
    getRollup: (id) => state.rollups.get(id),
    putRollup: (id, row, expectedRevision) => {
      puts += 1;
      if (opts.failPutOn !== undefined && puts === opts.failPutOn) return err(appError('INTERNAL', { params: { reason: 'injected' } }));
      const prior = state.rollups.get(id);
      if ((prior?.revision ?? 0) !== expectedRevision) return err(appError('CONFLICT_REVISION'));
      state.rollups.set(id, { id, revision: (prior?.revision ?? 0) + 1, ...row });
      return ok();
    },
    removeRollup: (id, expectedRevision) => {
      const prior = state.rollups.get(id);
      if (!prior || prior.revision !== expectedRevision) return err(appError('CONFLICT_REVISION'));
      removals += 1;
      state.rollups.delete(id);
      return ok();
    },
    removeSignal: (id, expectedRevision) => {
      const prior = state.signals.get(id);
      if (!prior || prior.revision !== expectedRevision) return err(appError('CONFLICT_REVISION'));
      removals += 1;
      state.signals.delete(id);
      return ok();
    },
  };
  const store: SignalSweepStore = {
    transaction<T>(fn: (t: SignalSweepTx) => Result<T, AppError>): Result<T, AppError> {
      const snapshot = { signals: new Map(state.signals), rollups: new Map(state.rollups) };
      const result = fn(tx);
      if (!result.ok) {
        state.signals.clear();
        state.rollups.clear();
        for (const [k, v] of snapshot.signals) state.signals.set(k, v);
        for (const [k, v] of snapshot.rollups) state.rollups.set(k, v);
      }
      return result;
    },
  };
  let n = 0;
  const addSignal = (over: Partial<SweepSignalRow> & { expiresAt: string }): SweepSignalRow => {
    n += 1;
    const row: SweepSignalRow = { id: `sig-${String(n).padStart(5, '0')}`, revision: 1, subjectKey: SUBJECT, kind: 'no_show', ...over };
    state.signals.set(row.id, row);
    return row;
  };
  return { state, store, addSignal, counters: () => ({ puts, removals }) };
}
const dump = (m: Mem) => ({ signals: [...m.signals.keys()].sort(), rollups: [...m.rollups.values()].map((r) => ({ id: r.id, count: r.count, expiresAt: r.expiresAt, updatedAt: r.updatedAt })).sort((a, b) => a.id.localeCompare(b.id)) });
const unwrap = <T>(r: Result<T, AppError>): T => { if (!r.ok) throw new Error(`unexpected ${r.error.code}`); return r.value; };

describe('PRV-8 RET-SIGNAL sweep: expiry then counts-only rollup kept 365 days', () => {
  it('PRV-8 removes expired signals and keeps a counts-only rollup per subject, kind and expiry day for 365 days after the signal expired', () => {
    const m = memoryStore();
    const clock = createFakeClock(NOW);
    const expired1 = m.addSignal({ expiresAt: iso(NOW - 2 * DAY) });
    m.addSignal({ expiresAt: iso(NOW - 2 * DAY + 3_600_000) });
    m.addSignal({ expiresAt: iso(NOW - 2 * DAY), kind: 'spam_detected' });
    const live = m.addSignal({ expiresAt: iso(NOW + DAY) });
    const report = unwrap(sweepSignalRetention(m.store, clock));
    expect(report).toMatchObject({ signalsPurged: 3, rollupsWritten: 3, rollupsDropped: 0, rollupsSkippedExpired: 0, hasMore: false });
    expect([...m.state.signals.keys()]).toEqual([live.id]);
    const day = iso(NOW - 2 * DAY).slice(0, 10);
    const noShow = m.state.rollups.get(rollupIdOf(SUBJECT, 'no_show', iso(NOW - 2 * DAY)))!;
    expect(noShow).toMatchObject({ subjectKey: SUBJECT, kind: 'no_show', count: 2, updatedAt: START, expiresAt: iso(NOW - 2 * DAY + 365 * DAY) });
    expect(rollupIdOf(SUBJECT, 'no_show', expired1.expiresAt)).toBe(`${SUBJECT}\u0001no_show\u0001${day}`);
    // counts only: no weights, sources, evidence or reasons are retained
    expect(Object.keys(noShow).sort()).toEqual(['count', 'expiresAt', 'id', 'kind', 'revision', 'subjectKey', 'updatedAt']);
    expect(m.state.rollups.size).toBe(2);
  });

  it('PRV-8 a rollup lives at most 365 days: never longer than 365 days from the sweep that wrote it', () => {
    const m = memoryStore();
    const clock = createFakeClock(NOW);
    // signal expired 100 days ago: rollup ends 265 days from now (365 d after the signal expiry), not 365 d from now
    m.addSignal({ expiresAt: iso(NOW - 100 * DAY) });
    unwrap(sweepSignalRetention(m.store, clock));
    const row = [...m.state.rollups.values()][0]!;
    expect(Date.parse(row.expiresAt)).toBe(NOW - 100 * DAY + 365 * DAY);
    expect(Date.parse(row.expiresAt) - NOW).toBeLessThanOrEqual(365 * DAY);
    // a signal that expires in the future relative to the sweep never produces a rollup earlier than the signal ends
    m.addSignal({ expiresAt: iso(NOW) });
    unwrap(sweepSignalRetention(m.store, clock));
    for (const r of m.state.rollups.values()) expect(Date.parse(r.expiresAt) - NOW).toBeLessThanOrEqual(365 * DAY);
  });

  it('PRV-8 does not extend an earlier rollup when later signals of the same bucket are swept (PR #212 behaviour on the port)', () => {
    const m = memoryStore();
    const clock = createFakeClock(NOW);
    const sameDay = iso(NOW - 300 * DAY);
    m.addSignal({ expiresAt: sameDay });
    unwrap(sweepSignalRetention(m.store, clock));
    const first = [...m.state.rollups.values()][0]!;
    expect(first.expiresAt).toBe(iso(NOW - 300 * DAY + 365 * DAY));
    // 30 days later (the rollup is live until NOW + 65 d) another signal of the same bucket day is swept: count grows, expiry must not move
    clock.set(NOW + 30 * DAY);
    m.addSignal({ expiresAt: iso(Date.parse(sameDay) + 3_600_000) });
    unwrap(sweepSignalRetention(m.store, clock));
    const second = m.state.rollups.get(first.id)!;
    expect(second.count).toBe(2);
    expect(second.expiresAt).toBe(first.expiresAt);
  });

  it('PRV-8 does not resurrect an expired rollup: a stale rollup is dropped and a signal whose rollup window already passed writes none', () => {
    const m = memoryStore();
    const clock = createFakeClock(NOW);
    // a signal that expired 400 days ago would get a rollup that ended 35 days ago: no rollup
    m.addSignal({ expiresAt: iso(NOW - 400 * DAY) });
    // a stale expired rollup that nobody swept yet
    const stale = { id: rollupIdOf(SUBJECT, 'no_show', iso(NOW - 500 * DAY)), revision: 1, subjectKey: SUBJECT, kind: 'no_show', count: 4, updatedAt: iso(NOW - 400 * DAY), expiresAt: iso(NOW - 135 * DAY) };
    m.state.rollups.set(stale.id, stale);
    const report = unwrap(sweepSignalRetention(m.store, clock));
    expect(report).toMatchObject({ signalsPurged: 1, rollupsDropped: 1, rollupsWritten: 0, rollupsSkippedExpired: 1, hasMore: false });
    expect(m.state.rollups.size).toBe(0);
    expect(m.state.signals.size).toBe(0);
  });

  it('PRV-8 a stale expired rollup in the same bucket is replaced by a fresh count of one, never added to or extended', () => {
    const nowMs = NOW;
    const expiresAt = iso(NOW - 2 * DAY);
    const id = rollupIdOf(SUBJECT, 'no_show', expiresAt);
    const stale: SweepRollupRow = { id, revision: 3, subjectKey: SUBJECT, kind: 'no_show', count: 9, updatedAt: iso(NOW - 600 * DAY), expiresAt: iso(NOW - 1000) };
    const plan = planRollupWrite({ subjectKey: SUBJECT, kind: 'no_show', expiresAt }, stale, nowMs);
    expect(plan).toEqual({ skip: false, id, expectedRevision: 3, row: { subjectKey: SUBJECT, kind: 'no_show', count: 1, updatedAt: START, expiresAt: iso(NOW - 2 * DAY + 365 * DAY) } });
    // a live prior is incremented and keeps the earlier expiry
    const live: SweepRollupRow = { ...stale, count: 2, expiresAt: iso(NOW + 10 * DAY) };
    expect(planRollupWrite({ subjectKey: SUBJECT, kind: 'no_show', expiresAt }, live, nowMs)).toEqual({ skip: false, id, expectedRevision: 3, row: { subjectKey: SUBJECT, kind: 'no_show', count: 3, updatedAt: START, expiresAt: iso(NOW + 10 * DAY) } });
    // a live prior that would end later than this signal's rollup bound (NOW + 363 d) is clamped down, never kept longer
    const longer: SweepRollupRow = { ...stale, count: 2, expiresAt: iso(NOW + 364 * DAY) };
    const clamped = planRollupWrite({ subjectKey: SUBJECT, kind: 'no_show', expiresAt }, longer, nowMs);
    expect(clamped.skip === false && clamped.row.expiresAt).toBe(iso(NOW - 2 * DAY + 365 * DAY));
    // nothing to write once the rollup window has passed, or when the time is unusable
    expect(planRollupWrite({ subjectKey: SUBJECT, kind: 'no_show', expiresAt: iso(NOW - 366 * DAY) }, undefined, nowMs)).toEqual({ skip: true });
    expect(planRollupWrite({ subjectKey: SUBJECT, kind: 'no_show', expiresAt: 'garbage' }, undefined, nowMs)).toEqual({ skip: true });
    expect(planRollupWrite({ subjectKey: SUBJECT, kind: 'no_show', expiresAt }, undefined, Number.NaN)).toEqual({ skip: true });
  });

  it('PRV-8 is idempotent: a second sweep at the same time changes nothing and reports zeros', () => {
    const m = memoryStore();
    const clock = createFakeClock(NOW);
    for (let i = 0; i < 7; i += 1) m.addSignal({ expiresAt: iso(NOW - (1 + i) * DAY), subjectKey: i % 2 ? SUBJECT : OTHER });
    unwrap(sweepSignalRetention(m.store, clock));
    const after = dump(m.state);
    const again = unwrap(sweepSignalRetention(m.store, clock));
    expect(again).toMatchObject({ signalsPurged: 0, rollupsDropped: 0, rollupsWritten: 0, hasMore: false });
    expect(dump(m.state)).toEqual(after);
    // and later, only rollups that really ended are dropped; counts are never re-added
    clock.set(NOW + 366 * DAY);
    const later = unwrap(sweepSignalRetention(m.store, clock));
    expect(later.signalsPurged).toBe(0);
    expect(later.rollupsDropped).toBeGreaterThan(0);
  });
});

describe('PRV-8 bounded batches and atomicity', () => {
  it('PRV-8 each call removes at most batchSize rows, reports hasMore, and a loop converges to the same state as one unbounded sweep', () => {
    const build = () => {
      const m = memoryStore();
      for (let i = 0; i < 25; i += 1) m.addSignal({ expiresAt: iso(NOW - (1 + (i % 9)) * DAY - i * 1000), subjectKey: i % 3 === 0 ? OTHER : SUBJECT, kind: i % 4 === 0 ? 'spam_detected' : 'no_show' });
      for (let i = 0; i < 4; i += 1) {
        const id = rollupIdOf(SUBJECT, 'dispute_opened', iso(NOW - (500 + i) * DAY));
        m.state.rollups.set(id, { id, revision: 1, subjectKey: SUBJECT, kind: 'dispute_opened', count: 1, updatedAt: iso(NOW - 500 * DAY), expiresAt: iso(NOW - (10 + i) * DAY) });
      }
      return m;
    };
    const bounded = build();
    const clock = createFakeClock(NOW);
    let calls = 0;
    let hasMore = true;
    while (hasMore) {
      const before = bounded.counters().removals;
      const r = unwrap(sweepSignalRetention(bounded.store, clock, { batchSize: 4 }));
      expect(bounded.counters().removals - before).toBeLessThanOrEqual(4);
      expect(r.signalsPurged + r.rollupsDropped).toBeLessThanOrEqual(4);
      hasMore = r.hasMore;
      calls += 1;
      expect(calls).toBeLessThan(50);
    }
    expect(calls).toBeGreaterThan(5);
    const whole = build();
    unwrap(sweepSignalRetention(whole.store, clock, { batchSize: SIGNAL_SWEEP_MAX_BATCH }));
    expect(dump(bounded.state)).toEqual(dump(whole.state));
  });

  it('PRV-8 batch size is clamped (default 500, hard maximum 5 000) and nonsense falls back to the default', () => {
    expect([SIGNAL_SWEEP_DEFAULT_BATCH, SIGNAL_SWEEP_MAX_BATCH]).toEqual([500, 5000]);
    const clock = createFakeClock(NOW);
    const sweptWith = (batchSize: number | undefined) => {
      const m = memoryStore();
      for (let i = 0; i < 6000; i += 1) m.addSignal({ expiresAt: iso(NOW - DAY - i) });
      const r = unwrap(sweepSignalRetention(m.store, clock, batchSize === undefined ? {} : { batchSize }));
      return r.signalsPurged;
    };
    expect(sweptWith(undefined)).toBe(500);
    expect(sweptWith(10_000_000)).toBe(5000);
    expect(sweptWith(0)).toBe(1);
    expect(sweptWith(-5)).toBe(1);
    expect(sweptWith(Number.NaN)).toBe(500);
    expect(sweptWith(2.9)).toBe(2);
  });

  it('PRV-8 a failing write rolls the whole batch back (no half-swept state, no lost or double counts) and the retry converges', () => {
    const m = memoryStore({ failPutOn: 2 });
    const clock = createFakeClock(NOW);
    for (let i = 0; i < 4; i += 1) m.addSignal({ expiresAt: iso(NOW - (1 + i) * DAY) });
    const before = dump(m.state);
    const failed = sweepSignalRetention(m.store, clock);
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error.code).toBe('INTERNAL');
    expect(dump(m.state)).toEqual(before);
    const retry = unwrap(sweepSignalRetention(m.store, clock));
    expect(retry).toMatchObject({ signalsPurged: 4, rollupsWritten: 4 });
    expect([...m.state.rollups.values()].every((r) => r.count === 1)).toBe(true);
  });

  it('PRV-8 a revision conflict (another writer touched a row) aborts the batch and leaves the state untouched', () => {
    const m = memoryStore();
    const clock = createFakeClock(NOW);
    m.addSignal({ expiresAt: iso(NOW - DAY) });
    const racing: SignalSweepStore = {
      transaction: (fn) => m.store.transaction((tx) => fn({ ...tx, removeSignal: () => err(appError('CONFLICT_REVISION')) })),
    };
    const r = sweepSignalRetention(racing, clock);
    expect(r.ok).toBe(false);
    expect(m.state.signals.size).toBe(1);
    expect(m.state.rollups.size).toBe(0);
  });
});

describe('PRV-8 sweep schedule (relay-wide, daily 04:00 UTC)', () => {
  it('PRV-8 nextSignalSweepAtMs is the next 04:00:00.000 UTC strictly after now', () => {
    expect(iso(nextSignalSweepAtMs(Date.parse('2026-11-04T03:59:59.999Z')))).toBe('2026-11-04T04:00:00.000Z');
    expect(iso(nextSignalSweepAtMs(Date.parse('2026-11-04T04:00:00.000Z')))).toBe('2026-11-05T04:00:00.000Z');
    expect(iso(nextSignalSweepAtMs(Date.parse('2026-12-31T23:00:00.000Z')))).toBe('2027-01-01T04:00:00.000Z');
  });

  it('PRV-8 a sweep is due once per day slot, again after a missed slot, after a backlog, never-run and a clock that went backwards', () => {
    const at = (s: string) => Date.parse(s);
    const done = at('2026-11-04T04:00:30.000Z');
    expect(signalSweepDue({ nowMs: at('2026-11-04T23:00:00.000Z'), lastCompletedAtMs: done })).toBe(false);
    expect(signalSweepDue({ nowMs: at('2026-11-05T03:59:59.999Z'), lastCompletedAtMs: done })).toBe(false);
    expect(signalSweepDue({ nowMs: at('2026-11-05T04:00:00.000Z'), lastCompletedAtMs: done })).toBe(true);
    expect(signalSweepDue({ nowMs: at('2026-11-20T10:00:00.000Z'), lastCompletedAtMs: done })).toBe(true);
    expect(signalSweepDue({ nowMs: at('2026-11-04T23:00:00.000Z'), lastCompletedAtMs: done, backlog: true })).toBe(true);
    expect(signalSweepDue({ nowMs: at('2026-11-04T23:00:00.000Z') })).toBe(true);
    expect(signalSweepDue({ nowMs: at('2026-11-03T23:00:00.000Z'), lastCompletedAtMs: done })).toBe(true);
    expect(signalSweepDue({ nowMs: Number.NaN, lastCompletedAtMs: done })).toBe(true);
  });

  it('PRV-8 a tick sweeps at most maxBatches batches, carries the backlog to the next tick and completes the slot only when the store is drained', () => {
    const m = memoryStore();
    const clock = createFakeClock('2026-11-04T05:00:00.000Z');
    for (let i = 0; i < 10; i += 1) m.addSignal({ expiresAt: iso(clock.now() - DAY - i * 1000) });
    const notDue = runSignalSweepTick(m.store, clock, { lastCompletedAtMs: clock.now() - 1000 });
    expect(unwrap(notDue)).toMatchObject({ ran: false, state: { lastCompletedAtMs: clock.now() - 1000 } });
    expect(m.state.signals.size).toBe(10);

    const t1 = unwrap(runSignalSweepTick(m.store, clock, {}, { batchSize: 3, maxBatches: 2 }));
    expect(t1).toMatchObject({ ran: true, batches: 2, signalsPurged: 6, state: { backlog: true } });
    expect(t1.state.lastCompletedAtMs).toBeUndefined();
    expect(m.state.signals.size).toBe(4);

    const t2 = unwrap(runSignalSweepTick(m.store, clock, t1.state, { batchSize: 3, maxBatches: 5 }));
    expect(t2).toMatchObject({ ran: true, signalsPurged: 4, state: { backlog: false, lastCompletedAtMs: clock.now() } });
    expect(m.state.signals.size).toBe(0);
    // the next tick the same day does nothing
    expect(unwrap(runSignalSweepTick(m.store, clock, t2.state))).toMatchObject({ ran: false });
  });

  it('PRV-8 a failed batch leaves the schedule state unchanged so the next tick retries', () => {
    const m = memoryStore({ failPutOn: 1 });
    const clock = createFakeClock('2026-11-04T05:00:00.000Z');
    m.addSignal({ expiresAt: iso(clock.now() - DAY) });
    const r = runSignalSweepTick(m.store, clock, { lastCompletedAtMs: clock.now() - 3 * DAY });
    expect(r.ok).toBe(false);
    expect(m.state.signals.size).toBe(1);
    const retry = unwrap(runSignalSweepTick(m.store, clock, { lastCompletedAtMs: clock.now() - 3 * DAY }));
    expect(retry).toMatchObject({ ran: true, signalsPurged: 1 });
  });
});

// ---------------------------------------------------------------------------------------------- differential on the kernel repos

function vault() {
  const probe = createTestKernel({ start: START });
  const principal = probe.actor;
  if (principal.kind !== 'user') throw new Error('unexpected actor');
  const defs = signalsDefinitions({ mode: 'vault', principalKey: principal.id });
  probe.registry.add(...defs.all);
  const seed = defineCommand({
    name: 'signals.sweeptest.seed', module: 'F12.S03.M02', capability: 'signals.sweeptest.seed', idempotent: false,
    input: z.strictObject({ rows: z.array(z.strictObject({ subjectKey: z.string(), kind: z.string(), observedAt: z.string(), expiresAt: z.string() })) }),
    handler: (ctx, input) => {
      for (const row of input.rows) {
        const data = { ...row, kind: row.kind, weight: 5, halfLifeDays: 30, sourceModule: 'test' } as unknown as Signal;
        const saved = ctx.tx.repo(signalRepo).put(ctx.ids.next(), data, { expectedRevision: 0 });
        if (!saved.ok) return saved;
      }
      return ok({ seeded: input.rows.length });
    },
  });
  const purge = defineCommand({
    name: 'signals.sweeptest.purge', module: 'F12.S03.M02', capability: 'signals.sweeptest.purge', idempotent: false, input: z.strictObject({}),
    handler: (ctx) => { const r = purgeExpiredSignals(ctx); return r.ok ? ok(r.value) : r; },
  });
  const sweep = defineCommand({
    name: 'signals.sweeptest.sweep', module: 'F12.S03.M02', capability: 'signals.sweeptest.sweep', idempotent: false,
    input: z.strictObject({ batchSize: z.number().optional() }),
    handler: (ctx, input) => {
      const r = sweepSignalRetention(kernelSignalSweepStore(ctx.tx), ctx.clock, input.batchSize === undefined ? {} : { batchSize: input.batchSize });
      return r.ok ? ok(r.value) : r;
    },
  });
  const state = defineQuery({
    name: 'signals.sweeptest.state', module: 'F12.S03.M02', capability: 'signals.sweeptest.state', input: z.strictObject({}),
    handler: (ctx) => {
      const sig = ctx.tx.repo(signalRepo).query({ limit: 500 });
      const roll = ctx.tx.repo(signalRollupRepo).query({ limit: 500 });
      if (!sig.ok || !roll.ok) return ok({ signals: [], rollups: [] });
      return ok({
        signals: sig.value.items.map((r) => `${r.data.subjectKey}|${r.data.kind}|${r.data.expiresAt}`).sort(),
        rollups: roll.value.items.map((r) => ({ id: r.id, ...r.data })).sort((a, b) => a.id.localeCompare(b.id)),
      });
    },
  });
  probe.registry.add(seed, purge, sweep, state);
  const run = async (name: string, input: unknown) => {
    const r = await probe.cmd(name, input, { actor: principal });
    if (!r.ok) throw new Error(`${name}: ${r.error.code}`);
    return r.value.value as Record<string, unknown>;
  };
  const snapshot = async () => {
    const r = await probe.ask('signals.sweeptest.state', {}, { actor: principal });
    if (!r.ok) throw new Error(`state: ${r.error.code}`);
    return r.value.value as { signals: string[]; rollups: unknown[] };
  };
  return { k: probe, run, snapshot };
}

describe('PRV-8 sweeper on the kernel repos matches the existing purge', () => {
  it('PRV-8 the kernel adapter sweeps expired signals into rollups, leaves live signals alone and is idempotent', async () => {
    const v = vault();
    await v.run('signals.sweeptest.seed', {
      rows: [
        { subjectKey: SUBJECT, kind: 'no_show', observedAt: iso(NOW - 40 * DAY), expiresAt: iso(NOW - 2 * DAY) },
        { subjectKey: SUBJECT, kind: 'no_show', observedAt: iso(NOW - 41 * DAY), expiresAt: iso(NOW - 2 * DAY + 60_000) },
        { subjectKey: SUBJECT, kind: 'dispute_opened', observedAt: iso(NOW - DAY), expiresAt: iso(NOW + 30 * DAY) },
      ],
    });
    const first = await v.run('signals.sweeptest.sweep', {});
    expect(first).toMatchObject({ signalsPurged: 2, rollupsWritten: 2, rollupsDropped: 0, hasMore: false });
    const snap = await v.snapshot();
    expect(snap.signals).toEqual([`${SUBJECT}|dispute_opened|${iso(NOW + 30 * DAY)}`]);
    expect(snap.rollups).toHaveLength(1);
    expect(snap.rollups[0]).toMatchObject({ subjectKey: SUBJECT, kind: 'no_show', count: 2, expiresAt: iso(NOW - 2 * DAY + 365 * DAY) });
    const again = await v.run('signals.sweeptest.sweep', {});
    expect(again).toMatchObject({ signalsPurged: 0, rollupsWritten: 0, rollupsDropped: 0 });
    expect(await v.snapshot()).toEqual(snap);
  });

  it('PRV-8 property: bounded sweeps over random signals and several sweep times end exactly where the unbounded purgeExpiredSignals ends', async () => {
    const rowArb = fc.record({
      subject: fc.constantFrom(SUBJECT, OTHER),
      kind: fc.constantFrom('no_show', 'spam_detected', 'dispute_opened'),
      // a few fixed days so that rows collide in the same rollup bucket, plus minutes inside the day
      expiresDays: fc.constantFrom(-700, -400, -300, -299, -120, -10, -9, 5, 20, 200),
      expiresMinutes: fc.constantFrom(0, 59, 600, 1439),
    });
    await fc.assert(
      fc.asyncProperty(
        fc.array(rowArb, { minLength: 1, maxLength: 16 }),
        fc.uniqueArray(fc.constantFrom(0, 5, 20, 30, 66, 100, 301, 366, 401, 701, 1100), { minLength: 1, maxLength: 4 }).map((a) => a.sort((x, y) => x - y)),
        fc.integer({ min: 1, max: 5 }),
        async (rows, sweepDays, batchSize) => {
          const input = {
            rows: rows.map((r) => ({
              subjectKey: r.subject,
              kind: r.kind,
              observedAt: iso(NOW - 400 * DAY),
              expiresAt: iso(NOW + r.expiresDays * DAY + r.expiresMinutes * 60_000),
            })),
          };
          const a = vault();
          const b = vault();
          await a.run('signals.sweeptest.seed', input);
          await b.run('signals.sweeptest.seed', input);
          for (const d of sweepDays) {
            a.k.clock.set(NOW + d * DAY);
            b.k.clock.set(NOW + d * DAY);
            await a.run('signals.sweeptest.purge', {});
            for (let i = 0; i < 100; i += 1) {
              const r = await b.run('signals.sweeptest.sweep', { batchSize });
              if (r['hasMore'] !== true) break;
            }
          }
          expect(await b.snapshot()).toEqual(await a.snapshot());
        },
      ),
      { numRuns: 150 },
    );
  });
});
