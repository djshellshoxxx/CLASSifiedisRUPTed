//! Pure relevance scoring (`packages/discovery/src/ranking/relevance/scoring.ts`, F06.S03.M01).
//!
//! No I/O, no clock reads (`now` is injected), and no `std`/`libm`: exponential decay `0.5^x`,
//! `floor`, and JS-compatible `round6` are implemented directly in IEEE-754 double precision.

use crate::cycle::MAX_SAFE_INTEGER;
use alloc::collections::BTreeSet;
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
/// Maximum `document_id` length in UTF-16 code units (`boundedString({ min: 1, max: 200 })`).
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

/// Bundled default scoring configuration matching TypeScript `DEFAULT_RANKING_CONFIG`.
pub const DEFAULT_RANKING_CONFIG: ScoringConfig = ScoringConfig {
    params: RankingParams {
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
    },
    origin: ConfigOrigin::Bundled,
    version: 1,
};

/// Input candidate to [`explain_components`] and [`rank_candidates`].
#[derive(Clone, Debug, PartialEq)]
pub struct RankCandidate {
    /// Document identifier (`1..=200` UTF-16 code units).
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
    /// `document_id` is empty or exceeds 200 UTF-16 code units.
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
    /// `ScoringConfig` has a non-finite parameter, zero half-life, or zero active weight sum.
    InvalidConfig,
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
    let mut units = 0usize;
    for ch in s.chars() {
        units += ch.len_utf16();
        if units > MAX_DOCUMENT_ID_UNITS {
            return false;
        }
    }
    units >= 1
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
