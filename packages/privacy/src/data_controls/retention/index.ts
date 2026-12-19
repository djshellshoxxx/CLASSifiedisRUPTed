// Pure, dependency-free CTR-PRV-001 retention, deletion, legal-hold, backup-restore, export,
// and PRV-2 geoprivacy distance-bucketing contract helpers (S3-07, CR-13, S4-01, CR-19).
import { appError, err, ok, type AppError, type Result } from '@classrup/kernel';
import type { PrivacyClass } from '../../security_boundaries/model/index.ts';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export const RETENTION_CLASSES = [
  'RET-EPHEMERAL',
  'RET-SHORT',
  'RET-STANDARD',
  'RET-EVIDENCE',
  'RET-AUDIT',
  'RET-LEGAL-HOLD',
  'RET-OWNER-LIVE',
  'RET-SIGNAL',
] as const;

export type RetentionClass = (typeof RETENTION_CLASSES)[number];

export const TOMBSTONE_RETENTION_DAYS = 180;
export const SIGNAL_MAX_DAYS = 365;
export const CHANNEL_WITHDRAWAL_PURGE_HOURS = 24;
export const MIN_SEARCH_RADIUS_KM = 5;

export const DISTANCE_BUCKETS = ['<5 km', '5–10', '10–25', '25–50', '>50 km'] as const;
export type DistanceBucket = (typeof DISTANCE_BUCKETS)[number];

export interface RetentionSpec {
  readonly defaultMs?: number;
  readonly purgeAfterDeleteMs?: number;
  readonly maxMs?: number;
  readonly rollupMs?: number;
  readonly tombstoneDays: number;
  readonly overridesLegalHold?: boolean;
  readonly recordDeletionHistory: boolean;
}

export const RETENTION_POLICY: Readonly<Record<RetentionClass, RetentionSpec>> = Object.freeze({
  'RET-EPHEMERAL': { defaultMs: 24 * HOUR_MS, tombstoneDays: 0, recordDeletionHistory: false },
  'RET-SHORT': { defaultMs: 30 * DAY_MS, tombstoneDays: 0, recordDeletionHistory: true },
  'RET-STANDARD': { purgeAfterDeleteMs: 30 * DAY_MS, tombstoneDays: TOMBSTONE_RETENTION_DAYS, recordDeletionHistory: true },
  'RET-EVIDENCE': { defaultMs: 730 * DAY_MS, tombstoneDays: TOMBSTONE_RETENTION_DAYS, recordDeletionHistory: true },
  'RET-AUDIT': { defaultMs: 365 * DAY_MS, tombstoneDays: 0, recordDeletionHistory: true },
  'RET-LEGAL-HOLD': { tombstoneDays: TOMBSTONE_RETENTION_DAYS, recordDeletionHistory: true },
  'RET-OWNER-LIVE': { tombstoneDays: 0, overridesLegalHold: true, recordDeletionHistory: false },
  'RET-SIGNAL': { maxMs: SIGNAL_MAX_DAYS * DAY_MS, rollupMs: SIGNAL_MAX_DAYS * DAY_MS, tombstoneDays: 0, recordDeletionHistory: true },
});

export interface LegalHoldGrantInput {
  readonly adminDid: string;
  readonly secondApproverDid: string;
  readonly reason: string;
}

/** CTR-PRV-001: RET-LEGAL-HOLD requires an admin plus a distinct second approver and explicit reason. */
export function validateLegalHoldGrant(input: LegalHoldGrantInput): Result<true, AppError> {
  if (!input.adminDid || !input.secondApproverDid || input.adminDid === input.secondApproverDid) {
    return err(appError('FORBIDDEN', { fields: [{ path: 'secondApproverDid', code: 'DUAL_CONTROL_REQUIRED' }] }));
  }
  if (!input.reason || input.reason.trim().length === 0) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'reason', code: 'REQUIRED' }] }));
  }
  return ok(true);
}

export interface DeletionRequest {
  readonly retentionClass: RetentionClass;
  readonly nowMs: number;
  readonly deletedAtMs?: number;
  readonly lastActivityMs?: number;
  readonly legalHoldActive?: boolean;
  readonly federated?: boolean;
  readonly encryptedBlob?: boolean;
  readonly retentionOverrideMs?: number;
}

export interface DeletionDecision {
  readonly action: 'purge' | 'retain' | 'defer_legal_hold';
  readonly contentPurged: boolean;
  readonly tombstoneRequired: boolean;
  readonly tombstoneTtlMs: number;
  readonly recordDeletionHistory: boolean;
  readonly cryptoShred: boolean;
}

/** Pure deletion eligibility evaluator honoring CTR-PRV-001 precedence. */
export function evaluateDeletionEligibility(req: DeletionRequest): DeletionDecision {
  const spec = RETENTION_POLICY[req.retentionClass];

  // BlindMatch RET-OWNER-LIVE takes precedence over legacy deletion, audit, evidence, and legal-hold retention.
  if (req.retentionClass === 'RET-OWNER-LIVE') {
    return {
      action: 'purge',
      contentPurged: true,
      tombstoneRequired: false,
      tombstoneTtlMs: 0,
      recordDeletionHistory: false,
      cryptoShred: false,
    };
  }

  if (req.legalHoldActive === true) {
    return {
      action: 'defer_legal_hold',
      contentPurged: false,
      tombstoneRequired: false,
      tombstoneTtlMs: 0,
      recordDeletionHistory: false,
      cryptoShred: false,
    };
  }

  const overrideMs =
    req.retentionOverrideMs !== undefined && Number.isFinite(req.retentionOverrideMs) && req.retentionOverrideMs >= 0
      ? req.retentionOverrideMs
      : undefined;
  const retentionMs = overrideMs ?? spec.defaultMs;
  if ((req.retentionClass === 'RET-EVIDENCE' || req.retentionClass === 'RET-AUDIT') && retentionMs !== undefined) {
    const anchor = req.lastActivityMs ?? req.deletedAtMs ?? req.nowMs;
    if (req.nowMs < anchor + retentionMs) {
      return {
        action: 'retain',
        contentPurged: false,
        tombstoneRequired: false,
        tombstoneTtlMs: 0,
        recordDeletionHistory: false,
        cryptoShred: false,
      };
    }
  }

  if (req.retentionClass === 'RET-STANDARD' && spec.purgeAfterDeleteMs !== undefined && req.deletedAtMs !== undefined) {
    if (req.nowMs < req.deletedAtMs + spec.purgeAfterDeleteMs) {
      return {
        action: 'retain',
        contentPurged: false,
        tombstoneRequired: false,
        tombstoneTtlMs: 0,
        recordDeletionHistory: false,
        cryptoShred: false,
      };
    }
  }

  const tombstoneRequired = req.federated === true && spec.tombstoneDays > 0;
  return {
    action: 'purge',
    contentPurged: true,
    tombstoneRequired,
    tombstoneTtlMs: tombstoneRequired ? spec.tombstoneDays * DAY_MS : 0,
    recordDeletionHistory: spec.recordDeletionHistory,
    cryptoShred: req.encryptedBlob === true,
  };
}

export type BackupRestoreAction = 'reconcile_delete' | 'restore_as_draft' | 'restore_active';

/** Determines how a restored backup record must be handled against post-backup deletion markers. */
export function resolveBackupRestoreAction(
  record: { readonly recordId: string; readonly retentionClass: RetentionClass; readonly backupCreatedAtMs: number },
  tombstones: ReadonlyMap<string, number>,
): BackupRestoreAction {
  const deletedAt = tombstones.get(record.recordId);
  if (deletedAt !== undefined && deletedAt >= record.backupCreatedAtMs) {
    return 'reconcile_delete';
  }
  if (record.retentionClass === 'RET-OWNER-LIVE') {
    return 'restore_as_draft';
  }
  return 'restore_active';
}

export interface ExportViewerContext {
  readonly isOwner: boolean;
  readonly isParticipant?: boolean;
  readonly legalHoldApproved?: boolean;
}

/** CTR-PRV-001 export eligibility: P4 never exported; P3 owner or approved legal-hold; P2 owner/participant. */
export function canExportRecord(cls: PrivacyClass, viewer: ExportViewerContext): boolean {
  if (cls === 'P4') return false;
  if (cls === 'P3') return viewer.isOwner || viewer.legalHoldApproved === true;
  if (cls === 'P2') return viewer.isOwner || viewer.isParticipant === true;
  return true;
}

/** CTR-PRV-001 PRV-2: public distance buckets computed cell-to-cell. */
export function bucketDistanceKm(km: number): DistanceBucket {
  if (!Number.isFinite(km)) return '>50 km';
  if (km < 5) return '<5 km';
  if (km < 10) return '5–10';
  if (km < 25) return '10–25';
  if (km < 50) return '25–50';
  return '>50 km';
}

/** CTR-PRV-001 PRV-2: enforces minimum 5 km public search radius. */
export function clampSearchRadiusKm(radiusKm: number): number {
  if (!Number.isFinite(radiusKm) || radiusKm < MIN_SEARCH_RADIUS_KM) return MIN_SEARCH_RADIUS_KM;
  return radiusKm;
}
