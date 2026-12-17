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
        &[input.to_vec()],
        "digest called once, on the whole input"
    );
    let provenance = outcome.provenance();
    assert_eq!(provenance.parser_id(), "synthetic");
    assert_eq!(provenance.parser_version(), "1.0.0");
    assert_eq!(provenance.input_len(), input.len());
    assert_eq!(provenance.input_sha256(), &toy_digest(input));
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
    // A parse failure happens after the digest.
    let _ = run_parser(
        &SyntheticParser::new(),
        &ParseRequest::new(b"!bad"),
        &LIMITS,
        &mut StoppedClock,
        &digest,
    );
    assert_eq!(called.get(), 1);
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
