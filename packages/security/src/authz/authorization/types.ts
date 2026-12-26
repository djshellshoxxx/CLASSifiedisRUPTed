// Domain schemas, DDL migrations, statement schemas, classification maps, and cross-module ports
// for F16.S01.M01 (PS-126) authorization policy and tamper-evident audit log.
// Isomorphic: zero node: imports and zero @classrup/privacy imports (both are Layer 1).
import { z, type AppError, type Result, type WriteScope } from '@classrup/kernel';

export interface SecuritySqlMigration {
  readonly id: string;
  readonly sql: string;
}

export const ROLES = ['member', 'moderator', 'operator', 'relay_operator', 'admin'] as const;
export type Role = (typeof ROLES)[number];

export const ASSIGNABLE_ROLES = ['moderator', 'operator', 'relay_operator', 'admin'] as const;
export type AssignableRole = (typeof ASSIGNABLE_ROLES)[number];

export const ROLE_RANK: Readonly<Record<Role | 'anonymous', number>> = Object.freeze({
  anonymous: 0,
  member: 1,
  moderator: 2,
  operator: 3,
  relay_operator: 3,
  admin: 4,
});

export const ROLE_ASSIGNMENT_STATUSES = [
  'active',
  'pending_approval',
  'imported_inactive',
  'revoked',
  'expired',
] as const;
export type RoleAssignmentStatus = (typeof ROLE_ASSIGNMENT_STATUSES)[number];

export const ROLE_ASSIGNMENT_VIAS = [
  'bootstrap',
  'break_glass',
  'propose',
  'approve',
  'assign',
  'import',
  'system',
] as const;
export type RoleAssignmentVia = (typeof ROLE_ASSIGNMENT_VIAS)[number];

export const AUDIT_OUTCOMES = ['allow', 'deny', 'error'] as const;
export type AuditOutcome = (typeof AUDIT_OUTCOMES)[number];

export const AUDIT_CATEGORIES = [
  'audit_required_write',
  'audit_denied_read',
  'audit_privileged',
] as const;
export type AuditCategory = (typeof AUDIT_CATEGORIES)[number];

export const CAPABILITY_SURFACES = ['vault', 'relay', 'cli', 'shared'] as const;
export type CapabilitySurface = (typeof CAPABILITY_SURFACES)[number];

export const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_ROLE_EXPIRY_MS = 365 * 24 * 60 * 60 * 1000;
export const MAX_AUDIT_QUERY_SPAN_MS = 90 * 24 * 60 * 60 * 1000;
export const MAX_ROLE_CACHE_TTL_MS = 60_000;
export const AUDIT_COALESCE_WINDOW_MS = 60_000;
export const AUDIT_MAX_COALESCE_KEYS = 1000;
export const AUDIT_ANCHOR_ENTRY_INTERVAL = 1000;
export const AUDIT_ANCHOR_TIME_INTERVAL_MS = 5 * 60 * 1000;
export const AUDIT_GENESIS_PREV_HASH = '0'.repeat(64);
export const TENANT_SCOPE_RE = /^(?:relay|\*|global|tenant:[A-Za-z0-9_.:-]+)$/;
export const DID_KEY_RE = /^did:key:z[1-9A-HJ-NP-Za-km-z]{20,120}$/;

export const roleAssignmentSchema = z.strictObject({
  id: z.string().max(512).min(1),
  tenantScope: z.string().max(512).regex(TENANT_SCOPE_RE),
  subjectDid: z.string().max(512).min(1),
  role: z.enum(ROLES),
  status: z.enum(ROLE_ASSIGNMENT_STATUSES),
  grantedAt: z.string().max(64).min(1),
  expiresAt: z.string().max(64).optional(),
  approvedBy: z.string().max(512).optional(),
  approvedAt: z.string().max(64).optional(),
  approvalStatementCid: z.string().max(512).optional(),
  proposedBy: z.string().max(512).optional(),
  proposedAt: z.string().max(64).optional(),
  approvalDeadline: z.string().max(64).optional(),
  revokedAt: z.string().max(64).optional(),
  revokedBy: z.string().max(512).optional(),
  revokeReason: z.string().max(4096).optional(),
  statementId: z.string().max(512).optional(),
  via: z.enum(ROLE_ASSIGNMENT_VIAS),
  breakGlass: z.boolean().optional(),
});
export type RoleAssignment = z.infer<typeof roleAssignmentSchema>;

export const auditEntrySchema = z.strictObject({
  id: z.string().max(512).min(1),
  seq: z.int().min(1),
  occurredAt: z.string().max(64).min(1),
  recordedAt: z.string().max(64).min(1),
  actorKey: z.string().regex(/^[0-9a-f]{64}$/),
  capability: z.string().max(256).min(1),
  resourceType: z.string().max(4096).optional(),
  resourceId: z.string().max(4096).optional(),
  outcome: z.enum(AUDIT_OUTCOMES),
  errorCode: z.string().max(4096).optional(),
  reason: z.string().max(4096).optional(),
  tenantId: z.string().max(512).optional(),
  idempotencyKeyHash: z.string().max(512).optional(),
  coalescedCount: z.int().min(1),
  prevHash: z.string().regex(/^[0-9a-f]{64}$/),
  entryHash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type AuditEntry = z.infer<typeof auditEntrySchema>;

/** Highest entry removed by retention: verification starts after it (AUDIT_EVIDENCE.md section 3). */
export const auditPurgeBoundarySchema = z.strictObject({
  seq: z.int().min(1),
  entryHash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type AuditPurgeBoundary = z.infer<typeof auditPurgeBoundarySchema>;

export const auditAnchorSchema = z.strictObject({
  id: z.string().max(512).min(1),
  seqFrom: z.int().min(1),
  seqTo: z.int().min(1),
  rootHash: z.string().regex(/^[0-9a-f]{64}$/),
  prevAnchorHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  purgeBoundary: auditPurgeBoundarySchema.optional(),
  publishedAt: z.string().max(64).min(1),
  signerDid: z.string().max(512).min(1),
  signature: z.string().max(512).min(1),
  statementId: z.string().max(512).min(1),
});
export type AuditAnchor = z.infer<typeof auditAnchorSchema>;

export const keyStatusRecordSchema = z.strictObject({
  id: z.string().max(512).min(1),
  keyId: z.string().max(512).min(1),
  subjectDid: z.string().max(512).optional(),
  status: z.enum(['active', 'revoked', 'unknown']),
  updatedAt: z.string().max(64).min(1),
  reason: z.string().max(4096).optional(),
});
export type KeyStatusRecord = z.infer<typeof keyStatusRecordSchema>;

// CTR-FED-001 signed statement schemas.
export const roleStatementPayloadSchema = z.strictObject({
  schema: z.literal('classrup.security.role_statement/v1'),
  id: z.string().min(8).max(128),
  statementType: z.enum(['grant', 'revoke']),
  issuerDid: z.string().regex(DID_KEY_RE),
  subjectDid: z.string().regex(DID_KEY_RE),
  tenantScope: z.string().max(512).regex(TENANT_SCOPE_RE),
  role: z.enum(ROLES),
  issuedAt: z.string().min(20).max(40),
  expiresAt: z.string().min(20).max(40).optional(),
  approvedBy: z.string().regex(DID_KEY_RE).optional(),
  reason: z.string().min(1).max(200).optional(),
  signature: z.string().min(32).max(256),
});
export type RoleStatementPayload = z.infer<typeof roleStatementPayloadSchema>;

export const roleApprovalPayloadSchema = z.strictObject({
  schema: z.literal('classrup.security.role_approval/v1'),
  id: z.string().min(8).max(128),
  assignmentId: z.string().min(1).max(128),
  approverDid: z.string().regex(DID_KEY_RE),
  subjectDid: z.string().regex(DID_KEY_RE),
  tenantScope: z.string().max(512).regex(TENANT_SCOPE_RE),
  role: z.enum(ROLES),
  approvedAt: z.string().min(20).max(40),
  signature: z.string().min(32).max(256),
});
export type RoleApprovalPayload = z.infer<typeof roleApprovalPayloadSchema>;

export const auditAnchorStatementSchema = z.strictObject({
  schema: z.literal('classrup.security.audit_anchor/v1'),
  id: z.string().min(8).max(128),
  seqFrom: z.int().min(1),
  seqTo: z.int().min(1),
  rootHash: z.string().regex(/^[0-9a-f]{64}$/),
  prevAnchorHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  purgeBoundary: auditPurgeBoundarySchema.optional(),
  publishedAt: z.string().min(20).max(40),
  signerDid: z.string().regex(DID_KEY_RE),
  signature: z.string().min(32).max(256),
});
export type AuditAnchorStatement = z.infer<typeof auditAnchorStatementSchema>;

// Inbound command / query input Zod schemas (strict, validation of V01/V02 semantics performed in service handlers so documented error codes apply accurately).
export const assignRoleInputSchema = z.strictObject({
  subjectDid: z.string().min(1).max(256),
  role: z.enum(ROLES),
  tenantScope: z.string().min(1).max(128),
  expiresInMs: z.int().optional(),
  expiresAt: z.string().max(64).optional(),
  approvedBy: z.string().min(1).max(256).optional(),
  approvalSignature: roleApprovalPayloadSchema.optional(),
  idempotencyKey: z.string().min(1).max(256).optional(),
});
export type AssignRoleInput = z.infer<typeof assignRoleInputSchema>;

export const proposeRoleInputSchema = z.strictObject({
  subjectDid: z.string().min(1).max(256),
  role: z.enum(ROLES),
  tenantScope: z.string().min(1).max(128),
  expiresInMs: z.int().optional(),
  expiresAt: z.string().max(64).optional(),
  idempotencyKey: z.string().min(1).max(256).optional(),
});
export type ProposeRoleInput = z.infer<typeof proposeRoleInputSchema>;

export const approveRoleInputSchema = z.strictObject({
  assignmentId: z.string().min(1).max(128),
  expectedRevision: z.int().min(0).optional(),
  approvalSignature: roleApprovalPayloadSchema.optional(),
  idempotencyKey: z.string().min(1).max(256).optional(),
});
export type ApproveRoleInput = z.infer<typeof approveRoleInputSchema>;

export const activateImportInputSchema = z.strictObject({
  assignmentId: z.string().min(1).max(128),
  expectedRevision: z.int().min(0).optional(),
  approvalSignature: roleApprovalPayloadSchema.optional(),
  idempotencyKey: z.string().min(1).max(256).optional(),
});
export type ActivateImportInput = z.infer<typeof activateImportInputSchema>;

export const bootstrapRoleInputSchema = z.strictObject({
  subjectDid: z.string().min(1).max(256).optional(),
  adminKey: z.string().min(1).max(256).optional(),
  operatorKeys: z.array(z.string().min(1).max(256)).max(20).optional(),
  tenantScope: z.string().min(1).max(128).optional(),
  tenantId: z.string().min(1).max(128).optional(),
  role: z.enum(['admin', 'operator']).optional(),
  breakGlassReason: z.string().max(1000).optional(),
  osUser: z.string().min(1).max(128).optional(),
  token: z.string().min(1).max(512).optional(),
});
export type BootstrapRoleInput = z.infer<typeof bootstrapRoleInputSchema>;

export const revokeRoleInputSchema = z.strictObject({
  assignmentId: z.string().min(1).max(128),
  reason: z.string().min(1).max(200),
  expectedRevision: z.int().min(0).optional(),
  idempotencyKey: z.string().min(1).max(256).optional(),
});
export type RevokeRoleInput = z.infer<typeof revokeRoleInputSchema>;

export const listRoleAssignmentsInputSchema = z.strictObject({
  tenantScope: z.string().min(1).max(128).optional(),
  subjectDid: z.string().min(1).max(256).optional(),
  status: z.enum(ROLE_ASSIGNMENT_STATUSES).optional(),
  cursor: z.string().max(512).optional(),
  limit: z.int().min(1).max(200).optional(),
});
export type ListRoleAssignmentsInput = z.infer<typeof listRoleAssignmentsInputSchema>;

export const listAuditEntriesInputSchema = z.strictObject({
  tenantId: z.string().min(1).max(128).optional(),
  actorKey: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  capability: z.string().min(1).max(128).optional(),
  outcome: z.enum(AUDIT_OUTCOMES).optional(),
  seqFrom: z.int().min(1).optional(),
  seqTo: z.int().min(1).optional(),
  from: z.string().max(64).optional(),
  to: z.string().max(64).optional(),
  cursor: z.string().max(512).optional(),
  limit: z.int().min(1).max(200).optional(),
});
export type ListAuditEntriesInput = z.infer<typeof listAuditEntriesInputSchema>;

export const verifyChainInputSchema = z.strictObject({
  seqFrom: z.int().min(1).optional(),
  seqTo: z.int().min(1).optional(),
  verifyAnchors: z.boolean().optional(),
});
export type VerifyChainInput = z.infer<typeof verifyChainInputSchema>;

export const listAnchorsInputSchema = z.strictObject({
  cursor: z.string().max(512).optional(),
  limit: z.int().min(1).max(200).optional(),
});
export type ListAnchorsInput = z.infer<typeof listAnchorsInputSchema>;

// Cross-module structural ports (no circular package imports).
export type KeyStatusValue = 'active' | 'revoked' | 'unknown';

export interface KeyStatusPort {
  keyStatus(keyId: string, atMs?: number): Promise<KeyStatusValue> | KeyStatusValue;
  /** Optional mapping lookup: if a keyId belongs as device key to a different owner DID, return that DID. */
  ownerDidForKey?(keyId: string): Promise<string | undefined> | string | undefined;
}

export interface RoleResolverPort {
  roleFor(subjectDid: string, tenantScope: string, atMs?: number): Promise<Role | null> | Role | null;
}

/** CTR-CAP-001:CAP-5 / CAP-9 relay-scoped member suspension lookup port. */
export interface SuspensionResolverPort {
  isSuspended(subjectDid: string, tenantScope: string, atMs?: number): Promise<boolean> | boolean;
}

export interface BootstrapCliContext {
  readonly osUser?: string;
  readonly breakGlassReason?: string;
  readonly actingAdminDid?: string;
}

export interface BootstrapTenantResult {
  readonly adminAssignment?: RoleAssignment;
  readonly operatorAssignments: readonly RoleAssignment[];
}

export interface RoleBootstrapPort {
  bootstrapTenant(
    tx: WriteScope,
    tenantId: string,
    operatorKeys: readonly string[],
    adminKey?: string,
    cli?: BootstrapCliContext,
    actingAdminDid?: string,
  ): Promise<Result<BootstrapTenantResult, AppError>>;
  bootstrap(params: {
    readonly tx: WriteScope;
    readonly adminKey?: string;
    readonly operatorKeys?: readonly string[];
    readonly tenantId?: string;
    readonly breakGlassReason?: string;
    readonly osUser?: string;
    readonly actingAdminDid?: string;
  }): Promise<Result<BootstrapTenantResult, AppError>>;
  archiveTenant(
    tx: WriteScope,
    tenantId: string,
    actor?: { readonly actorKey?: string; readonly subjectDid?: string },
  ): Promise<Result<{ readonly revokedCount: number; readonly revokedEvents: readonly {
    readonly assignmentId: string;
    readonly subjectDid: string;
    readonly tenantScope: string;
    readonly role: Role;
    readonly reason: string;
    readonly revokedAt: string;
    readonly lastOperator: boolean;
  }[] }, AppError>>;
}

export type StatementAuthzOutcome =
  | { readonly outcome: 'Accept' }
  | { readonly outcome: 'Quarantine'; readonly statusReason: 'signer_role_invalid' | 'signer_key_revoked' };

/** Plain classification metadata maps conforming to CTR-PRV-001 (without Layer-1 @classrup/privacy import). */
export const SECURITY_CLASSIFICATION_MAPS = Object.freeze({
  RoleAssignment: Object.freeze({
    id: 'OP',
    tenantScope: 'OP',
    subjectDid: 'ID',
    role: 'OP',
    status: 'OP',
    grantedAt: 'OP',
    expiresAt: 'OP',
    approvedBy: 'ID',
    approvedAt: 'OP',
    proposedBy: 'ID',
    proposedAt: 'OP',
    approvalDeadline: 'OP',
    revokedAt: 'OP',
    revokedBy: 'ID',
    revokeReason: 'OP',
    statementId: 'OP',
    via: 'OP',
  }),
  AuditEntry: Object.freeze({
    id: 'OP',
    seq: 'OP',
    occurredAt: 'OP',
    recordedAt: 'OP',
    actorKey: 'PS',
    capability: 'OP',
    resourceType: 'OP',
    resourceId: 'OP',
    outcome: 'OP',
    errorCode: 'OP',
    reason: 'OP',
    tenantId: 'OP',
    idempotencyKeyHash: 'OP',
    coalescedCount: 'OP',
    prevHash: 'OP',
    entryHash: 'OP',
  }),
  AuditAnchor: Object.freeze({
    id: 'OP',
    seqFrom: 'OP',
    seqTo: 'OP',
    rootHash: 'PU',
    prevAnchorHash: 'PU',
    purgeBoundary: 'PU',
    publishedAt: 'OP',
    signerDid: 'ID',
    signature: 'PU',
    statementId: 'OP',
  }),
});

/** Canonical SQLite schema & append-only triggers (mod_authorization/domain_schema.md + TEST-PS-126-09.T09/T20). */
export const SECURITY_SQL_MIGRATIONS: readonly SecuritySqlMigration[] = Object.freeze([
  {
    id: '001_security_authorization_schema',
    sql: `
CREATE TABLE IF NOT EXISTS security_role_assignment (
  id                TEXT PRIMARY KEY,
  tenant_scope      TEXT NOT NULL,
  subject_did       TEXT NOT NULL,
  role              TEXT NOT NULL CHECK (role IN ('member','moderator','operator','relay_operator','admin')),
  status            TEXT NOT NULL CHECK (status IN ('active','pending_approval','imported_inactive','revoked','expired')),
  granted_at        TEXT NOT NULL,
  expires_at        TEXT,
  approved_by       TEXT,
  approved_at       TEXT,
  proposed_by       TEXT,
  proposed_at       TEXT,
  approval_deadline TEXT,
  revoked_at        TEXT,
  revoked_by        TEXT,
  revoke_reason     TEXT,
  statement_id      TEXT,
  via               TEXT NOT NULL CHECK (via IN ('bootstrap','break_glass','propose','approve','assign','import','system'))
);

CREATE INDEX IF NOT EXISTS idx_role_assign_scope
  ON security_role_assignment (tenant_scope, status, role);
CREATE INDEX IF NOT EXISTS idx_role_assign_subj
  ON security_role_assignment (subject_did, status);
CREATE INDEX IF NOT EXISTS idx_role_assign_exp
  ON security_role_assignment (expires_at) WHERE status = 'active' AND expires_at IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS security_role_live
  ON security_role_assignment (tenant_scope, subject_did, role)
  WHERE status IN ('active','pending_approval','imported_inactive');

CREATE TRIGGER IF NOT EXISTS trg_role_assign_no_delete
BEFORE DELETE ON security_role_assignment
BEGIN
  SELECT RAISE(ABORT, 'append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_role_assign_immutable_identity
BEFORE UPDATE ON security_role_assignment
WHEN NEW.id <> OLD.id
  OR NEW.tenant_scope <> OLD.tenant_scope
  OR NEW.subject_did <> OLD.subject_did
  OR NEW.role <> OLD.role
  OR NEW.granted_at <> OLD.granted_at
  OR NEW.via <> OLD.via
BEGIN
  SELECT RAISE(ABORT, 'append-only');
END;

CREATE TABLE IF NOT EXISTS security_audit_entry (
  id                   TEXT PRIMARY KEY,
  seq                  INTEGER NOT NULL UNIQUE,
  occurred_at          TEXT NOT NULL,
  recorded_at          TEXT NOT NULL,
  actor_key            TEXT NOT NULL,
  capability           TEXT NOT NULL,
  resource_type        TEXT,
  resource_id          TEXT,
  outcome              TEXT NOT NULL CHECK (outcome IN ('allow','deny','error')),
  error_code           TEXT,
  reason               TEXT,
  tenant_id            TEXT,
  idempotency_key_hash TEXT UNIQUE,
  coalesced_count      INTEGER NOT NULL DEFAULT 1,
  prev_hash            TEXT NOT NULL,
  entry_hash           TEXT NOT NULL UNIQUE
);

CREATE INDEX IF NOT EXISTS idx_audit_seq ON security_audit_entry (seq);
CREATE INDEX IF NOT EXISTS idx_audit_actor ON security_audit_entry (actor_key, occurred_at);
CREATE INDEX IF NOT EXISTS idx_audit_cap ON security_audit_entry (capability, outcome, occurred_at);
CREATE INDEX IF NOT EXISTS idx_audit_tenant ON security_audit_entry (tenant_id, occurred_at);

CREATE TRIGGER IF NOT EXISTS trg_audit_no_update
BEFORE UPDATE ON security_audit_entry
BEGIN
  SELECT RAISE(ABORT, 'append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_audit_no_delete
BEFORE DELETE ON security_audit_entry
BEGIN
  SELECT RAISE(ABORT, 'append-only');
END;

CREATE TABLE IF NOT EXISTS security_audit_anchor (
  id               TEXT PRIMARY KEY,
  seq_from         INTEGER NOT NULL,
  seq_to           INTEGER NOT NULL,
  root_hash        TEXT NOT NULL,
  prev_anchor_hash TEXT,
  published_at     TEXT NOT NULL,
  signer_did       TEXT NOT NULL,
  signature        TEXT NOT NULL,
  statement_id     TEXT NOT NULL UNIQUE
);

CREATE TRIGGER IF NOT EXISTS trg_audit_anchor_no_update
BEFORE UPDATE ON security_audit_anchor
BEGIN
  SELECT RAISE(ABORT, 'append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_audit_anchor_no_delete
BEFORE DELETE ON security_audit_anchor
BEGIN
  SELECT RAISE(ABORT, 'append-only');
END;
    `.trim(),
  },
  {
    id: '002_security_audit_anchor_purge_boundary',
    sql: `
ALTER TABLE security_audit_anchor ADD COLUMN purge_boundary_seq INTEGER;
ALTER TABLE security_audit_anchor ADD COLUMN purge_boundary_entry_hash TEXT;
    `.trim(),
  },
]);

export type MinCapabilityRole = 'anonymous' | Role;

export interface CapabilityDefinitionEntry {
  readonly name: string;
  readonly module: string;
  readonly surface: CapabilitySurface;
  readonly minRole: MinCapabilityRole;
  readonly auditCategory: AuditCategory;
  /** Optional explicit allowed roles (e.g. ['relay_operator', 'admin'] excludes tenant 'operator'). */
  readonly allowedRoles?: readonly Role[];
  /** Optional scope requirement ('relay' | 'tenant' | 'either'). */
  readonly scopeConstraint?: 'relay' | 'tenant' | 'either';
  readonly allowOwner?: boolean;
  /** When true, only the resource owner (actorId === ownerId) may invoke this capability (CTR-CAP-001:CAP-4). */
  readonly ownerOnly?: boolean;
  /** When true, suspended members retain own-resource access on relay surface (CTR-CAP-001:CAP-5). */
  readonly allowWhenSuspended?: boolean;
  readonly allowVaultOwnerRead?: boolean;
  readonly allowSystem?: boolean;
  readonly requiresApproval?: boolean;
  readonly hiddenOverRemote?: boolean;
  readonly rateLimitBucket?: string;
  readonly description?: string;
}
