import { describe, expect, it } from 'vitest';
import {
  CHANNEL_WITHDRAWAL_PURGE_HOURS,
  DISTANCE_BUCKETS,
  MIN_SEARCH_RADIUS_KM,
  RETENTION_CLASSES,
  RETENTION_POLICY,
  SIGNAL_MAX_DAYS,
  TOMBSTONE_RETENTION_DAYS,
  bucketDistanceKm,
  canExportRecord,
  clampSearchRadiusKm,
  evaluateDeletionEligibility,
  resolveBackupRestoreAction,
  validateLegalHoldGrant,
} from './index.ts';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-19T00:00:00.000Z');
const ADMIN = 'did:key:z6MkAdminOne';
const APPROVER = 'did:key:z6MkAdminTwo';

describe('CTR-PRV-001 retention and lifecycle contract (S4-01, CR-19)', () => {
  it('defines all approved retention classes and key policy durations', () => {
    expect([...RETENTION_CLASSES].sort()).toEqual([
      'RET-AUDIT',
      'RET-EPHEMERAL',
      'RET-EVIDENCE',
      'RET-LEGAL-HOLD',
      'RET-OWNER-LIVE',
      'RET-SHORT',
      'RET-SIGNAL',
      'RET-STANDARD',
    ]);
    expect(TOMBSTONE_RETENTION_DAYS).toBe(180);
    expect(SIGNAL_MAX_DAYS).toBe(365);
    expect(CHANNEL_WITHDRAWAL_PURGE_HOURS).toBe(24);
    expect(RETENTION_POLICY['RET-EPHEMERAL'].defaultMs).toBe(24 * 3_600_000);
    expect(RETENTION_POLICY['RET-SHORT'].defaultMs).toBe(30 * DAY);
    expect(RETENTION_POLICY['RET-AUDIT'].defaultMs).toBe(365 * DAY);
    expect(RETENTION_POLICY['RET-EVIDENCE'].defaultMs).toBe(730 * DAY);
    expect(RETENTION_POLICY['RET-SIGNAL'].maxMs).toBe(365 * DAY);
    expect(RETENTION_POLICY['RET-SIGNAL'].rollupMs).toBe(365 * DAY);
  });

  it('requires dual control (admin + distinct second approver) for legal holds', () => {
    expect(validateLegalHoldGrant({ adminDid: ADMIN, secondApproverDid: ADMIN, reason: 'dispute' }).ok).toBe(false);
    expect(validateLegalHoldGrant({ adminDid: ADMIN, secondApproverDid: '', reason: 'dispute' }).ok).toBe(false);
    expect(validateLegalHoldGrant({ adminDid: ADMIN, secondApproverDid: APPROVER, reason: '' }).ok).toBe(false);
    expect(validateLegalHoldGrant({ adminDid: ADMIN, secondApproverDid: APPROVER, reason: 'subpoena-42' }).ok).toBe(true);
  });

  it('legal hold blocks deletion for legacy classes, while RET-OWNER-LIVE erases immediately without tombstone/history', () => {
    const held = evaluateDeletionEligibility({
      retentionClass: 'RET-STANDARD',
      nowMs: NOW,
      deletedAtMs: NOW - 40 * DAY,
      legalHoldActive: true,
      federated: true,
      encryptedBlob: true,
    });
    expect(held).toEqual({
      action: 'defer_legal_hold',
      contentPurged: false,
      tombstoneRequired: false,
      tombstoneTtlMs: 0,
      recordDeletionHistory: false,
      cryptoShred: false,
    });

    const ownerLive = evaluateDeletionEligibility({
      retentionClass: 'RET-OWNER-LIVE',
      nowMs: NOW,
      legalHoldActive: true,
      federated: true,
      encryptedBlob: false,
    });
    expect(ownerLive).toEqual({
      action: 'purge',
      contentPurged: true,
      tombstoneRequired: false,
      tombstoneTtlMs: 0,
      recordDeletionHistory: false,
      cryptoShred: false,
    });
  });

  it('prevents premature purge of RET-EVIDENCE and RET-AUDIT and emits 180-day tombstone + crypto-shred when eligible', () => {
    const premature = evaluateDeletionEligibility({
      retentionClass: 'RET-EVIDENCE',
      nowMs: NOW,
      lastActivityMs: NOW - 300 * DAY,
      federated: false,
      encryptedBlob: true,
    });
    expect(premature.action).toBe('retain');
    expect(premature.contentPurged).toBe(false);

    const eligible = evaluateDeletionEligibility({
      retentionClass: 'RET-STANDARD',
      nowMs: NOW,
      deletedAtMs: NOW - 31 * DAY,
      federated: true,
      encryptedBlob: true,
    });
    expect(eligible).toEqual({
      action: 'purge',
      contentPurged: true,
      tombstoneRequired: true,
      tombstoneTtlMs: 180 * DAY,
      recordDeletionHistory: true,
      cryptoShred: true,
    });
  });

  it('reconciles backup restore against post-backup deletions and downgrades RET-OWNER-LIVE intents to draft', () => {
    const tombstones = new Map<string, number>([['rec-deleted', NOW - 2 * DAY]]);
    expect(resolveBackupRestoreAction({
      recordId: 'rec-deleted',
      retentionClass: 'RET-STANDARD',
      backupCreatedAtMs: NOW - 10 * DAY,
    }, tombstones)).toBe('reconcile_delete');

    expect(resolveBackupRestoreAction({
      recordId: 'rec-live',
      retentionClass: 'RET-STANDARD',
      backupCreatedAtMs: NOW - 10 * DAY,
    }, tombstones)).toBe('restore_active');

    expect(resolveBackupRestoreAction({
      recordId: 'intent-1',
      retentionClass: 'RET-OWNER-LIVE',
      backupCreatedAtMs: NOW - 10 * DAY,
    }, tombstones)).toBe('restore_as_draft');
  });

  it('denies invalid cross-party and P4 exports', () => {
    expect(canExportRecord('P4', { isOwner: true })).toBe(false);
    expect(canExportRecord('P3', { isOwner: false })).toBe(false);
    expect(canExportRecord('P3', { isOwner: false, legalHoldApproved: true })).toBe(true);
    expect(canExportRecord('P3', { isOwner: true })).toBe(true);
    expect(canExportRecord('P2', { isOwner: false, isParticipant: false })).toBe(false);
    expect(canExportRecord('P2', { isOwner: false, isParticipant: true })).toBe(true);
    expect(canExportRecord('P1', { isOwner: false })).toBe(true);
    expect(canExportRecord('P0', { isOwner: false })).toBe(true);
  });
});

describe('CTR-PRV-001 PRV-2 geoprivacy distance bucketing (S3-07, CR-13)', () => {
  it('enforces exact PRV-2 buckets and minimum 5 km search radius', () => {
    expect(DISTANCE_BUCKETS).toEqual(['<5 km', '5–10', '10–25', '25–50', '>50 km']);
    expect(MIN_SEARCH_RADIUS_KM).toBe(5);
    expect(bucketDistanceKm(0)).toBe('<5 km');
    expect(bucketDistanceKm(4.99)).toBe('<5 km');
    expect(bucketDistanceKm(5)).toBe('5–10');
    expect(bucketDistanceKm(9.99)).toBe('5–10');
    expect(bucketDistanceKm(10)).toBe('10–25');
    expect(bucketDistanceKm(25)).toBe('25–50');
    expect(bucketDistanceKm(50.1)).toBe('>50 km');
    expect(bucketDistanceKm(Number.NaN)).toBe('>50 km');
    expect(bucketDistanceKm(Number.POSITIVE_INFINITY)).toBe('>50 km');
    expect(bucketDistanceKm(Number.NEGATIVE_INFINITY)).toBe('>50 km');
    expect(clampSearchRadiusKm(0.5)).toBe(5);
    expect(clampSearchRadiusKm(Number.NaN)).toBe(5);
    expect(clampSearchRadiusKm(-10)).toBe(5);
    expect(clampSearchRadiusKm(12)).toBe(12);
  });

  it('ignores NaN, negative, and non-finite retentionOverrideMs and falls back to default retention', () => {
    for (const badOverride of [Number.NaN, -1, -365 * DAY, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const d = evaluateDeletionEligibility({
        retentionClass: 'RET-AUDIT',
        nowMs: NOW,
        lastActivityMs: NOW - 10 * DAY,
        retentionOverrideMs: badOverride,
      });
      expect(d.action).toBe('retain');
    }
  });
});

