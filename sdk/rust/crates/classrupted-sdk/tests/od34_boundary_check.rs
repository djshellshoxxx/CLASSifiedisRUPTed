//! Boundary pin for #226 / OD-34 / KD-56: verifies without modifying `classrupted-core` or
//! `protocol/` that the 9 top-level `__proto__` divergent vectors remain explicitly tracked as
//! `non_reproducible`, nested `__proto__` in `payload`/`ext` remains accepted and signed,
//! `error-codes.json` does not silently claim OD-34 resolved while `DECISIONS.md` records
//! `PARTIAL`, and the staged `OD-34-reserve-top-level-proto.patch` targets the expected files.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use serde_json::Value as Json;
use std::collections::HashSet;

const ENVELOPE_DIFFERENTIAL: &str =
    include_str!("../../../../../protocol/test-vectors/federation/envelope-differential.json");
const ERROR_CODES: &str = include_str!("../../../../../protocol/schemas/error-codes.json");
const DECISIONS_MD: &str = include_str!("../../../../../DECISIONS.md");
const OD34_PATCH: &str = include_str!(
    "../../../../../docs/development/cycles/20261219-rust-sdk-protocol-port/OD-34-reserve-top-level-proto.patch"
);

const EXPECTED_PROTO_TOP_LEVEL_IDS: [&str; 9] = [
    "proto-top-level-appended-number",
    "proto-top-level-appended-null",
    "proto-top-level-appended-string",
    "proto-top-level-appended-true",
    "proto-top-level-appended-array",
    "proto-top-level-appended-object",
    "proto-top-level-signed-number",
    "proto-top-level-signed-string",
    "proto-top-level-signed-object",
];

#[test]
fn all_nine_proto_top_level_vectors_are_pinned_in_non_reproducible_with_metadata() {
    let diff: Json = serde_json::from_str(ENVELOPE_DIFFERENTIAL).unwrap();

    let cases = diff["cases"].as_array().unwrap();
    for c in cases {
        let id = c["id"].as_str().unwrap();
        assert!(
            !id.starts_with("proto-top-level-"),
            "{id} unexpectedly moved into `cases` before OD-34 ratification"
        );
    }

    let non_repro = diff["non_reproducible"].as_array().unwrap();
    let mut seen = HashSet::new();

    for c in non_repro {
        let id = c["id"].as_str().unwrap();
        if !id.starts_with("proto-top-level-") {
            continue;
        }
        seen.insert(id);

        assert_eq!(
            c["divergence"],
            serde_json::json!(["KD-56", "OD-34"]),
            "{id}: expected divergence [\"KD-56\", \"OD-34\"]"
        );
        assert_eq!(
            c["expect"],
            serde_json::json!({
                "ok": false,
                "error_code": "FEDERATION_ENVELOPE_NOT_CANONICALIZABLE",
                "reason": "reserved_member"
            }),
            "{id}: unexpected TS expect annotation"
        );
        if id.starts_with("proto-top-level-appended-") {
            assert_eq!(
                c["rust"],
                serde_json::json!({
                    "ok": false,
                    "error_code": "FEDERATION_CID_MISMATCH"
                }),
                "{id}: unexpected appended rust verdict"
            );
        } else {
            assert_eq!(c["rust"]["ok"], true, "{id}: expected signed rust ok: true");
        }
    }

    let expected: HashSet<&str> = EXPECTED_PROTO_TOP_LEVEL_IDS.into_iter().collect();
    assert_eq!(seen, expected, "mismatch in 9 proto-top-level-* vector IDs");
}

#[cfg(feature = "ed25519")]
#[test]
fn native_rust_sdk_default_matches_all_nine_proto_top_level_verdicts() {
    use classrupted_sdk::crypto::ed25519::Ed25519Verifier;
    use classrupted_sdk::envelope::{verify_envelope_text, Profile, VerifyOptions};

    let diff: Json = serde_json::from_str(ENVELOPE_DIFFERENTIAL).unwrap();
    let non_repro = diff["non_reproducible"].as_array().unwrap();
    let mut appended = 0usize;
    let mut signed = 0usize;

    for c in non_repro {
        let id = c["id"].as_str().unwrap();
        if !id.starts_with("proto-top-level-") {
            continue;
        }
        let raw = c["envelope_json"].as_str().unwrap();
        let now = c["now"].as_i64().unwrap();
        let rust = &c["rust"];

        for profile in [Profile::Compat, Profile::Portable] {
            let res = verify_envelope_text(
                raw,
                &VerifyOptions::new(now).profile(profile),
                &Ed25519Verifier,
            );
            if rust["ok"].as_bool().unwrap() {
                let verified =
                    res.unwrap_or_else(|e| panic!("{id} ({profile:?}) expected ok, got {e}"));
                assert_eq!(verified.cid, rust["cid"].as_str().unwrap(), "{id}");
                assert_eq!(verified.author, rust["author"].as_str().unwrap(), "{id}");
                assert_eq!(
                    verified.signer_key,
                    rust["signer_key"].as_str().unwrap(),
                    "{id}"
                );
                if profile == Profile::Compat {
                    signed += 1;
                }
            } else {
                let err = res.expect_err(&format!("{id} ({profile:?}) expected error"));
                assert_eq!(
                    err.code().as_str(),
                    rust["error_code"].as_str().unwrap(),
                    "{id} ({profile:?})"
                );
                if profile == Profile::Compat {
                    appended += 1;
                }
            }
        }
    }

    assert_eq!(appended, 6);
    assert_eq!(signed, 3);
}

#[cfg(feature = "ed25519")]
#[test]
fn nested_proto_in_payload_and_ext_stays_accepted_and_covered_by_cid_and_sig() {
    use classrupted_sdk::crypto::ed25519::Ed25519Verifier;
    use classrupted_sdk::envelope::{verify_envelope_text, Profile, VerifyOptions};

    let diff: Json = serde_json::from_str(ENVELOPE_DIFFERENTIAL).unwrap();
    let cases = diff["cases"].as_array().unwrap();

    for (id, original, tampered) in [
        ("proto-payload-signed", "\"__proto__\":5", "\"__proto__\":6"),
        ("proto-ext-signed", "\"__proto__\":[1]", "\"__proto__\":[2]"),
    ] {
        let case = cases
            .iter()
            .find(|c| c["id"] == id)
            .unwrap_or_else(|| panic!("missing {id} in `cases`"));
        let raw = case["envelope_json"].as_str().unwrap();
        let now = case["now"].as_i64().unwrap();
        let expect = &case["expect"];
        assert_eq!(expect["ok"], true, "{id}: expected ok");

        for profile in [Profile::Compat, Profile::Portable] {
            let opts = VerifyOptions::new(now).profile(profile);
            let verified = verify_envelope_text(raw, &opts, &Ed25519Verifier)
                .unwrap_or_else(|e| panic!("{id} ({profile:?}) should verify: {e}"));
            assert_eq!(verified.cid, expect["cid"].as_str().unwrap(), "{id}");
            assert_eq!(verified.author, expect["author"].as_str().unwrap(), "{id}");
            assert_eq!(
                verified.signer_key,
                expect["signer_key"].as_str().unwrap(),
                "{id}"
            );

            // Tampering with nested __proto__ MUST break cid integrity.
            assert!(raw.contains(original), "{id}: fixture changed");
            let mutated = raw.replacen(original, tampered, 1);
            let err = verify_envelope_text(&mutated, &opts, &Ed25519Verifier)
                .expect_err(&format!("{id} ({profile:?}) mutation must fail"));
            assert_eq!(
                err.code().as_str(),
                "FEDERATION_CID_MISMATCH",
                "{id} ({profile:?}) mutated nested __proto__"
            );
        }
    }
}

#[test]
fn error_codes_does_not_claim_od34_resolved_while_decisions_md_is_partial() {
    let od34_line = DECISIONS_MD
        .lines()
        .find(|line| line.contains("OD-34") && line.contains("KD-56"))
        .expect("DECISIONS.md must record OD-34 / KD-56");
    assert!(
        od34_line.contains("PARTIAL"),
        "expected DECISIONS.md OD-34 row to remain PARTIAL: {od34_line}"
    );

    // While DECISIONS.md records PARTIAL, error-codes.json must not silently promote reserved_member.
    let catalog: Json = serde_json::from_str(ERROR_CODES).unwrap();
    let serialized = serde_json::to_string(&catalog).unwrap();
    assert!(
        !serialized.contains("reserved_member"),
        "error-codes.json unexpectedly contains reserved_member before OD-34 ratification"
    );
    assert!(
        !serialized.contains("OD-34"),
        "error-codes.json unexpectedly references OD-34 before ratification"
    );
}

#[test]
fn staged_od34_patch_exists_and_targets_expected_files() {
    let targets: Vec<&str> = OD34_PATCH
        .lines()
        .filter_map(|line| line.strip_prefix("diff --git a/"))
        .filter_map(|rest| rest.split_whitespace().next())
        .collect();
    assert_eq!(
        targets,
        vec![
            "protocol/schemas/error-codes.json",
            "protocol/schemas/error-response.schema.json",
            "sdk/rust/crates/classrupted-core/src/envelope.rs",
            "sdk/rust/crates/classrupted-core/src/error.rs",
            "sdk/rust/crates/classrupted-core/src/verify.rs",
        ],
        "unexpected target file list in OD-34-reserve-top-level-proto.patch"
    );
    assert!(OD34_PATCH.contains("reject_reserved_member"));
    assert!(OD34_PATCH.contains("Reason::ReservedMember"));
    assert!(OD34_PATCH.contains("reserved_member"));
}
