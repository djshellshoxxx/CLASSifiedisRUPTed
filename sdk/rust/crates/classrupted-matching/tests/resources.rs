//! Resource-bound tests: budgets truncate instead of hanging, and a 5000-edge graph is processed
//! within the time budget on a real clock.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use classrupted_matching::cycle::{
    discover_cycles, MatchEdge, MatchError, MatchLimits, MatchOptions, MonotonicClock, Truncation,
    DEFAULT_EXPANSION_BUDGET, MAX_INPUT_EDGES, MAX_RETAINED_CANDIDATES,
};
use std::time::Instant;

const NOW: i64 = 1_700_000_000_000;
const LIMITS: MatchLimits = MatchLimits::PROTOCOL_DEFAULT;

fn edge(giver: &str, receiver: &str, item: &str) -> MatchEdge {
    MatchEdge {
        giver_id: giver.to_owned(),
        receiver_id: receiver.to_owned(),
        inventory_item_id: item.to_owned(),
        listing_cid: format!("l-{item}"),
        want_cid: format!("w-{giver}-{receiver}"),
        receiver_offering_listing_cid: None,
        value_minor: "1000".to_owned(),
        currency: "USD".to_owned(),
        distance_bucket: 0,
        want_created_at: 0,
    }
}

/// Complete digraph on `n` parties: the worst case for the number of elementary rings.
fn complete(n: usize) -> Vec<MatchEdge> {
    let mut edges = Vec::new();
    for i in 0..n {
        for j in 0..n {
            if i != j {
                edges.push(edge(
                    &format!("p{i:03}"),
                    &format!("p{j:03}"),
                    &format!("i{i:03}-{j:03}"),
                ));
            }
        }
    }
    edges
}

/// The same linear congruential generator as `protocol/tools/vectorgen/mutiny/gen-cycle-vectors.mjs`.
fn lcg_graph(seed: u32, nodes: u32, edges: usize) -> Vec<MatchEdge> {
    let mut state = seed;
    let mut next = move || {
        state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        f64::from(state) / 4_294_967_296.0
    };
    let mut seen = std::collections::BTreeSet::new();
    let mut out = Vec::new();
    while out.len() < edges {
        let from = (next() * f64::from(nodes)).floor() as u32;
        let to = (next() * f64::from(nodes)).floor() as u32;
        if from != to && seen.insert((from, to)) {
            out.push(edge(
                &format!("p{from:04}"),
                &format!("p{to:04}"),
                &format!("i{from:04}-{to:04}"),
            ));
        }
    }
    out
}

struct Ticking(f64);

impl MonotonicClock for Ticking {
    fn now_ms(&mut self) -> f64 {
        self.0 += 1.0;
        self.0
    }
}

struct FixedAtZero;

impl MonotonicClock for FixedAtZero {
    fn now_ms(&mut self) -> f64 {
        0.0
    }
}

#[test]
fn expansion_budget_is_a_hard_bound_and_flags_truncation() {
    let edges = complete(25);
    for budget in [1_i64, 2, 10, 100, 1_000, 99_999] {
        let options = MatchOptions {
            expansion_budget: Some(budget),
            lmax: Some(8),
            ..MatchOptions::new(NOW)
        };
        let started = Instant::now();
        let result = discover_cycles(&edges, &options, &LIMITS, &mut FixedAtZero).unwrap();
        assert!(
            started.elapsed().as_secs() < 30,
            "budget {budget} did not bound the run"
        );
        assert!(
            i64::from(result.stats.expansions) <= budget,
            "budget {budget}: {}",
            result.stats.expansions
        );
        assert_ne!(result.stats.truncated, Truncation::None, "budget {budget}");
        assert!(result.suggestions.len() <= MAX_RETAINED_CANDIDATES);
    }
    // A budget too small to close any ring: truncated by expansions, nothing found.
    let options = MatchOptions {
        expansion_budget: Some(2),
        ..MatchOptions::new(NOW)
    };
    let result = discover_cycles(&edges, &options, &LIMITS, &mut FixedAtZero).unwrap();
    assert_eq!(result.stats.truncated, Truncation::Expansions);
    assert_eq!(result.stats.expansions, 2);
}

#[test]
fn result_cap_truncates_dense_graphs() {
    let edges = complete(12);
    let options = MatchOptions {
        lmax: Some(8),
        ..MatchOptions::new(NOW)
    };
    let result = discover_cycles(&edges, &options, &LIMITS, &mut FixedAtZero).unwrap();
    assert_eq!(result.stats.truncated, Truncation::Results);
    assert_eq!(result.stats.cycles_found as usize, MAX_RETAINED_CANDIDATES);
}

#[test]
fn time_budget_truncates_with_the_injected_clock() {
    let edges = complete(25);
    let options = MatchOptions {
        time_budget_ms: Some(5),
        lmax: Some(8),
        ..MatchOptions::new(NOW)
    };
    let result = discover_cycles(&edges, &options, &LIMITS, &mut Ticking(0.0)).unwrap();
    assert_eq!(result.stats.truncated, Truncation::Time);
    assert!(result.stats.expansions <= 10, "{}", result.stats.expansions);
    assert!(result.stats.duration_ms >= 5.0);
}

#[test]
fn smallest_time_budget_stops_before_any_expansion() {
    // A zero budget is rejected as `InvalidTimeBudget`; the smallest legal one is 1 ms and a clock
    // that has moved by 1 ms since the start reading stops the very first check.
    let edges = complete(5);
    let rejected = MatchOptions {
        time_budget_ms: Some(0),
        ..MatchOptions::new(NOW)
    };
    assert_eq!(
        discover_cycles(&edges, &rejected, &LIMITS, &mut FixedAtZero).unwrap_err(),
        MatchError::InvalidTimeBudget
    );
    let options = MatchOptions {
        time_budget_ms: Some(1),
        ..MatchOptions::new(NOW)
    };
    let result = discover_cycles(&edges, &options, &LIMITS, &mut Ticking(0.0)).unwrap();
    assert_eq!(result.stats.truncated, Truncation::Time);
    assert_eq!(result.stats.expansions, 0);
    assert!(result.suggestions.is_empty());
}

#[test]
fn five_thousand_edge_graph_stays_within_the_time_budget_on_a_real_clock() {
    let edges = lcg_graph(42, 1_000, 5_000);
    assert_eq!(edges.len(), 5_000);

    struct Wall(Instant);
    impl MonotonicClock for Wall {
        fn now_ms(&mut self) -> f64 {
            self.0.elapsed().as_secs_f64() * 1_000.0
        }
    }

    let started = Instant::now();
    let result = discover_cycles(
        &edges,
        &MatchOptions::new(NOW),
        &LIMITS,
        &mut Wall(Instant::now()),
    )
    .unwrap();
    let total = started.elapsed();
    assert_eq!(result.stats.edges, 5_000);
    assert!(i64::from(result.stats.expansions) <= DEFAULT_EXPANSION_BUDGET);
    assert_eq!(result.input_hash.len(), 43);
    // The search checks the clock at every edge examination, so it overshoots its 250 ms budget by
    // far less than the slack below even in an unoptimised build on a loaded machine.
    assert!(
        result.stats.duration_ms < 250.0 + 2_000.0,
        "search took {} ms",
        result.stats.duration_ms
    );
    assert!(total.as_secs() < 60, "whole call took {total:?}");
}

#[test]
fn five_thousand_edge_graph_is_deterministic_with_a_fixed_clock() {
    let edges = lcg_graph(42, 1_000, 5_000);
    let first =
        discover_cycles(&edges, &MatchOptions::new(NOW), &LIMITS, &mut FixedAtZero).unwrap();
    let reversed: Vec<MatchEdge> = edges.iter().rev().cloned().collect();
    let second = discover_cycles(
        &reversed,
        &MatchOptions::new(NOW),
        &LIMITS,
        &mut FixedAtZero,
    )
    .unwrap();
    assert_eq!(first, second);
    assert!(i64::from(first.stats.expansions) <= DEFAULT_EXPANSION_BUDGET);
}

#[test]
fn input_size_limit_is_enforced_before_any_search() {
    let mut edges = Vec::with_capacity(MAX_INPUT_EDGES + 1);
    for i in 0..=MAX_INPUT_EDGES {
        edges.push(edge(&format!("g{i}"), &format!("r{i}"), &format!("i{i}")));
    }
    let started = Instant::now();
    let error =
        discover_cycles(&edges, &MatchOptions::new(NOW), &LIMITS, &mut FixedAtZero).unwrap_err();
    assert_eq!(error, MatchError::GraphTooLarge);
    assert!(started.elapsed().as_secs() < 10);
    edges.pop();
    // Exactly at the limit: accepted. 40000 parties exceeds the node limit, so use shared parties.
    let at_limit: Vec<MatchEdge> = lcg_graph(7, 1_900, MAX_INPUT_EDGES);
    let ok = discover_cycles(
        &at_limit,
        &MatchOptions::new(NOW),
        &LIMITS,
        &mut FixedAtZero,
    )
    .unwrap();
    assert_eq!(ok.stats.edges as usize, MAX_INPUT_EDGES);
}
