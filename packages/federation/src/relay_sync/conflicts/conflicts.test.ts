// F11.S02.M03 Conflict Detection & Resolution (PS-086) tests — covers all 5 cmds/queries, freeze, origin-wins, commitment rules.
import { describe, expect, it } from 'vitest';
import {
  allowAllAuthz,
  createBus,
  createFakeClock,
  createMemoryStorage,
  createRegistry,
  createUuidV7Generator,
  unwrap,
} from '@classrup/kernel';
import { ed25519GetPublicKey } from '@classrup/security';
import { didKeyEncode, signProtocolEnvelope } from '../../protocol/signatures/index.ts';
import {
  PUBLIC_CONFLICT_REVIEW_WINDOW_MS,
  conflictsDefinitions,
  sweepPublicProjectionConflicts,
} from './index.ts';

const NOW = Date.parse('2026-12-24T10:00:00.000Z');
const keys = (fill: number) => {
  const sk = new Uint8Array(32).fill(fill);
  const pub = ed25519GetPublicKey(sk);
  return { sk, pub, did: unwrap(didKeyEncode(pub)) };
};
const alice = keys(0x51);
const bob = keys(0x52);

function signEnv(who: ReturnType<typeof keys>, type: string, payload: unknown, seq: number, prev: string | null = null, extExtra: Record<string, unknown> = {}) {
  return unwrap(
    signProtocolEnvelope(
      {
        v: 1,
        type,
        author: who.did,
        createdAt: new Date(NOW).toISOString(),
        seq,
        prev,
        payload,
        ext: { stream: 'pub', signerKey: who.did, ...extExtra },
      },
      who.sk,
    ),
  );
}

function makeHarness(mode: 'vault' | 'relay' = 'vault', listedRelays: readonly string[] = ['relay:listed']) {
  const clock = createFakeClock(NOW);
  const storage = createMemoryStorage();
  const defs = conflictsDefinitions({ mode, listedRelaysFor: () => listedRelays });
  const registry = createRegistry();
  for (const d of defs.all) registry.add(d);
  const ids = createUuidV7Generator({ now: () => clock.now() });
  const bus = createBus({
    registry,
    storage,
    clock,
    ids,
    authz: allowAllAuthz,
  });
  const ctx = { actor: { kind: 'user' as const, id: alice.did, roles: ['operator'] }, tenantId: 'tenant:a' };
  const cmdRaw = (name: string, input: unknown) => bus.dispatch(ctx, name, input, { idempotencyKey: ids.next() });
  const cmd = async <T>(name: string, input: unknown): Promise<T> => unwrap(await cmdRaw(name, input)).value as T;
  const qry = async <T>(name: string, input: unknown): Promise<T> => unwrap(await bus.query(ctx, name, input)).value as T;
  return { clock, storage, bus, ctx, cmd, cmdRaw, qry };
}

describe('F11.S02.M03 Conflict Detection & Resolution', () => {
  it('detects public_projection fork, computes payload diff, and resolves with keep or superseded', async () => {
    const h = makeHarness('relay');
    const e1 = signEnv(alice, 'classrup.bazaar.listing/v1', { title: 'Bike A', price: 100 }, 2, 'sha256-' + 'A'.repeat(43));
    const e2 = signEnv(alice, 'classrup.bazaar.listing/v1', { title: 'Bike B', price: 100 }, 2, 'sha256-' + 'A'.repeat(43));

    const det = await h.cmd<{ conflictId: string; status: string; freezeScope: string[] }>('federation.conflict.detect', {
      kind: 'fork_seq',
      author: alice.did,
      chainKey: { signerKey: alice.did, stream: 'pub' },
      seq: 2,
      candidates: [e1, e2],
      candidateProvenance: [{ receivedFromRelay: 'relay:listed' }, { receivedFromRelay: 'relay:other' }],
      statementClass: 'public_projection',
    });
    expect(det.status).toBe('open');
    expect(det.freezeScope).toEqual([]);

    const got = await h.qry<{
      conflict: { revision: number; candidates: { fromListedRelay: boolean }[] };
      diff: { path: string }[];
    }>('federation.conflict.get', { conflictId: det.conflictId });
    expect(got.diff.map((d) => d.path)).toEqual(['title']);
    expect(got.conflict.candidates[0]?.fromListedRelay).toBe(true);
    expect(got.conflict.candidates[1]?.fromListedRelay).toBe(false);

    const listed = await h.qry<{ items: unknown[] }>('federation.conflict.list', { status: 'open' });
    expect(listed.items).toHaveLength(1);

    const res = await h.cmd<{ status: string }>('federation.conflict.resolve', {
      conflictId: det.conflictId,
      expectedRevision: got.conflict.revision,
      decision: 'keep',
      keptCid: e1.cid,
    });
    expect(res.status).toBe('resolved');
  });

  it('freezes commitment conflicts synchronously, refuses keep, and requires all requiredSigners to supersede or drop_all', async () => {
    const h = makeHarness('vault');
    const c1 = signEnv(alice, 'classrup.comms.consent/v1', { subject: 'prop-1', decision: 'accept' }, 1);
    const c2 = signEnv(alice, 'classrup.comms.consent/v1', { subject: 'prop-1', decision: 'decline' }, 2, c1.cid);

    const det = await h.cmd<{ conflictId: string; freezeScope: string[] }>('federation.conflict.detect', {
      kind: 'commitment_conflict',
      author: alice.did,
      subjectRef: 'consent:prop-1',
      candidates: [c1, c2],
      statementClass: 'commitment',
      requiredSigners: [alice.did, bob.did],
    });
    expect(det.freezeScope).toEqual(['consent:prop-1']);

    const frozen = await h.qry<{ frozen: boolean; conflictIds: string[] }>('federation.conflict.is_frozen', {
      subjectRef: 'consent:prop-1',
    });
    expect(frozen).toEqual({ frozen: true, conflictIds: [det.conflictId] });

    const keepAttempt = await h.cmdRaw('federation.conflict.resolve', {
      conflictId: det.conflictId,
      expectedRevision: 1,
      decision: 'keep',
      keptCid: c1.cid,
    });
    expect(keepAttempt.ok).toBe(false);
    if (!keepAttempt.ok) expect(keepAttempt.error.code).toBe('FEDERATION_CONFLICT_NOT_AUTO_RESOLVABLE');

    const renegotiatedAlice = signEnv(alice, 'classrup.comms.consent/v1', { subject: 'prop-1', revision: 2 }, 3, c2.cid);
    const unilateral = await h.cmdRaw('federation.conflict.resolve', {
      conflictId: det.conflictId,
      expectedRevision: 1,
      decision: 'superseded',
      supersededByCid: renegotiatedAlice.cid,
      supersedingEnvelopes: [renegotiatedAlice],
    });
    expect(unilateral.ok).toBe(false);
    if (!unilateral.ok) expect(unilateral.error.code).toBe('FEDERATION_CONFLICT_NOT_AUTO_RESOLVABLE');

    const renegotiatedBob = signEnv(bob, 'classrup.comms.consent/v1', { subject: 'prop-1', revision: 2 }, 1);
    const settled = await h.cmd<{ status: string }>('federation.conflict.resolve', {
      conflictId: det.conflictId,
      expectedRevision: 1,
      decision: 'superseded',
      supersededByCid: renegotiatedAlice.cid,
      supersedingEnvelopes: [renegotiatedAlice, renegotiatedBob],
    });
    expect(settled.status).toBe('superseded');

    const unfrozen = await h.qry<{ frozen: boolean }>('federation.conflict.is_frozen', { subjectRef: 'consent:prop-1' });
    expect(unfrozen.frozen).toBe(false);
    expect(PUBLIC_CONFLICT_REVIEW_WINDOW_MS).toBe(7 * 86_400_000);
    expect(typeof sweepPublicProjectionConflicts).toBe('function');
  });
});
