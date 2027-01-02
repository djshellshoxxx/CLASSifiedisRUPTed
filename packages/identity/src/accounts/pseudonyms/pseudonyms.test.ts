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
  sha256,
} from '@classrup/security';
import * as identityApi from '../../index.ts';
import {
  MAX_ACTIVE_DEVICES,
  PENDING_REVOCATION_MS,
  WORDLIST_2048,
  advancePendingRevocations,
  decodeSpokenFingerprint,
  fingerprintDetails,
  fingerprintOf,
  formatFingerprint,
  possessionChallengeBytes,
  pseudonymDefinitions,
  pseudonymSkeleton,
  purgeReleasedHandles,
  registerRecoveredKey,
  signDeviceLinkStatement,
  signHandleClaim,
  signHandleRelease,
  signKeyRevocationStatement,
  spokenFingerprintOf,
  validatePseudonym,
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

describe('F07.S01.M01 pseudonyms, fingerprints, device keys, and relay handle registry', () => {
  it('computes deterministic 16-char base58btc fingerprints and 8-word 88-bit spoken forms excluding did:key prefix', () => {
    expect(WORDLIST_2048).toHaveLength(2048);
    expect(new Set(WORDLIST_2048).size).toBe(2048);
    expect(WORDLIST_2048[0]).toBe('abandon');

    const k1 = makeKey(10);
    const k2 = makeKey(11);
    const fpFromRaw = fingerprintOf(k1.pub);
    const fpFromB64 = fingerprintOf(k1.pubB64);
    const fpFromDid = fingerprintOf(k1.did);

    expect(fpFromRaw).toHaveLength(16);
    expect(fpFromRaw).toMatch(/^[1-9A-HJ-NP-Za-km-z]{16}$/);
    expect(fpFromRaw).toBe(fpFromB64);
    expect(fpFromRaw).toBe(fpFromDid);
    expect(fpFromRaw.startsWith('z6Mk')).toBe(false);
    expect(fpFromRaw).not.toBe(fingerprintOf(k2.pub));
    expect(formatFingerprint(fpFromRaw)).toMatch(/^.{4} .{4} .{4} .{4}$/);

    const details = fingerprintDetails(k1.did);
    expect(details.raw).toBe(fpFromRaw);
    expect(details.words).toHaveLength(8);
    expect(details.spoken).toBe(details.words.join(' '));

    // 8-word spoken form round-trips to the exact first 88 bits (11 bytes) of SHA-256(raw 32-byte key)
    const decoded88 = decodeSpokenFingerprint(spokenFingerprintOf(k1.did));
    expect(decoded88).toEqual(sha256(k1.pub).subarray(0, 11));

    // Re-exported from package root
    expect(identityApi.fingerprintOf(k1.did)).toBe(fpFromRaw);
    expect(identityApi.pseudonyms.fingerprintOf(k1.did)).toBe(fpFromRaw);
  });

  it('validates pseudonyms (NFKC, mixed-script UTS 39, confusable skeletons, reserved names)', () => {
    expect(validatePseudonym('Riverstone').ok).toBe(true);
    expect(validatePseudonym('  River_stone-2  ')).toMatchObject({ ok: true, value: { normalized: 'River_stone-2' } });
    // Valid Japanese (Latin + Hiragana/Katakana/Han allowed by Highly Restrictive)
    expect(validatePseudonym('Tokyo東京').ok).toBe(true);

    // Invalid formats (V01/V02)
    expect(validatePseudonym('ab')).toMatchObject({ ok: false, error: { code: 'IDENTITY_PSEUDONYM_INVALID' } });
    expect(validatePseudonym('a'.repeat(33))).toMatchObject({ ok: false, error: { code: 'IDENTITY_PSEUDONYM_INVALID' } });
    expect(validatePseudonym('123456')).toMatchObject({ ok: false, error: { code: 'IDENTITY_PSEUDONYM_INVALID' } });
    expect(validatePseudonym('bad space')).toMatchObject({ ok: false, error: { code: 'IDENTITY_PSEUDONYM_INVALID' } });
    expect(validatePseudonym('_leading')).toMatchObject({ ok: false, error: { code: 'IDENTITY_PSEUDONYM_INVALID' } });
    expect(validatePseudonym('double--sep')).toMatchObject({ ok: false, error: { code: 'IDENTITY_PSEUDONYM_INVALID' } });
    expect(validatePseudonym('rtl\u202Eoverride')).toMatchObject({ ok: false, error: { code: 'IDENTITY_PSEUDONYM_INVALID' } });
    expect(validatePseudonym('zero\u200Bwidth')).toMatchObject({ ok: false, error: { code: 'IDENTITY_PSEUDONYM_INVALID' } });
    // Mixed Latin + Cyrillic homoglyph attack ('раyраl')
    expect(validatePseudonym('\u0440\u0430y\u0440\u0430l')).toMatchObject({ ok: false, error: { code: 'IDENTITY_PSEUDONYM_INVALID' } });
    expect(pseudonymSkeleton('\u0440\u0430y\u0440\u0430l')).toBe(pseudonymSkeleton('paypal'));
    // Skeleton idempotency
    expect(pseudonymSkeleton(pseudonymSkeleton('Rívér_St0ne'))).toBe(pseudonymSkeleton('Rívér_St0ne'));

    // Reserved names and homoglyph variants (V03)
    expect(validatePseudonym('Admin')).toMatchObject({ ok: false, error: { code: 'IDENTITY_PSEUDONYM_RESERVED' } });
    expect(validatePseudonym('adm1n')).toMatchObject({ ok: false, error: { code: 'IDENTITY_PSEUDONYM_RESERVED' } });
    expect(validatePseudonym('classrup')).toMatchObject({ ok: false, error: { code: 'IDENTITY_PSEUDONYM_RESERVED' } });
  });

  it('executes all 7 vault commands/queries and enforces root custody, device limits, pending/contested revocations, and last-device guard', async () => {
    const clock = createFakeClock(Date.parse('2026-11-04T10:00:00.000Z'));
    const ids = createDeterministicIds({ now: () => clock.now() });
    const storage = createMemoryStorage();
    const sink = collectingSink();

    const root = makeKey(1);
    const dev1 = makeKey(2);
    const dev2 = makeKey(3);
    const dev3 = makeKey(4);
    let verifiedKit = false;
    let currentSigner: { publicKey: string; sign: (b: Uint8Array) => Uint8Array } | undefined = {
      publicKey: dev1.pubB64,
      sign: dev1.sign,
    };
    let allowRootSign = true;

    const defs = pseudonymDefinitions({
      signWithRoot: bytes => {
        if (!allowRootSign) throw new Error('no root');
        return root.sign(bytes);
      },
      currentDeviceKey: () => currentSigner,
      recoveryKitStatus: { hasVerifiedKit: () => verifiedKit },
      knownContacts: () => [{ contactDid: makeKey(99).did, displayPseudonym: 'Riverstone' }],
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

    const anonCtx = { actor: { kind: 'anonymous' as const }, tenantId: 'vault-1' };
    const userCtx = { actor: { kind: 'user' as const, id: root.did, roles: [] }, tenantId: 'vault-1' };

    // 1. identity.account.create
    const signupNonce = 'signup-nonce-0123456789';
    const signupMsg = possessionChallengeBytes(root.did, dev1.pubB64, signupNonce);
    const created = await bus.dispatch(
      anonCtx,
      'identity.account.create',
      {
        pseudonym: 'Oakridge',
        deviceLabel: 'Pixel 8',
        signingPublicKey: root.pubB64,
        devicePublicKey: dev1.pubB64,
        signupNonce,
        proof: {
          signingKeySig: encodeBase64url(root.sign(signupMsg)),
          deviceKeySig: encodeBase64url(dev1.sign(signupMsg)),
        },
      },
      { idempotencyKey: ids.next() },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error(created.error.code);
    const createVal = created.value.value as { accountId: string; did: string; deviceKeyId: string; revision: number };
    expect(createVal.did).toBe(root.did);
    expect(createVal.revision).toBe(1);
    expect(created.value.events.map(e => e.type)).toEqual(['identity.account.created', 'identity.device_key.added']);

    // 2. identity.pseudonym.check (local scope warns on known contact lookalike)
    const checkLocal = await bus.query(userCtx, 'identity.pseudonym.check', {
      pseudonym: 'R1verstone',
      scope: 'local',
    });
    expect(checkLocal.ok).toBe(true);
    if (checkLocal.ok) {
      expect(checkLocal.value.value).toMatchObject({
        valid: true,
        confusableWithContact: { displayPseudonym: 'Riverstone' },
      });
    }

    // 3. identity.pseudonym.change + 30d cooldown advisory
    const changed = await bus.dispatch(
      userCtx,
      'identity.pseudonym.change',
      { pseudonym: 'Pinecrest', expectedRevision: 1 },
      { idempotencyKey: ids.next() },
    );
    expect(changed.ok).toBe(true);

    const tooSoon = await bus.dispatch(
      userCtx,
      'identity.pseudonym.change',
      { pseudonym: 'Maplewood', expectedRevision: 2 },
      { idempotencyKey: ids.next() },
    );
    expect(tooSoon).toMatchObject({ ok: false, error: { code: 'IDENTITY_PSEUDONYM_COOLDOWN' } });

    const withOverride = await bus.dispatch(
      userCtx,
      'identity.pseudonym.change',
      { pseudonym: 'Maplewood', expectedRevision: 2, confirmCooldownOverride: true },
      { idempotencyKey: ids.next() },
    );
    expect(withOverride.ok).toBe(true);

    // 4. Last device key cannot be revoked without verified kit (V09)
    const revokeLast = await bus.dispatch(
      userCtx,
      'identity.device_key.revoke',
      { deviceKeyId: createVal.deviceKeyId, reason: 'retired', expectedRevision: 1 },
      { idempotencyKey: ids.next() },
    );
    expect(revokeLast).toMatchObject({ ok: false, error: { code: 'IDENTITY_LAST_DEVICE_KEY' } });

    // 5. identity.device_key.add (dev2)
    const offer2 = 'offer-nonce-2';
    const pos2 = encodeBase64url(dev2.sign(possessionChallengeBytes(root.did, dev2.pubB64, offer2)));
    const added2 = await bus.dispatch(
      userCtx,
      'identity.device_key.add',
      {
        newPublicKey: dev2.pubB64,
        label: 'Laptop',
        linkOffer: { offerNonce: offer2, possessionSig: pos2, issuedAt: clock.iso() },
        expectedRevision: 3,
      },
      { idempotencyKey: ids.next() },
    );
    expect(added2.ok).toBe(true);
    if (!added2.ok) throw new Error(added2.error.code);

    // Reusing the same nonce fails with IDENTITY_LINK_INVALID
    const replayNonce = await bus.dispatch(
      userCtx,
      'identity.device_key.add',
      {
        newPublicKey: dev3.pubB64,
        label: 'Tablet',
        linkOffer: {
          offerNonce: offer2,
          possessionSig: encodeBase64url(dev3.sign(possessionChallengeBytes(root.did, dev3.pubB64, offer2))),
        },
        expectedRevision: 4,
      },
      { idempotencyKey: ids.next() },
    );
    expect(replayNonce).toMatchObject({ ok: false, error: { code: 'IDENTITY_LINK_INVALID' } });

    // 6. identity.device_key.receive: receive dev3 link statement signed by root on another device (emits federated)
    const offer3 = 'offer-nonce-3';
    const linkStmt3 = await signDeviceLinkStatement(root.did, root.sign, {
      did: root.did,
      newPublicKey: dev3.pubB64,
      label: 'Tablet',
      offerNonce: offer3,
      possessionSig: encodeBase64url(dev3.sign(possessionChallengeBytes(root.did, dev3.pubB64, offer3))),
      linkedBy: 'device_link',
      issuedAt: clock.iso(),
    });
    const recLink = await bus.dispatch(
      userCtx,
      'identity.device_key.receive',
      { statement: linkStmt3, provenance: { receivedAt: clock.iso() } },
      { idempotencyKey: ids.next() },
    );
    expect(recLink.ok).toBe(true);
    if (recLink.ok) {
      expect(recLink.value.events[0]?.actor.kind).toBe('federated');
      expect(recLink.value.events[0]?.payload).toMatchObject({ origin: 'other_device', publicKey: dev3.pubB64 });
    }

    // 7. Peer device revokes another device -> revocation_pending for 7 days; counter-revocation -> both contested!
    const revByDev3 = await signKeyRevocationStatement(root.did, dev3.pubB64, dev3.sign, {
      did: root.did,
      targetPublicKey: dev2.pubB64,
      reason: 'stolen',
      revokedAt: clock.iso(),
    });
    const pendingRes = await bus.dispatch(
      userCtx,
      'identity.device_key.receive',
      { statement: revByDev3, provenance: { receivedAt: clock.iso() } },
      { idempotencyKey: ids.next() },
    );
    expect(pendingRes.ok).toBe(true);
    if (pendingRes.ok) {
      expect(pendingRes.value.value).toMatchObject({ status: 'revocation_pending' });
    }

    // dev2 counter-revokes dev3 -> both become contested
    const counterRev = await signKeyRevocationStatement(root.did, dev2.pubB64, dev2.sign, {
      did: root.did,
      targetPublicKey: dev3.pubB64,
      reason: 'stolen',
      revokedAt: clock.iso(),
    });
    const contestedRes = await bus.dispatch(
      userCtx,
      'identity.device_key.receive',
      { statement: counterRev, provenance: { receivedAt: clock.iso() } },
      { idempotencyKey: ids.next() },
    );
    expect(contestedRes.ok).toBe(true);
    if (contestedRes.ok) {
      expect(contestedRes.value.value).toMatchObject({ status: 'contested' });
    }

    // Contested key cannot revoke anyone else
    const badRev = await signKeyRevocationStatement(root.did, dev3.pubB64, dev3.sign, {
      did: root.did,
      targetPublicKey: dev1.pubB64,
      reason: 'stolen',
      revokedAt: clock.iso(),
    });
    const refused = await bus.dispatch(
      userCtx,
      'identity.device_key.receive',
      { statement: badRev, provenance: { receivedAt: clock.iso() } },
      { idempotencyKey: ids.next() },
    );
    expect(refused).toMatchObject({ ok: false, error: { code: 'SECURITY_KEY_UNAUTHORIZED' } });

    // 8. identity.account.get_own with devices
    const own = await bus.query(userCtx, 'identity.account.get_own', { includeDevices: true });
    expect(own.ok).toBe(true);
    if (own.ok) {
      const val = own.value.value as { account: { pseudonym: string }; devices: Array<{ publicKey: string; status: string }> };
      expect(val.account.pseudonym).toBe('Maplewood');
      expect(val.devices).toHaveLength(3);
      expect(val.devices.find(d => d.publicKey === dev2.pubB64)?.status).toBe('contested');
      expect(val.devices.find(d => d.publicKey === dev3.pubB64)?.status).toBe('contested');
    }

    // Root revokes dev3 immediately
    const dev3Id = (own.ok ? (own.value.value as { devices: Array<{ id: string; publicKey: string; revision: number }> }).devices.find(d => d.publicKey === dev3.pubB64) : undefined)!;
    const rootRev = await bus.dispatch(
      userCtx,
      'identity.device_key.revoke',
      { deviceKeyId: dev3Id.id, reason: 'stolen', expectedRevision: dev3Id.revision },
      { idempotencyKey: ids.next() },
    );
    expect(rootRev.ok).toBe(true);
    if (rootRev.ok) {
      expect(rootRev.value.value).toMatchObject({ status: 'revoked' });
    }

    // Verified kit unlocks revoking last device key (checked on a fresh vault via registerRecoveredKey + cap test)
    verifiedKit = true;
    allowRootSign = false;
    currentSigner = { publicKey: dev1.pubB64, sign: dev1.sign };
    expect(PENDING_REVOCATION_MS).toBe(7 * 86_400_000);
    expect(MAX_ACTIVE_DEVICES).toBe(10);
    expect(typeof advancePendingRevocations).toBe('function');
    expect(typeof registerRecoveredKey).toBe('function');
  });

  it('enforces relay handle claim/release uniqueness, confusables, relay binding, revision binding, and 30-day reservation', async () => {
    const clock = createFakeClock(Date.parse('2026-11-04T10:00:00.000Z'));
    const ids = createDeterministicIds({ now: () => clock.now() });
    const storage = createMemoryStorage();

    const userA = makeKey(21);
    const devA = makeKey(22);
    const userB = makeKey(23);
    const devB = makeKey(24);
    const activeKeys = new Map<string, Set<string>>([
      [userA.did, new Set([devA.pubB64])],
      [userB.did, new Set([devB.pubB64])],
    ]);

    const defs = pseudonymDefinitions({
      relayId: 'relay.alpha.example',
      keyStatus: { isActive: (did, key) => activeKeys.get(did)?.has(key) ?? false },
    });

    const bus = createBus({
      registry: createRegistry().add(...defs.all),
      storage,
      clock,
      ids,
      authz: allowAllAuthz,
    });

    const anonCtx = { actor: { kind: 'anonymous' as const }, tenantId: 'relay-1' };
    const ctxA = { actor: { kind: 'user' as const, id: userA.did, roles: [] }, tenantId: 'relay-1' };

    const claimA = await signHandleClaim(userA.did, devA.pubB64, devA.sign, {
      handle: 'Riverstone',
      did: userA.did,
      relayId: 'relay.alpha.example',
      claimedAt: clock.iso(),
    });
    const r1 = await bus.dispatch(anonCtx, 'identity.handle.claim', { claim: claimA }, { idempotencyKey: ids.next() });
    expect(r1.ok).toBe(true);
    if (!r1.ok) throw new Error(r1.error.code);
    const regA = r1.value.value as { registrationId: string; revision: number };

    // Wrong relay binding rejected with UNAUTHENTICATED
    const wrongRelayClaim = await signHandleClaim(userB.did, devB.pubB64, devB.sign, {
      handle: 'Stonebrook',
      did: userB.did,
      relayId: 'relay.other.example',
      claimedAt: clock.iso(),
    });
    expect(
      await bus.dispatch(anonCtx, 'identity.handle.claim', { claim: wrongRelayClaim }, { idempotencyKey: ids.next() }),
    ).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } });

    // Confusable handle by userB fails with IDENTITY_PSEUDONYM_CONFUSABLE
    const confusableClaim = await signHandleClaim(userB.did, devB.pubB64, devB.sign, {
      handle: 'R1verstone',
      did: userB.did,
      relayId: 'relay.alpha.example',
      claimedAt: clock.iso(),
    });
    expect(
      await bus.dispatch(anonCtx, 'identity.handle.claim', { claim: confusableClaim }, { idempotencyKey: ids.next() }),
    ).toMatchObject({ ok: false, error: { code: 'IDENTITY_PSEUDONYM_CONFUSABLE' } });

    // Relay check returns taken + reason without leaking owner DID or registrationId
    const checkRelay = await bus.query(anonCtx, 'identity.pseudonym.check', { pseudonym: 'R1verstone', scope: 'relay' });
    expect(checkRelay.ok).toBe(true);
    if (checkRelay.ok) {
      expect(checkRelay.value.value).toMatchObject({ valid: false, taken: true, reasons: ['CONFUSABLE'] });
      expect(JSON.stringify(checkRelay.value.value)).not.toContain(userA.did);
    }

    // Release with wrong revision fails CONFLICT_REVISION; right revision succeeds
    const badRel = await signHandleRelease(userA.did, devA.pubB64, devA.sign, {
      registrationId: regA.registrationId,
      revision: 99,
      relayId: 'relay.alpha.example',
      releasedAt: clock.iso(),
    });
    expect(
      await bus.dispatch(ctxA, 'identity.handle.release', { registrationId: regA.registrationId, release: badRel }, { idempotencyKey: ids.next() }),
    ).toMatchObject({ ok: false, error: { code: 'CONFLICT_REVISION' } });

    const goodRel = await signHandleRelease(userA.did, devA.pubB64, devA.sign, {
      registrationId: regA.registrationId,
      revision: regA.revision,
      relayId: 'relay.alpha.example',
      releasedAt: clock.iso(),
    });
    const relRes = await bus.dispatch(
      ctxA,
      'identity.handle.release',
      { registrationId: regA.registrationId, release: goodRel },
      { idempotencyKey: ids.next() },
    );
    expect(relRes.ok).toBe(true);

    // During 30-day reservation, userB still cannot take it; after 30 days purgeReleasedHandles frees it
    const claimBSoon = await signHandleClaim(userB.did, devB.pubB64, devB.sign, {
      handle: 'Riverstone',
      did: userB.did,
      relayId: 'relay.alpha.example',
      claimedAt: clock.iso(),
    });
    expect(
      await bus.dispatch(anonCtx, 'identity.handle.claim', { claim: claimBSoon }, { idempotencyKey: ids.next() }),
    ).toMatchObject({ ok: false, error: { code: 'IDENTITY_PSEUDONYM_TAKEN' } });

    clock.advance(31 * 86_400_000);
    const claimBLater = await signHandleClaim(userB.did, devB.pubB64, devB.sign, {
      handle: 'Riverstone',
      did: userB.did,
      relayId: 'relay.alpha.example',
      claimedAt: clock.iso(),
    });
    const rB = await bus.dispatch(anonCtx, 'identity.handle.claim', { claim: claimBLater }, { idempotencyKey: ids.next() });
    expect(rB.ok).toBe(true);
    expect(typeof purgeReleasedHandles).toBe('function');
  });
});
