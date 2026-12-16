// The oracles are independent re-derivations used to BUILD test vectors and the non-strict mutants. Here each one is
// validated against an independent implementation (@classrup/security primitives, RFC 8032 vectors, its own algebra),
// so a wrong oracle cannot silently produce a vector that proves nothing. NOTHING here depends on what the host engine
// (WebCrypto/OpenSSL) accepts: that differs between Node builds. The engine is only PROBED, informationally, at the end.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ED25519_ORDER, decodeBase64url, didFromPublicKey, ed25519GetPublicKey, ed25519Sign, ed25519VerifyStrict, encodeBase64url, publicKeyFromDid } from '@classrup/security';
import { describe, expect, it } from 'vitest';
import { hexToBytes } from './bytes.ts';
import { createLegacyTsPort } from './index.ts';
import type { ConformanceCorpus } from './testing.ts';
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
import { textbookEd25519Verify, scalarMulPoint, smallOrderOf, textbookBasePoint, textbookIsIdentity } from './oracles/ed25519-textbook.ts';
import { engineEd25519Verify } from './oracles/engine-verify.ts';
import { jcsCodePointOrder } from './oracles/jcs-codepoint-order.ts';
import { stableStringify } from './oracles/stable-stringify.ts';
import { buildVerifyVectors } from './vectors.ts';

const FIXTURES = join(import.meta.dirname, '..', '..', '..', 'tests', 'fixtures', 'federation');
const readJson = (name: string): unknown => JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf8'));
const loadCorpus = (): ConformanceCorpus =>
  ({ rfc8785: readJson('rfc8785'), rfc8032: readJson('rfc8032'), envelopeGolden: readJson('envelope-golden') }) as ConformanceCorpus;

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

describe('textbook Ed25519 oracle (pure JS, the non-strict reference) is itself validated, engine-free', () => {
  const rfc = (): { name: string; sig: Uint8Array; msg: Uint8Array; pk: Uint8Array }[] =>
    loadCorpus().rfc8032.vectors.map((v) => ({ name: v.name, sig: hexToBytes(v.signature), msg: hexToBytes(v.messageHex), pk: hexToBytes(v.publicKey) }));

  it('curve facts: [L]B is the identity, [L-1]B is not; the 8 small-order encodings have exactly the recorded orders', () => {
    const base = textbookBasePoint();
    expect(textbookIsIdentity(scalarMulPoint(ED25519_GROUP_ORDER, base))).toBe(true);
    expect(textbookIsIdentity(scalarMulPoint(ED25519_GROUP_ORDER - 1n, base))).toBe(false);
    for (const [hex, order] of Object.entries(SMALL_ORDER_POINT_ORDER)) expect(smallOrderOf(hexToBytes(hex)), hex.slice(0, 12)).toBe(order);
    for (const hex of NON_CANONICAL_IDENTITY) expect(smallOrderOf(hexToBytes(hex)), `non-canonical ${hex.slice(0, 12)}`).toBe(1); // lenient decode
    expect(smallOrderOf(ed25519GetPublicKey(Uint8Array.from({ length: 32 }, (_, i) => i)))).toBeNull(); // an honest key is not small-order
  });

  it('accepts the RFC 8032 vectors (cofactorless and cofactored) and rejects a flipped signature bit / message bit', async () => {
    const vectors = rfc();
    expect(vectors.length).toBeGreaterThanOrEqual(3);
    for (const v of vectors) {
      expect(await textbookEd25519Verify(v.sig, v.msg, v.pk), v.name).toBe(true);
      expect(await textbookEd25519Verify(v.sig, v.msg, v.pk, { cofactored: true }), `${v.name} cofactored`).toBe(true);
      const badSig = v.sig.slice();
      badSig[40] = (badSig[40] ?? 0) ^ 1;
      expect(await textbookEd25519Verify(badSig, v.msg, v.pk), `${v.name} flipped S`).toBe(false);
      expect(await textbookEd25519Verify(v.sig, new Uint8Array([...v.msg, 0]), v.pk), `${v.name} longer message`).toBe(false);
    }
  });

  it('agrees with the strict production verifier on honest and on tampered signatures (disagreement is only about torsion)', async () => {
    for (let i = 0; i < 8; i++) {
      const seed = Uint8Array.from({ length: 32 }, (_, j) => (i * 31 + j * 7) & 0xff);
      const pk = ed25519GetPublicKey(seed);
      const sig = ed25519Sign(msg(i), seed);
      expect(ed25519VerifyStrict(sig, msg(i), pk)).toBe(true);
      expect(await textbookEd25519Verify(sig, msg(i), pk), `honest ${i}`).toBe(true);
      expect(await textbookEd25519Verify(sig, msg(i), pk, { cofactored: true }), `honest ${i} cofactored`).toBe(true);
      expect(await textbookEd25519Verify(sig, msg(i + 50), pk), `wrong message ${i}`).toBe(false);
      const bad = sig.slice();
      bad[3] = (bad[3] ?? 0) ^ 0x10; // inside R
      expect(ed25519VerifyStrict(bad, msg(i), pk)).toBe(false);
      expect(await textbookEd25519Verify(bad, msg(i), pk), `tampered R ${i}`).toBe(false);
    }
  });

  it('keeps the RFC range check S < L: the malleable twin (S + L) of a valid signature is rejected', async () => {
    const seed = Uint8Array.from({ length: 32 }, (_, i) => 0x20 + i);
    const pk = ed25519GetPublicKey(seed);
    const good = ed25519Sign(msg(7), seed);
    const twin = decodeBase64url(malleableSig(encodeBase64url(good)), 64);
    expect(await textbookEd25519Verify(good, msg(7), pk)).toBe(true);
    expect(await textbookEd25519Verify(twin, msg(7), pk)).toBe(false);
  });

  it('rejects malformed shapes without throwing: wrong lengths, off-curve R, off-curve key', async () => {
    const seed = Uint8Array.from({ length: 32 }, (_, i) => 0x40 + i);
    const pk = ed25519GetPublicKey(seed);
    const sig = ed25519Sign(msg(1), seed);
    expect(await textbookEd25519Verify(sig.subarray(0, 63), msg(1), pk)).toBe(false);
    expect(await textbookEd25519Verify(sig, msg(1), pk.subarray(0, 31))).toBe(false);
    const offCurve = Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? 2 : 0)); // y = 2: x^2 is a non-residue
    expect(await textbookEd25519Verify(Uint8Array.from([...offCurve, ...sig.subarray(32)]), msg(1), pk)).toBe(false);
    expect(await textbookEd25519Verify(sig, msg(1), offCurve)).toBe(false);
  });
});

describe('forgery oracle (identityForgeryHolds, smallOrderRSignature) vs the textbook verifier and the strict verifier', () => {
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

  // Two independent derivations must agree exactly: the closed-form predicate (k mod order == 0) and full point math.
  it('for every small-order key, identityForgeryHolds(msg) predicts textbook acceptance of (R=identity, S=0) exactly, and strict never accepts', async () => {
    const sig = identityRZeroSSignature();
    for (const [hex, order] of KEYS) {
      const pk = hexToBytes(hex);
      let accepted = 0;
      for (let i = 0; i < 12; i++) {
        const holds = await identityForgeryHolds(order, pk, msg(i));
        expect(await textbookEd25519Verify(sig, msg(i), pk), `${hex.slice(0, 12)} message ${i}`).toBe(holds);
        expect(ed25519VerifyStrict(sig, msg(i), pk), `${hex.slice(0, 12)} strict ${i}`).toBe(false);
        if (holds) accepted++;
      }
      if (order === 1) expect(accepted).toBe(12);
      else expect(accepted).toBeLessThan(12); // grinding is needed for order > 1
    }
  });

  it('own-key forgery with small-order R: textbook accepts (cofactorless and cofactored), strict rejects, bound to its message', async () => {
    const seed = Uint8Array.from({ length: 32 }, (_, i) => 0x70 + i);
    const pk = ed25519GetPublicKey(seed);
    for (let i = 0; i < 4; i++) {
      const sig = await smallOrderRSignature(seed, pk, msg(i));
      expect(Buffer.from(sig.subarray(0, 32)).equals(Buffer.from(IDENTITY_POINT_ENCODING))).toBe(true);
      expect(await textbookEd25519Verify(sig, msg(i), pk)).toBe(true);
      expect(await textbookEd25519Verify(sig, msg(i), pk, { cofactored: true })).toBe(true);
      expect(ed25519VerifyStrict(sig, msg(i), pk)).toBe(false);
      expect(await textbookEd25519Verify(sig, msg(i + 100), pk)).toBe(false); // bound to its message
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

// INFORMATIONAL ONLY. Records which forgeries THIS host engine (WebCrypto/OpenSSL) accepts. It documents the build the
// suite ran on (observed: Node 22.23.5 accepts the identity-key forgeries, Node 24.22.3 rejects them) and never gates: the only
// assertion is that the probe ran and saw every forged vector. Nothing else in the suite consults the engine.
describe('engine probe (informational, never gates)', () => {
  it('records which forged vectors the host engine accepts', async () => {
    const legacy = createLegacyTsPort();
    const rows: { name: string; textbook: boolean; cofactored: boolean; strict: boolean; engine: boolean }[] = [];
    for (const v of buildVerifyVectors(loadCorpus(), legacy).filter((x) => /^tamper\/(small-order|mixed-order)/.test(x.name))) {
      const { sig: sigText, ...rest } = JSON.parse(String(await v.wire())) as Record<string, unknown>;
      const message = await legacy.canonicalize(rest);
      if (!message.ok) throw new Error(`canonicalize failed for ${v.name}`);
      const key = publicKeyFromDid(String(rest['author']));
      const sig = decodeBase64url(String(sigText), 64);
      rows.push({
        name: v.name,
        textbook: await textbookEd25519Verify(sig, message.value, key),
        cofactored: await textbookEd25519Verify(sig, message.value, key, { cofactored: true }),
        strict: ed25519VerifyStrict(sig, message.value, key),
        engine: await engineEd25519Verify(sig, message.value, key),
      });
    }
    const accepted = rows.filter((r) => r.engine).map((r) => r.name);
    console.info(
      `[engine-probe] node ${process.version} openssl ${process.versions.openssl}: host engine accepts ${accepted.length}/${rows.length} forged vectors (informational)\n` +
        rows.map((r) => `  ${r.name.padEnd(56)} textbook=${r.textbook} cofactored=${r.cofactored} strict=${r.strict} engine=${r.engine}`).join('\n'),
    );
    expect(rows).toHaveLength(13); // the probe ran over every forged vector; the engine column is data, not an assertion
  });
});
