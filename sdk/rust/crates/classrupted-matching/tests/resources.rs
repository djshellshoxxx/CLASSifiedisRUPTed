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

// ------------------------------------------------------------------------------------------------
// MatchLimits can only tighten: anything above the protocol ceiling is clamped (the reference engine's
// bounds are constants, so a loosened limit must never be honoured and never reach an allocation).
// ------------------------------------------------------------------------------------------------

/// Every limit raised as far as its type allows.
fn limitless() -> MatchLimits {
    MatchLimits {
        max_input_edges: usize::MAX,
        max_nodes: usize::MAX,
        max_retained_candidates: usize::MAX,
        max_id_units: usize::MAX,
        max_lmax: i64::MAX,
        max_expansion_budget: i64::MAX,
        max_time_budget_ms: i64::MAX,
        max_suggestions: i64::MAX,
        max_estimated_bytes: None,
    }
}

/// The reviewer's PoC `limits_loose`: `lmax = 2^53 - 1` used to reach `Vec::with_capacity(lmax)` and abort
/// the process.
#[test]
fn a_loosened_lmax_is_rejected_not_allocated() {
    let edges = vec![edge("a", "b", "i1"), edge("b", "a", "i2")];
    let mut limits = MatchLimits::PROTOCOL_DEFAULT;
    limits.max_lmax = 9_007_199_254_740_991;
    for lmax in [9_i64, 1_000_000, 9_007_199_254_740_991] {
        let options = MatchOptions {
            lmax: Some(lmax),
            ..MatchOptions::new(NOW)
        };
        for l in [&limits, &limitless()] {
            assert_eq!(
                discover_cycles(&edges, &options, l, &mut FixedAtZero).unwrap_err(),
                MatchError::InvalidLmax,
                "lmax {lmax}"
            );
        }
    }
    // lmax 8 is the ceiling and works with loosened limits exactly as with the defaults
    let options = MatchOptions {
        lmax: Some(8),
        ..MatchOptions::new(NOW)
    };
    let loose = discover_cycles(&edges, &options, &limitless(), &mut FixedAtZero).unwrap();
    let strict = discover_cycles(&edges, &options, &LIMITS, &mut FixedAtZero).unwrap();
    assert_eq!(loose.input_hash, strict.input_hash);
    assert_eq!(loose.suggestions, strict.suggestions);
    assert_eq!(loose.suggestions.len(), 1);
}

#[test]
fn every_loosened_numeric_option_limit_is_clamped_to_the_protocol_ceiling() {
    let edges = vec![edge("a", "b", "i1"), edge("b", "a", "i2")];
    let run = |options: MatchOptions<'_>| {
        discover_cycles(&edges, &options, &limitless(), &mut FixedAtZero).map(|_| ())
    };
    let base = MatchOptions::new(NOW);
    assert_eq!(
        run(MatchOptions {
            expansion_budget: Some(100_001),
            ..base
        }),
        Err(MatchError::InvalidExpansionBudget)
    );
    assert_eq!(
        run(MatchOptions {
            expansion_budget: Some(100_000),
            ..base
        }),
        Ok(())
    );
    assert_eq!(
        run(MatchOptions {
            time_budget_ms: Some(251),
            ..base
        }),
        Err(MatchError::InvalidTimeBudget)
    );
    assert_eq!(
        run(MatchOptions {
            time_budget_ms: Some(250),
            ..base
        }),
        Ok(())
    );
    assert_eq!(
        run(MatchOptions {
            max_suggestions: Some(501),
            ..base
        }),
        Err(MatchError::InvalidSuggestionLimit)
    );
    assert_eq!(
        run(MatchOptions {
            max_suggestions: Some(500),
            ..base
        }),
        Ok(())
    );
    let long_principal = "p".repeat(513);
    assert_eq!(
        run(MatchOptions {
            local_principal: Some(&long_principal),
            ..base
        }),
        Err(MatchError::InvalidLocalPrincipal)
    );
}

#[test]
fn loosened_graph_limits_are_clamped_to_the_protocol_ceiling() {
    let run = |edges: &[MatchEdge]| {
        discover_cycles(
            edges,
            &MatchOptions::new(NOW),
            &limitless(),
            &mut FixedAtZero,
        )
        .map(|_| ())
    };
    // 20 001 edges (a chain of distinct parties would exceed the node limit first; reuse two parties
    // is impossible because pairs are unique, so use one giver per 10 receivers: 2 001 + 20 001 > nodes)
    let too_many_edges: Vec<MatchEdge> = (0..=MAX_INPUT_EDGES)
        .map(|i| {
            edge(
                &format!("g{:05}", i / 100),
                &format!("r{:05}", i % 100 + 100 * (i / 100)),
                &format!("i{i}"),
            )
        })
        .collect();
    assert_eq!(too_many_edges.len(), MAX_INPUT_EDGES + 1);
    assert_eq!(run(&too_many_edges), Err(MatchError::GraphTooLarge));
    // 1 001 disjoint edges are 2 002 distinct parties: over the 2 000-node limit
    let too_many_nodes: Vec<MatchEdge> = (0..1_001)
        .map(|i| edge(&format!("a{i:04}"), &format!("b{i:04}"), &format!("i{i}")))
        .collect();
    assert_eq!(run(&too_many_nodes), Err(MatchError::GraphTooLarge));
    assert_eq!(run(&too_many_nodes[..1_000]), Ok(()));
    // ids of 513 UTF-16 units are over the 512-unit limit; 512 is fine (short cids: only the giver id is long)
    let pair = |giver: &str| {
        let mut forward = edge(giver, "b", "i1");
        forward.want_cid = "w1".to_owned();
        let mut back = edge("b", giver, "i2");
        back.want_cid = "w2".to_owned();
        [forward, back]
    };
    assert_eq!(
        run(&pair(&"x".repeat(513))),
        Err(MatchError::InvalidEdgeIdentity)
    );
    assert_eq!(run(&pair(&"x".repeat(512))), Ok(()));
}

#[test]
fn a_loosened_candidate_cap_still_stops_at_500_candidates() {
    let edges = complete(20);
    let options = MatchOptions {
        lmax: Some(8),
        expansion_budget: Some(100_000),
        ..MatchOptions::new(NOW)
    };
    let loose = discover_cycles(&edges, &options, &limitless(), &mut FixedAtZero).unwrap();
    let strict = discover_cycles(&edges, &options, &LIMITS, &mut FixedAtZero).unwrap();
    assert_eq!(loose.stats.cycles_found, MAX_RETAINED_CANDIDATES as u32);
    assert_eq!(loose.stats.truncated, Truncation::Results);
    assert_eq!(loose.suggestions, strict.suggestions);
    assert_eq!(loose.input_hash, strict.input_hash);
}

#[test]
fn a_loosened_ring_length_limit_is_clamped_in_canonical_ring_and_cycle_key() {
    use classrupted_crypto::Sha256Hasher;
    use classrupted_matching::cycle::{canonical_ring, cycle_key};
    // a valid elementary ring of 9 legs is over the 8-leg ceiling
    let ring = |n: usize| -> Vec<MatchEdge> {
        (0..n)
            .map(|i| {
                edge(
                    &format!("p{i}"),
                    &format!("p{}", (i + 1) % n),
                    &format!("i{i}"),
                )
            })
            .collect()
    };
    for limits in [
        limitless(),
        MatchLimits {
            max_lmax: 9,
            ..LIMITS
        },
    ] {
        assert_eq!(
            canonical_ring(&ring(9), &limits).unwrap_err(),
            MatchError::InvalidRingLength
        );
        assert_eq!(
            cycle_key(&ring(9), &limits, &Sha256Hasher).unwrap_err(),
            MatchError::InvalidRingLength
        );
        assert!(canonical_ring(&ring(8), &limits).is_ok());
    }
    // tightening still works
    let tight = MatchLimits {
        max_lmax: 3,
        ..LIMITS
    };
    assert!(canonical_ring(&ring(3), &tight).is_ok());
    assert_eq!(
        canonical_ring(&ring(4), &tight).unwrap_err(),
        MatchError::InvalidRingLength
    );
}

#[test]
fn clamping_never_loosens_and_keeps_tighter_values() {
    assert_eq!(
        MatchLimits::PROTOCOL_DEFAULT.clamped(),
        MatchLimits::PROTOCOL_DEFAULT
    );
    assert_eq!(limitless().clamped(), MatchLimits::PROTOCOL_DEFAULT);
    let tight = MatchLimits {
        max_input_edges: 10,
        max_nodes: 5,
        max_retained_candidates: 7,
        max_id_units: 3,
        max_lmax: 4,
        max_expansion_budget: 99,
        max_time_budget_ms: 20,
        max_suggestions: 2,
        max_estimated_bytes: None,
    };
    assert_eq!(tight.clamped(), tight);
    let capped = tight.with_max_memory_bytes(1024);
    assert_eq!(capped.max_estimated_bytes, Some(1024));
    assert_eq!(capped.clamped().max_estimated_bytes, Some(1024));
    // a negative bound stays negative: every value is then out of range
    let negative = MatchLimits {
        max_lmax: -1,
        ..LIMITS
    };
    assert_eq!(negative.clamped().max_lmax, -1);
}

#[test]
fn max_retained_candidates_zero_retains_zero_candidates() {
    let limits = MatchLimits {
        max_retained_candidates: 0,
        ..LIMITS
    };
    let ring = vec![edge("a", "b", "i1"), edge("b", "a", "i2")];
    let result =
        discover_cycles(&ring, &MatchOptions::new(NOW), &limits, &mut FixedAtZero).unwrap();
    assert!(result.suggestions.is_empty());
    assert_eq!(result.stats.cycles_found, 1);
    assert_eq!(result.stats.truncated, Truncation::Results);

    // No accepted cycles: does not falsely report Truncation::Results.
    let acyclic = vec![edge("a", "b", "i1")];
    let empty =
        discover_cycles(&acyclic, &MatchOptions::new(NOW), &limits, &mut FixedAtZero).unwrap();
    assert!(empty.suggestions.is_empty());
    assert_eq!(empty.stats.cycles_found, 0);
    assert_eq!(empty.stats.truncated, Truncation::None);
}

#[test]
fn max_memory_bytes_rejects_oversized_payload_before_cloning_or_hashing() {
    let mut e1 = edge("a", "b", "i1");
    e1.receiver_offering_listing_cid = Some("x".repeat(4 * 1024 * 1024));
    let e2 = edge("b", "a", "i2");
    let edges = vec![e1, e2];

    let tight = LIMITS.with_max_memory_bytes(1024 * 1024);
    let started = Instant::now();
    assert_eq!(
        discover_cycles(&edges, &MatchOptions::new(NOW), &tight, &mut FixedAtZero).unwrap_err(),
        MatchError::GraphTooLarge
    );
    assert!(started.elapsed().as_secs() < 5);

    // Just enough room for the two small edges (without the 4 MiB offer).
    let small = vec![edge("a", "b", "i1"), edge("b", "a", "i2")];
    let fits = LIMITS.with_max_memory_bytes(4096);
    assert_eq!(
        discover_cycles(&small, &MatchOptions::new(NOW), &fits, &mut FixedAtZero)
            .unwrap()
            .suggestions
            .len(),
        1
    );
    // An even tighter cap rejects even small edges.
    let tiny = LIMITS.with_max_memory_bytes(16);
    assert_eq!(
        discover_cycles(&small, &MatchOptions::new(NOW), &tiny, &mut FixedAtZero).unwrap_err(),
        MatchError::GraphTooLarge
    );
}

#[test]
fn adversarial_sigma_combining_marks_lowercases_in_linear_time() {
    use classrupted_codec::{parse_strict, ParseOptions};
    use classrupted_matching::local::{match_local_candidates_value, NeverCancelled, UnicodeNfc};

    let desc = "\u{03A3}\u{0307}".repeat(2500);
    let criteria_json = r#"{"query":"σ̇"}"#;
    let candidate_json = format!(
        r#"[{{"ownerId":"did:key:z6Mksc7brbKC2S7Z6QXneTd8bZuG35yAvvQuPdVUC1y6cEyG","listingId":"0195aaaa-0000-7000-8000-000000000001","remoteRevision":1,"cid":"cid-1","envelopes":[{{"synthetic":true}}],"projection":{{"listingId":"0195aaaa-0000-7000-8000-000000000001","ownerId":"did:key:z6Mksc7brbKC2S7Z6QXneTd8bZuG35yAvvQuPdVUC1y6cEyG","revision":1,"kind":"sell","title":"Greek","description":"{desc}","categoryId":"0195aaaa-0000-7000-8000-000000000384","condition":"good","tags":["sigma"],"locale":"en","regionCell":"u4pru","barterOptIn":false,"availability":"available","value":{{"amount":"100","currency":"CAD"}},"expiresAt":"2026-11-26T00:01:00.000Z"}},"observedAt":"2026-11-25T23:59:59.000Z","conflicted":false,"evidenceCids":["cid-1"]}}]"#
    );
    let options_json = r#"{"ownerId":"did:key:z6MkpgmJy4swaHSV2wBR9oiWbfcMKMQmjj5ZXYcE8Hw9H6r2","now":1795651200000}"#;

    let criteria = parse_strict(criteria_json, &ParseOptions::default()).unwrap();
    let candidates = parse_strict(&candidate_json, &ParseOptions::default()).unwrap();
    let options = parse_strict(options_json, &ParseOptions::default()).unwrap();

    let started = Instant::now();
    let found = match_local_candidates_value(
        &criteria,
        &candidates,
        &options,
        &NeverCancelled,
        &UnicodeNfc,
    )
    .unwrap();
    let elapsed = started.elapsed();
    assert_eq!(found.len(), 1);
    assert!(
        elapsed.as_millis() < 200,
        "adversarial Sigma description took {elapsed:?} (expected linear time)"
    );
}
