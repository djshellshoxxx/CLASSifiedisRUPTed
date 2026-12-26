//! The evidence container: steps 1 to 3 of section 6, everything the policy has no part in.

use crate::checkpoint::Checkpoint;
use crate::code::FailureCode;
use crate::entry::Record;
use crate::fields::{self, ShapeError};
use crate::manifest::Manifest;
use crate::report::Failure;
use crate::EVIDENCE_SCHEMA;
use alloc::vec::Vec;
use classrupted_codec::{parse_strict_bytes, Object, ParseOptions, Value};

pub(crate) const BYTE_ORDER_MARK: &[u8; 3] = b"\xEF\xBB\xBF";

/// Size limits of an evidence file. A caller may tighten them; a value above the default is
/// treated as the default, so that no verifier accepts a file another one must refuse.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EvidenceLimits {
    /// Longest line in bytes, without its LF.
    pub max_line_bytes: usize,
    /// Most lines, the manifest included.
    pub max_lines: u64,
}

impl EvidenceLimits {
    /// The limits of the format.
    pub const FORMAT_DEFAULT: Self = Self {
        max_line_bytes: 65_536,
        max_lines: 2_000_000,
    };

    pub(crate) fn tightened(self) -> Self {
        let ceiling = Self::FORMAT_DEFAULT;
        Self {
            max_line_bytes: self.max_line_bytes.min(ceiling.max_line_bytes),
            max_lines: self.max_lines.min(ceiling.max_lines),
        }
    }
}

impl Default for EvidenceLimits {
    fn default() -> Self {
        Self::FORMAT_DEFAULT
    }
}

/// One line as the reader found it.
pub(crate) struct RawLine<'a> {
    /// The bytes before the LF; may be cut short if `too_long`.
    pub(crate) bytes: &'a [u8],
    pub(crate) is_blank: bool,
    pub(crate) terminated: bool,
    pub(crate) has_cr: bool,
    pub(crate) has_bom: bool,
    pub(crate) too_long: bool,
}

enum Line {
    Manifest(Manifest),
    Checkpoint(Checkpoint),
    Record(Record),
}

/// The lines of an evidence file read so far, each checked on its own and for its place.
pub(crate) struct Container {
    limits: EvidenceLimits,
    lines: u64,
    pub(crate) manifest: Option<Manifest>,
    pub(crate) checkpoints: Vec<Checkpoint>,
    pub(crate) records: Vec<Record>,
}

impl Container {
    pub(crate) fn new(limits: EvidenceLimits) -> Self {
        Self {
            limits: limits.tightened(),
            lines: 0,
            manifest: None,
            checkpoints: Vec::new(),
            records: Vec::new(),
        }
    }

    /// Reads a whole file.
    pub(crate) fn read(input: &[u8], limits: EvidenceLimits) -> Result<Self, Failure> {
        let mut container = Self::new(limits);
        let mut rest = input;
        while !rest.is_empty() {
            let (bytes, tail, terminated) = match split_line(rest) {
                Some((line, tail)) => (line, tail, true),
                None => (rest, &[] as &[u8], false),
            };
            let has_bom = container.lines == 0 && bytes.starts_with(BYTE_ORDER_MARK);
            container.accept(&RawLine {
                bytes,
                is_blank: bytes.is_empty(),
                terminated,
                has_cr: bytes.contains(&b'\r'),
                has_bom,
                too_long: bytes.len() > container.limits.max_line_bytes,
            })?;
            rest = tail;
        }
        container.require_lines()?;
        Ok(container)
    }

    pub(crate) fn max_line_bytes(&self) -> usize {
        self.limits.max_line_bytes
    }

    pub(crate) fn require_lines(&self) -> Result<(), Failure> {
        if self.lines == 0 {
            return Err(Failure::new(FailureCode::EvidenceEmpty));
        }
        Ok(())
    }

    /// Step 2 for one line. All checks of a line run before the next line is looked at.
    pub(crate) fn accept(&mut self, line: &RawLine<'_>) -> Result<(), Failure> {
        self.lines += 1;
        let number = self.lines;
        self.accept_numbered(line, number)
            .map_err(|code| Failure::at_line(code, number))
    }

    fn accept_numbered(&mut self, line: &RawLine<'_>, number: u64) -> Result<(), FailureCode> {
        if !line.terminated || line.has_cr || line.has_bom || line.is_blank {
            return Err(FailureCode::LineFramingInvalid);
        }
        if line.too_long {
            return Err(FailureCode::LineTooLong);
        }
        if number > self.limits.max_lines {
            return Err(FailureCode::LineLimitExceeded);
        }
        let value = parse_strict_bytes(line.bytes, &ParseOptions::default())
            .map_err(|_| FailureCode::LineJsonInvalid)?;
        let object = value.as_object().ok_or(FailureCode::LineShapeInvalid)?;
        if number == 1 && announces_other_version(object) {
            return Err(FailureCode::EvidenceVersionUnsupported);
        }
        let line = read_line(object).map_err(|ShapeError| FailureCode::LineShapeInvalid)?;
        match line {
            Line::Manifest(manifest) if number == 1 => self.manifest = Some(manifest),
            Line::Checkpoint(checkpoint) if number > 1 && self.records.is_empty() => {
                self.checkpoints.push(checkpoint);
            }
            Line::Record(record) if number > 1 => self.records.push(record),
            _ => return Err(FailureCode::LineOrderInvalid),
        }
        Ok(())
    }

    /// Step 3: the manifest describes exactly these lines. `body` is every byte after the first LF.
    pub(crate) fn check_manifest(&self, body: &[u8]) -> Result<&Manifest, Failure> {
        let at_manifest = |code| Failure::at_line(code, 1);
        let manifest = self
            .manifest
            .as_ref()
            .ok_or(Failure::new(FailureCode::EvidenceEmpty))?;
        if !manifest.describes(body) {
            return Err(at_manifest(FailureCode::BodyDigestMismatch));
        }
        let (Some(first), Some(last)) = (self.records.first(), self.records.last()) else {
            return Err(at_manifest(FailureCode::ManifestCountMismatch));
        };
        let disclosed = self.records.iter().filter(|r| r.is_disclosed()).count();
        let agrees = count(disclosed) == manifest.entry_count
            && count(self.records.len() - disclosed) == manifest.redacted_count
            && count(self.checkpoints.len()) == manifest.checkpoint_count
            && first.seq == manifest.seq_from
            && last.seq == manifest.seq_to
            && last.hash == manifest.head_hash
            && manifest.chain_head_seq >= manifest.seq_to;
        if agrees {
            Ok(manifest)
        } else {
            Err(at_manifest(FailureCode::ManifestCountMismatch))
        }
    }
}

/// The bytes before and after the first LF.
pub(crate) fn split_line(input: &[u8]) -> Option<(&[u8], &[u8])> {
    let mut parts = input.splitn(2, |b| *b == b'\n');
    Some((parts.next()?, parts.next()?))
}

/// Saturates, which cannot happen where a pointer has at most 64 bits.
pub(crate) fn count(n: usize) -> u64 {
    u64::try_from(n).unwrap_or(u64::MAX)
}

fn announces_other_version(line: &Object) -> bool {
    fields::literal(line, "kind", "manifest").is_ok()
        && fields::text(line, "schema").is_ok_and(|schema| schema != EVIDENCE_SCHEMA)
}

fn read_line(line: &Object) -> Result<Line, ShapeError> {
    match fields::text(line, "kind")? {
        "manifest" => Manifest::read(line).map(Line::Manifest),
        "checkpoint" => {
            fields::only(line, &["kind", "statement"])?;
            Checkpoint::from_statement(line.get("statement").ok_or(ShapeError)?)
                .map(Line::Checkpoint)
        }
        "entry" => Record::from_entry(record_of(line)?).map(Line::Record),
        "redacted" => Record::from_redacted(record_of(line)?).map(Line::Record),
        _ => Err(ShapeError),
    }
}

fn record_of(line: &Object) -> Result<&Object, ShapeError> {
    fields::only(line, &["kind", "entry"])?;
    line.get("entry")
        .and_then(Value::as_object)
        .ok_or(ShapeError)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_caller_can_raise_a_limit() {
        let limits = |max_line_bytes, max_lines| EvidenceLimits {
            max_line_bytes,
            max_lines,
        };
        let default = EvidenceLimits::default();
        assert_eq!(default, limits(65_536, 2_000_000));
        assert_eq!(limits(usize::MAX, u64::MAX).tightened(), default);
        assert_eq!(limits(1, 2).tightened(), limits(1, 2));
    }
}
