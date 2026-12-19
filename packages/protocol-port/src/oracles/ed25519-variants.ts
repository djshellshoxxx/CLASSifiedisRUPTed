// independent test oracle: intentionally not shared with production code
// STRICT Ed25519 verification minus ONE verification property, for mutants that prove each property is pinned by a vector.
// It is built on the pure-JS textbook oracle (./ed25519-textbook.ts: lenient point decoding, no torsion policy, S < L,
// cofactorless or cofactored equation) and adds back, as pre-checks, the properties a strict verifier enforces:
//   canonical point encodings, S < L (kept by textbook), no small-order A or R, no mixed-order (torsion) A or R.
// Each flag of VerifyRelaxation turns exactly one of those properties off; with no flag the oracle is the strict verifier
// (validated against @classrup/security ed25519VerifyStrict in src/ed25519-variants.test.ts). It decides no real verdict.
import { ED25519_GROUP_ORDER, bigIntToLeBytes, leBytesToBigInt } from './ed25519.ts';
import { decodePointLenient, scalarMulPoint, smallOrderOf, textbookEd25519Verify, textbookIsIdentity } from './ed25519-textbook.ts';

const FIELD_PRIME = 2n ** 255n - 19n;
const L = ED25519_GROUP_ORDER;

export type PointKind = 'identity' | 'small-order' | 'prime-order' | 'mixed-order';

export interface PointClass {
  readonly kind: PointKind;
  readonly canonical: boolean;
}

/**
 * Classifies a 32-byte point encoding by the DECODED point. Strict (default): null for a wrong length, an off-curve y or a
 * non-canonical encoding (y >= p, or x = 0 with the sign bit set). Lenient: non-canonical encodings decode, canonical:false.
 */
export function classifyPointEncoding(bytes: Uint8Array, options: { readonly lenient?: boolean } = {}): PointClass | null {
  const point = decodePointLenient(bytes);
  if (point === null) return null;
  const signBit = (bytes[31] ?? 0) >> 7;
  const yRaw = leBytesToBigInt(bytes.map((b, i) => (i === 31 ? b & 0x7f : b)));
  const canonical = yRaw < FIELD_PRIME && !(point.x === 0n && signBit === 1);
  if (!canonical && options.lenient !== true) return null;
  const order = smallOrderOf(bytes);
  if (order === 1) return { kind: 'identity', canonical };
  if (order !== null) return { kind: 'small-order', canonical };
  return { kind: textbookIsIdentity(scalarMulPoint(L, point)) ? 'prime-order' : 'mixed-order', canonical };
}

/** Each flag removes exactly one verification property from the strict verifier; with no flag the oracle IS the strict verifier. */
export interface VerifyRelaxation {
  /** Accept S >= L (a verifier without the S < L malleability bound): (R, S + L) of a valid signature verifies. */
  readonly acceptScalarAtOrAboveOrder?: boolean;
  /** Accept a key with a torsion component (A = P + T8). Small-order keys stay rejected. */
  readonly acceptMixedOrderKey?: boolean;
  /**
   * Accept an R with a torsion component. Alone it is not enough for the pinned forgeries: the pinned mixed-order-key wire
   * needs BOTH torsion flags (its torsion-cancelling R is mixed-order too, the textbook equation holds), and R = rB + T8 needs
   * `cofactored` (the cofactorless equation fails for it).
   */
  readonly acceptMixedOrderR?: boolean;
  /** Check [8][S]B == [8]R + [8][k]A instead of [S]B == R + [k]A. */
  readonly cofactored?: boolean;
  /** Decode non-canonical point encodings instead of rejecting them. Small-order points (by decoded point) stay rejected. */
  readonly acceptNonCanonicalEncodings?: boolean;
}

/**
 * Strict Ed25519 verification (RFC 8032 equation, S < L, canonical encodings, no small-order and no mixed-order A or R) minus
 * whichever single property `relax` turns off. Small-order A and R are ALWAYS rejected by decoded point, so a relaxation never
 * re-opens the universal (identity R, S = 0) forgery that the small-order vectors pin.
 */
export async function ed25519VerifyVariant(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array, relax: VerifyRelaxation = {}): Promise<boolean> {
  if (signature.length !== 64 || publicKey.length !== 32) return false;
  const rBytes = signature.subarray(0, 32);
  const s = leBytesToBigInt(signature.subarray(32, 64));
  if (s >= L && relax.acceptScalarAtOrAboveOrder !== true) return false;
  const lenient = relax.acceptNonCanonicalEncodings === true;
  const a = classifyPointEncoding(publicKey, { lenient });
  const r = classifyPointEncoding(rBytes, { lenient });
  if (a === null || r === null) return false;
  if (a.kind === 'identity' || a.kind === 'small-order' || r.kind === 'identity' || r.kind === 'small-order') return false;
  if (a.kind === 'mixed-order' && relax.acceptMixedOrderKey !== true) return false;
  if (r.kind === 'mixed-order' && relax.acceptMixedOrderR !== true) return false;
  // The challenge k hashes R and A as sent and does not depend on S, and [S]B = [S mod L]B, so S >= L is reduced for the textbook check.
  const reduced = new Uint8Array(64);
  reduced.set(rBytes, 0);
  reduced.set(bigIntToLeBytes(s % L, 32), 32);
  return textbookEd25519Verify(reduced, message, publicKey, { cofactored: relax.cofactored === true });
}
