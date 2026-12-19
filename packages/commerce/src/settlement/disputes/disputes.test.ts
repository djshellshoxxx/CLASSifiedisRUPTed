import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unwrap, type Actor, type AppError, type Result } from '@classrup/kernel';
import { createTestKernel } from '@classrup/kernel/testing';
import { classification } from '@classrup/privacy';
import {
  DEFAULT_DEAL_DISPOSITION,
  DISPUTES_MODULE,
  DISPUTE_SCHEMA,
  MAX_ATTACHMENT_BYTES,
  MAX_EVIDENCE_PER_PARTY,
  canTransitionDispute,
  createDisputeDeletionPort,
  createDisputeExportSectionPort,
  createDisputeRetentionPurgePort,
  createDisputeStatementHandler,
  deriveDisputeCaseId,
  disputeCaseSchema,
  disputeOpenedEvent,
  disputeResolvedEvent,
  disputesDefinitions,
  disputesErrors,
  type DisputeContextPort,
  type DisputeMediatorDirectoryEntry,
  type DisputeOptions,
} from './index.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const FIXED_NOW_ISO = '2026-11-04T10:00:00.000Z';
const DAY_MS = 86_400_000;
const VAULT_ID = '0192f4a0-0000-7000-8000-000000000001';
const DEAL_ID = '0192f4a1-0000-8000-8000-000000000001';
const CYCLE_ID = '0192f4a1-0000-8000-8000-000000000002';
const BOOKING_ID = '0192f4a1-0000-8000-8000-000000000003';
const CONTEXT_CID = `sha256-${'A'.repeat(43)}`;
const BLOB_REF = `blob:sha256-${'B'.repeat(43)}`;

const ALICE = 'did:key:z6MkAlice000000000000000000000000000001';
const BOB = 'did:key:z6MkBob00000000000000000000000000000002';
const CAROL = 'did:key:z6MkCarol000000000000000000000000000003';
const MEDIATOR = 'did:key:z6MkMed00000000000000000000000000000004';
const STRANGER = 'did:key:z6MkStranger00000000000000000000000005';

function makeActor(did: string): Actor {
  return { kind: 'user', id: did, roles: ['member'] };
}

function verifiedDirEntry(mediatorDid = MEDIATOR): DisputeMediatorDirectoryEntry {
  return {
    mediatorDid,
    relayId: 'relay-alpha',
    policyUrl: 'https://relay.example/mediation',
    validUntil: '2027-01-01T00:00:00.000Z',
    relaySig: 'valid-relay-sig',
  };
}

function setup(opts: {
  blockedPairs?: Array<[string, string]>;
  currencies?: Set<string>;
} = {}) {
  const blocked = opts.blockedPairs ?? [];
  const currencies = opts.currencies ?? new Set(['EUR', 'USD', 'BTC']);
  const contexts: Record<string, { parties: Array<{ did: string; role: string }>; contextCid: string }> = {
    [`deal:${DEAL_ID}`]: {
      parties: [
        { did: ALICE, role: 'payer' },
        { did: BOB, role: 'payee' },
      ],
      contextCid: CONTEXT_CID,
    },
    [`cycle:${CYCLE_ID}`]: {
      parties: [
        { did: ALICE, role: 'participant' },
        { did: BOB, role: 'participant' },
        { did: CAROL, role: 'participant' },
      ],
      contextCid: CONTEXT_CID,
    },
    [`booking:${BOOKING_ID}`]: {
      parties: [
        { did: ALICE, role: 'client' },
        { did: BOB, role: 'provider' },
      ],
      contextCid: CONTEXT_CID,
    },
  };

  const contextPort: DisputeContextPort = {
    types: ['deal', 'payment_claim', 'cycle', 'booking', 'rental_deposit', 'rental_damage'],
    resolve: (ref) => contexts[`${ref.type}:${ref.id}`],
  };

  const disputeOpts: DisputeOptions = {
    vaultId: VAULT_ID,
    contextPort,
    mediatorDirectory: {
      verifyEntry: (entry) => entry.relaySig === 'valid-relay-sig' && entry.relayId === 'relay-alpha' && Date.parse(entry.validUntil) > Date.parse(FIXED_NOW_ISO),
    },
    blockPort: {
      isBlockedEither: (a, b) => blocked.some(([x, y]) => (x === a && y === b) || (x === b && y === a)),
    },
    currencyPort: {
      isKnownCurrency: (code) => currencies.has(code),
    },
  };

  const kernel = createTestKernel({
    definitions: disputesDefinitions(disputeOpts),
    start: FIXED_NOW_ISO,
  });

  const cmd = async <T = Record<string, unknown>>(name: string, input: unknown, did = ALICE): Promise<Result<T, AppError>> => {
    const r = await kernel.cmd(name, input, { actor: makeActor(did), tenantId: VAULT_ID });
    return r.ok ? okWrap(r.value.value as T) : r;
  };
  const qry = async <T = Record<string, unknown>>(name: string, input: unknown, did = ALICE): Promise<Result<T, AppError>> => {
    const r = await kernel.ask(name, input, { actor: makeActor(did), tenantId: VAULT_ID });
    return r.ok ? okWrap(r.value.value as T) : r;
  };

  return { kernel, cmd, qry, disputeOpts };
}

function okWrap<T>(value: T): Result<T, AppError> {
  return { ok: true, value };
}

function errCode(r: Result<unknown, AppError>): string {
  return r.ok ? 'OK' : r.error.code;
}

describe('F09.S02.M02 Disputes', () => {
  it('TEST-PS-070-09.T01 opens a case deterministically with deadlines and parties from DisputeContextPort', async () => {
    const env = setup();
    const opened = unwrap(await env.cmd<{ caseId: string; revision: number; caseCid: string; parties: unknown[]; deadlines: { responseBy: string; lapseAt: string } }>('commerce.dispute.open', {
      contextRef: { type: 'deal', id: DEAL_ID },
      reason: 'not_received',
      description: 'Paid cash at the station but item was not handed over.',
    }, ALICE));
    expect(opened.caseId).toBe(deriveDisputeCaseId({ type: 'deal', id: DEAL_ID }, ALICE, 1));
    expect(opened.revision).toBe(1);
    expect(opened.parties).toEqual([
      { did: ALICE, role: 'payer' },
      { did: BOB, role: 'payee' },
    ]);
    expect(Date.parse(opened.deadlines.responseBy) - Date.parse(FIXED_NOW_ISO)).toBe(7 * DAY_MS);
    expect(Date.parse(opened.deadlines.lapseAt) - Date.parse(FIXED_NOW_ISO)).toBe(30 * DAY_MS);

    const evt = env.kernel.events.find((e) => e.type === disputeOpenedEvent.type);
    expect(evt?.payload).toMatchObject({
      caseId: opened.caseId,
      caseCid: opened.caseCid,
      contextRef: { type: 'deal', id: DEAL_ID },
      contextCid: CONTEXT_CID,
      openerId: ALICE,
      respondentIds: [BOB],
    });
  });

  it('TEST-PS-070-09.T02 keeps outcome advisory with no executable money fields and applies default deal mapping', async () => {
    const env = setup();
    const opened = unwrap(await env.cmd<{ caseId: string }>('commerce.dispute.open', {
      contextRef: { type: 'deal', id: DEAL_ID },
      reason: 'not_received',
      description: 'Missing item.',
    }, ALICE));
    unwrap(await env.cmd('commerce.dispute.respond', {
      caseId: opened.caseId,
      expectedRevision: 1,
      response: 'contest',
      description: 'Handed over at 10:00.',
    }, BOB));
    const proposed = unwrap(await env.cmd<{ revision: number; status: string; requiresAcceptanceBy: string[] }>('commerce.dispute.propose_outcome', {
      caseId: opened.caseId,
      expectedRevision: 2,
      type: 'refund_claimed',
      advisoryRefund: { amount: '4500', currency: 'EUR' },
    }, ALICE));
    expect(proposed.status).toBe('outcome_proposed');
    expect(proposed.requiresAcceptanceBy).toEqual([ALICE, BOB]);

    const resolved = unwrap(await env.cmd<{ status: string; resolution: string }>('commerce.dispute.accept_outcome', {
      caseId: opened.caseId,
      expectedRevision: 3,
      accept: true,
    }, BOB));
    expect(resolved).toMatchObject({ status: 'resolved', resolution: 'refund_claimed' });
    const resEvt = env.kernel.events.find((e) => e.type === disputeResolvedEvent.type);
    expect(resEvt?.payload).toMatchObject({
      caseId: opened.caseId,
      resolution: 'refund_claimed',
      disposition: { kind: 'settled', agreedAmount: { amount: '4500', currency: 'EUR' } },
      acceptedBy: [ALICE, BOB],
    });
    expect(DEFAULT_DEAL_DISPOSITION.return_agreed).toBe('cancelled');
    expect(DEFAULT_DEAL_DISPOSITION.no_fault_close).toBe('continue');
  });

  it('TEST-PS-070-09.T03 enforces validation rules (unregistered context, duplicates, evidence limits, serviceScope, outcome rules)', async () => {
    const env = setup();
    // Unregistered context -> COMMERCE_DISPUTE_CONTEXT_INVALID
    expect(errCode(await env.cmd('commerce.dispute.open', {
      contextRef: { type: 'unknown_type', id: DEAL_ID },
      reason: 'other',
      description: 'Bad type.',
    }))).toBe('COMMERCE_DISPUTE_CONTEXT_INVALID');

    // Non-party cannot open -> COMMERCE_DISPUTE_CONTEXT_INVALID
    expect(errCode(await env.cmd('commerce.dispute.open', {
      contextRef: { type: 'deal', id: DEAL_ID },
      reason: 'other',
      description: 'Not a party.',
    }, STRANGER))).toBe('COMMERCE_DISPUTE_CONTEXT_INVALID');

    // serviceScope rejected on non-booking -> VALIDATION_FAILED
    expect(errCode(await env.cmd('commerce.dispute.open', {
      contextRef: { type: 'deal', id: DEAL_ID },
      reason: 'other',
      description: 'Deal with scope.',
      serviceScope: { scope: 'milestone', scopeKey: 'm1' },
    }))).toBe('VALIDATION_FAILED');

    // Open valid case
    const opened = unwrap(await env.cmd<{ caseId: string }>('commerce.dispute.open', {
      contextRef: { type: 'deal', id: DEAL_ID },
      reason: 'not_received',
      description: 'First case.',
    }, ALICE));

    // Duplicate open -> COMMERCE_DISPUTE_DUPLICATE
    expect(errCode(await env.cmd('commerce.dispute.open', {
      contextRef: { type: 'deal', id: DEAL_ID },
      reason: 'other',
      description: 'Second case.',
    }, ALICE))).toBe('COMMERCE_DISPUTE_DUPLICATE');

    // Oversized attachment (> 5 MiB) -> COMMERCE_DISPUTE_EVIDENCE_LIMIT
    expect(errCode(await env.cmd('commerce.dispute.add_evidence', {
      caseId: opened.caseId,
      expectedRevision: 1,
      kind: 'attachment',
      refCid: BLOB_REF,
      sizeBytes: MAX_ATTACHMENT_BYTES + 1,
      stripped: true,
    }, ALICE))).toBe('COMMERCE_DISPUTE_EVIDENCE_LIMIT');

    // Unstripped attachment -> VALIDATION_FAILED (V14)
    expect(errCode(await env.cmd('commerce.dispute.add_evidence', {
      caseId: opened.caseId,
      expectedRevision: 1,
      kind: 'attachment',
      refCid: BLOB_REF,
      sizeBytes: 1024,
      stripped: false,
    }, ALICE))).toBe('VALIDATION_FAILED');

    // 20 evidence items ok, 21st -> COMMERCE_DISPUTE_EVIDENCE_LIMIT
    let rev = 1;
    for (let i = 0; i < MAX_EVIDENCE_PER_PARTY; i++) {
      const add = unwrap(await env.cmd<{ revision: number }>('commerce.dispute.add_evidence', {
        caseId: opened.caseId,
        expectedRevision: rev,
        kind: 'note',
        refCid: `sha256-${String(i).padStart(43, '0')}`,
      }, ALICE));
      rev = add.revision;
    }
    expect(errCode(await env.cmd('commerce.dispute.add_evidence', {
      caseId: opened.caseId,
      expectedRevision: rev,
      kind: 'note',
      refCid: `sha256-${'9'.repeat(43)}`,
    }, ALICE))).toBe('COMMERCE_DISPUTE_EVIDENCE_LIMIT');
  });

  it('TEST-PS-070-09.T04/T05 enforces state machine transitions and clock timeouts (7d response, 7d proposal, 30d lapse)', async () => {
    expect(canTransitionDispute('opened', 'evidence')).toBe(true);
    expect(canTransitionDispute('resolved', 'opened')).toBe(false);
    expect(canTransitionDispute('withdrawn', 'evidence')).toBe(false);

    const env = setup();
    const opened = unwrap(await env.cmd<{ caseId: string }>('commerce.dispute.open', {
      contextRef: { type: 'deal', id: DEAL_ID },
      reason: 'not_received',
      description: 'Timeout test.',
    }, ALICE));

    // Cannot propose outcome directly from opened -> CONFLICT_STATE
    expect(errCode(await env.cmd('commerce.dispute.propose_outcome', {
      caseId: opened.caseId,
      expectedRevision: 1,
      type: 'no_fault_close',
    }, ALICE))).toBe('CONFLICT_STATE');

    // Advance 7 days -> noResponseReceivedHere set and moves to evidence
    env.kernel.clock.advance(7 * DAY_MS);
    unwrap(await env.cmd('commerce.dispute.sweep', {}, ALICE));
    const after7 = unwrap(await env.qry<{ case: { status: string; noResponseReceivedHere: boolean; revision: number } }>('commerce.dispute.get', { caseId: opened.caseId }));
    expect(after7.case.status).toBe('evidence');
    expect(after7.case.noResponseReceivedHere).toBe(true);

    // Propose outcome, then advance 7 days -> proposal expires back to evidence (round incremented)
    unwrap(await env.cmd('commerce.dispute.propose_outcome', {
      caseId: opened.caseId,
      expectedRevision: after7.case.revision,
      type: 'no_fault_close',
    }, ALICE));
    env.kernel.clock.advance(7 * DAY_MS);
    unwrap(await env.cmd('commerce.dispute.sweep', {}, ALICE));
    const afterProp = unwrap(await env.qry<{ case: { status: string; round: number } }>('commerce.dispute.get', { caseId: opened.caseId }));
    expect(afterProp.case.status).toBe('evidence');
    expect(afterProp.case.round).toBe(2);

    // Advance past 30 days from opening -> lapsed resolution without outcomeCid
    env.kernel.clock.advance(20 * DAY_MS);
    unwrap(await env.cmd('commerce.dispute.sweep', {}, ALICE));
    const lapsed = unwrap(await env.qry<{ case: { status: string; resolution: string } }>('commerce.dispute.get', { caseId: opened.caseId }));
    expect(lapsed.case.status).toBe('resolved');
    expect(lapsed.case.resolution).toBe('lapsed');
    const lapseEvt = env.kernel.events.find((e) => e.type === disputeResolvedEvent.type && (e.payload as { resolution?: string }).resolution === 'lapsed');
    expect(lapseEvt).toBeDefined();
    expect((lapseEvt!.payload as Record<string, unknown>)['outcomeCid']).toBeUndefined();

    // Terminal state has no exits
    expect(errCode(await env.cmd('commerce.dispute.withdraw', { caseId: opened.caseId, expectedRevision: 5 }, ALICE))).toBe('CONFLICT_STATE');
  });

  it('TEST-PS-070-09.T18/T19 requires unanimous mediator acceptance and blocks self-declared mediator unilateral close', async () => {
    const env = setup();
    const opened = unwrap(await env.cmd<{ caseId: string }>('commerce.dispute.open', {
      contextRef: { type: 'cycle', id: CYCLE_ID },
      reason: 'not_as_described',
      description: '3-party cycle dispute.',
    }, ALICE));

    // Self-declared mediator (no valid directory entry)
    const sel = unwrap(await env.cmd<{ revision: number; trust: string; mediatorStatus: string; acceptedBy: string[] }>('commerce.dispute.select_mediator', {
      caseId: opened.caseId,
      expectedRevision: 1,
      mediatorDid: MEDIATOR,
      relayId: 'relay-alpha',
    }, ALICE));
    expect(sel.trust).toBe('self_declared');
    expect(sel.mediatorStatus).toBe('proposed');
    expect(sel.acceptedBy).toEqual([ALICE]);

    // Bob accepts -> still proposed (Carol hasn't accepted)
    const bobAcc = unwrap(await env.cmd<{ revision: number; mediatorStatus: string; acceptedBy: string[] }>('commerce.dispute.accept_mediator', {
      caseId: opened.caseId,
      expectedRevision: sel.revision,
    }, BOB));
    expect(bobAcc.mediatorStatus).toBe('proposed');
    expect(bobAcc.acceptedBy).toEqual([ALICE, BOB]);

    // Carol accepts -> mediator becomes active
    const carolAcc = unwrap(await env.cmd<{ revision: number; status: string; mediatorStatus: string }>('commerce.dispute.accept_mediator', {
      caseId: opened.caseId,
      expectedRevision: bobAcc.revision,
    }, CAROL));
    expect(carolAcc.mediatorStatus).toBe('active');
    expect(carolAcc.status).toBe('mediation');

    // Self-declared mediator cannot unilaterally close with no_fault_close -> COMMERCE_DISPUTE_MEDIATOR_UNVERIFIED
    expect(errCode(await env.cmd('commerce.dispute.propose_outcome', {
      caseId: opened.caseId,
      expectedRevision: carolAcc.revision,
      type: 'no_fault_close',
    }, MEDIATOR))).toBe('COMMERCE_DISPUTE_MEDIATOR_UNVERIFIED');

    // Verified relay mediator CAN unilaterally close
    const env2 = setup();
    const c2 = unwrap(await env2.cmd<{ caseId: string }>('commerce.dispute.open', {
      contextRef: { type: 'deal', id: DEAL_ID },
      reason: 'not_received',
      description: 'Verified mediator case.',
    }, ALICE));
    const s2 = unwrap(await env2.cmd<{ revision: number; trust: string }>('commerce.dispute.select_mediator', {
      caseId: c2.caseId,
      expectedRevision: 1,
      mediatorDid: MEDIATOR,
      relayId: 'relay-alpha',
      directoryEntry: verifiedDirEntry(),
    }, ALICE));
    expect(s2.trust).toBe('relay_verified');
    const a2 = unwrap(await env2.cmd<{ revision: number; mediatorStatus: string }>('commerce.dispute.accept_mediator', {
      caseId: c2.caseId,
      expectedRevision: s2.revision,
    }, BOB));
    expect(a2.mediatorStatus).toBe('active');
    const closed = unwrap(await env2.cmd<{ status: string; resolution: string }>('commerce.dispute.propose_outcome', {
      caseId: c2.caseId,
      expectedRevision: a2.revision,
      type: 'no_fault_close',
    }, MEDIATOR));
    expect(closed).toMatchObject({ status: 'resolved', resolution: 'no_fault_close' });
  });

  it('TEST-PS-070-09.T21/T28 allows opening against blocked party, suppresses notifications on ingest, and handles idempotencyRef', async () => {
    const env = setup({ blockedPairs: [[ALICE, BOB]] });
    const opened = unwrap(await env.cmd<{ caseId: string }>('commerce.dispute.open', {
      contextRef: { type: 'booking', id: BOOKING_ID },
      reason: 'no_show',
      description: 'No show against blocked provider.',
      serviceScope: { scope: 'milestone', scopeKey: 'm-1' },
      idempotencyRef: 'L1',
    }, ALICE));
    expect(opened.caseId).toBeDefined();

    // Retry with same idempotencyRef returns existing case
    const retry = unwrap(await env.cmd<{ caseId: string }>('commerce.dispute.open', {
      contextRef: { type: 'booking', id: BOOKING_ID },
      reason: 'no_show',
      description: 'Retry open.',
      serviceScope: { scope: 'milestone', scopeKey: 'm-1' },
      idempotencyRef: 'L1',
    }, ALICE));
    expect(retry.caseId).toBe(opened.caseId);

    // Blocked party statement on open case is stored with hiddenFromBlocked incremented
    const ing = unwrap(await env.cmd<{ outcome: string }>('commerce.dispute.ingest', {
      caseId: opened.caseId,
      statementType: 'classrup.commerce.dispute_response/v1',
      authorId: BOB,
      payload: { response: 'contest', description: 'I was there.' },
    }, BOB));
    expect(ing.outcome).toBe('stored_blocked');
    const detail = unwrap(await env.qry<{ case: { hiddenFromBlocked: number; noResponseReceivedHere: boolean } }>('commerce.dispute.get', { caseId: opened.caseId }));
    expect(detail.case.hiddenFromBlocked).toBe(1);
    expect(detail.case.noResponseReceivedHere).toBe(false);
  });

  it('TEST-PS-070-09.T25/T27 supports StatementHandlerPort, F10 export/deletion/retention, and classification coverage', async () => {
    expect(classification.fieldPathsOfZod(disputeCaseSchema).length).toBeGreaterThan(10);
    expect(DISPUTES_MODULE).toBe('F09.S02.M02');
    expect(disputesErrors.has('COMMERCE_DISPUTE_FORK')).toBe(true);

    const env = setup();
    const opened = unwrap(await env.cmd<{ caseId: string }>('commerce.dispute.open', {
      contextRef: { type: 'deal', id: DEAL_ID },
      reason: 'not_received',
      description: 'F10 test case.',
    }, ALICE));
    const handler = createDisputeStatementHandler(env.disputeOpts);
    expect(handler.types).toContain(DISPUTE_SCHEMA);

    const exportPort = createDisputeExportSectionPort(env.kernel.storage);
    expect(exportPort.section().name).toBe('commerce.disputes');
    expect(await exportPort.count({ tenantId: VAULT_ID })).toBe(1);

    const delPort = createDisputeDeletionPort(env.kernel.storage);
    const pseudo = await delPort.pseudonymize({ requestId: 'd1', tenantId: VAULT_ID, did: ALICE, pseudonym: 'pseudonym:d1' });
    expect(pseudo.count).toBe(1);
    const after = unwrap(await env.qry<{ case: { openerId: string } }>('commerce.dispute.get', { caseId: opened.caseId }, BOB));
    expect(after.case.openerId).toBe('pseudonym:d1');

    const retPort = createDisputeRetentionPurgePort(env.kernel.storage, VAULT_ID);
    expect((await retPort.purge({ kind: 'commerce.dispute_case', olderThan: '2026-11-05T00:00:00.000Z', limit: 10 })).purged).toBe(0);
    expect((await retPort.purge({ kind: 'commerce.dispute_case', olderThan: '2029-01-01T00:00:00.000Z', limit: 10 })).purged).toBe(1);
  });

  it('uses no browser-only or Node-only globals in runtime source files', () => {
    for (const file of ['schema.ts', 'ports.ts', 'service.ts', 'index.ts']) {
      const src = readFileSync(join(HERE, file), 'utf8');
      expect(src, file).not.toMatch(/\b(window|document|localStorage|indexedDB|process\.env|node:fs|node:crypto|Buffer\.from)\b/);
    }
  });
});
