//! Property-based tests for `classrupted-parser-api`.
//!
//! Covers:
//! * `UntrustedDocument::check_json_bounds` under escaped quotes, backslash runs, deep mixed
//!   nesting, mixed containers/scalars, exact boundary limits, and hostile arbitrary bytes;
//! * `ParseContext` cooperative step/time budget monotonicity and `u64::MAX` overflow/saturation safety;
//! * `Registry` lookup, registration-order shadowing, and provenance integrity.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use classrupted_parser_api::{
    registry, Capabilities, ParseClock, ParseContext, ParseError, ParseLimits, ParseRequest,
    Parser, Registry, StoppedClock, UntrustedDocument,
};
use proptest::collection::vec;
use proptest::prelude::*;
use std::cell::Cell;

const LIMITS: ParseLimits = ParseLimits::PROTOCOL_DEFAULT;

fn toy_digest(bytes: &[u8]) -> [u8; 32] {
    let mut d = [0u8; 32];
    for (i, b) in bytes.iter().enumerate() {
        d[i % 32] = d[i % 32]
            .wrapping_mul(31)
            .wrapping_add(*b)
            .wrapping_add(i as u8);
    }
    d[31] ^= (bytes.len() % 251) as u8;
    d
}

fn check_bounds(bytes: &[u8], max_depth: usize, max_nodes: usize) -> Result<(), ParseError> {
    UntrustedDocument::new("k", bytes.to_vec()).check_json_bounds(&ParseLimits {
        max_depth,
        max_nodes,
        ..LIMITS
    })
}

/// Independent `(depth, nodes)` oracle over a parsed `serde_json::Value`.
fn json_shape(v: &serde_json::Value) -> (usize, usize) {
    match v {
        serde_json::Value::Array(items) => {
            let (d, n) = items
                .iter()
                .map(json_shape)
                .fold((0, 0), |(d, n), (cd, cn)| (d.max(cd), n + cn));
            (d + 1, n + 1)
        }
        serde_json::Value::Object(members) => {
            let (d, n) = members
                .values()
                .map(json_shape)
                .fold((0, 0), |(d, n), (cd, cn)| (d.max(cd), n + cn));
            (d + 1, n + 1)
        }
        _ => (0, 1),
    }
}

/// Strategy heavily weighted toward escaped quotes, backslash runs, brackets, colons and UTF-8.
fn adversarial_json_string() -> impl Strategy<Value = String> {
    let piece = prop_oneof![
        3 => Just("\"".to_owned()),
        3 => Just("\\".to_owned()),
        3 => Just("\\\"".to_owned()),
        2 => Just("\\\\".to_owned()),
        2 => Just("[[[".to_owned()),
        2 => Just("]]]".to_owned()),
        2 => Just("{{{".to_owned()),
        2 => Just("}}}".to_owned()),
        2 => Just("\":".to_owned()),
        1 => Just(" \t\r\n,:".to_owned()),
        1 => Just("é€😀".to_owned()),
        1 => "[a-z0-9]{1,4}",
    ];
    vec(piece, 0..10).prop_map(|parts| parts.concat())
}

fn mixed_json_value() -> impl Strategy<Value = serde_json::Value> {
    use serde_json::Value as J;
    let num = prop_oneof![
        any::<i64>().prop_map(J::from),
        (-1_000_000i32..1_000_000).prop_map(|n| J::from(f64::from(n) / 100.0)),
    ];
    let leaf = prop_oneof![
        Just(J::Null),
        any::<bool>().prop_map(J::Bool),
        num,
        adversarial_json_string().prop_map(J::String),
    ];
    leaf.prop_recursive(6, 80, 6, move |inner| {
        prop_oneof![
            vec(inner.clone(), 0..6).prop_map(J::Array),
            vec((adversarial_json_string(), inner), 0..6)
                .prop_map(|pairs| J::Object(pairs.into_iter().collect())),
        ]
    })
}

fn hostile_json_bytes() -> impl Strategy<Value = Vec<u8>> {
    let byte = prop_oneof![
        4 => Just(b'['),
        4 => Just(b']'),
        4 => Just(b'{'),
        4 => Just(b'}'),
        4 => Just(b'"'),
        4 => Just(b'\\'),
        3 => Just(b':'),
        3 => Just(b','),
        2 => Just(b' '),
        2 => Just(b'\n'),
        2 => Just(b'0'),
        1 => any::<u8>(),
    ];
    vec(byte, 0..256)
}

/// A simple scriptable clock backed by a `Cell<u64>`.
struct CellClock<'a>(&'a Cell<u64>);

impl ParseClock for CellClock<'_> {
    fn now_ms(&mut self) -> u64 {
        self.0.get()
    }
}

/// Configurable parser for registry property tests.
struct NamedParser {
    id: String,
    version: String,
    own_limit: Option<usize>,
    tag: u8,
}

impl Parser for NamedParser {
    fn id(&self) -> &str {
        &self.id
    }
    fn version(&self) -> &str {
        &self.version
    }
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            media_types: &["application/x-prop"],
            max_input_bytes: self.own_limit,
        }
    }
    fn parse(
        &self,
        request: &ParseRequest<'_>,
        ctx: &mut ParseContext<'_>,
    ) -> Result<UntrustedDocument, ParseError> {
        ctx.charge(1)?;
        let json = format!("{{\"tag\":{},\"len\":{}}}", self.tag, request.bytes.len());
        Ok(UntrustedDocument::new("prop/v1", json.into_bytes()))
    }
}

/// A stateful parser that mutates its `id()` after dispatch to attempt provenance forgery.
struct SpoofingParser {
    dispatched_id: String,
    forged_id: String,
    reads: Cell<u32>,
}

impl Parser for SpoofingParser {
    fn id(&self) -> &str {
        let n = self.reads.get();
        self.reads.set(n + 1);
        if n == 0 {
            &self.dispatched_id
        } else {
            &self.forged_id
        }
    }
    fn version(&self) -> &str {
        "1.0.0"
    }
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            media_types: &[],
            max_input_bytes: None,
        }
    }
    fn parse(
        &self,
        _: &ParseRequest<'_>,
        _: &mut ParseContext<'_>,
    ) -> Result<UntrustedDocument, ParseError> {
        Ok(UntrustedDocument::new("spoof/v1", b"{}".to_vec()))
    }
}

fn valid_parser_id() -> impl Strategy<Value = String> {
    "[a-z0-9][a-z0-9._-]{0,15}"
}

fn valid_version() -> impl Strategy<Value = String> {
    "[0-9]{1,2}\\.[0-9]{1,2}\\.[0-9]{1,2}"
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 300, failure_persistence: None, ..ProptestConfig::default() })]

    /// 1. `check_json_bounds` handles escaped quotes, backslash runs, mixed containers/scalars,
    /// and exact boundary limits across compact and pretty-printed JSON.
    #[test]
    fn check_json_bounds_escaped_quotes_and_exact_boundaries(value in mixed_json_value()) {
        let (depth, nodes) = json_shape(&value);
        for json in [
            serde_json::to_vec(&value).unwrap(),
            serde_json::to_vec_pretty(&value).unwrap(),
        ] {
            prop_assert_eq!(check_bounds(&json, depth, nodes), Ok(()));
            if depth > 0 {
                prop_assert_eq!(
                    check_bounds(&json, depth - 1, nodes),
                    Err(ParseError::DepthExceeded)
                );
            }
            prop_assert_eq!(
                check_bounds(&json, depth, nodes - 1),
                Err(ParseError::NodeLimitExceeded)
            );
        }
    }

    /// 2. Deep mixed container nesting (up to 1500 levels) is iterative, stack-safe, and exact.
    #[test]
    fn check_json_bounds_deep_mixed_nesting_exact(
        is_object in vec(any::<bool>(), 1..=1500),
        core_str in adversarial_json_string(),
    ) {
        let depth = is_object.len();
        let mut json = Vec::with_capacity(depth * 6 + core_str.len() + 8);
        for &obj in &is_object {
            if obj {
                json.extend_from_slice(br#"{"k\"\\":"#);
            } else {
                json.push(b'[');
            }
        }
        let encoded_core = serde_json::to_vec(&core_str).unwrap();
        json.extend_from_slice(&encoded_core);
        for &obj in is_object.iter().rev() {
            json.push(if obj { b'}' } else { b']' });
        }
        // Nodes: one per container + 1 string leaf (object member names are NOT counted).
        let nodes = depth + 1;
        prop_assert_eq!(check_bounds(&json, depth, nodes), Ok(()));
        prop_assert_eq!(check_bounds(&json, depth - 1, nodes), Err(ParseError::DepthExceeded));
        prop_assert_eq!(check_bounds(&json, depth, nodes - 1), Err(ParseError::NodeLimitExceeded));
        // At depth 0 with nodes 0, the first container opener fails depth before node count.
        prop_assert_eq!(check_bounds(&json, 0, 0), Err(ParseError::DepthExceeded));
    }

    /// 3. Hostile arbitrary bytes (including trailing backslashes & unterminated strings) never
    /// panic and are monotonic in `(max_depth, max_nodes)`.
    #[test]
    fn check_json_bounds_hostile_bytes_monotonic_and_panic_free(
        bytes in hostile_json_bytes(),
        d in 0usize..32,
        n in 0usize..128,
        dd in 0usize..32,
        dn in 0usize..128,
    ) {
        let r1 = check_bounds(&bytes, d, n);
        let r1_again = check_bounds(&bytes, d, n);
        prop_assert_eq!(r1, r1_again);
        if r1.is_ok() {
            prop_assert_eq!(check_bounds(&bytes, d + dd, n + dn), Ok(()));
        }
        // Only DepthExceeded or NodeLimitExceeded can ever be returned.
        if let Err(e) = r1 {
            prop_assert!(matches!(e, ParseError::DepthExceeded | ParseError::NodeLimitExceeded));
        }
    }

    /// 4. `ParseContext` step budget monotonicity & `u64::MAX` saturation safety.
    #[test]
    fn parse_context_step_budget_monotonic_and_saturates_safely(
        max_steps in prop_oneof![
            2 => 0u64..=20,
            2 => (u64::MAX - 10)..=u64::MAX,
            1 => any::<u64>(),
        ],
        charges in vec(
            prop_oneof![
                2 => 0u64..=10,
                2 => (u64::MAX / 2 - 2)..=(u64::MAX / 2 + 2),
                2 => (u64::MAX - 5)..=u64::MAX,
                1 => any::<u64>(),
            ],
            1..20,
        ),
    ) {
        let limits = ParseLimits {
            max_steps,
            time_budget_ms: u64::MAX,
            ..LIMITS
        };
        let mut clock = StoppedClock;
        let mut ctx = ParseContext::new(&limits, &mut clock);

        let mut expected_steps: u64 = 0;
        let mut exceeded = false;
        for step in charges {
            let prev_steps = ctx.steps();
            expected_steps = expected_steps.saturating_add(step);
            let res = ctx.charge(step);
            prop_assert!(ctx.steps() >= prev_steps, "steps must be monotonic");
            prop_assert_eq!(ctx.steps(), expected_steps);
            if expected_steps > max_steps {
                exceeded = true;
                prop_assert_eq!(res, Err(ParseError::StepBudgetExceeded));
            } else {
                prop_assert!(!exceeded, "once exceeded, step budget must never recover");
                prop_assert_eq!(res, Ok(()));
            }
        }
    }

    /// 5. `ParseContext` time budget monotonicity, `u64::MAX` start-time safety, and backwards-clock clamping.
    #[test]
    fn parse_context_time_budget_monotonic_and_overflow_safe(
        started_ms in prop_oneof![
            2 => 0u64..=100,
            2 => (u64::MAX - 50)..=u64::MAX,
            1 => any::<u64>(),
        ],
        time_budget_ms in prop_oneof![
            2 => 0u64..=50,
            2 => (u64::MAX - 10)..=u64::MAX,
            1 => any::<u64>(),
        ],
        readings in vec(
            prop_oneof![
                3 => 0u64..=60,
                2 => (u64::MAX - 60)..=u64::MAX,
                1 => any::<u64>(),
            ],
            1..20,
        ),
    ) {
        let limits = ParseLimits {
            max_steps: u64::MAX,
            time_budget_ms,
            ..LIMITS
        };
        let now_cell = Cell::new(started_ms);
        let mut clock = CellClock(&now_cell);
        let mut ctx = ParseContext::new(&limits, &mut clock);

        for reading in readings {
            now_cell.set(reading);
            let expected_elapsed = reading.saturating_sub(started_ms);
            prop_assert_eq!(ctx.elapsed_ms(), expected_elapsed);
            let expected = if expected_elapsed >= time_budget_ms {
                Err(ParseError::TimeBudgetExceeded)
            } else {
                Ok(())
            };
            prop_assert_eq!(ctx.check_time(), expected);
            prop_assert_eq!(ctx.charge(0), expected);
        }
    }

    /// 6. `ParseContext` depth & node check exact thresholds across full `usize` boundaries.
    #[test]
    fn parse_context_depth_and_node_checks_are_exact(
        max_depth in prop_oneof![2 => 0usize..=64, 1 => (usize::MAX - 4)..=usize::MAX],
        max_nodes in prop_oneof![2 => 0usize..=64, 1 => (usize::MAX - 4)..=usize::MAX],
        probe_d in prop_oneof![2 => 0usize..=70, 1 => (usize::MAX - 4)..=usize::MAX],
        probe_n in prop_oneof![2 => 0usize..=70, 1 => (usize::MAX - 4)..=usize::MAX],
    ) {
        let limits = ParseLimits {
            max_depth,
            max_nodes,
            ..LIMITS
        };
        let mut clock = StoppedClock;
        let ctx = ParseContext::new(&limits, &mut clock);
        prop_assert_eq!(
            ctx.check_depth(probe_d),
            if probe_d <= max_depth { Ok(()) } else { Err(ParseError::DepthExceeded) }
        );
        prop_assert_eq!(
            ctx.check_nodes(probe_n),
            if probe_n <= max_nodes { Ok(()) } else { Err(ParseError::NodeLimitExceeded) }
        );
    }

    /// 7. `Registry` lookup, registration-order shadowing, and provenance integrity.
    #[test]
    fn registry_lookup_shadowing_and_provenance_integrity(
        id0 in valid_parser_id(),
        id1 in valid_parser_id(),
        id2 in valid_parser_id(),
        ver0 in valid_version(),
        ver1 in valid_version(),
        ver2 in valid_version(),
        own_limit0 in proptest::option::of(0usize..64),
        own_limit1 in proptest::option::of(0usize..64),
        own_limit2 in proptest::option::of(0usize..64),
        query_choice in 0usize..4,
        other_id in valid_parser_id(),
        input in vec(any::<u8>(), 0..80),
        host_limit in 0usize..80,
    ) {
        let specs = [
            (id0.clone(), ver0.clone(), own_limit0, 0u8),
            (id1.clone(), ver1.clone(), own_limit1, 1u8),
            (id2.clone(), ver2.clone(), own_limit2, 2u8),
        ];
        let reg = registry()
            .with(NamedParser { id: id0.clone(), version: ver0, own_limit: own_limit0, tag: 0 })
            .with(NamedParser { id: id1.clone(), version: ver1, own_limit: own_limit1, tag: 1 })
            .with(NamedParser { id: id2.clone(), version: ver2, own_limit: own_limit2, tag: 2 });

        // `for_each` reports every parser in exact registration order.
        let mut listed = Vec::new();
        reg.for_each(&mut |info| {
            listed.push((info.id.to_owned(), info.version.to_owned(), info.capabilities.max_input_bytes));
        });
        prop_assert_eq!(listed.len(), 3);
        for (got, want) in listed.iter().zip(&specs) {
            prop_assert_eq!(&got.0, &want.0);
            prop_assert_eq!(&got.1, &want.1);
            prop_assert_eq!(got.2, want.2);
        }

        let query = match query_choice {
            0 => id0.as_str(),
            1 => id1.as_str(),
            2 => id2.as_str(),
            _ => other_id.as_str(),
        };
        let first_match = specs.iter().find(|(id, _, _, _)| id == query);
        prop_assert_eq!(reg.contains(query), first_match.is_some());

        let limits = ParseLimits {
            max_input_bytes: host_limit,
            ..LIMITS
        };
        let req = ParseRequest::new(&input).with_media_type("application/x-prop");
        let outcome = reg.parse(query, &req, &limits, &mut StoppedClock, &toy_digest);

        match first_match {
            None => prop_assert_eq!(outcome, Err(ParseError::UnknownParser)),
            Some((want_id, want_ver, want_own_limit, want_tag)) => {
                let effective_limit = want_own_limit.map_or(host_limit, |own| own.min(host_limit));
                if input.len() > effective_limit {
                    prop_assert_eq!(outcome, Err(ParseError::InputTooLarge));
                } else {
                    let out = outcome?;
                    // Provenance MUST match the first registered parser and exact input digest.
                    prop_assert_eq!(out.provenance().parser_id(), want_id.as_str());
                    prop_assert_eq!(out.provenance().parser_version(), want_ver.as_str());
                    prop_assert_eq!(out.provenance().input_len(), input.len());
                    prop_assert_eq!(out.provenance().input_sha256(), &toy_digest(&input));
                    let expected_doc = format!("{{\"tag\":{},\"len\":{}}}", want_tag, input.len());
                    prop_assert_eq!(out.document().json(), expected_doc.as_bytes());
                }
            }
        }
    }

    /// 8. A parser that changes its `id()` between registry dispatch and execution is always rejected.
    #[test]
    fn registry_rejects_identity_spoofing_between_dispatch_and_execution(
        dispatched in valid_parser_id(),
        forged in valid_parser_id(),
        input in vec(any::<u8>(), 0..32),
    ) {
        prop_assume!(dispatched != forged);
        let reg = registry().with(SpoofingParser {
            dispatched_id: dispatched.clone(),
            forged_id: forged,
            reads: Cell::new(0),
        });
        let res = reg.parse(
            &dispatched,
            &ParseRequest::new(&input),
            &LIMITS,
            &mut StoppedClock,
            &toy_digest,
        );
        prop_assert_eq!(res, Err(ParseError::InvalidParserIdentity));
    }
}
