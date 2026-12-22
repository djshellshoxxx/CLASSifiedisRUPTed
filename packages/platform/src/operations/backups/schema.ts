// F15.S03.M02 Relay backups: policy constants, error codes and the BackupRecord shape (CTR-IOX-001 IOX-3, IOX-7).
// Pure policy core. No SQLite, no filesystem, no network and no key material live here; the runtime pieces
// (node:sqlite backup(), WAL copying, AES-GCM, fsync) sit behind the ports in guard.ts, retention.ts and drill.ts.
import { defineErrors, isUuidV7, strictObject, timestamp, z } from '@classrup/kernel';

export const BACKUP_MODULE_ID = 'F15.S03.M02';
export const BACKUP_RECORD_SCHEMA_ID = 'classrup.platform.backup_record/v1';

/** Stable codes of PS-120 (commands_queries_events.errors). Only the codes with a pure-logic trigger are raised here. */
export const backupErrors = defineErrors({
  PLATFORM_BACKUP_CONFIG_INVALID: { status: 500, retryable: false },
  PLATFORM_BACKUP_NO_SPACE: { status: 507, retryable: false },
  PLATFORM_BACKUP_DECRYPT_FAILED: { status: 422, retryable: false },
  PLATFORM_BACKUP_VERIFY_FAILED: { status: 422, retryable: false },
  PLATFORM_BACKUP_WAL_GAP: { status: 409, retryable: false },
  PLATFORM_BACKUP_MANIFEST_INVALID: { status: 422, retryable: false },
});

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

// ---------------------------------------------------------------------------------------------- cadence (IOX-3)

/** Full snapshot every 6 h (timeouts: 21600000 ms). */
export const FULL_SNAPSHOT_INTERVAL_MS = 6 * HOUR_MS;
/** A failed snapshot is retried once after 5 minutes, then at the next 6 h slot. */
export const FULL_RETRY_DELAY_MS = 5 * MINUTE_MS;
/** WAL archive run every 5 minutes. */
export const WAL_ARCHIVE_INTERVAL_MS = 5 * MINUTE_MS;
/** An archive run and checkpoint are forced when the WAL reaches 64 MiB. */
export const WAL_FORCE_BYTES = 64 * 1024 * 1024;
export const WAL_SIZE_CHECK_INTERVAL_MS = 10_000;
/** A gap-triggered full snapshot starts only if none started in the last 30 min (V11). */
export const GAP_SNAPSHOT_MIN_INTERVAL_MS = 30 * MINUTE_MS;
/** Manual run rate: at most 1 per 10 minutes (V08). */
export const MANUAL_RUN_MIN_INTERVAL_MS = 10 * MINUTE_MS;
/** A run exceeding 30 minutes is aborted as failed. */
export const RUN_TIMEOUT_MS = 30 * MINUTE_MS;
/** Alert when no verified snapshot exists in the last 7 h. */
export const VERIFIED_ALERT_AGE_MS = 7 * HOUR_MS;
/** classrup_platform_backup_wal_lag_ms alert threshold. */
export const WAL_LAG_ALERT_MS = 15 * MINUTE_MS;
/** Free space in the backup directory must be at least 2 x the database size (V02). */
export const FREE_SPACE_FACTOR = 2;

// ---------------------------------------------------------------------------------------------- retention (IOX-3, PS-120-07.R02)

/** 8 six-hourly, 30 daily and 12 monthly full snapshots. */
export const KEEP_SIX_HOURLY = 8;
export const KEEP_DAILY = 30;
export const KEEP_MONTHLY = 12;
/** Tier retention windows used for failed, completed-unverified, WAL and ledger records. */
export const TIER_RETENTION_MS = Object.freeze({
  six_hourly: 48 * HOUR_MS,
  daily: 30 * DAY_MS,
  /** 366 days: the maximum snapshot age that the 546-day ledger retention is derived from. */
  monthly: 366 * DAY_MS,
  wal: 7 * DAY_MS,
  /** 366 days maximum snapshot age plus 180 days. */
  ledger: 546 * DAY_MS,
} as const);

// ---------------------------------------------------------------------------------------------- restore drill (IOX-3)

/** Quarterly cadence: a drill is due 13 weeks after the previous one. */
export const DRILL_CADENCE_MS = 91 * DAY_MS;
/** classrup_platform_backup_last_restore_drill_age_days alert at 100 days; acceptance: a drill at least every 100 days. */
export const DRILL_ALERT_AGE_MS = 100 * DAY_MS;
/** RTO of 4 h evidenced by drills. */
export const RTO_MS = 4 * HOUR_MS;

// ---------------------------------------------------------------------------------------------- encryption geometry

export const CHUNK_BYTES = 1_048_576;
export const GCM_TAG_BYTES = 16;
export const SALT_BYTES = 32;
export const ENCRYPTION_ALGORITHM = 'AES-256-GCM';

// ---------------------------------------------------------------------------------------------- record

export const BACKUP_KINDS = ['full', 'wal', 'outbox_archive', 'tombstone_ledger'] as const;
export type BackupKind = (typeof BACKUP_KINDS)[number];
export const BACKUP_TIERS = ['six_hourly', 'daily', 'monthly', 'wal', 'archive', 'ledger'] as const;
export type BackupTier = (typeof BACKUP_TIERS)[number];
export const BACKUP_STATUSES = ['running', 'completed', 'verified', 'failed', 'expired'] as const;
export type BackupStatus = (typeof BACKUP_STATUSES)[number];

const HEX16 = /^[0-9a-f]{16}$/;
const HEX64 = /^[0-9a-f]{64}$/;
export const isKeyFingerprint = (v: unknown): v is string => typeof v === 'string' && HEX16.test(v);
export const isArtifactChecksum = (v: unknown): v is string => typeof v === 'string' && HEX64.test(v);

const uuidV7String = () => z.string().refine((v): boolean => isUuidV7(v), { params: { code: 'INVALID_UUIDV7' } });
const backupSaltSchema = () =>
  z.string().refine((v) => /^[A-Za-z0-9_-]{43}$/.test(v), { params: { code: 'INVALID_SALT' } });
const walPositionSchema = strictObject({ salt1: z.int().min(0), salt2: z.int().min(0), mxFrame: z.int().min(0) });

/**
 * classrup.platform.backup_record/v1 (domain_schema). Strict: a key, passphrase or any other unknown field is rejected, so a
 * record can never carry key material (PS-120-01.R01). `keyFingerprint` is the first 16 hex of SHA-256(backup key).
 */
export const backupRecordSchema = strictObject({
  id: uuidV7String(),
  kind: z.enum(BACKUP_KINDS),
  tier: z.enum(BACKUP_TIERS),
  status: z.enum(BACKUP_STATUSES),
  startedAt: timestamp(),
  finishedAt: timestamp().optional(),
  consistentAt: timestamp().optional(),
  walPosition: walPositionSchema.optional(),
  walFrames: strictObject({
    salt1: z.int().min(0),
    salt2: z.int().min(0),
    fromFrame: z.int().min(1),
    toFrame: z.int().min(1),
    checkpointedAfter: z.boolean(),
    gap: z.boolean(),
  }).optional(),
  ledgerRange: strictObject({ fromSeq: z.int().min(0), toSeq: z.int().min(0), count: z.int().min(0) }).optional(),
  sizeBytes: z.int().min(0).optional(),
  sha256: z.string().regex(HEX64).optional(),
  plainSha256: z.string().regex(HEX64).optional(),
  schemaVersion: z.string().min(1).max(64),
  eventWatermark: z.string().min(1).max(64).optional(),
  excludedBlobs: z.int().min(0).optional(),
  salt: backupSaltSchema(),
  keyFingerprint: z.string().regex(HEX16),
  prevManifestHash: z.string().regex(HEX64).optional(),
  manifestMac: z.string().min(1).max(128),
  artifactPath: z.string().min(1).max(512),
  verifiedAt: timestamp().optional(),
  drillAt: timestamp().optional(),
  errorCode: z.string().min(1).max(64).optional(),
  expiresAt: timestamp(),
  revision: z.int().min(1),
});
export type BackupRecord = z.output<typeof backupRecordSchema>;
