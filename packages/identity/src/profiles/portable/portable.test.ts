import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign,
  encodeBase64url,
  decodeBase64url,
  jcs,
  sha256Base64url,
} from '@classrup/security';
import * as identityApi from '../../index.ts';
import {
  MAX_ACTIVE_DEVICE_KEYS,
  MAX_DEVICE_KEY_ENTRIES,
  MAX_PORTABLE_DOC_BYTES,
  MAX_RELAYS,
  MAX_REVOKED_KEY_HASHES,
  PORTABLE_DOC_TYPE,
  RECOVERY_WAIT_MS,
  clampRevokesEffectiveAt,
  computePortableDocCid,
  createPortableDocStore,
  deviceLinkSigningBytes,
  revokedKeyHash,
  signPortableDoc,
  verifyDevicePossessionSig,
  verifyPortableDoc,
  type DeviceKeyEntry,
  type PortableDocPayload,
  type PortableIdentityEnvelope,
} from './index.ts';

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function makeKey(seedByte: number) {
  const seed = new Uint8Array(32).fill(seedByte);
  const pub = ed25519GetPublicKey(seed);
  return {
    seed,
    pub,
    pubB64: encodeBase64url(pub),
    did: didFromPublicKey(pub),
    sign: (bytes: Uint8Array) => ed25519Sign(bytes, seed),
  };
}

function makeActiveEntry(
  rootDid: string,
  device: ReturnType<typeof makeKey>,
  addedAt: string,
  linkNonce = 'nonce-1',
): DeviceKeyEntry {
  const possessionSig = encodeBase64url(
    device.sign(deviceLinkSigningBytes(rootDid, device.pubB64, linkNonce)),
  );
  return {
    publicKey: device.pubB64,
    status: 'active',
    addedAt,
    linkNonce,
    possessionSig,
  };
}

function addDays(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * 86_400_000).toISOString();
}

function addHours(iso: string, hours: number): string {
  return new Date(Date.parse(iso) + hours * 3_600_000).toISOString();
}

function makeDoc(
  root: ReturnType<typeof makeKey>,
  opts: {
    seq: number;
    prev: string | null;
    issuedAt: string;
    pseudonym?: string;
    deviceKeys: DeviceKeyEntry[];
    revokedKeyHashes?: string[];
    relays?: string[];
    expiresAt?: string;
  },
): PortableIdentityEnvelope {
  const payload: PortableDocPayload = {
    pseudonym: opts.pseudonym ?? 'Riverstone',
    deviceKeys: opts.deviceKeys,
    revokedKeyHashes: opts.revokedKeyHashes ?? [],
    relays: opts.relays ?? ['https://relay.example.org'],
    issuedAt: opts.issuedAt,
    expiresAt: opts.expiresAt ?? addDays(opts.issuedAt, 180),
  };
  return signPortableDoc({
    authorDid: root.did,
    sign: root.sign,
    createdAt: opts.issuedAt,
    seq: opts.seq,
    prev: opts.prev,
    payload,
  });
}

describe('F07.S02.M01 portable identity', () => {
  it('re-exports portable module from package root index', () => {
    expect(identityApi.portable.PORTABLE_DOC_TYPE).toBe('classrup.identity.portable_doc/v1');
    expect(identityApi.portable.signPortableDoc).toBe(signPortableDoc);
  });

  it('matches federation envelope-golden.json CID computation verbatim', () => {
    const goldenPath = resolve(process.cwd(), 'tests/fixtures/federation/envelope-golden.json');
    const golden = JSON.parse(readFileSync(goldenPath, 'utf8'));
    const rootSigned = golden.federationEnvelopes.rootSigned;
    expect(computePortableDocCid(rootSigned)).toBe(rootSigned.cid);
    const { cid: _cid, sig: _sig, ...unsigned } = rootSigned;
    expect(`sha256-${sha256Base64url(new TextEncoder().encode(jcs(unsigned)))}`).toBe(rootSigned.cid);
  });

  it('issues, signs, and verifies seq 1 and seq 2 with possession signatures', () => {
    const t0 = '2026-11-04T10:00:00.000Z';
    const root = makeKey(1);
    const d1 = makeKey(11);
    const d2 = makeKey(12);

    const doc1 = makeDoc(root, {
      seq: 1,
      prev: null,
      issuedAt: t0,
      deviceKeys: [makeActiveEntry(root.did, d1, t0, 'n1')],
    });
    expect(doc1.type).toBe(PORTABLE_DOC_TYPE);
    expect(doc1.author.startsWith('did:key:z6Mk')).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(doc1)).length).toBeLessThanOrEqual(MAX_PORTABLE_DOC_BYTES);

    const v1 = verifyPortableDoc(doc1, { now: t0 });
    expect(v1.ok).toBe(true);
    if (!v1.ok) throw new Error(v1.error.code);
    expect(v1.value.cid).toBe(doc1.cid);

    const doc2 = makeDoc(root, {
      seq: 2,
      prev: doc1.cid,
      issuedAt: addHours(t0, 1),
      deviceKeys: [
        makeActiveEntry(root.did, d1, t0, 'n1'),
        makeActiveEntry(root.did, d2, addHours(t0, 1), 'n2'),
      ],
    });
    const v2 = verifyPortableDoc(doc2, { now: addHours(t0, 1) });
    expect(v2.ok).toBe(true);
  });

  it('rejects tampered field, device-key signing, wrong DID, missing/cross-DID possession sig, bad URL, and clock skew', () => {
    const t0 = '2026-11-04T10:00:00.000Z';
    const root = makeKey(2);
    const otherRoot = makeKey(3);
    const d1 = makeKey(21);
    const valid = makeDoc(root, {
      seq: 1,
      prev: null,
      issuedAt: t0,
      deviceKeys: [makeActiveEntry(root.did, d1, t0)],
    });

    // Tampered payload field
    const tampered = { ...valid, payload: { ...valid.payload, pseudonym: 'Tampered' } };
    expect(verifyPortableDoc(tampered, { now: t0 })).toMatchObject({
      ok: false,
      error: { code: 'IDENTITY_DOC_SIGNATURE_INVALID' },
    });

    // Signed by device key claiming root author
    const deviceSigned = signPortableDoc({
      authorDid: root.did,
      sign: d1.sign,
      createdAt: t0,
      seq: 1,
      prev: null,
      payload: valid.payload,
    });
    expect(verifyPortableDoc(deviceSigned, { now: t0 })).toMatchObject({
      ok: false,
      error: { code: 'IDENTITY_DOC_SIGNATURE_INVALID' },
    });

    // Active key with possession sig signed for another DID
    const crossDidEntry: DeviceKeyEntry = {
      publicKey: d1.pubB64,
      status: 'active',
      addedAt: t0,
      linkNonce: 'n1',
      possessionSig: encodeBase64url(d1.sign(deviceLinkSigningBytes(otherRoot.did, d1.pubB64, 'n1'))),
    };
    expect(verifyDevicePossessionSig(root.did, crossDidEntry)).toBe(false);
    const crossDidDoc = makeDoc(root, { seq: 1, prev: null, issuedAt: t0, deviceKeys: [crossDidEntry] });
    expect(verifyPortableDoc(crossDidDoc, { now: t0 })).toMatchObject({
      ok: false,
      error: { code: 'IDENTITY_LINK_INVALID' },
    });

    // Missing possession sig
    const noPossession = makeDoc(root, {
      seq: 1,
      prev: null,
      issuedAt: t0,
      deviceKeys: [{ publicKey: d1.pubB64, status: 'active', addedAt: t0, linkNonce: 'n1' }],
    });
    expect(verifyPortableDoc(noPossession, { now: t0 })).toMatchObject({
      ok: false,
      error: { code: 'IDENTITY_LINK_INVALID' },
    });

    // Non-HTTPS relay URL and credentialed relay URL and query string
    for (const badRelay of [
      'http://relay.example.org',
      'https://user:pass@relay.example.org',
      'https://relay.example.org?token=abc',
    ]) {
      const badRelayDoc = makeDoc(root, {
        seq: 1,
        prev: null,
        issuedAt: t0,
        deviceKeys: [makeActiveEntry(root.did, d1, t0)],
        relays: [badRelay],
      });
      expect(verifyPortableDoc(badRelayDoc, { now: t0 })).toMatchObject({
        ok: false,
        error: { code: 'VALIDATION_FAILED' },
      });
    }

    // Too many relays
    const tooManyRelays = makeDoc(root, {
      seq: 1,
      prev: null,
      issuedAt: t0,
      deviceKeys: [makeActiveEntry(root.did, d1, t0)],
      relays: Array.from({ length: MAX_RELAYS + 1 }, (_, i) => `https://r${i}.example.org`),
    });
    expect(verifyPortableDoc(tooManyRelays, { now: t0 })).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION_FAILED' },
    });

    // issuedAt > 10 min in future
    const futureDoc = makeDoc(root, {
      seq: 1,
      prev: null,
      issuedAt: new Date(Date.parse(t0) + 11 * 60_000).toISOString(),
      deviceKeys: [makeActiveEntry(root.did, d1, t0)],
    });
    expect(verifyPortableDoc(futureDoc, { now: t0 })).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION_FAILED' },
    });

    // Wrong expiresAt (must be issuedAt + 180 days)
    const badExpiry = makeDoc(root, {
      seq: 1,
      prev: null,
      issuedAt: t0,
      expiresAt: addDays(t0, 90),
      deviceKeys: [makeActiveEntry(root.did, d1, t0)],
    });
    expect(verifyPortableDoc(badExpiry, { now: t0 })).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION_FAILED' },
    });

    // Over 20 deviceKeys / over 10 active keys / over 64 revokedKeyHashes
    const tooManyActive = makeDoc(root, {
      seq: 1,
      prev: null,
      issuedAt: t0,
      deviceKeys: Array.from({ length: MAX_ACTIVE_DEVICE_KEYS + 1 }, (_, i) =>
        makeActiveEntry(root.did, makeKey(100 + i), t0, `n${i}`),
      ),
    });
    expect(verifyPortableDoc(tooManyActive, { now: t0 })).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION_FAILED' },
    });

    const tooManyTotal = makeDoc(root, {
      seq: 1,
      prev: null,
      issuedAt: t0,
      deviceKeys: Array.from({ length: MAX_DEVICE_KEY_ENTRIES + 1 }, (_, i) => ({
        publicKey: makeKey(150 + i).pubB64,
        status: 'revoked' as const,
        addedAt: t0,
        linkNonce: `r${i}`,
        revokedAt: t0,
        revokesEffectiveAt: t0,
        revokeReason: 'retired' as const,
      })),
    });
    expect(verifyPortableDoc(tooManyTotal, { now: t0 })).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION_FAILED' },
    });

    const tooManyHashes = makeDoc(root, {
      seq: 1,
      prev: null,
      issuedAt: t0,
      deviceKeys: [makeActiveEntry(root.did, d1, t0)],
      revokedKeyHashes: Array.from({ length: MAX_REVOKED_KEY_HASHES + 1 }, (_, i) =>
        revokedKeyHash(makeKey(180 + i).pubB64),
      ),
    });
    expect(verifyPortableDoc(tooManyHashes, { now: t0 })).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION_FAILED' },
    });
  });

  it('rejects oversized (>8 KiB) documents', () => {
    const t0 = '2026-11-04T10:00:00.000Z';
    const root = makeKey(5);
    const oversized = makeDoc(root, {
      seq: 1,
      prev: null,
      issuedAt: t0,
      deviceKeys: [
        ...Array.from({ length: 10 }, (_, i) =>
          makeActiveEntry(root.did, makeKey(50 + i), t0, 'x'.repeat(240) + i),
        ),
        ...Array.from({ length: 5 }, (_, i) => ({
          publicKey: makeKey(60 + i).pubB64,
          status: 'revoked' as const,
          addedAt: t0,
          linkNonce: 'y'.repeat(240) + i,
          revokedAt: t0,
          revokesEffectiveAt: t0,
          revokeReason: 'retired' as const,
        })),
      ],
      relays: Array.from({ length: 5 }, (_, i) => `https://relay${i}.${'a'.repeat(200)}.example.org`),
      revokedKeyHashes: Array.from({ length: 64 }, (_, i) => revokedKeyHash(makeKey(80 + i).pubB64)),
    });
    expect(new TextEncoder().encode(JSON.stringify(oversized)).length).toBeGreaterThan(MAX_PORTABLE_DOC_BYTES);
    expect(verifyPortableDoc(oversized, { now: t0 })).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION_FAILED' },
    });
  });

  it('clamps revokesEffectiveAt into [earliestEvidenceAt - 30d, earliestEvidenceAt]', () => {
    const evidence = '2026-11-04T10:00:00.000Z';
    expect(clampRevokesEffectiveAt(addDays(evidence, -90), evidence)).toEqual({
      effectiveRevokedAt: addDays(evidence, -30),
      clamped: true,
    });
    expect(clampRevokesEffectiveAt(addDays(evidence, 5), evidence)).toEqual({
      effectiveRevokedAt: evidence,
      clamped: true,
    });
    expect(clampRevokesEffectiveAt(addDays(evidence, -7), evidence)).toEqual({
      effectiveRevokedAt: addDays(evidence, -7),
      clamped: false,
    });
  });

  it('handles first contact (TOFU), lower-seq history revocation union, gap buffering, and 24h gap promotion', () => {
    const t0 = '2026-11-04T10:00:00.000Z';
    const root = makeKey(7);
    const d1 = makeKey(71);
    const d2 = makeKey(72);
    const d3 = makeKey(73);
    const store = createPortableDocStore();

    // First contact at seq 3 (trust on first use)
    const doc3 = makeDoc(root, {
      seq: 3,
      prev: `sha256-${encodeBase64url(hexToBytes('ab'.repeat(32)))}`,
      issuedAt: t0,
      deviceKeys: [makeActiveEntry(root.did, d1, t0), makeActiveEntry(root.did, d2, t0)],
    });
    const r3 = store.receive(doc3, { receivedAt: t0, via: ['https://relay.example.org'] });
    expect(r3).toMatchObject({ ok: true, value: { status: 'current', seq: 3 } });

    // Lower-seq history doc revoking d1 joins revokedUnion immediately
    const doc2 = makeDoc(root, {
      seq: 2,
      prev: null,
      issuedAt: addHours(t0, -5),
      deviceKeys: [
        {
          publicKey: d1.pubB64,
          status: 'revoked',
          addedAt: addHours(t0, -10),
          linkNonce: 'n1',
          revokedAt: addHours(t0, -6),
          revokesEffectiveAt: addHours(t0, -90 * 24),
          revokeReason: 'lost',
        },
        makeActiveEntry(root.did, d2, addHours(t0, -10)),
      ],
    });
    const r2 = store.receive(doc2, { receivedAt: addHours(t0, 1), via: ['direct'] });
    expect(r2).toMatchObject({ ok: true, value: { status: 'history', seq: 2 } });
    // d1 stays revoked (clamped to receivedAt - 30d)
    const ks1 = store.keyStatus(root.did, d1.pubB64, addHours(t0, 1));
    expect(ks1).toMatchObject({ status: 'revoked', clamped: true });
    expect(ks1?.effectiveRevokedAt).toBe(addDays(addHours(t0, 1), -30));

    // Gap doc seq 5 arrives before seq 4: revokes d2 immediately, buffers d3 as pending
    const doc5 = makeDoc(root, {
      seq: 5,
      prev: `sha256-${encodeBase64url(hexToBytes('cd'.repeat(32)))}`,
      issuedAt: addHours(t0, 2),
      deviceKeys: [
        {
          publicKey: d2.pubB64,
          status: 'revoked',
          addedAt: t0,
          linkNonce: 'n2',
          revokedAt: addHours(t0, 2),
          revokesEffectiveAt: addHours(t0, 2),
          revokeReason: 'retired',
        },
        makeActiveEntry(root.did, d3, addHours(t0, 2)),
      ],
      revokedKeyHashes: [revokedKeyHash(d1.pubB64)],
    });
    const r5 = store.receive(doc5, { receivedAt: addHours(t0, 2), via: ['relay'] });
    expect(r5).toMatchObject({ ok: true, value: { status: 'gap_pending', seq: 5 } });
    expect(store.keyStatus(root.did, d2.pubB64, addHours(t0, 2))?.status).toBe('revoked');
    expect(store.keyStatus(root.did, d3.pubB64, addHours(t0, 2))?.status).toBe('pending');

    // After 24h with no conflict, gap promotes to current with gap=true and d3 active
    const promoted = store.advanceTimers(addHours(t0, 26));
    expect(promoted.length).toBe(1);
    expect(store.getCurrent(root.did)?.status).toBe('current');
    expect(store.getCurrent(root.did)?.gap).toBe(true);
    expect(store.keyStatus(root.did, d3.pubB64, addHours(t0, 26))?.status).toBe('active');
  });

  it('detects forks and rollbacks, refuses incomplete resolution, and accepts union resolution', () => {
    const t0 = '2026-11-04T10:00:00.000Z';
    const root = makeKey(8);
    const d1 = makeKey(81);
    const d2 = makeKey(82);
    const d3 = makeKey(83);
    const store = createPortableDocStore();

    const doc1 = makeDoc(root, {
      seq: 1,
      prev: null,
      issuedAt: t0,
      deviceKeys: [makeActiveEntry(root.did, d1, t0), makeActiveEntry(root.did, d2, t0)],
    });
    expect(store.receive(doc1, { receivedAt: t0, via: ['r1'] }).ok).toBe(true);

    // Branch A revokes d1
    const doc2a = makeDoc(root, {
      seq: 2,
      prev: doc1.cid,
      issuedAt: addHours(t0, 1),
      deviceKeys: [
        {
          publicKey: d1.pubB64,
          status: 'revoked',
          addedAt: t0,
          linkNonce: 'n1',
          revokedAt: addHours(t0, 1),
          revokesEffectiveAt: addHours(t0, 1),
          revokeReason: 'lost',
        },
        makeActiveEntry(root.did, d2, t0),
      ],
    });
    // Branch B revokes d2
    const doc2b = makeDoc(root, {
      seq: 2,
      prev: doc1.cid,
      issuedAt: addHours(t0, 1),
      deviceKeys: [
        makeActiveEntry(root.did, d1, t0),
        {
          publicKey: d2.pubB64,
          status: 'revoked',
          addedAt: t0,
          linkNonce: 'n2',
          revokedAt: addHours(t0, 1),
          revokesEffectiveAt: addHours(t0, 1),
          revokeReason: 'stolen',
        },
      ],
    });
    expect(store.receive(doc2a, { receivedAt: addHours(t0, 1), via: ['r1'] })).toMatchObject({
      ok: true,
      value: { status: 'current' },
    });
    expect(store.receive(doc2b, { receivedAt: addHours(t0, 1), via: ['r2'] })).toMatchObject({
      ok: true,
      value: { status: 'contested', contestReason: 'fork' },
    });
    expect(store.listContested()).toHaveLength(1);

    // Incomplete resolution omits d2's revocation -> MUST fail
    const badResolve = makeDoc(root, {
      seq: 3,
      prev: doc2a.cid,
      issuedAt: addHours(t0, 2),
      deviceKeys: [
        {
          publicKey: d1.pubB64,
          status: 'revoked',
          addedAt: t0,
          linkNonce: 'n1',
          revokedAt: addHours(t0, 1),
          revokesEffectiveAt: addHours(t0, 1),
          revokeReason: 'lost',
        },
        makeActiveEntry(root.did, d2, t0),
        makeActiveEntry(root.did, d3, addHours(t0, 2)),
      ],
    });
    expect(store.resolve(badResolve, { receivedAt: addHours(t0, 2), via: ['r1'] })).toMatchObject({
      ok: false,
      error: { code: 'IDENTITY_DOC_CHAIN_INVALID' },
    });
    expect(store.listContested()).toHaveLength(1);

    // Complete resolution chains from doc2a and carries both d1 and d2 revocations
    const goodResolve = makeDoc(root, {
      seq: 3,
      prev: doc2a.cid,
      issuedAt: addHours(t0, 2),
      deviceKeys: [
        {
          publicKey: d1.pubB64,
          status: 'revoked',
          addedAt: t0,
          linkNonce: 'n1',
          revokedAt: addHours(t0, 1),
          revokesEffectiveAt: addHours(t0, 1),
          revokeReason: 'lost',
        },
        {
          publicKey: d2.pubB64,
          status: 'revoked',
          addedAt: t0,
          linkNonce: 'n2',
          revokedAt: addHours(t0, 1),
          revokesEffectiveAt: addHours(t0, 1),
          revokeReason: 'stolen',
        },
        makeActiveEntry(root.did, d3, addHours(t0, 2)),
      ],
    });
    expect(store.resolve(goodResolve, { receivedAt: addHours(t0, 2), via: ['r1'] })).toMatchObject({
      ok: true,
      value: { status: 'current', seq: 3 },
    });
    expect(store.listContested()).toHaveLength(0);

    // Rollback: seq 4 tries to reactivate revoked d1 -> contested with rollback, d1 stays revoked
    const rollbackDoc = makeDoc(root, {
      seq: 4,
      prev: goodResolve.cid,
      issuedAt: addHours(t0, 3),
      deviceKeys: [
        makeActiveEntry(root.did, d1, addHours(t0, 3), 'n-new'),
        makeActiveEntry(root.did, d3, addHours(t0, 2)),
      ],
    });
    expect(store.receive(rollbackDoc, { receivedAt: addHours(t0, 3), via: ['r1'] })).toMatchObject({
      ok: true,
      value: { status: 'contested', contestReason: 'rollback' },
    });
    expect(store.keyStatus(root.did, d1.pubB64, addHours(t0, 3))?.status).toBe('revoked');
  });

  it('holds recovery-driven revocations for 72h from local notice first sight and marks contested on dispute or missing/early notice', () => {
    const t0 = '2026-11-04T10:00:00.000Z';
    const root = makeKey(9);
    const dOld = makeKey(91);
    const dNew = makeKey(92);
    const noticeCid = `sha256-${encodeBase64url(hexToBytes('11'.repeat(32)))}`;

    // Case 1: valid notice seen at t0, revoking doc at t0+1h waits until t0+72h
    const store1 = createPortableDocStore();
    const doc1 = makeDoc(root, {
      seq: 1,
      prev: null,
      issuedAt: t0,
      deviceKeys: [makeActiveEntry(root.did, dOld, t0)],
    });
    store1.receive(doc1, { receivedAt: t0, via: ['r1'] });
    store1.recordRecoveryNotice({
      did: root.did,
      noticeCid,
      newDevicePublicKey: dNew.pubB64,
      notBeforeClaim: t0,
      firstSeenAt: t0,
    });
    const recDoc = makeDoc(root, {
      seq: 2,
      prev: doc1.cid,
      issuedAt: addHours(t0, 1),
      deviceKeys: [
        {
          publicKey: dOld.pubB64,
          status: 'revoked',
          addedAt: t0,
          linkNonce: 'n-old',
          revokedAt: addHours(t0, 1),
          revokesEffectiveAt: addHours(t0, 1),
          revokeReason: 'recovery',
          recoveryNoticeCid: noticeCid,
        },
        makeActiveEntry(root.did, dNew, addHours(t0, 1)),
      ],
    });
    expect(store1.receive(recDoc, { receivedAt: addHours(t0, 1), via: ['r1'] })).toMatchObject({
      ok: true,
      value: { status: 'recovery_pending' },
    });
    // At 71h: still pending
    expect(store1.advanceTimers(Date.parse(t0) + RECOVERY_WAIT_MS - 3_600_000)).toHaveLength(0);
    expect(store1.keyStatus(root.did, dOld.pubB64, addHours(t0, 71))?.recoveryPending).toBe(true);
    // At 72h: promoted and dOld revoked
    expect(store1.advanceTimers(Date.parse(t0) + RECOVERY_WAIT_MS)).toHaveLength(1);
    expect(store1.getCurrent(root.did)?.status).toBe('current');
    expect(store1.keyStatus(root.did, dOld.pubB64, addHours(t0, 72))?.status).toBe('revoked');

    // Case 2: dispute freezes recovery as contested
    const store2 = createPortableDocStore();
    store2.receive(doc1, { receivedAt: t0, via: ['r1'] });
    store2.recordRecoveryNotice({
      did: root.did,
      noticeCid,
      newDevicePublicKey: dNew.pubB64,
      notBeforeClaim: t0,
      firstSeenAt: t0,
    });
    store2.receive(recDoc, { receivedAt: addHours(t0, 1), via: ['r1'] });
    store2.recordRecoveryDispute({
      did: root.did,
      disputeCid: `sha256-${encodeBase64url(hexToBytes('22'.repeat(32)))}`,
      signerKey: dOld.pubB64,
      noticeCid,
    });
    expect(store2.getCurrent(root.did)?.status).toBe('contested');
    expect(store2.getCurrent(root.did)?.contestReason).toBe('recovery_disputed');
    expect(store2.advanceTimers(addHours(t0, 80))).toHaveLength(0);

    // Case 3: missing notice after 24h -> contested (missing_notice)
    const store3 = createPortableDocStore();
    store3.receive(doc1, { receivedAt: t0, via: ['r1'] });
    store3.receive(recDoc, { receivedAt: addHours(t0, 1), via: ['r1'] });
    store3.advanceTimers(addHours(t0, 26));
    expect(store3.getCurrent(root.did)?.status).toBe('contested');
    expect(store3.getCurrent(root.did)?.contestReason).toBe('missing_notice');

    // Case 4: issuedAt before notice.notBeforeClaim -> contested (early_revocation)
    const store4 = createPortableDocStore();
    store4.receive(doc1, { receivedAt: t0, via: ['r1'] });
    store4.recordRecoveryNotice({
      did: root.did,
      noticeCid,
      newDevicePublicKey: dNew.pubB64,
      notBeforeClaim: addHours(t0, 5),
      firstSeenAt: t0,
    });
    expect(store4.receive(recDoc, { receivedAt: addHours(t0, 1), via: ['r1'] })).toMatchObject({
      ok: true,
      value: { status: 'contested', contestReason: 'early_revocation' },
    });
  });

  it('supports key linkage query across DIDs sharing a key', () => {
    const t0 = '2026-11-04T10:00:00.000Z';
    const rootA = makeKey(10);
    const rootB = makeKey(11);
    const shared = makeKey(99);
    const store = createPortableDocStore();

    store.receive(
      makeDoc(rootA, { seq: 1, prev: null, issuedAt: t0, deviceKeys: [makeActiveEntry(rootA.did, shared, t0)] }),
      { receivedAt: t0, via: ['r1'] },
    );
    store.receive(
      makeDoc(rootB, { seq: 1, prev: null, issuedAt: t0, deviceKeys: [makeActiveEntry(rootB.did, shared, t0)] }),
      { receivedAt: t0, via: ['r1'] },
    );
    expect(store.findByKey(shared.pubB64)).toHaveLength(2);
    expect(store.linked(rootA.did, rootB.did)).toBe(true);
    expect(decodeBase64url(shared.pubB64, 32)).toEqual(shared.pub);
  });

  it('rejects expired docs, duplicate deviceKeys entries, and calendar rollover timestamps', () => {
    const t0 = '2026-11-04T10:00:00.000Z';
    const root = makeKey(20);
    const d1 = makeKey(201);
    const doc = makeDoc(root, {
      seq: 1,
      prev: null,
      issuedAt: t0,
      deviceKeys: [makeActiveEntry(root.did, d1, t0)],
    });

    // At expiresAt (and after), verifyPortableDoc must reject
    expect(verifyPortableDoc(doc, { now: doc.payload.expiresAt }).ok).toBe(false);
    expect(verifyPortableDoc(doc, { now: Date.parse(doc.payload.expiresAt) + 1 }).ok).toBe(false);

    // Duplicate/conflicting publicKey entries in deviceKeys must be rejected
    const dupDoc = makeDoc(root, {
      seq: 1,
      prev: null,
      issuedAt: t0,
      deviceKeys: [
        makeActiveEntry(root.did, d1, t0, 'n1'),
        {
          publicKey: d1.pubB64,
          status: 'revoked',
          addedAt: t0,
          linkNonce: 'n2',
          revokedAt: t0,
          revokesEffectiveAt: t0,
          revokeReason: 'retired',
        },
      ],
    });
    expect(verifyPortableDoc(dupDoc, { now: t0 }).ok).toBe(false);

    // Calendar rollover timestamp (Feb 30) must be rejected
    const rolloverDoc = makeDoc(root, {
      seq: 1,
      prev: null,
      issuedAt: '2026-02-30T00:00:00.000Z',
      expiresAt: new Date(Date.parse('2026-02-30T00:00:00.000Z') + 180 * 86_400_000).toISOString(),
      deviceKeys: [makeActiveEntry(root.did, d1, t0)],
    });
    expect(verifyPortableDoc(rolloverDoc, { now: '2026-03-02T00:00:00.000Z' }).ok).toBe(false);
  });

  it('validates recovery chain/prev, defers state.current promotion until 72h, and checks ALL recovery notices', () => {
    const t0 = '2026-11-04T10:00:00.000Z';
    const root = makeKey(21);
    const d1 = makeKey(211);
    const d2 = makeKey(212);
    const dNew = makeKey(213);
    const notice1 = `sha256-${encodeBase64url(hexToBytes('31'.repeat(32)))}`;
    const notice2 = `sha256-${encodeBase64url(hexToBytes('32'.repeat(32)))}`;

    const doc1 = makeDoc(root, {
      seq: 1,
      prev: null,
      issuedAt: t0,
      deviceKeys: [makeActiveEntry(root.did, d1, t0), makeActiveEntry(root.did, d2, t0)],
    });

    // Broken prev or gap seq on recovery doc must fail IDENTITY_DOC_CHAIN_INVALID
    const storeBad = createPortableDocStore();
    storeBad.receive(doc1, { receivedAt: t0, via: ['r1'] });
    storeBad.recordRecoveryNotice({ did: root.did, noticeCid: notice1, newDevicePublicKey: dNew.pubB64, notBeforeClaim: t0, firstSeenAt: t0 });
    const badPrevRec = makeDoc(root, {
      seq: 2,
      prev: `sha256-${encodeBase64url(hexToBytes('aa'.repeat(32)))}`,
      issuedAt: addHours(t0, 1),
      deviceKeys: [
        { publicKey: d1.pubB64, status: 'revoked', addedAt: t0, linkNonce: 'n1', revokedAt: addHours(t0, 1), revokesEffectiveAt: addHours(t0, 1), revokeReason: 'recovery', recoveryNoticeCid: notice1 },
        makeActiveEntry(root.did, dNew, addHours(t0, 1)),
      ],
    });
    expect(storeBad.receive(badPrevRec, { receivedAt: addHours(t0, 1), via: ['r1'] })).toMatchObject({
      ok: false,
      error: { code: 'IDENTITY_DOC_CHAIN_INVALID' },
    });
    const gapRec = makeDoc(root, {
      seq: 4,
      prev: doc1.cid,
      issuedAt: addHours(t0, 1),
      deviceKeys: [
        { publicKey: d1.pubB64, status: 'revoked', addedAt: t0, linkNonce: 'n1', revokedAt: addHours(t0, 1), revokesEffectiveAt: addHours(t0, 1), revokeReason: 'recovery', recoveryNoticeCid: notice1 },
        makeActiveEntry(root.did, dNew, addHours(t0, 1)),
      ],
    });
    expect(storeBad.receive(gapRec, { receivedAt: addHours(t0, 1), via: ['r1'] })).toMatchObject({
      ok: false,
      error: { code: 'IDENTITY_DOC_CHAIN_INVALID' },
    });

    // Does NOT overwrite state.current during 72h hold; marks doc1 superseded upon promotion
    const storeHold = createPortableDocStore();
    storeHold.receive(doc1, { receivedAt: t0, via: ['r1'] });
    storeHold.recordRecoveryNotice({ did: root.did, noticeCid: notice1, newDevicePublicKey: dNew.pubB64, notBeforeClaim: t0, firstSeenAt: t0 });
    storeHold.recordRecoveryNotice({ did: root.did, noticeCid: notice2, newDevicePublicKey: dNew.pubB64, notBeforeClaim: t0, firstSeenAt: addHours(t0, 10) });
    const multiRec = makeDoc(root, {
      seq: 2,
      prev: doc1.cid,
      issuedAt: addHours(t0, 1),
      deviceKeys: [
        { publicKey: d1.pubB64, status: 'revoked', addedAt: t0, linkNonce: 'n1', revokedAt: addHours(t0, 1), revokesEffectiveAt: addHours(t0, 1), revokeReason: 'recovery', recoveryNoticeCid: notice1 },
        { publicKey: d2.pubB64, status: 'revoked', addedAt: t0, linkNonce: 'n2', revokedAt: addHours(t0, 1), revokesEffectiveAt: addHours(t0, 1), revokeReason: 'recovery', recoveryNoticeCid: notice2 },
        makeActiveEntry(root.did, dNew, addHours(t0, 1)),
      ],
    });
    expect(storeHold.receive(multiRec, { receivedAt: addHours(t0, 1), via: ['r1'] })).toMatchObject({
      ok: true,
      value: { status: 'recovery_pending' },
    });
    expect(storeHold.getCurrent(root.did)?.cid).toBe(doc1.cid);
    // At t0+72h notice1 has matured, but notice2 (seen at t0+10h) has NOT matured yet!
    expect(storeHold.advanceTimers(addHours(t0, 72))).toHaveLength(0);
    expect(storeHold.getCurrent(root.did)?.cid).toBe(doc1.cid);
    // At t0+82h both notices have matured -> promotes and supersedes doc1
    expect(storeHold.advanceTimers(addHours(t0, 82))).toHaveLength(1);
    expect(storeHold.getCurrent(root.did)?.cid).toBe(multiRec.cid);
    expect(storeHold.getHistory(root.did).find(d => d.cid === doc1.cid)?.status).toBe('superseded');

    // Second recovery entry with missing notice -> missing_notice after 24h
    const storeMiss = createPortableDocStore();
    storeMiss.receive(doc1, { receivedAt: t0, via: ['r1'] });
    storeMiss.recordRecoveryNotice({ did: root.did, noticeCid: notice1, newDevicePublicKey: dNew.pubB64, notBeforeClaim: t0, firstSeenAt: t0 });
    storeMiss.receive(multiRec, { receivedAt: addHours(t0, 1), via: ['r1'] });
    storeMiss.advanceTimers(addHours(t0, 26));
    expect(storeMiss.getCurrent(root.did)?.status).toBe('contested');
    expect(storeMiss.getCurrent(root.did)?.contestReason).toBe('missing_notice');
  });

  it('enforces resolve seq rules, clears buffers, rejects unauthorized disputes, and blocks recovery promotion when contested', () => {
    const t0 = '2026-11-04T10:00:00.000Z';
    const root = makeKey(22);
    const d1 = makeKey(221);
    const d2 = makeKey(222);
    const dNew = makeKey(223);
    const stranger = makeKey(224);
    const noticeCid = `sha256-${encodeBase64url(hexToBytes('41'.repeat(32)))}`;

    const store = createPortableDocStore();
    const doc1 = makeDoc(root, { seq: 1, prev: null, issuedAt: t0, deviceKeys: [makeActiveEntry(root.did, d1, t0)] });
    store.receive(doc1, { receivedAt: t0, via: ['r1'] });
    store.recordRecoveryNotice({ did: root.did, noticeCid, newDevicePublicKey: dNew.pubB64, notBeforeClaim: t0, firstSeenAt: t0 });
    const recDoc = makeDoc(root, {
      seq: 2,
      prev: doc1.cid,
      issuedAt: addHours(t0, 1),
      deviceKeys: [
        { publicKey: d1.pubB64, status: 'revoked', addedAt: t0, linkNonce: 'n1', revokedAt: addHours(t0, 1), revokesEffectiveAt: addHours(t0, 1), revokeReason: 'recovery', recoveryNoticeCid: noticeCid },
        makeActiveEntry(root.did, dNew, addHours(t0, 1)),
      ],
    });
    store.receive(recDoc, { receivedAt: addHours(t0, 1), via: ['r1'] });

    // Unauthorized caller (stranger or new recovery device) must be rejected without contesting
    store.recordRecoveryDispute({ did: root.did, disputeCid: `sha256-${encodeBase64url(hexToBytes('42'.repeat(32)))}`, signerKey: stranger.pubB64, noticeCid });
    store.recordRecoveryDispute({ did: root.did, disputeCid: `sha256-${encodeBase64url(hexToBytes('43'.repeat(32)))}`, signerKey: dNew.pubB64, noticeCid });
    expect(store.getCurrent(root.did)?.status).toBe('current');
    expect(store.listContested()).toHaveLength(0);

    // Fork at seq 2 contests the DID -> advanceTimers must NOT promote recoveryBuffered
    const forkDoc = makeDoc(root, {
      seq: 2,
      prev: doc1.cid,
      issuedAt: addHours(t0, 1),
      pseudonym: 'ForkedName',
      deviceKeys: [makeActiveEntry(root.did, d1, t0), makeActiveEntry(root.did, d2, addHours(t0, 1))],
    });
    store.receive(forkDoc, { receivedAt: addHours(t0, 1), via: ['r2'] });
    expect(store.listContested()).toHaveLength(1);
    expect(store.advanceTimers(addHours(t0, 100))).toHaveLength(0);

    // resolve() rejecting bad seq (equal to maxCompetedSeq or != prev.seq + 1)
    const badSeqResolve = makeDoc(root, {
      seq: 2,
      prev: doc1.cid,
      issuedAt: addHours(t0, 2),
      deviceKeys: [
        { publicKey: d1.pubB64, status: 'revoked', addedAt: t0, linkNonce: 'n1', revokedAt: addHours(t0, 1), revokesEffectiveAt: addHours(t0, 1), revokeReason: 'lost' },
        makeActiveEntry(root.did, d2, addHours(t0, 1)),
      ],
    });
    expect(store.resolve(badSeqResolve, { receivedAt: addHours(t0, 2), via: ['r1'] })).toMatchObject({
      ok: false,
      error: { code: 'IDENTITY_DOC_CHAIN_INVALID' },
    });
    const skipSeqResolve = makeDoc(root, {
      seq: 5,
      prev: forkDoc.cid,
      issuedAt: addHours(t0, 2),
      deviceKeys: [
        { publicKey: d1.pubB64, status: 'revoked', addedAt: t0, linkNonce: 'n1', revokedAt: addHours(t0, 1), revokesEffectiveAt: addHours(t0, 1), revokeReason: 'lost' },
        makeActiveEntry(root.did, d2, addHours(t0, 1)),
      ],
    });
    expect(store.resolve(skipSeqResolve, { receivedAt: addHours(t0, 2), via: ['r1'] })).toMatchObject({
      ok: false,
      error: { code: 'IDENTITY_DOC_CHAIN_INVALID' },
    });

    // Valid resolve clears recoveryBuffered so later advanceTimers does not re-promote
    const goodResolve = makeDoc(root, {
      seq: 3,
      prev: forkDoc.cid,
      issuedAt: addHours(t0, 2),
      deviceKeys: [
        { publicKey: d1.pubB64, status: 'revoked', addedAt: t0, linkNonce: 'n1', revokedAt: addHours(t0, 1), revokesEffectiveAt: addHours(t0, 1), revokeReason: 'lost' },
        makeActiveEntry(root.did, d2, addHours(t0, 1)),
      ],
    });
    expect(store.resolve(goodResolve, { receivedAt: addHours(t0, 2), via: ['r1'] }).ok).toBe(true);
    expect(store.advanceTimers(addHours(t0, 200))).toHaveLength(0);
    expect(store.getCurrent(root.did)?.cid).toBe(goodResolve.cid);

    // Malformed keyStatus / findByKey inputs do not throw
    expect(store.keyStatus(root.did, 'not-valid-base64!!!', 'invalid-date')?.status).toBe('unknown');
    expect(store.findByKey('not-valid-base64!!!')).toEqual([]);
  });
});
