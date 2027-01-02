// Domain schemas, constants, state machines, signing helpers, repos, and ports
// for F15.S03.M03 (PS-122) Relay Disaster Recovery.
import { existsSync, readdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  defineMachine,
  defineRepo,
  err,
  ok,
  strictObject,
  timestamp,
  uuidv7String,
  z,
  type AppError,
  type Result,
} from '@classrup/kernel';
import type { BackupRecord } from '@classrup/platform/backups';
import {
  canonicalizeBytes,
  decodeBase64url,
  ed25519Sign,
  ed25519VerifyStrict,
  encodeBase64url,
  sha256Base64url,
} from '@classrup/security';
import { platformRecoveryErrors } from './errors.ts';

export const RECOVERY_MODULE_ID = 'F15.S03.M03' as const;
export const RELAY_RESTORE_SCHEMA_ID = 'classrup.platform.relay_restore/v1' as const;
export const RELAY_RESTORE_CONTEXT = 'classrup-relay-restore:v1' as const;

export const MAX_DEADLETTER_REPLAY_BATCH = 500;
export const MAX_REPLAYS_PER_EVENT = 3;
export const MAX_REPLAYS_PER_MINUTE = 500;
export const DEADLETTER_LIST_MAX_LIMIT = 100;
export const DEADLETTER_PURGE_AGE_MS = 30 * 86_400_000;
export const DEADLETTER_REQUEUE_TIMEOUT_MS = 7 * 86_400_000;
export const RECOVERY_RTO_TARGET_MS = 4 * 3_600_000;
export const RECOVERY_RPO_TARGET_MS = 6 * 3_600_000;

export const RESTORE_PHASES = ['planned', 'fetching', 'verifying', 'applying', 'replaying', 'ready', 'aborted'] as const;
export type RestorePhase = (typeof RESTORE_PHASES)[number];

export const DEADLETTER_STATUSES = ['dead_lettered', 'requeued', 'delivered', 'purged'] as const;
export type DeadLetterStatus = (typeof DEADLETTER_STATUSES)[number];

const TEXT_ENCODER = new TextEncoder();

export const restoreRunMachine = defineMachine<
  RestorePhase,
  'fetch' | 'verify' | 'apply' | 'replay' | 'finish' | 'abort'
>({
  initial: 'planned',
  terminal: ['ready', 'aborted'],
  transitions: [
    { from: 'planned', on: 'fetch', to: 'fetching' },
    { from: 'fetching', on: 'verify', to: 'verifying' },
    { from: 'verifying', on: 'apply', to: 'applying' },
    { from: 'applying', on: 'replay', to: 'replaying' },
    { from: 'replaying', on: 'finish', to: 'ready' },
    { from: 'planned', on: 'abort', to: 'aborted' },
    { from: 'fetching', on: 'abort', to: 'aborted' },
    { from: 'verifying', on: 'abort', to: 'aborted' },
    { from: 'applying', on: 'abort', to: 'aborted' },
    { from: 'replaying', on: 'abort', to: 'aborted' },
  ],
});

export const deadLetterMachine = defineMachine<
  DeadLetterStatus,
  'requeue' | 'deliver' | 'fail_requeue' | 'purge'
>({
  initial: 'dead_lettered',
  terminal: ['delivered', 'purged'],
  transitions: [
    { from: 'dead_lettered', on: 'requeue', to: 'requeued' },
    { from: 'requeued', on: 'deliver', to: 'delivered' },
    { from: 'requeued', on: 'fail_requeue', to: 'dead_lettered' },
    { from: 'dead_lettered', on: 'purge', to: 'purged' },
  ],
});

export const deadLetterRecordSchema = strictObject({
  eventId: z.string().min(1).max(128),
  type: z.string().min(1).max(128),
  consumer: z.string().min(1).max(128),
  errorCode: z.string().min(1).max(64),
  attempts: z.int().min(0),
  replayCount: z.int().min(0),
  lastReplayedAt: timestamp().optional(),
  deadLetteredAt: timestamp(),
  status: z.enum(DEADLETTER_STATUSES),
});

export type DeadLetterRecord = z.output<typeof deadLetterRecordSchema>;

export const recoveryMetaSchema = strictObject({
  id: z.string().min(1).max(128),
  replayTimestamps: z.array(z.int().min(0)).max(2000).optional(),
  restorePointStale: z.boolean().optional(),
  lastBackupCompletedAt: timestamp().optional(),
  lastBackupFailedAt: timestamp().optional(),
  lastConsistentAt: timestamp().optional(),
});

export const deadLetterRepo = defineRepo({
  type: 'relay.dead_letter',
  schema: deadLetterRecordSchema,
  indexes: {
    consumer: (r) => r.consumer,
    errorCode: (r) => r.errorCode,
    status: (r) => r.status,
    deadLetteredAt: (r) => r.deadLetteredAt,
  },
});

export const recoveryMetaRepo = defineRepo({
  type: 'relay.recovery_meta',
  schema: recoveryMetaSchema,
  indexes: {},
});

/** Public metadata-only view of a dead letter — NEVER exposes event payloads (T05, T07). */
export interface DeadLetterListItem {
  readonly eventId: string;
  readonly type: string;
  readonly consumer: string;
  readonly errorCode: string;
  readonly attempts: number;
  readonly replayCount: number;
  readonly lastReplayedAt?: string;
  readonly deadLetteredAt: string;
}

export const restoreAnnouncementPayloadSchema = strictObject({
  schema: z.literal(RELAY_RESTORE_SCHEMA_ID).optional(),
  relayId: z.string().min(1).max(128),
  keyId: z.string().min(1).max(160),
  restoredTo: timestamp(),
  lostWindow: strictObject({
    from: timestamp(),
    to: timestamp(),
  }),
  lastReceiptSeq: z.int().min(0),
  epoch: z.int().min(0),
  announcedAt: timestamp(),
  predecessorRelayId: z.string().min(1).max(128).optional(),
  sig: z.string().min(1).max(128),
});

export type SignedRestoreAnnouncement = z.output<typeof restoreAnnouncementPayloadSchema>;

function restoreContextBytes(body: Omit<SignedRestoreAnnouncement, 'sig'>): Uint8Array {
  const payload = {
    relayId: body.relayId,
    keyId: body.keyId,
    restoredTo: body.restoredTo,
    lostWindow: body.lostWindow,
    lastReceiptSeq: body.lastReceiptSeq,
    epoch: body.epoch,
    announcedAt: body.announcedAt,
    ...(body.predecessorRelayId !== undefined ? { predecessorRelayId: body.predecessorRelayId } : {}),
  };
  const prefix = TEXT_ENCODER.encode(`${RELAY_RESTORE_CONTEXT}\n`);
  const canonical = canonicalizeBytes(payload);
  const out = new Uint8Array(prefix.length + canonical.length);
  out.set(prefix, 0);
  out.set(canonical, prefix.length);
  return out;
}

export function signRestoreAnnouncement(
  body: Omit<SignedRestoreAnnouncement, 'sig'>,
  signBytes: (bytes: Uint8Array) => Uint8Array,
): { readonly announcement: SignedRestoreAnnouncement; readonly cid: string } {
  const sig = encodeBase64url(signBytes(restoreContextBytes(body)));
  const announcement: SignedRestoreAnnouncement = {
    schema: RELAY_RESTORE_SCHEMA_ID,
    ...body,
    sig,
  };
  const cid = `sha256-${sha256Base64url(canonicalizeBytes(announcement))}`;
  return { announcement, cid };
}

export function signRestoreAnnouncementWithKey(
  body: Omit<SignedRestoreAnnouncement, 'sig'>,
  privateKey: Uint8Array,
): { readonly announcement: SignedRestoreAnnouncement; readonly cid: string } {
  return signRestoreAnnouncement(body, (bytes) => ed25519Sign(bytes, privateKey));
}

export function verifyRestoreAnnouncement(
  announcement: SignedRestoreAnnouncement,
  publicKey: Uint8Array,
): boolean {
  try {
    const { sig, ...body } = announcement;
    return ed25519VerifyStrict(decodeBase64url(sig, 64), restoreContextBytes(body), publicKey);
  } catch {
    return false;
  }
}

/** Validates restore target directory per V01: empty, not live RELAY_DATA_DIR, and on a different volume when live exists. */
export function validateRestoreTarget(params: {
  readonly targetDir: string;
  readonly liveDataDir: string;
  readonly requireDistinctVolume?: boolean;
}): Result<void, AppError> {
  const target = resolve(params.targetDir);
  const live = resolve(params.liveDataDir);
  if (target === live || target.startsWith(`${live}/`) || live.startsWith(`${target}/`)) {
    return err(
      platformRecoveryErrors.make('PLATFORM_RECOVERY_TARGET_INVALID', {
        params: { reason: 'target_overlaps_live_data_dir' },
      }),
    );
  }
  if (!existsSync(target)) {
    return err(
      platformRecoveryErrors.make('PLATFORM_RECOVERY_TARGET_INVALID', {
        params: { reason: 'target_does_not_exist' },
      }),
    );
  }
  const st = statSync(target);
  if (!st.isDirectory()) {
    return err(
      platformRecoveryErrors.make('PLATFORM_RECOVERY_TARGET_INVALID', {
        params: { reason: 'target_not_directory' },
      }),
    );
  }
  if (readdirSync(target).length > 0) {
    return err(
      platformRecoveryErrors.make('PLATFORM_RECOVERY_TARGET_INVALID', {
        params: { reason: 'target_not_empty' },
      }),
    );
  }
  if (params.requireDistinctVolume === true && existsSync(live)) {
    const liveSt = statSync(live);
    if (liveSt.dev === st.dev) {
      return err(
        platformRecoveryErrors.make('PLATFORM_RECOVERY_TARGET_INVALID', {
          params: { reason: 'target_on_live_volume' },
        }),
      );
    }
  }
  return ok(undefined);
}

/** Optional AuctionHostPort registered by F04 to freeze auctions with activity in the lost window. */
export interface AuctionHostPort {
  freezeInLostWindow(window: { readonly from: string; readonly to: string }): Promise<number> | number;
}

/** Optional catalog port supplying BackupRecords and manifest authentication checks (V10). */
export interface RecoveryBackupCatalogPort {
  listBackups(): readonly BackupRecord[];
  /** Returns true iff manifest MAC verifies and links into the relay's chain (F15.S03.M02 V10). */
  verifyManifest?(record: BackupRecord): boolean;
}

export interface RestoreReport {
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly baseBackupId: string;
  readonly walSegments: readonly string[];
  readonly reachedTimestamp: string;
  readonly eventsReplayed: number;
  readonly lostEvents: number;
  readonly excludedConsumers: readonly string[];
  readonly excludedBlobs: number;
  readonly tombstonesApplied: number;
  readonly ledgerBackupId: string | null;
  readonly checks: {
    readonly manifests: 'pass' | 'fail';
    readonly integrity: 'pass' | 'fail';
    readonly ledger: 'pass' | 'fail';
  };
  readonly rpoAchievedMs: number;
  readonly lostWindow: { readonly from: string; readonly to: string };
  readonly announcementCid: string;
  readonly receiptEpoch: number;
  readonly frozenAuctions: number;
  readonly newIdentity: boolean;
  readonly predecessorRelayId?: string;
  readonly rtoElapsedMs: number;
}

// Command & query input schemas
export const deadLetterReplayInputSchema = strictObject({
  eventIds: z.array(z.string().min(1).max(128)).max(1000).optional(),
  filter: strictObject({
    consumer: z.string().min(1).max(128).optional(),
    errorCode: z.string().min(1).max(64).optional(),
    olderThanMs: z.int().min(0).optional(),
  }).optional(),
  limit: z.int().min(1).max(1000).optional(),
  dryRun: z.boolean().optional(),
});
export type DeadLetterReplayInput = z.output<typeof deadLetterReplayInputSchema>;

export const deadLetterListInputSchema = strictObject({
  consumer: z.string().min(1).max(128).optional(),
  errorCode: z.string().min(1).max(64).optional(),
  cursor: z.string().min(1).max(256).optional(),
  limit: z.int().min(1).max(DEADLETTER_LIST_MAX_LIMIT).optional(),
});
export type DeadLetterListInput = z.output<typeof deadLetterListInputSchema>;

export const recoveryGetPlanInputSchema = strictObject({
  at: timestamp().optional(),
});
export type RecoveryGetPlanInput = z.output<typeof recoveryGetPlanInputSchema>;

// Outputs
export interface DeadLetterReplayOutput {
  readonly replayId: string;
  readonly requeued: number;
  readonly skipped: number;
  readonly refused: readonly { readonly eventId: string; readonly code: string }[];
}

export interface DeadLetterListOutput {
  readonly items: readonly DeadLetterListItem[];
  readonly nextCursor?: string;
}

export interface RecoveryPlanOutput {
  readonly baseBackupId: string;
  readonly baseConsistentAt: string;
  readonly walSegments: number;
  readonly archiveSegments: number;
  readonly ledgerBackupId: string | null;
  readonly reachableTimestamp: string;
  readonly dataLossWindowMs: number;
  readonly rtoEstimateMs: number;
  readonly warnings: readonly string[];
}

export interface DeadLetterReplayedEventPayload {
  readonly replayId: string;
  readonly requeued: number;
  readonly skipped: number;
  readonly refused: number;
  readonly operatorActorId: string;
  readonly replayedAt: string;
}

export interface ConsumerRegistration {
  readonly name: string;
  readonly enabled: boolean;
  /** External side-effect consumers (push, email) are excluded from restore re-delivery (V11). */
  readonly externalSideEffects?: boolean;
}
