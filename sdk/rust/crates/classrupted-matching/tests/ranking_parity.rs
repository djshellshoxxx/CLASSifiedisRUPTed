//! Parity, unit, and property tests for `classrupted_matching::ranking` and
//! `classrupted_matching::cycle::weighted`.
//!
//! Golden fixtures in this file are generated directly from the TypeScript reference modules
//! (`packages/discovery/src/ranking/relevance/scoring.ts` and
//! `packages/discovery/src/ranking/fairness/index.ts`).
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use classrupted_matching::cycle::weighted::{
    explain_cycle, filter_suggestions, CycleFilterPolicy, WeightedRankingPolicy,
};
use classrupted_matching::cycle::{
    discover_cycles, CycleScore, FixedClock, MatchEdge, MatchLimits, MatchOptions, ProtocolRanking,
    RankedCycle, RankingPolicy,
};
use classrupted_matching::ranking::{
    audit_page, compare_scored, distance_bucket_for_km, explain_components,
    new_author_slot_positions, rank_candidates, rerank, rerank_windowed, DistanceBucket,
    FairnessAuditOptions, FairnessAuditViolationCode, FairnessCandidate, FairnessComponents,
    FairnessError, MatchField, PageParams, RankCandidate, RankingError, RerankOptions,
    RerankedItem, ScoreContext, WindowCarry, WindowedPageParams, DAY_MS, DEFAULT_RANKING_CONFIG,
    EXPLAIN_ONLY_SELLER, EXPLAIN_PROMOTED, EXPLAIN_TEXT_MATCH,
};
use core::cmp::Ordering;
use proptest::prelude::*;
use std::collections::BTreeSet;

const NOW: i64 = 1_793_786_400_000; // 2026-11-04T10:00:00.000Z

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Formats epoch milliseconds in `[0000..9999]` as RFC 3339 `YYYY-MM-DDTHH:mm:ss.sssZ`.
fn iso(ms: i64) -> String {
    let days = ms.div_euclid(DAY_MS);
    let rem = ms.rem_euclid(DAY_MS);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    let hour = rem / 3_600_000;
    let min = (rem % 3_600_000) / 60_000;
    let sec = (rem % 60_000) / 1000;
    let millis = rem % 1000;
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}.{millis:03}Z")
}

fn rel_cand(
    id: &str,
    first_seen_ms: i64,
    bm25: Option<f64>,
    bucket: Option<DistanceBucket>,
) -> RankCandidate {
    RankCandidate {
        document_id: id.to_owned(),
        first_seen_at: iso(first_seen_ms),
        claimed_published_at: None,
        bm25,
        distance_bucket: bucket,
        promoted: None,
        promoted_until: None,
    }
}

#[test]
fn iso_round_trips_reference_now() {
    assert_eq!(iso(NOW), "2026-11-04T10:00:00.000Z");
    assert_eq!(days_from_civil(1970, 1, 1), 0);
}

#[test]
fn relevance_matches_ts_golden_vectors_exactly() {
    let ctx = ScoreContext {
        now: NOW,
        has_text: true,
        has_distance: true,
        promotion_enabled: true,
    };

    struct Case {
        c: RankCandidate,
        ctx: ScoreContext,
        expected_recency: f64,
        expected_final: f64,
        expected_multiplier: f64,
        expected_label: bool,
        expected_keys: &'static [&'static str],
    }

    let cases = [
        Case {
            c: rel_cand(
                "doc-1",
                NOW - 14 * DAY_MS,
                Some(-3.0),
                Some(DistanceBucket::Km5To10),
            ),
            ctx,
            expected_recency: 0.5,
            expected_final: 0.5525,
            expected_multiplier: 1.0,
            expected_label: false,
            expected_keys: &[
                "discovery.explain.text_match",
                "discovery.explain.recent",
                "discovery.explain.distance_bucket",
                "discovery.explain.default_ranking",
            ],
        },
        Case {
            c: RankCandidate {
                promoted: Some(true),
                promoted_until: Some(iso(NOW + DAY_MS)),
                ..rel_cand(
                    "doc-2",
                    NOW - 14 * DAY_MS,
                    Some(-3.0),
                    Some(DistanceBucket::Km5To10),
                )
            },
            ctx,
            expected_recency: 0.5,
            expected_final: 0.635375,
            expected_multiplier: 1.15,
            expected_label: true,
            expected_keys: &[
                "discovery.explain.text_match",
                "discovery.explain.recent",
                "discovery.explain.distance_bucket",
                "discovery.explain.promoted",
                "discovery.explain.default_ranking",
            ],
        },
        Case {
            c: rel_cand("doc-3", NOW, Some(0.0), Some(DistanceBucket::Lt5)),
            ctx,
            expected_recency: 1.0,
            expected_final: 0.4,
            expected_multiplier: 1.0,
            expected_label: false,
            expected_keys: &[
                "discovery.explain.recent",
                "discovery.explain.distance_bucket",
                "discovery.explain.default_ranking",
            ],
        },
        Case {
            c: rel_cand(
                "doc-4",
                NOW - 28 * DAY_MS,
                Some(-9.0),
                Some(DistanceBucket::Gt50),
            ),
            ctx,
            expected_recency: 0.25,
            expected_final: 0.5425,
            expected_multiplier: 1.0,
            expected_label: false,
            expected_keys: &[
                "discovery.explain.text_match",
                "discovery.explain.distance_bucket",
                "discovery.explain.default_ranking",
            ],
        },
        Case {
            c: rel_cand(
                "doc-5",
                NOW - (7.345_f64 * DAY_MS as f64).floor() as i64,
                Some(-4.25),
                Some(DistanceBucket::Km10To25),
            ),
            ctx,
            expected_recency: 0.695_131_170_127_136_1,
            expected_final: 0.623007,
            expected_multiplier: 1.0,
            expected_label: false,
            expected_keys: &[
                "discovery.explain.text_match",
                "discovery.explain.recent",
                "discovery.explain.distance_bucket",
                "discovery.explain.default_ranking",
            ],
        },
        Case {
            c: rel_cand(
                "doc-6",
                NOW - 14 * DAY_MS,
                None,
                Some(DistanceBucket::Km10To25),
            ),
            ctx: ScoreContext {
                has_text: false,
                ..ctx
            },
            expected_recency: 0.5,
            expected_final: 0.55625,
            expected_multiplier: 1.0,
            expected_label: false,
            expected_keys: &[
                "discovery.explain.recent",
                "discovery.explain.distance_bucket",
                "discovery.explain.default_ranking",
            ],
        },
        Case {
            c: rel_cand("doc-7", NOW - 3 * DAY_MS - 43_200_000, Some(-1.7), None),
            ctx: ScoreContext {
                has_distance: false,
                ..ctx
            },
            expected_recency: 0.840_896_415_253_714_6,
            expected_final: 0.502642,
            expected_multiplier: 1.0,
            expected_label: false,
            expected_keys: &[
                "discovery.explain.text_match",
                "discovery.explain.recent",
                "discovery.explain.default_ranking",
            ],
        },
        Case {
            c: RankCandidate {
                claimed_published_at: Some(iso(NOW - 35 * DAY_MS)),
                ..rel_cand(
                    "doc-8",
                    NOW - 2 * DAY_MS,
                    Some(-5.5),
                    Some(DistanceBucket::Km25To50),
                )
            },
            ctx,
            expected_recency: 0.176_776_695_296_636_87,
            expected_final: 0.492429,
            expected_multiplier: 1.0,
            expected_label: false,
            expected_keys: &[
                "discovery.explain.text_match",
                "discovery.explain.distance_bucket",
                "discovery.explain.default_ranking",
            ],
        },
        Case {
            c: RankCandidate {
                promoted: Some(true),
                promoted_until: Some(iso(NOW)),
                ..rel_cand(
                    "doc-9",
                    NOW - 14 * DAY_MS,
                    Some(-3.0),
                    Some(DistanceBucket::Km5To10),
                )
            },
            ctx,
            expected_recency: 0.5,
            expected_final: 0.5525,
            expected_multiplier: 1.0,
            expected_label: false,
            expected_keys: &[
                "discovery.explain.text_match",
                "discovery.explain.recent",
                "discovery.explain.distance_bucket",
                "discovery.explain.default_ranking",
            ],
        },
        Case {
            c: RankCandidate {
                promoted: Some(true),
                promoted_until: Some(iso(NOW + DAY_MS)),
                ..rel_cand(
                    "doc-10",
                    NOW - 14 * DAY_MS,
                    Some(-3.0),
                    Some(DistanceBucket::Km5To10),
                )
            },
            ctx: ScoreContext {
                promotion_enabled: false,
                ..ctx
            },
            expected_recency: 0.5,
            expected_final: 0.5525,
            expected_multiplier: 1.0,
            expected_label: false,
            expected_keys: &[
                "discovery.explain.text_match",
                "discovery.explain.recent",
                "discovery.explain.distance_bucket",
                "discovery.explain.default_ranking",
            ],
        },
    ];

    for case in cases {
        let out = explain_components(&case.c, &DEFAULT_RANKING_CONFIG, case.ctx).unwrap();
        let diff = (out.components.recency - case.expected_recency).abs();
        assert!(
            diff < 1e-12,
            "{}: recency {} vs {} (diff {})",
            case.c.document_id,
            out.components.recency,
            case.expected_recency,
            diff
        );
        assert_eq!(
            out.components.final_score, case.expected_final,
            "{}",
            case.c.document_id
        );
        assert_eq!(
            out.components.multiplier, case.expected_multiplier,
            "{}",
            case.c.document_id
        );
        assert_eq!(
            out.promoted_label, case.expected_label,
            "{}",
            case.c.document_id
        );
        let keys: Vec<&str> = out.explain.iter().map(|e| e.key).collect();
        assert_eq!(keys, case.expected_keys, "{}", case.c.document_id);
    }

    // Distance bucket mapping parity
    assert_eq!(
        [0.0, 4.99, 5.0, 9.99, 10.0, 24.9, 25.0, 49.9, 50.0, 900.0].map(distance_bucket_for_km),
        [
            Some(DistanceBucket::Lt5),
            Some(DistanceBucket::Lt5),
            Some(DistanceBucket::Km5To10),
            Some(DistanceBucket::Km5To10),
            Some(DistanceBucket::Km10To25),
            Some(DistanceBucket::Km10To25),
            Some(DistanceBucket::Km25To50),
            Some(DistanceBucket::Km25To50),
            Some(DistanceBucket::Gt50),
            Some(DistanceBucket::Gt50),
        ]
    );
    assert_eq!(distance_bucket_for_km(f64::NAN), None);
    assert_eq!(distance_bucket_for_km(-0.1), None);

    // UTF-16 tie-break parity: U+1F600 (0xD83D 0xDE00) < U+E000 (0xE000) in UTF-16, reversed in UTF-8.
    let tie_a = rel_cand("\u{E000}", NOW, Some(-3.0), Some(DistanceBucket::Lt5));
    let tie_b = rel_cand("\u{1F600}", NOW, Some(-3.0), Some(DistanceBucket::Lt5));
    let ranked = rank_candidates(&[tie_a, tie_b], &DEFAULT_RANKING_CONFIG, ctx).unwrap();
    assert_eq!(ranked[0].document_id, "\u{1F600}");
    assert_eq!(ranked[1].document_id, "\u{E000}");

    // Duplicate and validation checks
    let dup = rel_cand("dup", NOW, Some(-1.0), Some(DistanceBucket::Lt5));
    assert_eq!(
        rank_candidates(&[dup.clone(), dup], &DEFAULT_RANKING_CONFIG, ctx).unwrap_err(),
        RankingError::DuplicateDocumentId
    );
    assert_eq!(
        explain_components(
            &rel_cand("bad", NOW, Some(1.0), Some(DistanceBucket::Lt5)),
            &DEFAULT_RANKING_CONFIG,
            ctx
        )
        .unwrap_err(),
        RankingError::InvalidBm25
    );
    assert_eq!(
        explain_components(
            &rel_cand("bad", NOW, None, Some(DistanceBucket::Lt5)),
            &DEFAULT_RANKING_CONFIG,
            ctx
        )
        .unwrap_err(),
        RankingError::MissingBm25
    );
    assert_eq!(
        explain_components(
            &rel_cand("bad", NOW, Some(-1.0), None),
            &DEFAULT_RANKING_CONFIG,
            ctx
        )
        .unwrap_err(),
        RankingError::MissingDistanceBucket
    );
}

fn build_ts_parity_fairness_corpus() -> Vec<FairnessCandidate> {
    let mut list: Vec<FairnessCandidate> = (0..460usize)
        .map(|id| FairnessCandidate {
            document_id: format!("d{id:04}"),
            author_did: if id < 60 {
                String::from("did:key:z6Mkprolific")
            } else {
                format!("did:key:z6Mka{}", id % 23)
            },
            score: ((1.0 - id as f64 * 0.0015) * 1e6).round() / 1e6,
            promoted: id % 9 == 0,
            author_first_seen_at: iso(NOW - (if id % 11 == 0 { 5 } else { 180 }) * DAY_MS),
            first_seen_at: iso(NOW - ((id % 7) as i64) * DAY_MS),
            components: FairnessComponents {
                text: Some(0.6),
                recency: 0.7,
                distance: Some(0.5),
                match_field: Some(MatchField::Title),
                distance_bucket: Some(DistanceBucket::Km5To10),
                age_days: Some((id % 7) as f64),
                default_ranking: None,
            },
        })
        .collect();
    list.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| b.first_seen_at.cmp(&a.first_seen_at))
            .then_with(|| a.document_id.cmp(&b.document_id))
    });
    list
}

#[test]
fn fairness_matches_ts_golden_vectors_and_windowed_parity() {
    let sizes = [1, 4, 5, 7, 10, 20, 35, 50];
    let got_slots: Vec<Vec<usize>> = sizes.into_iter().map(new_author_slot_positions).collect();
    assert_eq!(
        got_slots,
        vec![
            vec![],
            vec![],
            vec![1],
            vec![1],
            vec![2],
            vec![5, 12],
            vec![8, 20, 32],
            vec![12, 21, 30, 39, 48],
        ]
    );

    let corpus = build_ts_parity_fairness_corpus();
    let opts = RerankOptions {
        now: NOW,
        promotion_enabled: true,
    };

    let p0 = rerank(
        &corpus,
        PageParams {
            page_size: Some(20),
            window_position: Some(0),
        },
        opts,
    )
    .unwrap();
    let p0_ids: Vec<&str> = p0.items.iter().map(|i| i.document_id.as_str()).collect();
    assert_eq!(
        p0_ids,
        vec![
            "d0000", "d0011", "d0022", "d0060", "d0061", "d0062", "d0063", "d0064", "d0065",
            "d0066", "d0067", "d0068", "d0069", "d0070", "d0071", "d0072", "d0073", "d0074",
            "d0075", "d0076"
        ]
    );
    let p0_flags: Vec<(u8, u8, u8)> = p0
        .items
        .iter()
        .map(|i| {
            (
                u8::from(i.promoted),
                u8::from(i.new_author_slot),
                u8::from(i.only_seller),
            )
        })
        .collect();
    assert_eq!(
        p0_flags,
        vec![
            (1, 0, 0),
            (0, 1, 0),
            (0, 1, 0),
            (0, 0, 0),
            (0, 0, 0),
            (0, 0, 0),
            (1, 0, 0),
            (0, 0, 0),
            (0, 0, 0),
            (0, 0, 0),
            (0, 0, 0),
            (0, 0, 0),
            (0, 0, 0),
            (0, 0, 0),
            (0, 0, 0),
            (1, 0, 0),
            (0, 0, 0),
            (0, 0, 0),
            (0, 0, 0),
            (0, 0, 0),
        ]
    );
    assert_eq!(p0.stats.author_capped, 57);
    assert_eq!(p0.stats.new_author_slots_filled, 2);
    assert_eq!(p0.stats.promoted_demoted, 0);
    assert_eq!(p0.next_window_position, Some(20));

    let p1 = rerank(
        &corpus,
        PageParams {
            page_size: Some(20),
            window_position: p0.next_window_position,
        },
        opts,
    )
    .unwrap();
    assert_eq!(p1.items[0].document_id, "d0001");
    assert_eq!(p1.items.len(), 20);
    assert_eq!(p1.stats.author_capped, 54);
    assert_eq!(p1.stats.new_author_slots_filled, 2);
    assert_eq!(p1.stats.promoted_demoted, 0);
    assert_eq!(p1.next_window_position, Some(40));

    // Exact multi-window parity with TS rerankWindowed across windows 0 / 200 / 400
    let mut w_pages: Vec<Vec<String>> = Vec::new();
    let mut w_starts: Vec<usize> = Vec::new();
    let mut carry: Option<WindowCarry> = None;
    loop {
        let wr = rerank_windowed(
            &corpus,
            &WindowedPageParams {
                page_size: Some(20),
                carry,
            },
            opts,
        )
        .unwrap();
        assert!(
            audit_page(
                &wr.items,
                FairnessAuditOptions {
                    promotion_enabled: Some(true),
                    page_size: Some(20),
                    ..Default::default()
                }
            )
            .ok
        );
        w_pages.push(wr.items.iter().map(|i| i.document_id.clone()).collect());
        w_starts.push(wr.window_start);
        match wr.next_carry {
            None => break,
            Some(c) => carry = Some(c),
        }
    }
    assert_eq!(w_pages.len(), 23);
    assert_eq!(
        w_starts,
        vec![
            0, 0, 0, 0, 0, 0, 0, 0, 200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 200,
            400, 400, 400
        ]
    );
    assert_eq!(
        w_pages[0],
        p0_ids.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>()
    );
    assert_eq!(
        w_pages[22],
        vec![
            "d0439", "d0441", "d0442", "d0443", "d0444", "d0451", "d0445", "d0446", "d0447",
            "d0448", "d0449", "d0450", "d0452", "d0453", "d0454", "d0455", "d0456", "d0457",
            "d0458", "d0459"
        ]
    );

    // Invalid carry rejected
    assert_eq!(
        rerank_windowed(
            &corpus,
            &WindowedPageParams {
                page_size: Some(20),
                carry: Some(WindowCarry {
                    next_window_start: 10,
                    deferred_indices: vec![5, 5],
                }),
            },
            opts,
        )
        .unwrap_err(),
        FairnessError::ValidationFailed
    );
}

#[test]
fn audit_page_catches_all_violation_classes() {
    let mk =
        |id: &str, author: &str, promoted: bool, slot: bool, solo: bool, keys: &[&'static str]| {
            RerankedItem {
                document_id: id.to_owned(),
                author_did: author.to_owned(),
                score: 0.9,
                promoted,
                new_author_slot: slot,
                only_seller: solo,
                explain: keys
                    .iter()
                    .map(|&k| classrupted_matching::ranking::ExplainKey {
                        key: k,
                        params: vec![],
                    })
                    .collect(),
            }
        };

    let page = vec![
        mk("dup", "a1", true, true, true, &[]),
        mk("dup", "a1", false, false, false, &[EXPLAIN_TEXT_MATCH]),
        mk("x1", "a1", false, false, false, &[]),
        mk("x2", "a1", false, false, false, &[]),
        mk("y1", "a2", true, false, false, &[EXPLAIN_PROMOTED]),
    ];
    let report = audit_page(
        &page,
        FairnessAuditOptions {
            promotion_enabled: Some(false),
            ..Default::default()
        },
    );
    assert!(!report.ok);
    let codes: BTreeSet<FairnessAuditViolationCode> =
        report.violations.iter().map(|v| v.code).collect();
    for expected in [
        FairnessAuditViolationCode::DuplicateDocument,
        FairnessAuditViolationCode::MaxPerAuthor,
        FairnessAuditViolationCode::PromotionNotAllowed,
        FairnessAuditViolationCode::PromotedShareExceeded,
        FairnessAuditViolationCode::PromotedUnlabelled,
        FairnessAuditViolationCode::NewAuthorSlotUnlabelled,
        FairnessAuditViolationCode::OnlySellerUnlabelled,
        FairnessAuditViolationCode::PromotedInNewAuthorSlot,
    ] {
        assert!(codes.contains(&expected), "missing {expected:?}");
    }

    // Genuine single-seller page with only_seller label passes
    let solo = (0..4)
        .map(|i| {
            mk(
                &format!("s{i}"),
                "solo",
                false,
                false,
                true,
                &[EXPLAIN_ONLY_SELLER],
            )
        })
        .collect::<Vec<_>>();
    assert!(audit_page(&solo, FairnessAuditOptions::default()).ok);
}

#[test]
fn audit_page_fails_closed_on_invalid_options_and_small_page_sizes() {
    let mk = |id: &str, author: &str, promoted: bool| RerankedItem {
        document_id: id.to_owned(),
        author_did: author.to_owned(),
        score: 0.9,
        promoted,
        new_author_slot: false,
        only_seller: false,
        explain: if promoted {
            vec![classrupted_matching::ranking::ExplainKey {
                key: EXPLAIN_PROMOTED,
                params: vec![],
            }]
        } else {
            vec![]
        },
    };

    let promoted_item = vec![mk("p1", "a1", true)];
    let organic_item = vec![mk("o1", "a1", false)];

    for bad_share in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, -0.1, 1.5] {
        // Fails closed even with zero promoted items.
        let rep_org = audit_page(
            &organic_item,
            FairnessAuditOptions {
                promoted_max_share: bad_share,
                ..Default::default()
            },
        );
        assert!(!rep_org.ok, "expected failure for share={bad_share}");
        assert!(rep_org
            .violations
            .iter()
            .any(|v| v.code == FairnessAuditViolationCode::InvalidAuditOption));

        // Clamps effective promoted cap to 0.
        let rep_promo = audit_page(
            &promoted_item,
            FairnessAuditOptions {
                promoted_max_share: bad_share,
                promotion_enabled: Some(true),
                ..Default::default()
            },
        );
        assert!(
            !rep_promo.ok,
            "expected failure for promo share={bad_share}"
        );
        assert!(rep_promo
            .violations
            .iter()
            .any(|v| v.code == FairnessAuditViolationCode::InvalidAuditOption));
        let share_violation = rep_promo
            .violations
            .iter()
            .find(|v| v.code == FairnessAuditViolationCode::PromotedShareExceeded)
            .expect("expected PromotedShareExceeded clamped to 0");
        assert_eq!(share_violation.limit, Some(0));
    }

    // max_page_size == 0 fails closed on both empty and non-empty pages.
    let rep_empty = audit_page(
        &[],
        FairnessAuditOptions {
            max_page_size: 0,
            ..Default::default()
        },
    );
    assert!(!rep_empty.ok);
    assert!(rep_empty
        .violations
        .iter()
        .any(|v| v.code == FairnessAuditViolationCode::InvalidAuditOption));

    let rep_zero_nonempty = audit_page(
        &organic_item,
        FairnessAuditOptions {
            max_page_size: 0,
            ..Default::default()
        },
    );
    assert!(!rep_zero_nonempty.ok);
    let page_v = rep_zero_nonempty
        .violations
        .iter()
        .find(|v| v.code == FairnessAuditViolationCode::PageSizeExceeded)
        .expect("expected PageSizeExceeded");
    assert_eq!(page_v.limit, Some(0));

    // page_size 1..=4: organic pages pass, any promoted item exceeds quota 0.
    let opts = RerankOptions {
        now: NOW,
        promotion_enabled: true,
    };
    for ps in 1..=4usize {
        let organic: Vec<FairnessCandidate> = (0..ps)
            .map(|i| FairnessCandidate {
                document_id: format!("org-{ps}-{i}"),
                author_did: format!("did:key:z6Mka{i}"),
                score: 0.9 - (i as f64) * 0.01,
                promoted: false,
                author_first_seen_at: iso(NOW - 200 * DAY_MS),
                first_seen_at: iso(NOW - DAY_MS),
                components: FairnessComponents {
                    text: Some(0.5),
                    recency: 0.7,
                    distance: Some(0.5),
                    match_field: Some(MatchField::Title),
                    distance_bucket: Some(DistanceBucket::Lt5),
                    age_days: Some(1.0),
                    default_ranking: None,
                },
            })
            .collect();
        let rr = rerank(
            &organic,
            PageParams {
                page_size: Some(ps),
                window_position: Some(0),
            },
            opts,
        )
        .unwrap();
        let rep_ok = audit_page(
            &rr.items,
            FairnessAuditOptions {
                promotion_enabled: Some(true),
                page_size: Some(ps),
                ..Default::default()
            },
        );
        assert!(rep_ok.ok, "ps={ps}: {:?}", rep_ok.violations);

        let promo_items: Vec<RerankedItem> = (0..ps)
            .map(|i| mk(&format!("pr-{ps}-{i}"), &format!("a{i}"), i == 0))
            .collect();
        let rep_bad = audit_page(
            &promo_items,
            FairnessAuditOptions {
                promotion_enabled: Some(true),
                page_size: Some(ps),
                ..Default::default()
            },
        );
        assert!(!rep_bad.ok, "expected PromotedShareExceeded for ps={ps}");
        let sv = rep_bad
            .violations
            .iter()
            .find(|v| v.code == FairnessAuditViolationCode::PromotedShareExceeded)
            .expect("expected PromotedShareExceeded");
        assert_eq!(sv.limit, Some(0));
    }
}

#[test]
fn p0_bug1_audit_page_invalid_page_size_and_options_match_ts_exactly() {
    use classrupted_matching::ranking::FairnessAuditViolation;

    let mk = |id: &str, author: &str, promoted: bool| RerankedItem {
        document_id: id.to_owned(),
        author_did: author.to_owned(),
        score: 0.9,
        promoted,
        new_author_slot: false,
        only_seller: false,
        explain: if promoted {
            vec![classrupted_matching::ranking::ExplainKey {
                key: EXPLAIN_PROMOTED,
                params: vec![],
            }]
        } else {
            vec![]
        },
    };
    let v_opt = || FairnessAuditViolation {
        code: FairnessAuditViolationCode::InvalidAuditOption,
        document_id: None,
        author_did: None,
        count: None,
        limit: None,
    };
    let v_page = |count: usize, limit: usize| FairnessAuditViolation {
        code: FairnessAuditViolationCode::PageSizeExceeded,
        document_id: None,
        author_did: None,
        count: Some(count),
        limit: Some(limit),
    };
    let v_promo = |count: usize, limit: usize| FairnessAuditViolation {
        code: FairnessAuditViolationCode::PromotedShareExceeded,
        document_id: None,
        author_did: None,
        count: Some(count),
        limit: Some(limit),
    };

    let mut one_promo = vec![mk("p1", "a1", true)];
    for i in 0..9 {
        one_promo.push(mk(&format!("o{i}"), &format!("o{i}"), false));
    }

    // 1. Empty page with invalid page_size emits InvalidAuditOption ONLY (never PageSizeExceeded).
    for bad_ps in [0usize, 51] {
        let rep = audit_page(
            &[],
            FairnessAuditOptions {
                page_size: Some(bad_ps),
                ..Default::default()
            },
        );
        assert!(!rep.ok, "bad_ps={bad_ps}");
        assert_eq!(rep.violations, vec![v_opt()], "bad_ps={bad_ps}");
    }

    // 2. Empty page with max_page_size=0 and page_size=Some(10): two InvalidAuditOption, no PageSizeExceeded.
    let rep = audit_page(
        &[],
        FairnessAuditOptions {
            max_page_size: 0,
            page_size: Some(10),
            ..Default::default()
        },
    );
    assert!(!rep.ok);
    assert_eq!(rep.violations, vec![v_opt(), v_opt()]);

    // 3. 10 items with invalid page_size (0 or 51 or > max_page_size=10):
    //    InvalidAuditOption + PromotedShareExceeded(1, limit=0), NO PageSizeExceeded.
    for opts in [
        FairnessAuditOptions {
            promotion_enabled: Some(true),
            page_size: Some(0),
            ..Default::default()
        },
        FairnessAuditOptions {
            promotion_enabled: Some(true),
            page_size: Some(51),
            ..Default::default()
        },
        FairnessAuditOptions {
            promotion_enabled: Some(true),
            max_page_size: 10,
            page_size: Some(11),
            ..Default::default()
        },
    ] {
        let rep = audit_page(&one_promo, opts);
        assert!(!rep.ok, "opts={opts:?}");
        assert_eq!(
            rep.violations,
            vec![v_opt(), v_promo(1, 0)],
            "opts={opts:?}"
        );
    }

    // 4. 10 items with max_page_size=5, page_size=Some(6):
    //    InvalidAuditOption + PageSizeExceeded(10, limit=5) + PromotedShareExceeded(1, limit=0).
    let rep = audit_page(
        &one_promo,
        FairnessAuditOptions {
            promotion_enabled: Some(true),
            max_page_size: 5,
            page_size: Some(6),
            ..Default::default()
        },
    );
    assert!(!rep.ok);
    assert_eq!(rep.violations, vec![v_opt(), v_page(10, 5), v_promo(1, 0)]);

    // 5. 10 items with max_page_size=0, page_size=None:
    //    InvalidAuditOption + PageSizeExceeded(10, limit=0), NO PromotedShareExceeded (promo_limit = floor(10*0.2) = 2).
    let rep = audit_page(
        &one_promo,
        FairnessAuditOptions {
            promotion_enabled: Some(true),
            max_page_size: 0,
            page_size: None,
            ..Default::default()
        },
    );
    assert!(!rep.ok);
    assert_eq!(rep.violations, vec![v_opt(), v_page(10, 0)]);

    // 6. 10 items with max_page_size=0, page_size=Some(10):
    //    InvalidAuditOption x2 + PageSizeExceeded(10, limit=0) + PromotedShareExceeded(1, limit=0).
    let rep = audit_page(
        &one_promo,
        FairnessAuditOptions {
            promotion_enabled: Some(true),
            max_page_size: 0,
            page_size: Some(10),
            ..Default::default()
        },
    );
    assert!(!rep.ok);
    assert_eq!(
        rep.violations,
        vec![v_opt(), v_opt(), v_page(10, 0), v_promo(1, 0)]
    );

    // 7. max_per_author_per_page = 0: empty page passes, non-empty fails with MaxPerAuthor(limit=0).
    assert!(
        audit_page(
            &[],
            FairnessAuditOptions {
                max_per_author_per_page: 0,
                ..Default::default()
            }
        )
        .ok
    );
    let rep = audit_page(
        &one_promo,
        FairnessAuditOptions {
            max_per_author_per_page: 0,
            ..Default::default()
        },
    );
    assert!(!rep.ok);
    assert_eq!(rep.violations.len(), 10);
    assert_eq!(
        rep.violations[0].code,
        FairnessAuditViolationCode::MaxPerAuthor
    );
    assert_eq!(rep.violations[0].author_did.as_deref(), Some("a1"));
    assert_eq!(rep.violations[0].limit, Some(0));

    // 8. promotion_enabled = None allows properly labelled promoted item (within share), Some(false) forbids it.
    assert!(audit_page(&one_promo, FairnessAuditOptions::default()).ok);
    let rep_disabled = audit_page(
        &one_promo,
        FairnessAuditOptions {
            promotion_enabled: Some(false),
            ..Default::default()
        },
    );
    assert!(!rep_disabled.ok);
    assert_eq!(
        rep_disabled.violations,
        vec![FairnessAuditViolation {
            code: FairnessAuditViolationCode::PromotionNotAllowed,
            document_id: Some("p1".to_owned()),
            author_did: None,
            count: None,
            limit: None,
        }]
    );
}

#[test]
fn p0_bug2_id_length_counts_unicode_scalar_values_not_utf16_units() {
    let ctx = ScoreContext {
        now: NOW,
        has_text: true,
        has_distance: true,
        promotion_enabled: false,
    };
    let fair_opts = RerankOptions {
        now: NOW,
        promotion_enabled: false,
    };
    let mk_fair = |doc_id: String, author_did: String| FairnessCandidate {
        document_id: doc_id,
        author_did,
        score: 0.9,
        promoted: false,
        author_first_seen_at: iso(NOW - 100 * DAY_MS),
        first_seen_at: iso(NOW - DAY_MS),
        components: FairnessComponents {
            text: Some(0.5),
            recency: 0.7,
            distance: Some(0.5),
            match_field: None,
            distance_bucket: None,
            age_days: None,
            default_ranking: None,
        },
    };

    // 150 astral chars = 150 code points (300 UTF-16 code units) -> ACCEPTED.
    let astral_150: String = "\u{1F600}".repeat(150);
    assert!(explain_components(
        &rel_cand(
            &astral_150,
            NOW - DAY_MS,
            Some(-3.0),
            Some(DistanceBucket::Lt5)
        ),
        &DEFAULT_RANKING_CONFIG,
        ctx
    )
    .is_ok());
    assert!(rerank(
        &[mk_fair(astral_150.clone(), astral_150.clone())],
        PageParams::default(),
        fair_opts
    )
    .is_ok());
    assert!(rerank_windowed(
        &[mk_fair(astral_150.clone(), astral_150)],
        &WindowedPageParams::default(),
        fair_opts
    )
    .is_ok());

    // 200 astral chars = 200 code points (400 UTF-16 code units) -> ACCEPTED.
    let astral_200: String = "\u{1F600}".repeat(200);
    assert!(explain_components(
        &rel_cand(
            &astral_200,
            NOW - DAY_MS,
            Some(-3.0),
            Some(DistanceBucket::Lt5)
        ),
        &DEFAULT_RANKING_CONFIG,
        ctx
    )
    .is_ok());
    assert!(rerank(
        &[mk_fair(astral_200.clone(), astral_200)],
        PageParams::default(),
        fair_opts
    )
    .is_ok());

    // 201 astral chars = 201 code points -> REJECTED.
    let astral_201: String = "\u{1F600}".repeat(201);
    assert_eq!(
        explain_components(
            &rel_cand(
                &astral_201,
                NOW - DAY_MS,
                Some(-3.0),
                Some(DistanceBucket::Lt5)
            ),
            &DEFAULT_RANKING_CONFIG,
            ctx
        )
        .unwrap_err(),
        RankingError::InvalidDocumentId
    );
    assert_eq!(
        rerank(
            &[mk_fair(astral_201.clone(), "did:key:z6MkOk".to_owned())],
            PageParams::default(),
            fair_opts
        )
        .unwrap_err(),
        FairnessError::ValidationFailed
    );
    assert_eq!(
        rerank(
            &[mk_fair("doc-ok".to_owned(), astral_201)],
            PageParams::default(),
            fair_opts
        )
        .unwrap_err(),
        FairnessError::ValidationFailed
    );
}

#[test]
fn signed_zero_scores_tie_break_identically_to_js() {
    let ctx = ScoreContext {
        now: NOW,
        has_text: true,
        has_distance: true,
        promotion_enabled: false,
    };
    let base_a = explain_components(
        &rel_cand("a", NOW - DAY_MS, Some(0.0), Some(DistanceBucket::Lt5)),
        &DEFAULT_RANKING_CONFIG,
        ctx,
    )
    .unwrap();
    let mk_scored = |id: &str, score: f64, first_seen_at_ms: i64| {
        classrupted_matching::ranking::ScoredCandidate {
            document_id: id.to_owned(),
            components: base_a.components,
            explain: base_a.explain.clone(),
            promoted_label: false,
            score,
            first_seen_at: iso(first_seen_at_ms),
            first_seen_at_ms,
        }
    };

    // Newer first_seen_at_ms wins even if it carries -0.0 and older carries +0.0.
    let neg_newer = mk_scored("b", -0.0, NOW - DAY_MS);
    let pos_older = mk_scored("a", 0.0, NOW - 2 * DAY_MS);
    assert_eq!(compare_scored(&neg_newer, &pos_older), Ordering::Less);
    assert_eq!(compare_scored(&pos_older, &neg_newer), Ordering::Greater);

    // Same timestamp falls through to document_id ascending even across -0.0 / +0.0.
    let neg_id_a = mk_scored("a", -0.0, NOW - DAY_MS);
    let pos_id_b = mk_scored("b", 0.0, NOW - DAY_MS);
    assert_eq!(compare_scored(&neg_id_a, &pos_id_b), Ordering::Less);
    assert_eq!(compare_scored(&pos_id_b, &neg_id_a), Ordering::Greater);

    // Same signed-zero parity in fairness::rerank input ordering check.
    let mk_fc = |id: &str, score: f64, first_seen_ms: i64| FairnessCandidate {
        document_id: id.to_owned(),
        author_did: format!("did:key:z6Mk{id}"),
        score,
        promoted: false,
        author_first_seen_at: iso(NOW - 100 * DAY_MS),
        first_seen_at: iso(first_seen_ms),
        components: FairnessComponents {
            text: Some(0.0),
            recency: 0.0,
            distance: Some(0.0),
            match_field: None,
            distance_bucket: None,
            age_days: None,
            default_ranking: None,
        },
    };
    let opts = RerankOptions {
        now: NOW,
        promotion_enabled: false,
    };
    let valid_order = [
        mk_fc("doc-b", -0.0, NOW - DAY_MS),
        mk_fc("doc-a", 0.0, NOW - 2 * DAY_MS),
    ];
    let ok_res = rerank(&valid_order, PageParams::default(), opts).unwrap();
    assert_eq!(ok_res.items[0].document_id, "doc-b");
    assert_eq!(ok_res.items[1].document_id, "doc-a");

    let bad_order = [
        mk_fc("doc-a", 0.0, NOW - 2 * DAY_MS),
        mk_fc("doc-b", -0.0, NOW - DAY_MS),
    ];
    assert_eq!(
        rerank(&bad_order, PageParams::default(), opts).unwrap_err(),
        FairnessError::InputUnsorted
    );
}

#[test]
fn explain_components_rejects_negative_and_non_finite_config_values() {
    let ctx = ScoreContext {
        now: NOW,
        has_text: true,
        has_distance: true,
        promotion_enabled: false,
    };
    let cand = rel_cand("doc-1", NOW - DAY_MS, Some(-1.0), Some(DistanceBucket::Lt5));

    let bad_configs = [
        {
            let mut c = DEFAULT_RANKING_CONFIG;
            c.params.weights.text = -0.1;
            c
        },
        {
            let mut c = DEFAULT_RANKING_CONFIG;
            c.params.weights.recency = -0.1;
            c
        },
        {
            let mut c = DEFAULT_RANKING_CONFIG;
            c.params.weights.distance = -0.1;
            c
        },
        {
            let mut c = DEFAULT_RANKING_CONFIG;
            c.params.promotion_boost = -0.05;
            c
        },
        {
            let mut c = DEFAULT_RANKING_CONFIG;
            c.params.distance_weights.lt5 = -0.1;
            c
        },
        {
            let mut c = DEFAULT_RANKING_CONFIG;
            c.params.distance_weights.km5_10 = f64::NAN;
            c
        },
        {
            let mut c = DEFAULT_RANKING_CONFIG;
            c.params.distance_weights.km10_25 = f64::INFINITY;
            c
        },
        {
            let mut c = DEFAULT_RANKING_CONFIG;
            c.params.distance_weights.km25_50 = -1.0;
            c
        },
        {
            let mut c = DEFAULT_RANKING_CONFIG;
            c.params.distance_weights.gt50 = f64::NEG_INFINITY;
            c
        },
    ];
    for (idx, cfg) in bad_configs.iter().enumerate() {
        assert_eq!(
            explain_components(&cand, cfg, ctx).unwrap_err(),
            RankingError::InvalidConfig,
            "bad config #{idx}"
        );
    }
}

fn mk_edge(
    giver: &str,
    receiver: &str,
    value_minor: &str,
    currency: &str,
    distance_bucket: i64,
    want_created_at: i64,
) -> MatchEdge {
    MatchEdge {
        giver_id: giver.to_owned(),
        receiver_id: receiver.to_owned(),
        inventory_item_id: format!("item-{giver}"),
        listing_cid: format!("listing-{giver}"),
        want_cid: format!("want-{receiver}"),
        receiver_offering_listing_cid: None,
        value_minor: value_minor.to_owned(),
        currency: currency.to_owned(),
        distance_bucket,
        want_created_at,
    }
}

#[test]
fn weighted_policy_filter_and_explain_cycle_work_with_exact_u128_math() {
    let now = 20 * DAY_MS;
    let big = "100000000000000000000000000000"; // 10^29 (30 digits)
    let legs = vec![
        mk_edge("a", "b", big, "CAD", 0, 18 * DAY_MS),
        mk_edge(
            "b",
            "c",
            "50000000000000000000000000000",
            "CAD",
            4,
            10 * DAY_MS,
        ),
        mk_edge("c", "a", big, "CAD", 1, 19 * DAY_MS),
    ];
    let refs: Vec<&MatchEdge> = legs.iter().collect();
    let score = ProtocolRanking.score(&refs, now).unwrap();
    let weighted = WeightedRankingPolicy::DEFAULT;
    assert_eq!(weighted.score(&refs, now).unwrap(), score);

    let expl = explain_cycle(&legs, &score, now).unwrap();
    assert_eq!(
        expl.total_value_minor,
        250_000_000_000_000_000_000_000_000_000u128
    );
    assert_eq!(expl.worst_imbalance_leg_index, 1);
    assert_eq!(expl.legs[0].imbalance_permille, 0);
    assert_eq!(expl.legs[1].imbalance_permille, 500);
    assert_eq!(expl.max_distance_leg_index, 1);
    assert_eq!(expl.oldest_want_leg_index, 1);
    assert_eq!(expl.legs[1].want_age_days, 10);

    // Filter policy on discovered suggestions
    let graph = vec![
        mk_edge("a", "b", "100", "CAD", 0, 15 * DAY_MS),
        mk_edge("b", "a", "100", "CAD", 0, 15 * DAY_MS),
        mk_edge("c", "d", "100", "USD", 4, 19 * DAY_MS),
        mk_edge("d", "c", "50", "USD", 4, 19 * DAY_MS),
    ];
    let discovered = discover_cycles(
        &graph,
        &MatchOptions::new(now),
        &MatchLimits::PROTOCOL_DEFAULT,
        &mut FixedClock(0.0),
    )
    .unwrap();
    assert_eq!(discovered.suggestions.len(), 2);
    let filtered = filter_suggestions(
        &discovered.suggestions,
        &CycleFilterPolicy {
            max_imbalance_permille: Some(100),
            max_distance_bucket: Some(2),
            min_participants: Some(2),
            max_participants: Some(3),
            required_currency: Some(*b"CAD"),
        },
    );
    assert_eq!(filtered.len(), 1);
    assert_eq!(filtered[0].legs[0].currency, "CAD");
}

#[test]
fn explain_cycle_identifies_first_worst_imbalance_leg() {
    let now = 20 * DAY_MS;
    let legs = vec![
        mk_edge("a", "b", "100", "CAD", 0, 18 * DAY_MS),
        mk_edge("b", "c", "50", "CAD", 4, 10 * DAY_MS),
        mk_edge("c", "a", "100", "CAD", 1, 19 * DAY_MS),
    ];
    let refs: Vec<&MatchEdge> = legs.iter().collect();
    let score = ProtocolRanking.score(&refs, now).unwrap();
    let expl = explain_cycle(&legs, &score, now).unwrap();
    assert_eq!(expl.worst_imbalance_leg_index, 1);
    assert_eq!(expl.max_distance_leg_index, 1);
    assert_eq!(expl.oldest_want_leg_index, 1);
    assert_eq!(expl.total_value_minor, 250);
}

fn fairness_corpus_strategy() -> impl Strategy<Value = (usize, usize, u64, bool, usize)> {
    (
        1usize..=520,
        1usize..=25,
        1u64..=1_000_000,
        any::<bool>(),
        5usize..=50,
    )
}

fn gen_corpus(n: usize, authors: usize, mut seed: u64, with_promo: bool) -> Vec<FairnessCandidate> {
    let mut next_f64 = || {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
        ((seed >> 33) as f64) / ((1u64 << 31) as f64)
    };
    let mut list: Vec<FairnessCandidate> = (0..n)
        .map(|id| FairnessCandidate {
            document_id: format!("d{id:04}"),
            author_did: format!(
                "did:key:z6Mka{}",
                ((next_f64() * authors as f64) as usize) % authors
            ),
            score: ((next_f64() * 20.0).round()) / 20.0,
            promoted: with_promo && next_f64() < 0.35,
            author_first_seen_at: iso(NOW - (if next_f64() < 0.3 { 3 } else { 200 }) * DAY_MS),
            first_seen_at: iso(NOW - 5 * DAY_MS),
            components: FairnessComponents {
                text: Some(0.5),
                recency: 0.6,
                distance: Some(0.4),
                match_field: Some(MatchField::Title),
                distance_bucket: Some(DistanceBucket::Km5To10),
                age_days: Some(3.0),
                default_ranking: None,
            },
        })
        .collect();
    list.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| a.document_id.cmp(&b.document_id))
    });
    list
}

fn cycle_score_strategy() -> impl Strategy<Value = (CycleScore, String)> {
    (
        2u32..=8,
        0u32..=1000,
        0u32..=4,
        0u64..=1000,
        "[a-zA-Z0-9_-]{4}",
    )
        .prop_map(
            |(participants, imbalance_permille, max_distance_bucket, oldest_want_age_days, key)| {
                (
                    CycleScore {
                        participants,
                        imbalance_permille,
                        max_distance_bucket,
                        oldest_want_age_days,
                    },
                    key,
                )
            },
        )
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(48))]

    #[test]
    fn weighted_policy_compare_is_strict_total_order(
        pw in -1_000_000i64..=1_000_000,
        iw in -1_000_000i64..=1_000_000,
        dw in -1_000_000i64..=1_000_000,
        aw in -1_000_000i64..=1_000_000,
        q in 0u32..=50,
        a in cycle_score_strategy(),
        b in cycle_score_strategy(),
        c in cycle_score_strategy(),
    ) {
        let policy = WeightedRankingPolicy {
            participants_weight: pw,
            imbalance_weight: iw,
            distance_weight: dw,
            age_weight: aw,
            imbalance_quantum: q,
        };
        let ra = RankedCycle { score: &a.0, cycle_key: &a.1 };
        let rb = RankedCycle { score: &b.0, cycle_key: &b.1 };
        let rc = RankedCycle { score: &c.0, cycle_key: &c.1 };
        // Irreflexive (Equal to self)
        prop_assert_eq!(policy.compare(&ra, &ra), Ordering::Equal);
        // Antisymmetric
        prop_assert_eq!(policy.compare(&ra, &rb), policy.compare(&rb, &ra).reverse());
        // Transitive
        if policy.compare(&ra, &rb) != Ordering::Greater && policy.compare(&rb, &rc) != Ordering::Greater {
            prop_assert_ne!(policy.compare(&ra, &rc), Ordering::Greater);
        }
    }

    #[test]
    fn audit_page_always_passes_rerank_output((n, authors, seed, with_promo, page_size) in fairness_corpus_strategy()) {
        let capped_n = n.min(200);
        let list = gen_corpus(capped_n, authors, seed, with_promo);
        let opts = RerankOptions { now: NOW, promotion_enabled: true };
        let mut pos = Some(0usize);
        let mut seen = BTreeSet::new();
        while let Some(p) = pos {
            let res = rerank(&list, PageParams { page_size: Some(page_size), window_position: Some(p) }, opts).unwrap();
            let rep = audit_page(&res.items, FairnessAuditOptions {
                promotion_enabled: Some(true),
                page_size: Some(page_size),
                ..Default::default()
            });
            prop_assert!(rep.ok, "audit violations: {:?}", rep.violations);
            for item in &res.items {
                prop_assert!(seen.insert(item.document_id.clone()));
            }
            pos = res.next_window_position;
        }
        prop_assert_eq!(seen.len(), capped_n);
    }

    #[test]
    fn rerank_windowed_never_duplicates_or_drops_up_to_depth_500((n, authors, seed, with_promo, page_size) in fairness_corpus_strategy()) {
        let list = gen_corpus(n, authors, seed, with_promo);
        let opts = RerankOptions { now: NOW, promotion_enabled: true };
        let mut carry = None;
        let mut seen = BTreeSet::new();
        let mut steps = 0usize;
        loop {
            steps += 1;
            prop_assert!(steps <= 600);
            let res = rerank_windowed(&list, &WindowedPageParams { page_size: Some(page_size), carry }, opts).unwrap();
            let rep = audit_page(&res.items, FairnessAuditOptions {
                promotion_enabled: Some(true),
                page_size: Some(page_size),
                ..Default::default()
            });
            prop_assert!(rep.ok, "windowed audit violations: {:?}", rep.violations);
            for item in &res.items {
                prop_assert!(seen.insert(item.document_id.clone()));
            }
            match res.next_carry {
                None => break,
                Some(c) => carry = Some(c),
            }
        }
        prop_assert_eq!(seen.len(), n.min(500));
    }
}

#[test]
fn ranking_params_schema_and_distance_bucket_between_cells_match_ts() {
    use classrupted_matching::ranking::{
        distance_bucket_between_cells, distance_non_increasing, is_valid_reason_note,
        is_valid_region_cell, validate_ranking_params, validate_scoring_config, weights_sum_to_one,
        DistanceWeights, RankingParams, RankingWeights, DEFAULT_RANKING_PARAMS,
    };

    assert!(weights_sum_to_one(&DEFAULT_RANKING_PARAMS));
    assert!(distance_non_increasing(&DEFAULT_RANKING_PARAMS));
    assert!(validate_ranking_params(&DEFAULT_RANKING_PARAMS).is_ok());
    assert!(validate_scoring_config(&DEFAULT_RANKING_CONFIG).is_ok());

    let bad_cases: Vec<RankingParams> = vec![
        // weights do not sum to 1
        RankingParams {
            weights: RankingWeights {
                text: 0.7,
                recency: 0.25,
                distance: 0.15,
            },
            ..DEFAULT_RANKING_PARAMS
        },
        // weight out of [0.05, 0.9]
        RankingParams {
            weights: RankingWeights {
                text: 0.95,
                recency: 0.03,
                distance: 0.02,
            },
            ..DEFAULT_RANKING_PARAMS
        },
        // promotionBoost > 0.25
        RankingParams {
            promotion_boost: 0.3,
            ..DEFAULT_RANKING_PARAMS
        },
        // half-life 0 or > 90
        RankingParams {
            recency_half_life_days: 0,
            ..DEFAULT_RANKING_PARAMS
        },
        RankingParams {
            recency_half_life_days: 91,
            ..DEFAULT_RANKING_PARAMS
        },
        // non-monotonic distanceWeights
        RankingParams {
            distance_weights: DistanceWeights {
                lt5: 1.0,
                km5_10: 0.5,
                km10_25: 0.65,
                km25_50: 0.4,
                gt50: 0.2,
            },
            ..DEFAULT_RANKING_PARAMS
        },
        // bm25 titleWeight > 10
        RankingParams {
            bm25: classrupted_matching::ranking::Bm25Params {
                title_weight: 11.0,
                body_weight: 1.0,
                k: 3.0,
            },
            ..DEFAULT_RANKING_PARAMS
        },
    ];
    for (idx, p) in bad_cases.iter().enumerate() {
        assert_eq!(
            validate_ranking_params(p).unwrap_err(),
            RankingError::InvalidConfig,
            "bad_case #{idx}"
        );
    }

    // reasonNote boundedString({ max: 280 }) counts code points
    assert!(is_valid_reason_note(""));
    assert!(is_valid_reason_note(&"\u{1F600}".repeat(280)));
    assert!(!is_valid_reason_note(&"\u{1F600}".repeat(281)));

    // distance_bucket_between_cells with RegionPort closure
    assert!(is_valid_region_cell("c2b2"));
    assert!(!is_valid_region_cell(""));
    assert!(!is_valid_region_cell("abcdef"));
    assert!(!is_valid_region_cell("a123")); // 'a', 'i', 'l', 'o' excluded in geohash base32
    assert!(!is_valid_region_cell("NOT A CELL"));

    let region = |a: &str, b: &str| if a == b { 0.0 } else { 12.0 };
    assert_eq!(
        distance_bucket_between_cells(&region, "c2b2", "c2b2").unwrap(),
        DistanceBucket::Lt5
    );
    assert_eq!(
        distance_bucket_between_cells(&region, "c2b2", "c2b3").unwrap(),
        DistanceBucket::Km10To25
    );
    assert_eq!(
        distance_bucket_between_cells(&region, "c2b2", "NOT A CELL").unwrap_err(),
        RankingError::InvalidRegionCell
    );
    let bad_region = |_: &str, _: &str| f64::NAN;
    assert_eq!(
        distance_bucket_between_cells(&bad_region, "c2b2", "c2b3").unwrap_err(),
        RankingError::InvalidDistance
    );
}

#[cfg(feature = "nfc")]
#[test]
fn score_text_relevance_approximate_rank_and_dedup_match_ts_golden_vectors() {
    use classrupted_matching::ranking::{
        deduplicate_ranked_candidates, deduplicate_ranked_candidates_by,
        rank_with_approximate_match, score_text_relevance, ApproximateRankCandidate,
        AvgFieldLengths, TextBm25Config, TextDocument, TextFieldName, TextMatchKind,
    };

    let bm25_cfg = TextBm25Config::from_bm25(DEFAULT_RANKING_CONFIG.params.bm25);
    let ctx = ScoreContext {
        now: NOW,
        has_text: true,
        has_distance: true,
        promotion_enabled: false,
    };

    // NFC vs NFD parity
    let nfc_title = "Caf\u{00E9} v\u{00E9}lo touring";
    let nfd_title = "Cafe\u{0301} ve\u{0301}lo touring";
    let r_nfc = score_text_relevance(
        "cafe\u{0301} ve\u{0301}lo",
        &TextDocument {
            title: nfc_title,
            tags: None,
            description: Some("Great commuter"),
        },
        &bm25_cfg,
    );
    let r_nfd = score_text_relevance(
        "caf\u{00E9} v\u{00E9}lo",
        &TextDocument {
            title: nfd_title,
            tags: None,
            description: Some("Great commuter"),
        },
        &bm25_cfg,
    );
    assert_eq!(r_nfc, r_nfd);
    assert_eq!(r_nfc.bm25, -11.956522);
    assert_eq!(r_nfc.match_field, Some(TextFieldName::Title));
    assert_eq!(r_nfc.coverage, 1.0);
    assert_eq!(r_nfc.matched_terms, vec!["caf\u{00E9}", "v\u{00E9}lo"]);

    // Title > tags > description
    let title_hit = score_text_relevance(
        "camera",
        &TextDocument {
            title: "Vintage camera",
            tags: None,
            description: Some("Nice item"),
        },
        &bm25_cfg,
    );
    let tag_hit = score_text_relevance(
        "camera",
        &TextDocument {
            title: "Vintage gear",
            tags: Some(&["camera"]),
            description: Some("Nice item"),
        },
        &bm25_cfg,
    );
    let body_hit = score_text_relevance(
        "camera",
        &TextDocument {
            title: "Vintage gear",
            tags: None,
            description: Some("Includes a working camera lens"),
        },
        &bm25_cfg,
    );
    assert_eq!(title_hit.bm25, -6.626506);
    assert_eq!(title_hit.match_field, Some(TextFieldName::Title));
    assert_eq!(tag_hit.bm25, -4.647887);
    assert_eq!(tag_hit.match_field, Some(TextFieldName::Tags));
    assert_eq!(body_hit.bm25, -1.486486);
    assert_eq!(body_hit.match_field, Some(TextFieldName::Description));

    // Exact > prefix > approximate
    let exact = score_text_relevance(
        "bicycle",
        &TextDocument {
            title: "Mountain bicycle",
            tags: None,
            description: None,
        },
        &bm25_cfg,
    );
    let prefix = score_text_relevance(
        "bicyc",
        &TextDocument {
            title: "Mountain bicycle",
            tags: None,
            description: None,
        },
        &bm25_cfg,
    );
    let approx = score_text_relevance(
        "bicyle",
        &TextDocument {
            title: "Mountain bicycle",
            tags: None,
            description: Some("21 speed"),
        },
        &bm25_cfg,
    );
    assert_eq!(exact.bm25, -6.626506);
    assert_eq!(prefix.bm25, -5.851064);
    assert_eq!(approx.bm25, -4.459459);
    assert_eq!(approx.approximate_matches.len(), 1);
    assert_eq!(
        approx.approximate_matches[0].kind,
        TextMatchKind::Approximate
    );
    assert_eq!(approx.approximate_matches[0].edit_distance, 1);

    // Stop noise & false-positive suppression
    let noise = score_text_relevance(
        "the and a of",
        &TextDocument {
            title: "The art of the deal",
            tags: None,
            description: None,
        },
        &bm25_cfg,
    );
    assert_eq!(noise.bm25, 0.0);
    assert_eq!(noise.suppressed_noise_tokens, vec!["the", "and", "a", "of"]);
    assert_eq!(
        score_text_relevance(
            "bake",
            &TextDocument {
                title: "Mountain bike",
                tags: None,
                description: None,
            },
            &bm25_cfg,
        )
        .bm25,
        0.0
    );
    assert_eq!(
        score_text_relevance(
            "car",
            &TextDocument {
                title: "Ancient cartographer map",
                tags: None,
                description: None,
            },
            &bm25_cfg,
        )
        .bm25,
        0.0
    );

    // Astral Unicode code-point guards (Deseret U+10428..U+1042D)
    let one_cp = "\u{10428}";
    let sup1 = score_text_relevance(
        one_cp,
        &TextDocument {
            title: one_cp,
            tags: None,
            description: None,
        },
        &bm25_cfg,
    );
    assert_eq!(sup1.bm25, 0.0);
    assert_eq!(sup1.suppressed_noise_tokens, vec![one_cp]);

    let three_a = "\u{10428}\u{10429}\u{1042A}";
    let three_b = "\u{10428}\u{10429}\u{1042B}";
    assert_eq!(
        score_text_relevance(
            three_a,
            &TextDocument {
                title: three_b,
                tags: None,
                description: None,
            },
            &bm25_cfg,
        )
        .bm25,
        0.0
    );

    let five_a = "\u{10428}\u{10429}\u{1042A}\u{1042B}\u{1042C}";
    let five_b = "\u{10428}\u{10429}\u{1042A}\u{1042B}\u{1042D}";
    let astral5 = score_text_relevance(
        five_a,
        &TextDocument {
            title: five_b,
            tags: None,
            description: None,
        },
        &bm25_cfg,
    );
    assert_eq!(astral5.bm25, -5.322581);
    assert_eq!(astral5.approximate_matches.len(), 1);

    // Multi-field + custom config
    let multi = score_text_relevance(
        "electric guitar",
        &TextDocument {
            title: "Electric Guitar Fender",
            tags: Some(&["music", "guitar"]),
            description: Some("Great electric guitar amp"),
        },
        &bm25_cfg,
    );
    assert_eq!(multi.bm25, -19.128613);
    assert_eq!(multi.exact_matches.len(), 5);

    let custom = score_text_relevance(
        "vintage camera",
        &TextDocument {
            title: "Vintage sofa",
            tags: None,
            description: None,
        },
        &TextBm25Config {
            title_weight: 5.0,
            body_weight: 1.0,
            k: 3.0,
            tag_weight: Some(4.0),
            k1: Some(1.5),
            b: Some(0.5),
            avg_field_lengths: Some(AvgFieldLengths {
                title: Some(3.0),
                tags: Some(2.0),
                description: Some(10.0),
            }),
            min_term_coverage: Some(0.5),
        },
    );
    assert_eq!(custom.bm25, -4.166667);
    assert_eq!(custom.coverage, 0.5);

    // Invalid bm25 configs fail closed to bm25 == 0
    for bad in [
        TextBm25Config {
            min_term_coverage: Some(f64::NAN),
            ..bm25_cfg
        },
        TextBm25Config {
            k1: Some(-1.0),
            ..bm25_cfg
        },
        TextBm25Config {
            b: Some(1.1),
            ..bm25_cfg
        },
        TextBm25Config {
            avg_field_lengths: Some(AvgFieldLengths {
                title: Some(0.0),
                tags: None,
                description: None,
            }),
            ..bm25_cfg
        },
    ] {
        assert_eq!(
            score_text_relevance(
                "bicycle",
                &TextDocument {
                    title: "Mountain bicycle",
                    tags: None,
                    description: None,
                },
                &bad,
            )
            .bm25,
            0.0
        );
    }

    // rank_with_approximate_match + deduplicate_ranked_candidates NFC parity
    let cands = vec![
        ApproximateRankCandidate {
            document_id: "doc-a".into(),
            first_seen_at: iso(NOW - 2 * DAY_MS),
            claimed_published_at: None,
            distance_bucket: Some(DistanceBucket::Lt5),
            promoted: None,
            promoted_until: None,
            title: "Mountain bicycle".into(),
            tags: Some(vec!["bike".into()]),
            description: None,
            dedup_key: Some("cafe\u{0301}".into()), // NFD
        },
        ApproximateRankCandidate {
            document_id: "doc-b".into(),
            first_seen_at: iso(NOW - DAY_MS),
            claimed_published_at: None,
            distance_bucket: Some(DistanceBucket::Km5To10),
            promoted: None,
            promoted_until: None,
            title: "Used bicyle frame".into(),
            tags: None,
            description: Some("Steel".into()),
            dedup_key: Some("caf\u{00E9}".into()), // NFC
        },
        ApproximateRankCandidate {
            document_id: "doc-c".into(),
            first_seen_at: iso(NOW - DAY_MS),
            claimed_published_at: None,
            distance_bucket: Some(DistanceBucket::Lt5),
            promoted: None,
            promoted_until: None,
            title: "Kitchen toaster".into(),
            tags: None,
            description: Some("Two slice".into()),
            dedup_key: None,
        },
        ApproximateRankCandidate {
            document_id: "doc-d".into(),
            first_seen_at: iso(NOW - 3 * DAY_MS),
            claimed_published_at: None,
            distance_bucket: Some(DistanceBucket::Km10To25),
            promoted: None,
            promoted_until: None,
            title: "Touring bicycle".into(),
            tags: Some(vec!["bicycle".into()]),
            description: None,
            dedup_key: None,
        },
    ];
    let ranked =
        rank_with_approximate_match("bicycle", &cands, &DEFAULT_RANKING_CONFIG, ctx).unwrap();
    let ranked_summary: Vec<(&str, f64, f64)> = ranked
        .iter()
        .map(|x| (x.document_id.as_str(), x.score, x.text_match.bm25))
        .collect();
    assert_eq!(
        ranked_summary,
        vec![
            ("doc-a", 0.789447, -6.626506),
            ("doc-d", 0.786893, -11.274393),
            ("doc-b", 0.702158, -3.837209),
        ]
    );

    let deduped = deduplicate_ranked_candidates(&ranked);
    let dedup_summary: Vec<(&str, f64, f64)> = deduped
        .iter()
        .map(|x| (x.document_id.as_str(), x.score, x.text_match.bm25))
        .collect();
    assert_eq!(
        dedup_summary,
        vec![
            ("doc-a", 0.789447, -6.626506),
            ("doc-d", 0.786893, -11.274393),
        ]
    );

    // Reversed order produces identical output
    let mut rev_cands = cands.clone();
    rev_cands.reverse();
    let rev_ranked =
        rank_with_approximate_match("bicycle", &rev_cands, &DEFAULT_RANKING_CONFIG, ctx).unwrap();
    assert_eq!(deduplicate_ranked_candidates(&rev_ranked), deduped);

    // Custom key extractor collapses all into one winner
    let single = deduplicate_ranked_candidates_by(&ranked, |_| "same-group");
    assert_eq!(single.len(), 1);
    assert_eq!(single[0].document_id, "doc-a");

    // Validation runs before bm25==0 skip
    let missing_dist = ApproximateRankCandidate {
        document_id: "doc-no-dist".into(),
        first_seen_at: iso(NOW - DAY_MS),
        claimed_published_at: None,
        distance_bucket: None,
        promoted: None,
        promoted_until: None,
        title: "Kitchen toaster".into(),
        tags: None,
        description: None,
        dedup_key: None,
    };
    assert_eq!(
        rank_with_approximate_match("the of", &[missing_dist], &DEFAULT_RANKING_CONFIG, ctx)
            .unwrap_err(),
        RankingError::MissingDistanceBucket
    );

    // has_text == false bypasses text filtering and keeps all valid candidates
    let browse = rank_with_approximate_match(
        "bicycle",
        &cands,
        &DEFAULT_RANKING_CONFIG,
        ScoreContext {
            has_text: false,
            ..ctx
        },
    )
    .unwrap();
    assert_eq!(browse.len(), 4);
    assert!(browse
        .iter()
        .all(|c| c.components.text.is_none() && c.text_match.bm25 == 0.0));
}

#[test]
fn ranking_wire_codecs_and_json_entry_helpers_roundtrip_and_match_ts() {
    use classrupted_codec::{parse_strict, Object, ParseOptions, Value};
    use classrupted_matching::ranking::{
        audit_page_value, fairness_audit_options_from_value, fairness_audit_options_to_value,
        fairness_audit_report_from_value, fairness_audit_report_to_canonical_json,
        fairness_audit_report_to_value, fairness_candidate_from_value, fairness_candidate_to_value,
        page_params_from_value, page_params_to_value, rank_candidate_from_value,
        rank_candidate_to_value, rank_candidates_value, rerank_options_from_value,
        rerank_options_to_value, rerank_result_from_value, rerank_result_to_canonical_json,
        rerank_result_to_value, rerank_value, rerank_windowed_value, score_context_from_value,
        score_context_to_value, score_explanation_from_value, score_explanation_to_value,
        scored_candidate_from_value, scored_candidate_to_value, scoring_config_from_value,
        scoring_config_to_value, windowed_page_params_from_value, windowed_page_params_to_value,
        windowed_rerank_result_from_value, windowed_rerank_result_to_canonical_json,
        windowed_rerank_result_to_value,
    };

    // 1. Relevance wire codecs + rank_candidates_value
    let ctx = ScoreContext {
        now: NOW,
        has_text: true,
        has_distance: true,
        promotion_enabled: true,
    };
    let c1 = RankCandidate {
        promoted: Some(true),
        promoted_until: Some(iso(NOW + DAY_MS)),
        ..rel_cand(
            "doc-1",
            NOW - 14 * DAY_MS,
            Some(-3.0),
            Some(DistanceBucket::Km5To10),
        )
    };
    let c2 = rel_cand(
        "doc-2",
        NOW - 28 * DAY_MS,
        Some(-9.0),
        Some(DistanceBucket::Gt50),
    );

    let c1_val = rank_candidate_to_value(&c1).unwrap();
    assert_eq!(rank_candidate_from_value(&c1_val).unwrap(), c1);
    let cfg_val = scoring_config_to_value(&DEFAULT_RANKING_CONFIG).unwrap();
    assert_eq!(
        scoring_config_from_value(&cfg_val).unwrap(),
        DEFAULT_RANKING_CONFIG
    );
    let ctx_val = score_context_to_value(&ctx).unwrap();
    assert_eq!(score_context_from_value(&ctx_val).unwrap(), ctx);

    let expl = explain_components(&c1, &DEFAULT_RANKING_CONFIG, ctx).unwrap();
    let expl_val = score_explanation_to_value(&expl).unwrap();
    assert_eq!(score_explanation_from_value(&expl_val).unwrap(), expl);

    let ranked = rank_candidates(&[c1.clone(), c2.clone()], &DEFAULT_RANKING_CONFIG, ctx).unwrap();
    let sc0_val = scored_candidate_to_value(&ranked[0]).unwrap();
    assert_eq!(scored_candidate_from_value(&sc0_val).unwrap(), ranked[0]);

    let cands_arr = Value::Array(vec![
        rank_candidate_to_value(&c1).unwrap(),
        rank_candidate_to_value(&c2).unwrap(),
    ]);
    let ranked_val = rank_candidates_value(&cands_arr, Some(&cfg_val), &ctx_val).unwrap();
    let ranked_default_val = rank_candidates_value(&cands_arr, None, &ctx_val).unwrap();
    assert_eq!(ranked_val, ranked_default_val);
    let decoded_ranked: Vec<_> = ranked_val
        .as_array()
        .unwrap()
        .iter()
        .map(|v| scored_candidate_from_value(v).unwrap())
        .collect();
    assert_eq!(decoded_ranked, ranked);

    // Reject unknown field on RankCandidate
    let mut bad_rc = c1_val.as_object().unwrap().clone();
    bad_rc.insert("userId".into(), Value::String("u1".into()));
    assert!(rank_candidate_from_value(&Value::Object(bad_rc)).is_err());

    // 2. Fairness wire codecs + rerank_value + rerank_windowed_value
    let corpus = build_ts_parity_fairness_corpus();
    let small: Vec<FairnessCandidate> = corpus.into_iter().take(25).collect();
    let fc0_val = fairness_candidate_to_value(&small[0]).unwrap();
    assert_eq!(fairness_candidate_from_value(&fc0_val).unwrap(), small[0]);

    let pp = PageParams {
        page_size: Some(10),
        window_position: Some(0),
    };
    let pp_val = page_params_to_value(&pp).unwrap();
    assert_eq!(page_params_from_value(&pp_val).unwrap(), pp);

    let ropts = RerankOptions {
        now: NOW,
        promotion_enabled: true,
    };
    let ropts_val = rerank_options_to_value(&ropts).unwrap();
    assert_eq!(rerank_options_from_value(&ropts_val).unwrap(), ropts);

    let rr = rerank(&small, pp, ropts).unwrap();
    let rr_val = rerank_result_to_value(&rr).unwrap();
    assert_eq!(rerank_result_from_value(&rr_val).unwrap(), rr);
    let rr_json = rerank_result_to_canonical_json(&rr).unwrap();
    let rr_reparsed = parse_strict(&rr_json, &ParseOptions::default()).unwrap();
    assert_eq!(rerank_result_from_value(&rr_reparsed).unwrap(), rr);

    let fc_arr = Value::Array(
        small
            .iter()
            .map(|c| fairness_candidate_to_value(c).unwrap())
            .collect(),
    );
    assert_eq!(rerank_value(&fc_arr, &pp_val, &ropts_val).unwrap(), rr_val);

    let wpp = WindowedPageParams {
        page_size: Some(10),
        carry: None,
    };
    let wpp_val = windowed_page_params_to_value(&wpp).unwrap();
    assert_eq!(windowed_page_params_from_value(&wpp_val).unwrap(), wpp);
    let wrr = rerank_windowed(&small, &wpp, ropts).unwrap();
    let wrr_val = windowed_rerank_result_to_value(&wrr).unwrap();
    assert_eq!(windowed_rerank_result_from_value(&wrr_val).unwrap(), wrr);
    let wrr_json = windowed_rerank_result_to_canonical_json(&wrr).unwrap();
    let wrr_reparsed = parse_strict(&wrr_json, &ParseOptions::default()).unwrap();
    assert_eq!(
        windowed_rerank_result_from_value(&wrr_reparsed).unwrap(),
        wrr
    );
    assert_eq!(
        rerank_windowed_value(&fc_arr, &wpp_val, &ropts_val).unwrap(),
        wrr_val
    );

    // 3. Audit wire codecs + audit_page_value (including malformed JS-style untrusted inputs)
    let aopts = FairnessAuditOptions {
        promotion_enabled: Some(true),
        page_size: Some(10),
        ..Default::default()
    };
    let aopts_val = fairness_audit_options_to_value(&aopts).unwrap();
    assert_eq!(
        fairness_audit_options_from_value(&aopts_val).unwrap(),
        aopts
    );

    let rep = audit_page(&rr.items, aopts);
    let rep_val = fairness_audit_report_to_value(&rep).unwrap();
    assert_eq!(fairness_audit_report_from_value(&rep_val).unwrap(), rep);
    let rep_json = fairness_audit_report_to_canonical_json(&rep).unwrap();
    let rep_reparsed = parse_strict(&rep_json, &ParseOptions::default()).unwrap();
    assert_eq!(
        fairness_audit_report_from_value(&rep_reparsed).unwrap(),
        rep
    );

    let items_val = rr_val.as_object().unwrap().get("items").unwrap();
    assert_eq!(
        audit_page_value(items_val, Some(&aopts_val)).unwrap(),
        rep_val
    );

    // Malformed audit options & non-array items fail closed just like TS auditPage
    let mut bad_opts = Object::new();
    bad_opts.insert("pageSize".into(), Value::Number(0.0));
    bad_opts.insert("promotionEnabled".into(), Value::String("false".into()));
    let bad_rep_val =
        audit_page_value(&Value::Array(vec![]), Some(&Value::Object(bad_opts))).unwrap();
    let bad_rep = fairness_audit_report_from_value(&bad_rep_val).unwrap();
    assert!(!bad_rep.ok);
    assert_eq!(bad_rep.violations.len(), 2);
    assert!(bad_rep
        .violations
        .iter()
        .all(|v| v.code == FairnessAuditViolationCode::InvalidAuditOption));

    let non_array_val = audit_page_value(&Value::Null, None).unwrap();
    let non_array_rep = fairness_audit_report_from_value(&non_array_val).unwrap();
    assert!(!non_array_rep.ok);
    assert_eq!(non_array_rep.violations.len(), 1);
    assert_eq!(
        non_array_rep.violations[0].code,
        FairnessAuditViolationCode::InvalidItem
    );
}
