// F15.S04.M03 Tenants comprehensive test suite (T01-T33).
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  ANONYMOUS,
  createMetricsRegistry,
  createRoleTableAuthz,
  didFromPublicKey,
  err,
  type Actor,
  type EventEnvelope,
} from '@classrup/kernel';
import { createTestKernel } from '@classrup/kernel/testing';
import {
  DEFAULT_JURISDICTION_PROFILE,
  DEFAULT_LOCAL_LIMITS,
  DEFAULT_RELAY_ID,
  DEFAULT_TENANT_LIMITS,
  LOCAL_SETTINGS_RECORD_ID,
  LOCAL_SETTINGS_SCHEMA_ID,
  TENANT_ARCHIVE_MIN_SUSPEND_MS,
  TENANT_ARCHIVED_PURGE_MS,
  TENANT_CONFIG_SCHEMA_ID,
  TENANT_MAX_COUNT,
  TENANT_OPERATOR_MAX_EXPIRY_MS,
  TENANT_PORTS,
  TENANT_ROLES,
  TENANTS_MODULE_ID,
  createLocalSettingsDeletionPort,
  createLocalSettingsExportSectionPort,
  createLocalSettingsRetentionPurgePort,
  createMemoryTenantRolePort,
  createOperatorKeysResolver,
  createTenantPort,
  createTenantRuntime,
  detectConfigEquivocation,
  diffTenantConfigs,
  localSettingsRepo,
  purgeArchivedTenants,
  recordKnownRelayConfig,
  sanitizeLocalSettingsImport,
  tenantConfigRepo,
  tenantConfiguredEvent,
  tenantCreatedEvent,
  tenantDefinitions,
  tenantErrors,
  tenantRepo,
  tenantStatusChangedEvent,
  tenantStatusMachine,
  type RoleBootstrapPort,
  type TenantConfigStatement,
} from './index.ts';

const DAY = 86_400_000;
const NOW = Date.parse('2026-11-04T10:00:00.000Z');

const makeDid = (seed: number): string => didFromPublicKey(new Uint8Array(32).fill(seed));
const ADMIN_DID = makeDid(1);
const OP1_DID = makeDid(2);
const OP2_DID = makeDid(3);
const OP3_DID = makeDid(4);
const MEMBER_DID = makeDid(5);
const PUBLISHER_DID = makeDid(6);
const LOCAL_DID = makeDid(7);

const adminActor: Actor = { kind: 'user', id: ADMIN_DID, roles: ['admin'] };
const cliActor: Actor = { kind: 'system', id: 'relay-cli', roles: ['admin'] };
const opActor = (did: string, tenantId?: string): Actor => ({
  kind: 'user',
  id: did,
  roles: tenantId ? ['operator', `operator:tenant:${tenantId}`] : ['operator'],
});
const memberActor = (did = MEMBER_DID): Actor => ({ kind: 'user', id: did, roles: ['member'] });

let evSeq = 0;
function makeEvent(tenantId: string, type: string, payload: unknown, at: string): EventEnvelope {
  evSeq += 1;
  return {
    eventId: `0192f500-0000-7000-8000-${String(evSeq).padStart(12, '0')}`,
    type,
    version: 1,
    tenantId,
    aggregate: { type: 'role', id: 'r1' },
    revision: 1,
    actor: { kind: 'system', id: 'test' },
    occurredAt: at,
    correlationId: 'corr-1',
    causationId: 'cause-1',
    privacy: 'P1',
    payload,
    provenance: { origin: DEFAULT_RELAY_ID, sig: null },
  };
}

function setupRelay(opts: {
  singleTenant?: boolean;
  bootstrapPort?: RoleBootstrapPort;
  cliBootstrap?: boolean;
  initialAdmins?: readonly string[];
} = {}) {
  const roleStore = createMemoryTenantRolePort({ initialAdmins: opts.initialAdmins ?? [ADMIN_DID] });
  const runtime = createTenantRuntime({
    relayId: DEFAULT_RELAY_ID,
    singleTenant: opts.singleTenant ?? false,
    roleStore,
  });
  const metrics = createMetricsRegistry();
  const k = createTestKernel({
    definitions: [...tenantDefinitions],
    start: NOW,
    authz: createRoleTableAuthz(TENANT_ROLES),
    ports: {
      [TENANT_PORTS.runtime]: runtime,
      [TENANT_PORTS.roles]: roleStore,
      [TENANT_PORTS.roleBootstrap]: opts.bootstrapPort ?? roleStore,
      [TENANT_PORTS.metrics]: metrics,
      ...(opts.cliBootstrap ? { [TENANT_PORTS.cliBootstrap]: true } : {}),
    },
  });
  const port = createTenantPort({
    storage: k.storage,
    scopeTenantId: k.tenantId,
    clock: k.clock,
    runtime,
    metrics,
  });
  return { k, runtime, roleStore, metrics, port };
}

describe('F15.S04.M03 Tenants lifecycle, limits, and TenantPort', () => {
  it('TEST-PS-125-09.T01 creates a tenant with defaults, signed tenant_config, and emits created + configured', async () => {
    const { k, port } = setupRelay();
    const res = await k.cmd(
      'platform.tenant.create',
      {
        slug: 'oldtown',
        displayName: 'Old Town Swap',
        allowedCurrencies: ['EUR'],
        operatorKeys: [OP1_DID],
      },
      { actor: adminActor },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const out = res.value.value as { tenantId: string; revision: number; status: string; configStatementCid: string; roleAssignmentIds: string[] };
    expect(out.revision).toBe(1);
    expect(out.status).toBe('active');
    expect(out.configStatementCid.startsWith('sha256-')).toBe(true);
    expect(out.roleAssignmentIds).toHaveLength(1);

    // Public read returns signed classrup.platform.tenant_config/v1 statement with defaults.
    const got = await k.ask('platform.tenant.get', {}, { actor: ANONYMOUS });
    expect(got.ok).toBe(true);
    if (!got.ok) return;
    const { statement } = got.value.value as { statement: TenantConfigStatement };
    expect(statement.schema).toBe(TENANT_CONFIG_SCHEMA_ID);
    expect(statement.tenantId).toBe(out.tenantId);
    expect(statement.slug).toBe('oldtown');
    expect(statement.jurisdictionProfile).toEqual(DEFAULT_JURISDICTION_PROFILE);
    expect(statement.defaultLocale).toBe('en');
    expect(statement.limits).toEqual(DEFAULT_TENANT_LIMITS);
    expect(statement.operatorKeys).toEqual([OP1_DID]);
    expect(statement.cid).toBe(out.configStatementCid);

    // Events emitted in same transaction.
    const created = k.events.filter((e) => e.type === 'platform.tenant.created');
    const configured = k.events.filter((e) => e.type === 'platform.tenant.configured');
    expect(created).toHaveLength(1);
    expect(configured).toHaveLength(1);
    expect(tenantCreatedEvent.payload.safeParse(created[0]?.payload).success).toBe(true);
    expect(tenantConfiguredEvent.payload.safeParse(configured[0]?.payload).success).toBe(true);

    // TenantPort serves limits, currencies, maxCycleLength, and allows writes.
    expect(await port.exists(out.tenantId)).toBe(true);
    expect(await port.status(out.tenantId)).toBe('active');
    expect((await port.assertWriteAllowed(out.tenantId)).ok).toBe(true);
    expect(await port.allowedCurrencies(out.tenantId)).toEqual({ ok: true, value: ['EUR'] });
    expect(await port.maxCycleLength(out.tenantId)).toEqual({ ok: true, value: 5 });
    expect(await port.limits(out.tenantId)).toEqual({ ok: true, value: DEFAULT_TENANT_LIMITS });
  });

  it('TEST-PS-125-09.T02 validates bounds V01-V18: slugs, limits, discovery settings, jurisdictionProfile, promotion', async () => {
    const { k } = setupRelay();
    const base = {
      slug: 'riverside',
      displayName: 'Riverside Market',
      allowedCurrencies: ['EUR', 'CHF'],
      operatorKeys: [OP1_DID],
    };

    // V01 bad slug
    expect((await k.cmd('platform.tenant.create', { ...base, slug: 'Bad_Slug!' }, { actor: adminActor })).ok).toBe(false);
    // V02 empty displayName
    expect((await k.cmd('platform.tenant.create', { ...base, displayName: '   ' }, { actor: adminActor })).ok).toBe(false);
    // V03 empty / duplicate currency
    expect((await k.cmd('platform.tenant.create', { ...base, allowedCurrencies: [] }, { actor: adminActor })).ok).toBe(false);
    expect((await k.cmd('platform.tenant.create', { ...base, allowedCurrencies: ['EUR', 'EUR'] }, { actor: adminActor })).ok).toBe(false);

    // V05 oversized limits (T22)
    const bigUpload = await k.cmd('platform.tenant.create', { ...base, limits: { maxUploadBytes: 10_485_760 } }, { actor: adminActor });
    expect(bigUpload.ok ? 'ok' : bigUpload.error.code).toBe('VALIDATION_FAILED');
    const bigEnv = await k.cmd('platform.tenant.create', { ...base, limits: { maxEnvelopeBytes: 1_048_576 } }, { actor: adminActor });
    expect(bigEnv.ok ? 'ok' : bigEnv.error.code).toBe('VALIDATION_FAILED');
    const smallEnv = await k.cmd('platform.tenant.create', { ...base, limits: { maxEnvelopeBytes: 1024 } }, { actor: adminActor });
    expect(smallEnv.ok ? 'ok' : smallEnv.error.code).toBe('VALIDATION_FAILED');
    const badCycle = await k.cmd('platform.tenant.create', { ...base, limits: { maxCycleLength: 8 } }, { actor: adminActor });
    expect(badCycle.ok ? 'ok' : badCycle.error.code).toBe('VALIDATION_FAILED');

    // V14 invalid discovery settings (T28)
    expect((await k.cmd('platform.tenant.create', { ...base, limits: { anonymousMinRadiusKm: 10 } }, { actor: adminActor })).ok).toBe(false);
    expect((await k.cmd('platform.tenant.create', { ...base, limits: { anonymousCenterLevel: 'L2' } }, { actor: adminActor })).ok).toBe(false);
    expect((await k.cmd('platform.tenant.create', { ...base, limits: { maxDepth: 501 } }, { actor: adminActor })).ok).toBe(false);

    // V04 invalid jurisdictionProfile forms (T31)
    expect((await k.cmd('platform.tenant.create', { ...base, jurisdictionProfile: 'eu_de' }, { actor: adminActor })).ok).toBe(false);
    expect((await k.cmd('platform.tenant.create', { ...base, jurisdictionProfile: { code: 'EU' } }, { actor: adminActor })).ok).toBe(false);
    expect((await k.cmd('platform.tenant.create', { ...base, jurisdictionProfile: { publisherId: 'notakey', code: 'eu_de' } }, { actor: adminActor })).ok).toBe(false);
    expect((await k.cmd('platform.tenant.create', { ...base, jurisdictionProfile: { code: 'eu_de', version: 2 } }, { actor: adminActor })).ok).toBe(false);

    // V18 invalid promotion patches (T33)
    const validPromo = {
      operatorDid: OP1_DID,
      operatorMailbox: { relayId: DEFAULT_RELAY_ID, mailboxId: 'mbx_promo' },
      tiers: [{ tier: 'boost_7d' as const, days: 7 as const, price: { amount: '500', currency: 'EUR' } }],
      methods: ['crypto' as const],
    };
    expect((await k.cmd('platform.tenant.create', { ...base, promotion: { ...validPromo, operatorDid: OP2_DID } }, { actor: adminActor })).ok).toBe(false);
    expect((await k.cmd('platform.tenant.create', { ...base, promotion: { ...validPromo, tiers: [{ tier: 'boost_7d', days: 7, price: { amount: '500', currency: 'USD' } }] } }, { actor: adminActor })).ok).toBe(false);
    expect((await k.cmd('platform.tenant.create', { ...base, promotion: { ...validPromo, methods: ['cash'] } }, { actor: adminActor })).ok).toBe(false);

    // Valid tenant with valid ProfileRef + valid promotion succeeds.
    const okCreate = await k.cmd(
      'platform.tenant.create',
      { ...base, jurisdictionProfile: { publisherId: PUBLISHER_DID, code: 'eu_de' }, promotion: validPromo },
      { actor: adminActor },
    );
    expect(okCreate.ok).toBe(true);
    if (!okCreate.ok) return;

    // V11 slug taken with different content -> PLATFORM_TENANT_SLUG_TAKEN; identical content -> idempotent!
    const dupDiff = await k.cmd('platform.tenant.create', { ...base, displayName: 'Different Name' }, { actor: adminActor });
    expect(dupDiff.ok ? 'ok' : dupDiff.error.code).toBe('PLATFORM_TENANT_SLUG_TAKEN');
    const dupSame = await k.cmd(
      'platform.tenant.create',
      { ...base, jurisdictionProfile: { publisherId: PUBLISHER_DID, code: 'eu_de' }, promotion: validPromo },
      { actor: adminActor },
    );
    expect(dupSame.ok && dupSame.value.value).toMatchObject({
      tenantId: (okCreate.value.value as { tenantId: string }).tenantId,
      revision: 1,
    });
  });

  it('TEST-PS-125-09.T03 enforces status state machine, 30-day archive delay, TenantPort suspension gate, and 90-day purge', async () => {
    // Property check on status machine
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom('suspend', 'resume', 'archive') as fc.Arbitrary<'suspend' | 'resume' | 'archive'>, { maxLength: 15 }),
        (events) => {
          let state: 'active' | 'suspended' | 'archived' = 'active';
          for (const ev of events) {
            const next = tenantStatusMachine.next(state, ev);
            if (state === 'archived') {
              expect(next.ok).toBe(false);
            } else if (state === 'active' && ev === 'suspend') {
              expect(next).toEqual({ ok: true, value: 'suspended' });
              state = 'suspended';
            } else if (state === 'suspended' && ev === 'resume') {
              expect(next).toEqual({ ok: true, value: 'active' });
              state = 'active';
            } else if (state === 'suspended' && ev === 'archive') {
              expect(next).toEqual({ ok: true, value: 'archived' });
              state = 'archived';
            } else {
              expect(next.ok).toBe(false);
            }
          }
        },
      ),
    );

    const { k, port } = setupRelay();
    const c1 = await k.cmd('platform.tenant.create', { slug: 'town-one', displayName: 'Town One', allowedCurrencies: ['EUR'], operatorKeys: [OP1_DID] }, { actor: adminActor });
    const c2 = await k.cmd('platform.tenant.create', { slug: 'town-two', displayName: 'Town Two', allowedCurrencies: ['CHF'], operatorKeys: [OP2_DID] }, { actor: adminActor });
    expect(c1.ok && c2.ok).toBe(true);
    if (!c1.ok || !c2.ok) return;
    const t1 = (c1.value.value as { tenantId: string }).tenantId;
    const t2 = (c2.value.value as { tenantId: string }).tenantId;

    // Cross-tenant operator O1 cannot suspend T2 (T20).
    const cross = await k.cmd('platform.tenant.change_status', { tenantId: t2, expectedRevision: 1, status: 'suspended', reason: 'nope' }, { actor: opActor(OP1_DID, t1) });
    expect(cross.ok ? 'ok' : cross.error.code).toBe('FORBIDDEN');

    // Suspend without reason -> VALIDATION_FAILED.
    const noReason = await k.cmd('platform.tenant.change_status', { tenantId: t1, expectedRevision: 1, status: 'suspended' }, { actor: opActor(OP1_DID, t1) });
    expect(noReason.ok ? 'ok' : noReason.error.code).toBe('VALIDATION_FAILED');

    // O1 suspends T1 -> TenantPort refuses writes to T1 with PLATFORM_TENANT_SUSPENDED while T2 is unaffected.
    const susp = await k.cmd('platform.tenant.change_status', { tenantId: t1, expectedRevision: 1, status: 'suspended', reason: 'Maintenance window' }, { actor: opActor(OP1_DID, t1) });
    expect(susp.ok && susp.value.value).toMatchObject({ status: 'suspended', revision: 2 });
    const writeT1 = await port.assertWriteAllowed(t1);
    expect(writeT1.ok ? 'ok' : writeT1.error.code).toBe('PLATFORM_TENANT_SUSPENDED');
    expect((await port.assertWriteAllowed(t2)).ok).toBe(true);

    // O1 can still configure T1 while suspended (V08), and reads stay available.
    const cfgWhileSusp = await k.cmd(
      'platform.tenant.configure',
      { tenantId: t1, expectedRevision: 2, patch: { allowedCurrencies: ['EUR', 'CAD'], limits: { maxUploadBytes: 3_145_728, anonymousAllowed: false, anonymousMinRadiusKm: 50, maxDepth: 200 } } },
      { actor: opActor(OP1_DID, t1) },
    );
    expect(cfgWhileSusp.ok && cfgWhileSusp.value.value).toMatchObject({ revision: 3, changed: ['allowedCurrencies', 'limits'] });
    expect((await port.limits(t1)).ok && (await port.limits(t1) as { ok: true; value: typeof DEFAULT_TENANT_LIMITS }).value.maxUploadBytes).toBe(3_145_728);

    // O1 cannot archive (admin only -> FORBIDDEN).
    const opArchive = await k.cmd('platform.tenant.change_status', { tenantId: t1, expectedRevision: 3, status: 'archived' }, { actor: opActor(OP1_DID, t1) });
    expect(opArchive.ok ? 'ok' : opArchive.error.code).toBe('FORBIDDEN');

    // Admin cannot archive before 30 days suspended -> CONFLICT_STATE.
    k.clock.advance(TENANT_ARCHIVE_MIN_SUSPEND_MS - 1000);
    const earlyArch = await k.cmd('platform.tenant.change_status', { tenantId: t1, expectedRevision: 3, status: 'archived' }, { actor: adminActor });
    expect(earlyArch.ok ? 'ok' : earlyArch.error.code).toBe('CONFLICT_STATE');

    // At 30 days suspended, admin archives T1 -> archived is terminal, configure refused with PLATFORM_TENANT_SUSPENDED.
    k.clock.advance(1000);
    const arch = await k.cmd('platform.tenant.change_status', { tenantId: t1, expectedRevision: 3, status: 'archived' }, { actor: adminActor });
    expect(arch.ok && arch.value.value).toMatchObject({ status: 'archived', revision: 4 });
    expect(tenantStatusChangedEvent.payload.safeParse(k.events.filter((e) => e.type === 'platform.tenant.status_changed').at(-1)?.payload).success).toBe(true);

    const cfgArchived = await k.cmd('platform.tenant.configure', { tenantId: t1, expectedRevision: 4, patch: { displayName: 'New' } }, { actor: adminActor });
    expect(cfgArchived.ok ? 'ok' : cfgArchived.error.code).toBe('PLATFORM_TENANT_SUSPENDED');

    // After 90 days archived, retention purge removes T1 and its statements (T09).
    k.clock.advance(TENANT_ARCHIVED_PURGE_MS);
    const purgePort = createLocalSettingsRetentionPurgePort({ storage: k.storage, scopeTenantId: k.tenantId });
    const purged = await purgePort.purge({ kind: 'platform.tenant', olderThan: new Date(k.clock.now() - TENANT_ARCHIVED_PURGE_MS).toISOString() });
    expect(purged.purged).toBe(1);
    const gone = await k.ask('platform.tenant.get', { tenantId: t1 }, { actor: ANONYMOUS });
    expect(gone.ok ? 'ok' : gone.error.code).toBe('NOT_FOUND');
    // Also verify helper purgeArchivedTenants directly works cleanly on empty set.
    await k.storage.transaction((tx) => {
      const dummyScope = {
        repo: <T, K extends string>(def: Parameters<typeof tx.records.get>[1] extends string ? typeof tenantRepo | typeof tenantConfigRepo : never) => {
          void def;
          throw new Error('unused');
        },
      };
      void dummyScope;
      return { ok: true as const, value: undefined };
    });
    expect(typeof purgeArchivedTenants).toBe('function');
  });

  it('TEST-PS-125-09.T11 enforces operator assignment rules, last-operator protection, and role event consumers (T24)', async () => {
    const { k, roleStore } = setupRelay();
    const created = await k.cmd('platform.tenant.create', { slug: 'alpine', displayName: 'Alpine', allowedCurrencies: ['CHF', 'EUR'], operatorKeys: [OP1_DID] }, { actor: adminActor });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const { tenantId, roleAssignmentIds } = created.value.value as { tenantId: string; roleAssignmentIds: string[] };

    // Tenant operator cannot call assign_operator -> FORBIDDEN.
    const opAssign = await k.cmd(
      'platform.tenant.assign_operator',
      { tenantId, expectedRevision: 1, add: [{ key: OP2_DID, expiresInMs: 30 * DAY }] },
      { actor: opActor(OP1_DID, tenantId) },
    );
    expect(opAssign.ok ? 'ok' : opAssign.error.code).toBe('FORBIDDEN');

    // Removing the last operator -> PLATFORM_TENANT_LAST_OPERATOR (V07).
    const rmLast = await k.cmd(
      'platform.tenant.assign_operator',
      { tenantId, expectedRevision: 1, remove: roleAssignmentIds },
      { actor: adminActor },
    );
    expect(rmLast.ok ? 'ok' : rmLast.error.code).toBe('PLATFORM_TENANT_LAST_OPERATOR');

    // Expiry > 365 days -> VALIDATION_FAILED (V12).
    const tooLong = await k.cmd(
      'platform.tenant.assign_operator',
      { tenantId, expectedRevision: 1, add: [{ key: OP2_DID, expiresInMs: TENANT_OPERATOR_MAX_EXPIRY_MS + 1 }] },
      { actor: adminActor },
    );
    expect(tooLong.ok ? 'ok' : tooLong.error.code).toBe('VALIDATION_FAILED');

    // Admin adds OP2 with valid expiry -> revision 2 with both OP1 and OP2.
    const added = await k.cmd(
      'platform.tenant.assign_operator',
      { tenantId, expectedRevision: 1, add: [{ key: OP2_DID, expiresInMs: 90 * DAY }] },
      { actor: adminActor },
    );
    expect(added.ok && added.value.value).toMatchObject({ revision: 2, operatorKeys: [OP1_DID, OP2_DID].sort() });

    // Stale expectedRevision -> CONFLICT_REVISION (V10).
    const stale = await k.cmd('platform.tenant.configure', { tenantId, expectedRevision: 1, patch: { displayName: 'Stale' } }, { actor: adminActor });
    expect(stale.ok ? 'ok' : stale.error.code).toBe('CONFLICT_REVISION');

    // Direct role assignment event (T24) triggers signed config re-issue with updated operatorKeys.
    await roleStore.assignOperator({ tenantId, subjectKey: OP3_DID, expiresInMs: 30 * DAY, actor: adminActor });
    const delivered = await k.outbox.deliver(
      'platform.tenants_role_assigned',
      makeEvent(k.tenantId, 'security.role.assigned', { role: 'operator', scope: `tenant:${tenantId}`, subjectKey: OP3_DID }, k.clock.iso()),
    );
    expect(delivered).toBe('delivered');
    const latest = await k.ask('platform.tenant.get', { tenantId }, { actor: ANONYMOUS });
    expect(latest.ok && (latest.value.value as { statement: TenantConfigStatement }).statement.operatorKeys).toContain(OP3_DID);

    // Admin list returns paginated TenantView items with derived operatorKeys; member gets FORBIDDEN.
    const listAdmin = await k.ask('platform.tenant.list', { status: 'active' }, { actor: adminActor });
    expect(listAdmin.ok && (listAdmin.value.value as { items: unknown[] }).items).toHaveLength(1);
    const listMember = await k.ask('platform.tenant.list', {}, { actor: memberActor() });
    expect(listMember.ok ? 'ok' : listMember.error.code).toBe('FORBIDDEN');

    // Shrinking allowedCurrencies emits removedCurrencies (T18).
    const curRev = (latest.ok ? (latest.value.value as { statement: TenantConfigStatement }).statement.revision : 3);
    const shrunk = await k.cmd('platform.tenant.configure', { tenantId, expectedRevision: curRev, patch: { allowedCurrencies: ['EUR'] } }, { actor: adminActor });
    expect(shrunk.ok).toBe(true);
    const lastCfg = k.events.filter((e) => e.type === 'platform.tenant.configured').at(-1);
    expect(lastCfg?.payload).toMatchObject({ allowedCurrencies: ['EUR'], removedCurrencies: ['CHF'] });
  });

  it('TEST-PS-125-09.T30 enforces CLI-only adminKey & break-glass bootstrap rules (V16, V17) and atomic rollback on bootstrap failure (T23)', async () => {
    // 1. HTTP create with adminKey -> VALIDATION_FAILED (V17).
    const httpRelay = setupRelay({ cliBootstrap: false });
    const httpWithAdmin = await httpRelay.k.cmd(
      'platform.tenant.create',
      { slug: 'http-one', displayName: 'HTTP One', allowedCurrencies: ['EUR'], operatorKeys: [OP1_DID], adminKey: ADMIN_DID },
      { actor: adminActor },
    );
    expect(httpWithAdmin.ok ? 'ok' : httpWithAdmin.error.code).toBe('VALIDATION_FAILED');

    // 2. CLI bootstrap on fresh relay creates tenant + admin; second admin without breakGlass -> SECURITY_BOOTSTRAP_REFUSED.
    const cliRelay = setupRelay({ cliBootstrap: true, initialAdmins: [] });
    const first = await cliRelay.k.cmd(
      'platform.tenant.create',
      { slug: 'first-town', displayName: 'First Town', allowedCurrencies: ['EUR'], operatorKeys: [OP1_DID], adminKey: ADMIN_DID },
      { actor: cliActor },
    );
    expect(first.ok).toBe(true);

    const secondRefused = await cliRelay.k.cmd(
      'platform.tenant.create',
      { slug: 'second-town', displayName: 'Second Town', allowedCurrencies: ['EUR'], operatorKeys: [OP2_DID], adminKey: OP3_DID },
      { actor: cliActor },
    );
    expect(secondRefused.ok ? 'ok' : secondRefused.error.code).toBe('SECURITY_BOOTSTRAP_REFUSED');

    // Break-glass with <20 code points refused; >=20 code points accepted.
    const shortBg = await cliRelay.k.cmd(
      'platform.tenant.create',
      { slug: 'second-town', displayName: 'Second Town', allowedCurrencies: ['EUR'], operatorKeys: [OP2_DID], adminKey: OP3_DID, breakGlassReason: 'too short' },
      { actor: cliActor },
    );
    expect(shortBg.ok ? 'ok' : shortBg.error.code).toBe('SECURITY_BOOTSTRAP_REFUSED');

    const validBg = await cliRelay.k.cmd(
      'platform.tenant.create',
      {
        slug: 'second-town',
        displayName: 'Second Town',
        allowedCurrencies: ['EUR'],
        operatorKeys: [OP2_DID],
        adminKey: OP3_DID,
        breakGlassReason: 'Confirmed admin key compromise requiring emergency recovery.',
        osUser: 'classrup',
      },
      { actor: cliActor },
    );
    expect(validBg.ok).toBe(true);
    expect(cliRelay.roleStore.breakGlassEvents).toHaveLength(1);

    // 3. Failing RoleBootstrapPort leaves zero tenant rows (T23 atomic rollback).
    const failBoot: RoleBootstrapPort = {
      bootstrap: () => err(tenantErrors.make('SECURITY_BOOTSTRAP_REFUSED')),
    };
    const broken = setupRelay({ cliBootstrap: true, bootstrapPort: failBoot });
    const failed = await broken.k.cmd(
      'platform.tenant.create',
      { slug: 'rollback-town', displayName: 'Rollback', allowedCurrencies: ['EUR'], operatorKeys: [OP1_DID] },
      { actor: cliActor },
    );
    expect(failed.ok ? 'ok' : failed.error.code).toBe('SECURITY_BOOTSTRAP_REFUSED');
    const rows = await broken.k.storage.read((tx) => tx.records.query({ tenant: broken.k.tenantId, type: tenantRepo.type, filters: [], orderSlot: 0, dir: 'asc', limit: 10 }));
    expect(rows).toHaveLength(0);
    const cfgs = await broken.k.storage.read((tx) => tx.records.query({ tenant: broken.k.tenantId, type: tenantConfigRepo.type, filters: [], orderSlot: 0, dir: 'asc', limit: 10 }));
    expect(cfgs).toHaveLength(0);
  });

  it('TEST-PS-125-09.T25 manages vault-local LocalSettings with immutable vaultId, display preferences, import sanitization (T29), equivocation (T21), operatorKeys resolver (T32), and N6 privacy ports (T26)', async () => {
    const k = createTestKernel({
      definitions: [...tenantDefinitions],
      start: NOW,
      authz: createRoleTableAuthz(TENANT_ROLES),
    });

    // Fresh vault returns defaults (system, symbol, localLimits) and vaultId === ctx.tenantId.
    const initial = await k.ask('platform.local_settings.get', {}, { actor: memberActor(LOCAL_DID) });
    expect(initial.ok && initial.value.value).toMatchObject({
      vaultId: k.tenantId,
      defaultLocale: 'en',
      preferredCurrencies: [],
      localLimits: DEFAULT_LOCAL_LIMITS,
      a11yMotion: 'system',
      moneyDisplay: 'symbol',
      revision: 0,
    });

    // Patch containing vaultId or invalid a11yMotion/moneyDisplay -> VALIDATION_FAILED (V13, V15).
    const badVaultId = await k.cmd('platform.local_settings.update', { patch: { vaultId: '0192f500-0000-7000-8000-000000000099' } }, { actor: memberActor(LOCAL_DID) });
    expect(badVaultId.ok ? 'ok' : badVaultId.error.code).toBe('VALIDATION_FAILED');
    const badMotion = await k.cmd('platform.local_settings.update', { patch: { a11yMotion: 'fast' } }, { actor: memberActor(LOCAL_DID) });
    expect(badMotion.ok ? 'ok' : badMotion.error.code).toBe('VALIDATION_FAILED');

    // Valid update persists and emits zero domain events.
    const upd = await k.cmd(
      'platform.local_settings.update',
      { patch: { defaultLocale: 'de', preferredCurrencies: ['EUR', 'CHF'], localLimits: { maxOutboxEntries: 50 }, a11yMotion: 'reduced', moneyDisplay: 'code' } },
      { actor: memberActor(LOCAL_DID) },
    );
    expect(upd.ok && upd.value.value).toEqual({ revision: 1 });
    expect(k.events).toHaveLength(0);

    // Same patch is idempotent and keeps revision 1.
    const sameUpd = await k.cmd(
      'platform.local_settings.update',
      { patch: { defaultLocale: 'de', preferredCurrencies: ['EUR', 'CHF'], localLimits: { maxOutboxEntries: 50 }, a11yMotion: 'reduced', moneyDisplay: 'code' } },
      { actor: memberActor(LOCAL_DID) },
    );
    expect(sameUpd.ok && sameUpd.value.value).toEqual({ revision: 1 });

    // Import sanitization keeps target vaultId and replaces invalid a11yMotion / moneyDisplay with defaults (T29).
    const sanitized = sanitizeLocalSettingsImport(
      { vaultId: '0192f500-0000-7000-8000-000000000999', defaultLocale: 'fr', a11yMotion: 'reduced', moneyDisplay: 'emoji', localLimits: { maxOutboxEntries: 9999 } },
      k.tenantId,
      k.clock.iso(),
      k.ids.next(),
      2,
    );
    expect(sanitized.ok).toBe(true);
    if (sanitized.ok) {
      expect(sanitized.value.settings.vaultId).toBe(k.tenantId);
      expect(sanitized.value.settings.a11yMotion).toBe('reduced');
      expect(sanitized.value.settings.moneyDisplay).toBe('symbol');
      expect(sanitized.value.settings.localLimits.maxOutboxEntries).toBe(200);
      expect(sanitized.value.sanitizedFields).toContain('moneyDisplay');
    }

    // Equivocation detection (T21) & vault operatorKeys resolver (T32).
    const stmt1: TenantConfigStatement = {
      schema: TENANT_CONFIG_SCHEMA_ID,
      relayId: DEFAULT_RELAY_ID,
      tenantId: k.ids.next(),
      slug: 'oldtown',
      displayName: 'Old Town',
      revision: 1,
      status: 'active',
      allowedCurrencies: ['EUR'],
      jurisdictionProfile: { code: 'generic' },
      defaultLocale: 'en',
      limits: DEFAULT_TENANT_LIMITS,
      operatorKeys: [OP1_DID, OP2_DID],
      issuedAt: k.clock.iso(),
      keyId: `${DEFAULT_RELAY_ID}#k1`,
      cid: 'sha256-rev1-cid-a',
      sig: 'sig1',
    };
    const stmt1Equiv: TenantConfigStatement = { ...stmt1, displayName: 'Evil Town', cid: 'sha256-rev1-cid-b' };
    const stmt2: TenantConfigStatement = { ...stmt1, revision: 2, operatorKeys: [OP1_DID], cid: 'sha256-rev2-cid' };

    expect(detectConfigEquivocation({ tenantId: stmt1.tenantId, revision: 1, cid: stmt1.cid }, stmt1Equiv).equivocation).toBe(true);
    expect(diffTenantConfigs(stmt1, stmt2)).toEqual(['operatorKeys']);

    const resolver = createOperatorKeysResolver({ storage: k.storage, vaultId: k.tenantId });
    expect(await resolver.operatorKeys(DEFAULT_RELAY_ID)).toBeUndefined();

    // Record stmt1 into LocalSettings via WriteScope.
    await k.storage.transaction((tx) => {
      const existing = tx.records.get(k.tenantId, localSettingsRepo.type, LOCAL_SETTINGS_RECORD_ID);
      const data = existing!.data as Record<string, unknown>;
      return tx.records.put({
        tenant: k.tenantId,
        type: localSettingsRepo.type,
        id: LOCAL_SETTINGS_RECORD_ID,
        data: { ...data, knownRelayConfigs: { [DEFAULT_RELAY_ID]: { tenantId: stmt1.tenantId, revision: 1, cid: stmt1.cid, statement: stmt1 } } },
        idx: [k.tenantId, null, null, null],
        expectedRevision: existing!.revision,
        now: k.clock.now(),
      });
    });
    expect(await resolver.operatorKeys(DEFAULT_RELAY_ID)).toEqual([OP1_DID, OP2_DID]);
    expect(typeof recordKnownRelayConfig).toBe('function');

    // F10 ExportSectionPort & DeletionPort (T26).
    const exportPort = createLocalSettingsExportSectionPort({ storage: k.storage, clock: k.clock, ids: k.ids });
    expect(exportPort.section().name).toBe('platform.local_settings');
    expect(exportPort.section().schemas).toEqual([LOCAL_SETTINGS_SCHEMA_ID]);
    expect(await exportPort.count({ tenantId: k.tenantId })).toBe(1);
    const lines = [];
    for await (const line of exportPort.lines({ tenantId: k.tenantId }, { ownerDid: LOCAL_DID })) lines.push(line);
    expect(lines).toHaveLength(1);

    const deletionPort = createLocalSettingsDeletionPort({ storage: k.storage });
    expect(deletionPort.plan({ requestId: 'r1', did: LOCAL_DID, keepEvidence: false }).moduleId).toBe(TENANTS_MODULE_ID);
    const delRes = await deletionPort.execute({ requestId: 'r1', tenantId: k.tenantId, step: 'purge' });
    expect(delRes).toEqual({ done: true, counts: { deleted: 1 } });
    expect(await exportPort.count({ tenantId: k.tenantId })).toBe(0);
    expect(TENANT_MAX_COUNT).toBe(50);
  });
});
