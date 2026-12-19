//! Key and signature value types.

use crate::error::CryptoError;
use crate::traits::Rng;
use alloc::string::String;
use classrupted_types::limits::{ED25519_PUBLIC_KEY_LEN, ED25519_SEED_LEN, ED25519_SIGNATURE_LEN};
use core::fmt;
use zeroize::Zeroize;

/// A 32-byte Ed25519 public key (not validated as a curve point: validation is part of
/// verification, because the TS implementation also accepts any 32 bytes in a `did:key`).
#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct PublicKey([u8; ED25519_PUBLIC_KEY_LEN]);

impl PublicKey {
    /// Wraps 32 bytes.
    pub const fn from_bytes(bytes: [u8; ED25519_PUBLIC_KEY_LEN]) -> Self {
        Self(bytes)
    }

    /// Copies a slice of exactly 32 bytes.
    pub fn from_slice(bytes: &[u8]) -> Result<Self, CryptoError> {
        <[u8; ED25519_PUBLIC_KEY_LEN]>::try_from(bytes)
            .map(Self)
            .map_err(|_| CryptoError::InvalidLength)
    }

    /// The raw bytes.
    pub const fn as_bytes(&self) -> &[u8; ED25519_PUBLIC_KEY_LEN] {
        &self.0
    }
}

impl fmt::Debug for PublicKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "PublicKey({})",
            classrupted_codec::base64url::encode(&self.0)
        )
    }
}

impl AsRef<[u8]> for PublicKey {
    fn as_ref(&self) -> &[u8] {
        &self.0
    }
}

/// A 64-byte Ed25519 signature (`R || S`).
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub struct Signature([u8; ED25519_SIGNATURE_LEN]);

impl Signature {
    /// Wraps 64 bytes.
    pub const fn from_bytes(bytes: [u8; ED25519_SIGNATURE_LEN]) -> Self {
        Self(bytes)
    }

    /// Copies a slice of exactly 64 bytes.
    pub fn from_slice(bytes: &[u8]) -> Result<Self, CryptoError> {
        <[u8; ED25519_SIGNATURE_LEN]>::try_from(bytes)
            .map(Self)
            .map_err(|_| CryptoError::InvalidLength)
    }

    /// The raw bytes.
    pub const fn as_bytes(&self) -> &[u8; ED25519_SIGNATURE_LEN] {
        &self.0
    }

    /// Canonical unpadded base64url (86 characters), the wire form of `sig`.
    pub fn to_base64url(&self) -> String {
        classrupted_codec::base64url::encode(&self.0)
    }

    /// Parses the wire form: canonical unpadded base64url that decodes to exactly 64 bytes
    /// (`envelope.ts` L505-518).
    pub fn from_base64url(text: &str) -> Result<Self, CryptoError> {
        let bytes = classrupted_codec::base64url::decode(text, ED25519_SIGNATURE_LEN)
            .map_err(|_| CryptoError::InvalidEncoding)?;
        Self::from_slice(&bytes).map_err(|_| CryptoError::InvalidEncoding)
    }
}

impl fmt::Debug for Signature {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Signature({})", self.to_base64url())
    }
}

impl AsRef<[u8]> for Signature {
    fn as_ref(&self) -> &[u8] {
        &self.0
    }
}

/// A 32-byte Ed25519 private seed.
///
/// * zeroized on drop (and via [`Zeroize`]);
/// * not `Clone`, `Copy`, `Display`, `PartialEq` or serializable;
/// * `Debug` prints `SecretSeed(<redacted>)`;
/// * the bytes are reachable only through the explicit [`SecretSeed::expose_secret`].
pub struct SecretSeed([u8; ED25519_SEED_LEN]);

impl SecretSeed {
    /// Takes ownership of 32 secret bytes (the caller should zeroize its own copy).
    pub const fn from_bytes(bytes: [u8; ED25519_SEED_LEN]) -> Self {
        Self(bytes)
    }

    /// Copies a slice of exactly 32 bytes directly into a zeroizing [`SecretSeed`].
    pub fn from_slice(bytes: &[u8]) -> Result<Self, CryptoError> {
        if bytes.len() != ED25519_SEED_LEN {
            return Err(CryptoError::InvalidLength);
        }
        let mut seed = Self([0u8; ED25519_SEED_LEN]);
        seed.0.copy_from_slice(bytes);
        Ok(seed)
    }

    /// Draws a fresh seed from the **injected** random source. An RNG error is returned as is;
    /// no partially filled seed ever escapes.
    ///
    /// # Security
    ///
    /// The caller MUST pass a cryptographically secure RNG (the operating system CSPRNG, or an
    /// HSM; CRP-SEC-051). The library cannot tell a CSPRNG from a counter, a fixed buffer or a
    /// seeded test double: a predictable `rng` gives a predictable private key, and everything
    /// signed with it is forgeable by anyone who can guess the stream. Deterministic doubles are
    /// for tests only; the seeds they produce are public constants (CRP-SEC-052).
    ///
    /// The one failure of an RNG that this function can detect is an **all-zero** draw
    /// (probability 2^-256 from a real CSPRNG, and the typical symptom of a stubbed or
    /// uninitialised generator): it is refused with [`CryptoError::Rng`] rather than returned as a
    /// key anybody can recompute. [`SecretSeed::from_bytes`] and [`SecretSeed::from_slice`] take
    /// caller-chosen bytes and are not affected.
    pub fn generate<R: Rng + ?Sized>(rng: &mut R) -> Result<Self, CryptoError> {
        // Fill directly into `seed.0` so Drop zeroizes the only local buffer on every exit path,
        // including RNG failure or all-zero rejection (AUD-01).
        let mut seed = Self([0u8; ED25519_SEED_LEN]);
        rng.fill_bytes(&mut seed.0)?;
        // Branch-free over every byte: no early exit that depends on secret bytes.
        let all_zero = seed.0.iter().fold(0u8, |acc, b| acc | b) == 0;
        if all_zero {
            return Err(CryptoError::Rng);
        }
        Ok(seed)
    }

    /// The secret bytes. Named loudly on purpose; never log the result.
    pub const fn expose_secret(&self) -> &[u8; ED25519_SEED_LEN] {
        &self.0
    }
}

impl Zeroize for SecretSeed {
    fn zeroize(&mut self) {
        self.0.zeroize();
    }
}

impl Drop for SecretSeed {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

impl zeroize::ZeroizeOnDrop for SecretSeed {}

impl fmt::Debug for SecretSeed {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SecretSeed(<redacted>)")
    }
}
