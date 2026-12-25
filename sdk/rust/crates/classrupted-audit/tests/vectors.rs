//! The vectors shared with the TypeScript implementation. A missing or empty file is a failure.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

mod support;

use classrupted_audit::{verify_evidence, verify_legacy, TrustPolicy};
use serde_json::Value as J;
use std::path::Path;

const FILE: &str = "tests/vectors/audit-evidence-v1.json";

#[test]
fn reports_match_the_shared_vectors_byte_for_byte() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join(FILE);
    let file = std::fs::read(&path).unwrap_or_else(|e| panic!("cannot read {FILE}: {e}"));
    let vectors: J = serde_json::from_slice(&file).unwrap();
    assert_eq!(vectors["format"], "classrup.audit_evidence_vectors/v1");
    let cases = vectors["cases"].as_array().unwrap();
    assert!(!cases.is_empty());

    let mut wrong = Vec::new();
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let policy = &vectors["policies"][case["policy"].as_str().unwrap()];
        let policy = TrustPolicy::parse(policy.to_string().as_bytes())
            .unwrap_or_else(|e| panic!("{name}: {e}"));
        let input = |key: &str| case[key].as_str().map(str::as_bytes);
        let report = match case["kind"].as_str() {
            Some("container") => Ok(verify_evidence(input("evidence").unwrap(), &policy)),
            Some("legacy") => {
                verify_legacy(input("entries").unwrap(), input("checkpoints"), &policy)
            }
            kind => panic!("{name}: unknown kind {kind:?}"),
        };
        let actual = report.map_or_else(
            |e| format!("input error: {e}"),
            |r| r.to_canonical_json().unwrap(),
        );
        let expected = support::jcs(&case["expect"]);
        if actual != expected {
            wrong.push(format!(
                "{name}\n  expected {expected}\n  actual   {actual}"
            ));
        }
    }
    assert!(
        wrong.is_empty(),
        "{} of {} cases differ:\n{}",
        wrong.len(),
        cases.len(),
        wrong.join("\n")
    );
}
