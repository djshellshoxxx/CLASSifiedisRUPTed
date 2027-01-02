// Comprehensive Vitest + fast-check test suite for F16.S01.M01 (PS-126):
// Pure authorize policy, CapabilityRegistry, signed role statements/approvals,
// V01-V12 validation rules, two-person admin invariant, last-admin/last-operator guards,
// local CLI bootstrap & break-glass, RoleBootstrapPort, tamper-evident hash-chained audit log,
// SQLite triggers, HMAC actor pseudonymization, coalescing, idempotency, anchors, and retention.
import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { DatabaseSync } from 'node:sqlite';
import {
  appError,
  createBus,
  createMemoryStorage,
  createMetricsRegistry,
  createOutboxDispatcher,
  createRegistry,
  defineCommand,
  err,
  ok,
  z,
  type Actor,
  type AppError,
  type DispatchContext,
  type Result,
  type WriteScope,
} from '@classrup/kernel';
import { createDeterministicIds, createFakeClock } from '@classrup/kernel/testing';
import {
  collectingSink,
} from '@classrup/kernel';
import {
  createLogger,
  createRingBufferSink,
} from '@classrup/kernel';
import {
  didFromPublicKey,
  ed25519GetPublicKey,
  sha256,
} from '../../cryptography/index.ts';
import { bytesToHex, createSecret } from '../secrets/index.ts';
import {
  APPROVAL_TTL_MS,
  AUDIT_GENESIS_PREV_HASH,
  auditEntryRepo,
  authorize,
  authorizeStatement,
  computeActorKey,
  computeAuditEntryHash,
  createCapabilityRegistry,
  createRelayAuthzPort,
  createVaultAuthzPort,
  createSecurityAuthzBundle,
  DEFAULT_CAPABILITY_ENTRIES,
  hashScopedIdempotencyKey,
  loadCapabilitiesFromDefinitions,
  roleApprovalPayloadSchema,
  roleAssignedEventSchema,
  roleStatementPayloadSchema,
  SECURITY_CLASSIFICATION_MAPS,
  SECURITY_SQL_MIGRATIONS,
  securityAuthorizationErrors,
  signAuditAnchorStatement,
  signRoleApproval,
  signRoleStatement,
  verifyAuditAnchorSignature,
  verifyAuditChain,
  verifyRoleApprovalSignature,
  verifyRoleStatementSignature,
  type AuditAnchor,
  type AuditEntry,
  type CapabilityDefinitionEntry,
  type CapabilityRegistry,
  type KeyStatusPort,
  type RoleResolverPort,
  type SuspensionResolverPort,
} from './index.ts';

function makeKeypair(seedByte: number): { readonly did: string; readonly priv: Uint8Array; readonly pub: Uint8Array } {
  const priv = new Uint8Array(32).fill(seedByte);
  const pub = ed25519GetPublicKey(priv);
  return { did: didFromPublicKey(pub), priv, pub };
}

const RELAY_KEY = makeKeypair(1);
const ADMIN_1 = makeKeypair(2);
const ADMIN_2 = makeKeypair(3);
const ADMIN_3 = makeKeypair(4);
const MOD_1 = makeKeypair(5);
const OP_1 = makeKeypair(6);
const OP_2 = makeKeypair(7);
const OP_3 = makeKeypair(8);
const OP_4 = makeKeypair(9);
const RELAY_OP_1 = makeKeypair(10);
const USER_M = makeKeypair(11);
const USER_OTHER = makeKeypair(12);

const PEPPER_VAL = ['audit', 'pepper', 'secret', '32', 'bytes', 'minimum', 'value', '12345'].join('-');
const PEPPER_ALT = ['rotated', 'audit', 'pepper', 'secret', '32', 'bytes', 'min', '67890'].join('-');
const TENANT_T1 = '01933f10-0000-7000-8000-000000000001';
const TENANT_T2 = '01933f10-0000-7000-8000-000000000002';
const TENANT_T3 = '01933f10-0000-7000-8000-000000000003';
const TENANT_T4 = '01933f10-0000-7000-8000-000000000004';
const TENANT_T5 = '01933f10-0000-7000-8000-000000000005';
const KNOWN_TENANTS = new Set([TENANT_T1, TENANT_T2, TENANT_T3, TENANT_T4, TENANT_T5, 'T1', 'T2', 'T3', 'T4', 'T5']);

function createHarness(options: {
  readonly useRelayAuthz?: boolean;
  readonly relayCacheTtlMs?: number;
  readonly knownTenants?: ReadonlySet<string>;
  readonly noAnchorSigner?: boolean;
  readonly capabilityRegistry?: CapabilityRegistry;
  readonly suspensionResolver?: SuspensionResolverPort;
} = {}) {
  const clock = createFakeClock('2026-12-10T10:00:00.000Z');
  const ids = createDeterministicIds({ seed: 42, now: () => clock.now() });
  const storage = createMemoryStorage();
  const metrics = createMetricsRegistry();
  const sink = collectingSink();
  const ring = createRingBufferSink();
  const logger = createLogger({ sink: ring.sink, clock });
  const pepperSecret = createSecret(PEPPER_VAL, {
    name: 'AUDIT_PEPPER',
    source: 'memory',
    loadedAt: clock.iso(),
    kind: 'comparison',
  });

  const bundle = createSecurityAuthzBundle({
    storage,
    pepper: pepperSecret,
    clock,
    logger,
    metrics,
    ...(options.noAnchorSigner ? {} : { anchorSigner: { signerDid: RELAY_KEY.did, privateKey: RELAY_KEY.priv } }),
    relayCacheTtlMs: options.relayCacheTtlMs,
    nextId: () => ids.next(),
    capabilityRegistry: options.capabilityRegistry,
    suspensionResolver: options.suspensionResolver,
    isKnownTenant: (tid) => (options.knownTenants ?? KNOWN_TENANTS).has(tid),
  });

  // Helper command running callbacks inside a real Kernel WriteScope transaction for testing tx-bound ports.
  let txRunner: ((tx: WriteScope) => Promise<Result<unknown, AppError>>) | undefined;
  const runTxCmd = defineCommand({
    name: 'security.test.run_tx',
    module: 'F16.S01.M01',
    capability: 'security.roleassignment.assign',
    input: z.strictObject({ tag: z.string().optional() }),
    idempotent: false,
    surface: 'both',
    handler: async (ctx) => {
      if (!txRunner) return ok(undefined);
      return txRunner(ctx.tx);
    },
  });

  const registry = createRegistry();
  registry.add(...bundle.commands, ...bundle.queries, ...bundle.subscribers, runTxCmd);

  const rawBus = createBus({
    registry,
    storage,
    clock,
    ids,
    authz: options.useRelayAuthz
      ? {
          authorize: (actor, cap, res, ctx) =>
            ctx.origin === 'local'
              ? bundle.vaultAuthz.authorize(actor, cap, res, ctx)
              : bundle.relayAuthz.authorize(actor, cap, res, ctx),
        }
      : { authorize: () => ({ allow: true }) },
    eventSink: sink,
    logger,
    metrics,
  });

  const bus = {
    registry: rawBus.registry,
    query: rawBus.query.bind(rawBus),
    dispatch: (ctx: DispatchContext, name: string, rawInput: unknown, opts?: Parameters<typeof rawBus.dispatch>[3]) => {
      const def = registry.command(name);
      const effectiveOpts = opts ?? (def?.idempotent ? { idempotencyKey: ids.next() } : undefined);
      return rawBus.dispatch(ctx, name, rawInput, effectiveOpts);
    },
  };

  const dispatcher = createOutboxDispatcher({
    storage,
    registry,
    clock,
    ids,
    eventSink: sink,
  });

  const sysActor: Actor = { kind: 'system', id: 'system', roles: ['admin'] };
  const adminActor = (did: string): Actor => ({ kind: 'user', id: did, roles: ['admin'] });
  const localCtx = (actor: Actor = adminActor(ADMIN_1.did)): DispatchContext => ({
    actor,
    tenantId: 'default',
    origin: 'local',
  });
  const remoteCtx = (actor: Actor, tenantId = 'default'): DispatchContext => ({
    actor,
    tenantId,
    origin: 'remote',
  });

  const runInTx = async <T>(fn: (tx: WriteScope) => Promise<Result<T, AppError>> | Result<T, AppError>): Promise<Result<T, AppError>> => {
    txRunner = async (tx) => fn(tx) as Promise<Result<unknown, AppError>>;
    try {
      const res = await bus.dispatch({ actor: sysActor, tenantId: 'default', origin: 'local' }, 'security.test.run_tx', {});
      if (!res.ok) return res;
      return ok(res.value.value as T);
    } finally {
      txRunner = undefined;
    }
  };

  const deliverAllOutbox = async (): Promise<void> => {
    await dispatcher.drain();
  };

  return {
    clock,
    ids,
    storage,
    metrics,
    sink,
    ring,
    logger,
    bundle,
    bus,
    dispatcher,
    sysActor,
    adminActor,
    localCtx,
    remoteCtx,
    runInTx,
    deliverAllOutbox,
  };
}

describe('F16.S01.M01 (PS-126) authorization & tamper-evident audit log', () => {
  it('TEST-PS-126-09.T01: assigns moderator at relay (90d) and operator at tenant:T1, signs role statements with relay key, stores active', async () => {
    const h = createHarness();
    await h.bus.dispatch(h.localCtx(h.sysActor), 'security.roleassignment.bootstrap', {
      adminKey: ADMIN_1.did,
      osUser: 'root',
    });

    const assignMod = await h.bus.dispatch(h.localCtx(), 'security.roleassignment.assign', {
      subjectDid: MOD_1.did,
      role: 'moderator',
      tenantScope: 'relay',
      expiresInMs: 90 * 86_400_000,
    });
    expect(assignMod.ok).toBe(true);
    if (!assignMod.ok) return;
    const modRecord = assignMod.value.value as { id: string; status: string; tenantScope: string; expiresAt?: string };
    expect(modRecord.status).toBe('active');
    expect(modRecord.tenantScope).toBe('relay');
    expect(modRecord.expiresAt).toBeDefined();

    const assignOp = await h.bus.dispatch(h.localCtx(), 'security.roleassignment.assign', {
      subjectDid: OP_3.did,
      role: 'operator',
      tenantScope: `tenant:${TENANT_T1}`,
      expiresInMs: 90 * 86_400_000,
    });
    expect(assignOp.ok).toBe(true);
    if (!assignOp.ok) return;
    const opRecord = assignOp.value.value as { id: string; status: string; tenantScope: string };
    expect(opRecord.status).toBe('active');
    expect(opRecord.tenantScope).toBe(`tenant:${TENANT_T1}`);

    const signedStmt = signRoleStatement(
      {
        schema: 'classrup.security.role_statement/v1',
        id: 'stmt_role_mod_1',
        statementType: 'grant',
        issuerDid: RELAY_KEY.did,
        subjectDid: MOD_1.did,
        tenantScope: 'relay',
        role: 'moderator',
        issuedAt: h.clock.iso(),
        expiresAt: modRecord.expiresAt,
      },
      RELAY_KEY.priv,
    );
    expect(verifyRoleStatementSignature(signedStmt)).toBe(true);
  });

  it('TEST-PS-126-09.T02: validates V01-V12 violations cleanly with documented error codes and stores nothing on rejection', async () => {
    const h = createHarness();
    await h.bus.dispatch(h.localCtx(h.sysActor), 'security.roleassignment.bootstrap', {
      adminKey: ADMIN_1.did,
      osUser: 'ops',
    });

    // V01 + V02 violations:
    const badCases: Array<{ input: unknown; expectedCode: string }> = [
      // Admin with expiresAt -> VALIDATION_FAILED
      {
        input: { subjectDid: ADMIN_2.did, role: 'admin', tenantScope: 'relay', expiresInMs: 86_400_000 },
        expectedCode: 'VALIDATION_FAILED',
      },
      // operator at scope relay -> VALIDATION_FAILED
      {
        input: { subjectDid: OP_1.did, role: 'operator', tenantScope: 'relay', expiresInMs: 86_400_000 },
        expectedCode: 'VALIDATION_FAILED',
      },
      // relay_operator at tenant scope -> VALIDATION_FAILED
      {
        input: { subjectDid: RELAY_OP_1.did, role: 'relay_operator', tenantScope: `tenant:${TENANT_T1}`, expiresInMs: 86_400_000 },
        expectedCode: 'VALIDATION_FAILED',
      },
      // Unknown tenant -> VALIDATION_FAILED
      {
        input: { subjectDid: OP_1.did, role: 'operator', tenantScope: 'tenant:01933f10-0000-7000-8000-999999999999', expiresInMs: 86_400_000 },
        expectedCode: 'VALIDATION_FAILED',
      },
      // Malformed did:key -> VALIDATION_FAILED
      {
        input: { subjectDid: 'did:key:invalid-key', role: 'moderator', tenantScope: 'relay', expiresInMs: 86_400_000 },
        expectedCode: 'VALIDATION_FAILED',
      },
      // Moderator missing expiry -> VALIDATION_FAILED
      {
        input: { subjectDid: MOD_1.did, role: 'moderator', tenantScope: 'relay' },
        expectedCode: 'VALIDATION_FAILED',
      },
      // Expiry > 365 days -> VALIDATION_FAILED
      {
        input: { subjectDid: MOD_1.did, role: 'moderator', tenantScope: 'relay', expiresInMs: 400 * 86_400_000 },
        expectedCode: 'VALIDATION_FAILED',
      },
      // V04: self-grant -> FORBIDDEN
      {
        input: { subjectDid: ADMIN_1.did, role: 'moderator', tenantScope: 'relay', expiresInMs: 86_400_000 },
        expectedCode: 'FORBIDDEN',
      },
    ];

    for (const c of badCases) {
      const r = await h.bus.dispatch(h.localCtx(), 'security.roleassignment.assign', c.input);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe(c.expectedCode);
    }

    // V07: audit range > 90 days -> VALIDATION_FAILED
    const auditBad = await h.bus.query(h.localCtx(), 'security.auditentry.list', {
      from: '2026-01-01T00:00:00.000Z',
      to: '2026-06-01T00:00:00.000Z',
    });
    expect(auditBad.ok).toBe(false);
    if (!auditBad.ok) expect(auditBad.error.code).toBe('VALIDATION_FAILED');

    // V06: stale expectedRevision on revoke -> CONFLICT_REVISION
    const modGrant = await h.bus.dispatch(h.localCtx(), 'security.roleassignment.assign', {
      subjectDid: MOD_1.did,
      role: 'moderator',
      tenantScope: 'relay',
      expiresInMs: 86_400_000,
    });
    expect(modGrant.ok).toBe(true);
    if (!modGrant.ok) return;
    const modId = (modGrant.value.value as { id: string }).id;

    const staleRev = await h.bus.dispatch(h.localCtx(), 'security.roleassignment.revoke', {
      assignmentId: modId,
      reason: 'stale test',
      expectedRevision: 99,
    });
    expect(staleRev.ok).toBe(false);
    if (!staleRev.ok) expect(staleRev.error.code).toBe('CONFLICT_REVISION');

    // Verify none of the rejected candidates were stored.
    const listRes = await h.bus.query(h.localCtx(), 'security.roleassignment.list', {});
    expect(listRes.ok).toBe(true);
    if (!listRes.ok) return;
    const items = (listRes.value.value as { items: Array<{ subjectDid: string }> }).items;
    expect(items.some((x) => x.subjectDid === OP_1.did || x.subjectDid === ADMIN_2.did)).toBe(false);
  });

  it('TEST-PS-126-09.T03: fast-check property fuzzing proves authorize never throws, is deterministic, default-denies unknown capabilities, and isolates tenants', () => {
    fc.assert(
      fc.property(
        fc.anything(),
        fc.oneof(fc.string(), fc.constant('unknown.cap.never_exists'), fc.constant('platform.relay.read_status')),
        fc.anything(),
        fc.anything(),
        (actor, capability, resource, context) => {
          const d1 = authorize(actor, capability, resource, context);
          const d2 = authorize(actor, capability, resource, context);
          expect(d1).toEqual(d2);
          if (capability === 'unknown.cap.never_exists' || typeof capability !== 'string' || capability.length === 0) {
            expect(d1.allow).toBe(false);
          }
        },
      ),
      { numRuns: 150 },
    );

    // Explicit tenant-scope isolation fuzz property: tenant T1 operator NEVER authorized for T2 resources.
    fc.assert(
      fc.property(
        fc.uuid(),
        fc.uuid(),
        (tA, tB) => {
          fc.pre(tA !== tB);
          const decision = authorize(
            { kind: 'operator', id: OP_1.did, roles: ['operator'] },
            'platform.tenant.configure',
            { type: 'tenant', id: tB, tenantId: tB },
            { tenantId: tB, origin: 'remote', surface: 'relay', resolvedScope: `tenant:${tA}`, resolvedRole: 'operator', operation: 'platform.tenant.configure', kind: 'command', now: 1 },
          );
          expect(decision.allow).toBe(false);
          if (!decision.allow) expect(decision.code).toBe('FORBIDDEN');
        },
      ),
      { numRuns: 50 },
    );
  });

  it('TEST-PS-126-09.T04: enforces request-time expiry without sweep, revokes cache on mid-session revocation within <=60s, isolates revoked device keys, re-checks role in-tx, and attaches signed role_statement CID', async () => {
    const h = createHarness({ useRelayAuthz: true, relayCacheTtlMs: 60_000 });
    const mod2 = makeKeypair(99);
    const modRegistry = createCapabilityRegistry([
      ...DEFAULT_CAPABILITY_ENTRIES,
      {
        name: 'security.testfixture.authorize',
        module: 'F16.S01.M01',
        surface: 'relay',
        minRole: 'moderator',
        allowedRoles: ['moderator', 'admin'],
        scopeConstraint: 'relay',
        auditCategory: 'audit_required_write',
      },
    ]);
    const relayAuthzMod = createRelayAuthzPort({
      roleResolver: h.bundle.roles.createRoleResolverPort(h.storage),
      keyStatusPort: h.bundle.roles.createKeyStatusPort(h.storage),
      registry: modRegistry,
      clock: h.clock,
      cacheTtlMs: 60_000,
    });

    await h.runInTx(async (tx) => {
      const b = await h.bundle.roles.bootstrap(tx, { adminKey: ADMIN_1.did, osUser: 'cli' });
      if (!b.ok) return b;
      const g1 = await h.bundle.roles.assignRole(tx, h.adminActor(ADMIN_1.did), {
        subjectDid: MOD_1.did,
        role: 'moderator',
        tenantScope: 'relay',
        expiresInMs: 10_000,
      });
      if (!g1.ok) return g1;
      const g2 = await h.bundle.roles.assignRole(tx, h.adminActor(ADMIN_1.did), {
        subjectDid: mod2.did,
        role: 'moderator',
        tenantScope: 'relay',
        expiresInMs: 3600_000,
      });
      if (!g2.ok) return g2;
      h.bundle.roles.handleKeyStatusEvent(tx, { keyId: 'Md1', subjectDid: mod2.did, status: 'active' });
      h.bundle.roles.handleKeyStatusEvent(tx, { keyId: 'Md2', subjectDid: mod2.did, status: 'active' });
      h.bundle.roles.handleKeyStatusEvent(tx, { keyId: 'MdExp', subjectDid: MOD_1.did, status: 'active' });
      return ok(undefined);
    });

    // MOD_1 allowed on moderation capability BEFORE 10s expiry:
    const allowBefore = await relayAuthzMod.authorize(
      Object.assign({ kind: 'user' as const, id: MOD_1.did, roles: [] }, { keyId: 'MdExp' }),
      'security.testfixture.authorize',
      undefined,
      { tenantId: 'relay', operation: 'op', kind: 'command', origin: 'remote', now: h.clock.now() },
    );
    expect(allowBefore.allow).toBe(true);

    // Advance past cache TTL + 10s expiry without sweep -> request-time resolver denies immediately:
    h.clock.advance(61_000);
    const expiredDecision = await relayAuthzMod.authorize(
      Object.assign({ kind: 'user' as const, id: MOD_1.did, roles: [] }, { keyId: 'MdExp' }),
      'security.testfixture.authorize',
      undefined,
      { tenantId: 'relay', operation: 'op', kind: 'command', origin: 'remote', now: h.clock.now() },
    );
    expect(expiredDecision.allow).toBe(false);

    // Revoke Md1 while Md2 stays active -> Md1 denied (signer_key_revoked), Md2 allowed!
    await h.runInTx((tx) => {
      const a = h.bundle.roles.handleKeyStatusEvent(tx, { keyId: 'Md1', subjectDid: mod2.did, status: 'revoked' });
      return a.ok ? ok(undefined) : a;
    });
    const dMd1 = await relayAuthzMod.authorize(
      Object.assign({ kind: 'user' as const, id: mod2.did, roles: [] }, { keyId: 'Md1' }),
      'security.testfixture.authorize',
      undefined,
      { tenantId: 'relay', operation: 'op', kind: 'command', origin: 'remote', now: h.clock.now() },
    );
    expect(dMd1.allow).toBe(false);
    if (!dMd1.allow) expect(dMd1.params?.['reason']).toBe('signer_key_revoked');

    const dMd2 = await relayAuthzMod.authorize(
      Object.assign({ kind: 'user' as const, id: mod2.did, roles: [] }, { keyId: 'Md2' }),
      'security.testfixture.authorize',
      undefined,
      { tenantId: 'relay', operation: 'op', kind: 'command', origin: 'remote', now: h.clock.now() },
    );
    expect(dMd2.allow).toBe(true);

    // In-tx handler re-check rejects mid-request revoked admin even if pre-tx cache would allow:
    let a2Id = '';
    await h.runInTx(async (tx) => {
      const p2 = await h.bundle.roles.proposeRole(tx, h.adminActor(ADMIN_1.did), {
        subjectDid: ADMIN_2.did,
        role: 'admin',
        tenantScope: 'relay',
      });
      if (!p2.ok) return p2;
      a2Id = p2.value.data.id;
      return h.bundle.roles.revokeRole(tx, h.adminActor(ADMIN_1.did), { assignmentId: a2Id, reason: 'mid_request_revoke' });
    });
    const midReqDenied = await h.runInTx((tx) =>
      h.bundle.roles.assignRole(tx, h.adminActor(ADMIN_2.did), {
        subjectDid: USER_OTHER.did,
        role: 'moderator',
        tenantScope: 'relay',
        expiresInMs: 86_400_000,
      }),
    );
    expect(midReqDenied.ok).toBe(false);
    if (!midReqDenied.ok) expect(midReqDenied.error.code).toBe('FORBIDDEN');

    // Bundle configured with statementSigner generates classrup.security.role_statement/v1 CIDs on grant/revoke:
    const modSigned = makeKeypair(98);
    const signedBundle = createSecurityAuthzBundle({
      storage: h.storage,
      pepper: PEPPER_VAL,
      clock: h.clock,
      statementSigner: { signerDid: RELAY_KEY.did, privateKey: RELAY_KEY.priv },
    });
    const stmtGrant = await h.runInTx((tx) =>
      signedBundle.roles.assignRole(tx, h.adminActor(ADMIN_1.did), {
        subjectDid: modSigned.did,
        role: 'moderator',
        tenantScope: 'relay',
        expiresInMs: 86_400_000,
      }),
    );
    expect(stmtGrant.ok).toBe(true);
    if (stmtGrant.ok) {
      expect(stmtGrant.value.data.statementId).toMatch(/^sha256-[0-9a-f]{32}$/);
      expect(stmtGrant.value.assignedEvents[0]?.statementCid).toBe(stmtGrant.value.data.statementId);
    }

    const keyStatusPort = h.bundle.roles.createKeyStatusPort(h.storage);
    expect(await keyStatusPort.keyStatus('Md2')).toBe('active');
  });

  it('TEST-PS-126-09.T05: verifies contract schemas and Ed25519 signatures on role_statement, audit_anchor (relay key), and role_approval (approver key)', async () => {
    const h = createHarness();
    const roleStmt = signRoleStatement(
      {
        schema: 'classrup.security.role_statement/v1',
        id: 'stmt_role_001',
        statementType: 'grant',
        issuerDid: RELAY_KEY.did,
        subjectDid: OP_1.did,
        tenantScope: `tenant:${TENANT_T1}`,
        role: 'operator',
        issuedAt: h.clock.iso(),
      },
      RELAY_KEY.priv,
    );
    expect(verifyRoleStatementSignature(roleStmt)).toBe(true);
    expect(verifyRoleStatementSignature({ ...roleStmt, tenantScope: 'tenant:tampered' })).toBe(false);

    const anchorStmt = signAuditAnchorStatement(
      {
        schema: 'classrup.security.audit_anchor/v1',
        id: 'stmt_anchor_001',
        seqFrom: 1,
        seqTo: 1000,
        rootHash: 'a'.repeat(64),
        publishedAt: h.clock.iso(),
        signerDid: RELAY_KEY.did,
      },
      RELAY_KEY.priv,
    );
    expect(verifyAuditAnchorSignature(anchorStmt)).toBe(true);
    expect(verifyAuditAnchorSignature({ ...anchorStmt, seqTo: 999 })).toBe(false);

    const approvalStmt = signRoleApproval(
      {
        schema: 'classrup.security.role_approval/v1',
        id: 'stmt_approval_001',
        assignmentId: 'ra_1',
        approverDid: ADMIN_2.did,
        subjectDid: ADMIN_3.did,
        tenantScope: 'relay',
        role: 'admin',
        approvedAt: h.clock.iso(),
      },
      ADMIN_2.priv,
    );
    expect(verifyRoleApprovalSignature(approvalStmt, { assignmentId: 'ra_1', role: 'admin' })).toBe(true);
    expect(verifyRoleApprovalSignature({ ...approvalStmt, subjectDid: ADMIN_1.did })).toBe(false);

    // Commands, queries, and events match F16.S01.M01 naming contracts.
    expect(h.bundle.commands.map((c) => c.name)).toHaveLength(6);
    expect(h.bundle.queries.map((q) => q.name)).toHaveLength(4);
    expect(h.bundle.events.map((e) => e.type)).toEqual(['security.role.assigned', 'security.role.revoked']);
    expect(h.bundle.subscribers).toHaveLength(6);
    expect(SECURITY_CLASSIFICATION_MAPS.AuditEntry.actorKey).toBe('PS');
  });

  it('TEST-PS-126-09.T06: handles session.revoked, moderation events, contested portable_doc for A2 (lastAdmin=false), and legal_hold placed/released', async () => {
    const h = createHarness({ useRelayAuthz: true, relayCacheTtlMs: 60_000 });
    await h.runInTx(async (tx) => {
      await h.bundle.roles.bootstrap(tx, { adminKey: ADMIN_1.did, osUser: 'root' });
      const p2 = await h.bundle.roles.proposeRole(tx, h.adminActor(ADMIN_1.did), {
        subjectDid: ADMIN_2.did,
        role: 'admin',
        tenantScope: 'relay',
      });
      if (!p2.ok) return p2;
      // Add an audit entry for USER_M that was recorded 400 days ago:
      const now = h.clock.now();
      h.clock.set(now - 400 * 86_400_000);
      h.bundle.audit.appendEntry(tx, {
        actorIdentifier: USER_M.did,
        capability: 'vault.item.write',
        outcome: 'allow',
      });
      h.clock.set(now);
      return ok(undefined);
    });

    // Trigger session.revoked & moderation events directly via subscriber handlers:
    const subSession = h.bundle.subscribers.find((s) => s.name === 'security.session_revoked')!;
    const subPortable = h.bundle.subscribers.find((s) => s.name === 'security.portable_doc_published')!;
    const subMod = h.bundle.subscribers.find((s) => s.name === 'security.moderation_applied')!;
    const subHoldPlace = h.bundle.subscribers.find((s) => s.name === 'security.legal_hold_placed')!;
    const subHoldRel = h.bundle.subscribers.find((s) => s.name === 'security.legal_hold_released')!;

    await h.runInTx(async (tx) => {
      const dummyEnv = (payload: unknown) => ({
        eventId: 'e1',
        type: 'x.y.z',
        version: 1,
        privacy: 'P1' as const,
        tenantId: 'default',
        aggregate: { type: 'x', id: '1' },
        revision: 1,
        occurredAt: h.clock.iso(),
        correlationId: 'c1',
        causationId: 'c1',
        actor: { kind: 'system' as const, id: 'sys' },
        provenance: { origin: 'local:test', sig: null },
        payload,
      });
      const emitList: unknown[] = [];
      const ctx = {
        tx,
        clock: h.clock,
        logger: h.logger,
        metrics: h.metrics,
        correlationId: 'c1',
        causationId: 'c1',
        actor: h.sysActor,
        emit: (_def: unknown, inp: unknown) => {
          emitList.push(inp);
          return dummyEnv(inp) as never;
        },
      } as never;

      await subSession.handler(ctx, dummyEnv({ subjectDid: ADMIN_2.did }));
      await subMod.handler(ctx, dummyEnv({ subjectDid: ADMIN_2.did }));
      await subPortable.handler(ctx, dummyEnv({ did: ADMIN_2.did, status: 'contested' }));

      expect(emitList.some((x) => (x as { payload: { reason: string; lastAdmin: boolean } }).payload.reason === 'subject_contested' && !(x as { payload: { lastAdmin: boolean } }).payload.lastAdmin)).toBe(true);

      // Legal hold exempts USER_M's old audit entry from RET-AUDIT sweep:
      await subHoldPlace.handler(ctx, dummyEnv({ subjectDid: USER_M.did, holdId: 'hold-1' }));
      const heldSweep = h.bundle.audit.enforceRetention(tx, { retentionDays: 365 });
      expect(heldSweep.ok).toBe(true);
      if (heldSweep.ok) {
        expect(heldSweep.value.skippedLegalHold).toBe(true);
        expect(heldSweep.value.purgedCount).toBe(0);
      }

      // Release hold -> old row gets purged:
      await subHoldRel.handler(ctx, dummyEnv({ subjectDid: USER_M.did }));
      const openSweep = h.bundle.audit.enforceRetention(tx, { retentionDays: 365 });
      expect(openSweep.ok).toBe(true);
      if (openSweep.ok) {
        expect(openSweep.value.purgedCount).toBe(1);
      }
      return ok(undefined);
    });
  });

  it('TEST-PS-126-09.T07: rejects privilege escalation, self-grant, sole admin self-revoke (SECURITY_LAST_ADMIN), cross-tenant operator, and R1 assign', async () => {
    const h = createHarness({ useRelayAuthz: true });
    await h.runInTx(async (tx) => {
      const b = await h.bundle.roles.bootstrap(tx, {
        tenantId: TENANT_T1,
        operatorKeys: [OP_1.did],
        adminKey: ADMIN_1.did,
        osUser: 'cli',
      });
      if (!b.ok) return b;
      await h.bundle.roles.assignRole(tx, h.adminActor(ADMIN_1.did), {
        subjectDid: MOD_1.did,
        role: 'moderator',
        tenantScope: 'relay',
        expiresInMs: 86_400_000,
      });
      await h.bundle.roles.assignRole(tx, h.adminActor(ADMIN_1.did), {
        subjectDid: RELAY_OP_1.did,
        role: 'relay_operator',
        tenantScope: 'relay',
        expiresInMs: 86_400_000,
      });
      h.bundle.roles.handleKeyStatusEvent(tx, { keyId: 'admK1', subjectDid: ADMIN_1.did, status: 'active' });
      h.bundle.roles.handleKeyStatusEvent(tx, { keyId: 'memK1', subjectDid: USER_M.did, status: 'active' });
      h.bundle.roles.handleKeyStatusEvent(tx, { keyId: 'modK1', subjectDid: MOD_1.did, status: 'active' });
      h.bundle.roles.handleKeyStatusEvent(tx, { keyId: 'ropK1', subjectDid: RELAY_OP_1.did, status: 'active' });
      return ok(b.value.data.adminAssignment?.id);
    });

    // Member assigns role -> FORBIDDEN
    const rMem = await h.bus.dispatch(
      h.remoteCtx(Object.assign({ kind: 'user' as const, id: USER_M.did, roles: ['member'] }, { keyId: 'memK1' })),
      'security.roleassignment.assign',
      {
        subjectDid: USER_OTHER.did,
        role: 'moderator',
        tenantScope: 'relay',
        expiresInMs: 86_400_000,
      },
    );
    expect(rMem.ok).toBe(false);
    if (!rMem.ok) expect(rMem.error.code).toBe('FORBIDDEN');

    // Moderator reads audit -> FORBIDDEN
    const rMod = await h.bus.query(
      h.remoteCtx(Object.assign({ kind: 'user' as const, id: MOD_1.did, roles: [] }, { keyId: 'modK1' })),
      'security.auditentry.list',
      {},
    );
    expect(rMod.ok).toBe(false);
    if (!rMod.ok) expect(rMod.error.code).toBe('FORBIDDEN');

    // Relay operator assigns roles -> FORBIDDEN
    const rRelOp = await h.bus.dispatch(
      h.remoteCtx(Object.assign({ kind: 'user' as const, id: RELAY_OP_1.did, roles: [] }, { keyId: 'ropK1' })),
      'security.roleassignment.assign',
      {
        subjectDid: USER_OTHER.did,
        role: 'moderator',
        tenantScope: 'relay',
        expiresInMs: 86_400_000,
      },
    );
    expect(rRelOp.ok).toBe(false);
    if (!rRelOp.ok) expect(rRelOp.error.code).toBe('FORBIDDEN');

    // Sole admin revokes self -> SECURITY_LAST_ADMIN
    const listA = await h.bus.query(
      h.remoteCtx(Object.assign(h.adminActor(ADMIN_1.did), { keyId: 'admK1' })),
      'security.roleassignment.list',
      { subjectDid: ADMIN_1.did },
    );
    expect(listA.ok).toBe(true);
    if (!listA.ok) return;
    const admin1Id = (listA.value.value as { items: Array<{ id: string }> }).items[0]!.id;
    const lastAdminRev = await h.bus.dispatch(
      h.remoteCtx(Object.assign(h.adminActor(ADMIN_1.did), { keyId: 'admK1' })),
      'security.roleassignment.revoke',
      {
        assignmentId: admin1Id,
        reason: 'self revoke',
      },
    );
    expect(lastAdminRev.ok).toBe(false);
    if (!lastAdminRev.ok) expect(lastAdminRev.error.code).toBe('SECURITY_LAST_ADMIN');

    // fast-check invariant: non-admin role cannot pass assignRole capability.
    fc.assert(
      fc.property(fc.constantFrom('member', 'moderator', 'operator', 'relay_operator'), (role) => {
        const d = authorize({ kind: 'user', id: USER_M.did, roles: [role] }, 'security.roleassignment.assign', undefined, {
          tenantId: 'relay',
          origin: 'remote',
          operation: 'security.roleassignment.assign',
          kind: 'command',
          now: 1,
        });
        expect(d.allow).toBe(false);
      }),
    );
  });

  it('TEST-PS-126-09.T08: authorizeStatement enforces RoleResolverPort, StatementRoleResolverPort & KeyStatusPort and ignores untrusted role hints', async () => {
    const rolePort: RoleResolverPort = {
      roleFor: async (did) => (did === OP_1.did ? 'moderator' : null),
    };
    const stmtRolePort = {
      roleFor: async (type: string) =>
        type === 'classrup.moderation.decision/v1'
          ? ('moderator' as const)
          : type === 'classrup.bazaar.offer_decision/v1'
            ? ('author' as const)
            : null,
    };
    const keyPort: KeyStatusPort = {
      keyStatus: async (kid) => (kid === 'revoked_k1' ? 'revoked' : kid === 'active_k2' ? 'active' : 'unknown'),
    };

    // Non-author / missing role -> Quarantine(signer_role_invalid) even with spoofed hint.
    const rNoRole = await authorizeStatement(
      { type: 'classrup.moderation.decision/v1', issuerDid: USER_M.did, keyId: 'active_k2', tenantScope: 'relay' },
      { roleHint: 'admin', isModerator: true, trustedRole: 'admin' },
      { roleResolverPort: rolePort, statementRoleResolverPort: stmtRolePort, keyStatusPort: keyPort },
    );
    expect(rNoRole).toEqual({ outcome: 'Quarantine', statusReason: 'signer_role_invalid' });

    // Revoked device key -> Quarantine(signer_key_revoked).
    const rRevKey = await authorizeStatement(
      { type: 'classrup.moderation.decision/v1', issuerDid: OP_1.did, keyId: 'revoked_k1', tenantScope: 'relay' },
      { roleHint: 'admin' },
      { roleResolverPort: rolePort, statementRoleResolverPort: stmtRolePort, keyStatusPort: keyPort },
    );
    expect(rRevKey).toEqual({ outcome: 'Quarantine', statusReason: 'signer_key_revoked' });

    // Caller hints weaker OR stronger role than capability requires: ignored.
    const rWeakCap = await authorizeStatement(
      { issuerDid: OP_1.did, keyId: 'active_k2', tenantScope: 'relay', capability: 'security.roleassignment.assign' },
      { expectedRole: 'member', roleHint: 'admin' },
      { roleResolverPort: rolePort, keyStatusPort: keyPort },
    );
    expect(rWeakCap).toEqual({ outcome: 'Quarantine', statusReason: 'signer_role_invalid' });

    // Spoofed statement.requiredRole or missing statement type/resolver fails closed (MEDIUM-4):
    const rSpoofedStmt = await authorizeStatement(
      Object.assign(
        { issuerDid: OP_1.did, keyId: 'active_k2', tenantScope: 'relay' },
        { requiredRole: 'member' },
      ),
      {},
      { roleResolverPort: rolePort, statementRoleResolverPort: stmtRolePort, keyStatusPort: keyPort },
    );
    expect(rSpoofedStmt).toEqual({ outcome: 'Quarantine', statusReason: 'signer_role_invalid' });

    const rUnknownType = await authorizeStatement(
      { type: 'classrup.unknown.stmt/v1', issuerDid: OP_1.did, keyId: 'active_k2', tenantScope: 'relay' },
      {},
      { roleResolverPort: rolePort, statementRoleResolverPort: stmtRolePort, keyStatusPort: keyPort },
    );
    expect(rUnknownType).toEqual({ outcome: 'Quarantine', statusReason: 'signer_role_invalid' });

    const rNoStmtResolver = await authorizeStatement(
      { type: 'classrup.moderation.decision/v1', issuerDid: OP_1.did, keyId: 'active_k2', tenantScope: 'relay' },
      {},
      { roleResolverPort: rolePort, keyStatusPort: keyPort },
    );
    expect(rNoStmtResolver).toEqual({ outcome: 'Quarantine', statusReason: 'signer_role_invalid' });

    // Author-only statement fails for non-author and accepts matching listingAuthor:
    const rWrongAuthor = await authorizeStatement(
      { type: 'classrup.bazaar.offer_decision/v1', issuerDid: OP_1.did, keyId: 'active_k2', tenantScope: 'relay' },
      { listingAuthor: ADMIN_1.did, roleHint: 'admin' },
      { roleResolverPort: rolePort, statementRoleResolverPort: stmtRolePort, keyStatusPort: keyPort },
    );
    expect(rWrongAuthor).toEqual({ outcome: 'Quarantine', statusReason: 'signer_role_invalid' });

    const rRightAuthor = await authorizeStatement(
      { type: 'classrup.bazaar.offer_decision/v1', issuerDid: OP_1.did, keyId: 'active_k2', tenantScope: 'relay' },
      { listingAuthor: OP_1.did },
      { roleResolverPort: rolePort, statementRoleResolverPort: stmtRolePort, keyStatusPort: keyPort },
    );
    expect(rRightAuthor).toEqual({ outcome: 'Accept' });

    // Valid active key and role resolved via StatementRoleResolverPort -> Accept.
    const rOk = await authorizeStatement(
      { type: 'classrup.moderation.decision/v1', issuerDid: OP_1.did, keyId: 'active_k2', tenantScope: 'relay' },
      {},
      { roleResolverPort: rolePort, statementRoleResolverPort: stmtRolePort, keyStatusPort: keyPort },
    );
    expect(rOk).toEqual({ outcome: 'Accept' });
  });

  it('TEST-PS-126-09.T09: real SQLite UPDATE/DELETE triggers abort append-only, prefix/middle/tail tamper detected with exact breakAtSeq + residual window', () => {
    const db = new DatabaseSync(':memory:');
    try {
      for (const m of SECURITY_SQL_MIGRATIONS) db.exec(m.sql);

      const pepper = createSecret(PEPPER_VAL, {
        name: 'AUDIT_PEPPER',
        source: 'memory',
        loadedAt: '2026-12-10T10:00:00.000Z',
        kind: 'comparison',
      });
      const actorKey = computeActorKey(pepper, ADMIN_1.did);
      const entries: AuditEntry[] = [];
      let prev = AUDIT_GENESIS_PREV_HASH;
      for (let seq = 1; seq <= 10; seq += 1) {
        const base: Omit<AuditEntry, 'entryHash'> = {
          id: `aud_${seq}`,
          seq,
          occurredAt: '2026-12-10T10:00:00.000Z',
          recordedAt: '2026-12-10T10:00:00.000Z',
          actorKey,
          capability: 'security.roleassignment.assign',
          outcome: 'allow',
          coalescedCount: 1,
          prevHash: prev,
        };
        const entryHash = computeAuditEntryHash(base);
        const full = { ...base, entryHash };
        entries.push(full);
        prev = entryHash;
        db.prepare(
          `INSERT INTO security_audit_entry (id, seq, occurred_at, recorded_at, actor_key, capability, outcome, coalesced_count, prev_hash, entry_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(full.id, full.seq, full.occurredAt, full.recordedAt, full.actorKey, full.capability, full.outcome, 1, full.prevHash, full.entryHash);
      }

      // Raw SQL UPDATE & DELETE must abort with 'append-only' trigger error.
      expect(() => db.exec(`UPDATE security_audit_entry SET capability = 'tampered' WHERE seq = 3`)).toThrow(/append-only/);
      expect(() => db.exec(`DELETE FROM security_audit_entry WHERE seq = 3`)).toThrow(/append-only/);

      const anchorStmt = signAuditAnchorStatement(
        {
          schema: 'classrup.security.audit_anchor/v1',
          id: 'anc_5',
          seqFrom: 1,
          seqTo: 5,
          rootHash: entries[4]!.entryHash,
          publishedAt: '2026-12-10T10:00:00.000Z',
          signerDid: RELAY_KEY.did,
        },
        RELAY_KEY.priv,
      );
      const anchor: AuditAnchor = {
        id: 'anc_5',
        seqFrom: 1,
        seqTo: 5,
        rootHash: entries[4]!.entryHash,
        publishedAt: anchorStmt.publishedAt,
        signerDid: anchorStmt.signerDid,
        signature: anchorStmt.signature,
        statementId: anchorStmt.id,
      };

      // Clean verification + residual window [6..10]:
      const okCheck = verifyAuditChain(entries, { anchors: [anchor] });
      expect(okCheck.status).toBe('ok');
      expect(okCheck.residualWindow).toEqual({ seqFrom: 6, seqTo: 10, count: 5 });

      // Remove a middle entry -> sequence gap reported at seq 4.
      const missingMid = entries.filter((e) => e.seq !== 3);
      const midBroken = verifyAuditChain(missingMid, { anchors: [anchor] });
      expect(midBroken.status).toBe('broken');
      expect(midBroken.breakAtSeq).toBe(4);

      // Tail truncated BEFORE last anchor -> detected!
      const truncBeforeAnchor = entries.slice(0, 3);
      const truncBroken = verifyAuditChain(truncBeforeAnchor, { anchors: [anchor] });
      expect(truncBroken.status).toBe('broken');
      expect(truncBroken.reason).toBe('tail_truncated_before_anchor');

      // [HIGH-4] Prefix truncation deleting seq=1..4 or seq=1..5 MUST fail closed:
      const prefixTrunc4 = verifyAuditChain(entries.slice(4), { anchors: [anchor] });
      expect(prefixTrunc4.status).toBe('broken');
      expect(prefixTrunc4.reason).toBe('prefix_truncated');

      const prefixTrunc5 = verifyAuditChain(entries.slice(5), { anchors: [anchor] });
      expect(prefixTrunc5.status).toBe('broken');
      expect(prefixTrunc5.reason).toBe('prefix_truncated');

      // Even with explicit expectedFirstSeq=6 & expectedPrevHash, anchor 1..5 catches missing anchor entry!
      const missingAnchorEntry = verifyAuditChain(entries.slice(5), {
        expectedFirstSeq: 6,
        expectedPrevHash: entries[4]!.entryHash,
        anchors: [anchor],
      });
      expect(missingAnchorEntry.status).toBe('broken');
      expect(['prefix_truncated', 'anchor_entry_missing']).toContain(missingAnchorEntry.reason);

      // With explicit purge-boundary anchor / expectedPrevHash (post-retention), residual window verifies ok:
      const postPurgeOk = verifyAuditChain(entries.slice(5), {
        expectedFirstSeq: 6,
        expectedPrevHash: entries[4]!.entryHash,
      });
      expect(postPurgeOk.status).toBe('ok');
      expect(postPurgeOk.verifiedCount).toBe(5);

      // fast-check fuzzing: tampering any field at arbitrary index idx triggers exact breakAtSeq = idx + 1.
      fc.assert(
        fc.property(fc.integer({ min: 0, max: entries.length - 1 }), (idx) => {
          const clone = entries.map((e, i) => (i === idx ? { ...e, outcome: 'deny' as const } : e));
          const v = verifyAuditChain(clone);
          expect(v.status).toBe('broken');
          expect(v.breakAtSeq).toBe(idx + 1);
        }),
        { numRuns: 20 },
      );
    } finally {
      db.close();
    }
  });

  it('TEST-PS-126-09.T10: audit store failure during a state-changing command fails closed with DEPENDENCY_UNAVAILABLE and leaves no partial state change', async () => {
    const h = createHarness();
    await h.bus.dispatch(h.localCtx(h.sysActor), 'security.roleassignment.bootstrap', {
      adminKey: ADMIN_1.did,
      osUser: 'cli',
    });

    // Inject failing auditEntryRepo put inside transaction wrapper:
    const res = await h.runInTx(async (tx) => {
      const wrappedTx: WriteScope = {
        ...tx,
        repo: ((def: unknown) => {
          const inner = tx.repo(def as never);
          if (def === auditEntryRepo) {
            return {
              ...inner,
              put: () => err(appError('DEPENDENCY_UNAVAILABLE')),
            };
          }
          return inner;
        }) as WriteScope['repo'],
      };
      return h.bundle.roles.assignRole(wrappedTx, h.adminActor(ADMIN_1.did), {
        subjectDid: OP_1.did,
        role: 'operator',
        tenantScope: `tenant:${TENANT_T1}`,
        expiresInMs: 86_400_000,
      });
    });

    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('DEPENDENCY_UNAVAILABLE');

    // Rollback verified: OP_1 MUST NOT exist in role assignments!
    const listRes = await h.bus.query(h.localCtx(), 'security.roleassignment.list', { subjectDid: OP_1.did });
    expect(listRes.ok).toBe(true);
    if (listRes.ok) {
      expect((listRes.value.value as { items: unknown[] }).items).toHaveLength(0);
    }
  });

  it('TEST-PS-126-09.T11: replaying the same Idempotency-Key on assign returns original assignment and writes at most one deduplicated audit entry', async () => {
    const h = createHarness();
    await h.bus.dispatch(h.localCtx(h.sysActor), 'security.roleassignment.bootstrap', {
      adminKey: ADMIN_1.did,
      osUser: 'cli',
    });

    const input = {
      subjectDid: MOD_1.did,
      role: 'moderator',
      tenantScope: 'relay',
      expiresInMs: 86_400_000,
      idempotencyKey: 'idem-key-mod-1',
    };

    const r1 = await h.bus.dispatch(h.localCtx(), 'security.roleassignment.assign', input);
    const r2 = await h.bus.dispatch(h.localCtx(), 'security.roleassignment.assign', input);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    if (!r1.ok || !r2.ok) return;
    expect((r1.value.value as { id: string }).id).toBe((r2.value.value as { id: string }).id);

    const audits = await h.bus.query(h.localCtx(), 'security.auditentry.list', {
      capability: 'security.roleassignment.assign',
    });
    expect(audits.ok).toBe(true);
    if (audits.ok) {
      expect((audits.value.value as { items: unknown[] }).items).toHaveLength(1);
    }
  });

  it('TEST-PS-126-09.T12: 1000 identical read denials coalesce into 1 row with coalescedCount=1000 while writes emit 1000 rows (and bounded max 1000 keys)', async () => {
    const h = createHarness();

    for (let i = 0; i < 1000; i += 1) {
      h.bundle.audit.bufferReadDenial({
        actorIdentifier: USER_M.did,
        capability: 'security.auditentry.list',
        resourceType: 'AuditEntry',
        resourceId: 'log',
        errorCode: 'FORBIDDEN',
        occurredAtMs: h.clock.now() + i * 10,
      });
    }
    expect(h.bundle.audit.pendingCoalesceCount()).toBe(1);

    h.clock.advance(60_000);
    await h.runInTx((tx) => {
      const fl = h.bundle.audit.flushBufferedDenials(tx, { onlyExpired: true });
      if (!fl.ok) return fl;
      expect(fl.value).toHaveLength(1);
      expect(fl.value[0]!.coalescedCount).toBe(1000);
      return ok(undefined);
    });

    // Test bounded 1,000-key cap on distinct keys:
    for (let k = 0; k < 1005; k += 1) {
      h.bundle.audit.bufferReadDenial({
        actorIdentifier: `actor-${k}`,
        capability: 'security.auditentry.list',
        errorCode: 'FORBIDDEN',
      });
    }
    expect(h.bundle.audit.pendingCoalesceCount()).toBe(1000);

    // State-changing / direct audit appends NEVER coalesce:
    await h.runInTx((tx) => {
      for (let w = 0; w < 50; w += 1) {
        const app = h.bundle.audit.appendEntry(tx, {
          actorIdentifier: USER_M.did,
          capability: 'security.roleassignment.assign',
          outcome: 'deny',
          errorCode: 'FORBIDDEN',
        });
        if (!app.ok) return app;
      }
      return ok(undefined);
    });
    const listDenies = await h.bus.query(h.localCtx(), 'security.auditentry.list', {
      capability: 'security.roleassignment.assign',
    });
    expect(listDenies.ok).toBe(true);
    if (listDenies.ok) {
      expect((listDenies.value.value as { items: unknown[] }).items).toHaveLength(50);
    }
  });

  it('TEST-PS-126-09.T13: verifies 100000-entry chain under 10s, publishes anchor at 1000 entries, and runs 5000 authorize calls smoothly', async () => {
    const tAuth = performance.now();
    for (let i = 0; i < 5_000; i += 1) {
      const dec = authorize(
        { kind: 'user', id: ADMIN_1.did, roles: ['admin'] },
        'security.roleassignment.assign',
        undefined,
        { tenantId: 'relay', origin: 'remote', operation: 'security.roleassignment.assign', kind: 'command', now: i },
      );
      if (!dec.allow) throw new Error('expected allow');
    }
    expect(performance.now() - tAuth).toBeLessThan(2_000);

    // Build and verify 100,000 chained audit entries quickly (< 10s requirement):
    const entries: AuditEntry[] = new Array(100_000);
    const pepper = createSecret(PEPPER_VAL, {
      name: 'AUDIT_PEPPER',
      source: 'memory',
      loadedAt: '2026-12-10T10:00:00.000Z',
      kind: 'comparison',
    });
    const aKey = computeActorKey(pepper, ADMIN_1.did);
    let prev = AUDIT_GENESIS_PREV_HASH;
    for (let seq = 1; seq <= 100_000; seq += 1) {
      const base: Omit<AuditEntry, 'entryHash'> = {
        id: `a${seq}`,
        seq,
        occurredAt: '2026-12-10T10:00:00.000Z',
        recordedAt: '2026-12-10T10:00:00.000Z',
        actorKey: aKey,
        capability: 'vault.item.write',
        outcome: 'allow',
        coalescedCount: 1,
        prevHash: prev,
      };
      const entryHash = computeAuditEntryHash(base);
      entries[seq - 1] = { ...base, entryHash };
      prev = entryHash;
    }
    const tVerify0 = performance.now();
    const verify100k = verifyAuditChain(entries);
    const verifyMs = performance.now() - tVerify0;
    expect(verify100k.status).toBe('ok');
    expect(verify100k.verifiedCount).toBe(100_000);
    expect(verifyMs).toBeLessThan(10_000);

    // 1,000 entries trigger automatic anchor publication & gauge reset inside storage:
    const h = createHarness();
    await h.runInTx((tx) => {
      for (let i = 0; i < 1000; i += 1) {
        const res = h.bundle.audit.appendEntry(tx, {
          actorIdentifier: ADMIN_1.did,
          capability: 'security.roleassignment.assign',
          outcome: 'allow',
        });
        if (!res.ok) return res;
      }
      const anc = h.bundle.audit.maybePublishAnchor(tx);
      if (!anc.ok) return anc;
      expect(anc.value?.seqFrom).toBe(1);
      expect(anc.value?.seqTo).toBe(1000);
      return ok(undefined);
    });
    expect(h.metrics.value('classrup_security_audit_entries_since_anchor')).toBe(0);
  });

  it('TEST-PS-126-09.T14: startup capability registry covers all commands/queries and rejects missing or duplicate definitions', () => {
    const h = createHarness();
    const check = loadCapabilitiesFromDefinitions([...h.bundle.commands, ...h.bundle.queries]);
    expect(check.ok).toBe(true);

    const missingCap = loadCapabilitiesFromDefinitions([{ name: 'security.nonexistent.cmd', capability: 'security.nonexistent.cmd' }]);
    expect(missingCap.ok).toBe(false);

    const dupEntry: CapabilityDefinitionEntry = {
      name: 'security.roleassignment.assign',
      module: 'F16.S01.M01',
      surface: 'shared',
      minRole: 'admin',
      auditCategory: 'audit_privileged',
    };
    expect(() => createCapabilityRegistry([dupEntry, dupEntry])).toThrow(/Duplicate capability/);
  });

  it('TEST-PS-126-09.T15: export & import keep chain verifiable and force imported roles to imported_inactive until admin activate_import', async () => {
    const h1 = createHarness();
    await h1.bus.dispatch(h1.localCtx(h1.sysActor), 'security.roleassignment.bootstrap', {
      adminKey: ADMIN_1.did,
      osUser: 'cli',
    });
    await h1.bus.dispatch(h1.localCtx(), 'security.roleassignment.assign', {
      subjectDid: MOD_1.did,
      role: 'moderator',
      tenantScope: 'relay',
      expiresInMs: 86_400_000,
    });

    let exportedRoles: unknown[] = [];
    let exportedEntries: AuditEntry[] = [];
    await h1.runInTx((tx) => {
      const r = h1.bundle.roles.exportAssignments(tx);
      const a = h1.bundle.audit.exportEntries(tx);
      if (!r.ok) return r;
      if (!a.ok) return a;
      exportedRoles = [...r.value];
      exportedEntries = [...a.value];
      return ok(undefined);
    });
    expect(verifyAuditChain(exportedEntries).status).toBe('ok');

    // Import into fresh relay h2 (with new admin ADMIN_2):
    const h2 = createHarness();
    await h2.bus.dispatch(h2.localCtx(h2.sysActor), 'security.roleassignment.bootstrap', {
      adminKey: ADMIN_2.did,
      osUser: 'cli',
    });

    let importedModId = '';
    await h2.runInTx((tx) => {
      const imp = h2.bundle.roles.importAssignments(tx, exportedRoles);
      if (!imp.ok) return imp;
      const list = h2.bundle.roles.listAssignments(tx, { subjectDid: MOD_1.did });
      if (!list.ok) return list;
      expect(list.value.items[0]!.status).toBe('imported_inactive');
      importedModId = list.value.items[0]!.id;
      return ok(undefined);
    });

    // Activate import requires admin & validates V01/V02:
    const actRes = await h2.bus.dispatch(h2.localCtx(h2.adminActor(ADMIN_2.did)), 'security.roleassignment.activate_import', {
      assignmentId: importedModId,
    });
    expect(actRes.ok).toBe(true);
    if (actRes.ok) {
      expect((actRes.value.value as { status: string }).status).toBe('active');
    }
  });

  it('TEST-PS-126-09.T16: fresh relay rejects assign; CLI bootstrap creates A1; second bootstrap without reason fails; break-glass with 30-char reason emits breakGlass=true; HTTP rejected', async () => {
    const h = createHarness({ useRelayAuthz: true });

    // Fresh relay rejects assign when no admin exists:
    const freshAssign = await h.bus.dispatch(h.remoteCtx({ kind: 'user', id: ADMIN_1.did, roles: [] }), 'security.roleassignment.assign', {
      subjectDid: MOD_1.did,
      role: 'moderator',
      tenantScope: 'relay',
      expiresInMs: 86_400_000,
    });
    expect(freshAssign.ok).toBe(false);
    if (!freshAssign.ok) expect(freshAssign.error.code).toBe('FORBIDDEN');

    // Bootstrap over remote HTTP rejected (NOT_FOUND / unavailable on remote origin):
    const remoteBoot = await h.bus.dispatch(h.remoteCtx(h.sysActor), 'security.roleassignment.bootstrap', {
      adminKey: ADMIN_1.did,
      osUser: 'ops',
    });
    expect(remoteBoot.ok).toBe(false);
    if (!remoteBoot.ok) expect(remoteBoot.error.code).toBe('NOT_FOUND');

    // CLI bootstrap creates A1 with OS user audited:
    const boot1 = await h.bus.dispatch(h.localCtx(h.sysActor), 'security.roleassignment.bootstrap', {
      adminKey: ADMIN_1.did,
      osUser: 'alice-ops',
    });
    expect(boot1.ok).toBe(true);

    // Second bootstrap without break-glass refused:
    const boot2 = await h.bus.dispatch(h.localCtx(h.sysActor), 'security.roleassignment.bootstrap', {
      adminKey: ADMIN_2.did,
      osUser: 'alice-ops',
    });
    expect(boot2.ok).toBe(false);
    if (!boot2.ok) expect(boot2.error.code).toBe('SECURITY_BOOTSTRAP_REFUSED');

    // Break-glass with >= 20 code points succeeds with breakGlass=true event:
    const bootBg = await h.bus.dispatch(h.localCtx(h.sysActor), 'security.roleassignment.bootstrap', {
      adminKey: ADMIN_2.did,
      osUser: 'alice-ops',
      breakGlassReason: 'Primary hardware token lost during incident 42',
    });
    expect(bootBg.ok).toBe(true);
    await h.deliverAllOutbox();
    const bgEvent = h.sink.events.find((e) => e.type === 'security.role.assigned' && (e.payload as { breakGlass?: boolean }).breakGlass === true);
    expect(bgEvent).toBeDefined();
  });

  it('TEST-PS-126-09.T17: two-person admin propose/approve within 24h vs expired 25h proposal vs assign without signed approval vs proposer-signed approval', async () => {
    const h = createHarness();
    await h.bus.dispatch(h.localCtx(h.sysActor), 'security.roleassignment.bootstrap', {
      adminKey: ADMIN_1.did,
      osUser: 'cli',
    });

    // Propose ADMIN_2 while only 1 admin exists -> immediately active!
    const p2 = await h.bus.dispatch(h.localCtx(h.adminActor(ADMIN_1.did)), 'security.roleassignment.propose', {
      subjectDid: ADMIN_2.did,
      role: 'admin',
      tenantScope: 'relay',
    });
    expect(p2.ok).toBe(true);
    if (p2.ok) expect((p2.value.value as { status: string }).status).toBe('active');

    // Now >= 2 admins exist: propose ADMIN_3 -> pending_approval with 24h deadline:
    const p3 = await h.bus.dispatch(h.localCtx(h.adminActor(ADMIN_1.did)), 'security.roleassignment.propose', {
      subjectDid: ADMIN_3.did,
      role: 'admin',
      tenantScope: 'relay',
    });
    expect(p3.ok).toBe(true);
    if (!p3.ok) return;
    const p3Rec = p3.value.value as { id: string; status: string };
    expect(p3Rec.status).toBe('pending_approval');

    // Proposer ADMIN_1 cannot self-approve -> SECURITY_APPROVAL_REQUIRED:
    const selfApp = await h.bus.dispatch(h.localCtx(h.adminActor(ADMIN_1.did)), 'security.roleassignment.approve', {
      assignmentId: p3Rec.id,
      approvalSignature: signRoleApproval(
        {
          schema: 'classrup.security.role_approval/v1',
          id: 'app_self',
          assignmentId: p3Rec.id,
          approverDid: ADMIN_1.did,
          subjectDid: ADMIN_3.did,
          tenantScope: 'relay',
          role: 'admin',
          approvedAt: h.clock.iso(),
        },
        ADMIN_1.priv,
      ),
    });
    expect(selfApp.ok).toBe(false);
    if (!selfApp.ok) expect(selfApp.error.code).toBe('SECURITY_APPROVAL_REQUIRED');

    // Assign naming approvedBy WITHOUT signed approval -> SECURITY_APPROVAL_REQUIRED:
    const badAssign = await h.bus.dispatch(h.localCtx(h.adminActor(ADMIN_1.did)), 'security.roleassignment.assign', {
      subjectDid: ADMIN_3.did,
      role: 'admin',
      tenantScope: 'relay',
      approvedBy: ADMIN_2.did,
    });
    expect(badAssign.ok).toBe(false);
    if (!badAssign.ok) expect(badAssign.error.code).toBe('SECURITY_APPROVAL_REQUIRED');

    // ADMIN_2 approves within 24h -> S becomes active with approvalStatementCid:
    const goodApp = await h.bus.dispatch(h.localCtx(h.adminActor(ADMIN_2.did)), 'security.roleassignment.approve', {
      assignmentId: p3Rec.id,
      approvalSignature: signRoleApproval(
        {
          schema: 'classrup.security.role_approval/v1',
          id: 'stmt_app_3',
          assignmentId: p3Rec.id,
          approverDid: ADMIN_2.did,
          subjectDid: ADMIN_3.did,
          tenantScope: 'relay',
          role: 'admin',
          approvedAt: h.clock.iso(),
        },
        ADMIN_2.priv,
      ),
    });
    expect(goodApp.ok).toBe(true);
    if (goodApp.ok) {
      const res = goodApp.value.value as { status: string; approvalStatementCid?: string };
      expect(res.status).toBe('active');
      expect(res.approvalStatementCid).toBe('stmt_app_3');
    }

    // Proposal left > 24h (25h) fails approval with EXPIRED / approval_expired:
    const extraAdmin = makeKeypair(40);
    const pOld = await h.bus.dispatch(h.localCtx(h.adminActor(ADMIN_1.did)), 'security.roleassignment.propose', {
      subjectDid: extraAdmin.did,
      role: 'admin',
      tenantScope: 'relay',
    });
    expect(pOld.ok).toBe(true);
    if (!pOld.ok) return;
    const oldId = (pOld.value.value as { id: string }).id;
    h.clock.advance(25 * 3600_000);
    const lateApp = await h.bus.dispatch(h.localCtx(h.adminActor(ADMIN_2.did)), 'security.roleassignment.approve', {
      assignmentId: oldId,
    });
    expect(lateApp.ok).toBe(false);
    if (!lateApp.ok) expect(lateApp.error.code).toBe('EXPIRED');
    expect(APPROVAL_TTL_MS).toBe(86_400_000);
  });

  it('TEST-PS-126-09.T18: relay-scope moderator acts across T1/T2, tenant:T1 moderator gets scope_mismatch on T2, and foreign device key rejected on assign', async () => {
    const dRelayOnT1 = authorize({ kind: 'user', id: MOD_1.did, roles: ['moderator'] }, 'security.auditentry.list', undefined, {
      tenantId: TENANT_T1,
      resolvedScope: 'relay',
      resolvedRole: 'admin',
      surface: 'relay',
      origin: 'remote',
      operation: 'security.auditentry.list',
      kind: 'query',
      now: 1,
    });
    expect(dRelayOnT1.allow).toBe(true);

    const dRelayOnT2 = authorize({ kind: 'user', id: MOD_1.did, roles: ['moderator'] }, 'security.auditentry.list', undefined, {
      tenantId: TENANT_T2,
      resolvedScope: 'relay',
      resolvedRole: 'admin',
      surface: 'relay',
      origin: 'remote',
      operation: 'security.auditentry.list',
      kind: 'query',
      now: 1,
    });
    expect(dRelayOnT2.allow).toBe(true);

    const dTenantMismatch = authorize({ kind: 'user', id: MOD_1.did, roles: ['moderator'] }, 'platform.tenant.configure', { type: 'tenant', id: TENANT_T2, tenantId: TENANT_T2 }, {
      tenantId: TENANT_T2,
      resolvedScope: `tenant:${TENANT_T1}`,
      resolvedRole: 'moderator',
      surface: 'relay',
      origin: 'remote',
      operation: 'platform.tenant.configure',
      kind: 'command',
      now: 1,
    });
    expect(dTenantMismatch.allow).toBe(false);
    if (!dTenantMismatch.allow) expect(dTenantMismatch.params?.['reason']).toBe('scope_mismatch');

    // subjectKey belonging as device key to ANOTHER DID fails V01 with VALIDATION_FAILED:
    const h = createHarness();
    const deviceKeyOfUserM = makeKeypair(55);
    await h.runInTx(async (tx) => {
      await h.bundle.roles.bootstrap(tx, { adminKey: ADMIN_1.did, osUser: 'cli' });
      h.bundle.roles.handleKeyStatusEvent(tx, {
        keyId: deviceKeyOfUserM.did,
        subjectDid: USER_M.did,
        status: 'active',
      });
      return ok(undefined);
    });
    const r = await h.bus.dispatch(h.localCtx(), 'security.roleassignment.assign', {
      subjectDid: deviceKeyOfUserM.did,
      role: 'moderator',
      tenantScope: 'relay',
      expiresInMs: 86_400_000,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
  });

  it('TEST-PS-126-09.T19: expiry sweep never expires sole admin, admin propose with expiresInMs fails, revoke expired & approve active fail CONFLICT_STATE', async () => {
    const h = createHarness();
    await h.bus.dispatch(h.localCtx(h.sysActor), 'security.roleassignment.bootstrap', {
      adminKey: ADMIN_1.did,
      osUser: 'cli',
    });

    // Propose admin carrying expiresInMs -> VALIDATION_FAILED
    const badProp = await h.bus.dispatch(h.localCtx(), 'security.roleassignment.propose', {
      subjectDid: ADMIN_2.did,
      role: 'admin',
      tenantScope: 'relay',
      expiresInMs: 86_400_000,
    });
    expect(badProp.ok).toBe(false);
    if (!badProp.ok) expect(badProp.error.code).toBe('VALIDATION_FAILED');

    // Propose & auto-activate ADMIN_2 cleanly -> approve of already active -> CONFLICT_STATE:
    const p2 = await h.bus.dispatch(h.localCtx(), 'security.roleassignment.propose', {
      subjectDid: ADMIN_2.did,
      role: 'admin',
      tenantScope: 'relay',
    });
    expect(p2.ok).toBe(true);
    if (!p2.ok) return;
    const p2Id = (p2.value.value as { id: string }).id;
    const approveActive = await h.bus.dispatch(h.localCtx(h.adminActor(ADMIN_2.did)), 'security.roleassignment.approve', {
      assignmentId: p2Id,
    });
    expect(approveActive.ok).toBe(false);
    if (!approveActive.ok) expect(approveActive.error.code).toBe('CONFLICT_STATE');

    // Add moderator expiring in 1h, advance 100 years, run sweepExpired:
    const mRes = await h.bus.dispatch(h.localCtx(), 'security.roleassignment.assign', {
      subjectDid: MOD_1.did,
      role: 'moderator',
      tenantScope: 'relay',
      expiresInMs: 3600_000,
    });
    expect(mRes.ok).toBe(true);
    if (!mRes.ok) return;
    const mId = (mRes.value.value as { id: string }).id;

    h.clock.advance(400 * 86_400_000);
    await h.runInTx((tx) => {
      const sw = h.bundle.roles.sweepExpired(tx);
      if (!sw.ok) return sw;
      expect(sw.value.expiredAssignments.some((a) => a.id === mId)).toBe(true);
      expect(sw.value.expiredAssignments.some((a) => a.role === 'admin')).toBe(false);
      return ok(undefined);
    });

    // Revoke of already expired assignment -> CONFLICT_STATE
    const revExp = await h.bus.dispatch(h.localCtx(), 'security.roleassignment.revoke', {
      assignmentId: mId,
      reason: 'cleanup',
    });
    expect(revExp.ok).toBe(false);
    if (!revExp.ok) expect(revExp.error.code).toBe('CONFLICT_STATE');
  });

  it('TEST-PS-126-09.T20: relay audit rows hold zero raw DIDs, peppered HMAC pseudonym matches unlinkably under rotation, and vault DeletionPort erases audit log', async () => {
    const h = createHarness();
    await h.bus.dispatch(h.localCtx(h.sysActor), 'security.roleassignment.bootstrap', {
      adminKey: ADMIN_1.did,
      osUser: 'alice-ops',
    });
    await h.bus.dispatch(h.localCtx(h.adminActor(ADMIN_1.did)), 'security.roleassignment.assign', {
      subjectDid: MOD_1.did,
      role: 'moderator',
      tenantScope: 'relay',
      expiresInMs: 86_400_000,
    });

    const listRes = await h.bus.query(h.localCtx(), 'security.auditentry.list', {});
    expect(listRes.ok).toBe(true);
    if (!listRes.ok) return;
    const rows = (listRes.value.value as { items: AuditEntry[] }).items;
    expect(rows.length).toBe(2);

    // Zero DIDs or raw OS user in any audit row; matches HMAC(pepper, identifier):
    const rawJson = JSON.stringify(rows);
    expect(rawJson).not.toContain(ADMIN_1.did);
    expect(rawJson).not.toContain(MOD_1.did);
    expect(rawJson).not.toContain('alice-ops');

    expect(rows[0]!.actorKey).toBe(computeActorKey(PEPPER_VAL, 'alice-ops'));
    const unpeppered = bytesToHex(sha256(new TextEncoder().encode(ADMIN_1.did)));
    expect(rows[1]!.actorKey).not.toBe(unpeppered);
    expect(rows[1]!.actorKey).toBe(computeActorKey(PEPPER_VAL, ADMIN_1.did));
    expect(computeActorKey(PEPPER_ALT, ADMIN_1.did)).not.toBe(rows[1]!.actorKey);

    // Vault DeletionPort purge erases entire vault audit log, with the read denials still waiting in memory:
    h.bundle.audit.bufferReadDenial({ actorIdentifier: USER_M.did, capability: 'vault.item.read', resourceType: 'item', resourceId: 'item_erased', errorCode: 'CAPABILITY_DENIED' });
    expect(h.bundle.audit.pendingCoalesceCount()).toBe(1);
    expect(h.metrics.value('classrup_security_audit_entries_since_anchor')).toBeGreaterThan(0);
    await h.runInTx((tx) => h.bundle.audit.purgeAllVaultEntries(tx));
    expect(h.bundle.audit.pendingCoalesceCount()).toBe(0);
    expect(h.metrics.value('classrup_security_audit_entries_since_anchor')).toBe(0);
    await h.runInTx((tx) => h.bundle.audit.flushBufferedDenials(tx));
    const afterErase = await h.bus.query(h.localCtx(), 'security.auditentry.list', {});
    expect(afterErase.ok).toBe(true);
    if (afterErase.ok) {
      expect((afterErase.value.value as { items: unknown[] }).items).toHaveLength(0);
    }
  });

  it('TEST-PS-126-09.T21: vault_locked and not_owner abuse protections deny writes cleanly with documented reasons', () => {
    const locked = authorize(
      { kind: 'user', id: USER_M.did, roles: ['member'] },
      'vault.item.write',
      { type: 'item', id: 'i1', ownerId: USER_M.did },
      { tenantId: 'local', operation: 'vault.item.write', kind: 'command', origin: 'local', surface: 'vault', vaultLocked: true, now: 1 },
    );
    expect(locked.allow).toBe(false);
    if (!locked.allow) expect(locked.params?.['reason']).toBe('vault_locked');

    const notOwner = authorize(
      { kind: 'user', id: USER_OTHER.did, roles: ['member'] },
      'vault.item.write',
      { type: 'item', id: 'i1', ownerId: USER_M.did },
      { tenantId: 'local', operation: 'vault.item.write', kind: 'command', origin: 'local', surface: 'vault', vaultLocked: false, now: 1 },
    );
    expect(notOwner.allow).toBe(false);
    if (!notOwner.allow) expect(notOwner.params?.['reason']).toBe('not_owner');
  });

  it('TEST-PS-126-09.T22: per-tenant SECURITY_LAST_OPERATOR guard, second operator unlock, expiry/contested lastOperator=true, and archiveTenant revoking all in tx', async () => {
    const h = createHarness();
    let op1Id = '';
    let modT1Id = '';

    await h.runInTx(async (tx) => {
      await h.bundle.roles.bootstrap(tx, {
        tenantId: TENANT_T1,
        operatorKeys: [OP_1.did],
        adminKey: ADMIN_1.did,
        osUser: 'cli',
      });
      await h.bundle.roles.bootstrapPort.bootstrapTenant(tx, TENANT_T2, [OP_2.did]);
      await h.bundle.roles.bootstrapPort.bootstrapTenant(tx, TENANT_T3, [OP_4.did]);
      const rOp1 = h.bundle.roles.listAssignments(tx, { subjectDid: OP_1.did, tenantScope: `tenant:${TENANT_T1}` });
      if (!rOp1.ok) return rOp1;
      op1Id = rOp1.value.items[0]!.id;
      await h.bundle.roles.assignRole(tx, h.adminActor(ADMIN_1.did), {
        subjectDid: RELAY_OP_1.did,
        role: 'relay_operator',
        tenantScope: 'relay',
        expiresInMs: 86_400_000,
      });
      const m = await h.bundle.roles.assignRole(tx, h.adminActor(ADMIN_1.did), {
        subjectDid: MOD_1.did,
        role: 'moderator',
        tenantScope: `tenant:${TENANT_T1}`,
        expiresInMs: 86_400_000,
      });
      if (!m.ok) return m;
      modT1Id = m.value.data.id;
      return ok(undefined);
    });

    // T2's O2 and relay R1 DO NOT exempt T1's sole operator O1 from SECURITY_LAST_OPERATOR:
    const revLastOp = await h.bus.dispatch(h.localCtx(), 'security.roleassignment.revoke', {
      assignmentId: op1Id,
      reason: 'test last op',
    });
    expect(revLastOp.ok).toBe(false);
    if (!revLastOp.ok) expect(revLastOp.error.code).toBe('SECURITY_LAST_OPERATOR');

    // Add second operator O3 to T1 -> now O1 revoke succeeds!
    const addO3 = await h.bus.dispatch(h.localCtx(), 'security.roleassignment.assign', {
      subjectDid: OP_3.did,
      role: 'operator',
      tenantScope: `tenant:${TENANT_T1}`,
      expiresInMs: 86_400_000,
    });
    expect(addO3.ok).toBe(true);

    const revO1Ok = await h.bus.dispatch(h.localCtx(), 'security.roleassignment.revoke', {
      assignmentId: op1Id,
      reason: 'replaced by O3',
    });
    expect(revO1Ok.ok).toBe(true);

    // O2 expires at 365 days as T2's sole operator -> succeeds with lastOperator=true:
    h.clock.advance(366 * 86_400_000);
    await h.runInTx((tx) => {
      const sw = h.bundle.roles.sweepExpired(tx);
      if (!sw.ok) return sw;
      const o2Ev = sw.value.revokedEvents.find((e) => e.subjectDid === OP_2.did && e.reason === 'expired');
      expect(o2Ev?.lastOperator).toBe(true);
      return ok(undefined);
    });

    // O4 (sole operator of T3) contested -> succeeds with lastOperator=true:
    await h.runInTx((tx) => {
      const cont = h.bundle.roles.handleSubjectContested(tx, { subjectDid: OP_4.did });
      if (!cont.ok) return cont;
      expect(cont.value.revokedEvents[0]?.lastOperator).toBe(true);
      return ok(undefined);
    });

    // Put fresh O3 & MOD_1 back in T1 and test archiveTenant(tx, T1) revoking all in tx:
    await h.runInTx(async (tx) => {
      // Refresh O3 & MOD_1 since we advanced clock 366 days:
      await h.bundle.roles.assignRole(tx, h.adminActor(ADMIN_1.did), {
        subjectDid: OP_3.did,
        role: 'operator',
        tenantScope: `tenant:${TENANT_T1}`,
        expiresInMs: 86_400_000,
      });
      await h.bundle.roles.assignRole(tx, h.adminActor(ADMIN_1.did), {
        subjectDid: MOD_1.did,
        role: 'moderator',
        tenantScope: `tenant:${TENANT_T1}`,
        expiresInMs: 86_400_000,
      });
      const arch = await h.bundle.roles.bootstrapPort.archiveTenant(tx, TENANT_T1);
      if (!arch.ok) return arch;
      expect(arch.value.revokedCount).toBe(2);
      expect(arch.value.revokedEvents).toHaveLength(2);
      expect(arch.value.revokedEvents.every((e) => e.reason === 'tenant_archived')).toBe(true);
      return ok(modT1Id);
    });
  });

  it('TEST-PS-126-09.T23: RoleBootstrapPort.bootstrapTenant & bootstrap object form, rollback atomicity, and 11-operator limit', async () => {
    const h = createHarness();
    const o5 = makeKeypair(21);
    const o6 = makeKeypair(22);
    const o7 = makeKeypair(23);
    const a9 = makeKeypair(24);

    // bootstrapTenant(tx, T4, [O5, O6], A9, { osUser }) on fresh relay:
    await h.runInTx(async (tx) => {
      const r = await h.bundle.roles.bootstrapPort.bootstrapTenant(tx, TENANT_T4, [o5.did, o6.did], a9.did, { osUser: 'cli-ops' });
      expect(r.ok).toBe(true);
      if (!r.ok) return r;
      expect(r.value.adminAssignment?.via).toBe('bootstrap');
      expect(r.value.operatorAssignments).toHaveLength(2);
      expect(r.value.operatorAssignments.every((a) => a.tenantScope === `tenant:${TENANT_T4}` && a.via === 'bootstrap')).toBe(true);
      return ok(undefined);
    });

    // bootstrapTenant(tx, T5, [O7]) inside A9's tenant creation -> O7 via 'assign' granted by A9:
    await h.runInTx(async (tx) => {
      const r = await h.bundle.roles.bootstrapPort.bootstrapTenant(tx, TENANT_T5, [o7.did]);
      expect(r.ok).toBe(true);
      if (!r.ok) return r;
      expect(r.value.operatorAssignments[0]!.via).toBe('assign');
      expect(r.value.operatorAssignments[0]!.approvedBy).toBe(a9.did);
      return ok(undefined);
    });

    // bootstrapTenant with adminKey while admin exists & NO breakGlassReason -> SECURITY_BOOTSTRAP_REFUSED + rollback removes T1 assignments!
    const failTx = await h.runInTx(async (tx) => {
      return h.bundle.roles.bootstrapPort.bootstrapTenant(tx, TENANT_T1, [OP_1.did], ADMIN_1.did);
    });
    expect(failTx.ok).toBe(false);
    if (!failTx.ok) expect(failTx.error.code).toBe('SECURITY_BOOTSTRAP_REFUSED');

    const checkNoT1 = await h.bus.query(h.localCtx(h.adminActor(a9.did)), 'security.roleassignment.list', {
      tenantScope: `tenant:${TENANT_T1}`,
    });
    expect(checkNoT1.ok).toBe(true);
    if (checkNoT1.ok) {
      expect((checkNoT1.value.value as { items: unknown[] }).items).toHaveLength(0);
    }

    // Caller rolls back tx after a successful bootstrapTenant call -> nothing persists!
    await h.runInTx(async (tx) => {
      const okStep = await h.bundle.roles.bootstrapPort.bootstrapTenant(tx, TENANT_T2, [OP_2.did]);
      expect(okStep.ok).toBe(true);
      return err(appError('VALIDATION_FAILED')); // Force Kernel tx abort!
    });
    const checkRolledBack = await h.bus.query(h.localCtx(h.adminActor(a9.did)), 'security.roleassignment.list', {
      tenantScope: `tenant:${TENANT_T2}`,
    });
    expect(checkRolledBack.ok).toBe(true);
    if (checkRolledBack.ok) {
      expect((checkRolledBack.value.value as { items: unknown[] }).items).toHaveLength(0);
    }

    // Object form bootstrap({ tx, operatorKeys, tenantId, osUser }) & 11 operatorKeys rejected with VALIDATION_FAILED:
    await h.runInTx(async (tx) => {
      const tooMany = Array.from({ length: 11 }, (_, i) => makeKeypair(60 + i).did);
      const r11 = await h.bundle.roles.bootstrapPort.bootstrapTenant(tx, TENANT_T3, tooMany);
      expect(r11.ok).toBe(false);
      if (!r11.ok) expect(r11.error.code).toBe('VALIDATION_FAILED');

      const objForm = await h.bundle.roles.bootstrapPort.bootstrap({
        tx,
        tenantId: TENANT_T3,
        operatorKeys: [OP_4.did],
        osUser: 'cli-ops',
      });
      expect(objForm.ok).toBe(true);
      return ok(undefined);
    });
  });

  it('TEST-PS-126-09.T24: tenant:T1 operator O1 receives FORBIDDEN role_missing on all 5 relay-wide ops; R1 allowed on all 5 but denied platform.tenant.configure', () => {
    const relayOps = [
      'platform.relay_identity.rotate',
      'platform.relay.read_status',
      'platform.backup.run',
      'platform.recovery.read_plan',
      'platform.deadletter.replay',
    ];

    for (const cap of relayOps) {
      const decO1 = authorize(
        { kind: 'user', id: OP_1.did, roles: ['operator'] },
        cap,
        undefined,
        {
          tenantId: TENANT_T1,
          resolvedScope: `tenant:${TENANT_T1}`,
          resolvedRole: 'operator',
          surface: 'relay',
          origin: 'remote',
          operation: cap,
          kind: 'command',
          now: 1,
        },
      );
      expect(decO1.allow).toBe(false);
      if (!decO1.allow) {
        expect(decO1.code).toBe('FORBIDDEN');
        expect(decO1.params?.['reason']).toBe('role_missing');
      }

      const decR1 = authorize(
        { kind: 'user', id: RELAY_OP_1.did, roles: ['relay_operator'] },
        cap,
        undefined,
        {
          tenantId: 'relay',
          resolvedScope: 'relay',
          resolvedRole: 'relay_operator',
          surface: 'relay',
          origin: 'remote',
          operation: cap,
          kind: 'command',
          now: 1,
        },
      );
      expect(decR1.allow).toBe(true);
    }

    const r1TenantCfg = authorize(
      { kind: 'user', id: RELAY_OP_1.did, roles: ['relay_operator'] },
      'platform.tenant.configure',
      { type: 'tenant', id: TENANT_T1, tenantId: TENANT_T1 },
      {
        tenantId: TENANT_T1,
        resolvedScope: 'relay',
        resolvedRole: 'relay_operator',
        surface: 'relay',
        origin: 'remote',
        operation: 'platform.tenant.configure',
        kind: 'command',
        now: 1,
      },
    );
    expect(r1TenantCfg.allow).toBe(false);
    if (!r1TenantCfg.allow) expect(r1TenantCfg.code).toBe('FORBIDDEN');
  });

  it('Phase E audit regressions (HIGH-1/2/3, MEDIUM-2/3, LOW-3/4): unknown resolvedRole, RelayAuthzPort trust/key/scope guards, required approvalSignature & in-tx admin re-checks, scoped audit idempotency, duplicate live role index, retention >500 pagination, and error HTTP codes', async () => {
    // [LOW-4] HTTP statuses on module error specs:
    expect(securityAuthorizationErrors.codes.SECURITY_APPROVAL_REQUIRED.status).toBe(422);
    expect(securityAuthorizationErrors.make('SECURITY_APPROVAL_REQUIRED').status).toBe(422);
    expect(securityAuthorizationErrors.codes.SECURITY_BOOTSTRAP_REFUSED.status).toBe(409);
    expect(securityAuthorizationErrors.make('SECURITY_BOOTSTRAP_REFUSED').status).toBe(409);

    // [HIGH-1] Unknown / non-role resolvedRole values fail closed with FORBIDDEN(invalid_role):
    for (const badRole of ['nonexistent_role', 'superadmin', 'system', 123, {}]) {
      const dec = authorize(
        { kind: 'user', id: ADMIN_1.did, roles: ['admin'] },
        'security.roleassignment.assign',
        undefined,
        { resolvedRole: badRole, tenantId: 'relay', origin: 'remote', surface: 'relay' },
      );
      expect(dec.allow).toBe(false);
      if (!dec.allow) {
        expect(dec.code).toBe('FORBIDDEN');
        expect(dec.params?.['reason']).toBe('invalid_role');
      }
    }

    // [HIGH-2] createRelayAuthzPort trust, actor.id, keyId/signerKey ownership/status, and scope separation:
    const customReg = createCapabilityRegistry([
      ...DEFAULT_CAPABILITY_ENTRIES,
      {
        name: 'moderation.relay_only.op',
        module: 'F16.S01.M01',
        surface: 'relay',
        minRole: 'moderator',
        allowedRoles: ['moderator', 'admin'],
        scopeConstraint: 'relay',
        auditCategory: 'audit_required_write',
      },
    ]);
    const h = createHarness({ useRelayAuthz: true });
    const customRelayAuthz = createRelayAuthzPort({
      roleResolver: h.bundle.roles.createRoleResolverPort(h.storage),
      keyStatusPort: h.bundle.roles.createKeyStatusPort(h.storage),
      registry: customReg,
      clock: h.clock,
    });
    await h.runInTx(async (tx) => {
      await h.bundle.roles.bootstrap(tx, { adminKey: ADMIN_1.did, osUser: 'cli' });
      const aModT1 = await h.bundle.roles.assignRole(tx, h.adminActor(ADMIN_1.did), {
        subjectDid: MOD_1.did,
        role: 'moderator',
        tenantScope: `tenant:${TENANT_T1}`,
        expiresInMs: 86_400_000,
      });
      expect(aModT1.ok).toBe(true);
      h.bundle.roles.handleKeyStatusEvent(tx, { keyId: 'kModActive', subjectDid: MOD_1.did, status: 'active' });
      h.bundle.roles.handleKeyStatusEvent(tx, { keyId: 'kModRevoked', subjectDid: MOD_1.did, status: 'revoked' });
      h.bundle.roles.handleKeyStatusEvent(tx, { keyId: 'kForeignActive', subjectDid: USER_OTHER.did, status: 'active' });
      return ok(undefined);
    });

    // 1) Caller-supplied ctx.resolvedRole='admin' & resolvedScope='relay' ignored on both anonymous & user:
    const spoofAnon = await h.bundle.relayAuthz.authorize(
      { kind: 'anonymous' },
      'security.roleassignment.assign',
      undefined,
      { resolvedRole: 'admin', resolvedScope: 'relay', origin: 'remote', operation: 'security.roleassignment.assign', kind: 'command', now: h.clock.now() } as never,
    );
    expect(spoofAnon.allow).toBe(false);
    expect(spoofAnon.allow ? '' : spoofAnon.code).toBe('UNAUTHENTICATED');

    const spoofUser = await h.bundle.relayAuthz.authorize(
      Object.assign({ kind: 'user' as const, id: MOD_1.did, roles: ['admin'] }, { keyId: 'kModActive' }),
      'security.roleassignment.assign',
      undefined,
      { resolvedRole: 'admin', resolvedScope: 'relay', origin: 'remote', operation: 'security.roleassignment.assign', kind: 'command', now: h.clock.now() } as never,
    );
    expect(spoofUser.allow).toBe(false);
    expect(spoofUser.allow ? '' : spoofUser.code).toBe('FORBIDDEN');

    // 2) Missing actor.id fails closed with UNAUTHENTICATED:
    const missingId = await h.bundle.relayAuthz.authorize(
      { kind: 'user', roles: ['admin'], keyId: 'kModActive' } as unknown as Actor,
      'security.roleassignment.list',
      undefined,
      { tenantId: 'relay', origin: 'remote', operation: 'security.roleassignment.list', kind: 'query', now: h.clock.now() },
    );
    expect(missingId.allow).toBe(false);
    if (!missingId.allow) expect(missingId.code).toBe('UNAUTHENTICATED');

    // 3) Key checks: absent key, unknown key, revoked signerKey alongside active keyId, and wrong ownerDidForKey:
    const absentKey = await customRelayAuthz.authorize(
      { kind: 'user', id: MOD_1.did, roles: [] },
      'moderation.relay_only.op',
      undefined,
      { tenantId: TENANT_T1, origin: 'remote', operation: 'moderation.relay_only.op', kind: 'command', now: h.clock.now() },
    );
    expect(absentKey.allow).toBe(false);
    if (!absentKey.allow) expect(absentKey.params?.['reason']).toBe('missing_signer_key');

    const unknownKey = await customRelayAuthz.authorize(
      Object.assign({ kind: 'user' as const, id: MOD_1.did, roles: [] }, { signerKey: 'kDoesNotExist' }),
      'moderation.relay_only.op',
      undefined,
      { tenantId: TENANT_T1, origin: 'remote', operation: 'moderation.relay_only.op', kind: 'command', now: h.clock.now() },
    );
    expect(unknownKey.allow).toBe(false);
    if (!unknownKey.allow) expect(unknownKey.params?.['reason']).toBe('signer_key_inactive');

    const revokedSignerKey = await customRelayAuthz.authorize(
      Object.assign({ kind: 'user' as const, id: MOD_1.did, roles: [] }, { keyId: 'kModActive', signerKey: 'kModRevoked' }),
      'moderation.relay_only.op',
      undefined,
      { tenantId: TENANT_T1, origin: 'remote', operation: 'moderation.relay_only.op', kind: 'command', now: h.clock.now() },
    );
    expect(revokedSignerKey.allow).toBe(false);
    if (!revokedSignerKey.allow) expect(revokedSignerKey.params?.['reason']).toBe('signer_key_revoked');

    const foreignOwnerKey = await customRelayAuthz.authorize(
      Object.assign({ kind: 'user' as const, id: MOD_1.did, roles: [] }, { keyId: 'kForeignActive' }),
      'moderation.relay_only.op',
      undefined,
      { tenantId: TENANT_T1, origin: 'remote', operation: 'moderation.relay_only.op', kind: 'command', now: h.clock.now() },
    );
    expect(foreignOwnerKey.allow).toBe(false);
    if (!foreignOwnerKey.allow) expect(foreignOwnerKey.params?.['reason']).toBe('signer_key_owner_mismatch');

    // 4) Resolved tenant scope (tenant:T1) denies relay-only capability even when caller specifies tenantId: T1:
    const tenantOnRelayCap = await customRelayAuthz.authorize(
      Object.assign({ kind: 'user' as const, id: MOD_1.did, roles: [] }, { keyId: 'kModActive' }),
      'moderation.relay_only.op',
      undefined,
      { tenantId: TENANT_T1, origin: 'remote', operation: 'moderation.relay_only.op', kind: 'command', now: h.clock.now() },
    );
    expect(tenantOnRelayCap.allow).toBe(false);
    if (!tenantOnRelayCap.allow) expect(tenantOnRelayCap.code).toBe('FORBIDDEN');

    // [MEDIUM-3] Duplicate live assignments fail with CONFLICT_STATE (active, pending_approval, imported_inactive) + SQLite security_role_live index:
    const dupActiveMod = await h.bus.dispatch(h.localCtx(), 'security.roleassignment.assign', {
      subjectDid: MOD_1.did,
      role: 'moderator',
      tenantScope: `tenant:${TENANT_T1}`,
      expiresInMs: 86_400_000,
    });
    expect(dupActiveMod.ok).toBe(false);
    if (!dupActiveMod.ok) expect(dupActiveMod.error.code).toBe('CONFLICT_STATE');

    // Propose ADMIN_2 (auto-active), then propose ADMIN_3 (pending_approval), then duplicate propose ADMIN_3 -> CONFLICT_STATE:
    const addA2 = await h.bus.dispatch(h.localCtx(), 'security.roleassignment.propose', {
      subjectDid: ADMIN_2.did,
      role: 'admin',
      tenantScope: 'relay',
    });
    expect(addA2.ok).toBe(true);
    if (!addA2.ok) return;
    const a2Id = (addA2.value.value as { id: string }).id;

    const propA3 = await h.bus.dispatch(h.localCtx(), 'security.roleassignment.propose', {
      subjectDid: ADMIN_3.did,
      role: 'admin',
      tenantScope: 'relay',
    });
    expect(propA3.ok).toBe(true);
    if (!propA3.ok) return;
    const a3Id = (propA3.value.value as { id: string }).id;

    const dupPendingA3 = await h.bus.dispatch(h.localCtx(), 'security.roleassignment.propose', {
      subjectDid: ADMIN_3.did,
      role: 'admin',
      tenantScope: 'relay',
    });
    expect(dupPendingA3.ok).toBe(false);
    if (!dupPendingA3.ok) expect(dupPendingA3.error.code).toBe('CONFLICT_STATE');

    // Verify SQLite security_role_live unique index blocks duplicate active/pending/imported_inactive rows while allowing revoked + active history:
    const sqliteDb = new DatabaseSync(':memory:');
    try {
      for (const m of SECURITY_SQL_MIGRATIONS) sqliteDb.exec(m.sql);
      sqliteDb
        .prepare(
          `INSERT INTO security_role_assignment (id, tenant_scope, subject_did, role, status, granted_at, via)
           VALUES ('r1', 'relay', ?, 'moderator', 'revoked', '2026-12-10T00:00:00Z', 'assign')`,
        )
        .run(MOD_1.did);
      sqliteDb
        .prepare(
          `INSERT INTO security_role_assignment (id, tenant_scope, subject_did, role, status, granted_at, via)
           VALUES ('r2', 'relay', ?, 'moderator', 'active', '2026-12-10T00:01:00Z', 'assign')`,
        )
        .run(MOD_1.did);
      expect(() =>
        sqliteDb
          .prepare(
            `INSERT INTO security_role_assignment (id, tenant_scope, subject_did, role, status, granted_at, via)
             VALUES ('r3', 'relay', ?, 'moderator', 'pending_approval', '2026-12-10T00:02:00Z', 'propose')`,
          )
          .run(MOD_1.did),
      ).toThrow(/UNIQUE constraint failed/);
    } finally {
      sqliteDb.close();
    }

    // [HIGH-3] approveRole requires approvalSignature; mid-request revoked admin rejected inside tx on assign/propose/approve/revoke:
    const missingSigApprove = await h.bus.dispatch(h.localCtx(h.adminActor(ADMIN_2.did)), 'security.roleassignment.approve', {
      assignmentId: a3Id,
    });
    expect(missingSigApprove.ok).toBe(false);
    if (!missingSigApprove.ok) expect(missingSigApprove.error.code).toBe('SECURITY_APPROVAL_REQUIRED');

    // Revoke ADMIN_2, then confirm all 4 commands deny ADMIN_2 in-tx with FORBIDDEN:
    const revA2 = await h.bus.dispatch(h.localCtx(h.adminActor(ADMIN_1.did)), 'security.roleassignment.revoke', {
      assignmentId: a2Id,
      reason: 'revoked before concurrent handlers run',
    });
    expect(revA2.ok).toBe(true);

    await h.runInTx(async (tx) => {
      const r1 = await h.bundle.roles.assignRole(tx, h.adminActor(ADMIN_2.did), {
        subjectDid: OP_2.did,
        role: 'operator',
        tenantScope: `tenant:${TENANT_T1}`,
        expiresInMs: 86_400_000,
      });
      expect(r1.ok).toBe(false);
      if (!r1.ok) expect(r1.error.code).toBe('FORBIDDEN');

      const r2 = await h.bundle.roles.proposeRole(tx, h.adminActor(ADMIN_2.did), {
        subjectDid: OP_2.did,
        role: 'admin',
        tenantScope: 'relay',
      });
      expect(r2.ok).toBe(false);
      if (!r2.ok) expect(r2.error.code).toBe('FORBIDDEN');

      const r3 = await h.bundle.roles.approveRole(tx, h.adminActor(ADMIN_2.did), {
        assignmentId: a3Id,
        approvalSignature: signRoleApproval(
          {
            schema: 'classrup.security.role_approval/v1',
            id: 'app_revoked_adm',
            assignmentId: a3Id,
            approverDid: ADMIN_2.did,
            subjectDid: ADMIN_3.did,
            tenantScope: 'relay',
            role: 'admin',
            approvedAt: h.clock.iso(),
          },
          ADMIN_2.priv,
        ),
      });
      expect(r3.ok).toBe(false);
      if (!r3.ok) expect(r3.error.code).toBe('FORBIDDEN');

      const r4 = await h.bundle.roles.revokeRole(tx, h.adminActor(ADMIN_2.did), {
        assignmentId: a3Id,
        reason: 'revoked admin should fail',
      });
      expect(r4.ok).toBe(false);
      if (!r4.ok) expect(r4.error.code).toBe('FORBIDDEN');
      return ok(undefined);
    });

    // [MEDIUM-2] Audit idempotencyKeyHash is scoped to (actorKey, capability, idempotencyKey):
    const ak1 = h.bundle.audit.actorKeyFor(ADMIN_1.did);
    const ak2 = h.bundle.audit.actorKeyFor(USER_M.did);
    expect(hashScopedIdempotencyKey(ak1, 'cap.a', 'k')).not.toBe(hashScopedIdempotencyKey(ak2, 'cap.a', 'k'));
    expect(hashScopedIdempotencyKey(ak1, 'cap.a', 'k')).not.toBe(hashScopedIdempotencyKey(ak1, 'cap.b', 'k'));
    await h.runInTx((tx) => {
      const e1 = h.bundle.audit.appendEntry(tx, {
        actorIdentifier: ADMIN_1.did,
        capability: 'cap.same_key_test',
        outcome: 'allow',
        idempotencyKey: 'shared-idem-key',
      });
      const e2 = h.bundle.audit.appendEntry(tx, {
        actorIdentifier: USER_M.did,
        capability: 'cap.same_key_test',
        outcome: 'allow',
        idempotencyKey: 'shared-idem-key',
      });
      const e3 = h.bundle.audit.appendEntry(tx, {
        actorIdentifier: ADMIN_1.did,
        capability: 'cap.other_cmd_test',
        outcome: 'allow',
        idempotencyKey: 'shared-idem-key',
      });
      const e1Replay = h.bundle.audit.appendEntry(tx, {
        actorIdentifier: ADMIN_1.did,
        capability: 'cap.same_key_test',
        outcome: 'allow',
        idempotencyKey: 'shared-idem-key',
      });
      expect(e1.ok && e2.ok && e3.ok && e1Replay.ok).toBe(true);
      if (e1.ok && e2.ok && e3.ok && e1Replay.ok) {
        expect(e2.value.seq).not.toBe(e1.value.seq);
        expect(e3.value.seq).not.toBe(e1.value.seq);
        expect(e1Replay.value.seq).toBe(e1.value.seq);
      }
      return ok(undefined);
    });

    // [LOW-3] enforceRetention paginates cleanly past 500 entries:
    const hRet = createHarness();
    const retNow = hRet.clock.now();
    await hRet.runInTx((tx) => {
      hRet.bundle.audit.placeLegalHold(tx, USER_OTHER.did, 'hold_ret_650');
      hRet.clock.set(retNow - 400 * 86_400_000);
      for (let i = 0; i < 650; i += 1) {
        const res = hRet.bundle.audit.appendEntry(tx, {
          actorIdentifier: USER_M.did,
          capability: 'vault.item.write',
          outcome: 'allow',
        });
        if (!res.ok) return res;
      }
      for (let i = 0; i < 15; i += 1) {
        const res = hRet.bundle.audit.appendEntry(tx, {
          actorIdentifier: USER_OTHER.did,
          capability: 'vault.item.write',
          outcome: 'allow',
        });
        if (!res.ok) return res;
      }
      hRet.clock.set(retNow);
      for (let i = 0; i < 10; i += 1) {
        const res = hRet.bundle.audit.appendEntry(tx, {
          actorIdentifier: ADMIN_1.did,
          capability: 'vault.item.write',
          outcome: 'allow',
        });
        if (!res.ok) return res;
      }
      return ok(undefined);
    });

    await hRet.runInTx((tx) => {
      const ret = hRet.bundle.audit.enforceRetention(tx, { retentionDays: 365 });
      expect(ret.ok).toBe(true);
      if (ret.ok) {
        expect(ret.value.purgedCount).toBe(650);
        expect(ret.value.skippedLegalHold).toBe(true);
      }
      const rem = hRet.bundle.audit.exportEntries(tx);
      expect(rem.ok).toBe(true);
      if (rem.ok) expect(rem.value).toHaveLength(25);
      return ok(undefined);
    });
  });

  it('rejects unsigned-local-anchor-placeholder by default and enforces expectedSignerDid / trustedSigners', async () => {
    const h = createHarness({ noAnchorSigner: true });
    const entries: AuditEntry[] = [];
    let unsignedAnchor!: AuditAnchor;
    await h.runInTx((tx) => {
      const a1 = h.bundle.audit.appendEntry(tx, {
        actorIdentifier: ADMIN_1.did,
        capability: 'security.roleassignment.assign',
        outcome: 'allow',
      });
      if (!a1.ok) return a1;
      entries.push(a1.value);
      const anc = h.bundle.audit.maybePublishAnchor(tx, { force: true });
      if (!anc.ok) return anc;
      unsignedAnchor = anc.value!;
      return ok(undefined);
    });

    expect(unsignedAnchor.signature).toBe('unsigned-local-anchor-placeholder');
    // Default fails closed on unsigned placeholder:
    const defaultCheck = verifyAuditChain(entries, { anchors: [unsignedAnchor] });
    expect(defaultCheck.status).toBe('broken');
    expect(defaultCheck.reason).toBe('anchor_signature_invalid');

    // Explicit opt-in allows unsigned local anchor:
    const optInCheck = verifyAuditChain(entries, {
      anchors: [unsignedAnchor],
      allowUnsignedLocalAnchors: true,
    });
    expect(optInCheck.status).toBe('ok');

    // verifyStoredChain fails closed by default on unsigned local anchor:
    await h.runInTx((tx) => {
      const storedDefault = h.bundle.audit.verifyStoredChain(tx);
      expect(storedDefault.ok).toBe(true);
      if (storedDefault.ok) {
        expect(storedDefault.value.status).toBe('broken');
        expect(storedDefault.value.reason).toBe('anchor_signature_invalid');
      }
      const storedOptIn = h.bundle.audit.verifyStoredChain(tx, { allowUnsignedLocalAnchors: true });
      expect(storedOptIn.ok).toBe(true);
      if (storedOptIn.ok) {
        expect(storedOptIn.value.status).toBe('ok');
      }
      return ok(undefined);
    });

    // Signed anchor signer pinning (expectedSignerDid & trustedSigners):
    const signedStmt = signAuditAnchorStatement(
      {
        schema: 'classrup.security.audit_anchor/v1',
        id: 'anc_signed_1',
        seqFrom: 1,
        seqTo: 1,
        rootHash: entries[0]!.entryHash,
        publishedAt: '2026-12-10T10:00:00.000Z',
        signerDid: RELAY_KEY.did,
      },
      RELAY_KEY.priv,
    );
    const signedAnchor: AuditAnchor = {
      id: signedStmt.id,
      seqFrom: 1,
      seqTo: 1,
      rootHash: entries[0]!.entryHash,
      publishedAt: signedStmt.publishedAt,
      signerDid: signedStmt.signerDid,
      signature: signedStmt.signature,
      statementId: signedStmt.id,
    };

    expect((verifyAuditAnchorSignature as (s: typeof signedStmt, o?: { expectedSignerDid?: string; trustedSigners?: readonly string[] }) => boolean)(signedStmt, { expectedSignerDid: RELAY_KEY.did })).toBe(true);
    expect((verifyAuditAnchorSignature as (s: typeof signedStmt, o?: { expectedSignerDid?: string; trustedSigners?: readonly string[] }) => boolean)(signedStmt, { expectedSignerDid: ADMIN_1.did })).toBe(false);
    expect((verifyAuditAnchorSignature as (s: typeof signedStmt, o?: { expectedSignerDid?: string; trustedSigners?: readonly string[] }) => boolean)(signedStmt, { trustedSigners: [RELAY_KEY.did] })).toBe(true);
    expect((verifyAuditAnchorSignature as (s: typeof signedStmt, o?: { expectedSignerDid?: string; trustedSigners?: readonly string[] }) => boolean)(signedStmt, { trustedSigners: [ADMIN_1.did] })).toBe(false);

    const wrongExpected = verifyAuditChain(entries, {
      anchors: [signedAnchor],
      expectedSignerDid: ADMIN_1.did,
    } as Parameters<typeof verifyAuditChain>[1]);
    expect(wrongExpected.status).toBe('broken');
    expect(wrongExpected.reason).toBe('anchor_signature_invalid');

    const untrusted = verifyAuditChain(entries, {
      anchors: [signedAnchor],
      trustedSigners: [ADMIN_1.did],
    } as Parameters<typeof verifyAuditChain>[1]);
    expect(untrusted.status).toBe('broken');
    expect(untrusted.reason).toBe('anchor_signature_invalid');

    const trusted = verifyAuditChain(entries, {
      anchors: [signedAnchor],
      expectedSignerDid: RELAY_KEY.did,
      trustedSigners: [RELAY_KEY.did],
    } as Parameters<typeof verifyAuditChain>[1]);
    expect(trusted.status).toBe('ok');
  });

  describe('CTR-CAP-001:CAP-5 & CAP-9 relay-scoped member suspension', () => {
    const memberActor = { kind: 'user' as const, id: USER_OTHER.did, roles: ['member'] };
    const modActor = { kind: 'user' as const, id: MOD_1.did, roles: ['moderator'] };
    const suspendedRegistry = createCapabilityRegistry([
      ...DEFAULT_CAPABILITY_ENTRIES,
      {
        name: 'bazaar.listing.relay_publish',
        module: 'F01.S01.M03',
        surface: 'relay',
        minRole: 'member',
        allowOwner: true,
        auditCategory: 'audit_required_write',
      },
      {
        name: 'bazaar.listing.read_public',
        module: 'F06.S01.M02',
        surface: 'relay',
        minRole: 'anonymous',
        auditCategory: 'audit_denied_read',
      },
      {
        name: 'security.admin_self.op',
        module: 'F16.S01.M01',
        surface: 'relay',
        minRole: 'admin',
        allowedRoles: ['admin'],
        allowWhenSuspended: true,
        auditCategory: 'audit_privileged',
      },
    ]);

    it('denies non-exempt relay member and privileged capabilities with FORBIDDEN reason=suspended while keeping own read/export/deletion and public read', () => {
      const relayCtx = {
        tenantId: TENANT_T1,
        surface: 'relay' as const,
        origin: 'remote' as const,
        suspended: true,
        operation: 'op',
        kind: 'command' as const,
        now: 1,
      };

      const pub = authorize(
        memberActor,
        'bazaar.listing.relay_publish',
        { type: 'listing', id: 'l-1', ownerId: USER_OTHER.did },
        relayCtx,
        { registry: suspendedRegistry },
      );
      expect(pub.allow).toBe(false);
      if (!pub.allow) {
        expect(pub.code).toBe('FORBIDDEN');
        expect(pub.params?.['reason']).toBe('suspended');
      }

      // Suspended moderator cannot run privileged relay ops either (fail-closed)
      const modOp = authorize(
        modActor,
        'security.roleassignment.list',
        undefined,
        { ...relayCtx, tenantId: 'relay', resolvedRole: 'moderator', resolvedScope: 'relay' },
        { registry: suspendedRegistry },
      );
      expect(modOp.allow).toBe(false);
      if (!modOp.allow) {
        expect(modOp.code).toBe('FORBIDDEN');
        expect(modOp.params?.['reason']).toBe('suspended');
      }

      // Suspended member retains own-data read, export, and deletion rights
      for (const cap of [
        'privacy.export.read',
        'privacy.export.request',
        'privacy.export.download',
        'privacy.deletion.read',
        'privacy.deletion.request',
        'privacy.deletion.relay_apply',
      ]) {
        const own = authorize(
          memberActor,
          cap,
          { type: 'account', id: USER_OTHER.did, ownerId: USER_OTHER.did },
          relayCtx,
          { registry: suspendedRegistry },
        );
        expect(own.allow, `expected ${cap} allowed for suspended owner`).toBe(true);

        // Foreign resource or missing ownerId must deny with reason=suspended
        const foreign = authorize(
          memberActor,
          cap,
          { type: 'account', id: ADMIN_1.did, ownerId: ADMIN_1.did },
          relayCtx,
          { registry: suspendedRegistry },
        );
        expect(foreign.allow, `expected ${cap} denied for foreign owner`).toBe(false);
        if (!foreign.allow) {
          expect(foreign.code).toBe('FORBIDDEN');
          expect(foreign.params?.['reason']).toBe('suspended');
        }

        const noOwner = authorize(memberActor, cap, undefined, relayCtx, { registry: suspendedRegistry });
        expect(noOwner.allow, `expected ${cap} denied when ownerId absent`).toBe(false);
        if (!noOwner.allow) {
          expect(noOwner.code).toBe('FORBIDDEN');
          expect(noOwner.params?.['reason']).toBe('suspended');
        }
      }

      // Public anonymous-readable capability remains readable
      const pubRead = authorize(memberActor, 'bazaar.listing.read_public', undefined, relayCtx, {
        registry: suspendedRegistry,
      });
      expect(pubRead.allow).toBe(true);

      // allowWhenSuspended never elevates privileges above the actor's role
      const elevated = authorize(
        memberActor,
        'security.admin_self.op',
        { type: 'account', id: USER_OTHER.did, ownerId: USER_OTHER.did },
        relayCtx,
        { registry: suspendedRegistry },
      );
      expect(elevated.allow).toBe(false);
      if (!elevated.allow) {
        expect(elevated.code).toBe('FORBIDDEN');
        expect(elevated.params?.['reason']).toBe('role_missing');
      }
    });

    it('keeps local vault operations unaffected by relay suspension (CAP-9) and enforces ownerOnly on P3 privacy export/deletion (CAP-4)', () => {
      // CAP-9: suspension is relay-scoped; local vault owner commands remain allowed
      const vaultDecision = authorize(
        memberActor,
        'vault.item.write',
        { type: 'item', id: 'i-1', ownerId: USER_OTHER.did },
        { surface: 'vault', origin: 'local', suspended: true, operation: 'vault.item.write', kind: 'command', now: 1 },
        { registry: suspendedRegistry },
      );
      expect(vaultDecision.allow).toBe(true);

      // CAP-4: even an unsuspended moderator cannot export or delete another user's P3 data
      const modExportOther = authorize(
        modActor,
        'privacy.export.request',
        { type: 'account', id: USER_OTHER.did, ownerId: USER_OTHER.did },
        { surface: 'relay', origin: 'remote', tenantId: TENANT_T1, resolvedRole: 'moderator', resolvedScope: 'relay' },
        { registry: suspendedRegistry },
      );
      expect(modExportOther.allow).toBe(false);
      if (!modExportOther.allow) {
        expect(modExportOther.code).toBe('FORBIDDEN');
        expect(modExportOther.params?.['reason']).toBe('not_owner');
      }

      const unsuspendedMissingOwner = authorize(
        memberActor,
        'privacy.deletion.request',
        undefined,
        { surface: 'relay', origin: 'remote', tenantId: TENANT_T1 },
        { registry: suspendedRegistry },
      );
      expect(unsuspendedMissingOwner.allow).toBe(false);
      if (!unsuspendedMissingOwner.allow) {
        expect(unsuspendedMissingOwner.code).toBe('FORBIDDEN');
        expect(unsuspendedMissingOwner.params?.['reason']).toBe('not_owner');
      }
    });

    it('resolves, caches (<=60s), invalidates, strips spoofing, and fails closed in createRelayAuthzPort', async () => {
      let suspendedFlag: unknown = false;
      let shouldThrow = false;
      let calls = 0;
      const h = createHarness({ useRelayAuthz: true, relayCacheTtlMs: 60_000 });
      await h.runInTx(async (tx) => {
        h.bundle.roles.handleKeyStatusEvent(tx, { keyId: 'kMember', subjectDid: USER_OTHER.did, status: 'active' });
        return ok(undefined);
      });

      const relayPort = createRelayAuthzPort({
        roleResolver: h.bundle.roles.createRoleResolverPort(h.storage),
        keyStatusPort: h.bundle.roles.createKeyStatusPort(h.storage),
        suspensionResolver: {
          async isSuspended(_subjectDid, _scope) {
            calls++;
            if (shouldThrow) throw new Error('suspension store unavailable');
            return suspendedFlag as boolean;
          },
        },
        registry: suspendedRegistry,
        clock: h.clock,
        cacheTtlMs: 60_000,
      });

      const actor = Object.assign({ kind: 'user' as const, id: USER_OTHER.did, roles: [] }, { keyId: 'kMember' });
      const listingRes = Object.assign({ type: 'listing', id: 'l-1' }, { ownerId: USER_OTHER.did });
      const accountRes = Object.assign({ type: 'account', id: USER_OTHER.did }, { ownerId: USER_OTHER.did });
      const ctx = { tenantId: TENANT_T1, origin: 'remote' as const, operation: 'bazaar.listing.relay_publish', kind: 'command' as const, now: h.clock.now() };

      // Initially not suspended -> allowed
      const d1 = await relayPort.authorize(actor, 'bazaar.listing.relay_publish', listingRes, ctx);
      expect(d1.allow).toBe(true);
      expect(calls).toBe(1);

      // Cached within TTL
      const d1Cached = await relayPort.authorize(actor, 'bazaar.listing.relay_publish', listingRes, ctx);
      expect(d1Cached.allow).toBe(true);
      expect(calls).toBe(1);

      // Relay-wide invalidation clears tenant-scoped cache -> immediate denial, caller cannot spoof suspended=false
      suspendedFlag = true;
      relayPort.invalidate(USER_OTHER.did, 'relay');
      const d2 = await relayPort.authorize(
        actor,
        'bazaar.listing.relay_publish',
        listingRes,
        { ...ctx, suspended: false } as never,
      );
      expect(d2.allow).toBe(false);
      if (!d2.allow) {
        expect(d2.code).toBe('FORBIDDEN');
        expect(d2.params?.['reason']).toBe('suspended');
      }
      expect(calls).toBe(2);

      // Own privacy deletion on relay still allowed while suspended
      const d2Own = await relayPort.authorize(actor, 'privacy.deletion.relay_apply', accountRes, ctx);
      expect(d2Own.allow).toBe(true);

      // Revert suspension + tenant-scoped invalidate -> immediately restored
      suspendedFlag = false;
      relayPort.invalidate(USER_OTHER.did, `tenant:${TENANT_T1}`);
      const d3 = await relayPort.authorize(actor, 'bazaar.listing.relay_publish', listingRes, ctx);
      expect(d3.allow).toBe(true);
      expect(calls).toBe(3);

      // TTL expiry refreshes suspension without explicit invalidation (CAP-6)
      suspendedFlag = true;
      h.clock.advance(60_001);
      const d4 = await relayPort.authorize(actor, 'bazaar.listing.relay_publish', listingRes, ctx);
      expect(d4.allow).toBe(false);
      if (!d4.allow) expect(d4.params?.['reason']).toBe('suspended');
      expect(calls).toBe(4);

      // Resolver failure or non-boolean result fails closed (never silently allows)
      shouldThrow = true;
      relayPort.clearCache();
      const dErr = await relayPort.authorize(actor, 'bazaar.listing.relay_publish', listingRes, ctx);
      expect(dErr.allow).toBe(false);
      if (!dErr.allow) {
        expect(dErr.code).toBe('FORBIDDEN');
        expect(dErr.params?.['reason']).toBe('suspension_check_failed');
      }

      shouldThrow = false;
      suspendedFlag = 'false';
      const dNonBool = await relayPort.authorize(actor, 'bazaar.listing.relay_publish', listingRes, ctx);
      expect(dNonBool.allow).toBe(false);
      if (!dNonBool.allow) {
        expect(dNonBool.code).toBe('FORBIDDEN');
        expect(dNonBool.params?.['reason']).toBe('suspension_check_failed');
      }
    });

    it('invalidates cached suspension status through SecurityAuthzBundle moderation subscribers', async () => {
      let suspended = false;
      const h = createHarness({
        useRelayAuthz: true,
        capabilityRegistry: suspendedRegistry,
        suspensionResolver: { isSuspended: () => suspended },
      });
      await h.runInTx(async (tx) => {
        h.bundle.roles.handleKeyStatusEvent(tx, { keyId: 'kSub', subjectDid: USER_OTHER.did, status: 'active' });
        return ok(undefined);
      });

      const actor = Object.assign({ kind: 'user' as const, id: USER_OTHER.did, roles: [] }, { keyId: 'kSub' });
      const listingRes = Object.assign({ type: 'listing', id: 'l-sub' }, { ownerId: USER_OTHER.did });
      const ctx = { tenantId: TENANT_T1, origin: 'remote' as const, operation: 'bazaar.listing.relay_publish', kind: 'command' as const, now: h.clock.now() };

      expect((await h.bundle.relayAuthz.authorize(actor, 'bazaar.listing.relay_publish', listingRes, ctx)).allow).toBe(true);

      suspended = true;
      // Cached until moderation.action.applied subscriber runs
      expect((await h.bundle.relayAuthz.authorize(actor, 'bazaar.listing.relay_publish', listingRes, ctx)).allow).toBe(true);

      const subApplied = h.bundle.subscribers.find((s) => s.name === 'security.moderation_applied')!;
      await h.runInTx(async (tx) => {
        await subApplied.handler(
          { tx, clock: h.clock, emit: () => {}, logger: h.logger, metrics: h.metrics } as never,
          { id: 'ev-1', type: 'moderation.action.applied', version: 1, occurredAt: h.clock.iso(), tenantId: TENANT_T1, privacy: 'P1', payload: { subjectDid: USER_OTHER.did, tenantScope: 'relay' } } as never,
        );
        return ok(undefined);
      });

      const denied = await h.bundle.relayAuthz.authorize(actor, 'bazaar.listing.relay_publish', listingRes, ctx);
      expect(denied.allow).toBe(false);
      if (!denied.allow) expect(denied.params?.['reason']).toBe('suspended');

      suspended = false;
      const subReverted = h.bundle.subscribers.find((s) => s.name === 'security.moderation_reverted')!;
      await h.runInTx(async (tx) => {
        await subReverted.handler(
          { tx, clock: h.clock, emit: () => {}, logger: h.logger, metrics: h.metrics } as never,
          { id: 'ev-2', type: 'moderation.action.reverted', version: 1, occurredAt: h.clock.iso(), tenantId: TENANT_T1, privacy: 'P1', payload: { subjectDid: USER_OTHER.did, tenantScope: `tenant:${TENANT_T1}` } } as never,
        );
        return ok(undefined);
      });

      expect((await h.bundle.relayAuthz.authorize(actor, 'bazaar.listing.relay_publish', listingRes, ctx)).allow).toBe(true);
    });

    it('normalizes bare tenantScope in invalidate(), context.scope, resource.scope, and F12 moderation payloads', async () => {
      const registry = createCapabilityRegistry([
        ...DEFAULT_CAPABILITY_ENTRIES,
        {
          name: 'bazaar.listing.relay_publish',
          module: 'F01.S01.M01',
          surface: 'relay',
          minRole: 'member',
          auditCategory: 'audit_required_write',
        },
      ]);
      const seenScopes: string[] = [];
      let suspendedT1 = false;
      const suspensionResolver: SuspensionResolverPort = {
        isSuspended: async (_did, scope) => {
          seenScopes.push(scope);
          return scope === `tenant:${TENANT_T1}` && suspendedT1;
        },
      };

      const h = createHarness({ useRelayAuthz: true, capabilityRegistry: registry, suspensionResolver });
      await h.runInTx(async (tx) => {
        h.bundle.roles.handleKeyStatusEvent(tx, { keyId: 'kNorm', subjectDid: USER_OTHER.did, status: 'active' });
        return ok(undefined);
      });
      const actor: Actor = Object.assign({ kind: 'user' as const, id: USER_OTHER.did, roles: ['member'] }, { keyId: 'kNorm' });
      const listingRes = { type: 'listing', id: 'l-norm' };
      const ctxT1 = { tenantId: TENANT_T1, operation: 'bazaar.listing.relay_publish', kind: 'command' as const, origin: 'remote' as const, now: h.clock.now() };

      // 1) Cache under tenantId=TENANT_T1, flip suspension, then invalidate with BARE TENANT_T1 (no "tenant:" prefix)
      expect((await h.bundle.relayAuthz.authorize(actor, 'bazaar.listing.relay_publish', listingRes, ctxT1)).allow).toBe(true);
      suspendedT1 = true;
      h.bundle.relayAuthz.invalidate(USER_OTHER.did, TENANT_T1);
      expect(await h.bundle.relayAuthz.authorize(actor, 'bazaar.listing.relay_publish', listingRes, ctxT1)).toEqual({
        allow: false,
        code: 'FORBIDDEN',
        params: { reason: 'suspended' },
      });

      // 2) Unprefixed context.scope and resource.scope must normalize to tenant:<id> so suspensionResolver cannot be bypassed
      const unprefixedCtx = Object.assign({ ...ctxT1 }, { scope: TENANT_T1 });
      expect(await h.bundle.relayAuthz.authorize(actor, 'bazaar.listing.relay_publish', listingRes, unprefixedCtx)).toEqual({
        allow: false,
        code: 'FORBIDDEN',
        params: { reason: 'suspended' },
      });
      const unprefixedRes = Object.assign({ type: 'listing', id: 'l-norm-2' }, { scope: TENANT_T1 });
      expect(await h.bundle.relayAuthz.authorize(actor, 'bazaar.listing.relay_publish', unprefixedRes, ctxT1)).toEqual({
        allow: false,
        code: 'FORBIDDEN',
        params: { reason: 'suspended' },
      });
      expect(seenScopes.every((s) => s === `tenant:${TENANT_T1}`)).toBe(true);

      // 3) F12 moderation.action.reverted payload carrying subjectKey + extra fields (no subjectDid/tenantScope) invalidates via envelope.tenantId
      suspendedT1 = false;
      const subReverted = h.bundle.subscribers.find((s) => s.name === 'security.moderation_reverted')!;
      const f12Payload = { actionId: 'act-1', kind: 'suspend_relay_access', subjectKey: USER_OTHER.did, caseId: 'case-1' };
      expect(subReverted.events[0]!.payload.safeParse(f12Payload).success).toBe(true);
      await h.runInTx(async (tx) => {
        await subReverted.handler(
          { tx, clock: h.clock, ids: { next: () => 'id-f12' }, log: h.logger, emit: () => ({} as never), tenantId: TENANT_T1, correlationId: 'c-f12' } as never,
          {
            id: 'ev-f12',
            type: 'moderation.action.reverted',
            version: 1,
            occurredAt: h.clock.iso(),
            tenantId: TENANT_T1,
            privacy: 'P2',
            payload: f12Payload,
          } as never,
        );
        return ok(undefined);
      });
      expect((await h.bundle.relayAuthz.authorize(actor, 'bazaar.listing.relay_publish', listingRes, ctxT1)).allow).toBe(true);
    });

    it('blocks empty-string owner/actor bypass, system bypass on P3 ownerOnly, remote-origin suspension bypass, authorizeStatement ownerOnly bypass, and roleResolver error masking', async () => {
      // Empty-string actorId / ownerId cannot satisfy ownerOnly or allowWhenSuspended
      const emptyActor: Actor = { kind: 'user', id: '', roles: ['member'] };
      const emptyOwnerRes = Object.assign({ type: 'export', id: 'e-empty' }, { ownerId: '' });
      expect(authorize(emptyActor, 'privacy.export.read', emptyOwnerRes, { surface: 'relay', suspended: true })).toEqual({
        allow: false,
        code: 'FORBIDDEN',
        params: { reason: 'suspended' },
      });
      expect(authorize(emptyActor, 'privacy.export.read', emptyOwnerRes, { surface: 'relay' })).toEqual({
        allow: false,
        code: 'FORBIDDEN',
        params: { reason: 'not_owner' },
      });

      // System actor cannot bypass P3 ownerOnly capabilities (CTR-CAP-001:CAP-4)
      const systemActor: Actor = { kind: 'system', id: 'sys', roles: [] };
      const ownRes = Object.assign({ type: 'export', id: 'e-sys' }, { ownerId: USER_OTHER.did });
      expect(authorize(systemActor, 'privacy.export.read', ownRes, { surface: 'relay' })).toEqual({
        allow: false,
        code: 'FORBIDDEN',
        params: { reason: 'system_actor_not_allowed' },
      });
      expect(authorize(systemActor, 'privacy.deletion.relay_apply', ownRes, { surface: 'relay' })).toEqual({
        allow: false,
        code: 'FORBIDDEN',
        params: { reason: 'system_actor_not_allowed' },
      });

      // Direct authorize() with origin='remote' denies suspended non-exempt actions even if surface='vault'
      const member: Actor = { kind: 'user', id: USER_OTHER.did, roles: ['member'] };
      const otherRes = Object.assign({ type: 'export', id: 'e-rem' }, { ownerId: MOD_1.did });
      expect(authorize(member, 'privacy.export.read', otherRes, { surface: 'vault', origin: 'remote', suspended: true })).toEqual({
        allow: false,
        code: 'FORBIDDEN',
        params: { reason: 'suspended' },
      });

      // authorizeStatement() enforces cap.ownerOnly on privacy.deletion.relay_apply
      const stmtDeps = {
        roleResolverPort: { roleFor: async () => 'member' as const },
        keyStatusPort: { keyStatus: async () => 'active' as const, ownerDidForKey: async () => USER_OTHER.did },
      };
      expect(
        await authorizeStatement(
          { issuerDid: USER_OTHER.did, keyId: 'k-other', tenantScope: 'relay', capability: 'privacy.deletion.relay_apply' },
          { ownerDid: MOD_1.did },
          stmtDeps,
        ),
      ).toEqual({ outcome: 'Quarantine', statusReason: 'signer_role_invalid' });
      expect(
        await authorizeStatement(
          { issuerDid: USER_OTHER.did, keyId: 'k-other', tenantScope: 'relay', capability: 'privacy.deletion.relay_apply' },
          {},
          stmtDeps,
        ),
      ).toEqual({ outcome: 'Quarantine', statusReason: 'signer_role_invalid' });
      expect(
        await authorizeStatement(
          { issuerDid: USER_OTHER.did, keyId: 'k-other', tenantScope: 'relay', capability: 'privacy.deletion.relay_apply' },
          { ownerDid: USER_OTHER.did },
          stmtDeps,
        ),
      ).toEqual({ outcome: 'Accept' });

      // roleResolver rejection is NOT masked as suspension_check_failed
      const roleErrAuthz = createRelayAuthzPort({
        roleResolver: { roleFor: async () => { throw new Error('role store down'); } },
        suspensionResolver: { isSuspended: async () => false },
      });
      await expect(
        roleErrAuthz.authorize(member, 'privacy.export.read', ownRes, {
          tenantId: TENANT_T1,
          operation: 'privacy.export.read',
          kind: 'query',
          origin: 'remote',
          now: Date.parse('2026-12-21T10:00:00.000Z'),
        }),
      ).rejects.toThrow('role store down');
    });
  });

  it('CTR-CAP-001:CAP-1 the ranking config read serves both surfaces and curator list updates are operator only', async () => {
    const registry = createCapabilityRegistry(DEFAULT_CAPABILITY_ENTRIES);
    const request = { tenantId: TENANT_T1, operation: 'a.b.c', kind: 'query' as const, origin: 'remote' as const, now: Date.parse('2026-12-21T10:00:00.000Z') };
    const member = { kind: 'user' as const, id: 'did:key:zMember', roles: [] };
    const relay = createRelayAuthzPort({ registry, roleResolver: { roleFor: async () => null } });
    const vault = createVaultAuthzPort({ registry });
    const anonymous = { kind: 'anonymous' as const, id: 'anonymous', roles: [] };
    expect((await relay.authorize(anonymous, 'discovery.ranking_config.read_public', undefined, request)).allow).toBe(true);
    expect((await vault.authorize(member, 'discovery.ranking_config.read_public', undefined, request)).allow).toBe(true);
    expect((await vault.authorize(member, 'comms.curator_list.update', undefined, request)).allow).toBe(false);
    expect((await vault.authorize({ ...member, roles: ['operator'] }, 'comms.curator_list.update', undefined, request)).allow).toBe(true);
  });

  it('DIV-06: rejects non-decodable synthetic did:key strings on role statements, approvals, and events', () => {
    const fakeDid = 'did:key:z6MkiY62766b1L4v9Q8L3k4x5B6c7D8e9F1g2H3j4K5m6N7';
    const sig = 'A'.repeat(86);
    const ts = '2026-12-21T10:00:00.000Z';

    const stmt = {
      schema: 'classrup.security.role_statement/v1' as const,
      id: 'stmt_12345678',
      statementType: 'grant' as const,
      issuerDid: ADMIN_1.did,
      subjectDid: USER_OTHER.did,
      tenantScope: 'relay',
      role: 'moderator' as const,
      issuedAt: ts,
      approvedBy: ADMIN_2.did,
      signature: sig,
    };
    expect(roleStatementPayloadSchema.safeParse(stmt).success).toBe(true);
    expect(roleStatementPayloadSchema.safeParse({ ...stmt, issuerDid: fakeDid }).success).toBe(false);
    expect(roleStatementPayloadSchema.safeParse({ ...stmt, subjectDid: fakeDid }).success).toBe(false);
    expect(roleStatementPayloadSchema.safeParse({ ...stmt, approvedBy: fakeDid }).success).toBe(false);

    const approval = {
      schema: 'classrup.security.role_approval/v1' as const,
      id: 'appr_12345678',
      assignmentId: 'asgn_1',
      approverDid: ADMIN_1.did,
      subjectDid: USER_OTHER.did,
      tenantScope: 'relay',
      role: 'admin' as const,
      approvedAt: ts,
      signature: sig,
    };
    expect(roleApprovalPayloadSchema.safeParse(approval).success).toBe(true);
    expect(roleApprovalPayloadSchema.safeParse({ ...approval, approverDid: fakeDid }).success).toBe(false);
    expect(roleApprovalPayloadSchema.safeParse({ ...approval, subjectDid: fakeDid }).success).toBe(false);

    const assigned = {
      assignmentId: 'asgn_1',
      subjectDid: USER_OTHER.did,
      tenantScope: 'relay',
      role: 'moderator' as const,
      via: 'assign' as const,
      breakGlass: false,
      grantedAt: ts,
    };
    expect(roleAssignedEventSchema.safeParse(assigned).success).toBe(true);
    expect(roleAssignedEventSchema.safeParse({ ...assigned, subjectDid: fakeDid }).success).toBe(false);
  });
});
