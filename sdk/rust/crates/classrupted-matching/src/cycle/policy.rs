//! Scoring and ranking policy, separate from the search and the selection.
//!
//! The protocol policy ([`ProtocolRanking`]) is the one hard-coded in the reference engine
//! (`index.ts` L86-97 for the score, L168 for the order). It is a trait so that the policy can be
//! tested and reasoned about on its own; conformant implementations use [`ProtocolRanking`].

use super::edge::MatchEdge;
use super::error::MatchError;
use super::graph::EdgeIx;
use core::cmp::Ordering;

/// Quality summary of one ring.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CycleScore {
    /// Number of parties (= legs).
    pub participants: u32,
    /// Worst relative value gap between adjacent legs, in permille, rounded **up** (`0..=1000`).
    pub imbalance_permille: u32,
    /// Largest `distance_bucket` over the legs (`0..=4`).
    pub max_distance_bucket: u32,
    /// Age in whole days of the oldest want: `floor((now - min want_created_at) / 86_400_000)`.
    pub oldest_want_age_days: u64,
}

/// What the comparison sees of one candidate ring.
#[derive(Clone, Copy, Debug)]
pub struct RankedCycle<'a> {
    /// The ring's score.
    pub score: &'a CycleScore,
    /// The ring's cycle key (base64url, 43 ASCII characters).
    pub cycle_key: &'a str,
}

/// A scoring and ranking policy.
pub trait RankingPolicy {
    /// Scores a ring. `legs` are in canonical rotation. `now` is the validated current time.
    fn score(&self, legs: &[&MatchEdge], now: i64) -> Result<CycleScore, MatchError>;

    /// Total order over candidates; `Less` ranks first. Must be a strict total order when cycle keys
    /// are unique (they are: a cycle key identifies its ring).
    fn compare(&self, a: &RankedCycle<'_>, b: &RankedCycle<'_>) -> Ordering;
}

/// The protocol policy.
///
/// Order, first difference wins: more participants first; lower `ceil(imbalance_permille / 10)`
/// (a 10-permille quantum, so 0 -> 0 and 1..=10 -> 1); lower `max_distance_bucket`; older want first;
/// cycle key ascending (string order of the base64url text, `'-' < digits < 'A'..'Z' < '_' < 'a'..'z'`,
/// which is **not** the order of the raw digest bytes).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ProtocolRanking;

const MS_PER_DAY: i64 = 86_400_000;

/// Computes [`ProtocolRanking::score`] directly from pre-parsed [`EdgeIx`] metadata.
pub(crate) fn score_protocol_ix(legs: &[EdgeIx], now: i64) -> Result<CycleScore, MatchError> {
    let n = legs.len();
    let mut incoming = legs
        .last()
        .ok_or(MatchError::InvalidRingLength)?
        .value_minor;
    let mut imbalance: u128 = 0;
    let mut max_distance: u8 = 0;
    let mut oldest = i64::MAX;
    for leg in legs {
        let outgoing = leg.value_minor;
        let max = outgoing.max(incoming);
        let difference = outgoing.abs_diff(incoming);
        // ceil(difference * 1000 / max), 0 when max == 0 (then difference == 0 too). difference < 10^30,
        // so the numerator fits in u128.
        let numerator = difference
            .checked_mul(1000)
            .and_then(|d| d.checked_add(max.saturating_sub(1)))
            .ok_or(MatchError::InvalidEdgeMoney)?;
        let gap = numerator.checked_div(max).unwrap_or(0);
        imbalance = imbalance.max(gap);
        max_distance = max_distance.max(leg.distance_bucket);
        oldest = oldest.min(leg.want_created_at);
        incoming = outgoing;
    }
    let age_ms = now.saturating_sub(oldest).max(0);
    Ok(CycleScore {
        participants: u32::try_from(n).map_err(|_| MatchError::InvalidRingLength)?,
        imbalance_permille: u32::try_from(imbalance).map_err(|_| MatchError::InvalidEdgeMoney)?,
        max_distance_bucket: u32::from(max_distance),
        oldest_want_age_days: u64::try_from(age_ms / MS_PER_DAY)
            .map_err(|_| MatchError::InvalidWantTimestamp)?,
    })
}

impl RankingPolicy for ProtocolRanking {
    fn score(&self, legs: &[&MatchEdge], now: i64) -> Result<CycleScore, MatchError> {
        let n = legs.len();
        let mut imbalance: u128 = 0;
        let mut max_distance: i64 = 0;
        let mut oldest = i64::MAX;
        for (i, leg) in legs.iter().enumerate() {
            let outgoing = leg.value()?;
            // legs[(i + n - 1) % n]; `n >= 2` for every ring.
            let previous = legs
                .get((i + n - 1) % n)
                .ok_or(MatchError::InvalidRingLength)?;
            let incoming = previous.value()?;
            let max = outgoing.max(incoming);
            let difference = outgoing.abs_diff(incoming);
            // ceil(difference * 1000 / max), 0 when max == 0 (then difference == 0 too). difference < 10^30,
            // so the numerator fits in u128.
            let numerator = difference
                .checked_mul(1000)
                .and_then(|d| d.checked_add(max.saturating_sub(1)))
                .ok_or(MatchError::InvalidEdgeMoney)?;
            let gap = numerator.checked_div(max).unwrap_or(0);
            imbalance = imbalance.max(gap);
            max_distance = max_distance.max(leg.distance_bucket);
            oldest = oldest.min(leg.want_created_at);
        }
        let age_ms = now.saturating_sub(oldest).max(0);
        Ok(CycleScore {
            participants: u32::try_from(n).map_err(|_| MatchError::InvalidRingLength)?,
            imbalance_permille: u32::try_from(imbalance)
                .map_err(|_| MatchError::InvalidEdgeMoney)?,
            max_distance_bucket: u32::try_from(max_distance)
                .map_err(|_| MatchError::InvalidDistanceBucket)?,
            oldest_want_age_days: u64::try_from(age_ms / MS_PER_DAY)
                .map_err(|_| MatchError::InvalidWantTimestamp)?,
        })
    }

    fn compare(&self, a: &RankedCycle<'_>, b: &RankedCycle<'_>) -> Ordering {
        let quantum = |s: &CycleScore| s.imbalance_permille.div_ceil(10);
        b.score
            .participants
            .cmp(&a.score.participants)
            .then_with(|| quantum(a.score).cmp(&quantum(b.score)))
            .then_with(|| {
                a.score
                    .max_distance_bucket
                    .cmp(&b.score.max_distance_bucket)
            })
            .then_with(|| {
                b.score
                    .oldest_want_age_days
                    .cmp(&a.score.oldest_want_age_days)
            })
            .then_with(|| a.cycle_key.cmp(b.cycle_key))
    }
}
