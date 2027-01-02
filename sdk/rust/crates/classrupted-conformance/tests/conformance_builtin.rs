//! The in-process SDK against every conformance suite, plus negative controls proving the suites
//! really inspect the adapter's answers.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use classrupted_conformance::{
    locate_vectors, run, Adapter, Answer, BuiltinAdapter, CallError, Context, Report, Request,
    RunSummary, Selection, VectorStore, SUITES,
};
use serde_json::json;
use std::path::PathBuf;

fn vectors_dir() -> PathBuf {
    locate_vectors(None).expect("protocol/test-vectors/manifest.json not found")
}

fn context(strict: bool) -> Context {
    let store = VectorStore::open(&vectors_dir(), true).expect("manifest");
    let mut ctx = Context::new(store);
    ctx.strict_annotations = strict;
    ctx
}

fn run_suite(id: &str, adapter: &mut dyn Adapter, strict: bool) -> RunSummary {
    let sel = Selection {
        suites: vec![id.to_owned()],
        profile: None,
    };
    run(&context(strict), adapter, &sel, "test").expect("run")
}

/// Cases each suite must attempt (a floor, so regenerated vectors may grow). A suite that
/// silently stops running cases fails here even though "0 failures" would otherwise pass.
const FLOORS: &[(&str, usize)] = &[
    ("codec-differential", 7264),
    ("rfc8785", 26),
    ("rfc8032", 24),
    ("ed25519-strict", 354),
    ("did-key", 427),
    ("ts-constants", 29),
    ("created-at-differential", 3387),
    ("envelope-golden", 3),
    ("envelope-golden-sign", 3),
    ("envelope-differential", 3195),
    ("envelope-sign-differential", 364),
    ("rfc9421", 8),
    ("rfc9421-differential", 2086),
    ("ts-constants-request", 2),
    ("mutiny-cycle-discovery", 806),
    ("blindmatch-local-matcher", 603),
    ("envelope-reasons", 56),
    ("chain-order", 47),
    ("did-key-strict", 118),
];

fn assert_suite_conforms(id: &str) {
    let summary = run_suite(id, &mut BuiltinAdapter, true);
    let floor = FLOORS.iter().find(|(s, _)| *s == id).expect("floor").1;
    assert!(!summary.reports.is_empty());
    for r in &summary.reports {
        assert!(r.ok(), "{}: {}", id, summary.to_text());
        assert_eq!(r.failed, 0, "{id}");
        assert_eq!(r.unsupported, 0, "{id}");
        assert!(r.aborted.is_none(), "{id}");
        assert!(
            r.total >= floor,
            "{id}: attempted {} < floor {floor}",
            r.total
        );
        assert_eq!(r.passed + r.skipped, r.total, "{id}");
    }
}

macro_rules! conformance_tests {
    ($($name:ident => $id:literal),+ $(,)?) => {
        $(#[test] fn $name() { assert_suite_conforms($id); })+
    };
}

conformance_tests! {
    codec_differential => "codec-differential",
    rfc8785 => "rfc8785",
    rfc8032 => "rfc8032",
    ed25519_strict => "ed25519-strict",
    did_key => "did-key",
    ts_constants => "ts-constants",
    created_at_differential => "created-at-differential",
    envelope_golden => "envelope-golden",
    envelope_golden_sign => "envelope-golden-sign",
    envelope_differential => "envelope-differential",
    envelope_sign_differential => "envelope-sign-differential",
    rfc9421_golden => "rfc9421",
    rfc9421_differential => "rfc9421-differential",
    ts_constants_request => "ts-constants-request",
    mutiny_cycle_discovery => "mutiny-cycle-discovery",
    blindmatch_local_matcher => "blindmatch-local-matcher",
    envelope_reasons_advisory => "envelope-reasons",
    chain_order_advisory => "chain-order",
    did_key_strict_advisory => "did-key-strict",
}

#[test]
fn every_suite_has_a_test_and_a_floor() {
    let ids: Vec<&str> = SUITES.iter().map(|s| s.id).collect();
    let floors: Vec<&str> = FLOORS.iter().map(|(s, _)| *s).collect();
    assert_eq!(
        ids, floors,
        "add the new suite to conformance_tests! and FLOORS"
    );
}

#[test]
fn every_class_names_existing_suites_and_every_suite_belongs_to_a_class() {
    use classrupted_conformance::suites::{class_suites, find_suite};
    let mut covered = std::collections::BTreeSet::new();
    for class in ["CC-1", "CC-2", "CC-3", "CC-4", "CC-5", "CC-6a", "CC-6b"] {
        for id in class_suites(class).expect(class) {
            assert!(find_suite(id).is_some(), "{class} names unknown suite {id}");
            covered.insert(*id);
        }
    }
    for def in SUITES.iter().filter(|d| !d.advisory) {
        assert!(
            covered.contains(def.id),
            "{} is in no conformance class",
            def.id
        );
    }
    // CC-6c has no vectors (model-checked); an unknown class is not silently empty
    assert!(class_suites("CC-6c").is_none());
    assert!(class_suites("CC-9").is_none());
    // CC-4 is a superset of CC-3 and a verifier-only claim needs no signing op
    let (cc3, cc4) = (class_suites("CC-3").unwrap(), class_suites("CC-4").unwrap());
    assert!(cc3.iter().all(|id| cc4.contains(id)));
    assert!(!cc3.contains(&"envelope-golden-sign") && !cc3.contains(&"envelope-sign-differential"));
}

/// R2S-10: the request-signature constants (`REQUEST_WINDOW_SEC`, `NONCE_TTL_SEC`,
/// `RELAY_REQUEST_TAG`, CRP-SIG-064) are CC-5 material (CRP-VER-001: CC-3 = envelope rules, CC-5 =
/// request rules), so they live in their own suite that CC-5 needs and CC-3/CC-4 do not.
#[test]
fn request_constants_are_a_cc5_suite_and_the_envelope_constants_stay_cc3() {
    use classrupted_conformance::suites::{class_suites, find_suite};
    assert_eq!(find_suite("ts-constants").unwrap().class, "CC-3");
    assert_eq!(find_suite("ts-constants-request").unwrap().class, "CC-5");
    assert_eq!(
        find_suite("ts-constants-request").unwrap().specs,
        ["CR-PROTO-0008"]
    );
    for class in ["CC-3", "CC-4"] {
        let ids = class_suites(class).unwrap();
        assert!(ids.contains(&"ts-constants"), "{class}");
        assert!(!ids.contains(&"ts-constants-request"), "{class}");
    }
    let cc5 = class_suites("CC-5").unwrap();
    assert!(cc5.contains(&"ts-constants-request"));
    assert!(!cc5.contains(&"ts-constants"));
}

/// Wraps the SDK and hides parts of the constants an adapter reports.
struct Without {
    limits: &'static [&'static str],
    strings: &'static [&'static str],
    code: Option<&'static str>,
}

impl Adapter for Without {
    fn call(&mut self, r: &Request) -> Result<Answer, CallError> {
        if r.op == "errors.describe" && r.input["code"].as_str() == self.code {
            return Ok(Answer::err("UNKNOWN_ERROR_CODE"));
        }
        let a = BuiltinAdapter.call(r)?;
        if r.op != "constants.get" {
            return Ok(a);
        }
        let Answer::Ok(mut v) = a else {
            return Ok(a);
        };
        for (section, names) in [("limits", self.limits), ("strings", self.strings)] {
            for n in names {
                v[section].as_object_mut().unwrap().remove(*n);
            }
        }
        Ok(Answer::Ok(v))
    }
}

#[test]
fn an_envelope_only_implementation_passes_the_cc3_constants_and_fails_the_cc5_ones() {
    let envelope_only = || Without {
        limits: &["REQUEST_WINDOW_SEC", "NONCE_TTL_SEC"],
        strings: &["RELAY_REQUEST_TAG"],
        code: Some("FEDERATION_REQUEST_SIGNATURE_INVALID"),
    };
    let cc3 = run_suite("ts-constants", &mut envelope_only(), true);
    assert!(cc3.ok(), "{}", cc3.to_text());
    let cc5 = run_suite("ts-constants-request", &mut envelope_only(), true);
    assert!(!cc5.ok() && cc5.reports.iter().all(|r| r.failed > 0));
}

#[test]
fn a_request_only_implementation_passes_the_cc5_constants_and_fails_the_cc3_ones() {
    let request_only = || Without {
        limits: &[
            "MAX_PROTOCOL_ENVELOPE_BYTES",
            "MAX_PROTOCOL_ENVELOPE_DEPTH",
            "MAX_EXT_BYTES",
            "MAX_CRIT_ITEMS",
            "MAX_PAYLOAD_BYTES",
        ],
        strings: &["ENVELOPE_FORMAT"],
        code: Some("FED_SIGNATURE_INVALID"),
    };
    let cc5 = run_suite("ts-constants-request", &mut request_only(), true);
    assert!(cc5.ok(), "{}", cc5.to_text());
    let cc3 = run_suite("ts-constants", &mut request_only(), true);
    assert!(!cc3.ok() && cc3.reports.iter().all(|r| r.failed > 0));
}

#[test]
fn manifest_verifies_every_vector_file() {
    let store = VectorStore::open(&vectors_dir(), true).unwrap();
    let n = store.verify_all().expect("every file matches the manifest");
    assert_eq!(n, 17);
    let manifest = store.manifest().unwrap();
    // every suite's files are in the manifest
    for def in SUITES {
        for f in def.files {
            assert!(
                manifest.entry(f).is_some(),
                "{} reads {f}, not in the manifest",
                def.id
            );
        }
    }
}

#[test]
fn did_key_strict_vectors_cross_check_legacy_decode_and_strict_verifier() {
    use classrupted_crypto::ed25519;
    use classrupted_crypto::{public_key_from_did, CryptoError, VerifyFailure};

    let store = VectorStore::open(&vectors_dir(), true).unwrap();
    let doc = store.load("crypto/did-key-strict.json").unwrap();
    assert_eq!(doc["synthetic"], true);
    let cases = doc["cases"].as_array().unwrap();
    assert!(cases.len() >= 59, "unexpectedly few cases: {}", cases.len());

    // Valid canonical reduced signature shape (R = base point B, S = 1) so verify_strict always
    // reaches and reports the public-key validation step (A) before R or equation checks.
    let valid_r =
        ed25519::public_key_from_seed(&classrupted_crypto::SecretSeed::from_bytes([0u8; 32]));
    let mut sig = [0u8; 64];
    sig[..32].copy_from_slice(valid_r.as_bytes());
    sig[32] = 1;

    let mut counts = std::collections::BTreeMap::<&str, usize>::new();
    for c in cases {
        let id = c["id"].as_str().unwrap();
        let cat = c["category"].as_str().unwrap();
        let did = c["did"].as_str().unwrap();
        let pk_hex = c["pk_hex"].as_str().unwrap();
        *counts.entry(cat).or_default() += 1;

        // Legacy decode (CRP-DID-002/003) accepts every vector and round-trips identically.
        let decoded =
            public_key_from_did(did).unwrap_or_else(|e| panic!("{id}: legacy decode failed: {e}"));
        let got_hex: String = decoded
            .as_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        assert_eq!(got_hex, pk_hex, "{id}: legacy pk mismatch");

        // Strict public-key validation inside verify_strict classifies every case identically.
        let res = ed25519::verify_strict(&sig, b"msg", decoded.as_bytes());
        match c["expect_strict"].as_str().unwrap() {
            "accept" => {
                assert_eq!(
                    res,
                    Err(CryptoError::VerificationFailed(
                        VerifyFailure::EquationMismatch
                    )),
                    "{id}: valid prime-order key should pass public-key validation"
                );
            }
            "reject" => {
                assert_eq!(c["strict_error_code"], "FEDERATION_DID_UNSUPPORTED", "{id}");
                let want_reason = match c["strict_reason"].as_str().unwrap() {
                    "small_order" => VerifyFailure::PublicKeySmallOrder,
                    "non_canonical" => VerifyFailure::PublicKeyNonCanonical,
                    "not_on_curve" => VerifyFailure::PublicKeyNotOnCurve,
                    "not_torsion_free" => VerifyFailure::PublicKeyNotTorsionFree,
                    other => panic!("{id}: unknown strict_reason {other}"),
                };
                assert_eq!(
                    res,
                    Err(CryptoError::VerificationFailed(want_reason)),
                    "{id}: strict key classification mismatch"
                );
            }
            other => panic!("{id}: unexpected expect_strict {other}"),
        }
    }
    assert_eq!(counts.get("small_order").copied(), Some(8));
    assert!(counts.get("non_canonical").copied().unwrap_or(0) >= 8);
    assert!(counts.get("not_torsion_free").copied().unwrap_or(0) >= 7);
    assert!(counts.get("valid").copied().unwrap_or(0) >= 8);
}

#[test]
fn tampered_vector_is_refused_before_any_case_runs() {
    let dir =
        PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("tampered-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    for rel in ["manifest.json", "federation/rfc8785.json"] {
        let to = dir.join(rel);
        std::fs::create_dir_all(to.parent().unwrap()).unwrap();
        std::fs::copy(vectors_dir().join(rel), &to).unwrap();
    }
    // the copy verifies ...
    let store = VectorStore::open(&dir, true).unwrap();
    assert!(store.read("federation/rfc8785.json").is_ok());
    // ... one flipped byte does not
    let path = dir.join("federation/rfc8785.json");
    let mut bytes = std::fs::read(&path).unwrap();
    let last = bytes.len() - 2;
    bytes[last] ^= 0x01;
    std::fs::write(&path, &bytes).unwrap();
    let err = store
        .read("federation/rfc8785.json")
        .unwrap_err()
        .to_string();
    assert!(err.contains("sha256"), "{err}");
    // a suite over the tampered store reports the refusal instead of a verdict
    let mut ctx = Context::new(store);
    ctx.strict_annotations = true;
    let sel = Selection {
        suites: vec!["rfc8785".into()],
        profile: None,
    };
    let summary = run(&ctx, &mut BuiltinAdapter, &sel, "test").unwrap();
    assert!(!summary.ok());
    assert!(summary.reports[0]
        .aborted
        .as_deref()
        .is_some_and(|m| m.contains("sha256")));
    // a file the manifest does not list is refused too
    std::fs::write(dir.join("federation/extra.json"), b"{}").unwrap();
    assert!(store_err(&dir, "federation/extra.json").contains("not listed"));
    let _ = std::fs::remove_dir_all(&dir);
}

fn store_err(dir: &std::path::Path, rel: &str) -> String {
    VectorStore::open(dir, true)
        .unwrap()
        .read(rel)
        .unwrap_err()
        .to_string()
}

#[test]
fn path_escapes_are_refused() {
    let store = VectorStore::open(&vectors_dir(), true).unwrap();
    for bad in [
        "../manifest.json",
        "/etc/passwd",
        "federation//rfc8785.json",
        "",
    ] {
        assert!(store.read(bad).is_err(), "{bad:?}");
    }
}

// ---- negative controls ---------------------------------------------------------------------

/// Answers every request with `f`, never consulting an implementation.
struct Constant(fn(&Request) -> Answer);

impl Adapter for Constant {
    fn call(&mut self, r: &Request) -> Result<Answer, CallError> {
        Ok(if r.op == "meta.hello" {
            Answer::ok(json!({ "adapter": "constant" }))
        } else {
            (self.0)(r)
        })
    }
}

fn failing_suites(f: fn(&Request) -> Answer) -> Vec<(String, Report)> {
    SUITES
        .iter()
        .filter(|d| !d.advisory)
        .flat_map(|d| run_suite(d.id, &mut Constant(f), true).reports)
        .map(|r| (r.suite.clone(), r))
        .collect()
}

#[test]
fn an_adapter_that_rejects_everything_fails_every_suite() {
    let reports = failing_suites(|_| Answer::err("REJECT_EVERYTHING"));
    assert!(!reports.is_empty());
    for (id, r) in &reports {
        assert!(
            !r.ok() && r.failed > 0,
            "{id} [{:?}] passed against an adapter that rejects all",
            r.profile
        );
    }
}

#[test]
fn an_adapter_that_accepts_everything_fails_every_suite() {
    let reports = failing_suites(|_| Answer::ok(json!({})));
    assert!(!reports.is_empty());
    for (id, r) in &reports {
        assert!(
            !r.ok() && r.failed > 0,
            "{id} [{:?}] passed against an adapter that accepts all",
            r.profile
        );
    }
}

/// Delegates to the SDK but turns every n-th answer into its opposite (ok becomes an error, an
/// error becomes success): a single wrong answer must be enough to fail a suite.
struct Flaky {
    inner: BuiltinAdapter,
    calls: u64,
    every: u64,
}

impl Adapter for Flaky {
    fn call(&mut self, r: &Request) -> Result<Answer, CallError> {
        let a = self.inner.call(r)?;
        if r.op == "meta.hello" {
            return Ok(a);
        }
        self.calls += 1;
        if self.calls < self.every {
            return Ok(a);
        }
        self.calls = 0;
        Ok(match a {
            Answer::Ok(_) => Answer::err("FLIPPED"),
            Answer::Err(_) => Answer::ok(json!({})),
        })
    }
}

#[test]
fn one_wrong_answer_in_ten_fails_the_suite() {
    for id in [
        "did-key",
        "ed25519-strict",
        "rfc8785",
        "blindmatch-local-matcher",
        "rfc9421-differential",
    ] {
        let mut flaky = Flaky {
            inner: BuiltinAdapter,
            calls: 0,
            every: 10,
        };
        let s = run_suite(id, &mut flaky, true);
        assert!(
            !s.ok(),
            "{id}: wrong answers went unnoticed\n{}",
            s.to_text()
        );
        assert!(s.reports.iter().all(|r| r.failed > 0), "{id}");
    }
}

#[test]
fn unknown_suite_is_an_error_not_a_pass() {
    let sel = Selection {
        suites: vec!["no-such-suite".into()],
        profile: None,
    };
    assert!(run(&context(true), &mut BuiltinAdapter, &sel, "test").is_err());
}
