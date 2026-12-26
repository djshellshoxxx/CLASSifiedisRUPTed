//! Fixtures shared by the criterion benches (`benches/sdk.rs`) and their smoke tests.
//!
//! Every input is synthetic and derived from files that already exist in the repository
//! (`protocol/test-vectors/**`, the `packages/mutiny/benchmark.ts` generator); nothing is read from
//! the network or the clock. The `cargo test` suite of this crate re-checks each fixture against its
//! known answer, so a bench can never silently measure a broken input.
//!
//! This crate is a measurement harness (`publish = false`, no dependents): a broken fixture must abort
//! loudly, so the panic-family lints that protect the library crates are relaxed here on purpose.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "bench fixtures: a broken fixture must abort the run; not shipped, no dependents"
)]

use classrupted_codec::{canonicalize_bytes, parse_strict, CanonOptions, ParseOptions, Value};
use classrupted_core::created_at::parse_portable;
use classrupted_core::request::{KeyKind, NonceStore, NonceStoreError, ResolveError, ResolvedKey};
use classrupted_crypto::ed25519::Ed25519Signer;
use classrupted_crypto::{PublicKey, SecretSeed, Signer};
use classrupted_matching::cycle::MatchEdge;

/// `protocol/test-vectors/federation/envelope-golden.json` (RFC 8032 style public test seeds).
pub const GOLDEN_ENVELOPES: &str =
    include_str!("../../../../../protocol/test-vectors/federation/envelope-golden.json");
/// `protocol/test-vectors/federation/rfc9421.json`.
pub const RFC9421: &str =
    include_str!("../../../../../protocol/test-vectors/federation/rfc9421.json");

/// The input hash of the README benchmark (LCG seed 42, 1000 nodes, 5000 edges, `lmax` 5):
/// `packages/mutiny/README.md`, `CR-PROTO-0004` and vector `known-answer-benchmark-seed42`.
/// It is the digest of the sorted input edges and the resolved options (`MatchResult::input_hash`), not
/// the key of a ring.
pub const KNOWN_INPUT_HASH: &str = "kH-jkwCOzBUflsaqyt14kQqXI1GjYo6iHx0X8N36vOY";
/// `now` used by the matching vectors and by `packages/mutiny/benchmark.ts` (one day after the epoch).
pub const MATCH_NOW_MS: i64 = 86_400_000;

fn parse(text: &str) -> Value {
    parse_strict(text, &ParseOptions::default()).expect("fixture JSON parses strictly")
}

fn member<'a>(v: &'a Value, path: &[&str]) -> &'a Value {
    path.iter().fold(v, |v, k| {
        v.as_object()
            .and_then(|o| o.get(k))
            .unwrap_or_else(|| panic!("fixture member {k} missing"))
    })
}

/// Canonical JSON bytes of a golden envelope: `rootSigned`, `deviceSigned` or `relaySigned`.
pub fn golden_envelope_bytes(name: &str) -> Vec<u8> {
    let doc = parse(GOLDEN_ENVELOPES);
    canonicalize_bytes(
        member(&doc, &["federationEnvelopes", name]),
        &CanonOptions::default(),
    )
    .expect("golden envelope canonicalizes")
}

/// The golden envelope as a parsed value (`rootSigned`), for canonicalization benches.
pub fn golden_envelope_value() -> Value {
    member(
        &parse(GOLDEN_ENVELOPES),
        &["federationEnvelopes", "rootSigned"],
    )
    .clone()
}

/// The vector's injected clock (`2026-11-04T10:00:00.000Z`) in epoch milliseconds.
pub fn golden_now_ms() -> i64 {
    let doc = parse(GOLDEN_ENVELOPES);
    parse_portable(member(&doc, &["clock"]).as_str().expect("clock is text")).expect("clock parses")
}

/// A seed from the 64-hex-digit form used in the vector files.
pub fn seed_from_hex(hex: &str) -> SecretSeed {
    let bytes: Vec<u8> = (0..hex.len() / 2)
        .map(|i| u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).expect("hex"))
        .collect();
    SecretSeed::from_slice(&bytes).expect("32-byte seed")
}

/// The golden root signer (author of `rootSigned`).
pub fn golden_root_signer() -> Ed25519Signer {
    let doc = parse(GOLDEN_ENVELOPES);
    let hex = member(&doc, &["keys", "root", "seedHex"])
        .as_str()
        .expect("seedHex");
    Ed25519Signer::from_seed(&seed_from_hex(hex))
}

/// A request from the RFC 9421 golden vector `classrupDeviceRequest`, ready to verify.
pub struct RequestFixture {
    /// HTTP method.
    pub method: String,
    /// Absolute target URI.
    pub target_uri: String,
    /// `Signature-Input`, `Signature`, `Content-Digest`.
    pub headers: Vec<(String, String)>,
    /// Request body.
    pub body: Vec<u8>,
    /// The signing instant, also used as the verifier's clock.
    pub now_ms: i64,
    /// The key id (a `did:key`).
    pub keyid: String,
    /// The signer's public key.
    pub public_key: PublicKey,
    /// The nonce used when signing.
    pub nonce: String,
}

/// Loads [`RequestFixture`].
pub fn request_fixture() -> RequestFixture {
    let doc = parse(RFC9421);
    let d = member(&doc, &["classrupDeviceRequest"]);
    let text = |k: &str| member(d, &[k]).as_str().expect("text member").to_owned();
    let signer = Ed25519Signer::from_seed(&seed_from_hex(&text("seedHex")));
    RequestFixture {
        method: text("method"),
        target_uri: text("targetUri"),
        headers: vec![
            ("Signature-Input".to_owned(), text("signatureInput")),
            ("Signature".to_owned(), text("signature")),
            ("Content-Digest".to_owned(), text("contentDigest")),
        ],
        body: text("body").into_bytes(),
        now_ms: member(d, &["nowMs"]).as_integer().expect("nowMs"),
        keyid: text("keyid"),
        public_key: signer.public_key(),
        nonce: text("nonce"),
    }
}

impl RequestFixture {
    /// The key resolver for [`classrupted_core::request::verify_request`].
    pub fn resolver(&self) -> impl Fn(&str) -> Result<Option<ResolvedKey>, ResolveError> + '_ {
        move |keyid| {
            Ok((keyid == self.keyid).then(|| ResolvedKey::new(self.public_key, KeyKind::Device)))
        }
    }
}

/// A nonce store that never reports a replay, so one signed request can be verified in a loop.
/// Bench-only: it measures the verification path, not replay memory.
#[derive(Clone, Copy, Debug, Default)]
pub struct FreshNonces;

impl NonceStore for FreshNonces {
    fn check_and_insert(
        &mut self,
        _: &str,
        _: &str,
        _: i64,
        _: i64,
    ) -> Result<bool, NonceStoreError> {
        Ok(true)
    }
}

/// `packages/mutiny/benchmark.ts` generator: `nodes` parties named `pNNNN`, `edges` distinct directed
/// edges drawn with the 32-bit LCG `seed = seed * 1664525 + 1013904223` (`Math.imul`, `>>> 0`),
/// `random = seed / 2^32`, `from = floor(random * nodes)`, `to = floor(random * nodes)`.
pub fn lcg_edges(nodes: u32, edges: usize, seed: u32) -> Vec<MatchEdge> {
    let mut state = seed;
    let mut random = move || {
        state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        f64::from(state) / 4_294_967_296.0
    };
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::with_capacity(edges);
    while out.len() < edges {
        let from = (random() * f64::from(nodes)).floor() as u32;
        let to = (random() * f64::from(nodes)).floor() as u32;
        if from == to || !seen.insert((from, to)) {
            continue;
        }
        out.push(edge(&format!("p{from:04}"), &format!("p{to:04}")));
    }
    out
}

/// The benchmark's edge template: item `item-{g}`, listing `listing-{g}`, want `want-{r}`, 100 CAD.
pub fn edge(giver: &str, receiver: &str) -> MatchEdge {
    MatchEdge {
        giver_id: giver.to_owned(),
        receiver_id: receiver.to_owned(),
        inventory_item_id: format!("item-{giver}"),
        listing_cid: format!("listing-{giver}"),
        want_cid: format!("want-{receiver}"),
        receiver_offering_listing_cid: None,
        value_minor: "100".to_owned(),
        currency: "CAD".to_owned(),
        distance_bucket: 0,
        want_created_at: 0,
    }
}

/// One 3-party ring `a -> b -> c -> a`.
pub fn tiny_ring() -> Vec<MatchEdge> {
    vec![edge("a", "b"), edge("b", "c"), edge("c", "a")]
}

/// Circulant graph (the vector generator's `circulant` topology): party `i` gives to `i+1..=i+offsets`.
pub fn dense_circulant(nodes: usize, offsets: usize) -> Vec<MatchEdge> {
    (0..nodes)
        .flat_map(|i| {
            (1..=offsets)
                .map(move |k| edge(&format!("c{i:04}"), &format!("c{:04}", (i + k) % nodes)))
        })
        .collect()
}

/// A JSON document of about `target_bytes` canonical bytes: an array of small listing-like records
/// (strings, integers, a decimal, nested arrays), every key unique per object.
pub fn payload_json(target_bytes: usize) -> String {
    let mut out = String::from("[");
    let mut i = 0_u64;
    while out.len() < target_bytes {
        if i > 0 {
            out.push(',');
        }
        out.push_str(&format!(
            "{{\"id\":{i},\"title\":\"Item number {i} with a moderately long descriptive title\",\"price\":{}.{:02},\"tags\":[\"alpha\",\"beta\",\"gamma{}\"],\"seller\":{{\"did\":\"did:key:z6Mk{i:040}\",\"rating\":{}}},\"note\":\"caf\\u00e9 \\\"quoted\\\" line\\nbreak\"}}",
            i % 997,
            i % 100,
            i % 7,
            i % 5
        ));
        i += 1;
    }
    out.push(']');
    out
}

fn synthetic_did(tag: u8, n: usize) -> String {
    let mut bytes = [0u8; 32];
    bytes[0] = tag;
    bytes[24..32].copy_from_slice(&(n as u64).to_be_bytes());
    classrupted_crypto::did_from_public_key(&PublicKey::from_bytes(bytes))
}

/// Criteria, candidates and options for the local matcher: `rows` retained listings (alternating
/// `sell`/`wanted`, 8 owners), a criteria with query, kind, region prefix and price ceiling.
pub fn local_match_fixture(rows: usize) -> (Value, Value, Value) {
    let me = synthetic_did(0x01, 0);
    let candidates: Vec<String> = (0..rows)
        .map(|n| {
            let owner = synthetic_did(0x02, n % 8);
            let id = format!("0195aaaa-0000-7000-8000-{n:012}");
            let kind = if n % 2 == 0 { "sell" } else { "wanted" };
            let value = if kind == "sell" {
                format!(",\"value\":{{\"amount\":\"{}\",\"currency\":\"CAD\"}}", 50 + n)
            } else {
                String::new()
            };
            format!(
                "{{\"ownerId\":\"{owner}\",\"listingId\":\"{id}\",\"remoteRevision\":1,\"cid\":\"cid-{n}\",\"envelopes\":[{{\"synthetic\":true}}],\"projection\":{{\"listingId\":\"{id}\",\"ownerId\":\"{owner}\",\"revision\":1,\"kind\":\"{kind}\",\"title\":\"Bicycle {n}\",\"description\":\"A public description for testing.\",\"categoryId\":\"0195aaaa-0000-7000-8000-000000000384\",\"condition\":\"good\",\"tags\":[\"bike\"],\"locale\":\"en\",\"regionCell\":\"u4pru\",\"barterOptIn\":false,\"availability\":\"available\"{value},\"expiresAt\":\"2026-11-26T00:01:00.000Z\"}},\"observedAt\":\"2026-11-25T23:59:59.000Z\",\"conflicted\":false,\"evidenceCids\":[\"cid-{n}\"]}}"
            )
        })
        .collect();
    let criteria = parse("{\"query\":\"bike\",\"kind\":\"sell\",\"regionCell\":\"u4pr\",\"price\":{\"currency\":\"CAD\",\"max\":\"1000\"}}");
    let candidates = parse(&format!("[{}]", candidates.join(",")));
    let options = parse(&format!("{{\"ownerId\":\"{me}\",\"now\":1795651200000}}"));
    (criteria, candidates, options)
}

/// Complete digraph on `nodes` parties: worst case for hitting the 500-candidate cap.
pub fn complete_digraph(nodes: usize) -> Vec<MatchEdge> {
    let mut out = Vec::with_capacity(nodes.saturating_mul(nodes.saturating_sub(1)));
    for i in 0..nodes {
        for j in 0..nodes {
            if i != j {
                out.push(edge(&format!("p{i:03}"), &format!("p{j:03}")));
            }
        }
    }
    out
}

/// Criteria, candidates and options exercising the adversarial local-matching path:
/// 128 rows with 5,000-code-point descriptions alternating `Σ` (`U+03A3`) and combining dot above
/// (`U+0307`), 2,000 blocked owners, and 78-digit decimal prices.
pub fn local_match_unicode_adversarial_fixture(rows: usize) -> (Value, Value, Value) {
    let me = synthetic_did(0x01, 0);
    let desc = "\u{03A3}\u{0307}".repeat(2500);
    let max_price = "9".repeat(78);
    let min_price = format!("1{}", "0".repeat(77));
    let blocked: Vec<String> = (0..2000)
        .map(|i| format!("\"{}\"", synthetic_did(0x03, i)))
        .collect();
    let candidates: Vec<String> = (0..rows)
        .map(|n| {
            let owner = synthetic_did(0x04, n);
            let id = format!("0195aaaa-0000-7000-8000-{n:012}");
            format!(
                "{{\"ownerId\":\"{owner}\",\"listingId\":\"{id}\",\"remoteRevision\":1,\"cid\":\"cid-{n}\",\"envelopes\":[{{\"synthetic\":true}}],\"projection\":{{\"listingId\":\"{id}\",\"ownerId\":\"{owner}\",\"revision\":1,\"kind\":\"sell\",\"title\":\"Greek Sigma {n}\",\"description\":\"{desc}\",\"categoryId\":\"0195aaaa-0000-7000-8000-000000000384\",\"condition\":\"good\",\"tags\":[\"sigma\"],\"locale\":\"en\",\"regionCell\":\"u4pru\",\"barterOptIn\":false,\"availability\":\"available\",\"value\":{{\"amount\":\"{max_price}\",\"currency\":\"CAD\"}},\"expiresAt\":\"2026-11-26T00:01:00.000Z\"}},\"observedAt\":\"2026-11-25T23:59:59.000Z\",\"conflicted\":false,\"evidenceCids\":[\"cid-{n}\"]}}"
            )
        })
        .collect();
    let criteria = parse(&format!(
        "{{\"query\":\"\u{03C3}\u{0307}\",\"kind\":\"sell\",\"regionCell\":\"u4pr\",\"price\":{{\"currency\":\"CAD\",\"min\":\"{min_price}\",\"max\":\"{max_price}\"}}}}"
    ));
    let candidates = parse(&format!("[{}]", candidates.join(",")));
    let options = parse(&format!(
        "{{\"ownerId\":\"{me}\",\"now\":1795651200000,\"blockedOwners\":[{}]}}",
        blocked.join(",")
    ));
    (criteria, candidates, options)
}

#[cfg(test)]
mod tests {
    use super::*;
    use classrupted_core::request::{verify_request, Request, VerifyRequestOptions};
    use classrupted_core::{verify_envelope_bytes, Profile, VerifyOptions};
    use classrupted_crypto::ed25519::Ed25519Verifier;
    use classrupted_matching::cycle::{
        discover_cycles, FixedClock, MatchLimits, MatchOptions, Truncation,
    };
    use classrupted_matching::local::{match_local_candidates_value, NeverCancelled, UnicodeNfc};

    #[test]
    fn golden_envelopes_verify_in_both_profiles() {
        for name in ["rootSigned", "deviceSigned", "relaySigned"] {
            for profile in [Profile::Compat, Profile::Portable] {
                let opts = VerifyOptions::new(golden_now_ms()).profile(profile);
                let ok =
                    verify_envelope_bytes(&golden_envelope_bytes(name), &opts, &Ed25519Verifier);
                assert!(ok.is_ok(), "{name} {profile:?}: {ok:?}");
            }
        }
    }

    #[test]
    fn golden_request_verifies() {
        let f = request_fixture();
        let headers: Vec<(&str, &str)> = f
            .headers
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        let req = Request::new(&f.method, &f.target_uri)
            .headers(&headers)
            .body(&f.body);
        let resolver = f.resolver();
        let ok = verify_request(
            &req,
            &resolver,
            &mut FreshNonces,
            f.now_ms,
            &VerifyRequestOptions::new(),
            &Ed25519Verifier,
        );
        assert_eq!(ok.expect("golden request verifies").keyid, f.keyid);
    }

    #[test]
    fn readme_benchmark_known_answer() {
        let edges = lcg_edges(1000, 5000, 42);
        assert_eq!(edges.len(), 5000);
        let options = MatchOptions {
            lmax: Some(5),
            ..MatchOptions::new(MATCH_NOW_MS)
        };
        let r = discover_cycles(
            &edges,
            &options,
            &MatchLimits::PROTOCOL_DEFAULT,
            &mut FixedClock(0.0),
        )
        .expect("benchmark input is valid");
        assert_eq!(r.input_hash, KNOWN_INPUT_HASH);
        assert_eq!(
            (
                r.stats.nodes,
                r.stats.edges,
                r.stats.expansions,
                r.stats.cycles_found
            ),
            (1000, 5000, 100_000, 119)
        );
        assert_eq!(r.stats.truncated, Truncation::Expansions);
        assert_eq!(r.suggestions.len(), 20);
    }

    #[test]
    fn tiny_and_dense_graphs() {
        let options = MatchOptions {
            lmax: Some(5),
            ..MatchOptions::new(MATCH_NOW_MS)
        };
        let limits = MatchLimits::PROTOCOL_DEFAULT;
        let tiny = discover_cycles(&tiny_ring(), &options, &limits, &mut FixedClock(0.0)).unwrap();
        assert_eq!(tiny.suggestions.len(), 1);
        assert_eq!(tiny.suggestions[0].legs.len(), 3);
        let dense = discover_cycles(
            &dense_circulant(24, 8),
            &options,
            &limits,
            &mut FixedClock(0.0),
        )
        .unwrap();
        assert_eq!(dense.stats.edges, 192);
        assert!(!dense.suggestions.is_empty());
    }

    #[test]
    fn payload_is_about_256_kib_and_round_trips() {
        let text = payload_json(256 * 1024);
        assert!(
            (256 * 1024..258 * 1024).contains(&text.len()),
            "{}",
            text.len()
        );
        let v = parse_strict(&text, &ParseOptions::default()).unwrap();
        let canon = canonicalize_bytes(&v, &CanonOptions::default()).unwrap();
        assert!(canon.len() > 200 * 1024);
    }

    #[test]
    fn local_matcher_fixture_has_128_rows_and_matches() {
        let (criteria, candidates, options) = local_match_fixture(128);
        assert_eq!(candidates.as_array().unwrap().len(), 128);
        let found = match_local_candidates_value(
            &criteria,
            &candidates,
            &options,
            &NeverCancelled,
            &UnicodeNfc,
        )
        .unwrap();
        // 64 `sell` rows with price 50 + n <= 1000 and a matching query/region.
        assert_eq!(found.len(), 64);
    }

    #[test]
    fn large_and_dense_cap_and_unicode_adversarial_fixtures() {
        let limits = MatchLimits::PROTOCOL_DEFAULT;
        let opts = MatchOptions {
            lmax: Some(5),
            ..MatchOptions::new(MATCH_NOW_MS)
        };
        let cap_edges = lcg_edges(2000, 20_000, 99);
        let cap = discover_cycles(&cap_edges, &opts, &limits, &mut FixedClock(0.0)).unwrap();
        assert_eq!((cap.stats.nodes, cap.stats.edges), (2000, 20_000));
        assert_eq!(cap.input_hash.len(), 43);

        let dense_opts = MatchOptions {
            lmax: Some(8),
            ..MatchOptions::new(MATCH_NOW_MS)
        };
        let dense = discover_cycles(
            &complete_digraph(12),
            &dense_opts,
            &limits,
            &mut FixedClock(0.0),
        )
        .unwrap();
        assert_eq!(dense.stats.cycles_found, 500);
        assert_eq!(dense.stats.truncated, Truncation::Results);

        let (criteria, candidates, options) = local_match_unicode_adversarial_fixture(128);
        assert_eq!(candidates.as_array().unwrap().len(), 128);
        let found = match_local_candidates_value(
            &criteria,
            &candidates,
            &options,
            &NeverCancelled,
            &UnicodeNfc,
        )
        .unwrap();
        assert_eq!(found.len(), 128);
    }
}
