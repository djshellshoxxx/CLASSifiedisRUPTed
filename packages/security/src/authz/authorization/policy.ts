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
import { DOMAIN_CAPABILITY_ENTRIES } from './domain-capabilities.ts';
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
  type SuspensionResolverPort,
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

/** CTR-CAP-001:CAP-1 capability id: <featureSlug>.<resource>.<action>. */
export const CAPABILITY_ID_RE = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;

const capabilityEntrySchema = z.strictObject({
  name: z.string().regex(CAPABILITY_ID_RE),
  module: z.string().max(4096).regex(/^F\d+\.S\d+\.M\d+$/),
  surface: z.enum(CAPABILITY_SURFACES),
  minRole: z.enum(['anonymous', ...ROLES] as const),
  auditCategory: z.enum(AUDIT_CATEGORIES),
  allowedRoles: z.array(z.enum(ROLES)).max(64).optional(),
  scopeConstraint: z.enum(['relay', 'tenant', 'either']).optional(),
  allowOwner: z.boolean().optional(),
  ownerOnly: z.boolean().optional(),
  allowWhenSuspended: z.boolean().optional(),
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
  // Own-data read, export, and deletion rights preserved for suspended members (CTR-CAP-001:CAP-4/CAP-5).
  {
    name: 'privacy.export.read',
    module: 'F10.S01.M03',
    surface: 'shared',
    minRole: 'member',
    ownerOnly: true,
    allowWhenSuspended: true,
    allowSystem: false,
    auditCategory: 'audit_denied_read',
  },
  {
    name: 'privacy.export.request',
    module: 'F10.S01.M03',
    surface: 'shared',
    minRole: 'member',
    ownerOnly: true,
    allowWhenSuspended: true,
    allowSystem: false,
    auditCategory: 'audit_required_write',
  },
  {
    name: 'privacy.export.download',
    module: 'F10.S01.M03',
    surface: 'shared',
    minRole: 'member',
    ownerOnly: true,
    allowWhenSuspended: true,
    allowSystem: false,
    auditCategory: 'audit_denied_read',
  },
  {
    name: 'privacy.deletion.read',
    module: 'F10.S01.M04',
    surface: 'shared',
    minRole: 'member',
    ownerOnly: true,
    allowWhenSuspended: true,
    allowSystem: false,
    auditCategory: 'audit_denied_read',
  },
  {
    name: 'privacy.deletion.request',
    module: 'F10.S01.M04',
    surface: 'shared',
    minRole: 'member',
    ownerOnly: true,
    allowWhenSuspended: true,
    allowSystem: false,
    auditCategory: 'audit_required_write',
  },
  {
    name: 'privacy.deletion.relay_apply',
    module: 'F10.S01.M04',
    surface: 'relay',
    minRole: 'member',
    ownerOnly: true,
    allowWhenSuspended: true,
    allowSystem: false,
    auditCategory: 'audit_required_write',
  },
  // Appends the bus's Allow/Deny records (CAP-7); the handler admits the system actor only.
  {
    name: 'security.auditentry.record',
    module: 'F16.S01.M01',
    surface: 'shared',
    minRole: 'admin',
    auditCategory: 'audit_privileged',
  },
  ...DOMAIN_CAPABILITY_ENTRIES,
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

/**
 * Startup check (CTR-CAP-001:CAP-1): every command and query declares one registered <slug>.<resource>.<action>
 * capability, and a query's capability is a read capability. Subscribers declare none.
 */
export function loadCapabilitiesFromDefinitions(
  definitions: readonly { readonly name: string; readonly capability?: string; readonly kind?: string }[],
  entries: readonly CapabilityDefinitionEntry[] = DEFAULT_CAPABILITY_ENTRIES,
): Result<CapabilityRegistry, AppError> {
  try {
    const registry = createCapabilityRegistry(entries);
    const fields: { path: string; code: string }[] = [];
    for (const def of definitions) {
      if (def.kind === 'subscriber') continue;
      const entry = def.capability === undefined ? undefined : registry.get(def.capability);
      if (def.capability === undefined || !CAPABILITY_ID_RE.test(def.capability)) {
        fields.push({ path: def.name, code: 'INVALID_CAPABILITY' });
      } else if (!entry) {
        fields.push({ path: def.capability, code: 'MISSING_CAPABILITY' });
      } else if (def.kind === 'query' && entry.auditCategory !== 'audit_denied_read') {
        fields.push({ path: def.name, code: 'READ_CAPABILITY_REQUIRED' });
      }
    }
    return fields.length > 0 ? err(appError('VALIDATION_FAILED', { fields })) : ok(registry);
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
  /** Relay-scoped member suspension flag (CTR-CAP-001:CAP-5 / CAP-9). Stripped from untrusted caller contexts by createRelayAuthzPort. */
  readonly suspended?: boolean;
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

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function isGlobalRelayScope(scope: string): boolean {
  return scope === 'relay' || scope === '*' || scope === 'global';
}

function normalizeScope(scope: string): string {
  if (isGlobalRelayScope(scope)) return 'relay';
  return scope.startsWith('tenant:') ? scope : `tenant:${scope}`;
}

function extractTargetScope(
  resource: (ResourceRef & { readonly tenantId?: unknown; readonly scope?: unknown }) | undefined,
  context: AuthzContextExtras | undefined,
): string | undefined {
  const resScope = nonEmptyString(resource?.scope);
  if (resScope !== undefined) {
    return normalizeScope(resScope);
  }
  const resTenant = nonEmptyString(resource?.tenantId);
  if (resTenant !== undefined) {
    return normalizeScope(resTenant);
  }
  const ctxScope = nonEmptyString(context?.scope);
  if (ctxScope !== undefined) {
    return normalizeScope(ctxScope);
  }
  const ctxTenant = nonEmptyString(context?.tenantId);
  if (ctxTenant !== undefined) {
    return normalizeScope(ctxTenant);
  }
  return undefined;
}

function extractActorScope(actorObj: Record<string, unknown> | undefined, context: AuthzContextExtras | undefined): string | undefined {
  const resolved = nonEmptyString(context?.resolvedScope);
  if (resolved !== undefined) {
    return normalizeScope(resolved);
  }
  const actorTenantScope = nonEmptyString(context?.actorTenantScope);
  if (actorTenantScope !== undefined) {
    return normalizeScope(actorTenantScope);
  }
  const objTenantScope = nonEmptyString(actorObj?.['tenantScope']);
  if (objTenantScope !== undefined) {
    return normalizeScope(objTenantScope);
  }
  const objTenantId = nonEmptyString(actorObj?.['tenantId']);
  if (objTenantId !== undefined) {
    return normalizeScope(objTenantId);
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

const AUTHZ_DECISION_METRIC = {
  name: 'classrup_security_authz_decision_total',
  help: 'Authorization decisions by outcome and code.',
  labels: ['outcome', 'code'] as const,
};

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
  const decisionCounter = options.metrics?.counter(AUTHZ_DECISION_METRIC);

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

  // System actor allowed unless disabled or capability is strictly ownerOnly without explicit allowSystem: true.
  if (rawKind === 'system') {
    if (entry.allowSystem === false || (entry.ownerOnly && entry.allowSystem !== true)) {
      return recordDeny('FORBIDDEN', { reason: 'system_actor_not_allowed' });
    }
    decisionCounter?.inc({ outcome: 'allow', code: 'OK' });
    return { allow: true };
  }

  // Determine effective role from context.resolvedRole > actor.roles > actor.kind.
  let effectiveRole: MinCapabilityRole | undefined;
  if (ctx?.resolvedRole !== undefined) {
    if (ctx.resolvedRole === null) {
      effectiveRole = 'member';
    } else {
      const norm = normalizeRole(ctx.resolvedRole);
      if (norm === undefined || norm === 'system') {
        return recordDeny('FORBIDDEN', { reason: 'invalid_role' });
      }
      effectiveRole = norm;
    }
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

  if (effectiveRole === undefined || ROLE_RANK[effectiveRole] === undefined) {
    return recordDeny('FORBIDDEN', { reason: 'invalid_role' });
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
    nonEmptyString(actorObj['id']) ??
    nonEmptyString(actorObj['did']) ??
    nonEmptyString(actorObj['subjectId']);

  const ownerId =
    nonEmptyString(res?.ownerId) ??
    nonEmptyString(res?.ownerDid) ??
    nonEmptyString(ctx?.ownerDid);

  // CTR-CAP-001:CAP-5 / CAP-9: relay-scoped (or remote-origin) suspension preserves own-data read,
  // export, and deletion rights (allowWhenSuspended + actorId === ownerId); all other non-public
  // capabilities deny with FORBIDDEN and params.reason="suspended".
  if ((ctxSurface === 'relay' || origin === 'remote') && ctx?.suspended === true && entry.minRole !== 'anonymous') {
    const ownSuspendedRight =
      entry.allowWhenSuspended === true &&
      actorId !== undefined &&
      ownerId !== undefined &&
      actorId === ownerId;
    if (!ownSuspendedRight) {
      return recordDeny('FORBIDDEN', { reason: 'suspended' });
    }
  }

  // Vault owner access on unlocked local vault (e.g., own audit log read / vault items, T21).
  if (entry.allowVaultOwnerRead && ctxSurface === 'vault' && origin === 'local' && actorId !== undefined) {
    if (ownerId === undefined || ownerId === actorId) {
      decisionCounter?.inc({ outcome: 'allow', code: 'OK' });
      return { allow: true };
    }
  }

  // CTR-CAP-001:CAP-4 strict owner-only guard (e.g. P3 own-data export/deletion never accessible by other roles).
  if (entry.ownerOnly) {
    if (actorId === undefined || ownerId === undefined || actorId !== ownerId) {
      return recordDeny('FORBIDDEN', { reason: 'not_owner' });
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

export interface StatementRoleResolverPort {
  roleFor(statementType: string, context: unknown): Promise<Role | 'author' | null | undefined>;
}

export interface RoleWithScope {
  readonly role: Role;
  readonly tenantScope: string;
}

export interface StatementAuthzDeps {
  readonly roleResolverPort: RoleResolverPort & {
    readonly statementRoleFor?: (statementType: string, context: unknown) => Promise<Role | 'author' | null | undefined>;
  };
  readonly statementRoleResolverPort?: StatementRoleResolverPort;
  readonly keyStatusPort: KeyStatusPort;
  readonly registry?: CapabilityRegistry;
}

export interface SignedFederationStatementRef {
  readonly id?: string;
  readonly type?: string;
  readonly issuerDid: string;
  readonly keyId: string;
  readonly tenantScope: string;
  readonly capability?: string;
  readonly ownerDid?: string;
}

/**
 * Authorizes a signed federation statement exclusively via RoleResolverPort, StatementRoleResolverPort
 * (or CapabilityRegistry), and KeyStatusPort, strictly ignoring any untrusted role hints on `context`
 * or `statement` (PS-126-08, T08/T18).
 */
export async function authorizeStatement(
  statement: SignedFederationStatementRef,
  untrustedContext: unknown,
  deps: StatementAuthzDeps,
): Promise<StatementAuthzOutcome> {
  if (!statement || !nonEmptyString(statement.issuerDid) || !nonEmptyString(statement.keyId)) {
    return { outcome: 'Quarantine', statusReason: 'signer_role_invalid' };
  }

  const keyStatus = await deps.keyStatusPort.keyStatus(statement.keyId);
  if (keyStatus === 'revoked') {
    return { outcome: 'Quarantine', statusReason: 'signer_key_revoked' };
  }
  if (keyStatus !== 'active') {
    return { outcome: 'Quarantine', statusReason: 'signer_role_invalid' };
  }
  if (deps.keyStatusPort.ownerDidForKey) {
    const ownerDid = await deps.keyStatusPort.ownerDidForKey(statement.keyId);
    if (ownerDid !== statement.issuerDid) {
      return { outcome: 'Quarantine', statusReason: 'signer_role_invalid' };
    }
  }

  const resolvedRole = await deps.roleResolverPort.roleFor(statement.issuerDid, statement.tenantScope);
  if (!resolvedRole) {
    return { outcome: 'Quarantine', statusReason: 'signer_role_invalid' };
  }

  let requiredRole: Role | undefined;

  if (statement.type !== undefined) {
    if (typeof statement.type !== 'string' || statement.type.length === 0) {
      return { outcome: 'Quarantine', statusReason: 'signer_role_invalid' };
    }
    const stmtRoleResolver = deps.statementRoleResolverPort?.roleFor ?? deps.roleResolverPort.statementRoleFor;
    if (!stmtRoleResolver) {
      return { outcome: 'Quarantine', statusReason: 'signer_role_invalid' };
    }
    const reqFromType = await stmtRoleResolver(statement.type, untrustedContext);
    if (reqFromType === 'author') {
      const ctxObj = (typeof untrustedContext === 'object' && untrustedContext !== null
        ? untrustedContext
        : undefined) as Record<string, unknown> | undefined;
      const expectedAuthor =
        nonEmptyString(ctxObj?.['listingAuthor']) ??
        nonEmptyString(ctxObj?.['ownerDid']);
      if (!expectedAuthor || expectedAuthor !== statement.issuerDid) {
        return { outcome: 'Quarantine', statusReason: 'signer_role_invalid' };
      }
      requiredRole = 'member';
    } else {
      const norm = normalizeRole(reqFromType);
      if (!norm || norm === 'anonymous' || norm === 'system') {
        return { outcome: 'Quarantine', statusReason: 'signer_role_invalid' };
      }
      requiredRole = norm;
    }
  }

  if (statement.capability !== undefined) {
    const registry = deps.registry ?? DEFAULT_CAPABILITY_REGISTRY;
    const cap = registry.get(statement.capability);
    if (!cap) {
      return { outcome: 'Quarantine', statusReason: 'signer_role_invalid' };
    }
    if (cap.ownerOnly) {
      const ctxObj = (typeof untrustedContext === 'object' && untrustedContext !== null
        ? untrustedContext
        : undefined) as Record<string, unknown> | undefined;
      const expectedOwner =
        nonEmptyString(statement.ownerDid) ??
        nonEmptyString(ctxObj?.['ownerDid']) ??
        nonEmptyString(ctxObj?.['listingAuthor']);
      if (!expectedOwner || expectedOwner !== statement.issuerDid) {
        return { outcome: 'Quarantine', statusReason: 'signer_role_invalid' };
      }
    }
    if (cap.allowedRoles && !cap.allowedRoles.includes(resolvedRole)) {
      return { outcome: 'Quarantine', statusReason: 'signer_role_invalid' };
    }
    if (cap.scopeConstraint === 'relay' && !isGlobalRelayScope(statement.tenantScope) && resolvedRole !== 'admin') {
      return { outcome: 'Quarantine', statusReason: 'signer_role_invalid' };
    }
    const capRole: Role = cap.minRole === 'anonymous' ? 'member' : cap.minRole;
    if (!requiredRole || ROLE_RANK[capRole] > ROLE_RANK[requiredRole]) {
      requiredRole = capRole;
    }
  }

  if (!requiredRole) {
    return { outcome: 'Quarantine', statusReason: 'signer_role_invalid' };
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
  readonly roleResolver: RoleResolverPort & {
    readonly roleWithScopeFor?: (
      subjectDid: string,
      tenantScope: string,
      atMs?: number,
    ) => Promise<RoleWithScope | null>;
  };
  readonly keyStatusPort?: KeyStatusPort;
  readonly suspensionResolver?: SuspensionResolverPort;
  readonly clock?: Clock;
  /** Role and suspension cache TTL in ms; clamped at MAX_ROLE_CACHE_TTL_MS (60,000 ms). */
  readonly cacheTtlMs?: number;
}

export interface RelayAuthzPort extends AuthzPort {
  /** `beforeCommit`: the change is still inside its transaction, so lookups for the subject stay uncached for one TTL. */
  invalidate(subjectDid: string, tenantScope?: string, when?: { readonly beforeCommit?: boolean }): void;
  clearCache(): void;
}

interface RelayAuthzCacheEntry {
  readonly resolved: RoleWithScope | null;
  readonly suspended: boolean;
  readonly expiresAtMs: number;
}

const MAX_RELAY_AUTHZ_CACHE_ENTRIES = 10_000;

/**
 * Relay AuthzPort resolving roles and suspension status asynchronously with a bounded
 * <= 60s cache (T04/T16 revocation window) and immediate event-driven cache invalidation.
 */
export function createRelayAuthzPort(options: RelayAuthzPortOptions): RelayAuthzPort {
  const clock = options.clock ?? createSystemClock();
  const ttlMs = Math.max(0, Math.min(MAX_ROLE_CACHE_TTL_MS, options.cacheTtlMs ?? MAX_ROLE_CACHE_TTL_MS));
  const cache = new Map<string, RelayAuthzCacheEntry>();
  // CAP-6: role changes invalidate inside their transaction, before commit. A lookup made until then still reads the
  // old role, so nothing for that subject is cached or served from cache for one TTL.
  const uncacheableUntil = new Map<string, number>();
  const uncacheable = (subjectDid: string, now: number): boolean => (uncacheableUntil.get(subjectDid) ?? 0) > now;
  const decisionCounter = options.metrics?.counter(AUTHZ_DECISION_METRIC);

  const cacheKey = (subjectDid: string, scope: string): string => `${subjectDid}\0${scope}`;

  const setCacheEntry = (k: string, entry: RelayAuthzCacheEntry, now: number): void => {
    if (!cache.has(k) && cache.size >= MAX_RELAY_AUTHZ_CACHE_ENTRIES) {
      for (const [ek, ev] of cache) {
        if (ev.expiresAtMs <= now) cache.delete(ek);
      }
      if (cache.size >= MAX_RELAY_AUTHZ_CACHE_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
    }
    cache.set(k, entry);
  };

  const resolveCachedRoleAndSuspension = async (
    subjectDid: string,
    scope: string,
    now: number,
  ): Promise<
    | { readonly ok: true; readonly resolved: RoleWithScope | null; readonly suspended: boolean }
    | { readonly ok: false; readonly reason: 'suspension_check_failed' }
  > => {
    const k = cacheKey(subjectDid, scope);
    if (ttlMs > 0 && !uncacheable(subjectDid, now)) {
      const hit = cache.get(k);
      // An entry from the future (clock stepped back) could outlive the TTL, so it is not served.
      if (hit && hit.expiresAtMs > now && hit.expiresAtMs - ttlMs <= now) {
        return { ok: true, resolved: hit.resolved, suspended: hit.suspended };
      }
    }
    let resolved: RoleWithScope | null;
    if (options.roleResolver.roleWithScopeFor) {
      resolved = await options.roleResolver.roleWithScopeFor(subjectDid, scope, now);
    } else {
      const role = await options.roleResolver.roleFor(subjectDid, scope, now);
      resolved = role ? { role, tenantScope: scope } : null;
    }
    let suspended = false;
    if (options.suspensionResolver) {
      try {
        const rawSuspended = await options.suspensionResolver.isSuspended(subjectDid, scope, now);
        if (typeof rawSuspended !== 'boolean') {
          return { ok: false, reason: 'suspension_check_failed' };
        }
        suspended = rawSuspended;
      } catch {
        return { ok: false, reason: 'suspension_check_failed' };
      }
    }
    if (ttlMs > 0 && !uncacheable(subjectDid, clock.now())) {
      setCacheEntry(k, { resolved, suspended, expiresAtMs: now + ttlMs }, now);
    }
    return { ok: true, resolved, suspended };
  };

  return {
    invalidate: (subjectDid, tenantScope, when) => {
      if (when?.beforeCommit === true) {
        const at = clock.now();
        for (const [did, until] of uncacheableUntil) if (until <= at) uncacheableUntil.delete(did);
        uncacheableUntil.set(subjectDid, at + MAX_ROLE_CACHE_TTL_MS);
      }
      if (tenantScope && !isGlobalRelayScope(tenantScope)) {
        cache.delete(cacheKey(subjectDid, normalizeScope(tenantScope)));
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
      const ctxRaw = (typeof context === 'object' && context !== null ? context : {}) as Record<string, unknown>;
      const actorObj = (typeof actor === 'object' && actor !== null ? actor : undefined) as
        | Record<string, unknown>
        | undefined;
      const rawKind = actorObj?.['kind'] ?? actorObj?.['type'];
      const now = clock.now();

      // Strip all untrusted role/scope/suspension overrides supplied by caller.
      const {
        resolvedRole: _ignoredRole,
        resolvedScope: _ignoredScope,
        actorTenantScope: _ignoredActorScope,
        bootstrapMode: _ignoredBootstrapMode,
        suspended: _ignoredSuspended,
        ...cleanCtx
      } = ctxRaw;

      const origin = cleanCtx['origin'] === 'local' ? 'local' : 'remote';

      if (!actorObj || rawKind === 'anonymous') {
        return authorize(
          actor,
          capability,
          resource,
          { ...(cleanCtx as AuthzContextExtras), surface: 'relay', origin },
          options,
        );
      }

      if (rawKind === 'system') {
        return authorize(
          actor,
          capability,
          resource,
          { ...(cleanCtx as AuthzContextExtras), surface: 'relay', origin },
          options,
        );
      }

      // Fail closed when actor.id is missing for non-anonymous / non-system actors.
      const actorId =
        nonEmptyString(actorObj['id']) ??
        nonEmptyString(actorObj['did']) ??
        nonEmptyString(actorObj['subjectId']);
      if (!actorId) {
        return { allow: false, code: 'UNAUTHENTICATED', params: { reason: 'missing_actor_id' } };
      }

      // Validate device key status & ownership when keyStatusPort is wired.
      if (options.keyStatusPort) {
        const candidateKeys: string[] = [];
        for (const field of ['keyId', 'signerKey'] as const) {
          const val = actorObj[field];
          if (val !== undefined) {
            if (typeof val !== 'string' || val.length === 0) {
              return { allow: false, code: 'FORBIDDEN', params: { reason: 'signer_key_invalid' } };
            }
            if (!candidateKeys.includes(val)) {
              candidateKeys.push(val);
            }
          }
        }
        if (candidateKeys.length === 0) {
          return { allow: false, code: 'FORBIDDEN', params: { reason: 'missing_signer_key' } };
        }
        for (const kid of candidateKeys) {
          const ks = await options.keyStatusPort.keyStatus(kid, now);
          if (ks === 'revoked') {
            return { allow: false, code: 'FORBIDDEN', params: { reason: 'signer_key_revoked' } };
          }
          if (ks !== 'active') {
            return { allow: false, code: 'FORBIDDEN', params: { reason: 'signer_key_inactive', status: ks } };
          }
          if (options.keyStatusPort.ownerDidForKey) {
            const ownerDid = await options.keyStatusPort.ownerDidForKey(kid);
            if (ownerDid !== actorId) {
              return { allow: false, code: 'FORBIDDEN', params: { reason: 'signer_key_owner_mismatch' } };
            }
          }
        }
      }

      const targetScope =
        extractTargetScope(
          (typeof resource === 'object' && resource !== null ? resource : undefined) as
            | (ResourceRef & { tenantId?: unknown; scope?: unknown })
            | undefined,
          cleanCtx as AuthzContextExtras,
        ) ?? 'relay';

      const lookup = await resolveCachedRoleAndSuspension(actorId, targetScope, now);
      if (!lookup.ok) {
        decisionCounter?.inc({ outcome: 'deny', code: 'FORBIDDEN' });
        options.logger?.error('policy.suspension.check_failed', { capability, reason: lookup.reason });
        return { allow: false, code: 'FORBIDDEN', params: { reason: lookup.reason } };
      }
      const { resolved, suspended } = lookup;

      const nextContext: AuthzContextExtras = {
        ...(cleanCtx as AuthzContextExtras),
        surface: 'relay',
        origin,
        resolvedRole: resolved ? resolved.role : null,
        suspended,
        ...(resolved ? { resolvedScope: resolved.tenantScope } : {}),
      };
      return authorize(actor, capability, resource, nextContext, options);
    },
  };
}
