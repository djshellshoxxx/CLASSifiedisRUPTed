// Pure authorization evaluator (authorize), startup CapabilityRegistry, CTR-FED-001 statement authorization,
// and Vault/Relay AuthzPort adapters with <= 60s TTL cache (F16.S01.M01 / PS-126).
// 100% isomorphic: zero node: imports.
import {
  appError,
  createSystemClock,
  err,
  ok,
  z,
  type Actor,
  type AppError,
  type AuthzContext,
  type AuthzDecision,
  type AuthzPort,
  type Clock,
  type Logger,
  type MetricsRegistry,
  type ResourceRef,
  type Result,
} from '@classrup/kernel';
import {
  AUDIT_CATEGORIES,
  CAPABILITY_SURFACES,
  MAX_ROLE_CACHE_TTL_MS,
  ROLE_RANK,
  ROLES,
  type AuditCategory,
  type CapabilitySurface,
  type KeyStatusPort,
  type Role,
  type RoleResolverPort,
  type StatementAuthzOutcome,
} from './types.ts';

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
  readonly allowVaultOwnerRead?: boolean;
  readonly allowSystem?: boolean;
  readonly requiresApproval?: boolean;
  readonly hiddenOverRemote?: boolean;
  readonly rateLimitBucket?: string;
  readonly description?: string;
}

const capabilityEntrySchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,5}$/),
  module: z.string().regex(/^F\d+\.S\d+\.M\d+$/),
  surface: z.enum(CAPABILITY_SURFACES),
  minRole: z.enum(['anonymous', ...ROLES] as const),
  auditCategory: z.enum(AUDIT_CATEGORIES),
  allowedRoles: z.array(z.enum(ROLES)).optional(),
  scopeConstraint: z.enum(['relay', 'tenant', 'either']).optional(),
  allowOwner: z.boolean().optional(),
  allowVaultOwnerRead: z.boolean().optional(),
  allowSystem: z.boolean().optional(),
  requiresApproval: z.boolean().optional(),
  hiddenOverRemote: z.boolean().optional(),
  rateLimitBucket: z.string().min(1).max(64).optional(),
  description: z.string().max(240).optional(),
});

/** Canonical F16.S01.M01 capabilities plus standard Vault/Relay platform capability definitions (T24). */
export const DEFAULT_CAPABILITY_ENTRIES: readonly CapabilityDefinitionEntry[] = Object.freeze([
  {
    name: 'security.roleassignment.assign',
    module: 'F16.S01.M01',
    surface: 'shared',
    minRole: 'admin',
    allowedRoles: ['admin'],
    scopeConstraint: 'relay',
    auditCategory: 'audit_privileged',
    description: 'Assign moderator, operator, or relay_operator roles by active relay-scope admin.',
  },
  {
    name: 'security.roleassignment.propose',
    module: 'F16.S01.M01',
    surface: 'shared',
    minRole: 'admin',
    allowedRoles: ['admin'],
    scopeConstraint: 'relay',
    auditCategory: 'audit_privileged',
    description: 'Propose admin role assignment subject to two-person approval.',
  },
  {
    name: 'security.roleassignment.approve',
    module: 'F16.S01.M01',
    surface: 'shared',
    minRole: 'admin',
    allowedRoles: ['admin'],
    scopeConstraint: 'relay',
    auditCategory: 'audit_privileged',
    requiresApproval: true,
    description: 'Approve pending admin role assignment by a distinct second admin.',
  },
  {
    name: 'security.roleassignment.activate_import',
    module: 'F16.S01.M01',
    surface: 'shared',
    minRole: 'admin',
    allowedRoles: ['admin'],
    scopeConstraint: 'relay',
    auditCategory: 'audit_privileged',
    description: 'Activate an imported_inactive role assignment with explicit admin confirmation.',
  },
  {
    name: 'security.roleassignment.bootstrap',
    module: 'F16.S01.M01',
    surface: 'vault',
    minRole: 'operator',
    auditCategory: 'audit_privileged',
    hiddenOverRemote: true,
    description: 'Local CLI/in-process bootstrap of first admin or tenant operator.',
  },
  {
    name: 'security.roleassignment.revoke',
    module: 'F16.S01.M01',
    surface: 'shared',
    minRole: 'admin',
    allowedRoles: ['admin'],
    scopeConstraint: 'relay',
    auditCategory: 'audit_privileged',
    description: 'Revoke an active or pending role assignment while enforcing last-admin/operator guards.',
  },
  {
    name: 'security.roleassignment.list',
    module: 'F16.S01.M01',
    surface: 'shared',
    minRole: 'relay_operator',
    allowedRoles: ['relay_operator', 'admin'],
    scopeConstraint: 'relay',
    auditCategory: 'audit_denied_read',
    description: 'List role assignments in relay scope.',
  },
  {
    name: 'security.auditentry.list',
    module: 'F16.S01.M01',
    surface: 'shared',
    minRole: 'relay_operator',
    allowedRoles: ['relay_operator', 'admin'],
    scopeConstraint: 'relay',
    allowVaultOwnerRead: true,
    auditCategory: 'audit_denied_read',
    description: 'List tamper-evident security audit log entries (relay_operator/admin on relay; vault owner locally).',
  },
  {
    name: 'security.auditentry.verify_chain',
    module: 'F16.S01.M01',
    surface: 'shared',
    minRole: 'relay_operator',
    allowedRoles: ['relay_operator', 'admin'],
    scopeConstraint: 'relay',
    allowVaultOwnerRead: true,
    auditCategory: 'audit_denied_read',
    description: 'Verify hash chain and anchor signatures across security audit log.',
  },
  {
    name: 'security.auditentry.list_anchors',
    module: 'F16.S01.M01',
    surface: 'shared',
    minRole: 'relay_operator',
    allowedRoles: ['relay_operator', 'admin'],
    scopeConstraint: 'relay',
    allowVaultOwnerRead: true,
    auditCategory: 'audit_denied_read',
    description: 'List published audit chain checkpoint anchors.',
  },
  // Standard Relay-wide operational capabilities (PS-126-05.R05, T24) + Vault sample capability (T21).
  {
    name: 'platform.relay_identity.rotate',
    module: 'F16.S01.M01',
    surface: 'relay',
    minRole: 'relay_operator',
    allowedRoles: ['relay_operator', 'admin'],
    scopeConstraint: 'relay',
    auditCategory: 'audit_privileged',
  },
  {
    name: 'platform.relay.read_status',
    module: 'F16.S01.M01',
    surface: 'relay',
    minRole: 'relay_operator',
    allowedRoles: ['relay_operator', 'admin'],
    scopeConstraint: 'relay',
    auditCategory: 'audit_denied_read',
  },
  {
    name: 'platform.backup.run',
    module: 'F16.S01.M01',
    surface: 'relay',
    minRole: 'relay_operator',
    allowedRoles: ['relay_operator', 'admin'],
    scopeConstraint: 'relay',
    auditCategory: 'audit_privileged',
  },
  {
    name: 'platform.recovery.read_plan',
    module: 'F16.S01.M01',
    surface: 'relay',
    minRole: 'relay_operator',
    allowedRoles: ['relay_operator', 'admin'],
    scopeConstraint: 'relay',
    auditCategory: 'audit_denied_read',
  },
  {
    name: 'platform.deadletter.replay',
    module: 'F16.S01.M01',
    surface: 'relay',
    minRole: 'relay_operator',
    allowedRoles: ['relay_operator', 'admin'],
    scopeConstraint: 'relay',
    auditCategory: 'audit_privileged',
  },
  {
    name: 'platform.tenant.configure',
    module: 'F16.S01.M01',
    surface: 'relay',
    minRole: 'operator',
    allowedRoles: ['operator', 'admin'],
    scopeConstraint: 'tenant',
    auditCategory: 'audit_privileged',
  },
  {
    name: 'vault.item.write',
    module: 'F16.S01.M01',
    surface: 'vault',
    minRole: 'member',
    allowOwner: true,
    auditCategory: 'audit_required_write',
  },
]);

export interface CapabilityRegistry {
  get(name: string): CapabilityDefinitionEntry | undefined;
  has(name: string): boolean;
  list(): readonly CapabilityDefinitionEntry[];
  verifyCompleteness(declaredNames: Iterable<string>): Result<void, AppError>;
}

/** Builds and validates a duplicate-free startup CapabilityRegistry. */
export function createCapabilityRegistry(
  entries: readonly CapabilityDefinitionEntry[] = DEFAULT_CAPABILITY_ENTRIES,
): CapabilityRegistry {
  const map = new Map<string, CapabilityDefinitionEntry>();
  for (const rawEntry of entries) {
    const parsed = capabilityEntrySchema.safeParse(rawEntry);
    if (!parsed.success) {
      throw new Error(`Invalid capability definition for "${String((rawEntry as { name?: unknown })?.name)}"`);
    }
    if (map.has(parsed.data.name)) {
      throw new Error(`Duplicate capability definition registered: "${parsed.data.name}"`);
    }
    map.set(parsed.data.name, Object.freeze(parsed.data));
  }

  return {
    get: (name) => map.get(name),
    has: (name) => map.has(name),
    list: () => [...map.values()],
    verifyCompleteness: (declaredNames) => {
      const missing: string[] = [];
      for (const cap of declaredNames) {
        if (!map.has(cap)) missing.push(cap);
      }
      if (missing.length > 0) {
        return err(
          appError('VALIDATION_FAILED', {
            fields: missing.map((cap) => ({ path: cap, code: 'MISSING_CAPABILITY' })),
          }),
        );
      }
      return ok(undefined);
    },
  };
}

export function loadCapabilitiesFromDefinitions(
  definitions: readonly { readonly name: string }[],
  entries: readonly CapabilityDefinitionEntry[] = DEFAULT_CAPABILITY_ENTRIES,
): Result<CapabilityRegistry, AppError> {
  try {
    const registry = createCapabilityRegistry(entries);
    const check = registry.verifyCompleteness(definitions.map((d) => d.name));
    if (!check.ok) return check;
    return ok(registry);
  } catch (error) {
    return err(
      appError('VALIDATION_FAILED', {
        params: {
          reason: 'invalid_capability_registry',
          detail: error instanceof Error ? error.message : String(error),
        },
      }),
    );
  }
}

export const DEFAULT_CAPABILITY_REGISTRY: CapabilityRegistry = createCapabilityRegistry(DEFAULT_CAPABILITY_ENTRIES);

export interface AuthzContextExtras {
  readonly tenantId?: string;
  readonly operation?: string;
  readonly kind?: 'command' | 'query' | 'endpoint';
  readonly origin?: 'local' | 'remote';
  readonly now?: number;
  readonly surface?: 'vault' | 'relay' | 'cli';
  readonly scope?: string;
  readonly ownerDid?: string;
  readonly resolvedRole?: Role | null;
  readonly resolvedScope?: string;
  readonly actorTenantScope?: string;
  readonly delegationDepth?: number;
  readonly osUser?: string;
  readonly bootstrapMode?: boolean;
  readonly vaultLocked?: boolean;
}

export interface PureAuthorizeOptions {
  readonly registry?: CapabilityRegistry;
  readonly logger?: Logger;
  readonly metrics?: MetricsRegistry;
}

function normalizeRole(value: unknown): MinCapabilityRole | 'system' | undefined {
  if (value === 'system') return 'system';
  if (
    value === 'anonymous' ||
    value === 'member' ||
    value === 'moderator' ||
    value === 'operator' ||
    value === 'relay_operator' ||
    value === 'admin'
  ) {
    return value;
  }
  return undefined;
}

function extractTargetScope(
  resource: (ResourceRef & { readonly tenantId?: unknown; readonly scope?: unknown }) | undefined,
  context: AuthzContextExtras | undefined,
): string | undefined {
  if (typeof resource?.scope === 'string' && resource.scope.length > 0) {
    return resource.scope;
  }
  if (typeof resource?.tenantId === 'string' && resource.tenantId.length > 0) {
    return resource.tenantId === 'relay' || resource.tenantId.startsWith('tenant:')
      ? resource.tenantId
      : `tenant:${resource.tenantId}`;
  }
  if (typeof context?.scope === 'string' && context.scope.length > 0) {
    return context.scope;
  }
  if (typeof context?.tenantId === 'string' && context.tenantId.length > 0) {
    if (context.tenantId === 'relay' || context.tenantId === '*') return 'relay';
    return context.tenantId.startsWith('tenant:') ? context.tenantId : `tenant:${context.tenantId}`;
  }
  return undefined;
}

function extractActorScope(actorObj: Record<string, unknown> | undefined, context: AuthzContextExtras | undefined): string | undefined {
  if (typeof context?.resolvedScope === 'string' && context.resolvedScope.length > 0) {
    return context.resolvedScope;
  }
  if (typeof context?.actorTenantScope === 'string' && context.actorTenantScope.length > 0) {
    return context.actorTenantScope;
  }
  if (typeof actorObj?.['tenantScope'] === 'string' && actorObj['tenantScope'].length > 0) {
    return actorObj['tenantScope'];
  }
  if (typeof actorObj?.['tenantId'] === 'string' && actorObj['tenantId'].length > 0) {
    const tid = actorObj['tenantId'];
    return tid === 'relay' || tid === '*' ? 'relay' : tid.startsWith('tenant:') ? tid : `tenant:${tid}`;
  }
  return undefined;
}

function scopesAllow(scopes: readonly unknown[], capability: string): boolean {
  if (scopes.includes('*') || scopes.includes(capability)) return true;
  const dotIdx = capability.indexOf('.');
  if (dotIdx > 0 && scopes.includes(`${capability.slice(0, dotIdx)}.*`)) return true;
  return false;
}

function highestValidRoleFromArray(roles: readonly unknown[]): Role | undefined {
  let best: Role | undefined;
  for (const r of roles) {
    const norm = normalizeRole(r);
    if (norm && norm !== 'anonymous' && norm !== 'system') {
      if (!best || ROLE_RANK[norm] > ROLE_RANK[best]) {
        best = norm;
      }
    }
  }
  return best;
}

function isGlobalRelayScope(scope: string): boolean {
  return scope === 'relay' || scope === '*' || scope === 'global';
}

/**
 * Pure, deterministic, 0-I/O authorization check (`authorize`). Fail-closed default deny.
 * Handles both Kernel `Actor` ({ kind, id, roles }) and malformed/corrupted inputs safely without throwing.
 */
export function authorize(
  actor: Actor | unknown,
  capability: string | unknown,
  resource?: ResourceRef | unknown,
  context?: AuthzContext | AuthzContextExtras | unknown,
  options: PureAuthorizeOptions = {},
): AuthzDecision {
  const registry = options.registry ?? DEFAULT_CAPABILITY_REGISTRY;
  const decisionCounter = options.metrics?.counter({
    name: 'classrup_security_authz_decision_total',
    help: 'Authorization decisions by outcome and code.',
    labels: ['outcome', 'code'],
  });

  const recordDeny = (code: string, params?: Readonly<Record<string, unknown>>): AuthzDecision => {
    decisionCounter?.inc({ outcome: 'deny', code });
    return params ? { allow: false, code, params } : { allow: false, code };
  };

  if (typeof capability !== 'string' || capability.length === 0 || capability.length > 128) {
    return recordDeny('FORBIDDEN', { reason: 'invalid_capability' });
  }

  const entry = registry.get(capability);
  if (!entry) {
    options.logger?.error('policy.capability.missing', { capability });
    return recordDeny('FORBIDDEN', { reason: 'unknown_capability', capability });
  }

  const actorObj = (typeof actor === 'object' && actor !== null ? actor : undefined) as Record<string, unknown> | undefined;
  const res = (typeof resource === 'object' && resource !== null ? resource : undefined) as
    | (ResourceRef & { ownerId?: unknown; ownerDid?: unknown; tenantId?: unknown; scope?: unknown })
    | undefined;
  const ctx = (typeof context === 'object' && context !== null ? context : undefined) as AuthzContextExtras | undefined;

  const ctxSurface: 'vault' | 'relay' | 'cli' =
    ctx?.surface === 'relay' || ctx?.surface === 'cli' || ctx?.surface === 'vault'
      ? ctx.surface
      : ctx?.origin === 'remote'
        ? 'relay'
        : 'vault';
  const origin: 'local' | 'remote' =
    ctx?.origin === 'remote' ? 'remote' : ctx?.origin === 'local' ? 'local' : ctxSurface === 'relay' ? 'remote' : 'local';

  // Enforce hidden remote route for vault/local-only bootstrap or CLI commands.
  if (entry.hiddenOverRemote && (origin === 'remote' || ctxSurface === 'relay')) {
    return recordDeny('NOT_FOUND', { capability });
  }

  // Enforce strict Vault vs Relay capability isolation.
  if (entry.surface === 'vault' && (ctxSurface === 'relay' || origin === 'remote')) {
    return recordDeny('FORBIDDEN', { reason: 'surface_mismatch', expected: 'vault', actual: ctxSurface });
  }
  if (entry.surface === 'relay' && ctxSurface !== 'relay') {
    return recordDeny('FORBIDDEN', { reason: 'surface_mismatch', expected: 'relay', actual: ctxSurface });
  }
  if (entry.surface === 'cli' && (origin === 'remote' || ctxSurface === 'relay')) {
    return recordDeny('FORBIDDEN', { reason: 'surface_mismatch', expected: 'cli', actual: ctxSurface });
  }

  // Enforce locked vault denial before mutating/reading vault state (T21).
  if (ctx?.vaultLocked === true && (ctxSurface === 'vault' || entry.surface === 'vault')) {
    return recordDeny('FORBIDDEN', { reason: 'vault_locked' });
  }

  // Normalize actor kind/type (`kind` in Kernel Actor, `type` tolerated for untyped inputs).
  const rawKind = actorObj?.['kind'] ?? actorObj?.['type'];
  if (!actorObj || typeof rawKind !== 'string') {
    if (entry.minRole === 'anonymous' && ctx?.resolvedRole === undefined) {
      decisionCounter?.inc({ outcome: 'allow', code: 'OK' });
      return { allow: true };
    }
    return recordDeny('UNAUTHENTICATED');
  }

  if (rawKind === 'anonymous') {
    if (entry.minRole === 'anonymous') {
      decisionCounter?.inc({ outcome: 'allow', code: 'OK' });
      return { allow: true };
    }
    return recordDeny('UNAUTHENTICATED');
  }

  const validKinds = new Set(['user', 'system', 'relay', 'federated', 'operator', 'member', 'moderator', 'relay_operator', 'admin']);
  if (!validKinds.has(rawKind)) {
    return recordDeny('FORBIDDEN', { reason: 'invalid_actor_kind' });
  }

  // Cross-tenant isolation check (T03, T18).
  const targetScope = extractTargetScope(res, ctx);
  const actorScope = extractActorScope(actorObj, ctx);
  if (
    targetScope &&
    actorScope &&
    !isGlobalRelayScope(actorScope) &&
    targetScope !== actorScope
  ) {
    return recordDeny('FORBIDDEN', { reason: 'scope_mismatch', targetScope, actorScope });
  }

  // Delegation depth cap: no transitive delegation > 1, and no delegated privileged ops.
  const delegationDepthRaw =
    typeof ctx?.delegationDepth === 'number'
      ? ctx.delegationDepth
      : typeof actorObj['delegationDepth'] === 'number'
        ? (actorObj['delegationDepth'] as number)
        : 0;
  if (!Number.isFinite(delegationDepthRaw) || delegationDepthRaw < 0 || delegationDepthRaw > 1) {
    return recordDeny('FORBIDDEN', { reason: 'delegation_depth_exceeded' });
  }
  if (delegationDepthRaw === 1 && (entry.minRole === 'admin' || entry.minRole === 'operator' || entry.minRole === 'relay_operator')) {
    return recordDeny('FORBIDDEN', { reason: 'privileged_delegation_denied' });
  }

  // Optional narrowed token/actor scopes array check.
  if (Array.isArray(actorObj['scopes']) && !scopesAllow(actorObj['scopes'], capability)) {
    return recordDeny('FORBIDDEN', { reason: 'scope_denied', capability });
  }

  // System actor allowed unless disabled.
  if (rawKind === 'system') {
    if (entry.allowSystem === false) {
      return recordDeny('FORBIDDEN', { reason: 'system_actor_not_allowed' });
    }
    decisionCounter?.inc({ outcome: 'allow', code: 'OK' });
    return { allow: true };
  }

  // Determine effective role from context.resolvedRole > actor.roles > actor.kind.
  let effectiveRole: MinCapabilityRole | undefined;
  if (ctx?.resolvedRole !== undefined) {
    effectiveRole = ctx.resolvedRole === null ? 'member' : normalizeRole(ctx.resolvedRole) as MinCapabilityRole;
  } else {
    const rolesFromActor = Array.isArray(actorObj['roles']) ? highestValidRoleFromArray(actorObj['roles']) : undefined;
    if (rolesFromActor) {
      effectiveRole = rolesFromActor;
    } else if (rawKind === 'operator' || rawKind === 'relay_operator' || rawKind === 'moderator' || rawKind === 'admin' || rawKind === 'member') {
      effectiveRole = rawKind;
    } else {
      effectiveRole = 'member';
    }
  }

  // Local vault/CLI bootstrap capability.
  if (entry.name === 'security.roleassignment.bootstrap') {
    if (origin !== 'local') {
      return recordDeny('NOT_FOUND', { capability });
    }
    if (
      ctx?.bootstrapMode ||
      (typeof ctx?.osUser === 'string' && ctx.osUser.length > 0) ||
      ROLE_RANK[effectiveRole] >= ROLE_RANK.operator
    ) {
      decisionCounter?.inc({ outcome: 'allow', code: 'OK' });
      return { allow: true };
    }
    return recordDeny('FORBIDDEN', { reason: 'bootstrap_requires_local_os_user' });
  }

  const actorId =
    (typeof actorObj['id'] === 'string' ? actorObj['id'] : undefined) ??
    (typeof actorObj['did'] === 'string' ? actorObj['did'] : undefined) ??
    (typeof actorObj['subjectId'] === 'string' ? actorObj['subjectId'] : undefined);

  const ownerId =
    typeof res?.ownerId === 'string'
      ? res.ownerId
      : typeof res?.ownerDid === 'string'
        ? res.ownerDid
        : typeof ctx?.ownerDid === 'string'
          ? ctx.ownerDid
          : undefined;

  // Vault owner access on unlocked local vault (e.g., own audit log read / vault items, T21).
  if (entry.allowVaultOwnerRead && ctxSurface === 'vault' && origin === 'local' && actorId !== undefined) {
    if (ownerId === undefined || ownerId === actorId) {
      decisionCounter?.inc({ outcome: 'allow', code: 'OK' });
      return { allow: true };
    }
  }

  if (entry.allowOwner && ownerId !== undefined) {
    if (actorId !== undefined && actorId === ownerId) {
      decisionCounter?.inc({ outcome: 'allow', code: 'OK' });
      return { allow: true };
    }
    if (ROLE_RANK[effectiveRole] < ROLE_RANK.moderator) {
      return recordDeny('FORBIDDEN', { reason: 'not_owner' });
    }
  }

  // Enforce explicit allowedRoles (e.g. relay_operator vs tenant operator distinction in T24).
  if (entry.allowedRoles && effectiveRole !== 'anonymous' && !entry.allowedRoles.includes(effectiveRole)) {
    return recordDeny('FORBIDDEN', {
      reason: 'role_missing',
      required: entry.minRole,
      actual: effectiveRole,
    });
  }

  // Enforce scope constraint (e.g. relay-only capability called by tenant-scoped role).
  if (entry.scopeConstraint === 'relay' && actorScope && !isGlobalRelayScope(actorScope) && effectiveRole !== 'admin') {
    return recordDeny('FORBIDDEN', { reason: 'role_missing', required: entry.minRole, actorScope });
  }

  if (ROLE_RANK[effectiveRole] < ROLE_RANK[entry.minRole]) {
    return recordDeny('FORBIDDEN', {
      reason: 'role_missing',
      required: entry.minRole,
      actual: effectiveRole,
    });
  }

  decisionCounter?.inc({ outcome: 'allow', code: 'OK' });
  return { allow: true };
}

export interface StatementAuthzDeps {
  readonly roleResolverPort: RoleResolverPort;
  readonly keyStatusPort: KeyStatusPort;
  readonly registry?: CapabilityRegistry;
}

export interface SignedFederationStatementRef {
  readonly id?: string;
  readonly issuerDid: string;
  readonly keyId: string;
  readonly tenantScope: string;
  readonly capability?: string;
  readonly requiredRole?: Role;
}

/**
 * Authorizes a signed federation statement exclusively via RoleResolverPort & KeyStatusPort,
 * strictly ignoring any untrusted role hints on `context` (PS-126-08, T08/T18).
 */
export async function authorizeStatement(
  statement: SignedFederationStatementRef,
  _untrustedContext: unknown,
  deps: StatementAuthzDeps,
): Promise<StatementAuthzOutcome> {
  if (!statement || typeof statement.issuerDid !== 'string' || typeof statement.keyId !== 'string') {
    return { outcome: 'Quarantine', statusReason: 'signer_role_invalid' };
  }

  const keyStatus = await deps.keyStatusPort.keyStatus(statement.keyId);
  if (keyStatus === 'revoked') {
    return { outcome: 'Quarantine', statusReason: 'signer_key_revoked' };
  }
  if (keyStatus !== 'active') {
    return { outcome: 'Quarantine', statusReason: 'signer_role_invalid' };
  }

  const resolvedRole = await deps.roleResolverPort.roleFor(statement.issuerDid, statement.tenantScope);
  if (!resolvedRole) {
    return { outcome: 'Quarantine', statusReason: 'signer_role_invalid' };
  }

  let requiredRole: Role = statement.requiredRole ?? 'member';
  if (statement.capability) {
    const registry = deps.registry ?? DEFAULT_CAPABILITY_REGISTRY;
    const cap = registry.get(statement.capability);
    if (!cap) {
      return { outcome: 'Quarantine', statusReason: 'signer_role_invalid' };
    }
    if (cap.minRole !== 'anonymous' && ROLE_RANK[cap.minRole] > ROLE_RANK[requiredRole]) {
      requiredRole = cap.minRole;
    }
  }

  if (ROLE_RANK[resolvedRole] < ROLE_RANK[requiredRole]) {
    return { outcome: 'Quarantine', statusReason: 'signer_role_invalid' };
  }

  return { outcome: 'Accept' };
}

/** Vault in-process AuthzPort enforcing local/vault surface isolation and owner/role rules. */
export function createVaultAuthzPort(options: PureAuthorizeOptions = {}): AuthzPort {
  return {
    authorize: (actor, capability, resource, context) => {
      const ctx: AuthzContextExtras = { ...context, surface: 'vault', origin: 'local' };
      return authorize(actor, capability, resource, ctx, options);
    },
  };
}

export interface RelayAuthzPortOptions extends PureAuthorizeOptions {
  readonly roleResolver: RoleResolverPort;
  readonly keyStatusPort?: KeyStatusPort;
  readonly clock?: Clock;
  /** Role cache TTL in ms; clamped at MAX_ROLE_CACHE_TTL_MS (60,000 ms). */
  readonly cacheTtlMs?: number;
}

export interface RelayAuthzPort extends AuthzPort {
  invalidate(subjectDid: string, tenantScope?: string): void;
  clearCache(): void;
}

/**
 * Relay AuthzPort resolving roles asynchronously via RoleResolverPort with a bounded
 * <= 60s cache (T04/T16 revocation window) and immediate event-driven cache invalidation.
 */
export function createRelayAuthzPort(options: RelayAuthzPortOptions): RelayAuthzPort {
  const clock = options.clock ?? createSystemClock();
  const ttlMs = Math.max(0, Math.min(MAX_ROLE_CACHE_TTL_MS, options.cacheTtlMs ?? MAX_ROLE_CACHE_TTL_MS));
  const cache = new Map<string, { readonly role: Role | null; readonly expiresAtMs: number }>();

  const cacheKey = (subjectDid: string, scope: string): string => `${subjectDid}\0${scope}`;

  const resolveCachedRole = async (subjectDid: string, scope: string): Promise<Role | null> => {
    const now = clock.now();
    const k = cacheKey(subjectDid, scope);
    if (ttlMs > 0) {
      const hit = cache.get(k);
      if (hit && hit.expiresAtMs > now) {
        return hit.role;
      }
    }
    const resolved = await options.roleResolver.roleFor(subjectDid, scope, now);
    if (ttlMs > 0) {
      cache.set(k, { role: resolved, expiresAtMs: now + ttlMs });
    }
    return resolved;
  };

  return {
    invalidate: (subjectDid, tenantScope) => {
      if (tenantScope) {
        cache.delete(cacheKey(subjectDid, tenantScope));
      } else {
        const prefix = `${subjectDid}\0`;
        for (const key of cache.keys()) {
          if (key.startsWith(prefix)) cache.delete(key);
        }
      }
    },
    clearCache: () => {
      cache.clear();
    },
    authorize: async (actor, capability, resource, context) => {
      const ctx = context as AuthzContext & AuthzContextExtras;
      const actorObj = actor as unknown as Record<string, unknown>;
      const actorId =
        actor.kind === 'anonymous'
          ? undefined
          : (actor.id ?? (typeof actorObj['did'] === 'string' ? (actorObj['did'] as string) : undefined));

      if (options.keyStatusPort && typeof actorObj['keyId'] === 'string') {
        const ks = await options.keyStatusPort.keyStatus(actorObj['keyId'] as string, clock.now());
        if (ks === 'revoked') {
          return { allow: false, code: 'FORBIDDEN', params: { reason: 'signer_key_revoked' } };
        }
      }

      const targetScope = extractTargetScope(resource, ctx) ?? 'relay';
      let resolvedRole: Role | null | undefined = ctx.resolvedRole;
      if (resolvedRole === undefined && actorId !== undefined && actor.kind !== 'anonymous' && actor.kind !== 'system') {
        resolvedRole = await resolveCachedRole(actorId, targetScope);
      }

      const nextContext: AuthzContextExtras = {
        ...ctx,
        surface: 'relay',
        origin: ctx.origin ?? 'remote',
        ...(resolvedRole !== undefined ? { resolvedRole } : {}),
      };
      return authorize(actor, capability, resource, nextContext, options);
    },
  };
}
