//! Hostile-input robustness: nothing panics, nothing hostile verifies. Deterministic (fixed seed).
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

mod support;

use classrupted_core::request::{
    verify_request, KeyKind, Request, ResolvedKey, VerifyRequestOptions,
};
use classrupted_core::{verify_envelope_bytes, verify_envelope_text, Profile, VerifyOptions};
use classrupted_crypto::ed25519::Ed25519Verifier;
use classrupted_crypto::PublicKey;
use serde_json::Value as J;
use support::{MemNonceStore, TableResolver};

const GOLDEN: &str =
    include_str!("../../../../../protocol/test-vectors/federation/envelope-golden.json");
const NOW: i64 = 1_793_786_400_000;

struct Xorshift(u64);
impl Xorshift {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
}

const TOKENS: &[&str] = &[
    "{",
    "}",
    "[",
    "]",
    ":",
    ",",
    "\"",
    "\\",
    "v",
    "1",
    "0",
    "-",
    ".",
    "e",
    "E",
    "null",
    "true",
    "false",
    "\"author\"",
    "\"sig\"",
    "\"cid\"",
    "\"ext\"",
    "\"crit\"",
    "\"payload\"",
    " ",
    "\n",
    "\u{feff}",
    "\u{0}",
    "é",
    "😀",
    "\\u00",
    "\\ud800",
    "sha256-",
    "did:key:z6Mk",
];

#[test]
fn random_documents_never_verify_and_never_panic() {
    let mut rng = Xorshift(0x9E37_79B9_7F4A_7C15);
    for profile in [Profile::Compat, Profile::Portable] {
        let opts = VerifyOptions::new(NOW).profile(profile);
        for _ in 0..4000 {
            let mut s = String::new();
            for _ in 0..rng.below(40) {
                s.push_str(TOKENS[rng.below(TOKENS.len())]);
            }
            assert!(
                verify_envelope_text(&s, &opts, &Ed25519Verifier).is_err(),
                "{s:?}"
            );
            let mut bytes: Vec<u8> = s.into_bytes();
            for _ in 0..rng.below(4) {
                bytes.push(rng.next() as u8);
            }
            assert!(verify_envelope_bytes(&bytes, &opts, &Ed25519Verifier).is_err());
        }
    }
}

#[test]
fn every_single_byte_mutation_of_a_golden_envelope_is_rejected_or_identical() {
    let g: J = serde_json::from_str(GOLDEN).unwrap();
    for name in ["rootSigned", "deviceSigned"] {
        let text = g["federationEnvelopes"][name].to_string();
        let want = g["federationEnvelopes"][name]["cid"]
            .as_str()
            .unwrap()
            .to_owned();
        let base = text.into_bytes();
        let opts = VerifyOptions::new(NOW);
        for i in 0..base.len() {
            for flip in [0x01_u8, 0x20, 0x80, 0xff] {
                let mut m = base.clone();
                m[i] ^= flip;
                if let Ok(v) = verify_envelope_bytes(&m, &opts, &Ed25519Verifier) {
                    // Only a no-op for the signed content can still verify (e.g. a case change
                    // inside an ignorable position does not exist in canonical JSON).
                    assert_eq!(v.cid, want, "mutation at {i} ^ {flip:#x} verified");
                }
            }
        }
        for cut in 0..base.len() {
            assert!(verify_envelope_bytes(&base[..cut], &opts, &Ed25519Verifier).is_err());
        }
    }
}

#[test]
fn random_request_headers_never_verify_and_never_panic() {
    let mut rng = Xorshift(0xD1B5_4A32_D192_ED03);
    let pk = PublicKey::from_bytes([7; 32]);
    let mut resolver = TableResolver::default();
    resolver
        .keys
        .insert("k".into(), ResolvedKey::new(pk, KeyKind::Device));
    let parts: &[&str] = &[
        "sig1",
        "=",
        "(",
        ")",
        "\"@method\"",
        "\"@target-uri\"",
        "\"content-digest\"",
        " ",
        ";",
        "created=",
        "expires=",
        "keyid=\"k\"",
        "nonce=\"n\"",
        "alg=\"ed25519\"",
        "tag=\"x\"",
        "1793786400",
        "\"",
        "\\",
        ":",
        "sha-256=",
        ",",
        "é",
        "\u{feff}",
        "9007199254740993",
    ];
    let make = |rng: &mut Xorshift| {
        let mut s = String::new();
        for _ in 0..rng.below(24) {
            s.push_str(parts[rng.below(parts.len())]);
        }
        s
    };
    for _ in 0..5000 {
        let (a, b, c) = (make(&mut rng), make(&mut rng), make(&mut rng));
        let headers = [
            ("Signature-Input", a.as_str()),
            ("Signature", b.as_str()),
            ("Content-Digest", c.as_str()),
        ];
        let req = Request::new("POST", "https://relay.example/x").headers(&headers);
        let mut store = MemNonceStore::default();
        let r = verify_request(
            &req,
            &resolver,
            &mut store,
            NOW,
            &VerifyRequestOptions::new(),
            &Ed25519Verifier,
        );
        assert!(r.is_err(), "{a:?} {b:?} {c:?}");
        assert_eq!(store.calls, 0);
    }
}
