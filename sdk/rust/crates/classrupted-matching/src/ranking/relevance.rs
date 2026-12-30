//! Pure relevance scoring (`packages/discovery/src/ranking/relevance/scoring.ts`, F06.S03.M01).
//!
//! No I/O, no clock reads (`now` is injected), and no `std`/`libm`: exponential decay `0.5^x`,
//! `floor`, and JS-compatible `round6` are implemented directly in IEEE-754 double precision.

use crate::cycle::MAX_SAFE_INTEGER;
#[cfg(feature = "nfc")]
use crate::local::UnicodeNfc;
use crate::local::{lowercase, TextNormalizer};
use alloc::collections::{BTreeMap, BTreeSet};
use alloc::string::String;
use alloc::vec;
use alloc::vec::Vec;
use classrupted_codec::cmp_utf16;
use core::cmp::Ordering;
use core::fmt;

/// Milliseconds in one 86,400-second day.
pub const DAY_MS: i64 = 86_400_000;
/// Hard ceiling on the promotion multiplier (`min(1 + promotion_boost, 1.25)`).
pub const PROMOTION_CAP_MULTIPLIER: f64 = 1.25;
/// Maximum `document_id` length in Unicode scalar values / code points
/// (`boundedString({ min: 1, max: 200 })`, CTR-SCH-001:SCH-6).
pub const MAX_DOCUMENT_ID_UNITS: usize = 200;

/// Coarse distance bucket matching TypeScript `DISTANCE_BUCKETS`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum DistanceBucket {
    /// `< 5 km` (`"lt5"`).
    Lt5,
    /// `5..10 km` (`"5_10"`).
    Km5To10,
    /// `10..25 km` (`"10_25"`).
    Km10To25,
    /// `25..50 km` (`"25_50"`).
    Km25To50,
    /// `>= 50 km` (`"gt50"`).
    Gt50,
}

impl DistanceBucket {
    /// Wire string representation matching TypeScript `DISTANCE_BUCKETS`.
    pub const fn as_str(self) -> &'static str {
        match self {
            DistanceBucket::Lt5 => "lt5",
            DistanceBucket::Km5To10 => "5_10",
            DistanceBucket::Km10To25 => "10_25",
            DistanceBucket::Km25To50 => "25_50",
            DistanceBucket::Gt50 => "gt50",
        }
    }

    /// Parses a wire string into a [`DistanceBucket`].
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "lt5" => Some(DistanceBucket::Lt5),
            "5_10" => Some(DistanceBucket::Km5To10),
            "10_25" => Some(DistanceBucket::Km10To25),
            "25_50" => Some(DistanceBucket::Km25To50),
            "gt50" => Some(DistanceBucket::Gt50),
            _ => None,
        }
    }
}

/// Maps a finite non-negative kilometre distance to its coarse [`DistanceBucket`].
pub fn distance_bucket_for_km(km: f64) -> Option<DistanceBucket> {
    if !km.is_finite() || km < 0.0 {
        return None;
    }
    Some(if km < 5.0 {
        DistanceBucket::Lt5
    } else if km < 10.0 {
        DistanceBucket::Km5To10
    } else if km < 25.0 {
        DistanceBucket::Km10To25
    } else if km < 50.0 {
        DistanceBucket::Km25To50
    } else {
        DistanceBucket::Gt50
    })
}

/// Text/recency/distance component weights (must sum to 1.0 within `1e-9` when validated).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RankingWeights {
    /// Weight for normalized BM25 text relevance.
    pub text: f64,
    /// Weight for exponential recency decay.
    pub recency: f64,
    /// Weight for coarse distance bucket factor.
    pub distance: f64,
}

/// BM25 weighting and saturation parameters.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Bm25Params {
    /// Title field weight.
    pub title_weight: f64,
    /// Description/body field weight.
    pub body_weight: f64,
    /// Normalization constant `k` in `s / (s + k)`.
    pub k: f64,
}

/// Per-bucket distance weights (must be non-increasing from `lt5` to `gt50` when validated).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DistanceWeights {
    /// Weight for `< 5 km`.
    pub lt5: f64,
    /// Weight for `5..10 km`.
    pub km5_10: f64,
    /// Weight for `10..25 km`.
    pub km10_25: f64,
    /// Weight for `25..50 km`.
    pub km25_50: f64,
    /// Weight for `>= 50 km`.
    pub gt50: f64,
}

impl DistanceWeights {
    /// Returns the weight assigned to `bucket`.
    pub const fn weight_for(self, bucket: DistanceBucket) -> f64 {
        match bucket {
            DistanceBucket::Lt5 => self.lt5,
            DistanceBucket::Km5To10 => self.km5_10,
            DistanceBucket::Km10To25 => self.km10_25,
            DistanceBucket::Km25To50 => self.km25_50,
            DistanceBucket::Gt50 => self.gt50,
        }
    }
}

/// Tunable relevance ranking parameters.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RankingParams {
    /// Component weights.
    pub weights: RankingWeights,
    /// BM25 parameters.
    pub bm25: Bm25Params,
    /// Half-life in whole days (`1..=90`).
    pub recency_half_life_days: u32,
    /// Distance bucket weights.
    pub distance_weights: DistanceWeights,
    /// Promotion boost (`0.0..=0.25`; still capped at [`PROMOTION_CAP_MULTIPLIER`] during scoring).
    pub promotion_boost: f64,
}

/// Provenance of a [`ScoringConfig`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConfigOrigin {
    /// Bundled default configuration (`"bundled"`).
    Bundled,
    /// Relay-published signed configuration (`"relay_published"`).
    RelayPublished,
}

impl ConfigOrigin {
    /// Wire string representation matching TypeScript `ScoringConfig['origin']`.
    pub const fn as_str(self) -> &'static str {
        match self {
            ConfigOrigin::Bundled => "bundled",
            ConfigOrigin::RelayPublished => "relay_published",
        }
    }

    /// Parses a wire string into a [`ConfigOrigin`].
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "bundled" => Some(ConfigOrigin::Bundled),
            "relay_published" => Some(ConfigOrigin::RelayPublished),
            _ => None,
        }
    }
}

/// Subset of a `RankingConfig` required by pure scoring functions.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ScoringConfig {
    /// Ranking parameters.
    pub params: RankingParams,
    /// Config provenance.
    pub origin: ConfigOrigin,
    /// Monotonic configuration version (`>= 1`).
    pub version: u32,
}

/// Bundled default ranking parameters matching TypeScript `DEFAULT_RANKING_PARAMS`.
pub const DEFAULT_RANKING_PARAMS: RankingParams = RankingParams {
    weights: RankingWeights {
        text: 0.6,
        recency: 0.25,
        distance: 0.15,
    },
    bm25: Bm25Params {
        title_weight: 5.0,
        body_weight: 1.0,
        k: 3.0,
    },
    recency_half_life_days: 14,
    distance_weights: DistanceWeights {
        lt5: 1.0,
        km5_10: 0.85,
        km10_25: 0.65,
        km25_50: 0.4,
        gt50: 0.2,
    },
    promotion_boost: 0.15,
};

/// Bundled default scoring configuration matching TypeScript `DEFAULT_RANKING_CONFIG`.
pub const DEFAULT_RANKING_CONFIG: ScoringConfig = ScoringConfig {
    params: DEFAULT_RANKING_PARAMS,
    origin: ConfigOrigin::Bundled,
    version: 1,
};

/// Input candidate to [`explain_components`] and [`rank_candidates`].
#[derive(Clone, Debug, PartialEq)]
pub struct RankCandidate {
    /// Document identifier (`1..=200` Unicode scalar values, matching `boundedString({ min: 1, max: 200 })`).
    pub document_id: String,
    /// Local first-seen RFC 3339 millisecond timestamp (`YYYY-MM-DDTHH:mm:ss.sssZ`).
    pub first_seen_at: String,
    /// Optional claimed publication timestamp (can only move recency anchor earlier, never later).
    pub claimed_published_at: Option<String>,
    /// Raw FTS5 BM25 value (`<= 0`, finite); required when `ctx.has_text` is true.
    pub bm25: Option<f64>,
    /// Coarse distance bucket; required when `ctx.has_distance` is true.
    pub distance_bucket: Option<DistanceBucket>,
    /// Optional promotion flag.
    pub promoted: Option<bool>,
    /// Optional promotion expiry RFC 3339 millisecond timestamp.
    pub promoted_until: Option<String>,
}

/// Scoring context with injected clock and query capabilities.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ScoreContext {
    /// Epoch milliseconds from the injected clock (must lie in JS safe integer range).
    pub now: i64,
    /// False for browse queries without text terms (text weight dropped and renormalized).
    pub has_text: bool,
    /// False when no query region is supplied (distance weight dropped and renormalized).
    pub has_distance: bool,
    /// True only on a relay that sells promotion; otherwise promoted flags are ignored.
    pub promotion_enabled: bool,
}

/// Parameter value carried inside an [`ExplainKey`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ExplainParam {
    /// String parameter value.
    Str(String),
    /// Integer parameter value.
    Int(i64),
}

/// Localizable explanation entry (message key plus structured parameters).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExplainKey {
    /// Message key (e.g. `"discovery.explain.text_match"`).
    pub key: &'static str,
    /// Ordered parameter pairs.
    pub params: Vec<(&'static str, ExplainParam)>,
}

/// Detailed score component breakdown returned by [`explain_components`].
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ScoreComponents {
    /// Normalized text component in `[0, 1]`, or `None` when `has_text` is false.
    pub text: Option<f64>,
    /// Exponential recency component in `(0, 1]`.
    pub recency: f64,
    /// Distance bucket weight, or `None` when `has_distance` is false.
    pub distance: Option<f64>,
    /// Effective renormalized component weights.
    pub weights: RankingWeights,
    /// Non-negative age in days relative to the recency anchor.
    pub age_days: f64,
    /// Weighted base score before promotion multiplier.
    pub base: f64,
    /// Applied promotion multiplier (`1.0..=1.25`).
    pub multiplier: f64,
    /// Final score rounded to six decimals (`round6(base * multiplier)`).
    pub final_score: f64,
    /// True iff promotion boost and label were applied.
    pub promoted_applied: bool,
    /// Applied distance bucket, or `None` when `has_distance` is false.
    pub distance_bucket: Option<DistanceBucket>,
}

/// Explanation output for one scored candidate.
#[derive(Clone, Debug, PartialEq)]
pub struct ScoreExplanation {
    /// Candidate document identifier.
    pub document_id: String,
    /// Score component breakdown.
    pub components: ScoreComponents,
    /// Ordered explanation entries.
    pub explain: Vec<ExplainKey>,
    /// True iff the result must display the Promoted label.
    pub promoted_label: bool,
}

/// Scored candidate returned in deterministic rank order by [`rank_candidates`].
#[derive(Clone, Debug, PartialEq)]
pub struct ScoredCandidate {
    /// Candidate document identifier.
    pub document_id: String,
    /// Score component breakdown.
    pub components: ScoreComponents,
    /// Ordered explanation entries.
    pub explain: Vec<ExplainKey>,
    /// True iff the result must display the Promoted label.
    pub promoted_label: bool,
    /// Final score rounded to six decimals (equals `components.final_score`).
    pub score: f64,
    /// Original `first_seen_at` timestamp string.
    pub first_seen_at: String,
    /// Parsed `first_seen_at` epoch milliseconds (used for deterministic tie-breaks).
    pub first_seen_at_ms: i64,
}

/// Typed validation error from relevance scoring functions.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum RankingError {
    /// `ctx.now` is outside JS safe integer range.
    InvalidNow,
    /// `document_id` is empty or exceeds 200 Unicode scalar values.
    InvalidDocumentId,
    /// A timestamp field is not a canonical RFC 3339 millisecond UTC timestamp.
    InvalidTimestamp,
    /// `ctx.has_text` is true but `bm25` is missing.
    MissingBm25,
    /// `bm25` is non-finite or positive.
    InvalidBm25,
    /// `ctx.has_distance` is true but `distance_bucket` is missing.
    MissingDistanceBucket,
    /// Two candidates share the same `document_id`.
    DuplicateDocumentId,
    /// `ScoringConfig` or `RankingParams` failed validation.
    InvalidConfig,
    /// Region cell failed geohash base32 validation (`^[0-9b-hjkmnp-z]{1,5}$`).
    InvalidRegionCell,
    /// Region port returned a negative or non-finite kilometre distance.
    InvalidDistance,
    /// Wire-level JSON object or field failed strict schema validation.
    InvalidInput,
}

impl RankingError {
    /// Stable error code matching TypeScript validation semantics.
    pub const fn code(self) -> &'static str {
        match self {
            RankingError::InvalidNow => "INVALID_NOW",
            RankingError::InvalidDocumentId => "INVALID_DOCUMENT_ID",
            RankingError::InvalidTimestamp => "INVALID_TIMESTAMP",
            RankingError::MissingBm25 => "BM25_REQUIRED",
            RankingError::InvalidBm25 => "INVALID_BM25",
            RankingError::MissingDistanceBucket => "DISTANCE_BUCKET_REQUIRED",
            RankingError::DuplicateDocumentId => "DUPLICATE_DOCUMENT_ID",
            RankingError::InvalidConfig => "INVALID_CONFIG",
            RankingError::InvalidRegionCell => "INVALID_CELL",
            RankingError::InvalidDistance => "INVALID_DISTANCE",
            RankingError::InvalidInput => "VALIDATION_FAILED",
        }
    }
}

impl fmt::Display for RankingError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

impl core::error::Error for RankingError {}

/// Exact IEEE-754 `floor(x)` implemented without `std` or `libm`.
pub(crate) fn floor_f64(x: f64) -> f64 {
    if !x.is_finite() || x == 0.0 {
        return x;
    }
    let bits = x.to_bits();
    let exp = i32::try_from((bits >> 52) & 0x7ff).unwrap_or(0) - 1023;
    if exp >= 52 {
        return x;
    }
    if exp < 0 {
        return if x < 0.0 { -1.0 } else { 0.0 };
    }
    let shift = u32::try_from(52 - exp).unwrap_or(0);
    let frac_mask = (1u64 << shift) - 1;
    if (bits & frac_mask) == 0 {
        return x;
    }
    let trunc = f64::from_bits(bits & !frac_mask);
    if x < 0.0 {
        trunc - 1.0
    } else {
        trunc
    }
}

/// JavaScript `Math.round(x)` semantics (ties toward `+∞`, handles `0.49999999999999994`).
pub(crate) fn js_round_f64(x: f64) -> f64 {
    if !x.is_finite() || x == 0.0 {
        return x;
    }
    let f = floor_f64(x);
    let r = if x - f >= 0.5 { f + 1.0 } else { f };
    if x < 0.0 && r == 0.0 {
        -0.0
    } else {
        r
    }
}

/// Rounds `x` to 6 decimal places matching TypeScript `Math.round(x * 1e6) / 1e6`.
pub(crate) fn round6(x: f64) -> f64 {
    js_round_f64(x * 1_000_000.0) / 1_000_000.0
}

/// Computes `0.5^x = 2^(-x)` for `x >= 0.0` in pure `no_std` IEEE-754 double precision (< 1 ULP).
///
/// Uses range reduction `2^(-n) * exp(-r * ln 2)` with `r in [-0.5, 0.5]`, Cody-Waite `ln(2)`
/// split constants, and a degree-14 Horner polynomial for `exp(u)`.
pub(crate) fn pow_half(x: f64) -> f64 {
    const LN2_HI: f64 = 6.931_471_803_691_238e-1;
    const LN2_LO: f64 = 1.908_214_929_270_587_7e-10;
    if x.is_nan() {
        return f64::NAN;
    }
    if x <= 0.0 {
        return 1.0;
    }
    if x >= 1075.0 {
        return 0.0;
    }
    let n_f64 = floor_f64(x + 0.5);
    let n = n_f64 as i32;
    let r = x - n_f64;
    let u = (-r * LN2_HI) + (-r * LN2_LO);

    // Degree-14 Taylor polynomial of exp(u); at |u| <= 0.347, tail < 1.2e-19 << 1 f64 ULP.
    let mut p = 1.0 / 87_178_291_200.0;
    p = p * u + 1.0 / 6_227_020_800.0;
    p = p * u + 1.0 / 479_001_600.0;
    p = p * u + 1.0 / 39_916_800.0;
    p = p * u + 1.0 / 3_628_800.0;
    p = p * u + 1.0 / 362_880.0;
    p = p * u + 1.0 / 40_320.0;
    p = p * u + 1.0 / 5_040.0;
    p = p * u + 1.0 / 720.0;
    p = p * u + 1.0 / 120.0;
    p = p * u + 1.0 / 24.0;
    p = p * u + 1.0 / 6.0;
    p = p * u + 0.5;
    p = p * u + 1.0;
    let exp_u = p * u + 1.0;

    if n <= 1022 {
        let exp_bits = u64::try_from(1023 - n).unwrap_or(0) << 52;
        exp_u * f64::from_bits(exp_bits)
    } else if n <= 1074 {
        let shift = u32::try_from(1074 - n).unwrap_or(0);
        exp_u * f64::from_bits(1u64 << shift)
    } else {
        // n == 1075 with r in [-0.5, 0.0): exp_u * 2^(-1075)
        (exp_u * 0.5) * f64::from_bits(1u64)
    }
}

fn is_valid_doc_id(s: &str) -> bool {
    let count = s.chars().take(MAX_DOCUMENT_ID_UNITS + 1).count();
    (1..=MAX_DOCUMENT_ID_UNITS).contains(&count)
}

/// Computes the explainable relevance score for one candidate.
///
/// Matches TypeScript `explainComponents` including weight renormalization, backdate-only
/// `claimed_published_at`, fail-closed promotion checks, cap at [`PROMOTION_CAP_MULTIPLIER`],
/// and six-decimal rounding.
pub fn explain_components(
    candidate: &RankCandidate,
    config: &ScoringConfig,
    ctx: ScoreContext,
) -> Result<ScoreExplanation, RankingError> {
    if !(-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(&ctx.now) {
        return Err(RankingError::InvalidNow);
    }
    let p = &config.params;
    let is_nonneg_finite = |x: f64| x.is_finite() && x >= 0.0;
    if p.recency_half_life_days == 0
        || !p.bm25.k.is_finite()
        || p.bm25.k <= 0.0
        || !is_nonneg_finite(p.weights.text)
        || !is_nonneg_finite(p.weights.recency)
        || !is_nonneg_finite(p.weights.distance)
        || !is_nonneg_finite(p.distance_weights.lt5)
        || !is_nonneg_finite(p.distance_weights.km5_10)
        || !is_nonneg_finite(p.distance_weights.km10_25)
        || !is_nonneg_finite(p.distance_weights.km25_50)
        || !is_nonneg_finite(p.distance_weights.gt50)
        || !is_nonneg_finite(p.promotion_boost)
    {
        return Err(RankingError::InvalidConfig);
    }
    if !is_valid_doc_id(&candidate.document_id) {
        return Err(RankingError::InvalidDocumentId);
    }
    let first_ms =
        parse_timestamp(&candidate.first_seen_at).ok_or(RankingError::InvalidTimestamp)?;
    let claimed_ms = match &candidate.claimed_published_at {
        Some(ts) => Some(parse_timestamp(ts).ok_or(RankingError::InvalidTimestamp)?),
        None => None,
    };
    let promoted_until_ms = match &candidate.promoted_until {
        Some(ts) => Some(parse_timestamp(ts).ok_or(RankingError::InvalidTimestamp)?),
        None => None,
    };
    if let Some(bm25) = candidate.bm25 {
        if !bm25.is_finite() || bm25 > 0.0 {
            return Err(RankingError::InvalidBm25);
        }
    }
    if ctx.has_text && candidate.bm25.is_none() {
        return Err(RankingError::MissingBm25);
    }
    if ctx.has_distance && candidate.distance_bucket.is_none() {
        return Err(RankingError::MissingDistanceBucket);
    }

    let anchor_ms = match claimed_ms {
        None => first_ms,
        Some(claimed) => first_ms.min(claimed),
    };
    let age_ms = ctx.now.saturating_sub(anchor_ms).max(0);
    let age_days = (age_ms as f64) / (DAY_MS as f64);
    let recency = pow_half(age_days / f64::from(config.params.recency_half_life_days));

    let text = if ctx.has_text {
        let bm25 = candidate.bm25.ok_or(RankingError::MissingBm25)?;
        let s = -bm25;
        Some(s / (s + config.params.bm25.k))
    } else {
        None
    };

    let bucket = if ctx.has_distance {
        Some(
            candidate
                .distance_bucket
                .ok_or(RankingError::MissingDistanceBucket)?,
        )
    } else {
        None
    };
    let distance = bucket.map(|b| config.params.distance_weights.weight_for(b));

    let w_text = if ctx.has_text {
        config.params.weights.text
    } else {
        0.0
    };
    let w_dist = if ctx.has_distance {
        config.params.weights.distance
    } else {
        0.0
    };
    let total = w_text + config.params.weights.recency + w_dist;
    if !total.is_finite() || total <= 0.0 {
        return Err(RankingError::InvalidConfig);
    }
    let weights = RankingWeights {
        text: w_text / total,
        recency: config.params.weights.recency / total,
        distance: w_dist / total,
    };

    let base = weights.text * text.unwrap_or(0.0)
        + weights.recency * recency
        + weights.distance * distance.unwrap_or(0.0);

    let promoted_applied = ctx.promotion_enabled
        && candidate.promoted == Some(true)
        && promoted_until_ms.is_some_and(|until| until > ctx.now);
    let multiplier = if promoted_applied {
        (1.0 + config.params.promotion_boost).min(PROMOTION_CAP_MULTIPLIER)
    } else {
        1.0
    };
    let final_score = round6(base * multiplier);

    let mut explain = Vec::new();
    if text.is_some_and(|t| t > 0.0) {
        explain.push(ExplainKey {
            key: "discovery.explain.text_match",
            params: vec![],
        });
    }
    if recency >= 0.5 {
        explain.push(ExplainKey {
            key: "discovery.explain.recent",
            params: vec![("ageDays", ExplainParam::Int(floor_f64(age_days) as i64))],
        });
    }
    if let Some(b) = bucket {
        explain.push(ExplainKey {
            key: "discovery.explain.distance_bucket",
            params: vec![("bucket", ExplainParam::Str(String::from(b.as_str())))],
        });
    }
    if promoted_applied {
        explain.push(ExplainKey {
            key: "discovery.explain.promoted",
            params: vec![],
        });
    }
    if config.origin == ConfigOrigin::Bundled {
        explain.push(ExplainKey {
            key: "discovery.explain.default_ranking",
            params: vec![("version", ExplainParam::Int(i64::from(config.version)))],
        });
    }

    Ok(ScoreExplanation {
        document_id: candidate.document_id.clone(),
        components: ScoreComponents {
            text,
            recency,
            distance,
            weights,
            age_days,
            base,
            multiplier,
            final_score,
            promoted_applied,
            distance_bucket: bucket,
        },
        explain,
        promoted_label: promoted_applied,
    })
}

/// Convenience wrapper returning only the final rounded score.
pub fn score(
    candidate: &RankCandidate,
    config: &ScoringConfig,
    ctx: ScoreContext,
) -> Result<f64, RankingError> {
    explain_components(candidate, config, ctx).map(|e| e.components.final_score)
}

/// Deterministic total order matching TypeScript `compareScored`:
/// `score` descending, `first_seen_at_ms` descending, `document_id` ascending (UTF-16 code units).
pub fn compare_scored(a: &ScoredCandidate, b: &ScoredCandidate) -> Ordering {
    let sa = if a.score == 0.0 { 0.0 } else { a.score };
    let sb = if b.score == 0.0 { 0.0 } else { b.score };
    sb.total_cmp(&sa)
        .then_with(|| b.first_seen_at_ms.cmp(&a.first_seen_at_ms))
        .then_with(|| cmp_utf16(&a.document_id, &b.document_id))
}

/// Scores, validates uniqueness of `document_id`, and deterministically sorts all candidates.
pub fn rank_candidates(
    candidates: &[RankCandidate],
    config: &ScoringConfig,
    ctx: ScoreContext,
) -> Result<Vec<ScoredCandidate>, RankingError> {
    let mut out = Vec::with_capacity(candidates.len());
    let mut seen = BTreeSet::new();
    for candidate in candidates {
        let explanation = explain_components(candidate, config, ctx)?;
        if !seen.insert(candidate.document_id.as_str()) {
            return Err(RankingError::DuplicateDocumentId);
        }
        let first_seen_at_ms =
            parse_timestamp(&candidate.first_seen_at).ok_or(RankingError::InvalidTimestamp)?;
        out.push(ScoredCandidate {
            document_id: explanation.document_id,
            score: explanation.components.final_score,
            components: explanation.components,
            explain: explanation.explain,
            promoted_label: explanation.promoted_label,
            first_seen_at: candidate.first_seen_at.clone(),
            first_seen_at_ms,
        });
    }
    out.sort_by(compare_scored);
    Ok(out)
}

/// Parses a canonical RFC 3339 millisecond UTC timestamp (`YYYY-MM-DDTHH:mm:ss.sssZ`)
/// into epoch milliseconds using the proleptic Gregorian calendar.
pub(crate) fn parse_timestamp(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() != 24 {
        return None;
    }
    let digits = |lo: usize, hi: usize| -> Option<i64> {
        let part = b.get(lo..hi)?;
        let mut v: i64 = 0;
        for &d in part {
            if !d.is_ascii_digit() {
                return None;
            }
            v = v * 10 + i64::from(d - b'0');
        }
        Some(v)
    };
    let sep = |i: usize, c: u8| b.get(i) == Some(&c);
    if !(sep(4, b'-')
        && sep(7, b'-')
        && sep(10, b'T')
        && sep(13, b':')
        && sep(16, b':')
        && sep(19, b'.')
        && sep(23, b'Z'))
    {
        return None;
    }
    let (year, month, day) = (digits(0, 4)?, digits(5, 7)?, digits(8, 10)?);
    let (hour, minute, second, millis) = (
        digits(11, 13)?,
        digits(14, 16)?,
        digits(17, 19)?,
        digits(20, 23)?,
    );
    let is_leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap => 29,
        2 => 28,
        _ => return None,
    };
    if day < 1 || day > max_day || hour > 23 || minute > 59 || second > 59 {
        return None;
    }
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * DAY_MS + hour * 3_600_000 + minute * 60_000 + second * 1000 + millis)
}

/// Maximum Unicode scalar values allowed in a ranking-config `reasonNote`
/// (`boundedString({ max: 280 })`).
pub const MAX_REASON_NOTE_CODE_POINTS: usize = 280;

fn abs_f64(x: f64) -> f64 {
    f64::from_bits(x.to_bits() & !(1u64 << 63))
}

fn is_finite_in(x: f64, lo: f64, hi: f64) -> bool {
    x.is_finite() && x >= lo && x <= hi
}

/// Returns `true` iff `params.weights` sum to `1.0` within `1e-9` (TS `weightsSumToOne`).
pub fn weights_sum_to_one(params: &RankingParams) -> bool {
    let sum = params.weights.text + params.weights.recency + params.weights.distance;
    sum.is_finite() && abs_f64(sum - 1.0) <= 1e-9
}

/// Returns `true` iff `params.distance_weights` are non-increasing from `lt5` to `gt50`
/// (TS `distanceNonIncreasing`).
pub fn distance_non_increasing(params: &RankingParams) -> bool {
    let d = &params.distance_weights;
    d.lt5 >= d.km5_10 && d.km5_10 >= d.km10_25 && d.km10_25 >= d.km25_50 && d.km25_50 >= d.gt50
}

/// Validates [`RankingParams`] against the exact bounds and refinements of TypeScript
/// `rankingParamsSchema`.
///
/// # Errors
/// Returns [`RankingError::InvalidConfig`] if any field is out of bounds, non-finite, weights do
/// not sum to `1.0` within `1e-9`, or distance weights are not non-increasing.
pub fn validate_ranking_params(params: &RankingParams) -> Result<(), RankingError> {
    let w = &params.weights;
    let b = &params.bm25;
    let d = &params.distance_weights;
    let ok = is_finite_in(w.text, 0.05, 0.9)
        && is_finite_in(w.recency, 0.05, 0.9)
        && is_finite_in(w.distance, 0.05, 0.9)
        && is_finite_in(b.title_weight, 1.0, 10.0)
        && is_finite_in(b.body_weight, 1.0, 10.0)
        && is_finite_in(b.k, 1.0, 10.0)
        && (1..=90).contains(&params.recency_half_life_days)
        && is_finite_in(d.lt5, 0.05, 1.0)
        && is_finite_in(d.km5_10, 0.05, 1.0)
        && is_finite_in(d.km10_25, 0.05, 1.0)
        && is_finite_in(d.km25_50, 0.05, 1.0)
        && is_finite_in(d.gt50, 0.05, 1.0)
        && is_finite_in(params.promotion_boost, 0.0, 0.25)
        && weights_sum_to_one(params)
        && distance_non_increasing(params);
    if ok {
        Ok(())
    } else {
        Err(RankingError::InvalidConfig)
    }
}

/// Validates a full [`ScoringConfig`] (`version >= 1` plus [`validate_ranking_params`]).
///
/// # Errors
/// Returns [`RankingError::InvalidConfig`] if `version == 0` or `params` fails schema validation.
pub fn validate_scoring_config(config: &ScoringConfig) -> Result<(), RankingError> {
    if config.version == 0 {
        return Err(RankingError::InvalidConfig);
    }
    validate_ranking_params(&config.params)
}

/// Returns `true` iff `note` satisfies `reasonNoteSchema` (`boundedString({ max: 280 })`).
pub fn is_valid_reason_note(note: &str) -> bool {
    note.chars().take(MAX_REASON_NOTE_CODE_POINTS + 1).count() <= MAX_REASON_NOTE_CODE_POINTS
}

/// Port supplied by the geoprivacy layer through the composition root; only coarse cells cross it.
pub trait RegionPort {
    /// Returns the distance in kilometres between two validated coarse geohash cells.
    fn cell_distance_km(&self, from_cell: &str, to_cell: &str) -> f64;
}

impl<F: Fn(&str, &str) -> f64> RegionPort for F {
    fn cell_distance_km(&self, from_cell: &str, to_cell: &str) -> f64 {
        self(from_cell, to_cell)
    }
}

/// Returns `true` iff `cell` matches `^[0123456789bcdefghjkmnpqrstuvwxyz]{1,5}$`.
pub fn is_valid_region_cell(cell: &str) -> bool {
    let len = cell.len();
    (1..=5).contains(&len)
        && cell.bytes().all(|b| {
            matches!(
                b,
                b'0'..=b'9' | b'b'..=b'h' | b'j'..=b'k' | b'm'..=b'n' | b'p'..=b'z'
            )
        })
}

/// Computes the coarse [`DistanceBucket`] between two validated coarse cells via `region`
/// (TS `distanceBucketBetweenCells`).
///
/// # Errors
/// Returns [`RankingError::InvalidRegionCell`] if either cell is malformed, or
/// [`RankingError::InvalidDistance`] if `region.cell_distance_km` returns negative/non-finite.
pub fn distance_bucket_between_cells<R: RegionPort + ?Sized>(
    region: &R,
    document_cell: &str,
    query_cell: &str,
) -> Result<DistanceBucket, RankingError> {
    if !is_valid_region_cell(document_cell) || !is_valid_region_cell(query_cell) {
        return Err(RankingError::InvalidRegionCell);
    }
    distance_bucket_for_km(region.cell_distance_km(document_cell, query_cell))
        .ok_or(RankingError::InvalidDistance)
}

/// Document field name attributed by multi-attribute text relevance scoring.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum TextFieldName {
    /// Title field (`"title"`).
    Title,
    /// Tags field (`"tags"`).
    Tags,
    /// Description/body field (`"description"`).
    Description,
}

impl TextFieldName {
    /// Wire string representation matching TypeScript `TextFieldName`.
    pub const fn as_str(self) -> &'static str {
        match self {
            TextFieldName::Title => "title",
            TextFieldName::Tags => "tags",
            TextFieldName::Description => "description",
        }
    }

    /// Parses a wire string into a [`TextFieldName`].
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "title" => Some(TextFieldName::Title),
            "tags" => Some(TextFieldName::Tags),
            "description" => Some(TextFieldName::Description),
            _ => None,
        }
    }
}

/// Classification of a single token match produced by [`score_text_relevance_with`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum TextMatchKind {
    /// Exact normalized token equality (`"exact"`).
    Exact,
    /// Bounded prefix match (`"prefix"`).
    Prefix,
    /// Single-edit Levenshtein approximate match on `>= 5`-char tokens (`"approximate"`).
    Approximate,
}

impl TextMatchKind {
    /// Wire string representation matching TypeScript `TextMatchKind`.
    pub const fn as_str(self) -> &'static str {
        match self {
            TextMatchKind::Exact => "exact",
            TextMatchKind::Prefix => "prefix",
            TextMatchKind::Approximate => "approximate",
        }
    }

    /// Parses a wire string into a [`TextMatchKind`].
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "exact" => Some(TextMatchKind::Exact),
            "prefix" => Some(TextMatchKind::Prefix),
            "approximate" => Some(TextMatchKind::Approximate),
            _ => None,
        }
    }
}

/// Borrowed multi-attribute text fields for [`score_text_relevance_with`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TextDocument<'a> {
    /// Document title.
    pub title: &'a str,
    /// Optional document tags.
    pub tags: Option<&'a [&'a str]>,
    /// Optional document description/body text.
    pub description: Option<&'a str>,
}

/// Optional average field token lengths used by BM25 length normalization.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct AvgFieldLengths {
    /// Average title length in tokens (default `5.0`, must be positive finite).
    pub title: Option<f64>,
    /// Average tags length in tokens (default `4.0`, must be positive finite).
    pub tags: Option<f64>,
    /// Average description length in tokens (default `25.0`, must be positive finite).
    pub description: Option<f64>,
}

/// Extended BM25 configuration matching TypeScript `TextBm25Config`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TextBm25Config {
    /// Title field weight (finite, `>= 0`).
    pub title_weight: f64,
    /// Description/body field weight (finite, `>= 0`).
    pub body_weight: f64,
    /// Normalization constant `k` from [`Bm25Params`].
    pub k: f64,
    /// Optional tag field weight (defaults to `(title_weight + body_weight) / 2.0`).
    pub tag_weight: Option<f64>,
    /// Optional BM25 term-frequency saturation parameter `k1` (default `1.2`, finite `>= 0`).
    pub k1: Option<f64>,
    /// Optional BM25 length normalization parameter `b` (default `0.75`, finite in `0.0..=1.0`).
    pub b: Option<f64>,
    /// Optional average field lengths.
    pub avg_field_lengths: Option<AvgFieldLengths>,
    /// Optional minimum fraction of active query terms that must match (default `0.6`, in `0.0..=1.0`).
    pub min_term_coverage: Option<f64>,
}

impl TextBm25Config {
    /// Constructs a [`TextBm25Config`] from [`Bm25Params`] with default optional parameters.
    pub const fn from_bm25(params: Bm25Params) -> Self {
        Self {
            title_weight: params.title_weight,
            body_weight: params.body_weight,
            k: params.k,
            tag_weight: None,
            k1: None,
            b: None,
            avg_field_lengths: None,
            min_term_coverage: None,
        }
    }
}

impl From<Bm25Params> for TextBm25Config {
    fn from(params: Bm25Params) -> Self {
        Self::from_bm25(params)
    }
}

/// One matched query term attributed to a specific document field and match kind.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TermMatch {
    /// Normalized query term.
    pub query_term: String,
    /// Normalized document token that produced the highest-weight match in `field`.
    pub matched_token: String,
    /// Document field where the match occurred.
    pub field: TextFieldName,
    /// Match classification (`Exact`, `Prefix`, or `Approximate`).
    pub kind: TextMatchKind,
    /// Levenshtein edit distance (`0` for exact/prefix, `1` for approximate).
    pub edit_distance: u8,
}

/// Output of multi-attribute approximate text relevance scoring (TS `TextRelevanceResult`).
#[derive(Clone, Debug, PartialEq)]
pub struct TextRelevanceResult {
    /// Negative BM25-style score compatible with [`explain_components`] (`0.0` means no match).
    pub bm25: f64,
    /// Highest-contributing field, or `None` when `bm25 == 0.0`.
    pub match_field: Option<TextFieldName>,
    /// Fraction of active query terms matched (`0.0..=1.0`).
    pub coverage: f64,
    /// Active query terms that matched, in query order.
    pub matched_terms: Vec<String>,
    /// Best per-field exact matches.
    pub exact_matches: Vec<TermMatch>,
    /// Best per-field bounded prefix matches.
    pub prefix_matches: Vec<TermMatch>,
    /// Best per-field single-edit approximate matches.
    pub approximate_matches: Vec<TermMatch>,
    /// Query tokens suppressed by the `< 2`-char or stop-noise guards.
    pub suppressed_noise_tokens: Vec<String>,
}

impl TextRelevanceResult {
    /// Returns a zero-score empty result preserving `suppressed_noise_tokens`.
    pub fn empty(suppressed_noise_tokens: Vec<String>) -> Self {
        Self {
            bm25: 0.0,
            match_field: None,
            coverage: 0.0,
            matched_terms: Vec::new(),
            exact_matches: Vec::new(),
            prefix_matches: Vec::new(),
            approximate_matches: Vec::new(),
            suppressed_noise_tokens,
        }
    }
}

/// Candidate input for [`rank_with_approximate_match_with`] (TS `ApproximateRankCandidate`).
#[derive(Clone, Debug, PartialEq)]
pub struct ApproximateRankCandidate {
    /// Document identifier (`1..=200` Unicode scalar values).
    pub document_id: String,
    /// Local first-seen RFC 3339 millisecond UTC timestamp.
    pub first_seen_at: String,
    /// Optional claimed publication timestamp (backdate-only).
    pub claimed_published_at: Option<String>,
    /// Optional coarse distance bucket (required when `ctx.has_distance` is true).
    pub distance_bucket: Option<DistanceBucket>,
    /// Optional promotion flag.
    pub promoted: Option<bool>,
    /// Optional promotion expiry RFC 3339 millisecond UTC timestamp.
    pub promoted_until: Option<String>,
    /// Document title used for text relevance scoring when `ctx.has_text` is true.
    pub title: String,
    /// Optional document tags.
    pub tags: Option<Vec<String>>,
    /// Optional document description/body text.
    pub description: Option<String>,
    /// Optional deduplication key used by [`deduplicate_ranked_candidates_with`].
    pub dedup_key: Option<String>,
}

/// Scored candidate returned by [`rank_with_approximate_match_with`] (TS `ApproximateScoredCandidate`).
#[derive(Clone, Debug, PartialEq)]
pub struct ApproximateScoredCandidate {
    /// Candidate document identifier.
    pub document_id: String,
    /// Score component breakdown.
    pub components: ScoreComponents,
    /// Ordered explanation entries.
    pub explain: Vec<ExplainKey>,
    /// True iff the result must display the Promoted label.
    pub promoted_label: bool,
    /// Final score rounded to six decimals (equals `components.final_score`).
    pub score: f64,
    /// Original `first_seen_at` timestamp string.
    pub first_seen_at: String,
    /// Parsed `first_seen_at` epoch milliseconds (used for deterministic tie-breaks).
    pub first_seen_at_ms: i64,
    /// Structured text relevance match attribution.
    pub text_match: TextRelevanceResult,
    /// Optional deduplication key propagated from the input candidate.
    pub dedup_key: Option<String>,
}

/// Accessor trait enabling deterministic ranking comparison and deduplication across both
/// [`ScoredCandidate`] and [`ApproximateScoredCandidate`].
pub trait RankedCandidateRef {
    /// Final rounded score.
    fn score(&self) -> f64;
    /// Parsed `first_seen_at` epoch milliseconds.
    fn first_seen_at_ms(&self) -> i64;
    /// Document identifier.
    fn document_id(&self) -> &str;
    /// Optional deduplication key (defaults to `None`, falling back to `document_id`).
    fn dedup_key(&self) -> Option<&str> {
        None
    }
}

impl RankedCandidateRef for ScoredCandidate {
    fn score(&self) -> f64 {
        self.score
    }
    fn first_seen_at_ms(&self) -> i64 {
        self.first_seen_at_ms
    }
    fn document_id(&self) -> &str {
        &self.document_id
    }
}

impl RankedCandidateRef for ApproximateScoredCandidate {
    fn score(&self) -> f64 {
        self.score
    }
    fn first_seen_at_ms(&self) -> i64 {
        self.first_seen_at_ms
    }
    fn document_id(&self) -> &str {
        &self.document_id
    }
    fn dedup_key(&self) -> Option<&str> {
        self.dedup_key.as_deref()
    }
}

fn compare_ranked_ref<T: RankedCandidateRef>(a: &T, b: &T) -> Ordering {
    let sa = if a.score() == 0.0 { 0.0 } else { a.score() };
    let sb = if b.score() == 0.0 { 0.0 } else { b.score() };
    sb.total_cmp(&sa)
        .then_with(|| b.first_seen_at_ms().cmp(&a.first_seen_at_ms()))
        .then_with(|| cmp_utf16(a.document_id(), b.document_id()))
}

const MIN_FUZZY_TOKEN_LEN: usize = 5;
const MIN_PREFIX_QUERY_LEN: usize = 3;
const DEFAULT_MIN_TERM_COVERAGE: f64 = 0.6;
const MATCH_MULT_EXACT: f64 = 1.0;
const MATCH_MULT_PREFIX: f64 = 0.75;
const MATCH_MULT_APPROX: f64 = 0.45;
const TAG_EXACT_BOOST: f64 = 1.25;
const TAG_PREFIX_BOOST: f64 = 1.1;

fn is_stop_noise_token(token: &str) -> bool {
    matches!(
        token,
        "a" | "an"
            | "the"
            | "and"
            | "or"
            | "of"
            | "to"
            | "in"
            | "on"
            | "for"
            | "with"
            | "is"
            | "it"
            | "by"
            | "at"
            | "as"
            | "be"
            | "from"
            | "that"
            | "this"
    )
}

fn tokenize_normalized(input: &str, text: &dyn TextNormalizer) -> Vec<String> {
    let nfc = text.nfc(input);
    let lowered = lowercase(&nfc);
    let mut tokens = Vec::new();
    let mut start: Option<usize> = None;
    for (idx, ch) in lowered.char_indices() {
        if ch.is_alphanumeric() {
            if start.is_none() {
                start = Some(idx);
            }
        } else if let Some(s) = start.take() {
            if let Some(tok) = lowered.get(s..idx) {
                tokens.push(String::from(tok));
            }
        }
    }
    if let Some(s) = start {
        if let Some(tok) = lowered.get(s..) {
            tokens.push(String::from(tok));
        }
    }
    tokens
}

fn levenshtein_at_most_one(a: &str, b: &str) -> u8 {
    if a == b {
        return 0;
    }
    let ac: Vec<char> = a.chars().collect();
    let bc: Vec<char> = b.chars().collect();
    let la = ac.len();
    let lb = bc.len();
    if la.abs_diff(lb) > 1 {
        return 2;
    }
    let mut i = 0usize;
    let mut j = 0usize;
    let mut edits = 0u8;
    while i < la && j < lb {
        if ac.get(i) == bc.get(j) {
            i += 1;
            j += 1;
            continue;
        }
        edits += 1;
        if edits > 1 {
            return 2;
        }
        if la > lb {
            i += 1;
        } else if lb > la {
            j += 1;
        } else {
            i += 1;
            j += 1;
        }
    }
    if i < la || j < lb {
        edits += 1;
    }
    if edits <= 1 {
        1
    } else {
        2
    }
}

struct TokenHit {
    kind: TextMatchKind,
    edit_distance: u8,
    weight: f64,
}

fn classify_token_match(query_term: &str, doc_token: &str) -> Option<TokenHit> {
    if doc_token == query_term {
        return Some(TokenHit {
            kind: TextMatchKind::Exact,
            edit_distance: 0,
            weight: MATCH_MULT_EXACT,
        });
    }
    let q_len = query_term.chars().count();
    let d_len = doc_token.chars().count();
    if q_len >= MIN_PREFIX_QUERY_LEN
        && doc_token.starts_with(query_term)
        && d_len <= q_len.saturating_mul(2).saturating_add(2)
    {
        return Some(TokenHit {
            kind: TextMatchKind::Prefix,
            edit_distance: 0,
            weight: MATCH_MULT_PREFIX,
        });
    }
    if q_len >= MIN_FUZZY_TOKEN_LEN
        && d_len >= MIN_FUZZY_TOKEN_LEN
        && q_len.abs_diff(d_len) <= 1
        && levenshtein_at_most_one(query_term, doc_token) == 1
    {
        return Some(TokenHit {
            kind: TextMatchKind::Approximate,
            edit_distance: 1,
            weight: MATCH_MULT_APPROX,
        });
    }
    None
}

fn split_query_terms(query: &str, text: &dyn TextNormalizer) -> (Vec<String>, Vec<String>) {
    let mut seen: BTreeSet<String> = BTreeSet::new();
    let mut active_terms: Vec<String> = Vec::new();
    let mut suppressed_noise_tokens: Vec<String> = Vec::new();
    for token in tokenize_normalized(query, text) {
        if token.chars().take(2).count() < 2 || is_stop_noise_token(&token) {
            suppressed_noise_tokens.push(token);
            continue;
        }
        if seen.insert(token.clone()) {
            active_terms.push(token);
        }
    }
    (active_terms, suppressed_noise_tokens)
}

/// Pure, deterministic multi-attribute BM25-style text relevance matching TypeScript
/// `scoreTextRelevance`, using an injected [`TextNormalizer`] for NFC normalization.
///
/// Fails closed (returns `bm25 == 0.0`) on invalid or non-finite configuration values, noise-only
/// queries, or matches below `min_term_coverage`.
pub fn score_text_relevance_with(
    query: &str,
    doc: &TextDocument<'_>,
    bm25_config: &TextBm25Config,
    text: &dyn TextNormalizer,
) -> TextRelevanceResult {
    let (active_terms, suppressed_noise_tokens) = split_query_terms(query, text);
    if active_terms.is_empty() {
        return TextRelevanceResult::empty(suppressed_noise_tokens);
    }

    let title_weight = bm25_config.title_weight;
    let body_weight = bm25_config.body_weight;
    let k1 = bm25_config.k1.unwrap_or(1.2);
    let b = bm25_config.b.unwrap_or(0.75);
    let tag_weight = bm25_config
        .tag_weight
        .unwrap_or((title_weight + body_weight) / 2.0);
    let min_coverage = bm25_config
        .min_term_coverage
        .unwrap_or(DEFAULT_MIN_TERM_COVERAGE);
    let avg = bm25_config.avg_field_lengths.unwrap_or_default();
    let avg_title = avg.title.unwrap_or(5.0);
    let avg_tags = avg.tags.unwrap_or(4.0);
    let avg_description = avg.description.unwrap_or(25.0);

    let is_nonneg = |n: f64| n.is_finite() && n >= 0.0;
    let is_pos = |n: f64| n.is_finite() && n > 0.0;
    if !is_pos(avg_title)
        || !is_pos(avg_tags)
        || !is_pos(avg_description)
        || !is_nonneg(title_weight)
        || !is_nonneg(body_weight)
        || !is_nonneg(tag_weight)
        || !is_nonneg(k1)
        || !is_finite_in(b, 0.0, 1.0)
        || !is_finite_in(min_coverage, 0.0, 1.0)
    {
        return TextRelevanceResult::empty(suppressed_noise_tokens);
    }

    let title_tokens = tokenize_normalized(doc.title, text);
    let mut tag_tokens = Vec::new();
    if let Some(tags) = doc.tags {
        for tag in tags {
            tag_tokens.extend(tokenize_normalized(tag, text));
        }
    }
    let desc_tokens = tokenize_normalized(doc.description.unwrap_or(""), text);

    let fields = [
        (TextFieldName::Title, title_tokens, title_weight, avg_title),
        (TextFieldName::Tags, tag_tokens, tag_weight, avg_tags),
        (
            TextFieldName::Description,
            desc_tokens,
            body_weight,
            avg_description,
        ),
    ];

    let mut matched_term_set: BTreeSet<&str> = BTreeSet::new();
    let mut exact_matches: Vec<TermMatch> = Vec::new();
    let mut prefix_matches: Vec<TermMatch> = Vec::new();
    let mut approximate_matches: Vec<TermMatch> = Vec::new();
    let mut title_total = 0.0_f64;
    let mut tags_total = 0.0_f64;
    let mut desc_total = 0.0_f64;

    for (field_name, tokens, weight, avg_len) in &fields {
        if tokens.is_empty() {
            continue;
        }
        let norm_factor = k1 * (1.0 - b + b * ((tokens.len() as f64) / avg_len.max(1.0)));
        for q_term in &active_terms {
            let mut tf = 0.0_f64;
            let mut best: Option<(TextMatchKind, u8, &str, f64)> = None;
            for tok in tokens {
                let Some(hit) = classify_token_match(q_term, tok) else {
                    continue;
                };
                let boost = if *field_name == TextFieldName::Tags {
                    match hit.kind {
                        TextMatchKind::Exact => TAG_EXACT_BOOST,
                        TextMatchKind::Prefix => TAG_PREFIX_BOOST,
                        TextMatchKind::Approximate => 1.0,
                    }
                } else {
                    1.0
                };
                tf += hit.weight * boost;
                if best.is_none_or(|b_hit| hit.weight > b_hit.3) {
                    best = Some((hit.kind, hit.edit_distance, tok.as_str(), hit.weight));
                }
            }
            if let Some((kind, edit_distance, matched_token, _)) = best {
                if tf > 0.0 {
                    matched_term_set.insert(q_term.as_str());
                    let entry = TermMatch {
                        query_term: q_term.clone(),
                        matched_token: String::from(matched_token),
                        field: *field_name,
                        kind,
                        edit_distance,
                    };
                    match kind {
                        TextMatchKind::Exact => exact_matches.push(entry),
                        TextMatchKind::Prefix => prefix_matches.push(entry),
                        TextMatchKind::Approximate => approximate_matches.push(entry),
                    }
                    let contrib = weight * ((tf * (k1 + 1.0)) / (tf + norm_factor));
                    match field_name {
                        TextFieldName::Title => title_total += contrib,
                        TextFieldName::Tags => tags_total += contrib,
                        TextFieldName::Description => desc_total += contrib,
                    }
                }
            }
        }
    }

    let matched_terms: Vec<String> = active_terms
        .iter()
        .filter(|t| matched_term_set.contains(t.as_str()))
        .cloned()
        .collect();
    let coverage = (matched_terms.len() as f64) / (active_terms.len() as f64);
    if matched_terms.is_empty() || coverage + 1e-12 < min_coverage {
        return TextRelevanceResult::empty(suppressed_noise_tokens);
    }

    let raw_positive = (title_total + tags_total + desc_total) * (0.5 + 0.5 * coverage);
    let rounded = round6(raw_positive);
    let bm25 = if rounded == 0.0 { 0.0 } else { -rounded };
    let match_field = if title_total >= tags_total && title_total >= desc_total && title_total > 0.0
    {
        Some(TextFieldName::Title)
    } else if tags_total >= desc_total && tags_total > 0.0 {
        Some(TextFieldName::Tags)
    } else if desc_total > 0.0 {
        Some(TextFieldName::Description)
    } else {
        None
    };

    TextRelevanceResult {
        bm25,
        match_field,
        coverage,
        matched_terms,
        exact_matches,
        prefix_matches,
        approximate_matches,
        suppressed_noise_tokens,
    }
}

/// Convenience wrapper for [`score_text_relevance_with`] using [`UnicodeNfc`].
#[cfg(feature = "nfc")]
pub fn score_text_relevance(
    query: &str,
    doc: &TextDocument<'_>,
    bm25_config: &TextBm25Config,
) -> TextRelevanceResult {
    score_text_relevance_with(query, doc, bm25_config, &UnicodeNfc)
}

/// Scores candidates via multi-attribute approximate text matching, filters out non-matching
/// false positives when `ctx.has_text` is true, and delegates final scoring and deterministic
/// ordering to [`explain_components`] and [`compare_scored`] order (TS `rankWithApproximateMatch`).
///
/// Validates core candidate fields, required `distance_bucket`, and `document_id` uniqueness
/// before skipping non-matching candidates so malformed rows never silently vanish.
pub fn rank_with_approximate_match_with(
    query: &str,
    candidates: &[ApproximateRankCandidate],
    config: &ScoringConfig,
    ctx: ScoreContext,
    text: &dyn TextNormalizer,
) -> Result<Vec<ApproximateScoredCandidate>, RankingError> {
    if !(-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(&ctx.now) {
        return Err(RankingError::InvalidNow);
    }
    let bm25_cfg = TextBm25Config::from_bm25(config.params.bm25);
    let mut seen: BTreeSet<&str> = BTreeSet::new();
    let mut out: Vec<ApproximateScoredCandidate> = Vec::new();

    for candidate in candidates {
        if !is_valid_doc_id(&candidate.document_id) {
            return Err(RankingError::InvalidDocumentId);
        }
        let first_seen_at_ms =
            parse_timestamp(&candidate.first_seen_at).ok_or(RankingError::InvalidTimestamp)?;
        if let Some(ts) = &candidate.claimed_published_at {
            if parse_timestamp(ts).is_none() {
                return Err(RankingError::InvalidTimestamp);
            }
        }
        if let Some(ts) = &candidate.promoted_until {
            if parse_timestamp(ts).is_none() {
                return Err(RankingError::InvalidTimestamp);
            }
        }
        if ctx.has_distance && candidate.distance_bucket.is_none() {
            return Err(RankingError::MissingDistanceBucket);
        }
        if !seen.insert(candidate.document_id.as_str()) {
            return Err(RankingError::DuplicateDocumentId);
        }

        let text_match = if ctx.has_text {
            let tag_refs: Option<Vec<&str>> = candidate
                .tags
                .as_ref()
                .map(|ts| ts.iter().map(String::as_str).collect());
            let doc = TextDocument {
                title: &candidate.title,
                tags: tag_refs.as_deref(),
                description: candidate.description.as_deref(),
            };
            score_text_relevance_with(query, &doc, &bm25_cfg, text)
        } else {
            TextRelevanceResult::empty(Vec::new())
        };
        if ctx.has_text && text_match.bm25 == 0.0 {
            continue;
        }

        let rank_cand = RankCandidate {
            document_id: candidate.document_id.clone(),
            first_seen_at: candidate.first_seen_at.clone(),
            claimed_published_at: candidate.claimed_published_at.clone(),
            bm25: if ctx.has_text {
                Some(text_match.bm25)
            } else {
                None
            },
            distance_bucket: candidate.distance_bucket,
            promoted: candidate.promoted,
            promoted_until: candidate.promoted_until.clone(),
        };
        let explanation = explain_components(&rank_cand, config, ctx)?;
        out.push(ApproximateScoredCandidate {
            document_id: explanation.document_id,
            score: explanation.components.final_score,
            components: explanation.components,
            explain: explanation.explain,
            promoted_label: explanation.promoted_label,
            first_seen_at: candidate.first_seen_at.clone(),
            first_seen_at_ms,
            text_match,
            dedup_key: candidate.dedup_key.clone(),
        });
    }

    out.sort_by(compare_ranked_ref);
    Ok(out)
}

/// Convenience wrapper for [`rank_with_approximate_match_with`] using [`UnicodeNfc`].
#[cfg(feature = "nfc")]
pub fn rank_with_approximate_match(
    query: &str,
    candidates: &[ApproximateRankCandidate],
    config: &ScoringConfig,
    ctx: ScoreContext,
) -> Result<Vec<ApproximateScoredCandidate>, RankingError> {
    rank_with_approximate_match_with(query, candidates, config, ctx, &UnicodeNfc)
}

/// Deterministic duplicate-candidate suppression using a custom key selector and injected
/// [`TextNormalizer`]: retains the single highest-ranked representative per NFC-normalized key,
/// independent of input order (TS `deduplicateRankedCandidates`).
pub fn deduplicate_ranked_candidates_by_with<T, F>(
    candidates: &[T],
    key_of: F,
    text: &dyn TextNormalizer,
) -> Vec<T>
where
    T: RankedCandidateRef + Clone,
    F: Fn(&T) -> &str,
{
    let mut winners: BTreeMap<String, T> = BTreeMap::new();
    for candidate in candidates {
        let key = text.nfc(key_of(candidate));
        match winners.get(&key) {
            Some(prev) if compare_ranked_ref(candidate, prev) != Ordering::Less => {}
            _ => {
                winners.insert(key, candidate.clone());
            }
        }
    }
    let mut out: Vec<T> = winners.into_values().collect();
    out.sort_by(compare_ranked_ref);
    out
}

/// Deterministic duplicate-candidate suppression using `dedup_key` (falling back to `document_id`)
/// and an injected [`TextNormalizer`].
pub fn deduplicate_ranked_candidates_with<T: RankedCandidateRef + Clone>(
    candidates: &[T],
    text: &dyn TextNormalizer,
) -> Vec<T> {
    deduplicate_ranked_candidates_by_with(
        candidates,
        |c| c.dedup_key().unwrap_or_else(|| c.document_id()),
        text,
    )
}

/// Convenience wrapper for [`deduplicate_ranked_candidates_with`] using [`UnicodeNfc`].
#[cfg(feature = "nfc")]
pub fn deduplicate_ranked_candidates<T: RankedCandidateRef + Clone>(candidates: &[T]) -> Vec<T> {
    deduplicate_ranked_candidates_with(candidates, &UnicodeNfc)
}

/// Convenience wrapper for [`deduplicate_ranked_candidates_by_with`] using [`UnicodeNfc`].
#[cfg(feature = "nfc")]
pub fn deduplicate_ranked_candidates_by<T, F>(candidates: &[T], key_of: F) -> Vec<T>
where
    T: RankedCandidateRef + Clone,
    F: Fn(&T) -> &str,
{
    deduplicate_ranked_candidates_by_with(candidates, key_of, &UnicodeNfc)
}

#[cfg(test)]
mod tests {
    use super::{js_round_f64, pow_half};

    #[test]
    fn pow_half_subnormal_and_overflow_boundaries() {
        assert_eq!(pow_half(1022.0).to_bits(), (1u64 << 52));
        assert_eq!(pow_half(1023.0).to_bits(), (1u64 << 51));
        assert_eq!(pow_half(1074.0).to_bits(), 1u64);
        assert_eq!(pow_half(1075.0), 0.0);
        assert_eq!(pow_half(f64::INFINITY), 0.0);
        assert!(pow_half(f64::NAN).is_nan());
    }

    #[test]
    fn js_round_f64_boundary_values() {
        assert_eq!(js_round_f64(0.499_999_999_999_999_94), 0.0);
        assert_eq!(js_round_f64(-0.5).to_bits(), (-0.0_f64).to_bits());
        assert_eq!(js_round_f64(-1.5), -1.0);
    }
}
