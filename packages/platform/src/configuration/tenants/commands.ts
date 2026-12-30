// F15.S04.M03 Tenants: all 8 commands & queries + 3 event subscribers.
import {
  appError,
  canonicalJson,
  defineCommand,
  defineQuery,
  defineSubscriber,
  err,
  isUuidV7,
  ok,
  sha256Hex,
  type Actor,
  type AppError,
  type CommandContext,
  type ConsumerContext,
  type MetricsRegistry,
  type Ports,
  type Result,
  type WriteScope,
} from '@classrup/kernel';
import {
  TENANT_PORTS,
  type RelaySignerPort,
  type TenantRolePort,
  type TenantVaultOwnerPort,
  type UnsignedTenantConfig,
} from './ports.ts';
import {
  computeConfigStatementCid,
  tenantBootstrapFromPorts,
  tenantMetricsFromPorts,
  tenantRolesFromPorts,
  tenantRuntimeFromPorts,
  tenantSignerFromPorts,
} from './runtime.ts';
import {
  A11Y_MOTION_VALUES,
  DEFAULT_JURISDICTION_PROFILE,
  DEFAULT_LOCAL_LIMITS,
  DEFAULT_TENANT_LIMITS,
  LOCAL_SETTINGS_RECORD_ID,
  MONEY_DISPLAY_VALUES,
  TENANT_ARCHIVE_MIN_SUSPEND_MS,
  TENANT_CONFIG_SCHEMA_ID,
  TENANT_MAX_COUNT,
  TENANTS_MODULE_ID,
  assignOperatorInput,
  assignOperatorOutput,
  changeTenantStatusInput,
  changeTenantStatusOutput,
  configureTenantInput,
  configureTenantOutput,
  createTenantInput,
  createTenantOutput,
  getLocalSettingsInput,
  getLocalSettingsOutput,
  getTenantInput,
  getTenantOutput,
  listTenantsInput,
  listTenantsOutput,
  localSettingsRepo,
  roleAssignedView,
  roleRevokedView,
  tenantConfigRecordId,
  tenantConfigRepo,
  tenantConfiguredEvent,
  tenantCreatedEvent,
  tenantDeletionCompletedView,
  tenantErrors,
  tenantRepo,
  tenantStatusChangedEvent,
  tenantStatusMachine,
  updateLocalSettingsInput,
  updateLocalSettingsOutput,
  type A11yMotion,
  type LocalSettings,
  type MoneyDisplay,
  type TenantConfigStatement,
  type TenantLimits,
  type TenantPromotion,
  type TenantRecord,
  type TenantStatus,
  type TenantView,
} from './schema.ts';

export const CAP_TENANT_CREATE = 'platform.tenant.create';
export const CAP_TENANT_CONFIGURE = 'platform.tenant.configure';
export const CAP_TENANT_ASSIGN_OPERATOR = 'platform.tenant.assign_operator';
export const CAP_TENANT_CHANGE_STATUS = 'platform.tenant.change_status';
export const CAP_TENANT_READ_PUBLIC = 'platform.tenant.read_public';
export const CAP_TENANT_LIST = 'platform.tenant.list';
export const CAP_LOCAL_SETTINGS_UPDATE = 'platform.local_settings.update';
export const CAP_LOCAL_SETTINGS_READ = 'platform.local_settings.read';

/** Capability-to-role table for createRoleTableAuthz. Fine-grained tenant scope checks run inside handlers. */
export const TENANT_ROLES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  [CAP_TENANT_CREATE]: ['admin'],
  [CAP_TENANT_CONFIGURE]: ['operator', 'admin'],
  [CAP_TENANT_ASSIGN_OPERATOR]: ['admin'],
  [CAP_TENANT_CHANGE_STATUS]: ['operator', 'admin'],
  [CAP_TENANT_READ_PUBLIC]: ['*', 'anonymous'],
  [CAP_TENANT_LIST]: ['admin'],
  [CAP_LOCAL_SETTINGS_UPDATE]: ['member', 'operator', 'admin'],
  [CAP_LOCAL_SETTINGS_READ]: ['member', 'operator', 'admin'],
});

async function checkAdmin(actor: Actor, ports: Ports): Promise<Result<void, AppError>> {
  if (actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
  if (actor.kind === 'system') return ok(undefined);
  const runtime = tenantRuntimeFromPorts(ports);
  const rolesPort = tenantRolesFromPorts(ports, runtime);
  const allowed = await rolesPort.hasRole({ actor, roles: ['admin'] });
  return allowed ? ok(undefined) : err(appError('FORBIDDEN'));
}

async function checkTenantOperatorOrAdmin(actor: Actor, ports: Ports, tenantId: string): Promise<Result<void, AppError>> {
  if (actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
  if (actor.kind === 'system') return ok(undefined);
  const runtime = tenantRuntimeFromPorts(ports);
  const rolesPort = tenantRolesFromPorts(ports, runtime);
  const allowed = await rolesPort.hasRole({ actor, tenantId, roles: ['operator', 'admin'] });
  return allowed ? ok(undefined) : err(appError('FORBIDDEN'));
}

async function checkVaultLocalPrincipal(actor: Actor, ports: Ports, tenantId: string): Promise<Result<void, AppError>> {
  if (actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
  const port = ports[TENANT_PORTS.vaultOwner] as TenantVaultOwnerPort | undefined;
  if (port) {
    return (await port.isOwner({ actor, tenantId })) ? ok(undefined) : err(appError('FORBIDDEN'));
  }
  if (actor.kind !== 'user' && actor.kind !== 'system') {
    return err(appError('FORBIDDEN'));
  }
  return ok(undefined);
}

function recordTenantChangeMetric(metrics: MetricsRegistry | undefined, outcome: 'ok' | 'conflict' | 'invalid' | 'forbidden'): void {
  metrics?.counter({
    name: 'classrup_platform_tenant_changes_total',
    help: 'Relay tenant mutations by outcome.',
    labels: ['outcome'],
  }).inc({ outcome });
}

function validatePromotion(
  promotion: TenantPromotion,
  operatorKeys: readonly string[],
  allowedCurrencies: readonly string[],
  relayId: string,
  pathPrefix: string,
): Result<void, AppError> {
  const fields: { path: string; code: string }[] = [];
  if (!operatorKeys.includes(promotion.operatorDid)) {
    fields.push({ path: `${pathPrefix}.operatorDid`, code: 'OPERATOR_NOT_ASSIGNED' });
  }
  if (promotion.operatorMailbox.relayId !== relayId) {
    fields.push({ path: `${pathPrefix}.operatorMailbox.relayId`, code: 'RELAY_ID_MISMATCH' });
  }
  promotion.tiers.forEach((tier, index) => {
    if (!allowedCurrencies.includes(tier.price.currency)) {
      fields.push({ path: `${pathPrefix}.tiers.${index}.price.currency`, code: 'CURRENCY_NOT_ALLOWED' });
    }
  });
  if (fields.length > 0) {
    return err(appError('VALIDATION_FAILED', { fields }));
  }
  return ok(undefined);
}

async function derivedOperatorKeys(rolesPort: TenantRolePort, tenantId: string, fallback: readonly string[] = []): Promise<string[]> {
  const assignments = await rolesPort.listOperatorAssignments(tenantId);
  const keys = [...new Set(assignments.map((a) => a.subjectKey))];
  if (keys.length === 0 && fallback.length > 0) {
    return [...new Set(fallback)].sort();
  }
  return keys.sort();
}

async function signAndStoreConfigStatement(opts: {
  readonly tx: WriteScope;
  readonly signer: RelaySignerPort;
  readonly tenant: Omit<TenantRecord, 'configStatementCid'>;
  readonly operatorKeys: readonly string[];
  readonly issuedAt: string;
}): Promise<Result<TenantConfigStatement, AppError>> {
  const cfgRepo = opts.tx.repo(tenantConfigRepo);
  const recId = tenantConfigRecordId(opts.tenant.id, opts.tenant.revision);
  const existing = cfgRepo.get(recId);
  if (existing) {
    return ok(existing.data.statement);
  }

  const unsigned: UnsignedTenantConfig = {
    schema: TENANT_CONFIG_SCHEMA_ID,
    relayId: opts.signer.relayId,
    tenantId: opts.tenant.id,
    slug: opts.tenant.slug,
    displayName: opts.tenant.displayName,
    revision: opts.tenant.revision,
    status: opts.tenant.status,
    ...(opts.tenant.suspendedReason !== undefined ? { suspendedReason: opts.tenant.suspendedReason } : {}),
    allowedCurrencies: [...opts.tenant.allowedCurrencies],
    jurisdictionProfile: {
      ...(opts.tenant.jurisdictionProfile.publisherId !== undefined ? { publisherId: opts.tenant.jurisdictionProfile.publisherId } : {}),
      code: opts.tenant.jurisdictionProfile.code,
    },
    defaultLocale: opts.tenant.defaultLocale,
    limits: { ...opts.tenant.limits },
    ...(opts.tenant.promotion !== undefined ? { promotion: opts.tenant.promotion } : {}),
    operatorKeys: [...opts.operatorKeys],
    issuedAt: opts.issuedAt,
  };

  const cid = await computeConfigStatementCid(unsigned);
  const signed = await opts.signer.signTenantConfig(unsigned, cid);
  const statement: TenantConfigStatement = {
    ...unsigned,
    allowedCurrencies: [...unsigned.allowedCurrencies],
    operatorKeys: [...unsigned.operatorKeys],
    relayId: signed.relayId,
    keyId: signed.keyId,
    cid,
    sig: signed.sig,
  };

  const saved = cfgRepo.put(
    recId,
    { tenantId: opts.tenant.id, revision: opts.tenant.revision, cid, statement },
    { expectedRevision: 0 },
  );
  if (!saved.ok) return saved;
  return ok(statement);
}

function mergeLimits(base: TenantLimits, patch: Partial<TenantLimits> | undefined): TenantLimits {
  if (!patch) return { ...base };
  return {
    maxIndexedListingsPerPublisher: patch.maxIndexedListingsPerPublisher ?? base.maxIndexedListingsPerPublisher,
    maxUploadBytes: patch.maxUploadBytes ?? base.maxUploadBytes,
    maxMailboxBytesPerRecipient: patch.maxMailboxBytesPerRecipient ?? base.maxMailboxBytesPerRecipient,
    maxEnvelopeBytes: patch.maxEnvelopeBytes ?? base.maxEnvelopeBytes,
    maxCycleLength: patch.maxCycleLength ?? base.maxCycleLength,
    anonymousAllowed: patch.anonymousAllowed ?? base.anonymousAllowed,
    anonymousMinRadiusKm: patch.anonymousMinRadiusKm ?? base.anonymousMinRadiusKm,
    anonymousCenterLevel: patch.anonymousCenterLevel ?? base.anonymousCenterLevel,
    maxDepth: patch.maxDepth ?? base.maxDepth,
  };
}

function listAllTenants(tx: CommandContext['tx'] | ConsumerContext['tx']): Result<readonly { readonly id: string; readonly revision: number; readonly data: TenantRecord }[], AppError> {
  const page = tx.repo(tenantRepo).query({ limit: TENANT_MAX_COUNT + 1 });
  if (!page.ok) return page;
  return ok(page.value.items);
}

function isLocalCliBootstrap(ctx: CommandContext): boolean {
  return ctx.ports[TENANT_PORTS.cliBootstrap] === true || ctx.actor.kind === 'system';
}

// ------------------------------------------------------------------ Commands (5)

export const createTenantCommand = defineCommand({
  name: 'platform.tenant.create',
  module: TENANTS_MODULE_ID,
  capability: CAP_TENANT_CREATE,
  input: createTenantInput,
  output: createTenantOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  async handler(ctx, input) {
    const runtime = tenantRuntimeFromPorts(ctx.ports);
    const metrics = tenantMetricsFromPorts(ctx.ports);
    const signer = tenantSignerFromPorts(ctx.ports, runtime);
    const rolesPort = tenantRolesFromPorts(ctx.ports, runtime);
    const bootstrapPort = tenantBootstrapFromPorts(ctx.ports, runtime);

    // V17: HTTP create by an admin must never carry adminKey or breakGlassReason.
    const cli = isLocalCliBootstrap(ctx);
    if (!cli && (input.adminKey !== undefined || input.breakGlassReason !== undefined)) {
      const fields: { path: string; code: string }[] = [];
      if (input.adminKey !== undefined) fields.push({ path: 'adminKey', code: 'CLI_BOOTSTRAP_ONLY' });
      if (input.breakGlassReason !== undefined) fields.push({ path: 'breakGlassReason', code: 'CLI_BOOTSTRAP_ONLY' });
      recordTenantChangeMetric(metrics, 'invalid');
      return err(appError('VALIDATION_FAILED', { fields }));
    }

    if (!cli) {
      const auth = await checkAdmin(ctx.actor, ctx.ports);
      if (!auth.ok) {
        recordTenantChangeMetric(metrics, 'forbidden');
        return auth;
      }
    }

    const jurisdictionProfile = input.jurisdictionProfile ?? DEFAULT_JURISDICTION_PROFILE;
    const defaultLocale = input.defaultLocale ?? 'en';
    const limits = mergeLimits(DEFAULT_TENANT_LIMITS, input.limits);
    const sortedInputOperators = [...input.operatorKeys].sort();

    // V11 + idempotent create/bootstrap check by slug.
    const tRepo = ctx.tx.repo(tenantRepo);
    const bySlug = tRepo.query({ where: { slug: input.slug }, limit: 1 });
    if (!bySlug.ok) return bySlug;
    const existing = bySlug.value.items[0];
    if (existing) {
      const existingOps = await derivedOperatorKeys(rolesPort, existing.id);
      const same =
        existing.data.displayName === input.displayName
        && canonicalJson(existing.data.allowedCurrencies) === canonicalJson(input.allowedCurrencies)
        && canonicalJson(existing.data.jurisdictionProfile) === canonicalJson(jurisdictionProfile)
        && existing.data.defaultLocale === defaultLocale
        && canonicalJson(existing.data.limits) === canonicalJson(limits)
        && canonicalJson(existing.data.promotion ?? null) === canonicalJson(input.promotion ?? null)
        && canonicalJson(existingOps) === canonicalJson(sortedInputOperators);
      if (same) {
        const assignments = await rolesPort.listOperatorAssignments(existing.id);
        return ok({
          tenantId: existing.id,
          revision: existing.revision,
          status: existing.data.status,
          configStatementCid: existing.data.configStatementCid,
          roleAssignmentIds: assignments.map((a) => a.assignmentId),
        });
      }
      recordTenantChangeMetric(metrics, 'conflict');
      return err(tenantErrors.make('PLATFORM_TENANT_SLUG_TAKEN', { params: { slug: input.slug } }));
    }

    // V09: relay hosts at most 50 tenants (or 1 on a single-tenant relay).
    const allRes = listAllTenants(ctx.tx);
    if (!allRes.ok) return allRes;
    if (allRes.value.length >= runtime.maxTenants) {
      recordTenantChangeMetric(metrics, 'conflict');
      return err(tenantErrors.make('PLATFORM_TENANT_LIMIT', { params: { maxTenants: runtime.maxTenants } }));
    }

    // V18: validate promotion against operatorKeys, relayId, and allowedCurrencies.
    if (input.promotion !== undefined) {
      const promoErr = validatePromotion(input.promotion, sortedInputOperators, input.allowedCurrencies, signer.relayId, 'promotion');
      if (!promoErr.ok) {
        recordTenantChangeMetric(metrics, 'invalid');
        return promoErr;
      }
    }

    const tenantId = ctx.ids.next();
    const bootRes = await bootstrapPort.bootstrap({
      ...(input.adminKey !== undefined ? { adminKey: input.adminKey } : {}),
      operatorKeys: sortedInputOperators,
      tenantId,
      ...(input.breakGlassReason !== undefined ? { breakGlassReason: input.breakGlassReason } : {}),
      ...(input.osUser !== undefined ? { osUser: input.osUser } : {}),
    });
    if (!bootRes.ok) {
      recordTenantChangeMetric(metrics, 'conflict');
      return bootRes;
    }

    const operatorKeys = await derivedOperatorKeys(rolesPort, tenantId, sortedInputOperators);
    const nowIso = ctx.clock.iso();
    const baseTenant: Omit<TenantRecord, 'configStatementCid'> = {
      id: tenantId,
      slug: input.slug,
      displayName: input.displayName,
      status: 'active',
      allowedCurrencies: [...input.allowedCurrencies],
      jurisdictionProfile,
      defaultLocale,
      limits,
      ...(input.promotion !== undefined ? { promotion: input.promotion } : {}),
      revision: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const stmtRes = await signAndStoreConfigStatement({
      tx: ctx.tx,
      signer,
      tenant: baseTenant,
      operatorKeys,
      issuedAt: nowIso,
    });
    if (!stmtRes.ok) return stmtRes;

    const fullTenant: TenantRecord = {
      ...baseTenant,
      configStatementCid: stmtRes.value.cid,
    };
    const saved = tRepo.put(tenantId, fullTenant, { expectedRevision: 0 });
    if (!saved.ok) return saved;

    runtime.invalidate(tenantId);

    ctx.emit(tenantCreatedEvent, {
      aggregate: { type: 'tenant', id: tenantId },
      revision: 1,
      payload: {
        tenantId,
        slug: fullTenant.slug,
        revision: 1,
        allowedCurrencies: fullTenant.allowedCurrencies,
        defaultLocale: fullTenant.defaultLocale,
        jurisdictionProfile: fullTenant.jurisdictionProfile,
        limits: fullTenant.limits,
        ...(fullTenant.promotion !== undefined ? { promotion: fullTenant.promotion } : {}),
        operatorKeys,
        configStatementCid: stmtRes.value.cid,
      },
    });

    ctx.emit(tenantConfiguredEvent, {
      aggregate: { type: 'tenant', id: tenantId },
      revision: 1,
      payload: {
        tenantId,
        revision: 1,
        changed: [],
        status: 'active',
        allowedCurrencies: fullTenant.allowedCurrencies,
        removedCurrencies: [],
        jurisdictionProfile: fullTenant.jurisdictionProfile,
        defaultLocale: fullTenant.defaultLocale,
        limits: fullTenant.limits,
        ...(fullTenant.promotion !== undefined ? { promotion: fullTenant.promotion } : {}),
        operatorKeys,
        configStatementCid: stmtRes.value.cid,
      },
    });

    recordTenantChangeMetric(metrics, 'ok');
    return ok({
      tenantId,
      revision: 1,
      status: 'active',
      configStatementCid: stmtRes.value.cid,
      roleAssignmentIds: [...bootRes.value.roleAssignmentIds],
    });
  },
});

export const configureTenantCommand = defineCommand({
  name: 'platform.tenant.configure',
  module: TENANTS_MODULE_ID,
  capability: CAP_TENANT_CONFIGURE,
  input: configureTenantInput,
  output: configureTenantOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  async handler(ctx, input) {
    const runtime = tenantRuntimeFromPorts(ctx.ports);
    const metrics = tenantMetricsFromPorts(ctx.ports);
    const signer = tenantSignerFromPorts(ctx.ports, runtime);
    const rolesPort = tenantRolesFromPorts(ctx.ports, runtime);

    const auth = await checkTenantOperatorOrAdmin(ctx.actor, ctx.ports, input.tenantId);
    if (!auth.ok) {
      recordTenantChangeMetric(metrics, 'forbidden');
      return auth;
    }

    const tRepo = ctx.tx.repo(tenantRepo);
    const rec = tRepo.get(input.tenantId);
    if (!rec) return err(appError('NOT_FOUND'));

    // V08: configure allowed in active and suspended, refused in archived.
    if (rec.data.status === 'archived') {
      recordTenantChangeMetric(metrics, 'forbidden');
      return err(tenantErrors.make('PLATFORM_TENANT_SUSPENDED', { params: { tenantId: input.tenantId, status: 'archived' } }));
    }

    // V10: expectedRevision check.
    if (rec.revision !== input.expectedRevision) {
      recordTenantChangeMetric(metrics, 'conflict');
      return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));
    }

    const rl = runtime.checkConfigureRate(ctx.actor, ctx.clock.now());
    if (!rl.allowed) {
      return err(appError('RATE_LIMITED', { retryAfterMs: rl.retryAfterMs, params: { retryAfterMs: rl.retryAfterMs } }));
    }

    const p = input.patch;
    const nextDisplayName = p.displayName ?? rec.data.displayName;
    const nextCurrencies = p.allowedCurrencies ? [...p.allowedCurrencies] : [...rec.data.allowedCurrencies];
    const nextProfile = p.jurisdictionProfile ?? rec.data.jurisdictionProfile;
    const nextLocale = p.defaultLocale ?? rec.data.defaultLocale;
    const nextLimits = mergeLimits(rec.data.limits, p.limits);
    const nextPromotion: TenantPromotion | undefined =
      p.promotion === undefined ? rec.data.promotion : (p.promotion === null ? undefined : p.promotion);

    const operatorKeys = await derivedOperatorKeys(rolesPort, input.tenantId);
    if (nextPromotion !== undefined) {
      const promoErr = validatePromotion(nextPromotion, operatorKeys, nextCurrencies, signer.relayId, 'patch.promotion');
      if (!promoErr.ok) {
        recordTenantChangeMetric(metrics, 'invalid');
        return promoErr;
      }
    }

    const changed: string[] = [];
    if (nextDisplayName !== rec.data.displayName) changed.push('displayName');
    if (canonicalJson(nextCurrencies) !== canonicalJson(rec.data.allowedCurrencies)) changed.push('allowedCurrencies');
    if (canonicalJson(nextProfile) !== canonicalJson(rec.data.jurisdictionProfile)) changed.push('jurisdictionProfile');
    if (nextLocale !== rec.data.defaultLocale) changed.push('defaultLocale');
    if (canonicalJson(nextLimits) !== canonicalJson(rec.data.limits)) changed.push('limits');
    if (canonicalJson(nextPromotion ?? null) !== canonicalJson(rec.data.promotion ?? null)) changed.push('promotion');

    const removedCurrencies = rec.data.allowedCurrencies.filter((c) => !nextCurrencies.includes(c));
    const nextRevision = rec.revision + 1;
    const nowIso = ctx.clock.iso();

    const baseTenant: Omit<TenantRecord, 'configStatementCid'> = {
      id: rec.data.id,
      slug: rec.data.slug,
      displayName: nextDisplayName,
      status: rec.data.status,
      allowedCurrencies: nextCurrencies,
      jurisdictionProfile: nextProfile,
      defaultLocale: nextLocale,
      limits: nextLimits,
      ...(nextPromotion !== undefined ? { promotion: nextPromotion } : {}),
      ...(rec.data.suspendedReason !== undefined ? { suspendedReason: rec.data.suspendedReason } : {}),
      ...(rec.data.suspendedAt !== undefined ? { suspendedAt: rec.data.suspendedAt } : {}),
      ...(rec.data.archivedAt !== undefined ? { archivedAt: rec.data.archivedAt } : {}),
      revision: nextRevision,
      createdAt: rec.data.createdAt,
      updatedAt: nowIso,
    };

    const stmtRes = await signAndStoreConfigStatement({
      tx: ctx.tx,
      signer,
      tenant: baseTenant,
      operatorKeys,
      issuedAt: nowIso,
    });
    if (!stmtRes.ok) return stmtRes;

    const fullTenant: TenantRecord = { ...baseTenant, configStatementCid: stmtRes.value.cid };
    const saved = tRepo.put(rec.id, fullTenant, { expectedRevision: rec.revision });
    if (!saved.ok) return saved;

    runtime.invalidate(rec.id);

    ctx.emit(tenantConfiguredEvent, {
      aggregate: { type: 'tenant', id: rec.id },
      revision: nextRevision,
      payload: {
        tenantId: rec.id,
        revision: nextRevision,
        changed,
        status: fullTenant.status,
        allowedCurrencies: fullTenant.allowedCurrencies,
        removedCurrencies,
        jurisdictionProfile: fullTenant.jurisdictionProfile,
        defaultLocale: fullTenant.defaultLocale,
        limits: fullTenant.limits,
        ...(fullTenant.promotion !== undefined ? { promotion: fullTenant.promotion } : {}),
        operatorKeys,
        configStatementCid: stmtRes.value.cid,
      },
    });

    recordTenantChangeMetric(metrics, 'ok');
    try {
      const tenantHash = (await sha256Hex(rec.id)).slice(0, 12);
      ctx.log.info('tenant.configured', { tenantHash, changed, revision: nextRevision });
    } catch {
      // Best-effort diagnostic logging only.
    }

    return ok({
      tenantId: rec.id,
      revision: nextRevision,
      changed,
      configStatementCid: stmtRes.value.cid,
    });
  },
});

export const assignOperatorCommand = defineCommand({
  name: 'platform.tenant.assign_operator',
  module: TENANTS_MODULE_ID,
  capability: CAP_TENANT_ASSIGN_OPERATOR,
  input: assignOperatorInput,
  output: assignOperatorOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  async handler(ctx, input) {
    const runtime = tenantRuntimeFromPorts(ctx.ports);
    const metrics = tenantMetricsFromPorts(ctx.ports);
    const signer = tenantSignerFromPorts(ctx.ports, runtime);
    const rolesPort = tenantRolesFromPorts(ctx.ports, runtime);

    // Admin only: tenant operators cannot add or remove operators.
    const auth = await checkAdmin(ctx.actor, ctx.ports);
    if (!auth.ok) {
      recordTenantChangeMetric(metrics, 'forbidden');
      return auth;
    }

    const tRepo = ctx.tx.repo(tenantRepo);
    const rec = tRepo.get(input.tenantId);
    if (!rec) return err(appError('NOT_FOUND'));
    if (rec.data.status === 'archived') {
      recordTenantChangeMetric(metrics, 'forbidden');
      return err(tenantErrors.make('PLATFORM_TENANT_SUSPENDED', { params: { tenantId: input.tenantId, status: 'archived' } }));
    }
    if (rec.revision !== input.expectedRevision) {
      recordTenantChangeMetric(metrics, 'conflict');
      return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));
    }

    const toAdd = input.add ?? [];
    const toRemove = input.remove ?? [];

    // V07: protect the last active operator assignment of the tenant.
    const currentAssignments = await rolesPort.listOperatorAssignments(input.tenantId);
    const removeSet = new Set(toRemove);
    const remainingKeys = new Set<string>(
      currentAssignments.filter((a) => !removeSet.has(a.assignmentId)).map((a) => a.subjectKey),
    );
    for (const item of toAdd) remainingKeys.add(item.key);
    if (remainingKeys.size < 1) {
      recordTenantChangeMetric(metrics, 'conflict');
      return err(tenantErrors.make('PLATFORM_TENANT_LAST_OPERATOR', { params: { tenantId: input.tenantId } }));
    }

    // Apply additions first, then revocations, delegating to F16 RoleAssignment with role operator and scope tenant:<id>.
    for (const item of toAdd) {
      const assigned = await rolesPort.assignOperator({
        tenantId: input.tenantId,
        subjectKey: item.key,
        expiresInMs: item.expiresInMs,
        actor: ctx.actor,
      });
      if (!assigned.ok) return assigned;
    }
    for (const assignmentId of toRemove) {
      const revoked = await rolesPort.revokeAssignment({
        tenantId: input.tenantId,
        assignmentId,
        actor: ctx.actor,
      });
      if (!revoked.ok) return revoked;
    }

    const updatedAssignments = await rolesPort.listOperatorAssignments(input.tenantId);
    const operatorKeys = [...new Set(updatedAssignments.map((a) => a.subjectKey))].sort();
    const roleAssignmentIds = updatedAssignments.map((a) => a.assignmentId);
    const nextRevision = rec.revision + 1;
    const nowIso = ctx.clock.iso();

    const baseTenant: Omit<TenantRecord, 'configStatementCid'> = {
      ...rec.data,
      revision: nextRevision,
      updatedAt: nowIso,
    };

    const stmtRes = await signAndStoreConfigStatement({
      tx: ctx.tx,
      signer,
      tenant: baseTenant,
      operatorKeys,
      issuedAt: nowIso,
    });
    if (!stmtRes.ok) return stmtRes;

    const saved = tRepo.put(rec.id, { ...baseTenant, configStatementCid: stmtRes.value.cid }, { expectedRevision: rec.revision });
    if (!saved.ok) return saved;

    runtime.invalidate(rec.id);

    ctx.emit(tenantConfiguredEvent, {
      aggregate: { type: 'tenant', id: rec.id },
      revision: nextRevision,
      payload: {
        tenantId: rec.id,
        revision: nextRevision,
        changed: ['operatorKeys'],
        status: rec.data.status,
        allowedCurrencies: rec.data.allowedCurrencies,
        removedCurrencies: [],
        jurisdictionProfile: rec.data.jurisdictionProfile,
        defaultLocale: rec.data.defaultLocale,
        limits: rec.data.limits,
        ...(rec.data.promotion !== undefined ? { promotion: rec.data.promotion } : {}),
        operatorKeys,
        configStatementCid: stmtRes.value.cid,
      },
    });

    recordTenantChangeMetric(metrics, 'ok');
    return ok({
      tenantId: rec.id,
      revision: nextRevision,
      operatorKeys,
      roleAssignmentIds,
      configStatementCid: stmtRes.value.cid,
    });
  },
});

export const changeTenantStatusCommand = defineCommand({
  name: 'platform.tenant.change_status',
  module: TENANTS_MODULE_ID,
  capability: CAP_TENANT_CHANGE_STATUS,
  input: changeTenantStatusInput,
  output: changeTenantStatusOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  async handler(ctx, input) {
    const runtime = tenantRuntimeFromPorts(ctx.ports);
    const metrics = tenantMetricsFromPorts(ctx.ports);
    const signer = tenantSignerFromPorts(ctx.ports, runtime);
    const rolesPort = tenantRolesFromPorts(ctx.ports, runtime);

    // Authorization: archive requires relay admin; suspend/resume require tenant operator or admin.
    const auth = input.status === 'archived'
      ? await checkAdmin(ctx.actor, ctx.ports)
      : await checkTenantOperatorOrAdmin(ctx.actor, ctx.ports, input.tenantId);
    if (!auth.ok) {
      recordTenantChangeMetric(metrics, 'forbidden');
      return auth;
    }

    const tRepo = ctx.tx.repo(tenantRepo);
    const rec = tRepo.get(input.tenantId);
    if (!rec) return err(appError('NOT_FOUND'));

    if (rec.revision !== input.expectedRevision) {
      recordTenantChangeMetric(metrics, 'conflict');
      return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));
    }

    const from: TenantStatus = rec.data.status;
    const to: TenantStatus = input.status;
    const event = to === 'suspended' ? 'suspend' : to === 'active' ? 'resume' : 'archive';
    const nextState = tenantStatusMachine.next(from, event);
    if (!nextState.ok || nextState.value !== to) {
      recordTenantChangeMetric(metrics, 'conflict');
      return err(appError('CONFLICT_STATE', { params: { from, to } }));
    }

    if (to === 'suspended' && (input.reason === undefined || input.reason.trim().length === 0)) {
      recordTenantChangeMetric(metrics, 'invalid');
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'reason', code: 'REQUIRED' }] }));
    }

    const nowMs = ctx.clock.now();
    if (to === 'archived') {
      const suspendedAtMs = rec.data.suspendedAt ? Date.parse(rec.data.suspendedAt) : Number.NaN;
      if (!Number.isFinite(suspendedAtMs) || nowMs - suspendedAtMs < TENANT_ARCHIVE_MIN_SUSPEND_MS) {
        recordTenantChangeMetric(metrics, 'conflict');
        return err(appError('CONFLICT_STATE', { params: { from, to, reason: 'archive_requires_30d_suspended' } }));
      }
      if (rolesPort.revokeAllForTenant) {
        const rev = await rolesPort.revokeAllForTenant(input.tenantId, ctx.actor);
        if (!rev.ok) return rev;
      }
    }

    const operatorKeys = to === 'archived' ? [] : await derivedOperatorKeys(rolesPort, input.tenantId);
    const nextRevision = rec.revision + 1;
    const nowIso = ctx.clock.iso();

    const baseTenant: Omit<TenantRecord, 'configStatementCid'> = {
      id: rec.data.id,
      slug: rec.data.slug,
      displayName: rec.data.displayName,
      status: to,
      allowedCurrencies: rec.data.allowedCurrencies,
      jurisdictionProfile: rec.data.jurisdictionProfile,
      defaultLocale: rec.data.defaultLocale,
      limits: rec.data.limits,
      ...(rec.data.promotion !== undefined ? { promotion: rec.data.promotion } : {}),
      ...(to === 'suspended' ? { suspendedReason: input.reason, suspendedAt: nowIso } : {}),
      ...(to === 'archived' ? {
        ...(rec.data.suspendedReason !== undefined ? { suspendedReason: rec.data.suspendedReason } : {}),
        ...(rec.data.suspendedAt !== undefined ? { suspendedAt: rec.data.suspendedAt } : {}),
        archivedAt: nowIso,
      } : {}),
      revision: nextRevision,
      createdAt: rec.data.createdAt,
      updatedAt: nowIso,
    };

    const stmtRes = await signAndStoreConfigStatement({
      tx: ctx.tx,
      signer,
      tenant: baseTenant,
      operatorKeys,
      issuedAt: nowIso,
    });
    if (!stmtRes.ok) return stmtRes;

    const saved = tRepo.put(rec.id, { ...baseTenant, configStatementCid: stmtRes.value.cid }, { expectedRevision: rec.revision });
    if (!saved.ok) return saved;

    runtime.invalidate(rec.id);

    ctx.emit(tenantStatusChangedEvent, {
      aggregate: { type: 'tenant', id: rec.id },
      revision: nextRevision,
      payload: {
        tenantId: rec.id,
        from,
        to,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        revision: nextRevision,
        configStatementCid: stmtRes.value.cid,
      },
    });

    recordTenantChangeMetric(metrics, 'ok');
    try {
      const tenantHash = (await sha256Hex(rec.id)).slice(0, 12);
      ctx.log.info('tenant.status_changed', { tenantHash, from, to });
    } catch {
      // Best-effort diagnostic logging only.
    }

    return ok({
      tenantId: rec.id,
      revision: nextRevision,
      status: to,
      configStatementCid: stmtRes.value.cid,
    });
  },
});

export const updateLocalSettingsCommand = defineCommand({
  name: 'platform.local_settings.update',
  module: TENANTS_MODULE_ID,
  capability: CAP_LOCAL_SETTINGS_UPDATE,
  input: updateLocalSettingsInput,
  output: updateLocalSettingsOutput,
  idempotent: true,
  surface: 'vault',
  auth: 'required',
  async handler(ctx, input) {
    const auth = await checkVaultLocalPrincipal(ctx.actor, ctx.ports, ctx.tenantId);
    if (!auth.ok) return auth;

    const repo = ctx.tx.repo(localSettingsRepo);
    const existing = repo.get(LOCAL_SETTINGS_RECORD_ID);
    const expected = input.expectedRevision ?? ctx.expectedRevision;
    const currentRevision = existing?.revision ?? 0;

    if (expected !== undefined && expected !== currentRevision) {
      return err(appError('CONFLICT_REVISION', { params: { currentRevision } }));
    }

    const vaultId = existing?.data.vaultId ?? (isUuidV7(ctx.tenantId) ? ctx.tenantId : ctx.ids.next());
    const p = input.patch;

    const curLocale = existing?.data.defaultLocale ?? 'en';
    const curCurrencies = existing?.data.preferredCurrencies ?? [];
    const curLimits = existing?.data.localLimits ?? DEFAULT_LOCAL_LIMITS;
    const curMotion: A11yMotion = existing?.data.a11yMotion ?? 'system';
    const curMoney: MoneyDisplay = existing?.data.moneyDisplay ?? 'symbol';

    const nextLocale = p.defaultLocale ?? curLocale;
    const nextCurrencies = p.preferredCurrencies ? [...p.preferredCurrencies] : [...curCurrencies];
    const nextLimits = {
      maxLocalAttachmentBytes: p.localLimits?.maxLocalAttachmentBytes ?? curLimits.maxLocalAttachmentBytes,
      maxOutboxEntries: p.localLimits?.maxOutboxEntries ?? curLimits.maxOutboxEntries,
    };
    const nextMotion = p.a11yMotion ?? curMotion;
    const nextMoney = p.moneyDisplay ?? curMoney;

    // Idempotent same-patch check: return current revision without rewriting.
    if (
      existing
      && nextLocale === curLocale
      && canonicalJson(nextCurrencies) === canonicalJson(curCurrencies)
      && canonicalJson(nextLimits) === canonicalJson(curLimits)
      && nextMotion === curMotion
      && nextMoney === curMoney
    ) {
      return ok({ revision: existing.revision });
    }

    const nextRevision = currentRevision + 1;
    const nextData: LocalSettings = {
      id: existing?.data.id ?? ctx.ids.next(),
      vaultId,
      defaultLocale: nextLocale,
      preferredCurrencies: nextCurrencies,
      localLimits: nextLimits,
      a11yMotion: nextMotion,
      moneyDisplay: nextMoney,
      ...(existing?.data.knownRelayConfigs !== undefined ? { knownRelayConfigs: existing.data.knownRelayConfigs } : {}),
      revision: nextRevision,
      updatedAt: ctx.clock.iso(),
    };

    const saved = repo.put(LOCAL_SETTINGS_RECORD_ID, nextData, { expectedRevision: currentRevision });
    if (!saved.ok) return saved;
    return ok({ revision: saved.value.revision });
  },
});

// ------------------------------------------------------------------ Queries (3)

export const getTenantQuery = defineQuery({
  name: 'platform.tenant.get',
  module: TENANTS_MODULE_ID,
  capability: CAP_TENANT_READ_PUBLIC,
  input: getTenantInput,
  output: getTenantOutput,
  surface: 'relay',
  auth: 'public',
  async handler(ctx, input) {
    const tRepo = ctx.tx.repo(tenantRepo);
    const cRepo = ctx.tx.repo(tenantConfigRepo);

    let tenantRec: { readonly id: string; readonly revision: number; readonly data: TenantRecord } | undefined;
    if (input.tenantId !== undefined) {
      tenantRec = tRepo.get(input.tenantId);
      if (tenantRec && input.slug !== undefined && tenantRec.data.slug !== input.slug) {
        return err(appError('NOT_FOUND'));
      }
    } else if (input.slug !== undefined) {
      const q = tRepo.query({ where: { slug: input.slug }, limit: 1 });
      if (!q.ok) return q;
      tenantRec = q.value.items[0];
    } else {
      // Default to the relay's only tenant when unambiguous.
      const q = tRepo.query({ limit: 2 });
      if (!q.ok) return q;
      if (q.value.items.length !== 1) return err(appError('NOT_FOUND'));
      tenantRec = q.value.items[0];
    }

    if (!tenantRec) return err(appError('NOT_FOUND'));
    const targetRev = input.revision ?? tenantRec.data.revision;
    const cfgRec = cRepo.get(tenantConfigRecordId(tenantRec.id, targetRev));
    if (!cfgRec) return err(appError('NOT_FOUND'));

    return ok({ statement: cfgRec.data.statement });
  },
});

export const listTenantsQuery = defineQuery({
  name: 'platform.tenant.list',
  module: TENANTS_MODULE_ID,
  capability: CAP_TENANT_LIST,
  input: listTenantsInput,
  output: listTenantsOutput,
  surface: 'relay',
  auth: 'required',
  async handler(ctx, input) {
    const auth = await checkAdmin(ctx.actor, ctx.ports);
    if (!auth.ok) return auth;

    const runtime = tenantRuntimeFromPorts(ctx.ports);
    const rolesPort = tenantRolesFromPorts(ctx.ports, runtime);
    const tRepo = ctx.tx.repo(tenantRepo);
    const page = tRepo.query({
      ...(input.status !== undefined ? { where: { status: input.status } } : {}),
      ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
      limit: input.limit,
    });
    if (!page.ok) return page;

    const items: TenantView[] = [];
    for (const rec of page.value.items) {
      const operatorKeys = await derivedOperatorKeys(rolesPort, rec.id);
      items.push({ ...rec.data, operatorKeys });
    }

    return ok({
      items,
      ...(page.value.nextCursor !== undefined ? { nextCursor: page.value.nextCursor } : {}),
    });
  },
});

export const getLocalSettingsQuery = defineQuery({
  name: 'platform.local_settings.get',
  module: TENANTS_MODULE_ID,
  capability: CAP_LOCAL_SETTINGS_READ,
  input: getLocalSettingsInput,
  output: getLocalSettingsOutput,
  surface: 'vault',
  auth: 'required',
  async handler(ctx) {
    const auth = await checkVaultLocalPrincipal(ctx.actor, ctx.ports, ctx.tenantId);
    if (!auth.ok) return auth;

    const existing = ctx.tx.repo(localSettingsRepo).get(LOCAL_SETTINGS_RECORD_ID);
    if (!existing) {
      const fallbackVaultId = isUuidV7(ctx.tenantId) ? ctx.tenantId : ctx.ids.next();
      return ok({
        vaultId: fallbackVaultId,
        defaultLocale: 'en',
        preferredCurrencies: [],
        localLimits: { ...DEFAULT_LOCAL_LIMITS },
        a11yMotion: 'system',
        moneyDisplay: 'symbol',
        revision: 0,
      });
    }

    const rawMotion = existing.data.a11yMotion;
    const rawMoney = existing.data.moneyDisplay;
    const a11yMotion: A11yMotion = rawMotion && (A11Y_MOTION_VALUES as readonly string[]).includes(rawMotion) ? rawMotion : 'system';
    const moneyDisplay: MoneyDisplay = rawMoney && (MONEY_DISPLAY_VALUES as readonly string[]).includes(rawMoney) ? rawMoney : 'symbol';

    return ok({
      vaultId: existing.data.vaultId,
      defaultLocale: existing.data.defaultLocale,
      preferredCurrencies: [...existing.data.preferredCurrencies],
      localLimits: { ...existing.data.localLimits },
      a11yMotion,
      moneyDisplay,
      ...(existing.data.knownRelayConfigs !== undefined ? { knownRelayConfigs: existing.data.knownRelayConfigs } : {}),
      revision: existing.revision,
    });
  },
});

// ------------------------------------------------------------------ Subscribers (3)

async function reissueForRoleChange(ctx: ConsumerContext, scope: string, role: string): Promise<Result<void, AppError>> {
  if (role !== 'operator' || !scope.startsWith('tenant:')) return ok(undefined);
  const tenantId = scope.slice('tenant:'.length);
  if (!tenantId) return ok(undefined);

  const tRepo = ctx.tx.repo(tenantRepo);
  const rec = tRepo.get(tenantId);
  if (!rec || rec.data.status === 'archived') return ok(undefined);

  const runtime = tenantRuntimeFromPorts(ctx.ports);
  const signer = tenantSignerFromPorts(ctx.ports, runtime);
  const rolesPort = tenantRolesFromPorts(ctx.ports, runtime);
  const operatorKeys = await derivedOperatorKeys(rolesPort, tenantId);
  const nextRevision = rec.revision + 1;
  const nowIso = ctx.clock.iso();

  const baseTenant: Omit<TenantRecord, 'configStatementCid'> = {
    ...rec.data,
    revision: nextRevision,
    updatedAt: nowIso,
  };

  const stmtRes = await signAndStoreConfigStatement({
    tx: ctx.tx,
    signer,
    tenant: baseTenant,
    operatorKeys,
    issuedAt: nowIso,
  });
  if (!stmtRes.ok) return stmtRes;

  const saved = tRepo.put(rec.id, { ...baseTenant, configStatementCid: stmtRes.value.cid }, { expectedRevision: rec.revision });
  if (!saved.ok) return saved;

  runtime.invalidate(rec.id);

  ctx.emit(tenantConfiguredEvent, {
    aggregate: { type: 'tenant', id: rec.id },
    revision: nextRevision,
    payload: {
      tenantId: rec.id,
      revision: nextRevision,
      changed: ['operatorKeys'],
      status: rec.data.status,
      allowedCurrencies: rec.data.allowedCurrencies,
      removedCurrencies: [],
      jurisdictionProfile: rec.data.jurisdictionProfile,
      defaultLocale: rec.data.defaultLocale,
      limits: rec.data.limits,
      ...(rec.data.promotion !== undefined ? { promotion: rec.data.promotion } : {}),
      operatorKeys,
      configStatementCid: stmtRes.value.cid,
    },
  });

  return ok(undefined);
}

export const onTenantRoleAssignedSubscriber = defineSubscriber({
  name: 'platform.tenants_role_assigned',
  module: TENANTS_MODULE_ID,
  events: [roleAssignedView],
  handler(ctx, env) {
    return reissueForRoleChange(ctx, env.payload.scope, env.payload.role);
  },
});

export const onTenantRoleRevokedSubscriber = defineSubscriber({
  name: 'platform.tenants_role_revoked',
  module: TENANTS_MODULE_ID,
  events: [roleRevokedView],
  handler(ctx, env) {
    return reissueForRoleChange(ctx, env.payload.scope, env.payload.role);
  },
});

export const onLocalSettingsDeletionCompletedSubscriber = defineSubscriber({
  name: 'platform.tenants_deletion_completed',
  module: TENANTS_MODULE_ID,
  events: [tenantDeletionCompletedView],
  handler(ctx) {
    const repo = ctx.tx.repo(localSettingsRepo);
    const existing = repo.get(LOCAL_SETTINGS_RECORD_ID);
    if (existing) {
      const rem = repo.remove(existing.id, { expectedRevision: existing.revision });
      if (!rem.ok) return rem;
    }
    return ok(undefined);
  },
});

export const tenantCommands = [
  createTenantCommand,
  configureTenantCommand,
  assignOperatorCommand,
  changeTenantStatusCommand,
  updateLocalSettingsCommand,
] as const;

export const tenantQueries = [
  getTenantQuery,
  listTenantsQuery,
  getLocalSettingsQuery,
] as const;

export const tenantSubscribers = [
  onTenantRoleAssignedSubscriber,
  onTenantRoleRevokedSubscriber,
  onLocalSettingsDeletionCompletedSubscriber,
] as const;

export const tenantDefinitions = [
  ...tenantCommands,
  ...tenantQueries,
  ...tenantSubscribers,
] as const;
