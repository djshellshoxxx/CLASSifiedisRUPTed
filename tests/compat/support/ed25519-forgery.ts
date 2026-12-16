// Independent reference Ed25519 group arithmetic for tests/compat (W2-FIX). NOT production code, NOT constant time, never imported
// from packages/*. Its only jobs: (1) build forgery signatures whose R is NOT a small-order point, and (2) prove, with arithmetic that
// shares no code with packages/security, that each forgery satisfies the raw cofactorless RFC 8032 equation [S]B = R + [k]A. A
// verifier that accepts such a forgery is therefore guarded only by its explicit key/point validation, which is what the strict-verify
// rows in did-key-decode.test.ts pin. Extended twisted-Edwards coordinates (a = -1), unified addition (add-2008-hwcd-3).
// Evidence only; synthetic data.
import { createHash } from 'node:crypto';

export const FIELD_P = 2n ** 255n - 19n;
export const GROUP_L = 2n ** 252n + 27742317777372353535851937790883648493n;
const P = FIELD_P;
const L = GROUP_L;

const mod = (a: bigint): bigint => ((a % P) + P) % P;
function powMod(base: bigint, exp: bigint): bigint {
  let result = 1n;
  let b = mod(base);
  for (let e = exp; e > 0n; e >>= 1n) {
    if (e & 1n) result = mod(result * b);
    b = mod(b * b);
  }
  return result;
}
const inv = (a: bigint): bigint => powMod(a, P - 2n);
const D = mod(-121665n * inv(121666n));
const D2 = mod(2n * D);
const SQRT_M1 = powMod(2n, (P - 1n) / 4n);

/** Extended coordinates [X, Y, Z, T] with x = X/Z, y = Y/Z, T = XY/Z. */
export type Point = readonly [bigint, bigint, bigint, bigint];
export const IDENTITY: Point = [0n, 1n, 1n, 0n];

export function pointAdd(p: Point, q: Point): Point {
  const [x1, y1, z1, t1] = p;
  const [x2, y2, z2, t2] = q;
  const a = mod((y1 - x1) * (y2 - x2));
  const b = mod((y1 + x1) * (y2 + x2));
  const c = mod(t1 * D2 * t2);
  const d = mod(2n * z1 * z2);
  const e = b - a;
  const f = d - c;
  const g = d + c;
  const h = b + a;
  return [mod(e * f), mod(g * h), mod(f * g), mod(e * h)];
}

export function pointMul(scalar: bigint, point: Point): Point {
  let result = IDENTITY;
  let addend = point;
  for (let k = scalar; k > 0n; k >>= 1n) {
    if (k & 1n) result = pointAdd(result, addend);
    addend = pointAdd(addend, addend);
  }
  return result;
}

export function pointEquals(p: Point, q: Point): boolean {
  return mod(p[0] * q[2]) === mod(q[0] * p[2]) && mod(p[1] * q[2]) === mod(q[1] * p[2]);
}

export const leBytes = (n: bigint, length: number): Uint8Array => {
  const out = new Uint8Array(length);
  let rest = n;
  for (let i = 0; i < length; i++) {
    out[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  return out;
};
export const leScalar = (bytes: Uint8Array): bigint => {
  let n = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(bytes[i] ?? 0);
  return n;
};

export function encodePoint(point: Point): Uint8Array {
  const zInv = inv(point[2]);
  const x = mod(point[0] * zInv);
  const y = mod(point[1] * zInv);
  const out = leBytes(y, 32);
  out[31] = (out[31] ?? 0) | (Number(x & 1n) << 7);
  return out;
}

/**
 * RFC 8032 5.1.3 decompression with the ZIP-215 relaxation (y >= p is reduced, x = 0 with the sign bit set is accepted), so every
 * 32-byte string that ANY lenient decoder maps to a curve point is representable here. undefined = not on the curve.
 */
export function decodePoint(bytes: Uint8Array): Point | undefined {
  if (bytes.length !== 32) return undefined;
  const raw = leScalar(bytes);
  const sign = Number(raw >> 255n);
  const y = mod(raw & ((1n << 255n) - 1n));
  const y2 = mod(y * y);
  const x2 = mod(mod(y2 - 1n) * inv(mod(D * y2 + 1n)));
  let x = powMod(x2, (P + 3n) / 8n);
  if (mod(x * x) !== x2) x = mod(x * SQRT_M1);
  if (mod(x * x) !== x2) return undefined;
  if (Number(x & 1n) !== sign) x = mod(-x);
  return [x, y, 1n, mod(x * y)];
}

const mustDecode = (bytes: Uint8Array): Point => {
  const p = decodePoint(bytes);
  if (p === undefined) throw new Error('reference base point must decode');
  return p;
};
/** The RFC 8032 base point: y = 4/5, x even. */
export const BASE: Point = mustDecode(leBytes(mod(4n * inv(5n)), 32));
export const mulBase = (scalar: bigint): Point => pointMul(scalar, BASE);

/** Order of a point when it divides 8 (1, 2, 4 or 8); undefined for any other order (prime-order or mixed-order points). */
export function smallOrderOf(point: Point): 1 | 2 | 4 | 8 | undefined {
  for (const order of [1, 2, 4, 8] as const) if (pointEquals(pointMul(BigInt(order), point), IDENTITY)) return order;
  return undefined;
}

const sha512 = (...parts: Uint8Array[]): Uint8Array => {
  const h = createHash('sha512');
  for (const part of parts) h.update(part);
  return new Uint8Array(h.digest());
};
const challenge = (rBytes: Uint8Array, publicKey: Uint8Array, message: Uint8Array): bigint => leScalar(sha512(rBytes, publicKey, message)) % L;

/** The bare cofactorless RFC 8032 equation [S]B = R + [k]A with lenient decoding and NO key or point validation at all. */
export function rawCofactorlessVerify(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean {
  if (signature.length !== 64) return false;
  const rBytes = signature.subarray(0, 32);
  const s = leScalar(signature.subarray(32, 64));
  const r = decodePoint(rBytes);
  const a = decodePoint(publicKey);
  if (r === undefined || a === undefined || s >= L) return false;
  return pointEquals(mulBase(s), pointAdd(r, pointMul(challenge(rBytes, publicKey, message), a)));
}

export interface Forgery {
  readonly signature: Uint8Array;
  readonly message: Uint8Array;
}

/**
 * Forgery for a small-order public key A with R = [s]B (NOT small order for s != 0 mod L) and S = s. Then [S]B = R, so the raw
 * equation holds exactly when [k]A is the identity, i.e. when the challenge k is a multiple of ord(A) (ord(A) divides 8). The message
 * is searched (deterministic counter) until that holds; for A = identity every message works. undefined when A is not small order.
 */
export function forgeForSmallOrderKey(publicKey: Uint8Array, s: bigint): Forgery | undefined {
  const a = decodePoint(publicKey);
  if (a === undefined || smallOrderOf(a) === undefined) return undefined;
  const rBytes = encodePoint(mulBase(s));
  const signature = new Uint8Array(64);
  signature.set(rBytes, 0);
  signature.set(leBytes(s, 32), 32);
  const encoder = new TextEncoder();
  for (let n = 0; n < 4096; n++) {
    const message = encoder.encode(`forged message ${n}`);
    if (pointEquals(pointMul(challenge(rBytes, publicKey, message), a), IDENTITY)) return { signature, message };
  }
  throw new Error('no message found for the forgery (cannot happen for ord(A) | 8)');
}

/** RFC 8032 secret scalar: clamp(SHA-512(seed)[0..32]) as an integer. */
export function secretScalar(seed: Uint8Array): bigint {
  const h = sha512(seed).slice(0, 32);
  h[0] = (h[0] ?? 0) & 248;
  h[31] = ((h[31] ?? 0) & 127) | 64;
  return leScalar(h);
}

/**
 * Forgery by the KEY OWNER (who knows the secret scalar a) with a small-order R: R = the identity point (any encoding of it), S = k*a
 * mod L. Then [S]B = [k]A = R + [k]A, so the raw cofactorless equation accepts it for an honest, prime-order A. Only an explicit
 * small-order-R guard (or a canonical-R check, for the non-canonical aliases) stops it. Returns the signature for `publicKey`.
 */
export function signWithIdentityR(seed: Uint8Array, rEncoding: Uint8Array, message: Uint8Array): { readonly signature: Uint8Array; readonly publicKey: Uint8Array } {
  const a = secretScalar(seed);
  const publicKey = encodePoint(mulBase(a));
  const s = (challenge(rEncoding, publicKey, message) * a) % L;
  const signature = new Uint8Array(64);
  signature.set(rEncoding, 0);
  signature.set(leBytes(s, 32), 32);
  return { signature, publicKey };
}
