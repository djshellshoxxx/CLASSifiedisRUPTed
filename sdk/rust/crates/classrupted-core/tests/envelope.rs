//! Signing, golden envelopes, determinism, policy and limits of the envelope layer.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use classrupted_codec::{parse_strict, Object, ParseOptions, Value};
use classrupted_core::{
    cid_of, sign_envelope, signing_bytes, verify_envelope, verify_envelope_bytes, CreatedAtCheck,
    CreatedAtStatus, Envelope, EnvelopeDraft, NotChecked, PayloadPresence, Profile, SignOptions,
    VerifyOptions, VerifyStep,
};
use classrupted_crypto::ed25519::{Ed25519Signer, Ed25519Verifier};
use classrupted_crypto::{did_from_public_key, SecretSeed, Signer};
use classrupted_types::{ErrorCode, FieldErrorCode, Limits};
use serde_json::Value as J;

const GOLDEN: &str =
    include_str!("../../../../../protocol/test-vectors/federation/envelope-golden.json");
const NOW: i64 = 1_793_786_400_000;

fn golden() -> J {
    serde_json::from_str(GOLDEN).unwrap()
}

fn seed_of(g: &J, who: &str) -> SecretSeed {
    let hex = g["keys"][who]["seedHex"].as_str().unwrap();
    let bytes: Vec<u8> = (0..32)
        .map(|i| u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).unwrap())
        .collect();
    SecretSeed::from_slice(&bytes).unwrap()
}

fn to_value(j: &J) -> Value {
    parse_strict(&j.to_string(), &ParseOptions::default()).unwrap()
}

/// Draft that, signed by the right key, must reproduce the golden envelope byte for byte.
fn draft_of(env: &J) -> EnvelopeDraft {
    let mut d = EnvelopeDraft::new(
        env["type"].as_str().unwrap(),
        env["author"].as_str().unwrap(),
        env["createdAt"].as_str().unwrap(),
        env["seq"].as_u64().unwrap(),
        to_value(&env["payload"]),
    );
    if let Some(p) = env["prev"].as_str() {
        d = d.prev(p);
    }
    if let Some(ext) = env.get("ext") {
        let Value::Object(o) = to_value(ext) else {
            panic!("ext")
        };
        d = d.ext(o);
    }
    d
}

fn canonical(env: &J) -> String {
    let v = to_value(env);
    classrupted_codec::canonicalize(&v, &classrupted_codec::CanonOptions::default()).unwrap()
}

#[test]
fn golden_envelopes_are_reproduced_byte_for_byte_by_signing() {
    let g = golden();
    for (name, who, via_device) in [
        ("rootSigned", "root", false),
        ("deviceSigned", "device", true),
        ("relaySigned", "relay", false),
    ] {
        let want = &g["federationEnvelopes"][name];
        let signer = Ed25519Signer::from_seed(&seed_of(&g, who));
        let mut draft = draft_of(want);
        // The golden `ext.signerKey` is what `signer_key` merges in; pass it the TS way.
        let signer_key = via_device.then(|| {
            let Some(Value::Object(ext)) = draft.ext.clone().map(Value::Object) else {
                panic!("ext")
            };
            let did = ext.get("signerKey").unwrap().as_str().unwrap().to_owned();
            let mut ext = ext;
            ext.remove("signerKey");
            draft.ext = Some(ext);
            did
        });
        for profile in [Profile::Compat, Profile::Portable] {
            let env = sign_envelope(
                &draft,
                &signer,
                signer_key.as_deref(),
                &SignOptions::new().profile(profile),
            )
            .unwrap();
            let got = env.to_canonical_json(&Limits::PROTOCOL_DEFAULT).unwrap();
            assert_eq!(got, canonical(want), "{name} {profile:?}");
            let v = verify_envelope(
                &env,
                &VerifyOptions::new(NOW).profile(profile),
                &Ed25519Verifier,
            )
            .unwrap();
            assert_eq!(v.cid, want["cid"].as_str().unwrap());
            assert_eq!(v.author, want["author"].as_str().unwrap());
        }
    }
}

#[test]
fn golden_envelopes_verify_from_wire_text_in_both_profiles() {
    let g = golden();
    for name in ["rootSigned", "deviceSigned", "relaySigned"] {
        let wire = g["federationEnvelopes"][name].to_string();
        for profile in [Profile::Compat, Profile::Portable] {
            let v = verify_envelope_bytes(
                wire.as_bytes(),
                &VerifyOptions::new(NOW).profile(profile),
                &Ed25519Verifier,
            )
            .unwrap();
            assert_eq!(v.payload, PayloadPresence::Present);
            assert_eq!(v.not_checked().len(), 4);
            assert!(v.not_checked().contains(&NotChecked::Delegation));
            assert_eq!(v.created_at, CreatedAtStatus::NotChecked);
            assert_eq!(v.created_at_ms, NOW);
        }
    }
}

#[test]
fn cid_and_signing_bytes_match_spec_worked_example() {
    let g = golden();
    let env = Envelope::from_object(match to_value(&g["federationEnvelopes"]["rootSigned"]) {
        Value::Object(o) => o,
        _ => panic!(),
    });
    let limits = Limits::PROTOCOL_DEFAULT;
    assert_eq!(
        cid_of(&env, &limits).unwrap(),
        "sha256-zlT7ziL9KRJDJb2OeysWQnB9TZxlcpbPBQTcPuIcKIc"
    );
    let m = signing_bytes(&env, &limits).unwrap();
    assert_eq!(m.len(), 396, "CR-PROTO-0003 section 4: M is 396 bytes");
    let text = String::from_utf8(m).unwrap();
    assert!(text.starts_with(
        "{\"author\":\"did:key:z6MkehRgf7yJbgaGfYsdoAsKdBPE3dj2CYhowQdcjqSJgvVd\",\"cid\":\"sha256-zlT7"
    ));
    assert!(!text.contains("\"sig\""));
    assert_eq!(
        env.to_canonical_json(&limits).unwrap().len(),
        491,
        "final canonical envelope is 491 bytes"
    );
}

fn signer(byte: u8) -> (Ed25519Signer, String) {
    let s = Ed25519Signer::from_seed(&SecretSeed::from_bytes([byte; 32]));
    let did = did_from_public_key(&s.public_key());
    (s, did)
}

fn draft(author: &str) -> EnvelopeDraft {
    EnvelopeDraft::new(
        "example/v1",
        author,
        "2026-11-04T10:00:00.000Z",
        1,
        Value::Null,
    )
}

fn err_code<T: core::fmt::Debug>(r: Result<T, classrupted_core::EnvelopeError>) -> ErrorCode {
    r.unwrap_err().code()
}

#[test]
fn signing_is_deterministic_and_validates_the_draft() {
    let (s, did) = signer(1);
    let a = sign_envelope(&draft(&did), &s, None, &SignOptions::new()).unwrap();
    let b = sign_envelope(&draft(&did), &s, None, &SignOptions::new()).unwrap();
    assert_eq!(a, b);

    let nc = ErrorCode::FederationEnvelopeNotCanonicalizable;
    let o = SignOptions::new();
    let mut d = draft(&did);
    d.kind = String::new();
    assert_eq!(err_code(sign_envelope(&d, &s, None, &o)), nc);
    let mut d = draft(&did);
    d.seq = 0;
    assert_eq!(err_code(sign_envelope(&d, &s, None, &o)), nc);
    let mut d = draft(&did);
    d.created_at = "2026-11-04 10:00:00".into();
    assert_eq!(err_code(sign_envelope(&d, &s, None, &o)), nc);
    let d = draft("did:web:example.com");
    assert_eq!(
        err_code(sign_envelope(&d, &s, None, &o)),
        ErrorCode::FederationDidUnsupported
    );
    assert_eq!(
        err_code(sign_envelope(&draft(&did), &s, Some("not-a-did"), &o)),
        ErrorCode::FederationDidUnsupported
    );
}

#[test]
fn seq_above_2_pow_53_is_refused_by_the_producer() {
    let (s, did) = signer(2);
    let mut d = draft(&did);
    d.seq = 9_007_199_254_740_991;
    assert!(sign_envelope(&d, &s, None, &SignOptions::new()).is_ok());
    d.seq = 9_007_199_254_740_992;
    assert_eq!(
        err_code(sign_envelope(&d, &s, None, &SignOptions::new())),
        ErrorCode::FederationEnvelopeNotCanonicalizable
    );
}

#[test]
fn ext_is_validated_at_signing_with_crit_as_the_understood_set() {
    let (s, did) = signer(3);
    let mut ext = Object::new();
    ext.insert("flag".into(), Value::Bool(true));
    ext.insert(
        "crit".into(),
        Value::Array(vec![Value::String("flag".into())]),
    );
    let ok = sign_envelope(&draft(&did).ext(ext), &s, None, &SignOptions::new()).unwrap();
    // The verifier does not understand `flag`, so a critical unknown member is refused...
    let e = verify_envelope(&ok, &VerifyOptions::new(NOW), &Ed25519Verifier).unwrap_err();
    assert_eq!(e.code(), ErrorCode::ValidationFailed);
    assert_eq!(e.fields()[0].path, "ext.crit");
    assert_eq!(e.fields()[0].code, FieldErrorCode::UnknownCriticalExt);
    assert_eq!(e.step(), Some(VerifyStep::Vs03));
    // ...and a verifier that understands it accepts.
    verify_envelope(
        &ok,
        &VerifyOptions::new(NOW).understood_ext(["flag"]),
        &Ed25519Verifier,
    )
    .unwrap();

    let mut ext = Object::new();
    ext.insert("crit".into(), Value::Array(vec![]));
    let e = sign_envelope(&draft(&did).ext(ext), &s, None, &SignOptions::new()).unwrap_err();
    assert_eq!(e.code(), ErrorCode::ValidationFailed);
    assert_eq!(e.fields()[0].code, FieldErrorCode::InvalidCritArray);
}

#[test]
fn device_key_signs_with_signer_key_merged_into_ext() {
    let (root, root_did) = signer(4);
    let (device, device_did) = signer(5);
    let env = sign_envelope(
        &draft(&root_did),
        &device,
        Some(&device_did),
        &SignOptions::new(),
    )
    .unwrap();
    assert_eq!(
        env.ext().unwrap().get("signerKey").unwrap().as_str(),
        Some(device_did.as_str())
    );
    let v = verify_envelope(&env, &VerifyOptions::new(NOW), &Ed25519Verifier).unwrap();
    assert_eq!(v.author, root_did);
    assert_eq!(v.signer_key, device_did);
    // Signed by the wrong key for the named signer: TS-compatible signing emits an envelope that
    // fails VS12 (KD-10); `portable` refuses to produce it.
    let bad = sign_envelope(&draft(&root_did), &device, None, &SignOptions::new()).unwrap();
    let e = verify_envelope(&bad, &VerifyOptions::new(NOW), &Ed25519Verifier).unwrap_err();
    assert_eq!(e.code(), ErrorCode::FedSignatureInvalid);
    assert_eq!(e.step(), Some(VerifyStep::Vs12));
    let e = sign_envelope(
        &draft(&root_did),
        &device,
        None,
        &SignOptions::new().profile(Profile::Portable),
    )
    .unwrap_err();
    assert_eq!(e.code(), ErrorCode::FedSignatureInvalid);
    drop(root);
}

#[test]
fn signed_size_bound_is_len_m_plus_95() {
    let (s, did) = signer(6);
    let build = |n: usize| {
        let mut d = draft(&did);
        d.payload = Value::String("a".repeat(n));
        sign_envelope(&d, &s, None, &SignOptions::new())
    };
    // Find the largest payload that fits: the canonical envelope must be exactly 262144 bytes.
    let base = build(0)
        .unwrap()
        .to_canonical_json(&Limits::PROTOCOL_DEFAULT)
        .unwrap()
        .len();
    let fit = 262_144 - base;
    let env = build(fit).unwrap();
    assert_eq!(
        env.to_canonical_json(&Limits::PROTOCOL_DEFAULT)
            .unwrap()
            .len(),
        262_144
    );
    assert_eq!(
        err_code(build(fit + 1)),
        ErrorCode::FederationEnvelopeNotCanonicalizable
    );
    // And the maximal envelope still verifies from the wire.
    let wire = env.to_canonical_json(&Limits::PROTOCOL_DEFAULT).unwrap();
    verify_envelope_bytes(wire.as_bytes(), &VerifyOptions::new(NOW), &Ed25519Verifier).unwrap();
}

#[test]
fn missing_payload_verifies_and_is_reported() {
    // KD-06: TS verifies an envelope without `payload`; the Rust producer refuses to build one,
    // so craft it by removing the member and re-signing at the byte level.
    let (s, did) = signer(7);
    let env = sign_envelope(&draft(&did), &s, None, &SignOptions::new()).unwrap();
    let mut obj = env.into_object();
    obj.remove("payload");
    obj.remove("cid");
    obj.remove("sig");
    let unsigned = Envelope::from_object(obj.clone());
    let cid = cid_of(&unsigned, &Limits::PROTOCOL_DEFAULT).unwrap();
    obj.insert("cid".into(), Value::String(cid));
    let m = signing_bytes(
        &Envelope::from_object(obj.clone()),
        &Limits::PROTOCOL_DEFAULT,
    )
    .unwrap();
    let sig = s.sign(&m).unwrap();
    obj.insert(
        "sig".into(),
        Value::String(classrupted_codec::base64url::encode(sig.as_bytes())),
    );
    let v = verify_envelope(
        &Envelope::from_object(obj),
        &VerifyOptions::new(NOW),
        &Ed25519Verifier,
    )
    .unwrap();
    assert_eq!(v.payload, PayloadPresence::Absent);
}

#[test]
fn created_at_skew_is_reported_never_enforced() {
    let g = golden();
    let wire = g["federationEnvelopes"]["rootSigned"].to_string();
    let check = |now: i64, max: u64| {
        verify_envelope_bytes(
            wire.as_bytes(),
            &VerifyOptions::new(now)
                .created_at_check(CreatedAtCheck::ReportSkew { max_skew_ms: max }),
            &Ed25519Verifier,
        )
        .unwrap()
        .created_at
    };
    assert_eq!(check(NOW, 0), CreatedAtStatus::WithinSkew);
    assert_eq!(check(NOW + 1000, 1000), CreatedAtStatus::WithinSkew);
    assert_eq!(
        check(NOW + 1001, 1000),
        CreatedAtStatus::Skewed { delta_ms: -1001 }
    );
    assert_eq!(
        check(NOW - 5000, 1000),
        CreatedAtStatus::Skewed { delta_ms: 5000 }
    );
}

#[test]
fn hand_built_objects_get_the_same_limits_as_wire_input() {
    let g = golden();
    let Value::Object(mut obj) = to_value(&g["federationEnvelopes"]["rootSigned"]) else {
        panic!()
    };
    // Depth 33 payload: refused at VS01 even though nothing "parsed" it.
    let mut deep = Value::Null;
    for _ in 0..40 {
        deep = Value::Array(vec![deep]);
    }
    obj.insert("payload".into(), deep);
    let e = verify_envelope(
        &Envelope::from_object(obj),
        &VerifyOptions::new(NOW),
        &Ed25519Verifier,
    )
    .unwrap_err();
    assert_eq!(e.code(), ErrorCode::FederationEnvelopeNotCanonicalizable);
    assert_eq!(e.step(), Some(VerifyStep::Vs01));
    // Non-finite numbers cannot be canonicalized.
    let Value::Object(mut obj) = to_value(&g["federationEnvelopes"]["rootSigned"]) else {
        panic!()
    };
    obj.insert("payload".into(), Value::Number(f64::NAN));
    let e = verify_envelope(
        &Envelope::from_object(obj),
        &VerifyOptions::new(NOW),
        &Ed25519Verifier,
    )
    .unwrap_err();
    assert_eq!(e.code(), ErrorCode::FederationEnvelopeNotCanonicalizable);
}

#[test]
fn error_order_follows_the_pipeline() {
    // CRP-ENV-041: neither sig nor cid -> signature error first; ext error before the v check.
    let g = golden();
    let base = g["federationEnvelopes"]["rootSigned"].clone();
    let run = |j: &J| {
        verify_envelope_bytes(
            j.to_string().as_bytes(),
            &VerifyOptions::new(NOW),
            &Ed25519Verifier,
        )
        .unwrap_err()
    };
    let mut j = base.clone();
    j.as_object_mut().unwrap().remove("sig");
    j.as_object_mut().unwrap().remove("cid");
    assert_eq!(run(&j).code(), ErrorCode::FedSignatureInvalid);
    let mut j = base.clone();
    j["v"] = J::from(2);
    j["ext"] = J::from(5);
    assert_eq!(run(&j).code(), ErrorCode::ValidationFailed);
    let mut j = base.clone();
    j["v"] = J::from(2);
    assert_eq!(run(&j).code(), ErrorCode::UnsupportedSchemaVersion);
    let mut j = base;
    j["payload"]["title"] = J::from("tampered");
    assert_eq!(run(&j).code(), ErrorCode::FederationCidMismatch);
}

#[test]
fn zero_limits_are_an_internal_error_not_a_panic() {
    let g = golden();
    let wire = g["federationEnvelopes"]["rootSigned"].to_string();
    let mut limits = Limits::PROTOCOL_DEFAULT;
    limits.max_depth = 0;
    let e = verify_envelope_bytes(
        wire.as_bytes(),
        &VerifyOptions::new(NOW).limits(limits),
        &Ed25519Verifier,
    )
    .unwrap_err();
    assert_eq!(e.code(), ErrorCode::Internal);
}
