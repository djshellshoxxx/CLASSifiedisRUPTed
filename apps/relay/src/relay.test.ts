// The relay end to end: signed batches over real HTTP, landing in SQLite, across a restart.
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  didKeyEncode,
  ed25519GetPublicKey,
  ed25519Sign,
  encodeBase64url,
  signProtocolEnvelope,
  signRequest,
  type InboxRecord,
} from '@classrup/federation';
import { createBus, createFakeClock, createLogger, createRegistry, createUuidV7Generator, defineCommand, ok, unwrap, z } from '@classrup/kernel';
import { openSqliteStorage } from '@classrup/kernel/node';
import { channels } from '@classrup/notify';
import { afterAll, describe, expect, it } from 'vitest';
import { runAdminCommand } from './admin.ts';
import { parseRelayConfig } from './config.ts';
import { startRelay, type RunningRelay } from './server.ts';
import { openRelayDatabase } from './store.ts';

// A throwaway pepper for this process only; the relay refuses to start without one.
process.env['RELAY_SECRET_AUDIT_PEPPER'] = 'p'.repeat(32);

const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-24T10:00:00.000Z');
const URI = 'https://relay.example/fed/v1/inbox';
const keys = (fill: number) => {
  const sk = new Uint8Array(32).fill(fill);
  return { sk, did: unwrap(didKeyEncode(ed25519GetPublicKey(sk))) };
};
const alice = keys(0x11);
const bob = keys(0x22);
const carol = keys(0x44);
const peer = keys(0x33);

const dir = mkdtempSync(join(tmpdir(), 'relay-e2e-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function sign(type: string, payload: unknown, seq: number, prev: string | null, by = alice) {
  return unwrap(
    signProtocolEnvelope(
      {
        v: 1,
        type,
        author: by.did,
        createdAt: new Date(NOW).toISOString(),
        seq,
        prev,
        payload,
        ext: { stream: 'pub', signerKey: by.did },
      },
      by.sk,
    ),
  );
}

const listing = (seq: number, prev: string | null, by = alice, extra: Record<string, unknown> = {}) =>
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
      ...extra,
    },
    seq,
    prev,
    by,
  );

function signed(envelopes: unknown[], batchId: string, nowMs = NOW) {
  const body = JSON.stringify({ batchId, envelopes });
  const headers = unwrap(
    signRequest({ method: 'POST', targetUri: URI, body }, peer.sk, 'peer#k1', batchId, nowMs, { profile: 'relay' }),
  );
  return { method: 'POST', body, headers: { ...headers, 'content-type': 'application/json' } };
}

const configFor = (databasePath: string, extra: Record<string, unknown> = {}) => parseRelayConfig(
  {
    listen: { port: 0 },
    inboxUri: URI,
    tenantScope: 'tenant:relay.example',
    databasePath,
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
    ...extra,
  },
  dir,
);
const config = configFor('relay.sqlite');

function storedRecord(cid: string, path = config.databasePath): InboxRecord | undefined {
  const db = new DatabaseSync(path, { readOnly: true });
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
/** Posts one batch and returns its per-envelope outcomes. */
async function outcomes(relay: RunningRelay, envelopes: unknown[], batchId: string, nowMs = NOW) {
  const reply = await post(relay, signed(envelopes, batchId, nowMs));
  expect(reply.status).toBe(200);
  return reply.body['results'] as Record<string, unknown>[];
}

const revocation = (of: typeof alice, extra: Record<string, unknown> = {}) => ({
  keyId: 'key-1',
  publicKey: Buffer.from(ed25519GetPublicKey(of.sk)).toString('base64url'),
  ownerPrincipal: of.did,
  reason: 'compromised',
  revokedByKey: of.did,
  ...extra,
});

async function signalRows(path: string) {
  const storage = openSqliteStorage({ path });
  try {
    return await storage.read((tx) =>
      tx.records.query<{ subjectKey: string; kind: string; weight: number }>({
        tenant: 'tenant:relay.example',
        type: 'moderation.signal',
        filters: [],
        orderSlot: 0,
        dir: 'asc',
        limit: 10,
      }),
    );
  } finally {
    await storage.close();
  }
}

/** Stores channel identifiers that no consent covers, which nothing on the relay does today. */
async function seedIdentifier(path: string, clock: ReturnType<typeof createFakeClock>) {
  const storage = openSqliteStorage({ path });
  const seed = defineCommand({
    name: 'test.identifier.seed',
    module: 'F13.S02.M03',
    capability: 'test.identifier.seed',
    idempotent: false,
    input: z.strictObject({}),
    handler: (ctx) =>
      ctx.tx.repo(channels.identifierRepo).put('consent-1', { userDid: alice.did, issuedAt: clock.iso(), sealed: 'x' }, { expectedRevision: 0 }),
  });
  const bus = createBus({ registry: createRegistry().add(seed), storage, clock, ids: createUuidV7Generator({ now: () => clock.now() }), authz: { authorize: () => ({ allow: true }) } });
  try {
    unwrap(await bus.dispatch({ actor: { kind: 'system', id: 'test', roles: [] }, tenantId: 'tenant:relay.example' }, seed.name, {}));
  } finally {
    await storage.close();
  }
}

async function auditRows(path: string) {
  const storage = openSqliteStorage({ path });
  try {
    return await storage.read((tx) =>
      tx.records.query<{ capability: string; outcome: string }>({
        tenant: 'tenant:relay.example',
        type: 'security.audit_entry',
        filters: [],
        orderSlot: 0,
        dir: 'asc',
        limit: 20,
      }),
    );
  } finally {
    await storage.close();
  }
}

describe('relay server', () => {
  it('CTR-CAP-001:CAP-7 CTR-PRV-001:PRV-10 relay commands are audited and channel identifiers without consent are purged on maintenance', async () => {
    const own = configFor('audit.sqlite');
    const clock = createFakeClock(NOW);
    const pepper = process.env['RELAY_SECRET_AUDIT_PEPPER'];
    delete process.env['RELAY_SECRET_AUDIT_PEPPER'];
    await expect(startRelay({ config: own, clock })).rejects.toThrow('RELAY_SECRET_AUDIT_PEPPER');
    process.env['RELAY_SECRET_AUDIT_PEPPER'] = pepper;

    const relay = await startRelay({ config: own, clock });
    try {
      await relay.runMaintenance();
      await seedIdentifier(own.databasePath, clock);
      await runAdminCommand(own, ['suspend', alice.did], clock);
      clock.advance(HOUR);
      expect((await relay.runMaintenance()).identifiersPurged).toBe(1);
      const rows = await auditRows(own.databasePath);
      expect(rows.map((row) => row.data.capability)).toEqual(
        expect.arrayContaining(['relay.channel_identifier.purge', 'relay.moderation.apply', 'relay.signals.sweep']),
      );
      expect(rows.every((row) => row.data.outcome === 'allow')).toBe(true);
      expect(JSON.stringify(rows)).not.toContain(alice.did);
    } finally {
      await relay.close();
    }
  });

  it('CTR-FED-001:FED-3 CTR-FED-001:FED-4 CTR-FED-001:FED-5 CTR-FED-001:FED-8 CTR-FED-001:FED-10 stores signed batches, survives a restart and runs maintenance', async () => {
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

  it('CTR-FED-001:FED-9 CTR-FED-001:FED-10 CTR-FED-001:FED-11 refuses participant and over-age statements and treats a removal as advisory', async () => {
    const own = configFor('policy.sqlite');
    const clock = createFakeClock(NOW);
    const relay = await startRelay({ config: own, clock });
    try {
      const item = listing(1, null);
      const private_ = sign('classrup.discovery.location_share/v1', {}, 2, item.cid);
      expect(await outcomes(relay, [item, private_], 'p-1')).toMatchObject([
        { status: 'accepted' },
        { status: 'rejected', code: 'FEDERATION_NOT_ACCEPTED' },
      ]);
      const removal = sign('classrup.federation.relay_removal/v1', { relayId: 'peer', target: item.cid, reasonCode: 'spam' }, 1, null, peer);
      expect(await outcomes(relay, [removal], 'p-2')).toMatchObject([{ status: 'advisory_recorded' }]);
      expect(storedRecord(item.cid, own.databasePath)).toMatchObject({
        status: 'accepted',
        envelope: { cid: item.cid },
        provenance: { receivedFromRelay: 'peer', via: ['peer'] },
      });
      clock.advance(400 * 24 * HOUR);
      expect(await outcomes(relay, [listing(9, null)], 'p-3', clock.now())).toMatchObject([
        { status: 'rejected', code: 'FEDERATION_RECORD_TIME_INVALID' },
      ]);
    } finally {
      await relay.close();
    }
  });

  it('CTR-CAP-001:CAP-8 a key revocation statement revokes only its owner key, across a restart, and a peer key too', async () => {
    const own = configFor('revocation.sqlite');
    const clock = createFakeClock(NOW);
    let relay = await startRelay({ config: own, clock });
    const type = 'classrup.security.keyrevocation/v1';
    try {
      const r1 = listing(1, null);
      // Bob may neither claim Alice as owner nor, under his own name, affect what she signs.
      const forged = sign(type, revocation(alice), 1, null, bob);
      const unrelated = sign(type, revocation(alice, { ownerPrincipal: bob.did }), 1, null, bob);
      expect(await outcomes(relay, [r1, forged, unrelated], 'k-1')).toMatchObject([
        { status: 'accepted' },
        { status: 'rejected', code: 'FEDERATION_SIGNER_ROLE_INVALID' },
        { status: 'accepted' },
      ]);
      const own2 = sign(type, revocation(alice), 2, r1.cid);
      expect(await outcomes(relay, [own2], 'k-2')).toMatchObject([{ status: 'accepted' }]);

      await relay.close();
      relay = await startRelay({ config: own, clock });
      const after = listing(3, own2.cid);
      expect(await outcomes(relay, [after, own2], 'k-3')).toMatchObject([
        { status: 'quarantined' },
        { status: 'duplicate' },
      ]);
      expect(storedRecord(after.cid, own.databasePath)).toBeUndefined();
      const db = new DatabaseSync(own.databasePath, { readOnly: true });
      expect(db.prepare('SELECT data FROM inbox_quarantine WHERE cid = ?').get(after.cid)?.['data']).toContain('signer_key_revoked');
      db.close();

      const relayRevocation = sign(
        'classrup.platform.relay_key_revocation/v1',
        { relayId: 'peer', keyId: 'peer#k1', revokedAt: new Date(NOW).toISOString(), reason: 'compromised' },
        1,
        null,
        peer,
      );
      expect(await outcomes(relay, [relayRevocation], 'k-4')).toMatchObject([{ status: 'accepted' }]);
      expect(await post(relay, signed([r1], 'k-5'))).toMatchObject({ status: 401 });
    } finally {
      await relay.close();
    }
  });

  it('CTR-CAP-001:CAP-5 CTR-PRV-001:PRV-8 suspension refuses a new listing but not deletion, records a signal and the timer sweeps it', async () => {
    const own = configFor('suspension.sqlite');
    const clock = createFakeClock(NOW);
    const relay = await startRelay({ config: own, clock });
    try {
      const r1 = listing(1, null);
      await outcomes(relay, [r1], 's-1');
      await runAdminCommand(own, ['suspend', alice.did], clock);
      await runAdminCommand(own, ['suspend', alice.did], clock);
      expect(await outcomes(relay, [listing(2, r1.cid)], 's-2')).toMatchObject([
        { status: 'rejected', code: 'FORBIDDEN', reason: 'suspended' },
      ]);
      const tombstone = sign('classrup.federation.tombstone/v1', { target: r1.cid, reason: 'owner' }, 2, r1.cid);
      expect(await outcomes(relay, [tombstone], 's-3')).toMatchObject([{ status: 'accepted' }]);
      expect(storedRecord(r1.cid, own.databasePath)?.envelope).toBeUndefined();
      expect(await signalRows(own.databasePath)).toMatchObject([
        { data: { subjectKey: alice.did, kind: 'report_actioned', weight: 40 } },
      ]);

      await runAdminCommand(own, ['unsuspend', alice.did], clock);
      await runAdminCommand(own, ['role', alice.did, 'moderator'], clock);
      expect(await outcomes(relay, [listing(3, tombstone.cid)], 's-4')).toMatchObject([{ status: 'accepted' }]);

      clock.advance(366 * 24 * HOUR);
      expect((await relay.runMaintenance()).signalsPurged).toBe(1);
      expect(await signalRows(own.databasePath)).toEqual([]);
      const db = new DatabaseSync(own.databasePath, { readOnly: true });
      expect(db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE envelope LIKE '%moderation.action.applied%'").get()?.['n']).toBe(0);
      db.close();
    } finally {
      await relay.close();
    }
  });

  it('CTR-CAP-001:CAP-5 buffered statements of a suspended or revoked author are not released', async () => {
    const own = configFor('release.sqlite');
    const clock = createFakeClock(NOW);
    const relay = await startRelay({ config: own, clock });
    const gap = `sha256-${'A'.repeat(43)}`;
    try {
      const a1 = listing(1, null);
      const a2 = sign('classrup.federation.tombstone/v1', { target: a1.cid, reason: 'owner' }, 2, a1.cid);
      const a3 = listing(3, a2.cid);
      const b5 = listing(5, gap, bob);
      const c5 = listing(5, gap, carol);
      await outcomes(relay, [a1, a3, listing(1, null, bob), b5, listing(1, null, carol), c5], 'g-1');

      clock.advance(60_000);
      await runAdminCommand(own, ['suspend', alice.did], clock);
      await runAdminCommand(own, ['suspend', carol.did], clock);
      // Alice's deletion still passes and closes her gap; Bob's revocation waits behind a gap of its own.
      const revoke = sign('classrup.security.keyrevocation/v1', revocation(bob), 9, gap, bob);
      expect(await outcomes(relay, [a2, revoke], 'g-2', clock.now())).toMatchObject([
        { status: 'accepted' },
        { status: 'accepted' },
      ]);
      expect(storedRecord(a3.cid, own.databasePath)).toBeUndefined();

      clock.advance(25 * HOUR);
      expect((await relay.runMaintenance()).inbox.released).toEqual([revoke.cid]);
      for (const item of [b5, c5]) expect(storedRecord(item.cid, own.databasePath)).toBeUndefined();
    } finally {
      await relay.close();
    }
  });

  it('CTR-FED-001:FED-1 refuses a listing that is not opted in or names a location finer than L2', async () => {
    const own = configFor('export-rule.sqlite');
    const relay = await startRelay({ config: own, clock: createFakeClock(NOW) });
    try {
      const notOptedIn = listing(1, null, alice, { federationOptIn: false });
      const tooFine = listing(1, null, bob, { regionCell: 'u33dc1' });
      expect(await outcomes(relay, [notOptedIn, tooFine], 'x-1')).toMatchObject([
        { status: 'rejected', code: 'FEDERATION_NOT_OPTED_IN' },
        { status: 'rejected', code: 'FEDERATION_PAYLOAD_INVALID', reason: 'location_finer_than_l2' },
      ]);
      for (const item of [notOptedIn, tooFine]) expect(storedRecord(item.cid, own.databasePath)).toBeUndefined();
    } finally {
      await relay.close();
    }
  });

  it('CTR-PRV-001:PRV-6 record retention is off by default and removes content when configured', async () => {
    expect(config.recordRetentionMs).toBeUndefined();
    const own = configFor('retention.sqlite', { recordRetentionDays: 30 });
    const clock = createFakeClock(NOW);
    const relay = await startRelay({ config: own, clock });
    try {
      const r1 = listing(1, null);
      await outcomes(relay, [r1], 'r-1');
      expect((await relay.runMaintenance()).contentExpired).toBe(0);
      clock.advance(31 * 24 * HOUR);
      expect((await relay.runMaintenance()).contentExpired).toBe(1);
      expect(storedRecord(r1.cid, own.databasePath)).toMatchObject({ status: 'accepted' });
      expect(storedRecord(r1.cid, own.databasePath)?.envelope).toBeUndefined();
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

describe('relay claims and buffer limits', () => {
  it('CTR-CAP-001:CAP-8 a signer claims only what is its own, and off-hour times are refused', async () => {
    const own = configFor('claims.sqlite');
    const relay = await startRelay({ config: own, clock: createFakeClock(NOW) });
    try {
      const profile = (of: typeof alice, by: typeof alice) =>
        sign('classrup.identity.profile/v1', { did: of.did, displayPseudonym: 'P' }, 1, null, by);
      const check = (by: typeof alice) => sign('classrup.identity.attestation/v1', { kind: 'relay_email_check' }, 1, null, by);
      const offHour = listing(1, null, bob, { expiresAt: new Date(NOW + 24 * HOUR + 60_000).toISOString() });
      const results = await outcomes(
        relay,
        [profile(bob, alice), profile(carol, carol), check(bob), check(peer), offHour],
        'c-1',
      );
      expect(results).toMatchObject([
        { status: 'quarantined', code: 'FEDERATION_SIGNER_ROLE_INVALID' },
        { status: 'accepted' },
        { status: 'quarantined' },
        { status: 'accepted' },
        { status: 'rejected', code: 'FEDERATION_PAYLOAD_INVALID', reason: 'time_not_on_hour' },
      ]);
    } finally {
      await relay.close();
    }
  });

  it('CTR-FED-001:FED-8 CTR-FED-001:FED-5 CTR-PRV-001:PRV-6 held forks are capped, expire with retention and a blocklisted waiting statement stays out', async () => {
    const own = configFor('forks.sqlite', { recordRetentionDays: 30 });
    const clock = createFakeClock(NOW);
    const first = listing(1, null);
    const fork = listing(1, null, alice, { title: 'Other bike' });
    const held = [];
    for (let seq = 2, prev = fork.cid; seq <= 7; seq += 1) {
      held.push(listing(seq, prev));
      prev = held.at(-1)!.cid;
    }
    const b1 = listing(1, null, bob);
    const b2 = listing(2, b1.cid, bob);
    const b3 = listing(3, b2.cid, bob);
    let relay = await startRelay({ config: own, clock });
    try {
      await outcomes(relay, [first, fork, fork, b1, b3], 'f-1');
      const results = await outcomes(relay, held, 'f-2');
      expect(results.map((r) => r['status'])).toEqual(['buffered', 'buffered', 'buffered', 'buffered', 'buffered', 'rejected']);
      expect(results[5]).toMatchObject({ code: 'FEDERATION_BUFFER_FULL' });
      const db = new DatabaseSync(own.databasePath, { readOnly: true });
      const chain = db.prepare('SELECT data FROM inbox_chain WHERE author = ?').get(alice.did);
      db.close();
      expect((JSON.parse(String(chain?.['data'])) as { forkCids: string[] }).forkCids).toEqual([first.cid, fork.cid]);

      await relay.close();
      relay = await startRelay({ config: configFor('forks.sqlite', { recordRetentionDays: 30, blocklist: { cids: [b3.cid] } }), clock });
      expect(await outcomes(relay, [b2], 'f-3')).toMatchObject([{ status: 'accepted' }]);
      expect(storedRecord(b3.cid, own.databasePath)).toBeUndefined();

      clock.advance(31 * 24 * HOUR);
      await relay.runMaintenance();
      expect(storedRecord(held[0]!.cid, own.databasePath)).toMatchObject({ status: 'buffered' });
      expect(storedRecord(held[0]!.cid, own.databasePath)?.envelope).toBeUndefined();
    } finally {
      await relay.close();
    }
  });
});

describe('relay operations', () => {
  it('CTR-OBS-001:OBS-1 CTR-OBS-001:OBS-2 CTR-OBS-001:OBS-3 CTR-OBS-001:OBS-6 CTR-SCH-001:SCH-1 CTR-SCH-001:SCH-5 readiness, operator metrics, correlated log lines, schemas and recorded migrations', async () => {
    const own = configFor('observed.sqlite');
    const clock = createFakeClock(NOW);
    const lines: Record<string, unknown>[] = [];
    const logger = createLogger({ sink: (line) => lines.push(JSON.parse(line) as Record<string, unknown>), clock });
    const token = 't'.repeat(32);
    process.env['RELAY_SECRET_METRICS_TOKEN'] = token;
    const relay = await startRelay({ config: own, clock, logger });
    delete process.env['RELAY_SECRET_METRICS_TOKEN'];
    try {
      await outcomes(relay, [listing(1, null)], 'o-1');
      await relay.runMaintenance();
      const ready = await fetch(url(relay, '/readyz'));
      expect([ready.status, await ready.json()]).toEqual([200, { status: 'ready', checks: { storage: true, migrations: true, outboxLag: true } }]);
      expect((await fetch(url(relay, '/metrics'))).status).toBe(401);
      const metrics = await (await fetch(url(relay, '/metrics'), { headers: { authorization: `Bearer ${token}` } })).text();
      for (const name of ['classrup_command_total', 'classrup_command_duration_ms', 'classrup_outbox_lag_ms', 'classrup_federation_inbox_items_total']) {
        expect(metrics).toContain(name);
      }
      const listed = (await (await fetch(url(relay, '/api/v1/schemas'))).json()) as { schemas: Record<string, { type?: string }> };
      expect(listed.schemas['classrup.moderation.signal/v1']).toMatchObject({ type: 'object' });
      expect(lines.find((line) => line['msg'] === 'inbox.batch')).toMatchObject({ module: 'relay', correlationId: expect.any(String) });
      expect(lines.every((line) => typeof line['module'] === 'string')).toBe(true);
    } finally {
      await relay.close();
    }
    const db = new DatabaseSync(own.databasePath, { readOnly: true });
    const applied = db.prepare("SELECT id FROM schema_migrations WHERE id LIKE 'relay:%' ORDER BY id").all();
    db.close();
    expect(applied.map((row) => row['id'])).toEqual([
      'relay:0001_inbox',
      'relay:0002_directory',
      'relay:0003_content_expiry_index',
      'relay:0004_pending_tombstone_index',
      'relay:0005_auth_and_outbound',
    ]);
  });

  it('CTR-ERR-001:ERR-2 problem responses carry the correlationId of their log lines', async () => {
    const lines: Record<string, unknown>[] = [];
    const logger = createLogger({ sink: (line) => lines.push(JSON.parse(line) as Record<string, unknown>), clock: createFakeClock(NOW) });
    const relay = await startRelay({ config: configFor('problems.sqlite'), clock: createFakeClock(NOW), logger });
    try {
      const forged = signed([listing(1, null)], 'e-1');
      const refused = await post(relay, { ...forged, body: forged.body.replace('Road', 'Raod') });
      const missing = (await (await fetch(url(relay, '/nowhere'))).json()) as Record<string, unknown>;
      expect(refused.body['correlationId']).toEqual(expect.any(String));
      expect(missing['correlationId']).toEqual(expect.any(String));
      expect(missing['correlationId']).not.toBe(refused.body['correlationId']);
      expect(lines.find((line) => line['msg'] === 'inbox.refused')?.['correlationId']).toBe(refused.body['correlationId']);
      await relay.runMaintenance();
      expect(lines.every((line) => typeof line['correlationId'] === 'string')).toBe(true);
    } finally {
      await relay.close();
    }
  });

  it('CTR-FED-001:FED-9 the SQLite store counts unexpired pending tombstones by issuer and tenant', async () => {
    const db = openRelayDatabase(join(dir, 'pending.sqlite'));
    const held = (cid: string, author: string, retainUntilMs: number, pendingTarget?: true) => ({
      cid,
      author,
      signerKey: author,
      stream: 'pub',
      seq: 1,
      createdAtMs: NOW,
      target: `unseen-${cid}`,
      reason: 'owner',
      receivedAtMs: NOW,
      retainUntilMs,
      ...(pendingTarget ? { pendingTarget } : {}),
      envelope: listing(1, null),
    });
    const counts = await db.store.transaction(async (tx) => {
      await tx.putTombstone(held('a', alice.did, NOW + HOUR, true));
      await tx.putTombstone(held('b', bob.did, NOW + HOUR, true));
      await tx.putTombstone(held('expired', alice.did, NOW, true));
      await tx.putTombstone(held('applied', alice.did, NOW + HOUR));
      return tx.countPendingTombstones(alice.did, NOW);
    });
    await db.close();
    expect(counts).toEqual({ issuer: 1, tenant: 2 });
  });

  it('CTR-CAP-001:CAP-7 CTR-EVT-001:EVT-6 role, unsuspend and dead-letter replay are audited operator actions', async () => {
    const own = configFor('operator.sqlite');
    const clock = createFakeClock(NOW);
    await runAdminCommand(own, ['role', bob.did, 'moderator'], clock);
    await runAdminCommand(own, ['suspend', bob.did], clock);
    await runAdminCommand(own, ['unsuspend', bob.did], clock);

    const eventId = createUuidV7Generator({ now: () => clock.now() }).next();
    const storage = openSqliteStorage({ path: own.databasePath });
    unwrap(
      await storage.transaction((tx) => {
        tx.inbox.markDead(
          {
            consumer: 'test.consumer',
            now: clock.now(),
            envelope: {
              eventId,
              type: 'test.thing.happened',
              version: 1,
              tenantId: 'tenant:relay.example',
              aggregate: { type: 'thing', id: 'thing-1' },
              revision: 1,
              actor: { kind: 'system', id: 'test' },
              occurredAt: clock.iso(),
              correlationId: eventId,
              causationId: eventId,
              privacy: 'P0',
              payload: {},
              provenance: { origin: 'test', sig: null },
            },
          },
          5,
          'INTERNAL',
        );
        return ok(undefined);
      }),
    );
    await runAdminCommand(own, ['replay', 'test.consumer', eventId], clock);
    expect(await storage.read((tx) => tx.deadLetters.list('test.consumer'))).toEqual([]);
    await storage.close();
    await expect(runAdminCommand(own, ['replay', 'test.consumer', eventId], clock)).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const audited = JSON.stringify(await auditRows(own.databasePath));
    for (const capability of ['security.roleassignment.assign', 'relay.moderation.lift', 'platform.deadletter.replay']) {
      expect(audited).toContain(capability);
    }
    expect(audited).not.toContain(bob.did);
  });

  it('CTR-IOX-001:IOX-3 backs up encrypted, passes a restore drill and restores later writes from the WAL archive', async () => {
    const own = configFor('live/relay.sqlite', { backups: { directory: 'backups' } });
    const clock = createFakeClock(NOW);
    process.env['RELAY_BACKUP_KEY'] = 'ab'.repeat(32);
    try {
      const later = listing(1, null);
      const relay = await startRelay({ config: own, clock });
      try {
        await relay.runMaintenance();
        await outcomes(relay, [later], 'b-1');
        // The next archive is due five minutes after the last one.
        clock.advance(5 * 60_000);
        await relay.runMaintenance();
      } finally {
        await relay.close();
      }
      const directory = own.backupDirectory!;
      const records = readdirSync(directory)
        .filter((name) => name.endsWith('.json'))
        .map((name) => (JSON.parse(readFileSync(join(directory, name), 'utf8')) as { record: { id: string; kind: string; status: string } }).record);
      const full = records.find((r) => r.kind === 'full')!;
      expect(full.status).toBe('verified');
      expect(records.some((r) => r.kind === 'wal')).toBe(true);
      for (const name of readdirSync(directory)) expect(readFileSync(join(directory, name)).includes('Road bike')).toBe(false);

      await runAdminCommand(own, ['drill'], clock);
      const target = join(dir, 'restored.sqlite');
      await runAdminCommand(own, ['restore', full.id, target], clock);
      expect(storedRecord(later.cid, target)).toMatchObject({ status: 'accepted' });
      expect(readdirSync(join(dir, 'live')).filter((name) => name.startsWith('tmp-'))).toEqual([]);
      await expect(runAdminCommand(own, ['restore', full.id, target], clock)).rejects.toThrow('already exists');
      expect(existsSync(target)).toBe(true);
    } finally {
      delete process.env['RELAY_BACKUP_KEY'];
    }
  });

  it('CTR-FED-001:FED-9 drops foreign pendingTarget tombstones in SQLite when the real author record arrives, and rejects malformed batches cleanly', async () => {
    const own = configFor('foreign-tombstone.sqlite');
    const clock = createFakeClock(NOW);
    let relay = await startRelay({ config: own, clock });
    const a1 = listing(1, null, alice);
    const foreignStone = sign('classrup.federation.tombstone/v1', { target: a1.cid, reason: 'owner' }, 1, null, bob);
    try {
      expect(await outcomes(relay, [foreignStone], 'ft-1')).toMatchObject([
        { status: 'accepted', deletion: { pendingTarget: true } },
      ]);
      // Restart to confirm SQLite persistence before target arrives.
      await relay.close();
      relay = await startRelay({ config: own, clock });

      expect(await outcomes(relay, [a1], 'ft-2')).toMatchObject([{ status: 'accepted' }]);
      expect(storedRecord(a1.cid, own.databasePath)).toMatchObject({ status: 'accepted' });

      const db = new DatabaseSync(own.databasePath, { readOnly: true });
      const remaining = db.prepare('SELECT cid FROM inbox_tombstone WHERE cid = ?').get(foreignStone.cid);
      db.close();
      expect(remaining).toBeUndefined();

      // Empty batch and malformed signed JSON body return clean 422 without corrupting state.
      expect(await post(relay, signed([], 'ft-empty'))).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED' } });
      const badBody = '{bad-json';
      const badHeaders = unwrap(
        signRequest({ method: 'POST', targetUri: URI, body: badBody }, peer.sk, 'peer#k1', 'ft-bad', NOW, { profile: 'relay' }),
      );
      expect(await post(relay, { method: 'POST', body: badBody, headers: { ...badHeaders } })).toMatchObject({
        status: 422,
        body: { code: 'VALIDATION_FAILED' },
      });
    } finally {
      await relay.close();
    }
  });
});

describe('relay CAP-10 auth, per-user submit, outbox pull, and outbound peer push', () => {
  const toHex = (bytes: Uint8Array): string => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

  async function loginBearer(relay: RunningRelay, user: { sk: Uint8Array; did: string }) {
    const chRes = await fetch(url(relay, '/api/v1/auth/challenge'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ did: user.did }),
    });
    expect(chRes.status).toBe(200);
    const challenge = (await chRes.json()) as { did: string; nonce: string; payload: string; expiresAt: string };
    const sig = encodeBase64url(ed25519Sign(new TextEncoder().encode(challenge.payload), user.sk));
    const vRes = await fetch(url(relay, '/api/v1/auth/verify'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ did: user.did, nonce: challenge.nonce, signature: sig }),
    });
    return { challenge, sig, status: vRes.status, body: (await vRes.json()) as Record<string, unknown> };
  }

  it('CTR-CAP-001:CAP-10 issues single-use auth challenges, verifies strict Ed25519 signatures, refuses replay/suspended, and supports logout', async () => {
    const own = configFor('auth-session.sqlite');
    const clock = createFakeClock(NOW);
    const relay = await startRelay({ config: own, clock });
    try {
      // Challenge -> verify succeeds and issues bearer token.
      const login = await loginBearer(relay, alice);
      expect(login.status).toBe(200);
      const token = String(login.body['token']);
      expect(token.length).toBe(43);
      expect(login.body['did']).toBe(alice.did);

      // Single-use nonce: replaying the same challenge/signature fails 401.
      const replay = await fetch(url(relay, '/api/v1/auth/verify'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ did: alice.did, nonce: login.challenge.nonce, signature: login.sig }),
      });
      expect(replay.status).toBe(401);

      // Wrong key signature fails 401 and still burns the challenge.
      const ch2Res = await fetch(url(relay, '/api/v1/auth/challenge'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ did: alice.did }),
      });
      const ch2 = (await ch2Res.json()) as { nonce: string; payload: string };
      const wrongSig = encodeBase64url(ed25519Sign(new TextEncoder().encode(ch2.payload), bob.sk));
      const badVerify = await fetch(url(relay, '/api/v1/auth/verify'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ did: alice.did, nonce: ch2.nonce, signature: wrongSig }),
      });
      expect(badVerify.status).toBe(401);

      // Logout revokes the bearer token immediately.
      const logoutRes = await fetch(url(relay, '/api/v1/auth/logout'), {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(logoutRes.status).toBe(200);
      expect(await logoutRes.json()).toEqual({ revoked: true });

      // Revoked bearer token can no longer submit.
      const a1 = listing(1, null, alice);
      const afterLogout = await fetch(url(relay, '/api/v1/submit'), {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(a1),
      });
      expect(afterLogout.status).toBe(401);

      // Suspended account is refused during /api/v1/auth/verify with 403.
      await runAdminCommand(own, ['suspend', bob.did], clock);
      const bobLogin = await loginBearer(relay, bob);
      expect(bobLogin.status).toBe(403);
      expect(bobLogin.body['code']).toBe('FORBIDDEN');
    } finally {
      await relay.close();
    }
  });

  it('POST /api/v1/submit accepts Bearer and RFC 9421 device-key auth, enforces author ownership, evicts foreign pending tombstones, and serves GET /fed/v1/outbox', async () => {
    const own = configFor('submit-outbox.sqlite');
    const clock = createFakeClock(NOW);
    const relay = await startRelay({ config: own, clock });
    try {
      // Unauthenticated submit is refused with 401.
      const a1 = listing(1, null, alice);
      const unauth = await fetch(url(relay, '/api/v1/submit'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(a1),
      });
      expect(unauth.status).toBe(401);

      // Seed a foreign pending tombstone targeting a1.cid from bob via peer inbox.
      const foreignStone = sign('classrup.federation.tombstone/v1', { target: a1.cid, reason: 'owner' }, 1, null, bob);
      expect(await outcomes(relay, [foreignStone], 'so-ft-1')).toMatchObject([
        { status: 'accepted', deletion: { pendingTarget: true } },
      ]);

      // Alice logs in and submits a1 via Bearer token.
      const aliceLogin = await loginBearer(relay, alice);
      const aliceToken = String(aliceLogin.body['token']);
      const sub1Res = await fetch(url(relay, '/api/v1/submit'), {
        method: 'POST',
        headers: { authorization: `Bearer ${aliceToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(a1),
      });
      expect(sub1Res.status).toBe(200);
      const sub1 = (await sub1Res.json()) as Record<string, unknown>;
      expect(sub1).toMatchObject({
        cid: a1.cid,
        status: 'accepted',
        receipt: { relayId: own.tenantScope, cid: a1.cid },
      });
      expect(storedRecord(a1.cid, own.databasePath)).toMatchObject({ status: 'accepted' });

      // Foreign pending tombstone must have been dropped when a1 arrived.
      const checkDb = new DatabaseSync(own.databasePath, { readOnly: true });
      const droppedStone = checkDb.prepare('SELECT cid FROM inbox_tombstone WHERE cid = ?').get(foreignStone.cid);
      checkDb.close();
      expect(droppedStone).toBeUndefined();

      // Submitting another author's envelope returns 403 FEDERATION_AUTHOR_NOT_OWNED.
      const b1 = listing(2, foreignStone.cid, bob, { listingId: 'bob-listing-1' });
      const mismatchRes = await fetch(url(relay, '/api/v1/submit'), {
        method: 'POST',
        headers: { authorization: `Bearer ${aliceToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(b1),
      });
      expect(mismatchRes.status).toBe(403);
      expect((await mismatchRes.json()) as Record<string, unknown>).toMatchObject({ code: 'FEDERATION_AUTHOR_NOT_OWNED' });

      // Duplicate submission returns status 'duplicate'.
      const dupRes = await fetch(url(relay, '/api/v1/submit'), {
        method: 'POST',
        headers: { authorization: `Bearer ${aliceToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(a1),
      });
      expect(dupRes.status).toBe(200);
      expect((await dupRes.json()) as Record<string, unknown>).toMatchObject({ cid: a1.cid, status: 'duplicate' });

      // Bob submits b1 via RFC 9421 device-profile request signature (no session token needed).
      clock.advance(1000);
      const b1Body = JSON.stringify(b1);
      const devHeaders = unwrap(
        signRequest({ method: 'POST', targetUri: 'https://relay.example/api/v1/submit', body: b1Body }, bob.sk, bob.did, 'dev-nonce-1', clock.now(), {
          profile: 'device',
        }),
      );
      const sub2Res = await fetch(url(relay, '/api/v1/submit'), {
        method: 'POST',
        headers: { ...devHeaders, 'content-type': 'application/json' },
        body: b1Body,
      });
      expect(sub2Res.status).toBe(200);
      expect((await sub2Res.json()) as Record<string, unknown>).toMatchObject({ cid: b1.cid, status: 'accepted' });

      // GET /fed/v1/outbox paginates deterministically with limit=1 and cursor.
      const page1Res = await fetch(url(relay, '/fed/v1/outbox?limit=1'));
      expect(page1Res.status).toBe(200);
      const page1 = (await page1Res.json()) as { envelopes: { cid: string }[]; nextCursor?: string };
      expect(page1.envelopes.map((e) => e.cid)).toEqual([a1.cid]);
      expect(page1.nextCursor).toBeTruthy();

      const page2Res = await fetch(url(relay, `/fed/v1/outbox?limit=1&since=${encodeURIComponent(page1.nextCursor!)}`));
      expect(page2Res.status).toBe(200);
      const page2 = (await page2Res.json()) as { envelopes: { cid: string }[]; nextCursor?: string };
      expect(page2.envelopes.map((e) => e.cid)).toEqual([b1.cid]);

      // Author filter returns only alice's envelopes.
      const aliceOnlyRes = await fetch(url(relay, `/fed/v1/outbox?author=${encodeURIComponent(alice.did)}`));
      expect(aliceOnlyRes.status).toBe(200);
      const aliceOnly = (await aliceOnlyRes.json()) as { envelopes: { cid: string }[] };
      expect(aliceOnly.envelopes.map((e) => e.cid)).toEqual([a1.cid]);

      // Invalid cursor returns 422.
      expect((await fetch(url(relay, '/fed/v1/outbox?since=not-valid-base64!!!'))).status).toBe(422);

      // Alice tombstones a1: outbox excludes tombstoned a1 and includes the applied author tombstone instead.
      clock.advance(1000);
      const aStone = sign('classrup.federation.tombstone/v1', { target: a1.cid, reason: 'owner' }, 2, a1.cid, alice);
      const stoneRes = await fetch(url(relay, '/api/v1/submit'), {
        method: 'POST',
        headers: { authorization: `Bearer ${aliceToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(aStone),
      });
      expect(stoneRes.status).toBe(200);
      const afterStone = (await (await fetch(url(relay, `/fed/v1/outbox?author=${encodeURIComponent(alice.did)}`))).json()) as {
        envelopes: { cid: string }[];
      };
      expect(afterStone.envelopes.map((e) => e.cid)).toEqual([aStone.cid]);
    } finally {
      await relay.close();
    }
  });

  it('pushes submitted public envelopes from relayA to relayB via RFC 9421 signed outbound sync and skips non-opted-in listings', async () => {
    const relayAKey = keys(0x55);
    const clock = createFakeClock(NOW);

    // Start relayB on an ephemeral loopback port first, wait until we know its port to configure relayB's inboxUri?
    // Start relayB on a fixed ephemeral port discovered by binding a temporary server or reusing config with loopback URI:
    // Bind a loopback port for relayB by probing port 0 first, closing, or just starting relayB with a known unused port.
    // Even simpler: start relayB with an initial loopback port chosen by binding a transient net.Server on 127.0.0.1:0.
    const { createServer } = await import('node:net');
    const portB = await new Promise<number>((resolvePort, rejectPort) => {
      const srv = createServer();
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        const p = typeof addr === 'object' && addr ? addr.port : 0;
        srv.close((e) => (e ? rejectPort(e) : resolvePort(p)));
      });
      srv.on('error', rejectPort);
    });
    const relayBInboxUri = `http://127.0.0.1:${portB}/fed/v1/inbox`;

    const configB = parseRelayConfig(
      {
        listen: { host: '127.0.0.1', port: portB },
        inboxUri: relayBInboxUri,
        tenantScope: 'tenant:relay-b.example',
        databasePath: 'relay-b.sqlite',
        maintenanceIntervalSeconds: 3600,
        peers: [
          {
            keyId: 'relay-a#k1',
            relayId: 'relay-a',
            requestPublicKey: relayAKey.did,
            statementKeys: [relayAKey.did],
            quota: { windowSeconds: 3600, maxBatches: 100, maxEnvelopes: 1000 },
          },
        ],
      },
      dir,
    );

    const configA = parseRelayConfig(
      {
        listen: { host: '127.0.0.1', port: 0 },
        inboxUri: 'https://relay-a.example/fed/v1/inbox',
        tenantScope: 'tenant:relay-a.example',
        databasePath: 'relay-a.sqlite',
        maintenanceIntervalSeconds: 3600,
        signingKey: {
          keyId: 'relay-a#k1',
          privateKeyHex: toHex(relayAKey.sk),
        },
        peers: [
          {
            keyId: 'relay-b#k1',
            relayId: 'relay-b',
            requestPublicKey: peer.did,
            statementKeys: [peer.did],
            quota: { windowSeconds: 3600, maxBatches: 100, maxEnvelopes: 1000 },
            inboxUri: relayBInboxUri,
          },
        ],
      },
      dir,
    );

    const relayB = await startRelay({ config: configB, clock });
    const relayA = await startRelay({ config: configA, clock });
    try {
      const login = await loginBearer(relayA, alice);
      const token = String(login.body['token']);

      // Submit an opted-in public listing -> queued for relay-b.
      const optedIn = listing(1, null, alice, { listingId: 'pub-1', federationOptIn: true });
      const res1 = await fetch(url(relayA, '/api/v1/submit'), {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(optedIn),
      });
      expect(res1.status).toBe(200);
      expect((await res1.json()) as Record<string, unknown>).toMatchObject({ cid: optedIn.cid, status: 'accepted', queuedForPeers: 1 });

      // Submit a local-only listing (federationOptIn: false) -> accepted locally, NOT queued for peers.
      const localOnly = listing(2, optedIn.cid, alice, { listingId: 'local-1', federationOptIn: false });
      const res2 = await fetch(url(relayA, '/api/v1/submit'), {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(localOnly),
      });
      expect(res2.status).toBe(200);
      expect((await res2.json()) as Record<string, unknown>).toMatchObject({ cid: localOnly.cid, status: 'accepted', queuedForPeers: 0 });

      // Trigger outbound sync on relayA -> delivers optedIn to relayB over live HTTP with RFC 9421 signature.
      const syncSummary = await relayA.syncOutboundPeers();
      expect(syncSummary).toEqual({
        peersAttempted: 1,
        batchesSent: 1,
        delivered: 1,
        retried: 0,
        failed: 0,
        skipped: 0,
      });

      // Verify relayB stored optedIn and did NOT receive localOnly.
      expect(storedRecord(optedIn.cid, configB.databasePath)).toMatchObject({ status: 'accepted', cid: optedIn.cid });
      expect(storedRecord(localOnly.cid, configB.databasePath)).toBeUndefined();

      // Verify relayA's public outbox pull also excludes localOnly and includes optedIn.
      const outboxRes = await fetch(url(relayA, '/fed/v1/outbox'));
      expect(outboxRes.status).toBe(200);
      const outboxPage = (await outboxRes.json()) as { envelopes: { cid: string }[] };
      expect(outboxPage.envelopes.map((e) => e.cid)).toEqual([optedIn.cid]);

      // Second sync pass is a no-op since the queue is drained.
      expect(await relayA.syncOutboundPeers()).toEqual({
        peersAttempted: 1,
        batchesSent: 0,
        delivered: 0,
        retried: 0,
        failed: 0,
        skipped: 0,
      });
    } finally {
      await relayA.close();
      await relayB.close();
    }
  });
});
