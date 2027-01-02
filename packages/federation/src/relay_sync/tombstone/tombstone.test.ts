import { describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '@classrup/kernel';
import { didFromPublicKey, ed25519GetPublicKey, ed25519Sign, encodeBase64url, type StatementSigner } from '@classrup/security';
import { signEnvelope, strictCanonicalJson, type Envelope, type VerifiedEnvelope } from '../../envelope.ts';
import {
  RELAY_TOMBSTONE_RETENTION_MS,
  RELAY_TOMBSTONE_TYPE,
  checkRelayResurrection,
  ingestRelayTombstone,
  listingRefFromEnvelope,
  pruneExpiredTombstones,
  type RelayContentPort,
  type RelayTombstoneRecord,
  type RelayTombstoneStorePort,
  type RelayTombstoneTarget,
} from './index.ts';

const DAY_MS = 86_400_000;
const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const LISTING_ID = '0192f1c0-0000-7000-8000-000000000001';
const OTHER_LISTING_ID = '0192f1c0-0000-7000-8000-000000000002';

function signerFor(seedByte: number): StatementSigner & { readonly did: string } {
  const seed = new Uint8Array(32).fill(seedByte);
  const did = didFromPublicKey(ed25519GetPublicKey(seed));
  return { principal: did, did, sign: async (bytes) => ed25519Sign(bytes, seed), lock: () => undefined };
}

const ALICE = signerFor(0x11);
const MALLORY = signerFor(0x66);

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

async function listing(
  signer = ALICE,
  options: { listingId?: string; seq?: number; prev?: string | null; at?: number; title?: string } = {},
): Promise<VerifiedEnvelope> {
  const listingId = options.listingId ?? LISTING_ID;
  return signEnvelope(signer, {
    type: 'classrup.bazaar.listing/v1',
    createdAt: iso(options.at ?? T0),
    seq: options.seq ?? 1,
    prev: options.prev ?? null,
    payload: { listingId, ownerId: signer.did, title: options.title ?? 'Road bike' },
  });
}

async function tombstone(
  signer: StatementSigner & { readonly did: string },
  target: VerifiedEnvelope,
  options: { ownerId?: string; listingId?: string; at?: number; reason?: string; seq?: number } = {},
): Promise<VerifiedEnvelope> {
  return signEnvelope(signer, {
    type: RELAY_TOMBSTONE_TYPE,
    createdAt: iso(options.at ?? T0 + 1000),
    seq: options.seq ?? target.seq + 1,
    prev: target.cid,
    payload: {
      target: target.cid,
      reason: options.reason ?? 'owner',
      listingId: options.listingId ?? LISTING_ID,
      ownerId: options.ownerId ?? signer.did,
      revision: (options.seq ?? target.seq + 1),
    },
  });
}

interface MemoryRelay {
  readonly store: RelayTombstoneStorePort;
  readonly content: RelayContentPort;
  readonly records: Map<string, RelayTombstoneRecord>;
  readonly held: Map<string, RelayTombstoneTarget>;
  readonly purged: string[];
  clock: { now(): number };
  setNow(ms: number): void;
}

function memoryRelay(initial: readonly VerifiedEnvelope[] = [], startMs = T0 + 2000): MemoryRelay {
  let nowMs = startMs;
  const records = new Map<string, RelayTombstoneRecord>();
  const held = new Map<string, RelayTombstoneTarget>();
  const purged: string[] = [];
  for (const env of initial) {
    const p = env.payload as { listingId: string };
    held.set(env.cid, { cid: env.cid, author: env.author, listingId: p.listingId });
  }
  const store: RelayTombstoneStorePort = {
    insertIfAbsent: async (record) => {
      const existing = records.get(record.tombstoneCid);
      if (existing) return { inserted: false, record: existing };
      records.set(record.tombstoneCid, record);
      return { inserted: true, record };
    },
    find: async ({ targetCid, listingId }) =>
      [...records.values()].filter((r) => r.targetCid === targetCid || (listingId !== undefined && r.listingId === listingId)),
    listExpired: async (atMs, limit) => [...records.values()].filter((r) => r.retainUntilMs <= atMs).slice(0, limit),
    delete: async (cid) => {
      records.delete(cid);
    },
  };
  const content: RelayContentPort = {
    findTargets: async ({ targetCid, listingId }) =>
      [...held.values()].filter((t) => t.cid === targetCid || t.listingId === listingId),
    purge: async (cids) => {
      for (const cid of cids) {
        held.delete(cid);
        purged.push(cid);
      }
    },
  };
  return {
    store,
    content,
    records,
    held,
    purged,
    clock: { now: () => nowMs },
    setNow: (ms) => {
      nowMs = ms;
    },
  };
}

const deps = (r: MemoryRelay) => ({ store: r.store, content: r.content, clock: r.clock });

describe('relay tombstone ingest: PRV-6 relays honour signed tombstones', () => {
  it('PRV-6 applies an author-signed tombstone: purges the held listing and retains the tombstone for 180 days', async () => {
    const original = await listing();
    const relay = memoryRelay([original]);
    const stone = await tombstone(ALICE, original);

    const outcome = await ingestRelayTombstone(stone, deps(relay));
    expect(outcome).toMatchObject({
      kind: 'applied',
      tombstoneCid: stone.cid,
      targetCid: original.cid,
      purged: true,
      retainUntilMs: T0 + 2000 + 180 * DAY_MS,
    });
    expect(RELAY_TOMBSTONE_RETENTION_MS).toBe(180 * DAY_MS);
    expect(relay.purged).toEqual([original.cid]);
    expect(relay.held.has(original.cid)).toBe(false);
    const stored = relay.records.get(stone.cid);
    expect(stored).toMatchObject({ status: 'applied', author: ALICE.did, listingId: LISTING_ID, seq: 2, targetCid: original.cid });
    expect(stored?.envelope.cid).toBe(stone.cid);
  });

  it('PRV-6 purges every held revision of the listing by the same author, not just the target cid', async () => {
    const v1 = await listing(ALICE, { title: 'v1' });
    const v2 = await listing(ALICE, { seq: 2, prev: v1.cid, title: 'v2', at: T0 + 500 });
    const relay = memoryRelay([v1, v2]);
    const stone = await tombstone(ALICE, v2);
    const outcome = await ingestRelayTombstone(stone, deps(relay));
    expect(outcome.kind).toBe('applied');
    expect([...relay.purged].sort()).toEqual([v1.cid, v2.cid].sort());
  });

  it('PRV-6 is idempotent: replaying the same tombstone is a duplicate, stores one record and never extends retention', async () => {
    const original = await listing();
    const relay = memoryRelay([original]);
    const stone = await tombstone(ALICE, original);
    const first = await ingestRelayTombstone(stone, deps(relay));
    relay.setNow(T0 + 40 * DAY_MS);
    const replay = await ingestRelayTombstone(stone, deps(relay));
    const replayAgain = await ingestRelayTombstone(JSON.parse(JSON.stringify(stone)), deps(relay));

    expect(first.kind).toBe('applied');
    expect(replay).toMatchObject({ kind: 'duplicate', tombstoneCid: stone.cid, retainUntilMs: T0 + 2000 + 180 * DAY_MS });
    expect(replayAgain.kind).toBe('duplicate');
    expect(relay.records.size).toBe(1);
    expect(relay.records.get(stone.cid)?.retainUntilMs).toBe(T0 + 2000 + 180 * DAY_MS);
  });

  it('PRV-6 refuses a forged or tampered tombstone signature and writes and purges nothing', async () => {
    const original = await listing();
    const relay = memoryRelay([original]);
    const stone = await tombstone(ALICE, original);

    const flipped = { ...stone, sig: `${stone.sig.slice(0, 10)}${stone.sig[10] === 'A' ? 'B' : 'A'}${stone.sig.slice(11)}` };
    expect(await ingestRelayTombstone(flipped, deps(relay))).toMatchObject({ kind: 'refused', reason: 'invalid_signature' });

    const swappedAuthor = { ...stone, author: MALLORY.did };
    expect((await ingestRelayTombstone(swappedAuthor, deps(relay))).kind).toBe('refused');

    expect(await ingestRelayTombstone('{"not":"an envelope"}', deps(relay))).toMatchObject({ kind: 'refused', reason: 'invalid_envelope' });
    expect(await ingestRelayTombstone(null, deps(relay))).toMatchObject({ kind: 'refused', reason: 'invalid_envelope' });

    expect(relay.records.size).toBe(0);
    expect(relay.purged).toEqual([]);
    expect(relay.held.has(original.cid)).toBe(true);
  });

  it('PRV-6 uses strict Ed25519 verification: a small-order identity-key forgery is refused', async () => {
    const identityPoint = new Uint8Array(32);
    identityPoint[0] = 0x01;
    const forgedDid = didFromPublicKey(identityPoint);
    const original = await listing();
    const body = {
      v: 1,
      author: forgedDid,
      type: RELAY_TOMBSTONE_TYPE,
      createdAt: iso(T0 + 1000),
      seq: 2,
      prev: original.cid,
      payload: { target: original.cid, reason: 'owner', listingId: LISTING_ID, ownerId: forgedDid, revision: 2 },
      ext: {},
    };
    const cid = `sha256-${await sha256Hex(strictCanonicalJson(body))}`;
    const forgedSig = new Uint8Array(64);
    forgedSig[0] = 0x01; // R = identity, S = 0: accepted by lax engines, rejected by RFC 8032 strict verify
    const forged = { ...body, cid, sig: encodeBase64url(forgedSig) } satisfies Record<string, unknown>;
    const relay = memoryRelay([original]);
    const outcome = await ingestRelayTombstone(forged, deps(relay));
    expect(outcome).toEqual({ kind: 'refused', reason: 'invalid_signature' });
    expect(relay.records.size).toBe(0);
    expect(relay.purged).toEqual([]);
  });

  it('PRV-6 refuses a tombstone from a non-author: signer is not the original listing author', async () => {
    const original = await listing(ALICE);
    const relay = memoryRelay([original]);

    // Mallory signs honestly as herself and claims ownership of Alice's listing.
    const selfOwned = await tombstone(MALLORY, original);
    expect(await ingestRelayTombstone(selfOwned, deps(relay))).toMatchObject({
      kind: 'refused',
      reason: 'target_author_mismatch',
    });

    // Mallory signs but names Alice as owner in the payload.
    const spoofedOwner = await tombstone(MALLORY, original, { ownerId: ALICE.did });
    expect(await ingestRelayTombstone(spoofedOwner, deps(relay))).toMatchObject({ kind: 'refused', reason: 'owner_mismatch' });

    expect(relay.records.size).toBe(0);
    expect(relay.purged).toEqual([]);
    expect(relay.held.has(original.cid)).toBe(true);
  });

  it('PRV-6 refuses a tombstone whose payload listing id does not match the held target', async () => {
    const original = await listing(ALICE);
    const relay = memoryRelay([original]);
    const lying = await tombstone(ALICE, original, { listingId: OTHER_LISTING_ID });
    expect(await ingestRelayTombstone(lying, deps(relay))).toMatchObject({ kind: 'refused', reason: 'target_listing_mismatch' });
    expect(relay.purged).toEqual([]);
  });

  it('PRV-6 refuses a non-tombstone statement type and a malformed tombstone payload', async () => {
    const original = await listing();
    const relay = memoryRelay([original]);
    expect(await ingestRelayTombstone(original, deps(relay))).toMatchObject({ kind: 'refused', reason: 'wrong_type' });

    const badPayload = await signEnvelope(ALICE, {
      type: RELAY_TOMBSTONE_TYPE,
      createdAt: iso(T0 + 1000),
      seq: 2,
      prev: original.cid,
      payload: { target: original.cid, reason: 'because', listingId: LISTING_ID, ownerId: ALICE.did, revision: 2 },
    });
    expect(await ingestRelayTombstone(badPayload, deps(relay))).toMatchObject({ kind: 'refused', reason: 'invalid_payload' });
    expect(relay.records.size).toBe(0);
  });

  it('PRV-6 refuses a tombstone dated beyond the allowed clock skew of the injected clock', async () => {
    const original = await listing();
    const relay = memoryRelay([original]);
    const future = await tombstone(ALICE, original, { at: T0 + 2000 + 10 * 60_000 });
    expect(await ingestRelayTombstone(future, deps(relay))).toMatchObject({ kind: 'refused', reason: 'invalid_envelope' });
    expect(relay.records.size).toBe(0);
  });

  it('PRV-6 refuses resurrection: the original listing replayed after its tombstone is refused', async () => {
    const original = await listing();
    const relay = memoryRelay([original]);
    await ingestRelayTombstone(await tombstone(ALICE, original), deps(relay));

    const verdict = await checkRelayResurrection(listingRefFromEnvelope(original), deps(relay));
    expect(verdict).toMatchObject({ kind: 'refuse', reason: 'tombstoned' });

    // Re-signed older-position copy of the same listing by the same author (different cid, seq at or before tombstone).
    const recopy = await listing(ALICE, { at: T0 + 5000, title: 'Road bike (copy)' });
    expect(recopy.cid).not.toBe(original.cid);
    expect(await checkRelayResurrection(listingRefFromEnvelope(recopy), deps(relay))).toMatchObject({
      kind: 'refuse',
      reason: 'tombstoned',
    });
  });

  it('PRV-6 allows only a genuine later chain position by the author after a tombstone, and unrelated listings', async () => {
    const original = await listing();
    const relay = memoryRelay([original]);
    const stone = await tombstone(ALICE, original);
    await ingestRelayTombstone(stone, deps(relay));

    const republished = await listing(ALICE, { seq: 3, prev: stone.cid, at: T0 + 9000, title: 'Road bike (republished)' });
    expect(await checkRelayResurrection(listingRefFromEnvelope(republished), deps(relay))).toEqual({ kind: 'allow' });

    const unrelated = await listing(ALICE, { listingId: OTHER_LISTING_ID });
    expect(await checkRelayResurrection(listingRefFromEnvelope(unrelated), deps(relay))).toEqual({ kind: 'allow' });
  });

  it('PRV-6 holds a tombstone that arrives before its target and refuses the late copy by the same author', async () => {
    const original = await listing();
    const relay = memoryRelay([]); // relay has not seen the listing yet
    const stone = await tombstone(ALICE, original);

    const outcome = await ingestRelayTombstone(stone, deps(relay));
    expect(outcome).toMatchObject({ kind: 'pending_target', targetCid: original.cid, purged: false });
    expect(relay.records.get(stone.cid)?.status).toBe('pending_target');

    expect(await checkRelayResurrection(listingRefFromEnvelope(original), deps(relay))).toMatchObject({
      kind: 'refuse',
      reason: 'tombstoned',
    });
  });

  it('PRV-6 does not let a non-author tombstone that arrives early block the real author listing', async () => {
    const original = await listing(ALICE);
    const relay = memoryRelay([]);
    const early = await tombstone(MALLORY, original);

    expect((await ingestRelayTombstone(early, deps(relay))).kind).toBe('pending_target');
    expect(await checkRelayResurrection(listingRefFromEnvelope(original), deps(relay))).toEqual({ kind: 'allow' });

    // Once the real listing is held, replaying the early forged tombstone is refused outright.
    relay.held.set(original.cid, { cid: original.cid, author: ALICE.did, listingId: LISTING_ID });
    expect(await ingestRelayTombstone(early, deps(relay))).toMatchObject({ kind: 'refused', reason: 'target_author_mismatch' });
    expect(relay.purged).toEqual([]);
  });

  it('PRV-6 keeps the tombstone blocking for 180 days, then lets it expire and be pruned', async () => {
    const original = await listing();
    const relay = memoryRelay([original]);
    const outcome = await ingestRelayTombstone(await tombstone(ALICE, original), deps(relay));
    const retainUntil = (outcome as { retainUntilMs: number }).retainUntilMs;
    const ref = listingRefFromEnvelope(original);

    relay.setNow(retainUntil - 1);
    expect((await checkRelayResurrection(ref, deps(relay))).kind).toBe('refuse');
    expect(await pruneExpiredTombstones(deps(relay))).toEqual({ pruned: 0, failed: 0 });
    expect(relay.records.size).toBe(1);

    relay.setNow(retainUntil);
    expect(await checkRelayResurrection(ref, deps(relay))).toEqual({ kind: 'allow' });
    expect(await pruneExpiredTombstones(deps(relay))).toEqual({ pruned: 1, failed: 0 });
    expect(relay.records.size).toBe(0);
  });

  it('PRV-6 prunes in bounded batches and counts delete failures without throwing', async () => {
    const relay = memoryRelay();
    const originals = await Promise.all([1, 2, 3].map((n) => listing(ALICE, { listingId: `0192f1c0-0000-7000-8000-00000000010${n}` })));
    for (const o of originals) {
      const p = o.payload as { listingId: string };
      await ingestRelayTombstone(await tombstone(ALICE, o, { listingId: p.listingId }), deps(relay));
    }
    expect(relay.records.size).toBe(3);
    relay.setNow(T0 + 2000 + 181 * DAY_MS);
    expect(await pruneExpiredTombstones(deps(relay), { limit: 2 })).toEqual({ pruned: 2, failed: 0 });
    expect(relay.records.size).toBe(1);

    const failing = { ...relay.store, delete: async () => Promise.reject(new Error('disk')) };
    expect(await pruneExpiredTombstones({ ...deps(relay), store: failing })).toEqual({ pruned: 0, failed: 1 });
    const brokenList = { ...relay.store, listExpired: async () => Promise.reject(new Error('disk')) };
    expect(await pruneExpiredTombstones({ ...deps(relay), store: brokenList })).toEqual({ pruned: 0, failed: 0, listFailed: true });
  });

  it('PRV-6 fails closed: the resurrection check refuses when the tombstone store cannot be read', async () => {
    const original = await listing();
    const relay = memoryRelay([original]);
    const broken: RelayTombstoneStorePort = { ...relay.store, find: async () => Promise.reject(new Error('db down')) };
    expect(await checkRelayResurrection(listingRefFromEnvelope(original), { store: broken, clock: relay.clock })).toEqual({
      kind: 'refuse',
      reason: 'tombstone_check_failed',
    });
    const throwingSync: RelayTombstoneStorePort = {
      ...relay.store,
      find: () => {
        throw new Error('sync boom');
      },
    };
    expect((await checkRelayResurrection(listingRefFromEnvelope(original), { store: throwingSync, clock: relay.clock })).kind).toBe(
      'refuse',
    );
  });

  it('PRV-6 refuses retryably and writes nothing when the store or content port fails during ingest', async () => {
    const original = await listing();
    const stone = await tombstone(ALICE, original);

    const relayA = memoryRelay([original]);
    const brokenContent: RelayContentPort = { ...relayA.content, findTargets: async () => Promise.reject(new Error('down')) };
    expect(await ingestRelayTombstone(stone, { ...deps(relayA), content: brokenContent })).toMatchObject({
      kind: 'refused',
      reason: 'store_error',
      retryable: true,
    });
    expect(relayA.records.size).toBe(0);

    const relayB = memoryRelay([original]);
    const brokenStore: RelayTombstoneStorePort = { ...relayB.store, insertIfAbsent: async () => Promise.reject(new Error('down')) };
    expect(await ingestRelayTombstone(stone, { ...deps(relayB), store: brokenStore })).toMatchObject({
      kind: 'refused',
      reason: 'store_error',
      retryable: true,
    });
    expect(relayB.purged).toEqual([]);
  });

  it('PRV-6 records the tombstone before purging, so a purge failure still blocks resurrection and a replay retries the purge', async () => {
    const original = await listing();
    const relay = memoryRelay([original]);
    const stone = await tombstone(ALICE, original);

    let failPurge = true;
    const flaky: RelayContentPort = {
      ...relay.content,
      purge: async (cids) => {
        if (failPurge) throw new Error('purge failed');
        await relay.content.purge(cids);
      },
    };
    const first = await ingestRelayTombstone(stone, { ...deps(relay), content: flaky });
    expect(first).toMatchObject({ kind: 'applied', purged: false });
    expect(relay.held.has(original.cid)).toBe(true);
    expect((await checkRelayResurrection(listingRefFromEnvelope(original), deps(relay))).kind).toBe('refuse');

    failPurge = false;
    const retry = await ingestRelayTombstone(stone, { ...deps(relay), content: flaky });
    expect(retry).toMatchObject({ kind: 'duplicate', purged: true });
    expect(relay.held.has(original.cid)).toBe(false);
  });

  it('PRV-6 builds a ref without listing id for statements that carry none and still blocks by cid', async () => {
    const original = await listing();
    const noListing = await signEnvelope(ALICE, {
      type: 'classrup.bazaar.listing/v1',
      createdAt: iso(T0),
      seq: 1,
      prev: null,
      payload: { title: 'no id' },
    });
    expect(listingRefFromEnvelope(noListing as Envelope)).toEqual({ cid: noListing.cid, author: ALICE.did, seq: 1 });
    const relay = memoryRelay([original]);
    await ingestRelayTombstone(await tombstone(ALICE, original), deps(relay));
    expect(await checkRelayResurrection(listingRefFromEnvelope(noListing), deps(relay))).toEqual({ kind: 'allow' });
    expect((await checkRelayResurrection({ cid: original.cid, author: ALICE.did, seq: 1 }, deps(relay))).kind).toBe('refuse');
  });

  it('PRV-6 reads time only from the injected clock and never from the wall clock', async () => {
    const original = await listing();
    const relay = memoryRelay([original]);
    const stone = await tombstone(ALICE, original);
    const now = vi.fn(() => T0 + 2000);
    const spy = vi.spyOn(Date, 'now');
    try {
      await ingestRelayTombstone(stone, { ...deps(relay), clock: { now } });
      await checkRelayResurrection(listingRefFromEnvelope(original), { store: relay.store, clock: { now } });
      await pruneExpiredTombstones({ ...deps(relay), clock: { now } });
      expect(now).toHaveBeenCalled();
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('DIV-06 rejects a tombstone payload whose ownerId is prefix-only and not a decodable Ed25519 did:key', async () => {
    const original = await listing();
    const relay = memoryRelay([original]);
    const badStone = await tombstone(ALICE, original, { ownerId: 'did:key:not-decodable-placeholder' });
    const outcome = await ingestRelayTombstone(badStone, deps(relay));
    expect(outcome).toEqual({ kind: 'refused', reason: 'invalid_payload' });
    expect(relay.records.size).toBe(0);
    expect(relay.held.has(original.cid)).toBe(true);
  });
});
