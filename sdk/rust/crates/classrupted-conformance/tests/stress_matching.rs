//! Matching under load: adversarial graphs never exceed their budgets or hang, the local matcher
//! holds its 128-row cap, and results are byte-identical across runs and threads.
//!
//! Default run: about 4 s in a debug build. Heavy variant (`complete(80)`, 16 threads):
//! `cargo test -p classrupted-conformance --test stress_matching -- --ignored`
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use classrupted_codec::{parse_strict, ParseOptions, Value};
use classrupted_matching::cycle::{
    discover_cycles, MatchEdge, MatchError, MatchLimits, MatchOptions, MatchResult, MonotonicClock,
    Truncation, DEFAULT_EXPANSION_BUDGET, DEFAULT_MAX_SUGGESTIONS, MAX_ID_UNITS, MAX_INPUT_EDGES,
    MAX_NODES, MAX_RETAINED_CANDIDATES,
};
use classrupted_matching::local::{
    match_local_candidates_value, LocalMatchError, UnicodeNfc, MAX_BLOCKED_OWNERS,
    MAX_LOCAL_MATCH_CANDIDATES,
};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

const NOW: i64 = 1_700_000_000_000;
const LIMITS: MatchLimits = MatchLimits::PROTOCOL_DEFAULT;

/// Real elapsed time: the clock the time budget is meant for.
struct Wall(Instant);

impl Wall {
    fn new() -> Self {
        Self(Instant::now())
    }
}

impl MonotonicClock for Wall {
    fn now_ms(&mut self) -> f64 {
        self.0.elapsed().as_secs_f64() * 1_000.0
    }
}

struct Zero;

impl MonotonicClock for Zero {
    fn now_ms(&mut self) -> f64 {
        0.0
    }
}

fn edge(g: &str, r: &str) -> MatchEdge {
    MatchEdge {
        giver_id: g.to_owned(),
        receiver_id: r.to_owned(),
        inventory_item_id: format!("i-{g}-{r}"),
        listing_cid: format!("l-{g}-{r}"),
        want_cid: format!("w-{g}-{r}"),
        receiver_offering_listing_cid: None,
        value_minor: "1000".to_owned(),
        currency: "USD".to_owned(),
        distance_bucket: 0,
        want_created_at: 0,
    }
}

fn complete(n: usize) -> Vec<MatchEdge> {
    let id = |i: usize| format!("p{i:04}");
    (0..n)
        .flat_map(|i| (0..n).filter(move |j| *j != i).map(move |j| (i, j)))
        .map(|(i, j)| edge(&id(i), &id(j)))
        .collect()
}

/// Both directions between one hub and `spokes` leaves: `spokes` two-rings, all sharing the hub.
fn hub(spokes: usize) -> Vec<MatchEdge> {
    (0..spokes)
        .flat_map(|i| {
            let s = format!("s{i:05}");
            [edge("hub", &s), edge(&s, "hub")]
        })
        .collect()
}

/// `layers` fully-connected layers of `width` parties closing back to layer 0: `width^layers`
/// elementary rings of length `layers`.
fn ladder(layers: usize, width: usize) -> Vec<MatchEdge> {
    let id = |l: usize, w: usize| format!("l{l:02}w{w:02}");
    let mut edges = Vec::new();
    for l in 0..layers {
        for a in 0..width {
            for b in 0..width {
                edges.push(edge(&id(l, a), &id((l + 1) % layers, b)));
            }
        }
    }
    edges
}

/// Edges `i -> i+1 .. i+offsets` modulo `nodes`.
fn circulant(nodes: usize, offsets: usize) -> Vec<MatchEdge> {
    let id = |i: usize| format!("c{i:04}");
    (0..nodes)
        .flat_map(|i| (1..=offsets).map(move |k| (i, (i + k) % nodes)))
        .map(|(i, j)| edge(&id(i), &id(j)))
        .collect()
}

/// Runs `f` on a worker and fails the test if it does not return in `secs` (a hang becomes a
/// failure instead of a stuck CI job).
fn within<T: Send + 'static>(secs: u64, f: impl FnOnce() -> T + Send + 'static) -> T {
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let _ = tx.send(f());
    });
    rx.recv_timeout(Duration::from_secs(secs))
        .unwrap_or_else(|_| panic!("did not finish within {secs} s"))
}

struct Bounds<'a> {
    name: &'a str,
    wall_secs: u64,
}

/// What every budgeted search must satisfy, whatever the graph.
fn check_budgets(b: &Bounds<'_>, edges: Vec<MatchEdge>, lmax: i64) -> MatchResult {
    let name = b.name.to_owned();
    let (result, elapsed) = within(b.wall_secs, move || {
        let started = Instant::now();
        let options = MatchOptions {
            lmax: Some(lmax),
            ..MatchOptions::new(NOW)
        };
        let r = discover_cycles(&edges, &options, &LIMITS, &mut Wall::new())
            .unwrap_or_else(|e| panic!("{name}: {e:?}"));
        (r, started.elapsed())
    });
    let s = &result.stats;
    assert!(
        i64::from(s.expansions) <= DEFAULT_EXPANSION_BUDGET,
        "{}: {} expansions",
        b.name,
        s.expansions
    );
    assert!(
        result.suggestions.len() as i64 <= DEFAULT_MAX_SUGGESTIONS,
        "{}",
        b.name
    );
    assert!(
        s.cycles_found as usize <= MAX_RETAINED_CANDIDATES,
        "{}: {} cycles",
        b.name,
        s.cycles_found
    );
    // the 250 ms budget is measured on the same clock; generous slack for a loaded debug build
    assert!(
        elapsed < Duration::from_secs(b.wall_secs),
        "{}: {elapsed:?}",
        b.name
    );
    assert!(
        s.duration_ms.is_finite() && s.duration_ms >= 0.0,
        "{}",
        b.name
    );
    // chosen rings are vertex-disjoint (the greedy selection of CRP-CYC)
    let mut seen = std::collections::BTreeSet::new();
    for sg in &result.suggestions {
        for leg in &sg.legs {
            assert!(
                seen.insert(leg.giver_id.clone()),
                "{}: {} in two rings",
                b.name,
                leg.giver_id
            );
        }
    }
    result
}

#[test]
fn dense_and_adversarial_graphs_respect_every_budget() {
    let cases: Vec<(&str, Vec<MatchEdge>, i64)> = vec![
        ("complete-40", complete(40), 8),
        ("hub-1000", hub(1_000), 5),
        ("ladder-8x5", ladder(8, 5), 8),
        ("ladder-5x40", ladder(5, 40), 5),
        ("circulant-2000x9", circulant(MAX_NODES, 9), 8),
    ];
    for (name, edges, lmax) in cases {
        let r = check_budgets(
            &Bounds {
                name,
                wall_secs: 20,
            },
            edges,
            lmax,
        );
        assert_ne!(r.stats.nodes, 0, "{name}");
    }
}

#[test]
fn a_ladder_with_hundreds_of_thousands_of_rings_is_truncated_not_enumerated() {
    // 5^8 = 390625 elementary 8-rings through the layers: far beyond the 500 retained candidates
    let r = check_budgets(
        &Bounds {
            name: "ladder-8x5",
            wall_secs: 20,
        },
        ladder(8, 5),
        8,
    );
    assert_ne!(r.stats.truncated, Truncation::None, "{:?}", r.stats);
}

#[test]
fn hub_with_a_thousand_spokes_keeps_at_most_one_ring_through_the_hub() {
    let r = check_budgets(
        &Bounds {
            name: "hub-1000",
            wall_secs: 20,
        },
        hub(1_000),
        5,
    );
    assert_eq!(
        r.suggestions.len(),
        1,
        "rings are disjoint and all of them contain the hub"
    );
    assert_eq!(r.suggestions[0].legs.len(), 2);
}

#[test]
fn the_time_budget_binds_on_a_real_clock() {
    let edges = complete(40);
    let (r, elapsed) = within(20, move || {
        let started = Instant::now();
        let options = MatchOptions {
            time_budget_ms: Some(1),
            lmax: Some(8),
            ..MatchOptions::new(NOW)
        };
        let r = discover_cycles(&edges, &options, &LIMITS, &mut Wall::new()).unwrap();
        (r, started.elapsed())
    });
    assert_eq!(r.stats.truncated, Truncation::Time);
    assert!(elapsed < Duration::from_secs(15), "{elapsed:?}");
}

#[test]
fn input_size_limits_are_exact() {
    // MAX_NODES parties and MAX_INPUT_EDGES edges are accepted ...
    let at_limit = circulant(MAX_NODES, MAX_INPUT_EDGES / MAX_NODES);
    assert_eq!(at_limit.len(), MAX_INPUT_EDGES);
    let at = within(60, move || {
        discover_cycles(&at_limit, &MatchOptions::new(NOW), &LIMITS, &mut Zero)
    });
    assert!(at.is_ok(), "{at:?}");
    // ... one more node or one more edge is not
    let mut too_many_nodes = circulant(MAX_NODES, 2);
    too_many_nodes.push(edge("extra-a", "extra-b"));
    assert_eq!(
        discover_cycles(&too_many_nodes, &MatchOptions::new(NOW), &LIMITS, &mut Zero).unwrap_err(),
        MatchError::GraphTooLarge
    );
    let mut too_many_edges = circulant(MAX_NODES, MAX_INPUT_EDGES / MAX_NODES);
    too_many_edges.push(edge("c0000", "c1500"));
    assert_eq!(too_many_edges.len(), MAX_INPUT_EDGES + 1);
    assert_eq!(
        discover_cycles(&too_many_edges, &MatchOptions::new(NOW), &LIMITS, &mut Zero).unwrap_err(),
        MatchError::GraphTooLarge
    );
    // id length: 512 UTF-16 units accepted, 513 refused (only the party ids are long here)
    let ring = |n: usize| {
        let long = "x".repeat(n);
        let mut a = edge(&long, "y");
        let mut b = edge("y", &long);
        for (e, tag) in [(&mut a, "a"), (&mut b, "b")] {
            e.inventory_item_id = format!("i-{tag}");
            e.listing_cid = format!("l-{tag}");
            e.want_cid = format!("w-{tag}");
        }
        vec![a, b]
    };
    assert!(discover_cycles(
        &ring(MAX_ID_UNITS),
        &MatchOptions::new(NOW),
        &LIMITS,
        &mut Zero
    )
    .is_ok());
    assert_eq!(
        discover_cycles(
            &ring(MAX_ID_UNITS + 1),
            &MatchOptions::new(NOW),
            &LIMITS,
            &mut Zero
        )
        .unwrap_err(),
        MatchError::InvalidEdgeIdentity
    );
}

#[test]
fn hostile_edge_sets_are_errors_not_panics() {
    let none: Vec<MatchEdge> = Vec::new();
    assert!(discover_cycles(&none, &MatchOptions::new(NOW), &LIMITS, &mut Zero).is_ok());
    let self_loop = vec![edge("a", "a")];
    assert_eq!(
        discover_cycles(&self_loop, &MatchOptions::new(NOW), &LIMITS, &mut Zero).unwrap_err(),
        MatchError::InvalidEdgeIdentity
    );
    let dup = vec![edge("a", "b"), edge("a", "b")];
    assert_eq!(
        discover_cycles(&dup, &MatchOptions::new(NOW), &LIMITS, &mut Zero).unwrap_err(),
        MatchError::DuplicateDirectedEdge
    );
    let mut money = edge("a", "b");
    money.value_minor = "9".repeat(31);
    assert_eq!(
        discover_cycles(&[money], &MatchOptions::new(NOW), &LIMITS, &mut Zero).unwrap_err(),
        MatchError::InvalidEdgeMoney
    );
    let mut future = edge("a", "b");
    future.want_created_at = NOW + 1;
    assert_eq!(
        discover_cycles(&[future], &MatchOptions::new(NOW), &LIMITS, &mut Zero).unwrap_err(),
        MatchError::InvalidWantTimestamp
    );
    struct NanClock;
    impl MonotonicClock for NanClock {
        fn now_ms(&mut self) -> f64 {
            f64::NAN
        }
    }
    assert_eq!(
        discover_cycles(
            &complete(3),
            &MatchOptions::new(NOW),
            &LIMITS,
            &mut NanClock
        )
        .unwrap_err(),
        MatchError::InvalidMonotonicClock
    );
}

// ---- determinism ------------------------------------------------------------------------------

/// Linear congruential graph (same generator as the vectors): `edges` distinct directed edges.
fn lcg(seed: u32, nodes: u32, edges: usize) -> Vec<MatchEdge> {
    let mut state = seed;
    let mut next = move || {
        state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        f64::from(state) / 4_294_967_296.0
    };
    let mut seen = std::collections::BTreeSet::new();
    let mut out = Vec::new();
    while out.len() < edges {
        let (a, b) = (
            (next() * f64::from(nodes)) as u32,
            (next() * f64::from(nodes)) as u32,
        );
        if a != b && seen.insert((a, b)) {
            out.push(edge(&format!("p{a:04}"), &format!("p{b:04}")));
        }
    }
    out
}

fn run_fixed(edges: &[MatchEdge]) -> String {
    // the fixed clock removes the only nondeterministic output (`durationMs`)
    let options = MatchOptions::new(NOW);
    format!(
        "{:?}",
        discover_cycles(edges, &options, &LIMITS, &mut Zero).unwrap()
    )
}

#[test]
fn discovery_is_byte_identical_across_runs_and_threads() {
    let edges = std::sync::Arc::new(lcg(7, 120, 500));
    let baseline = run_fixed(&edges);
    assert_eq!(run_fixed(&edges), baseline, "second run");
    let handles: Vec<_> = (0..8)
        .map(|_| {
            let edges = edges.clone();
            thread::spawn(move || (0..3).map(|_| run_fixed(&edges)).collect::<Vec<_>>())
        })
        .collect();
    for h in handles {
        for got in h.join().unwrap() {
            assert_eq!(got, baseline);
        }
    }
}

#[test]
fn discovery_does_not_depend_on_input_order() {
    // CRP-CYC: the engine sorts its input; shuffling it must not change the answer
    let edges = lcg(11, 60, 200);
    let baseline = run_fixed(&edges);
    let mut rotated = edges.clone();
    for shift in [1, 7, 99] {
        rotated.rotate_left(shift);
        assert_eq!(run_fixed(&rotated), baseline, "rotation {shift}");
    }
    let mut reversed = edges;
    reversed.reverse();
    assert_eq!(run_fixed(&reversed), baseline, "reversed");
}

// ---- local matcher ----------------------------------------------------------------------------

fn synthetic_did(tag: u8, n: usize) -> String {
    let mut bytes = [0u8; 32];
    bytes[0] = tag;
    bytes[24..32].copy_from_slice(&(n as u64).to_be_bytes());
    classrupted_crypto::did_from_public_key(&classrupted_crypto::PublicKey::from_bytes(bytes))
}

fn candidate_json(i: usize) -> String {
    let (owner, lid) = (
        synthetic_did(0x10, i),
        format!("0195aaaa-0000-7000-8000-{i:012x}"),
    );
    format!(
        concat!(
            r#"{{"ownerId":"{o}","listingId":"{l}","remoteRevision":1,"cid":"cid-{i}","envelopes":[{{"synthetic":true}}],"#,
            r#""projection":{{"listingId":"{l}","ownerId":"{o}","revision":1,"kind":"sell","title":"Bicycle {i}","#,
            r#""description":"A public description for testing.","categoryId":"0195aaaa-0000-7000-8000-000000000384","#,
            r#""condition":"good","tags":["bike"],"locale":"en","regionCell":"u4pru","barterOptIn":false,"#,
            r#""availability":"available","value":{{"amount":"100","currency":"CAD"}},"expiresAt":"2026-11-26T00:01:00.000Z"}},"#,
            r#""observedAt":"2026-11-25T23:59:59.000Z","conflicted":false,"evidenceCids":["cid-{i}"]}}"#
        ),
        o = owner,
        l = lid,
        i = i
    )
}

fn json(text: &str) -> Value {
    parse_strict(text, &ParseOptions::default()).unwrap()
}

fn rows(n: usize) -> Value {
    json(&format!(
        "[{}]",
        (0..n).map(candidate_json).collect::<Vec<_>>().join(",")
    ))
}

const CRITERIA: &str = r#"{"kind":"sell"}"#;
const ME_DID: &str = "did:key:z6MkpgmJy4swaHSV2wBR9oiWbfcMKMQmjj5ZXYcE8Hw9H6r2";
const OPTIONS: &str =
    r#"{"ownerId":"did:key:z6MkpgmJy4swaHSV2wBR9oiWbfcMKMQmjj5ZXYcE8Hw9H6r2","now":1795651200000}"#;

fn local(candidates: &Value) -> Result<Vec<(String, u64, String)>, LocalMatchError> {
    match_local_candidates_value(
        &json(CRITERIA),
        candidates,
        &json(OPTIONS),
        &false,
        &UnicodeNfc,
    )
    .map(|v| {
        v.into_iter()
            .map(|s| (s.listing_id, s.revision, s.cid))
            .collect()
    })
}

#[test]
fn local_matcher_accepts_128_rows_and_refuses_129() {
    assert_eq!(MAX_LOCAL_MATCH_CANDIDATES, 128);
    let ok = local(&rows(128)).unwrap();
    assert_eq!(ok.len(), 128, "every row matches `kind: sell`");
    assert_eq!(local(&rows(129)), Err(LocalMatchError::PayloadTooLarge));
    // the count is checked before any row is read: 129 empty objects are still PAYLOAD_TOO_LARGE
    let hollow = json(&format!("[{}]", vec!["{}"; 129].join(",")));
    assert_eq!(local(&hollow), Err(LocalMatchError::PayloadTooLarge));
    let hollow_ok = json(&format!("[{}]", vec!["{}"; 128].join(",")));
    assert_eq!(local(&hollow_ok), Err(LocalMatchError::ValidationFailed));
    assert_eq!(local(&rows(0)).unwrap(), vec![]);
}

#[test]
fn local_matcher_blocked_owner_list_cap_is_exact() {
    let list = |n: usize| {
        let owners: Vec<String> = (0..n)
            .map(|i| format!("\"{}\"", synthetic_did(0x20, i)))
            .collect();
        json(&format!(
            "{{\"ownerId\":\"{ME_DID}\",\"now\":1795651200000,\"blockedOwners\":[{}]}}",
            owners.join(",")
        ))
    };
    let run =
        |o: &Value| match_local_candidates_value(&json(CRITERIA), &rows(3), o, &false, &UnicodeNfc);
    assert_eq!(MAX_BLOCKED_OWNERS, 2000);
    assert_eq!(run(&list(2000)).unwrap().len(), 3);
    assert_eq!(
        run(&list(2001)).unwrap_err(),
        LocalMatchError::ValidationFailed
    );
}

#[test]
fn local_matcher_is_deterministic_across_runs_and_threads() {
    let candidates = std::sync::Arc::new(rows(128));
    let baseline = local(&candidates).unwrap();
    let handles: Vec<_> = (0..8)
        .map(|_| {
            let c = candidates.clone();
            thread::spawn(move || (0..5).map(|_| local(&c).unwrap()).collect::<Vec<_>>())
        })
        .collect();
    for h in handles {
        for got in h.join().unwrap() {
            assert_eq!(got, baseline);
        }
    }
    // a raised cancellation flag wins over a valid input, every time
    let cancelled = match_local_candidates_value(
        &json(CRITERIA),
        &candidates,
        &json(OPTIONS),
        &true,
        &UnicodeNfc,
    );
    assert_eq!(cancelled.unwrap_err(), LocalMatchError::PreconditionFailed);
}

#[test]
#[ignore = "heavy: cargo test -p classrupted-conformance --test stress_matching -- --ignored"]
fn heavy_dense_graphs_and_many_threads() {
    for (name, edges, lmax) in [
        ("complete-80", complete(80), 8),
        ("ladder-6x55", ladder(6, 55), 6),
    ] {
        check_budgets(
            &Bounds {
                name,
                wall_secs: 60,
            },
            edges,
            lmax,
        );
    }
    let edges = std::sync::Arc::new(lcg(3, 800, 8_000));
    let baseline = run_fixed(&edges);
    let handles: Vec<_> = (0..16)
        .map(|_| {
            let edges = edges.clone();
            thread::spawn(move || run_fixed(&edges))
        })
        .collect();
    for h in handles {
        assert_eq!(h.join().unwrap(), baseline);
    }
}
