//! What a file claims, without verifying any of it.

use crate::checkpoint::Checkpoint;
use crate::code::{EvidenceFormat, FailureCode};
use crate::container::{count, Container, EvidenceLimits};
use crate::entry::Record;
use crate::legacy::{read_entries_with_limit, LegacyInputErrorKind};
use crate::report::{Failure, SeqRange};
use alloc::collections::BTreeSet;
use alloc::string::String;
use alloc::vec::Vec;

/// What a file claims about itself. **Nothing here is verified**: no hash, link, digest or
/// signature was checked, and anyone could have written the file.
#[derive(Clone, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct Inspection {
    /// The format the input can be read as.
    pub evidence_format: EvidenceFormat,
    /// Records with content.
    pub disclosed: u64,
    /// Records without content.
    pub redacted: u64,
    /// Checkpoints.
    pub checkpoints: u64,
    /// `seq` of the first and last record, in the order of the file.
    pub range: Option<SeqRange>,
    /// The key the manifest names as its signer.
    pub exporter: Option<String>,
    /// The keys the checkpoints name as their signers, sorted, unique.
    pub checkpoint_signers: Vec<String>,
}

/// Reads an evidence file or a bare log and says what it claims, without verifying it.
///
/// # Errors
///
/// The [`Failure`] of the first line that cannot be read as either format.
pub fn inspect(input: &[u8]) -> Result<Inspection, Failure> {
    inspect_with_limits(input, EvidenceLimits::FORMAT_DEFAULT)
}

/// Reads an evidence file or a bare log with tighter container limits and says what it claims,
/// without verifying it. Values above [`EvidenceLimits::FORMAT_DEFAULT`] are clamped to the
/// format default.
///
/// # Errors
///
/// The [`Failure`] of the first line that cannot be read as either format.
pub fn inspect_with_limits(input: &[u8], limits: EvidenceLimits) -> Result<Inspection, Failure> {
    let limits = limits.tightened();
    match Container::read(input, limits) {
        Ok(container) => Ok(summary(
            EvidenceFormat::AuditEvidenceV1,
            &container.records,
            &container.checkpoints,
            container
                .manifest
                .and_then(|m| m.seal)
                .map(|seal| seal.exporter),
        )),
        // A bare log is not a container from its first line on, or is but for its framing.
        Err(failure) if failure.line == Some(1) && !is_container_only(failure.code) => {
            match read_entries_with_limit(input, limits.max_lines) {
                Ok(records) if !records.is_empty() => {
                    Ok(summary(EvidenceFormat::LegacyEntries, &records, &[], None))
                }
                Err(err) if err.kind == LegacyInputErrorKind::TooManyEntries => {
                    Err(Failure::at_line(
                        FailureCode::LineLimitExceeded,
                        limits.max_lines.saturating_add(1),
                    ))
                }
                _ => Err(failure),
            }
        }
        Err(failure) => Err(failure),
    }
}

/// `true` for a failure that already shows the input is meant to be an evidence file.
fn is_container_only(code: FailureCode) -> bool {
    matches!(
        code,
        FailureCode::EvidenceVersionUnsupported | FailureCode::LineOrderInvalid
    )
}

fn summary(
    evidence_format: EvidenceFormat,
    records: &[Record],
    checkpoints: &[Checkpoint],
    exporter: Option<String>,
) -> Inspection {
    let disclosed = count(records.iter().filter(|r| r.is_disclosed()).count());
    let signers: BTreeSet<&str> = checkpoints.iter().map(Checkpoint::signer_did).collect();
    Inspection {
        evidence_format,
        disclosed,
        redacted: count(records.len()).saturating_sub(disclosed),
        checkpoints: count(checkpoints.len()),
        range: records
            .first()
            .zip(records.last())
            .map(|(first, last)| SeqRange {
                from: first.seq,
                to: last.seq,
            }),
        exporter,
        checkpoint_signers: signers.into_iter().map(String::from).collect(),
    }
}
