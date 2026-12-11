// F15.S04.M02 in-process runtime: 30s TTL evaluation cache, last-committed fail-closed fallback,
// 5s unreadable-store retry cooldown, 30/min per-actor rate limiter, FlagPort adapter, and observability.
import {
  actorKey,
  appError,
  AppErrorException,
  type Actor,
  type Clock,
  type FlagPort,
  type FlagQuery,
  type Logger,
  type MetricsRegistry,
  type Ports,
  type ReadScope,
  type Storage,
} from '@classrup/kernel';
import { FEATURE_PORTS, registry as compiledRegistry, type Registry } from '../feature/index.ts';
import {
  computeEffectiveGates,
  computeEffectiveSnapshot,
  computeFeatureGates,
  evaluateFromGates,
  indexFlagRegistry,
  isCoreKey,
  type Gate,
  type StoredFlagRule,
} from './rules.ts';
import { FLAG_PORTS } from './ports.ts';
import {
  FLAG_CACHE_TTL_MS,
  FLAG_CHANGE_RATE,
  FLAG_FAIL_RETRY_MS,
  FLAGS_MODULE_ID,
  flagMirrorRecordId,
  flagMirrorRepo,
  flagMirrorSchema,
  flagSettingCompatibleSchema,
  flagSettingRepo,
  type BetaRole,
  type EffectiveValue,
  type EvalSource,
  type FlagMirror,
  type FlagScope,
  type FlagValue,
} from './schema.ts';

interface CacheEntry {
  readonly settings: ReadonlyMap<string, StoredFlagRule>;
  readonly source: EvalSource;
  readonly cachedAt: number;
  readonly expiresAt: number;
  readonly gates?: ReadonlyMap<string, Gate>;
  readonly featureGates?: ReadonlyMap<string, Gate>;
}

export interface VaultFlagCounters {
  readonly evaluations: number;
  readonly cacheHits: number;
  readonly cacheMisses: number;
  readonly changes: Readonly<Record<string, number>>;
  readonly evalSources: Readonly<Record<EvalSource, number>>;
}

export interface FlagRuntime {
  getCache(scope: FlagScope, tenantId: string, now: number): CacheEntry | undefined;
  setCache(scope: FlagScope, tenantId: string, entry: CacheEntry): void;
  invalidate(scope: FlagScope, tenantId: string): void;
  invalidateTenant(tenantId: string): void;
  getLastCommitted(scope: FlagScope, tenantId: string): ReadonlyMap<string, StoredFlagRule> | undefined;
  setLastCommitted(scope: FlagScope, tenantId: string, settings: ReadonlyMap<string, StoredFlagRule>): void;
  clearLastCommitted(scope: FlagScope, tenantId: string): void;
  checkRateLimit(actor: Actor, now: number): { readonly allowed: true } | { readonly allowed: false; readonly retryAfterMs: number };
  recordVaultChange(outcome: string): void;
  recordVaultEval(source: EvalSource, hit: boolean): void;
  vaultCounters(): VaultFlagCounters;
}

export function createFlagRuntime(): FlagRuntime {
  const cache = new Map<string, CacheEntry>();
  const lastCommitted = new Map<string, ReadonlyMap<string, StoredFlagRule>>();
  const rateWindows = new Map<string, { start: number; count: number }>();

  let evaluations = 0;
  let cacheHits = 0;
  let cacheMisses = 0;
  const changes: Record<string, number> = {};
  const evalSources: Record<EvalSource, number> = { committed: 0, last_committed: 0, fail_closed: 0 };

  const keyOf = (scope: FlagScope, tenantId: string): string => `${scope}\u0001${tenantId}`;

  return {
    getCache(scope, tenantId, now) {
      const entry = cache.get(keyOf(scope, tenantId));
      if (!entry) return undefined;
      if (now >= entry.expiresAt) {
        cache.delete(keyOf(scope, tenantId));
        return undefined;
      }
      return entry;
    },
    setCache(scope, tenantId, entry) {
      cache.set(keyOf(scope, tenantId), entry);
    },
    invalidate(scope, tenantId) {
      cache.delete(keyOf(scope, tenantId));
    },
    invalidateTenant(tenantId) {
      cache.delete(keyOf('vault', tenantId));
      cache.delete(keyOf('relay', tenantId));
    },
    getLastCommitted(scope, tenantId) {
      return lastCommitted.get(keyOf(scope, tenantId));
    },
    setLastCommitted(scope, tenantId, settings) {
      lastCommitted.set(keyOf(scope, tenantId), new Map(settings));
    },
    clearLastCommitted(scope, tenantId) {
      lastCommitted.delete(keyOf(scope, tenantId));
    },
    checkRateLimit(actor, now) {
      const k = actorKey(actor);
      if (rateWindows.size >= 10_000) {
        for (const [rk, w] of rateWindows) if (now - w.start >= FLAG_CHANGE_RATE.windowMs) rateWindows.delete(rk);
      }
      const w = rateWindows.get(k);
      if (!w || now - w.start >= FLAG_CHANGE_RATE.windowMs) {
        rateWindows.set(k, { start: now, count: 1 });
        return { allowed: true };
      }
      if (w.count < FLAG_CHANGE_RATE.limit) {
        w.count += 1;
        return { allowed: true };
      }
      return { allowed: false, retryAfterMs: Math.max(1, w.start + FLAG_CHANGE_RATE.windowMs - now) };
    },
    recordVaultChange(outcome) {
      changes[outcome] = (changes[outcome] ?? 0) + 1;
    },
    recordVaultEval(source, hit) {
      evaluations += 1;
      if (hit) cacheHits += 1;
      else cacheMisses += 1;
      evalSources[source] += 1;
    },
    vaultCounters: () => ({
      evaluations,
      cacheHits,
      cacheMisses,
      changes: { ...changes },
      evalSources: { ...evalSources },
    }),
  };
}

const portRuntimes = new WeakMap<Ports, FlagRuntime>();

export function runtimeFromPorts(ports: Ports): FlagRuntime {
  const injected = ports[FLAG_PORTS.runtime] as FlagRuntime | undefined;
  if (injected) return injected;
  let rt = portRuntimes.get(ports);
  if (!rt) {
    rt = createFlagRuntime();
    portRuntimes.set(ports, rt);
  }
  return rt;
}

export function registryFromPorts(ports: Ports): Registry {
  const injected = (ports[FLAG_PORTS.registry] ?? ports[FEATURE_PORTS.registry]) as Registry | undefined;
  return injected ?? compiledRegistry;
}

export function showBetaFromPorts(ports: Ports): boolean | undefined {
  const fn = ports[FLAG_PORTS.showBetaFeatures] as (() => boolean) | undefined;
  if (typeof fn !== 'function') return undefined;
  try {
    return fn() === true;
  } catch {
    return undefined;
  }
}

export function metricsFromPorts(ports: Ports): MetricsRegistry | undefined {
  return ports[FLAG_PORTS.metrics] as MetricsRegistry | undefined;
}

export function recordRelayChangeMetric(metrics: MetricsRegistry | undefined, outcome: 'ok' | 'dependency' | 'locked' | 'conflict' | 'forbidden'): void {
  if (!metrics) return;
  try {
    const c = metrics.counter({
      name: 'classrup_platform_flag_changes_total',
      help: 'Relay flag changes by outcome.',
      labels: ['outcome'],
    });
    c.inc({ outcome });
  } catch {
    // Best-effort diagnostics must never affect command results.
  }
}

function recordRelayEvalMetrics(
  metrics: MetricsRegistry | undefined,
  hit: boolean,
  source: EvalSource,
  durationMs: number,
): void {
  if (!metrics) return;
  try {
    metrics
      .counter({
        name: 'classrup_platform_flag_cache_total',
        help: 'Flag evaluation cache lookups by outcome.',
        labels: ['outcome'],
      })
      .inc({ outcome: hit ? 'hit' : 'miss' });
    metrics
      .counter({
        name: 'classrup_platform_flag_eval_source_total',
        help: 'Flag evaluations by source.',
        labels: ['outcome'],
      })
      .inc({ outcome: source });
    metrics
      .histogram({
        name: 'classrup_platform_flag_eval_duration_ms',
        help: 'Flag evaluation duration in milliseconds.',
      })
      .observe({}, durationMs);
  } catch {
    // Best-effort diagnostics must never affect evaluation results.
  }
}

/** Reads stored settings for `scope` from a ReadScope, tolerating additive optional fields (T18). */
export function loadScopeSettings(read: ReadScope, scope: FlagScope): Map<string, StoredFlagRule> {
  const repo = read.repo(flagSettingRepo);
  const map = new Map<string, StoredFlagRule>();
  let cursor: string | undefined;
  for (;;) {
    const page = repo.query({ where: { scope }, limit: 200, ...(cursor ? { cursor } : {}) });
    if (!page.ok) throw new Error(`flag settings query failed: ${page.error.code}`);
    for (const row of page.value.items) {
      const compat = flagSettingCompatibleSchema.safeParse(row.data);
      if (!compat.success) continue;
      const d = compat.data;
      if (d.value !== 'off' && d.value !== 'on' && d.value !== 'beta') continue;
      const betaRoles = d.betaRoles?.filter((r): r is BetaRole =>
        r === 'member' || r === 'moderator' || r === 'operator' || r === 'relay_operator' || r === 'admin',
      );
      map.set(d.key, {
        key: d.key,
        value: d.value as FlagValue,
        ...(betaRoles && betaRoles.length > 0 ? { betaRoles } : {}),
        revision: row.revision,
        ...(d.reason !== undefined ? { reason: d.reason } : {}),
        changedBy: d.changedBy,
        updatedAt: d.updatedAt,
      });
    }
    if (!page.value.nextCursor) break;
    cursor = page.value.nextCursor;
  }
  return map;
}

export function reconstructSettingsFromMirror(mirror: unknown, registry: Registry): Map<string, StoredFlagRule> | undefined {
  const parsed = flagMirrorSchema.safeParse(mirror);
  if (!parsed.success) return undefined;
  const m = parsed.data;
  const map = new Map<string, StoredFlagRule>();
  if (m.rules) {
    for (const [key, rule] of Object.entries(m.rules)) {
      map.set(key, {
        key,
        value: rule.value,
        ...(rule.betaRoles ? { betaRoles: rule.betaRoles } : {}),
        revision: m.revision,
      });
    }
    return map;
  }
  const idx = indexFlagRegistry(registry);
  for (const [key, eff] of Object.entries(m.effective)) {
    const mod = idx.modules.get(key);
    if (mod && mod.defaultState !== eff) {
      map.set(key, { key, value: eff, revision: m.revision });
    }
  }
  return map;
}

export function buildMirrorData(
  scope: FlagScope,
  tenantId: string,
  revision: number,
  registry: Registry,
  settings: ReadonlyMap<string, StoredFlagRule>,
): FlagMirror {
  const effective = computeEffectiveSnapshot(registry, settings);
  const rules: Record<string, { value: FlagValue; betaRoles?: BetaRole[] }> = {};
  for (const [key, r] of settings) {
    rules[key] = {
      value: r.value,
      ...(r.betaRoles ? { betaRoles: [...r.betaRoles] } : {}),
    };
  }
  return { scope, tenantId, revision, effective, rules };
}

export interface EvaluateFlagsOptions {
  readonly scope: FlagScope;
  readonly tenantId: string;
  readonly roles: readonly string[];
  readonly keys?: readonly string[] | undefined;
  readonly registry: Registry;
  readonly runtime: FlagRuntime;
  readonly clock: Clock;
  readonly logger?: Logger | undefined;
  readonly metrics?: MetricsRegistry | undefined;
  readonly showBeta?: boolean | undefined;
  readonly readSettings: () => Map<string, StoredFlagRule>;
  readonly readMirror: () => FlagMirror | undefined;
}

function finalizeEvaluation(opts: {
  readonly scope: FlagScope;
  readonly roles: readonly string[];
  readonly keys?: readonly string[] | undefined;
  readonly registry: Registry;
  readonly runtime: FlagRuntime;
  readonly logger?: Logger | undefined;
  readonly metrics?: MetricsRegistry | undefined;
  readonly showBeta?: boolean | undefined;
  readonly source: EvalSource;
  readonly expiresAt: number;
  readonly gates: ReadonlyMap<string, Gate>;
  readonly featureGates: ReadonlyMap<string, Gate>;
  readonly hit: boolean;
  readonly started: number;
}): {
  readonly values: Record<string, EffectiveValue>;
  readonly cachedUntil: string;
  readonly registryHash: string;
  readonly source: EvalSource;
  readonly hit: boolean;
} {
  const evalResult = evaluateFromGates(opts.registry, opts.gates, opts.featureGates, {
    scope: opts.scope,
    source: opts.source,
    roles: opts.roles,
    keys: opts.keys,
    showBeta: opts.showBeta,
  });

  if (evalResult.unknownKeys.length > 0) {
    opts.logger?.warn('flag.unknown_key', {
      module: FLAGS_MODULE_ID,
      scope: opts.scope,
      keys: evalResult.unknownKeys,
    });
  }

  const durationMs = Math.round((globalThis.performance.now() - opts.started) * 1000) / 1000;
  if (opts.scope === 'vault') {
    opts.runtime.recordVaultEval(opts.source, opts.hit);
  } else {
    recordRelayEvalMetrics(opts.metrics, opts.hit, opts.source, durationMs);
  }

  return {
    values: evalResult.values,
    cachedUntil: new Date(opts.expiresAt).toISOString(),
    registryHash: opts.registry.hash,
    source: opts.source,
    hit: opts.hit,
  };
}

export function evaluateWithRuntime(opts: EvaluateFlagsOptions): {
  readonly values: Record<string, EffectiveValue>;
  readonly cachedUntil: string;
  readonly registryHash: string;
  readonly source: EvalSource;
  readonly hit: boolean;
} {
  const started = globalThis.performance.now();
  const now = opts.clock.now();
  const cached = opts.runtime.getCache(opts.scope, opts.tenantId, now);

  if (cached) {
    const gates = cached.gates ?? (cached.source === 'fail_closed' ? new Map() : computeEffectiveGates(opts.registry, cached.settings));
    const featureGates = cached.featureGates ?? (cached.source === 'fail_closed' ? new Map() : computeFeatureGates(opts.registry, cached.settings));
    return finalizeEvaluation({
      scope: opts.scope,
      roles: opts.roles,
      keys: opts.keys,
      registry: opts.registry,
      runtime: opts.runtime,
      logger: opts.logger,
      metrics: opts.metrics,
      showBeta: opts.showBeta,
      source: cached.source,
      expiresAt: cached.expiresAt,
      gates,
      featureGates,
      hit: true,
      started,
    });
  }

  let settings: ReadonlyMap<string, StoredFlagRule>;
  let source: EvalSource;
  let expiresAt: number;
  let gates: ReadonlyMap<string, Gate>;
  let featureGates: ReadonlyMap<string, Gate>;

  try {
    const loaded = opts.readSettings();
    settings = loaded;
    source = 'committed';
    expiresAt = now + FLAG_CACHE_TTL_MS;
    gates = computeEffectiveGates(opts.registry, settings);
    featureGates = computeFeatureGates(opts.registry, settings);
    opts.runtime.setLastCommitted(opts.scope, opts.tenantId, loaded);
    opts.runtime.setCache(opts.scope, opts.tenantId, { settings, source, cachedAt: now, expiresAt, gates, featureGates });
  } catch {
    const inMemory = opts.runtime.getLastCommitted(opts.scope, opts.tenantId);
    if (inMemory) {
      settings = inMemory;
      source = 'last_committed';
    } else {
      let mirror: unknown;
      try {
        mirror = opts.readMirror();
      } catch {
        mirror = undefined;
      }
      const fromMirror = mirror !== undefined ? reconstructSettingsFromMirror(mirror, opts.registry) : undefined;
      if (fromMirror) {
        opts.runtime.setLastCommitted(opts.scope, opts.tenantId, fromMirror);
        settings = fromMirror;
        source = 'last_committed';
      } else {
        settings = new Map();
        source = 'fail_closed';
      }
    }
    expiresAt = now + FLAG_FAIL_RETRY_MS;
    gates = source === 'fail_closed' ? new Map() : computeEffectiveGates(opts.registry, settings);
    featureGates = source === 'fail_closed' ? new Map() : computeFeatureGates(opts.registry, settings);
    opts.runtime.setCache(opts.scope, opts.tenantId, { settings, source, cachedAt: now, expiresAt, gates, featureGates });
    opts.logger?.warn('flag.settings_unreadable', { module: FLAGS_MODULE_ID, scope: opts.scope, source });
  }

  return finalizeEvaluation({
    scope: opts.scope,
    roles: opts.roles,
    keys: opts.keys,
    registry: opts.registry,
    runtime: opts.runtime,
    logger: opts.logger,
    metrics: opts.metrics,
    showBeta: opts.showBeta,
    source,
    expiresAt,
    gates,
    featureGates,
    hit: false,
    started,
  });
}

export interface FeatureFlagPortOptions {
  readonly storage: Storage;
  readonly scope: FlagScope;
  readonly clock: Clock;
  readonly registry?: Registry | undefined;
  readonly runtime?: FlagRuntime | undefined;
  readonly logger?: Logger | undefined;
  readonly metrics?: MetricsRegistry | undefined;
  /** On relay scope, non-core affected modules fail with DEPENDENCY_UNAVAILABLE when settings store is unreadable with no fallback (T10). */
  readonly unavailableOnFailClosed?: boolean | undefined;
  readonly showBetaFeatures?: (() => boolean) | undefined;
}

/** Reads stored settings for `scope` directly from a kernel Tx (supports pagination in FlagPort). */
function loadScopeSettingsFromTx(tx: Parameters<Parameters<Storage['read']>[0]>[0], tenantId: string, scope: FlagScope): Map<string, StoredFlagRule> {
  const map = new Map<string, StoredFlagRule>();
  const scopeSlot = flagSettingRepo.slots.scope;
  let after: { readonly value: string | null; readonly id: string } | undefined;
  const limit = 200;
  for (;;) {
    const rows = tx.records.query<Record<string, unknown>>({
      tenant: tenantId,
      type: flagSettingRepo.type,
      filters: [{ slot: scopeSlot, op: 'eq', value: scope }],
      orderSlot: 0,
      dir: 'asc',
      limit: limit + 1,
      ...(after ? { after } : {}),
    });
    const items = rows.slice(0, limit);
    for (const row of items) {
      const compat = flagSettingCompatibleSchema.safeParse(row.data);
      if (!compat.success) continue;
      const d = compat.data;
      if (d.value !== 'off' && d.value !== 'on' && d.value !== 'beta') continue;
      const betaRoles = d.betaRoles?.filter((r): r is BetaRole =>
        r === 'member' || r === 'moderator' || r === 'operator' || r === 'relay_operator' || r === 'admin',
      );
      map.set(d.key, {
        key: d.key,
        value: d.value as FlagValue,
        ...(betaRoles && betaRoles.length > 0 ? { betaRoles } : {}),
        revision: row.revision,
        ...(d.reason !== undefined ? { reason: d.reason } : {}),
        changedBy: d.changedBy,
        updatedAt: d.updatedAt,
      });
    }
    if (rows.length <= limit) break;
    const last = items[items.length - 1];
    if (!last) break;
    after = { value: null, id: last.id };
  }
  return map;
}

/** Kernel FlagPort adapter (CTR-FLG-001) backed by F15.S04.M02 storage, 30s cache, and fail-closed fallback. */
export function createFeatureFlagPort(opts: FeatureFlagPortOptions): FlagPort {
  const registry = opts.registry ?? compiledRegistry;
  const runtime = opts.runtime ?? createFlagRuntime();
  const unavailableOnFailClosed = opts.unavailableOnFailClosed ?? (opts.scope === 'relay');

  return {
    async isEnabled(q: FlagQuery): Promise<boolean> {
      const started = globalThis.performance.now();
      const roles = q.actor.kind === 'anonymous' ? [] : q.actor.roles;
      const showBeta = opts.showBetaFeatures ? opts.showBetaFeatures() : undefined;
      const now = opts.clock.now();

      // Fast path on cache hit: evaluate directly from `cached` without re-entering readSettings (eliminates TOCTOU).
      const cached = runtime.getCache(opts.scope, q.tenantId, now);
      let evalOut: ReturnType<typeof evaluateWithRuntime>;

      if (cached) {
        const gates = cached.gates ?? (cached.source === 'fail_closed' ? new Map() : computeEffectiveGates(registry, cached.settings));
        const featureGates = cached.featureGates ?? (cached.source === 'fail_closed' ? new Map() : computeFeatureGates(registry, cached.settings));
        evalOut = finalizeEvaluation({
          scope: opts.scope,
          roles,
          keys: [q.module],
          registry,
          runtime,
          logger: opts.logger,
          metrics: opts.metrics,
          showBeta,
          source: cached.source,
          expiresAt: cached.expiresAt,
          gates,
          featureGates,
          hit: true,
          started,
        });
      } else {
        // Attempt reading from storage; if storage.read itself fails, handle via evaluateWithRuntime fallback.
        let loadedSettings: Map<string, StoredFlagRule> | undefined;
        let loadedMirror: FlagMirror | undefined;
        let settingsError: unknown;
        try {
          await opts.storage.read(async (tx) => {
            try {
              loadedSettings = loadScopeSettingsFromTx(tx, q.tenantId, opts.scope);
            } catch (err) {
              settingsError = err;
              loadedMirror = tx.records.get<FlagMirror>(q.tenantId, flagMirrorRepo.type, flagMirrorRecordId(opts.scope))?.data;
            }
          });
        } catch (err) {
          settingsError = err;
        }

        evalOut = evaluateWithRuntime({
          scope: opts.scope,
          tenantId: q.tenantId,
          roles,
          keys: [q.module],
          registry,
          runtime,
          clock: opts.clock,
          logger: opts.logger,
          metrics: opts.metrics,
          showBeta,
          readSettings: () => {
            if (settingsError !== undefined || loadedSettings === undefined) {
              throw settingsError ?? new Error('flag settings unreadable');
            }
            return loadedSettings;
          },
          readMirror: () => loadedMirror,
        });
      }

      if (evalOut.source === 'fail_closed' && unavailableOnFailClosed && !isCoreKey(registry, q.module)) {
        const idx = indexFlagRegistry(registry);
        const mod = idx.modules.get(q.module);
        if (mod && mod.scope === 'MVP' && mod.dependsOnKnown) {
          throw new AppErrorException(appError('DEPENDENCY_UNAVAILABLE', { params: { dependency: 'flags' } }));
        }
      }

      return evalOut.values[q.module] === 'on';
    },
  };
}
