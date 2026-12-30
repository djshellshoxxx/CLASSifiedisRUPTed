// F15.S04.M03 Tenants runtime: TenantPort with 30 s TTL cache, memory role/bootstrap fallback, equivocation check,
// operatorKeys resolver, LocalSettings sanitization, archived-tenant purge, and pure F10 privacy ports.
import {
  actorKey,
  appError,
  AppErrorException,
  bytesToBase64url,
  canonicalJson,
  codePointLength,
  createSystemClock,
  digestBytes,
  err,
  isUuidV7,
  ok,
  type Actor,
  type AppError,
  type Clock,
  type IdGen,
  type MetricsRegistry,
  type Ports,
  type Result,
  type Storage,
  type WriteScope,
} from '@classrup/kernel';
import {
  TENANT_PORTS,
  type RelaySignerPort,
  type RoleBootstrapInput,
  type RoleBootstrapPort,
  type RoleBootstrapResult,
  type TenantDeletionPort,
  type TenantExportLine,
  type TenantExportSectionInfo,
  type TenantExportSectionPort,
  type TenantImportResult,
  type TenantOperatorKeysResolver,
  type TenantPort,
  type TenantRetentionPurgePort,
  type TenantRoleAssignment,
  type TenantRolePort,
  type UnsignedTenantConfig,
} from './ports.ts';
import {
  A11Y_MOTION_VALUES,
  CURRENCY_CODE_RE,
  DEFAULT_LOCAL_LIMITS,
  LOCAL_LIMIT_BOUNDS,
  LOCAL_SETTINGS_FIELD_CLASSIFICATION,
  LOCAL_SETTINGS_RECORD_ID,
  LOCAL_SETTINGS_SCHEMA_ID,
  LOCALE_TAG_RE,
  MONEY_DISPLAY_VALUES,
  TENANT_ARCHIVED_PURGE_MS,
  TENANT_CACHE_TTL_MS,
  TENANT_CONFIG_SIGN_CONTEXT,
  TENANT_CONFIGURE_RATE,
  TENANT_MAX_COUNT,
  TENANTS_MODULE_ID,
  localSettingsRepo,
  tenantConfigRecordId,
  tenantConfigRepo,
  tenantErrors,
  tenantRepo,
  type A11yMotion,
  type KnownRelayConfigEntry,
  type LocalLimits,
  type LocalSettings,
  type MoneyDisplay,
  type TenantConfigRecord,
  type TenantConfigStatement,
  type TenantLimits,
  type TenantRecord,
  type TenantStatus,
} from './schema.ts';

export const DEFAULT_RELAY_ID = 'relay:7k3mqxw2a4b4c5d6e7f2g3h4jk';

/** Computes the content address `sha256-<base64url>` of an unsigned tenant_config payload via @classrup/kernel primitives. */
export async function computeConfigStatementCid(unsigned: UnsignedTenantConfig): Promise<string> {
  const bytes = await digestBytes(canonicalJson(unsigned));
  return `sha256-${bytesToBase64url(bytes)}`;
}

/** Deterministic signer fallback for local tests when no F15.S02.M01 RelaySignerPort is wired. */
export function createDefaultRelaySigner(relayId: string = DEFAULT_RELAY_ID, keySuffix = 'k1'): RelaySignerPort {
  return {
    relayId,
    async signTenantConfig(_payload, cid) {
      const mac = await digestBytes(`${TENANT_CONFIG_SIGN_CONTEXT}:${relayId}:${cid}`);
      return {
        relayId,
        keyId: `${relayId}#${keySuffix}`,
        sig: bytesToBase64url(mac),
      };
    },
  };
}

export interface MemoryTenantRoleStore extends TenantRolePort, RoleBootstrapPort {
  readonly admins: Set<string>;
  readonly breakGlassEvents: { readonly tenantId: string; readonly adminKey: string; readonly reason: string; readonly osUser?: string | undefined }[];
  addAdmin(did: string): void;
  getAssignmentsForTenant(tenantId: string): readonly TenantRoleAssignment[];
}

/**
 * In-memory reference implementation of F16.S01.M01 RoleBootstrapPort + TenantRolePort for standalone
 * composition and tests. Production relays wire F16.S01.M01 directly through TENANT_PORTS.
 */
export function createMemoryTenantRolePort(opts: { readonly clock?: Clock; readonly initialAdmins?: readonly string[] } = {}): MemoryTenantRoleStore {
  const clock = opts.clock ?? createSystemClock();
  const admins = new Set<string>(opts.initialAdmins ?? []);
  const byTenant = new Map<string, TenantRoleAssignment[]>();
  const breakGlassEvents: { readonly tenantId: string; readonly adminKey: string; readonly reason: string; readonly osUser?: string | undefined }[] = [];
  let seq = 0;
  const nextId = (prefix: string): string => `${prefix}-${++seq}`;

  const activeOps = (tenantId: string): TenantRoleAssignment[] => {
    const nowMs = clock.now();
    return (byTenant.get(tenantId) ?? []).filter((a) => a.expiresAt === undefined || Date.parse(a.expiresAt) > nowMs);
  };

  return {
    admins,
    breakGlassEvents,
    addAdmin(did: string) {
      admins.add(did);
    },
    getAssignmentsForTenant(tenantId: string) {
      return [...activeOps(tenantId)];
    },
    bootstrap(input: RoleBootstrapInput): Result<RoleBootstrapResult, AppError> {
      const roleAssignmentIds: string[] = [];
      let breakGlass = false;

      if (input.adminKey !== undefined) {
        if (admins.size > 0 && !admins.has(input.adminKey)) {
          if (input.breakGlassReason === undefined) {
            return err(tenantErrors.make('SECURITY_BOOTSTRAP_REFUSED', { params: { reason: 'admin_already_exists' } }));
          }
          const len = codePointLength(input.breakGlassReason);
          if (len < 20 || len > 500) {
            return err(tenantErrors.make('SECURITY_BOOTSTRAP_REFUSED', { params: { reason: 'break_glass_reason_length' } }));
          }
          breakGlass = true;
          breakGlassEvents.push({
            tenantId: input.tenantId,
            adminKey: input.adminKey,
            reason: input.breakGlassReason,
            ...(input.osUser !== undefined ? { osUser: input.osUser } : {}),
          });
        }
        admins.add(input.adminKey);
        roleAssignmentIds.push(nextId('ra-admin'));
      }

      const existing = activeOps(input.tenantId);
      const nextList = [...existing];
      for (const key of input.operatorKeys) {
        const found = nextList.find((a) => a.subjectKey === key);
        if (found) {
          roleAssignmentIds.push(found.assignmentId);
        } else {
          const assignment: TenantRoleAssignment = {
            assignmentId: nextId('ra-op'),
            subjectKey: key,
            role: 'operator',
            scope: `tenant:${input.tenantId}`,
          };
          nextList.push(assignment);
          roleAssignmentIds.push(assignment.assignmentId);
        }
      }
      byTenant.set(input.tenantId, nextList);
      return ok({ roleAssignmentIds, ...(breakGlass ? { breakGlass } : {}) });
    },
    hasRole(q) {
      if (q.actor.kind === 'anonymous') return false;
      if (q.actor.kind === 'system') return true;
      const actorId = 'id' in q.actor ? q.actor.id : undefined;
      if (q.roles.includes('admin')) {
        if (q.actor.roles.includes('admin')) return true;
        if (actorId !== undefined && admins.has(actorId)) return true;
      }
      if (q.roles.includes('operator') && q.tenantId !== undefined) {
        if (q.actor.roles.includes(`operator:tenant:${q.tenantId}`)) return true;
        if (actorId !== undefined && activeOps(q.tenantId).some((a) => a.subjectKey === actorId)) return true;
      }
      return false;
    },
    listOperatorAssignments(tenantId: string) {
      return [...activeOps(tenantId)];
    },
    assignOperator(input) {
      const list = activeOps(input.tenantId);
      const existing = list.find((a) => a.subjectKey === input.subjectKey);
      const expiresAt = new Date(clock.now() + input.expiresInMs).toISOString();
      if (existing) {
        const updated: TenantRoleAssignment = { ...existing, expiresAt };
        byTenant.set(input.tenantId, list.map((a) => (a.assignmentId === existing.assignmentId ? updated : a)));
        return ok(updated);
      }
      const assignment: TenantRoleAssignment = {
        assignmentId: nextId('ra-op'),
        subjectKey: input.subjectKey,
        role: 'operator',
        scope: `tenant:${input.tenantId}`,
        expiresAt,
      };
      byTenant.set(input.tenantId, [...list, assignment]);
      return ok(assignment);
    },
    revokeAssignment(input) {
      const list = activeOps(input.tenantId);
      const next = list.filter((a) => a.assignmentId !== input.assignmentId);
      if (next.length === list.length) {
        return err(appError('NOT_FOUND'));
      }
      byTenant.set(input.tenantId, next);
      return ok(undefined);
    },
    revokeAllForTenant(tenantId: string) {
      const count = activeOps(tenantId).length;
      byTenant.set(tenantId, []);
      return ok(count);
    },
  };
}

interface CacheEntry {
  readonly tenant: TenantRecord;
  readonly config: TenantConfigStatement | undefined;
  readonly expiresAtMs: number;
}

export interface TenantRuntimeOptions {
  readonly relayId?: string | undefined;
  readonly singleTenant?: boolean | undefined;
  readonly maxTenants?: number | undefined;
  readonly cacheTtlMs?: number | undefined;
  readonly signer?: RelaySignerPort | undefined;
  readonly roleStore?: MemoryTenantRoleStore | undefined;
}

export interface TenantRuntime {
  readonly relayId: string;
  readonly singleTenant: boolean;
  readonly maxTenants: number;
  readonly cacheTtlMs: number;
  readonly defaultSigner: RelaySignerPort;
  readonly defaultRoleStore: MemoryTenantRoleStore;
  getCached(tenantId: string, nowMs: number): CacheEntry | undefined;
  setCached(tenantId: string, tenant: TenantRecord, config: TenantConfigStatement | undefined, nowMs: number): void;
  invalidate(tenantId?: string): void;
  checkConfigureRate(actor: Actor, nowMs: number): { readonly allowed: boolean; readonly retryAfterMs: number };
}

export function createTenantRuntime(opts: TenantRuntimeOptions = {}): TenantRuntime {
  const relayId = opts.relayId ?? DEFAULT_RELAY_ID;
  const singleTenant = opts.singleTenant ?? false;
  const maxTenants = opts.maxTenants ?? (singleTenant ? 1 : TENANT_MAX_COUNT);
  const cacheTtlMs = opts.cacheTtlMs ?? TENANT_CACHE_TTL_MS;
  const defaultSigner = opts.signer ?? createDefaultRelaySigner(relayId);
  const defaultRoleStore = opts.roleStore ?? createMemoryTenantRolePort();

  const cache = new Map<string, CacheEntry>();
  const rateWindows = new Map<string, number[]>();

  return {
    relayId,
    singleTenant,
    maxTenants,
    cacheTtlMs,
    defaultSigner,
    defaultRoleStore,
    getCached(tenantId, nowMs) {
      const hit = cache.get(tenantId);
      if (!hit) return undefined;
      if (nowMs >= hit.expiresAtMs) {
        cache.delete(tenantId);
        return undefined;
      }
      return hit;
    },
    setCached(tenantId, tenant, config, nowMs) {
      cache.set(tenantId, { tenant, config, expiresAtMs: nowMs + cacheTtlMs });
    },
    invalidate(tenantId) {
      if (tenantId === undefined) cache.clear();
      else cache.delete(tenantId);
    },
    checkConfigureRate(actor, nowMs) {
      const key = actorKey(actor);
      const cutoff = nowMs - TENANT_CONFIGURE_RATE.windowMs;
      const stamps = (rateWindows.get(key) ?? []).filter((t) => t > cutoff);
      if (stamps.length >= TENANT_CONFIGURE_RATE.limit) {
        rateWindows.set(key, stamps);
        const oldest = stamps[0] ?? nowMs;
        return { allowed: false, retryAfterMs: Math.max(1, oldest + TENANT_CONFIGURE_RATE.windowMs - nowMs) };
      }
      stamps.push(nowMs);
      rateWindows.set(key, stamps);
      return { allowed: true, retryAfterMs: 0 };
    },
  };
}

const fallbackRuntime = createTenantRuntime();

export function tenantRuntimeFromPorts(ports: Ports): TenantRuntime {
  return (ports[TENANT_PORTS.runtime] as TenantRuntime | undefined) ?? fallbackRuntime;
}

export function tenantMetricsFromPorts(ports: Ports): MetricsRegistry | undefined {
  return ports[TENANT_PORTS.metrics] as MetricsRegistry | undefined;
}

export function tenantSignerFromPorts(ports: Ports, runtime: TenantRuntime): RelaySignerPort {
  return (ports[TENANT_PORTS.signer] as RelaySignerPort | undefined) ?? runtime.defaultSigner;
}

export function tenantRolesFromPorts(ports: Ports, runtime: TenantRuntime): TenantRolePort {
  return (ports[TENANT_PORTS.roles] as TenantRolePort | undefined) ?? runtime.defaultRoleStore;
}

export function tenantBootstrapFromPorts(ports: Ports, runtime: TenantRuntime): RoleBootstrapPort {
  return (ports[TENANT_PORTS.roleBootstrap] as RoleBootstrapPort | undefined) ?? runtime.defaultRoleStore;
}

// ------------------------------------------------------------------ TenantPort

export interface CreateTenantPortOptions {
  readonly storage: Storage;
  /** Storage tenant scope under which relay Tenant records live. */
  readonly scopeTenantId: string;
  readonly clock?: Clock | undefined;
  readonly runtime?: TenantRuntime | undefined;
  readonly metrics?: MetricsRegistry | undefined;
}

/**
 * Creates a TenantPort backed by storage with a 30 s TTL cache (invalidated immediately on tenant mutations).
 * Serves the bus write-gate (PLATFORM_TENANT_SUSPENDED) and named limit enforcers (maxUploadBytes, maxEnvelopeBytes,
 * maxMailboxBytesPerRecipient, maxIndexedListingsPerPublisher, maxCycleLength, allowedCurrencies, discovery settings).
 */
export function createTenantPort(opts: CreateTenantPortOptions): TenantPort {
  const clock = opts.clock ?? createSystemClock();
  const runtime = opts.runtime ?? createTenantRuntime();
  const refusedCounter = opts.metrics?.counter({
    name: 'classrup_platform_tenant_writes_refused_total',
    help: 'Writes refused by TenantPort because the tenant is suspended or archived.',
    labels: ['code'],
  });

  async function load(tenantId: string): Promise<{ readonly tenant: TenantRecord; readonly config: TenantConfigStatement | undefined } | undefined> {
    const nowMs = clock.now();
    const cached = runtime.getCached(tenantId, nowMs);
    if (cached) return { tenant: cached.tenant, config: cached.config };

    const row = await opts.storage.read((tx) => {
      const direct = tx.records.get<TenantRecord>(opts.scopeTenantId, tenantRepo.type, tenantId)
        ?? tx.records.get<TenantRecord>(tenantId, tenantRepo.type, tenantId);
      if (!direct) return undefined;
      const cfgScope = tx.records.get<TenantRecord>(opts.scopeTenantId, tenantRepo.type, tenantId) ? opts.scopeTenantId : tenantId;
      const cfg = tx.records.get<TenantConfigRecord>(cfgScope, tenantConfigRepo.type, tenantConfigRecordId(tenantId, direct.data.revision));
      return { tenant: direct.data, config: cfg?.data.statement };
    });
    if (!row) return undefined;
    runtime.setCached(tenantId, row.tenant, row.config, nowMs);
    return row;
  }

  return {
    async exists(tenantId) {
      return (await load(tenantId)) !== undefined;
    },
    async status(tenantId): Promise<TenantStatus | undefined> {
      return (await load(tenantId))?.tenant.status;
    },
    async assertWriteAllowed(tenantId): Promise<Result<void, AppError>> {
      const loaded = await load(tenantId);
      if (!loaded) return err(appError('NOT_FOUND'));
      if (loaded.tenant.status !== 'active') {
        refusedCounter?.inc({ code: 'PLATFORM_TENANT_SUSPENDED' });
        return err(tenantErrors.make('PLATFORM_TENANT_SUSPENDED', {
          params: {
            tenantId,
            status: loaded.tenant.status,
            ...(loaded.tenant.suspendedReason ? { reason: loaded.tenant.suspendedReason } : {}),
          },
        }));
      }
      return ok(undefined);
    },
    async limits(tenantId): Promise<Result<TenantLimits, AppError>> {
      const loaded = await load(tenantId);
      if (!loaded) return err(appError('NOT_FOUND'));
      return ok({ ...loaded.tenant.limits });
    },
    async allowedCurrencies(tenantId): Promise<Result<readonly string[], AppError>> {
      const loaded = await load(tenantId);
      if (!loaded) return err(appError('NOT_FOUND'));
      return ok([...loaded.tenant.allowedCurrencies]);
    },
    async maxCycleLength(tenantId): Promise<Result<number, AppError>> {
      const loaded = await load(tenantId);
      if (!loaded) return err(appError('NOT_FOUND'));
      return ok(loaded.tenant.limits.maxCycleLength);
    },
    async getConfig(tenantId): Promise<Result<TenantConfigStatement, AppError>> {
      const loaded = await load(tenantId);
      if (!loaded || !loaded.config) return err(appError('NOT_FOUND'));
      return ok(loaded.config);
    },
    invalidate(tenantId) {
      runtime.invalidate(tenantId);
    },
  };
}

// ------------------------------------------------------------------ Equivocation & Vault OperatorKeys Resolver

export interface ConfigEquivocationCheck {
  readonly equivocation: boolean;
  readonly existingCid?: string | undefined;
  readonly incomingCid?: string | undefined;
  readonly revision?: number | undefined;
}

/** Detects two different signed statements claiming the same (tenantId, revision) (T21 / T06). */
export function detectConfigEquivocation(
  existing: Pick<KnownRelayConfigEntry, 'tenantId' | 'revision' | 'cid'> | undefined,
  incoming: Pick<TenantConfigStatement, 'tenantId' | 'revision' | 'cid'>,
): ConfigEquivocationCheck {
  if (!existing) return { equivocation: false };
  if (existing.tenantId === incoming.tenantId && existing.revision === incoming.revision && existing.cid !== incoming.cid) {
    return { equivocation: true, existingCid: existing.cid, incomingCid: incoming.cid, revision: incoming.revision };
  }
  return { equivocation: false };
}

/** Lists top-level configuration fields that changed between two verified tenant_config statements. */
export function diffTenantConfigs(previous: TenantConfigStatement, next: TenantConfigStatement): string[] {
  const fields: (keyof TenantConfigStatement)[] = [
    'displayName', 'status', 'suspendedReason', 'allowedCurrencies', 'jurisdictionProfile',
    'defaultLocale', 'limits', 'promotion', 'operatorKeys',
  ];
  const changed: string[] = [];
  for (const field of fields) {
    if (canonicalJson(previous[field]) !== canonicalJson(next[field])) {
      changed.push(field);
    }
  }
  return changed;
}

export interface RecordKnownRelayConfigResult {
  readonly equivocation: boolean;
  readonly changedFields: readonly string[];
  readonly previous?: KnownRelayConfigEntry | undefined;
}

/**
 * Records a verified relay tenant_config statement into the vault's LocalSettings.knownRelayConfigs.
 * On equivocation (same tenantId & revision with different cid), refuses to overwrite and returns proof.
 */
export function recordKnownRelayConfig(
  tx: WriteScope,
  clock: Clock,
  ids: IdGen,
  vaultId: string,
  relayId: string,
  statement: TenantConfigStatement,
): Result<RecordKnownRelayConfigResult, AppError> {
  const repo = tx.repo(localSettingsRepo);
  const existingRow = repo.get(LOCAL_SETTINGS_RECORD_ID);
  const currentKnown = existingRow?.data.knownRelayConfigs ?? {};
  const previous = currentKnown[relayId];

  const eq = detectConfigEquivocation(previous, statement);
  if (eq.equivocation) {
    return ok({ equivocation: true, changedFields: [], previous });
  }

  const changedFields = previous ? diffTenantConfigs(previous.statement, statement) : [];
  if (previous && previous.revision > statement.revision) {
    return ok({ equivocation: false, changedFields: [], previous });
  }

  const nextKnown: Record<string, KnownRelayConfigEntry> = {
    ...currentKnown,
    [relayId]: {
      tenantId: statement.tenantId,
      revision: statement.revision,
      cid: statement.cid,
      statement,
    },
  };

  const nowIso = clock.iso();
  const nextData: LocalSettings = existingRow
    ? {
        ...existingRow.data,
        knownRelayConfigs: nextKnown,
        revision: existingRow.revision + 1,
        updatedAt: nowIso,
      }
    : {
        id: ids.next(),
        vaultId,
        defaultLocale: 'en',
        preferredCurrencies: [],
        localLimits: { ...DEFAULT_LOCAL_LIMITS },
        a11yMotion: 'system',
        moneyDisplay: 'symbol',
        knownRelayConfigs: nextKnown,
        revision: 1,
        updatedAt: nowIso,
      };

  const saved = repo.put(LOCAL_SETTINGS_RECORD_ID, nextData, { expectedRevision: existingRow?.revision ?? 0 });
  if (!saved.ok) return saved;
  return ok({ equivocation: false, changedFields, ...(previous ? { previous } : {}) });
}

/**
 * Vault operatorKeys resolver for inverted registration with F11.S01.M01 (T32):
 * returns operatorKeys from the latest verified tenant_config in LocalSettings.knownRelayConfigs,
 * or undefined when the vault holds no verified statement for that relay.
 */
export function createOperatorKeysResolver(opts: { readonly storage: Storage; readonly vaultId: string }): TenantOperatorKeysResolver {
  return {
    async operatorKeys(relayId: string): Promise<readonly string[] | undefined> {
      const settings = await opts.storage.read((tx) => tx.records.get<LocalSettings>(opts.vaultId, localSettingsRepo.type, LOCAL_SETTINGS_RECORD_ID));
      const entry = settings?.data.knownRelayConfigs?.[relayId];
      return entry ? [...entry.statement.operatorKeys] : undefined;
    },
  };
}

// ------------------------------------------------------------------ Archived Tenant Purge & LocalSettings Privacy (N6)

/** Purges archived tenants (and their config statements) whose archivedAt is >= 90 days before nowMs (T09). */
export function purgeArchivedTenants(tx: WriteScope, nowMs: number): Result<{ readonly purgedTenants: number; readonly purgedStatements: number }, AppError> {
  const cutoffMs = nowMs - TENANT_ARCHIVED_PURGE_MS;
  const tRepo = tx.repo(tenantRepo);
  const cRepo = tx.repo(tenantConfigRepo);
  const page = tRepo.query({ where: { status: 'archived' }, limit: TENANT_MAX_COUNT });
  if (!page.ok) return page;

  let purgedTenants = 0;
  let purgedStatements = 0;
  for (const rec of page.value.items) {
    const archivedAtMs = rec.data.archivedAt ? Date.parse(rec.data.archivedAt) : Date.parse(rec.data.updatedAt);
    if (archivedAtMs > cutoffMs) continue;

    let cursor: string | undefined;
    for (;;) {
      const cfgs = cRepo.query({ where: { tenantId: rec.id }, limit: 200, ...(cursor ? { cursor } : {}) });
      if (!cfgs.ok) return cfgs;
      for (const cfg of cfgs.value.items) {
        const remCfg = cRepo.remove(cfg.id, { expectedRevision: cfg.revision });
        if (!remCfg.ok) return remCfg;
        purgedStatements += 1;
      }
      if (!cfgs.value.nextCursor) break;
      cursor = cfgs.value.nextCursor;
    }

    const rem = tRepo.remove(rec.id, { expectedRevision: rec.revision });
    if (!rem.ok) return rem;
    purgedTenants += 1;
  }

  return ok({ purgedTenants, purgedStatements });
}

function clampInt(value: unknown, min: number, max: number, fallback: number): { readonly value: number; readonly clamped: boolean } {
  if (typeof value !== 'number' || !Number.isInteger(value)) return { value: fallback, clamped: true };
  if (value < min) return { value: min, clamped: true };
  if (value > max) return { value: max, clamped: true };
  return { value, clamped: false };
}

/**
 * Sanitizes an imported LocalSettings record per F15.S04.M03 (T17, T29):
 * keeps the target vault's own vaultId, clamps localLimits to platform bounds,
 * and replaces invalid a11yMotion/moneyDisplay values with defaults (system / symbol).
 */
export function sanitizeLocalSettingsImport(
  raw: unknown,
  targetVaultId: string,
  nowIso: string,
  recordId: string,
  revision: number,
): Result<{ readonly settings: LocalSettings; readonly sanitizedFields: readonly string[] }, AppError> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: '', code: 'INVALID_RECORD' }] }));
  }
  const obj = raw as Record<string, unknown>;
  const sanitizedFields: string[] = [];

  let defaultLocale = 'en';
  if (typeof obj['defaultLocale'] === 'string' && LOCALE_TAG_RE.test(obj['defaultLocale'])) {
    defaultLocale = obj['defaultLocale'];
  } else if (obj['defaultLocale'] !== undefined) {
    sanitizedFields.push('defaultLocale');
  }

  const preferredCurrencies: string[] = [];
  if (Array.isArray(obj['preferredCurrencies'])) {
    const seen = new Set<string>();
    for (const item of obj['preferredCurrencies']) {
      if (typeof item === 'string' && CURRENCY_CODE_RE.test(item) && !seen.has(item) && preferredCurrencies.length < 20) {
        seen.add(item);
        preferredCurrencies.push(item);
      } else {
        if (!sanitizedFields.includes('preferredCurrencies')) sanitizedFields.push('preferredCurrencies');
      }
    }
  }

  const rawLimits = typeof obj['localLimits'] === 'object' && obj['localLimits'] !== null ? (obj['localLimits'] as Record<string, unknown>) : {};
  const att = clampInt(
    rawLimits['maxLocalAttachmentBytes'],
    LOCAL_LIMIT_BOUNDS.maxLocalAttachmentBytes.min,
    LOCAL_LIMIT_BOUNDS.maxLocalAttachmentBytes.max,
    DEFAULT_LOCAL_LIMITS.maxLocalAttachmentBytes,
  );
  if (rawLimits['maxLocalAttachmentBytes'] !== undefined && att.clamped) sanitizedFields.push('localLimits.maxLocalAttachmentBytes');

  const outboxMax = clampInt(
    rawLimits['maxOutboxEntries'],
    LOCAL_LIMIT_BOUNDS.maxOutboxEntries.min,
    LOCAL_LIMIT_BOUNDS.maxOutboxEntries.max,
    DEFAULT_LOCAL_LIMITS.maxOutboxEntries,
  );
  if (rawLimits['maxOutboxEntries'] !== undefined && outboxMax.clamped) sanitizedFields.push('localLimits.maxOutboxEntries');

  const localLimits: LocalLimits = {
    maxLocalAttachmentBytes: att.value,
    maxOutboxEntries: outboxMax.value,
  };

  let a11yMotion: A11yMotion = 'system';
  if (typeof obj['a11yMotion'] === 'string' && (A11Y_MOTION_VALUES as readonly string[]).includes(obj['a11yMotion'])) {
    a11yMotion = obj['a11yMotion'] as A11yMotion;
  } else if (obj['a11yMotion'] !== undefined) {
    sanitizedFields.push('a11yMotion');
  }

  let moneyDisplay: MoneyDisplay = 'symbol';
  if (typeof obj['moneyDisplay'] === 'string' && (MONEY_DISPLAY_VALUES as readonly string[]).includes(obj['moneyDisplay'])) {
    moneyDisplay = obj['moneyDisplay'] as MoneyDisplay;
  } else if (obj['moneyDisplay'] !== undefined) {
    sanitizedFields.push('moneyDisplay');
  }

  const settings: LocalSettings = {
    id: recordId,
    vaultId: targetVaultId,
    defaultLocale,
    preferredCurrencies,
    localLimits,
    a11yMotion,
    moneyDisplay,
    revision,
    updatedAt: nowIso,
  };
  return ok({ settings, sanitizedFields });
}

export function createLocalSettingsExportSectionPort(opts: {
  readonly storage: Storage;
  readonly clock?: Clock | undefined;
  readonly ids?: IdGen | undefined;
}): TenantExportSectionPort {
  const clock = opts.clock ?? createSystemClock();

  return {
    section(): TenantExportSectionInfo {
      return {
        name: 'platform.local_settings',
        moduleId: TENANTS_MODULE_ID,
        schemas: [LOCAL_SETTINGS_SCHEMA_ID],
        media: false,
        classifications: { [LOCAL_SETTINGS_SCHEMA_ID]: LOCAL_SETTINGS_FIELD_CLASSIFICATION },
      };
    },
    async count(snapshot): Promise<number> {
      const row = await opts.storage.read((tx) => tx.records.get<LocalSettings>(snapshot.tenantId, localSettingsRepo.type, LOCAL_SETTINGS_RECORD_ID));
      return row ? 1 : 0;
    },
    async *lines(snapshot): AsyncIterable<TenantExportLine> {
      const row = await opts.storage.read((tx) => tx.records.get<LocalSettings>(snapshot.tenantId, localSettingsRepo.type, LOCAL_SETTINGS_RECORD_ID));
      if (row) {
        yield { schema: LOCAL_SETTINGS_SCHEMA_ID, record: { ...row.data, revision: row.revision } };
      }
    },
    async importLines(lines, ctx): Promise<TenantImportResult> {
      let imported = 0;
      let skippedIdentical = 0;
      const sanitizedFields: string[] = [];
      const skippedInvalid: { readonly reason: string }[] = [];

      for await (const line of lines) {
        if (line.schema !== LOCAL_SETTINGS_SCHEMA_ID) continue;
        const existing = await opts.storage.read((tx) => tx.records.get<LocalSettings>(ctx.tenantId, localSettingsRepo.type, LOCAL_SETTINGS_RECORD_ID));
        const targetVaultId = existing?.data.vaultId ?? (isUuidV7(ctx.tenantId) ? ctx.tenantId : (opts.ids?.next() ?? ctx.tenantId));
        const recordId = existing?.data.id ?? (opts.ids?.next() ?? targetVaultId);
        const nextRevision = (existing?.revision ?? 0) + 1;
        const sanitized = sanitizeLocalSettingsImport(line.record, targetVaultId, clock.iso(), recordId, nextRevision);
        if (!sanitized.ok) {
          skippedInvalid.push({ reason: sanitized.error.code });
          continue;
        }
        sanitizedFields.push(...sanitized.value.sanitizedFields);

        const next = sanitized.value.settings;
        if (
          existing
          && existing.data.defaultLocale === next.defaultLocale
          && canonicalJson(existing.data.preferredCurrencies) === canonicalJson(next.preferredCurrencies)
          && canonicalJson(existing.data.localLimits) === canonicalJson(next.localLimits)
          && (existing.data.a11yMotion ?? 'system') === (next.a11yMotion ?? 'system')
          && (existing.data.moneyDisplay ?? 'symbol') === (next.moneyDisplay ?? 'symbol')
        ) {
          skippedIdentical += 1;
          continue;
        }

        if (!ctx.dryRun) {
          const putRes = await opts.storage.transaction((tx) =>
            tx.records.put({
              tenant: ctx.tenantId,
              type: localSettingsRepo.type,
              id: LOCAL_SETTINGS_RECORD_ID,
              data: {
                ...next,
                ...(existing?.data.knownRelayConfigs ? { knownRelayConfigs: existing.data.knownRelayConfigs } : {}),
              },
              idx: [targetVaultId, null, null, null],
              expectedRevision: existing?.revision ?? 0,
              now: clock.now(),
            }),
          );
          if (!putRes.ok) throw new AppErrorException(putRes.error);
        }
        imported += 1;
      }

      return { imported, skippedIdentical, sanitizedFields, skippedInvalid };
    },
  };
}

export function createLocalSettingsDeletionPort(opts: { readonly storage: Storage }): TenantDeletionPort {
  return {
    plan() {
      return {
        moduleId: TENANTS_MODULE_ID,
        willDelete: ['platform.local_settings'],
        willPseudonymize: [],
        blockers: [],
        steps: ['purge'],
      };
    },
    async execute(ctx): Promise<{ readonly done: boolean; readonly counts: Readonly<Record<string, number>> }> {
      if (ctx.step !== 'purge') return { done: true, counts: {} };
      const res = await opts.storage.transaction((tx) => {
        const existing = tx.records.get<LocalSettings>(ctx.tenantId, localSettingsRepo.type, LOCAL_SETTINGS_RECORD_ID);
        if (!existing) return ok(0);
        const rem = tx.records.remove(ctx.tenantId, localSettingsRepo.type, LOCAL_SETTINGS_RECORD_ID, existing.revision);
        return rem.ok ? ok(1) : rem;
      });
      if (!res.ok) throw new AppErrorException(res.error);
      return { done: true, counts: { deleted: res.value } };
    },
    pseudonymize() {
      return { count: 0 };
    },
  };
}

export function createLocalSettingsRetentionPurgePort(opts: { readonly storage?: Storage; readonly scopeTenantId?: string } = {}): TenantRetentionPurgePort {
  return {
    kinds() {
      return [
        { kind: 'platform.local_settings', class: 'RET-STANDARD', anchorField: 'deletedAt' },
        { kind: 'platform.tenant', class: 'RET-STANDARD', anchorField: 'archivedAt' },
      ];
    },
    async purge(q) {
      if (q.kind !== 'platform.local_settings' && q.kind !== 'platform.tenant') {
        throw new AppErrorException(appError('VALIDATION_FAILED', { fields: [{ path: 'kind', code: 'UNKNOWN_KIND' }] }));
      }
      if (q.kind === 'platform.local_settings' || !opts.storage || !opts.scopeTenantId) {
        return { purged: 0, rolledUp: 0, skippedHeld: 0 };
      }
      const cutoff = Date.parse(q.olderThan);
      if (Number.isNaN(cutoff)) {
        throw new AppErrorException(appError('VALIDATION_FAILED', { fields: [{ path: 'olderThan', code: 'INVALID_TIMESTAMP' }] }));
      }
      const scopeTenantId = opts.scopeTenantId;
      const res = await opts.storage.transaction((tx) => {
        const archived = tx.records.query<TenantRecord>({
          tenant: scopeTenantId,
          type: tenantRepo.type,
          filters: [{ slot: tenantRepo.slots.status, op: 'eq', value: 'archived' }],
          orderSlot: 0,
          dir: 'asc',
          limit: q.limit ?? TENANT_MAX_COUNT,
        });
        let purged = 0;
        for (const rec of archived) {
          const at = Date.parse(rec.data.archivedAt ?? rec.data.updatedAt);
          if (at > cutoff) continue;
          const cfgs = tx.records.query<TenantConfigRecord>({
            tenant: scopeTenantId,
            type: tenantConfigRepo.type,
            filters: [{ slot: tenantConfigRepo.slots.tenantId, op: 'eq', value: rec.id }],
            orderSlot: 0,
            dir: 'asc',
            limit: 500,
          });
          for (const cfg of cfgs) {
            const remCfg = tx.records.remove(scopeTenantId, tenantConfigRepo.type, cfg.id, cfg.revision);
            if (!remCfg.ok) return remCfg;
          }
          const rem = tx.records.remove(scopeTenantId, tenantRepo.type, rec.id, rec.revision);
          if (!rem.ok) return rem;
          purged += 1;
        }
        return ok(purged);
      });
      if (!res.ok) throw new AppErrorException(res.error);
      return { purged: res.value, rolledUp: 0, skippedHeld: 0 };
    },
    purgeSubject() {
      return { purged: 0, sealed: 0 };
    },
  };
}
