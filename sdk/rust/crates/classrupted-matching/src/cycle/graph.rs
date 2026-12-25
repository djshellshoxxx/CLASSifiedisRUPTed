//! Validated, sorted, integer-indexed view of the input edges.
//!
//! Strings are compared once, here, in UTF-16 code-unit order (the JavaScript `<` on strings, which
//! differs from UTF-8 byte order for characters above U+FFFF versus U+E000..U+FFFF). After this
//! stage the search works on `usize` indices whose order equals the string order.

use super::edge::{validate_edge_parsed, MatchEdge};
use super::error::MatchError;
use super::limits::{estimate_input_bytes, MatchLimits, ResolvedOptions};
use alloc::vec::Vec;
use classrupted_codec::cmp_utf16;
use core::cmp::Ordering;

/// Sentinel for `receiver_offering_listing_cid == None`.
pub(crate) const OFFER_NONE: u32 = u32::MAX;
/// Sentinel for `receiver_offering_listing_cid == Some(x)` where `x` matches no edge's `listing_cid`.
pub(crate) const OFFER_UNMATCHABLE: u32 = u32::MAX - 1;

/// Compares two strings by UTF-16 code units with an ASCII fast path that avoids UTF-16 decoding
/// while both strings remain in `0x00..=0x7F`. Identical to [`cmp_utf16`] on all valid UTF-8.
pub(crate) fn cmp_utf16_fast(a: &str, b: &str) -> Ordering {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    for (i, (&x, &y)) in ab.iter().zip(bb.iter()).enumerate() {
        if (x | y) >= 0x80 {
            if x < 0x80 {
                return Ordering::Less;
            }
            if y < 0x80 {
                return Ordering::Greater;
            }
            return match (a.get(i..), b.get(i..)) {
                (Some(sa), Some(sb)) => cmp_utf16(sa, sb),
                _ => cmp_utf16(a, b),
            };
        }
        if x != y {
            return x.cmp(&y);
        }
    }
    ab.len().cmp(&bb.len())
}

/// Cache-compact, pre-parsed metadata and integer ids of one edge.
///
/// The DFS hot loop and `ProtocolRanking` scoring read only this slice without dereferencing
/// 200+ byte `MatchEdge` structs or re-parsing `value_minor`.
#[derive(Clone, Copy, Debug)]
pub(crate) struct EdgeIx {
    pub(crate) value_minor: u128,
    pub(crate) want_created_at: i64,
    pub(crate) giver: u32,
    pub(crate) receiver: u32,
    pub(crate) item: u32,
    pub(crate) listing_cid_id: u32,
    pub(crate) offer_cid_id: u32,
    pub(crate) currency: [u8; 3],
    pub(crate) distance_bucket: u8,
}

/// The graph: borrowed edges sorted by `(giver, receiver)` in UTF-16 order, parallel compact
/// integer/metadata entries, and CSR adjacency ranges (`adj_start[n]..adj_start[n+1]` are the
/// outgoing edges of node `n`, receiver ascending).
#[derive(Debug)]
pub(crate) struct Graph<'a> {
    pub(crate) edges: Vec<&'a MatchEdge>,
    pub(crate) ix: Vec<EdgeIx>,
    pub(crate) adj_start: Vec<usize>,
    pub(crate) node_count: usize,
    pub(crate) item_count: usize,
    /// Index of `local_principal` among the nodes, if it is a node at all.
    pub(crate) local_node: Option<usize>,
}

impl<'a> Graph<'a> {
    /// Validation order of the reference engine (`index.ts` L109-121): edge count, optional
    /// caller-supplied memory cap, every edge in input order, sort, node count, then adjacent
    /// duplicates.
    pub(crate) fn build(
        input: &'a [MatchEdge],
        options: &ResolvedOptions<'_>,
        limits: &MatchLimits,
    ) -> Result<Self, MatchError> {
        if input.len() > limits.max_input_edges {
            return Err(MatchError::GraphTooLarge);
        }
        if let Some(max_bytes) = limits.max_estimated_bytes {
            if estimate_input_bytes(input) > max_bytes {
                return Err(MatchError::GraphTooLarge);
            }
        }
        let mut parsed: Vec<(u128, [u8; 3])> = Vec::with_capacity(input.len());
        let mut order: Vec<(&'a MatchEdge, u32)> = Vec::with_capacity(input.len());
        for (idx, e) in input.iter().enumerate() {
            parsed.push(validate_edge_parsed(e, options.now, limits)?);
            order.push((e, u32::try_from(idx).map_err(|_| MatchError::Internal)?));
        }
        order.sort_by(|a, b| {
            cmp_utf16_fast(&a.0.giver_id, &b.0.giver_id)
                .then_with(|| cmp_utf16_fast(&a.0.receiver_id, &b.0.receiver_id))
        });

        let mut nodes: Vec<&'a str> = Vec::with_capacity(order.len().saturating_mul(2));
        for &(e, _) in &order {
            nodes.push(&e.giver_id);
            nodes.push(&e.receiver_id);
        }
        nodes.sort_unstable_by(|a, b| cmp_utf16_fast(a, b));
        nodes.dedup();
        if nodes.len() > limits.max_nodes {
            return Err(MatchError::GraphTooLarge);
        }

        for pair in order.windows(2) {
            if let [a, b] = pair {
                if a.0.giver_id == b.0.giver_id && a.0.receiver_id == b.0.receiver_id {
                    return Err(MatchError::DuplicateDirectedEdge);
                }
            }
        }

        // Intern items and listing CIDs; any total order works for equality, so use byte order.
        let mut item_names: Vec<&'a str> = Vec::with_capacity(order.len());
        let mut listing_cids: Vec<&'a str> = Vec::with_capacity(order.len());
        for &(e, _) in &order {
            item_names.push(e.inventory_item_id.as_str());
            listing_cids.push(e.listing_cid.as_str());
        }
        item_names.sort_unstable();
        item_names.dedup();
        listing_cids.sort_unstable();
        listing_cids.dedup();

        let node_ix = |s: &str| {
            nodes
                .binary_search_by(|probe| cmp_utf16_fast(probe, s))
                .ok()
        };
        let mut edges: Vec<&'a MatchEdge> = Vec::with_capacity(order.len());
        let mut ix: Vec<EdgeIx> = Vec::with_capacity(order.len());
        let mut adj_start = alloc::vec![0usize; nodes.len() + 1];
        let mut last_giver: Option<(&'a str, usize)> = None;
        for (e, orig_idx) in order {
            let &(value_minor, currency) =
                parsed.get(orig_idx as usize).ok_or(MatchError::Internal)?;
            let giver_usize = match last_giver {
                Some((prev, id)) if prev == e.giver_id.as_str() => id,
                _ => {
                    let id = node_ix(&e.giver_id).ok_or(MatchError::Internal)?;
                    last_giver = Some((e.giver_id.as_str(), id));
                    id
                }
            };
            let receiver_usize = node_ix(&e.receiver_id).ok_or(MatchError::Internal)?;
            let item_usize = item_names
                .binary_search(&e.inventory_item_id.as_str())
                .map_err(|_| MatchError::Internal)?;
            let listing_cid_usize = listing_cids
                .binary_search(&e.listing_cid.as_str())
                .map_err(|_| MatchError::Internal)?;
            let offer_cid_id = match &e.receiver_offering_listing_cid {
                None => OFFER_NONE,
                Some(offer) => match listing_cids.binary_search(&offer.as_str()) {
                    Ok(id) => {
                        let id_u32 = u32::try_from(id).map_err(|_| MatchError::Internal)?;
                        if id_u32 >= OFFER_UNMATCHABLE {
                            return Err(MatchError::Internal);
                        }
                        id_u32
                    }
                    Err(_) => OFFER_UNMATCHABLE,
                },
            };
            let giver = u32::try_from(giver_usize).map_err(|_| MatchError::Internal)?;
            let receiver = u32::try_from(receiver_usize).map_err(|_| MatchError::Internal)?;
            let item = u32::try_from(item_usize).map_err(|_| MatchError::Internal)?;
            let listing_cid_id =
                u32::try_from(listing_cid_usize).map_err(|_| MatchError::Internal)?;
            if listing_cid_id >= OFFER_UNMATCHABLE {
                return Err(MatchError::Internal);
            }
            let distance_bucket =
                u8::try_from(e.distance_bucket).map_err(|_| MatchError::InvalidDistanceBucket)?;
            if let Some(slot) = adj_start.get_mut(giver_usize + 1) {
                *slot += 1;
            }
            edges.push(e);
            ix.push(EdgeIx {
                value_minor,
                want_created_at: e.want_created_at,
                giver,
                receiver,
                item,
                listing_cid_id,
                offer_cid_id,
                currency,
                distance_bucket,
            });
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

#[cfg(test)]
mod tests {
    use super::cmp_utf16_fast;
    use alloc::string::String;
    use alloc::vec;
    use classrupted_codec::cmp_utf16;
    use proptest::prelude::*;

    fn utf16_strategy() -> impl Strategy<Value = String> {
        let interesting = prop_oneof![
            Just('a'),
            Just('Z'),
            Just('\u{007F}'),
            Just('\u{0080}'),
            Just('\u{00E9}'),
            Just('\u{D7FF}'),
            Just('\u{E000}'),
            Just('\u{FFFF}'),
            Just('\u{10000}'),
            Just('\u{1F600}'),
            any::<char>(),
        ];
        prop_oneof![
            any::<String>(),
            proptest::collection::vec(interesting, 0..16)
                .prop_map(|chars| chars.into_iter().collect::<String>()),
        ]
    }

    proptest! {
        #![proptest_config(ProptestConfig { cases: 500, failure_persistence: None, ..ProptestConfig::default() })]

        #[test]
        fn cmp_utf16_fast_matches_codec_cmp_utf16(a in utf16_strategy(), b in utf16_strategy()) {
            prop_assert_eq!(cmp_utf16_fast(&a, &b), cmp_utf16(&a, &b));
        }
    }
}
