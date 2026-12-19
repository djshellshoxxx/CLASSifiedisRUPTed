//! `cr-conformance`: run the ClassRupted protocol vectors against the Rust SDK or any external
//! implementation. See `protocol/conformance/README.md`.

use classrupted_conformance::manifest::{locate_vectors, VectorStore};
use classrupted_conformance::protocol::Profile;
use classrupted_conformance::suites::{self, Context, Selection, SUITES};
use classrupted_conformance::{Adapter, BuiltinAdapter, ProcessAdapter};
use serde_json::json;
use std::io::Write;
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Duration;

const USAGE: &str = "\
cr-conformance: run the ClassRupted protocol vectors against an implementation.

USAGE
  cr-conformance run --builtin [OPTIONS]
  cr-conformance run --adapter [OPTIONS] -- <argv...>
  cr-conformance list [--json]
  cr-conformance verify-manifest [--vectors DIR]

RUN OPTIONS
  --builtin               test the in-process Rust SDK
  --adapter -- <argv...>  spawn <argv...> (no shell) and speak the JSON-Lines adapter protocol
  --suite NAME            run this suite (repeatable; `all` includes advisory suites).
                          Default: every non-advisory suite
  --class CC-n            run the suites a claim for that class needs, dependencies included
                          (CC-1..CC-5, CC-6a, CC-6b; repeatable, combines with --suite)
  --profile compat|portable
                          only this profile of the profiled suites (default: both)
  --vectors DIR           vector directory (default: $CR_VECTORS_DIR, else this checkout)
  --catalog FILE          error catalogue (default: <vectors>/../schemas/error-codes.json)
  --timeout-ms N          per-case timeout for --adapter (default 60000)
  --strict-annotations    require the documented verdict of annotated cases (default for --builtin)
  --lenient-annotations   accept the TypeScript verdict of annotated cases too (default for --adapter)
  --skip-manifest-check   do not verify vector files against manifest.json (development only)
  --json                  print one JSON document instead of the table

EXIT STATUS
  0  every selected suite passed (no failures, nothing unsupported, at least one case passed)
  1  at least one suite failed
  2  usage or environment error
";

struct RunArgs {
    builtin: bool,
    adapter_argv: Option<Vec<String>>,
    suites: Vec<String>,
    profile: Option<Profile>,
    vectors: Option<PathBuf>,
    catalog: Option<PathBuf>,
    timeout: Duration,
    strict: Option<bool>,
    skip_manifest: bool,
    json: bool,
}

fn out(text: &str) {
    let _ = std::io::stdout().write_all(text.as_bytes());
}

fn err(text: &str) {
    let _ = writeln!(std::io::stderr(), "{text}");
}

fn usage_error(msg: &str) -> ExitCode {
    err(&format!("error: {msg}\n\n{USAGE}"));
    ExitCode::from(2)
}

fn take_value(args: &mut impl Iterator<Item = String>, flag: &str) -> Result<String, String> {
    args.next().ok_or_else(|| format!("{flag} needs a value"))
}

fn parse_run(mut args: impl Iterator<Item = String>) -> Result<RunArgs, String> {
    let mut a = RunArgs {
        builtin: false,
        adapter_argv: None,
        suites: Vec::new(),
        profile: None,
        vectors: None,
        catalog: None,
        timeout: Duration::from_secs(60),
        strict: None,
        skip_manifest: false,
        json: false,
    };
    let mut adapter = false;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--builtin" => a.builtin = true,
            "--adapter" => adapter = true,
            "--" => {
                a.adapter_argv = Some(args.by_ref().collect());
                break;
            }
            "--suite" => {
                for name in take_value(&mut args, "--suite")?.split(',') {
                    a.suites.push(name.trim().to_owned());
                }
            }
            "--class" => {
                let v = take_value(&mut args, "--class")?;
                let suites = suites::class_suites(&v).ok_or_else(|| {
                    format!(
                        "unknown or vector-less conformance class `{v}` (CC-1..CC-5, CC-6a, CC-6b)"
                    )
                })?;
                a.suites.extend(suites.iter().map(|s| (*s).to_owned()));
            }
            "--profile" => {
                let v = take_value(&mut args, "--profile")?;
                a.profile =
                    Some(Profile::parse(&v).ok_or_else(|| format!("unknown profile `{v}`"))?);
            }
            "--vectors" => a.vectors = Some(PathBuf::from(take_value(&mut args, "--vectors")?)),
            "--catalog" => a.catalog = Some(PathBuf::from(take_value(&mut args, "--catalog")?)),
            "--timeout-ms" => {
                let v = take_value(&mut args, "--timeout-ms")?;
                let ms: u64 = v
                    .parse()
                    .map_err(|_| format!("--timeout-ms `{v}` is not a number"))?;
                a.timeout = Duration::from_millis(ms.max(1));
            }
            "--strict-annotations" => a.strict = Some(true),
            "--lenient-annotations" => a.strict = Some(false),
            "--skip-manifest-check" => a.skip_manifest = true,
            "--json" => a.json = true,
            other => return Err(format!("unknown option `{other}`")),
        }
    }
    match (a.builtin, adapter) {
        (true, false) => {
            if a.adapter_argv.is_some() {
                return Err("`--` is only meaningful with --adapter".into());
            }
        }
        (false, true) => {
            if a.adapter_argv.as_ref().is_none_or(Vec::is_empty) {
                return Err("--adapter needs the command after `--`".into());
            }
        }
        _ => return Err("choose exactly one of --builtin and --adapter".into()),
    }
    Ok(a)
}

fn cmd_run(args: impl Iterator<Item = String>) -> ExitCode {
    let a = match parse_run(args) {
        Ok(a) => a,
        Err(m) => return usage_error(&m),
    };
    let Some(dir) = locate_vectors(a.vectors.as_deref()) else {
        return usage_error("cannot find protocol/test-vectors (pass --vectors DIR)");
    };
    let store = match VectorStore::open(&dir, !a.skip_manifest) {
        Ok(s) => s,
        Err(e) => {
            err(&format!("error: {}: {e}", dir.display()));
            return ExitCode::from(2);
        }
    };
    let mut ctx = Context::new(store);
    ctx.catalog_path = a.catalog.clone();
    ctx.strict_annotations = a.strict.unwrap_or(a.builtin);
    let selection = Selection {
        suites: a.suites.clone(),
        profile: a.profile,
    };

    let result = match &a.adapter_argv {
        None => {
            let mut adapter = BuiltinAdapter;
            suites::run(&ctx, &mut adapter, &selection, "builtin")
        }
        Some(argv) => {
            let mut adapter = match ProcessAdapter::new(argv.clone(), a.timeout) {
                Ok(p) => p,
                Err(m) => return usage_error(&m),
            };
            let r = suites::run(
                &ctx,
                &mut adapter as &mut dyn Adapter,
                &selection,
                "adapter",
            );
            adapter.shutdown(Duration::from_secs(2));
            r
        }
    };
    let summary = match result {
        Ok(s) => s,
        Err(e) => {
            err(&format!("error: {e}"));
            return ExitCode::from(2);
        }
    };
    if a.json {
        out(&format!("{}\n", summary.to_json()));
    } else {
        out(&summary.to_text());
    }
    if summary.ok() {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    }
}

fn cmd_list(args: impl Iterator<Item = String>) -> ExitCode {
    let json_out = args.into_iter().any(|a| a == "--json");
    if json_out {
        let v: Vec<_> = SUITES
            .iter()
            .map(|s| {
                json!({
                    "id": s.id, "class": s.class, "specs": s.specs, "files": s.files,
                    "profiled": s.profiled, "advisory": s.advisory,
                })
            })
            .collect();
        out(&format!("{}\n", json!(v)));
    } else {
        let mut text = format!(
            "{:<28} {:<9} {:<9} {:<26} files\n",
            "suite", "class", "profiles", "specs"
        );
        for s in SUITES {
            text.push_str(&format!(
                "{:<28} {:<9} {:<9} {:<26} {}{}\n",
                s.id,
                s.class,
                if s.profiled { "both" } else { "-" },
                s.specs.join(","),
                s.files.join(","),
                if s.advisory { "  (advisory)" } else { "" },
            ));
        }
        out(&text);
    }
    ExitCode::SUCCESS
}

fn cmd_verify_manifest(mut args: impl Iterator<Item = String>) -> ExitCode {
    let mut vectors = None;
    while let Some(a) = args.next() {
        match a.as_str() {
            "--vectors" => match args.next() {
                Some(v) => vectors = Some(PathBuf::from(v)),
                None => return usage_error("--vectors needs a value"),
            },
            other => return usage_error(&format!("unknown option `{other}`")),
        }
    }
    let Some(dir) = locate_vectors(vectors.as_deref()) else {
        return usage_error("cannot find protocol/test-vectors (pass --vectors DIR)");
    };
    let store = match VectorStore::open(&dir, true) {
        Ok(s) => s,
        Err(e) => {
            err(&format!("error: {e}"));
            return ExitCode::from(2);
        }
    };
    match store.verify_all() {
        Ok(n) => {
            out(&format!(
                "{n} vector files match {}/manifest.json\n",
                dir.display()
            ));
            ExitCode::SUCCESS
        }
        Err(errors) => {
            for e in errors {
                err(&format!("MISMATCH {e}"));
            }
            ExitCode::from(1)
        }
    }
}

fn main() -> ExitCode {
    let mut args = std::env::args().skip(1);
    match args.next().as_deref() {
        Some("run") => cmd_run(args),
        Some("list") => cmd_list(args),
        Some("verify-manifest") => cmd_verify_manifest(args),
        Some("help" | "--help" | "-h") => {
            out(USAGE);
            ExitCode::SUCCESS
        }
        Some(other) => usage_error(&format!("unknown command `{other}`")),
        None => usage_error("missing command"),
    }
}
