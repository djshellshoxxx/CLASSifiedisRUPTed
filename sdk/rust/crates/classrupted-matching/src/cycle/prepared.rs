//! Reusable, validated intermediate representation for bounded cycle discovery with incremental
//! delta updates and cooperative cancellation.
//!
//! [`PreparedGraph`] validates, sorts (UTF-16 code-unit order), and interns nodes, items, and
//! currencies once so repeated queries (including across advancing timestamps) and incremental
//! [`GraphDelta`] updates avoid redundant validation and full re-sorting.

use super::clock::MonotonicClock;
use super::discover::{MatchResult, MatchStats};
use super::edge::{validate_edge, MatchEdge};
use super::error::MatchError;
use super::hash::{input_digest, ring_digest};
use super::limits::{
    estimate_input_bytes, in_range, is_valid_id, MatchLimits, MatchOptions, ResolvedOptions,
    MAX_SAFE_INTEGER,
};
use super::policy::{CycleScore, ProtocolRanking, RankedCycle, RankingPolicy};
use super::search::Truncation;
use super::select::CycleSuggestion;
use crate::local::NeverCancelled;
use alloc::string::String;
use alloc::vec::Vec;
use classrupted_codec::cmp_utf16;
use classrupted_crypto::{Hasher, Sha256Hasher};
use core::cmp::Ordering;
use core::mem::size_of;

/// Cooperative cancellation token for cycle discovery.
///
/// Matches [`crate::local::Cancellation`] and adds implementations for [`NeverCancelled`], `bool`,
/// and any `Fn() -> bool`.
pub trait CycleCancellation {
    /// Returns `true` once the search must stop early.
    fn is_cancelled(&self) -> bool;
}

impl CycleCancellation for NeverCancelled {
    fn is_cancelled(&self) -> bool {
        false
    }
}

impl CycleCancellation for bool {
    fn is_cancelled(&self) -> bool {
        *self
    }
}

impl<F: Fn() -> bool> CycleCancellation for F {
    fn is_cancelled(&self) -> bool {
        self()
    }
}

/// Outcome of a cooperatively cancellable cycle discovery run.
///
/// Kept distinct from [`MatchError`] so cooperative cancellation does not perturb the
/// `MatchError` <-> `error-codes.json` mapping.
#[derive(Clone, Debug, PartialEq)]
#[non_exhaustive]
pub enum CancelableMatchResult {
    /// Enumeration finished (possibly truncated by expansion, time, or candidate budget).
    Completed(MatchResult),
    /// Cooperative cancellation fired before completion.
    Cancelled {
        /// Edge examinations performed before stopping.
        expansions: u32,
        /// Rings closed before stopping (before offer and local-principal filters).
        partial_cycles_found: u32,
    },
}

/// Incremental edge-set delta applied to a [`PreparedGraph`].
///
/// `removed_pairs` holds `(giver_id, receiver_id)` directed pairs to drop (absent pairs are
/// ignored), and `added` holds replacement or new directed edges.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GraphDelta<'a> {
    /// Directed `(giver_id, receiver_id)` pairs to remove before merging `added`.
    pub removed_pairs: &'a [(&'a str, &'a str)],
    /// New or replacement directed edges to validate and merge.
    pub added: &'a [MatchEdge],
}

impl<'a> GraphDelta<'a> {
    /// Constructs a delta removing `removed_pairs` and adding `added`.
    pub const fn new(removed_pairs: &'a [(&'a str, &'a str)], added: &'a [MatchEdge]) -> Self {
        Self {
            removed_pairs,
            added,
        }
    }

    /// Returns `true` when the delta neither removes nor adds any edge.
    pub const fn is_empty(&self) -> bool {
        self.removed_pairs.is_empty() && self.added.is_empty()
    }
}

/// Interned integer identifiers for one validated edge.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct PreparedEdgeIx {
    giver: usize,
    receiver: usize,
    item: usize,
    currency: usize,
}

/// Reusable, sorted, integer-indexed graph prepared once for repeated or incremental cycle
/// discovery queries.
#[derive(Clone, Debug)]
pub struct PreparedGraph {
    edges: Vec<MatchEdge>,
    ix: Vec<PreparedEdgeIx>,
    nodes: Vec<String>,
    item_count: usize,
    currency_count: usize,
    adj_start: Vec<usize>,
    built_now: i64,
    max_want_created_at: i64,
    limits: MatchLimits,
    estimated_memory_bytes: usize,
}

fn edge_pair_cmp(ag: &str, ar: &str, bg: &str, br: &str) -> Ordering {
    cmp_utf16(ag, bg).then_with(|| cmp_utf16(ar, br))
}

fn edge_ids_within(e: &MatchEdge, max_id_units: usize) -> bool {
    is_valid_id(&e.giver_id, max_id_units)
        && is_valid_id(&e.receiver_id, max_id_units)
        && is_valid_id(&e.inventory_item_id, max_id_units)
        && is_valid_id(&e.listing_cid, max_id_units)
        && is_valid_id(&e.want_cid, max_id_units)
}

fn string_heap_bytes(s: &String) -> usize {
    size_of::<String>().saturating_add(s.capacity())
}

fn edge_heap_bytes(e: &MatchEdge) -> usize {
    let offer_bytes = e
        .receiver_offering_listing_cid
        .as_ref()
        .map_or(0, String::capacity);
    size_of::<MatchEdge>()
        .saturating_add(e.giver_id.capacity())
        .saturating_add(e.receiver_id.capacity())
        .saturating_add(e.inventory_item_id.capacity())
        .saturating_add(e.listing_cid.capacity())
        .saturating_add(e.want_cid.capacity())
        .saturating_add(offer_bytes)
        .saturating_add(e.value_minor.capacity())
        .saturating_add(e.currency.capacity())
}

fn compute_estimated_memory_bytes(
    edges: &[MatchEdge],
    ix: &[PreparedEdgeIx],
    nodes: &[String],
    adj_start: &[usize],
) -> usize {
    let mut total = size_of::<PreparedGraph>();
    for e in edges {
        total = total.saturating_add(edge_heap_bytes(e));
    }
    total = total.saturating_add(ix.len().saturating_mul(size_of::<PreparedEdgeIx>()));
    for n in nodes {
        total = total.saturating_add(string_heap_bytes(n));
    }
    total = total.saturating_add(adj_start.len().saturating_mul(size_of::<usize>()));
    total
}

fn collect_sorted_nodes(edges: &[MatchEdge]) -> Vec<String> {
    let mut refs: Vec<&str> = Vec::with_capacity(edges.len().saturating_mul(2));
    for e in edges {
        refs.push(e.giver_id.as_str());
        refs.push(e.receiver_id.as_str());
    }
    refs.sort_by(|a, b| cmp_utf16(a, b));
    refs.dedup();
    refs.into_iter().map(String::from).collect()
}

fn build_from_sorted_edges(
    edges: Vec<MatchEdge>,
    nodes: Vec<String>,
    now: i64,
    limits: MatchLimits,
    max_want_created_at: i64,
) -> Result<PreparedGraph, MatchError> {
    let mut item_names: Vec<&str> = edges.iter().map(|e| e.inventory_item_id.as_str()).collect();
    item_names.sort_unstable();
    item_names.dedup();

    let mut currencies: Vec<&str> = edges.iter().map(|e| e.currency.as_str()).collect();
    currencies.sort_unstable();
    currencies.dedup();

    let node_ix = |s: &str| {
        nodes
            .binary_search_by(|probe| cmp_utf16(probe.as_str(), s))
            .ok()
    };
    let mut ix = Vec::with_capacity(edges.len());
    for e in &edges {
        let giver = node_ix(&e.giver_id).ok_or(MatchError::Internal)?;
        let receiver = node_ix(&e.receiver_id).ok_or(MatchError::Internal)?;
        let item = item_names
            .binary_search(&e.inventory_item_id.as_str())
            .map_err(|_| MatchError::Internal)?;
        let currency = currencies
            .binary_search(&e.currency.as_str())
            .map_err(|_| MatchError::Internal)?;
        ix.push(PreparedEdgeIx {
            giver,
            receiver,
            item,
            currency,
        });
    }

    let mut adj_start = alloc::vec![0usize; nodes.len().saturating_add(1)];
    for e in &ix {
        if let Some(slot) = adj_start.get_mut(e.giver.saturating_add(1)) {
            *slot = slot.saturating_add(1);
        }
    }
    let mut running = 0usize;
    for slot in &mut adj_start {
        running = running.saturating_add(*slot);
        *slot = running;
    }

    let item_count = item_names.len();
    let currency_count = currencies.len();
    let estimated_memory_bytes = compute_estimated_memory_bytes(&edges, &ix, &nodes, &adj_start);
    Ok(PreparedGraph {
        edges,
        ix,
        nodes,
        item_count,
        currency_count,
        adj_start,
        built_now: now,
        max_want_created_at,
        limits,
        estimated_memory_bytes,
    })
}

impl PreparedGraph {
    /// Validates `edges` against `now` and `limits`, sorts canonically by UTF-16
    /// `(giver_id, receiver_id)`, rejects duplicates and oversized graphs, and interns nodes,
    /// items, and currencies.
    pub fn from_edges(
        edges: &[MatchEdge],
        now: i64,
        limits: &MatchLimits,
    ) -> Result<Self, MatchError> {
        let limits = limits.clamped();
        if !in_range(now, 0, MAX_SAFE_INTEGER) {
            return Err(MatchError::InvalidNow);
        }
        if edges.len() > limits.max_input_edges {
            return Err(MatchError::GraphTooLarge);
        }
        if let Some(max_bytes) = limits.max_estimated_bytes {
            if estimate_input_bytes(edges) > max_bytes {
                return Err(MatchError::GraphTooLarge);
            }
        }
        for e in edges {
            validate_edge(e, now, &limits)?;
        }

        let mut sorted: Vec<MatchEdge> = edges.to_vec();
        sorted.sort_by(|a, b| {
            edge_pair_cmp(&a.giver_id, &a.receiver_id, &b.giver_id, &b.receiver_id)
        });

        let nodes = collect_sorted_nodes(&sorted);
        if nodes.len() > limits.max_nodes {
            return Err(MatchError::GraphTooLarge);
        }
        for pair in sorted.windows(2) {
            if let [a, b] = pair {
                if a.giver_id == b.giver_id && a.receiver_id == b.receiver_id {
                    return Err(MatchError::DuplicateDirectedEdge);
                }
            }
        }

        let max_want_created_at = sorted.iter().map(|e| e.want_created_at).max().unwrap_or(0);
        build_from_sorted_edges(sorted, nodes, now, limits, max_want_created_at)
    }

    /// Incrementally removes `removed_pairs` (ignoring absent pairs) and merges `added` into a new
    /// [`PreparedGraph`] in `O(E + A log A + R log R)` without re-validating or re-sorting
    /// untouched edges.
    ///
    /// Enforces `now`, `max_input_edges`, `max_estimated_bytes`, `max_nodes`,
    /// `DuplicateDirectedEdge`, and `want_created_at <= now` across the resulting edge set. If
    /// `limits.max_id_units` is tighter than the limits used to construct `self`, surviving edge id
    /// lengths are re-checked as well.
    pub fn apply_delta(
        &self,
        removed_pairs: &[(&str, &str)],
        added: &[MatchEdge],
        now: i64,
        limits: &MatchLimits,
    ) -> Result<Self, MatchError> {
        let limits = limits.clamped();
        if !in_range(now, 0, MAX_SAFE_INTEGER) {
            return Err(MatchError::InvalidNow);
        }
        if added.len() > limits.max_input_edges {
            return Err(MatchError::GraphTooLarge);
        }
        if let Some(max_bytes) = limits.max_estimated_bytes {
            if estimate_input_bytes(added) > max_bytes {
                return Err(MatchError::GraphTooLarge);
            }
        }
        for e in added {
            validate_edge(e, now, &limits)?;
        }

        let mut removed_sorted: Vec<(&str, &str)> = removed_pairs.to_vec();
        removed_sorted.sort_by(|a, b| edge_pair_cmp(a.0, a.1, b.0, b.1));
        removed_sorted.dedup();

        let mut added_sorted: Vec<&MatchEdge> = added.iter().collect();
        added_sorted.sort_by(|a, b| {
            edge_pair_cmp(&a.giver_id, &a.receiver_id, &b.giver_id, &b.receiver_id)
        });

        let mut has_duplicate = false;
        for pair in added_sorted.windows(2) {
            if let [a, b] = pair {
                if a.giver_id == b.giver_id && a.receiver_id == b.receiver_id {
                    has_duplicate = true;
                    break;
                }
            }
        }

        let now_cap = now.min(MAX_SAFE_INTEGER);
        let check_tighter_ids = limits.max_id_units < self.limits.max_id_units;
        let mut merged: Vec<MatchEdge> = Vec::with_capacity(
            self.edges
                .len()
                .saturating_add(added_sorted.len())
                .min(limits.max_input_edges),
        );
        let mut max_want_created_at = 0_i64;

        let mut ei = 0usize;
        let mut ri = 0usize;
        let mut ai = 0usize;

        let push_edge = |out: &mut Vec<MatchEdge>,
                         edge: &MatchEdge,
                         max_ts: &mut i64|
         -> Result<(), MatchError> {
            if out.len() >= limits.max_input_edges {
                return Err(MatchError::GraphTooLarge);
            }
            if edge.want_created_at > *max_ts {
                *max_ts = edge.want_created_at;
            }
            out.push(edge.clone());
            Ok(())
        };

        loop {
            // Advance existing cursor past removed pairs.
            let next_existing = loop {
                let Some(e) = self.edges.get(ei) else {
                    break None;
                };
                while let Some(&(rg, rr)) = removed_sorted.get(ri) {
                    if edge_pair_cmp(rg, rr, &e.giver_id, &e.receiver_id) == Ordering::Less {
                        ri = ri.saturating_add(1);
                    } else {
                        break;
                    }
                }
                if let Some(&(rg, rr)) = removed_sorted.get(ri) {
                    if edge_pair_cmp(rg, rr, &e.giver_id, &e.receiver_id) == Ordering::Equal {
                        ei = ei.saturating_add(1);
                        continue;
                    }
                }
                break Some(e);
            };

            let next_added = added_sorted.get(ai).copied();
            match (next_existing, next_added) {
                (None, None) => break,
                (Some(e), None) => {
                    if e.want_created_at > now_cap {
                        return Err(MatchError::InvalidWantTimestamp);
                    }
                    if check_tighter_ids && !edge_ids_within(e, limits.max_id_units) {
                        return Err(MatchError::InvalidEdgeIdentity);
                    }
                    push_edge(&mut merged, e, &mut max_want_created_at)?;
                    ei = ei.saturating_add(1);
                }
                (None, Some(a)) => {
                    push_edge(&mut merged, a, &mut max_want_created_at)?;
                    ai = ai.saturating_add(1);
                }
                (Some(e), Some(a)) => {
                    match edge_pair_cmp(&e.giver_id, &e.receiver_id, &a.giver_id, &a.receiver_id) {
                        Ordering::Less => {
                            if e.want_created_at > now_cap {
                                return Err(MatchError::InvalidWantTimestamp);
                            }
                            if check_tighter_ids && !edge_ids_within(e, limits.max_id_units) {
                                return Err(MatchError::InvalidEdgeIdentity);
                            }
                            push_edge(&mut merged, e, &mut max_want_created_at)?;
                            ei = ei.saturating_add(1);
                        }
                        Ordering::Greater => {
                            push_edge(&mut merged, a, &mut max_want_created_at)?;
                            ai = ai.saturating_add(1);
                        }
                        Ordering::Equal => {
                            if e.want_created_at > now_cap {
                                return Err(MatchError::InvalidWantTimestamp);
                            }
                            if check_tighter_ids && !edge_ids_within(e, limits.max_id_units) {
                                return Err(MatchError::InvalidEdgeIdentity);
                            }
                            has_duplicate = true;
                            push_edge(&mut merged, e, &mut max_want_created_at)?;
                            push_edge(&mut merged, a, &mut max_want_created_at)?;
                            ei = ei.saturating_add(1);
                            ai = ai.saturating_add(1);
                        }
                    }
                }
            }
        }

        if let Some(max_bytes) = limits.max_estimated_bytes {
            if estimate_input_bytes(&merged) > max_bytes {
                return Err(MatchError::GraphTooLarge);
            }
        }
        let nodes = collect_sorted_nodes(&merged);
        if nodes.len() > limits.max_nodes {
            return Err(MatchError::GraphTooLarge);
        }
        if has_duplicate {
            return Err(MatchError::DuplicateDirectedEdge);
        }
        build_from_sorted_edges(merged, nodes, now, limits, max_want_created_at)
    }

    /// Runs cycle discovery with the protocol ranking policy, SHA-256, and no cancellation.
    ///
    /// Produces bit-for-bit identical output to [`super::discover_cycles`] on the same edge set,
    /// options, limits, and monotonic clock readings.
    pub fn discover(
        &self,
        options: &MatchOptions<'_>,
        limits: &MatchLimits,
        clock: &mut dyn MonotonicClock,
    ) -> Result<MatchResult, MatchError> {
        match self.discover_with_cancellation(
            options,
            limits,
            clock,
            &Sha256Hasher,
            &ProtocolRanking,
            &NeverCancelled,
        )? {
            CancelableMatchResult::Completed(res) => Ok(res),
            CancelableMatchResult::Cancelled { .. } => Err(MatchError::Internal),
        }
    }

    /// Runs cycle discovery with injected hasher, ranking policy, and cooperative cancellation.
    ///
    /// Validates `max_want_created_at <= options.now` in `O(1)` so a single [`PreparedGraph`] can
    /// be queried safely across advancing timestamps.
    pub fn discover_with_cancellation(
        &self,
        options: &MatchOptions<'_>,
        limits: &MatchLimits,
        clock: &mut dyn MonotonicClock,
        hasher: &dyn Hasher,
        ranking: &dyn RankingPolicy,
        cancel: &dyn CycleCancellation,
    ) -> Result<CancelableMatchResult, MatchError> {
        let limits = limits.clamped();
        let resolved: ResolvedOptions<'_> = options.resolve(&limits)?;
        if self.edges.len() > limits.max_input_edges || self.nodes.len() > limits.max_nodes {
            return Err(MatchError::GraphTooLarge);
        }
        if let Some(max_bytes) = limits.max_estimated_bytes {
            if estimate_input_bytes(&self.edges) > max_bytes {
                return Err(MatchError::GraphTooLarge);
            }
        }
        if limits.max_id_units < self.limits.max_id_units {
            for e in &self.edges {
                if !edge_ids_within(e, limits.max_id_units) {
                    return Err(MatchError::InvalidEdgeIdentity);
                }
            }
        }
        if self.max_want_created_at > resolved.now.min(MAX_SAFE_INTEGER) {
            return Err(MatchError::InvalidWantTimestamp);
        }
        if cancel.is_cancelled() {
            return Ok(CancelableMatchResult::Cancelled {
                expansions: 0,
                partial_cycles_found: 0,
            });
        }

        let edge_refs: Vec<&MatchEdge> = self.edges.iter().collect();
        let input_hash = input_digest(hasher, &edge_refs, &resolved)?;
        let local_node = resolved.local_principal.and_then(|p| {
            self.nodes
                .binary_search_by(|probe| cmp_utf16(probe.as_str(), p))
                .ok()
        });
        let params = PreparedSearchParams {
            now: resolved.now,
            lmax: usize::try_from(resolved.lmax).map_err(|_| MatchError::InvalidLmax)?,
            expansion_budget: resolved.expansion_budget,
            time_budget_ms: resolved.time_budget_ms as f64,
            max_candidates: limits.max_retained_candidates,
            has_local_principal: resolved.local_principal.is_some(),
            local_node,
            ranking,
        };
        let outcome = enumerate_prepared(self, &params, clock, cancel)?;
        if outcome.cancelled {
            return Ok(CancelableMatchResult::Cancelled {
                expansions: to_u32(outcome.expansions),
                partial_cycles_found: to_u32(outcome.cycles_found),
            });
        }
        if cancel.is_cancelled() {
            return Ok(CancelableMatchResult::Cancelled {
                expansions: to_u32(outcome.expansions),
                partial_cycles_found: to_u32(outcome.cycles_found),
            });
        }

        let mut keyed = Vec::with_capacity(outcome.candidates.len());
        for candidate in outcome.candidates {
            let key = {
                let legs = candidate
                    .legs
                    .iter()
                    .map(|&i| self.edges.get(i).ok_or(MatchError::Internal))
                    .collect::<Result<Vec<_>, _>>()?;
                ring_digest(hasher, legs)?
            };
            keyed.push(PreparedKeyed {
                legs: candidate.legs,
                score: candidate.score,
                cycle_key: key,
            });
        }
        if cancel.is_cancelled() {
            return Ok(CancelableMatchResult::Cancelled {
                expansions: to_u32(outcome.expansions),
                partial_cycles_found: to_u32(outcome.cycles_found),
            });
        }

        let max_suggestions = usize::try_from(resolved.max_suggestions)
            .map_err(|_| MatchError::InvalidSuggestionLimit)?;
        let suggestions = select_prepared(self, keyed, ranking, max_suggestions)?;
        Ok(CancelableMatchResult::Completed(MatchResult {
            suggestions,
            input_hash,
            stats: MatchStats {
                nodes: u32::try_from(self.nodes.len()).unwrap_or(u32::MAX),
                edges: u32::try_from(self.edges.len()).unwrap_or(u32::MAX),
                expansions: to_u32(outcome.expansions),
                duration_ms: outcome.duration_ms,
                cycles_found: to_u32(outcome.cycles_found),
                truncated: outcome.truncated,
            },
        }))
    }

    /// Number of distinct parties (givers and receivers).
    pub fn node_count(&self) -> usize {
        self.nodes.len()
    }

    /// Number of directed edges.
    pub fn edge_count(&self) -> usize {
        self.edges.len()
    }

    /// Number of distinct interned inventory items.
    pub fn item_count(&self) -> usize {
        self.item_count
    }

    /// Number of distinct interned currencies.
    pub fn currency_count(&self) -> usize {
        self.currency_count
    }

    /// Timestamp supplied when this graph snapshot was constructed or last updated via delta.
    pub fn built_now(&self) -> i64 {
        self.built_now
    }

    /// Maximum `want_created_at` across all edges (`0` if empty).
    pub fn max_want_created_at(&self) -> i64 {
        self.max_want_created_at
    }

    /// Estimated heap memory footprint in bytes (conservative, saturating arithmetic).
    pub fn estimated_memory_bytes(&self) -> usize {
        self.estimated_memory_bytes
    }

    /// Validated edges in canonical UTF-16 `(giver_id, receiver_id)` order.
    pub fn edges(&self) -> &[MatchEdge] {
        &self.edges
    }

    fn outgoing(&self, node: usize) -> core::ops::Range<usize> {
        let lo = self.adj_start.get(node).copied().unwrap_or(0);
        let hi = self
            .adj_start
            .get(node.saturating_add(1))
            .copied()
            .unwrap_or(lo);
        lo..hi
    }
}

fn to_u32(n: i64) -> u32 {
    u32::try_from(n).unwrap_or(u32::MAX)
}

fn is_set(flags: &[bool], i: usize) -> bool {
    flags.get(i).copied().unwrap_or(false)
}

fn set(flags: &mut [bool], i: usize, value: bool) {
    if let Some(slot) = flags.get_mut(i) {
        *slot = value;
    }
}

struct PreparedCandidate {
    legs: Vec<usize>,
    score: CycleScore,
}

struct PreparedSearchParams<'a> {
    now: i64,
    lmax: usize,
    expansion_budget: i64,
    time_budget_ms: f64,
    max_candidates: usize,
    has_local_principal: bool,
    local_node: Option<usize>,
    ranking: &'a dyn RankingPolicy,
}

struct PreparedSearchOutcome {
    candidates: Vec<PreparedCandidate>,
    expansions: i64,
    cycles_found: i64,
    truncated: Truncation,
    cancelled: bool,
    duration_ms: f64,
}

struct PreparedSearch<'g, 'p, 'c, 'x> {
    graph: &'g PreparedGraph,
    params: &'p PreparedSearchParams<'p>,
    clock: &'c mut dyn MonotonicClock,
    cancel: &'x dyn CycleCancellation,
    start_time: f64,
    expansions: i64,
    cycles_found: i64,
    truncated: Truncation,
    cancelled: bool,
    candidates: Vec<PreparedCandidate>,
    start: usize,
    seen: Vec<bool>,
    items: Vec<bool>,
    path: Vec<usize>,
}

impl PreparedSearch<'_, '_, '_, '_> {
    fn stopped(&mut self) -> bool {
        if self.cancelled || self.truncated != Truncation::None {
            return true;
        }
        if self.cancel.is_cancelled() {
            self.cancelled = true;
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
            self.expansions = self.expansions.saturating_add(1);
            let ix = *graph.ix.get(ei).ok_or(MatchError::Internal)?;
            if ix.receiver < self.start || is_set(&self.items, ix.item) {
                continue;
            }
            if let Some(&first) = self.path.first() {
                let anchor_ix = *graph.ix.get(first).ok_or(MatchError::Internal)?;
                if ix.currency != anchor_ix.currency {
                    continue;
                }
            }
            if ix.receiver == self.start {
                if self.path.is_empty() {
                    continue;
                }
                let mut ring: Vec<usize> = Vec::with_capacity(self.path.len().saturating_add(1));
                ring.extend_from_slice(&self.path);
                ring.push(ei);
                self.cycles_found = self.cycles_found.saturating_add(1);
                if self.offer_mismatch(&ring)? {
                    continue;
                }
                if self.params.has_local_principal {
                    let present = self
                        .params
                        .local_node
                        .is_some_and(|n| is_set(&self.seen, n));
                    if !present {
                        continue;
                    }
                }
                if self.candidates.len() >= self.params.max_candidates {
                    self.truncated = Truncation::Results;
                    return Ok(());
                }
                let legs: Vec<&_> = ring
                    .iter()
                    .map(|&i| graph.edges.get(i).ok_or(MatchError::Internal))
                    .collect::<Result<_, _>>()?;
                let score = self.params.ranking.score(&legs, self.params.now)?;
                self.candidates
                    .push(PreparedCandidate { legs: ring, score });
                if self.candidates.len() >= self.params.max_candidates {
                    self.truncated = Truncation::Results;
                    return Ok(());
                }
            } else if self.path.len().saturating_add(1) < self.params.lmax
                && !is_set(&self.seen, ix.receiver)
            {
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

    fn offer_mismatch(&self, ring: &[usize]) -> Result<bool, MatchError> {
        let n = ring.len();
        for (i, &ei) in ring.iter().enumerate() {
            let leg = self.graph.edges.get(ei).ok_or(MatchError::Internal)?;
            let next_ix = ring
                .get(i.saturating_add(1) % n)
                .ok_or(MatchError::Internal)?;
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

fn enumerate_prepared(
    graph: &PreparedGraph,
    params: &PreparedSearchParams<'_>,
    clock: &mut dyn MonotonicClock,
    cancel: &dyn CycleCancellation,
) -> Result<PreparedSearchOutcome, MatchError> {
    let start_time = clock.now_ms();
    if !start_time.is_finite() {
        return Err(MatchError::InvalidMonotonicClock);
    }
    let mut search = PreparedSearch {
        graph,
        params,
        clock,
        cancel,
        start_time,
        expansions: 0,
        cycles_found: 0,
        truncated: Truncation::None,
        cancelled: false,
        candidates: Vec::new(),
        start: 0,
        seen: alloc::vec![false; graph.nodes.len()],
        items: alloc::vec![false; graph.item_count],
        path: Vec::with_capacity(params.lmax.min(graph.nodes.len())),
    };
    for start in 0..graph.nodes.len() {
        if search.stopped() {
            break;
        }
        search.start = start;
        set(&mut search.seen, start, true);
        search.visit(start)?;
        set(&mut search.seen, start, false);
    }
    let raw = search.clock.now_ms() - start_time;
    let duration_ms = if raw.is_nan() { raw } else { raw.max(0.0) };
    Ok(PreparedSearchOutcome {
        candidates: search.candidates,
        expansions: search.expansions,
        cycles_found: search.cycles_found,
        truncated: search.truncated,
        cancelled: search.cancelled,
        duration_ms,
    })
}

struct PreparedKeyed {
    legs: Vec<usize>,
    score: CycleScore,
    cycle_key: String,
}

fn select_prepared(
    graph: &PreparedGraph,
    mut ranked: Vec<PreparedKeyed>,
    ranking: &dyn RankingPolicy,
    max_suggestions: usize,
) -> Result<Vec<CycleSuggestion>, MatchError> {
    ranked.sort_by(|a, b| {
        ranking.compare(
            &RankedCycle {
                score: &a.score,
                cycle_key: &a.cycle_key,
            },
            &RankedCycle {
                score: &b.score,
                cycle_key: &b.cycle_key,
            },
        )
    });
    let mut used_parties = alloc::vec![false; graph.nodes.len()];
    let mut used_items = alloc::vec![false; graph.item_count];
    let mut selected: Vec<CycleSuggestion> = Vec::new();
    for candidate in ranked {
        let mut conflicts = false;
        for &ei in &candidate.legs {
            let ix = graph.ix.get(ei).ok_or(MatchError::Internal)?;
            if is_set(&used_parties, ix.giver) || is_set(&used_items, ix.item) {
                conflicts = true;
                break;
            }
        }
        if conflicts {
            continue;
        }
        let mut legs = Vec::with_capacity(candidate.legs.len());
        for &ei in &candidate.legs {
            let ix = graph.ix.get(ei).ok_or(MatchError::Internal)?;
            set(&mut used_parties, ix.giver, true);
            set(&mut used_items, ix.item, true);
            legs.push(graph.edges.get(ei).ok_or(MatchError::Internal)?.clone());
        }
        selected.push(CycleSuggestion {
            cycle_key: candidate.cycle_key,
            legs,
            score: candidate.score,
        });
        if selected.len() == max_suggestions {
            break;
        }
    }
    Ok(selected)
}

#[cfg(test)]
mod tests {
    use super::PreparedGraph;

    const _: () = {
        fn assert_send_sync<T: Send + Sync>() {}
        fn check() {
            assert_send_sync::<PreparedGraph>();
        }
        let _ = check;
    };
}
