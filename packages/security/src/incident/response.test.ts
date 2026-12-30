// Unit & integration tests for F16.S03.M03 (PS-132) Incident Response & Scoped Containment Switches.
import {
  allowAllAuthz,
  createBus,
  createFakeClock,
  createMemoryStorage,
  createRegistry,
  createUuidV7Generator,
  defineCommand,
  ok,
  z,
  type Actor,
  type AppError,
  type DispatchContext,
  type Result,
  type WriteScope,
} from '@classrup/kernel';
import { describe, expect, it } from 'vitest';
import { createAuditService } from '../authz/authorization/index.ts';
import { createSecret } from '../authz/secrets/index.ts';
import {
  READ_ONLY_RETRY_AFTER_MS,
  createIncidentResponseBundle,
  evaluateContainmentGuard,
  isReadOnlyExempt,
  type ContainmentStatusOutput,
  type HostContainmentLogEntry,
} from './index.ts';

const NOW_MS = Date.parse('2026-11-04T10:00:00.000Z');
const RELAY_OP: Actor = { kind: 'user', id: 'did:key:zRelayOp', roles: ['relay_operator'] };
const ADMIN: Actor = { kind: 'user', id: 'did:key:zAdmin', roles: ['admin'] };
const TENANT_OP: Actor = { kind: 'user', id: 'did:key:zTenantOp', roles: ['operator'] };
const MEMBER: Actor = { kind: 'user', id: 'did:key:zMember', roles: ['member'] };

function makeHarness(pendingHostEntries: HostContainmentLogEntry[] = []) {
  const clock = createFakeClock(NOW_MS);
  const storage = createMemoryStorage();
  const ids = createUuidV7Generator({ now: () => clock.now() });
  const pepper = createSecret('p'.repeat(32), {
    name: 'audit_pepper',
    source: 'memory',
    loadedAt: new Date(NOW_MS).toISOString(),
    kind: 'comparison',
  });
  const audit = createAuditService({ pepper, clock });
  const sentinelWrites: { sw: string; state: string; viaHost: boolean }[] = [];
  let hostLog = [...pendingHostEntries];

  const bundle = createIncidentResponseBundle({
    clock,
    audit,
    sentinelPort: {
      writeSwitch: (sw, state, meta) => {
        sentinelWrites.push({ sw, state, viaHost: meta.viaHost });
        return 12;
      },
      readPendingHostLog: () => hostLog,
      clearPendingHostLog: () => {
        hostLog = [];
      },
    },
  });

  let txRunner: ((tx: WriteScope) => Promise<Result<unknown, AppError>> | Result<unknown, AppError>) | undefined;
  const runTxCmd = defineCommand({
    name: 'security.test.run_tx',
    module: 'F16.S03.M03',
    capability: 'security.containment.set',
    input: z.strictObject({}),
    idempotent: false,
    surface: 'both',
    handler: async (ctx) => (txRunner ? txRunner(ctx.tx) : ok(undefined)),
  });

  const registry = createRegistry();
  registry.add(...bundle.commands, ...bundle.queries, runTxCmd);
  const bus = createBus({ registry, storage, clock, ids, authz: allowAllAuthz });
  const ctx = (actor: Actor): DispatchContext => ({
    actor,
    tenantId: 'tenant:relay',
    correlationId: ids.next(),
  });
  const idem = () => ({ idempotencyKey: ids.next() });
  const runInTx = async <T>(fn: (tx: WriteScope) => Promise<Result<T, AppError>> | Result<T, AppError>): Promise<Result<T, AppError>> => {
    txRunner = fn;
    try {
      const res = await bus.dispatch(ctx({ kind: 'system', id: 'test', roles: [] }), 'security.test.run_tx', {});
      if (!res.ok) return res;
      return ok(res.value.value as T);
    } finally {
      txRunner = undefined;
    }
  };

  return { clock, storage, ids, audit, bundle, bus, ctx, idem, sentinelWrites, runInTx };
}

describe('F16.S03.M03 Incident Response & Scoped Containment (PS-132)', () => {
  it('enforces authorization (V07) and reason length (V03)', async () => {
    const { bus, ctx, idem } = makeHarness();

    // Short / empty reason -> VALIDATION_FAILED
    for (const badReason of ['', 'short']) {
      const r = await bus.dispatch(
        ctx(RELAY_OP),
        'security.containment.set',
        { switch: 'read_only', state: 'on', reason: badReason },
        idem(),
      );
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
    }

    // Member & tenant operator -> FORBIDDEN
    for (const actor of [MEMBER, TENANT_OP]) {
      const r = await bus.dispatch(
        ctx(actor),
        'security.containment.set',
        { switch: 'read_only', state: 'on', reason: 'suspected relay breach incident 0192f440' },
        idem(),
      );
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('FORBIDDEN');
    }
  });

  it('toggles read_only, federation pause, signup_freeze, and write_quarantine with audit trail and idempotency', async () => {
    const { bus, ctx, idem, audit, sentinelWrites, runInTx } = makeHarness();

    const setRo = await bus.dispatch(
      ctx(RELAY_OP),
      'security.containment.set',
      { switch: 'read_only', state: 'on', reason: 'suspected relay breach, incident 0192f440' },
      idem(),
    );
    expect(setRo.ok).toBe(true);
    if (!setRo.ok) throw new Error(setRo.error.code);
    expect(setRo.value.value).toMatchObject({
      switch: 'read_only',
      state: 'on',
      changed: true,
      propagationMs: 12,
    });
    expect((setRo.value.value as { auditSeq: number }).auditSeq).toBe(1);

    // Repeating same state is idempotent (changed: false) and still writes an audit entry
    const noopRo = await bus.dispatch(
      ctx(RELAY_OP),
      'security.containment.set',
      { switch: 'read_only', state: 'on', reason: 'confirming read-only switch still active' },
      idem(),
    );
    expect(noopRo.ok).toBe(true);
    if (noopRo.ok) {
      expect(noopRo.value.value).toMatchObject({ changed: false, auditSeq: 2 });
    }

    // Toggle federation off (pause), signup_freeze on, write_quarantine on
    for (const [sw, state, reason] of [
      ['federation', 'off', 'peer signature flood detected on federation inbox'],
      ['signup_freeze', 'on', 'automated signup wave from abusive range'],
      ['write_quarantine', 'on', 'quarantining untrusted writes during triage'],
    ] as const) {
      const res = await bus.dispatch(ctx(ADMIN), 'security.containment.set', { switch: sw, state, reason }, idem());
      expect(res.ok).toBe(true);
    }

    const statusRes = await bus.query(ctx(RELAY_OP), 'security.containment.get_status', { includeHistory: true });
    expect(statusRes.ok).toBe(true);
    if (!statusRes.ok) throw new Error(statusRes.error.code);
    const status = statusRes.value.value as ContainmentStatusOutput;
    expect(status.readOnly.state).toBe('on');
    expect(status.federation.state).toBe('off');
    expect(status.signupFreeze.state).toBe('on');
    expect(status.writeQuarantine.state).toBe('on');
    expect(status.history).toHaveLength(5);
    expect(sentinelWrites).toHaveLength(5);

    // Audit chain verifies cleanly
    const verified = await runInTx((ws) => audit.verifyStoredChain(ws, {}));
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.value.status).toBe('ok');
      expect(verified.value.verifiedCount).toBe(5);
    }
  });

  it('honors exact read-only exemptions and scopes federation kill strictly to peer traffic (T03, T04)', () => {
    const base = {
      readOnly: { state: 'on' as const, since: '2026-11-04T10:00:00.000Z', changedBy: 'op', viaHost: false },
      federation: { state: 'on' as const, since: '2026-11-04T10:00:00.000Z', changedBy: 'op', viaHost: false },
      signupFreeze: { state: 'off' as const, since: '2026-11-04T10:00:00.000Z', changedBy: 'op', viaHost: false },
      writeQuarantine: { state: 'off' as const, since: '2026-11-04T10:00:00.000Z', changedBy: 'op', viaHost: false },
    };

    // Non-exempt write blocked with SECURITY_READ_ONLY_MODE + retryAfterMs 300000
    const blocked = evaluateContainmentGuard(base, { kind: 'command', name: 'bazaar.listing.publish' });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.error.code).toBe('SECURITY_READ_ONLY_MODE');
      expect(blocked.error.params?.['retryAfterMs']).toBe(READ_ONLY_RETRY_AFTER_MS);
    }

    // Exempt commands and all queries pass
    expect(isReadOnlyExempt({ kind: 'query', name: 'bazaar.listing.get' })).toBe(true);
    expect(isReadOnlyExempt({ kind: 'command', name: 'identity.session.revoke' })).toBe(true);
    expect(isReadOnlyExempt({ kind: 'command', name: 'security.keyrecord.revoke' })).toBe(true);
    expect(isReadOnlyExempt({ kind: 'command', name: 'security.incident.open' })).toBe(true);
    expect(isReadOnlyExempt({ kind: 'command', name: 'federation.peer.suspend' })).toBe(true);
    expect(isReadOnlyExempt({ kind: 'command', name: 'identity.portable_doc.publish', revokesKeys: true })).toBe(true);
    expect(isReadOnlyExempt({ kind: 'command', name: 'identity.portable_doc.publish', revokesKeys: false })).toBe(false);

    // Federation kill gates ONLY peer traffic, never hosted vault writes or mailboxes
    const fedKilled = {
      ...base,
      readOnly: { ...base.readOnly, state: 'off' as const },
      federation: { ...base.federation, state: 'off' as const },
    };
    const peerReq = evaluateContainmentGuard(fedKilled, { kind: 'command', name: 'federation.inbox.submit', isPeerFederation: true });
    expect(peerReq.ok).toBe(false);
    if (!peerReq.ok) {
      expect(peerReq.error.code).toBe('FEATURE_DISABLED');
      expect(peerReq.error.params?.['reason']).toBe('federation_killed');
    }
    const hostedMailbox = evaluateContainmentGuard(fedKilled, { kind: 'command', name: 'comms.mailbox.put', isPeerFederation: false });
    expect(hostedMailbox.ok).toBe(true);
  });

  it('rate-limits 11th change within 1 hour (T08) and reconciles host --local log entries on startup (T05)', async () => {
    const { bus, ctx, idem, bundle, runInTx } = makeHarness([
      {
        switch: 'read_only',
        state: 'on',
        reason: 'database unavailable emergency host containment',
        osUser: 'classrup',
        at: '2026-11-04T09:58:00.000Z',
      },
    ]);

    // Reconcile host --local log
    const rec = await runInTx((ws) => bundle.service.reconcileHostLog(ws));
    expect(rec.ok).toBe(true);
    if (rec.ok) expect(rec.value.reconciled).toBe(1);

    const st = await bus.query(ctx(RELAY_OP), 'security.containment.get_status', {});
    expect(st.ok).toBe(true);
    if (st.ok) {
      const val = st.value.value as ContainmentStatusOutput;
      expect(val.readOnly.state).toBe('on');
      expect(val.readOnly.viaHost).toBe(true);
      expect(val.readOnly.changedBy).toBe('host:classrup');
    }

    // 10 changes allowed per hour per actor; 11th rate-limited
    for (let i = 0; i < 10; i += 1) {
      const res = await bus.dispatch(
        ctx(RELAY_OP),
        'security.containment.set',
        {
          switch: 'federation',
          state: i % 2 === 0 ? 'off' : 'on',
          reason: `drill toggle number ${i + 1} checking rate limit`,
        },
        idem(),
      );
      expect(res.ok).toBe(true);
    }
    const eleventh = await bus.dispatch(
      ctx(RELAY_OP),
      'security.containment.set',
      { switch: 'federation', state: 'off', reason: 'eleventh toggle should be rate limited now' },
      idem(),
    );
    expect(eleventh.ok).toBe(false);
    if (!eleventh.ok) expect(eleventh.error.code).toBe('RATE_LIMITED');
  });
});
