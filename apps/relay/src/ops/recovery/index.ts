// Commands, queries, events, subscribers, and runtime bundle for F15.S03.M03 (PS-122) Relay Disaster Recovery.
// Every defineCommand / defineQuery places literal `name` and `module: 'F15.S03.M03'` at the top
// within the first 800 characters for static recognition by tools/status/status.mjs.
import {
  defineCommand,
  defineEvent,
  defineQuery,
  defineSubscriber,
  ok,
  z,
} from '@classrup/kernel';
import { platformBackupCompletedEvent, platformBackupFailedEvent } from '../backups/commands.ts';
import { platformRecoveryErrors, type PlatformRecoveryErrorCode } from './errors.ts';
import {
  createRecoveryService,
  type RecoveryService,
  type RecoveryServiceOptions,
} from './service.ts';
import {
  DEADLETTER_LIST_MAX_LIMIT,
  DEADLETTER_PURGE_AGE_MS,
  DEADLETTER_REQUEUE_TIMEOUT_MS,
  DEADLETTER_STATUSES,
  MAX_DEADLETTER_REPLAY_BATCH,
  MAX_REPLAYS_PER_EVENT,
  MAX_REPLAYS_PER_MINUTE,
  RECOVERY_MODULE_ID,
  RECOVERY_RPO_TARGET_MS,
  RECOVERY_RTO_TARGET_MS,
  RELAY_RESTORE_CONTEXT,
  RELAY_RESTORE_SCHEMA_ID,
  RESTORE_PHASES,
  deadLetterListInputSchema,
  deadLetterMachine,
  deadLetterRecordSchema,
  deadLetterReplayInputSchema,
  deadLetterRepo,
  recoveryGetPlanInputSchema,
  recoveryMetaRepo,
  recoveryMetaSchema,
  restoreAnnouncementPayloadSchema,
  restoreRunMachine,
  signRestoreAnnouncement,
  signRestoreAnnouncementWithKey,
  validateRestoreTarget,
  verifyRestoreAnnouncement,
  type AuctionHostPort,
  type ConsumerRegistration,
  type DeadLetterListInput,
  type DeadLetterListItem,
  type DeadLetterListOutput,
  type DeadLetterRecord,
  type DeadLetterReplayInput,
  type DeadLetterReplayOutput,
  type DeadLetterReplayedEventPayload,
  type DeadLetterStatus,
  type RecoveryBackupCatalogPort,
  type RecoveryGetPlanInput,
  type RecoveryPlanOutput,
  type RestorePhase,
  type RestoreReport,
  type SignedRestoreAnnouncement,
} from './types.ts';

export {
  platformRecoveryErrors,
  type PlatformRecoveryErrorCode,
  createRecoveryService,
  type RecoveryService,
  type RecoveryServiceOptions,
  DEADLETTER_LIST_MAX_LIMIT,
  DEADLETTER_PURGE_AGE_MS,
  DEADLETTER_REQUEUE_TIMEOUT_MS,
  DEADLETTER_STATUSES,
  MAX_DEADLETTER_REPLAY_BATCH,
  MAX_REPLAYS_PER_EVENT,
  MAX_REPLAYS_PER_MINUTE,
  RECOVERY_MODULE_ID,
  RECOVERY_RPO_TARGET_MS,
  RECOVERY_RTO_TARGET_MS,
  RELAY_RESTORE_CONTEXT,
  RELAY_RESTORE_SCHEMA_ID,
  RESTORE_PHASES,
  deadLetterListInputSchema,
  deadLetterMachine,
  deadLetterRecordSchema,
  deadLetterReplayInputSchema,
  deadLetterRepo,
  recoveryGetPlanInputSchema,
  recoveryMetaRepo,
  recoveryMetaSchema,
  restoreAnnouncementPayloadSchema,
  restoreRunMachine,
  signRestoreAnnouncement,
  signRestoreAnnouncementWithKey,
  validateRestoreTarget,
  verifyRestoreAnnouncement,
  type AuctionHostPort,
  type ConsumerRegistration,
  type DeadLetterListInput,
  type DeadLetterListItem,
  type DeadLetterListOutput,
  type DeadLetterRecord,
  type DeadLetterReplayInput,
  type DeadLetterReplayOutput,
  type DeadLetterReplayedEventPayload,
  type DeadLetterStatus,
  type RecoveryBackupCatalogPort,
  type RecoveryGetPlanInput,
  type RecoveryPlanOutput,
  type RestorePhase,
  type RestoreReport,
  type SignedRestoreAnnouncement,
};

export const deadLetterReplayedEventSchema = z.strictObject({
  replayId: z.string().min(1).max(128),
  requeued: z.int().min(0),
  skipped: z.int().min(0),
  refused: z.int().min(0),
  operatorActorId: z.string().min(1).max(256),
  replayedAt: z.string().min(10).max(64),
});

export const platformDeadLetterReplayedEvent = defineEvent(
  'platform.deadletter.replayed',
  1,
  'P1',
  deadLetterReplayedEventSchema,
);

export interface RecoveryBundle {
  readonly service: RecoveryService;
  readonly commands: readonly [ReturnType<typeof defineCommand>];
  readonly queries: readonly [
    ReturnType<typeof defineQuery>,
    ReturnType<typeof defineQuery>,
  ];
  readonly events: readonly [typeof platformDeadLetterReplayedEvent];
  readonly subscribers: readonly [
    ReturnType<typeof defineSubscriber>,
    ReturnType<typeof defineSubscriber>,
  ];
}

export function createRecoveryBundle(options: RecoveryServiceOptions = {}): RecoveryBundle {
  const service = createRecoveryService(options);

  const replayCmd = defineCommand({
    name: 'platform.deadletter.replay',
    module: 'F15.S03.M03',
    capability: 'platform.deadletter.replay',
    input: deadLetterReplayInputSchema,
    idempotent: false,
    surface: 'relay',
    handler: async (ctx, input) => {
      const res = service.replayDeadLetters(ctx.tx, ctx.actor, input);
      if (!res.ok) return res;
      if (res.value.replayedEvent) {
        ctx.emit(platformDeadLetterReplayedEvent, {
          aggregate: { type: 'platform.deadletter_replay', id: res.value.replayedEvent.replayId },
          revision: 1,
          payload: res.value.replayedEvent,
        });
      }
      return ok(res.value.data);
    },
  });

  const listQuery = defineQuery({
    name: 'platform.deadletter.list',
    module: 'F15.S03.M03',
    capability: 'platform.deadletter.read',
    input: deadLetterListInputSchema,
    surface: 'relay',
    handler: async (ctx, input) => service.listDeadLetters(ctx.tx, ctx.actor, input),
  });

  const getPlanQuery = defineQuery({
    name: 'platform.recovery.get_plan',
    module: 'F15.S03.M03',
    capability: 'platform.recovery.read_plan',
    input: recoveryGetPlanInputSchema,
    surface: 'relay',
    handler: async (ctx, input) => service.getRecoveryPlan(ctx.tx, ctx.actor, input),
  });

  const subBackupCompleted = defineSubscriber({
    name: 'platform.recovery_backup_completed',
    module: 'F15.S03.M03',
    events: [platformBackupCompletedEvent],
    handler: async (ctx, envelope) =>
      service.onBackupEvent(ctx.tx, {
        kind: 'completed',
        finishedAt: envelope.payload.finishedAt,
        ...(envelope.payload.consistentAt !== undefined ? { consistentAt: envelope.payload.consistentAt } : {}),
      }),
  });

  const subBackupFailed = defineSubscriber({
    name: 'platform.recovery_backup_failed',
    module: 'F15.S03.M03',
    events: [platformBackupFailedEvent],
    handler: async (ctx, envelope) =>
      service.onBackupEvent(ctx.tx, {
        kind: 'failed',
        failedAt: envelope.payload.failedAt,
      }),
  });

  return {
    service,
    commands: [replayCmd],
    queries: [listQuery, getPlanQuery],
    events: [platformDeadLetterReplayedEvent],
    subscribers: [subBackupCompleted, subBackupFailed],
  };
}
