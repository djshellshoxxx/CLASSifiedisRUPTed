import { describe, expect, it } from 'vitest';
import {
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign,
  encodeBase64url,
  type StatementSigner,
} from '@classrup/security';
import * as identityApi from '../../index.ts';
import {
  CONTESTED_WINDOW_MS,
  RECOVERY_BACKOFF_BASE_MS,
  RECOVERY_BACKOFF_FAILURES,
  RECOVERY_BACKOFF_MAX_MS,
  RECOVERY_WINDOW_MS,
  assertCanCompleteRecovery,
  computeKitCoreChecksum,
  createHourlyPublicUuidV7,
  createRecoveryBackoff,
  isHourlyPublicUuidV7,
  signRecoveryDispute,
  signRecoveryNotice,
  validateRecoveryKitCore,
  verifyRecoveryDispute,
  verifyRecoveryNotice,
  type RecoveryKitCore,
} from './index.ts';

function makeSigner(seedByte: number): StatementSigner {
  const seed = new Uint8Array(32).fill(seedByte);
  const pub = ed25519GetPublicKey(seed);
  const principal = didFromPublicKey(pub);
  return {
    principal,
    sign: async bytes => ed25519Sign(bytes, seed),
    lock() {},
  };
}

const b64 = (len: number, fill = 1) => encodeBase64url(new Uint8Array(len).fill(fill));

function validCore(did: string): RecoveryKitCore {
  return {
    kdf: { name: 'scrypt', N: 131072, r: 8, p: 1, saltB64: b64(16, 1) },
    cipher: { name: 'xchacha20poly1305', nonceB64: b64(24, 2) },
    encryptedAccountKey: b64(48, 3),
    verifierPublicKey: b64(32, 4),
    docHint: { did, seq: 1, cid: `sha256-${b64(32, 5)}`, relays: ['https://relay.example.org'] },
  };
}

describe('F07.S01.M03 account recovery contracts and CTR-ID-001:ID-8 hourly UUIDv7', () => {
  it('re-exports recovery namespace from identity package root', () => {
    expect(identityApi.recovery.RECOVERY_WINDOW_MS).toBe(72 * 3_600_000);
    expect(identityApi.recovery.createHourlyPublicUuidV7).toBe(createHourlyPublicUuidV7);
  });

  it('validates recovery kit core parameters and checksum (V01/V04)', () => {
    const root = makeSigner(1);
    const core = validCore(root.principal);
    const checksum = computeKitCoreChecksum(core);
    expect(validateRecoveryKitCore(core, checksum).ok).toBe(true);

    // Corrupted checksum -> IDENTITY_KIT_CORRUPT
    expect(validateRecoveryKitCore(core, '0'.repeat(64))).toMatchObject({
      ok: false,
      error: { code: 'IDENTITY_KIT_CORRUPT' },
    });

    // Weak KDF N -> IDENTITY_KIT_PARAMS_INVALID
    const weakKdf = { ...core, kdf: { ...core.kdf, N: 16384 } };
    expect(validateRecoveryKitCore(weakKdf, computeKitCoreChecksum(weakKdf as RecoveryKitCore))).toMatchObject({
      ok: false,
      error: { code: 'IDENTITY_KIT_PARAMS_INVALID' },
    });

    // Short nonce (12 bytes instead of 24) -> IDENTITY_KIT_PARAMS_INVALID
    const shortNonce = { ...core, cipher: { ...core.cipher, nonceB64: b64(12, 2) } };
    expect(validateRecoveryKitCore(shortNonce, computeKitCoreChecksum(shortNonce as RecoveryKitCore))).toMatchObject({
      ok: false,
      error: { code: 'IDENTITY_KIT_PARAMS_INVALID' },
    });
  });

  it('enforces 72h recovery window and 7d contested window (V06)', () => {
    const t0 = Date.parse('2026-12-19T00:00:00.000Z');
    const requestedAt = new Date(t0).toISOString();
    expect(assertCanCompleteRecovery(requestedAt, t0 + RECOVERY_WINDOW_MS - 1, false)).toMatchObject({
      ok: false,
      error: { code: 'IDENTITY_RECOVERY_WINDOW_OPEN' },
    });
    expect(assertCanCompleteRecovery(requestedAt, t0 + RECOVERY_WINDOW_MS, false).ok).toBe(true);

    // When contested, extends to 7 days
    expect(assertCanCompleteRecovery(requestedAt, t0 + RECOVERY_WINDOW_MS, true)).toMatchObject({
      ok: false,
      error: { code: 'IDENTITY_RECOVERY_WINDOW_OPEN' },
    });
    expect(assertCanCompleteRecovery(requestedAt, t0 + CONTESTED_WINDOW_MS, true).ok).toBe(true);
  });

  it('verifies root-signed recovery notices and active-device-signed disputes (V09)', async () => {
    const root = makeSigner(1);
    const oldDevice = makeSigner(2);
    const newDevice = makeSigner(3);
    const revokedDevice = makeSigner(4);

    const notice = await signRecoveryNotice(root, {
      did: root.principal,
      newDevicePublicKey: b64(32, 33),
      notBeforeClaim: '2026-12-22T00:00:00.000Z',
      issuedAt: '2026-12-19T00:00:00.000Z',
    });
    expect((await verifyRecoveryNotice(notice)).ok).toBe(true);

    // Notice signed by device key (not root) fails
    const fakeNotice = await signRecoveryNotice(oldDevice, {
      did: root.principal,
      newDevicePublicKey: b64(32, 33),
      notBeforeClaim: '2026-12-22T00:00:00.000Z',
      issuedAt: '2026-12-19T00:00:00.000Z',
    });
    expect(await verifyRecoveryNotice(fakeNotice)).toMatchObject({
      ok: false,
      error: { code: 'IDENTITY_RECOVERY_STATEMENT_INVALID' },
    });

    const dispute = await signRecoveryDispute(oldDevice, {
      did: root.principal,
      noticeCid: notice.cid,
      signerDid: oldDevice.principal,
      reason: 'unauthorized_recovery',
      issuedAt: '2026-12-19T01:00:00.000Z',
    });
    const activeDids = new Set([oldDevice.principal, newDevice.principal]);
    expect(
      (await verifyRecoveryDispute(dispute, { activeDeviceDids: activeDids, newDeviceDid: newDevice.principal })).ok,
    ).toBe(true);

    // New device cannot dispute its own recovery
    const selfDispute = await signRecoveryDispute(newDevice, {
      did: root.principal,
      noticeCid: notice.cid,
      signerDid: newDevice.principal,
      reason: 'unauthorized_recovery',
      issuedAt: '2026-12-19T01:00:00.000Z',
    });
    expect(
      await verifyRecoveryDispute(selfDispute, { activeDeviceDids: activeDids, newDeviceDid: newDevice.principal }),
    ).toMatchObject({ ok: false, error: { code: 'IDENTITY_RECOVERY_STATEMENT_INVALID' } });

    // Revoked device cannot dispute
    const revokedDispute = await signRecoveryDispute(revokedDevice, {
      did: root.principal,
      noticeCid: notice.cid,
      signerDid: revokedDevice.principal,
      reason: 'unauthorized_recovery',
      issuedAt: '2026-12-19T01:00:00.000Z',
    });
    expect(
      await verifyRecoveryDispute(revokedDispute, { activeDeviceDids: activeDids, newDeviceDid: newDevice.principal }),
    ).toMatchObject({ ok: false, error: { code: 'IDENTITY_RECOVERY_STATEMENT_INVALID' } });

    // Notice with notBeforeClaim < issuedAt fails
    const earlyNotice = await signRecoveryNotice(root, {
      did: root.principal,
      newDevicePublicKey: b64(32, 33),
      notBeforeClaim: '2026-12-18T00:00:00.000Z',
      issuedAt: '2026-12-19T00:00:00.000Z',
    });
    expect(await verifyRecoveryNotice(earlyNotice)).toMatchObject({
      ok: false,
      error: { code: 'IDENTITY_RECOVERY_STATEMENT_INVALID' },
    });

    // Dispute for wrong expectedDid fails
    expect(
      await verifyRecoveryDispute(dispute, {
        activeDeviceDids: activeDids,
        newDeviceDid: newDevice.principal,
        expectedDid: makeSigner(99).principal,
      }),
    ).toMatchObject({ ok: false, error: { code: 'IDENTITY_RECOVERY_STATEMENT_INVALID' } });
  });

  it('applies recovery backoff (60s doubling to 900s after 5 failures, V07)', () => {
    let now = 1_000_000;
    const backoff = createRecoveryBackoff(() => now);
    for (let i = 0; i < RECOVERY_BACKOFF_FAILURES - 1; i++) {
      backoff.failed();
      expect(backoff.check().ok).toBe(true);
    }
    backoff.failed(); // 5th failure -> 60s
    expect(backoff.check()).toMatchObject({ ok: false, error: { code: 'RATE_LIMITED' } });
    now += RECOVERY_BACKOFF_BASE_MS;
    expect(backoff.check().ok).toBe(true);
    // Repeated failures cap at 900s
    for (let i = 0; i < 10; i++) backoff.failed();
    const res = backoff.check();
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.retryAfterMs).toBeLessThanOrEqual(RECOVERY_BACKOFF_MAX_MS);
    backoff.succeeded();
    expect(backoff.check().ok).toBe(true);
  });

  it('generates and verifies hourly-floored public UUIDv7 IDs (CTR-ID-001:ID-8)', () => {
    const tMs = Date.parse('2026-12-19T05:37:42.987Z');
    const id = createHourlyPublicUuidV7(tMs);
    expect(isHourlyPublicUuidV7(id)).toBe(true);
    const hexMs = id.replace(/-/g, '').slice(0, 12);
    expect(Number.parseInt(hexMs, 16)).toBe(Date.parse('2026-12-19T05:00:00.000Z'));

    // Unfloored UUIDv7 fails ID-8 check
    const unflooredHex = tMs.toString(16).padStart(12, '0');
    const unfloored = `${unflooredHex.slice(0, 8)}-${unflooredHex.slice(8, 12)}-7000-8000-000000000001`;
    expect(isHourlyPublicUuidV7(unfloored)).toBe(false);
    expect(isHourlyPublicUuidV7('not-a-uuid')).toBe(false);
    expect(() => createHourlyPublicUuidV7(Number.NaN)).toThrow();
  });
});
