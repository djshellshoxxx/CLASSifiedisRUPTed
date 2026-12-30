//! Portable, deterministic, `no_std` ranking and fairness libraries.
//!
//! * [`relevance`] — port of `packages/discovery/src/ranking/relevance/scoring.ts`.
//! * [`fairness`] — port of `packages/discovery/src/ranking/fairness/index.ts`.
//! * [`wire`] — deterministic `no_std`, zero-`serde` [`classrupted_codec::Value`] codecs and
//!   JSON entry helpers matching TypeScript camelCase wire shapes.
//!
//! Both are pure functions: no clock reads (`now` is injected), no randomness, no I/O, no global
//! state, and no `std`.

pub mod fairness;
pub mod relevance;
pub mod wire;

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
    compare_scored, deduplicate_ranked_candidates_by_with, deduplicate_ranked_candidates_with,
    distance_bucket_between_cells, distance_bucket_for_km, distance_non_increasing,
    explain_components, is_valid_reason_note, is_valid_region_cell, rank_candidates,
    rank_with_approximate_match_with, score, score_text_relevance_with, validate_ranking_params,
    validate_scoring_config, weights_sum_to_one, ApproximateRankCandidate,
    ApproximateScoredCandidate, AvgFieldLengths, Bm25Params, ConfigOrigin, DistanceBucket,
    DistanceWeights, ExplainKey, ExplainParam, RankCandidate, RankedCandidateRef, RankingError,
    RankingParams, RankingWeights, RegionPort, ScoreComponents, ScoreContext, ScoreExplanation,
    ScoredCandidate, ScoringConfig, TermMatch, TextBm25Config, TextDocument, TextFieldName,
    TextMatchKind, TextRelevanceResult, DAY_MS, DEFAULT_RANKING_CONFIG, DEFAULT_RANKING_PARAMS,
    MAX_DOCUMENT_ID_UNITS, MAX_REASON_NOTE_CODE_POINTS, PROMOTION_CAP_MULTIPLIER,
};
#[cfg(feature = "nfc")]
pub use relevance::{
    deduplicate_ranked_candidates, deduplicate_ranked_candidates_by, rank_with_approximate_match,
    score_text_relevance,
};
pub use wire::{
    audit_page_value, fairness_audit_options_from_value, fairness_audit_options_to_value,
    fairness_audit_report_from_value, fairness_audit_report_to_canonical_json,
    fairness_audit_report_to_value, fairness_candidate_from_value, fairness_candidate_to_value,
    page_params_from_value, page_params_to_value, rank_candidate_from_value,
    rank_candidate_to_value, rank_candidates_value, rerank_options_from_value,
    rerank_options_to_value, rerank_result_from_value, rerank_result_to_canonical_json,
    rerank_result_to_value, rerank_value, rerank_windowed_value, reranked_item_from_value,
    reranked_item_to_value, score_context_from_value, score_context_to_value,
    score_explanation_from_value, score_explanation_to_value, scored_candidate_from_value,
    scored_candidate_to_value, scored_candidates_to_canonical_json, scoring_config_from_value,
    scoring_config_to_value, windowed_page_params_from_value, windowed_page_params_to_value,
    windowed_rerank_result_from_value, windowed_rerank_result_to_canonical_json,
    windowed_rerank_result_to_value,
};
