//! W3C `did:key` for Ed25519: `did:key:z` + base58btc(`0xed 0x01` || 32-byte public key).
//! Equivalent to `didFromPublicKey` / `publicKeyFromDid` in `primitives.ts` L72-109.
//!
//! The decoder is canonical-only: it re-encodes the decoded key and requires the exact input
//! text, so a key has exactly one valid DID string.

use crate::base58;
use crate::error::CryptoError;
use crate::keys::PublicKey;
use alloc::string::String;
use alloc::vec::Vec;
use classrupted_types::limits::{
    DID_KEY_BASE58_MAX_LEN, DID_KEY_BASE58_MIN_LEN, DID_KEY_PREFIX, ED25519_MULTICODEC_PREFIX,
    ED25519_PUBLIC_KEY_LEN,
};

fn multicodec_bytes(key: &PublicKey) -> Vec<u8> {
    let mut v = Vec::with_capacity(ED25519_MULTICODEC_PREFIX.len() + ED25519_PUBLIC_KEY_LEN);
    v.extend_from_slice(&ED25519_MULTICODEC_PREFIX);
    v.extend_from_slice(key.as_bytes());
    v
}

/// `did:key:z6Mk…` for an Ed25519 public key.
pub fn did_from_public_key(key: &PublicKey) -> String {
    let mut did = String::from(DID_KEY_PREFIX);
    did.push_str(&base58::encode(&multicodec_bytes(key)));
    did
}

/// Parses an Ed25519 `did:key`.
///
/// Rules, in the order of the canonical implementation: shape (`did:key:z` prefix, base58btc
/// alphabet, 46–48 characters) → [`CryptoError::InvalidDid`]; decodes to exactly 34 bytes starting
/// `0xed 0x01` → [`CryptoError::DidUnsupportedCodec`]; re-encoding reproduces the input →
/// [`CryptoError::DidNonCanonical`]. The key is *not* checked to be a valid curve point (verification
/// does that).
pub fn public_key_from_did(did: &str) -> Result<PublicKey, CryptoError> {
    let body = did
        .strip_prefix(DID_KEY_PREFIX)
        .ok_or(CryptoError::InvalidDid)?;
    if !(DID_KEY_BASE58_MIN_LEN..=DID_KEY_BASE58_MAX_LEN).contains(&body.len()) {
        return Err(CryptoError::InvalidDid);
    }
    // The TS regex also pins the first character to [1-9A-HJ-NP-Za-km-z]; base58 decoding below
    // rejects anything outside the alphabet, which is the same set.
    let bytes = base58::decode(body).ok_or(CryptoError::InvalidDid)?;
    let key_bytes = match bytes.as_slice() {
        [0xed, 0x01, rest @ ..] if rest.len() == ED25519_PUBLIC_KEY_LEN => rest,
        _ => return Err(CryptoError::DidUnsupportedCodec),
    };
    let key = PublicKey::from_slice(key_bytes)?;
    if did_from_public_key(&key) != did {
        return Err(CryptoError::DidNonCanonical);
    }
    Ok(key)
}

/// Strictly parses an Ed25519 `did:key` and validates that the decoded public key is a canonical,
/// on-curve, non-small-order, torsion-free Ed25519 point (N1 / IR-010).
///
/// Runs [`public_key_from_did`] followed by [`crate::ed25519::validate_public_key_strict`].
/// Point-validation failures are returned as [`CryptoError::DidInvalidPublicKey`], which maps to
/// [`classrupted_types::ErrorCode::FederationDidUnsupported`] via [`CryptoError::error_code`].
///
/// Use [`public_key_from_did`] only when TypeScript-oracle compatibility is required (where point
/// validation is deferred until signature verification).
#[cfg(feature = "ed25519")]
pub fn public_key_from_did_strict(did: &str) -> Result<PublicKey, CryptoError> {
    let key = public_key_from_did(did)?;
    match crate::ed25519::validate_public_key_strict(&key) {
        Ok(()) => Ok(key),
        Err(CryptoError::VerificationFailed(reason)) => {
            Err(CryptoError::DidInvalidPublicKey(reason))
        }
        Err(other) => Err(other),
    }
}
