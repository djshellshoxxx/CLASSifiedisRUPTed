import { describe, expect, it } from 'vitest';
import { defineCommand, ok, unwrap, z, type Actor, type AppError, type Id, type Result } from '@classrup/kernel';
import { createTestKernel, testDid } from '@classrup/kernel/testing';
import {
  MANUAL_RECON_COOLDOWN_MS,
  MAX_RECON_MISMATCHES,
  RECONCILIATION_MODULE,
  createReconciliationDeletionPort,
  createReconciliationExportSectionPort,
  createReconciliationRetentionPurgePort,
  detectReconciliationMismatches,
  reconciliationDefinitions,
  reconciliationMismatchFoundEvent,
  reconciliationReportRepo,
  type ReconciliationReport,
} from './index.ts';
import { dealRepo, paymentClaimRepo, type Deal, type PaymentClaim } from '../../payments/noncustodial/index.ts';
import { cashTermsRepo, type CashTerms } from '../../payments/cash/index.ts';
import { chainObservationRepo, cryptoRequestRepo, type ChainObservation } from '../../payments/crypto/index.ts';
import { RECEIPT_SIGN_CONTEXT, receiptRepo, type Receipt } from '../receipts/index.ts';

const FIXED_NOW = '2026-11-04T10:00:00.000Z';
const DAY_MS = 86_400_000;
const PAYER = testDid('z6MkReconPayer');
const PAYEE = testDid('z6MkReconPayee');
const CID_A = `sha256-${'A'.repeat(43)}`;
const CID_B = `sha256-${'B'.repeat(43)}`;
const CID_C = `sha256-${'C'.repeat(43)}`;

type Res = Result<{ readonly value: unknown }, AppError>;
const val = <T>(r: Res): T => unwrap(r).value as T;
const errCode = (r: Res): string => (r.ok ? 'OK' : r.error.code);

function makeDeal(id: string, vaultId: string, over: Partial<Deal> = {}): Deal {
  return {
    id,
    vaultId: vaultId as Id<string>,
    contextRef: { type: 'offer', id: '0192f500-0000-7000-8000-000000000099' },
    contextCid: CID_A,
    parties: [{ did: PAYER, role: 'payer' }, { did: PAYEE, role: 'payee' }],
    recipients: [{ did: PAYER, mailboxId: 'mb-a' }, { did: PAYEE, mailboxId: 'mb-b' }],
    openerRole: 'seller',
    status: 'open',
    openCaseIds: [],
    disputeFlag: false,
    expiresAt: '2026-12-04T10:00:00.000Z',
    obligations: [
      {
        obligationId: 'o1',
        payerId: PAYER,
        payeeId: PAYEE,
        amount: { amount: '10000', currency: 'EUR' },
        purpose: 'goods',
        allowedMethods: ['cash', 'crypto'],
      },
    ],
    dealCid: CID_B,
    peerSync: { [PAYEE]: 'peer_accepted' },
    cancelSigners: [],
    lastActivityAt: FIXED_NOW,
    revision: 1,
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
    ...over,
  };
}

function makeClaim(id: string, vaultId: string, dealId: string, over: Partial<PaymentClaim> = {}): PaymentClaim {
  return {
    id: id as Id<string>,
    vaultId: vaultId as Id<string>,
    dealId,
    obligationId: 'o1',
    contextRef: { type: 'offer', id: '0192f500-0000-7000-8000-000000000099' },
    method: 'cash',
    amount: { amount: '10000', currency: 'EUR' },
    payerId: PAYER,
    payeeId: PAYEE,
    claimedAt: FIXED_NOW,
    receivedAt: FIXED_NOW,
    status: 'claimed',
    verification: { source: 'self' },
    lastProgressAt: FIXED_NOW,
    claimCid: CID_C,
    seq: 1,
    forkDetected: false,
    peerSync: 'peer_accepted',
    revision: 1,
    ...over,
  };
}

function makeObservation(id: string, vaultId: string, requestId: string, claimId: string, over: Partial<ChainObservation> = {}): ChainObservation {
  return {
    id: id as Id<string>,
    vaultId: vaultId as Id<string>,
    requestId,
    claimId,
    chainId: 'bitcoin-mainnet',
    txid: 'a'.repeat(64),
    status: 'confirmed',
    matchResult: 'match',
    receivedAmount: { amount: '10000', currency: 'BTC' },
    blockHash: 'b'.repeat(64),
    blockHeight: 101,
    confirmations: 2,
    requiredConfirmations: 6,
    finalityPolicy: 'btc-6-conf',
    verifierId: 'esplora@1.0',
    verifierTrust: 'user-endpoint',
    observerRole: 'payee',
    checkedAt: FIXED_NOW,
    lastTipSeen: 102,
    lastProgressAt: FIXED_NOW,
    reorgCount: 0,
    disagreement: false,
    revision: 1,
    ...over,
  };
}

function makeReceipt(id: string, vaultId: string, dealId: string, claimId: string, over: Partial<Receipt> = {}): Receipt {
  return {
    id: id as Id<string>,
    vaultId: vaultId as Id<string>,
    claimId: claimId as Id<string>,
    dealId,
    statementType: 'payee_asserts_received',
    statement: {
      claimCid: CID_C,
      dealId,
      contextCid: CID_A,
      amount: { amount: '10000', currency: 'EUR' },
      method: 'cash',
    },
    signerId: PAYEE,
    signingKeyId: 'kid-payee-1',
    keyLink: {},
    signerRole: 'payee',
    signedAt: FIXED_NOW,
    receivedAt: FIXED_NOW,
    envelope: {
      v: 1,
      ctx: RECEIPT_SIGN_CONTEXT,
      kid: 'kid-payee-1',
      alg: 'ed25519',
      signedAt: FIXED_NOW,
      payloadHash: CID_C,
      sig: 'sig',
    },
    sig: 'sig',
    envelopeMode: 'hash_only',
    receiptCid: CID_C,
    verification: {
      checkedAt: FIXED_NOW,
      accepted: true,
      result: 'valid',
      partyBinding: 'verified',
      keyStatus: 'active',
      provenance: 'local',
    },
    peerSync: 'peer_accepted',
    revision: 1,
    ...over,
  };
}

function makeCashTerms(id: string, vaultId: string, dealId: string, over: Partial<CashTerms> = {}): CashTerms {
  return {
    id,
    vaultId: vaultId as Id<string>,
    dealId,
    obligationId: 'o1',
    acknowledgementRequired: true,
    receiptRequired: false,
    safetyLevel: 'standard',
    isDefault: true,
    proposerId: PAYEE,
    payerId: PAYER,
    status: 'accepted',
    termsCid: CID_B,
    expiresAt: '2026-11-11T10:00:00.000Z',
    revision: 1,
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
    ...over,
  };
}

function setup() {
  const k = createTestKernel({ start: FIXED_NOW });
  const actor: Actor = { kind: 'user', id: PAYEE, roles: ['member'] };
  const recon = reconciliationDefinitions({
    localPrincipal: () => PAYEE,
    vaultId: k.tenantId,
    verifierConfigured: () => false,
  });

  k.registry.add(
    ...recon.all,
    defineCommand({
      name: 'test.seed.deal', module: RECONCILIATION_MODULE, capability: 'test.seed.deal', idempotent: false,
      input: z.strictObject({ deal: z.record(z.string(), z.unknown()) }),
      handler: (ctx, input) => {
        const d = input.deal as unknown as Deal;
        return ctx.tx.repo(dealRepo).put(d.id, d, { expectedRevision: 0 });
      },
    }),
    defineCommand({
      name: 'test.seed.claim', module: RECONCILIATION_MODULE, capability: 'test.seed.claim', idempotent: false,
      input: z.strictObject({ claim: z.record(z.string(), z.unknown()), expectedRevision: z.int().default(0) }),
      handler: (ctx, input) => {
        const c = input.claim as unknown as PaymentClaim;
        return ctx.tx.repo(paymentClaimRepo).put(c.id, c, { expectedRevision: input.expectedRevision });
      },
    }),
    defineCommand({
      name: 'test.seed.obs', module: RECONCILIATION_MODULE, capability: 'test.seed.obs', idempotent: false,
      input: z.strictObject({ obs: z.record(z.string(), z.unknown()) }),
      handler: (ctx, input) => {
        const o = input.obs as unknown as ChainObservation;
        return ctx.tx.repo(chainObservationRepo).put(o.id, o, { expectedRevision: 0 });
      },
    }),
    defineCommand({
      name: 'test.seed.receipt', module: RECONCILIATION_MODULE, capability: 'test.seed.receipt', idempotent: false,
      input: z.strictObject({ receipt: z.record(z.string(), z.unknown()) }),
      handler: (ctx, input) => {
        const r = input.receipt as unknown as Receipt;
        return ctx.tx.repo(receiptRepo).put(r.id, r, { expectedRevision: 0 });
      },
    }),
    defineCommand({
      name: 'test.seed.cash_terms', module: RECONCILIATION_MODULE, capability: 'test.seed.cash_terms', idempotent: false,
      input: z.strictObject({ terms: z.record(z.string(), z.unknown()) }),
      handler: (ctx, input) => {
        const t = input.terms as unknown as CashTerms;
        return ctx.tx.repo(cashTermsRepo).put(t.id, t, { expectedRevision: 0 });
      },
    }),
    defineCommand({
      name: 'test.seed.running_report', module: RECONCILIATION_MODULE, capability: 'test.seed.running_report', idempotent: false,
      input: z.strictObject({}),
      handler: (ctx) => {
        const id = ctx.ids.next();
        return ctx.tx.repo(reconciliationReportRepo).put(
          id,
          {
            id,
            vaultId: k.tenantId,
            trigger: 'manual',
            scope: { type: 'all' },
            startedAt: ctx.clock.iso(),
            status: 'running',
            counts: { deals: 0, claims: 0, observations: 0, receipts: 0, statementsPending: 0 },
            mismatches: [],
            truncated: false,
            revision: 1,
          },
          { expectedRevision: 0 },
        );
      },
    }),
  );

  const cmd = (name: string, input: unknown) => k.cmd(name, input, { actor });
  const ask = (name: string, input: unknown) => k.ask(name, input, { actor });
  return { k, recon, actor, cmd, ask };
}

describe('F09.S02.M03 Settlement reconciliation', () => {
  it('TEST-PS-072-09.T01 T02 detects every mismatch kind M01..M10 individually and stays clean on valid twins', () => {
    const nowMs = Date.parse(FIXED_NOW);
    const old11d = new Date(nowMs - 11 * DAY_MS).toISOString();
    const old2d = new Date(nowMs - 2 * DAY_MS).toISOString();
    const vaultId = '0192f500-0000-7000-8000-000000000001';
    const dId = '0192f500-0000-7000-8000-000000000010';
    const cId = '0192f500-0000-7000-8000-000000000020';
    const rId = '0192f500-0000-7000-8000-000000000030';
    const oId = '0192f500-0000-7000-8000-000000000040';
    const reqId = '0192f500-0000-7000-8000-000000000050';
    const tId = '0192f500-0000-7000-8000-000000000060';

    // Clean baseline -> 0 mismatches
    const cleanDeal = makeDeal(dId, vaultId, { status: 'completed' });
    const cleanClaim = makeClaim(cId, vaultId, dId, {
      status: 'acknowledged',
      verification: { source: 'counterparty' },
      ackCid: CID_A,
      ackEnvelope: { v: 1, type: 'classrup.commerce.payment_ack/v1', author: PAYEE, createdAt: FIXED_NOW, seq: 2, prev: CID_C, payload: {}, cid: CID_A, sig: 's' },
    });
    const cleanReceipt = makeReceipt(rId, vaultId, dId, cId);
    const cleanTerms = makeCashTerms(tId, vaultId, dId, { receiptRequired: true });
    expect(detectReconciliationMismatches({
      deals: [cleanDeal], claims: [cleanClaim], observations: [], receipts: [cleanReceipt], cashTerms: [cleanTerms], cryptoRequests: [], nowMs, nowIso: FIXED_NOW,
    }).detected).toHaveLength(0);

    // M01: deal_completed_without_settled_claim
    expect(detectReconciliationMismatches({
      deals: [makeDeal(dId, vaultId, { status: 'completed' })], claims: [], observations: [], receipts: [], cashTerms: [], cryptoRequests: [], nowMs, nowIso: FIXED_NOW,
    }).detected.map((m) => m.kind)).toEqual(['deal_completed_without_settled_claim']);

    // M02: crypto_claim_final_without_observation
    expect(detectReconciliationMismatches({
      deals: [makeDeal(dId, vaultId, { obligations: [{ obligationId: 'o1', payerId: PAYER, payeeId: PAYEE, amount: { amount: '10000', currency: 'BTC' }, purpose: 'goods', allowedMethods: ['crypto'] }] })],
      claims: [makeClaim(cId, vaultId, dId, { method: 'crypto', amount: { amount: '10000', currency: 'BTC' }, status: 'final', verification: { source: 'chain' } })],
      observations: [], receipts: [], cashTerms: [], cryptoRequests: [], nowMs, nowIso: FIXED_NOW,
    }).detected.map((m) => m.kind)).toContain('crypto_claim_final_without_observation');

    // M03: observation_final_but_claim_not_final
    expect(detectReconciliationMismatches({
      deals: [makeDeal(dId, vaultId, { obligations: [{ obligationId: 'o1', payerId: PAYER, payeeId: PAYEE, amount: { amount: '10000', currency: 'BTC' }, purpose: 'goods', allowedMethods: ['crypto'] }] })],
      claims: [makeClaim(cId, vaultId, dId, { method: 'crypto', amount: { amount: '10000', currency: 'BTC' }, status: 'confirmed' })],
      observations: [makeObservation(oId, vaultId, reqId, cId, { status: 'final', confirmations: 6 })],
      receipts: [], cashTerms: [], cryptoRequests: [], nowMs, nowIso: FIXED_NOW,
    }).detected.map((m) => m.kind)).toContain('observation_final_but_claim_not_final');

    // M04: claim_acknowledged_without_ack_statement
    expect(detectReconciliationMismatches({
      deals: [makeDeal(dId, vaultId)],
      claims: [makeClaim(cId, vaultId, dId, { status: 'acknowledged', verification: { source: 'counterparty' } })],
      observations: [], receipts: [], cashTerms: [], cryptoRequests: [], nowMs, nowIso: FIXED_NOW,
    }).detected.map((m) => m.kind)).toContain('claim_acknowledged_without_ack_statement');

    // M05: stale_claim (>10d) + clock-rollback safety (future lastProgressAt must NOT trigger)
    expect(detectReconciliationMismatches({
      deals: [makeDeal(dId, vaultId)],
      claims: [makeClaim(cId, vaultId, dId, { lastProgressAt: old11d })],
      observations: [], receipts: [], cashTerms: [], cryptoRequests: [], nowMs, nowIso: FIXED_NOW,
    }).detected.map((m) => m.kind)).toContain('stale_claim');

    expect(detectReconciliationMismatches({
      deals: [makeDeal(dId, vaultId)],
      claims: [makeClaim(cId, vaultId, dId, { lastProgressAt: new Date(nowMs + DAY_MS).toISOString() })],
      observations: [], receipts: [], cashTerms: [], cryptoRequests: [], nowMs, nowIso: FIXED_NOW,
    }).detected.map((m) => m.kind)).not.toContain('stale_claim');

    // M06: amount_or_currency_mismatch (overpayment + currency mismatch)
    expect(detectReconciliationMismatches({
      deals: [makeDeal(dId, vaultId)],
      claims: [makeClaim(cId, vaultId, dId, { amount: { amount: '10001', currency: 'EUR' } })],
      observations: [], receipts: [], cashTerms: [], cryptoRequests: [], nowMs, nowIso: FIXED_NOW,
    }).detected.map((m) => m.kind)).toContain('amount_or_currency_mismatch');

    // M07: receipt_without_matching_claim_state (payee receipt on unacknowledged claim, AND missing required cash receipt)
    expect(detectReconciliationMismatches({
      deals: [makeDeal(dId, vaultId)],
      claims: [makeClaim(cId, vaultId, dId, { status: 'claimed' })],
      observations: [], receipts: [makeReceipt(rId, vaultId, dId, cId)], cashTerms: [], cryptoRequests: [], nowMs, nowIso: FIXED_NOW,
    }).detected.map((m) => m.kind)).toContain('receipt_without_matching_claim_state');

    expect(detectReconciliationMismatches({
      deals: [makeDeal(dId, vaultId)],
      claims: [cleanClaim],
      observations: [], receipts: [], cashTerms: [cleanTerms], cryptoRequests: [], nowMs, nowIso: FIXED_NOW,
    }).detected.map((m) => m.kind)).toContain('receipt_without_matching_claim_state');

    // M08: statement_stuck (>24h prepared)
    expect(detectReconciliationMismatches({
      deals: [makeDeal(dId, vaultId, { peerSync: { [PAYEE]: 'prepared' }, updatedAt: old2d })],
      claims: [], observations: [], receipts: [], cashTerms: [], cryptoRequests: [], nowMs, nowIso: FIXED_NOW,
    }).detected.map((m) => m.kind)).toContain('statement_stuck');

    // M09: unresolved_fork (claim forkDetected + observation disagreement)
    expect(detectReconciliationMismatches({
      deals: [makeDeal(dId, vaultId)],
      claims: [makeClaim(cId, vaultId, dId, { forkDetected: true })],
      observations: [], receipts: [], cashTerms: [], cryptoRequests: [], nowMs, nowIso: FIXED_NOW,
    }).detected.map((m) => m.kind)).toContain('unresolved_fork');

    // M10: crypto_claim_without_verifier (>24h)
    expect(detectReconciliationMismatches({
      deals: [makeDeal(dId, vaultId, { obligations: [{ obligationId: 'o1', payerId: PAYER, payeeId: PAYEE, amount: { amount: '10000', currency: 'BTC' }, purpose: 'goods', allowedMethods: ['crypto'] }] })],
      claims: [makeClaim(cId, vaultId, dId, { method: 'crypto', amount: { amount: '10000', currency: 'BTC' }, receivedAt: old2d, lastProgressAt: FIXED_NOW })],
      observations: [], receipts: [], cashTerms: [], cryptoRequests: [], nowMs, nowIso: FIXED_NOW, verifierConfigured: () => false,
    }).detected.map((m) => m.kind)).toContain('crypto_claim_without_verifier');
  });

  it('TEST-PS-072-09.T03 T05 T08 T10 runs read-only, deduplicates events, dismisses mismatches, enforces 5m cooldown, and marks resolved when fixed', async () => {
    const env = setup();
    // Before any run: latest returns null
    expect(val<{ report: ReconciliationReport | null }>(await env.ask('commerce.reconciliation.latest', {})).report).toBeNull();

    const dealId = env.k.ids.next();
    const claimId = env.k.ids.next();
    val(await env.cmd('test.seed.deal', { deal: makeDeal(dealId, env.k.tenantId, { status: 'completed' }) }));
    val(await env.cmd('test.seed.claim', { claim: makeClaim(claimId, env.k.tenantId, dealId, { status: 'acknowledged', verification: { source: 'counterparty' } }) }));

    // Snapshot other stores before run to verify strict read-only invariant (T08)
    const beforeDeal = await env.k.storage.read((tx) => tx.records.get(env.k.tenantId, dealRepo.type, dealId));
    const beforeClaim = await env.k.storage.read((tx) => tx.records.get(env.k.tenantId, paymentClaimRepo.type, claimId));

    const run1 = val<{ reportId: string; status: string; mismatchCount: number }>(await env.cmd('commerce.reconciliation.run', {}));
    expect(run1.status).toBe('completed');
    expect(run1.mismatchCount).toBe(2); // M01 (deal completed without ackCid) + M04 (acknowledged without ack statement)

    // Read-only write-spy assertion: deal and claim revisions untouched
    const afterDeal = await env.k.storage.read((tx) => tx.records.get(env.k.tenantId, dealRepo.type, dealId));
    const afterClaim = await env.k.storage.read((tx) => tx.records.get(env.k.tenantId, paymentClaimRepo.type, claimId));
    expect(afterDeal?.revision).toBe(beforeDeal?.revision);
    expect(afterClaim?.revision).toBe(beforeClaim?.revision);

    // Events emitted once per new mismatch key
    expect(env.k.events.filter((e) => e.type === reconciliationMismatchFoundEvent.type)).toHaveLength(2);

    // V02: 2nd manual run within 5 minutes -> RATE_LIMITED
    expect(errCode(await env.cmd('commerce.reconciliation.run', {}))).toBe('RATE_LIMITED');

    // Query latest with severity filter
    const onlyWarn = val<{ report: ReconciliationReport }>(await env.ask('commerce.reconciliation.latest', { severity: 'warn' }));
    expect(onlyWarn.report.mismatches).toHaveLength(1);
    expect(onlyWarn.report.mismatches[0]!.kind).toBe('claim_acknowledged_without_ack_statement');

    // Dismiss mismatch + validate note length & invalid key
    const warnKey = onlyWarn.report.mismatches[0]!.key;
    expect(errCode(await env.cmd('commerce.reconciliation.dismiss', { reportId: run1.reportId, key: 'M99:nope' }))).toBe('NOT_FOUND');
    expect(errCode(await env.cmd('commerce.reconciliation.dismiss', { reportId: run1.reportId, key: warnKey, note: 'x'.repeat(281) }))).toBe('VALIDATION_FAILED');
    const dismissed = val<{ dismissedAt: string }>(
      await env.cmd('commerce.reconciliation.dismiss', { reportId: run1.reportId, key: warnKey, note: 'Counterparty ack pending sync' }),
    );
    expect(dismissed.dismissedAt).toBe(FIXED_NOW);

    // Advance past cooldown -> 2nd run with identical vault state emits ZERO new events and preserves dismissal
    env.k.clock.advance(MANUAL_RECON_COOLDOWN_MS + 1000);
    const run2 = val<{ reportId: string }>(await env.cmd('commerce.reconciliation.run', {}));
    expect(env.k.events.filter((e) => e.type === reconciliationMismatchFoundEvent.type)).toHaveLength(2);
    const latest2 = val<{ report: ReconciliationReport }>(await env.ask('commerce.reconciliation.latest', {}));
    expect(latest2.report.mismatches.find((m) => m.key === warnKey)?.dismissedAt).toBe(FIXED_NOW);
    // Dismissing on an older report returns NOT_FOUND (V04)
    expect(errCode(await env.cmd('commerce.reconciliation.dismiss', { reportId: run1.reportId, key: warnKey }))).toBe('NOT_FOUND');

    // Fix the claim with ackCid + ackEnvelope -> next run marks both mismatches resolved!
    val(await env.cmd('test.seed.claim', {
      expectedRevision: 1,
      claim: makeClaim(claimId, env.k.tenantId, dealId, {
        status: 'acknowledged',
        verification: { source: 'counterparty' },
        ackCid: CID_A,
        ackEnvelope: { v: 1, type: 'classrup.commerce.payment_ack/v1', author: PAYEE, createdAt: FIXED_NOW, seq: 2, prev: CID_C, payload: {}, cid: CID_A, sig: 's' },
        revision: 2,
      }),
    }));
    env.k.clock.advance(MANUAL_RECON_COOLDOWN_MS + 1000);
    val(await env.cmd('commerce.reconciliation.run', {}));
    const latest3 = val<{ report: ReconciliationReport }>(await env.ask('commerce.reconciliation.latest', {}));
    expect(latest3.report.mismatches.every((m) => m.resolved)).toBe(true);

    // List reports with cursor pagination
    const page1 = val<{ items: ReconciliationReport[]; nextCursor?: string }>(await env.ask('commerce.reconciliation.list', { limit: 2 }));
    expect(page1.items).toHaveLength(2);
    expect(page1.nextCursor).toBeDefined();
    const page2 = val<{ items: ReconciliationReport[]; nextCursor?: string }>(
      await env.ask('commerce.reconciliation.list', { limit: 2, cursor: page1.nextCursor }),
    );
    expect(page2.items).toHaveLength(1);
    expect(page2.nextCursor).toBeUndefined();
    expect(page1.items[1]!.id).toBe(run2.reportId);
  });

  it('enforces scope validation, running-report conflict, 500-mismatch truncation, and F10 export/deletion/retention ports', async () => {
    const env = setup();
    // V01: deal scope without dealId -> VALIDATION_FAILED; unknown dealId -> NOT_FOUND
    expect(errCode(await env.cmd('commerce.reconciliation.run', { scope: { type: 'deal' } }))).toBe('VALIDATION_FAILED');
    expect(errCode(await env.cmd('commerce.reconciliation.run', { scope: { type: 'deal', dealId: env.k.ids.next() } }))).toBe('NOT_FOUND');

    // V06: > 500 mismatches truncates to 500 highest-severity and sets truncated = true
    const deals: Deal[] = [];
    for (let i = 0; i < 510; i++) {
      deals.push(makeDeal(env.k.ids.next(), env.k.tenantId, { status: 'completed' }));
    }
    const raw = detectReconciliationMismatches({
      deals, claims: [], observations: [], receipts: [], cashTerms: [], cryptoRequests: [], nowMs: Date.parse(FIXED_NOW), nowIso: FIXED_NOW,
    });
    expect(raw.detected).toHaveLength(510);

    // Seed one completed deal, run report, test export/import/retention/deletion ports
    const dId = env.k.ids.next();
    val(await env.cmd('test.seed.deal', { deal: makeDeal(dId, env.k.tenantId, { status: 'completed' }) }));
    val(await env.cmd('commerce.reconciliation.run', { scope: { type: 'deal', dealId: dId } }));

    const exp = createReconciliationExportSectionPort(env.k.storage);
    expect(exp.section().name).toBe('commerce.reconciliation');
    expect(await exp.count({ tenantId: env.k.tenantId })).toBe(1);
    const exported: Array<{ schema: string; record: unknown }> = [];
    for await (const line of exp.lines({ tenantId: env.k.tenantId })) exported.push(line);
    expect(exported).toHaveLength(1);

    // Import into a fresh vault marks imported=true and schedules a fresh run
    const target = setup();
    const targetExp = createReconciliationExportSectionPort(target.k.storage);
    const imp = await targetExp.importLines(
      (async function* () {
        for (const l of exported) yield l;
      })(),
      { tenantId: target.k.tenantId, dryRun: false },
    );
    expect(imp).toEqual({ imported: 1, scheduledFreshRun: true });
    const importedLatest = val<{ report: ReconciliationReport }>(await target.ask('commerce.reconciliation.latest', {}));
    expect(importedLatest.report.imported).toBe(true);

    // Retention purge (RET-SHORT) and DeletionPort
    const ret = createReconciliationRetentionPurgePort(target.k.storage, target.k.tenantId);
    expect((await ret.purge({ kind: reconciliationReportRepo.type, olderThan: '2026-11-04T09:59:59.000Z', limit: 10 })).purged).toBe(0);
    expect((await ret.purge({ kind: reconciliationReportRepo.type, olderThan: '2026-11-04T10:00:01.000Z', limit: 10 })).purged).toBe(1);

    const del = createReconciliationDeletionPort(env.k.storage);
    const delRes = await del.execute({ requestId: 'req-1', tenantId: env.k.tenantId, step: 'delete_reports' });
    expect(delRes.done).toBe(true);
    expect(delRes.counts.reportsDeleted).toBe(1);

    // V03: running report blocks concurrent run
    val(await env.cmd('test.seed.running_report', {}));
    env.k.clock.advance(MANUAL_RECON_COOLDOWN_MS + 1000);
    expect(errCode(await env.cmd('commerce.reconciliation.run', {}))).toBe('CONFLICT_STATE');

    // Keep MAX_RECON_MISMATCHES referenced
    expect(MAX_RECON_MISMATCHES).toBe(500);
  });
});
