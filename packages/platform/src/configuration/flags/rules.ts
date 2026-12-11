// F15.S04.M02 pure rules: dependency rule (FLG-2), feature cascade, lock protection, revision/role/reason validation,
// and deterministic evaluation over the F15.S04.M01 registry. No I/O or storage side effects.
import { appError, codePointLength, defineErrors, err, ok, type AppError, type FieldIssue, type Result } from '@classrup/kernel';
import { isCoreFeature, type FeatureRecord, type ModuleRecord, type Registry } from '../feature/index.ts';
import {
  BETA_ROLES,
  FLAG_MAX_CASCADE_KEYS,
  type BetaRole,
  type EffectiveValue,
  type EvalSource,
  type FlagSetting,
  type FlagScope,
  type FlagValue,
} from './schema.ts';

export const flagErrors = defineErrors({
  PLATFORM_FLAG_DEPENDENCY: { status: 422, retryable: false },
  PLATFORM_FLAG_LOCKED: { status: 422, retryable: false },
});

const KNOWN_ROLES: ReadonlySet<string> = new Set(BETA_ROLES);

export interface FlagRegistryIndex {
  readonly registry: Registry;
  readonly features: ReadonlyMap<string, FeatureRecord>;
  readonly modules: ReadonlyMap<string, ModuleRecord>;
  readonly modulesOf: ReadonlyMap<string, readonly ModuleRecord[]>;
  readonly depth: ReadonlyMap<string, number>;
  readonly allKeys: readonly string[];
}

const registryIndexes = new WeakMap<Registry, FlagRegistryIndex>();

export function indexFlagRegistry(registry: Registry): FlagRegistryIndex {
  const cached = registryIndexes.get(registry);
  if (cached) return cached;
  const features = new Map(registry.features.map((f) => [f.id, f]));
  const modules = new Map(registry.modules.map((m) => [m.id, m]));
  const modulesOf = new Map<string, ModuleRecord[]>();
  for (const f of registry.features) modulesOf.set(f.id, []);
  for (const m of registry.modules) {
    const list = modulesOf.get(m.feature);
    if (list) list.push(m);
    else modulesOf.set(m.feature, [m]);
  }
  const depth = new Map<string, number>();
  for (const id of registry.order) {
    const m = modules.get(id);
    if (!m) continue;
    let d = 0;
    for (const dep of m.dependsOn) {
      const dd = depth.get(dep) ?? 0;
      if (dd + 1 > d) d = dd + 1;
    }
    depth.set(id, d);
  }
  const allKeys = [...registry.features.map((f) => f.id), ...registry.modules.map((m) => m.id)].sort();
  const idx: FlagRegistryIndex = { registry, features, modules, modulesOf, depth, allKeys };
  registryIndexes.set(registry, idx);
  return idx;
}

export function isKnownFlagKey(registry: Registry, key: string): boolean {
  const idx = indexFlagRegistry(registry);
  return idx.modules.has(key) || idx.features.has(key);
}

export function isCoreKey(registry: Registry, key: string): boolean {
  const idx = indexFlagRegistry(registry);
  if (idx.features.has(key)) return idx.features.get(key)!.core || isCoreFeature(key);
  const mod = idx.modules.get(key);
  if (mod) return mod.core || isCoreFeature(mod.feature);
  return isCoreFeature(key.slice(0, 3));
}

export function defaultValueOf(registry: Registry, key: string): FlagValue {
  const idx = indexFlagRegistry(registry);
  const mod = idx.modules.get(key);
  if (mod) return mod.defaultState;
  const mods = idx.modulesOf.get(key);
  if (mods && mods.some((m) => m.defaultState === 'on')) return 'on';
  return 'off';
}

export interface StoredFlagRule {
  readonly key: string;
  readonly value: FlagValue;
  readonly betaRoles?: readonly BetaRole[] | undefined;
  readonly revision: number;
  readonly reason?: string | undefined;
  readonly changedBy?: string | undefined;
  readonly updatedAt?: string | undefined;
}

export type Gate =
  | { readonly kind: 'off' }
  | { readonly kind: 'on' }
  | { readonly kind: 'beta'; readonly roles: ReadonlySet<BetaRole> };

const GATE_OFF: Gate = Object.freeze({ kind: 'off' });
const GATE_ON: Gate = Object.freeze({ kind: 'on' });

export function gateFromRule(value: FlagValue, betaRoles?: readonly BetaRole[]): Gate {
  if (value === 'off') return GATE_OFF;
  if (value === 'on') return GATE_ON;
  return { kind: 'beta', roles: new Set(betaRoles ?? []) };
}

export function intersectGate(a: Gate, b: Gate): Gate {
  if (a.kind === 'off' || b.kind === 'off') return GATE_OFF;
  if (a.kind === 'on') return b;
  if (b.kind === 'on') return a;
  const roles = new Set<BetaRole>();
  for (const r of a.roles) if (b.roles.has(r)) roles.add(r);
  return roles.size === 0 ? GATE_OFF : { kind: 'beta', roles };
}

/** True iff `provider` is enabled for every actor/role that `consumer` is enabled for (V03). */
export function coversGate(provider: Gate, consumer: Gate): boolean {
  if (consumer.kind === 'off') return true;
  if (provider.kind === 'off') return false;
  if (provider.kind === 'on') return true;
  if (consumer.kind === 'on') return false;
  for (const r of consumer.roles) if (!provider.roles.has(r)) return false;
  return true;
}

export function isGateOpenForActor(
  gate: Gate,
  opts: { readonly scope: FlagScope; readonly roles: readonly string[]; readonly showBeta?: boolean | undefined },
): EffectiveValue {
  if (gate.kind === 'off') return 'off';
  if (gate.kind === 'on') return 'on';
  if (opts.scope === 'vault' && opts.showBeta === true) return 'on';
  for (const r of opts.roles) {
    if (gate.roles.has(r as BetaRole)) return 'on';
  }
  return 'off';
}

function ownModuleGate(
  idx: FlagRegistryIndex,
  settings: ReadonlyMap<string, StoredFlagRule>,
  mod: ModuleRecord,
  override?: { readonly key: string; readonly gate: Gate },
): Gate {
  if (mod.scope === 'FUTURE' || !mod.dependsOnKnown) return GATE_OFF;
  const featGate = override?.key === mod.feature
    ? override.gate
    : (() => {
        const fr = settings.get(mod.feature);
        return fr ? gateFromRule(fr.value, fr.betaRoles) : gateFromRule(defaultValueOf(idx.registry, mod.feature));
      })();
  const modGate = override?.key === mod.id
    ? override.gate
    : (() => {
        const mr = settings.get(mod.id);
        return mr ? gateFromRule(mr.value, mr.betaRoles) : gateFromRule(mod.defaultState);
      })();
  return intersectGate(featGate, modGate);
}

/** Computes effective gates of all modules in topological order under FLG-2. */
export function computeEffectiveGates(
  registry: Registry,
  settings: ReadonlyMap<string, StoredFlagRule>,
  override?: { readonly key: string; readonly gate: Gate },
): Map<string, Gate> {
  const idx = indexFlagRegistry(registry);
  const gates = new Map<string, Gate>();
  for (const id of registry.order) {
    const mod = idx.modules.get(id);
    if (!mod) continue;
    let gate = ownModuleGate(idx, settings, mod, override);
    if (gate.kind !== 'off') {
      for (const depId of mod.dependsOn) {
        const depGate = gates.get(depId) ?? GATE_OFF;
        gate = intersectGate(gate, depGate);
        if (gate.kind === 'off') break;
      }
    }
    gates.set(id, gate);
  }
  return gates;
}

export function computeEffectiveSnapshot(
  registry: Registry,
  settings: ReadonlyMap<string, StoredFlagRule>,
): Record<string, EffectiveValue> {
  const gates = computeEffectiveGates(registry, settings);
  const out: Record<string, EffectiveValue> = {};
  for (const [id, gate] of gates) out[id] = gate.kind === 'off' ? 'off' : 'on';
  return out;
}

export interface EvaluationResult {
  readonly values: Record<string, EffectiveValue>;
  readonly unknownKeys: readonly string[];
}

export function evaluateFromGates(
  registry: Registry,
  gates: ReadonlyMap<string, Gate>,
  featureGates: ReadonlyMap<string, Gate>,
  opts: {
    readonly scope: FlagScope;
    readonly source: EvalSource;
    readonly roles: readonly string[];
    readonly keys?: readonly string[] | undefined;
    readonly showBeta?: boolean | undefined;
  },
): EvaluationResult {
  const idx = indexFlagRegistry(registry);

  const evalModule = (id: string): EffectiveValue | undefined => {
    const mod = idx.modules.get(id);
    if (!mod) return undefined;
    if (opts.source === 'fail_closed') {
      if (mod.scope === 'FUTURE' || !mod.dependsOnKnown || !mod.core) return 'off';
      return 'on';
    }
    return isGateOpenForActor(gates.get(id) ?? GATE_OFF, opts);
  };

  const evalFeature = (id: string): EffectiveValue | undefined => {
    const feat = idx.features.get(id);
    if (!feat) return undefined;
    if (opts.source === 'fail_closed') return feat.core ? 'on' : 'off';
    return isGateOpenForActor(featureGates.get(id) ?? GATE_OFF, opts);
  };

  const values: Record<string, EffectiveValue> = {};
  const unknownKeys: string[] = [];
  if (opts.keys === undefined) {
    for (const key of idx.allKeys) {
      values[key] = (idx.modules.has(key) ? evalModule(key) : evalFeature(key)) ?? 'off';
    }
  } else {
    for (const key of opts.keys) {
      const val = idx.modules.has(key) ? evalModule(key) : evalFeature(key);
      if (val === undefined) {
        values[key] = 'off';
        unknownKeys.push(key);
      } else {
        values[key] = val;
      }
    }
  }
  return { values, unknownKeys };
}

export function computeFeatureGates(
  registry: Registry,
  settings: ReadonlyMap<string, StoredFlagRule>,
): Map<string, Gate> {
  const out = new Map<string, Gate>();
  for (const f of registry.features) {
    const fr = settings.get(f.id);
    out.set(f.id, fr ? gateFromRule(fr.value, fr.betaRoles) : gateFromRule(defaultValueOf(registry, f.id)));
  }
  return out;
}

export function evaluateAllFlags(
  registry: Registry,
  settings: ReadonlyMap<string, StoredFlagRule>,
  opts: {
    readonly scope: FlagScope;
    readonly source: EvalSource;
    readonly roles: readonly string[];
    readonly keys?: readonly string[] | undefined;
    readonly showBeta?: boolean | undefined;
  },
): EvaluationResult {
  const gates = opts.source === 'fail_closed' ? new Map<string, Gate>() : computeEffectiveGates(registry, settings);
  const featureGates = opts.source === 'fail_closed' ? new Map<string, Gate>() : computeFeatureGates(registry, settings);
  return evaluateFromGates(registry, gates, featureGates, opts);
}

export function computeBlockedBy(
  registry: Registry,
  settings: ReadonlyMap<string, StoredFlagRule>,
  key: string,
  roles: readonly string[],
  scope: FlagScope,
  showBeta?: boolean,
): string[] {
  const idx = indexFlagRegistry(registry);
  const gates = computeEffectiveGates(registry, settings);
  const mod = idx.modules.get(key);
  if (mod) {
    const blocked: string[] = [];
    for (const depId of mod.dependsOn) {
      const depGate = gates.get(depId) ?? GATE_OFF;
      if (isGateOpenForActor(depGate, { scope, roles, showBeta }) === 'off') blocked.push(depId);
    }
    return blocked.sort();
  }
  const mods = idx.modulesOf.get(key) ?? [];
  const blocked = new Set<string>();
  for (const m of mods) {
    if (m.scope === 'FUTURE' || !m.dependsOnKnown) continue;
    for (const depId of m.dependsOn) {
      if (depId.slice(0, 3) === key) continue;
      const depGate = gates.get(depId) ?? GATE_OFF;
      if (isGateOpenForActor(depGate, { scope, roles, showBeta }) === 'off') blocked.add(depId);
    }
  }
  return [...blocked].sort();
}

export function ruleMapFromSettings(rows: readonly FlagSetting[]): Map<string, StoredFlagRule> {
  const map = new Map<string, StoredFlagRule>();
  for (const r of rows) {
    map.set(r.key, {
      key: r.key,
      value: r.value,
      ...(r.betaRoles ? { betaRoles: r.betaRoles } : {}),
      revision: r.revision,
      ...(r.reason !== undefined ? { reason: r.reason } : {}),
      changedBy: r.changedBy,
      updatedAt: r.updatedAt,
    });
  }
  return map;
}

// ------------------------------------------------------------------ write validation & cascade planning

export interface FlagWriteRequest {
  readonly kind: 'set' | 'reset';
  readonly scope: FlagScope;
  readonly key: string;
  readonly value?: string | undefined;
  readonly betaRoles?: readonly string[] | undefined;
  readonly cascade?: boolean | undefined;
  readonly reason?: string | undefined;
  readonly expectedRevision?: number | undefined;
  readonly requireReason: boolean;
}

export interface PlannedOp {
  readonly op: 'put' | 'remove';
  readonly key: string;
  readonly previous: FlagValue;
  readonly value: FlagValue;
  readonly betaRoles?: readonly BetaRole[] | undefined;
  readonly nextRevision: number;
  readonly cascadeOf?: string | undefined;
  readonly reason?: string | undefined;
}

export interface PlannedMutation {
  readonly noop: boolean;
  readonly changed: readonly { readonly key: string; readonly previous: FlagValue; readonly value: FlagValue; readonly revision: number }[];
  readonly ops: readonly PlannedOp[];
}

function invalid(fields: FieldIssue[], params?: Record<string, unknown>): AppError {
  return appError('VALIDATION_FAILED', { fields, ...(params ? { params } : {}) });
}

function sameRoles(a: readonly BetaRole[] | undefined, b: readonly BetaRole[] | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((r, i) => r === b[i]);
}

function validateBetaRoles(raw: readonly string[] | undefined, value: FlagValue): Result<readonly BetaRole[] | undefined, AppError> {
  if (value !== 'beta') {
    if (raw !== undefined) return err(invalid([{ path: 'betaRoles', code: 'UNEXPECTED_FOR_VALUE' }]));
    return ok(undefined);
  }
  if (!raw || raw.length < 1 || raw.length > 5) {
    return err(invalid([{ path: 'betaRoles', code: 'INVALID_BETA_ROLES_COUNT' }]));
  }
  const seen = new Set<string>();
  const normalized: BetaRole[] = [];
  for (let i = 0; i < raw.length; i++) {
    const role = raw[i]!;
    if (!KNOWN_ROLES.has(role)) return err(invalid([{ path: `betaRoles.${i}`, code: 'UNKNOWN_ROLE' }]));
    if (seen.has(role)) return err(invalid([{ path: `betaRoles.${i}`, code: 'DUPLICATE_ROLE' }]));
    seen.add(role);
    normalized.push(role as BetaRole);
  }
  return ok(normalized);
}

export function planFlagMutation(
  registry: Registry,
  settings: ReadonlyMap<string, StoredFlagRule>,
  req: FlagWriteRequest,
): Result<PlannedMutation, AppError> {
  const idx = indexFlagRegistry(registry);

  // V01: key exists in registry
  if (!isKnownFlagKey(registry, req.key)) {
    return err(invalid([{ path: 'key', code: 'UNKNOWN_KEY' }]));
  }

  let targetValue: FlagValue;
  let targetBetaRoles: readonly BetaRole[] | undefined;

  if (req.kind === 'set') {
    // V02: value is off | on | beta
    if (req.value !== 'off' && req.value !== 'on' && req.value !== 'beta') {
      return err(invalid([{ path: 'value', code: 'INVALID_VALUE' }]));
    }
    targetValue = req.value;
    const rolesRes = validateBetaRoles(req.betaRoles, targetValue);
    if (!rolesRes.ok) return rolesRes;
    targetBetaRoles = rolesRes.value;

    // V07: reason <= 200 code points, required when off or beta (or on relay commands)
    if (req.reason !== undefined && codePointLength(req.reason) > 200) {
      return err(invalid([{ path: 'reason', code: 'TOO_BIG' }]));
    }
    const needsReason = req.requireReason || targetValue === 'off' || targetValue === 'beta';
    if (needsReason && (req.reason === undefined || req.reason.trim().length === 0)) {
      return err(invalid([{ path: 'reason', code: 'REQUIRED' }]));
    }

    // V01: scope is MVP for on or beta
    if (targetValue === 'on' || targetValue === 'beta') {
      const mod = idx.modules.get(req.key);
      if (mod) {
        if (mod.scope !== 'MVP' || !mod.dependsOnKnown) {
          return err(invalid([{ path: 'key', code: 'FUTURE_MODULE' }]));
        }
      } else {
        const mods = idx.modulesOf.get(req.key) ?? [];
        if (!mods.some((m) => m.scope === 'MVP' && m.dependsOnKnown)) {
          return err(invalid([{ path: 'key', code: 'FUTURE_FEATURE' }]));
        }
      }
    }
  } else {
    if (req.reason !== undefined && codePointLength(req.reason) > 200) {
      return err(invalid([{ path: 'reason', code: 'TOO_BIG' }]));
    }
    if (req.requireReason && (req.reason === undefined || req.reason.trim().length === 0)) {
      return err(invalid([{ path: 'reason', code: 'REQUIRED' }]));
    }
    targetValue = defaultValueOf(registry, req.key);
    targetBetaRoles = undefined;
  }

  // V05: core features F15 and F16 cannot be switched off
  if (isCoreKey(registry, req.key) && targetValue === 'off') {
    return err(flagErrors.make('PLATFORM_FLAG_LOCKED', { params: { key: req.key } }));
  }

  // V06: expectedRevision check
  const existing = settings.get(req.key);
  if (existing) {
    if (req.expectedRevision !== existing.revision) {
      return err(appError('CONFLICT_REVISION', { params: { currentRevision: existing.revision } }));
    }
  } else if (req.kind === 'reset') {
    if (req.expectedRevision !== undefined && req.expectedRevision >= 1) {
      return err(appError('NOT_FOUND'));
    }
  } else if (req.expectedRevision !== undefined && req.expectedRevision !== 0) {
    return err(appError('CONFLICT_REVISION', { params: { currentRevision: 0 } }));
  }

  // Idempotent no-op for reset with no stored row (expectedRevision === 0) or set with identical value/roles
  if (req.kind === 'reset' && !existing) {
    return ok({
      noop: true,
      changed: [{ key: req.key, previous: targetValue, value: targetValue, revision: 0 }],
      ops: [],
    });
  }
  if (req.kind === 'set' && existing && existing.value === targetValue && sameRoles(existing.betaRoles, targetBetaRoles)) {
    return ok({
      noop: true,
      changed: [{ key: req.key, previous: existing.value, value: existing.value, revision: existing.revision }],
      ops: [],
    });
  }

  const targetGate = gateFromRule(targetValue, targetBetaRoles);
  const currentGates = computeEffectiveGates(registry, settings);
  const previousValue: FlagValue = existing ? existing.value : defaultValueOf(registry, req.key);

  // V03: check dependencies of `req.key` (when targetGate is non-off)
  if (targetGate.kind !== 'off') {
    const mod = idx.modules.get(req.key);
    if (mod) {
      const featRule = settings.get(mod.feature);
      const featGate = featRule ? gateFromRule(featRule.value, featRule.betaRoles) : gateFromRule(defaultValueOf(registry, mod.feature));
      // Check against module's own desired gate AND combined gate with feature
      const effectiveTarget = intersectGate(featGate, targetGate);
      const requiredGate = effectiveTarget.kind === 'off' ? targetGate : effectiveTarget;
      const blockedBy: string[] = [];
      for (const depId of mod.dependsOn) {
        const depGate = currentGates.get(depId) ?? GATE_OFF;
        if (!coversGate(depGate, requiredGate)) blockedBy.push(depId);
      }
      if (blockedBy.length > 0) {
        return err(flagErrors.make('PLATFORM_FLAG_DEPENDENCY', { params: { blockedBy: blockedBy.sort() } }));
      }
    } else {
      // Feature key: check all MVP modules inside this feature against external dependencies and internal off modules
      const candidateGates = computeEffectiveGates(registry, settings, { key: req.key, gate: targetGate });
      const blockedBy = new Set<string>();
      for (const m of idx.modulesOf.get(req.key) ?? []) {
        if (m.scope !== 'MVP' || !m.dependsOnKnown) continue;
        const own = ownModuleGate(idx, settings, m, { key: req.key, gate: targetGate });
        if (own.kind === 'off') continue;
        for (const depId of m.dependsOn) {
          const depGate = depId.slice(0, 3) === req.key
            ? (candidateGates.get(depId) ?? GATE_OFF)
            : (currentGates.get(depId) ?? GATE_OFF);
          if (!coversGate(depGate, own)) blockedBy.add(depId);
        }
      }
      if (blockedBy.size > 0) {
        return err(flagErrors.make('PLATFORM_FLAG_DEPENDENCY', { params: { blockedBy: [...blockedBy].sort() } }));
      }
    }
  }

  // V04: check dependents that would become invalid under the proposed change
  const affectedDependents: string[] = [];
  const simulatedGates = new Map<string, Gate>();
  const isTargetFeature = idx.features.has(req.key);

  for (const id of registry.order) {
    const mod = idx.modules.get(id);
    if (!mod) continue;
    const isDirectlyChanged = id === req.key || (isTargetFeature && mod.feature === req.key);
    const own = ownModuleGate(idx, settings, mod, { key: req.key, gate: targetGate });

    if (isDirectlyChanged) {
      let g = own;
      for (const depId of mod.dependsOn) {
        g = intersectGate(g, simulatedGates.get(depId) ?? GATE_OFF);
      }
      simulatedGates.set(id, g);
      continue;
    }

    const beforeGate = currentGates.get(id) ?? GATE_OFF;
    if (beforeGate.kind === 'off') {
      simulatedGates.set(id, GATE_OFF);
      continue;
    }

    // `id` was previously active (`beforeGate.kind !== 'off'`). Check if all its dependencies still cover `own`.
    let depsValid = true;
    for (const depId of mod.dependsOn) {
      const depGate = simulatedGates.get(depId) ?? GATE_OFF;
      if (!coversGate(depGate, own)) {
        depsValid = false;
        break;
      }
    }
    if (!depsValid) {
      affectedDependents.push(id);
      simulatedGates.set(id, GATE_OFF);
    } else {
      simulatedGates.set(id, own);
    }
  }

  if (affectedDependents.length > 0) {
    if (!req.cascade) {
      return err(flagErrors.make('PLATFORM_FLAG_DEPENDENCY', { params: { dependents: [...affectedDependents].sort() } }));
    }
    const lockedDeps = affectedDependents.filter((id) => isCoreKey(registry, id)).sort();
    if (lockedDeps.length > 0) {
      return err(flagErrors.make('PLATFORM_FLAG_LOCKED', { params: { locked: lockedDeps } }));
    }
    if (affectedDependents.length + 1 > FLAG_MAX_CASCADE_KEYS) {
      return err(invalid([{ path: 'cascade', code: 'CASCADE_LIMIT_EXCEEDED' }], { maxKeys: FLAG_MAX_CASCADE_KEYS }));
    }
  }

  // Order cascade operations: dependents in descending dependency depth (then lexicographical), followed by target key.
  const sortedDependents = [...affectedDependents].sort((a, b) => {
    const da = idx.depth.get(a) ?? 0;
    const db = idx.depth.get(b) ?? 0;
    if (da !== db) return db - da;
    return a < b ? -1 : a > b ? 1 : 0;
  });

  const ops: PlannedOp[] = [];
  for (const depId of sortedDependents) {
    const cur = settings.get(depId);
    const prev: FlagValue = cur ? cur.value : defaultValueOf(registry, depId);
    const nextRev = (cur?.revision ?? 0) + 1;
    ops.push({
      op: 'put',
      key: depId,
      previous: prev,
      value: 'off',
      nextRevision: nextRev,
      cascadeOf: req.key,
      reason: req.reason ?? `cascade off of ${req.key}`,
    });
  }

  if (req.kind === 'reset') {
    const curRev = existing!.revision;
    ops.push({
      op: 'remove',
      key: req.key,
      previous: previousValue,
      value: targetValue,
      nextRevision: curRev + 1,
      ...(req.reason !== undefined ? { reason: req.reason } : {}),
    });
  } else {
    const nextRev = (existing?.revision ?? 0) + 1;
    ops.push({
      op: 'put',
      key: req.key,
      previous: previousValue,
      value: targetValue,
      ...(targetBetaRoles ? { betaRoles: targetBetaRoles } : {}),
      nextRevision: nextRev,
      ...(req.reason !== undefined ? { reason: req.reason } : {}),
    });
  }

  const changed = ops.map((o) => ({
    key: o.key,
    previous: o.previous,
    value: o.value,
    revision: o.nextRevision,
  }));

  return ok({ noop: false, changed, ops });
}
