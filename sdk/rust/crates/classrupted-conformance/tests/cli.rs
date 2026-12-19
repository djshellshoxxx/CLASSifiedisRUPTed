//! The `cr-conformance` binary: exit statuses and output shapes that CI scripts depend on.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use serde_json::Value;
use std::process::{Command, Output};

fn cr(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_cr-conformance"))
        .args(args)
        .output()
        .unwrap()
}

fn text(b: &[u8]) -> String {
    String::from_utf8_lossy(b).into_owned()
}

#[test]
fn a_passing_builtin_run_exits_zero_and_prints_the_table() {
    let o = cr(&[
        "run",
        "--builtin",
        "--suite",
        "rfc8785",
        "--suite",
        "did-key",
    ]);
    assert_eq!(o.status.code(), Some(0), "{}", text(&o.stderr));
    let out = text(&o.stdout);
    assert!(out.contains("rfc8785") && out.contains("did-key"), "{out}");
    assert!(out.trim_end().ends_with("RESULT PASS"), "{out}");
}

#[test]
fn json_output_is_one_document_with_a_verdict() {
    let o = cr(&["run", "--builtin", "--suite", "rfc8032", "--json"]);
    assert_eq!(o.status.code(), Some(0));
    let v: Value = serde_json::from_slice(&o.stdout).expect("stdout is exactly one JSON document");
    assert_eq!(v["ok"], true);
    assert_eq!(v["mode"], "builtin");
    let r = &v["reports"][0];
    assert_eq!(r["suite"], "rfc8032");
    assert_eq!(r["failed"], 0);
    assert!(r["total"].as_u64().unwrap() > 0);
    assert!(v["manifestSha256"].as_str().is_some_and(|h| h.len() == 64));
}

#[test]
fn profile_selection_runs_one_profile() {
    let o = cr(&[
        "run",
        "--builtin",
        "--suite",
        "created-at-differential",
        "--profile",
        "portable",
        "--json",
    ]);
    assert_eq!(o.status.code(), Some(0), "{}", text(&o.stderr));
    let v: Value = serde_json::from_slice(&o.stdout).unwrap();
    let reports = v["reports"].as_array().unwrap();
    assert_eq!(reports.len(), 1);
    assert_eq!(reports[0]["profile"], "portable");
}

#[test]
fn class_flag_selects_the_suites_of_a_claim() {
    let o = cr(&["run", "--builtin", "--class", "CC-1", "--json"]);
    assert_eq!(o.status.code(), Some(0), "{}", text(&o.stderr));
    let v: Value = serde_json::from_slice(&o.stdout).unwrap();
    let ids: Vec<&str> = v["reports"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["suite"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["codec-differential", "rfc8785"]);
}

#[test]
fn usage_errors_exit_two() {
    for args in [
        vec![],
        vec!["run"],
        vec!["run", "--builtin", "--suite", "no-such-suite"],
        vec!["run", "--builtin", "--profile", "strictest"],
        vec!["run", "--builtin", "--no-such-flag"],
        vec!["run", "--builtin", "--class", "CC-6c"],
        vec!["run", "--adapter"],
        vec!["run", "--builtin", "--adapter", "--", "true"],
        vec!["frobnicate"],
    ] {
        let o = cr(&args);
        assert_eq!(o.status.code(), Some(2), "{args:?}: {}", text(&o.stderr));
        assert!(
            o.stdout.is_empty(),
            "{args:?}: nothing on stdout for a usage error"
        );
    }
}

#[test]
fn an_adapter_that_cannot_start_is_an_environment_error() {
    let o = cr(&[
        "run",
        "--adapter",
        "--suite",
        "rfc8785",
        "--",
        "/nonexistent/cr-adapter",
    ]);
    assert_eq!(o.status.code(), Some(2), "{}", text(&o.stderr));
}

#[test]
fn a_missing_vector_directory_is_an_environment_error() {
    let o = cr(&["run", "--builtin", "--vectors", "/nonexistent/vectors"]);
    assert_eq!(o.status.code(), Some(2), "{}", text(&o.stderr));
}

#[test]
fn list_names_every_suite_and_verify_manifest_passes() {
    let o = cr(&["list", "--json"]);
    assert_eq!(o.status.code(), Some(0));
    let v: Value = serde_json::from_slice(&o.stdout).unwrap();
    let suites = v
        .as_array()
        .or_else(|| v["suites"].as_array())
        .expect("a list of suites");
    assert_eq!(suites.len(), classrupted_conformance::SUITES.len());
    let o = cr(&["verify-manifest"]);
    assert_eq!(o.status.code(), Some(0), "{}", text(&o.stderr));
}

#[cfg(unix)]
#[test]
fn an_adapter_that_does_not_speak_the_protocol_is_an_environment_error() {
    // `cat` echoes every request: valid JSON but no `ok`, so even `meta.hello` is unanswered
    let o = cr(&[
        "run",
        "--adapter",
        "--suite",
        "rfc8785",
        "--timeout-ms",
        "2000",
        "--",
        "cat",
    ]);
    assert_eq!(o.status.code(), Some(2), "{}", text(&o.stderr));
    assert!(
        text(&o.stderr).contains("meta.hello"),
        "{}",
        text(&o.stderr)
    );
}

#[cfg(unix)]
#[test]
fn an_adapter_that_gives_wrong_answers_exits_one() {
    let dir = std::path::PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("cli-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let script = dir.join("wrong.sh");
    std::fs::write(
        &script,
        r#"while IFS= read -r line; do
  id=${line#\{\"id\":}; id=${id%%,*}
  case "$line" in
    *meta.hello*) printf '{"id":%s,"ok":true,"result":{"adapter":"wrong"}}\n' "$id";;
    *) printf '{"id":%s,"ok":false,"error":{"code":"ALWAYS_WRONG"}}\n' "$id";;
  esac
done
"#,
    )
    .unwrap();
    let o = cr(&[
        "run",
        "--adapter",
        "--suite",
        "rfc8785",
        "--",
        "sh",
        script.to_str().unwrap(),
    ]);
    let _ = std::fs::remove_dir_all(&dir);
    assert_eq!(o.status.code(), Some(1), "{}", text(&o.stdout));
    let out = text(&o.stdout);
    assert!(
        out.contains("RESULT FAIL") && out.contains("rfc8785"),
        "{out}"
    );
}
