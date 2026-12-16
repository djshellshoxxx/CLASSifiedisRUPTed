//! Independent oracle for the cycle engine.
//!
//! The oracle shares no code with the engine's search: it enumerates **every ordered sequence of
//! distinct parties** (all permutations of all subsets of size `2..=lmax`), keeps those whose
//! consecutive legs exist, share one currency and use distinct items, canonicalises them by rotating
//! to the smallest giver in UTF-16 order, and de-duplicates. It then scores, ranks and selects with
//! its own implementation of the documented rules (README "Tie-break rules").
//!
//! Random graphs have at most 7 parties. The engine must reproduce, exactly:
//!
//! * the set of candidate rings (recorded through a wrapping [`RankingPolicy`]),
//! * `stats.cycles_found`,
//! * the selected suggestions: keys, legs, scores and order.
//!
//! Further properties: disjointness, ring validity, rotation invariance of the key, determinism under
//! permutation of the input edges, and "never panics on arbitrary input".
//!
//! The runner is seeded, so a failure reproduces; set `CLASSRUPTED_ORACLE_SEED` (a `u8`) to explore
//! other streams.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use classrupted_crypto::Sha256Hasher;
use classrupted_matching::cycle::{
    canonical_ring, cycle_key, discover_cycles, discover_cycles_with, CycleScore, FixedClock,
    MatchEdge, MatchLimits, MatchOptions, MatchResult, ProtocolRanking, RankedCycle, RankingPolicy,
    Truncation,
};
use proptest::collection::vec;
use proptest::prelude::*;
use proptest::test_runner::{Config, RngAlgorithm, TestRng, TestRunner};
use std::cell::RefCell;
use std::cmp::Ordering;
use std::collections::BTreeSet;
use std::sync::atomic::{AtomicUsize, Ordering as Atomic};

const NOW: i64 = 1_700_000_000_000;
const DAY: i64 = 86_400_000;
const LIMITS: MatchLimits = MatchLimits::PROTOCOL_DEFAULT;

/// Party names whose UTF-16 order differs from their UTF-8 order (`U+10000` is `D800 DC00` in
/// UTF-16, below `U+E000`, but above it in UTF-8).
const NAMES: [&str; 7] = ["m", "\u{FF5E}", "\u{10000}", "a", "Z", "~", "\u{E000}"];

const VALUES: [&str; 10] = [
    "0",
    "1",
    "2",
    "3",
    "999",
    "1000",
    "1001",
    "5000000000000",
    "123456789012345678901234567890",
    "999999999999999999999999999999",
];

fn utf16_cmp(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

fn runner(cases: u32) -> TestRunner {
    let seed: u8 = std::env::var("CLASSRUPTED_ORACLE_SEED")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(42);
    let config = Config {
        cases,
        failure_persistence: None,
        max_shrink_iters: 2_000,
        ..Config::default()
    };
    TestRunner::new_with_rng(
        config,
        TestRng::from_seed(RngAlgorithm::ChaCha, &[seed; 32]),
    )
}

// ------------------------------------------------------------------------------------------------
// Case generation
// ------------------------------------------------------------------------------------------------

#[derive(Clone, Debug)]
struct Slot {
    roll: u8,
    item: u8,
    listing: u8,
    offer: u8,
    value: u8,
    currency: u8,
    distance: i64,
    age_days: i64,
    age_ms: i64,
}

fn slot() -> impl Strategy<Value = Slot> {
    (
        0u8..100,
        0u8..8,
        0u8..3,
        0u8..8,
        0u8..10,
        0u8..10,
        0i64..=4,
        0i64..=400,
        0i64..DAY,
    )
        .prop_map(
            |(roll, item, listing, offer, value, currency, distance, age_days, age_ms)| Slot {
                roll,
                item,
                listing,
                offer,
                value,
                currency,
                distance,
                age_days,
                age_ms,
            },
        )
}

#[derive(Clone, Debug)]
struct Case {
    edges: Vec<MatchEdge>,
    lmax: i64,
    local: Option<String>,
    max_suggestions: i64,
    perm: Vec<u32>,
}

fn case() -> impl Strategy<Value = Case> {
    (
        prop_oneof![1 => 2usize..=4, 3 => 5usize..=7],
        15u8..70,
        vec(slot(), 49),
        prop_oneof![3 => 2i64..=3, 2 => 2i64..=8],
        proptest::option::of(0usize..8),
        1i64..=6,
        vec(any::<u32>(), 49),
    )
        .prop_map(|(n, density, slots, lmax, local, max_suggestions, perm)| {
            let mut edges = Vec::new();
            for i in 0..n {
                for j in 0..n {
                    if i == j {
                        continue;
                    }
                    let s = &slots[i * 7 + j];
                    if s.roll >= density {
                        continue;
                    }
                    edges.push(MatchEdge {
                        giver_id: NAMES[i].to_owned(),
                        receiver_id: NAMES[j].to_owned(),
                        inventory_item_id: if s.item < 3 {
                            format!("pool{}", s.item)
                        } else {
                            format!("item-{i}-{j}")
                        },
                        listing_cid: format!("L{}", s.listing),
                        want_cid: format!("w-{i}-{j}"),
                        receiver_offering_listing_cid: (s.offer < 2)
                            .then(|| format!("L{}", s.offer)),
                        value_minor: VALUES[usize::from(s.value)].to_owned(),
                        currency: if s.currency < 9 { "USD" } else { "EUR" }.to_owned(),
                        distance_bucket: s.distance,
                        want_created_at: NOW - s.age_days * DAY - s.age_ms,
                    });
                }
            }
            // Index 7 is a party that never appears in the graph.
            let local = local.map(|k| NAMES.get(k).map_or("absent-party", |name| name).to_owned());
            Case {
                edges,
                lmax,
                local,
                max_suggestions,
                perm,
            }
        })
}

// ------------------------------------------------------------------------------------------------
// The oracle
// ------------------------------------------------------------------------------------------------

type RingKey = Vec<(String, String)>;

struct Oracle {
    /// Every elementary same-currency item-distinct ring, canonically rotated.
    all: BTreeSet<RingKey>,
    /// Those that pass the offer and local-principal filters, as edge index lists.
    accepted: Vec<Vec<usize>>,
}

fn oracle_rings(edges: &[MatchEdge], lmax: usize, local: Option<&str>) -> Oracle {
    let mut parties: Vec<&str> = Vec::new();
    for e in edges {
        for p in [e.giver_id.as_str(), e.receiver_id.as_str()] {
            if !parties.contains(&p) {
                parties.push(p);
            }
        }
    }
    let n = parties.len();
    let ix = |p: &str| parties.iter().position(|q| *q == p).unwrap();
    let mut matrix: Vec<Vec<Option<usize>>> = vec![vec![None; n]; n];
    for (k, e) in edges.iter().enumerate() {
        let (g, r) = (ix(&e.giver_id), ix(&e.receiver_id));
        assert!(
            matrix[g][r].is_none(),
            "generator never emits duplicate directed edges"
        );
        matrix[g][r] = Some(k);
    }

    // Brute force: all ordered sequences of distinct parties, no shared code with the engine.
    fn extend(
        seq: &mut Vec<usize>,
        used: &mut Vec<bool>,
        n: usize,
        lmax: usize,
        matrix: &[Vec<Option<usize>>],
        edges: &[MatchEdge],
        out: &mut BTreeSet<Vec<usize>>,
    ) {
        if seq.len() >= 2 {
            let (last, first) = (seq[seq.len() - 1], seq[0]);
            if let Some(closing) = matrix[last][first] {
                let mut ring: Vec<usize> = seq
                    .windows(2)
                    .map(|w| matrix[w[0]][w[1]].unwrap())
                    .collect();
                ring.push(closing);
                let same_currency = ring
                    .iter()
                    .all(|&k| edges[k].currency == edges[ring[0]].currency);
                let items: BTreeSet<&str> = ring
                    .iter()
                    .map(|&k| edges[k].inventory_item_id.as_str())
                    .collect();
                if same_currency && items.len() == ring.len() {
                    let start = (0..ring.len())
                        .min_by(|&a, &b| {
                            utf16_cmp(&edges[ring[a]].giver_id, &edges[ring[b]].giver_id)
                        })
                        .unwrap();
                    let rotated: Vec<usize> = ring[start..]
                        .iter()
                        .chain(ring[..start].iter())
                        .copied()
                        .collect();
                    out.insert(rotated);
                }
            }
        }
        if seq.len() == lmax {
            return;
        }
        for next in 0..n {
            if used[next] {
                continue;
            }
            if let Some(&last) = seq.last() {
                if matrix[last][next].is_none() {
                    continue;
                }
            }
            used[next] = true;
            seq.push(next);
            extend(seq, used, n, lmax, matrix, edges, out);
            seq.pop();
            used[next] = false;
        }
    }

    let mut found = BTreeSet::new();
    extend(
        &mut Vec::new(),
        &mut vec![false; n],
        n,
        lmax,
        &matrix,
        edges,
        &mut found,
    );

    let key_of = |ring: &[usize]| -> RingKey {
        ring.iter()
            .map(|&k| (edges[k].giver_id.clone(), edges[k].receiver_id.clone()))
            .collect()
    };
    let all: BTreeSet<RingKey> = found.iter().map(|r| key_of(r)).collect();
    let accepted = found
        .into_iter()
        .filter(|ring| {
            let offers_ok = (0..ring.len()).all(|i| {
                let leg = &edges[ring[i]];
                let next = &edges[ring[(i + 1) % ring.len()]];
                leg.receiver_offering_listing_cid
                    .as_ref()
                    .is_none_or(|o| *o == next.listing_cid)
            });
            let local_ok = local.is_none_or(|p| ring.iter().any(|&k| edges[k].giver_id == p));
            offers_ok && local_ok
        })
        .collect();
    Oracle { all, accepted }
}

struct OracleScore {
    participants: u32,
    imbalance_permille: u32,
    max_distance_bucket: u32,
    oldest_want_age_days: u64,
}

fn oracle_score(legs: &[&MatchEdge], now: i64) -> OracleScore {
    let value = |e: &MatchEdge| e.value_minor.parse::<u128>().unwrap();
    let mut imbalance = 0u128;
    for i in 0..legs.len() {
        let (a, b) = (value(legs[i]), value(legs[(i + 1) % legs.len()]));
        let (hi, lo) = (a.max(b), a.min(b));
        if hi > 0 {
            imbalance = imbalance.max(((hi - lo) * 1000).div_ceil(hi));
        }
    }
    let oldest = legs.iter().map(|e| e.want_created_at).min().unwrap();
    OracleScore {
        participants: legs.len() as u32,
        imbalance_permille: imbalance as u32,
        max_distance_bucket: legs.iter().map(|e| e.distance_bucket).max().unwrap() as u32,
        oldest_want_age_days: ((now - oldest) / DAY) as u64,
    }
}

struct Ranked {
    ring: Vec<usize>,
    key: String,
    score: OracleScore,
}

fn oracle_select(
    edges: &[MatchEdge],
    accepted: &[Vec<usize>],
    now: i64,
    max_suggestions: usize,
) -> Vec<Ranked> {
    let mut ranked: Vec<Ranked> = accepted
        .iter()
        .map(|ring| {
            let legs: Vec<MatchEdge> = ring.iter().map(|&k| edges[k].clone()).collect();
            let refs: Vec<&MatchEdge> = legs.iter().collect();
            Ranked {
                ring: ring.clone(),
                key: cycle_key(&legs, &LIMITS, &Sha256Hasher).unwrap(),
                score: oracle_score(&refs, now),
            }
        })
        .collect();
    ranked.sort_by(|a, b| {
        b.score
            .participants
            .cmp(&a.score.participants)
            .then(
                a.score
                    .imbalance_permille
                    .div_ceil(10)
                    .cmp(&b.score.imbalance_permille.div_ceil(10)),
            )
            .then(
                a.score
                    .max_distance_bucket
                    .cmp(&b.score.max_distance_bucket),
            )
            .then(
                b.score
                    .oldest_want_age_days
                    .cmp(&a.score.oldest_want_age_days),
            )
            .then(a.key.as_bytes().cmp(b.key.as_bytes()))
    });
    let mut used_parties = BTreeSet::new();
    let mut used_items = BTreeSet::new();
    let mut out = Vec::new();
    for r in ranked {
        let clash = r.ring.iter().any(|&k| {
            used_parties.contains(&edges[k].giver_id)
                || used_items.contains(&edges[k].inventory_item_id)
        });
        if clash {
            continue;
        }
        for &k in &r.ring {
            used_parties.insert(edges[k].giver_id.clone());
            used_items.insert(edges[k].inventory_item_id.clone());
        }
        out.push(r);
        if out.len() == max_suggestions {
            break;
        }
    }
    out
}

/// Records every candidate that reaches the scoring step (after the offer and local filters).
struct Recorder {
    seen: RefCell<Vec<RingKey>>,
}

impl RankingPolicy for Recorder {
    fn score(
        &self,
        legs: &[&MatchEdge],
        now: i64,
    ) -> Result<CycleScore, classrupted_matching::cycle::MatchError> {
        self.seen.borrow_mut().push(
            legs.iter()
                .map(|e| (e.giver_id.clone(), e.receiver_id.clone()))
                .collect(),
        );
        ProtocolRanking.score(legs, now)
    }

    fn compare(&self, a: &RankedCycle<'_>, b: &RankedCycle<'_>) -> Ordering {
        ProtocolRanking.compare(a, b)
    }
}

// ------------------------------------------------------------------------------------------------
// Properties
// ------------------------------------------------------------------------------------------------

fn run(case: &Case, edges: &[MatchEdge], ranking: &dyn RankingPolicy) -> MatchResult {
    let options = MatchOptions {
        now: NOW,
        local_principal: case.local.as_deref(),
        lmax: Some(case.lmax),
        expansion_budget: None,
        time_budget_ms: None,
        max_suggestions: Some(case.max_suggestions),
    };
    discover_cycles_with(
        edges,
        &options,
        &LIMITS,
        &mut FixedClock(0.0),
        &Sha256Hasher,
        ranking,
    )
    .expect("generated cases are valid")
}

/// How many accepted cases exercised each feature, so the test cannot pass vacuously.
static CHECKED: AtomicUsize = AtomicUsize::new(0);
static WITH_SUGGESTIONS: AtomicUsize = AtomicUsize::new(0);
static MULTIPLE_SUGGESTIONS: AtomicUsize = AtomicUsize::new(0);
static OFFER_FILTERED: AtomicUsize = AtomicUsize::new(0);
static LOCAL_FILTERED: AtomicUsize = AtomicUsize::new(0);
static LONG_RINGS: AtomicUsize = AtomicUsize::new(0);
static CAPPED_SELECTION: AtomicUsize = AtomicUsize::new(0);

fn check_case(case: &Case) -> Result<(), TestCaseError> {
    let oracle = oracle_rings(&case.edges, case.lmax as usize, case.local.as_deref());
    // Keep clear of the 500-candidate truncation, which is covered by `resources.rs`.
    prop_assume!(oracle.all.len() < 400);

    let recorder = Recorder {
        seen: RefCell::new(Vec::new()),
    };
    let result = run(case, &case.edges, &recorder);
    prop_assert_eq!(result.stats.truncated, Truncation::None);

    // Candidate set.
    let seen = recorder.seen.into_inner();
    let seen_set: BTreeSet<RingKey> = seen.iter().cloned().collect();
    prop_assert_eq!(seen.len(), seen_set.len(), "a ring was offered twice");
    let expected_set: BTreeSet<RingKey> = oracle
        .accepted
        .iter()
        .map(|ring| {
            ring.iter()
                .map(|&k| {
                    (
                        case.edges[k].giver_id.clone(),
                        case.edges[k].receiver_id.clone(),
                    )
                })
                .collect()
        })
        .collect();
    prop_assert_eq!(&seen_set, &expected_set);
    prop_assert_eq!(result.stats.cycles_found as usize, oracle.all.len());

    // Ranked, selected suggestions.
    let expected = oracle_select(
        &case.edges,
        &oracle.accepted,
        NOW,
        case.max_suggestions as usize,
    );
    prop_assert_eq!(result.suggestions.len(), expected.len());
    for (got, want) in result.suggestions.iter().zip(&expected) {
        prop_assert_eq!(&got.cycle_key, &want.key);
        let legs: Vec<MatchEdge> = want.ring.iter().map(|&k| case.edges[k].clone()).collect();
        prop_assert_eq!(&got.legs, &legs);
        prop_assert_eq!(got.score.participants, want.score.participants);
        prop_assert_eq!(got.score.imbalance_permille, want.score.imbalance_permille);
        prop_assert_eq!(
            got.score.max_distance_bucket,
            want.score.max_distance_bucket
        );
        prop_assert_eq!(
            got.score.oldest_want_age_days,
            want.score.oldest_want_age_days
        );
    }

    CHECKED.fetch_add(1, Atomic::Relaxed);
    if !result.suggestions.is_empty() {
        WITH_SUGGESTIONS.fetch_add(1, Atomic::Relaxed);
    }
    if result.suggestions.len() > 1 {
        MULTIPLE_SUGGESTIONS.fetch_add(1, Atomic::Relaxed);
    }
    if oracle.accepted.len() < oracle.all.len() && case.local.is_none() {
        OFFER_FILTERED.fetch_add(1, Atomic::Relaxed);
    }
    if case.local.is_some()
        && !oracle.accepted.is_empty()
        && oracle.accepted.len() < oracle.all.len()
    {
        LOCAL_FILTERED.fetch_add(1, Atomic::Relaxed);
    }
    if result.suggestions.iter().any(|s| s.legs.len() >= 4) {
        LONG_RINGS.fetch_add(1, Atomic::Relaxed);
    }
    if result.suggestions.len() == case.max_suggestions as usize {
        CAPPED_SELECTION.fetch_add(1, Atomic::Relaxed);
    }

    // Invariants of the output, checked independently of the expected values.
    let mut parties = BTreeSet::new();
    let mut items = BTreeSet::new();
    for s in &result.suggestions {
        prop_assert!((2..=case.lmax as usize).contains(&s.legs.len()));
        prop_assert_eq!(canonical_ring(&s.legs, &LIMITS).unwrap(), s.legs.clone());
        prop_assert_eq!(
            cycle_key(&s.legs, &LIMITS, &Sha256Hasher).unwrap(),
            s.cycle_key.clone()
        );
        for rotation in 1..s.legs.len() {
            let mut rotated = s.legs.clone();
            rotated.rotate_left(rotation);
            prop_assert_eq!(
                cycle_key(&rotated, &LIMITS, &Sha256Hasher).unwrap(),
                s.cycle_key.clone()
            );
        }
        prop_assert!(s.legs.iter().all(|l| l.currency == s.legs[0].currency));
        for leg in &s.legs {
            prop_assert!(
                parties.insert(leg.giver_id.clone()),
                "party reused across suggestions"
            );
            prop_assert!(
                items.insert(leg.inventory_item_id.clone()),
                "item reused across suggestions"
            );
        }
        if let Some(p) = &case.local {
            prop_assert!(s.legs.iter().any(|l| &l.giver_id == p));
        }
    }
    prop_assert!(result.suggestions.len() <= case.max_suggestions as usize);

    // Determinism under permutation of the input.
    let mut order: Vec<usize> = (0..case.edges.len()).collect();
    order.sort_by_key(|&i| (case.perm[i], i));
    let shuffled: Vec<MatchEdge> = order.iter().map(|&i| case.edges[i].clone()).collect();
    let again = run(case, &shuffled, &ProtocolRanking);
    prop_assert_eq!(&again, &result);
    let reversed: Vec<MatchEdge> = case.edges.iter().rev().cloned().collect();
    prop_assert_eq!(&run(case, &reversed, &ProtocolRanking), &result);
    Ok(())
}

#[test]
fn rust_engine_matches_brute_force_oracle_on_random_graphs() {
    let mut runner = runner(1_200);
    runner.run(&case(), |c| check_case(&c)).unwrap();
    let get = |c: &AtomicUsize| c.load(Atomic::Relaxed);
    eprintln!(
        "oracle coverage: checked={} with_suggestions={} multiple={} offer_filtered={} local_filtered={} long_rings={} capped={}",
        get(&CHECKED),
        get(&WITH_SUGGESTIONS),
        get(&MULTIPLE_SUGGESTIONS),
        get(&OFFER_FILTERED),
        get(&LOCAL_FILTERED),
        get(&LONG_RINGS),
        get(&CAPPED_SELECTION)
    );
    assert!(get(&CHECKED) >= 1_000);
    assert!(get(&WITH_SUGGESTIONS) >= 300, "too few cases with a ring");
    assert!(
        get(&MULTIPLE_SUGGESTIONS) >= 50,
        "too few cases with several rings"
    );
    assert!(get(&OFFER_FILTERED) >= 50, "offer filter barely exercised");
    assert!(
        get(&LOCAL_FILTERED) >= 30,
        "local principal filter barely exercised"
    );
    assert!(get(&LONG_RINGS) >= 30, "rings of 4+ legs barely exercised");
    assert!(
        get(&CAPPED_SELECTION) >= 30,
        "max_suggestions cap barely exercised"
    );
}

#[test]
fn oracle_finds_known_rings_in_hand_built_graphs() {
    // Self-check of the oracle itself on graphs whose rings are known by inspection.
    let edge = |g: &str, r: &str, item: &str| MatchEdge {
        giver_id: g.into(),
        receiver_id: r.into(),
        inventory_item_id: item.into(),
        listing_cid: format!("l-{item}"),
        want_cid: format!("w-{g}-{r}"),
        receiver_offering_listing_cid: None,
        value_minor: "100".into(),
        currency: "USD".into(),
        distance_bucket: 0,
        want_created_at: 0,
    };
    // Triangle plus both reverse edges: 3 two-cycles and 2 three-cycles.
    let mut edges = Vec::new();
    for (a, b) in [
        ("a", "b"),
        ("b", "c"),
        ("c", "a"),
        ("b", "a"),
        ("c", "b"),
        ("a", "c"),
    ] {
        edges.push(edge(a, b, &format!("{a}{b}")));
    }
    assert_eq!(oracle_rings(&edges, 3, None).all.len(), 5);
    assert_eq!(oracle_rings(&edges, 2, None).all.len(), 3);
    // A single directed 4-ring is invisible at lmax 3.
    let ring4: Vec<MatchEdge> = [("a", "b"), ("b", "c"), ("c", "d"), ("d", "a")]
        .iter()
        .map(|(g, r)| edge(g, r, &format!("{g}{r}")))
        .collect();
    assert_eq!(oracle_rings(&ring4, 3, None).all.len(), 0);
    assert_eq!(oracle_rings(&ring4, 4, None).all.len(), 1);
    assert_eq!(oracle_rings(&ring4, 4, Some("c")).accepted.len(), 1);
    assert_eq!(oracle_rings(&ring4, 4, Some("zz")).accepted.len(), 0);
    // Shared item makes a ring impossible.
    let shared: Vec<MatchEdge> = [("a", "b"), ("b", "a")]
        .iter()
        .map(|(g, r)| edge(g, r, "same"))
        .collect();
    assert_eq!(oracle_rings(&shared, 2, None).all.len(), 0);
}

// ------------------------------------------------------------------------------------------------
// No panic on arbitrary input
// ------------------------------------------------------------------------------------------------

fn any_text() -> impl Strategy<Value = String> {
    prop_oneof![
        3 => "[a-c]{1,2}",
        1 => any::<String>(),
        1 => Just(String::new()),
        1 => "[0-9]{0,32}",
        1 => "[A-Z]{0,4}",
        1 => Just("\u{10000}".repeat(300)),
    ]
}

fn any_edge() -> impl Strategy<Value = MatchEdge> {
    (
        any_text(),
        any_text(),
        any_text(),
        any_text(),
        any_text(),
        proptest::option::of(any_text()),
        any_text(),
        any_text(),
        prop_oneof![3 => 0i64..=4, 1 => any::<i64>()],
        prop_oneof![3 => 0i64..=NOW, 1 => any::<i64>()],
    )
        .prop_map(
            |(
                giver_id,
                receiver_id,
                inventory_item_id,
                listing_cid,
                want_cid,
                offer,
                value,
                currency,
                distance,
                created,
            )| {
                MatchEdge {
                    giver_id,
                    receiver_id,
                    inventory_item_id,
                    listing_cid,
                    want_cid,
                    receiver_offering_listing_cid: offer,
                    value_minor: value,
                    currency,
                    distance_bucket: distance,
                    want_created_at: created,
                }
            },
        )
}

fn any_opt() -> impl Strategy<Value = Option<i64>> {
    proptest::option::of(prop_oneof![3 => -2i64..=12, 1 => any::<i64>()])
}

#[test]
fn arbitrary_input_never_panics() {
    let strategy = (
        vec(any_edge(), 0..10),
        prop_oneof![3 => 0i64..=NOW, 1 => any::<i64>()],
        proptest::option::of(any_text()),
        any_opt(),
        any_opt(),
        any_opt(),
        any_opt(),
    );
    runner(1_500)
        .run(
            &strategy,
            |(edges, now, local, lmax, expansions, time, suggestions)| {
                let options = MatchOptions {
                    now,
                    local_principal: local.as_deref(),
                    lmax,
                    expansion_budget: expansions,
                    time_budget_ms: time,
                    max_suggestions: suggestions,
                };
                let _ = discover_cycles(&edges, &options, &LIMITS, &mut FixedClock(0.0));
                let _ = canonical_ring(&edges, &LIMITS);
                let _ = cycle_key(&edges, &LIMITS, &Sha256Hasher);
                Ok(())
            },
        )
        .unwrap();
}

#[test]
fn corrupting_one_field_of_a_valid_graph_never_panics() {
    let strategy = (case(), 0usize..64, any_text(), any::<i64>(), 0u8..9);
    runner(800)
        .run(&strategy, |(c, which, text, number, field)| {
            let mut edges = c.edges.clone();
            if edges.is_empty() {
                return Ok(());
            }
            let k = which % edges.len();
            let e = &mut edges[k];
            match field {
                0 => e.giver_id = text,
                1 => e.receiver_id = text,
                2 => e.inventory_item_id = text,
                3 => e.listing_cid = text,
                4 => e.want_cid = text,
                5 => e.receiver_offering_listing_cid = Some(text),
                6 => e.value_minor = text,
                7 => e.distance_bucket = number,
                _ => e.want_created_at = number,
            }
            let options = MatchOptions {
                now: NOW,
                local_principal: c.local.as_deref(),
                lmax: Some(c.lmax),
                expansion_budget: None,
                time_budget_ms: None,
                max_suggestions: Some(c.max_suggestions),
            };
            let _ = discover_cycles(&edges, &options, &LIMITS, &mut FixedClock(0.0));
            Ok(())
        })
        .unwrap();
}
