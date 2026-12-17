// independent test oracle: intentionally not shared with production code
// Ed25519 facts re-derived from RFC 8032 with BigInt + SHA-512, used to BUILD forged/malleable signatures for the
// conformance corpus. These never verify anything for a port: a vector's expected verdict is pinned in vectors.ts.
import { decodeBase64url, encodeBase64url } from '@classrup/security';

/** RFC 8032 section 5.1: order of the prime-order subgroup. Independent literal (not imported). */
export const ED25519_GROUP_ORDER = 2n ** 252n + 27742317777372353535851937790883648493n;

/** Little-endian bytes to bigint. */
export function leBytesToBigInt(bytes: Uint8Array): bigint {
  let n = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(bytes[i] ?? 0);
  return n;
}

export function bigIntToLeBytes(value: bigint, length: number): Uint8Array {
  const out = new Uint8Array(length);
  let t = value;
  for (let i = 0; i < length; i++) {
    out[i] = Number(t & 0xffn);
    t >>= 8n;
  }
  return out;
}

export async function sha512Bytes(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-512', new Uint8Array(bytes)));
}

/** Canonical encoding of the identity point (0,1). */
export const IDENTITY_POINT_ENCODING: Uint8Array = Uint8Array.from([1, ...new Uint8Array(31)]);

/** sig = R || S with R = identity encoding and S = 0. Valid for ANY message under a key of order 1 (identity). */
export function identityRZeroSSignature(): Uint8Array {
  const sig = new Uint8Array(64);
  sig.set(IDENTITY_POINT_ENCODING, 0);
  return sig;
}

/** Same signature as unpadded base64url text (the wire form). */
export const identityRZeroSSignatureText = (): string => encodeBase64url(identityRZeroSSignature());

/** Malleable twin: same R, S replaced by S + L (still < 2^256 for honest S). Strict verifiers must reject. */
export function malleableSig(sig: string): string {
  const bytes = decodeBase64url(sig, 64).slice();
  const s = leBytesToBigInt(bytes.subarray(32, 64));
  const t = s + ED25519_GROUP_ORDER < 1n << 256n ? s + ED25519_GROUP_ORDER : ED25519_GROUP_ORDER;
  bytes.set(bigIntToLeBytes(t, 32), 32);
  return encodeBase64url(bytes);
}

/** Order (1, 2, 4 or 8) of each canonical small-order point encoding, keyed by lowercase hex. */
export const SMALL_ORDER_POINT_ORDER: Readonly<Record<string, 1 | 2 | 4 | 8>> = Object.freeze({
  '0100000000000000000000000000000000000000000000000000000000000000': 1,
  ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f: 2,
  '0000000000000000000000000000000000000000000000000000000000000000': 4,
  '0000000000000000000000000000000000000000000000000000000000000080': 4,
  c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a: 8,
  c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa: 8,
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05': 8,
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85': 8,
});

/** RFC 8032 challenge k = SHA-512(R || A || M) mod L. */
export async function challengeScalar(r: Uint8Array, publicKey: Uint8Array, message: Uint8Array): Promise<bigint> {
  const buf = new Uint8Array(64 + message.length);
  buf.set(r, 0);
  buf.set(publicKey, 32);
  buf.set(message, 64);
  return leBytesToBigInt(await sha512Bytes(buf)) % ED25519_GROUP_ORDER;
}

/**
 * True when sig = (R = identity, S = 0) satisfies the textbook equation [S]B == R + [k]A for a key A of the given
 * small order, i.e. a NON-strict verifier accepts it. Needs [k]A == identity <=> order | (k mod L).
 */
export async function identityForgeryHolds(order: 1 | 2 | 4 | 8, publicKey: Uint8Array, message: Uint8Array): Promise<boolean> {
  const k = await challengeScalar(IDENTITY_POINT_ENCODING, publicKey, message);
  return k % BigInt(order) === 0n;
}

/**
 * Own-key forgery with a SMALL-ORDER R: R = identity encoding, S = k*a mod L, where a is the clamped secret scalar of
 * `seed`. Satisfies [S]B == R + [k]A for the honest (prime-order) key A = [a]B, yet R has small order.
 */
export async function smallOrderRSignature(seed: Uint8Array, publicKey: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
  const h = await sha512Bytes(seed);
  const a = leBytesToBigInt(h.subarray(0, 32).map((b, i) => (i === 0 ? b & 0xf8 : i === 31 ? (b & 0x7f) | 0x40 : b)));
  const k = await challengeScalar(IDENTITY_POINT_ENCODING, publicKey, message);
  const sig = new Uint8Array(64);
  sig.set(IDENTITY_POINT_ENCODING, 0);
  sig.set(bigIntToLeBytes((k * a) % ED25519_GROUP_ORDER, 32), 32);
  return sig;
}
