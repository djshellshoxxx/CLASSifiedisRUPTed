//! Standalone example: generic multi-party resource exchange cycle discovery & local filtering.
//!
//! Demonstrates consuming `classrupted-sdk::matching` for a **community library book swap**
//! completely unrelated to ClassRupted:
//! 1. Multi-party directed cycle discovery (`matching::cycle::discover_cycles`) finding a 3-way
//!    book exchange ring (`Alice -> Bob -> Carol -> Alice`) deterministically regardless of input
//!    edge order.
//! 2. Local candidate filtering (`matching::local::match_local_candidates`) matching verified
//!    public book catalog projections against private local criteria (text query, condition,
//!    region geohash prefix, price bounds, and blocked owners).
//!
//! Run with:
//! `cargo run -p classrupted-sdk --example resource_exchange_matching --all-features`
#![allow(clippy::print_stdout)]

use classrupted_sdk::codec::{parse_strict, ParseOptions};
use classrupted_sdk::matching::cycle::{
    discover_cycles, FixedClock, MatchEdge, MatchLimits, MatchOptions,
};
use classrupted_sdk::matching::local::{
    match_local_candidates, LocalMatchOptions, NeverCancelled, TextNormalizer,
};
use std::error::Error;

/// Minimal ASCII text normalizer used when the optional `nfc` feature is not enabled.
#[cfg(not(feature = "nfc"))]
struct SimpleAsciiNormalizer;

#[cfg(not(feature = "nfc"))]
impl TextNormalizer for SimpleAsciiNormalizer {
    // Correct for ASCII only, which the demo data is. Apps with other text enable `nfc`.
    fn nfc(&self, s: &str) -> String {
        s.to_owned()
    }

    fn is_nfc(&self, s: &str) -> bool {
        s.is_ascii()
    }
}

fn active_normalizer() -> &'static dyn TextNormalizer {
    #[cfg(feature = "nfc")]
    {
        &classrupted_sdk::matching::local::UnicodeNfc
    }
    #[cfg(not(feature = "nfc"))]
    {
        &SimpleAsciiNormalizer
    }
}

fn make_book_edge(
    giver: &str,
    receiver: &str,
    book_id: &str,
    points: &str,
    distance: i64,
    created_at: i64,
) -> MatchEdge {
    MatchEdge {
        giver_id: giver.to_owned(),
        receiver_id: receiver.to_owned(),
        inventory_item_id: book_id.to_owned(),
        listing_cid: format!("sha256-listing-{book_id}"),
        want_cid: format!("sha256-want-{receiver}-{book_id}"),
        receiver_offering_listing_cid: None,
        value_minor: points.to_owned(),
        currency: "PTS".to_owned(),
        distance_bucket: distance,
        want_created_at: created_at,
    }
}

fn run() -> Result<(), Box<dyn Error>> {
    let now_ms: i64 = 1_797_490_800_000;

    // --- Part 1: Multi-party book-swap cycle discovery ---
    // Alice gives "TAOCP Vol 1" to Bob, Bob gives "DDIA" to Carol, Carol gives "SICP" to Alice.
    // Dave wants Carol's "SICP" too, but Dave offers nothing back into the ring.
    let edges = vec![
        make_book_edge(
            "member-alice",
            "member-bob",
            "book-taocp-1",
            "4500",
            1,
            now_ms - 60_000,
        ),
        make_book_edge(
            "member-bob",
            "member-carol",
            "book-ddia",
            "4200",
            1,
            now_ms - 45_000,
        ),
        make_book_edge(
            "member-carol",
            "member-alice",
            "book-sicp",
            "4300",
            2,
            now_ms - 30_000,
        ),
        make_book_edge(
            "member-carol",
            "member-dave",
            "book-sicp",
            "4300",
            3,
            now_ms - 10_000,
        ),
    ];

    let mut options = MatchOptions::new(now_ms);
    options.lmax = Some(4);
    options.max_suggestions = Some(5);
    let result = discover_cycles(
        &edges,
        &options,
        &MatchLimits::PROTOCOL_DEFAULT,
        &mut FixedClock(0.0),
    )?;

    if result.suggestions.len() != 1 {
        return Err(format!("expected 1 swap cycle, found {}", result.suggestions.len()).into());
    }
    let cycle = result
        .suggestions
        .first()
        .ok_or("missing expected cycle suggestion")?;
    if cycle.legs.len() != 3 {
        return Err(format!("expected 3-party cycle, got {} legs", cycle.legs.len()).into());
    }
    println!(
        "Discovered {}-way book swap cycle (key={}, input_hash={}):",
        cycle.legs.len(),
        cycle.cycle_key,
        result.input_hash
    );
    for leg in &cycle.legs {
        println!(
            "  {} --[{} ({} {})]--> {}",
            leg.giver_id, leg.inventory_item_id, leg.value_minor, leg.currency, leg.receiver_id
        );
    }

    // Prove order-independent determinism: reversing the edges produces identical hashes & ring.
    let mut reversed_edges = edges;
    reversed_edges.reverse();
    let result_rev = discover_cycles(
        &reversed_edges,
        &options,
        &MatchLimits::PROTOCOL_DEFAULT,
        &mut FixedClock(0.0),
    )?;
    if result_rev.input_hash != result.input_hash || result_rev.suggestions != result.suggestions {
        return Err("cycle discovery was not order-independent".into());
    }
    println!("Determinism verified: reversed edge order produced identical input_hash and ring.");

    // --- Part 2: Local private-criteria filtering over verified public book listings ---
    let category_cs = "0193a5b0-0001-7000-8000-000000000001";
    let criteria_json = format!(
        r#"{{
            "query": "distributed systems",
            "categoryId": "{category_cs}",
            "kind": "sell",
            "condition": "like_new",
            "regionCell": "f25d",
            "price": {{ "currency": "PTS", "min": "1000", "max": "5000" }}
        }}"#
    );

    let bob_did = "did:key:z6Mkiy91ihsy7NC45bNG2MRrjZQVJQF2URADdmUVDMGZakdA";
    let carol_did = "did:key:z6MkuothXCx2qUzbeyTdWfux7kZxaRqN1BCtMXJTErCM9J5k";
    let alice_did = "did:key:z6MkfL1FCFFMpYPMVQQttKkr1trS3UerRnrSpGkRWoqyeDAo";

    let candidates_json = format!(
        r#"[
            {{
                "ownerId": "{bob_did}",
                "listingId": "0193a5b0-1001-7000-8000-000000000001",
                "remoteRevision": 1,
                "cid": "sha256-book-ddia-cid",
                "envelopes": ["env-1"],
                "observedAt": "2026-12-17T06:00:00.000Z",
                "conflicted": false,
                "evidenceCids": ["sha256-book-ddia-cid"],
                "projection": {{
                    "listingId": "0193a5b0-1001-7000-8000-000000000001",
                    "ownerId": "{bob_did}",
                    "revision": 1,
                    "kind": "sell",
                    "title": "Designing Data-Intensive Applications",
                    "description": "Hardcover edition covering distributed systems and consensus.",
                    "categoryId": "{category_cs}",
                    "condition": "like_new",
                    "tags": ["books", "distributed"],
                    "locale": "en-CA",
                    "regionCell": "f25dv",
                    "barterOptIn": true,
                    "availability": "available",
                    "value": {{ "amount": "4200", "currency": "PTS" }},
                    "expiresAt": "2027-01-17T07:00:00.000Z"
                }}
            }},
            {{
                "ownerId": "{carol_did}",
                "listingId": "0193a5b0-1002-7000-8000-000000000002",
                "remoteRevision": 1,
                "cid": "sha256-book-out-of-budget-cid",
                "envelopes": ["env-2"],
                "observedAt": "2026-12-17T06:00:00.000Z",
                "conflicted": false,
                "evidenceCids": ["sha256-book-out-of-budget-cid"],
                "projection": {{
                    "listingId": "0193a5b0-1002-7000-8000-000000000002",
                    "ownerId": "{carol_did}",
                    "revision": 1,
                    "kind": "sell",
                    "title": "Rare Signed Distributed Systems Anthology",
                    "description": "Collector volume covering distributed systems theory.",
                    "categoryId": "{category_cs}",
                    "condition": "like_new",
                    "tags": ["books", "rare"],
                    "locale": "en-CA",
                    "regionCell": "f25dv",
                    "barterOptIn": true,
                    "availability": "available",
                    "value": {{ "amount": "9500", "currency": "PTS" }},
                    "expiresAt": "2027-01-17T07:00:00.000Z"
                }}
            }}
        ]"#
    );

    let parse_opts = ParseOptions::default();
    let criteria = parse_strict(&criteria_json, &parse_opts)?;
    let candidates = parse_strict(&candidates_json, &parse_opts)?;
    let local_opts = LocalMatchOptions {
        owner_id: alice_did,
        now: now_ms,
        blocked_owners: None,
    };

    let matches = match_local_candidates(
        &criteria,
        &candidates,
        &local_opts,
        &NeverCancelled,
        active_normalizer(),
    )?;
    if matches.len() != 1 {
        return Err(format!("expected 1 local book match, got {}", matches.len()).into());
    }
    let matched = matches.first().ok_or("missing expected local match")?;
    if matched.cid != "sha256-book-ddia-cid" {
        return Err(format!("unexpected matched cid: {}", matched.cid).into());
    }
    println!(
        "Local filter matched {} candidate(s): listing_id={}, cid={}",
        matches.len(),
        matched.listing_id,
        matched.cid
    );

    Ok(())
}

fn main() -> Result<(), Box<dyn Error>> {
    run()
}

#[cfg(test)]
mod tests {
    #[test]
    fn resource_exchange_matching_example_runs() {
        assert!(super::run().is_ok());
    }
}
