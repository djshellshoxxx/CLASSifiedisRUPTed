//! The vectors shared with the TypeScript implementation. A missing or empty file is a failure.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

mod support;

use classrupted_audit::{
    verify_evidence, verify_evidence_with_limits, verify_legacy, EvidenceLimits, EvidenceVerifier,
    FailureCode, TrustPolicy,
};
use serde_json::Value as J;
use std::collections::BTreeSet;
use std::path::Path;

const FILE: &str = "tests/vectors/audit-evidence-v1.json";

fn decode_base64(text: &str) -> Vec<u8> {
    let bytes = text.as_bytes();
    let (chunks, rem) = bytes.as_chunks::<4>();
    assert!(rem.is_empty(), "invalid base64 length");
    let mut out = Vec::with_capacity(chunks.len() * 3);
    let val = |b: u8| -> u8 {
        match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            other => panic!("invalid base64 byte: {other}"),
        }
    };
    for chunk in chunks {
        let a = val(chunk[0]);
        let b = val(chunk[1]);
        out.push((a << 2) | (b >> 4));
        if chunk[2] != b'=' {
            let c = val(chunk[2]);
            out.push((b << 4) | (c >> 2));
            if chunk[3] != b'=' {
                let d = val(chunk[3]);
                out.push((c << 6) | d);
            }
        } else {
            assert_eq!(chunk[3], b'=', "invalid base64 padding");
        }
    }
    out
}

fn parse_limits(case: &J) -> Option<EvidenceLimits> {
    let limits = case.get("limits")?.as_object()?;
    let mut out = EvidenceLimits::FORMAT_DEFAULT;
    if let Some(max_lines) = limits.get("maxLines") {
        out.max_lines = max_lines.as_u64().expect("limits.maxLines must be u64");
    }
    if let Some(max_line_bytes) = limits.get("maxLineBytes") {
        out.max_line_bytes = usize::try_from(
            max_line_bytes
                .as_u64()
                .expect("limits.maxLineBytes must be u64"),
        )
        .expect("limits.maxLineBytes fits usize");
    }
    Some(out)
}

#[test]
fn reports_match_the_shared_vectors_byte_for_byte() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join(FILE);
    let file = std::fs::read(&path).unwrap_or_else(|e| panic!("cannot read {FILE}: {e}"));
    let vectors: J = serde_json::from_slice(&file).unwrap();
    assert_eq!(vectors["format"], "classrup.audit_evidence_vectors/v1");
    let cases = vectors["cases"].as_array().unwrap();
    assert!(!cases.is_empty());

    let mut wrong = Vec::new();
    let mut covered_codes = BTreeSet::new();
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let policy = &vectors["policies"][case["policy"].as_str().unwrap()];
        let policy = TrustPolicy::parse(policy.to_string().as_bytes())
            .unwrap_or_else(|e| panic!("{name}: {e}"));
        let input = |key: &str| case[key].as_str().map(str::as_bytes);
        let report = match case["kind"].as_str() {
            Some("container") => {
                let owned: Vec<u8>;
                let bytes: &[u8] = if let Some(b64) = case.get("evidenceBase64").and_then(J::as_str)
                {
                    assert!(
                        case.get("evidence").is_none(),
                        "{name}: evidence and evidenceBase64 are mutually exclusive"
                    );
                    owned = decode_base64(b64);
                    &owned
                } else {
                    input("evidence").unwrap()
                };
                let (one_shot, limits) = match parse_limits(case) {
                    Some(limits) => (verify_evidence_with_limits(bytes, &policy, limits), limits),
                    None => (
                        verify_evidence(bytes, &policy),
                        EvidenceLimits::FORMAT_DEFAULT,
                    ),
                };
                // Streaming chunked verifier must match one-shot verification on every vector.
                let mut stream = EvidenceVerifier::with_limits(limits);
                for chunk in bytes.chunks(37) {
                    if stream.push(chunk).is_err() {
                        break;
                    }
                }
                assert_eq!(
                    stream.finish(&policy),
                    one_shot,
                    "{name}: streaming verifier disagrees with one-shot"
                );
                Ok(one_shot)
            }
            Some("legacy") => {
                verify_legacy(input("entries").unwrap(), input("checkpoints"), &policy)
            }
            kind => panic!("{name}: unknown kind {kind:?}"),
        };
        if let Ok(ref r) = report {
            if let Some(f) = r.failure {
                covered_codes.insert(f.code.as_str());
            }
        }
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
    let all_codes: BTreeSet<&str> = FailureCode::ALL.iter().map(|c| c.as_str()).collect();
    assert_eq!(
        covered_codes,
        all_codes,
        "shared vectors must cover all {} FailureCode variants",
        all_codes.len()
    );
}
