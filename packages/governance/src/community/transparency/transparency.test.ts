import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { canonicalJson, defineCommand, defineQuery, ok, sha256Hex, z, type SignedEnvelope } from '@classrup/kernel';
import { createTestKernel, testDid } from '@classrup/kernel/testing';
import {
  DAY_MS,
  DIMENSION_VOCABULARY,
  HOUR_MS,
  TRANSPARENCY_METRICS,
  TRANSPARENCY_MODULE,
  checkOverdueTransparencyAlert,
  computeSuppressedTables,
  ingestRelayCounterEvent,
  parsePeriodKey,
  recordProcessingCheckpoint,
  transparencyDefinitions,
  transparencyRetentionPurgePort,
  verifySuppressedTables,
  type CounterEntry,
  type TransparencyOptions,
  type TransparencyTables,
  type VerifiedTransparencyStatement,
} from './index.ts';

const RELAY_ID = 'relay:berlin.example';
const KR = testDid('z6MkRelaySigningKeyAAAAAAAAAAAAAAAAAAAAAAAAAA');
const O1 = testDid('z6MkOperatorOneBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB');
const O2 = testDid('z6MkOperatorTwoCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC');
const X = testDid('z6MkNonOperatorKeyDDDDDDDDDDDDDDDDDDDDDDDDDDD');
const READER = testDid('z6MkPublicReaderKeyEEEEEEEEEEEEEEEEEEEEEEEEEE');

// Q3 2026: 2026-07-01T00:00:00.000Z .. 2026-10-01T00:00:00.000Z (92 days = 2208 hours).
const Q3_END_MS = Date.parse('2026-10-01T00:00:00.000Z');
const Q3_FROZEN_MS = Date.parse('2026-10-02T00:00:00.000Z');
const AFTER_Q3_MS = Date.parse('2026-10-05T10:00:00.000Z');

async function signEnv(author: string, type: string, payload: unknown, seq = 1, prev: string | null = null): Promise<SignedEnvelope> {
  const sig = await sha256Hex(`${author}|${type}|${canonicalJson(payload)}`);
  return { cid: `sha256-${sig.slice(0, 40)}`, type, author, payload, seq, prev, sig };
}

async function verifyEnv(envelope: unknown): Promise<VerifiedTransparencyStatement> {
  const e = envelope as { cid: string; type: string; author: string; payload: unknown; sig: string };
  const sig = await sha256Hex(`${e.author}|${e.type}|${canonicalJson(e.payload)}`);
  if (sig !== e.sig || e.cid !== `sha256-${sig.slice(0, 40)}`) throw new Error('bad signature');
  return { type: e.type, author: e.author, cid: e.cid, payload: e.payload };
}

function makeNode(
  signerDid: string,
  localPrincipal: string | undefined,
  extra: Partial<TransparencyOptions> = {},
  now = AFTER_Q3_MS,
) {
  const k = createTestKernel({ start: now });
  const signed: SignedEnvelope[] = [];
  const defs = transparencyDefinitions({
    localPrincipalId: () => localPrincipal,
    relayId: () => RELAY_ID,
    relaySigningKeys: () => [KR],
    relayOperatorKeys: () => [O1, O2],
    signStatement: async (type, payload, seq, prev) => {
      const env = await signEnv(signerDid, type, payload, seq, prev);
      signed.push(env);
      return env;
    },
    verifyStatement: verifyEnv,
    ...extra,
  });
  k.registry.add(...defs.all);
  const cmd = (name: string, input: unknown, opts?: Parameters<typeof k.cmd>[2]) => k.cmd(name, input, opts);
  const val = async <T = Record<string, any>>(name: string, input: unknown, opts?: Parameters<typeof k.cmd>[2]): Promise<T> => {
    const r = await k.cmd(name, input, opts);
    if (!r.ok) throw new Error(`${name}: ${r.error.code} ${JSON.stringify(r.error.params)}`);
    return r.value.value as T;
  };
  const askVal = async <T = Record<string, any>>(name: string, input: unknown, opts?: Parameters<typeof k.ask>[2]): Promise<T> => {
    const r = await k.ask(name, input, opts);
    if (!r.ok) throw new Error(`${name}: ${r.error.code} ${JSON.stringify(r.error.params)}`);
    return r.value.value as T;
  };
  const code = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? 'OK' : r.error!.code);
  return { k, defs, signed, cmd, val, askVal, code };
}

describe('F18.S02.M02 Transparency reports (PS-148)', () => {
  it('registers all 12 commands and queries with module F18.S02.M02', () => {
    const n = makeNode(O1, O1);
    const ops = [...n.k.registry.commands(), ...n.k.registry.queries()].filter((d) => d.module === TRANSPARENCY_MODULE);
    expect(ops).toHaveLength(12);
    expect(n.k.registry.commands().filter((d) => d.module === TRANSPARENCY_MODULE)).toHaveLength(8);
    expect(n.k.registry.queries().filter((d) => d.module === TRANSPARENCY_MODULE)).toHaveLength(4);
  });

  it('TEST-PS-148-09.T03 suppression engine enforces k>=10, complementary suppression, withheld totals, total<10 breakdown hiding, and cross-version differencing (property)', () => {
    // Spec example (line 300): single under_10 cell triggers complementary suppression on next smallest cell, no metric total.
    const ex = computeSuppressedTables([
      { metric: 'reports_received', dimension: 'spam', count: 50 },
      { metric: 'actions_applied', dimension: 'warn', count: 41 },
      { metric: 'actions_applied', dimension: 'remove_from_index', count: 5 },
      { metric: 'actions_applied', dimension: 'restrict_feature', count: 10 },
      { metric: 'actions_applied', dimension: 'suspend_relay_access', count: 12 },
    ]);
    expect(ex.ok).toBe(true);
    if (ex.ok) {
      expect(ex.value.totalsVisible).toBe(true);
      expect(ex.value.tables.actions_applied).toEqual({
        cells: {
          warn: 41,
          remove_from_index: 'under_10',
          restrict_feature: 'suppressed',
          suspend_relay_access: 12,
        },
      });
      expect(ex.value.tables.reports_received).toEqual({
        cells: { spam: 50 },
        total: 50,
      });
      expect(verifySuppressedTables(ex.value.tables, ex.value.totalsVisible).ok).toBe(true);
    }

    // Total reports < 10 hides every breakdown and sets totalsVisible: false.
    const small = computeSuppressedTables([
      { metric: 'reports_received', dimension: 'spam', count: 4 },
      { metric: 'reports_received', dimension: 'harassment', count: 3 },
      { metric: 'actions_applied', dimension: 'warn', count: 15 },
    ]);
    expect(small.ok).toBe(true);
    if (small.ok) {
      expect(small.value.totalsVisible).toBe(false);
      expect(small.value.tables.reports_received).toEqual({ cells: { spam: 'under_10', harassment: 'under_10' } });
      expect(small.value.tables.actions_applied).toEqual({ cells: { warn: 'suppressed' } });
      expect(verifySuppressedTables(small.value.tables, small.value.totalsVisible).ok).toBe(true);
    }

    // Property test (250 runs): random counter tables and v1/v2 correction pairs never disclose 1..9 directly, via totals, or via differencing.
    const entryArb = fc.record({
      metric: fc.constantFrom(...TRANSPARENCY_METRICS),
      idx: fc.nat(20),
      count: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 9 }), fc.integer({ min: 10, max: 100 })),
      delta: fc.integer({ min: -12, max: 12 }),
    });
    fc.assert(
      fc.property(fc.array(entryArb, { minLength: 1, maxLength: 18 }), (rows) => {
        const v1Counters: CounterEntry[] = rows.map((r) => {
          const vocab = DIMENSION_VOCABULARY[r.metric];
          return { metric: r.metric, dimension: vocab[r.idx % vocab.length]!, count: r.count };
        });
        const v2Counters: CounterEntry[] = v1Counters.map((c, i) => ({
          ...c,
          count: Math.max(0, c.count + rows[i]!.delta),
        }));

        const r1 = computeSuppressedTables(v1Counters);
        expect(r1.ok).toBe(true);
        if (!r1.ok) return;
        expect(verifySuppressedTables(r1.value.tables, r1.value.totalsVisible).ok).toBe(true);

        const r2 = computeSuppressedTables(v2Counters, { priorTables: r1.value.tables, priorCounters: v1Counters });
        expect(r2.ok).toBe(true);
        if (!r2.ok) return;
        expect(
          verifySuppressedTables(r2.value.tables, r2.value.totalsVisible, {
            priorTables: r1.value.tables,
            priorCounters: v1Counters,
          }).ok,
        ).toBe(true);

        // Verify zero numeric cells in 1..9 anywhere.
        for (const t of [r1.value.tables, r2.value.tables]) {
          for (const table of Object.values(t)) {
            if (!table) continue;
            for (const v of Object.values(table.cells)) {
              if (typeof v === 'number') expect(v === 0 || v >= 10).toBe(true);
            }
          }
        }
      }),
      { numRuns: 250 },
    );
  });

  it('end-to-end relay counters, checkpoints (99% coverage), deterministic snapshots, two-operator review/publish, corrections (V11), granularity lock (V10), and conflict detection (V14)', async () => {
    const q3Start = Date.parse('2026-07-01T00:00:00.000Z');
    const relay = makeNode(KR, undefined, {}, q3Start + 10 * DAY_MS);
    const op1 = makeNode(O1, O1, {}, AFTER_Q3_MS);
    const op2 = makeNode(O2, O2, {}, AFTER_Q3_MS);
    const reader = makeNode(READER, READER, {}, AFTER_Q3_MS);

    // Populate relay counters with deduplication + ignoring vault-origin / report.filed / vault_filter / non-operator events.
    relay.k.registry.add(
      defineCommand({
        name: 'trtest.seed.counters',
        module: TRANSPARENCY_MODULE,
        capability: 'trtest.seed.run',
        idempotent: false,
        input: z.strictObject({}),
        handler(ctx) {
          const params = {
            tenantId: ctx.tenantId,
            relayId: RELAY_ID,
            granularity: 'quarter' as const,
            operatorKeys: [O1, O2],
            nowMs: q3Start + 10 * DAY_MS,
          };
          const at = new Date(q3Start + 5 * DAY_MS).toISOString();
          // 15 spam reports + 2 duplicates (must count as 15).
          for (let i = 0; i < 15; i++) {
            ingestRelayCounterEvent(ctx.tx, params, { type: 'moderation.report.received', eventId: `rep-${i}`, relayReceivedAt: at, reasonCode: 'spam' });
          }
          ingestRelayCounterEvent(ctx.tx, params, { type: 'moderation.report.received', eventId: 'rep-0', relayReceivedAt: at, reasonCode: 'spam' });
          ingestRelayCounterEvent(ctx.tx, params, { type: 'moderation.report.received', eventId: 'rep-1', relayReceivedAt: at, reasonCode: 'spam' });
          // Ignored vault-local report.filed:
          ingestRelayCounterEvent(ctx.tx, params, { type: 'moderation.report.filed', eventId: 'filed-1', reasonCode: 'spam' });
          // 3 harassment reports (will become under_10!) + 12 scam_fraud.
          for (let i = 0; i < 3; i++) {
            ingestRelayCounterEvent(ctx.tx, params, { type: 'moderation.report.received', eventId: `har-${i}`, relayReceivedAt: at, reasonCode: 'harassment' });
          }
          for (let i = 0; i < 12; i++) {
            ingestRelayCounterEvent(ctx.tx, params, { type: 'moderation.report.received', eventId: `scam-${i}`, relayReceivedAt: at, reasonCode: 'scam_fraud' });
          }
          // Actions: 15 relay warns + 2 vault warns (ignored!).
          for (let i = 0; i < 15; i++) {
            ingestRelayCounterEvent(ctx.tx, params, { type: 'moderation.action.applied', eventId: `act-${i}`, occurredAt: at, origin: 'relay', kind: 'warn' });
          }
          ingestRelayCounterEvent(ctx.tx, params, { type: 'moderation.action.applied', eventId: 'v-act-1', occurredAt: at, origin: 'vault', kind: 'warn' });
          // Spam: 11 relay_intake throttled + 2 vault_filter (ignored!).
          for (let i = 0; i < 11; i++) {
            ingestRelayCounterEvent(ctx.tx, params, { type: 'moderation.spam.detected', eventId: `sp-${i}`, occurredAt: at, mode: 'relay_intake', throttled: true });
          }
          ingestRelayCounterEvent(ctx.tx, params, { type: 'moderation.spam.detected', eventId: 'v-sp-1', occurredAt: at, mode: 'vault_filter', throttled: true });
          // Policy decision from relay operator vs external publisher.
          ingestRelayCounterEvent(ctx.tx, params, {
            type: 'governance.policy_proposal.decided',
            eventId: 'dec-1',
            occurredAt: at,
            scope: 'relay',
            publisherId: O1,
            proposalId: '0192f3b2-0000-7000-8000-000000000001',
            statementCid: 'sha256-dec1',
            outcome: 'approved',
          });
          ingestRelayCounterEvent(ctx.tx, params, {
            type: 'governance.policy_proposal.decided',
            eventId: 'dec-dup',
            occurredAt: at,
            scope: 'relay',
            publisherId: O1,
            proposalId: '0192f3b2-0000-7000-8000-000000000001',
            statementCid: 'sha256-dec1',
            outcome: 'approved',
          });
          ingestRelayCounterEvent(ctx.tx, params, {
            type: 'governance.policy_proposal.decided',
            eventId: 'dec-other',
            occurredAt: at,
            scope: 'relay',
            publisherId: X,
            proposalId: '0192f3b2-0000-7000-8000-000000000002',
            statementCid: 'sha256-dec2',
            outcome: 'approved',
          });

          // Record processing checkpoints for all 2208 hours minus 12 outage hours -> floor(100 * 2196 / 2208) = 99%!
          const period = parsePeriodKey('2026-Q3')!;
          for (let h = 12; h < period.periodHours; h++) {
            recordProcessingCheckpoint(ctx.tx, { tenantId: ctx.tenantId, relayId: RELAY_ID, timestampMs: period.startMs + h * HOUR_MS });
          }
          return ok(null);
        },
      }),
    );
    await relay.val('trtest.seed.counters', {});

    // Record legal request via relay command (non-operator rejected, operator accepted).
    expect(
      relay.code(
        await relay.cmd(
          'governance.transparency.record_legal_request',
          { periodKey: '2026-Q3', type: 'court_order', outcome: 'complied', count: 2 },
          { actor: { kind: 'user', id: X, roles: ['member'] } },
        ),
      ),
    ).toBe('FORBIDDEN');
    const legal = await relay.val(
      'governance.transparency.record_legal_request',
      { periodKey: '2026-Q3', type: 'court_order', outcome: 'complied', count: 2 },
      { actor: { kind: 'user', id: O1, roles: ['operator'] } },
    );
    expect(legal).toEqual({ periodKey: '2026-Q3', metric: 'legal_requests', dimension: 'court_order:complied', count: 2 });

    // Advance relay past freeze (periodEnd + 24h) -> legal request now CONFLICT_STATE!
    relay.k.clock.set(AFTER_Q3_MS);
    expect(
      relay.code(
        await relay.cmd(
          'governance.transparency.record_legal_request',
          { periodKey: '2026-Q3', type: 'court_order', outcome: 'complied', count: 1 },
          { actor: { kind: 'user', id: O1, roles: ['operator'] } },
        ),
      ),
    ).toBe('CONFLICT_STATE');

    // Non-operator snapshot request refused; O1 and O2 get byte-identical frozen snapshotCid!
    expect(
      (await relay.k.ask('governance.transparency.relay_counter_snapshot', { periodKey: '2026-Q3' }, { actor: { kind: 'user', id: X, roles: ['member'] } })).ok,
    ).toBe(false);
    const snap1 = await relay.askVal<{ sealedSnapshot: SignedEnvelope; snapshotCid: string; frozen: boolean }>(
      'governance.transparency.relay_counter_snapshot',
      { periodKey: '2026-Q3' },
      { actor: { kind: 'user', id: O1, roles: ['operator'] } },
    );
    const snap2 = await relay.askVal<{ sealedSnapshot: SignedEnvelope; snapshotCid: string; frozen: boolean }>(
      'governance.transparency.relay_counter_snapshot',
      { periodKey: '2026-Q3' },
      { actor: { kind: 'user', id: O2, roles: ['operator'] } },
    );
    expect(snap1.frozen).toBe(true);
    expect(snap1.snapshotCid).toBe(snap2.snapshotCid);

    // Import snapshot into O1 and O2; preview works for operators.
    const imp1 = await op1.val('governance.transparency.import_snapshot', { sealedSnapshot: snap1.sealedSnapshot });
    expect(imp1).toMatchObject({ snapshotCid: snap1.snapshotCid, coveragePercent: 99, frozen: true });
    await op2.val('governance.transparency.import_snapshot', { sealedSnapshot: snap2.sealedSnapshot });

    const prev = await op1.askVal('governance.transparency.preview', { periodKey: '2026-Q3' });
    expect(prev).toMatchObject({ coveragePercent: 99 });

    // Both O1 and O2 compute deterministically -> IDENTICAL contentCid!
    const comp1 = await op1.val<{ reportId: string; version: number; contentCid: string; coveragePercent: number }>(
      'governance.transparency.compute',
      { periodKey: '2026-Q3', snapshotCid: snap1.snapshotCid },
    );
    const comp2 = await op2.val<{ reportId: string; version: number; contentCid: string }>(
      'governance.transparency.compute',
      { periodKey: '2026-Q3', snapshotCid: snap2.snapshotCid },
    );
    expect(comp1.contentCid).toBe(comp2.contentCid);
    expect(comp1.coveragePercent).toBe(99);

    // O2 can discard its local scratch computation.
    const disc = await op2.val('governance.transparency.discard', { reportId: comp2.reportId, expectedRevision: 1 });
    expect(disc).toEqual({ reportId: comp2.reportId, status: 'discarded' });

    // Self-review (O1 -> O1) or non-operator (O1 -> X) fails with GOVERNANCE_TRANSPARENCY_SELF_REVIEW!
    expect(
      op1.code(await op1.cmd('governance.transparency.request_review', { reportId: comp1.reportId, expectedRevision: 1, reviewerId: O1 })),
    ).toBe('GOVERNANCE_TRANSPARENCY_SELF_REVIEW');
    expect(
      op1.code(await op1.cmd('governance.transparency.request_review', { reportId: comp1.reportId, expectedRevision: 1, reviewerId: X })),
    ).toBe('GOVERNANCE_TRANSPARENCY_SELF_REVIEW');

    // O1 requests review from O2 -> O2 receives draft and countersigns/publishes!
    const reqRev = await op1.val<{ draftCid: string }>('governance.transparency.request_review', {
      reportId: comp1.reportId,
      expectedRevision: 1,
      reviewerId: O2,
    });
    const draftEnv = op1.signed.at(-1)!;
    await op2.val('governance.transparency.receive', {
      envelope: draftEnv,
      provenance: { receivedAt: op2.k.clock.iso() },
    });

    // O1 trying to publish its own draft fails with GOVERNANCE_TRANSPARENCY_SELF_REVIEW!
    expect(
      op1.code(
        await op1.cmd('governance.transparency.publish', {
          reportId: comp1.reportId,
          draftCid: reqRev.draftCid,
          contentCid: comp1.contentCid,
          recomputed: true,
          relayIds: [RELAY_ID],
        }),
      ),
    ).toBe('GOVERNANCE_TRANSPARENCY_SELF_REVIEW');

    const pubRes = await op2.val<{ statementCid: string; version: number }>('governance.transparency.publish', {
      reportId: comp1.reportId,
      draftCid: reqRev.draftCid,
      contentCid: comp1.contentCid,
      recomputed: true,
      relayIds: [RELAY_ID],
    });
    expect(pubRes.version).toBe(1);
    const reportEnv = op2.signed.at(-1)!;

    // Upload to relay & serve publicly via anonymous get_published and list_published!
    const relayUp = await relay.val(
      'governance.transparency.relay_upload',
      { envelope: reportEnv },
      { actor: { kind: 'user', id: O2, roles: ['operator'] } },
    );
    expect(relayUp).toMatchObject({ statementCid: reportEnv.cid });

    const pubGot = await relay.askVal<{
      report: { tables: TransparencyTables; coveragePercent: number };
      compilerSignatureValid: boolean;
      reviewerSignatureValid: boolean;
      operatorListVerified: boolean;
      conflicted: boolean;
    }>('governance.transparency.get_published', { relayId: RELAY_ID, periodKey: '2026-Q3' }, { actor: { kind: 'anonymous' } });
    expect(pubGot).toMatchObject({
      compilerSignatureValid: true,
      reviewerSignatureValid: true,
      operatorListVerified: true,
      conflicted: false,
    });
    expect(pubGot.report.coveragePercent).toBe(99);
    // Harassment was 3 -> under_10, scam_fraud (12, next smallest) -> suppressed, spam stays 15, no total!
    expect(pubGot.report.tables.reports_received).toEqual({
      cells: { spam: 15, scam_fraud: 'suppressed', harassment: 'under_10' },
    });
    // Actions warn was 15 (vault copy ignored!) -> total 15 visible!
    expect(pubGot.report.tables.actions_applied).toEqual({ cells: { warn: 15 }, total: 15 });

    const pubListed = await relay.askVal<{ items: unknown[] }>('governance.transparency.list_published', { relayId: RELAY_ID }, { actor: { kind: 'anonymous' } });
    expect(pubListed.items).toHaveLength(1);

    // Reader receives verified two-signature report cleanly; forged self-reviewed report by X rejected!
    await reader.val('governance.transparency.receive', {
      envelope: reportEnv,
      provenance: { originRelay: RELAY_ID, receivedAt: reader.k.clock.iso() },
    });
    const forgedReport = await signEnv(
      X,
      'classrup.governance.transparency_report/v1',
      { ...(reportEnv.payload as Record<string, unknown>), reviewerId: X },
    );
    expect(
      reader.code(
        await reader.cmd('governance.transparency.receive', {
          envelope: forgedReport,
          provenance: { originRelay: RELAY_ID, receivedAt: reader.k.clock.iso() },
        }),
      ),
    ).toBe('GOVERNANCE_TRANSPARENCY_SELF_REVIEW');

    // V10: granularity locked to quarter -> monthly 2026-08 snapshot rejected with GOVERNANCE_TRANSPARENCY_PERIOD_INVALID!
    await op1.val('governance.transparency.receive', {
      envelope: reportEnv,
      provenance: { originRelay: RELAY_ID, receivedAt: op1.k.clock.iso() },
    });
    const augPeriod = parsePeriodKey('2026-08')!;
    const augSnap = await signEnv(KR, 'classrup.governance.transparency_counts/v1', {
      relayId: RELAY_ID,
      periodKey: '2026-08',
      periodStart: augPeriod.periodStart,
      periodEnd: augPeriod.periodEnd,
      frozenAt: augPeriod.frozenAt,
      frozen: true,
      counters: [{ metric: 'reports_received', dimension: 'spam', count: 20 }],
      coverage: { processedHours: augPeriod.periodHours, periodHours: augPeriod.periodHours, coveragePercent: 100, gaps: [] },
    });
    await op1.val('governance.transparency.import_snapshot', { sealedSnapshot: augSnap });
    expect(
      op1.code(await op1.cmd('governance.transparency.compute', { periodKey: '2026-08', snapshotCid: augSnap.cid })),
    ).toBe('GOVERNANCE_TRANSPARENCY_PERIOD_INVALID');

    // V11: Correction v2 where actions_applied.warn changes from 15 to 12 (delta = 3 in 1..9) -> suppressed in v2!
    const v2Snap = await signEnv(KR, 'classrup.governance.transparency_counts/v1', {
      ...(snap1.sealedSnapshot.payload as Record<string, unknown>),
      counters: [
        { metric: 'reports_received', dimension: 'spam', count: 15 },
        { metric: 'reports_received', dimension: 'scam_fraud', count: 12 },
        { metric: 'reports_received', dimension: 'harassment', count: 3 },
        { metric: 'actions_applied', dimension: 'warn', count: 12 },
      ],
    });
    await op1.val('governance.transparency.import_snapshot', { sealedSnapshot: v2Snap });
    const compV2 = await op1.val<{ reportId: string; version: number; contentCid: string }>('governance.transparency.compute', {
      periodKey: '2026-Q3',
      snapshotCid: v2Snap.cid,
      correctionOf: comp1.reportId,
      correctionNote: 'Recounted warn actions after log deduplication.',
    });
    expect(compV2.version).toBe(2);
    const reqV2 = await op1.val<{ draftCid: string }>('governance.transparency.request_review', {
      reportId: compV2.reportId,
      expectedRevision: 1,
      reviewerId: O2,
    });
    await op2.val('governance.transparency.receive', { envelope: op1.signed.at(-1)!, provenance: { receivedAt: op2.k.clock.iso() } });
    await op2.val('governance.transparency.publish', {
      reportId: compV2.reportId,
      draftCid: reqV2.draftCid,
      contentCid: compV2.contentCid,
      recomputed: true,
      relayIds: [RELAY_ID],
    });
    const v2Got = await op2.askVal<{ report: { version: number; tables: TransparencyTables } }>(
      'governance.transparency.get_published',
      { relayId: RELAY_ID, periodKey: '2026-Q3' },
    );
    expect(v2Got.report.version).toBe(2);
    expect(v2Got.report.tables.actions_applied).toEqual({ cells: { warn: 'suppressed' } });

    // V14: Conflicting v1 report for 2026-Q3 marks both conflicted in reader!
    const altReportEnv = await signEnv(
      O2,
      'classrup.governance.transparency_report/v1',
      {
        ...(reportEnv.payload as Record<string, unknown>),
        publishedAt: new Date(AFTER_Q3_MS + 1000).toISOString(),
      },
      1,
      reportEnv.cid,
    );
    const conflictRes = await reader.val('governance.transparency.receive', {
      envelope: altReportEnv,
      provenance: { originRelay: RELAY_ID, receivedAt: reader.k.clock.iso() },
    });
    expect(conflictRes).toMatchObject({ status: 'conflicted', conflicted: true });
    const conflictedGot = await reader.askVal('governance.transparency.get_published', { relayId: RELAY_ID, periodKey: '2026-Q3' });
    expect(conflictedGot).toMatchObject({ conflicted: true });

    // Overdue alert (30d + weekly reminders) and retention purge (90d after publication).
    reader.k.registry.add(
      defineQuery({
        name: 'trtest.check.overdue',
        module: TRANSPARENCY_MODULE,
        capability: 'trtest.check.read',
        input: z.strictObject({ periodKey: z.string(), nowMs: z.number() }),
        handler: (ctx, input) => ok(checkOverdueTransparencyAlert(ctx.tx, { relayId: RELAY_ID, periodKey: input.periodKey, nowMs: input.nowMs })),
      }),
    );
    const overdue = await reader.askVal<{ overdue: boolean; reminderCount: number }>('trtest.check.overdue', {
      periodKey: '2026-Q2',
      nowMs: Q3_END_MS + 37 * DAY_MS,
    });
    expect(overdue.overdue).toBe(true);
    expect(overdue.reminderCount).toBeGreaterThanOrEqual(2);

    const purgePort = transparencyRetentionPurgePort();
    relay.k.registry.add(
      defineCommand({
        name: 'trtest.run.purge',
        module: TRANSPARENCY_MODULE,
        capability: 'trtest.purge.run',
        idempotent: false,
        input: z.strictObject({ nowMs: z.number() }),
        handler: (ctx, input) => ok(purgePort.purge(ctx.tx, input.nowMs)),
      }),
    );
    const before90 = await relay.val<{ purgedCount: number }>('trtest.run.purge', { nowMs: AFTER_Q3_MS + 89 * DAY_MS });
    expect(before90.purgedCount).toBe(0);
    const after90 = await relay.val<{ purgedCount: number }>('trtest.run.purge', { nowMs: AFTER_Q3_MS + 90 * DAY_MS });
    expect(after90.purgedCount).toBeGreaterThan(0);
    expect(Q3_FROZEN_MS).toBeGreaterThan(Q3_END_MS);
  });
});
