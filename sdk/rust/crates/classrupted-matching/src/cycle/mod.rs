//! Bounded cycle discovery over a directed "gives item to" graph — a faithful port of
//! `packages/mutiny/src/cycle_matching/index.ts` (`discoverCycles`, `canonicalRing`, `cycleKey`).
//!
//! Module map (policy, execution and validation are separate):
//!
//! | Module | Role |
//! |---|---|
//! | `limits` | protocol-default constants, [`MatchLimits`], [`MatchOptions`] (validation, defaults) |
//! | `edge` | [`MatchEdge`] and its validation |
//! | `graph` | sorted, integer-indexed graph (UTF-16 string order lives here) |
//! | `search` | depth-first enumeration with budgets and the injected clock (no policy) |
//! | `policy` | [`CycleScore`], [`RankingPolicy`], the protocol [`ProtocolRanking`] |
//! | `select` | greedy disjoint selection |
//! | `hash`, `ring` | canonical JSON digests, [`canonical_ring`], [`cycle_key`] |
//! | `discover` | [`discover_cycles`] orchestration |
//!
//! Read the crate README for tie-break rules, numeric rules, determinism, complexity and the quirks
//! of the reference implementation that are preserved on purpose.

mod clock;
mod discover;
mod edge;
mod error;
mod graph;
mod hash;
mod limits;
mod policy;
pub mod prepared;
mod ring;
mod search;
mod select;
pub mod weighted;
pub mod wire;

pub use clock::{FixedClock, MonotonicClock};
pub use discover::{discover_cycles, discover_cycles_with, MatchResult, MatchStats};
pub use edge::MatchEdge;
pub use error::{MatchError, TsErrorKind};
pub use limits::{
    MatchLimits, MatchOptions, DEFAULT_EXPANSION_BUDGET, DEFAULT_LMAX, DEFAULT_MAX_SUGGESTIONS,
    DEFAULT_TIME_BUDGET_MS, MAX_DISTANCE_BUCKET, MAX_EXPANSION_BUDGET, MAX_ID_UNITS,
    MAX_INPUT_EDGES, MAX_LMAX, MAX_NODES, MAX_RETAINED_CANDIDATES, MAX_SAFE_INTEGER,
    MAX_SUGGESTIONS, MAX_TIME_BUDGET_MS, MAX_VALUE_DIGITS, MIN_LMAX,
};
pub use policy::{CycleScore, ProtocolRanking, RankedCycle, RankingPolicy};
pub use prepared::{CancelableMatchResult, CycleCancellation, GraphDelta, PreparedGraph};
pub use ring::{canonical_ring, cycle_key};
pub use search::Truncation;
pub use select::CycleSuggestion;
pub use wire::{
    cycle_explanation_from_value, cycle_explanation_to_canonical_json, cycle_explanation_to_value,
    cycle_filter_policy_from_value, cycle_filter_policy_to_canonical_json,
    cycle_filter_policy_to_value, edge_from_value, edge_from_value_with_limits, edge_to_value,
    error_to_wire_value, leg_explanation_from_value, leg_explanation_to_value,
    match_options_from_value, match_options_from_value_with_limits,
    match_options_to_canonical_json, match_options_to_value, result_to_canonical_json,
    result_to_value, score_from_value, score_to_value, suggestion_to_value,
    weighted_policy_from_value, weighted_policy_to_canonical_json, weighted_policy_to_value,
};
