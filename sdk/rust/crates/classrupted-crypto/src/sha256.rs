//! SHA-256 via the `sha2` crate.

use crate::traits::Hasher;
use alloc::string::String;
use sha2::{Digest, Sha256};

/// SHA-256 of `data`.
pub fn sha256(data: &[u8]) -> [u8; 32] {
    Sha256::digest(data).into()
}

/// Unpadded base64url of the SHA-256 of `data` (43 characters): the digest part of a `sha256-…`
/// content identifier. Equivalent to `sha256Base64url` in `primitives.ts` L446.
pub fn sha256_base64url(data: &[u8]) -> String {
    classrupted_codec::base64url::encode(&sha256(data))
}

/// The default [`Hasher`], backed by `sha2`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Sha256Hasher;

impl Hasher for Sha256Hasher {
    fn sha256(&self, data: &[u8]) -> [u8; 32] {
        sha256(data)
    }
}
