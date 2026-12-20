//! Native Rust verification of the shared exact-byte compatibility fixtures
//! (`protocol/conformance/interop/rust-sdk-protocol-port-fixtures.json`) and the 9 declared
//! `OD-34` top-level `__proto__` divergent vectors in
//! `protocol/test-vectors/federation/envelope-differential.json`.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use classrupted_sdk::codec::{
    canonicalize_bytes, parse_strict, CanonOptions, Object, ParseOptions, Value,
};
use classrupted_sdk::crypto::{
    did_from_public_key, public_key_from_did, sha256_base64url, PublicKey,
};
use classrupted_sdk::types::Limits;
use serde_json::Value as Json;

const INTEROP_FIXTURES: &str = include_str!(
    "../../../../../protocol/conformance/interop/rust-sdk-protocol-port-fixtures.json"
);
const ENVELOPE_DIFFERENTIAL: &str =
    include_str!("../../../../../protocol/test-vectors/federation/envelope-differential.json");

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[usize::from(b >> 4)] as char);
        out.push(HEX[usize::from(b & 0x0f)] as char);
    }
    out
}

fn byte_array(v: &Json) -> Vec<u8> {
    v.as_array()
        .expect("expected byte array")
        .iter()
        .map(|n| u8::try_from(n.as_u64().expect("byte must be u64")).expect("byte <= 255"))
        .collect()
}

#[test]
fn jcs_sha256_and_did_key_fixtures_match_byte_for_byte() {
    let doc: Json = serde_json::from_str(INTEROP_FIXTURES).unwrap();
    assert_eq!(doc["schemaVersion"], 1);
    assert_eq!(doc["synthetic"], true);

    for case in doc["jcs"].as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        let raw = case["inputJson"].as_str().unwrap();
        let parsed = parse_strict(raw, &ParseOptions::default()).unwrap();
        let bytes = canonicalize_bytes(&parsed, &CanonOptions::default()).unwrap();
        assert_eq!(
            std::str::from_utf8(&bytes).unwrap(),
            case["expectedCanonical"].as_str().unwrap(),
            "canonical text mismatch for {id}"
        );
        assert_eq!(
            hex_encode(&bytes),
            case["expectedUtf8Hex"].as_str().unwrap(),
            "canonical UTF-8 hex mismatch for {id}"
        );
    }

    for case in doc["sha256Base64url"].as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        let input = byte_array(&case["inputBytes"]);
        assert_eq!(
            sha256_base64url(&input),
            case["expectedBase64url"].as_str().unwrap(),
            "sha256Base64url mismatch for {id}"
        );
    }

    for case in doc["didKey"].as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        let pk_bytes = byte_array(&case["publicKeyBytes"]);
        let pk = PublicKey::from_slice(&pk_bytes).unwrap();
        let expected_did = case["did"].as_str().unwrap();
        assert_eq!(did_from_public_key(&pk), expected_did, "did encode {id}");
        let decoded = public_key_from_did(expected_did).unwrap();
        assert_eq!(decoded.as_bytes(), pk_bytes.as_slice(), "did decode {id}");
    }
}

#[cfg(feature = "ed25519")]
#[test]
fn envelope_cid_sign_verify_and_rejections_match_byte_for_byte() {
    use classrupted_sdk::crypto::ed25519::{Ed25519Signer, Ed25519Verifier};
    use classrupted_sdk::crypto::SecretSeed;
    use classrupted_sdk::envelope::{
        cid_of, sign_envelope, verify_envelope_bytes, verify_envelope_text, Envelope,
        EnvelopeDraft, Profile, SignOptions, VerifyOptions,
    };

    let doc: Json = serde_json::from_str(INTEROP_FIXTURES).unwrap();
    let limits = Limits::PROTOCOL_DEFAULT;

    for case in doc["envelopes"].as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        let seed_bytes = byte_array(&case["seedBytes"]);
        let seed = SecretSeed::from_slice(&seed_bytes).unwrap();
        let signer = Ed25519Signer::from_seed(&seed);

        let draft_json = serde_json::to_string(&case["draft"]).unwrap();
        let parsed = parse_strict(&draft_json, &ParseOptions::from_limits(&limits)).unwrap();
        let Value::Object(obj) = parsed else {
            panic!("draft must be JSON object for {id}");
        };

        // cid_of matches expectedCid verbatim.
        let computed_cid = cid_of(&Envelope::from_object(obj.clone()), &limits).unwrap();
        assert_eq!(
            computed_cid,
            case["expectedCid"].as_str().unwrap(),
            "cid mismatch for {id}"
        );

        // Deterministic sign_envelope reproduces exact canonical bytes, cid, and sig.
        let kind = obj.get("type").and_then(Value::as_str).unwrap();
        let author = obj.get("author").and_then(Value::as_str).unwrap();
        let created_at = obj.get("createdAt").and_then(Value::as_str).unwrap();
        let seq = obj.get("seq").and_then(Value::as_f64).unwrap() as u64;
        let payload = obj.get("payload").unwrap().clone();
        let mut draft = EnvelopeDraft::new(kind, author, created_at, seq, payload);
        if let Some(prev) = obj.get("prev").and_then(Value::as_str) {
            draft = draft.prev(prev);
        }
        if let Some(Value::Object(ext)) = obj.get("ext") {
            let ext_clone: Object = ext.clone();
            draft = draft.ext(ext_clone);
        }

        let signed = sign_envelope(
            &draft,
            &signer,
            None,
            &SignOptions::new().profile(Profile::Portable),
        )
        .unwrap();
        let canonical = signed.to_canonical_json(&limits).unwrap();
        assert_eq!(
            canonical,
            case["expectedCanonical"].as_str().unwrap(),
            "canonical JSON mismatch for {id}"
        );
        assert_eq!(
            hex_encode(canonical.as_bytes()),
            case["expectedCanonicalUtf8Hex"].as_str().unwrap(),
            "canonical UTF-8 hex mismatch for {id}"
        );
        assert_eq!(
            signed.cid().unwrap(),
            case["expectedCid"].as_str().unwrap(),
            "signed cid mismatch for {id}"
        );
        assert_eq!(
            signed.sig().unwrap(),
            case["expectedSig"].as_str().unwrap(),
            "signed sig mismatch for {id}"
        );

        // verify_envelope_text and verify_envelope_bytes both succeed with exact metadata.
        let opts = VerifyOptions::new(0).profile(Profile::Portable);
        let vt = verify_envelope_text(&canonical, &opts, &Ed25519Verifier).unwrap();
        let vb = verify_envelope_bytes(canonical.as_bytes(), &opts, &Ed25519Verifier).unwrap();
        assert_eq!(vt, vb, "text vs bytes verify mismatch for {id}");
        assert_eq!(vt.cid, case["expectedCid"].as_str().unwrap());
        assert_eq!(vt.signer_key, case["expectedSignerKey"].as_str().unwrap());
        assert_eq!(
            vt.signer_key == vt.author,
            case["expectedSignerIsAuthor"].as_bool().unwrap()
        );
    }

    // Rejection cases must match the declared Rust SDK error codes verbatim.
    for case in doc["rejections"].as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        let wire = case["wire"].as_str().unwrap();
        let want_code = case["expectedRustSdkCode"].as_str().unwrap();
        let err = verify_envelope_text(
            wire,
            &VerifyOptions::new(0).profile(Profile::Compat),
            &Ed25519Verifier,
        )
        .expect_err(&format!("expected rejection for {id}"));
        assert_eq!(
            err.code().as_str(),
            want_code,
            "rejection code mismatch for {id}"
        );
    }
}

#[cfg(feature = "ed25519")]
#[test]
fn od34_nine_proto_top_level_vectors_match_declared_native_rust_sdk_default() {
    use classrupted_sdk::crypto::ed25519::Ed25519Verifier;
    use classrupted_sdk::envelope::{verify_envelope_text, Profile, VerifyOptions};
    use std::collections::HashMap;

    let fixtures: Json = serde_json::from_str(INTEROP_FIXTURES).unwrap();
    let diff: Json = serde_json::from_str(ENVELOPE_DIFFERENTIAL).unwrap();

    let od34 = &fixtures["declaredDivergences"]["od34TopLevelProto"];
    assert_eq!(od34["decisionId"], "OD-34");
    assert_eq!(od34["vectorCount"], 9);
    let vectors = od34["vectors"].as_array().unwrap();
    assert_eq!(vectors.len(), 9);

    let non_repro: HashMap<&str, &Json> = diff["non_reproducible"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| (c["id"].as_str().unwrap(), c))
        .collect();

    let mut cid_mismatches = 0usize;
    let mut verified_ok = 0usize;

    for entry in vectors {
        let id = entry["vectorId"].as_str().unwrap();
        let vec = non_repro
            .get(id)
            .unwrap_or_else(|| panic!("missing {id} in envelope-differential.json"));
        let raw = vec["envelope_json"].as_str().unwrap();
        let now = vec["now"].as_i64().unwrap();
        let want = &entry["rustSdkDefaultExpect"];

        for profile in [Profile::Compat, Profile::Portable] {
            let res = verify_envelope_text(
                raw,
                &VerifyOptions::new(now).profile(profile),
                &Ed25519Verifier,
            );
            if want["ok"].as_bool().unwrap() {
                let v = res.unwrap_or_else(|e| panic!("{id} ({profile:?}) expected ok, got {e}"));
                assert_eq!(v.cid, want["cid"].as_str().unwrap(), "{id}");
                if profile == Profile::Compat {
                    verified_ok += 1;
                }
            } else {
                let err = res.expect_err(&format!("{id} ({profile:?}) expected error"));
                assert_eq!(
                    err.code().as_str(),
                    want["error_code"].as_str().unwrap(),
                    "{id} ({profile:?})"
                );
                if profile == Profile::Compat {
                    cid_mismatches += 1;
                }
            }
        }
    }

    assert_eq!(
        cid_mismatches, 6,
        "expected 6 appended __proto__ CID mismatches"
    );
    assert_eq!(
        verified_ok, 3,
        "expected 3 signed __proto__ native Rust SDK accepts"
    );
}
