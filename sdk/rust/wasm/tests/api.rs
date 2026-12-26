//! Native integration tests for `classrupted-wasm`'s pure-Rust boundary API.
//!
//! Verifies every exported operation, golden federation/RFC 8032 vectors (including all 8
//! small-order public keys and malleable `S + L`), structured error envelopes, and panic-freedom
//! on malformed inputs.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use classrupted_wasm::api;
use serde_json::{json, Value};

const ENVELOPE_GOLDEN: &str =
    include_str!("../../../../tests/fixtures/federation/envelope-golden.json");
const RFC8032: &str = include_str!("../../../../tests/fixtures/federation/rfc8032.json");

fn parse_env(raw: &str) -> Value {
    serde_json::from_str(raw).expect("every API response must be valid JSON")
}

fn unwrap_ok(raw: &str) -> Value {
    let v = parse_env(raw);
    assert_eq!(v["ok"], json!(true), "expected ok=true, got {v}");
    v["value"].clone()
}

fn unwrap_err(raw: &str) -> Value {
    let v = parse_env(raw);
    assert_eq!(v["ok"], json!(false), "expected ok=false, got {v}");
    let err = v["error"].clone();
    assert!(err["code"].is_string(), "error.code missing in {v}");
    assert!(
        err["reason"].is_string() || err["reason"].is_null(),
        "error.reason must be string or null in {v}"
    );
    assert!(err["message"].is_string(), "error.message missing in {v}");
    err
}

fn decode_hex(hex: &str) -> Vec<u8> {
    assert_eq!(hex.len() % 2, 0);
    (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
        .collect()
}

#[test]
fn sdk_info_reports_protocol_and_features() {
    let info = unwrap_ok(&api::sdk_info());
    assert_eq!(info["protocolVersion"], json!(1));
    assert_eq!(info["sdkVersion"], json!("0.1.0"));
    assert_eq!(info["implementation"], json!("classrupted-rust-wasm"));
    let features: Vec<&str> = info["features"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f.as_str().unwrap())
        .collect();
    for expected in ["ed25519", "matching", "parser-api", "nfc"] {
        assert!(features.contains(&expected), "missing feature {expected}");
    }
}

#[test]
fn canonicalize_and_parse_strict_json_enforce_rfc8785_and_limits() {
    // Member sorting by UTF-16 code units + whitespace removal + -0 -> 0.
    let ok = unwrap_ok(&api::canonicalize_json(
        br#" { "b": -0.0, "a": [1.0, true, null] } "#,
    ));
    assert_eq!(ok["canonical"], json!(r#"{"a":[1,true,null],"b":0}"#));

    // Duplicate key rejected cleanly.
    let dup = unwrap_err(&api::canonicalize_json(br#"{"a":1,"a":2}"#));
    assert_eq!(dup["code"], json!("CODEC_REJECTED"));
    assert_eq!(dup["reason"], json!("duplicate_key"));

    // Invalid UTF-8 rejected cleanly.
    let bad_utf8 = unwrap_err(&api::canonicalize_json(&[0xFF, 0xFE]));
    assert_eq!(bad_utf8["code"], json!("CODEC_REJECTED"));
    assert_eq!(bad_utf8["reason"], json!("invalid_utf8"));

    // parse_strict_json options: rejectFloats, maxDepth, bom.
    let ok_strict = unwrap_ok(&api::parse_strict_json(
        br#"{"x":42}"#,
        r#"{"rejectFloats":true,"maxDepth":4}"#,
    ));
    assert_eq!(ok_strict["canonical"], json!(r#"{"x":42}"#));

    let float_err = unwrap_err(&api::parse_strict_json(
        br#"{"x":1.5}"#,
        r#"{"rejectFloats":true}"#,
    ));
    assert_eq!(float_err["code"], json!("CODEC_REJECTED"));
    assert_eq!(float_err["reason"], json!("float_not_allowed"));

    let bom_input = b"\xEF\xBB\xBF{\"a\":1}";
    let bom_reject = unwrap_err(&api::parse_strict_json(bom_input, ""));
    assert_eq!(bom_reject["reason"], json!("byte_order_mark"));

    let bom_strip = unwrap_ok(&api::parse_strict_json(bom_input, r#"{"bom":"strip"}"#));
    assert_eq!(bom_strip["canonical"], json!(r#"{"a":1}"#));

    // Malformed options JSON never panics.
    let bad_opts = unwrap_err(&api::parse_strict_json(b"{}", "{not-json"));
    assert_eq!(bad_opts["code"], json!("VALIDATION_FAILED"));
}

#[test]
fn sha256_and_base64url_roundtrip_and_strict_decode() {
    // SHA-256("") = 47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU
    let empty_hash = unwrap_ok(&api::sha256_base64url(b""));
    assert_eq!(
        empty_hash,
        json!("47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU")
    );

    let payload = [0u8, 1, 2, 253, 254, 255];
    let encoded = unwrap_ok(&api::base64url_encode(&payload));
    assert_eq!(encoded, json!("AAEC_f7_"));

    let decoded = unwrap_ok(&api::base64url_decode(encoded.as_str().unwrap(), 64));
    let bytes: Vec<u8> = decoded["bytes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| n.as_u64().unwrap() as u8)
        .collect();
    assert_eq!(bytes, payload);

    // Padded base64url rejected.
    let padded = unwrap_err(&api::base64url_decode("AA==", 64));
    assert_eq!(padded["code"], json!("CODEC_REJECTED"));
    assert_eq!(padded["reason"], json!("invalid_base64_alphabet"));

    // Size limit enforced.
    let too_big = unwrap_err(&api::base64url_decode("AAEC_f7_", 3));
    assert_eq!(too_big["code"], json!("CODEC_REJECTED"));
    assert_eq!(too_big["reason"], json!("base64_too_large"));
}

#[test]
fn did_key_and_ed25519_match_rfc8032_and_reject_small_order_and_malleable() {
    let rfc: Value = serde_json::from_str(RFC8032).unwrap();

    // All RFC 8032 test vectors: key derivation, signing, strict verification, did:key roundtrip.
    for vec in rfc["vectors"].as_array().unwrap() {
        let seed = decode_hex(vec["secretKey"].as_str().unwrap());
        let expected_pk = decode_hex(vec["publicKey"].as_str().unwrap());
        let msg = decode_hex(vec["messageHex"].as_str().unwrap());
        let expected_sig = decode_hex(vec["signature"].as_str().unwrap());

        let derived = unwrap_ok(&api::ed25519_public_key(&seed));
        assert_eq!(derived["publicKeyHex"], vec["publicKey"]);

        let did_val = unwrap_ok(&api::did_key_encode(&expected_pk));
        assert_eq!(did_val["did"], derived["did"]);

        let decoded_did = unwrap_ok(&api::did_key_decode(did_val["did"].as_str().unwrap()));
        assert_eq!(decoded_did["publicKeyHex"], vec["publicKey"]);

        let signed = unwrap_ok(&api::ed25519_sign(&seed, &msg));
        assert_eq!(signed["signatureHex"], vec["signature"]);

        let verified = unwrap_ok(&api::ed25519_verify_strict(
            &expected_pk,
            &msg,
            &expected_sig,
        ));
        assert_eq!(verified["valid"], json!(true));
    }

    // Malleable S + L vector MUST be rejected.
    for mal in rfc["malleableVectors"].as_array().unwrap() {
        let pk = decode_hex(mal["publicKey"].as_str().unwrap());
        let msg = decode_hex(mal["messageHex"].as_str().unwrap());
        let sig = decode_hex(mal["signature"].as_str().unwrap());
        let err = unwrap_err(&api::ed25519_verify_strict(&pk, &msg, &sig));
        assert_eq!(err["code"], json!("FED_SIGNATURE_INVALID"));
        assert!(
            matches!(
                err["reason"].as_str(),
                Some("scalar_not_reduced" | "scalar_high_bits")
            ),
            "unexpected malleable reason: {err}"
        );
    }

    // ALL 8 small-order public keys MUST be rejected by ed25519_verify_strict.
    let zero_sig = [0u8; 64];
    for hex_pk in rfc["smallOrderPublicKeys"].as_array().unwrap() {
        let pk = decode_hex(hex_pk.as_str().unwrap());
        let err = unwrap_err(&api::ed25519_verify_strict(&pk, b"hello", &zero_sig));
        assert_eq!(err["code"], json!("FED_SIGNATURE_INVALID"));
        assert!(
            matches!(
                err["reason"].as_str(),
                Some("public_key_small_order" | "public_key_non_canonical")
            ),
            "unexpected small-order reason for {hex_pk}: {err}"
        );
    }

    // Wrong key / seed lengths return clean error envelopes (never panic).
    assert_eq!(
        unwrap_err(&api::ed25519_public_key(&[1, 2, 3]))["code"],
        json!("FED_SIGNATURE_INVALID")
    );
    assert_eq!(
        unwrap_err(&api::did_key_encode(&[0u8; 31]))["code"],
        json!("FED_SIGNATURE_INVALID")
    );
    assert_eq!(
        unwrap_err(&api::did_key_decode("did:web:example.com"))["code"],
        json!("FEDERATION_DID_UNSUPPORTED")
    );
}

#[test]
fn golden_envelopes_cid_sign_and_verify_bytes_and_text() {
    let golden: Value = serde_json::from_str(ENVELOPE_GOLDEN).unwrap();
    let root_seed = decode_hex(golden["keys"]["root"]["seedHex"].as_str().unwrap());
    let device_seed = decode_hex(golden["keys"]["device"]["seedHex"].as_str().unwrap());
    let root_env = &golden["federationEnvelopes"]["rootSigned"];
    let device_env = &golden["federationEnvelopes"]["deviceSigned"];
    let root_text = serde_json::to_string(root_env).unwrap();
    let device_text = serde_json::to_string(device_env).unwrap();

    // cid_of_envelope matches golden CID verbatim.
    let cid_res = unwrap_ok(&api::cid_of_envelope(&root_text));
    assert_eq!(cid_res["cid"], root_env["cid"]);

    // verify_envelope_text and verify_envelope_bytes succeed on rootSigned & deviceSigned.
    let verify_opts = json!({ "nowMs": 1_793_786_400_000_i64, "profile": "portable" }).to_string();
    let v_root_bytes = unwrap_ok(&api::verify_envelope_bytes(
        root_text.as_bytes(),
        &verify_opts,
    ));
    assert_eq!(v_root_bytes["cid"], root_env["cid"]);
    assert_eq!(v_root_bytes["author"], root_env["author"]);
    assert_eq!(v_root_bytes["signerKey"], root_env["author"]);
    assert_eq!(v_root_bytes["payload"], json!("present"));

    let v_device_text = unwrap_ok(&api::verify_envelope_text(&device_text, &verify_opts));
    assert_eq!(v_device_text["cid"], device_env["cid"]);
    assert_eq!(v_device_text["author"], device_env["author"]);
    assert_eq!(v_device_text["signerKey"], golden["keys"]["device"]["did"]);

    // BOM-prefixed bytes rejected in default/portable profile, accepted in compat profile.
    let mut with_bom = b"\xEF\xBB\xBF".to_vec();
    with_bom.extend_from_slice(root_text.as_bytes());
    let bom_err = unwrap_err(&api::verify_envelope_bytes(&with_bom, ""));
    assert_eq!(
        bom_err["code"],
        json!("FEDERATION_ENVELOPE_NOT_CANONICALIZABLE")
    );
    assert_eq!(bom_err["reason"], json!("bom"));
    let bom_compat = unwrap_ok(&api::verify_envelope_bytes(
        &with_bom,
        r#"{"profile":"compat","nowMs":1793786400000}"#,
    ));
    assert_eq!(bom_compat["cid"], root_env["cid"]);

    // Re-signing the root draft reproduces the exact golden CID and signature byte for byte!
    let draft = json!({
        "type": root_env["type"],
        "author": root_env["author"],
        "createdAt": root_env["createdAt"],
        "seq": root_env["seq"],
        "prev": root_env["prev"],
        "payload": root_env["payload"],
        "ext": root_env["ext"],
    })
    .to_string();
    let signed = unwrap_ok(&api::sign_envelope(
        &draft,
        &root_seed,
        r#"{"profile":"portable"}"#,
    ));
    assert_eq!(signed["cid"], root_env["cid"]);
    assert_eq!(signed["sig"], root_env["sig"]);

    // Re-signing deviceSigned via signerKey option reproduces golden deviceSigned verbatim!
    let device_draft = json!({
        "type": device_env["type"],
        "author": device_env["author"],
        "createdAt": device_env["createdAt"],
        "seq": device_env["seq"],
        "prev": device_env["prev"],
        "payload": device_env["payload"],
        "ext": { "stream": "pub", "audience": "public" },
    })
    .to_string();
    let device_opts = json!({
        "profile": "portable",
        "signerKey": golden["keys"]["device"]["did"],
    })
    .to_string();
    let signed_dev = unwrap_ok(&api::sign_envelope(
        &device_draft,
        &device_seed,
        &device_opts,
    ));
    assert_eq!(signed_dev["cid"], device_env["cid"]);
    assert_eq!(signed_dev["sig"], device_env["sig"]);

    // Tampered signature fails closed with FED_SIGNATURE_INVALID.
    let mut tampered = root_env.clone();
    tampered["sig"] = json!(
        "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
    );
    let tamper_err = unwrap_err(&api::verify_envelope_text(
        &serde_json::to_string(&tampered).unwrap(),
        &verify_opts,
    ));
    assert_eq!(tamper_err["code"], json!("FED_SIGNATURE_INVALID"));
}

#[test]
fn rfc9421_content_digest_and_sign_request() {
    let body = br#"{"hello":"world"}"#;
    let digest = unwrap_ok(&api::compute_content_digest(body));
    let header = digest["header"].as_str().unwrap();
    assert!(header.starts_with("sha-256=:"));
    assert!(header.ends_with(':'));

    let ok_v = unwrap_ok(&api::verify_content_digest(header, body));
    assert_eq!(ok_v["valid"], json!(true));
    let bad_v = unwrap_ok(&api::verify_content_digest(header, b"tampered"));
    assert_eq!(bad_v["valid"], json!(false));

    let seed = [9u8; 32];
    let req_input = json!({
        "method": "POST",
        "targetUri": "https://relay.example/fed/v1/inbox",
        "headers": [["content-type", "application/json"]],
        "bodyUtf8": r#"{"hello":"world"}"#,
        "keyid": "key-1",
        "nonce": "nonce-12345",
        "nowMs": 1_793_786_400_000_i64,
        "profile": "device",
        "expiresInSec": 300
    })
    .to_string();
    let signed = unwrap_ok(&api::sign_request(&req_input, &seed));
    assert_eq!(signed["contentDigest"], json!(header));
    assert!(signed["signatureInput"]
        .as_str()
        .unwrap()
        .starts_with("sig1=("));
    assert!(signed["signature"].as_str().unwrap().starts_with("sig1=:"));

    // Invalid URI fails closed cleanly.
    let bad_uri = json!({
        "method": "POST",
        "targetUri": "ftp://bad.example/",
        "keyid": "key-1",
        "nonce": "n",
        "nowMs": 1_793_786_400_000_i64
    })
    .to_string();
    let err = unwrap_err(&api::sign_request(&bad_uri, &seed));
    assert_eq!(err["code"], json!("FEDERATION_REQUEST_SIGNATURE_INVALID"));
}

#[test]
fn discover_cycles_finds_canonical_ring_and_rejects_bad_edges() {
    let input = json!({
        "now": 1_700_000_000_000_i64,
        "edges": [
            {
                "giverId": "alice",
                "receiverId": "bob",
                "inventoryItemId": "item-a",
                "listingCid": "cid-a",
                "wantCid": "want-b",
                "valueMinor": "1000",
                "currency": "CAD",
                "distanceBucket": 1,
                "wantCreatedAt": 1_699_900_000_000_i64
            },
            {
                "giverId": "bob",
                "receiverId": "alice",
                "inventoryItemId": "item-b",
                "listingCid": "cid-b",
                "wantCid": "want-a",
                "valueMinor": "1000",
                "currency": "CAD",
                "distanceBucket": 0,
                "wantCreatedAt": 1_699_900_000_000_i64
            }
        ],
        "options": { "lmax": 5 },
        "clock": { "kind": "zero" }
    })
    .to_string();
    let res = unwrap_ok(&api::discover_cycles(&input));
    let suggestions = res["suggestions"].as_array().unwrap();
    assert_eq!(suggestions.len(), 1);
    assert_eq!(suggestions[0]["legs"][0]["giverId"], json!("alice"));
    assert_eq!(suggestions[0]["score"]["participants"], json!(2));
    assert_eq!(suggestions[0]["score"]["imbalancePermille"], json!(0));
    assert_eq!(res["stats"]["truncated"], json!("none"));
    assert_eq!(res["inputHash"].as_str().unwrap().len(), 43);

    // Self-loop edge rejected with MUTINY_INVALID_EDGE_IDENTITY.
    let bad = json!({
        "now": 1000,
        "edges": [{
            "giverId": "same",
            "receiverId": "same",
            "inventoryItemId": "i",
            "listingCid": "l",
            "wantCid": "w",
            "valueMinor": "10",
            "currency": "CAD",
            "distanceBucket": 0,
            "wantCreatedAt": 0
        }]
    })
    .to_string();
    let err = unwrap_err(&api::discover_cycles(&bad));
    assert_eq!(err["code"], json!("MUTINY_INVALID_EDGE_IDENTITY"));
}

#[test]
fn match_local_candidates_filters_sorts_and_handles_cancellation() {
    let input = json!({
        "criteria": {
            "query": "caf\u{00E9}",
            "price": {
                "currency": "CAD",
                "min": "1000000000000000000000000000000000000000",
                "max": "9999999999999999999999999999999999999999"
            }
        },
        "options": {
            "ownerId": "did:key:z6MkpaJWG1AMBv5Z73MwbGdsL9VY6ajnvPFvbCZn9ajDzN2S",
            "now": 1_795_651_200_000_i64
        },
        "candidates": [
            {
                "ownerId": "did:key:z6MkwgaR63138bEEgad7uk993KMX54vBA6KTB4sFhCPnSB2e",
                "listingId": "019a0000-0000-7000-8000-000000000002",
                "remoteRevision": 1,
                "cid": "sha256-b",
                "envelopes": ["e"],
                "observedAt": "2026-11-25T00:00:00.000Z",
                "conflicted": false,
                "evidenceCids": ["sha256-b"],
                "projection": {
                    "listingId": "019a0000-0000-7000-8000-000000000002",
                    "ownerId": "did:key:z6MkwgaR63138bEEgad7uk993KMX54vBA6KTB4sFhCPnSB2e",
                    "revision": 1,
                    "kind": "sell",
                    "title": "CAF\u{00C9} Press",
                    "description": "Nice french press for morning coffee.",
                    "categoryId": "019a0000-0000-7000-8000-000000000001",
                    "condition": "good",
                    "tags": ["coffee"],
                    "locale": "en-CA",
                    "regionCell": "dpz83",
                    "barterOptIn": true,
                    "availability": "available",
                    "value": {
                        "amount": "2000000000000000000000000000000000000000",
                        "currency": "CAD"
                    },
                    "expiresAt": "2027-01-01T00:00:00.000Z"
                }
            },
            {
                "ownerId": "did:key:z6MkeTG3bFFSLYVU7VqhgZxqr6YzpaGrQtFMh1uvqGy1vDnP",
                "listingId": "019a0000-0000-7000-8000-000000000001",
                "remoteRevision": 2,
                "cid": "sha256-a",
                "envelopes": ["e"],
                "observedAt": "2026-11-25T00:00:00.000Z",
                "conflicted": false,
                "evidenceCids": ["sha256-a"],
                "projection": {
                    "listingId": "019a0000-0000-7000-8000-000000000001",
                    "ownerId": "did:key:z6MkeTG3bFFSLYVU7VqhgZxqr6YzpaGrQtFMh1uvqGy1vDnP",
                    "revision": 2,
                    "kind": "sell",
                    "title": "Caf\u{00E9} Grinder",
                    "description": "Manual burr coffee grinder in great shape.",
                    "categoryId": "019a0000-0000-7000-8000-000000000001",
                    "condition": "like_new",
                    "tags": ["coffee"],
                    "locale": "en-CA",
                    "regionCell": "dpz83",
                    "barterOptIn": true,
                    "availability": "available",
                    "value": {
                        "amount": "5000000000000000000000000000000000000000",
                        "currency": "CAD"
                    },
                    "expiresAt": "2027-01-01T00:00:00.000Z"
                }
            }
        ]
    })
    .to_string();

    let matched = unwrap_ok(&api::match_local_candidates(&input));
    let arr = matched.as_array().unwrap();
    assert_eq!(arr.len(), 2);
    // Sorted by ownerId ascending!
    assert_eq!(
        arr[0]["ownerId"],
        json!("did:key:z6MkeTG3bFFSLYVU7VqhgZxqr6YzpaGrQtFMh1uvqGy1vDnP")
    );
    assert_eq!(arr[0]["revision"], json!(2));
    assert_eq!(
        arr[1]["ownerId"],
        json!("did:key:z6MkwgaR63138bEEgad7uk993KMX54vBA6KTB4sFhCPnSB2e")
    );

    // Cancelled returns PRECONDITION_FAILED.
    let cancelled = json!({
        "criteria": {},
        "candidates": [],
        "options": { "ownerId": "did:key:z6MkpaJWG1AMBv5Z73MwbGdsL9VY6ajnvPFvbCZn9ajDzN2S", "now": 0 },
        "cancelled": true
    })
    .to_string();
    let err = unwrap_err(&api::match_local_candidates(&cancelled));
    assert_eq!(err["code"], json!("PRECONDITION_FAILED"));

    // Duplicate (ownerId, listingId) returns CONFLICT_REVISION.
    let dup_cand = json!({
        "ownerId": "did:key:z6MkeTG3bFFSLYVU7VqhgZxqr6YzpaGrQtFMh1uvqGy1vDnP",
        "listingId": "019a0000-0000-7000-8000-000000000001",
        "remoteRevision": 1,
        "cid": "sha256-a",
        "envelopes": ["e"],
        "observedAt": "2026-11-25T00:00:00.000Z",
        "conflicted": false,
        "evidenceCids": ["sha256-a"],
        "projection": null
    });
    let dup_input = json!({
        "criteria": {},
        "candidates": [dup_cand, dup_cand],
        "options": { "ownerId": "did:key:z6MkpaJWG1AMBv5Z73MwbGdsL9VY6ajnvPFvbCZn9ajDzN2S", "now": 0 }
    })
    .to_string();
    assert_eq!(
        unwrap_err(&api::match_local_candidates(&dup_input))["code"],
        json!("CONFLICT_REVISION")
    );
}

#[test]
fn edge_cases_ext_crit_skew_clocks_and_malformed_inputs_never_panic() {
    let seed = [5u8; 32];
    let pk_info = unwrap_ok(&api::ed25519_public_key(&seed));
    let author = pk_info["did"].as_str().unwrap();

    // Sign envelope with critical extension; verify fails without understoodExt, passes with it.
    let draft = json!({
        "type": "example.crit/v1",
        "author": author,
        "createdAt": "2026-11-04T10:00:00.000Z",
        "seq": 1,
        "prev": null,
        "payload": { "x": 1 },
        "ext": { "crit": ["customFlag"], "customFlag": true }
    })
    .to_string();
    let signed = unwrap_ok(&api::sign_envelope(&draft, &seed, ""));
    let canonical = signed["canonical"].as_str().unwrap();

    let crit_err = unwrap_err(&api::verify_envelope_text(canonical, ""));
    assert_eq!(crit_err["code"], json!("VALIDATION_FAILED"));
    assert_eq!(crit_err["step"], json!("VS03"));

    let crit_ok = unwrap_ok(&api::verify_envelope_text(
        canonical,
        &json!({
            "nowMs": 1_793_786_500_000_i64,
            "understoodExt": ["customFlag"],
            "maxSkewMs": 1_000
        })
        .to_string(),
    ));
    assert_eq!(crit_ok["createdAtStatus"], json!("skewed"));
    assert_eq!(crit_ok["skewDeltaMs"], json!(-100_000));

    // Portable profile rejects signing when seed public key != author DID.
    let other_seed = [6u8; 32];
    let mismatch = unwrap_err(&api::sign_envelope(&draft, &other_seed, ""));
    assert_eq!(mismatch["code"], json!("FED_SIGNATURE_INVALID"));

    // Ambiguous body fields in sign_request rejected cleanly.
    let ambiguous = json!({
        "method": "POST",
        "targetUri": "https://relay.example/fed/v1/inbox",
        "bodyUtf8": "a",
        "bodyBase64url": "YQ",
        "keyid": "k",
        "nonce": "n",
        "nowMs": 1_793_786_400_000_i64
    })
    .to_string();
    assert_eq!(
        unwrap_err(&api::sign_request(&ambiguous, &seed))["reason"],
        json!("ambiguous_body")
    );

    // Cycle discovery NaN clock returns MUTINY_INVALID_MONOTONIC_CLOCK; tick clock truncates by time.
    let nan_clock = json!({
        "now": 1000,
        "edges": [],
        "clock": { "kind": "nan" }
    })
    .to_string();
    assert_eq!(
        unwrap_err(&api::discover_cycles(&nan_clock))["code"],
        json!("MUTINY_INVALID_MONOTONIC_CLOCK")
    );

    let tick_clock = json!({
        "now": 1000,
        "edges": [
            {
                "giverId": "a",
                "receiverId": "b",
                "inventoryItemId": "i1",
                "listingCid": "l1",
                "wantCid": "w1",
                "valueMinor": "10",
                "currency": "CAD",
                "distanceBucket": 0,
                "wantCreatedAt": 0
            },
            {
                "giverId": "b",
                "receiverId": "a",
                "inventoryItemId": "i2",
                "listingCid": "l2",
                "wantCid": "w2",
                "valueMinor": "10",
                "currency": "CAD",
                "distanceBucket": 0,
                "wantCreatedAt": 0
            }
        ],
        "options": { "timeBudgetMs": 1 },
        "clock": { "kind": "tick", "step": 5.0 }
    })
    .to_string();
    let tick_res = unwrap_ok(&api::discover_cycles(&tick_clock));
    assert_eq!(tick_res["stats"]["truncated"], json!("time"));

    // Malformed JSON inputs across all string-taking functions return ok=false without panicking.
    assert_eq!(
        unwrap_err(&api::cid_of_envelope("{bad"))["code"],
        json!("CODEC_REJECTED")
    );
    assert_eq!(
        unwrap_err(&api::cid_of_envelope("[]"))["code"],
        json!("FEDERATION_ENVELOPE_NOT_CANONICALIZABLE")
    );
    assert_eq!(
        unwrap_err(&api::sign_envelope("{bad", &seed, ""))["code"],
        json!("CODEC_REJECTED")
    );
    assert_eq!(
        unwrap_err(&api::discover_cycles("{bad"))["code"],
        json!("VALIDATION_FAILED")
    );
    assert_eq!(
        unwrap_err(&api::match_local_candidates("{bad"))["code"],
        json!("CODEC_REJECTED")
    );
}

#[test]
fn verify_returns_canonical_json_and_opt_in_reject_reserved_proto_ordering() {
    let golden: Value = serde_json::from_str(ENVELOPE_GOLDEN).unwrap();
    let root_env = &golden["federationEnvelopes"]["rootSigned"];
    let pretty_root = serde_json::to_string_pretty(root_env).unwrap();

    // Verified response includes RFC 8785 canonical JSON matching canonicalize_json(root).
    let expected_canon = unwrap_ok(&api::canonicalize_json(pretty_root.as_bytes()))["canonical"]
        .as_str()
        .unwrap()
        .to_owned();
    let v_text = unwrap_ok(&api::verify_envelope_text(&pretty_root, ""));
    assert_eq!(v_text["canonical"], json!(expected_canon));
    let v_bytes = unwrap_ok(&api::verify_envelope_bytes(pretty_root.as_bytes(), ""));
    assert_eq!(v_bytes["canonical"], json!(expected_canon));

    // OD-34 default behavior: rejectReservedProto defaults to false, matching classrupted-core
    // (top-level __proto__ appended to signed envelope fails at VS10 with FEDERATION_CID_MISMATCH).
    let appended_proto = format!(r#"{{"__proto__":1,{}"#, &expected_canon[1..]);
    let default_err = unwrap_err(&api::verify_envelope_text(&appended_proto, ""));
    assert_eq!(default_err["code"], json!("FEDERATION_CID_MISMATCH"));
    assert_eq!(default_err["step"], json!("VS10"));

    // With opt-in rejectReservedProto: true, fails immediately after VS03 (before VS04 `v`)
    // with FEDERATION_ENVELOPE_NOT_CANONICALIZABLE / reserved_member.
    let opt_in_err = unwrap_err(&api::verify_envelope_text(
        &appended_proto,
        r#"{"rejectReservedProto":true}"#,
    ));
    assert_eq!(
        opt_in_err["code"],
        json!("FEDERATION_ENVELOPE_NOT_CANONICALIZABLE")
    );
    assert_eq!(opt_in_err["reason"], json!("reserved_member"));
    assert_eq!(opt_in_err["step"], json!("vs03_reserved_member"));

    // Bytes path enforces the same opt-in rule.
    let opt_in_bytes_err = unwrap_err(&api::verify_envelope_bytes(
        appended_proto.as_bytes(),
        r#"{"rejectReservedProto":true}"#,
    ));
    assert_eq!(
        opt_in_bytes_err["code"],
        json!("FEDERATION_ENVELOPE_NOT_CANONICALIZABLE")
    );
    assert_eq!(opt_in_bytes_err["reason"], json!("reserved_member"));

    // Ordering: ext rules (VS03) run BEFORE reserved_member, and reserved_member runs BEFORE v (VS04).
    let mut bad_v = root_env.clone();
    bad_v["v"] = json!(2);
    let bad_v_raw = serde_json::to_string(&bad_v).unwrap();
    let bad_v_with_proto = format!(r#"{{"__proto__":1,{}"#, &bad_v_raw[1..]);
    let proto_beats_v = unwrap_err(&api::verify_envelope_text(
        &bad_v_with_proto,
        r#"{"rejectReservedProto":true}"#,
    ));
    assert_eq!(
        proto_beats_v["code"],
        json!("FEDERATION_ENVELOPE_NOT_CANONICALIZABLE")
    );
    assert_eq!(proto_beats_v["reason"], json!("reserved_member"));

    let mut bad_ext = root_env.clone();
    bad_ext["ext"] = json!("not-an-object");
    let bad_ext_raw = serde_json::to_string(&bad_ext).unwrap();
    let bad_ext_with_proto = format!(r#"{{"__proto__":1,{}"#, &bad_ext_raw[1..]);
    let ext_beats_proto = unwrap_err(&api::verify_envelope_text(
        &bad_ext_with_proto,
        r#"{"rejectReservedProto":true}"#,
    ));
    assert_eq!(ext_beats_proto["code"], json!("VALIDATION_FAILED"));
    assert_eq!(ext_beats_proto["step"], json!("VS03"));
}

#[test]
fn relay_batch_chain_and_record_rules_work_and_fail_closed() {
    let golden: Value = serde_json::from_str(ENVELOPE_GOLDEN).unwrap();
    let root_env = &golden["federationEnvelopes"]["rootSigned"];
    let root_text = serde_json::to_string(root_env).unwrap();
    let relay_seed = [0x33u8; 32];

    // build_relay_batch builds canonical body and RFC 9421 headers, and rejects empty batches.
    let batch_in = json!({
        "targetUri": "https://relay.example/fed/v1/inbox",
        "keyid": "relay:b#k1",
        "batchId": "batch-01",
        "nowMs": 1_793_786_400_000_i64,
        "expiresInSec": 120,
        "envelopes": [root_text]
    })
    .to_string();
    let built = unwrap_ok(&api::build_relay_batch(&batch_in, &relay_seed));
    assert!(built["body"]
        .as_str()
        .unwrap()
        .starts_with(r#"{"batchId":"batch-01","envelopes":[{"#));
    assert!(built["signatureInput"]
        .as_str()
        .unwrap()
        .starts_with("sig1=("));
    assert!(built["signature"].as_str().unwrap().starts_with("sig1=:"));
    assert!(built["contentDigest"]
        .as_str()
        .unwrap()
        .starts_with("sha-256=:"));

    let empty_batch = json!({
        "targetUri": "https://relay.example/fed/v1/inbox",
        "keyid": "relay:b#k1",
        "batchId": "batch-empty",
        "nowMs": 1_793_786_400_000_i64,
        "envelopes": []
    })
    .to_string();
    assert_eq!(
        unwrap_err(&api::build_relay_batch(&empty_batch, &relay_seed))["code"],
        json!("VALIDATION_FAILED")
    );

    // chain_decide anchors a valid seq=1 envelope and enforces opt-in rejectReservedProto.
    let decide_in = json!({
        "view": { "head": null },
        "source": "relay:a",
        "nowMs": 1_793_786_400_000_i64
    })
    .to_string();
    let anchored = unwrap_ok(&api::chain_decide(
        &root_text,
        &decide_in,
        r#"{"profile":"portable","nowMs":1793786400000}"#,
    ));
    assert_eq!(anchored["kind"], json!("anchor"));
    assert_eq!(anchored["cid"], root_env["cid"]);

    let canon_root = unwrap_ok(&api::canonicalize_json(root_text.as_bytes()))["canonical"]
        .as_str()
        .unwrap()
        .to_owned();
    let with_proto = format!(r#"{{"__proto__":1,{}"#, &canon_root[1..]);
    let proto_err = unwrap_err(&api::chain_decide(
        &with_proto,
        &decide_in,
        r#"{"profile":"compat","nowMs":1793786400000,"rejectReservedProto":true}"#,
    ));
    assert_eq!(
        proto_err["code"],
        json!("FEDERATION_ENVELOPE_NOT_CANONICALIZABLE")
    );
    assert_eq!(proto_err["reason"], json!("reserved_member"));

    // chain_drain, chain_expired, chain_verify roundtrips.
    let drain_in = json!({
        "head": { "seq": 1, "cid": "sha256-a" },
        "bufferedEntries": [{
            "id": "b2",
            "cid": "sha256-b",
            "author": "did:a",
            "signerKey": "did:a",
            "stream": "pub",
            "seq": 2,
            "prev": "sha256-a",
            "source": "relay:a",
            "isFreshAuthor": false,
            "receivedAtMs": 1000,
            "bufferedUntilMs": 2000
        }]
    })
    .to_string();
    let drained = unwrap_ok(&api::chain_drain(&drain_in));
    assert_eq!(drained["accepted"], json!(["b2"]));
    assert_eq!(drained["head"], json!({ "cid": "sha256-b", "seq": 2 }));

    let exp_in = json!({
        "bufferedEntries": [{
            "id": "b3",
            "cid": "sha256-c",
            "author": "did:a",
            "signerKey": "did:a",
            "stream": "pub",
            "seq": 3,
            "prev": "sha256-b",
            "source": "relay:a",
            "isFreshAuthor": false,
            "receivedAtMs": 1000,
            "bufferedUntilMs": 2000
        }],
        "nowMs": 2000,
        "headSeq": 1
    })
    .to_string();
    let expired = unwrap_ok(&api::chain_expired(&exp_in));
    assert_eq!(
        expired["released"],
        json!([{ "chainGap": true, "id": "b3" }])
    );

    let verify_in = json!({
        "links": [
            { "cid": "sha256-a", "author": "did:a", "signerKey": "did:a", "stream": "pub", "seq": 1, "prev": null },
            { "cid": "sha256-b", "author": "did:a", "signerKey": "did:a", "stream": "pub", "seq": 2, "prev": "sha256-a" }
        ]
    })
    .to_string();
    let verified = unwrap_ok(&api::chain_verify(&verify_in));
    assert_eq!(verified["gaps"], json!([]));
    assert_eq!(verified["forks"], json!([]));

    // tombstone_effect, check_record_time, record_supersedes.
    let tomb_unauth = json!({
        "type": "classrup.federation.tombstone/v1",
        "author": "did:a",
        "signerKey": "did:device",
        "targetAuthor": "did:a",
        "receiver": "vault"
    })
    .to_string();
    assert_eq!(
        unwrap_ok(&api::tombstone_effect(&tomb_unauth)),
        json!({ "error": "FEDERATION_TOMBSTONE_UNAUTHORIZED" })
    );

    let time_future = json!({ "createdAtMs": 600_001, "nowMs": 0 }).to_string();
    assert_eq!(
        unwrap_ok(&api::check_record_time(&time_future)),
        json!({ "reason": "in_future", "valid": false })
    );

    let sup_in = json!({
        "newer": { "author": "did:a", "signerKey": "did:a", "stream": "pub", "seq": 2 },
        "older": { "author": "did:a", "signerKey": "did:a", "stream": "pub", "seq": 1 }
    })
    .to_string();
    assert_eq!(
        unwrap_ok(&api::record_supersedes(&sup_in)),
        json!({ "supersedes": true })
    );

    // Huge finite clock duration_ms must not saturate to i64::MAX.
    let huge_clock = json!({
        "now": 1000,
        "edges": [],
        "clock": { "kind": "list", "values": [0.0, 1e20] }
    })
    .to_string();
    let huge_res = unwrap_ok(&api::discover_cycles(&huge_clock));
    let dur = huge_res["stats"]["durationMs"].as_f64().unwrap();
    assert!(dur > 1e19, "expected ~1e20, got {dur}");
}
