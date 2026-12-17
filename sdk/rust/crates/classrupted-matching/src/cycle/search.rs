//! Bounded exhaustive enumeration of elementary directed cycles (execution only; no policy).
//!
//! Faithful to `discoverCycles` (`index.ts` L124-164), including its budget accounting and clock-call
//! protocol. Each elementary cycle of length `<= lmax` is found at most once, from its smallest party
//! (so the ring is already in canonical rotation). There is **no pruning** (no SCC decomposition, no
//! reverse-reachability, no Johnson blocking), unlike the module specification's prose; the code is
//! normative for the budget semantics.

use super::clock::MonotonicClock;
use super::error::MatchError;
use super::graph::Graph;
use super::policy::{CycleScore, RankingPolicy};
use alloc::vec::Vec;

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

/// A retained ring: edge indices in canonical rotation plus its score.
#[derive(Clone, Debug)]
pub(crate) struct Candidate {
    pub(crate) legs: Vec<usize>,
    pub(crate) score: CycleScore,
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

/// Parameters of one search, already validated.
pub(crate) struct SearchParams<'a> {
    pub(crate) now: i64,
    pub(crate) lmax: usize,
    pub(crate) expansion_budget: i64,
    pub(crate) time_budget_ms: f64,
    pub(crate) max_candidates: usize,
    pub(crate) has_local_principal: bool,
    pub(crate) ranking: &'a dyn RankingPolicy,
}

fn is_set(flags: &[bool], i: usize) -> bool {
    flags.get(i).copied().unwrap_or(false)
}

fn set(flags: &mut [bool], i: usize, value: bool) {
    if let Some(slot) = flags.get_mut(i) {
        *slot = value;
    }
}

struct Search<'g, 'p, 'c> {
    graph: &'g Graph,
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
    path: Vec<usize>,
}

impl Search<'_, '_, '_> {
    /// TS `stopped()` (L130-135): a clock call per invocation while still running; time is checked
    /// before expansions.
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
            let edge = graph.edges.get(ei).ok_or(MatchError::Internal)?;
            if ix.receiver < self.start || is_set(&self.items, ix.item) {
                continue;
            }
            if let Some(&first) = self.path.first() {
                let anchor = graph.edges.get(first).ok_or(MatchError::Internal)?;
                if edge.currency != anchor.currency {
                    continue;
                }
            }
            if ix.receiver == self.start {
                if self.path.is_empty() {
                    continue;
                }
                let mut ring: Vec<usize> = Vec::with_capacity(self.path.len() + 1);
                ring.extend_from_slice(&self.path);
                ring.push(ei);
                self.cycles_found += 1;
                if self.offer_mismatch(&ring)? {
                    continue;
                }
                if self.params.has_local_principal {
                    let present = graph.local_node.is_some_and(|n| is_set(&self.seen, n));
                    if !present {
                        continue;
                    }
                }
                let legs: Vec<&_> = ring
                    .iter()
                    .map(|&i| graph.edges.get(i).ok_or(MatchError::Internal))
                    .collect::<Result<_, _>>()?;
                let score = self.params.ranking.score(&legs, self.params.now)?;
                self.candidates.push(Candidate { legs: ring, score });
                // Bounds retained candidates and the hashing that follows, not just the final output.
                if self.candidates.len() >= self.params.max_candidates {
                    self.truncated = Truncation::Results;
                    return Ok(());
                }
            } else if self.path.len() + 1 < self.params.lmax && !is_set(&self.seen, ix.receiver) {
                set(&mut self.seen, ix.receiver, true);
                set(&mut self.items, ix.item, true);
                self.path.push(ei);
                let result = self.visit(ix.receiver);
                self.path.pop();
                set(&mut self.items, ix.item, false);
                set(&mut self.seen, ix.receiver, false);
                result?;
            }
        }
        Ok(())
    }

    /// `ring.some((leg, i) => leg.receiverOfferingListingCid !== undefined && leg.receiverOfferingListingCid !== ring[(i+1) % n].listingCid)`.
    fn offer_mismatch(&self, ring: &[usize]) -> Result<bool, MatchError> {
        let n = ring.len();
        for (i, &ei) in ring.iter().enumerate() {
            let leg = self.graph.edges.get(ei).ok_or(MatchError::Internal)?;
            let next_ix = ring.get((i + 1) % n).ok_or(MatchError::Internal)?;
            let next = self.graph.edges.get(*next_ix).ok_or(MatchError::Internal)?;
            if let Some(offer) = &leg.receiver_offering_listing_cid {
                if *offer != next.listing_cid {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }
}

/// Runs the enumeration. Clock protocol: one reading at the start (must be finite), one per
/// `stopped()` call while untruncated (once per start node and once per edge examined), one at the end.
pub(crate) fn enumerate(
    graph: &Graph,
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
        // a path holds distinct parties, so it never outgrows the graph (and `lmax` is not trusted)
        path: Vec::with_capacity(params.lmax.min(graph.node_count)),
    };
    for start in 0..graph.node_count {
        if search.stopped() {
            break;
        }
        search.start = start;
        // The depth-first walk restores `seen`, `items` and `path` as it unwinds.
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
