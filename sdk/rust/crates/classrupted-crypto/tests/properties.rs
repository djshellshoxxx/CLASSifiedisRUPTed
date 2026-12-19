//! Property tests: never panic, fail closed, round-trips.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use classrupted_crypto::{did_from_public_key, public_key_from_did, sha256, PublicKey};
use proptest::prelude::*;

proptest! {
    #![proptest_config(ProptestConfig { cases: 1024, .. ProptestConfig::default() })]

    #[test]
    fn did_key_roundtrips_for_any_key(raw in any::<[u8; 32]>()) {
        let pk = PublicKey::from_bytes(raw);
        let did = did_from_public_key(&pk);
        prop_assert!(did.starts_with("did:key:z6Mk") || did.starts_with("did:key:z6Mj") || did.starts_with("did:key:z6Ml") || did.starts_with("did:key:z6Mm") || did.starts_with("did:key:z6Mn"), "{did}");
        prop_assert!((9 + 46..=9 + 48).contains(&did.len()), "{did}");
        prop_assert_eq!(public_key_from_did(&did).unwrap(), pk);
    }

    #[test]
    fn did_decoder_never_panics_and_only_accepts_canonical(s in "\\PC{0,80}|did:key:z[1-9A-HJ-NP-Za-km-z]{0,60}") {
        if let Ok(pk) = public_key_from_did(&s) {
            // accepted => it is exactly the canonical encoding of that key
            prop_assert_eq!(did_from_public_key(&pk), s);
        }
    }

    #[test]
    fn did_decoder_is_total_on_arbitrary_bytes(bytes in proptest::collection::vec(any::<u8>(), 0..120)) {
        let s = String::from_utf8_lossy(&bytes);
        let _ = public_key_from_did(&s);
    }

    #[test]
    fn sha256_is_deterministic_and_length_stable(data in proptest::collection::vec(any::<u8>(), 0..2048)) {
        prop_assert_eq!(sha256(&data), sha256(&data));
        prop_assert_eq!(classrupted_crypto::sha256_base64url(&data).len(), 43);
    }
}

#[cfg(feature = "ed25519")]
mod ed25519_props {
    use super::*;
    use classrupted_crypto::ed25519;
    use classrupted_crypto::SecretSeed;

    proptest! {
        #![proptest_config(ProptestConfig { cases: 256, .. ProptestConfig::default() })]

        #[test]
        fn sign_then_verify_roundtrip(seed in any::<[u8; 32]>(), msg in proptest::collection::vec(any::<u8>(), 0..300)) {
            let s = SecretSeed::from_bytes(seed);
            let pk = ed25519::public_key_from_seed(&s);
            let sig = ed25519::sign(&s, &msg);
            prop_assert!(ed25519::verify_strict(sig.as_bytes(), &msg, pk.as_bytes()).is_ok());
        }

        #[test]
        fn any_single_bit_flip_is_rejected(seed in any::<[u8; 32]>(), msg in proptest::collection::vec(any::<u8>(), 1..64), which in 0usize..64, bit in 0u8..8, flip_msg in any::<bool>()) {
            let s = SecretSeed::from_bytes(seed);
            let pk = ed25519::public_key_from_seed(&s);
            let sig = ed25519::sign(&s, &msg);
            if flip_msg {
                let mut m = msg.clone();
                let i = which % m.len();
                m[i] ^= 1 << bit;
                prop_assert!(ed25519::verify_strict(sig.as_bytes(), &m, pk.as_bytes()).is_err());
            } else {
                let mut sg = *sig.as_bytes();
                sg[which] ^= 1 << bit;
                prop_assert!(ed25519::verify_strict(&sg, &msg, pk.as_bytes()).is_err());
            }
        }

        #[test]
        fn verify_never_panics_on_arbitrary_input(sig in proptest::collection::vec(any::<u8>(), 0..80), msg in proptest::collection::vec(any::<u8>(), 0..64), pk in proptest::collection::vec(any::<u8>(), 0..40)) {
            let _ = ed25519::verify_strict(&sig, &msg, &pk);
        }

        #[test]
        fn random_garbage_is_never_accepted(sig in any::<[u8; 64]>(), msg in proptest::collection::vec(any::<u8>(), 0..32), pk in any::<[u8; 32]>()) {
            // overwhelmingly likely; a hit would be a 2^-250 event or a verifier bug
            prop_assert!(ed25519::verify_strict(&sig, &msg, &pk).is_err());
        }

        #[test]
        fn seed_derived_keys_always_pass_strict_validation_and_did_roundtrip(seed in any::<[u8; 32]>()) {
            let s = SecretSeed::from_bytes(seed);
            let pk = ed25519::public_key_from_seed(&s);
            prop_assert_eq!(ed25519::validate_public_key_strict(&pk), Ok(()));
            let did = did_from_public_key(&pk);
            prop_assert_eq!(classrupted_crypto::public_key_from_did_strict(&did), Ok(pk));
        }

        #[test]
        fn strict_did_and_key_validation_agree_for_arbitrary_32_bytes(raw in any::<[u8; 32]>()) {
            let pk = PublicKey::from_bytes(raw);
            let did = did_from_public_key(&pk);
            let key_res = ed25519::validate_public_key_strict(&pk);
            let did_res = classrupted_crypto::public_key_from_did_strict(&did);
            match (key_res, did_res) {
                (Ok(()), Ok(decoded)) => prop_assert_eq!(decoded, pk),
                (
                    Err(classrupted_crypto::CryptoError::VerificationFailed(f1)),
                    Err(classrupted_crypto::CryptoError::DidInvalidPublicKey(f2)),
                ) => prop_assert_eq!(f1, f2),
                other => prop_assert!(false, "mismatched outcomes: {other:?}"),
            }
        }

        #[test]
        fn strict_did_decoder_never_panics_and_only_accepts_canonical_strict_keys(
            s in "\\PC{0,80}|did:key:z[1-9A-HJ-NP-Za-km-z]{0,60}"
        ) {
            if let Ok(pk) = classrupted_crypto::public_key_from_did_strict(&s) {
                prop_assert_eq!(did_from_public_key(&pk), s);
                prop_assert_eq!(ed25519::validate_public_key_strict(&pk), Ok(()));
            }
        }
    }
}
