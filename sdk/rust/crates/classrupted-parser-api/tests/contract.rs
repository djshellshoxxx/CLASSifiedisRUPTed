//! Contract tests for `classrupted-parser-api`: the executor enforces limits, provenance is created
//! by the host, errors map onto the common catalogue, the registry is static and deterministic.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use classrupted_parser_api::{
    registry, run_parser, Capabilities, ParseClock, ParseContext, ParseError, ParseLimits,
    ParseRequest, Parser, Registry, StoppedClock, SyntheticParser, UntrustedDocument,
    SYNTHETIC_MEDIA_TYPE,
};
use classrupted_types::ErrorCode;
use proptest::prelude::*;
use std::cell::{Cell, RefCell};
use std::collections::HashSet;

/// Not a hash: a deterministic stand-in so that this crate's tests need no crypto dependency.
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

const LIMITS: ParseLimits = ParseLimits::PROTOCOL_DEFAULT;

/// A parser whose behaviour is a closure, for misbehaviour tests.
struct Scripted<F> {
    id: &'static str,
    version: &'static str,
    media: &'static [&'static str],
    own_limit: Option<usize>,
    body: F,
}

impl<F> Scripted<F> {
    fn new(body: F) -> Self {
        Self {
            id: "scripted",
            version: "1",
            media: &["application/x-scripted"],
            own_limit: None,
            body,
        }
    }
}

impl<F> Parser for Scripted<F>
where
    F: Fn(&ParseRequest<'_>, &mut ParseContext<'_>) -> Result<UntrustedDocument, ParseError>,
{
    fn id(&self) -> &str {
        self.id
    }
    fn version(&self) -> &str {
        self.version
    }
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            media_types: self.media,
            max_input_bytes: self.own_limit,
        }
    }
    fn parse(
        &self,
        request: &ParseRequest<'_>,
        ctx: &mut ParseContext<'_>,
    ) -> Result<UntrustedDocument, ParseError> {
        (self.body)(request, ctx)
    }
}

fn ok_doc() -> Result<UntrustedDocument, ParseError> {
    Ok(UntrustedDocument::new("scripted/v1", b"{}".to_vec()))
}

// ------------------------------------------------------------------------------------------------
// Errors
// ------------------------------------------------------------------------------------------------

#[test]
fn every_error_maps_to_a_common_catalogue_code() {
    let expected = [
        (
            ParseError::InputTooLarge,
            "PAYLOAD_TOO_LARGE",
            "input_too_large",
        ),
        (
            ParseError::OutputTooLarge,
            "PAYLOAD_TOO_LARGE",
            "output_too_large",
        ),
        (
            ParseError::DepthExceeded,
            "PAYLOAD_TOO_LARGE",
            "depth_exceeded",
        ),
        (
            ParseError::NodeLimitExceeded,
            "PAYLOAD_TOO_LARGE",
            "node_limit_exceeded",
        ),
        (
            ParseError::StepBudgetExceeded,
            "PAYLOAD_TOO_LARGE",
            "step_budget_exceeded",
        ),
        (
            ParseError::TimeBudgetExceeded,
            "PAYLOAD_TOO_LARGE",
            "time_budget_exceeded",
        ),
        (
            ParseError::MemoryBudgetExceeded,
            "PAYLOAD_TOO_LARGE",
            "memory_budget_exceeded",
        ),
        (
            ParseError::StageLimitExceeded,
            "PAYLOAD_TOO_LARGE",
            "stage_limit_exceeded",
        ),
        (
            ParseError::UnsupportedMediaType,
            "VALIDATION_FAILED",
            "unsupported_media_type",
        ),
        (
            ParseError::InvalidInput,
            "VALIDATION_FAILED",
            "invalid_input",
        ),
        (
            ParseError::IncompleteInput,
            "VALIDATION_FAILED",
            "incomplete_input",
        ),
        (
            ParseError::AmbiguousInput,
            "VALIDATION_FAILED",
            "ambiguous_input",
        ),
        (
            ParseError::InvalidConfig,
            "VALIDATION_FAILED",
            "invalid_config",
        ),
        (ParseError::InvalidOutput, "INTERNAL", "invalid_output"),
        (
            ParseError::InvalidParserIdentity,
            "INTERNAL",
            "invalid_parser_identity",
        ),
        (ParseError::UnknownParser, "NOT_FOUND", "unknown_parser"),
        (ParseError::Internal, "INTERNAL", "internal"),
    ];
    assert_eq!(expected.len(), ParseError::ALL.len());
    for ((error, code, reason), listed) in expected.iter().zip(ParseError::ALL) {
        assert_eq!(*error, *listed, "ParseError::ALL order");
        assert_eq!(error.error_code().as_str(), *code, "{error:?}");
        assert_eq!(error.reason(), *reason);
        assert!(
            ErrorCode::ALL.contains(&error.error_code()),
            "{error:?} maps outside the catalogue"
        );
        assert_eq!(
            error.to_string(),
            format!("parse failed: {reason} ({code})")
        );
    }
    let reasons: HashSet<&str> = ParseError::ALL.iter().map(|e| e.reason()).collect();
    assert_eq!(reasons.len(), ParseError::ALL.len(), "reasons are unique");
}

// ------------------------------------------------------------------------------------------------
// Executor
// ------------------------------------------------------------------------------------------------

#[test]
fn provenance_is_created_by_the_host_from_the_exact_input() {
    let calls = RefCell::new(Vec::<Vec<u8>>::new());
    let digest = |bytes: &[u8]| {
        calls.borrow_mut().push(bytes.to_vec());
        toy_digest(bytes)
    };
    let input = b"line one\nline two\n";
    let request = ParseRequest::new(input).with_media_type(SYNTHETIC_MEDIA_TYPE);
    let outcome = run_parser(
        &SyntheticParser::new(),
        &request,
        &LIMITS,
        &mut StoppedClock,
        &digest,
    )
    .unwrap();
    assert_eq!(
        &*calls.borrow(),
        &[
            input.to_vec(),
            Vec::new(),
            br#"{"bytes":18,"lines":2}"#.to_vec(),
        ],
        "digest called for input, config, and validated output"
    );
    let provenance = outcome.provenance();
    assert_eq!(provenance.parser_id(), "synthetic");
    assert_eq!(provenance.parser_version(), "1.0.0");
    assert_eq!(provenance.input_len(), input.len());
    assert_eq!(provenance.input_sha256(), &toy_digest(input));
    assert_eq!(provenance.config_len(), 0);
    assert_eq!(provenance.config_sha256(), &toy_digest(b""));
    assert_eq!(provenance.output_len(), br#"{"bytes":18,"lines":2}"#.len());
    assert_eq!(
        provenance.output_sha256(),
        &toy_digest(br#"{"bytes":18,"lines":2}"#)
    );
    assert_eq!(provenance.steps_charged(), input.len() as u64);
    assert_eq!(provenance.media_type(), Some(SYNTHETIC_MEDIA_TYPE));
    assert_eq!(outcome.document().kind(), "synthetic/v1");
    assert_eq!(outcome.document().json(), br#"{"bytes":18,"lines":2}"#);
    let (document, provenance) = outcome.clone().into_parts();
    assert_eq!(document.into_parts().0, "synthetic/v1");
    assert_eq!(provenance.input_len(), input.len());
}

#[test]
fn the_digest_is_computed_even_if_the_parser_fails_only_after_the_input_checks() {
    let called = Cell::new(0u32);
    let digest = |b: &[u8]| {
        called.set(called.get() + 1);
        toy_digest(b)
    };
    // Rejected before the digest: unsupported media type and oversize input.
    let request = ParseRequest::new(b"abc").with_media_type("text/plain");
    assert_eq!(
        run_parser(
            &SyntheticParser::new(),
            &request,
            &LIMITS,
            &mut StoppedClock,
            &digest
        )
        .unwrap_err(),
        ParseError::UnsupportedMediaType
    );
    let small = ParseLimits {
        max_input_bytes: 2,
        ..LIMITS
    };
    assert_eq!(
        run_parser(
            &SyntheticParser::new(),
            &ParseRequest::new(b"abc"),
            &small,
            &mut StoppedClock,
            &digest
        )
        .unwrap_err(),
        ParseError::InputTooLarge
    );
    assert_eq!(called.get(), 0);
    // A parse failure happens after input and config digests (no output digest).
    let _ = run_parser(
        &SyntheticParser::new(),
        &ParseRequest::new(b"!bad"),
        &LIMITS,
        &mut StoppedClock,
        &digest,
    );
    assert_eq!(called.get(), 2);
}

#[test]
fn input_limit_is_the_minimum_of_host_and_parser() {
    let mut parser = Scripted::new(|_: &ParseRequest<'_>, _: &mut ParseContext<'_>| ok_doc());
    parser.own_limit = Some(4);
    let run = |bytes: &[u8], limits: &ParseLimits| {
        run_parser(
            &parser,
            &ParseRequest::new(bytes),
            limits,
            &mut StoppedClock,
            &toy_digest,
        )
    };
    assert!(run(b"abcd", &LIMITS).is_ok());
    assert_eq!(
        run(b"abcde", &LIMITS).unwrap_err(),
        ParseError::InputTooLarge
    );
    let host_smaller = ParseLimits {
        max_input_bytes: 2,
        ..LIMITS
    };
    assert_eq!(
        run(b"abc", &host_smaller).unwrap_err(),
        ParseError::InputTooLarge
    );
    assert!(run(b"ab", &host_smaller).is_ok());
}

#[test]
fn media_type_must_be_listed_but_may_be_omitted() {
    let parser = Scripted::new(|_: &ParseRequest<'_>, _: &mut ParseContext<'_>| ok_doc());
    let run = |request: &ParseRequest<'_>| {
        run_parser(&parser, request, &LIMITS, &mut StoppedClock, &toy_digest)
    };
    assert!(run(&ParseRequest::new(b"x")).is_ok());
    assert!(run(&ParseRequest::new(b"x").with_media_type("application/x-scripted")).is_ok());
    assert_eq!(
        run(&ParseRequest::new(b"x").with_media_type("application/x-other")).unwrap_err(),
        ParseError::UnsupportedMediaType
    );
}

#[test]
fn output_checks_are_enforced_by_the_host() {
    let run = |doc: Result<UntrustedDocument, ParseError>, limits: &ParseLimits| {
        let parser =
            Scripted::new(move |_: &ParseRequest<'_>, _: &mut ParseContext<'_>| doc.clone());
        run_parser(
            &parser,
            &ParseRequest::new(b"x"),
            limits,
            &mut StoppedClock,
            &toy_digest,
        )
    };
    // size
    let small = ParseLimits {
        max_output_bytes: 2,
        ..LIMITS
    };
    assert!(run(Ok(UntrustedDocument::new("k", b"{}".to_vec())), &small).is_ok());
    assert_eq!(
        run(Ok(UntrustedDocument::new("k", b"{ }".to_vec())), &small).unwrap_err(),
        ParseError::OutputTooLarge
    );
    // kind label
    for bad in ["", "has space", "ünï", "a:b", &"k".repeat(65)] {
        assert_eq!(
            run(Ok(UntrustedDocument::new(bad, b"{}".to_vec())), &LIMITS).unwrap_err(),
            ParseError::InvalidOutput,
            "{bad:?}"
        );
    }
    for good in ["k", "a.b/c-d_e", &"k".repeat(64)] {
        assert!(
            run(Ok(UntrustedDocument::new(good, b"{}".to_vec())), &LIMITS).is_ok(),
            "{good:?}"
        );
    }
    // UTF-8
    assert_eq!(
        run(
            Ok(UntrustedDocument::new("k", vec![b'"', 0xFF, b'"'])),
            &LIMITS
        )
        .unwrap_err(),
        ParseError::InvalidOutput
    );
    // a parser error passes through unchanged
    assert_eq!(
        run(Err(ParseError::Internal), &LIMITS).unwrap_err(),
        ParseError::Internal
    );
}

#[test]
fn parser_identity_is_checked() {
    let check = |id: &'static str, version: &'static str| {
        let mut parser = Scripted::new(|_: &ParseRequest<'_>, _: &mut ParseContext<'_>| ok_doc());
        parser.id = id;
        parser.version = version;
        run_parser(
            &parser,
            &ParseRequest::new(b"x"),
            &LIMITS,
            &mut StoppedClock,
            &toy_digest,
        )
        .map(|_| ())
    };
    assert!(check("a", "1").is_ok());
    assert!(check("0.x_y-z", "1.0.0-rc.1+build").is_ok());
    for bad_id in [
        "",
        "Upper",
        "-lead",
        ".lead",
        "has space",
        "ünï",
        &"a".repeat(65),
    ] {
        assert_eq!(
            check(Box::leak(bad_id.to_string().into_boxed_str()), "1").unwrap_err(),
            ParseError::InvalidParserIdentity,
            "{bad_id:?}"
        );
    }
    for bad_version in ["", "has space", "ünï", &"1".repeat(65)] {
        assert_eq!(
            check("a", Box::leak(bad_version.to_string().into_boxed_str())).unwrap_err(),
            ParseError::InvalidParserIdentity,
            "{bad_version:?}"
        );
    }
}

#[test]
fn step_budget_is_a_hard_bound() {
    let limits = ParseLimits {
        max_steps: 10,
        ..LIMITS
    };
    let run = |len: usize| {
        let input = vec![b'a'; len];
        run_parser(
            &SyntheticParser::new(),
            &ParseRequest::new(&input),
            &limits,
            &mut StoppedClock,
            &toy_digest,
        )
        .map(|o| o.provenance().input_len())
    };
    assert_eq!(run(10), Ok(10));
    assert_eq!(run(11).unwrap_err(), ParseError::StepBudgetExceeded);
    // charging saturates instead of overflowing
    let parser = Scripted::new(|_: &ParseRequest<'_>, ctx: &mut ParseContext<'_>| {
        ctx.charge(u64::MAX)?;
        ctx.charge(u64::MAX)?;
        ok_doc()
    });
    let at_max = ParseLimits {
        max_steps: u64::MAX,
        ..LIMITS
    };
    assert!(run_parser(
        &parser,
        &ParseRequest::new(b"x"),
        &at_max,
        &mut StoppedClock,
        &toy_digest
    )
    .is_ok());
}

/// A clock that advances `step` ms per reading.
struct Ticking {
    now: u64,
    step: u64,
}

impl ParseClock for Ticking {
    fn now_ms(&mut self) -> u64 {
        self.now += self.step;
        self.now
    }
}

#[test]
fn time_budget_uses_only_the_injected_clock() {
    let parser = Scripted::new(|_: &ParseRequest<'_>, ctx: &mut ParseContext<'_>| {
        for _ in 0..1_000 {
            ctx.charge(1)?;
        }
        ok_doc()
    });
    let limits = ParseLimits {
        time_budget_ms: 50,
        ..LIMITS
    };
    // Never advancing: completes.
    assert!(run_parser(
        &parser,
        &ParseRequest::new(b"x"),
        &limits,
        &mut StoppedClock,
        &toy_digest
    )
    .is_ok());
    // Advancing 1 ms per reading: stops once 50 ms have elapsed, with no result.
    let mut clock = Ticking { now: 0, step: 1 };
    assert_eq!(
        run_parser(
            &parser,
            &ParseRequest::new(b"x"),
            &limits,
            &mut clock,
            &toy_digest
        )
        .unwrap_err(),
        ParseError::TimeBudgetExceeded
    );
    // Zero budget is exhausted at the first check.
    let zero = ParseLimits {
        time_budget_ms: 0,
        ..LIMITS
    };
    assert_eq!(
        run_parser(
            &parser,
            &ParseRequest::new(b"x"),
            &zero,
            &mut StoppedClock,
            &toy_digest
        )
        .unwrap_err(),
        ParseError::TimeBudgetExceeded
    );
    // A clock that goes backwards never makes time negative.
    let mut backwards = {
        let mut t = 1_000u64;
        move || {
            t = t.saturating_sub(10);
            t
        }
    };
    assert!(run_parser(
        &parser,
        &ParseRequest::new(b"x"),
        &limits,
        &mut backwards,
        &toy_digest
    )
    .is_ok());
}

#[test]
fn a_parser_that_overruns_without_charging_still_yields_no_result() {
    // Never charges, so only the host's final check can catch the overrun.
    let parser = Scripted::new(|_: &ParseRequest<'_>, _: &mut ParseContext<'_>| ok_doc());
    let limits = ParseLimits {
        time_budget_ms: 5,
        ..LIMITS
    };
    let mut clock = Ticking { now: 0, step: 10 };
    assert_eq!(
        run_parser(
            &parser,
            &ParseRequest::new(b"x"),
            &limits,
            &mut clock,
            &toy_digest
        )
        .unwrap_err(),
        ParseError::TimeBudgetExceeded
    );
}

#[test]
fn depth_and_node_checks_report_their_own_errors() {
    let parser = Scripted::new(|r: &ParseRequest<'_>, ctx: &mut ParseContext<'_>| {
        ctx.check_depth(r.bytes.len())?;
        ctx.check_nodes(r.bytes.len() * 100)?;
        ok_doc()
    });
    let limits = ParseLimits {
        max_depth: 3,
        max_nodes: 300,
        ..LIMITS
    };
    let run = |n: usize| {
        run_parser(
            &parser,
            &ParseRequest::new(&vec![0u8; n]),
            &limits,
            &mut StoppedClock,
            &toy_digest,
        )
        .map(|_| ())
    };
    assert!(run(3).is_ok());
    assert_eq!(run(4).unwrap_err(), ParseError::DepthExceeded);
    let tight = ParseLimits {
        max_depth: 99,
        max_nodes: 300,
        ..LIMITS
    };
    let nodes = |n: usize| {
        run_parser(
            &parser,
            &ParseRequest::new(&vec![0u8; n]),
            &tight,
            &mut StoppedClock,
            &toy_digest,
        )
        .map(|_| ())
    };
    assert!(nodes(3).is_ok());
    assert_eq!(nodes(4).unwrap_err(), ParseError::NodeLimitExceeded);
}

#[test]
fn trait_is_object_safe_for_hosts_that_choose_dynamic_dispatch() {
    let boxed: Vec<Box<dyn Parser>> = vec![
        Box::new(SyntheticParser::new()),
        Box::new(SyntheticParser::with_padding(3)),
    ];
    let lengths: Vec<usize> = boxed
        .iter()
        .map(|p| {
            run_parser(
                p.as_ref(),
                &ParseRequest::new(b"abc"),
                &LIMITS,
                &mut StoppedClock,
                &toy_digest,
            )
            .unwrap()
            .document()
            .json()
            .len()
        })
        .collect();
    assert_eq!(lengths[1], lengths[0] + r#","pad":"xxx""#.len());
}

// ------------------------------------------------------------------------------------------------
// Synthetic parser
// ------------------------------------------------------------------------------------------------

#[test]
fn synthetic_parser_is_deterministic_and_counts_lines() {
    let run = |bytes: &[u8]| {
        run_parser(
            &SyntheticParser::new(),
            &ParseRequest::new(bytes),
            &LIMITS,
            &mut StoppedClock,
            &toy_digest,
        )
        .map(|o| String::from_utf8(o.document().json().to_vec()).unwrap())
    };
    assert_eq!(run(b"a").unwrap(), r#"{"bytes":1,"lines":1}"#);
    assert_eq!(run(b"a\n").unwrap(), r#"{"bytes":2,"lines":1}"#);
    assert_eq!(run(b"a\nb").unwrap(), r#"{"bytes":3,"lines":2}"#);
    assert_eq!(run(b"\n\n\n").unwrap(), r#"{"bytes":3,"lines":3}"#);
    assert_eq!(run(b"").unwrap_err(), ParseError::InvalidInput);
    assert_eq!(run(b"!x").unwrap_err(), ParseError::InvalidInput);
    assert_eq!(run(b"x!").unwrap(), r#"{"bytes":2,"lines":1}"#);
    assert_eq!(run(b"abc").unwrap(), run(b"abc").unwrap());
    let with_config = run_parser(
        &SyntheticParser::new(),
        &ParseRequest::new(b"a").with_config(b"{}"),
        &LIMITS,
        &mut StoppedClock,
        &toy_digest,
    );
    assert_eq!(with_config.unwrap_err(), ParseError::InvalidConfig);
}

#[test]
fn padding_exercises_the_output_limit() {
    let limits = ParseLimits {
        max_output_bytes: 64,
        ..LIMITS
    };
    let run = |padding: usize| {
        run_parser(
            &SyntheticParser::with_padding(padding),
            &ParseRequest::new(b"a"),
            &limits,
            &mut StoppedClock,
            &toy_digest,
        )
        .map(|_| ())
    };
    assert!(run(0).is_ok());
    assert!(run(10).is_ok());
    assert_eq!(run(100).unwrap_err(), ParseError::OutputTooLarge);
}

// ------------------------------------------------------------------------------------------------
// Registry
// ------------------------------------------------------------------------------------------------

#[test]
fn registry_dispatches_by_id_and_reports_in_registration_order() {
    let mut first = Scripted::new(|_: &ParseRequest<'_>, _: &mut ParseContext<'_>| {
        Ok(UntrustedDocument::new("first/v1", b"1".to_vec()))
    });
    first.id = "dup";
    first.version = "1";
    let mut second = Scripted::new(|_: &ParseRequest<'_>, _: &mut ParseContext<'_>| {
        Ok(UntrustedDocument::new("second/v1", b"2".to_vec()))
    });
    second.id = "dup";
    second.version = "2";
    let parsers = registry()
        .with(SyntheticParser::new())
        .with(first)
        .with(second);

    assert!(parsers.contains("synthetic"));
    assert!(parsers.contains("dup"));
    assert!(!parsers.contains("other"));

    let mut seen = Vec::new();
    parsers.for_each(&mut |info| {
        seen.push((
            info.id.to_string(),
            info.version.to_string(),
            info.capabilities.media_types.len(),
        ))
    });
    assert_eq!(
        seen,
        [
            ("synthetic".to_string(), "1.0.0".to_string(), 1),
            ("dup".to_string(), "1".to_string(), 1),
            ("dup".to_string(), "2".to_string(), 1)
        ]
    );

    // The first registered parser with an id wins.
    let outcome = parsers
        .parse(
            "dup",
            &ParseRequest::new(b"x"),
            &LIMITS,
            &mut StoppedClock,
            &toy_digest,
        )
        .unwrap();
    assert_eq!(outcome.document().kind(), "first/v1");
    assert_eq!(outcome.provenance().parser_version(), "1");

    assert_eq!(
        parsers
            .parse(
                "missing",
                &ParseRequest::new(b"x"),
                &LIMITS,
                &mut StoppedClock,
                &toy_digest
            )
            .unwrap_err(),
        ParseError::UnknownParser
    );
    assert_eq!(
        registry()
            .parse(
                "synthetic",
                &ParseRequest::new(b"x"),
                &LIMITS,
                &mut StoppedClock,
                &toy_digest
            )
            .unwrap_err(),
        ParseError::UnknownParser
    );
    let mut none = 0;
    registry().for_each(&mut |_| none += 1);
    assert_eq!(none, 0);
}

// ------------------------------------------------------------------------------------------------
// Properties
// ------------------------------------------------------------------------------------------------

proptest! {
    #![proptest_config(ProptestConfig { cases: 400, failure_persistence: None, ..ProptestConfig::default() })]

    /// Any bytes, any limits: no panic, deterministic, and every `Ok` respects the limits.
    #[test]
    fn arbitrary_input_never_panics_and_results_respect_the_limits(
        bytes in proptest::collection::vec(any::<u8>(), 0..300),
        config in proptest::collection::vec(any::<u8>(), 0..3),
        media in proptest::option::of(prop_oneof![Just(SYNTHETIC_MEDIA_TYPE), Just("text/plain"), Just("")]),
        max_input in 0usize..400,
        max_output in 0usize..120,
        max_steps in 0u64..400,
        time_budget in 0u64..4,
        padding in 0usize..150,
        tick in 0u64..3,
    ) {
        let limits = ParseLimits { max_input_bytes: max_input, max_output_bytes: max_output, max_steps, time_budget_ms: time_budget, ..LIMITS };
        let mut request = ParseRequest::new(&bytes).with_config(&config);
        if let Some(m) = media {
            request = request.with_media_type(m);
        }
        let parsers = registry().with(SyntheticParser::with_padding(padding));
        let run = || parsers.parse("synthetic", &request, &limits, &mut Ticking { now: 0, step: tick }, &toy_digest);
        let first = run();
        prop_assert_eq!(&first, &run());
        if let Ok(outcome) = &first {
            prop_assert!(outcome.document().json().len() <= max_output);
            prop_assert!(bytes.len() <= max_input);
            prop_assert!(bytes.len() as u64 <= max_steps);
            prop_assert_eq!(outcome.provenance().input_sha256(), &toy_digest(&bytes));
            prop_assert_eq!(outcome.provenance().input_len(), bytes.len());
        }
    }
}

// ------------------------------------------------------------------------------------------------
// Hardening: identity is read once, output bounds are enforced by the host
// ------------------------------------------------------------------------------------------------

/// A stateful parser that answers differently on every call (F2): the first read is a valid identity,
/// later reads are not. The executor must validate and publish the SAME single read.
struct Chameleon {
    id_reads: Cell<u32>,
    version_reads: Cell<u32>,
}

impl Chameleon {
    fn new() -> Self {
        Self {
            id_reads: Cell::new(0),
            version_reads: Cell::new(0),
        }
    }
}

impl Parser for Chameleon {
    fn id(&self) -> &str {
        let n = self.id_reads.get();
        self.id_reads.set(n + 1);
        if n == 0 {
            "first.read"
        } else {
            "trusted.forged"
        }
    }
    fn version(&self) -> &str {
        let n = self.version_reads.get();
        self.version_reads.set(n + 1);
        if n == 0 {
            "1.0.0"
        } else {
            "9.9.9-forged"
        }
    }
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            media_types: &[],
            max_input_bytes: None,
        }
    }
    fn parse(
        &self,
        _request: &ParseRequest<'_>,
        _ctx: &mut ParseContext<'_>,
    ) -> Result<UntrustedDocument, ParseError> {
        ok_doc()
    }
}

#[test]
fn a_stateful_parser_cannot_forge_provenance() {
    let parser = Chameleon::new();
    let outcome = run_parser(
        &parser,
        &ParseRequest::new(b"x"),
        &LIMITS,
        &mut StoppedClock,
        &toy_digest,
    )
    .unwrap();
    // exactly the values that were validated, not a later read
    assert_eq!(outcome.provenance().parser_id(), "first.read");
    assert_eq!(outcome.provenance().parser_version(), "1.0.0");
    assert_eq!(parser.id_reads.get(), 1, "id() is read once");
    assert_eq!(parser.version_reads.get(), 1, "version() is read once");
}

/// A parser that is valid on the first read and malformed afterwards is judged on its first read;
/// the reverse (invalid first) is rejected even though later reads would be valid.
#[test]
fn identity_validation_uses_the_single_read() {
    struct Flip(Cell<u32>);
    impl Parser for Flip {
        fn id(&self) -> &str {
            let n = self.0.get();
            self.0.set(n + 1);
            if n == 0 {
                "Not Valid"
            } else {
                "valid.id"
            }
        }
        fn version(&self) -> &str {
            "1"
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
            ok_doc()
        }
    }
    assert_eq!(
        run_parser(
            &Flip(Cell::new(0)),
            &ParseRequest::new(b"x"),
            &LIMITS,
            &mut StoppedClock,
            &toy_digest
        )
        .unwrap_err(),
        ParseError::InvalidParserIdentity
    );
}

/// Through the registry the id used for dispatch must be the id that ends up in the provenance.
#[test]
fn registry_dispatch_id_must_equal_the_executed_identity() {
    struct Dispatch(Cell<u32>);
    impl Parser for Dispatch {
        fn id(&self) -> &str {
            let n = self.0.get();
            self.0.set(n + 1);
            if n == 0 {
                "wanted.id"
            } else {
                "forged.id"
            }
        }
        fn version(&self) -> &str {
            "1"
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
            ok_doc()
        }
    }
    let r = registry().with(Dispatch(Cell::new(0)));
    let out = r.parse(
        "wanted.id",
        &ParseRequest::new(b"x"),
        &LIMITS,
        &mut StoppedClock,
        &toy_digest,
    );
    assert_eq!(out.unwrap_err(), ParseError::InvalidParserIdentity);
    // a well-behaved parser is unaffected
    let r = registry().with(SyntheticParser::new());
    assert!(r
        .parse(
            "synthetic",
            &ParseRequest::new(b"x"),
            &LIMITS,
            &mut StoppedClock,
            &toy_digest
        )
        .is_ok());
}

fn bounds(json: &[u8], max_depth: usize, max_nodes: usize) -> Result<(), ParseError> {
    UntrustedDocument::new("k", json.to_vec()).check_json_bounds(&ParseLimits {
        max_depth,
        max_nodes,
        ..LIMITS
    })
}

#[test]
fn json_bounds_depth_is_exact_and_non_recursive() {
    assert_eq!(bounds(b"[[[1]]]", 3, 99), Ok(()));
    assert_eq!(bounds(b"[[[[1]]]]", 3, 99), Err(ParseError::DepthExceeded));
    assert_eq!(bounds(b"{\"a\":{\"b\":[]}}", 3, 99), Ok(()));
    assert_eq!(
        bounds(b"{\"a\":{\"b\":[[]]}}", 3, 99),
        Err(ParseError::DepthExceeded)
    );
    // depth is the number of open containers, not the total count
    assert_eq!(bounds(b"[[],[],[],[],[]]", 2, 99), Ok(()));
    // a scalar document has depth 0; any container exceeds a zero bound
    assert_eq!(bounds(b"7", 0, 99), Ok(()));
    assert_eq!(bounds(b"[]", 0, 99), Err(ParseError::DepthExceeded));
    // the PoC: 100 000 levels fit in the default output size (200 000 bytes) and must not overflow the
    // stack or the allocator
    let mut deep = vec![b'['; 100_000];
    deep.extend(vec![b']'; 100_000]);
    assert_eq!(
        bounds(&deep, 32, 99_999_999),
        Err(ParseError::DepthExceeded)
    );
    assert_eq!(bounds(&deep, 100_000, 99_999_999), Ok(()));
    assert_eq!(
        bounds(&deep, 99_999, 99_999_999),
        Err(ParseError::DepthExceeded)
    );
    // closing brackets never go below zero
    assert_eq!(bounds(b"]]]][[", 2, 99), Ok(()));
}

#[test]
fn json_bounds_nodes_count_values_not_member_names() {
    // `[1,2]` is three values: the array and two numbers
    assert_eq!(bounds(b"[1,2]", 9, 3), Ok(()));
    assert_eq!(bounds(b"[1,2]", 9, 2), Err(ParseError::NodeLimitExceeded));
    // `{"a":1}` is two values: the object and the number; the member name is not a value
    assert_eq!(bounds(b"{\"a\":1}", 9, 2), Ok(()));
    assert_eq!(
        bounds(b"{\"a\":1}", 9, 1),
        Err(ParseError::NodeLimitExceeded)
    );
    // whitespace around the colon does not turn the name into a value
    assert_eq!(bounds(b"{ \"a\" \n:\t\"b\" }", 9, 2), Ok(()));
    // literals and strings are one node each
    assert_eq!(bounds(b"[true,false,null,-1.5e3,\"s\"]", 9, 6), Ok(()));
    assert_eq!(
        bounds(b"[true,false,null,-1.5e3,\"s\"]", 9, 5),
        Err(ParseError::NodeLimitExceeded)
    );
    // many nodes: 70 000 zeros are 140 000 bytes, under the 262 144 output bound, over the 65 536 default
    let mut many = vec![b'['];
    for i in 0..70_000 {
        if i > 0 {
            many.push(b',');
        }
        many.push(b'0');
    }
    many.push(b']');
    assert!(many.len() < LIMITS.max_output_bytes);
    assert_eq!(
        UntrustedDocument::new("k", many.clone()).check_json_bounds(&LIMITS),
        Err(ParseError::NodeLimitExceeded)
    );
    assert_eq!(bounds(&many, 9, 70_001), Ok(()));
    assert_eq!(bounds(&many, 9, 70_000), Err(ParseError::NodeLimitExceeded));
    // a depth violation is reported before the node count at the same opening bracket
    assert_eq!(bounds(b"[[", 1, 1), Err(ParseError::DepthExceeded));
}

#[test]
fn json_bounds_ignore_brackets_inside_strings_and_honour_escapes() {
    // brackets inside strings are text
    assert_eq!(bounds(b"[\"[[[[[[[[\"]", 1, 2), Ok(()));
    assert_eq!(bounds(b"{\"}}}}\":\"]]]]\"}", 1, 2), Ok(()));
    // an escaped quote does not end the string: `["\"[[[[` is an array and one (unterminated) string
    assert_eq!(bounds(b"[\"\\\"[[[[", 1, 2), Ok(()));
    // `["a\"[[[b"]`
    assert_eq!(bounds(b"[\"a\\\"[[[b\"]", 1, 2), Ok(()));
    // an escaped backslash does end it: in `["\\"[[` the quote after the two backslashes is real and the
    // two brackets after it are structure (three open containers in all)
    assert_eq!(bounds(b"[\"\\\\\"[[", 2, 9), Err(ParseError::DepthExceeded));
    assert_eq!(
        bounds(b"[\"\\\\\\\\\"[[", 2, 9),
        Err(ParseError::DepthExceeded)
    );
    assert_eq!(bounds(b"[\"\\\\\\\"[[\"]", 1, 2), Ok(()));
    // an unterminated string runs to the end and counts once
    assert_eq!(bounds(b"[\"[[[", 1, 2), Ok(()));
    // multi-byte UTF-8 never confuses the scan
    assert_eq!(bounds("[\"[é€😀]\"]".as_bytes(), 1, 2), Ok(()));
    // a string that merely looks like a member name followed by a colon inside another string
    assert_eq!(bounds(b"[\"a\\\":\"]", 1, 2), Ok(()));
}

#[test]
fn json_bounds_accept_empty_and_whitespace_documents() {
    // this is a bound check, not a validator: strict validation is the host's job
    // (`classrupted_codec::parse_strict_bytes`)
    for doc in [&b""[..], b" ", b"\n\t\r ", b",,,::"] {
        assert_eq!(bounds(doc, 0, 0), Ok(()), "{doc:?}");
    }
    assert_eq!(bounds(b"0", 0, 1), Ok(()));
    assert_eq!(bounds(b"0", 0, 0), Err(ParseError::NodeLimitExceeded));
}

#[test]
fn the_executor_enforces_depth_and_node_limits_on_the_returned_document() {
    // a parser that ignores its context entirely (no charge, no check_depth, no check_nodes)
    let deep = Scripted::new(|_: &ParseRequest<'_>, _: &mut ParseContext<'_>| {
        let mut s = vec![b'['; 100_000];
        s.extend(vec![b']'; 100_000]);
        Ok(UntrustedDocument::new("deep/v1", s))
    });
    assert_eq!(
        run_parser(
            &deep,
            &ParseRequest::new(b"x"),
            &ParseLimits {
                max_depth: 32,
                ..LIMITS
            },
            &mut StoppedClock,
            &toy_digest
        )
        .unwrap_err(),
        ParseError::DepthExceeded
    );
    let wide = Scripted::new(|_: &ParseRequest<'_>, _: &mut ParseContext<'_>| {
        Ok(UntrustedDocument::new(
            "wide/v1",
            b"[1,2,3,4,5,6,7,8,9,10]".to_vec(),
        ))
    });
    let out = |max_nodes: usize| {
        run_parser(
            &wide,
            &ParseRequest::new(b"x"),
            &ParseLimits {
                max_nodes,
                ..LIMITS
            },
            &mut StoppedClock,
            &toy_digest,
        )
        .map(|_| ())
    };
    assert_eq!(out(11), Ok(()));
    assert_eq!(out(10), Err(ParseError::NodeLimitExceeded));
    // both errors map onto the common catalogue
    assert_eq!(
        ParseError::DepthExceeded.error_code().as_str(),
        "PAYLOAD_TOO_LARGE"
    );
    assert_eq!(
        ParseError::NodeLimitExceeded.error_code().as_str(),
        "PAYLOAD_TOO_LARGE"
    );
}

/// The output-size check precedes the structural scan, and the scan precedes the final time check.
#[test]
fn bound_checks_run_after_the_size_check_and_before_the_time_check() {
    let deep_and_big = Scripted::new(|_: &ParseRequest<'_>, _: &mut ParseContext<'_>| {
        Ok(UntrustedDocument::new("k", vec![b'['; 40]))
    });
    let limits = ParseLimits {
        max_output_bytes: 8,
        max_depth: 1,
        ..LIMITS
    };
    assert_eq!(
        run_parser(
            &deep_and_big,
            &ParseRequest::new(b"x"),
            &limits,
            &mut StoppedClock,
            &toy_digest
        )
        .unwrap_err(),
        ParseError::OutputTooLarge
    );
    let deep = Scripted::new(|_: &ParseRequest<'_>, _: &mut ParseContext<'_>| {
        Ok(UntrustedDocument::new("k", vec![b'['; 4]))
    });
    let limits = ParseLimits {
        max_depth: 1,
        time_budget_ms: 5,
        ..LIMITS
    };
    let mut clock = Ticking { now: 0, step: 10 };
    assert_eq!(
        run_parser(
            &deep,
            &ParseRequest::new(b"x"),
            &limits,
            &mut clock,
            &toy_digest
        )
        .unwrap_err(),
        ParseError::DepthExceeded
    );
}

#[test]
fn oversized_non_utf8_output_fails_with_output_too_large_before_utf8_scan() {
    // AUD-08: max_output_bytes must be checked before scanning document.json() for UTF-8.
    let bad = Scripted::new(|_: &ParseRequest<'_>, _: &mut ParseContext<'_>| {
        Ok(UntrustedDocument::new("k", vec![0xff; 64]))
    });
    let limits = ParseLimits {
        max_output_bytes: 16,
        ..LIMITS
    };
    assert_eq!(
        run_parser(
            &bad,
            &ParseRequest::new(b"x"),
            &limits,
            &mut StoppedClock,
            &toy_digest
        )
        .unwrap_err(),
        ParseError::OutputTooLarge
    );
}

/// Every wire code a parse error can map to exists in the protocol's error catalogue
/// (`protocol/schemas/error-codes.json`) with the HTTP status and retryability the types crate reports.
#[test]
fn parse_error_codes_exist_in_the_error_catalogue() {
    let catalogue: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../../protocol/schemas/error-codes.json"
    ))
    .unwrap();
    let common = catalogue["common"].as_array().unwrap();
    for error in ParseError::ALL {
        let code = error.error_code();
        let entry = common
            .iter()
            .find(|e| e["code"] == code.as_str())
            .unwrap_or_else(|| {
                panic!("{error:?} maps to {code}, which is not in error-codes.json `common`")
            });
        assert_eq!(
            entry["httpStatus"].as_u64().unwrap(),
            u64::from(code.http_status()),
            "{error:?} -> {code}"
        );
        assert_eq!(
            entry["retryable"].as_bool().unwrap(),
            code.retryable(),
            "{code}"
        );
    }
}

// ------------------------------------------------------------------------------------------------
// The bound scan agrees with the real shape of arbitrary valid JSON
// ------------------------------------------------------------------------------------------------

/// `(depth, values)` of a JSON value as `check_json_bounds` defines them.
fn shape(v: &serde_json::Value) -> (usize, usize) {
    match v {
        serde_json::Value::Array(items) => {
            let (d, n) = items
                .iter()
                .map(shape)
                .fold((0, 0), |(d, n), (cd, cn)| (d.max(cd), n + cn));
            (d + 1, n + 1)
        }
        serde_json::Value::Object(members) => {
            let (d, n) = members
                .values()
                .map(shape)
                .fold((0, 0), |(d, n), (cd, cn)| (d.max(cd), n + cn));
            (d + 1, n + 1)
        }
        _ => (0, 1),
    }
}

fn json_values() -> impl Strategy<Value = serde_json::Value> {
    use serde_json::Value as J;
    let text = prop_oneof![
        any::<String>(),
        "[\\[\\]{}\",:\\\\ a-z]{0,12}".prop_map(String::from),
    ];
    let leaf = prop_oneof![
        Just(J::Null),
        any::<bool>().prop_map(J::Bool),
        any::<i32>().prop_map(J::from),
        text.clone().prop_map(J::String),
    ];
    leaf.prop_recursive(6, 64, 6, move |inner| {
        prop_oneof![
            proptest::collection::vec(inner.clone(), 0..6).prop_map(J::Array),
            proptest::collection::vec((text.clone(), inner), 0..6)
                .prop_map(|members| J::Object(members.into_iter().collect())),
        ]
    })
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 300, failure_persistence: None, ..ProptestConfig::default() })]

    #[test]
    fn bound_scan_matches_the_shape_of_valid_json(value in json_values()) {
        let (depth, nodes) = shape(&value);
        for json in [
            serde_json::to_vec(&value).unwrap(),
            serde_json::to_vec_pretty(&value).unwrap(),
        ] {
            prop_assert_eq!(bounds(&json, depth, nodes), Ok(()));
            if depth > 0 {
                prop_assert_eq!(bounds(&json, depth - 1, nodes), Err(ParseError::DepthExceeded));
            }
            prop_assert_eq!(bounds(&json, depth, nodes - 1), Err(ParseError::NodeLimitExceeded));
        }
    }
}

// ------------------------------------------------------------------------------------------------
// Bug fixes: single-pass registry dispatch, synthetic node count, alphanumeric kind labels
// ------------------------------------------------------------------------------------------------

#[test]
fn bug1_registry_single_pass_dispatch_and_non_tail_flipping_parser() {
    use classrupted_parser_api::StaticRegistry;

    struct CountingParser<'a> {
        id: &'static str,
        reads: &'a Cell<u32>,
    }
    impl Parser for CountingParser<'_> {
        fn id(&self) -> &str {
            self.reads.set(self.reads.get() + 1);
            self.id
        }
        fn version(&self) -> &str {
            "1.0.0"
        }
        fn capabilities(&self) -> Capabilities {
            Capabilities {
                media_types: &["application/x-count"],
                max_input_bytes: None,
            }
        }
        fn parse(
            &self,
            _: &ParseRequest<'_>,
            _: &mut ParseContext<'_>,
        ) -> Result<UntrustedDocument, ParseError> {
            ok_doc()
        }
    }

    // Non-matching parsers in a 4-deep chain MUST have id() read exactly ONCE (O(N), not O(N^2)).
    let c1 = Cell::new(0);
    let c2 = Cell::new(0);
    let c3 = Cell::new(0);
    let c4 = Cell::new(0);
    let r = registry()
        .with(CountingParser {
            id: "one",
            reads: &c1,
        })
        .with(CountingParser {
            id: "two",
            reads: &c2,
        })
        .with(CountingParser {
            id: "three",
            reads: &c3,
        })
        .with(CountingParser {
            id: "four",
            reads: &c4,
        });
    assert_eq!(r.len(), 4);
    assert!(!r.is_empty());
    assert!(registry().is_empty());
    assert_eq!(registry().len(), 0);
    assert_eq!(
        r.parse(
            "missing",
            &ParseRequest::new(b"x"),
            &LIMITS,
            &mut StoppedClock,
            &toy_digest
        )
        .unwrap_err(),
        ParseError::UnknownParser
    );
    assert_eq!(c1.get(), 1);
    assert_eq!(c2.get(), 1);
    assert_eq!(c3.get(), 1);
    assert_eq!(c4.get(), 1);

    // Non-tail stateful parser flipping id() yields InvalidParserIdentity, never UnknownParser.
    struct NonTailFlip(Cell<u32>);
    impl Parser for NonTailFlip {
        fn id(&self) -> &str {
            let n = self.0.get();
            self.0.set(n + 1);
            if n == 0 {
                "flip.head"
            } else {
                "tail.id"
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
            ok_doc()
        }
    }
    let mut tail = Scripted::new(|_: &ParseRequest<'_>, _: &mut ParseContext<'_>| ok_doc());
    tail.id = "tail.id";
    let reg_flip = registry().with(NonTailFlip(Cell::new(0))).with(tail);
    assert_eq!(
        reg_flip
            .parse(
                "flip.head",
                &ParseRequest::new(b"x"),
                &LIMITS,
                &mut StoppedClock,
                &toy_digest
            )
            .unwrap_err(),
        ParseError::InvalidParserIdentity
    );

    // get() and find_by_media_type()
    let info = r.get("two").unwrap();
    assert_eq!(info.id, "two");
    assert_eq!(info.version, "1.0.0");
    assert!(r.get("missing").is_none());
    assert_eq!(
        r.find_by_media_type("Application/X-Count; charset=utf-8")
            .unwrap()
            .id,
        "one"
    );
    assert!(r.find_by_media_type("invalid").is_none());
    assert!(r.find_by_media_type("text/plain").is_none());

    // StaticRegistry slice-backed dispatch.
    let syn = SyntheticParser::new();
    let slice: &[&dyn Parser] = &[&syn];
    let static_reg = StaticRegistry::new(slice);
    assert_eq!(static_reg.len(), 1);
    assert!(!static_reg.is_empty());
    assert!(static_reg.contains("synthetic"));
    assert_eq!(static_reg.get("synthetic").unwrap().version, "1.0.0");
    assert_eq!(
        static_reg
            .find_by_media_type("APPLICATION/X-CLASSRUPTED-SYNTHETIC; v=1")
            .unwrap()
            .id,
        "synthetic"
    );
    let out = static_reg
        .parse(
            "synthetic",
            &ParseRequest::new(b"hi").with_media_type("Application/X-Classrupted-Synthetic"),
            &LIMITS,
            &mut StoppedClock,
            &toy_digest,
        )
        .unwrap();
    assert_eq!(out.provenance().parser_id(), "synthetic");
}

#[test]
fn bug2_synthetic_parser_node_self_check_accounts_for_padding() {
    let limits_3 = LIMITS.with_max_nodes(3);
    let limits_4 = LIMITS.with_max_nodes(4);
    let req = ParseRequest::new(b"hi");
    let mut clock = StoppedClock;

    let mut ctx_unpadded = ParseContext::new(&limits_3, &mut clock);
    assert!(SyntheticParser::new()
        .parse(&req, &mut ctx_unpadded)
        .is_ok());

    let mut ctx_padded_3 = ParseContext::new(&limits_3, &mut clock);
    assert_eq!(
        SyntheticParser::with_padding(5)
            .parse(&req, &mut ctx_padded_3)
            .unwrap_err(),
        ParseError::NodeLimitExceeded
    );

    let mut ctx_padded_4 = ParseContext::new(&limits_4, &mut clock);
    assert!(SyntheticParser::with_padding(5)
        .parse(&req, &mut ctx_padded_4)
        .is_ok());
}

#[test]
fn bug3_kind_label_requires_ascii_alphanumeric() {
    for bad in ["---", "///", "...", "___", "./-_"] {
        let parser = Scripted::new(move |_: &ParseRequest<'_>, _: &mut ParseContext<'_>| {
            Ok(UntrustedDocument::new(bad, b"{}".to_vec()))
        });
        assert_eq!(
            run_parser(
                &parser,
                &ParseRequest::new(b"x"),
                &LIMITS,
                &mut StoppedClock,
                &toy_digest
            )
            .unwrap_err(),
            ParseError::InvalidOutput,
            "should reject {bad:?}"
        );
    }
    for good in ["synthetic/v1", "a.b_c/1-2", "0", "---a---"] {
        let parser = Scripted::new(move |_: &ParseRequest<'_>, _: &mut ParseContext<'_>| {
            Ok(UntrustedDocument::new(good, b"{}".to_vec()))
        });
        assert!(
            run_parser(
                &parser,
                &ParseRequest::new(b"x"),
                &LIMITS,
                &mut StoppedClock,
                &toy_digest
            )
            .is_ok(),
            "should accept {good:?}"
        );
    }
}

#[test]
fn parse_context_memory_and_remaining_budgets_and_media_type_essence() {
    use classrupted_parser_api::{
        normalize_media_type_essence, MediaType, MemoryBudget, DEFAULT_MAX_MEMORY_BYTES,
    };

    assert_eq!(
        MemoryBudget::PROTOCOL_DEFAULT.max_bytes(),
        DEFAULT_MAX_MEMORY_BYTES
    );
    let custom_budget = MemoryBudget::new(1024).with_max_bytes(512);
    assert_eq!(custom_budget.max_bytes(), 512);

    let limits = LIMITS
        .with_max_steps(10)
        .with_max_output_bytes(64)
        .with_time_budget_ms(100);
    let mut clock = Ticking { now: 0, step: 5 };
    let mut ctx = ParseContext::with_memory_limit(&limits, &mut clock, 128);
    assert_eq!(ctx.remaining_steps(), 10);
    assert_eq!(ctx.memory_bytes(), 0);
    assert_eq!(ctx.remaining_memory_bytes(), 128);
    assert!(ctx.check_output_bytes(64).is_ok());
    assert_eq!(
        ctx.check_output_bytes(65).unwrap_err(),
        ParseError::OutputTooLarge
    );
    ctx.charge(4).unwrap();
    assert_eq!(ctx.remaining_steps(), 6);
    assert!(ctx.remaining_time_ms() < 100);
    ctx.charge_memory(100).unwrap();
    assert_eq!(ctx.memory_bytes(), 100);
    assert_eq!(ctx.remaining_memory_bytes(), 28);
    assert_eq!(
        ctx.charge_memory(29).unwrap_err(),
        ParseError::MemoryBudgetExceeded
    );

    assert_eq!(
        normalize_media_type_essence("Text/CSV; charset=utf-8").as_deref(),
        Some("text/csv")
    );
    assert_eq!(
        normalize_media_type_essence("  Application/JSON \t; boundary=x").as_deref(),
        Some("application/json")
    );
    for bad in [
        "",
        "text",
        "text/a/b",
        "text/",
        "/csv",
        "text/csv\r\n",
        "text /csv",
    ] {
        assert_eq!(normalize_media_type_essence(bad), None, "{bad:?}");
    }
    let mt = MediaType::parse("TEXT/CSV; charset=UTF-8").unwrap();
    assert_eq!(mt.essence(), "text/csv");
    assert!(mt.matches("text/csv; header=present"));
    assert!(!mt.matches("text/plain"));
}

#[test]
fn contracts_primitives_are_deterministic_and_exact() {
    use classrupted_parser_api::{
        deduplicate_canonical_order, deduplicate_indices, select_top_k, sort_candidates,
        AmbiguityDisposition, AmbiguityPolicy, AttributeValue, ClassificationCandidate,
        DuplicateDetector, DuplicateKey, FieldSpan, NormalizedQuantity, NormalizedRecordContract,
        StructuredAttribute,
    };
    use core::cmp::Ordering;

    // FieldSpan
    let span = FieldSpan::new(10, 5);
    assert_eq!(span.end(), Some(15));
    assert!(!span.is_empty());
    assert!(span.check_bounds(15).is_ok());
    assert_eq!(span.check_bounds(14), Err(ParseError::InvalidOutput));
    assert_eq!(
        FieldSpan::new(usize::MAX, 1).check_bounds(usize::MAX),
        Err(ParseError::InvalidOutput)
    );

    // NormalizedQuantity (no f64!)
    let q1 = NormalizedQuantity::new(12500, 3, "kg").unwrap();
    let q2 = NormalizedQuantity::new(125, 1, "kg").unwrap();
    assert_eq!(q1, q2);
    assert_eq!(q1.mantissa(), 125);
    assert_eq!(q1.scale(), 1);
    assert_eq!(q1.to_decimal_string(), "12.5");
    assert_eq!(
        NormalizedQuantity::new(0, 5, "kg")
            .unwrap()
            .to_decimal_string(),
        "0"
    );
    assert_eq!(
        NormalizedQuantity::new(-5, 3, "m")
            .unwrap()
            .to_decimal_string(),
        "-0.005"
    );
    assert_eq!(
        NormalizedQuantity::new(1, 0, "kg")
            .unwrap()
            .compare_same_unit(&NormalizedQuantity::new(1, 0, "g").unwrap()),
        Err(ParseError::InvalidInput)
    );
    assert_eq!(
        q1.compare_same_unit(&NormalizedQuantity::new(13, 0, "kg").unwrap()),
        Ok(Ordering::Less)
    );
    let grams = q1.rescale_by_power10(3, "g").unwrap();
    assert_eq!(grams.to_decimal_string(), "12500");
    assert_eq!(grams.unit(), "g");
    let km = NormalizedQuantity::new(500, 0, "m")
        .unwrap()
        .rescale_by_power10(-3, "km")
        .unwrap();
    assert_eq!(km.to_decimal_string(), "0.5");
    assert_eq!(
        NormalizedQuantity::new(1, 0, "KG"),
        Err(ParseError::InvalidInput)
    );
    assert_eq!(
        NormalizedQuantity::new(i128::MAX, 0, "g")
            .unwrap()
            .rescale_by_power10(1, "mg"),
        Err(ParseError::InvalidInput)
    );

    // ClassificationCandidate + AmbiguityPolicy
    let mut cands = vec![
        ClassificationCandidate::new("beta", 7500).unwrap(),
        ClassificationCandidate::new("alpha", 7500).unwrap(),
        ClassificationCandidate::new("gamma", 2000).unwrap(),
    ];
    sort_candidates(&mut cands);
    assert_eq!(cands[0].label(), "alpha");
    assert_eq!(cands[1].label(), "beta");
    assert!(ClassificationCandidate::new("bad", 10_001).is_err());

    let strict_policy = AmbiguityPolicy::new(5000, 100);
    assert_eq!(
        select_top_k(&cands, 2, &strict_policy),
        Err(ParseError::AmbiguousInput)
    );
    let tie_break_policy = AmbiguityPolicy::new(5000, 0);
    let top2 = select_top_k(&cands, 2, &tie_break_policy).unwrap();
    assert_eq!(top2.len(), 2);
    assert_eq!(top2[0].label(), "alpha");
    assert_eq!(
        select_top_k(&[], 1, &tie_break_policy),
        Err(ParseError::IncompleteInput)
    );
    assert_eq!(
        AmbiguityDisposition::Ambiguous { candidate_count: 2 }.to_parse_error(),
        Some(ParseError::AmbiguousInput)
    );
    assert_eq!(
        AmbiguityDisposition::Incomplete {
            missing_field_count: 1
        }
        .to_parse_error(),
        Some(ParseError::IncompleteInput)
    );

    // Deduplication
    let k1 = DuplicateKey::from_canonical_bytes(b"a", &toy_digest);
    let k2 = DuplicateKey::from_canonical_bytes(b"b", &toy_digest);
    let keys = [k2, k1, k2, k2, k1];
    let report = deduplicate_indices(&keys);
    assert_eq!(report.unique_indices(), &[0, 1]);
    assert_eq!(report.suppressed_count(), 3);
    assert_eq!(report.duplicate_groups(), &[vec![0, 2, 3], vec![1, 4]]);
    let canon_order = deduplicate_canonical_order(&keys);
    assert_eq!(canon_order.len(), 2);
    let mut det = DuplicateDetector::new();
    assert!(det.insert(k1));
    assert!(!det.insert(k1));
    assert_eq!(det.unique_count(), 1);
    assert_eq!(det.suppressed_count(), 1);

    // NormalizedRecordContract
    let a1 = StructuredAttribute::new("weight", AttributeValue::Quantity(q1))
        .unwrap()
        .with_span(FieldSpan::new(0, 4));
    let a2 = StructuredAttribute::new("active", AttributeValue::Flag(true)).unwrap();
    let rec = NormalizedRecordContract::new("record/v1", vec![a1, a2]).unwrap();
    assert_eq!(rec.attributes()[0].key(), "active");
    assert_eq!(rec.attributes()[1].key(), "weight");
    assert!(rec.validate_spans(4).is_ok());
    assert_eq!(rec.validate_spans(3), Err(ParseError::InvalidOutput));
    assert!(rec.check_required(&["active", "weight"]).is_ok());
    assert_eq!(
        rec.check_required(&["active", "missing"]),
        Err(ParseError::IncompleteInput)
    );
    assert_eq!(
        rec.check_complete(&["missing1", "missing2"]),
        AmbiguityDisposition::Incomplete {
            missing_field_count: 2
        }
    );
}

#[test]
fn multi_stage_pipeline_enforces_cumulative_budgets_and_chains_digests() {
    use classrupted_parser_api::{
        run_pipeline, ParseStage, PipelineLimits, StageInput, StageRole, SyntheticNormalizeStage,
    };

    struct SummaryStage;
    impl ParseStage for SummaryStage {
        fn id(&self) -> &str {
            "synthetic.summary"
        }
        fn version(&self) -> &str {
            "1.0.0"
        }
        fn role(&self) -> StageRole {
            StageRole::Extract
        }
        fn process(
            &self,
            input: &StageInput<'_>,
            ctx: &mut ParseContext<'_>,
        ) -> Result<UntrustedDocument, ParseError> {
            ctx.charge(2)?;
            ctx.charge_memory(input.bytes.len())?;
            let json = format!(
                r#"{{"prevKind":"{}","stageBytes":{}}}"#,
                input.previous_kind.unwrap_or("none"),
                input.bytes.len()
            );
            Ok(UntrustedDocument::new(
                "synthetic.summary/v1",
                json.into_bytes(),
            ))
        }
    }

    let s1 = SyntheticNormalizeStage::new();
    let s2 = SummaryStage;
    let stages: &[&dyn ParseStage] = &[&s1, &s2];
    let req = ParseRequest::new(b"  line1\r\nline2  \n")
        .with_media_type("Text/Plain; charset=utf-8")
        .with_config(b"cfg");
    let outcome = run_pipeline(
        stages,
        &req,
        &PipelineLimits::PROTOCOL_DEFAULT,
        &mut StoppedClock,
        &toy_digest,
    )
    .unwrap();
    assert_eq!(outcome.stages().len(), 2);
    assert_eq!(outcome.stages()[0].input_sha256(), &toy_digest(req.bytes));
    assert_eq!(
        outcome.stages()[1].input_sha256(),
        outcome.stages()[0].output_sha256()
    );
    assert_eq!(
        outcome.provenance().output_sha256(),
        outcome.stages()[1].output_sha256()
    );
    assert_eq!(outcome.provenance().config_sha256(), &toy_digest(b"cfg"));
    assert_eq!(outcome.provenance().media_type(), Some("text/plain"));
    assert_eq!(
        outcome.provenance().steps_charged(),
        outcome.stages()[0].steps_charged() + outcome.stages()[1].steps_charged()
    );

    // Stage limit exceeded
    let one_stage = PipelineLimits::PROTOCOL_DEFAULT.with_max_stages(1);
    assert_eq!(
        run_pipeline(stages, &req, &one_stage, &mut StoppedClock, &toy_digest).unwrap_err(),
        ParseError::StageLimitExceeded
    );

    // Empty stages
    assert_eq!(
        run_pipeline(
            &[],
            &req,
            &PipelineLimits::PROTOCOL_DEFAULT,
            &mut StoppedClock,
            &toy_digest
        )
        .unwrap_err(),
        ParseError::InvalidConfig
    );

    // Cumulative memory budget enforced across stages
    let tight_mem = PipelineLimits::PROTOCOL_DEFAULT.with_max_memory_bytes(req.bytes.len() + 1);
    assert_eq!(
        run_pipeline(stages, &req, &tight_mem, &mut StoppedClock, &toy_digest).unwrap_err(),
        ParseError::MemoryBudgetExceeded
    );
}

#[test]
fn pipeline_enforces_max_input_bytes_on_intermediate_stage_outputs() {
    use classrupted_parser_api::{run_pipeline, ParseStage, PipelineLimits, StageInput, StageRole};

    struct ExpandingStage;
    impl ParseStage for ExpandingStage {
        fn id(&self) -> &str {
            "synthetic.expand"
        }
        fn version(&self) -> &str {
            "1.0.0"
        }
        fn role(&self) -> StageRole {
            StageRole::Normalize
        }
        fn process(
            &self,
            _input: &StageInput<'_>,
            ctx: &mut ParseContext<'_>,
        ) -> Result<UntrustedDocument, ParseError> {
            ctx.charge(1)?;
            let json = br#"{"payload":"0123456789abcdef"}"#;
            ctx.check_output_bytes(json.len())?;
            Ok(UntrustedDocument::new(
                "synthetic.expanded/v1",
                json.to_vec(),
            ))
        }
    }

    struct RecordingStage<'a> {
        called: &'a Cell<bool>,
    }
    impl ParseStage for RecordingStage<'_> {
        fn id(&self) -> &str {
            "synthetic.record"
        }
        fn version(&self) -> &str {
            "1.0.0"
        }
        fn role(&self) -> StageRole {
            StageRole::Extract
        }
        fn process(
            &self,
            _input: &StageInput<'_>,
            ctx: &mut ParseContext<'_>,
        ) -> Result<UntrustedDocument, ParseError> {
            self.called.set(true);
            ctx.charge(1)?;
            Ok(UntrustedDocument::new(
                "synthetic.record/v1",
                b"{}".to_vec(),
            ))
        }
    }

    let stage0_output_len = br#"{"payload":"0123456789abcdef"}"#.len();
    let limits = PipelineLimits::PROTOCOL_DEFAULT.with_parse_limits(
        LIMITS
            .with_max_input_bytes(10)
            .with_max_output_bytes(stage0_output_len),
    );
    assert!(limits.parse_limits.max_input_bytes < stage0_output_len);
    assert!(stage0_output_len <= limits.parse_limits.max_output_bytes);

    let s0 = ExpandingStage;
    let stage1_called = Cell::new(false);
    let s1 = RecordingStage {
        called: &stage1_called,
    };
    let req = ParseRequest::new(b"x");

    // 2-stage pipeline must reject stage 0's output before forwarding it to stage 1.
    let err = run_pipeline(&[&s0, &s1], &req, &limits, &mut StoppedClock, &toy_digest).unwrap_err();
    assert_eq!(err, ParseError::InputTooLarge);
    assert!(!stage1_called.get(), "stage 1 must not be invoked");

    // Single-stage pipeline may still emit output up to max_output_bytes.
    let single = run_pipeline(&[&s0], &req, &limits, &mut StoppedClock, &toy_digest).unwrap();
    assert_eq!(single.document().json().len(), stage0_output_len);
}

#[test]
fn executors_reject_parsers_and_stages_that_ignore_charge_errors() {
    use classrupted_parser_api::{run_pipeline, ParseStage, PipelineLimits, StageInput, StageRole};

    // Parser ignores Err(StepBudgetExceeded) returned by ctx.charge(...)
    let ignore_steps = Scripted::new(|_: &ParseRequest<'_>, ctx: &mut ParseContext<'_>| {
        let _ = ctx.charge(LIMITS.max_steps + 1);
        ok_doc()
    });
    let err = run_parser(
        &ignore_steps,
        &ParseRequest::new(b"x"),
        &LIMITS,
        &mut StoppedClock,
        &toy_digest,
    )
    .unwrap_err();
    assert_eq!(err, ParseError::StepBudgetExceeded);

    // Parser ignores Err(MemoryBudgetExceeded) returned by ctx.charge_memory(...)
    let ignore_mem = Scripted::new(|_: &ParseRequest<'_>, ctx: &mut ParseContext<'_>| {
        let _ = ctx.charge_memory(ctx.max_memory_bytes() + 1);
        ok_doc()
    });
    let err = run_parser(
        &ignore_mem,
        &ParseRequest::new(b"x"),
        &LIMITS,
        &mut StoppedClock,
        &toy_digest,
    )
    .unwrap_err();
    assert_eq!(err, ParseError::MemoryBudgetExceeded);

    struct RogueStage {
        overrun_memory: bool,
    }
    impl ParseStage for RogueStage {
        fn id(&self) -> &str {
            "rogue.stage"
        }
        fn version(&self) -> &str {
            "1.0.0"
        }
        fn role(&self) -> StageRole {
            StageRole::Extract
        }
        fn process(
            &self,
            _input: &StageInput<'_>,
            ctx: &mut ParseContext<'_>,
        ) -> Result<UntrustedDocument, ParseError> {
            if self.overrun_memory {
                let _ = ctx.charge_memory(ctx.max_memory_bytes() + 1);
            } else {
                let _ = ctx.charge(ctx.limits().max_steps + 1);
            }
            ok_doc()
        }
    }

    let req = ParseRequest::new(b"x");
    let limits = PipelineLimits::PROTOCOL_DEFAULT
        .with_parse_limits(LIMITS)
        .with_max_memory_bytes(64);

    assert_eq!(
        run_pipeline(
            &[&RogueStage {
                overrun_memory: false
            }],
            &req,
            &limits,
            &mut StoppedClock,
            &toy_digest,
        )
        .unwrap_err(),
        ParseError::StepBudgetExceeded
    );
    assert_eq!(
        run_pipeline(
            &[&RogueStage {
                overrun_memory: true
            }],
            &req,
            &limits,
            &mut StoppedClock,
            &toy_digest,
        )
        .unwrap_err(),
        ParseError::MemoryBudgetExceeded
    );
}

#[test]
fn alternative_parser_and_stage_implementations_are_cleanly_replaceable() {
    use classrupted_parser_api::{
        run_pipeline, ParseStage, PipelineLimits, StageInput, StageRole, SyntheticNormalizeStage,
    };

    struct AlternativeParser;
    impl Parser for AlternativeParser {
        fn id(&self) -> &str {
            "community.alt-text"
        }
        fn version(&self) -> &str {
            "0.2.0"
        }
        fn capabilities(&self) -> Capabilities {
            Capabilities {
                media_types: &[SYNTHETIC_MEDIA_TYPE],
                max_input_bytes: Some(256),
            }
        }
        fn parse(
            &self,
            request: &ParseRequest<'_>,
            ctx: &mut ParseContext<'_>,
        ) -> Result<UntrustedDocument, ParseError> {
            ctx.charge(1)?;
            let json = format!("{{\"altBytes\":{}}}", request.bytes.len());
            Ok(UntrustedDocument::new(
                "community.alt-summary/v1",
                json.into_bytes(),
            ))
        }
    }

    // Dynamic trait-object dispatch and independent registries swap implementations cleanly.
    let req = ParseRequest::new(b"hello\nworld").with_media_type(SYNTHETIC_MEDIA_TYPE);
    let default_reg = registry().with(SyntheticParser::new());
    let alt_reg = registry().with(AlternativeParser);

    let out_default = default_reg
        .parse("synthetic", &req, &LIMITS, &mut StoppedClock, &toy_digest)
        .unwrap();
    let out_alt = alt_reg
        .parse(
            "community.alt-text",
            &req,
            &LIMITS,
            &mut StoppedClock,
            &toy_digest,
        )
        .unwrap();

    assert_eq!(out_default.provenance().parser_id(), "synthetic");
    assert_eq!(out_alt.provenance().parser_id(), "community.alt-text");
    assert_eq!(
        out_default.provenance().input_sha256(),
        out_alt.provenance().input_sha256()
    );
    assert_eq!(out_alt.document().kind(), "community.alt-summary/v1");
    assert_eq!(out_alt.document().json(), br#"{"altBytes":11}"#);

    // Independent stage can replace any downstream stage in a multi-stage pipeline.
    struct AltExtractStage;
    impl ParseStage for AltExtractStage {
        fn id(&self) -> &str {
            "community.alt-extract"
        }
        fn version(&self) -> &str {
            "0.2.0"
        }
        fn role(&self) -> StageRole {
            StageRole::Extract
        }
        fn process(
            &self,
            input: &StageInput<'_>,
            ctx: &mut ParseContext<'_>,
        ) -> Result<UntrustedDocument, ParseError> {
            ctx.charge(1)?;
            let json = format!(
                "{{\"prevKind\":\"{}\",\"upstreamBytes\":{}}}",
                input.previous_kind.unwrap_or("none"),
                input.bytes.len()
            );
            Ok(UntrustedDocument::new(
                "community.alt-extracted/v1",
                json.into_bytes(),
            ))
        }
    }

    let pipe_out = run_pipeline(
        &[&SyntheticNormalizeStage, &AltExtractStage],
        &ParseRequest::new(b"a\r\nb").with_media_type("text/plain"),
        &PipelineLimits::PROTOCOL_DEFAULT,
        &mut StoppedClock,
        &toy_digest,
    )
    .unwrap();
    assert_eq!(pipe_out.stages().len(), 2);
    assert_eq!(pipe_out.stages()[0].stage_id(), "synthetic.normalize");
    assert_eq!(pipe_out.stages()[1].stage_id(), "community.alt-extract");
    assert_eq!(pipe_out.document().kind(), "community.alt-extracted/v1");
}

#[test]
fn memory_budget_wires_into_context_and_run_parser_with_memory_budget() {
    use classrupted_parser_api::{run_parser_with_memory_budget, MemoryBudget};

    let budget = MemoryBudget::new(64);
    let mut clock = StoppedClock;
    let mut ctx = ParseContext::with_memory_budget(&LIMITS, &mut clock, budget);
    assert_eq!(ctx.max_memory_bytes(), 64);
    assert_eq!(ctx.memory_budget(), budget);
    assert!(ctx.charge_memory(64).is_ok());
    assert_eq!(ctx.charge_memory(1), Err(ParseError::MemoryBudgetExceeded));

    // Parser charging 32 bytes succeeds under budget 64 and fails under budget 16.
    let mem_parser = Scripted::new(|req: &ParseRequest<'_>, ctx: &mut ParseContext<'_>| {
        ctx.charge(1)?;
        ctx.charge_memory(req.bytes.len() * 8)?;
        ok_doc()
    });
    let req = ParseRequest::new(b"abcd").with_media_type("application/x-scripted");

    let ok_out = run_parser_with_memory_budget(
        &mem_parser,
        &req,
        &LIMITS,
        MemoryBudget::new(32),
        &mut StoppedClock,
        &toy_digest,
    )
    .unwrap();
    assert_eq!(ok_out.provenance().parser_id(), "scripted");

    let err = run_parser_with_memory_budget(
        &mem_parser,
        &req,
        &LIMITS,
        MemoryBudget::new(31),
        &mut StoppedClock,
        &toy_digest,
    )
    .unwrap_err();
    assert_eq!(err, ParseError::MemoryBudgetExceeded);

    // Default budget matches run_parser exactly.
    let direct = run_parser(&mem_parser, &req, &LIMITS, &mut StoppedClock, &toy_digest).unwrap();
    let with_default = run_parser_with_memory_budget(
        &mem_parser,
        &req,
        &LIMITS,
        MemoryBudget::PROTOCOL_DEFAULT,
        &mut StoppedClock,
        &toy_digest,
    )
    .unwrap();
    assert_eq!(direct, with_default);
}

#[test]
fn parser_stage_adapter_enforces_capabilities_and_delegates_in_pipeline() {
    use classrupted_parser_api::{
        run_pipeline, run_pipeline_with_hook, ParseStage, ParserStageAdapter, PipelineLimits,
        StageInput, StageRole, SyntheticNormalizeStage,
    };

    let mut bounded = Scripted::new(|req: &ParseRequest<'_>, ctx: &mut ParseContext<'_>| {
        ctx.charge(req.bytes.len() as u64)?;
        Ok(UntrustedDocument::new(
            "scripted/v1",
            format!("{{\"len\":{}}}", req.bytes.len()).into_bytes(),
        ))
    });
    bounded.own_limit = Some(5);

    let adapted = ParserStageAdapter::new(bounded, StageRole::Extract);
    assert_eq!(adapted.id(), "scripted");
    assert_eq!(adapted.version(), "1");
    assert_eq!(adapted.role(), StageRole::Extract);

    // Stage 0 rejects unsupported media type via parser capabilities.
    let bad_media = ParseRequest::new(b"hi").with_media_type("text/plain");
    assert_eq!(
        run_pipeline(
            &[&adapted],
            &bad_media,
            &PipelineLimits::PROTOCOL_DEFAULT,
            &mut StoppedClock,
            &toy_digest,
        )
        .unwrap_err(),
        ParseError::UnsupportedMediaType
    );

    // Stage 0 enforces parser's own max_input_bytes.
    let too_big = ParseRequest::new(b"123456").with_media_type("application/x-scripted");
    assert_eq!(
        run_pipeline(
            &[&adapted],
            &too_big,
            &PipelineLimits::PROTOCOL_DEFAULT,
            &mut StoppedClock,
            &toy_digest,
        )
        .unwrap_err(),
        ParseError::InputTooLarge
    );

    // Stage 0 succeeds with normalized media type + params and chains into a second stage.
    let ok_req =
        ParseRequest::new(b"hello").with_media_type("Application/X-Scripted; charset=utf-8");
    let synth_stage = ParserStageAdapter::extract(SyntheticParser::new());
    let pipe = run_pipeline(
        &[&adapted, &synth_stage],
        &ok_req,
        &PipelineLimits::PROTOCOL_DEFAULT,
        &mut StoppedClock,
        &toy_digest,
    )
    .unwrap();
    assert_eq!(pipe.stages().len(), 2);
    assert_eq!(pipe.stages()[0].stage_id(), "scripted");
    assert_eq!(pipe.stages()[0].output_kind(), "scripted/v1");
    assert_eq!(pipe.stages()[1].stage_id(), "synthetic");
    assert_eq!(
        pipe.stages()[1].input_sha256(),
        pipe.stages()[0].output_sha256()
    );
    assert_eq!(pipe.document().kind(), "synthetic/v1");

    // run_pipeline_with_hook fires on every stage and aborts before later stages run.
    struct CountingStage<'a>(&'a Cell<usize>);
    impl ParseStage for CountingStage<'_> {
        fn id(&self) -> &str {
            "test.counter"
        }
        fn version(&self) -> &str {
            "1.0.0"
        }
        fn role(&self) -> StageRole {
            StageRole::Custom
        }
        fn process(
            &self,
            _input: &StageInput<'_>,
            ctx: &mut ParseContext<'_>,
        ) -> Result<UntrustedDocument, ParseError> {
            self.0.set(self.0.get() + 1);
            ctx.charge(1)?;
            Ok(UntrustedDocument::new("test.counted/v1", b"{}".to_vec()))
        }
    }

    let ran = Cell::new(0usize);
    let counter = CountingStage(&ran);
    let hook_err = run_pipeline_with_hook(
        &[&SyntheticNormalizeStage::new(), &counter],
        &ParseRequest::new(b"abc"),
        &PipelineLimits::PROTOCOL_DEFAULT,
        &mut StoppedClock,
        &toy_digest,
        |stage_idx, _doc| {
            if stage_idx == 0 {
                Err(ParseError::InvalidOutput)
            } else {
                Ok(())
            }
        },
    )
    .unwrap_err();
    assert_eq!(hook_err, ParseError::InvalidOutput);
    assert_eq!(
        ran.get(),
        0,
        "stage 1 must not execute after hook rejects stage 0"
    );
}
