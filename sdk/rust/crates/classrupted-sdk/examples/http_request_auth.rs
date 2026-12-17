//! Standalone example: RFC 9421 signed HTTP API request authentication (client & server).
//!
//! Demonstrates using `classrupted-sdk`'s RFC 9421 HTTP message signature engine in a generic
//! telemetry ingestion API completely unrelated to ClassRupted, including:
//! - Fresh nonce generation via an injected `Rng`
//! - A bounded, replay-safe `NonceStore` keyed by the `(keyid, nonce)` tuple (preventing
//!   delimiter-collision attacks per `docs/SECURITY.md` §4) that fails closed when full
//! - A `KeyResolver` backed by strictly validated `did:key` identities
//! - Server-supplied canonical `@target-uri` binding (preventing cross-service replay)
//!
//! Run with:
//! `cargo run -p classrupted-sdk --example http_request_auth --all-features`
#![allow(clippy::print_stdout)]

use classrupted_sdk::crypto::ed25519::{Ed25519Signer, Ed25519Verifier};
use classrupted_sdk::crypto::{
    did_from_public_key, public_key_from_did_strict, CryptoError, Rng, SecretSeed, Signer,
};
use classrupted_sdk::envelope::request::{
    generate_nonce, sign_request, verify_request, KeyKind, KeyResolver, NonceStore,
    NonceStoreError, Request, RequestOutcome, RequestProfile, RequestReason, ResolveError,
    ResolvedKey, SignRequestOptions, VerifyRequestOptions,
};
use classrupted_sdk::types::ErrorCode;
use std::collections::BTreeMap;
use std::error::Error;

/// Deterministic demo RNG. Production callers MUST pass a platform CSPRNG.
struct DemoRng(u8);

impl Rng for DemoRng {
    fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), CryptoError> {
        for b in dest {
            self.0 = self.0.wrapping_add(37).wrapping_mul(3).wrapping_add(1);
            *b = self.0;
        }
        Ok(())
    }
}

/// Replay-safe, capacity-bounded `NonceStore` keyed on the exact `(keyid, nonce)` pair.
///
/// Keying by `(String, String)` instead of `format!("{keyid}:{nonce}")` guarantees that
/// `("a", "b:c")` and `("a:b", "c")` never collide.
struct BoundedNonceStore {
    max_entries: usize,
    seen: BTreeMap<(String, String), i64>,
}

impl BoundedNonceStore {
    fn new(max_entries: usize) -> Self {
        Self {
            max_entries,
            seen: BTreeMap::new(),
        }
    }

    fn evict_expired(&mut self, now_ms: i64) {
        self.seen.retain(|_, &mut expires_at| expires_at > now_ms);
    }
}

impl NonceStore for BoundedNonceStore {
    fn check_and_insert(
        &mut self,
        keyid: &str,
        nonce: &str,
        now_ms: i64,
        expires_at_ms: i64,
    ) -> Result<bool, NonceStoreError> {
        self.evict_expired(now_ms);
        let key = (keyid.to_owned(), nonce.to_owned());
        if self.seen.contains_key(&key) {
            return Ok(false);
        }
        // Fail closed when capacity is exhausted (CRP-SIG-062).
        if self.seen.len() >= self.max_entries {
            return Err(NonceStoreError);
        }
        self.seen.insert(key, expires_at_ms);
        Ok(true)
    }
}

/// Key resolver backed by an in-memory map of authorized service DIDs.
struct ServiceKeyRegistry {
    keys: BTreeMap<String, ResolvedKey>,
}

impl ServiceKeyRegistry {
    fn new() -> Self {
        Self {
            keys: BTreeMap::new(),
        }
    }

    /// Registers a service key from its `did:key`, strictly validating the Ed25519 curve point.
    fn register_did(&mut self, keyid: &str, did: &str, kind: KeyKind) -> Result<(), CryptoError> {
        let public_key = public_key_from_did_strict(did)?;
        self.keys
            .insert(keyid.to_owned(), ResolvedKey::new(public_key, kind));
        Ok(())
    }
}

impl KeyResolver for ServiceKeyRegistry {
    fn resolve(&self, keyid: &str) -> Result<Option<ResolvedKey>, ResolveError> {
        Ok(self.keys.get(keyid).cloned())
    }
}

fn run() -> Result<(), Box<dyn Error>> {
    let now_ms: i64 = 1_797_490_800_000;
    let endpoint_uri = "https://ingest.acme-telemetry.example/v2/events";

    // Provision a client service key and register it on the server.
    let mut rng = DemoRng(11);
    let seed = SecretSeed::generate(&mut rng)?;
    let client_signer = Ed25519Signer::from_seed(&seed);
    let client_did = did_from_public_key(&client_signer.public_key());
    let keyid = "svc-collector-eu-01";

    let mut registry = ServiceKeyRegistry::new();
    registry.register_did(keyid, &client_did, KeyKind::PeerRelay)?;

    // 1. Client builds and signs an HTTP POST request.
    let body = br#"{"sensor":"rack-4b","tempC":23.4,"status":"nominal"}"#;
    let nonce = generate_nonce(&mut rng)?;
    let outbound = Request::new("POST", endpoint_uri).body(body);
    let sign_opts = SignRequestOptions::new()
        .profile(RequestProfile::Relay)
        .expires_in_sec(120);
    let signed_headers =
        sign_request(&outbound, &client_signer, keyid, &nonce, now_ms, &sign_opts)?;

    println!("Client signed POST {endpoint_uri}");
    println!("  Content-Digest  : {}", signed_headers.content_digest);
    println!("  Signature-Input : {}", signed_headers.signature_input);

    // 2. Server verifies using its OWN configured canonical target URI.
    let wire_headers = [
        ("Signature-Input", signed_headers.signature_input.as_str()),
        ("Signature", signed_headers.signature.as_str()),
        ("Content-Digest", signed_headers.content_digest.as_str()),
    ];
    let inbound = Request::new("POST", endpoint_uri)
        .headers(&wire_headers)
        .body(body);
    let verify_opts = VerifyRequestOptions::new().profile(RequestProfile::Relay);
    let mut nonces = BoundedNonceStore::new(4);

    // 2a. Tampered body fails Content-Digest BEFORE nonce insertion (so attacker cannot burn nonce).
    let tampered = Request::new("POST", endpoint_uri)
        .headers(&wire_headers)
        .body(br#"{"sensor":"rack-4b","tempC":99.9,"status":"nominal"}"#);
    let tamper_err = match verify_request(
        &tampered,
        &registry,
        &mut nonces,
        now_ms,
        &verify_opts,
        &Ed25519Verifier,
    ) {
        Ok(_) => return Err("tampered body unexpectedly verified".into()),
        Err(e) => e,
    };
    if tamper_err.reason() != Some(RequestReason::ContentDigest) {
        return Err(format!("expected content_digest failure, got {tamper_err}").into());
    }
    println!("Tampered body rejected before nonce burn: {tamper_err}");

    // 2b. Legitimate request succeeds on first arrival.
    let verified = verify_request(
        &inbound,
        &registry,
        &mut nonces,
        now_ms + 1_000,
        &verify_opts,
        &Ed25519Verifier,
    )?;
    if verified.keyid != keyid || verified.kind != KeyKind::PeerRelay {
        return Err("unexpected verified request metadata".into());
    }
    println!("Server verified request from keyid={}", verified.keyid);

    // 2c. Exact replay is rejected with RequestReason::Replay.
    let replay_err = match verify_request(
        &inbound,
        &registry,
        &mut nonces,
        now_ms + 2_000,
        &verify_opts,
        &Ed25519Verifier,
    ) {
        Ok(_) => return Err("replayed request unexpectedly accepted".into()),
        Err(e) => e,
    };
    if replay_err.reason() != Some(RequestReason::Replay)
        || replay_err.outcome() != RequestOutcome::Replayed
    {
        return Err(format!("expected replay error, got {replay_err}").into());
    }
    println!("Replay rejected: {replay_err}");

    // 2d. Cross-service replay against a different canonical target URI fails signature verification.
    let wrong_service = Request::new("POST", "https://other.acme-telemetry.example/v2/events")
        .headers(&wire_headers)
        .body(body);
    let cross_err = match verify_request(
        &wrong_service,
        &registry,
        &mut nonces,
        now_ms + 2_000,
        &verify_opts,
        &Ed25519Verifier,
    ) {
        Ok(_) => return Err("cross-service replay unexpectedly accepted".into()),
        Err(e) => e,
    };
    if cross_err.reason() != Some(RequestReason::BadSignature) {
        return Err(format!("expected bad_signature for wrong URI, got {cross_err}").into());
    }
    println!("Cross-service replay rejected: {cross_err}");

    // 3. Demonstrate tuple-key isolation and fail-closed capacity limit on BoundedNonceStore.
    let mut small_store = BoundedNonceStore::new(2);
    let first = small_store.check_and_insert("a", "b:c", now_ms, now_ms + 600_000)?;
    let second = small_store.check_and_insert("a:b", "c", now_ms, now_ms + 600_000)?;
    if !first || !second {
        return Err("tuple-keyed nonce store collided on delimiter".into());
    }
    // Store is now full (2/2): a fresh request must fail closed with DependencyUnavailable.
    let fresh_nonce = generate_nonce(&mut rng)?;
    let fresh_headers = sign_request(
        &outbound,
        &client_signer,
        keyid,
        &fresh_nonce,
        now_ms,
        &sign_opts,
    )?;
    let fresh_wire = [
        ("Signature-Input", fresh_headers.signature_input.as_str()),
        ("Signature", fresh_headers.signature.as_str()),
        ("Content-Digest", fresh_headers.content_digest.as_str()),
    ];
    let fresh_req = Request::new("POST", endpoint_uri)
        .headers(&fresh_wire)
        .body(body);
    let full_err = match verify_request(
        &fresh_req,
        &registry,
        &mut small_store,
        now_ms,
        &verify_opts,
        &Ed25519Verifier,
    ) {
        Ok(_) => return Err("full nonce store unexpectedly accepted request".into()),
        Err(e) => e,
    };
    if full_err.code() != ErrorCode::DependencyUnavailable {
        return Err(format!("expected DependencyUnavailable, got {full_err}").into());
    }
    println!("Full nonce store failed closed: {full_err}");

    Ok(())
}

fn main() -> Result<(), Box<dyn Error>> {
    run()
}

#[cfg(test)]
mod tests {
    #[test]
    fn http_request_auth_example_runs() {
        assert!(super::run().is_ok());
    }
}
