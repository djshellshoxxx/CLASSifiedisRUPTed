//! Orchestration: validate, build the graph, hash the input, enumerate, rank, select.

use super::clock::MonotonicClock;
use super::edge::MatchEdge;
use super::error::MatchError;
use super::graph::Graph;
use super::hash::{input_digest, write_edge_jcs};
use super::limits::{MatchLimits, MatchOptions};
use super::policy::{ProtocolRanking, RankingPolicy};
use super::search::{enumerate, Scorer, SearchParams, Truncation};
use super::select::{select, CycleSuggestion, Keyed};
use alloc::string::String;
use alloc::vec::Vec;
use classrupted_codec::base64url;
use classrupted_crypto::{Hasher, Sha256Hasher};

/// Counters of one run.
#[derive(Clone, Copy, Debug, PartialEq)]
#[non_exhaustive]
pub struct MatchStats {
    /// Distinct parties (givers and receivers).
    pub nodes: u32,
    /// Input edges.
    pub edges: u32,
    /// Edge examinations performed (including ones skipped by a filter): the budget unit.
    pub expansions: u32,
    /// Injected-clock milliseconds between the first and last reading (`>= 0`, excludes hashing).
    pub duration_ms: f64,
    /// Rings closed, **before** the offer and local-principal filters.
    pub cycles_found: u32,
    /// Why the search stopped early, if it did.
    pub truncated: Truncation,
}

/// The outcome of [`discover_cycles`].
#[derive(Clone, Debug, PartialEq)]
#[non_exhaustive]
pub struct MatchResult {
    /// Selected disjoint cycles, best first.
    pub suggestions: Vec<CycleSuggestion>,
    /// Digest binding the sorted edges and the resolved parameters (43-character base64url).
    pub input_hash: String,
    /// Counters.
    pub stats: MatchStats,
}

fn to_u32(n: i64) -> u32 {
    u32::try_from(n).unwrap_or(u32::MAX)
}

/// Discovers elementary directed cycles of length `2..=lmax`, ranks them and greedily selects
/// disjoint ones, with the protocol ranking policy and SHA-256. See [`discover_cycles_with`].
pub fn discover_cycles(
    edges: &[MatchEdge],
    options: &MatchOptions<'_>,
    limits: &MatchLimits,
    clock: &mut dyn MonotonicClock,
) -> Result<MatchResult, MatchError> {
    discover_cycles_inner(
        edges,
        options,
        limits,
        clock,
        &Sha256Hasher,
        &ProtocolRanking,
        Scorer::Protocol,
    )
}

/// Like [`discover_cycles`] with an injected hasher and ranking policy.
///
/// Pure and deterministic: the result depends only on the multiset of `edges` (input order is
/// irrelevant), the options, the limits and, if a time budget is reached, on the injected clock.
/// With a clock that never reaches the time budget the result is identical on every platform.
///
/// Error order: `now`, `lmax`, `expansion_budget`, `time_budget_ms`, `max_suggestions`,
/// `local_principal`; edge count; optional `max_estimated_bytes`; each edge in input order; party
/// count; duplicate directed edge; clock reading. Empty input is not an error.
///
/// Complexity: the enumeration performs at most `expansion_budget` (`<= 100_000`) edge examinations,
/// the search stack is at most `lmax` deep, at most `max_retained_candidates` rings are kept and
/// hashed. Memory is `O(edges + nodes)`; time is dominated by sorting and hashing the input
/// (`O(edges log edges)`) plus the bounded search.
pub fn discover_cycles_with(
    edges: &[MatchEdge],
    options: &MatchOptions<'_>,
    limits: &MatchLimits,
    clock: &mut dyn MonotonicClock,
    hasher: &dyn Hasher,
    ranking: &dyn RankingPolicy,
) -> Result<MatchResult, MatchError> {
    discover_cycles_inner(
        edges,
        options,
        limits,
        clock,
        hasher,
        ranking,
        Scorer::Custom(ranking),
    )
}

fn discover_cycles_inner(
    edges: &[MatchEdge],
    options: &MatchOptions<'_>,
    limits: &MatchLimits,
    clock: &mut dyn MonotonicClock,
    hasher: &dyn Hasher,
    ranking: &dyn RankingPolicy,
    scorer: Scorer<'_>,
) -> Result<MatchResult, MatchError> {
    // Limits can only be tightened: clamp to the protocol ceilings before anything uses them.
    let limits = &limits.clamped();
    let resolved = options.resolve(limits)?;
    let graph = Graph::build(edges, &resolved, limits)?;
    let input_hash = input_digest(hasher, &graph.edges, &resolved)?;
    let params = SearchParams {
        now: resolved.now,
        lmax: usize::try_from(resolved.lmax).map_err(|_| MatchError::InvalidLmax)?,
        expansion_budget: resolved.expansion_budget,
        time_budget_ms: resolved.time_budget_ms as f64,
        max_candidates: limits.max_retained_candidates,
        has_local_principal: resolved.local_principal.is_some(),
        scorer,
    };
    let outcome = enumerate(&graph, &params, clock)?;

    let mut keyed = Vec::with_capacity(outcome.candidates.len());
    if outcome.candidates.len() == 1 {
        let mut scratch = Vec::with_capacity(params.lmax.saturating_mul(192));
        for candidate in outcome.candidates {
            scratch.clear();
            scratch.push(b'[');
            for (pos, &ei) in candidate.legs().iter().enumerate() {
                if pos > 0 {
                    scratch.push(b',');
                }
                let edge = graph.edges.get(ei as usize).ok_or(MatchError::Internal)?;
                write_edge_jcs(&mut scratch, edge);
            }
            scratch.push(b']');
            keyed.push(Keyed {
                legs: candidate.legs,
                len: candidate.len,
                score: candidate.score,
                cycle_key: base64url::encode(&hasher.sha256(&scratch)),
            });
        }
    } else if !outcome.candidates.is_empty() {
        // Lazily serialize each edge participating in a retained candidate once into a shared arena.
        let mut cache_spans: Vec<Option<(usize, usize)>> = alloc::vec![None; graph.edges.len()];
        let mut cache_arena: Vec<u8> = Vec::new();
        let mut scratch = Vec::with_capacity(params.lmax.saturating_mul(192));
        for candidate in outcome.candidates {
            scratch.clear();
            scratch.push(b'[');
            for (pos, &ei) in candidate.legs().iter().enumerate() {
                if pos > 0 {
                    scratch.push(b',');
                }
                let idx = ei as usize;
                let span = match cache_spans.get(idx).copied().flatten() {
                    Some(span) => span,
                    None => {
                        let edge = graph.edges.get(idx).ok_or(MatchError::Internal)?;
                        let start = cache_arena.len();
                        write_edge_jcs(&mut cache_arena, edge);
                        let span = (start, cache_arena.len());
                        if let Some(slot) = cache_spans.get_mut(idx) {
                            *slot = Some(span);
                        }
                        span
                    }
                };
                let bytes = cache_arena
                    .get(span.0..span.1)
                    .ok_or(MatchError::Internal)?;
                scratch.extend_from_slice(bytes);
            }
            scratch.push(b']');
            keyed.push(Keyed {
                legs: candidate.legs,
                len: candidate.len,
                score: candidate.score,
                cycle_key: base64url::encode(&hasher.sha256(&scratch)),
            });
        }
    }

    let max_suggestions = usize::try_from(resolved.max_suggestions)
        .map_err(|_| MatchError::InvalidSuggestionLimit)?;
    let suggestions = select(&graph, keyed, ranking, max_suggestions)?;
    Ok(MatchResult {
        suggestions,
        input_hash,
        stats: MatchStats {
            nodes: u32::try_from(graph.node_count).unwrap_or(u32::MAX),
            edges: u32::try_from(graph.edges.len()).unwrap_or(u32::MAX),
            expansions: to_u32(outcome.expansions),
            duration_ms: outcome.duration_ms,
            cycles_found: to_u32(outcome.cycles_found),
            truncated: outcome.truncated,
        },
    })
}
