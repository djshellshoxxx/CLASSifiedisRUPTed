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
    /// More checkpoints than an evidence file may have lines.
    TooManyCheckpoints,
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
            LegacyInputErrorKind::TooManyCheckpoints => f.write_str("too many checkpoints")?,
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
/// checkpoint statements or of the records a producer stores for them, by rising `seqTo`. They are
/// judged in the order given, as in an evidence file.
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
    let checkpoints = checkpoints.map_or(Ok(Vec::new()), read_checkpoints)?;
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

/// The entries in the order given. An entry may be longer than a line of the evidence format, a
/// limit that did not exist when such logs were written, but not longer than any strict JSON
/// document ([`ParseOptions::default`]).
pub(crate) fn read_entries(input: &[u8]) -> Result<Vec<Record>, LegacyInputError> {
    read_entries_with_limit(input, EvidenceLimits::FORMAT_DEFAULT.max_lines)
}

pub(crate) fn read_entries_with_limit(
    input: &[u8],
    max_entries: u64,
) -> Result<Vec<Record>, LegacyInputError> {
    let limit = max_entries.min(EvidenceLimits::FORMAT_DEFAULT.max_lines);
    let mut records = Vec::new();
    if let Some(elements) = array_body(input) {
        for_each_element(elements, EntryJson, |index, entry| {
            push_entry_with_limit(&mut records, entry, index, limit)
        })?;
    } else if !input.is_empty() {
        let lines = input.strip_suffix(b"\n").unwrap_or(input);
        for (index, line) in lines.split(|b| *b == b'\n').enumerate() {
            let entry = parse(line).map_err(|e| LegacyInputError::at(EntryJson(e), index))?;
            push_entry_with_limit(&mut records, &entry, index, limit)?;
        }
    }
    Ok(records)
}

fn push_entry_with_limit(
    records: &mut Vec<Record>,
    entry: &Value,
    index: usize,
    max_entries: u64,
) -> Result<(), LegacyInputError> {
    if count(index) >= max_entries {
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

#[cfg(test)]
fn push_entry(
    records: &mut Vec<Record>,
    entry: &Value,
    index: usize,
) -> Result<(), LegacyInputError> {
    push_entry_with_limit(
        records,
        entry,
        index,
        EvidenceLimits::FORMAT_DEFAULT.max_lines,
    )
}

fn read_checkpoints(input: &[u8]) -> Result<Vec<Checkpoint>, LegacyInputError> {
    read_checkpoints_with_limit(input, EvidenceLimits::FORMAT_DEFAULT.max_lines)
}

fn read_checkpoints_with_limit(
    input: &[u8],
    max_checkpoints: u64,
) -> Result<Vec<Checkpoint>, LegacyInputError> {
    let limit = max_checkpoints.min(EvidenceLimits::FORMAT_DEFAULT.max_lines);
    let Some(elements) = array_body(input) else {
        return Err(LegacyInputError::new(
            parse(input).map_or_else(CheckpointJson, |_| CheckpointShape),
        ));
    };
    let mut checkpoints = Vec::new();
    for_each_element(elements, CheckpointJson, |index, value| {
        push_checkpoint_with_limit(&mut checkpoints, value, index, limit)
    })?;
    Ok(checkpoints)
}

fn push_checkpoint_with_limit(
    checkpoints: &mut Vec<Checkpoint>,
    value: &Value,
    index: usize,
    max_checkpoints: u64,
) -> Result<(), LegacyInputError> {
    if count(index) >= max_checkpoints {
        return Err(LegacyInputError::new(
            LegacyInputErrorKind::TooManyCheckpoints,
        ));
    }
    let checkpoint = Checkpoint::from_statement_or_stored(value)
        .map_err(|ShapeError| LegacyInputError::at(CheckpointShape, index))?;
    checkpoints.push(checkpoint);
    Ok(())
}

#[cfg(test)]
fn push_checkpoint(
    checkpoints: &mut Vec<Checkpoint>,
    value: &Value,
    index: usize,
) -> Result<(), LegacyInputError> {
    push_checkpoint_with_limit(
        checkpoints,
        value,
        index,
        EvidenceLimits::FORMAT_DEFAULT.max_lines,
    )
}

fn parse(input: &[u8]) -> Result<Value, CodecError> {
    parse_strict_bytes(input, &ParseOptions::default())
}

/// What follows the `[` if the text can only be a JSON array.
fn array_body(input: &[u8]) -> Option<&[u8]> {
    skip_space(input).strip_prefix(b"[")
}

fn skip_space(input: &[u8]) -> &[u8] {
    let blank = |b: &u8| matches!(b, b' ' | b'\t' | b'\n' | b'\r');
    let start = input.iter().position(|b| !blank(b)).unwrap_or(input.len());
    input.get(start..).unwrap_or(&[])
}

/// Parses the elements of an array one by one, so that a hostile array is refused at its first bad
/// element: as one [`Value`] it can take 40 times the memory of its text.
///
/// Only the boundaries are found here. Each element must be a strict JSON text of its own, so a
/// wrong boundary can only cause an error.
fn for_each_element(
    after_bracket: &[u8],
    json_error: fn(CodecError) -> LegacyInputErrorKind,
    mut read: impl FnMut(usize, &Value) -> Result<(), LegacyInputError>,
) -> Result<(), LegacyInputError> {
    let mut rest = after_bracket;
    let mut after_array = skip_space(rest).strip_prefix(b"]");
    let mut index = 0;
    while after_array.is_none() {
        let end = element_end(rest)
            .ok_or_else(|| LegacyInputError::new(json_error(CodecError::UnterminatedArray)))?;
        let (element, tail) = rest.split_at(end);
        let value = parse(element).map_err(|e| LegacyInputError::at(json_error(e), index))?;
        read(index, &value)?;
        index += 1;
        after_array = tail.strip_prefix(b"]");
        rest = tail.strip_prefix(b",").unwrap_or(&[]);
    }
    if after_array.is_some_and(|tail| skip_space(tail).is_empty()) {
        Ok(())
    } else {
        Err(LegacyInputError::new(json_error(
            CodecError::TrailingCharacters,
        )))
    }
}

/// Where the first `,` or `]` is that is in no string and no nested container.
fn element_end(input: &[u8]) -> Option<usize> {
    let mut depth = 0usize;
    let mut in_string = false;
    let mut escaped = false;
    input.iter().position(|b| {
        if in_string {
            in_string = escaped || *b != b'"';
            escaped = !escaped && *b == b'\\';
            return false;
        }
        match b {
            b',' | b']' if depth == 0 => return true,
            b'"' => in_string = true,
            b'[' | b'{' => depth += 1,
            b']' | b'}' => depth = depth.saturating_sub(1),
            _ => {}
        }
        false
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::string::ToString;
    use classrupted_codec::parse_strict;

    /// The elements, or `None` for an error of any kind.
    fn elements(text: &str) -> Option<Vec<Value>> {
        let mut all = Vec::new();
        for_each_element(array_body(text.as_bytes())?, EntryJson, |_, value| {
            all.push(value.clone());
            Ok(())
        })
        .ok()?;
        Some(all)
    }

    #[test]
    fn a_bare_log_holds_as_many_entries_as_an_evidence_file_lines() {
        let kind = |index| push_entry(&mut Vec::new(), &Value::Null, index).map_err(|e| e.kind);
        assert_eq!(kind(1_999_999), Err(EntryShape));
        assert_eq!(kind(2_000_000), Err(LegacyInputErrorKind::TooManyEntries));
    }

    #[test]
    fn bare_log_checkpoints_are_capped_at_the_evidence_line_limit() {
        let kind =
            |index| push_checkpoint(&mut Vec::new(), &Value::Null, index).map_err(|e| e.kind);
        assert_eq!(kind(1_999_999), Err(CheckpointShape));
        assert_eq!(
            kind(2_000_000),
            Err(LegacyInputErrorKind::TooManyCheckpoints)
        );

        let did = classrupted_crypto::did_from_public_key(
            &classrupted_crypto::ed25519::public_key_from_seed(
                &classrupted_crypto::SecretSeed::from_bytes([1u8; 32]),
            ),
        );
        let cp = alloc::format!(
            concat!(
                r#"{{"schema":"classrup.security.audit_anchor/v1","id":"checkpoint-1","#,
                r#""seqFrom":1,"seqTo":1,"rootHash":"{hash}","publishedAt":"2026-01-01T00:00:00.000Z","#,
                r#""signerDid":"{did}","signature":"{sig}"}}"#
            ),
            hash = "a".repeat(64),
            did = did,
            sig = "A".repeat(86),
        );
        let two = alloc::format!("[{cp},{cp}]");
        let three = alloc::format!("[{cp},{cp},{cp}]");

        assert_eq!(
            read_checkpoints_with_limit(two.as_bytes(), 2)
                .unwrap()
                .len(),
            2
        );
        let err = read_checkpoints_with_limit(three.as_bytes(), 2).unwrap_err();
        assert_eq!(err.kind, LegacyInputErrorKind::TooManyCheckpoints);
        assert_eq!(err.position, None);
        assert_eq!(err.to_string(), "too many checkpoints");
    }

    #[test]
    fn element_by_element_equals_parsing_the_whole() {
        let pieces = [
            "[", "]", "{", "}", ",", ":", "\"", "\\", " ", "\n", "1", "\"a\"", "\"]\"", "\"\\\"\"",
            "\u{c}",
        ];
        // Every text of up to four pieces after the opening bracket, closed or not.
        let mut texts: Vec<alloc::string::String> = Vec::from(["[".to_string()]);
        let mut from = 0;
        for _ in 0..4 {
            let to = texts.len();
            for i in from..to {
                for piece in pieces {
                    let longer = texts[i].clone() + piece;
                    texts.push(longer);
                }
            }
            from = to;
        }
        let mut valid = 0;
        for text in texts.iter().flat_map(|t| [t.clone(), t.clone() + "]"]) {
            let whole = parse_strict(&text, &ParseOptions::default())
                .ok()
                .and_then(|v| v.as_array().map(<[Value]>::to_vec));
            valid += usize::from(whole.is_some());
            assert_eq!(elements(&text), whole, "{text:?}");
        }
        assert!(valid > 100, "{valid}");
        for text in [
            r#"[{"a":[1,{"b":"],\"["}]},[[]],"\\",2]"#,
            r#" [ "\\\"," , 1 ] "#,
        ] {
            assert!(elements(text).is_some_and(|e| e.len() > 1), "{text}");
        }
    }
}
