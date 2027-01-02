//! Steps 1 to 4 of the specification: lines, manifest, exporter.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

mod support;

use classrupted_audit::{
    verify_evidence, EvidenceLimits, EvidenceVerifier, Failure, FailureCode as F, Limitation as L,
    Report, TrustPolicy, Verdict,
};
use serde_json::{json, Value as J};
use support::*;

fn trust(p: &J) -> TrustPolicy {
    TrustPolicy::parse(p.to_string().as_bytes()).unwrap()
}

fn full_trust() -> TrustPolicy {
    trust(&policy(&[pinned(RELAY)], &[EXPORTER], &[]))
}

/// Verifies in one piece and in chunks of several sizes; all must agree.
fn verify(bytes: &[u8]) -> Report {
    let policy = full_trust();
    let whole = verify_evidence(bytes, &policy);
    for size in [1, 7, 4096] {
        let mut verifier = EvidenceVerifier::new();
        for chunk in bytes.chunks(size) {
            if verifier.push(chunk).is_err() {
                break;
            }
        }
        assert_eq!(verifier.finish(&policy), whole, "chunks of {size}");
    }
    whole
}

#[track_caller]
fn assert_fails(bytes: &[u8], code: F, line: Option<u64>) {
    let report = verify(bytes);
    let failure = report.failure.expect("must fail");
    assert_eq!(
        (failure.code, failure.line, failure.seq),
        (code, line, None)
    );
    assert_eq!(report.verdict, Verdict::Failed);
    assert_eq!(report.assurance.as_str(), "none");
    assert!(report.range.is_none() && report.head_hash.is_none() && report.counts.is_none());
    assert!(report.externally_anchored_through.is_none());
    assert!(report.checkpoint_signers.is_empty() && report.limitations.is_empty());
}

fn text_of(e: &Evidence) -> String {
    String::from_utf8(e.bytes()).unwrap()
}

/// The standard file with line `n` (1-based) replaced.
fn with_line(n: usize, line: &str) -> Vec<u8> {
    let text = text_of(&standard().1);
    let mut lines: Vec<&str> = text.lines().collect();
    lines[n - 1] = line;
    (lines.join("\n") + "\n").into_bytes()
}

#[test]
fn a_valid_signed_file_is_verified() {
    let (log, e) = standard();
    let r = verify(&e.bytes());
    assert_eq!(r.failure, None);
    assert_eq!(r.verdict, Verdict::Verified);
    assert!(r.is_verified());
    assert_eq!(r.assurance.as_str(), "signed_checkpoints");
    let range = r.range.unwrap();
    assert_eq!((range.from, range.to), (1, 10));
    assert_eq!(r.head_hash, Some(root(&log, 10)));
    let c = r.counts.unwrap();
    assert_eq!((c.disclosed, c.redacted, c.checkpoints), (10, 0, 2));
    assert_eq!((c.bound_by_checkpoint, c.bound_by_exporter_only), (10, 0));
    assert_eq!((c.unbound, c.residual), (0, 0));
    assert_eq!(r.checkpoint_signers, [did(RELAY)]);
    assert_eq!(r.limitations, [L::HistoryRewriteUndetectable]);
}

#[test]
fn the_report_is_canonical_json_with_exactly_the_specified_members() {
    let (log, e) = standard();
    let expected = json!({
        "schema": "classrup.security.audit_report/v1",
        "evidenceFormat": "audit_evidence/v1",
        "verdict": "verified",
        "assurance": "signed_checkpoints",
        "failure": null,
        "range": {"seqFrom": 1, "seqTo": 10},
        "headHash": root(&log, 10),
        "counts": {
            "disclosed": 10, "redacted": 0, "checkpoints": 2, "boundByCheckpoint": 10,
            "boundByExporterOnly": 0, "unbound": 0, "residual": 0,
        },
        "externallyAnchoredThrough": null,
        "checkpointSigners": [did(RELAY)],
        "limitations": ["history_rewrite_undetectable"],
    });
    assert_eq!(
        verify(&e.bytes()).to_canonical_json().unwrap(),
        jcs(&expected)
    );

    let failed = json!({
        "schema": "classrup.security.audit_report/v1",
        "evidenceFormat": "audit_evidence/v1",
        "verdict": "failed",
        "assurance": "none",
        "failure": {"code": "line_json_invalid", "line": 1, "seq": null},
        "range": null, "headHash": null, "counts": null, "externallyAnchoredThrough": null,
        "checkpointSigners": [], "limitations": [],
    });
    assert_eq!(verify(b"x\n").to_canonical_json().unwrap(), jcs(&failed));
}

#[test]
fn framing() {
    let text = text_of(&standard().1);
    assert_fails(b"", F::EvidenceEmpty, None);
    assert_fails(b"\n", F::LineFramingInvalid, Some(1));
    assert_fails(b"{}", F::LineFramingInvalid, Some(1));
    // 1 manifest, 2 checkpoints, 10 records
    assert_fails(text.trim_end().as_bytes(), F::LineFramingInvalid, Some(13));
    assert_fails(
        format!("{text}\n").as_bytes(),
        F::LineFramingInvalid,
        Some(14),
    );
    assert_fails(
        format!("\u{feff}{text}").as_bytes(),
        F::LineFramingInvalid,
        Some(1),
    );
    assert_fails(
        text.replace('\n', "\r\n").as_bytes(),
        F::LineFramingInvalid,
        Some(1),
    );
    assert_fails(
        text.replacen("\"entry\"", "\r\"entry\"", 1).as_bytes(),
        F::LineFramingInvalid,
        Some(4),
    );
    // Only the start of the file can hold a byte-order mark; elsewhere it is not JSON.
    assert_fails(&with_line(3, "\u{feff}{}"), F::LineJsonInvalid, Some(3));
}

#[test]
fn the_line_length_limit_is_exact() {
    let line = |n: usize| format!("\"{}\"", "x".repeat(n - 2));
    assert_fails(&with_line(4, &line(65_536)), F::LineShapeInvalid, Some(4));
    assert_fails(&with_line(4, &line(65_537)), F::LineTooLong, Some(4));
    // Framing comes first, even for what follows the limit.
    assert_fails(
        &with_line(4, &(line(70_000) + "\r")),
        F::LineFramingInvalid,
        Some(4),
    );
    assert_fails(line(70_000).as_bytes(), F::LineFramingInvalid, Some(1));
    // UTF-8 BOM on an overlong line 1 must still report LineFramingInvalid (not LineTooLong)
    // across both one-shot and streaming chunk boundaries, including tightened max_line_bytes < 3.
    let bom_overlong = format!("\u{feff}{}\n", line(70_000));
    assert_fails(bom_overlong.as_bytes(), F::LineFramingInvalid, Some(1));
    for chunk_size in [1, 2, 3, 70_005] {
        let mut v = EvidenceVerifier::new();
        for chunk in bom_overlong.as_bytes().chunks(chunk_size) {
            if v.push(chunk).is_err() {
                break;
            }
        }
        let failure = v.finish(&full_trust()).failure.expect("must fail");
        assert_eq!(
            (failure.code, failure.line),
            (F::LineFramingInvalid, Some(1)),
            "bom_overlong chunk_size={chunk_size}"
        );
    }
    let mut tiny = EvidenceVerifier::with_limits(EvidenceLimits {
        max_line_bytes: 2,
        max_lines: 10,
    });
    let err = tiny.push(b"\xEF\xBB\xBF{}\n").unwrap_err();
    assert_eq!((err.code, err.line), (F::LineFramingInvalid, Some(1)));
}

#[test]
fn limits_can_be_tightened_but_not_raised() {
    let bytes = standard().1.bytes();
    let run = |max_line_bytes, max_lines, bytes: &[u8]| {
        let mut v = EvidenceVerifier::with_limits(EvidenceLimits {
            max_line_bytes,
            max_lines,
        });
        let pushed: Result<(), Failure> = v.push(bytes);
        let report = v.finish(&full_trust());
        assert_eq!(pushed.err(), report.failure);
        report.failure.map(|f| (f.code, f.line))
    };
    assert_eq!(run(65_536, 13, &bytes), None);
    assert_eq!(
        run(65_536, 12, &bytes),
        Some((F::LineLimitExceeded, Some(13)))
    );
    assert_eq!(run(100, 13, &bytes), Some((F::LineTooLong, Some(1))));
    let long = with_line(4, &format!("\"{}\"", "x".repeat(70_000)));
    assert_eq!(
        run(usize::MAX, u64::MAX, &long),
        Some((F::LineTooLong, Some(4)))
    );

    let one_shot = |max_line_bytes, max_lines, bytes: &[u8]| {
        classrupted_audit::verify_evidence_with_limits(
            bytes,
            &full_trust(),
            EvidenceLimits {
                max_line_bytes,
                max_lines,
            },
        )
        .failure
        .map(|f| (f.code, f.line))
    };
    assert_eq!(one_shot(65_536, 13, &bytes), None);
    assert_eq!(
        one_shot(65_536, 12, &bytes),
        Some((F::LineLimitExceeded, Some(13)))
    );
    assert_eq!(one_shot(100, 13, &bytes), Some((F::LineTooLong, Some(1))));
    assert_eq!(
        one_shot(usize::MAX, u64::MAX, &long),
        Some((F::LineTooLong, Some(4)))
    );
}

#[test]
fn a_failure_is_final() {
    let mut v = EvidenceVerifier::new();
    let first = v.push(b"x\n").unwrap_err();
    assert_eq!(v.push(&standard().1.bytes()), Err(first));
    assert_eq!(v.finish(&full_trust()).failure, Some(first));
}

#[test]
fn a_verifier_can_be_printed_without_its_content() {
    let bytes = standard().1.bytes();
    let mut v = EvidenceVerifier::new();
    v.push(&bytes[..bytes.len() - 1]).unwrap();
    let shown = format!("{v:?}");
    let as_numbers = format!("{:?}", SECRET_CONTENT.as_bytes());
    assert!(!shown.contains(SECRET_CONTENT), "{shown}");
    assert!(!shown.contains(as_numbers.trim_matches(['[', ']'])));
    assert!(shown.len() < 200, "{shown}");
}

#[test]
fn strict_json() {
    for bad in [
        "{",
        "{} {}",
        "{\"kind\":\"entry\",\"kind\":\"entry\"}",
        "{\"a\":\"\\ud800\"}",
        "{\"a\":01}",
        "{\"a\":1e999}",
        "{'a':1}",
        "nul",
    ] {
        assert_fails(&with_line(4, bad), F::LineJsonInvalid, Some(4));
    }
    let mut not_utf8 = b"{\"kind\":\"".to_vec();
    not_utf8.extend([0xff, b'"', b'}', b'\n']);
    assert_fails(&not_utf8, F::LineJsonInvalid, Some(1));
}

#[test]
fn versions() {
    let (_, e) = standard();
    let v2 = e
        .clone()
        .with_manifest(|m| m["schema"] = json!("classrup.security.audit_evidence/v2"));
    assert_fails(&v2.bytes(), F::EvidenceVersionUnsupported, Some(1));
    // Version is decided before shape.
    assert_fails(
        b"{\"kind\":\"manifest\",\"schema\":\"\"}\n",
        F::EvidenceVersionUnsupported,
        Some(1),
    );
    assert_fails(
        b"{\"kind\":\"manifest\",\"schema\":1}\n",
        F::LineShapeInvalid,
        Some(1),
    );
    assert_fails(
        b"{\"kind\":\"entry\",\"schema\":\"x\"}\n",
        F::LineShapeInvalid,
        Some(1),
    );
    assert_fails(
        &with_line(2, "{\"kind\":\"manifest\",\"schema\":\"x\"}"),
        F::LineShapeInvalid,
        Some(2),
    );
}

#[test]
fn line_kinds() {
    let entry = jcs(&standard().1.body[2]["entry"]);
    for bad in [
        "null",
        "[]",
        "{}",
        "{\"kind\":1}",
        "{\"kind\":\"Entry\"}",
        "{\"kind\":\"entry\"}",
        "{\"kind\":\"entry\",\"entry\":[]}",
        "{\"kind\":\"checkpoint\"}",
        "{\"kind\":\"checkpoint\",\"statement\":1}",
        &format!("{{\"kind\":\"entry\",\"entry\":{entry},\"note\":1}}"),
        &format!("{{\"kind\":\"redacted\",\"entry\":{entry}}}"),
    ] {
        assert_fails(&with_line(4, bad), F::LineShapeInvalid, Some(4));
    }
}

#[test]
fn line_order() {
    let (_, e) = standard();
    let text = text_of(&e);
    let mut lines: Vec<&str> = text.lines().collect();
    let join = |l: &[&str]| (l.join("\n") + "\n").into_bytes();
    assert_fails(&join(&lines[1..]), F::LineOrderInvalid, Some(1));
    assert_fails(&join(&lines[3..]), F::LineOrderInvalid, Some(1));
    let mut twice = lines.clone();
    twice.insert(1, lines[0]);
    assert_fails(&join(&twice), F::LineOrderInvalid, Some(2));
    lines.swap(2, 3);
    assert_fails(&join(&lines), F::LineOrderInvalid, Some(4));
}

/// Applies `edit` to one object and expects the line to be refused, or not.
#[track_caller]
fn assert_shape(e: &Evidence, line: u64, edit: impl Fn(&mut J), valid: bool) {
    let mut e = e.clone();
    let index = usize::try_from(line).unwrap();
    if index == 1 {
        edit(&mut e.manifest);
    } else {
        edit(&mut e.body[index - 2]);
    }
    let failure = verify(&e.bytes()).failure;
    let refused = failure.map(|f| (f.code, f.line)) == Some((F::LineShapeInvalid, Some(line)));
    assert_eq!(refused, !valid, "{failure:?}");
}

const MAX: u64 = 9_007_199_254_740_991;

#[test]
fn manifest_shape() {
    let (_, e) = standard();
    let set = |key: &'static str, value: J, valid: bool| {
        assert_shape(&e, 1, |m| m[key] = value.clone(), valid);
    };
    for key in e.manifest.as_object().unwrap().keys() {
        if key != "schema" {
            assert_shape(
                &e,
                1,
                |m| {
                    m.as_object_mut().unwrap().remove(key);
                },
                false,
            );
        }
        set_null(&e, 1, key);
    }
    set("unknown", json!(1), false);
    set("evidenceId", json!("x".repeat(7)), false);
    set("evidenceId", json!("x".repeat(8)), true);
    set("evidenceId", json!("\u{1f600}".repeat(4)), true);
    set("evidenceId", json!("\u{1f600}".repeat(64)), true);
    set("evidenceId", json!("\u{1f600}".repeat(65)), false);
    set("evidenceId", json!("x".repeat(128)), true);
    set("evidenceId", json!("x".repeat(129)), false);
    set("createdAt", json!("x".repeat(19)), false);
    set("createdAt", json!("x".repeat(20)), true);
    set("createdAt", json!("x".repeat(41)), false);
    set("authorizationRef", json!(""), false);
    set("authorizationRef", json!("x".repeat(129)), false);
    set("source", json!("vault"), true);
    set("source", json!("other"), false);
    set("seqFrom", json!(0), false);
    set("seqTo", json!(MAX + 1), false);
    set("chainHeadSeq", json!(MAX), true);
    set("chainHeadSeq", json!("10"), false);
    set("entryCount", json!(-1), false);
    set("entryCount", json!(1.5), false);
    set("redactedCount", json!(0), true);
    set("headHash", json!("A".repeat(64)), false);
    set("bodyDigest", json!("a".repeat(43)), false);
    set(
        "bodyDigest",
        json!(format!("sha256-{}", "a".repeat(42))),
        false,
    );
    set(
        "bodyDigest",
        json!(format!("sha256-{}=", "a".repeat(42))),
        false,
    );
    set("exporterDid", json!("did:key:z6Mk"), false);
    set("exporterDid", json!("did:web:example.org"), false);
    set("signature", json!("x".repeat(31)), false);
    set("signature", json!("x".repeat(257)), false);
}

#[track_caller]
fn set_null(e: &Evidence, line: u64, key: &str) {
    assert_shape(
        e,
        line,
        |l| {
            let target = match line {
                1 => l,
                2 => &mut l["statement"],
                _ => &mut l["entry"],
            };
            target[key] = J::Null;
        },
        false,
    );
}

#[test]
fn entry_shape() {
    let (_, e) = standard();
    let line = 5; // entry with seq 2, which has a reason
    let set = |key: &'static str, value: J, valid: bool| {
        assert_shape(&e, line, |l| l["entry"][key] = value.clone(), valid);
    };
    for key in [
        "id",
        "seq",
        "occurredAt",
        "recordedAt",
        "actorKey",
        "capability",
        "outcome",
        "coalescedCount",
        "prevHash",
        "entryHash",
    ] {
        set_null(&e, line, key);
        assert_shape(
            &e,
            line,
            |l| {
                l["entry"].as_object_mut().unwrap().remove(key);
            },
            false,
        );
    }
    for key in [
        "resourceType",
        "resourceId",
        "errorCode",
        "reason",
        "tenantId",
        "idempotencyKeyHash",
    ] {
        set_null(&e, line, key);
        set(key, json!(1), false);
        set(key, json!(""), true);
        assert_shape(
            &e,
            line,
            |l| {
                l["entry"].as_object_mut().unwrap().remove(key);
            },
            true,
        );
    }
    for key in ["id", "occurredAt", "recordedAt", "capability"] {
        set(key, json!(""), false);
    }
    for outcome in ["allow", "deny", "error"] {
        set("outcome", json!(outcome), true);
    }
    set("outcome", json!("Allow"), false);
    set("coalescedCount", json!(0), false);
    set("coalescedCount", json!(MAX), true);
    set("coalescedCount", json!(MAX + 1), false);
    set("seq", json!(0), false);
    set("actorKey", json!("ab".repeat(31)), false);
    set("actorKey", json!("AB".repeat(32)), false);
    // The hash does not cover these.
    set("v", json!(1), false);
    set("note", json!("x"), false);
}

#[test]
fn redacted_shape() {
    let (log, _) = standard();
    let mut lines = disclosed(&log);
    lines[1] = redacted_line(&log[1]);
    let e = Evidence::new(lines, &[], None);
    let line = 3;
    for key in ["seq", "prevHash", "entryHash"] {
        set_null(&e, line, key);
        assert_shape(
            &e,
            line,
            |l| {
                l["entry"].as_object_mut().unwrap().remove(key);
            },
            false,
        );
    }
    assert_shape(&e, line, |l| l["entry"]["id"] = json!("x"), false);
}

#[test]
fn checkpoint_shape() {
    let (_, e) = standard();
    let set = |key: &'static str, value: J, valid: bool| {
        assert_shape(&e, 3, |l| l["statement"][key] = value.clone(), valid);
    };
    for key in [
        "schema",
        "id",
        "seqFrom",
        "seqTo",
        "rootHash",
        "publishedAt",
        "signerDid",
        "signature",
    ] {
        assert_shape(
            &e,
            3,
            |l| {
                l["statement"].as_object_mut().unwrap().remove(key);
            },
            false,
        );
        set_null(&e, 2, key);
    }
    set("schema", json!("classrup.security.audit_anchor/v2"), false);
    set("id", json!("x".repeat(7)), false);
    set("id", json!("x".repeat(128)), true);
    set("id", json!("x".repeat(129)), false);
    set("publishedAt", json!("x".repeat(20)), true);
    set("publishedAt", json!("x".repeat(40)), true);
    set("publishedAt", json!("x".repeat(41)), false);
    set("signature", json!("x".repeat(32)), true);
    set("signature", json!("x".repeat(256)), true);
    set("signature", json!("x".repeat(257)), false);
    set("prevAnchorHash", J::Null, false);
    set("signerDid", json!("did:key:zabc"), false);
    set("statementId", json!("checkpoint-0"), false);
    set("unknown", json!(1), false);
    set("purgeBoundary", J::Null, false);
    set("purgeBoundary", json!({}), false);
    let hash = "0".repeat(64);
    set("purgeBoundary", json!({"seq": 1, "entryHash": hash}), true);
    set("purgeBoundary", json!({"seq": 0, "entryHash": hash}), false);
    set(
        "purgeBoundary",
        json!({"seq": 1, "entryHash": hash, "x": 1}),
        false,
    );
}

#[test]
fn the_digest_covers_every_byte_after_the_first_line() {
    let (_, e) = standard();
    let text = text_of(&e);
    let spaced = text.replacen("{\"entry\"", "{ \"entry\"", 1);
    assert_ne!(spaced, text);
    assert_fails(spaced.as_bytes(), F::BodyDigestMismatch, Some(1));
    let mut dropped: Vec<&str> = text.lines().collect();
    dropped.pop();
    assert_fails(
        (dropped.join("\n") + "\n").as_bytes(),
        F::BodyDigestMismatch,
        Some(1),
    );
}

#[test]
fn the_manifest_describes_the_lines() {
    let (_, e) = standard();
    for (key, value) in [
        ("entryCount", json!(9)),
        ("redactedCount", json!(1)),
        ("checkpointCount", json!(1)),
        ("seqFrom", json!(2)),
        ("seqTo", json!(9)),
        ("chainHeadSeq", json!(9)),
        ("headHash", json!("0".repeat(64))),
    ] {
        let bad = e.clone().with_manifest(|m| m[key] = value);
        assert_fails(&bad.bytes(), F::ManifestCountMismatch, Some(1));
    }
    let mut no_records = e.clone();
    no_records.body.truncate(2);
    no_records.seal();
    assert_fails(&no_records.bytes(), F::ManifestCountMismatch, Some(1));
    let manifest_only = jcs(&e.manifest) + "\n";
    assert_fails(manifest_only.as_bytes(), F::BodyDigestMismatch, Some(1));
}

#[test]
fn exporter_rules() {
    let (_, e) = standard();
    let run = |e: &Evidence, exporters: &[u8]| {
        verify_evidence(
            &e.bytes(),
            &trust(&policy(&[pinned(RELAY)], exporters, &[])),
        )
    };
    let code = |r: &Report| r.failure.map(|f| (f.code, f.line));

    assert_eq!(
        code(&run(&e, &[STRANGER])),
        Some((F::ExporterUntrusted, Some(1)))
    );
    assert_eq!(code(&run(&e, &[STRANGER, EXPORTER])), None);

    let unpinned = run(&e, &[]);
    assert!(unpinned.is_verified());
    assert!(unpinned.limitations.contains(&L::ExporterUnpinned));

    let mut forged = e.clone();
    forged.manifest["source"] = json!("vault");
    for exporters in [&[EXPORTER] as &[u8], &[]] {
        assert_eq!(
            code(&run(&forged, exporters)),
            Some((F::ManifestSignatureInvalid, Some(1)))
        );
    }
    // Trust is decided before the signature.
    assert_eq!(
        code(&run(&forged, &[STRANGER])),
        Some((F::ExporterUntrusted, Some(1)))
    );
    // A valid signature, but by another key than the one named.
    let mut other_key = e.clone();
    other_key.manifest["signature"] = json!(signature(&e.manifest, STRANGER));
    assert_eq!(
        code(&run(&other_key, &[EXPORTER])),
        Some((F::ManifestSignatureInvalid, Some(1)))
    );

    let mut unsigned = e.clone();
    let m = unsigned.manifest.as_object_mut().unwrap();
    m.remove("signature");
    m.remove("exporterDid");
    unsigned.exporter = None;
    assert_eq!(
        code(&run(&unsigned, &[EXPORTER])),
        Some((F::ExporterSignatureMissing, Some(1)))
    );
    let r = run(&unsigned, &[]);
    assert!(r.is_verified());
    assert!(r.limitations.contains(&L::ManifestUnsigned));
    assert!(!r.limitations.contains(&L::ExporterUnpinned));
}

/// Whoever holds the file can take the signature off, cut the records after the last checkpoint and
/// restate the length of the log. A pinned exporter exposes that; without one only a limitation tells.
#[test]
fn a_cut_tail_is_caught_only_with_a_pinned_exporter() {
    let log = log(10);
    let cps = [checkpoint(&log, 1, 6, RELAY)];
    let honest = Evidence::new(disclosed(&log), &cps, Some(EXPORTER));
    let r = verify(&honest.bytes());
    assert_eq!(
        r.limitations,
        [L::HistoryRewriteUndetectable, L::ResidualWindow]
    );

    let cut = Evidence::new(disclosed(&log[..6]), &cps, None);
    assert_fails(&cut.bytes(), F::ExporterSignatureMissing, Some(1));
    let no_exporter = trust(&policy(&[pinned(RELAY)], &[], &[]));
    let r = verify_evidence(&cut.bytes(), &no_exporter);
    assert!(r.is_verified());
    assert_eq!(
        r.limitations,
        [L::HistoryRewriteUndetectable, L::ManifestUnsigned]
    );
    let resigned = Evidence::new(disclosed(&log[..6]), &cps, Some(STRANGER));
    assert_fails(&resigned.bytes(), F::ExporterUntrusted, Some(1));
    let r = verify_evidence(&resigned.bytes(), &no_exporter);
    assert!(r.is_verified());
    assert!(r.limitations.contains(&L::ExporterUnpinned));
}
