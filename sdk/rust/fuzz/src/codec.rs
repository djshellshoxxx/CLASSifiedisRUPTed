//! Targets `codec_parse` and `base64url_roundtrip`.

use crate::reader::Reader;
use classrupted_codec::{
    base64, base64url, canonicalize, cmp_utf16, number_to_string, parse_strict, parse_strict_bytes,
    BomPolicy, CanonOptions, ParseOptions, Value,
};
use classrupted_types::limits::MAX_SECRET_BYTES;
use core::cmp::Ordering;

/// `codec_parse`: strict parse -> canonicalize -> parse -> canonicalize.
///
/// Input: `[flags][depth_sel][JSON bytes...]`. `flags`: bit0 BOM strip, bit1 reject floats, bits2-3
/// canonical size cap (none/64/1024/262144), bit4 raw cap 128.
///
/// Invariants (a violation panics, which libFuzzer records as a crash):
/// 1. never panics, whatever the bytes and options;
/// 2. the `&str` and `&[u8]` entry points agree when the bytes are UTF-8 without a BOM;
/// 3. parse `Ok` => `canonicalize` under the same limits is `Ok` (parse already enforced them);
/// 4. canonical text re-parses, and canonicalizing that is byte-identical (idempotent);
/// 5. canonical output respects the size cap, orders members by UTF-16 code units, and every number
///    round-trips through its ECMAScript text; `reject_floats` leaves only integers.
pub fn codec_parse(data: &[u8]) {
    let mut r = Reader::new(data);
    let flags = r.u8();
    let depth = [1_usize, 2, 3, 4, 8, 16, 32, 64, 128, 256][usize::from(r.u8() % 10)];
    let input = r.rest();
    let max_bytes = match (flags >> 2) & 3 {
        0 => None,
        1 => Some(64),
        2 => Some(1024),
        _ => Some(262_144),
    };
    let opts = ParseOptions {
        max_bytes,
        max_depth: depth,
        max_raw_bytes: (flags & 0x10 != 0).then_some(128),
        reject_floats: flags & 2 != 0,
        bom: if flags & 1 != 0 {
            BomPolicy::Strip
        } else {
            BomPolicy::Reject
        },
    };

    let parsed = parse_strict_bytes(input, &opts);

    if let Ok(text) = core::str::from_utf8(input) {
        if !input.starts_with(&[0xEF, 0xBB, 0xBF]) {
            let raw_limit = opts.max_raw_bytes.unwrap_or_else(|| match opts.max_bytes {
                Some(m) => m.saturating_mul(2).max(m.saturating_add(4096)),
                None => classrupted_types::limits::DEFAULT_MAX_RAW_JSON_BYTES,
            });
            if input.len() <= raw_limit {
                assert_eq!(
                    parse_strict(text, &opts),
                    parsed,
                    "str and bytes entry points disagree within raw_limit"
                );
            } else {
                assert_eq!(
                    parsed,
                    Err(classrupted_codec::CodecError::RawInputTooLarge),
                    "bytes entry point did not enforce byte raw_limit (KD-04)"
                );
            }
        }
    }

    let Ok(value) = parsed else { return };
    let canon = CanonOptions {
        max_bytes: opts.max_bytes,
        max_depth: opts.max_depth,
        reject_floats: opts.reject_floats,
    };
    let c1 = match canonicalize(&value, &canon) {
        Ok(c) => c,
        Err(e) => panic!("parse Ok but canonicalize failed under the same limits: {e}"),
    };
    if let Some(max) = opts.max_bytes {
        assert!(c1.len() <= max, "canonical output exceeds max_bytes");
    }
    // `reject_floats` is dropped for the textual round trip: like the TypeScript parser, the strict
    // parser rejects any literal with a `.` (even `1.0`), while the canonical text of a huge integer
    // (e.g. 9e65 -> `9.007195555555556e+65`) contains one. The accepted *value* is still integral
    // (checked below). Reproducer: regressions/codec_parse/huge-integer-canonical-has-fraction.
    let reparse = ParseOptions {
        max_raw_bytes: None,
        bom: BomPolicy::Reject,
        reject_floats: false,
        ..opts
    };
    let v2 = match parse_strict(&c1, &reparse) {
        Ok(v) => v,
        Err(e) => panic!("canonical output does not re-parse: {e}"),
    };
    let c2 = match canonicalize(
        &v2,
        &CanonOptions {
            reject_floats: false,
            ..canon
        },
    ) {
        Ok(c) => c,
        Err(e) => panic!("re-parsed canonical output does not canonicalize: {e}"),
    };
    assert_eq!(c1, c2, "canonicalization is not idempotent");
    check_value(&v2, opts.reject_floats);
}

fn check_value(v: &Value, integers_only: bool) {
    match v {
        Value::Number(n) => {
            let text = number_to_string(*n).expect("finite number has a text form");
            let back: f64 = text.parse().expect("number text parses as f64");
            assert!(
                back == *n,
                "number {n:?} -> {text} -> {back:?} does not round-trip"
            );
            if integers_only {
                assert!(n.fract() == 0.0, "reject_floats left a fractional number");
            }
        }
        Value::Array(items) => items.iter().for_each(|i| check_value(i, integers_only)),
        Value::Object(obj) => {
            let mut previous: Option<&str> = None;
            for (k, val) in obj.iter() {
                if let Some(p) = previous {
                    assert_eq!(
                        cmp_utf16(p, k),
                        Ordering::Less,
                        "canonical member order is not strictly UTF-16 ascending"
                    );
                }
                previous = Some(k);
                check_value(val, integers_only);
            }
        }
        _ => {}
    }
}

/// Independent reference decoder for canonical unpadded base64url (accept/reject oracle).
fn reference_decode_url(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let (mut acc, mut bits) = (0_u32, 0_u32);
    let n = s.len();
    if n % 4 == 1 {
        return None;
    }
    for b in s.bytes() {
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            _ => return None,
        };
        acc = (acc << 6) | u32::from(v);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(u8::try_from((acc >> bits) & 0xff).ok()?);
            acc &= (1 << bits) - 1;
        }
    }
    (acc == 0).then_some(out)
}

/// `base64url_roundtrip`: canonical-only unpadded base64url (and padded standard base64).
///
/// Invariants: `decode(encode(x)) == x`; the output length is `encoded_len`; alphabet is URL-safe
/// with no padding; the byte bound is enforced; and for arbitrary *text* `s`, `decode(s) == Ok(x)`
/// implies `encode(x) == s` (only the canonical string of a byte sequence is accepted) and agrees with
/// an independent reference decoder on accept/reject and value.
pub fn base64url_roundtrip(data: &[u8]) {
    let enc = base64url::encode(data);
    assert_eq!(enc.len(), base64url::encoded_len(data.len()));
    assert!(enc
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'));
    assert_eq!(base64url::decode(&enc, data.len()).as_deref(), Ok(data));
    if !data.is_empty() {
        assert!(
            base64url::decode(&enc, data.len() - 1).is_err(),
            "max_bytes bound not enforced"
        );
    }
    let std = base64::encode(data);
    assert_eq!(std.len() % 4, 0);
    assert_eq!(base64::decode(&std, data.len()).as_deref(), Ok(data));

    let bound = usize::from(data.first().copied().unwrap_or(0)) % 64;
    for s in [
        core::str::from_utf8(data).map(str::to_owned).ok(),
        Some(String::from_utf8_lossy(data).into_owned()),
    ]
    .into_iter()
    .flatten()
    {
        let reference = reference_decode_url(&s);
        match base64url::decode(&s, MAX_SECRET_BYTES) {
            Ok(bytes) => {
                assert_eq!(
                    base64url::encode(&bytes),
                    s,
                    "accepted a non-canonical string"
                );
                assert_eq!(
                    reference.as_deref(),
                    Some(bytes.as_slice()),
                    "reference disagrees"
                );
            }
            Err(_) => assert!(
                reference.is_none(),
                "rejected a string the reference accepts"
            ),
        }
        match base64url::decode(&s, bound) {
            Ok(bytes) => assert!(bytes.len() <= bound, "decoded past max_bytes"),
            Err(_) => assert!(
                reference.as_ref().is_none_or(|b| b.len() > bound),
                "rejected within bound"
            ),
        }
        if let Ok(bytes) = base64::decode(&s, MAX_SECRET_BYTES) {
            assert_eq!(
                base64::encode(&bytes),
                s,
                "std base64 accepted a non-canonical string"
            );
        }
    }
}
