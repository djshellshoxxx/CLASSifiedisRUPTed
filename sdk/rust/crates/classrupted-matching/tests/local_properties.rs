//! Property-based tests for the BlindMatch local matcher (`classrupted_matching::local`).
//!
//! Covers:
//! * order-independence of input candidates for non-error sets (and typed vs JSON-value options parity),
//! * strict code-point sorting across valid decodable Ed25519 `did:key` values (and rejection of undecodable/non-ASCII `did:key` values),
//! * query lowercasing idempotence / case-insensitivity and exact UTF-16 `MAX_QUERY_UNITS` boundary,
//! * exact 78-digit minor-unit price comparison monotonicity and bound tightening,
//! * deterministic cooperative cancellation and error precedence,
//! * no panics on arbitrary hostile `Value` trees.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use classrupted_codec::{Object, Value};
use classrupted_matching::local::{
    match_local_candidates, match_local_candidates_value, LocalMatchError, LocalMatchOptions,
    LocalMatchSuggestion, NeverCancelled, TextNormalizer, MAX_LOCAL_MATCH_CANDIDATES,
    MAX_QUERY_UNITS,
};
use proptest::collection::vec;
use proptest::prelude::*;
use std::cell::Cell;
use std::cmp::Ordering;
use std::collections::BTreeSet;
use unicode_normalization::UnicodeNormalization;

struct TestNfc;

impl TextNormalizer for TestNfc {
    fn nfc(&self, s: &str) -> String {
        s.nfc().collect()
    }
    fn is_nfc(&self, s: &str) -> bool {
        unicode_normalization::is_nfc(s)
    }
}

const NOW_MS: i64 = 1_795_651_200_000; // 2026-11-26T00:00:00.000Z
const FUTURE_TS: &str = "2027-01-01T00:00:00.000Z";
const PAST_TS: &str = "2026-01-01T00:00:00.000Z";
const OBSERVED_TS: &str = "2026-11-25T12:00:00.000Z";

const CAT_A: &str = "019a0000-0000-7000-8000-000000000001";
const CAT_B: &str = "019a0000-0000-7000-8000-000000000002";

const OWNER_SELF: &str = "did:key:z6MkpaJWG1AMBv5Z73MwbGdsL9VY6ajnvPFvbCZn9ajDzN2S";
const OWNER_BLOCKED: &str = "did:key:z6Mkm1hcqNCriut41nat29QiQtvBYypiznsEGjdKYnxkDPkb";

/// Owner pool of valid decodable Ed25519 `did:key` values (CRP-DID-002 / DIV-06) spanning
/// distinct base58btc lexicographic prefixes (digits, uppercase, and lowercase).
const OWNERS: [&str; 10] = [
    OWNER_SELF,
    OWNER_BLOCKED,
    "did:key:z6MkeTG3bFFSLYVU7VqhgZxqr6YzpaGrQtFMh1uvqGy1vDnP",
    "did:key:z6MkgH6GK5JxjJhG2bMWhNWeqmLqSSihsturYiVZWc9nEs6p",
    "did:key:z6MkksJVri7KCnULPjRw6nutBqABFKG2ycyd5DbTddCrsZgs",
    "did:key:z6MknBbbyZ2r8R3Vji7UJRJzTRkCDrx4UJq4LHDS2encf7iJ",
    "did:key:z6MkpjCoVcXn7S3WqNEVTCJYB5Rh6E563XrCGoFcZeCd4ZJw",
    "did:key:z6MkrYy7VerdqwCURfsY4PFbjqsACxgd8yrEzD59zrzFxiAE",
    "did:key:z6Mksc7brbKC2S7Z6QXneTd8bZuG35yAvvQuPdVUC1y6cEyG",
    "did:key:z6MkwgaR63138bEEgad7uk993KMX54vBA6KTB4sFhCPnSB2e",
];

const REGIONS: [&str; 5] = ["dpz8", "dpz83", "dpz89", "f244", "u4pr"];
const CURRENCIES: [&str; 3] = ["CAD", "USD", "EUR"];
const KINDS: [&str; 3] = ["sell", "wanted", "giveaway"];
const CONDITIONS: [&str; 6] = ["new", "like_new", "good", "fair", "poor", "for_parts"];

fn uuid_v7(n: u32) -> String {
    format!("019a0000-0000-7000-8000-{n:012x}")
}

fn obj(pairs: Vec<(&str, Value)>) -> Value {
    Value::Object(
        Object::from_members(
            pairs
                .into_iter()
                .map(|(k, v)| (String::from(k), v))
                .collect(),
        )
        .unwrap(),
    )
}

#[derive(Clone, Debug)]
struct CandidateSpec {
    owner_idx: usize,
    listing_num: u32,
    revision: i64,
    null_projection: bool,
    conflicted: bool,
    available: bool,
    expired: bool,
    kind_idx: usize,
    condition_idx: Option<usize>,
    category_idx: usize,
    region_idx: usize,
    currency_idx: usize,
    amount: String,
    has_value: bool,
    title: String,
    description: String,
    tags: Vec<String>,
}

impl CandidateSpec {
    fn to_value(&self) -> Value {
        let owner = OWNERS[self.owner_idx];
        let listing_id = uuid_v7(self.listing_num);
        let cid1 = format!("sha256-cid-{}-{}", self.owner_idx, self.listing_num);
        let (envelopes, evidence_cids) = if self.conflicted {
            let cid2 = format!("sha256-conflict-{}-{}", self.owner_idx, self.listing_num);
            (
                Value::Array(vec![Value::String("e1".into()), Value::String("e2".into())]),
                Value::Array(vec![Value::String(cid1.clone()), Value::String(cid2)]),
            )
        } else {
            (
                Value::Array(vec![Value::String("e1".into())]),
                Value::Array(vec![Value::String(cid1.clone())]),
            )
        };
        let projection = if self.null_projection {
            Value::Null
        } else {
            let kind = KINDS[self.kind_idx];
            // Enforce schema refinements: non-wanted needs condition; sell needs value.
            let cond = if kind == "wanted" {
                self.condition_idx.map(|i| CONDITIONS[i])
            } else {
                Some(CONDITIONS[self.condition_idx.unwrap_or(0)])
            };
            let include_value = kind == "sell" || self.has_value;
            let mut members = vec![
                ("listingId", Value::String(listing_id.clone())),
                ("ownerId", Value::String(owner.into())),
                ("revision", Value::Number(self.revision as f64)),
                ("kind", Value::String(kind.into())),
                ("title", Value::String(self.title.clone())),
                ("description", Value::String(self.description.clone())),
                (
                    "categoryId",
                    Value::String(if self.category_idx == 0 { CAT_A } else { CAT_B }.into()),
                ),
                (
                    "tags",
                    Value::Array(self.tags.iter().cloned().map(Value::String).collect()),
                ),
                ("locale", Value::String("en-CA".into())),
                ("regionCell", Value::String(REGIONS[self.region_idx].into())),
                ("barterOptIn", Value::Bool(true)),
                (
                    "availability",
                    Value::String(
                        if self.available {
                            "available"
                        } else {
                            "unavailable"
                        }
                        .into(),
                    ),
                ),
                (
                    "expiresAt",
                    Value::String(if self.expired { PAST_TS } else { FUTURE_TS }.into()),
                ),
            ];
            if let Some(c) = cond {
                members.push(("condition", Value::String(c.into())));
            }
            if include_value {
                members.push((
                    "value",
                    obj(vec![
                        ("amount", Value::String(self.amount.clone())),
                        (
                            "currency",
                            Value::String(CURRENCIES[self.currency_idx].into()),
                        ),
                    ]),
                ));
            }
            obj(members)
        };

        obj(vec![
            ("ownerId", Value::String(owner.into())),
            ("listingId", Value::String(listing_id)),
            ("remoteRevision", Value::Number(self.revision as f64)),
            ("cid", Value::String(cid1)),
            ("envelopes", envelopes),
            ("projection", projection),
            ("observedAt", Value::String(OBSERVED_TS.into())),
            ("conflicted", Value::Bool(self.conflicted)),
            ("evidenceCids", evidence_cids),
        ])
    }
}

/// Canonical 1..=78 digit decimal amount string (`0` or `[1-9][0-9]{0,77}`).
fn amount_78_strategy() -> impl Strategy<Value = String> {
    prop_oneof![
        1 => Just(String::from("0")),
        2 => "[1-9][0-9]{0,5}",
        2 => "[1-9][0-9]{15,25}",
        3 => "[1-9][0-9]{38,76}",
        2 => "[1-9][0-9]{77}", // exact 78-digit boundary
    ]
}

/// Independent arbitrary-precision comparison of two canonical decimal strings.
fn oracle_cmp_decimal(a: &str, b: &str) -> Ordering {
    let a_digits: Vec<u8> = a.bytes().map(|c| c - b'0').collect();
    let b_digits: Vec<u8> = b.bytes().map(|c| c - b'0').collect();
    a_digits
        .len()
        .cmp(&b_digits.len())
        .then_with(|| a_digits.cmp(&b_digits))
}

fn candidate_spec_strategy(listing_num: u32) -> impl Strategy<Value = CandidateSpec> {
    let titles = prop_oneof![
        Just("Vintage Road Bike".to_owned()),
        Just("CAF\u{00C9} Espresso Grinder".to_owned()),
        Just("Greek \u{039F}\u{0394}\u{039F}\u{03A3} Lamp".to_owned()),
        Just("Camping Tent Pack".to_owned()),
        Just("Audio Mixer \u{0130}stanbul".to_owned()),
    ];
    let descs = prop_oneof![
        Just("Well kept item ready for local pickup today.".to_owned()),
        Just("Includes spare parts and original manual in box.".to_owned()),
        Just("Lightly used bicycle frame with new tires and chain.".to_owned()),
    ];
    let tag_sets = prop_oneof![
        Just(vec![]),
        Just(vec!["bike".to_owned(), "local".to_owned()]),
        Just(vec!["coffee".to_owned(), "kitchen".to_owned()]),
        Just(vec![
            "\u{03BF}\u{03B4}\u{03BF}\u{03C2}".to_owned(),
            "lamp".to_owned()
        ]),
    ];
    (
        (
            0usize..OWNERS.len(),
            1i64..=10,
            any::<bool>(),
            any::<bool>(),
        ),
        (
            any::<bool>(),
            any::<bool>(),
            0usize..3,
            proptest::option::of(0usize..6),
        ),
        (
            0usize..2,
            0usize..REGIONS.len(),
            0usize..CURRENCIES.len(),
            amount_78_strategy(),
            any::<bool>(),
        ),
        (titles, descs, tag_sets),
    )
        .prop_map(
            move |(
                (owner_idx, revision, null_projection, conflicted),
                (available, expired, kind_idx, condition_idx),
                (category_idx, region_idx, currency_idx, amount, has_value),
                (title, description, tags),
            )| CandidateSpec {
                owner_idx,
                listing_num,
                revision,
                null_projection,
                conflicted,
                available,
                expired,
                kind_idx,
                condition_idx,
                category_idx,
                region_idx,
                currency_idx,
                amount,
                has_value,
                title,
                description,
                tags,
            },
        )
}

fn candidate_set_strategy(max_len: usize) -> impl Strategy<Value = Vec<CandidateSpec>> {
    (0usize..=max_len).prop_flat_map(|len| {
        let strats: Vec<_> = (0..len)
            .map(|i| candidate_spec_strategy(i as u32 + 1))
            .collect();
        strats
    })
}

fn criteria_value_strategy() -> impl Strategy<Value = Value> {
    let query = proptest::option::of(prop_oneof![
        Just(String::new()),
        Just("bike".to_owned()),
        Just("CAF\u{00C9}".to_owned()),
        Just("\u{039F}\u{0394}\u{039F}\u{03A3}".to_owned()),
        Just("pickup".to_owned()),
    ]);
    let price = proptest::option::of(
        (
            0usize..CURRENCIES.len(),
            proptest::option::of(amount_78_strategy()),
            proptest::option::of(amount_78_strategy()),
        )
            .prop_map(|(cur, a, b)| {
                let (min, max) = match (a, b) {
                    (Some(x), Some(y)) => {
                        if oracle_cmp_decimal(&x, &y) == Ordering::Greater {
                            (Some(y), Some(x))
                        } else {
                            (Some(x), Some(y))
                        }
                    }
                    other => other,
                };
                let mut m = vec![("currency", Value::String(CURRENCIES[cur].into()))];
                if let Some(lo) = min {
                    m.push(("min", Value::String(lo)));
                }
                if let Some(hi) = max {
                    m.push(("max", Value::String(hi)));
                }
                obj(m)
            }),
    );
    (
        query,
        proptest::option::of(prop_oneof![Just(CAT_A), Just(CAT_B)]),
        proptest::option::of(0usize..3),
        proptest::option::of(0usize..6),
        proptest::option::of(0usize..REGIONS.len()),
        price,
    )
        .prop_map(|(q, cat, kind, cond, reg, price)| {
            let mut m = Vec::new();
            if let Some(q) = q {
                m.push(("query", Value::String(q)));
            }
            if let Some(cat) = cat {
                m.push(("categoryId", Value::String(cat.into())));
            }
            if let Some(k) = kind {
                m.push(("kind", Value::String(KINDS[k].into())));
            }
            if let Some(c) = cond {
                m.push(("condition", Value::String(CONDITIONS[c].into())));
            }
            if let Some(r) = reg {
                m.push(("regionCell", Value::String(REGIONS[r].into())));
            }
            if let Some(p) = price {
                m.push(("price", p));
            }
            obj(m)
        })
}

fn default_options_value() -> Value {
    obj(vec![
        ("ownerId", Value::String(OWNER_SELF.into())),
        ("now", Value::Number(NOW_MS as f64)),
        (
            "blockedOwners",
            Value::Array(vec![Value::String(OWNER_BLOCKED.into())]),
        ),
    ])
}

fn make_single_listing(
    owner: &str,
    listing_num: u32,
    title: &str,
    amount: &str,
    currency: &str,
) -> Value {
    let listing_id = uuid_v7(listing_num);
    let cid = format!("sha256-test-{listing_num}");
    let projection = obj(vec![
        ("listingId", Value::String(listing_id.clone())),
        ("ownerId", Value::String(owner.into())),
        ("revision", Value::Number(1.0)),
        ("kind", Value::String("sell".into())),
        ("title", Value::String(title.into())),
        (
            "description",
            Value::String("A valid ten-plus char description for tests.".into()),
        ),
        ("categoryId", Value::String(CAT_A.into())),
        ("condition", Value::String("good".into())),
        ("tags", Value::Array(vec![Value::String("tag1".into())])),
        ("locale", Value::String("en-CA".into())),
        ("regionCell", Value::String("dpz83".into())),
        ("barterOptIn", Value::Bool(true)),
        ("availability", Value::String("available".into())),
        (
            "value",
            obj(vec![
                ("amount", Value::String(amount.into())),
                ("currency", Value::String(currency.into())),
            ]),
        ),
        ("expiresAt", Value::String(FUTURE_TS.into())),
    ]);
    obj(vec![
        ("ownerId", Value::String(owner.into())),
        ("listingId", Value::String(listing_id)),
        ("remoteRevision", Value::Number(1.0)),
        ("cid", Value::String(cid.clone())),
        ("envelopes", Value::Array(vec![Value::String("e".into())])),
        ("projection", projection),
        ("observedAt", Value::String(OBSERVED_TS.into())),
        ("conflicted", Value::Bool(false)),
        ("evidenceCids", Value::Array(vec![Value::String(cid)])),
    ])
}

fn assert_strictly_code_point_sorted(res: &[LocalMatchSuggestion]) {
    for pair in res.windows(2) {
        let a = (&pair[0].owner_id, &pair[0].listing_id);
        let b = (&pair[1].owner_id, &pair[1].listing_id);
        // Rust's `str::cmp` is exact Unicode code-point order (identical to UTF-8 byte order).
        assert_eq!(
            a.cmp(&b),
            Ordering::Less,
            "not strictly sorted: {a:?} vs {b:?}"
        );
    }
}

fn hostile_value_strategy() -> impl Strategy<Value = Value> {
    let weird_str = prop_oneof![
        any::<String>(),
        Just(String::new()),
        Just("did:key:".into()),
        Just("did:key:z1".into()),
        Just("\u{0000}ctrl".into()),
        Just("e\u{0301}".into()), // NFD non-NFC
        Just("\u{10000}".repeat(65)),
        Just("9".repeat(80)),
        Just("00".into()),
        Just("sell".into()),
        Just("available".into()),
        Just(FUTURE_TS.into()),
        Just(CAT_A.into()),
    ];
    let weird_num = prop_oneof![
        any::<f64>(),
        Just(0.0),
        Just(-0.0),
        Just(f64::NAN),
        Just(f64::INFINITY),
        Just(f64::NEG_INFINITY),
        Just(9_007_199_254_740_992.0),
        Just(-1.0),
        Just(1.5),
    ];
    let leaf = prop_oneof![
        Just(Value::Null),
        any::<bool>().prop_map(Value::Bool),
        weird_num.prop_map(Value::Number),
        weird_str.clone().prop_map(Value::String),
    ];
    leaf.prop_recursive(4, 48, 6, move |inner| {
        prop_oneof![
            vec(inner.clone(), 0..6).prop_map(Value::Array),
            vec((weird_str.clone(), inner), 0..6).prop_map(|pairs| {
                let mut map = Object::new();
                for (k, v) in pairs {
                    map.insert(k, v);
                }
                Value::Object(map)
            }),
        ]
    })
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 250, failure_persistence: None, ..ProptestConfig::default() })]

    /// 1. Order-independence for non-error sets, strict Unicode code-point sort, and typed/value parity.
    #[test]
    fn candidates_order_independent_and_typed_options_agree(
        specs in candidate_set_strategy(20),
        criteria in criteria_value_strategy(),
        perm_keys in vec(any::<u32>(), 20),
    ) {
        let base_vals: Vec<Value> = specs.iter().map(CandidateSpec::to_value).collect();
        let mut order: Vec<usize> = (0..base_vals.len()).collect();
        order.sort_by_key(|&i| (perm_keys[i], i));
        let permuted_vals: Vec<Value> = order.iter().map(|&i| base_vals[i].clone()).collect();
        let reversed_vals: Vec<Value> = base_vals.iter().rev().cloned().collect();

        let opts_val = default_options_value();
        let blocked = vec![String::from(OWNER_BLOCKED)];
        let opts_typed = LocalMatchOptions {
            owner_id: OWNER_SELF,
            now: NOW_MS,
            blocked_owners: Some(&blocked),
        };

        let r_base = match_local_candidates_value(
            &criteria,
            &Value::Array(base_vals),
            &opts_val,
            &NeverCancelled,
            &TestNfc,
        )?;
        let r_perm = match_local_candidates_value(
            &criteria,
            &Value::Array(permuted_vals),
            &opts_val,
            &NeverCancelled,
            &TestNfc,
        )?;
        let r_rev = match_local_candidates_value(
            &criteria,
            &Value::Array(reversed_vals),
            &opts_val,
            &NeverCancelled,
            &TestNfc,
        )?;
        let r_typed = match_local_candidates(
            &criteria,
            &Value::Array(specs.iter().map(CandidateSpec::to_value).collect()),
            &opts_typed,
            &NeverCancelled,
            &TestNfc,
        )?;

        prop_assert_eq!(&r_perm, &r_base);
        prop_assert_eq!(&r_rev, &r_base);
        prop_assert_eq!(&r_typed, &r_base);
        assert_strictly_code_point_sorted(&r_base);

        // No skipped owner (self or blocked) can ever appear.
        for s in &r_base {
            prop_assert_ne!(s.owner_id.as_str(), OWNER_SELF);
            prop_assert_ne!(s.owner_id.as_str(), OWNER_BLOCKED);
        }
    }

    /// 2. Strict code-point sorting across distinct valid decodable Ed25519 `did:key` values
    ///    (plus rejection of non-ASCII / undecodable `did:key` values including BMP >= U+E000
    ///    and astral >= U+10000).
    #[test]
    fn results_strictly_sorted_by_code_point_and_undecodable_dids_rejected(
        extra_indices in vec(2usize..OWNERS.len(), 0..10),
        reverse in any::<bool>(),
        bmp_suffix in "[a-z]{1,4}",
        astral_suffix in "[a-z]{1,4}",
    ) {
        let low_owner = OWNERS[2];
        let high_owner = OWNERS[OWNERS.len() - 1];
        let mut items = vec![
            make_single_listing(high_owner, 1, "High Owner Item", "100", "CAD"),
            make_single_listing(low_owner, 2, "Low Owner Item", "100", "CAD"),
        ];
        for (i, &idx) in extra_indices.iter().enumerate() {
            items.push(make_single_listing(
                OWNERS[idx],
                (i as u32) + 10,
                "Extra Item",
                "100",
                "CAD",
            ));
        }
        if reverse {
            items.reverse();
        }
        let res = match_local_candidates_value(
            &obj(vec![]),
            &Value::Array(items),
            &default_options_value(),
            &NeverCancelled,
            &TestNfc,
        )?;
        assert_strictly_code_point_sorted(&res);
        let pos_low = res.iter().position(|s| s.owner_id == low_owner).unwrap();
        let pos_high = res.iter().position(|s| s.owner_id == high_owner).unwrap();
        prop_assert!(pos_low < pos_high);

        // Non-ASCII / undecodable did:key values (CRP-DID-002 / DIV-06) must be rejected in
        // candidate, options.ownerId, and options.blockedOwners.
        for bad_did in [
            format!("did:key:\u{E000}{bmp_suffix}"),
            format!("did:key:\u{10000}{astral_suffix}"),
        ] {
            let bad_cand = Value::Array(vec![make_single_listing(&bad_did, 99, "Bad", "100", "CAD")]);
            prop_assert_eq!(
                match_local_candidates_value(
                    &obj(vec![]),
                    &bad_cand,
                    &default_options_value(),
                    &NeverCancelled,
                    &TestNfc,
                ),
                Err(LocalMatchError::ValidationFailed)
            );
            let bad_opts = obj(vec![
                ("ownerId", Value::String(bad_did.clone())),
                ("now", Value::Number(NOW_MS as f64)),
            ]);
            prop_assert_eq!(
                match_local_candidates_value(
                    &obj(vec![]),
                    &Value::Array(Vec::new()),
                    &bad_opts,
                    &NeverCancelled,
                    &TestNfc,
                ),
                Err(LocalMatchError::ValidationFailed)
            );
            let bad_blocked = obj(vec![
                ("ownerId", Value::String(OWNER_SELF.into())),
                ("now", Value::Number(NOW_MS as f64)),
                ("blockedOwners", Value::Array(vec![Value::String(bad_did)])),
            ]);
            prop_assert_eq!(
                match_local_candidates_value(
                    &obj(vec![]),
                    &Value::Array(Vec::new()),
                    &bad_blocked,
                    &NeverCancelled,
                    &TestNfc,
                ),
                Err(LocalMatchError::ValidationFailed)
            );
        }
    }

    /// 3. Query UTF-16 boundary (MAX_QUERY_UNITS = 120) and case-insensitive matching idempotence.
    #[test]
    fn query_utf16_boundary_and_case_idempotence(
        astral_count in 0usize..=65,
        ascii_count in 0usize..=10,
    ) {
        let query = format!("{}{}", "\u{1F600}".repeat(astral_count), "A".repeat(ascii_count));
        let expected_units = astral_count * 2 + ascii_count;
        let opts = default_options_value();
        let empty = Value::Array(Vec::new());
        let criteria = obj(vec![("query", Value::String(query.clone()))]);
        let res = match_local_candidates_value(&criteria, &empty, &opts, &NeverCancelled, &TestNfc);
        if expected_units <= MAX_QUERY_UNITS {
            prop_assert_eq!(res, Ok(Vec::new()));
            // Idempotence: matching a listing containing the query yields the same result for upper and lower ASCII.
            if !query.is_empty() && expected_units <= 80 {
                let listing = make_single_listing(
                    "did:key:z6MkuC9qxXHGR7h2mpbtRrYwWaY5RQgtfkAPWUsRpcQm1vu4",
                    1,
                    &format!("Pre {} Post", query.to_ascii_lowercase()),
                    "500",
                    "CAD",
                );
                let c_upper = obj(vec![("query", Value::String(query.clone()))]);
                let c_lower = obj(vec![("query", Value::String(query.to_ascii_lowercase()))]);
                let r1 = match_local_candidates_value(
                    &c_upper,
                    &Value::Array(vec![listing.clone()]),
                    &opts,
                    &NeverCancelled,
                    &TestNfc,
                )?;
                let r2 = match_local_candidates_value(
                    &c_lower,
                    &Value::Array(vec![listing]),
                    &opts,
                    &NeverCancelled,
                    &TestNfc,
                )?;
                prop_assert_eq!(r1.len(), 1);
                prop_assert_eq!(r1, r2);
            }
        } else {
            prop_assert_eq!(res, Err(LocalMatchError::ValidationFailed));
        }
    }

    /// 4. Exact 78-digit minor-unit price comparison monotonicity & bound tightening.
    #[test]
    fn price_78_digit_minor_unit_comparison_is_exact_and_monotonic(
        a in amount_78_strategy(),
        b in amount_78_strategy(),
        c in amount_78_strategy(),
    ) {
        // Sort (a, b, c) using the independent decimal oracle into lo <= mid <= hi.
        let mut sorted = [a, b, c];
        sorted.sort_by(|x, y| oracle_cmp_decimal(x, y));
        let [lo, mid, hi] = sorted;

        let owner_lo = "did:key:z6MkgH6GK5JxjJhG2bMWhNWeqmLqSSihsturYiVZWc9nEs6p";
        let owner_mid = "did:key:z6MkkU1Vs37rmZ8ztoBzYNW9Ly9X6vYT1JBgGDXmiCjmrLxz";
        let owner_hi = "did:key:z6Mkpxx1wLpzgPDqtRmwwtmkUa8HQXZXVNYkh7MeR5darXuQ";
        let owner_usd = "did:key:z6MknXzkkkUtUfFLxMobfDB7uCCAYfcqayGVPbp2BSnbfgTQ";

        let listings = Value::Array(vec![
            make_single_listing(owner_lo, 1, "Item Lo", &lo, "CAD"),
            make_single_listing(owner_mid, 2, "Item Mid", &mid, "CAD"),
            make_single_listing(owner_hi, 3, "Item Hi", &hi, "CAD"),
            make_single_listing(owner_usd, 4, "Item Other Cur", &mid, "USD"),
        ]);
        let opts = default_options_value();

        let wide = obj(vec![(
            "price",
            obj(vec![
                ("currency", Value::String("CAD".into())),
                ("min", Value::String(lo.clone())),
                ("max", Value::String(hi.clone())),
            ]),
        )]);
        let tight = obj(vec![(
            "price",
            obj(vec![
                ("currency", Value::String("CAD".into())),
                ("min", Value::String(mid.clone())),
                ("max", Value::String(mid.clone())),
            ]),
        )]);

        let r_wide = match_local_candidates_value(&wide, &listings, &opts, &NeverCancelled, &TestNfc)?;
        let r_tight = match_local_candidates_value(&tight, &listings, &opts, &NeverCancelled, &TestNfc)?;

        // All 3 CAD items match [lo, hi]; the USD item never matches.
        prop_assert_eq!(r_wide.len(), 3);
        prop_assert!(r_wide.iter().all(|s| s.owner_id != owner_usd));

        // Tightening [lo, hi] -> [mid, mid] always produces a subset containing at least Item Mid.
        let wide_ids: BTreeSet<&str> = r_wide.iter().map(|s| s.listing_id.as_str()).collect();
        let tight_ids: BTreeSet<&str> = r_tight.iter().map(|s| s.listing_id.as_str()).collect();
        prop_assert!(tight_ids.is_subset(&wide_ids));
        prop_assert!(tight_ids.contains(uuid_v7(2).as_str()));
        prop_assert_eq!(
            tight_ids.contains(uuid_v7(1).as_str()),
            oracle_cmp_decimal(&lo, &mid) == Ordering::Equal
        );
        prop_assert_eq!(
            tight_ids.contains(uuid_v7(3).as_str()),
            oracle_cmp_decimal(&hi, &mid) == Ordering::Equal
        );

        // If lo < hi strictly, inverted bounds (min = hi, max = lo) MUST fail validation.
        if oracle_cmp_decimal(&lo, &hi) == Ordering::Less {
            let inverted = obj(vec![(
                "price",
                obj(vec![
                    ("currency", Value::String("CAD".into())),
                    ("min", Value::String(hi)),
                    ("max", Value::String(lo)),
                ]),
            )]);
            prop_assert_eq!(
                match_local_candidates_value(&inverted, &listings, &opts, &NeverCancelled, &TestNfc),
                Err(LocalMatchError::ValidationFailed)
            );
        }
    }

    /// 5. Cooperative cancellation is deterministic at every check point (1 + N + 1 checks).
    #[test]
    fn cancellation_is_deterministic_at_every_checkpoint(
        specs in candidate_set_strategy(16),
        trigger in 0usize..22,
    ) {
        let candidates = Value::Array(specs.iter().map(CandidateSpec::to_value).collect());
        let criteria = obj(vec![]);
        let opts = default_options_value();

        let run_at = |t: usize| {
            let calls = Cell::new(0usize);
            let cancel = || {
                let n = calls.get();
                calls.set(n + 1);
                n >= t
            };
            match_local_candidates_value(&criteria, &candidates, &opts, &cancel, &TestNfc)
        };

        let expected_full = match_local_candidates_value(
            &criteria,
            &candidates,
            &opts,
            &NeverCancelled,
            &TestNfc,
        )?;
        let first = run_at(trigger);
        let second = run_at(trigger);
        prop_assert_eq!(&first, &second);

        let total_checks = specs.len() + 2;
        if trigger < total_checks {
            prop_assert_eq!(first, Err(LocalMatchError::PreconditionFailed));
        } else {
            prop_assert_eq!(first, Ok(expected_full));
        }
    }

    /// 6. Arbitrary hostile `Value` trees never panic and maintain output invariants.
    #[test]
    fn arbitrary_hostile_values_never_panic(
        criteria in hostile_value_strategy(),
        candidates in hostile_value_strategy(),
        options in hostile_value_strategy(),
        cancelled in any::<bool>(),
    ) {
        let r1 = match_local_candidates_value(&criteria, &candidates, &options, &cancelled, &TestNfc);
        match &r1 {
            Ok(list) => {
                prop_assert!(list.len() <= MAX_LOCAL_MATCH_CANDIDATES);
                assert_strictly_code_point_sorted(list);
            }
            Err(e) => {
                prop_assert!(LocalMatchError::ALL.contains(e));
            }
        }
        // Determinism on hostile inputs too.
        prop_assert_eq!(
            r1,
            match_local_candidates_value(&criteria, &candidates, &options, &cancelled, &TestNfc)
        );

        let typed_opts = LocalMatchOptions {
            owner_id: OWNER_SELF,
            now: NOW_MS,
            blocked_owners: None,
        };
        let r2 = match_local_candidates(&criteria, &candidates, &typed_opts, &cancelled, &TestNfc);
        if let Ok(list) = &r2 {
            prop_assert!(list.len() <= MAX_LOCAL_MATCH_CANDIDATES);
            assert_strictly_code_point_sorted(list);
        }
    }
}

#[test]
fn cancellation_precedence_respects_protocol_error_order() {
    let opts = default_options_value();
    // >128 candidates beats already-aborted signal -> PayloadTooLarge.
    let too_many = Value::Array(vec![Value::Null; MAX_LOCAL_MATCH_CANDIDATES + 1]);
    assert_eq!(
        match_local_candidates_value(&obj(vec![]), &too_many, &opts, &true, &TestNfc),
        Err(LocalMatchError::PayloadTooLarge)
    );
    // Malformed options beats already-aborted signal -> ValidationFailed.
    assert_eq!(
        match_local_candidates_value(
            &obj(vec![]),
            &Value::Array(vec![]),
            &Value::Null,
            &true,
            &TestNfc
        ),
        Err(LocalMatchError::ValidationFailed)
    );
    // Malformed criteria beats already-aborted signal -> ValidationFailed.
    let bad_criteria = obj(vec![("unknownField", Value::Bool(true))]);
    assert_eq!(
        match_local_candidates_value(&bad_criteria, &Value::Array(vec![]), &opts, &true, &TestNfc),
        Err(LocalMatchError::ValidationFailed)
    );
    // Valid options/criteria + <=128 candidates: already-aborted beats malformed candidate -> PreconditionFailed.
    let bad_candidate = Value::Array(vec![Value::Null]);
    assert_eq!(
        match_local_candidates_value(&obj(vec![]), &bad_candidate, &opts, &true, &TestNfc),
        Err(LocalMatchError::PreconditionFailed)
    );
    // 79-digit price and leading-zero price are always rejected.
    for bad_amount in ["00", "01", &"9".repeat(79)] {
        let c = obj(vec![(
            "price",
            obj(vec![
                ("currency", Value::String("CAD".into())),
                ("min", Value::String(bad_amount.into())),
            ]),
        )]);
        assert_eq!(
            match_local_candidates_value(
                &c,
                &Value::Array(vec![]),
                &opts,
                &NeverCancelled,
                &TestNfc
            ),
            Err(LocalMatchError::ValidationFailed),
            "amount {bad_amount}"
        );
    }
}
