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
