//! Injection points. Implement these to plug in HSMs, platform crypto, or deterministic test
//! doubles; the protocol crates depend only on the traits.

use crate::error::CryptoError;
use crate::keys::{PublicKey, Signature};

/// SHA-256 (the only hash the protocol uses; `sha256-` content identifiers).
pub trait Hasher {
    /// SHA-256 of `data`.
    fn sha256(&self, data: &[u8]) -> [u8; 32];
}

/// Ed25519 signature verification. Implementations MUST fail closed and apply the strict rules of
/// the canonical verifier (see [`crate::ed25519::verify_strict`]).
pub trait Verifier {
    /// `Ok(())` iff `signature` is a valid strict Ed25519 signature of `message` by `public_key`.
    fn verify(
        &self,
        public_key: &PublicKey,
        message: &[u8],
        signature: &Signature,
    ) -> Result<(), CryptoError>;
}

/// Ed25519 signing. May be backed by a secret in memory, an HSM or a remote service, hence the
/// `Result`.
pub trait Signer {
    /// The public key that verifies this signer's signatures.
    fn public_key(&self) -> PublicKey;
    /// Signs `message`. Deterministic for RFC 8032 Ed25519.
    fn sign(&self, message: &[u8]) -> Result<Signature, CryptoError>;
}

/// Source of cryptographically secure random bytes, **injected by the caller**. The library never
/// reads OS entropy itself, so every use of randomness is explicit, auditable and testable.
pub trait Rng {
    /// Fills `dest` entirely with random bytes, or fails (the library never continues on error).
    fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), CryptoError>;
}
