//! Reports in plain words. Everything that comes from an input is escaped, and nothing printed
//! here is record content.

use crate::args::escaped;
use classrupted_audit::{
    Assurance, Counts, EntryHash, Failure, Inspection, Limitation, Report, SeqRange, Verdict,
};
use std::fmt::Write;

/// Appends one line. Writing to a `String` cannot fail.
macro_rules! line {
    ($out:expr, $($arg:tt)*) => {{
        let _ = writeln!($out, $($arg)*);
    }};
}

pub(crate) fn report(r: &Report) -> String {
    let mut out = String::new();
    line!(
        out,
        "{}",
        match r.verdict {
            Verdict::Verified => "VERIFIED",
            Verdict::ConsistentOnly => "NOT VERIFIED (consistent only)",
            Verdict::Failed => "FAILED",
        }
    );
    if let Some(failure) = &r.failure {
        line!(out, "  reason       {failure}");
    }
    line!(out, "  verdict      {}", r.verdict);
    line!(out, "  assurance    {}", r.assurance);
    line!(out, "  format       {}", r.evidence_format);
    if let Some(range) = &r.range {
        line!(out, "  range        {}", range_text(range));
    }
    if let Some(c) = &r.counts {
        line!(
            out,
            "  records      {} disclosed, {} redacted",
            c.disclosed,
            c.redacted
        );
        line!(
            out,
            "  vouched for  {} by a checkpoint, {} by the exporter only, {} by nothing, {} newer than the last checkpoint",
            c.bound_by_checkpoint,
            c.bound_by_exporter_only,
            c.unbound,
            c.residual
        );
        line!(out, "  checkpoints  {}", c.checkpoints);
    }
    if let Some(hash) = &r.head_hash {
        line!(out, "  head hash    {hash}");
    }
    signers(&mut out, &r.checkpoint_signers);

    line!(out, "\nWhat this result guarantees");
    for text in guarantees(r) {
        line!(out, "  - {text}");
    }
    line!(out, "\nWhat is NOT guaranteed");
    for text in non_guarantees(r) {
        line!(out, "  - {text}");
    }
    out
}

fn range_text(range: &SeqRange) -> String {
    format!("seq {} to {}", range.from, range.to)
}

fn signers(out: &mut String, dids: &[String]) {
    for did in dids {
        line!(out, "  signed by    {}", escaped(did));
    }
}

fn guarantees(r: &Report) -> Vec<String> {
    let mut texts = Vec::new();
    match r.assurance {
        Assurance::None => texts.push("Nothing. Do not rely on any part of this input.".into()),
        Assurance::SelfConsistent => {
            texts.push("The hashes and links in the input agree with each other.".into());
        }
        Assurance::SignedCheckpoints | Assurance::ExternallyAnchored => {
            texts.push("The hashes and links in the input agree with each other.".into());
            texts.push(
                "The checkpoints are signed by keys you pinned, and the records counted as \
                 vouched for by a checkpoint are the ones that were signed for."
                    .into(),
            );
        }
    }
    if let Some(seq) = r.externally_anchored_through {
        texts.push(format!(
            "The log matches a checkpoint you held at seq {seq}. The records up to seq {seq} have not \
             been rewritten since you obtained it."
        ));
    }
    texts
}

fn non_guarantees(r: &Report) -> Vec<String> {
    let mut texts: Vec<String> = Vec::new();
    match r.assurance {
        Assurance::None => {
            texts.push("Anything. Only the first problem is reported; there may be more.".into());
            return texts;
        }
        Assurance::SelfConsistent => texts
            .push("Who wrote it. Anyone who can write the input can produce this result.".into()),
        Assurance::SignedCheckpoints | Assurance::ExternallyAnchored => {}
    }
    texts.push("That the recorded events happened, or that every event was recorded.".into());
    if let (Some(seq), Some(range)) = (r.externally_anchored_through, r.range) {
        if seq < range.to {
            texts.push(format!(
                "That the records after seq {seq} were not rewritten: whoever holds the checkpoint \
                 key can rewrite them and sign again. Only a newer checkpoint you held reveals that."
            ));
        }
    }
    let counts = r.counts.unwrap_or_default();
    texts.extend(r.limitations.iter().map(|l| limitation(*l, &counts)));
    texts
}

fn limitation(l: Limitation, c: &Counts) -> String {
    let text = match l {
        Limitation::CheckpointSignerUnpinned => {
            "Who signed the checkpoints: the policy pins no checkpoint signer.".into()
        }
        Limitation::ExporterUnpinned => {
            "Who made this file, and how long the source log is: the manifest is signed, but the \
             policy pins no exporter."
                .into()
        }
        Limitation::HeldCheckpointOutOfRange => {
            "Agreement with every checkpoint you hold: at least one lies outside these records."
                .into()
        }
        Limitation::HistoryRewriteUndetectable => {
            "That history was not rewritten: whoever holds the checkpoint key can rewrite the \
             whole log and sign it again. Only a checkpoint you obtained earlier reveals that."
                .into()
        }
        Limitation::ManifestAbsent => {
            "Completeness: a bare log does not say how long the source log is.".into()
        }
        Limitation::ManifestUnsigned => {
            "Who made this file, and how long the source log is: the manifest is not signed.".into()
        }
        Limitation::NoCheckpoints => "Any signature on the log: it has no checkpoint.".into(),
        Limitation::PartialRange => {
            "The end of the log: it continues after the last record here.".into()
        }
        Limitation::RedactedContentUnverified => {
            format!("The content of {} redacted records.", c.redacted)
        }
        Limitation::RedactionBreaksCheckpointBinding => format!(
            "A checkpoint for {} records: a redaction cuts them off. {} of them rest on the \
             exporter alone and {} on nothing.",
            c.bound_by_exporter_only.saturating_add(c.unbound),
            c.bound_by_exporter_only,
            c.unbound
        ),
        Limitation::ResidualWindow => format!(
            "A checkpoint for the last {} records: no checkpoint covers them yet, and records \
             after them may have been cut off.",
            c.residual
        ),
        Limitation::RollbackUnresolved => {
            "That the log was not rolled back: you hold a checkpoint newer than the last record, \
             and no exporter you pinned confirms that the log went on. The end may have been cut \
             off."
                .into()
        }
        Limitation::StartsAfterGenesis => {
            "The start of the log: earlier records are not in this input.".into()
        }
        other => format!("See the specification for `{other}`."),
    };
    format!("{text} [{l}]")
}

pub(crate) fn inspection(i: &Inspection) -> String {
    let mut out = String::from(
        "NOT VERIFIED: this is what the input claims. No hash or signature was checked.\n",
    );
    line!(out, "  format       {}", i.evidence_format);
    line!(
        out,
        "  records      {} disclosed, {} redacted",
        i.disclosed,
        i.redacted
    );
    if let Some(range) = &i.range {
        line!(out, "  range        {}", range_text(range));
    }
    line!(out, "  checkpoints  {}", i.checkpoints);
    signers(&mut out, &i.checkpoint_signers);
    if let Some(did) = &i.exporter {
        line!(out, "  exporter     {}", escaped(did));
    }
    out
}

pub(crate) fn unreadable(failure: &Failure) -> String {
    format!("NOT VERIFIED: the input is neither an evidence file nor a bare log.\n  reason       {failure}\n")
}

pub(crate) fn entry_hash(h: &EntryHash) -> String {
    let mut out = String::new();
    line!(out, "computed  {}", h.computed);
    line!(out, "stated    {}", h.stated);
    if h.matches() {
        line!(
            out,
            "MATCH: the entry has the hash it states. This does not show who wrote it."
        );
    } else {
        line!(out, "MISMATCH: the entry does not have the hash it states.");
    }
    out
}

pub(crate) fn inspection_json(i: &Inspection) -> Result<String, String> {
    let range = i.range.map_or(classrupted_codec::Value::Null, |r| {
        json_object([
            ("seqFrom", json_number(r.from)),
            ("seqTo", json_number(r.to)),
        ])
    });
    let signers = i
        .checkpoint_signers
        .iter()
        .map(|d| classrupted_codec::Value::String(d.clone()))
        .collect();
    canonical_line(&json_object([
        ("verified", classrupted_codec::Value::Bool(false)),
        (
            "evidenceFormat",
            classrupted_codec::Value::String(i.evidence_format.as_str().into()),
        ),
        ("disclosed", json_number(i.disclosed)),
        ("redacted", json_number(i.redacted)),
        ("checkpoints", json_number(i.checkpoints)),
        ("range", range),
        (
            "exporter",
            i.exporter
                .as_ref()
                .map_or(classrupted_codec::Value::Null, |d| {
                    classrupted_codec::Value::String(d.clone())
                }),
        ),
        (
            "checkpointSigners",
            classrupted_codec::Value::Array(signers),
        ),
        ("failure", classrupted_codec::Value::Null),
    ]))
}

pub(crate) fn unreadable_json(failure: &Failure) -> Result<String, String> {
    let opt = |n: Option<u64>| n.map_or(classrupted_codec::Value::Null, json_number);
    let failure_obj = json_object([
        (
            "code",
            classrupted_codec::Value::String(failure.code.as_str().into()),
        ),
        ("line", opt(failure.line)),
        ("seq", opt(failure.seq)),
    ]);
    canonical_line(&json_object([
        ("verified", classrupted_codec::Value::Bool(false)),
        ("evidenceFormat", classrupted_codec::Value::Null),
        ("disclosed", json_number(0)),
        ("redacted", json_number(0)),
        ("checkpoints", json_number(0)),
        ("range", classrupted_codec::Value::Null),
        ("exporter", classrupted_codec::Value::Null),
        (
            "checkpointSigners",
            classrupted_codec::Value::Array(Vec::new()),
        ),
        ("failure", failure_obj),
    ]))
}

pub(crate) fn entry_hash_json(h: &EntryHash) -> Result<String, String> {
    canonical_line(&json_object([
        ("seq", json_number(h.seq)),
        (
            "computed",
            classrupted_codec::Value::String(h.computed.clone()),
        ),
        ("stated", classrupted_codec::Value::String(h.stated.clone())),
        ("matches", classrupted_codec::Value::Bool(h.matches())),
    ]))
}

fn json_number(n: u64) -> classrupted_codec::Value {
    classrupted_codec::Value::Number(n as f64)
}

fn json_object<const N: usize>(
    members: [(&str, classrupted_codec::Value); N],
) -> classrupted_codec::Value {
    let mut map = classrupted_codec::Object::new();
    for (key, value) in members {
        map.insert(String::from(key), value);
    }
    classrupted_codec::Value::Object(map)
}

fn canonical_line(value: &classrupted_codec::Value) -> Result<String, String> {
    let mut text =
        classrupted_codec::canonicalize(value, &classrupted_codec::CanonOptions::default())
            .map_err(|e| format!("cannot encode JSON output: {e}"))?;
    text.push('\n');
    Ok(text)
}
