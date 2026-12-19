// The strict-minus-one verifier oracle feeds the mutants that isolate one strict-verify property each (cofactored R, no S < L,
// no torsion check) and the documented equivalent mutant (lenient decoding). A wrong oracle would make those mutants prove
// nothing, so it is validated here: against the production strict verifier, against the textbook oracle it is built on, and
// against forgeries that only a missing small-order / torsion / canonical check would let through. Engine-free throughout.
import {
  decodeBase64url,
  ed25519GetPublicKey,
  ed25519Sign,
  ed25519VerifyStrict,
  encodeBase64url,
  publicKeyFromDid,
} from '@classrup/security';
import { describe, expect, it } from 'vitest';
import { bytesToHex, hexToBytes } from './bytes.ts';
import { createLegacyTsPort } from './index.ts';
import {
  ED25519_GROUP_ORDER,
  SMALL_ORDER_POINT_ORDER,
  bigIntToLeBytes,
  challengeScalar,
  leBytesToBigInt,
  malleableSig,
  sha512Bytes,
} from './oracles/ed25519.ts';
import { decodePointLenient, textbookBasePoint, textbookEd25519Verify, textbookPointsEqual } from './oracles/ed25519-textbook.ts';
import { classifyPointEncoding, ed25519VerifyVariant, type VerifyRelaxation } from './oracles/ed25519-variants.ts';
import { NON_CANONICAL_IDENTITY_KEYS, PINNED_MIXED_ORDER_WIRES, SMALL_ORDER_KEYS_HEX } from './vectors-forgery.ts';

const legacy = createLegacyTsPort();
const msg = (i: number): Uint8Array => new TextEncoder().encode(`variant-message-${i}`);
const seedOf = (i: number): Uint8Array => Uint8Array.from({ length: 32 }, (_, j) => (i * 17 + j * 3 + 1) & 0xff);
const BASE_POINT_ENCODING = '5866666666666666666666666666666666666666666666666666666666666666'; // RFC 8032 section 5.1
const L = ED25519_GROUP_ORDER;
const P = 2n ** 255n - 19n;

const SINGLE_RELAXATIONS: readonly VerifyRelaxation[] = [
  { acceptScalarAtOrAboveOrder: true },
  { acceptMixedOrderKey: true },
  { acceptMixedOrderR: true },
  { cofactored: true },
  { acceptNonCanonicalEncodings: true },
];
const EVERY_RELAXATION_AT_ONCE: VerifyRelaxation = {
  acceptScalarAtOrAboveOrder: true,
  acceptMixedOrderKey: true,
  acceptMixedOrderR: true,
  cofactored: true,
  acceptNonCanonicalEncodings: true,
};
const ALL_VARIANTS: readonly VerifyRelaxation[] = [{}, ...SINGLE_RELAXATIONS, { acceptMixedOrderKey: true, acceptMixedOrderR: true }, { cofactored: true, acceptMixedOrderR: true }, EVERY_RELAXATION_AT_ONCE];

interface Pinned {
  readonly key: Uint8Array;
  readonly sig: Uint8Array;
  readonly message: Uint8Array;
}

async function pinned(wire: string): Promise<Pinned> {
  const { sig, ...rest } = JSON.parse(wire) as Record<string, unknown> & { author: string; sig: string };
  const message = await legacy.canonicalize(rest);
  if (!message.ok) throw new Error(`canonicalize failed: ${message.error.code}`);
  return { key: publicKeyFromDid(rest.author), sig: decodeBase64url(String(sig), 64), message: message.value };
}

const verify = (p: Pinned, relax?: VerifyRelaxation): Promise<boolean> => ed25519VerifyVariant(p.sig, p.message, p.key, relax);

/** Clamped secret scalar of a seed (RFC 8032 section 5.1.5): [a]B is the key ed25519GetPublicKey(seed). */
async function secretScalar(seed: Uint8Array): Promise<bigint> {
  const h = await sha512Bytes(seed);
  return leBytesToBigInt(h.subarray(0, 32).map((b, i) => (i === 0 ? b & 0xf8 : i === 31 ? (b & 0x7f) | 0x40 : b)));
}

describe('point classification built on the textbook oracle', () => {
  it('the RFC 8032 base point encoding decodes to the textbook base point and is prime-order', () => {
    const decoded = decodePointLenient(hexToBytes(BASE_POINT_ENCODING));
    expect(decoded !== null && textbookPointsEqual(decoded, textbookBasePoint())).toBe(true);
    expect(classifyPointEncoding(hexToBytes(BASE_POINT_ENCODING))?.kind).toBe('prime-order');
  });

  it('classifies the 8 canonical small-order encodings: identity (order 1) or small-order, canonical, none prime-order', () => {
    for (const hex of SMALL_ORDER_KEYS_HEX) {
      const c = classifyPointEncoding(hexToBytes(hex));
      expect(c, hex).not.toBeNull();
      expect(c?.canonical, hex).toBe(true);
      expect(c?.kind, hex).toBe(SMALL_ORDER_POINT_ORDER[hex] === 1 ? 'identity' : 'small-order');
    }
  });

  it('a real public key is prime-order; the pinned mixed-order key and R are mixed-order (neither small-order nor torsion-free)', async () => {
    expect(classifyPointEncoding(ed25519GetPublicKey(seedOf(3)))?.kind).toBe('prime-order');
    const key = await pinned(PINNED_MIXED_ORDER_WIRES.key);
    const r = await pinned(PINNED_MIXED_ORDER_WIRES.r);
    expect(classifyPointEncoding(key.key)?.kind).toBe('mixed-order');
    expect(classifyPointEncoding(r.sig.subarray(0, 32))?.kind).toBe('mixed-order');
    expect(classifyPointEncoding(r.key)?.kind).toBe('prime-order');
  });

  it('strict decode refuses non-canonical encodings; lenient decode accepts them and reports canonical:false', () => {
    for (const k of NON_CANONICAL_IDENTITY_KEYS) {
      expect(classifyPointEncoding(hexToBytes(k.hex)), k.name).toBeNull();
      const lenient = classifyPointEncoding(hexToBytes(k.hex), { lenient: true });
      expect(lenient?.canonical, k.name).toBe(false);
      expect(lenient?.kind, k.name).toBe('identity');
    }
    expect(classifyPointEncoding(new Uint8Array(31))).toBeNull();
    expect(classifyPointEncoding(hexToBytes('02'.padEnd(64, '0'))), 'y = 2 is not on the curve').toBeNull();
  });
});

describe('ed25519VerifyVariant with no relaxation is the strict verifier', () => {
  it('agrees with @classrup/security ed25519VerifyStrict on honest signatures, bit-flips, wrong keys and wrong messages', async () => {
    for (let i = 0; i < 6; i++) {
      const seed = seedOf(i);
      const pk = ed25519GetPublicKey(seed);
      const sig = ed25519Sign(msg(i), seed);
      expect(ed25519VerifyStrict(sig, msg(i), pk), `honest ${i}`).toBe(true);
      expect(await ed25519VerifyVariant(sig, msg(i), pk), `variant honest ${i}`).toBe(true);
      const flipped = sig.slice();
      flipped[40] = (flipped[40] ?? 0) ^ 1;
      expect(await ed25519VerifyVariant(flipped, msg(i), pk), `flip ${i}`).toBe(ed25519VerifyStrict(flipped, msg(i), pk));
      expect(await ed25519VerifyVariant(sig, msg(i + 100), pk), `message ${i}`).toBe(false);
      expect(await ed25519VerifyVariant(sig, msg(i), ed25519GetPublicKey(seedOf(i + 50))), `key ${i}`).toBe(false);
    }
  });

  it('rejects every pinned forgery: mixed-order key, mixed-order R, and the (identity R, S=0) shape under each small-order key', async () => {
    expect(await verify(await pinned(PINNED_MIXED_ORDER_WIRES.key))).toBe(false);
    expect(await verify(await pinned(PINNED_MIXED_ORDER_WIRES.r))).toBe(false);
    const sig = new Uint8Array(64);
    sig[0] = 1;
    for (const hex of [...SMALL_ORDER_KEYS_HEX, ...NON_CANONICAL_IDENTITY_KEYS.map((k) => k.hex)]) {
      for (let i = 0; i < 4; i++) expect(await ed25519VerifyVariant(sig, msg(i), hexToBytes(hex)), hex).toBe(false);
    }
  });

  it('rejects wrong lengths instead of throwing', async () => {
    const pk = ed25519GetPublicKey(seedOf(1));
    expect(await ed25519VerifyVariant(new Uint8Array(63), msg(1), pk)).toBe(false);
    expect(await ed25519VerifyVariant(new Uint8Array(64), msg(1), pk.subarray(0, 31))).toBe(false);
  });
});

// Small-order rejection is what keeps every relaxation from re-opening the universal forgeries. These cases make the
// textbook equation hold for a small-order KEY with an honest prime-order R (S = a mod L, message ground until the
// challenge k is a multiple of 8, so [k]A = identity for any small-order A), and for a small-order non-identity R under an
// honest key (cofactored equation only). They are real forgeries (the textbook oracle accepts them); the variant oracle
// must reject them under the strict policy AND under every single relaxation AND under all relaxations at once.
describe('small-order rejection is pinned: forgeries only a missing small-order check would accept', () => {
  async function groundedSmallOrderKeyForgery(keyHex: string): Promise<Pinned> {
    const key = hexToBytes(keyHex);
    const seed = seedOf(77);
    const r = ed25519GetPublicKey(seed); // R = [a]B
    const s = (await secretScalar(seed)) % L; // [S]B = [a]B = R, so the equation reduces to [k]A = identity
    for (let nonce = 0; nonce < 4096; nonce++) {
      const message = new TextEncoder().encode(`small-order-key-forgery-${keyHex.slice(0, 8)}-${nonce}`);
      if ((await challengeScalar(r, key, message)) % 8n === 0n) {
        return { key, message, sig: Uint8Array.from([...r, ...bigIntToLeBytes(s, 32)]) };
      }
    }
    throw new Error(`no message with k % 8 == 0 for ${keyHex}`);
  }

  const KEYS = [...SMALL_ORDER_KEYS_HEX, ...NON_CANONICAL_IDENTITY_KEYS.map((k) => k.hex)];

  it('small-order key (R = [a]B, S = a, k % 8 == 0): the textbook oracle accepts, the variant oracle rejects under every relaxation', async () => {
    expect(KEYS).toHaveLength(10);
    for (const hex of KEYS) {
      const f = await groundedSmallOrderKeyForgery(hex);
      expect(await textbookEd25519Verify(f.sig, f.message, f.key), `${hex} is a real forgery for the textbook equation`).toBe(true);
      expect(ed25519VerifyStrict(f.sig, f.message, f.key), `${hex} strict`).toBe(false);
      for (const relax of ALL_VARIANTS) expect(await verify(f, relax), `${hex} ${JSON.stringify(relax)}`).toBe(false);
    }
  });

  it('small-order non-identity R under an honest key (S = k*a mod L, cofactored equation): accepted by textbook-cofactored, rejected by every variant', async () => {
    const seed = seedOf(78);
    const pk = ed25519GetPublicKey(seed);
    const a = await secretScalar(seed);
    const nonIdentity = SMALL_ORDER_KEYS_HEX.filter((hex) => SMALL_ORDER_POINT_ORDER[hex] !== 1);
    expect(nonIdentity).toHaveLength(7); // orders 2, 4, 4, 8, 8, 8, 8
    for (const hex of nonIdentity) {
      const r = hexToBytes(hex);
      const message = msg(5);
      const k = await challengeScalar(r, pk, message);
      const sig = Uint8Array.from([...r, ...bigIntToLeBytes((k * a) % L, 32)]);
      expect(await textbookEd25519Verify(sig, message, pk, { cofactored: true }), `${hex} cofactored forgery is real`).toBe(true);
      expect(await textbookEd25519Verify(sig, message, pk), `${hex} cofactorless equation fails`).toBe(false);
      expect(ed25519VerifyStrict(sig, message, pk), `${hex} strict`).toBe(false);
      for (const relax of ALL_VARIANTS) expect(await ed25519VerifyVariant(sig, message, pk, relax), `${hex} ${JSON.stringify(relax)}`).toBe(false);
    }
  });
});

describe('each relaxation accepts exactly the shape it names and nothing else', () => {
  it('acceptScalarAtOrAboveOrder accepts the S+L twin of an honest signature; strict and the other relaxations reject it', async () => {
    const seed = seedOf(9);
    const pk = ed25519GetPublicKey(seed);
    const sig = ed25519Sign(msg(9), seed);
    const twin = decodeBase64url(malleableSig(encodeBase64url(sig)), 64);
    expect(bytesToHex(twin.subarray(0, 32))).toBe(bytesToHex(sig.subarray(0, 32)));
    expect(bytesToHex(twin.subarray(32))).not.toBe(bytesToHex(sig.subarray(32)));
    expect(ed25519VerifyStrict(twin, msg(9), pk)).toBe(false);
    expect(await ed25519VerifyVariant(twin, msg(9), pk)).toBe(false);
    expect(await ed25519VerifyVariant(twin, msg(9), pk, { acceptScalarAtOrAboveOrder: true })).toBe(true);
    for (const other of [{ acceptMixedOrderKey: true, acceptMixedOrderR: true }, { acceptMixedOrderR: true, cofactored: true }, { acceptNonCanonicalEncodings: true }, { cofactored: true }] as const) {
      expect(await ed25519VerifyVariant(twin, msg(9), pk, other), JSON.stringify(other)).toBe(false);
    }
  });

  it('no torsion check at all (acceptMixedOrderKey + acceptMixedOrderR, cofactorless) accepts the pinned A=P+T8 wire and not the mixed-order R wire', async () => {
    const keyWire = await pinned(PINNED_MIXED_ORDER_WIRES.key);
    const rWire = await pinned(PINNED_MIXED_ORDER_WIRES.r);
    const noTorsionCheck: VerifyRelaxation = { acceptMixedOrderKey: true, acceptMixedOrderR: true };
    expect(await verify(keyWire, noTorsionCheck)).toBe(true);
    expect(await verify(rWire, noTorsionCheck), 'the cofactorless equation fails for R=rB+T8').toBe(false);
    // The pinned key wire's torsion-cancelling R is itself mixed-order, so tolerating only the key (or only R) is not enough.
    expect(await verify(keyWire, { acceptMixedOrderKey: true })).toBe(false);
    expect(await verify(keyWire, { acceptMixedOrderR: true })).toBe(false);
    expect(await verify(keyWire, { acceptMixedOrderR: true, cofactored: true }), 'key torsion check still on').toBe(false);
    expect(await verify(keyWire, { acceptScalarAtOrAboveOrder: true })).toBe(false);
  });

  it('cofactored + acceptMixedOrderR accepts the pinned R=rB+T8 wire; each half alone does not, and the key wire stays rejected', async () => {
    const keyWire = await pinned(PINNED_MIXED_ORDER_WIRES.key);
    const rWire = await pinned(PINNED_MIXED_ORDER_WIRES.r);
    expect(await verify(rWire, { acceptMixedOrderR: true, cofactored: true })).toBe(true);
    expect(await verify(rWire, { acceptMixedOrderR: true }), 'cofactorless equation fails for R=rB+T8').toBe(false);
    expect(await verify(rWire, { cofactored: true }), 'R torsion check still on').toBe(false);
    expect(await verify(keyWire, { acceptMixedOrderR: true, cofactored: true })).toBe(false);
  });

  it('every relaxation still accepts every honest signature (relaxations only widen acceptance)', async () => {
    for (let i = 0; i < 3; i++) {
      const seed = seedOf(20 + i);
      const pk = ed25519GetPublicKey(seed);
      const sig = ed25519Sign(msg(i), seed);
      for (const relax of ALL_VARIANTS) expect(await ed25519VerifyVariant(sig, msg(i), pk, relax), `${i} ${JSON.stringify(relax)}`).toBe(true);
    }
  });
});

describe('cross-check against the textbook oracle it is built on', () => {
  // With the torsion checks and the canonical-encoding check off, the variant oracle may reject only what the textbook
  // oracle also rejects, plus small-order A or R (the one property that is never relaxed). On inputs with no small-order
  // point the two must therefore agree exactly, cofactorless and cofactored.
  it('agrees with textbookEd25519Verify on every non-small-order input once the torsion and canonical checks are off', async () => {
    const inputs: { sig: Uint8Array; message: Uint8Array; key: Uint8Array; label: string }[] = [];
    for (let i = 0; i < 5; i++) {
      const seed = seedOf(30 + i);
      const key = ed25519GetPublicKey(seed);
      const sig = ed25519Sign(msg(i), seed);
      inputs.push({ sig, message: msg(i), key, label: `honest ${i}` });
      const flipped = sig.slice();
      flipped[3] = (flipped[3] ?? 0) ^ 0x10;
      inputs.push({ sig: flipped, message: msg(i), key, label: `flipped R ${i}` });
      inputs.push({ sig, message: msg(i + 9), key, label: `wrong message ${i}` });
      inputs.push({ sig, message: msg(i), key: ed25519GetPublicKey(seedOf(60 + i)), label: `wrong key ${i}` });
    }
    for (const [label, wire] of Object.entries(PINNED_MIXED_ORDER_WIRES)) {
      const p = await pinned(wire);
      inputs.push({ sig: p.sig, message: p.message, key: p.key, label: `pinned ${label}` });
    }
    for (const cofactored of [false, true]) {
      const relax: VerifyRelaxation = { acceptMixedOrderKey: true, acceptMixedOrderR: true, acceptNonCanonicalEncodings: true, cofactored };
      let accepted = 0;
      for (const x of inputs) {
        const variant = await ed25519VerifyVariant(x.sig, x.message, x.key, relax);
        const textbook = await textbookEd25519Verify(x.sig, x.message, x.key, { cofactored });
        expect(variant, `${x.label} cofactored=${cofactored}`).toBe(textbook);
        if (variant) accepted++;
      }
      expect(accepted, `some inputs verify (cofactored=${cofactored}), so agreement is not vacuous`).toBeGreaterThanOrEqual(cofactored ? 7 : 6);
    }
  });
});

describe('acceptNonCanonicalEncodings is an equivalent relaxation for forgery purposes', () => {
  // A non-canonical encoding of a point is y + p < 2^255, so y is in 0..18, or the x = 0 sign-bit twin. Lenient decoding
  // therefore only widens acceptance to those (at most 19 * 2) encodings. EVERY one that decodes is small-order or
  // mixed-order, never prime-order, and the verifier keeps rejecting both: the equivalence holds because the small-order
  // rule is applied to the DECODED point (a verifier that blocklists the 8 canonical byte strings instead would accept the
  // two non-canonical identity keys, which tamper/small-order-key/noncanonical-* exist to catch).
  const encodeLe = (y: bigint, signBit: boolean): Uint8Array => {
    const out = bigIntToLeBytes(y, 32);
    if (signBit) out[31] = (out[31] ?? 0) | 0x80;
    return out;
  };

  it('every non-canonical alias that decodes is identity, small-order or mixed-order; none is prime-order', () => {
    const kinds = new Map<string, number>();
    for (let y = 0n; y < 19n; y++) {
      for (const signBit of [false, true]) {
        const lenient = classifyPointEncoding(encodeLe(y + P, signBit), { lenient: true });
        if (lenient === null) continue; // y+p is not on the curve
        expect(lenient.canonical, `y=${y}`).toBe(false);
        expect(classifyPointEncoding(encodeLe(y + P, signBit)), 'strict decode refuses it').toBeNull();
        kinds.set(lenient.kind, (kinds.get(lenient.kind) ?? 0) + 1);
      }
    }
    expect(kinds.size).toBeGreaterThan(0);
    expect(kinds.has('identity') || kinds.has('small-order')).toBe(true);
    expect(kinds.has('prime-order'), `alias kinds: ${JSON.stringify([...kinds])}`).toBe(false);
  });

  it('the non-canonical identity keys are NOT in the 8-string canonical blocklist (so a bytes blocklist would miss them)', () => {
    for (const k of NON_CANONICAL_IDENTITY_KEYS) expect(SMALL_ORDER_KEYS_HEX, k.name).not.toContain(k.hex);
  });

  it('lenient-decode variant gives the same verdict as strict on every small-order, non-canonical identity and pinned forgery shape', async () => {
    const sig = new Uint8Array(64);
    sig[0] = 1;
    for (const hex of [...SMALL_ORDER_KEYS_HEX, ...NON_CANONICAL_IDENTITY_KEYS.map((k) => k.hex)]) {
      for (let i = 0; i < 4; i++) {
        const strict = await ed25519VerifyVariant(sig, msg(i), hexToBytes(hex));
        const lenient = await ed25519VerifyVariant(sig, msg(i), hexToBytes(hex), { acceptNonCanonicalEncodings: true });
        expect(lenient, `${hex} ${i}`).toBe(strict);
      }
    }
    for (const wire of Object.values(PINNED_MIXED_ORDER_WIRES)) {
      const p = await pinned(wire);
      expect(await verify(p, { acceptNonCanonicalEncodings: true })).toBe(await verify(p));
    }
  });
});
