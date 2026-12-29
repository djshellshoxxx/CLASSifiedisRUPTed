import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unwrap, type Actor, type AppError, type Result } from '@classrup/kernel';
import { createTestKernel } from '@classrup/kernel/testing';
import { classification } from '@classrup/privacy';
import { ed25519GetPublicKey, ed25519Sign, encodeBase64url, jcs, sha256Base64url } from '@classrup/security';
import {
  DEFAULT_DEAL_DISPOSITION,
  DISPUTES_MODULE,
  DISPUTE_SCHEMA,
  DISPUTE_SIGN_CONTEXT,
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

const BOB_SEED = Uint8Array.from({ length: 32 }, (_, i) => (0x21 + i) & 0xff);
const BOB_PUB = ed25519GetPublicKey(BOB_SEED);
const BOB_KID = 'kid-bob-1';

function signDisputeEnvelope(payload: unknown, signedAt = FIXED_NOW_ISO) {
  const enc = new TextEncoder();
  const payloadHash = `sha256-${sha256Base64url(enc.encode(jcs(payload)))}`;
  const header = { alg: 'ed25519' as const, ctx: DISPUTE_SIGN_CONTEXT, kid: BOB_KID, payloadHash, signedAt, v: 1 as const };
  const sig = encodeBase64url(ed25519Sign(enc.encode(jcs(header)), BOB_SEED));
  return { ...header, payload, sig };
}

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
  deviceLinks?: boolean;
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
    localPrincipal: () => ALICE,
    mediatorDirectory: {
      verifyEntry: (entry) => entry.relaySig === 'valid-relay-sig' && entry.relayId === 'relay-alpha' && Date.parse(entry.validUntil) > Date.parse(FIXED_NOW_ISO),
    },
    blockPort: {
      isBlockedEither: (a, b) => blocked.some(([x, y]) => (x === a && y === b) || (x === b && y === a)),
    },
    currencyPort: {
      isKnownCurrency: (code) => currencies.has(code),
    },
    keyStatus: {
      getPublicKey: (kid) => (kid === BOB_KID ? BOB_PUB : undefined),
    },
    ...(opts.deviceLinks === false ? {} : {
      deviceLinkVerifier: { verifyLink: ({ signerId, signingKeyId }) => ({ verified: signerId === BOB && signingKeyId === BOB_KID }) },
    }),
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
      type: 'refund_claimed',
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
    const respPayload = { response: 'contest', description: 'I was there.' };
    const signedEnv = signDisputeEnvelope(respPayload);
    const ing = unwrap(await env.cmd<{ outcome: string }>('commerce.dispute.ingest', {
      caseId: opened.caseId,
      statementType: 'classrup.commerce.dispute_response/v1',
      authorId: BOB,
      payload: respPayload,
      envelope: signedEnv,
    }, BOB));
    expect(ing.outcome).toBe('stored_blocked');
    const detail = unwrap(await env.qry<{ case: { hiddenFromBlocked: number; noResponseReceivedHere: boolean } }>('commerce.dispute.get', { caseId: opened.caseId }));
    expect(detail.case.hiddenFromBlocked).toBe(1);
    expect(detail.case.noResponseReceivedHere).toBe(false);

    // Duplicate ingest with same statement CID is deduplicated
    const dup = unwrap(await env.cmd<{ outcome: string }>('commerce.dispute.ingest', {
      caseId: opened.caseId,
      statementType: 'classrup.commerce.dispute_response/v1',
      authorId: BOB,
      payload: respPayload,
      envelope: signedEnv,
    }, BOB));
    expect(dup.outcome).toBe('duplicate');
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
    expect((await retPort.purge({ kind: 'commerce.dispute_case', olderThan: '2026-11-04T09:00:00.000Z', limit: 10 })).purged).toBe(0);
    expect((await retPort.purge({ kind: 'commerce.dispute_case', olderThan: '2029-01-01T00:00:00.000Z', limit: 10 })).purged).toBe(1);
  });

  it('persists forkDetected without rollback and rejects subsequent mutations (P1)', async () => {
    const env = setup();
    const opened = unwrap(await env.cmd<{ caseId: string }>('commerce.dispute.open', {
      contextRef: { type: 'deal', id: DEAL_ID },
      reason: 'not_received',
      description: 'Fork test.',
    }, ALICE));
    unwrap(await env.cmd('commerce.dispute.respond', {
      caseId: opened.caseId,
      expectedRevision: 1,
      response: 'contest',
      description: 'Resp.',
    }, BOB));
    unwrap(await env.cmd('commerce.dispute.propose_outcome', {
      caseId: opened.caseId,
      expectedRevision: 2,
      type: 'refund_claimed',
      advisoryRefund: { amount: '100', currency: 'EUR' },
    }, ALICE));

    const forkRes = unwrap(await env.cmd<{ outcome?: string; forkDetected?: boolean; revision: number }>('commerce.dispute.accept_outcome', {
      caseId: opened.caseId,
      expectedRevision: 3,
      accept: true,
      outcomeCid: `sha256-${'F'.repeat(43)}`,
    }, BOB));
    expect(forkRes.outcome).toBe('fork_detected');
    expect(forkRes.forkDetected).toBe(true);

    const detail = unwrap(await env.qry<{ case: { forkDetected: boolean; revision: number } }>('commerce.dispute.get', { caseId: opened.caseId }, ALICE));
    expect(detail.case.forkDetected).toBe(true);

    expect(errCode(await env.cmd('commerce.dispute.add_evidence', {
      caseId: opened.caseId,
      expectedRevision: detail.case.revision,
      kind: 'note',
      refCid: `sha256-${'1'.repeat(43)}`,
    }, ALICE))).toBe('COMMERCE_DISPUTE_FORK');
    expect(errCode(await env.cmd('commerce.dispute.withdraw', {
      caseId: opened.caseId,
      expectedRevision: detail.case.revision,
    }, ALICE))).toBe('COMMERCE_DISPUTE_FORK');
  });

  it('scopes idempotencyRef lookup by actorId and contextRef to prevent IDOR (P1)', async () => {
    const env = setup();
    const aliceCase = unwrap(await env.cmd<{ caseId: string }>('commerce.dispute.open', {
      contextRef: { type: 'deal', id: DEAL_ID },
      reason: 'not_received',
      description: 'Alice case.',
      idempotencyRef: 'shared-ref-1',
    }, ALICE));

    // Stranger using Alice's idempotencyRef must NOT receive Alice's case
    const strangerAttempt = await env.cmd<{ caseId: string }>('commerce.dispute.open', {
      contextRef: { type: 'deal', id: DEAL_ID },
      reason: 'other',
      description: 'IDOR probe.',
      idempotencyRef: 'shared-ref-1',
    }, STRANGER);
    expect(errCode(strangerAttempt)).toBe('COMMERCE_DISPUTE_CONTEXT_INVALID');

    // Same actor on a DIFFERENT contextRef with the same idempotencyRef must NOT return the first context's case
    const otherContext = unwrap(await env.cmd<{ caseId: string }>('commerce.dispute.open', {
      contextRef: { type: 'booking', id: BOOKING_ID },
      reason: 'no_show',
      description: 'Different context.',
      idempotencyRef: 'shared-ref-1',
    }, ALICE));
    expect(otherContext.caseId).not.toBe(aliceCase.caseId);
  });

  it('rejects selecting a dispute party as mediator (P1)', async () => {
    const env = setup();
    const opened = unwrap(await env.cmd<{ caseId: string }>('commerce.dispute.open', {
      contextRef: { type: 'deal', id: DEAL_ID },
      reason: 'not_received',
      description: 'Mediator conflict.',
    }, ALICE));
    expect(errCode(await env.cmd('commerce.dispute.select_mediator', {
      caseId: opened.caseId,
      expectedRevision: 1,
      mediatorDid: BOB,
      relayId: 'relay-alpha',
    }, ALICE))).toBe('COMMERCE_DISPUTE_MEDIATOR_UNAVAILABLE');
  });

  it('enforces caller membership in get and list_mine and filters status before limit (P1)', async () => {
    const env = setup();
    const c1 = unwrap(await env.cmd<{ caseId: string }>('commerce.dispute.open', {
      contextRef: { type: 'deal', id: DEAL_ID },
      reason: 'not_received',
      description: 'Deal case.',
    }, ALICE));
    const c2 = unwrap(await env.cmd<{ caseId: string }>('commerce.dispute.open', {
      contextRef: { type: 'booking', id: BOOKING_ID },
      reason: 'no_show',
      description: 'Booking case.',
    }, ALICE));
    // Withdraw c1 so there is 1 withdrawn and 1 open case
    unwrap(await env.cmd('commerce.dispute.withdraw', { caseId: c1.caseId, expectedRevision: 1 }, ALICE));

    // CTR-ERR-001:ERR-4 a non-party cannot tell the case from a missing one, whatever revision it guesses.
    expect(errCode(await env.qry('commerce.dispute.get', { caseId: c2.caseId }, STRANGER))).toBe('NOT_FOUND');
    for (const expectedRevision of [1, 99]) {
      expect(errCode(await env.cmd('commerce.dispute.withdraw', { caseId: c2.caseId, expectedRevision }, STRANGER))).toBe('NOT_FOUND');
    }

    const strangerList = unwrap(await env.qry<{ items: unknown[] }>('commerce.dispute.list_mine', {}, STRANGER));
    expect(strangerList.items).toHaveLength(0);

    // Filter status='open' before limit=1 must still return the open case even if withdrawn comes first
    const openOnly = unwrap(await env.qry<{ items: Array<{ id: string; status: string }> }>('commerce.dispute.list_mine', { status: 'open', limit: 1 }, ALICE));
    expect(openOnly.items).toHaveLength(1);
    expect(openOnly.items[0]!.id).toBe(c2.caseId);
    expect(openOnly.items[0]!.status).toBe('opened');
  });

  it('requires sizeBytes when evidence kind is attachment (P1)', async () => {
    const env = setup();
    const opened = unwrap(await env.cmd<{ caseId: string }>('commerce.dispute.open', {
      contextRef: { type: 'deal', id: DEAL_ID },
      reason: 'not_received',
      description: 'Missing sizeBytes.',
    }, ALICE));
    expect(errCode(await env.cmd('commerce.dispute.add_evidence', {
      caseId: opened.caseId,
      expectedRevision: 1,
      kind: 'attachment',
      refCid: BLOB_REF,
      stripped: true,
    }, ALICE))).toBe('VALIDATION_FAILED');
  });

  it('persists respond data, clears noResponseReceivedHere, and emits commerce.dispute.responded (P1)', async () => {
    const env = setup();
    const opened = unwrap(await env.cmd<{ caseId: string }>('commerce.dispute.open', {
      contextRef: { type: 'deal', id: DEAL_ID },
      reason: 'not_received',
      description: 'Respond persistence.',
    }, ALICE));
    env.kernel.clock.advance(7 * DAY_MS);
    unwrap(await env.cmd('commerce.dispute.sweep', {}, ALICE));
    const afterSweep = unwrap(await env.qry<{ case: { noResponseReceivedHere: boolean; revision: number } }>('commerce.dispute.get', { caseId: opened.caseId }, ALICE));
    expect(afterSweep.case.noResponseReceivedHere).toBe(true);

    unwrap(await env.cmd('commerce.dispute.respond', {
      caseId: opened.caseId,
      expectedRevision: afterSweep.case.revision,
      response: 'contest',
      description: 'Delivered at station.',
    }, BOB));
    const afterResp = unwrap(await env.qry<{ case: { noResponseReceivedHere: boolean; responses?: Array<{ respondentId: string; response: string; description: string }> } }>('commerce.dispute.get', { caseId: opened.caseId }, ALICE));
    expect(afterResp.case.noResponseReceivedHere).toBe(false);
    expect(afterResp.case.responses).toEqual([
      expect.objectContaining({ respondentId: BOB, response: 'contest', description: 'Delivered at station.' }),
    ]);
    const evt = env.kernel.events.find((e) => e.type === 'commerce.dispute.responded');
    expect(evt).toBeDefined();
  });

  it('refuses a statement whose signing key is not shown to be its author\'s', async () => {
    const payload = { response: 'contest', description: 'Signed by Bob.' };
    // A registered key names no owner: with a device link it must be the author's, and without one it counts for nobody.
    for (const [deviceLinks, authorId] of [[true, ALICE], [false, BOB]] as const) {
      const env = setup({ deviceLinks });
      const opened = unwrap(await env.cmd<{ caseId: string }>('commerce.dispute.open', {
        contextRef: { type: 'deal', id: DEAL_ID }, reason: 'not_received', description: 'Signer binding.',
      }, ALICE));
      const refused = await env.cmd('commerce.dispute.ingest', {
        caseId: opened.caseId, statementType: 'classrup.commerce.dispute_response/v1', authorId, payload, envelope: signDisputeEnvelope(payload),
      }, BOB);
      expect(refused.ok ? 'OK' : [refused.error.code, refused.error.params?.['reason']]).toEqual(['COMMERCE_DISPUTE_STATEMENT_INVALID', 'party_unbound']);
    }
  });

  it('rejects unsigned or invalid-payload statements on disputes.ingest (P1)', async () => {
    const env = setup();
    const opened = unwrap(await env.cmd<{ caseId: string }>('commerce.dispute.open', {
      contextRef: { type: 'deal', id: DEAL_ID },
      reason: 'not_received',
      description: 'Ingest checks.',
    }, ALICE));
    // Invalid payload schema
    expect(errCode(await env.cmd('commerce.dispute.ingest', {
      caseId: opened.caseId,
      statementType: 'classrup.commerce.dispute_response/v1',
      authorId: BOB,
      payload: { bogus: 123 },
    }, BOB))).toBe('COMMERCE_DISPUTE_STATEMENT_INVALID');

    // Unsigned statement fails closed
    expect(errCode(await env.cmd('commerce.dispute.ingest', {
      caseId: opened.caseId,
      statementType: 'classrup.commerce.dispute_response/v1',
      authorId: BOB,
      payload: { response: 'contest', description: 'Unsigned attempt.' },
    }, BOB))).toBe('COMMERCE_DISPUTE_STATEMENT_INVALID');
  });

  it('pseudonymizes all DID-bearing fields across evidence, mediator, outcome, and responses (P1)', async () => {
    const env = setup();
    const opened = unwrap(await env.cmd<{ caseId: string }>('commerce.dispute.open', {
      contextRef: { type: 'deal', id: DEAL_ID },
      reason: 'not_received',
      description: 'Full pseudonymization.',
    }, ALICE));
    unwrap(await env.cmd('commerce.dispute.add_evidence', {
      caseId: opened.caseId,
      expectedRevision: 1,
      kind: 'note',
      refCid: `sha256-${'2'.repeat(43)}`,
    }, BOB));
    unwrap(await env.cmd('commerce.dispute.respond', {
      caseId: opened.caseId,
      expectedRevision: 2,
      response: 'contest',
      description: 'Bob response.',
    }, BOB));
    unwrap(await env.cmd('commerce.dispute.select_mediator', {
      caseId: opened.caseId,
      expectedRevision: 3,
      mediatorDid: MEDIATOR,
      relayId: 'relay-alpha',
      directoryEntry: verifiedDirEntry(MEDIATOR),
    }, BOB));
    unwrap(await env.cmd('commerce.dispute.accept_mediator', {
      caseId: opened.caseId,
      expectedRevision: 4,
    }, ALICE));
    unwrap(await env.cmd('commerce.dispute.propose_outcome', {
      caseId: opened.caseId,
      expectedRevision: 5,
      type: 'refund_claimed',
      advisoryRefund: { amount: '50', currency: 'EUR' },
      disposition: { kind: 'settled', favouredDid: BOB, agreedAmount: { amount: '50', currency: 'EUR' } },
    }, BOB));
    unwrap(await env.cmd('commerce.dispute.accept_outcome', {
      caseId: opened.caseId,
      expectedRevision: 6,
      accept: false,
    }, ALICE));

    const delPort = createDisputeDeletionPort(env.kernel.storage);
    await delPort.pseudonymize({ requestId: 'd-bob', tenantId: VAULT_ID, did: BOB, pseudonym: 'pseudonym:bob' });
    await delPort.pseudonymize({ requestId: 'd-med', tenantId: VAULT_ID, did: MEDIATOR, pseudonym: 'pseudonym:med' });
    await delPort.pseudonymize({ requestId: 'd-alice', tenantId: VAULT_ID, did: ALICE, pseudonym: 'pseudonym:alice' });

    const stored = await env.kernel.storage.read((tx) => tx.records.get<Record<string, unknown>>(VAULT_ID, 'commerce.dispute_case', opened.caseId));
    const json = JSON.stringify(stored!.data);
    expect(json).not.toContain(BOB);
    expect(json).not.toContain(MEDIATOR);
    expect(json).not.toContain(ALICE);
  });

  it('statement handler fails closed when unconfigured instead of returning blind applied (P1)', () => {
    const env = setup();
    const handler = createDisputeStatementHandler(env.disputeOpts);
    const res = handler.apply({} as never, { cid: CONTEXT_CID } as never, {} as never);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('DEPENDENCY_UNAVAILABLE');
  });

  it('enforces isMediatorOnlyType and proposalBy/lapseAt deadlines (P2)', async () => {
    const env = setup();
    const opened = unwrap(await env.cmd<{ caseId: string }>('commerce.dispute.open', {
      contextRef: { type: 'deal', id: DEAL_ID },
      reason: 'not_received',
      description: 'Deadline & role checks.',
    }, ALICE));
    unwrap(await env.cmd('commerce.dispute.respond', {
      caseId: opened.caseId,
      expectedRevision: 1,
      response: 'contest',
      description: 'Resp.',
    }, BOB));

    // Party cannot propose mediator-only outcome type
    expect(errCode(await env.cmd('commerce.dispute.propose_outcome', {
      caseId: opened.caseId,
      expectedRevision: 2,
      type: 'enforcement_referral',
    }, ALICE))).toBe('FORBIDDEN');
    expect(errCode(await env.cmd('commerce.dispute.propose_outcome', {
      caseId: opened.caseId,
      expectedRevision: 2,
      type: 'no_fault_close',
    }, ALICE))).toBe('FORBIDDEN');

    // Propose valid party outcome, advance past proposalBy (7d) -> accept rejected with CONFLICT_STATE
    unwrap(await env.cmd('commerce.dispute.propose_outcome', {
      caseId: opened.caseId,
      expectedRevision: 2,
      type: 'refund_claimed',
    }, ALICE));
    env.kernel.clock.advance(7 * DAY_MS);
    expect(errCode(await env.cmd('commerce.dispute.accept_outcome', {
      caseId: opened.caseId,
      expectedRevision: 3,
      accept: true,
    }, BOB))).toBe('CONFLICT_STATE');

    // Advance past lapseAt (30d) -> mutations rejected with CONFLICT_STATE
    env.kernel.clock.advance(25 * DAY_MS);
    expect(errCode(await env.cmd('commerce.dispute.add_evidence', {
      caseId: opened.caseId,
      expectedRevision: 3,
      kind: 'note',
      refCid: `sha256-${'3'.repeat(43)}`,
    }, ALICE))).toBe('CONFLICT_STATE');
  });

  it('paginates deletion subscriber and retention purge past 500 records and fixes purge cutoff (P1/P2)', async () => {
    const env = setup();
    const opened = unwrap(await env.cmd<{ caseId: string }>('commerce.dispute.open', {
      contextRef: { type: 'deal', id: DEAL_ID },
      reason: 'not_received',
      description: 'Pagination seed.',
    }, ALICE));
    const seedRec = (await env.kernel.storage.read((tx) => tx.records.get(VAULT_ID, 'commerce.dispute_case', opened.caseId)))!.data as Record<string, unknown>;
    await env.kernel.storage.transaction((tx) => {
      for (let i = 0; i < 505; i++) {
        const id = `0192f4b0-${String(i).padStart(4, '0')}-7000-8000-000000000001`;
        tx.records.put({
          tenant: VAULT_ID,
          type: 'commerce.dispute_case',
          id,
          data: { ...seedRec, id },
          idx: [ALICE, `deal:${DEAL_ID}`, '', 'opened'],
          expectedRevision: 0,
          now: 0,
        });
      }
      return { ok: true, value: undefined };
    });

    const delEvent = {
      eventId: env.kernel.ids.next(),
      type: 'privacy.deletion.completed',
      version: 1,
      tenantId: VAULT_ID,
      privacy: 'P1' as const,
      aggregate: { type: 'deletion', id: 'del-505' },
      revision: 1,
      actor: { kind: 'system' as const, id: 'privacy' },
      occurredAt: FIXED_NOW_ISO,
      causationId: env.kernel.ids.next(),
      correlationId: env.kernel.ids.next(),
      provenance: { origin: 'vault:test', sig: null },
      payload: { requestId: 'del-505', did: ALICE, pseudonym: 'pseudonym:del-505' },
    };
    expect(await env.kernel.outbox.deliver('commerce.dispute_deletion_completed', delEvent)).toBe('delivered');
    const last = await env.kernel.storage.read((tx) => tx.records.get<{ openerId: string }>(VAULT_ID, 'commerce.dispute_case', '0192f4b0-0504-7000-8000-000000000001'));
    expect(last?.data.openerId).toBe('pseudonym:del-505');

    const retPort = createDisputeRetentionPurgePort(env.kernel.storage, VAULT_ID);
    const early = await retPort.purge({ kind: 'commerce.dispute_case', olderThan: '2026-11-04T09:59:59.000Z', limit: 600 });
    expect(early.purged).toBe(0);
    const all = await retPort.purge({ kind: 'commerce.dispute_case', olderThan: '2026-11-04T10:00:01.000Z', limit: 600 });
    expect(all.purged).toBe(506);
  });

  it('commerce.dispute.list_mediators returns only verified, non-expired directory entries for the requested relay and fails closed when unavailable', async () => {
    const envNoList = setup();
    const unavail = await envNoList.qry('commerce.dispute.list_mediators', { relayId: 'relay-alpha' });
    expect(errCode(unavail)).toBe('DEPENDENCY_UNAVAILABLE');

    const base = setup();
    const entries = [
      { ...verifiedDirEntry(MEDIATOR), displayName: 'Trusted Mediator', languages: ['en', 'fr'] },
      { ...verifiedDirEntry(STRANGER), relaySig: 'forged-sig', displayName: 'Forged Mediator', languages: ['en'] },
      { ...verifiedDirEntry(CAROL), validUntil: '2026-10-01T00:00:00.000Z', displayName: 'Expired Mediator', languages: ['en'] },
      { ...verifiedDirEntry(BOB), relayId: 'relay-other', displayName: 'Other Relay', languages: ['en'] },
    ];
    const kernelWithDir = createTestKernel({
      definitions: disputesDefinitions({
        ...base.disputeOpts,
        mediatorDirectory: {
          verifyEntry: (entry) => entry.relaySig === 'valid-relay-sig' && entry.relayId === 'relay-alpha',
          listEntries: async (relayId) => {
            if (relayId === 'relay-down') throw new Error('offline');
            return entries;
          },
        },
      }),
      start: FIXED_NOW_ISO,
    });

    const listed = await kernelWithDir.ask('commerce.dispute.list_mediators', { relayId: 'relay-alpha' }, { actor: makeActor(ALICE), tenantId: VAULT_ID });
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      const value = listed.value.value as { items: Array<{ mediatorDid: string; displayName: string; languages: string[] }> };
      expect(value.items).toHaveLength(1);
      expect(value.items[0]).toMatchObject({
        mediatorDid: MEDIATOR,
        displayName: 'Trusted Mediator',
        languages: ['en', 'fr'],
      });
    }

    const down = await kernelWithDir.ask('commerce.dispute.list_mediators', { relayId: 'relay-down' }, { actor: makeActor(ALICE), tenantId: VAULT_ID });
    expect(down.ok).toBe(false);
    if (!down.ok) expect(down.error.code).toBe('DEPENDENCY_UNAVAILABLE');
  });

  it('uses no browser-only or Node-only globals in runtime source files', () => {
    for (const file of ['schema.ts', 'ports.ts', 'service.ts', 'index.ts']) {
      const src = readFileSync(join(HERE, file), 'utf8');
      expect(src, file).not.toMatch(/\b(window|document|localStorage|indexedDB|process\.env|node:fs|node:crypto|Buffer\.from)\b/);
    }
  });
});
