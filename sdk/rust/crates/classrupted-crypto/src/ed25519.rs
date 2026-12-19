//! Strict Ed25519 over `ed25519-dalek`.
//!
//! # Verification rules
//!
//! [`verify_strict`] is equivalent to `ed25519VerifyStrict` in
//! `packages/security/src/cryptography/primitives.ts` (L484-607). `ed25519-dalek`'s own
//! `verify_strict` is **necessary but not sufficient**: it rejects small-order `A` and `R`,
//! non-reduced `S` and non-canonical `R`, but it accepts a public key `A` with a torsion
//! component (a mixed-order point) and a non-canonical encoding of `A`, both of which the TS
//! verifier rejects. So the rules are applied explicitly, in this order:
//!
//! 1. `len(sig) == 64`, `len(pk) == 32`.
//! 2. `sig[63] <= 0x10`, then `S < L` (little-endian compare).
//! 3. `A` is the canonical encoding of a point (`y < p`; no negative-zero `x`).
//! 4. `A` decodes, is not small-order, and is torsion-free (`[L]A` is the identity).
//! 5. `R` is canonical, decodes and is not small-order.
//! 6. The cofactorless equation `[S]B = R + [k]A`, `k = SHA-512(R || A || M) mod L` (delegated to
//!    dalek's `verify_strict`, which re-checks 2/4/5 and compares the recomputed `R` bytewise).

use crate::error::{CryptoError, VerifyFailure};
use crate::keys::{PublicKey, SecretSeed, Signature};
use crate::traits::{Signer, Verifier};
use core::fmt;
use ed25519_dalek::SigningKey;

/// Group order `L = 2^252 + 27742317777372353535851937790883648493`, little-endian.
const L_LE: [u8; 32] = [
    0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde, 0x14,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10,
];

fn fail(reason: VerifyFailure) -> CryptoError {
    CryptoError::VerificationFailed(reason)
}

/// `S < L` for little-endian public signature scalar `s` (early exit is on public wire bytes,
/// never secret key material).
fn scalar_is_reduced(s: &[u8; 32]) -> bool {
    for (a, b) in s.iter().rev().zip(L_LE.iter().rev()) {
        if a != b {
            return a < b;
        }
    }
    false // S == L
}

/// Port of `isCanonicalPointEncoding` (`primitives.ts` L484-512): rejects `y >= p = 2^255 - 19`
/// and the two encodings of a point with `x = 0` that carry the sign bit.
fn is_canonical_point_encoding(bytes: &[u8; 32]) -> bool {
    let [b0, mid @ .., top] = bytes;
    let y_top = top & 0x7f;
    let sign = top & 0x80 != 0;
    if y_top == 0x7f {
        if mid.iter().all(|b| *b == 0xff) {
            if *b0 >= 0xed {
                return false; // y >= p
            }
            if *b0 == 0xec && sign {
                return false; // y = p - 1 (x = 0) with the sign bit
            }
        }
    } else if y_top == 0 && *b0 == 1 && sign && mid.iter().all(|b| *b == 0) {
        return false; // y = 1 (identity, x = 0) with the sign bit
    }
    true
}

/// Validates raw 32-byte Ed25519 public key bytes against strict rules R4-R7:
/// canonical Edwards point encoding (`y < p`; no negative-zero `x`), on-curve decompression,
/// non-small-order, and torsion-free membership (`[L]A` = identity).
fn validate_verifying_key_strict(
    pk: &[u8; 32],
) -> Result<ed25519_dalek::VerifyingKey, VerifyFailure> {
    if !is_canonical_point_encoding(pk) {
        return Err(VerifyFailure::PublicKeyNonCanonical);
    }
    let key = ed25519_dalek::VerifyingKey::from_bytes(pk)
        .map_err(|_| VerifyFailure::PublicKeyNotOnCurve)?;
    if key.is_weak() {
        return Err(VerifyFailure::PublicKeySmallOrder);
    }
    if !key.to_edwards().is_torsion_free() {
        return Err(VerifyFailure::PublicKeyNotTorsionFree);
    }
    Ok(key)
}

/// Validates an Ed25519 [`PublicKey`] against the strict public-key rules (N1 / IR-010):
///
/// 1. Canonical Edwards point encoding (`y < 2^255 - 19`; no `x = 0` with sign bit set).
/// 2. Decompresses to a point on the Ed25519 curve.
/// 3. Not a small-order point (`!is_weak()`).
/// 4. Torsion-free (`[L]A` is the identity; lies in the prime-order subgroup).
///
/// Reused by [`verify_strict`] and [`crate::public_key_from_did_strict`] so there is a single
/// source of truth for public-key point validation.
pub fn validate_public_key_strict(key: &PublicKey) -> Result<(), CryptoError> {
    validate_verifying_key_strict(key.as_bytes())
        .map(|_| ())
        .map_err(fail)
}

/// Strict Ed25519 verification of `signature` over `message` under `public_key`, on raw slices
/// (mirrors the TS function, which also takes arbitrary-length byte arrays and fails closed).
///
/// Returns `Ok(())` only if every rule in the module docs holds. The error says which rule failed;
/// callers must treat every error as "signature invalid" (`FED_SIGNATURE_INVALID`) and must not
/// expose the reason to remote parties as an oracle.
pub fn verify_strict(
    signature: &[u8],
    message: &[u8],
    public_key: &[u8],
) -> Result<(), CryptoError> {
    let sig: &[u8; 64] = signature
        .try_into()
        .map_err(|_| fail(VerifyFailure::SignatureLength))?;
    let pk: &[u8; 32] = public_key
        .try_into()
        .map_err(|_| fail(VerifyFailure::PublicKeyLength))?;
    let (r_bytes, s_bytes) = split_signature(sig);

    // S
    if sig[63] > 0x10 {
        return Err(fail(VerifyFailure::ScalarHighBits));
    }
    if !scalar_is_reduced(s_bytes) {
        return Err(fail(VerifyFailure::ScalarNotReduced));
    }

    // A
    let key = validate_verifying_key_strict(pk).map_err(fail)?;

    // R
    if !is_canonical_point_encoding(r_bytes) {
        return Err(fail(VerifyFailure::RNonCanonical));
    }
    let r_point = ed25519_dalek::VerifyingKey::from_bytes(r_bytes)
        .map_err(|_| fail(VerifyFailure::RNotOnCurve))?;
    if r_point.is_weak() {
        return Err(fail(VerifyFailure::RSmallOrder));
    }

    // [S]B == R + [k]A
    key.verify_strict(message, &ed25519_dalek::Signature::from_bytes(sig))
        .map_err(|_| fail(VerifyFailure::EquationMismatch))
}

fn split_signature(sig: &[u8; 64]) -> (&[u8; 32], &[u8; 32]) {
    let (r, s) = sig.split_at(32);
    // `split_at(32)` of a 64-byte array always yields two 32-byte halves.
    match (<&[u8; 32]>::try_from(r), <&[u8; 32]>::try_from(s)) {
        (Ok(r), Ok(s)) => (r, s),
        _ => (&[0u8; 32], &[0u8; 32]),
    }
}

/// The public key of `seed` (RFC 8032 §5.1.5).
pub fn public_key_from_seed(seed: &SecretSeed) -> PublicKey {
    let signing = SigningKey::from_bytes(seed.expose_secret());
    PublicKey::from_bytes(signing.verifying_key().to_bytes())
}

/// Deterministic RFC 8032 signature of `message` under `seed`. Never fails: Ed25519 signing is
/// total over valid seeds.
pub fn sign(seed: &SecretSeed, message: &[u8]) -> Signature {
    use ed25519_dalek::Signer as _;
    let signing = SigningKey::from_bytes(seed.expose_secret());
    Signature::from_bytes(signing.sign(message).to_bytes())
}

/// [`Signer`] holding an in-memory seed (heap-pinned and zeroized on drop). `Debug` never shows
/// key material.
pub struct Ed25519Signer {
    signing: alloc::boxed::Box<SigningKey>,
    public: PublicKey,
}

impl Ed25519Signer {
    /// Builds a signer from `seed`. `ed25519-dalek`'s [`SigningKey`] stores the 32-byte seed (not
    /// the expanded scalar) and zeroizes it on drop via the enabled `zeroize` feature. Boxing the
    /// [`SigningKey`] prevents moves of [`Ed25519Signer`] from leaving copies of key material on
    /// the stack (AUD-01).
    pub fn from_seed(seed: &SecretSeed) -> Self {
        let signing = alloc::boxed::Box::new(SigningKey::from_bytes(seed.expose_secret()));
        let public = PublicKey::from_bytes(signing.verifying_key().to_bytes());
        Self { signing, public }
    }
}

impl zeroize::ZeroizeOnDrop for Ed25519Signer {}

impl fmt::Debug for Ed25519Signer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Ed25519Signer")
            .field("public_key", &self.public)
            .field("secret", &"<redacted>")
            .finish()
    }
}

impl Signer for Ed25519Signer {
    fn public_key(&self) -> PublicKey {
        self.public
    }

    fn sign(&self, message: &[u8]) -> Result<Signature, CryptoError> {
        use ed25519_dalek::Signer as _;
        self.signing
            .try_sign(message)
            .map(|s| Signature::from_bytes(s.to_bytes()))
            .map_err(|_| CryptoError::SigningFailed)
    }
}

/// [`Verifier`] applying [`verify_strict`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Ed25519Verifier;

impl Verifier for Ed25519Verifier {
    fn verify(
        &self,
        public_key: &PublicKey,
        message: &[u8],
        signature: &Signature,
    ) -> Result<(), CryptoError> {
        verify_strict(signature.as_bytes(), message, public_key.as_bytes())
    }
}
