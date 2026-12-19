//! RFC 8785 canonicalization against the repository's golden fixture
//! (`protocol/test-vectors/federation/rfc8785.json`, a byte-for-byte copy of
//! `tests/fixtures/federation/rfc8785.json`) plus targeted rules.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use classrupted_codec::{
    canonicalize, canonicalize_bytes, cmp_utf16, number_to_string, parse_strict, CanonOptions,
    CodecError, Object, ParseOptions, Value,
};
use serde_json::Value as J;

const FIXTURE: &str = include_str!("../../../../../protocol/test-vectors/federation/rfc8785.json");

fn fixture() -> J {
    serde_json::from_str(FIXTURE).unwrap()
}

fn canon_text(text: &str) -> String {
    let v = parse_strict(text, &ParseOptions::default()).unwrap();
    canonicalize(&v, &CanonOptions::default()).unwrap()
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

#[test]
fn rfc8785_structure_vectors() {
    let f = fixture();
    let vectors = f["vectors"].as_array().unwrap();
    assert_eq!(vectors.len(), 2);
    for v in vectors {
        let name = v["name"].as_str().unwrap();
        let out = canon_text(v["inputJson"].as_str().unwrap());
        assert_eq!(out, v["expectedCanonical"].as_str().unwrap(), "{name}");
        let parsed =
            parse_strict(v["inputJson"].as_str().unwrap(), &ParseOptions::default()).unwrap();
        let bytes = canonicalize_bytes(&parsed, &CanonOptions::default()).unwrap();
        // expectedHex is only present on the first vector; otherwise the bytes are the UTF-8 of the text
        assert_eq!(
            bytes,
            v["expectedCanonical"].as_str().unwrap().as_bytes(),
            "{name} bytes"
        );
        if let Some(h) = v["expectedHex"].as_str() {
            assert_eq!(hex(&bytes), h, "{name} hex");
        }
    }
}

#[test]
fn rfc8785_number_samples() {
    let f = fixture();
    let samples = f["numberSamples"].as_array().unwrap();
    assert_eq!(samples.len(), 24);
    for s in samples {
        let bits = u64::from_str_radix(s["ieee754Hex"].as_str().unwrap(), 16).unwrap();
        let want = s["expected"].as_str().unwrap();
        let got = number_to_string(f64::from_bits(bits)).unwrap();
        assert_eq!(got, want, "bits {bits:016x}");
        // through the full pipeline too
        let c = canonicalize(
            &Value::Number(f64::from_bits(bits)),
            &CanonOptions::default(),
        )
        .unwrap();
        assert_eq!(c, want);
    }
}

#[test]
fn numbers_es6_formatting_boundaries() {
    let cases: [(f64, &str); 22] = [
        (0.0, "0"),
        (-0.0, "0"),
        (1.0, "1"),
        (-1.0, "-1"),
        (1e20, "100000000000000000000"),
        (1e21, "1e+21"),
        (-1e21, "-1e+21"),
        (123456789012345680000.0, "123456789012345680000"),
        (1e-6, "0.000001"),
        (1e-7, "1e-7"),
        (1.5e-7, "1.5e-7"),
        (0.000001234, "0.000001234"),
        (5e-324, "5e-324"),
        (f64::MAX, "1.7976931348623157e+308"),
        (f64::MIN_POSITIVE, "2.2250738585072014e-308"),
        (0.1 + 0.2, "0.30000000000000004"),
        (2f64.powi(53), "9007199254740992"),
        (2f64.powi(63), "9223372036854776000"),
        (1e23, "1e+23"),
        (1.5, "1.5"),
        (123.456, "123.456"),
        (4.35, "4.35"),
    ];
    for (x, want) in cases {
        assert_eq!(number_to_string(x).unwrap(), want, "{x:e}");
    }
}

#[test]
fn non_finite_numbers_are_errors() {
    for x in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        assert_eq!(number_to_string(x), Err(CodecError::NonFiniteNumber));
        assert_eq!(
            canonicalize(&Value::Number(x), &CanonOptions::default()),
            Err(CodecError::NonFiniteNumber)
        );
    }
}

#[test]
fn keys_sort_by_utf16_code_units_not_code_points() {
    // U+10000 (surrogates D800 DC00) sorts BEFORE U+FB33 and U+FFFF in UTF-16, but after in code points.
    let text = "{\"\u{ffff}\":1,\"\u{fb33}\":2,\"\u{10000}\":3,\"\u{e000}\":4,\"a\":5}";
    assert_eq!(
        canon_text(text),
        "{\"a\":5,\"\u{10000}\":3,\"\u{e000}\":4,\"\u{fb33}\":2,\"\u{ffff}\":1}"
    );
    assert_eq!(
        cmp_utf16("\u{10000}", "\u{ffff}"),
        core::cmp::Ordering::Less
    );
    assert_eq!(
        "\u{10000}".cmp("\u{ffff}"),
        core::cmp::Ordering::Greater,
        "UTF-8 byte order would be wrong"
    );
    assert_eq!(cmp_utf16("a", "ab"), core::cmp::Ordering::Less);
    assert_eq!(cmp_utf16("", "a"), core::cmp::Ordering::Less);
    assert_eq!(cmp_utf16("b", "a"), core::cmp::Ordering::Greater);
    assert_eq!(cmp_utf16("same", "same"), core::cmp::Ordering::Equal);
    // digits sort as strings, not numbers
    assert_eq!(
        canon_text(r#"{"10":1,"9":2,"1":3}"#),
        r#"{"1":3,"10":1,"9":2}"#
    );
    // empty key first, case-sensitive
    assert_eq!(canon_text(r#"{"b":1,"":2,"B":3}"#), r#"{"":2,"B":3,"b":1}"#);
}

#[test]
fn string_escaping_matches_json_stringify() {
    assert_eq!(
        canon_text("\"\\u0000\\u0001\\u001f\\u007f\\b\\f\\n\\r\\t\\\"\\\\\\/\""),
        "\"\\u0000\\u0001\\u001f\u{7f}\\b\\f\\n\\r\\t\\\"\\\\/\""
    );
    assert_eq!(
        canon_text("\"\u{2028}\u{2029}\u{feff}\""),
        "\"\u{2028}\u{2029}\u{feff}\"",
        "U+2028/2029/FEFF are emitted raw"
    );
    assert_eq!(canon_text("\"\\u000A\""), "\"\\n\"");
    assert_eq!(
        canon_text("\"\\u00e9\\ud83d\\ude00\""),
        "\"\u{e9}\u{1f600}\""
    );
}

#[test]
fn literals_and_containers() {
    assert_eq!(
        canon_text("[ null , true , false , [ ] , { } ]"),
        "[null,true,false,[],{}]"
    );
    assert_eq!(
        canon_text("{\"a\":{\"z\":1,\"b\":[2,1]}}"),
        "{\"a\":{\"b\":[2,1],\"z\":1}}"
    );
}

#[test]
fn canonical_output_is_utf8_bytes_of_the_string() {
    let v = Value::String("\u{20ac}".into());
    assert_eq!(
        canonicalize_bytes(&v, &CanonOptions::default()).unwrap(),
        b"\"\xe2\x82\xac\""
    );
}

#[test]
fn max_depth_and_float_policy_apply_to_programmatic_values() {
    let mut v = Value::Null;
    for _ in 0..33 {
        v = Value::Array(vec![v]);
    }
    assert_eq!(
        canonicalize(&v, &CanonOptions::default()),
        Err(CodecError::DepthExceeded)
    );
    let o = CanonOptions {
        max_depth: 33,
        ..CanonOptions::default()
    };
    assert!(canonicalize(&v, &o).is_ok());

    let f = Value::Array(vec![Value::Number(1.5)]);
    let strict = CanonOptions {
        reject_floats: true,
        ..CanonOptions::default()
    };
    assert_eq!(canonicalize(&f, &strict), Err(CodecError::FloatNotAllowed));
    assert!(canonicalize(&Value::Number(2.0), &strict).is_ok());
    assert!(canonicalize(&Value::Number(-0.0), &strict).is_ok());
    assert_eq!(
        canonicalize(&Value::Number(f64::NAN), &strict),
        Err(CodecError::NonFiniteNumber)
    );
}

#[test]
fn domain_errors_take_precedence_over_size_errors() {
    // TS validates the whole domain before measuring: NaN deep inside a huge value => domain error.
    let big = Value::Array(vec![
        Value::String("x".repeat(100)),
        Value::Number(f64::NAN),
    ]);
    let o = CanonOptions {
        max_bytes: Some(10),
        ..CanonOptions::default()
    };
    assert_eq!(canonicalize(&big, &o), Err(CodecError::NonFiniteNumber));
}

#[test]
fn max_bytes_bounds_the_canonical_output() {
    let v = Value::Array(vec![
        Value::Number(1.0),
        Value::Number(2.0),
        Value::Number(3.0),
    ]);
    let ok = CanonOptions {
        max_bytes: Some(7),
        ..CanonOptions::default()
    };
    assert_eq!(canonicalize(&v, &ok).unwrap(), "[1,2,3]");
    let tight = CanonOptions {
        max_bytes: Some(6),
        ..CanonOptions::default()
    };
    assert_eq!(canonicalize(&v, &tight), Err(CodecError::CanonicalTooLarge));
    assert_eq!(
        canonicalize_bytes(&v, &tight),
        Err(CodecError::CanonicalTooLarge)
    );
}

#[test]
fn invalid_canon_options() {
    let v = Value::Null;
    for o in [
        CanonOptions {
            max_depth: 0,
            ..CanonOptions::default()
        },
        CanonOptions {
            max_bytes: Some(0),
            ..CanonOptions::default()
        },
        CanonOptions {
            max_depth: classrupted_codec::ABSOLUTE_MAX_DEPTH + 1,
            ..CanonOptions::default()
        },
    ] {
        assert_eq!(canonicalize(&v, &o), Err(CodecError::InvalidOption));
    }
}

#[test]
fn duplicate_keys_in_programmatic_objects_are_rejected_at_construction() {
    let mut o = Object::new();
    assert_eq!(o.insert("a".into(), Value::Null), None);
    assert_eq!(
        o.insert("a".into(), Value::Bool(true)),
        Some(Value::Null),
        "insert replaces"
    );
    assert_eq!(o.len(), 1);
    let dup = Object::from_members(vec![("a".into(), Value::Null), ("a".into(), Value::Null)]);
    assert_eq!(dup, Err(CodecError::DuplicateKey));
    let ok =
        Object::from_members(vec![("b".into(), Value::Null), ("a".into(), Value::Null)]).unwrap();
    assert_eq!(
        canonicalize(&Value::Object(ok), &CanonOptions::default()).unwrap(),
        "{\"a\":null,\"b\":null}"
    );
}
