//! Padded standard base64 (RFC 4648 section 4), canonical-only. Used **only** for RFC 9421
//! `Signature` and RFC 9530 `Content-Digest` header values; everything else in the protocol is
//! unpadded base64url ([`crate::base64url`]). Equivalent to `encodeBase64` / `decodeBase64` in
//! `packages/security/src/cryptography/primitives.ts` L35-52.

use crate::b64;
use crate::error::CodecError;
use alloc::string::String;
use alloc::vec::Vec;

/// Encodes bytes as padded standard base64.
pub fn encode(bytes: &[u8]) -> String {
    b64::encode(bytes, b64::STD_ALPHABET, true)
}

/// Decodes canonical padded standard base64 (exact padding, zero trailing bits, no whitespace,
/// no URL-alphabet characters). `max_bytes` bounds the decoded size.
pub fn decode(input: &str, max_bytes: usize) -> Result<Vec<u8>, CodecError> {
    b64::decode_padded(input, b64::STD_ALPHABET, max_bytes)
}
