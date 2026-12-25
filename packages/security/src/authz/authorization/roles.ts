// Role assignment lifecycle, V01-V12 validation rules, two-person admin approval,
// last-admin/last-operator guards, local CLI bootstrap & break-glass, RoleBootstrapPort,
// expiry sweep, key status tracking, and export/import for F16.S01.M01 (PS-126).
// 100% isomorphic: zero node: imports.
import {
  appError,
  codePointLength,
  createSystemClock,
  defineRepo,
  err,
  ok,
  type Actor,
  type AppError,
  type Clock,
  type Logger,
  type MetricsRegistry,
  type ReadScope,
  type Result,
  type Storage,
  type WriteScope,
} from '@classrup/kernel';
import {
  canonicalizeBytes,
  decodeBase64url,
  ed25519Sign,
  ed25519VerifyStrict,
  encodeBase64url,
  publicKeyFromDid,
  sha256,
} from '../../cryptography/index.ts';
import { z } from '@classrup/kernel';
import { bytesToHex } from '../secrets/index.ts';
import { hashIdempotencyKey, hashScopedIdempotencyKey, type AuditService } from './audit.ts';
import { securityAuthorizationErrors } from './errors.ts';
import {
  APPROVAL_TTL_MS,
  keyStatusRecordSchema,
  MAX_ROLE_EXPIRY_MS,
  ROLE_RANK,
  roleAssignmentSchema,
  type ActivateImportInput,
  type ApproveRoleInput,
  type AssignRoleInput,
  type BootstrapCliContext,
  type BootstrapRoleInput,
  type BootstrapTenantResult,
  type KeyStatusPort,
  type KeyStatusRecord,
  type KeyStatusValue,
  type ListRoleAssignmentsInput,
  type ProposeRoleInput,
  type RevokeRoleInput,
  type Role,
  type RoleApprovalPayload,
  type RoleAssignment,
  type RoleAssignmentStatus,
  type RoleBootstrapPort,
  type RoleResolverPort,
  type RoleStatementPayload,
} from './types.ts';

export const roleAssignmentRepo = defineRepo({
  type: 'security.role_assignment',
  schema: roleAssignmentSchema,
  indexes: {
    tenantScope: (r) => r.tenantScope,
    subjectDid: (r) => r.subjectDid,
    status: (r) => r.status,
  },
});

export const keyStatusRepo = defineRepo({
  type: 'security.key_status',
  schema: keyStatusRecordSchema,
  indexes: {
    keyId: (r) => r.keyId,
    subjectDid: (r) => r.subjectDid,
    status: (r) => r.status,
  },
});

export const roleIdempotencyRepo = defineRepo({
  type: 'security.role_idempotency',
  schema: z.strictObject({
    id: z.string().max(512).min(1),
    assignmentId: z.string().max(512).min(1),
  }),
  indexes: {},
});

export interface RoleRevokedEventPayload {
  readonly assignmentId: string;
  readonly subjectDid: string;
  readonly tenantScope: string;
  readonly role: Role;
  readonly reason: string;
  readonly revokedAt: string;
  readonly lastAdmin: boolean;
  readonly lastOperator: boolean;
  readonly statementCid?: string;
}

export interface RoleAssignedEventPayload {
  readonly assignmentId: string;
  readonly subjectDid: string;
  readonly tenantScope: string;
  readonly role: Role;
  readonly via: RoleAssignment['via'];
  readonly breakGlass: boolean;
  readonly grantedAt: string;
  readonly expiresAt?: string;
  readonly statementCid?: string;
}

export function computeRoleStatementSigningBytes(
  payload: Omit<RoleStatementPayload, 'signature'>,
): Uint8Array {
  return canonicalizeBytes({
    schema: payload.schema,
    id: payload.id,
    statementType: payload.statementType,
    issuerDid: payload.issuerDid,
    subjectDid: payload.subjectDid,
    tenantScope: payload.tenantScope,
    role: payload.role,
    issuedAt: payload.issuedAt,
    ...(payload.expiresAt !== undefined ? { expiresAt: payload.expiresAt } : {}),
    ...(payload.approvedBy !== undefined ? { approvedBy: payload.approvedBy } : {}),
    ...(payload.reason !== undefined ? { reason: payload.reason } : {}),
  });
}

export function signRoleStatement(
  payload: Omit<RoleStatementPayload, 'signature'>,
  privateKey: Uint8Array,
): RoleStatementPayload {
  const sig = ed25519Sign(computeRoleStatementSigningBytes(payload), privateKey);
  return { ...payload, signature: encodeBase64url(sig) };
}

export function verifyRoleStatementSignature(statement: RoleStatementPayload): boolean {
  try {
    const pub = publicKeyFromDid(statement.issuerDid);
    const sig = decodeBase64url(statement.signature, 64);
    return ed25519VerifyStrict(sig, computeRoleStatementSigningBytes(statement), pub);
  } catch {
    return false;
  }
}

export function computeRoleApprovalSigningBytes(
  payload: Omit<RoleApprovalPayload, 'signature'>,
): Uint8Array {
  return canonicalizeBytes({
    schema: payload.schema,
    id: payload.id,
    assignmentId: payload.assignmentId,
    approverDid: payload.approverDid,
    subjectDid: payload.subjectDid,
    tenantScope: payload.tenantScope,
    role: payload.role,
    approvedAt: payload.approvedAt,
  });
}

export function signRoleApproval(
  payload: Omit<RoleApprovalPayload, 'signature'>,
  privateKey: Uint8Array,
): RoleApprovalPayload {
  const sig = ed25519Sign(computeRoleApprovalSigningBytes(payload), privateKey);
  return { ...payload, signature: encodeBase64url(sig) };
}

export function verifyRoleApprovalSignature(
  approval: RoleApprovalPayload,
  expected?: {
    readonly assignmentId?: string;
    readonly subjectDid?: string;
    readonly tenantScope?: string;
    readonly role?: Role;
  },
): boolean {
  try {
    if (expected?.assignmentId !== undefined && approval.assignmentId !== expected.assignmentId) return false;
    if (expected?.subjectDid !== undefined && approval.subjectDid !== expected.subjectDid) return false;
    if (expected?.tenantScope !== undefined && approval.tenantScope !== expected.tenantScope) return false;
    if (expected?.role !== undefined && approval.role !== expected.role) return false;
    const pub = publicKeyFromDid(approval.approverDid);
    const sig = decodeBase64url(approval.signature, 64);
    return ed25519VerifyStrict(sig, computeRoleApprovalSigningBytes(approval), pub);
  } catch {
    return false;
  }
}

export function normalizeTenantScope(tenantIdOrScope: string): string {
  if (tenantIdOrScope === 'relay' || tenantIdOrScope === '*' || tenantIdOrScope === 'global') {
    return 'relay';
  }
  return tenantIdOrScope.startsWith('tenant:') ? tenantIdOrScope : `tenant:${tenantIdOrScope}`;
}

function defaultIdGen(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const b = new Uint8Array(16);
  globalThis.crypto.getRandomValues(b);
  return bytesToHex(b);
}

function isLiveActiveAt(assignment: RoleAssignment, nowMs: number): boolean {
  if (assignment.status !== 'active') return false;
  if (assignment.expiresAt !== undefined) {
    const expMs = Date.parse(assignment.expiresAt);
    if (Number.isFinite(expMs) && expMs <= nowMs) return false;
  }
  return true;
}

function actorDidOf(actor: Actor | unknown): string | undefined {
  if (!actor || typeof actor !== 'object') return undefined;
  const a = actor as Record<string, unknown>;
  if (typeof a['id'] === 'string' && a['id'].length > 0 && a['kind'] !== 'anonymous') return a['id'];
  if (typeof a['did'] === 'string' && a['did'].length > 0) return a['did'];
  if (typeof a['subjectId'] === 'string' && a['subjectId'].length > 0) return a['subjectId'];
  return undefined;
}

export interface RoleServiceOptions {
  readonly audit: AuditService;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly metrics?: MetricsRegistry;
  readonly nextId?: () => string;
  readonly onInvalidateSubject?: (subjectDid: string, tenantScope?: string) => void;
  /** Optional predicate rejecting unknown tenantIds during V01/V12 checks. */
  readonly isKnownTenant?: (tenantId: string) => boolean;
  /** Optional external KeyStatusPort for checking device key ownership & status. */
  readonly externalKeyStatusPort?: KeyStatusPort;
  /** Optional relay signer generating classrup.security.role_statement/v1 statement CIDs on grants/revokes. */
  readonly statementSigner?: {
    readonly signerDid: string;
    readonly privateKey: Uint8Array;
  };
}

export interface RoleCommandResult<T> {
  readonly data: T;
  readonly assignedEvents: readonly RoleAssignedEventPayload[];
  readonly revokedEvents: readonly RoleRevokedEventPayload[];
}

export interface RoleService {
  assignRole(tx: WriteScope, actor: Actor, input: AssignRoleInput): Promise<Result<RoleCommandResult<RoleAssignment>, AppError>>;
  proposeRole(tx: WriteScope, actor: Actor, input: ProposeRoleInput): Promise<Result<RoleCommandResult<RoleAssignment>, AppError>>;
  approveRole(tx: WriteScope, actor: Actor, input: ApproveRoleInput): Promise<Result<RoleCommandResult<RoleAssignment>, AppError>>;
  activateImport(tx: WriteScope, actor: Actor, input: ActivateImportInput): Promise<Result<RoleCommandResult<RoleAssignment>, AppError>>;
  bootstrap(
    tx: WriteScope,
    input: BootstrapRoleInput,
    context?: { readonly origin?: string; readonly surface?: string; readonly actorIdentifier?: string },
  ): Promise<Result<RoleCommandResult<BootstrapTenantResult>, AppError>>;
  revokeRole(tx: WriteScope, actor: Actor, input: RevokeRoleInput): Promise<Result<RoleCommandResult<RoleAssignment>, AppError>>;
  listAssignments(
    scope: ReadScope,
    filter?: ListRoleAssignmentsInput,
  ): Result<{ readonly items: readonly RoleAssignment[]; readonly nextCursor?: string }, AppError>;
  sweepExpired(tx: WriteScope): Result<{ readonly expiredAssignments: readonly RoleAssignment[]; readonly revokedEvents: readonly RoleRevokedEventPayload[] }, AppError>;
  handleSubjectContested(
    tx: WriteScope,
    params: { readonly subjectDid: string; readonly reason?: string },
  ): Result<{ readonly revokedCount: number; readonly revokedEvents: readonly RoleRevokedEventPayload[] }, AppError>;
  handleSubjectErased(
    tx: WriteScope,
    params: { readonly subjectDid: string },
  ): Result<{ readonly revokedCount: number; readonly scrubbedCount: number; readonly revokedEvents: readonly RoleRevokedEventPayload[] }, AppError>;
  handleKeyStatusEvent(
    tx: WriteScope,
    params: { readonly keyId: string; readonly status: KeyStatusValue; readonly subjectDid?: string; readonly reason?: string },
  ): Result<KeyStatusRecord, AppError>;
  exportAssignments(scope: ReadScope): Result<readonly RoleAssignment[], AppError>;
  importAssignments(tx: WriteScope, entries: readonly unknown[]): Result<{ readonly importedCount: number }, AppError>;
  createRoleResolverPort(
    storage: Storage,
    tenantId?: string,
  ): RoleResolverPort & {
    roleWithScopeFor(
      subjectDid: string,
      tenantScope: string,
      atMs?: number,
    ): Promise<{ readonly role: Role; readonly tenantScope: string } | null>;
  };
  createKeyStatusPort(storage: Storage, tenantId?: string): KeyStatusPort;
  readonly bootstrapPort: RoleBootstrapPort;
}

export function createRoleService(options: RoleServiceOptions): RoleService {
  const clock = options.clock ?? createSystemClock();
  const nextId = options.nextId ?? defaultIdGen;
  const { audit } = options;

  const loadAllAssignments = (scope: ReadScope): Result<RoleAssignment[], AppError> => {
    const out: RoleAssignment[] = [];
    let cursor: string | undefined;
    while (true) {
      const page = scope.repo(roleAssignmentRepo).query({ cursor, limit: 500 });
      if (!page.ok) return page;
      for (const rec of page.value.items) out.push(rec.data);
      if (!page.value.nextCursor) break;
      cursor = page.value.nextCursor;
    }
    return ok(out);
  };

  const countActiveRole = (
    scope: ReadScope,
    role: Role,
    tenantScope: string,
    excludeId?: string,
  ): Result<number, AppError> => {
    const nowMs = clock.now();
    const normScope = normalizeTenantScope(tenantScope);
    const page = scope.repo(roleAssignmentRepo).query({ where: { status: 'active' }, limit: 500 });
    if (!page.ok) return page;
    let count = 0;
    const seenDids = new Set<string>();
    for (const rec of page.value.items) {
      const a = rec.data;
      if (excludeId && a.id === excludeId) continue;
      if (!isLiveActiveAt(a, nowMs)) continue;
      if (a.role !== role) continue;
      if (normalizeTenantScope(a.tenantScope) !== normScope) continue;
      if (!seenDids.has(a.subjectDid)) {
        seenDids.add(a.subjectDid);
        count += 1;
      }
    }
    return ok(count);
  };

  const resolveHighestRole = (
    scope: ReadScope,
    subjectDid: string,
    tenantScope: string,
    atMs?: number,
  ): Result<Role | null, AppError> => {
    const now = atMs ?? clock.now();
    const normTarget = normalizeTenantScope(tenantScope);
    const rows = scope.repo(roleAssignmentRepo).query({
      where: { subjectDid, status: 'active' },
      limit: 200,
    });
    if (!rows.ok) return rows;
    let best: Role | null = null;
    for (const rec of rows.value.items) {
      const a = rec.data;
      if (!isLiveActiveAt(a, now)) continue;
      const aScope = normalizeTenantScope(a.tenantScope);
      const scopeMatch = aScope === normTarget || aScope === 'relay';
      if (!scopeMatch) continue;
      if (!best || ROLE_RANK[a.role] > ROLE_RANK[best]) {
        best = a.role;
      }
    }
    return ok(best);
  };

  /** Enforces V01 + V02 rules for role, scope, subjectDid, and expiry. */
  const validateRolePairAndExpiry = async (
    scopeRead: ReadScope,
    params: {
      readonly role: Role;
      readonly rawScope: string;
      readonly subjectDid: string;
      readonly expiresInMs?: number;
      readonly expiresAt?: string;
    },
  ): Promise<Result<{ readonly tenantScope: string; readonly expiresAt?: string }, AppError>> => {
    if (!['moderator', 'operator', 'relay_operator', 'admin'].includes(params.role)) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'role', code: 'INVALID_ROLE' }] }));
    }
    try {
      if (typeof params.subjectDid !== 'string' || !params.subjectDid.startsWith('did:key:z') || publicKeyFromDid(params.subjectDid).byteLength !== 32) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'subjectDid', code: 'INVALID_DID_KEY' }] }));
      }
    } catch {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'subjectDid', code: 'INVALID_DID_KEY' }] }));
    }

    // Check if subjectDid is flagged in KeyStatusPort as a device key of ANOTHER DID (V01).
    if (options.externalKeyStatusPort?.ownerDidForKey) {
      const owner = await options.externalKeyStatusPort.ownerDidForKey(params.subjectDid);
      if (owner !== undefined && owner !== params.subjectDid) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'subjectDid', code: 'DEVICE_KEY_NOT_PRINCIPAL' }] }));
      }
    }
    const keyRec = scopeRead.repo(keyStatusRepo).get(`key_${params.subjectDid}`);
    if (keyRec && keyRec.data.subjectDid && keyRec.data.subjectDid !== params.subjectDid) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'subjectDid', code: 'DEVICE_KEY_NOT_PRINCIPAL' }] }));
    }

    const scopeNorm = params.rawScope === '*' || params.rawScope === 'global' ? 'relay' : params.rawScope;
    const isRelay = scopeNorm === 'relay';
    const isTenant = scopeNorm.startsWith('tenant:') && scopeNorm.length > 7;
    if (!isRelay && !isTenant) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'tenantScope', code: 'INVALID_SCOPE' }] }));
    }

    if (isTenant && options.isKnownTenant) {
      const tid = scopeNorm.slice(7);
      if (!options.isKnownTenant(tid)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'tenantScope', code: 'UNKNOWN_TENANT' }] }));
      }
    }

    // V01 role/scope pairing:
    if ((params.role === 'admin' || params.role === 'relay_operator') && !isRelay) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'tenantScope', code: 'SCOPE_ROLE_MISMATCH' }] }));
    }
    if (params.role === 'operator' && !isTenant) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'tenantScope', code: 'SCOPE_ROLE_MISMATCH' }] }));
    }

    // V02 expiry constraints:
    const nowMs = clock.now();
    if (params.role === 'admin') {
      if (params.expiresInMs !== undefined || params.expiresAt !== undefined) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'expiresAt', code: 'ADMIN_EXPIRY_FORBIDDEN' }] }));
      }
      return ok({ tenantScope: scopeNorm });
    }

    let resolvedExpiresAt: string | undefined;
    if (params.expiresAt !== undefined) {
      const expMs = Date.parse(params.expiresAt);
      const delta = expMs - nowMs;
      if (!Number.isFinite(expMs) || delta <= 0 || delta > MAX_ROLE_EXPIRY_MS) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'expiresAt', code: 'OUT_OF_RANGE' }] }));
      }
      resolvedExpiresAt = new Date(expMs).toISOString();
    } else if (params.expiresInMs !== undefined) {
      if (params.expiresInMs <= 0 || params.expiresInMs > MAX_ROLE_EXPIRY_MS) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'expiresInMs', code: 'OUT_OF_RANGE' }] }));
      }
      resolvedExpiresAt = new Date(nowMs + params.expiresInMs).toISOString();
    } else {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'expiresAt', code: 'EXPIRY_REQUIRED' }] }));
    }

    return ok({ tenantScope: scopeNorm, expiresAt: resolvedExpiresAt });
  };

  const LIVE_STATUSES = new Set<RoleAssignmentStatus>(['active', 'pending_approval', 'imported_inactive']);

  const requireRelayAdminInTx = (scope: ReadScope, actor: Actor): Result<string, AppError> => {
    const actorId = actorDidOf(actor);
    if (!actorId) {
      return err(appError('UNAUTHENTICATED'));
    }
    const actorRoleRes = resolveHighestRole(scope, actorId, 'relay');
    if (!actorRoleRes.ok) return actorRoleRes;
    if (actorRoleRes.value !== 'admin') {
      return err(appError('FORBIDDEN', { params: { reason: 'admin_role_required' } }));
    }
    return ok(actorId);
  };

  const hasDuplicateLiveRole = (
    scope: ReadScope,
    tenantScope: string,
    subjectDid: string,
    role: Role,
  ): Result<boolean, AppError> => {
    const normScope = normalizeTenantScope(tenantScope);
    let cursor: string | undefined;
    while (true) {
      const page = scope.repo(roleAssignmentRepo).query({
        where: { subjectDid },
        cursor,
        limit: 200,
      });
      if (!page.ok) return page;
      for (const rec of page.value.items) {
        const a = rec.data;
        if (a.role === role && normalizeTenantScope(a.tenantScope) === normScope && LIVE_STATUSES.has(a.status)) {
          return ok(true);
        }
      }
      if (!page.value.nextCursor) break;
      cursor = page.value.nextCursor;
    }
    return ok(false);
  };

  const checkRoleIdempotency = (
    scope: ReadScope,
    actorId: string,
    capability: string,
    idempotencyKey: string | undefined,
  ): Result<RoleAssignment | undefined, AppError> => {
    if (!idempotencyKey) return ok(undefined);
    const marker = `idem:${hashScopedIdempotencyKey(actorId, capability, idempotencyKey)}`;
    const idemRec = scope.repo(roleIdempotencyRepo).get(marker);
    if (!idemRec) return ok(undefined);
    const rec = scope.repo(roleAssignmentRepo).get(idemRec.data.assignmentId);
    return ok(rec?.data);
  };

  const recordRoleIdempotency = (
    tx: WriteScope,
    actorId: string,
    capability: string,
    idempotencyKey: string | undefined,
    assignmentId: string,
  ): Result<void, AppError> => {
    if (!idempotencyKey) return ok(undefined);
    const marker = `idem:${hashScopedIdempotencyKey(actorId, capability, idempotencyKey)}`;
    const put = tx.repo(roleIdempotencyRepo).put(marker, { id: marker, assignmentId }, { expectedRevision: 0 });
    return put.ok ? ok(undefined) : put;
  };

  const signRoleStatementAttachment = (params: {
    readonly statementType: 'grant' | 'revoke';
    readonly assignmentId: string;
    readonly subjectDid: string;
    readonly tenantScope: string;
    readonly role: Role;
    readonly issuedAt: string;
    readonly expiresAt?: string;
    readonly approvedBy?: string;
    readonly reason?: string;
  }): string | undefined => {
    if (!options.statementSigner) return undefined;
    const stmt = signRoleStatement(
      {
        schema: 'classrup.security.role_statement/v1',
        id: `stmt_${params.assignmentId}_${params.statementType}`,
        statementType: params.statementType,
        issuerDid: options.statementSigner.signerDid,
        subjectDid: params.subjectDid,
        tenantScope: params.tenantScope,
        role: params.role,
        issuedAt: params.issuedAt,
        ...(params.expiresAt !== undefined ? { expiresAt: params.expiresAt } : {}),
        ...(params.approvedBy !== undefined ? { approvedBy: params.approvedBy } : {}),
        ...(params.reason !== undefined ? { reason: params.reason } : {}),
      },
      options.statementSigner.privateKey,
    );
    return `sha256-${bytesToHex(sha256(canonicalizeBytes(stmt))).slice(0, 32)}`;
  };

  const assignRole: RoleService['assignRole'] = async (tx, actor, input) => {
    const adminCheck = requireRelayAdminInTx(tx, actor);
    if (!adminCheck.ok) return adminCheck;
    const actorId = adminCheck.value;
    const nowIso = clock.iso();

    // V04: self-grant forbidden
    if (actorId === input.subjectDid) {
      return err(appError('FORBIDDEN', { params: { reason: 'self_grant_forbidden' } }));
    }

    // V01 + V02 check first
    const validated = await validateRolePairAndExpiry(tx, {
      role: input.role,
      rawScope: input.tenantScope,
      subjectDid: input.subjectDid,
      expiresInMs: input.expiresInMs,
      expiresAt: input.expiresAt,
    });
    if (!validated.ok) return validated;
    const { tenantScope, expiresAt } = validated.value;

    // V03: assign with role admin OR naming approvedBy without valid signed approval -> SECURITY_APPROVAL_REQUIRED
    if (input.role === 'admin' || input.approvedBy !== undefined) {
      if (!input.approvalSignature) {
        return err(
          securityAuthorizationErrors.make('SECURITY_APPROVAL_REQUIRED', {
            params: { role: input.role, reason: 'signed_approval_required' },
          }),
        );
      }
      if (input.approvedBy && input.approvedBy !== input.approvalSignature.approverDid) {
        return err(securityAuthorizationErrors.make('SECURITY_APPROVAL_REQUIRED', { params: { reason: 'approver_mismatch' } }));
      }
      if (
        !verifyRoleApprovalSignature(input.approvalSignature, {
          subjectDid: input.subjectDid,
          tenantScope,
          role: input.role,
        })
      ) {
        return err(securityAuthorizationErrors.make('SECURITY_APPROVAL_REQUIRED', { params: { reason: 'invalid_approval_signature' } }));
      }
      if (
        input.approvalSignature.approverDid === input.subjectDid ||
        input.approvalSignature.approverDid === actorId
      ) {
        return err(securityAuthorizationErrors.make('SECURITY_APPROVAL_REQUIRED', { params: { reason: 'two_person_rule_violation' } }));
      }
      const approverRole = resolveHighestRole(tx, input.approvalSignature.approverDid, 'relay');
      if (!approverRole.ok) return approverRole;
      if (approverRole.value !== 'admin') {
        return err(securityAuthorizationErrors.make('SECURITY_APPROVAL_REQUIRED', { params: { reason: 'approver_not_active_admin' } }));
      }
    }

    const idemRes = checkRoleIdempotency(tx, actorId, 'security.roleassignment.assign', input.idempotencyKey);
    if (!idemRes.ok) return idemRes;
    if (idemRes.value) {
      return ok({ data: idemRes.value, assignedEvents: [], revokedEvents: [] });
    }

    const dupLiveRes = hasDuplicateLiveRole(tx, tenantScope, input.subjectDid, input.role);
    if (!dupLiveRes.ok) return dupLiveRes;
    if (dupLiveRes.value) {
      return err(
        appError('CONFLICT_STATE', {
          params: { reason: 'duplicate_live_role', tenantScope, subjectDid: input.subjectDid, role: input.role },
        }),
      );
    }

    const repo = tx.repo(roleAssignmentRepo);
    const id = `ra_${nextId()}`;
    const statementCid = signRoleStatementAttachment({
      statementType: 'grant',
      assignmentId: id,
      subjectDid: input.subjectDid,
      tenantScope,
      role: input.role,
      issuedAt: nowIso,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(input.approvalSignature ? { approvedBy: input.approvalSignature.approverDid } : {}),
    });

    const assignment: RoleAssignment = {
      id,
      tenantScope,
      subjectDid: input.subjectDid,
      role: input.role,
      status: 'active',
      grantedAt: nowIso,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(input.approvalSignature
        ? {
            approvedBy: input.approvalSignature.approverDid,
            approvedAt: input.approvalSignature.approvedAt,
            approvalStatementCid: input.approvalSignature.id,
          }
        : {}),
      ...(statementCid !== undefined
        ? { statementId: statementCid }
        : input.idempotencyKey
          ? { statementId: `idem:${hashIdempotencyKey(input.idempotencyKey)}` }
          : {}),
      via: 'assign',
      breakGlass: false,
    };

    const putRes = repo.put(id, assignment, { expectedRevision: 0 });
    if (!putRes.ok) return putRes;

    const recIdem = recordRoleIdempotency(tx, actorId, 'security.roleassignment.assign', input.idempotencyKey, id);
    if (!recIdem.ok) return recIdem;

    const auditRes = audit.appendEntry(tx, {
      actorIdentifier: actorId,
      capability: 'security.roleassignment.assign',
      resourceType: 'RoleAssignment',
      resourceId: id,
      outcome: 'allow',
      tenantId: tenantScope.startsWith('tenant:') ? tenantScope.slice(7) : undefined,
      idempotencyKey: input.idempotencyKey,
    });
    if (!auditRes.ok) return err(appError('DEPENDENCY_UNAVAILABLE', { params: { cause: auditRes.error.code } }));
    options.onInvalidateSubject?.(input.subjectDid, tenantScope);

    return ok({
      data: assignment,
      assignedEvents: [
        {
          assignmentId: id,
          subjectDid: input.subjectDid,
          tenantScope,
          role: input.role,
          via: 'assign',
          breakGlass: false,
          grantedAt: nowIso,
          ...(expiresAt !== undefined ? { expiresAt } : {}),
          ...(statementCid !== undefined ? { statementCid } : {}),
        },
      ],
      revokedEvents: [],
    });
  };

  const proposeRole: RoleService['proposeRole'] = async (tx, actor, input) => {
    const adminCheck = requireRelayAdminInTx(tx, actor);
    if (!adminCheck.ok) return adminCheck;
    const proposerDid = adminCheck.value;

    if (proposerDid === input.subjectDid) {
      return err(appError('FORBIDDEN', { params: { reason: 'self_grant_forbidden' } }));
    }
    if (input.role !== 'admin') {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'role', code: 'PROPOSE_ONLY_FOR_ADMIN' }] }));
    }

    const validated = await validateRolePairAndExpiry(tx, {
      role: 'admin',
      rawScope: input.tenantScope,
      subjectDid: input.subjectDid,
      expiresInMs: input.expiresInMs,
      expiresAt: input.expiresAt,
    });
    if (!validated.ok) return validated;
    const { tenantScope } = validated.value;

    const nowMs = clock.now();
    const nowIso = clock.iso();
    const repo = tx.repo(roleAssignmentRepo);

    const idemRes = checkRoleIdempotency(tx, proposerDid, 'security.roleassignment.propose', input.idempotencyKey);
    if (!idemRes.ok) return idemRes;
    if (idemRes.value) {
      return ok({ data: idemRes.value, assignedEvents: [], revokedEvents: [] });
    }

    const dupLiveRes = hasDuplicateLiveRole(tx, tenantScope, input.subjectDid, 'admin');
    if (!dupLiveRes.ok) return dupLiveRes;
    if (dupLiveRes.value) {
      return err(
        appError('CONFLICT_STATE', {
          params: { reason: 'duplicate_live_role', tenantScope, subjectDid: input.subjectDid, role: 'admin' },
        }),
      );
    }

    const adminCountRes = countActiveRole(tx, 'admin', tenantScope);
    if (!adminCountRes.ok) return adminCountRes;
    const immediateActivate = adminCountRes.value === 1;
    const id = `ra_${nextId()}`;
    const approvalDeadline = immediateActivate ? undefined : new Date(nowMs + APPROVAL_TTL_MS).toISOString();
    const statementCid = immediateActivate
      ? signRoleStatementAttachment({
          statementType: 'grant',
          assignmentId: id,
          subjectDid: input.subjectDid,
          tenantScope,
          role: 'admin',
          issuedAt: nowIso,
        })
      : undefined;

    const assignment: RoleAssignment = {
      id,
      tenantScope,
      subjectDid: input.subjectDid,
      role: 'admin',
      status: immediateActivate ? 'active' : 'pending_approval',
      grantedAt: nowIso,
      proposedBy: proposerDid,
      proposedAt: nowIso,
      ...(approvalDeadline !== undefined ? { approvalDeadline } : {}),
      ...(statementCid !== undefined
        ? { statementId: statementCid }
        : input.idempotencyKey
          ? { statementId: `idem:${hashIdempotencyKey(input.idempotencyKey)}` }
          : {}),
      via: 'propose',
      breakGlass: false,
    };

    const putRes = repo.put(id, assignment, { expectedRevision: 0 });
    if (!putRes.ok) return putRes;

    const recIdem = recordRoleIdempotency(tx, proposerDid, 'security.roleassignment.propose', input.idempotencyKey, id);
    if (!recIdem.ok) return recIdem;

    const auditRes = audit.appendEntry(tx, {
      actorIdentifier: proposerDid,
      capability: 'security.roleassignment.propose',
      resourceType: 'RoleAssignment',
      resourceId: id,
      outcome: 'allow',
      reason: immediateActivate ? 'single_admin_auto_activate' : 'pending_two_person_approval',
      idempotencyKey: input.idempotencyKey,
    });
    if (!auditRes.ok) return err(appError('DEPENDENCY_UNAVAILABLE', { params: { cause: auditRes.error.code } }));

    if (immediateActivate) {
      options.onInvalidateSubject?.(input.subjectDid, tenantScope);
    }

    return ok({
      data: assignment,
      assignedEvents: immediateActivate
        ? [
            {
              assignmentId: id,
              subjectDid: input.subjectDid,
              tenantScope,
              role: 'admin',
              via: 'propose',
              breakGlass: false,
              grantedAt: nowIso,
              ...(statementCid !== undefined ? { statementCid } : {}),
            },
          ]
        : [],
      revokedEvents: [],
    });
  };

  const approveRole: RoleService['approveRole'] = async (tx, actor, input) => {
    const adminCheck = requireRelayAdminInTx(tx, actor);
    if (!adminCheck.ok) return adminCheck;
    const approverDid = adminCheck.value;

    const repo = tx.repo(roleAssignmentRepo);
    const got = repo.get(input.assignmentId);
    if (!got) {
      return err(appError('NOT_FOUND'));
    }
    if (input.expectedRevision !== undefined && got.revision !== input.expectedRevision) {
      return err(appError('CONFLICT_REVISION', { params: { expected: input.expectedRevision, actual: got.revision, currentRevision: got.revision } }));
    }
    const existing = got.data;
    if (existing.status === 'active' && input.idempotencyKey) {
      return ok({ data: existing, assignedEvents: [], revokedEvents: [] });
    }
    if (existing.status !== 'pending_approval') {
      return err(appError('CONFLICT_STATE', { params: { status: existing.status } }));
    }

    const nowMs = clock.now();
    const nowIso = clock.iso();
    if (existing.approvalDeadline && Date.parse(existing.approvalDeadline) <= nowMs) {
      return err(appError('EXPIRED', { params: { reason: 'approval_expired' } }));
    }

    // Two-person invariant: approver must differ from proposer AND subject.
    if (approverDid === existing.proposedBy || approverDid === existing.subjectDid) {
      return err(
        securityAuthorizationErrors.make('SECURITY_APPROVAL_REQUIRED', {
          params: { reason: 'distinct_admin_required', assignmentId: existing.id },
        }),
      );
    }

    if (!input.approvalSignature) {
      return err(
        securityAuthorizationErrors.make('SECURITY_APPROVAL_REQUIRED', {
          params: { reason: 'signed_approval_required', assignmentId: existing.id },
        }),
      );
    }

    if (
      input.approvalSignature.approverDid !== approverDid ||
      input.approvalSignature.approverDid === existing.proposedBy ||
      !verifyRoleApprovalSignature(input.approvalSignature, {
        assignmentId: existing.id,
        subjectDid: existing.subjectDid,
        tenantScope: existing.tenantScope,
        role: existing.role,
      })
    ) {
      return err(securityAuthorizationErrors.make('SECURITY_APPROVAL_REQUIRED', { params: { reason: 'invalid_approval_signature' } }));
    }

    const statementCid = signRoleStatementAttachment({
      statementType: 'grant',
      assignmentId: existing.id,
      subjectDid: existing.subjectDid,
      tenantScope: existing.tenantScope,
      role: existing.role,
      issuedAt: nowIso,
      approvedBy: approverDid,
    });

    const updated: RoleAssignment = {
      ...existing,
      status: 'active',
      approvedBy: approverDid,
      approvedAt: nowIso,
      approvalStatementCid: input.approvalSignature.id,
      ...(statementCid !== undefined ? { statementId: statementCid } : {}),
      via: 'approve',
    };
    const putRes = repo.put(existing.id, updated, { expectedRevision: got.revision });
    if (!putRes.ok) return putRes;

    const auditRes = audit.appendEntry(tx, {
      actorIdentifier: approverDid,
      capability: 'security.roleassignment.approve',
      resourceType: 'RoleAssignment',
      resourceId: existing.id,
      outcome: 'allow',
      idempotencyKey: input.idempotencyKey,
    });
    if (!auditRes.ok) return err(appError('DEPENDENCY_UNAVAILABLE', { params: { cause: auditRes.error.code } }));
    options.onInvalidateSubject?.(existing.subjectDid, existing.tenantScope);

    return ok({
      data: updated,
      assignedEvents: [
        {
          assignmentId: existing.id,
          subjectDid: existing.subjectDid,
          tenantScope: existing.tenantScope,
          role: existing.role,
          ...(statementCid !== undefined ? { statementCid } : {}),
          via: 'approve',
          breakGlass: false,
          grantedAt: nowIso,
        },
      ],
      revokedEvents: [],
    });
  };

  const activateImport: RoleService['activateImport'] = async (tx, actor, input) => {
    const approverDid = actorDidOf(actor);
    if (!approverDid) return err(appError('UNAUTHENTICATED'));

    const actorRoleRes = resolveHighestRole(tx, approverDid, 'relay');
    if (!actorRoleRes.ok) return actorRoleRes;
    if (actorRoleRes.value !== 'admin') {
      return err(appError('FORBIDDEN', { params: { reason: 'admin_required' } }));
    }

    const repo = tx.repo(roleAssignmentRepo);
    const got = repo.get(input.assignmentId);
    if (!got) {
      return err(appError('NOT_FOUND'));
    }
    if (input.expectedRevision !== undefined && got.revision !== input.expectedRevision) {
      return err(appError('CONFLICT_REVISION', { params: { expected: input.expectedRevision, actual: got.revision, currentRevision: got.revision } }));
    }
    const existing = got.data;
    if (existing.status !== 'imported_inactive') {
      return err(appError('CONFLICT_STATE', { params: { status: existing.status } }));
    }

    // Re-validate imported record against V01 & V02 (V09).
    const nowIso = clock.iso();
    const recheck = await validateRolePairAndExpiry(tx, {
      role: existing.role,
      rawScope: existing.tenantScope,
      subjectDid: existing.subjectDid,
      expiresAt: existing.expiresAt,
    });
    if (!recheck.ok) return recheck;

    if (
      input.approvalSignature &&
      !verifyRoleApprovalSignature(input.approvalSignature, {
        assignmentId: existing.id,
        subjectDid: existing.subjectDid,
        tenantScope: existing.tenantScope,
        role: existing.role,
      })
    ) {
      return err(appError('FORBIDDEN', { params: { reason: 'invalid_approval_signature' } }));
    }

    const statementCid = signRoleStatementAttachment({
      statementType: 'grant',
      assignmentId: existing.id,
      subjectDid: existing.subjectDid,
      tenantScope: existing.tenantScope,
      role: existing.role,
      issuedAt: nowIso,
      ...(existing.expiresAt !== undefined ? { expiresAt: existing.expiresAt } : {}),
      approvedBy: approverDid,
    });

    const updated: RoleAssignment = {
      ...existing,
      status: 'active',
      approvedBy: approverDid,
      approvedAt: nowIso,
      ...(statementCid !== undefined ? { statementId: statementCid } : {}),
    };
    const putRes = repo.put(existing.id, updated, { expectedRevision: got.revision });
    if (!putRes.ok) return putRes;

    const auditRes = audit.appendEntry(tx, {
      actorIdentifier: approverDid,
      capability: 'security.roleassignment.activate_import',
      resourceType: 'RoleAssignment',
      resourceId: existing.id,
      outcome: 'allow',
      idempotencyKey: input.idempotencyKey,
    });
    if (!auditRes.ok) return err(appError('DEPENDENCY_UNAVAILABLE', { params: { cause: auditRes.error.code } }));
    options.onInvalidateSubject?.(existing.subjectDid, existing.tenantScope);

    return ok({
      data: updated,
      assignedEvents: [
        {
          assignmentId: existing.id,
          subjectDid: existing.subjectDid,
          tenantScope: existing.tenantScope,
          role: existing.role,
          via: updated.via,
          breakGlass: false,
          grantedAt: nowIso,
          ...(updated.expiresAt !== undefined ? { expiresAt: updated.expiresAt } : {}),
          ...(statementCid !== undefined ? { statementCid } : {}),
        },
      ],
      revokedEvents: [],
    });
  };

  const runBootstrapTenant = async (
    tx: WriteScope,
    tenantId: string | undefined,
    operatorKeys: readonly string[] | undefined,
    adminKey: string | undefined,
    cli: BootstrapCliContext | undefined,
    actingAdminDid?: string,
  ): Promise<Result<RoleCommandResult<BootstrapTenantResult>, AppError>> => {
    const repo = tx.repo(roleAssignmentRepo);
    const nowMs = clock.now();
    const nowIso = clock.iso();
    const assignedEvents: RoleAssignedEventPayload[] = [];
    const operatorAssignments: RoleAssignment[] = [];
    let adminAssignment: RoleAssignment | undefined;

    if (tenantId !== undefined) {
      const scope = normalizeTenantScope(tenantId);
      if (!scope.startsWith('tenant:')) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'tenantId', code: 'INVALID_TENANT_ID' }] }));
      }
      if (!operatorKeys || operatorKeys.length < 1 || operatorKeys.length > 10) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'operatorKeys', code: 'OPERATOR_KEYS_COUNT' }] }));
      }
      const uniqueOps = new Set(operatorKeys);
      if (uniqueOps.size !== operatorKeys.length) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'operatorKeys', code: 'DUPLICATE_OPERATOR_KEY' }] }));
      }

      // V12: no existing live assignments for tenant:<tenantId>.
      const existingInTenant = repo.query({ where: { tenantScope: scope }, limit: 100 });
      if (!existingInTenant.ok) return existingInTenant;
      if (existingInTenant.value.items.some((r) => r.data.status !== 'revoked' && r.data.status !== 'expired')) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'tenantId', code: 'TENANT_ALREADY_BOOTSTRAPPED' }] }));
      }

      const resolvedActingAdmin = actingAdminDid ?? cli?.actingAdminDid;
      let fallbackAdminDid = resolvedActingAdmin;
      if (!fallbackAdminDid && !cli?.osUser) {
        const activeList = repo.query({ where: { tenantScope: 'relay', status: 'active' }, limit: 50 });
        if (activeList.ok) {
          const firstAdmin = activeList.value.items.find((r) => r.data.role === 'admin' && isLiveActiveAt(r.data, nowMs));
          fallbackAdminDid = firstAdmin?.data.subjectDid;
        }
      }

      const defaultExpiresAt = new Date(nowMs + MAX_ROLE_EXPIRY_MS).toISOString();
      for (const opKey of operatorKeys) {
        const valRes = await validateRolePairAndExpiry(tx, {
          role: 'operator',
          rawScope: scope,
          subjectDid: opKey,
          expiresAt: defaultExpiresAt,
        });
        if (!valRes.ok) return valRes;

        const id = `ra_${nextId()}`;
        const via: RoleAssignment['via'] = !cli?.osUser && fallbackAdminDid ? 'assign' : 'bootstrap';
        const opAssign: RoleAssignment = {
          id,
          tenantScope: scope,
          subjectDid: opKey,
          role: 'operator',
          status: 'active',
          grantedAt: nowIso,
          expiresAt: defaultExpiresAt,
          ...(fallbackAdminDid && via === 'assign' ? { approvedBy: fallbackAdminDid, approvedAt: nowIso } : {}),
          via,
          breakGlass: false,
        };
        const putRes = repo.put(id, opAssign, { expectedRevision: 0 });
        if (!putRes.ok) return putRes;
        operatorAssignments.push(opAssign);

        const auditRes = audit.appendEntry(tx, {
          actorIdentifier: cli?.osUser ?? fallbackAdminDid ?? opKey,
          capability: 'security.roleassignment.bootstrap',
          resourceType: 'RoleAssignment',
          resourceId: id,
          outcome: 'allow',
          reason: cli?.osUser ? 'cli_bootstrap' : 'admin_assign',
          tenantId,
        });
        if (!auditRes.ok) return err(appError('DEPENDENCY_UNAVAILABLE'));

        assignedEvents.push({
          assignmentId: id,
          subjectDid: opKey,
          tenantScope: scope,
          role: 'operator',
          via,
          breakGlass: false,
          grantedAt: nowIso,
          expiresAt: defaultExpiresAt,
        });
        options.onInvalidateSubject?.(opKey, scope);
      }
    }

    if (adminKey !== undefined) {
      try {
        if (typeof adminKey !== 'string' || !adminKey.startsWith('did:key:z') || publicKeyFromDid(adminKey).byteLength !== 32) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'adminKey', code: 'INVALID_DID_KEY' }] }));
        }
      } catch {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'adminKey', code: 'INVALID_DID_KEY' }] }));
      }
      const existingAdmins = countActiveRole(tx, 'admin', 'relay');
      if (!existingAdmins.ok) return existingAdmins;

      let via: 'bootstrap' | 'break_glass' = 'bootstrap';
      let breakGlass = false;
      if (existingAdmins.value > 0) {
        const reason = cli?.breakGlassReason;
        if (reason === undefined) {
          return err(
            securityAuthorizationErrors.make('SECURITY_BOOTSTRAP_REFUSED', {
              params: { reason: 'admin_already_exists' },
            }),
          );
        }
        const cpLen = codePointLength(reason);
        if (cpLen < 20 || cpLen > 500) {
          return err(
            securityAuthorizationErrors.make('SECURITY_BOOTSTRAP_REFUSED', {
              params: { reason: 'invalid_break_glass_reason_length' },
            }),
          );
        }
        via = 'break_glass';
        breakGlass = true;
      }

      const id = `ra_${nextId()}`;
      const assignment: RoleAssignment = {
        id,
        tenantScope: 'relay',
        subjectDid: adminKey,
        role: 'admin',
        status: 'active',
        grantedAt: nowIso,
        via,
        breakGlass,
      };
      const putRes = repo.put(id, assignment, { expectedRevision: 0 });
      if (!putRes.ok) return putRes;
      adminAssignment = assignment;

      const auditRes = audit.appendEntry(tx, {
        actorIdentifier: cli?.osUser ?? adminKey,
        capability: 'security.roleassignment.bootstrap',
        resourceType: 'RoleAssignment',
        resourceId: id,
        outcome: 'allow',
        reason: breakGlass ? `break_glass:${cli?.breakGlassReason}` : 'cli_bootstrap',
      });
      if (!auditRes.ok) return err(appError('DEPENDENCY_UNAVAILABLE'));

      assignedEvents.push({
        assignmentId: id,
        subjectDid: adminKey,
        tenantScope: 'relay',
        role: 'admin',
        via,
        breakGlass,
        grantedAt: nowIso,
      });
      options.onInvalidateSubject?.(adminKey, 'relay');
    }

    return ok({
      data: {
        ...(adminAssignment ? { adminAssignment } : {}),
        operatorAssignments,
      },
      assignedEvents,
      revokedEvents: [],
    });
  };

  const bootstrap: RoleService['bootstrap'] = async (tx, input, context = {}) => {
    if (context.origin === 'remote' || context.surface === 'relay') {
      return err(appError('NOT_FOUND'));
    }

    const adminKey = input.adminKey ?? (input.role !== 'operator' ? input.subjectDid : undefined);
    const operatorKeys =
      input.operatorKeys ?? (input.role === 'operator' && input.subjectDid ? [input.subjectDid] : undefined);
    const tenantId =
      input.tenantId ??
      (input.tenantScope && input.tenantScope.startsWith('tenant:') ? input.tenantScope.slice(7) : undefined);

    if (!adminKey && !tenantId) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'adminKey', code: 'MISSING_BOOTSTRAP_TARGET' }] }));
    }

    const osUser = input.osUser ?? context.actorIdentifier ?? 'local-cli';
    return runBootstrapTenant(
      tx,
      tenantId,
      operatorKeys,
      adminKey,
      { osUser, ...(input.breakGlassReason !== undefined ? { breakGlassReason: input.breakGlassReason } : {}) },
    );
  };

  const revokeRole: RoleService['revokeRole'] = async (tx, actor, input) => {
    const adminCheck = requireRelayAdminInTx(tx, actor);
    if (!adminCheck.ok) return adminCheck;
    const actorId = adminCheck.value;

    const repo = tx.repo(roleAssignmentRepo);
    const got = repo.get(input.assignmentId);
    if (!got) {
      return err(appError('NOT_FOUND'));
    }
    if (input.expectedRevision !== undefined && got.revision !== input.expectedRevision) {
      return err(appError('CONFLICT_REVISION', { params: { expected: input.expectedRevision, actual: got.revision, currentRevision: got.revision } }));
    }
    const existing = got.data;
    if (existing.status === 'revoked') {
      if (input.idempotencyKey) {
        return ok({ data: existing, assignedEvents: [], revokedEvents: [] });
      }
      return err(appError('CONFLICT_STATE', { params: { status: existing.status } }));
    }
    if (existing.status === 'expired') {
      return err(appError('CONFLICT_STATE', { params: { status: existing.status } }));
    }

    const nowMs = clock.now();
    const isCurrentlyActive = isLiveActiveAt(existing, nowMs);
    if (isCurrentlyActive && existing.role === 'admin') {
      const rem = countActiveRole(tx, 'admin', existing.tenantScope, existing.id);
      if (!rem.ok) return rem;
      if (rem.value === 0) {
        return err(
          securityAuthorizationErrors.make('SECURITY_LAST_ADMIN', {
            params: { assignmentId: existing.id, tenantScope: existing.tenantScope },
          }),
        );
      }
    }
    if (isCurrentlyActive && existing.role === 'operator') {
      const rem = countActiveRole(tx, 'operator', existing.tenantScope, existing.id);
      if (!rem.ok) return rem;
      if (rem.value === 0) {
        return err(
          securityAuthorizationErrors.make('SECURITY_LAST_OPERATOR', {
            params: { assignmentId: existing.id, tenantScope: existing.tenantScope },
          }),
        );
      }
    }

    const nowIso = clock.iso();
    const statementCid = signRoleStatementAttachment({
      statementType: 'revoke',
      assignmentId: existing.id,
      subjectDid: existing.subjectDid,
      tenantScope: existing.tenantScope,
      role: existing.role,
      issuedAt: nowIso,
      reason: input.reason,
    });
    const updated: RoleAssignment = {
      ...existing,
      status: 'revoked',
      revokedAt: nowIso,
      revokedBy: actorId,
      revokeReason: input.reason,
      ...(statementCid !== undefined ? { statementId: statementCid } : {}),
    };

    const putRes = repo.put(existing.id, updated, { expectedRevision: got.revision });
    if (!putRes.ok) return putRes;

    const auditRes = audit.appendEntry(tx, {
      actorIdentifier: actorId,
      capability: 'security.roleassignment.revoke',
      resourceType: 'RoleAssignment',
      resourceId: existing.id,
      outcome: 'allow',
      reason: input.reason,
      tenantId: existing.tenantScope.startsWith('tenant:') ? existing.tenantScope.slice(7) : undefined,
      idempotencyKey: input.idempotencyKey,
    });
    if (!auditRes.ok) return err(appError('DEPENDENCY_UNAVAILABLE', { params: { cause: auditRes.error.code } }));
    options.onInvalidateSubject?.(existing.subjectDid, existing.tenantScope);

    return ok({
      data: updated,
      assignedEvents: [],
      revokedEvents: isCurrentlyActive
        ? [
            {
              assignmentId: existing.id,
              subjectDid: existing.subjectDid,
              tenantScope: existing.tenantScope,
              role: existing.role,
              reason: input.reason,
              revokedAt: nowIso,
              lastAdmin: false,
              lastOperator: false,
              ...(statementCid !== undefined ? { statementCid } : {}),
            },
          ]
        : [],
    });
  };

  const listAssignments: RoleService['listAssignments'] = (scope, filter = {}) => {
    const repo = scope.repo(roleAssignmentRepo);
    const limit = Math.max(1, Math.min(200, filter.limit ?? 50));
    const where: Partial<Record<'tenantScope' | 'subjectDid' | 'status', string>> = {};
    if (filter.tenantScope !== undefined) where['tenantScope'] = normalizeTenantScope(filter.tenantScope);
    if (filter.subjectDid !== undefined) where['subjectDid'] = filter.subjectDid;
    if (filter.status !== undefined) where['status'] = filter.status;

    const page = repo.query({
      ...(Object.keys(where).length > 0 ? { where } : {}),
      cursor: filter.cursor,
      limit,
    });
    if (!page.ok) return page;
    return ok({
      items: page.value.items.map((r) => r.data),
      ...(page.value.nextCursor !== undefined ? { nextCursor: page.value.nextCursor } : {}),
    });
  };

  const sweepExpired: RoleService['sweepExpired'] = (tx) => {
    const nowMs = clock.now();
    const nowIso = clock.iso();
    const repo = tx.repo(roleAssignmentRepo);
    const allRes = loadAllAssignments(tx);
    if (!allRes.ok) return allRes;
    const expiredAssignments: RoleAssignment[] = [];
    const revokedEvents: RoleRevokedEventPayload[] = [];

    for (const item of allRes.value) {
      // Never expire admins.
      const shouldExpireActive =
        item.role !== 'admin' &&
        item.status === 'active' &&
        item.expiresAt !== undefined &&
        Date.parse(item.expiresAt) <= nowMs;
      const shouldExpirePending =
        item.status === 'pending_approval' &&
        item.approvalDeadline !== undefined &&
        Date.parse(item.approvalDeadline) <= nowMs;

      if (!shouldExpireActive && !shouldExpirePending) continue;

      const got = repo.get(item.id);
      if (!got) continue;
      const updated: RoleAssignment = {
        ...item,
        status: 'expired',
        revokedAt: nowIso,
        revokeReason: shouldExpireActive ? 'expired' : 'approval_expired',
      };
      const putRes = repo.put(item.id, updated, { expectedRevision: got.revision });
      if (!putRes.ok) return putRes;
      expiredAssignments.push(updated);

      let lastOperator = false;
      if (shouldExpireActive && item.role === 'operator') {
        const rem = countActiveRole(tx, 'operator', item.tenantScope, item.id);
        if (!rem.ok) return rem;
        lastOperator = rem.value === 0;
        if (lastOperator) {
          options.logger?.warn('authz.last_operator_lost', { tenantScope: item.tenantScope, reason: 'expired' });
        }
      }

      if (shouldExpireActive) {
        revokedEvents.push({
          assignmentId: item.id,
          subjectDid: item.subjectDid,
          tenantScope: item.tenantScope,
          role: item.role,
          reason: 'expired',
          revokedAt: nowIso,
          lastAdmin: false,
          lastOperator,
        });
        options.onInvalidateSubject?.(item.subjectDid, item.tenantScope);
      }

      const auditRes = audit.appendEntry(tx, {
        actorIdentifier: 'system',
        capability: 'security.roleassignment.expire_sweep',
        resourceType: 'RoleAssignment',
        resourceId: item.id,
        outcome: 'allow',
        reason: updated.revokeReason,
        tenantId: item.tenantScope.startsWith('tenant:') ? item.tenantScope.slice(7) : undefined,
      });
      if (!auditRes.ok) return auditRes;
    }

    return ok({ expiredAssignments, revokedEvents });
  };

  const handleSubjectContested: RoleService['handleSubjectContested'] = (tx, params) => {
    const nowIso = clock.iso();
    const repo = tx.repo(roleAssignmentRepo);
    const matching = repo.query({ where: { subjectDid: params.subjectDid }, limit: 500 });
    if (!matching.ok) return matching;
    const reason = params.reason ?? 'subject_contested';
    let revokedCount = 0;
    const revokedEvents: RoleRevokedEventPayload[] = [];

    for (const rec of matching.value.items) {
      const item = rec.data;
      if (item.status === 'revoked' || item.status === 'expired') continue;
      const got = repo.get(item.id);
      if (!got) continue;
      const wasActive = item.status === 'active';
      const updated: RoleAssignment = {
        ...item,
        status: 'revoked',
        revokedAt: nowIso,
        revokedBy: 'system',
        revokeReason: reason,
      };
      const putRes = repo.put(item.id, updated, { expectedRevision: got.revision });
      if (!putRes.ok) return putRes;
      revokedCount += 1;

      let lastAdmin = false;
      if (wasActive && item.role === 'admin') {
        const rem = countActiveRole(tx, 'admin', item.tenantScope, item.id);
        if (!rem.ok) return rem;
        lastAdmin = rem.value === 0;
      }

      let lastOperator = false;
      if (wasActive && item.role === 'operator') {
        const rem = countActiveRole(tx, 'operator', item.tenantScope, item.id);
        if (!rem.ok) return rem;
        lastOperator = rem.value === 0;
      }

      if (wasActive) {
        revokedEvents.push({
          assignmentId: item.id,
          subjectDid: item.subjectDid,
          tenantScope: item.tenantScope,
          role: item.role,
          reason,
          revokedAt: nowIso,
          lastAdmin,
          lastOperator,
        });
      }

      const auditRes = audit.appendEntry(tx, {
        actorIdentifier: 'system',
        capability: 'security.roleassignment.contested_revoke',
        resourceType: 'RoleAssignment',
        resourceId: item.id,
        outcome: 'allow',
        reason,
        tenantId: item.tenantScope.startsWith('tenant:') ? item.tenantScope.slice(7) : undefined,
      });
      if (!auditRes.ok) return auditRes;
      options.onInvalidateSubject?.(item.subjectDid, item.tenantScope);
    }

    return ok({ revokedCount, revokedEvents });
  };

  const handleSubjectErased: RoleService['handleSubjectErased'] = (tx, params) => {
    const nowIso = clock.iso();
    const repo = tx.repo(roleAssignmentRepo);
    const matching = repo.query({ where: { subjectDid: params.subjectDid }, limit: 500 });
    if (!matching.ok) return matching;
    const erasedPlaceholder = `erased:${hashIdempotencyKey(params.subjectDid).slice(0, 16)}`;
    let revokedCount = 0;
    let scrubbedCount = 0;
    const revokedEvents: RoleRevokedEventPayload[] = [];

    for (const rec of matching.value.items) {
      const item = rec.data;
      const got = repo.get(item.id);
      if (!got) continue;
      const wasLive = item.status !== 'revoked' && item.status !== 'expired';
      const wasActive = item.status === 'active';
      const updated: RoleAssignment = {
        ...item,
        subjectDid: erasedPlaceholder,
        ...(wasLive
          ? {
              status: 'revoked' as RoleAssignmentStatus,
              revokedAt: nowIso,
              revokedBy: 'system',
              revokeReason: 'subject_erased',
            }
          : {}),
      };
      const putRes = repo.put(item.id, updated, { expectedRevision: got.revision });
      if (!putRes.ok) return putRes;
      scrubbedCount += 1;
      if (wasLive) revokedCount += 1;

      let lastAdmin = false;
      if (wasActive && item.role === 'admin') {
        const rem = countActiveRole(tx, 'admin', item.tenantScope, item.id);
        if (!rem.ok) return rem;
        lastAdmin = rem.value === 0;
      }

      let lastOperator = false;
      if (wasActive && item.role === 'operator') {
        const rem = countActiveRole(tx, 'operator', item.tenantScope, item.id);
        if (!rem.ok) return rem;
        lastOperator = rem.value === 0;
      }
      if (wasActive) {
        revokedEvents.push({
          assignmentId: item.id,
          subjectDid: params.subjectDid,
          tenantScope: item.tenantScope,
          role: item.role,
          reason: 'subject_erased',
          revokedAt: nowIso,
          lastAdmin,
          lastOperator,
        });
      }
      const auditRes = audit.appendEntry(tx, {
        actorIdentifier: 'system',
        capability: 'security.roleassignment.erase_scrub',
        resourceType: 'RoleAssignment',
        resourceId: item.id,
        outcome: 'allow',
        reason: 'subject_erased',
        tenantId: item.tenantScope.startsWith('tenant:') ? item.tenantScope.slice(7) : undefined,
      });
      if (!auditRes.ok) return auditRes;
      options.onInvalidateSubject?.(params.subjectDid, item.tenantScope);
    }

    return ok({ revokedCount, scrubbedCount, revokedEvents });
  };

  const handleKeyStatusEvent: RoleService['handleKeyStatusEvent'] = (tx, params) => {
    const repo = tx.repo(keyStatusRepo);
    const id = `key_${params.keyId}`;
    const existing = repo.get(id);
    const next: KeyStatusRecord = {
      id,
      keyId: params.keyId,
      ...(params.subjectDid !== undefined ? { subjectDid: params.subjectDid } : {}),
      status: params.status,
      updatedAt: clock.iso(),
      ...(params.reason !== undefined ? { reason: params.reason } : {}),
    };
    const putRes = repo.put(id, next, { expectedRevision: existing ? existing.revision : 0 });
    if (!putRes.ok) return putRes;
    return ok(next);
  };

  const exportAssignments: RoleService['exportAssignments'] = (scope) => {
    return loadAllAssignments(scope);
  };

  const importAssignments: RoleService['importAssignments'] = (tx, entries) => {
    const repo = tx.repo(roleAssignmentRepo);
    let importedCount = 0;
    for (const raw of entries) {
      if (typeof raw !== 'object' || raw === null) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'entries', code: 'INVALID_ENTRY' }] }));
      }
      const r = raw as Record<string, unknown>;
      if (
        typeof r['subjectDid'] !== 'string' ||
        typeof r['tenantScope'] !== 'string' ||
        typeof r['role'] !== 'string' ||
        typeof r['grantedAt'] !== 'string' ||
        !['member', 'moderator', 'operator', 'relay_operator', 'admin'].includes(r['role'])
      ) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'entries', code: 'INVALID_ROLE_ASSIGNMENT' }] }));
      }

      const normScope = normalizeTenantScope(r['tenantScope']);
      const roleVal = r['role'] as Role;
      const dupLive = hasDuplicateLiveRole(tx, normScope, r['subjectDid'], roleVal);
      if (!dupLive.ok) return dupLive;
      if (dupLive.value) {
        return err(
          appError('CONFLICT_STATE', {
            params: { reason: 'duplicate_live_role', tenantScope: normScope, subjectDid: r['subjectDid'], role: roleVal },
          }),
        );
      }

      const id = typeof r['id'] === 'string' && r['id'].length > 0 ? r['id'] : `ra_imp_${nextId()}`;
      const existing = repo.get(id);
      if (existing) continue;

      const record: RoleAssignment = {
        id,
        tenantScope: normScope,
        subjectDid: r['subjectDid'],
        role: roleVal,
        status: 'imported_inactive',
        grantedAt: r['grantedAt'],
        ...(typeof r['expiresAt'] === 'string' ? { expiresAt: r['expiresAt'] } : {}),
        ...(typeof r['statementId'] === 'string' ? { statementId: r['statementId'] } : {}),
        via: 'import',
        breakGlass: false,
      };
      const putRes = repo.put(id, record, { expectedRevision: 0 });
      if (!putRes.ok) return putRes;
      importedCount += 1;
    }

    const auditRes = audit.appendEntry(tx, {
      actorIdentifier: 'system',
      capability: 'security.roleassignment.import',
      resourceType: 'RoleAssignment',
      outcome: 'allow',
      reason: `imported_${importedCount}_inactive`,
    });
    if (!auditRes.ok) return auditRes;
    return ok({ importedCount });
  };

  const archiveTenant: RoleBootstrapPort['archiveTenant'] = async (tx, tenantId, actor) => {
    const scope = normalizeTenantScope(tenantId);
    const repo = tx.repo(roleAssignmentRepo);
    const allInScope = repo.query({ where: { tenantScope: scope }, limit: 500 });
    if (!allInScope.ok) return allInScope;
    const nowIso = clock.iso();
    let revokedCount = 0;
    const revokedEvents: RoleRevokedEventPayload[] = [];

    for (const rec of allInScope.value.items) {
      const item = rec.data;
      if (item.status === 'revoked' || item.status === 'expired') continue;
      const got = repo.get(item.id);
      if (!got) continue;
      const wasActive = item.status === 'active';
      const updated: RoleAssignment = {
        ...item,
        status: 'revoked',
        revokedAt: nowIso,
        revokedBy: actor?.subjectDid ?? 'system',
        revokeReason: 'tenant_archived',
      };
      const putRes = repo.put(item.id, updated, { expectedRevision: got.revision });
      if (!putRes.ok) return putRes;
      revokedCount += 1;

      if (wasActive) {
        revokedEvents.push({
          assignmentId: item.id,
          subjectDid: item.subjectDid,
          tenantScope: scope,
          role: item.role,
          reason: 'tenant_archived',
          revokedAt: nowIso,
          lastAdmin: false,
          lastOperator: item.role === 'operator',
        });
      }

      const auditRes = audit.appendEntry(tx, {
        actorIdentifier: actor?.subjectDid ?? 'system',
        ...(actor?.actorKey !== undefined ? { actorKey: actor.actorKey } : {}),
        capability: 'security.roleassignment.tenant_archive_revoke',
        resourceType: 'RoleAssignment',
        resourceId: item.id,
        outcome: 'allow',
        reason: 'tenant_archived',
        tenantId: scope.startsWith('tenant:') ? scope.slice(7) : scope,
      });
      if (!auditRes.ok) return auditRes;
      options.onInvalidateSubject?.(item.subjectDid, scope);
    }

    return ok({ revokedCount, revokedEvents });
  };

  const bootstrapPort: RoleBootstrapPort = {
    bootstrapTenant: async (tx, tenantId, operatorKeys, adminKey, cli, actingAdminDid) => {
      const res = await runBootstrapTenant(tx, tenantId, operatorKeys, adminKey, cli, actingAdminDid);
      return res.ok ? ok(res.value.data) : res;
    },
    bootstrap: async (params) => {
      const cli =
        params.osUser || params.breakGlassReason || params.actingAdminDid
          ? {
              ...(params.osUser !== undefined ? { osUser: params.osUser } : {}),
              ...(params.breakGlassReason !== undefined ? { breakGlassReason: params.breakGlassReason } : {}),
              ...(params.actingAdminDid !== undefined ? { actingAdminDid: params.actingAdminDid } : {}),
            }
          : undefined;
      const res = await runBootstrapTenant(
        params.tx,
        params.tenantId,
        params.operatorKeys,
        params.adminKey,
        cli,
        params.actingAdminDid,
      );
      return res.ok ? ok(res.value.data) : res;
    },
    archiveTenant,
  };

  const resolveSubjectBestWithScope = (
    storage: Storage,
    tenantId: string,
    subjectDid: string,
    tenantScope: string,
    atMs?: number,
  ) =>
    storage.transaction(async (tx) => {
      const now = atMs ?? clock.now();
      const normTarget = normalizeTenantScope(tenantScope);
      const slot = roleAssignmentRepo.slots['subjectDid']!;
      let best: { readonly role: Role; readonly tenantScope: string } | null = null;
      let afterCursor: { readonly value: string | null; readonly id: string } | undefined;
      while (true) {
        const rows = tx.records.query<RoleAssignment>({
          tenant: tenantId,
          type: roleAssignmentRepo.type,
          filters: [{ slot, op: 'eq', value: subjectDid }],
          orderSlot: 0,
          dir: 'asc',
          after: afterCursor,
          limit: 200,
        });
        for (const rec of rows) {
          const a = rec.data;
          if (!isLiveActiveAt(a, now)) continue;
          const aScope = normalizeTenantScope(a.tenantScope);
          const scopeMatch = aScope === normTarget || aScope === 'relay';
          if (!scopeMatch) continue;
          if (
            !best ||
            ROLE_RANK[a.role] > ROLE_RANK[best.role] ||
            (ROLE_RANK[a.role] === ROLE_RANK[best.role] && aScope === 'relay' && best.tenantScope !== 'relay')
          ) {
            best = { role: a.role, tenantScope: aScope };
          }
        }
        if (rows.length < 200) break;
        afterCursor = { value: null, id: rows[rows.length - 1]!.id };
      }
      return ok(best);
    }, { mode: 'read' });

  const createRoleResolverPort = (storage: Storage, tenantId: string = 'default') => ({
    roleFor: async (subjectDid: string, tenantScope: string, atMs?: number): Promise<Role | null> => {
      const res = await resolveSubjectBestWithScope(storage, tenantId, subjectDid, tenantScope, atMs);
      return res.ok && res.value ? res.value.role : null;
    },
    roleWithScopeFor: async (
      subjectDid: string,
      tenantScope: string,
      atMs?: number,
    ): Promise<{ readonly role: Role; readonly tenantScope: string } | null> => {
      const res = await resolveSubjectBestWithScope(storage, tenantId, subjectDid, tenantScope, atMs);
      return res.ok ? res.value : null;
    },
  });

  const createKeyStatusPort = (storage: Storage, tenantId: string = 'default'): KeyStatusPort => ({
    keyStatus: async (keyId) => {
      const res = await storage.transaction(async (tx) => {
        const rec = tx.records.get<KeyStatusRecord>(tenantId, keyStatusRepo.type, `key_${keyId}`);
        return ok<KeyStatusValue>(rec ? rec.data.status : 'unknown');
      }, { mode: 'read' });
      return res.ok ? res.value : 'unknown';
    },
    ownerDidForKey: async (keyId) => {
      const res = await storage.transaction(async (tx) => {
        const rec = tx.records.get<KeyStatusRecord>(tenantId, keyStatusRepo.type, `key_${keyId}`);
        return ok<string | undefined>(rec?.data.subjectDid);
      }, { mode: 'read' });
      return res.ok ? res.value : undefined;
    },
  });

  return {
    assignRole,
    proposeRole,
    approveRole,
    activateImport,
    bootstrap,
    revokeRole,
    listAssignments,
    sweepExpired,
    handleSubjectContested,
    handleSubjectErased,
    handleKeyStatusEvent,
    exportAssignments,
    importAssignments,
    createRoleResolverPort,
    createKeyStatusPort,
    bootstrapPort,
  };
}
