// Forged-signature verify vectors. Without these a port that falls back to a NON-strict Ed25519 verify (the host engine's
// WebCrypto/OpenSSL is what the alpha envelope used before the P1 fix) passes every other case yet accepts a forgery.
// "Non-strict" is defined by the pure-JS textbook oracle (oracles/ed25519-textbook.ts), never by the host engine: engine
// verdicts on these inputs differ between Node builds.
// Every vector here must be rejected with PORT_SIGNATURE_INVALID, i.e. by the SIGNATURE check, not by an earlier one:
// the cid is always correct and the author did always decodes.
//
// Shapes:
//  1. tamper/small-order-key/*   author = did:key of a small-order key, sig = R(identity) || S(0). The textbook
//     equation [S]B == R + [k]A reduces to [k]A == identity, true for ANY message when A has order 1 and for k a
//     multiple of ord(A) otherwise. So each envelope carries a GROUND nonce (payload.nonce, deterministic from 0) that
//     makes the equation hold: a non-strict verifier really accepts it (validated in vectors.test.ts / oracles.test.ts).
//  2. tamper/small-order-r/*     honest prime-order key (golden root), R = identity encoding, S = k*a mod L.
//  3. tamper/mixed-order/*       pinned wires (below): mixed-order key A = P + T8; mixed-order R = rB + T8.
//  4. tamper/alpha-bound-control/*  the two alpha-envelope shapes whose signature is bound to the ALPHA signed bytes.
//     They cannot be valid forgeries over CTR-FED-001 bytes: negative controls that EVERY verifier must reject.
import { decodeBase64url, encodeBase64url } from '@classrup/security';
import { hexToBytes } from './bytes.ts';
import type { ConformanceCorpus } from './corpus.ts';
import { ed25519DidFromKeyBytes } from './oracles/did-key.ts';
import { SMALL_ORDER_POINT_ORDER, identityForgeryHolds, identityRZeroSSignatureText, smallOrderRSignature } from './oracles/ed25519.ts';
import type { ProtocolPort } from './port.ts';
import { goldenKey, goldenSeed, type Json, type VerifyVector } from './vectors-base.ts';

/** The 8 canonical small-order Ed25519 point encodings (tests/fixtures/federation/rfc8032.json smallOrderPublicKeys). */
export const SMALL_ORDER_KEYS_HEX: readonly string[] = Object.freeze([
  '0100000000000000000000000000000000000000000000000000000000000000', // identity (0,1), order 1
  'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f', // (0,-1), order 2
  '0000000000000000000000000000000000000000000000000000000000000000', // y=0, order 4
  '0000000000000000000000000000000000000000000000000000000000000080', // y=0, other x sign, order 4
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a', // order 8
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa', // order 8
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05', // order 8
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85', // order 8
]);

/** Non-canonical encodings that decode to the identity point on lenient decoders. */
export const NON_CANONICAL_IDENTITY_KEYS: readonly { readonly name: string; readonly hex: string }[] = Object.freeze([
  { name: 'sign-bit', hex: '0100000000000000000000000000000000000000000000000000000000000080' }, // x = 0 with the sign bit set
  { name: 'y-p-plus-1', hex: 'eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f' }, // y = p + 1 aliases y = 1
]);

/**
 * PINNED FORGERY SHAPES copied verbatim from packages/federation/src/envelope.test.ts (FORGERIES + SIG_IDENTITY_R_ZERO_S;
 * P1 remediation of the alpha envelope, vectors generated offline with noble Point math over the ALPHA signed bytes).
 * `universal`: identity-class keys; with R = identity, S = 0 the signature verifies for ANY message, so these shapes
 * carry over to CTR-FED-001 bytes unchanged (author did + signature; the cid is recomputed). They are the same keys as
 * SMALL_ORDER_KEYS_HEX[0] and NON_CANONICAL_IDENTITY_KEYS (vectors.test.ts asserts the equality).
 * `messageBound`: signature depends on the alpha bytes (torsion-cancelling R / own-key scalar), so over CTR-FED-001
 * bytes they are mere negative controls; the real equivalents are PINNED_MIXED_ORDER_WIRES and shape 2 above.
 */
export const ALPHA_PINNED_FORGERIES = Object.freeze({
  sigIdentityRZeroS: 'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  universal: [
    { name: 'small-order key A=identity, R=identity, S=0', did: 'did:key:z6MkeXATEjyXENzBXBxgC5EHk2JE5aqd7qMGGtDpLUH1e2Sj' },
    { name: 'non-canonical key A=identity with sign bit', did: 'did:key:z6MkeXATEjyXENzBXBxgC5EHk2JE5aqd7qMGGtDpLUH1e2Uw' },
    { name: 'non-canonical key A=identity with y=p+1', did: 'did:key:z6MkvYDV6cfbwNp6jpaZGAcYpZgdfuK59wb3FKdA8t7sBVka' },
  ],
  messageBound: [
    {
      name: 'mixed-order key A=P+T8, torsion-cancelling R',
      did: 'did:key:z6MkrdrVLUn6GaiCDRxP9YJbPc4XvnXGvfYXo9bu4CVAupUo',
      sig: '5v8OSVWSWyEA6M7rvU_-k-b9_HHCJrM0CaVw2RYlT3Kw-GQeyK5srwe5zM_aesJ1wvi_vapeh53na7QhzpUMAg',
    },
    {
      name: 'small-order R=identity with prime-order key',
      did: 'did:key:z6MkehRgf7yJbgaGfYsdoAsKdBPE3dj2CYhowQdcjqSJgvVd',
      sig: 'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA1vTuzw3TEYc8uURcC6aam8r1o3oXDr0FHlxJRt7aqCg',
    },
  ],
} as const);

/**
 * PINNED wires, CTR-FED-001 bytes, synthetic. Generated offline with @noble/curves 2.4.0 Point math (the version pinned
 * by @classrup/security) from seeds 0x31..0x50 (`key`) and 0x51..0x70 (`r`); T8 = point c7176a70...ac037a (order 8).
 *  key: A = [a]B + T8 (mixed order). r = SHA-512(seed || M) mod L; R = [r]B + [m]T8 with m in 0..7 such that
 *       (m + k) % 8 == 0, k = SHA-512(R || A || M) mod L; S = r + k*a mod L. The COFACTORLESS equation holds:
 *       the textbook cofactorless and the cofactored oracle verifiers accept; the strict verifier rejects the mixed-order key.
 *  r:   honest A = [a]B, R = [r]B + T8 (mixed order), S = r + k*a. Only the COFACTORED equation [8][S]B == [8]R + [8][k]A
 *       holds: cofactorless verifiers reject, ZIP-215 / cofactored verifiers accept; strict rejects.
 * M = JCS(wire minus sig). A strict verifier that only checks "not small order" (not torsion-free) would still accept `key`.
 */
export const PINNED_MIXED_ORDER_WIRES = Object.freeze({
  key: '{"v":1,"type":"classrup.test.forgery/v1","author":"did:key:z6MkfLTfCv9D4rfr2pftnkYxvhu8NEcAAVp24GYaFdiE9w5J","createdAt":"2026-11-04T10:00:00.000Z","seq":1,"prev":null,"payload":{"note":"mixed-order key A=P+T8 torsion-cancelling R"},"ext":{},"cid":"sha256-hYX4Q6cT6syvu2sthtGWAKeRarwQmZwT6oLyYwIyMA4","sig":"zIyhOb8zA66OFe96GNTgDhdPLM-K94Km80j-59TEbQOKRdhJacEW6hzZTetoKImIfgSB5i2bgK1wtHagfj0zCg"}',
  r: '{"v":1,"type":"classrup.test.forgery/v1","author":"did:key:z6MkfrNEpveNVBhgjGTaF6uyGF7u6UkSEsZX6guWuUkZZdmA","createdAt":"2026-11-04T10:00:00.000Z","seq":1,"prev":null,"payload":{"note":"mixed-order R=rB+T8 honest key"},"ext":{},"cid":"sha256-1u2UKJrF2bNbcYYk9hx3T9Mm3p6yOMFSC_7QU4hFd4g","sig":"vcsYzVepzjq8_V2vrHCrR7UDmcHWaRu0hmvxLRZ9WtnxQl7w8kCFPlI6PDQfA5q_h728c-N1dZQsCvhg-JHKDQ"}',
} as const);

const MAX_GRIND = 2048;
const CREATED_AT = '2026-11-04T10:00:00.000Z';

const label = (hex: string): string => `${hex.slice(0, 8)}..${hex.slice(-8)}`;

interface Forgery {
  readonly body: Json;
  readonly message: Uint8Array;
}

/** Envelope body + the exact bytes the signature covers (JCS of body with cid), both derived through the helper port. */
async function forgeryBody(helper: ProtocolPort, author: string, shape: string, nonce: number): Promise<Forgery> {
  const unsigned: Json = { v: 1, type: 'classrup.test.forgery/v1', author, createdAt: CREATED_AT, seq: 1, prev: null, payload: { shape, nonce }, ext: { stream: 'pub' } };
  const cid = await helper.cidOf(unsigned);
  if (!cid.ok) throw new Error(`helper cidOf failed: ${cid.error.code}`);
  const body: Json = { ...unsigned, cid: cid.value };
  const message = await helper.canonicalize(body);
  if (!message.ok) throw new Error(`helper canonicalize failed: ${message.error.code}`);
  return { body, message: message.value };
}

/** Grinds payload.nonce (deterministic, from 0) until R=identity,S=0 satisfies the textbook equation for the key. */
async function groundedSmallOrderKeyWire(helper: ProtocolPort, keyHex: string, order: 1 | 2 | 4 | 8): Promise<string> {
  const key = hexToBytes(keyHex);
  const author = ed25519DidFromKeyBytes(key);
  for (let nonce = 0; nonce < MAX_GRIND; nonce++) {
    const f = await forgeryBody(helper, author, 'small-order-key', nonce);
    if (await identityForgeryHolds(order, key, f.message)) return JSON.stringify({ ...f.body, sig: identityRZeroSSignatureText() });
  }
  throw new Error(`no nonce below ${MAX_GRIND} satisfies the identity forgery for key ${label(keyHex)}`);
}

async function ownKeySmallOrderRWire(corpus: ConformanceCorpus, helper: ProtocolPort): Promise<string> {
  const k = goldenKey(corpus, 'rootSigned');
  const f = await forgeryBody(helper, k.did, 'small-order-r', 0);
  const sig = await smallOrderRSignature(goldenSeed(corpus, 'rootSigned'), decodeBase64url(k.publicKeyBase64url, 32), f.message);
  return JSON.stringify({ ...f.body, sig: encodeBase64url(sig) });
}

async function messageBoundWire(helper: ProtocolPort, did: string, sig: string, shape: string): Promise<string> {
  const f = await forgeryBody(helper, did, shape, 0);
  return JSON.stringify({ ...f.body, sig });
}

export function buildForgeryVerifyVectors(corpus: ConformanceCorpus, helper: ProtocolPort): VerifyVector[] {
  const out: VerifyVector[] = [];
  const add = (name: string, wire: () => Promise<string>): void => {
    out.push({ name, wire, expect: 'PORT_SIGNATURE_INVALID' });
  };
  for (const hex of SMALL_ORDER_KEYS_HEX) {
    const order = SMALL_ORDER_POINT_ORDER[hex];
    if (order === undefined) throw new Error(`no order recorded for small-order key ${label(hex)}`);
    add(`tamper/small-order-key/${label(hex)}`, () => groundedSmallOrderKeyWire(helper, hex, order));
  }
  for (const k of NON_CANONICAL_IDENTITY_KEYS) add(`tamper/small-order-key/noncanonical-${k.name}`, () => groundedSmallOrderKeyWire(helper, k.hex, 1));
  add('tamper/small-order-r/own-key-identity-r', () => ownKeySmallOrderRWire(corpus, helper));
  add('tamper/mixed-order/key-pinned-wire', async () => PINNED_MIXED_ORDER_WIRES.key);
  add('tamper/mixed-order/r-pinned-wire', async () => PINNED_MIXED_ORDER_WIRES.r);
  const [mixedKey, smallOrderR] = ALPHA_PINNED_FORGERIES.messageBound;
  add('tamper/alpha-bound-control/mixed-order-key', () => messageBoundWire(helper, mixedKey.did, mixedKey.sig, 'alpha-bound'));
  add('tamper/alpha-bound-control/small-order-r-prime-key', () => messageBoundWire(helper, smallOrderR.did, smallOrderR.sig, 'alpha-bound'));
  return out;
}
