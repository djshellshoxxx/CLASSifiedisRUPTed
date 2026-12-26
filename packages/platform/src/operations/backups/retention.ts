// F15.S03.M02 retention pruner (CTR-IOX-001 IOX-3 "30 daily, 12 monthly kept"; PS-120-07.R02, PS-120-03.R03).
// Pure and deterministic: the catalog of BackupRecords and the clock go in, a plan comes out. Rotation follows the usual
// keep-last / keep-daily / keep-monthly rule over verified full snapshots (newest first, UTC calendar buckets, the newest
// snapshot of a day or month represents it): the 8 newest, the newest of each of the 30 latest days that have a snapshot and the
// newest of each of the 12 latest months that have one. WAL segments live 7 days, ledger artifacts 546 days. Nothing is
// deleted unless a newer verified snapshot covers it, and the newest verified snapshot, the base of the oldest retained WAL
// segment and the newest WAL segment and ledger artifact are never deleted. Anything this module cannot judge is kept.
import { appError, err, ok, type AppError, type Clock, type Result } from '@classrup/kernel';
import { KEEP_DAILY, KEEP_MONTHLY, KEEP_SIX_HOURLY, TIER_RETENTION_MS, type BackupKind, type BackupStatus, type BackupTier } from './schema.ts';

/** The fields of a BackupRecord that retention needs. */
export interface CatalogEntry {
  readonly id: string;
  readonly kind: BackupKind;
  readonly tier: BackupTier;
  readonly status: BackupStatus;
  /** RFC 3339 UTC. */
  readonly startedAt: string;
}

export type KeepReason =
  | 'six_hourly'
  | 'daily'
  | 'monthly'
  | 'newest_verified'
  | 'wal_base'
  | 'newest_of_kind'
  | 'retention_window'
  | 'awaiting_verification'
  | 'in_flight'
  | 'no_newer_verified'
  | 'no_policy'
  | 'unparseable_time'
  | 'clock_invalid';
export type ExpireReason = 'outside_rotation' | 'unverified_elapsed' | 'failed_tier_elapsed' | 'wal_elapsed' | 'ledger_elapsed';

export interface KeepDecision {
  readonly id: string;
  readonly reasons: readonly KeepReason[];
  /** Highest rotation tier the record qualifies for (verified full snapshots kept by rotation only). */
  readonly tier?: BackupTier;
}
export interface ExpireDecision {
  readonly id: string;
  readonly reason: ExpireReason;
}
export interface RetentionPlan {
  readonly keep: readonly KeepDecision[];
  readonly expire: readonly ExpireDecision[];
  readonly anomalies: readonly string[];
}

const REASON_ORDER: readonly KeepReason[] = [
  'six_hourly', 'daily', 'monthly', 'newest_verified', 'wal_base', 'newest_of_kind', 'retention_window', 'awaiting_verification', 'in_flight',
  'no_newer_verified', 'no_policy', 'unparseable_time', 'clock_invalid',
];

interface Parsed {
  readonly e: CatalogEntry;
  /** NaN when startedAt is not a timestamp. */
  readonly t: number;
}
const newestFirst = (a: Parsed, b: Parsed): number => (Number.isNaN(a.t) ? -Infinity : a.t) === (Number.isNaN(b.t) ? -Infinity : b.t)
  ? (a.e.id < b.e.id ? 1 : a.e.id > b.e.id ? -1 : 0)
  : (Number.isNaN(b.t) ? -Infinity : b.t) < (Number.isNaN(a.t) ? -Infinity : a.t) ? -1 : 1;
const dayOf = (t: number): string => new Date(t).toISOString().slice(0, 10);
const monthOf = (t: number): string => new Date(t).toISOString().slice(0, 7);
const usable = (s: BackupStatus): boolean => s === 'completed' || s === 'verified';

/** expiresAt for a record: start plus the retention of its tier; undefined for tiers without a retention rule (archive). */
export function tierExpiresAt(startedMs: number, tier: BackupTier): string | undefined {
  const window = (TIER_RETENTION_MS as Readonly<Record<string, number>>)[tier];
  return window === undefined ? undefined : new Date(startedMs + window).toISOString();
}

export function planRetention(entries: readonly CatalogEntry[], nowMs: number): RetentionPlan {
  const anomalies = new Set<string>();
  const keeps = new Map<string, Set<KeepReason>>();
  const tiers = new Map<string, BackupTier>();
  const expires = new Map<string, ExpireReason>();
  const keep = (p: Parsed, reason: KeepReason) => { (keeps.get(p.e.id) ?? keeps.set(p.e.id, new Set()).get(p.e.id)!).add(reason); };

  const live: Parsed[] = [];
  for (const e of entries) {
    if (e.status === 'expired') continue;
    const t = Date.parse(e.startedAt);
    const p: Parsed = { e, t };
    live.push(p);
    if (Number.isNaN(t)) { anomalies.add('unparseable_time'); keep(p, 'unparseable_time'); }
  }
  const judged = live.filter((p) => !Number.isNaN(p.t)).sort(newestFirst);

  if (!Number.isFinite(nowMs)) {
    anomalies.add('clock_invalid');
    for (const p of judged) keep(p, 'clock_invalid');
  } else {
    const of = (kind: BackupKind) => judged.filter((p) => p.e.kind === kind);
    const fulls = of('full');
    const verified = fulls.filter((p) => p.e.status === 'verified');
    const verifiedLedgerNewerThan = (t: number) => of('tombstone_ledger').some((p) => p.e.status === 'verified' && p.t > t);
    const verifiedFullNewerThan = (t: number) => verified.some((p) => p.t > t);

    // --- full snapshots: rotation over verified ones
    verified.slice(0, KEEP_SIX_HOURLY).forEach((p) => keep(p, 'six_hourly'));
    for (const [bucketOf, limit, reason] of [[dayOf, KEEP_DAILY, 'daily'], [monthOf, KEEP_MONTHLY, 'monthly']] as const) {
      let last = '';
      let taken = 0;
      for (const p of verified) {
        const bucket = bucketOf(p.t);
        if (bucket === last) continue;
        last = bucket;
        if (taken < limit) { keep(p, reason); taken += 1; }
      }
    }
    for (const p of verified) {
      const r = keeps.get(p.e.id);
      if (r?.has('monthly')) tiers.set(p.e.id, 'monthly');
      else if (r?.has('daily')) tiers.set(p.e.id, 'daily');
      else if (r?.has('six_hourly')) tiers.set(p.e.id, 'six_hourly');
    }
    if (verified[0]) keep(verified[0], 'newest_verified');
    const walWindow = TIER_RETENTION_MS.wal;
    const retainedWal = of('wal').filter((p) => usable(p.e.status) && nowMs - p.t < walWindow);
    const oldestRetainedWal = retainedWal.at(-1);
    if (oldestRetainedWal) {
      const base = verified.find((p) => p.t <= oldestRetainedWal.t);
      if (base) keep(base, 'wal_base');
    }
    for (const p of verified) {
      if (!keeps.has(p.e.id)) expires.set(p.e.id, 'outside_rotation');
    }

    const failedOrRunning = (p: Parsed): boolean => {
      if (p.e.status === 'running') { keep(p, 'in_flight'); return true; }
      if (p.e.status !== 'failed') return false;
      const window = (TIER_RETENTION_MS as Readonly<Record<string, number>>)[p.e.tier];
      if (window === undefined) keep(p, 'no_policy');
      else if (nowMs - p.t >= window) expires.set(p.e.id, 'failed_tier_elapsed');
      else keep(p, 'retention_window');
      return true;
    };

    // --- completed (not yet verified) full snapshots, failed and running records of every kind
    for (const p of fulls) {
      if (failedOrRunning(p) || p.e.status === 'verified') continue;
      if (nowMs - p.t >= TIER_RETENTION_MS.six_hourly && verifiedFullNewerThan(p.t)) expires.set(p.e.id, 'unverified_elapsed');
      else keep(p, 'awaiting_verification');
    }

    // --- WAL segments and ledger artifacts
    for (const [kind, window, covered, reason] of [
      ['wal', TIER_RETENTION_MS.wal, verifiedFullNewerThan, 'wal_elapsed'],
      ['tombstone_ledger', TIER_RETENTION_MS.ledger, verifiedLedgerNewerThan, 'ledger_elapsed'],
    ] as const) {
      const list = of(kind);
      const newestUsable = list.find((p) => usable(p.e.status));
      for (const p of list) {
        if (failedOrRunning(p)) continue;
        if (nowMs - p.t < window) keep(p, 'retention_window');
        else if (p === newestUsable) keep(p, 'newest_of_kind');
        else if (covered(p.t)) expires.set(p.e.id, reason);
        else keep(p, 'no_newer_verified');
      }
    }

    // --- kinds without a retention rule are never judged
    for (const p of of('outbox_archive')) keep(p, p.e.status === 'running' ? 'in_flight' : 'no_policy');
  }

  const order = (a: Parsed, b: Parsed) => newestFirst(a, b);
  const keepList: KeepDecision[] = [];
  const expireList: ExpireDecision[] = [];
  for (const p of [...live].sort(order)) {
    const reasons = keeps.get(p.e.id);
    if (reasons && reasons.size > 0) {
      const tier = tiers.get(p.e.id);
      keepList.push({ id: p.e.id, reasons: REASON_ORDER.filter((r) => reasons.has(r)), ...(tier ? { tier } : {}) });
    } else if (expires.has(p.e.id)) {
      expireList.push({ id: p.e.id, reason: expires.get(p.e.id)! });
    } else {
      // defensive: a record no rule claimed is kept, never silently dropped
      keepList.push({ id: p.e.id, reasons: ['no_policy'] });
    }
  }
  return { keep: keepList, expire: expireList, anomalies: [...anomalies].sort() };
}

/** Invariant check run before anything is deleted (defense in depth against a doctored or buggy plan). */
export function assertRetentionSafe(entries: readonly CatalogEntry[], plan: RetentionPlan): Result<void, AppError> {
  const unsafe = (reason: string) => err(appError('INTERNAL', { params: { reason } }));
  const byId = new Map(entries.map((e) => [e.id, e]));
  const expiring = new Set(plan.expire.map((x) => x.id));
  const newestOf = (kind: BackupKind, statuses: readonly BackupStatus[]): CatalogEntry | undefined =>
    entries
      .filter((e) => e.kind === kind && statuses.includes(e.status) && !Number.isNaN(Date.parse(e.startedAt)))
      .sort((a, b) => newestFirst({ e: a, t: Date.parse(a.startedAt) }, { e: b, t: Date.parse(b.startedAt) }))[0];
  for (const x of plan.expire) {
    const e = byId.get(x.id);
    if (!e) return unsafe('unknown_record');
    if (e.status === 'running' || e.status === 'expired') return unsafe('not_expirable');
  }
  const nv = newestOf('full', ['verified']);
  if (nv && expiring.has(nv.id)) return unsafe('newest_verified_snapshot');
  for (const kind of ['wal', 'tombstone_ledger'] as const) {
    const n = newestOf(kind, ['completed', 'verified']);
    if (n && expiring.has(n.id)) return unsafe(`newest_${kind}`);
  }
  return ok();
}

/** Port: removes the artifact (and manifest) of a record from the backup directory. Removing a missing artifact must succeed. */
export interface ArtifactStorePort {
  remove(id: string): Promise<void> | void;
}
export interface RetentionReport {
  readonly dryRun: boolean;
  /** Records whose artifacts the plan expires. */
  readonly expire: readonly string[];
  /** Artifacts that were deleted; the caller marks exactly these records expired (the record rows are kept). */
  readonly removed: readonly string[];
  /** Deletes that failed; their records keep their status and the next rotation retries. */
  readonly failed: readonly string[];
  readonly kept: number;
  readonly anomalies: readonly string[];
}

/** relay backup prune [--dry-run]: plan with the injected clock, verify the plan, then delete through the port. */
export async function runRetention(args: {
  readonly entries: readonly CatalogEntry[];
  readonly clock: Clock;
  readonly store: ArtifactStorePort;
  readonly dryRun?: boolean;
}): Promise<Result<RetentionReport, AppError>> {
  const plan = planRetention(args.entries, args.clock.now());
  const safe = assertRetentionSafe(args.entries, plan);
  if (!safe.ok) return safe;
  const expire = plan.expire.map((x) => x.id);
  const base = { dryRun: args.dryRun === true, expire, kept: plan.keep.length, anomalies: plan.anomalies };
  if (args.dryRun === true) return ok({ ...base, removed: [], failed: [] });
  const removed: string[] = [];
  const failed: string[] = [];
  for (const id of expire) {
    try {
      await args.store.remove(id);
      removed.push(id);
    } catch {
      // the adapter error can carry paths; only the record id is reported
      failed.push(id);
    }
  }
  return ok({ ...base, removed, failed });
}
