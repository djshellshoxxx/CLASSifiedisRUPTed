//! Validated, sorted, integer-indexed view of the input edges.
//!
//! Strings are compared once, here, in UTF-16 code-unit order (the JavaScript `<` on strings, which
//! differs from UTF-8 byte order for characters above U+FFFF versus U+E000..U+FFFF). After this
//! stage the search works on `usize` indices whose order equals the string order.

use super::edge::{validate_edge, MatchEdge};
use super::error::MatchError;
use super::limits::{MatchLimits, ResolvedOptions};
use alloc::vec::Vec;
use classrupted_codec::cmp_utf16;

/// Integer ids of one edge.
#[derive(Clone, Copy, Debug)]
pub(crate) struct EdgeIx {
    pub(crate) giver: usize,
    pub(crate) receiver: usize,
    pub(crate) item: usize,
}

/// The graph: edges sorted by `(giver, receiver)` in UTF-16 order, parallel integer ids, and the
/// adjacency ranges (`adj_start[n]..adj_start[n+1]` are the outgoing edges of node `n`, receiver
/// ascending).
#[derive(Debug)]
pub(crate) struct Graph {
    pub(crate) edges: Vec<MatchEdge>,
    pub(crate) ix: Vec<EdgeIx>,
    pub(crate) adj_start: Vec<usize>,
    pub(crate) node_count: usize,
    pub(crate) item_count: usize,
    /// Index of `local_principal` among the nodes, if it is a node at all.
    pub(crate) local_node: Option<usize>,
}

impl Graph {
    /// Validation order of the reference engine (`index.ts` L109-121): edge count, every edge in
    /// input order, sort, node count, then adjacent duplicates.
    pub(crate) fn build(
        input: &[MatchEdge],
        options: &ResolvedOptions<'_>,
        limits: &MatchLimits,
    ) -> Result<Self, MatchError> {
        if input.len() > limits.max_input_edges {
            return Err(MatchError::GraphTooLarge);
        }
        for e in input {
            validate_edge(e, options.now, limits)?;
        }
        let mut edges: Vec<MatchEdge> = input.to_vec();
        edges.sort_by(|a, b| {
            cmp_utf16(&a.giver_id, &b.giver_id)
                .then_with(|| cmp_utf16(&a.receiver_id, &b.receiver_id))
        });

        let mut nodes: Vec<&str> = Vec::with_capacity(edges.len().saturating_mul(2));
        for e in &edges {
            nodes.push(&e.giver_id);
            nodes.push(&e.receiver_id);
        }
        nodes.sort_by(|a, b| cmp_utf16(a, b));
        nodes.dedup();
        if nodes.len() > limits.max_nodes {
            return Err(MatchError::GraphTooLarge);
        }

        for pair in edges.windows(2) {
            if let [a, b] = pair {
                if a.giver_id == b.giver_id && a.receiver_id == b.receiver_id {
                    return Err(MatchError::DuplicateDirectedEdge);
                }
            }
        }

        // Interned items: any total order works for equality; use byte order.
        let mut item_names: Vec<&str> =
            edges.iter().map(|e| e.inventory_item_id.as_str()).collect();
        item_names.sort_unstable();
        item_names.dedup();

        let node_ix = |s: &str| nodes.binary_search_by(|probe| cmp_utf16(probe, s)).ok();
        let mut ix = Vec::with_capacity(edges.len());
        for e in &edges {
            let giver = node_ix(&e.giver_id).ok_or(MatchError::Internal)?;
            let receiver = node_ix(&e.receiver_id).ok_or(MatchError::Internal)?;
            let item = item_names
                .binary_search(&e.inventory_item_id.as_str())
                .map_err(|_| MatchError::Internal)?;
            ix.push(EdgeIx {
                giver,
                receiver,
                item,
            });
        }

        let mut adj_start = alloc::vec![0usize; nodes.len() + 1];
        for e in &ix {
            if let Some(slot) = adj_start.get_mut(e.giver + 1) {
                *slot += 1;
            }
        }
        let mut running = 0usize;
        for slot in &mut adj_start {
            running += *slot;
            *slot = running;
        }

        let local_node = options.local_principal.and_then(node_ix);
        Ok(Self {
            node_count: nodes.len(),
            item_count: item_names.len(),
            edges,
            ix,
            adj_start,
            local_node,
        })
    }

    /// Outgoing edge indices of `node`.
    pub(crate) fn outgoing(&self, node: usize) -> core::ops::Range<usize> {
        let lo = self.adj_start.get(node).copied().unwrap_or(0);
        let hi = self.adj_start.get(node + 1).copied().unwrap_or(lo);
        lo..hi
    }
}
