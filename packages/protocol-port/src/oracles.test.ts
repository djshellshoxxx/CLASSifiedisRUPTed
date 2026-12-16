// The oracles are independent re-derivations used to BUILD test vectors. Here each one is validated against an
// independent implementation (@classrup/security primitives, the engine's WebCrypto Ed25519), so a wrong oracle cannot
// silently produce a vector that proves nothing.
import { ED25519_ORDER, didFromPublicKey, ed25519GetPublicKey, ed25519Sign, ed25519VerifyStrict, encodeBase64url } from '@classrup/security';
import { describe, expect, it } from 'vitest';
import { hexToBytes } from './bytes.ts';
import { didKeyFromMulticodec, ed25519DidFromKeyBytes } from './oracles/did-key.ts';
import {
  ED25519_GROUP_ORDER,
  IDENTITY_POINT_ENCODING,
  SMALL_ORDER_POINT_ORDER,
  identityForgeryHolds,
  identityRZeroSSignature,
  identityRZeroSSignatureText,
  malleableSig,
  smallOrderRSignature,
} from './oracles/ed25519.ts';
import { engineEd25519Verify } from './oracles/engine-verify.ts';
import { jcsCodePointOrder } from './oracles/jcs-codepoint-order.ts';
import { stableStringify } from './oracles/stable-stringify.ts';

const msg = (i: number): Uint8Array => new TextEncoder().encode(`oracle-message-${i}`);
const NON_CANONICAL_IDENTITY = [
  '0100000000000000000000000000000000000000000000000000000000000080', // sign bit set on x = 0
  'eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f', // y = p + 1 aliases y = 1
];

describe('oracles agree with the production primitives where both exist', () => {
  it('group order literal equals @classrup/security ED25519_ORDER', () => {
    expect(ED25519_GROUP_ORDER).toBe(ED25519_ORDER);
  });

  it('did:key builders equal didFromPublicKey for arbitrary and small-order keys', () => {
    const keys = [ed25519GetPublicKey(Uint8Array.from({ length: 32 }, (_, i) => i)), ...Object.keys(SMALL_ORDER_POINT_ORDER).map(hexToBytes), ...NON_CANONICAL_IDENTITY.map(hexToBytes)];
    for (const k of keys) {
      expect(ed25519DidFromKeyBytes(k)).toBe(didFromPublicKey(k));
      expect(didKeyFromMulticodec(Uint8Array.from([0xed, 0x01, ...k]))).toBe(didFromPublicKey(k));
    }
  });

  it('stableStringify sorts keys at every level and renders bytes as hex', () => {
    expect(stableStringify({ b: [1, { z: 1, a: 2 }], a: new Uint8Array([1, 255]) })).toBe('{"a":bytes:01ff,"b":[1,{"a":2,"z":1}]}');
    expect(stableStringify(undefined)).toBe('undefined');
  });

  it('jcsCodePointOrder really differs from UTF-16 order (astral vs U+E000..U+FFFF), so the mutant can bite', () => {
    const v = { '': 1, '\u{10000}': 2 };
    expect(jcsCodePointOrder(v)).toBe('{"":1,"\u{10000}":2}'); // code point order: U+E000 first
    expect(Object.keys(v).sort()).toEqual(['\u{10000}', '']); // UTF-16 order: surrogate (D800) first
  });
});

describe('Ed25519 forgery oracle vs the engine (WebCrypto, textbook cofactorless equation) and the strict verifier', () => {
  const KEYS: [string, 1 | 2 | 4 | 8][] = [
    ...(Object.entries(SMALL_ORDER_POINT_ORDER) as [string, 1 | 2 | 4 | 8][]),
    ...NON_CANONICAL_IDENTITY.map((k): [string, 1] => [k, 1]),
  ];

  it('knows exactly eight canonical small-order encodings plus the identity point encoding', () => {
    expect(Object.keys(SMALL_ORDER_POINT_ORDER)).toHaveLength(8);
    expect(new Set(Object.keys(SMALL_ORDER_POINT_ORDER)).size).toBe(8);
    expect(Buffer.from(IDENTITY_POINT_ENCODING).toString('hex')).toBe('01'.padEnd(64, '0'));
    expect(identityRZeroSSignatureText()).toBe(encodeBase64url(identityRZeroSSignature()));
  });

  // If this fails after an engine/OpenSSL upgrade, the ORACLE model or the engine changed: investigate before trusting
  // any small-order vector (the vectors' own validity does not depend on the engine, only this cross-check does).
  it('for every small-order key, identityForgeryHolds(msg) predicts engine acceptance of (R=identity, S=0) exactly, and strict never accepts', async () => {
    const sig = identityRZeroSSignature();
    for (const [hex, order] of KEYS) {
      const pk = hexToBytes(hex);
      let accepted = 0;
      for (let i = 0; i < 48; i++) {
        const holds = await identityForgeryHolds(order, pk, msg(i));
        const engine = await engineEd25519Verify(sig, msg(i), pk);
        expect(engine, `${hex.slice(0, 12)} message ${i}`).toBe(holds);
        expect(ed25519VerifyStrict(sig, msg(i), pk), `${hex.slice(0, 12)} strict ${i}`).toBe(false);
        if (holds) accepted++;
      }
      if (order === 1) expect(accepted).toBe(48);
      else expect(accepted).toBeLessThan(48); // grinding is needed for order > 1
    }
  });

  it('own-key forgery with small-order R: engine accepts, strict rejects, for several messages', async () => {
    const seed = Uint8Array.from({ length: 32 }, (_, i) => 0x70 + i);
    const pk = ed25519GetPublicKey(seed);
    for (let i = 0; i < 6; i++) {
      const sig = await smallOrderRSignature(seed, pk, msg(i));
      expect(Buffer.from(sig.subarray(0, 32)).equals(Buffer.from(IDENTITY_POINT_ENCODING))).toBe(true);
      expect(await engineEd25519Verify(sig, msg(i), pk)).toBe(true);
      expect(ed25519VerifyStrict(sig, msg(i), pk)).toBe(false);
      expect(await engineEd25519Verify(sig, msg(i + 100), pk)).toBe(false); // bound to its message
    }
  });

  it('malleableSig keeps R and replaces S with S + L: strict rejects the twin of a valid signature', () => {
    const seed = Uint8Array.from({ length: 32 }, (_, i) => i);
    const pk = ed25519GetPublicKey(seed);
    const good = ed25519Sign(msg(1), seed);
    expect(ed25519VerifyStrict(good, msg(1), pk)).toBe(true);
    const twin = Uint8Array.from(Buffer.from(malleableSig(encodeBase64url(good)).replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
    expect(Buffer.from(twin.subarray(0, 32)).equals(Buffer.from(good.subarray(0, 32)))).toBe(true);
    expect(Buffer.from(twin.subarray(32)).equals(Buffer.from(good.subarray(32)))).toBe(false);
    expect(ed25519VerifyStrict(twin, msg(1), pk)).toBe(false);
  });
});
