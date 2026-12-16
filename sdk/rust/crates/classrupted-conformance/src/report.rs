//! Results of a conformance run.

use crate::protocol::Profile;
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::fmt::Write as _;

/// How many failures a [`Report`] keeps verbatim (the rest are only counted).
pub const MAX_FAILURES_KEPT: usize = 25;

/// One failed case.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Failure {
    /// Vector case id.
    pub id: String,
    /// What differed (clipped).
    pub detail: String,
}

/// Outcome of one suite under one profile.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Report {
    /// Suite id.
    pub suite: String,
    /// Profile the suite ran under (`None` for profile-independent suites).
    pub profile: Option<Profile>,
    /// Advisory suites cover *Proposed* behaviour; they are reported like any other but are not
    /// part of a conformance claim.
    pub advisory: bool,
    /// Cases attempted: `passed + failed + skipped`.
    pub total: usize,
    /// Cases whose answer matched (includes `annotated`).
    pub passed: usize,
    /// Cases whose answer differed, or that produced no answer.
    pub failed: usize,
    /// Cases not run or not decidable (see `skip_reasons`).
    pub skipped: usize,
    /// Subset of `skipped`: the adapter answered `ADAPTER_UNSUPPORTED`.
    pub unsupported: usize,
    /// Subset of `passed`: the answer matched a documented annotation (a vector's
    /// `non_reproducible` / `divergence` / `uri_failclosed` / legacy `createdAt` entry) instead of
    /// the primary expectation.
    pub annotated: usize,
    /// Reason text to count of skipped cases.
    pub skip_reasons: BTreeMap<String, usize>,
    /// The first failures.
    pub failures: Vec<Failure>,
    /// Failures beyond [`MAX_FAILURES_KEPT`].
    pub failures_omitted: usize,
    /// Set when the suite was abandoned (too many timeouts, adapter gone).
    pub aborted: Option<String>,
    /// Wall-clock milliseconds spent in the suite.
    pub elapsed_ms: u128,
}

impl Report {
    /// An empty report.
    pub fn new(suite: &str, profile: Option<Profile>, advisory: bool) -> Self {
        Self {
            suite: suite.to_owned(),
            profile,
            advisory,
            total: 0,
            passed: 0,
            failed: 0,
            skipped: 0,
            unsupported: 0,
            annotated: 0,
            skip_reasons: BTreeMap::new(),
            failures: Vec::new(),
            failures_omitted: 0,
            aborted: None,
            elapsed_ms: 0,
        }
    }

    /// Records a case that matched its primary expectation.
    pub fn pass(&mut self) {
        self.total += 1;
        self.passed += 1;
    }

    /// Records a case that matched a documented annotation instead.
    pub fn pass_annotated(&mut self) {
        self.total += 1;
        self.passed += 1;
        self.annotated += 1;
    }

    /// Records a failed case.
    pub fn fail(&mut self, id: &str, detail: String) {
        self.total += 1;
        self.failed += 1;
        if self.failures.len() < MAX_FAILURES_KEPT {
            self.failures.push(Failure {
                id: id.to_owned(),
                detail,
            });
        } else {
            self.failures_omitted += 1;
        }
    }

    /// Records a skipped case.
    pub fn skip(&mut self, reason: &str, unsupported: bool) {
        self.total += 1;
        self.skipped += 1;
        if unsupported {
            self.unsupported += 1;
        }
        *self.skip_reasons.entry(reason.to_owned()).or_insert(0) += 1;
    }

    /// `true` if the suite supports a conformance claim: no failures, nothing skipped for lack of
    /// support, at least one case passed and the run was not abandoned. Cases the vectors
    /// themselves exclude (`excluded:` skips) do not count against the claim.
    pub fn ok(&self) -> bool {
        self.failed == 0 && self.unsupported == 0 && self.passed > 0 && self.aborted.is_none()
    }

    /// JSON form (stable member names; used by `--json`).
    pub fn to_json(&self) -> Value {
        let mut m = Map::new();
        m.insert("suite".into(), json!(self.suite));
        m.insert("profile".into(), json!(self.profile.map(Profile::as_str)));
        m.insert("advisory".into(), json!(self.advisory));
        m.insert("total".into(), json!(self.total));
        m.insert("passed".into(), json!(self.passed));
        m.insert("failed".into(), json!(self.failed));
        m.insert("skipped".into(), json!(self.skipped));
        m.insert("unsupported".into(), json!(self.unsupported));
        m.insert("annotated".into(), json!(self.annotated));
        m.insert("skipReasons".into(), json!(self.skip_reasons));
        m.insert(
            "failures".into(),
            Value::Array(
                self.failures
                    .iter()
                    .map(|f| json!({ "id": f.id, "detail": f.detail }))
                    .collect(),
            ),
        );
        m.insert("failuresOmitted".into(), json!(self.failures_omitted));
        m.insert("aborted".into(), json!(self.aborted));
        m.insert("elapsedMs".into(), json!(self.elapsed_ms));
        m.insert("ok".into(), json!(self.ok()));
        Value::Object(m)
    }
}

/// Everything a run produced.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunSummary {
    /// `builtin` or `adapter`.
    pub mode: String,
    /// What the adapter said about itself (`meta.hello`), if anything.
    pub implementation: Option<String>,
    /// Vector directory used.
    pub vectors_dir: String,
    /// SHA-256 (hex) of `manifest.json`, `None` if the manifest check was skipped.
    pub manifest_sha256: Option<String>,
    /// One report per (suite, profile).
    pub reports: Vec<Report>,
}

impl RunSummary {
    /// `true` only if every report is [`Report::ok`].
    pub fn ok(&self) -> bool {
        !self.reports.is_empty() && self.reports.iter().all(Report::ok)
    }

    /// JSON form.
    pub fn to_json(&self) -> Value {
        json!({
            "tool": "cr-conformance",
            "toolVersion": env!("CARGO_PKG_VERSION"),
            "mode": self.mode,
            "implementation": self.implementation,
            "vectorsDir": self.vectors_dir,
            "manifestSha256": self.manifest_sha256,
            "ok": self.ok(),
            "reports": self.reports.iter().map(Report::to_json).collect::<Vec<_>>(),
        })
    }

    /// Human-readable table plus the first failures of each failing suite.
    pub fn to_text(&self) -> String {
        let mut s = String::new();
        let _ = writeln!(
            s,
            "cr-conformance {} mode={} implementation={}",
            env!("CARGO_PKG_VERSION"),
            self.mode,
            self.implementation.as_deref().unwrap_or("-")
        );
        let _ = writeln!(s, "vectors: {}", self.vectors_dir);
        let _ = writeln!(
            s,
            "{:<28} {:<9} {:>6} {:>6} {:>6} {:>7} {:>9} {:>8}  status",
            "suite", "profile", "total", "pass", "fail", "skipped", "annotated", "ms"
        );
        for r in &self.reports {
            let _ = writeln!(
                s,
                "{:<28} {:<9} {:>6} {:>6} {:>6} {:>7} {:>9} {:>8}  {}{}",
                r.suite,
                r.profile.map_or("-", Profile::as_str),
                r.total,
                r.passed,
                r.failed,
                r.skipped,
                r.annotated,
                r.elapsed_ms,
                if r.ok() { "OK" } else { "FAIL" },
                if r.advisory { " (advisory)" } else { "" },
            );
        }
        for r in self.reports.iter().filter(|r| !r.ok()) {
            if let Some(why) = &r.aborted {
                let _ = writeln!(s, "! {} aborted: {why}", r.suite);
            }
            if r.unsupported > 0 {
                let _ = writeln!(
                    s,
                    "! {}: {} case(s) unsupported by the adapter",
                    r.suite, r.unsupported
                );
            }
            for f in r.failures.iter().take(5) {
                let _ = writeln!(
                    s,
                    "! {} [{}] {}: {}",
                    r.suite,
                    r.profile.map_or("-", Profile::as_str),
                    f.id,
                    f.detail
                );
            }
            let more = r.failed.saturating_sub(5);
            if more > 0 {
                let _ = writeln!(s, "! {}: ... {more} more failure(s)", r.suite);
            }
        }
        let _ = writeln!(s, "RESULT {}", if self.ok() { "PASS" } else { "FAIL" });
        s
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counters_and_claim_rule() {
        let mut r = Report::new("s", Some(Profile::Compat), false);
        assert!(!r.ok(), "an empty suite supports no claim");
        r.pass();
        r.pass_annotated();
        r.skip("excluded: type_violation", false);
        assert_eq!((r.total, r.passed, r.annotated, r.skipped), (3, 2, 1, 1));
        assert!(r.ok(), "vector-declared exclusions do not void a claim");
        r.skip("unsupported: op x", true);
        assert!(!r.ok(), "unsupported ops void it");
    }

    #[test]
    fn failures_are_capped() {
        let mut r = Report::new("s", None, false);
        for i in 0..40 {
            r.fail(&format!("c{i}"), "d".into());
        }
        assert_eq!(r.failed, 40);
        assert_eq!(r.failures.len(), MAX_FAILURES_KEPT);
        assert_eq!(r.failures_omitted, 15);
        assert!(!r.ok());
        assert_eq!(r.to_json()["failed"], 40);
    }
}
