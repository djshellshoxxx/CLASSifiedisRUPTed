#!/usr/bin/env node
// Adversarial Ed25519 verification vectors, with verdicts recorded from the CANONICAL TypeScript
// verifier (packages/security/src/cryptography/primitives.ts `ed25519VerifyStrict`, plus the async
// WebCrypto-backed `ed25519VerifyStrictAsync` as a cross-check). Read-only use of repo sources
// (Node >= 22.18 strips types natively). Deterministic: fixed seeds, no clock, no OS randomness.
// All keys are synthetic (RFC 8032 test keys or 000102..1f style repo golden seeds).
//   node protocol/test-vectors/crypto/gen/gen-ed25519-strict.mjs > protocol/test-vectors/crypto/ed25519-strict.json
import { readFileSync } from 'node:fs';

const repo = new URL('../../../../', import.meta.url);
const sec = await import(new URL('packages/security/src/index.ts', repo).href);
const noble = await import(new URL('packages/security/node_modules/@noble/curves/ed25519.js', repo).href);
const { sha512 } = await import(new URL('packages/security/node_modules/@noble/hashes/sha2.js', repo).href);
const { ed25519, ED25519_TORSION_SUBGROUP } = noble;
const Point = ed25519.Point;
const rfc8032 = JSON.parse(readFileSync(new URL('protocol/test-vectors/federation/rfc8032.json', repo), 'utf8'));

const L = 2n ** 252n + 27742317777372353535851937790883648493n;
const P = 2n ** 255n - 19n;
const hex = (u) => Buffer.from(u).toString('hex');
const unhex = (s) => new Uint8Array(Buffer.from(s, 'hex'));
const leToBig = (u) => u.reduceRight((acc, b) => (acc << 8n) | BigInt(b), 0n);
const bigToLe = (n, len) => { const o = new Uint8Array(len); for (let i = 0; i < len; i++) { o[i] = Number(n & 0xffn); n >>= 8n; } return o; };
const concat = (...a) => { const o = new Uint8Array(a.reduce((s, x) => s + x.length, 0)); let p = 0; for (const x of a) { o.set(x, p); p += x.length; } return o; };
const seedFrom = (start) => Uint8Array.from({ length: 32 }, (_, i) => (start + i) & 0xff);

// deterministic byte stream: SHA-512 in counter mode over a label
function stream(label, n) {
  const out = []; let ctr = 0;
  while (out.length < n) { out.push(...sha512(concat(new TextEncoder().encode(label), Uint8Array.of(ctr++ & 0xff, (ctr >> 8) & 0xff)))); }
  return Uint8Array.from(out.slice(0, n));
}

// --- manual RFC 8032 signer (checked against the library for the standard case) ---
function expand(seed) {
  const h = sha512(seed);
  const s = h.slice(0, 32).slice();
  s[0] &= 248; s[31] &= 127; s[31] |= 64;
  return { a: leToBig(s), prefix: h.slice(32) };
}
function signWith(aScalar, prefix, pkBytes, msg, basePoint, rOverride) {
  const r = (rOverride ?? leToBig(sha512(concat(prefix, msg)))) % L;
  const R = Point.BASE.multiply(r === 0n ? 1n : r);
  const Rb = R.toBytes();
  const k = leToBig(sha512(concat(Rb, pkBytes, msg))) % L;
  const S = (r + k * aScalar) % L;
  return { Rb, S, k, R };
}
function stdSign(seed, msg) {
  const { a, prefix } = expand(seed);
  const pk = Point.BASE.multiply(a % L).toBytes();
  const { Rb, S } = signWith(a % L, prefix, pk, msg);
  return { pk, sig: concat(Rb, bigToLe(S, 32)) };
}

const cases = [];
const disagreements = [];
function add(id, covers, pk, msg, sig) {
  const e = { id, covers, pk_hex: hex(pk), msg_hex: hex(msg), sig_hex: hex(sig) };
  let sync, async_, err;
  try { sync = sec.ed25519VerifyStrict(sig, msg, pk); } catch (x) { err = String(x?.message ?? x); }
  cases.push({ e, sync, err, sig, msg, pk });
}

// ============ A. valid signatures ============
for (const v of rfc8032.vectors) {
  add(`valid-rfc8032-${v.name.replace(/\s+/g, '-').toLowerCase()}`, 'valid RFC 8032 section 7.1 vector', unhex(v.publicKey), unhex(v.messageHex), unhex(v.signature));
}
const seeds = { root: seedFrom(0x00), device: seedFrom(0x10), relay: seedFrom(0x20) };
const msgs = { empty: new Uint8Array(0), one: Uint8Array.of(0x72), ascii: new TextEncoder().encode('classrup test message'), bin64: stream('msg64', 64), bin4096: stream('msg4096', 4096) };
for (const [kn, seed] of Object.entries(seeds)) {
  for (const [mn, m] of Object.entries(msgs)) {
    const { pk, sig } = stdSign(seed, m);
    // self-check: the manual signer equals the library signer
    const lib = sec.ed25519Sign(m, seed);
    if (hex(lib) !== hex(sig) || hex(sec.ed25519GetPublicKey(seed)) !== hex(pk)) throw new Error(`manual signer disagrees with library for ${kn}/${mn}`);
    add(`valid-${kn}-${mn}`, 'valid signature (repo golden seed)', pk, m, sig);
  }
}

// ============ B. single-point mutations of a valid signature ============
{
  const m = msgs.ascii;
  const { pk, sig } = stdSign(seeds.root, m);
  for (const [name, idx, bit] of [['R-byte0-bit0', 0, 1], ['R-byte0-bit7', 0, 0x80], ['R-byte15', 15, 1], ['R-byte31-signbit', 31, 0x80], ['R-byte31-bit0', 31, 1], ['S-byte32-bit0', 32, 1], ['S-byte40', 40, 0x10], ['S-byte62', 62, 1]]) {
    const s2 = sig.slice(); s2[idx] ^= bit;
    add(`mut-sig-${name}`, 'one bit of the signature flipped', pk, m, s2);
  }
  add('mut-msg-flip', 'message changed', pk, Uint8Array.from(m, (b, i) => (i === 0 ? b ^ 1 : b)), sig);
  add('mut-msg-extended', 'message extended by one byte', pk, concat(m, Uint8Array.of(0)), sig);
  add('mut-msg-truncated', 'message truncated by one byte', pk, m.slice(0, -1), sig);
  add('mut-wrong-key', 'valid signature under a different valid key', stdSign(seeds.device, m).pk, m, sig);
  add('mut-swap-R-S', 'R and S halves swapped', pk, m, concat(sig.slice(32), sig.slice(0, 32)));
}

// ============ C. scalar S range ============
{
  const m = msgs.ascii;
  const { pk, sig } = stdSign(seeds.root, m);
  const R = sig.slice(0, 32);
  const S = leToBig(sig.slice(32));
  const withS = (s, len = 32) => concat(R, bigToLe(s, len));
  add('S-equals-L', 'S == L (not reduced)', pk, m, withS(L));
  add('S-L-plus-1', 'S == L+1', pk, m, withS(L + 1n));
  add('S-L-minus-1', 'S == L-1 (reduced, wrong equation)', pk, m, withS(L - 1n));
  add('S-zero', 'S == 0', pk, m, withS(0n));
  add('S-plus-L-malleable', 'valid S replaced by S+L (malleable twin)', pk, m, withS(S + L));
  add('S-plus-2L', 'valid S replaced by S+2L', pk, m, withS(S + 2n * L));
  add('S-2^252', 'S == 2^252 (sig[63]==0x10, S<L by 27742317777372353535851937790883648493, wrong equation)', pk, m, withS(2n ** 252n));
  add('S-2^253', 'S == 2^253 (sig[63]==0x20)', pk, m, withS(2n ** 253n));
  add('S-2^255-1', 'S == 2^255-1', pk, m, withS(2n ** 255n - 1n));
  add('S-all-ff', 'S == 2^256-1', pk, m, withS(2n ** 256n - 1n));
  for (const top of [0x11, 0x1f, 0x20, 0x40, 0x7f, 0x80, 0xc0, 0xff]) {
    const s2 = sig.slice(); s2[63] = top;
    add(`S-top-byte-${top.toString(16)}`, 'sig[63] above 0x10 on an otherwise valid signature', pk, m, s2);
  }
  // RFC 8032 TEST 2 malleable twin from the repo fixture
  for (const v of rfc8032.malleableVectors) add('malleable-fixture', 'repo fixture: TEST 2 with S+L', unhex(v.publicKey), unhex(v.messageHex), unhex(v.signature));
}

// ============ D/E. small-order and non-canonical A and R ============
const torsion = ED25519_TORSION_SUBGROUP.map(unhex);
const nonCanonicalSmall = [
  ['y1-signbit', '0100000000000000000000000000000000000000000000000000000000000080'],
  ['y-p+1', 'eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f'],
  ['y-p+1-signbit', 'eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff'],
  ['y-p', 'edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f'],
  ['y-p-signbit', 'edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff'],
  ['y-(p-1)-signbit', 'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff'],
].map(([n, h]) => [n, unhex(h)]);
{
  const m = msgs.ascii;
  const all = [...torsion.map((t, i) => [`torsion${i}`, t]), ...nonCanonicalSmall];
  for (const [an, A] of all) {
    // R = identity, S = 0: satisfies the cofactorless equation for A = identity; rejected by strict rules
    const sigId = concat(torsion[0], new Uint8Array(32));
    add(`smallA-${an}-R-identity-S0`, 'small-order or non-canonical public key A with (R=identity, S=0)', A, m, sigId);
    add(`smallA-${an}-R-self-S0`, 'small-order/non-canonical A and R=A, S=0', A, m, concat(A, new Uint8Array(32)));
    add(`smallA-${an}-empty-msg`, 'small-order/non-canonical A, empty message', A, new Uint8Array(0), sigId);
  }
  // valid public key, small-order or non-canonical R
  const { a, prefix } = expand(seeds.root);
  const aL = a % L;
  const pk = Point.BASE.multiply(aL).toBytes();
  for (const [rn, Rb] of all) {
    add(`smallR-${rn}-S0`, 'valid A, small-order or non-canonical R, S=0', pk, m, concat(Rb, new Uint8Array(32)));
    add(`smallR-${rn}-S1`, 'valid A, small-order or non-canonical R, S=1', pk, m, concat(Rb, bigToLe(1n, 32)));
  }
  // R = identity with a signature that SATISFIES the cofactorless equation: S = k*a mod L, k = H(R||A||M)
  for (const mn of ['empty', 'ascii', 'bin64']) {
    const k = leToBig(sha512(concat(torsion[0], pk, msgs[mn]))) % L;
    add(`smallR-identity-equation-holds-${mn}`, 'R=identity with S=k*a: satisfies [S]B = R+[k]A yet R is small-order', pk, msgs[mn], concat(torsion[0], bigToLe((k * aL) % L, 32)));
  }
}

// ============ F. non-canonical y encodings of valid-looking points ============
{
  const m = msgs.ascii;
  const { pk, sig } = stdSign(seeds.root, m);
  // points with y in [0, 18] have a second encoding y+p < 2^255
  const lowY = [];
  for (let y = 2; y <= 18; y++) {
    try { Point.fromBytes(bigToLe(BigInt(y), 32), false); lowY.push(y); } catch { /* not on curve */ }
  }
  for (const y of lowY) {
    const canon = bigToLe(BigInt(y), 32);
    const nonCanon = bigToLe(BigInt(y) + P, 32);
    add(`noncanon-A-y${y}-canonical-form`, 'A has y in 2..18 (canonical encoding): decodes, but is not the signer key', canon, m, sig);
    add(`noncanon-A-y${y}-plus-p`, 'A encoded with y+p (non-canonical)', nonCanon, m, sig);
    add(`noncanon-R-y${y}-plus-p`, 'R encoded with y+p (non-canonical)', pk, m, concat(nonCanon, sig.slice(32)));
  }
  // a valid signature's own key re-encoded non-canonically is impossible unless y<19; also try the sign-bit variant
  const flipped = pk.slice(); flipped[31] ^= 0x80;
  add('A-sign-bit-flipped', 'valid key with the x-sign bit flipped (the negated point)', flipped, m, sig);
  const rFlipped = sig.slice(); rFlipped[31] ^= 0x80;
  add('R-sign-bit-flipped', 'valid R with the x-sign bit flipped', pk, m, rFlipped);
  // not on the curve
  let notOnCurve = null;
  for (let y = 2n; y < 200n && !notOnCurve; y++) {
    const enc = bigToLe(y, 32);
    try { Point.fromBytes(enc, false); } catch { notOnCurve = enc; }
  }
  if (notOnCurve) {
    add('A-not-on-curve', 'A is not a curve point', notOnCurve, m, sig);
    add('R-not-on-curve', 'R is not a curve point', pk, m, concat(notOnCurve, sig.slice(32)));
  }
  add('A-all-ff', 'A = 0xff*32 (y >= p, sign bit set)', new Uint8Array(32).fill(0xff), m, sig);
  add('A-all-zero', 'A = 0x00*32 (small order)', new Uint8Array(32), m, sig);
}

// ============ G. mixed-order (non-torsion-free) keys and nonces ============
{
  const { a, prefix } = expand(seeds.device);
  const aL = a % L;
  const A = Point.BASE.multiply(aL);
  for (const [ti, tb] of torsion.entries()) {
    const T = Point.fromBytes(tb, true);
    if (T.is0()) continue; // identity: not mixed
    const Amixed = A.add(T);
    const pkM = Amixed.toBytes();
    // grind messages until k*T == 0 so that the cofactorless equation [S]B == R + [k]A' holds
    let found = false;
    for (let ctr = 0; ctr < 4096 && !found; ctr++) {
      const m = concat(new TextEncoder().encode('mixed-order'), Uint8Array.of(ctr & 0xff, ctr >> 8));
      const r = leToBig(sha512(concat(prefix, m))) % L;
      const Rb = Point.BASE.multiply(r).toBytes();
      const k = leToBig(sha512(concat(Rb, pkM, m))) % L;
      const kT = k === 0n ? Point.ZERO : T.multiply(k);
      if (kT.is0()) {
        const S = (r + k * aL) % L;
        add(`mixedA-torsion${ti}-equation-holds`, 'A = aB + T (T torsion), k*T = 0 so [S]B == R + [k]A holds; A is not torsion-free', pkM, m, concat(Rb, bigToLe(S, 32)));
        found = true;
      }
    }
    if (!found) throw new Error(`no grind hit for torsion ${ti}`);
    // same key, equation does NOT hold (k*T != 0)
    // (grind until k*T != 0: for an order-2 T half of all messages would satisfy the equation by chance)
    let m2, r2, R2, k2;
    for (let ctr = 0; ; ctr++) {
      m2 = concat(new TextEncoder().encode('mixed-order-no-grind'), Uint8Array.of(ctr & 0xff, ctr >> 8));
      r2 = leToBig(sha512(concat(prefix, m2))) % L;
      R2 = Point.BASE.multiply(r2).toBytes();
      k2 = leToBig(sha512(concat(R2, pkM, m2))) % L;
      if (k2 !== 0n && !T.multiply(k2).is0()) break;
      if (ctr > 4096) throw new Error(`no non-grind hit for torsion ${ti}`);
    }
    add(`mixedA-torsion${ti}-equation-fails`, 'mixed-order A, signature does not satisfy the equation', pkM, m2, concat(R2, bigToLe((r2 + k2 * aL) % L, 32)));
    // mixed-order R with a valid A
    const pk = A.toBytes();
    const m3 = new TextEncoder().encode('mixed-order-R');
    const r3 = leToBig(sha512(concat(prefix, m3))) % L;
    const R3 = Point.BASE.multiply(r3).add(T).toBytes();
    const k3 = leToBig(sha512(concat(R3, pk, m3))) % L;
    add(`mixedR-torsion${ti}`, 'R = rB + T (mixed order), valid A', pk, m3, concat(R3, bigToLe((r3 + k3 * aL) % L, 32)));
  }
}

// ============ H. lengths ============
{
  const m = msgs.ascii;
  const { pk, sig } = stdSign(seeds.root, m);
  for (const n of [0, 1, 32, 63, 65, 96, 128]) add(`sig-length-${n}`, 'signature with wrong length', pk, m, concat(sig, new Uint8Array(128)).slice(0, n));
  for (const n of [0, 1, 31, 33, 64]) add(`pk-length-${n}`, 'public key with wrong length', concat(pk, pk).slice(0, n), m, sig);
}

// ============ I. deterministic random garbage and bit-flip fuzz ============
{
  const m = msgs.ascii;
  for (let i = 0; i < 80; i++) {
    const s = stream(`garbage-sig-${i}`, 96);
    add(`random-${i}`, 'pseudo-random pk/sig bytes', s.slice(0, 32), m, s.slice(32, 96));
  }
  const { pk, sig } = stdSign(seeds.relay, m);
  const bits = stream('flip', 160);
  for (let i = 0; i < 80; i++) {
    const s2 = sig.slice();
    const idx = bits[2 * i] % 64;
    s2[idx] ^= 1 << (bits[2 * i + 1] % 8);
    add(`bitflip-sig-${i}`, 'random single-bit flip of a valid signature', pk, m, s2);
  }
}

// ============ resolve verdicts (sync + async cross-check) ============
const out = [];
for (const c of cases) {
  let asyncRes;
  try { asyncRes = await sec.ed25519VerifyStrictAsync(c.sig, c.msg, c.pk); } catch (x) { asyncRes = `threw: ${x?.message ?? x}`; }
  if (c.err === undefined && asyncRes !== c.sync) disagreements.push({ id: c.e.id, sync: c.sync, async: asyncRes });
  out.push({ ...c.e, expect: c.sync === true ? 'accept' : 'reject', ...(c.err ? { ts_error: c.err } : {}) });
}

const result = {
  suite: 'ed25519-strict',
  version: 1,
  source: {
    generator: 'protocol/test-vectors/crypto/gen/gen-ed25519-strict.mjs',
    oracle: 'packages/security/src/cryptography/primitives.ts ed25519VerifyStrict (sync, pure JS @noble/curves); async WebCrypto variant cross-checked',
    ts_sync_async_disagreements: disagreements,
    note: 'accept = the canonical TS verifier returns true. Keys are synthetic. Mixed-order cases are ground until k*T = 0 so the cofactorless equation holds.',
  },
  cases: out,
};
process.stdout.write(JSON.stringify(result, null, 1) + '\n');
const acc = out.filter((c) => c.expect === 'accept').length;
console.error(`cases=${out.length} accept=${acc} reject=${out.length - acc} sync/async disagreements=${disagreements.length}`);
