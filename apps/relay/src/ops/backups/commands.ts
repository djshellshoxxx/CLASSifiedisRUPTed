// Commands, queries, events, and runtime bundle for F15.S03.M02 (PS-120) Relay Backups.
// Integrates cleanly with BackupRuntime (./runtime.ts) and the policy core in @classrup/platform/backups.
// Every defineCommand / defineQuery places literal `name` and `module: 'F15.S03.M02'` at the top
// within the first 800 characters for static recognition by tools/status/status.mjs.
import { existsSync, statSync } from 'node:fs';
import {
  appError,
  createSystemClock,
  defineCommand,
  defineEvent,
  defineQuery,
  err,
  isUuidV7,
  ok,
  strictObject,
  timestamp,
  toIso,
  z,
  type Actor,
  type AppError,
  type Clock,
  type Logger,
  type MetricsRegistry,
  type Result,
} from '@classrup/kernel';
import {
  BACKUP_KINDS,
  BACKUP_STATUSES,
  BACKUP_TIERS,
  FULL_SNAPSHOT_INTERVAL_MS,
  backupErrors,
  checkManualRun,
  nextFullSlotStartMs,
  type BackupRecord,
  type DrillChecks,
} from '@classrup/platform/backups';
import type { BackupRuntime } from './runtime.ts';

export const BACKUP_COMMANDS_MODULE_ID = 'F15.S03.M02' as const;
export const BACKUP_LIST_MAX_LIMIT = 100;
const DAY_MS = 86_400_000;

export const backupCompletedEventSchema = z.strictObject({
  backupId: z.string().min(1).max(128),
  kind: z.enum(BACKUP_KINDS),
  tier: z.enum(BACKUP_TIERS),
  sizeBytes: z.int().min(0),
  finishedAt: timestamp(),
  consistentAt: timestamp().optional(),
  walPosition: strictObject({
    salt1: z.int().min(0),
    salt2: z.int().min(0),
    mxFrame: z.int().min(0),
  }).optional(),
  schemaVersion: z.string().min(1).max(64),
  eventWatermark: z.string().min(1).max(64).optional(),
  excludedBlobs: z.int().min(0).optional(),
});

export const backupFailedEventSchema = z.strictObject({
  backupId: z.string().min(1).max(128),
  kind: z.enum(BACKUP_KINDS),
  errorCode: z.string().min(1).max(64),
  failedAt: timestamp(),
});

export const platformBackupCompletedEvent = defineEvent(
  'platform.backup.completed',
  1,
  'P1',
  backupCompletedEventSchema,
);

export const platformBackupFailedEvent = defineEvent(
  'platform.backup.failed',
  1,
  'P1',
  backupFailedEventSchema,
);

export const backupRunInputSchema = strictObject({
  kind: z.literal('full').optional(),
});
export type BackupRunInput = z.output<typeof backupRunInputSchema>;

export const backupVerifyInputSchema = strictObject({
  backupId: z.string().min(1).max(128),
  drill: z.boolean().optional(),
});
export type BackupVerifyInput = z.output<typeof backupVerifyInputSchema>;

export const backupListInputSchema = strictObject({
  status: z.enum(BACKUP_STATUSES).optional(),
  kind: z.enum(BACKUP_KINDS).optional(),
  cursor: z.string().min(1).max(256).optional(),
  limit: z.int().min(1).max(BACKUP_LIST_MAX_LIMIT).optional(),
});
export type BackupListInput = z.output<typeof backupListInputSchema>;

export const backupGetStatusInputSchema = strictObject({});
export type BackupGetStatusInput = z.output<typeof backupGetStatusInputSchema>;

export interface BackupRunOutput {
  readonly backupId: string;
  readonly status: 'running' | 'completed' | 'verified';
  readonly consistentAt?: string;
  readonly sizeBytes?: number;
}

export interface BackupVerifyOutput {
  readonly backupId: string;
  readonly status: 'verified';
  readonly checks: DrillChecks;
  readonly excludedBlobs?: number;
  readonly durationMs: number;
  readonly drillAt?: string;
  readonly withinRto: boolean;
  readonly countsAsDrill: boolean;
}

export interface BackupListOutput {
  readonly items: readonly BackupRecord[];
  readonly nextCursor?: string;
}

export interface BackupStatusOutput {
  readonly lastVerifiedAt?: string;
  readonly lastDrillAt?: string;
  readonly rpoEstimateMs: number;
  readonly rpoTargetMs: number;
  readonly walLagMs: number;
  readonly walBytes: number;
  readonly walGaps24h: number;
  readonly bytesUsed: number;
  readonly nextRunAt: string;
}

export interface BackupCommandsOptions {
  readonly runtime?: BackupRuntime;
  readonly relayId: string;
  readonly databasePath?: string;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly metrics?: MetricsRegistry;
  /** Optional provider overriding WAL size in bytes (for tests without filesystem WAL). */
  readonly getWalBytes?: () => number;
}

export interface BackupCommandsBundle {
  readonly commands: readonly [
    ReturnType<typeof defineCommand>,
    ReturnType<typeof defineCommand>,
  ];
  readonly queries: readonly [
    ReturnType<typeof defineQuery>,
    ReturnType<typeof defineQuery>,
  ];
  readonly events: readonly [typeof platformBackupCompletedEvent, typeof platformBackupFailedEvent];
  /** Exposes single-flight & manual-run state for diagnostics/tests. */
  readonly isRunInFlight: () => boolean;
}

function hasRelayOperatorRole(actor: Actor): boolean {
  if (actor.kind === 'system') return true;
  if (actor.kind === 'anonymous') return false;
  return actor.roles.includes('relay_operator') || actor.roles.includes('admin');
}

function mapSnapshotError(error: unknown): AppError {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  if (typeof code === 'string') {
    if (code === 'PLATFORM_BACKUP_NO_SPACE') return backupErrors.make('PLATFORM_BACKUP_NO_SPACE');
    if (code === 'PLATFORM_BACKUP_CONFIG_INVALID') return backupErrors.make('PLATFORM_BACKUP_CONFIG_INVALID');
    if (code === 'PLATFORM_BACKUP_DECRYPT_FAILED') return backupErrors.make('PLATFORM_BACKUP_DECRYPT_FAILED');
    if (code === 'PLATFORM_BACKUP_VERIFY_FAILED') return backupErrors.make('PLATFORM_BACKUP_VERIFY_FAILED');
    if (code === 'PLATFORM_BACKUP_MANIFEST_INVALID') return backupErrors.make('PLATFORM_BACKUP_MANIFEST_INVALID');
    if (code === 'PLATFORM_BACKUP_WAL_GAP') return backupErrors.make('PLATFORM_BACKUP_WAL_GAP');
  }
  return appError('INTERNAL', { params: { reason: 'backup_run_failed' } });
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

export function createBackupCommandsBundle(options: BackupCommandsOptions): BackupCommandsBundle {
  const clock = options.clock ?? createSystemClock();
  let runInFlight = false;
  let runningBackupId: string | undefined;
  let lastManualRunAtMs: number | undefined;

  const runCmd = defineCommand({
    name: 'platform.backup.run',
    module: 'F15.S03.M02',
    capability: 'platform.backup.run',
    input: backupRunInputSchema,
    idempotent: false,
    surface: 'relay',
    successStatus: 202,
    handler: async (ctx, input) => {
      if (!hasRelayOperatorRole(ctx.actor)) {
        return err(appError('FORBIDDEN', { params: { reason: 'relay_operator_or_admin_required' } }));
      }
      if (!options.runtime) {
        return err(backupErrors.make('PLATFORM_BACKUP_CONFIG_INVALID', { params: { reason: 'backup_runtime_not_configured' } }));
      }

      const nowMs = clock.now();
      // V03 (single-flight) + V08 (manual run rate limit: max 1 per 10 minutes; system scheduled runs exempt from manual rate limit)
      const manualCheck = checkManualRun(
        {
          runInFlight,
          runningBackupId,
          lastManualRunAtMs: ctx.actor.kind === 'system' ? undefined : lastManualRunAtMs,
        },
        nowMs,
      );
      if (!manualCheck.ok) return manualCheck;

      const kind = input.kind ?? 'full';
      runInFlight = true;
      runningBackupId = ctx.ids.next();
      const startedId = runningBackupId;
      try {
        const record = await options.runtime.snapshot();
        if (ctx.actor.kind !== 'system') {
          lastManualRunAtMs = clock.now();
        }
        ctx.emit(platformBackupCompletedEvent, {
          aggregate: { type: 'platform.backup_record', id: record.id },
          revision: record.revision,
          payload: {
            backupId: record.id,
            kind: record.kind,
            tier: record.tier,
            sizeBytes: record.sizeBytes ?? 0,
            finishedAt: record.finishedAt ?? clock.iso(),
            ...(record.consistentAt !== undefined ? { consistentAt: record.consistentAt } : {}),
            ...(record.walPosition !== undefined ? { walPosition: record.walPosition } : {}),
            schemaVersion: record.schemaVersion,
            ...(record.eventWatermark !== undefined ? { eventWatermark: record.eventWatermark } : {}),
            ...(record.excludedBlobs !== undefined ? { excludedBlobs: record.excludedBlobs } : {}),
          },
        });
        options.metrics?.counter({ name: 'classrup_platform_backup_total', help: 'Backup outcomes.', labels: ['outcome'] }).inc({ outcome: 'verified' });
        const out: BackupRunOutput = {
          backupId: record.id,
          status: record.status === 'verified' || record.status === 'completed' ? record.status : 'running',
          ...(record.consistentAt !== undefined ? { consistentAt: record.consistentAt } : {}),
          ...(record.sizeBytes !== undefined ? { sizeBytes: record.sizeBytes } : {}),
        };
        return ok(out);
      } catch (error) {
        const mapped = mapSnapshotError(error);
        const failedRecord = options.runtime.list().find((r) => r.status === 'failed');
        const failedId = failedRecord?.id ?? startedId;
        ctx.emit(platformBackupFailedEvent, {
          aggregate: { type: 'platform.backup_record', id: failedId },
          revision: 1,
          payload: {
            backupId: failedId,
            kind,
            errorCode: mapped.code,
            failedAt: clock.iso(),
          },
        });
        options.metrics?.counter({ name: 'classrup_platform_backup_total', help: 'Backup outcomes.', labels: ['outcome'] }).inc({ outcome: 'failed' });
        return err(mapped);
      } finally {
        runInFlight = false;
        runningBackupId = undefined;
      }
    },
  });

  const verifyCmd = defineCommand({
    name: 'platform.backup.verify',
    module: 'F15.S03.M02',
    capability: 'platform.backup.verify',
    input: backupVerifyInputSchema,
    idempotent: true,
    surface: 'relay',
    handler: async (ctx, input) => {
      if (!hasRelayOperatorRole(ctx.actor)) {
        return err(appError('FORBIDDEN', { params: { reason: 'relay_operator_or_admin_required' } }));
      }
      if (!options.runtime) {
        return err(backupErrors.make('PLATFORM_BACKUP_CONFIG_INVALID', { params: { reason: 'backup_runtime_not_configured' } }));
      }
      if (input.backupId !== 'latest' && !isUuidV7(input.backupId)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'backupId', code: 'INVALID_BACKUP_ID' }] }));
      }

      const targetId = input.backupId === 'latest' ? undefined : input.backupId;
      const report = await options.runtime.drill(targetId);
      if (!report.ok) {
        if (report.error.params?.['disposition'] === 'mark_failed') {
          const failedId = targetId ?? options.runtime.list().find((r) => r.kind === 'full')?.id ?? ctx.ids.next();
          ctx.emit(platformBackupFailedEvent, {
            aggregate: { type: 'platform.backup_record', id: failedId },
            revision: 1,
            payload: {
              backupId: failedId,
              kind: 'full',
              errorCode: report.error.code,
              failedAt: clock.iso(),
            },
          });
        }
        return report;
      }

      const verifiedRec = options.runtime.list().find((r) => r.id === report.value.backupId);
      if (verifiedRec) {
        ctx.emit(platformBackupCompletedEvent, {
          aggregate: { type: 'platform.backup_record', id: verifiedRec.id },
          revision: verifiedRec.revision,
          payload: {
            backupId: verifiedRec.id,
            kind: verifiedRec.kind,
            tier: verifiedRec.tier,
            sizeBytes: verifiedRec.sizeBytes ?? 0,
            finishedAt: verifiedRec.finishedAt ?? report.value.drillAt,
            ...(verifiedRec.consistentAt !== undefined ? { consistentAt: verifiedRec.consistentAt } : {}),
            ...(verifiedRec.walPosition !== undefined ? { walPosition: verifiedRec.walPosition } : {}),
            schemaVersion: verifiedRec.schemaVersion,
            ...(verifiedRec.excludedBlobs !== undefined ? { excludedBlobs: verifiedRec.excludedBlobs } : {}),
          },
        });
      }

      const out: BackupVerifyOutput = {
        backupId: report.value.backupId,
        status: 'verified',
        checks: report.value.checks,
        ...(report.value.excludedBlobs !== undefined ? { excludedBlobs: report.value.excludedBlobs } : {}),
        durationMs: report.value.durationMs,
        ...(input.drill !== false ? { drillAt: report.value.drillAt } : {}),
        withinRto: report.value.withinRto,
        countsAsDrill: report.value.countsAsDrill,
      };
      return ok(out);
    },
  });

  const listQuery = defineQuery({
    name: 'platform.backup.list',
    module: 'F15.S03.M02',
    capability: 'platform.backup.read',
    input: backupListInputSchema,
    surface: 'relay',
    handler: async (ctx, input) => {
      if (!hasRelayOperatorRole(ctx.actor)) {
        return err(appError('FORBIDDEN', { params: { reason: 'relay_operator_or_admin_required' } }));
      }
      if (!options.runtime) {
        return err(backupErrors.make('PLATFORM_BACKUP_CONFIG_INVALID', { params: { reason: 'backup_runtime_not_configured' } }));
      }
      const offsetRes = decodeCursor(input.cursor);
      if (!offsetRes.ok) return offsetRes;

      const filtered = options.runtime
        .list()
        .filter((r) => (input.status === undefined || r.status === input.status) && (input.kind === undefined || r.kind === input.kind));
      const limit = input.limit ?? 50;
      const offset = offsetRes.value;
      const items = filtered.slice(offset, offset + limit);
      const nextCursor = offset + limit < filtered.length ? encodeCursor(offset + limit) : undefined;
      const out: BackupListOutput = {
        items,
        ...(nextCursor !== undefined ? { nextCursor } : {}),
      };
      return ok(out);
    },
  });

  const getStatusQuery = defineQuery({
    name: 'platform.backup.get_status',
    module: 'F15.S03.M02',
    capability: 'platform.backup.read',
    input: backupGetStatusInputSchema,
    surface: 'relay',
    handler: async (ctx) => {
      if (!hasRelayOperatorRole(ctx.actor)) {
        return err(appError('FORBIDDEN', { params: { reason: 'relay_operator_or_admin_required' } }));
      }
      if (!options.runtime) {
        return err(backupErrors.make('PLATFORM_BACKUP_CONFIG_INVALID', { params: { reason: 'backup_runtime_not_configured' } }));
      }

      const nowMs = clock.now();
      const all = options.runtime.list();
      const fulls = all.filter((r) => r.kind === 'full');
      const wals = all.filter((r) => r.kind === 'wal');

      const latestVerified = fulls.find((r) => r.status === 'verified');
      const latestDrill = fulls
        .filter((r) => r.drillAt !== undefined)
        .sort((a, b) => (a.drillAt! < b.drillAt! ? 1 : -1))[0];
      const latestWal = wals[0];

      const latestReachableMs = Math.max(
        latestVerified?.consistentAt ? Date.parse(latestVerified.consistentAt) : 0,
        latestWal?.consistentAt ? Date.parse(latestWal.consistentAt) : 0,
      );
      const rpoEstimateMs = latestReachableMs > 0 ? Math.max(0, nowMs - latestReachableMs) : FULL_SNAPSHOT_INTERVAL_MS;

      const lastWalMs = latestWal?.finishedAt ? Date.parse(latestWal.finishedAt) : latestVerified?.consistentAt ? Date.parse(latestVerified.consistentAt) : undefined;
      const walLagMs = lastWalMs !== undefined ? Math.max(0, nowMs - lastWalMs) : 0;

      const walBytes = options.getWalBytes
        ? options.getWalBytes()
        : options.databasePath && existsSync(`${options.databasePath}-wal`)
          ? statSync(`${options.databasePath}-wal`).size
          : 0;

      const walGaps24h = wals.filter(
        (r) => r.walFrames?.gap === true && nowMs - Date.parse(r.startedAt) <= DAY_MS,
      ).length;

      const bytesUsed = all
        .filter((r) => r.status !== 'expired')
        .reduce((sum, r) => sum + (r.sizeBytes ?? 0), 0);

      const nextRunAt = toIso(nextFullSlotStartMs(nowMs, options.relayId));

      const out: BackupStatusOutput = {
        ...(latestVerified?.verifiedAt !== undefined ? { lastVerifiedAt: latestVerified.verifiedAt } : {}),
        ...(latestDrill?.drillAt !== undefined ? { lastDrillAt: latestDrill.drillAt } : {}),
        rpoEstimateMs,
        rpoTargetMs: FULL_SNAPSHOT_INTERVAL_MS,
        walLagMs,
        walBytes,
        walGaps24h,
        bytesUsed,
        nextRunAt,
      };
      return ok(out);
    },
  });

  return {
    commands: [runCmd, verifyCmd],
    queries: [listQuery, getStatusQuery],
    events: [platformBackupCompletedEvent, platformBackupFailedEvent],
    isRunInFlight: () => runInFlight,
  };
}
