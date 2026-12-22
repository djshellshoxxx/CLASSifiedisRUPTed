// F15.S03.M02 retention pruner: 8 six-hourly, 30 daily, 12 monthly, 7 d WAL, 546 d ledger (CTR-IOX-001 IOX-3, PS-120-07.R02).
// Pure model over a catalog of records with an injected clock and a fake artifact store. No SQLite, no files.
import { createFakeClock } from '@classrup/kernel';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  KEEP_DAILY,
  KEEP_MONTHLY,
  KEEP_SIX_HOURLY,
  TIER_RETENTION_MS,
  assertRetentionSafe,
  planRetention,
  runRetention,
  tierExpiresAt,
  type ArtifactStorePort,
  type CatalogEntry,
  type RetentionPlan,
} from './index.ts';

const HOUR = 3_600_000;
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

const defaultTier = { full: 'six_hourly', wal: 'wal', tombstone_ledger: 'ledger', outbox_archive: 'archive' } as const;
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
let seq = 0;
function entry(kind: CatalogEntry['kind'], status: CatalogEntry['status'], startedMs: number, over: Partial<CatalogEntry> = {}): Mutable<CatalogEntry> {
  seq += 1;
  return { id: `${kind}-${String(seq).padStart(7, '0')}`, kind, tier: defaultTier[kind], status, startedAt: iso(startedMs), ...over };
}
const fulls = (list: readonly CatalogEntry[]) => list.filter((e) => e.kind === 'full');
const expireIds = (p: RetentionPlan) => new Set(p.expire.map((e) => e.id));
const keepIds = (p: RetentionPlan) => new Set(p.keep.map((k) => k.id));
const reasonCount = (p: RetentionPlan, reason: string) => p.keep.filter((k) => (k.reasons as readonly string[]).includes(reason)).length;

/** In-memory artifact store: an id is "on disk" until removed. Removing a missing artifact is a no-op (idempotent). */
function fakeStore(ids: Iterable<string>, failing: ReadonlySet<string> = new Set()): ArtifactStorePort & { readonly onDisk: Set<string> } {
  const onDisk = new Set(ids);
  return {
    onDisk,
    remove: async (id: string) => {
      if (failing.has(id)) throw new Error('EIO');
      onDisk.delete(id);
    },
  };
}

describe('IOX-3 retention keeps 8 six-hourly, 30 daily and 12 monthly full snapshots', () => {
  it('IOX-3 retention constants match the contract (8 six-hourly, 30 daily, 12 monthly)', () => {
    expect([KEEP_SIX_HOURLY, KEEP_DAILY, KEEP_MONTHLY]).toEqual([8, 30, 12]);
    expect(TIER_RETENTION_MS.ledger).toBe(546 * DAY);
    expect(TIER_RETENTION_MS.wal).toBe(7 * DAY);
  });

  it('IOX-3 keeps exactly the 8 newest, the newest of each of 30 days and the newest of each of 12 months (verified full snapshots)', () => {
    const start = Date.parse('2025-06-01T00:10:00.000Z');
    const all: CatalogEntry[] = [];
    for (let i = 0; i < 4 * 500; i += 1) all.push(entry('full', 'verified', start + i * 6 * HOUR));
    const now = start + 4 * 500 * 6 * HOUR;
    const plan = planRetention(all, now);
    expect(reasonCount(plan, 'six_hourly')).toBe(8);
    expect(reasonCount(plan, 'daily')).toBe(30);
    expect(reasonCount(plan, 'monthly')).toBe(12);
    expect(plan.keep.length).toBeLessThanOrEqual(KEEP_SIX_HOURLY + KEEP_DAILY + KEEP_MONTHLY);
    expect(plan.keep.length + plan.expire.length).toBe(all.length);
    // the 8 newest are exactly the last 8 records
    const newest8 = new Set(all.slice(-8).map((e) => e.id));
    for (const k of plan.keep) if ((k.reasons as readonly string[]).includes('six_hourly')) expect(newest8.has(k.id)).toBe(true);
    // never prune the newest
    expect(keepIds(plan).has(all.at(-1)!.id)).toBe(true);
    // kept snapshots carry the highest tier label they qualify for
    const newestKeep = plan.keep.find((k) => k.id === all.at(-1)!.id)!;
    expect(newestKeep.tier).toBe('monthly');
  });

  it('IOX-3 TEST-PS-120-09.T10 rotation over 14 simulated months incl. failed records leaves exactly 8/30/12, 7 d WAL and 546 d ledger and deletes expired artifacts from disk', async () => {
    const clock = createFakeClock('2025-09-01T00:17:00.000Z');
    const end = Date.parse('2026-11-04T00:00:00.000Z');
    const catalog: Mutable<CatalogEntry>[] = [];
    const byId = new Map<string, Mutable<CatalogEntry>>();
    const store = fakeStore([]);
    let tick = 0;
    while (clock.now() < end) {
      const t = clock.now();
      const add = (e: Mutable<CatalogEntry>) => { catalog.push(e); byId.set(e.id, e); store.onDisk.add(e.id); };
      // every 6 h: a full snapshot (every 11th one fails verification), plus a ledger append
      tick += 1;
      add(entry('full', tick % 11 === 0 ? 'failed' : 'verified', t));
      add(entry('tombstone_ledger', 'verified', t));
      // hourly WAL segment
      for (let h = 0; h < 6; h += 1) add(entry('wal', 'verified', t + h * HOUR + 30 * 60_000));
      clock.advance(6 * HOUR);
      // daily rotation, as the relay would run it
      if (tick % 4 === 0) {
        const report = await runRetention({ entries: catalog.filter((e) => e.status !== 'expired'), clock, store });
        expect(report.ok).toBe(true);
        if (report.ok) for (const id of report.value.removed) byId.get(id)!.status = 'expired';
      }
    }
    const report = await runRetention({ entries: catalog.filter((e) => e.status !== 'expired'), clock, store });
    expect(report.ok).toBe(true);
    if (report.ok) for (const id of report.value.removed) byId.get(id)!.status = 'expired';
    const now = clock.now();
    const live = catalog.filter((e) => e.status !== 'expired');
    const plan = planRetention(live, now);
    // fixed point: nothing more to expire, every live record is kept
    expect(plan.expire).toEqual([]);

    const verifiedFull = live.filter((e) => e.kind === 'full' && e.status === 'verified');
    expect(reasonCount(plan, 'six_hourly')).toBe(8);
    expect(reasonCount(plan, 'daily')).toBe(30);
    expect(reasonCount(plan, 'monthly')).toBe(12);
    expect(verifiedFull.length).toBeLessThanOrEqual(50);
    expect(verifiedFull.length).toBeGreaterThanOrEqual(30);
    // WAL: only segments younger than 7 days remain; ledger: only those younger than 546 days
    const wal = live.filter((e) => e.kind === 'wal');
    expect(wal.length).toBeGreaterThan(0);
    for (const w of wal) expect(now - Date.parse(w.startedAt)).toBeLessThan(7 * DAY);
    const ledger = live.filter((e) => e.kind === 'tombstone_ledger');
    for (const l of ledger) expect(now - Date.parse(l.startedAt)).toBeLessThan(546 * DAY);
    expect(ledger.length).toBe(catalog.filter((e) => e.kind === 'tombstone_ledger' && now - Date.parse(e.startedAt) < 546 * DAY).length);
    // failed records: only the ones younger than their 48 h tier retention remain
    for (const f of live.filter((e) => e.status === 'failed')) expect(now - Date.parse(f.startedAt)).toBeLessThan(48 * HOUR);
    // disk equals the live catalog: nothing expired stayed on disk, nothing live was deleted
    expect(store.onDisk).toEqual(new Set(live.map((e) => e.id)));
    // records are always kept (the catalog still has every record, only their artifacts and status changed)
    expect(catalog.filter((e) => e.status === 'expired').length).toBeGreaterThan(1000);
  });

  it('IOX-3 only verified snapshots fill the rotation slots; unverified completed ones never push a verified one out', () => {
    const start = Date.parse('2026-10-01T00:00:00.000Z');
    const verified = Array.from({ length: 8 }, (_, i) => entry('full', 'verified', start + i * 6 * HOUR));
    const unverified = Array.from({ length: 8 }, (_, i) => entry('full', 'completed', start + (8 + i) * 6 * HOUR));
    const plan = planRetention([...verified, ...unverified], start + 20 * 6 * HOUR);
    for (const v of verified) expect(keepIds(plan).has(v.id)).toBe(true);
  });
});

describe('IOX-3 deletion rules for failed and completed records (PS-120-03.R03)', () => {
  const now = Date.parse('2026-11-04T00:00:00.000Z');

  it('IOX-3 TEST-PS-120-09.T24 a failed full artifact is deleted exactly when its 48 h tier retention elapses; the record is only marked expired', () => {
    const young = entry('full', 'failed', now - 48 * HOUR + 1);
    const old = entry('full', 'failed', now - 48 * HOUR);
    const newestVerified = entry('full', 'verified', now - HOUR);
    const plan = planRetention([young, old, newestVerified], now);
    expect(expireIds(plan)).toEqual(new Set([old.id]));
    expect(plan.expire[0]?.reason).toBe('failed_tier_elapsed');
    expect(keepIds(plan).has(young.id)).toBe(true);
    // a failed record in a longer tier keeps its artifact for that tier
    const failedDaily = entry('full', 'failed', now - 10 * DAY, { tier: 'daily' });
    const failedDailyOld = entry('full', 'failed', now - 30 * DAY, { tier: 'daily' });
    const p2 = planRetention([failedDaily, failedDailyOld, newestVerified], now);
    expect(expireIds(p2)).toEqual(new Set([failedDailyOld.id]));
  });

  it('IOX-3 TEST-PS-120-09.T24 a completed (unverified) artifact expires only after retention AND only when a newer verified snapshot exists', () => {
    const oldCompleted = entry('full', 'completed', now - 5 * DAY);
    const withoutNewer = planRetention([oldCompleted], now);
    expect(expireIds(withoutNewer).size).toBe(0);
    expect(keepIds(withoutNewer).has(oldCompleted.id)).toBe(true);
    const olderVerified = entry('full', 'verified', now - 6 * DAY);
    const stillNoNewer = planRetention([oldCompleted, olderVerified], now);
    expect(expireIds(stillNoNewer).size).toBe(0);
    const newerVerified = entry('full', 'verified', now - 2 * HOUR);
    const withNewer = planRetention([oldCompleted, newerVerified], now);
    expect(expireIds(withNewer)).toEqual(new Set([oldCompleted.id]));
    // a recent completed record is never expired, newer verified snapshot or not
    const recent = entry('full', 'completed', now - 3 * HOUR);
    expect(expireIds(planRetention([recent, newerVerified], now)).size).toBe(0);
  });

  it('IOX-3 a running record and an outbox_archive record are never expired (no policy: fail closed)', () => {
    const running = entry('full', 'running', now - 400 * DAY);
    const archive = entry('outbox_archive', 'verified', now - 900 * DAY);
    const newest = entry('full', 'verified', now - HOUR);
    const plan = planRetention([running, archive, newest], now);
    expect(plan.expire).toEqual([]);
    expect(plan.keep.find((k) => k.id === archive.id)?.reasons).toContain('no_policy');
    expect(plan.keep.find((k) => k.id === running.id)?.reasons).toContain('in_flight');
  });

  it('IOX-3 records with unparseable timestamps and an invalid clock fail closed: nothing is expired', () => {
    const bad = entry('full', 'failed', now - 900 * DAY, { startedAt: 'not-a-time' });
    const old = entry('full', 'failed', now - 900 * DAY);
    const p1 = planRetention([bad, old], now);
    expect(expireIds(p1)).toEqual(new Set([old.id]));
    expect(p1.keep.find((k) => k.id === bad.id)?.reasons).toContain('unparseable_time');
    expect(p1.anomalies).toContain('unparseable_time');
    const p2 = planRetention([old], Number.NaN);
    expect(p2.expire).toEqual([]);
    expect(p2.anomalies).toContain('clock_invalid');
  });
});

describe('IOX-3 never prune the newest and what restore needs', () => {
  const now = Date.parse('2026-11-10T14:00:00.000Z');

  it('IOX-3 the newest verified full snapshot survives even when it is very old and everything newer is unverified or failed', () => {
    const onlyVerified = entry('full', 'verified', now - 700 * DAY);
    const newerFailed = entry('full', 'failed', now - DAY);
    const newerCompleted = entry('full', 'completed', now - 5 * HOUR);
    const plan = planRetention([onlyVerified, newerFailed, newerCompleted], now);
    expect(keepIds(plan).has(onlyVerified.id)).toBe(true);
    expect(plan.keep.find((k) => k.id === onlyVerified.id)?.reasons).toContain('newest_verified');
  });

  it('IOX-3 the newest WAL segment and the newest tombstone ledger are kept even beyond their windows', () => {
    const wal = [entry('wal', 'verified', now - 30 * DAY), entry('wal', 'verified', now - 20 * DAY)];
    const ledgers = [entry('tombstone_ledger', 'verified', now - 700 * DAY), entry('tombstone_ledger', 'verified', now - 600 * DAY)];
    const full = entry('full', 'verified', now - HOUR);
    const plan = planRetention([...wal, ...ledgers, full], now);
    expect(expireIds(plan)).toEqual(new Set([wal[0]!.id, ledgers[0]!.id]));
    expect(keepIds(plan).has(wal[1]!.id)).toBe(true);
    expect(keepIds(plan).has(ledgers[1]!.id)).toBe(true);
  });

  it('IOX-3 a WAL segment is deleted only when a newer verified full snapshot covers it', () => {
    const wal = [entry('wal', 'verified', now - 30 * DAY), entry('wal', 'verified', now - 29 * DAY)];
    const noFull = planRetention(wal, now);
    expect(noFull.expire).toEqual([]);
    const withFull = planRetention([...wal, entry('full', 'completed', now - HOUR)], now);
    expect(withFull.expire).toEqual([]); // completed is not verified
    const covered = planRetention([...wal, entry('full', 'verified', now - HOUR)], now);
    expect(expireIds(covered)).toEqual(new Set([wal[0]!.id]));
  });

  it('IOX-3 the full snapshot that is the base of the oldest retained WAL segment is never deleted', () => {
    // fulls at 00/06/12/18, WAL hourly at hh:30; now = Nov 10 14:00 so the oldest retained WAL starts at Nov 3 14:30
    const day0 = Date.parse('2026-11-01T00:00:00.000Z');
    const snaps: CatalogEntry[] = [];
    for (let i = 0; i < 4 * 9 + 3; i += 1) snaps.push(entry('full', 'verified', day0 + i * 6 * HOUR));
    const wal: CatalogEntry[] = [];
    for (let h = 0; h < 24 * 9 + 14; h += 1) wal.push(entry('wal', 'verified', day0 + h * HOUR + 30 * 60_000));
    const at = Date.parse('2026-11-10T14:00:00.000Z');
    const base = snaps.find((s) => s.startedAt === '2026-11-03T12:00:00.000Z')!; // newest full at or before 2026-11-03T14:30
    const withWal = planRetention([...snaps, ...wal], at);
    expect(keepIds(withWal).has(base.id)).toBe(true);
    expect(withWal.keep.find((k) => k.id === base.id)?.reasons).toEqual(['wal_base']);
    const withoutWal = planRetention(snaps, at);
    expect(expireIds(withoutWal).has(base.id)).toBe(true);
  });
});

describe('IOX-3 runRetention applies the plan through the artifact port', () => {
  const clock = createFakeClock('2026-11-04T00:00:00.000Z');
  const now = clock.now();

  it('IOX-3 dry run (relay backup prune --dry-run) reports the plan and deletes nothing', async () => {
    const newest = entry('full', 'verified', now - HOUR);
    const old = entry('full', 'failed', now - 3 * DAY);
    const store = fakeStore([newest.id, old.id]);
    const r = await runRetention({ entries: [newest, old], clock, store, dryRun: true });
    expect(r.ok && r.value).toMatchObject({ dryRun: true, expire: [old.id], removed: [], failed: [] });
    expect(store.onDisk.size).toBe(2);
  });

  it('IOX-3 a failed delete leaves the record unexpired and the next rotation retries; deleting an already missing artifact is fine', async () => {
    const newest = entry('full', 'verified', now - HOUR);
    const a = entry('full', 'failed', now - 3 * DAY);
    const b = entry('full', 'failed', now - 4 * DAY);
    const store = fakeStore([newest.id, a.id, b.id], new Set([a.id]));
    const first = await runRetention({ entries: [newest, a, b], clock, store });
    expect(first.ok && first.value).toMatchObject({ removed: [b.id], failed: [a.id] });
    expect(store.onDisk).toEqual(new Set([newest.id, a.id]));
    // retry with a healthy store: a is removed, b (already gone, still listed) is a harmless no-op
    const healthy = fakeStore([newest.id, a.id]);
    const second = await runRetention({ entries: [newest, a, b], clock, store: healthy });
    expect(second.ok && [...second.value.removed].sort()).toEqual([a.id, b.id].sort());
    expect(second.ok && second.value.failed).toEqual([]);
    expect(healthy.onDisk).toEqual(new Set([newest.id]));
  });

  it('IOX-3 refuses to delete anything when a plan would remove the newest verified snapshot', () => {
    const newest = entry('full', 'verified', now - HOUR);
    const older = entry('full', 'verified', now - 8 * HOUR);
    const bad: RetentionPlan = { keep: [{ id: older.id, reasons: ['six_hourly'], tier: 'six_hourly' }], expire: [{ id: newest.id, reason: 'outside_rotation' }], anomalies: [] };
    const r = assertRetentionSafe([newest, older], bad);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('INTERNAL');
    const good = planRetention([newest, older], now);
    expect(assertRetentionSafe([newest, older], good).ok).toBe(true);
  });

  it('IOX-3 tierExpiresAt derives expiresAt from the tier retention', () => {
    const t = Date.parse('2026-11-04T00:00:00.000Z');
    expect(tierExpiresAt(t, 'six_hourly')).toBe(iso(t + 48 * HOUR));
    expect(tierExpiresAt(t, 'daily')).toBe(iso(t + 30 * DAY));
    expect(tierExpiresAt(t, 'monthly')).toBe(iso(t + 366 * DAY));
    expect(tierExpiresAt(t, 'wal')).toBe(iso(t + 7 * DAY));
    expect(tierExpiresAt(t, 'ledger')).toBe(iso(t + 546 * DAY));
    expect(tierExpiresAt(t, 'archive')).toBeUndefined();
  });
});

describe('IOX-3 TEST-PS-120-09.T03 retention invariants (property; the state machine itself is not part of this module slice)', () => {
  const entryArb = fc.record({
    kind: fc.constantFrom('full', 'full', 'full', 'wal', 'tombstone_ledger', 'outbox_archive'),
    status: fc.constantFrom('running', 'completed', 'verified', 'verified', 'failed', 'expired'),
    ageHours: fc.integer({ min: 0, max: 24 * 800 }),
    tier: fc.constantFrom('six_hourly', 'daily', 'monthly'),
  });
  const now = Date.parse('2026-11-04T00:00:00.000Z');

  it('IOX-3 newest verified full never expires, plan is a partition of the live set, is order independent and idempotent', () => {
    fc.assert(
      fc.property(fc.array(entryArb, { maxLength: 120 }), fc.integer({ min: 0, max: 1_000_000 }), (rows, salt) => {
        const entries: CatalogEntry[] = rows.map((r, i) => ({
          id: `e-${String(i).padStart(4, '0')}`,
          kind: r.kind,
          status: r.status,
          tier: r.kind === 'full' ? r.tier : defaultTier[r.kind],
          startedAt: iso(now - r.ageHours * HOUR),
        }));
        const live = entries.filter((e) => e.status !== 'expired');
        const plan = planRetention(entries, now);
        const kept = keepIds(plan);
        const exp = expireIds(plan);
        // partition of the live set
        for (const e of live) if (kept.has(e.id) === exp.has(e.id)) return false;
        if (kept.size + exp.size !== live.length) return false;
        // newest verified full, newest wal, newest ledger, running records are never expired
        const newestOf = (kind: CatalogEntry['kind'], status?: CatalogEntry['status']) =>
          live.filter((e) => e.kind === kind && (status ? e.status === status : e.status === 'verified' || e.status === 'completed')).sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt) || (a.id < b.id ? 1 : -1))[0];
        const nv = newestOf('full', 'verified');
        if (nv && exp.has(nv.id)) return false;
        for (const k of ['wal', 'tombstone_ledger'] as const) { const n = newestOf(k); if (n && exp.has(n.id)) return false; }
        for (const e of live) if (e.status === 'running' && exp.has(e.id)) return false;
        // verified rotation never keeps more than 50 snapshots by its three rules
        if (plan.keep.filter((k) => k.reasons.some((r) => r === 'six_hourly' || r === 'daily' || r === 'monthly')).length > 50) return false;
        // order independent
        const k = entries.length === 0 ? 0 : salt % entries.length;
        const shuffled = [...entries.slice(k), ...entries.slice(0, k)].reverse();
        if (JSON.stringify(planRetention(shuffled, now)) !== JSON.stringify(plan)) return false;
        // idempotent: after applying the plan nothing else is expirable
        const after = live.filter((e) => !exp.has(e.id));
        return planRetention(after, now).expire.length === 0;
      }),
      { numRuns: 300 },
    );
  });

  it('IOX-3 expiry never targets a verified or completed artifact without a newer verified snapshot', () => {
    fc.assert(
      fc.property(fc.array(entryArb, { maxLength: 80 }), (rows) => {
        const entries: CatalogEntry[] = rows.map((r, i) => ({ id: `e-${i}`, kind: r.kind, status: r.status, tier: r.kind === 'full' ? r.tier : defaultTier[r.kind], startedAt: iso(now - r.ageHours * HOUR) }));
        const plan = planRetention(entries, now);
        const byId = new Map(entries.map((e) => [e.id, e]));
        for (const x of plan.expire) {
          const e = byId.get(x.id)!;
          if (e.status !== 'verified' && e.status !== 'completed') continue;
          const covering = e.kind === 'tombstone_ledger' ? 'tombstone_ledger' : 'full';
          const covered = entries.some((o) => o.kind === covering && o.status === 'verified' && Date.parse(o.startedAt) > Date.parse(e.startedAt));
          if (!covered) return false;
        }
        return true;
      }),
      { numRuns: 300 },
    );
  });
});
