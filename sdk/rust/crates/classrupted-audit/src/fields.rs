//! Typed access to the members of a parsed JSON object. Every reader fails on a missing, mistyped
//! or out-of-range member; [`only`] fails on an unknown one.

use alloc::string::String;
use classrupted_codec::{Object, Value};
use classrupted_crypto::public_key_from_did;
use classrupted_types::limits::SHA256_LEN;

/// `Number.MAX_SAFE_INTEGER`.
pub(crate) const MAX_INTEGER: u64 = (1 << 53) - 1;

/// The object does not have the required shape. Says nothing more: the object is untrusted input
/// and may hold record content.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct ShapeError;

/// A SHA-256 value written as 64 lower-case hex digits.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Hash([u8; SHA256_LEN]);

impl Hash {
    /// `prevHash` of the first entry of a log.
    pub(crate) const GENESIS: Self = Self([0; SHA256_LEN]);

    pub(crate) const fn new(bytes: [u8; SHA256_LEN]) -> Self {
        Self(bytes)
    }

    fn parse(text: &str) -> Option<Self> {
        let mut out = [0u8; SHA256_LEN];
        if text.len() != SHA256_LEN * 2 {
            return None;
        }
        let (pairs, remainder) = text.as_bytes().as_chunks::<2>();
        if !remainder.is_empty() {
            return None;
        }
        for (byte, &[high, low]) in out.iter_mut().zip(pairs) {
            *byte = (nibble(high)? << 4) | nibble(low)?;
        }
        Some(Self(out))
    }

    pub(crate) fn to_hex(self) -> String {
        let digit = |n: u8| char::from(if n < 10 { b'0' + n } else { b'a' + n - 10 });
        self.0
            .iter()
            .flat_map(|b| [digit(b >> 4), digit(b & 0x0f)])
            .collect()
    }
}

fn nibble(c: u8) -> Option<u8> {
    match c {
        b'0'..=b'9' => Some(c - b'0'),
        b'a'..=b'f' => Some(c - b'a' + 10),
        _ => None,
    }
}

/// Rejects members outside `allowed`: nothing covers them, so they are unauthenticated.
pub(crate) fn only(object: &Object, allowed: &[&str]) -> Result<(), ShapeError> {
    if object.keys().all(|k| allowed.contains(&k)) {
        Ok(())
    } else {
        Err(ShapeError)
    }
}

pub(crate) fn text<'a>(object: &'a Object, key: &str) -> Result<&'a str, ShapeError> {
    object.get(key).and_then(Value::as_str).ok_or(ShapeError)
}

/// A string of `min..=max` UTF-16 code units.
pub(crate) fn bounded<'a>(
    object: &'a Object,
    key: &str,
    min: usize,
    max: usize,
) -> Result<&'a str, ShapeError> {
    let value = text(object, key)?;
    let units = value.encode_utf16().count();
    if (min..=max).contains(&units) {
        Ok(value)
    } else {
        Err(ShapeError)
    }
}

pub(crate) fn literal(object: &Object, key: &str, expected: &str) -> Result<(), ShapeError> {
    if text(object, key)? == expected {
        Ok(())
    } else {
        Err(ShapeError)
    }
}

/// An integer in `min..=2^53-1`.
pub(crate) fn integer(object: &Object, key: &str, min: u64) -> Result<u64, ShapeError> {
    object
        .get(key)
        .and_then(Value::as_integer)
        .and_then(|n| u64::try_from(n).ok())
        .filter(|n| (min..=MAX_INTEGER).contains(n))
        .ok_or(ShapeError)
}

pub(crate) fn hash(object: &Object, key: &str) -> Result<Hash, ShapeError> {
    Hash::parse(text(object, key)?).ok_or(ShapeError)
}

/// An Ed25519 `did:key`. Whether the key is a usable curve point is decided by the signature check.
pub(crate) fn did<'a>(object: &'a Object, key: &str) -> Result<&'a str, ShapeError> {
    did_text(object.get(key).ok_or(ShapeError)?)
}

pub(crate) fn did_text(value: &Value) -> Result<&str, ShapeError> {
    let text = value.as_str().ok_or(ShapeError)?;
    public_key_from_did(text).map_err(|_| ShapeError)?;
    Ok(text)
}

/// `Some` if the member is present; it must then satisfy `read`.
pub(crate) fn optional<'a, T>(
    object: &'a Object,
    key: &str,
    read: impl FnOnce(&'a Object, &str) -> Result<T, ShapeError>,
) -> Result<Option<T>, ShapeError> {
    if object.contains_key(key) {
        read(object, key).map(Some)
    } else {
        Ok(None)
    }
}

/// Callers pass integers up to [`MAX_INTEGER`], which a double holds exactly.
pub(crate) fn number(n: u64) -> Value {
    Value::Number(n as f64)
}

pub(crate) fn string(text: &str) -> Value {
    Value::String(String::from(text))
}

/// An object from members with distinct literal names.
pub(crate) fn object<const N: usize>(members: [(&str, Value); N]) -> Object {
    let mut out = Object::new();
    for (key, value) in members {
        out.insert(String::from(key), value);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::format;
    use classrupted_codec::{parse_strict, ParseOptions};

    fn parse(json: &str) -> Object {
        match parse_strict(json, &ParseOptions::default()).unwrap() {
            Value::Object(o) => o,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn hashes_are_lower_case_hex_of_exactly_32_bytes() {
        let good = "0123456789abcdef".repeat(4);
        assert_eq!(Hash::parse(&good).unwrap().to_hex(), good);
        assert_eq!(Hash::parse(&"0".repeat(64)), Some(Hash::GENESIS));
        for bad in [
            "",
            &good[1..],
            &format!("{good}0"),
            &good.to_uppercase(),
            &"g".repeat(64),
            &"\u{e9}".repeat(32),
        ] {
            assert_eq!(Hash::parse(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn integers_are_exact_and_bounded() {
        for (json, min, expected) in [
            ("1", 1, Ok(1)),
            ("1.0", 1, Ok(1)),
            ("0", 0, Ok(0)),
            ("0", 1, Err(ShapeError)),
            ("-1", 0, Err(ShapeError)),
            ("1.5", 1, Err(ShapeError)),
            ("9007199254740991", 1, Ok(MAX_INTEGER)),
            ("9007199254740992", 1, Err(ShapeError)),
            ("1e300", 1, Err(ShapeError)),
            ("\"1\"", 1, Err(ShapeError)),
            ("null", 1, Err(ShapeError)),
        ] {
            assert_eq!(
                integer(&parse(&format!("{{\"n\":{json}}}")), "n", min),
                expected,
                "{json}"
            );
        }
        assert_eq!(integer(&parse("{}"), "n", 1), Err(ShapeError));
    }

    #[test]
    fn string_bounds_count_utf16_units() {
        // Four characters, eight UTF-16 units, sixteen bytes.
        let o = parse("{\"s\":\"\u{1f600}\u{1f600}\u{1f600}\u{1f600}\"}");
        assert!(bounded(&o, "s", 8, 8).is_ok());
        assert!(bounded(&o, "s", 1, 7).is_err());
        assert!(bounded(&o, "s", 9, 16).is_err());
    }
}
