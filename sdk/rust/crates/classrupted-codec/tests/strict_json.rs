//! Strict JSON parser: one test per documented rule of
//! `packages/security/src/cryptography/primitives.ts` `parseStrictJson` (L217-439).
//! Every rejection is asserted with its exact `CodecError`, so each rule is individually covered
//! (the TS-differential corpus in `differential.rs` covers accept/reject parity at scale).
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use classrupted_codec::{
    canonicalize, parse_strict, parse_strict_bytes, BomPolicy, CanonOptions, CodecError, Object,
    ParseOptions, Value,
};

fn p(text: &str) -> Result<Value, CodecError> {
    parse_strict(text, &ParseOptions::default())
}

fn rejects(text: &str, want: CodecError) {
    assert_eq!(p(text), Err(want), "input {text:?}");
}

fn canon(text: &str) -> String {
    let v = p(text).unwrap_or_else(|e| panic!("{text:?} should parse: {e:?}"));
    canonicalize(&v, &CanonOptions::default()).unwrap()
}

// ---- accepted shapes ------------------------------------------------------------------------

#[test]
fn accepts_scalars_and_containers() {
    assert_eq!(p("null"), Ok(Value::Null));
    assert_eq!(p("true"), Ok(Value::Bool(true)));
    assert_eq!(p("false"), Ok(Value::Bool(false)));
    assert_eq!(p("1.5"), Ok(Value::Number(1.5)));
    assert_eq!(p("\"a\""), Ok(Value::String("a".into())));
    assert_eq!(p("[]"), Ok(Value::Array(vec![])));
    assert_eq!(p("{}"), Ok(Value::Object(Object::new())));
    assert_eq!(
        p(" \t\r\n[ 1 , 2 ]\n"),
        Ok(Value::Array(vec![Value::Number(1.0), Value::Number(2.0)]))
    );
}

#[test]
fn object_preserves_parse_order_and_allows_lookup() {
    let v = p(r#"{"b":1,"a":2}"#).unwrap();
    let o = v.as_object().unwrap();
    let keys: Vec<&str> = o.iter().map(|(k, _)| k.as_str()).collect();
    assert_eq!(keys, ["b", "a"]);
    assert_eq!(o.get("a"), Some(&Value::Number(2.0)));
    assert_eq!(o.get("zz"), None);
    assert!(o.contains_key("b"));
    assert_eq!(o.len(), 2);
}

#[test]
fn string_escapes_decode() {
    assert_eq!(
        p(r#""\"\\\/\b\f\n\r\t""#),
        Ok(Value::String("\"\\/\u{8}\u{c}\n\r\t".into()))
    );
    assert_eq!(
        p(r#""\u0041\u00e9\u20AC""#),
        Ok(Value::String("A\u{e9}\u{20ac}".into()))
    );
    assert_eq!(
        p(r#""\ud83d\ude00""#),
        Ok(Value::String("\u{1f600}".into()))
    );
    assert_eq!(p(r#""\u0000""#), Ok(Value::String("\0".into())));
    assert_eq!(p("\"\u{1f600}\""), Ok(Value::String("\u{1f600}".into())));
}

#[test]
fn proto_and_constructor_keys_are_ordinary_keys() {
    let v = p(r#"{"__proto__":1,"constructor":2}"#).unwrap();
    assert_eq!(
        v.as_object().unwrap().get("__proto__"),
        Some(&Value::Number(1.0))
    );
    assert_eq!(
        canon(r#"{"__proto__":1,"constructor":2}"#),
        r#"{"__proto__":1,"constructor":2}"#
    );
}

#[test]
fn numbers_follow_f64_semantics_like_javascript() {
    assert_eq!(p("-0"), Ok(Value::Number(-0.0)));
    assert_eq!(canon("-0"), "0");
    assert_eq!(
        p("1e-400"),
        Ok(Value::Number(0.0)),
        "underflow rounds to zero like Number()"
    );
    assert_eq!(
        canon("123456789012345678901234567890"),
        "1.2345678901234568e+29"
    );
    assert_eq!(
        canon("9007199254740993"),
        "9007199254740992",
        "beyond 2^53 collapses like JS"
    );
}

// ---- rejections: structure ------------------------------------------------------------------

#[test]
fn rejects_duplicate_keys_at_any_depth() {
    rejects(r#"{"a":1,"a":2}"#, CodecError::DuplicateKey);
    rejects(r#"{"o":{"a":1,"a":2}}"#, CodecError::DuplicateKey);
    rejects(r#"[{"a":1,"a":2}]"#, CodecError::DuplicateKey);
    rejects(r#"{"__proto__":1,"__proto__":2}"#, CodecError::DuplicateKey);
    rejects(r#"{"a":1,"\u0061":2}"#, CodecError::DuplicateKey);
    rejects(r#"{"b":1,"a":2,"b":3}"#, CodecError::DuplicateKey);
    // same key in sibling objects is fine
    assert!(p(r#"[{"a":1},{"a":2}]"#).is_ok());
    assert!(p(r#"{"a":{"a":1}}"#).is_ok());
}

#[test]
fn enforces_max_depth_on_container_nesting() {
    let ok = "[".repeat(32) + &"]".repeat(32);
    assert!(p(&ok).is_ok(), "depth 32 is allowed (default)");
    let deep = "[".repeat(33) + &"]".repeat(33);
    rejects(&deep, CodecError::DepthExceeded);
    rejects(&"[".repeat(33), CodecError::DepthExceeded); // depth check precedes unterminated check
    let objs = "{\"a\":".repeat(33) + "1" + &"}".repeat(33);
    rejects(&objs, CodecError::DepthExceeded);
    let o = ParseOptions {
        max_depth: 1,
        ..ParseOptions::default()
    };
    assert!(parse_strict("[]", &o).is_ok());
    assert!(
        parse_strict("1", &o).is_ok(),
        "scalars do not count as depth"
    );
    assert_eq!(parse_strict("[[]]", &o), Err(CodecError::DepthExceeded));
}

#[test]
fn deep_input_cannot_overflow_the_stack() {
    // 1,000,000 opening brackets: the parser is iterative and must fail with DepthExceeded.
    let evil = "[".repeat(1_000_000);
    assert_eq!(p(&evil), Err(CodecError::DepthExceeded));
    let o = ParseOptions {
        max_depth: classrupted_codec::ABSOLUTE_MAX_DEPTH,
        ..ParseOptions::default()
    };
    assert_eq!(parse_strict(&evil, &o), Err(CodecError::DepthExceeded));
    // maximum supported depth parses; Value drop must not overflow
    let n = classrupted_codec::ABSOLUTE_MAX_DEPTH;
    let at_cap = "[".repeat(n) + &"]".repeat(n);
    assert!(parse_strict(&at_cap, &o).is_ok());
}

#[test]
fn rejects_structural_errors() {
    rejects("", CodecError::UnexpectedEnd);
    rejects(" \n\t", CodecError::UnexpectedEnd);
    rejects("[1,]", CodecError::UnexpectedToken);
    rejects("[,1]", CodecError::UnexpectedToken);
    rejects("[1,,2]", CodecError::UnexpectedToken);
    rejects("{\"a\":1,}", CodecError::ExpectedString);
    rejects("{,}", CodecError::ExpectedString);
    rejects("{a:1}", CodecError::ExpectedString);
    rejects("{1:2}", CodecError::ExpectedString);
    rejects("{\"a\" 1}", CodecError::ExpectedColon);
    rejects("{\"a\"}", CodecError::ExpectedColon);
    rejects("{:}", CodecError::ExpectedString);
    rejects("{\"a\":}", CodecError::UnexpectedToken);
    rejects("[1 2]", CodecError::ExpectedCommaOrClose);
    rejects("{\"a\":1 \"b\":2}", CodecError::ExpectedCommaOrClose);
    rejects("[1}", CodecError::ExpectedCommaOrClose);
    rejects("{\"a\":1]", CodecError::ExpectedCommaOrClose);
    rejects("{\"a\":1", CodecError::UnterminatedObject);
    rejects("[1", CodecError::UnterminatedArray);
    rejects("[", CodecError::UnexpectedEnd);
    rejects("]", CodecError::UnexpectedToken);
    rejects("{\"a", CodecError::UnterminatedString);
}

#[test]
fn rejects_trailing_tokens() {
    rejects("{} {}", CodecError::TrailingCharacters);
    rejects("{}x", CodecError::TrailingCharacters);
    rejects("1 2", CodecError::TrailingCharacters);
    rejects("truee", CodecError::TrailingCharacters);
    rejects("nulll", CodecError::TrailingCharacters);
    rejects("1//x", CodecError::TrailingCharacters);
    rejects("1,", CodecError::TrailingCharacters);
}

#[test]
fn rejects_non_json_tokens() {
    for t in [
        "NaN",
        "Infinity",
        "-Infinity",
        "undefined",
        "TRUE",
        "Null",
        "'a'",
        "/*x*/1",
        "tru",
        "nul",
        "fals",
    ] {
        assert!(p(t).is_err(), "{t:?}");
    }
    assert_eq!(p("NaN"), Err(CodecError::UnexpectedToken));
    assert_eq!(p("-Infinity"), Err(CodecError::InvalidNumber));
}

#[test]
fn whitespace_is_exactly_space_tab_lf_cr() {
    for ws in [
        '\u{b}', '\u{c}', '\u{a0}', '\u{2028}', '\u{2029}', '\u{feff}', '\u{85}', '\u{1680}',
    ] {
        let s = format!("{ws}{{}}");
        assert_eq!(
            p(&s),
            Err(CodecError::UnexpectedToken),
            "leading U+{:04X}",
            ws as u32
        );
        let t = format!("{{}}{ws}");
        assert_eq!(
            p(&t),
            Err(CodecError::TrailingCharacters),
            "trailing U+{:04X}",
            ws as u32
        );
    }
}

// ---- rejections: numbers --------------------------------------------------------------------

#[test]
fn rejects_malformed_numbers() {
    rejects("01", CodecError::LeadingZero);
    rejects("-01", CodecError::LeadingZero);
    rejects("00", CodecError::LeadingZero);
    rejects("[012]", CodecError::LeadingZero);
    rejects("+1", CodecError::UnexpectedToken);
    rejects(".5", CodecError::UnexpectedToken);
    rejects("1.", CodecError::InvalidNumber);
    rejects("1.e5", CodecError::InvalidNumber);
    rejects("1e", CodecError::InvalidNumber);
    rejects("1e+", CodecError::InvalidNumber);
    rejects("1e-", CodecError::InvalidNumber);
    rejects("--1", CodecError::InvalidNumber);
    rejects("-", CodecError::InvalidNumber);
    rejects("-a", CodecError::InvalidNumber);
    rejects("0x10", CodecError::TrailingCharacters);
    rejects("1_000", CodecError::TrailingCharacters);
}

#[test]
fn rejects_non_finite_numbers() {
    rejects("1e400", CodecError::NonFiniteNumber);
    rejects("-1e400", CodecError::NonFiniteNumber);
    rejects(
        &format!("1{}", "0".repeat(400)),
        CodecError::NonFiniteNumber,
    );
    rejects("1e99999999999999999999", CodecError::NonFiniteNumber);
    assert!(p("1.7976931348623157e308").is_ok());
    rejects("1.7976931348623159e308", CodecError::NonFiniteNumber);
}

#[test]
fn reject_floats_option_matches_typescript() {
    let o = ParseOptions {
        reject_floats: true,
        ..ParseOptions::default()
    };
    let f = |t: &str| parse_strict(t, &o);
    assert_eq!(
        f("1.0"),
        Err(CodecError::FloatNotAllowed),
        "any fraction part is rejected, even .0"
    );
    assert_eq!(f("1.5"), Err(CodecError::FloatNotAllowed));
    assert_eq!(f("1e-1"), Err(CodecError::FloatNotAllowed));
    assert_eq!(f("1.0e1"), Err(CodecError::FloatNotAllowed));
    assert_eq!(f("{\"a\":[1,2.5]}"), Err(CodecError::FloatNotAllowed));
    assert_eq!(
        f("1e2"),
        Ok(Value::Number(100.0)),
        "integral exponent form is an integer"
    );
    assert_eq!(f("-0"), Ok(Value::Number(-0.0)));
    assert_eq!(f("1e300"), Ok(Value::Number(1e300)));
    assert!(parse_strict("1.0", &ParseOptions::default()).is_ok());
}

// ---- rejections: strings --------------------------------------------------------------------

#[test]
fn rejects_unescaped_control_characters() {
    for c in 0u8..0x20 {
        let s = format!("\"a{}b\"", c as char);
        assert_eq!(
            p(&s),
            Err(CodecError::UnescapedControlCharacter),
            "U+{c:04X}"
        );
    }
    assert!(p("\"a\u{7f}b\"").is_ok(), "DEL is allowed raw");
}

#[test]
fn rejects_invalid_escapes() {
    for t in [
        r#""\x41""#,
        r#""\'""#,
        r#""\a""#,
        r#""\U0041""#,
        r#""\0""#,
        r#""\ ""#,
    ] {
        assert_eq!(p(t), Err(CodecError::InvalidEscape), "{t}");
    }
    assert_eq!(p("\"abc\\"), Err(CodecError::UnterminatedString));
}

#[test]
fn rejects_malformed_unicode_escapes() {
    assert_eq!(p(r#""\u12""#), Err(CodecError::InvalidUnicodeEscape));
    assert_eq!(p("\"\\u12"), Err(CodecError::InvalidUnicodeEscape));
    assert_eq!(p(r#""\u12G4""#), Err(CodecError::InvalidUnicodeEscape));
    assert_eq!(p(r#""\u 123""#), Err(CodecError::InvalidUnicodeEscape));
    assert_eq!(p(r#""\u+123""#), Err(CodecError::InvalidUnicodeEscape));
}

#[test]
fn rejects_lone_surrogate_escapes() {
    for t in [
        r#""\ud800""#,
        r#""\udc00""#,
        r#""\ud800\u0041""#,
        r#""\ud800x""#,
        r#""\ud800\ud800""#,
        r#""\udc00\ud800""#,
        r#""\ud83d""#,
        r#""\udbff""#,
        r#""\udfff""#,
    ] {
        assert_eq!(p(t), Err(CodecError::LoneSurrogate), "{t}");
    }
    assert_eq!(p("\"\\ud800"), Err(CodecError::LoneSurrogate));
}

#[test]
fn rejects_unterminated_string() {
    assert_eq!(p("\"abc"), Err(CodecError::UnterminatedString));
    assert_eq!(p("\""), Err(CodecError::UnterminatedString));
}

// ---- bytes entry point: UTF-8, lone surrogates, BOM ---------------------------------------

#[test]
fn bytes_must_be_valid_utf8_so_raw_lone_surrogates_are_rejected() {
    let o = ParseOptions::default();
    // CESU-8 / WTF-8 encoded lone surrogates U+D800, U+DC00 inside a string
    assert_eq!(
        parse_strict_bytes(b"\"\xED\xA0\x80\"", &o),
        Err(CodecError::InvalidUtf8)
    );
    assert_eq!(
        parse_strict_bytes(b"\"\xED\xB0\x80\"", &o),
        Err(CodecError::InvalidUtf8)
    );
    // overlong, truncated, out-of-range, stray continuation
    for bad in [
        &b"\"\xC0\x80\""[..],
        b"\"\xE2\x82\"",
        b"\"\xF4\x90\x80\x80\"",
        b"\"\x80\"",
        b"\"\xFF\"",
    ] {
        assert_eq!(
            parse_strict_bytes(bad, &o),
            Err(CodecError::InvalidUtf8),
            "{bad:?}"
        );
    }
    // valid 4-byte sequence is fine
    assert_eq!(
        parse_strict_bytes("\"\u{1f600}\"".as_bytes(), &o),
        Ok(Value::String("\u{1f600}".into()))
    );
}

#[test]
fn bom_is_rejected_by_default_and_never_inside_text() {
    let doc = b"\xEF\xBB\xBF{}";
    assert_eq!(
        parse_strict_bytes(doc, &ParseOptions::default()),
        Err(CodecError::ByteOrderMark)
    );
    assert_eq!(
        parse_strict("\u{feff}{}", &ParseOptions::default()),
        Err(CodecError::UnexpectedToken)
    );
    // Explicit opt-in mirrors the TS envelope layer (TextDecoder strips exactly one BOM).
    let strip = ParseOptions {
        bom: BomPolicy::Strip,
        ..ParseOptions::default()
    };
    assert_eq!(
        parse_strict_bytes(doc, &strip),
        Ok(Value::Object(Object::new()))
    );
    let two = b"\xEF\xBB\xBF\xEF\xBB\xBF{}";
    assert_eq!(
        parse_strict_bytes(two, &strip),
        Err(CodecError::UnexpectedToken),
        "only one BOM is stripped"
    );
    assert_eq!(
        parse_strict_bytes(two, &ParseOptions::default()),
        Err(CodecError::ByteOrderMark)
    );
}

// ---- size limits and options ----------------------------------------------------------------

#[test]
fn raw_limit_counts_utf16_code_units_like_js_string_length() {
    let o = |m: usize| ParseOptions {
        max_raw_bytes: Some(m),
        ..ParseOptions::default()
    };
    assert!(parse_strict("[1,2,3]", &o(7)).is_ok());
    assert_eq!(
        parse_strict("[1,2,3]", &o(6)),
        Err(CodecError::RawInputTooLarge)
    );
    // "😀" is 6 UTF-8 bytes but 4 UTF-16 units including the quotes
    assert!(parse_strict("\"\u{1f600}\"", &o(4)).is_ok());
    assert_eq!(
        parse_strict("\"\u{1f600}\"", &o(3)),
        Err(CodecError::RawInputTooLarge)
    );
    // "€" is 5 UTF-8 bytes but 3 UTF-16 units
    assert!(parse_strict("\"\u{20ac}\"", &o(3)).is_ok());
}

// F1 (CRP-SER-003 / CRP-LIM-001 / KD-04): the BYTES entry point measures the raw limit in bytes,
// before UTF-8 decoding and before any O(n) scan; only the string entry point counts UTF-16 units.

fn raw(m: usize) -> ParseOptions {
    ParseOptions {
        max_raw_bytes: Some(m),
        ..ParseOptions::default()
    }
}

#[test]
fn bytes_path_counts_bytes_not_utf16_units() {
    // 3-byte characters: bytes (2 + 3n) exceed the limit while UTF-16 units (2 + n) do not.
    let n = 100;
    let text = format!("\"{}\"", "\u{20ac}".repeat(n));
    assert_eq!(text.len(), 2 + 3 * n);
    assert_eq!(text.encode_utf16().count(), 2 + n);
    let limit = 2 + 2 * n; // 202: units fit, bytes (302) do not
    assert!(
        parse_strict(&text, &raw(limit)).is_ok(),
        "string path counts UTF-16 units"
    );
    assert_eq!(
        parse_strict_bytes(text.as_bytes(), &raw(limit)),
        Err(CodecError::RawInputTooLarge),
        "bytes path counts bytes"
    );
    // the PoC shape: whitespace padding followed by 3-byte payload characters
    assert_eq!(
        parse_strict_bytes(
            format!("{}{text}", " ".repeat(50)).as_bytes(),
            &raw(limit + 50)
        ),
        Err(CodecError::RawInputTooLarge)
    );
}

#[test]
fn bytes_path_boundary_is_inclusive() {
    assert!(
        parse_strict_bytes(b"[1,2,3]", &raw(7)).is_ok(),
        "exactly the limit"
    );
    assert_eq!(
        parse_strict_bytes(b"[1,2,3]", &raw(6)),
        Err(CodecError::RawInputTooLarge),
        "one byte over"
    );
    // "€" is 5 UTF-8 bytes (3 units): the bytes path needs 5, the string path needs 3
    let euro = "\"\u{20ac}\"";
    assert!(parse_strict_bytes(euro.as_bytes(), &raw(5)).is_ok());
    assert_eq!(
        parse_strict_bytes(euro.as_bytes(), &raw(4)),
        Err(CodecError::RawInputTooLarge)
    );
    assert!(
        parse_strict(euro, &raw(3)).is_ok(),
        "KD-04 string path unchanged"
    );
    // "😀" is 6 bytes (4 units)
    let emoji = "\"\u{1f600}\"";
    assert!(parse_strict_bytes(emoji.as_bytes(), &raw(6)).is_ok());
    assert_eq!(
        parse_strict_bytes(emoji.as_bytes(), &raw(5)),
        Err(CodecError::RawInputTooLarge)
    );
    assert!(parse_strict(emoji, &raw(4)).is_ok());
    assert_eq!(
        parse_strict(emoji, &raw(3)),
        Err(CodecError::RawInputTooLarge)
    );
}

#[test]
fn bytes_path_checks_size_before_utf8_decoding() {
    // Oversize AND invalid UTF-8: the size verdict comes first (TS: `bytes.length > max` precedes
    // the fatal TextDecoder).
    let bad = [0xFFu8; 10];
    assert_eq!(
        parse_strict_bytes(&bad, &raw(5)),
        Err(CodecError::RawInputTooLarge)
    );
    // within the limit the decoder verdict is unchanged
    assert_eq!(
        parse_strict_bytes(&bad, &raw(10)),
        Err(CodecError::InvalidUtf8)
    );
    // an encoded lone surrogate (invalid UTF-8) past the limit is also a size error
    assert_eq!(
        parse_strict_bytes(b"\"\xED\xA0\x80\"", &raw(4)),
        Err(CodecError::RawInputTooLarge)
    );
}

#[test]
fn bytes_path_counts_the_bom_and_checks_size_before_it() {
    // TS measures `bytes.length` including a BOM, before the decoder strips it.
    let doc = b"\xEF\xBB\xBF[]"; // 5 bytes
    let strip = |m: usize| ParseOptions {
        bom: BomPolicy::Strip,
        ..raw(m)
    };
    assert_eq!(parse_strict_bytes(doc, &strip(5)), Ok(Value::Array(vec![])));
    assert_eq!(
        parse_strict_bytes(doc, &strip(4)),
        Err(CodecError::RawInputTooLarge)
    );
    // Reject policy: the size check still comes first (it is O(1) and precedes every scan)
    assert_eq!(
        parse_strict_bytes(doc, &raw(5)),
        Err(CodecError::ByteOrderMark)
    );
    assert_eq!(
        parse_strict_bytes(doc, &raw(4)),
        Err(CodecError::RawInputTooLarge)
    );
}

#[test]
fn bytes_path_uses_the_derived_raw_limit_and_validates_options_first() {
    // derived cap = max(2 * maxBytes, maxBytes + 4096), here 4196 bytes
    let o = ParseOptions {
        max_bytes: Some(100),
        ..ParseOptions::default()
    };
    let at_cap = format!("[{}]", " ".repeat(4194));
    assert!(parse_strict_bytes(at_cap.as_bytes(), &o).is_ok());
    let over = format!("[{}]", " ".repeat(4195));
    assert_eq!(
        parse_strict_bytes(over.as_bytes(), &o),
        Err(CodecError::RawInputTooLarge)
    );
    // an invalid option wins over every input verdict, on the bytes path too
    assert_eq!(
        parse_strict_bytes(&[0xFF; 4], &raw(0)),
        Err(CodecError::InvalidOption)
    );
}

#[test]
fn raw_limit_defaults_follow_max_bytes() {
    // derived cap = max(2 * maxBytes, maxBytes + 4096)
    let o = ParseOptions {
        max_bytes: Some(100),
        ..ParseOptions::default()
    };
    let at_cap = format!("[{}]", " ".repeat(4194)); // 4196 units == max(200, 4196)
    assert!(parse_strict(&at_cap, &o).is_ok());
    let over = format!("[{}]", " ".repeat(4195));
    assert_eq!(parse_strict(&over, &o), Err(CodecError::RawInputTooLarge));
    let big = ParseOptions {
        max_bytes: Some(6000),
        ..ParseOptions::default()
    };
    assert!(
        parse_strict(&format!("[{}]", " ".repeat(10000)), &big).is_ok(),
        "x2 branch"
    );
}

#[test]
fn default_raw_limit_is_16_mib() {
    let max = classrupted_types::limits::DEFAULT_MAX_RAW_JSON_BYTES;
    let ok = format!("\"{}\"", "a".repeat(max - 2));
    assert!(p(&ok).is_ok());
    let over = format!("\"{}\"", "a".repeat(max - 1));
    assert_eq!(p(&over), Err(CodecError::RawInputTooLarge));
}

#[test]
fn max_bytes_is_enforced_on_canonical_utf8_length() {
    let o = |m: usize| ParseOptions {
        max_bytes: Some(m),
        ..ParseOptions::default()
    };
    assert!(parse_strict("[1,2,3]", &o(7)).is_ok());
    assert_eq!(
        parse_strict("[1,2,3]", &o(5)),
        Err(CodecError::CanonicalTooLarge)
    );
    assert!(
        parse_strict("[ 1 , 2 , 3 ]", &o(7)).is_ok(),
        "whitespace is not canonical bytes"
    );
    assert_eq!(
        parse_strict("\"\\u0001\"", &o(7)),
        Err(CodecError::CanonicalTooLarge),
        "escape is 8 canonical bytes"
    );
    assert!(
        parse_strict("\"\\u20ac\"", &o(5)).is_ok(),
        "euro is 3 UTF-8 bytes + 2 quotes"
    );
    assert_eq!(
        parse_strict("\"\\u20ac\"", &o(4)),
        Err(CodecError::CanonicalTooLarge)
    );
    assert!(
        parse_strict("1e20", &o(21)).is_ok(),
        "1e20 expands to 21 canonical bytes"
    );
    assert_eq!(
        parse_strict("1e20", &o(20)),
        Err(CodecError::CanonicalTooLarge)
    );
}

#[test]
fn invalid_options_are_rejected() {
    let bad = [
        ParseOptions {
            max_depth: 0,
            ..ParseOptions::default()
        },
        ParseOptions {
            max_bytes: Some(0),
            ..ParseOptions::default()
        },
        ParseOptions {
            max_raw_bytes: Some(0),
            ..ParseOptions::default()
        },
        ParseOptions {
            max_depth: classrupted_codec::ABSOLUTE_MAX_DEPTH + 1,
            ..ParseOptions::default()
        },
    ];
    for o in bad {
        assert_eq!(
            parse_strict("[]", &o),
            Err(CodecError::InvalidOption),
            "{o:?}"
        );
    }
}

#[test]
fn envelope_options_use_protocol_limits() {
    let o = ParseOptions::from_limits(&classrupted_types::Limits::PROTOCOL_DEFAULT);
    assert_eq!(o.max_bytes, Some(262_144));
    assert_eq!(o.max_raw_bytes, Some(1_048_576));
    assert_eq!(o.max_depth, 32);
    assert_eq!(o.bom, BomPolicy::Reject);
    assert!(!o.reject_floats);
}

#[test]
fn error_strings_are_stable_and_distinct() {
    let all = CodecError::ALL;
    let mut seen = std::collections::BTreeSet::new();
    for e in all {
        assert!(seen.insert(e.as_str()), "duplicate {}", e.as_str());
        assert!(
            e.as_str()
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_'),
            "{}",
            e.as_str()
        );
        assert_eq!(std::format!("{e}"), e.as_str());
    }
}
