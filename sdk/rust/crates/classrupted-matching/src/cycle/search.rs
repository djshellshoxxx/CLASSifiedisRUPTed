//! Bounded exhaustive enumeration of elementary directed cycles (execution only; no policy).
//!
//! Faithful to `discoverCycles` (`index.ts` L124-164), including its budget accounting and clock-call
//! protocol. Each elementary cycle of length `<= lmax` is found at most once, from its smallest party
//! (so the ring is already in canonical rotation). There is **no pruning** (no SCC decomposition, no
//! reverse-reachability, no Johnson blocking), unlike the module specification's prose; the code is
//! normative for the budget semantics.

use super::clock::MonotonicClock;
use super::error::MatchError;
use super::graph::{EdgeIx, Graph, OFFER_NONE};
use super::limits::MAX_LMAX;
use super::policy::{score_protocol_ix, CycleScore, RankingPolicy};
use alloc::vec::Vec;

const MAX_RING_LEN: usize = MAX_LMAX as usize;

/// Why the search stopped early. First cause wins.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum Truncation {
    /// The enumeration ran to completion (see the false-truncation quirk in the README).
    None,
    /// `expansion_budget` edge examinations were used.
    Expansions,
    /// The injected clock exceeded `time_budget_ms`.
    Time,
    /// `max_retained_candidates` rings were retained.
    Results,
}

impl Truncation {
    /// The wire string: `none`, `expansions`, `time`, `results`.
    pub const fn as_str(self) -> &'static str {
        match self {
            Truncation::None => "none",
            Truncation::Expansions => "expansions",
            Truncation::Time => "time",
            Truncation::Results => "results",
        }
    }
}

/// A retained ring: stack-stored edge indices in canonical rotation plus its score.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Candidate {
    pub(crate) legs: [u32; MAX_RING_LEN],
    pub(crate) len: u8,
    pub(crate) score: CycleScore,
}

impl Candidate {
    pub(crate) fn legs(&self) -> &[u32] {
        self.legs.get(..usize::from(self.len)).unwrap_or(&[])
    }
}

/// Result of the enumeration stage.
#[derive(Debug)]
pub(crate) struct SearchOutcome {
    pub(crate) candidates: Vec<Candidate>,
    pub(crate) expansions: i64,
    pub(crate) cycles_found: i64,
    pub(crate) truncated: Truncation,
    pub(crate) duration_ms: f64,
}

/// Selects between the pre-parsed `ProtocolRanking` fast path and a caller-injected policy.
#[derive(Clone, Copy)]
pub(crate) enum Scorer<'a> {
    Protocol,
    Custom(&'a dyn RankingPolicy),
}

/// Parameters of one search, already validated.
pub(crate) struct SearchParams<'a> {
    pub(crate) now: i64,
    pub(crate) lmax: usize,
    pub(crate) expansion_budget: i64,
    pub(crate) time_budget_ms: f64,
    pub(crate) max_candidates: usize,
    pub(crate) has_local_principal: bool,
    pub(crate) scorer: Scorer<'a>,
}

#[inline]
fn is_set(flags: &[bool], i: usize) -> bool {
    flags.get(i).copied().unwrap_or(false)
}

#[inline]
fn set(flags: &mut [bool], i: usize, value: bool) {
    if let Some(slot) = flags.get_mut(i) {
        *slot = value;
    }
}

struct Search<'g, 'p, 'c> {
    graph: &'g Graph<'g>,
    params: &'p SearchParams<'p>,
    clock: &'c mut dyn MonotonicClock,
    start_time: f64,
    expansions: i64,
    cycles_found: i64,
    truncated: Truncation,
    candidates: Vec<Candidate>,
    // per start node
    start: usize,
    seen: Vec<bool>,
    items: Vec<bool>,
    path: [u32; MAX_RING_LEN],
    path_len: usize,
    anchor_currency: Option<[u8; 3]>,
}

impl Search<'_, '_, '_> {
    /// TS `stopped()` (L130-135): a clock call per invocation while still running; time is checked
    /// before expansions.
    #[inline]
    fn stopped(&mut self) -> bool {
        if self.truncated != Truncation::None {
            return true;
        }
        if self.clock.now_ms() - self.start_time >= self.params.time_budget_ms {
            self.truncated = Truncation::Time;
            return true;
        }
        if self.expansions >= self.params.expansion_budget {
            self.truncated = Truncation::Expansions;
            return true;
        }
        false
    }

    fn visit(&mut self, node: usize) -> Result<(), MatchError> {
        let graph = self.graph;
        for ei in graph.outgoing(node) {
            if self.stopped() {
                return Ok(());
            }
            self.expansions += 1;
            let ix = *graph.ix.get(ei).ok_or(MatchError::Internal)?;
            let receiver = ix.receiver as usize;
            let item = ix.item as usize;
            if receiver < self.start || is_set(&self.items, item) {
                continue;
            }
            if let Some(anchor_currency) = self.anchor_currency {
                if ix.currency != anchor_currency {
                    continue;
                }
            }
            if receiver == self.start {
                if self.path_len == 0 {
                    continue;
                }
                self.cycles_found += 1;
                if self.offer_mismatch_path(ix)? {
                    continue;
                }
                if self.params.has_local_principal
                    && !graph.local_node.is_some_and(|n| is_set(&self.seen, n))
                {
                    continue;
                }
                // Check before pushing so `max_candidates == 0` retains zero candidates.
                if self.candidates.len() >= self.params.max_candidates {
                    self.truncated = Truncation::Results;
                    return Ok(());
                }
                let ring_len = self.path_len + 1;
                let mut ring = self.path;
                if let Some(slot) = ring.get_mut(self.path_len) {
                    *slot = u32::try_from(ei).map_err(|_| MatchError::Internal)?;
                } else {
                    return Err(MatchError::InvalidRingLength);
                }
                let score = match self.params.scorer {
                    Scorer::Protocol => {
                        let mut ix_buf = [ix; MAX_RING_LEN];
                        for (slot, &re) in ix_buf.iter_mut().zip(ring.iter().take(ring_len)) {
                            *slot = *graph.ix.get(re as usize).ok_or(MatchError::Internal)?;
                        }
                        score_protocol_ix(
                            ix_buf
                                .get(..ring_len)
                                .ok_or(MatchError::InvalidRingLength)?,
                            self.params.now,
                        )?
                    }
                    Scorer::Custom(policy) => {
                        let first_edge = graph.edges.get(ei).ok_or(MatchError::Internal)?;
                        let mut edge_buf = [*first_edge; MAX_RING_LEN];
                        for (slot, &re) in edge_buf.iter_mut().zip(ring.iter().take(ring_len)) {
                            *slot = graph.edges.get(re as usize).ok_or(MatchError::Internal)?;
                        }
                        policy.score(
                            edge_buf
                                .get(..ring_len)
                                .ok_or(MatchError::InvalidRingLength)?,
                            self.params.now,
                        )?
                    }
                };
                self.candidates.push(Candidate {
                    legs: ring,
                    len: u8::try_from(ring_len).map_err(|_| MatchError::InvalidRingLength)?,
                    score,
                });
                // Bounds retained candidates and the hashing that follows, not just the final output.
                if self.candidates.len() >= self.params.max_candidates {
                    self.truncated = Truncation::Results;
                    return Ok(());
                }
            } else if self.path_len + 1 < self.params.lmax && !is_set(&self.seen, receiver) {
                let was_empty = self.path_len == 0;
                if was_empty {
                    self.anchor_currency = Some(ix.currency);
                }
                let slot = self
                    .path
                    .get_mut(self.path_len)
                    .ok_or(MatchError::Internal)?;
                *slot = u32::try_from(ei).map_err(|_| MatchError::Internal)?;
                self.path_len += 1;
                set(&mut self.seen, receiver, true);
                set(&mut self.items, item, true);
                let result = self.visit(receiver);
                set(&mut self.items, item, false);
                set(&mut self.seen, receiver, false);
                self.path_len -= 1;
                if was_empty {
                    self.anchor_currency = None;
                }
                result?;
            }
        }
        Ok(())
    }

    /// `ring.some((leg, i) => leg.receiverOfferingListingCid !== undefined && leg.receiverOfferingListingCid !== ring[(i+1) % n].listingCid)`
    /// checked directly over `self.path[..self.path_len]` followed by `closing_ix` using interned u32 ids.
    fn offer_mismatch_path(&self, closing_ix: EdgeIx) -> Result<bool, MatchError> {
        let first_ei = *self.path.first().ok_or(MatchError::Internal)?;
        let first_ix = *self
            .graph
            .ix
            .get(first_ei as usize)
            .ok_or(MatchError::Internal)?;
        let mut prev_ix = first_ix;
        for &ei in self.path.get(1..self.path_len).unwrap_or(&[]) {
            let cur_ix = *self.graph.ix.get(ei as usize).ok_or(MatchError::Internal)?;
            if prev_ix.offer_cid_id != OFFER_NONE && prev_ix.offer_cid_id != cur_ix.listing_cid_id {
                return Ok(true);
            }
            prev_ix = cur_ix;
        }
        if prev_ix.offer_cid_id != OFFER_NONE && prev_ix.offer_cid_id != closing_ix.listing_cid_id {
            return Ok(true);
        }
        Ok(closing_ix.offer_cid_id != OFFER_NONE
            && closing_ix.offer_cid_id != first_ix.listing_cid_id)
    }
}

/// Runs the enumeration. Clock protocol: one reading at the start (must be finite), one per
/// `stopped()` call while untruncated (once per start node and once per edge examined), one at the end.
pub(crate) fn enumerate(
    graph: &Graph<'_>,
    params: &SearchParams<'_>,
    clock: &mut dyn MonotonicClock,
) -> Result<SearchOutcome, MatchError> {
    let start_time = clock.now_ms();
    if !start_time.is_finite() {
        return Err(MatchError::InvalidMonotonicClock);
    }
    let mut search = Search {
        graph,
        params,
        clock,
        start_time,
        expansions: 0,
        cycles_found: 0,
        truncated: Truncation::None,
        candidates: Vec::new(),
        start: 0,
        seen: alloc::vec![false; graph.node_count],
        items: alloc::vec![false; graph.item_count],
        path: [0u32; MAX_RING_LEN],
        path_len: 0,
        anchor_currency: None,
    };
    for start in 0..graph.node_count {
        if search.stopped() {
            break;
        }
        search.start = start;
        // The depth-first walk restores `seen`, `items`, `path_len`, and `anchor_currency` as it unwinds.
        set(&mut search.seen, start, true);
        search.visit(start)?;
        set(&mut search.seen, start, false);
    }
    let raw = search.clock.now_ms() - start_time;
    // Math.max(0, x): NaN stays NaN.
    let duration_ms = if raw.is_nan() { raw } else { raw.max(0.0) };
    Ok(SearchOutcome {
        candidates: search.candidates,
        expansions: search.expansions,
        cycles_found: search.cycles_found,
        truncated: search.truncated,
        duration_ms,
    })
}
