// Pure, dependency-free CTR-PRV-001 retention, deletion, legal-hold, backup-restore, export,
// and PRV-2 geoprivacy distance-bucketing contract helpers (S3-07, CR-13, S4-01, CR-19),
// plus the F10.S01.M02 RetentionPolicy, RetentionPurgePort, sweep, and LegalHold runtime module.
import {
  appError,
  boundedString,
  defineCommand,
  defineQuery,
  err,
  ok,
  uuidv7String,
  z,
  type Actor,
  type AnyDefinition,
  type AppError,
  type CommandContext,
  type QueryContext,
  type ReadRepo,
  type ReadScope,
  type Result,
} from '@classrup/kernel';
import type { PrivacyClass } from '../../security_boundaries/model/index.ts';
import {
  CONFIGURABLE_RETENTION_CLASSES,
  LEGAL_HOLD_APPROVAL_DEADLINE_MS,
  LEGAL_HOLD_REASON_CODES,
  LEGAL_HOLD_RELEASE_DEADLINE_MS,
  LEGAL_HOLD_REVIEW_INITIAL_MS,
  LEGAL_HOLD_REVIEW_REPEAT_MS,
  LEGAL_HOLD_STATUSES,
  LEGAL_HOLD_SUBJECT_KINDS,
  PROFILE_CODE_RE,
  RETENTION_CLASS_BOUNDS,
  RETENTION_CLOCK_JUMP_THRESHOLD_MS,
  RETENTION_MAX_BATCH_SIZE,
  RETENTION_MAX_PER_RUN,
  RETENTION_MODULE,
  RETENTION_POLICY_SOURCES,
  RETENTION_SCOPE_KINDS,
  RETENTION_SWEEP_INTERVAL_MS,
  clampRetentionDuration,
  configurableRetentionClassSchema,
  isLooserRetentionChange,
  isValidHoldReference,
  legalHoldMachine,
  legalHoldPlacedEvent,
  legalHoldRecordSchema,
  legalHoldReleasedEvent,
  legalHoldRepo,
  legalHoldSubjectSchema,
  profileRefSchema,
  retentionClockStateRepo,
  retentionClockStateSchema,
  retentionErrors,
  retentionPolicyRecordSchema,
  retentionPolicyRepo,
  retentionPolicySourceSchema,
  retentionPurgedEvent,
  retentionRunKindSummarySchema,
  retentionRunRecordSchema,
  retentionRunRepo,
  retentionScopeKindSchema,
  stricterRetentionDuration,
  type ConfigurableRetentionClass,
  type KeyLinkagePort,
  type LegalHoldReasonCode,
  type LegalHoldRecord,
  type LegalHoldStatus,
  type LegalHoldSubject,
  type LegalHoldSubjectKind,
  type RetentionClassBounds,
  type RetentionClockState,
  type RetentionKindSpec,
  type RetentionPolicyRecord,
  type RetentionPolicySource,
  type RetentionProfileRef,
  type RetentionPurgePort,
  type RetentionPurgeQuery,
  type RetentionPurgeResult,
  type RetentionPurgeSubjectQuery,
  type RetentionPurgeSubjectResult,
  type RetentionRunKindSummary,
  type RetentionRunRecord,
  type RetentionScopeKind,
} from './model.ts';

export {
  CONFIGURABLE_RETENTION_CLASSES,
  LEGAL_HOLD_APPROVAL_DEADLINE_MS,
  LEGAL_HOLD_REASON_CODES,
  LEGAL_HOLD_RELEASE_DEADLINE_MS,
  LEGAL_HOLD_REVIEW_INITIAL_MS,
  LEGAL_HOLD_REVIEW_REPEAT_MS,
  LEGAL_HOLD_STATUSES,
  LEGAL_HOLD_SUBJECT_KINDS,
  PROFILE_CODE_RE,
  RETENTION_CLASS_BOUNDS,
  RETENTION_CLOCK_JUMP_THRESHOLD_MS,
  RETENTION_MAX_BATCH_SIZE,
  RETENTION_MAX_PER_RUN,
  RETENTION_MODULE,
  RETENTION_POLICY_SOURCES,
  RETENTION_SCOPE_KINDS,
  RETENTION_SWEEP_INTERVAL_MS,
  clampRetentionDuration,
  configurableRetentionClassSchema,
  isLooserRetentionChange,
  isValidHoldReference,
  legalHoldMachine,
  legalHoldPlacedEvent,
  legalHoldRecordSchema,
  legalHoldReleasedEvent,
  legalHoldRepo,
  legalHoldSubjectSchema,
  profileRefSchema,
  retentionClockStateRepo,
  retentionClockStateSchema,
  retentionErrors,
  retentionPolicyRecordSchema,
  retentionPolicyRepo,
  retentionPolicySourceSchema,
  retentionPurgedEvent,
  retentionRunKindSummarySchema,
  retentionRunRecordSchema,
  retentionRunRepo,
  retentionScopeKindSchema,
  stricterRetentionDuration,
  type ConfigurableRetentionClass,
  type KeyLinkagePort,
  type LegalHoldReasonCode,
  type LegalHoldRecord,
  type LegalHoldStatus,
  type LegalHoldSubject,
  type LegalHoldSubjectKind,
  type RetentionClassBounds,
  type RetentionClockState,
  type RetentionKindSpec,
  type RetentionPolicyRecord,
  type RetentionPolicySource,
  type RetentionProfileRef,
  type RetentionPurgePort,
  type RetentionPurgeQuery,
  type RetentionPurgeResult,
  type RetentionPurgeSubjectQuery,
  type RetentionPurgeSubjectResult,
  type RetentionRunKindSummary,
  type RetentionRunRecord,
  type RetentionScopeKind,
};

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

// ------------------------------------------------------------------ F10.S01.M02 Runtime Module

export interface RetentionPurgeRegistration {
  readonly spec: RetentionKindSpec;
  readonly port: RetentionPurgePort;
}

export interface RetentionPurgeRegistry {
  register(port: RetentionPurgePort): Result<void, AppError>;
  get(kind: string): RetentionPurgeRegistration | undefined;
  list(scopeKind?: RetentionScopeKind): readonly RetentionPurgeRegistration[];
}

const validation = (path: string, code: string): AppError =>
  appError('VALIDATION_FAILED', { fields: [{ path, code }] });

/** Discovers and validates RetentionPurgePort registrations (duplicate rejection, V15, V18). */
export function createRetentionPurgeRegistry(initialPorts: readonly RetentionPurgePort[] = []): RetentionPurgeRegistry {
  const byKind = new Map<string, RetentionPurgeRegistration>();

  const register = (port: RetentionPurgePort): Result<void, AppError> => {
    const specs = port.kinds();
    for (const spec of specs) {
      if (!spec.kind || !spec.anchorField) {
        return err(validation('kind', 'INVALID_KIND_SPEC'));
      }
      if (byKind.has(spec.kind)) {
        return err(validation('kind', 'DUPLICATE_RETENTION_KIND'));
      }
      // V15: RET-SIGNAL record kind requirements
      if (spec.class === 'RET-SIGNAL' && !spec.rollup) {
        if (spec.anchorField !== 'expiresAt' || spec.createdField !== 'createdAt' || !spec.rollupKind) {
          return err(validation('kind', 'INVALID_SIGNAL_SPEC'));
        }
      }
      // V18: anchorOffsetDays requires 1..365 and a createdField
      if (spec.anchorOffsetDays !== undefined) {
        if (!Number.isInteger(spec.anchorOffsetDays) || spec.anchorOffsetDays < 1 || spec.anchorOffsetDays > 365 || !spec.createdField) {
          return err(validation('anchorOffsetDays', 'INVALID_ANCHOR_OFFSET'));
        }
      }
    }
    for (const spec of specs) {
      byKind.set(spec.kind, { spec, port });
    }
    return ok(undefined);
  };

  for (const port of initialPorts) {
    const res = register(port);
    if (!res.ok) throw new Error(`retention registry initialization failed: ${res.error.code}`);
  }

  return {
    register,
    get: (kind) => byKind.get(kind),
    list: (scopeKind) =>
      [...byKind.values()]
        .filter((entry) => (scopeKind === 'vault' ? entry.spec.relayOnly !== true : true))
        .sort((a, b) => (a.spec.kind < b.spec.kind ? -1 : a.spec.kind > b.spec.kind ? 1 : 0)),
  };
}

export interface LegalHoldCheckResult {
  readonly held: boolean;
  readonly holdId?: string;
}

function collectAll<T, K extends string>(repo: ReadRepo<T, K>, where?: Partial<Readonly<Record<K, string>>>): { id: string; revision: number; data: T }[] {
  const out: { id: string; revision: number; data: T }[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = repo.query({ ...(where ? { where } : {}), limit: 200, ...(cursor ? { cursor } : {}) });
    if (!page.ok) break;
    out.push(...page.value.items);
    if (!page.value.nextCursor) break;
    cursor = page.value.nextCursor;
  }
  return out;
}

/**
 * Fail-closed check whether a subject is currently under an active or release_requested legal hold on a relay.
 * Exported so F10.S01.M04 (mod_delete) and relay purge paths can share the exact same check.
 */
export function isSubjectHeld(
  tx: ReadScope,
  relayId: string,
  subject: LegalHoldSubject,
): LegalHoldCheckResult {
  try {
    const repo = tx.repo(legalHoldRepo);
    const rows = collectAll(repo, { subjectKey: `${relayId}\u0001${subject.kind}\u0001${subject.ref}` });
    const active = rows.find((r) => r.data.status === 'active' || r.data.status === 'release_requested');
    if (active) {
      return { held: true, holdId: active.id };
    }
    return { held: false };
  } catch {
    // Fail closed: if hold state cannot be read, treat subject as held so nothing is prematurely purged.
    return { held: true };
  }
}

export interface RetentionModuleOptions {
  /** Relay ID for relay-scope commands and legal holds (defaults to ctx.tenantId when omitted). */
  readonly relayId?: string;
  /** Registry of module RetentionPurgePorts to invoke during privacy.retention.run. */
  readonly purgeRegistry?: RetentionPurgeRegistry;
  /** KeyLinkagePort (N11) for checking whether two operator DIDs are linked (fails closed on error). */
  readonly keyLinkage?: KeyLinkagePort;
  /** Optional dynamic role lookup for operators/admins on this relay (defaults to ctx.actor.roles & stored requester roles). */
  readonly rolesFor?: (did: string, relayId: string) => readonly string[] | Promise<readonly string[]>;
  /** Optional provider for the latest relay-signed receipt timestamp (ms) for vault clock-jump detection (V13). */
  readonly latestRelayReceiptMs?: (scopeId: string) => number | undefined;
}

function actorDidOf(actor: Actor): string | undefined {
  return actor.kind === 'anonymous' ? undefined : actor.id;
}

function hasOperatorOrAdmin(roles: readonly string[]): boolean {
  return roles.includes('operator') || roles.includes('admin');
}

function hasAdmin(roles: readonly string[]): boolean {
  return roles.includes('admin');
}

async function resolveRoles(
  actor: Actor,
  relayId: string,
  options: RetentionModuleOptions,
): Promise<readonly string[]> {
  if (actor.kind === 'anonymous') return [];
  if (options.rolesFor) {
    try {
      return await options.rolesFor(actor.id, relayId);
    } catch {
      return [];
    }
  }
  return actor.roles;
}

async function resolveStoredRoles(
  did: string,
  fallbackRoles: readonly string[] | undefined,
  relayId: string,
  options: RetentionModuleOptions,
): Promise<readonly string[]> {
  if (options.rolesFor) {
    try {
      return await options.rolesFor(did, relayId);
    } catch {
      return [];
    }
  }
  return fallbackRoles ?? [];
}

async function areDidsLinkedFailClosed(
  didA: string,
  didB: string,
  keyLinkage: KeyLinkagePort | undefined,
): Promise<boolean> {
  if (didA === didB) return true;
  if (!keyLinkage) return false;
  try {
    return (await keyLinkage.linked(didA, didB)) === true;
  } catch {
    // V11: unreadable linkage fails closed as self-approval
    return true;
  }
}

function defaultPolicyRecord(
  scopeKind: RetentionScopeKind,
  scopeId: string,
  cls: ConfigurableRetentionClass,
  nowIso: string,
): RetentionPolicyRecord {
  return {
    id: `01900000-0000-7000-8000-00000000000${CONFIGURABLE_RETENTION_CLASSES.indexOf(cls) + 1}`,
    scopeKind,
    scopeId,
    class: cls,
    durationDays: RETENTION_CLASS_BOUNDS[cls].defaultDays,
    source: 'default',
    effectiveFrom: nowIso,
    revision: 1,
  };
}

/** Transitions expired requested holds to lapsed and expired release requests back to active. */
export function sweepExpiredLegalHolds(
  ctx: Pick<CommandContext, 'tx' | 'clock'>,
): Result<{ readonly lapsed: number; readonly releaseExpired: number }, AppError> {
  const nowMs = ctx.clock.now();
  const repo = ctx.tx.repo(legalHoldRepo);
  let lapsed = 0;
  let releaseExpired = 0;

  for (const row of collectAll(repo, { status: 'requested' })) {
    if (nowMs > Date.parse(row.data.approvalDeadline)) {
      const next = legalHoldMachine.next(row.data.status, 'lapse');
      if (!next.ok) return next;
      const saved = repo.put(
        row.id,
        { ...row.data, status: next.value, revision: row.revision + 1 },
        { expectedRevision: row.revision },
      );
      if (!saved.ok) return saved;
      lapsed += 1;
    }
  }

  for (const row of collectAll(repo, { status: 'release_requested' })) {
    if (row.data.releaseDeadline && nowMs > Date.parse(row.data.releaseDeadline)) {
      const next = legalHoldMachine.next(row.data.status, 'expire_release');
      if (!next.ok) return next;
      const { releaseRequestedBy: _rb, releaseRequestedByRoles: _rr, releaseRequestedAt: _ra, releaseDeadline: _rd, ...rest } = row.data;
      const saved = repo.put(
        row.id,
        { ...rest, status: next.value, revision: row.revision + 1 },
        { expectedRevision: row.revision },
      );
      if (!saved.ok) return saved;
      releaseExpired += 1;
    }
  }

  return ok({ lapsed, releaseExpired });
}

/** All F10.S01.M02 commands and queries. */
export function retentionDefinitions(options: RetentionModuleOptions = {}) {
  const relayIdOf = (tenantId: string): string => options.relayId ?? tenantId;

  const setPolicy = defineCommand({
    name: 'privacy.retention_policy.set',
    module: 'F10.S01.M02',
    capability: 'privacy.retention_policy.set',
    surface: 'both',
    idempotent: true,
    input: z.strictObject({
      scopeKind: retentionScopeKindSchema,
      scopeId: z.string().min(1).max(128),
      class: configurableRetentionClassSchema,
      durationDays: z.int(),
      source: retentionPolicySourceSchema,
      profileRef: profileRefSchema.optional(),
      profileVersion: z.int().min(1).optional(),
      fallback: z.boolean().optional(),
      effectiveFrom: z.string().max(32).optional(),
      expectedRevision: z.int().min(0).optional(),
    }),
    handler(ctx, input) {
      // V16: RET-SIGNAL cannot be modified in any scope or source
      if (input.class === 'RET-SIGNAL') {
        return err(appError('FORBIDDEN', { params: { class: 'RET-SIGNAL', reason: 'signal_retention_fixed' } }));
      }

      // V01: durationDays must be inside class bounds
      const bounds = RETENTION_CLASS_BOUNDS[input.class];
      if (input.durationDays < bounds.minDays || input.durationDays > bounds.maxDays) {
        return err(validation('durationDays', 'OUT_OF_CLASS_BOUNDS'));
      }

      const repo = ctx.tx.repo(retentionPolicyRepo);
      const existing = collectAll(repo, {
        scopeClass: `${input.scopeKind}\u0001${input.scopeId}\u0001${input.class}`,
      })[0];

      // V02: user overrides in a vault may only shorten SHORT, STANDARD, or EVIDENCE within bounds, never AUDIT or EPHEMERAL
      if (input.scopeKind === 'vault' && input.source === 'user') {
        if (input.class === 'RET-AUDIT' || input.class === 'RET-EPHEMERAL') {
          return err(appError('FORBIDDEN', { params: { class: input.class, reason: 'user_cannot_modify_class' } }));
        }
        const baselineDays = existing?.data.durationDays ?? bounds.defaultDays;
        if (input.durationDays > baselineDays) {
          return err(appError('FORBIDDEN', { params: { class: input.class, reason: 'user_may_only_shorten' } }));
        }
      }

      if (input.expectedRevision !== undefined) {
        const currentRev = existing?.revision ?? 0;
        if (currentRev !== input.expectedRevision) {
          return err(appError('CONFLICT_REVISION', { params: { currentRevision: currentRev } }));
        }
      }

      const nowMs = ctx.clock.now();
      const nowIso = new Date(nowMs).toISOString();
      const claimedEffectiveMs =
        input.effectiveFrom !== undefined && !Number.isNaN(Date.parse(input.effectiveFrom))
          ? Date.parse(input.effectiveFrom)
          : nowMs;
      const effectiveFrom = new Date(claimedEffectiveMs).toISOString();

      // Looser vs Stricter merge tracking (F18.S01.M01 merge table / V17)
      let priorDurationDays = existing?.data.priorDurationDays;
      let looserFrom = existing?.data.looserFrom;
      const prevDays = existing?.data.durationDays ?? bounds.defaultDays;
      if (isLooserRetentionChange(input.class, prevDays, input.durationDays)) {
        priorDurationDays =
          priorDurationDays !== undefined
            ? stricterRetentionDuration(input.class, prevDays, priorDurationDays)
            : prevDays;
        looserFrom = new Date(Math.max(claimedEffectiveMs, nowMs)).toISOString();
      }

      const policyId = existing?.id ?? ctx.ids.next();
      const nextRevision = (existing?.revision ?? 0) + 1;

      const record: RetentionPolicyRecord = {
        id: policyId,
        scopeKind: input.scopeKind,
        scopeId: input.scopeId,
        class: input.class,
        durationDays: input.durationDays,
        source: input.source,
        ...(input.profileRef !== undefined ? { profileRef: input.profileRef } : {}),
        ...(input.profileVersion !== undefined ? { profileVersion: input.profileVersion } : {}),
        ...(input.fallback !== undefined ? { fallback: input.fallback } : {}),
        ...(priorDurationDays !== undefined ? { priorDurationDays } : {}),
        ...(looserFrom !== undefined ? { looserFrom } : {}),
        effectiveFrom,
        revision: nextRevision,
      };

      const saved = repo.put(policyId, record, { expectedRevision: existing?.revision ?? 0 });
      if (!saved.ok) return saved;

      return ok({
        policyId,
        revision: saved.value.revision,
        effectiveFrom,
      });
    },
  });

  const runSweep = defineCommand({
    name: 'privacy.retention.run',
    module: 'F10.S01.M02',
    capability: 'privacy.retention.run',
    surface: 'both',
    idempotent: true,
    input: z.strictObject({
      scopeKind: retentionScopeKindSchema,
      scopeId: z.string().min(1).max(128),
      dryRun: z.boolean().default(false),
      kinds: z.array(z.string().min(1).max(120)).max(256).optional(),
      confirmClockJump: z.boolean().default(false),
    }),
    async handler(ctx, input) {
      const nowMs = ctx.clock.now();
      const startedAt = new Date(nowMs).toISOString();
      const runId = ctx.ids.next();

      // Load clock state for vault forward clock-jump guard (V13)
      const clockKey = `${input.scopeKind}:${input.scopeId}`;
      const clockRepo = ctx.tx.repo(retentionClockStateRepo);
      const clockState = clockRepo.get(clockKey);
      const highWaterMs = clockState?.data.highWaterMs;
      const relayReceiptMs = options.latestRelayReceiptMs?.(input.scopeId) ?? clockState?.data.latestRelayReceiptMs;

      const sinceHighWaterMs = highWaterMs !== undefined ? Math.max(0, nowMs - highWaterMs) : 0;
      const aheadOfRelayReceiptMs = relayReceiptMs !== undefined ? Math.max(0, nowMs - relayReceiptMs) : 0;
      const isClockJump =
        input.scopeKind === 'vault' &&
        (sinceHighWaterMs > RETENTION_CLOCK_JUMP_THRESHOLD_MS ||
          aheadOfRelayReceiptMs > RETENTION_CLOCK_JUMP_THRESHOLD_MS);

      const effectiveDryRun = input.dryRun || (isClockJump && !input.confirmClockJump);

      // Load effective policies for scope
      const policyRepo = ctx.tx.repo(retentionPolicyRepo);
      const storedPolicies = new Map<ConfigurableRetentionClass, RetentionPolicyRecord>();
      for (const row of collectAll(policyRepo, { scopeKey: `${input.scopeKind}\u0001${input.scopeId}` })) {
        storedPolicies.set(row.data.class, row.data);
      }

      const registry = options.purgeRegistry;
      const registered = registry ? registry.list(input.scopeKind) : [];
      const registeredMap = new Map(registered.map((r) => [r.spec.kind, r]));

      const targetKinds =
        input.kinds !== undefined && input.kinds.length > 0
          ? input.kinds
          : registered.map((r) => r.spec.kind);

      const isHeldFn =
        input.scopeKind === 'relay'
          ? (subject: LegalHoldSubject) => isSubjectHeld(ctx.tx, input.scopeId, subject).held
          : undefined;

      const perKind: RetentionRunKindSummary[] = [];
      let totalPurgedThisRun = 0;

      for (const kind of targetKinds) {
        const reg = registeredMap.get(kind);
        if (!reg) {
          perKind.push({
            kind,
            class: 'RET-STANDARD',
            eligible: 0,
            purged: 0,
            rolledUp: 0,
            skipped: 1,
            skippedFutureAnchor: 0,
          });
          continue;
        }

        const { spec, port } = reg;
        const policy = storedPolicies.get(spec.class);
        const durationDays = policy?.durationDays ?? RETENTION_CLASS_BOUNDS[spec.class].defaultDays;
        const remainingBudget = Math.max(0, RETENTION_MAX_PER_RUN - totalPurgedThisRun);
        if (remainingBudget === 0) {
          perKind.push({
            kind: spec.kind,
            class: spec.class,
            eligible: 0,
            purged: 0,
            rolledUp: 0,
            skipped: 1,
            skippedFutureAnchor: 0,
          });
          continue;
        }

        // Build sweep query calls honoring RET-SIGNAL (V15), anchorOffsetDays (V18), and Looser split (V17)
        const calls: RetentionPurgeQuery[] = [];
        const batchLimit = Math.min(RETENTION_MAX_BATCH_SIZE, remainingBudget);

        if (spec.class === 'RET-SIGNAL') {
          if (spec.rollup) {
            calls.push({
              kind: spec.kind,
              olderThan: new Date(nowMs - SIGNAL_MAX_DAYS * DAY_MS).toISOString(),
              limit: batchLimit,
              dryRun: effectiveDryRun,
              ...(isHeldFn ? { isHeld: isHeldFn } : {}),
            });
          } else {
            // Signal records expire at expiresAt (<= now) OR createdAt + 365 days cap
            calls.push({
              kind: spec.kind,
              olderThan: new Date(nowMs).toISOString(),
              capBefore: new Date(nowMs - SIGNAL_MAX_DAYS * DAY_MS).toISOString(),
              limit: batchLimit,
              dryRun: effectiveDryRun,
              ...(isHeldFn ? { isHeld: isHeldFn } : {}),
            });
          }
        } else if (spec.anchorOffsetDays !== undefined) {
          const effectiveOffsetDays = Math.min(spec.anchorOffsetDays, durationDays);
          const olderThan = new Date(nowMs - effectiveOffsetDays * DAY_MS).toISOString();
          if (policy?.looserFrom && policy.priorDurationDays !== undefined) {
            const strictDays = stricterRetentionDuration(spec.class, policy.priorDurationDays, durationDays);
            calls.push({
              kind: spec.kind,
              olderThan,
              capBefore: new Date(nowMs - strictDays * DAY_MS).toISOString(),
              created: { before: policy.looserFrom },
              limit: batchLimit,
              dryRun: effectiveDryRun,
              ...(isHeldFn ? { isHeld: isHeldFn } : {}),
            });
            if (spec.createdField) {
              calls.push({
                kind: spec.kind,
                olderThan,
                capBefore: new Date(nowMs - durationDays * DAY_MS).toISOString(),
                created: { from: policy.looserFrom },
                limit: batchLimit,
                dryRun: effectiveDryRun,
                ...(isHeldFn ? { isHeld: isHeldFn } : {}),
              });
            }
          } else {
            calls.push({
              kind: spec.kind,
              olderThan,
              capBefore: new Date(nowMs - durationDays * DAY_MS).toISOString(),
              limit: batchLimit,
              dryRun: effectiveDryRun,
              ...(isHeldFn ? { isHeld: isHeldFn } : {}),
            });
          }
        } else if (policy?.looserFrom && policy.priorDurationDays !== undefined) {
          const strictDays = stricterRetentionDuration(spec.class, policy.priorDurationDays, durationDays);
          calls.push({
            kind: spec.kind,
            olderThan: new Date(nowMs - strictDays * DAY_MS).toISOString(),
            created: { before: policy.looserFrom },
            limit: batchLimit,
            dryRun: effectiveDryRun,
            ...(isHeldFn ? { isHeld: isHeldFn } : {}),
          });
          if (spec.createdField) {
            calls.push({
              kind: spec.kind,
              olderThan: new Date(nowMs - durationDays * DAY_MS).toISOString(),
              created: { from: policy.looserFrom },
              limit: batchLimit,
              dryRun: effectiveDryRun,
              ...(isHeldFn ? { isHeld: isHeldFn } : {}),
            });
          }
        } else {
          calls.push({
            kind: spec.kind,
            olderThan: new Date(nowMs - durationDays * DAY_MS).toISOString(),
            limit: batchLimit,
            dryRun: effectiveDryRun,
            ...(isHeldFn ? { isHeld: isHeldFn } : {}),
          });
        }

        let eligible = 0;
        let purged = 0;
        let rolledUp = 0;
        let skipped = 0;
        let skippedFutureAnchor = 0;

        try {
          for (const baseQuery of calls) {
            let cursor: string | undefined;
            for (;;) {
              const limit = Math.min(RETENTION_MAX_BATCH_SIZE, Math.max(0, RETENTION_MAX_PER_RUN - totalPurgedThisRun));
              if (limit === 0) break;
              const res = await port.purge({
                ...baseQuery,
                limit,
                ...(cursor !== undefined ? { cursor } : {}),
              });
              eligible += res.eligible ?? res.purged + res.skippedHeld;
              purged += res.purged;
              rolledUp += res.rolledUp;
              skipped += res.skippedHeld;
              skippedFutureAnchor += res.skippedFutureAnchor ?? 0;
              totalPurgedThisRun += res.purged;
              if (!res.nextCursor) break;
              cursor = res.nextCursor;
            }
          }
        } catch {
          return err(appError('DEPENDENCY_UNAVAILABLE', { params: { kind: spec.kind } }));
        }

        const summary: RetentionRunKindSummary = {
          kind: spec.kind,
          class: spec.class,
          eligible,
          purged: effectiveDryRun ? 0 : purged,
          rolledUp: effectiveDryRun ? 0 : rolledUp,
          skipped,
          skippedFutureAnchor,
        };
        perKind.push(summary);

        if (!effectiveDryRun) {
          ctx.emit(retentionPurgedEvent, {
            aggregate: { type: 'privacy.retention_run', id: runId },
            revision: 1,
            payload: {
              runId,
              scopeKind: input.scopeKind,
              recordKind: spec.kind,
              class: spec.class,
              count: summary.purged,
              rolledUp: summary.rolledUp,
            },
          });
        }
      }

      if (isClockJump && !input.dryRun && !input.confirmClockJump) {
        return err(
          retentionErrors.make('PRIVACY_RETENTION_CLOCK_JUMP', {
            params: {
              sinceHighWaterMs,
              aheadOfRelayReceiptMs,
              perKind,
            },
          }),
        );
      }

      const completedAt = new Date(ctx.clock.now()).toISOString();

      if (!effectiveDryRun) {
        // Persist run record and advance high-water clock (never move backward!)
        const runSaved = ctx.tx.repo(retentionRunRepo).put(
          runId,
          {
            runId,
            scopeKind: input.scopeKind,
            scopeId: input.scopeId,
            dryRun: false,
            perKind,
            startedAt,
            completedAt,
          },
          { expectedRevision: 0 },
        );
        if (!runSaved.ok) return runSaved;

        const nextHighWater = highWaterMs !== undefined ? Math.max(highWaterMs, nowMs) : nowMs;
        const clockSaved = clockRepo.put(
          clockKey,
          {
            scopeKind: input.scopeKind,
            scopeId: input.scopeId,
            highWaterMs: nextHighWater,
            ...(relayReceiptMs !== undefined ? { latestRelayReceiptMs: relayReceiptMs } : {}),
            lastRunAt: startedAt,
          },
          { expectedRevision: clockState?.revision ?? 0 },
        );
        if (!clockSaved.ok) return clockSaved;
      }

      return ok({
        runId,
        dryRun: effectiveDryRun,
        ...(isClockJump ? { clockJump: { sinceHighWaterMs, aheadOfRelayReceiptMs } } : {}),
        perKind,
        startedAt,
        completedAt,
      });
    },
  });

  const requestHold = defineCommand({
    name: 'privacy.legal_hold.request',
    module: 'F10.S01.M02',
    capability: 'privacy.legal_hold.request',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      subject: legalHoldSubjectSchema,
      reasonCode: z.enum(LEGAL_HOLD_REASON_CODES),
      reference: z.string().min(1).max(200),
    }),
    async handler(ctx, input) {
      const relayId = relayIdOf(ctx.tenantId);
      const actorDid = actorDidOf(ctx.actor);
      const roles = await resolveRoles(ctx.actor, relayId, options);
      // V04: hold requester must hold operator or admin role on this relay
      if (!actorDid || !hasOperatorOrAdmin(roles)) {
        return err(appError('FORBIDDEN', { params: { reason: 'operator_or_admin_required' } }));
      }
      // V07: reference <= 100 code points and contains no email or phone pattern
      if (!isValidHoldReference(input.reference)) {
        return err(validation('reference', 'INVALID_OR_PERSONAL_DATA'));
      }

      // Auto-lapse any expired requested holds first so they don't block a fresh request
      const swept = sweepExpiredLegalHolds(ctx);
      if (!swept.ok) return swept;

      const repo = ctx.tx.repo(legalHoldRepo);
      const activeKey = `${relayId}\u0001${input.subject.kind}\u0001${input.subject.ref}`;
      const existing = collectAll(repo, { activeSubject: activeKey })[0];
      // V08: at most one active, requested, or release_requested hold per subject on a relay
      if (existing) {
        return err(retentionErrors.make('PRIVACY_HOLD_EXISTS', { params: { holdId: existing.id } }));
      }

      const holdId = ctx.ids.next();
      const nowMs = ctx.clock.now();
      const requestedAt = new Date(nowMs).toISOString();
      const approvalDeadline = new Date(nowMs + LEGAL_HOLD_APPROVAL_DEADLINE_MS).toISOString();

      const record: LegalHoldRecord = {
        id: holdId,
        relayId,
        subject: input.subject,
        reasonCode: input.reasonCode,
        reference: input.reference,
        requestedBy: actorDid,
        requestedByRoles: [...roles],
        status: 'requested',
        requestedAt,
        approvalDeadline,
        revision: 1,
      };

      const saved = repo.put(holdId, record, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      return ok({
        holdId,
        status: 'requested' as const,
        approvalDeadline,
      });
    },
  });

  const approveHold = defineCommand({
    name: 'privacy.legal_hold.approve',
    module: 'F10.S01.M02',
    capability: 'privacy.legal_hold.approve',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      holdId: uuidv7String(),
      expectedRevision: z.int().min(1),
    }),
    async handler(ctx, input) {
      const relayId = relayIdOf(ctx.tenantId);
      const actorDid = actorDidOf(ctx.actor);
      const approverRoles = await resolveRoles(ctx.actor, relayId, options);
      if (!actorDid || !hasOperatorOrAdmin(approverRoles)) {
        return err(appError('FORBIDDEN', { params: { reason: 'operator_or_admin_required' } }));
      }

      const repo = ctx.tx.repo(legalHoldRepo);
      const existing = repo.get(input.holdId);
      if (!existing) return err(appError('NOT_FOUND'));
      if (existing.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: existing.revision } }));
      }

      const nowMs = ctx.clock.now();
      // V06: hold must be approved before approvalDeadline
      if (existing.data.status === 'requested' && nowMs > Date.parse(existing.data.approvalDeadline)) {
        return err(appError('EXPIRED', { params: { approvalDeadline: existing.data.approvalDeadline } }));
      }

      const nextStatus = legalHoldMachine.next(existing.data.status, 'approve');
      if (!nextStatus.ok) return nextStatus;

      // V05 & V11: approver differs from requester and is not linked by key linkage (fail closed!)
      if (await areDidsLinkedFailClosed(existing.data.requestedBy, actorDid, options.keyLinkage)) {
        return err(retentionErrors.make('PRIVACY_HOLD_SELF_APPROVAL', { params: { holdId: existing.id } }));
      }

      // V10: both hold operator/admin and at least one member of the pair holds admin
      const requesterRoles = await resolveStoredRoles(
        existing.data.requestedBy,
        existing.data.requestedByRoles,
        relayId,
        options,
      );
      if (!hasOperatorOrAdmin(requesterRoles)) {
        return err(appError('FORBIDDEN', { params: { reason: 'requester_role_revoked' } }));
      }
      if (!hasAdmin(requesterRoles) && !hasAdmin(approverRoles)) {
        return err(appError('FORBIDDEN', { params: { reason: 'admin_required_in_pair' } }));
      }

      const activeSince = new Date(nowMs).toISOString();
      const reviewDueAt = new Date(nowMs + LEGAL_HOLD_REVIEW_INITIAL_MS).toISOString();
      const nextRevision = existing.revision + 1;

      const updated: LegalHoldRecord = {
        ...existing.data,
        status: nextStatus.value,
        approvedBy: actorDid,
        activeSince,
        reviewDueAt,
        revision: nextRevision,
      };
      const saved = repo.put(existing.id, updated, { expectedRevision: existing.revision });
      if (!saved.ok) return saved;

      ctx.emit(legalHoldPlacedEvent, {
        aggregate: { type: 'privacy.legal_hold', id: existing.id },
        revision: saved.value.revision,
        payload: {
          holdId: existing.id,
          relayId: existing.data.relayId,
          subjectKind: existing.data.subject.kind,
          subjectRef: existing.data.subject.ref,
          reasonCode: existing.data.reasonCode,
        },
      });

      return ok({
        holdId: existing.id,
        revision: saved.value.revision,
        status: 'active' as const,
        reviewDueAt,
      });
    },
  });

  const rejectHold = defineCommand({
    name: 'privacy.legal_hold.reject',
    module: 'F10.S01.M02',
    capability: 'privacy.legal_hold.approve',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      holdId: uuidv7String(),
      expectedRevision: z.int().min(1),
      note: boundedString({ max: 500 }).optional(),
    }),
    async handler(ctx, input) {
      const relayId = relayIdOf(ctx.tenantId);
      const actorDid = actorDidOf(ctx.actor);
      const roles = await resolveRoles(ctx.actor, relayId, options);
      if (!actorDid || !hasOperatorOrAdmin(roles)) {
        return err(appError('FORBIDDEN', { params: { reason: 'operator_or_admin_required' } }));
      }

      const repo = ctx.tx.repo(legalHoldRepo);
      const existing = repo.get(input.holdId);
      if (!existing) return err(appError('NOT_FOUND'));
      if (existing.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: existing.revision } }));
      }

      const nextStatus = legalHoldMachine.next(existing.data.status, 'reject');
      if (!nextStatus.ok) return nextStatus;

      if (await areDidsLinkedFailClosed(existing.data.requestedBy, actorDid, options.keyLinkage)) {
        return err(appError('FORBIDDEN', { params: { reason: 'second_operator_required' } }));
      }

      const nextRevision = existing.revision + 1;
      const updated: LegalHoldRecord = {
        ...existing.data,
        status: nextStatus.value,
        rejectedBy: actorDid,
        ...(input.note !== undefined ? { rejectNote: input.note } : {}),
        revision: nextRevision,
      };
      const saved = repo.put(existing.id, updated, { expectedRevision: existing.revision });
      if (!saved.ok) return saved;

      return ok({
        holdId: existing.id,
        revision: saved.value.revision,
        status: 'rejected' as const,
      });
    },
  });

  const releaseRequest = defineCommand({
    name: 'privacy.legal_hold.release_request',
    module: 'F10.S01.M02',
    capability: 'privacy.legal_hold.release_request',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      holdId: uuidv7String(),
      expectedRevision: z.int().min(1),
    }),
    async handler(ctx, input) {
      const relayId = relayIdOf(ctx.tenantId);
      const actorDid = actorDidOf(ctx.actor);
      const roles = await resolveRoles(ctx.actor, relayId, options);
      if (!actorDid || !hasOperatorOrAdmin(roles)) {
        return err(appError('FORBIDDEN', { params: { reason: 'operator_or_admin_required' } }));
      }

      const repo = ctx.tx.repo(legalHoldRepo);
      const existing = repo.get(input.holdId);
      if (!existing) return err(appError('NOT_FOUND'));
      if (existing.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: existing.revision } }));
      }

      const nextStatus = legalHoldMachine.next(existing.data.status, 'request_release');
      if (!nextStatus.ok) return nextStatus;

      const nowMs = ctx.clock.now();
      const releaseRequestedAt = new Date(nowMs).toISOString();
      const releaseDeadline = new Date(nowMs + LEGAL_HOLD_RELEASE_DEADLINE_MS).toISOString();
      const nextRevision = existing.revision + 1;

      const updated: LegalHoldRecord = {
        ...existing.data,
        status: nextStatus.value,
        releaseRequestedBy: actorDid,
        releaseRequestedByRoles: [...roles],
        releaseRequestedAt,
        releaseDeadline,
        revision: nextRevision,
      };
      const saved = repo.put(existing.id, updated, { expectedRevision: existing.revision });
      if (!saved.ok) return saved;

      return ok({
        holdId: existing.id,
        revision: saved.value.revision,
        status: 'release_requested' as const,
        releaseDeadline,
      });
    },
  });

  const releaseApprove = defineCommand({
    name: 'privacy.legal_hold.release_approve',
    module: 'F10.S01.M02',
    capability: 'privacy.legal_hold.release_approve',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      holdId: uuidv7String(),
      expectedRevision: z.int().min(1),
      approve: z.boolean(),
    }),
    async handler(
      ctx,
      input,
    ): Promise<Result<{ readonly holdId: string; readonly revision: number; readonly status: 'active' | 'released' }, AppError>> {
      const relayId = relayIdOf(ctx.tenantId);
      const actorDid = actorDidOf(ctx.actor);
      const approverRoles = await resolveRoles(ctx.actor, relayId, options);
      if (!actorDid || !hasOperatorOrAdmin(approverRoles)) {
        return err(appError('FORBIDDEN', { params: { reason: 'operator_or_admin_required' } }));
      }

      const repo = ctx.tx.repo(legalHoldRepo);
      const existing = repo.get(input.holdId);
      if (!existing) return err(appError('NOT_FOUND'));
      if (existing.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: existing.revision } }));
      }

      const transitionEvent = input.approve ? 'approve_release' : 'decline_release';
      const nextStatus = legalHoldMachine.next(existing.data.status, transitionEvent);
      if (!nextStatus.ok) return nextStatus;

      const releaseRequester = existing.data.releaseRequestedBy;
      if (!releaseRequester) {
        return err(appError('CONFLICT_STATE', { params: { reason: 'missing_release_requester' } }));
      }

      const nowMs = ctx.clock.now();
      if (existing.data.releaseDeadline && nowMs > Date.parse(existing.data.releaseDeadline)) {
        // Release deadline passed: hold continues in active state
        const { releaseRequestedBy: _rb, releaseRequestedByRoles: _rr, releaseRequestedAt: _ra, releaseDeadline: _rd, ...rest } = existing.data;
        const reset = repo.put(
          existing.id,
          { ...rest, status: 'active', revision: existing.revision + 1 },
          { expectedRevision: existing.revision },
        );
        if (!reset.ok) return reset;
        return ok({
          holdId: existing.id,
          revision: reset.value.revision,
          status: 'active' as const,
        });
      }

      // V05 & V11: releaser must differ from release requester and not be linked (fail closed!)
      if (await areDidsLinkedFailClosed(releaseRequester, actorDid, options.keyLinkage)) {
        return err(retentionErrors.make('PRIVACY_HOLD_SELF_APPROVAL', { params: { holdId: existing.id } }));
      }

      if (input.approve) {
        // V10: both hold operator/admin and at least one holds admin
        const requesterRoles = await resolveStoredRoles(
          releaseRequester,
          existing.data.releaseRequestedByRoles,
          relayId,
          options,
        );
        if (!hasOperatorOrAdmin(requesterRoles)) {
          return err(appError('FORBIDDEN', { params: { reason: 'release_requester_role_revoked' } }));
        }
        if (!hasAdmin(requesterRoles) && !hasAdmin(approverRoles)) {
          return err(appError('FORBIDDEN', { params: { reason: 'admin_required_in_pair' } }));
        }

        const releasedAt = new Date(nowMs).toISOString();
        const updated: LegalHoldRecord = {
          ...existing.data,
          status: 'released',
          releasedBy: actorDid,
          releasedAt,
          revision: existing.revision + 1,
        };
        const saved = repo.put(existing.id, updated, { expectedRevision: existing.revision });
        if (!saved.ok) return saved;

        ctx.emit(legalHoldReleasedEvent, {
          aggregate: { type: 'privacy.legal_hold', id: existing.id },
          revision: saved.value.revision,
          payload: {
            holdId: existing.id,
            relayId: existing.data.relayId,
            subjectKind: existing.data.subject.kind,
            subjectRef: existing.data.subject.ref,
          },
        });

        return ok({
          holdId: existing.id,
          revision: saved.value.revision,
          status: 'released' as const,
        });
      }

      // Declined release: return to active
      const { releaseRequestedBy: _rb, releaseRequestedByRoles: _rr, releaseRequestedAt: _ra, releaseDeadline: _rd, ...rest } = existing.data;
      const updated: LegalHoldRecord = {
        ...rest,
        status: 'active',
        revision: existing.revision + 1,
      };
      const saved = repo.put(existing.id, updated, { expectedRevision: existing.revision });
      if (!saved.ok) return saved;

      return ok({
        holdId: existing.id,
        revision: saved.value.revision,
        status: 'active' as const,
      });
    },
  });

  const listPolicies = defineQuery({
    name: 'privacy.retention_policy.list',
    module: 'F10.S01.M02',
    capability: 'privacy.retention_policy.read',
    surface: 'both',
    input: z.strictObject({
      scopeKind: retentionScopeKindSchema,
      scopeId: z.string().min(1).max(128),
    }),
    handler(ctx: QueryContext, input) {
      const nowMs = ctx.clock.now();
      const nowIso = new Date(nowMs).toISOString();
      const stored = new Map<ConfigurableRetentionClass, RetentionPolicyRecord>();
      for (const row of collectAll(ctx.tx.repo(retentionPolicyRepo), {
        scopeKey: `${input.scopeKind}\u0001${input.scopeId}`,
      })) {
        stored.set(row.data.class, { ...row.data, revision: row.revision });
      }

      const items: RetentionPolicyRecord[] = CONFIGURABLE_RETENTION_CLASSES.map(
        (cls) => stored.get(cls) ?? defaultPolicyRecord(input.scopeKind, input.scopeId, cls, nowIso),
      );

      const clockState = ctx.tx.repo(retentionClockStateRepo).get(`${input.scopeKind}:${input.scopeId}`);
      const lastRunMs = clockState?.data.lastRunAt ? Date.parse(clockState.data.lastRunAt) : nowMs;
      const nextSweepAt = new Date(lastRunMs + RETENTION_SWEEP_INTERVAL_MS).toISOString();

      return ok({ items, nextSweepAt });
    },
  });

  const checkHold = defineQuery({
    name: 'privacy.legal_hold.check',
    module: 'F10.S01.M02',
    capability: 'privacy.legal_hold.check',
    surface: 'relay',
    input: z.strictObject({
      subject: legalHoldSubjectSchema,
    }),
    handler(ctx: QueryContext, input) {
      const relayId = relayIdOf(ctx.tenantId);
      return ok(isSubjectHeld(ctx.tx, relayId, input.subject));
    },
  });

  const listHolds = defineQuery({
    name: 'privacy.legal_hold.list',
    module: 'F10.S01.M02',
    capability: 'privacy.legal_hold.read',
    surface: 'relay',
    input: z.strictObject({
      status: z.enum(LEGAL_HOLD_STATUSES).optional(),
      cursor: z.string().max(500).optional(),
      limit: z.int().min(1).max(50).default(50),
    }),
    handler(ctx: QueryContext, input) {
      const page = ctx.tx.repo(legalHoldRepo).query({
        ...(input.status !== undefined ? { where: { status: input.status } } : {}),
        limit: input.limit,
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
      });
      if (!page.ok) return page;
      return ok({
        items: page.value.items.map((item) => ({ ...item.data, revision: item.revision })),
        ...(page.value.nextCursor !== undefined ? { nextCursor: page.value.nextCursor } : {}),
      });
    },
  });

  const all: readonly AnyDefinition[] = [
    setPolicy,
    runSweep,
    requestHold,
    approveHold,
    rejectHold,
    releaseRequest,
    releaseApprove,
    listPolicies,
    checkHold,
    listHolds,
  ];

  return {
    setPolicy,
    runSweep,
    requestHold,
    approveHold,
    rejectHold,
    releaseRequest,
    releaseApprove,
    listPolicies,
    checkHold,
    listHolds,
    all,
  };
}
