//! RFC 9421 request signatures: the committed golden fixture and the TS-recorded differential
//! vectors (`protocol/test-vectors/federation/rfc9421*.json`).
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

mod support;

use classrupted_core::request::{
    build_signature_base, compute_content_digest, sign_request, verify_content_digest,
    verify_request, KeyKind, Request, RequestError, RequestProfile, ResolvedKey,
    SignRequestOptions, VerifyRequestOptions,
};
use classrupted_crypto::ed25519::{Ed25519Signer, Ed25519Verifier};
use classrupted_crypto::{PublicKey, SecretSeed};
use serde_json::Value as J;
use support::{MemNonceStore, TableResolver};

const DIFF: &str =
    include_str!("../../../../../protocol/test-vectors/federation/rfc9421-differential.json");

fn unhex(s: &str) -> Vec<u8> {
    (0..s.len() / 2)
        .map(|i| u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap())
        .collect()
}

/// An owned request, built the way the TS oracle received it: headers as a `Record`, where a
/// repeated *identical* spelling overwrites (duplicates differing in case stay separate).
struct OwnedRequest {
    method: String,
    target_uri: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl OwnedRequest {
    fn from_json(r: &J) -> Self {
        let mut headers: Vec<(String, String)> = Vec::new();
        for pair in r["headers"].as_array().unwrap() {
            let (k, v) = (pair[0].as_str().unwrap(), pair[1].as_str().unwrap());
            match headers.iter_mut().find(|(hk, _)| hk == k) {
                Some(slot) => slot.1 = v.to_owned(),
                None => headers.push((k.to_owned(), v.to_owned())),
            }
        }
        let body = match (r.get("body_hex"), r.get("body")) {
            (Some(h), _) => unhex(h.as_str().unwrap()),
            (None, Some(b)) => b.as_str().unwrap().as_bytes().to_vec(),
            (None, None) => Vec::new(),
        };
        Self {
            method: r["method"].as_str().unwrap().to_owned(),
            target_uri: r["target_uri"].as_str().unwrap().to_owned(),
            headers,
            body,
        }
    }

    fn with<T>(&self, f: impl FnOnce(&Request<'_>) -> T) -> T {
        let refs: Vec<(&str, &str)> = self
            .headers
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        let req = Request::new(&self.method, &self.target_uri)
            .headers(&refs)
            .body(&self.body);
        f(&req)
    }
}

fn doc() -> J {
    serde_json::from_str(DIFF).unwrap()
}

fn digest_body(c: &J) -> Vec<u8> {
    match (c.get("body_hex"), c.get("body")) {
        (Some(h), _) => unhex(h.as_str().unwrap()),
        (None, Some(b)) => b.as_str().unwrap().as_bytes().to_vec(),
        _ => Vec::new(),
    }
}

/// The Rust verdict for a case whose target URI is outside the supported subset (KD-14): the
/// canonical implementation proceeds with the WHATWG-normalized URL, Rust fails closed at the
/// signature-base step. Only outcomes that come *after* base construction change.
fn failclosed(expect: &J) -> J {
    let reason = expect.get("reason").and_then(J::as_str);
    let after_base =
        expect["ok"].as_bool().unwrap() || matches!(reason, Some("bad_signature" | "replay"));
    if after_base {
        serde_json::json!({"ok": false, "outcome": "invalid"})
    } else {
        expect.clone()
    }
}

fn check_verdict(
    got: &Result<classrupted_core::request::VerifiedRequest, RequestError>,
    want: &J,
) -> Result<(), String> {
    let want_ok = want["ok"].as_bool().unwrap();
    match got {
        Ok(v) => {
            if !want_ok {
                return Err(format!("accepted, want failure {want}"));
            }
            if v.keyid != want["keyid"].as_str().unwrap()
                || v.kind.as_str() != want["kind"].as_str().unwrap()
                || v.tag.as_deref() != want.get("tag").and_then(J::as_str)
            {
                return Err(format!("accepted as {v:?}, want {want}"));
            }
            Ok(())
        }
        Err(e) => {
            if want_ok {
                return Err(format!("rejected {e}, want {want}"));
            }
            let want_reason = want.get("reason").and_then(J::as_str);
            let have_reason = e.reason().map(|r| r.as_str());
            if want_reason != have_reason
                || e.outcome().as_str() != want["outcome"].as_str().unwrap()
                || e.code().as_str() != "FEDERATION_REQUEST_SIGNATURE_INVALID"
            {
                return Err(format!(
                    "rejected {e} / {}, want {want}",
                    e.outcome().as_str()
                ));
            }
            Ok(())
        }
    }
}

#[test]
fn content_digest_vectors() {
    let d = doc();
    let mut n = 0;
    for c in d["cases"].as_array().unwrap() {
        match c["kind"].as_str().unwrap() {
            "content_digest" => {
                n += 1;
                assert_eq!(
                    compute_content_digest(&digest_body(c)),
                    c["expect"].as_str().unwrap(),
                    "{}",
                    c["id"]
                );
            }
            "verify_digest" => {
                n += 1;
                assert_eq!(
                    verify_content_digest(c["header"].as_str().unwrap(), &digest_body(c)),
                    c["expect"].as_bool().unwrap(),
                    "{}",
                    c["id"]
                );
            }
            _ => {}
        }
    }
    assert!(n >= 200, "digest cases {n}");
}

#[test]
fn signature_base_vectors() {
    let d = doc();
    let mut failures = Vec::new();
    let mut n = 0;
    for c in d["cases"].as_array().unwrap() {
        if c["kind"] != "signature_base" {
            continue;
        }
        n += 1;
        let r = OwnedRequest::from_json(&serde_json::json!({
            "method": c["method"], "target_uri": c["target_uri"], "headers": c["headers"]
        }));
        let covered: Vec<&str> = c["covered"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        let got =
            r.with(|req| build_signature_base(req, &covered, c["params_tail"].as_str().unwrap()));
        let want = if c.get("uri_failclosed").and_then(J::as_bool) == Some(true) {
            serde_json::json!({"ok": false})
        } else {
            c["expect"].clone()
        };
        let good = match (&got, want["ok"].as_bool().unwrap()) {
            (Ok(b), true) => b == want["base"].as_str().unwrap(),
            (Err(e), false) => {
                e.code().as_str() == "FEDERATION_REQUEST_SIGNATURE_INVALID" && e.reason().is_none()
            }
            _ => false,
        };
        if !good {
            failures.push(format!("{}: want {} got {:?}", c["id"], want, got));
        }
    }
    assert!(n >= 70, "base cases {n}");
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[test]
fn sign_vectors() {
    let d = doc();
    let mut failures = Vec::new();
    let mut n = 0;
    for c in d["cases"].as_array().unwrap() {
        if c["kind"] != "sign" {
            continue;
        }
        n += 1;
        let seed = SecretSeed::from_slice(&unhex(c["seed_hex"].as_str().unwrap())).unwrap();
        let signer = Ed25519Signer::from_seed(&seed);
        let r = OwnedRequest::from_json(&c["request"]);
        let mut opts = SignRequestOptions::new();
        let mut representable = true;
        if let Some(p) = c["options"].get("profile").and_then(J::as_str) {
            opts = opts.profile(if p == "relay" {
                RequestProfile::Relay
            } else {
                RequestProfile::Device
            });
        }
        if let Some(e) = c["options"].get("expires_in_sec") {
            match e.as_u64() {
                Some(v) => opts = opts.expires_in_sec(v),
                // Negative, fractional or NaN lifetimes cannot be written in the Rust types.
                None => representable = false,
            }
        }
        let now_ms = match &c["now_ms"] {
            J::Null => {
                representable = false;
                0
            }
            v => v.as_f64().unwrap().floor() as i64,
        };
        let got = if representable {
            r.with(|req| {
                sign_request(
                    req,
                    &signer,
                    c["keyid"].as_str().unwrap(),
                    c["nonce"].as_str().unwrap(),
                    now_ms,
                    &opts,
                )
            })
            .map(Some)
        } else {
            Ok(None)
        };
        let expect = &c["expect"];
        let want_ok = expect["ok"].as_bool().unwrap()
            && c.get("uri_failclosed").and_then(J::as_bool) != Some(true);
        let good = match (got, want_ok) {
            (Ok(Some(h)), true) => {
                h.signature_input == expect["signature_input"].as_str().unwrap()
                    && h.signature == expect["signature"].as_str().unwrap()
                    && h.content_digest == expect["content_digest"].as_str().unwrap()
            }
            (Err(e), false) => {
                e.code().as_str() == "FEDERATION_REQUEST_SIGNATURE_INVALID" && e.reason().is_none()
            }
            (Ok(None), false) => true,
            _ => false,
        };
        if !good {
            failures.push(format!("{}: want {}", c["id"], expect));
        }
    }
    assert!(n >= 60, "sign cases {n}");
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

fn resolver_of(c: &J) -> TableResolver {
    let mut r = TableResolver::default();
    for (keyid, k) in c["keys"].as_object().unwrap() {
        // A key that is not 32 bytes cannot be a `PublicKey`; a resolver that cannot build one
        // answers "unknown key", which is exactly what the canonical verifier reports for it.
        let Ok(pk) = PublicKey::from_slice(&unhex(k["public_key_hex"].as_str().unwrap())) else {
            continue;
        };
        let kind = match k["kind"].as_str().unwrap() {
            "device" => KeyKind::Device,
            "peer_relay" => KeyKind::PeerRelay,
            other => panic!("kind {other}"),
        };
        r.keys.insert(keyid.clone(), ResolvedKey::new(pk, kind));
    }
    for t in c["resolver_throws"].as_array().unwrap() {
        r.throws.insert(t.as_str().unwrap().to_owned());
    }
    r
}

#[test]
fn verify_vectors() {
    let d = doc();
    let mut failures = Vec::new();
    let mut steps = 0;
    for c in d["cases"].as_array().unwrap() {
        if c["kind"] != "verify" || c.get("type_violation").is_some() {
            continue;
        }
        let resolver = resolver_of(c);
        let mut store = MemNonceStore::default();
        for p in c["preload_nonces"].as_array().unwrap() {
            store.preload(
                p["keyid"].as_str().unwrap(),
                p["nonce"].as_str().unwrap(),
                p["expires_at_ms"].as_i64().unwrap(),
            );
        }
        let mut opts = VerifyRequestOptions::new();
        match c.get("profile").and_then(J::as_str) {
            Some("device") => opts = opts.profile(RequestProfile::Device),
            Some("relay") => opts = opts.profile(RequestProfile::Relay),
            _ => {}
        }
        for (i, step) in c["steps"].as_array().unwrap().iter().enumerate() {
            steps += 1;
            let r = OwnedRequest::from_json(&step["request"]);
            let now_ms = step["now_ms"].as_i64().unwrap();
            let got = r.with(|req| {
                verify_request(req, &resolver, &mut store, now_ms, &opts, &Ed25519Verifier)
            });
            let want = if step["request"].get("uri_failclosed").and_then(J::as_bool) == Some(true) {
                failclosed(&step["expect"])
            } else {
                step["expect"].clone()
            };
            if let Err(why) = check_verdict(&got, &want) {
                failures.push(format!("{} step {i}: {why}", c["id"]));
            }
        }
    }
    assert!(steps >= 1700, "verify steps {steps}");
    let skipped = d["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|c| c.get("type_violation").is_some())
        .count();
    assert_eq!(
        skipped, 2,
        "only the two out-of-type key-kind cases are unrepresentable"
    );
    assert!(
        failures.is_empty(),
        "{} mismatches:\n{}",
        failures.len(),
        failures.join("\n")
    );
}
