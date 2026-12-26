//! Configurable weighted cycle ranking policy, opt-in post-filters, and structured explainability.
//!
//! Separated from [`crate::cycle::ProtocolRanking`] and search/storage/presentation so callers can
//! experiment with integer-weighted ranking or opt-in post-filters without altering the protocol
//! default policy (OD-24). All arithmetic is exact integer (`i128` / `u128`); no floating point.

use super::edge::MatchEdge;
use super::error::MatchError;
use super::limits::{in_range, MAX_DISTANCE_BUCKET, MAX_SAFE_INTEGER};
use super::policy::{CycleScore, ProtocolRanking, RankedCycle, RankingPolicy};
use super::select::CycleSuggestion;
use alloc::vec::Vec;
use core::cmp::Ordering;

const MS_PER_DAY: i64 = 86_400_000;

/// Configurable integer-weighted [`RankingPolicy`] with deterministic `cycle_key` tie-breaking.
///
/// Computes exact `i128` utility:
/// `participants_weight * participants - imbalance_weight * ceil(imbalance_permille / quantum)`
/// `- distance_weight * max_distance_bucket + age_weight * oldest_want_age_days`.
/// Higher utility ranks first (`Ordering::Less`), falling back to `cycle_key` ascending.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WeightedRankingPolicy {
    /// Positive reward per participant in the ring.
    pub participants_weight: i64,
    /// Penalty per `imbalance_quantum`-permille step of worst value gap.
    pub imbalance_weight: i64,
    /// Penalty per unit of `max_distance_bucket`.
    pub distance_weight: i64,
    /// Bonus per whole day of `oldest_want_age_days`.
    pub age_weight: i64,
    /// Quantization bucket for `imbalance_permille` (default `10`; treated as `>= 1`).
    pub imbalance_quantum: u32,
}

impl Default for WeightedRankingPolicy {
    fn default() -> Self {
        Self::DEFAULT
    }
}

impl WeightedRankingPolicy {
    /// Default integer weights matching the preference signs of [`ProtocolRanking`] (more
    /// participants and older wants rewarded; imbalance and distance penalized). Unlike
    /// [`ProtocolRanking`], which is strictly lexicographic, utility trades terms off against
    /// one another linearly (with `imbalance_permille` quantized upward via `div_ceil`).
    pub const DEFAULT: WeightedRankingPolicy = WeightedRankingPolicy {
        participants_weight: 1000,
        imbalance_weight: 100,
        distance_weight: 25,
        age_weight: 1,
        imbalance_quantum: 10,
    };

    /// Computes exact saturating `i128` utility for `score` (higher ranks first).
    pub fn utility(&self, score: &CycleScore) -> i128 {
        let quantum = self.imbalance_quantum.max(1);
        let q = score.imbalance_permille.div_ceil(quantum);
        let p_term =
            i128::from(self.participants_weight).saturating_mul(i128::from(score.participants));
        let i_term = i128::from(self.imbalance_weight).saturating_mul(i128::from(q));
        let d_term =
            i128::from(self.distance_weight).saturating_mul(i128::from(score.max_distance_bucket));
        let a_term =
            i128::from(self.age_weight).saturating_mul(i128::from(score.oldest_want_age_days));
        p_term
            .saturating_sub(i_term)
            .saturating_sub(d_term)
            .saturating_add(a_term)
    }
}

impl RankingPolicy for WeightedRankingPolicy {
    fn score(&self, legs: &[&MatchEdge], now: i64) -> Result<CycleScore, MatchError> {
        ProtocolRanking.score(legs, now)
    }

    fn compare(&self, a: &RankedCycle<'_>, b: &RankedCycle<'_>) -> Ordering {
        self.utility(b.score)
            .cmp(&self.utility(a.score))
            .then_with(|| a.cycle_key.cmp(b.cycle_key))
    }
}

/// Opt-in post-filter/feasibility criteria over discovered [`CycleSuggestion`]s.
///
/// Leaves [`ProtocolRanking`] and default cycle discovery untouched (OD-24).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct CycleFilterPolicy {
    /// Reject cycles whose `imbalance_permille` exceeds this cap.
    pub max_imbalance_permille: Option<u32>,
    /// Reject cycles whose `max_distance_bucket` exceeds this cap.
    pub max_distance_bucket: Option<u32>,
    /// Reject cycles with fewer than this many participants.
    pub min_participants: Option<u32>,
    /// Reject cycles with more than this many participants.
    pub max_participants: Option<u32>,
    /// Require every leg to match this 3-byte ASCII currency code (e.g. `*b"CAD"`).
    pub required_currency: Option<[u8; 3]>,
}

impl CycleFilterPolicy {
    /// Returns `true` iff `suggestion` satisfies every configured bound.
    pub fn allows(&self, suggestion: &CycleSuggestion) -> bool {
        let s = &suggestion.score;
        if let Some(max_imb) = self.max_imbalance_permille {
            if s.imbalance_permille > max_imb {
                return false;
            }
        }
        if let Some(max_dist) = self.max_distance_bucket {
            if s.max_distance_bucket > max_dist {
                return false;
            }
        }
        if let Some(min_p) = self.min_participants {
            if s.participants < min_p {
                return false;
            }
        }
        if let Some(max_p) = self.max_participants {
            if s.participants > max_p {
                return false;
            }
        }
        if let Some(cur) = self.required_currency {
            if suggestion.legs.is_empty()
                || suggestion
                    .legs
                    .iter()
                    .any(|leg| leg.currency.as_bytes() != cur.as_slice())
            {
                return false;
            }
        }
        true
    }
}

/// Filters discovered suggestions according to `policy` while preserving their deterministic order.
pub fn filter_suggestions(
    suggestions: &[CycleSuggestion],
    policy: &CycleFilterPolicy,
) -> Vec<CycleSuggestion> {
    suggestions
        .iter()
        .filter(|s| policy.allows(s))
        .cloned()
        .collect()
}

/// Per-leg explainability record produced by [`explain_cycle`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LegExplanation {
    /// Index of the leg in canonical rotation.
    pub leg_index: usize,
    /// Exact minor-unit value given by this leg.
    pub outgoing_minor: u128,
    /// Exact minor-unit value received from the previous leg in the ring.
    pub incoming_minor: u128,
    /// Relative value gap between incoming and outgoing, in permille rounded **up** (`0..=1000`).
    pub imbalance_permille: u32,
    /// Coarse distance bucket of this leg (`0..=4`).
    pub distance_bucket: u32,
    /// Whole-day age of this leg's want at `now`.
    pub want_age_days: u64,
}

/// Structured, deterministic explanation of a cycle's score and bottlenecks.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CycleExplanation {
    /// Cycle score attached to the explanation.
    pub score: CycleScore,
    /// Per-leg balance, distance, and age breakdown.
    pub legs: Vec<LegExplanation>,
    /// Index of the first leg achieving the maximum `imbalance_permille`.
    pub worst_imbalance_leg_index: usize,
    /// Index of the first leg achieving the maximum `distance_bucket`.
    pub max_distance_leg_index: usize,
    /// Index of the first leg carrying the oldest `want_created_at`.
    pub oldest_want_leg_index: usize,
    /// Exact sum of `outgoing_minor` across all legs in the ring.
    pub total_value_minor: u128,
}

/// Produces a structured explanation for a ring in canonical rotation using exact integer math.
///
/// # Preconditions
/// * `now` is within `0..=MAX_SAFE_INTEGER`.
/// * `legs.len() >= 2` and equals `score.participants`.
/// * Each leg carries valid `value_minor`, `distance_bucket` in `0..=MAX_DISTANCE_BUCKET`, and
///   `want_created_at` in `0..=now`.
/// * `legs` is assumed to already be a validated cycle in canonical rotation; this function does
///   not re-check ring connectivity, distinct parties/items, uniform currency,
///   `receiver_offering_listing_cid`, or equality between `score` and the recomputed `CycleScore`
///   (`*score` is copied verbatim into the returned [`CycleExplanation`]).
pub fn explain_cycle(
    legs: &[MatchEdge],
    score: &CycleScore,
    now: i64,
) -> Result<CycleExplanation, MatchError> {
    if !in_range(now, 0, MAX_SAFE_INTEGER) {
        return Err(MatchError::InvalidNow);
    }
    let n = legs.len();
    if n < 2 {
        return Err(MatchError::InvalidRingLength);
    }
    let n_u32 = u32::try_from(n).map_err(|_| MatchError::InvalidRingLength)?;
    if score.participants != n_u32 {
        return Err(MatchError::InvalidRingLength);
    }

    let mut leg_explanations = Vec::with_capacity(n);
    let mut total_value_minor: u128 = 0;
    let mut worst_imbalance_leg_index = 0usize;
    let mut worst_imbalance = 0u32;
    let mut max_distance_leg_index = 0usize;
    let mut max_distance = 0u32;
    let mut oldest_want_leg_index = 0usize;
    let mut oldest_want_at = i64::MAX;

    for (i, leg) in legs.iter().enumerate() {
        let outgoing_minor = leg.value()?;
        let previous = legs
            .get((i + n - 1) % n)
            .ok_or(MatchError::InvalidRingLength)?;
        let incoming_minor = previous.value()?;
        if !in_range(leg.distance_bucket, 0, MAX_DISTANCE_BUCKET) {
            return Err(MatchError::InvalidDistanceBucket);
        }
        if !in_range(leg.want_created_at, 0, now) {
            return Err(MatchError::InvalidWantTimestamp);
        }
        let max_val = outgoing_minor.max(incoming_minor);
        let diff = outgoing_minor.abs_diff(incoming_minor);
        let numerator = diff
            .checked_mul(1000)
            .and_then(|d| d.checked_add(max_val.saturating_sub(1)))
            .ok_or(MatchError::InvalidEdgeMoney)?;
        let gap = numerator.checked_div(max_val).unwrap_or(0);
        let imbalance_permille = u32::try_from(gap).map_err(|_| MatchError::InvalidEdgeMoney)?;
        let distance_bucket =
            u32::try_from(leg.distance_bucket).map_err(|_| MatchError::InvalidDistanceBucket)?;
        let age_ms = now.saturating_sub(leg.want_created_at).max(0);
        let want_age_days =
            u64::try_from(age_ms / MS_PER_DAY).map_err(|_| MatchError::InvalidWantTimestamp)?;

        total_value_minor = total_value_minor
            .checked_add(outgoing_minor)
            .ok_or(MatchError::InvalidEdgeMoney)?;
        if i == 0 || imbalance_permille > worst_imbalance {
            worst_imbalance = imbalance_permille;
            worst_imbalance_leg_index = i;
        }
        if i == 0 || distance_bucket > max_distance {
            max_distance = distance_bucket;
            max_distance_leg_index = i;
        }
        if i == 0 || leg.want_created_at < oldest_want_at {
            oldest_want_at = leg.want_created_at;
            oldest_want_leg_index = i;
        }

        leg_explanations.push(LegExplanation {
            leg_index: i,
            outgoing_minor,
            incoming_minor,
            imbalance_permille,
            distance_bucket,
            want_age_days,
        });
    }

    Ok(CycleExplanation {
        score: *score,
        legs: leg_explanations,
        worst_imbalance_leg_index,
        max_distance_leg_index,
        oldest_want_leg_index,
        total_value_minor,
    })
}
