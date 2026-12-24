//! The graph edge and its validation.
//!
//! Direction (from the signed-projection admission in `admission.ts` L113): an edge means *the giver
//! gives item `inventory_item_id` to the receiver*, the receiver being the author of the want. In a
//! ring, leg `i`'s receiver is leg `i+1`'s giver, and the value on a leg is the value of the item its
//! giver gives.

use super::error::MatchError;
use super::limits::{
    in_range, is_valid_id, MatchLimits, MAX_DISTANCE_BUCKET, MAX_SAFE_INTEGER, MAX_VALUE_DIGITS,
};
use alloc::string::String;

/// One directed offer between two parties. Field names are the camelCase JSON members in
/// parentheses.
///
/// The TypeScript engine accepts and hashes unknown extra members; this crate is *closed-shape*:
/// there is nowhere to put them (a documented divergence, see the crate README).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MatchEdge {
    /// `giverId` — party giving the item. Non-empty, at most 512 UTF-16 units.
    pub giver_id: String,
    /// `receiverId` — party receiving it (author of the want). Differs from the giver.
    pub receiver_id: String,
    /// `inventoryItemId` — the item given; one item may appear at most once per ring.
    pub inventory_item_id: String,
    /// `listingCid` — content id of the listing of the given item.
    pub listing_cid: String,
    /// `wantCid` — content id of the want that asks for it.
    pub want_cid: String,
    /// `receiverOfferingListingCid` (optional) — the listing the receiver offers in return; if set it
    /// must equal the next leg's `listing_cid`. Not validated beyond equality (as in TypeScript).
    pub receiver_offering_listing_cid: Option<String>,
    /// `valueMinor` — unsigned decimal integer string, `^(0|[1-9][0-9]{0,29})$`.
    pub value_minor: String,
    /// `currency` — `^[A-Z]{3}$`; one ring has one currency.
    pub currency: String,
    /// `distanceBucket` — `0..=4`. Signed so that invalid inputs reach validation.
    pub distance_bucket: i64,
    /// `wantCreatedAt` — milliseconds since the epoch, `0..=now`. Signed for the same reason.
    pub want_created_at: i64,
}

impl MatchEdge {
    /// `valueMinor` as an integer. `Err(InvalidEdgeMoney)` if it is not a valid amount.
    pub(crate) fn value(&self) -> Result<u128, MatchError> {
        parse_value_minor(&self.value_minor).ok_or(MatchError::InvalidEdgeMoney)
    }
}

/// `^(0|[1-9][0-9]{0,29})$` — ASCII digits only, no sign, no leading zero, at most 30 digits.
pub(crate) fn parse_value_minor(s: &str) -> Option<u128> {
    let bytes = s.as_bytes();
    if bytes.is_empty() || bytes.len() > MAX_VALUE_DIGITS {
        return None;
    }
    if bytes.len() > 1 && bytes.first() == Some(&b'0') {
        return None;
    }
    let mut acc: u128 = 0;
    for &b in bytes {
        if !b.is_ascii_digit() {
            return None;
        }
        acc = acc.checked_mul(10)?.checked_add(u128::from(b - b'0'))?;
    }
    Some(acc)
}

/// `^[A-Z]{3}$`, returning the three ASCII bytes on success.
fn parse_currency(s: &str) -> Option<[u8; 3]> {
    match s.as_bytes() {
        [a, b, c] if a.is_ascii_uppercase() && b.is_ascii_uppercase() && c.is_ascii_uppercase() => {
            Some([*a, *b, *c])
        }
        _ => None,
    }
}

/// TS `validateEdge(e, now)` (L54-59): identity, then money, then distance, then timestamp.
pub(crate) fn validate_edge(
    e: &MatchEdge,
    now: i64,
    limits: &MatchLimits,
) -> Result<(), MatchError> {
    validate_edge_parsed(e, now, limits).map(|_| ())
}

/// Validates an edge with the exact same error order as [`validate_edge`] and returns its parsed
/// `value_minor` and 3-byte ASCII `currency` so callers do not parse them a second time.
pub(crate) fn validate_edge_parsed(
    e: &MatchEdge,
    now: i64,
    limits: &MatchLimits,
) -> Result<(u128, [u8; 3]), MatchError> {
    let ids = [
        &e.giver_id,
        &e.receiver_id,
        &e.inventory_item_id,
        &e.listing_cid,
        &e.want_cid,
    ];
    if !ids.iter().all(|s| is_valid_id(s, limits.max_id_units)) || e.giver_id == e.receiver_id {
        return Err(MatchError::InvalidEdgeIdentity);
    }
    let value = parse_value_minor(&e.value_minor).ok_or(MatchError::InvalidEdgeMoney)?;
    let currency = parse_currency(&e.currency).ok_or(MatchError::InvalidEdgeMoney)?;
    if !in_range(e.distance_bucket, 0, MAX_DISTANCE_BUCKET) {
        return Err(MatchError::InvalidDistanceBucket);
    }
    if !in_range(e.want_created_at, 0, now.min(MAX_SAFE_INTEGER)) {
        return Err(MatchError::InvalidWantTimestamp);
    }
    Ok((value, currency))
}
