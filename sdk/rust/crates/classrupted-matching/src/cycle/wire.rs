//! Deterministic, dependency-free wire conversions between [`classrupted_codec::Value`] (and RFC
//! 8785 JCS canonical JSON) and cycle discovery types.
//!
//! Uses no `serde` dependency and matches the TypeScript camelCase wire shape of
//! `packages/mutiny/src/cycle_matching/index.ts`.

use super::discover::MatchResult;
use super::edge::{validate_edge, MatchEdge};
use super::error::MatchError;
use super::limits::{in_range, MatchLimits, MatchOptions, MAX_SAFE_INTEGER};
use super::policy::CycleScore;
use super::select::CycleSuggestion;
use super::weighted::{CycleExplanation, CycleFilterPolicy, LegExplanation, WeightedRankingPolicy};
use alloc::format;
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
const SCORE_KEYS: &[&str] = &[
    "participants",
    "imbalancePermille",
    "maxDistanceBucket",
    "oldestWantAgeDays",
];
const OPTIONS_KEYS: &[&str] = &[
    "now",
    "localPrincipal",
    "lmax",
    "expansionBudget",
    "timeBudgetMs",
    "maxSuggestions",
];
const WEIGHTED_POLICY_KEYS: &[&str] = &[
    "participantsWeight",
    "imbalanceWeight",
    "distanceWeight",
    "ageWeight",
    "imbalanceQuantum",
];
const FILTER_POLICY_KEYS: &[&str] = &[
    "maxImbalancePermille",
    "maxDistanceBucket",
    "minParticipants",
    "maxParticipants",
    "requiredCurrency",
];
const LEG_EXPLANATION_KEYS: &[&str] = &[
    "legIndex",
    "outgoingMinor",
    "incomingMinor",
    "imbalancePermille",
    "distanceBucket",
    "wantAgeDays",
];
const CYCLE_EXPLANATION_KEYS: &[&str] = &[
    "score",
    "legs",
    "worstImbalanceLegIndex",
    "maxDistanceLegIndex",
    "oldestWantLegIndex",
    "totalValueMinor",
];

fn safe_i64(v: &Value) -> Option<i64> {
    let n = v.as_f64()?;
    let limit = MAX_SAFE_INTEGER as f64;
    if !(-limit..=limit).contains(&n) {
        return None;
    }
    let i = n as i64;
    (i as f64 == n).then_some(i)
}

fn safe_u32(v: &Value) -> Option<u32> {
    u32::try_from(safe_i64(v)?).ok()
}

fn safe_u64(v: &Value) -> Option<u64> {
    u64::try_from(safe_i64(v)?).ok()
}

fn safe_usize(v: &Value) -> Option<usize> {
    usize::try_from(safe_i64(v)?).ok()
}

fn i64_to_safe_f64(v: i64) -> Option<f64> {
    (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER)
        .contains(&v)
        .then_some(v as f64)
}

fn u64_to_safe_f64(v: u64) -> Option<f64> {
    (v <= MAX_SAFE_INTEGER as u64).then_some(v as f64)
}

fn usize_to_safe_f64(v: usize) -> Option<f64> {
    let as_u64 = u64::try_from(v).ok()?;
    u64_to_safe_f64(as_u64)
}

fn parse_u128_decimal(s: &str) -> Option<u128> {
    let bytes = s.as_bytes();
    if bytes.is_empty() {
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

fn parse_currency_code(s: &str) -> Option<[u8; 3]> {
    match s.as_bytes() {
        [a, b, c] if a.is_ascii_uppercase() && b.is_ascii_uppercase() && c.is_ascii_uppercase() => {
            Some([*a, *b, *c])
        }
        _ => None,
    }
}

fn check_allowed_keys(obj: &Object, allowed: &[&str], err: MatchError) -> Result<(), MatchError> {
    for key in obj.keys() {
        if !allowed.contains(&key) {
            return Err(err);
        }
    }
    Ok(())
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

/// Strictly decodes a [`MatchEdge`] from a [`classrupted_codec::Value`] object, validating it
/// against an explicit `now` timestamp and tightened [`MatchLimits`].
///
/// Rejects invalid `now`, non-objects, unknown members, missing required members, non-string
/// `receiverOfferingListingCid`, non-safe integers, and protocol field violations under
/// `limits.clamped()`.
pub fn edge_from_value_with_limits(
    value: &Value,
    now: i64,
    limits: &MatchLimits,
) -> Result<MatchEdge, MatchError> {
    if !in_range(now, 0, MAX_SAFE_INTEGER) {
        return Err(MatchError::InvalidNow);
    }
    let limits = limits.clamped();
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
    validate_edge(&edge, now, &limits)?;
    Ok(edge)
}

/// Strictly decodes a [`MatchEdge`] from a [`classrupted_codec::Value`] object.
///
/// Rejects non-objects, unknown members, missing required members, non-string `receiverOfferingListingCid`,
/// non-safe integers, and protocol field violations (against `now = MAX_SAFE_INTEGER` and
/// [`MatchLimits::PROTOCOL_DEFAULT`]).
pub fn edge_from_value(value: &Value) -> Result<MatchEdge, MatchError> {
    edge_from_value_with_limits(value, MAX_SAFE_INTEGER, &MatchLimits::PROTOCOL_DEFAULT)
}

/// Converts [`MatchOptions`] into a [`classrupted_codec::Value`] object using camelCase wire keys.
///
/// Omits optional fields when `None`.
pub fn match_options_to_value(options: &MatchOptions<'_>) -> Result<Value, MatchError> {
    if !in_range(options.now, 0, MAX_SAFE_INTEGER) {
        return Err(MatchError::InvalidNow);
    }
    let mut members: Vec<(String, Value)> = Vec::with_capacity(6);
    members.push((String::from("now"), Value::Number(options.now as f64)));
    if let Some(principal) = options.local_principal {
        members.push((
            String::from("localPrincipal"),
            Value::String(String::from(principal)),
        ));
    }
    if let Some(lmax) = options.lmax {
        let n = i64_to_safe_f64(lmax).ok_or(MatchError::InvalidLmax)?;
        members.push((String::from("lmax"), Value::Number(n)));
    }
    if let Some(expansion_budget) = options.expansion_budget {
        let n = i64_to_safe_f64(expansion_budget).ok_or(MatchError::InvalidExpansionBudget)?;
        members.push((String::from("expansionBudget"), Value::Number(n)));
    }
    if let Some(time_budget_ms) = options.time_budget_ms {
        let n = i64_to_safe_f64(time_budget_ms).ok_or(MatchError::InvalidTimeBudget)?;
        members.push((String::from("timeBudgetMs"), Value::Number(n)));
    }
    if let Some(max_suggestions) = options.max_suggestions {
        let n = i64_to_safe_f64(max_suggestions).ok_or(MatchError::InvalidSuggestionLimit)?;
        members.push((String::from("maxSuggestions"), Value::Number(n)));
    }
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| MatchError::Internal)
}

/// Strictly decodes [`MatchOptions`] from a [`classrupted_codec::Value`] object, validating
/// every option against `limits.clamped()`.
///
/// `local_principal` borrows directly from `value` without allocating.
pub fn match_options_from_value_with_limits<'a>(
    value: &'a Value,
    limits: &MatchLimits,
) -> Result<MatchOptions<'a>, MatchError> {
    let obj = value.as_object().ok_or(MatchError::InvalidNow)?;
    check_allowed_keys(obj, OPTIONS_KEYS, MatchError::InvalidNow)?;

    let now = obj
        .get("now")
        .and_then(safe_i64)
        .ok_or(MatchError::InvalidNow)?;
    let local_principal = match obj.get("localPrincipal") {
        None => None,
        Some(v) => Some(v.as_str().ok_or(MatchError::InvalidLocalPrincipal)?),
    };
    let lmax = match obj.get("lmax") {
        None => None,
        Some(v) => Some(safe_i64(v).ok_or(MatchError::InvalidLmax)?),
    };
    let expansion_budget = match obj.get("expansionBudget") {
        None => None,
        Some(v) => Some(safe_i64(v).ok_or(MatchError::InvalidExpansionBudget)?),
    };
    let time_budget_ms = match obj.get("timeBudgetMs") {
        None => None,
        Some(v) => Some(safe_i64(v).ok_or(MatchError::InvalidTimeBudget)?),
    };
    let max_suggestions = match obj.get("maxSuggestions") {
        None => None,
        Some(v) => Some(safe_i64(v).ok_or(MatchError::InvalidSuggestionLimit)?),
    };

    let opts = MatchOptions {
        now,
        local_principal,
        lmax,
        expansion_budget,
        time_budget_ms,
        max_suggestions,
    };
    let _ = opts.resolve(limits)?;
    Ok(opts)
}

/// Strictly decodes [`MatchOptions`] from a [`classrupted_codec::Value`] object against
/// [`MatchLimits::PROTOCOL_DEFAULT`].
pub fn match_options_from_value<'a>(value: &'a Value) -> Result<MatchOptions<'a>, MatchError> {
    match_options_from_value_with_limits(value, &MatchLimits::PROTOCOL_DEFAULT)
}

/// Serializes [`MatchOptions`] to deterministic RFC 8785 JCS canonical JSON.
pub fn match_options_to_canonical_json(options: &MatchOptions<'_>) -> Result<String, MatchError> {
    let val = match_options_to_value(options)?;
    canonicalize(&val, &CanonOptions::default()).map_err(|_| MatchError::Internal)
}

/// Converts a [`WeightedRankingPolicy`] into a [`classrupted_codec::Value`] object using
/// camelCase wire keys.
pub fn weighted_policy_to_value(policy: &WeightedRankingPolicy) -> Result<Value, MatchError> {
    let participants_weight =
        i64_to_safe_f64(policy.participants_weight).ok_or(MatchError::InvalidSuggestionLimit)?;
    let imbalance_weight =
        i64_to_safe_f64(policy.imbalance_weight).ok_or(MatchError::InvalidEdgeMoney)?;
    let distance_weight =
        i64_to_safe_f64(policy.distance_weight).ok_or(MatchError::InvalidDistanceBucket)?;
    let age_weight = i64_to_safe_f64(policy.age_weight).ok_or(MatchError::InvalidWantTimestamp)?;
    let members = alloc::vec![
        (
            String::from("participantsWeight"),
            Value::Number(participants_weight),
        ),
        (
            String::from("imbalanceWeight"),
            Value::Number(imbalance_weight),
        ),
        (
            String::from("distanceWeight"),
            Value::Number(distance_weight),
        ),
        (String::from("ageWeight"), Value::Number(age_weight)),
        (
            String::from("imbalanceQuantum"),
            Value::Number(f64::from(policy.imbalance_quantum)),
        ),
    ];
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| MatchError::Internal)
}

/// Strictly decodes a [`WeightedRankingPolicy`] from a [`classrupted_codec::Value`] object.
///
/// Missing fields fall back to [`WeightedRankingPolicy::DEFAULT`]; unknown keys, non-objects,
/// non-integer numbers, and out-of-safe-integer values are rejected.
pub fn weighted_policy_from_value(value: &Value) -> Result<WeightedRankingPolicy, MatchError> {
    let obj = value
        .as_object()
        .ok_or(MatchError::InvalidSuggestionLimit)?;
    check_allowed_keys(
        obj,
        WEIGHTED_POLICY_KEYS,
        MatchError::InvalidSuggestionLimit,
    )?;
    let defaults = WeightedRankingPolicy::DEFAULT;

    let participants_weight = match obj.get("participantsWeight") {
        None => defaults.participants_weight,
        Some(v) => safe_i64(v).ok_or(MatchError::InvalidSuggestionLimit)?,
    };
    let imbalance_weight = match obj.get("imbalanceWeight") {
        None => defaults.imbalance_weight,
        Some(v) => safe_i64(v).ok_or(MatchError::InvalidEdgeMoney)?,
    };
    let distance_weight = match obj.get("distanceWeight") {
        None => defaults.distance_weight,
        Some(v) => safe_i64(v).ok_or(MatchError::InvalidDistanceBucket)?,
    };
    let age_weight = match obj.get("ageWeight") {
        None => defaults.age_weight,
        Some(v) => safe_i64(v).ok_or(MatchError::InvalidWantTimestamp)?,
    };
    let imbalance_quantum = match obj.get("imbalanceQuantum") {
        None => defaults.imbalance_quantum,
        Some(v) => safe_u32(v).ok_or(MatchError::InvalidEdgeMoney)?,
    };
    Ok(WeightedRankingPolicy {
        participants_weight,
        imbalance_weight,
        distance_weight,
        age_weight,
        imbalance_quantum,
    })
}

/// Serializes a [`WeightedRankingPolicy`] to deterministic RFC 8785 JCS canonical JSON.
pub fn weighted_policy_to_canonical_json(
    policy: &WeightedRankingPolicy,
) -> Result<String, MatchError> {
    let val = weighted_policy_to_value(policy)?;
    canonicalize(&val, &CanonOptions::default()).map_err(|_| MatchError::Internal)
}

/// Converts a [`CycleFilterPolicy`] into a [`classrupted_codec::Value`] object using camelCase
/// wire keys. Omits fields that are `None`.
pub fn cycle_filter_policy_to_value(policy: &CycleFilterPolicy) -> Result<Value, MatchError> {
    let mut members: Vec<(String, Value)> = Vec::with_capacity(5);
    if let Some(v) = policy.max_imbalance_permille {
        members.push((
            String::from("maxImbalancePermille"),
            Value::Number(f64::from(v)),
        ));
    }
    if let Some(v) = policy.max_distance_bucket {
        members.push((
            String::from("maxDistanceBucket"),
            Value::Number(f64::from(v)),
        ));
    }
    if let Some(v) = policy.min_participants {
        members.push((String::from("minParticipants"), Value::Number(f64::from(v))));
    }
    if let Some(v) = policy.max_participants {
        members.push((String::from("maxParticipants"), Value::Number(f64::from(v))));
    }
    if let Some(cur) = policy.required_currency {
        let s = core::str::from_utf8(&cur).map_err(|_| MatchError::InvalidEdgeMoney)?;
        if parse_currency_code(s).is_none() {
            return Err(MatchError::InvalidEdgeMoney);
        }
        members.push((
            String::from("requiredCurrency"),
            Value::String(String::from(s)),
        ));
    }
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| MatchError::Internal)
}

/// Strictly decodes a [`CycleFilterPolicy`] from a [`classrupted_codec::Value`] object.
///
/// Rejects non-objects, unknown keys, invalid integer bounds, and non-`^[A-Z]{3}$` currency codes.
pub fn cycle_filter_policy_from_value(value: &Value) -> Result<CycleFilterPolicy, MatchError> {
    let obj = value
        .as_object()
        .ok_or(MatchError::InvalidSuggestionLimit)?;
    check_allowed_keys(obj, FILTER_POLICY_KEYS, MatchError::InvalidSuggestionLimit)?;

    let max_imbalance_permille = match obj.get("maxImbalancePermille") {
        None => None,
        Some(v) => Some(safe_u32(v).ok_or(MatchError::InvalidEdgeMoney)?),
    };
    let max_distance_bucket = match obj.get("maxDistanceBucket") {
        None => None,
        Some(v) => Some(safe_u32(v).ok_or(MatchError::InvalidDistanceBucket)?),
    };
    let min_participants = match obj.get("minParticipants") {
        None => None,
        Some(v) => Some(safe_u32(v).ok_or(MatchError::InvalidRingLength)?),
    };
    let max_participants = match obj.get("maxParticipants") {
        None => None,
        Some(v) => Some(safe_u32(v).ok_or(MatchError::InvalidRingLength)?),
    };
    let required_currency = match obj.get("requiredCurrency") {
        None => None,
        Some(v) => {
            let s = v.as_str().ok_or(MatchError::InvalidEdgeMoney)?;
            Some(parse_currency_code(s).ok_or(MatchError::InvalidEdgeMoney)?)
        }
    };
    Ok(CycleFilterPolicy {
        max_imbalance_permille,
        max_distance_bucket,
        min_participants,
        max_participants,
        required_currency,
    })
}

/// Serializes a [`CycleFilterPolicy`] to deterministic RFC 8785 JCS canonical JSON.
pub fn cycle_filter_policy_to_canonical_json(
    policy: &CycleFilterPolicy,
) -> Result<String, MatchError> {
    let val = cycle_filter_policy_to_value(policy)?;
    canonicalize(&val, &CanonOptions::default()).map_err(|_| MatchError::Internal)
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

/// Strictly decodes a [`CycleScore`] from a [`classrupted_codec::Value`] object.
pub fn score_from_value(value: &Value) -> Result<CycleScore, MatchError> {
    let obj = value.as_object().ok_or(MatchError::InvalidRingLength)?;
    check_allowed_keys(obj, SCORE_KEYS, MatchError::InvalidRingLength)?;

    let participants = obj
        .get("participants")
        .and_then(safe_u32)
        .ok_or(MatchError::InvalidRingLength)?;
    let imbalance_permille = obj
        .get("imbalancePermille")
        .and_then(safe_u32)
        .ok_or(MatchError::InvalidEdgeMoney)?;
    let max_distance_bucket = obj
        .get("maxDistanceBucket")
        .and_then(safe_u32)
        .ok_or(MatchError::InvalidDistanceBucket)?;
    let oldest_want_age_days = obj
        .get("oldestWantAgeDays")
        .and_then(safe_u64)
        .ok_or(MatchError::InvalidWantTimestamp)?;
    Ok(CycleScore {
        participants,
        imbalance_permille,
        max_distance_bucket,
        oldest_want_age_days,
    })
}

/// Converts a [`LegExplanation`] into a [`classrupted_codec::Value`] object.
///
/// Exact `u128` minor-unit values (`outgoingMinor`, `incomingMinor`) are encoded as canonical
/// unsigned decimal strings so 30-digit amounts survive JSON roundtrips without IEEE-754 loss.
pub fn leg_explanation_to_value(leg: &LegExplanation) -> Result<Value, MatchError> {
    let leg_index = usize_to_safe_f64(leg.leg_index).ok_or(MatchError::InvalidRingLength)?;
    let want_age_days =
        u64_to_safe_f64(leg.want_age_days).ok_or(MatchError::InvalidWantTimestamp)?;
    let members = alloc::vec![
        (String::from("legIndex"), Value::Number(leg_index)),
        (
            String::from("outgoingMinor"),
            Value::String(format!("{}", leg.outgoing_minor)),
        ),
        (
            String::from("incomingMinor"),
            Value::String(format!("{}", leg.incoming_minor)),
        ),
        (
            String::from("imbalancePermille"),
            Value::Number(f64::from(leg.imbalance_permille)),
        ),
        (
            String::from("distanceBucket"),
            Value::Number(f64::from(leg.distance_bucket)),
        ),
        (String::from("wantAgeDays"), Value::Number(want_age_days)),
    ];
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| MatchError::Internal)
}

/// Strictly decodes a [`LegExplanation`] from a [`classrupted_codec::Value`] object.
pub fn leg_explanation_from_value(value: &Value) -> Result<LegExplanation, MatchError> {
    let obj = value.as_object().ok_or(MatchError::InvalidRingLength)?;
    check_allowed_keys(obj, LEG_EXPLANATION_KEYS, MatchError::InvalidRingLength)?;

    let leg_index = obj
        .get("legIndex")
        .and_then(safe_usize)
        .ok_or(MatchError::InvalidRingLength)?;
    let outgoing_minor =
        parse_u128_decimal(req_str(obj, "outgoingMinor", MatchError::InvalidEdgeMoney)?)
            .ok_or(MatchError::InvalidEdgeMoney)?;
    let incoming_minor =
        parse_u128_decimal(req_str(obj, "incomingMinor", MatchError::InvalidEdgeMoney)?)
            .ok_or(MatchError::InvalidEdgeMoney)?;
    let imbalance_permille = obj
        .get("imbalancePermille")
        .and_then(safe_u32)
        .ok_or(MatchError::InvalidEdgeMoney)?;
    let distance_bucket = obj
        .get("distanceBucket")
        .and_then(safe_u32)
        .ok_or(MatchError::InvalidDistanceBucket)?;
    let want_age_days = obj
        .get("wantAgeDays")
        .and_then(safe_u64)
        .ok_or(MatchError::InvalidWantTimestamp)?;
    Ok(LegExplanation {
        leg_index,
        outgoing_minor,
        incoming_minor,
        imbalance_permille,
        distance_bucket,
        want_age_days,
    })
}

/// Converts a [`CycleExplanation`] into a [`classrupted_codec::Value`] object.
///
/// Exact `u128` minor-unit totals and per-leg amounts are encoded as canonical decimal strings.
pub fn cycle_explanation_to_value(explanation: &CycleExplanation) -> Result<Value, MatchError> {
    let score = score_to_value(&explanation.score)?;
    let legs = explanation
        .legs
        .iter()
        .map(leg_explanation_to_value)
        .collect::<Result<Vec<_>, _>>()?;
    let worst_imbalance = usize_to_safe_f64(explanation.worst_imbalance_leg_index)
        .ok_or(MatchError::InvalidRingLength)?;
    let max_distance = usize_to_safe_f64(explanation.max_distance_leg_index)
        .ok_or(MatchError::InvalidRingLength)?;
    let oldest_want = usize_to_safe_f64(explanation.oldest_want_leg_index)
        .ok_or(MatchError::InvalidRingLength)?;
    let members = alloc::vec![
        (String::from("score"), score),
        (String::from("legs"), Value::Array(legs)),
        (
            String::from("worstImbalanceLegIndex"),
            Value::Number(worst_imbalance),
        ),
        (
            String::from("maxDistanceLegIndex"),
            Value::Number(max_distance),
        ),
        (
            String::from("oldestWantLegIndex"),
            Value::Number(oldest_want),
        ),
        (
            String::from("totalValueMinor"),
            Value::String(format!("{}", explanation.total_value_minor)),
        ),
    ];
    Object::from_members(members)
        .map(Value::Object)
        .map_err(|_| MatchError::Internal)
}

/// Strictly decodes a [`CycleExplanation`] from a [`classrupted_codec::Value`] object.
///
/// Enforces `legs.len() >= 2`, `score.participants == legs.len()`, and in-bounds bottleneck leg
/// indices.
pub fn cycle_explanation_from_value(value: &Value) -> Result<CycleExplanation, MatchError> {
    let obj = value.as_object().ok_or(MatchError::InvalidRingLength)?;
    check_allowed_keys(obj, CYCLE_EXPLANATION_KEYS, MatchError::InvalidRingLength)?;

    let score = score_from_value(obj.get("score").ok_or(MatchError::InvalidRingLength)?)?;
    let raw_legs = obj
        .get("legs")
        .and_then(Value::as_array)
        .ok_or(MatchError::InvalidRingLength)?;
    if raw_legs.len() < 2 || u32::try_from(raw_legs.len()).ok() != Some(score.participants) {
        return Err(MatchError::InvalidRingLength);
    }
    let legs = raw_legs
        .iter()
        .map(leg_explanation_from_value)
        .collect::<Result<Vec<_>, _>>()?;
    let n = legs.len();
    let worst_imbalance_leg_index = obj
        .get("worstImbalanceLegIndex")
        .and_then(safe_usize)
        .filter(|&i| i < n)
        .ok_or(MatchError::InvalidRingLength)?;
    let max_distance_leg_index = obj
        .get("maxDistanceLegIndex")
        .and_then(safe_usize)
        .filter(|&i| i < n)
        .ok_or(MatchError::InvalidRingLength)?;
    let oldest_want_leg_index = obj
        .get("oldestWantLegIndex")
        .and_then(safe_usize)
        .filter(|&i| i < n)
        .ok_or(MatchError::InvalidRingLength)?;
    let total_value_minor = parse_u128_decimal(req_str(
        obj,
        "totalValueMinor",
        MatchError::InvalidEdgeMoney,
    )?)
    .ok_or(MatchError::InvalidEdgeMoney)?;

    Ok(CycleExplanation {
        score,
        legs,
        worst_imbalance_leg_index,
        max_distance_leg_index,
        oldest_want_leg_index,
        total_value_minor,
    })
}

/// Serializes a [`CycleExplanation`] to deterministic RFC 8785 JCS canonical JSON.
pub fn cycle_explanation_to_canonical_json(
    explanation: &CycleExplanation,
) -> Result<String, MatchError> {
    let val = cycle_explanation_to_value(explanation)?;
    canonicalize(&val, &CanonOptions::default()).map_err(|_| MatchError::Internal)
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
