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
            ("blindmatch-local-matcher".to_owned(), 579, 579)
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
        suites: Vec::new(), // all 15 non-advisory suites (CC-1..CC-5, CC-6a, CC-6b)
        profile: Some(classrupted_conformance::Profile::Compat),
    };
    let summary = run(&context(), &mut a, &sel, "adapter").unwrap();
    assert!(summary.ok(), "{}", summary.to_text());
    assert_eq!(
        summary.implementation.as_deref(),
        Some("ts-reference 0.1.0")
    );
    assert_eq!(summary.reports.len(), 15);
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
