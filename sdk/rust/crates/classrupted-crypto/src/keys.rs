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

    /// Copies a slice of exactly 32 bytes.
    pub fn from_slice(bytes: &[u8]) -> Result<Self, CryptoError> {
        <[u8; ED25519_SEED_LEN]>::try_from(bytes)
            .map(Self)
            .map_err(|_| CryptoError::InvalidLength)
    }

    /// Draws a fresh seed from the **injected** random source. An RNG error is returned as is;
    /// no partially filled seed ever escapes.
    pub fn generate<R: Rng + ?Sized>(rng: &mut R) -> Result<Self, CryptoError> {
        let mut bytes = [0u8; ED25519_SEED_LEN];
        let filled = rng.fill_bytes(&mut bytes);
        let seed = Self(bytes);
        // Best effort: wipe the local copy that was moved into `seed` (arrays are `Copy`).
        bytes.zeroize();
        filled.map(|()| seed)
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

impl fmt::Debug for SecretSeed {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SecretSeed(<redacted>)")
    }
}
