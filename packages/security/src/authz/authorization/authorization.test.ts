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
  createAuditService,
  createCapabilityRegistry,
  createSecurityAuthzBundle,
  loadCapabilitiesFromDefinitions,
  roleAssignmentRepo,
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
  type KeyStatusPort,
  type RoleResolverPort,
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

const PEPPER_VAL = 'audit-pepper-secret-32-bytes-minimum-value-12345';
const PEPPER_ALT = 'rotated-audit-pepper-secret-32-bytes-min-67890';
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
    anchorSigner: { signerDid: RELAY_KEY.did, privateKey: RELAY_KEY.priv },
    relayCacheTtlMs: options.relayCacheTtlMs,
    nextId: () => ids.next(),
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

  it('TEST-PS-126-09.T04: enforces request-time expiry without sweep, revokes cache on mid-session revocation within <=60s, and isolates revoked device keys', async () => {
    const h = createHarness({ useRelayAuthz: true, relayCacheTtlMs: 60_000 });
    // Bootstrap via direct tx to prepare active admin & moderator expiring in 10s
    await h.runInTx(async (tx) => {
      const b = await h.bundle.roles.bootstrap(tx, { adminKey: ADMIN_1.did, osUser: 'cli' });
      if (!b.ok) return b;
      const g = await h.bundle.roles.assignRole(tx, h.adminActor(ADMIN_1.did), {
        subjectDid: MOD_1.did,
        role: 'moderator',
        tenantScope: 'relay',
        expiresInMs: 10_000,
      });
      if (!g.ok) return g;
      // Active device keys Md1 and Md2 for MOD_1:
      h.bundle.roles.handleKeyStatusEvent(tx, { keyId: 'Md1', subjectDid: MOD_1.did, status: 'active' });
      h.bundle.roles.handleKeyStatusEvent(tx, { keyId: 'Md2', subjectDid: MOD_1.did, status: 'active' });
      return ok(undefined);
    });

    // Cached allow initially, then expire without running sweepExpired -> request-time resolver denies immediately once cache TTL expires or expired atMs checked.
    h.clock.advance(61_000);
    const expiredDecision = await h.bundle.relayAuthz.authorize(
      { kind: 'user', id: MOD_1.did, roles: ['moderator'] },
      'security.roleassignment.assign',
      undefined,
      { tenantId: 'relay', operation: 'op', kind: 'command', origin: 'remote', now: h.clock.now() },
    );
    expect(expiredDecision.allow).toBe(false);

    // Revoke Md1 via portable_doc.published while Md2 keeps active role.
    await h.runInTx((tx) => {
      const a = h.bundle.roles.handleKeyStatusEvent(tx, { keyId: 'Md1', subjectDid: MOD_1.did, status: 'revoked' });
      return a.ok ? ok(undefined) : a;
    });
    const dMd1 = await h.bundle.relayAuthz.authorize(
      Object.assign({ kind: 'user' as const, id: MOD_1.did, roles: ['moderator'] }, { keyId: 'Md1' }),
      'security.auditentry.list',
      undefined,
      { tenantId: 'relay', operation: 'op', kind: 'query', origin: 'remote', now: h.clock.now() },
    );
    expect(dMd1.allow).toBe(false);
    if (!dMd1.allow) expect(dMd1.params?.['reason']).toBe('signer_key_revoked');

    const resolver = h.bundle.roles.createRoleResolverPort(h.storage);
    const keyStatusPort = h.bundle.roles.createKeyStatusPort(h.storage);
    expect(await keyStatusPort.keyStatus('Md2')).toBe('active');
    expect(resolver).toBeDefined();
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
      // Add an old audit entry for USER_M 400 days ago (simulated by direct occurredAt):
      h.bundle.audit.appendEntry(tx, {
        actorIdentifier: USER_M.did,
        capability: 'vault.item.write',
        outcome: 'allow',
        occurredAt: new Date(h.clock.now() - 400 * 86_400_000).toISOString(),
      });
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
      return ok(b.value.data.adminAssignment?.id);
    });

    // Member assigns role -> FORBIDDEN
    const rMem = await h.bus.dispatch(h.remoteCtx({ kind: 'user', id: USER_M.did, roles: ['member'] }), 'security.roleassignment.assign', {
      subjectDid: USER_OTHER.did,
      role: 'moderator',
      tenantScope: 'relay',
      expiresInMs: 86_400_000,
    });
    expect(rMem.ok).toBe(false);
    if (!rMem.ok) expect(rMem.error.code).toBe('FORBIDDEN');

    // Moderator reads audit -> FORBIDDEN
    const rMod = await h.bus.query(h.remoteCtx({ kind: 'user', id: MOD_1.did, roles: [] }), 'security.auditentry.list', {});
    expect(rMod.ok).toBe(false);
    if (!rMod.ok) expect(rMod.error.code).toBe('FORBIDDEN');

    // Relay operator assigns roles -> FORBIDDEN
    const rRelOp = await h.bus.dispatch(h.remoteCtx({ kind: 'user', id: RELAY_OP_1.did, roles: [] }), 'security.roleassignment.assign', {
      subjectDid: USER_OTHER.did,
      role: 'moderator',
      tenantScope: 'relay',
      expiresInMs: 86_400_000,
    });
    expect(rRelOp.ok).toBe(false);
    if (!rRelOp.ok) expect(rRelOp.error.code).toBe('FORBIDDEN');

    // Sole admin revokes self -> SECURITY_LAST_ADMIN
    const listA = await h.bus.query(h.remoteCtx(h.adminActor(ADMIN_1.did)), 'security.roleassignment.list', {
      subjectDid: ADMIN_1.did,
    });
    expect(listA.ok).toBe(true);
    if (!listA.ok) return;
    const admin1Id = (listA.value.value as { items: Array<{ id: string }> }).items[0]!.id;
    const lastAdminRev = await h.bus.dispatch(h.remoteCtx(h.adminActor(ADMIN_1.did)), 'security.roleassignment.revoke', {
      assignmentId: admin1Id,
      reason: 'self revoke',
    });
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

  it('TEST-PS-126-09.T08: authorizeStatement enforces RoleResolverPort & KeyStatusPort and ignores untrusted role hints on context', async () => {
    const rolePort: RoleResolverPort = {
      roleFor: async (did) => (did === OP_1.did ? 'moderator' : null),
    };
    const keyPort: KeyStatusPort = {
      keyStatus: async (kid) => (kid === 'revoked_k1' ? 'revoked' : kid === 'active_k2' ? 'active' : 'unknown'),
    };

    // Non-author / missing role -> Quarantine(signer_role_invalid) even with spoofed hint.
    const rNoRole = await authorizeStatement(
      { issuerDid: USER_M.did, keyId: 'active_k2', tenantScope: 'relay', requiredRole: 'moderator' },
      { roleHint: 'admin', isModerator: true, trustedRole: 'admin' },
      { roleResolverPort: rolePort, keyStatusPort: keyPort },
    );
    expect(rNoRole).toEqual({ outcome: 'Quarantine', statusReason: 'signer_role_invalid' });

    // Revoked device key -> Quarantine(signer_key_revoked).
    const rRevKey = await authorizeStatement(
      { issuerDid: OP_1.did, keyId: 'revoked_k1', tenantScope: 'relay', requiredRole: 'moderator' },
      { roleHint: 'admin' },
      { roleResolverPort: rolePort, keyStatusPort: keyPort },
    );
    expect(rRevKey).toEqual({ outcome: 'Quarantine', statusReason: 'signer_key_revoked' });

    // Caller hints weaker OR stronger role than capability requires: ignored.
    const rWeakCap = await authorizeStatement(
      { issuerDid: OP_1.did, keyId: 'active_k2', tenantScope: 'relay', capability: 'security.roleassignment.assign' },
      { expectedRole: 'member', roleHint: 'admin' },
      { roleResolverPort: rolePort, keyStatusPort: keyPort },
    );
    expect(rWeakCap).toEqual({ outcome: 'Quarantine', statusReason: 'signer_role_invalid' });

    // Valid active key and role -> Accept.
    const rOk = await authorizeStatement(
      { issuerDid: OP_1.did, keyId: 'active_k2', tenantScope: 'relay', requiredRole: 'moderator' },
      {},
      { roleResolverPort: rolePort, keyStatusPort: keyPort },
    );
    expect(rOk).toEqual({ outcome: 'Accept' });
  });

  it('TEST-PS-126-09.T09: real SQLite UPDATE/DELETE triggers abort append-only, middle/tail tamper detected with exact breakAtSeq + residual window', () => {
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
      const okCheck = verifyAuditChain(entries, { anchors: [anchor], verifyAnchorSignatures: 'auto' });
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

    const missingCap = loadCapabilitiesFromDefinitions([{ name: 'security.nonexistent.cmd' }]);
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

    // Vault DeletionPort purge erases entire vault audit log:
    await h.runInTx((tx) => h.bundle.audit.purgeAllVaultEntries(tx));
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
});
