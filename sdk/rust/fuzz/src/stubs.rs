//! Injected collaborators shared by the targets: verifiers, nonce store, fixed keys.
//! Everything here is synthetic; the seeds are public test values, not secrets.

use classrupted_core::request::{NonceStore, NonceStoreError};
use classrupted_crypto::ed25519::Ed25519Signer;
use classrupted_crypto::{CryptoError, PublicKey, SecretSeed, Signature, Signer, Verifier};

/// Public test seed of the "device" signer (synthetic, never a real key).
pub const DEVICE_SEED: [u8; 32] = [9; 32];
/// Public test seed of the "peer relay" signer.
pub const RELAY_SEED: [u8; 32] = [11; 32];
/// Public test seed of the envelope author.
pub const AUTHOR_SEED: [u8; 32] = [7; 32];

/// The signer for a public test seed.
pub fn signer(seed: [u8; 32]) -> Ed25519Signer {
    Ed25519Signer::from_seed(&SecretSeed::from_bytes(seed))
}

/// The public key of a test seed.
pub fn public_key(seed: [u8; 32]) -> PublicKey {
    signer(seed).public_key()
}

/// A verifier that accepts every signature. It lets the fuzzer drive the pipeline past the signature
/// step (which random bytes would otherwise never pass); never use it for a "no forgery" property.
#[derive(Clone, Copy, Debug)]
pub struct AcceptAll;

impl Verifier for AcceptAll {
    fn verify(&self, _: &PublicKey, _: &[u8], _: &Signature) -> Result<(), CryptoError> {
        Ok(())
    }
}

/// In-memory replay store with the documented `NonceStore` contract, plus a switch that makes it
/// fail (to check fail-closed behaviour).
#[derive(Debug, Default)]
pub struct MemNonces {
    /// Recorded `(keyid, nonce, expires_at_ms)`.
    pub entries: Vec<(String, String, i64)>,
    /// When set, every call fails.
    pub fail: bool,
}

impl NonceStore for MemNonces {
    fn check_and_insert(
        &mut self,
        keyid: &str,
        nonce: &str,
        now_ms: i64,
        expires_at_ms: i64,
    ) -> Result<bool, NonceStoreError> {
        if self.fail {
            return Err(NonceStoreError);
        }
        self.entries.retain(|(_, _, exp)| *exp > now_ms);
        if self
            .entries
            .iter()
            .any(|(k, n, _)| k == keyid && n == nonce)
        {
            return Ok(false);
        }
        self.entries
            .push((keyid.to_owned(), nonce.to_owned(), expires_at_ms));
        Ok(true)
    }
}
