//! Canonical hashing of rings and of the whole input.
//!
//! `digest(s) = base64url_nopad(SHA-256(UTF-8(s)))` (43 characters; `index.ts` L78-81). The text hashed
//! is the kernel's `canonicalJson` (`packages/kernel/src/hash/canonical.ts`): keys sorted by UTF-16
//! code units, no whitespace, `JSON.stringify` string escaping. Over this crate's value domain (strings
//! and safe integers) it coincides with RFC 8785, so [`classrupted_codec::canonicalize`] produces it.

use super::edge::MatchEdge;
use super::error::MatchError;
use super::limits::ResolvedOptions;
use alloc::string::String;
use alloc::vec::Vec;
use classrupted_codec::{base64url, canonicalize, CanonOptions, Object, Value};
use classrupted_crypto::Hasher;

fn text(s: &str) -> Value {
    Value::String(String::from(s))
}

// Safe integers are exactly representable as f64.
fn number(n: i64) -> Value {
    Value::Number(n as f64)
}

/// The edge as a JSON object. `receiverOfferingListingCid` is omitted when absent.
pub(crate) fn edge_value(e: &MatchEdge) -> Result<Value, MatchError> {
    let mut members: Vec<(String, Value)> = Vec::with_capacity(10);
    members.push((String::from("giverId"), text(&e.giver_id)));
    members.push((String::from("receiverId"), text(&e.receiver_id)));
    members.push((String::from("inventoryItemId"), text(&e.inventory_item_id)));
    members.push((String::from("listingCid"), text(&e.listing_cid)));
    members.push((String::from("wantCid"), text(&e.want_cid)));
    if let Some(cid) = &e.receiver_offering_listing_cid {
        members.push((String::from("receiverOfferingListingCid"), text(cid)));
    }
    members.push((String::from("valueMinor"), text(&e.value_minor)));
    members.push((String::from("currency"), text(&e.currency)));
    members.push((String::from("distanceBucket"), number(e.distance_bucket)));
    members.push((String::from("wantCreatedAt"), number(e.want_created_at)));
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| MatchError::Internal)
}

fn digest<H: Hasher + ?Sized>(hasher: &H, canonical: &str) -> String {
    base64url::encode(&hasher.sha256(canonical.as_bytes()))
}

/// `digest(canonicalJson(legs))` for an array of edges.
pub(crate) fn ring_digest<'e, H, I>(hasher: &H, legs: I) -> Result<String, MatchError>
where
    H: Hasher + ?Sized,
    I: IntoIterator<Item = &'e MatchEdge>,
{
    let items = legs
        .into_iter()
        .map(edge_value)
        .collect::<Result<Vec<_>, _>>()?;
    let canonical = canonicalize(&Value::Array(items), &CanonOptions::default())
        .map_err(|_| MatchError::Internal)?;
    Ok(digest(hasher, &canonical))
}

/// `inputHash`: digest of the canonical JSON of the sorted, validated edges and the resolved
/// parameters (`index.ts` L122). Excludes the node list and the clock; includes `now`.
pub(crate) fn input_digest<H: Hasher + ?Sized>(
    hasher: &H,
    sorted_edges: &[MatchEdge],
    options: &ResolvedOptions<'_>,
) -> Result<String, MatchError> {
    let edges = sorted_edges
        .iter()
        .map(edge_value)
        .collect::<Result<Vec<_>, _>>()?;
    let members = alloc::vec![
        (String::from("edges"), Value::Array(edges)),
        (String::from("now"), number(options.now)),
        (
            String::from("localPrincipal"),
            options.local_principal.map_or(Value::Null, text),
        ),
        (String::from("lmax"), number(options.lmax)),
        (
            String::from("expansionBudget"),
            number(options.expansion_budget)
        ),
        (String::from("timeBudgetMs"), number(options.time_budget_ms)),
        (
            String::from("maxSuggestions"),
            number(options.max_suggestions)
        ),
    ];
    let object = Object::from_members(members).map_err(|_| MatchError::Internal)?;
    let canonical = canonicalize(&Value::Object(object), &CanonOptions::default())
        .map_err(|_| MatchError::Internal)?;
    Ok(digest(hasher, &canonical))
}
