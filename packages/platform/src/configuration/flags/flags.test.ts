import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IDBFactory } from 'fake-indexeddb';
import fc from 'fast-check';
import YAML from 'yaml';
import { afterAll, describe, expect, it } from 'vitest';
import {
  ANONYMOUS,
  AppErrorException,
  actorKey,
  appError,
  createBus,
  createDeterministicIds,
  createFakeClock,
  createLogger,
  createMemoryAudit,
  createMemoryDriver,
  createMetricsRegistry,
  createRegistry,
  createRingBufferSink,
  createStorage,
  collectingSink,
  type Actor,
  type AppError,
  type DriverTx,
  type Result,
  type Storage,
  type StorageDriver,
} from '@classrup/kernel';
import { openIndexedDbStorage, type VaultLocks } from '@classrup/kernel/browser';
import { openSqliteStorage } from '@classrup/kernel/node';
import { createTestKernel } from '@classrup/kernel/testing';
import { buildRegistry, registry as compiledRegistry, type CatalogModule, type Registry } from '../feature/index.ts';
import {
  BETA_ROLES,
  FLAG_CACHE_TTL_MS,
  FLAG_FAIL_RETRY_MS,
  FLAG_PORTS,
  FLAG_SETTING_SCHEMA_ID,
  FLAGS_MODULE_ID,
  RELAY_FLAG_SETTING_CLASSIFICATION,
  VAULT_FLAG_SETTING_CLASSIFICATION,
  computeEffectiveGates,
  coversGate,
  createFeatureFlagPort,
  createFlagDeletionPort,
  createFlagExportSectionPort,
  createFlagRetentionPurgePort,
  createFlagRuntime,
  evaluateAllFlags,
  evaluateFlagsOutput,
  evaluateWithRuntime,
  exportRelayFlags,
  flagChangedPayloadSchema,
  flagCommands,
  flagDefinitions,
  flagMirrorRecordId,
  flagMirrorRepo,
  flagMutationOutput,
  flagQueries,
  flagSettingRecordId,
  flagSettingRepo,
  flagsModuleDef,
  indexFlagRegistry,
  listFlagsOutput,
  migrateVaultConstantTenantId,
  ownModuleGate,
  planFlagMutation,
  reconstructSettingsFromMirror,
  type BetaRole,
  type FlagSetting,
  type RelayRolePort,
  type TenantDirectoryPort,
  type VaultOwnerPort,
} from './index.ts';

const tmpDir = mkdtempSync(join(tmpdir(), 'classrup-flags-'));
afterAll(() => rmSync(tmpDir, { recursive: true, force: true }));

const FIXED_TIME = '2026-11-04T10:00:00.000Z';
const DIGEST = `sha256-${'A'.repeat(43)}`;

// 12-module fixture in 3 features (F04, F09, core F15) with A->B->C and D->B.
const A = 'F04.S01.M01';
const B = 'F04.S01.M02';
const D = 'F04.S01.M03';
const E = 'F04.S02.M01';
const F_FUTURE = 'F04.S02.M02';
const C = 'F09.S01.M01';
const G = 'F09.S01.M02';
const H = 'F09.S01.M03';
const J = 'F09.S01.M04';
const CORE1 = 'F15.S04.M01';
const CORE2 = 'F15.S04.M02';
const CORE3 = 'F15.S04.M03';

function mod(id: string, dependsOn: string[] = [], scope: 'MVP' | 'FUTURE' = 'MVP', code = 'packages/test/src'): CatalogModule {
  return { id, title: `Module ${id}`, code, path: `specs/${id}`, spec: { scope, dependsOn } };
}

async function buildFixtureRegistry(): Promise<Registry> {
  const modules: CatalogModule[] = [
    mod(A, [B]),
    mod(B, [C]),
    mod(D, [B]),
    mod(E, [], 'MVP', 'apps/pwa/src'),
    mod(F_FUTURE, [C], 'FUTURE'),
    mod(C, [], 'MVP', 'apps/relay/src'),
    mod(G, [C]),
    mod(H, [G]),
    mod(J, []),
    mod(CORE1, []),
    mod(CORE2, [CORE1]),
    mod(CORE3, []),
  ];
  const r = await buildRegistry({
    features: [
      { id: 'F04', slug: 'auctions', title: 'Auctions' },
      { id: 'F09', slug: 'commerce', title: 'Commerce' },
      { id: 'F15', slug: 'platform', title: 'Platform' },
    ],
    modules,
    sourceDigest: DIGEST,
  }, { strict: true });
  if (!r.ok) throw new Error(`fixture build failed: ${r.error.code}`);
  return r.value;
}

function okVal<T>(res: Result<T, AppError>): T {
  if (!res.ok) throw new Error(`Unexpected error ${res.error.code}: ${JSON.stringify(res.error)}`);
  return res.value;
}

function errCode(res: Result<unknown, AppError>): string {
  if (res.ok) throw new Error(`Expected error, got ok: ${JSON.stringify(res.value)}`);
  return res.error.code;
}

function fakeLocks(): VaultLocks {
  const held = new Set<string>();
  return {
    request: async (name, _options, callback) => {
      if (held.has(name)) return callback(null);
      held.add(name);
      try { return await callback({ name }); }
      finally { held.delete(name); }
    },
  };
}

function createRelayEnv(fixtureReg: Registry) {
  const clock = createFakeClock(FIXED_TIME);
  const ids = createDeterministicIds({ seed: 42, now: () => clock.now() });
  const T1 = ids.next();
  const T2 = ids.next();
  const O1 = { kind: 'operator', id: 'did:key:z6MkOperatorT1', roles: ['operator'] } as const;
  const O2 = { kind: 'operator', id: 'did:key:z6MkOperatorT2', roles: ['operator'] } as const;
  const AD1 = { kind: 'operator', id: 'did:key:z6MkRelayAdmin', roles: ['admin'] } as const;
  const M1 = { kind: 'user', id: 'did:key:z6MkMember1', roles: ['member'] } as const;

  const relayRole: RelayRolePort = {
    hasRelayRole: ({ actor, tenantId, roles }) => {
      const id = actorKey(actor);
      if (id === AD1.id && roles.includes('admin')) return true;
      if (id === O1.id && tenantId === T1 && roles.includes('operator')) return true;
      if (id === O2.id && tenantId === T2 && roles.includes('operator')) return true;
      return false;
    },
  };
  const tenants: TenantDirectoryPort = {
    exists: (tenantId) => tenantId === T1 || tenantId === T2,
  };

  const storage = createStorage(createMemoryDriver());
  const runtime = createFlagRuntime();
  const metrics = createMetricsRegistry();
  const logs = createRingBufferSink(1000);
  const logger = createLogger({ sink: logs.sink, clock, level: 'debug' });
  const audit = createMemoryAudit();
  const sink = collectingSink();
  const ports = {
    [FLAG_PORTS.registry]: fixtureReg,
    [FLAG_PORTS.relayRole]: relayRole,
    [FLAG_PORTS.tenants]: tenants,
    [FLAG_PORTS.runtime]: runtime,
    [FLAG_PORTS.metrics]: metrics,
  };
  const flagPort = createFeatureFlagPort({
    storage,
    scope: 'relay',
    clock,
    registry: fixtureReg,
    runtime,
    logger,
    metrics,
  });
  const bus = createBus({
    registry: createRegistry().add(...flagDefinitions),
    storage,
    clock,
    ids,
    authz: { authorize: () => ({ allow: true }) },
    audit,
    flags: flagPort,
    eventSink: sink,
    logger,
    metrics,
    ports,
    origin: 'relay:test',
  });

  return { clock, ids, T1, T2, O1, O2, AD1, M1, storage, runtime, metrics, logs, audit, sink, ports, flagPort, bus };
}

function createVaultEnv(fixtureReg: Registry, opts: { showBeta?: () => boolean } = {}) {
  const clock = createFakeClock(FIXED_TIME);
  const ids = createDeterministicIds({ seed: 99, now: () => clock.now() });
  const V1 = ids.next();
  const V2 = ids.next();
  const L1 = { kind: 'user', id: 'did:key:z6MkLocalL1', roles: ['member'] } as const;
  const vaultOwner: VaultOwnerPort = {
    isOwner: ({ actor }) => actorKey(actor) === L1.id,
  };
  const ports = {
    [FLAG_PORTS.registry]: fixtureReg,
    [FLAG_PORTS.vaultOwner]: vaultOwner,
    ...(opts.showBeta ? { [FLAG_PORTS.showBetaFeatures]: opts.showBeta } : {}),
  };
  const kernel = createTestKernel({
    start: FIXED_TIME,
    seed: 99,
    definitions: [...flagDefinitions],
    ports,
  });
  return { clock, ids, V1, V2, L1, kernel, ports };
}

describe('F15.S04.M02 Feature flags (PS-124)', () => {
  it('TEST-PS-124-09.T01 stores one row per (scope, tenant, key), keeps off rows, and restores defaults on reset', async () => {
    const reg = await buildFixtureRegistry();
    const { kernel, L1, V1 } = createVaultEnv(reg);

    // Set E off -> row created at revision 1 and preserved
    const r1 = okVal(await kernel.cmd('platform.flag.set', { key: E, value: 'off', reason: 'not needed' }, { actor: L1, tenantId: V1 })).value as { changed: Array<{ revision: number }> };
    expect(r1.changed[0]).toEqual({ key: E, previous: 'on', value: 'off', revision: 1 });

    // Set E back on -> updates same row to revision 2 (one row per key)
    const r2 = okVal(await kernel.cmd('platform.flag.set', { key: E, value: 'on', expectedRevision: 1 }, { actor: L1, tenantId: V1 })).value as { changed: Array<{ revision: number }> };
    expect(r2.changed[0]).toEqual({ key: E, previous: 'off', value: 'on', revision: 2 });

    // Set E off again -> revision 3, row kept in storage
    const r3 = okVal(await kernel.cmd('platform.flag.set', { key: E, value: 'off', reason: 'disable again', expectedRevision: 2 }, { actor: L1, tenantId: V1 })).value as { changed: Array<{ revision: number }> };
    expect(r3.changed[0]?.revision).toBe(3);

    const rowsBeforeReset = await kernel.storage.read((tx) =>
      tx.records.query<FlagSetting>({ tenant: V1, type: flagSettingRepo.type, filters: [], orderSlot: 0, dir: 'asc', limit: 50 }),
    );
    expect(rowsBeforeReset).toHaveLength(1);
    expect(rowsBeforeReset[0]?.data.value).toBe('off');
    expect(rowsBeforeReset[0]?.revision).toBe(3);

    // Reset E -> removes the row and registry default ('on') applies
    const rst = okVal(await kernel.cmd('platform.flag.reset', { key: E, expectedRevision: 3 }, { actor: L1, tenantId: V1 })).value as { changed: Array<{ previous: string; value: string; revision: number }> };
    expect(rst.changed[0]).toEqual({ key: E, previous: 'off', value: 'on', revision: 4 });

    const rowsAfterReset = await kernel.storage.read((tx) =>
      tx.records.query<FlagSetting>({ tenant: V1, type: flagSettingRepo.type, filters: [], orderSlot: 0, dir: 'asc', limit: 50 }),
    );
    expect(rowsAfterReset).toHaveLength(0);

    const evaluated = okVal(await kernel.ask('platform.flag.evaluate', { scope: 'vault', keys: [E] }, { actor: L1, tenantId: V1 })).value as { values: Record<string, string> };
    expect(evaluated.values[E]).toBe('on');
    await kernel.storage.close();
  });

  it('TEST-PS-124-09.T02 enforces validation rules V01-V10 with documented error codes and leaves storage clean', async () => {
    const reg = await buildFixtureRegistry();
    const relay = createRelayEnv(reg);
    const { kernel, L1, V1 } = createVaultEnv(reg);

    // V01: unknown key and FUTURE module
    expect(errCode(await kernel.cmd('platform.flag.set', { key: 'F99.S01.M01', value: 'on' }, { actor: L1, tenantId: V1 }))).toBe('VALIDATION_FAILED');
    expect(errCode(await kernel.cmd('platform.flag.set', { key: F_FUTURE, value: 'on' }, { actor: L1, tenantId: V1 }))).toBe('VALIDATION_FAILED');

    // V02: invalid value, empty betaRoles, duplicate role, unknown role, >5 roles
    expect(errCode(await kernel.cmd('platform.flag.set', { key: E, value: 'maybe' }, { actor: L1, tenantId: V1 }))).toBe('VALIDATION_FAILED');
    expect(errCode(await kernel.cmd('platform.flag.set', { key: E, value: 'beta', betaRoles: [], reason: 'r' }, { actor: L1, tenantId: V1 }))).toBe('VALIDATION_FAILED');
    expect(errCode(await kernel.cmd('platform.flag.set', { key: E, value: 'beta', betaRoles: ['operator', 'operator'], reason: 'r' }, { actor: L1, tenantId: V1 }))).toBe('VALIDATION_FAILED');
    expect(errCode(await kernel.cmd('platform.flag.set', { key: E, value: 'beta', betaRoles: ['ghost'], reason: 'r' }, { actor: L1, tenantId: V1 }))).toBe('VALIDATION_FAILED');
    expect(errCode(await kernel.cmd('platform.flag.set', { key: E, value: 'beta', betaRoles: [...BETA_ROLES, 'member'], reason: 'r' }, { actor: L1, tenantId: V1 }))).toBe('VALIDATION_FAILED');

    // V03: enable A while dependency B is off; beta superset check
    okVal(await kernel.cmd('platform.flag.set', { key: B, value: 'off', cascade: true, reason: 'disable B' }, { actor: L1, tenantId: V1 }));
    const v03 = await kernel.cmd('platform.flag.set', { key: A, value: 'on', expectedRevision: 1 }, { actor: L1, tenantId: V1 });
    expect(errCode(v03)).toBe('PLATFORM_FLAG_DEPENDENCY');
    if (!v03.ok) expect(v03.error.params['blockedBy']).toEqual([B]);

    // Turn B to beta(['operator']), then try A as beta(['member', 'operator']) -> V03 fails (superset check)
    okVal(await kernel.cmd('platform.flag.set', { key: B, value: 'beta', betaRoles: ['operator'], reason: 'op beta', expectedRevision: 1 }, { actor: L1, tenantId: V1 }));
    const v03Beta = await kernel.cmd('platform.flag.set', { key: A, value: 'beta', betaRoles: ['member', 'operator'], reason: 'bad subset', expectedRevision: 1 }, { actor: L1, tenantId: V1 });
    expect(errCode(v03Beta)).toBe('PLATFORM_FLAG_DEPENDENCY');
    // Valid subset succeeds
    okVal(await kernel.cmd('platform.flag.set', { key: A, value: 'beta', betaRoles: ['operator'], reason: 'valid subset', expectedRevision: 1 }, { actor: L1, tenantId: V1 }));

    // V04: off or reset of key with effectively-on dependents requires cascade: true
    const v04 = await kernel.cmd('platform.flag.set', { key: C, value: 'off', reason: 'stop C' }, { actor: L1, tenantId: V1 });
    expect(errCode(v04)).toBe('PLATFORM_FLAG_DEPENDENCY');
    if (!v04.ok) expect((v04.error.params['dependents'] as string[])).toContain(B);

    // V05: core features F15/F16 locked
    expect(errCode(await kernel.cmd('platform.flag.set', { key: 'F15', value: 'off', reason: 'lock test' }, { actor: L1, tenantId: V1 }))).toBe('PLATFORM_FLAG_LOCKED');
    expect(errCode(await kernel.cmd('platform.flag.set', { key: CORE1, value: 'off', reason: 'lock test' }, { actor: L1, tenantId: V1 }))).toBe('PLATFORM_FLAG_LOCKED');

    // V06: stale expectedRevision
    const v06 = await kernel.cmd('platform.flag.set', { key: B, value: 'on', expectedRevision: 1 }, { actor: L1, tenantId: V1 });
    expect(errCode(v06)).toBe('CONFLICT_REVISION');

    // V07: reason > 200 code points, or missing when off/beta
    expect(errCode(await kernel.cmd('platform.flag.set', { key: E, value: 'off' }, { actor: L1, tenantId: V1 }))).toBe('VALIDATION_FAILED');
    expect(errCode(await kernel.cmd('platform.flag.set', { key: E, value: 'beta', betaRoles: ['member'] }, { actor: L1, tenantId: V1 }))).toBe('VALIDATION_FAILED');
    expect(errCode(await kernel.cmd('platform.flag.set', { key: E, value: 'off', reason: 'x'.repeat(201) }, { actor: L1, tenantId: V1 }))).toBe('VALIDATION_FAILED');

    // V08: >30 changes/minute per actor -> RATE_LIMITED
    for (let i = 0; i < 30; i++) {
      const val = i % 2 === 0 ? 'off' : 'on';
      const rev = i === 0 ? undefined : i;
      okVal(await relay.bus.dispatch(
        { actor: relay.O1, tenantId: relay.T1, origin: 'remote' },
        'platform.flag.set_relay',
        { tenantId: relay.T1, key: J, value: val, reason: `toggle ${i}`, ...(rev ? { expectedRevision: rev } : {}) },
        { idempotencyKey: relay.ids.next() },
      ));
    }
    const v08 = await relay.bus.dispatch(
      { actor: relay.O1, tenantId: relay.T1, origin: 'remote' },
      'platform.flag.set_relay',
      { tenantId: relay.T1, key: J, value: 'off', reason: 'toggle 30', expectedRevision: 30 },
      { idempotencyKey: relay.ids.next() },
    );
    expect(errCode(v08)).toBe('RATE_LIMITED');

    // V09: unauthorized relay role -> FORBIDDEN
    const v09 = await relay.bus.dispatch(
      { actor: relay.M1, tenantId: relay.T1, origin: 'remote' },
      'platform.flag.set_relay',
      { tenantId: relay.T1, key: E, value: 'off', reason: 'member try' },
      { idempotencyKey: relay.ids.next() },
    );
    expect(errCode(v09)).toBe('FORBIDDEN');

    // V10: missing Idempotency-Key on relay command -> VALIDATION_FAILED; unknown tenantId -> NOT_FOUND; vault reset with scope relay -> VALIDATION_FAILED
    const v10MissingIdem = await relay.bus.dispatch(
      { actor: relay.O1, tenantId: relay.T1, origin: 'remote' },
      'platform.flag.set_relay',
      { tenantId: relay.T1, key: E, value: 'off', reason: 'no idem' },
    );
    expect(errCode(v10MissingIdem)).toBe('VALIDATION_FAILED');

    const unknownTenant = relay.ids.next();
    const v10UnknownTenant = await relay.bus.dispatch(
      { actor: relay.AD1, tenantId: unknownTenant, origin: 'remote' },
      'platform.flag.set_relay',
      { tenantId: unknownTenant, key: E, value: 'off', reason: 'unknown tenant' },
      { idempotencyKey: relay.ids.next() },
    );
    expect(errCode(v10UnknownTenant)).toBe('NOT_FOUND');

    expect(errCode(await kernel.cmd('platform.flag.reset', { key: E, scope: 'relay', expectedRevision: 0 }, { actor: L1, tenantId: V1 }))).toBe('VALIDATION_FAILED');

    await kernel.storage.close();
    await relay.storage.close();
  });

  it('TEST-PS-124-09.T03 fuzzes dependency-graph cascades and random acyclic registries with fast-check', async () => {
    // Property test over random acyclic registries (1..8 modules across 2 features, 1 core) and random mutations.
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 2, max: 8 }).chain((n) =>
        fc.tuple(
          fc.constant(n),
          // Lower-triangular DAG dependency matrix guarantees acyclicity
          fc.array(fc.boolean(), { minLength: n * n, maxLength: n * n }),
          fc.array(
            fc.record({
              idx: fc.integer({ min: 0, max: n }),
              op: fc.constantFrom<'on' | 'off' | 'beta' | 'reset'>('on', 'off', 'beta', 'reset'),
              cascade: fc.boolean(),
              roles: fc.subarray([...BETA_ROLES], { minLength: 1, maxLength: 3 }),
            }),
            { minLength: 1, maxLength: 20 },
          ),
          fc.string({ minLength: 1, maxLength: 20 }),
        ),
      ),
      async ([n, matrix, actions, unknownKey]) => {
        const ids = Array.from({ length: n }, (_, i) =>
          i === n - 1
            ? `F15.S01.M${String(i + 1).padStart(2, '0')}`
            : `F04.S01.M${String(i + 1).padStart(2, '0')}`,
        );
        const modules: CatalogModule[] = ids.map((id, i) => {
          const deps: string[] = [];
          // Core module at n-1 only depends on nothing to satisfy V07/V04 default rules
          if (i < n - 1) {
            for (let j = 0; j < i; j++) {
              if (matrix[i * n + j]) deps.push(ids[j]!);
            }
          }
          return mod(id, deps, 'MVP');
        });
        const built = await buildRegistry({
          features: [
            { id: 'F04', slug: 'auctions', title: 'Auctions' },
            { id: 'F15', slug: 'platform', title: 'Platform' },
          ],
          modules,
          sourceDigest: DIGEST,
        });
        if (!built.ok) return;
        const reg = built.value;
        const regIdx = indexFlagRegistry(reg);
        const settings = new Map<string, { key: string; value: 'off' | 'on' | 'beta'; betaRoles?: BetaRole[]; revision: number }>();

        for (const act of actions) {
          const key = act.idx === n ? 'F04' : ids[act.idx]!;
          const cur = settings.get(key);
          const plan = planFlagMutation(reg, settings, {
            kind: act.op === 'reset' ? 'reset' : 'set',
            scope: 'vault',
            key,
            ...(act.op !== 'reset' ? { value: act.op } : {}),
            ...(act.op === 'beta' ? { betaRoles: act.roles } : {}),
            cascade: act.cascade,
            reason: 'fuzz',
            expectedRevision: cur?.revision ?? 0,
            requireReason: false,
          });
          if (plan.ok && !plan.value.noop) {
            for (const op of plan.value.ops) {
              if (op.op === 'remove') settings.delete(op.key);
              else {
                settings.set(op.key, {
                  key: op.key,
                  value: op.value,
                  ...(op.betaRoles ? { betaRoles: [...op.betaRoles] } : {}),
                  revision: op.nextRevision,
                });
              }
            }
          }

          // Invariant 1: stored state NEVER violates FLG-2 across any module (checked against stored ownModuleGate)
          const gates = computeEffectiveGates(reg, settings);
          for (const m of reg.modules) {
            const own = ownModuleGate(regIdx, settings, m);
            for (const dep of m.dependsOn) {
              expect(coversGate(gates.get(dep)!, own)).toBe(true);
            }
          }
        }

        // Invariant 2: evaluation NEVER throws and unknown keys always evaluate 'off'
        const safeUnknown = reg.modules.some((m) => m.id === unknownKey) || reg.features.some((f) => f.id === unknownKey)
          ? `UNKNOWN_${unknownKey}`
          : unknownKey;
        const ev = evaluateAllFlags(reg, settings, {
          scope: 'vault',
          source: 'committed',
          roles: ['member'],
          keys: [...ids, safeUnknown],
        });
        expect(ev.values[safeUnknown]).toBe('off');
      },
    ), { numRuns: 60, seed: 20261211 });
  });

  it('TEST-PS-124-09.T04 cascades off atomically (A, D, B in one tx with 3 events) and rolls back completely on injected 3rd-write failure', async () => {
    const reg = await buildFixtureRegistry();

    // Part 1: Failure injected on the 3rd flag_setting upsert inside the cascade transaction
    const baseDriver = createMemoryDriver();
    let settingUpserts = 0;
    let failOnThird = true;
    const faultDriver: StorageDriver = {
      kind: baseDriver.kind,
      begin(mode) {
        const dtx: DriverTx = baseDriver.begin(mode);
        return {
          ...dtx,
          records: {
            ...dtx.records,
            upsert(row) {
              if (row.type === flagSettingRepo.type) {
                settingUpserts += 1;
                if (failOnThird && settingUpserts === 3) {
                  throw new AppErrorException(appError('INTERNAL'));
                }
              }
              dtx.records.upsert(row);
            },
          },
        };
      },
      commit: () => baseDriver.commit(),
      rollback: () => baseDriver.rollback(),
      close: () => baseDriver.close(),
    };

    const clock = createFakeClock(FIXED_TIME);
    const ids = createDeterministicIds({ seed: 12, now: () => clock.now() });
    const storage = createStorage(faultDriver);
    const sink = collectingSink();
    const V1 = ids.next();
    const L1: Actor = { kind: 'user', id: 'did:key:z6MkLocalL1', roles: ['member'] };
    const bus = createBus({
      registry: createRegistry().add(...flagDefinitions),
      storage,
      clock,
      ids,
      authz: { authorize: () => ({ allow: true }) },
      eventSink: sink,
      ports: { [FLAG_PORTS.registry]: reg },
      origin: 'vault:test',
    });

    const failed = await bus.dispatch(
      { actor: L1, tenantId: V1 },
      'platform.flag.set',
      { key: B, value: 'off', cascade: true, reason: 'cascade failure test' },
      { idempotencyKey: ids.next() },
    );
    expect(errCode(failed)).toBe('INTERNAL');
    expect(sink.events).toHaveLength(0);

    const rowsAfterFail = await storage.read((tx) =>
      tx.records.query<FlagSetting>({ tenant: V1, type: flagSettingRepo.type, filters: [], orderSlot: 0, dir: 'asc', limit: 50 }),
    );
    expect(rowsAfterFail).toHaveLength(0);
    const mirrorAfterFail = await storage.read((tx) =>
      tx.records.get(V1, flagMirrorRepo.type, flagMirrorRecordId('vault')),
    );
    expect(mirrorAfterFail).toBeUndefined();

    // Part 2: Without failure -> A, D, B all switched off in one transaction with three events
    failOnThird = false;
    const succeeded = okVal(await bus.dispatch(
      { actor: L1, tenantId: V1 },
      'platform.flag.set',
      { key: B, value: 'off', cascade: true, reason: 'cascade ok' },
      { idempotencyKey: ids.next() },
    ));
    expect((succeeded.value as { changed: Array<{ key: string }> }).changed.map((c) => c.key)).toEqual([A, D, B]);
    expect(succeeded.events).toHaveLength(3);
    expect(succeeded.events.map((e) => (e.payload as { key: string }).key)).toEqual([A, D, B]);
    expect((succeeded.events[0]?.payload as { cascadeOf?: string }).cascadeOf).toBe(B);
    expect((succeeded.events[1]?.payload as { cascadeOf?: string }).cascadeOf).toBe(B);
    expect((succeeded.events[2]?.payload as { cascadeOf?: string }).cascadeOf).toBeUndefined();

    await storage.close();
  });

  it('TEST-PS-124-09.T05 invalidates cache immediately in-process and propagates to a second process within 30s', async () => {
    const reg = await buildFixtureRegistry();
    const relay = createRelayEnv(reg);

    // Warm cache in process 1 (relay.runtime) and process 2 (second FlagRuntime sharing relay.storage)
    const runtime2 = createFlagRuntime();
    const port2 = createFeatureFlagPort({
      storage: relay.storage,
      scope: 'relay',
      clock: relay.clock,
      registry: reg,
      runtime: runtime2,
    });

    expect(await relay.flagPort.isEnabled({ tenantId: relay.T1, module: E, actor: relay.M1, operation: 'x' })).toBe(true);
    expect(await port2.isEnabled({ tenantId: relay.T1, module: E, actor: relay.M1, operation: 'x' })).toBe(true);

    // Mutate in process 1
    okVal(await relay.bus.dispatch(
      { actor: relay.O1, tenantId: relay.T1, origin: 'remote' },
      'platform.flag.set_relay',
      { tenantId: relay.T1, key: E, value: 'off', reason: 'disable E' },
      { idempotencyKey: relay.ids.next() },
    ));

    // Process 1 sees new value immediately
    expect(await relay.flagPort.isEnabled({ tenantId: relay.T1, module: E, actor: relay.M1, operation: 'x' })).toBe(false);

    // Process 2 still has cached value within 30s, then refreshes at 30s TTL
    relay.clock.advance(FLAG_CACHE_TTL_MS - 1);
    expect(await port2.isEnabled({ tenantId: relay.T1, module: E, actor: relay.M1, operation: 'x' })).toBe(true);

    relay.clock.advance(1);
    expect(await port2.isEnabled({ tenantId: relay.T1, module: E, actor: relay.M1, operation: 'x' })).toBe(false);

    // Property fuzzing over random cache TTL timings & immediate in-process invalidations
    await fc.assert(fc.asyncProperty(
      fc.array(fc.integer({ min: 1, max: 35_000 }), { minLength: 1, maxLength: 10 }),
      async (advances) => {
        const rt = createFlagRuntime();
        const clk = createFakeClock(FIXED_TIME);
        rt.setCache('vault', 't', { settings: new Map(), source: 'committed', cachedAt: clk.now(), expiresAt: clk.now() + FLAG_CACHE_TTL_MS });
        let elapsed = 0;
        for (const dt of advances) {
          clk.advance(dt);
          elapsed += dt;
          const hit = rt.getCache('vault', 't', clk.now());
          expect(hit !== undefined).toBe(elapsed < FLAG_CACHE_TTL_MS);
          if (hit === undefined) break;
        }
        rt.setCache('vault', 't', { settings: new Map(), source: 'committed', cachedAt: clk.now(), expiresAt: clk.now() + FLAG_CACHE_TTL_MS });
        rt.invalidate('vault', 't');
        expect(rt.getCache('vault', 't', clk.now())).toBeUndefined();
      },
    ), { numRuns: 30, seed: 404 });

    await relay.storage.close();
  });

  it('TEST-PS-124-09.T06 validates all 4 commands, 2 queries, and event payloads against schemas with no vault network leaks', async () => {
    const reg = await buildFixtureRegistry();
    const relay = createRelayEnv(reg);
    const { kernel, L1, V1 } = createVaultEnv(reg);

    // Vault set + reset
    const vSet = okVal(await kernel.cmd('platform.flag.set', { key: E, value: 'off', reason: 'vault off' }, { actor: L1, tenantId: V1 }));
    expect(flagMutationOutput.safeParse(vSet.value).success).toBe(true);
    expect(flagChangedPayloadSchema.safeParse(vSet.events[0]?.payload).success).toBe(true);
    // No sync_outbox entries produced by vault changes (no signed statement / network emission)
    const syncEntries = await kernel.storage.read((tx) => tx.sync.list({ tenant: V1, limit: 100 }));
    expect(syncEntries).toEqual([]);

    const vReset = okVal(await kernel.cmd('platform.flag.reset', { key: E, expectedRevision: 1 }, { actor: L1, tenantId: V1 }));
    expect(flagMutationOutput.safeParse(vReset.value).success).toBe(true);
    expect(flagChangedPayloadSchema.safeParse(vReset.events[0]?.payload).success).toBe(true);

    // Vault evaluate + list
    const vEval = okVal(await kernel.ask('platform.flag.evaluate', { scope: 'vault' }, { actor: L1, tenantId: V1 }));
    expect(evaluateFlagsOutput.safeParse(vEval.value).success).toBe(true);
    const vList = okVal(await kernel.ask('platform.flag.list', { scope: 'vault' }, { actor: L1, tenantId: V1 }));
    expect(listFlagsOutput.safeParse(vList.value).success).toBe(true);

    // Relay set_relay + reset_relay
    const rSet = okVal(await relay.bus.dispatch(
      { actor: relay.O1, tenantId: relay.T1, origin: 'remote' },
      'platform.flag.set_relay',
      { tenantId: relay.T1, key: E, value: 'beta', betaRoles: ['operator'], reason: 'trial' },
      { idempotencyKey: relay.ids.next() },
    ));
    expect(flagMutationOutput.safeParse(rSet.value).success).toBe(true);
    expect(flagChangedPayloadSchema.safeParse(rSet.events[0]?.payload).success).toBe(true);

    const rReset = okVal(await relay.bus.dispatch(
      { actor: relay.O1, tenantId: relay.T1, origin: 'remote' },
      'platform.flag.reset_relay',
      { tenantId: relay.T1, key: E, expectedRevision: 1, reason: 'end trial' },
      { idempotencyKey: relay.ids.next() },
    ));
    expect(flagMutationOutput.safeParse(rReset.value).success).toBe(true);
    expect(flagChangedPayloadSchema.safeParse(rReset.events[0]?.payload).success).toBe(true);

    // Relay evaluate + list
    const rEval = okVal(await relay.bus.query({ actor: ANONYMOUS, tenantId: relay.T1, origin: 'remote' }, 'platform.flag.evaluate', { scope: 'relay', tenantId: relay.T1 }));
    expect(evaluateFlagsOutput.safeParse(rEval.value).success).toBe(true);
    const rList = okVal(await relay.bus.query({ actor: relay.O1, tenantId: relay.T1, origin: 'remote' }, 'platform.flag.list', { scope: 'relay', tenantId: relay.T1 }));
    expect(listFlagsOutput.safeParse(rList.value).success).toBe(true);

    // reset rejects scope relay; reset_relay rejects missing tenantId
    expect(errCode(await kernel.cmd('platform.flag.reset', { key: E, scope: 'relay', expectedRevision: 0 }, { actor: L1, tenantId: V1 }))).toBe('VALIDATION_FAILED');
    expect(errCode(await relay.bus.dispatch(
      { actor: relay.O1, tenantId: relay.T1, origin: 'remote' },
      'platform.flag.reset_relay',
      { key: E, expectedRevision: 1, reason: 'missing tenant' },
      { idempotencyKey: relay.ids.next() },
    ))).toBe('VALIDATION_FAILED');

    await kernel.storage.close();
    await relay.storage.close();
  });

  it('TEST-PS-124-09.T07 invalidates tenant evaluation cache on platform.tenant.created without creating rows', async () => {
    const reg = await buildFixtureRegistry();
    const { kernel, ports } = createVaultEnv(reg);
    const runtime = createFlagRuntime();
    const newTenantId = kernel.ids.next();
    const k2 = createTestKernel({
      start: FIXED_TIME,
      definitions: [...flagDefinitions],
      ports: { ...ports, [FLAG_PORTS.runtime]: runtime },
    });

    runtime.setCache('relay', newTenantId, {
      settings: new Map(),
      source: 'committed',
      cachedAt: k2.clock.now(),
      expiresAt: k2.clock.now() + FLAG_CACHE_TTL_MS,
    });
    expect(runtime.getCache('relay', newTenantId, k2.clock.now())).toBeDefined();

    // Deliver platform.tenant.created through the kernel outbox -> subscriber
    await k2.storage.transaction((tx) => {
      tx.outbox.append({
        eventId: k2.ids.next(),
        type: 'platform.tenant.created',
        version: 1,
        tenantId: newTenantId,
        aggregate: { type: 'tenant', id: newTenantId },
        revision: 1,
        actor: { kind: 'system', id: 'platform' },
        occurredAt: k2.clock.iso(),
        correlationId: k2.ids.next(),
        causationId: k2.ids.next(),
        privacy: 'P0',
        payload: { tenantId: newTenantId },
        provenance: { origin: 'relay:test', sig: null },
      });
      return { ok: true, value: undefined };
    });

    await k2.drainOutbox();
    expect(runtime.getCache('relay', newTenantId, k2.clock.now())).toBeUndefined();
    const rows = await k2.storage.read((tx) =>
      tx.records.query({ tenant: newTenantId, type: flagSettingRepo.type, filters: [], orderSlot: 0, dir: 'asc', limit: 50 }),
    );
    expect(rows).toEqual([]);

    await kernel.storage.close();
    await k2.storage.close();
  });

  it('TEST-PS-124-09.T08 blocks M1/O2 from T1 relay flags and ensures no remote path alters vault flags', async () => {
    const reg = await buildFixtureRegistry();
    const relay = createRelayEnv(reg);

    // M1 and O2 (operator of T2) cannot mutate T1 flags
    expect(errCode(await relay.bus.dispatch(
      { actor: relay.M1, tenantId: relay.T1, origin: 'remote' },
      'platform.flag.set_relay',
      { tenantId: relay.T1, key: E, value: 'off', reason: 'm1' },
      { idempotencyKey: relay.ids.next() },
    ))).toBe('FORBIDDEN');

    expect(errCode(await relay.bus.dispatch(
      { actor: relay.O2, tenantId: relay.T1, origin: 'remote' },
      'platform.flag.set_relay',
      { tenantId: relay.T1, key: E, value: 'off', reason: 'o2' },
      { idempotencyKey: relay.ids.next() },
    ))).toBe('FORBIDDEN');

    // Remote origin cannot reach vault commands (surface: 'vault')
    expect(errCode(await relay.bus.dispatch(
      { actor: relay.O1, tenantId: relay.T1, origin: 'remote' },
      'platform.flag.set',
      { key: E, value: 'off', reason: 'remote vault attempt' },
      { idempotencyKey: relay.ids.next() },
    ))).toBe('NOT_FOUND');

    // Anonymous caller can read public relay effective values, but cannot read vault effective values
    expect((await relay.bus.query({ actor: ANONYMOUS, tenantId: relay.T1, origin: 'remote' }, 'platform.flag.evaluate', { scope: 'relay', tenantId: relay.T1 })).ok).toBe(true);
    expect(errCode(await relay.bus.query({ actor: ANONYMOUS, tenantId: relay.T1, origin: 'local' }, 'platform.flag.evaluate', { scope: 'vault' }))).toBe('UNAUTHENTICATED');

    await relay.storage.close();
  });

  it('TEST-PS-124-09.T09 replays Idempotency-Key responses, detects reused keys, and rejects stale expectedRevision', async () => {
    const reg = await buildFixtureRegistry();
    const relay = createRelayEnv(reg);
    const idem1 = relay.ids.next();

    const first = okVal(await relay.bus.dispatch(
      { actor: relay.O1, tenantId: relay.T1, origin: 'remote' },
      'platform.flag.set_relay',
      { tenantId: relay.T1, key: E, value: 'off', reason: 'idem test' },
      { idempotencyKey: idem1 },
    ));
    expect(first.replayed).toBe(false);

    // Same key + same body -> replayed
    const replay = okVal(await relay.bus.dispatch(
      { actor: relay.O1, tenantId: relay.T1, origin: 'remote' },
      'platform.flag.set_relay',
      { tenantId: relay.T1, key: E, value: 'off', reason: 'idem test' },
      { idempotencyKey: idem1 },
    ));
    expect(replay.replayed).toBe(true);
    expect(replay.value).toEqual(first.value);

    // Same key + different body -> IDEMPOTENCY_KEY_REUSED
    const reused = await relay.bus.dispatch(
      { actor: relay.O1, tenantId: relay.T1, origin: 'remote' },
      'platform.flag.set_relay',
      { tenantId: relay.T1, key: E, value: 'on', reason: 'different body' },
      { idempotencyKey: idem1 },
    );
    expect(errCode(reused)).toBe('IDEMPOTENCY_KEY_REUSED');

    // Stale expectedRevision -> CONFLICT_REVISION
    const stale = await relay.bus.dispatch(
      { actor: relay.O1, tenantId: relay.T1, origin: 'remote' },
      'platform.flag.reset_relay',
      { tenantId: relay.T1, key: E, expectedRevision: 0, reason: 'stale rev' },
      { idempotencyKey: relay.ids.next() },
    );
    expect(errCode(stale)).toBe('CONFLICT_REVISION');

    // reset_relay idempotency replay & reuse
    const idem2 = relay.ids.next();
    const rst1 = okVal(await relay.bus.dispatch(
      { actor: relay.O1, tenantId: relay.T1, origin: 'remote' },
      'platform.flag.reset_relay',
      { tenantId: relay.T1, key: E, expectedRevision: 1, reason: 'reset ok' },
      { idempotencyKey: idem2 },
    ));
    const rstReplay = okVal(await relay.bus.dispatch(
      { actor: relay.O1, tenantId: relay.T1, origin: 'remote' },
      'platform.flag.reset_relay',
      { tenantId: relay.T1, key: E, expectedRevision: 1, reason: 'reset ok' },
      { idempotencyKey: idem2 },
    ));
    expect(rstReplay.replayed).toBe(true);
    expect(rstReplay.value).toEqual(rst1.value);
    expect(errCode(await relay.bus.dispatch(
      { actor: relay.O1, tenantId: relay.T1, origin: 'remote' },
      'platform.flag.reset_relay',
      { tenantId: relay.T1, key: E, expectedRevision: 99, reason: 'reset ok' },
      { idempotencyKey: idem2 },
    ))).toBe('IDEMPOTENCY_KEY_REUSED');

    await relay.storage.close();
  });

  it('TEST-PS-124-09.T10 fails closed with mirror row (last_committed) or without mirror row (fail_closed), and returns DEPENDENCY_UNAVAILABLE on affected relay commands', async () => {
    // Use real compiled registry to test F13 (notify/push), F06 (discovery/location), core F15, and a FUTURE module
    const futureMod = compiledRegistry.modules.find((m) => m.scope === 'FUTURE');
    expect(futureMod).toBeDefined();

    const baseDriver = createMemoryDriver();
    let failSettingsRead = false;
    let failMirrorRead = false;
    const driver: StorageDriver = {
      kind: baseDriver.kind,
      begin(mode) {
        const dtx = baseDriver.begin(mode);
        return {
          ...dtx,
          records: {
            ...dtx.records,
            query(q) {
              if (failSettingsRead && q.type === flagSettingRepo.type) {
                throw new Error('IndexedDB settings unreadable');
              }
              return dtx.records.query(q);
            },
            get(tenant, type, id) {
              if (failMirrorRead && type === flagMirrorRepo.type) {
                throw new Error('Mirror unreadable');
              }
              return dtx.records.get(tenant, type, id);
            },
          },
        };
      },
      commit: () => baseDriver.commit(),
      rollback: () => baseDriver.rollback(),
      close: () => baseDriver.close(),
    };

    const clock = createFakeClock(FIXED_TIME);
    const ids = createDeterministicIds({ seed: 77, now: () => clock.now() });
    const storage = createStorage(driver);
    const V1 = ids.next();
    const L1: Actor = { kind: 'user', id: 'did:key:z6MkLocalL1', roles: ['member'] };
    const logs = createRingBufferSink(100);
    const logger = createLogger({ sink: logs.sink, clock, level: 'debug' });
    const bus = createBus({
      registry: createRegistry().add(...flagDefinitions),
      storage,
      clock,
      ids,
      authz: { authorize: () => ({ allow: true }) },
      logger,
      ports: { [FLAG_PORTS.runtime]: createFlagRuntime() },
      origin: 'vault:test',
    });

    // User turns F13 (push/notify) and F06.S02.M02 (user location settings) off
    okVal(await bus.dispatch({ actor: L1, tenantId: V1 }, 'platform.flag.set', { key: 'F13', value: 'off', cascade: true, reason: 'no push' }, { idempotencyKey: ids.next() }));
    okVal(await bus.dispatch({ actor: L1, tenantId: V1 }, 'platform.flag.set', { key: 'F06.S02.M02', value: 'off', cascade: true, reason: 'no location' }, { idempotencyKey: ids.next() }));

    // Simulate a NEW process (fresh FlagRuntime) where settings store is unreadable, WITH mirror row present
    failSettingsRead = true;
    const process2Bus = createBus({
      registry: createRegistry().add(...flagDefinitions),
      storage,
      clock,
      ids,
      authz: { authorize: () => ({ allow: true }) },
      logger,
      ports: { [FLAG_PORTS.runtime]: createFlagRuntime() },
      origin: 'vault:test',
    });

    const evalWithMirror = okVal(await process2Bus.query(
      { actor: L1, tenantId: V1 },
      'platform.flag.evaluate',
      { scope: 'vault', keys: ['F13.S01.M01', 'F06.S02.M02', 'F15.S04.M01', futureMod!.id] },
    )).value as { values: Record<string, string>; source: string };
    expect(evalWithMirror.source).toBe('last_committed');
    expect(evalWithMirror.values['F13.S01.M01']).toBe('off');
    expect(evalWithMirror.values['F06.S02.M02']).toBe('off');
    expect(evalWithMirror.values['F15.S04.M01']).toBe('on');
    expect(evalWithMirror.values[futureMod!.id]).toBe('off');

    // New process (fresh FlagRuntime) where BOTH settings AND mirror are unreadable -> fail_closed
    failMirrorRead = true;
    const process3Runtime = createFlagRuntime();
    const process3Bus = createBus({
      registry: createRegistry().add(...flagDefinitions),
      storage,
      clock,
      ids,
      authz: { authorize: () => ({ allow: true }) },
      logger,
      ports: { [FLAG_PORTS.runtime]: process3Runtime },
      origin: 'vault:test',
    });

    const evalFailClosed = okVal(await process3Bus.query(
      { actor: L1, tenantId: V1 },
      'platform.flag.evaluate',
      { scope: 'vault', keys: ['F01.S01.M01', 'F13.S01.M01', 'F15.S04.M01', 'F16.S01.M01', futureMod!.id] },
    )).value as { values: Record<string, string>; source: string };
    expect(evalFailClosed.source).toBe('fail_closed');
    expect(evalFailClosed.values['F01.S01.M01']).toBe('off');
    expect(evalFailClosed.values['F13.S01.M01']).toBe('off');
    expect(evalFailClosed.values['F15.S04.M01']).toBe('on');
    expect(evalFailClosed.values['F16.S01.M01']).toBe('on');
    expect(evalFailClosed.values[futureMod!.id]).toBe('off');

    // Verify 5s retry recovery once storage becomes readable again
    failSettingsRead = false;
    failMirrorRead = false;
    clock.advance(FLAG_FAIL_RETRY_MS);
    const recovered = okVal(await process3Bus.query(
      { actor: L1, tenantId: V1 },
      'platform.flag.evaluate',
      { scope: 'vault', keys: ['F01.S01.M01', 'F13.S01.M01'] },
    )).value as { values: Record<string, string>; source: string };
    expect(recovered.source).toBe('committed');
    expect(recovered.values['F01.S01.M01']).toBe('on');
    expect(recovered.values['F13.S01.M01']).toBe('off');

    // Relay FlagPort: when settings store is unreadable with no fallback -> DEPENDENCY_UNAVAILABLE on affected relay commands
    failSettingsRead = true;
    failMirrorRead = true;
    const relayPort = createFeatureFlagPort({
      storage,
      scope: 'relay',
      clock,
      registry: compiledRegistry,
      runtime: createFlagRuntime(),
    });
    const T1 = ids.next();
    await expect(relayPort.isEnabled({ tenantId: T1, module: 'F04.S01.M01', actor: L1, operation: 'auctions.auction.create' }))
      .rejects.toMatchObject({ error: { code: 'DEPENDENCY_UNAVAILABLE' } });
    // Core modules stay available
    expect(await relayPort.isEnabled({ tenantId: T1, module: 'F15.S04.M01', actor: L1, operation: 'platform.feature.get_order' })).toBe(true);

    // Property fuzzing: storage-failure fail-closed never throws and never turns non-core switchable modules on
    await fc.assert(fc.asyncProperty(
      fc.boolean(),
      async (hasMirror) => {
        const reg = await buildFixtureRegistry();
        const rt = createFlagRuntime();
        const out = evaluateAllFlags(reg, new Map(), {
          scope: 'vault',
          source: hasMirror ? 'last_committed' : 'fail_closed',
          roles: ['member'],
        });
        if (!hasMirror) {
          for (const m of reg.modules) {
            if (!m.core) expect(out.values[m.id]).toBe('off');
            else expect(out.values[m.id]).toBe('on');
          }
        }
        expect(rt.vaultCounters().evaluations).toBe(0);
      },
    ), { numRuns: 20, seed: 505 });

    await storage.close();
  });

  it('TEST-PS-124-09.T11 keeps vault flags off-network and relay evaluation independent of vault flags', async () => {
    const reg = await buildFixtureRegistry();
    const relay = createRelayEnv(reg);
    const { kernel, L1, V1 } = createVaultEnv(reg);

    // Disable E in vault V1
    okVal(await kernel.cmd('platform.flag.set', { key: E, value: 'off', reason: 'private choice' }, { actor: L1, tenantId: V1 }));
    // Verify sync_outbox has zero entries and relay evaluation for T1 still has E = on
    const vaultSync = await kernel.storage.read((tx) => tx.sync.list({ tenant: V1, limit: 100 }));
    expect(vaultSync).toEqual([]);
    const relayEval = okVal(await relay.bus.query({ actor: relay.M1, tenantId: relay.T1, origin: 'remote' }, 'platform.flag.evaluate', { scope: 'relay', tenantId: relay.T1, keys: [E] })).value as { values: Record<string, string> };
    expect(relayEval.values[E]).toBe('on');

    await kernel.storage.close();
    await relay.storage.close();
  });

  it('TEST-PS-124-09.T12 locks F15, rate-limits at 31 changes/min, and writes audit rows without leaking reasons to logs', async () => {
    const reg = await buildFixtureRegistry();
    const relay = createRelayEnv(reg);

    // Attempt to turn F15 off -> PLATFORM_FLAG_LOCKED
    const locked = await relay.bus.dispatch(
      { actor: relay.AD1, tenantId: relay.T1, origin: 'remote' },
      'platform.flag.set_relay',
      { tenantId: relay.T1, key: 'F15', value: 'off', reason: 'secret operator reason' },
      { idempotencyKey: relay.ids.next() },
    );
    expect(errCode(locked)).toBe('PLATFORM_FLAG_LOCKED');

    // 30 changes succeed, 31st rate-limited
    for (let i = 0; i < 30; i++) {
      okVal(await relay.bus.dispatch(
        { actor: relay.O1, tenantId: relay.T1, origin: 'remote' },
        'platform.flag.set_relay',
        { tenantId: relay.T1, key: E, value: i % 2 === 0 ? 'off' : 'on', reason: `sensitive-reason-${i}`, ...(i > 0 ? { expectedRevision: i } : {}) },
        { idempotencyKey: relay.ids.next() },
      ));
    }
    const r31 = await relay.bus.dispatch(
      { actor: relay.O1, tenantId: relay.T1, origin: 'remote' },
      'platform.flag.set_relay',
      { tenantId: relay.T1, key: E, value: 'off', reason: 'over limit', expectedRevision: 30 },
      { idempotencyKey: relay.ids.next() },
    );
    expect(errCode(r31)).toBe('RATE_LIMITED');

    // Audit rows recorded for relay changes with actor, capability, resource; logs contain no reasons
    expect(relay.audit.entries.length).toBeGreaterThanOrEqual(31);
    expect(relay.audit.entries.some((a) => a.actor.id === relay.O1.id && a.capability === 'platform.flag.set_relay' && a.resource?.id === E && a.decision === 'allow')).toBe(true);
    expect(relay.logs.exportJsonl()).not.toContain('sensitive-reason');

    // Recovers after 60s
    relay.clock.advance(60_000);
    expect((await relay.bus.dispatch(
      { actor: relay.O1, tenantId: relay.T1, origin: 'remote' },
      'platform.flag.set_relay',
      { tenantId: relay.T1, key: E, value: 'off', reason: 'after cooldown', expectedRevision: 30 },
      { idempotencyKey: relay.ids.next() },
    )).ok).toBe(true);

    await relay.storage.close();
  });

  it('TEST-PS-124-09.T13 meets latency budgets for cached/cold evaluation and 50-key cascade', async () => {
    const relay = createRelayEnv(compiledRegistry);
    const tCold = performance.now();
    await relay.flagPort.isEnabled({ tenantId: relay.T1, module: 'F04.S01.M01', actor: relay.M1, operation: 'auctions.auction.create' });
    const coldMs = performance.now() - tCold;
    expect(coldMs).toBeLessThanOrEqual(50);

    const evalSamples: number[] = [];
    // Sample 50 cached evaluations over full 150-module catalog
    for (let i = 0; i < 50; i++) {
      const t0 = performance.now();
      await relay.flagPort.isEnabled({ tenantId: relay.T1, module: 'F04.S01.M01', actor: relay.M1, operation: 'auctions.auction.create' });
      evalSamples.push(performance.now() - t0);
    }
    evalSamples.sort((a, b) => a - b);
    const evalP95 = evalSamples[Math.floor(evalSamples.length * 0.95)] ?? 0;
    expect(evalP95).toBeLessThanOrEqual(1);

    // Cascade of 50+ keys (M01 with 50 dependents M02..M51) <= 500 ms
    const cascadeMods: CatalogModule[] = [
      mod('F15.S04.M02', []),
      mod('F04.S01.M01', []),
      ...Array.from({ length: 50 }, (_, i) => mod(`F04.S01.M${String(i + 2).padStart(2, '0')}`, ['F04.S01.M01'])),
    ];
    const cascadeBuilt = await buildRegistry({
      features: [
        { id: 'F04', slug: 'auctions', title: 'Auctions' },
        { id: 'F15', slug: 'platform', title: 'Platform' },
      ],
      modules: cascadeMods,
      sourceDigest: DIGEST,
    });
    expect(cascadeBuilt.ok).toBe(true);
    if (!cascadeBuilt.ok) return;
    const cascadeRelay = createRelayEnv(cascadeBuilt.value);
    const tCascade = performance.now();
    const cascadeRes = okVal(await cascadeRelay.bus.dispatch(
      { actor: cascadeRelay.O1, tenantId: cascadeRelay.T1, origin: 'remote' },
      'platform.flag.set_relay',
      { tenantId: cascadeRelay.T1, key: 'F04.S01.M01', value: 'off', cascade: true, reason: '50-key cascade perf test' },
      { idempotencyKey: cascadeRelay.ids.next() },
    ));
    const cascadeMs = performance.now() - tCascade;
    expect((cascadeRes.value as { changed: unknown[] }).changed).toHaveLength(51);
    expect(cascadeMs).toBeLessThan(500);

    await cascadeRelay.storage.close();
    await relay.storage.close();
  });

  it('TEST-PS-124-09.T14 exports CTR-OBS-001 Prometheus counters with no user IDs as labels and keeps vault counters local', async () => {
    const reg = await buildFixtureRegistry();
    const relay = createRelayEnv(reg);
    const { kernel, L1, V1 } = createVaultEnv(reg);

    // Mixed relay outcomes: ok, dependency, locked, conflict, forbidden
    okVal(await relay.bus.dispatch({ actor: relay.O1, tenantId: relay.T1, origin: 'remote' }, 'platform.flag.set_relay', { tenantId: relay.T1, key: B, value: 'off', cascade: true, reason: 'r' }, { idempotencyKey: relay.ids.next() }));
    await relay.bus.dispatch({ actor: relay.O1, tenantId: relay.T1, origin: 'remote' }, 'platform.flag.set_relay', { tenantId: relay.T1, key: A, value: 'on', expectedRevision: 1, reason: 'r' }, { idempotencyKey: relay.ids.next() });
    await relay.bus.dispatch({ actor: relay.O1, tenantId: relay.T1, origin: 'remote' }, 'platform.flag.set_relay', { tenantId: relay.T1, key: 'F15', value: 'off', reason: 'r' }, { idempotencyKey: relay.ids.next() });
    await relay.bus.dispatch({ actor: relay.O1, tenantId: relay.T1, origin: 'remote' }, 'platform.flag.set_relay', { tenantId: relay.T1, key: B, value: 'on', expectedRevision: 0, reason: 'r' }, { idempotencyKey: relay.ids.next() });
    await relay.bus.dispatch({ actor: relay.M1, tenantId: relay.T1, origin: 'remote' }, 'platform.flag.set_relay', { tenantId: relay.T1, key: E, value: 'off', reason: 'r' }, { idempotencyKey: relay.ids.next() });
    await relay.bus.query({ actor: relay.M1, tenantId: relay.T1, origin: 'remote' }, 'platform.flag.evaluate', { scope: 'relay', tenantId: relay.T1 });
    await relay.bus.query({ actor: relay.M1, tenantId: relay.T1, origin: 'remote' }, 'platform.flag.evaluate', { scope: 'relay', tenantId: relay.T1 });

    const rendered = relay.metrics.render();
    expect(rendered).toContain('classrup_platform_flag_changes_total{outcome="ok"}');
    expect(rendered).toContain('classrup_platform_flag_changes_total{outcome="dependency"}');
    expect(rendered).toContain('classrup_platform_flag_changes_total{outcome="locked"}');
    expect(rendered).toContain('classrup_platform_flag_changes_total{outcome="conflict"}');
    expect(rendered).toContain('classrup_platform_flag_changes_total{outcome="forbidden"}');
    expect(rendered).toContain('classrup_platform_flag_cache_total{outcome="miss"}');
    expect(rendered).toContain('classrup_platform_flag_cache_total{outcome="hit"}');
    expect(rendered).toContain('classrup_platform_flag_eval_source_total{outcome="committed"}');
    expect(rendered).toContain('classrup_platform_flag_eval_duration_ms_count');
    expect(rendered).not.toContain(relay.O1.id);
    expect(rendered).not.toContain(relay.M1.id);

    // Vault keeps local counters only and emits no relay telemetry
    okVal(await kernel.cmd('platform.flag.set', { key: E, value: 'off', reason: 'local' }, { actor: L1, tenantId: V1 }));
    okVal(await kernel.ask('platform.flag.evaluate', { scope: 'vault' }, { actor: L1, tenantId: V1 }));
    expect(kernel.metrics.render()).not.toContain('classrup_platform_flag_changes_total');

    await kernel.storage.close();
    await relay.storage.close();
  });

  it('TEST-PS-124-09.T15 exports complete F15.S04.M02 module definition, declared interfaces, and 100% PS-124 requirement traceability', () => {
    expect(flagsModuleDef.id).toBe(FLAGS_MODULE_ID);
    expect(flagCommands.map((c) => c.name)).toEqual([
      'platform.flag.set',
      'platform.flag.set_relay',
      'platform.flag.reset',
      'platform.flag.reset_relay',
    ]);
    expect(flagQueries.map((q) => q.name)).toEqual([
      'platform.flag.evaluate',
      'platform.flag.list',
    ]);
    expect(flagsModuleDef.events.map((e) => e.type)).toEqual(['platform.flag.changed']);
    expect(flagsModuleDef.consumers).toHaveLength(2);

    const here = dirname(fileURLToPath(import.meta.url));
    const specPath = resolve(here, '../../../../../15_Platform/04_configuration/mod_flags/module.spec.yaml');
    const spec = YAML.parse(readFileSync(specPath, 'utf8')) as {
      processes: Record<string, { requirements?: string[]; tests?: string[] }>;
    };
    const testSource = readFileSync(fileURLToPath(import.meta.url), 'utf8');
    const processSections: Array<[string, string]> = [
      ['01', 'domain_schema'],
      ['02', 'validation_rules'],
      ['03', 'workflow_state_machine'],
      ['04', 'commands_queries_events'],
      ['05', 'authorization_capabilities'],
      ['06', 'failure_recovery_idempotency'],
      ['07', 'privacy_retention_abuse'],
      ['08', 'observability_performance'],
      ['09', 'contract_and_acceptance_tests'],
      ['10', 'import_export_backup_rollback'],
    ];
    const testRows = (spec.processes.contract_and_acceptance_tests?.tests ?? []).map((row) =>
      row.split('|').map((c) => c.trim()),
    );
    let totalReqs = 0;
    for (const [pp, key] of processSections) {
      const reqs = spec.processes[key]?.requirements ?? [];
      reqs.forEach((_, idx) => {
        totalReqs++;
        const local = `${pp}.R${String(idx + 1).padStart(2, '0')}`;
        const mapped = testRows
          .filter(([, , cov]) => (cov ?? '').split(',').map((s) => s.trim()).includes(local))
          .map(([tid]) => `TEST-PS-124-09.${tid}`);
        expect(mapped.length, `${local} must map to at least one TEST-PS-124-09.Tnn`).toBeGreaterThan(0);
        expect(mapped.some((id) => testSource.includes(id)), `${local} mapped tests ${mapped.join(', ')} missing from flags.test.ts`).toBe(true);
      });
    }
    expect(totalReqs).toBe(32);
  });

  it('TEST-PS-124-09.T16 produces identical dependency-rule and evaluation results on vault IndexedDB and relay SQLite adapters', async () => {
    const reg = await buildFixtureRegistry();
    const idbStorage = await openIndexedDbStorage({ name: `flags-t16-${Date.now()}`, indexedDB: new IDBFactory(), locks: fakeLocks() });
    const sqliteStorage = openSqliteStorage({ path: join(tmpDir, 't16-relay.db') });

    const runScenario = async (storage: Storage, scope: 'vault' | 'relay') => {
      const clock = createFakeClock(FIXED_TIME);
      const ids = createDeterministicIds({ seed: 303, now: () => clock.now() });
      const tenantId = ids.next();
      const actor: Actor = scope === 'vault'
        ? { kind: 'user', id: 'did:key:z6MkL1', roles: ['member'] }
        : { kind: 'operator', id: 'did:key:z6MkO1', roles: [`operator:tenant:${tenantId}`] };
      const runtime = createFlagRuntime();
      const bus = createBus({
        registry: createRegistry().add(...flagDefinitions),
        storage,
        clock,
        ids,
        authz: { authorize: () => ({ allow: true }) },
        ports: { [FLAG_PORTS.registry]: reg, [FLAG_PORTS.runtime]: runtime },
        origin: scope === 'vault' ? 'vault:test' : 'relay:test',
      });

      const setName = scope === 'vault' ? 'platform.flag.set' : 'platform.flag.set_relay';
      const base = scope === 'vault' ? {} : { tenantId };
      const r1 = await bus.dispatch({ actor, tenantId }, setName, { ...base, key: B, value: 'off', reason: 'no cascade' }, { idempotencyKey: ids.next() });
      const r2 = okVal(await bus.dispatch({ actor, tenantId }, setName, { ...base, key: B, value: 'off', cascade: true, reason: 'cascade' }, { idempotencyKey: ids.next() }));
      const r3 = await bus.dispatch({ actor, tenantId }, setName, { ...base, key: A, value: 'on', expectedRevision: 1, reason: 'dep off' }, { idempotencyKey: ids.next() });
      const ev = okVal(await bus.query({ actor, tenantId }, 'platform.flag.evaluate', { scope, ...(scope === 'relay' ? { tenantId } : {}) }));

      return {
        err1: errCode(r1),
        changed2: (r2.value as { changed: Array<{ key: string; value: string }> }).changed.map((c) => `${c.key}:${c.value}`),
        err3: errCode(r3),
        values: (ev.value as { values: Record<string, string> }).values,
      };
    };

    const idbResult = await runScenario(idbStorage, 'vault');
    const sqliteResult = await runScenario(sqliteStorage, 'relay');
    expect(idbResult).toEqual(sqliteResult);

    await idbStorage.close();
    await sqliteStorage.close();
  });

  it('TEST-PS-124-09.T17 provides accessible dependency summaries, values, and reasons in platform.flag.list', async () => {
    const reg = await buildFixtureRegistry();
    const { kernel, L1, V1 } = createVaultEnv(reg);

    okVal(await kernel.cmd('platform.flag.set', { key: B, value: 'off', cascade: true, reason: 'paused by user' }, { actor: L1, tenantId: V1 }));
    const listed = okVal(await kernel.ask('platform.flag.list', { scope: 'vault', limit: 200 }, { actor: L1, tenantId: V1 })).value as {
      items: Array<{ key: string; value: string; effective: string; blockedBy?: string[]; reason?: string }>;
    };
    const itemA = listed.items.find((i) => i.key === A);
    const itemB = listed.items.find((i) => i.key === B);
    expect(itemA?.effective).toBe('off');
    expect(itemA?.blockedBy).toEqual([B]);
    expect(itemB?.reason).toBe('paused by user');

    await kernel.storage.close();
  });

  it('TEST-PS-124-09.T18 round-trips vault export/import, exports relay config, tolerates additive v1 fields, and migrates constant tenantId', async () => {
    const reg = await buildFixtureRegistry();
    const v1Env = createVaultEnv(reg);
    const v2Env = createVaultEnv(reg);

    // Populate vault V1 with valid settings
    okVal(await v1Env.kernel.cmd('platform.flag.set', { key: B, value: 'off', cascade: true, reason: 'v1 off' }, { actor: v1Env.L1, tenantId: v1Env.V1 }));

    const exportV1 = createFlagExportSectionPort({ storage: v1Env.kernel.storage, registry: reg, clock: v1Env.clock });
    const exportedLines: Array<{ schema: string; record: unknown }> = [];
    for await (const line of exportV1.lines({ tenantId: v1Env.V1 }, { includeMedia: false, ownerDid: v1Env.L1.id })) {
      exportedLines.push(line);
    }
    expect(exportedLines).toHaveLength(3); // A, D, B

    // Import into fresh vault V2 (plus an unknown key, a FUTURE module on, and an FLG-2 violation G=off while H=on)
    const exportV2 = createFlagExportSectionPort({ storage: v2Env.kernel.storage, registry: reg, clock: v2Env.clock });
    const importInput = [
      ...exportedLines,
      { schema: FLAG_SETTING_SCHEMA_ID, record: { ...(exportedLines[0]!.record as object), id: v2Env.ids.next(), key: E, value: 'off', extraAdditiveField: 'ignored-by-v1-reader' } },
      { schema: FLAG_SETTING_SCHEMA_ID, record: { ...(exportedLines[0]!.record as object), id: v2Env.ids.next(), key: 'F99.S01.M01', value: 'on' } },
      { schema: FLAG_SETTING_SCHEMA_ID, record: { ...(exportedLines[0]!.record as object), id: v2Env.ids.next(), key: F_FUTURE, value: 'on' } },
      { schema: FLAG_SETTING_SCHEMA_ID, record: { ...(exportedLines[0]!.record as object), id: v2Env.ids.next(), key: G, value: 'off' } },
      { schema: FLAG_SETTING_SCHEMA_ID, record: { ...(exportedLines[0]!.record as object), id: v2Env.ids.next(), key: H, value: 'on' } },
    ];
    async function* iter(items: typeof importInput) {
      for (const it2 of items) yield it2;
    }

    // Dry run writes nothing (A, D, B + additive E + H=on = 5 valid, F99 + FUTURE + G(FLG-2) = 3 skipped)
    const dry = await exportV2.importLines(iter(importInput), { dryRun: true, ownerDid: v2Env.L1.id, tenantId: v2Env.V2 });
    expect(dry.imported).toBe(5);
    expect(dry.skippedInvalid.length).toBe(3);
    expect(dry.skippedInvalid).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: G, reason: 'PLATFORM_FLAG_DEPENDENCY' }),
      ]),
    );
    expect(await exportV2.count({ tenantId: v2Env.V2 })).toBe(0);

    // Mixed beta + off import [D=off, A=beta([operator]), B=beta([operator])] (A->B, D->B) succeeds with 0 skipped
    const v3Env = createVaultEnv(reg);
    const exportV3 = createFlagExportSectionPort({ storage: v3Env.kernel.storage, registry: reg, clock: v3Env.clock });
    const mixedInput = [
      { schema: FLAG_SETTING_SCHEMA_ID, record: { ...(exportedLines[0]!.record as object), id: v3Env.ids.next(), key: D, value: 'off' } },
      { schema: FLAG_SETTING_SCHEMA_ID, record: { ...(exportedLines[0]!.record as object), id: v3Env.ids.next(), key: A, value: 'beta', betaRoles: ['operator'] } },
      { schema: FLAG_SETTING_SCHEMA_ID, record: { ...(exportedLines[0]!.record as object), id: v3Env.ids.next(), key: B, value: 'beta', betaRoles: ['operator'] } },
    ];
    const mixedRes = await exportV3.importLines(iter(mixedInput), { dryRun: false, ownerDid: v3Env.L1.id, tenantId: v3Env.V2 });
    expect(mixedRes).toEqual({ imported: 3, skippedIdentical: 0, skippedInvalid: [], conflicts: [] });
    await v3Env.kernel.storage.close();

    // Commit replaces tenantId with V2's vaultId
    const committed = await exportV2.importLines(iter(exportedLines), { dryRun: false, ownerDid: v2Env.L1.id, tenantId: v2Env.V2 });
    expect(committed.imported).toBe(3);
    const v2Rows: FlagSetting[] = [];
    for await (const l of exportV2.lines({ tenantId: v2Env.V2 }, { includeMedia: false, ownerDid: v2Env.L1.id })) {
      v2Rows.push(l.record);
    }
    expect(v2Rows.every((r) => r.tenantId === v2Env.V2)).toBe(true);

    // Relay export & rollback compatibility (unknown key row preserved in storage, evaluates off)
    const relay = createRelayEnv(reg);
    okVal(await relay.bus.dispatch(
      { actor: relay.O1, tenantId: relay.T1, origin: 'remote' },
      'platform.flag.set_relay',
      { tenantId: relay.T1, key: E, value: 'off', reason: 'relay export test' },
      { idempotencyKey: relay.ids.next() },
    ));
    const relayExported = await exportRelayFlags(relay.storage, relay.T1);
    expect(relayExported.map((r) => r.key)).toEqual([E]);

    // Rollback compatibility: future row with additive field + unknown key in storage evaluates off without error
    await relay.storage.transaction((tx) => {
      tx.records.put({
        tenant: relay.T1,
        type: flagSettingRepo.type,
        id: flagSettingRecordId('relay', 'F98.S01.M01'),
        data: {
          id: relay.ids.next(),
          scope: 'relay',
          tenantId: relay.T1,
          key: 'F98.S01.M01',
          value: 'on',
          changedBy: relay.O1.id,
          revision: 1,
          createdAt: FIXED_TIME,
          updatedAt: FIXED_TIME,
          futureMetadata: { rollout: 50 },
        },
        idx: ['relay', 'F98.S01.M01', 'relay\u0001F98.S01.M01', null],
        expectedRevision: 0,
        now: relay.clock.now(),
      });
      return { ok: true, value: undefined };
    });
    relay.runtime.invalidate('relay', relay.T1);
    const evUnknown = okVal(await relay.bus.query({ actor: relay.M1, tenantId: relay.T1, origin: 'remote' }, 'platform.flag.evaluate', { scope: 'relay', tenantId: relay.T1, keys: ['F98.S01.M01'] })).value as { values: Record<string, string> };
    expect(evUnknown.values['F98.S01.M01']).toBe('off');

    // One-time constant tenantId migration: (storage, oldTenantId, vaultId, nowMs)
    const migratedVaultId = v1Env.ids.next();
    const movedCount = await migrateVaultConstantTenantId(v1Env.kernel.storage, v1Env.V1, migratedVaultId, v1Env.clock.now());
    expect(movedCount).toBe(3);
    const oldRowsAfter = await v1Env.kernel.storage.read((tx) =>
      tx.records.query<FlagSetting>({ tenant: v1Env.V1, type: flagSettingRepo.type, filters: [], orderSlot: 0, dir: 'asc', limit: 50 }),
    );
    const oldMirrorAfter = await v1Env.kernel.storage.read((tx) =>
      tx.records.get(v1Env.V1, flagMirrorRepo.type, flagMirrorRecordId('vault')),
    );
    const migratedRows = await v1Env.kernel.storage.read((tx) =>
      tx.records.query<FlagSetting>({ tenant: migratedVaultId, type: flagSettingRepo.type, filters: [], orderSlot: 0, dir: 'asc', limit: 50 }),
    );
    const migratedMirror = await v1Env.kernel.storage.read((tx) =>
      tx.records.get(migratedVaultId, flagMirrorRepo.type, flagMirrorRecordId('vault')),
    );
    expect(oldRowsAfter).toEqual([]);
    expect(oldMirrorAfter).toBeUndefined();
    expect(migratedRows).toHaveLength(3);
    expect(migratedRows.every((r) => r.tenantId === migratedVaultId && r.data.tenantId === migratedVaultId)).toBe(true);
    expect(migratedMirror).toBeDefined();

    await v1Env.kernel.storage.close();
    await v2Env.kernel.storage.close();
    await relay.storage.close();
  });

  it('TEST-PS-124-09.T19 enforces tenant-scoped operator authorization on platform.flag.reset_relay and rejects relay scope on vault reset', async () => {
    const reg = await buildFixtureRegistry();
    const relay = createRelayEnv(reg);
    const { kernel, L1, V1 } = createVaultEnv(reg);

    // O1 turns E off on T1
    okVal(await relay.bus.dispatch(
      { actor: relay.O1, tenantId: relay.T1, origin: 'remote' },
      'platform.flag.set_relay',
      { tenantId: relay.T1, key: E, value: 'off', reason: 'disable E' },
      { idempotencyKey: relay.ids.next() },
    ));

    // M1 and O2 cannot reset T1's flag
    expect(errCode(await relay.bus.dispatch(
      { actor: relay.M1, tenantId: relay.T1, origin: 'remote' },
      'platform.flag.reset_relay',
      { tenantId: relay.T1, key: E, expectedRevision: 1, reason: 'm1 reset' },
      { idempotencyKey: relay.ids.next() },
    ))).toBe('FORBIDDEN');

    expect(errCode(await relay.bus.dispatch(
      { actor: relay.O2, tenantId: relay.T1, origin: 'remote' },
      'platform.flag.reset_relay',
      { tenantId: relay.T1, key: E, expectedRevision: 1, reason: 'o2 reset' },
      { idempotencyKey: relay.ids.next() },
    ))).toBe('FORBIDDEN');

    // Module stays off
    expect(await relay.flagPort.isEnabled({ tenantId: relay.T1, module: E, actor: relay.M1, operation: 'x' })).toBe(false);

    // O1 succeeds with one audit row
    const auditBefore = relay.audit.entries.length;
    okVal(await relay.bus.dispatch(
      { actor: relay.O1, tenantId: relay.T1, origin: 'remote' },
      'platform.flag.reset_relay',
      { tenantId: relay.T1, key: E, expectedRevision: 1, reason: 'o1 reset' },
      { idempotencyKey: relay.ids.next() },
    ));
    expect(relay.audit.entries.length - auditBefore).toBe(1);
    expect(await relay.flagPort.isEnabled({ tenantId: relay.T1, module: E, actor: relay.M1, operation: 'x' })).toBe(true);

    // Vault reset refuses relay scope
    expect(errCode(await kernel.cmd('platform.flag.reset', { key: E, scope: 'relay', expectedRevision: 0 }, { actor: L1, tenantId: V1 }))).toBe('VALIDATION_FAILED');

    await kernel.storage.close();
    await relay.storage.close();
  });

  it('TEST-PS-124-09.T20 isolates vault IndexedDB rows per vaultId (P3) and relay SQLite rows (P0)', async () => {
    const reg = await buildFixtureRegistry();
    const factory = new IDBFactory();
    const locks = fakeLocks();
    const idb1 = await openIndexedDbStorage({ name: `v1-${Date.now()}`, indexedDB: factory, locks });
    const idb2 = await openIndexedDbStorage({ name: `v2-${Date.now()}`, indexedDB: factory, locks });
    const sqlite = openSqliteStorage({ path: join(tmpDir, 't20-relay.db') });

    const clock = createFakeClock(FIXED_TIME);
    const ids = createDeterministicIds({ seed: 808, now: () => clock.now() });
    const V1 = ids.next();
    const V2 = ids.next();
    const T1 = ids.next();
    const L1: Actor = { kind: 'user', id: 'did:key:z6MkL1', roles: ['member'] };
    const O1: Actor = { kind: 'operator', id: 'did:key:z6MkO1', roles: [`operator:tenant:${T1}`] };

    const b1 = createBus({ registry: createRegistry().add(...flagDefinitions), storage: idb1, clock, ids, authz: { authorize: () => ({ allow: true }) }, ports: { [FLAG_PORTS.registry]: reg }, origin: 'vault:v1' });
    const b2 = createBus({ registry: createRegistry().add(...flagDefinitions), storage: idb2, clock, ids, authz: { authorize: () => ({ allow: true }) }, ports: { [FLAG_PORTS.registry]: reg }, origin: 'vault:v2' });
    const br = createBus({ registry: createRegistry().add(...flagDefinitions), storage: sqlite, clock, ids, authz: { authorize: () => ({ allow: true }) }, ports: { [FLAG_PORTS.registry]: reg }, origin: 'relay:r1' });

    okVal(await b1.dispatch({ actor: L1, tenantId: V1 }, 'platform.flag.set', { key: E, value: 'off', reason: 'v1 off' }, { idempotencyKey: ids.next() }));
    okVal(await b2.dispatch({ actor: L1, tenantId: V2 }, 'platform.flag.set', { key: J, value: 'off', reason: 'v2 off' }, { idempotencyKey: ids.next() }));
    okVal(await br.dispatch({ actor: O1, tenantId: T1, origin: 'remote' }, 'platform.flag.set_relay', { tenantId: T1, key: E, value: 'on', reason: 't1 on' }, { idempotencyKey: ids.next() }));

    const rows1 = await idb1.read((tx) => tx.records.query<FlagSetting>({ tenant: V1, type: flagSettingRepo.type, filters: [], orderSlot: 0, dir: 'asc', limit: 50 }));
    const rows2 = await idb2.read((tx) => tx.records.query<FlagSetting>({ tenant: V2, type: flagSettingRepo.type, filters: [], orderSlot: 0, dir: 'asc', limit: 50 }));
    const relayRows = await sqlite.read((tx) => tx.records.query<FlagSetting>({ tenant: T1, type: flagSettingRepo.type, filters: [], orderSlot: 0, dir: 'asc', limit: 50 }));

    expect(rows1.map((r) => [r.tenantId, r.data.key, r.data.scope])).toEqual([[V1, E, 'vault']]);
    expect(rows2.map((r) => [r.tenantId, r.data.key, r.data.scope])).toEqual([[V2, J, 'vault']]);
    expect(relayRows.map((r) => [r.tenantId, r.data.key, r.data.scope])).toEqual([[T1, E, 'relay']]);
    expect(relayRows.some((r) => r.data.scope === 'vault')).toBe(false);

    // Classifications: vault P3, relay P0
    expect(Object.values(VAULT_FLAG_SETTING_CLASSIFICATION.fields).every((f) => f.class === 'P3')).toBe(true);
    expect(Object.values(RELAY_FLAG_SETTING_CLASSIFICATION.fields).every((f) => f.class === 'P0')).toBe(true);

    await idb1.close();
    await idb2.close();
    await sqlite.close();
  });

  it('TEST-PS-124-09.T21 integrates ExportSectionPort, DeletionPort, RetentionPurgePort, and privacy.deletion.completed', async () => {
    const reg = await buildFixtureRegistry();
    const { kernel, L1, V1 } = createVaultEnv(reg);
    const runtime = createFlagRuntime();
    const k2 = createTestKernel({
      start: FIXED_TIME,
      definitions: [...flagDefinitions],
      ports: { [FLAG_PORTS.registry]: reg, [FLAG_PORTS.runtime]: runtime },
    });

    okVal(await k2.cmd('platform.flag.set', { key: E, value: 'off', reason: 'export and delete' }, { actor: L1, tenantId: V1 }));

    const exportPort = createFlagExportSectionPort({ storage: k2.storage, registry: reg, runtime, clock: k2.clock });
    const deletionPort = createFlagDeletionPort({ storage: k2.storage, runtime });
    const retentionPort = createFlagRetentionPurgePort();

    // 1. ExportSectionPort
    const sec = exportPort.section();
    expect(sec.name).toBe('platform.flags');
    expect(sec.schemas).toEqual([FLAG_SETTING_SCHEMA_ID]);
    expect(sec.classifications[FLAG_SETTING_SCHEMA_ID]).toEqual(VAULT_FLAG_SETTING_CLASSIFICATION);
    expect(await exportPort.count({ tenantId: V1 })).toBe(1);

    // 2. RetentionPurgePort purges nothing early
    expect(retentionPort.kinds()).toEqual([{ kind: 'platform.flag_setting', class: 'RET-STANDARD', anchorField: 'deletedAt' }]);
    expect(await retentionPort.purge({ kind: 'platform.flag_setting', olderThan: FIXED_TIME })).toEqual({ purged: 0, rolledUp: 0, skippedHeld: 0 });
    expect(await retentionPort.purgeSubject({ subject: { kind: 'author', ref: L1.id } })).toEqual({ purged: 0, sealed: 0 });

    // 3. DeletionPort plan & execute
    const reqId = k2.ids.next();
    const plan = await deletionPort.plan({ requestId: reqId, did: L1.id, keepEvidence: true });
    expect(plan.moduleId).toBe(FLAGS_MODULE_ID);
    expect(plan.willPseudonymize).toEqual([]);
    expect(await deletionPort.pseudonymize({ requestId: reqId, tenantId: V1, pseudonym: 'del-123' })).toEqual({ count: 0 });

    const delOut = await deletionPort.execute({ requestId: reqId, tenantId: V1, step: 'purge' });
    expect(delOut).toEqual({ done: true, counts: { deleted: 2 } }); // setting row + mirror row

    // 4. privacy.deletion.completed event confirms zero rows remain
    await k2.storage.transaction((tx) => {
      tx.outbox.append({
        eventId: k2.ids.next(),
        type: 'privacy.deletion.completed',
        version: 1,
        tenantId: V1,
        aggregate: { type: 'deletion', id: reqId },
        revision: 1,
        actor: { kind: 'system', id: 'privacy' },
        occurredAt: k2.clock.iso(),
        correlationId: k2.ids.next(),
        causationId: reqId,
        privacy: 'P1',
        payload: { requestId: reqId },
        provenance: { origin: 'vault:test', sig: null },
      });
      return { ok: true, value: undefined };
    });
    await k2.drainOutbox();

    const remainingSettings = await k2.storage.read((tx) =>
      tx.records.query({ tenant: V1, type: flagSettingRepo.type, filters: [], orderSlot: 0, dir: 'asc', limit: 50 }),
    );
    const remainingMirror = await k2.storage.read((tx) => tx.records.get(V1, flagMirrorRepo.type, flagMirrorRecordId('vault')));
    expect(remainingSettings).toEqual([]);
    expect(remainingMirror).toBeUndefined();

    await kernel.storage.close();
    await k2.storage.close();
  });

  it('Audit regression (Finding 1): stepping clock across expiresAt on failing storage never promotes empty settings to committed', async () => {
    const reg = await buildFixtureRegistry();
    const baseStorage = createStorage(createMemoryDriver());
    const runtime = createFlagRuntime();
    let tick = Date.parse(FIXED_TIME);
    const steppingClock = {
      now: () => tick,
      iso: () => new Date(tick).toISOString(),
    };
    const ids = createDeterministicIds({ seed: 901, now: () => tick });
    const T1 = ids.next();
    const M1: Actor = { kind: 'user', id: 'did:key:z6MkM1', roles: ['member'] };
    let failReads = true;
    const flakyStorage: Storage = {
      ...baseStorage,
      read: (fn) => (failReads ? Promise.reject(new Error('storage offline')) : baseStorage.read(fn)),
    };
    const metrics = createMetricsRegistry();
    const relayPort = createFeatureFlagPort({
      storage: flakyStorage,
      scope: 'relay',
      clock: steppingClock,
      registry: reg,
      runtime,
      metrics,
    });
    const vaultPort = createFeatureFlagPort({
      storage: flakyStorage,
      scope: 'vault',
      clock: steppingClock,
      registry: reg,
      runtime: createFlagRuntime(),
      metrics,
    });

    // Initial failing read caches fail_closed until t0 + FLAG_FAIL_RETRY_MS
    await expect(relayPort.isEnabled({ tenantId: T1, module: E, actor: M1, operation: 'op' })).rejects.toMatchObject({
      error: { code: 'DEPENDENCY_UNAVAILABLE' },
    });
    expect(await vaultPort.isEnabled({ tenantId: T1, module: E, actor: M1, operation: 'op' })).toBe(false);

    // Step clock across expiresAt between cache check and evaluation (t0 + 1000 -> t0 + FLAG_FAIL_RETRY_MS + 1000)
    let callIdx = 0;
    const baseNow = tick;
    steppingClock.now = () => {
      callIdx++;
      return callIdx === 1 ? baseNow + 1000 : baseNow + FLAG_FAIL_RETRY_MS + 1000;
    };

    // Must remain fail-closed without re-entering evaluateWithRuntime with fake empty settings
    await expect(relayPort.isEnabled({ tenantId: T1, module: E, actor: M1, operation: 'op' })).rejects.toMatchObject({
      error: { code: 'DEPENDENCY_UNAVAILABLE' },
    });
    expect(await vaultPort.isEnabled({ tenantId: T1, module: E, actor: M1, operation: 'op' })).toBe(false);
    expect(metrics.render()).not.toContain('classrup_platform_flag_eval_source_total{source="committed"}');

    failReads = false;
    await baseStorage.close();
  });

  it('Audit regression (Finding 3): rejects setting core F15 and F16 keys to beta with PLATFORM_FLAG_LOCKED', async () => {
    const built = await buildRegistry({
      features: [
        { id: 'F15', slug: 'platform', title: 'Platform' },
        { id: 'F16', slug: 'security', title: 'Security' },
      ],
      modules: [
        mod('F15.S01.M03', [], 'MVP'),
        mod('F16.S03.M03', [], 'MVP'),
      ],
      sourceDigest: DIGEST,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const reg = built.value;
    const { kernel, L1, V1 } = createVaultEnv(reg);

    for (const key of ['F15', 'F16', 'F15.S01.M03', 'F16.S03.M03']) {
      expect(
        errCode(
          await kernel.cmd(
            'platform.flag.set',
            { key, value: 'beta', betaRoles: ['operator'], reason: 'try beta on core' },
            { actor: L1, tenantId: V1 },
          ),
        ),
      ).toBe('PLATFORM_FLAG_LOCKED');
    }

    await kernel.storage.close();
  });

  it('Audit regression (Finding 4): rejects bare operator role, cross-tenant operator, and remote/relay vault queries', async () => {
    const reg = await buildFixtureRegistry();
    const clock = createFakeClock(FIXED_TIME);
    const ids = createDeterministicIds({ seed: 904, now: () => clock.now() });
    const T1 = ids.next();
    const T2 = ids.next();
    const storage = createStorage(createMemoryDriver());

    // Bus WITHOUT RelayRolePort: must require 'admin' or 'operator:tenant:<tenantId>', never bare 'operator'
    const noRolePortBus = createBus({
      registry: createRegistry().add(...flagDefinitions),
      storage,
      clock,
      ids,
      authz: { authorize: () => ({ allow: true }) },
      ports: {
        [FLAG_PORTS.registry]: reg,
        [FLAG_PORTS.tenants]: { exists: (id) => id === T1 || id === T2 } satisfies TenantDirectoryPort,
      },
      origin: 'relay:test',
    });

    const bareOp: Actor = { kind: 'operator', id: 'did:key:z6MkBareOp', roles: ['operator'] };
    const crossTenantOp: Actor = { kind: 'operator', id: 'did:key:z6MkOpT2', roles: [`operator:tenant:${T2}`] };
    const t1Op: Actor = { kind: 'operator', id: 'did:key:z6MkOpT1', roles: [`operator:tenant:${T1}`] };

    expect(errCode(await noRolePortBus.dispatch(
      { actor: bareOp, tenantId: T1, origin: 'remote' },
      'platform.flag.set_relay',
      { tenantId: T1, key: E, value: 'off', reason: 'bare op denied' },
      { idempotencyKey: ids.next() },
    ))).toBe('FORBIDDEN');

    expect(errCode(await noRolePortBus.dispatch(
      { actor: crossTenantOp, tenantId: T1, origin: 'remote' },
      'platform.flag.set_relay',
      { tenantId: T1, key: E, value: 'off', reason: 'cross-tenant denied' },
      { idempotencyKey: ids.next() },
    ))).toBe('FORBIDDEN');

    okVal(await noRolePortBus.dispatch(
      { actor: t1Op, tenantId: T1, origin: 'remote' },
      'platform.flag.set_relay',
      { tenantId: T1, key: E, value: 'off', reason: 'scoped op allowed' },
      { idempotencyKey: ids.next() },
    ));

    expect(errCode(await noRolePortBus.dispatch(
      { actor: bareOp, tenantId: T1, origin: 'remote' },
      'platform.flag.reset_relay',
      { tenantId: T1, key: E, expectedRevision: 1, reason: 'bare op reset denied' },
      { idempotencyKey: ids.next() },
    ))).toBe('FORBIDDEN');

    // Relay-configured bus (tenants present, no vaultOwner) rejects scope: 'vault' queries
    const userActor: Actor = { kind: 'user', id: 'did:key:z6MkUser', roles: ['member'] };
    expect(errCode(await noRolePortBus.query(
      { actor: userActor, tenantId: T1, origin: 'remote' },
      'platform.flag.evaluate',
      { scope: 'vault' },
    ))).toBe('FORBIDDEN');
    expect(errCode(await noRolePortBus.query(
      { actor: userActor, tenantId: T1, origin: 'remote' },
      'platform.flag.list',
      { scope: 'vault' },
    ))).toBe('FORBIDDEN');

    // Even without relay ports, an operator actor cannot query scope: 'vault'
    const relay = createRelayEnv(reg);
    expect(errCode(await relay.bus.query(
      { actor: relay.O1, tenantId: relay.T1, origin: 'local' },
      'platform.flag.evaluate',
      { scope: 'vault' },
    ))).toBe('FORBIDDEN');
    expect(errCode(await relay.bus.query(
      { actor: relay.M1, tenantId: relay.T1, origin: 'remote' },
      'platform.flag.list',
      { scope: 'vault' },
    ))).toBe('FORBIDDEN');

    await storage.close();
    await relay.storage.close();
  });

  it('Audit regression (Finding 6): malformed mirror rows fail closed cleanly without throwing', async () => {
    const reg = await buildFixtureRegistry();
    expect(reconstructSettingsFromMirror(null, reg)).toBeUndefined();
    expect(reconstructSettingsFromMirror({ effective: null }, reg)).toBeUndefined();
    expect(reconstructSettingsFromMirror({ scope: 'vault', tenantId: 'v1', revision: 1, effective: { [E]: 'bogus' } }, reg)).toBeUndefined();

    const baseStorage = createStorage(createMemoryDriver());
    const clock = createFakeClock(FIXED_TIME);
    const ids = createDeterministicIds({ seed: 906, now: () => clock.now() });
    const V1 = ids.next();
    const L1: Actor = { kind: 'user', id: 'did:key:z6MkL1', roles: ['member'] };

    // Storage where querying FlagSetting throws, while reading mirror returns a corrupt shape
    const corruptMirrorStorage: Storage = {
      ...baseStorage,
      read: (fn) =>
        baseStorage.read((tx) =>
          fn({
            ...tx,
            records: {
              ...tx.records,
              query: () => {
                throw new Error('corrupt settings table');
              },
              get: (() => ({
                tenantId: V1,
                type: flagMirrorRepo.type,
                id: flagMirrorRecordId('vault'),
                revision: 1,
                createdAt: clock.iso(),
                updatedAt: clock.iso(),
                data: { effective: null, corrupted: true },
              })) as unknown as typeof tx.records.get,
            },
          }),
        ),
    };

    const port = createFeatureFlagPort({
      storage: corruptMirrorStorage,
      scope: 'vault',
      clock,
      registry: reg,
      runtime: createFlagRuntime(),
    });
    // Does not throw and fails closed on non-core module E
    expect(await port.isEnabled({ tenantId: V1, module: E, actor: L1, operation: 'op' })).toBe(false);
    await baseStorage.close();
  });

  it('Audit regression (Finding 7): rolled-back transaction does not poison in-memory lastCommitted', async () => {
    const reg = await buildFixtureRegistry();
    const realStorage = createStorage(createMemoryDriver());
    let failNextCommit = false;
    const baseStorage: Storage = {
      ...realStorage,
      transaction: ((fn: (tx: Parameters<Parameters<Storage['transaction']>[0]>[0]) => unknown) =>
        realStorage.transaction(async (tx) => {
          const res = await fn(tx);
          if (failNextCommit) {
            failNextCommit = false;
            return { ok: false, error: appError('DEPENDENCY_UNAVAILABLE') };
          }
          return res as Result<unknown, AppError>;
        })) as Storage['transaction'],
    };
    const clock = createFakeClock(FIXED_TIME);
    const ids = createDeterministicIds({ seed: 907, now: () => clock.now() });
    const V1 = ids.next();
    const L1: Actor = { kind: 'user', id: 'did:key:z6MkL1', roles: ['member'] };
    const runtime = createFlagRuntime();
    const bus = createBus({
      registry: createRegistry().add(...flagDefinitions),
      storage: baseStorage,
      clock,
      ids,
      authz: { authorize: () => ({ allow: true }) },
      ports: {
        [FLAG_PORTS.registry]: reg,
        [FLAG_PORTS.runtime]: runtime,
        [FLAG_PORTS.vaultOwner]: { isOwner: ({ actor }) => actorKey(actor) === L1.id } satisfies VaultOwnerPort,
      },
      origin: 'vault:test',
    });

    // Commit E = off first, and read via flagPort so lastCommitted records { E: off }
    okVal(await bus.dispatch({ actor: L1, tenantId: V1 }, 'platform.flag.set', { key: E, value: 'off', reason: 'committed off' }, { idempotencyKey: ids.next() }));
    let failReads = false;
    const flakyStorage: Storage = {
      ...baseStorage,
      read: (fn) => (failReads ? Promise.reject(new Error('storage offline')) : baseStorage.read(fn)),
    };
    const flagPort = createFeatureFlagPort({ storage: flakyStorage, scope: 'vault', clock, registry: reg, runtime });
    expect(await flagPort.isEnabled({ tenantId: V1, module: J, actor: L1, operation: 'op' })).toBe(true);

    // Attempt J = off where handler runs inside tx and transaction rolls back after handler completes
    failNextCommit = true;
    expect(errCode(
      await bus.dispatch({ actor: L1, tenantId: V1 }, 'platform.flag.set', { key: J, value: 'off', reason: 'should rollback' }, { idempotencyKey: ids.next() }),
    )).toBe('DEPENDENCY_UNAVAILABLE');

    // Force storage read failure: lastCommitted must still reflect committed { E: off } ONLY, not rolled-back { J: off }
    failReads = true;
    expect(await flagPort.isEnabled({ tenantId: V1, module: E, actor: L1, operation: 'op' })).toBe(false);
    expect(await flagPort.isEnabled({ tenantId: V1, module: J, actor: L1, operation: 'op' })).toBe(true);

    failReads = false;
    await realStorage.close();
  });

  it('Audit regression (Finding 8): checks targetGate directly against beta dependency and paginates migration >200 rows', async () => {
    const reg = await buildFixtureRegistry();
    const { kernel, L1, V1 } = createVaultEnv(reg);

    // Set F04 to beta(['operator']) -> B is beta(['operator']), then set A explicitly to 'on' must fail FLG-2
    okVal(await kernel.cmd('platform.flag.set', { key: 'F04', value: 'beta', betaRoles: ['operator'], reason: 'feature beta' }, { actor: L1, tenantId: V1 }));
    expect(errCode(await kernel.cmd(
      'platform.flag.set',
      { key: A, value: 'on', reason: 'cannot store module on when dep B is beta' },
      { actor: L1, tenantId: V1 },
    ))).toBe('PLATFORM_FLAG_DEPENDENCY');

    // Migration pagination: >200 rows under oldTenantId must all migrate to newVaultId
    const oldTenantId = 'legacy-vault-constant';
    const newVaultId = kernel.ids.next();
    await kernel.storage.transaction((tx) => {
      for (let i = 0; i < 250; i++) {
        const key = `F90.S01.M${String(i).padStart(3, '0')}`;
        tx.records.put({
          tenant: oldTenantId,
          type: flagSettingRepo.type,
          id: flagSettingRecordId('vault', key),
          data: {
            id: kernel.ids.next(),
            scope: 'vault',
            tenantId: oldTenantId,
            key,
            value: 'off',
            changedBy: L1.id,
            revision: 1,
            createdAt: FIXED_TIME,
            updatedAt: FIXED_TIME,
          },
          idx: ['vault', key, `vault\u0001${key}`, null],
          expectedRevision: 0,
          now: kernel.clock.now(),
        });
      }
      tx.records.put({
        tenant: oldTenantId,
        type: flagMirrorRepo.type,
        id: flagMirrorRecordId('vault'),
        data: { scope: 'vault', tenantId: oldTenantId, revision: 1, effective: {} },
        idx: ['vault', oldTenantId, null, null],
        expectedRevision: 0,
        now: kernel.clock.now(),
      });
      return { ok: true, value: undefined };
    });

    const migrated = await migrateVaultConstantTenantId(kernel.storage, oldTenantId, newVaultId, kernel.clock.now());
    expect(migrated).toBe(250);
    const oldRemaining = await kernel.storage.read((tx) =>
      tx.records.query<FlagSetting>({ tenant: oldTenantId, type: flagSettingRepo.type, filters: [], orderSlot: 0, dir: 'asc', limit: 300 }),
    );
    const oldMirror = await kernel.storage.read((tx) =>
      tx.records.get(oldTenantId, flagMirrorRepo.type, flagMirrorRecordId('vault')),
    );
    const newRows = await kernel.storage.read((tx) =>
      tx.records.query<FlagSetting>({ tenant: newVaultId, type: flagSettingRepo.type, filters: [], orderSlot: 0, dir: 'asc', limit: 300 }),
    );
    const newMirror = await kernel.storage.read((tx) =>
      tx.records.get(newVaultId, flagMirrorRepo.type, flagMirrorRecordId('vault')),
    );
    expect(oldRemaining).toEqual([]);
    expect(oldMirror).toBeUndefined();
    expect(newRows).toHaveLength(250);
    expect(newRows.every((r) => r.tenantId === newVaultId && r.data.tenantId === newVaultId)).toBe(true);
    expect(newMirror).toBeDefined();

    await kernel.storage.close();
  });
});
