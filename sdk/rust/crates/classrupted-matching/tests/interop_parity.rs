//! Interoperability, reusable IR, incremental delta, cancellation, expiry, and deterministic wire
//! parity tests for `classrupted-matching`.
//!
//! Covers:
//! - All 806 cycle vectors (`cycle-discovery.json`) through `PreparedGraph` vs `discover_cycles_with`
//! - Incremental `PreparedGraph::apply_delta` parity against full `discover_cycles_with` (proptest)
//! - Advancing `now` O(1) timestamp validation and `CycleCancellation` cooperative stop
//! - All local matcher vectors (`local-matcher.json`) through `PreparedCandidates` and
//!   `match_local_candidates_with_expiry_value` vs `match_local_candidates_value`
//! - Deterministic `cycle::wire` roundtrips and RFC 8785 JCS canonical JSON output (proptest)
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use classrupted_codec::{canonicalize, parse_strict, CanonOptions, Object, ParseOptions, Value};
use classrupted_crypto::Sha256Hasher;
use classrupted_matching::cycle::{
    discover_cycles_with, edge_from_value, edge_to_value, error_to_wire_value,
    result_to_canonical_json, result_to_value, score_to_value, suggestion_to_value,
    CancelableMatchResult, CycleCancellation, CycleScore, GraphDelta, MatchEdge, MatchError,
    MatchLimits, MatchOptions, MatchResult, MonotonicClock, PreparedGraph, ProtocolRanking,
};
use classrupted_matching::local::{
    match_local_candidates_value, match_local_candidates_with_expiry,
    match_local_candidates_with_expiry_value, LocalMatchError, LocalMatchOptions, NeverCancelled,
    PreparedCandidates, TextNormalizer,
};
use proptest::prelude::*;
use serde_json::Value as J;
use std::collections::HashSet;
use std::sync::atomic::{AtomicUsize, Ordering};
use unicode_normalization::UnicodeNormalization;

const CYCLE_VECTORS: &str =
    include_str!("../../../../../protocol/test-vectors/matching/cycle-discovery.json");
const LOCAL_VECTORS: &str =
    include_str!("../../../../../protocol/test-vectors/blindmatch/local-matcher.json");

struct TestNfc;

impl TextNormalizer for TestNfc {
    fn nfc(&self, s: &str) -> String {
        s.nfc().collect()
    }
    fn is_nfc(&self, s: &str) -> bool {
        unicode_normalization::is_nfc(s)
    }
}

fn int(v: &J) -> i64 {
    v.as_i64().unwrap_or_else(|| panic!("not an i64: {v}"))
}

fn s(v: &J) -> String {
    v.as_str().unwrap().to_owned()
}

fn edge_from_json(v: &J) -> MatchEdge {
    MatchEdge {
        giver_id: s(&v["giverId"]),
        receiver_id: s(&v["receiverId"]),
        inventory_item_id: s(&v["inventoryItemId"]),
        listing_cid: s(&v["listingCid"]),
        want_cid: s(&v["wantCid"]),
        receiver_offering_listing_cid: v.get("receiverOfferingListingCid").map(s),
        value_minor: s(&v["valueMinor"]),
        currency: s(&v["currency"]),
        distance_bucket: int(&v["distanceBucket"]),
        want_created_at: int(&v["wantCreatedAt"]),
    }
}

fn edges_of(spec: &J) -> Vec<MatchEdge> {
    if let Some(arr) = spec.as_array() {
        return arr.iter().map(edge_from_json).collect();
    }
    let template = spec["template"].as_object().unwrap();
    let fill = |g: &str, r: &str| -> MatchEdge {
        let sub = |key: &str| -> String {
            template[key]
                .as_str()
                .unwrap()
                .replace("{g}", g)
                .replace("{r}", r)
        };
        MatchEdge {
            giver_id: sub("giverId"),
            receiver_id: sub("receiverId"),
            inventory_item_id: sub("inventoryItemId"),
            listing_cid: sub("listingCid"),
            want_cid: sub("wantCid"),
            receiver_offering_listing_cid: template
                .get("receiverOfferingListingCid")
                .map(|_| sub("receiverOfferingListingCid")),
            value_minor: sub("valueMinor"),
            currency: sub("currency"),
            distance_bucket: int(&template["distanceBucket"]),
            want_created_at: int(&template["wantCreatedAt"]),
        }
    };
    let topo = &spec["topology"];
    let mut out = Vec::new();
    match topo["kind"].as_str().unwrap() {
        "disjoint-pairs" => {
            for i in 0..int(&topo["count"]) {
                out.push(fill(&format!("g{i}"), &format!("r{i}")));
            }
        }
        "circulant" => {
            let nodes = int(&topo["nodes"]);
            for i in 0..nodes {
                for k in 1..=int(&topo["offsets"]) {
                    out.push(fill(
                        &format!("c{i:04}"),
                        &format!("c{:04}", (i + k) % nodes),
                    ));
                }
            }
        }
        "lcg" => {
            let mut state = int(&topo["seed"]) as u32;
            let nodes = int(&topo["nodes"]);
            let want = int(&topo["edges"]) as usize;
            let mut random = || {
                state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                f64::from(state) / 4_294_967_296.0
            };
            let mut seen = HashSet::new();
            while seen.len() < want {
                let from = (random() * nodes as f64).floor() as i64;
                let to = (random() * nodes as f64).floor() as i64;
                if from == to {
                    continue;
                }
                let (g, r) = (format!("p{from:04}"), format!("p{to:04}"));
                if seen.insert(format!("{g}/{r}")) {
                    out.push(fill(&g, &r));
                }
            }
        }
        other => panic!("unknown topology {other}"),
    }
    if let Some(extra) = spec.get("extra").and_then(J::as_array) {
        out.extend(extra.iter().map(edge_from_json));
    }
    out
}

#[derive(Clone)]
struct VectorClock {
    kind: String,
    step: f64,
    values: Vec<f64>,
    calls: usize,
}

impl VectorClock {
    fn from(spec: &J) -> Self {
        Self {
            kind: spec["kind"].as_str().unwrap().to_owned(),
            step: spec.get("step").and_then(J::as_f64).unwrap_or(0.0),
            values: spec
                .get("values")
                .and_then(J::as_array)
                .map(|a| a.iter().map(|x| x.as_f64().unwrap()).collect())
                .unwrap_or_default(),
            calls: 0,
        }
    }
}

impl MonotonicClock for VectorClock {
    fn now_ms(&mut self) -> f64 {
        let i = self.calls;
        self.calls += 1;
        match self.kind.as_str() {
            "zero" => 0.0,
            "tick" => self.step * i as f64,
            "list" => self.values[i.min(self.values.len() - 1)],
            "nan" => f64::NAN,
            "infinity" => f64::INFINITY,
            other => panic!("unknown clock {other}"),
        }
    }
}

fn to_codec_value(j: &J) -> Value {
    match j {
        J::Null => Value::Null,
        J::Bool(b) => Value::Bool(*b),
        J::Number(n) => Value::Number(n.as_f64().unwrap()),
        J::String(s) => Value::String(s.clone()),
        J::Array(a) => Value::Array(a.iter().map(to_codec_value).collect()),
        J::Object(o) => Value::Object(
            Object::from_members(
                o.iter()
                    .map(|(k, v)| (k.clone(), to_codec_value(v)))
                    .collect(),
            )
            .unwrap(),
        ),
    }
}

fn codec_to_json(v: &Value) -> J {
    match v {
        Value::Null => J::Null,
        Value::Bool(b) => J::Bool(*b),
        Value::Number(n) => {
            if n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0 {
                J::from(*n as i64)
            } else {
                J::from(*n)
            }
        }
        Value::String(s) => J::String(s.clone()),
        Value::Array(a) => J::Array(a.iter().map(codec_to_json).collect()),
        Value::Object(o) => {
            let mut m = serde_json::Map::new();
            for (k, val) in o {
                m.insert(k.clone(), codec_to_json(val));
            }
            J::Object(m)
        }
    }
}

fn assert_result_bit_identical(got: &MatchResult, want: &MatchResult, label: &str) {
    assert_eq!(got.suggestions, want.suggestions, "{label}: suggestions");
    assert_eq!(got.input_hash, want.input_hash, "{label}: input_hash");
    assert_eq!(got.stats.nodes, want.stats.nodes, "{label}: nodes");
    assert_eq!(got.stats.edges, want.stats.edges, "{label}: edges");
    assert_eq!(
        got.stats.expansions, want.stats.expansions,
        "{label}: expansions"
    );
    assert_eq!(
        got.stats.cycles_found, want.stats.cycles_found,
        "{label}: cycles_found"
    );
    assert_eq!(
        got.stats.truncated, want.stats.truncated,
        "{label}: truncated"
    );
    assert_eq!(
        got.stats.duration_ms.to_bits(),
        want.stats.duration_ms.to_bits(),
        "{label}: duration_ms bits"
    );
}

#[test]
fn prepared_graph_matches_discover_cycles_on_all_806_vectors_and_wire_json() {
    let doc: J = serde_json::from_str(CYCLE_VECTORS).unwrap();
    let cases = doc["cases"].as_array().unwrap();
    assert_eq!(cases.len(), doc["caseCount"].as_u64().unwrap() as usize);

    let limits = MatchLimits::PROTOCOL_DEFAULT;
    let mut valid_discover = 0usize;
    let mut invalid_discover = 0usize;

    for case in cases {
        let id = case["id"].as_str().unwrap();
        let input = &case["input"];
        if input["op"] != "discover" {
            continue;
        }
        let edges = edges_of(&input["edges"]);
        let o = &input["options"];
        let opt = |k: &str| o.get(k).map(int);
        let principal = o.get("localPrincipal").map(s);
        let now = int(&input["now"]);
        let options = MatchOptions {
            now,
            local_principal: principal.as_deref(),
            lmax: opt("lmax"),
            expansion_budget: opt("expansionBudget"),
            time_budget_ms: opt("timeBudgetMs"),
            max_suggestions: opt("maxSuggestions"),
        };
        let mut clock_ref = VectorClock::from(&input["clock"]);
        let mut clock_prep = clock_ref.clone();

        let ref_res = discover_cycles_with(
            &edges,
            &options,
            &limits,
            &mut clock_ref,
            &Sha256Hasher,
            &ProtocolRanking,
        );
        match ref_res {
            Ok(want) => {
                valid_discover += 1;
                let prepared = PreparedGraph::from_edges(&edges, now, &limits).unwrap();
                assert!(prepared.estimated_memory_bytes() > 0 || edges.is_empty());
                assert_eq!(prepared.edge_count(), edges.len(), "{id}: edge_count");

                let got = prepared
                    .discover(&options, &limits, &mut clock_prep)
                    .unwrap();
                assert_result_bit_identical(&got, &want, id);
                assert_eq!(clock_prep.calls, clock_ref.calls, "{id}: clock calls");

                // Wire serialization matches the oracle expectation verbatim.
                let wire_val = result_to_value(&got).unwrap();
                let wire_json = codec_to_json(&wire_val);
                assert_eq!(wire_json, case["expect"]["result"], "{id}: wire value");

                // Canonical JSON parses strictly back to the exact same value and is idempotent.
                let canonical = result_to_canonical_json(&got).unwrap();
                let reparsed = parse_strict(&canonical, &ParseOptions::default()).unwrap();
                let recanonical = canonicalize(&reparsed, &CanonOptions::default()).unwrap();
                assert_eq!(canonical, recanonical, "{id}: canonical JSON idempotent");

                // Every edge in every suggestion roundtrips cleanly via cycle::wire.
                for sug in &got.suggestions {
                    let sv = suggestion_to_value(sug).unwrap();
                    let scv = score_to_value(&sug.score).unwrap();
                    assert_eq!(sv.as_object().unwrap().get("score"), Some(&scv));
                    for leg in &sug.legs {
                        let ev = edge_to_value(leg).unwrap();
                        let back = edge_from_value(&ev).unwrap();
                        assert_eq!(&back, leg, "{id}: edge roundtrip");
                    }
                }
            }
            Err(err) => {
                invalid_discover += 1;
                // Invalid clock errors still build a valid graph; graph/edge errors fail build.
                if err == MatchError::InvalidMonotonicClock {
                    let prepared = PreparedGraph::from_edges(&edges, now, &limits).unwrap();
                    let prep_err = prepared
                        .discover(&options, &limits, &mut clock_prep)
                        .unwrap_err();
                    assert_eq!(prep_err, err, "{id}");
                }
            }
        }
    }

    assert!(
        valid_discover > 500,
        "too few valid discover cases: {valid_discover}"
    );
    assert!(invalid_discover > 0, "expected invalid discover cases too");
}

#[test]
fn prepared_graph_tracks_max_want_created_at_across_advancing_and_rewinding_now() {
    let edges = vec![
        MatchEdge {
            giver_id: "a".into(),
            receiver_id: "b".into(),
            inventory_item_id: "i1".into(),
            listing_cid: "lc1".into(),
            want_cid: "wc1".into(),
            receiver_offering_listing_cid: None,
            value_minor: "100".into(),
            currency: "USD".into(),
            distance_bucket: 1,
            want_created_at: 1000,
        },
        MatchEdge {
            giver_id: "b".into(),
            receiver_id: "a".into(),
            inventory_item_id: "i2".into(),
            listing_cid: "lc2".into(),
            want_cid: "wc2".into(),
            receiver_offering_listing_cid: None,
            value_minor: "100".into(),
            currency: "USD".into(),
            distance_bucket: 1,
            want_created_at: 5000,
        },
    ];
    let limits = MatchLimits::PROTOCOL_DEFAULT;
    let prepared = PreparedGraph::from_edges(&edges, 5000, &limits).unwrap();
    assert_eq!(prepared.max_want_created_at(), 5000);
    assert_eq!(prepared.built_now(), 5000);

    // Advancing `now` works and changes oldest_want_age_days and input_hash identically.
    let later = MatchOptions::new(5000 + 3 * 86_400_000);
    let mut c1 = classrupted_matching::cycle::FixedClock(0.0);
    let mut c2 = classrupted_matching::cycle::FixedClock(0.0);
    let got = prepared.discover(&later, &limits, &mut c1).unwrap();
    let want = discover_cycles_with(
        &edges,
        &later,
        &limits,
        &mut c2,
        &Sha256Hasher,
        &ProtocolRanking,
    )
    .unwrap();
    assert_result_bit_identical(&got, &want, "advanced now");
    assert_eq!(got.suggestions[0].score.oldest_want_age_days, 3);

    // Rewinding `now` below max_want_created_at fails in O(1) with InvalidWantTimestamp.
    let earlier = MatchOptions::new(4999);
    let mut c3 = classrupted_matching::cycle::FixedClock(0.0);
    assert_eq!(
        prepared.discover(&earlier, &limits, &mut c3).unwrap_err(),
        MatchError::InvalidWantTimestamp
    );
}

#[test]
fn prepared_graph_cooperative_cancellation_stops_promptly() {
    let mut edges = Vec::new();
    for i in 0..8 {
        for j in 0..8 {
            if i != j {
                edges.push(MatchEdge {
                    giver_id: format!("p{i}"),
                    receiver_id: format!("p{j}"),
                    inventory_item_id: format!("item-{i}-{j}"),
                    listing_cid: format!("lc-{i}-{j}"),
                    want_cid: format!("wc-{i}-{j}"),
                    receiver_offering_listing_cid: None,
                    value_minor: "100".into(),
                    currency: "USD".into(),
                    distance_bucket: 0,
                    want_created_at: 0,
                });
            }
        }
    }
    let limits = MatchLimits::PROTOCOL_DEFAULT;
    let prepared = PreparedGraph::from_edges(&edges, 1000, &limits).unwrap();
    let options = MatchOptions::new(1000);

    // Cancel immediately.
    struct AfterChecks {
        limit: usize,
        checks: AtomicUsize,
    }
    impl CycleCancellation for AfterChecks {
        fn is_cancelled(&self) -> bool {
            self.checks.fetch_add(1, Ordering::Relaxed) >= self.limit
        }
    }

    let immediate = AfterChecks {
        limit: 0,
        checks: AtomicUsize::new(0),
    };
    let mut c0 = classrupted_matching::cycle::FixedClock(0.0);
    assert_eq!(
        prepared
            .discover_with_cancellation(
                &options,
                &limits,
                &mut c0,
                &Sha256Hasher,
                &ProtocolRanking,
                &immediate
            )
            .unwrap(),
        CancelableMatchResult::Cancelled {
            expansions: 0,
            partial_cycles_found: 0,
        }
    );

    // Cancel mid-search.
    let mid = AfterChecks {
        limit: 10,
        checks: AtomicUsize::new(0),
    };
    let mut c1 = classrupted_matching::cycle::FixedClock(0.0);
    match prepared
        .discover_with_cancellation(
            &options,
            &limits,
            &mut c1,
            &Sha256Hasher,
            &ProtocolRanking,
            &mid,
        )
        .unwrap()
    {
        CancelableMatchResult::Cancelled { expansions, .. } => {
            assert!(expansions <= 10, "expected prompt stop, got {expansions}");
        }
        CancelableMatchResult::Completed(_) => panic!("expected cancellation"),
        other => panic!("unexpected outcome: {other:?}"),
    }

    // NeverCancelled via closure produces exact same output as discover().
    let mut c2 = classrupted_matching::cycle::FixedClock(0.0);
    let mut c3 = classrupted_matching::cycle::FixedClock(0.0);
    let full = prepared.discover(&options, &limits, &mut c2).unwrap();
    match prepared
        .discover_with_cancellation(
            &options,
            &limits,
            &mut c3,
            &Sha256Hasher,
            &ProtocolRanking,
            &|| false,
        )
        .unwrap()
    {
        CancelableMatchResult::Completed(res) => assert_result_bit_identical(&res, &full, "never"),
        CancelableMatchResult::Cancelled { .. } => panic!("unexpected cancellation"),
        other => panic!("unexpected outcome: {other:?}"),
    }
}

#[test]
fn prepared_graph_apply_delta_edge_cases_and_invariants() {
    let mk = |g: &str, r: &str, item: &str, ts: i64| MatchEdge {
        giver_id: g.into(),
        receiver_id: r.into(),
        inventory_item_id: item.into(),
        listing_cid: format!("lc-{g}-{r}"),
        want_cid: format!("wc-{g}-{r}"),
        receiver_offering_listing_cid: None,
        value_minor: "100".into(),
        currency: "USD".into(),
        distance_bucket: 0,
        want_created_at: ts,
    };
    let limits = MatchLimits::PROTOCOL_DEFAULT;
    let base = vec![mk("a", "b", "i1", 10), mk("b", "a", "i2", 20)];
    let prep = PreparedGraph::from_edges(&base, 100, &limits).unwrap();

    // Replacing a removed directed edge with the same (giver, receiver) succeeds.
    let replaced = prep
        .apply_delta(&[("a", "b")], &[mk("a", "b", "i9", 50)], 100, &limits)
        .unwrap();
    assert_eq!(replaced.edge_count(), 2);
    assert_eq!(replaced.max_want_created_at(), 50);

    // Adding an existing (non-removed) directed edge fails with DuplicateDirectedEdge.
    assert_eq!(
        prep.apply_delta(&[], &[mk("a", "b", "i9", 50)], 100, &limits)
            .unwrap_err(),
        MatchError::DuplicateDirectedEdge
    );

    // Rewinding `now` below a surviving untouched edge fails with InvalidWantTimestamp.
    assert_eq!(
        prep.apply_delta(&[], &[], 15, &limits).unwrap_err(),
        MatchError::InvalidWantTimestamp
    );

    // Removing the offending edge while rewinding `now` succeeds.
    let rewound = prep.apply_delta(&[("b", "a")], &[], 15, &limits).unwrap();
    assert_eq!(rewound.edge_count(), 1);
    assert_eq!(rewound.max_want_created_at(), 10);

    // Tighter max_input_edges / max_nodes are enforced on delta result.
    let mut tight = limits;
    tight.max_input_edges = 2;
    assert_eq!(
        prep.apply_delta(&[], &[mk("b", "c", "i3", 30)], 100, &tight)
            .unwrap_err(),
        MatchError::GraphTooLarge
    );
    tight.max_input_edges = 10;
    tight.max_nodes = 2;
    assert_eq!(
        prep.apply_delta(&[], &[mk("b", "c", "i3", 30)], 100, &tight)
            .unwrap_err(),
        MatchError::GraphTooLarge
    );

    // GraphDelta helper matches apply_delta.
    let delta = GraphDelta::new(&[("a", "b")], &[]);
    assert!(!delta.is_empty());
    let applied = prep
        .apply_delta(delta.removed_pairs, delta.added, 100, &limits)
        .unwrap();
    assert_eq!(applied.edge_count(), 1);
}

#[test]
fn prepared_graph_enforces_max_estimated_bytes_matching_discover_cycles() {
    let mk = |g: &str, r: &str, item: &str| MatchEdge {
        giver_id: g.into(),
        receiver_id: r.into(),
        inventory_item_id: item.into(),
        listing_cid: format!("lc-{g}-{r}"),
        want_cid: format!("wc-{g}-{r}"),
        receiver_offering_listing_cid: None,
        value_minor: "100".into(),
        currency: "USD".into(),
        distance_bucket: 0,
        want_created_at: 10,
    };
    let e1 = mk("a", "b", "i1");
    let e2 = mk("b", "a", "i2");
    let edges = vec![e1.clone(), e2.clone()];
    let opts = MatchOptions::new(100);

    // Find the exact threshold where discover_cycles_with accepts `edges`.
    let mut lo = 0usize;
    let mut hi = 4096usize;
    while lo < hi {
        let mid = (lo + hi) / 2;
        let lim = MatchLimits::PROTOCOL_DEFAULT.with_max_memory_bytes(mid);
        let mut clock = classrupted_matching::cycle::FixedClock(0.0);
        if discover_cycles_with(
            &edges,
            &opts,
            &lim,
            &mut clock,
            &Sha256Hasher,
            &ProtocolRanking,
        )
        .is_ok()
        {
            hi = mid;
        } else {
            lo = mid + 1;
        }
    }
    let exact_bytes = lo;
    assert!(exact_bytes > 0 && exact_bytes < 4096);

    let at_cap = MatchLimits::PROTOCOL_DEFAULT.with_max_memory_bytes(exact_bytes);
    let under_cap = MatchLimits::PROTOCOL_DEFAULT.with_max_memory_bytes(exact_bytes - 1);

    // 1. from_edges accepts at exact threshold and rejects 1 byte below.
    let prepared = PreparedGraph::from_edges(&edges, 100, &at_cap).unwrap();
    assert_eq!(
        PreparedGraph::from_edges(&edges, 100, &under_cap).unwrap_err(),
        MatchError::GraphTooLarge
    );

    // 2. discover accepts at exact threshold and rejects when tightened 1 byte below.
    let mut c_ok = classrupted_matching::cycle::FixedClock(0.0);
    assert!(prepared.discover(&opts, &at_cap, &mut c_ok).is_ok());
    let mut c_err = classrupted_matching::cycle::FixedClock(0.0);
    assert_eq!(
        prepared
            .discover(&opts, &under_cap, &mut c_err)
            .unwrap_err(),
        MatchError::GraphTooLarge
    );

    // 3. apply_delta rejects oversized `added` upfront and rejects oversized merged result.
    let base_single = PreparedGraph::from_edges(core::slice::from_ref(&e1), 100, &at_cap).unwrap();
    assert_eq!(
        base_single
            .apply_delta(&[], core::slice::from_ref(&e2), 100, &under_cap)
            .unwrap_err(),
        MatchError::GraphTooLarge
    );
    let delta_at_cap = base_single
        .apply_delta(&[], core::slice::from_ref(&e2), 100, &at_cap)
        .unwrap();
    assert_eq!(delta_at_cap.edge_count(), 2);

    let tiny_cap = MatchLimits::PROTOCOL_DEFAULT.with_max_memory_bytes(1);
    assert_eq!(
        PreparedGraph::from_edges(&[], 100, &MatchLimits::PROTOCOL_DEFAULT)
            .unwrap()
            .apply_delta(&[], core::slice::from_ref(&e1), 100, &tiny_cap)
            .unwrap_err(),
        MatchError::GraphTooLarge
    );

    // Removing an edge so the surviving graph fits under a tightened cap succeeds.
    let single_cap = MatchLimits::PROTOCOL_DEFAULT.with_max_memory_bytes(exact_bytes / 2 + 1);
    let shrunk = prepared
        .apply_delta(&[("b", "a")], &[], 100, &single_cap)
        .unwrap();
    assert_eq!(shrunk.edge_count(), 1);
}

#[test]
fn prepared_candidates_matches_local_matcher_on_all_vectors_and_expiry() {
    let doc: J = serde_json::from_str(LOCAL_VECTORS).unwrap();
    let cases = doc["cases"].as_array().unwrap();
    assert_eq!(cases.len(), doc["caseCount"].as_u64().unwrap() as usize);

    let mut valid_snapshots = 0usize;
    let mut non_empty_expiry_checks = 0usize;

    for case in cases {
        let id = case["id"].as_str().unwrap();
        let input = &case["input"];
        let mut opts_map = input["options"].as_object().unwrap().clone();
        let aborted = opts_map.remove("signal").is_some_and(|x| x == "aborted");
        let criteria = to_codec_value(&input["criteria"]);
        let candidates = to_codec_value(&input["candidates"]);
        let options = to_codec_value(&J::Object(opts_map));

        // 1. Standalone match_local_candidates_with_expiry_value matches reference on EVERY vector.
        let ref_res =
            match_local_candidates_value(&criteria, &candidates, &options, &aborted, &TestNfc);
        let exp_res = match_local_candidates_with_expiry_value(
            &criteria,
            &candidates,
            &options,
            &aborted,
            &TestNfc,
        );
        match (&ref_res, &exp_res) {
            (Ok(r), Ok(e)) => {
                let stripped: Vec<_> = e.iter().map(|x| x.suggestion.clone()).collect();
                assert_eq!(&stripped, r, "{id}: with_expiry stripped mismatch");
                let now = input["options"]["now"].as_i64().unwrap();
                for item in e {
                    assert!(
                        item.expires_at_ms > now,
                        "{id}: returned expired listing {} <= {now}",
                        item.expires_at_ms
                    );
                    non_empty_expiry_checks += 1;
                }
            }
            (Err(re), Err(ee)) => {
                assert_eq!(ee, re, "{id}: with_expiry error precedence mismatch");
            }
            _ => panic!("{id}: ok/err mismatch: ref={ref_res:?} exp={exp_res:?}"),
        }

        // 2. For every valid candidate snapshot (accepted by from_value), PreparedCandidates
        //    produces 100% identical results and exact expires_at_ms.
        if let Ok(prepared) = PreparedCandidates::from_value(&candidates, &TestNfc) {
            valid_snapshots += 1;
            let count = candidates.as_array().unwrap().len();
            assert_eq!(prepared.len(), count, "{id}: len");
            assert_eq!(prepared.is_empty(), count == 0, "{id}: is_empty");
            assert!(
                prepared.active_count() <= prepared.len(),
                "{id}: active_count"
            );
            if count > 0 {
                assert!(prepared.estimated_memory_bytes() > 0, "{id}: memory");
            }

            let prep_res = prepared.match_criteria_value(&criteria, &options, &aborted, &TestNfc);
            let prep_exp =
                prepared.match_criteria_with_expiry_value(&criteria, &options, &aborted, &TestNfc);
            match (&ref_res, &prep_res, &prep_exp) {
                (Ok(want), Ok(got), Ok(got_exp)) => {
                    assert_eq!(got, want, "{id}: PreparedCandidates mismatch");
                    assert_eq!(got_exp, exp_res.as_ref().unwrap(), "{id}: Prepared expiry mismatch");
                }
                (Err(want_err), Err(got_err), Err(got_exp_err)) => {
                    // Only options/criteria/cancel errors can occur once candidates are prepared.
                    assert_eq!(got_err, want_err, "{id}: Prepared error mismatch");
                    assert_eq!(got_exp_err, want_err, "{id}: Prepared expiry error mismatch");
                }
                _ => panic!(
                    "{id}: Prepared ok/err mismatch: ref={ref_res:?} prep={prep_res:?} exp={prep_exp:?}"
                ),
            }

            // Exercise typed LocalMatchOptions API as well for non-aborted valid cases.
            if let Ok(want_exp) = &exp_res {
                let owner_id = input["options"]["ownerId"].as_str().unwrap();
                let now = input["options"]["now"].as_i64().unwrap();
                let blocked_owned: Option<Vec<String>> = input["options"]
                    .get("blockedOwners")
                    .and_then(J::as_array)
                    .map(|a| a.iter().map(s).collect());
                let typed_opts = LocalMatchOptions {
                    owner_id,
                    now,
                    blocked_owners: blocked_owned.as_deref(),
                };
                let typed_prep = prepared
                    .match_criteria(&criteria, &typed_opts, &NeverCancelled, &TestNfc)
                    .unwrap();
                let typed_prep_exp = prepared
                    .match_criteria_with_expiry(&criteria, &typed_opts, &NeverCancelled, &TestNfc)
                    .unwrap();
                let typed_standalone_exp = match_local_candidates_with_expiry(
                    &criteria,
                    &candidates,
                    &typed_opts,
                    &NeverCancelled,
                    &TestNfc,
                )
                .unwrap();
                assert_eq!(typed_prep, *ref_res.as_ref().unwrap(), "{id}: typed match");
                assert_eq!(&typed_prep_exp, want_exp, "{id}: typed prep expiry");
                assert_eq!(
                    &typed_standalone_exp, want_exp,
                    "{id}: typed standalone expiry"
                );

                // Release-time expiry re-check: advancing `now` to the earliest returned
                // `expires_at_ms` must drop that listing!
                if let Some(earliest) = want_exp.iter().map(|x| x.expires_at_ms).min() {
                    let at_expiry = LocalMatchOptions {
                        owner_id,
                        now: earliest,
                        blocked_owners: blocked_owned.as_deref(),
                    };
                    let after = prepared
                        .match_criteria_with_expiry(
                            &criteria,
                            &at_expiry,
                            &NeverCancelled,
                            &TestNfc,
                        )
                        .unwrap();
                    assert!(
                        after.iter().all(|x| x.expires_at_ms > earliest),
                        "{id}: listing failed to expire at {earliest}"
                    );
                }
            }
        }
    }

    assert!(
        valid_snapshots >= 400,
        "too few valid snapshots: {valid_snapshots}"
    );
    assert!(
        non_empty_expiry_checks >= 100,
        "too few expiry checks: {non_empty_expiry_checks}"
    );
}

#[test]
fn prepared_candidates_rejects_oversized_and_duplicate_candidates() {
    let doc: J = serde_json::from_str(LOCAL_VECTORS).unwrap();
    let sample = doc["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| {
            c["expect"]["ok"] == true && !c["input"]["candidates"].as_array().unwrap().is_empty()
        })
        .unwrap()["input"]["candidates"][0]
        .clone();
    let dup = Value::Array(vec![to_codec_value(&sample), to_codec_value(&sample)]);
    assert_eq!(
        PreparedCandidates::from_value(&dup, &TestNfc).unwrap_err(),
        LocalMatchError::ConflictRevision
    );
    let oversized = Value::Array((0..129).map(|_| to_codec_value(&sample)).collect());
    assert_eq!(
        PreparedCandidates::from_value(&oversized, &TestNfc).unwrap_err(),
        LocalMatchError::PayloadTooLarge
    );
}

#[test]
fn cycle_wire_error_and_strict_rejection_semantics() {
    // Every MatchError variant maps cleanly to wire fields matching error-codes.json conventions.
    for &err in MatchError::ALL {
        let val = error_to_wire_value(err).unwrap();
        let obj = val.as_object().unwrap();
        assert_eq!(obj.get("code").and_then(Value::as_str), Some(err.code()));
        assert_eq!(
            obj.get("protocolCode").and_then(Value::as_str),
            Some(err.protocol_error_code().as_str())
        );
        match (err.ts_kind(), err.ts_message()) {
            (Some(kind), Some(msg)) => {
                assert_eq!(
                    obj.get("tsKind").and_then(Value::as_str),
                    Some(kind.as_str())
                );
                assert_eq!(obj.get("tsMessage").and_then(Value::as_str), Some(msg));
            }
            (None, None) => {
                assert_eq!(err, MatchError::Internal);
                assert!(!obj.contains_key("tsKind"));
                assert!(!obj.contains_key("tsMessage"));
            }
            other => panic!("inconsistent ts metadata for {err:?}: {other:?}"),
        }
    }

    // Strict rejection on edge_from_value: non-object, unknown field, missing field, non-safe int.
    assert!(edge_from_value(&Value::Null).is_err());
    let valid = MatchEdge {
        giver_id: "alice".into(),
        receiver_id: "bob".into(),
        inventory_item_id: "item-1".into(),
        listing_cid: "lc1".into(),
        want_cid: "wc1".into(),
        receiver_offering_listing_cid: Some("lc2".into()),
        value_minor: "12345".into(),
        currency: "USD".into(),
        distance_bucket: 2,
        want_created_at: 1000,
    };
    let mut obj = match edge_to_value(&valid).unwrap() {
        Value::Object(o) => o,
        _ => panic!("expected object"),
    };
    let mut with_extra = obj.clone();
    with_extra.insert("extra".into(), Value::Bool(true));
    assert!(edge_from_value(&Value::Object(with_extra)).is_err());

    let mut with_float = obj.clone();
    with_float.insert("wantCreatedAt".into(), Value::Number(1.5));
    assert_eq!(
        edge_from_value(&Value::Object(with_float)).unwrap_err(),
        MatchError::InvalidWantTimestamp
    );

    let mut with_unsafe = obj.clone();
    with_unsafe.insert(
        "wantCreatedAt".into(),
        Value::Number(9_007_199_254_740_992.0),
    );
    assert_eq!(
        edge_from_value(&Value::Object(with_unsafe)).unwrap_err(),
        MatchError::InvalidWantTimestamp
    );

    let mut with_null_offer = obj.clone();
    with_null_offer.insert("receiverOfferingListingCid".into(), Value::Null);
    assert!(edge_from_value(&Value::Object(with_null_offer)).is_err());

    obj.remove("currency");
    assert_eq!(
        edge_from_value(&Value::Object(obj)).unwrap_err(),
        MatchError::InvalidEdgeMoney
    );

    // score_to_value rejects oldest_want_age_days > MAX_SAFE_INTEGER.
    let bad_score = CycleScore {
        participants: 2,
        imbalance_permille: 0,
        max_distance_bucket: 0,
        oldest_want_age_days: 9_007_199_254_740_992,
    };
    assert_eq!(
        score_to_value(&bad_score).unwrap_err(),
        MatchError::InvalidWantTimestamp
    );
}

#[test]
fn cycle_wire_extended_codecs_roundtrip_and_reject_invalid_inputs() {
    use classrupted_matching::cycle::weighted::{
        explain_cycle, CycleFilterPolicy, WeightedRankingPolicy,
    };
    use classrupted_matching::cycle::{
        cycle_explanation_from_value, cycle_explanation_to_canonical_json,
        cycle_explanation_to_value, cycle_filter_policy_from_value,
        cycle_filter_policy_to_canonical_json, cycle_filter_policy_to_value,
        edge_from_value_with_limits, match_options_from_value,
        match_options_from_value_with_limits, match_options_to_canonical_json,
        match_options_to_value, score_from_value, weighted_policy_from_value,
        weighted_policy_to_canonical_json, weighted_policy_to_value, RankingPolicy,
    };

    // 1. edge_from_value_with_limits enforces custom `now` and tightened `MatchLimits`.
    let edge = MatchEdge {
        giver_id: "alice12345".into(),
        receiver_id: "bob".into(),
        inventory_item_id: "item-1".into(),
        listing_cid: "lc1".into(),
        want_cid: "wc1".into(),
        receiver_offering_listing_cid: None,
        value_minor: "500".into(),
        currency: "CAD".into(),
        distance_bucket: 1,
        want_created_at: 2_000,
    };
    let edge_val = edge_to_value(&edge).unwrap();
    assert_eq!(
        edge_from_value_with_limits(&edge_val, 2_000, &MatchLimits::PROTOCOL_DEFAULT).unwrap(),
        edge
    );
    assert_eq!(
        edge_from_value_with_limits(&edge_val, 1_999, &MatchLimits::PROTOCOL_DEFAULT).unwrap_err(),
        MatchError::InvalidWantTimestamp
    );
    assert_eq!(
        edge_from_value_with_limits(&edge_val, -1, &MatchLimits::PROTOCOL_DEFAULT).unwrap_err(),
        MatchError::InvalidNow
    );
    let tight_id_limits = MatchLimits {
        max_id_units: 5,
        ..MatchLimits::PROTOCOL_DEFAULT
    };
    assert_eq!(
        edge_from_value_with_limits(&edge_val, 2_000, &tight_id_limits).unwrap_err(),
        MatchError::InvalidEdgeIdentity
    );

    // 2. MatchOptions wire codec roundtrip, canonical JSON, tightened limits, and strict rejection.
    let opts = MatchOptions {
        now: 123_456,
        local_principal: Some("did:key:z6MkAlice"),
        lmax: Some(4),
        expansion_budget: Some(500),
        time_budget_ms: Some(100),
        max_suggestions: Some(25),
    };
    let opts_val = match_options_to_value(&opts).unwrap();
    assert_eq!(match_options_from_value(&opts_val).unwrap(), opts);
    let opts_json = match_options_to_canonical_json(&opts).unwrap();
    let opts_reparsed = parse_strict(&opts_json, &ParseOptions::default()).unwrap();
    assert_eq!(match_options_from_value(&opts_reparsed).unwrap(), opts);

    let minimal_opts = MatchOptions::new(0);
    let minimal_val = match_options_to_value(&minimal_opts).unwrap();
    assert_eq!(
        match_options_from_value(&minimal_val).unwrap(),
        minimal_opts
    );

    let tight_lmax = MatchLimits {
        max_lmax: 3,
        ..MatchLimits::PROTOCOL_DEFAULT
    };
    assert_eq!(
        match_options_from_value_with_limits(&opts_val, &tight_lmax).unwrap_err(),
        MatchError::InvalidLmax
    );
    let mut bad_opts_obj = opts_val.as_object().unwrap().clone();
    bad_opts_obj.insert("unknownKey".into(), Value::Bool(true));
    assert!(match_options_from_value(&Value::Object(bad_opts_obj)).is_err());

    // 3. WeightedRankingPolicy wire codec roundtrip, defaults, and strict rejection.
    let wpolicy = WeightedRankingPolicy {
        participants_weight: 2_500,
        imbalance_weight: 150,
        distance_weight: 40,
        age_weight: 5,
        imbalance_quantum: 20,
    };
    let wp_val = weighted_policy_to_value(&wpolicy).unwrap();
    assert_eq!(weighted_policy_from_value(&wp_val).unwrap(), wpolicy);
    let wp_json = weighted_policy_to_canonical_json(&wpolicy).unwrap();
    let wp_reparsed = parse_strict(&wp_json, &ParseOptions::default()).unwrap();
    assert_eq!(weighted_policy_from_value(&wp_reparsed).unwrap(), wpolicy);
    assert_eq!(
        weighted_policy_from_value(&Value::Object(Object::new())).unwrap(),
        WeightedRankingPolicy::DEFAULT
    );
    let mut bad_wp = wp_val.as_object().unwrap().clone();
    bad_wp.insert("extra".into(), Value::Null);
    assert!(weighted_policy_from_value(&Value::Object(bad_wp)).is_err());

    // 4. CycleFilterPolicy wire codec roundtrip, empty default, and strict rejection.
    let fpolicy = CycleFilterPolicy {
        max_imbalance_permille: Some(250),
        max_distance_bucket: Some(2),
        min_participants: Some(2),
        max_participants: Some(5),
        required_currency: Some(*b"CAD"),
    };
    let fp_val = cycle_filter_policy_to_value(&fpolicy).unwrap();
    assert_eq!(cycle_filter_policy_from_value(&fp_val).unwrap(), fpolicy);
    let fp_json = cycle_filter_policy_to_canonical_json(&fpolicy).unwrap();
    let fp_reparsed = parse_strict(&fp_json, &ParseOptions::default()).unwrap();
    assert_eq!(
        cycle_filter_policy_from_value(&fp_reparsed).unwrap(),
        fpolicy
    );
    assert_eq!(
        cycle_filter_policy_from_value(&Value::Object(Object::new())).unwrap(),
        CycleFilterPolicy::default()
    );
    let mut bad_fp = fp_val.as_object().unwrap().clone();
    bad_fp.insert("requiredCurrency".into(), Value::String("cad".into()));
    assert_eq!(
        cycle_filter_policy_from_value(&Value::Object(bad_fp)).unwrap_err(),
        MatchError::InvalidEdgeMoney
    );

    // 5. CycleExplanation wire codec lossless 30-digit u128 roundtrip + score_from_value.
    let now = 20 * 86_400_000i64;
    let big = "100000000000000000000000000000"; // 10^29 (30 digits)
    let legs = vec![
        MatchEdge {
            giver_id: "a".into(),
            receiver_id: "b".into(),
            inventory_item_id: "ia".into(),
            listing_cid: "la".into(),
            want_cid: "wb".into(),
            receiver_offering_listing_cid: None,
            value_minor: big.into(),
            currency: "CAD".into(),
            distance_bucket: 0,
            want_created_at: 18 * 86_400_000,
        },
        MatchEdge {
            giver_id: "b".into(),
            receiver_id: "c".into(),
            inventory_item_id: "ib".into(),
            listing_cid: "lb".into(),
            want_cid: "wc".into(),
            receiver_offering_listing_cid: None,
            value_minor: "50000000000000000000000000000".into(),
            currency: "CAD".into(),
            distance_bucket: 4,
            want_created_at: 10 * 86_400_000,
        },
        MatchEdge {
            giver_id: "c".into(),
            receiver_id: "a".into(),
            inventory_item_id: "ic".into(),
            listing_cid: "lc".into(),
            want_cid: "wa".into(),
            receiver_offering_listing_cid: None,
            value_minor: big.into(),
            currency: "CAD".into(),
            distance_bucket: 1,
            want_created_at: 19 * 86_400_000,
        },
    ];
    let leg_refs: Vec<&MatchEdge> = legs.iter().collect();
    let score = ProtocolRanking.score(&leg_refs, now).unwrap();
    let score_val = score_to_value(&score).unwrap();
    assert_eq!(score_from_value(&score_val).unwrap(), score);

    let expl = explain_cycle(&legs, &score, now).unwrap();
    let expl_val = cycle_explanation_to_value(&expl).unwrap();
    assert_eq!(
        expl_val
            .as_object()
            .unwrap()
            .get("totalValueMinor")
            .and_then(Value::as_str),
        Some("250000000000000000000000000000")
    );
    assert_eq!(cycle_explanation_from_value(&expl_val).unwrap(), expl);
    let expl_json = cycle_explanation_to_canonical_json(&expl).unwrap();
    let expl_reparsed = parse_strict(&expl_json, &ParseOptions::default()).unwrap();
    assert_eq!(cycle_explanation_from_value(&expl_reparsed).unwrap(), expl);

    // Reject leading zero in u128 decimal string and out-of-bounds leg index.
    let mut bad_expl = expl_val.as_object().unwrap().clone();
    bad_expl.insert("totalValueMinor".into(), Value::String("0100".into()));
    assert_eq!(
        cycle_explanation_from_value(&Value::Object(bad_expl)).unwrap_err(),
        MatchError::InvalidEdgeMoney
    );
    let mut bad_idx = expl_val.as_object().unwrap().clone();
    bad_idx.insert("worstImbalanceLegIndex".into(), Value::Number(99.0));
    assert_eq!(
        cycle_explanation_from_value(&Value::Object(bad_idx)).unwrap_err(),
        MatchError::InvalidRingLength
    );
}

fn arb_id() -> impl Strategy<Value = String> {
    prop_oneof![
        "[a-zA-Z0-9_-]{1,12}",
        prop::collection::vec(
            prop_oneof![Just('a'), Just('z'), Just('\u{E000}'), Just('\u{10000}')],
            1..6
        )
        .prop_map(|cs| cs.into_iter().collect()),
    ]
}

fn arb_currency() -> impl Strategy<Value = String> {
    prop_oneof![Just("USD".into()), Just("EUR".into()), Just("CAD".into())]
}

fn arb_edge() -> impl Strategy<Value = MatchEdge> {
    (
        arb_id(),
        arb_id(),
        arb_id(),
        arb_id(),
        arb_id(),
        prop::option::of(arb_id()),
        prop_oneof![Just("0".into()), "[1-9][0-9]{0,12}"],
        arb_currency(),
        0_i64..=4,
        0_i64..=1_000_000_000,
    )
        .prop_filter("distinct giver/receiver", |(g, r, ..)| g != r)
        .prop_map(
            |(
                giver_id,
                receiver_id,
                inventory_item_id,
                listing_cid,
                want_cid,
                offer,
                value_minor,
                currency,
                distance_bucket,
                want_created_at,
            )| {
                MatchEdge {
                    giver_id,
                    receiver_id,
                    inventory_item_id,
                    listing_cid,
                    want_cid,
                    receiver_offering_listing_cid: offer,
                    value_minor,
                    currency,
                    distance_bucket,
                    want_created_at,
                }
            },
        )
}

fn arb_unique_graph() -> impl Strategy<Value = Vec<MatchEdge>> {
    prop::collection::vec(arb_edge(), 0..24).prop_map(|edges| {
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for e in edges {
            if seen.insert((e.giver_id.clone(), e.receiver_id.clone())) {
                out.push(e);
            }
        }
        out
    })
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 150, failure_persistence: None, ..ProptestConfig::default() })]

    #[test]
    fn wire_edge_roundtrip_and_canonical_json_determinism(edge in arb_edge()) {
        let val = edge_to_value(&edge).unwrap();
        let back = edge_from_value(&val).unwrap();
        prop_assert_eq!(back, edge);
        let c1 = canonicalize(&val, &CanonOptions::default()).unwrap();
        let parsed = parse_strict(&c1, &ParseOptions::default()).unwrap();
        let c2 = canonicalize(&parsed, &CanonOptions::default()).unwrap();
        prop_assert_eq!(c1, c2);
    }

    #[test]
    fn incremental_apply_delta_matches_full_discover_cycles(
        base in arb_unique_graph(),
        remove_mask in prop::collection::vec(any::<bool>(), 0..24),
        additions in arb_unique_graph(),
        lmax in 2_i64..=5,
        now_delta in 0_i64..=500_000_000,
    ) {
        let limits = MatchLimits::PROTOCOL_DEFAULT;
        let base_now = 1_000_000_000_i64;
        let query_now = base_now + now_delta;
        let prep = PreparedGraph::from_edges(&base, base_now, &limits).unwrap();

        let removed_owned: Vec<(String, String)> = base
            .iter()
            .enumerate()
            .filter(|(i, _)| remove_mask.get(*i).copied().unwrap_or(false))
            .map(|(_, e)| (e.giver_id.clone(), e.receiver_id.clone()))
            .collect();
        let removed_set: HashSet<(&str, &str)> = removed_owned
            .iter()
            .map(|(g, r)| (g.as_str(), r.as_str()))
            .collect();
        let removed_pairs: Vec<(&str, &str)> = removed_owned
            .iter()
            .map(|(g, r)| (g.as_str(), r.as_str()))
            .collect();

        // Build ground-truth edge list by applying removals then additions.
        let mut expected_edges: Vec<MatchEdge> = base
            .iter()
            .filter(|e| !removed_set.contains(&(e.giver_id.as_str(), e.receiver_id.as_str())))
            .cloned()
            .collect();
        let surviving: HashSet<(String, String)> = expected_edges
            .iter()
            .map(|e| (e.giver_id.clone(), e.receiver_id.clone()))
            .collect();
        // Split additions into those colliding with surviving edges vs non-colliding.
        let has_dup = additions
            .iter()
            .any(|e| surviving.contains(&(e.giver_id.clone(), e.receiver_id.clone())));

        let delta_res = prep.apply_delta(&removed_pairs, &additions, query_now, &limits);
        if has_dup {
            prop_assert_eq!(delta_res.unwrap_err(), MatchError::DuplicateDirectedEdge);
        } else {
            expected_edges.extend(additions.iter().cloned());
            let updated = delta_res.unwrap();
            let opts = MatchOptions {
                now: query_now,
                local_principal: None,
                lmax: Some(lmax),
                expansion_budget: None,
                time_budget_ms: None,
                max_suggestions: None,
            };
            let mut c1 = classrupted_matching::cycle::FixedClock(0.0);
            let mut c2 = classrupted_matching::cycle::FixedClock(0.0);
            let got = updated.discover(&opts, &limits, &mut c1).unwrap();
            let want = discover_cycles_with(
                &expected_edges,
                &opts,
                &limits,
                &mut c2,
                &Sha256Hasher,
                &ProtocolRanking,
            )
            .unwrap();
            assert_result_bit_identical(&got, &want, "proptest apply_delta");

            // Also verify result_to_canonical_json is strictly deterministic across repeated calls.
            let j1 = result_to_canonical_json(&got).unwrap();
            let j2 = result_to_canonical_json(&want).unwrap();
            prop_assert_eq!(j1, j2);
        }
    }
}
