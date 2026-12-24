//! Deterministic, dependency-free wire conversions between [`classrupted_codec::Value`] (and RFC
//! 8785 JCS canonical JSON) and cycle discovery types.
//!
//! Uses no `serde` dependency and matches the TypeScript camelCase wire shape of
//! `packages/mutiny/src/cycle_matching/index.ts`.

use super::discover::MatchResult;
use super::edge::{validate_edge, MatchEdge};
use super::error::MatchError;
use super::limits::{MatchLimits, MAX_SAFE_INTEGER};
use super::policy::CycleScore;
use super::select::CycleSuggestion;
use alloc::string::String;
use alloc::vec::Vec;
use classrupted_codec::{canonicalize, CanonOptions, Object, Value};

const EDGE_REQUIRED_KEYS: &[&str] = &[
    "giverId",
    "receiverId",
    "inventoryItemId",
    "listingCid",
    "wantCid",
    "valueMinor",
    "currency",
    "distanceBucket",
    "wantCreatedAt",
];
const EDGE_OPTIONAL_KEYS: &[&str] = &["receiverOfferingListingCid"];

fn safe_i64(v: &Value) -> Option<i64> {
    let n = v.as_f64()?;
    let limit = MAX_SAFE_INTEGER as f64;
    if !(-limit..=limit).contains(&n) {
        return None;
    }
    let i = n as i64;
    (i as f64 == n).then_some(i)
}

fn req_str<'a>(obj: &'a Object, key: &str, err: MatchError) -> Result<&'a str, MatchError> {
    obj.get(key).and_then(Value::as_str).ok_or(err)
}

/// Converts a [`MatchEdge`] into a [`classrupted_codec::Value`] object using camelCase wire keys.
///
/// Omits `receiverOfferingListingCid` when `None`.
pub fn edge_to_value(edge: &MatchEdge) -> Result<Value, MatchError> {
    let mut members: Vec<(String, Value)> = Vec::with_capacity(10);
    members.push((
        String::from("giverId"),
        Value::String(edge.giver_id.clone()),
    ));
    members.push((
        String::from("receiverId"),
        Value::String(edge.receiver_id.clone()),
    ));
    members.push((
        String::from("inventoryItemId"),
        Value::String(edge.inventory_item_id.clone()),
    ));
    members.push((
        String::from("listingCid"),
        Value::String(edge.listing_cid.clone()),
    ));
    members.push((
        String::from("wantCid"),
        Value::String(edge.want_cid.clone()),
    ));
    if let Some(cid) = &edge.receiver_offering_listing_cid {
        members.push((
            String::from("receiverOfferingListingCid"),
            Value::String(cid.clone()),
        ));
    }
    members.push((
        String::from("valueMinor"),
        Value::String(edge.value_minor.clone()),
    ));
    members.push((
        String::from("currency"),
        Value::String(edge.currency.clone()),
    ));
    members.push((
        String::from("distanceBucket"),
        Value::Number(edge.distance_bucket as f64),
    ));
    members.push((
        String::from("wantCreatedAt"),
        Value::Number(edge.want_created_at as f64),
    ));
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| MatchError::Internal)
}

/// Strictly decodes a [`MatchEdge`] from a [`classrupted_codec::Value`] object.
///
/// Rejects non-objects, unknown members, missing required members, non-string `receiverOfferingListingCid`,
/// non-safe integers, and protocol field violations (against `now = MAX_SAFE_INTEGER` and
/// [`MatchLimits::PROTOCOL_DEFAULT`]).
pub fn edge_from_value(value: &Value) -> Result<MatchEdge, MatchError> {
    let obj = value.as_object().ok_or(MatchError::InvalidEdgeIdentity)?;
    for key in obj.keys() {
        if !EDGE_REQUIRED_KEYS.contains(&key) && !EDGE_OPTIONAL_KEYS.contains(&key) {
            return Err(MatchError::InvalidEdgeIdentity);
        }
    }

    let giver_id = String::from(req_str(obj, "giverId", MatchError::InvalidEdgeIdentity)?);
    let receiver_id = String::from(req_str(obj, "receiverId", MatchError::InvalidEdgeIdentity)?);
    let inventory_item_id = String::from(req_str(
        obj,
        "inventoryItemId",
        MatchError::InvalidEdgeIdentity,
    )?);
    let listing_cid = String::from(req_str(obj, "listingCid", MatchError::InvalidEdgeIdentity)?);
    let want_cid = String::from(req_str(obj, "wantCid", MatchError::InvalidEdgeIdentity)?);

    let receiver_offering_listing_cid = match obj.get("receiverOfferingListingCid") {
        None => None,
        Some(v) => Some(String::from(
            v.as_str().ok_or(MatchError::InvalidEdgeIdentity)?,
        )),
    };

    let value_minor = String::from(req_str(obj, "valueMinor", MatchError::InvalidEdgeMoney)?);
    let currency = String::from(req_str(obj, "currency", MatchError::InvalidEdgeMoney)?);

    let distance_bucket = obj
        .get("distanceBucket")
        .and_then(safe_i64)
        .ok_or(MatchError::InvalidDistanceBucket)?;
    let want_created_at = obj
        .get("wantCreatedAt")
        .and_then(safe_i64)
        .ok_or(MatchError::InvalidWantTimestamp)?;

    let edge = MatchEdge {
        giver_id,
        receiver_id,
        inventory_item_id,
        listing_cid,
        want_cid,
        receiver_offering_listing_cid,
        value_minor,
        currency,
        distance_bucket,
        want_created_at,
    };
    validate_edge(&edge, MAX_SAFE_INTEGER, &MatchLimits::PROTOCOL_DEFAULT)?;
    Ok(edge)
}

/// Converts a [`CycleScore`] into a [`classrupted_codec::Value`] object matching the wire shape.
pub fn score_to_value(score: &CycleScore) -> Result<Value, MatchError> {
    if score.oldest_want_age_days > MAX_SAFE_INTEGER as u64 {
        return Err(MatchError::InvalidWantTimestamp);
    }
    let members = alloc::vec![
        (
            String::from("participants"),
            Value::Number(f64::from(score.participants)),
        ),
        (
            String::from("imbalancePermille"),
            Value::Number(f64::from(score.imbalance_permille)),
        ),
        (
            String::from("maxDistanceBucket"),
            Value::Number(f64::from(score.max_distance_bucket)),
        ),
        (
            String::from("oldestWantAgeDays"),
            Value::Number(score.oldest_want_age_days as f64),
        ),
    ];
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| MatchError::Internal)
}

/// Converts a [`CycleSuggestion`] into a [`classrupted_codec::Value`] object matching the wire
/// shape.
pub fn suggestion_to_value(suggestion: &CycleSuggestion) -> Result<Value, MatchError> {
    let legs = suggestion
        .legs
        .iter()
        .map(edge_to_value)
        .collect::<Result<Vec<_>, _>>()?;
    let score = score_to_value(&suggestion.score)?;
    let members = alloc::vec![
        (
            String::from("cycleKey"),
            Value::String(suggestion.cycle_key.clone()),
        ),
        (String::from("legs"), Value::Array(legs)),
        (String::from("score"), score),
    ];
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| MatchError::Internal)
}

/// Converts a [`MatchResult`] into a [`classrupted_codec::Value`] object matching the TypeScript
/// `MatchResult` wire shape.
pub fn result_to_value(result: &MatchResult) -> Result<Value, MatchError> {
    if !result.stats.duration_ms.is_finite() {
        return Err(MatchError::InvalidMonotonicClock);
    }
    let suggestions = result
        .suggestions
        .iter()
        .map(suggestion_to_value)
        .collect::<Result<Vec<_>, _>>()?;
    let stats_members = alloc::vec![
        (
            String::from("nodes"),
            Value::Number(f64::from(result.stats.nodes)),
        ),
        (
            String::from("edges"),
            Value::Number(f64::from(result.stats.edges)),
        ),
        (
            String::from("expansions"),
            Value::Number(f64::from(result.stats.expansions)),
        ),
        (
            String::from("durationMs"),
            Value::Number(result.stats.duration_ms),
        ),
        (
            String::from("cyclesFound"),
            Value::Number(f64::from(result.stats.cycles_found)),
        ),
        (
            String::from("truncated"),
            Value::String(String::from(result.stats.truncated.as_str())),
        ),
    ];
    let stats = Object::from_members(stats_members)
        .map(Value::Object)
        .map_err(|_| MatchError::Internal)?;
    let members = alloc::vec![
        (String::from("suggestions"), Value::Array(suggestions)),
        (
            String::from("inputHash"),
            Value::String(result.input_hash.clone()),
        ),
        (String::from("stats"), stats),
    ];
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| MatchError::Internal)
}

/// Serializes a [`MatchResult`] to deterministic RFC 8785 JCS canonical JSON.
pub fn result_to_canonical_json(result: &MatchResult) -> Result<String, MatchError> {
    let val = result_to_value(result)?;
    canonicalize(&val, &CanonOptions::default()).map_err(|_| MatchError::Internal)
}

/// Converts a [`MatchError`] into a wire object aligned with `protocol/schemas/error-codes.json`.
///
/// Always includes `code` and `protocolCode`; includes `tsKind` and `tsMessage` when the error has
/// a TypeScript counterpart (omitted for [`MatchError::Internal`]).
pub fn error_to_wire_value(err: MatchError) -> Result<Value, MatchError> {
    let mut members = Vec::with_capacity(4);
    members.push((
        String::from("code"),
        Value::String(String::from(err.code())),
    ));
    members.push((
        String::from("protocolCode"),
        Value::String(String::from(err.protocol_error_code().as_str())),
    ));
    if let Some(kind) = err.ts_kind() {
        members.push((
            String::from("tsKind"),
            Value::String(String::from(kind.as_str())),
        ));
    }
    if let Some(message) = err.ts_message() {
        members.push((
            String::from("tsMessage"),
            Value::String(String::from(message)),
        ));
    }
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| MatchError::Internal)
}
