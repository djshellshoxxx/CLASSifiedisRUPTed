//! Property tests (proptest). These double as fuzz hooks: the same strategies can be pointed at
//! a cargo-fuzz harness. No property may panic on arbitrary input.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use classrupted_codec::{
    base64, base64url, canonicalize, cmp_utf16, number_to_string, parse_strict, parse_strict_bytes,
    BomPolicy, CanonOptions, Object, ParseOptions, Value,
};
use proptest::prelude::*;
use serde_json::Value as J;
use std::collections::BTreeMap;

const MAX: usize = 16 * 1024 * 1024;

// ---- strategies -----------------------------------------------------------------------------

fn finite_f64() -> impl Strategy<Value = f64> {
    prop_oneof![
        4 => any::<f64>().prop_filter("finite", |x| x.is_finite()),
        1 => any::<i64>().prop_map(|i| i as f64),
        1 => (any::<i32>(), -330i32..330).prop_map(|(m, e)| f64::from(m) * 10f64.powi(e)).prop_filter("finite", |x| x.is_finite()),
    ]
}

fn key_string() -> impl Strategy<Value = String> {
    prop_oneof![
        3 => "[a-zA-Z0-9_]{0,4}",
        2 => proptest::collection::vec(
            prop_oneof![
                Just('\u{10000}'), Just('\u{1f600}'), Just('\u{ffff}'), Just('\u{e000}'), Just('\u{fb33}'),
                Just('\u{10ffff}'), Just('a'), Just('"'), Just('\\'), Just('\u{0}'), Just('\u{1f}'), Just('\u{7f}'),
            ], 0..4).prop_map(|v| v.into_iter().collect::<String>()),
        1 => any::<String>(),
    ]
}

fn arb_value() -> impl Strategy<Value = Value> {
    let leaf = prop_oneof![
        Just(Value::Null),
        any::<bool>().prop_map(Value::Bool),
        finite_f64().prop_map(Value::Number),
        any::<String>().prop_map(Value::String),
    ];
    leaf.prop_recursive(5, 64, 6, |inner| {
        prop_oneof![
            proptest::collection::vec(inner.clone(), 0..6).prop_map(Value::Array),
            proptest::collection::btree_map(key_string(), inner, 0..6).prop_map(
                |m: BTreeMap<String, Value>| {
                    let mut o = Object::new();
                    for (k, v) in m {
                        o.insert(k, v);
                    }
                    Value::Object(o)
                }
            ),
        ]
    })
}

fn utf16_sorted(keys: &[&str]) -> bool {
    keys.windows(2)
        .all(|w| cmp_utf16(w[0], w[1]) == core::cmp::Ordering::Less)
}

fn all_objects_sorted(v: &Value) -> bool {
    match v {
        Value::Array(a) => a.iter().all(all_objects_sorted),
        Value::Object(o) => {
            let keys: Vec<&str> = o.iter().map(|(k, _)| k.as_str()).collect();
            utf16_sorted(&keys) && o.iter().all(|(_, v)| all_objects_sorted(v))
        }
        _ => true,
    }
}

fn to_serde(v: &Value) -> J {
    match v {
        Value::Null => J::Null,
        Value::Bool(b) => J::Bool(*b),
        Value::Number(n) => J::from(*n),
        Value::String(s) => J::String(s.clone()),
        Value::Array(a) => J::Array(a.iter().map(to_serde).collect()),
        Value::Object(o) => J::Object(o.iter().map(|(k, v)| (k.clone(), to_serde(v))).collect()),
    }
}

fn from_serde(j: &J) -> Value {
    match j {
        J::Null => Value::Null,
        J::Bool(b) => Value::Bool(*b),
        J::Number(n) => Value::Number(n.as_f64().unwrap()),
        J::String(s) => Value::String(s.clone()),
        J::Array(a) => Value::Array(a.iter().map(from_serde).collect()),
        J::Object(m) => {
            let mut o = Object::new();
            for (k, v) in m {
                o.insert(k.clone(), from_serde(v));
            }
            Value::Object(o)
        }
    }
}

/// Strings drawn from JSON tokens so random walks reach deep parser states.
fn jsonish() -> impl Strategy<Value = String> {
    let tok = prop_oneof![
        Just("{"),
        Just("}"),
        Just("["),
        Just("]"),
        Just(","),
        Just(":"),
        Just("\""),
        Just("\\"),
        Just("\\u"),
        Just("\\ud83d"),
        Just("\\ude00"),
        Just("0"),
        Just("-"),
        Just("1"),
        Just("."),
        Just("e"),
        Just("E"),
        Just("+"),
        Just(" "),
        Just("\n"),
        Just("true"),
        Just("false"),
        Just("null"),
        Just("a"),
        Just("é"),
        Just("😀"),
        Just("\u{feff}"),
        Just("\u{0}"),
        Just("9"),
    ];
    proptest::collection::vec(tok, 0..60).prop_map(|v| v.concat())
}

fn arb_options() -> impl Strategy<Value = ParseOptions> {
    (
        proptest::option::of(1usize..400),
        1usize..40,
        proptest::option::of(1usize..400),
        any::<bool>(),
        any::<bool>(),
    )
        .prop_map(
            |(max_bytes, max_depth, max_raw_bytes, reject_floats, strip)| ParseOptions {
                max_bytes,
                max_depth,
                max_raw_bytes,
                reject_floats,
                bom: if strip {
                    BomPolicy::Strip
                } else {
                    BomPolicy::Reject
                },
            },
        )
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 512, .. ProptestConfig::default() })]

    // ---- base64url -------------------------------------------------------------------------

    #[test]
    fn base64url_roundtrip(bytes in proptest::collection::vec(any::<u8>(), 0..300)) {
        let e = base64url::encode(&bytes);
        prop_assert_eq!(e.len(), base64url::encoded_len(bytes.len()));
        prop_assert!(e.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'));
        prop_assert!(!e.contains('='));
        prop_assert_eq!(base64url::decode(&e, MAX).unwrap(), bytes);
    }

    #[test]
    fn base64url_decode_is_canonical_only(s in "\\PC{0,64}|[A-Za-z0-9_=+/ -]{0,64}") {
        // never panics; if it decodes, re-encoding reproduces the input exactly
        if let Ok(b) = base64url::decode(&s, MAX) {
            prop_assert_eq!(base64url::encode(&b), s);
        }
    }

    #[test]
    fn std_base64_roundtrip_and_canonical_only(bytes in proptest::collection::vec(any::<u8>(), 0..200), s in "[A-Za-z0-9_=+/ -]{0,48}") {
        let e = base64::encode(&bytes);
        prop_assert_eq!(base64::decode(&e, MAX).unwrap(), bytes);
        if let Ok(b) = base64::decode(&s, MAX) {
            prop_assert_eq!(base64::encode(&b), s);
        }
    }

    // ---- parser never panics ---------------------------------------------------------------

    #[test]
    fn parser_never_panics_on_arbitrary_bytes(bytes in proptest::collection::vec(any::<u8>(), 0..400), o in arb_options()) {
        let _ = parse_strict_bytes(&bytes, &o);
        let _ = parse_strict_bytes(&bytes, &ParseOptions::default());
    }

    #[test]
    fn parser_never_panics_on_json_like_text(s in jsonish(), o in arb_options()) {
        let r = parse_strict(&s, &o);
        if let Ok(v) = r {
            // anything accepted can be canonicalized under the same depth, and that is a fixed point
            let co = CanonOptions { max_depth: o.max_depth, reject_floats: o.reject_floats, ..CanonOptions::default() };
            if let Ok(c) = canonicalize(&v, &co) {
                let v2 = parse_strict(&c, &ParseOptions { max_depth: o.max_depth, reject_floats: o.reject_floats, ..ParseOptions::default() }).unwrap();
                prop_assert_eq!(canonicalize(&v2, &co).unwrap(), c);
            }
        }
    }

    // ---- canonicalization ------------------------------------------------------------------

    #[test]
    fn canonicalize_is_idempotent_under_parse(v in arb_value()) {
        let c1 = canonicalize(&v, &CanonOptions::default()).unwrap();
        let v2 = parse_strict(&c1, &ParseOptions::default()).unwrap();
        let c2 = canonicalize(&v2, &CanonOptions::default()).unwrap();
        prop_assert_eq!(&c1, &c2);
        // and the canonical text is accepted by an independent parser with the same meaning
        let j: J = serde_json::from_str(&c1).unwrap();
        // (Object equality is member-order sensitive, so compare through the canonical form.)
        prop_assert_eq!(canonicalize(&from_serde(&j), &CanonOptions::default()).unwrap(), c1);
    }

    #[test]
    fn canonical_output_has_utf16_sorted_keys_everywhere(v in arb_value()) {
        let c = canonicalize(&v, &CanonOptions::default()).unwrap();
        let reparsed = parse_strict(&c, &ParseOptions::default()).unwrap();
        prop_assert!(all_objects_sorted(&reparsed), "{c}");
    }

    #[test]
    fn canonical_output_is_insertion_order_independent(entries in proptest::collection::btree_map(key_string(), any::<i32>(), 0..8), seed in any::<u64>()) {
        let mut pairs: Vec<(String, Value)> = entries.iter().map(|(k, v)| (k.clone(), Value::Number(f64::from(*v)))).collect();
        let a = Value::Object(Object::from_members(pairs.clone()).unwrap());
        // deterministic shuffle
        let n = pairs.len();
        if n > 1 {
            let mut s = seed;
            for i in (1..n).rev() {
                s = s.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
                pairs.swap(i, (s >> 33) as usize % (i + 1));
            }
        }
        let b = Value::Object(Object::from_members(pairs).unwrap());
        prop_assert_eq!(canonicalize(&a, &CanonOptions::default()).unwrap(), canonicalize(&b, &CanonOptions::default()).unwrap());
    }

    #[test]
    fn numbers_roundtrip_exactly(x in finite_f64()) {
        let s = number_to_string(x).unwrap();
        let back: f64 = s.parse().unwrap();
        // -0 canonicalizes to "0"
        prop_assert!(back == x, "{x:e} -> {s} -> {back:e}");
        prop_assert!(!s.starts_with('+') && !s.contains("e0") && !s.ends_with('.') && !s.starts_with("00"));
        // parse_strict agrees
        prop_assert_eq!(parse_strict(&s, &ParseOptions::default()).unwrap(), Value::Number(back));
    }

    // ---- differential with an independent parser (serde_json) --------------------------------

    #[test]
    fn agrees_with_serde_json_on_valid_documents(v in arb_value()) {
        let j = to_serde(&v);
        let text = serde_json::to_string(&j).unwrap();
        let mine = parse_strict(&text, &ParseOptions::default()).unwrap();
        prop_assert_eq!(to_serde(&mine), j.clone());
        prop_assert_eq!(from_serde(&j), from_serde(&to_serde(&mine)));
        let pretty = serde_json::to_string_pretty(&j).unwrap();
        prop_assert_eq!(to_serde(&parse_strict(&pretty, &ParseOptions::default()).unwrap()), j);
    }
}
