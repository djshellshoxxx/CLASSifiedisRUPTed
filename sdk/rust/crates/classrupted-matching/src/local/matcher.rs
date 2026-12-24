//! `matchLocalCandidates` (`index.ts` L69-123): validation, hard-filter AND, code point ordering.

use super::error::LocalMatchError;
use super::schema::{
    cmp_amount, parse_criteria, parse_listing, parse_meta, BorrowedCriteria, Listing,
    LocalMatchOptions, ParsedOptions, MAX_LOCAL_MATCH_CANDIDATES,
};
use super::text::{lowercase, TextNormalizer};
use alloc::collections::BTreeSet;
use alloc::string::String;
use alloc::vec::Vec;
use classrupted_codec::Value;
use core::cmp::Ordering;

/// Cooperative cancellation, injected by the host. The reference checks `AbortSignal.aborted` once
/// after validation, before each candidate, and once after the loop; so does this crate.
pub trait Cancellation {
    /// `true` once the operation must stop.
    fn is_cancelled(&self) -> bool;
}

/// Never cancelled.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct NeverCancelled;

impl Cancellation for NeverCancelled {
    fn is_cancelled(&self) -> bool {
        false
    }
}

impl Cancellation for bool {
    fn is_cancelled(&self) -> bool {
        *self
    }
}

impl<F: Fn() -> bool> Cancellation for F {
    fn is_cancelled(&self) -> bool {
        self()
    }
}

/// A minimal reference to a matching public listing. Never carries criteria, amounts, scores or
/// reasons.
#[derive(Clone, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct LocalMatchSuggestion {
    /// Owner (`did:key:`).
    pub owner_id: String,
    /// Listing id (UUIDv7).
    pub listing_id: String,
    /// The retained remote revision.
    pub revision: u64,
    /// Content id of the retained listing.
    pub cid: String,
}

/// Options given as an untrusted object (`{ownerId, now, blockedOwners?}`), validated in the
/// reference's order (after the candidate-count check). A non-object, an unknown member or a
/// mistyped member is `VALIDATION_FAILED`.
pub fn match_local_candidates_value(
    criteria: &Value,
    candidates: &Value,
    options: &Value,
    cancel: &dyn Cancellation,
    text: &dyn TextNormalizer,
) -> Result<Vec<LocalMatchSuggestion>, LocalMatchError> {
    run(
        criteria,
        candidates,
        OptionsInput::Untrusted(options),
        cancel,
        text,
    )
}

/// Matches `criteria` against `candidates` (retained listings, already signature-verified by the
/// caller) and returns minimal references sorted by `(owner_id, listing_id)` in Unicode code point
/// order.
///
/// Pure and deterministic; the result does not depend on the order of `candidates`. At most
/// [`MAX_LOCAL_MATCH_CANDIDATES`] (128) candidates are accepted: more is an error, never truncation.
///
/// Failure precedence (first applicable wins): `candidates` not an array -> `ValidationFailed`;
/// more than 128 -> `PayloadTooLarge`; malformed `options` or `criteria` -> `ValidationFailed`;
/// cancelled -> `PreconditionFailed`; then candidates are processed **in order** and the first
/// problem decides: cancelled (checked before each candidate) -> `PreconditionFailed`; malformed
/// candidate or inconsistent evidence -> `ValidationFailed`; a repeated `(ownerId, listingId)`
/// -> `ConflictRevision`; malformed projection -> `ValidationFailed`.
///
/// Complexity: `O(n * (text size))` for `n <= 128` candidates; at most 128 results; no allocation
/// beyond the validated copies.
pub fn match_local_candidates(
    criteria: &Value,
    candidates: &Value,
    options: &LocalMatchOptions<'_>,
    cancel: &dyn Cancellation,
    text: &dyn TextNormalizer,
) -> Result<Vec<LocalMatchSuggestion>, LocalMatchError> {
    run(
        criteria,
        candidates,
        OptionsInput::Typed(options),
        cancel,
        text,
    )
}

enum OptionsInput<'a> {
    Typed(&'a LocalMatchOptions<'a>),
    Untrusted(&'a Value),
}

fn run(
    criteria: &Value,
    candidates: &Value,
    options: OptionsInput<'_>,
    cancel: &dyn Cancellation,
    text: &dyn TextNormalizer,
) -> Result<Vec<LocalMatchSuggestion>, LocalMatchError> {
    let rows = candidates
        .as_array()
        .ok_or(LocalMatchError::ValidationFailed)?;
    if rows.len() > MAX_LOCAL_MATCH_CANDIDATES {
        return Err(LocalMatchError::PayloadTooLarge);
    }
    let parsed_options = match options {
        OptionsInput::Typed(o) => ParsedOptions::from_typed(o),
        OptionsInput::Untrusted(v) => ParsedOptions::from_value(v),
    }
    .ok_or(LocalMatchError::ValidationFailed)?;
    let criteria = parse_criteria(criteria, text).ok_or(LocalMatchError::ValidationFailed)?;
    if cancel.is_cancelled() {
        return Err(LocalMatchError::PreconditionFailed);
    }
    let query = lowercase(criteria.query);
    let mut seen: BTreeSet<(&str, &str)> = BTreeSet::new();
    let mut suggestions: Vec<LocalMatchSuggestion> = Vec::new();
    let mut haystack_buf = String::new();
    for row in rows {
        if cancel.is_cancelled() {
            return Err(LocalMatchError::PreconditionFailed);
        }
        let meta = parse_meta(row).ok_or(LocalMatchError::ValidationFailed)?;
        if !seen.insert((meta.owner_id, meta.listing_id)) {
            return Err(LocalMatchError::ConflictRevision);
        }
        let listing = if meta.projection.is_null() {
            None
        } else {
            let l =
                parse_listing(meta.projection, text).ok_or(LocalMatchError::ValidationFailed)?;
            if l.owner_id != meta.owner_id
                || l.listing_id != meta.listing_id
                || l.revision != meta.remote_revision
            {
                return Err(LocalMatchError::ValidationFailed);
            }
            Some(l)
        };
        let Some(listing) = listing else { continue };
        if meta.conflicted
            || meta.owner_id == parsed_options.owner_id
            || parsed_options.blocked.contains(meta.owner_id)
            || !listing.available
            || listing.expires_at_ms <= parsed_options.now
        {
            continue;
        }
        if !passes_filters(&criteria, &query, &listing, text, &mut haystack_buf) {
            continue;
        }
        suggestions.push(LocalMatchSuggestion {
            owner_id: String::from(meta.owner_id),
            listing_id: String::from(meta.listing_id),
            revision: u64::try_from(meta.remote_revision)
                .map_err(|_| LocalMatchError::ValidationFailed)?,
            cid: String::from(meta.cid),
        });
    }
    if cancel.is_cancelled() {
        return Err(LocalMatchError::PreconditionFailed);
    }
    // Unicode code point order == UTF-8 byte order; (owner, listing) pairs are unique, so it is total.
    suggestions.sort_by(|a, b| {
        a.owner_id
            .cmp(&b.owner_id)
            .then_with(|| a.listing_id.cmp(&b.listing_id))
    });
    Ok(suggestions)
}

/// The hard filters, each applied only if the criterion is present.
fn passes_filters(
    c: &BorrowedCriteria<'_>,
    query_lower: &str,
    p: &Listing<'_>,
    text: &dyn TextNormalizer,
    haystack_buf: &mut String,
) -> bool {
    if c.category_id.is_some_and(|id| id != p.category_id)
        || c.kind.is_some_and(|k| k != p.kind)
        || c.condition.is_some_and(|k| Some(k) != p.condition)
        || c.region_cell.is_some_and(|r| !p.region_cell.starts_with(r))
    {
        return false;
    }
    if let Some(price) = c.price {
        let Some((amount, currency)) = p.value else {
            return false;
        };
        if currency != price.currency {
            return false;
        }
        if price
            .min
            .is_some_and(|min| cmp_amount(amount, min) == Ordering::Less)
        {
            return false;
        }
        if price
            .max
            .is_some_and(|max| cmp_amount(amount, max) == Ordering::Greater)
        {
            return false;
        }
    }
    if !query_lower.is_empty() {
        // `${title} ${description} ${tags.join(' ')}` — note the trailing space when there are no tags.
        haystack_buf.clear();
        haystack_buf.push_str(p.title);
        haystack_buf.push(' ');
        haystack_buf.push_str(p.description);
        haystack_buf.push(' ');
        for (i, tag) in p.tags.iter().enumerate() {
            if i > 0 {
                haystack_buf.push(' ');
            }
            if let Some(s) = tag.as_str() {
                haystack_buf.push_str(s);
            }
        }
        if haystack_buf.is_ascii() {
            haystack_buf.make_ascii_lowercase();
            if !haystack_buf.contains(query_lower) {
                return false;
            }
        } else {
            let nfc = text.nfc(haystack_buf);
            if !lowercase(&nfc).contains(query_lower) {
                return false;
            }
        }
    }
    true
}
