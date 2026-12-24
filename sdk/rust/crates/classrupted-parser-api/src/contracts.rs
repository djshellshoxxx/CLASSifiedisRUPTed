//! Pure, domain-agnostic parser contract primitives and deterministic validators (`no_std` + `alloc`).
//!
//! Contains **no proprietary real-format parsing algorithms, heuristics, or trained models**
//! (CRP-IP-001..012): only byte-span descriptors, exact fixed-point decimal measurements (zero
//! `f64`), classification candidate sorting and ambiguity policy checks, deterministic duplicate
//! detection over canonical digests, and sorted structured-attribute record contracts.

use crate::error::ParseError;
use crate::parser::{is_label, is_parser_id};
use alloc::collections::{BTreeMap, BTreeSet};
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;
use classrupted_types::limits::SHA256_LEN;
use core::cmp::Ordering;

/// Maximum confidence value in basis points (`100.00%`).
pub const MAX_CONFIDENCE_BPS: u16 = 10_000;

/// Byte range inside the raw input. Carries **no input excerpt** (CRP-IP-006).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct FieldSpan {
    /// Byte offset from the start of the input.
    pub offset: usize,
    /// Span length in bytes.
    pub len: usize,
}

impl FieldSpan {
    /// Creates a byte span starting at `offset` with length `len`.
    pub const fn new(offset: usize, len: usize) -> Self {
        Self { offset, len }
    }

    /// Exclusive end offset, or `None` on `usize` overflow.
    pub const fn end(&self) -> Option<usize> {
        self.offset.checked_add(self.len)
    }

    /// Returns `true` if `len == 0`.
    pub const fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// Validates that this span fits within an input buffer of `input_len` bytes.
    ///
    /// # Errors
    /// [`ParseError::InvalidOutput`] if `offset + len` overflows or exceeds `input_len`.
    pub fn check_bounds(&self, input_len: usize) -> Result<(), ParseError> {
        match self.end() {
            Some(end) if end <= input_len => Ok(()),
            _ => Err(ParseError::InvalidOutput),
        }
    }

    /// Returns `true` if both spans are non-empty and share at least one byte.
    pub fn overlaps(&self, other: &Self) -> bool {
        let (Some(self_end), Some(other_end)) = (self.end(), other.end()) else {
            return false;
        };
        !self.is_empty() && !other.is_empty() && self.offset < other_end && other.offset < self_end
    }
}

/// Validates a canonical ASCII unit code (`[a-z0-9/_-]{1,16}`).
fn is_valid_unit(unit: &str) -> bool {
    !unit.is_empty()
        && unit.len() <= 16
        && unit.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'/' | b'_' | b'-')
        })
}

/// Exact decimal measurement (`value = mantissa * 10^(-scale)`) with a validated canonical ASCII
/// unit code (`[a-z0-9/_-]{1,16}`). Uses exact integer arithmetic only — never `f64`.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct NormalizedQuantity {
    mantissa: i128,
    scale: i8,
    unit: String,
}

impl NormalizedQuantity {
    /// Constructs and canonicalizes an exact decimal quantity.
    ///
    /// # Errors
    /// [`ParseError::InvalidInput`] if `unit` is invalid or canonicalizing a negative `scale`
    /// overflows `i128`.
    pub fn new(mantissa: i128, scale: i8, unit: impl Into<String>) -> Result<Self, ParseError> {
        let unit = unit.into();
        if !is_valid_unit(&unit) {
            return Err(ParseError::InvalidInput);
        }
        Self {
            mantissa,
            scale,
            unit,
        }
        .canonicalize()
    }

    /// Signed integer mantissa.
    pub const fn mantissa(&self) -> i128 {
        self.mantissa
    }

    /// Decimal scale (`value = mantissa * 10^(-scale)`). Canonical quantities have `scale >= 0`.
    pub const fn scale(&self) -> i8 {
        self.scale
    }

    /// Validated canonical ASCII unit code.
    pub fn unit(&self) -> &str {
        &self.unit
    }

    /// Strips trailing fractional zeros, normalizes zero to `(0, 0)`, and expands negative `scale`
    /// into integer digits (rejecting `i128` overflow).
    ///
    /// # Errors
    /// [`ParseError::InvalidInput`] if expanding a negative scale overflows `i128`.
    pub fn canonicalize(mut self) -> Result<Self, ParseError> {
        if self.mantissa == 0 {
            self.scale = 0;
            return Ok(self);
        }
        while self.scale > 0 && self.mantissa % 10 == 0 {
            self.mantissa /= 10;
            self.scale -= 1;
        }
        while self.scale < 0 {
            self.mantissa = self
                .mantissa
                .checked_mul(10)
                .ok_or(ParseError::InvalidInput)?;
            self.scale += 1;
        }
        Ok(self)
    }

    /// Formats the numeric value as an exact base-10 string without scientific notation or `f64`.
    pub fn to_decimal_string(&self) -> String {
        let mut out = String::new();
        if self.mantissa < 0 {
            out.push('-');
        }
        let digits = format!("{}", self.mantissa.unsigned_abs());
        if self.scale == 0 {
            out.push_str(&digits);
        } else if self.scale > 0 {
            let scale = usize::from(self.scale.unsigned_abs());
            if digits.len() <= scale {
                out.push_str("0.");
                for _ in 0..(scale - digits.len()) {
                    out.push('0');
                }
                out.push_str(&digits);
            } else {
                let split = digits.len() - scale;
                if let (Some(int_part), Some(frac_part)) =
                    (digits.get(..split), digits.get(split..))
                {
                    out.push_str(int_part);
                    out.push('.');
                    out.push_str(frac_part);
                }
            }
        } else {
            out.push_str(&digits);
            for _ in 0..self.scale.unsigned_abs() {
                out.push('0');
            }
        }
        out
    }

    /// Compares two quantities sharing the same unit using overflow-free exact decimal comparison.
    ///
    /// # Errors
    /// [`ParseError::InvalidInput`] if `self.unit() != other.unit()`.
    pub fn compare_same_unit(&self, other: &Self) -> Result<Ordering, ParseError> {
        if self.unit != other.unit {
            return Err(ParseError::InvalidInput);
        }
        let sign_a = self.mantissa.signum();
        let sign_b = other.mantissa.signum();
        if sign_a != sign_b {
            return Ok(sign_a.cmp(&sign_b));
        }
        if sign_a == 0 {
            return Ok(Ordering::Equal);
        }
        // Both values are non-zero canonical decimals with equal sign and `scale >= 0`.
        let a_digits = format!("{}", self.mantissa.unsigned_abs());
        let b_digits = format!("{}", other.mantissa.unsigned_abs());
        let a_exp = i32::try_from(a_digits.len()).unwrap_or(i32::MAX) - 1 - i32::from(self.scale);
        let b_exp = i32::try_from(b_digits.len()).unwrap_or(i32::MAX) - 1 - i32::from(other.scale);
        let mag_ord = a_exp
            .cmp(&b_exp)
            .then_with(|| a_digits.as_bytes().cmp(b_digits.as_bytes()));
        Ok(if sign_a < 0 {
            mag_ord.reverse()
        } else {
            mag_ord
        })
    }

    /// Multiplies this quantity by `10^power10` and assigns `new_unit` using exact integer scaling
    /// (e.g. `1.5 kg` with `power10 = 3, new_unit = "g"` becomes `1500 g`).
    ///
    /// # Errors
    /// [`ParseError::InvalidInput`] if `new_unit` is invalid or `scale` / `mantissa` overflows.
    pub fn rescale_by_power10(
        &self,
        power10: i8,
        new_unit: impl Into<String>,
    ) -> Result<Self, ParseError> {
        let new_scale = self
            .scale
            .checked_sub(power10)
            .ok_or(ParseError::InvalidInput)?;
        Self::new(self.mantissa, new_scale, new_unit)
    }
}

/// A deterministic classification candidate with a validated label and fixed-point confidence in
/// basis points (`0..=10_000`).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct ClassificationCandidate {
    label: String,
    confidence_bps: u16,
}

impl ClassificationCandidate {
    /// Creates a candidate after validating `label` and `confidence_bps <= 10_000`.
    ///
    /// # Errors
    /// [`ParseError::InvalidInput`] if the label syntax or basis-point range is invalid.
    pub fn new(label: impl Into<String>, confidence_bps: u16) -> Result<Self, ParseError> {
        let label = label.into();
        if !is_label(&label, 64, b"._/-") || confidence_bps > MAX_CONFIDENCE_BPS {
            return Err(ParseError::InvalidInput);
        }
        Ok(Self {
            label,
            confidence_bps,
        })
    }

    /// Candidate label.
    pub fn label(&self) -> &str {
        &self.label
    }

    /// Fixed-point confidence in basis points (`0..=10_000`).
    pub const fn confidence_bps(&self) -> u16 {
        self.confidence_bps
    }
}

/// Sorts candidates canonically by `confidence_bps` descending, then `label` ascending.
pub fn sort_candidates(candidates: &mut [ClassificationCandidate]) {
    candidates.sort_by(|a, b| {
        b.confidence_bps
            .cmp(&a.confidence_bps)
            .then_with(|| a.label.cmp(&b.label))
    });
}

/// Thresholds controlling ambiguity detection during candidate selection.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
#[non_exhaustive]
pub struct AmbiguityPolicy {
    /// Minimum required confidence for the top candidate (`0..=10_000`).
    pub min_top_confidence_bps: u16,
    /// Minimum required separation between the top two candidates (`0..=10_000`). A value of `0`
    /// allows exact ties to break deterministically by ascending label.
    pub min_margin_bps: u16,
}

impl AmbiguityPolicy {
    /// Creates an ambiguity policy with minimum top confidence and separation margin.
    pub const fn new(min_top_confidence_bps: u16, min_margin_bps: u16) -> Self {
        Self {
            min_top_confidence_bps,
            min_margin_bps,
        }
    }

    /// Sets [`AmbiguityPolicy::min_top_confidence_bps`].
    #[must_use]
    pub const fn with_min_top_confidence_bps(mut self, bps: u16) -> Self {
        self.min_top_confidence_bps = bps;
        self
    }

    /// Sets [`AmbiguityPolicy::min_margin_bps`].
    #[must_use]
    pub const fn with_min_margin_bps(mut self, bps: u16) -> Self {
        self.min_margin_bps = bps;
        self
    }
}

/// Deterministically sorts `candidates`, applies `policy`, and returns up to `k` top entries.
///
/// # Errors
/// * [`ParseError::InvalidConfig`] if policy thresholds exceed [`MAX_CONFIDENCE_BPS`].
/// * [`ParseError::IncompleteInput`] if `k > 0` and `candidates` is empty.
/// * [`ParseError::AmbiguousInput`] if the top candidate falls below `min_top_confidence_bps` or
///   the gap between the top two candidates is strictly less than `min_margin_bps`.
pub fn select_top_k(
    candidates: &[ClassificationCandidate],
    k: usize,
    policy: &AmbiguityPolicy,
) -> Result<Vec<ClassificationCandidate>, ParseError> {
    if policy.min_top_confidence_bps > MAX_CONFIDENCE_BPS
        || policy.min_margin_bps > MAX_CONFIDENCE_BPS
    {
        return Err(ParseError::InvalidConfig);
    }
    if k == 0 {
        return Ok(Vec::new());
    }
    let Some(first_raw) = candidates.first() else {
        return Err(ParseError::IncompleteInput);
    };
    let _ = first_raw;
    let mut sorted = candidates.to_vec();
    sort_candidates(&mut sorted);

    let top = sorted.first().ok_or(ParseError::IncompleteInput)?;
    if top.confidence_bps < policy.min_top_confidence_bps {
        return Err(ParseError::AmbiguousInput);
    }
    if let Some(second) = sorted.get(1) {
        if top.confidence_bps.saturating_sub(second.confidence_bps) < policy.min_margin_bps {
            return Err(ParseError::AmbiguousInput);
        }
    }
    sorted.truncate(k);
    Ok(sorted)
}

/// Outcome disposition for completeness and ambiguity checks.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum AmbiguityDisposition {
    /// Input resolved cleanly to a single unambiguous interpretation.
    Unambiguous,
    /// Competing interpretations could not be separated within policy.
    Ambiguous {
        /// Number of competing candidates.
        candidate_count: usize,
    },
    /// Required data was missing or insufficient to produce a complete record.
    Incomplete {
        /// Number of missing required fields.
        missing_field_count: usize,
    },
}

impl AmbiguityDisposition {
    /// Returns `true` when the disposition is [`AmbiguityDisposition::Unambiguous`].
    pub const fn is_unambiguous(&self) -> bool {
        matches!(self, Self::Unambiguous)
    }

    /// Maps non-unambiguous dispositions to their typed [`ParseError`].
    pub const fn to_parse_error(&self) -> Option<ParseError> {
        match self {
            Self::Unambiguous => None,
            Self::Ambiguous { .. } => Some(ParseError::AmbiguousInput),
            Self::Incomplete { .. } => Some(ParseError::IncompleteInput),
        }
    }
}

/// Canonical SHA-256 fingerprint used for deterministic duplicate detection.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct DuplicateKey(pub [u8; SHA256_LEN]);

impl DuplicateKey {
    /// Wraps a raw SHA-256 digest as a duplicate key.
    pub const fn new(digest: [u8; SHA256_LEN]) -> Self {
        Self(digest)
    }

    /// Returns the underlying digest bytes.
    pub const fn as_bytes(&self) -> &[u8; SHA256_LEN] {
        &self.0
    }

    /// Computes a duplicate key from canonical bytes using the host-injected digest callback.
    pub fn from_canonical_bytes<D>(bytes: &[u8], digest: &D) -> Self
    where
        D: Fn(&[u8]) -> [u8; SHA256_LEN],
    {
        Self(digest(bytes))
    }
}

/// Deterministic summary of duplicate detection across a slice of [`DuplicateKey`] values.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DuplicateReport {
    unique_indices: Vec<usize>,
    duplicate_groups: Vec<Vec<usize>>,
    suppressed_count: usize,
}

impl DuplicateReport {
    /// First-seen indices for every distinct key, in ascending order.
    pub fn unique_indices(&self) -> &[usize] {
        &self.unique_indices
    }

    /// Groups of indices sharing the same key (only groups with length >= 2).
    pub fn duplicate_groups(&self) -> &[Vec<usize>] {
        &self.duplicate_groups
    }

    /// Total number of duplicate entries suppressed (`total - unique`).
    pub const fn suppressed_count(&self) -> usize {
        self.suppressed_count
    }
}

/// Identifies unique indices (preserving first-seen order) and duplicate groups deterministically.
pub fn deduplicate_indices(keys: &[DuplicateKey]) -> DuplicateReport {
    let mut seen: BTreeMap<DuplicateKey, usize> = BTreeMap::new();
    let mut all_groups: Vec<Vec<usize>> = Vec::new();
    let mut unique_indices = Vec::new();

    for (idx, &key) in keys.iter().enumerate() {
        if let Some(&group_idx) = seen.get(&key) {
            if let Some(group) = all_groups.get_mut(group_idx) {
                group.push(idx);
            }
        } else {
            let group_idx = all_groups.len();
            seen.insert(key, group_idx);
            unique_indices.push(idx);
            all_groups.push(alloc::vec![idx]);
        }
    }

    let duplicate_groups: Vec<Vec<usize>> =
        all_groups.into_iter().filter(|g| g.len() >= 2).collect();
    let suppressed_count = keys.len().saturating_sub(unique_indices.len());
    DuplicateReport {
        unique_indices,
        duplicate_groups,
        suppressed_count,
    }
}

/// Returns the first-seen index of each distinct key ordered canonically by ascending key bytes.
pub fn deduplicate_canonical_order(keys: &[DuplicateKey]) -> Vec<usize> {
    let mut by_key: BTreeMap<DuplicateKey, usize> = BTreeMap::new();
    for (idx, &key) in keys.iter().enumerate() {
        by_key.entry(key).or_insert(idx);
    }
    by_key.into_values().collect()
}

/// Stateful deterministic duplicate accumulator backed by a `BTreeSet`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DuplicateDetector {
    seen: BTreeSet<DuplicateKey>,
    suppressed: usize,
}

impl DuplicateDetector {
    /// Creates an empty duplicate detector.
    pub const fn new() -> Self {
        Self {
            seen: BTreeSet::new(),
            suppressed: 0,
        }
    }

    /// Inserts `key`; returns `true` if newly seen or `false` if already present (suppressed).
    pub fn insert(&mut self, key: DuplicateKey) -> bool {
        if self.seen.insert(key) {
            true
        } else {
            self.suppressed = self.suppressed.saturating_add(1);
            false
        }
    }

    /// Returns `true` if `key` was previously recorded.
    pub fn contains(&self, key: &DuplicateKey) -> bool {
        self.seen.contains(key)
    }

    /// Count of distinct keys recorded.
    pub fn unique_count(&self) -> usize {
        self.seen.len()
    }

    /// Count of duplicate insertions suppressed.
    pub const fn suppressed_count(&self) -> usize {
        self.suppressed
    }
}

/// Exact typed value carried by a [`StructuredAttribute`].
#[derive(Clone, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum AttributeValue {
    /// UTF-8 text value.
    Text(String),
    /// Exact decimal measurement with validated canonical unit.
    Quantity(NormalizedQuantity),
    /// Boolean flag value.
    Flag(bool),
    /// Exact signed integer value.
    Integer(i64),
}

/// A validated key/value attribute with an optional input byte span.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StructuredAttribute {
    key: String,
    value: AttributeValue,
    span: Option<FieldSpan>,
}

impl StructuredAttribute {
    /// Creates an attribute whose key satisfies `[a-z0-9][a-z0-9._-]{0,63}`.
    ///
    /// # Errors
    /// [`ParseError::InvalidInput`] if `key` is not a valid identifier.
    pub fn new(key: impl Into<String>, value: AttributeValue) -> Result<Self, ParseError> {
        let key = key.into();
        if !is_parser_id(&key) {
            return Err(ParseError::InvalidInput);
        }
        Ok(Self {
            key,
            value,
            span: None,
        })
    }

    /// Attaches an input byte span to this attribute.
    #[must_use]
    pub const fn with_span(mut self, span: FieldSpan) -> Self {
        self.span = Some(span);
        self
    }

    /// Attribute key.
    pub fn key(&self) -> &str {
        &self.key
    }

    /// Attribute value.
    pub fn value(&self) -> &AttributeValue {
        &self.value
    }

    /// Optional input byte span.
    pub const fn span(&self) -> Option<FieldSpan> {
        self.span
    }
}

/// Plain-data deterministic record contract storing unique attributes sorted by ascending key.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NormalizedRecordContract {
    kind: String,
    attributes: Vec<StructuredAttribute>,
    disposition: AmbiguityDisposition,
}

impl NormalizedRecordContract {
    /// Constructs a record contract, validates `kind`, sorts attributes by key, and rejects
    /// duplicate keys.
    ///
    /// # Errors
    /// [`ParseError::InvalidInput`] if `kind` is invalid or duplicate attribute keys are present.
    pub fn new(
        kind: impl Into<String>,
        mut attributes: Vec<StructuredAttribute>,
    ) -> Result<Self, ParseError> {
        let kind = kind.into();
        if !is_label(&kind, 64, b"._/-") {
            return Err(ParseError::InvalidInput);
        }
        attributes.sort_by(|a, b| a.key.cmp(&b.key));
        for pair in attributes.windows(2) {
            if let (Some(a), Some(b)) = (pair.first(), pair.get(1)) {
                if a.key == b.key {
                    return Err(ParseError::InvalidInput);
                }
            }
        }
        Ok(Self {
            kind,
            attributes,
            disposition: AmbiguityDisposition::Unambiguous,
        })
    }

    /// Sets the record's ambiguity/completeness disposition.
    #[must_use]
    pub const fn with_disposition(mut self, disposition: AmbiguityDisposition) -> Self {
        self.disposition = disposition;
        self
    }

    /// Record kind label.
    pub fn kind(&self) -> &str {
        &self.kind
    }

    /// Attributes sorted by ascending unique key.
    pub fn attributes(&self) -> &[StructuredAttribute] {
        &self.attributes
    }

    /// Recorded ambiguity/completeness disposition.
    pub const fn disposition(&self) -> AmbiguityDisposition {
        self.disposition
    }

    /// Looks up an attribute by key via binary search.
    pub fn get(&self, key: &str) -> Option<&StructuredAttribute> {
        let idx = self
            .attributes
            .binary_search_by(|attr| attr.key.as_str().cmp(key))
            .ok()?;
        self.attributes.get(idx)
    }

    /// Validates that every attribute byte span fits within `input_len`.
    ///
    /// # Errors
    /// [`ParseError::InvalidOutput`] if any span overflows or exceeds `input_len`.
    pub fn validate_spans(&self, input_len: usize) -> Result<(), ParseError> {
        for attr in &self.attributes {
            if let Some(span) = attr.span {
                span.check_bounds(input_len)?;
            }
        }
        Ok(())
    }

    /// Counts distinct required keys absent from this record.
    pub fn missing_required_count(&self, required_keys: &[&str]) -> usize {
        let mut unique_req = BTreeSet::new();
        for &key in required_keys {
            unique_req.insert(key);
        }
        unique_req
            .into_iter()
            .filter(|key| self.get(key).is_none())
            .count()
    }

    /// Evaluates completeness against `required_keys`, returning
    /// [`AmbiguityDisposition::Incomplete`] when any required field is absent.
    pub fn check_complete(&self, required_keys: &[&str]) -> AmbiguityDisposition {
        let missing_field_count = self.missing_required_count(required_keys);
        if missing_field_count > 0 {
            AmbiguityDisposition::Incomplete {
                missing_field_count,
            }
        } else {
            self.disposition
        }
    }

    /// Verifies that every key in `required_keys` is present.
    ///
    /// # Errors
    /// [`ParseError::IncompleteInput`] if one or more required keys are missing.
    pub fn check_required(&self, required_keys: &[&str]) -> Result<(), ParseError> {
        if self.missing_required_count(required_keys) > 0 {
            Err(ParseError::IncompleteInput)
        } else {
            Ok(())
        }
    }
}
