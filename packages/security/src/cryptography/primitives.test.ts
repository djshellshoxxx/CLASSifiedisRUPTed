import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ED25519_TORSION_SUBGROUP, ed25519 } from '@noble/curves/ed25519.js';
import { sha512 } from '@noble/hashes/sha2.js';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import {
  ED25519_ORDER,
  canonicalizeBytes,
  decodeBase64url,
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign,
  ed25519VerifyStrict,
  ed25519VerifyStrictAsync,
  encodeBase64url,
  jcs,
  parseStrictJson,
  publicKeyFromDid,
  sha256,
  sha256Base64url,
} from './index.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const rfc8785 = JSON.parse(readFileSync(join(ROOT, 'tests/fixtures/federation/rfc8785.json'), 'utf8')) as {
  vectors: { name: string; inputJson: string; input: unknown; expectedCanonical: string; expectedHex?: string }[];
  numberSamples: { ieee754Hex: string; expected: string }[];
};
const rfc8032 = JSON.parse(readFileSync(join(ROOT, 'tests/fixtures/federation/rfc8032.json'), 'utf8')) as {
  vectors: { name: string; secretKey: string; publicKey: string; messageHex: string; signature: string }[];
  malleableVectors: { name: string; publicKey: string; messageHex: string; signature: string }[];
  smallOrderPublicKeys: string[];
};

const hexToBytes = (hex: string): Uint8Array => {
  if (hex.length === 0) return new Uint8Array(0);
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
};

const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

describe('cryptography shared primitives (RFC 8785 JCS, strict JSON, strict Ed25519, did:key)', () => {
  it('canonicalizes all RFC 8785 JCS vectors and IEEE 754 number samples', () => {
    for (const v of rfc8785.vectors) {
      const parsed = parseStrictJson(v.inputJson);
      const canon = jcs(parsed);
      expect(canon, v.name).toBe(v.expectedCanonical);
      if (v.expectedHex) {
        expect(bytesToHex(canonicalizeBytes(parsed))).toBe(v.expectedHex);
      }
    }
    for (const sample of rfc8785.numberSamples) {
      const buf = hexToBytes(sample.ieee754Hex);
      const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const num = view.getFloat64(0, false);
      expect(jcs(num)).toBe(sample.expected);
    }
  });

  it('rejects duplicate keys at any depth, prototype pollution, non-finite numbers, lone surrogates, and excessive depth/size', () => {
    expect(() => parseStrictJson('{"a":1,"a":2}')).toThrow();
    expect(() => parseStrictJson('{"outer":{"inner":1,"inner":2}}')).toThrow();
    expect(() => parseStrictJson('[{"k":1},{"x":[{"z":1,"z":2}]}]')).toThrow();
    expect(() => parseStrictJson('{"__proto__":{"polluted":true},"__proto__":{}}')).toThrow();

    const safeProto = parseStrictJson('{"__proto__":{"safe":1}}') as Record<string, unknown>;
    expect(({} as Record<string, unknown>)['safe']).toBeUndefined();
    expect(jcs(safeProto)).toBe('{"__proto__":{"safe":1}}');

    expect(() => parseStrictJson('{"n":1e400}')).toThrow();
    expect(() => parseStrictJson('{"n":-1e400}')).toThrow();
    expect(() => parseStrictJson('{"s":"\\ud800"}')).toThrow();
    expect(() => parseStrictJson('{"s":"\\udfff"}')).toThrow();
    expect(() => parseStrictJson('{"s":"\\ud83d\\u0041"}')).toThrow();
    expect(() => jcs({ n: Number.NaN })).toThrow();
    expect(() => jcs({ n: Number.POSITIVE_INFINITY })).toThrow();
    expect(() => jcs({ s: '\ud800' })).toThrow();
    expect(() => jcs(undefined)).toThrow();
    expect(() => jcs({ a: undefined })).toThrow();

    // Depth 32 passes, depth 33 fails
    let okDepth = '{"a":1}';
    for (let i = 1; i < 32; i++) okDepth = `{"k":${okDepth}}`;
    expect(() => parseStrictJson(okDepth, { maxDepth: 32 })).not.toThrow();
    const badDepth = `{"k":${okDepth}}`;
    expect(() => parseStrictJson(badDepth, { maxDepth: 32 })).toThrow();

    // Size limit & maxBytes validation (LOW-4)
    expect(() => parseStrictJson('{"x":"' + 'a'.repeat(300) + '"}', { maxBytes: 100 })).toThrow();
    expect(() => canonicalizeBytes({ x: 'a'.repeat(300) }, { maxBytes: 100 })).toThrow();
    expect(() => parseStrictJson('{}', { maxBytes: Number.NaN })).toThrow(RangeError);
    expect(() => parseStrictJson('{}', { maxBytes: 0 })).toThrow(RangeError);
    expect(() => parseStrictJson('{}', { maxBytes: -1 })).toThrow(RangeError);
    expect(() => parseStrictJson('{}', { maxBytes: 1.5 })).toThrow(RangeError);
    expect(() => parseStrictJson(' '.repeat(300_000) + '{"a":1}', { maxBytes: 100 })).toThrow();
    expect(() => parseStrictJson('{"a":"' + '€'.repeat(50) + '"}', { maxBytes: 100 })).toThrow();
  });

  it('passes all RFC 8032 section 7.1 Ed25519 vectors and rejects malleable S, non-canonical points, small-order A/R, and mixed-order A identically in sync & async', async () => {
    const decodeScalarLE = (bytes: Uint8Array): bigint => {
      let s = 0n;
      for (let i = bytes.length - 1; i >= 0; i--) s = (s << 8n) | BigInt(bytes[i] ?? 0);
      return s;
    };
    const encodeScalarLE = (v: bigint): Uint8Array => {
      const out = new Uint8Array(32);
      let t = v;
      for (let i = 0; i < 32; i++) {
        out[i] = Number(t & 0xffn);
        t >>= 8n;
      }
      return out;
    };
    const hashScalarModL = (rBytes: Uint8Array, pubBytes: Uint8Array, message: Uint8Array): bigint => {
      const input = new Uint8Array(64 + message.length);
      input.set(rBytes, 0);
      input.set(pubBytes, 32);
      input.set(message, 64);
      return decodeScalarLE(sha512(input)) % ED25519_ORDER;
    };

    for (const v of rfc8032.vectors) {
      const sk = hexToBytes(v.secretKey);
      const pk = hexToBytes(v.publicKey);
      const msg = hexToBytes(v.messageHex);
      const expectedSig = hexToBytes(v.signature);
      expect(ed25519GetPublicKey(sk)).toEqual(pk);
      const sig = ed25519Sign(msg, sk);
      expect(sig).toEqual(expectedSig);
      expect(ed25519VerifyStrict(sig, msg, pk)).toBe(true);
      expect(await ed25519VerifyStrictAsync(sig, msg, pk)).toBe(true);
    }

    for (const mv of rfc8032.malleableVectors) {
      const sig = hexToBytes(mv.signature);
      const msg = hexToBytes(mv.messageHex);
      const pk = hexToBytes(mv.publicKey);
      expect(ed25519VerifyStrict(sig, msg, pk)).toBe(false);
      expect(await ed25519VerifyStrictAsync(sig, msg, pk)).toBe(false);
    }

    for (const smallHex of rfc8032.smallOrderPublicKeys) {
      const pk = hexToBytes(smallHex);
      const zeroSig = new Uint8Array(64);
      zeroSig[0] = 1; // R = (0, 1) identity, S = 0 satisfies [8][0]B = [8](0,1) + [8][k]A
      expect(ed25519VerifyStrict(zeroSig, new Uint8Array([1, 2, 3]), pk)).toBe(false);
      expect(await ed25519VerifyStrictAsync(zeroSig, new Uint8Array([1, 2, 3]), pk)).toBe(false);
    }

    const sk = hexToBytes('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f');
    const msg = new TextEncoder().encode('parity-test-payload');
    const P = ed25519.Point.fromBytes(ed25519GetPublicKey(sk), false);
    const pBytes = P.toBytes();
    const extScalar = ed25519.utils.getExtendedPublicKey(sk).scalar;
    const T8 = ed25519.Point.fromHex(ED25519_TORSION_SUBGROUP[1]!, false);
    const T2 = T8.double().double();

    // 1. Small-order R (R = O, R = T2, R = T8) against prime-order key A = P where [8][S]B == [8]R + [8][k]A holds
    for (const rPt of [ed25519.Point.ZERO, T2, T8]) {
      const rBytes = rPt.toBytes();
      const k = hashScalarModL(rBytes, pBytes, msg);
      const s = (k * extScalar) % ED25519_ORDER;
      const forged = new Uint8Array(64);
      forged.set(rBytes, 0);
      forged.set(encodeScalarLE(s), 32);
      expect(ed25519VerifyStrict(forged, msg, pBytes)).toBe(false);
      expect(await ed25519VerifyStrictAsync(forged, msg, pBytes)).toBe(false);
    }

    // 2. Mixed-order A = P + T8 (both non-cancelling R = rB and cancelling R = rB - [k]T8)
    const A_mixed = P.add(T8);
    const aMixedBytes = A_mixed.toBytes();
    let nonCancellingSig: Uint8Array | undefined;
    let cancellingSig: Uint8Array | undefined;
    for (let ri = 1n; ri < 30n && (!nonCancellingSig || !cancellingSig); ri++) {
      for (let m = 0n; m < 8n; m++) {
        const Rcand = m === 0n ? ed25519.Point.BASE.multiply(ri) : ed25519.Point.BASE.multiply(ri).add(T8.multiplyUnsafe(m));
        const rBytes = Rcand.toBytes();
        const k = hashScalarModL(rBytes, aMixedBytes, msg);
        const s = (ri + k * extScalar) % ED25519_ORDER;
        const sig = new Uint8Array(64);
        sig.set(rBytes, 0);
        sig.set(encodeScalarLE(s), 32);
        if ((m + k) % 8n === 0n && !cancellingSig) cancellingSig = sig;
        if ((m + k) % 8n !== 0n && !nonCancellingSig) nonCancellingSig = sig;
      }
    }
    expect(nonCancellingSig).toBeDefined();
    expect(cancellingSig).toBeDefined();
    for (const mixedSig of [nonCancellingSig!, cancellingSig!]) {
      expect(ed25519VerifyStrict(mixedSig, msg, aMixedBytes)).toBe(false);
      expect(await ed25519VerifyStrictAsync(mixedSig, msg, aMixedBytes)).toBe(false);
    }

    // 3. Mixed-order R = rB + T8 with prime-order A = P
    const rMixed = ed25519.Point.BASE.multiply(7n).add(T8).toBytes();
    const kMixedR = hashScalarModL(rMixed, pBytes, msg);
    const sMixedR = (7n + kMixedR * extScalar) % ED25519_ORDER;
    const mixedRSig = new Uint8Array(64);
    mixedRSig.set(rMixed, 0);
    mixedRSig.set(encodeScalarLE(sMixedR), 32);
    expect(ed25519VerifyStrict(mixedRSig, msg, pBytes)).toBe(false);
    expect(await ed25519VerifyStrictAsync(mixedRSig, msg, pBytes)).toBe(false);

    // 4. Non-canonical encodings (y = P, identity (0,1) with negative sign bit) in both pub and R
    const yEqualsP = hexToBytes('edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f');
    const negZeroY = hexToBytes('0100000000000000000000000000000000000000000000000000000000000080');
    const validSig = ed25519Sign(msg, sk);
    for (const badPt of [yEqualsP, negZeroY]) {
      expect(ed25519VerifyStrict(validSig, msg, badPt)).toBe(false);
      expect(await ed25519VerifyStrictAsync(validSig, msg, badPt)).toBe(false);
      const badRSig = validSig.slice();
      badRSig.set(badPt, 0);
      expect(ed25519VerifyStrict(badRSig, msg, pBytes)).toBe(false);
      expect(await ed25519VerifyStrictAsync(badRSig, msg, pBytes)).toBe(false);
    }

    // 5. Fallback path (when subtle is unavailable) matches sync identically
    const origCrypto = globalThis.crypto;
    vi.stubGlobal('crypto', undefined);
    try {
      expect(await ed25519VerifyStrictAsync(validSig, msg, pBytes)).toBe(true);
      expect(await ed25519VerifyStrictAsync(cancellingSig!, msg, aMixedBytes)).toBe(false);
    } finally {
      vi.stubGlobal('crypto', origCrypto);
    }
  });

  it('round-trips did:key, base64url, and sha256Base64url deterministically', () => {
    const sk = hexToBytes('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f');
    const pk = ed25519GetPublicKey(sk);
    const did = didFromPublicKey(pk);
    expect(did).toMatch(/^did:key:z6Mk/);
    expect(publicKeyFromDid(did)).toEqual(pk);

    const hash = sha256(new Uint8Array(0));
    expect(hash.length).toBe(32);
    expect(sha256Base64url(new Uint8Array(0))).toBe('47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU'.replace(/\+/g, '-').replace(/\//g, '_'));
    expect(encodeBase64url(decodeBase64url(encodeBase64url(pk)))).toBe(encodeBase64url(pk));
  });

  it('fuzzes duplicate JSON keys and sync/async Ed25519 parity with fast-check', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.stringMatching(/^[a-z]{1,8}$/),
        fc.integer(),
        fc.integer(),
        fc.uint8Array({ minLength: 32, maxLength: 32 }),
        fc.uint8Array({ minLength: 0, maxLength: 64 }),
        fc.uint8Array({ minLength: 64, maxLength: 64 }),
        async (key, v1, v2, sk, msg, randomSig) => {
          const dup = `{"${key}":${v1},"${key}":${v2}}`;
          expect(() => parseStrictJson(dup)).toThrow();
          const pk = ed25519GetPublicKey(sk);
          const sig = ed25519Sign(msg, sk);
          expect(ed25519VerifyStrict(sig, msg, pk)).toBe(true);
          expect(await ed25519VerifyStrictAsync(sig, msg, pk)).toBe(true);
          expect(ed25519VerifyStrict(randomSig, msg, pk)).toBe(await ed25519VerifyStrictAsync(randomSig, msg, pk));
          if (msg.length > 0) {
            const badMsg = msg.slice();
            badMsg[0] = (badMsg[0] ?? 0) ^ 1;
            expect(ed25519VerifyStrict(sig, badMsg, pk)).toBe(false);
            expect(await ed25519VerifyStrictAsync(sig, badMsg, pk)).toBe(false);
          }
        },
      ),
      { numRuns: 150, seed: 20261210 },
    );
  });
});
