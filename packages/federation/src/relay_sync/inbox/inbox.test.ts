// Behaviour proof for the relay inbox pipeline. Real signatures and the real CAP-8 policy; in-memory adapters.
import { describe, expect, it } from 'vitest';
import { unwrap } from '@classrup/kernel';
import { ed25519GetPublicKey } from '@classrup/security';
import { didKeyEncode, signProtocolEnvelope, signRequest, createInMemoryNonceStore } from '../../protocol/signatures/index.ts';
import { createStatementAuthzPort } from '../ingest_gate/index.ts';
import {
  DELETION_DEADLINE_MS,
  createInMemoryBlocklist,
  createInMemoryInboxStore,
  createInMemoryPeerQuotas,
  createInMemoryPeerRegistry,
  ingestRelayBatch,
  runRelayInboxMaintenance,
  type RelayInboxDeps,
} from './index.ts';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-24T10:00:00.000Z');
const URI = 'https://relay-a.example/fed/v1/inbox';
const keys = (fill: number) => {
  const sk = new Uint8Array(32).fill(fill);
  return { sk, pub: ed25519GetPublicKey(sk), did: unwrap(didKeyEncode(ed25519GetPublicKey(sk))) };
};
const alice = keys(0x11);
const mallory = keys(0x22);
const relayB = keys(0x33);

function setup(options: { blockedDids?: string[]; role?: 'member' | null; maxEnvelopes?: number } = {}) {
  const clock = { ms: NOW, now: () => clock.ms };
  const store = createInMemoryInboxStore();
  const deps: RelayInboxDeps = {
    inboxUri: URI,
    tenantScope: 'tenant:relay-a',
    store,
    clock,
    nonces: createInMemoryNonceStore(),
    peers: createInMemoryPeerRegistry({
      'relay:b#k1': {
        relayId: 'relay-b',
        requestPublicKey: relayB.pub,
        statementKeys: [relayB.did],
        quota: { windowMs: HOUR, maxBatches: 100, maxEnvelopes: options.maxEnvelopes ?? 1000 },
      },
    }),
    quotas: createInMemoryPeerQuotas(),
    blocklist: createInMemoryBlocklist({ dids: options.blockedDids ?? [] }),
    authz: createStatementAuthzPort({
      roleResolverPort: { roleFor: async () => (options.role === undefined ? 'member' : options.role) },
      statementRoleResolverPort: { roleFor: async () => 'member' },
      keyStatusPort: { keyStatus: async () => 'active' as const, ownerDidForKey: async (keyId: string) => keyId },
    }),
  };
  return { deps, store, clock };
}

function sign(who: ReturnType<typeof keys>, type: string, payload: unknown, seq: number, prev: string | null, createdAt = NOW) {
  return unwrap(
    signProtocolEnvelope(
      {
        v: 1,
        type,
        author: who.did,
        createdAt: new Date(createdAt).toISOString(),
        seq,
        prev,
        payload,
        ext: { stream: 'pub', signerKey: who.did },
      },
      who.sk,
    ),
  );
}

const listing = (who: ReturnType<typeof keys>, seq: number, prev: string | null, createdAt = NOW) =>
  sign(
    who,
    'classrup.bazaar.listing/v1',
    {
      listingId: 'listing-1',
      title: `Road bike r${seq}`,
      description: 'Blue, 54cm',
      categoryId: 'bikes',
      tenantId: 'relay-b',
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
        askingPrice: { amount: '25000', currency: 'EUR' },
        acceptedCurrencies: ['EUR'],
        paymentMethods: ['cash'],
        negotiable: true,
        pickup: true,
        delivery: false,
      },
      mailboxHints: [{ relayId: 'relay-b', mailboxId: 'mb-1' }],
      publishedAt: new Date(createdAt).toISOString(),
      expiresAt: new Date(createdAt + 24 * HOUR).toISOString(),
    },
    seq,
    prev,
    createdAt,
  );

function request(envelopes: unknown[], batchId: string, nowMs = NOW, nonce = batchId) {
  const body = JSON.stringify({ batchId, envelopes });
  const base = { method: 'POST', targetUri: URI, body };
  const headers = unwrap(signRequest(base, relayB.sk, 'relay:b#k1', nonce, nowMs, { profile: 'relay' }));
  return { ...base, headers: { ...headers } };
}

async function send(deps: RelayInboxDeps, envelopes: unknown[], batchId: string) {
  return unwrap(await ingestRelayBatch(request(envelopes, batchId, deps.clock.now()), deps)).results;
}

const code = async (req: ReturnType<typeof request>, deps: RelayInboxDeps) => {
  const result = await ingestRelayBatch(req, deps);
  return result.ok ? 'ok' : result.error.code;
};

describe('relay inbox request checks', () => {
  it('CTR-FED-001:FED-10 binds nonce to batchId, answers a retry with the stored results and refuses reuse', async () => {
    const { deps } = setup();
    const first = listing(alice, 1, null);
    expect(await code(request([first], 'b-1', NOW, 'other-nonce'), deps)).toBe('FEDERATION_REQUEST_SIGNATURE_INVALID');
    const accepted = unwrap(await ingestRelayBatch(request([first], 'b-2'), deps));
    expect(accepted).toMatchObject({ replayed: false, results: [{ index: 0, cid: first.cid, status: 'accepted' }] });
    const retry = unwrap(await ingestRelayBatch(request([first], 'b-2'), deps));
    expect(retry).toMatchObject({ replayed: true, results: accepted.results });
    expect(await code(request([listing(alice, 2, first.cid)], 'b-2'), deps)).toBe('FEDERATION_BATCH_REPLAYED');
    const forged = request([first], 'b-3');
    expect(await code({ ...forged, body: forged.body.replace('Road', 'Raod') }, deps)).toBe('FEDERATION_REQUEST_SIGNATURE_INVALID');
  });

  it('CTR-FED-001:FED-5 enforces the allowlist, the 100 envelope cap, the peer quota and the blocklist before storage', async () => {
    const { deps, store } = setup({ maxEnvelopes: 1, blockedDids: [mallory.did] });
    const stranger = { ...deps, peers: createInMemoryPeerRegistry({}) };
    expect(await code(request([listing(alice, 1, null)], 'b-1'), stranger)).toBe('FEDERATION_REQUEST_SIGNATURE_INVALID');
    expect(await code(request(Array.from({ length: 101 }, () => ({})), 'b-2'), deps)).toBe('FEDERATION_BATCH_TOO_LARGE');
    expect(await send(deps, [listing(mallory, 1, null)], 'b-3')).toMatchObject([
      { status: 'rejected', code: 'FEDERATION_NOT_ACCEPTED' },
    ]);
    expect(store.records.size).toBe(0);
    expect(await code(request([listing(alice, 1, null)], 'b-4'), deps)).toBe('RATE_LIMITED');
  });
});

describe('relay inbox per-envelope pipeline', () => {
  it('CTR-CAP-001:CAP-8 quarantines a signer without a role and stores no content', async () => {
    const { deps, store } = setup({ role: null });
    expect(await send(deps, [listing(alice, 1, null)], 'b-1')).toMatchObject([
      { status: 'quarantined', code: 'FEDERATION_SIGNER_ROLE_INVALID' },
    ]);
    expect(store.records.size).toBe(0);
    expect(store.quarantine.size).toBe(1);
  });

  it('CTR-FED-001:FED-11 applies the per-type maxAge and refuses participant statements', async () => {
    const { deps } = setup();
    const stale = listing(alice, 1, null, NOW - 121 * 24 * HOUR);
    const sealed = sign(alice, 'classrup.bazaar.offer/v1', { alg: 'x', ciphertext: 'y', recipientsKeyIds: ['k'] }, 1, null);
    expect(await send(deps, [stale, sealed], 'b-1')).toMatchObject([
      { status: 'rejected', code: 'FEDERATION_RECORD_TIME_INVALID' },
      { status: 'rejected', code: 'FEDERATION_NOT_ACCEPTED' },
    ]);
  });

  it('CTR-FED-001:FED-3 CTR-FED-001:FED-8 buffers a gap, drains it when filled and releases it after 24h', async () => {
    const { deps, store, clock } = setup();
    const r1 = listing(alice, 1, null);
    const r2 = listing(alice, 2, r1.cid);
    const r3 = listing(alice, 3, r2.cid);
    const r5 = listing(alice, 5, listing(alice, 4, r3.cid).cid);
    expect((await send(deps, [r1, r3, r2, r2, r5], 'b-1')).map((r) => r.status)).toEqual([
      'accepted',
      'buffered',
      'accepted',
      'duplicate',
      'buffered',
    ]);
    expect(store.records.get(r3.cid)?.status).toBe('accepted');
    clock.ms += 24 * HOUR;
    const swept = await runRelayInboxMaintenance(deps);
    expect(swept.released).toEqual([r5.cid]);
    expect(swept.fetch.map((f) => f.missing)).toEqual([[[4, 4]]]);
    expect(store.records.get(r5.cid)).toMatchObject({ status: 'accepted', chainGap: true });
  });

  it('CTR-FED-001:FED-4 CTR-FED-001:FED-9 CTR-PRV-001:PRV-6 deletes only on the author tombstone and keeps later republish', async () => {
    const { deps, store } = setup();
    const r1 = listing(alice, 1, null);
    const r2 = listing(alice, 2, r1.cid);
    await send(deps, [r1, r2], 'b-1');

    const forged = sign(mallory, 'classrup.federation.tombstone/v1', { target: r2.cid, reason: 'owner' }, 1, null);
    expect(await send(deps, [forged], 'b-2')).toMatchObject([{ status: 'rejected', code: 'FEDERATION_TOMBSTONE_UNAUTHORIZED' }]);

    const tombstone = sign(alice, 'classrup.federation.tombstone/v1', { target: r2.cid, reason: 'owner' }, 3, r2.cid);
    const [applied] = await send(deps, [tombstone], 'b-3');
    expect(applied).toMatchObject({ status: 'accepted', deletion: { dueAtMs: NOW + DELETION_DEADLINE_MS, pendingTarget: false } });
    expect([...(applied?.deletion?.cids ?? [])].sort()).toEqual([r1.cid, r2.cid].sort());
    for (const cid of [r1.cid, r2.cid]) {
      expect(store.records.get(cid)).toMatchObject({ status: 'tombstoned' });
      expect(store.records.get(cid)?.envelope).toBeUndefined();
    }
    expect(store.deletions.size).toBe(0);

    const republished = listing(alice, 4, tombstone.cid);
    expect(await send(deps, [r1, republished], 'b-4')).toMatchObject([
      { status: 'rejected', code: 'FEDERATION_TOMBSTONED' },
      { status: 'accepted' },
    ]);
  });

  it('CTR-FED-001:FED-9 records a peer relay_removal as an advisory and changes no content', async () => {
    const { deps, store } = setup();
    const r1 = listing(alice, 1, null);
    await send(deps, [r1], 'b-1');
    const payload = { target: r1.cid, relayId: 'relay-b', reasonCode: 'spam' };
    const advisory = sign(relayB, 'classrup.federation.relay_removal/v1', payload, 1, null);
    const notTheRelay = sign(mallory, 'classrup.federation.relay_removal/v1', payload, 1, null);
    expect(await send(deps, [advisory, notTheRelay], 'b-2')).toMatchObject([
      { status: 'advisory_recorded' },
      { status: 'rejected', code: 'FEDERATION_SIGNER_ROLE_INVALID' },
    ]);
    expect(store.records.get(r1.cid)?.status).toBe('accepted');
    expect(store.records.get(r1.cid)?.envelope).toBeDefined();
  });
});
