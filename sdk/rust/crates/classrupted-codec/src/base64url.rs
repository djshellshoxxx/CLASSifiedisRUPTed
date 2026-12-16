//! Unpadded, canonical-only base64url (RFC 4648 section 5), the encoding of every binary value
//! in the protocol (`sig`, `cid` digests, public keys in JWK-like forms).
//!
//! Decoding is *strict*: only `A-Z a-z 0-9 - _`; no padding, whitespace or standard-alphabet
//! characters; no impossible lengths; trailing bits must be zero, i.e. the only accepted string
//! for a byte sequence is the one [`encode`] produces. Equivalent to `decodeBase64url` in
//! `packages/security/src/cryptography/primitives.ts` L60-69.

use crate::b64;
use crate::error::CodecError;
use alloc::string::String;
use alloc::vec::Vec;

/// Length of the unpadded encoding of `n` bytes.
pub const fn encoded_len(n: usize) -> usize {
    n / 3 * 4
        + match n % 3 {
            0 => 0,
            1 => 2,
            _ => 3,
        }
}

/// Encodes bytes as unpadded base64url.
pub fn encode(bytes: &[u8]) -> String {
    b64::encode(bytes, b64::URL_ALPHABET, false)
}

/// Decodes canonical unpadded base64url.
///
/// `max_bytes` bounds the decoded size; the input length is checked against
/// `ceil(max_bytes * 4 / 3)` *before* anything is allocated. Use
/// [`classrupted_types::limits::MAX_SECRET_BYTES`] when no tighter bound is known (the TS default).
pub fn decode(input: &str, max_bytes: usize) -> Result<Vec<u8>, CodecError> {
    b64::decode_unpadded(input, b64::URL_ALPHABET, max_bytes)
}
