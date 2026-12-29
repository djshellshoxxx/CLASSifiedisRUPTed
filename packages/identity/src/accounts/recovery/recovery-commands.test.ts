import { describe, expect, it } from 'vitest';
import {
  allowAllAuthz,
  createBus,
  createDeterministicIds,
  createFakeClock,
  createMemoryStorage,
  createRegistry,
  collectingSink,
  ok,
} from '@classrup/kernel';
import {
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign,
  encodeBase64url,
  type StatementSigner,
} from '@classrup/security';
import { possessionChallengeBytes } from '../pseudonyms/index.ts';
import { deviceLinkSigningBytes, signPortableDoc } from '../../profiles/portable/index.ts';
import {
  CONTESTED_WINDOW_MS,
  RECOVERY_WINDOW_MS,
  createRecoveryKitCore,
  decryptRecoveryKitCore,
  generateRecoveryWords,
  recoveryDefinitions,
  signRecoveryDispute,
  signRecoveryKitNotice,
  signRecoveryNotice,
  validateRecoveryWords,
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
    signer: (): StatementSigner => ({
      principal: didFromPublicKey(pub),
      sign: async bytes => ed25519Sign(bytes, seed),
      lock() {},
    }),
  };
}

describe('F07.S01.M03 recovery kit mnemonic crypto and all 11 recovery commands/queries', () => {
  it('validates 24-word checksums and performs real scrypt(131072,8,1) + XChaCha20-Poly1305 kit encrypt/decrypt', async () => {
    const entropy = new Uint8Array(32).fill(42);
    const words = generateRecoveryWords(entropy);
    expect(words).toHaveLength(24);
    expect(validateRecoveryWords(words).ok).toBe(true);
    expect(validateRecoveryWords(words.join('  ')).ok).toBe(true);

    // Wrong word or bad checksum rejected BEFORE scrypt (V03)
    const badWords = [...words];
    badWords[0] = badWords[0] === 'abandon' ? words[1]! : 'abandon';
    expect(validateRecoveryWords(badWords)).toMatchObject({
      ok: false,
      error: { code: 'IDENTITY_KIT_WORDS_INVALID' },
    });
    expect(validateRecoveryWords(['notaword', ...words.slice(1)])).toMatchObject({
      ok: false,
      error: { code: 'IDENTITY_KIT_WORDS_INVALID' },
    });

    const root = makeKey(7);
    const docHint = {
      did: root.did,
      seq: 1,
      cid: `sha256-${encodeBase64url(new Uint8Array(32).fill(9))}`,
      relays: ['https://relay.example.org'],
    };
    const kit = await createRecoveryKitCore({
      rootSeed: root.seed,
      words,
      docHint,
      salt: new Uint8Array(16).fill(1),
      nonce: new Uint8Array(24).fill(2),
    });
    expect(kit.ok).toBe(true);
    if (!kit.ok) throw new Error(kit.error.code);

    const decrypted = await decryptRecoveryKitCore(kit.value.core, kit.value.blobChecksum, words.join(' '));
    expect(decrypted.ok).toBe(true);
    if (decrypted.ok) {
      expect(decrypted.value).toEqual(root.seed);
    }

    // Wrong valid-checksum phrase fails with IDENTITY_KIT_CORRUPT
    const otherWords = generateRecoveryWords(new Uint8Array(32).fill(99));
    expect(await decryptRecoveryKitCore(kit.value.core, kit.value.blobChecksum, otherWords)).toMatchObject({
      ok: false,
      error: { code: 'IDENTITY_KIT_CORRUPT' },
    });
  });

  it('runs all 11 recovery commands/queries including create, verify, begin, dispute, 7d contested window, complete, cancel, and kit notices', async () => {
    const clock = createFakeClock(Date.parse('2026-11-04T10:00:00.000Z'));
    const ids = createDeterministicIds({ now: () => clock.now() });
    const storage = createMemoryStorage();
    const sink = collectingSink();

    const root = makeKey(31);
    const oldDev = makeKey(32);
    const newDev = makeKey(33);
    const accountId = ids.next();
    const words = generateRecoveryWords(new Uint8Array(32).fill(55));
    const core = {
      kdf: { name: 'scrypt', N: 131072, r: 8, p: 1, saltB64: encodeBase64url(new Uint8Array(16).fill(1)) },
      cipher: { name: 'xchacha20poly1305', nonceB64: encodeBase64url(new Uint8Array(24).fill(2)) },
      encryptedAccountKey: encodeBase64url(new Uint8Array(48).fill(3)),
      verifierPublicKey: encodeBase64url(new Uint8Array(32).fill(4)),
      docHint: {
        did: root.did,
        seq: 1,
        cid: `sha256-${encodeBase64url(new Uint8Array(32).fill(5))}`,
        relays: ['https://relay.example.org'],
      },
    };
    const latestDoc = signPortableDoc({
      authorDid: root.did,
      sign: root.sign,
      createdAt: clock.iso(),
      seq: 1,
      prev: null,
      payload: {
        pseudonym: 'Riverstone',
        deviceKeys: [
          {
            publicKey: oldDev.pubB64,
            status: 'active',
            addedAt: clock.iso(),
            linkNonce: 'old-n',
            possessionSig: encodeBase64url(oldDev.sign(deviceLinkSigningBytes(root.did, oldDev.pubB64, 'old-n'))),
          },
        ],
        revokedKeyHashes: [],
        relays: ['https://relay.example.org'],
        issuedAt: clock.iso(),
        expiresAt: new Date(clock.now() + 180 * 86_400_000).toISOString(),
      },
    });

    const recordedNotices: string[] = [];
    const recordedDisputes: string[] = [];
    const defs = recoveryDefinitions({
      localAccount: () => ({ accountId, did: root.did }),
      currentDeviceSigner: () => ({ publicKey: oldDev.pubB64, did: oldDev.did, sign: oldDev.sign }),
      decryptKit: async (_core, _sum, w) => {
        const valid = validateRecoveryWords(w);
        return valid.ok ? ok(new Uint8Array(root.seed)) : valid;
      },
      revokeDeviceKeys: (_ctx, params) => ok({ revokedDeviceKeyIds: params.publicKeys, statementCids: [`sha256-${encodeBase64url(new Uint8Array(32).fill(8))}`] }),
      portablePort: {
        recordRecoveryNotice: n => recordedNotices.push(n.noticeCid),
        recordRecoveryDispute: d => {
          recordedDisputes.push(d.disputeCid);
          return ok(undefined);
        },
        activeDeviceDidsFor: () => new Set([oldDev.did, newDev.did]),
        isDeviceKeyActive: (_did, pub) => pub === oldDev.pubB64,
      },
    });
    expect(defs.all).toHaveLength(11);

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

    // Compute exact blobChecksum via createKit validation
    const { computeKitCoreChecksum } = await import('./index.ts');
    const blobChecksum = computeKitCoreChecksum(core);

    // 1. create_kit (1st and 2nd -> supersedes 1st)
    const k1 = await bus.dispatch(
      userCtx,
      'identity.recovery.create_kit',
      {
        ...core,
        blobChecksum,
        confirmedWordIndexes: [1, 7, 19],
        storedSeparately: true,
        backupLabel: 'Fireproof safe',
      },
      { idempotencyKey: ids.next() },
    );
    expect(k1.ok).toBe(true);
    if (!k1.ok) throw new Error(k1.error.code);
    const kit1Id = (k1.value.value as { kitId: string }).kitId;

    const k2 = await bus.dispatch(
      userCtx,
      'identity.recovery.create_kit',
      {
        ...core,
        blobChecksum,
        confirmedWordIndexes: [2, 8, 20],
        storedSeparately: true,
      },
      { idempotencyKey: ids.next() },
    );
    expect(k2.ok).toBe(true);
    if (!k2.ok) throw new Error(k2.error.code);
    expect((k2.value.value as { supersededKitId?: string }).supersededKitId).toBe(kit1Id);
    const kit2Id = (k2.value.value as { kitId: string }).kitId;

    // 2. verify_kit
    const ver = await bus.dispatch(
      userCtx,
      'identity.recovery.verify_kit',
      { kitId: kit2Id, words, kitFileChecksum: blobChecksum },
      { idempotencyKey: ids.next() },
    );
    expect(ver.ok).toBe(true);

    // 3. get_status never leaks encryptedAccountKey blob
    const status = await bus.query(userCtx, 'identity.recovery.get_status', {});
    expect(status.ok).toBe(true);
    if (status.ok) {
      expect(JSON.stringify(status.value.value)).not.toContain(core.encryptedAccountKey);
    }

    // 4. begin recovery with QR core & pasted words
    const linkNonce = 'rec-nonce-1';
    const posSig = encodeBase64url(newDev.sign(possessionChallengeBytes(root.did, newDev.pubB64, linkNonce)));
    const began = await bus.dispatch(
      anonCtx,
      'identity.recovery.begin',
      {
        kitQr: { core, blobChecksum },
        words: words.join(' '),
        newDevicePublicKey: newDev.pubB64,
        possessionSig: posSig,
        linkNonce,
        newDeviceLabel: 'New Phone',
        revokeOthers: true,
        latestDoc,
      },
      { idempotencyKey: ids.next() },
    );
    expect(began.ok).toBe(true);
    if (!began.ok) throw new Error(began.error.code);
    const beganVal = began.value.value as { kitId: string; noticeStatementCid: string; mode: string };
    expect(beganVal.mode).toBe('full');

    // 5. complete before 72h fails with IDENTITY_RECOVERY_WINDOW_OPEN
    clock.advance(RECOVERY_WINDOW_MS - 60_000);
    expect(
      await bus.dispatch(userCtx, 'identity.recovery.complete', { kitId: beganVal.kitId, expectedRevision: 3 }, { idempotencyKey: ids.next() }),
    ).toMatchObject({ ok: false, error: { code: 'IDENTITY_RECOVERY_WINDOW_OPEN' } });

    // 6. receive_dispute from oldDev contests recovery and extends wait to 7 days
    const disputeStmt = await signRecoveryDispute(oldDev.signer(), {
      did: root.did,
      noticeCid: beganVal.noticeStatementCid,
      signerDid: oldDev.did,
      reason: 'not_me',
      issuedAt: clock.iso(),
    });
    const recDispute = await bus.dispatch(
      userCtx,
      'identity.recovery.receive_dispute',
      { statement: disputeStmt, provenance: { receivedAt: clock.iso() } },
      { idempotencyKey: ids.next() },
    );
    expect(recDispute).toMatchObject({ ok: true, value: { value: { effect: 'kit_contested' } } });

    // At 72h it is STILL blocked because contested extends to 7 days
    clock.advance(120_000);
    expect(
      await bus.dispatch(userCtx, 'identity.recovery.complete', { kitId: beganVal.kitId, expectedRevision: 4 }, { idempotencyKey: ids.next() }),
    ).toMatchObject({ ok: false, error: { code: 'IDENTITY_RECOVERY_WINDOW_OPEN' } });

    // 7. At 7 days contested recovery completes with contested: true
    clock.advance(CONTESTED_WINDOW_MS - RECOVERY_WINDOW_MS);
    const completed = await bus.dispatch(
      userCtx,
      'identity.recovery.complete',
      { kitId: beganVal.kitId, expectedRevision: 4 },
      { idempotencyKey: ids.next() },
    );
    expect(completed.ok).toBe(true);
    if (completed.ok) {
      expect(completed.value.value).toMatchObject({ contested: true, revokedDeviceKeyIds: [oldDev.pubB64] });
    }

    // 8. receive_notice -> dispute & acknowledge on another notice
    const notice2 = await signRecoveryNotice(root.signer(), {
      did: root.did,
      newDevicePublicKey: newDev.pubB64,
      notBeforeClaim: new Date(clock.now() + RECOVERY_WINDOW_MS).toISOString(),
      issuedAt: clock.iso(),
    });
    const obsRes = await bus.dispatch(
      userCtx,
      'identity.recovery.receive_notice',
      { statement: notice2, provenance: { receivedAt: clock.iso() } },
      { idempotencyKey: ids.next() },
    );
    expect(obsRes).toMatchObject({ ok: true, value: { value: { status: 'observed' } } });
    expect(recordedNotices).toContain(notice2.cid);

    const dispRes = await bus.dispatch(
      userCtx,
      'identity.recovery.dispute',
      { noticeCid: notice2.cid, reason: 'not_me' },
      { idempotencyKey: ids.next() },
    );
    expect(dispRes.ok).toBe(true);
    expect(recordedDisputes.length).toBeGreaterThanOrEqual(1);

    // Advance 25h so another notice isn't rate-limited, then acknowledge it
    clock.advance(25 * 3_600_000);
    const notice3 = await signRecoveryNotice(root.signer(), {
      did: root.did,
      newDevicePublicKey: newDev.pubB64,
      notBeforeClaim: new Date(clock.now() + RECOVERY_WINDOW_MS).toISOString(),
      issuedAt: clock.iso(),
    });
    await bus.dispatch(
      userCtx,
      'identity.recovery.receive_notice',
      { statement: notice3, provenance: { receivedAt: clock.iso() } },
      { idempotencyKey: ids.next() },
    );
    const ackRes = await bus.dispatch(
      userCtx,
      'identity.recovery.acknowledge',
      { noticeCid: notice3.cid },
      { idempotencyKey: ids.next() },
    );
    expect(ackRes).toMatchObject({ ok: true, value: { value: { status: 'accepted' } } });

    // 9. receive_kit_notice emits federated kit_created with origin other_device
    const kitNotice = await signRecoveryKitNotice(root.did, oldDev.pubB64, oldDev.sign, {
      did: root.did,
      kitId: ids.next(),
      createdAtClaim: clock.iso(),
    });
    const kitNotRes = await bus.dispatch(
      userCtx,
      'identity.recovery.receive_kit_notice',
      { statement: kitNotice, provenance: { receivedAt: clock.iso() } },
      { idempotencyKey: ids.next() },
    );
    expect(kitNotRes.ok).toBe(true);
    if (kitNotRes.ok) {
      expect(kitNotRes.value.events[0]?.actor.kind).toBe('federated');
      expect(kitNotRes.value.events[0]?.payload).toMatchObject({ origin: 'other_device' });
    }

    // 10. cancel flow on a newly begun recovery
    const began2 = await bus.dispatch(
      anonCtx,
      'identity.recovery.begin',
      {
        kitQr: { core, blobChecksum },
        words,
        newDevicePublicKey: newDev.pubB64,
        possessionSig: posSig,
        linkNonce,
        newDeviceLabel: 'Spare Phone',
        revokeOthers: false,
        allowUnknownDeviceList: true,
      },
      { idempotencyKey: ids.next() },
    );
    expect(began2.ok).toBe(true);
    if (began2.ok) {
      const kId = (began2.value.value as { kitId: string }).kitId;
      const cancelled = await bus.dispatch(
        userCtx,
        'identity.recovery.cancel',
        { kitId: kId, expectedRevision: 1 },
        { idempotencyKey: ids.next() },
      );
      expect(cancelled.ok).toBe(true);
    }
  });
});
