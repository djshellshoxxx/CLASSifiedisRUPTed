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
