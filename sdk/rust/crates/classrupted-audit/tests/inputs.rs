//! Trust policies, bare logs, inspection, entry hashes and the closed vocabularies.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

mod support;

use classrupted_audit::{
    hash_entry, inspect, verify_legacy, Assurance, EntryError, EvidenceFormat, FailureCode as F,
    LegacyInputErrorKind as K, Limitation, PolicyError as P, TrustPolicy, Verdict,
};
use classrupted_codec::CodecError::RawInputTooLarge as TooLarge;
use serde_json::{json, Value as J};
use std::collections::BTreeSet;
use support::*;

fn parse(p: &J) -> Result<TrustPolicy, P> {
    TrustPolicy::parse(p.to_string().as_bytes())
}

#[test]
fn policies() {
    let log = log(4);
    let held = checkpoint(&log, 1, 4, RELAY);
    let mut signer = pinned(RELAY);
    signer["activeFrom"] = json!("2026-01-01T00:00:00Z");
    signer["retiredAt"] = json!("2027-01-01T00:00:00.000Z");
    signer["revoked"] = json!(true);
    let good = policy(&[signer.clone(), pinned(RELAY_2)], &[EXPORTER], &[held]);
    let p = parse(&good).unwrap();
    assert_eq!(p.checkpoint_signers()[1].did(), did(RELAY_2));
    assert_eq!(p.exporters(), [did(EXPORTER)]);
    assert_eq!(p.held_checkpoints()[0].seq_to(), 4);
    assert_eq!(p.held_checkpoints()[0].seq_from(), 1);
    assert_eq!(p.held_checkpoints()[0].root_hash(), root(&log, 4));
    assert_eq!(p.held_checkpoints()[0].signer_did(), did(RELAY));
    assert_eq!(parse(&policy(&[], &[], &[])).unwrap(), TrustPolicy::empty());

    let refused = |edit: &dyn Fn(&mut J), error: P| {
        let mut bad = good.clone();
        edit(&mut bad);
        assert_eq!(parse(&bad), Err(error), "{bad}");
        assert!(error.to_string().starts_with("policy_invalid"));
    };
    for key in [
        "schema",
        "checkpointSigners",
        "exporters",
        "heldCheckpoints",
    ] {
        refused(
            &|p| {
                p.as_object_mut().unwrap().remove(key);
            },
            P::Format,
        );
        refused(&|p| p[key] = J::Null, P::Format);
    }
    refused(&|p| p["extra"] = json!(1), P::Format);
    refused(&|p| p["schema"] = json!("other"), P::Format);
    let bad_signer = |key: &str, value: J| {
        refused(
            &|p| p["checkpointSigners"][0][key] = value.clone(),
            P::CheckpointSigners,
        );
    };
    bad_signer("did", json!("did:web:x"));
    bad_signer("did", J::Null);
    bad_signer("activeFrom", json!("2026-02-30T00:00:00Z"));
    bad_signer("retiredAt", json!("2026-01-01"));
    bad_signer("retiredAt", J::Null);
    bad_signer("revoked", json!(false));
    bad_signer("note", json!("x"));
    refused(
        &|p| p["checkpointSigners"][1] = pinned(RELAY),
        P::RepeatedCheckpointSigner,
    );
    refused(&|p| p["exporters"][0] = json!("x"), P::Exporters);
    refused(
        &|p| p["heldCheckpoints"][0]["seqTo"] = json!(0),
        P::HeldCheckpoints,
    );
    assert!(matches!(TrustPolicy::parse(b"{"), Err(P::Json(_))));
    assert!(matches!(
        TrustPolicy::parse(b"{\"a\":1,\"a\":1}"),
        Err(P::Json(_))
    ));
    assert_eq!(TrustPolicy::parse(b"[]"), Err(P::Format));
}

#[test]
fn holding_checkpoints() {
    let log = log(4);
    let one = checkpoint(&log, 1, 2, RELAY);
    let two = checkpoint(&log, 1, 4, RELAY);
    let mut p = TrustPolicy::empty();
    p.hold_checkpoints(one.to_string().as_bytes()).unwrap();
    p.hold_checkpoints(json!([two, one]).to_string().as_bytes())
        .unwrap();
    let ends: Vec<u64> = p.held_checkpoints().iter().map(|c| c.seq_to()).collect();
    assert_eq!(ends, [2, 4, 2]);
    let before = p.clone();
    assert_eq!(
        p.hold_checkpoints(json!([one, 1]).to_string().as_bytes()),
        Err(P::HeldCheckpoints)
    );
    assert!(p.hold_checkpoints(b"").is_err());
    assert_eq!(p, before);
}

fn relay() -> TrustPolicy {
    parse(&policy(&[pinned(RELAY)], &[], &[])).unwrap()
}

#[test]
fn bare_logs() {
    let log = log(4);
    let array = json!(log).to_string();
    let lines: String = log.iter().map(|e| format!("{e}\n")).collect();
    let cps = json!([checkpoint(&log, 1, 4, RELAY)]).to_string();
    let run = |entries: &str, cps: Option<&str>| {
        verify_legacy(entries.as_bytes(), cps.map(str::as_bytes), &relay())
    };

    let r = run(&array, Some(&cps)).unwrap();
    assert!(r.is_verified());
    assert_eq!(r.evidence_format, EvidenceFormat::LegacyEntries);
    assert_eq!(
        r.limitations,
        [
            Limitation::HistoryRewriteUndetectable,
            Limitation::ManifestAbsent
        ]
    );
    for same in [&lines, lines.trim_end(), &format!(" \n{array}\n")] {
        assert_eq!(run(same, Some(&cps)).unwrap(), r);
    }
    for none in [None, Some("[]")] {
        let r = run(&array, none).unwrap();
        assert_eq!(r.verdict, Verdict::ConsistentOnly);
        assert_eq!(r.assurance, Assurance::SelfConsistent);
        assert_eq!(r.counts.unwrap().residual, 4);
    }

    let error = |entries: &str, cps: Option<&str>| {
        let e = run(entries, cps).unwrap_err();
        assert!(!e.to_string().contains(SECRET_CONTENT));
        (e.kind, e.position)
    };
    assert_eq!(error("", None), (K::NoEntries, None));
    assert_eq!(error("[]", None), (K::NoEntries, None));
    assert_eq!(error("[1]", None), (K::EntryShape, Some(1)));
    assert!(matches!(error("[", None), (K::EntryJson(_), None)));
    assert!(matches!(
        error(&format!("{lines}\n"), None),
        (K::EntryJson(_), Some(5))
    ));
    let unknown = lines.replacen(SECRET_CONTENT, "\",\"note\":\"x", 1);
    assert_eq!(error(&unknown, None), (K::EntryShape, Some(2)));
    assert_eq!(error(&array, Some("{}")), (K::CheckpointShape, None));
    assert_eq!(error(&array, Some("[{}]")), (K::CheckpointShape, Some(1)));
    assert!(matches!(
        error(&array, Some("")),
        (K::CheckpointJson(_), None)
    ));
}

#[test]
fn stored_checkpoint_records() {
    let log = log(4);
    let statement = checkpoint(&log, 1, 4, RELAY);
    let mut stored = statement.clone();
    let o = stored.as_object_mut().unwrap();
    o.remove("schema");
    o.insert("statementId".into(), statement["id"].clone());
    o.insert("id".into(), json!("row-1"));
    let run = |c: &J| {
        verify_legacy(
            json!(log).to_string().as_bytes(),
            Some(json!([c]).to_string().as_bytes()),
            &relay(),
        )
    };
    assert!(run(&stored).unwrap().is_verified());
    // The storage `id` is ignored, whatever it is.
    for id in [json!(7), json!(""), J::Null, json!({"row": 1})] {
        let mut keyed = stored.clone();
        keyed["id"] = id;
        assert!(run(&keyed).unwrap().is_verified(), "{keyed}");
    }
    let mut no_key = stored.clone();
    no_key.as_object_mut().unwrap().remove("id");
    assert!(run(&no_key).unwrap().is_verified());

    let mut other_id = stored.clone();
    other_id["statementId"] = json!("checkpoint-x");
    assert_eq!(
        run(&other_id).unwrap().failure.unwrap().code,
        F::AnchorSignatureInvalid
    );
    let mut both = stored.clone();
    both["schema"] = statement["schema"].clone();
    assert_eq!(run(&both).unwrap_err().kind, K::CheckpointShape);
    let mut neither = statement.clone();
    neither.as_object_mut().unwrap().remove("schema");
    assert_eq!(run(&neither).unwrap_err().kind, K::CheckpointShape);
    let mut unknown = stored.clone();
    unknown["revision"] = json!(1);
    assert_eq!(run(&unknown).unwrap_err().kind, K::CheckpointShape);

    // The stored form exists only in stored lists.
    let mut p = TrustPolicy::empty();
    assert_eq!(
        p.hold_checkpoints(stored.to_string().as_bytes()),
        Err(P::HeldCheckpoints)
    );
}

#[test]
fn entries_longer_than_an_evidence_line() {
    let mut log = log(1);
    log[0]["reason"] = json!("x".repeat(100_000));
    rehash(&mut log[0]);
    let r = verify_legacy(log[0].to_string().as_bytes(), None, &relay()).unwrap();
    assert_eq!(r.failure, None);
}

#[test]
fn a_bad_array_element_is_refused_before_the_rest_is_read() {
    let good = log(1)[0].to_string();
    // The last element is not JSON, which shows only if it is read.
    let e = verify_legacy(format!("[{good},[0],nul]").as_bytes(), None, &relay()).unwrap_err();
    assert_eq!((e.kind, e.position), (K::EntryShape, Some(2)));
    let e = verify_legacy(good.as_bytes(), Some(b"[[0],nul]"), &relay()).unwrap_err();
    assert_eq!((e.kind, e.position), (K::CheckpointShape, Some(1)));
    // One entry is bounded as well, whichever way the log is written.
    let huge = format!("{{\"id\":[{}0]}}", "0,".repeat(8 << 20));
    for text in [format!("[{huge}]"), huge] {
        let e = verify_legacy(text.as_bytes(), None, &relay()).unwrap_err();
        assert_eq!((e.kind, e.position), (K::EntryJson(TooLarge), Some(1)));
    }
}

#[test]
fn inspection_reports_claims() {
    let (log, mut e) = standard();
    e.body[3] = redacted_line(&log[1]);
    // The digest, counts and signature are now wrong, and inspection does not care.
    let i = inspect(&e.bytes()).unwrap();
    assert_eq!(i.evidence_format, EvidenceFormat::AuditEvidenceV1);
    assert_eq!((i.disclosed, i.redacted, i.checkpoints), (9, 1, 2));
    let range = i.range.unwrap();
    assert_eq!((range.from, range.to), (1, 10));
    assert_eq!(i.exporter, Some(did(EXPORTER)));
    assert_eq!(i.checkpoint_signers, [did(RELAY)]);

    for bare in [
        json!(log).to_string(),
        log.iter().map(|e| format!("{e}\n")).collect(),
        log[0].to_string(),
    ] {
        let i = inspect(bare.as_bytes()).unwrap();
        assert_eq!(i.evidence_format, EvidenceFormat::LegacyEntries);
    }
    assert_eq!(inspect(b"").unwrap_err().code, F::EvidenceEmpty);
    assert_eq!(inspect(b"{}\n").unwrap_err().code, F::LineShapeInvalid);
    assert_eq!(inspect(b"[]\n").unwrap_err().code, F::LineShapeInvalid);

    let limits = |max_line_bytes, max_lines| classrupted_audit::EvidenceLimits {
        max_line_bytes,
        max_lines,
    };
    let bytes = e.bytes();
    assert!(classrupted_audit::inspect_with_limits(&bytes, limits(65_536, 13)).is_ok());
    let err = classrupted_audit::inspect_with_limits(&bytes, limits(65_536, 12)).unwrap_err();
    assert_eq!((err.code, err.line), (F::LineLimitExceeded, Some(13)));
    let err = classrupted_audit::inspect_with_limits(&bytes, limits(100, 13)).unwrap_err();
    assert_eq!((err.code, err.line), (F::LineTooLong, Some(1)));
    let bare = json!(log).to_string();
    assert!(classrupted_audit::inspect_with_limits(bare.as_bytes(), limits(65_536, 10)).is_ok());
    let err =
        classrupted_audit::inspect_with_limits(bare.as_bytes(), limits(65_536, 9)).unwrap_err();
    assert_eq!((err.code, err.line), (F::LineLimitExceeded, Some(10)));
}

#[test]
fn entry_hashes() {
    let mut e = entry(1, &"0".repeat(64));
    let h = hash_entry(e.to_string().as_bytes()).unwrap();
    assert!(h.matches());
    assert_eq!((h.seq, h.computed), (1, entry_hash(&e)));
    e["capability"] = json!("other");
    let h = hash_entry(e.to_string().as_bytes()).unwrap();
    assert!(!h.matches());
    assert_eq!(h.computed, entry_hash(&e));
    assert_eq!(h.stated, text(&e, "entryHash"));
    assert_eq!(hash_entry(b"{}"), Err(EntryError::Shape));
    assert_eq!(hash_entry(b"[]"), Err(EntryError::Shape));
    assert!(matches!(hash_entry(b""), Err(EntryError::Json(_))));
}

#[test]
fn vocabularies_are_unique_snake_case_and_limitations_sort_by_string() {
    let codes: Vec<&str> = F::ALL.iter().map(|c| c.as_str()).collect();
    assert_eq!(codes.len(), 35);
    assert_eq!(codes.iter().collect::<BTreeSet<_>>().len(), codes.len());
    let limitations: Vec<&str> = Limitation::ALL.iter().map(|l| l.as_str()).collect();
    assert_eq!(limitations.len(), 13);
    let mut sorted = limitations.clone();
    sorted.sort_unstable();
    sorted.dedup();
    assert_eq!(limitations, sorted);
    assert_eq!(Verdict::ALL.len(), 3);
    assert_eq!(Assurance::ALL.len(), 4);
    for s in codes.iter().chain(&limitations) {
        assert!(
            s.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'),
            "{s}"
        );
    }
    // The specification names every code and limitation.
    let spec = include_str!("../../../../../docs/protocol/AUDIT_EVIDENCE.md");
    for s in codes.iter().chain(&limitations) {
        assert!(spec.contains(&format!("`{s}`")), "{s}");
    }
}
