//! Steps 5 to 7 of the specification: hash chain, checkpoints, signer history, held checkpoints,
//! binding, verdict and limitations.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

mod support;

use classrupted_audit::{
    verify_evidence, verify_legacy, Assurance, FailureCode as F, Limitation as L, Report,
    TrustPolicy, Verdict,
};
use serde_json::{json, Value as J};
use support::*;

fn trust(p: &J) -> TrustPolicy {
    TrustPolicy::parse(p.to_string().as_bytes()).unwrap()
}

fn array(items: &[J]) -> Vec<u8> {
    J::Array(items.to_vec()).to_string().into_bytes()
}

/// Verifies the records and checkpoints as an evidence file and as a bare log. Both must agree on
/// everything but the limitation that names the container.
fn check(records: &[J], checkpoints: &[J], policy: &J) -> Report {
    let policy = trust(policy);
    let e = Evidence::new(disclosed(records), checkpoints, None);
    let from_container = verify_evidence(&e.bytes(), &policy);
    let bare = verify_legacy(&array(records), Some(&array(checkpoints)), &policy).unwrap();
    assert_eq!(bare.failure, from_container.failure);
    assert_eq!(bare.verdict, from_container.verdict);
    assert_eq!(bare.counts, from_container.counts);
    from_container
}

#[track_caller]
fn assert_fails(report: &Report, code: F, seq: u64) {
    let f = report.failure.expect("must fail");
    assert_eq!((f.code, f.line, f.seq), (code, None, Some(seq)));
    assert_eq!(report.verdict, Verdict::Failed);
}

fn relay_policy() -> J {
    policy(&[pinned(RELAY)], &[], &[])
}

#[test]
fn the_reference_implementation_and_this_crate_hash_and_sign_alike() {
    // Values computed with `computeAuditEntryHash` and `computeAuditAnchorSigningBytes`.
    let entry = json!({
        "id": "golden-entry-1", "seq": 1,
        "occurredAt": "2026-01-01T00:00:00.000Z", "recordedAt": "2026-01-01T00:00:01.000Z",
        "actorKey": "ab".repeat(32), "capability": "relay.config.write",
        "resourceType": "config", "resourceId": "caf\u{e9}-\u{1f600}", "outcome": "deny",
        "errorCode": "FORBIDDEN", "coalescedCount": 3, "prevHash": "0".repeat(64),
        "entryHash": "502da29ccf15aeacbea4780029860eaa656839e8e2d60713226deec29144cfab",
    });
    let statement = json!({
        "schema": "classrup.security.audit_anchor/v1", "id": "golden-checkpoint",
        "seqFrom": 1, "seqTo": 1,
        "rootHash": "502da29ccf15aeacbea4780029860eaa656839e8e2d60713226deec29144cfab",
        "publishedAt": "2026-01-02T00:00:00.000Z",
        "signerDid": "did:key:z6Mkon3Necd6NkkyfoGoHxid2znGc59LU3K7mubaRcFbLfLX",
        "signature": "MwD9MfH3eC0fmRR8S1i6-1SAPLtjnz0xRIbAoSI4bDYx6I-DJ87jfjpAOEm3vqydxptg77iCdc2YdrdB15E-Aw",
    });
    assert_eq!(did(RELAY), statement["signerDid"]);
    let r = check(&[entry], &[statement], &relay_policy());
    assert_eq!(r.failure, None);
    assert!(r.is_verified());
}

#[test]
fn chain_rules() {
    let log = log(6);
    let run = |records: &[J]| check(records, &[], &relay_policy());

    let mut gap = log.clone();
    gap.remove(2);
    assert_fails(&run(&gap), F::SequenceGap, 4);

    let mut repeated = log.clone();
    repeated.insert(3, log[2].clone());
    assert_fails(&run(&repeated), F::DuplicateOrOutOfOrderSeq, 3);

    let mut swapped = log.clone();
    swapped.swap(4, 5);
    assert_fails(&run(&swapped), F::SequenceGap, 6);

    let mut backwards = log.clone();
    backwards.push(log[0].clone());
    assert_fails(&run(&backwards), F::DuplicateOrOutOfOrderSeq, 1);

    let mut unlinked = log.clone();
    unlinked[3]["prevHash"] = json!("1".repeat(64));
    rehash(&mut unlinked[3]);
    assert_fails(&run(&unlinked), F::PrevHashMismatch, 4);

    let mut changed = log.clone();
    changed[3]["outcome"] = json!("deny");
    assert_fails(&run(&changed), F::EntryHashMismatch, 4);

    // The order of the checks: seq, then link, then content.
    let mut both = changed.clone();
    both[3]["prevHash"] = json!("1".repeat(64));
    assert_fails(&run(&both), F::PrevHashMismatch, 4);

    let mut no_genesis = vec![log[0].clone()];
    no_genesis[0]["prevHash"] = json!("1".repeat(64));
    rehash(&mut no_genesis[0]);
    assert_fails(&run(&no_genesis), F::PrevHashMismatch, 1);

    // Nothing is known about what precedes a first record that is not number 1.
    let tail = run(&log[2..]);
    assert_eq!(tail.failure, None);
    assert!(tail.limitations.contains(&L::StartsAfterGenesis));
}

#[test]
fn every_entry_member_is_covered_by_its_hash() {
    for (key, value) in [
        ("id", json!("other")),
        ("occurredAt", json!("other")),
        ("recordedAt", json!("other")),
        ("actorKey", json!("cd".repeat(32))),
        ("capability", json!("other")),
        ("resourceType", json!("")),
        ("resourceId", json!("")),
        ("outcome", json!("error")),
        ("errorCode", json!("")),
        ("reason", json!("")),
        ("tenantId", json!("")),
        ("idempotencyKeyHash", json!("")),
        ("coalescedCount", json!(2)),
    ] {
        let mut records = log(3);
        records[1][key] = value;
        assert_fails(
            &check(&records, &[], &relay_policy()),
            F::EntryHashMismatch,
            2,
        );
    }
}

#[test]
fn checkpoint_list_rules() {
    let log = log(10);
    let a = checkpoint(&log, 1, 4, RELAY);
    let b = checkpoint(&log, 5, 8, RELAY);
    let run = |cps: &[J]| check(&log, cps, &relay_policy());
    let edit = |c: &J, f: &dyn Fn(&mut J)| edited(c.clone(), RELAY, f);
    let bad_hash = json!("f".repeat(64));

    assert!(run(&[a.clone(), b.clone()]).is_verified());

    let reversed = edit(&a, &|c| c["seqFrom"] = json!(5));
    assert_fails(&run(&[reversed]), F::InvalidAnchorRange, 4);

    let genesis_with_prev = edit(&a, &|c| c["prevAnchorHash"] = bad_hash.clone());
    assert_fails(&run(&[genesis_with_prev]), F::AnchorChainMismatch, 4);
    let later_without_prev = edit(&b, &|c| {
        c.as_object_mut().unwrap().remove("prevAnchorHash");
    });
    assert_fails(
        &run(std::slice::from_ref(&later_without_prev)),
        F::AnchorChainMismatch,
        8,
    );
    assert_fails(
        &run(&[a.clone(), later_without_prev]),
        F::AnchorChainMismatch,
        8,
    );
    assert_fails(&run(std::slice::from_ref(&b)), F::AnchorPrefixMissing, 8);
    // One record too late is too late; starting at the first record is not.
    assert_fails(
        &check(&log[3..], std::slice::from_ref(&b), &relay_policy()),
        F::AnchorPrefixMissing,
        8,
    );
    assert!(check(&log[4..], std::slice::from_ref(&b), &relay_policy()).is_verified());

    let same_end = edit(&b, &|c| {
        c["seqFrom"] = json!(3);
        c["seqTo"] = json!(4);
    });
    assert_fails(&run(&[a.clone(), same_end]), F::AnchorDuplicate, 4);
    for from in [4, 6] {
        let gap = edit(&b, &|c| c["seqFrom"] = json!(from));
        assert_fails(&run(&[a.clone(), gap]), F::AnchorSequenceGap, 8);
    }
    let unlinked = edit(&b, &|c| c["prevAnchorHash"] = bad_hash.clone());
    assert_fails(&run(&[a.clone(), unlinked]), F::AnchorChainMismatch, 8);

    let mut unsigned = a.clone();
    unsigned["publishedAt"] = json!("2026-01-05T00:00:00.000Z");
    assert_fails(&run(&[unsigned]), F::AnchorSignatureInvalid, 4);
    let mut placeholder = a.clone();
    placeholder["signature"] = json!("unsigned-local-anchor-placeholder");
    assert_fails(&run(&[placeholder]), F::AnchorSignatureInvalid, 4);

    let beyond = edit(&b, &|c| c["seqTo"] = json!(11));
    assert_fails(&run(&[a.clone(), beyond]), F::TailTruncatedBeforeAnchor, 11);
    let wrong_root = edit(&b, &|c| c["rootHash"] = bad_hash.clone());
    assert_fails(&run(&[a.clone(), wrong_root]), F::AnchorRootMismatch, 8);
}

#[test]
fn an_unpinned_policy_still_checks_signatures() {
    let log = log(4);
    let mut c = checkpoint(&log, 1, 4, RELAY);
    let none = policy(&[], &[], &[]);
    let r = check(&log, std::slice::from_ref(&c), &none);
    assert_eq!(r.verdict, Verdict::ConsistentOnly);
    assert_eq!(r.assurance, Assurance::SelfConsistent);
    assert_eq!(
        r.limitations,
        [
            L::CheckpointSignerUnpinned,
            L::HistoryRewriteUndetectable,
            L::ManifestUnsigned
        ]
    );
    c["id"] = json!("checkpoint-x");
    assert_fails(&check(&log, &[c], &none), F::AnchorSignatureInvalid, 4);
}

#[test]
fn checkpoints_are_judged_in_the_order_given() {
    let log = log(10);
    let cps = [checkpoint(&log, 5, 8, RELAY), checkpoint(&log, 1, 4, RELAY)];
    let p = trust(&relay_policy());
    let e = Evidence::new(disclosed(&log), &cps, None);
    assert_fails(&verify_evidence(&e.bytes(), &p), F::AnchorPrefixMissing, 8);
    let bare = verify_legacy(&array(&log), Some(&array(&cps)), &p).unwrap();
    assert_fails(&bare, F::AnchorPrefixMissing, 8);
}

#[test]
fn checkpoints_around_the_start_of_a_partial_log() {
    let log = log(10);
    let cps = [
        checkpoint(&log, 1, 2, RELAY),
        checkpoint(&log, 3, 5, RELAY),
        checkpoint(&log, 6, 10, RELAY),
    ];
    let bad = |i: usize| {
        let mut all = cps.to_vec();
        all[i] = edited(all[i].clone(), RELAY, |c| {
            c["rootHash"] = json!("f".repeat(64));
        });
        if let Some(next) = all.get_mut(i + 1) {
            *next = edited(next.clone(), RELAY, |c| {
                c["prevAnchorHash"] = json!("f".repeat(64));
            });
        }
        all
    };
    let records = &log[5..]; // 6..=10
    assert!(check(records, &cps, &relay_policy()).is_verified());
    // 5 is one below the range: the first record's `prevHash` is the hash to compare with.
    assert_fails(
        &check(records, &bad(1), &relay_policy()),
        F::AnchorRootMismatch,
        5,
    );
    // 2 is out of sight.
    assert_eq!(check(records, &bad(0), &relay_policy()).failure, None);

    // A checkpoint that ends one below the range was compared, but not with a record in range.
    let r = check(records, &cps[..2], &relay_policy());
    assert_eq!(r.verdict, Verdict::ConsistentOnly);
    assert_eq!(r.counts.unwrap().residual, 5);
}

#[test]
fn purge_boundaries() {
    let log = log(10);
    let run = |records: &[J], from: u64, seq: u64, hash: &str| {
        let c = edited(checkpoint(&log, from, 8, RELAY), RELAY, |c| {
            c["purgeBoundary"] = json!({"seq": seq, "entryHash": hash});
        });
        check(records, &[c], &relay_policy())
    };
    let bad = "f".repeat(64);
    // In range, below the covered range, one below the records, out of sight.
    assert!(run(&log, 1, 3, &root(&log, 3)).is_verified());
    assert!(run(&log[4..], 3, 5, &root(&log, 5)).is_verified());
    assert!(run(&log[4..], 3, 4, &root(&log, 4)).is_verified());
    assert!(run(&log[4..], 3, 2, &bad).is_verified());
    assert_fails(&run(&log, 1, 3, &bad), F::PurgeBoundaryInvalid, 8);
    assert_fails(&run(&log[4..], 3, 4, &bad), F::PurgeBoundaryInvalid, 8);
    for seq in [8, 9] {
        let r = run(&log, 1, seq, &root(&log, seq));
        assert_fails(&r, F::PurgeBoundaryInvalid, 8);
    }
    // The boundary is part of what is signed.
    let mut unsigned = checkpoint(&log, 1, 8, RELAY);
    unsigned["purgeBoundary"] = json!({"seq": 3, "entryHash": root(&log, 3)});
    assert_fails(
        &check(&log, &[unsigned], &relay_policy()),
        F::AnchorSignatureInvalid,
        8,
    );
}

fn dated(c: J, key: u8, published_at: &str) -> J {
    edited(c, key, |c| c["publishedAt"] = json!(published_at))
}

#[test]
fn signer_activity() {
    let log = log(4);
    let run = |signer: J, published_at: &str| {
        let c = dated(checkpoint(&log, 1, 4, RELAY), RELAY, published_at);
        check(&log, &[c], &policy(&[signer], &[], &[]))
            .failure
            .map(|f| f.code)
    };
    let with = |key: &str, value: J| {
        let mut s = pinned(RELAY);
        s[key] = value;
        s
    };
    let from = with("activeFrom", json!("2026-01-10T00:00:00Z"));
    let until = with("retiredAt", json!("2026-01-10T00:00:00Z"));

    assert_eq!(run(from.clone(), "2026-01-10T00:00:00.000Z"), None);
    assert_eq!(
        run(from.clone(), "2026-01-09T23:59:59.999Z"),
        Some(F::AnchorSignerNotActive)
    );
    assert_eq!(run(until.clone(), "2026-01-17T00:00:00.000Z"), None);
    assert_eq!(
        run(until.clone(), "2026-01-17T00:00:00.001Z"),
        Some(F::AnchorSignerRetired)
    );
    for signer in [from, until] {
        assert_eq!(
            run(signer, "2026-01-09T00:00:00+00:00"),
            Some(F::AnchorTimeInvalid)
        );
    }
    // The time is only judged where a rule needs it.
    assert_eq!(run(pinned(RELAY), "2026-01-09T00:00:00+00:00"), None);
    assert_eq!(
        run(pinned(STRANGER), "2026-01-09T00:00:00Z"),
        Some(F::AnchorSignerUntrusted)
    );
}

#[test]
fn an_untrusted_signer_is_reported_before_its_signature() {
    let log = log(4);
    let mut c = checkpoint(&log, 1, 4, STRANGER);
    c["id"] = json!("checkpoint-x");
    assert_fails(
        &check(&log, &[c], &relay_policy()),
        F::AnchorSignerUntrusted,
        4,
    );
}

#[test]
fn rotation() {
    let log = log(9);
    let history = [pinned(RELAY), pinned(RELAY_2)];
    let run = |signed: [(u8, &str); 3]| {
        let cps: Vec<J> = [(1, 3), (4, 6), (7, 9)]
            .into_iter()
            .zip(signed)
            .map(|((from, to), (key, at))| dated(checkpoint(&log, from, to, key), key, at))
            .collect();
        check(&log, &cps, &policy(&history, &[], &[]))
    };
    let (d1, d2, d3) = (
        "2026-01-01T00:00:00Z",
        "2026-01-02T00:00:00Z",
        "2026-01-03T00:00:00Z",
    );
    let not_a_time = "not a time, but 27 long....";

    let r = run([(RELAY, d1), (RELAY, d2), (RELAY_2, d3)]);
    assert!(r.is_verified());
    let mut both = [did(RELAY), did(RELAY_2)];
    both.sort();
    assert_eq!(r.checkpoint_signers, both);

    // Back to the older key: allowed only if dated no earlier than the newer key's checkpoint.
    assert_fails(
        &run([(RELAY, d1), (RELAY_2, d3), (RELAY, d2)]),
        F::AnchorSignerRegressed,
        9,
    );
    assert!(run([(RELAY, d1), (RELAY_2, d2), (RELAY, d2)]).is_verified());
    // A newer key may be dated before the older one's checkpoint.
    assert!(run([(RELAY, d2), (RELAY_2, d1), (RELAY_2, d1)]).is_verified());

    assert_fails(
        &run([(RELAY, d1), (RELAY_2, not_a_time), (RELAY_2, d3)]),
        F::AnchorTimeInvalid,
        6,
    );
    // The previous time was never needed until the comparison; then an unknown order is a failure.
    assert_fails(
        &run([(RELAY_2, not_a_time), (RELAY, d2), (RELAY, d3)]),
        F::AnchorTimeInvalid,
        6,
    );
    assert!(run([(RELAY, not_a_time), (RELAY_2, d2), (RELAY_2, not_a_time)]).is_verified());
}

#[test]
fn a_revoked_key_counts_only_for_checkpoints_already_held() {
    let log = log(4);
    let c = checkpoint(&log, 1, 4, RELAY);
    let mut revoked = pinned(RELAY);
    revoked["revoked"] = json!(true);
    let run = |held: &[J]| {
        check(
            &log,
            std::slice::from_ref(&c),
            &policy(&[revoked.clone()], &[], held),
        )
    };

    assert_fails(&run(&[]), F::AnchorSignerRevoked, 4);
    assert_eq!(
        run(std::slice::from_ref(&c)).assurance,
        Assurance::ExternallyAnchored
    );
    let similar = edited(c.clone(), RELAY, |c| c["id"] = json!("checkpoint-other"));
    assert_fails(&run(&[similar]), F::AnchorSignerRevoked, 4);
}

#[test]
fn held_checkpoints() {
    let log = log(10);
    let cps = [checkpoint(&log, 1, 10, RELAY)];
    let held = |to: u64| checkpoint(&log, 1, to, RELAY);
    let run =
        |records: &[J], held: &[J]| check(records, &cps, &policy(&[pinned(RELAY)], &[], held));

    let r = run(&log, &[held(7), held(3)]);
    assert_eq!(r.assurance, Assurance::ExternallyAnchored);
    assert_eq!(r.externally_anchored_through, Some(7));
    assert!(!r.limitations.contains(&L::HistoryRewriteUndetectable));

    let rewritten = edited(held(7), RELAY, |c| c["rootHash"] = json!("f".repeat(64)));
    assert_fails(
        &run(&log, &[held(3), rewritten.clone()]),
        F::HistoryRewritten,
        7,
    );
    // The first in the order of the policy decides.
    let mut forged = held(8);
    forged["id"] = json!("checkpoint-x");
    assert_fails(
        &run(&log, &[forged.clone(), rewritten.clone()]),
        F::HeldCheckpointInvalid,
        8,
    );
    assert_fails(&run(&log, &[rewritten, forged]), F::HistoryRewritten, 7);
    assert_fails(
        &run(&log, &[checkpoint(&log, 1, 7, STRANGER)]),
        F::HeldCheckpointInvalid,
        7,
    );
    let ahead = edited(held(10), RELAY, |c| c["seqTo"] = json!(11));
    assert_fails(&run(&log, &[ahead]), F::RollbackDetected, 11);

    // 4 is one below 5..=10, 3 is not comparable.
    let r = run(&log[4..], &[held(3)]);
    assert!(r.limitations.contains(&L::HeldCheckpointOutOfRange));
    assert_eq!(r.externally_anchored_through, None);
    assert_eq!(r.assurance, Assurance::SignedCheckpoints);
    let r = run(&log[4..], &[held(4)]);
    assert!(!r.limitations.contains(&L::HeldCheckpointOutOfRange));
    assert_eq!(r.externally_anchored_through, None);
    assert_eq!(r.assurance, Assurance::SignedCheckpoints);
    let rewritten = edited(held(4), RELAY, |c| c["rootHash"] = json!("f".repeat(64)));
    assert_fails(&run(&log[4..], &[rewritten]), F::HistoryRewritten, 4);
}

#[test]
fn a_rewritten_and_resigned_history_is_caught_only_by_a_held_checkpoint() {
    let honest = log(6);
    let kept = checkpoint(&honest, 1, 6, RELAY);
    let mut forged = Vec::new();
    let mut prev = "0".repeat(64);
    for seq in 1..=6 {
        let mut e = entry(seq, &prev);
        e["outcome"] = json!("deny");
        rehash(&mut e);
        prev = text(&e, "entryHash");
        forged.push(e);
    }
    let cps = [checkpoint(&forged, 1, 6, RELAY)];
    let r = check(&forged, &cps, &relay_policy());
    assert!(r.is_verified());
    assert!(r.limitations.contains(&L::HistoryRewriteUndetectable));
    let held = policy(&[pinned(RELAY)], &[], &[kept]);
    assert_fails(&check(&forged, &cps, &held), F::HistoryRewritten, 6);
}

#[test]
fn a_held_checkpoint_beyond_a_partial_file_is_not_a_rollback() {
    let log = log(10);
    let held = policy(&[pinned(RELAY)], &[], &[checkpoint(&log, 1, 9, RELAY)]);
    let e = Evidence::new(
        disclosed(&log[..6]),
        &[checkpoint(&log, 1, 5, RELAY)],
        Some(EXPORTER),
    );
    let run = |head: u64| {
        let e = e.clone().with_manifest(|m| m["chainHeadSeq"] = json!(head));
        verify_evidence(&e.bytes(), &trust(&held))
    };
    let r = run(10);
    assert!(r.limitations.contains(&L::HeldCheckpointOutOfRange));
    assert!(r.limitations.contains(&L::PartialRange));
    assert!(!run(9).limitations.is_empty());
    assert_fails(&run(8), F::RollbackDetected, 9);
}

#[test]
fn an_unproven_log_length_does_not_excuse_a_held_checkpoint() {
    let log = log(10);
    let held = trust(&policy(
        &[pinned(RELAY)],
        &[],
        &[checkpoint(&log, 1, 9, RELAY)],
    ));
    for exporter in [None, Some(EXPORTER)] {
        let e = Evidence::new(
            disclosed(&log[..5]),
            &[checkpoint(&log, 1, 5, RELAY)],
            exporter,
        )
        .with_manifest(|m| m["chainHeadSeq"] = json!(10));
        let r = verify_evidence(&e.bytes(), &held);
        assert_eq!(r.verdict, Verdict::ConsistentOnly);
        assert_eq!(r.assurance, Assurance::SelfConsistent);
        assert!(r.limitations.contains(&L::RollbackUnresolved));
    }
}

#[test]
fn a_held_checkpoint_anchors_only_down_to_the_nearest_redaction() {
    let log = log(10);
    let run = |redacted: usize, held: &[u64]| {
        let mut lines = disclosed(&log);
        lines[redacted - 1] = redacted_line(&log[redacted - 1]);
        let e = Evidence::new(lines, &[checkpoint(&log, 1, 10, RELAY)], Some(EXPORTER));
        let held: Vec<J> = held
            .iter()
            .map(|to| checkpoint(&log, 1, *to, RELAY))
            .collect();
        let r = verify_evidence(
            &e.bytes(),
            &trust(&policy(&[pinned(RELAY)], &[EXPORTER], &held)),
        );
        assert_eq!(
            r.assurance == Assurance::ExternallyAnchored,
            r.externally_anchored_through.is_some()
        );
        assert_eq!(
            r.limitations.contains(&L::HistoryRewriteUndetectable),
            r.externally_anchored_through.is_none()
        );
        r.externally_anchored_through
    };
    assert_eq!(run(5, &[8]), None);
    assert_eq!(run(5, &[3, 8]), Some(3));
    assert_eq!(run(5, &[4, 8]), Some(8));
    assert_eq!(run(5, &[5]), None);
    assert_eq!(run(1, &[8]), Some(8));
    assert_eq!(run(9, &[8]), Some(8));
}

#[test]
fn a_purge_boundary_never_moves_back_or_changes() {
    let log = log(10);
    let run = |first: (u64, usize), second: (u64, usize)| {
        let with = |from, to, (seq, hash): (u64, usize)| {
            edited(checkpoint(&log, from, to, RELAY), RELAY, |c| {
                c["purgeBoundary"] =
                    json!({"seq": seq, "entryHash": text(&log[hash - 1], "entryHash")});
            })
        };
        check(
            &log[6..],
            &[with(1, 5, first), with(6, 10, second)],
            &relay_policy(),
        )
    };
    assert!(run((3, 3), (3, 3)).is_verified());
    assert!(run((3, 3), (4, 4)).is_verified());
    assert_fails(&run((3, 3), (2, 2)), F::PurgeBoundaryInvalid, 10);
    assert_fails(&run((3, 3), (3, 2)), F::PurgeBoundaryInvalid, 10);
}

/// (bound by checkpoint, by exporter only, unbound, residual)
fn binding(r: &Report) -> (u64, u64, u64, u64) {
    let c = r.counts.expect("must not fail");
    assert_eq!(
        c.bound_by_checkpoint + c.bound_by_exporter_only + c.unbound + c.residual,
        c.disclosed + c.redacted
    );
    (
        c.bound_by_checkpoint,
        c.bound_by_exporter_only,
        c.unbound,
        c.residual,
    )
}

#[test]
fn redaction_and_binding() {
    let log = log(10);
    let run = |redacted: &[usize], cps: &[(u64, u64)], exporter: Option<u8>| {
        let mut lines = disclosed(&log);
        for seq in redacted {
            lines[seq - 1] = redacted_line(&log[seq - 1]);
        }
        let cps: Vec<J> = cps
            .iter()
            .map(|(from, to)| checkpoint(&log, *from, *to, RELAY))
            .collect();
        let e = Evidence::new(lines, &cps, exporter);
        let exporters: &[u8] = if exporter.is_some() { &[EXPORTER] } else { &[] };
        let p = policy(&[pinned(RELAY)], exporters, &[]);
        verify_evidence(&e.bytes(), &trust(&p))
    };

    // A redacted record directly under a checkpoint is bound; the ones before it are not.
    let r = run(&[8], &[(1, 8)], None);
    assert_eq!(binding(&r), (1, 0, 7, 2));
    assert_eq!(r.verdict, Verdict::ConsistentOnly);
    assert_eq!(
        r.limitations,
        [
            L::HistoryRewriteUndetectable,
            L::ManifestUnsigned,
            L::RedactedContentUnverified,
            L::RedactionBreaksCheckpointBinding,
            L::ResidualWindow
        ]
    );
    let r = run(&[8], &[(1, 8)], Some(EXPORTER));
    assert_eq!(binding(&r), (1, 7, 0, 2));
    assert_eq!(r.verdict, Verdict::Verified);
    assert!(r.limitations.contains(&L::RedactionBreaksCheckpointBinding));

    // A checkpoint between the records and the redaction binds them again.
    assert_eq!(binding(&run(&[8], &[(1, 4), (5, 10)], None)), (7, 0, 3, 0));
    let r = run(&[5], &[(1, 4), (5, 10)], None);
    assert_eq!(binding(&r), (10, 0, 0, 0));
    assert!(r.is_verified());
    assert!(!r.limitations.contains(&L::RedactionBreaksCheckpointBinding));

    // The first record needs nothing before it.
    assert_eq!(binding(&run(&[1], &[(1, 10)], None)), (10, 0, 0, 0));

    // Without a checkpoint every record is residual, whoever signed the file.
    let r = run(&[3], &[], Some(EXPORTER));
    assert_eq!(binding(&r), (0, 0, 0, 10));
    assert_eq!(r.verdict, Verdict::ConsistentOnly);
    assert!(r.limitations.contains(&L::NoCheckpoints));
    assert!(!r.limitations.contains(&L::RedactionBreaksCheckpointBinding));
}

#[test]
fn an_unpinned_exporter_does_not_vouch_for_records() {
    let log = log(4);
    let mut lines = disclosed(&log);
    lines[3] = redacted_line(&log[3]);
    let e = Evidence::new(lines, &[checkpoint(&log, 1, 4, RELAY)], Some(EXPORTER));
    let r = verify_evidence(&e.bytes(), &trust(&relay_policy()));
    assert_eq!(binding(&r), (1, 0, 3, 0));
    assert_eq!(r.verdict, Verdict::ConsistentOnly);
}

#[test]
fn a_redacted_record_still_links() {
    let log = log(4);
    let mut lines = disclosed(&log);
    lines[1] = redacted_line(&log[1]);
    lines[1]["entry"]["prevHash"] = json!("1".repeat(64));
    let e = Evidence::new(lines, &[], None);
    let r = verify_evidence(&e.bytes(), &trust(&relay_policy()));
    assert_fails(&r, F::PrevHashMismatch, 2);
}

#[test]
fn the_empty_policy_never_verifies() {
    let (_, e) = standard();
    let r = verify_evidence(&e.bytes(), &TrustPolicy::empty());
    assert_eq!(r.verdict, Verdict::ConsistentOnly);
    assert!(!r.is_verified());
    let (log, _) = standard();
    let mut p = TrustPolicy::empty();
    p.hold_checkpoints(checkpoint(&log, 1, 4, RELAY).to_string().as_bytes())
        .unwrap();
    let r = verify_evidence(&e.bytes(), &p);
    assert_eq!(r.verdict, Verdict::ConsistentOnly);
    assert_eq!(r.assurance, Assurance::SelfConsistent);
    assert_eq!(r.externally_anchored_through, Some(4));
}
