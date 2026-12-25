//! Standalone example: custom `Parser` -> `Registry` / `run_parser` -> CRP-IP-004 strict
//! validation (`validate_parse_outcome`) -> signed protocol envelope.
//!
//! Demonstrates an application-defined laboratory sensor CSV ingestion pipeline completely
//! unrelated to ClassRupted, showing how `validate_parse_outcome` rejects a buggy parser's
//! malformed JSON (duplicate keys) before it can ever reach signing.
//!
//! Run with:
//! `cargo run -p classrupted-sdk --example custom_parser_pipeline --all-features`
#![allow(clippy::print_stdout)]

use classrupted_sdk::codec::{CodecError, Value};
use classrupted_sdk::crypto::ed25519::{Ed25519Signer, Ed25519Verifier};
use classrupted_sdk::crypto::{did_from_public_key, sha256, SecretSeed, Signer};
use classrupted_sdk::envelope::{
    sign_envelope, verify_envelope_bytes, EnvelopeDraft, Profile, SignOptions, VerifyOptions,
};
use classrupted_sdk::parser_api::{
    registry, run_parser, validate_parse_outcome, Capabilities, ParseContext, ParseError,
    ParseLimits, ParseRequest, ParseStage, ParseValidationError, Parser, PipelineLimits, Registry,
    StageInput, StageRole, StoppedClock, SyntheticNormalizeStage, UntrustedDocument,
    ValidatedDocument,
};
use classrupted_sdk::types::{ErrorCode, Limits};
use std::error::Error;

const SENSOR_CSV_MEDIA: &str = "text/csv";

/// Custom parser converting simple `sensor_id,celsius,humidity` CSV lines into untrusted JSON.
struct SensorCsvParser;

impl Parser for SensorCsvParser {
    fn id(&self) -> &str {
        "lab.sensor-csv"
    }

    fn version(&self) -> &str {
        "1.0.0"
    }

    fn capabilities(&self) -> Capabilities {
        Capabilities {
            media_types: &[SENSOR_CSV_MEDIA],
            max_input_bytes: Some(64 * 1024),
        }
    }

    fn parse(
        &self,
        request: &ParseRequest<'_>,
        ctx: &mut ParseContext<'_>,
    ) -> Result<UntrustedDocument, ParseError> {
        let text = core::str::from_utf8(request.bytes).map_err(|_| ParseError::InvalidInput)?;
        let mut readings = Vec::new();
        for raw_line in text.lines() {
            ctx.charge(1)?;
            let line = raw_line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let mut cols = line.split(',');
            let sensor = cols.next().ok_or(ParseError::InvalidInput)?.trim();
            let temp_str = cols.next().ok_or(ParseError::InvalidInput)?.trim();
            let hum_str = cols.next().ok_or(ParseError::InvalidInput)?.trim();
            if cols.next().is_some()
                || sensor.is_empty()
                || !sensor
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            {
                return Err(ParseError::InvalidInput);
            }
            let temp: f64 = temp_str.parse().map_err(|_| ParseError::InvalidInput)?;
            let hum: f64 = hum_str.parse().map_err(|_| ParseError::InvalidInput)?;
            if !temp.is_finite() || !hum.is_finite() {
                return Err(ParseError::InvalidInput);
            }
            readings.push(format!(
                r#"{{"humidityPct":{hum},"sensorId":"{sensor}","tempC":{temp}}}"#
            ));
        }
        if readings.is_empty() {
            return Err(ParseError::InvalidInput);
        }
        // Deliberately emit unsorted top-level keys with extra whitespace to show that
        // `validate_parse_outcome` strictly re-parses and RFC 8785 canonicalizes the output.
        let json = format!(
            r#"  {{ "unit" : "SI" , "readings" : [ {} ] }}  "#,
            readings.join(", ")
        );
        Ok(UntrustedDocument::new(
            "lab.sensor.batch/v1",
            json.into_bytes(),
        ))
    }
}

/// A buggy third-party parser that emits duplicate keys — something `run_parser`'s
/// non-validating `check_json_bounds` cannot detect, proving why CRP-IP-004 validation matters.
struct BuggyDuplicateKeyParser;

impl Parser for BuggyDuplicateKeyParser {
    fn id(&self) -> &str {
        "lab.buggy-csv"
    }

    fn version(&self) -> &str {
        "0.0.1"
    }

    fn capabilities(&self) -> Capabilities {
        Capabilities {
            media_types: &[SENSOR_CSV_MEDIA],
            max_input_bytes: Some(64 * 1024),
        }
    }

    fn parse(
        &self,
        request: &ParseRequest<'_>,
        ctx: &mut ParseContext<'_>,
    ) -> Result<UntrustedDocument, ParseError> {
        ctx.charge(request.bytes.len() as u64)?;
        Ok(UntrustedDocument::new(
            "lab.sensor.batch/v1",
            br#"{"tempC":21.5,"tempC":99.0}"#.to_vec(),
        ))
    }
}

/// Example second pipeline stage wrapping the normalized output summary.
struct TagStage;

impl ParseStage for TagStage {
    fn id(&self) -> &str {
        "lab.tag"
    }

    fn version(&self) -> &str {
        "1.0.0"
    }

    fn role(&self) -> StageRole {
        StageRole::Custom
    }

    fn process(
        &self,
        input: &StageInput<'_>,
        ctx: &mut ParseContext<'_>,
    ) -> Result<UntrustedDocument, ParseError> {
        ctx.charge(1)?;
        ctx.charge_memory(input.bytes.len())?;
        let json = format!(
            r#"{{"previousKind":"{}","stageBytes":{}}}"#,
            input.previous_kind.unwrap_or("none"),
            input.bytes.len()
        );
        Ok(UntrustedDocument::new("lab.tagged/v1", json.into_bytes()))
    }
}

fn run() -> Result<(), Box<dyn Error>> {
    // 1. Register both parsers statically with zero dynamic loading (CRP-IP-012).
    let parsers = registry()
        .with(SensorCsvParser)
        .with(BuggyDuplicateKeyParser);

    let mut registered_ids = Vec::new();
    parsers.for_each(&mut |info| registered_ids.push(info.id.to_owned()));
    println!("Registered parsers ({}): {registered_ids:?}", parsers.len());

    let raw_csv = b"# Greenhouse B readings\nsensor-01,21.5,48.0\nsensor-02,22.0,46.5\n";
    let request = ParseRequest::new(raw_csv).with_media_type("Text/CSV; charset=utf-8");
    let parse_limits = ParseLimits::PROTOCOL_DEFAULT;
    let protocol_limits = Limits::PROTOCOL_DEFAULT;

    // 2. Execute the trusted parser directly with `run_parser` AND via `Registry::parse`.
    let direct_outcome = run_parser(
        &SensorCsvParser,
        &request,
        &parse_limits,
        &mut StoppedClock,
        &sha256,
    )?;
    let reg_outcome = parsers.parse(
        "lab.sensor-csv",
        &request,
        &parse_limits,
        &mut StoppedClock,
        &sha256,
    )?;
    if direct_outcome != reg_outcome {
        return Err("direct run_parser and Registry::parse diverged".into());
    }

    // 3. Cross the CRP-IP-004 strict validation boundary before trusting the JSON.
    let validated = validate_parse_outcome(&reg_outcome, &protocol_limits)?;
    println!("Validated document:");
    println!(
        "  parser    : {}@{}",
        validated.provenance().parser_id(),
        validated.provenance().parser_version()
    );
    println!("  kind      : {}", validated.kind());
    println!("  canonical : {}", validated.canonical_json());

    // 4. Prove that the buggy parser passes `run_parser` but is blocked by `validate_parse_outcome`.
    let buggy_outcome = parsers.parse(
        "lab.buggy-csv",
        &request,
        &parse_limits,
        &mut StoppedClock,
        &sha256,
    )?;
    let rejected = match validate_parse_outcome(&buggy_outcome, &protocol_limits) {
        Ok(_) => return Err("duplicate-key parser output unexpectedly validated".into()),
        Err(e) => e,
    };
    if rejected != ParseValidationError::Codec(CodecError::DuplicateKey)
        || rejected.error_code() != ErrorCode::ValidationFailed
    {
        return Err(format!("unexpected validation error: {rejected}").into());
    }
    println!("Buggy parser blocked by CRP-IP-004 bridge: {rejected}");

    // 5. Run a bounded multi-stage pipeline and verify the chained stage digests.
    let normalize_stage = SyntheticNormalizeStage::new();
    let tag_stage = TagStage;
    let (pipeline_doc, stage_provs) = ValidatedDocument::run_and_validate_pipeline(
        &[&normalize_stage, &tag_stage],
        &request,
        &PipelineLimits::PROTOCOL_DEFAULT,
        &protocol_limits,
        &mut StoppedClock,
    )?;
    println!(
        "Pipeline validated ({} stages): {}",
        stage_provs.len(),
        pipeline_doc.canonical_json()
    );

    // 6. Sign the strictly validated document into a Portable envelope with `provenance_ext`.
    let signer = Ed25519Signer::from_seed(&SecretSeed::from_bytes([0x5a; 32]));
    let author = did_from_public_key(&signer.public_key());

    let ext = match validated.provenance_ext(protocol_limits.max_ext_bytes)? {
        Value::Object(obj) => obj,
        _ => return Err("provenance_ext did not return an object".into()),
    };

    let (kind, payload_value, _canonical_bytes, _prov) = validated.into_parts();
    let draft = EnvelopeDraft::new(
        kind,
        author.clone(),
        "2026-12-17T07:00:00.000Z",
        1,
        payload_value,
    )
    .ext(ext);
    let sign_opts = SignOptions::new()
        .profile(Profile::Portable)
        .strict_did_keys(true);
    let envelope = sign_envelope(&draft, &signer, None, &sign_opts)?;
    let wire = envelope.to_canonical_json(&protocol_limits)?;

    let verify_opts = VerifyOptions::new(1_797_490_800_000)
        .profile(Profile::Portable)
        .strict_did_keys(true);
    let verified = verify_envelope_bytes(wire.as_bytes(), &verify_opts, &Ed25519Verifier)?;
    if verified.author != author {
        return Err("verified author mismatch".into());
    }
    println!("Signed & verified envelope cid={}", verified.cid);

    Ok(())
}

fn main() -> Result<(), Box<dyn Error>> {
    run()
}

#[cfg(test)]
mod tests {
    #[test]
    fn custom_parser_pipeline_example_runs() {
        assert!(super::run().is_ok());
    }
}
