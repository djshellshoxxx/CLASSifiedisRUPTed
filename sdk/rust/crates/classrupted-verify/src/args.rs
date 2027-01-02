//! Command-line arguments. Every option may be given once, except `--held`.

use classrupted_audit::EvidenceLimits;
use std::ffi::{OsStr, OsString};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Flag {
    Trust,
    Held,
    Entries,
    Checkpoints,
    Json,
    MaxBytes,
    MaxLines,
}

impl Flag {
    const ALL: [Self; 7] = [
        Self::Trust,
        Self::Held,
        Self::Entries,
        Self::Checkpoints,
        Self::Json,
        Self::MaxBytes,
        Self::MaxLines,
    ];

    const fn name(self) -> &'static str {
        match self {
            Self::Trust => "--trust",
            Self::Held => "--held",
            Self::Entries => "--entries",
            Self::Checkpoints => "--checkpoints",
            Self::Json => "--json",
            Self::MaxBytes => "--max-bytes",
            Self::MaxLines => "--max-lines",
        }
    }
}

pub(crate) struct Args {
    files: Vec<OsString>,
    pub(crate) trust: Option<OsString>,
    pub(crate) held: Vec<OsString>,
    pub(crate) entries: Option<OsString>,
    pub(crate) checkpoints: Option<OsString>,
    pub(crate) json: bool,
    pub(crate) max_bytes: u64,
    pub(crate) max_lines: u64,
}

impl Args {
    pub(crate) fn parse(
        mut args: impl Iterator<Item = OsString>,
        allowed: &[Flag],
    ) -> Result<Self, String> {
        let mut parsed = Self {
            files: Vec::new(),
            trust: None,
            held: Vec::new(),
            entries: None,
            checkpoints: None,
            json: false,
            max_bytes: crate::DEFAULT_MAX_BYTES,
            max_lines: EvidenceLimits::FORMAT_DEFAULT.max_lines,
        };
        let mut seen: Vec<Flag> = Vec::new();
        while let Some(arg) = args.next() {
            if arg == "-" || !arg.as_encoded_bytes().starts_with(b"-") {
                parsed.files.push(arg);
                continue;
            }
            let flag = Flag::ALL
                .into_iter()
                .find(|f| arg == f.name())
                .ok_or_else(|| format!("unknown option `{}`", shown(&arg)))?;
            let name = flag.name();
            if !allowed.contains(&flag) {
                return Err(format!("{name} does not apply to this command"));
            }
            if flag != Flag::Held && seen.contains(&flag) {
                return Err(format!("{name} is given twice"));
            }
            seen.push(flag);
            let mut value = || args.next().ok_or_else(|| format!("{name} needs a value"));
            match flag {
                Flag::Trust => parsed.trust = Some(value()?),
                Flag::Held => parsed.held.push(value()?),
                Flag::Entries => parsed.entries = Some(value()?),
                Flag::Checkpoints => parsed.checkpoints = Some(value()?),
                Flag::Json => parsed.json = true,
                Flag::MaxBytes => {
                    let value = value()?;
                    parsed.max_bytes = value
                        .to_str()
                        .and_then(|v| v.parse().ok())
                        .filter(|n| *n > 0)
                        .ok_or_else(|| {
                            format!("{name} `{}` is not a positive number", shown(&value))
                        })?;
                }
                Flag::MaxLines => {
                    let value = value()?;
                    let ceiling = EvidenceLimits::FORMAT_DEFAULT.max_lines;
                    parsed.max_lines = value
                        .to_str()
                        .and_then(|v| v.parse().ok())
                        .filter(|n| *n > 0 && *n <= ceiling)
                        .ok_or_else(|| {
                            format!(
                                "{name} `{}` must be an integer between 1 and {ceiling}",
                                shown(&value)
                            )
                        })?;
                }
            }
        }
        Ok(parsed)
    }

    /// The one operand.
    pub(crate) fn file(&self) -> Result<&OsStr, String> {
        match self.files.as_slice() {
            [file] => Ok(file),
            [] => Err("missing FILE (use - for standard input)".into()),
            _ => Err("expected one FILE".into()),
        }
    }

    pub(crate) fn no_file(&self) -> Result<(), String> {
        match self.files.first() {
            None => Ok(()),
            Some(file) => Err(format!("unexpected argument `{}`", shown(file))),
        }
    }
}

/// Text safe to print on a terminal: printable ASCII only, so that a file name cannot move the
/// cursor, change colours or reorder what is shown.
pub(crate) fn shown(text: &OsStr) -> String {
    escaped(&text.to_string_lossy())
}

pub(crate) fn escaped(text: &str) -> String {
    text.escape_default().to_string()
}
