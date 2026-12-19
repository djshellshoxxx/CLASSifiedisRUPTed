//! Memory behaviour. The SDK keeps no replay memory: the nonce store belongs to the caller
//! (CRP-SIG-062), so "does 10^5 nonces grow without bound" is a property of the store, not the
//! library. This file therefore does three things:
//!
//! 1. specifies and tests a *reference bounded store* (TTL purge, hard capacity, fail closed when
//!    full of live entries) as the pattern integrators should copy;
//! 2. shows that the library fails closed (`DEPENDENCY_UNAVAILABLE`, request not accepted) when
//!    such a store refuses;
//! 3. checks that repeated verification of large inputs does not leak (resident set stays flat;
//!    measured through `/proc/self/statm`, so the check is Linux-only and skipped elsewhere).
//!
//! Default run: about 4 s in a debug build. Heavy variant (10^6 inserts):
//! `cargo test -p classrupted-conformance --test stress_resources -- --ignored`
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use classrupted_codec::Value;
use classrupted_core::request::{
    sign_request, verify_request, KeyKind, KeyResolver, NonceStore, NonceStoreError, Request,
    ResolveError, ResolvedKey, SignRequestOptions, VerifyRequestOptions,
};
use classrupted_core::{
    sign_envelope, verify_envelope_bytes, EnvelopeDraft, SignOptions, VerifyOptions,
};
use classrupted_crypto::ed25519::{Ed25519Signer, Ed25519Verifier};
use classrupted_crypto::{did_from_public_key, SecretSeed, Signer};
use classrupted_types::{ErrorCode, Limits};
use std::collections::{BTreeSet, HashMap};

const NOW: i64 = 1_793_786_400_000;
const TTL_MS: i64 = 600_000;

/// Resident set size in KiB (`None` where `/proc/self/statm` does not exist).
fn rss_kib() -> Option<u64> {
    let statm = std::fs::read_to_string("/proc/self/statm").ok()?;
    let pages: u64 = statm.split_whitespace().nth(1)?.parse().ok()?;
    Some(pages * 4)
}

/// Reference replay memory: entries expire at their `expires_at_ms`; at most `capacity` live
/// entries; when full of *live* entries it refuses (an error, so the caller fails closed) rather
/// than evicting one, because evicting a live nonce would let that request be replayed.
struct BoundedNonces {
    capacity: usize,
    live: HashMap<(String, String), i64>,
    by_expiry: BTreeSet<(i64, String, String)>,
    peak: usize,
}

impl BoundedNonces {
    fn new(capacity: usize) -> Self {
        Self {
            capacity,
            live: HashMap::new(),
            by_expiry: BTreeSet::new(),
            peak: 0,
        }
    }

    fn purge(&mut self, now_ms: i64) {
        while let Some((exp, k, n)) = self.by_expiry.first().cloned() {
            if exp > now_ms {
                break;
            }
            self.by_expiry.remove(&(exp, k.clone(), n.clone()));
            self.live.remove(&(k, n));
        }
    }
}

impl NonceStore for BoundedNonces {
    fn check_and_insert(
        &mut self,
        keyid: &str,
        nonce: &str,
        now_ms: i64,
        expires_at_ms: i64,
    ) -> Result<bool, NonceStoreError> {
        self.purge(now_ms);
        let key = (keyid.to_owned(), nonce.to_owned());
        if self.live.contains_key(&key) {
            return Ok(false);
        }
        if self.live.len() >= self.capacity {
            return Err(NonceStoreError);
        }
        self.by_expiry
            .insert((expires_at_ms, key.0.clone(), key.1.clone()));
        self.live.insert(key, expires_at_ms);
        self.peak = self.peak.max(self.live.len());
        Ok(true)
    }
}

fn many_inserts(total: usize) {
    // one new nonce every 100 ms, ten minutes to live: about 6000 live entries at any time
    let (step_ms, capacity) = (100_i64, 10_000_usize);
    let mut store = BoundedNonces::new(capacity);
    let before = rss_kib();
    for i in 0..total {
        let now = NOW + step_ms * i as i64;
        let accepted = store
            .check_and_insert("key-1", &format!("nonce-{i:08}"), now, now + TTL_MS)
            .unwrap();
        assert!(accepted, "insert #{i}");
        if i % 1000 == 0 {
            // a replay of a live nonce is refused and adds nothing
            let before_len = store.live.len();
            assert_eq!(
                store.check_and_insert("key-1", &format!("nonce-{i:08}"), now, now + TTL_MS),
                Ok(false)
            );
            assert_eq!(store.live.len(), before_len);
        }
    }
    let live_window = (TTL_MS / step_ms) as usize;
    assert!(
        store.peak <= live_window + 1,
        "peak {} exceeds the TTL window {live_window}",
        store.peak
    );
    assert!(store.live.len() <= live_window + 1);
    assert_eq!(
        store.live.len(),
        store.by_expiry.len(),
        "the two indexes agree"
    );
    if let (Some(a), Some(b)) = (before, rss_kib()) {
        assert!(
            b.saturating_sub(a) < 64 * 1024,
            "{total} inserts grew the resident set by {} KiB",
            b.saturating_sub(a)
        );
    }
}

#[test]
fn a_hundred_thousand_nonces_stay_inside_the_ttl_window() {
    many_inserts(100_000);
}

#[test]
#[ignore = "heavy: cargo test -p classrupted-conformance --test stress_resources -- --ignored"]
fn a_million_nonces_stay_inside_the_ttl_window() {
    many_inserts(1_000_000);
}

#[test]
fn a_flood_of_live_nonces_hits_the_capacity_and_fails_closed() {
    let mut store = BoundedNonces::new(10_000);
    for i in 0..10_000 {
        assert_eq!(
            store.check_and_insert("k", &format!("n{i}"), NOW, NOW + TTL_MS),
            Ok(true)
        );
    }
    // all live (same instant): the 10001st is refused, not accepted and not evicted-for
    assert_eq!(
        store.check_and_insert("k", "overflow", NOW, NOW + TTL_MS),
        Err(NonceStoreError)
    );
    assert_eq!(store.live.len(), 10_000);
    assert_eq!(
        store.check_and_insert("k", "n0", NOW, NOW + TTL_MS),
        Ok(false),
        "n0 is still remembered"
    );
    // once the first entries expire the space is available again
    assert_eq!(
        store.check_and_insert("k", "overflow", NOW + TTL_MS, NOW + 2 * TTL_MS),
        Ok(true)
    );
    assert_eq!(
        store.live.len(),
        1,
        "everything else expired at the same instant"
    );
    // an expired entry is replaced, as CRP-SIG-062 requires
    assert_eq!(
        store.check_and_insert("k", "overflow", NOW + 2 * TTL_MS, NOW + 3 * TTL_MS),
        Ok(true)
    );
}

struct OneKey(ResolvedKey);

impl KeyResolver for OneKey {
    fn resolve(&self, _keyid: &str) -> Result<Option<ResolvedKey>, ResolveError> {
        Ok(Some(self.0.clone()))
    }
}

#[test]
fn the_library_fails_closed_when_the_store_is_full() {
    let s = Ed25519Signer::from_seed(&SecretSeed::from_bytes([0x61; 32]));
    let resolver = OneKey(ResolvedKey::new(s.public_key(), KeyKind::Device));
    let uri = "https://relay.example/fed/v1/inbox";
    let sign = |i: usize| {
        let body = format!("{{\"i\":{i}}}").into_bytes();
        let h = sign_request(
            &Request::new("POST", uri).body(&body),
            &s,
            "key-1",
            &format!("nonce-{i}"),
            NOW,
            &SignRequestOptions::new(),
        )
        .unwrap();
        (body, h)
    };
    let verify = |store: &mut BoundedNonces,
                  body: &[u8],
                  h: &classrupted_core::request::SignedRequestHeaders| {
        let hs = [
            ("Signature-Input", h.signature_input.as_str()),
            ("Signature", h.signature.as_str()),
            ("Content-Digest", h.content_digest.as_str()),
        ];
        verify_request(
            &Request::new("POST", uri).headers(&hs).body(body),
            &resolver,
            store,
            NOW,
            &VerifyRequestOptions::new(),
            &Ed25519Verifier,
        )
    };
    let mut store = BoundedNonces::new(3);
    let signed: Vec<_> = (0..5).map(sign).collect();
    for (body, h) in &signed[..3] {
        assert!(verify(&mut store, body, h).is_ok());
    }
    assert_eq!(store.live.len(), 3);
    let (body, h) = &signed[3];
    let refused = verify(&mut store, body, h).unwrap_err();
    assert_eq!(
        refused.code(),
        ErrorCode::DependencyUnavailable,
        "fail closed, not accepted"
    );
    assert_eq!(
        store.live.len(),
        3,
        "nothing was recorded for the refused request"
    );
    // a replay of an accepted request is still a replay, not an outage
    let (body, h) = &signed[0];
    assert_eq!(
        verify(&mut store, body, h).unwrap_err().code(),
        ErrorCode::FederationRequestSignatureInvalid
    );
}

#[test]
fn repeated_verification_of_maximal_envelopes_does_not_leak() {
    let s = Ed25519Signer::from_seed(&SecretSeed::from_bytes([0x62; 32]));
    let did = did_from_public_key(&s.public_key());
    let limits = Limits::PROTOCOL_DEFAULT;
    let build = |n: usize| {
        let d = EnvelopeDraft::new(
            "example/v1",
            did.clone(),
            "2026-11-04T10:00:00.000Z",
            1,
            Value::String("a".repeat(n)),
        );
        sign_envelope(&d, &s, None, &SignOptions::new()).unwrap()
    };
    let base = build(0).to_canonical_json(&limits).unwrap().len();
    let wire = build(262_144 - base)
        .to_canonical_json(&limits)
        .unwrap()
        .into_bytes();
    assert_eq!(wire.len(), 262_144);
    let opts = VerifyOptions::new(NOW);
    // warm up allocator pools, then measure
    for _ in 0..3 {
        verify_envelope_bytes(&wire, &opts, &Ed25519Verifier).unwrap();
    }
    let before = rss_kib();
    for _ in 0..20 {
        verify_envelope_bytes(&wire, &opts, &Ed25519Verifier).unwrap();
    }
    if let (Some(a), Some(b)) = (before, rss_kib()) {
        assert!(
            b.saturating_sub(a) < 16 * 1024,
            "20 verifications of a 256 KiB envelope grew the resident set by {} KiB",
            b.saturating_sub(a)
        );
    }
}
