// F15.S03.M02 schedule planner (CTR-IOX-001 IOX-3 "every 6 h + WAL archiving"). Pure: the caller injects the time and the
// observed state, the planner answers which runs are due and which alerts are active. It starts nothing and reads no clock.
// Time is one epoch-millisecond timeline supplied by the caller; the spec asks for a monotonic timer for intervals and wall
// time only for labels, so a state that lies in the future (a clock that jumped backwards) fails toward making a backup.
import { appError, err, ok, type AppError, type Result } from '@classrup/kernel';
import {
  FREE_SPACE_FACTOR,
  FULL_RETRY_DELAY_MS,
  FULL_SNAPSHOT_INTERVAL_MS,
  GAP_SNAPSHOT_MIN_INTERVAL_MS,
  MANUAL_RUN_MIN_INTERVAL_MS,
  VERIFIED_ALERT_AGE_MS,
  WAL_ARCHIVE_INTERVAL_MS,
  WAL_FORCE_BYTES,
  WAL_LAG_ALERT_MS,
  backupErrors,
} from './schema.ts';

export type FullReason = 'initial' | 'scheduled' | 'retry' | 'gap_recovery' | 'integrity_recovery' | 'clock_regressed';
export type WalReason = 'first' | 'interval' | 'size_forced';
export type PlannedAction = { readonly kind: 'full'; readonly reason: FullReason } | { readonly kind: 'wal_archive'; readonly reason: WalReason };
export type BackupAlert = 'no_verified_snapshot_7h' | 'wal_lag' | 'wal_gap';

export interface LastFullRun {
  readonly startedAtMs: number;
  readonly finishedAtMs?: number | undefined;
  readonly outcome: 'running' | 'completed' | 'verified' | 'failed';
}
export interface ScheduleState {
  readonly relayId: string;
  /** A backup run is in status running (single-flight lock, V03). */
  readonly runInFlight: boolean;
  readonly runningBackupId?: string | undefined;
  /** The newest full snapshot run of any outcome. */
  readonly lastFull?: LastFullRun | undefined;
  /** The one 5-minute retry of the latest failed run was already made. */
  readonly retryUsed?: boolean | undefined;
  readonly lastManualRunAtMs?: number | undefined;
  readonly lastWalArchiveAtMs?: number | undefined;
  readonly walBytes?: number | undefined;
  /** The archiver saw new salts without a checkpoint it recorded (see planWalSegment). */
  readonly gapPending?: boolean | undefined;
  /** A verification with the correct key failed: an extra snapshot is due. */
  readonly integrityFailurePending?: boolean | undefined;
  readonly lastGapSnapshotStartedAtMs?: number | undefined;
  readonly lastVerifiedAtMs?: number | undefined;
  /** Service start, the alert baseline until the first verified snapshot exists. */
  readonly startedAtMs?: number | undefined;
}
export interface SchedulePlan {
  readonly actions: readonly PlannedAction[];
  /** When the next full snapshot is due (now when one is planned). */
  readonly nextFullAtMs: number;
  /** When the next WAL archive run is due (now when one is planned). */
  readonly nextWalAtMs: number;
  readonly alerts: readonly BackupAlert[];
  /** A gap snapshot was requested but V11 (one per 30 min) holds it back until this time. */
  readonly gapSnapshotDeferredUntilMs?: number;
}

function fnv1a32(text: string): number {
  let h = 0x811c9dc5;
  for (const b of new TextEncoder().encode(text)) {
    h ^= b;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** Offset of this relay's slots inside the 6 h interval, in whole seconds, so relays do not all snapshot in the same minute. */
export function fullSnapshotOffsetMs(relayId: string): number {
  return (fnv1a32(relayId) % (FULL_SNAPSHOT_INTERVAL_MS / 1000)) * 1000;
}
/** Start of the slot that contains nowMs. */
export function currentFullSlotStartMs(nowMs: number, relayId: string): number {
  const off = fullSnapshotOffsetMs(relayId);
  return off + Math.floor((nowMs - off) / FULL_SNAPSHOT_INTERVAL_MS) * FULL_SNAPSHOT_INTERVAL_MS;
}
/** Start of the first slot strictly after nowMs. */
export function nextFullSlotStartMs(nowMs: number, relayId: string): number {
  return currentFullSlotStartMs(nowMs, relayId) + FULL_SNAPSHOT_INTERVAL_MS;
}

function planFull(s: ScheduleState, nowMs: number): { action?: FullReason; deferredUntilMs?: number; nextAtMs: number } {
  const slotNext = nextFullSlotStartMs(nowMs, s.relayId);
  if (s.runInFlight || s.lastFull?.outcome === 'running') return { nextAtMs: slotNext };
  if (s.integrityFailurePending) return { action: 'integrity_recovery', nextAtMs: nowMs };
  let deferredUntilMs: number | undefined;
  if (s.gapPending) {
    const last = s.lastGapSnapshotStartedAtMs;
    const earliest = last === undefined || last > nowMs ? undefined : last + GAP_SNAPSHOT_MIN_INTERVAL_MS;
    if (earliest === undefined || nowMs >= earliest) return { action: 'gap_recovery', nextAtMs: nowMs };
    deferredUntilMs = earliest;
  }
  const last = s.lastFull;
  const hold = deferredUntilMs === undefined ? {} : { deferredUntilMs };
  if (last === undefined) return { action: 'initial', nextAtMs: nowMs, ...hold };
  if (last.startedAtMs > nowMs) return { action: 'clock_regressed', nextAtMs: nowMs, ...hold };
  if (last.outcome === 'failed' && !s.retryUsed) {
    const retryAt = (last.finishedAtMs ?? last.startedAtMs) + FULL_RETRY_DELAY_MS;
    if (nowMs >= retryAt) return { action: 'retry', nextAtMs: nowMs, ...hold };
    return { nextAtMs: Math.min(retryAt, slotNext), ...hold };
  }
  if (last.startedAtMs < currentFullSlotStartMs(nowMs, s.relayId)) return { action: 'scheduled', nextAtMs: nowMs, ...hold };
  return { nextAtMs: slotNext, ...hold };
}

function planWal(s: ScheduleState, nowMs: number): { action?: WalReason; nextAtMs: number } {
  if (s.lastWalArchiveAtMs === undefined) return { action: 'first', nextAtMs: nowMs };
  if ((s.walBytes ?? 0) >= WAL_FORCE_BYTES) return { action: 'size_forced', nextAtMs: nowMs };
  // a last-archive time in the future means the clock went backwards: archive rather than wait
  if (s.lastWalArchiveAtMs > nowMs || nowMs - s.lastWalArchiveAtMs >= WAL_ARCHIVE_INTERVAL_MS) return { action: 'interval', nextAtMs: nowMs };
  return { nextAtMs: s.lastWalArchiveAtMs + WAL_ARCHIVE_INTERVAL_MS };
}

function ageExceeds(nowMs: number, sinceMs: number | undefined, limitMs: number): boolean {
  // fail closed: nothing known counts as too old
  return sinceMs === undefined || !Number.isFinite(nowMs) || !Number.isFinite(sinceMs) || nowMs - sinceMs > limitMs;
}

/** Decides which runs are due at nowMs and which alerts are active. Deterministic and side-effect free. */
export function planBackupSchedule(state: ScheduleState, nowMs: number): SchedulePlan {
  const full = planFull(state, nowMs);
  const wal = planWal(state, nowMs);
  const actions: PlannedAction[] = [];
  if (full.action) actions.push({ kind: 'full', reason: full.action });
  if (wal.action) actions.push({ kind: 'wal_archive', reason: wal.action });
  const alerts: BackupAlert[] = [];
  if (ageExceeds(nowMs, state.lastVerifiedAtMs ?? state.startedAtMs, VERIFIED_ALERT_AGE_MS)) alerts.push('no_verified_snapshot_7h');
  if (ageExceeds(nowMs, state.lastWalArchiveAtMs ?? state.startedAtMs, WAL_LAG_ALERT_MS)) alerts.push('wal_lag');
  if (state.gapPending) alerts.push('wal_gap');
  return {
    actions,
    nextFullAtMs: full.nextAtMs,
    nextWalAtMs: wal.nextAtMs,
    alerts,
    ...(full.deferredUntilMs === undefined ? {} : { gapSnapshotDeferredUntilMs: full.deferredUntilMs }),
  };
}

/** V03 (one run at a time, CONFLICT_STATE) and V08 (manual run at most once per 10 minutes, RATE_LIMITED). */
export function checkManualRun(
  state: Pick<ScheduleState, 'runInFlight' | 'runningBackupId' | 'lastManualRunAtMs'>,
  nowMs: number,
): Result<void, AppError> {
  if (state.runInFlight) {
    return err(appError('CONFLICT_STATE', { params: state.runningBackupId === undefined ? {} : { backupId: state.runningBackupId } }));
  }
  const last = state.lastManualRunAtMs;
  if (last === undefined) return ok();
  // a last run in the future (clock moved back) cannot be used to dodge the limit
  const waitMs = last > nowMs ? MANUAL_RUN_MIN_INTERVAL_MS : last + MANUAL_RUN_MIN_INTERVAL_MS - nowMs;
  if (waitMs > 0) return err(appError('RATE_LIMITED', { retryAfterMs: waitMs, params: { limit: '1 per 10 minutes' } }));
  return ok();
}

/** V02: free space in the backup directory must be at least 2 x the current database size. Fails closed on non-numeric input. */
export function checkFreeSpace(freeBytes: number, databaseBytes: number): Result<void, AppError> {
  const good = Number.isFinite(freeBytes) && Number.isFinite(databaseBytes) && freeBytes >= 0 && databaseBytes >= 0;
  if (good && freeBytes >= FREE_SPACE_FACTOR * databaseBytes) return ok();
  return err(backupErrors.make('PLATFORM_BACKUP_NO_SPACE', { params: { requiredBytes: good ? FREE_SPACE_FACTOR * databaseBytes : null, freeBytes: good ? freeBytes : null } }));
}
