// Unit & integration tests for F16.S03.M02 (PS-131) Incident Records.
import { DatabaseSync } from 'node:sqlite';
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
import { createAuditService, createSecret, ed25519GetPublicKey, ed25519Sign } from '@classrup/security';
import { describe, expect, it, vi } from 'vitest';
import {
  INCIDENT_SQL_MIGRATION,
  computeRedactionHash,
  createIncidentRecordsBundle,
  verifyIncidentNoticeStatement,
  type AnnotateIncidentOutput,
  type CloseIncidentOutput,
  type ContainIncidentOutput,
  type IncidentNoticeStatement,
  type IncidentRecord,
  type IncidentWithTimeline,
  type NotifyIncidentOutput,
  type OpenIncidentOutput,
  type RedactIncidentEntryOutput,
  type ResolveIncidentOutput,
  type TriageIncidentOutput,
} from './index.ts';

const NOW_MS = Date.parse('2026-11-04T10:00:00.000Z');
const HOUR_MS = 3_600_000;
const RELAY_OP: Actor = { kind: 'user', id: 'did:key:zRelayOp', roles: ['relay_operator'] };
const ADMIN: Actor = { kind: 'user', id: 'did:key:zAdmin', roles: ['admin'] };
const MOD: Actor = { kind: 'user', id: 'did:key:zMod', roles: ['moderator'] };
const TENANT_OP: Actor = { kind: 'user', id: 'did:key:zTenantOp', roles: ['operator'] };
const SYSTEM: Actor = { kind: 'system', id: 'incident-detector', roles: [] };

function makeHarness(extraOpts: Parameters<typeof createIncidentRecordsBundle>[0] = {}) {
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
  const relaySk = new Uint8Array(32).fill(0x77);
  const relayPk = ed25519GetPublicKey(relaySk);
  const deliveredNotices: IncidentNoticeStatement[] = [];

  const bundle = createIncidentRecordsBundle({
    clock,
    audit,
    relayId: 'relay:alpha',
    noticeSigner: {
      relayId: 'relay:alpha',
      contact: 'security@relay.example.org',
      sign: (bytes) => ed25519Sign(bytes, relaySk),
    },
    noticeDelivery: {
      deliver: async ({ statement, audience }) => {
        deliveredNotices.push(statement);
        const delivered = Math.min(audience.length, 40);
        return { delivered, pending: Math.max(0, audience.length - delivered) };
      },
    },
    ...extraOpts,
  });

  let txRunner: ((tx: WriteScope) => Promise<Result<unknown, AppError>> | Result<unknown, AppError>) | undefined;
  const runTxCmd = defineCommand({
    name: 'security.test.run_incident_tx',
    module: 'F16.S03.M02',
    capability: 'security.incident.open',
    input: z.strictObject({}),
    idempotent: false,
    surface: 'relay',
    handler: async (ctx) => (txRunner ? txRunner(ctx.tx) : ok(undefined)),
  });

  const registry = createRegistry();
  registry.add(...bundle.commands, ...bundle.queries, ...bundle.subscribers, runTxCmd);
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
      const res = await bus.dispatch(ctx(SYSTEM), 'security.test.run_incident_tx', {});
      if (!res.ok) return res;
      return ok(res.value.value as T);
    } finally {
      txRunner = undefined;
    }
  };

  return { clock, storage, ids, audit, relayPk, deliveredNotices, bundle, bus, ctx, idem, runInTx };
}

describe('F16.S03.M02 Incident Records (PS-131)', () => {
  it('enforces full lifecycle, severity/commander/containment/close gates, secret scanning, and signed notices', async () => {
    const resolveSpy = vi.fn(async () => ({
      sources: [{ profileRef: { publisherId: 'did:key:zPubKP', code: 'eu_de' }, version: 3 }],
      effective: { breachNotificationHours: 48 },
      fallback: false,
    }));
    const { bus, ctx, idem, clock, relayPk, deliveredNotices } = makeHarness({
      jurisdictionResolver: { resolve: resolveSpy },
    });

    // Moderator & tenant operator refused
    const denied = await bus.query(ctx(MOD), 'security.incident.list', {});
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error.code).toBe('FORBIDDEN');

    const deniedTenant = await bus.query(ctx(TENANT_OP), 'security.incident.list', {});
    expect(deniedTenant.ok).toBe(false);

    // Secret in title rejected (V01)
    const secretTitle = await bus.dispatch(
      ctx(RELAY_OP),
      'security.incident.open',
      {
        title: `Leaked token ${'ghp'}_${'ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890'}`,
        category: 'data_leak',
        severity: 'SEV1',
        scope: 'relay_storage',
        source: 'manual',
      },
      idem(),
    );
    expect(secretTitle.ok).toBe(false);
    if (!secretTitle.ok) expect(secretTitle.error.code).toBe('SECURITY_INCIDENT_SECRET_IN_TEXT');

    // Open SEV1 with P2 data class -> resolves 48h breach notification SLA (T01, T20)
    const opened = await bus.dispatch(
      ctx(RELAY_OP),
      'security.incident.open',
      {
        title: 'Suspected relay storage unauthorized read',
        category: 'relay_breach',
        severity: 'SEV1',
        scope: 'relay_storage',
        affectedDataClasses: ['P2'],
        source: 'manual',
      },
      idem(),
    );
    expect(opened.ok).toBe(true);
    if (!opened.ok) throw new Error(opened.error.code);
    const inc = opened.value.value as OpenIncidentOutput;
    expect(inc.status).toBe('detected');
    expect(inc.notificationDueAt).toBe(new Date(NOW_MS + 48 * HOUR_MS).toISOString());
    expect(opened.value.events.some((e) => e.type === 'security.incident.opened')).toBe(true);
    expect(resolveSpy).toHaveBeenCalledTimes(1);

    // System actor cannot triage (T07)
    const sysTriage = await bus.dispatch(
      ctx(SYSTEM),
      'security.incident.triage',
      { incidentId: inc.incidentId, expectedRevision: 1, severity: 'SEV1', reason: 'system attempt' },
      idem(),
    );
    expect(sysTriage.ok).toBe(false);
    if (!sysTriage.ok) expect(sysTriage.error.code).toBe('FORBIDDEN');

    // Triage without commander -> contain blocked by V03!
    const t1 = await bus.dispatch(
      ctx(RELAY_OP),
      'security.incident.triage',
      { incidentId: inc.incidentId, expectedRevision: 1, severity: 'SEV1', reason: 'confirmed anomaly' },
      idem(),
    );
    expect(t1.ok).toBe(true);
    if (!t1.ok) throw new Error(t1.error.code);
    const rev2 = (t1.value.value as TriageIncidentOutput).revision;

    const containNoCmd = await bus.dispatch(
      ctx(RELAY_OP),
      'security.incident.contain',
      { incidentId: inc.incidentId, expectedRevision: rev2, steps: ['enabled read-only mode'] },
      idem(),
    );
    expect(containNoCmd.ok).toBe(false);
    if (!containNoCmd.ok) expect(containNoCmd.error.code).toBe('VALIDATION_FAILED');

    // Resolve and reopen to assign commander via triage, then contain cleanly
    const resTemp = await bus.dispatch(
      ctx(RELAY_OP),
      'security.incident.resolve',
      { incidentId: inc.incidentId, expectedRevision: rev2, summary: 'initial pause' },
      idem(),
    );
    expect(resTemp.ok).toBe(true);
    const rev3 = (resTemp.ok ? (resTemp.value.value as ResolveIncidentOutput).revision : 0);

    const reopen = await bus.dispatch(
      ctx(RELAY_OP),
      'security.incident.triage',
      {
        incidentId: inc.incidentId,
        expectedRevision: rev3,
        severity: 'SEV1',
        commanderKeyHash: 'k_commander_1',
        reason: 'regression detected; commander assigned',
      },
      idem(),
    );
    expect(reopen.ok).toBe(true);
    const rev4 = (reopen.ok ? (reopen.value.value as TriageIncidentOutput).revision : 0);

    clock.advance(20 * 60_000);
    const contained = await bus.dispatch(
      ctx(RELAY_OP),
      'security.incident.contain',
      { incidentId: inc.incidentId, expectedRevision: rev4, steps: ['read-only switch on', 'rotated relay secrets'] },
      idem(),
    );
    expect(contained.ok).toBe(true);
    const rev5 = (contained.ok ? (contained.value.value as ContainIncidentOutput).revision : 0);

    // Annotate with clean note, reject secret pasted into timeline
    const badNote = await bus.dispatch(
      ctx(RELAY_OP),
      'security.incident.annotate',
      {
        incidentId: inc.incidentId,
        expectedRevision: rev5,
        kind: 'evidence',
        text: `Found AWS key ${'AKIA'}${'IOSFODNN7EXAMPLE'} in logs`,
      },
      idem(),
    );
    expect(badNote.ok).toBe(false);
    if (!badNote.ok) expect(badNote.error.code).toBe('SECURITY_INCIDENT_SECRET_IN_TEXT');

    const goodNote = await bus.dispatch(
      ctx(RELAY_OP),
      'security.incident.annotate',
      { incidentId: inc.incidentId, expectedRevision: rev5, kind: 'note', text: 'Sensitive note to be redacted later' },
      idem(),
    );
    expect(goodNote.ok).toBe(true);
    if (!goodNote.ok) throw new Error(goodNote.error.code);
    const noteOut = goodNote.value.value as AnnotateIncidentOutput;

    // Relay operator cannot redact; admin redacts with hash preservation, second redaction fails (T10, T11)
    const opRedact = await bus.dispatch(
      ctx(RELAY_OP),
      'security.incident.redact_entry',
      { incidentId: inc.incidentId, entrySeq: noteOut.entrySeq, expectedRevision: noteOut.revision, reason: 'accidentally pasted internal detail' },
      idem(),
    );
    expect(opRedact.ok).toBe(false);
    if (!opRedact.ok) expect(opRedact.error.code).toBe('FORBIDDEN');

    const adminRedact = await bus.dispatch(
      ctx(ADMIN),
      'security.incident.redact_entry',
      { incidentId: inc.incidentId, entrySeq: noteOut.entrySeq, expectedRevision: noteOut.revision, reason: 'accidentally pasted internal detail' },
      idem(),
    );
    expect(adminRedact.ok).toBe(true);
    if (!adminRedact.ok) throw new Error(adminRedact.error.code);
    const redactOut = adminRedact.value.value as RedactIncidentEntryOutput;
    expect(redactOut.redactedHash).toBe(computeRedactionHash('Sensitive note to be redacted later'));

    const secondRedact = await bus.dispatch(
      ctx(ADMIN),
      'security.incident.redact_entry',
      { incidentId: inc.incidentId, entrySeq: noteOut.entrySeq, expectedRevision: redactOut.revision, reason: 'attempting second redaction on same row' },
      idem(),
    );
    expect(secondRedact.ok).toBe(false);
    if (!secondRedact.ok) expect(secondRedact.error.code).toBe('CONFLICT_STATE');

    // Resolve -> attempt close without postmortem or notification decision -> SECURITY_INCIDENT_CLOSE_BLOCKED (T08)
    const resolved = await bus.dispatch(
      ctx(RELAY_OP),
      'security.incident.resolve',
      { incidentId: inc.incidentId, expectedRevision: redactOut.revision, summary: 'clean relay restored from verified backup' },
      idem(),
    );
    expect(resolved.ok).toBe(true);
    const revResolved = (resolved.ok ? (resolved.value.value as ResolveIncidentOutput).revision : 0);

    const closeBlocked1 = await bus.dispatch(
      ctx(RELAY_OP),
      'security.incident.close',
      { incidentId: inc.incidentId, expectedRevision: revResolved, closeReason: 'resolved' },
      idem(),
    );
    expect(closeBlocked1.ok).toBe(false);
    if (!closeBlocked1.ok) expect(closeBlocked1.error.code).toBe('SECURITY_INCIDENT_CLOSE_BLOCKED');

    // Unverified notice claim rejected (V07)
    const badNotice = await bus.dispatch(
      ctx(ADMIN),
      'security.incident.notify',
      {
        incidentId: inc.incidentId,
        expectedRevision: revResolved,
        decision: 'notify_users',
        reason: 'notifying affected members',
        noticeText: 'We believe no data was accessed during the incident.',
        audience: Array.from({ length: 50 }, (_, i) => `mbx_${i}`),
      },
      idem(),
    );
    expect(badNotice.ok).toBe(false);
    if (!badNotice.ok) expect(badNotice.error.code).toBe('VALIDATION_FAILED');

    // Valid notify -> 40 delivered, 10 pending, verifiable signature!
    const notified = await bus.dispatch(
      ctx(ADMIN),
      'security.incident.notify',
      {
        incidentId: inc.incidentId,
        expectedRevision: revResolved,
        decision: 'notify_users',
        reason: 'notifying 50 hosted mailboxes of P2 exposure',
        noticeText: 'Unauthorized read detected on relay storage.',
        userActions: ['Treat relay metadata as exposed', 'Rotate device key if concerned'],
        audience: Array.from({ length: 50 }, (_, i) => `mbx_${i}`),
      },
      idem(),
    );
    expect(notified.ok).toBe(true);
    if (!notified.ok) throw new Error(notified.error.code);
    const notifyOut = notified.value.value as NotifyIncidentOutput;
    expect(notifyOut.noticeDelivered).toBe(40);
    expect(notifyOut.noticePending).toBe(10);
    expect(verifyIncidentNoticeStatement(deliveredNotices[0]!, relayPk)).toBe(true);

    // Close blocked while noticePending > 0 without closeOverrideReason (T09)
    const closeBlocked2 = await bus.dispatch(
      ctx(RELAY_OP),
      'security.incident.close',
      {
        incidentId: inc.incidentId,
        expectedRevision: notifyOut.revision,
        closeReason: 'resolved',
        postmortemRef: 'docs/postmortems/2026-11-04.md',
      },
      idem(),
    );
    expect(closeBlocked2.ok).toBe(false);
    if (!closeBlocked2.ok) expect(closeBlocked2.error.code).toBe('SECURITY_INCIDENT_CLOSE_BLOCKED');

    // Close succeeds with postmortemRef + notificationDecision + closeOverrideReason
    const closed = await bus.dispatch(
      ctx(RELAY_OP),
      'security.incident.close',
      {
        incidentId: inc.incidentId,
        expectedRevision: notifyOut.revision,
        closeReason: 'resolved',
        postmortemRef: 'docs/postmortems/2026-11-04.md',
        closeOverrideReason: 'Remaining 10 mailboxes are offline and queued for 7-day retry',
      },
      idem(),
    );
    expect(closed.ok).toBe(true);
    if (!closed.ok) throw new Error(closed.error.code);
    expect((closed.value.value as CloseIncidentOutput).closedAt).toBeDefined();
    expect(closed.value.events.some((e) => e.type === 'security.incident.closed')).toBe(true);

    // security.incident.get returns timeline with redacted entry text === null and redactedHash preserved
    const got = await bus.query(ctx(RELAY_OP), 'security.incident.get', { incidentId: inc.incidentId });
    expect(got.ok).toBe(true);
    if (got.ok) {
      const full = (got.value.value as { incident: IncidentWithTimeline }).incident;
      expect(full.containmentSteps).toEqual(['read-only switch on', 'rotated relay secrets']);
      const redactedRow = full.timeline.find((r) => r.seq === noteOut.entrySeq)!;
      expect(redactedRow.text).toBeNull();
      expect(redactedRow.redactedHash).toBe(redactOut.redactedHash);
    }

    // security.incident.list returns Incident WITHOUT timeline
    const listed = await bus.query(ctx(RELAY_OP), 'security.incident.list', { severity: 'SEV1' });
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      const items = (listed.value.value as { items: IncidentRecord[] }).items;
      expect(items).toHaveLength(1);
      expect('timeline' in items[0]!).toBe(false);
    }
  });

  it('caps SEV3/SEV4 hook detections at 20/hr with detection_overflow while keeping SEV1/SEV2 uncapped (T15, T16) and triggers SLA sweep (T04)', async () => {
    const { bundle, runInTx, clock, bus, ctx } = makeHarness();

    // 25 distinct SEV3 peer rejection spikes -> first 20 open individually, 5 collapse into one SEV2 detection_overflow!
    const overflowIds = new Set<string>();
    for (let i = 1; i <= 25; i += 1) {
      const res = await runInTx((tx) =>
        bundle.service.open(tx, 'tenant:relay', SYSTEM, {
          title: `Peer abuse spike number ${i}`,
          category: 'federation_abuse',
          severity: 'SEV3',
          scope: `peer:p${i}`,
          source: 'hook',
        }),
      );
      expect(res.ok).toBe(true);
      if (i > 20 && res.ok) overflowIds.add(res.value.data.incidentId);
    }
    expect(overflowIds.size).toBe(1);

    // SEV1 break-glass is NEVER capped even after overflow
    const sev1 = await runInTx((tx) =>
      bundle.service.handleDetectionSignal(tx, 'tenant:relay', {
        type: 'security.role.assigned',
        role: 'admin',
        breakGlass: true,
      }),
    );
    expect(sev1.ok).toBe(true);
    if (sev1.ok) expect(sev1.value.data.opened).toBe(true);

    // Advance 90 minutes -> SEV1 ack (15m) and contain (60m) SLA breaches recorded without changing status
    clock.advance(90 * 60_000);
    const sweep = await runInTx((tx) => bundle.service.sweepSlas(tx));
    expect(sweep.ok).toBe(true);
    if (sweep.ok) expect(sweep.value.breachesRecorded).toBeGreaterThanOrEqual(2);

    if (sev1.ok && sev1.value.data.incidentId) {
      const got = await bus.query(ctx(RELAY_OP), 'security.incident.get', { incidentId: sev1.value.data.incidentId });
      expect(got.ok).toBe(true);
      if (got.ok) {
        const inc = (got.value.value as { incident: IncidentWithTimeline }).incident;
        expect(inc.status).toBe('detected');
        expect(inc.timeline.filter((r) => r.kind === 'sla_breach')).toHaveLength(2);
      }
    }
  });

  it('enforces SQLite append-only and single-redaction triggers in INCIDENT_SQL_MIGRATION (T10)', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(INCIDENT_SQL_MIGRATION.sql);
      db.prepare(
        `INSERT INTO security_incident (id, tenant_id, category, severity, status, scope, detected_at, revision, data)
         VALUES ('inc1', 't1', 'relay_breach', 'SEV1', 'detected', 'relay', '2026-11-04T10:00:00Z', 1, '{}')`,
      ).run();
      db.prepare(
        `INSERT INTO security_incident_timeline (incident_id, seq, at, actor_key_hash, kind, text, redacted_hash)
         VALUES ('inc1', 1, '2026-11-04T10:00:00Z', 'actor1', 'note', 'hello world', NULL)`,
      ).run();

      // Editing text directly fails trigger
      expect(() =>
        db.prepare(`UPDATE security_incident_timeline SET text = 'rewritten' WHERE incident_id = 'inc1' AND seq = 1`).run(),
      ).toThrow(/append-only/);

      // Deleting row while incident exists fails trigger
      expect(() =>
        db.prepare(`DELETE FROM security_incident_timeline WHERE incident_id = 'inc1' AND seq = 1`).run(),
      ).toThrow(/append-only/);

      // One redaction (text -> NULL, redacted_hash set) succeeds
      db.prepare(
        `UPDATE security_incident_timeline SET text = NULL, redacted_hash = 'sha256-abc' WHERE incident_id = 'inc1' AND seq = 1`,
      ).run();

      // Second redaction on already-redacted row fails trigger!
      expect(() =>
        db.prepare(
          `UPDATE security_incident_timeline SET text = NULL, redacted_hash = 'sha256-def' WHERE incident_id = 'inc1' AND seq = 1`,
        ).run(),
      ).toThrow(/append-only/);
    } finally {
      db.close();
    }
  });
});
