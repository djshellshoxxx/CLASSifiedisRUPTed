// Core service for F15.S03.M03 (PS-122) Relay Disaster Recovery:
// dead-letter listing (metadata only) and bounded operator replay (<= 500/call, <= 3 replays/event, <= 500/min),
// recovery plan computation from BackupRecords & authenticated manifests, restore readiness tracking,
// restore event filtering (excluding externalSideEffects consumers), and NewIdentityHook factory.
import {
  actorKey,
  appError,
  createSystemClock,
  createUuidV7Generator,
  err,
  ok,
  toIso,
  type Actor,
  type AppError,
  type Clock,
  type Logger,
  type MetricsRegistry,
  type ReadScope,
  type Result,
  type WriteScope,
} from '@classrup/kernel';
import { backupErrors, type BackupRecord } from '@classrup/platform/backups';
import type { NewIdentityHook } from '../../relays/index.ts';
import { platformRecoveryErrors } from './errors.ts';
import {
  DEADLETTER_LIST_MAX_LIMIT,
  DEADLETTER_PURGE_AGE_MS,
  DEADLETTER_REQUEUE_TIMEOUT_MS,
  MAX_DEADLETTER_REPLAY_BATCH,
  MAX_REPLAYS_PER_EVENT,
  MAX_REPLAYS_PER_MINUTE,
  RECOVERY_RTO_TARGET_MS,
  deadLetterMachine,
  deadLetterRepo,
  recoveryMetaRepo,
  signRestoreAnnouncement,
  type AuctionHostPort,
  type ConsumerRegistration,
  type DeadLetterListInput,
  type DeadLetterListItem,
  type DeadLetterListOutput,
  type DeadLetterRecord,
  type DeadLetterReplayInput,
  type DeadLetterReplayOutput,
  type DeadLetterReplayedEventPayload,
  type RecoveryBackupCatalogPort,
  type RecoveryGetPlanInput,
  type RecoveryPlanOutput,
} from './types.ts';

const MINUTE_MS = 60_000;
const META_ID = 'recovery_runtime_meta';

export interface RecoveryServiceOptions {
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly metrics?: MetricsRegistry;
  readonly nextId?: () => string;
  readonly backupCatalog?: RecoveryBackupCatalogPort;
  readonly auctionHostPort?: AuctionHostPort;
  /** Whether recovery plan requires an authenticated tombstone_ledger artifact (V09). Default true when ledger records are enforced. */
  readonly requireTombstoneLedger?: boolean;
  /** Predicate checking whether a consumer module is enabled (V07). Default all enabled. */
  readonly isConsumerEnabled?: (consumer: string) => boolean;
  /** Optional consumer registry for restore re-delivery externalSideEffects filtering (V11). */
  readonly consumers?: readonly ConsumerRegistration[];
  /** Optional callback invoked when a dead letter is requeued into the underlying outbox/inbox. */
  readonly onRequeue?: (tx: WriteScope, record: DeadLetterRecord) => Result<void, AppError> | void;
}

export interface RecoveryService {
  /** Records a dead-lettered event into the dead_letter repository (for tests & dispatcher hooks). */
  recordDeadLetter(
    tx: WriteScope,
    input: Omit<DeadLetterRecord, 'replayCount' | 'status'> & { readonly replayCount?: number },
  ): Result<DeadLetterRecord, AppError>;
  /** Marks a requeued dead letter delivered (terminal) or returns it to dead_lettered preserving replayCount. */
  markDeadLetterOutcome(
    tx: WriteScope,
    eventId: string,
    outcome: 'delivered' | 'failed',
    errorCode?: string,
  ): Result<DeadLetterRecord, AppError>;
  /** Replays dead-lettered events with bounds V06/V07, rate limit 500/min, dry-run mode, and summary event. */
  replayDeadLetters(
    tx: WriteScope,
    actor: Actor,
    input: DeadLetterReplayInput,
  ): Result<{ readonly data: DeadLetterReplayOutput; readonly replayedEvent?: DeadLetterReplayedEventPayload }, AppError>;
  /** Lists dead letters (metadata ONLY — never payloads). */
  listDeadLetters(
    scope: ReadScope,
    actor: Actor,
    input?: DeadLetterListInput,
  ): Result<DeadLetterListOutput, AppError>;
  /** Computes a recovery plan from BackupRecords and authenticated manifests (V02, V04, V09, V10). */
  getRecoveryPlan(
    scope: ReadScope,
    actor: Actor,
    input?: RecoveryGetPlanInput,
  ): Result<RecoveryPlanOutput, AppError>;
  /** Sweeps 30-day expired dead letters (purged) and 7-day undelivered requeued events (back to dead_lettered). */
  sweepDeadLetters(tx: WriteScope): Result<{ readonly purged: number; readonly returnedToDeadLetter: number }, AppError>;
  /** Updates restore-readiness alert state from platform.backup.completed / platform.backup.failed events. */
  onBackupEvent(
    tx: WriteScope,
    event: { readonly kind: 'completed'; readonly consistentAt?: string; readonly finishedAt: string } | { readonly kind: 'failed'; readonly failedAt: string },
  ): Result<void, AppError>;
  /** Filters archived events during restore re-delivery: keeps only <= reachedTimestamp with present revisions and excludes externalSideEffects consumers (V11). */
  planRestoreEventRedelivery(params: {
    readonly archivedEvents: readonly {
      readonly eventId: string;
      readonly consumer: string;
      readonly occurredAt: string;
      readonly aggregateRevisionPresent: boolean;
      readonly alreadyInInbox: boolean;
    }[];
    readonly reachedTimestamp: string;
    readonly consumers?: readonly ConsumerRegistration[];
  }): {
    readonly toRedeliver: readonly string[];
    readonly lostEvents: number;
    readonly excludedConsumers: readonly string[];
  };
  /** Creates the inverted-registration NewIdentityHook for F15.S02.M01 relay identity init --new-identity. */
  createNewIdentityHook(): NewIdentityHook;
}

function hasRelayOperatorRole(actor: Actor): boolean {
  if (actor.kind === 'system') return true;
  if (actor.kind === 'anonymous') return false;
  return actor.roles.includes('relay_operator') || actor.roles.includes('admin');
}

function encodeCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ offset }), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string | undefined): Result<number, AppError> {
  if (cursor === undefined) return ok(0);
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { offset?: unknown };
    if (typeof parsed.offset === 'number' && Number.isInteger(parsed.offset) && parsed.offset >= 0) {
      return ok(parsed.offset);
    }
  } catch {
    // invalid cursor
  }
  return err(appError('VALIDATION_FAILED', { fields: [{ path: 'cursor', code: 'INVALID_CURSOR' }] }));
}

function collectAllDeadLetters(scope: ReadScope): Result<{ readonly id: string; readonly revision: number; readonly data: DeadLetterRecord }[], AppError> {
  const out: { readonly id: string; readonly revision: number; readonly data: DeadLetterRecord }[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = scope.repo(deadLetterRepo).query({ cursor, limit: 500 });
    if (!page.ok) return page;
    for (const item of page.value.items) {
      out.push({ id: item.id, revision: item.revision, data: item.data });
    }
    if (!page.value.nextCursor) break;
    cursor = page.value.nextCursor;
  }
  return ok(out);
}

export function createRecoveryService(options: RecoveryServiceOptions = {}): RecoveryService {
  const clock = options.clock ?? createSystemClock();
  const idGen = createUuidV7Generator({ now: () => clock.now() });
  const nextId = options.nextId ?? (() => idGen.next());
  const isConsumerEnabled =
    options.isConsumerEnabled ??
    ((name: string) => {
      const reg = options.consumers?.find((c) => c.name === name);
      return reg ? reg.enabled : true;
    });

  const recordDeadLetter: RecoveryService['recordDeadLetter'] = (tx, input) => {
    const existing = tx.repo(deadLetterRepo).get(input.eventId);
    const rec: DeadLetterRecord = {
      eventId: input.eventId,
      type: input.type,
      consumer: input.consumer,
      errorCode: input.errorCode,
      attempts: input.attempts,
      replayCount: input.replayCount ?? existing?.data.replayCount ?? 0,
      ...(input.lastReplayedAt !== undefined
        ? { lastReplayedAt: input.lastReplayedAt }
        : existing?.data.lastReplayedAt !== undefined
          ? { lastReplayedAt: existing.data.lastReplayedAt }
          : {}),
      deadLetteredAt: input.deadLetteredAt,
      status: 'dead_lettered',
    };
    const put = tx.repo(deadLetterRepo).put(input.eventId, rec, { expectedRevision: existing?.revision ?? 0 });
    return put.ok ? ok(rec) : put;
  };

  const markDeadLetterOutcome: RecoveryService['markDeadLetterOutcome'] = (tx, eventId, outcome, errorCode) => {
    const existing = tx.repo(deadLetterRepo).get(eventId);
    if (!existing) return err(appError('NOT_FOUND', { params: { eventId } }));
    const event = outcome === 'delivered' ? 'deliver' : 'fail_requeue';
    const next = deadLetterMachine.next(existing.data.status, event);
    if (!next.ok) return next;
    const updated: DeadLetterRecord = {
      ...existing.data,
      status: next.value,
      ...(errorCode !== undefined ? { errorCode } : {}),
    };
    const put = tx.repo(deadLetterRepo).put(eventId, updated, { expectedRevision: existing.revision });
    return put.ok ? ok(updated) : put;
  };

  const replayDeadLetters: RecoveryService['replayDeadLetters'] = (tx, actor, input) => {
    if (!hasRelayOperatorRole(actor)) {
      return err(appError('FORBIDDEN', { params: { reason: 'relay_operator_or_admin_required' } }));
    }

    // V06: selection <= 500 events
    if (input.eventIds && input.eventIds.length > MAX_DEADLETTER_REPLAY_BATCH) {
      return err(
        platformRecoveryErrors.make('PLATFORM_DEADLETTER_REPLAY_LIMIT', {
          params: { maxSelection: MAX_DEADLETTER_REPLAY_BATCH, requested: input.eventIds.length },
        }),
      );
    }
    if (input.limit !== undefined && input.limit > MAX_DEADLETTER_REPLAY_BATCH) {
      return err(
        platformRecoveryErrors.make('PLATFORM_DEADLETTER_REPLAY_LIMIT', {
          params: { maxSelection: MAX_DEADLETTER_REPLAY_BATCH, requested: input.limit },
        }),
      );
    }
    if (input.filter?.consumer !== undefined && !isConsumerEnabled(input.filter.consumer)) {
      return err(appError('FEATURE_DISABLED', { params: { consumer: input.filter.consumer } }));
    }

    const nowMs = clock.now();
    const nowIso = toIso(nowMs);
    const limit = input.limit ?? MAX_DEADLETTER_REPLAY_BATCH;
    const dryRun = input.dryRun === true;

    const allRes = collectAllDeadLetters(tx);
    if (!allRes.ok) return allRes;
    const byId = new Map(allRes.value.map((r) => [r.data.eventId, r]));

    // Build candidate list
    const candidates: { readonly eventId: string; readonly row?: { readonly id: string; readonly revision: number; readonly data: DeadLetterRecord } }[] = [];
    if (input.eventIds !== undefined) {
      for (const id of input.eventIds.slice(0, limit)) {
        candidates.push({ eventId: id, row: byId.get(id) });
      }
    } else {
      const f = input.filter;
      for (const item of allRes.value) {
        if (item.data.status !== 'dead_lettered') continue;
        if (f?.consumer !== undefined && item.data.consumer !== f.consumer) continue;
        if (f?.errorCode !== undefined && item.data.errorCode !== f.errorCode) continue;
        if (f?.olderThanMs !== undefined && nowMs - Date.parse(item.data.deadLetteredAt) < f.olderThanMs) continue;
        candidates.push({ eventId: item.data.eventId, row: item });
        if (candidates.length >= limit) break;
      }
    }

    // Enforce 500 replays per minute rate limit
    const metaRec = tx.repo(recoveryMetaRepo).get(META_ID);
    const recentReplays = (metaRec?.data.replayTimestamps ?? []).filter((ts) => nowMs - ts < MINUTE_MS);

    let requeued = 0;
    let skipped = 0;
    const refused: { readonly eventId: string; readonly code: string }[] = [];
    const toUpdate: { readonly row: { readonly id: string; readonly revision: number; readonly data: DeadLetterRecord }; readonly next: DeadLetterRecord }[] = [];

    for (const c of candidates) {
      if (!c.row || c.row.data.status !== 'dead_lettered') {
        skipped += 1;
        continue;
      }
      const d = c.row.data;
      if (!isConsumerEnabled(d.consumer)) {
        refused.push({ eventId: d.eventId, code: 'FEATURE_DISABLED' });
        continue;
      }
      if (d.replayCount >= MAX_REPLAYS_PER_EVENT) {
        refused.push({ eventId: d.eventId, code: 'PLATFORM_DEADLETTER_REPLAY_LIMIT' });
        continue;
      }
      if (!dryRun && recentReplays.length + requeued >= MAX_REPLAYS_PER_MINUTE) {
        return err(appError('RATE_LIMITED', { params: { limit: MAX_REPLAYS_PER_MINUTE, windowMs: MINUTE_MS } }));
      }

      const trans = deadLetterMachine.next(d.status, 'requeue');
      if (!trans.ok) {
        skipped += 1;
        continue;
      }

      const nextRec: DeadLetterRecord = {
        ...d,
        status: 'requeued',
        replayCount: d.replayCount + 1,
        lastReplayedAt: nowIso,
        attempts: 0,
      };
      toUpdate.push({ row: c.row, next: nextRec });
      requeued += 1;
    }

    // If an explicit eventIds request had 0 requeued & 0 skipped and all refused with one error code, surface that error directly (T02)
    if (input.eventIds && input.eventIds.length > 0 && requeued === 0 && skipped === 0 && refused.length > 0) {
      const firstCode = refused[0]!.code;
      if (refused.every((r) => r.code === firstCode)) {
        if (firstCode === 'PLATFORM_DEADLETTER_REPLAY_LIMIT') {
          return err(platformRecoveryErrors.make('PLATFORM_DEADLETTER_REPLAY_LIMIT', { params: { eventIds: refused.map((r) => r.eventId) } }));
        }
        if (firstCode === 'FEATURE_DISABLED') {
          return err(appError('FEATURE_DISABLED', { params: { eventIds: refused.map((r) => r.eventId) } }));
        }
      }
    }

    if (!dryRun) {
      for (const item of toUpdate) {
        const put = tx.repo(deadLetterRepo).put(item.row.id, item.next, { expectedRevision: item.row.revision });
        if (!put.ok) return put;
        if (options.onRequeue) {
          const cbRes = options.onRequeue(tx, item.next);
          if (cbRes && !cbRes.ok) return cbRes;
        }
      }
      if (requeued > 0) {
        const nextTimestamps = [...recentReplays, ...Array.from({ length: requeued }, () => nowMs)].slice(-2000);
        const putMeta = tx.repo(recoveryMetaRepo).put(
          META_ID,
          { ...(metaRec?.data ?? { id: META_ID }), id: META_ID, replayTimestamps: nextTimestamps },
          { expectedRevision: metaRec?.revision ?? 0 },
        );
        if (!putMeta.ok) return putMeta;
      }
    }

    const replayId = nextId();
    options.logger?.info('deadletter.replayed', { replayId, requeued, refused: refused.length });
    options.metrics?.counter({ name: 'classrup_platform_deadletter_replay_total', help: 'Dead-letter replays.', labels: ['outcome'] }).inc({ outcome: 'requeued' }, requeued);
    if (refused.length > 0) {
      options.metrics?.counter({ name: 'classrup_platform_deadletter_replay_total', help: 'Dead-letter replays.', labels: ['outcome'] }).inc({ outcome: 'refused' }, refused.length);
    }

    const data: DeadLetterReplayOutput = {
      replayId,
      requeued,
      skipped,
      refused,
    };
    const replayedEvent: DeadLetterReplayedEventPayload | undefined = dryRun
      ? undefined
      : {
          replayId,
          requeued,
          skipped,
          refused: refused.length,
          operatorActorId: actorKey(actor),
          replayedAt: nowIso,
        };
    return ok({ data, ...(replayedEvent ? { replayedEvent } : {}) });
  };

  const listDeadLetters: RecoveryService['listDeadLetters'] = (scope, actor, input = {}) => {
    if (!hasRelayOperatorRole(actor)) {
      return err(appError('FORBIDDEN', { params: { reason: 'relay_operator_or_admin_required' } }));
    }
    const offsetRes = decodeCursor(input.cursor);
    if (!offsetRes.ok) return offsetRes;

    const allRes = collectAllDeadLetters(scope);
    if (!allRes.ok) return allRes;

    const filtered = allRes.value
      .map((r) => r.data)
      .filter((d) => d.status === 'dead_lettered')
      .filter((d) => (input.consumer === undefined || d.consumer === input.consumer) && (input.errorCode === undefined || d.errorCode === input.errorCode))
      .sort((a, b) => (a.deadLetteredAt < b.deadLetteredAt ? -1 : a.deadLetteredAt > b.deadLetteredAt ? 1 : a.eventId < b.eventId ? -1 : 1));

    const limit = Math.min(input.limit ?? 50, DEADLETTER_LIST_MAX_LIMIT);
    const offset = offsetRes.value;
    const slice = filtered.slice(offset, offset + limit);
    // Metadata ONLY — strictly no payload field (T05, T07)
    const items: DeadLetterListItem[] = slice.map((d) => ({
      eventId: d.eventId,
      type: d.type,
      consumer: d.consumer,
      errorCode: d.errorCode,
      attempts: d.attempts,
      replayCount: d.replayCount,
      ...(d.lastReplayedAt !== undefined ? { lastReplayedAt: d.lastReplayedAt } : {}),
      deadLetteredAt: d.deadLetteredAt,
    }));
    const nextCursor = offset + limit < filtered.length ? encodeCursor(offset + limit) : undefined;
    return ok({ items, ...(nextCursor !== undefined ? { nextCursor } : {}) });
  };

  const getRecoveryPlan: RecoveryService['getRecoveryPlan'] = (scope, actor, input = {}) => {
    if (!hasRelayOperatorRole(actor)) {
      return err(appError('FORBIDDEN', { params: { reason: 'relay_operator_or_admin_required' } }));
    }
    const nowMs = clock.now();
    const targetMs = input.at !== undefined ? Date.parse(input.at) : nowMs;
    if (!Number.isFinite(targetMs)) {
      return err(platformRecoveryErrors.make('PLATFORM_RECOVERY_TARGET_INVALID', { params: { reason: 'invalid_target_timestamp' } }));
    }

    const backups = options.backupCatalog?.listBackups() ?? [];
    if (backups.length === 0) {
      return err(platformRecoveryErrors.make('PLATFORM_RECOVERY_TARGET_INVALID', { params: { reason: 'no_backups_available' } }));
    }

    // V10: authenticate every retained non-expired manifest before planning
    if (options.backupCatalog?.verifyManifest) {
      for (const rec of backups) {
        if (rec.status === 'expired') continue;
        if (!options.backupCatalog.verifyManifest(rec)) {
          return err(backupErrors.make('PLATFORM_BACKUP_MANIFEST_INVALID', { params: { backupId: rec.id } }));
        }
      }
    }

    const fulls = backups
      .filter((r) => r.kind === 'full' && r.status !== 'expired')
      .sort((a, b) => Date.parse(a.consistentAt ?? a.startedAt) - Date.parse(b.consistentAt ?? b.startedAt));

    if (fulls.length === 0) {
      return err(platformRecoveryErrors.make('PLATFORM_RECOVERY_TARGET_INVALID', { params: { reason: 'no_full_snapshots' } }));
    }

    // V08: requested restore time must not be older than oldest retained snapshot
    const oldestConsistentMs = Date.parse(fulls[0]!.consistentAt ?? fulls[0]!.startedAt);
    if (input.at !== undefined && targetMs < oldestConsistentMs) {
      return err(platformRecoveryErrors.make('PLATFORM_RECOVERY_TARGET_INVALID', { params: { reason: 'target_older_than_oldest_snapshot' } }));
    }

    // Select newest verified full snapshot at or before targetMs (auto-skipping unverified/failed newest snapshots)
    const eligibleVerified = fulls
      .filter((r) => r.status === 'verified' && Date.parse(r.consistentAt ?? r.startedAt) <= targetMs);
    if (eligibleVerified.length === 0) {
      return err(platformRecoveryErrors.make('PLATFORM_RECOVERY_SNAPSHOT_UNVERIFIED', { params: { reason: 'no_verified_snapshot_covering_target' } }));
    }

    const base = eligibleVerified[eligibleVerified.length - 1]!;
    const baseConsistentAt = base.consistentAt ?? base.startedAt;
    const baseConsistentMs = Date.parse(baseConsistentAt);
    const warnings: string[] = [];

    const newestFull = fulls[fulls.length - 1]!;
    if (newestFull.id !== base.id && newestFull.status !== 'verified') {
      warnings.push(`Skipped newest full snapshot ${newestFull.id} (status ${newestFull.status}); selected newest verified snapshot ${base.id}.`);
    }

    // Check tombstone ledger presence (V09)
    const ledgers = backups
      .filter((r) => r.kind === 'tombstone_ledger' && r.status !== 'expired' && r.status !== 'failed')
      .sort((a, b) => Date.parse(b.finishedAt ?? b.startedAt) - Date.parse(a.finishedAt ?? a.startedAt));
    const latestLedger = ledgers[0];
    if (options.requireTombstoneLedger === true && !latestLedger) {
      return err(platformRecoveryErrors.make('PLATFORM_RECOVERY_LEDGER_MISSING', { params: { reason: 'no_authenticated_tombstone_ledger' } }));
    }

    // Walk contiguous WAL segments after base snapshot up to targetMs (V04)
    const candidateWals = backups
      .filter((r) => r.kind === 'wal' && r.status !== 'expired' && r.status !== 'failed')
      .filter((r) => {
        const ts = Date.parse(r.consistentAt ?? r.startedAt);
        return r.id > base.id && ts <= targetMs;
      })
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    let walSegments = 0;
    let reachableMs = baseConsistentMs;
    let prevMac: string | undefined;
    let prevWal: BackupRecord | undefined;

    for (const seg of candidateWals) {
      const frames = seg.walFrames;
      if (frames?.gap === true) {
        warnings.push(`WAL segment gap detected at ${seg.id}; stopping at last contiguous segment.`);
        break;
      }
      if (prevMac !== undefined && seg.prevManifestHash !== undefined && seg.prevManifestHash !== prevMac) {
        warnings.push(`WAL manifest chain discontinuity at ${seg.id}; stopping at last contiguous segment.`);
        break;
      }
      if (prevWal?.walFrames && frames) {
        const continuous =
          (frames.salt1 === prevWal.walFrames.salt1 &&
            frames.salt2 === prevWal.walFrames.salt2 &&
            frames.fromFrame === prevWal.walFrames.toFrame + 1) ||
          (frames.fromFrame === 1 && prevWal.walFrames.checkpointedAfter === true);
        if (!continuous) {
          warnings.push(`WAL frame discontinuity at ${seg.id}; stopping at last contiguous segment.`);
          break;
        }
      }
      walSegments += 1;
      prevMac = seg.manifestMac;
      prevWal = seg;
      const segTs = Date.parse(seg.consistentAt ?? seg.finishedAt ?? seg.startedAt);
      if (Number.isFinite(segTs) && segTs > reachableMs) reachableMs = segTs;
    }

    const archiveSegments = backups.filter(
      (r) =>
        r.kind === 'outbox_archive' &&
        r.status !== 'expired' &&
        Date.parse(r.startedAt) >= baseConsistentMs &&
        Date.parse(r.startedAt) <= reachableMs,
    ).length;

    const meta = scope.repo(recoveryMetaRepo).get(META_ID)?.data;
    if (meta?.restorePointStale) {
      warnings.push('Latest backup failed; restore point is stale until a new verified snapshot completes.');
    }

    const dataLossWindowMs = Math.max(0, targetMs - reachableMs);
    // Conservative RTO estimate (base overhead + size-proportional decrypt/apply + WAL replay), capped to 4h budget
    const baseSizeMb = Math.ceil((base.sizeBytes ?? 1_048_576) / 1_048_576);
    const rtoEstimateMs = Math.min(RECOVERY_RTO_TARGET_MS, 60_000 + baseSizeMb * 500 + walSegments * 1_500);

    return ok({
      baseBackupId: base.id,
      baseConsistentAt,
      walSegments,
      archiveSegments,
      ledgerBackupId: latestLedger?.id ?? null,
      reachableTimestamp: toIso(reachableMs),
      dataLossWindowMs,
      rtoEstimateMs,
      warnings,
    });
  };

  const sweepDeadLetters: RecoveryService['sweepDeadLetters'] = (tx) => {
    const nowMs = clock.now();
    const allRes = collectAllDeadLetters(tx);
    if (!allRes.ok) return allRes;
    let purged = 0;
    let returnedToDeadLetter = 0;

    for (const item of allRes.value) {
      const d = item.data;
      if (d.status === 'dead_lettered' && nowMs - Date.parse(d.deadLetteredAt) >= DEADLETTER_PURGE_AGE_MS) {
        const rem = tx.repo(deadLetterRepo).remove(item.id, { expectedRevision: item.revision });
        if (!rem.ok) return rem;
        purged += 1;
        options.metrics?.counter({ name: 'classrup_platform_deadletter_purged_total', help: 'Purged dead letters.' }).inc();
      } else if (
        d.status === 'requeued' &&
        d.lastReplayedAt !== undefined &&
        nowMs - Date.parse(d.lastReplayedAt) >= DEADLETTER_REQUEUE_TIMEOUT_MS
      ) {
        // 7-day undelivered requeued event returns to dead_lettered preserving replayCount & lastReplayedAt (T22)
        const put = tx.repo(deadLetterRepo).put(
          item.id,
          { ...d, status: 'dead_lettered', errorCode: 'REQUEUE_TIMEOUT' },
          { expectedRevision: item.revision },
        );
        if (!put.ok) return put;
        returnedToDeadLetter += 1;
      }
    }
    return ok({ purged, returnedToDeadLetter });
  };

  const onBackupEvent: RecoveryService['onBackupEvent'] = (tx, event) => {
    const existing = tx.repo(recoveryMetaRepo).get(META_ID);
    const cur = existing?.data ?? { id: META_ID };
    const next =
      event.kind === 'completed'
        ? {
            ...cur,
            id: META_ID,
            restorePointStale: false,
            lastBackupCompletedAt: event.finishedAt,
            ...(event.consistentAt !== undefined ? { lastConsistentAt: event.consistentAt } : {}),
          }
        : {
            ...cur,
            id: META_ID,
            restorePointStale: true,
            lastBackupFailedAt: event.failedAt,
          };
    const put = tx.repo(recoveryMetaRepo).put(META_ID, next, { expectedRevision: existing?.revision ?? 0 });
    return put.ok ? ok(undefined) : put;
  };

  const planRestoreEventRedelivery: RecoveryService['planRestoreEventRedelivery'] = (params) => {
    const reachedMs = Date.parse(params.reachedTimestamp);
    const consumerList = params.consumers ?? options.consumers ?? [];
    const externalSet = new Set(consumerList.filter((c) => c.externalSideEffects === true).map((c) => c.name));
    const toRedeliver: string[] = [];
    const excludedFound = new Set<string>();
    let lostEvents = 0;

    for (const ev of params.archivedEvents) {
      if (externalSet.has(ev.consumer)) {
        excludedFound.add(ev.consumer);
        continue;
      }
      const occurredMs = Date.parse(ev.occurredAt);
      if (occurredMs > reachedMs || !ev.aggregateRevisionPresent) {
        lostEvents += 1;
        continue;
      }
      if (!ev.alreadyInInbox) {
        toRedeliver.push(ev.eventId);
      }
    }
    return {
      toRedeliver,
      lostEvents,
      excludedConsumers: [...excludedFound].sort(),
    };
  };

  const createNewIdentityHook: RecoveryService['createNewIdentityHook'] = () => {
    return ({ relayId, keyId, predecessorRelayId, predecessorRevokedAt, announcedAt, signWithGenesisKey }) => {
      const { announcement } = signRestoreAnnouncement(
        {
          relayId,
          keyId,
          restoredTo: announcedAt,
          lostWindow: {
            from: predecessorRevokedAt ?? announcedAt,
            to: announcedAt,
          },
          lastReceiptSeq: 0,
          epoch: 0,
          announcedAt,
          predecessorRelayId,
        },
        signWithGenesisKey,
      );
      return announcement;
    };
  };

  return {
    recordDeadLetter,
    markDeadLetterOutcome,
    replayDeadLetters,
    listDeadLetters,
    getRecoveryPlan,
    sweepDeadLetters,
    onBackupEvent,
    planRestoreEventRedelivery,
    createNewIdentityHook,
  };
}
