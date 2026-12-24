//! Pin a key, then verify an evidence file against it.
//!
//! The setting is a door-access log of some office, not ClassRupted. The auditor got the public
//! keys of the building's log service on paper, long before the file.
//!
//! Run with `cargo run -p classrupted-audit --example pin_key_and_verify`.
#![allow(clippy::print_stdout)]

mod producer;

use classrupted_audit::{verify_evidence, FailureCode, TrustPolicy, Verdict};
use producer::{checkpoint, door_log, evidence, Key, Result};
use serde_json::json;

fn main() -> Result<()> {
    // ---- the building ----
    let log_service = Key::demo(21);
    let export_desk = Key::demo(22);
    let log = door_log(&["lobby", "lab", "archive"])?;
    let file = evidence(&log, &checkpoint(&log, &log_service)?, &export_desk)?;

    // ---- the auditor ----
    let policy = json!({
        "schema": "classrup.security.audit_trust/v1",
        "checkpointSigners": [{"did": log_service.did}],
        "exporters": [export_desk.did],
        "heldCheckpoints": [],
    });
    let policy = TrustPolicy::parse(policy.to_string().as_bytes())?;

    let report = verify_evidence(&file, &policy);
    println!("genuine file:  {} ({})", report.verdict, report.assurance);
    println!("{}", report.to_canonical_json()?);
    assert_eq!(report.verdict, Verdict::Verified);

    // Without pinned keys the same file proves nothing about its origin.
    let report = verify_evidence(&file, &TrustPolicy::empty());
    println!("nothing pinned: {} ({})", report.verdict, report.assurance);
    assert_eq!(report.verdict, Verdict::ConsistentOnly);

    // A file made with other keys, however consistent, is refused.
    let intruder = Key::demo(66);
    let forged_log = door_log(&["lobby"])?;
    let forged = evidence(&forged_log, &checkpoint(&forged_log, &intruder)?, &intruder)?;
    let failure = verify_evidence(&forged, &policy)
        .failure
        .ok_or("a forged file was accepted")?;
    println!("forged file:   {failure}");
    assert_eq!(failure.code, FailureCode::ExporterUntrusted);
    Ok(())
}
