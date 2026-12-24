// The relay end to end: signed batches over real HTTP, landing in SQLite, across a restart.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  didKeyEncode,
  ed25519GetPublicKey,
  signProtocolEnvelope,
  signRequest,
  type InboxRecord,
} from '@classrup/federation';
import { createFakeClock, unwrap } from '@classrup/kernel';
import { afterAll, describe, expect, it } from 'vitest';
import { parseRelayConfig } from './config.ts';
import { startRelay, type RunningRelay } from './server.ts';
import { openRelayDatabase } from './store.ts';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-24T10:00:00.000Z');
const URI = 'https://relay.example/fed/v1/inbox';
const keys = (fill: number) => {
  const sk = new Uint8Array(32).fill(fill);
  return { sk, did: unwrap(didKeyEncode(ed25519GetPublicKey(sk))) };
};
const alice = keys(0x11);
const peer = keys(0x33);

const dir = mkdtempSync(join(tmpdir(), 'relay-e2e-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function sign(type: string, payload: unknown, seq: number, prev: string | null) {
  return unwrap(
    signProtocolEnvelope(
      {
        v: 1,
        type,
        author: alice.did,
        createdAt: new Date(NOW).toISOString(),
        seq,
        prev,
        payload,
        ext: { stream: 'pub', signerKey: alice.did },
      },
      alice.sk,
    ),
  );
}

const listing = (seq: number, prev: string | null) =>
  sign(
    'classrup.bazaar.listing/v1',
    {
      listingId: 'listing-1',
      title: `Road bike r${seq}`,
      description: 'Blue, 54cm',
      categoryId: 'bikes',
      tenantId: 'peer',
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
      mailboxHints: [{ relayId: 'peer', mailboxId: 'mb-1' }],
      publishedAt: new Date(NOW).toISOString(),
      expiresAt: new Date(NOW + 24 * HOUR).toISOString(),
    },
    seq,
    prev,
  );

function signed(envelopes: unknown[], batchId: string, nowMs = NOW) {
  const body = JSON.stringify({ batchId, envelopes });
  const headers = unwrap(
    signRequest({ method: 'POST', targetUri: URI, body }, peer.sk, 'peer#k1', batchId, nowMs, { profile: 'relay' }),
  );
  return { method: 'POST', body, headers: { ...headers, 'content-type': 'application/json' } };
}

const config = parseRelayConfig(
  {
    listen: { port: 0 },
    inboxUri: URI,
    tenantScope: 'tenant:relay.example',
    databasePath: 'relay.sqlite',
    maintenanceIntervalSeconds: 3600,
    maxBodyBytes: 65_536,
    peers: [
      {
        keyId: 'peer#k1',
        relayId: 'peer',
        requestPublicKey: peer.did,
        statementKeys: [peer.did],
        quota: { windowSeconds: 3600, maxBatches: 100, maxEnvelopes: 1000 },
      },
    ],
  },
  dir,
);

function storedRecord(cid: string): InboxRecord | undefined {
  const db = new DatabaseSync(config.databasePath, { readOnly: true });
  try {
    const row = db.prepare('SELECT data FROM inbox_record WHERE cid = ?').get(cid);
    return row ? (JSON.parse(String(row['data'])) as InboxRecord) : undefined;
  } finally {
    db.close();
  }
}

const url = (relay: RunningRelay, path = '/fed/v1/inbox') => `http://127.0.0.1:${relay.port}${path}`;
async function post(relay: RunningRelay, request: RequestInit) {
  const response = await fetch(url(relay), request);
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

describe('relay server', () => {
  it('CTR-FED-001:FED-5 CTR-FED-001:FED-10 stores signed batches, survives a restart and runs maintenance', async () => {
    const clock = createFakeClock(NOW);
    let relay = await startRelay({ config, clock });
    const r1 = listing(1, null);
    const r2 = listing(2, r1.cid);
    // seq 4 is never sent, so this one waits in the gap buffer.
    const r5 = listing(5, `sha256-${'A'.repeat(43)}`);
    const first = signed([r1, r2, r5], 'batch-1');
    try {
      const accepted = await post(relay, first);
      expect(accepted).toMatchObject({
        status: 200,
        body: { replayed: false, results: [{ status: 'accepted' }, { status: 'accepted' }, { status: 'buffered' }] },
      });
      expect(storedRecord(r1.cid)).toMatchObject({ status: 'accepted', provenance: { receivedFromRelay: 'peer' } });

      await relay.close();
      relay = await startRelay({ config, clock });

      expect(await post(relay, first)).toMatchObject({
        status: 200,
        body: { replayed: true, results: accepted.body['results'] },
      });
      expect(await post(relay, signed([r1], 'batch-1'))).toMatchObject({
        status: 409,
        body: { code: 'FEDERATION_BATCH_REPLAYED' },
      });

      const tombstone = sign('classrup.federation.tombstone/v1', { target: r2.cid, reason: 'owner' }, 3, r2.cid);
      expect(await post(relay, signed([tombstone], 'batch-2'))).toMatchObject({
        status: 200,
        body: { results: [{ status: 'accepted', deletion: { pendingTarget: false } }] },
      });
      for (const cid of [r1.cid, r2.cid]) {
        expect(storedRecord(cid)).toMatchObject({ status: 'tombstoned' });
        expect(storedRecord(cid)?.envelope).toBeUndefined();
      }

      clock.advance(24 * HOUR);
      expect((await relay.runMaintenance()).inbox.released).toEqual([r5.cid]);
      expect(storedRecord(r5.cid)).toMatchObject({ status: 'accepted', chainGap: true });

      // Refused before the body is read (no signature), and over the size limit.
      expect(await post(relay, { method: 'POST', body: '{}' })).toMatchObject({ status: 401 });
      expect(await post(relay, { ...first, body: 'x'.repeat(70_000) })).toMatchObject({ status: 413 });
      expect(await (await fetch(url(relay, '/healthz'))).json()).toEqual({ status: 'ok' });
    } finally {
      await relay.close();
    }
  });

  it('rolls a failed inbox transaction back as a whole', async () => {
    const db = openRelayDatabase(join(dir, 'atomic.sqlite'));
    const advisory = { cid: 'c1', relayId: 'peer', target: 't', reasonCode: 'spam', receivedAtMs: NOW };
    await expect(
      db.store.transaction(async (tx) => {
        await tx.putAdvisory(advisory);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await db.store.transaction((tx) => tx.putAdvisory(advisory))).toBe(true);
    await db.close();
  });
});
