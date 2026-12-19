//! Strict Ed25519: RFC 8032 vectors, the TS-recorded adversarial corpus, trait wiring, secrecy.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]
#![cfg(feature = "ed25519")]

use classrupted_crypto::ed25519::{self, Ed25519Signer, Ed25519Verifier};
use classrupted_crypto::{
    CryptoError, PublicKey, Rng, SecretSeed, Sha256Hasher, Signature, Signer, Verifier,
    VerifyFailure,
};
use classrupted_types::ErrorCode;
use serde_json::Value as J;

const RFC8032: &str = include_str!("../../../../../protocol/test-vectors/federation/rfc8032.json");
const STRICT: &str =
    include_str!("../../../../../protocol/test-vectors/crypto/ed25519-strict.json");

fn unhex(s: &str) -> Vec<u8> {
    assert_eq!(s.len() % 2, 0, "odd hex");
    (0..s.len() / 2)
        .map(|i| u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap())
        .collect()
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn seed(hexs: &str) -> SecretSeed {
    SecretSeed::from_slice(&unhex(hexs)).unwrap()
}

#[test]
fn rfc8032_vectors_sign_and_verify() {
    let f: J = serde_json::from_str(RFC8032).unwrap();
    let vectors = f["vectors"].as_array().unwrap();
    assert_eq!(vectors.len(), 5);
    for v in vectors {
        let name = v["name"].as_str().unwrap();
        let s = seed(v["secretKey"].as_str().unwrap());
        let msg = unhex(v["messageHex"].as_str().unwrap());
        let want_pk = v["publicKey"].as_str().unwrap();
        let want_sig = v["signature"].as_str().unwrap();
        assert_eq!(
            hex(ed25519::public_key_from_seed(&s).as_bytes()),
            want_pk,
            "{name} pk"
        );
        let sig = ed25519::sign(&s, &msg);
        assert_eq!(
            hex(sig.as_bytes()),
            want_sig,
            "{name} sig (deterministic RFC 8032)"
        );
        ed25519::verify_strict(&unhex(want_sig), &msg, &unhex(want_pk))
            .unwrap_or_else(|e| panic!("{name}: {e:?}"));
    }
}

#[test]
fn rfc8032_malleable_twin_is_rejected_for_s_not_reduced() {
    let f: J = serde_json::from_str(RFC8032).unwrap();
    for v in f["malleableVectors"].as_array().unwrap() {
        let r = ed25519::verify_strict(
            &unhex(v["signature"].as_str().unwrap()),
            &unhex(v["messageHex"].as_str().unwrap()),
            &unhex(v["publicKey"].as_str().unwrap()),
        );
        assert_eq!(
            r,
            Err(CryptoError::VerificationFailed(
                VerifyFailure::ScalarNotReduced
            ))
        );
    }
}

#[test]
fn every_small_order_public_key_is_rejected() {
    let f: J = serde_json::from_str(RFC8032).unwrap();
    let keys = f["smallOrderPublicKeys"].as_array().unwrap();
    assert_eq!(keys.len(), 8);
    for k in keys {
        let pk = unhex(k.as_str().unwrap());
        // (R = identity, S = 0) verifies under lax rules for the identity key; strict must refuse all 8
        let mut sig = vec![0u8; 64];
        sig[0] = 1;
        let r = ed25519::verify_strict(&sig, b"msg", &pk);
        assert_eq!(
            r,
            Err(CryptoError::VerificationFailed(
                VerifyFailure::PublicKeySmallOrder
            )),
            "{}",
            k
        );
    }
}

fn expected_failure(id: &str) -> Option<VerifyFailure> {
    // Only used to document *why* a few headline cases are rejected; all cases are checked for verdict.
    match id {
        // sig[63] == 0x10 but S >= L: only the full compare catches it
        "S-equals-L" | "S-L-plus-1" => Some(VerifyFailure::ScalarNotReduced),
        // S + L / S + 2L push sig[63] above 0x10: the cheap high-byte rule fires first
        "S-plus-L-malleable" | "S-plus-2L" | "S-2^253" | "S-all-ff" | "S-top-byte-80"
        | "S-top-byte-11" => Some(VerifyFailure::ScalarHighBits),
        "sig-length-63" | "sig-length-65" | "sig-length-0" => Some(VerifyFailure::SignatureLength),
        "pk-length-31" | "pk-length-33" | "pk-length-0" => Some(VerifyFailure::PublicKeyLength),
        "mixedA-torsion1-equation-holds" => Some(VerifyFailure::PublicKeyNotTorsionFree),
        "smallR-identity-equation-holds-ascii" => Some(VerifyFailure::RSmallOrder),
        "A-not-on-curve" => Some(VerifyFailure::PublicKeyNotOnCurve),
        "R-not-on-curve" => Some(VerifyFailure::RNotOnCurve),
        _ => None,
    }
}

#[test]
fn adversarial_corpus_matches_typescript_verifier() {
    let v: J = serde_json::from_str(STRICT).unwrap();
    assert_eq!(v["suite"], "ed25519-strict");
    assert_eq!(
        v["source"]["ts_sync_async_disagreements"]
            .as_array()
            .unwrap()
            .len(),
        0,
        "TS sync/async must agree"
    );
    let cases = v["cases"].as_array().unwrap();
    assert!(cases.len() >= 300, "{}", cases.len());
    let mut failures = Vec::new();
    let (mut accepted, mut rejected) = (0, 0);
    for c in cases {
        let id = c["id"].as_str().unwrap();
        assert!(
            c.get("ts_error").is_none(),
            "{id}: TS threw: {}",
            c["ts_error"]
        );
        let got = ed25519::verify_strict(
            &unhex(c["sig_hex"].as_str().unwrap()),
            &unhex(c["msg_hex"].as_str().unwrap()),
            &unhex(c["pk_hex"].as_str().unwrap()),
        );
        match (c["expect"].as_str().unwrap(), &got) {
            ("accept", Ok(())) => accepted += 1,
            ("reject", Err(e)) => {
                rejected += 1;
                assert_eq!(e.error_code(), ErrorCode::FedSignatureInvalid);
                if let Some(want) = expected_failure(id) {
                    if *e != CryptoError::VerificationFailed(want) {
                        failures.push(format!("{id}: wrong reason {e:?}, expected {want:?}"));
                    }
                }
            }
            (want, got) => {
                failures.push(format!("{id} ({}): TS {want}, Rust {got:?}", c["covers"]))
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{} disagreements with TS:\n{}",
        failures.len(),
        failures.join("\n")
    );
    assert!(accepted >= 20, "{accepted}");
    assert!(rejected >= 300, "{rejected}");
}

/// Documents WHY extra checks exist: `ed25519-dalek::verify_strict` alone accepts signatures that
/// the canonical TS verifier (and therefore this crate) rejects.
#[test]
fn dalek_verify_strict_alone_is_not_sufficient() {
    let v: J = serde_json::from_str(STRICT).unwrap();
    let mut dalek_accepts_but_ts_rejects = Vec::new();
    for c in v["cases"].as_array().unwrap() {
        if c["expect"] != "reject" {
            continue;
        }
        let pk = unhex(c["pk_hex"].as_str().unwrap());
        let sig = unhex(c["sig_hex"].as_str().unwrap());
        let msg = unhex(c["msg_hex"].as_str().unwrap());
        let (Ok(pk), Ok(sig)) = (
            <[u8; 32]>::try_from(pk.as_slice()),
            <[u8; 64]>::try_from(sig.as_slice()),
        ) else {
            continue;
        };
        let Ok(key) = ed25519_dalek::VerifyingKey::from_bytes(&pk) else {
            continue;
        };
        if key
            .verify_strict(&msg, &ed25519_dalek::Signature::from_bytes(&sig))
            .is_ok()
        {
            dalek_accepts_but_ts_rejects.push(c["id"].as_str().unwrap().to_owned());
        }
    }
    assert!(
        !dalek_accepts_but_ts_rejects.is_empty(),
        "expected at least one case where dalek alone is too lenient"
    );
    assert!(
        dalek_accepts_but_ts_rejects.iter().all(|id| id.starts_with("mixedA-") && id.ends_with("-equation-holds")),
        "only mixed-order public keys slip through dalek verify_strict, got {dalek_accepts_but_ts_rejects:?}"
    );
    // ... and every one of them is rejected by this crate
    for c in v["cases"].as_array().unwrap() {
        if dalek_accepts_but_ts_rejects
            .iter()
            .any(|i| i == c["id"].as_str().unwrap())
        {
            let got = ed25519::verify_strict(
                &unhex(c["sig_hex"].as_str().unwrap()),
                &unhex(c["msg_hex"].as_str().unwrap()),
                &unhex(c["pk_hex"].as_str().unwrap()),
            );
            assert_eq!(
                got,
                Err(CryptoError::VerificationFailed(
                    VerifyFailure::PublicKeyNotTorsionFree
                ))
            );
        }
    }
}

// ---- trait wiring -----------------------------------------------------------------------------

#[test]
fn signer_and_verifier_traits() {
    let s = seed("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
    let signer = Ed25519Signer::from_seed(&s);
    assert_eq!(
        classrupted_codec::base64url::encode(signer.public_key().as_bytes()),
        "A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg"
    );
    let dyn_signer: &dyn Signer = &signer;
    let sig = dyn_signer.sign(b"hello").unwrap();
    let verifier: &dyn Verifier = &Ed25519Verifier;
    assert_eq!(
        verifier.verify(&dyn_signer.public_key(), b"hello", &sig),
        Ok(())
    );
    assert!(verifier
        .verify(&dyn_signer.public_key(), b"hellp", &sig)
        .is_err());
    // determinism (RFC 8032): same input, same signature
    assert_eq!(dyn_signer.sign(b"hello").unwrap(), sig);
    // typed and slice entry points agree
    assert_eq!(
        ed25519::verify_strict(sig.as_bytes(), b"hello", dyn_signer.public_key().as_bytes()),
        Ok(())
    );
    let _h = Sha256Hasher; // hashing is independent of signing
}

#[test]
fn signature_and_key_types_validate_length() {
    assert_eq!(
        Signature::from_slice(&[0u8; 63]),
        Err(CryptoError::InvalidLength)
    );
    assert_eq!(
        Signature::from_slice(&[0u8; 65]),
        Err(CryptoError::InvalidLength)
    );
    assert!(Signature::from_slice(&[0u8; 64]).is_ok());
    assert_eq!(
        PublicKey::from_slice(&[0u8; 31]),
        Err(CryptoError::InvalidLength)
    );
    assert_eq!(
        PublicKey::from_slice(&[0u8; 33]),
        Err(CryptoError::InvalidLength)
    );
    assert_eq!(
        SecretSeed::from_slice(&[0u8; 31]).err(),
        Some(CryptoError::InvalidLength)
    );
    assert_eq!(
        SecretSeed::from_slice(&[0u8; 33]).err(),
        Some(CryptoError::InvalidLength)
    );
}

#[test]
fn signature_base64url_roundtrip_is_canonical_only() {
    let s = seed("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
    let sig = ed25519::sign(&s, b"x");
    let text = sig.to_base64url();
    assert_eq!(text.len(), 86);
    assert_eq!(Signature::from_base64url(&text).unwrap(), sig);
    assert!(Signature::from_base64url(&format!("{text}=")).is_err());
    assert!(Signature::from_base64url(&text[..85]).is_err());
}

// ---- injected randomness ----------------------------------------------------------------------

struct CounterRng(u8);
impl Rng for CounterRng {
    fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), CryptoError> {
        for b in dest {
            *b = self.0;
            self.0 = self.0.wrapping_add(1);
        }
        Ok(())
    }
}
struct BrokenRng;
impl Rng for BrokenRng {
    fn fill_bytes(&mut self, _dest: &mut [u8]) -> Result<(), CryptoError> {
        Err(CryptoError::Rng)
    }
}

#[test]
fn seeds_come_only_from_the_injected_rng() {
    let a = SecretSeed::generate(&mut CounterRng(0)).unwrap();
    let b = SecretSeed::generate(&mut CounterRng(0)).unwrap();
    assert_eq!(
        ed25519::public_key_from_seed(&a),
        ed25519::public_key_from_seed(&b),
        "same RNG stream => same key (no hidden entropy)"
    );
    // CounterRng(0) yields 00 01 02 .. 1f, the repo golden root seed
    assert_eq!(
        classrupted_codec::base64url::encode(ed25519::public_key_from_seed(&a).as_bytes()),
        "A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg"
    );
    assert_eq!(
        SecretSeed::generate(&mut BrokenRng).err(),
        Some(CryptoError::Rng),
        "fails closed"
    );
}

struct ZeroRng;
impl Rng for ZeroRng {
    fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), CryptoError> {
        dest.fill(0);
        Ok(())
    }
}

#[test]
fn an_all_zero_draw_is_refused_as_a_failed_rng() {
    // CRP-SEC-051: seeds come from a CSPRNG. An all-zero draw (probability 2^-256 from a real one)
    // is the signature of a stubbed or uninitialised RNG, and the resulting key would be a public
    // constant: fail closed instead of handing it out.
    assert_eq!(
        SecretSeed::generate(&mut ZeroRng).err(),
        Some(CryptoError::Rng)
    );
    // one non-zero byte anywhere is not refused (the check looks at every byte)
    struct LastByteOne;
    impl Rng for LastByteOne {
        fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), CryptoError> {
            dest.fill(0);
            if let Some(last) = dest.last_mut() {
                *last = 1;
            }
            Ok(())
        }
    }
    assert!(SecretSeed::generate(&mut LastByteOne).is_ok());
    // `from_bytes` / `from_slice` take caller-chosen bytes (golden seeds, derivations): unchanged
    assert!(SecretSeed::from_slice(&[0u8; 32]).is_ok());
}

// ---- secrecy ----------------------------------------------------------------------------------

#[test]
fn secrets_never_appear_in_debug_output() {
    let s = seed("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
    let signer = Ed25519Signer::from_seed(&s);
    for text in [
        format!("{s:?}"),
        format!("{s:#?}"),
        format!("{signer:?}"),
        format!("{signer:#?}"),
    ] {
        let lower = text.to_lowercase();
        assert!(!lower.contains("000102030405"), "{text}");
        assert!(!lower.contains("1c1d1e1f"), "{text}");
        assert!(!text.contains("[0, 1, 2"), "{text}");
        assert!(!text.contains("AAECAwQF"), "{text}");
        assert!(
            text.contains("redacted") || text.contains("Ed25519Signer"),
            "{text}"
        );
    }
}

#[test]
fn seed_zeroizes() {
    use zeroize::Zeroize;
    let mut s = seed("ff".repeat(32).as_str());
    s.zeroize();
    assert_eq!(s.expose_secret(), &[0u8; 32]);
}

// ---- N1 / IR-010: strict public-key point validation ------------------------------------------

#[test]
fn validate_public_key_strict_accepts_valid_prime_order_keys() {
    let f: J = serde_json::from_str(RFC8032).unwrap();
    for v in f["vectors"].as_array().unwrap() {
        let pk = PublicKey::from_slice(&unhex(v["publicKey"].as_str().unwrap())).unwrap();
        assert_eq!(ed25519::validate_public_key_strict(&pk), Ok(()));
    }
    let golden = ed25519::public_key_from_seed(&seed(
        "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
    ));
    assert_eq!(ed25519::validate_public_key_strict(&golden), Ok(()));
}

#[test]
fn validate_public_key_strict_rejects_all_8_small_order_keys() {
    let f: J = serde_json::from_str(RFC8032).unwrap();
    let keys = f["smallOrderPublicKeys"].as_array().unwrap();
    assert_eq!(keys.len(), 8);
    for k in keys {
        let pk = PublicKey::from_slice(&unhex(k.as_str().unwrap())).unwrap();
        let err = ed25519::validate_public_key_strict(&pk).unwrap_err();
        assert_eq!(
            err,
            CryptoError::VerificationFailed(VerifyFailure::PublicKeySmallOrder),
            "{k}"
        );
        assert_eq!(err.error_code(), ErrorCode::FedSignatureInvalid);
    }
}

#[test]
fn validate_public_key_strict_rejects_non_canonical_encodings() {
    // y = p = 2^255 - 19 (with and without sign bit)
    let mut y_eq_p = [0xffu8; 32];
    y_eq_p[0] = 0xed;
    y_eq_p[31] = 0x7f;
    let mut y_eq_p_signed = y_eq_p;
    y_eq_p_signed[31] = 0xff;

    // y = p + 1
    let mut y_gt_p = y_eq_p;
    y_gt_p[0] = 0xee;

    // y = 2^255 - 1
    let mut y_max = [0xffu8; 32];
    y_max[31] = 0x7f;

    // y = 1 (identity, x = 0) with sign bit set
    let mut y1_neg_zero = [0u8; 32];
    y1_neg_zero[0] = 0x01;
    y1_neg_zero[31] = 0x80;

    // y = p - 1 (order-2 point, x = 0) with sign bit set
    let mut y_pm1_neg_zero = [0xffu8; 32];
    y_pm1_neg_zero[0] = 0xec;
    y_pm1_neg_zero[31] = 0xff;

    for (label, raw) in [
        ("y == p", y_eq_p),
        ("y == p (sign)", y_eq_p_signed),
        ("y == p + 1", y_gt_p),
        ("y == 2^255 - 1", y_max),
        ("y == 1 (sign)", y1_neg_zero),
        ("y == p - 1 (sign)", y_pm1_neg_zero),
    ] {
        let pk = PublicKey::from_bytes(raw);
        let err = ed25519::validate_public_key_strict(&pk).unwrap_err();
        assert_eq!(
            err,
            CryptoError::VerificationFailed(VerifyFailure::PublicKeyNonCanonical),
            "{label}"
        );
    }
}

#[test]
fn validate_public_key_strict_rejects_off_curve_and_mixed_order_points() {
    let v: J = serde_json::from_str(STRICT).unwrap();
    let cases = v["cases"].as_array().unwrap();

    // Off-curve point from corpus
    let off_curve = cases
        .iter()
        .find(|c| c["id"] == "A-not-on-curve")
        .expect("A-not-on-curve vector");
    let pk = PublicKey::from_slice(&unhex(off_curve["pk_hex"].as_str().unwrap())).unwrap();
    assert_eq!(
        ed25519::validate_public_key_strict(&pk),
        Err(CryptoError::VerificationFailed(
            VerifyFailure::PublicKeyNotOnCurve
        ))
    );

    // All 7 non-identity mixed-order torsion points (P + T_1..T_7)
    let mut mixed_checked = 0;
    for c in cases {
        let id = c["id"].as_str().unwrap();
        if id.starts_with("mixedA-") && id.ends_with("-equation-holds") {
            let pk = PublicKey::from_slice(&unhex(c["pk_hex"].as_str().unwrap())).unwrap();
            assert_eq!(
                ed25519::validate_public_key_strict(&pk),
                Err(CryptoError::VerificationFailed(
                    VerifyFailure::PublicKeyNotTorsionFree
                )),
                "{id}"
            );
            mixed_checked += 1;
        }
    }
    assert_eq!(mixed_checked, 7);
}
