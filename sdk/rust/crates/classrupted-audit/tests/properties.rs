//! Properties that must hold for every input. No input may panic.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

mod support;

use classrupted_audit::{
    hash_entry, inspect, verify_evidence, verify_legacy, EvidenceVerifier, Report, TrustPolicy,
};
use proptest::prelude::*;
use proptest::sample::Index;
use std::sync::LazyLock;
use support::*;

static EVIDENCE: LazyLock<Evidence> = LazyLock::new(|| standard().1);
static BYTES: LazyLock<Vec<u8>> = LazyLock::new(|| EVIDENCE.bytes());
static POLICY: LazyLock<TrustPolicy> = LazyLock::new(|| {
    let p = policy(&[pinned(RELAY)], &[EXPORTER], &[]);
    TrustPolicy::parse(p.to_string().as_bytes()).unwrap()
});

fn verify(bytes: &[u8]) -> Report {
    verify_evidence(bytes, &POLICY)
}

/// Lines 0 and 1 of the body are checkpoints.
const FIRST_RECORD: usize = 2;

proptest! {
    #![proptest_config(ProptestConfig::with_cases(512))]

    #[test]
    fn a_changed_byte_is_never_verified(at in any::<Index>(), byte in any::<u8>()) {
        let mut bytes = BYTES.clone();
        let at = at.index(bytes.len());
        let unchanged = bytes[at] == byte;
        bytes[at] = byte;
        prop_assert_eq!(verify(&bytes).is_verified(), unchanged);
    }

    #[test]
    fn a_flipped_bit_is_never_verified(at in any::<Index>(), bit in 0u8..8) {
        let mut bytes = BYTES.clone();
        let at = at.index(bytes.len());
        bytes[at] ^= 1 << bit;
        prop_assert!(!verify(&bytes).is_verified());
    }

    #[test]
    fn a_shortened_or_extended_file_is_never_verified(
        cut in any::<Index>(),
        tail in proptest::collection::vec(any::<u8>(), 1..40),
    ) {
        prop_assert!(!verify(&BYTES[..cut.index(BYTES.len())]).is_verified());
        let mut longer = BYTES.clone();
        longer.extend(tail);
        prop_assert!(!verify(&longer).is_verified());
    }

    /// The attacker cannot sign, but can take the signature off and make the manifest fit.
    #[test]
    fn rearranged_records_are_never_verified(
        a in any::<Index>(),
        b in any::<Index>(),
        how in 0u8..3,
        reseal in any::<bool>(),
    ) {
        let mut e = EVIDENCE.clone();
        let records = e.body.len() - FIRST_RECORD;
        let a = FIRST_RECORD + a.index(records);
        let b = FIRST_RECORD + b.index(records);
        match how {
            0 => {
                prop_assume!(a != b);
                e.body.swap(a, b);
            }
            1 => {
                // Without the first record it would be an honest partial log.
                prop_assume!(a != FIRST_RECORD || !reseal);
                e.body.remove(a);
            }
            _ => {
                let line = e.body[a].clone();
                e.body.insert(b, line);
            }
        }
        if reseal {
            e.exporter = None;
            let manifest = e.manifest.as_object_mut().unwrap();
            manifest.remove("signature");
            manifest.remove("exporterDid");
            e.seal();
        }
        prop_assert!(!verify(&e.bytes()).is_verified());
    }

    #[test]
    fn chunks_do_not_matter(
        cuts in proptest::collection::vec(any::<Index>(), 0..12),
        at in any::<Index>(),
        byte in any::<u8>(),
    ) {
        let mut bytes = BYTES.clone();
        let at = at.index(bytes.len());
        bytes[at] = byte;
        let mut cuts: Vec<usize> = cuts.iter().map(|c| c.index(bytes.len())).collect();
        cuts.extend([0, bytes.len()]);
        cuts.sort_unstable();
        let mut v = EvidenceVerifier::new();
        for pair in cuts.windows(2) {
            let _ = v.push(&bytes[pair[0]..pair[1]]);
        }
        prop_assert_eq!(v.finish(&POLICY), verify(&bytes));
    }

    #[test]
    fn arbitrary_bytes_never_panic_or_verify(
        bytes in proptest::collection::vec(any::<u8>(), 0..300),
    ) {
        let r = verify(&bytes);
        prop_assert!(!r.is_verified());
        prop_assert!(r.to_canonical_json().is_ok());
        let _ = TrustPolicy::parse(&bytes);
        let _ = TrustPolicy::empty().hold_checkpoints(&bytes);
        let _ = verify_legacy(&bytes, Some(&bytes), &POLICY);
        let _ = inspect(&bytes);
        let _ = hash_entry(&bytes);
    }

    /// Bytes that get past the JSON parser more often than random ones.
    #[test]
    fn json_like_text_never_panics_or_verifies(
        text in "(\\{|\\}|\\[|\\]|\"kind\":|\"manifest\"|\"entry\"|\"seq\":|\"schema\":|,|1|null|\n){0,40}",
    ) {
        let bytes = text.as_bytes();
        prop_assert!(!verify(bytes).is_verified());
        let _ = TrustPolicy::parse(bytes);
        let _ = verify_legacy(bytes, None, &POLICY);
        let _ = inspect(bytes);
        let _ = hash_entry(bytes);
    }

    #[test]
    fn reports_hold_no_record_content(at in any::<Index>(), byte in any::<u8>()) {
        let mut bytes = BYTES.clone();
        let at = at.index(bytes.len());
        bytes[at] = byte;
        let r = verify(&bytes);
        let shown = format!("{r:?}{}", r.to_canonical_json().unwrap());
        for content in [SECRET_CONTENT, "relay.config.write", "entry-1", "abababab"] {
            prop_assert!(!shown.contains(content));
        }
    }
}

#[test]
fn the_unchanged_file_is_verified() {
    assert!(verify(&BYTES).is_verified());
}
