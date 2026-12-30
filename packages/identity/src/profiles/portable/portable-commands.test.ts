import { describe, expect, it } from 'vitest';
import {
  allowAllAuthz,
  createBus,
  createDeterministicIds,
  createFakeClock,
  createMemoryStorage,
  createRegistry,
  collectingSink,
} from '@classrup/kernel';
import {
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign,
  encodeBase64url,
} from '@classrup/security';
import { signKeyRevocationStatement } from '../../accounts/pseudonyms/index.ts';
import {
  deviceLinkSigningBytes,
  portableDocDefinitions,
  signPortableDoc,
  type DeviceKeyEntry,
} from './index.ts';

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

function makeActive(rootDid: string, dev: ReturnType<typeof makeKey>, addedAt: string, nonce: string): DeviceKeyEntry {
  return {
    publicKey: dev.pubB64,
    status: 'active',
    addedAt,
    linkNonce: nonce,
    possessionSig: encodeBase64url(dev.sign(deviceLinkSigningBytes(rootDid, dev.pubB64, nonce))),
  };
}

describe('F07.S02.M01 portable identity document commands, queries, and ports', () => {
  it('runs all 9 commands/queries including issue, receive, resolve, publish with revocations, key_set, find_by_key, key_status, and ports', async () => {
    const clock = createFakeClock(Date.parse('2026-11-04T10:00:00.000Z'));
    const ids = createDeterministicIds({ now: () => clock.now() });
    const storage = createMemoryStorage();
    const sink = collectingSink();

    const root = makeKey(41);
    const dev1 = makeKey(42);
    const dev2 = makeKey(43);
    const peer = makeKey(44);
    const peerDev = makeKey(45);
    const blockedPeer = makeKey(46);

    const ownDevices: DeviceKeyEntry[] = [makeActive(root.did, dev1, clock.iso(), 'n1')];
    const consentedRelays = new Set(['https://relay1.example.org']);
    let storeReadable = true;

    const defs = portableDocDefinitions({
      ownIdentity: () => ({
        did: root.did,
        rootDevice: true,
        pseudonym: 'Riverstone',
        deviceKeys: ownDevices,
      }),
      signWithRoot: root.sign,
      listedRelays: { listed: () => ['https://relay1.example.org', 'https://relay2.example.org'] },
      consent: { isGranted: (_p, relay) => consentedRelays.has(relay) },
      blockFilter: { isBlocked: did => did === blockedPeer.did },
      sameOwnerLink: { linked: (a, b) => (a === root.did && b === peer.did) || (a === peer.did && b === root.did) },
      isLinkageStoreReadable: () => storeReadable,
    });
    expect(defs.all).toHaveLength(9);

    const bus = createBus({
      registry: createRegistry().add(...defs.all),
      storage,
      clock,
      ids,
      authz: allowAllAuthz,
      eventSink: sink,
    });

    const userCtx = { actor: { kind: 'user' as const, id: root.did, roles: [] }, tenantId: 'v1' };
    const anonCtx = { actor: { kind: 'anonymous' as const }, tenantId: 'v1' };

    // 1. identity.portable_doc.issue (skips relay2 without consent)
    const issued = await bus.dispatch(userCtx, 'identity.portable_doc.issue', { expectedSeq: 0 }, { idempotencyKey: ids.next() });
    expect(issued.ok).toBe(true);
    if (!issued.ok) throw new Error(issued.error.code);
    const doc1 = (issued.value.value as { statement: ReturnType<typeof signPortableDoc>; skippedRelays: string[]; seq: number });
    expect(doc1.seq).toBe(1);
    expect(doc1.skippedRelays).toEqual(['https://relay2.example.org']);

    // V14: mismatching explicit relays rejected with CONFLICT_STATE
    expect(
      await bus.dispatch(
        userCtx,
        'identity.portable_doc.issue',
        { expectedSeq: 1, relays: ['https://evil.example.org'] },
        { idempotencyKey: ids.next() },
      ),
    ).toMatchObject({ ok: false, error: { code: 'CONFLICT_STATE' } });

    // 2. identity.portable_doc.get
    const fetched = await bus.query(anonCtx, 'identity.portable_doc.get', { did: root.did, includeHistory: true });
    expect(fetched.ok).toBe(true);
    if (fetched.ok) {
      expect(fetched.value.value).toMatchObject({ status: 'current' });
    }

    // 3. identity.portable_doc.receive: blocked DID dropped silently with no error
    const blockedDoc = signPortableDoc({
      authorDid: blockedPeer.did,
      sign: blockedPeer.sign,
      createdAt: clock.iso(),
      seq: 1,
      prev: null,
      payload: {
        pseudonym: 'BlockedUser',
        deviceKeys: [makeActive(blockedPeer.did, makeKey(47), clock.iso(), 'bn1')],
        revokedKeyHashes: [],
        relays: ['https://relay1.example.org'],
        issuedAt: clock.iso(),
        expiresAt: new Date(clock.now() + 180 * 86_400_000).toISOString(),
      },
    });
    const blockedRes = await bus.dispatch(
      userCtx,
      'identity.portable_doc.receive',
      { document: blockedDoc, provenance: { receivedAt: clock.iso() } },
      { idempotencyKey: ids.next() },
    );
    expect(blockedRes.ok).toBe(true);
    expect(defs.store.getCurrent(blockedPeer.did)).toBeUndefined();

    // 4. Receive peer seq 1, then forked seq 2a & seq 2b -> list_contested -> resolve with seq 3 carrying union
    const peerDoc1 = signPortableDoc({
      authorDid: peer.did,
      sign: peer.sign,
      createdAt: clock.iso(),
      seq: 1,
      prev: null,
      payload: {
        pseudonym: 'PeerOne',
        deviceKeys: [makeActive(peer.did, peerDev, clock.iso(), 'pn1'), makeActive(peer.did, dev2, clock.iso(), 'pn2')],
        revokedKeyHashes: [],
        relays: ['https://relay1.example.org'],
        issuedAt: clock.iso(),
        expiresAt: new Date(clock.now() + 180 * 86_400_000).toISOString(),
      },
    });
    expect(
      (await bus.dispatch(userCtx, 'identity.portable_doc.receive', { document: peerDoc1, provenance: { receivedAt: clock.iso() } }, { idempotencyKey: ids.next() })).ok,
    ).toBe(true);

    const forkA = signPortableDoc({
      authorDid: peer.did,
      sign: peer.sign,
      createdAt: clock.iso(),
      seq: 2,
      prev: peerDoc1.cid,
      payload: {
        pseudonym: 'PeerOneA',
        deviceKeys: [makeActive(peer.did, peerDev, clock.iso(), 'pn1')],
        revokedKeyHashes: [],
        relays: ['https://relay1.example.org'],
        issuedAt: clock.iso(),
        expiresAt: new Date(clock.now() + 180 * 86_400_000).toISOString(),
      },
    });
    const forkB = signPortableDoc({
      authorDid: peer.did,
      sign: peer.sign,
      createdAt: clock.iso(),
      seq: 2,
      prev: peerDoc1.cid,
      payload: {
        pseudonym: 'PeerOneB',
        deviceKeys: [
          makeActive(peer.did, peerDev, clock.iso(), 'pn1'),
          {
            publicKey: dev2.pubB64,
            status: 'revoked',
            addedAt: clock.iso(),
            linkNonce: 'pn2',
            revokedAt: clock.iso(),
            revokesEffectiveAt: clock.iso(),
            revokeReason: 'stolen',
          },
        ],
        revokedKeyHashes: [],
        relays: ['https://relay1.example.org'],
        issuedAt: clock.iso(),
        expiresAt: new Date(clock.now() + 180 * 86_400_000).toISOString(),
      },
    });
    await bus.dispatch(userCtx, 'identity.portable_doc.receive', { document: forkA, provenance: { receivedAt: clock.iso() } }, { idempotencyKey: ids.next() });
    await bus.dispatch(userCtx, 'identity.portable_doc.receive', { document: forkB, provenance: { receivedAt: clock.iso() } }, { idempotencyKey: ids.next() });

    // 5. list_contested
    const contested = await bus.query(userCtx, 'identity.portable_doc.list_contested', {});
    expect(contested.ok).toBe(true);
    if (contested.ok) {
      expect((contested.value.value as { items: Array<{ did: string }> }).items[0]?.did).toBe(peer.did);
    }

    // 6. resolve with seq 3 carrying branch B's revocation of dev2
    const resolving = signPortableDoc({
      authorDid: peer.did,
      sign: peer.sign,
      createdAt: clock.iso(),
      seq: 3,
      prev: forkB.cid,
      payload: {
        pseudonym: 'PeerOneResolved',
        deviceKeys: [
          makeActive(peer.did, peerDev, clock.iso(), 'pn1'),
          {
            publicKey: dev2.pubB64,
            status: 'revoked',
            addedAt: clock.iso(),
            linkNonce: 'pn2',
            revokedAt: clock.iso(),
            revokesEffectiveAt: clock.iso(),
            revokeReason: 'stolen',
          },
        ],
        revokedKeyHashes: [],
        relays: ['https://relay1.example.org'],
        issuedAt: clock.iso(),
        expiresAt: new Date(clock.now() + 180 * 86_400_000).toISOString(),
      },
    });
    const resDone = await bus.dispatch(
      userCtx,
      'identity.portable_doc.resolve',
      { did: peer.did, chosenCid: resolving.cid, expectedRevision: 2, resolvingDocument: resolving },
      { idempotencyKey: ids.next() },
    );
    expect(resDone).toMatchObject({ ok: true, value: { value: { status: 'current', seq: 3 } } });

    // 7. publish on relay with accompanying keyrevocation statement (V15)
    const peerDoc4 = signPortableDoc({
      authorDid: peer.did,
      sign: peer.sign,
      createdAt: clock.iso(),
      seq: 4,
      prev: resolving.cid,
      payload: {
        pseudonym: 'PeerOneResolved',
        deviceKeys: [
          {
            publicKey: peerDev.pubB64,
            status: 'revoked',
            addedAt: clock.iso(),
            linkNonce: 'pn1',
            revokedAt: clock.iso(),
            revokesEffectiveAt: clock.iso(),
            revokeReason: 'retired',
          },
          {
            publicKey: dev2.pubB64,
            status: 'revoked',
            addedAt: clock.iso(),
            linkNonce: 'pn2',
            revokedAt: clock.iso(),
            revokesEffectiveAt: clock.iso(),
            revokeReason: 'stolen',
          },
        ],
        revokedKeyHashes: [],
        relays: ['https://relay1.example.org'],
        issuedAt: clock.iso(),
        expiresAt: new Date(clock.now() + 180 * 86_400_000).toISOString(),
      },
    });
    const revStmt = await signKeyRevocationStatement(peer.did, peerDev.pubB64, peerDev.sign, {
      did: peer.did,
      targetPublicKey: peerDev.pubB64,
      reason: 'retired',
      revokedAt: clock.iso(),
    });
    const published = await bus.dispatch(
      anonCtx,
      'identity.portable_doc.publish',
      { document: peerDoc4, revocations: [revStmt] },
      { idempotencyKey: ids.next() },
    );
    expect(published.ok).toBe(true);
    if (published.ok) {
      expect((published.value.value as { revocationCids: string[] }).revocationCids).toEqual([revStmt.cid]);
    }

    // 8. key_set, find_by_key, key_status
    const ks = await bus.query(userCtx, 'identity.portable_doc.key_set', { did: peer.did });
    expect(ks.ok).toBe(true);
    if (ks.ok) {
      expect((ks.value.value as { revocationCids: string[] }).revocationCids).toContain(revStmt.cid);
    }

    const foundKey = await bus.query(userCtx, 'identity.portable_doc.find_by_key', { publicKey: dev1.pubB64 });
    expect(foundKey).toMatchObject({ ok: true, value: { value: { items: [{ did: root.did, status: 'active', seq: 1 }] } } });

    const kStatus = await bus.query(userCtx, 'identity.portable_doc.key_status', { did: peer.did, publicKey: peerDev.pubB64 });
    expect(kStatus).toMatchObject({ ok: true, value: { value: { status: 'revoked' } } });

    // 9. KeyLinkagePort checks SameOwnerLinkPort and fails closed if store unreadable
    expect(await defs.keyLinkagePort.linked(root.did, peer.did)).toEqual({ ok: true, value: true });
    storeReadable = false;
    expect(await defs.keyLinkagePort.linked(root.did, peer.did)).toMatchObject({
      ok: false,
      error: { code: 'DEPENDENCY_UNAVAILABLE' },
    });
  });
});
