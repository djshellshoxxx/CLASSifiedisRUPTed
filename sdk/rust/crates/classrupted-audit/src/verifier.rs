//! Verification of evidence files.

use crate::chain::{Origin, Segment};
use crate::code::{EvidenceFormat, FailureCode};
use crate::container::{split_line, Container, EvidenceLimits, RawLine, BYTE_ORDER_MARK};
use crate::manifest::Manifest;
use crate::policy::TrustPolicy;
use crate::report::{Failure, Report};
use alloc::vec::Vec;
use core::fmt;

/// Verifies one evidence file held in memory. Never fails: a bad file is a [`Report`] with
/// [`crate::Verdict::Failed`].
pub fn verify_evidence(evidence: &[u8], policy: &TrustPolicy) -> Report {
    verify_evidence_with_limits(evidence, policy, EvidenceLimits::FORMAT_DEFAULT)
}

/// Verifies one evidence file held in memory with tighter container limits. Values above
/// [`EvidenceLimits::FORMAT_DEFAULT`] are clamped to the format default. Never fails: a bad file
/// is a [`Report`] with [`crate::Verdict::Failed`].
pub fn verify_evidence_with_limits(
    evidence: &[u8],
    policy: &TrustPolicy,
    limits: EvidenceLimits,
) -> Report {
    let result = Container::read(evidence, limits).and_then(|container| {
        let body = split_line(evidence).map_or(&[] as &[u8], |(_, body)| body);
        verify_container(&container, body, policy)
    });
    into_report(result)
}

fn into_report(result: Result<Report, Failure>) -> Report {
    result.unwrap_or_else(|failure| Report::failed(EvidenceFormat::AuditEvidenceV1, failure))
}

/// Steps 3 to 7.
fn verify_container(
    container: &Container,
    body: &[u8],
    policy: &TrustPolicy,
) -> Result<Report, Failure> {
    let manifest = container.check_manifest(body)?;
    let origin = check_exporter(manifest, policy).map_err(|code| Failure::at_line(code, 1))?;
    Segment {
        origin,
        records: &container.records,
        checkpoints: &container.checkpoints,
        chain_head_seq: manifest.chain_head_seq,
    }
    .verify(policy)
}

/// Step 4.
fn check_exporter(manifest: &Manifest, policy: &TrustPolicy) -> Result<Origin, FailureCode> {
    let Some(seal) = &manifest.seal else {
        return if policy.exporters().is_empty() {
            Ok(Origin::Unsigned)
        } else {
            Err(FailureCode::ExporterSignatureMissing)
        };
    };
    let pinned = policy.pins_exporter(&seal.exporter);
    if !pinned && !policy.exporters().is_empty() {
        return Err(FailureCode::ExporterUntrusted);
    }
    if !seal.is_valid() {
        return Err(FailureCode::ManifestSignatureInvalid);
    }
    Ok(Origin::Signed { pinned })
}

/// Verifies an evidence file that arrives in pieces.
///
/// Each line is checked as soon as it is complete, so a malformed file is refused without reading
/// the rest. The bytes received are kept until [`EvidenceVerifier::finish`], because the body
/// digest covers all of them: memory use is the size of the file plus about 80 bytes per record.
/// Cap the total size before pushing; the format itself allows files far larger than memory.
///
/// ```
/// use classrupted_audit::{EvidenceVerifier, FailureCode, TrustPolicy};
///
/// let mut verifier = EvidenceVerifier::new();
/// verifier.push(b"{\"kind\":").unwrap();
/// assert!(verifier.push(b"}\n{}").is_err());
/// let report = verifier.finish(&TrustPolicy::empty());
/// assert_eq!(report.failure.map(|f| f.code), Some(FailureCode::LineJsonInvalid));
/// ```
pub struct EvidenceVerifier {
    container: Container,
    failure: Option<Failure>,
    received: Vec<u8>,
    /// Where the current line starts in `received`.
    line_start: usize,
    /// Length of the current line so far; larger than what `received` holds once it is too long.
    line_len: usize,
    line_has_cr: bool,
    /// First three bytes of line 1, kept unconditionally so BOM framing precedes `LineTooLong`.
    first_three: [u8; 3],
    first_three_len: u8,
    /// Where line 2 starts in `received`.
    body_start: usize,
}

/// Shows progress only: the bytes received are record content.
impl fmt::Debug for EvidenceVerifier {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EvidenceVerifier")
            .field("bytes_kept", &self.received.len())
            .field("failure", &self.failure)
            .finish_non_exhaustive()
    }
}

impl Default for EvidenceVerifier {
    fn default() -> Self {
        Self::new()
    }
}

impl EvidenceVerifier {
    /// A verifier with the limits of the format.
    pub fn new() -> Self {
        Self::with_limits(EvidenceLimits::FORMAT_DEFAULT)
    }

    /// A verifier with tighter limits.
    pub fn with_limits(limits: EvidenceLimits) -> Self {
        Self {
            container: Container::new(limits),
            failure: None,
            received: Vec::new(),
            line_start: 0,
            line_len: 0,
            line_has_cr: false,
            first_three: [0; 3],
            first_three_len: 0,
            body_start: 0,
        }
    }

    /// Adds the next bytes of the file. Chunks need not end at a line.
    ///
    /// # Errors
    ///
    /// The [`Failure`] that ended verification. The caller may stop reading; pushing more bytes
    /// changes nothing and returns the same failure.
    pub fn push(&mut self, chunk: &[u8]) -> Result<(), Failure> {
        if let Some(failure) = self.failure {
            return Err(failure);
        }
        let mut rest = chunk;
        while let Some((line, tail)) = split_line(rest) {
            self.extend_line(line);
            self.end_line(true)?;
            rest = tail;
        }
        self.extend_line(rest);
        Ok(())
    }

    /// Ends the file and verifies it against `policy`.
    pub fn finish(mut self, policy: &TrustPolicy) -> Report {
        into_report(self.verify(policy))
    }

    fn verify(&mut self, policy: &TrustPolicy) -> Result<Report, Failure> {
        if let Some(failure) = self.failure {
            return Err(failure);
        }
        if self.line_len > 0 {
            self.end_line(false)?;
        }
        self.container.require_lines()?;
        let body = self.received.get(self.body_start..).unwrap_or(&[]);
        verify_container(&self.container, body, policy)
    }

    fn extend_line(&mut self, bytes: &[u8]) {
        if self.line_start == 0 && self.first_three_len < 3 {
            for &b in bytes {
                if let Some(slot) = self.first_three.get_mut(usize::from(self.first_three_len)) {
                    *slot = b;
                    self.first_three_len += 1;
                } else {
                    break;
                }
            }
        }
        self.line_has_cr |= bytes.contains(&b'\r');
        self.line_len = self.line_len.saturating_add(bytes.len());
        // A line that is too long fails whatever it contains, so there is no need to keep it. The
        // failure is reported at its end, because a framing error in it takes precedence.
        if self.line_len <= self.container.max_line_bytes() {
            self.received.extend_from_slice(bytes);
        }
    }

    fn end_line(&mut self, terminated: bool) -> Result<(), Failure> {
        let too_long = self.line_len > self.container.max_line_bytes();
        let kept = self.received.get(self.line_start..).unwrap_or(&[]);
        let has_bom = self.line_start == 0
            && self.first_three_len == 3
            && &self.first_three == BYTE_ORDER_MARK;
        let result = self.container.accept(&RawLine {
            bytes: kept,
            is_blank: self.line_len == 0,
            terminated,
            has_cr: self.line_has_cr,
            has_bom,
            too_long,
        });
        if let Err(failure) = result {
            self.failure = Some(failure);
            self.received = Vec::new();
            return Err(failure);
        }
        self.received.push(b'\n');
        if self.line_start == 0 {
            self.body_start = self.received.len();
        }
        self.line_start = self.received.len();
        self.line_len = 0;
        self.line_has_cr = false;
        Ok(())
    }
}
