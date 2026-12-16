// independent test oracle: intentionally not shared with production code
// Pure-JS (BigInt) NON-STRICT Ed25519 verifier. No engine, no @classrup/security, no noble: the result is identical on
// every Node build. It is the reference for "what a non-strict verifier accepts" that the forged-signature vectors and
// the non-strict mutants are built on. It decides no real verdict; it exists so a port test never depends on what the
// host engine (WebCrypto/OpenSSL) happens to accept (OpenSSL changed its small-order handling between Node 22 and 24).
//
// What it is:  RFC 8032 section 5.1.7 equation, with LENIENT point decoding and NO torsion policy:
//   cofactorless (default):  [S]B == R + [k]A
//   cofactored  (ZIP-215):   [8][S]B == [8]R + [8][k]A
// with k = SHA-512(R || A || M) mod L over the RAW key/R bytes as sent. S must be < L (RFC-mandated range, the one
// check every real verifier keeps). Deliberately ABSENT (these are what the strict verifier adds):
//   - rejection of small-order keys / small-order R / mixed-order keys / mixed-order R (no torsion-free check),
//   - canonical point encodings: y >= p is reduced mod p and "x = 0 with sign bit set" is accepted.
import { ED25519_GROUP_ORDER, challengeScalar, leBytesToBigInt } from './ed25519.ts';

const P = 2n ** 255n - 19n;
const mod = (a: bigint): bigint => ((a % P) + P) % P;
const mul = (a: bigint, b: bigint): bigint => (a * b) % P;

function powMod(base: bigint, exp: bigint): bigint {
  let result = 1n;
  let b = mod(base);
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = mul(result, b);
    b = mul(b, b);
    e >>= 1n;
  }
  return result;
}

const inv = (a: bigint): bigint => powMod(a, P - 2n);
const D = mul(mod(-121665n), inv(121666n));
const D2 = mod(2n * D);
const SQRT_M1 = powMod(2n, (P - 1n) / 4n);

/** Extended twisted Edwards coordinates (X:Y:Z:T), x = X/Z, y = Y/Z, xy = T/Z. */
interface Point {
  readonly x: bigint;
  readonly y: bigint;
  readonly z: bigint;
  readonly t: bigint;
}

const IDENTITY: Point = { x: 0n, y: 1n, z: 1n, t: 0n };

/** Complete unified addition (a = -1, d non-square): valid for every pair of curve points, including torsion points. */
function add(p: Point, q: Point): Point {
  const a = mul(mod(p.y - p.x), mod(q.y - q.x));
  const b = mul(mod(p.y + p.x), mod(q.y + q.x));
  const c = mul(mul(p.t, D2), q.t);
  const d = mul(mod(2n * p.z), q.z);
  const e = mod(b - a);
  const f = mod(d - c);
  const g = mod(d + c);
  const h = mod(b + a);
  return { x: mul(e, f), y: mul(g, h), z: mul(f, g), t: mul(e, h) };
}

const negate = (p: Point): Point => ({ x: mod(-p.x), y: p.y, z: p.z, t: mod(-p.t) });
const isIdentity = (p: Point): boolean => p.x === 0n && p.y === p.z;

function fromAffine(x: bigint, y: bigint): Point {
  return { x, y, z: 1n, t: mul(x, y) };
}

/** RFC 8032 base point: y = 4/5, x even. */
const BASE: Point = (() => {
  const y = mul(4n, inv(5n));
  const x = recoverX(y, 0);
  if (x === null) throw new Error('base point y has no x');
  return fromAffine(x, y);
})();

/** x with x^2 = (y^2 - 1) / (d y^2 + 1) and parity `sign`; null when y is not on the curve. x = 0 ignores the sign (lenient). */
function recoverX(y: bigint, sign: number): bigint | null {
  const y2 = mul(y, y);
  const u = mod(y2 - 1n);
  const v = mod(mul(D, y2) + 1n);
  const v3 = mul(mul(v, v), v);
  const v7 = mul(mul(v3, v3), v);
  let x = mul(mul(u, v3), powMod(mul(u, v7), (P - 5n) / 8n));
  const vx2 = mul(v, mul(x, x));
  if (vx2 !== u) {
    if (vx2 !== mod(-u)) return null;
    x = mul(x, SQRT_M1);
  }
  if (x === 0n) return 0n;
  return Number(x & 1n) === sign ? x : mod(-x);
}

/**
 * LENIENT decode: y = low 255 bits reduced mod p (y >= p accepted), "x = 0 with sign bit 1" accepted. null only when the
 * y-coordinate is not on the curve. A strict decoder rejects the first two; this one models OpenSSL/ZIP-215-style leniency.
 */
export function decodePointLenient(bytes: Uint8Array): Point | null {
  if (bytes.length !== 32) return null;
  const n = leBytesToBigInt(bytes);
  const sign = Number(n >> 255n);
  const y = mod(n & ((1n << 255n) - 1n));
  const x = recoverX(y, sign);
  return x === null ? null : fromAffine(x, y);
}

/** [a]P + [b]Q by joint double-and-add (Shamir): one shared chain of doublings. Scalars are non-negative. */
function mulAdd(a: bigint, p: Point, b: bigint, q: Point): Point {
  const both = add(p, q);
  let acc = IDENTITY;
  const bits = Math.max(a.toString(2).length, b.toString(2).length);
  for (let i = bits - 1; i >= 0; i--) {
    acc = add(acc, acc);
    const abit = (a >> BigInt(i)) & 1n;
    const bbit = (b >> BigInt(i)) & 1n;
    if (abit && bbit) acc = add(acc, both);
    else if (abit) acc = add(acc, p);
    else if (bbit) acc = add(acc, q);
  }
  return acc;
}

/** Scalar multiplication [n]P (n >= 0), used by oracle self-checks (order of a point, [L]B = identity). */
export function scalarMulPoint(n: bigint, p: Point): Point {
  return mulAdd(n, p, 0n, IDENTITY);
}

export const textbookBasePoint = (): Point => BASE;
export const textbookIdentityPoint = (): Point => IDENTITY;
export const textbookPointsEqual = (p: Point, q: Point): boolean => mul(p.x, q.z) === mul(q.x, p.z) && mul(p.y, q.z) === mul(q.y, p.z);
export const textbookIsIdentity = (p: Point): boolean => isIdentity(p);

/** Smallest m in {1,2,4,8} with [m]P = identity (point of order m), or null when P has an order outside the torsion subgroup. */
export function smallOrderOf(bytes: Uint8Array): 1 | 2 | 4 | 8 | null {
  const point = decodePointLenient(bytes);
  if (point === null) return null;
  for (const m of [1, 2, 4, 8] as const) if (isIdentity(scalarMulPoint(BigInt(m), point))) return m;
  return null;
}

export interface TextbookOptions {
  /** true: ZIP-215 cofactored equation [8][S]B == [8]R + [8][k]A. false (default): cofactorless [S]B == R + [k]A. */
  readonly cofactored?: boolean;
}

const MEMO_LIMIT = 4096;
const memo = new Map<string, boolean>();
const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/**
 * Non-strict verdict for (signature, message, publicKey). Pure function of its arguments (memoised per worker: the
 * mutants re-verify the same few dozen signatures in every conformance and diff run).
 */
export async function textbookEd25519Verify(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array, opts: TextbookOptions = {}): Promise<boolean> {
  if (signature.length !== 64 || publicKey.length !== 32) return false;
  const cofactored = opts.cofactored === true;
  const key = `${cofactored ? 'c' : 'p'}|${hex(signature)}|${hex(publicKey)}|${hex(message)}`;
  const hit = memo.get(key);
  if (hit !== undefined) return hit;
  const verdict = await verifyUncached(signature, message, publicKey, cofactored);
  if (memo.size >= MEMO_LIMIT) memo.clear();
  memo.set(key, verdict);
  return verdict;
}

async function verifyUncached(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array, cofactored: boolean): Promise<boolean> {
  const rBytes = signature.subarray(0, 32);
  const s = leBytesToBigInt(signature.subarray(32, 64));
  if (s >= ED25519_GROUP_ORDER) return false;
  const r = decodePointLenient(rBytes);
  const a = decodePointLenient(publicKey);
  if (r === null || a === null) return false;
  const k = await challengeScalar(rBytes, publicKey, message);
  // [S]B == R + [k]A  <=>  [S]B + [k](-A) + (-R) == identity. -A is the point negation (not [L-k]A: that is wrong for torsion A).
  let diff = add(mulAdd(s, BASE, k, negate(a)), negate(r));
  if (cofactored) for (let i = 0; i < 3; i++) diff = add(diff, diff);
  return isIdentity(diff);
}
