//! Greedy selection of mutually disjoint cycles (policy-ordered, not an optimal packing).

use super::edge::MatchEdge;
use super::error::MatchError;
use super::graph::Graph;
use super::policy::{CycleScore, RankedCycle, RankingPolicy};
use alloc::string::String;
use alloc::vec::Vec;

/// A candidate with its cycle key, ready to rank.
#[derive(Clone, Debug)]
pub(crate) struct Keyed {
    pub(crate) legs: Vec<usize>,
    pub(crate) score: CycleScore,
    pub(crate) cycle_key: String,
}

/// One selected suggestion.
#[derive(Clone, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct CycleSuggestion {
    /// Rotation-invariant identifier of the ring (base64url SHA-256, 43 characters).
    pub cycle_key: String,
    /// The legs in canonical rotation (smallest giver first).
    pub legs: Vec<MatchEdge>,
    /// The ring's score.
    pub score: CycleScore,
}

fn is_set(flags: &[bool], i: usize) -> bool {
    flags.get(i).copied().unwrap_or(false)
}

/// Sorts by the policy, then walks the order selecting every ring that shares no party (giver) and
/// no item with an already selected ring, until `max_suggestions` are selected.
pub(crate) fn select(
    graph: &Graph,
    mut ranked: Vec<Keyed>,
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
    let mut used_parties = alloc::vec![false; graph.node_count];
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
            if let Some(slot) = used_parties.get_mut(ix.giver) {
                *slot = true;
            }
            if let Some(slot) = used_items.get_mut(ix.item) {
                *slot = true;
            }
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
