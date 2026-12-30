//! Suite definitions and the run driver.
//!
//! A *suite* reads one or more vector files, turns every case into an adapter-protocol request,
//! and compares the answer with the vector's expectation. The comparison logic is deliberately
//! thin: expectations come from the vectors, never from the SDK under test.
//!
//! Operation names, input shapes and comparison rules are specified in
//! `protocol/conformance/ADAPTER-PROTOCOL.md`; the functions here implement that text.

mod catalog;
mod chain;
mod codec;
mod constants;
mod crypto;
mod envelope;
mod matching;
mod request;

pub use catalog::ErrorCatalog;

use crate::manifest::{VectorError, VectorStore};
use crate::protocol::{Adapter, Answer, CallError, Profile, Request, ERR_UNSUPPORTED};
use crate::report::{Report, RunSummary};
use crate::util::clip;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::Instant;

/// How many consecutive answerless requests abandon a suite.
const MAX_CONSECUTIVE_FAILURES: u32 = 5;

/// What one case concluded.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Verdict {
    /// The answer matched the primary expectation.
    Pass,
    /// The answer matched a documented annotation (counted as passed and as annotated).
    Annotated,
    /// The answer differed.
    Fail(String),
}

impl Verdict {
    /// `Pass` for `Ok`, `Fail` for `Err`.
    pub fn of(r: Result<(), String>) -> Self {
        match r {
            Ok(()) => Verdict::Pass,
            Err(m) => Verdict::Fail(m),
        }
    }
}

/// Shared inputs of every suite.
pub struct Context {
    /// Verified vector files.
    pub store: VectorStore,
    /// Require the *documented* verdict of every annotation (`non_reproducible[].rust`,
    /// `uri_failclosed`, known reason gaps) instead of accepting either side. The in-process
    /// SDK is held to this; a third-party implementation need not be.
    pub strict_annotations: bool,
    /// Where `error-codes.json` is read from (default `<vectors>/../schemas/error-codes.json`).
    pub catalog_path: Option<PathBuf>,
}

impl Context {
    /// A context over `store`, lenient about annotations.
    pub fn new(store: VectorStore) -> Self {
        Self {
            store,
            strict_annotations: false,
            catalog_path: None,
        }
    }

    pub(crate) fn load(&self, rel: &str) -> Result<Value, String> {
        self.store.load(rel).map_err(|e: VectorError| e.to_string())
    }

    pub(crate) fn catalog(&self) -> Result<ErrorCatalog, String> {
        let path = self
            .catalog_path
            .clone()
            .unwrap_or_else(|| self.store.dir().join("../schemas/error-codes.json"));
        ErrorCatalog::load(&path)
    }
}

/// Sends the cases of one (suite, profile) run and tallies the answers.
pub struct Runner<'a> {
    adapter: &'a mut dyn Adapter,
    /// The report being built.
    pub report: Report,
    suite: &'static str,
    profile: Option<Profile>,
    next_id: u64,
    failures_in_a_row: u32,
    strict: bool,
}

impl<'a> Runner<'a> {
    fn new(
        adapter: &'a mut dyn Adapter,
        def: &SuiteDef,
        profile: Option<Profile>,
        strict: bool,
        first_id: u64,
    ) -> Self {
        Self {
            adapter,
            report: Report::new(def.id, profile, def.advisory),
            suite: def.id,
            profile,
            next_id: first_id,
            failures_in_a_row: 0,
            strict,
        }
    }

    /// The profile of this run.
    pub fn profile(&self) -> Option<Profile> {
        self.profile
    }

    /// `true` if annotations must match the documented verdict exactly.
    pub fn strict(&self) -> bool {
        self.strict
    }

    /// `true` once the suite has been abandoned; suites stop sending requests.
    pub fn aborted(&self) -> bool {
        self.report.aborted.is_some()
    }

    /// Records a case the vectors themselves exclude (it does not void a claim).
    pub fn excluded(&mut self, reason: &str) {
        self.report.skip(&format!("excluded: {reason}"), false);
    }

    /// Sends one request and records the verdict of `check` (or the failure to get an answer).
    pub fn case(
        &mut self,
        id: &str,
        op: &str,
        input: Value,
        check: impl FnOnce(&Answer) -> Verdict,
    ) {
        if self.aborted() {
            return;
        }
        let request = Request {
            id: self.next_id,
            suite: self.suite.to_owned(),
            op: op.to_owned(),
            profile: self.profile,
            input,
        };
        self.next_id += 1;
        match self.adapter.call(&request) {
            Ok(answer) => {
                self.failures_in_a_row = 0;
                match answer.adapter_failure() {
                    Some(ERR_UNSUPPORTED) => {
                        self.report.skip(&format!("unsupported: {op}"), true);
                    }
                    Some(code) => {
                        let msg = answer
                            .error()
                            .and_then(|e| e.get("message"))
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        self.report.fail(id, format!("adapter error {code}: {msg}"));
                    }
                    None => match check(&answer) {
                        Verdict::Pass => self.report.pass(),
                        Verdict::Annotated => self.report.pass_annotated(),
                        Verdict::Fail(m) => self.report.fail(id, clip(&m, 600)),
                    },
                }
            }
            Err(e) => {
                self.report.fail(id, e.to_string());
                self.failures_in_a_row += 1;
                if matches!(e, CallError::Spawn(_)) {
                    self.report.aborted = Some(e.to_string());
                } else if self.failures_in_a_row >= MAX_CONSECUTIVE_FAILURES {
                    self.report.aborted = Some(format!(
                        "{MAX_CONSECUTIVE_FAILURES} consecutive requests without an answer (last: {e})"
                    ));
                }
            }
        }
    }
}

/// Static description of a suite.
pub struct SuiteDef {
    /// Suite id (`--suite` argument and report name).
    pub id: &'static str,
    /// Vector files (relative to the vector directory) the suite reads.
    pub files: &'static [&'static str],
    /// CR-PROTO documents whose rules the suite exercises.
    pub specs: &'static [&'static str],
    /// Conformance class of CR-PROTO-0001 section 7.
    pub class: &'static str,
    /// `true` if the result depends on the profile (the suite then runs once per profile).
    pub profiled: bool,
    /// Advisory suites check *Proposed* behaviour and are outside the default selection.
    pub advisory: bool,
    run: fn(&Context, &mut Runner<'_>) -> Result<(), String>,
}

macro_rules! suite {
    ($id:literal, [$($f:literal),+], [$($s:literal),+], $class:literal, $profiled:expr, $advisory:expr, $run:path) => {
        SuiteDef {
            id: $id,
            files: &[$($f),+],
            specs: &[$($s),+],
            class: $class,
            profiled: $profiled,
            advisory: $advisory,
            run: $run,
        }
    };
}

/// Every suite, in run order.
pub const SUITES: &[SuiteDef] = &[
    suite!(
        "codec-differential",
        ["crypto/codec-differential.json"],
        ["CR-PROTO-0002"],
        "CC-1",
        false,
        false,
        codec::codec_differential
    ),
    suite!(
        "rfc8785",
        ["federation/rfc8785.json"],
        ["CR-PROTO-0002"],
        "CC-1",
        false,
        false,
        codec::rfc8785
    ),
    suite!(
        "rfc8032",
        ["federation/rfc8032.json"],
        ["CR-PROTO-0003"],
        "CC-2",
        false,
        false,
        crypto::rfc8032
    ),
    suite!(
        "ed25519-strict",
        ["crypto/ed25519-strict.json"],
        ["CR-PROTO-0003"],
        "CC-2",
        false,
        false,
        crypto::ed25519_strict
    ),
    suite!(
        "did-key",
        ["crypto/did-key.json"],
        ["CR-PROTO-0003"],
        "CC-2",
        false,
        false,
        crypto::did_key
    ),
    suite!(
        "ts-constants",
        ["crypto/ts-constants.json"],
        ["CR-PROTO-0003"],
        "CC-3",
        false,
        false,
        constants::ts_constants
    ),
    suite!(
        "created-at-differential",
        ["federation/created-at-differential.json"],
        ["CR-PROTO-0003"],
        "CC-3",
        true,
        false,
        envelope::created_at
    ),
    suite!(
        "envelope-golden",
        ["federation/envelope-golden.json"],
        ["CR-PROTO-0003"],
        "CC-3",
        true,
        false,
        envelope::golden
    ),
    suite!(
        "envelope-golden-sign",
        ["federation/envelope-golden.json"],
        ["CR-PROTO-0003"],
        "CC-4",
        true,
        false,
        envelope::golden_sign
    ),
    suite!(
        "envelope-differential",
        ["federation/envelope-differential.json"],
        ["CR-PROTO-0003", "CR-PROTO-0002"],
        "CC-3",
        true,
        false,
        envelope::differential
    ),
    suite!(
        "envelope-sign-differential",
        ["federation/envelope-sign-differential.json"],
        ["CR-PROTO-0003"],
        "CC-4",
        true,
        false,
        envelope::sign_differential
    ),
    suite!(
        "rfc9421",
        ["federation/rfc9421.json", "federation/envelope-golden.json"],
        ["CR-PROTO-0008"],
        "CC-5",
        false,
        false,
        request::golden
    ),
    suite!(
        "rfc9421-differential",
        ["federation/rfc9421-differential.json"],
        ["CR-PROTO-0008"],
        "CC-5",
        false,
        false,
        request::differential
    ),
    suite!(
        "ts-constants-request",
        ["crypto/ts-constants.json"],
        ["CR-PROTO-0008"],
        "CC-5",
        false,
        false,
        constants::ts_constants_request
    ),
    suite!(
        "mutiny-cycle-discovery",
        ["matching/cycle-discovery.json"],
        ["CR-PROTO-0004"],
        "CC-6a",
        false,
        false,
        matching::cycles
    ),
    suite!(
        "blindmatch-local-matcher",
        ["blindmatch/local-matcher.json"],
        ["CR-PROTO-0005"],
        "CC-6b",
        false,
        false,
        matching::local
    ),
    suite!(
        "envelope-reasons",
        ["federation/envelope-differential.json"],
        ["CR-PROTO-0002"],
        "CC-3",
        true,
        true,
        envelope::reasons
    ),
    suite!(
        "chain-order",
        ["federation/chain-order.json"],
        ["CR-PROTO-0003"],
        "CC-3",
        false,
        true,
        chain::chain_order
    ),
    suite!(
        "did-key-strict",
        ["crypto/did-key-strict.json"],
        ["CR-PROTO-0003"],
        "CC-2",
        false,
        true,
        crypto::did_key_strict
    ),
];

const CC1: &[&str] = &["codec-differential", "rfc8785"];
const CC2: &[&str] = &["rfc8032", "ed25519-strict", "did-key"];
const CC3: &[&str] = &[
    "codec-differential",
    "rfc8785",
    "rfc8032",
    "ed25519-strict",
    "did-key",
    "ts-constants",
    "created-at-differential",
    "envelope-golden",
    "envelope-differential",
];
const CC4: &[&str] = &[
    "codec-differential",
    "rfc8785",
    "rfc8032",
    "ed25519-strict",
    "did-key",
    "ts-constants",
    "created-at-differential",
    "envelope-golden",
    "envelope-differential",
    "envelope-golden-sign",
    "envelope-sign-differential",
];
const CC5: &[&str] = &[
    "rfc8032",
    "ed25519-strict",
    "did-key",
    "ts-constants-request",
    "rfc9421",
    "rfc9421-differential",
];

/// The suites a claim for conformance class `class` (CR-PROTO-0001 section 7) needs, with the
/// classes it depends on. `None` for a class without vectors (CC-6c) or an unknown name.
pub fn class_suites(class: &str) -> Option<&'static [&'static str]> {
    match class {
        "CC-1" => Some(CC1),
        "CC-2" => Some(CC2),
        "CC-3" => Some(CC3),
        "CC-4" => Some(CC4),
        "CC-5" => Some(CC5),
        "CC-6a" => Some(&["mutiny-cycle-discovery"]),
        "CC-6b" => Some(&["blindmatch-local-matcher"]),
        _ => None,
    }
}

/// Looks a suite up by id.
pub fn find_suite(id: &str) -> Option<&'static SuiteDef> {
    SUITES.iter().find(|s| s.id == id)
}

/// Which suites and profiles to run.
#[derive(Clone, Debug, Default)]
pub struct Selection {
    /// Suite ids; empty selects every non-advisory suite. `all` selects every suite.
    pub suites: Vec<String>,
    /// Restrict profiled suites to one profile.
    pub profile: Option<Profile>,
}

/// Why a run could not start.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RunError {
    /// `--suite` named something that does not exist.
    UnknownSuite(String),
    /// The adapter did not answer the opening `meta.hello` request (it cannot be started, died,
    /// timed out or wrote something that is not a response line).
    AdapterUnavailable(String),
}

impl std::fmt::Display for RunError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RunError::UnknownSuite(s) => {
                write!(f, "unknown suite `{s}` (see `cr-conformance list`)")
            }
            RunError::AdapterUnavailable(m) => {
                write!(f, "adapter did not answer `meta.hello`: {m}")
            }
        }
    }
}

impl std::error::Error for RunError {}

/// Resolves a [`Selection`] to suite definitions.
pub fn resolve(sel: &Selection) -> Result<Vec<&'static SuiteDef>, RunError> {
    if sel.suites.is_empty() {
        return Ok(SUITES.iter().filter(|s| !s.advisory).collect());
    }
    let mut out: Vec<&'static SuiteDef> = Vec::new();
    for name in &sel.suites {
        let wanted: Vec<&'static SuiteDef> = if name == "all" {
            SUITES.iter().collect()
        } else {
            vec![find_suite(name).ok_or_else(|| RunError::UnknownSuite(name.clone()))?]
        };
        for def in wanted {
            if !out.iter().any(|d| d.id == def.id) {
                out.push(def);
            }
        }
    }
    Ok(out)
}

/// Runs the selected suites against `adapter`.
pub fn run(
    ctx: &Context,
    adapter: &mut dyn Adapter,
    sel: &Selection,
    mode: &str,
) -> Result<RunSummary, RunError> {
    let defs = resolve(sel)?;
    let hello = adapter.call(&Request {
        id: 0,
        suite: "meta".into(),
        op: "meta.hello".into(),
        profile: None,
        input: json!({ "protocol": crate::protocol::ADAPTER_PROTOCOL_VERSION }),
    });
    if let Err(e) = &hello {
        return Err(RunError::AdapterUnavailable(e.to_string()));
    }
    let implementation = match &hello {
        Ok(Answer::Ok(r)) => r.get("adapter").and_then(Value::as_str).map(|name| {
            match r.get("version").and_then(Value::as_str) {
                Some(v) => format!("{name} {v}"),
                None => name.to_owned(),
            }
        }),
        _ => None,
    };
    let mut reports = Vec::new();
    let mut next_id = 1_u64;
    for def in defs {
        let profiles: Vec<Option<Profile>> = if def.profiled {
            match sel.profile {
                Some(p) => vec![Some(p)],
                None => Profile::ALL.iter().map(|p| Some(*p)).collect(),
            }
        } else {
            vec![None]
        };
        for profile in profiles {
            let mut runner = Runner::new(adapter, def, profile, ctx.strict_annotations, next_id);
            let started = Instant::now();
            if let Err(why) = (def.run)(ctx, &mut runner) {
                runner.report.aborted = Some(why);
            }
            runner.report.elapsed_ms = started.elapsed().as_millis();
            next_id = runner.next_id;
            reports.push(runner.report);
        }
    }
    Ok(RunSummary {
        mode: mode.to_owned(),
        implementation,
        vectors_dir: ctx.store.dir().display().to_string(),
        manifest_sha256: ctx.store.manifest().map(|m| m.sha256.clone()),
        reports,
    })
}

// ---- helpers shared by the suite files ---------------------------------------------------------

/// A string member, `""` if absent.
pub(crate) fn s<'v>(v: &'v Value, k: &str) -> &'v str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}

/// An array member, empty if absent.
pub(crate) fn a<'v>(v: &'v Value, k: &str) -> &'v [Value] {
    v.get(k)
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

/// The result object of a success, or why there is none.
pub(crate) fn result_of(ans: &Answer) -> Result<&Value, String> {
    match ans {
        Answer::Ok(r) => Ok(r),
        Answer::Err(e) => Err(format!(
            "expected success, adapter returned error {}",
            clip(e, 200)
        )),
    }
}

/// `true` for an error answer carrying `code` (or any non-adapter code if `code` is `None`).
pub(crate) fn is_error(ans: &Answer, code: Option<&str>) -> Result<(), String> {
    match (ans, code) {
        (Answer::Ok(r), _) => Err(format!(
            "expected an error, adapter returned success {}",
            clip(r, 200)
        )),
        (Answer::Err(_), None) => Ok(()),
        (Answer::Err(_), Some(want)) => match ans.code() {
            Some(got) if got == want => Ok(()),
            got => Err(format!("expected error code {want}, got {got:?}")),
        },
    }
}

/// Equality of one string member of the result.
pub(crate) fn same_str(r: &Value, k: &str, want: &str) -> Result<(), String> {
    match r.get(k).and_then(Value::as_str) {
        Some(got) if got == want => Ok(()),
        got => Err(format!(
            "`{k}`: expected {}, got {}",
            clip(&want, 120),
            clip(&got.unwrap_or("<missing>"), 120)
        )),
    }
}

/// Equality of one boolean member of the result.
pub(crate) fn same_bool(r: &Value, k: &str, want: bool) -> Result<(), String> {
    match r.get(k).and_then(Value::as_bool) {
        Some(got) if got == want => Ok(()),
        got => Err(format!("`{k}`: expected {want}, got {got:?}")),
    }
}

/// `(path, code)` pairs of an error answer's `fields` member (absent means empty).
pub(crate) fn error_fields(ans: &Answer) -> Vec<(String, String)> {
    ans.error()
        .map(|e| a(e, "fields"))
        .unwrap_or(&[])
        .iter()
        .map(|f| (s(f, "path").to_owned(), s(f, "code").to_owned()))
        .collect()
}
