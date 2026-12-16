//! Differential harness for envelope SIGNING: `envelope-sign-differential.json` records what the
//! canonical TypeScript producer emits. Ed25519 is deterministic, so the Rust producer must emit
//! the identical bytes (compat), the documented diffs (portable) and the documented Rust verdict
//! for `non_reproducible` cases.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use classrupted_codec::{parse_strict, ParseOptions, Value};
use classrupted_core::{
    sign_envelope, verify_envelope, Envelope, EnvelopeDraft, EnvelopeError, Profile, SignOptions,
    VerifyOptions,
};
use classrupted_crypto::ed25519::{Ed25519Signer, Ed25519Verifier};
use classrupted_crypto::{sha256, SecretSeed};
use classrupted_types::Limits;
use serde_json::Value as J;

const VECTORS: &str =
    include_str!("../../../../../protocol/test-vectors/federation/envelope-sign-differential.json");

fn unhex(s: &str) -> Vec<u8> {
    (0..s.len() / 2)
        .map(|i| u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap())
        .collect()
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn to_value(j: &J) -> Value {
    parse_strict(&j.to_string(), &ParseOptions::default()).unwrap()
}

fn draft_of(case: &J) -> EnvelopeDraft {
    let d = &case["draft"];
    let payload = match d.get("payload_repeat") {
        Some(r) => Value::String(
            r["text"]
                .as_str()
                .unwrap()
                .repeat(r["times"].as_u64().unwrap() as usize),
        ),
        None => to_value(&d["payload"]),
    };
    let mut out = EnvelopeDraft::new(
        d["type"].as_str().unwrap(),
        d["author"].as_str().unwrap(),
        d["createdAt"].as_str().unwrap(),
        d["seq"].as_u64().unwrap(),
        payload,
    );
    if let Some(p) = d["prev"].as_str() {
        out = out.prev(p);
    }
    if let Some(ext) = d.get("ext") {
        let Value::Object(o) = to_value(ext) else {
            panic!("ext must be an object")
        };
        out = out.ext(o);
    }
    out
}

fn run(case: &J, profile: Profile) -> Result<Envelope, EnvelopeError> {
    let seed = SecretSeed::from_slice(&unhex(case["seed_hex"].as_str().unwrap())).unwrap();
    let signer = Ed25519Signer::from_seed(&seed);
    sign_envelope(
        &draft_of(case),
        &signer,
        case.get("signer_key").and_then(J::as_str),
        &SignOptions::new().profile(profile),
    )
}

fn matches(got: &Result<Envelope, EnvelopeError>, want: &J) -> Result<(), String> {
    let want_ok = want["ok"].as_bool().unwrap();
    match (got, want_ok) {
        (Ok(env), true) => {
            let text = env.to_canonical_json(&Limits::PROTOCOL_DEFAULT).unwrap();
            if let Some(c) = want.get("canonical") {
                if text != c.as_str().unwrap() {
                    return Err(format!("canonical differs:\n got {text}\nwant {c}"));
                }
            } else {
                let digest = hex(&sha256(text.as_bytes()));
                if text.len() as u64 != want["canonical_len"].as_u64().unwrap()
                    || digest != want["canonical_sha256"].as_str().unwrap()
                {
                    return Err(format!(
                        "large envelope differs: len {} sha {digest}",
                        text.len()
                    ));
                }
            }
            if env.cid() != want["cid"].as_str() || env.sig() != want["sig"].as_str() {
                return Err("cid or sig differs".into());
            }
            Ok(())
        }
        (Err(e), false) => {
            if e.code().as_str() != want["error_code"].as_str().unwrap() {
                return Err(format!("code {} want {}", e.code(), want["error_code"]));
            }
            let want_fields: Vec<(String, String)> = want
                .get("fields")
                .and_then(J::as_array)
                .map(|a| {
                    a.iter()
                        .map(|f| {
                            (
                                f["path"].as_str().unwrap().into(),
                                f["code"].as_str().unwrap().into(),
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
            if want_fields != have {
                return Err(format!("fields {have:?} want {want_fields:?}"));
            }
            Ok(())
        }
        (Ok(_), false) => Err(format!("signed, want {want}")),
        (Err(e), true) => Err(format!("refused {e}, want success")),
    }
}

fn doc() -> J {
    serde_json::from_str(VECTORS).unwrap()
}

#[test]
fn compat_signing_is_byte_identical_to_typescript() {
    let d = doc();
    let cases = d["cases"].as_array().unwrap();
    assert!(cases.len() >= 350, "{}", cases.len());
    let mut failures = Vec::new();
    for case in cases {
        let got = run(case, Profile::Compat);
        if let Err(why) = matches(&got, &case["expect"]) {
            failures.push(format!("{}: {why}", case["id"]));
        }
        // Everything TS signs must verify in compat from the wire.
        if let Ok(env) = &got {
            let wire = env.to_canonical_json(&Limits::PROTOCOL_DEFAULT).unwrap();
            let signer_ok = case["portable"].is_null();
            let v = classrupted_core::verify_envelope_bytes(
                wire.as_bytes(),
                &VerifyOptions::new(1_793_786_400_000).understood_ext(crit_names(case)),
                &Ed25519Verifier,
            );
            // A key/`signerKey` mismatch (KD-10) signs fine but must not verify.
            if signer_ok && v.is_err() {
                failures.push(format!(
                    "{}: signed envelope does not verify: {v:?}",
                    case["id"]
                ));
            }
            if !signer_ok {
                assert!(
                    v.is_err() || case["divergence"].to_string().contains("KD-07"),
                    "{}",
                    case["id"]
                );
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{} mismatches:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

fn crit_names(case: &J) -> Vec<String> {
    case["draft"]["ext"]["crit"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default()
}

#[test]
fn portable_signing_matches_documented_diffs() {
    let d = doc();
    let mut diffs = 0;
    let mut failures = Vec::new();
    for case in d["cases"].as_array().unwrap() {
        let want = case.get("portable").unwrap_or(&case["expect"]);
        if case.get("portable").is_some() {
            diffs += 1;
        }
        let got = run(case, Profile::Portable);
        if let Err(why) = matches(&got, want) {
            failures.push(format!("{}: {why}", case["id"]));
        }
        // What portable signs, portable verifies.
        if let Ok(env) = &got {
            verify_envelope(
                env,
                &VerifyOptions::new(1_793_786_400_000)
                    .profile(Profile::Portable)
                    .understood_ext(crit_names(case)),
                &Ed25519Verifier,
            )
            .unwrap_or_else(|e| {
                panic!(
                    "{} portable-signed but not portable-verifiable: {e}",
                    case["id"]
                )
            });
        }
    }
    assert!(diffs >= 15, "portable diffs {diffs}");
    assert!(
        failures.is_empty(),
        "{} mismatches:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

#[test]
fn non_reproducible_signing_cases_give_the_documented_rust_verdict() {
    let d = doc();
    let cases = d["non_reproducible"].as_array().unwrap();
    assert_eq!(cases.len(), 3);
    for case in cases {
        for profile in [Profile::Compat, Profile::Portable] {
            let got = run(case, profile);
            matches(&got, &case["rust"])
                .unwrap_or_else(|why| panic!("{} {profile:?}: {why}", case["id"]));
        }
    }
}
