//! Greedy selection of mutually disjoint cycles (policy-ordered, not an optimal packing).

use super::edge::MatchEdge;
use super::error::MatchError;
use super::graph::Graph;
use super::limits::MAX_LMAX;
use super::policy::{CycleScore, RankedCycle, RankingPolicy};
use alloc::string::String;
use alloc::vec::Vec;

const MAX_RING_LEN: usize = MAX_LMAX as usize;

/// A candidate with its cycle key, ready to rank.
#[derive(Clone, Debug)]
pub(crate) struct Keyed {
    pub(crate) legs: [u32; MAX_RING_LEN],
    pub(crate) len: u8,
    pub(crate) score: CycleScore,
    pub(crate) cycle_key: String,
}

impl Keyed {
    fn legs(&self) -> &[u32] {
        self.legs.get(..usize::from(self.len)).unwrap_or(&[])
    }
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

#[inline]
fn is_set(flags: &[bool], i: usize) -> bool {
    flags.get(i).copied().unwrap_or(false)
}

/// Sorts by the policy, then walks the order selecting every ring that shares no party (giver) and
/// no item with an already selected ring, until `max_suggestions` are selected.
pub(crate) fn select(
    graph: &Graph<'_>,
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
        for &ei in candidate.legs() {
            let ix = graph.ix.get(ei as usize).ok_or(MatchError::Internal)?;
            if is_set(&used_parties, ix.giver as usize) || is_set(&used_items, ix.item as usize) {
                conflicts = true;
                break;
            }
        }
        if conflicts {
            continue;
        }
        let ring_legs = candidate.legs();
        let mut legs = Vec::with_capacity(ring_legs.len());
        for &ei in ring_legs {
            let ix = graph.ix.get(ei as usize).ok_or(MatchError::Internal)?;
            if let Some(slot) = used_parties.get_mut(ix.giver as usize) {
                *slot = true;
            }
            if let Some(slot) = used_items.get_mut(ix.item as usize) {
                *slot = true;
            }
            legs.push((*graph.edges.get(ei as usize).ok_or(MatchError::Internal)?).clone());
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
