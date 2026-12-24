// IR-001: the currency snapshot signer is a release trust root. Verification must use the strict, engine independent
// Ed25519 verifier from @classrup/security, never raw WebCrypto (non-strict, engine dependent: Node 22 accepts
// R=identity,S=0 for the identity key on any message, and for other small-order keys where [k]A is the identity).
// DID-decode hardening (IR-010) is held as a separate handoff; these tests do not depend on it.
import { sha512 } from '@noble/hashes/sha2.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ED25519_ORDER, decodeBase64url, didFromPublicKey, ed25519GetPublicKey, ed25519Sign, encodeBase64url,
} from '@classrup/security';
import {
  currencySnapshotSigningBytes, normalizeCurrencyAsset, releaseCurrencySnapshotPayload, snapshotPayloadSchema, verifyCurrencySnapshot, type CurrencySnapshotPayload,
} from './index.ts';

const payload: CurrencySnapshotPayload = {
  schema: 'classrup.commerce.currency_snapshot/v1', version: '2026-01-01', sourceUrl: 'https://example.test/fixture-only',
  assets: [
    { code: 'USD', kind: 'fiat', name: 'US Dollar', decimals: 2 },
    { code: 'BTC', kind: 'crypto', name: 'Bitcoin', decimals: 8, chainId: 'bitcoin-mainnet' },
  ],
};

// The 8 canonical small-order Ed25519 point encodings (tests/fixtures/federation/rfc8032.json smallOrderPublicKeys).
const SMALL_ORDER_KEYS_HEX = [
  '0100000000000000000000000000000000000000000000000000000000000000',
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
  '0000000000000000000000000000000000000000000000000000000000000080',
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
  'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85',
  '0000000000000000000000000000000000000000000000000000000000000000',
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa',
];
// Non-canonical encodings that lenient decoders read as the identity point.
const NON_CANONICAL_IDENTITY_HEX = [
  '0100000000000000000000000000000000000000000000000000000000000080', // x = 0 with sign bit
  'eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f', // y = p + 1
];

const hex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], b => Number.parseInt(b, 16));
const seed = Uint8Array.from({ length: 32 }, (_, i) => 7 * i + 3);
const honestDid = didFromPublicKey(ed25519GetPublicKey(seed));
const leBig = (bytes: Uint8Array): bigint => bytes.reduceRight((n, b) => (n << 8n) | BigInt(b), 0n);
const leBytes = (v: bigint, length = 32): Uint8Array => { const out = new Uint8Array(length); for (let i = 0, t = v; i < length; i++, t >>= 8n) out[i] = Number(t & 0xffn); return out; };
const code = (r: { ok: boolean; error?: { code: string } }): string => r.ok ? 'ok' : (r as { error: { code: string } }).error.code;
const envelope = (signerDid: string, signature: Uint8Array) => ({ payload: structuredClone(payload), signerDid, signature: encodeBase64url(signature) });
const honestSignature = (): Uint8Array => ed25519Sign(currencySnapshotSigningBytes(payload), seed);
/** R = identity (0,1), S = k*a mod L with k = H(R || A || M): the textbook cofactorless equation holds, strict must not. */
function identityRForgery(): Uint8Array {
  const h = sha512(seed).slice(0, 32); h[0]! &= 248; h[31]! &= 127; h[31]! |= 64;
  const R = hex(SMALL_ORDER_KEYS_HEX[0]!);
  const input = new Uint8Array([...R, ...ed25519GetPublicKey(seed), ...currencySnapshotSigningBytes(payload)]);
  const k = leBig(sha512(input)) % ED25519_ORDER;
  return new Uint8Array([...R, ...leBytes((k * (leBig(h) % ED25519_ORDER)) % ED25519_ORDER)]);
}

afterEach(() => { vi.restoreAllMocks(); });

describe('currency snapshot signature uses the strict engine independent Ed25519 verifier', () => {
  it('accepts a snapshot honestly signed by the configured signer, frozen and verified', async () => {
    const result = await verifyCurrencySnapshot(envelope(honestDid, honestSignature()), honestDid);
    expect(code(result)).toBe('ok');
    if (!result.ok) throw new Error('unreachable');
    expect(result.value.signerDid).toBe(honestDid);
    expect(Object.isFrozen(result.value)).toBe(true);
  });

  it('rejects a wrong-signer, tampered-payload, tampered-signature or short signature with PRECONDITION_FAILED', async () => {
    const good = honestSignature();
    const flipped = good.slice(); flipped[40]! ^= 1;
    const other = didFromPublicKey(ed25519GetPublicKey(Uint8Array.from({ length: 32 }, (_, i) => i + 90)));
    expect(code(await verifyCurrencySnapshot(envelope(honestDid, flipped), honestDid))).toBe('PRECONDITION_FAILED');
    expect(code(await verifyCurrencySnapshot(envelope(honestDid, good), other))).toBe('PRECONDITION_FAILED');
    const tampered = envelope(honestDid, good); tampered.payload.assets[0]!.decimals = 3;
    expect(code(await verifyCurrencySnapshot(tampered, honestDid))).toBe('PRECONDITION_FAILED');
    expect(code(await verifyCurrencySnapshot({ ...envelope(honestDid, good), signature: encodeBase64url(good.slice(0, 63)) }, honestDid))).toBe('PRECONDITION_FAILED');
  });

  it('rejects R=identity, S=0 forged by each of the 8 small-order did:key signers, whatever the engine says', async () => {
    const forged = new Uint8Array(64); forged[0] = 1;
    for (const keyHex of SMALL_ORDER_KEYS_HEX) {
      const did = didFromPublicKey(hex(keyHex));
      expect(code(await verifyCurrencySnapshot(envelope(did, forged), did)), keyHex).toBe('PRECONDITION_FAILED');
    }
  });

  it('rejects the non-canonical identity did:key signers', async () => {
    const forged = new Uint8Array(64); forged[0] = 1;
    for (const keyHex of NON_CANONICAL_IDENTITY_HEX) {
      const did = didFromPublicKey(hex(keyHex));
      expect(code(await verifyCurrencySnapshot(envelope(did, forged), did)), keyHex).toBe('PRECONDITION_FAILED');
    }
  });

  it('rejects a small-order R forged under the honest prime-order signer (engine accepts the textbook equation, strict must not)', async () => {
    const forged = identityRForgery();
    expect(forged.subarray(0, 32)).toEqual(hex(SMALL_ORDER_KEYS_HEX[0]!));
    expect(code(await verifyCurrencySnapshot(envelope(honestDid, forged), honestDid))).toBe('PRECONDITION_FAILED');
  });

  it('rejects a malleable S + L signature of an otherwise valid snapshot', async () => {
    // S < L < 2^253, so S + L always fits the 32 byte scalar field and verifies under a verifier that reduces S mod L.
    for (let i = 0; i < 24; i++) {
      const s = Uint8Array.from({ length: 32 }, (_, j) => (i * 31 + j * 5 + 1) & 0xff);
      const did = didFromPublicKey(ed25519GetPublicKey(s));
      const sig = ed25519Sign(currencySnapshotSigningBytes(payload), s);
      expect(code(await verifyCurrencySnapshot(envelope(did, sig), did))).toBe('ok');
      const malleable = sig.slice(); malleable.set(leBytes(leBig(sig.subarray(32)) + ED25519_ORDER), 32);
      expect(code(await verifyCurrencySnapshot(envelope(did, malleable), did)), `signer ${i}`).toBe('PRECONDITION_FAILED');
    }
  });

  it('is engine independent: an engine that accepts everything cannot validate a forged or garbage signature', async () => {
    vi.spyOn(crypto.subtle, 'verify').mockResolvedValue(true);
    const garbage = honestSignature(); garbage[10]! ^= 0x55;
    expect(code(await verifyCurrencySnapshot(envelope(honestDid, garbage), honestDid))).toBe('PRECONDITION_FAILED');
    expect(code(await verifyCurrencySnapshot(envelope(honestDid, identityRForgery()), honestDid))).toBe('PRECONDITION_FAILED');
    const so = new Uint8Array(64); so[0] = 1;
    const smallOrderDid = didFromPublicKey(hex(SMALL_ORDER_KEYS_HEX[0]!));
    expect(code(await verifyCurrencySnapshot(envelope(smallOrderDid, so), smallOrderDid))).toBe('PRECONDITION_FAILED');
  });

  it('keeps the signature wire contract: base64url of exactly 64 bytes', () => {
    expect(decodeBase64url(encodeBase64url(honestSignature()), 64)).toEqual(honestSignature());
    expect(encodeBase64url(honestSignature())).toMatch(/^[A-Za-z0-9_-]{86}$/);
  });
});

describe('CTR-MNY-001:MNY-2 release snapshot content', () => {
  it('CTR-MNY-001:MNY-2 ships ISO 4217 minor units and the crypto decimals as a signable, canonical payload', () => {
    const payload = releaseCurrencySnapshotPayload('2026-12-24');
    expect(snapshotPayloadSchema.safeParse(payload).success).toBe(true);
    const decimals = new Map(payload.assets.map((a) => [a.code, a.decimals]));
    expect(decimals.size).toBe(payload.assets.length);
    expect(['USD', 'EUR', 'JPY', 'ISK', 'KWD', 'TND', 'BTC', 'ETH', 'USDC'].map((code) => decimals.get(code)))
      .toEqual([2, 2, 0, 0, 3, 3, 8, 18, 6]);
    for (const asset of payload.assets) {
      expect(normalizeCurrencyAsset(asset, ['bitcoin-mainnet', 'ethereum-mainnet']), asset.code).toEqual(asset);
    }
    expect(currencySnapshotSigningBytes(payload).length).toBeGreaterThan(0);
  });
});
