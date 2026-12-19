//! Facade surface checks: every documented module is reachable and the feature matrix compiles.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use classrupted_sdk::codec::{canonicalize, parse_strict, CanonOptions, ParseOptions};
use classrupted_sdk::crypto::sha256_base64url;
use classrupted_sdk::types::{ErrorCode, Limits};

#[test]
fn codec_and_hash_roundtrip_through_facade() {
    let v = parse_strict(r#"{"b":1,"a":[true,null]}"#, &ParseOptions::default()).unwrap();
    let c = canonicalize(&v, &CanonOptions::default()).unwrap();
    assert_eq!(c, r#"{"a":[true,null],"b":1}"#);
    assert_eq!(sha256_base64url(c.as_bytes()).len(), 43);
}

#[test]
fn types_are_reexported() {
    assert_eq!(Limits::PROTOCOL_DEFAULT.max_envelope_bytes, 262_144);
    assert_eq!(classrupted_sdk::PROTOCOL_VERSION, 1);
    assert_eq!(ErrorCode::ValidationFailed.as_str(), "VALIDATION_FAILED");
}

#[cfg(feature = "ed25519")]
#[test]
fn hostile_envelope_bytes_fail_closed_with_protocol_code() {
    use classrupted_sdk::crypto::ed25519::Ed25519Verifier;
    use classrupted_sdk::envelope::{verify_envelope_bytes, VerifyOptions};
    let err =
        verify_envelope_bytes(b"\xff\xfe", &VerifyOptions::new(0), &Ed25519Verifier).unwrap_err();
    assert_eq!(
        err.code().as_str(),
        "FEDERATION_ENVELOPE_NOT_CANONICALIZABLE"
    );
}

#[cfg(feature = "matching")]
#[test]
fn matching_empty_graph_has_no_cycles() {
    use classrupted_sdk::matching::cycle::{
        discover_cycles, FixedClock, MatchLimits, MatchOptions,
    };
    let out = discover_cycles(
        &[],
        &MatchOptions::new(0),
        &MatchLimits::PROTOCOL_DEFAULT,
        &mut FixedClock(0.0),
    )
    .unwrap();
    assert!(out.suggestions.is_empty());
    assert_eq!(out.input_hash.len(), 43);
}

#[cfg(feature = "parser-api")]
#[test]
fn parser_api_is_traits_only() {
    assert_eq!(
        classrupted_sdk::parser_api::SYNTHETIC_MEDIA_TYPE,
        "application/x-classrupted-synthetic"
    );
}
