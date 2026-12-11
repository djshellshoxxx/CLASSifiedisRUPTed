// F15.S04.M02 commands, queries, and event consumers for vault and relay feature flags.
import {
  actorKey,
  appError,
  defineCommand,
  defineQuery,
  defineSubscriber,
  err,
  ok,
  sha256Hex,
  type AppError,
  type CommandContext,
  type ConsumerContext,
  type Result,
} from '@classrup/kernel';
import {
  FLAG_PORTS,
  type RelayRolePort,
  type TenantDirectoryPort,
  type VaultOwnerPort,
} from './ports.ts';
import {
  computeBlockedBy,
  evaluateAllFlags,
  indexFlagRegistry,
  planFlagMutation,
  type FlagWriteRequest,
  type PlannedOp,
  type StoredFlagRule,
} from './rules.ts';
import {
  buildMirrorData,
  evaluateWithRuntime,
  loadScopeSettings,
  metricsFromPorts,
  recordRelayChangeMetric,
  registryFromPorts,
  runtimeFromPorts,
  showBetaFromPorts,
} from './runtime.ts';
import {
  deletionCompletedView,
  evaluateFlagsInput,
  evaluateFlagsOutput,
  flagChangedEvent,
  flagMirrorRecordId,
  flagMirrorRepo,
  flagMutationOutput,
  flagSettingRecordId,
  flagSettingRepo,
  listFlagsInput,
  listFlagsOutput,
  resetFlagInput,
  resetRelayFlagInput,
  setFlagInput,
  setRelayFlagInput,
  tenantCreatedView,
  type FlagListItem,
  type FlagMutationOutput,
  type FlagScope,
  type FlagSetting,
} from './schema.ts';

export const CAP_FLAG_SET = 'platform.flag.set';
export const CAP_FLAG_SET_RELAY = 'platform.flag.set_relay';
export const CAP_FLAG_READ_EFFECTIVE = 'platform.flag.read_effective';
export const CAP_FLAG_READ_SETTINGS = 'platform.flag.read_settings';

async function checkVaultOwner(ctx: { readonly actor: CommandContext['actor']; readonly tenantId: string; readonly ports: CommandContext['ports'] }): Promise<Result<void, AppError>> {
  if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
  const port = ctx.ports[FLAG_PORTS.vaultOwner] as VaultOwnerPort | undefined;
  if (port) {
    return (await port.isOwner({ actor: ctx.actor, tenantId: ctx.tenantId })) ? ok(undefined) : err(appError('FORBIDDEN'));
  }
  if (ctx.ports[FLAG_PORTS.relayRole] !== undefined || ctx.ports[FLAG_PORTS.tenants] !== undefined) {
    return err(appError('FORBIDDEN'));
  }
  if (ctx.actor.kind !== 'user' && ctx.actor.kind !== 'system') {
    return err(appError('FORBIDDEN'));
  }
  return ok(undefined);
}

async function checkRelayTenantExists(ports: CommandContext['ports'], tenantId: string): Promise<Result<void, AppError>> {
  const dir = ports[FLAG_PORTS.tenants] as TenantDirectoryPort | undefined;
  if (dir && !(await dir.exists(tenantId))) {
    return err(appError('NOT_FOUND'));
  }
  return ok(undefined);
}

async function checkRelayOperator(
  actor: CommandContext['actor'],
  ports: CommandContext['ports'],
  tenantId: string,
): Promise<Result<void, AppError>> {
  if (actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
  const port = ports[FLAG_PORTS.relayRole] as RelayRolePort | undefined;
  if (port) {
    const allowed = await port.hasRelayRole({ actor, tenantId, roles: ['operator', 'admin'] });
    return allowed ? ok(undefined) : err(appError('FORBIDDEN'));
  }
  const roles = actor.roles;
  if (roles.includes('admin') || roles.includes(`operator:tenant:${tenantId}`)) {
    return ok(undefined);
  }
  return err(appError('FORBIDDEN'));
}

function metricOutcomeForError(code: string): 'dependency' | 'locked' | 'conflict' | 'forbidden' | undefined {
  switch (code) {
    case 'PLATFORM_FLAG_DEPENDENCY': return 'dependency';
    case 'PLATFORM_FLAG_LOCKED': return 'locked';
    case 'CONFLICT_REVISION': return 'conflict';
    case 'FORBIDDEN': return 'forbidden';
    default: return undefined;
  }
}

async function executeMutation(
  ctx: CommandContext,
  scope: FlagScope,
  tenantId: string,
  req: FlagWriteRequest,
): Promise<Result<FlagMutationOutput, AppError>> {
  const registry = registryFromPorts(ctx.ports);
  const runtime = runtimeFromPorts(ctx.ports);
  const metrics = scope === 'relay' ? metricsFromPorts(ctx.ports) : undefined;

  const settings = loadScopeSettings(ctx.tx, scope);
  const plan = planFlagMutation(registry, settings, req);
  if (!plan.ok) {
    if (scope === 'vault') {
      runtime.recordVaultChange(plan.error.code);
    } else {
      const outcome = metricOutcomeForError(plan.error.code);
      if (outcome) recordRelayChangeMetric(metrics, outcome);
    }
    return plan;
  }

  if (plan.value.noop) {
    if (scope === 'vault') runtime.recordVaultChange('noop');
    else recordRelayChangeMetric(metrics, 'ok');
    return ok({ changed: [...plan.value.changed] });
  }

  // V08: at most 30 flag changes per minute per actor
  const rl = runtime.checkRateLimit(ctx.actor, ctx.clock.now());
  if (!rl.allowed) {
    return err(appError('RATE_LIMITED', { retryAfterMs: rl.retryAfterMs, params: { retryAfterMs: rl.retryAfterMs } }));
  }

  const settingRepo = ctx.tx.repo(flagSettingRepo);
  const mirrorRepo = ctx.tx.repo(flagMirrorRepo);
  const nowIso = ctx.clock.iso();
  const changedBy = actorKey(ctx.actor);
  const working = new Map<string, StoredFlagRule>(settings);

  for (const op of plan.value.ops as readonly PlannedOp[]) {
    const recId = flagSettingRecordId(scope, op.key);
    if (op.op === 'put') {
      const existing = settingRepo.get(recId);
      const nextData: FlagSetting = {
        id: existing?.data.id ?? ctx.ids.next(),
        scope,
        tenantId,
        key: op.key,
        value: op.value,
        ...(op.betaRoles ? { betaRoles: [...op.betaRoles] } : {}),
        ...(op.reason !== undefined ? { reason: op.reason } : {}),
        changedBy,
        revision: op.nextRevision,
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };
      const putRes = settingRepo.put(recId, nextData, { expectedRevision: existing?.revision ?? 0 });
      if (!putRes.ok) return putRes;
      working.set(op.key, {
        key: op.key,
        value: op.value,
        ...(op.betaRoles ? { betaRoles: op.betaRoles } : {}),
        revision: putRes.value.revision,
        ...(op.reason !== undefined ? { reason: op.reason } : {}),
        changedBy,
        updatedAt: nowIso,
      });
    } else {
      const existing = settingRepo.get(recId);
      if (!existing) return err(appError('NOT_FOUND'));
      const remRes = settingRepo.remove(recId, { expectedRevision: existing.revision });
      if (!remRes.ok) return remRes;
      working.delete(op.key);
    }

    ctx.emit(flagChangedEvent, {
      aggregate: { type: 'flag_setting', id: `${scope}:${tenantId}:${op.key}` },
      revision: op.nextRevision,
      payload: {
        scope,
        tenantId,
        key: op.key,
        previous: op.previous,
        value: op.value,
        ...(op.betaRoles ? { betaRoles: [...op.betaRoles] } : {}),
        ...(op.cascadeOf ? { cascadeOf: op.cascadeOf } : {}),
        changedBy,
        changedAt: nowIso,
        revision: op.nextRevision,
      },
    });
  }

  // Update mirror row in the same transaction (domain_schema.md / T10).
  const mirrorId = flagMirrorRecordId(scope);
  const existingMirror = mirrorRepo.get(mirrorId);
  const mirrorRev = (existingMirror?.revision ?? 0) + 1;
  const mirrorRes = mirrorRepo.put(
    mirrorId,
    buildMirrorData(scope, tenantId, mirrorRev, registry, working),
    { expectedRevision: existingMirror?.revision ?? 0 },
  );
  if (!mirrorRes.ok) return mirrorRes;

  // Immediate in-process cache invalidation (lastCommitted is only updated after committed reads).
  runtime.invalidate(scope, tenantId);

  if (scope === 'vault') {
    runtime.recordVaultChange('ok');
  } else {
    recordRelayChangeMetric(metrics, 'ok');
    try {
      const tenantHash = (await sha256Hex(tenantId)).slice(0, 12);
      const last = plan.value.changed[plan.value.changed.length - 1];
      ctx.log.info('flag.changed', {
        scope,
        key: req.key,
        value: last?.value ?? req.value ?? 'reset',
        tenantHash,
      });
    } catch {
      // Best-effort structured logging only.
    }
  }

  return ok({ changed: [...plan.value.changed] });
}

export const setFlagCommand = defineCommand({
  name: 'platform.flag.set',
  module: 'F15.S04.M02',
  capability: CAP_FLAG_SET,
  input: setFlagInput,
  output: flagMutationOutput,
  idempotent: true,
  surface: 'vault',
  auth: 'required',
  resource: (i) => ({ type: 'flag_setting', id: i.key }),
  async handler(ctx, input) {
    if (input.scope !== undefined && input.scope !== 'vault') {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'scope', code: 'VAULT_SCOPE_ONLY' }] }));
    }
    const owner = await checkVaultOwner(ctx);
    if (!owner.ok) return owner;
    return executeMutation(ctx, 'vault', ctx.tenantId, {
      kind: 'set',
      scope: 'vault',
      key: input.key,
      value: input.value,
      betaRoles: input.betaRoles,
      cascade: input.cascade,
      reason: input.reason,
      expectedRevision: input.expectedRevision ?? ctx.expectedRevision,
      requireReason: false,
    });
  },
});

export const setRelayFlagCommand = defineCommand({
  name: 'platform.flag.set_relay',
  module: 'F15.S04.M02',
  capability: CAP_FLAG_SET_RELAY,
  input: setRelayFlagInput,
  output: flagMutationOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  resource: (i) => ({ type: 'flag_setting', id: i.key }),
  async handler(ctx, input) {
    const exists = await checkRelayTenantExists(ctx.ports, input.tenantId);
    if (!exists.ok) return exists;
    const auth = await checkRelayOperator(ctx.actor, ctx.ports, input.tenantId);
    if (!auth.ok) {
      recordRelayChangeMetric(metricsFromPorts(ctx.ports), 'forbidden');
      return auth;
    }
    if (input.tenantId !== ctx.tenantId) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'tenantId', code: 'TENANT_MISMATCH' }] }));
    }
    return executeMutation(ctx, 'relay', input.tenantId, {
      kind: 'set',
      scope: 'relay',
      key: input.key,
      value: input.value,
      betaRoles: input.betaRoles,
      cascade: input.cascade,
      reason: input.reason,
      expectedRevision: input.expectedRevision ?? ctx.expectedRevision,
      requireReason: true,
    });
  },
});

export const resetFlagCommand = defineCommand({
  name: 'platform.flag.reset',
  module: 'F15.S04.M02',
  capability: CAP_FLAG_SET,
  input: resetFlagInput,
  output: flagMutationOutput,
  idempotent: true,
  surface: 'vault',
  auth: 'required',
  resource: (i) => ({ type: 'flag_setting', id: i.key }),
  async handler(ctx, input) {
    if (input.scope !== undefined && input.scope !== 'vault') {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'scope', code: 'VAULT_SCOPE_ONLY' }] }));
    }
    const owner = await checkVaultOwner(ctx);
    if (!owner.ok) return owner;
    return executeMutation(ctx, 'vault', ctx.tenantId, {
      kind: 'reset',
      scope: 'vault',
      key: input.key,
      cascade: input.cascade,
      expectedRevision: input.expectedRevision,
      requireReason: false,
    });
  },
});

export const resetRelayFlagCommand = defineCommand({
  name: 'platform.flag.reset_relay',
  module: 'F15.S04.M02',
  capability: CAP_FLAG_SET_RELAY,
  input: resetRelayFlagInput,
  output: flagMutationOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  resource: (i) => ({ type: 'flag_setting', id: i.key }),
  async handler(ctx, input) {
    const exists = await checkRelayTenantExists(ctx.ports, input.tenantId);
    if (!exists.ok) return exists;
    const auth = await checkRelayOperator(ctx.actor, ctx.ports, input.tenantId);
    if (!auth.ok) {
      recordRelayChangeMetric(metricsFromPorts(ctx.ports), 'forbidden');
      return auth;
    }
    if (input.tenantId !== ctx.tenantId) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'tenantId', code: 'TENANT_MISMATCH' }] }));
    }
    return executeMutation(ctx, 'relay', input.tenantId, {
      kind: 'reset',
      scope: 'relay',
      key: input.key,
      cascade: input.cascade,
      expectedRevision: input.expectedRevision,
      reason: input.reason,
      requireReason: true,
    });
  },
});

export const evaluateFlagsQuery = defineQuery({
  name: 'platform.flag.evaluate',
  module: 'F15.S04.M02',
  capability: CAP_FLAG_READ_EFFECTIVE,
  input: evaluateFlagsInput,
  output: evaluateFlagsOutput,
  surface: 'both',
  auth: 'public',
  async handler(ctx, input) {
    if (input.scope === 'vault') {
      const owner = await checkVaultOwner(ctx);
      if (!owner.ok) return owner;
      if (input.tenantId !== undefined && input.tenantId !== ctx.tenantId) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'tenantId', code: 'TENANT_MISMATCH' }] }));
      }
    } else {
      const targetTenant = input.tenantId ?? ctx.tenantId;
      const exists = await checkRelayTenantExists(ctx.ports, targetTenant);
      if (!exists.ok) return exists;
      if (input.tenantId !== undefined && input.tenantId !== ctx.tenantId) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'tenantId', code: 'TENANT_MISMATCH' }] }));
      }
    }

    const tenantId = input.scope === 'vault' ? ctx.tenantId : (input.tenantId ?? ctx.tenantId);
    const registry = registryFromPorts(ctx.ports);
    const runtime = runtimeFromPorts(ctx.ports);
    const metrics = input.scope === 'relay' ? metricsFromPorts(ctx.ports) : undefined;
    const roles = input.roles ?? (ctx.actor.kind === 'anonymous' ? [] : ctx.actor.roles);
    const showBeta = input.scope === 'vault' ? showBetaFromPorts(ctx.ports) : undefined;

    const out = evaluateWithRuntime({
      scope: input.scope,
      tenantId,
      roles,
      keys: input.keys,
      registry,
      runtime,
      clock: ctx.clock,
      logger: ctx.log,
      metrics,
      showBeta,
      readSettings: () => loadScopeSettings(ctx.tx, input.scope),
      readMirror: () => ctx.tx.repo(flagMirrorRepo).get(flagMirrorRecordId(input.scope))?.data,
    });

    return ok({
      values: out.values,
      cachedUntil: out.cachedUntil,
      registryHash: out.registryHash,
      source: out.source,
    });
  },
});

export const listFlagsQuery = defineQuery({
  name: 'platform.flag.list',
  module: 'F15.S04.M02',
  capability: CAP_FLAG_READ_SETTINGS,
  input: listFlagsInput,
  output: listFlagsOutput,
  surface: 'both',
  auth: 'required',
  async handler(ctx, input) {
    if (input.scope === 'vault') {
      const owner = await checkVaultOwner(ctx);
      if (!owner.ok) return owner;
      if (input.tenantId !== undefined && input.tenantId !== ctx.tenantId) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'tenantId', code: 'TENANT_MISMATCH' }] }));
      }
    } else {
      const targetTenant = input.tenantId ?? ctx.tenantId;
      const exists = await checkRelayTenantExists(ctx.ports, targetTenant);
      if (!exists.ok) return exists;
      const auth = await checkRelayOperator(ctx.actor, ctx.ports, targetTenant);
      if (!auth.ok) return auth;
      if (input.tenantId !== undefined && input.tenantId !== ctx.tenantId) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'tenantId', code: 'TENANT_MISMATCH' }] }));
      }
    }

    let settings: Map<string, StoredFlagRule>;
    try {
      settings = loadScopeSettings(ctx.tx, input.scope);
    } catch {
      return err(appError('DEPENDENCY_UNAVAILABLE', { params: { dependency: 'storage' } }));
    }

    const registry = registryFromPorts(ctx.ports);
    const idx = indexFlagRegistry(registry);
    const roles = ctx.actor.kind === 'anonymous' ? [] : ctx.actor.roles;
    const showBeta = input.scope === 'vault' ? showBetaFromPorts(ctx.ports) : undefined;
    const evalOut = evaluateAllFlags(registry, settings, {
      scope: input.scope,
      source: 'committed',
      roles,
      showBeta,
    });

    const start = input.cursor !== undefined ? idx.allKeys.findIndex((k) => k > input.cursor!) : 0;
    const remaining = start === -1 ? [] : idx.allKeys.slice(start);
    const pageKeys = remaining.slice(0, input.limit);

    const items: FlagListItem[] = pageKeys.map((key) => {
      const stored = settings.get(key);
      const value = stored ? stored.value : (idx.modules.get(key)?.defaultState ?? (idx.modulesOf.get(key)?.some((m) => m.defaultState === 'on') ? 'on' : 'off'));
      const blockedBy = computeBlockedBy(registry, settings, key, roles, input.scope, showBeta);
      return {
        key,
        value,
        ...(stored?.betaRoles ? { betaRoles: [...stored.betaRoles] } : {}),
        effective: evalOut.values[key] ?? 'off',
        ...(blockedBy.length > 0 ? { blockedBy } : {}),
        revision: stored?.revision ?? 0,
        ...(stored?.reason !== undefined ? { reason: stored.reason } : {}),
        ...(stored?.changedBy !== undefined ? { changedBy: stored.changedBy } : {}),
        ...(stored?.updatedAt !== undefined ? { updatedAt: stored.updatedAt } : {}),
      };
    });

    const hasMore = pageKeys.length < remaining.length;
    const nextCursor = hasMore ? pageKeys[pageKeys.length - 1] : undefined;
    return ok({ items, ...(nextCursor !== undefined ? { nextCursor } : {}) });
  },
});

export const onTenantCreatedSubscriber = defineSubscriber({
  name: 'platform.flags_tenant_created',
  module: 'F15.S04.M02',
  events: [tenantCreatedView],
  handler(ctx: ConsumerContext, env) {
    const runtime = runtimeFromPorts(ctx.ports);
    runtime.invalidate('relay', env.payload.tenantId);
    runtime.invalidate('relay', env.tenantId);
    return ok(undefined);
  },
});

export const onDeletionCompletedSubscriber = defineSubscriber({
  name: 'platform.flags_deletion_completed',
  module: 'F15.S04.M02',
  events: [deletionCompletedView],
  handler(ctx: ConsumerContext) {
    const runtime = runtimeFromPorts(ctx.ports);
    runtime.invalidate('vault', ctx.tenantId);
    runtime.clearLastCommitted('vault', ctx.tenantId);

    // Defensive cleanup/confirmation: remove any remaining vault-scope FlagSetting and mirror rows.
    const settingRepo = ctx.tx.repo(flagSettingRepo);
    for (;;) {
      const page = settingRepo.query({ where: { scope: 'vault' }, limit: 200 });
      if (!page.ok) return err(page.error);
      if (page.value.items.length === 0) break;
      for (const row of page.value.items) {
        const rem = settingRepo.remove(row.id, { expectedRevision: row.revision });
        if (!rem.ok) return rem;
      }
      if (!page.value.nextCursor) break;
    }

    const mirrorRepo = ctx.tx.repo(flagMirrorRepo);
    const mirror = mirrorRepo.get(flagMirrorRecordId('vault'));
    if (mirror) {
      const rem = mirrorRepo.remove(mirror.id, { expectedRevision: mirror.revision });
      if (!rem.ok) return rem;
    }
    return ok(undefined);
  },
});

export const flagCommands = [
  setFlagCommand,
  setRelayFlagCommand,
  resetFlagCommand,
  resetRelayFlagCommand,
] as const;

export const flagQueries = [
  evaluateFlagsQuery,
  listFlagsQuery,
] as const;

export const flagSubscribers = [
  onTenantCreatedSubscriber,
  onDeletionCompletedSubscriber,
] as const;

export const flagDefinitions = [
  ...flagCommands,
  ...flagQueries,
  ...flagSubscribers,
] as const;
