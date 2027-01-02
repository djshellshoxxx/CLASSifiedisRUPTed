//! Pure ranking fairness re-ranker and page auditor (`packages/discovery/src/ranking/fairness/index.ts`, F06.S03.M02).
//!
//! No commands, queries, events, stored state, or `std`. Inputs are public document fields only.

use super::relevance::{
    floor_f64, parse_timestamp, DistanceBucket, ExplainKey, ExplainParam, DAY_MS,
};
use crate::cycle::MAX_SAFE_INTEGER;
use alloc::collections::{BTreeMap, BTreeSet};
use alloc::string::String;
use alloc::vec;
use alloc::vec::Vec;
use classrupted_codec::cmp_utf16;
use core::cmp::Ordering;
use core::fmt;

/// Message key for text match explanations.
pub const EXPLAIN_TEXT_MATCH: &str = "discovery.explain.text_match";
/// Message key for recency explanations.
pub const EXPLAIN_RECENT: &str = "discovery.explain.recent";
/// Message key for coarse distance bucket explanations.
pub const EXPLAIN_DISTANCE_BUCKET: &str = "discovery.explain.distance_bucket";
/// Message key for promoted result explanations.
pub const EXPLAIN_PROMOTED: &str = "discovery.explain.promoted";
/// Message key for reserved new-author slot explanations.
pub const EXPLAIN_NEW_AUTHOR_SLOT: &str = "discovery.explain.new_author_slot";
/// Message key for single-seller cap relaxation explanations.
pub const EXPLAIN_ONLY_SELLER: &str = "discovery.explain.only_seller";
/// Message key for bundled default ranking explanations.
pub const EXPLAIN_DEFAULT_RANKING: &str = "discovery.explain.default_ranking";
/// Maximum query depth covered by [`rerank_windowed`] across windows 0, 200, and 400.
pub const MAX_QUERY_DEPTH: usize = 500;
const MAX_ID_CODE_POINTS: usize = 200;

/// Code-level fairness constants matching TypeScript `FAIRNESS_CONSTANTS`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FairnessConstants {
    /// Library constants version.
    pub version: u32,
    /// Size of one re-ranking window (`200`).
    pub window_size: usize,
    /// Default page size (`20`).
    pub default_page_size: usize,
    /// Minimum page size (`1`).
    pub min_page_size: usize,
    /// Maximum page size (`50`).
    pub max_page_size: usize,
    /// Maximum items per author per page unless `only_seller` relaxes it (`3`).
    pub max_per_author_per_page: usize,
    /// New-author eligibility window in days (`30`).
    pub new_author_window_days: i64,
    /// Reserved new-author slots per 20 results (`2`).
    pub new_author_slots_per_20: usize,
    /// Minimum score ratio relative to the page's top score for new-author slots (`0.5`).
    pub new_author_min_score_ratio: f64,
    /// Maximum promoted share of a page (`0.2`).
    pub promoted_max_share: f64,
}

impl FairnessConstants {
    /// Frozen v1 constants matching TypeScript `FAIRNESS_CONSTANTS`.
    pub const V1: FairnessConstants = FairnessConstants {
        version: 1,
        window_size: 200,
        default_page_size: 20,
        min_page_size: 1,
        max_page_size: 50,
        max_per_author_per_page: 3,
        new_author_window_days: 30,
        new_author_slots_per_20: 2,
        new_author_min_score_ratio: 0.5,
        promoted_max_share: 0.2,
    };
}

/// Optional text match field metadata carried in [`FairnessComponents`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MatchField {
    /// Matched in title (`"title"`).
    Title,
    /// Matched in body/description (`"body"`).
    Body,
}

impl MatchField {
    /// Wire string representation.
    pub const fn as_str(self) -> &'static str {
        match self {
            MatchField::Title => "title",
            MatchField::Body => "body",
        }
    }

    /// Parses a wire string into a [`MatchField`].
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "title" => Some(MatchField::Title),
            "body" => Some(MatchField::Body),
            _ => None,
        }
    }
}

/// Score component metadata accepted by [`rerank`] and [`rerank_windowed`].
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FairnessComponents {
    /// Optional text component (`>= 0`).
    pub text: Option<f64>,
    /// Recency component (`>= 0`).
    pub recency: f64,
    /// Optional distance component (`>= 0`).
    pub distance: Option<f64>,
    /// Optional matched text field.
    pub match_field: Option<MatchField>,
    /// Optional coarse distance bucket.
    pub distance_bucket: Option<DistanceBucket>,
    /// Optional age in days (`>= 0`).
    pub age_days: Option<f64>,
    /// Optional flag indicating bundled default ranking.
    pub default_ranking: Option<bool>,
}

/// Public-field candidate input to [`rerank`] and [`rerank_windowed`].
#[derive(Clone, Debug, PartialEq)]
pub struct FairnessCandidate {
    /// Document identifier (`1..=200` Unicode scalar values, matching `boundedString({ min: 1, max: 200 })`).
    pub document_id: String,
    /// Author DID (`1..=200` Unicode scalar values, matching `boundedString({ min: 1, max: 200 })`).
    pub author_did: String,
    /// Non-negative finite score.
    pub score: f64,
    /// Promotion flag (rejected when `promotion_enabled` is false).
    pub promoted: bool,
    /// First time the local index saw the author (RFC 3339 millisecond UTC timestamp).
    pub author_first_seen_at: String,
    /// First time the local index saw the document (RFC 3339 millisecond UTC timestamp).
    pub first_seen_at: String,
    /// Score component metadata for localizable explanations.
    pub components: FairnessComponents,
}

/// Page parameters for [`rerank`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PageParams {
    /// Page size (`1..=50`; defaults to `20`).
    pub page_size: Option<usize>,
    /// Start offset within the re-ranked window (defaults to `0`).
    pub window_position: Option<usize>,
}

/// Options with injected clock and promotion switch.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RerankOptions {
    /// Epoch milliseconds from the injected clock.
    pub now: i64,
    /// True only when the index sells promotion; promoted flags are rejected otherwise.
    pub promotion_enabled: bool,
}

/// One re-ranked output item.
#[derive(Clone, Debug, PartialEq)]
pub struct RerankedItem {
    /// Document identifier.
    pub document_id: String,
    /// Author DID.
    pub author_did: String,
    /// Candidate score.
    pub score: f64,
    /// True only for a promoted result shown with the Promoted label.
    pub promoted: bool,
    /// True iff placed in a reserved new-author exposure slot.
    pub new_author_slot: bool,
    /// True iff the per-author cap was relaxed on a single-seller page.
    pub only_seller: bool,
    /// Ordered localizable explanation entries.
    pub explain: Vec<ExplainKey>,
}

/// Fairness counters emitted alongside a page.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct FairnessStats {
    /// Number of items skipped on this page due to the per-author cap.
    pub author_capped: usize,
    /// Number of reserved new-author slots filled on this page.
    pub new_author_slots_filled: usize,
    /// Number of promoted items deferred due to the promoted cap.
    pub promoted_demoted: usize,
}

/// Result of [`rerank`].
#[derive(Clone, Debug, PartialEq)]
pub struct RerankResult {
    /// Items on the requested page.
    pub items: Vec<RerankedItem>,
    /// Start of the next page in the window, or `None` at the end.
    pub next_window_position: Option<usize>,
    /// Per-page fairness counters.
    pub stats: FairnessStats,
}

/// Immutable carry state for [`rerank_windowed`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WindowCarry {
    /// Next unconsumed global index in the depth-capped (`<= 500`) snapshot.
    pub next_window_start: usize,
    /// Strictly increasing global indices (`< next_window_start`) deferred from earlier windows.
    pub deferred_indices: Vec<usize>,
}

/// Page parameters for [`rerank_windowed`].
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct WindowedPageParams {
    /// Page size (`1..=50`; defaults to `20`).
    pub page_size: Option<usize>,
    /// Carry state from the prior page (`None` for the first page).
    pub carry: Option<WindowCarry>,
}

/// Result of [`rerank_windowed`].
#[derive(Clone, Debug, PartialEq)]
pub struct WindowedRerankResult {
    /// Items on the requested page.
    pub items: Vec<RerankedItem>,
    /// Next immutable carry state, or `None` once all candidates up to depth 500 are emitted.
    pub next_carry: Option<WindowCarry>,
    /// Active window start (`0`, `200`, or `400`).
    pub window_start: usize,
    /// Per-page fairness counters.
    pub stats: FairnessStats,
}

/// Typed errors returned by [`rerank`] and [`rerank_windowed`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum FairnessError {
    /// A candidate, page parameter, or carry state failed validation.
    ValidationFailed,
    /// A promoted candidate was supplied while `promotion_enabled` is false.
    PromotionNotAllowed,
    /// Candidates were not sorted by score desc, `first_seen_at` desc, `document_id` asc.
    InputUnsorted,
    /// `page_size < 5` (promoted quota 0) while a promoted candidate exists in the active scope.
    PromotedQuotaZero,
    /// `window_position` was empty-window out of range or not a valid page start.
    InvalidWindowPosition,
}

impl FairnessError {
    /// Stable error code matching TypeScript error codes.
    pub const fn code(self) -> &'static str {
        match self {
            FairnessError::ValidationFailed => "VALIDATION_FAILED",
            FairnessError::PromotionNotAllowed => "DISCOVERY_FAIRNESS_PROMOTION_NOT_ALLOWED",
            FairnessError::InputUnsorted => "DISCOVERY_FAIRNESS_INPUT_UNSORTED",
            FairnessError::PromotedQuotaZero => "PROMOTED_QUOTA_ZERO",
            FairnessError::InvalidWindowPosition => "NOT_A_PAGE_START",
        }
    }
}

impl fmt::Display for FairnessError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

impl core::error::Error for FairnessError {}

/// Violation codes reported by [`audit_page`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum FairnessAuditViolationCode {
    /// Malformed item (empty id/author or non-finite/negative score).
    InvalidItem,
    /// Invalid audit configuration (`max_page_size == 0`, `promoted_max_share` non-finite or
    /// outside `0.0..=1.0`, out-of-range integer option, or explicit `page_size` outside
    /// `min_page_size..=max_page_size`).
    InvalidAuditOption,
    /// Page length exceeded the effective page size limit.
    PageSizeExceeded,
    /// Duplicate `document_id` appeared on the page.
    DuplicateDocument,
    /// Author exceeded `max_per_author_per_page` without valid single-seller relaxation.
    MaxPerAuthor,
    /// Promoted item present when `promotion_enabled == Some(false)`.
    PromotionNotAllowed,
    /// Promoted count exceeded `floor(effective_page_size * promoted_max_share + 1e-9)`.
    PromotedShareExceeded,
    /// Promoted item lacked `discovery.explain.promoted`.
    PromotedUnlabelled,
    /// Reserved new-author slot item lacked `discovery.explain.new_author_slot`.
    NewAuthorSlotUnlabelled,
    /// `only_seller` item lacked `discovery.explain.only_seller`.
    OnlySellerUnlabelled,
    /// Promoted item was falsely marked `new_author_slot`.
    PromotedInNewAuthorSlot,
}

impl FairnessAuditViolationCode {
    /// Wire string representation matching TypeScript `FairnessAuditViolationCode`.
    pub const fn as_str(self) -> &'static str {
        match self {
            FairnessAuditViolationCode::InvalidItem => "INVALID_ITEM",
            FairnessAuditViolationCode::InvalidAuditOption => "INVALID_AUDIT_OPTION",
            FairnessAuditViolationCode::PageSizeExceeded => "PAGE_SIZE_EXCEEDED",
            FairnessAuditViolationCode::DuplicateDocument => "DUPLICATE_DOCUMENT",
            FairnessAuditViolationCode::MaxPerAuthor => "MAX_PER_AUTHOR",
            FairnessAuditViolationCode::PromotionNotAllowed => "PROMOTION_NOT_ALLOWED",
            FairnessAuditViolationCode::PromotedShareExceeded => "PROMOTED_SHARE_EXCEEDED",
            FairnessAuditViolationCode::PromotedUnlabelled => "PROMOTED_UNLABELLED",
            FairnessAuditViolationCode::NewAuthorSlotUnlabelled => "NEW_AUTHOR_SLOT_UNLABELLED",
            FairnessAuditViolationCode::OnlySellerUnlabelled => "ONLY_SELLER_UNLABELLED",
            FairnessAuditViolationCode::PromotedInNewAuthorSlot => "PROMOTED_IN_NEW_AUTHOR_SLOT",
        }
    }

    /// Parses a wire string into a [`FairnessAuditViolationCode`].
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "INVALID_ITEM" => Some(FairnessAuditViolationCode::InvalidItem),
            "INVALID_AUDIT_OPTION" => Some(FairnessAuditViolationCode::InvalidAuditOption),
            "PAGE_SIZE_EXCEEDED" => Some(FairnessAuditViolationCode::PageSizeExceeded),
            "DUPLICATE_DOCUMENT" => Some(FairnessAuditViolationCode::DuplicateDocument),
            "MAX_PER_AUTHOR" => Some(FairnessAuditViolationCode::MaxPerAuthor),
            "PROMOTION_NOT_ALLOWED" => Some(FairnessAuditViolationCode::PromotionNotAllowed),
            "PROMOTED_SHARE_EXCEEDED" => Some(FairnessAuditViolationCode::PromotedShareExceeded),
            "PROMOTED_UNLABELLED" => Some(FairnessAuditViolationCode::PromotedUnlabelled),
            "NEW_AUTHOR_SLOT_UNLABELLED" => {
                Some(FairnessAuditViolationCode::NewAuthorSlotUnlabelled)
            }
            "ONLY_SELLER_UNLABELLED" => Some(FairnessAuditViolationCode::OnlySellerUnlabelled),
            "PROMOTED_IN_NEW_AUTHOR_SLOT" => {
                Some(FairnessAuditViolationCode::PromotedInNewAuthorSlot)
            }
            _ => None,
        }
    }
}

/// One violation emitted by [`audit_page`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FairnessAuditViolation {
    /// Violation classification.
    pub code: FairnessAuditViolationCode,
    /// Offending `document_id` when applicable.
    pub document_id: Option<String>,
    /// Offending `author_did` when applicable.
    pub author_did: Option<String>,
    /// Observed count when applicable.
    pub count: Option<usize>,
    /// Policy ceiling when applicable.
    pub limit: Option<usize>,
}

/// Options controlling [`audit_page`].
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FairnessAuditOptions {
    /// Maximum allowed page size (defaults to `50`).
    pub max_page_size: usize,
    /// Maximum items per author per page (defaults to `3`).
    pub max_per_author_per_page: usize,
    /// Maximum promoted share (defaults to `0.2`).
    pub promoted_max_share: f64,
    /// Optional enforcement of whether promotion is permitted on this surface.
    pub promotion_enabled: Option<bool>,
    /// Optional requested page size used to compute the promoted quota on short trailing pages.
    pub page_size: Option<usize>,
}

impl Default for FairnessAuditOptions {
    fn default() -> Self {
        Self {
            max_page_size: FairnessConstants::V1.max_page_size,
            max_per_author_per_page: FairnessConstants::V1.max_per_author_per_page,
            promoted_max_share: FairnessConstants::V1.promoted_max_share,
            promotion_enabled: None,
            page_size: None,
        }
    }
}

/// Aggregate summary produced by [`audit_page`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct FairnessAuditSummary {
    /// Total number of items on the page.
    pub total: usize,
    /// Number of distinct valid authors on the page.
    pub unique_authors: usize,
    /// Highest item count for any single author on the page.
    pub max_per_author: usize,
    /// Number of promoted items on the page.
    pub promoted_count: usize,
    /// Number of reserved new-author slot items on the page.
    pub new_author_slots: usize,
}

/// Result returned by [`audit_page`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FairnessAuditReport {
    /// True iff `violations` is empty.
    pub ok: bool,
    /// All detected fairness rule violations.
    pub violations: Vec<FairnessAuditViolation>,
    /// Summary counts for telemetry/audit logs.
    pub summary: FairnessAuditSummary,
}

fn promoted_cap(page_size: usize, max_share: f64) -> usize {
    floor_f64((page_size as f64) * max_share + 1e-9).max(0.0) as usize
}

fn slot_count(page_size: usize) -> usize {
    if page_size >= 5 {
        ((page_size * FairnessConstants::V1.new_author_slots_per_20) / 20).max(1)
    } else {
        0
    }
}

/// Slot positions (0-based) inside a page: `[5, 12]` for 20 results.
pub fn new_author_slot_positions(page_size: usize) -> Vec<usize> {
    let n = slot_count(page_size);
    if n == 0 {
        return Vec::new();
    }
    let base = page_size / 4;
    let step = if n > 1 {
        ((page_size * 7) / 20)
            .min((page_size.saturating_sub(1).saturating_sub(base)) / (n - 1))
            .max(1)
    } else {
        1
    };
    (0..n)
        .map(|i| (base + i * step).min(page_size - 1))
        .collect()
}

fn is_valid_id(s: &str) -> bool {
    let count = s.chars().take(MAX_ID_CODE_POINTS + 1).count();
    (1..=MAX_ID_CODE_POINTS).contains(&count)
}

fn is_nonneg_finite(x: f64) -> bool {
    x.is_finite() && x >= 0.0
}

#[derive(Clone, Copy)]
struct ParsedCandidate<'a> {
    c: &'a FairnessCandidate,
    index: usize,
    first_seen_ms: i64,
    author_first_seen_ms: i64,
}

fn before(a: &ParsedCandidate<'_>, b: &ParsedCandidate<'_>) -> bool {
    if a.c.score != b.c.score {
        return a.c.score > b.c.score;
    }
    if a.first_seen_ms != b.first_seen_ms {
        return a.first_seen_ms > b.first_seen_ms;
    }
    cmp_utf16(&a.c.document_id, &b.c.document_id) == Ordering::Less
}

fn validate_and_parse<'a>(
    candidates: &'a [FairnessCandidate],
    page_size_opt: Option<usize>,
    options: RerankOptions,
) -> Result<(Vec<ParsedCandidate<'a>>, usize), FairnessError> {
    if !(-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(&options.now) {
        return Err(FairnessError::ValidationFailed);
    }
    let page_size = page_size_opt.unwrap_or(FairnessConstants::V1.default_page_size);
    if !(FairnessConstants::V1.min_page_size..=FairnessConstants::V1.max_page_size)
        .contains(&page_size)
    {
        return Err(FairnessError::ValidationFailed);
    }
    let mut parsed = Vec::with_capacity(candidates.len());
    let mut seen = BTreeSet::new();
    for (index, c) in candidates.iter().enumerate() {
        if !is_valid_id(&c.document_id)
            || !is_valid_id(&c.author_did)
            || !is_nonneg_finite(c.score)
            || !is_nonneg_finite(c.components.recency)
            || c.components.text.is_some_and(|v| !is_nonneg_finite(v))
            || c.components.distance.is_some_and(|v| !is_nonneg_finite(v))
            || c.components.age_days.is_some_and(|v| !is_nonneg_finite(v))
        {
            return Err(FairnessError::ValidationFailed);
        }
        let author_first_seen_ms =
            parse_timestamp(&c.author_first_seen_at).ok_or(FairnessError::ValidationFailed)?;
        let first_seen_ms =
            parse_timestamp(&c.first_seen_at).ok_or(FairnessError::ValidationFailed)?;
        if !seen.insert(c.document_id.as_str()) {
            return Err(FairnessError::ValidationFailed);
        }
        parsed.push(ParsedCandidate {
            c,
            index,
            first_seen_ms,
            author_first_seen_ms,
        });
    }
    if !options.promotion_enabled && parsed.iter().any(|p| p.c.promoted) {
        return Err(FairnessError::PromotionNotAllowed);
    }
    for pair in parsed.windows(2) {
        if let [prev, next] = pair {
            if !before(prev, next) {
                return Err(FairnessError::InputUnsorted);
            }
        }
    }
    Ok((parsed, page_size))
}

struct BuiltPage<'a> {
    entries: Vec<(ParsedCandidate<'a>, bool)>,
    only_seller: bool,
    stats: FairnessStats,
}

fn build_page<'a>(pool: &[ParsedCandidate<'a>], page_size: usize, now: i64) -> BuiltPage<'a> {
    let cap = promoted_cap(page_size, FairnessConstants::V1.promoted_max_share);
    let Some(first) = pool.first() else {
        return BuiltPage {
            entries: Vec::new(),
            only_seller: false,
            stats: FairnessStats::default(),
        };
    };
    let top = first.c.score;
    let first_author = first.c.author_did.as_str();
    let single_seller = pool.iter().all(|e| e.c.author_did == first_author);
    let mut per_author: BTreeMap<&'a str, usize> = BTreeMap::new();
    let slots = slot_count(page_size);
    let mut slot_items: Vec<ParsedCandidate<'a>> = Vec::new();
    let mut chosen: BTreeSet<usize> = BTreeSet::new();

    for &e in pool {
        if slot_items.len() >= slots {
            break;
        }
        let age_ms = now.saturating_sub(e.author_first_seen_ms);
        let is_new_author =
            (0..FairnessConstants::V1.new_author_window_days * DAY_MS).contains(&age_ms);
        let used = per_author
            .get(e.c.author_did.as_str())
            .copied()
            .unwrap_or(0);
        if e.c.promoted
            || !is_new_author
            || e.c.score < FairnessConstants::V1.new_author_min_score_ratio * top
            || used >= FairnessConstants::V1.max_per_author_per_page
        {
            continue;
        }
        *per_author.entry(e.c.author_did.as_str()).or_insert(0) += 1;
        chosen.insert(e.index);
        slot_items.push(e);
    }

    let mut regular: Vec<ParsedCandidate<'a>> = Vec::new();
    let mut promos = 0usize;
    let mut author_capped = 0usize;
    let mut promoted_demoted = 0usize;
    for &e in pool {
        if regular.len() + slot_items.len() >= page_size {
            break;
        }
        if chosen.contains(&e.index) {
            continue;
        }
        let used = per_author
            .get(e.c.author_did.as_str())
            .copied()
            .unwrap_or(0);
        if !single_seller && used >= FairnessConstants::V1.max_per_author_per_page {
            author_capped += 1;
            continue;
        }
        if e.c.promoted && promos >= cap {
            promoted_demoted += 1;
            continue;
        }
        if e.c.promoted {
            promos += 1;
        }
        *per_author.entry(e.c.author_did.as_str()).or_insert(0) += 1;
        regular.push(e);
    }

    let mut out: Vec<(ParsedCandidate<'a>, bool)> = regular.iter().map(|&e| (e, false)).collect();
    let positions = new_author_slot_positions(page_size);
    for (i, &e) in slot_items.iter().enumerate() {
        let natural_position = i + regular.iter().filter(|r| r.index < e.index).count();
        let target = positions
            .get(i)
            .copied()
            .unwrap_or(natural_position)
            .min(natural_position)
            .min(out.len());
        out.insert(target, (e, true));
    }
    let only_seller = single_seller && out.len() > FairnessConstants::V1.max_per_author_per_page;
    BuiltPage {
        entries: out,
        only_seller,
        stats: FairnessStats {
            author_capped,
            new_author_slots_filled: slot_items.len(),
            promoted_demoted,
        },
    }
}

fn explain_for(
    c: &FairnessCandidate,
    shown: bool,
    slot: bool,
    only_seller: bool,
) -> Vec<ExplainKey> {
    let k = c.components;
    let mut out = Vec::new();
    if k.text.is_some_and(|t| t > 0.0) {
        let params = match k.match_field {
            Some(f) => vec![("field", ExplainParam::Str(String::from(f.as_str())))],
            None => Vec::new(),
        };
        out.push(ExplainKey {
            key: EXPLAIN_TEXT_MATCH,
            params,
        });
    }
    if k.recency >= 0.5 {
        let params = match k.age_days {
            Some(days) => vec![("ageDays", ExplainParam::Int(floor_f64(days) as i64))],
            None => Vec::new(),
        };
        out.push(ExplainKey {
            key: EXPLAIN_RECENT,
            params,
        });
    }
    if let Some(bucket) = k.distance_bucket {
        out.push(ExplainKey {
            key: EXPLAIN_DISTANCE_BUCKET,
            params: vec![("bucket", ExplainParam::Str(String::from(bucket.as_str())))],
        });
    }
    if shown {
        out.push(ExplainKey {
            key: EXPLAIN_PROMOTED,
            params: Vec::new(),
        });
    }
    if slot {
        out.push(ExplainKey {
            key: EXPLAIN_NEW_AUTHOR_SLOT,
            params: Vec::new(),
        });
    }
    if only_seller {
        out.push(ExplainKey {
            key: EXPLAIN_ONLY_SELLER,
            params: Vec::new(),
        });
    }
    if k.default_ranking == Some(true) {
        out.push(ExplainKey {
            key: EXPLAIN_DEFAULT_RANKING,
            params: Vec::new(),
        });
    }
    out
}

fn to_reranked_items(built: &BuiltPage<'_>) -> Vec<RerankedItem> {
    built
        .entries
        .iter()
        .map(|&(e, slot)| RerankedItem {
            document_id: e.c.document_id.clone(),
            author_did: e.c.author_did.clone(),
            score: e.c.score,
            promoted: e.c.promoted,
            new_author_slot: slot,
            only_seller: built.only_seller,
            explain: explain_for(e.c, e.c.promoted, slot, built.only_seller),
        })
        .collect()
}

/// Re-ranks the top 200 scored candidates deterministically into pages, returning the page
/// starting at `page_params.window_position`.
pub fn rerank(
    candidates: &[FairnessCandidate],
    page_params: PageParams,
    options: RerankOptions,
) -> Result<RerankResult, FairnessError> {
    let (parsed, page_size) = validate_and_parse(candidates, page_params.page_size, options)?;
    let position = page_params.window_position.unwrap_or(0);
    let window_len = parsed.len().min(FairnessConstants::V1.window_size);
    let window = parsed.get(..window_len).unwrap_or(&[]);
    if window.is_empty() {
        return if position == 0 {
            Ok(RerankResult {
                items: Vec::new(),
                next_window_position: None,
                stats: FairnessStats::default(),
            })
        } else {
            Err(FairnessError::InvalidWindowPosition)
        };
    }
    if promoted_cap(page_size, FairnessConstants::V1.promoted_max_share) == 0
        && window.iter().any(|p| p.c.promoted)
    {
        return Err(FairnessError::PromotedQuotaZero);
    }

    let mut pool: Vec<ParsedCandidate<'_>> = window.to_vec();
    let mut start = 0usize;
    while !pool.is_empty() {
        let built = build_page(&pool, page_size, options.now);
        let used: BTreeSet<usize> = built.entries.iter().map(|(e, _)| e.index).collect();
        if start == position {
            let items = to_reranked_items(&built);
            let next = start + used.len();
            let remaining = pool.len().saturating_sub(used.len());
            return Ok(RerankResult {
                items,
                next_window_position: if remaining > 0 { Some(next) } else { None },
                stats: built.stats,
            });
        }
        start += used.len();
        pool.retain(|e| !used.contains(&e.index));
    }
    Err(FairnessError::InvalidWindowPosition)
}

/// Multi-window sliding-carry re-ranker across windows 0, 200, and 400 up to depth 500.
///
/// Mirrors TypeScript `rerankWindowed` exactly: deferred results from earlier windows stay at the
/// front of subsequent windows in score order, so paging never duplicates or drops any result.
pub fn rerank_windowed(
    candidates: &[FairnessCandidate],
    page_params: &WindowedPageParams,
    options: RerankOptions,
) -> Result<WindowedRerankResult, FairnessError> {
    let (parsed, page_size) = validate_and_parse(candidates, page_params.page_size, options)?;
    let depth = parsed.len().min(MAX_QUERY_DEPTH);
    if depth == 0 {
        if page_params.carry.is_some() {
            return Err(FairnessError::InvalidWindowPosition);
        }
        return Ok(WindowedRerankResult {
            items: Vec::new(),
            next_carry: None,
            window_start: 0,
            stats: FairnessStats::default(),
        });
    }
    let scope = parsed.get(..depth).unwrap_or(&[]);
    if promoted_cap(page_size, FairnessConstants::V1.promoted_max_share) == 0
        && scope.iter().any(|p| p.c.promoted)
    {
        return Err(FairnessError::PromotedQuotaZero);
    }

    let (mut loaded_end, deferred_indices) = match &page_params.carry {
        None => (0usize, Vec::new()),
        Some(carry) => {
            if carry.next_window_start > depth || carry.deferred_indices.len() > depth {
                return Err(FairnessError::ValidationFailed);
            }
            let mut prev: Option<usize> = None;
            for &idx in &carry.deferred_indices {
                if idx >= carry.next_window_start || prev.is_some_and(|p| idx <= p) {
                    return Err(FairnessError::ValidationFailed);
                }
                prev = Some(idx);
            }
            (carry.next_window_start, carry.deferred_indices.clone())
        }
    };

    let mut pool: Vec<ParsedCandidate<'_>> = Vec::with_capacity(deferred_indices.len());
    for idx in deferred_indices {
        let entry = scope
            .get(idx)
            .copied()
            .ok_or(FairnessError::ValidationFailed)?;
        pool.push(entry);
    }
    let mut window_start = if loaded_end > 0 {
        ((loaded_end - 1) / FairnessConstants::V1.window_size) * FairnessConstants::V1.window_size
    } else {
        0
    };

    loop {
        let should_open = if loaded_end >= depth {
            false
        } else if pool.is_empty() || pool.len() < page_size {
            true
        } else if let Some(first) = pool.first() {
            pool.iter().all(|e| e.c.author_did == first.c.author_did)
                || build_page(&pool, page_size, options.now).entries.len() < page_size
        } else {
            false
        };
        if !should_open {
            break;
        }
        window_start = loaded_end;
        let next_end = (loaded_end + FairnessConstants::V1.window_size).min(depth);
        if let Some(chunk) = scope.get(loaded_end..next_end) {
            pool.extend_from_slice(chunk);
        }
        loaded_end = next_end;
    }

    if pool.is_empty() {
        return Ok(WindowedRerankResult {
            items: Vec::new(),
            next_carry: None,
            window_start,
            stats: FairnessStats::default(),
        });
    }

    let built = build_page(&pool, page_size, options.now);
    let items = to_reranked_items(&built);
    let used: BTreeSet<usize> = built.entries.iter().map(|(e, _)| e.index).collect();
    let remaining: Vec<usize> = pool
        .iter()
        .filter(|e| !used.contains(&e.index))
        .map(|e| e.index)
        .collect();
    let next_carry = if remaining.is_empty() && loaded_end >= depth {
        None
    } else {
        Some(WindowCarry {
            next_window_start: loaded_end,
            deferred_indices: remaining,
        })
    };
    Ok(WindowedRerankResult {
        items,
        next_carry,
        window_start,
        stats: built.stats,
    })
}

fn has_explain_key(item: &RerankedItem, key: &str) -> bool {
    item.explain.iter().any(|entry| entry.key == key)
}

/// Pure, deterministic fairness auditor matching TypeScript `auditPage`.
///
/// Never mutates or reorders `items`; reports every rule violation with item/author attribution.
pub fn audit_page(items: &[RerankedItem], options: FairnessAuditOptions) -> FairnessAuditReport {
    let mut violations = Vec::new();
    let is_safe_usize = |v: usize| u64::try_from(v).is_ok_and(|n| n <= MAX_SAFE_INTEGER as u64);
    let push_invalid_option = |violations: &mut Vec<FairnessAuditViolation>| {
        violations.push(FairnessAuditViolation {
            code: FairnessAuditViolationCode::InvalidAuditOption,
            document_id: None,
            author_did: None,
            count: None,
            limit: None,
        });
    };

    let valid_max_page_size = options.max_page_size >= 1 && is_safe_usize(options.max_page_size);
    if !valid_max_page_size {
        push_invalid_option(&mut violations);
    }
    let max_page_size = if valid_max_page_size {
        options.max_page_size
    } else {
        0
    };

    let valid_max_per_author = is_safe_usize(options.max_per_author_per_page);
    if !valid_max_per_author {
        push_invalid_option(&mut violations);
    }
    let max_per_author_per_page = if valid_max_per_author {
        options.max_per_author_per_page
    } else {
        0
    };

    let valid_promoted_share =
        options.promoted_max_share.is_finite() && (0.0..=1.0).contains(&options.promoted_max_share);
    if !valid_promoted_share {
        push_invalid_option(&mut violations);
    }
    let promoted_max_share = if valid_promoted_share {
        options.promoted_max_share
    } else {
        0.0
    };

    let promotion_disabled = options.promotion_enabled == Some(false);

    let has_explicit_page_size = options.page_size.is_some();
    let valid_page_size = match options.page_size {
        None => true,
        Some(ps) => {
            valid_max_page_size
                && is_safe_usize(ps)
                && ps >= FairnessConstants::V1.min_page_size
                && ps <= max_page_size
        }
    };
    if has_explicit_page_size && !valid_page_size {
        push_invalid_option(&mut violations);
    }

    let effective_max_size = match options.page_size {
        Some(ps) if valid_page_size => max_page_size.min(ps),
        _ => max_page_size,
    };
    if items.len() > effective_max_size {
        violations.push(FairnessAuditViolation {
            code: FairnessAuditViolationCode::PageSizeExceeded,
            document_id: None,
            author_did: None,
            count: Some(items.len()),
            limit: Some(effective_max_size),
        });
    }

    let mut seen_docs: BTreeSet<&str> = BTreeSet::new();
    let mut author_counts: BTreeMap<&str, usize> = BTreeMap::new();
    let mut author_order: Vec<&str> = Vec::new();
    let mut author_only_seller_all: BTreeMap<&str, bool> = BTreeMap::new();
    let mut promoted_count = 0usize;
    let mut new_author_slots = 0usize;

    for item in items {
        if item.document_id.is_empty()
            || item.author_did.is_empty()
            || !is_nonneg_finite(item.score)
        {
            violations.push(FairnessAuditViolation {
                code: FairnessAuditViolationCode::InvalidItem,
                document_id: None,
                author_did: None,
                count: None,
                limit: None,
            });
            continue;
        }
        if !seen_docs.insert(item.document_id.as_str()) {
            violations.push(FairnessAuditViolation {
                code: FairnessAuditViolationCode::DuplicateDocument,
                document_id: Some(item.document_id.clone()),
                author_did: None,
                count: None,
                limit: None,
            });
        }
        let author_entry = author_counts.entry(item.author_did.as_str());
        if let alloc::collections::btree_map::Entry::Vacant(_) = &author_entry {
            author_order.push(item.author_did.as_str());
        }
        *author_entry.or_insert(0) += 1;
        let only_all = author_only_seller_all
            .entry(item.author_did.as_str())
            .or_insert(true);
        *only_all = *only_all && item.only_seller;

        if item.promoted {
            promoted_count += 1;
            if promotion_disabled {
                violations.push(FairnessAuditViolation {
                    code: FairnessAuditViolationCode::PromotionNotAllowed,
                    document_id: Some(item.document_id.clone()),
                    author_did: None,
                    count: None,
                    limit: None,
                });
            }
            if !has_explain_key(item, EXPLAIN_PROMOTED) {
                violations.push(FairnessAuditViolation {
                    code: FairnessAuditViolationCode::PromotedUnlabelled,
                    document_id: Some(item.document_id.clone()),
                    author_did: None,
                    count: None,
                    limit: None,
                });
            }
            if item.new_author_slot {
                violations.push(FairnessAuditViolation {
                    code: FairnessAuditViolationCode::PromotedInNewAuthorSlot,
                    document_id: Some(item.document_id.clone()),
                    author_did: None,
                    count: None,
                    limit: None,
                });
            }
        }
        if item.new_author_slot {
            new_author_slots += 1;
            if !has_explain_key(item, EXPLAIN_NEW_AUTHOR_SLOT) {
                violations.push(FairnessAuditViolation {
                    code: FairnessAuditViolationCode::NewAuthorSlotUnlabelled,
                    document_id: Some(item.document_id.clone()),
                    author_did: None,
                    count: None,
                    limit: None,
                });
            }
        }
        if item.only_seller && !has_explain_key(item, EXPLAIN_ONLY_SELLER) {
            violations.push(FairnessAuditViolation {
                code: FairnessAuditViolationCode::OnlySellerUnlabelled,
                document_id: Some(item.document_id.clone()),
                author_did: None,
                count: None,
                limit: None,
            });
        }
    }

    let unique_authors = author_counts.len();
    let single_seller_page = unique_authors == 1;
    let mut max_per_author = 0usize;
    for author_did in author_order {
        let count = author_counts.get(author_did).copied().unwrap_or(0);
        if count > max_per_author {
            max_per_author = count;
        }
        let allowed_only_seller = single_seller_page
            && author_only_seller_all
                .get(author_did)
                .copied()
                .unwrap_or(false);
        if count > max_per_author_per_page && !allowed_only_seller {
            violations.push(FairnessAuditViolation {
                code: FairnessAuditViolationCode::MaxPerAuthor,
                document_id: None,
                author_did: Some(String::from(author_did)),
                count: Some(count),
                limit: Some(max_per_author_per_page),
            });
        }
    }

    let promo_base = match options.page_size {
        Some(ps) if valid_page_size => ps,
        _ => items.len(),
    };
    let promo_limit = if has_explicit_page_size && !valid_page_size {
        0
    } else {
        promoted_cap(promo_base, promoted_max_share)
    };
    if promoted_count > promo_limit {
        violations.push(FairnessAuditViolation {
            code: FairnessAuditViolationCode::PromotedShareExceeded,
            document_id: None,
            author_did: None,
            count: Some(promoted_count),
            limit: Some(promo_limit),
        });
    }

    FairnessAuditReport {
        ok: violations.is_empty(),
        violations,
        summary: FairnessAuditSummary {
            total: items.len(),
            unique_authors,
            max_per_author,
            promoted_count,
            new_author_slots,
        },
    }
}
