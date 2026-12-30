//! Integration tests for the CRP-IP-004 host-side strict validation bridge.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]
#![cfg(feature = "parser-api")]

use classrupted_sdk::codec::{CodecError, Value};
use classrupted_sdk::crypto::sha256;
use classrupted_sdk::parser_api::{
    run_and_validate_parser, run_parser, validate_parse_outcome, Capabilities, ParseContext,
    ParseError, ParseLimits, ParseRequest, ParseValidationError, Parser, StoppedClock,
    SyntheticParser, UntrustedDocument, ValidatedDocument, SYNTHETIC_MEDIA_TYPE,
};
use classrupted_sdk::types::{ErrorCode, Limits};

/// A buggy/hostile parser that echoes arbitrary bytes as its "JSON" output without validating them.
struct EchoJsonParser {
    kind: &'static str,
    output: Vec<u8>,
}

impl EchoJsonParser {
    fn new(output: impl Into<Vec<u8>>) -> Self {
        Self {
            kind: "test.hostile/v1",
            output: output.into(),
        }
    }
}

impl Parser for EchoJsonParser {
    fn id(&self) -> &str {
        "test.hostile"
    }

    fn version(&self) -> &str {
        "0.1.0"
    }

    fn capabilities(&self) -> Capabilities {
        Capabilities {
            media_types: &["application/x-test"],
            max_input_bytes: None,
        }
    }

    fn parse(
        &self,
        request: &ParseRequest<'_>,
        ctx: &mut ParseContext<'_>,
    ) -> Result<UntrustedDocument, ParseError> {
        ctx.charge(request.bytes.len() as u64)?;
        Ok(UntrustedDocument::new(self.kind, self.output.clone()))
    }
}

#[test]
fn validated_types_are_send_and_sync() {
    fn assert_send_sync<T: Send + Sync>() {}
    assert_send_sync::<ValidatedDocument>();
    assert_send_sync::<ParseValidationError>();
}

#[test]
fn synthetic_parser_roundtrips_through_run_and_validate_parser() {
    let input = b"line one\nline two\n";
    let req = ParseRequest::new(input).with_media_type(SYNTHETIC_MEDIA_TYPE);
    let doc = run_and_validate_parser(
        &SyntheticParser::new(),
        &req,
        &ParseLimits::PROTOCOL_DEFAULT,
        &Limits::PROTOCOL_DEFAULT,
        &mut StoppedClock,
    )
    .unwrap();

    assert_eq!(doc.kind(), "synthetic/v1");
    assert_eq!(doc.provenance().parser_id(), "synthetic");
    assert_eq!(doc.provenance().input_sha256(), &sha256(input));
    assert_eq!(doc.provenance().input_len(), input.len());
    assert!(doc.value().as_object().is_some());
    assert_eq!(doc.canonical_json().as_bytes(), doc.canonical_bytes());

    let (kind, val, canon, prov) = doc.into_parts();
    assert_eq!(kind, "synthetic/v1");
    assert_eq!(
        val.as_object().unwrap().get("lines"),
        Some(&Value::Number(2.0))
    );
    assert!(!canon.is_empty());
    assert_eq!(prov.input_len(), input.len());
}

#[test]
fn valid_non_canonical_parser_output_is_canonicalized_per_rfc8785() {
    let parser = EchoJsonParser::new(br#"  { "z" : 1.0 , "a" : [ true , null ] }  "#);
    let req = ParseRequest::new(b"src").with_media_type("application/x-test");
    let outcome = run_parser(
        &parser,
        &req,
        &ParseLimits::PROTOCOL_DEFAULT,
        &mut StoppedClock,
        &sha256,
    )
    .unwrap();

    let validated = validate_parse_outcome(&outcome, &Limits::PROTOCOL_DEFAULT).unwrap();
    assert_eq!(validated.kind(), "test.hostile/v1");
    assert_eq!(validated.canonical_json(), r#"{"a":[true,null],"z":1}"#);
    assert_eq!(validated.canonical_bytes(), br#"{"a":[true,null],"z":1}"#);
    assert_eq!(validated.provenance(), outcome.provenance());
}

#[test]
fn rejects_invalid_json_that_passes_check_json_bounds() {
    let cases: &[(&str, &[u8], CodecError)] = &[
        (
            "unterminated object",
            b"{broken",
            CodecError::ExpectedString,
        ),
        ("trailing comma", b"[1,]", CodecError::UnexpectedToken),
        ("empty output", b"", CodecError::UnexpectedEnd),
        ("whitespace only", b"   \t\n ", CodecError::UnexpectedEnd),
        (
            "trailing tokens",
            b"{\"a\":1} extra",
            CodecError::TrailingCharacters,
        ),
        (
            "leading zero number",
            b"{\"a\":01}",
            CodecError::LeadingZero,
        ),
        (
            "utf8 bom",
            b"\xEF\xBB\xBF{\"a\":1}",
            CodecError::ByteOrderMark,
        ),
    ];

    for &(label, bad_json, expected_codec_err) in cases {
        let parser = EchoJsonParser::new(bad_json);
        let req = ParseRequest::new(b"x").with_media_type("application/x-test");
        // Verify that run_parser (which calls check_json_bounds) DOES NOT reject this!
        let outcome = run_parser(
            &parser,
            &req,
            &ParseLimits::PROTOCOL_DEFAULT,
            &mut StoppedClock,
            &sha256,
        )
        .unwrap_or_else(|e| panic!("{label}: expected run_parser to accept, got {e:?}"));

        let err = validate_parse_outcome(&outcome, &Limits::PROTOCOL_DEFAULT).unwrap_err();
        assert_eq!(
            err,
            ParseValidationError::Codec(expected_codec_err),
            "{label}"
        );
        assert_eq!(err.error_code(), ErrorCode::ValidationFailed, "{label}");
        assert_eq!(err.reason(), expected_codec_err.as_str(), "{label}");
    }
}

#[test]
fn rejects_duplicate_keys_lone_surrogates_and_non_finite_numbers() {
    let cases: &[(&str, &[u8], CodecError)] = &[
        (
            "top-level duplicate key",
            br#"{"a":1,"a":2}"#,
            CodecError::DuplicateKey,
        ),
        (
            "nested duplicate key",
            br#"{"outer":{"k":1,"k":2}}"#,
            CodecError::DuplicateKey,
        ),
        (
            "escaped duplicate key",
            br#"{"a":1,"\u0061":2}"#,
            CodecError::DuplicateKey,
        ),
        (
            "lone high surrogate",
            br#"{"s":"\uD800"}"#,
            CodecError::LoneSurrogate,
        ),
        (
            "lone low surrogate",
            br#"{"s":"\uDFFF"}"#,
            CodecError::LoneSurrogate,
        ),
        (
            "overflowing exponent",
            br#"{"n":1e400}"#,
            CodecError::NonFiniteNumber,
        ),
        (
            "negative overflowing exponent",
            br#"{"n":-1e400}"#,
            CodecError::NonFiniteNumber,
        ),
        ("NaN token", br#"{"n":NaN}"#, CodecError::UnexpectedToken),
        (
            "Infinity token",
            br#"{"n":Infinity}"#,
            CodecError::UnexpectedToken,
        ),
    ];

    for &(label, bad_json, expected) in cases {
        let parser = EchoJsonParser::new(bad_json);
        let req = ParseRequest::new(b"x").with_media_type("application/x-test");
        let outcome = run_parser(
            &parser,
            &req,
            &ParseLimits::PROTOCOL_DEFAULT,
            &mut StoppedClock,
            &sha256,
        )
        .unwrap_or_else(|e| panic!("{label}: expected run_parser to accept, got {e:?}"));

        let err = validate_parse_outcome(&outcome, &Limits::PROTOCOL_DEFAULT).unwrap_err();
        assert_eq!(err, ParseValidationError::Codec(expected), "{label}");
        assert_eq!(err.error_code(), ErrorCode::ValidationFailed, "{label}");
    }
}

#[test]
fn rejects_depth_and_size_violations_against_protocol_limits() {
    // 1. Depth: parser limits permit 10, protocol limits tighten to 3.
    let nested = br#"[[[[{"ok":true}]]]]"#;
    let parser = EchoJsonParser::new(nested);
    let req = ParseRequest::new(b"x").with_media_type("application/x-test");
    let outcome = run_parser(
        &parser,
        &req,
        &ParseLimits::PROTOCOL_DEFAULT,
        &mut StoppedClock,
        &sha256,
    )
    .unwrap();
    let tight_depth = Limits {
        max_depth: 3,
        ..Limits::PROTOCOL_DEFAULT
    };
    let err = validate_parse_outcome(&outcome, &tight_depth).unwrap_err();
    assert_eq!(err, ParseValidationError::Codec(CodecError::DepthExceeded));
    assert_eq!(err.error_code(), ErrorCode::PayloadTooLarge);

    // 2. Raw byte size exceeded (lots of whitespace, tiny canonical form).
    let padded = format!("{}1", " ".repeat(200));
    let outcome = run_parser(
        &EchoJsonParser::new(padded.as_bytes()),
        &req,
        &ParseLimits::PROTOCOL_DEFAULT,
        &mut StoppedClock,
        &sha256,
    )
    .unwrap();
    let tight_raw = Limits {
        max_raw_bytes: 100,
        max_envelope_bytes: 100,
        ..Limits::PROTOCOL_DEFAULT
    };
    let err = validate_parse_outcome(&outcome, &tight_raw).unwrap_err();
    assert_eq!(
        err,
        ParseValidationError::Codec(CodecError::RawInputTooLarge)
    );
    assert_eq!(err.error_code(), ErrorCode::PayloadTooLarge);

    // 3. Canonical byte size exceeded (raw fits max_raw_bytes, canonical exceeds max_envelope_bytes).
    let big_canon = format!(r#"{{"v":"{}"}}"#, "a".repeat(80));
    let outcome = run_parser(
        &EchoJsonParser::new(big_canon.as_bytes()),
        &req,
        &ParseLimits::PROTOCOL_DEFAULT,
        &mut StoppedClock,
        &sha256,
    )
    .unwrap();
    let tight_canon = Limits {
        max_raw_bytes: 200,
        max_envelope_bytes: 50,
        ..Limits::PROTOCOL_DEFAULT
    };
    let err = validate_parse_outcome(&outcome, &tight_canon).unwrap_err();
    assert_eq!(
        err,
        ParseValidationError::Codec(CodecError::CanonicalTooLarge)
    );
    assert_eq!(err.error_code(), ErrorCode::PayloadTooLarge);

    // 4. Invalid option (depth 0 or > 256) maps to Internal.
    let bad_limits = Limits {
        max_depth: 0,
        ..Limits::PROTOCOL_DEFAULT
    };
    let err = validate_parse_outcome(&outcome, &bad_limits).unwrap_err();
    assert_eq!(err, ParseValidationError::Codec(CodecError::InvalidOption));
    assert_eq!(err.error_code(), ErrorCode::Internal);
}

#[test]
fn run_and_validate_propagates_parser_errors_without_leaking_input() {
    let secret = b"TOP_SECRET_MARKER_XYZ_999";
    let req = ParseRequest::new(secret).with_media_type("application/x-wrong");
    let err = run_and_validate_parser(
        &SyntheticParser::new(),
        &req,
        &ParseLimits::PROTOCOL_DEFAULT,
        &Limits::PROTOCOL_DEFAULT,
        &mut StoppedClock,
    )
    .unwrap_err();
    assert_eq!(
        err,
        ParseValidationError::Parser(ParseError::UnsupportedMediaType)
    );
    assert_eq!(err.error_code(), ErrorCode::ValidationFailed);
    let rendered = format!("{err} {err:?}");
    assert!(!rendered.contains("TOP_SECRET_MARKER_XYZ_999"));

    // Also confirm codec failure messages never leak parser output excerpts.
    let hostile = EchoJsonParser::new(br#"{"SECRET_PAYLOAD_KEY":1,"SECRET_PAYLOAD_KEY":2}"#);
    let req2 = ParseRequest::new(b"x").with_media_type("application/x-test");
    let err2 = run_and_validate_parser(
        &hostile,
        &req2,
        &ParseLimits::PROTOCOL_DEFAULT,
        &Limits::PROTOCOL_DEFAULT,
        &mut StoppedClock,
    )
    .unwrap_err();
    assert_eq!(err2, ParseValidationError::Codec(CodecError::DuplicateKey));
    let rendered2 = format!("{err2} {err2:?}");
    assert!(!rendered2.contains("SECRET_PAYLOAD_KEY"));
}

#[cfg(feature = "ed25519")]
#[test]
fn validated_document_signs_and_verifies_in_portable_envelope() {
    use classrupted_sdk::crypto::ed25519::{Ed25519Signer, Ed25519Verifier};
    use classrupted_sdk::crypto::{did_from_public_key, SecretSeed, Signer};
    use classrupted_sdk::envelope::{
        sign_envelope, verify_envelope_bytes, EnvelopeDraft, Profile, SignOptions, VerifyOptions,
    };

    let req = ParseRequest::new(b"record-a\nrecord-b\n").with_media_type(SYNTHETIC_MEDIA_TYPE);
    let doc = run_and_validate_parser(
        &SyntheticParser::new(),
        &req,
        &ParseLimits::PROTOCOL_DEFAULT,
        &Limits::PROTOCOL_DEFAULT,
        &mut StoppedClock,
    )
    .unwrap();

    let signer = Ed25519Signer::from_seed(&SecretSeed::from_bytes([42; 32]));
    let author = did_from_public_key(&signer.public_key());
    let (kind, value, _canon, _prov) = doc.into_parts();
    let draft = EnvelopeDraft::new(kind, author.clone(), "2026-12-17T07:00:00.000Z", 1, value);
    let sign_opts = SignOptions::new()
        .profile(Profile::Portable)
        .strict_did_keys(true);
    let env = sign_envelope(&draft, &signer, None, &sign_opts).unwrap();
    let wire = env.to_canonical_json(&Limits::PROTOCOL_DEFAULT).unwrap();

    let verify_opts = VerifyOptions::new(1_797_490_800_000)
        .profile(Profile::Portable)
        .strict_did_keys(true);
    let verified = verify_envelope_bytes(wire.as_bytes(), &verify_opts, &Ed25519Verifier).unwrap();
    assert_eq!(verified.author, author);
    assert_eq!(verified.signer_key, author);
}

#[test]
fn validate_strict_enforces_reject_floats_and_schema_hook() {
    let req = ParseRequest::new(b"x").with_media_type("application/x-test");
    let float_parser = EchoJsonParser::new(br#"{"ratio":1.25}"#);
    let outcome = run_parser(
        &float_parser,
        &req,
        &ParseLimits::PROTOCOL_DEFAULT,
        &mut StoppedClock,
        &sha256,
    )
    .unwrap();

    // Allowed when reject_floats = false.
    let ok_doc =
        ValidatedDocument::validate_strict(&outcome, &Limits::PROTOCOL_DEFAULT, false, |k, v| {
            if k == "test.hostile/v1" && v.as_object().is_some() {
                Ok(())
            } else {
                Err(ParseError::InvalidOutput)
            }
        })
        .unwrap();
    assert_eq!(ok_doc.canonical_sha256(), sha256(ok_doc.canonical_bytes()));

    // Rejected when reject_floats = true.
    let float_err = ValidatedDocument::validate_strict(
        &outcome,
        &Limits::PROTOCOL_DEFAULT,
        true,
        |_, _| Ok(()),
    )
    .unwrap_err();
    assert_eq!(
        float_err,
        ParseValidationError::Codec(CodecError::FloatNotAllowed)
    );
    assert_eq!(float_err.error_code(), ErrorCode::ValidationFailed);

    // Schema hook rejection propagates typed ParseError.
    let schema_err =
        ValidatedDocument::validate_strict(&outcome, &Limits::PROTOCOL_DEFAULT, false, |_, _| {
            Err(ParseError::IncompleteInput)
        })
        .unwrap_err();
    assert_eq!(
        schema_err,
        ParseValidationError::Parser(ParseError::IncompleteInput)
    );
    assert_eq!(schema_err.error_code(), ErrorCode::ValidationFailed);
}

#[test]
fn run_and_validate_registry_and_pipeline_and_provenance_ext() {
    use classrupted_sdk::parser_api::{
        registry, PipelineLimits, Registry, SyntheticNormalizeStage,
    };

    let reg = registry().with(SyntheticParser::new());
    let req = ParseRequest::new(b"a\nb\n")
        .with_media_type("Application/X-Classrupted-Synthetic; charset=utf-8");
    let doc = ValidatedDocument::run_and_validate_registry(
        &reg,
        "synthetic",
        &req,
        &ParseLimits::PROTOCOL_DEFAULT,
        &Limits::PROTOCOL_DEFAULT,
        &mut StoppedClock,
    )
    .unwrap();
    assert_eq!(doc.kind(), "synthetic/v1");
    assert_eq!(doc.provenance().media_type(), Some(SYNTHETIC_MEDIA_TYPE));
    assert_eq!(doc.canonical_sha256(), sha256(doc.canonical_bytes()));
    assert_eq!(
        doc.provenance().output_sha256(),
        &sha256(doc.canonical_bytes())
    );
    assert_eq!(doc.provenance().config_sha256(), &sha256(b""));
    assert_eq!(doc.provenance().config_len(), 0);
    assert_eq!(doc.provenance().steps_charged(), 4);

    let ext = doc
        .provenance_ext(Limits::PROTOCOL_DEFAULT.max_ext_bytes)
        .unwrap();
    let ext_obj = ext.as_object().unwrap();
    assert_eq!(
        ext_obj.get("parserId"),
        Some(&Value::String("synthetic".into()))
    );
    assert_eq!(
        ext_obj.get("parserVersion"),
        Some(&Value::String("1.0.0".into()))
    );
    assert_eq!(ext_obj.get("inputLen"), Some(&Value::Number(4.0)));
    assert!(ext_obj.get("inputSha256").and_then(Value::as_str).is_some());
    assert!(ext_obj
        .get("configSha256")
        .and_then(Value::as_str)
        .is_some());
    assert!(ext_obj
        .get("outputSha256")
        .and_then(Value::as_str)
        .is_some());

    // Enforces max_ext_bytes bound.
    let ext_err = doc.provenance_ext(32).unwrap_err();
    assert_eq!(
        ext_err,
        ParseValidationError::Codec(CodecError::CanonicalTooLarge)
    );

    // Multi-stage pipeline bridge.
    let stage = SyntheticNormalizeStage::new();
    let pipe_req = ParseRequest::new(b"  hello\r\nworld  \n");
    let (pipe_doc, stage_provs) = ValidatedDocument::run_and_validate_pipeline(
        &[&stage],
        &pipe_req,
        &PipelineLimits::PROTOCOL_DEFAULT,
        &Limits::PROTOCOL_DEFAULT,
        &mut StoppedClock,
    )
    .unwrap();
    assert_eq!(pipe_doc.kind(), "synthetic.normalized/v1");
    assert_eq!(stage_provs.len(), 1);
    assert_eq!(stage_provs[0].input_sha256(), &sha256(pipe_req.bytes));
    assert_eq!(
        stage_provs[0].output_sha256(),
        &sha256(pipe_doc.canonical_bytes())
    );
}

#[test]
fn validation_options_registry_and_pipeline_helpers_and_strict_intermediate_validation() {
    use classrupted_sdk::codec::ParseOptions;
    use classrupted_sdk::parser_api::{
        registry, run_and_validate_pipeline_strict, run_and_validate_pipeline_with,
        run_and_validate_registry_with, run_pipeline, validate_parse_outcome_with,
        validate_pipeline_outcome, ParseStage, ParserStageAdapter, PipelineLimits, Registry,
        StageInput, StageRole, SyntheticNormalizeStage, ValidationOptions,
    };
    use std::cell::Cell;

    // 1. ValidationOptions wraps ParseOptions + optional schema_check.
    let float_parser = EchoJsonParser::new(br#"{"v":1.5}"#);
    let req = ParseRequest::new(b"x").with_media_type("application/x-test");
    let reg = registry().with(float_parser);

    let reject_floats =
        ValidationOptions::from_limits(&Limits::PROTOCOL_DEFAULT).with_reject_floats(true);
    let err = run_and_validate_registry_with(
        &reg,
        "test.hostile",
        &req,
        &ParseLimits::PROTOCOL_DEFAULT,
        &reject_floats,
        &mut StoppedClock,
    )
    .unwrap_err();
    assert_eq!(
        err,
        ParseValidationError::Codec(CodecError::FloatNotAllowed)
    );

    let require_kind = |kind: &str, _val: &Value| {
        if kind == "expected/v1" {
            Ok(())
        } else {
            Err(ParseError::InvalidOutput)
        }
    };
    let with_schema = ValidationOptions::new(ParseOptions::from_limits(&Limits::PROTOCOL_DEFAULT))
        .with_schema_check(&require_kind);
    let schema_err = run_and_validate_registry_with(
        &reg,
        "test.hostile",
        &req,
        &ParseLimits::PROTOCOL_DEFAULT,
        &with_schema,
        &mut StoppedClock,
    )
    .unwrap_err();
    assert_eq!(
        schema_err,
        ParseValidationError::Parser(ParseError::InvalidOutput)
    );

    let synth_outcome = run_parser(
        &SyntheticParser::new(),
        &ParseRequest::new(b"ok\n").with_media_type(SYNTHETIC_MEDIA_TYPE),
        &ParseLimits::PROTOCOL_DEFAULT,
        &mut StoppedClock,
        &sha256,
    )
    .unwrap();
    let vdoc = validate_parse_outcome_with(
        &synth_outcome,
        &ValidationOptions::from_limits(&Limits::PROTOCOL_DEFAULT),
    )
    .unwrap();
    assert!(vdoc.stages().is_empty());
    let ext_obj = vdoc
        .provenance_ext_object(Limits::PROTOCOL_DEFAULT.max_ext_bytes)
        .unwrap();
    assert!(!ext_obj.contains_key("stages"));
    assert_eq!(
        Value::Object(ext_obj),
        vdoc.provenance_ext(Limits::PROTOCOL_DEFAULT.max_ext_bytes)
            .unwrap()
    );

    // 2. validate_pipeline_outcome & run_and_validate_pipeline_with attach multi-stage provenance.
    let stage0 = SyntheticNormalizeStage::new();
    let stage1 = ParserStageAdapter::extract(SyntheticParser::new());
    let pipe_req = ParseRequest::new(b"  a\r\nb  ");
    let raw_pipe = run_pipeline(
        &[&stage0, &stage1],
        &pipe_req,
        &PipelineLimits::PROTOCOL_DEFAULT,
        &mut StoppedClock,
        &sha256,
    )
    .unwrap();
    let from_outcome = validate_pipeline_outcome(
        &raw_pipe,
        &ValidationOptions::from_limits(&Limits::PROTOCOL_DEFAULT),
    )
    .unwrap();
    let from_runner = run_and_validate_pipeline_with(
        &[&stage0, &stage1],
        &pipe_req,
        &PipelineLimits::PROTOCOL_DEFAULT,
        &ValidationOptions::from_limits(&Limits::PROTOCOL_DEFAULT),
        &mut StoppedClock,
    )
    .unwrap();
    assert_eq!(from_outcome, from_runner);
    assert_eq!(from_runner.stages().len(), 2);

    let pipe_ext = from_runner
        .provenance_ext_object(Limits::PROTOCOL_DEFAULT.max_ext_bytes)
        .unwrap();
    let stages_arr = pipe_ext
        .get("stages")
        .and_then(Value::as_array)
        .expect("pipeline provenance_ext_object must include stages array");
    assert_eq!(stages_arr.len(), 2);
    assert_eq!(
        stages_arr[0]
            .as_object()
            .unwrap()
            .get("stageId")
            .and_then(Value::as_str),
        Some("synthetic.normalize")
    );
    assert_eq!(
        stages_arr[1]
            .as_object()
            .unwrap()
            .get("stageId")
            .and_then(Value::as_str),
        Some("synthetic")
    );

    // 3. run_and_validate_pipeline_strict closes the intermediate-stage gap!
    struct BadIntermediateStage(&'static [u8]);
    impl ParseStage for BadIntermediateStage {
        fn id(&self) -> &str {
            "test.bad-stage0"
        }
        fn version(&self) -> &str {
            "0.1.0"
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
            Ok(UntrustedDocument::new("test.bad/v1", self.0.to_vec()))
        }
    }

    struct CleanStage1<'a>(&'a Cell<usize>);
    impl ParseStage for CleanStage1<'_> {
        fn id(&self) -> &str {
            "test.clean-stage1"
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
            self.0.set(self.0.get() + 1);
            ctx.charge(1)?;
            Ok(UntrustedDocument::new(
                "test.clean/v1",
                br#"{"ok":true}"#.to_vec(),
            ))
        }
    }

    let cases: &[(&str, &[u8], CodecError)] = &[
        (
            "duplicate key",
            br#"{"a":1,"a":2}"#,
            CodecError::DuplicateKey,
        ),
        ("broken syntax", b"{broken", CodecError::ExpectedString),
        (
            "lone surrogate",
            br#"{"s":"\uD800"}"#,
            CodecError::LoneSurrogate,
        ),
        (
            "utf8 bom",
            b"\xEF\xBB\xBF{\"a\":1}",
            CodecError::ByteOrderMark,
        ),
    ];

    for &(label, bad_bytes, expected_err) in cases {
        let bad0 = BadIntermediateStage(bad_bytes);
        let stage1_calls = Cell::new(0usize);
        let clean1 = CleanStage1(&stage1_calls);

        // Non-strict run_and_validate_pipeline_with only validates the final output, so clean1 runs.
        let non_strict = run_and_validate_pipeline_with(
            &[&bad0, &clean1],
            &ParseRequest::new(b"src"),
            &PipelineLimits::PROTOCOL_DEFAULT,
            &ValidationOptions::from_limits(&Limits::PROTOCOL_DEFAULT),
            &mut StoppedClock,
        );
        assert!(non_strict.is_ok(), "{label}: non-strict runs stage1");
        assert_eq!(stage1_calls.get(), 1, "{label}");

        // Strict run_and_validate_pipeline_strict rejects stage 0 BEFORE stage 1 ever runs!
        stage1_calls.set(0);
        let strict_err = run_and_validate_pipeline_strict(
            &[&bad0, &clean1],
            &ParseRequest::new(b"src"),
            &PipelineLimits::PROTOCOL_DEFAULT,
            &ValidationOptions::from_limits(&Limits::PROTOCOL_DEFAULT),
            &mut StoppedClock,
        )
        .unwrap_err();
        assert_eq!(
            strict_err,
            ParseValidationError::Codec(expected_err),
            "{label}"
        );
        assert_eq!(
            stage1_calls.get(),
            0,
            "{label}: stage 1 must never see unvalidated intermediate JSON"
        );
    }

    // Valid multi-stage pipeline passes run_and_validate_pipeline_strict cleanly.
    let strict_ok = run_and_validate_pipeline_strict(
        &[&stage0, &stage1],
        &pipe_req,
        &PipelineLimits::PROTOCOL_DEFAULT,
        &ValidationOptions::from_limits(&Limits::PROTOCOL_DEFAULT),
        &mut StoppedClock,
    )
    .unwrap();
    assert_eq!(strict_ok, from_runner);
}

#[cfg(feature = "ed25519")]
#[test]
fn provenance_ext_object_attaches_directly_to_portable_envelope() {
    use classrupted_sdk::crypto::ed25519::{Ed25519Signer, Ed25519Verifier};
    use classrupted_sdk::crypto::{did_from_public_key, SecretSeed, Signer};
    use classrupted_sdk::envelope::{
        sign_envelope, verify_envelope_bytes, EnvelopeDraft, Profile, SignOptions, VerifyOptions,
    };
    use classrupted_sdk::parser_api::{
        run_and_validate_pipeline_strict, ParserStageAdapter, PipelineLimits,
        SyntheticNormalizeStage, ValidationOptions,
    };

    let stage0 = SyntheticNormalizeStage::new();
    let stage1 = ParserStageAdapter::extract(SyntheticParser::new());
    let doc = run_and_validate_pipeline_strict(
        &[&stage0, &stage1],
        &ParseRequest::new(b"hello\r\nworld\n"),
        &PipelineLimits::PROTOCOL_DEFAULT,
        &ValidationOptions::from_limits(&Limits::PROTOCOL_DEFAULT),
        &mut StoppedClock,
    )
    .unwrap();

    let ext = doc
        .provenance_ext_object(Limits::PROTOCOL_DEFAULT.max_ext_bytes)
        .unwrap();
    let signer = Ed25519Signer::from_seed(&SecretSeed::from_bytes([9; 32]));
    let author = did_from_public_key(&signer.public_key());
    let draft = EnvelopeDraft::new(
        doc.kind(),
        author.clone(),
        "2026-12-28T10:00:00.000Z",
        1,
        doc.value().clone(),
    )
    .ext(ext);
    let env = sign_envelope(
        &draft,
        &signer,
        None,
        &SignOptions::new()
            .profile(Profile::Portable)
            .strict_did_keys(true),
    )
    .unwrap();
    let wire = env.to_canonical_json(&Limits::PROTOCOL_DEFAULT).unwrap();
    let verified = verify_envelope_bytes(
        wire.as_bytes(),
        &VerifyOptions::new(1_798_452_000_000)
            .profile(Profile::Portable)
            .strict_did_keys(true),
        &Ed25519Verifier,
    )
    .unwrap();
    assert_eq!(verified.author, author);
}
