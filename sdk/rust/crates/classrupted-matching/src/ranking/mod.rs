//! Portable, deterministic, `no_std` ranking and fairness libraries.
//!
//! * [`relevance`] — port of `packages/discovery/src/ranking/relevance/scoring.ts`.
//! * [`fairness`] — port of `packages/discovery/src/ranking/fairness/index.ts`.
//!
//! Both are pure functions: no clock reads (`now` is injected), no randomness, no I/O, no global
//! state, and no `std`.

pub mod fairness;
pub mod relevance;

pub use fairness::{
    audit_page, new_author_slot_positions, rerank, rerank_windowed, FairnessAuditOptions,
    FairnessAuditReport, FairnessAuditSummary, FairnessAuditViolation, FairnessAuditViolationCode,
    FairnessCandidate, FairnessComponents, FairnessConstants, FairnessError, FairnessStats,
    MatchField, PageParams, RerankOptions, RerankResult, RerankedItem, WindowCarry,
    WindowedPageParams, WindowedRerankResult, EXPLAIN_DEFAULT_RANKING, EXPLAIN_DISTANCE_BUCKET,
    EXPLAIN_NEW_AUTHOR_SLOT, EXPLAIN_ONLY_SELLER, EXPLAIN_PROMOTED, EXPLAIN_RECENT,
    EXPLAIN_TEXT_MATCH, MAX_QUERY_DEPTH,
};
pub use relevance::{
    compare_scored, distance_bucket_for_km, explain_components, rank_candidates, score, Bm25Params,
    ConfigOrigin, DistanceBucket, DistanceWeights, ExplainKey, ExplainParam, RankCandidate,
    RankingError, RankingParams, RankingWeights, ScoreComponents, ScoreContext, ScoreExplanation,
    ScoredCandidate, ScoringConfig, DAY_MS, DEFAULT_RANKING_CONFIG, PROMOTION_CAP_MULTIPLIER,
};
