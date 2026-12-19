//! `cycles.*` (CR-PROTO-0004) and `local.match` (CR-PROTO-0005) operations.

use super::{bad, json_i64, In, R};
use crate::protocol::Answer;
use classrupted_codec::{Object, Value as CValue};
use classrupted_crypto::Sha256Hasher;
use classrupted_matching::cycle::{
    canonical_ring as ring_of, cycle_key as key_of, discover_cycles_with, MatchEdge, MatchError,
    MatchLimits, MatchOptions, MatchResult, MonotonicClock, ProtocolRanking,
};
use classrupted_matching::local::{match_local_candidates_value, UnicodeNfc};
use serde_json::{json, Map, Value};

fn match_err(e: MatchError) -> Answer {
    let mut extra = Map::new();
    // `MUTINY_INTERNAL` has no TypeScript message: report its code.
    extra.insert("message".into(), json!(e.ts_message().unwrap_or(e.code())));
    Answer::err_with(e.code(), extra)
}

fn edge_of(v: &Value) -> R<MatchEdge> {
    let i = In(v);
    Ok(MatchEdge {
        giver_id: i.str("giverId")?.to_owned(),
        receiver_id: i.str("receiverId")?.to_owned(),
        inventory_item_id: i.str("inventoryItemId")?.to_owned(),
        listing_cid: i.str("listingCid")?.to_owned(),
        want_cid: i.str("wantCid")?.to_owned(),
        receiver_offering_listing_cid: i.opt_str("receiverOfferingListingCid")?.map(str::to_owned),
        value_minor: i.str("valueMinor")?.to_owned(),
        currency: i.str("currency")?.to_owned(),
        distance_bucket: i.i64("distanceBucket")?,
        want_created_at: i.i64("wantCreatedAt")?,
    })
}

fn edges_of(a: &[Value]) -> R<Vec<MatchEdge>> {
    a.iter().map(edge_of).collect()
}

fn edge_json(e: &MatchEdge) -> Value {
    let mut m = Map::new();
    m.insert("giverId".into(), json!(e.giver_id));
    m.insert("receiverId".into(), json!(e.receiver_id));
    m.insert("inventoryItemId".into(), json!(e.inventory_item_id));
    m.insert("listingCid".into(), json!(e.listing_cid));
    m.insert("wantCid".into(), json!(e.want_cid));
    if let Some(c) = &e.receiver_offering_listing_cid {
        m.insert("receiverOfferingListingCid".into(), json!(c));
    }
    m.insert("valueMinor".into(), json!(e.value_minor));
    m.insert("currency".into(), json!(e.currency));
    m.insert("distanceBucket".into(), json!(e.distance_bucket));
    m.insert("wantCreatedAt".into(), json!(e.want_created_at));
    Value::Object(m)
}

fn result_json(r: &MatchResult) -> Value {
    let suggestions: Vec<Value> = r
        .suggestions
        .iter()
        .map(|x| {
            json!({
                "legs": x.legs.iter().map(edge_json).collect::<Vec<_>>(),
                "cycleKey": x.cycle_key,
                "score": {
                    "participants": x.score.participants,
                    "imbalancePermille": x.score.imbalance_permille,
                    "maxDistanceBucket": x.score.max_distance_bucket,
                    "oldestWantAgeDays": x.score.oldest_want_age_days,
                },
            })
        })
        .collect();
    // JSON has one number type: a whole duration is written without a fraction.
    let duration = if r.stats.duration_ms.fract() == 0.0 {
        json!(r.stats.duration_ms as i64)
    } else {
        json!(r.stats.duration_ms)
    };
    json!({
        "suggestions": suggestions,
        "inputHash": r.input_hash,
        "stats": {
            "nodes": r.stats.nodes,
            "edges": r.stats.edges,
            "expansions": r.stats.expansions,
            "durationMs": duration,
            "cyclesFound": r.stats.cycles_found,
            "truncated": r.stats.truncated.as_str(),
        },
    })
}

/// The scripted clocks of the vectors (ADAPTER-PROTOCOL.md section "clock descriptors").
struct ScriptClock {
    kind: String,
    step: f64,
    values: Vec<f64>,
    calls: usize,
}

impl ScriptClock {
    fn parse(v: &Value) -> R<Self> {
        let i = In(v);
        let values = match v.get("values") {
            None => Vec::new(),
            Some(a) => a
                .as_array()
                .and_then(|a| a.iter().map(Value::as_f64).collect::<Option<Vec<f64>>>())
                .map_or_else(|| bad("clock `values` is not an array of numbers"), Ok)?,
        };
        let kind = i.str("kind")?.to_owned();
        if !matches!(kind.as_str(), "zero" | "tick" | "list" | "nan" | "infinity") {
            return bad(format!("unknown clock kind `{kind}`"));
        }
        if kind == "list" && values.is_empty() {
            return bad("clock `list` needs at least one value");
        }
        Ok(Self {
            kind,
            step: v.get("step").and_then(Value::as_f64).unwrap_or(0.0),
            values,
            calls: 0,
        })
    }
}

impl MonotonicClock for ScriptClock {
    fn now_ms(&mut self) -> f64 {
        let i = self.calls;
        self.calls += 1;
        match self.kind.as_str() {
            // `tick`: 0, step, 2*step, ... (the TypeScript `(t += step) - step`).
            "tick" => self.step * i as f64,
            // `list`: the i-th value, then the last one forever.
            "list" => self
                .values
                .get(i)
                .or_else(|| self.values.last())
                .copied()
                .unwrap_or(0.0),
            "nan" => f64::NAN,
            "infinity" => f64::INFINITY,
            _ => 0.0,
        }
    }
}

pub(super) fn discover(i: In<'_>) -> R<Answer> {
    let edges = edges_of(i.arr("edges")?)?;
    let empty = Map::new();
    let o = match i.0.get("options") {
        None => &empty,
        Some(v) => match v.as_object() {
            Some(o) => o,
            None => return bad("`options` is not an object"),
        },
    };
    let opt = |k: &str| -> R<Option<i64>> {
        match o.get(k) {
            None => Ok(None),
            Some(v) => match json_i64(v) {
                Some(n) => Ok(Some(n)),
                None => bad(format!("option `{k}` is not an integer")),
            },
        }
    };
    let local_principal = match o.get("localPrincipal") {
        None => None,
        Some(Value::String(s)) => Some(s.as_str()),
        Some(_) => return bad("option `localPrincipal` is not a string"),
    };
    let options = MatchOptions {
        now: i.i64("now")?,
        local_principal,
        lmax: opt("lmax")?,
        expansion_budget: opt("expansionBudget")?,
        time_budget_ms: opt("timeBudgetMs")?,
        max_suggestions: opt("maxSuggestions")?,
    };
    let mut clock = ScriptClock::parse(i.val("clock")?)?;
    Ok(
        match discover_cycles_with(
            &edges,
            &options,
            &MatchLimits::PROTOCOL_DEFAULT,
            &mut clock,
            &Sha256Hasher,
            &ProtocolRanking,
        ) {
            Ok(r) => Answer::ok(result_json(&r)),
            Err(e) => match_err(e),
        },
    )
}

pub(super) fn canonical_ring(i: In<'_>) -> R<Answer> {
    let legs = edges_of(i.arr("legs")?)?;
    Ok(match ring_of(&legs, &MatchLimits::PROTOCOL_DEFAULT) {
        Ok(ring) => Answer::ok(json!({ "ring": ring.iter().map(edge_json).collect::<Vec<_>>() })),
        Err(e) => match_err(e),
    })
}

pub(super) fn cycle_key(i: In<'_>) -> R<Answer> {
    let legs = edges_of(i.arr("legs")?)?;
    Ok(
        match key_of(&legs, &MatchLimits::PROTOCOL_DEFAULT, &Sha256Hasher) {
            Ok(key) => Answer::ok(json!({ "key": key })),
            Err(e) => match_err(e),
        },
    )
}

fn to_value(j: &Value) -> R<CValue> {
    Ok(match j {
        Value::Null => CValue::Null,
        Value::Bool(b) => CValue::Bool(*b),
        Value::Number(n) => match n.as_f64() {
            Some(f) => CValue::Number(f),
            None => return bad("number out of range"),
        },
        Value::String(s) => CValue::String(s.clone()),
        Value::Array(a) => CValue::Array(a.iter().map(to_value).collect::<R<Vec<_>>>()?),
        Value::Object(o) => {
            let members = o
                .iter()
                .map(|(k, v)| Ok((k.clone(), to_value(v)?)))
                .collect::<R<Vec<_>>>()?;
            match Object::from_members(members) {
                Ok(o) => CValue::Object(o),
                Err(_) => return bad("duplicate object member"),
            }
        }
    })
}

pub(super) fn local_match(i: In<'_>) -> R<Answer> {
    let criteria = to_value(i.val("criteria")?)?;
    let candidates = to_value(i.val("candidates")?)?;
    let options = to_value(i.val("options")?)?;
    let cancelled = i.bool_or("cancelled", false)?;
    Ok(
        match match_local_candidates_value(
            &criteria,
            &candidates,
            &options,
            &cancelled,
            &UnicodeNfc,
        ) {
            Ok(v) => {
                let items: Vec<Value> = v
                    .into_iter()
                    .map(|s| {
                        json!({
                            "ownerId": s.owner_id,
                            "listingId": s.listing_id,
                            "revision": s.revision,
                            "cid": s.cid,
                        })
                    })
                    .collect();
                Answer::ok(json!({ "value": items }))
            }
            Err(e) => Answer::err(e.code()),
        },
    )
}
