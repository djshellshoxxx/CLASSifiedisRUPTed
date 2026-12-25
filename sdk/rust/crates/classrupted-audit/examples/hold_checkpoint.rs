//! Keep a checkpoint, and catch the operator of the log rolling it back or rewriting it.
//!
//! The setting is a door-access log of some office, not ClassRupted. The operator holds the
//! signing key, so a signature alone cannot reveal what the operator does. A checkpoint that
//! someone else kept can.
//!
//! Run with `cargo run -p classrupted-audit --example hold_checkpoint`.
#![allow(clippy::print_stdout)]

mod producer;

use classrupted_audit::{verify_evidence, Assurance, FailureCode, TrustPolicy};
use producer::{checkpoint, door_log, evidence, Key, Result};
use serde_json::json;

fn main() -> Result<()> {
    let operator = Key::demo(21);
    let export_desk = Key::demo(22);
    let export = |doors: &[&str]| -> Result<Vec<u8>> {
        let log = door_log(doors)?;
        evidence(&log, &checkpoint(&log, &operator)?, &export_desk)
    };

    // Every evening the tenant fetches the latest checkpoint and stores it. It reveals no entry.
    let evening = door_log(&["lobby", "lab", "archive"])?;
    let kept = checkpoint(&evening, &operator)?.to_string();

    let policy = json!({
        "schema": "classrup.security.audit_trust/v1",
        "checkpointSigners": [{"did": operator.did}],
        "exporters": [export_desk.did],
        "heldCheckpoints": [],
    });
    let without_kept = TrustPolicy::parse(policy.to_string().as_bytes())?;
    let mut with_kept = without_kept.clone();
    with_kept.hold_checkpoints(kept.as_bytes())?;

    // An honest log has grown since.
    let honest = export(&["lobby", "lab", "archive", "lobby"])?;
    let report = verify_evidence(&honest, &with_kept);
    println!("honest log:    {} ({})", report.verdict, report.assurance);
    assert_eq!(report.assurance, Assurance::ExternallyAnchored);
    assert_eq!(report.externally_anchored_through, Some(3));

    // The operator removes or changes the visit to the archive and signs everything again.
    for (what, doors, expected) in [
        (
            "rolled back:  ",
            &["lobby", "lab"] as &[&str],
            FailureCode::RollbackDetected,
        ),
        (
            "rewritten:    ",
            &["lobby", "lab", "lobby", "lobby"],
            FailureCode::HistoryRewritten,
        ),
    ] {
        let file = export(doors)?;
        assert!(
            verify_evidence(&file, &without_kept).is_verified(),
            "the signatures are genuine"
        );
        let failure = verify_evidence(&file, &with_kept)
            .failure
            .ok_or("a rewritten log was accepted")?;
        println!("{what} {failure}");
        assert_eq!(failure.code, expected);
    }
    Ok(())
}
