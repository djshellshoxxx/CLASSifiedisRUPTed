import { beforeAll, describe, expect, it } from 'vitest';
import { createTestKernel } from '../../packages/kernel/src/testing/index.ts';
import { createIdentity, type UnlockedIdentity } from '../../packages/identity/src/index.ts';
import { signEnvelope, verifyEnvelope } from '../../packages/federation/src/index.ts';
import { bazaarDefinitions, inventoryHoldRepo, publicationRepo, validatePublicationRecord } from '../../packages/bazaar/src/index.ts';
import {
  CONSENT_TYPE, PROPOSAL_TYPE, RESERVATION_RELEASE_TYPE, RESERVATION_TYPE,
  conflictingSubjects, coordinationRepo, evaluateCoordination, ingestCoordination, mutinyDefinitions, openCoordination, prepareProposal,
  validateCoordinationRecord,
} from '../../packages/mutiny/src/index.ts';

let alice: UnlockedIdentity;
let bob: UnlockedIdentity;
let charlie: UnlockedIdentity;

beforeAll(async () => {
  alice = (await createIdentity('alice reservation release passphrase 2026')).identity;
  bob = (await createIdentity('bob reservation release passphrase 2026')).identity;
  charlie = (await createIdentity('charlie reservation release passphrase 2026')).identity;
});

function setupBazaar(alter?: (seq: number, prev: string | null) => { seq: number; prev: string | null }) {
  const k = createTestKernel();
  const categoryId = k.ids.next();
  const actor = { kind: 'user' as const, id: alice.principal, roles: ['member'] };
  const verify = (envelope: unknown) => verifyEnvelope(envelope, { now: k.clock.now() });
  k.registry.add(...bazaarDefinitions({
    categoryAllowed: id => id === categoryId,
    signProjection: async (type, payload, seq, prev) => ({
      ...await signEnvelope(alice, {
        type, payload, createdAt: k.clock.iso(),
        ...(alter ? alter(seq, prev) : { seq, prev }),
      }),
    }),
    verifyProjection: verify,
  }).all);
  const listingId = k.ids.next();
  const input = {
    listingId, kind: 'sell' as const, title: 'Signed release bicycle',
    description: 'Bicycle for signed reservation release testing.', categoryId,
    condition: 'good' as const, regionCell: 'c2b2', barterOptIn: true,
    value: { amount: '10000', currency: 'CAD' }, privateNotes: 'private-note', tags: [],
  };
  const cmd = (name: string, value: unknown) => k.cmd(name, value, { actor });
  return { k, actor, listingId, input, cmd, verify };
}

describe('Phase K signed reservation release semantics', () => {
  it('signs, stores, and validates classrup.alpha.reservation_release/v1 and rolls back on signing failure', async () => {
    let corrupt = false;
    const { k, listingId, input, cmd, verify } = setupBazaar((seq, prev) => corrupt ? { seq: seq + 1, prev } : { seq, prev });
    expect((await cmd('bazaar.listing.create', input)).ok).toBe(true);
    expect((await cmd('bazaar.listing.publish', { listingId, expectedRevision: 1 })).ok).toBe(true);
    const holdId = k.ids.next();
    const subjectId = k.ids.next();
    const revisionHash = 'sha256-immutable-proposal-hash';
    expect((await cmd('bazaar.inventory.reserve', {
      listingId, expectedRevision: 2, holdId, subjectId, revisionHash,
      expiresAt: new Date(k.clock.now() + 86400000).toISOString(),
    })).ok).toBe(true);

    // Corrupted signature must roll back atomically leaving hold active.
    corrupt = true;
    const beforeEvents = [...k.events];
    const failed = await cmd('bazaar.inventory.release', { holdId, expectedRevision: 1, reason: 'withdrawn' });
    expect(!failed.ok && failed.error.code).toBe('VALIDATION_FAILED');
    expect(k.events).toEqual(beforeEvents);
    const stillActive = await k.storage.read(tx => tx.records.get(k.tenantId, inventoryHoldRepo.type, holdId));
    expect(stillActive?.data).toMatchObject({ state: 'active' });

    // Valid release signs, stores in publicationRepo, and passes backup publication validation.
    corrupt = false;
    const released = await cmd('bazaar.inventory.release', { holdId, expectedRevision: 1, reason: 'withdrawn' });
    expect(released.ok).toBe(true);
    if (!released.ok) return;
    const out = released.value.value as { envelope: { cid: string }; hold: { data: { state: string } } };
    expect(out.hold.data.state).toBe('released');
    const verified = await verify(out.envelope);
    expect(verified).toMatchObject({
      author: alice.principal,
      type: RESERVATION_RELEASE_TYPE,
      seq: 1,
      prev: null,
      payload: { subjectId, revisionHash, giverId: alice.principal, itemId: listingId, holdId, reason: 'withdrawn' },
    });
    const storedPub = await k.storage.read(tx => tx.records.get(k.tenantId, publicationRepo.type, out.envelope.cid));
    expect(storedPub).toBeTruthy();
    await expect(validatePublicationRecord(storedPub!.data, verify)).resolves.toBeUndefined();
  });

  it('clears proposed reservations, freezes committed cycles even post-deadline, and rejects forged or mismatched releases', async () => {
    const now = Date.UTC(2026, 11, 9, 12, 0, 0);
    const subjectId = '019a685b-0100-7000-8000-000000000101';
    const aliceItem = '019a685b-0100-7000-8000-000000000102';
    const bobItem = '019a685b-0100-7000-8000-000000000103';
    const consentDeadline = now + 2 * 3600000;
    const executionWindowMs = 2 * 86400000;
    const holdExpiry = new Date(consentDeadline + executionWindowMs + 3600000).toISOString();

    const proposal = await prepareProposal({
      subjectId, coordinatorId: alice.principal, revisionNo: 1, previousHash: null,
      createdAt: now, consentDeadline, executionWindowMs,
      legs: [
        { giverId: alice.principal, receiverId: bob.principal, inventoryItemId: aliceItem, listingCid: 'cid-a', wantCid: 'want-b', valueMinor: '5000', currency: 'CAD', distanceBucket: 1, wantCreatedAt: now },
        { giverId: bob.principal, receiverId: alice.principal, inventoryItemId: bobItem, listingCid: 'cid-b', wantCid: 'want-a', valueMinor: '5000', currency: 'CAD', distanceBucket: 1, wantCreatedAt: now },
      ],
    }, now);

    const signAt = (id: UnlockedIdentity, type: string, payload: unknown, at = now) =>
      signEnvelope(id, { type, payload, seq: 1, prev: null, createdAt: new Date(at).toISOString() });

    const propEnv = await signAt(alice, PROPOSAL_TYPE, proposal.snapshot);
    let state = await openCoordination(propEnv, alice.principal, now);
    const aliceHoldId = '019a685b-0100-7000-8000-000000000201';
    const bobHoldId = '019a685b-0100-7000-8000-000000000202';

    state = await ingestCoordination(state, await signAt(alice, RESERVATION_TYPE, {
      subjectId, revisionHash: proposal.revisionHash, giverId: alice.principal, itemId: aliceItem, expiresAt: holdExpiry, holdId: aliceHoldId,
    }), now);
    state = await ingestCoordination(state, await signAt(bob, RESERVATION_TYPE, {
      subjectId, revisionHash: proposal.revisionHash, giverId: bob.principal, itemId: bobItem, expiresAt: holdExpiry, holdId: bobHoldId,
    }), now);

    // Mismatched holdId, foreign signer, or wrong itemId must be rejected.
    await expect(ingestCoordination(state, await signAt(alice, RESERVATION_RELEASE_TYPE, {
      subjectId, revisionHash: proposal.revisionHash, giverId: alice.principal, itemId: aliceItem, holdId: '019a685b-0100-7000-8000-000000000999', reason: 'released',
    }), now)).rejects.toThrow('MUTINY_LOCK_STATEMENT_INVALID');
    await expect(ingestCoordination(state, await signAt(charlie, RESERVATION_RELEASE_TYPE, {
      subjectId, revisionHash: proposal.revisionHash, giverId: alice.principal, itemId: aliceItem, holdId: aliceHoldId, reason: 'released',
    }), now)).rejects.toThrow('FORBIDDEN_PARTICIPANT');

    // Releasing while proposed removes the reservation, prevents commit, and removes conflict overlap.
    const releasedProposed = await ingestCoordination(state, await signAt(alice, RESERVATION_RELEASE_TYPE, {
      subjectId, revisionHash: proposal.revisionHash, giverId: alice.principal, itemId: aliceItem, holdId: aliceHoldId, reason: 'released',
    }), now);
    expect(releasedProposed.reservationCids[alice.principal]).toBeUndefined();
    expect(releasedProposed.status).toBe('proposed');
    const overlappingOther = { ...state, proposal: { ...proposal, snapshot: { ...proposal.snapshot, subjectId: 'other-subject' } }, reservationCids: { [alice.principal]: state.reservationCids[alice.principal]! } };
    expect(conflictingSubjects([state, overlappingOther], now)).toContain(subjectId);
    expect(conflictingSubjects([releasedProposed, overlappingOther], now)).toEqual([]);

    // Now test committed cycle: release after consentDeadline freezes fail-closed and survives validation reconstruction.
    let committed = state;
    committed = await ingestCoordination(committed, await signAt(alice, CONSENT_TYPE, { subjectId, revisionHash: proposal.revisionHash, revisionNo: 1 }), now);
    committed = await ingestCoordination(committed, await signAt(bob, CONSENT_TYPE, { subjectId, revisionHash: proposal.revisionHash, revisionNo: 1 }), now);
    committed = evaluateCoordination(committed, { revisionHash: proposal.revisionHash, checkedAt: now, feasible: true }, now);
    expect(committed.status).toBe('committed');

    // Pre-deadline release on a committed cycle freezes fail-closed and reconstructs frozen during backup validation.
    const preDeadline = now + 60000;
    const frozenPre = await ingestCoordination(committed, await signAt(bob, RESERVATION_RELEASE_TYPE, {
      subjectId, revisionHash: proposal.revisionHash, giverId: bob.principal, itemId: bobItem, holdId: bobHoldId, reason: 'withdrawn',
    }, preDeadline), preDeadline);
    expect(frozenPre.status).toBe('frozen');
    expect(frozenPre.reason).toBe('reservation_released');
    expect(frozenPre.reservationCids[bob.principal]).toBeUndefined();
    const reconPre = await validateCoordinationRecord(frozenPre);
    expect(reconPre.status).toBe('frozen');
    expect(reconPre.reason).toBe('reservation_released');

    // Post-deadline release during execution window also freezes fail-closed, preserves signed release evidence,
    // and reconstructs idempotently on repeated backup validation without ever restoring committed status.
    const postDeadline = consentDeadline + 60000;
    const postReleaseEnv = await signAt(bob, RESERVATION_RELEASE_TYPE, {
      subjectId, revisionHash: proposal.revisionHash, giverId: bob.principal, itemId: bobItem, holdId: bobHoldId, reason: 'withdrawn',
    }, postDeadline);
    const frozenPost = await ingestCoordination(committed, postReleaseEnv, postDeadline);
    expect(frozenPost.status).toBe('frozen');
    expect(frozenPost.reason).toBe('reservation_released');
    const reconPost = await validateCoordinationRecord(frozenPost);
    expect(reconPost.status).toBe('frozen');
    expect(reconPost.reason).toBe('reservation_released');
    expect(reconPost.committedLocallyAt).toBeNull();
    expect(reconPost.commitFeasibility).toBeNull();
    expect(reconPost.reservationCids[bob.principal]).toBeUndefined();
    expect(reconPost.evidence.some((e) => e.envelope.cid === postReleaseEnv.cid)).toBe(true);
    const reconPostAgain = await validateCoordinationRecord(reconPost);
    expect(reconPostAgain.status).toBe('frozen');
    expect(reconPostAgain.reason).toBe('reservation_released');
    expect(reconPostAgain.reservationCids[bob.principal]).toBeUndefined();
    expect(reconPostAgain.evidence.some((e) => e.envelope.cid === postReleaseEnv.cid)).toBe(true);

    // Post-restore mutiny.coordination.refresh (trustLocalVerdict=true) must also preserve the frozen release record.
    const k = createTestKernel({ start: postDeadline + 60000 });
    const actor = { kind: 'user' as const, id: alice.principal, roles: ['member'] };
    k.registry.add(...mutinyDefinitions({
      hasLocalReservation: () => false,
      checkFeasibility: async () => ({ revisionHash: proposal.revisionHash, checkedAt: k.clock.now(), feasible: false }),
      releaseLocalReservations: () => {},
    }).all);
    await k.storage.transaction(tx => {
      tx.records.put({
        tenant: k.tenantId, type: coordinationRepo.type, id: subjectId,
        data: { ownerId: alice.principal, state: reconPost },
        idx: [alice.principal, null, null, null], expectedRevision: 0, now: postDeadline,
      });
      return { ok: true as const, value: undefined };
    });
    const refreshed = await k.cmd('mutiny.coordination.refresh', {}, { actor });
    expect(refreshed.ok).toBe(true);
    if (refreshed.ok) expect(refreshed.value.value).toEqual({ refreshed: 1 });
    const storedAfter = await k.storage.read(tx => tx.records.get(k.tenantId, coordinationRepo.type, subjectId));
    expect(storedAfter?.revision).toBe(2);
    const afterState = (storedAfter?.data as { state: typeof reconPost } | undefined)?.state;
    expect(afterState?.status).toBe('frozen');
    expect(afterState?.reason).toBe('reservation_released');
    expect(afterState?.committedLocallyAt).toBeNull();
    expect(afterState?.commitFeasibility).toBeNull();
    expect(afterState?.reservationCids[bob.principal]).toBeUndefined();
    expect(afterState?.evidence.some((e) => e.envelope.cid === postReleaseEnv.cid)).toBe(true);
  });
});
