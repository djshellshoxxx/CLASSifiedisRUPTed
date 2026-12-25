// F12.S03.M02 relay-wide RET-SIGNAL sweeper (CTR-PRV-001 PRV-8): "kept until the record's expiresAt (at most 365 days), then
// reduced to a counts-only rollup kept 365 days". purgeExpiredSignals (index.ts) holds that rule inside one command transaction
// and runs unbounded; this file adds what a relay needs to apply it across all subjects: a bounded batch over an injected clock
// and a store port, an idempotent result, a daily 04:00 UTC schedule with backlog carry-over, and an adapter for the kernel repos.
// The rollup arithmetic mirrors purgeExpiredSignals exactly (same bucket ids, same expiry) and the differential tests keep the
// two in step. A rollup is never extended and an expired one is never resurrected.
import { appError, err, ok, type AppError, type Clock, type Result, type WriteScope } from '@classrup/kernel';
import { signalRepo, signalRollupRepo, type SignalKind } from './index.ts';

const DAY_MS = 86_400_000;
/** RET-SIGNAL: signals live at most 365 days and the rollup of an expired signal 365 days after its expiry. */
const RETENTION_DAYS = 365;
const SEP = '\u0001';

export const SIGNAL_SWEEP_DEFAULT_BATCH = 500;
export const SIGNAL_SWEEP_MAX_BATCH = 5000;
/** The relay sweeps daily at 04:00 UTC (F12.S03.M02). */
export const SIGNAL_SWEEP_HOUR_UTC = 4;

/** What the sweeper needs to know about a signal: no weights, sources or evidence. */
export interface SweepSignalRow {
  readonly id: string;
  readonly revision: number;
  readonly subjectKey: string;
  readonly kind: string;
  readonly expiresAt: string;
}
export interface SweepRollupRow {
  readonly id: string;
  readonly revision: number;
  readonly subjectKey: string;
  readonly kind: string;
  readonly count: number;
  readonly updatedAt: string;
  readonly expiresAt: string;
}
export type SweepRollupData = Omit<SweepRollupRow, 'id' | 'revision'>;

/** Operations inside one atomic transaction. Lists are ordered by expiresAt ascending, then id. */
export interface SignalSweepTx {
  expiredRollups(nowIso: string, limit: number): readonly SweepRollupRow[];
  expiredSignals(nowIso: string, limit: number): readonly SweepSignalRow[];
  getRollup(id: string): SweepRollupRow | undefined;
  /** expectedRevision 0 creates; otherwise it must equal the stored revision. */
  putRollup(id: string, row: SweepRollupData, expectedRevision: number): Result<void, AppError>;
  removeRollup(id: string, expectedRevision: number): Result<void, AppError>;
  removeSignal(id: string, expectedRevision: number): Result<void, AppError>;
}
export interface SignalSweepStore {
  /** All-or-nothing: when fn returns an error nothing it did may remain. */
  transaction<T>(fn: (tx: SignalSweepTx) => Result<T, AppError>): Result<T, AppError>;
}

/** Same bucket id as purgeExpiredSignals: subject, kind and the UTC day of the signal's expiry. */
export function rollupIdOf(subjectKey: string, kind: string, expiresAt: string): string {
  return `${subjectKey}${SEP}${kind}${SEP}${expiresAt.slice(0, 10)}`;
}

export type RollupWritePlan =
  | { readonly skip: true }
  | { readonly skip: false; readonly id: string; readonly expectedRevision: number; readonly row: SweepRollupData };

/**
 * Pure rollup arithmetic for one expired signal. The rollup ends 365 days after the signal's expiry, and never later than 365 days
 * from now. Nothing is written when that moment has passed (no resurrection). An existing live rollup of the bucket only grows
 * its count: its expiry can shrink to the new bound but never grows. An existing expired rollup counts as absent.
 */
export function planRollupWrite(signal: Pick<SweepSignalRow, 'subjectKey' | 'kind' | 'expiresAt'>, prior: SweepRollupRow | undefined, nowMs: number): RollupWritePlan {
  const expiresMs = Date.parse(signal.expiresAt);
  if (!Number.isFinite(nowMs) || Number.isNaN(expiresMs)) return { skip: true };
  const rollupEndMs = expiresMs + RETENTION_DAYS * DAY_MS;
  if (nowMs >= rollupEndMs) return { skip: true };
  const boundMs = Math.min(rollupEndMs, nowMs + RETENTION_DAYS * DAY_MS);
  const priorEndMs = prior === undefined ? Number.NaN : Date.parse(prior.expiresAt);
  const priorLive = prior !== undefined && priorEndMs > nowMs;
  const endMs = priorLive ? Math.min(priorEndMs, boundMs) : boundMs;
  return {
    skip: false,
    id: rollupIdOf(signal.subjectKey, signal.kind, signal.expiresAt),
    expectedRevision: prior?.revision ?? 0,
    row: {
      subjectKey: signal.subjectKey,
      kind: signal.kind,
      count: (priorLive ? prior.count : 0) + 1,
      updatedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(endMs).toISOString(),
    },
  };
}

export interface SweepReport {
  /** Expired signals removed. */
  readonly signalsPurged: number;
  /** Rollup rows written or incremented. */
  readonly rollupsWritten: number;
  /** Rollups whose 365 days had passed and that were removed. */
  readonly rollupsDropped: number;
  /** Signals removed without a rollup because the rollup window had already passed. */
  readonly rollupsSkippedExpired: number;
  /** More expired rows remain: sweep again. */
  readonly hasMore: boolean;
  readonly asOf: string;
}
export interface SweepOptions {
  /** Maximum rows removed in one call: default 500, at most 5 000, at least 1. */
  readonly batchSize?: number;
}

function clampBatch(n: number | undefined): number {
  if (n === undefined || !Number.isFinite(n)) return SIGNAL_SWEEP_DEFAULT_BATCH;
  return Math.min(SIGNAL_SWEEP_MAX_BATCH, Math.max(1, Math.floor(n)));
}

/**
 * One bounded, atomic sweep batch as of the injected clock: first drops rollups that ended, then removes expired signals into
 * their rollups, removing at most batchSize rows in total. Re-running with the same clock after a complete sweep changes nothing.
 */
export function sweepSignalRetention(store: SignalSweepStore, clock: Clock, options: SweepOptions = {}): Result<SweepReport, AppError> {
  const nowMs = clock.now();
  const nowIso = clock.iso();
  if (!Number.isFinite(nowMs)) return err(appError('INTERNAL', { params: { reason: 'invalid_clock' } }));
  let budget = clampBatch(options.batchSize);
  return store.transaction((tx) => {
    let signalsPurged = 0;
    let rollupsWritten = 0;
    let rollupsDropped = 0;
    let rollupsSkippedExpired = 0;

    for (const r of tx.expiredRollups(nowIso, budget)) {
      const removed = tx.removeRollup(r.id, r.revision);
      if (!removed.ok) return removed;
      rollupsDropped += 1;
      budget -= 1;
    }
    if (budget > 0) {
      for (const s of tx.expiredSignals(nowIso, budget)) {
        const plan = planRollupWrite(s, tx.getRollup(rollupIdOf(s.subjectKey, s.kind, s.expiresAt)), nowMs);
        if (plan.skip) {
          rollupsSkippedExpired += 1;
        } else {
          const put = tx.putRollup(plan.id, plan.row, plan.expectedRevision);
          if (!put.ok) return put;
          rollupsWritten += 1;
        }
        const removed = tx.removeSignal(s.id, s.revision);
        if (!removed.ok) return removed;
        signalsPurged += 1;
        budget -= 1;
      }
    }
    const hasMore = tx.expiredRollups(nowIso, 1).length > 0 || tx.expiredSignals(nowIso, 1).length > 0;
    return ok({ signalsPurged, rollupsWritten, rollupsDropped, rollupsSkippedExpired, hasMore, asOf: nowIso });
  });
}

// ---------------------------------------------------------------------------------------------- schedule

/** The next 04:00:00.000 UTC strictly after nowMs. */
export function nextSignalSweepAtMs(nowMs: number): number {
  const d = new Date(nowMs);
  const today = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), SIGNAL_SWEEP_HOUR_UTC);
  return today > nowMs ? today : today + DAY_MS;
}

export interface SweepScheduleState {
  /** When the last sweep that drained the store finished. */
  readonly lastCompletedAtMs?: number | undefined;
  /** The last tick stopped before the store was drained. */
  readonly backlog?: boolean | undefined;
}

/** Due when never completed, a backlog is open, the clock moved back, the time is unusable or the latest 04:00 UTC slot has not been served. */
export function signalSweepDue(input: SweepScheduleState & { readonly nowMs: number }): boolean {
  const { nowMs, lastCompletedAtMs } = input;
  if (input.backlog === true || !Number.isFinite(nowMs) || lastCompletedAtMs === undefined || !Number.isFinite(lastCompletedAtMs)) return true;
  if (lastCompletedAtMs > nowMs) return true;
  return lastCompletedAtMs < nextSignalSweepAtMs(nowMs) - DAY_MS;
}

export interface SweepTickOptions extends SweepOptions {
  /** Batches per tick (default 1). A busy store is drained over several ticks instead of one long transaction chain. */
  readonly maxBatches?: number;
}
export interface SweepTickResult {
  readonly ran: boolean;
  readonly batches: number;
  readonly signalsPurged: number;
  readonly rollupsWritten: number;
  readonly rollupsDropped: number;
  readonly rollupsSkippedExpired: number;
  /** The state to persist for the next tick. */
  readonly state: SweepScheduleState;
}

/**
 * One scheduler tick: does nothing unless a sweep is due, otherwise runs up to maxBatches bounded batches. The slot is marked
 * completed only when the store is drained; otherwise the backlog flag makes the next tick continue. A failed batch returns its
 * error and the caller keeps the previous state, so the next tick retries.
 */
export function runSignalSweepTick(store: SignalSweepStore, clock: Clock, state: SweepScheduleState, options: SweepTickOptions = {}): Result<SweepTickResult, AppError> {
  const empty = { batches: 0, signalsPurged: 0, rollupsWritten: 0, rollupsDropped: 0, rollupsSkippedExpired: 0 };
  if (!signalSweepDue({ ...state, nowMs: clock.now() })) return ok({ ran: false, ...empty, state });
  const maxBatches = Number.isFinite(options.maxBatches) ? Math.max(1, Math.floor(options.maxBatches as number)) : 1;
  const total = { ...empty };
  let hasMore = true;
  while (hasMore && total.batches < maxBatches) {
    const r = sweepSignalRetention(store, clock, options);
    if (!r.ok) return r;
    total.batches += 1;
    total.signalsPurged += r.value.signalsPurged;
    total.rollupsWritten += r.value.rollupsWritten;
    total.rollupsDropped += r.value.rollupsDropped;
    total.rollupsSkippedExpired += r.value.rollupsSkippedExpired;
    hasMore = r.value.hasMore;
  }
  return ok({ ran: true, ...total, state: hasMore ? { lastCompletedAtMs: state.lastCompletedAtMs, backlog: true } : { lastCompletedAtMs: clock.now(), backlog: false } });
}

// ---------------------------------------------------------------------------------------------- kernel adapter

/**
 * Adapter over the kernel repos moderation.signal and moderation.signal_rollup. The caller runs inside one command transaction
 * (the relay's maintenance command), so the transaction here is that command's: an error result aborts it as a whole.
 */
export function kernelSignalSweepStore(tx: WriteScope): SignalSweepStore {
  const signals = tx.repo(signalRepo);
  const rollups = tx.repo(signalRollupRepo);
  const page = <T>(r: Result<{ readonly items: readonly T[] }, AppError>): readonly T[] => {
    if (!r.ok) throw new Error(`signal sweep query failed: ${r.error.code}`);
    return r.value.items;
  };
  const view: SignalSweepTx = {
    expiredRollups: (nowIso, limit) => page(rollups.query({ where: { expiry: { lte: nowIso } }, orderBy: 'expiry', limit })).map((r) => ({ id: r.id, revision: r.revision, ...r.data })),
    expiredSignals: (nowIso, limit) =>
      page(signals.query({ where: { expiry: { lte: nowIso } }, orderBy: 'expiry', limit })).map((r) => ({ id: r.id, revision: r.revision, subjectKey: r.data.subjectKey, kind: r.data.kind, expiresAt: r.data.expiresAt })),
    getRollup: (id) => {
      const r = rollups.get(id);
      return r ? { id: r.id, revision: r.revision, ...r.data } : undefined;
    },
    putRollup: (id, row, expectedRevision) => {
      const saved = rollups.put(id, { ...row, kind: row.kind as SignalKind }, { expectedRevision });
      return saved.ok ? ok() : saved;
    },
    removeRollup: (id, expectedRevision) => {
      const removed = rollups.remove(id, { expectedRevision });
      return removed.ok ? ok() : removed;
    },
    removeSignal: (id, expectedRevision) => {
      const removed = signals.remove(id, { expectedRevision });
      return removed.ok ? ok() : removed;
    },
  };
  return { transaction: (fn) => fn(view) };
}
