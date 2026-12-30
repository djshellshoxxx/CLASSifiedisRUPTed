//! Stable-toolchain replay: every committed corpus input and regression reproducer is run through the
//! target's invariant function. `cargo test --no-default-features` (no libFuzzer, no nightly).

use std::fs;
use std::path::Path;

fn replay_dir(name: &str, f: fn(&[u8]), dir: &Path) -> usize {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut n = 0;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file() {
            let data = fs::read(&path).expect("readable input");
            f(&data);
            n += 1;
        }
    }
    let _ = name;
    n
}

#[test]
fn corpus_and_regressions_replay() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut total = 0;
    for (name, f) in classrupted_fuzz::TARGETS {
        total += replay_dir(name, *f, &root.join("corpus").join(name));
        total += replay_dir(name, *f, &root.join("regressions").join(name));
    }
    eprintln!("replayed {total} inputs");
}

/// Hand-written inputs that must never panic (also a smoke test when the corpus is empty).
#[test]
fn smoke_inputs() {
    for (_, f) in classrupted_fuzz::TARGETS {
        for input in [
            &b""[..],
            &[0u8; 1],
            &[0xff; 3],
            &[0u8; 300],
            &[0xffu8; 300],
            b"{\"a\":[1,2,{\"b\":null}]}",
        ] {
            f(input);
        }
    }
}

/// R2-match-F1: `run_parser` checks the bounds of the returned document (depth first, then node
/// count) before its final time check, and the `parser_registry` oracle for the never-charging
/// `sleeper` has three expected outcomes accordingly. The corpus happens to hit them; this pins one
/// input per branch plus the both-zero order case (also committed as
/// `regressions/parser_registry/sleeper-*`), and checks
/// against the executor itself that each input really lands in the branch it is named for, so the
/// oracle's guard cannot silently stop matching.
///
/// Input layout (`src/reader.rs`, `src/parser.rs`): `[input output depth nodes steps time] [clock]
/// [parser] [pad] [media]`, then `text` and `bytes` as `u16` length 0, then the (empty) input.
/// Selector bytes index the limit tables of `parser_registry`: input `3` = 256, output `2` = 16,
/// depth `0` = 0 / `3` = 32, nodes `0` = 0 / `4` = 100, steps `4` = 100,000,000, time `0` = 0;
/// parser `3` = `sleeper`.
#[test]
fn sleeper_oracle_depth_and_node_branches_are_replayed() {
    use classrupted_parser_api::{
        registry, Capabilities, ParseContext, ParseError, ParseLimits, ParseRequest, Parser,
        Registry, UntrustedDocument,
    };

    struct Sleeper;
    impl Parser for Sleeper {
        fn id(&self) -> &str {
            "sleeper"
        }
        fn version(&self) -> &str {
            "0.0.1"
        }
        fn capabilities(&self) -> Capabilities {
            Capabilities {
                media_types: &[],
                max_input_bytes: None,
            }
        }
        fn parse(
            &self,
            _: &ParseRequest<'_>,
            _: &mut ParseContext<'_>,
        ) -> Result<UntrustedDocument, ParseError> {
            Ok(UntrustedDocument::new("sleeper/v1", b"{}".to_vec()))
        }
    }

    let input = |depth: u8, nodes: u8| vec![3, 2, depth, nodes, 4, 0, 0, 3, 0, 0, 0, 0, 0, 0];
    let outcome = |max_depth: usize, max_nodes: usize| {
        let limits = ParseLimits {
            max_input_bytes: 256,
            max_output_bytes: 16,
            max_depth,
            max_nodes,
            max_steps: 100_000_000,
            time_budget_ms: 0,
        };
        let parsers = registry().with(Sleeper);
        let mut clock = || 0_u64;
        parsers.parse(
            "sleeper",
            &ParseRequest::new(b""),
            &limits,
            &mut clock,
            &|b: &[u8]| classrupted_crypto::sha256(b),
        )
    };
    let cases = [
        // max_depth == 0: the document `{}` is already one level too deep.
        (input(0, 4), outcome(0, 100), ParseError::DepthExceeded),
        // both zero: depth is checked first, so it is the one reported (the order pinned here).
        (input(0, 0), outcome(0, 0), ParseError::DepthExceeded),
        // max_depth >= 1 and max_nodes == 0: depth passes, the one node is over.
        (input(3, 0), outcome(32, 0), ParseError::NodeLimitExceeded),
        // both bounds hold: only the zero time budget is left.
        (
            input(3, 4),
            outcome(32, 100),
            ParseError::TimeBudgetExceeded,
        ),
    ];
    for (bytes, got, want) in cases {
        assert_eq!(got, Err(want), "executor outcome for {want:?}");
        classrupted_fuzz::parser_registry(&bytes);
    }
}

/// Documented quirk (inherited from the TypeScript oracle, `primitives.ts` L369): with `reject_floats`
/// the parser accepts the integer literal `1234567890123456789012` but its canonical text
/// `1.2345678901234568e+21` contains a `.`, which the same parser then rejects. The `codec_parse`
/// target therefore re-parses without `reject_floats`; this test pins the behaviour so a change in
/// either direction is noticed.
#[test]
fn reject_floats_canonical_text_quirk_is_pinned() {
    use classrupted_codec::{canonicalize, parse_strict, CanonOptions, CodecError, ParseOptions};
    let strict = ParseOptions {
        reject_floats: true,
        ..ParseOptions::default()
    };
    let value = parse_strict("1234567890123456789012", &strict).expect("integer literal accepted");
    let canon = canonicalize(
        &value,
        &CanonOptions {
            reject_floats: true,
            ..CanonOptions::default()
        },
    )
    .expect("integral");
    assert_eq!(canon, "1.2345678901234568e+21");
    assert_eq!(
        parse_strict(&canon, &strict),
        Err(CodecError::FloatNotAllowed)
    );
    assert_eq!(parse_strict(&canon, &ParseOptions::default()), Ok(value));
}

/// Documented quirk (inherited from the TypeScript pair, `http-sig.ts` L303/L398 vs `signRequest`):
/// `sign_request` does not bound the `Signature-Input` it builds, `verify_request` rejects one over
/// 4096 UTF-16 units. A signer that picks an enormous nonce or key id produces a request its own
/// verifier refuses (fail closed, never accepted). `request_verify` caps the nonce so it does not trip
/// over this; the test pins it. Reproducer shape: `regressions/request_verify/oversized-nonce-*`.
#[test]
fn oversized_signature_input_signs_but_does_not_verify() {
    use classrupted_core::request::{
        sign_request, verify_request, KeyKind, NonceStore, NonceStoreError, Request, RequestReason,
        ResolvedKey, SignRequestOptions, VerifyRequestOptions,
    };
    use classrupted_crypto::ed25519::{Ed25519Signer, Ed25519Verifier};
    use classrupted_crypto::{SecretSeed, Signer};

    struct Always;
    impl NonceStore for Always {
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
    let signer = Ed25519Signer::from_seed(&SecretSeed::from_bytes([9; 32]));
    let now = 1_793_786_400_000;
    let uri = "https://relay.example/fed/v1/inbox";
    let verify = |nonce: &str| {
        let req = Request::new("POST", uri).body(b"{}");
        let signed = sign_request(&req, &signer, "k", nonce, now, &SignRequestOptions::new())
            .expect("signs");
        let headers = [
            ("Signature-Input", signed.signature_input.as_str()),
            ("Signature", signed.signature.as_str()),
            ("Content-Digest", signed.content_digest.as_str()),
        ];
        let key = ResolvedKey::new(signer.public_key(), KeyKind::Device);
        let resolver = move |_: &str| Ok(Some(key.clone()));
        verify_request(
            &req.headers(&headers),
            &resolver,
            &mut Always,
            now,
            &VerifyRequestOptions::new(),
            &Ed25519Verifier,
        )
    };
    assert!(verify("short-nonce").is_ok());
    let err = verify(&"a".repeat(4100)).expect_err("oversized Signature-Input is refused");
    assert_eq!(
        err.reason(),
        None,
        "refused before any reason is assigned: {err}"
    );
    let _ = RequestReason::BadSignature;
}

/// Strict Ed25519 regression invariants (CRP-SIG-003..005):
/// - S + L malleability rejected;
/// - all 8 canonical small-order points rejected as A and as R;
/// - non-canonical point encodings rejected;
/// - mixed-order (torsion) public key A = aB + T where cofactorless equation holds rejected
///   with `PublicKeyNotTorsionFree`.
#[test]
fn ed25519_malleability_small_order_and_torsion_rejected() {
    use classrupted_crypto::ed25519::{public_key_from_seed, sign, verify_strict};
    use classrupted_crypto::{CryptoError, SecretSeed, VerifyFailure};

    const L_LE: [u8; 32] = [
        0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde,
        0x14, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x10,
    ];
    // CRP-SIG-005: the 8 canonical small-order encodings.
    const SMALL_ORDER: [[u8; 32]; 8] = [
        [
            0x01, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            0, 0, 0, 0,
        ],
        [
            0xec, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
            0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
            0xff, 0xff, 0xff, 0x7f,
        ],
        [
            0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            0, 0, 0, 0,
        ],
        [
            0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            0, 0, 0, 0x80,
        ],
        [
            0xc7, 0x17, 0x6a, 0x70, 0x3d, 0x4d, 0xd8, 0x4f, 0xba, 0x3c, 0x0b, 0x76, 0x0d, 0x10,
            0x67, 0x0f, 0x2a, 0x20, 0x53, 0xfa, 0x2c, 0x39, 0xcc, 0xc6, 0x4e, 0xc7, 0xfd, 0x77,
            0x92, 0xac, 0x03, 0x7a,
        ],
        [
            0xc7, 0x17, 0x6a, 0x70, 0x3d, 0x4d, 0xd8, 0x4f, 0xba, 0x3c, 0x0b, 0x76, 0x0d, 0x10,
            0x67, 0x0f, 0x2a, 0x20, 0x53, 0xfa, 0x2c, 0x39, 0xcc, 0xc6, 0x4e, 0xc7, 0xfd, 0x77,
            0x92, 0xac, 0x03, 0xfa,
        ],
        [
            0x26, 0xe8, 0x95, 0x8f, 0xc2, 0xb2, 0x27, 0xb0, 0x45, 0xc3, 0xf4, 0x89, 0xf2, 0xef,
            0x98, 0xf0, 0xd5, 0xdf, 0xac, 0x05, 0xd3, 0xc6, 0x33, 0x39, 0xb1, 0x38, 0x02, 0x88,
            0x6d, 0x53, 0xfc, 0x05,
        ],
        [
            0x26, 0xe8, 0x95, 0x8f, 0xc2, 0xb2, 0x27, 0xb0, 0x45, 0xc3, 0xf4, 0x89, 0xf2, 0xef,
            0x98, 0xf0, 0xd5, 0xdf, 0xac, 0x05, 0xd3, 0xc6, 0x33, 0x39, 0xb1, 0x38, 0x02, 0x88,
            0x6d, 0x53, 0xfc, 0x85,
        ],
    ];

    let seed = SecretSeed::from_bytes([7; 32]);
    let pk = public_key_from_seed(&seed);
    let msg = b"classrupted strict ed25519 regression";
    let sig = sign(&seed, msg);
    assert_eq!(verify_strict(sig.as_bytes(), msg, pk.as_bytes()), Ok(()));

    // S + L malleability
    let mut s_plus_l = *sig.as_bytes();
    let mut carry = 0_u16;
    for i in 0..32 {
        let sum = u16::from(s_plus_l[32 + i]) + u16::from(L_LE[i]) + carry;
        s_plus_l[32 + i] = (sum & 0xff) as u8;
        carry = sum >> 8;
    }
    assert_eq!(carry, 0);
    assert!(matches!(
        verify_strict(&s_plus_l, msg, pk.as_bytes()),
        Err(CryptoError::VerificationFailed(
            VerifyFailure::ScalarHighBits | VerifyFailure::ScalarNotReduced
        ))
    ));

    // All 8 small-order points rejected as A and as R
    let mut r_sig = *sig.as_bytes();
    for pt in &SMALL_ORDER {
        assert_eq!(
            verify_strict(sig.as_bytes(), msg, pt),
            Err(CryptoError::VerificationFailed(
                VerifyFailure::PublicKeySmallOrder
            ))
        );
        r_sig[..32].copy_from_slice(pt);
        assert_eq!(
            verify_strict(&r_sig, msg, pk.as_bytes()),
            Err(CryptoError::VerificationFailed(VerifyFailure::RSmallOrder))
        );
    }

    // Non-canonical encodings (identity with sign bit; y = p)
    let mut neg_zero_id = SMALL_ORDER[0];
    neg_zero_id[31] |= 0x80;
    assert_eq!(
        verify_strict(sig.as_bytes(), msg, &neg_zero_id),
        Err(CryptoError::VerificationFailed(
            VerifyFailure::PublicKeyNonCanonical
        ))
    );
    let mut y_eq_p = [0xff_u8; 32];
    y_eq_p[0] = 0xed;
    y_eq_p[31] = 0x7f;
    assert_eq!(
        verify_strict(sig.as_bytes(), msg, &y_eq_p),
        Err(CryptoError::VerificationFailed(
            VerifyFailure::PublicKeyNonCanonical
        ))
    );

    // Mixed-order A = aB + T where cofactorless equation holds (vector mixedA-torsion1-equation-holds)
    let hex_decode = |s: &str| -> Vec<u8> {
        (0..s.len() / 2)
            .map(|i| u8::from_str_radix(&s[2 * i..2 * i + 2], 16).expect("hex"))
            .collect()
    };
    let mixed_pk = hex_decode("d831a16cea22e53da651082fe22bfb67ed2dcd4b3b9e18de39a3e3d59fd3cfb9");
    let mixed_msg = hex_decode("6d697865642d6f726465720d00");
    let mixed_sig = hex_decode(
        "b0fb75c7942f43b6d9d02dc035b0aeb0d87f94c50556eb77b09eca28d95c419e8239db66aa721051992354ff5ab039e19cfe27803a3d255e7344ebed51d1f90b",
    );
    assert_eq!(
        verify_strict(&mixed_sig, &mixed_msg, &mixed_pk),
        Err(CryptoError::VerificationFailed(
            VerifyFailure::PublicKeyNotTorsionFree
        ))
    );
}

/// Strict JSON codec regression invariants: lone surrogates, BOM policy, escape-normalized
/// duplicate keys, iterative depth bounds, and KD-04 raw byte vs UTF-16 length check.
#[test]
fn codec_surrogates_bom_depth_dup_keys_and_kd04_raw_limit() {
    use classrupted_codec::{
        parse_strict, parse_strict_bytes, BomPolicy, CodecError, ParseOptions, Value,
        ABSOLUTE_MAX_DEPTH,
    };

    let def = ParseOptions::default();

    // Lone / reversed surrogates rejected; valid pair accepted
    for bad in [
        "\"\\uD800\"",
        "\"\\uDC00\"",
        "\"\\uDC00\\uD800\"",
        "\"\\uD800\\u0041\"",
    ] {
        assert_eq!(parse_strict(bad, &def), Err(CodecError::LoneSurrogate));
    }
    assert_eq!(
        parse_strict("\"\\uD83D\\uDE00\"", &def),
        Ok(Value::String("\u{1F600}".to_owned()))
    );

    // UTF-8 BOM: Reject vs Strip; double BOM rejected even under Strip
    let bom_obj = [0xEF, 0xBB, 0xBF, b'{', b'}'];
    assert_eq!(
        parse_strict_bytes(&bom_obj, &def),
        Err(CodecError::ByteOrderMark)
    );
    let strip = ParseOptions {
        bom: BomPolicy::Strip,
        ..def
    };
    assert!(parse_strict_bytes(&bom_obj, &strip).is_ok());
    let double_bom = [0xEF, 0xBB, 0xBF, 0xEF, 0xBB, 0xBF, b'{', b'}'];
    assert_eq!(
        parse_strict_bytes(&double_bom, &strip),
        Err(CodecError::UnexpectedToken)
    );

    // Duplicate keys (including after \uXXXX unescaping)
    assert_eq!(
        parse_strict("{\"a\":1,\"\\u0061\":2}", &def),
        Err(CodecError::DuplicateKey)
    );

    // Depth bounds: default 32, ABSOLUTE_MAX_DEPTH=256, >256 InvalidOption, hostile 10_000 iterative
    let nested_33 = format!("{}0{}", "[".repeat(33), "]".repeat(33));
    assert_eq!(
        parse_strict(&nested_33, &def),
        Err(CodecError::DepthExceeded)
    );
    let opts_256 = ParseOptions {
        max_depth: ABSOLUTE_MAX_DEPTH,
        ..def
    };
    let nested_256 = format!(
        "{}0{}",
        "[".repeat(ABSOLUTE_MAX_DEPTH),
        "]".repeat(ABSOLUTE_MAX_DEPTH)
    );
    assert!(parse_strict(&nested_256, &opts_256).is_ok());
    let opts_257 = ParseOptions {
        max_depth: ABSOLUTE_MAX_DEPTH + 1,
        ..def
    };
    assert_eq!(parse_strict("0", &opts_257), Err(CodecError::InvalidOption));
    let hostile = "[".repeat(10_000);
    assert_eq!(parse_strict(&hostile, &def), Err(CodecError::DepthExceeded));

    // KD-04: byte entry point measures bytes, text entry point measures UTF-16 code units.
    // 50 x '€' (3 UTF-8 bytes, 1 UTF-16 unit) + 2 quotes = 152 bytes, 52 UTF-16 units.
    let euro = format!("\"{}\"", "\u{20AC}".repeat(50));
    assert_eq!(euro.len(), 152);
    let cap_128 = ParseOptions {
        max_raw_bytes: Some(128),
        ..def
    };
    assert_eq!(
        parse_strict_bytes(euro.as_bytes(), &cap_128),
        Err(CodecError::RawInputTooLarge)
    );
    assert!(parse_strict(&euro, &cap_128).is_ok());
}

/// Request signature regression invariants (CRP-SIG-043, CRP-SIG-060..062):
/// - replay refused after first accept;
/// - forged request does not burn the nonce;
/// - `@target-uri` cross-relay binding rejects a different destination URI;
/// - unavailable nonce store fails closed with `DEPENDENCY_UNAVAILABLE`;
/// - duplicate header names are ambiguous and fail closed.
#[test]
fn request_verify_replay_uri_binding_and_fail_closed_store() {
    use classrupted_core::request::{
        sign_request, verify_request, KeyKind, NonceStore, NonceStoreError, Request, RequestReason,
        ResolvedKey, SignRequestOptions, VerifyRequestOptions,
    };
    use classrupted_crypto::ed25519::{Ed25519Signer, Ed25519Verifier};
    use classrupted_crypto::{SecretSeed, Signer};
    use classrupted_types::ErrorCode;

    #[derive(Default)]
    struct PairStore {
        seen: Vec<(String, String)>,
        fail: bool,
    }
    impl NonceStore for PairStore {
        fn check_and_insert(
            &mut self,
            keyid: &str,
            nonce: &str,
            _: i64,
            _: i64,
        ) -> Result<bool, NonceStoreError> {
            if self.fail {
                return Err(NonceStoreError);
            }
            let pair = (keyid.to_owned(), nonce.to_owned());
            if self.seen.contains(&pair) {
                return Ok(false);
            }
            self.seen.push(pair);
            Ok(true)
        }
    }

    let signer = Ed25519Signer::from_seed(&SecretSeed::from_bytes([9; 32]));
    let now = 1_793_786_400_000;
    let uri_a = "https://relay-a.example/fed/v1/inbox";
    let uri_b = "https://relay-b.example/fed/v1/inbox";
    let body = b"{\"hello\":\"world\"}";
    let signed = sign_request(
        &Request::new("POST", uri_a).body(body),
        &signer,
        "dev-1",
        "nonce-abc",
        now,
        &SignRequestOptions::new(),
    )
    .expect("signs");

    let headers = [
        ("Signature-Input", signed.signature_input.as_str()),
        ("Signature", signed.signature.as_str()),
        ("Content-Digest", signed.content_digest.as_str()),
    ];
    let key = ResolvedKey::new(signer.public_key(), KeyKind::Device);
    let resolver = move |_: &str| Ok(Some(key.clone()));
    let opts = VerifyRequestOptions::new();

    // 1. Cross-relay URI mismatch rejected without burning nonce
    let mut store = PairStore::default();
    let wrong_uri = Request::new("POST", uri_b).headers(&headers).body(body);
    let err = verify_request(
        &wrong_uri,
        &resolver,
        &mut store,
        now,
        &opts,
        &Ed25519Verifier,
    )
    .expect_err("wrong target_uri must fail");
    assert_eq!(err.reason(), Some(RequestReason::BadSignature));
    assert!(
        store.seen.is_empty(),
        "forged/wrong-URI request burned nonce"
    );

    // 2. Duplicate Signature-Input header is ambiguous and rejected
    let dup_headers = [
        ("Signature-Input", signed.signature_input.as_str()),
        ("signature-input", signed.signature_input.as_str()),
        ("Signature", signed.signature.as_str()),
        ("Content-Digest", signed.content_digest.as_str()),
    ];
    let dup_req = Request::new("POST", uri_a).headers(&dup_headers).body(body);
    assert!(verify_request(
        &dup_req,
        &resolver,
        &mut store,
        now,
        &opts,
        &Ed25519Verifier
    )
    .is_err());
    assert!(store.seen.is_empty());

    // 3. Failing nonce store fails closed with DEPENDENCY_UNAVAILABLE
    store.fail = true;
    let good_req = Request::new("POST", uri_a).headers(&headers).body(body);
    let dep_err = verify_request(
        &good_req,
        &resolver,
        &mut store,
        now,
        &opts,
        &Ed25519Verifier,
    )
    .expect_err("failing store must fail closed");
    assert_eq!(dep_err.code(), ErrorCode::DependencyUnavailable);
    store.fail = false;

    // 4. Genuine request verifies once, then replay is rejected
    assert!(verify_request(
        &good_req,
        &resolver,
        &mut store,
        now,
        &opts,
        &Ed25519Verifier
    )
    .is_ok());
    assert_eq!(store.seen.len(), 1);
    let replay_err = verify_request(
        &good_req,
        &resolver,
        &mut store,
        now,
        &opts,
        &Ed25519Verifier,
    )
    .expect_err("replay must be rejected");
    assert_eq!(replay_err.reason(), Some(RequestReason::Replay));
}

/// Envelope security invariants: hand-built nesting >256 fails closed without stack overflow,
/// BOM rejected in Portable / accepted in Compat, and appended unsigned `__proto__` fails at VS10.
#[test]
fn envelope_depth_bom_and_proto_security_invariants() {
    use classrupted_codec::Value;
    use classrupted_core::{
        cid_of, sign_envelope, verify_envelope, verify_envelope_bytes, Envelope, EnvelopeDraft,
        Profile, Reason, SignOptions, VerifyOptions, VerifyStep,
    };
    use classrupted_crypto::ed25519::{Ed25519Signer, Ed25519Verifier};
    use classrupted_crypto::{did_from_public_key, SecretSeed, Signer};
    use classrupted_types::{ErrorCode, Limits};

    let signer = Ed25519Signer::from_seed(&SecretSeed::from_bytes([7; 32]));
    let author = did_from_public_key(&signer.public_key());
    let draft = EnvelopeDraft::new(
        "example/v1",
        author,
        "2026-11-04T10:00:00.000Z",
        1,
        Value::Null,
    );
    let env = sign_envelope(
        &draft,
        &signer,
        None,
        &SignOptions::new().profile(Profile::Portable),
    )
    .expect("signs");
    let canon = env
        .to_canonical_json(&Limits::PROTOCOL_DEFAULT)
        .expect("canonicalizes");

    // 1. Leading UTF-8 BOM: rejected in Portable (Reason::Bom), accepted in Compat
    let mut with_bom = vec![0xEF, 0xBB, 0xBF];
    with_bom.extend_from_slice(canon.as_bytes());
    let portable_err = verify_envelope_bytes(
        &with_bom,
        &VerifyOptions::new(0).profile(Profile::Portable),
        &Ed25519Verifier,
    )
    .expect_err("Portable must reject BOM");
    assert_eq!(portable_err.reason(), Some(Reason::Bom));
    assert!(verify_envelope_bytes(
        &with_bom,
        &VerifyOptions::new(0).profile(Profile::Compat),
        &Ed25519Verifier
    )
    .is_ok());

    // 2. Unsigned top-level `__proto__` appended (TS KD-56 / IR-014): SDK rejects at VS10 (cid mismatch)
    let mut tampered = canon.clone();
    assert_eq!(tampered.pop(), Some('}'));
    tampered.push_str(",\"__proto__\":\"injected\"}");
    for profile in [Profile::Compat, Profile::Portable] {
        let err = verify_envelope_bytes(
            tampered.as_bytes(),
            &VerifyOptions::new(0).profile(profile),
            &Ed25519Verifier,
        )
        .expect_err("appended __proto__ must be rejected");
        assert_eq!(err.code(), ErrorCode::FederationCidMismatch);
        assert_eq!(err.step(), Some(VerifyStep::Vs10));
    }

    // 3. Hand-built >256 nesting rejected iteratively before cloning/recursion
    let mut deep = Value::Null;
    for _ in 0..300 {
        deep = Value::Array(vec![deep]);
    }
    let deep_draft = EnvelopeDraft::new(
        "example/v1",
        did_from_public_key(&signer.public_key()),
        "2026-11-04T10:00:00.000Z",
        1,
        deep.clone(),
    );
    let sign_err = sign_envelope(&deep_draft, &signer, None, &SignOptions::new())
        .expect_err("over-deep draft rejected");
    assert_eq!(sign_err.reason(), Some(Reason::DepthExceeded));

    let mut obj = env.into_object();
    obj.insert("payload".to_owned(), deep);
    let deep_env = Envelope::from_object(obj);
    assert_eq!(
        cid_of(&deep_env, &Limits::PROTOCOL_DEFAULT)
            .expect_err("deep cid_of rejected")
            .reason(),
        Some(Reason::DepthExceeded)
    );
    assert_eq!(
        deep_env
            .to_canonical_json(&Limits::PROTOCOL_DEFAULT)
            .expect_err("deep to_canonical_json rejected")
            .reason(),
        Some(Reason::DepthExceeded)
    );
    assert_eq!(
        verify_envelope(&deep_env, &VerifyOptions::new(0), &Ed25519Verifier)
            .expect_err("deep verify_envelope rejected")
            .reason(),
        Some(Reason::DepthExceeded)
    );
}

/// Chain / tombstone / record-time regression invariants (CRP-ENV-070..073):
/// - gap buffer enforces fresh-author cap (5) and reanchors on gaps > 100;
/// - unseen tombstones enforce issuer (50) and tenant (1000) rate limits;
/// - record-time enforces the exact 10-minute future skew boundary.
#[test]
fn chain_buffer_tombstone_and_record_time_invariants() {
    use classrupted_codec::{Object, Value};
    use classrupted_core::chain::{
        check_record_time, decide, tombstone_effect, verify_chain_envelope, BufferedEntry,
        ChainError, ChainHead, ChainKey, ChainLink, ChainView, DecideContext, Decision,
        PendingTombstones, Receiver, RecordTimeError, TombstoneEffect, TombstoneError,
        TombstoneStatement, MAX_FUTURE_SKEW_MS, MAX_PENDING_TOMBSTONES_PER_ISSUER,
        MAX_PENDING_TOMBSTONES_PER_TENANT, TOMBSTONE_TYPE,
    };
    use classrupted_core::{sign_envelope, EnvelopeDraft, Profile, SignOptions, VerifyOptions};
    use classrupted_crypto::ed25519::{Ed25519Signer, Ed25519Verifier};
    use classrupted_crypto::{did_from_public_key, SecretSeed, Signer};

    let signer = Ed25519Signer::from_seed(&SecretSeed::from_bytes([11; 32]));
    let author = did_from_public_key(&signer.public_key());
    let now_ms = 1_793_786_400_000_i64;
    let key = ChainKey {
        author: author.clone(),
        signer_key: author.clone(),
        stream: "pub".to_owned(),
    };

    let make_link = |seq: u64, prev: Option<&str>| {
        let ext =
            Object::from_members(vec![("stream".to_owned(), Value::String("pub".to_owned()))])
                .expect("ext");
        let mut draft = EnvelopeDraft::new(
            "example/v1",
            author.clone(),
            "2026-11-04T10:00:00.000Z",
            seq,
            Value::Null,
        )
        .ext(ext);
        if let Some(p) = prev {
            draft = draft.prev(p);
        }
        let env = sign_envelope(
            &draft,
            &signer,
            None,
            &SignOptions::new().profile(Profile::Portable),
        )
        .expect("signs");
        let (link, _verified) = verify_chain_envelope(
            &env,
            &VerifyOptions::new(now_ms).profile(Profile::Portable),
            &Ed25519Verifier,
        )
        .expect("verifies");
        link
    };

    // 1. Gap > 100 triggers Reanchor instead of buffering.
    let v_big_gap = make_link(103, Some("sha256-prev"));
    let view_gap = ChainView {
        head: Some(ChainHead {
            seq: 1,
            cid: "sha256-head".to_owned(),
        }),
        ..ChainView::default()
    };
    let ctx = DecideContext {
        source: "relay:a",
        now_ms,
    };
    let decision = decide(&v_big_gap, &view_gap, &ctx).expect("decide succeeds");
    assert!(matches!(decision, Decision::Reanchor { .. }));

    // 2. Fresh author cap (5 buffered entries) fails closed with BufferFull.
    let v_buf = make_link(10, Some("sha256-p9"));
    let buffered: Vec<BufferedEntry> = (0..5)
        .map(|i| BufferedEntry {
            id: format!("b-{i}"),
            link: ChainLink::assume_verified(
                format!("sha256-b-{i}"),
                key.clone(),
                3 + i as u64,
                Some(format!("sha256-p-{}", 2 + i)),
            )
            .expect("valid link"),
            source: "relay:a".to_owned(),
            is_fresh_author: true,
            received_at_ms: now_ms - 1000 + i as i64,
            buffered_until_ms: now_ms + 86_400_000,
            held_on_fork: false,
        })
        .collect();
    let view_full = ChainView {
        head: Some(ChainHead {
            seq: 1,
            cid: "sha256-head".to_owned(),
        }),
        author_anchored_at_ms: Some(now_ms - 1_000),
        author_accepted_count: 1,
        buffered,
        ..ChainView::default()
    };
    assert!(matches!(
        decide(&v_buf, &view_full, &ctx),
        Err(ChainError::BufferFull { .. })
    ));

    // 3. Unseen tombstone rate-limit boundaries (50/issuer, 1000/tenant) and exact 10m future skew.
    let base_stmt = TombstoneStatement {
        envelope_type: TOMBSTONE_TYPE,
        author: &author,
        signer_key: &author,
        signer_authorized: true,
        signer_is_relay: false,
    };
    assert_eq!(
        tombstone_effect(
            &base_stmt,
            None,
            Receiver::Vault,
            PendingTombstones {
                issuer: MAX_PENDING_TOMBSTONES_PER_ISSUER - 1,
                tenant: MAX_PENDING_TOMBSTONES_PER_TENANT - 1,
            }
        ),
        Ok(TombstoneEffect::PendingTarget)
    );
    assert_eq!(
        tombstone_effect(
            &base_stmt,
            None,
            Receiver::Vault,
            PendingTombstones {
                issuer: MAX_PENDING_TOMBSTONES_PER_ISSUER,
                tenant: 0,
            }
        ),
        Err(TombstoneError::PendingLimit)
    );

    assert_eq!(
        check_record_time(now_ms + MAX_FUTURE_SKEW_MS, now_ms, None, false),
        Ok(())
    );
    assert_eq!(
        check_record_time(now_ms + MAX_FUTURE_SKEW_MS + 1, now_ms, None, false),
        Err(RecordTimeError::InFuture)
    );
}

/// Matching ranking & cycle wire regression invariants:
/// - `audit_page` rejects invalid `page_size` with `InvalidAuditOption` and enforces `promo_limit = 0`;
/// - document IDs count Unicode scalar values (`1..=200`), so 200 astral emoji pass and 201 fail;
/// - cycle & ranking wire codecs fail closed on unknown fields and round-trip valid structures.
#[test]
fn matching_ranking_and_cycle_wire_invariants() {
    use classrupted_codec::{parse_strict, ParseOptions};
    use classrupted_matching::cycle::{
        edge_from_value, edge_to_value, score_from_value, score_to_value, CycleScore, MatchEdge,
    };
    use classrupted_matching::ranking::{
        audit_page, audit_page_value, rank_candidates, DistanceBucket, FairnessAuditOptions,
        FairnessAuditViolationCode, RankCandidate, RankingError, RerankedItem, ScoreContext,
        DEFAULT_RANKING_CONFIG,
    };

    // 1. 200 astral code points accepted (400 UTF-16 units), 201 rejected.
    let now_ms = 1_795_651_200_000_i64;
    let ctx = ScoreContext {
        now: now_ms,
        has_text: false,
        has_distance: false,
        promotion_enabled: false,
    };
    let id_200 = "\u{1F600}".repeat(200);
    let id_201 = "\u{1F600}".repeat(201);
    let make_cand = |id: String| RankCandidate {
        document_id: id,
        first_seen_at: "2026-11-25T00:00:00.000Z".to_owned(),
        claimed_published_at: None,
        bm25: None,
        distance_bucket: Some(DistanceBucket::Lt5),
        promoted: None,
        promoted_until: None,
    };
    assert!(rank_candidates(&[make_cand(id_200)], &DEFAULT_RANKING_CONFIG, ctx).is_ok());
    assert_eq!(
        rank_candidates(&[make_cand(id_201)], &DEFAULT_RANKING_CONFIG, ctx),
        Err(RankingError::InvalidDocumentId)
    );

    // 2. audit_page invalid page_size -> InvalidAuditOption; promo_limit = 0 rejects promoted item.
    let promoted_item = RerankedItem {
        document_id: "doc-1".to_owned(),
        author_did: "did:key:z6Mka".to_owned(),
        score: 0.9,
        promoted: true,
        new_author_slot: false,
        only_seller: false,
        explain: vec![],
    };
    let bad_ps = audit_page(
        std::slice::from_ref(&promoted_item),
        FairnessAuditOptions {
            page_size: Some(0),
            ..FairnessAuditOptions::default()
        },
    );
    assert!(!bad_ps.ok);
    assert!(bad_ps
        .violations
        .iter()
        .any(|v| v.code == FairnessAuditViolationCode::InvalidAuditOption));

    let zero_promo = audit_page(
        &[promoted_item],
        FairnessAuditOptions {
            page_size: Some(4),
            promoted_max_share: 0.2,
            promotion_enabled: Some(true),
            ..FairnessAuditOptions::default()
        },
    );
    assert!(!zero_promo.ok);
    assert!(zero_promo
        .violations
        .iter()
        .any(|v| v.code == FairnessAuditViolationCode::PromotedShareExceeded));

    // Non-array items fails closed through audit_page_value.
    let bad_val = parse_strict("{}", &ParseOptions::default()).expect("parse");
    let report_val = audit_page_value(&bad_val, None).expect("returns report");
    assert_eq!(
        report_val.as_object().and_then(|o| o.get("ok")),
        Some(&classrupted_codec::Value::Bool(false))
    );

    // 3. Cycle wire codecs round-trip and reject unknown fields.
    let edge = MatchEdge {
        giver_id: "alice".to_owned(),
        receiver_id: "bob".to_owned(),
        inventory_item_id: "item-1".to_owned(),
        listing_cid: "cid-1".to_owned(),
        want_cid: "want-1".to_owned(),
        receiver_offering_listing_cid: None,
        value_minor: "1000".to_owned(),
        currency: "CAD".to_owned(),
        distance_bucket: 1,
        want_created_at: 1_700_000_000_000,
    };
    let encoded_edge = edge_to_value(&edge).expect("encode edge");
    assert_eq!(edge_from_value(&encoded_edge), Ok(edge));

    let score = CycleScore {
        participants: 2,
        imbalance_permille: 0,
        max_distance_bucket: 1,
        oldest_want_age_days: 5,
    };
    assert_eq!(
        score_from_value(&score_to_value(&score).expect("score")),
        Ok(score)
    );

    let bad_score = parse_strict(
        r#"{"participants":2,"imbalancePermille":0,"maxDistanceBucket":1,"oldestWantAgeDays":5,"extra":1}"#,
        &ParseOptions::default(),
    )
    .expect("parse");
    assert!(score_from_value(&bad_score).is_err());
}

/// Parser-API pipeline regression invariants (`CRP-IP-001` preserved):
/// - cooperative `MemoryBudget` fails closed on exhaustion across stages;
/// - `ParserStageAdapter` + `run_pipeline_with_hook` enforces host-side hook errors immediately.
#[test]
fn parser_api_memory_budget_and_pipeline_hook_invariants() {
    use classrupted_parser_api::{
        run_pipeline_with_hook, Capabilities, ParseContext, ParseError, ParseRequest, ParseStage,
        Parser, ParserStageAdapter, PipelineLimits, StageInput, StageRole, UntrustedDocument,
    };

    struct AllocParser {
        charge: usize,
    }
    impl Parser for AllocParser {
        fn id(&self) -> &str {
            "alloc.parser"
        }
        fn version(&self) -> &str {
            "1.0.0"
        }
        fn capabilities(&self) -> Capabilities {
            Capabilities {
                media_types: &["application/json"],
                max_input_bytes: Some(1024),
            }
        }
        fn parse(
            &self,
            req: &ParseRequest<'_>,
            ctx: &mut ParseContext<'_>,
        ) -> Result<UntrustedDocument, ParseError> {
            ctx.charge_memory(self.charge)?;
            Ok(UntrustedDocument::new("test.out/v1", req.bytes.to_vec()))
        }
    }

    struct PassStage;
    impl ParseStage for PassStage {
        fn id(&self) -> &str {
            "pass.stage"
        }
        fn version(&self) -> &str {
            "1.0.0"
        }
        fn role(&self) -> StageRole {
            StageRole::Classify
        }
        fn process(
            &self,
            input: &StageInput<'_>,
            ctx: &mut ParseContext<'_>,
        ) -> Result<UntrustedDocument, ParseError> {
            ctx.charge_memory(64)?;
            Ok(UntrustedDocument::new(
                "test.final/v1",
                input.bytes.to_vec(),
            ))
        }
    }

    let req = ParseRequest::new(br#"{"ok":true}"#).with_media_type("application/json");
    let limits = PipelineLimits::PROTOCOL_DEFAULT.with_max_memory_bytes(100);
    let mut clock = || 0_u64;

    // Stage 0 charges 60 bytes + stage 1 charges 64 bytes -> 124 > 100 -> MemoryBudgetExceeded.
    let s0 = ParserStageAdapter::extract(AllocParser { charge: 60 });
    let s1 = PassStage;
    let stages: [&dyn ParseStage; 2] = [&s0, &s1];
    let err: Result<_, ParseError> = run_pipeline_with_hook(
        &stages,
        &req,
        &limits,
        &mut clock,
        &|b: &[u8]| classrupted_crypto::sha256(b),
        |_, _| Ok(()),
    );
    assert_eq!(err, Err(ParseError::MemoryBudgetExceeded));

    // Within budget, host validation hook runs after each stage and can halt before stage 1.
    let ok_limits = PipelineLimits::PROTOCOL_DEFAULT.with_max_memory_bytes(256);
    let mut seen_stages = Vec::new();
    let hook_err: Result<_, ParseError> = run_pipeline_with_hook(
        &stages,
        &req,
        &ok_limits,
        &mut clock,
        &|b: &[u8]| classrupted_crypto::sha256(b),
        |idx, _doc| {
            seen_stages.push(idx);
            Err(ParseError::InvalidOutput)
        },
    );
    assert_eq!(hook_err, Err(ParseError::InvalidOutput));
    assert_eq!(seen_stages, vec![0], "hook must halt before stage 1 runs");
}
