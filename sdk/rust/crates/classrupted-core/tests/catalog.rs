//! Drift tests against `protocol/schemas/error-codes.json` (the single source of truth for codes,
//! reasons and field codes, CR-PROTO-0002 section 7).
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use classrupted_core::request::{RequestOutcome, RequestReason};
use classrupted_core::Reason;
use classrupted_types::{ErrorCode, FieldErrorCode};
use serde_json::Value as J;
use std::collections::BTreeSet;

const CATALOG: &str = include_str!("../../../../../protocol/schemas/error-codes.json");

fn catalog() -> J {
    serde_json::from_str(CATALOG).unwrap()
}

fn slugs(v: &J, key: &str) -> BTreeSet<String> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|e| e[key].as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn codec_reasons_match_the_catalogue() {
    let c = catalog();
    let want = slugs(&c["codecReasons"], "slug");
    let have: BTreeSet<String> = Reason::ALL.iter().map(|r| r.as_str().to_owned()).collect();
    assert_eq!(have, want);
    for e in c["codecReasons"].as_array().unwrap() {
        assert!(e["wireCode"].as_str().unwrap().contains("FED"), "{e}");
    }
}

#[test]
fn request_reasons_and_outcomes_match_the_catalogue() {
    let c = catalog();
    let want = slugs(&c["requestReasons"], "slug");
    let have: BTreeSet<String> = RequestReason::ALL
        .iter()
        .map(|r| r.as_str().to_owned())
        .collect();
    assert_eq!(have, want);
    for e in c["requestReasons"].as_array().unwrap() {
        let slug = e["slug"].as_str().unwrap();
        let reason = RequestReason::ALL
            .iter()
            .find(|r| r.as_str() == slug)
            .unwrap();
        let outcome = match e["outcome"].as_str().unwrap() {
            "invalid" => RequestOutcome::Invalid,
            "stale" => RequestOutcome::Stale,
            "replayed" => RequestOutcome::Replayed,
            other => panic!("outcome {other}"),
        };
        assert_eq!(reason.outcome(), outcome, "{slug}");
        assert_eq!(outcome.as_str(), e["outcome"].as_str().unwrap());
        assert_eq!(e["wireCode"], "FEDERATION_REQUEST_SIGNATURE_INVALID");
    }
}

#[test]
fn ext_field_codes_match_the_catalogue() {
    let c = catalog();
    let want = slugs(&c["extFieldCodes"], "code");
    let have: BTreeSet<String> = FieldErrorCode::ALL
        .iter()
        .map(|r| r.as_str().to_owned())
        .collect();
    assert_eq!(have, want);
}

#[test]
fn every_code_the_envelope_layer_returns_is_in_the_catalogue() {
    let c = catalog();
    let mut codes = BTreeSet::new();
    for section in ["common", "federation-signatures"] {
        codes.extend(slugs(&c[section], "code"));
    }
    for code in [
        ErrorCode::ValidationFailed,
        ErrorCode::UnsupportedSchemaVersion,
        ErrorCode::DependencyUnavailable,
        ErrorCode::Internal,
        ErrorCode::FedSignatureInvalid,
        ErrorCode::FederationRequestSignatureInvalid,
        ErrorCode::FederationCidMismatch,
        ErrorCode::FederationEnvelopeNotCanonicalizable,
        ErrorCode::FederationDidUnsupported,
    ] {
        assert!(codes.contains(code.as_str()), "{code}");
    }
}
