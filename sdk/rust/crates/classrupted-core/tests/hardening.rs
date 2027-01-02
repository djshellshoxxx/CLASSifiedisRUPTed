//! Regression tests for the Phase-4 hardening items of the security review (R-sec):
//! F1 raw-size unit on the byte path, F2 hostile nesting of caller-built values, F3 the `Compat`
//! BOM behaviour, F4 `Signature-Input` component-list tolerance and E2-F2 `sign_request` not
//! bounding `Signature-Input`.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

mod support;

use classrupted_codec::{base64, Object, Value};
use classrupted_core::request::{
    build_signature_base, compute_content_digest, sign_request, verify_request, KeyKind, Request,
    ResolvedKey, SignRequestOptions, VerifyRequestOptions, MAX_SIGNATURE_INPUT_HEADER_BYTES,
};
use classrupted_core::{
    cid_of, sign_envelope, signing_bytes, verify_envelope, verify_envelope_bytes,
    verify_envelope_text, Envelope, EnvelopeDraft, Profile, Reason, SignOptions, VerifyOptions,
    VerifyStep,
};
use classrupted_crypto::ed25519::{Ed25519Signer, Ed25519Verifier};
use classrupted_crypto::{did_from_public_key, SecretSeed, Signer};
use classrupted_types::{ErrorCode, FieldErrorCode, Limits};
use std::mem::ManuallyDrop;
use support::{MemNonceStore, TableResolver};

const NOW: i64 = 1_793_786_400_000;
const CREATED_AT: &str = "2026-11-04T10:00:00.000Z";

fn signer() -> Ed25519Signer {
    Ed25519Signer::from_seed(&SecretSeed::from_bytes([7; 32]))
}

fn author() -> String {
    did_from_public_key(&signer().public_key())
}

fn draft(payload: Value) -> EnvelopeDraft {
    EnvelopeDraft::new("example/v1", author(), CREATED_AT, 1, payload)
}

fn signed(payload: Value) -> Envelope {
    sign_envelope(&draft(payload), &signer(), None, &SignOptions::new()).unwrap()
}

// ---- F2: hostile nesting of a caller-built Value -------------------------------------------
//
// A `Value` the caller builds by hand is not bounded by the parser. Every public entry that takes
// one must reject excess nesting with the same fail-closed error a parsed input gets, without
// recursing (or cloning recursively) over the whole depth. Building a deep value is iterative; its
// `Drop` is recursive and outside this crate's control (see the `Value` docs), so the tests
// `mem::forget` the hostile values.

const HOSTILE_DEPTH: usize = 1_000_000;
/// Deeper than the protocol limit (32), shallow enough for every recursive path.
const MODERATE_DEPTH: usize = 40;

fn deep_array(depth: usize) -> Value {
    let mut v = Value::Null;
    for _ in 0..depth {
        v = Value::Array(vec![v]);
    }
    v
}

fn deep_object(depth: usize) -> Value {
    let mut v = Value::Null;
    for _ in 0..depth {
        let mut o = Object::new();
        o.insert("a".into(), v);
        v = Value::Object(o);
    }
    v
}

fn envelope_with_payload(payload: Value) -> Envelope {
    let mut o = Object::new();
    o.insert("v".into(), Value::Number(1.0));
    o.insert("payload".into(), payload);
    Envelope::from_object(o)
}

type Builder = fn(usize) -> Value;

fn shapes() -> [(&'static str, Builder); 2] {
    [("array", deep_array), ("object", deep_object)]
}

#[test]
fn verify_envelope_rejects_hostile_nesting_like_parsed_input() {
    let opts = VerifyOptions::new(NOW);
    for (name, build) in shapes() {
        let moderate = envelope_with_payload(build(MODERATE_DEPTH));
        let want = verify_envelope(&moderate, &opts, &Ed25519Verifier).unwrap_err();
        assert_eq!(want.code(), ErrorCode::FederationEnvelopeNotCanonicalizable);
        assert_eq!(want.step(), Some(VerifyStep::Vs01));
        assert_eq!(want.reason(), Some(Reason::DepthExceeded));

        let hostile = envelope_with_payload(build(HOSTILE_DEPTH));
        let got = verify_envelope(&hostile, &opts, &Ed25519Verifier).unwrap_err();
        assert_eq!(got, want, "{name}");
        std::mem::forget(hostile);
    }
}

#[test]
fn to_canonical_json_rejects_hostile_nesting() {
    for (name, build) in shapes() {
        let want = envelope_with_payload(build(MODERATE_DEPTH))
            .to_canonical_json(&Limits::PROTOCOL_DEFAULT)
            .unwrap_err();
        assert_eq!(want.reason(), Some(Reason::DepthExceeded));
        let hostile = envelope_with_payload(build(HOSTILE_DEPTH));
        let got = hostile
            .to_canonical_json(&Limits::PROTOCOL_DEFAULT)
            .unwrap_err();
        assert_eq!(got, want, "{name}");
        std::mem::forget(hostile);
    }
}

#[test]
fn cid_of_and_signing_bytes_reject_hostile_nesting() {
    for (name, build) in shapes() {
        let moderate = envelope_with_payload(build(MODERATE_DEPTH));
        let want_cid = cid_of(&moderate, &Limits::PROTOCOL_DEFAULT).unwrap_err();
        let want_sig = signing_bytes(&moderate, &Limits::PROTOCOL_DEFAULT).unwrap_err();
        assert_eq!(want_cid.reason(), Some(Reason::DepthExceeded));
        assert_eq!(want_sig.reason(), Some(Reason::DepthExceeded));

        let hostile = envelope_with_payload(build(HOSTILE_DEPTH));
        assert_eq!(
            cid_of(&hostile, &Limits::PROTOCOL_DEFAULT).unwrap_err(),
            want_cid,
            "{name} cid_of"
        );
        assert_eq!(
            signing_bytes(&hostile, &Limits::PROTOCOL_DEFAULT).unwrap_err(),
            want_sig,
            "{name} signing_bytes"
        );
        std::mem::forget(hostile);
    }
}

#[test]
fn sign_envelope_rejects_hostile_payload_nesting() {
    for (name, build) in shapes() {
        let want = sign_envelope(
            &draft(build(MODERATE_DEPTH)),
            &signer(),
            None,
            &SignOptions::new(),
        )
        .unwrap_err();
        assert_eq!(want.code(), ErrorCode::FederationEnvelopeNotCanonicalizable);
        assert_eq!(want.reason(), Some(Reason::DepthExceeded));

        let d = draft(build(HOSTILE_DEPTH));
        let got = sign_envelope(&d, &signer(), None, &SignOptions::new()).unwrap_err();
        assert_eq!(got, want, "{name}");
        std::mem::forget(d);
    }
}

#[test]
fn sign_envelope_rejects_hostile_ext_nesting() {
    for (name, build) in shapes() {
        let ext_with = |depth: usize| {
            let mut ext = Object::new();
            ext.insert("x".into(), build(depth));
            ext
        };
        let want = sign_envelope(
            &draft(Value::Null).ext(ext_with(MODERATE_DEPTH)),
            &signer(),
            None,
            &SignOptions::new(),
        )
        .unwrap_err();
        assert_eq!(want.code(), ErrorCode::ValidationFailed);
        assert_eq!(want.fields()[0].path, "ext");
        assert_eq!(want.fields()[0].code, FieldErrorCode::NotCanonicalizable);

        let d = draft(Value::Null).ext(ext_with(HOSTILE_DEPTH));
        let got = sign_envelope(&d, &signer(), None, &SignOptions::new()).unwrap_err();
        assert_eq!(got, want, "{name}");
        std::mem::forget(d);
    }
}

#[test]
fn hostile_ext_nesting_does_not_reorder_earlier_signing_failures() {
    // The documented failure order of `sign_envelope` is unchanged: an unsupported `signer_key`
    // is reported before `ext` is looked at, even when `ext` is hostile.
    let mut ext = Object::new();
    ext.insert("x".into(), deep_array(HOSTILE_DEPTH));
    let d = draft(Value::Null).ext(ext);
    let err =
        sign_envelope(&d, &signer(), Some("did:web:example"), &SignOptions::new()).unwrap_err();
    assert_eq!(err.code(), ErrorCode::FederationDidUnsupported);
    std::mem::forget(d);
}

// ---- R2-SEC-01: invalid options come before the nesting guard (CRP-SER-017 (1)) ---------------
//
// A locally built `Limits` that the codec refuses (`max_depth` 0 or above `ABSOLUTE_MAX_DEPTH`,
// `max_envelope_bytes` 0) is an `INTERNAL` programming error. The hostile-nesting guard must not
// mask it with `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE`, so each entry point has to report the
// same failure for a hostile value as for a shallow one. The hostile values are `ManuallyDrop`
// (their `Drop` is recursive), so a failing assertion reports instead of overflowing the stack.

fn invalid_limits() -> [(&'static str, Limits); 3] {
    let mut depth_zero = Limits::PROTOCOL_DEFAULT;
    depth_zero.max_depth = 0;
    let mut depth_above_absolute = Limits::PROTOCOL_DEFAULT;
    depth_above_absolute.max_depth = classrupted_codec::ABSOLUTE_MAX_DEPTH + 1;
    let mut zero_bytes = Limits::PROTOCOL_DEFAULT;
    zero_bytes.max_envelope_bytes = 0;
    [
        ("max_depth=0", depth_zero),
        ("max_depth=257", depth_above_absolute),
        ("max_envelope_bytes=0", zero_bytes),
    ]
}

#[test]
fn invalid_limits_outrank_hostile_nesting_in_verify_envelope() {
    for (limits_name, limits) in invalid_limits() {
        let opts = VerifyOptions::new(NOW).limits(limits);
        for (name, build) in shapes() {
            let want = verify_envelope(&envelope_with_payload(build(3)), &opts, &Ed25519Verifier)
                .unwrap_err();
            assert_eq!(want.code(), ErrorCode::Internal, "{limits_name} {name}");
            let hostile = ManuallyDrop::new(envelope_with_payload(build(HOSTILE_DEPTH)));
            let got = verify_envelope(&hostile, &opts, &Ed25519Verifier).unwrap_err();
            assert_eq!(got, want, "{limits_name} {name}");
        }
    }
}

/// The options probe of the entry points must reject only options the codec refuses: a valid
/// `max_envelope_bytes` of 2 or 3 (below the 4 bytes of the probe value `null`) is still usable for
/// the empty object, `{}`, which is 2 bytes.
#[test]
fn tiny_valid_envelope_byte_limits_are_not_rejected_by_the_options_check() {
    for max in [2_usize, 3, 4] {
        let mut limits = Limits::PROTOCOL_DEFAULT;
        limits.max_envelope_bytes = max;
        let e = Envelope::from_object(Object::new());
        assert_eq!(
            e.to_canonical_json(&limits).as_deref(),
            Ok("{}"),
            "max {max}"
        );
        assert!(
            signing_bytes(&e, &limits).is_ok(),
            "signing_bytes max {max}"
        );
        assert!(cid_of(&e, &limits).is_ok(), "cid_of max {max}");
    }
    // one byte is below the 2 bytes of `{}`: the size limit, not the options, refuses it
    let mut one = Limits::PROTOCOL_DEFAULT;
    one.max_envelope_bytes = 1;
    let e = Envelope::from_object(Object::new());
    let err = e.to_canonical_json(&one).unwrap_err();
    assert_ne!(
        err.code(),
        ErrorCode::Internal,
        "a valid limit is not an invalid option"
    );
}

#[test]
fn invalid_limits_outrank_hostile_nesting_in_to_canonical_json() {
    for (limits_name, limits) in invalid_limits() {
        for (name, build) in shapes() {
            let want = envelope_with_payload(build(3))
                .to_canonical_json(&limits)
                .unwrap_err();
            assert_eq!(want.code(), ErrorCode::Internal, "{limits_name} {name}");
            let hostile = ManuallyDrop::new(envelope_with_payload(build(HOSTILE_DEPTH)));
            let got = hostile.to_canonical_json(&limits).unwrap_err();
            assert_eq!(got, want, "{limits_name} {name}");
        }
    }
}

#[test]
fn invalid_limits_outrank_hostile_nesting_in_cid_of() {
    for (limits_name, limits) in invalid_limits() {
        for (name, build) in shapes() {
            let want = cid_of(&envelope_with_payload(build(3)), &limits).unwrap_err();
            assert_eq!(want.code(), ErrorCode::Internal, "{limits_name} {name}");
            let hostile = ManuallyDrop::new(envelope_with_payload(build(HOSTILE_DEPTH)));
            let got = cid_of(&hostile, &limits).unwrap_err();
            assert_eq!(got, want, "{limits_name} {name}");
        }
    }
}

#[test]
fn invalid_limits_outrank_hostile_nesting_in_signing_bytes() {
    for (limits_name, limits) in invalid_limits() {
        for (name, build) in shapes() {
            let want = signing_bytes(&envelope_with_payload(build(3)), &limits).unwrap_err();
            assert_eq!(want.code(), ErrorCode::Internal, "{limits_name} {name}");
            let hostile = ManuallyDrop::new(envelope_with_payload(build(HOSTILE_DEPTH)));
            let got = signing_bytes(&hostile, &limits).unwrap_err();
            assert_eq!(got, want, "{limits_name} {name}");
        }
    }
}

#[test]
fn invalid_limits_outrank_hostile_nesting_in_sign_envelope() {
    for (limits_name, limits) in invalid_limits() {
        let opts = SignOptions::new().limits(limits);
        for (name, build) in shapes() {
            let want = sign_envelope(&draft(build(3)), &signer(), None, &opts).unwrap_err();
            assert_eq!(want.code(), ErrorCode::Internal, "{limits_name} {name}");
            let d = ManuallyDrop::new(draft(build(HOSTILE_DEPTH)));
            let got = sign_envelope(&d, &signer(), None, &opts).unwrap_err();
            assert_eq!(got, want, "{limits_name} {name}");
        }
    }
}

#[test]
fn nesting_at_the_protocol_limit_is_still_accepted() {
    // The pre-check only removes hostile depth: an envelope whose total depth is exactly the
    // protocol limit (32: the envelope object plus 31 payload arrays) signs and verifies.
    let env = signed(deep_array(31));
    assert!(verify_envelope(&env, &VerifyOptions::new(NOW), &Ed25519Verifier).is_ok());
    let err =
        sign_envelope(&draft(deep_array(32)), &signer(), None, &SignOptions::new()).unwrap_err();
    assert_eq!(err.reason(), Some(Reason::DepthExceeded));
}

// ---- F1: the byte path measures the raw limit in bytes ------------------------------------

/// A signed envelope with a payload of `n` three-byte characters, as canonical text.
fn cjk_wire(n: usize) -> String {
    let payload = "\u{4e2d}".repeat(n);
    signed(Value::String(payload))
        .to_canonical_json(&Limits::PROTOCOL_DEFAULT)
        .unwrap()
}

#[test]
fn byte_path_counts_raw_bytes_but_the_text_path_counts_utf16_units() {
    // 85,000 CJK characters: 255,000 canonical bytes, 85,000 UTF-16 units. Padding with 800,000
    // spaces pushes the raw BYTES past 1 MiB (1,048,576) while the UTF-16 length stays below it.
    let canon = cjk_wire(85_000);
    let wire = format!("{}{canon}", " ".repeat(800_000));
    let limit = Limits::PROTOCOL_DEFAULT.max_raw_bytes;
    assert!(
        wire.len() > limit,
        "bytes {} must exceed {limit}",
        wire.len()
    );
    assert!(
        wire.encode_utf16().count() <= limit,
        "UTF-16 units must fit the limit"
    );
    for profile in [Profile::Compat, Profile::Portable] {
        let opts = VerifyOptions::new(NOW).profile(profile);
        let err = verify_envelope_bytes(wire.as_bytes(), &opts, &Ed25519Verifier).unwrap_err();
        assert_eq!(err.code(), ErrorCode::FederationEnvelopeNotCanonicalizable);
        assert_eq!(err.step(), Some(VerifyStep::Vs01));
        assert_eq!(err.reason(), Some(Reason::RawTooLarge), "{profile:?}");
        // KD-04: the text entry point keeps the TS string semantics (UTF-16 units)
        assert!(
            verify_envelope_text(&wire, &opts, &Ed25519Verifier).is_ok(),
            "{profile:?}: text path counts UTF-16 units"
        );
    }
}

#[test]
fn byte_path_accepts_exactly_the_raw_limit_and_rejects_one_more() {
    let canon = cjk_wire(85_000);
    let limit = Limits::PROTOCOL_DEFAULT.max_raw_bytes;
    let at_limit = format!("{}{canon}", " ".repeat(limit - canon.len()));
    assert_eq!(at_limit.len(), limit);
    let over = format!(" {at_limit}");
    let opts = VerifyOptions::new(NOW);
    assert!(verify_envelope_bytes(at_limit.as_bytes(), &opts, &Ed25519Verifier).is_ok());
    let err = verify_envelope_bytes(over.as_bytes(), &opts, &Ed25519Verifier).unwrap_err();
    assert_eq!(err.reason(), Some(Reason::RawTooLarge));
}

#[test]
fn oversize_invalid_utf8_is_a_size_error_not_a_decoding_error() {
    // TS: `bytes.length > max` precedes the fatal TextDecoder.
    let mut wire = vec![0xFFu8; Limits::PROTOCOL_DEFAULT.max_raw_bytes + 1];
    for profile in [Profile::Compat, Profile::Portable] {
        let opts = VerifyOptions::new(NOW).profile(profile);
        let err = verify_envelope_bytes(&wire, &opts, &Ed25519Verifier).unwrap_err();
        assert_eq!(err.reason(), Some(Reason::RawTooLarge), "{profile:?}");
    }
    wire.pop(); // exactly at the limit: now it is a decoding error
    let err = verify_envelope_bytes(&wire, &VerifyOptions::new(NOW), &Ed25519Verifier).unwrap_err();
    assert_eq!(err.reason(), Some(Reason::InvalidUtf8));
}

// ---- F3: the default profile (`Compat`) accepts a leading BOM; `Portable` does not ---------------
//
// KD-01 / OD-10: pinned so that a change of either behaviour is a deliberate, reviewed act.

#[test]
fn compat_is_the_default_and_accepts_a_leading_bom_portable_rejects_it() {
    assert_eq!(Profile::default(), Profile::Compat);
    assert_eq!(VerifyOptions::new(NOW).profile, Profile::Compat);
    assert_eq!(SignOptions::new().profile, Profile::Compat);

    let canon = signed(Value::Null)
        .to_canonical_json(&Limits::PROTOCOL_DEFAULT)
        .unwrap();
    let mut with_bom = vec![0xEF, 0xBB, 0xBF];
    with_bom.extend_from_slice(canon.as_bytes());

    let plain = verify_envelope_bytes(canon.as_bytes(), &VerifyOptions::new(NOW), &Ed25519Verifier)
        .unwrap();
    // default options (Compat): the BOM is stripped and the envelope verifies, to the same cid
    let compat =
        verify_envelope_bytes(&with_bom, &VerifyOptions::new(NOW), &Ed25519Verifier).unwrap();
    assert_eq!(compat.cid, plain.cid);

    // Portable: rejected at VS01 with reason `bom`
    let opts = VerifyOptions::new(NOW).profile(Profile::Portable);
    let err = verify_envelope_bytes(&with_bom, &opts, &Ed25519Verifier).unwrap_err();
    assert_eq!(err.code(), ErrorCode::FederationEnvelopeNotCanonicalizable);
    assert_eq!(err.step(), Some(VerifyStep::Vs01));
    assert_eq!(err.reason(), Some(Reason::Bom));
    assert!(verify_envelope_bytes(canon.as_bytes(), &opts, &Ed25519Verifier).is_ok());
}

#[test]
fn only_one_bom_is_stripped_and_text_never_strips_one() {
    let canon = signed(Value::Null)
        .to_canonical_json(&Limits::PROTOCOL_DEFAULT)
        .unwrap();
    let mut two = vec![0xEF, 0xBB, 0xBF, 0xEF, 0xBB, 0xBF];
    two.extend_from_slice(canon.as_bytes());
    let err = verify_envelope_bytes(&two, &VerifyOptions::new(NOW), &Ed25519Verifier).unwrap_err();
    assert_eq!(err.reason(), Some(Reason::UnexpectedToken));
    // a U+FEFF at the start of *text* is not a byte-order mark under either profile
    let text = format!("\u{feff}{canon}");
    for profile in [Profile::Compat, Profile::Portable] {
        let opts = VerifyOptions::new(NOW).profile(profile);
        let err = verify_envelope_text(&text, &opts, &Ed25519Verifier).unwrap_err();
        assert_eq!(err.reason(), Some(Reason::UnexpectedToken), "{profile:?}");
    }
}

// ---- F4: Signature-Input component list = RFC 9421 / RFC 8941 sf-inner-list ---------------------
//
// CRP-SIG-046 says "single spaces"; the code (and the canonical TS parser) accept the RFC grammar
// `"(" *SP [ sf-item *( 1*SP sf-item ) *SP ] ")"`. Decision: keep the code, relax the text.

const COVERED: [&str; 3] = ["@method", "@target-uri", "content-digest"];
const TARGET: &str = "https://relay.example/fed/v1/inbox";
const TAG: &str = "classrup/relay-request/v1";

/// Signs a request whose `Signature-Input` has exactly the component list text `list` (a string
/// such as `("@method" "@target-uri" "content-digest")`), then verifies it.
fn verify_with_list(
    list: &str,
    nonce: &str,
) -> Result<(), classrupted_core::request::RequestError> {
    let signer = Ed25519Signer::from_seed(&SecretSeed::from_bytes([9; 32]));
    let created = NOW / 1000;
    let tail = format!(
        "{list};created={created};expires={};keyid=\"k\";nonce=\"{nonce}\";alg=\"ed25519\";tag=\"{TAG}\"",
        created + 300
    );
    let digest = compute_content_digest(b"{}");
    let digest_headers = [("content-digest", digest.as_str())];
    let signable = Request::new("POST", TARGET).headers(&digest_headers);
    let base = build_signature_base(&signable, &COVERED, &tail).unwrap();
    let sig = signer.sign(base.as_bytes()).unwrap();
    let signature = format!("sig1=:{}:", base64::encode(sig.as_bytes()));
    let input = format!("sig1={tail}");
    let headers = [
        ("Signature-Input", input.as_str()),
        ("Signature", signature.as_str()),
        ("Content-Digest", digest.as_str()),
    ];
    let req = Request::new("POST", TARGET).headers(&headers).body(b"{}");
    let mut resolver = TableResolver::default();
    resolver.keys.insert(
        "k".to_owned(),
        ResolvedKey::new(signer.public_key(), KeyKind::Device),
    );
    verify_request(
        &req,
        &resolver,
        &mut MemNonceStore::default(),
        NOW,
        &VerifyRequestOptions::new(),
        &Ed25519Verifier,
    )
    .map(|_| ())
}

#[test]
fn inner_list_spacing_follows_the_rfc_not_the_single_space_wording() {
    // what signers emit
    assert!(verify_with_list(r#"("@method" "@target-uri" "content-digest")"#, "n0").is_ok());
    // accepted: RFC 8941 `*SP` after "(", `1*SP` between items, `*SP` before ")"
    for (i, list) in [
        r#"("@method"  "@target-uri" "content-digest")"#,
        r#"("@method" "@target-uri"     "content-digest")"#,
        r#"("@method" "@target-uri" "content-digest" )"#,
        r#"("@method" "@target-uri" "content-digest"   )"#,
        r#"( "@method" "@target-uri" "content-digest")"#,
        r#"(  "@method"  "@target-uri"  "content-digest"  )"#,
    ]
    .into_iter()
    .enumerate()
    {
        assert_eq!(verify_with_list(list, &format!("n{i}")), Ok(()), "{list}");
    }
}

#[test]
fn inner_list_separators_other_than_space_are_rejected() {
    for list in [
        "(\"@method\"\t\"@target-uri\" \"content-digest\")", // tab
        r#"("@method""@target-uri" "content-digest")"#,      // no separator
        r#"("@method", "@target-uri", "content-digest")"#,   // comma (a list, not an inner list)
        r#"("@method" "@target-uri" "content-digest"\t)"#,   // tab before ")"
        r#"("@method" "" "@target-uri" "content-digest")"#,  // empty component
        r#"("@method" "@target-uri" "content-digest""#,      // unterminated
        r#"()"#,                                             // empty list
    ] {
        let err = verify_with_list(list, "n").unwrap_err();
        assert_eq!(
            err.code(),
            ErrorCode::FederationRequestSignatureInvalid,
            "{list}"
        );
        assert_eq!(err.reason(), None, "{list}");
    }
}

// ---- E2-F2: sign_request does not bound Signature-Input (inherited from TS) ---------------------

#[test]
fn sign_request_signs_a_signature_input_its_own_verifier_refuses() {
    let signer = Ed25519Signer::from_seed(&SecretSeed::from_bytes([3; 32]));
    let req = Request::new("POST", TARGET).body(b"{}");
    let sign = |nonce: &str| {
        sign_request(&req, &signer, "k", nonce, NOW, &SignRequestOptions::new()).unwrap()
    };
    let verify = |signed: &classrupted_core::request::SignedRequestHeaders| {
        let headers = [
            ("Signature-Input", signed.signature_input.as_str()),
            ("Signature", signed.signature.as_str()),
            ("Content-Digest", signed.content_digest.as_str()),
        ];
        let received = Request::new("POST", TARGET).headers(&headers).body(b"{}");
        let mut resolver = TableResolver::default();
        resolver.keys.insert(
            "k".to_owned(),
            ResolvedKey::new(signer.public_key(), KeyKind::Device),
        );
        verify_request(
            &received,
            &resolver,
            &mut MemNonceStore::default(),
            NOW,
            &VerifyRequestOptions::new(),
            &Ed25519Verifier,
        )
    };

    // the fixed part of the header: 149 characters with keyid "k" (1) and an empty-ish nonce
    let fixed = sign("x").signature_input.len() - 1;
    assert_eq!(
        fixed,
        149 + 1,
        "device-profile overhead incl. the 1-char keyid"
    );
    let fits = MAX_SIGNATURE_INPUT_HEADER_BYTES - fixed;

    // exactly 4096: signs and verifies
    let ok = sign(&"n".repeat(fits));
    assert_eq!(ok.signature_input.len(), MAX_SIGNATURE_INPUT_HEADER_BYTES);
    assert!(verify(&ok).is_ok());

    // one character more: still signs (no bound on the signer; parity with TS), never verifies
    let long = sign(&"n".repeat(fits + 1));
    assert_eq!(
        long.signature_input.len(),
        MAX_SIGNATURE_INPUT_HEADER_BYTES + 1
    );
    let err = verify(&long).unwrap_err();
    assert_eq!(err.code(), ErrorCode::FederationRequestSignatureInvalid);
    assert_eq!(err.reason(), None);

    // a ~4 KB nonce, the shape of the review finding
    let huge = sign(&"n".repeat(4000));
    assert!(huge.signature_input.len() > MAX_SIGNATURE_INPUT_HEADER_BYTES);
    assert!(verify(&huge).is_err());
}

// ---- N1 / IR-010: strict did:key public-key validation in VerifyOptions & SignOptions ----------

#[cfg(feature = "ed25519")]
mod strict_did_keys_tests {
    use super::*;
    use classrupted_crypto::PublicKey;

    const SMALL_ORDER_KEYS: [[u8; 32]; 8] = [
        [
            0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x00,
        ],
        [
            0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x00,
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
            0xec, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
            0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
            0xff, 0xff, 0xff, 0x7f,
        ],
        [
            0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x80,
        ],
    ];

    // Mixed-order point (P + T1) from ed25519-strict.json.
    const MIXED_ORDER_KEY: [u8; 32] = [
        0xd8, 0x31, 0xa1, 0x6c, 0xea, 0x22, 0xe5, 0x3d, 0xa6, 0x51, 0x08, 0x2f, 0xe2, 0x2b, 0xfb,
        0x67, 0xed, 0x2d, 0xcd, 0x4b, 0x3b, 0x9e, 0x18, 0xde, 0x39, 0xa3, 0xe3, 0xd5, 0x9f, 0xd3,
        0xcf, 0xb9,
    ];

    // Off-curve point (y = 2) from ed25519-strict.json.
    const OFF_CURVE_KEY: [u8; 32] = [
        0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00,
    ];

    #[test]
    fn strict_did_keys_defaults_false_and_accepts_valid_prime_order_envelopes() {
        assert!(!VerifyOptions::new(NOW).strict_did_keys);
        assert!(!SignOptions::new().strict_did_keys);

        let sign_opts = SignOptions::new()
            .profile(Profile::Portable)
            .strict_did_keys(true);
        let verify_opts = VerifyOptions::new(NOW)
            .profile(Profile::Portable)
            .strict_did_keys(true);
        let env = sign_envelope(&draft(Value::Null), &signer(), None, &sign_opts).unwrap();
        let ok = verify_envelope(&env, &verify_opts, &Ed25519Verifier).unwrap();
        assert_eq!(ok.author, author());
    }

    #[test]
    fn strict_did_keys_rejects_bad_author_at_vs06_even_with_valid_delegated_signer_key() {
        let device_signer = Ed25519Signer::from_seed(&SecretSeed::from_bytes([11; 32]));
        let device_did = did_from_public_key(&device_signer.public_key());

        let mut bad_keys: Vec<(&str, [u8; 32])> = SMALL_ORDER_KEYS
            .iter()
            .enumerate()
            .map(|(i, k)| {
                let label = match i {
                    0 => "small-order-0",
                    1 => "small-order-1",
                    2 => "small-order-2",
                    3 => "small-order-3",
                    4 => "small-order-4",
                    5 => "small-order-5",
                    6 => "small-order-6",
                    _ => "small-order-7",
                };
                (label, *k)
            })
            .collect();
        bad_keys.push(("mixed-order", MIXED_ORDER_KEY));
        bad_keys.push(("off-curve", OFF_CURVE_KEY));
        let mut y_eq_p = [0xffu8; 32];
        y_eq_p[0] = 0xed;
        y_eq_p[31] = 0x7f;
        bad_keys.push(("y=p", y_eq_p));
        let mut y1_sign = [0u8; 32];
        y1_sign[0] = 0x01;
        y1_sign[31] = 0x80;
        bad_keys.push(("y=1-sign", y1_sign));

        for (label, raw) in bad_keys {
            let bad_author_did = did_from_public_key(&PublicKey::from_bytes(raw));
            let d = EnvelopeDraft::new("example/v1", bad_author_did, CREATED_AT, 1, Value::Null);

            // Without strict_did_keys, a delegated envelope with a valid device signerKey signs
            // and verifies because VS12 only verifies ext.signerKey, never author.
            let compat_sign = SignOptions::new().profile(Profile::Portable);
            let env = sign_envelope(&d, &device_signer, Some(&device_did), &compat_sign).unwrap();
            assert!(
                verify_envelope(
                    &env,
                    &VerifyOptions::new(NOW).profile(Profile::Portable),
                    &Ed25519Verifier
                )
                .is_ok(),
                "{label}: baseline without strict_did_keys"
            );

            // With strict_did_keys(true), sign_envelope refuses the weak/invalid author DID.
            let strict_sign = SignOptions::new()
                .profile(Profile::Portable)
                .strict_did_keys(true);
            let sign_err =
                sign_envelope(&d, &device_signer, Some(&device_did), &strict_sign).unwrap_err();
            assert_eq!(
                sign_err.code(),
                ErrorCode::FederationDidUnsupported,
                "{label}: sign"
            );

            // And verify_envelope rejects it early at VS06 with FEDERATION_DID_UNSUPPORTED.
            let strict_verify = VerifyOptions::new(NOW)
                .profile(Profile::Portable)
                .strict_did_keys(true);
            let verify_err = verify_envelope(&env, &strict_verify, &Ed25519Verifier).unwrap_err();
            assert_eq!(
                verify_err.code(),
                ErrorCode::FederationDidUnsupported,
                "{label}: verify code"
            );
            assert_eq!(
                verify_err.step(),
                Some(VerifyStep::Vs06),
                "{label}: verify step"
            );
        }
    }

    #[test]
    fn strict_did_keys_rejects_bad_signer_key_at_vs07_and_at_sign() {
        let bad_device_did = did_from_public_key(&PublicKey::from_bytes(MIXED_ORDER_KEY));
        let d = draft(Value::Null);

        // Build an envelope carrying the bad ext.signerKey under Compat (skipping KD-10 match).
        let env = sign_envelope(&d, &signer(), Some(&bad_device_did), &SignOptions::new()).unwrap();

        // Without strict_did_keys, verification reaches VS12 and fails with FED_SIGNATURE_INVALID.
        let baseline = verify_envelope(
            &env,
            &VerifyOptions::new(NOW).profile(Profile::Portable),
            &Ed25519Verifier,
        )
        .unwrap_err();
        assert_eq!(baseline.code(), ErrorCode::FedSignatureInvalid);
        assert_eq!(baseline.step(), Some(VerifyStep::Vs12));

        // With strict_did_keys(true), verification rejects early at VS07 with FEDERATION_DID_UNSUPPORTED.
        let strict = verify_envelope(
            &env,
            &VerifyOptions::new(NOW)
                .profile(Profile::Portable)
                .strict_did_keys(true),
            &Ed25519Verifier,
        )
        .unwrap_err();
        assert_eq!(strict.code(), ErrorCode::FederationDidUnsupported);
        assert_eq!(strict.step(), Some(VerifyStep::Vs07));

        // sign_envelope also refuses the bad signer_key param AND bad ext.signerKey.
        let strict_sign = SignOptions::new().strict_did_keys(true);
        let err_param =
            sign_envelope(&d, &signer(), Some(&bad_device_did), &strict_sign).unwrap_err();
        assert_eq!(err_param.code(), ErrorCode::FederationDidUnsupported);

        let mut ext = Object::new();
        ext.insert("signerKey".into(), Value::String(bad_device_did));
        let err_ext = sign_envelope(&d.ext(ext), &signer(), None, &strict_sign).unwrap_err();
        assert_eq!(err_ext.code(), ErrorCode::FederationDidUnsupported);
    }

    #[test]
    fn sign_envelope_rejects_oversized_ext_with_max_bytes_exceeded() {
        // AUD-03: validate_ext must cap canonicalization bytes to limits.max_ext_bytes rather than
        // canonicalizing unbounded ext payloads before checking length.
        let mut ext = Object::new();
        ext.insert("blob".into(), Value::String("a".repeat(20_000)));
        let d = draft(Value::Null).ext(ext);
        let err = sign_envelope(&d, &signer(), None, &SignOptions::new()).unwrap_err();
        assert_eq!(err.code(), ErrorCode::ValidationFailed);
        assert_eq!(err.fields().len(), 1);
        assert_eq!(err.fields()[0].path, "ext");
        assert_eq!(
            err.fields()[0].code,
            classrupted_types::FieldErrorCode::MaxBytesExceeded
        );

        // Edge case: max_ext_bytes == 0 must still report MaxBytesExceeded, not NotCanonicalizable.
        let mut zero_opts = SignOptions::new();
        zero_opts.limits.max_ext_bytes = 0;
        let mut small_ext = Object::new();
        small_ext.insert("a".into(), Value::Number(1.0));
        let err_zero = sign_envelope(
            &draft(Value::Null).ext(small_ext),
            &signer(),
            None,
            &zero_opts,
        )
        .unwrap_err();
        assert_eq!(err_zero.code(), ErrorCode::ValidationFailed);
        assert_eq!(err_zero.fields().len(), 1);
        assert_eq!(err_zero.fields()[0].path, "ext");
        assert_eq!(
            err_zero.fields()[0].code,
            classrupted_types::FieldErrorCode::MaxBytesExceeded
        );
    }

    #[test]
    fn verify_content_digest_rejects_oversized_header_and_header_lookup_matches_case_insensitively()
    {
        use classrupted_core::request::{compute_content_digest, verify_content_digest, Request};

        // AUD-04: excessively long Content-Digest headers fail closed before comma-splitting.
        let valid = compute_content_digest(b"hello");
        assert!(verify_content_digest(&valid, b"hello"));
        let padding = ",other=1".repeat(2500); // > 16 KiB
        let huge = format!("{valid}{padding}");
        assert!(
            !verify_content_digest(&huge, b"hello"),
            "oversized Content-Digest header must fail closed"
        );

        // Request::header matches ASCII case-insensitively without allocation and rejects duplicates.
        let hdrs = [("Content-Digest", valid.as_str()), ("X-Custom", "v1")];
        let req = Request::new("POST", "https://relay.example/v1/ingest").headers(&hdrs);
        assert_eq!(req.header("content-digest"), Some(valid.as_str()));
        assert_eq!(req.header("CONTENT-DIGEST"), Some(valid.as_str()));
        assert_eq!(req.header("x-custom"), Some("v1"));
        let dup_hdrs = [("X-Dup", "1"), ("x-dup", "2")];
        let dup = Request::new("POST", "https://relay.example/v1/ingest").headers(&dup_hdrs);
        assert_eq!(dup.header("x-dup"), None);
    }
}

// ---- R2-match-F7: the `Content-Digest` algorithm name is matched without a Unicode fold ----------
//
// JS: `name.trim().toLowerCase() === "sha-256"`. The SDK compares ASCII-case-insensitively, which is
// the same verdict because no non-ASCII character can contribute to a match. The exhaustive scan
// below is the proof obligation of that claim and re-runs on every toolchain (the Unicode tables of
// `std` change between releases).

#[test]
fn content_digest_algorithm_name_needs_no_unicode_fold() {
    let alphabet = "sha-256";
    for cp in 0x80_u32..=0x0010_FFFF {
        let Some(c) = char::from_u32(cp) else {
            continue; // surrogates
        };
        // A string with a non-ASCII character `c` lower-cases to something containing `lower(c)`
        // (final-sigma context only ever produces non-ASCII sigmas). It can equal `sha-256` only if
        // every character of `lower(c)` is one of those seven characters.
        let lower: String = c.to_lowercase().collect();
        assert!(
            !lower.chars().all(|x| alphabet.contains(x)),
            "U+{cp:04X} lower-cases into the alphabet of `sha-256`: the ASCII fold is no longer equivalent"
        );
    }
    // ASCII case variants, trimmed, are accepted; look-alikes are not.
    let digest = compute_content_digest(b"{}");
    let value = digest.strip_prefix("sha-256").unwrap();
    for name in ["sha-256", "SHA-256", "Sha-256", " \tsHa-256\u{a0}"] {
        assert!(
            classrupted_core::request::verify_content_digest(&format!("{name}{value}"), b"{}"),
            "{name:?}"
        );
    }
    for name in [
        "sha-25\u{36}\u{200b}",
        "\u{17f}ha-256",
        "sha\u{2011}256",
        "sha-256x",
        "\u{212a}ha-256",
    ] {
        assert!(
            !classrupted_core::request::verify_content_digest(&format!("{name}{value}"), b"{}"),
            "{name:?}"
        );
    }
}

// ---- Phase 6 follow-up regression pins (HANDOFF.md §8) -----------------------------------------

#[test]
fn generate_nonce_accepts_all_zero_draw_by_design() {
    struct ZeroRng;
    impl classrupted_crypto::Rng for ZeroRng {
        fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), classrupted_crypto::CryptoError> {
            dest.fill(0);
            Ok(())
        }
    }

    let nonce = classrupted_core::request::generate_nonce(&mut ZeroRng).unwrap();
    // 16 zero bytes in canonical unpadded base64url is 22 'A' characters.
    assert_eq!(nonce, "AAAAAAAAAAAAAAAAAAAAAA");
    assert_eq!(nonce.len(), 22);
}

#[test]
fn od36_sign_envelope_invalid_max_depth_with_ext_is_pinned() {
    let mut ext = Object::new();
    ext.insert("x".into(), Value::String("ok".into()));
    let with_ext = draft(Value::Null).ext(ext);
    let without_ext = draft(Value::Null);

    for bad_depth in [0usize, 257usize] {
        let mut opts = SignOptions::new();
        opts.limits.max_depth = bad_depth;
        // Without ext: invalid Limits always report INTERNAL before payload inspection.
        let err_no_ext = sign_envelope(&without_ext, &signer(), None, &opts).unwrap_err();
        assert_eq!(err_no_ext.code(), ErrorCode::Internal);

        // With ext: currently mapped by validate_ext to VALIDATION_FAILED / ext (OD-36).
        let err_with_ext = sign_envelope(&with_ext, &signer(), None, &opts).unwrap_err();
        assert_eq!(err_with_ext.code(), ErrorCode::ValidationFailed);
        assert_eq!(err_with_ext.fields()[0].path, "ext");
        assert_eq!(
            err_with_ext.fields()[0].code,
            FieldErrorCode::NotCanonicalizable
        );
    }

    // max_envelope_bytes == 0 still reports INTERNAL even when ext is present.
    let mut zero_bytes = SignOptions::new();
    zero_bytes.limits.max_envelope_bytes = 0;
    let err_zero = sign_envelope(&with_ext, &signer(), None, &zero_bytes).unwrap_err();
    assert_eq!(err_zero.code(), ErrorCode::Internal);
}

#[test]
fn kd65_request_method_and_header_case_folding_behavior_is_pinned() {
    // Pins the current full-Unicode case folding behaviour documented in KD-65 / OD-35:
    // Kelvin sign U+212A lower-cases to ASCII 'k' across all Unicode versions and TS.
    let hdrs = [("x-api-\u{212a}ey", "secret")];
    let req = Request::new("post", "https://relay.example/fed/v1/inbox").headers(&hdrs);
    let base = build_signature_base(
        &req,
        &["@method", "@target-uri", "x-api-key"],
        r#"("@method" "@target-uri" "x-api-key");created=1793786400"#,
    )
    .expect("KD-65 full-Unicode header fold currently matches U+212A to 'k'");
    assert!(base.contains("\"x-api-key\": secret\n"));
    assert!(base.contains("\"@method\": POST\n"));
}
