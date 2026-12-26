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
