// F10.S01.M02 Retention and legal-hold domain model, schemas, bounds, state machine, errors, events, and repositories.
import {
  boundedString,
  codePointLength,
  decodableDid,
  defineErrors,
  defineEvent,
  defineMachine,
  defineRepo,
  timestamp,
  uuidv7String,
  z,
} from '@classrup/kernel';

export const RETENTION_MODULE = 'F10.S01.M02';

export const CONFIGURABLE_RETENTION_CLASSES = [
  'RET-EPHEMERAL',
  'RET-SHORT',
  'RET-STANDARD',
  'RET-EVIDENCE',
  'RET-AUDIT',
  'RET-SIGNAL',
] as const;

export type ConfigurableRetentionClass = (typeof CONFIGURABLE_RETENTION_CLASSES)[number];

export interface RetentionClassBounds {
  readonly minDays: number;
  readonly maxDays: number;
  readonly defaultDays: number;
}

export const RETENTION_CLASS_BOUNDS: Readonly<Record<ConfigurableRetentionClass, RetentionClassBounds>> = Object.freeze({
  'RET-EPHEMERAL': { minDays: 1, maxDays: 1, defaultDays: 1 },
  'RET-SHORT': { minDays: 7, maxDays: 90, defaultDays: 30 },
  'RET-STANDARD': { minDays: 7, maxDays: 90, defaultDays: 30 },
  'RET-EVIDENCE': { minDays: 365, maxDays: 3650, defaultDays: 730 },
  'RET-AUDIT': { minDays: 180, maxDays: 2555, defaultDays: 365 },
  'RET-SIGNAL': { minDays: 365, maxDays: 365, defaultDays: 365 },
});

export const RETENTION_SCOPE_KINDS = ['vault', 'relay'] as const;
export type RetentionScopeKind = (typeof RETENTION_SCOPE_KINDS)[number];

export const RETENTION_POLICY_SOURCES = ['default', 'jurisdiction', 'user', 'relay_operator'] as const;
export type RetentionPolicySource = (typeof RETENTION_POLICY_SOURCES)[number];

export const LEGAL_HOLD_SUBJECT_KINDS = ['record', 'author', 'mailbox'] as const;
export type LegalHoldSubjectKind = (typeof LEGAL_HOLD_SUBJECT_KINDS)[number];

export const LEGAL_HOLD_REASON_CODES = [
  'court_order',
  'regulatory_request',
  'abuse_investigation',
  'safety_emergency',
] as const;
export type LegalHoldReasonCode = (typeof LEGAL_HOLD_REASON_CODES)[number];

export const LEGAL_HOLD_STATUSES = [
  'requested',
  'active',
  'release_requested',
  'released',
  'rejected',
  'lapsed',
] as const;
export type LegalHoldStatus = (typeof LEGAL_HOLD_STATUSES)[number];

export const LEGAL_HOLD_APPROVAL_DEADLINE_MS = 72 * 3_600_000;
export const LEGAL_HOLD_RELEASE_DEADLINE_MS = 72 * 3_600_000;
export const LEGAL_HOLD_REVIEW_INITIAL_MS = 180 * 86_400_000;
export const LEGAL_HOLD_REVIEW_REPEAT_MS = 30 * 86_400_000;
export const RETENTION_CLOCK_JUMP_THRESHOLD_MS = 24 * 3_600_000;
export const RETENTION_MAX_BATCH_SIZE = 1000;
export const RETENTION_MAX_PER_RUN = 50_000;
export const RETENTION_SWEEP_INTERVAL_MS = 24 * 3_600_000;

export const PROFILE_CODE_RE = /^[a-z0-9_-]{2,40}$/;

const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const PHONE_PATTERN = /(?:\+\d[\d\s\-().]{7,}\d|\(\d{3}\)[\s.-]?\d{3}[\s.-]?\d{4}|\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b|\b\d{10,15}\b)/;

/** V07: hold reference <= 100 code points, non-empty, and contains no email or phone pattern. */
export function isValidHoldReference(reference: string): boolean {
  const trimmed = reference.trim();
  if (trimmed.length === 0) return false;
  if (codePointLength(reference) > 100) return false;
  if (EMAIL_PATTERN.test(reference)) return false;
  if (PHONE_PATTERN.test(reference)) return false;
  return true;
}

/** Clamps a duration into the valid bounds of a configurable retention class (V01 / V17). */
export function clampRetentionDuration(
  cls: ConfigurableRetentionClass,
  days: number,
): { readonly days: number; readonly clamped: boolean } {
  const bounds = RETENTION_CLASS_BOUNDS[cls];
  if (days < bounds.minDays) return { days: bounds.minDays, clamped: true };
  if (days > bounds.maxDays) return { days: bounds.maxDays, clamped: true };
  return { days, clamped: false };
}

/** True when moving from oldDays to newDays is Looser per the F18.S01.M01 merge table. */
export function isLooserRetentionChange(
  cls: ConfigurableRetentionClass,
  oldDays: number,
  newDays: number,
): boolean {
  if (cls === 'RET-EVIDENCE' || cls === 'RET-AUDIT') {
    return newDays < oldDays;
  }
  if (cls === 'RET-STANDARD' || cls === 'RET-SHORT') {
    return newDays > oldDays;
  }
  return false;
}

/** Returns the stricter of two durations for a class. */
export function stricterRetentionDuration(
  cls: ConfigurableRetentionClass,
  a: number,
  b: number,
): number {
  if (cls === 'RET-EVIDENCE' || cls === 'RET-AUDIT') {
    return Math.max(a, b);
  }
  return Math.min(a, b);
}

export const retentionErrors = defineErrors({
  PRIVACY_HOLD_SELF_APPROVAL: { status: 403, retryable: false },
  PRIVACY_HOLD_EXISTS: { status: 409, retryable: false },
  PRIVACY_RETENTION_CLOCK_JUMP: { status: 409, retryable: false },
});

export const configurableRetentionClassSchema = z.enum(CONFIGURABLE_RETENTION_CLASSES);
export const retentionScopeKindSchema = z.enum(RETENTION_SCOPE_KINDS);
export const retentionPolicySourceSchema = z.enum(RETENTION_POLICY_SOURCES);

export const profileRefSchema = z.strictObject({
  publisherId: decodableDid(),
  code: z.string().regex(PROFILE_CODE_RE),
});

export type RetentionProfileRef = z.output<typeof profileRefSchema>;

export const retentionPolicyRecordSchema = z.strictObject({
  id: uuidv7String(),
  scopeKind: retentionScopeKindSchema,
  scopeId: z.string().min(1).max(128),
  class: configurableRetentionClassSchema,
  durationDays: z.int().min(1).max(3650),
  source: retentionPolicySourceSchema,
  profileRef: profileRefSchema.optional(),
  profileVersion: z.int().min(1).optional(),
  fallback: z.boolean().optional(),
  priorDurationDays: z.int().min(1).max(3650).optional(),
  looserFrom: timestamp().optional(),
  effectiveFrom: timestamp(),
  revision: z.int().min(1),
});

export type RetentionPolicyRecord = z.output<typeof retentionPolicyRecordSchema>;

export const legalHoldSubjectSchema = z.strictObject({
  kind: z.enum(LEGAL_HOLD_SUBJECT_KINDS),
  ref: z.string().min(1).max(256),
});

export type LegalHoldSubject = z.output<typeof legalHoldSubjectSchema>;

export const legalHoldRecordSchema = z.strictObject({
  id: uuidv7String(),
  relayId: z.string().min(1).max(128),
  subject: legalHoldSubjectSchema,
  reasonCode: z.enum(LEGAL_HOLD_REASON_CODES),
  reference: boundedString({ min: 1, max: 100 }),
  requestedBy: z.string().min(1).max(128),
  requestedByRoles: z.array(z.string().min(1).max(32)).max(16).optional(),
  approvedBy: z.string().min(1).max(128).optional(),
  rejectedBy: z.string().min(1).max(128).optional(),
  rejectNote: boundedString({ max: 500 }).optional(),
  releaseRequestedBy: z.string().min(1).max(128).optional(),
  releaseRequestedByRoles: z.array(z.string().min(1).max(32)).max(16).optional(),
  releaseRequestedAt: timestamp().optional(),
  releaseDeadline: timestamp().optional(),
  releasedBy: z.string().min(1).max(128).optional(),
  status: z.enum(LEGAL_HOLD_STATUSES),
  requestedAt: timestamp(),
  approvalDeadline: timestamp(),
  activeSince: timestamp().optional(),
  reviewDueAt: timestamp().optional(),
  releasedAt: timestamp().optional(),
  revision: z.int().min(1),
});

export type LegalHoldRecord = z.output<typeof legalHoldRecordSchema>;

export const retentionRunKindSummarySchema = z.strictObject({
  kind: z.string().min(1).max(120),
  class: configurableRetentionClassSchema,
  eligible: z.int().min(0),
  purged: z.int().min(0),
  rolledUp: z.int().min(0),
  skipped: z.int().min(0),
  skippedFutureAnchor: z.int().min(0),
});

export type RetentionRunKindSummary = z.output<typeof retentionRunKindSummarySchema>;

export const retentionRunRecordSchema = z.strictObject({
  runId: uuidv7String(),
  scopeKind: retentionScopeKindSchema,
  scopeId: z.string().min(1).max(128),
  dryRun: z.boolean(),
  perKind: z.array(retentionRunKindSummarySchema).max(256),
  startedAt: timestamp(),
  completedAt: timestamp(),
});

export type RetentionRunRecord = z.output<typeof retentionRunRecordSchema>;

export const retentionClockStateSchema = z.strictObject({
  scopeKind: retentionScopeKindSchema,
  scopeId: z.string().min(1).max(128),
  highWaterMs: z.int().min(0),
  latestRelayReceiptMs: z.int().min(0).optional(),
  lastRunAt: timestamp().optional(),
});

export type RetentionClockState = z.output<typeof retentionClockStateSchema>;

export const legalHoldMachine = defineMachine({
  initial: 'requested',
  terminal: ['released', 'rejected', 'lapsed'],
  transitions: [
    { from: 'requested', to: 'active', on: 'approve' },
    { from: 'requested', to: 'rejected', on: 'reject' },
    { from: 'requested', to: 'lapsed', on: 'lapse' },
    { from: 'active', to: 'release_requested', on: 'request_release' },
    { from: 'release_requested', to: 'released', on: 'approve_release' },
    { from: 'release_requested', to: 'active', on: 'decline_release' },
    { from: 'release_requested', to: 'active', on: 'expire_release' },
  ],
});

export const retentionPurgedEvent = defineEvent(
  'privacy.retention.purged',
  1,
  'P1',
  z.strictObject({
    runId: uuidv7String(),
    scopeKind: retentionScopeKindSchema,
    recordKind: z.string().min(1).max(120),
    class: configurableRetentionClassSchema,
    count: z.int().min(0),
    rolledUp: z.int().min(0),
  }),
);

export const legalHoldPlacedEvent = defineEvent(
  'privacy.legal_hold.placed',
  1,
  'P3',
  z.strictObject({
    holdId: uuidv7String(),
    relayId: z.string().min(1).max(128),
    subjectKind: z.enum(LEGAL_HOLD_SUBJECT_KINDS),
    subjectRef: z.string().min(1).max(256),
    reasonCode: z.enum(LEGAL_HOLD_REASON_CODES),
  }),
);

export const legalHoldReleasedEvent = defineEvent(
  'privacy.legal_hold.released',
  1,
  'P3',
  z.strictObject({
    holdId: uuidv7String(),
    relayId: z.string().min(1).max(128),
    subjectKind: z.enum(LEGAL_HOLD_SUBJECT_KINDS),
    subjectRef: z.string().min(1).max(256),
  }),
);

export const retentionPolicyRepo = defineRepo({
  type: 'privacy.retention_policy',
  schema: retentionPolicyRecordSchema,
  indexes: {
    scopeKey: (d) => `${d.scopeKind}\u0001${d.scopeId}`,
    scopeClass: (d) => `${d.scopeKind}\u0001${d.scopeId}\u0001${d.class}`,
    class: (d) => d.class,
  },
});

export const retentionRunRepo = defineRepo({
  type: 'privacy.retention_run',
  schema: retentionRunRecordSchema,
  indexes: {
    scopeKey: (d) => `${d.scopeKind}\u0001${d.scopeId}`,
    startedAt: (d) => d.startedAt,
  },
});

export const retentionClockStateRepo = defineRepo({
  type: 'privacy.retention_clock_state',
  schema: retentionClockStateSchema,
  indexes: {},
});

export const legalHoldRepo = defineRepo({
  type: 'privacy.legal_hold',
  schema: legalHoldRecordSchema,
  indexes: {
    relayId: (d) => d.relayId,
    subjectKey: (d) => `${d.relayId}\u0001${d.subject.kind}\u0001${d.subject.ref}`,
    status: (d) => d.status,
    activeSubject: (d) =>
      d.status === 'requested' || d.status === 'active' || d.status === 'release_requested'
        ? `${d.relayId}\u0001${d.subject.kind}\u0001${d.subject.ref}`
        : null,
  },
});

// ------------------------------------------------------------------ Ports (N6, N11)

export interface RetentionKindSpec {
  readonly kind: string;
  readonly class: ConfigurableRetentionClass;
  readonly anchorField: string;
  readonly createdField?: string;
  readonly rollupKind?: string;
  readonly rollup?: boolean;
  readonly anchorOffsetDays?: number;
  readonly relayOnly?: boolean;
}

export interface RetentionPurgeQuery {
  readonly kind: string;
  readonly olderThan: string;
  readonly cursor?: string;
  readonly limit?: number;
  readonly dryRun?: boolean;
  readonly created?: { readonly from?: string; readonly before?: string };
  readonly capBefore?: string;
  readonly isHeld?: (subject: LegalHoldSubject) => boolean;
}

export interface RetentionPurgeResult {
  readonly eligible?: number;
  readonly purged: number;
  readonly rolledUp: number;
  readonly skippedHeld: number;
  readonly skippedFutureAnchor?: number;
  readonly nextCursor?: string;
}

export interface RetentionPurgeSubjectQuery {
  readonly subject: LegalHoldSubject;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface RetentionPurgeSubjectResult {
  readonly purged: number;
  readonly sealed: number;
  readonly nextCursor?: string;
}

/** RetentionPurgePort (N6) implemented by data-owning modules and registered at composition. */
export interface RetentionPurgePort {
  kinds(): readonly RetentionKindSpec[];
  purge(q: RetentionPurgeQuery): RetentionPurgeResult | Promise<RetentionPurgeResult>;
  purgeSubject(q: RetentionPurgeSubjectQuery): RetentionPurgeSubjectResult | Promise<RetentionPurgeSubjectResult>;
  isHeld?(ref: string): boolean;
}

/** KeyLinkagePort (N11): checks F07 same-owner attestations and rotation chains; fails closed on error. */
export interface KeyLinkagePort {
  linked(didA: string, didB: string): boolean | Promise<boolean>;
}
