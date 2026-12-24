//! The report (section 7).

use crate::code::{Assurance, EvidenceFormat, FailureCode, Limitation, Verdict};
use crate::fields::{number, object, string};
use crate::signature::canonical;
use crate::REPORT_SCHEMA;
use alloc::string::String;
use alloc::vec::Vec;
use classrupted_codec::{CodecError, Value};
use core::fmt;

/// The first check that failed, and where.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct Failure {
    /// What failed.
    pub code: FailureCode,
    /// 1-based line of the evidence file, for checks on lines.
    pub line: Option<u64>,
    /// `seq` of the record, or `seqTo` of the checkpoint, for checks on the log.
    pub seq: Option<u64>,
}

impl Failure {
    pub(crate) const fn new(code: FailureCode) -> Self {
        Self {
            code,
            line: None,
            seq: None,
        }
    }

    pub(crate) const fn at_line(code: FailureCode, line: u64) -> Self {
        Self {
            code,
            line: Some(line),
            seq: None,
        }
    }

    pub(crate) const fn at_seq(code: FailureCode, seq: u64) -> Self {
        Self {
            code,
            line: None,
            seq: Some(seq),
        }
    }
}

impl fmt::Display for Failure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code.as_str())?;
        if let Some(line) = self.line {
            write!(f, " at line {line}")?;
        }
        if let Some(seq) = self.seq {
            write!(f, " at seq {seq}")?;
        }
        Ok(())
    }
}

impl core::error::Error for Failure {}

/// The records present, first and last `seq` included.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct SeqRange {
    /// First `seq`.
    pub from: u64,
    /// Last `seq`.
    pub to: u64,
}

/// How many records there are and what vouches for them. Every record is in exactly one of the
/// last four counts.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct Counts {
    /// Records with content.
    pub disclosed: u64,
    /// Records without content.
    pub redacted: u64,
    /// Checkpoints.
    pub checkpoints: u64,
    /// Records linked to a checkpoint.
    pub bound_by_checkpoint: u64,
    /// Records cut off from their checkpoint by a redaction, vouched for by a pinned exporter.
    pub bound_by_exporter_only: u64,
    /// Records cut off from their checkpoint that nothing pinned vouches for.
    pub unbound: u64,
    /// Records newer than the last checkpoint.
    pub residual: u64,
}

/// The result of a verification. Contains no record content, time stamp or host data.
///
/// After a failure only [`Report::evidence_format`] and [`Report::failure`] carry information.
#[derive(Clone, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct Report {
    /// What was verified.
    pub evidence_format: EvidenceFormat,
    /// The outcome. Only [`Verdict::Verified`] is a success.
    pub verdict: Verdict,
    /// What the outcome is worth.
    pub assurance: Assurance,
    /// Set exactly if the verdict is [`Verdict::Failed`].
    pub failure: Option<Failure>,
    /// The records present.
    pub range: Option<SeqRange>,
    /// `entryHash` of the last record.
    pub head_hash: Option<String>,
    /// How many records there are and what vouches for them.
    pub counts: Option<Counts>,
    /// The highest `seq` N for which every record up to N is fixed by a checkpoint the verifier
    /// held. `None` if a redaction cuts the first record off from every held checkpoint.
    pub externally_anchored_through: Option<u64>,
    /// The keys that signed the checkpoints, sorted, unique.
    pub checkpoint_signers: Vec<String>,
    /// What could not be established, sorted, unique.
    pub limitations: Vec<Limitation>,
}

impl Report {
    pub(crate) fn failed(evidence_format: EvidenceFormat, failure: Failure) -> Self {
        Self {
            evidence_format,
            verdict: Verdict::Failed,
            assurance: Assurance::None,
            failure: Some(failure),
            range: None,
            head_hash: None,
            counts: None,
            externally_anchored_through: None,
            checkpoint_signers: Vec::new(),
            limitations: Vec::new(),
        }
    }

    /// `true` only for [`Verdict::Verified`].
    pub fn is_verified(&self) -> bool {
        self.verdict == Verdict::Verified
    }

    /// The report as RFC 8785 canonical JSON: equal input gives equal bytes.
    ///
    /// # Errors
    ///
    /// [`CodecError`] if canonicalization fails. No report made by this crate does that; the
    /// error exists so that the caller, not this library, decides what a broken invariant means.
    pub fn to_canonical_json(&self) -> Result<String, CodecError> {
        let optional = |n: Option<u64>| n.map_or(Value::Null, number);
        let failure = self.failure.map_or(Value::Null, |f| {
            Value::Object(object([
                ("code", string(f.code.as_str())),
                ("line", optional(f.line)),
                ("seq", optional(f.seq)),
            ]))
        });
        let range = self.range.map_or(Value::Null, |r| {
            Value::Object(object([
                ("seqFrom", number(r.from)),
                ("seqTo", number(r.to)),
            ]))
        });
        let counts = self.counts.map_or(Value::Null, |c| {
            Value::Object(object([
                ("disclosed", number(c.disclosed)),
                ("redacted", number(c.redacted)),
                ("checkpoints", number(c.checkpoints)),
                ("boundByCheckpoint", number(c.bound_by_checkpoint)),
                ("boundByExporterOnly", number(c.bound_by_exporter_only)),
                ("unbound", number(c.unbound)),
                ("residual", number(c.residual)),
            ]))
        });
        canonical(&Value::Object(object([
            ("schema", string(REPORT_SCHEMA)),
            ("evidenceFormat", string(self.evidence_format.as_str())),
            ("verdict", string(self.verdict.as_str())),
            ("assurance", string(self.assurance.as_str())),
            ("failure", failure),
            ("range", range),
            (
                "headHash",
                self.head_hash.as_deref().map_or(Value::Null, string),
            ),
            ("counts", counts),
            (
                "externallyAnchoredThrough",
                optional(self.externally_anchored_through),
            ),
            (
                "checkpointSigners",
                Value::Array(self.checkpoint_signers.iter().map(|d| string(d)).collect()),
            ),
            (
                "limitations",
                Value::Array(
                    self.limitations
                        .iter()
                        .map(|l| string(l.as_str()))
                        .collect(),
                ),
            ),
        ])))
    }
}
