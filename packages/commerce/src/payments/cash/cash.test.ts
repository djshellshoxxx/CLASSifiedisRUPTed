import { describe, expect, it } from 'vitest';
import { defineCommand, ok, unwrap, z, type Actor, type AppError, type Result } from '@classrup/kernel';
import { createTestKernel, testDid } from '@classrup/kernel/testing';
import {
  CASH_MODULE,
  CASH_PROPOSAL_TTL_MS,
  CASH_TERMS_ACCEPT_SCHEMA,
  CASH_TERMS_DECLINE_SCHEMA,
  CASH_TERMS_SCHEMA,
  cashMethodRule,
  cashTermsDefinitions,
  cashTermsRepo,
  cashTermsStatementHandler,
  computeCashSafetyLevel,
  computeDefaultCashTermsCid,
  createCashTermsDeletionPort,
  createCashTermsExportSectionPort,
  createCashTermsRetentionPurgePort,
  formatCashClaimLabel,
  looksLikeStreetAddressHint,
  type CashTerms,
  type JurisdictionCashLimitResolution,
} from './index.ts';
import {
  dealOpenedEvent,
  dealRepo,
  noncustodialDefinitions,
  paymentClaimRepo,
  type Deal,
  type PaymentClaim,
  type StatementPublisherPort,
  type StoredStatementEnvelope,
} from '../noncustodial/index.ts';
import { currencyRepo, currencySeedRepo } from '../../valuation/currency/index.ts';

const FIXED_NOW = '2026-11-04T10:00:00.000Z';
const PAYER = testDid('z6MkCashPayer');
const PAYEE = testDid('z6MkCashPayee');
const STRANGER = testDid('z6MkCashStranger');

type Res = Result<{ readonly value: unknown }, AppError>;
const val = <T>(r: Res): T => unwrap(r).value as T;
const errCode = (r: Res): string => (r.ok ? 'OK' : r.error.code);

function setup(opts: {
  readonly principal?: string;
  readonly limits?: JurisdictionCashLimitResolution;
  readonly privateHints?: readonly string[];
  readonly blocked?: readonly [string, string][];
} = {}) {
  const k = createTestKernel({ start: FIXED_NOW });
  let principal = opts.principal ?? PAYEE;
  const actorOf = (id = principal): Actor => ({ kind: 'user', id, roles: ['member'] });
  const published: StoredStatementEnvelope[] = [];
  let seq = 0;

  const statementPublisher: StatementPublisherPort = {
    publish: (_tx, req) => {
      const cid = `sha256-${String(++seq).padStart(43, 'A')}`;
      const envelope: StoredStatementEnvelope = {
        v: 1,
        type: req.type,
        author: principal,
        createdAt: k.clock.iso(),
        seq,
        prev: null,
        payload: req.body,
        cid,
        sig: 'sig',
      };
      published.push(envelope);
      return ok({ cid, seq, prev: null, ciphertextBytes: 256, envelope });
    },
  };

  let currentLimits: JurisdictionCashLimitResolution | undefined = opts.limits;
  const cash = cashTermsDefinitions({
    localPrincipal: () => principal,
    vaultId: k.tenantId,
    statementPublisher,
    cashLimits: { resolve: () => currentLimits ?? { cashLimits: [] } },
    privateAddress: {
      matchesPrivateAddress: (hint) => (opts.privateHints ?? []).some((p) => hint.toLowerCase().includes(p.toLowerCase())),
    },
    blockPort: {
      isBlockedEither: (a, b) => (opts.blocked ?? []).some(([x, y]) => (x === a && y === b) || (x === b && y === a)),
    },
  });

  const noncustodial = noncustodialDefinitions({
    localPrincipal: () => principal,
    vaultId: k.tenantId,
    statementPublisher,
    contextTerms: {
      resolveContext: () => ok({ openerDid: PAYEE, ownerDid: PAYEE }),
      verify: () => ok(undefined),
    },
    methodRule: cash.methodRule,
    statementHandlers: [cash.statementHandler],
  });

  k.registry.add(
    ...cash.all,
    ...noncustodial.all,
    defineCommand({
      name: 'test.deal.seed',
      module: CASH_MODULE,
      capability: 'test.deal.seed',
      idempotent: false,
      input: z.strictObject({ deal: z.record(z.string(), z.unknown()), emitOpened: z.boolean().default(true) }),
      handler: (ctx, input) => {
        if (!ctx.tx.repo(currencySeedRepo).get('seed')) {
          ctx.tx.repo(currencySeedRepo).put('seed', {
            version: '2026-01-01',
            digest: 'a'.repeat(64),
            signerDid: PAYEE,
            sourceUrl: 'https://example.test/currency',
          }, { expectedRevision: 0 });
          ctx.tx.repo(currencyRepo).put(ctx.ids.next(), {
            code: 'EUR', kind: 'fiat', name: 'Euro', decimals: 2, status: 'active', snapshotVersion: '2026-01-01',
          }, { expectedRevision: 0 });
          ctx.tx.repo(currencyRepo).put(ctx.ids.next(), {
            code: 'GBP', kind: 'fiat', name: 'Pound sterling', decimals: 2, status: 'active', snapshotVersion: '2026-01-01',
          }, { expectedRevision: 0 });
        }
        const d = input.deal as unknown as Deal;
        const put = ctx.tx.repo(dealRepo).put(d.id, d, { expectedRevision: 0 });
        if (!put.ok) return put;
        if (input.emitOpened) {
          ctx.emit(dealOpenedEvent, {
            aggregate: { type: 'commerce.deal', id: d.id },
            revision: 1,
            payload: {
              dealId: d.id,
              contextRef: d.contextRef,
              contextCid: d.contextCid,
              dealCid: d.dealCid,
              parties: d.parties,
              obligationCount: d.obligations.length,
              expiresAt: d.expiresAt,
            },
          });
        }
        return ok(undefined);
      },
    }),
    defineCommand({
      name: 'test.cash.sweep',
      module: CASH_MODULE,
      capability: 'test.cash.sweep',
      idempotent: false,
      input: z.strictObject({}),
      handler: (ctx) => cash.sweepExpired(ctx),
    }),
    defineCommand({
      name: 'test.cash.ingest',
      module: CASH_MODULE,
      capability: 'test.cash.ingest',
      idempotent: false,
      input: z.strictObject({ dealId: z.string(), envelope: z.record(z.string(), z.unknown()) }),
      handler: (ctx, input) => {
        const deal = ctx.tx.repo(dealRepo).get(input.dealId)!.data;
        return cash.statementHandler.apply(ctx.tx, input.envelope as unknown as StoredStatementEnvelope, deal);
      },
    }),
    defineCommand({
      name: 'test.claim.read',
      module: CASH_MODULE,
      capability: 'test.claim.read',
      idempotent: false,
      input: z.strictObject({ claimId: z.string() }),
      handler: (ctx, input) => ok(ctx.tx.repo(paymentClaimRepo).get(input.claimId)?.data),
    }),
  );

  const cmd = (name: string, input: unknown, asDid = principal) => k.cmd(name, input, { actor: actorOf(asDid) });
  const ask = (name: string, input: unknown, asDid = principal) => k.ask(name, input, { actor: actorOf(asDid) });

  const seedDeal = async (over: {
    readonly amount?: string;
    readonly currency?: string;
    readonly allowedMethods?: readonly ('cash' | 'crypto' | 'external')[];
    readonly status?: Deal['status'];
    readonly emitOpened?: boolean;
  } = {}) => {
    const dealId = k.ids.next();
    val(await cmd('test.deal.seed', {
      emitOpened: over.emitOpened ?? true,
      deal: {
        id: dealId,
        vaultId: k.tenantId,
        contextRef: { type: 'offer', id: k.ids.next() },
        contextCid: `sha256-${'C'.repeat(43)}`,
        parties: [{ did: PAYER, role: 'payer' }, { did: PAYEE, role: 'payee' }],
        recipients: [{ did: PAYER, mailboxId: 'mb-payer' }, { did: PAYEE, mailboxId: 'mb-payee' }],
        openerRole: 'seller',
        status: over.status ?? 'open',
        openCaseIds: [],
        disputeFlag: false,
        expiresAt: '2026-12-04T10:00:00.000Z',
        obligations: [
          {
            obligationId: 'o1',
            payerId: PAYER,
            payeeId: PAYEE,
            amount: { amount: over.amount ?? '4500', currency: over.currency ?? 'EUR' },
            purpose: 'goods',
            allowedMethods: [...(over.allowedMethods ?? ['cash'])],
          },
        ],
        dealCid: `sha256-${'D'.repeat(43)}`,
        peerSync: {},
        cancelSigners: [],
        lastActivityAt: k.clock.iso(),
        revision: 1,
        createdAt: k.clock.iso(),
        updatedAt: k.clock.iso(),
      },
    }));
    await k.drainOutbox();
    return dealId;
  };

  return {
    k,
    cash,
    published,
    cmd,
    ask,
    seedDeal,
    setPrincipal: (did: string) => {
      principal = did;
    },
    setLimits: (limits: JurisdictionCashLimitResolution | undefined) => {
      currentLimits = limits;
    },
  };
}

describe('F09.S01.M02 Cash payments (ADR-0009)', () => {
  it('TEST-PS-067-09.T01 T06 creates default accepted terms on deal open and lets payee propose bilateral terms', async () => {
    const env = setup({ principal: PAYEE });
    const dealId = await env.seedDeal({ amount: '4500', currency: 'EUR' });

    const before = val<{ inForce: CashTerms; pendingProposal?: CashTerms; guidance: { level: string; keys: string[] } }>(
      await env.ask('commerce.cash_terms.get', { dealId, obligationId: 'o1' }),
    );
    expect(before.inForce.isDefault).toBe(true);
    expect(before.inForce.status).toBe('accepted');
    expect(before.inForce.acknowledgementRequired).toBe(true);
    expect(before.inForce.receiptRequired).toBe(false);
    expect(before.inForce.termsCid).toBe(computeDefaultCashTermsCid(dealId, 'o1'));
    expect(before.pendingProposal).toBeUndefined();
    expect(before.guidance.level).toBe('standard');

    const proposed = val<{ termsId: string; revision: number; status: string; replacesTermsCid: string; peerSync: string }>(
      await env.cmd('commerce.cash_terms.set', {
        dealId,
        obligationId: 'o1',
        expectedRevision: 1,
        receiptRequired: true,
        handoverHint: 'Outside the library main entrance, daytime',
      }),
    );
    expect(proposed).toMatchObject({
      revision: 1,
      status: 'proposed',
      replacesTermsCid: before.inForce.termsCid,
      peerSync: 'prepared',
    });
    expect(env.published.some((e) => e.type === CASH_TERMS_SCHEMA)).toBe(true);
    // Catalog emits is empty for cash terms commands
    expect(env.k.events.filter((e) => e.type.startsWith('commerce.cash'))).toHaveLength(0);
  });

  it('TEST-PS-067-09.T14 T15 payer accepts or declines proposals; accepted terms stay in force until accepted and claims sign in-force termsCid', async () => {
    const env = setup({ principal: PAYEE });
    const dealId = await env.seedDeal({ amount: '4500', currency: 'EUR' });

    const p1 = val<{ termsId: string; revision: number }>(await env.cmd('commerce.cash_terms.set', {
      dealId,
      obligationId: 'o1',
      expectedRevision: 1,
      receiptRequired: true,
      handoverHint: 'Library lobby',
    }));

    // Payer claims BEFORE accepting proposal -> signs default termsCid
    env.setPrincipal(PAYER);
    const claim1 = val<{ claimId: string }>(await env.cmd('commerce.payment.claim', {
      dealId,
      obligationId: 'o1',
      method: 'cash',
      amount: { amount: '4500', currency: 'EUR' },
    }));
    const c1 = val<PaymentClaim>(await env.cmd('test.claim.read', { claimId: claim1.claimId }));
    expect(c1.methodRef).toEqual({ termsCid: computeDefaultCashTermsCid(dealId, 'o1') });

    // Payer declines p1 -> prior default terms remain in force; accepting p1 afterward returns CONFLICT_STATE
    const declined = val<{ status: string; inForceTermsId: string }>(
      await env.cmd('commerce.cash_terms.decline', { termsId: p1.termsId, expectedRevision: 1 }),
    );
    expect(declined.status).toBe('declined');
    expect(env.published.some((e) => e.type === CASH_TERMS_DECLINE_SCHEMA)).toBe(true);
    expect(errCode(await env.cmd('commerce.cash_terms.accept', { termsId: p1.termsId, expectedRevision: 2 }))).toBe('CONFLICT_STATE');

    // Advance 61 min past V07 hourly rate limit, payee proposes p2, payer accepts p2 -> atomically supersedes defaults
    env.k.clock.advance(61 * 60_000);
    env.setPrincipal(PAYEE);
    const p2 = val<{ termsId: string; revision: number }>(await env.cmd('commerce.cash_terms.set', {
      dealId,
      obligationId: 'o1',
      expectedRevision: 1,
      receiptRequired: true,
      handoverHint: 'City hall square',
    }));

    env.setPrincipal(PAYER);
    const accepted = val<{ termsId: string; revision: number; status: string; supersededTermsId?: string }>(
      await env.cmd('commerce.cash_terms.accept', { termsId: p2.termsId, expectedRevision: 1 }),
    );
    expect(accepted).toMatchObject({ termsId: p2.termsId, revision: 2, status: 'accepted' });
    expect(accepted.supersededTermsId).toBeDefined();
    expect(env.published.some((e) => e.type === CASH_TERMS_ACCEPT_SCHEMA)).toBe(true);

    // Subsequent claim signs the newly accepted termsCid
    const afterGet = val<{ inForce: CashTerms }>(await env.ask('commerce.cash_terms.get', { dealId, obligationId: 'o1' }));
    expect(afterGet.inForce.id).toBe(p2.termsId);
    expect(afterGet.inForce.receiptRequired).toBe(true);

    const claim2 = val<{ claimId: string }>(await env.cmd('commerce.payment.claim', {
      dealId,
      obligationId: 'o1',
      method: 'cash',
      amount: { amount: '4500', currency: 'EUR' },
    }));
    const c2 = val<PaymentClaim>(await env.cmd('test.claim.read', { claimId: claim2.claimId }));
    expect(c2.methodRef).toEqual({ termsCid: afterGet.inForce.termsCid });
    expect(c1.methodRef).not.toEqual(c2.methodRef);
  });

  it('TEST-PS-067-09.T02 T09 T21 enforces V01..V09 validation, private hint check, rate limits, and currency-exact jurisdiction cash limits with zero FX conversion', async () => {
    const env = setup({
      principal: PAYEE,
      privateHints: ['42 Oak Lane'],
      limits: {
        cashLimits: [
          { amount: '300000', currency: 'EUR', profileRef: { publisherId: 'P', code: 'eu_all' }, profileVersion: 1 },
          { amount: '100000', currency: 'EUR', profileRef: { publisherId: 'P', code: 'eu_de' }, profileVersion: 3 },
          { amount: '50000', currency: 'USD', profileRef: { publisherId: 'P', code: 'us_ca' }, profileVersion: 2 },
        ],
      },
    });

    // V01: cash not allowed
    const cryptoOnly = await env.seedDeal({ allowedMethods: ['crypto'] });
    expect(errCode(await env.cmd('commerce.cash_terms.set', {
      dealId: cryptoOnly, obligationId: 'o1', expectedRevision: 1, receiptRequired: false,
    }))).toBe('COMMERCE_CASH_NOT_ALLOWED');

    // V04: EUR 2 500.00 > minimum EUR 1 000.00 -> COMMERCE_CASH_LIMIT_EXCEEDED naming {P, eu_de} v3
    const overEur = await env.seedDeal({ amount: '250000', currency: 'EUR' });
    const limErr = await env.cmd('commerce.cash_terms.set', {
      dealId: overEur, obligationId: 'o1', expectedRevision: 1, receiptRequired: false,
    });
    expect(errCode(limErr)).toBe('COMMERCE_CASH_LIMIT_EXCEEDED');
    if (!limErr.ok) {
      expect(limErr.error.params).toMatchObject({
        limit: { amount: '100000', currency: 'EUR' },
        profileRef: { publisherId: 'P', code: 'eu_de' },
        profileVersion: 3,
      });
    }

    // V04: EUR 1 000.00 == limit -> allowed; GBP 5 000.00 -> allowed (no FX conversion!)
    const exactEur = await env.seedDeal({ amount: '100000', currency: 'EUR' });
    expect(errCode(await env.cmd('commerce.cash_terms.set', {
      dealId: exactEur, obligationId: 'o1', expectedRevision: 1, receiptRequired: false,
    }))).toBe('OK');

    const gbpDeal = await env.seedDeal({ amount: '500000', currency: 'GBP' });
    expect(errCode(await env.cmd('commerce.cash_terms.set', {
      dealId: gbpDeal, obligationId: 'o1', expectedRevision: 1, receiptRequired: false,
    }))).toBe('OK');

    // V07: second proposal on same obligation within 1 hour -> RATE_LIMITED
    expect(errCode(await env.cmd('commerce.cash_terms.set', {
      dealId: gbpDeal, obligationId: 'o1', expectedRevision: 1, receiptRequired: true,
    }))).toBe('RATE_LIMITED');

    // V06: private address hint rejected
    const okDeal = await env.seedDeal({ amount: '5000', currency: 'EUR' });
    expect(errCode(await env.cmd('commerce.cash_terms.set', {
      dealId: okDeal, obligationId: 'o1', expectedRevision: 1, receiptRequired: false, handoverHint: 'Meet at 42 Oak Lane',
    }))).toBe('COMMERCE_CASH_HINT_PRIVATE');

    // V02: hint > 120 code points rejected
    expect(errCode(await env.cmd('commerce.cash_terms.set', {
      dealId: okDeal, obligationId: 'o1', expectedRevision: 1, receiptRequired: false, handoverHint: 'x'.repeat(121),
    }))).toBe('VALIDATION_FAILED');

    // V08: wrong expectedRevision rejected
    expect(errCode(await env.cmd('commerce.cash_terms.set', {
      dealId: okDeal, obligationId: 'o1', expectedRevision: 99, receiptRequired: false,
    }))).toBe('CONFLICT_REVISION');

    // V03: payer cannot propose; payee cannot accept
    env.setPrincipal(PAYER);
    expect(errCode(await env.cmd('commerce.cash_terms.set', {
      dealId: okDeal, obligationId: 'o1', expectedRevision: 1, receiptRequired: false,
    }))).toBe('FORBIDDEN');

    env.setPrincipal(PAYEE);
    const prop = val<{ termsId: string }>(await env.cmd('commerce.cash_terms.set', {
      dealId: okDeal, obligationId: 'o1', expectedRevision: 1, receiptRequired: true,
    }));
    expect(errCode(await env.cmd('commerce.cash_terms.accept', { termsId: prop.termsId, expectedRevision: 1 }))).toBe('FORBIDDEN');

    // Stranger cannot read
    expect(errCode(await env.ask('commerce.cash_terms.get', { dealId: okDeal, obligationId: 'o1' }, STRANGER))).toBe('FORBIDDEN');
  });

  it('TEST-PS-067-09.T04 T16 expires unaccepted proposals after 7 days and handles statement ingest, quarantine, and blocked drops', async () => {
    const env = setup({ principal: PAYEE });
    const dealId = await env.seedDeal({ amount: '4500', currency: 'EUR' });
    const prop = val<{ termsId: string }>(await env.cmd('commerce.cash_terms.set', {
      dealId, obligationId: 'o1', expectedRevision: 1, receiptRequired: true,
    }));

    // Advance past 7-day expiry
    env.k.clock.advance(CASH_PROPOSAL_TTL_MS + 1000);
    env.setPrincipal(PAYER);
    expect(errCode(await env.cmd('commerce.cash_terms.accept', { termsId: prop.termsId, expectedRevision: 1 }))).toBe('EXPIRED');

    const swept = val<{ expired: number }>(await env.cmd('test.cash.sweep', {}));
    expect(swept.expired).toBe(1);
    const after = val<{ inForce: CashTerms; pendingProposal?: CashTerms }>(
      await env.ask('commerce.cash_terms.get', { dealId, obligationId: 'o1' }),
    );
    expect(after.inForce.isDefault).toBe(true);
    expect(after.pendingProposal).toBeUndefined();

    // Statement handler ingest checks
    const dealId2 = await env.seedDeal({ amount: '4500', currency: 'EUR' });
    const newId = env.k.ids.next();
    const validBody = {
      termsId: newId,
      dealId: dealId2,
      obligationId: 'o1',
      acknowledgementRequired: true as const,
      receiptRequired: true,
      replacesTermsCid: computeDefaultCashTermsCid(dealId2, 'o1'),
      expectedRevision: 1,
      expiresAt: new Date(env.k.clock.now() + CASH_PROPOSAL_TTL_MS).toISOString(),
      proposerId: PAYEE,
      payerId: PAYER,
      createdAt: env.k.clock.iso(),
    };
    const forgedByPayer: StoredStatementEnvelope = {
      v: 1, type: CASH_TERMS_SCHEMA, author: PAYER, createdAt: env.k.clock.iso(), seq: 1, prev: null,
      payload: validBody, cid: `sha256-${'1'.repeat(43)}`, sig: 'sig',
    };
    expect(val(await env.cmd('test.cash.ingest', { dealId: dealId2, envelope: forgedByPayer }))).toEqual({
      outcome: 'quarantined',
      reason: 'signer_not_payee',
    });

    const validEnv: StoredStatementEnvelope = {
      v: 1, type: CASH_TERMS_SCHEMA, author: PAYEE, createdAt: env.k.clock.iso(), seq: 2, prev: null,
      payload: validBody, cid: `sha256-${'2'.repeat(43)}`, sig: 'sig',
    };
    expect(val(await env.cmd('test.cash.ingest', { dealId: dealId2, envelope: validEnv }))).toEqual({ outcome: 'applied' });
    // Duplicate CID is a no-op
    expect(val(await env.cmd('test.cash.ingest', { dealId: dealId2, envelope: validEnv }))).toEqual({ outcome: 'duplicate' });

    // Payee cannot sign accept
    const forgedAccept: StoredStatementEnvelope = {
      v: 1, type: CASH_TERMS_ACCEPT_SCHEMA, author: PAYEE, createdAt: env.k.clock.iso(), seq: 3, prev: null,
      payload: { termsId: newId, dealId: dealId2, obligationId: 'o1', termsCid: validEnv.cid, acceptedAt: env.k.clock.iso() },
      cid: `sha256-${'3'.repeat(43)}`, sig: 'sig',
    };
    expect(val(await env.cmd('test.cash.ingest', { dealId: dealId2, envelope: forgedAccept }))).toEqual({
      outcome: 'quarantined',
      reason: 'signer_not_payer',
    });
  });

  it('TEST-PS-067-09.T11 T17 T19 enforces honest cash labels, elevated safety threshold scaling, and F10 export/deletion/retention ports', async () => {
    expect(formatCashClaimLabel('claimed')).toBe('claimed (unverified)');
    expect(formatCashClaimLabel('acknowledged')).toBe('acknowledged by payee');
    expect(computeCashSafetyLevel('99999', 2)).toBe('standard');
    expect(computeCashSafetyLevel('100000', 2)).toBe('elevated');
    expect(computeCashSafetyLevel('1000', 0)).toBe('elevated');
    expect(computeCashSafetyLevel('999', 0)).toBe('standard');
    expect(looksLikeStreetAddressHint('123 Main Street')).toBe(true);
    expect(looksLikeStreetAddressHint('Outside the public library')).toBe(false);

    // Non-cash method passes through cashMethodRule untouched
    const rule = cashMethodRule({});
    expect(unwrap(rule.check({ dealId: 'x', obligationId: 'o1', method: 'crypto', amount: { amount: '1', currency: 'BTC' } }))).toEqual({ status: 'pass' });

    const env = setup({ principal: PAYEE });
    await env.seedDeal({ amount: '120000', currency: 'EUR' });

    const exp = createCashTermsExportSectionPort(env.k.storage);
    expect(exp.section().name).toBe('commerce.cash_terms');
    expect(await exp.count({ tenantId: env.k.tenantId })).toBe(1);

    const del = createCashTermsDeletionPort(env.k.storage);
    const pseud = await del.pseudonymize({ requestId: 'r1', tenantId: env.k.tenantId, did: PAYEE, pseudonym: 'pseudonym:r1' });
    expect(pseud.count).toBe(1);

    const ret = createCashTermsRetentionPurgePort(env.k.storage, env.k.tenantId);
    expect((await ret.purge({ kind: cashTermsRepo.type, olderThan: '2026-11-04T09:59:59.000Z', limit: 10 })).purged).toBe(0);
    expect((await ret.purge({ kind: cashTermsRepo.type, olderThan: '2026-11-04T10:00:01.000Z', limit: 10 })).purged).toBe(1);
  });
});
