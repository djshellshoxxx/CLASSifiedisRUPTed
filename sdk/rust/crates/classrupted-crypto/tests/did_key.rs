//! did:key (Ed25519: multicodec 0xed01, base58btc, multibase 'z').
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use classrupted_crypto::{did_from_public_key, public_key_from_did, CryptoError, PublicKey};
use classrupted_types::ErrorCode;
use serde_json::Value as J;

const GOLDEN: &str =
    include_str!("../../../../../protocol/test-vectors/federation/envelope-golden.json");
const VECTORS: &str = include_str!("../../../../../protocol/test-vectors/crypto/did-key.json");

fn unhex(s: &str) -> Vec<u8> {
    (0..s.len() / 2)
        .map(|i| u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap())
        .collect()
}

fn pk(b: &[u8]) -> PublicKey {
    PublicKey::from_slice(b).unwrap()
}

#[test]
fn golden_keys_roundtrip() {
    let g: J = serde_json::from_str(GOLDEN).unwrap();
    for who in ["root", "device", "relay"] {
        let k = &g["keys"][who];
        let raw =
            classrupted_codec::base64url::decode(k["publicKeyBase64url"].as_str().unwrap(), 32)
                .unwrap();
        let did = k["did"].as_str().unwrap();
        assert_eq!(did_from_public_key(&pk(&raw)), did, "{who} encode");
        assert_eq!(public_key_from_did(did).unwrap(), pk(&raw), "{who} decode");
    }
}

#[test]
fn documented_golden_did() {
    // seed 000102..1f -> A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg (recon crypto-wire.md B)
    let raw =
        classrupted_codec::base64url::decode("A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg", 32)
            .unwrap();
    assert_eq!(
        did_from_public_key(&pk(&raw)),
        "did:key:z6MkehRgf7yJbgaGfYsdoAsKdBPE3dj2CYhowQdcjqSJgvVd"
    );
}

#[test]
fn w3c_did_key_test_vector() {
    // W3C did:key Ed25519 example (public test key d75a98..., RFC 8032 TEST 1)
    let raw = unhex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a");
    assert_eq!(
        did_from_public_key(&pk(&raw)),
        "did:key:z6MktwupdmLXVVqTzCw4i46r4uGyosGXRnR3XjN4Zq7oMMsw"
    );
}

#[test]
fn rejections_by_rule() {
    let good = "did:key:z6MkehRgf7yJbgaGfYsdoAsKdBPE3dj2CYhowQdcjqSJgvVd";
    assert!(public_key_from_did(good).is_ok());
    let body = &good["did:key:z".len()..];
    let mk = |s: String| public_key_from_did(&s);
    for bad in [
        String::new(),
        "did:key:z".into(),
        "did:key:".into(),
        good.replacen("did:key:z", "did:key:Z", 1),
        good.replacen("did:key:z", "did:key:f", 1),
        good.replacen("did:key:", "did:web:", 1),
        good.replacen("did:key:", "DID:key:", 1),
        format!(" {good}"),
        format!("{good} "),
        format!("{good}\n"),
        format!("{good}\0"),
        body.to_owned(),
        format!("did:key:z{}", &body[..body.len() - 1]),
        format!("did:key:z{body}1"),
        format!("did:key:z1{body}"),
        format!("did:key:z{}0{}", &body[..5], &body[6..]),
        format!("did:key:z{}O{}", &body[..5], &body[6..]),
        format!("did:key:z{}I{}", &body[..5], &body[6..]),
        format!("did:key:z{}l{}", &body[..5], &body[6..]),
        format!("did:key:z{}\u{e9}{}", &body[..5], &body[6..]),
        format!("{good}{good}"),
        format!("{good}#{body}"),
    ] {
        assert!(mk(bad.clone()).is_err(), "{bad:?}");
    }
}

#[test]
fn other_multicodecs_are_unsupported() {
    // secp256k1-pub (0xe7 0x01), x25519-pub (0xec 0x01) with otherwise well-formed DIDs
    assert_eq!(
        public_key_from_did("did:key:zQ3shokFTS3brHcDQrn82RUDfCZESWL1ZdCEJwekUDPQiYBme"),
        Err(CryptoError::DidUnsupportedCodec)
    );
    assert_eq!(
        public_key_from_did("did:key:z6LSbysY2xFMRpGMhb7tFTLMpeuPRaqaWM1yECx2AtzE3KCc"),
        Err(CryptoError::DidUnsupportedCodec)
    );
}

#[test]
fn error_codes_map_to_federation_did_unsupported() {
    for e in [
        CryptoError::InvalidDid,
        CryptoError::DidUnsupportedCodec,
        CryptoError::DidNonCanonical,
    ] {
        assert_eq!(e.error_code(), ErrorCode::FederationDidUnsupported);
    }
}

#[test]
fn encode_decode_roundtrip_for_edge_keys() {
    for raw in [[0u8; 32], [0xffu8; 32], [1u8; 32]] {
        let did = did_from_public_key(&PublicKey::from_bytes(raw));
        assert!(did.starts_with("did:key:z6Mk"), "{did}");
        assert_eq!(public_key_from_did(&did).unwrap().as_bytes(), &raw);
    }
}

#[test]
fn did_key_matches_typescript_oracle() {
    let v: J = serde_json::from_str(VECTORS).unwrap();
    let mut failures = Vec::new();
    for c in v["encode"].as_array().unwrap() {
        let raw = unhex(c["pk_hex"].as_str().unwrap());
        let got = did_from_public_key(&pk(&raw));
        if got != c["did"].as_str().unwrap() {
            failures.push(format!("encode {} -> {got} vs {}", c["pk_hex"], c["did"]));
        }
    }
    // wrong-length keys cannot even be constructed as PublicKey
    for c in v["encode_wrong_length"].as_array().unwrap() {
        assert_eq!(c["expect"], "reject");
        let n = c["len"].as_u64().unwrap() as usize;
        assert!(PublicKey::from_slice(&vec![0u8; n]).is_err(), "len {n}");
    }
    let dec = v["decode"].as_array().unwrap();
    assert!(dec.len() >= 300, "{}", dec.len());
    for c in dec {
        let did = c["did"].as_str().unwrap();
        let got = public_key_from_did(did);
        match c["expect"].as_str().unwrap() {
            "accept" => {
                let want = c["pk_hex"].as_str().unwrap();
                match got {
                    Ok(k)
                        if k.as_bytes()
                            .iter()
                            .map(|b| format!("{b:02x}"))
                            .collect::<String>()
                            == want => {}
                    other => failures.push(format!("{did:?}: TS accepts ({want}), Rust {other:?}")),
                }
            }
            _ => {
                if got.is_ok() {
                    failures.push(format!(
                        "{did:?} ({}): TS rejects ({}), Rust accepts",
                        c["covers"], c["ts_error"]
                    ));
                }
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{} disagreements:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

#[cfg(feature = "ed25519")]
mod strict_did_key {
    use super::*;
    use classrupted_crypto::{public_key_from_did_strict, VerifyFailure};

    const RFC8032: &str =
        include_str!("../../../../../protocol/test-vectors/federation/rfc8032.json");
    const STRICT: &str =
        include_str!("../../../../../protocol/test-vectors/crypto/ed25519-strict.json");

    #[test]
    fn accepts_valid_prime_order_dids() {
        let g: J = serde_json::from_str(GOLDEN).unwrap();
        for who in ["root", "device", "relay"] {
            let k = &g["keys"][who];
            let raw =
                classrupted_codec::base64url::decode(k["publicKeyBase64url"].as_str().unwrap(), 32)
                    .unwrap();
            let did = k["did"].as_str().unwrap();
            assert_eq!(public_key_from_did_strict(did), Ok(pk(&raw)), "{who}");
        }
        let rfc_did = "did:key:z6MktwupdmLXVVqTzCw4i46r4uGyosGXRnR3XjN4Zq7oMMsw";
        assert!(public_key_from_did_strict(rfc_did).is_ok());
    }

    #[test]
    fn preserves_syntax_and_codec_errors_before_point_checks() {
        assert_eq!(
            public_key_from_did_strict("did:web:example.com"),
            Err(CryptoError::InvalidDid)
        );
        assert_eq!(
            public_key_from_did_strict("did:key:zQ3shokFTS3brHcDQrn82RUDfCZESWL1ZdCEJwekUDPQiYBme"),
            Err(CryptoError::DidUnsupportedCodec)
        );
    }

    #[test]
    fn rejects_all_8_small_order_keys_while_compat_decoder_accepts_them() {
        let f: J = serde_json::from_str(RFC8032).unwrap();
        let keys = f["smallOrderPublicKeys"].as_array().unwrap();
        assert_eq!(keys.len(), 8);
        for k in keys {
            let key = pk(&unhex(k.as_str().unwrap()));
            let did = did_from_public_key(&key);
            // Compat decoder remains unchanged for TS-oracle parity.
            assert_eq!(public_key_from_did(&did), Ok(key));
            let err = public_key_from_did_strict(&did).unwrap_err();
            assert_eq!(
                err,
                CryptoError::DidInvalidPublicKey(VerifyFailure::PublicKeySmallOrder),
                "{k}"
            );
            assert_eq!(err.error_code(), ErrorCode::FederationDidUnsupported);
        }
    }

    #[test]
    fn rejects_non_canonical_y_and_negative_zero_x() {
        let mut y_eq_p = [0xffu8; 32];
        y_eq_p[0] = 0xed;
        y_eq_p[31] = 0x7f;

        let mut y_gt_p = y_eq_p;
        y_gt_p[0] = 0xee;

        let mut y1_sign = [0u8; 32];
        y1_sign[0] = 0x01;
        y1_sign[31] = 0x80;

        let mut y_pm1_sign = [0xffu8; 32];
        y_pm1_sign[0] = 0xec;
        y_pm1_sign[31] = 0xff;

        for (label, raw) in [
            ("y == p", y_eq_p),
            ("y == p + 1", y_gt_p),
            ("y == 1 with sign bit", y1_sign),
            ("y == p - 1 with sign bit", y_pm1_sign),
        ] {
            let key = PublicKey::from_bytes(raw);
            let did = did_from_public_key(&key);
            assert_eq!(public_key_from_did(&did), Ok(key), "compat {label}");
            let err = public_key_from_did_strict(&did).unwrap_err();
            assert_eq!(
                err,
                CryptoError::DidInvalidPublicKey(VerifyFailure::PublicKeyNonCanonical),
                "{label}"
            );
            assert_eq!(err.error_code(), ErrorCode::FederationDidUnsupported);
        }
    }

    #[test]
    fn rejects_off_curve_and_all_7_mixed_order_torsion_points() {
        let v: J = serde_json::from_str(STRICT).unwrap();
        let cases = v["cases"].as_array().unwrap();

        let off_curve = cases
            .iter()
            .find(|c| c["id"] == "A-not-on-curve")
            .expect("A-not-on-curve");
        let off_key = pk(&unhex(off_curve["pk_hex"].as_str().unwrap()));
        let off_did = did_from_public_key(&off_key);
        let err = public_key_from_did_strict(&off_did).unwrap_err();
        assert_eq!(
            err,
            CryptoError::DidInvalidPublicKey(VerifyFailure::PublicKeyNotOnCurve)
        );
        assert_eq!(err.error_code(), ErrorCode::FederationDidUnsupported);

        let mut mixed = 0;
        for c in cases {
            let id = c["id"].as_str().unwrap();
            if id.starts_with("mixedA-") && id.ends_with("-equation-holds") {
                let key = pk(&unhex(c["pk_hex"].as_str().unwrap()));
                let did = did_from_public_key(&key);
                assert_eq!(public_key_from_did(&did), Ok(key));
                let err = public_key_from_did_strict(&did).unwrap_err();
                assert_eq!(
                    err,
                    CryptoError::DidInvalidPublicKey(VerifyFailure::PublicKeyNotTorsionFree),
                    "{id}"
                );
                assert_eq!(err.error_code(), ErrorCode::FederationDidUnsupported);
                mixed += 1;
            }
        }
        assert_eq!(mixed, 7);
    }

    #[test]
    fn did_key_strict_vector_file_matches_all_59_cases() {
        const STRICT_DIDS: &str =
            include_str!("../../../../../protocol/test-vectors/crypto/did-key-strict.json");
        let v: J = serde_json::from_str(STRICT_DIDS).unwrap();
        let cases = v["cases"].as_array().unwrap();
        assert_eq!(cases.len(), 59);
        for c in cases {
            let id = c["id"].as_str().unwrap();
            let did = c["did"].as_str().unwrap();
            let expected_pk = pk(&unhex(c["pk_hex"].as_str().unwrap()));

            // Legacy structural decode accepts every case in this file.
            assert_eq!(c["expect_legacy"].as_str().unwrap(), "accept", "{id}");
            assert_eq!(public_key_from_did(did), Ok(expected_pk), "legacy {id}");

            match c["expect_strict"].as_str().unwrap() {
                "accept" => {
                    assert_eq!(
                        public_key_from_did_strict(did),
                        Ok(expected_pk),
                        "strict accept {id}"
                    );
                }
                "reject" => {
                    let err = public_key_from_did_strict(did).unwrap_err();
                    assert_eq!(
                        err.error_code(),
                        ErrorCode::FederationDidUnsupported,
                        "strict code {id}"
                    );
                    let expected_reason = match c["strict_reason"].as_str().unwrap() {
                        "small_order" => VerifyFailure::PublicKeySmallOrder,
                        "non_canonical" => VerifyFailure::PublicKeyNonCanonical,
                        "not_on_curve" => VerifyFailure::PublicKeyNotOnCurve,
                        "not_torsion_free" => VerifyFailure::PublicKeyNotTorsionFree,
                        other => panic!("unexpected strict_reason {other} in {id}"),
                    };
                    assert_eq!(
                        err,
                        CryptoError::DidInvalidPublicKey(expected_reason),
                        "strict reason {id}"
                    );
                }
                other => panic!("unexpected strict_expect {other} in {id}"),
            }
        }
    }
}
