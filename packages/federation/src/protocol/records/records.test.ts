// F11.S01.M02 Federated Record Store & Verification Pipeline (PS-084) tests — covers all 11 cmds/queries + Part A eviction.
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
import { didKeyEncode, signProtocolEnvelope } from '../signatures/index.ts';
import {
  createStatementIngestRegistry,
  federatedRecordRepo,
  recordsDefinitions,
  tombstoneRepo,
} from './index.ts';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-24T10:00:00.000Z');
const keys = (fill: number) => {
  const sk = new Uint8Array(32).fill(fill);
  const pub = ed25519GetPublicKey(sk);
  return { sk, pub, did: unwrap(didKeyEncode(pub)) };
};
const alice = keys(0x61);
const mallory = keys(0x62);

function listingPayload(seq: number) {
  return {
    listingId: 'listing-1',
    title: `Bike v${seq}`,
    description: 'Mint condition',
    categoryId: 'bikes',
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
      askingPrice: { amount: '10000', currency: 'EUR' },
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

function signListing(who: ReturnType<typeof keys>, seq: number, prev: string | null = null) {
  return unwrap(
    signProtocolEnvelope(
      {
        v: 1,
        type: 'classrup.bazaar.listing/v1',
        author: who.did,
        createdAt: new Date(NOW).toISOString(),
        seq,
        prev,
        payload: listingPayload(seq),
        ext: { stream: 'pub', audience: 'public', signerKey: who.did },
      },
      who.sk,
    ),
  );
}

function makeHarness(extra: Partial<Parameters<typeof recordsDefinitions>[0]> = {}) {
  const clock = createFakeClock(NOW);
  const storage = createMemoryStorage();
  const defs = recordsDefinitions({
    mode: 'vault',
    localPrincipal: alice.did,
    localSignerKey: alice.did,
    signingPrivateKey: alice.sk,
    ...extra,
  });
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
  const qryRaw = (name: string, input: unknown) => bus.query(ctx, name, input);
  const qry = async <T>(name: string, input: unknown): Promise<T> => unwrap(await qryRaw(name, input)).value as T;
  return { clock, storage, bus, ctx, cmd, cmdRaw, qry, qryRaw };
}

describe('F11.S01.M02 Federated Record Store & Verification Pipeline', () => {
  it('publishes, queries head/get/list_by_author, and issues author tombstones idempotently', async () => {
    const h = makeHarness();
    const pub1 = await h.cmd<{ cid: string; seq: number; syncState: string }>('federation.record.publish', {
      type: 'classrup.bazaar.listing/v1',
      audience: 'public',
      payload: listingPayload(1),
    });
    expect(pub1.seq).toBe(1);
    expect(pub1.syncState).toBe('local_committed');

    const head = await h.qry<{ chains: { seq: number; cid: string }[] }>('federation.record.head', { author: alice.did });
    expect(head.chains[0]).toMatchObject({ seq: 1, cid: pub1.cid });

    const got = await h.qry<{ record: { cid: string; author: string } }>('federation.record.get', { cid: pub1.cid });
    expect(got.record.cid).toBe(pub1.cid);

    const byAuthor = await h.qry<{ items: unknown[] }>('federation.record.list_by_author', { author: alice.did });
    expect(byAuthor.items).toHaveLength(1);

    const stone = await h.cmd<{ tombstoneCid: string; kind: string }>('federation.tombstone.issue', {
      targetCid: pub1.cid,
      reason: 'owner_withdrawn',
    });
    expect(stone.kind).toBe('tombstone');
    const afterStone = await h.qryRaw('federation.record.get', { cid: pub1.cid });
    expect(afterStone.ok).toBe(false);
  });

  it('runs ingest, receive, quarantine discard/release, rejections listing, and evicts foreign pending tombstones', async () => {
    let quarantineNext = false;
    const ingestReg = createStatementIngestRegistry();
    const receivedByOwner: string[] = [];
    ingestReg.register({
      types: ['classrup.bazaar.listing/v1'],
      ingest: (env) => {
        receivedByOwner.push(env.cid);
        return { kind: 'ok' };
      },
    });
    const h = makeHarness({
      mode: 'relay',
      localRelayId: 'relay:a',
      ingestRegistry: ingestReg,
      authorizeSigner: () =>
        quarantineNext
          ? { outcome: 'quarantine', reason: 'signer_role_invalid' }
          : { outcome: 'accept', signerRole: 'listing_author' },
    });

    const a1 = signListing(alice, 1, null);
    const foreignStone = unwrap(
      signProtocolEnvelope(
        {
          v: 1,
          type: 'classrup.federation.tombstone/v1',
          author: mallory.did,
          createdAt: new Date(NOW).toISOString(),
          seq: 1,
          prev: null,
          payload: { target: a1.cid, reason: 'owner_withdrawn' },
          ext: { stream: 'pub', signerKey: mallory.did },
        },
        mallory.sk,
      ),
    );
    const ing1 = await h.cmd<{ results: { outcome: string }[] }>('federation.record.ingest', {
      batchId: 'b-1',
      envelopes: [foreignStone],
      senderKind: 'peer_relay',
      peerId: 'relay:b',
    });
    expect(ing1.results[0]?.outcome).toBe('accepted');

    const rec1 = await h.cmd<{ results: { outcome: string }[] }>('federation.record.receive', {
      envelopes: [a1],
      source: { kind: 'relay', relayId: 'relay:b' },
    });
    expect(rec1.results[0]?.outcome).toBe('accepted');
    expect(receivedByOwner).toContain(a1.cid);

    const stonesAfter = await h.storage.read((tx) =>
      tx.records.query<{ status: string; cid: string }>({
        tenant: h.ctx.tenantId,
        type: tombstoneRepo.type,
        filters: [],
        orderSlot: 0,
        dir: 'asc',
        limit: 10,
      }),
    );
    expect(stonesAfter.find((s) => s.data.cid === foreignStone.cid)?.data.status).toBe('rejected');

    quarantineNext = true;
    const a2 = signListing(alice, 2, a1.cid);
    const ing2 = await h.cmd<{ results: { outcome: string }[] }>('federation.record.ingest', {
      batchId: 'b-2',
      envelopes: [a2],
      senderKind: 'peer_relay',
      peerId: 'relay:b',
    });
    expect(ing2.results[0]?.outcome).toBe('quarantined');

    const qList = await h.qry<{ items: { recordId: string; revision: number }[] }>('federation.record.list_quarantined', {});
    expect(qList.items).toHaveLength(1);
    const disc = await h.cmd<{ status: string }>('federation.record.discard', {
      recordId: qList.items[0]!.recordId,
      expectedRevision: qList.items[0]!.revision,
    });
    expect(disc.status).toBe('dropped');

    quarantineNext = false;
    const a3 = signListing(alice, 3, a2.cid);
    const suspendedId = '0192f000-0000-7000-8000-000000000099';
    await h.storage.transaction((tx) => {
      tx.records.put({
        tenant: h.ctx.tenantId,
        type: federatedRecordRepo.type,
        id: suspendedId,
        data: {
          id: suspendedId,
          tenantId: h.ctx.tenantId,
          cid: a3.cid,
          audience: 'public',
          type: a3.type,
          author: a3.author,
          signerKey: a3.author,
          stream: 'pub',
          seq: a3.seq,
          prev: a3.prev,
          chainAnchor: false,
          chainGap: false,
          envelope: a3,
          sourceKind: 'peer_relay',
          receivedFromRelay: 'relay:b',
          receivedAt: new Date(NOW).toISOString(),
          via: ['relay:b'],
          verifiedAt: new Date(NOW).toISOString(),
          claimedAt: a3.createdAt,
          status: 'quarantined',
          statusReason: 'peer_suspended',
          createdAt: new Date(NOW).toISOString(),
          updatedAt: new Date(NOW).toISOString(),
        },
        idx: [a3.cid, a3.author, 'quarantined', null],
        expectedRevision: 0,
        now: NOW,
      });
      return { ok: true as const, value: undefined };
    });
    const released = await h.cmd<{ status: string }>('federation.record.release', { recordId: suspendedId, expectedRevision: 1 });
    expect(released.status).toBe('accepted');

    const rejections = await h.qry<{ items: unknown[] }>('federation.record.list_rejections', {});
    expect(rejections.items.length).toBeGreaterThanOrEqual(1);
  });
});
