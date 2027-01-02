//! The `cr-verify` binary: exit statuses, output shapes, and what must never be printed.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

#[path = "../../classrupted-audit/tests/support/mod.rs"]
mod support;

use classrupted_audit::{verify_evidence, verify_legacy, TrustPolicy};
use serde_json::{json, Value as J};
use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use support::*;

/// A directory that is removed at the end of the test.
struct Dir(PathBuf);

impl Dir {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("cr-verify-test-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn file(&self, name: &str, content: impl AsRef<[u8]>) -> String {
        let path = self.0.join(name);
        std::fs::write(&path, content).unwrap();
        path.to_str().unwrap().to_owned()
    }
}

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn command(args: &[&str]) -> Command {
    let mut c = Command::new(env!("CARGO_BIN_EXE_cr-verify"));
    // The result must not depend on the environment.
    c.args(args).env_clear();
    c
}

struct Run {
    code: Option<i32>,
    out: String,
    err: String,
}

fn finished(o: Output) -> Run {
    let run = Run {
        code: o.status.code(),
        out: String::from_utf8(o.stdout).unwrap(),
        err: String::from_utf8(o.stderr).unwrap(),
    };
    for text in [&run.out, &run.err] {
        for content in [SECRET_CONTENT, "relay.config.write", "entry-1", "abababab"] {
            assert!(!text.contains(content), "leaked {content}: {text}");
        }
        assert!(
            text.chars().all(|c| c == '\n' || (' '..='~').contains(&c)),
            "unescaped: {text:?}"
        );
    }
    run
}

fn cr(args: &[&str]) -> Run {
    finished(command(args).stdin(Stdio::null()).output().unwrap())
}

fn cr_stdin(args: &[&str], input: &[u8]) -> Run {
    let mut child = command(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    // The child may refuse its input before reading all of it.
    let _ = stdin.write_all(input);
    drop(stdin);
    finished(child.wait_with_output().unwrap())
}

#[track_caller]
fn assert_usage(run: &Run, message: &str) {
    assert_eq!(run.code, Some(2), "{}{}", run.out, run.err);
    assert_eq!(run.out, "", "nothing that looks like a verdict");
    assert!(run.err.starts_with("error: "), "{}", run.err);
    assert!(run.err.contains(message), "{}", run.err);
}

fn trust() -> String {
    policy(&[pinned(RELAY)], &[EXPORTER], &[]).to_string()
}

#[test]
fn exit_codes_and_verdicts() {
    let d = Dir::new();
    let (_, mut e) = standard();
    let good = d.file("good", e.bytes());
    let trust = d.file("trust", trust());

    let r = cr(&["evidence", &good, "--trust", &trust]);
    assert_eq!(r.code, Some(0), "{}", r.err);
    assert!(r.out.starts_with("VERIFIED\n"), "{}", r.out);
    assert!(r.out.contains("signed_checkpoints"), "{}", r.out);
    assert!(r.out.contains("NOT guaranteed"), "{}", r.out);
    assert!(r.out.contains("sign it again"), "{}", r.out);
    assert!(r.out.contains(&did(RELAY)), "{}", r.out);
    assert_eq!(r.err, "");

    let r = cr(&["evidence", &good]);
    assert_eq!(r.code, Some(3));
    assert!(r.out.starts_with("NOT VERIFIED"), "{}", r.out);
    assert!(r.out.contains("consistent_only"), "{}", r.out);
    assert!(r.out.contains("Anyone who can write"), "{}", r.out);

    e.body[4]["entry"]["outcome"] = json!("deny");
    e.reseal_digest();
    let bad = d.file("bad", e.bytes());
    let r = cr(&["evidence", &bad, "--trust", &trust]);
    assert_eq!(r.code, Some(1));
    assert!(r.out.starts_with("FAILED"), "{}", r.out);
    assert!(r.out.contains("entry_hash_mismatch at seq 3"), "{}", r.out);
    assert!(!r.out.contains(&did(RELAY)), "{}", r.out);

    let r = cr(&["evidence", &d.file("empty", "")]);
    assert_eq!(r.code, Some(1));
    assert!(r.out.contains("evidence_empty"), "{}", r.out);
}

#[test]
fn json_output_is_the_library_report() {
    let d = Dir::new();
    let (log, e) = standard();
    let policy = TrustPolicy::parse(trust().as_bytes()).unwrap();
    let trust = d.file("trust", trust());

    let expected = verify_evidence(&e.bytes(), &policy);
    let file = d.file("e", e.bytes());
    let r = cr(&["evidence", "--json", &file, "--trust", &trust]);
    assert_eq!(r.code, Some(0));
    assert_eq!(r.out, expected.to_canonical_json().unwrap() + "\n");
    let same = cr_stdin(&["evidence", "-", "--json", "--trust", &trust], &e.bytes());
    assert_eq!((same.code, same.out), (Some(0), r.out));

    let entries = json!(log).to_string();
    let checkpoints = json!([checkpoint(&log, 1, 10, RELAY)]).to_string();
    let expected =
        verify_legacy(entries.as_bytes(), Some(checkpoints.as_bytes()), &policy).unwrap();
    let (entries, checkpoints) = (d.file("l", entries), d.file("c", checkpoints));
    let r = cr(&[
        "log",
        "--entries",
        &entries,
        "--checkpoints",
        &checkpoints,
        "--trust",
        &trust,
        "--json",
    ]);
    assert_eq!(r.code, Some(0));
    assert_eq!(r.out, expected.to_canonical_json().unwrap() + "\n");

    let r = cr_stdin(&["evidence", "-", "--json"], b"x\n");
    assert_eq!(r.code, Some(1));
    let v: J = serde_json::from_str(&r.out).unwrap();
    assert_eq!(v["failure"]["code"], "line_json_invalid");
}

#[test]
fn bare_logs() {
    let d = Dir::new();
    let (log, _) = standard();
    let entries = d.file("l", json!(log).to_string());
    let r = cr(&["log", "--entries", &entries]);
    assert_eq!(r.code, Some(3));
    assert!(r.out.contains("no checkpoint"), "{}", r.out);

    assert_usage(&cr(&["log"]), "--entries");
    assert_usage(
        &cr(&["log", "--entries", &d.file("x", "[{}]")]),
        "position 1",
    );
    let r = cr(&["log", "--entries", &entries, "--checkpoints", &entries]);
    assert_usage(&r, "checkpoint");
}

#[test]
fn held_checkpoints() {
    let d = Dir::new();
    let (log, e) = standard();
    let good = d.file("good", e.bytes());
    let trust = d.file("trust", trust());
    let run = |held: &[&str]| {
        let mut args = vec!["evidence", &good, "--trust", &trust];
        for h in held {
            args.extend(["--held", h]);
        }
        cr(&args)
    };
    let one = d.file("one", checkpoint(&log, 1, 4, RELAY).to_string());
    let list = d.file("list", json!([checkpoint(&log, 1, 7, RELAY)]).to_string());

    let r = run(&[&one, &list]);
    assert_eq!(r.code, Some(0));
    assert!(r.out.contains("externally_anchored"), "{}", r.out);
    assert!(r.out.contains("seq 7"), "{}", r.out);

    assert!(r.out.contains("records up to seq 7 have not"), "{}", r.out);
    assert!(r.out.contains("records after seq 7"), "{}", r.out);
    let last = d.file("last", checkpoint(&log, 1, 10, RELAY).to_string());
    let r = run(&[&last]);
    assert_eq!(r.code, Some(0));
    assert!(!r.out.contains("records after seq"), "{}", r.out);

    let newer = edited(checkpoint(&log, 1, 10, RELAY), RELAY, |c| {
        c["seqTo"] = json!(11);
    });
    let r = run(&[&one, &d.file("newer", newer.to_string())]);
    assert_eq!(r.code, Some(1));
    assert!(r.out.contains("rollback_detected at seq 11"), "{}", r.out);

    assert_usage(&run(&[&d.file("bad", "{}")]), "policy_invalid");

    // Overstating the length of the log hides nothing: no signature with an exporter pinned fails,
    // and without a pinned exporter the rollback stays open.
    let mut cut = Evidence::new(disclosed(&log[..6]), &[checkpoint(&log, 1, 4, RELAY)], None);
    cut.manifest["chainHeadSeq"] = json!(10);
    let cut = d.file("cut", cut.bytes());
    let run = |trust: &str| cr(&["evidence", &cut, "--trust", trust, "--held", &list]);
    let r = run(&trust);
    assert_eq!(r.code, Some(1));
    assert!(r.out.contains("exporter_signature_missing"), "{}", r.out);
    let r = run(&d.file("relay", policy(&[pinned(RELAY)], &[], &[]).to_string()));
    assert_eq!(r.code, Some(3));
    assert!(r.out.contains("rollback_unresolved"), "{}", r.out);
    assert!(r.out.contains("rolled back"), "{}", r.out);
}

#[test]
fn a_file_no_pinned_exporter_signed_does_not_prove_its_length() {
    let d = Dir::new();
    let (log, mut e) = standard();
    let relay_only = d.file("t", policy(&[pinned(RELAY)], &[], &[]).to_string());
    let run = |e: &Evidence| cr(&["evidence", &d.file("e", e.bytes()), "--trust", &relay_only]);
    let signed = run(&e);
    e = Evidence::new(disclosed(&log), &[checkpoint(&log, 1, 10, RELAY)], None);
    for r in [signed, run(&e)] {
        assert_eq!(r.code, Some(0));
        assert!(r.out.contains("how long the source log is"), "{}", r.out);
    }
}

#[test]
fn inspect_says_that_nothing_was_verified() {
    let d = Dir::new();
    let (log, mut e) = standard();
    e.body[4]["entry"]["outcome"] = json!("deny");
    let r = cr(&["inspect", &d.file("e", e.bytes())]);
    assert_eq!(r.code, Some(0));
    assert!(r.out.starts_with("NOT VERIFIED"), "{}", r.out);
    assert!(r.out.contains("audit_evidence/v1"), "{}", r.out);
    assert!(r.out.contains(&did(RELAY)) && r.out.contains(&did(EXPORTER)));
    assert!(r.out.contains("10 disclosed, 0 redacted"), "{}", r.out);

    let r = cr_stdin(&["inspect", "-"], json!(log).to_string().as_bytes());
    assert_eq!(r.code, Some(0));
    assert!(r.out.contains("legacy_entries"), "{}", r.out);

    let r = cr_stdin(&["inspect", "-"], b"{}\n");
    assert_eq!(r.code, Some(1));
    assert!(r.out.contains("line_shape_invalid"), "{}", r.out);
}

#[test]
fn hash_entry() {
    let mut e = entry(1, &"0".repeat(64));
    let r = cr_stdin(&["hash-entry", "-"], e.to_string().as_bytes());
    assert_eq!(r.code, Some(0));
    assert!(r.out.contains(&entry_hash(&e)), "{}", r.out);
    e["outcome"] = json!("deny");
    let r = cr_stdin(&["hash-entry", "-"], e.to_string().as_bytes());
    assert_eq!(r.code, Some(1));
    assert!(r.out.contains(&entry_hash(&e)), "{}", r.out);
    assert!(r.out.contains(&text(&e, "entryHash")), "{}", r.out);
    assert_usage(&cr_stdin(&["hash-entry", "-"], b"{}"), "not an audit entry");
}

#[test]
fn input_size_cap() {
    let d = Dir::new();
    let bytes = standard().1.bytes();
    let file = d.file("e", &bytes);
    let trust = d.file("t", trust());
    let run = |max: &str| cr(&["evidence", &file, "--trust", &trust, "--max-bytes", max]);
    assert_eq!(run(&bytes.len().to_string()).code, Some(0));
    assert_usage(&run(&(bytes.len() - 1).to_string()), "larger than");
    for bad in ["0", "-1", "1k", ""] {
        assert_usage(&run(bad), "--max-bytes");
    }
    let r = cr_stdin(&["evidence", "-", "--max-bytes", "10"], &bytes);
    assert_usage(&r, "larger than");
}

#[test]
fn usage_errors_and_their_escaping() {
    let d = Dir::new();
    let file = d.file("e", standard().1.bytes());
    assert_usage(&cr(&[]), "missing command");
    assert_usage(&cr(&["frobnicate"]), "unknown command");
    assert_usage(&cr(&["evidence"]), "FILE");
    assert_usage(&cr(&["evidence", &file, &file]), "one FILE");
    assert_usage(&cr(&["evidence", &file, "--entries", &file]), "--entries");
    assert_usage(&cr(&["inspect", &file, "--trust", &file]), "--trust");
    assert_usage(&cr(&["evidence", &file, "--trust"]), "needs a value");
    assert_usage(&cr(&["evidence", &file, "--json", "--json"]), "twice");
    let twice = ["evidence", &file, "--trust", &file, "--trust", &file];
    assert_usage(&cr(&twice), "twice");
    assert_usage(
        &cr(&["evidence", &file, "--trust", &file]),
        "policy_invalid",
    );
    // `finished` checks that neither of these reaches the terminal as it is.
    assert_usage(&cr(&["evidence", "/none/\u{1b}[2J\u{202e}"]), "cannot read");
    assert_usage(&cr(&["evidence", &file, "--\u{1b}[31m"]), "unknown option");
    assert_usage(&cr(&["evidence", d.0.to_str().unwrap()]), "cannot read");
}

#[cfg(target_os = "linux")]
#[test]
fn a_verdict_that_cannot_be_written_is_an_error() {
    let d = Dir::new();
    let file = d.file("e", standard().1.bytes());
    let trust = d.file("t", trust());
    let full = std::fs::File::options()
        .write(true)
        .open("/dev/full")
        .unwrap();
    let status = command(&["evidence", &file, "--trust", &trust])
        .stdout(full)
        .stderr(Stdio::null())
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(2));
}

#[cfg(unix)]
#[test]
fn arguments_need_not_be_unicode() {
    use std::os::unix::ffi::OsStrExt;
    let bad = std::ffi::OsStr::from_bytes(b"/none/\xff");
    let run = finished(command(&["evidence"]).arg(bad).output().unwrap());
    assert_usage(&run, "cannot read");
    let run = finished(command(&[]).arg(bad).output().unwrap());
    assert_usage(&run, "unknown command");
}

#[test]
fn help_and_version() {
    let r = cr(&["--version"]);
    assert_eq!(r.code, Some(0));
    assert_eq!(r.out, format!("cr-verify {}\n", env!("CARGO_PKG_VERSION")));
    let r = cr(&["--help"]);
    assert_eq!(r.code, Some(0));
    for word in [
        "evidence",
        "log",
        "inspect",
        "hash-entry",
        "--held",
        "--max-bytes",
        "--max-lines",
        "EXIT",
    ] {
        assert!(r.out.contains(word), "{word}");
    }
}

#[test]
fn redacted_purged_and_rotated_key_evidence_files() {
    let d = Dir::new();
    let log = log(10);
    let trust_file = d.file("trust", trust());

    // 1. Redacted evidence: verifies with exit 0, reports counts and redacted_records limitation.
    let mut mixed = disclosed(&log);
    mixed[2] = redacted_line(&log[2]);
    mixed[7] = redacted_line(&log[7]);
    let cps = [
        checkpoint(&log, 1, 4, RELAY),
        checkpoint(&log, 5, 10, RELAY),
    ];
    let redacted = Evidence::new(mixed, &cps, Some(EXPORTER));
    let r = cr(&[
        "evidence",
        &d.file("redacted", redacted.bytes()),
        "--trust",
        &trust_file,
        "--json",
    ]);
    assert_eq!(r.code, Some(0), "{}", r.err);
    let v: J = serde_json::from_str(&r.out).unwrap();
    assert_eq!(v["verdict"], "verified");
    assert_eq!(v["counts"]["disclosed"], 8);
    assert_eq!(v["counts"]["redacted"], 2);
    assert!(v["limitations"]
        .as_array()
        .unwrap()
        .contains(&json!("redacted_content_unverified")));

    // 2. Purged evidence: signed purgeBoundary matching seq 4 verifies with starts_after_genesis;
    // a contradicting purgeBoundary fails closed with purge_boundary_invalid.
    let cp_with_purge = edited(checkpoint(&log, 5, 10, RELAY), RELAY, |c| {
        c["purgeBoundary"] = json!({ "seq": 4, "entryHash": root(&log, 4) });
    });
    let purged = Evidence::new(disclosed(&log[4..]), &[cp_with_purge], Some(EXPORTER));
    let r = cr(&[
        "evidence",
        &d.file("purged", purged.bytes()),
        "--trust",
        &trust_file,
        "--json",
    ]);
    assert_eq!(r.code, Some(0), "{}", r.err);
    let v: J = serde_json::from_str(&r.out).unwrap();
    assert_eq!(v["verdict"], "verified");
    assert_eq!(v["range"], json!({ "seqFrom": 5, "seqTo": 10 }));
    assert!(v["limitations"]
        .as_array()
        .unwrap()
        .contains(&json!("starts_after_genesis")));

    let bad_purge_cp = edited(checkpoint(&log, 5, 10, RELAY), RELAY, |c| {
        c["purgeBoundary"] = json!({ "seq": 4, "entryHash": "f".repeat(64) });
    });
    let bad_purge = Evidence::new(disclosed(&log[4..]), &[bad_purge_cp], Some(EXPORTER));
    let r = cr(&[
        "evidence",
        &d.file("bad_purge", bad_purge.bytes()),
        "--trust",
        &trust_file,
        "--json",
    ]);
    assert_eq!(r.code, Some(1));
    let v: J = serde_json::from_str(&r.out).unwrap();
    assert_eq!(v["failure"]["code"], "purge_boundary_invalid");

    // 3. Rotated checkpoint signers: forward rotation succeeds, regression fails, revoked key fails.
    let rotated_policy = d.file(
        "rotated_trust",
        policy(
            &[
                json!({ "did": did(RELAY), "retiredAt": "2026-01-06T00:00:00.000Z" }),
                json!({ "did": did(RELAY_2), "activeFrom": "2026-01-05T00:00:00.000Z" }),
            ],
            &[EXPORTER],
            &[],
        )
        .to_string(),
    );
    let rotated = Evidence::new(
        disclosed(&log),
        &[
            checkpoint(&log, 1, 4, RELAY),
            checkpoint(&log, 5, 10, RELAY_2),
        ],
        Some(EXPORTER),
    );
    let r = cr(&[
        "evidence",
        &d.file("rotated", rotated.bytes()),
        "--trust",
        &rotated_policy,
        "--json",
    ]);
    assert_eq!(r.code, Some(0), "{}", r.err);
    let v: J = serde_json::from_str(&r.out).unwrap();
    assert_eq!(v["verdict"], "verified");
    let mut expected_signers = [did(RELAY), did(RELAY_2)];
    expected_signers.sort();
    assert_eq!(v["checkpointSigners"], json!(expected_signers));

    // Regression: old key signs a checkpoint dated earlier than its successor's checkpoint.
    let regressed_cp = edited(checkpoint(&log, 8, 10, RELAY), RELAY, |c| {
        c["publishedAt"] = json!("2026-01-06T00:00:00.000Z");
    });
    let regressed = Evidence::new(
        disclosed(&log),
        &[
            checkpoint(&log, 1, 3, RELAY),
            checkpoint(&log, 4, 7, RELAY_2),
            regressed_cp,
        ],
        Some(EXPORTER),
    );
    let r = cr(&[
        "evidence",
        &d.file("regressed", regressed.bytes()),
        "--trust",
        &rotated_policy,
        "--json",
    ]);
    assert_eq!(r.code, Some(1));
    let v: J = serde_json::from_str(&r.out).unwrap();
    assert_eq!(v["failure"]["code"], "anchor_signer_regressed");

    // Retired past the 7-day grace window fails closed with anchor_signer_retired.
    let retired_cp = edited(checkpoint(&log, 8, 10, RELAY), RELAY, |c| {
        c["publishedAt"] = json!("2026-01-14T00:00:00.000Z");
    });
    let retired = Evidence::new(
        disclosed(&log),
        &[
            checkpoint(&log, 1, 3, RELAY),
            checkpoint(&log, 4, 7, RELAY_2),
            retired_cp,
        ],
        Some(EXPORTER),
    );
    let r = cr(&[
        "evidence",
        &d.file("retired", retired.bytes()),
        "--trust",
        &rotated_policy,
        "--json",
    ]);
    assert_eq!(r.code, Some(1));
    let v: J = serde_json::from_str(&r.out).unwrap();
    assert_eq!(v["failure"]["code"], "anchor_signer_retired");

    // Revoked key fails closed even with a valid signature.
    let revoked_policy = d.file(
        "revoked_trust",
        policy(
            &[
                json!({ "did": did(RELAY), "revoked": true }),
                pinned(RELAY_2),
            ],
            &[EXPORTER],
            &[],
        )
        .to_string(),
    );
    let r = cr(&[
        "evidence",
        &d.file("rotated2", rotated.bytes()),
        "--trust",
        &revoked_policy,
        "--json",
    ]);
    assert_eq!(r.code, Some(1));
    let v: J = serde_json::from_str(&r.out).unwrap();
    assert_eq!(v["failure"]["code"], "anchor_signer_revoked");
}

#[test]
fn evidence_streaming_and_max_lines() {
    let d = Dir::new();
    let (_, e) = standard();
    let bytes = e.bytes();
    let file = d.file("e", &bytes);
    let trust_file = d.file("t", trust());

    // Exact line count (1 manifest + 2 checkpoints + 10 records = 13) passes.
    let r = cr(&[
        "evidence",
        &file,
        "--trust",
        &trust_file,
        "--max-lines",
        "13",
        "--json",
    ]);
    assert_eq!(r.code, Some(0), "{}", r.err);

    // One below exact line count fails with line_limit_exceeded at line 13.
    let r = cr(&[
        "evidence",
        &file,
        "--trust",
        &trust_file,
        "--max-lines",
        "12",
        "--json",
    ]);
    assert_eq!(r.code, Some(1), "{}", r.err);
    let v: J = serde_json::from_str(&r.out).unwrap();
    assert_eq!(
        v["failure"],
        json!({ "code": "line_limit_exceeded", "line": 13, "seq": null })
    );

    for bad in ["0", "-1", "2000001", "1k", ""] {
        assert_usage(&cr(&["evidence", &file, "--max-lines", bad]), "--max-lines");
    }

    // Multi-chunk (> 64 KiB) valid file verifies via streaming.
    let big_log = log(300);
    let big_cp = checkpoint(&big_log, 1, 300, RELAY);
    let big_evidence = Evidence::new(disclosed(&big_log), &[big_cp], Some(EXPORTER)).bytes();
    assert!(big_evidence.len() > 64 * 1024);
    let big_file = d.file("big", &big_evidence);
    let r = cr(&["evidence", &big_file, "--trust", &trust_file, "--json"]);
    assert_eq!(r.code, Some(0), "{}", r.err);
    let r = cr_stdin(
        &["evidence", "-", "--trust", &trust_file, "--json"],
        &big_evidence,
    );
    assert_eq!(r.code, Some(0), "{}", r.err);
    assert_usage(
        &cr(&[
            "evidence",
            &big_file,
            "--trust",
            &trust_file,
            "--max-bytes",
            "65536",
        ]),
        "larger than",
    );

    // Streaming fail-fast: invalid line 1 followed by 2 MiB of garbage fails on line 1 without
    // reading the rest of the stream.
    let mut bad_stream = b"not-json\n".to_vec();
    bad_stream.resize(2 * 1024 * 1024, b'x');
    let bad_file = d.file("bad_stream", &bad_stream);
    let r = cr(&["evidence", &bad_file, "--json"]);
    assert_eq!(r.code, Some(1), "{}", r.err);
    let v: J = serde_json::from_str(&r.out).unwrap();
    assert_eq!(
        v["failure"],
        json!({ "code": "line_json_invalid", "line": 1, "seq": null })
    );
}

#[test]
fn inspect_json_and_max_lines() {
    let d = Dir::new();
    let (log, e) = standard();
    let file = d.file("e", e.bytes());

    let r = cr(&["inspect", &file, "--json"]);
    assert_eq!(r.code, Some(0), "{}", r.err);
    let expected = json!({
        "verified": false,
        "evidenceFormat": "audit_evidence/v1",
        "disclosed": 10,
        "redacted": 0,
        "checkpoints": 2,
        "range": { "seqFrom": 1, "seqTo": 10 },
        "exporter": did(EXPORTER),
        "checkpointSigners": [did(RELAY)],
        "failure": null,
    });
    assert_eq!(r.out, jcs(&expected) + "\n");

    let r = cr_stdin(
        &["inspect", "-", "--json"],
        json!(log).to_string().as_bytes(),
    );
    assert_eq!(r.code, Some(0), "{}", r.err);
    let expected_legacy = json!({
        "verified": false,
        "evidenceFormat": "legacy_entries",
        "disclosed": 10,
        "redacted": 0,
        "checkpoints": 0,
        "range": { "seqFrom": 1, "seqTo": 10 },
        "exporter": null,
        "checkpointSigners": [],
        "failure": null,
    });
    assert_eq!(r.out, jcs(&expected_legacy) + "\n");

    let r = cr_stdin(&["inspect", "-", "--json"], b"{}\n");
    assert_eq!(r.code, Some(1), "{}", r.err);
    let expected_failed = json!({
        "verified": false,
        "evidenceFormat": null,
        "disclosed": 0,
        "redacted": 0,
        "checkpoints": 0,
        "range": null,
        "exporter": null,
        "checkpointSigners": [],
        "failure": { "code": "line_shape_invalid", "line": 1, "seq": null },
    });
    assert_eq!(r.out, jcs(&expected_failed) + "\n");

    let r = cr(&["inspect", &file, "--max-lines", "12", "--json"]);
    assert_eq!(r.code, Some(1), "{}", r.err);
    let v: J = serde_json::from_str(&r.out).unwrap();
    assert_eq!(
        v["failure"],
        json!({ "code": "line_limit_exceeded", "line": 13, "seq": null })
    );
}

#[test]
fn hash_entry_json() {
    let mut e = entry(1, &"0".repeat(64));
    let expected_hash = entry_hash(&e);
    let r = cr_stdin(&["hash-entry", "-", "--json"], e.to_string().as_bytes());
    assert_eq!(r.code, Some(0), "{}", r.err);
    assert_eq!(
        r.out,
        jcs(&json!({
            "seq": 1,
            "computed": expected_hash,
            "stated": expected_hash,
            "matches": true,
        })) + "\n"
    );

    let stated = text(&e, "entryHash");
    e["outcome"] = json!("deny");
    let recomputed = entry_hash(&e);
    let r = cr_stdin(&["hash-entry", "-", "--json"], e.to_string().as_bytes());
    assert_eq!(r.code, Some(1), "{}", r.err);
    assert_eq!(
        r.out,
        jcs(&json!({
            "seq": 1,
            "computed": recomputed,
            "stated": stated,
            "matches": false,
        })) + "\n"
    );

    assert_usage(
        &cr_stdin(&["hash-entry", "-", "--json"], b"{}"),
        "not an audit entry",
    );
}

#[test]
fn log_stdin_and_single_stdin_enforcement() {
    let d = Dir::new();
    let (log, _) = standard();
    let entries_json = json!(log).to_string();
    let cps_file = d.file("c", json!([checkpoint(&log, 1, 10, RELAY)]).to_string());
    let trust_file = d.file("t", trust());
    let entries_file = d.file("l", &entries_json);

    let from_file = cr(&[
        "log",
        "--entries",
        &entries_file,
        "--checkpoints",
        &cps_file,
        "--trust",
        &trust_file,
        "--json",
    ]);
    let from_stdin = cr_stdin(
        &[
            "log",
            "--entries",
            "-",
            "--checkpoints",
            &cps_file,
            "--trust",
            &trust_file,
            "--json",
        ],
        entries_json.as_bytes(),
    );
    assert_eq!(from_file.code, Some(0));
    assert_eq!((from_stdin.code, from_stdin.out), (Some(0), from_file.out));

    let consistent = cr_stdin(&["log", "--entries", "-"], entries_json.as_bytes());
    assert_eq!(consistent.code, Some(3));

    assert_usage(
        &cr_stdin(&["log", "--entries", "-", "--checkpoints", "-"], b"[]"),
        "standard input",
    );
    assert_usage(
        &cr_stdin(&["log", "--entries", "-", "--trust", "-"], b"[]"),
        "standard input",
    );
    assert_usage(
        &cr_stdin(&["log", "--entries", "-", "--held", "-"], b"[]"),
        "standard input",
    );
    assert_usage(
        &cr_stdin(&["evidence", "-", "--trust", "-"], b""),
        "standard input",
    );
    assert_usage(
        &cr_stdin(&["evidence", "-", "--held", "-"], b""),
        "standard input",
    );
}
