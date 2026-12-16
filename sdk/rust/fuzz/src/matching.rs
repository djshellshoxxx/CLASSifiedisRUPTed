//! Targets `cycle_discover` and `local_match`.

use crate::reader::Reader;
use classrupted_codec::{parse_strict, ParseOptions, Value};
use classrupted_crypto::Sha256Hasher;
use classrupted_matching::cycle::{
    cycle_key, discover_cycles, MatchEdge, MatchLimits, MatchOptions, MatchResult, MonotonicClock,
    ProtocolRanking, RankedCycle, RankingPolicy, Truncation, DEFAULT_EXPANSION_BUDGET,
    DEFAULT_LMAX, DEFAULT_MAX_SUGGESTIONS,
};
use classrupted_matching::local::{
    match_local_candidates, match_local_candidates_value, LocalMatchError, LocalMatchOptions,
    LocalMatchSuggestion, NeverCancelled, UnicodeNfc, MAX_LOCAL_MATCH_CANDIDATES,
};
use core::cmp::Ordering;

/// Party names: ASCII, a private-use BMP char above the surrogate range, a full-width char, and
/// astral chars, so that UTF-16 code-unit order differs from code point order.
const IDS: [&str; 12] = [
    "a",
    "b",
    "c",
    "ab",
    "Z",
    "0",
    "\u{e000}",
    "\u{ff5e}",
    "\u{10000}",
    "\u{1F600}x",
    "aa",
    "~",
];
const VALUES: [&str; 6] = [
    "0",
    "1",
    "100",
    "1000",
    "99999999999999999999999999999",
    "07",
];

#[derive(Clone, Copy)]
enum ClockKind {
    Fixed(f64),
    Tick(f64),
}

struct TestClock {
    kind: ClockKind,
    calls: u32,
}

impl MonotonicClock for TestClock {
    fn now_ms(&mut self) -> f64 {
        let i = f64::from(self.calls);
        self.calls += 1;
        match self.kind {
            ClockKind::Fixed(v) => v,
            ClockKind::Tick(step) => step * i,
        }
    }
}

fn clock(kind: ClockKind) -> TestClock {
    TestClock { kind, calls: 0 }
}

/// The fields of a result that are comparable across runs (`duration_ms` may be NaN).
type Comparable = Result<(Vec<(String, Vec<MatchEdge>)>, String, [u32; 4], Truncation), String>;

fn comparable(r: &Result<MatchResult, classrupted_matching::cycle::MatchError>) -> Comparable {
    match r {
        Ok(m) => Ok((
            m.suggestions
                .iter()
                .map(|s| (s.cycle_key.clone(), s.legs.clone()))
                .collect(),
            m.input_hash.clone(),
            [
                m.stats.nodes,
                m.stats.edges,
                m.stats.expansions,
                m.stats.cycles_found,
            ],
            m.stats.truncated,
        )),
        Err(e) => Err(format!("{e:?}")),
    }
}

/// `cycle_discover`.
///
/// Input (every field one byte, see `Reader`): `n_sel lmax_sel budget_sel sugg_sel principal_sel
/// clock_sel time_sel flags` then 7-byte edges `(from,to,item,value,currency,distance,age)` (at most
/// 48), over at most 12 parties, 6 items, 2 currencies. Out-of-range option selectors are included on
/// purpose (error paths).
///
/// Invariants on `Ok`: deterministic; independent of input order (reversal); every suggestion is an
/// elementary directed cycle made of input edges, length `2..=lmax`, one currency, distinct givers and
/// items; its `cycleKey` equals `cycle_key` of the ring and of every rotation, and it starts at the
/// smallest giver in UTF-16 order; suggestions are pairwise disjoint (givers and items), unique, in
/// ranking order and at most `max_suggestions`; `expansions <= expansion_budget`;
/// `suggestions <= cycles_found`; a `local_principal` gives in every suggestion.
pub fn cycle_discover(data: &[u8]) {
    let mut r = Reader::new(data);
    let n = usize::from(2 + r.u8() % 11);
    let lmax_sel = r.u8() % 12;
    let budget_sel = r.u8() % 6;
    let sugg_sel = r.u8() % 6;
    let principal_sel = r.u8() % 16;
    let clock_sel = r.u8() % 4;
    let time_sel = r.u8() % 3;
    let flags = r.u8();

    let lmax = match lmax_sel {
        0 => None,
        1 => Some(1),
        k => Some(i64::from(k) - 1), // 2..=10 (9 and 10 are out of range)
    };
    let expansion_budget =
        [None, Some(1), Some(10), Some(100), Some(1000), Some(0)][usize::from(budget_sel)];
    let max_suggestions =
        [None, Some(1), Some(2), Some(5), Some(500), Some(0)][usize::from(sugg_sel)];
    let time_budget_ms = [Some(1), Some(250), None][usize::from(time_sel)];
    let clock_kind = [
        ClockKind::Fixed(0.0),
        ClockKind::Tick(0.5),
        ClockKind::Tick(250.0),
        ClockKind::Fixed(f64::NAN),
    ][usize::from(clock_sel)];
    let principal: Option<String> = match usize::from(principal_sel) {
        i if i < n => Some(IDS[i % IDS.len()].to_owned()),
        15 => Some(String::new()),
        _ => None,
    };
    let now: i64 = if flags & 1 == 0 {
        20_000_000_000
    } else {
        1_000_000
    };

    let mut edges: Vec<MatchEdge> = Vec::new();
    while edges.len() < 48 && r.remaining() >= 7 {
        let [from, to, item, value, cur, dist, age]: [u8; 7] = r.array();
        let (f, t) = (usize::from(from) % n, usize::from(to) % n);
        edges.push(MatchEdge {
            giver_id: IDS[f % IDS.len()].to_owned(),
            receiver_id: IDS[t % IDS.len()].to_owned(),
            inventory_item_id: format!("i{}", item % 6),
            listing_cid: format!("l{f}"),
            want_cid: format!("w{t}"),
            receiver_offering_listing_cid: (flags & 2 != 0 && item & 0x40 != 0).then(|| {
                format!(
                    "l{}",
                    if flags & 4 != 0 {
                        usize::from(age) % n
                    } else {
                        t
                    }
                )
            }),
            value_minor: VALUES[usize::from(value) % VALUES.len()].to_owned(),
            currency: if cur % 8 == 7 {
                "cad".to_owned()
            } else {
                ["CAD", "USD"][usize::from(cur) % 2].to_owned()
            },
            distance_bucket: i64::from(dist % 6),
            want_created_at: i64::from(age) * 43_200_000,
        });
    }

    let limits = MatchLimits::PROTOCOL_DEFAULT;
    let options = MatchOptions {
        now,
        local_principal: principal.as_deref(),
        lmax,
        expansion_budget,
        time_budget_ms,
        max_suggestions,
    };
    let run = |e: &[MatchEdge]| discover_cycles(e, &options, &limits, &mut clock(clock_kind));
    let first = run(&edges);
    assert_eq!(
        comparable(&first),
        comparable(&run(&edges)),
        "not deterministic"
    );
    let mut reversed = edges.clone();
    reversed.reverse();
    let second = run(&reversed);
    assert_eq!(
        first.is_ok(),
        second.is_ok(),
        "input order changes validity"
    );
    if first.is_ok() {
        assert_eq!(
            comparable(&first),
            comparable(&second),
            "result depends on input order"
        );
    }
    let Ok(result) = first else { return };

    let lmax = usize::try_from(lmax.unwrap_or(DEFAULT_LMAX)).expect("validated lmax");
    let budget =
        u32::try_from(expansion_budget.unwrap_or(DEFAULT_EXPANSION_BUDGET)).expect("budget");
    let max_sugg =
        usize::try_from(max_suggestions.unwrap_or(DEFAULT_MAX_SUGGESTIONS)).expect("max");
    assert!(
        result.stats.expansions <= budget,
        "expansion budget exceeded"
    );
    assert!(
        result.suggestions.len() <= max_sugg,
        "more suggestions than max_suggestions"
    );
    assert!(result.suggestions.len() <= result.stats.cycles_found as usize);
    assert!(result.stats.truncated != Truncation::Expansions || result.stats.expansions == budget);
    assert_eq!(result.stats.edges as usize, edges.len());

    let mut givers: Vec<&str> = Vec::new();
    let mut items: Vec<&str> = Vec::new();
    let mut keys: Vec<&str> = Vec::new();
    for s in &result.suggestions {
        let legs = &s.legs;
        assert!(
            (2..=lmax).contains(&legs.len()),
            "ring length {} outside 2..={lmax}",
            legs.len()
        );
        assert_eq!(s.score.participants as usize, legs.len());
        for (i, leg) in legs.iter().enumerate() {
            assert!(edges.contains(leg), "leg is not an input edge");
            let next = &legs[(i + 1) % legs.len()];
            assert_eq!(leg.receiver_id, next.giver_id, "not a closed ring");
            assert_eq!(
                leg.currency, legs[0].currency,
                "mixed currencies in one ring"
            );
            assert!(
                !givers.contains(&leg.giver_id.as_str()),
                "suggestions share a party"
            );
            assert!(
                !items.contains(&leg.inventory_item_id.as_str()),
                "suggestions share an item"
            );
            givers.push(&leg.giver_id);
            items.push(&leg.inventory_item_id);
        }
        assert!(
            legs.iter().all(
                |l| classrupted_codec::cmp_utf16(&legs[0].giver_id, &l.giver_id)
                    != Ordering::Greater
            ),
            "ring does not start at the smallest giver"
        );
        assert_eq!(
            cycle_key(legs, &limits, &Sha256Hasher).as_deref(),
            Ok(s.cycle_key.as_str())
        );
        for k in 1..legs.len() {
            let rotated: Vec<MatchEdge> =
                legs[k..].iter().chain(legs[..k].iter()).cloned().collect();
            assert_eq!(
                cycle_key(&rotated, &limits, &Sha256Hasher).as_deref(),
                Ok(s.cycle_key.as_str()),
                "cycleKey changes under rotation {k}"
            );
        }
        assert!(!keys.contains(&s.cycle_key.as_str()), "duplicate cycleKey");
        keys.push(&s.cycle_key);
        if let Some(p) = &principal {
            assert!(
                legs.iter().any(|l| &l.giver_id == p),
                "ring without the local principal"
            );
        }
    }
    for w in result.suggestions.windows(2) {
        let a = RankedCycle {
            score: &w[0].score,
            cycle_key: &w[0].cycle_key,
        };
        let b = RankedCycle {
            score: &w[1].score,
            cycle_key: &w[1].cycle_key,
        };
        assert_ne!(
            ProtocolRanking.compare(&a, &b),
            Ordering::Greater,
            "suggestions are not in ranking order"
        );
    }
}

fn fixed_options(v: &Value) -> Option<(String, i64, Option<Vec<String>>)> {
    let o = v.as_object()?;
    if !o
        .keys()
        .all(|k| matches!(k, "ownerId" | "now" | "blockedOwners"))
    {
        return None;
    }
    let owner = o.get("ownerId")?.as_str()?.to_owned();
    let now = o.get("now")?.as_integer()?;
    let blocked = match o.get("blockedOwners") {
        None => None,
        Some(b) => Some(
            b.as_array()?
                .iter()
                .map(|x| x.as_str().map(str::to_owned))
                .collect::<Option<Vec<_>>>()?,
        ),
    };
    Some((owner, now, blocked))
}

/// `local_match`: input is one JSON document `{"criteria":..,"candidates":..,"options":..}` (missing
/// members are `null`). Invariants: never panics; deterministic; `Ok` results have at most 128 entries,
/// are strictly ascending by `(owner_id, listing_id)` in code point order, each is a retained input row
/// (same owner, listing, revision, cid), never the caller's own or a blocked owner; more than 128 rows
/// is `PayloadTooLarge`; an `Ok` result does not depend on candidate order; a raised cancellation never
/// yields `Ok`; the typed options API agrees with the untrusted-value API.
pub fn local_match(data: &[u8]) {
    let Ok(text) = core::str::from_utf8(data) else {
        return;
    };
    let Ok(doc) = parse_strict(text, &ParseOptions::default()) else {
        return;
    };
    let null = Value::Null;
    let member = |k: &str| doc.as_object().and_then(|o| o.get(k)).unwrap_or(&null);
    let (criteria, candidates, options) =
        (member("criteria"), member("candidates"), member("options"));
    let text_norm = UnicodeNfc;

    let first =
        match_local_candidates_value(criteria, candidates, options, &NeverCancelled, &text_norm);
    let again =
        match_local_candidates_value(criteria, candidates, options, &NeverCancelled, &text_norm);
    assert_eq!(first, again, "not deterministic");
    assert!(
        match_local_candidates_value(criteria, candidates, options, &true, &text_norm).is_err(),
        "cancelled call returned Ok"
    );

    let rows = candidates.as_array();
    if rows.is_some_and(|r| r.len() > MAX_LOCAL_MATCH_CANDIDATES) {
        assert_eq!(
            first,
            Err(LocalMatchError::PayloadTooLarge),
            "oversized candidate list not rejected"
        );
    }
    let Ok(found) = first else { return };
    let rows = rows.expect("Ok implies an array");
    assert!(found.len() <= MAX_LOCAL_MATCH_CANDIDATES);
    for w in found.windows(2) {
        assert!(
            (w[0].owner_id.as_str(), w[0].listing_id.as_str())
                < (w[1].owner_id.as_str(), w[1].listing_id.as_str()),
            "results not strictly ascending by (owner, listing)"
        );
    }
    let fixed = fixed_options(options);
    for s in &found {
        let present = rows.iter().filter_map(Value::as_object).any(|row| {
            row.get("ownerId").and_then(Value::as_str) == Some(&s.owner_id)
                && row.get("listingId").and_then(Value::as_str) == Some(&s.listing_id)
                && row.get("cid").and_then(Value::as_str) == Some(&s.cid)
                && row.get("remoteRevision").and_then(Value::as_f64) == Some(s.revision as f64)
        });
        assert!(present, "suggestion is not an input row");
        if let Some((owner, _, blocked)) = &fixed {
            assert_ne!(&s.owner_id, owner, "own listing suggested");
            assert!(
                !blocked.as_ref().is_some_and(|b| b.contains(&s.owner_id)),
                "blocked owner suggested"
            );
        }
    }
    let mut rev = rows.to_vec();
    rev.reverse();
    let reversed = match_local_candidates_value(
        criteria,
        &Value::Array(rev),
        options,
        &NeverCancelled,
        &text_norm,
    );
    assert_eq!(
        reversed.as_ref(),
        Ok(&found),
        "Ok result depends on candidate order"
    );

    if let Some((owner, now, blocked)) = fixed {
        let typed = LocalMatchOptions {
            owner_id: &owner,
            now,
            blocked_owners: blocked.as_deref(),
        };
        let t: Result<Vec<LocalMatchSuggestion>, _> =
            match_local_candidates(criteria, candidates, &typed, &NeverCancelled, &text_norm);
        assert_eq!(
            t.as_ref(),
            Ok(&found),
            "typed and untrusted options APIs disagree"
        );
    }
}
