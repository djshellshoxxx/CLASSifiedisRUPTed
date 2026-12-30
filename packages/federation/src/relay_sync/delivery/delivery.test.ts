// F11.S02.M01 Outbound Delivery & Sync (PS-088) tests — covers all 7 cmds/queries, backoff, circuit breaker, signed batches.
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
import {
  createInMemoryNonceStore,
  didKeyEncode,
  signProtocolEnvelope,
  verifyRequest,
} from '../../protocol/signatures/index.ts';
import { recordsDefinitions } from '../../protocol/records/index.ts';
import {
  computeDeliveryBackoff,
  deliveryDefinitions,
  evaluateCircuit,
  initialCircuitState,
  prepareSignedBatch,
  recordCircuitFailure,
  recordCircuitSuccess,
  type PreparedSignedBatch,
} from './index.ts';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-24T10:00:00.000Z');
const keys = (fill: number) => {
  const sk = new Uint8Array(32).fill(fill);
  const pub = ed25519GetPublicKey(sk);
  return { sk, pub, did: unwrap(didKeyEncode(pub)) };
};
const relayA = keys(0x71);
const alice = keys(0x72);
const bob = keys(0x73);

function listingPayload(seq: number) {
  return {
    listingId: 'listing-d1',
    title: `Desk v${seq}`,
    description: 'Oak wood',
    categoryId: 'furniture',
    tenantId: 'relay-a',
    locale: 'en',
    regionCell: 'u33d',
    listingRevision: seq,
    inStock: true,
    barterAcceptable: true,
    federationOptIn: true,
    tags: [],
    media: [],
    kind: 'sell',
    sell: {
      askingPrice: { amount: '5000', currency: 'EUR' },
      acceptedCurrencies: ['EUR'],
      paymentMethods: ['cash'],
      negotiable: true,
      pickup: true,
      delivery: false,
    },
    mailboxHints: [{ relayId: 'relay-a', mailboxId: 'mb-1' }],
    publishedAt: new Date(NOW).toISOString(),
    expiresAt: new Date(NOW + 24 * HOUR).toISOString(),
  };
}

describe('F11.S02.M01 Outbound Delivery & Sync', () => {
  it('computes IDM-4 exponential backoff across attempts and rounds, and transitions circuit breaker closed -> open -> half_open -> closed', () => {
    const b1 = computeDeliveryBackoff(0, 0, () => 0.5);
    expect(b1).toMatchObject({ exhausted: false, nextAttempts: 1, nextRoundsCompleted: 0 });
    expect(b1.delayMs).toBeGreaterThan(0);
    expect(b1.delayMs).toBeLessThanOrEqual(500);

    const b6 = computeDeliveryBackoff(5, 0, () => 0.5);
    expect(b6).toEqual({ exhausted: false, delayMs: 60_000, nextAttempts: 6, nextRoundsCompleted: 1 });

    const exhausted = computeDeliveryBackoff(35, 5, () => 0.5);
    expect(exhausted.exhausted).toBe(true);

    let cb = initialCircuitState('relay:b');
    cb = recordCircuitFailure(cb, NOW, { failureThreshold: 2, cooldownMs: 30_000 });
    expect(cb.status).toBe('closed');
    cb = recordCircuitFailure(cb, NOW + 1000, { failureThreshold: 2, cooldownMs: 30_000 });
    expect(cb.status).toBe('open');
    expect(evaluateCircuit(cb, NOW + 10_000).allowed).toBe(false);
    const probe = evaluateCircuit(cb, NOW + 32_000);
    expect(probe.allowed).toBe(true);
    expect(probe.state.status).toBe('half_open');
    cb = recordCircuitSuccess(probe.state, { halfOpenSuccessThreshold: 1 });
    expect(cb.status).toBe('closed');
  });

  it('prepares RFC 9421 signed batches verifiable by verifyRequest and executes all 7 outbox commands/queries', async () => {
    const clock = createFakeClock(NOW);
    const storage = createMemoryStorage();
    const sentBatches: PreparedSignedBatch[] = [];
    let transportMode: 'ok' | 'fail_once' | '429' = 'ok';

    const recDefs = recordsDefinitions({
      mode: 'vault',
      localPrincipal: alice.did,
      localSignerKey: alice.did,
      signingPrivateKey: alice.sk,
    });
    const delDefs = deliveryDefinitions({
      mode: 'relay',
      signingKey: relayA.sk,
      keyId: 'relay:a#k1',
      resolveTargetUri: (id) => (id === 'relay:b' ? 'https://relay-b.example/fed/v1/inbox' : undefined),
      transport: {
        async sendBatch(batch) {
          sentBatches.push(batch);
          if (transportMode === '429') return { ok: false, status: 429, retryAfterMs: 5_000 };
          if (transportMode === 'fail_once') return { ok: false, reason: 'unreachable', code: 'ECONNREFUSED' };
          return {
            ok: true,
            results: batch.envelopes.map((e) => ({ cid: e.cid, outcome: 'accepted' as const })),
          };
        },
      },
      random: () => 0.5,
    });
    const registry = createRegistry();
    for (const d of [...recDefs.all, ...delDefs.all]) registry.add(d);
    const ids = createUuidV7Generator({ now: () => clock.now() });
    const bus = createBus({
      registry,
      storage,
      clock,
      ids,
      authz: allowAllAuthz,
    });
    const ctx = { actor: { kind: 'user' as const, id: alice.did, roles: ['operator'] }, tenantId: 'tenant:a' };
    const cmd = async <T>(name: string, input: unknown): Promise<T> =>
      unwrap(await bus.dispatch(ctx, name, input, { idempotencyKey: ids.next() })).value as T;
    const qry = async <T>(name: string, input: unknown): Promise<T> => unwrap(await bus.query(ctx, name, input)).value as T;

    const pub = await cmd<{ cid: string }>('federation.record.publish', {
      type: 'classrup.bazaar.listing/v1',
      audience: 'public',
      payload: listingPayload(1),
    });
    const enq = await cmd<{ entries: { id: string; state: string }[] }>('federation.outbox.enqueue', {
      cid: pub.cid,
      destinations: [{ kind: 'peer_relay', relayId: 'relay:b' }],
    });
    expect(enq.entries[0]?.state).toBe('prepared');

    const disp = await cmd<{ sent: number; delivered: number; failed: number }>('federation.outbox.dispatch', {
      destinationId: 'relay:b',
      limit: 10,
    });
    expect(disp).toMatchObject({ sent: 1, delivered: 1, failed: 0 });
    expect(sentBatches).toHaveLength(1);

    const batch = sentBatches[0]!;
    const verifiedReq = await verifyRequest(
      { method: 'POST', targetUri: batch.targetUri, body: batch.body, headers: batch.headers },
      (k) => (k === 'relay:a#k1' ? { publicKey: relayA.pub, kind: 'peer_relay' } : null),
      createInMemoryNonceStore(),
      NOW,
      { profile: 'relay' },
    );
    expect(verifiedReq.ok).toBe(true);

    const listed = await qry<{ items: unknown[] }>('federation.outbox.list', { destinationId: 'relay:b' });
    expect(listed.items).toHaveLength(1);
    const pulled = await qry<{ envelopes: { cid: string }[] }>('federation.outbox.pull', { limit: 10 });
    expect(pulled.envelopes.map((e) => e.cid)).toContain(pub.cid);

    const pub2 = await cmd<{ cid: string }>('federation.record.publish', {
      type: 'classrup.bazaar.listing/v1',
      audience: 'public',
      payload: listingPayload(2),
    });
    const enq2 = await cmd<{ entries: { id: string }[] }>('federation.outbox.enqueue', {
      cid: pub2.cid,
      destinations: [{ kind: 'peer_relay', relayId: 'relay:b' }],
    });
    const cancelled = await cmd<{ entryId: string }>('federation.outbox.cancel', {
      entryId: enq2.entries[0]!.id,
      expectedRevision: 1,
    });
    expect(cancelled.entryId).toBe(enq2.entries[0]!.id);

    const pub3 = await cmd<{ cid: string }>('federation.record.publish', {
      type: 'classrup.bazaar.listing/v1',
      audience: 'public',
      payload: listingPayload(3),
    });
    const enq3 = await cmd<{ entries: { id: string }[] }>('federation.outbox.enqueue', {
      cid: pub3.cid,
      destinations: [{ kind: 'peer_relay', relayId: 'relay:b' }],
    });
    transportMode = 'fail_once';
    clock.advance(7 * 24 * HOUR - 100);
    await cmd('federation.outbox.dispatch', { destinationId: 'relay:b', limit: 10 });
    const failedList = await qry<{ items: { id: string; state: string; revision: number }[] }>('federation.outbox.list', {
      cid: pub3.cid,
    });
    expect(failedList.items[0]?.state).toBe('failed');
    const retried = await cmd<{ newEntryId: string }>('federation.outbox.retry', {
      entryId: enq3.entries[0]!.id,
      expectedRevision: failedList.items[0]!.revision,
    });
    expect(retried.newEntryId).not.toBe(enq3.entries[0]!.id);

    const offerPub = await cmd<{ cid: string }>('federation.record.publish', {
      type: 'classrup.bazaar.offer/v1',
      audience: 'participants',
      stream: 'thr:1',
      recipients: [{ did: bob.did, relayId: 'relay:b', mailboxId: 'mb-bob' }],
      payload: { alg: 'x', ciphertext: 'ct', recipientsKeyIds: [bob.did] },
    });
    await cmd('federation.outbox.enqueue', {
      cid: offerPub.cid,
      destinations: [{ kind: 'recipient_mailbox', relayId: 'relay:b', recipientDid: bob.did, mailboxId: 'mb-bob' }],
    });
    const ackEnv = unwrap(
      signProtocolEnvelope(
        {
          v: 1,
          type: 'classrup.federation.ack/v1',
          author: bob.did,
          createdAt: new Date(clock.now()).toISOString(),
          seq: 1,
          prev: null,
          payload: { ackedCid: offerPub.cid },
          ext: { stream: 'thr:1', audience: 'participants', signerKey: bob.did },
        },
        bob.sk,
      ),
    );
    const acked = await cmd<{ state: string }>('federation.outbox.acknowledge', {
      ack: ackEnv,
      verification: { signerDid: bob.did, keyId: bob.did, keyStatus: 'active', checkedAt: new Date(clock.now()).toISOString() },
    });
    expect(acked.state).toBe('peer_accepted');
    expect(typeof prepareSignedBatch).toBe('function');
  });
});
