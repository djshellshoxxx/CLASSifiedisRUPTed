// F15.S03.M02 schedule planner: 6 h cadence, WAL archive cadence and alerts (CTR-IOX-001 IOX-3). Pure model: injected time, no SQLite.
import { describe, expect, it } from 'vitest';
import {
  FULL_RETRY_DELAY_MS,
  FULL_SNAPSHOT_INTERVAL_MS,
  GAP_SNAPSHOT_MIN_INTERVAL_MS,
  MANUAL_RUN_MIN_INTERVAL_MS,
  VERIFIED_ALERT_AGE_MS,
  WAL_ARCHIVE_INTERVAL_MS,
  WAL_FORCE_BYTES,
  checkFreeSpace,
  checkManualRun,
  currentFullSlotStartMs,
  fullSnapshotOffsetMs,
  nextFullSlotStartMs,
  planBackupSchedule,
  planWalSegment,
  type ScheduleState,
} from './index.ts';

const MIN = 60_000;
const HOUR = 3_600_000;
const T0 = Date.parse('2026-11-04T00:00:00.000Z');
const RELAY = 'relay-alpha';

function state(over: Partial<ScheduleState> = {}): ScheduleState {
  return { relayId: RELAY, runInFlight: false, startedAtMs: T0, ...over };
}
const kinds = (s: ScheduleState, nowMs: number) => planBackupSchedule(s, nowMs).actions.map((a) => `${a.kind}:${a.reason}`);

describe('IOX-3 full snapshot cadence (every 6 h, offset derived from relayId)', () => {
  it('IOX-3 slots are exactly 6 h (21 600 000 ms) apart and the offset is deterministic per relay inside one interval', () => {
    expect(FULL_SNAPSHOT_INTERVAL_MS).toBe(21_600_000);
    const off = fullSnapshotOffsetMs(RELAY);
    expect(off).toBe(fullSnapshotOffsetMs(RELAY));
    expect(off).toBeGreaterThanOrEqual(0);
    expect(off).toBeLessThan(FULL_SNAPSHOT_INTERVAL_MS);
    const slot = currentFullSlotStartMs(T0 + 10 * HOUR, RELAY);
    expect(slot % FULL_SNAPSHOT_INTERVAL_MS).toBe(off);
    expect(nextFullSlotStartMs(T0 + 10 * HOUR, RELAY) - slot).toBe(FULL_SNAPSHOT_INTERVAL_MS);
    // next slot is strictly after now, even exactly on a slot boundary
    expect(nextFullSlotStartMs(slot, RELAY)).toBe(slot + FULL_SNAPSHOT_INTERVAL_MS);
    expect(currentFullSlotStartMs(slot, RELAY)).toBe(slot);
  });

  it('IOX-3 relays do not all snapshot in the same minute (offsets spread over many distinct values)', () => {
    const offsets = new Set(Array.from({ length: 64 }, (_, i) => fullSnapshotOffsetMs(`relay-${i}`)));
    expect(offsets.size).toBeGreaterThan(48);
    for (const o of offsets) expect(o % 1000).toBe(0);
  });

  it('IOX-3 a relay that never ran plans an initial full snapshot', () => {
    expect(kinds(state(), T0 + HOUR)).toContain('full:initial');
  });

  it('IOX-3 a snapshot is due once per slot: not again inside the slot, due again at the next slot', () => {
    const slot = currentFullSlotStartMs(T0 + 12 * HOUR, RELAY);
    const ran = state({ lastFull: { startedAtMs: slot + 20 * MIN, outcome: 'verified' }, lastVerifiedAtMs: slot + 21 * MIN, lastWalArchiveAtMs: slot + 100 * MIN });
    expect(kinds(ran, slot + 2 * HOUR)).not.toContain('full:scheduled');
    expect(kinds(ran, slot + FULL_SNAPSHOT_INTERVAL_MS - 1)).not.toContain('full:scheduled');
    expect(kinds(ran, slot + FULL_SNAPSHOT_INTERVAL_MS)).toContain('full:scheduled');
  });

  it('IOX-3 missed slots collapse into one catch-up snapshot (no thundering repeat after downtime)', () => {
    const slot = currentFullSlotStartMs(T0 + 12 * HOUR, RELAY);
    const old = state({ lastFull: { startedAtMs: slot - 5 * FULL_SNAPSHOT_INTERVAL_MS, outcome: 'verified' } });
    const plan = planBackupSchedule(old, slot + 3 * HOUR);
    expect(plan.actions.filter((a) => a.kind === 'full')).toEqual([{ kind: 'full', reason: 'scheduled' }]);
  });

  it('IOX-3 a failed snapshot is retried once after 5 minutes, then waits for the next 6 h slot', () => {
    const slot = currentFullSlotStartMs(T0 + 12 * HOUR, RELAY);
    const failed = state({ lastFull: { startedAtMs: slot + MIN, finishedAtMs: slot + 2 * MIN, outcome: 'failed' } });
    expect(kinds(failed, slot + 2 * MIN + FULL_RETRY_DELAY_MS - 1)).not.toContain('full:retry');
    expect(kinds(failed, slot + 2 * MIN + FULL_RETRY_DELAY_MS)).toContain('full:retry');
    const retried = state({ lastFull: { startedAtMs: slot + 8 * MIN, finishedAtMs: slot + 9 * MIN, outcome: 'failed' }, retryUsed: true });
    expect(kinds(retried, slot + 2 * HOUR)).not.toContain('full:retry');
    expect(kinds(retried, slot + 2 * HOUR)).not.toContain('full:scheduled');
    expect(kinds(retried, slot + FULL_SNAPSHOT_INTERVAL_MS)).toContain('full:scheduled');
  });

  it('IOX-3 a clock that jumped backwards fails toward making a backup, once, and does not loop', () => {
    const future = state({ lastFull: { startedAtMs: T0 + 400 * 86_400_000, outcome: 'verified' } });
    expect(kinds(future, T0 + HOUR)).toContain('full:clock_regressed');
    // after that run the anchor is the regressed time, so the next plan is quiet again within the slot
    const slot = currentFullSlotStartMs(T0 + HOUR, RELAY);
    const after = state({ lastFull: { startedAtMs: Math.max(slot, T0 + HOUR), outcome: 'verified' }, lastVerifiedAtMs: T0 + HOUR, lastWalArchiveAtMs: T0 + HOUR });
    expect(planBackupSchedule(after, Math.max(slot, T0 + HOUR) + MIN).actions).toEqual([]);
  });

  it('IOX-3 TEST-PS-120-09.T06 no second full snapshot is planned while a run is in flight (single flight, CONFLICT_STATE on manual)', () => {
    const running = state({ runInFlight: true, runningBackupId: '0192f500-0000-7000-8000-000000000001' });
    expect(kinds(running, T0 + HOUR).some((k) => k.startsWith('full:'))).toBe(false);
    const manual = checkManualRun(running, T0 + HOUR);
    expect(manual.ok).toBe(false);
    if (!manual.ok) {
      expect(manual.error.code).toBe('CONFLICT_STATE');
      expect(manual.error.params).toMatchObject({ backupId: '0192f500-0000-7000-8000-000000000001' });
    }
  });

  it('IOX-3 TEST-PS-120-09.T02 V08 manual runs are limited to 1 per 10 minutes with a retry hint', () => {
    const recent = state({ lastManualRunAtMs: T0 });
    const early = checkManualRun(recent, T0 + MANUAL_RUN_MIN_INTERVAL_MS - 1);
    expect(early.ok).toBe(false);
    if (!early.ok) {
      expect(early.error.code).toBe('RATE_LIMITED');
      expect(early.error.retryAfterMs).toBe(1);
    }
    expect(checkManualRun(recent, T0 + MANUAL_RUN_MIN_INTERVAL_MS).ok).toBe(true);
    expect(checkManualRun(state(), T0).ok).toBe(true);
    // a regressed clock cannot be used to dodge the limit: treated as limited, fail closed
    const odd = checkManualRun(state({ lastManualRunAtMs: T0 + HOUR }), T0);
    expect(odd.ok).toBe(false);
  });

  it('IOX-3 TEST-PS-120-09.T02 V02 refuses to start with less than 2 x the database size free, leaving earlier backups untouched', () => {
    expect(checkFreeSpace(2_000, 1_000).ok).toBe(true);
    const low = checkFreeSpace(1_999, 1_000);
    expect(low.ok).toBe(false);
    if (!low.ok) {
      expect(low.error.code).toBe('PLATFORM_BACKUP_NO_SPACE');
      expect(low.error.status).toBe(507);
      expect(low.error.messageKey).toBe('error.platform_backup_no_space');
    }
    for (const bad of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      expect(checkFreeSpace(bad, 1).ok).toBe(false);
      expect(checkFreeSpace(10, bad).ok).toBe(false);
    }
  });
});

describe('IOX-3 WAL archive cadence and alerts', () => {
  it('IOX-3 WAL archive runs every 5 minutes and at once at 64 MiB', () => {
    expect(WAL_ARCHIVE_INTERVAL_MS).toBe(300_000);
    expect(WAL_FORCE_BYTES).toBe(67_108_864);
    const slot = currentFullSlotStartMs(T0 + 12 * HOUR, RELAY);
    const t = slot + HOUR;
    const slotRan = { lastFull: { startedAtMs: slot + MIN, outcome: 'verified' as const } };
    const base = state({ ...slotRan, lastWalArchiveAtMs: t, lastVerifiedAtMs: t });
    expect(kinds(base, t + WAL_ARCHIVE_INTERVAL_MS - 1)).toEqual([]);
    expect(kinds(base, t + WAL_ARCHIVE_INTERVAL_MS)).toEqual(['wal_archive:interval']);
    expect(kinds({ ...base, walBytes: WAL_FORCE_BYTES }, t + 10_000)).toEqual(['wal_archive:size_forced']);
    expect(kinds({ ...base, walBytes: WAL_FORCE_BYTES - 1 }, t + 10_000)).toEqual([]);
    expect(kinds(state(slotRan), t)).toContain('wal_archive:first');
    // a last archive time in the future (clock moved back) archives rather than waits
    expect(kinds({ ...base, lastWalArchiveAtMs: t + 3 * HOUR }, t)).toEqual(['wal_archive:interval']);
  });

  it('IOX-3 TEST-PS-120-09.T13 alerts after 7 h without a verified snapshot (fires at a simulated 8 h, not at 6 h 59 min)', () => {
    expect(VERIFIED_ALERT_AGE_MS).toBe(25_200_000);
    const s = state({ lastVerifiedAtMs: T0 });
    expect(planBackupSchedule(s, T0 + 7 * HOUR).alerts).not.toContain('no_verified_snapshot_7h');
    expect(planBackupSchedule(s, T0 + 8 * HOUR).alerts).toContain('no_verified_snapshot_7h');
    // fail closed: nothing known at all is an alert, not silence
    expect(planBackupSchedule({ relayId: RELAY, runInFlight: false }, T0).alerts).toContain('no_verified_snapshot_7h');
    // a fresh service start counts as the baseline so that the first 7 h are quiet
    expect(planBackupSchedule(state(), T0 + 2 * HOUR).alerts).not.toContain('no_verified_snapshot_7h');
    // the alert clears as soon as a verified snapshot lands
    expect(planBackupSchedule(state({ lastVerifiedAtMs: T0 + 8 * HOUR - MIN }), T0 + 8 * HOUR).alerts).not.toContain('no_verified_snapshot_7h');
  });

  it('IOX-3 TEST-PS-120-09.T13 raises a WAL lag alert beyond 900 000 ms without an archive run', () => {
    const base = state({ lastWalArchiveAtMs: T0, lastVerifiedAtMs: T0 });
    expect(planBackupSchedule(base, T0 + 900_000).alerts).not.toContain('wal_lag');
    expect(planBackupSchedule(base, T0 + 900_001).alerts).toContain('wal_lag');
  });
});

describe('IOX-3 gap-triggered snapshots (V11) and integrity recovery', () => {
  it('IOX-3 TEST-PS-120-09.T25 an external checkpoint marks a gap and requests one full snapshot; a second gap within 30 min requests none', () => {
    const slot = currentFullSlotStartMs(T0 + 12 * HOUR, RELAY);
    const now1 = slot + HOUR;
    const quiet = { lastFull: { startedAtMs: slot + MIN, outcome: 'verified' as const }, lastVerifiedAtMs: slot + 2 * MIN, lastWalArchiveAtMs: now1 };
    // first external checkpoint: new salts without a recorded checkpoint
    const first = planWalSegment({ salt1: 7, salt2: 9, fromFrame: 1, toFrame: 900, checkpointedAfter: false }, { salt1: 8, salt2: 10, mxFrame: 3 });
    expect(first.ok && first.value.gap).toBe(true);
    const p1 = planBackupSchedule(state({ ...quiet, gapPending: true }), now1);
    expect(p1.actions).toContainEqual({ kind: 'full', reason: 'gap_recovery' });
    expect(p1.alerts).toContain('wal_gap');
    // that snapshot started; a second gap 10 minutes later is deferred until 30 min after the first gap snapshot
    const second = planBackupSchedule(state({ ...quiet, gapPending: true, lastGapSnapshotStartedAtMs: now1 }), now1 + 10 * MIN);
    expect(second.actions.some((a) => a.kind === 'full')).toBe(false);
    expect(second.gapSnapshotDeferredUntilMs).toBe(now1 + GAP_SNAPSHOT_MIN_INTERVAL_MS);
    const third = planBackupSchedule(state({ ...quiet, gapPending: true, lastGapSnapshotStartedAtMs: now1 }), now1 + GAP_SNAPSHOT_MIN_INTERVAL_MS);
    expect(third.actions).toContainEqual({ kind: 'full', reason: 'gap_recovery' });
  });

  it('IOX-3 an integrity failure schedules an extra snapshot at once (extra snapshot after any integrity failure)', () => {
    const slot = currentFullSlotStartMs(T0 + 12 * HOUR, RELAY);
    const s = state({ lastFull: { startedAtMs: slot + MIN, outcome: 'failed', finishedAtMs: slot + 2 * MIN }, retryUsed: true, integrityFailurePending: true, lastWalArchiveAtMs: slot + 3 * MIN });
    expect(planBackupSchedule(s, slot + 3 * MIN).actions).toContainEqual({ kind: 'full', reason: 'integrity_recovery' });
  });
});
