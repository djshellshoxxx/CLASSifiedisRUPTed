//! RFC 9421 request signatures: golden fixtures and focused behaviour.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

mod support;

use classrupted_codec::{base64, base64url};
use classrupted_core::request::{
    build_signature_base, generate_nonce, sign_request, verify_request, KeyKind, Request,
    RequestOutcome, RequestProfile, RequestReason, ResolvedKey, SignRequestOptions,
    VerifyRequestOptions,
};
use classrupted_crypto::ed25519::{Ed25519Signer, Ed25519Verifier};
use classrupted_crypto::{CryptoError, PublicKey, Rng, SecretSeed, Signature, Signer, Verifier};
use classrupted_types::ErrorCode;
use serde_json::Value as J;
use support::{MemNonceStore, TableResolver};

const GOLDEN: &str = include_str!("../../../../../protocol/test-vectors/federation/rfc9421.json");
const NOW: i64 = 1_793_786_400_000;

fn golden() -> J {
    serde_json::from_str(GOLDEN).unwrap()
}

fn seed(hex: &str) -> SecretSeed {
    let bytes: Vec<u8> = (0..hex.len() / 2)
        .map(|i| u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).unwrap())
        .collect();
    SecretSeed::from_slice(&bytes).unwrap()
}

#[test]
fn rfc9421_appendix_b26_base_and_signature() {
    let g = golden();
    let b = &g["appendixB26"];
    let headers: Vec<(&str, &str)> = b["headers"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str().unwrap()))
        .collect();
    let req = Request::new(
        b["method"].as_str().unwrap(),
        b["targetUri"].as_str().unwrap(),
    )
    .headers(&headers);
    let covered: Vec<&str> = b["coveredComponents"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    let input = b["signatureInput"].as_str().unwrap();
    let tail = &input[input.find('=').unwrap() + 1..];
    let base = build_signature_base(&req, &covered, tail).unwrap();
    assert_eq!(base, b["signatureBase"].as_str().unwrap());

    // The RFC's own signature verifies under strict Ed25519 and is reproduced by signing.
    let sig_header = b["signature"].as_str().unwrap();
    let b64 = &sig_header[sig_header.find(":").unwrap() + 1..sig_header.len() - 1];
    let sig = Signature::from_slice(&base64::decode(b64, 64).unwrap()).unwrap();
    let pk = PublicKey::from_slice(
        &base64url::decode(b["publicKeyBase64url"].as_str().unwrap(), 32).unwrap(),
    )
    .unwrap();
    Ed25519Verifier.verify(&pk, base.as_bytes(), &sig).unwrap();
    let sk = SecretSeed::from_slice(
        &base64url::decode(b["secretKeyBase64url"].as_str().unwrap(), 32).unwrap(),
    )
    .unwrap();
    let signer = Ed25519Signer::from_seed(&sk);
    assert_eq!(signer.public_key(), pk);
    assert_eq!(signer.sign(base.as_bytes()).unwrap(), sig);
}

#[test]
fn classrup_device_request_golden_signs_and_verifies() {
    let g = golden();
    let d = &g["classrupDeviceRequest"];
    let signer = Ed25519Signer::from_seed(&seed(d["seedHex"].as_str().unwrap()));
    let body = d["body"].as_str().unwrap().as_bytes();
    let req = Request::new(
        d["method"].as_str().unwrap(),
        d["targetUri"].as_str().unwrap(),
    )
    .body(body);
    let keyid = d["keyid"].as_str().unwrap();
    let now = d["nowMs"].as_i64().unwrap();
    let signed = sign_request(
        &req,
        &signer,
        keyid,
        d["nonce"].as_str().unwrap(),
        now,
        &SignRequestOptions::new(),
    )
    .unwrap();
    assert_eq!(
        signed.signature_input,
        d["signatureInput"].as_str().unwrap()
    );
    assert_eq!(signed.signature, d["signature"].as_str().unwrap());
    assert_eq!(signed.content_digest, d["contentDigest"].as_str().unwrap());

    let headers = [
        ("signature-input", signed.signature_input.as_str()),
        ("SIGNATURE", signed.signature.as_str()),
        ("Content-Digest", signed.content_digest.as_str()),
    ];
    let mut resolver = TableResolver::default();
    resolver.keys.insert(
        keyid.to_owned(),
        ResolvedKey::new(signer.public_key(), KeyKind::Device),
    );
    let mut store = MemNonceStore::default();
    let got = verify_request(
        &req.headers(&headers),
        &resolver,
        &mut store,
        now,
        &VerifyRequestOptions::new().profile(RequestProfile::Device),
        &Ed25519Verifier,
    )
    .unwrap();
    assert_eq!(got.keyid, keyid);
    assert_eq!(got.kind, KeyKind::Device);
    assert_eq!(got.tag.as_deref(), Some("classrup/relay-request/v1"));
}

struct Fixture {
    resolver: TableResolver,
    store: MemNonceStore,
    signature_input: String,
    signature: String,
    content_digest: String,
}

fn fixture(kind: KeyKind, profile: RequestProfile) -> Fixture {
    let signer = Ed25519Signer::from_seed(&SecretSeed::from_bytes([3; 32]));
    let req = Request::new("POST", "https://relay.example/fed/v1/inbox").body(b"{}");
    let signed = sign_request(
        &req,
        &signer,
        "k1",
        "n1",
        NOW,
        &SignRequestOptions::new().profile(profile),
    )
    .unwrap();
    let mut resolver = TableResolver::default();
    resolver
        .keys
        .insert("k1".to_owned(), ResolvedKey::new(signer.public_key(), kind));
    Fixture {
        resolver,
        store: MemNonceStore::default(),
        signature_input: signed.signature_input,
        signature: signed.signature,
        content_digest: signed.content_digest,
    }
}

fn run(
    f: &mut Fixture,
    now: i64,
    opts: &VerifyRequestOptions,
) -> Result<classrupted_core::request::VerifiedRequest, classrupted_core::request::RequestError> {
    let headers = [
        ("Signature-Input", f.signature_input.as_str()),
        ("Signature", f.signature.as_str()),
        ("Content-Digest", f.content_digest.as_str()),
    ];
    let req = Request::new("POST", "https://relay.example/fed/v1/inbox")
        .headers(&headers)
        .body(b"{}");
    verify_request(&req, &f.resolver, &mut f.store, now, opts, &Ed25519Verifier)
}

#[test]
fn created_window_is_inclusive_at_300_seconds() {
    let o = VerifyRequestOptions::new();
    for (delta, ok) in [
        (300_000, true),
        (-300_000, true),
        (300_001, false),
        (-300_001, false),
    ] {
        let mut f = fixture(KeyKind::Device, RequestProfile::Device);
        // expires = created + 300 s, so only the early side can exceed it; keep `now` <= expires.
        let now = NOW + delta;
        let got = run(&mut f, now, &o);
        if ok {
            assert!(got.is_ok(), "{delta}: {got:?}");
        } else {
            let e = got.unwrap_err();
            assert_eq!(e.outcome(), RequestOutcome::Stale, "{delta}");
        }
    }
}

#[test]
fn nonce_is_recorded_only_after_the_signature_verifies() {
    let o = VerifyRequestOptions::new();
    let mut f = fixture(KeyKind::Device, RequestProfile::Device);
    f.signature = format!("sig1=:{}:", base64::encode(&[0_u8; 64]));
    let e = run(&mut f, NOW, &o).unwrap_err();
    assert_eq!(e.reason(), Some(RequestReason::BadSignature));
    assert_eq!(f.store.calls, 0, "a forged request must not burn a nonce");
}

#[test]
fn replay_is_detected_and_a_failing_store_fails_closed() {
    let o = VerifyRequestOptions::new();
    let mut f = fixture(KeyKind::Device, RequestProfile::Device);
    assert!(run(&mut f, NOW, &o).is_ok());
    let e = run(&mut f, NOW, &o).unwrap_err();
    assert_eq!(e.reason(), Some(RequestReason::Replay));
    assert_eq!(e.outcome(), RequestOutcome::Replayed);
    assert_eq!(e.code(), ErrorCode::FederationRequestSignatureInvalid);
    // After the nonce memory expires (created + 600 s) the same bytes are no longer a replay by
    // the store; the 300 s window rejects them first anyway.
    let e = run(&mut f, NOW + 600_001, &o).unwrap_err();
    assert_eq!(e.reason(), Some(RequestReason::CreatedWindow));

    let mut g = fixture(KeyKind::Device, RequestProfile::Device);
    g.store.fail = true;
    let e = run(&mut g, NOW, &o).unwrap_err();
    assert_eq!(e.code(), ErrorCode::DependencyUnavailable);
    assert!(e.code().retryable());
}

#[test]
fn profile_and_key_kind_must_agree() {
    let device = VerifyRequestOptions::new().profile(RequestProfile::Device);
    let relay = VerifyRequestOptions::new().profile(RequestProfile::Relay);
    let mut f = fixture(KeyKind::PeerRelay, RequestProfile::Device);
    assert_eq!(
        run(&mut f, NOW, &device).unwrap_err().reason(),
        Some(RequestReason::ProfileKeyMismatch)
    );
    let mut f = fixture(KeyKind::PeerRelay, RequestProfile::Device);
    assert_eq!(
        run(&mut f, NOW, &VerifyRequestOptions::new())
            .unwrap_err()
            .reason(),
        Some(RequestReason::TagKeyMismatch)
    );
    let mut f = fixture(KeyKind::PeerRelay, RequestProfile::Relay);
    assert!(run(&mut f, NOW, &relay).is_ok());
    // A device profile request verified under the relay profile is refused for its tag.
    let mut f = fixture(KeyKind::Device, RequestProfile::Device);
    assert!(run(&mut f, NOW, &relay).is_err());
}

#[test]
fn ambiguous_or_missing_headers_are_absent() {
    let f = fixture(KeyKind::Device, RequestProfile::Device);
    let mut store = MemNonceStore::default();
    let dup = [
        ("Signature-Input", f.signature_input.as_str()),
        ("signature-input", f.signature_input.as_str()),
        ("Signature", f.signature.as_str()),
        ("Content-Digest", f.content_digest.as_str()),
    ];
    let req = Request::new("POST", "https://relay.example/fed/v1/inbox")
        .headers(&dup)
        .body(b"{}");
    let e = verify_request(
        &req,
        &f.resolver,
        &mut store,
        NOW,
        &VerifyRequestOptions::new(),
        &Ed25519Verifier,
    )
    .unwrap_err();
    assert_eq!(e.reason(), None);
    assert_eq!(e.outcome(), RequestOutcome::Invalid);
    assert_eq!(req.header("signature-INPUT"), None);
    assert_eq!(req.header("Signature"), Some(f.signature.as_str()));
}

#[test]
fn body_tamper_is_a_content_digest_failure() {
    let f = fixture(KeyKind::Device, RequestProfile::Device);
    let mut store = MemNonceStore::default();
    let headers = [
        ("Signature-Input", f.signature_input.as_str()),
        ("Signature", f.signature.as_str()),
        ("Content-Digest", f.content_digest.as_str()),
    ];
    let req = Request::new("POST", "https://relay.example/fed/v1/inbox")
        .headers(&headers)
        .body(b"{ }");
    let e = verify_request(
        &req,
        &f.resolver,
        &mut store,
        NOW,
        &VerifyRequestOptions::new(),
        &Ed25519Verifier,
    )
    .unwrap_err();
    assert_eq!(e.reason(), Some(RequestReason::ContentDigest));
}

struct Counter(u8);
impl Rng for Counter {
    fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), CryptoError> {
        for b in dest {
            self.0 = self.0.wrapping_add(1);
            *b = self.0;
        }
        Ok(())
    }
}
struct Broken;
impl Rng for Broken {
    fn fill_bytes(&mut self, _dest: &mut [u8]) -> Result<(), CryptoError> {
        Err(CryptoError::Rng)
    }
}

#[test]
fn nonce_comes_from_the_injected_rng_and_failure_propagates() {
    let a = generate_nonce(&mut Counter(0)).unwrap();
    let b = generate_nonce(&mut Counter(16)).unwrap();
    assert_eq!(a.len(), 22);
    assert_ne!(a, b);
    assert_eq!(generate_nonce(&mut Broken), Err(CryptoError::Rng));
}

#[test]
fn signing_refuses_unusable_input_without_a_reason() {
    let signer = Ed25519Signer::from_seed(&SecretSeed::from_bytes([1; 32]));
    let ok = Request::new("POST", "https://relay.example/x");
    let o = SignRequestOptions::new();
    assert!(sign_request(&ok, &signer, "k", "n", NOW, &o).is_ok());
    for (req, k, n, now, opts) in [
        (ok, "", "n", NOW, o),
        (ok, "k", "", NOW, o),
        (ok, "k\n", "n", NOW, o),
        (ok, "k", "n", -1, o),
        (ok, "k", "n", NOW, o.expires_in_sec(0)),
        (ok, "k", "n", NOW, o.expires_in_sec(301)),
        (Request::new("POST", "not a url"), "k", "n", NOW, o),
        (
            Request::new("", "https://relay.example/x"),
            "k",
            "n",
            NOW,
            o,
        ),
        // KD-14: valid for WHATWG, but not in normal form, so refused rather than reinterpreted.
        (
            Request::new("POST", "https://RELAY.example/x"),
            "k",
            "n",
            NOW,
            o,
        ),
    ] {
        let e = sign_request(&req, &signer, k, n, now, &opts).unwrap_err();
        assert_eq!(e.code(), ErrorCode::FederationRequestSignatureInvalid);
        assert_eq!(e.reason(), None);
    }
}
