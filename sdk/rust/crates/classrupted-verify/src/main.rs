//! `cr-verify`: verify audit evidence files and bare audit logs offline.
//!
//! Reads the files named on the command line and nothing else: no network, no environment
//! variables, and it never writes a file. The rules are those of `classrupted-audit`.
#![forbid(unsafe_code)]

mod args;
mod render;

use args::{shown, Args, Flag};
use classrupted_audit::{
    hash_entry, inspect_with_limits, verify_legacy, EvidenceLimits, EvidenceVerifier, Report,
    TrustPolicy, Verdict,
};
use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::io::{Read, Write};
use std::process::ExitCode;

const USAGE: &str = "\
cr-verify: verify audit evidence offline.

USAGE
  cr-verify evidence FILE|- [--trust FILE] [--held FILE ...] [--json] [--max-bytes N] [--max-lines N]
  cr-verify log --entries FILE|- [--checkpoints FILE] [--trust FILE] [--held FILE ...] [--json] [--max-bytes N]
  cr-verify inspect FILE|- [--json] [--max-bytes N] [--max-lines N]
  cr-verify hash-entry FILE|- [--json] [--max-bytes N]
  cr-verify --version | --help

OPTIONS
  --trust FILE        trust policy: the keys you pin and the checkpoints you hold. Without it
                      nothing is trusted and the result is never `verified`
  --held FILE         a checkpoint you obtained earlier through another channel, or a JSON array
                      of them; added to the policy (repeatable)
  --entries FILE|-    audit entries as JSON Lines or one JSON array (`-` reads standard input)
  --checkpoints FILE  a JSON array of checkpoints, by rising seqTo
  --json              print deterministic canonical JSON output
  --max-bytes N       refuse any input larger than N bytes (default 1073741824)
  --max-lines N       cap evidence container lines at N (1..=2000000, default 2000000)

EXIT STATUS
  0  verified (inspect: the file could be read; hash-entry: the stated hash is right)
  1  failed
  2  usage or environment error; there is no result
  3  consistent only: nothing you pinned vouches for all records
";

const DEFAULT_MAX_BYTES: u64 = 1 << 30;
const STREAM_CHUNK_BYTES: usize = 64 * 1024;

const FAILED: u8 = 1;
const USAGE_ERROR: u8 = 2;
const CONSISTENT_ONLY: u8 = 3;

/// What to print on standard output, and the exit status if that succeeds.
struct Outcome {
    text: String,
    code: ExitCode,
}

impl Outcome {
    fn new(text: String, code: impl Into<ExitCode>) -> Self {
        Self {
            text,
            code: code.into(),
        }
    }
}

fn main() -> ExitCode {
    // A verdict that did not reach its reader must not look like a success.
    let written = |o: &Outcome| {
        let mut out = std::io::stdout().lock();
        out.write_all(o.text.as_bytes()).and_then(|()| out.flush())
    };
    match run(std::env::args_os().skip(1)) {
        Ok(outcome) => match written(&outcome) {
            Ok(()) => outcome.code,
            Err(e) => fail(&format!("cannot write the result: {e}")),
        },
        Err(message) => fail(&message),
    }
}

fn fail(message: &str) -> ExitCode {
    // If standard error is gone too, the exit status is all that is left.
    let _ = writeln!(
        std::io::stderr(),
        "error: {message}\nTry `cr-verify --help`."
    );
    ExitCode::from(USAGE_ERROR)
}

fn run(mut args: impl Iterator<Item = OsString>) -> Result<Outcome, String> {
    let command = args.next().ok_or("missing command")?;
    match command.to_str() {
        Some("evidence") => evidence(args),
        Some("log") => log(args),
        Some("inspect") => inspect_file(args),
        Some("hash-entry") => hash_one_entry(args),
        Some("--help" | "-h" | "help") => Ok(Outcome::new(USAGE.into(), ExitCode::SUCCESS)),
        Some("--version") => Ok(Outcome::new(
            format!("cr-verify {}\n", env!("CARGO_PKG_VERSION")),
            ExitCode::SUCCESS,
        )),
        _ => Err(format!("unknown command `{}`", shown(&command))),
    }
}

fn evidence(args: impl Iterator<Item = OsString>) -> Result<Outcome, String> {
    let args = Args::parse(
        args,
        &[
            Flag::Trust,
            Flag::Held,
            Flag::Json,
            Flag::MaxBytes,
            Flag::MaxLines,
        ],
    )?;
    let file = args.file()?;
    reject_multiple_stdin(
        std::iter::once(file)
            .chain(args.trust.as_deref())
            .chain(args.held.iter().map(OsString::as_os_str)),
    )?;
    let policy = trust_policy(&args)?;
    let limits = EvidenceLimits {
        max_lines: args.max_lines,
        ..EvidenceLimits::FORMAT_DEFAULT
    };
    let report = if file == "-" {
        stream_evidence(
            std::io::stdin().lock(),
            file,
            args.max_bytes,
            limits,
            &policy,
        )?
    } else {
        let reader = File::open(file).map_err(|e| format!("cannot read `{}`: {e}", shown(file)))?;
        stream_evidence(reader, file, args.max_bytes, limits, &policy)?
    };
    reported(&report, args.json)
}

fn log(args: impl Iterator<Item = OsString>) -> Result<Outcome, String> {
    let args = Args::parse(
        args,
        &[
            Flag::Entries,
            Flag::Checkpoints,
            Flag::Trust,
            Flag::Held,
            Flag::Json,
            Flag::MaxBytes,
        ],
    )?;
    args.no_file()?;
    let entries_path = args.entries.as_deref().ok_or("log needs --entries FILE")?;
    reject_multiple_stdin(
        std::iter::once(entries_path)
            .chain(args.checkpoints.as_deref())
            .chain(args.trust.as_deref())
            .chain(args.held.iter().map(OsString::as_os_str)),
    )?;
    let policy = trust_policy(&args)?;
    let entries = read_operand(entries_path, args.max_bytes)?;
    let checkpoints = args
        .checkpoints
        .as_deref()
        .map(|path| read_file(path, args.max_bytes))
        .transpose()?;
    let report = verify_legacy(&entries, checkpoints.as_deref(), &policy)
        .map_err(|e| format!("cannot read the log: {e}"))?;
    reported(&report, args.json)
}

fn inspect_file(args: impl Iterator<Item = OsString>) -> Result<Outcome, String> {
    let args = Args::parse(args, &[Flag::Json, Flag::MaxBytes, Flag::MaxLines])?;
    let input = read_operand(args.file()?, args.max_bytes)?;
    let limits = EvidenceLimits {
        max_lines: args.max_lines,
        ..EvidenceLimits::FORMAT_DEFAULT
    };
    match inspect_with_limits(&input, limits) {
        Ok(inspection) => {
            let text = if args.json {
                render::inspection_json(&inspection)?
            } else {
                render::inspection(&inspection)
            };
            Ok(Outcome::new(text, ExitCode::SUCCESS))
        }
        Err(failure) => {
            let text = if args.json {
                render::unreadable_json(&failure)?
            } else {
                render::unreadable(&failure)
            };
            Ok(Outcome::new(text, FAILED))
        }
    }
}

fn hash_one_entry(args: impl Iterator<Item = OsString>) -> Result<Outcome, String> {
    let args = Args::parse(args, &[Flag::Json, Flag::MaxBytes])?;
    let input = read_operand(args.file()?, args.max_bytes)?;
    let hash = hash_entry(&input).map_err(|e| format!("cannot hash the input: {e}"))?;
    let code = if hash.matches() { 0 } else { FAILED };
    let text = if args.json {
        render::entry_hash_json(&hash)?
    } else {
        render::entry_hash(&hash)
    };
    Ok(Outcome::new(text, code))
}

fn reported(report: &Report, json: bool) -> Result<Outcome, String> {
    let text = if json {
        let mut text = report
            .to_canonical_json()
            .map_err(|e| format!("cannot encode the report: {e}"))?;
        text.push('\n');
        text
    } else {
        render::report(report)
    };
    let code = match report.verdict {
        Verdict::Verified => 0,
        Verdict::ConsistentOnly => CONSISTENT_ONLY,
        Verdict::Failed => FAILED,
    };
    Ok(Outcome::new(text, code))
}

fn reject_multiple_stdin<'a>(paths: impl IntoIterator<Item = &'a OsStr>) -> Result<(), String> {
    if paths.into_iter().filter(|p| *p == "-").count() > 1 {
        return Err("standard input (`-`) cannot be used more than once".into());
    }
    Ok(())
}

fn trust_policy(args: &Args) -> Result<TrustPolicy, String> {
    let mut policy = match &args.trust {
        None => TrustPolicy::empty(),
        Some(path) => TrustPolicy::parse(&read_file(path, args.max_bytes)?)
            .map_err(|e| format!("`{}`: {e}", shown(path)))?,
    };
    for path in &args.held {
        policy
            .hold_checkpoints(&read_file(path, args.max_bytes)?)
            .map_err(|e| format!("`{}`: {e}", shown(path)))?;
    }
    Ok(policy)
}

/// Streams evidence chunks into [`EvidenceVerifier::with_limits`], enforcing `max_bytes` and
/// failing fast on the first invalid line without reading or buffering the remainder.
fn stream_evidence(
    mut input: impl Read,
    name: &OsStr,
    max_bytes: u64,
    limits: EvidenceLimits,
    policy: &TrustPolicy,
) -> Result<Report, String> {
    let mut verifier = EvidenceVerifier::with_limits(limits);
    let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
    let mut total: u64 = 0;
    loop {
        let remaining = max_bytes.saturating_sub(total);
        let to_read =
            usize::try_from(remaining.saturating_add(1)).map_or(buf.len(), |n| n.min(buf.len()));
        let Some(slice) = buf.get_mut(..to_read) else {
            break;
        };
        let n = match input.read(slice) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(format!("cannot read `{}`: {e}", shown(name))),
        };
        let read_u64 = u64::try_from(n).unwrap_or(u64::MAX);
        total = total.saturating_add(read_u64);
        if total > max_bytes {
            return Err(format!(
                "`{}` is larger than {max_bytes} bytes (see --max-bytes)",
                shown(name)
            ));
        }
        let Some(chunk) = slice.get(..n) else {
            break;
        };
        if verifier.push(chunk).is_err() {
            break;
        }
    }
    Ok(verifier.finish(policy))
}

/// `-` is standard input.
fn read_operand(operand: &OsStr, max_bytes: u64) -> Result<Vec<u8>, String> {
    if operand == "-" {
        read_limited(std::io::stdin().lock(), operand, max_bytes)
    } else {
        read_file(operand, max_bytes)
    }
}

fn read_file(path: &OsStr, max_bytes: u64) -> Result<Vec<u8>, String> {
    let file = File::open(path).map_err(|e| format!("cannot read `{}`: {e}", shown(path)))?;
    read_limited(file, path, max_bytes)
}

/// Counts what is read rather than asking for the size: a pipe has none and a file can grow.
fn read_limited(input: impl Read, name: &OsStr, max_bytes: u64) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    let read = input
        .take(max_bytes.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|e| format!("cannot read `{}`: {e}", shown(name)))?;
    if u64::try_from(read).map_or(true, |read| read > max_bytes) {
        return Err(format!(
            "`{}` is larger than {max_bytes} bytes (see --max-bytes)",
            shown(name)
        ));
    }
    Ok(bytes)
}
