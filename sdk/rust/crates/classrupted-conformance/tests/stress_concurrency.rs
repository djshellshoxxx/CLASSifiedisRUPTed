//! Concurrency: many threads against one shared replay store, shared immutable inputs, and the
//! determinism of every operation across threads.
//!
//! The SDK keeps no global state; the nonce store is the caller's, so "one shared store" here is a
//! `Mutex<HashMap>` behind an `Arc` whose `check_and_insert` is one atomic step (CRP-SIG-062).
//!
//! Default run: about 3 s in a debug build. Heavy variant (16 threads x 300 requests):
//! `cargo test -p classrupted-conformance --test stress_concurrency -- --ignored`
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use classrupted_codec::Value;
use classrupted_core::request::{
    sign_request, verify_request, KeyKind, KeyResolver, NonceStore, NonceStoreError, Request,
    RequestOutcome, ResolveError, ResolvedKey, SignRequestOptions, VerifyRequestOptions,
};
use classrupted_core::{
    sign_envelope, verify_envelope_bytes, EnvelopeDraft, SignOptions, VerifyOptions,
};
use classrupted_crypto::ed25519::{Ed25519Signer, Ed25519Verifier};
use classrupted_crypto::{did_from_public_key, SecretSeed, Signer};
use classrupted_types::Limits;
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Barrier, Mutex};
use std::thread;

const NOW: i64 = 1_793_786_400_000;
const URI: &str = "https://relay.example/fed/v1/inbox";

/// One replay memory shared by every thread; each thread holds a handle.
#[derive(Clone, Default)]
struct SharedNonces(Arc<Mutex<HashMap<(String, String), i64>>>);

impl SharedNonces {
    fn len(&self) -> usize {
        self.0.lock().unwrap().len()
    }
}

impl NonceStore for SharedNonces {
    fn check_and_insert(
        &mut self,
        keyid: &str,
        nonce: &str,
        now_ms: i64,
        expires_at_ms: i64,
    ) -> Result<bool, NonceStoreError> {
        // The lock covers the lookup and the insert: one atomic step.
        let mut map = self.0.lock().map_err(|_| NonceStoreError)?;
        let key = (keyid.to_owned(), nonce.to_owned());
        match map.get(&key) {
            Some(expires) if *expires > now_ms => Ok(false),
            _ => {
                map.insert(key, expires_at_ms);
                Ok(true)
            }
        }
    }
}

struct OneKey(ResolvedKey);

impl KeyResolver for OneKey {
    fn resolve(&self, _keyid: &str) -> Result<Option<ResolvedKey>, ResolveError> {
        Ok(Some(self.0.clone()))
    }
}

struct Signed {
    body: Vec<u8>,
    input: String,
    signature: String,
    digest: String,
}

fn signer() -> Ed25519Signer {
    Ed25519Signer::from_seed(&SecretSeed::from_bytes([0x42; 32]))
}

fn sign_one(s: &Ed25519Signer, i: usize) -> Signed {
    let body = format!("{{\"n\":{i}}}").into_bytes();
    let req = Request::new("POST", URI).body(&body);
    let h = sign_request(
        &req,
        s,
        "key-1",
        &format!("nonce-{i:06}"),
        NOW,
        &SignRequestOptions::new(),
    )
    .unwrap();
    Signed {
        body,
        input: h.signature_input,
        signature: h.signature,
        digest: h.content_digest,
    }
}

fn verify_one(
    resolver: &OneKey,
    store: &mut SharedNonces,
    r: &Signed,
) -> Result<(), RequestOutcome> {
    let headers = [
        ("Signature-Input", r.input.as_str()),
        ("Signature", r.signature.as_str()),
        ("Content-Digest", r.digest.as_str()),
    ];
    let req = Request::new("POST", URI).headers(&headers).body(&r.body);
    verify_request(
        &req,
        resolver,
        store,
        NOW,
        &VerifyRequestOptions::new(),
        &Ed25519Verifier,
    )
    .map(|_| ())
    .map_err(|e| e.outcome())
}

fn tamper(sig: &str) -> String {
    // flip one base64 character inside the signature bytes
    let at = sig.find(':').unwrap() + 5;
    let mut bytes = sig.as_bytes().to_vec();
    bytes[at] = if bytes[at] == b'A' { b'B' } else { b'A' };
    String::from_utf8(bytes).unwrap()
}

/// `threads` threads race on every one of `requests` signed requests behind a barrier: per
/// request exactly one acceptance, the other `threads - 1` are replays.
fn race(threads: usize, requests: usize) {
    let s = signer();
    let resolver = Arc::new(OneKey(ResolvedKey::new(s.public_key(), KeyKind::Device)));
    let signed: Arc<Vec<Signed>> = Arc::new((0..requests).map(|i| sign_one(&s, i)).collect());
    let store = SharedNonces::default();
    let barrier = Arc::new(Barrier::new(threads));
    let accepted = Arc::new(AtomicUsize::new(0));
    let replayed = Arc::new(AtomicUsize::new(0));
    let handles: Vec<_> = (0..threads)
        .map(|_| {
            let (resolver, signed, barrier) = (resolver.clone(), signed.clone(), barrier.clone());
            let (accepted, replayed) = (accepted.clone(), replayed.clone());
            let mut mine = store.clone();
            thread::spawn(move || {
                let mut per_request = Vec::with_capacity(signed.len());
                for r in signed.iter() {
                    barrier.wait();
                    match verify_one(&resolver, &mut mine, r) {
                        Ok(()) => {
                            accepted.fetch_add(1, Ordering::SeqCst);
                            per_request.push(true);
                        }
                        Err(RequestOutcome::Replayed) => {
                            replayed.fetch_add(1, Ordering::SeqCst);
                            per_request.push(false);
                        }
                        Err(other) => panic!("a genuine request failed as {other:?}"),
                    }
                }
                per_request
            })
        })
        .collect();
    let results: Vec<Vec<bool>> = handles.into_iter().map(|h| h.join().unwrap()).collect();
    assert_eq!(
        accepted.load(Ordering::SeqCst),
        requests,
        "exactly one accept per nonce"
    );
    assert_eq!(replayed.load(Ordering::SeqCst), requests * (threads - 1));
    for i in 0..requests {
        let winners = results.iter().filter(|r| r[i]).count();
        assert_eq!(winners, 1, "request {i} had {winners} winners");
    }
    assert_eq!(
        store.len(),
        requests,
        "one entry per accepted nonce, none for replays"
    );
}

#[test]
fn same_nonce_from_many_threads_is_accepted_exactly_once() {
    race(8, 40);
}

#[test]
#[ignore = "heavy: cargo test -p classrupted-conformance --test stress_concurrency -- --ignored"]
fn same_nonce_from_many_threads_is_accepted_exactly_once_heavy() {
    race(16, 300);
}

#[test]
fn forged_requests_never_burn_a_nonce_under_contention() {
    let (threads, requests) = (8, 12);
    let s = signer();
    let resolver = Arc::new(OneKey(ResolvedKey::new(s.public_key(), KeyKind::Device)));
    let genuine: Arc<Vec<Signed>> = Arc::new((0..requests).map(|i| sign_one(&s, i)).collect());
    let store = SharedNonces::default();
    let barrier = Arc::new(Barrier::new(threads));
    let handles: Vec<_> = (0..threads)
        .map(|t| {
            let (resolver, genuine, barrier) = (resolver.clone(), genuine.clone(), barrier.clone());
            let mut mine = store.clone();
            thread::spawn(move || {
                let mut accepted = 0_usize;
                for r in genuine.iter() {
                    barrier.wait();
                    if t % 2 == 0 {
                        // odd/even split: half the threads submit a forgery of the same request
                        let forged = Signed {
                            body: r.body.clone(),
                            input: r.input.clone(),
                            signature: tamper(&r.signature),
                            digest: r.digest.clone(),
                        };
                        assert_eq!(
                            verify_one(&resolver, &mut mine, &forged),
                            Err(RequestOutcome::Invalid),
                            "a forged signature must be invalid, not replayed or accepted"
                        );
                    } else if verify_one(&resolver, &mut mine, r).is_ok() {
                        accepted += 1;
                    }
                }
                accepted
            })
        })
        .collect();
    let total: usize = handles.into_iter().map(|h| h.join().unwrap()).sum();
    assert_eq!(
        total, requests,
        "each genuine request accepted once; forgeries burned nothing"
    );
    assert_eq!(store.len(), requests);
}

fn envelope_wire(payload: Value) -> Vec<u8> {
    let s = signer();
    let did = did_from_public_key(&s.public_key());
    let draft = EnvelopeDraft::new("example/v1", did, "2026-11-04T10:00:00.000Z", 1, payload);
    let env = sign_envelope(&draft, &s, None, &SignOptions::new()).unwrap();
    let wire = env.to_canonical_json(&Limits::PROTOCOL_DEFAULT).unwrap();
    wire.into_bytes()
}

#[test]
fn verifying_one_envelope_from_many_threads_gives_one_answer() {
    let wire = envelope_wire(Value::String("shared".into()));
    let opts = VerifyOptions::new(NOW);
    let baseline = format!(
        "{:?}",
        verify_envelope_bytes(&wire, &opts, &Ed25519Verifier)
    );
    assert!(baseline.starts_with("Ok("), "{baseline}");
    let wire = Arc::new(wire);
    let handles: Vec<_> = (0..8)
        .map(|_| {
            let wire = wire.clone();
            thread::spawn(move || {
                let opts = VerifyOptions::new(NOW);
                (0..20)
                    .map(|_| {
                        format!(
                            "{:?}",
                            verify_envelope_bytes(&wire, &opts, &Ed25519Verifier)
                        )
                    })
                    .collect::<Vec<_>>()
            })
        })
        .collect();
    for h in handles {
        for answer in h.join().unwrap() {
            assert_eq!(answer, baseline);
        }
    }
}

#[test]
fn signing_is_deterministic_across_threads() {
    let draft_wire = |_: usize| envelope_wire(Value::String("deterministic".into()));
    let baseline = draft_wire(0);
    let handles: Vec<_> = (0..8)
        .map(|t| thread::spawn(move || (0..10).map(|_| draft_wire(t)).collect::<Vec<_>>()))
        .collect();
    for h in handles {
        for wire in h.join().unwrap() {
            assert_eq!(
                wire, baseline,
                "Ed25519 and JCS are deterministic: same input, same bytes"
            );
        }
    }
}

#[test]
fn request_signing_is_deterministic_across_threads() {
    let s = Arc::new(signer());
    let one = |s: &Ed25519Signer| {
        let h = sign_one(s, 7);
        (h.input, h.signature, h.digest)
    };
    let baseline = one(&s);
    let handles: Vec<_> = (0..8)
        .map(|_| {
            let s = s.clone();
            thread::spawn(move || (0..10).map(|_| one(&s)).collect::<Vec<_>>())
        })
        .collect();
    for h in handles {
        for got in h.join().unwrap() {
            assert_eq!(got, baseline);
        }
    }
}

#[test]
fn an_expired_nonce_may_be_reused_but_a_live_one_may_not_across_threads() {
    // CRP-SIG-062: an entry whose expiry is <= now is expired and replaced; this is the store's
    // contract, exercised here through two threads sharing it.
    let store = SharedNonces::default();
    let mut a = store.clone();
    let b = store.clone();
    assert_eq!(a.check_and_insert("k", "n", 1_000, 601_000), Ok(true));
    let t = thread::spawn(move || {
        let mut b = b;
        (
            b.check_and_insert("k", "n", 600_999, 1_200_000),
            b.check_and_insert("k", "n", 601_000, 1_200_000),
        )
    });
    let (live, expired) = t.join().unwrap();
    assert_eq!(live, Ok(false));
    assert_eq!(expired, Ok(true));
}
