//! Bare logs without a container, as producers exported them before the evidence format existed.

use crate::chain::{Origin, Segment};
use crate::checkpoint::Checkpoint;
use crate::code::EvidenceFormat;
use crate::container::{count, EvidenceLimits};
use crate::entry::Record;
use crate::fields::ShapeError;
use crate::policy::TrustPolicy;
use crate::report::Report;
use alloc::vec::Vec;
use classrupted_codec::{parse_strict_bytes, CodecError, ParseOptions, Value};
use core::fmt;
use LegacyInputErrorKind::{CheckpointJson, CheckpointShape, EntryJson, EntryShape};

/// Why a bare log could not be read. A usage error, never a verdict.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct LegacyInputError {
    /// What is wrong.
    pub kind: LegacyInputErrorKind,
    /// 1-based position of the entry or checkpoint, if one is to blame. For JSON Lines this is
    /// the line number.
    pub position: Option<u64>,
}

/// The kinds of [`LegacyInputError`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum LegacyInputErrorKind {
    /// There is no entry.
    NoEntries,
    /// More entries than an evidence file may have lines.
    TooManyEntries,
    /// The entries are not strict JSON.
    EntryJson(CodecError),
    /// An entry has a missing, unknown, mistyped or out-of-range member.
    EntryShape,
    /// The checkpoints are not a strict JSON array.
    CheckpointJson(CodecError),
    /// A checkpoint is neither a statement nor a stored record of one.
    CheckpointShape,
}

impl LegacyInputError {
    const fn new(kind: LegacyInputErrorKind) -> Self {
        Self {
            kind,
            position: None,
        }
    }

    fn at(kind: LegacyInputErrorKind, index: usize) -> Self {
        Self {
            kind,
            position: Some(count(index).saturating_add(1)),
        }
    }
}

impl fmt::Display for LegacyInputError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self.kind {
            LegacyInputErrorKind::NoEntries => f.write_str("no entries")?,
            LegacyInputErrorKind::TooManyEntries => f.write_str("too many entries")?,
            LegacyInputErrorKind::EntryJson(e) => write!(f, "entries are not strict JSON ({e})")?,
            LegacyInputErrorKind::EntryShape => f.write_str("not an audit entry")?,
            LegacyInputErrorKind::CheckpointJson(e) => {
                write!(f, "checkpoints are not strict JSON ({e})")?;
            }
            LegacyInputErrorKind::CheckpointShape => f.write_str("not a list of checkpoints")?,
        }
        match self.position {
            Some(position) => write!(f, " at position {position}"),
            None => Ok(()),
        }
    }
}

impl core::error::Error for LegacyInputError {}

/// Verifies a bare log: `entries` is JSON Lines or one JSON array, `checkpoints` a JSON array of
/// checkpoint statements or of the records a producer stores for them, in any order.
///
/// # Errors
///
/// [`LegacyInputError`] if an input cannot be read. A log that can be read and does not verify is
/// a [`Report`] with [`crate::Verdict::Failed`].
pub fn verify_legacy(
    entries: &[u8],
    checkpoints: Option<&[u8]>,
    policy: &TrustPolicy,
) -> Result<Report, LegacyInputError> {
    let records = read_entries(entries)?;
    let chain_head_seq = records
        .last()
        .ok_or(LegacyInputError::new(LegacyInputErrorKind::NoEntries))?
        .seq;
    let mut checkpoints = checkpoints.map_or(Ok(Vec::new()), read_checkpoints)?;
    checkpoints.sort_by_key(|c| c.seq_to);
    let segment = Segment {
        origin: Origin::BareLog,
        records: &records,
        checkpoints: &checkpoints,
        chain_head_seq,
    };
    Ok(segment
        .verify(policy)
        .unwrap_or_else(|failure| Report::failed(EvidenceFormat::LegacyEntries, failure)))
}

/// The entries in the order given. The size of a single entry is not limited: the line limit of
/// the evidence format did not exist when such logs were written.
pub(crate) fn read_entries(input: &[u8]) -> Result<Vec<Record>, LegacyInputError> {
    let is_array = input
        .iter()
        .find(|b| !b.is_ascii_whitespace())
        .is_some_and(|b| *b == b'[');
    let mut records = Vec::new();
    if is_array {
        let list = parse(input).map_err(|e| LegacyInputError::new(EntryJson(e)))?;
        for (index, entry) in list.as_array().unwrap_or(&[]).iter().enumerate() {
            push_entry(&mut records, entry, index)?;
        }
    } else if !input.is_empty() {
        let lines = input.strip_suffix(b"\n").unwrap_or(input);
        for (index, line) in lines.split(|b| *b == b'\n').enumerate() {
            let entry = parse(line).map_err(|e| LegacyInputError::at(EntryJson(e), index))?;
            push_entry(&mut records, &entry, index)?;
        }
    }
    Ok(records)
}

fn push_entry(
    records: &mut Vec<Record>,
    entry: &Value,
    index: usize,
) -> Result<(), LegacyInputError> {
    if count(index) >= EvidenceLimits::FORMAT_DEFAULT.max_lines {
        return Err(LegacyInputError::new(LegacyInputErrorKind::TooManyEntries));
    }
    let record = entry
        .as_object()
        .ok_or(ShapeError)
        .and_then(Record::from_entry)
        .map_err(|ShapeError| LegacyInputError::at(EntryShape, index))?;
    records.push(record);
    Ok(())
}

fn read_checkpoints(input: &[u8]) -> Result<Vec<Checkpoint>, LegacyInputError> {
    let list = parse(input).map_err(|e| LegacyInputError::new(CheckpointJson(e)))?;
    list.as_array()
        .ok_or(LegacyInputError::new(CheckpointShape))?
        .iter()
        .enumerate()
        .map(|(index, c)| {
            Checkpoint::from_statement_or_stored(c)
                .map_err(|ShapeError| LegacyInputError::at(CheckpointShape, index))
        })
        .collect()
}

/// Strict JSON without the raw-size default, which is meant for single protocol messages. The
/// caller already holds the input in memory and bounds it there.
fn parse(input: &[u8]) -> Result<Value, CodecError> {
    let options = ParseOptions {
        max_raw_bytes: Some(input.len().max(1)),
        ..ParseOptions::default()
    };
    parse_strict_bytes(input, &options)
}
