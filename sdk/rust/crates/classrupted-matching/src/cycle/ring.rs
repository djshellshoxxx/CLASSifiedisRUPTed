//! Canonical ring form and cycle key.

use super::edge::{validate_edge, MatchEdge};
use super::error::MatchError;
use super::graph::cmp_utf16_fast;
use super::hash::ring_digest;
use super::limits::{in_range, is_valid_id, MatchLimits, MAX_SAFE_INTEGER, MIN_LMAX};
use alloc::string::String;
use alloc::vec::Vec;
use classrupted_crypto::Hasher;
use core::cmp::Ordering;

/// Validates a directed ring and rotates it so that the leg whose giver is smallest (UTF-16
/// code-unit order) comes first. TS `canonicalRing` (`index.ts` L63-77).
///
/// Checks, per leg in order (the first failure wins, so a bad later leg is only reported if every
/// earlier leg passed everything): the leg's edge validity against `now = 2^53-1`; then
/// elementary-ring conditions (receiver is the next leg's giver, no repeated giver, no repeated
/// item); then the `receiver_offering_listing_cid` coupling. Length must be `2..=limits.max_lmax`.
///
/// Note (quirk, preserved): legs are *not* required to share a currency here; only the search
/// enforces one currency per ring.
pub fn canonical_ring(
    legs: &[MatchEdge],
    limits: &MatchLimits,
) -> Result<Vec<MatchEdge>, MatchError> {
    // Limits can only be tightened: clamp to the protocol ceilings before anything uses them.
    let limits = &limits.clamped();
    let n = legs.len();
    let len = i64::try_from(n).unwrap_or(i64::MAX);
    if !in_range(len, MIN_LMAX, limits.max_lmax) {
        return Err(MatchError::InvalidRingLength);
    }
    let mut first = 0usize;
    let mut parties: Vec<&str> = Vec::with_capacity(n);
    let mut items: Vec<&str> = Vec::with_capacity(n);
    for (i, leg) in legs.iter().enumerate() {
        validate_edge(leg, MAX_SAFE_INTEGER, limits)?;
        let next = legs.get((i + 1) % n).ok_or(MatchError::InvalidRingLength)?;
        if !is_valid_id(&leg.giver_id, limits.max_id_units)
            || !is_valid_id(&leg.inventory_item_id, limits.max_id_units)
            || leg.receiver_id != next.giver_id
            || parties.contains(&leg.giver_id.as_str())
            || items.contains(&leg.inventory_item_id.as_str())
        {
            return Err(MatchError::InvalidElementaryRing);
        }
        if let Some(offer) = &leg.receiver_offering_listing_cid {
            if *offer != next.listing_cid {
                return Err(MatchError::WantOfferMismatch);
            }
        }
        parties.push(&leg.giver_id);
        items.push(&leg.inventory_item_id);
        let current = legs.get(first).ok_or(MatchError::InvalidRingLength)?;
        if cmp_utf16_fast(&leg.giver_id, &current.giver_id) == Ordering::Less {
            first = i;
        }
    }
    let (head, tail) = legs.split_at(first);
    Ok(tail.iter().chain(head.iter()).cloned().collect())
}

/// Rotation-invariant, direction- and value-sensitive identifier of a ring:
/// `base64url(SHA-256(canonicalJson(canonical_ring(legs))))`. TS `cycleKey` (`index.ts` L83-85).
///
/// The *whole* leg objects are hashed (values, distance, want time, cids), so the key changes if any
/// of those change.
pub fn cycle_key<H: Hasher + ?Sized>(
    legs: &[MatchEdge],
    limits: &MatchLimits,
    hasher: &H,
) -> Result<String, MatchError> {
    let ring = canonical_ring(legs, limits)?;
    ring_digest(hasher, ring.iter())
}
