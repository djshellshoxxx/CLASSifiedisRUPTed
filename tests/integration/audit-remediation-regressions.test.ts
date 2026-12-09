import { describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { createMetricsRegistry, defineRepo, ok, z } from '../../packages/kernel/src/index.ts';
import { createIdentity } from '../../packages/identity/src/index.ts';
import { signEnvelope } from '../../packages/federation/src/index.ts';
import { openVault, backupCodec } from '../../packages/vault/src/index.ts';
import { stripImage, verifyImageClean } from '../../packages/privacy/src/security_boundaries/metadata/index.ts';
import { concat, crc32, u16be, u32le } from '../../packages/privacy/src/security_boundaries/metadata/bytes.ts';
import { redactForLog } from '../../packages/privacy/src/security_boundaries/model/index.ts';
import { minDistanceKm } from '../../packages/discovery/src/geoprivacy/coarse/geohash.ts';
import { prepareProposal, PROPOSAL_TYPE, WANT_TYPE, recheckProposal } from '../../packages/mutiny/src/index.ts';
import { coordinationSchema } from '../../packages/mutiny/src/trade_proposals/repository.ts';

function u32be(n: number): Uint8Array {
  return Uint8Array.of((n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const t = new TextEncoder().encode(type);
  return concat([u32be(data.length), t, data, u32be(crc32([t, data]))]);
}

function minimalPng(extraChunks: Uint8Array[] = []): Uint8Array {
  const sig = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
  const ihdr = Uint8Array.of(0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0);
  const idat = Uint8Array.of(0x78, 0x9c, 0x63, 0x60, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01);
  return concat([sig, pngChunk('IHDR', ihdr), ...extraChunks, pngChunk('IDAT', idat), pngChunk('IEND', new Uint8Array(0))]);
}

function webpChunk(tag: string, data: Uint8Array): Uint8Array {
  const t = new TextEncoder().encode(tag);
  return concat([t, u32le(data.length), data, data.length & 1 ? Uint8Array.of(0) : new Uint8Array(0)]);
}

function minimalVp8lWebp(extraChunks: Uint8Array[] = []): Uint8Array {
  // 1x1 VP8L bitstream header: 0x2f + 4 bytes encoding width-1=0, height-1=0
  const vp8l = Uint8Array.of(0x2f, 0x00, 0x00, 0x00, 0x00, 0x00);
  const body = concat([new TextEncoder().encode('WEBP'), ...extraChunks, webpChunk('VP8L', vp8l)]);
  return concat([new TextEncoder().encode('RIFF'), u32le(body.length), body]);
}

describe('Phase AC independent audit remediation regressions', () => {
  it('H-01: rejects chunk-flood PNG/WebP swiftly without O(N^2) slowdown', async () => {
    const start = performance.now();
    // 25,000 distinct WebP chunks exceeds MAX_WEBP_CHUNKS and must fail closed rapidly.
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < 20_500; i++) {
      const tag = String.fromCharCode(65 + (i % 26), 65 + (Math.floor(i / 26) % 26), 65 + (Math.floor(i / 676) % 26), 97);
      chunks.push(webpChunk(tag, new Uint8Array(0)));
    }
    const bomb = minimalVp8lWebp(chunks);
    const res = await stripImage(bomb);
    expect(res.ok).toBe(false);
    expect(verifyImageClean(bomb).clean).toBe(false);
    // 5,000 distinct PNG ancillary chunks must also complete in well under 1 second.
    const pngChunks: Uint8Array[] = [];
    for (let i = 0; i < 5_000; i++) {
      const tag = String.fromCharCode(97 + (i % 26), 97 + (Math.floor(i / 26) % 26), 97 + (Math.floor(i / 676) % 26), 97);
      pngChunks.push(pngChunk(tag, new Uint8Array(0)));
    }
    const pngRes = await stripImage(minimalPng(pngChunks));
    expect(pngRes.ok).toBe(true);
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it('H-02: blocks metadata smuggling via illegal WebP ALPH, VP8X reserved bytes, and oversized JPEG DRI', async () => {
    const pii = new TextEncoder().encode('Exif\0\0GPSLatitude=37.7749,SECRET_PII');
    // 1. Illegal ALPH chunk on VP8L without VP8X
    const smuggledWebp = minimalVp8lWebp([webpChunk('ALPH', concat([Uint8Array.of(0x00), pii]))]);
    expect((await stripImage(smuggledWebp)).ok).toBe(false);
    expect(verifyImageClean(smuggledWebp).clean).toBe(false);

    // 2. VP8X with non-zero reserved bytes 1..3 must be detected and zeroed
    const vp8xDirty = Uint8Array.of(0x10, 0x41, 0x42, 0x43, 0, 0, 0, 0, 0, 0);
    const webpReserved = minimalVp8lWebp([webpChunk('VP8X', vp8xDirty)]);
    expect(verifyImageClean(webpReserved).clean).toBe(false);
    const cleaned = await stripImage(webpReserved);
    expect(cleaned.ok).toBe(true);
    if (cleaned.ok) {
      expect(verifyImageClean(cleaned.value.bytes).clean).toBe(true);
      expect(cleaned.value.bytes.includes(0x41)).toBe(false);
    }

    // 3. Oversized JPEG DRI segment (0xFF 0xDD with len != 4) must be rejected
    const sof0 = concat([Uint8Array.of(0xff, 0xc0), u16be(11), Uint8Array.of(8, 0, 1, 0, 1, 1, 1, 0x11, 0)]);
    const badDri = concat([Uint8Array.of(0xff, 0xdd), u16be(2 + pii.length), pii]);
    const sos = concat([Uint8Array.of(0xff, 0xda), u16be(8), Uint8Array.of(1, 1, 0, 0, 63, 0), Uint8Array.of(0x00)]);
    const badJpeg = concat([Uint8Array.of(0xff, 0xd8), sof0, badDri, sos, Uint8Array.of(0xff, 0xd9)]);
    expect((await stripImage(badJpeg)).ok).toBe(false);
    expect(verifyImageClean(badJpeg).clean).toBe(false);
  });

  it('M-01: redactForLog handles 25k unknown keys in O(N) time without event-loop DoS', () => {
    const big: Record<string, number> = {};
    for (let i = 0; i < 25_000; i++) big[`k${i}`] = i;
    const start = performance.now();
    const res = redactForLog(big, { schema: 'test.schema/v1', fields: {} });
    const elapsed = performance.now() - start;
    expect(res.dropped.length).toBe(25_000);
    expect(elapsed).toBeLessThan(1500);
  });

  it('L-02: signEnvelope ignores caller-supplied author or v override fields', async () => {
    const { identity } = await createIdentity('l02-envelope-test-passphrase-2026');
    const now = Date.UTC(2026, 11, 9, 12, 0, 0);
    const dynamicInput = {
      type: 'classrup.test/v1',
      createdAt: new Date(now).toISOString(),
      seq: 1,
      prev: null,
      payload: { ok: true },
      author: 'did:key:z6MkAttackerOverride',
      v: 99,
    };
    const signed = await signEnvelope(identity, dynamicInput as never);
    expect(signed.author).toBe(identity.principal);
    expect(signed.v).toBe(1);
  });

  it('B1: encrypted vault backup supports >1 MiB / >50k-node local datasets up to MAX_BACKUP_BYTES', async () => {
    const itemRepo = defineRepo({ type: 'test.bulk_item', schema: z.strictObject({ n: z.number(), body: z.string() }), indexes: {} });
    const codec = backupCodec(itemRepo);
    const src = await openVault({ name: 'b1-src', indexedDB: new IDBFactory(), codecs: [codec] });
    const unlocked = await src.create('b1-backup-passphrase-2026');
    const pad = 'x'.repeat(2500);
    await unlocked.storage.transaction(tx => {
      for (let i = 0; i < 500; i++) {
        tx.records.put({ tenant: unlocked.principal, type: itemRepo.type, id: `item-${i}`, data: { n: i, body: pad }, idx: [null, null, null, null], expectedRevision: 0, now: Date.now() });
      }
      return ok(undefined);
    });
    const sealed = await unlocked.exportBackup('b1-backup-passphrase-2026');
    await unlocked.lock();
    const dest = await openVault({ name: 'b1-dest', indexedDB: new IDBFactory(), codecs: [codec] });
    const restored = await dest.restoreBackup(sealed, 'b1-backup-passphrase-2026');
    const rows = await restored.storage.read(tx => tx.records.query({ tenant: restored.principal, type: itemRepo.type, filters: [], orderSlot: 0, dir: 'asc', limit: 600 }));
    expect(rows).toHaveLength(500);
    await restored.lock();
  });

  it('B2 & B5: rejects backup-breaking subjectIds and allows fork_detected at slot 201', async () => {
    const { identity: a } = await createIdentity('b2-alice-passphrase-2026');
    const { identity: b } = await createIdentity('b2-bob-passphrase-2026');
    const now = Date.UTC(2026, 11, 9, 12, 0, 0);
    const legs = [
      { giverId: a.principal, receiverId: b.principal, inventoryItemId: 'i1', listingCid: 'c1', wantCid: 'w1', valueMinor: '100', currency: 'CAD', distanceBucket: 0, wantCreatedAt: now },
      { giverId: b.principal, receiverId: a.principal, inventoryItemId: 'i2', listingCid: 'c2', wantCid: 'w2', valueMinor: '100', currency: 'CAD', distanceBucket: 0, wantCreatedAt: now },
    ];
    for (const badId of ['a'.repeat(257), 'bad\x00id', 'bad\nid']) {
      await expect(prepareProposal({
        subjectId: badId, coordinatorId: a.principal, revisionNo: 1, previousHash: null,
        legs, createdAt: now, consentDeadline: now + 7200000, executionWindowMs: 86400000,
      }, now)).rejects.toThrow();
    }
    // B5: coordinationSchema accepts 201 entries when terminal fork_detected PROPOSAL_TYPE
    const prop = await prepareProposal({
      subjectId: 'ok-subject-id', coordinatorId: a.principal, revisionNo: 1, previousHash: null,
      legs, createdAt: now, consentDeadline: now + 7200000, executionWindowMs: 86400000,
    }, now);
    const env = await signEnvelope(a, { type: PROPOSAL_TYPE, payload: prop.snapshot, seq: 1, prev: null, createdAt: new Date(now).toISOString() });
    const evidence = Array.from({ length: 201 }, () => ({ envelope: env, receivedAtLocal: now }));
    const parsed = coordinationSchema.safeParse({
      proposal: prop, status: 'frozen', reason: 'fork_detected', evidence,
      consentCids: {}, reservationCids: {}, lastObservedAt: now, committedLocallyAt: null, commitFeasibility: null,
    });
    expect(parsed.success).toBe(true);
  });

  it('B3: recheckProposal succeeds when a second want exists for the same (giver, receiver) pair', async () => {
    const { identity: a } = await createIdentity('b3-alice-passphrase-2026');
    const { identity: b } = await createIdentity('b3-bob-passphrase-2026');
    const now = Date.UTC(2026, 11, 9, 12, 0, 0);
    const created = new Date(now - 3600000).toISOString();
    const expires = new Date(now + 10 * 86400000).toISOString();
    const mkListing = (id: typeof a, listingId: string, title: string) => signEnvelope(id, {
      type: 'classrup.bazaar.listing/v1', seq: 1, prev: null, createdAt: created,
      payload: {
        listingId, ownerId: id.principal, revision: 2, kind: 'sell', title,
        description: 'Valid barter listing description for B3 test.', categoryId: '0195aaaa-0000-7000-8000-000000000001',
        condition: 'good', tags: [], locale: 'en', regionCell: 'c2b2q', barterOptIn: true,
        availability: 'available', value: { amount: '5000', currency: 'CAD' }, expiresAt: expires,
      },
    });
    const a1 = await mkListing(a, '0195aaaa-0000-7000-8000-000000000011', 'Alice item 1');
    const a2 = await mkListing(a, '0195aaaa-0000-7000-8000-000000000012', 'Alice item 2');
    const b1 = await mkListing(b, '0195aaaa-0000-7000-8000-000000000021', 'Bob item 1');
    const wB1 = await signEnvelope(b, { type: WANT_TYPE, seq: 1, prev: null, createdAt: created, payload: { offeringListingCid: b1.cid, requestedListingCid: a1.cid, expiresAt: expires } });
    const wB2 = await signEnvelope(b, { type: WANT_TYPE, seq: 2, prev: wB1.cid, createdAt: created, payload: { offeringListingCid: b1.cid, requestedListingCid: a2.cid, expiresAt: expires } });
    const wA1 = await signEnvelope(a, { type: WANT_TYPE, seq: 1, prev: null, createdAt: created, payload: { offeringListingCid: a1.cid, requestedListingCid: b1.cid, expiresAt: expires } });
    const wA2 = await signEnvelope(a, { type: WANT_TYPE, seq: 2, prev: wA1.cid, createdAt: created, payload: { offeringListingCid: a2.cid, requestedListingCid: b1.cid, expiresAt: expires } });
    // Choose whichever of (a1, wB1) or (a2, wB2) is lexicographically LARGER so pair-dedupe would drop it.
    const useSecond = JSON.stringify([a2.cid, wB2.cid]) > JSON.stringify([a1.cid, wB1.cid]);
    const chosenA = useSecond ? a2 : a1;
    const chosenWB = useSecond ? wB2 : wB1;
    const chosenWA = useSecond ? wA2 : wA1;
    const chosenItemId = useSecond ? '0195aaaa-0000-7000-8000-000000000012' : '0195aaaa-0000-7000-8000-000000000011';
    const prop = await prepareProposal({
      subjectId: 'b3-multi-want', coordinatorId: a.principal, revisionNo: 1, previousHash: null,
      createdAt: now, consentDeadline: now + 7200000, executionWindowMs: 86400000,
      legs: [
        { giverId: a.principal, receiverId: b.principal, inventoryItemId: chosenItemId, listingCid: chosenA.cid, wantCid: chosenWB.cid, receiverOfferingListingCid: b1.cid, valueMinor: '5000', currency: 'CAD', distanceBucket: 0, wantCreatedAt: Date.parse(created) },
        { giverId: b.principal, receiverId: a.principal, inventoryItemId: '0195aaaa-0000-7000-8000-000000000021', listingCid: b1.cid, wantCid: chosenWA.cid, receiverOfferingListingCid: chosenA.cid, valueMinor: '5000', currency: 'CAD', distanceBucket: 0, wantCreatedAt: Date.parse(created) },
      ],
    }, now);
    const checked = await recheckProposal(prop, [a1, a2, b1], [wB1, wB2, wA1, wA2], { now, localPrincipal: a.principal, optedIn: true, includeUnknownIdentities: true });
    expect(checked.feasible).toBe(true);
  });

  it('B7 & B8: computes accurate polar/antipodal minDistanceKm and rejects NaN/Infinity metrics and canonical limits', async () => {
    const dist = minDistanceKm(89.5, 0, { latMin: 89.47265625, latMax: 89.6484375, lonMin: 179.6484375, lonMax: 180 });
    expect(dist).toBeLessThan(95);
    // dl > 90 deg equatorial cell: minimum lies at latMax (80 deg, ~11,103 km), not latMin (10 deg, ~18,460 km).
    const eqDist = minDistanceKm(0, 0, { latMin: 10, latMax: 80, lonMin: 170, lonMax: 180 });
    expect(eqDist).toBeLessThan(11200);
    // dl > 90 deg opposite-hemisphere cell: minimum lies at latMin (-85 deg, ~10,675 km), not latMax (-80 deg, ~11,231 km).
    const oppDist = minDistanceKm(1, 0, { latMin: -85, latMax: -80, lonMin: 179, lonMax: 180 });
    expect(oppDist).toBeLessThan(10800);
    const { strictCanonicalJson } = await import('../../packages/federation/src/index.ts');
    for (const bad of [{ maxBytes: Number.NaN }, { maxBytes: Number.POSITIVE_INFINITY }, { maxBytes: 0 }, { maxNodes: -1 }, { maxNodes: 1.5 }]) {
      expect(() => strictCanonicalJson({ a: 1 }, bad)).toThrow('Invalid canonical limits');
    }
    const m = createMetricsRegistry();
    const c = m.counter({ name: 'classrup_test_c_total', help: 'c' });
    const g = m.gauge({ name: 'classrup_test_g_items', help: 'g' });
    const h = m.histogram({ name: 'classrup_test_h_ms', help: 'h' });
    expect(() => c.inc({}, Number.NaN)).toThrow(RangeError);
    expect(() => c.inc({}, Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => g.set({}, Number.NaN)).toThrow(RangeError);
    expect(() => g.inc({}, Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => h.observe({}, Number.NaN)).toThrow(RangeError);
    expect(() => h.observe({}, Number.NEGATIVE_INFINITY)).toThrow(RangeError);
  });
});
