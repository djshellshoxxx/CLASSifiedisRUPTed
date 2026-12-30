//! Deterministic, `no_std`, zero-`serde` wire conversions between [`classrupted_codec::Value`]
//! (and RFC 8785 JCS canonical JSON) and relevance / fairness ranking types.
//!
//! Field names match the TypeScript camelCase wire shapes of
//! `packages/discovery/src/ranking/relevance/scoring.ts` and
//! `packages/discovery/src/ranking/fairness/index.ts`.

use super::fairness::{
    rerank, rerank_windowed, FairnessAuditOptions, FairnessAuditReport, FairnessAuditSummary,
    FairnessAuditViolation, FairnessAuditViolationCode, FairnessCandidate, FairnessComponents,
    FairnessConstants, FairnessError, FairnessStats, MatchField, PageParams, RerankOptions,
    RerankResult, RerankedItem, WindowCarry, WindowedPageParams, WindowedRerankResult,
    EXPLAIN_DEFAULT_RANKING, EXPLAIN_DISTANCE_BUCKET, EXPLAIN_NEW_AUTHOR_SLOT, EXPLAIN_ONLY_SELLER,
    EXPLAIN_PROMOTED, EXPLAIN_RECENT, EXPLAIN_TEXT_MATCH,
};
use super::relevance::{
    floor_f64, parse_timestamp, rank_candidates, Bm25Params, ConfigOrigin, DistanceBucket,
    DistanceWeights, ExplainKey, ExplainParam, RankCandidate, RankingError, RankingParams,
    RankingWeights, ScoreComponents, ScoreContext, ScoreExplanation, ScoredCandidate,
    ScoringConfig, DEFAULT_RANKING_CONFIG,
};
use crate::cycle::MAX_SAFE_INTEGER;
use alloc::collections::{BTreeMap, BTreeSet};
use alloc::string::String;
use alloc::vec::Vec;
use classrupted_codec::{canonicalize, CanonOptions, Object, Value};

const RANK_CANDIDATE_KEYS: &[&str] = &[
    "documentId",
    "firstSeenAt",
    "claimedPublishedAt",
    "bm25",
    "distanceBucket",
    "promoted",
    "promotedUntil",
];
const SCORING_CONFIG_KEYS: &[&str] = &[
    "origin",
    "version",
    "weights",
    "bm25",
    "recencyHalfLifeDays",
    "distanceWeights",
    "promotionBoost",
];
const WEIGHTS_KEYS: &[&str] = &["text", "recency", "distance"];
const BM25_KEYS: &[&str] = &["titleWeight", "bodyWeight", "k"];
const DISTANCE_WEIGHTS_KEYS: &[&str] = &["lt5", "5_10", "10_25", "25_50", "gt50"];
const SCORE_CONTEXT_KEYS: &[&str] = &["now", "hasText", "hasDistance", "promotionEnabled"];
const SCORE_COMPONENTS_KEYS: &[&str] = &[
    "text",
    "recency",
    "distance",
    "weights",
    "ageDays",
    "base",
    "multiplier",
    "final",
    "promotedApplied",
    "distanceBucket",
];
const SCORE_EXPLANATION_KEYS: &[&str] = &["documentId", "components", "explain", "promotedLabel"];
const SCORED_CANDIDATE_KEYS: &[&str] = &[
    "documentId",
    "components",
    "explain",
    "promotedLabel",
    "score",
    "firstSeenAt",
];
const EXPLAIN_KEY_KEYS: &[&str] = &["key", "params"];
const FAIRNESS_COMPONENTS_KEYS: &[&str] = &[
    "text",
    "recency",
    "distance",
    "matchField",
    "distanceBucket",
    "ageDays",
    "defaultRanking",
];
const FAIRNESS_CANDIDATE_KEYS: &[&str] = &[
    "documentId",
    "authorDid",
    "score",
    "promoted",
    "authorFirstSeenAt",
    "firstSeenAt",
    "components",
];
const PAGE_PARAMS_KEYS: &[&str] = &["pageSize", "windowPosition"];
const RERANK_OPTIONS_KEYS: &[&str] = &["now", "promotionEnabled"];
const RERANKED_ITEM_KEYS: &[&str] = &[
    "documentId",
    "authorDid",
    "score",
    "promoted",
    "newAuthorSlot",
    "onlySeller",
    "explain",
];
const FAIRNESS_STATS_KEYS: &[&str] = &["authorCapped", "newAuthorSlotsFilled", "promotedDemoted"];
const RERANK_RESULT_KEYS: &[&str] = &["items", "nextWindowPosition", "stats"];
const WINDOW_CARRY_KEYS: &[&str] = &["nextWindowStart", "deferredIndices"];
const WINDOWED_PAGE_PARAMS_KEYS: &[&str] = &["pageSize", "carry"];
const WINDOWED_RERANK_RESULT_KEYS: &[&str] = &["items", "nextCarry", "windowStart", "stats"];
const AUDIT_OPTIONS_KEYS: &[&str] = &[
    "maxPageSize",
    "maxPerAuthorPerPage",
    "promotedMaxShare",
    "promotionEnabled",
    "pageSize",
];
const AUDIT_VIOLATION_KEYS: &[&str] = &["code", "documentId", "authorDid", "count", "limit"];
const AUDIT_SUMMARY_KEYS: &[&str] = &[
    "total",
    "uniqueAuthors",
    "maxPerAuthor",
    "promotedCount",
    "newAuthorSlots",
];
const AUDIT_REPORT_KEYS: &[&str] = &["ok", "violations", "summary"];

fn safe_i64(v: &Value) -> Option<i64> {
    let n = v.as_f64()?;
    let limit = MAX_SAFE_INTEGER as f64;
    if !(-limit..=limit).contains(&n) {
        return None;
    }
    let i = n as i64;
    (i as f64 == n).then_some(i)
}

fn safe_usize(v: &Value) -> Option<usize> {
    usize::try_from(safe_i64(v)?).ok()
}

fn safe_u32(v: &Value) -> Option<u32> {
    u32::try_from(safe_i64(v)?).ok()
}

fn finite_f64(v: &Value) -> Option<f64> {
    v.as_f64().filter(|n| n.is_finite())
}

fn check_finite(n: f64) -> Option<f64> {
    n.is_finite().then_some(n)
}

fn i64_to_safe_f64(v: i64) -> Option<f64> {
    (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER)
        .contains(&v)
        .then_some(v as f64)
}

fn usize_to_safe_f64(v: usize) -> Option<f64> {
    let as_u64 = u64::try_from(v).ok()?;
    (as_u64 <= MAX_SAFE_INTEGER as u64).then_some(as_u64 as f64)
}

fn check_keys<E: Copy>(obj: &Object, allowed: &[&str], err: E) -> Result<(), E> {
    for key in obj.keys() {
        if !allowed.contains(&key) {
            return Err(err);
        }
    }
    Ok(())
}

fn intern_explain_key(key: &str) -> Option<&'static str> {
    match key {
        EXPLAIN_TEXT_MATCH => Some(EXPLAIN_TEXT_MATCH),
        EXPLAIN_RECENT => Some(EXPLAIN_RECENT),
        EXPLAIN_DISTANCE_BUCKET => Some(EXPLAIN_DISTANCE_BUCKET),
        EXPLAIN_PROMOTED => Some(EXPLAIN_PROMOTED),
        EXPLAIN_NEW_AUTHOR_SLOT => Some(EXPLAIN_NEW_AUTHOR_SLOT),
        EXPLAIN_ONLY_SELLER => Some(EXPLAIN_ONLY_SELLER),
        EXPLAIN_DEFAULT_RANKING => Some(EXPLAIN_DEFAULT_RANKING),
        _ => None,
    }
}

fn intern_explain_param_name(name: &str) -> Option<&'static str> {
    match name {
        "field" => Some("field"),
        "ageDays" => Some("ageDays"),
        "bucket" => Some("bucket"),
        "version" => Some("version"),
        _ => None,
    }
}

fn explain_key_to_value<E: Copy>(entry: &ExplainKey, err: E) -> Result<Value, E> {
    let mut params = Vec::with_capacity(entry.params.len());
    for (name, val) in &entry.params {
        let encoded = match val {
            ExplainParam::Str(s) => Value::String(s.clone()),
            ExplainParam::Int(i) => Value::Number(i64_to_safe_f64(*i).ok_or(err)?),
        };
        params.push((String::from(*name), encoded));
    }
    let params_obj = Object::from_members(params)
        .map(Value::Object)
        .map_err(|_| err)?;
    let members = alloc::vec![
        (String::from("key"), Value::String(String::from(entry.key))),
        (String::from("params"), params_obj),
    ];
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| err)
}

fn explain_key_from_value<E: Copy>(value: &Value, err: E) -> Result<ExplainKey, E> {
    let obj = value.as_object().ok_or(err)?;
    check_keys(obj, EXPLAIN_KEY_KEYS, err)?;
    let key_str = obj.get("key").and_then(Value::as_str).ok_or(err)?;
    let key = intern_explain_key(key_str).ok_or(err)?;
    let params_obj = obj.get("params").and_then(Value::as_object).ok_or(err)?;
    let mut params = Vec::with_capacity(params_obj.len());
    for (k, v) in params_obj {
        let name = intern_explain_param_name(k).ok_or(err)?;
        let param = if let Some(s) = v.as_str() {
            ExplainParam::Str(String::from(s))
        } else if let Some(i) = safe_i64(v) {
            ExplainParam::Int(i)
        } else {
            return Err(err);
        };
        params.push((name, param));
    }
    Ok(ExplainKey { key, params })
}

fn weights_to_value(w: &RankingWeights) -> Result<Value, RankingError> {
    let members = alloc::vec![
        (
            String::from("text"),
            Value::Number(check_finite(w.text).ok_or(RankingError::InvalidConfig)?),
        ),
        (
            String::from("recency"),
            Value::Number(check_finite(w.recency).ok_or(RankingError::InvalidConfig)?),
        ),
        (
            String::from("distance"),
            Value::Number(check_finite(w.distance).ok_or(RankingError::InvalidConfig)?),
        ),
    ];
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| RankingError::InvalidConfig)
}

fn weights_from_value(value: &Value) -> Result<RankingWeights, RankingError> {
    let obj = value.as_object().ok_or(RankingError::InvalidConfig)?;
    check_keys(obj, WEIGHTS_KEYS, RankingError::InvalidConfig)?;
    Ok(RankingWeights {
        text: obj
            .get("text")
            .and_then(finite_f64)
            .ok_or(RankingError::InvalidConfig)?,
        recency: obj
            .get("recency")
            .and_then(finite_f64)
            .ok_or(RankingError::InvalidConfig)?,
        distance: obj
            .get("distance")
            .and_then(finite_f64)
            .ok_or(RankingError::InvalidConfig)?,
    })
}

/// Converts a [`RankCandidate`] into a [`classrupted_codec::Value`] object using camelCase wire keys.
pub fn rank_candidate_to_value(candidate: &RankCandidate) -> Result<Value, RankingError> {
    let mut members: Vec<(String, Value)> = Vec::with_capacity(7);
    members.push((
        String::from("documentId"),
        Value::String(candidate.document_id.clone()),
    ));
    members.push((
        String::from("firstSeenAt"),
        Value::String(candidate.first_seen_at.clone()),
    ));
    if let Some(ts) = &candidate.claimed_published_at {
        members.push((
            String::from("claimedPublishedAt"),
            Value::String(ts.clone()),
        ));
    }
    if let Some(bm25) = candidate.bm25 {
        let n = check_finite(bm25).ok_or(RankingError::InvalidBm25)?;
        members.push((String::from("bm25"), Value::Number(n)));
    }
    if let Some(bucket) = candidate.distance_bucket {
        members.push((
            String::from("distanceBucket"),
            Value::String(String::from(bucket.as_str())),
        ));
    }
    if let Some(promoted) = candidate.promoted {
        members.push((String::from("promoted"), Value::Bool(promoted)));
    }
    if let Some(until) = &candidate.promoted_until {
        members.push((String::from("promotedUntil"), Value::String(until.clone())));
    }
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| RankingError::InvalidInput)
}

/// Strictly decodes a [`RankCandidate`] from a [`classrupted_codec::Value`] object.
pub fn rank_candidate_from_value(value: &Value) -> Result<RankCandidate, RankingError> {
    let obj = value.as_object().ok_or(RankingError::InvalidInput)?;
    check_keys(obj, RANK_CANDIDATE_KEYS, RankingError::InvalidInput)?;

    let document_id = String::from(
        obj.get("documentId")
            .and_then(Value::as_str)
            .ok_or(RankingError::InvalidDocumentId)?,
    );
    let first_seen_at = String::from(
        obj.get("firstSeenAt")
            .and_then(Value::as_str)
            .ok_or(RankingError::InvalidTimestamp)?,
    );
    let claimed_published_at = match obj.get("claimedPublishedAt") {
        None => None,
        Some(v) => Some(String::from(
            v.as_str().ok_or(RankingError::InvalidTimestamp)?,
        )),
    };
    let bm25 = match obj.get("bm25") {
        None => None,
        Some(v) => Some(finite_f64(v).ok_or(RankingError::InvalidBm25)?),
    };
    let distance_bucket = match obj.get("distanceBucket") {
        None => None,
        Some(v) => {
            let s = v.as_str().ok_or(RankingError::InvalidInput)?;
            Some(DistanceBucket::parse(s).ok_or(RankingError::InvalidInput)?)
        }
    };
    let promoted = match obj.get("promoted") {
        None => None,
        Some(v) => Some(v.as_bool().ok_or(RankingError::InvalidInput)?),
    };
    let promoted_until = match obj.get("promotedUntil") {
        None => None,
        Some(v) => Some(String::from(
            v.as_str().ok_or(RankingError::InvalidTimestamp)?,
        )),
    };
    Ok(RankCandidate {
        document_id,
        first_seen_at,
        claimed_published_at,
        bm25,
        distance_bucket,
        promoted,
        promoted_until,
    })
}

/// Converts a [`ScoringConfig`] into a [`classrupted_codec::Value`] object using camelCase wire keys.
pub fn scoring_config_to_value(config: &ScoringConfig) -> Result<Value, RankingError> {
    let p = &config.params;
    let weights = weights_to_value(&p.weights)?;
    let bm25_members = alloc::vec![
        (
            String::from("titleWeight"),
            Value::Number(check_finite(p.bm25.title_weight).ok_or(RankingError::InvalidConfig)?),
        ),
        (
            String::from("bodyWeight"),
            Value::Number(check_finite(p.bm25.body_weight).ok_or(RankingError::InvalidConfig)?),
        ),
        (
            String::from("k"),
            Value::Number(check_finite(p.bm25.k).ok_or(RankingError::InvalidConfig)?),
        ),
    ];
    let bm25 = Object::from_members(bm25_members)
        .map(Value::Object)
        .map_err(|_| RankingError::InvalidConfig)?;

    let dw = &p.distance_weights;
    let dw_members = alloc::vec![
        (
            String::from("lt5"),
            Value::Number(check_finite(dw.lt5).ok_or(RankingError::InvalidConfig)?),
        ),
        (
            String::from("5_10"),
            Value::Number(check_finite(dw.km5_10).ok_or(RankingError::InvalidConfig)?),
        ),
        (
            String::from("10_25"),
            Value::Number(check_finite(dw.km10_25).ok_or(RankingError::InvalidConfig)?),
        ),
        (
            String::from("25_50"),
            Value::Number(check_finite(dw.km25_50).ok_or(RankingError::InvalidConfig)?),
        ),
        (
            String::from("gt50"),
            Value::Number(check_finite(dw.gt50).ok_or(RankingError::InvalidConfig)?),
        ),
    ];
    let distance_weights = Object::from_members(dw_members)
        .map(Value::Object)
        .map_err(|_| RankingError::InvalidConfig)?;

    let members = alloc::vec![
        (
            String::from("origin"),
            Value::String(String::from(config.origin.as_str())),
        ),
        (
            String::from("version"),
            Value::Number(f64::from(config.version)),
        ),
        (String::from("weights"), weights),
        (String::from("bm25"), bm25),
        (
            String::from("recencyHalfLifeDays"),
            Value::Number(f64::from(p.recency_half_life_days)),
        ),
        (String::from("distanceWeights"), distance_weights),
        (
            String::from("promotionBoost"),
            Value::Number(check_finite(p.promotion_boost).ok_or(RankingError::InvalidConfig)?),
        ),
    ];
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| RankingError::InvalidConfig)
}

/// Strictly decodes a [`ScoringConfig`] from a [`classrupted_codec::Value`] object.
pub fn scoring_config_from_value(value: &Value) -> Result<ScoringConfig, RankingError> {
    let obj = value.as_object().ok_or(RankingError::InvalidConfig)?;
    check_keys(obj, SCORING_CONFIG_KEYS, RankingError::InvalidConfig)?;

    let origin_str = obj
        .get("origin")
        .and_then(Value::as_str)
        .ok_or(RankingError::InvalidConfig)?;
    let origin = ConfigOrigin::parse(origin_str).ok_or(RankingError::InvalidConfig)?;
    let version = obj
        .get("version")
        .and_then(safe_u32)
        .ok_or(RankingError::InvalidConfig)?;
    let weights = weights_from_value(obj.get("weights").ok_or(RankingError::InvalidConfig)?)?;

    let bm25_obj = obj
        .get("bm25")
        .and_then(Value::as_object)
        .ok_or(RankingError::InvalidConfig)?;
    check_keys(bm25_obj, BM25_KEYS, RankingError::InvalidConfig)?;
    let bm25 = Bm25Params {
        title_weight: bm25_obj
            .get("titleWeight")
            .and_then(finite_f64)
            .ok_or(RankingError::InvalidConfig)?,
        body_weight: bm25_obj
            .get("bodyWeight")
            .and_then(finite_f64)
            .ok_or(RankingError::InvalidConfig)?,
        k: bm25_obj
            .get("k")
            .and_then(finite_f64)
            .ok_or(RankingError::InvalidConfig)?,
    };

    let recency_half_life_days = obj
        .get("recencyHalfLifeDays")
        .and_then(safe_u32)
        .ok_or(RankingError::InvalidConfig)?;

    let dw_obj = obj
        .get("distanceWeights")
        .and_then(Value::as_object)
        .ok_or(RankingError::InvalidConfig)?;
    check_keys(dw_obj, DISTANCE_WEIGHTS_KEYS, RankingError::InvalidConfig)?;
    let distance_weights = DistanceWeights {
        lt5: dw_obj
            .get("lt5")
            .and_then(finite_f64)
            .ok_or(RankingError::InvalidConfig)?,
        km5_10: dw_obj
            .get("5_10")
            .and_then(finite_f64)
            .ok_or(RankingError::InvalidConfig)?,
        km10_25: dw_obj
            .get("10_25")
            .and_then(finite_f64)
            .ok_or(RankingError::InvalidConfig)?,
        km25_50: dw_obj
            .get("25_50")
            .and_then(finite_f64)
            .ok_or(RankingError::InvalidConfig)?,
        gt50: dw_obj
            .get("gt50")
            .and_then(finite_f64)
            .ok_or(RankingError::InvalidConfig)?,
    };

    let promotion_boost = obj
        .get("promotionBoost")
        .and_then(finite_f64)
        .ok_or(RankingError::InvalidConfig)?;

    Ok(ScoringConfig {
        params: RankingParams {
            weights,
            bm25,
            recency_half_life_days,
            distance_weights,
            promotion_boost,
        },
        origin,
        version,
    })
}

/// Converts a [`ScoreContext`] into a [`classrupted_codec::Value`] object using camelCase wire keys.
pub fn score_context_to_value(ctx: &ScoreContext) -> Result<Value, RankingError> {
    let now = i64_to_safe_f64(ctx.now).ok_or(RankingError::InvalidNow)?;
    let members = alloc::vec![
        (String::from("now"), Value::Number(now)),
        (String::from("hasText"), Value::Bool(ctx.has_text)),
        (String::from("hasDistance"), Value::Bool(ctx.has_distance)),
        (
            String::from("promotionEnabled"),
            Value::Bool(ctx.promotion_enabled),
        ),
    ];
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| RankingError::InvalidInput)
}

/// Strictly decodes a [`ScoreContext`] from a [`classrupted_codec::Value`] object.
pub fn score_context_from_value(value: &Value) -> Result<ScoreContext, RankingError> {
    let obj = value.as_object().ok_or(RankingError::InvalidInput)?;
    check_keys(obj, SCORE_CONTEXT_KEYS, RankingError::InvalidInput)?;
    let now = obj
        .get("now")
        .and_then(safe_i64)
        .ok_or(RankingError::InvalidNow)?;
    let has_text = obj
        .get("hasText")
        .and_then(Value::as_bool)
        .ok_or(RankingError::InvalidInput)?;
    let has_distance = obj
        .get("hasDistance")
        .and_then(Value::as_bool)
        .ok_or(RankingError::InvalidInput)?;
    let promotion_enabled = obj
        .get("promotionEnabled")
        .and_then(Value::as_bool)
        .ok_or(RankingError::InvalidInput)?;
    Ok(ScoreContext {
        now,
        has_text,
        has_distance,
        promotion_enabled,
    })
}

fn score_components_to_value(c: &ScoreComponents) -> Result<Value, RankingError> {
    let text = match c.text {
        None => Value::Null,
        Some(n) => Value::Number(check_finite(n).ok_or(RankingError::InvalidInput)?),
    };
    let distance = match c.distance {
        None => Value::Null,
        Some(n) => Value::Number(check_finite(n).ok_or(RankingError::InvalidInput)?),
    };
    let distance_bucket = match c.distance_bucket {
        None => Value::Null,
        Some(b) => Value::String(String::from(b.as_str())),
    };
    let members = alloc::vec![
        (String::from("text"), text),
        (
            String::from("recency"),
            Value::Number(check_finite(c.recency).ok_or(RankingError::InvalidInput)?),
        ),
        (String::from("distance"), distance),
        (String::from("weights"), weights_to_value(&c.weights)?),
        (
            String::from("ageDays"),
            Value::Number(check_finite(c.age_days).ok_or(RankingError::InvalidInput)?),
        ),
        (
            String::from("base"),
            Value::Number(check_finite(c.base).ok_or(RankingError::InvalidInput)?),
        ),
        (
            String::from("multiplier"),
            Value::Number(check_finite(c.multiplier).ok_or(RankingError::InvalidInput)?),
        ),
        (
            String::from("final"),
            Value::Number(check_finite(c.final_score).ok_or(RankingError::InvalidInput)?),
        ),
        (
            String::from("promotedApplied"),
            Value::Bool(c.promoted_applied),
        ),
        (String::from("distanceBucket"), distance_bucket),
    ];
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| RankingError::InvalidInput)
}

fn score_components_from_value(value: &Value) -> Result<ScoreComponents, RankingError> {
    let obj = value.as_object().ok_or(RankingError::InvalidInput)?;
    check_keys(obj, SCORE_COMPONENTS_KEYS, RankingError::InvalidInput)?;
    let text = match obj.get("text").ok_or(RankingError::InvalidInput)? {
        Value::Null => None,
        v => Some(finite_f64(v).ok_or(RankingError::InvalidInput)?),
    };
    let recency = obj
        .get("recency")
        .and_then(finite_f64)
        .ok_or(RankingError::InvalidInput)?;
    let distance = match obj.get("distance").ok_or(RankingError::InvalidInput)? {
        Value::Null => None,
        v => Some(finite_f64(v).ok_or(RankingError::InvalidInput)?),
    };
    let weights = weights_from_value(obj.get("weights").ok_or(RankingError::InvalidInput)?)?;
    let age_days = obj
        .get("ageDays")
        .and_then(finite_f64)
        .ok_or(RankingError::InvalidInput)?;
    let base = obj
        .get("base")
        .and_then(finite_f64)
        .ok_or(RankingError::InvalidInput)?;
    let multiplier = obj
        .get("multiplier")
        .and_then(finite_f64)
        .ok_or(RankingError::InvalidInput)?;
    let final_score = obj
        .get("final")
        .and_then(finite_f64)
        .ok_or(RankingError::InvalidInput)?;
    let promoted_applied = obj
        .get("promotedApplied")
        .and_then(Value::as_bool)
        .ok_or(RankingError::InvalidInput)?;
    let distance_bucket = match obj
        .get("distanceBucket")
        .ok_or(RankingError::InvalidInput)?
    {
        Value::Null => None,
        v => {
            let s = v.as_str().ok_or(RankingError::InvalidInput)?;
            Some(DistanceBucket::parse(s).ok_or(RankingError::InvalidInput)?)
        }
    };
    Ok(ScoreComponents {
        text,
        recency,
        distance,
        weights,
        age_days,
        base,
        multiplier,
        final_score,
        promoted_applied,
        distance_bucket,
    })
}

/// Converts a [`ScoreExplanation`] into a [`classrupted_codec::Value`] object.
pub fn score_explanation_to_value(expl: &ScoreExplanation) -> Result<Value, RankingError> {
    let explain = expl
        .explain
        .iter()
        .map(|e| explain_key_to_value(e, RankingError::InvalidInput))
        .collect::<Result<Vec<_>, _>>()?;
    let members = alloc::vec![
        (
            String::from("documentId"),
            Value::String(expl.document_id.clone()),
        ),
        (
            String::from("components"),
            score_components_to_value(&expl.components)?,
        ),
        (String::from("explain"), Value::Array(explain)),
        (
            String::from("promotedLabel"),
            Value::Bool(expl.promoted_label),
        ),
    ];
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| RankingError::InvalidInput)
}

/// Strictly decodes a [`ScoreExplanation`] from a [`classrupted_codec::Value`] object.
pub fn score_explanation_from_value(value: &Value) -> Result<ScoreExplanation, RankingError> {
    let obj = value.as_object().ok_or(RankingError::InvalidInput)?;
    check_keys(obj, SCORE_EXPLANATION_KEYS, RankingError::InvalidInput)?;
    let document_id = String::from(
        obj.get("documentId")
            .and_then(Value::as_str)
            .ok_or(RankingError::InvalidDocumentId)?,
    );
    let components =
        score_components_from_value(obj.get("components").ok_or(RankingError::InvalidInput)?)?;
    let explain = obj
        .get("explain")
        .and_then(Value::as_array)
        .ok_or(RankingError::InvalidInput)?
        .iter()
        .map(|v| explain_key_from_value(v, RankingError::InvalidInput))
        .collect::<Result<Vec<_>, _>>()?;
    let promoted_label = obj
        .get("promotedLabel")
        .and_then(Value::as_bool)
        .ok_or(RankingError::InvalidInput)?;
    Ok(ScoreExplanation {
        document_id,
        components,
        explain,
        promoted_label,
    })
}

/// Converts a [`ScoredCandidate`] into a [`classrupted_codec::Value`] object.
pub fn scored_candidate_to_value(cand: &ScoredCandidate) -> Result<Value, RankingError> {
    let explain = cand
        .explain
        .iter()
        .map(|e| explain_key_to_value(e, RankingError::InvalidInput))
        .collect::<Result<Vec<_>, _>>()?;
    let members = alloc::vec![
        (
            String::from("documentId"),
            Value::String(cand.document_id.clone()),
        ),
        (
            String::from("components"),
            score_components_to_value(&cand.components)?,
        ),
        (String::from("explain"), Value::Array(explain)),
        (
            String::from("promotedLabel"),
            Value::Bool(cand.promoted_label),
        ),
        (
            String::from("score"),
            Value::Number(check_finite(cand.score).ok_or(RankingError::InvalidInput)?),
        ),
        (
            String::from("firstSeenAt"),
            Value::String(cand.first_seen_at.clone()),
        ),
    ];
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| RankingError::InvalidInput)
}

/// Strictly decodes a [`ScoredCandidate`] from a [`classrupted_codec::Value`] object.
pub fn scored_candidate_from_value(value: &Value) -> Result<ScoredCandidate, RankingError> {
    let obj = value.as_object().ok_or(RankingError::InvalidInput)?;
    check_keys(obj, SCORED_CANDIDATE_KEYS, RankingError::InvalidInput)?;
    let document_id = String::from(
        obj.get("documentId")
            .and_then(Value::as_str)
            .ok_or(RankingError::InvalidDocumentId)?,
    );
    let components =
        score_components_from_value(obj.get("components").ok_or(RankingError::InvalidInput)?)?;
    let explain = obj
        .get("explain")
        .and_then(Value::as_array)
        .ok_or(RankingError::InvalidInput)?
        .iter()
        .map(|v| explain_key_from_value(v, RankingError::InvalidInput))
        .collect::<Result<Vec<_>, _>>()?;
    let promoted_label = obj
        .get("promotedLabel")
        .and_then(Value::as_bool)
        .ok_or(RankingError::InvalidInput)?;
    let score = obj
        .get("score")
        .and_then(finite_f64)
        .ok_or(RankingError::InvalidInput)?;
    let first_seen_at = String::from(
        obj.get("firstSeenAt")
            .and_then(Value::as_str)
            .ok_or(RankingError::InvalidTimestamp)?,
    );
    let first_seen_at_ms = parse_timestamp(&first_seen_at).ok_or(RankingError::InvalidTimestamp)?;
    Ok(ScoredCandidate {
        document_id,
        components,
        explain,
        promoted_label,
        score,
        first_seen_at,
        first_seen_at_ms,
    })
}

/// Serializes a slice of [`ScoredCandidate`]s to deterministic RFC 8785 JCS canonical JSON.
pub fn scored_candidates_to_canonical_json(
    candidates: &[ScoredCandidate],
) -> Result<String, RankingError> {
    let items = candidates
        .iter()
        .map(scored_candidate_to_value)
        .collect::<Result<Vec<_>, _>>()?;
    canonicalize(&Value::Array(items), &CanonOptions::default())
        .map_err(|_| RankingError::InvalidInput)
}

/// JSON/Value entry point for [`rank_candidates`] (for WASM/FFI hosts).
///
/// Uses [`DEFAULT_RANKING_CONFIG`] when `config` is `None`.
pub fn rank_candidates_value(
    candidates: &Value,
    config: Option<&Value>,
    ctx: &Value,
) -> Result<Value, RankingError> {
    let ctx_typed = score_context_from_value(ctx)?;
    let cfg_typed = match config {
        None => DEFAULT_RANKING_CONFIG,
        Some(v) => scoring_config_from_value(v)?,
    };
    let raw_cands = candidates.as_array().ok_or(RankingError::InvalidInput)?;
    let mut parsed = Vec::with_capacity(raw_cands.len());
    for raw in raw_cands {
        parsed.push(rank_candidate_from_value(raw)?);
    }
    let scored = rank_candidates(&parsed, &cfg_typed, ctx_typed)?;
    let encoded = scored
        .iter()
        .map(scored_candidate_to_value)
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Value::Array(encoded))
}

// ------------------------------------------------------------------------------------------------
// Fairness wire codecs
// ------------------------------------------------------------------------------------------------

/// Converts a [`FairnessCandidate`] into a [`classrupted_codec::Value`] object.
pub fn fairness_candidate_to_value(cand: &FairnessCandidate) -> Result<Value, FairnessError> {
    let k = &cand.components;
    let mut comp_members: Vec<(String, Value)> = Vec::with_capacity(7);
    comp_members.push((
        String::from("text"),
        match k.text {
            None => Value::Null,
            Some(n) => Value::Number(check_finite(n).ok_or(FairnessError::ValidationFailed)?),
        },
    ));
    comp_members.push((
        String::from("recency"),
        Value::Number(check_finite(k.recency).ok_or(FairnessError::ValidationFailed)?),
    ));
    comp_members.push((
        String::from("distance"),
        match k.distance {
            None => Value::Null,
            Some(n) => Value::Number(check_finite(n).ok_or(FairnessError::ValidationFailed)?),
        },
    ));
    if let Some(mf) = k.match_field {
        comp_members.push((
            String::from("matchField"),
            Value::String(String::from(mf.as_str())),
        ));
    }
    if let Some(bucket) = k.distance_bucket {
        comp_members.push((
            String::from("distanceBucket"),
            Value::String(String::from(bucket.as_str())),
        ));
    }
    if let Some(age) = k.age_days {
        comp_members.push((
            String::from("ageDays"),
            Value::Number(check_finite(age).ok_or(FairnessError::ValidationFailed)?),
        ));
    }
    if let Some(def) = k.default_ranking {
        comp_members.push((String::from("defaultRanking"), Value::Bool(def)));
    }
    let components = Object::from_members(comp_members)
        .map(Value::Object)
        .map_err(|_| FairnessError::ValidationFailed)?;

    let members = alloc::vec![
        (
            String::from("documentId"),
            Value::String(cand.document_id.clone()),
        ),
        (
            String::from("authorDid"),
            Value::String(cand.author_did.clone()),
        ),
        (
            String::from("score"),
            Value::Number(check_finite(cand.score).ok_or(FairnessError::ValidationFailed)?),
        ),
        (String::from("promoted"), Value::Bool(cand.promoted)),
        (
            String::from("authorFirstSeenAt"),
            Value::String(cand.author_first_seen_at.clone()),
        ),
        (
            String::from("firstSeenAt"),
            Value::String(cand.first_seen_at.clone()),
        ),
        (String::from("components"), components),
    ];
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| FairnessError::ValidationFailed)
}

/// Strictly decodes a [`FairnessCandidate`] from a [`classrupted_codec::Value`] object.
pub fn fairness_candidate_from_value(value: &Value) -> Result<FairnessCandidate, FairnessError> {
    let obj = value.as_object().ok_or(FairnessError::ValidationFailed)?;
    check_keys(
        obj,
        FAIRNESS_CANDIDATE_KEYS,
        FairnessError::ValidationFailed,
    )?;

    let document_id = String::from(
        obj.get("documentId")
            .and_then(Value::as_str)
            .ok_or(FairnessError::ValidationFailed)?,
    );
    let author_did = String::from(
        obj.get("authorDid")
            .and_then(Value::as_str)
            .ok_or(FairnessError::ValidationFailed)?,
    );
    let score = obj
        .get("score")
        .and_then(finite_f64)
        .ok_or(FairnessError::ValidationFailed)?;
    let promoted = obj
        .get("promoted")
        .and_then(Value::as_bool)
        .ok_or(FairnessError::ValidationFailed)?;
    let author_first_seen_at = String::from(
        obj.get("authorFirstSeenAt")
            .and_then(Value::as_str)
            .ok_or(FairnessError::ValidationFailed)?,
    );
    let first_seen_at = String::from(
        obj.get("firstSeenAt")
            .and_then(Value::as_str)
            .ok_or(FairnessError::ValidationFailed)?,
    );

    let comp_obj = obj
        .get("components")
        .and_then(Value::as_object)
        .ok_or(FairnessError::ValidationFailed)?;
    check_keys(
        comp_obj,
        FAIRNESS_COMPONENTS_KEYS,
        FairnessError::ValidationFailed,
    )?;
    let text = match comp_obj
        .get("text")
        .ok_or(FairnessError::ValidationFailed)?
    {
        Value::Null => None,
        v => Some(finite_f64(v).ok_or(FairnessError::ValidationFailed)?),
    };
    let recency = comp_obj
        .get("recency")
        .and_then(finite_f64)
        .ok_or(FairnessError::ValidationFailed)?;
    let distance = match comp_obj
        .get("distance")
        .ok_or(FairnessError::ValidationFailed)?
    {
        Value::Null => None,
        v => Some(finite_f64(v).ok_or(FairnessError::ValidationFailed)?),
    };
    let match_field = match comp_obj.get("matchField") {
        None => None,
        Some(v) => {
            let s = v.as_str().ok_or(FairnessError::ValidationFailed)?;
            Some(MatchField::parse(s).ok_or(FairnessError::ValidationFailed)?)
        }
    };
    let distance_bucket = match comp_obj.get("distanceBucket") {
        None => None,
        Some(v) => {
            let s = v.as_str().ok_or(FairnessError::ValidationFailed)?;
            Some(DistanceBucket::parse(s).ok_or(FairnessError::ValidationFailed)?)
        }
    };
    let age_days = match comp_obj.get("ageDays") {
        None => None,
        Some(v) => Some(finite_f64(v).ok_or(FairnessError::ValidationFailed)?),
    };
    let default_ranking = match comp_obj.get("defaultRanking") {
        None => None,
        Some(v) => Some(v.as_bool().ok_or(FairnessError::ValidationFailed)?),
    };

    Ok(FairnessCandidate {
        document_id,
        author_did,
        score,
        promoted,
        author_first_seen_at,
        first_seen_at,
        components: FairnessComponents {
            text,
            recency,
            distance,
            match_field,
            distance_bucket,
            age_days,
            default_ranking,
        },
    })
}

/// Converts [`PageParams`] into a [`classrupted_codec::Value`] object.
pub fn page_params_to_value(params: &PageParams) -> Result<Value, FairnessError> {
    let mut members: Vec<(String, Value)> = Vec::with_capacity(2);
    if let Some(ps) = params.page_size {
        members.push((
            String::from("pageSize"),
            Value::Number(usize_to_safe_f64(ps).ok_or(FairnessError::ValidationFailed)?),
        ));
    }
    if let Some(pos) = params.window_position {
        members.push((
            String::from("windowPosition"),
            Value::Number(usize_to_safe_f64(pos).ok_or(FairnessError::ValidationFailed)?),
        ));
    }
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| FairnessError::ValidationFailed)
}

/// Strictly decodes [`PageParams`] from a [`classrupted_codec::Value`] object.
pub fn page_params_from_value(value: &Value) -> Result<PageParams, FairnessError> {
    let obj = value.as_object().ok_or(FairnessError::ValidationFailed)?;
    check_keys(obj, PAGE_PARAMS_KEYS, FairnessError::ValidationFailed)?;
    let page_size = match obj.get("pageSize") {
        None => None,
        Some(v) => Some(safe_usize(v).ok_or(FairnessError::ValidationFailed)?),
    };
    let window_position = match obj.get("windowPosition") {
        None => None,
        Some(v) => Some(safe_usize(v).ok_or(FairnessError::ValidationFailed)?),
    };
    Ok(PageParams {
        page_size,
        window_position,
    })
}

/// Converts [`RerankOptions`] into a [`classrupted_codec::Value`] object.
pub fn rerank_options_to_value(options: &RerankOptions) -> Result<Value, FairnessError> {
    let now = i64_to_safe_f64(options.now).ok_or(FairnessError::ValidationFailed)?;
    let members = alloc::vec![
        (String::from("now"), Value::Number(now)),
        (
            String::from("promotionEnabled"),
            Value::Bool(options.promotion_enabled),
        ),
    ];
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| FairnessError::ValidationFailed)
}

/// Strictly decodes [`RerankOptions`] from a [`classrupted_codec::Value`] object.
pub fn rerank_options_from_value(value: &Value) -> Result<RerankOptions, FairnessError> {
    let obj = value.as_object().ok_or(FairnessError::ValidationFailed)?;
    check_keys(obj, RERANK_OPTIONS_KEYS, FairnessError::ValidationFailed)?;
    let now = obj
        .get("now")
        .and_then(safe_i64)
        .ok_or(FairnessError::ValidationFailed)?;
    let promotion_enabled = obj
        .get("promotionEnabled")
        .and_then(Value::as_bool)
        .ok_or(FairnessError::ValidationFailed)?;
    Ok(RerankOptions {
        now,
        promotion_enabled,
    })
}

/// Converts a [`RerankedItem`] into a [`classrupted_codec::Value`] object.
pub fn reranked_item_to_value(item: &RerankedItem) -> Result<Value, FairnessError> {
    let explain = item
        .explain
        .iter()
        .map(|e| explain_key_to_value(e, FairnessError::ValidationFailed))
        .collect::<Result<Vec<_>, _>>()?;
    let members = alloc::vec![
        (
            String::from("documentId"),
            Value::String(item.document_id.clone()),
        ),
        (
            String::from("authorDid"),
            Value::String(item.author_did.clone()),
        ),
        (
            String::from("score"),
            Value::Number(check_finite(item.score).ok_or(FairnessError::ValidationFailed)?),
        ),
        (String::from("promoted"), Value::Bool(item.promoted)),
        (
            String::from("newAuthorSlot"),
            Value::Bool(item.new_author_slot),
        ),
        (String::from("onlySeller"), Value::Bool(item.only_seller)),
        (String::from("explain"), Value::Array(explain)),
    ];
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| FairnessError::ValidationFailed)
}

/// Strictly decodes a [`RerankedItem`] from a [`classrupted_codec::Value`] object.
pub fn reranked_item_from_value(value: &Value) -> Result<RerankedItem, FairnessError> {
    let obj = value.as_object().ok_or(FairnessError::ValidationFailed)?;
    check_keys(obj, RERANKED_ITEM_KEYS, FairnessError::ValidationFailed)?;
    let document_id = String::from(
        obj.get("documentId")
            .and_then(Value::as_str)
            .ok_or(FairnessError::ValidationFailed)?,
    );
    let author_did = String::from(
        obj.get("authorDid")
            .and_then(Value::as_str)
            .ok_or(FairnessError::ValidationFailed)?,
    );
    let score = obj
        .get("score")
        .and_then(finite_f64)
        .ok_or(FairnessError::ValidationFailed)?;
    let promoted = obj
        .get("promoted")
        .and_then(Value::as_bool)
        .ok_or(FairnessError::ValidationFailed)?;
    let new_author_slot = obj
        .get("newAuthorSlot")
        .and_then(Value::as_bool)
        .ok_or(FairnessError::ValidationFailed)?;
    let only_seller = obj
        .get("onlySeller")
        .and_then(Value::as_bool)
        .ok_or(FairnessError::ValidationFailed)?;
    let explain = obj
        .get("explain")
        .and_then(Value::as_array)
        .ok_or(FairnessError::ValidationFailed)?
        .iter()
        .map(|v| explain_key_from_value(v, FairnessError::ValidationFailed))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(RerankedItem {
        document_id,
        author_did,
        score,
        promoted,
        new_author_slot,
        only_seller,
        explain,
    })
}

fn stats_to_value(stats: &FairnessStats) -> Result<Value, FairnessError> {
    let members = alloc::vec![
        (
            String::from("authorCapped"),
            Value::Number(
                usize_to_safe_f64(stats.author_capped).ok_or(FairnessError::ValidationFailed)?,
            ),
        ),
        (
            String::from("newAuthorSlotsFilled"),
            Value::Number(
                usize_to_safe_f64(stats.new_author_slots_filled)
                    .ok_or(FairnessError::ValidationFailed)?,
            ),
        ),
        (
            String::from("promotedDemoted"),
            Value::Number(
                usize_to_safe_f64(stats.promoted_demoted).ok_or(FairnessError::ValidationFailed)?,
            ),
        ),
    ];
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| FairnessError::ValidationFailed)
}

fn stats_from_value(value: &Value) -> Result<FairnessStats, FairnessError> {
    let obj = value.as_object().ok_or(FairnessError::ValidationFailed)?;
    check_keys(obj, FAIRNESS_STATS_KEYS, FairnessError::ValidationFailed)?;
    Ok(FairnessStats {
        author_capped: obj
            .get("authorCapped")
            .and_then(safe_usize)
            .ok_or(FairnessError::ValidationFailed)?,
        new_author_slots_filled: obj
            .get("newAuthorSlotsFilled")
            .and_then(safe_usize)
            .ok_or(FairnessError::ValidationFailed)?,
        promoted_demoted: obj
            .get("promotedDemoted")
            .and_then(safe_usize)
            .ok_or(FairnessError::ValidationFailed)?,
    })
}

/// Converts a [`RerankResult`] into a [`classrupted_codec::Value`] object.
pub fn rerank_result_to_value(result: &RerankResult) -> Result<Value, FairnessError> {
    let items = result
        .items
        .iter()
        .map(reranked_item_to_value)
        .collect::<Result<Vec<_>, _>>()?;
    let next_window_position = match result.next_window_position {
        None => Value::Null,
        Some(pos) => Value::Number(usize_to_safe_f64(pos).ok_or(FairnessError::ValidationFailed)?),
    };
    let members = alloc::vec![
        (String::from("items"), Value::Array(items)),
        (String::from("nextWindowPosition"), next_window_position),
        (String::from("stats"), stats_to_value(&result.stats)?),
    ];
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| FairnessError::ValidationFailed)
}

/// Strictly decodes a [`RerankResult`] from a [`classrupted_codec::Value`] object.
pub fn rerank_result_from_value(value: &Value) -> Result<RerankResult, FairnessError> {
    let obj = value.as_object().ok_or(FairnessError::ValidationFailed)?;
    check_keys(obj, RERANK_RESULT_KEYS, FairnessError::ValidationFailed)?;
    let items = obj
        .get("items")
        .and_then(Value::as_array)
        .ok_or(FairnessError::ValidationFailed)?
        .iter()
        .map(reranked_item_from_value)
        .collect::<Result<Vec<_>, _>>()?;
    let next_window_position = match obj
        .get("nextWindowPosition")
        .ok_or(FairnessError::ValidationFailed)?
    {
        Value::Null => None,
        v => Some(safe_usize(v).ok_or(FairnessError::ValidationFailed)?),
    };
    let stats = stats_from_value(obj.get("stats").ok_or(FairnessError::ValidationFailed)?)?;
    Ok(RerankResult {
        items,
        next_window_position,
        stats,
    })
}

/// Serializes a [`RerankResult`] to deterministic RFC 8785 JCS canonical JSON.
pub fn rerank_result_to_canonical_json(result: &RerankResult) -> Result<String, FairnessError> {
    let val = rerank_result_to_value(result)?;
    canonicalize(&val, &CanonOptions::default()).map_err(|_| FairnessError::ValidationFailed)
}

fn carry_to_value(carry: &WindowCarry) -> Result<Value, FairnessError> {
    let mut deferred = Vec::with_capacity(carry.deferred_indices.len());
    for &idx in &carry.deferred_indices {
        deferred.push(Value::Number(
            usize_to_safe_f64(idx).ok_or(FairnessError::ValidationFailed)?,
        ));
    }
    let members = alloc::vec![
        (
            String::from("nextWindowStart"),
            Value::Number(
                usize_to_safe_f64(carry.next_window_start)
                    .ok_or(FairnessError::ValidationFailed)?,
            ),
        ),
        (String::from("deferredIndices"), Value::Array(deferred)),
    ];
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| FairnessError::ValidationFailed)
}

fn carry_from_value(value: &Value) -> Result<WindowCarry, FairnessError> {
    let obj = value.as_object().ok_or(FairnessError::ValidationFailed)?;
    check_keys(obj, WINDOW_CARRY_KEYS, FairnessError::ValidationFailed)?;
    let next_window_start = obj
        .get("nextWindowStart")
        .and_then(safe_usize)
        .ok_or(FairnessError::ValidationFailed)?;
    let raw_deferred = obj
        .get("deferredIndices")
        .and_then(Value::as_array)
        .ok_or(FairnessError::ValidationFailed)?;
    let mut deferred_indices = Vec::with_capacity(raw_deferred.len());
    for v in raw_deferred {
        deferred_indices.push(safe_usize(v).ok_or(FairnessError::ValidationFailed)?);
    }
    Ok(WindowCarry {
        next_window_start,
        deferred_indices,
    })
}

/// Converts [`WindowedPageParams`] into a [`classrupted_codec::Value`] object.
pub fn windowed_page_params_to_value(params: &WindowedPageParams) -> Result<Value, FairnessError> {
    let mut members: Vec<(String, Value)> = Vec::with_capacity(2);
    if let Some(ps) = params.page_size {
        members.push((
            String::from("pageSize"),
            Value::Number(usize_to_safe_f64(ps).ok_or(FairnessError::ValidationFailed)?),
        ));
    }
    if let Some(carry) = &params.carry {
        members.push((String::from("carry"), carry_to_value(carry)?));
    }
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| FairnessError::ValidationFailed)
}

/// Strictly decodes [`WindowedPageParams`] from a [`classrupted_codec::Value`] object.
pub fn windowed_page_params_from_value(value: &Value) -> Result<WindowedPageParams, FairnessError> {
    let obj = value.as_object().ok_or(FairnessError::ValidationFailed)?;
    check_keys(
        obj,
        WINDOWED_PAGE_PARAMS_KEYS,
        FairnessError::ValidationFailed,
    )?;
    let page_size = match obj.get("pageSize") {
        None => None,
        Some(v) => Some(safe_usize(v).ok_or(FairnessError::ValidationFailed)?),
    };
    let carry = match obj.get("carry") {
        None => None,
        Some(v) => Some(carry_from_value(v)?),
    };
    Ok(WindowedPageParams { page_size, carry })
}

/// Converts a [`WindowedRerankResult`] into a [`classrupted_codec::Value`] object.
pub fn windowed_rerank_result_to_value(
    result: &WindowedRerankResult,
) -> Result<Value, FairnessError> {
    let items = result
        .items
        .iter()
        .map(reranked_item_to_value)
        .collect::<Result<Vec<_>, _>>()?;
    let next_carry = match &result.next_carry {
        None => Value::Null,
        Some(carry) => carry_to_value(carry)?,
    };
    let members = alloc::vec![
        (String::from("items"), Value::Array(items)),
        (String::from("nextCarry"), next_carry),
        (
            String::from("windowStart"),
            Value::Number(
                usize_to_safe_f64(result.window_start).ok_or(FairnessError::ValidationFailed)?,
            ),
        ),
        (String::from("stats"), stats_to_value(&result.stats)?),
    ];
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| FairnessError::ValidationFailed)
}

/// Strictly decodes a [`WindowedRerankResult`] from a [`classrupted_codec::Value`] object.
pub fn windowed_rerank_result_from_value(
    value: &Value,
) -> Result<WindowedRerankResult, FairnessError> {
    let obj = value.as_object().ok_or(FairnessError::ValidationFailed)?;
    check_keys(
        obj,
        WINDOWED_RERANK_RESULT_KEYS,
        FairnessError::ValidationFailed,
    )?;
    let items = obj
        .get("items")
        .and_then(Value::as_array)
        .ok_or(FairnessError::ValidationFailed)?
        .iter()
        .map(reranked_item_from_value)
        .collect::<Result<Vec<_>, _>>()?;
    let next_carry = match obj
        .get("nextCarry")
        .ok_or(FairnessError::ValidationFailed)?
    {
        Value::Null => None,
        v => Some(carry_from_value(v)?),
    };
    let window_start = obj
        .get("windowStart")
        .and_then(safe_usize)
        .ok_or(FairnessError::ValidationFailed)?;
    let stats = stats_from_value(obj.get("stats").ok_or(FairnessError::ValidationFailed)?)?;
    Ok(WindowedRerankResult {
        items,
        next_carry,
        window_start,
        stats,
    })
}

/// Serializes a [`WindowedRerankResult`] to deterministic RFC 8785 JCS canonical JSON.
pub fn windowed_rerank_result_to_canonical_json(
    result: &WindowedRerankResult,
) -> Result<String, FairnessError> {
    let val = windowed_rerank_result_to_value(result)?;
    canonicalize(&val, &CanonOptions::default()).map_err(|_| FairnessError::ValidationFailed)
}

/// Converts [`FairnessAuditOptions`] into a [`classrupted_codec::Value`] object.
pub fn fairness_audit_options_to_value(
    options: &FairnessAuditOptions,
) -> Result<Value, FairnessError> {
    let mut members: Vec<(String, Value)> = Vec::with_capacity(5);
    members.push((
        String::from("maxPageSize"),
        Value::Number(
            usize_to_safe_f64(options.max_page_size).ok_or(FairnessError::ValidationFailed)?,
        ),
    ));
    members.push((
        String::from("maxPerAuthorPerPage"),
        Value::Number(
            usize_to_safe_f64(options.max_per_author_per_page)
                .ok_or(FairnessError::ValidationFailed)?,
        ),
    ));
    members.push((
        String::from("promotedMaxShare"),
        Value::Number(
            check_finite(options.promoted_max_share).ok_or(FairnessError::ValidationFailed)?,
        ),
    ));
    if let Some(enabled) = options.promotion_enabled {
        members.push((String::from("promotionEnabled"), Value::Bool(enabled)));
    }
    if let Some(ps) = options.page_size {
        members.push((
            String::from("pageSize"),
            Value::Number(usize_to_safe_f64(ps).ok_or(FairnessError::ValidationFailed)?),
        ));
    }
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| FairnessError::ValidationFailed)
}

/// Strictly decodes [`FairnessAuditOptions`] from a [`classrupted_codec::Value`] object.
///
/// Missing fields default to [`FairnessAuditOptions::default`].
pub fn fairness_audit_options_from_value(
    value: &Value,
) -> Result<FairnessAuditOptions, FairnessError> {
    let obj = value.as_object().ok_or(FairnessError::ValidationFailed)?;
    check_keys(obj, AUDIT_OPTIONS_KEYS, FairnessError::ValidationFailed)?;
    let defaults = FairnessAuditOptions::default();

    let max_page_size = match obj.get("maxPageSize") {
        None => defaults.max_page_size,
        Some(v) => safe_usize(v).ok_or(FairnessError::ValidationFailed)?,
    };
    let max_per_author_per_page = match obj.get("maxPerAuthorPerPage") {
        None => defaults.max_per_author_per_page,
        Some(v) => safe_usize(v).ok_or(FairnessError::ValidationFailed)?,
    };
    let promoted_max_share = match obj.get("promotedMaxShare") {
        None => defaults.promoted_max_share,
        Some(v) => finite_f64(v).ok_or(FairnessError::ValidationFailed)?,
    };
    let promotion_enabled = match obj.get("promotionEnabled") {
        None => None,
        Some(v) => Some(v.as_bool().ok_or(FairnessError::ValidationFailed)?),
    };
    let page_size = match obj.get("pageSize") {
        None => None,
        Some(v) => Some(safe_usize(v).ok_or(FairnessError::ValidationFailed)?),
    };

    Ok(FairnessAuditOptions {
        max_page_size,
        max_per_author_per_page,
        promoted_max_share,
        promotion_enabled,
        page_size,
    })
}

fn violation_to_value(v: &FairnessAuditViolation) -> Result<Value, FairnessError> {
    let mut members: Vec<(String, Value)> = Vec::with_capacity(5);
    members.push((
        String::from("code"),
        Value::String(String::from(v.code.as_str())),
    ));
    if let Some(doc_id) = &v.document_id {
        members.push((String::from("documentId"), Value::String(doc_id.clone())));
    }
    if let Some(author_did) = &v.author_did {
        members.push((String::from("authorDid"), Value::String(author_did.clone())));
    }
    if let Some(count) = v.count {
        members.push((
            String::from("count"),
            Value::Number(usize_to_safe_f64(count).ok_or(FairnessError::ValidationFailed)?),
        ));
    }
    if let Some(limit) = v.limit {
        members.push((
            String::from("limit"),
            Value::Number(usize_to_safe_f64(limit).ok_or(FairnessError::ValidationFailed)?),
        ));
    }
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| FairnessError::ValidationFailed)
}

fn violation_from_value(value: &Value) -> Result<FairnessAuditViolation, FairnessError> {
    let obj = value.as_object().ok_or(FairnessError::ValidationFailed)?;
    check_keys(obj, AUDIT_VIOLATION_KEYS, FairnessError::ValidationFailed)?;
    let code_str = obj
        .get("code")
        .and_then(Value::as_str)
        .ok_or(FairnessError::ValidationFailed)?;
    let code =
        FairnessAuditViolationCode::parse(code_str).ok_or(FairnessError::ValidationFailed)?;
    let document_id = match obj.get("documentId") {
        None => None,
        Some(v) => Some(String::from(
            v.as_str().ok_or(FairnessError::ValidationFailed)?,
        )),
    };
    let author_did = match obj.get("authorDid") {
        None => None,
        Some(v) => Some(String::from(
            v.as_str().ok_or(FairnessError::ValidationFailed)?,
        )),
    };
    let count = match obj.get("count") {
        None => None,
        Some(v) => Some(safe_usize(v).ok_or(FairnessError::ValidationFailed)?),
    };
    let limit = match obj.get("limit") {
        None => None,
        Some(v) => Some(safe_usize(v).ok_or(FairnessError::ValidationFailed)?),
    };
    Ok(FairnessAuditViolation {
        code,
        document_id,
        author_did,
        count,
        limit,
    })
}

/// Converts a [`FairnessAuditReport`] into a [`classrupted_codec::Value`] object.
pub fn fairness_audit_report_to_value(
    report: &FairnessAuditReport,
) -> Result<Value, FairnessError> {
    let violations = report
        .violations
        .iter()
        .map(violation_to_value)
        .collect::<Result<Vec<_>, _>>()?;
    let s = &report.summary;
    let summary_members = alloc::vec![
        (
            String::from("total"),
            Value::Number(usize_to_safe_f64(s.total).ok_or(FairnessError::ValidationFailed)?),
        ),
        (
            String::from("uniqueAuthors"),
            Value::Number(
                usize_to_safe_f64(s.unique_authors).ok_or(FairnessError::ValidationFailed)?,
            ),
        ),
        (
            String::from("maxPerAuthor"),
            Value::Number(
                usize_to_safe_f64(s.max_per_author).ok_or(FairnessError::ValidationFailed)?,
            ),
        ),
        (
            String::from("promotedCount"),
            Value::Number(
                usize_to_safe_f64(s.promoted_count).ok_or(FairnessError::ValidationFailed)?,
            ),
        ),
        (
            String::from("newAuthorSlots"),
            Value::Number(
                usize_to_safe_f64(s.new_author_slots).ok_or(FairnessError::ValidationFailed)?,
            ),
        ),
    ];
    let summary = Object::from_members(summary_members)
        .map(Value::Object)
        .map_err(|_| FairnessError::ValidationFailed)?;
    let members = alloc::vec![
        (String::from("ok"), Value::Bool(report.ok)),
        (String::from("violations"), Value::Array(violations)),
        (String::from("summary"), summary),
    ];
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| FairnessError::ValidationFailed)
}

/// Strictly decodes a [`FairnessAuditReport`] from a [`classrupted_codec::Value`] object.
pub fn fairness_audit_report_from_value(
    value: &Value,
) -> Result<FairnessAuditReport, FairnessError> {
    let obj = value.as_object().ok_or(FairnessError::ValidationFailed)?;
    check_keys(obj, AUDIT_REPORT_KEYS, FairnessError::ValidationFailed)?;
    let ok = obj
        .get("ok")
        .and_then(Value::as_bool)
        .ok_or(FairnessError::ValidationFailed)?;
    let violations = obj
        .get("violations")
        .and_then(Value::as_array)
        .ok_or(FairnessError::ValidationFailed)?
        .iter()
        .map(violation_from_value)
        .collect::<Result<Vec<_>, _>>()?;
    let summary_obj = obj
        .get("summary")
        .and_then(Value::as_object)
        .ok_or(FairnessError::ValidationFailed)?;
    check_keys(
        summary_obj,
        AUDIT_SUMMARY_KEYS,
        FairnessError::ValidationFailed,
    )?;
    let summary = FairnessAuditSummary {
        total: summary_obj
            .get("total")
            .and_then(safe_usize)
            .ok_or(FairnessError::ValidationFailed)?,
        unique_authors: summary_obj
            .get("uniqueAuthors")
            .and_then(safe_usize)
            .ok_or(FairnessError::ValidationFailed)?,
        max_per_author: summary_obj
            .get("maxPerAuthor")
            .and_then(safe_usize)
            .ok_or(FairnessError::ValidationFailed)?,
        promoted_count: summary_obj
            .get("promotedCount")
            .and_then(safe_usize)
            .ok_or(FairnessError::ValidationFailed)?,
        new_author_slots: summary_obj
            .get("newAuthorSlots")
            .and_then(safe_usize)
            .ok_or(FairnessError::ValidationFailed)?,
    };
    Ok(FairnessAuditReport {
        ok,
        violations,
        summary,
    })
}

/// Serializes a [`FairnessAuditReport`] to deterministic RFC 8785 JCS canonical JSON.
pub fn fairness_audit_report_to_canonical_json(
    report: &FairnessAuditReport,
) -> Result<String, FairnessError> {
    let val = fairness_audit_report_to_value(report)?;
    canonicalize(&val, &CanonOptions::default()).map_err(|_| FairnessError::ValidationFailed)
}

/// JSON/Value entry point for [`rerank`] (for WASM/FFI hosts).
pub fn rerank_value(
    candidates: &Value,
    page_params: &Value,
    options: &Value,
) -> Result<Value, FairnessError> {
    let pp = page_params_from_value(page_params)?;
    let raw_cands = candidates
        .as_array()
        .ok_or(FairnessError::ValidationFailed)?;
    let opts = rerank_options_from_value(options)?;
    let mut parsed = Vec::with_capacity(raw_cands.len());
    for raw in raw_cands {
        parsed.push(fairness_candidate_from_value(raw)?);
    }
    let result = rerank(&parsed, pp, opts)?;
    rerank_result_to_value(&result)
}

/// JSON/Value entry point for [`rerank_windowed`] (for WASM/FFI hosts).
pub fn rerank_windowed_value(
    candidates: &Value,
    page_params: &Value,
    options: &Value,
) -> Result<Value, FairnessError> {
    let pp = windowed_page_params_from_value(page_params)?;
    let raw_cands = candidates
        .as_array()
        .ok_or(FairnessError::ValidationFailed)?;
    let opts = rerank_options_from_value(options)?;
    let mut parsed = Vec::with_capacity(raw_cands.len());
    for raw in raw_cands {
        parsed.push(fairness_candidate_from_value(raw)?);
    }
    let result = rerank_windowed(&parsed, &pp, opts)?;
    windowed_rerank_result_to_value(&result)
}

fn push_invalid_opt(violations: &mut Vec<FairnessAuditViolation>) {
    violations.push(FairnessAuditViolation {
        code: FairnessAuditViolationCode::InvalidAuditOption,
        document_id: None,
        author_did: None,
        count: None,
        limit: None,
    });
}

fn audit_item_has_explain_key(explain: &[Value], key: &str) -> bool {
    explain.iter().any(|e| {
        e.as_object()
            .and_then(|o| o.get("key"))
            .and_then(Value::as_str)
            == Some(key)
    })
}

struct ParsedAuditItem<'a> {
    document_id: &'a str,
    author_did: &'a str,
    promoted: bool,
    new_author_slot: bool,
    only_seller: bool,
    explain: &'a [Value],
}

fn parse_audit_item_value(raw: &Value) -> Option<ParsedAuditItem<'_>> {
    let obj = raw.as_object()?;
    let document_id = obj.get("documentId")?.as_str()?;
    if document_id.is_empty() {
        return None;
    }
    let author_did = obj.get("authorDid")?.as_str()?;
    if author_did.is_empty() {
        return None;
    }
    let score = obj.get("score")?.as_f64()?;
    if !score.is_finite() || score < 0.0 {
        return None;
    }
    let promoted = obj.get("promoted")?.as_bool()?;
    let new_author_slot = obj.get("newAuthorSlot")?.as_bool()?;
    let only_seller = obj.get("onlySeller")?.as_bool()?;
    let explain = obj.get("explain")?.as_array()?;
    let explain_valid = explain.iter().all(|e| {
        e.as_object().is_some_and(|eo| {
            eo.get("key").and_then(Value::as_str).is_some()
                && eo.get("params").and_then(Value::as_object).is_some()
        })
    });
    if !explain_valid {
        return None;
    }
    Some(ParsedAuditItem {
        document_id,
        author_did,
        promoted,
        new_author_slot,
        only_seller,
        explain,
    })
}

/// JSON/Value entry point for [`super::fairness::audit_page`] matching TypeScript `auditPage`
/// fail-closed semantics on untrusted JSON inputs (including non-array `items`, malformed item
/// entries, and invalid/wrong-typed audit options).
pub fn audit_page_value(items: &Value, options: Option<&Value>) -> Result<Value, FairnessError> {
    let c = FairnessConstants::V1;
    let mut violations: Vec<FairnessAuditViolation> = Vec::new();

    let (options_valid, safe_obj): (bool, Option<&Object>) = match options {
        None => (true, None),
        Some(v) => match v.as_object() {
            Some(obj) => (true, Some(obj)),
            None => {
                push_invalid_opt(&mut violations);
                (false, None)
            }
        },
    };

    let (valid_max_page_size, max_page_size) = if !options_valid {
        (false, 0usize)
    } else {
        match safe_obj.and_then(|o| o.get("maxPageSize")) {
            None => (true, c.max_page_size),
            Some(v) => match safe_usize(v) {
                Some(n) if n >= 1 => (true, n),
                _ => {
                    push_invalid_opt(&mut violations);
                    (false, 0)
                }
            },
        }
    };

    let max_per_author_per_page = if !options_valid {
        0usize
    } else {
        match safe_obj.and_then(|o| o.get("maxPerAuthorPerPage")) {
            None => c.max_per_author_per_page,
            Some(v) => match safe_usize(v) {
                Some(n) => n,
                None => {
                    push_invalid_opt(&mut violations);
                    0
                }
            },
        }
    };

    let promoted_max_share = if !options_valid {
        0.0
    } else {
        match safe_obj.and_then(|o| o.get("promotedMaxShare")) {
            None => c.promoted_max_share,
            Some(v) => match finite_f64(v) {
                Some(n) if (0.0..=1.0).contains(&n) => n,
                _ => {
                    push_invalid_opt(&mut violations);
                    0.0
                }
            },
        }
    };

    let promotion_disabled = if !options_valid {
        true
    } else {
        match safe_obj.and_then(|o| o.get("promotionEnabled")) {
            None => false,
            Some(v) => match v.as_bool() {
                Some(b) => !b,
                None => {
                    push_invalid_opt(&mut violations);
                    true
                }
            },
        }
    };

    let explicit_page_size = safe_obj.and_then(|o| o.get("pageSize"));
    let has_explicit_page_size = options_valid && explicit_page_size.is_some();
    let parsed_page_size = explicit_page_size.and_then(safe_usize);
    let valid_page_size = !has_explicit_page_size
        || (valid_max_page_size
            && parsed_page_size.is_some_and(|ps| ps >= c.min_page_size && ps <= max_page_size));
    if has_explicit_page_size && !valid_page_size {
        push_invalid_opt(&mut violations);
    }

    let Some(raw_items) = items.as_array() else {
        violations.push(FairnessAuditViolation {
            code: FairnessAuditViolationCode::InvalidItem,
            document_id: None,
            author_did: None,
            count: None,
            limit: None,
        });
        let report = FairnessAuditReport {
            ok: false,
            violations,
            summary: FairnessAuditSummary::default(),
        };
        return fairness_audit_report_to_value(&report);
    };

    let effective_max_size = if has_explicit_page_size && valid_page_size {
        parsed_page_size.map_or(max_page_size, |ps| max_page_size.min(ps))
    } else {
        max_page_size
    };
    if raw_items.len() > effective_max_size {
        violations.push(FairnessAuditViolation {
            code: FairnessAuditViolationCode::PageSizeExceeded,
            document_id: None,
            author_did: None,
            count: Some(raw_items.len()),
            limit: Some(effective_max_size),
        });
    }

    let mut seen_docs: BTreeSet<&str> = BTreeSet::new();
    let mut author_counts: BTreeMap<&str, usize> = BTreeMap::new();
    let mut author_order: Vec<&str> = Vec::new();
    let mut author_only_seller_all: BTreeMap<&str, bool> = BTreeMap::new();
    let mut promoted_count = 0usize;
    let mut new_author_slots = 0usize;

    for raw in raw_items {
        let Some(ParsedAuditItem {
            document_id,
            author_did,
            promoted,
            new_author_slot,
            only_seller,
            explain,
        }) = parse_audit_item_value(raw)
        else {
            violations.push(FairnessAuditViolation {
                code: FairnessAuditViolationCode::InvalidItem,
                document_id: None,
                author_did: None,
                count: None,
                limit: None,
            });
            continue;
        };
        if !seen_docs.insert(document_id) {
            violations.push(FairnessAuditViolation {
                code: FairnessAuditViolationCode::DuplicateDocument,
                document_id: Some(String::from(document_id)),
                author_did: None,
                count: None,
                limit: None,
            });
        }
        let author_entry = author_counts.entry(author_did);
        if let alloc::collections::btree_map::Entry::Vacant(_) = &author_entry {
            author_order.push(author_did);
        }
        *author_entry.or_insert(0) += 1;
        let only_all = author_only_seller_all.entry(author_did).or_insert(true);
        *only_all = *only_all && only_seller;

        if promoted {
            promoted_count += 1;
            if promotion_disabled {
                violations.push(FairnessAuditViolation {
                    code: FairnessAuditViolationCode::PromotionNotAllowed,
                    document_id: Some(String::from(document_id)),
                    author_did: None,
                    count: None,
                    limit: None,
                });
            }
            if !audit_item_has_explain_key(explain, EXPLAIN_PROMOTED) {
                violations.push(FairnessAuditViolation {
                    code: FairnessAuditViolationCode::PromotedUnlabelled,
                    document_id: Some(String::from(document_id)),
                    author_did: None,
                    count: None,
                    limit: None,
                });
            }
            if new_author_slot {
                violations.push(FairnessAuditViolation {
                    code: FairnessAuditViolationCode::PromotedInNewAuthorSlot,
                    document_id: Some(String::from(document_id)),
                    author_did: None,
                    count: None,
                    limit: None,
                });
            }
        }
        if new_author_slot {
            new_author_slots += 1;
            if !audit_item_has_explain_key(explain, EXPLAIN_NEW_AUTHOR_SLOT) {
                violations.push(FairnessAuditViolation {
                    code: FairnessAuditViolationCode::NewAuthorSlotUnlabelled,
                    document_id: Some(String::from(document_id)),
                    author_did: None,
                    count: None,
                    limit: None,
                });
            }
        }
        if only_seller && !audit_item_has_explain_key(explain, EXPLAIN_ONLY_SELLER) {
            violations.push(FairnessAuditViolation {
                code: FairnessAuditViolationCode::OnlySellerUnlabelled,
                document_id: Some(String::from(document_id)),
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

    let promo_base = if has_explicit_page_size && valid_page_size {
        parsed_page_size.unwrap_or(raw_items.len())
    } else {
        raw_items.len()
    };
    let promo_limit = if has_explicit_page_size && !valid_page_size {
        0
    } else {
        floor_f64((promo_base as f64) * promoted_max_share + 1e-9).max(0.0) as usize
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

    let report = FairnessAuditReport {
        ok: violations.is_empty(),
        violations,
        summary: FairnessAuditSummary {
            total: raw_items.len(),
            unique_authors,
            max_per_author,
            promoted_count,
            new_author_slots,
        },
    };
    fairness_audit_report_to_value(&report)
}
