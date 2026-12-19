//! Shared base64 engine: strict, canonical-only decoding; alphabet-parameterised encoding.
//! Not public API; see [`crate::base64url`] and [`crate::base64`].

use crate::error::CodecError;
use alloc::string::String;
use alloc::vec::Vec;

pub(crate) const URL_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
pub(crate) const STD_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Value of a symbol in the given alphabet, or `None`.
fn sym_value(alphabet: &[u8; 64], b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        _ => {
            // positions 62 and 63 differ between alphabets
            let (c62, c63) = (alphabet.get(62).copied()?, alphabet.get(63).copied()?);
            if b == c62 {
                Some(62)
            } else if b == c63 {
                Some(63)
            } else {
                None
            }
        }
    }
}

fn sym(alphabet: &[u8; 64], v: u8) -> char {
    alphabet
        .get(usize::from(v & 63))
        .map_or('?', |b| char::from(*b))
}

pub(crate) fn encode(bytes: &[u8], alphabet: &[u8; 64], pad: bool) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3).saturating_mul(4));
    for chunk in bytes.chunks(3) {
        let b0 = chunk.first().copied().unwrap_or(0);
        let b1 = chunk.get(1).copied();
        let b2 = chunk.get(2).copied();
        out.push(sym(alphabet, b0 >> 2));
        out.push(sym(alphabet, ((b0 & 0x03) << 4) | (b1.unwrap_or(0) >> 4)));
        match (b1, b2) {
            (None, _) => {
                if pad {
                    out.push_str("==");
                }
            }
            (Some(b1), None) => {
                out.push(sym(alphabet, (b1 & 0x0f) << 2));
                if pad {
                    out.push('=');
                }
            }
            (Some(b1), Some(b2)) => {
                out.push(sym(alphabet, ((b1 & 0x0f) << 2) | (b2 >> 6)));
                out.push(sym(alphabet, b2 & 0x3f));
            }
        }
    }
    out
}

/// Decodes `body` (alphabet symbols only, no padding) strictly: length % 4 != 1 and zero trailing
/// bits. `body` MUST already be verified to contain only alphabet symbols.
fn decode_body(body: &[u8], alphabet: &[u8; 64]) -> Result<Vec<u8>, CodecError> {
    if body.len() % 4 == 1 {
        return Err(CodecError::InvalidBase64Length);
    }
    let mut out = Vec::with_capacity(body.len() / 4 * 3 + 2);
    for quad in body.chunks(4) {
        let mut vals = [0u8; 4];
        for (slot, b) in vals.iter_mut().zip(quad) {
            *slot = sym_value(alphabet, *b).ok_or(CodecError::InvalidBase64Alphabet)?;
        }
        let [v0, v1, v2, v3] = vals;
        match quad.len() {
            4 => {
                out.push((v0 << 2) | (v1 >> 4));
                out.push((v1 << 4) | (v2 >> 2));
                out.push((v2 << 6) | v3);
            }
            3 => {
                if v2 & 0x03 != 0 {
                    return Err(CodecError::NonCanonicalBase64);
                }
                out.push((v0 << 2) | (v1 >> 4));
                out.push((v1 << 4) | (v2 >> 2));
            }
            2 => {
                if v1 & 0x0f != 0 {
                    return Err(CodecError::NonCanonicalBase64);
                }
                out.push((v0 << 2) | (v1 >> 4));
            }
            _ => return Err(CodecError::InvalidBase64Length),
        }
    }
    Ok(out)
}

/// Unpadded, canonical-only decoding with the TS size semantics (`decodeBase64url`).
pub(crate) fn decode_unpadded(
    input: &str,
    alphabet: &[u8; 64],
    max_bytes: usize,
) -> Result<Vec<u8>, CodecError> {
    // Length cap *before* any allocation: ceil(max_bytes * 4 / 3).
    let cap = max_bytes.saturating_mul(4).saturating_add(2) / 3;
    if input.len() > cap {
        return Err(CodecError::Base64TooLarge);
    }
    let bytes = input.as_bytes();
    if !bytes.iter().all(|b| sym_value(alphabet, *b).is_some()) {
        return Err(CodecError::InvalidBase64Alphabet);
    }
    let out = decode_body(bytes, alphabet)?;
    if out.len() > max_bytes {
        return Err(CodecError::Base64TooLarge);
    }
    Ok(out)
}

/// Padded, canonical-only decoding with the TS size semantics (`decodeBase64`).
pub(crate) fn decode_padded(
    input: &str,
    alphabet: &[u8; 64],
    max_bytes: usize,
) -> Result<Vec<u8>, CodecError> {
    let cap = max_bytes.div_ceil(3).saturating_mul(4).saturating_add(4);
    if input.len() > cap {
        return Err(CodecError::Base64TooLarge);
    }
    let bytes = input.as_bytes();
    if !bytes.len().is_multiple_of(4) {
        return Err(CodecError::InvalidBase64Length);
    }
    let pad = bytes.iter().rev().take_while(|b| **b == b'=').count();
    if pad > 2 {
        return Err(CodecError::NonCanonicalBase64);
    }
    let body = bytes
        .get(..bytes.len() - pad)
        .ok_or(CodecError::InvalidBase64Length)?;
    if !body.iter().all(|b| sym_value(alphabet, *b).is_some()) {
        return Err(CodecError::InvalidBase64Alphabet);
    }
    // Padding must complete the final quad exactly: 2 symbols + "==" or 3 symbols + "=".
    let tail = body.len() % 4;
    let expected_pad = match tail {
        0 => 0,
        2 => 2,
        3 => 1,
        _ => return Err(CodecError::InvalidBase64Length),
    };
    if pad != expected_pad {
        return Err(CodecError::NonCanonicalBase64);
    }
    let out = decode_body(body, alphabet)?;
    if out.len() > max_bytes {
        return Err(CodecError::Base64TooLarge);
    }
    Ok(out)
}
