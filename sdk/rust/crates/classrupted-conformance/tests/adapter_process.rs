//! The external-adapter path: spawning, timeouts, `argv` handling and the end-to-end run of the
//! Python reference adapter. Fake adapters are POSIX `sh` scripts written into the cargo target
//! directory; the Python test is skipped (with a message) when `python3` is not installed.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]
#![cfg(unix)]

use classrupted_conformance::{
    locate_vectors, run, Adapter, CallError, Context, ProcessAdapter, Request, RunError, Selection,
    VectorStore,
};
use serde_json::json;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

/// A scratch directory under `CARGO_TARGET_TMPDIR`, removed on drop.
struct Scratch(PathBuf);

impl Scratch {
    fn new(name: &str) -> Self {
        let p = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
            .join(format!("{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        Self(p)
    }

    fn file(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }

    fn script(&self, name: &str, body: &str) -> PathBuf {
        let p = self.file(name);
        std::fs::write(&p, body).unwrap();
        p
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn argv(parts: &[&str]) -> Vec<String> {
    parts.iter().map(|s| (*s).to_owned()).collect()
}

fn req(id: u64, op: &str) -> Request {
    Request {
        id,
        suite: "test".into(),
        op: op.into(),
        profile: None,
        input: json!({}),
    }
}

/// Shell function that prints the response line for the request line in `$line` (the request
/// object is serialised with its members sorted, so `"id"` is the first member).
const SH_PRELUDE: &str = r#"
id_of() { id=${1#\{\"id\":}; id=${id%%,*}; }
ok() { printf '{"id":%s,"ok":true,"result":{"adapter":"fake","version":"0"}}\n' "$id"; }
unsupported() { printf '{"id":%s,"ok":false,"error":{"code":"ADAPTER_UNSUPPORTED"}}\n' "$id"; }
"#;

fn fake(scratch: &Scratch, name: &str, loop_body: &str) -> Vec<String> {
    let src =
        format!("{SH_PRELUDE}\nwhile IFS= read -r line; do\n id_of \"$line\"\n{loop_body}\ndone\n");
    let p = scratch.script(name, &src);
    argv(&["sh", p.to_str().unwrap()])
}

#[test]
fn answers_are_matched_by_id_and_unsupported_is_reported() {
    let s = Scratch::new("answers");
    let cmd = fake(
        &s,
        "a.sh",
        r#"case "$line" in *meta.hello*) ok;; *) unsupported;; esac"#,
    );
    let mut a = ProcessAdapter::new(cmd, Duration::from_secs(10)).unwrap();
    let hello = a.call(&req(1, "meta.hello")).unwrap();
    assert!(hello.is_ok());
    let other = a.call(&req(2, "ed25519.verify_strict")).unwrap();
    assert_eq!(other.adapter_failure(), Some("ADAPTER_UNSUPPORTED"));
    assert_eq!(a.spawns(), 1, "one process serves every request");
}

#[test]
fn a_hung_adapter_is_killed_at_the_per_case_timeout() {
    let s = Scratch::new("timeout");
    let pidfile = s.file("pid");
    let body = format!(
        r#"case "$line" in *meta.hello*) ok;; *) echo $$ > '{}'; exec sleep 60;; esac"#,
        pidfile.display()
    );
    let cmd = fake(&s, "hang.sh", &body);
    let mut a = ProcessAdapter::new(cmd, Duration::from_millis(400)).unwrap();
    assert!(a.call(&req(1, "meta.hello")).unwrap().is_ok());
    let t = Instant::now();
    let err = a.call(&req(2, "cycles.cycle_key")).unwrap_err();
    assert_eq!(err, CallError::Timeout);
    assert!(
        t.elapsed() < Duration::from_secs(10),
        "the call must return at the timeout, not when the child ends"
    );
    let pid: u32 = std::fs::read_to_string(&pidfile)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert!(!process_alive(pid), "the hung child {pid} was not killed");
    // the next request starts a fresh process and the run continues
    assert!(a.call(&req(3, "meta.hello")).unwrap().is_ok());
    assert_eq!(a.spawns(), 2);
}

fn process_alive(pid: u32) -> bool {
    // `kill -0` succeeds for an existing process; a killed, reaped child is gone.
    Command::new("kill")
        .args(["-0", &pid.to_string()])
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

#[test]
fn argv_is_never_interpreted_by_a_shell() {
    let s = Scratch::new("argv");
    let marker = s.file("MARKER");
    let out = s.file("out");
    let script = s.script("echo-arg.sh", "printf '%s' \"$1\" > \"$2\"\n");
    let hostile = format!("x; touch {} #", marker.display());
    let mut a = ProcessAdapter::new(
        argv(&[
            "sh",
            script.to_str().unwrap(),
            &hostile,
            out.to_str().unwrap(),
        ]),
        Duration::from_secs(5),
    )
    .unwrap();
    // the script exits without answering: Closed, but it did run with the argument intact
    assert!(matches!(
        a.call(&req(1, "meta.hello")),
        Err(CallError::Closed(_))
    ));
    assert_eq!(std::fs::read_to_string(&out).unwrap(), hostile);
    assert!(!marker.exists(), "a shell interpreted the argument");
    // a single string with spaces is a program name, not a command line
    let mut b = ProcessAdapter::new(argv(&["sh -c true"]), Duration::from_secs(5)).unwrap();
    assert!(matches!(
        b.call(&req(1, "meta.hello")),
        Err(CallError::Spawn(_))
    ));
}

#[test]
fn spawn_failures_and_empty_commands_are_reported() {
    assert!(ProcessAdapter::new(Vec::new(), Duration::from_secs(1)).is_err());
    assert!(ProcessAdapter::new(argv(&[""]), Duration::from_secs(1)).is_err());
    let mut a =
        ProcessAdapter::new(argv(&["/nonexistent/cr-adapter"]), Duration::from_secs(1)).unwrap();
    assert!(matches!(
        a.call(&req(1, "meta.hello")),
        Err(CallError::Spawn(_))
    ));
}

#[test]
fn garbage_and_misnumbered_responses_are_bad_responses() {
    let s = Scratch::new("garbage");
    let cmd = fake(
        &s,
        "g.sh",
        r#"case "$line" in *meta.hello*) echo 'not json';; *cycle_key*) printf '{"id":999,"ok":true,"result":{}}\n';; *) printf '{"id":%s,"ok":true,"result":[1]}\n' "$id";; esac"#,
    );
    let mut a = ProcessAdapter::new(cmd, Duration::from_secs(5)).unwrap();
    assert!(matches!(
        a.call(&req(1, "meta.hello")),
        Err(CallError::BadResponse(_))
    ));
    assert!(
        matches!(
            a.call(&req(2, "cycles.cycle_key")),
            Err(CallError::BadResponse(_))
        ),
        "wrong id"
    );
    assert!(
        matches!(a.call(&req(3, "x")), Err(CallError::BadResponse(_))),
        "result must be an object"
    );
}

#[test]
fn blank_lines_between_responses_are_ignored() {
    let s = Scratch::new("blank");
    let cmd = fake(&s, "b.sh", "printf '\\n\\n'; ok");
    let mut a = ProcessAdapter::new(cmd, Duration::from_secs(5)).unwrap();
    assert!(a.call(&req(1, "meta.hello")).unwrap().is_ok());
}

fn context() -> Context {
    let dir = locate_vectors(None).expect("vectors");
    let mut c = Context::new(VectorStore::open(&dir, true).unwrap());
    c.strict_annotations = false;
    c
}

#[test]
fn a_run_needs_the_adapter_to_answer_hello() {
    let s = Scratch::new("nohello");
    let dead = s.script("dead.sh", "exit 3\n");
    let mut a = ProcessAdapter::new(
        argv(&["sh", dead.to_str().unwrap()]),
        Duration::from_secs(5),
    )
    .unwrap();
    let sel = Selection {
        suites: vec!["rfc8785".into()],
        profile: None,
    };
    assert!(matches!(
        run(&context(), &mut a, &sel, "adapter"),
        Err(RunError::AdapterUnavailable(_))
    ));
}

#[test]
fn an_adapter_supporting_nothing_conforms_to_nothing() {
    let s = Scratch::new("nothing");
    let cmd = fake(
        &s,
        "n.sh",
        r#"case "$line" in *meta.hello*) ok;; *) unsupported;; esac"#,
    );
    let mut a = ProcessAdapter::new(cmd, Duration::from_secs(5)).unwrap();
    let sel = Selection {
        suites: vec!["rfc8785".into(), "did-key".into()],
        profile: None,
    };
    let summary = run(&context(), &mut a, &sel, "adapter").unwrap();
    assert!(!summary.ok(), "unsupported ops must void a claim");
    for r in &summary.reports {
        assert_eq!((r.failed, r.passed), (0, 0), "{}", r.suite);
        assert_eq!(r.unsupported, r.total, "{}", r.suite);
        assert!(r.skip_reasons.keys().any(|k| k.starts_with("unsupported:")));
    }
}

#[test]
fn a_timing_out_adapter_aborts_the_suite_instead_of_hanging() {
    let s = Scratch::new("abort");
    let cmd = fake(
        &s,
        "t.sh",
        r#"case "$line" in *meta.hello*) ok;; *) exec sleep 60;; esac"#,
    );
    let mut a = ProcessAdapter::new(cmd, Duration::from_millis(150)).unwrap();
    let sel = Selection {
        suites: vec!["did-key".into()],
        profile: None,
    };
    let t = Instant::now();
    let summary = run(&context(), &mut a, &sel, "adapter").unwrap();
    assert!(t.elapsed() < Duration::from_secs(30));
    let r = &summary.reports[0];
    assert!(r.aborted.is_some() && !r.ok());
    // the suite stops after five consecutive requests without an answer; only attempted cases count
    assert_eq!((r.failed, r.total), (5, 5));
    assert!(r
        .aborted
        .as_deref()
        .is_some_and(|m| m.contains("consecutive")));
    assert_eq!(
        a.spawns(),
        5,
        "the first case reuses the hello process, each later one respawns"
    );
}

// ---- the Python reference adapter, end to end -------------------------------------------------

fn repo_root() -> PathBuf {
    locate_vectors(None)
        .unwrap()
        .ancestors()
        .nth(2)
        .unwrap()
        .to_path_buf()
}

fn python3() -> Option<&'static str> {
    Command::new("python3")
        .arg("--version")
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|_| "python3")
}

fn python_adapter(root: &Path) -> Vec<String> {
    let script = root.join("protocol/conformance/adapter-examples/python-reference/adapter.py");
    argv(&["python3", "-B", script.to_str().unwrap()])
}

#[test]
fn python_reference_adapter_conforms_for_the_matching_suites() {
    if python3().is_none() {
        eprintln!("SKIPPED: python3 not installed");
        return;
    }
    let mut a = ProcessAdapter::new(python_adapter(&repo_root()), Duration::from_secs(60)).unwrap();
    let sel = Selection {
        suites: vec![
            "mutiny-cycle-discovery".into(),
            "blindmatch-local-matcher".into(),
        ],
        profile: None,
    };
    let summary = run(&context(), &mut a, &sel, "adapter").unwrap();
    assert!(summary.ok(), "{}", summary.to_text());
    assert_eq!(
        summary.implementation.as_deref(),
        Some("python-reference 0.1.0")
    );
    let totals: Vec<(String, usize, usize)> = summary
        .reports
        .iter()
        .map(|r| (r.suite.clone(), r.total, r.passed))
        .collect();
    assert_eq!(
        totals,
        vec![
            ("mutiny-cycle-discovery".to_owned(), 806, 806),
            ("blindmatch-local-matcher".to_owned(), 603, 603)
        ]
    );
}

#[test]
fn python_reference_adapter_reports_the_other_suites_as_unsupported() {
    if python3().is_none() {
        eprintln!("SKIPPED: python3 not installed");
        return;
    }
    let mut a = ProcessAdapter::new(python_adapter(&repo_root()), Duration::from_secs(60)).unwrap();
    let sel = Selection {
        suites: vec!["did-key".into()],
        profile: None,
    };
    let summary = run(&context(), &mut a, &sel, "adapter").unwrap();
    let r = &summary.reports[0];
    assert!(!r.ok());
    assert_eq!((r.failed, r.passed, r.unsupported), (0, 0, r.total));
}

// ---- the TypeScript reference adapter, end to end ---------------------------------------------

fn node_ts_capable(root: &Path) -> bool {
    if !root.join("node_modules").is_dir() {
        return false;
    }
    let Some(out) = Command::new("node")
        .arg("--version")
        .output()
        .ok()
        .filter(|o| o.status.success())
    else {
        return false;
    };
    let ver = String::from_utf8_lossy(&out.stdout);
    let mut parts = ver.trim().trim_start_matches('v').split('.');
    let major: u32 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    let minor: u32 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    major > 22 || (major == 22 && minor >= 18)
}

fn ts_adapter(root: &Path) -> Vec<String> {
    let script = root.join("protocol/conformance/adapter-examples/ts-reference/adapter.mjs");
    argv(&["env", "TZ=UTC", "node", script.to_str().unwrap()])
}

#[test]
fn ts_reference_adapter_conforms_across_compat_classes() {
    let root = repo_root();
    if !node_ts_capable(&root) {
        eprintln!("SKIPPED: node >= 22.18 or workspace node_modules not available");
        return;
    }
    let mut a = ProcessAdapter::new(ts_adapter(&root), Duration::from_secs(60)).unwrap();
    let sel = Selection {
        suites: Vec::new(), // all 16 non-advisory suites (CC-1..CC-5, CC-6a, CC-6b)
        profile: Some(classrupted_conformance::Profile::Compat),
    };
    let summary = run(&context(), &mut a, &sel, "adapter").unwrap();
    assert!(summary.ok(), "{}", summary.to_text());
    assert_eq!(
        summary.implementation.as_deref(),
        Some("ts-reference 0.1.0")
    );
    assert_eq!(summary.reports.len(), 16);
    for r in &summary.reports {
        assert!(r.ok(), "{}: {}", r.suite, summary.to_text());
        assert_eq!((r.failed, r.unsupported), (0, 0), "{}", r.suite);
    }
    a.shutdown(Duration::from_secs(2));
}

#[test]
fn ts_reference_adapter_surfaces_genuine_portable_profile_divergences() {
    let root = repo_root();
    if !node_ts_capable(&root) {
        eprintln!("SKIPPED: node >= 22.18 or workspace node_modules not available");
        return;
    }
    let mut a = ProcessAdapter::new(ts_adapter(&root), Duration::from_secs(60)).unwrap();
    let sel = Selection {
        suites: vec!["created-at-differential".into()],
        profile: Some(classrupted_conformance::Profile::Portable),
    };
    let summary = run(&context(), &mut a, &sel, "adapter").unwrap();
    let r = &summary.reports[0];
    // TS uses V8 `Date.parse` (KD-07) and has no portable-profile flag; it must fail the 305
    // non-RFC3339 dates accepted by V8 rather than faking portable compliance in the adapter.
    assert!(!r.ok());
    assert_eq!(r.failed, 305, "{}", summary.to_text());
    a.shutdown(Duration::from_secs(2));
}

#[test]
fn ts_reference_adapter_conforms_for_chain_order() {
    let root = repo_root();
    if !node_ts_capable(&root) {
        eprintln!("SKIPPED: node >= 22.18 or workspace node_modules not available");
        return;
    }
    let mut a = ProcessAdapter::new(ts_adapter(&root), Duration::from_secs(60)).unwrap();
    let sel = Selection {
        suites: vec!["chain-order".into()],
        profile: None,
    };
    let summary = run(&context(), &mut a, &sel, "adapter").unwrap();
    assert!(summary.ok(), "{}", summary.to_text());
    let r = &summary.reports[0];
    assert_eq!((r.failed, r.unsupported), (0, 0), "{}", summary.to_text());
    assert!(
        r.total >= 47,
        "unexpectedly few chain-order cases: {}",
        r.total
    );
    a.shutdown(Duration::from_secs(2));
}

/// Cross-language regression test (DIV-06 / CRP-DID-002): verifies that the Rust in-process
/// matcher (`BuiltinAdapter`), the TypeScript reference adapter, and the Python reference adapter
/// produce identical results for valid decodable Ed25519 `did:key` values (including case-sensitive
/// owner comparison) and identical `VALIDATION_FAILED` / precedence classification for undecodable
/// `did:key` values across all four DID slots.
#[test]
fn cross_language_did_key_parity_across_rust_ts_and_python_adapters() {
    let root = repo_root();
    if !node_ts_capable(&root) || python3().is_none() {
        eprintln!("SKIPPED: node >= 22.18, workspace node_modules, or python3 not available");
        return;
    }

    let me = "did:key:z6Mkk9UBoc9kUHsg9JvKqV9hV4uG9AGW6rCSgqVppmzaSAXR";
    let me_case_twin = "did:key:z6Mkk9UBoc9kUHsg9JvKqV9HV4uG9AGW6rCSgqVppmzaSAXR";
    let peer = "did:key:z6Mksc7brbKC2S7Z6QXneTd8bZuG35yAvvQuPdVUC1y6cEyG";
    let blocked = "did:key:z6Mkm1hcqNCriut41nat29QiQtvBYypiznsEGjdKYnxkDPkb";
    let make_cand = |owner: &str, proj_owner: &str| {
        serde_json::json!({
            "ownerId": owner,
            "listingId": "0195aaaa-0000-7000-8000-000000000001",
            "remoteRevision": 1,
            "cid": "cid-1",
            "envelopes": [{"synthetic": true}],
            "projection": {
                "listingId": "0195aaaa-0000-7000-8000-000000000001",
                "ownerId": proj_owner,
                "revision": 1,
                "kind": "sell",
                "title": "Valid Bicycle",
                "description": "A public description for cross-language did:key parity.",
                "categoryId": "0195aaaa-0000-7000-8000-000000000384",
                "condition": "good",
                "tags": ["bike"],
                "locale": "en",
                "regionCell": "u4pru",
                "barterOptIn": false,
                "availability": "available",
                "value": {"amount": "100", "currency": "CAD"},
                "expiresAt": "2026-11-26T00:01:00.000Z"
            },
            "observedAt": "2026-11-25T23:59:59.000Z",
            "conflicted": false,
            "evidenceCids": ["cid-1"]
        })
    };

    let cases: Vec<(&str, serde_json::Value, Result<usize, &str>)> = vec![
        (
            "valid-peer-and-case-twin-accepted",
            serde_json::json!({
                "criteria": {},
                "candidates": [make_cand(peer, peer), make_cand(me_case_twin, me_case_twin), make_cand(me, me)],
                "options": {"ownerId": me, "now": 1_795_651_200_000_i64, "blockedOwners": [blocked]},
                "cancelled": false
            }),
            Ok(2),
        ),
        (
            "undecodable-options-owner-prefix-only",
            serde_json::json!({
                "criteria": {},
                "candidates": [],
                "options": {"ownerId": "did:key:me", "now": 1_795_651_200_000_i64},
                "cancelled": false
            }),
            Err("VALIDATION_FAILED"),
        ),
        (
            "undecodable-options-owner-wrong-multicodec-secp256k1",
            serde_json::json!({
                "criteria": {},
                "candidates": [],
                "options": {"ownerId": "did:key:zQ3shokFTS3brHcDQrn82RUDfCZESWL1ZdCEJwekUDPQiYBme", "now": 1_795_651_200_000_i64},
                "cancelled": false
            }),
            Err("VALIDATION_FAILED"),
        ),
        (
            "undecodable-blocked-owner",
            serde_json::json!({
                "criteria": {},
                "candidates": [],
                "options": {"ownerId": me, "now": 1_795_651_200_000_i64, "blockedOwners": [blocked, "did:key:zA"]},
                "cancelled": false
            }),
            Err("VALIDATION_FAILED"),
        ),
        (
            "undecodable-candidate-owner-non-canonical",
            serde_json::json!({
                "criteria": {},
                "candidates": [make_cand(&format!("did:key:z1{}", &peer["did:key:z".len()..]), &format!("did:key:z1{}", &peer["did:key:z".len()..]))],
                "options": {"ownerId": me, "now": 1_795_651_200_000_i64},
                "cancelled": false
            }),
            Err("VALIDATION_FAILED"),
        ),
        (
            "undecodable-candidate-owner-non-base58",
            serde_json::json!({
                "criteria": {},
                "candidates": [make_cand("did:key:z6Mk0OIl0OIl0OIl0OIl0OIl0OIl0OIl0OIl0OIl0OIl0OIl", "did:key:z6Mk0OIl0OIl0OIl0OIl0OIl0OIl0OIl0OIl0OIl0OIl0OIl")],
                "options": {"ownerId": me, "now": 1_795_651_200_000_i64},
                "cancelled": false
            }),
            Err("VALIDATION_FAILED"),
        ),
        (
            "undecodable-projection-owner-mismatch",
            serde_json::json!({
                "criteria": {},
                "candidates": [make_cand(peer, "did:key:zOther")],
                "options": {"ownerId": me, "now": 1_795_651_200_000_i64},
                "cancelled": false
            }),
            Err("VALIDATION_FAILED"),
        ),
        (
            "precedence-l4-undecodable-options-beats-l5-aborted",
            serde_json::json!({
                "criteria": {},
                "candidates": [],
                "options": {"ownerId": "did:key:me", "now": 1_795_651_200_000_i64},
                "cancelled": true
            }),
            Err("VALIDATION_FAILED"),
        ),
        (
            "precedence-l5-aborted-beats-c2-undecodable-candidate",
            serde_json::json!({
                "criteria": {},
                "candidates": [make_cand("did:key:zA", "did:key:zA")],
                "options": {"ownerId": me, "now": 1_795_651_200_000_i64},
                "cancelled": true
            }),
            Err("PRECONDITION_FAILED"),
        ),
        (
            "precedence-c2-undecodable-duplicate-beats-c4-conflict",
            serde_json::json!({
                "criteria": {},
                "candidates": [make_cand("did:key:zA", "did:key:zA"), make_cand("did:key:zA", "did:key:zA")],
                "options": {"ownerId": me, "now": 1_795_651_200_000_i64},
                "cancelled": false
            }),
            Err("VALIDATION_FAILED"),
        ),
    ];

    let mut rust = classrupted_conformance::BuiltinAdapter;
    let mut ts = ProcessAdapter::new(ts_adapter(&root), Duration::from_secs(60)).unwrap();
    let mut py = ProcessAdapter::new(python_adapter(&root), Duration::from_secs(60)).unwrap();

    for (idx, (name, input, expected)) in cases.into_iter().enumerate() {
        let req = Request {
            id: (idx as u64) + 1,
            suite: "blindmatch-local-matcher".to_owned(),
            op: "local.match".to_owned(),
            profile: None,
            input,
        };
        let rust_ans = rust.call(&req).unwrap();
        let ts_ans = ts.call(&req).unwrap();
        let py_ans = py.call(&req).unwrap();

        match expected {
            Ok(want_len) => {
                for (label, ans) in [("rust", &rust_ans), ("ts", &ts_ans), ("python", &py_ans)] {
                    match ans {
                        classrupted_conformance::Answer::Ok(v) => {
                            let rows = v["value"].as_array().unwrap();
                            assert_eq!(rows.len(), want_len, "{name} ({label})");
                        }
                        other => panic!("{name} ({label}): expected Ok({want_len}), got {other:?}"),
                    }
                }
                assert_eq!(rust_ans, ts_ans, "{name}: rust vs ts mismatch");
                assert_eq!(rust_ans, py_ans, "{name}: rust vs python mismatch");
            }
            Err(want_code) => {
                for (label, ans) in [("rust", &rust_ans), ("ts", &ts_ans), ("python", &py_ans)] {
                    match ans {
                        classrupted_conformance::Answer::Err(err) => {
                            assert_eq!(
                                err.get("code").and_then(serde_json::Value::as_str),
                                Some(want_code),
                                "{name} ({label}): {err}"
                            );
                        }
                        other => {
                            panic!("{name} ({label}): expected Err({want_code}), got {other:?}")
                        }
                    }
                }
            }
        }
    }

    ts.shutdown(Duration::from_secs(2));
    py.shutdown(Duration::from_secs(2));
}
