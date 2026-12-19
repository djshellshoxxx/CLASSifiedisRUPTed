//! Drift tests against `protocol/schemas/error-codes.json` (the single source of truth for codes, HTTP
//! status and retryability), mirroring `classrupted-core/tests/catalog.rs`: every error the cycle engine
//! can return is catalogued, with the TypeScript kind and message the reference throws and the common
//! code the Rust crate maps it to.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use classrupted_matching::cycle::MatchError;
use serde_json::Value as J;
use std::collections::BTreeSet;

const CATALOG: &str = include_str!("../../../../../protocol/schemas/error-codes.json");

fn catalog() -> J {
    serde_json::from_str(CATALOG).unwrap()
}

fn engine_entries(c: &J) -> Vec<&J> {
    c["matching"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["stage"] == "engine")
        .collect()
}

#[test]
fn the_engine_errors_are_exactly_the_catalogued_engine_codes() {
    let c = catalog();
    let want: BTreeSet<&str> = engine_entries(&c)
        .iter()
        .map(|e| e["code"].as_str().unwrap())
        .collect();
    let have: BTreeSet<&str> = MatchError::ALL.iter().map(|e| e.code()).collect();
    assert_eq!(have, want);
    assert_eq!(MatchError::ALL.len(), have.len(), "codes are unique");
}

#[test]
fn ts_kind_and_message_equal_the_catalogue() {
    let c = catalog();
    for error in MatchError::ALL {
        let entry = engine_entries(&c)
            .into_iter()
            .find(|e| e["code"] == error.code())
            .unwrap_or_else(|| panic!("{} is not in error-codes.json", error.code()));
        // `null` in the catalogue means "no TypeScript counterpart" (MUTINY_INTERNAL)
        let kind = error.ts_kind().map(|k| k.as_str());
        let message = error.ts_message();
        assert_eq!(entry["tsKind"].as_str(), kind, "{}: tsKind", error.code());
        assert_eq!(
            entry["tsMessage"].as_str(),
            message,
            "{}: tsMessage",
            error.code()
        );
    }
}

#[test]
fn common_code_status_and_retryability_agree_with_the_catalogue() {
    let c = catalog();
    let common = c["common"].as_array().unwrap();
    for error in MatchError::ALL {
        let entry = engine_entries(&c)
            .into_iter()
            .find(|e| e["code"] == error.code())
            .unwrap();
        let mapped = error.protocol_error_code();
        // Where the catalogue names the Rust common code (OD-18: MUTINY_GRAPH_TOO_LARGE is 422 in the
        // module spec but PAYLOAD_TOO_LARGE here) compare against that; otherwise against the parent.
        let expected_common = entry["rustCommonCode"]
            .as_str()
            .or_else(|| entry["parentCode"].as_str())
            .unwrap_or_else(|| panic!("{}: no parentCode and no rustCommonCode", error.code()));
        assert_eq!(mapped.as_str(), expected_common, "{}", error.code());
        let common_entry = common
            .iter()
            .find(|e| e["code"] == expected_common)
            .unwrap_or_else(|| panic!("{expected_common} is not a common code"));
        assert_eq!(
            u64::from(mapped.http_status()),
            common_entry["httpStatus"].as_u64().unwrap(),
            "{}: status of {expected_common}",
            error.code()
        );
        assert_eq!(
            mapped.retryable(),
            common_entry["retryable"],
            "{}",
            error.code()
        );
        // The engine code's own status: equal to the common code's, except the one catalogued divergence.
        let own = entry["httpStatus"].as_u64().unwrap();
        if entry["rustCommonCode"].is_null() {
            assert_eq!(
                own,
                u64::from(mapped.http_status()),
                "{}: catalogue status {own} vs {expected_common}",
                error.code()
            );
            assert_eq!(entry["retryable"], mapped.retryable(), "{}", error.code());
        } else {
            assert_eq!(error, &MatchError::GraphTooLarge, "only OD-18 diverges");
            assert_eq!(own, 422);
        }
    }
}
