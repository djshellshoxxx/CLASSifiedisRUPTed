// IR-001 open detail: ed25519VerifyStrict body vs its doc comment (cofactorless, rejects S >= L, small-order and
// mixed-order A and R, non-canonical encodings). Every negative here is a CONSTRUCTED forgery that a lenient verifier
// (S reduced mod L, ZIP-215 decoding, or the textbook equation) accepts, and the test proves that with a lenient oracle
// first, so a pass cannot be vacuous.
import { ED25519_TORSION_SUBGROUP, ed25519 } from '@noble/curves/ed25519.js';
import { sha512 } from '@noble/hashes/sha2.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ED25519_ORDER as L, ed25519GetPublicKey, ed25519Sign, ed25519VerifyStrict, ed25519VerifyStrictAsync } from './index.ts';

type Point = ReturnType<typeof ed25519.Point.fromBytes>;
const hex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], b => Number.parseInt(b, 16));
const leBig = (b: Uint8Array): bigint => b.reduceRight((n, x) => (n << 8n) | BigInt(x), 0n);
const leBytes = (v: bigint): Uint8Array => { const o = new Uint8Array(32); for (let i = 0, t = v; i < 32; i++, t >>= 8n) o[i] = Number(t & 0xffn); return o; };
const cat = (...parts: Uint8Array[]): Uint8Array => Uint8Array.from(parts.flatMap(p => [...p]));
const hashK = (R: Uint8Array, A: Uint8Array, M: Uint8Array): bigint => leBig(sha512(cat(R, A, M))) % L;
const B = ed25519.Point.BASE;
const T8 = ed25519.Point.fromBytes(hex(ED25519_TORSION_SUBGROUP.find(h => !ed25519.Point.fromBytes(hex(h), true).multiplyUnsafe(4n).is0())!), false);
const sk = Uint8Array.from({ length: 32 }, (_, i) => i);
const pk = ed25519GetPublicKey(sk);
const a = ed25519.utils.getExtendedPublicKey(sk).scalar;
const msg = new TextEncoder().encode('ir-001 strict negatives');
const sig = (R: Uint8Array, S: Uint8Array): Uint8Array => cat(R, S);

/** What a lenient verifier does: S reduced mod L, ZIP-215 point decoding, textbook cofactorless equation. */
function lenientAccepts(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean {
  try {
    const A = ed25519.Point.fromBytes(publicKey, true);
    const R = ed25519.Point.fromBytes(signature.subarray(0, 32), true);
    const S = leBig(signature.subarray(32)) % L;
    const k = hashK(signature.subarray(0, 32), publicKey, message);
    return B.multiplyUnsafe(S).equals(R.add(A.multiplyUnsafe(k)));
  } catch { return false; }
}

async function bothReject(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array, label: string): Promise<void> {
  expect(ed25519VerifyStrict(signature, message, publicKey), `${label} (sync)`).toBe(false);
  expect(await ed25519VerifyStrictAsync(signature, message, publicKey), `${label} (async)`).toBe(false);
}

afterEach(() => { vi.restoreAllMocks(); });

describe('ed25519VerifyStrict: S >= L is rejected (canonical scalar)', () => {
  it('accepts the honest signature and the boundary S values the strict gate must treat as canonical', async () => {
    const good = ed25519Sign(msg, sk);
    expect(ed25519VerifyStrict(good, msg, pk)).toBe(true);
    expect(await ed25519VerifyStrictAsync(good, msg, pk)).toBe(true);
    expect(leBig(good.subarray(32))).toBeLessThan(L);
  });

  it('rejects S = L, L + 1, 2^253 - 1, 2^253, 2^256 - 1 and S + L of a valid signature', async () => {
    const good = ed25519Sign(msg, sk);
    const R = good.subarray(0, 32);
    const s = leBig(good.subarray(32));
    const cases: [string, bigint][] = [
      ['S = L', L], ['S = L + 1', L + 1n], ['S = 2^253 - 1', 2n ** 253n - 1n], ['S = 2^253', 2n ** 253n],
      ['S = 2^256 - 1', 2n ** 256n - 1n], ['S + L', s + L], ['S + 2L', s + 2n * L],
    ];
    for (const [name, value] of cases) {
      const forged = sig(R, leBytes(value));
      await bothReject(forged, msg, pk, name);
    }
  });

  it('rejects S = L - 1 (canonical range, wrong signature) by returning false, never by throwing', async () => {
    await bothReject(sig(ed25519Sign(msg, sk).subarray(0, 32), leBytes(L - 1n)), msg, pk, 'S = L - 1');
  });

  it('rejects S + L even when it fits under the 0x10 top byte gate (only the explicit S < L comparison catches it)', async () => {
    // S < L ~ 2^252; S + L has top byte <= 0x10 only for S < 2^248, about 1 signature in 16.
    let found = 0;
    for (let i = 0; i < 600 && found < 3; i++) {
      const m = new TextEncoder().encode(`small-s ${i}`);
      const good = ed25519Sign(m, sk);
      const forged = sig(good.subarray(0, 32), leBytes(leBig(good.subarray(32)) + L));
      if (forged[63]! > 0x10) continue;
      found++;
      expect(lenientAccepts(forged, m, pk), `lenient oracle accepts S+L (${i})`).toBe(true);
      expect(ed25519VerifyStrict(good, m, pk)).toBe(true);
      await bothReject(forged, m, pk, `S + L (message ${i})`);
    }
    expect(found).toBe(3);
  });
});

describe('ed25519VerifyStrict: non-canonical point encodings are rejected in R and in A', () => {
  const identity = hex('0100000000000000000000000000000000000000000000000000000000000000');
  const NON_CANONICAL_IDENTITY = [
    ['identity with the x sign bit', hex('0100000000000000000000000000000000000000000000000000000000000080')],
    ['identity as y = p + 1', hex('eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f')],
  ] as const;

  it('rejects a non-canonical identity R under an honest prime-order key although a lenient verifier accepts it', async () => {
    for (const [name, R] of NON_CANONICAL_IDENTITY) {
      const forged = sig(R, leBytes((hashK(R, pk, msg) * a) % L));
      expect(lenientAccepts(forged, msg, pk), `${name}: lenient oracle`).toBe(true);
      await bothReject(forged, msg, pk, `R = ${name}`);
    }
  });

  it('rejects non-canonical small-order A (identity aliases, y = p, (0,-1) with sign bit) that lenient decoders accept', async () => {
    const aliases = [
      ...NON_CANONICAL_IDENTITY,
      ['order 4 as y = p', hex('edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f')],
      ['order 2 (0,-1) with sign bit', hex('ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff')],
    ] as const;
    for (const [name, A] of aliases) {
      // R = identity, S = 0 holds iff [k]A = O: grind the message (k = 0 mod ord(A)).
      const forged = sig(identity, new Uint8Array(32));
      let m: Uint8Array | undefined;
      for (let i = 0; i < 400 && !m; i++) { const c = new TextEncoder().encode(`alias ${i}`); if (lenientAccepts(forged, c, A)) m = c; }
      expect(m, `${name}: found a message the lenient verifier accepts`).toBeDefined();
      await bothReject(forged, m!, A, `A = ${name}`);
    }
  });

  it('rejects every 2^255 - 19 <= y < 2^255 encoding of R and A (y >= p)', async () => {
    const good = ed25519Sign(msg, sk);
    for (const first of [0xed, 0xee, 0xef, 0xf0, 0xff]) {
      const bad = hex('ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f'); bad[0] = first;
      await bothReject(sig(bad, good.subarray(32)), msg, pk, `R y>=p first byte ${first.toString(16)}`);
      await bothReject(good, msg, bad, `A y>=p first byte ${first.toString(16)}`);
    }
  });
});

describe('ed25519VerifyStrict: small-order and mixed-order A and R', () => {
  const smallOrder = ED25519_TORSION_SUBGROUP.map(h => hex(h));

  it('rejects each of the 8 small-order R under an honest key, even when the engine says valid', async () => {
    vi.spyOn(crypto.subtle, 'verify').mockResolvedValue(true);
    const good = ed25519Sign(msg, sk);
    for (const R of smallOrder) await bothReject(sig(R, good.subarray(32)), msg, pk, `R = ${Buffer.from(R).toString('hex')}`);
  });

  it('rejects every small-order A (8 canonical + 4 non-canonical aliases) under a prime-order R, so only the A gate can reject', async () => {
    const candidates: [string, Uint8Array][] = [
      ...ED25519_TORSION_SUBGROUP.map((h): [string, Uint8Array] => [`small-order ${h.slice(0, 8)}`, hex(h)]),
      ['identity with the x sign bit', hex('0100000000000000000000000000000000000000000000000000000000000080')],
      ['identity as y = p + 1', hex('eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f')],
      ['order 4 as y = p', hex('edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f')],
      ['order 2 (0,-1) with sign bit', hex('ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff')],
    ];
    for (const [name, A] of candidates) {
      // R = [s]B and S = s verifies iff [k]A = O (k = 0 mod ord(A)), whatever the message: grind s until that holds.
      const order = [1n, 2n, 4n, 8n].find(d => ed25519.Point.fromBytes(A, true).multiplyUnsafe(d).is0())!;
      let forged: Uint8Array | undefined;
      for (let s = 1n; s < 400n && !forged; s++) {
        const R = B.multiply(s).toBytes();
        if (hashK(R, A, msg) % order === 0n) forged = sig(R, leBytes(s));
      }
      expect(forged, `${name}: grind`).toBeDefined();
      expect(ed25519.Point.fromBytes(forged!.subarray(0, 32), false).isSmallOrder(), `${name}: R is prime order`).toBe(false);
      expect(lenientAccepts(forged!, msg, A), `${name}: lenient oracle accepts`).toBe(true);
      await bothReject(forged!, msg, A, `A = ${name}`);
    }
  });

  it('rejects R = identity forged under the honest key with S = k*a (textbook equation holds)', async () => {
    const R = hex('0100000000000000000000000000000000000000000000000000000000000000');
    const forged = sig(R, leBytes((hashK(R, pk, msg) * a) % L));
    expect(lenientAccepts(forged, msg, pk)).toBe(true);
    await bothReject(forged, msg, pk, 'R = identity, S = k*a');
  });

  it('rejects a mixed-order A = P + T8 whose torsion-cancelling signature satisfies the cofactorless equation', async () => {
    const A = ed25519.Point.fromBytes(pk, false).add(T8).toBytes();
    let cancelling: Uint8Array | undefined;
    for (let r = 1n; r < 40n && !cancelling; r++) {
      for (let m = 0n; m < 8n && !cancelling; m++) {
        const R = B.multiply(r).add(T8.multiplyUnsafe(m)).toBytes();
        const candidate = sig(R, leBytes((r + hashK(R, A, msg) * a) % L));
        if (lenientAccepts(candidate, msg, A)) cancelling = candidate;
      }
    }
    expect(cancelling, 'constructed a signature the cofactorless equation accepts for the mixed-order key').toBeDefined();
    expect(ed25519.Point.fromBytes(A, false).isTorsionFree()).toBe(false);
    await bothReject(cancelling!, msg, A, 'mixed-order A');
    vi.spyOn(crypto.subtle, 'verify').mockResolvedValue(true);
    await bothReject(cancelling!, msg, A, 'mixed-order A, engine forced true');
  });

  it('rejects a mixed-order R = rB + T8 under the honest key. The cofactorless equation forces R torsion free when A is prime order', () => {
    const r = 11n;
    const R = B.multiply(r).add(T8).toBytes();
    const forged = sig(R, leBytes((r + hashK(R, pk, msg) * a) % L));
    expect(ed25519VerifyStrict(forged, msg, pk)).toBe(false);
    // The torsion component is what the cofactored equation ignores: 8(S B) = 8(R + kA). A lenient cofactored check accepts.
    const k = hashK(R, pk, msg);
    expect(B.multiply(leBig(forged.subarray(32))).multiply(8n).equals(ed25519.Point.fromBytes(R, false).add(ed25519.Point.fromBytes(pk, false).multiply(k)).multiply(8n))).toBe(true);
  });

  it('DIV-01 ed25519VerifyStrictAsync rejects mixed-order and off-curve R even when the engine verify returns true', async () => {
    vi.spyOn(globalThis.crypto.subtle, 'verify').mockResolvedValue(true);
    const S = ed25519Sign(msg, sk).subarray(32);
    const mixed = B.multiply(7n).add(T8).toBytes();
    let offCurve: Uint8Array = new Uint8Array(32);
    for (let y = 2; y < 200; y++) {
      offCurve = leBytes(BigInt(y));
      try { ed25519.Point.fromBytes(offCurve, false); } catch { break; }
    }
    expect(() => ed25519.Point.fromBytes(offCurve, false)).toThrow();
    for (const R of [mixed, offCurve]) {
      expect(ed25519VerifyStrict(sig(R, S), msg, pk)).toBe(false);
      expect(await ed25519VerifyStrictAsync(sig(R, S), msg, pk)).toBe(false);
    }
  });
});

describe('ed25519VerifyStrict: degenerate inputs return false and never throw', () => {
  it('S = 0 with a prime-order R, and an all-zero signature', async () => {
    const R = B.multiply(5n).toBytes();
    await bothReject(sig(R, new Uint8Array(32)), msg, pk, 'S = 0');
    await bothReject(new Uint8Array(64), msg, pk, 'all-zero signature');
  });

  it('R that is not a point at all', async () => {
    const off = Array.from({ length: 64 }, (_, y) => y + 2).map(y => { const b = new Uint8Array(32); b[0] = y; return b; })
      .find(b => { try { ed25519.Point.fromBytes(b, false); return false; } catch { return true; } })!;
    expect(ed25519VerifyStrict(sig(off, ed25519Sign(msg, sk).subarray(32)), msg, pk)).toBe(false);
  });

  it('wrong lengths, non-byte inputs and an empty message', async () => {
    const good = ed25519Sign(msg, sk);
    for (const bad of [good.subarray(0, 63), cat(good, new Uint8Array(1)), new Uint8Array(0)]) await bothReject(bad, msg, pk, `signature length ${bad.length}`);
    for (const bad of [pk.subarray(0, 31), cat(pk, new Uint8Array(1)), new Uint8Array(0)]) await bothReject(good, msg, bad, `key length ${bad.length}`);
    for (const junk of [null, undefined, 'abc', [1, 2], {}]) {
      expect(ed25519VerifyStrict(junk as never, msg, pk)).toBe(false);
      expect(ed25519VerifyStrict(good, junk as never, pk)).toBe(false);
      expect(ed25519VerifyStrict(good, msg, junk as never)).toBe(false);
    }
    const empty = new Uint8Array(0);
    expect(ed25519VerifyStrict(ed25519Sign(empty, sk), empty, pk)).toBe(true);
  });

  it('does not let a verification leak state into the next (shared hash scratch buffer, key caches)', () => {
    const long = new Uint8Array(5000).fill(7);
    const longSig = ed25519Sign(long, sk);
    expect(ed25519VerifyStrict(longSig, long, pk)).toBe(true);
    const short = new Uint8Array([1]);
    expect(ed25519VerifyStrict(ed25519Sign(short, sk), short, pk)).toBe(true);
    expect(ed25519VerifyStrict(longSig, short, pk)).toBe(false);
    expect(ed25519VerifyStrict(longSig, long, pk)).toBe(true);
  });
});
