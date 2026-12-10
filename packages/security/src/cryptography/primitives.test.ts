import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  canonicalizeBytes,
  decodeBase64url,
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign,
  ed25519VerifyStrict,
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

    // Size limit
    expect(() => parseStrictJson('{"x":"' + 'a'.repeat(300) + '"}', { maxBytes: 100 })).toThrow();
    expect(() => canonicalizeBytes({ x: 'a'.repeat(300) }, { maxBytes: 100 })).toThrow();
  });

  it('passes all RFC 8032 section 7.1 Ed25519 vectors and rejects malleable S and small-order keys', () => {
    for (const v of rfc8032.vectors) {
      const sk = hexToBytes(v.secretKey);
      const pk = hexToBytes(v.publicKey);
      const msg = hexToBytes(v.messageHex);
      const expectedSig = hexToBytes(v.signature);
      expect(ed25519GetPublicKey(sk)).toEqual(pk);
      const sig = ed25519Sign(msg, sk);
      expect(sig).toEqual(expectedSig);
      expect(ed25519VerifyStrict(sig, msg, pk)).toBe(true);
    }

    for (const mv of rfc8032.malleableVectors) {
      expect(
        ed25519VerifyStrict(hexToBytes(mv.signature), hexToBytes(mv.messageHex), hexToBytes(mv.publicKey)),
      ).toBe(false);
    }

    for (const smallHex of rfc8032.smallOrderPublicKeys) {
      const pk = hexToBytes(smallHex);
      // Forge a trivial zero signature (0, 0) against identity / torsion point
      const zeroSig = new Uint8Array(64);
      zeroSig[0] = 1; // R = (0, 1) identity, S = 0
      expect(ed25519VerifyStrict(zeroSig, new Uint8Array([1, 2, 3]), pk)).toBe(false);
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

  it('fuzzes duplicate JSON keys and Ed25519 strict verification with fast-check', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z]{1,8}$/),
        fc.integer(),
        fc.integer(),
        fc.uint8Array({ minLength: 32, maxLength: 32 }),
        fc.uint8Array({ minLength: 0, maxLength: 64 }),
        (key, v1, v2, sk, msg) => {
          const dup = `{"${key}":${v1},"${key}":${v2}}`;
          expect(() => parseStrictJson(dup)).toThrow();
          const pk = ed25519GetPublicKey(sk);
          const sig = ed25519Sign(msg, sk);
          expect(ed25519VerifyStrict(sig, msg, pk)).toBe(true);
          if (msg.length > 0) {
            const badMsg = msg.slice();
            badMsg[0] = (badMsg[0] ?? 0) ^ 1;
            expect(ed25519VerifyStrict(sig, badMsg, pk)).toBe(false);
          }
        },
      ),
      { numRuns: 200, seed: 20261210 },
    );
  });
});
