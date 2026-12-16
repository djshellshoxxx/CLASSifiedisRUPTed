//! Limits at their exact boundaries and nesting in a deliberately tiny stack.
//!
//! * nesting at the limit parses and canonicalizes, one deeper is refused; run in a thread with a
//!   256 KiB stack, so any recursion proportional to the nesting of *hostile input* would crash;
//! * a signed envelope of exactly 262144 canonical bytes verifies, 262145 is refused (CRP-LIM-002);
//! * raw input of exactly 1048576 bytes is read, one more is refused (CRP-LIM-001);
//! * `ext` of exactly 4096 canonical bytes is accepted, one more is not (CRP-LIM-004).
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use classrupted_codec::{
    canonicalize, parse_strict, parse_strict_bytes, CanonOptions, CodecError, Object, ParseOptions,
    Value, ABSOLUTE_MAX_DEPTH,
};
use classrupted_core::{
    sign_envelope, verify_envelope_bytes, Envelope, EnvelopeDraft, EnvelopeError, SignOptions,
    VerifyOptions,
};
use classrupted_crypto::ed25519::{Ed25519Signer, Ed25519Verifier};
use classrupted_crypto::{did_from_public_key, SecretSeed, Signer};
use classrupted_types::{ErrorCode, Limits};
use std::thread;

const NOW: i64 = 1_793_786_400_000;
const STACK: usize = 256 * 1024;

/// Runs `f` on a thread whose whole stack is 256 KiB.
fn small_stack<F: FnOnce() + Send + 'static>(f: F) {
    thread::Builder::new()
        .name("small-stack".into())
        .stack_size(STACK)
        .spawn(f)
        .unwrap()
        .join()
        .expect("panicked (a stack overflow aborts the whole test process instead)");
}

fn arrays(depth: usize) -> String {
    format!("{}{}", "[".repeat(depth), "]".repeat(depth))
}

fn objects(depth: usize) -> String {
    format!("{}null{}", "{\"a\":".repeat(depth), "}".repeat(depth))
}

fn opts(depth: usize) -> ParseOptions {
    ParseOptions {
        max_depth: depth,
        ..ParseOptions::default()
    }
}

#[test]
fn nesting_at_the_default_limit_parses_and_one_deeper_is_refused() {
    small_stack(|| {
        for text in [arrays(32), objects(32)] {
            let v = parse_strict(&text, &ParseOptions::default()).unwrap();
            assert_eq!(
                canonicalize(&v, &CanonOptions::default()).unwrap(),
                text.replace(' ', "")
            );
        }
        for text in [arrays(33), objects(33)] {
            assert_eq!(
                parse_strict(&text, &ParseOptions::default()),
                Err(CodecError::DepthExceeded)
            );
        }
    });
}

#[test]
fn nesting_at_the_absolute_ceiling_is_handled_in_a_256k_stack() {
    small_stack(|| {
        assert_eq!(ABSOLUTE_MAX_DEPTH, 256);
        for text in [arrays(256), objects(256)] {
            let v = parse_strict(&text, &opts(256)).unwrap();
            let c = CanonOptions {
                max_depth: 256,
                ..CanonOptions::default()
            };
            // recursive emission and Drop at the deepest supported tree must fit
            assert_eq!(canonicalize(&v, &c).unwrap(), text);
            drop(v);
        }
        for text in [arrays(257), objects(257)] {
            assert_eq!(
                parse_strict(&text, &opts(256)),
                Err(CodecError::DepthExceeded)
            );
        }
        // a depth option above the ceiling is refused, not honoured
        assert!(parse_strict("[]", &opts(257)).is_err());
    });
}

#[test]
fn hostile_nesting_is_refused_without_recursion() {
    small_stack(|| {
        // a megabyte of opening brackets: the parser must stop at the limit, not follow the input
        for open in ["[", "{\"a\":", "[{\"a\":"] {
            let text = open.repeat(1_000_000 / open.len());
            for depth in [1, 32, 256] {
                assert_eq!(
                    parse_strict(&text, &opts(depth)).unwrap_err(),
                    CodecError::DepthExceeded,
                    "{open:?} depth {depth}"
                );
            }
        }
        // balanced hostile nesting, 100k deep
        for text in [arrays(100_000), objects(100_000)] {
            assert_eq!(
                parse_strict(&text, &opts(256)),
                Err(CodecError::DepthExceeded)
            );
        }
    });
}

#[test]
fn programmatic_values_deeper_than_the_limit_are_refused_by_canonicalize() {
    small_stack(|| {
        // build a 257-deep tree by hand (what a hostile caller could hand to the library)
        let mut v = Value::Null;
        for _ in 0..257 {
            v = Value::Array(vec![v]);
        }
        let c = CanonOptions {
            max_depth: 256,
            ..CanonOptions::default()
        };
        assert_eq!(canonicalize(&v, &c), Err(CodecError::DepthExceeded));
        drop(v);
    });
}

fn nested(depth: usize) -> Value {
    let mut v = Value::Null;
    for _ in 0..depth {
        v = Value::Array(vec![v]);
    }
    v
}

fn signer() -> (Ed25519Signer, String) {
    let s = Ed25519Signer::from_seed(&SecretSeed::from_bytes([0x17; 32]));
    let did = did_from_public_key(&s.public_key());
    (s, did)
}

fn draft(author: &str, payload: Value) -> EnvelopeDraft {
    EnvelopeDraft::new("example/v1", author, "2026-11-04T10:00:00.000Z", 1, payload)
}

fn code_of<T: std::fmt::Debug>(r: Result<T, EnvelopeError>) -> ErrorCode {
    r.unwrap_err().code()
}

#[test]
fn envelope_depth_boundary_through_sign_and_verify() {
    small_stack(|| {
        let (s, did) = signer();
        // the envelope object is depth 1: a payload nested 31 deep reaches exactly 32
        let ok = sign_envelope(&draft(&did, nested(31)), &s, None, &SignOptions::new()).unwrap();
        let wire = ok.to_canonical_json(&Limits::PROTOCOL_DEFAULT).unwrap();
        assert!(
            verify_envelope_bytes(wire.as_bytes(), &VerifyOptions::new(NOW), &Ed25519Verifier)
                .is_ok()
        );
        // 32 deep payload -> 33 total: the producer refuses
        let too_deep = sign_envelope(&draft(&did, nested(32)), &s, None, &SignOptions::new());
        assert_eq!(
            code_of(too_deep),
            ErrorCode::FederationEnvelopeNotCanonicalizable
        );
        // a producer with a raised limit signs it; the verifier with the protocol default refuses
        let raised = Limits {
            max_depth: 33,
            ..Limits::PROTOCOL_DEFAULT
        };
        let env = sign_envelope(
            &draft(&did, nested(32)),
            &s,
            None,
            &SignOptions::new().limits(raised),
        )
        .unwrap();
        let wire = env.to_canonical_json(&raised).unwrap();
        assert_eq!(
            code_of(verify_envelope_bytes(
                wire.as_bytes(),
                &VerifyOptions::new(NOW),
                &Ed25519Verifier
            )),
            ErrorCode::FederationEnvelopeNotCanonicalizable
        );
        // 100000 nested payload bytes on the wire: refused, small stack survives
        let hostile = format!("{{\"payload\":{},\"v\":1}}", arrays(100_000));
        assert_eq!(
            code_of(verify_envelope_bytes(
                hostile.as_bytes(),
                &VerifyOptions::new(NOW),
                &Ed25519Verifier
            )),
            ErrorCode::FederationEnvelopeNotCanonicalizable
        );
    });
}

/// Largest payload string that keeps the canonical envelope at exactly `target` bytes.
fn envelope_of_size(target: usize, limits: Limits) -> Envelope {
    let (s, did) = signer();
    let build = |n: usize| {
        sign_envelope(
            &draft(&did, Value::String("a".repeat(n))),
            &s,
            None,
            &SignOptions::new().limits(limits),
        )
    };
    let base = build(0).unwrap().to_canonical_json(&limits).unwrap().len();
    build(target - base).unwrap()
}

#[test]
fn envelope_of_exactly_262144_bytes_verifies_and_262145_is_refused() {
    let limits = Limits::PROTOCOL_DEFAULT;
    let max = envelope_of_size(262_144, limits);
    let wire = max.to_canonical_json(&limits).unwrap();
    assert_eq!(wire.len(), 262_144);
    let ok =
        verify_envelope_bytes(wire.as_bytes(), &VerifyOptions::new(NOW), &Ed25519Verifier).unwrap();
    assert_eq!(ok.cid.len(), 50);

    // the producer refuses to build one byte more
    let (s, did) = signer();
    let base = envelope_of_size(262_144, limits)
        .to_canonical_json(&limits)
        .unwrap()
        .len();
    assert_eq!(base, 262_144);
    let payload_len = match max.payload() {
        Some(Value::String(p)) => p.len(),
        other => panic!("{other:?}"),
    };
    let over = sign_envelope(
        &draft(&did, Value::String("a".repeat(payload_len + 1))),
        &s,
        None,
        &SignOptions::new(),
    );
    assert_eq!(
        code_of(over),
        ErrorCode::FederationEnvelopeNotCanonicalizable
    );

    // a producer with a higher limit signs 262145 bytes; the verifier at the default refuses it
    let raised = Limits {
        max_envelope_bytes: 262_145,
        ..limits
    };
    let big = envelope_of_size(262_145, raised);
    let wire = big.to_canonical_json(&raised).unwrap();
    assert_eq!(wire.len(), 262_145);
    assert_eq!(
        code_of(verify_envelope_bytes(
            wire.as_bytes(),
            &VerifyOptions::new(NOW),
            &Ed25519Verifier
        )),
        ErrorCode::FederationEnvelopeNotCanonicalizable
    );
    // and it is the size, not the signature: with the same raised limit it verifies
    let lenient = VerifyOptions::new(NOW).limits(raised);
    assert!(verify_envelope_bytes(wire.as_bytes(), &lenient, &Ed25519Verifier).is_ok());
}

#[test]
fn raw_input_of_exactly_1048576_bytes_is_read_and_one_more_is_refused() {
    let limits = Limits::PROTOCOL_DEFAULT;
    let max = envelope_of_size(262_144, limits)
        .to_canonical_json(&limits)
        .unwrap();
    let pad = |total: usize| {
        let mut v = max.clone().into_bytes();
        v.resize(total, b' ');
        v
    };
    let at_limit = pad(1_048_576);
    let ok = verify_envelope_bytes(&at_limit, &VerifyOptions::new(NOW), &Ed25519Verifier).unwrap();
    let plain =
        verify_envelope_bytes(max.as_bytes(), &VerifyOptions::new(NOW), &Ed25519Verifier).unwrap();
    assert_eq!(ok.cid, plain.cid, "whitespace is outside the signed bytes");
    let over = pad(1_048_577);
    assert_eq!(
        code_of(verify_envelope_bytes(
            &over,
            &VerifyOptions::new(NOW),
            &Ed25519Verifier
        )),
        ErrorCode::FederationEnvelopeNotCanonicalizable
    );
    // the codec applies the same rule to its own raw limit, before reading the text
    let p = ParseOptions {
        max_bytes: Some(262_144),
        max_raw_bytes: Some(1_048_576),
        ..ParseOptions::default()
    };
    assert!(parse_strict_bytes(&at_limit, &p).is_ok());
    assert!(parse_strict_bytes(&over, &p).is_err());
    // 8 MiB of spaces: refused up front
    assert!(parse_strict_bytes(&vec![b' '; 8 * 1024 * 1024], &p).is_err());
}

fn ext_with_member_of(total_canonical: usize) -> Object {
    // `{"x":"<n a's>"}` is 8 + n canonical bytes
    let mut o = Object::new();
    o.insert("x".into(), Value::String("a".repeat(total_canonical - 8)));
    o
}

#[test]
fn ext_of_exactly_4096_bytes_is_accepted_and_one_more_is_refused() {
    let (s, did) = signer();
    let at = draft(&did, Value::Null).ext(ext_with_member_of(4096));
    let env = sign_envelope(&at, &s, None, &SignOptions::new()).unwrap();
    let wire = env.to_canonical_json(&Limits::PROTOCOL_DEFAULT).unwrap();
    assert!(
        verify_envelope_bytes(wire.as_bytes(), &VerifyOptions::new(NOW), &Ed25519Verifier).is_ok()
    );
    // CRP-ENV-031: `ext` over 4096 canonical bytes is a field error (`MAX_BYTES_EXCEEDED`) on `ext`
    let over = draft(&did, Value::Null).ext(ext_with_member_of(4097));
    let refused = sign_envelope(&over, &s, None, &SignOptions::new()).unwrap_err();
    assert_eq!(refused.code(), ErrorCode::ValidationFailed);
    assert!(
        refused.fields().iter().any(|f| f.path == "ext"),
        "{refused:?}"
    );
    let raised = Limits {
        max_ext_bytes: 4097,
        ..Limits::PROTOCOL_DEFAULT
    };
    let env = sign_envelope(&over, &s, None, &SignOptions::new().limits(raised)).unwrap();
    let wire = env.to_canonical_json(&raised).unwrap();
    let verdict =
        verify_envelope_bytes(wire.as_bytes(), &VerifyOptions::new(NOW), &Ed25519Verifier)
            .unwrap_err();
    assert_eq!(verdict.code(), ErrorCode::ValidationFailed);
    assert!(
        verdict.fields().iter().any(|f| f.path == "ext"),
        "{verdict:?}"
    );
}
