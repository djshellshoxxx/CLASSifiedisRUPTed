//! Limits and options of the cycle engine.
//!
//! Every bound is an explicit parameter ([`MatchLimits`]) with a protocol-default constant, so hosts
//! and tests can tighten it. The defaults are the values hard-coded in
//! `packages/mutiny/src/cycle_matching/index.ts`; an implementation claiming protocol conformance
//! uses [`MatchLimits::PROTOCOL_DEFAULT`].

use super::edge::MatchEdge;
use super::error::MatchError;

/// Largest integer a JavaScript `number` represents exactly (`Number.MAX_SAFE_INTEGER`), `2^53 - 1`.
pub const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

/// Default maximum ring length when `lmax` is not given. TS `options.lmax ?? 5` (L102).
pub const DEFAULT_LMAX: i64 = 5;
/// Default expansion budget. TS `options.expansionBudget ?? 100000` (L103).
pub const DEFAULT_EXPANSION_BUDGET: i64 = 100_000;
/// Default time budget in milliseconds. TS `options.timeBudgetMs ?? 250` (L104).
pub const DEFAULT_TIME_BUDGET_MS: i64 = 250;
/// Default (and maximum) number of suggestions. TS `options.maxSuggestions ?? 500` (L105).
pub const DEFAULT_MAX_SUGGESTIONS: i64 = 500;

/// Smallest ring (two parties swapping). TS `integer(lmax, 2, 8, ...)` (L106).
pub const MIN_LMAX: i64 = 2;
/// Maximum ring length. TS L106 and `canonicalRing` L64.
pub const MAX_LMAX: i64 = 8;
/// Maximum expansion budget. TS L106.
pub const MAX_EXPANSION_BUDGET: i64 = 100_000;
/// Maximum time budget in milliseconds. TS L107.
pub const MAX_TIME_BUDGET_MS: i64 = 250;
/// Maximum number of selected suggestions. TS L107.
pub const MAX_SUGGESTIONS: i64 = 500;
/// Maximum number of input edges. TS L109.
pub const MAX_INPUT_EDGES: usize = 20_000;
/// Maximum number of distinct parties (givers plus receivers). TS L113.
pub const MAX_NODES: usize = 2_000;
/// Maximum number of candidate cycles retained before ranking. TS L155.
pub const MAX_RETAINED_CANDIDATES: usize = 500;
/// Maximum length of an id, in UTF-16 code units (JavaScript `string.length`). TS L50.
pub const MAX_ID_UNITS: usize = 512;
/// Maximum number of decimal digits of `valueMinor`. TS L56 (`[0-9]{0,29}` after the first digit).
pub const MAX_VALUE_DIGITS: usize = 30;
/// Highest distance bucket. TS L57.
pub const MAX_DISTANCE_BUCKET: i64 = 4;

/// Hard bounds enforced by the engine, as an explicit parameter.
///
/// Callers may *tighten* these. They cannot loosen them: every field is clamped to its protocol
/// ceiling (the `MAX_*` constants, the values hard-coded in the reference engine) by
/// [`MatchLimits::clamped`], which the engine applies on entry, so a larger value behaves exactly like
/// the ceiling. The reference engine has no such parameter at all; this is a Rust-side extension
/// (Known Divergence: a Rust caller that tried to loosen a bound is clamped, never honoured).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MatchLimits {
    /// Maximum number of input edges ([`MAX_INPUT_EDGES`]).
    pub max_input_edges: usize,
    /// Maximum number of distinct parties ([`MAX_NODES`]).
    pub max_nodes: usize,
    /// Maximum number of retained candidate cycles ([`MAX_RETAINED_CANDIDATES`]).
    pub max_retained_candidates: usize,
    /// Maximum id length in UTF-16 code units ([`MAX_ID_UNITS`]).
    pub max_id_units: usize,
    /// Upper bound for `lmax` and for `canonical_ring` length ([`MAX_LMAX`]).
    pub max_lmax: i64,
    /// Upper bound for `expansion_budget` ([`MAX_EXPANSION_BUDGET`]).
    pub max_expansion_budget: i64,
    /// Upper bound for `time_budget_ms` ([`MAX_TIME_BUDGET_MS`]).
    pub max_time_budget_ms: i64,
    /// Upper bound for `max_suggestions` ([`MAX_SUGGESTIONS`]).
    pub max_suggestions: i64,
    /// Optional opt-in ceiling on estimated input and index byte footprint (`None` = protocol default).
    ///
    /// When `Some(max_bytes)`, [`crate::cycle::discover_cycles`] rejects inputs whose estimated
    /// byte size (struct/index overhead plus all string payload lengths, including unvalidated
    /// `receiver_offering_listing_cid`) exceeds `max_bytes` with [`MatchError::GraphTooLarge`] before
    /// sorting, cloning, or hashing.
    pub max_estimated_bytes: Option<usize>,
}

impl MatchLimits {
    /// The protocol defaults (the reference engine's constants).
    pub const PROTOCOL_DEFAULT: MatchLimits = MatchLimits {
        max_input_edges: MAX_INPUT_EDGES,
        max_nodes: MAX_NODES,
        max_retained_candidates: MAX_RETAINED_CANDIDATES,
        max_id_units: MAX_ID_UNITS,
        max_lmax: MAX_LMAX,
        max_expansion_budget: MAX_EXPANSION_BUDGET,
        max_time_budget_ms: MAX_TIME_BUDGET_MS,
        max_suggestions: MAX_SUGGESTIONS,
        max_estimated_bytes: None,
    };

    /// Returns a copy of `self` with an opt-in ceiling on estimated input byte size.
    #[must_use]
    pub const fn with_max_memory_bytes(self, max_bytes: usize) -> Self {
        Self {
            max_estimated_bytes: Some(max_bytes),
            ..self
        }
    }
}

impl MatchLimits {
    /// Every field limited to its protocol ceiling (the `MAX_*` constants); values already below the
    /// ceiling are kept.
    ///
    /// The engine applies this at every entry point ([`crate::cycle::discover_cycles`],
    /// [`crate::cycle::canonical_ring`], [`crate::cycle::cycle_key`]), so a limit can only be
    /// *tightened*: a larger value is silently replaced by the ceiling, exactly as if the reference
    /// engine's hard-coded constants were in force, and can never reach an allocation or a loop bound
    /// (for example `max_lmax = 2^53 - 1` used to be usable as a `Vec::with_capacity` argument).
    #[must_use]
    pub const fn clamped(self) -> MatchLimits {
        const fn min_i64(a: i64, b: i64) -> i64 {
            if a < b {
                a
            } else {
                b
            }
        }
        const fn min_usize(a: usize, b: usize) -> usize {
            if a < b {
                a
            } else {
                b
            }
        }
        MatchLimits {
            max_input_edges: min_usize(self.max_input_edges, MAX_INPUT_EDGES),
            max_nodes: min_usize(self.max_nodes, MAX_NODES),
            max_retained_candidates: min_usize(
                self.max_retained_candidates,
                MAX_RETAINED_CANDIDATES,
            ),
            max_id_units: min_usize(self.max_id_units, MAX_ID_UNITS),
            max_lmax: min_i64(self.max_lmax, MAX_LMAX),
            max_expansion_budget: min_i64(self.max_expansion_budget, MAX_EXPANSION_BUDGET),
            max_time_budget_ms: min_i64(self.max_time_budget_ms, MAX_TIME_BUDGET_MS),
            max_suggestions: min_i64(self.max_suggestions, MAX_SUGGESTIONS),
            max_estimated_bytes: self.max_estimated_bytes,
        }
    }
}

/// Estimates the input and working-index byte footprint of `edges` using saturating arithmetic.
pub(crate) fn estimate_input_bytes(edges: &[MatchEdge]) -> usize {
    let fixed_per_edge = core::mem::size_of::<MatchEdge>()
        .saturating_add(core::mem::size_of::<&MatchEdge>())
        .saturating_add(48);
    let mut total = 0usize;
    for e in edges {
        let offer_len = e
            .receiver_offering_listing_cid
            .as_deref()
            .map_or(0, str::len);
        let payload = e
            .giver_id
            .len()
            .saturating_add(e.receiver_id.len())
            .saturating_add(e.inventory_item_id.len())
            .saturating_add(e.listing_cid.len())
            .saturating_add(e.want_cid.len())
            .saturating_add(offer_len)
            .saturating_add(e.value_minor.len())
            .saturating_add(e.currency.len());
        total = total.saturating_add(fixed_per_edge).saturating_add(payload);
    }
    total
}

impl Default for MatchLimits {
    fn default() -> Self {
        Self::PROTOCOL_DEFAULT
    }
}

/// Per-call options. Numeric options are signed so that out-of-range inputs reach validation and
/// produce the reference engine's error instead of being unrepresentable. `None` selects the
/// default (`??` in the TypeScript engine).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MatchOptions<'a> {
    /// Current time in milliseconds since the epoch; also the upper bound of every
    /// `want_created_at`. Must be in `0..=2^53-1`.
    pub now: i64,
    /// If set, only rings in which this party gives are suggested (other rings still consume budget
    /// and count towards `cycles_found`).
    pub local_principal: Option<&'a str>,
    /// Maximum ring length, default [`DEFAULT_LMAX`].
    pub lmax: Option<i64>,
    /// Maximum number of edge examinations, default [`DEFAULT_EXPANSION_BUDGET`].
    pub expansion_budget: Option<i64>,
    /// Time budget in injected-clock milliseconds, default [`DEFAULT_TIME_BUDGET_MS`].
    pub time_budget_ms: Option<i64>,
    /// Maximum number of selected suggestions, default [`DEFAULT_MAX_SUGGESTIONS`].
    pub max_suggestions: Option<i64>,
}

impl<'a> MatchOptions<'a> {
    /// All defaults at time `now`.
    ///
    /// The defaults ([`DEFAULT_LMAX`] 5, [`DEFAULT_EXPANSION_BUDGET`] 100,000,
    /// [`DEFAULT_TIME_BUDGET_MS`] 250 ms, [`DEFAULT_MAX_SUGGESTIONS`] 500) are the protocol's and are
    /// **not** clamped to the [`MatchLimits`] the call runs under. A host that tightens a limit
    /// below its default (for example `max_lmax` of 3, or `max_time_budget_ms` of 100) therefore
    /// gets the matching `Invalid*` error ([`MatchError::InvalidLmax`], `InvalidTimeBudget`, ...)
    /// when a call is made with options built from `MatchOptions::new(now)` (the constructor itself cannot fail): fail closed, never a silent clamp. Set the option
    /// explicitly (`lmax: Some(3)`) when you tighten the limit.
    pub const fn new(now: i64) -> Self {
        Self {
            now,
            local_principal: None,
            lmax: None,
            expansion_budget: None,
            time_budget_ms: None,
            max_suggestions: None,
        }
    }

    /// Validates the options in the reference engine's order and resolves defaults.
    pub(crate) fn resolve(&self, limits: &MatchLimits) -> Result<ResolvedOptions<'a>, MatchError> {
        let limits = &limits.clamped();
        if !in_range(self.now, 0, MAX_SAFE_INTEGER) {
            return Err(MatchError::InvalidNow);
        }
        let lmax = self.lmax.unwrap_or(DEFAULT_LMAX);
        let expansion_budget = self.expansion_budget.unwrap_or(DEFAULT_EXPANSION_BUDGET);
        let time_budget_ms = self.time_budget_ms.unwrap_or(DEFAULT_TIME_BUDGET_MS);
        let max_suggestions = self.max_suggestions.unwrap_or(DEFAULT_MAX_SUGGESTIONS);
        if !in_range(lmax, MIN_LMAX, limits.max_lmax) {
            return Err(MatchError::InvalidLmax);
        }
        if !in_range(expansion_budget, 1, limits.max_expansion_budget) {
            return Err(MatchError::InvalidExpansionBudget);
        }
        if !in_range(time_budget_ms, 1, limits.max_time_budget_ms) {
            return Err(MatchError::InvalidTimeBudget);
        }
        if !in_range(max_suggestions, 1, limits.max_suggestions) {
            return Err(MatchError::InvalidSuggestionLimit);
        }
        if let Some(principal) = self.local_principal {
            if !is_valid_id(principal, limits.max_id_units) {
                return Err(MatchError::InvalidLocalPrincipal);
            }
        }
        Ok(ResolvedOptions {
            now: self.now,
            local_principal: self.local_principal,
            lmax,
            expansion_budget,
            time_budget_ms,
            max_suggestions,
        })
    }
}

/// Options after validation and default resolution.
#[derive(Clone, Copy, Debug)]
pub(crate) struct ResolvedOptions<'a> {
    pub(crate) now: i64,
    pub(crate) local_principal: Option<&'a str>,
    pub(crate) lmax: i64,
    pub(crate) expansion_budget: i64,
    pub(crate) time_budget_ms: i64,
    pub(crate) max_suggestions: i64,
}

/// `Number.isSafeInteger(value) && min <= value <= max`, for `i64` values.
pub(crate) fn in_range(value: i64, min: i64, max: i64) -> bool {
    (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(&value) && (min..=max).contains(&value)
}

/// A valid id: non-empty and at most `max_units` UTF-16 code units (TS `id`, L50).
pub(crate) fn is_valid_id(s: &str, max_units: usize) -> bool {
    !s.is_empty() && utf16_len_at_most(s, max_units)
}

/// `s.encode_utf16().count() <= max` without scanning past the bound.
pub(crate) fn utf16_len_at_most(s: &str, max: usize) -> bool {
    let mut n = 0usize;
    for c in s.chars() {
        n += c.len_utf16();
        if n > max {
            return false;
        }
    }
    true
}
