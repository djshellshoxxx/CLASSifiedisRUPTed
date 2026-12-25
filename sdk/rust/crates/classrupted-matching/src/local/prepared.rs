//! Reusable, pre-validated local candidate snapshot and expiry-aware matching.
//!
//! [`PreparedCandidates`] validates candidate metadata, evidence invariants, duplicate
//! `(ownerId, listingId)` keys, and projection schemas once, caching normalized lowercase search
//! haystacks and parsed `expires_at_ms` values across repeated criteria queries.
//!
//! [`match_local_candidates_with_expiry`] and [`PreparedCandidates::match_criteria_with_expiry`]
//! mirror TypeScript `matchLocalCandidatesWithExpiry` (`packages/blindmatch/src/local_matching/matcher/index.ts:79`)
//! so callers can re-check listing expiration at release time without exposing expiry on the public
//! suggestion shape.

use super::error::LocalMatchError;
use super::matcher::{Cancellation, LocalMatchSuggestion};
use super::schema::{
    cmp_amount, parse_criteria, parse_listing, parse_meta, BorrowedCriteria, Condition, Kind,
    Listing, LocalMatchOptions, ParsedOptions, MAX_LOCAL_MATCH_CANDIDATES,
};
use super::text::{lowercase, TextNormalizer};
use alloc::collections::BTreeSet;
use alloc::string::String;
use alloc::vec::Vec;
use classrupted_codec::Value;
use core::cmp::Ordering;
use core::mem::size_of;

/// A matching public listing reference together with its parsed expiration timestamp.
///
/// Mirrors the TypeScript `matchLocalCandidatesWithExpiry` return element
/// (`{ suggestion, expiresAtMs }`) for internal release-time expiry re-checking.
#[derive(Clone, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct LocalMatchSuggestionWithExpiry {
    /// Minimal public listing reference.
    pub suggestion: LocalMatchSuggestion,
    /// Parsed `expiresAt` timestamp in milliseconds since the Unix epoch.
    pub expires_at_ms: i64,
}

fn fill_haystack(buf: &mut String, listing: &Listing<'_>) {
    buf.clear();
    buf.push_str(listing.title);
    buf.push(' ');
    buf.push_str(listing.description);
    buf.push(' ');
    for (i, tag) in listing.tags.iter().enumerate() {
        if i > 0 {
            buf.push(' ');
        }
        if let Some(s) = tag.as_str() {
            buf.push_str(s);
        }
    }
}

#[derive(Clone, Debug)]
struct PreparedCandidate {
    owner_id: String,
    listing_id: String,
    revision: u64,
    cid: String,
    category_id: String,
    kind: Kind,
    condition: Option<Condition>,
    region_cell: String,
    value: Option<(String, String)>,
    haystack_lower: String,
    expires_at_ms: i64,
}

impl PreparedCandidate {
    fn from_parts(
        owner_id: &str,
        listing_id: &str,
        revision: u64,
        cid: &str,
        listing: Listing<'_>,
        text: &dyn TextNormalizer,
        haystack_buf: &mut String,
    ) -> Self {
        fill_haystack(haystack_buf, &listing);
        let haystack_lower = if haystack_buf.is_ascii() {
            haystack_buf.make_ascii_lowercase();
            haystack_buf.clone()
        } else {
            let nfc = text.nfc(haystack_buf);
            lowercase(&nfc)
        };
        Self {
            owner_id: String::from(owner_id),
            listing_id: String::from(listing_id),
            revision,
            cid: String::from(cid),
            category_id: String::from(listing.category_id),
            kind: listing.kind,
            condition: listing.condition,
            region_cell: String::from(listing.region_cell),
            value: listing
                .value
                .map(|(a, c)| (String::from(a), String::from(c))),
            haystack_lower,
            expires_at_ms: listing.expires_at_ms,
        }
    }

    fn estimated_heap_bytes(&self) -> usize {
        let val_bytes = self
            .value
            .as_ref()
            .map_or(0, |(a, c)| a.capacity().saturating_add(c.capacity()));
        size_of::<PreparedCandidate>()
            .saturating_add(self.owner_id.capacity())
            .saturating_add(self.listing_id.capacity())
            .saturating_add(self.cid.capacity())
            .saturating_add(self.category_id.capacity())
            .saturating_add(self.region_cell.capacity())
            .saturating_add(val_bytes)
            .saturating_add(self.haystack_lower.capacity())
    }

    fn to_suggestion(&self) -> LocalMatchSuggestion {
        LocalMatchSuggestion {
            owner_id: self.owner_id.clone(),
            listing_id: self.listing_id.clone(),
            revision: self.revision,
            cid: self.cid.clone(),
        }
    }

    fn passes_filters(&self, c: &BorrowedCriteria<'_>, query_lower: &str) -> bool {
        if c.category_id.is_some_and(|id| id != self.category_id)
            || c.kind.is_some_and(|k| k != self.kind)
            || c.condition.is_some_and(|k| Some(k) != self.condition)
            || c.region_cell
                .is_some_and(|r| !self.region_cell.starts_with(r))
        {
            return false;
        }
        if let Some(price) = c.price {
            let Some((amount, currency)) = &self.value else {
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
        query_lower.is_empty() || self.haystack_lower.contains(query_lower)
    }
}

/// Reusable, pre-validated snapshot of at most [`MAX_LOCAL_MATCH_CANDIDATES`] retained public
/// listings with cached normalized search text and parsed expiration timestamps.
///
/// Active (non-null, non-conflicted, available) listings are stored pre-sorted by
/// `(owner_id, listing_id)` in Unicode code-point order. Callers should pass a consistent
/// [`TextNormalizer`] when querying so criteria NFC validation matches the normalizer used during
/// [`PreparedCandidates::from_value`].
#[derive(Clone, Debug)]
pub struct PreparedCandidates {
    total_count: usize,
    active: Vec<PreparedCandidate>,
    estimated_memory_bytes: usize,
}

enum OptionsInput<'a> {
    Typed(&'a LocalMatchOptions<'a>),
    Untrusted(&'a Value),
}

impl PreparedCandidates {
    /// Validates every candidate row once, rejects arrays exceeding
    /// [`MAX_LOCAL_MATCH_CANDIDATES`] (`PayloadTooLarge`) and duplicate `(ownerId, listingId)`
    /// entries (`ConflictRevision`), and caches normalized search haystacks and `expires_at_ms`
    /// for active listings.
    pub fn from_value(
        candidates: &Value,
        text: &dyn TextNormalizer,
    ) -> Result<Self, LocalMatchError> {
        let rows = candidates
            .as_array()
            .ok_or(LocalMatchError::ValidationFailed)?;
        if rows.len() > MAX_LOCAL_MATCH_CANDIDATES {
            return Err(LocalMatchError::PayloadTooLarge);
        }

        let mut seen: BTreeSet<(&str, &str)> = BTreeSet::new();
        let mut active: Vec<PreparedCandidate> = Vec::new();
        let mut haystack_buf = String::new();
        for row in rows {
            let meta = parse_meta(row).ok_or(LocalMatchError::ValidationFailed)?;
            if !seen.insert((meta.owner_id, meta.listing_id)) {
                return Err(LocalMatchError::ConflictRevision);
            }
            let listing = if meta.projection.is_null() {
                None
            } else {
                let l = parse_listing(meta.projection, text)
                    .ok_or(LocalMatchError::ValidationFailed)?;
                if l.owner_id != meta.owner_id
                    || l.listing_id != meta.listing_id
                    || l.revision != meta.remote_revision
                {
                    return Err(LocalMatchError::ValidationFailed);
                }
                Some(l)
            };
            let Some(listing) = listing else { continue };
            if meta.conflicted || !listing.available {
                continue;
            }
            let revision = u64::try_from(meta.remote_revision)
                .map_err(|_| LocalMatchError::ValidationFailed)?;
            active.push(PreparedCandidate::from_parts(
                meta.owner_id,
                meta.listing_id,
                revision,
                meta.cid,
                listing,
                text,
                &mut haystack_buf,
            ));
        }

        // Pre-sort once in Unicode code-point order (== UTF-8 byte order).
        active.sort_by(|a, b| {
            a.owner_id
                .cmp(&b.owner_id)
                .then_with(|| a.listing_id.cmp(&b.listing_id))
        });

        let estimated_memory_bytes = active
            .iter()
            .fold(size_of::<PreparedCandidates>(), |acc, c| {
                acc.saturating_add(c.estimated_heap_bytes())
            });

        Ok(Self {
            total_count: rows.len(),
            active,
            estimated_memory_bytes,
        })
    }

    /// Total number of validated candidate rows in the original snapshot (including null,
    /// conflicted, and unavailable entries).
    pub fn len(&self) -> usize {
        self.total_count
    }

    /// Returns `true` when the original snapshot contained zero candidate rows.
    pub fn is_empty(&self) -> bool {
        self.total_count == 0
    }

    /// Number of non-null, non-conflicted, available candidates cached for matching.
    pub fn active_count(&self) -> usize {
        self.active.len()
    }

    /// Estimated heap memory footprint in bytes (conservative, saturating arithmetic).
    pub fn estimated_memory_bytes(&self) -> usize {
        self.estimated_memory_bytes
    }

    /// Matches `criteria` against cached active candidates using typed [`LocalMatchOptions`].
    pub fn match_criteria(
        &self,
        criteria: &Value,
        options: &LocalMatchOptions<'_>,
        cancel: &dyn Cancellation,
        text: &dyn TextNormalizer,
    ) -> Result<Vec<LocalMatchSuggestion>, LocalMatchError> {
        self.run_with_expiry(criteria, OptionsInput::Typed(options), cancel, text)
            .map(|items| items.into_iter().map(|x| x.suggestion).collect())
    }

    /// Matches `criteria` against cached active candidates using untrusted `options` JSON value.
    pub fn match_criteria_value(
        &self,
        criteria: &Value,
        options: &Value,
        cancel: &dyn Cancellation,
        text: &dyn TextNormalizer,
    ) -> Result<Vec<LocalMatchSuggestion>, LocalMatchError> {
        self.run_with_expiry(criteria, OptionsInput::Untrusted(options), cancel, text)
            .map(|items| items.into_iter().map(|x| x.suggestion).collect())
    }

    /// Matches `criteria` against cached active candidates and returns each suggestion alongside
    /// its parsed `expires_at_ms`.
    pub fn match_criteria_with_expiry(
        &self,
        criteria: &Value,
        options: &LocalMatchOptions<'_>,
        cancel: &dyn Cancellation,
        text: &dyn TextNormalizer,
    ) -> Result<Vec<LocalMatchSuggestionWithExpiry>, LocalMatchError> {
        self.run_with_expiry(criteria, OptionsInput::Typed(options), cancel, text)
    }

    /// Matches `criteria` against cached active candidates using untrusted `options` JSON value
    /// and returns each suggestion alongside its parsed `expires_at_ms`.
    pub fn match_criteria_with_expiry_value(
        &self,
        criteria: &Value,
        options: &Value,
        cancel: &dyn Cancellation,
        text: &dyn TextNormalizer,
    ) -> Result<Vec<LocalMatchSuggestionWithExpiry>, LocalMatchError> {
        self.run_with_expiry(criteria, OptionsInput::Untrusted(options), cancel, text)
    }

    fn run_with_expiry(
        &self,
        criteria: &Value,
        options: OptionsInput<'_>,
        cancel: &dyn Cancellation,
        text: &dyn TextNormalizer,
    ) -> Result<Vec<LocalMatchSuggestionWithExpiry>, LocalMatchError> {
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
        let mut results = Vec::new();
        for cand in &self.active {
            if cancel.is_cancelled() {
                return Err(LocalMatchError::PreconditionFailed);
            }
            if cand.owner_id == parsed_options.owner_id
                || parsed_options.blocked.contains(cand.owner_id.as_str())
                || cand.expires_at_ms <= parsed_options.now
            {
                continue;
            }
            if !cand.passes_filters(&criteria, &query) {
                continue;
            }
            results.push(LocalMatchSuggestionWithExpiry {
                suggestion: cand.to_suggestion(),
                expires_at_ms: cand.expires_at_ms,
            });
        }
        if cancel.is_cancelled() {
            return Err(LocalMatchError::PreconditionFailed);
        }
        Ok(results)
    }
}

/// Standalone expiry-aware counterpart of [`super::match_local_candidates`], preserving identical
/// validation and failure precedence.
pub fn match_local_candidates_with_expiry(
    criteria: &Value,
    candidates: &Value,
    options: &LocalMatchOptions<'_>,
    cancel: &dyn Cancellation,
    text: &dyn TextNormalizer,
) -> Result<Vec<LocalMatchSuggestionWithExpiry>, LocalMatchError> {
    run_standalone_with_expiry(
        criteria,
        candidates,
        OptionsInput::Typed(options),
        cancel,
        text,
    )
}

/// Standalone expiry-aware counterpart of [`super::match_local_candidates_value`], preserving
/// identical validation and failure precedence.
pub fn match_local_candidates_with_expiry_value(
    criteria: &Value,
    candidates: &Value,
    options: &Value,
    cancel: &dyn Cancellation,
    text: &dyn TextNormalizer,
) -> Result<Vec<LocalMatchSuggestionWithExpiry>, LocalMatchError> {
    run_standalone_with_expiry(
        criteria,
        candidates,
        OptionsInput::Untrusted(options),
        cancel,
        text,
    )
}

fn run_standalone_with_expiry(
    criteria: &Value,
    candidates: &Value,
    options: OptionsInput<'_>,
    cancel: &dyn Cancellation,
    text: &dyn TextNormalizer,
) -> Result<Vec<LocalMatchSuggestionWithExpiry>, LocalMatchError> {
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
    let mut results: Vec<LocalMatchSuggestionWithExpiry> = Vec::new();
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
        if !listing_passes_filters(&criteria, &query, &listing, text, &mut haystack_buf) {
            continue;
        }
        let expires_at_ms = listing.expires_at_ms;
        results.push(LocalMatchSuggestionWithExpiry {
            suggestion: LocalMatchSuggestion {
                owner_id: String::from(meta.owner_id),
                listing_id: String::from(meta.listing_id),
                revision: u64::try_from(meta.remote_revision)
                    .map_err(|_| LocalMatchError::ValidationFailed)?,
                cid: String::from(meta.cid),
            },
            expires_at_ms,
        });
    }
    if cancel.is_cancelled() {
        return Err(LocalMatchError::PreconditionFailed);
    }
    results.sort_by(|a, b| {
        a.suggestion
            .owner_id
            .cmp(&b.suggestion.owner_id)
            .then_with(|| a.suggestion.listing_id.cmp(&b.suggestion.listing_id))
    });
    Ok(results)
}

fn listing_passes_filters(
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
        fill_haystack(haystack_buf, p);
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

#[cfg(test)]
mod tests {
    use super::PreparedCandidates;

    const _: () = {
        fn assert_send_sync<T: Send + Sync>() {}
        fn check() {
            assert_send_sync::<PreparedCandidates>();
        }
        let _ = check;
    };
}
