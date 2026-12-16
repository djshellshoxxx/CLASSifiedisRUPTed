//! Minimal base58btc (Bitcoin alphabet), no dependencies. Only used for `did:key`, where inputs
//! are tiny; the decoder is quadratic, so it refuses inputs above [`MAX_BASE58_LEN`] up front
//! (fuzz-friendly: bounded work for any input).

use alloc::string::String;
use alloc::vec::Vec;

const ALPHABET: &[u8; 58] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/// Longest base58 text [`decode`] accepts.
pub(crate) const MAX_BASE58_LEN: usize = 256;

fn digit_value(c: u8) -> Option<u8> {
    ALPHABET
        .iter()
        .position(|a| *a == c)
        .and_then(|p| u8::try_from(p).ok())
}

/// Encodes bytes; leading zero bytes become leading `'1'`s.
pub(crate) fn encode(bytes: &[u8]) -> String {
    let zeros = bytes.iter().take_while(|b| **b == 0).count();
    // little-endian base-58 digits of the big-endian integer
    let mut digits: Vec<u8> = Vec::with_capacity(bytes.len() * 138 / 100 + 1);
    for &byte in bytes {
        let mut carry = u32::from(byte);
        for d in digits.iter_mut() {
            carry += u32::from(*d) << 8;
            *d = (carry % 58) as u8;
            carry /= 58;
        }
        while carry > 0 {
            digits.push((carry % 58) as u8);
            carry /= 58;
        }
    }
    let mut out = String::with_capacity(zeros + digits.len());
    for _ in 0..zeros {
        out.push('1');
    }
    for d in digits.iter().rev() {
        out.push(
            ALPHABET
                .get(usize::from(*d))
                .map_or('?', |c| char::from(*c)),
        );
    }
    out
}

/// Decodes base58btc text; leading `'1'`s become leading zero bytes. `None` for characters
/// outside the alphabet or over-long input.
pub(crate) fn decode(text: &str) -> Option<Vec<u8>> {
    if text.len() > MAX_BASE58_LEN {
        return None;
    }
    let bytes = text.as_bytes();
    let zeros = bytes.iter().take_while(|b| **b == b'1').count();
    // little-endian base-256 digits
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    for &c in bytes {
        let mut carry = u32::from(digit_value(c)?);
        for b in out.iter_mut() {
            carry += u32::from(*b) * 58;
            *b = (carry & 0xff) as u8;
            carry >>= 8;
        }
        while carry > 0 {
            out.push((carry & 0xff) as u8);
            carry >>= 8;
        }
    }
    let mut result = Vec::with_capacity(zeros + out.len());
    result.resize(zeros, 0u8);
    result.extend(out.iter().rev());
    Some(result)
}
