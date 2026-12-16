//! Differential harness: the committed vectors under `protocol/test-vectors/federation/` were
//! produced by driving the canonical TypeScript verifier headlessly
//! (`protocol/tools/vectorgen/federation/`). The Rust verifier must reproduce every
//! (verdict, error_code[, ext field code]) pair in `compat` policy, the documented diffs in
//! `portable` policy, and the stated Rust verdict for each `non_reproducible` case.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use classrupted_core::created_at;
use classrupted_core::{
    verify_envelope_bytes, verify_envelope_text, EnvelopeError, Profile, VerifiedEnvelope,
    VerifyOptions,
};
use classrupted_crypto::ed25519::Ed25519Verifier;
use serde_json::Value as J;

const ENVELOPE: &str =
    include_str!("../../../../../protocol/test-vectors/federation/envelope-differential.json");
const CREATED_AT: &str =
    include_str!("../../../../../protocol/test-vectors/federation/created-at-differential.json");

fn unhex(s: &str) -> Vec<u8> {
    assert_eq!(s.len() % 2, 0);
    (0..s.len() / 2)
        .map(|i| u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap())
        .collect()
}

/// The raw input of a case; `Err(text)` is the text form (TS string entry), `Ok(bytes)` the byte form.
fn input_of(case: &J) -> Result<Vec<u8>, String> {
    if let Some(h) = case.get("bytes_hex") {
        return Ok(unhex(h.as_str().unwrap()));
    }
    if let Some(t) = case.get("envelope_json") {
        return Err(t.as_str().unwrap().to_owned());
    }
    let mut out = String::new();
    for part in case["envelope_parts"].as_array().unwrap() {
        if let Some(t) = part.get("text") {
            out.push_str(t.as_str().unwrap());
        } else {
            let unit = part["repeat"].as_str().unwrap();
            let times = part["times"].as_u64().unwrap() as usize;
            out.push_str(&unit.repeat(times));
        }
    }
    Err(out)
}

fn options_of(case: &J, profile: Profile) -> VerifyOptions {
    let understood: Vec<String> = case["options"]["understood_ext"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_owned())
        .collect();
    VerifyOptions::new(case["now"].as_i64().unwrap())
        .profile(profile)
        .understood_ext(understood)
}

fn run(case: &J, profile: Profile) -> Result<VerifiedEnvelope, EnvelopeError> {
    let opts = options_of(case, profile);
    match input_of(case) {
        Ok(bytes) => verify_envelope_bytes(&bytes, &opts, &Ed25519Verifier),
        Err(text) => verify_envelope_text(&text, &opts, &Ed25519Verifier),
    }
}

fn describe(got: &Result<VerifiedEnvelope, EnvelopeError>) -> String {
    match got {
        Ok(v) => format!(
            "OK cid={} author={} signer={}",
            v.cid, v.author, v.signer_key
        ),
        Err(e) => format!(
            "ERR {} step={:?} reason={:?} fields={:?}",
            e.code(),
            e.step(),
            e.reason(),
            e.fields()
        ),
    }
}

/// `true` if `got` is exactly the verdict `expect` describes.
fn matches(got: &Result<VerifiedEnvelope, EnvelopeError>, expect: &J) -> bool {
    match (got, expect["ok"].as_bool().unwrap()) {
        (Ok(v), true) => {
            v.cid == expect["cid"].as_str().unwrap()
                && v.author == expect["author"].as_str().unwrap()
                && v.signer_key == expect["signer_key"].as_str().unwrap()
        }
        (Err(e), false) => {
            if e.code().as_str() != expect["error_code"].as_str().unwrap() {
                return false;
            }
            let want: Vec<(String, String)> = expect
                .get("fields")
                .and_then(J::as_array)
                .map(|a| {
                    a.iter()
                        .map(|f| {
                            (
                                f["path"].as_str().unwrap().to_owned(),
                                f["code"].as_str().unwrap().to_owned(),
                            )
                        })
                        .collect()
                })
                .unwrap_or_default();
            let have: Vec<(String, String)> = e
                .fields()
                .iter()
                .map(|f| (f.path.to_owned(), f.code.as_str().to_owned()))
                .collect();
            want == have
        }
        _ => false,
    }
}

fn doc(text: &str) -> J {
    serde_json::from_str(text).unwrap()
}

#[test]
fn compat_reproduces_every_typescript_verdict() {
    let d = doc(ENVELOPE);
    let cases = d["cases"].as_array().unwrap();
    assert!(cases.len() >= 2900, "vector count {}", cases.len());
    let mut failures = Vec::new();
    for case in cases {
        let got = run(case, Profile::Compat);
        if !matches(&got, &case["expect"]) {
            failures.push(format!(
                "{}: want {} got {}",
                case["id"].as_str().unwrap(),
                case["expect"],
                describe(&got)
            ));
        }
    }
    assert!(
        failures.is_empty(),
        "{} compat mismatches:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

#[test]
fn portable_reproduces_documented_diffs() {
    let d = doc(ENVELOPE);
    let mut failures = Vec::new();
    let mut diffs = 0;
    for case in d["cases"].as_array().unwrap() {
        let want = case.get("portable").unwrap_or(&case["expect"]);
        if case.get("portable").is_some() {
            diffs += 1;
        }
        let got = run(case, Profile::Portable);
        if !matches(&got, want) {
            failures.push(format!(
                "{}: want {} got {}",
                case["id"].as_str().unwrap(),
                want,
                describe(&got)
            ));
        }
    }
    assert!(diffs > 100, "portable diffs {diffs}");
    assert!(
        failures.is_empty(),
        "{} portable mismatches:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

#[test]
fn non_reproducible_cases_give_the_documented_rust_verdict_in_both_policies() {
    let d = doc(ENVELOPE);
    let cases = d["non_reproducible"].as_array().unwrap();
    assert!(!cases.is_empty());
    let mut failures = Vec::new();
    for case in cases {
        for profile in [Profile::Compat, Profile::Portable] {
            let got = run(case, profile);
            if !matches(&got, &case["rust"]) {
                failures.push(format!(
                    "{} {:?}: want {} got {}",
                    case["id"].as_str().unwrap(),
                    profile,
                    case["rust"],
                    describe(&got)
                ));
            }
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

/// Reasons where the vectors carry the specification's slug but the Phase-1 codec reports a
/// coarser one (it has no position, so `.5`/`NaN` and a lone `{` at end of input are all
/// "unexpected token"). `(case id, spec slug, slug Rust reports)`. If the codec is ever made
/// precise this test fails and the entry must be deleted.
const KNOWN_REASON_GAPS: &[(&str, &str, &str)] = &[
    ("payload-number-dot5", "number_grammar", "unexpected_token"),
    ("payload-number-nan", "number_grammar", "unexpected_token"),
    (
        "bytes-bom-before-invalid",
        "unexpected_eof",
        "unexpected_token",
    ),
];

#[test]
fn proposed_reason_slugs_are_reported_for_wire_errors() {
    let d = doc(ENVELOPE);
    let mut checked = 0;
    let mut gaps_seen = 0;
    let mut failures = Vec::new();
    for case in d["cases"].as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        for profile in [Profile::Compat, Profile::Portable] {
            let (expect, want) = if profile == Profile::Portable {
                (
                    case.get("portable").unwrap_or(&case["expect"]),
                    case.get("proposed_reason_portable")
                        .or_else(|| case.get("proposed_reason")),
                )
            } else {
                (&case["expect"], case.get("proposed_reason"))
            };
            let Some(want) = want.and_then(J::as_str) else {
                continue;
            };
            if expect["ok"].as_bool().unwrap() {
                continue;
            }
            checked += 1;
            let got = run(case, profile);
            let have = got
                .as_ref()
                .err()
                .and_then(|e| e.reason())
                .map(|r| r.as_str());
            let gap = KNOWN_REASON_GAPS
                .iter()
                .find(|(gid, spec, _)| *gid == id && *spec == want)
                .map(|(_, _, rust)| *rust);
            let want_rust = gap.unwrap_or(want);
            if gap.is_some() {
                gaps_seen += 1;
            }
            if have != Some(want_rust) {
                failures.push(format!(
                    "{id} {profile:?}: want reason {want_rust} (spec {want}) got {}",
                    describe(&got)
                ));
            }
        }
    }
    assert!(checked > 50, "checked {checked}");
    assert!(gaps_seen >= KNOWN_REASON_GAPS.len(), "stale gap entries");
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[test]
fn created_at_models_match_vectors() {
    let d = doc(CREATED_AT);
    let cases = d["cases"].as_array().unwrap();
    assert!(cases.len() >= 3000);
    let mut failures = Vec::new();
    for case in cases {
        let s = case["created_at"].as_str().unwrap();
        let compat = created_at::parse_compat(s).is_some();
        let portable = created_at::parse_portable(s).is_some();
        if compat != case["compat"].as_bool().unwrap()
            || portable != case["portable"].as_bool().unwrap()
        {
            failures.push(format!(
                "{} {:?}: compat {compat} (want {}) portable {portable} (want {})",
                case["id"].as_str().unwrap(),
                s,
                case["compat"],
                case["portable"]
            ));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}
