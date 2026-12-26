//! Hostile input: fixed-seed random bytes and structured mutations are fed to every parser and
//! verifier of the SDK. Nothing may panic, nothing hostile may verify, and every accepted value
//! must satisfy its round-trip invariant. Fully deterministic (xorshift, fixed seeds): a failure
//! reproduces from the printed iteration number.
//!
//! Default run: about 9 s in a debug build. Heavy variant (10x iterations):
//! `cargo test -p classrupted-conformance --test stress_hostile -- --ignored`
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use classrupted_codec::{
    base64, base64url, canonicalize, parse_strict, parse_strict_bytes, CanonOptions, ParseOptions,
};
use classrupted_core::request::{
    sign_request, verify_request, KeyKind, KeyResolver, NonceStore, NonceStoreError, Request,
    ResolveError, ResolvedKey, SignRequestOptions, VerifyRequestOptions,
};
use classrupted_core::{
    sign_envelope, verify_envelope_bytes, EnvelopeDraft, Profile, SignOptions, VerifyOptions,
};
use classrupted_crypto::ed25519::{Ed25519Signer, Ed25519Verifier};
use classrupted_crypto::{did_from_public_key, public_key_from_did, sha256, SecretSeed, Signer};
use classrupted_matching::local::{match_local_candidates_value, LocalMatchError, UnicodeNfc};
use classrupted_parser_api::{
    run_parser, ParseLimits, ParseRequest, StoppedClock, SyntheticParser, SYNTHETIC_MEDIA_TYPE,
};
use classrupted_types::Limits;

const NOW: i64 = 1_793_786_400_000;

/// Marsaglia xorshift64; the seeds below are arbitrary constants.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }

    fn below(&mut self, n: usize) -> usize {
        (self.next() % n.max(1) as u64) as usize
    }

    fn bytes(&mut self, max_len: usize) -> Vec<u8> {
        let n = self.below(max_len + 1);
        (0..n).map(|_| self.next() as u8).collect()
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
    "0",
    "1",
    "-",
    ".",
    "e",
    "E",
    "+",
    "null",
    "true",
    "false",
    " ",
    "\n",
    "\t",
    "\u{feff}",
    "\0",
    "é",
    "😀",
    "\\u00",
    "\\ud800",
    "\\udc00",
    "\\u0000",
    "\"v\"",
    "\"cid\"",
    "\"sig\"",
    "\"payload\"",
    "\"ext\"",
    "\"crit\"",
    "1e999",
    "-0",
    "0.1",
    "9007199254740993",
    "did:key:z6Mk",
];

fn token_soup(rng: &mut Rng, max_tokens: usize) -> String {
    (0..rng.below(max_tokens + 1))
        .map(|_| TOKENS[rng.below(TOKENS.len())])
        .collect()
}

fn strict_json_never_panics_and_accepted_values_are_canonical_fixed_points(mult: usize) {
    let mut rng = Rng(0x2545_F491_4F6C_DD1D);
    let mut accepted = 0_usize;
    for i in 0..(20_000 * mult) {
        let text = token_soup(&mut rng, 24);
        for depth in [1, 4, 32] {
            let o = ParseOptions {
                max_depth: depth,
                ..ParseOptions::default()
            };
            if let Ok(v) = parse_strict(&text, &o) {
                accepted += 1;
                let c = CanonOptions {
                    max_depth: depth,
                    ..CanonOptions::default()
                };
                let canon = canonicalize(&v, &c).unwrap_or_else(|e| panic!("#{i} {text:?}: {e:?}"));
                let again =
                    parse_strict(&canon, &o).unwrap_or_else(|e| panic!("#{i} {canon:?}: {e:?}"));
                assert_eq!(canonicalize(&again, &c).unwrap(), canon, "#{i} {text:?}");
            }
        }
        let raw = rng.bytes(64);
        let _ = parse_strict_bytes(&raw, &ParseOptions::default());
    }
    assert!(
        accepted > 100,
        "the generator should hit valid JSON sometimes ({accepted})"
    );
}

fn random_bytes_never_verify_as_envelopes(mult: usize) {
    let mut rng = Rng(0x9E37_79B9_7F4A_7C15);
    for profile in [Profile::Compat, Profile::Portable] {
        let opts = VerifyOptions::new(NOW).profile(profile);
        for i in 0..(5_000 * mult) {
            let raw = rng.bytes(300);
            assert!(
                verify_envelope_bytes(&raw, &opts, &Ed25519Verifier).is_err(),
                "#{i}"
            );
            let soup = token_soup(&mut rng, 40);
            assert!(
                verify_envelope_bytes(soup.as_bytes(), &opts, &Ed25519Verifier).is_err(),
                "#{i} {soup:?}"
            );
        }
    }
}

fn signed_wire() -> Vec<u8> {
    let s = Ed25519Signer::from_seed(&SecretSeed::from_bytes([0x33; 32]));
    let did = did_from_public_key(&s.public_key());
    let d = EnvelopeDraft::new(
        "example/v1",
        did,
        "2026-11-04T10:00:00.000Z",
        1,
        classrupted_codec::Value::String("payload".into()),
    );
    sign_envelope(&d, &s, None, &SignOptions::new())
        .unwrap()
        .to_canonical_json(&Limits::PROTOCOL_DEFAULT)
        .unwrap()
        .into_bytes()
}

fn mutated_valid_envelopes_never_verify_to_a_different_cid(mult: usize) {
    let wire = signed_wire();
    let good = verify_envelope_bytes(&wire, &VerifyOptions::new(NOW), &Ed25519Verifier).unwrap();
    let mut rng = Rng(0xD1B5_4A32_D192_ED03);
    let mut survivors = 0_usize;
    for i in 0..(6_000 * mult) {
        let mut m = wire.clone();
        for _ in 0..=rng.below(3) {
            match rng.below(4) {
                0 => {
                    let at = rng.below(m.len());
                    m[at] ^= 1 << rng.below(8);
                }
                1 => {
                    let at = rng.below(m.len() + 1);
                    m.insert(at, rng.next() as u8);
                }
                2 if m.len() > 1 => {
                    let at = rng.below(m.len());
                    m.remove(at);
                }
                _ => {
                    let at = rng.below(m.len());
                    m.truncate(at.max(1));
                }
            }
        }
        if let Ok(v) = verify_envelope_bytes(&m, &VerifyOptions::new(NOW), &Ed25519Verifier) {
            // only changes outside the signed bytes can survive (e.g. a no-op mutation)
            assert_eq!(
                v.cid, good.cid,
                "#{i}: a mutated envelope verified with a different cid"
            );
            survivors += 1;
        }
    }
    assert!(
        survivors < 100,
        "{survivors} mutations verified; the mutator is not mutating"
    );
}

fn did_key_decoding_is_total_and_canonical(mult: usize) {
    let mut rng = Rng(0xA076_1D64_78BD_642F);
    let b58 = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    for i in 0..(20_000 * mult) {
        let tail: String = match rng.below(3) {
            0 => (0..rng.below(60))
                .map(|_| b58[rng.below(b58.len())] as char)
                .collect(),
            1 => (0..46 + rng.below(3))
                .map(|_| b58[rng.below(b58.len())] as char)
                .collect(),
            _ => String::from_utf8_lossy(&rng.bytes(60)).into_owned(),
        };
        let did = format!("did:key:z{tail}");
        if let Ok(pk) = public_key_from_did(&did) {
            assert_eq!(
                did_from_public_key(&pk),
                did,
                "#{i}: accepted but not canonical"
            );
        }
        let _ = public_key_from_did(&tail);
    }
    // random strings are almost never valid DIDs, so also check the accepting side explicitly
    for byte in [0_u8, 1, 9, 0x7f, 0xff] {
        let k = classrupted_crypto::PublicKey::from_bytes([byte; 32]);
        assert_eq!(public_key_from_did(&did_from_public_key(&k)).unwrap(), k);
    }
}

fn base64_decoders_are_total_and_accept_only_canonical_text(mult: usize) {
    let mut rng = Rng(0xE703_7ED1_A0B4_28DB);
    let alphabet: Vec<char> =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_+/= \n"
            .chars()
            .collect();
    for i in 0..(30_000 * mult) {
        let s: String = (0..rng.below(100))
            .map(|_| alphabet[rng.below(alphabet.len())])
            .collect();
        if let Ok(bytes) = base64url::decode(&s, 1 << 20) {
            assert_eq!(
                base64url::encode(&bytes),
                s,
                "#{i}: base64url accepted non-canonical {s:?}"
            );
        }
        if let Ok(bytes) = base64::decode(&s, 1 << 20) {
            assert_eq!(
                base64::encode(&bytes),
                s,
                "#{i}: base64 accepted non-canonical {s:?}"
            );
        }
    }
}

struct OneKey(ResolvedKey);

impl KeyResolver for OneKey {
    fn resolve(&self, _keyid: &str) -> Result<Option<ResolvedKey>, ResolveError> {
        Ok(Some(self.0.clone()))
    }
}

#[derive(Default)]
struct CountingStore(usize);

impl NonceStore for CountingStore {
    fn check_and_insert(
        &mut self,
        _: &str,
        _: &str,
        _: i64,
        _: i64,
    ) -> Result<bool, NonceStoreError> {
        self.0 += 1;
        Ok(true)
    }
}

fn mutated_signed_requests_never_verify_and_never_burn_a_nonce(mult: usize) {
    let s = Ed25519Signer::from_seed(&SecretSeed::from_bytes([0x44; 32]));
    let resolver = OneKey(ResolvedKey::new(s.public_key(), KeyKind::Device));
    let uri = "https://relay.example/fed/v1/inbox";
    let body = b"{\"hello\":1}".to_vec();
    let h = sign_request(
        &Request::new("POST", uri).body(&body),
        &s,
        "key-1",
        "nonce-1",
        NOW,
        &SignRequestOptions::new(),
    )
    .unwrap();
    let headers = [
        h.signature_input.clone(),
        h.signature.clone(),
        h.content_digest.clone(),
    ];
    let mut genuine = CountingStore::default();
    let hs = [
        ("Signature-Input", headers[0].as_str()),
        ("Signature", headers[1].as_str()),
        ("Content-Digest", headers[2].as_str()),
    ];
    assert!(verify_request(
        &Request::new("POST", uri).headers(&hs).body(&body),
        &resolver,
        &mut genuine,
        NOW,
        &VerifyRequestOptions::new(),
        &Ed25519Verifier
    )
    .is_ok());
    assert_eq!(genuine.0, 1);

    let mut rng = Rng(0x8EBC_6AF0_9C88_C6E3);
    let mut store = CountingStore::default();
    for i in 0..(4_000 * mult) {
        let mut parts = headers.clone();
        let mut b = body.clone();
        match rng.below(4) {
            which @ 0..=2 => {
                // overwrite one byte of one header value with another ASCII byte
                let mut v = parts[which].clone().into_bytes();
                let at = rng.below(v.len());
                v[at] = (rng.next() as u8) & 0x7f;
                parts[which] = String::from_utf8_lossy(&v).into_owned();
            }
            _ => {
                let at = rng.below(b.len());
                b[at] ^= 1 << rng.below(7);
            }
        }
        if parts == headers && b == body {
            continue; // the mutation was a no-op
        }
        let hs = [
            ("Signature-Input", parts[0].as_str()),
            ("Signature", parts[1].as_str()),
            ("Content-Digest", parts[2].as_str()),
        ];
        let r = verify_request(
            &Request::new("POST", uri).headers(&hs).body(&b),
            &resolver,
            &mut store,
            NOW,
            &VerifyRequestOptions::new(),
            &Ed25519Verifier,
        );
        assert!(r.is_err(), "#{i}: a mutated request verified: {parts:?}");
    }
    assert_eq!(
        store.0, 0,
        "a failed request must not reach the nonce store"
    );
}

fn oversized_signature_headers_are_refused_early(_mult: usize) {
    let s = Ed25519Signer::from_seed(&SecretSeed::from_bytes([0x44; 32]));
    let resolver = OneKey(ResolvedKey::new(s.public_key(), KeyKind::Device));
    let big_input = format!(
        "sig1=(\"@method\" \"@target-uri\" \"content-digest\");created=1;{}",
        "a".repeat(5000)
    );
    let big_sig = format!("sig1=:{}:", "A".repeat(2000));
    for (a, b) in [
        (big_input.as_str(), "sig1=:AAAA:"),
        ("sig1=()", big_sig.as_str()),
    ] {
        let hs = [
            ("Signature-Input", a),
            ("Signature", b),
            ("Content-Digest", "sha-256=:AAAA:"),
        ];
        let mut store = CountingStore::default();
        let r = verify_request(
            &Request::new("POST", "https://relay.example/x").headers(&hs),
            &resolver,
            &mut store,
            NOW,
            &VerifyRequestOptions::new(),
            &Ed25519Verifier,
        );
        assert!(r.is_err());
        assert_eq!(store.0, 0);
    }
}

fn local_matcher_survives_mutated_inputs(mult: usize) {
    use serde_json::{json, Value as J};
    let synthetic_did = |tag: u8, n: usize| {
        let mut bytes = [0u8; 32];
        bytes[0] = tag;
        bytes[24..32].copy_from_slice(&(n as u64).to_be_bytes());
        did_from_public_key(&classrupted_crypto::PublicKey::from_bytes(bytes))
    };
    let me_did = synthetic_did(0x01, 0);
    let blocked_did = synthetic_did(0x02, 0);
    let cand = |i: usize| {
        let owner = synthetic_did(0x10, i);
        json!({
            "ownerId": owner,
            "listingId": format!("0195aaaa-0000-7000-8000-{i:012x}"),
            "remoteRevision": 1,
            "cid": format!("cid-{i}"),
            "envelopes": [{"synthetic": true}],
            "projection": {
                "listingId": format!("0195aaaa-0000-7000-8000-{i:012x}"),
                "ownerId": owner,
                "revision": 1, "kind": "sell", "title": format!("Bicycle {i}"),
                "description": "A public description for testing.",
                "categoryId": "0195aaaa-0000-7000-8000-000000000384",
                "condition": "good", "tags": ["bike"], "locale": "en", "regionCell": "u4pru",
                "barterOptIn": false, "availability": "available",
                "value": {"amount": "100", "currency": "CAD"},
                "expiresAt": "2026-11-26T00:01:00.000Z"
            },
            "observedAt": "2026-11-25T23:59:59.000Z",
            "conflicted": false,
            "evidenceCids": [format!("cid-{i}")]
        })
    };
    let junk: Vec<J> = vec![
        json!(null),
        json!(true),
        json!(-1),
        json!(1.5),
        json!(1e300),
        json!(""),
        json!("😀"),
        json!("a\u{0}b"),
        json!("é"),
        json!("e\u{301}"),
        json!("\u{200b}"),
        json!([]),
        json!({}),
        json!([[]]),
        json!({"a": {"b": {}}}),
        json!("x".repeat(500)),
        json!(9_007_199_254_740_993_u64),
    ];
    // walk to a random leaf/member and replace it
    fn mutate(v: &mut J, rng: &mut Rng, junk: &[J]) {
        match v {
            J::Object(o) if !o.is_empty() && rng.below(3) != 0 => {
                let k = o.keys().nth(rng.below(o.len())).cloned().unwrap();
                if rng.below(5) == 0 {
                    o.remove(&k);
                } else {
                    mutate(o.get_mut(&k).unwrap(), rng, junk);
                }
            }
            J::Array(a) if !a.is_empty() && rng.below(3) != 0 => {
                let i = rng.below(a.len());
                mutate(&mut a[i], rng, junk);
            }
            other => *other = junk[rng.below(junk.len())].clone(),
        }
    }
    let to_value = |j: &J| parse_strict(&j.to_string(), &ParseOptions::default()).unwrap();
    let mut rng = Rng(0xC6A4_A793_5BD1_E995);
    let mut ok = 0_usize;
    for i in 0..(2_500 * mult) {
        let mut criteria = json!({"kind": "sell", "query": "bicycle", "regionCell": "u4pru"});
        let mut candidates = J::Array((0..4).map(cand).collect());
        let mut options = json!({"ownerId": &me_did, "now": 1_795_651_200_000_u64, "blockedOwners": [&blocked_did]});
        match rng.below(3) {
            0 => mutate(&mut criteria, &mut rng, &junk),
            1 => mutate(&mut candidates, &mut rng, &junk),
            _ => mutate(&mut options, &mut rng, &junk),
        }
        let r = match_local_candidates_value(
            &to_value(&criteria),
            &to_value(&candidates),
            &to_value(&options),
            &false,
            &UnicodeNfc,
        );
        match r {
            Ok(v) => {
                ok += 1;
                assert!(v.len() <= 128, "#{i}");
            }
            // the closed error set of CR-PROTO-0005 (never a panic, never another code)
            Err(e) => assert!(LocalMatchError::ALL.contains(&e), "#{i}: {e:?}"),
        }
    }
    assert!(ok > 50, "mutations should leave some inputs valid ({ok})");
}

fn synthetic_parser_is_total_for_random_bytes(mult: usize) {
    let mut rng = Rng(0xFF51_AFD7_ED55_8CCD);
    let parser = SyntheticParser::new();
    let digest = |b: &[u8]| sha256(b);
    let limits = [
        ParseLimits::PROTOCOL_DEFAULT,
        ParseLimits {
            max_input_bytes: 16,
            ..ParseLimits::PROTOCOL_DEFAULT
        },
        ParseLimits {
            max_output_bytes: 8,
            ..ParseLimits::PROTOCOL_DEFAULT
        },
        ParseLimits {
            max_steps: 3,
            ..ParseLimits::PROTOCOL_DEFAULT
        },
    ];
    for i in 0..(5_000 * mult) {
        let raw = rng.bytes(200);
        let l = &limits[rng.below(limits.len())];
        let media = if rng.below(4) == 0 {
            "text/plain"
        } else {
            SYNTHETIC_MEDIA_TYPE
        };
        let req = ParseRequest::new(&raw).with_media_type(media);
        match run_parser(&parser, &req, l, &mut StoppedClock, &digest) {
            Ok(out) => {
                assert_eq!(out.provenance().input_len(), raw.len(), "#{i}");
                assert_eq!(out.provenance().input_sha256(), &sha256(&raw), "#{i}");
                // the output is JSON text the strict codec accepts (CRP-IP-004)
                assert!(
                    parse_strict_bytes(out.document().json(), &ParseOptions::default()).is_ok(),
                    "#{i}"
                );
            }
            Err(e) => assert!(!e.reason().is_empty(), "#{i}"),
        }
    }
}

#[test]
fn strict_json_never_panics_and_accepted_values_are_canonical_fixed_points_default() {
    strict_json_never_panics_and_accepted_values_are_canonical_fixed_points(1);
}

#[test]
fn random_bytes_never_verify_as_envelopes_default() {
    random_bytes_never_verify_as_envelopes(1);
}

#[test]
fn mutated_valid_envelopes_never_verify_to_a_different_cid_default() {
    mutated_valid_envelopes_never_verify_to_a_different_cid(1);
}

#[test]
fn did_key_decoding_is_total_and_canonical_default() {
    did_key_decoding_is_total_and_canonical(1);
}

#[test]
fn base64_decoders_are_total_and_accept_only_canonical_text_default() {
    base64_decoders_are_total_and_accept_only_canonical_text(1);
}

#[test]
fn mutated_signed_requests_never_verify_and_never_burn_a_nonce_default() {
    mutated_signed_requests_never_verify_and_never_burn_a_nonce(1);
}

#[test]
fn oversized_signature_headers_are_refused_early_default() {
    oversized_signature_headers_are_refused_early(1);
}

#[test]
fn local_matcher_survives_mutated_inputs_default() {
    local_matcher_survives_mutated_inputs(1);
}

#[test]
fn synthetic_parser_is_total_for_random_bytes_default() {
    synthetic_parser_is_total_for_random_bytes(1);
}

#[test]
#[ignore = "heavy (10x): cargo test -p classrupted-conformance --test stress_hostile -- --ignored"]
fn all_hostile_tests_at_ten_times_the_iterations() {
    strict_json_never_panics_and_accepted_values_are_canonical_fixed_points(10);
    random_bytes_never_verify_as_envelopes(10);
    mutated_valid_envelopes_never_verify_to_a_different_cid(10);
    did_key_decoding_is_total_and_canonical(10);
    base64_decoders_are_total_and_accept_only_canonical_text(10);
    mutated_signed_requests_never_verify_and_never_burn_a_nonce(10);
    oversized_signature_headers_are_refused_early(10);
    local_matcher_survives_mutated_inputs(10);
    synthetic_parser_is_total_for_random_bytes(10);
}
