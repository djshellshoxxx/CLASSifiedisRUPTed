//! Crypto errors. No variant carries key material or input excerpts.

use classrupted_types::ErrorCode;
use core::fmt;

/// Why a signature was rejected. Every strict-verification rule has its own reason so tests and
/// diagnostics can tell them apart; callers should treat all of them as "signature invalid".
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum VerifyFailure {
    /// Signature is not exactly 64 bytes.
    SignatureLength,
    /// Public key is not exactly 32 bytes.
    PublicKeyLength,
    /// `sig[63] > 0x10`: the scalar `S` cannot be below the group order (TS: `hasCanonicalScalarS`).
    ScalarHighBits,
    /// `S >= L`: malleable (non-reduced) scalar.
    ScalarNotReduced,
    /// Public key is not the canonical encoding of a point (`y >= p`, or `x = 0` with sign bit).
    PublicKeyNonCanonical,
    /// Public key does not decode to a curve point.
    PublicKeyNotOnCurve,
    /// Public key has small order (cofactor 8 torsion, including the identity).
    PublicKeySmallOrder,
    /// Public key has a torsion component (not in the prime-order subgroup).
    PublicKeyNotTorsionFree,
    /// `R` is not the canonical encoding of a point.
    RNonCanonical,
    /// `R` does not decode to a curve point.
    RNotOnCurve,
    /// `R` has small order.
    RSmallOrder,
    /// The cofactorless equation `[S]B = R + [k]A` does not hold (wrong key, message or signature).
    EquationMismatch,
}

impl VerifyFailure {
    /// Stable reason string.
    pub const fn as_str(self) -> &'static str {
        match self {
            VerifyFailure::SignatureLength => "signature_length",
            VerifyFailure::PublicKeyLength => "public_key_length",
            VerifyFailure::ScalarHighBits => "scalar_high_bits",
            VerifyFailure::ScalarNotReduced => "scalar_not_reduced",
            VerifyFailure::PublicKeyNonCanonical => "public_key_non_canonical",
            VerifyFailure::PublicKeyNotOnCurve => "public_key_not_on_curve",
            VerifyFailure::PublicKeySmallOrder => "public_key_small_order",
            VerifyFailure::PublicKeyNotTorsionFree => "public_key_not_torsion_free",
            VerifyFailure::RNonCanonical => "r_non_canonical",
            VerifyFailure::RNotOnCurve => "r_not_on_curve",
            VerifyFailure::RSmallOrder => "r_small_order",
            VerifyFailure::EquationMismatch => "equation_mismatch",
        }
    }
}

/// Error type of this crate.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum CryptoError {
    /// A key, seed or signature has the wrong length.
    InvalidLength,
    /// Signature verification failed (see [`VerifyFailure`]).
    VerificationFailed(VerifyFailure),
    /// Signing failed inside the backend.
    SigningFailed,
    /// The injected [`crate::Rng`] failed. Never retried, never papered over.
    Rng,
    /// A base64url value is not canonical unpadded base64url of the right size.
    InvalidEncoding,
    /// Not a `did:key:z…` string of the supported shape (prefix, alphabet, length).
    InvalidDid,
    /// A well-formed `did:key` that is not an Ed25519 public key (other multicodec or length).
    DidUnsupportedCodec,
    /// A `did:key` whose base58 text is not the canonical encoding of its bytes.
    DidNonCanonical,
    /// A `did:key` whose decoded 32-byte Ed25519 public key fails strict point validation
    /// (non-canonical encoding, off-curve, small-order, or has a torsion component).
    DidInvalidPublicKey(VerifyFailure),
}

impl CryptoError {
    /// The protocol error code the canonical implementation maps this failure to:
    /// DID problems are `FEDERATION_DID_UNSUPPORTED`; everything signature-related is
    /// `FED_SIGNATURE_INVALID` (`envelope.ts` L173-187, L296, L377, L618-621).
    pub const fn error_code(self) -> ErrorCode {
        match self {
            CryptoError::InvalidDid
            | CryptoError::DidUnsupportedCodec
            | CryptoError::DidNonCanonical
            | CryptoError::DidInvalidPublicKey(_) => ErrorCode::FederationDidUnsupported,
            CryptoError::Rng => ErrorCode::Internal,
            _ => ErrorCode::FedSignatureInvalid,
        }
    }

    /// Stable reason string.
    pub const fn as_str(self) -> &'static str {
        match self {
            CryptoError::InvalidLength => "invalid_length",
            CryptoError::VerificationFailed(f) => f.as_str(),
            CryptoError::SigningFailed => "signing_failed",
            CryptoError::Rng => "rng_failure",
            CryptoError::InvalidEncoding => "invalid_encoding",
            CryptoError::InvalidDid => "invalid_did",
            CryptoError::DidUnsupportedCodec => "did_unsupported_codec",
            CryptoError::DidNonCanonical => "did_non_canonical",
            CryptoError::DidInvalidPublicKey(f) => f.as_str(),
        }
    }
}

impl fmt::Display for VerifyFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl fmt::Display for CryptoError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl core::error::Error for VerifyFailure {}
impl core::error::Error for CryptoError {}
