//! CRP-IP-004 host-side strict validation bridge between `classrupted-parser-api` and
//! `classrupted-codec`.
//!
//! `classrupted-parser-api` deliberately has no dependency on `classrupted-codec` (IP-BOUNDARY.md
//! §5), so [`classrupted_parser_api::run_parser`] performs only a non-validating bound scan
//! (`check_json_bounds`). This module closes the CRP-IP-004 trust boundary in the facade crate:
//! [`validate_parse_outcome`] strictly re-parses the untrusted bytes with
//! [`classrupted_codec::parse_strict_bytes`] and canonicalizes the result per RFC 8785 under
//! [`classrupted_types::Limits`], producing a [`ValidatedDocument`] that cannot be forged by a
//! parser.

use alloc::string::String;
use alloc::vec::Vec;
use classrupted_codec::{
    canonicalize, parse_strict_bytes, BomPolicy, CanonOptions, CodecError, Object, ParseOptions,
    Value,
};
use classrupted_parser_api::{
    run_parser, run_pipeline, run_pipeline_with_hook, ParseClock, ParseError, ParseLimits,
    ParseOutcome, ParseRequest, ParseStage, Parser, PipelineLimits, PipelineOutcome, Provenance,
    Registry, StageProvenance, UntrustedDocument,
};
use classrupted_types::limits::SHA256_LEN;
use classrupted_types::{ErrorCode, Limits};
use core::fmt;

/// Error returned by the CRP-IP-004 host-side strict validation bridge.
///
/// Carries no input excerpts, file paths, or key material. Every variant maps to a stable
/// protocol [`ErrorCode`] through [`ParseValidationError::error_code`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum ParseValidationError {
    /// Parser execution failed before strict codec validation ran.
    Parser(ParseError),
    /// The parser's untrusted JSON output failed strict parsing or RFC 8785 canonicalization
    /// under the host's [`Limits`].
    Codec(CodecError),
}

impl ParseValidationError {
    /// The stable protocol error code for this failure.
    ///
    /// Parser failures delegate to [`ParseError::error_code`]. Codec failures map size/depth
    /// violations to [`ErrorCode::PayloadTooLarge`], invalid limits options to
    /// [`ErrorCode::Internal`], and malformed/non-canonicalizable JSON (syntax errors, duplicate
    /// keys, lone surrogates, non-finite numbers, BOM, invalid UTF-8) to
    /// [`ErrorCode::ValidationFailed`].
    pub const fn error_code(self) -> ErrorCode {
        match self {
            ParseValidationError::Parser(e) => e.error_code(),
            ParseValidationError::Codec(e) => match e {
                CodecError::InvalidOption => ErrorCode::Internal,
                CodecError::RawInputTooLarge
                | CodecError::CanonicalTooLarge
                | CodecError::DepthExceeded => ErrorCode::PayloadTooLarge,
                _ => ErrorCode::ValidationFailed,
            },
        }
    }

    /// A stable lower-case diagnostic reason slug (never carries input text).
    pub const fn reason(self) -> &'static str {
        match self {
            ParseValidationError::Parser(e) => e.reason(),
            ParseValidationError::Codec(e) => e.as_str(),
        }
    }
}

impl From<ParseError> for ParseValidationError {
    fn from(err: ParseError) -> Self {
        ParseValidationError::Parser(err)
    }
}

impl From<CodecError> for ParseValidationError {
    fn from(err: CodecError) -> Self {
        ParseValidationError::Codec(err)
    }
}

impl fmt::Display for ParseValidationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ParseValidationError::Parser(e) => write!(f, "{e}"),
            ParseValidationError::Codec(e) => {
                write!(
                    f,
                    "document validation failed: {} ({})",
                    e.as_str(),
                    self.error_code()
                )
            }
        }
    }
}

impl core::error::Error for ParseValidationError {}

/// Caller-supplied schema validation callback over `(document_kind, parsed_value)`.
pub type SchemaCheck<'a> = &'a dyn Fn(&str, &Value) -> Result<(), ParseError>;

/// Options controlling CRP-IP-004 host-side strict validation.
///
/// Wraps [`ParseOptions`] (raw byte limit, nesting depth, canonical byte limit, float rejection,
/// BOM policy) plus an optional post-parse [`SchemaCheck`].
#[derive(Clone, Copy)]
pub struct ValidationOptions<'a> {
    /// Strict JSON parser and canonicalization bounds.
    pub parse_options: ParseOptions,
    /// Optional schema check invoked on `(kind, value)` after strict parsing and canonicalization.
    pub schema_check: Option<SchemaCheck<'a>>,
}

impl ValidationOptions<'static> {
    /// Creates validation options wrapping an explicit [`ParseOptions`] with no schema hook.
    pub const fn new(parse_options: ParseOptions) -> Self {
        Self {
            parse_options,
            schema_check: None,
        }
    }

    /// Derives validation options from protocol [`Limits`] (`BomPolicy::Reject`, floats allowed,
    /// no schema hook).
    pub fn from_limits(limits: &Limits) -> Self {
        Self {
            parse_options: ParseOptions::from_limits(limits),
            schema_check: None,
        }
    }
}

impl<'a> ValidationOptions<'a> {
    /// Sets whether non-integer JSON numbers are rejected.
    #[must_use]
    pub const fn with_reject_floats(mut self, reject_floats: bool) -> Self {
        self.parse_options.reject_floats = reject_floats;
        self
    }

    /// Sets the UTF-8 byte-order-mark policy.
    #[must_use]
    pub const fn with_bom(mut self, bom: BomPolicy) -> Self {
        self.parse_options.bom = bom;
        self
    }

    /// Attaches a post-parse schema check callback.
    #[must_use]
    pub fn with_schema_check<'b>(self, schema_check: SchemaCheck<'b>) -> ValidationOptions<'b> {
        ValidationOptions {
            parse_options: self.parse_options,
            schema_check: Some(schema_check),
        }
    }
}

impl Default for ValidationOptions<'static> {
    fn default() -> Self {
        Self::from_limits(&Limits::PROTOCOL_DEFAULT)
    }
}

impl fmt::Debug for ValidationOptions<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ValidationOptions")
            .field("parse_options", &self.parse_options)
            .field("has_schema_check", &self.schema_check.is_some())
            .finish()
    }
}

fn hex_encode_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len().saturating_mul(2));
    for &b in bytes {
        if let (Some(&hi), Some(&lo)) =
            (HEX.get(usize::from(b >> 4)), HEX.get(usize::from(b & 0x0f)))
        {
            out.push(char::from(hi));
            out.push(char::from(lo));
        }
    }
    out
}

fn check_safe_input_len(input_len: u64) -> Result<(), ParseValidationError> {
    const MAX_SAFE_INT: u64 = (1u64 << 53) - 1;
    if input_len > MAX_SAFE_INT {
        return Err(ParseValidationError::Parser(ParseError::InputTooLarge));
    }
    Ok(())
}

fn check_safe_usize(n: usize) -> Result<f64, ParseValidationError> {
    let v =
        u64::try_from(n).map_err(|_| ParseValidationError::Parser(ParseError::InputTooLarge))?;
    check_safe_input_len(v)?;
    Ok(v as f64)
}

fn check_safe_u64(v: u64) -> Result<f64, ParseValidationError> {
    check_safe_input_len(v)?;
    Ok(v as f64)
}

fn strict_parse_and_canonicalize(
    doc: &UntrustedDocument,
    parse_options: &ParseOptions,
) -> Result<(Value, String), ParseValidationError> {
    if parse_options.max_bytes == Some(0) {
        return Err(ParseValidationError::Codec(CodecError::InvalidOption));
    }
    // Preserve ParseOptions's derived max_raw_bytes when max_raw_bytes is None and max_bytes is Some,
    // while keeping max_bytes: None on parse_strict_bytes so canonicalize runs only once.
    let effective_raw = match (parse_options.max_raw_bytes, parse_options.max_bytes) {
        (Some(raw), _) => Some(raw),
        (None, Some(max_b)) => Some(max_b.saturating_mul(2).max(max_b.saturating_add(4096))),
        (None, None) => None,
    };
    let inner_parse_opts = ParseOptions {
        max_bytes: None,
        max_depth: parse_options.max_depth,
        max_raw_bytes: effective_raw,
        reject_floats: parse_options.reject_floats,
        bom: parse_options.bom,
    };
    let value =
        parse_strict_bytes(doc.json(), &inner_parse_opts).map_err(ParseValidationError::Codec)?;
    let canon_opts = CanonOptions {
        max_bytes: parse_options.max_bytes,
        max_depth: parse_options.max_depth,
        reject_floats: parse_options.reject_floats,
    };
    let canonical_json = canonicalize(&value, &canon_opts).map_err(ParseValidationError::Codec)?;
    Ok((value, canonical_json))
}

fn stage_provenance_to_value(stage: &StageProvenance) -> Result<Value, ParseValidationError> {
    let mut obj = Object::new();
    obj.insert(
        String::from("stageIndex"),
        Value::Number(check_safe_usize(stage.stage_index())?),
    );
    obj.insert(
        String::from("stageId"),
        Value::String(String::from(stage.stage_id())),
    );
    obj.insert(
        String::from("stageVersion"),
        Value::String(String::from(stage.stage_version())),
    );
    obj.insert(
        String::from("role"),
        Value::String(String::from(stage.role().as_str())),
    );
    obj.insert(
        String::from("inputSha256"),
        Value::String(hex_encode_lower(stage.input_sha256())),
    );
    obj.insert(
        String::from("outputSha256"),
        Value::String(hex_encode_lower(stage.output_sha256())),
    );
    obj.insert(
        String::from("outputLen"),
        Value::Number(check_safe_usize(stage.output_len())?),
    );
    obj.insert(
        String::from("outputKind"),
        Value::String(String::from(stage.output_kind())),
    );
    obj.insert(
        String::from("stepsCharged"),
        Value::Number(check_safe_u64(stage.steps_charged())?),
    );
    Ok(Value::Object(obj))
}

/// A parser output that has crossed the CRP-IP-004 host-side strict validation boundary.
///
/// Fields are private so a [`ValidatedDocument`] can only be constructed by the strict validation
/// entry points in this module (`validate_parse_outcome*`, `validate_pipeline_outcome`,
/// `run_and_validate_*`), guaranteeing that its JSON was strictly parsed with
/// [`parse_strict_bytes`] (rejecting duplicate keys, lone surrogates, BOM, non-finite numbers, and
/// grammar errors) and canonicalized per RFC 8785 under the host's bounds.
#[derive(Clone, Debug, PartialEq)]
pub struct ValidatedDocument {
    kind: String,
    value: Value,
    canonical_json: String,
    canonical_sha256: [u8; SHA256_LEN],
    provenance: Provenance,
    stages: Vec<StageProvenance>,
}

impl ValidatedDocument {
    fn from_validated(
        kind: &str,
        value: Value,
        canonical_json: String,
        provenance: Provenance,
        stages: Vec<StageProvenance>,
    ) -> Self {
        let canonical_sha256 = classrupted_crypto::sha256(canonical_json.as_bytes());
        ValidatedDocument {
            kind: String::from(kind),
            value,
            canonical_json,
            canonical_sha256,
            provenance,
            stages,
        }
    }

    /// Strictly validates a [`ParseOutcome`] under `limits` with optional float rejection and a
    /// caller-provided schema check over `(kind, value)` (CRP-IP-004).
    ///
    /// Performs **one** RFC 8785 canonicalization pass by passing `max_bytes: None` to
    /// [`parse_strict_bytes`] and enforcing `limits.max_envelope_bytes` inside [`canonicalize`].
    ///
    /// # Errors
    /// Returns [`ParseValidationError::Codec`] for limit/syntax/canonicalization failures or
    /// [`ParseValidationError::Parser`] if `schema_check` rejects the parsed document.
    pub fn validate_strict<F>(
        outcome: &ParseOutcome,
        limits: &Limits,
        reject_floats: bool,
        schema_check: F,
    ) -> Result<Self, ParseValidationError>
    where
        F: FnOnce(&str, &Value) -> Result<(), ParseError>,
    {
        let mut parse_options = ParseOptions::from_limits(limits);
        parse_options.reject_floats = reject_floats;
        let doc = outcome.document();
        let (value, canonical_json) = strict_parse_and_canonicalize(doc, &parse_options)?;
        schema_check(doc.kind(), &value).map_err(ParseValidationError::Parser)?;
        Ok(Self::from_validated(
            doc.kind(),
            value,
            canonical_json,
            outcome.provenance().clone(),
            Vec::new(),
        ))
    }

    /// Dispatches `parser_id` through `registry` using [`classrupted_crypto::sha256`] and
    /// strictly validates the resulting document under `protocol_limits`.
    ///
    /// # Errors
    /// Returns [`ParseValidationError::Parser`] or [`ParseValidationError::Codec`].
    pub fn run_and_validate_registry<R: Registry + ?Sized>(
        registry: &R,
        parser_id: &str,
        request: &ParseRequest<'_>,
        parse_limits: &ParseLimits,
        protocol_limits: &Limits,
        clock: &mut dyn ParseClock,
    ) -> Result<Self, ParseValidationError> {
        run_and_validate_registry_with(
            registry,
            parser_id,
            request,
            parse_limits,
            &ValidationOptions::from_limits(protocol_limits),
            clock,
        )
    }

    /// Runs a multi-stage `stages` pipeline using [`classrupted_crypto::sha256`] and strictly
    /// validates the final output under `protocol_limits`, returning both the validated document
    /// (with multi-stage provenance attached) and the ordered per-stage provenance chain.
    ///
    /// # Errors
    /// Returns [`ParseValidationError::Parser`] or [`ParseValidationError::Codec`].
    pub fn run_and_validate_pipeline(
        stages: &[&dyn ParseStage],
        request: &ParseRequest<'_>,
        pipeline_limits: &PipelineLimits,
        protocol_limits: &Limits,
        clock: &mut dyn ParseClock,
    ) -> Result<(Self, Vec<StageProvenance>), ParseValidationError> {
        let validated = run_and_validate_pipeline_with(
            stages,
            request,
            pipeline_limits,
            &ValidationOptions::from_limits(protocol_limits),
            clock,
        )?;
        let stage_provs = validated.stages.clone();
        Ok((validated, stage_provs))
    }

    /// The validated kind label reported by the parser (e.g. `"synthetic/v1"`).
    pub fn kind(&self) -> &str {
        &self.kind
    }

    /// The strictly parsed JSON value.
    pub fn value(&self) -> &Value {
        &self.value
    }

    /// The RFC 8785 canonical JSON representation as UTF-8 bytes.
    pub fn canonical_bytes(&self) -> &[u8] {
        self.canonical_json.as_bytes()
    }

    /// The RFC 8785 canonical JSON representation as a UTF-8 string slice.
    pub fn canonical_json(&self) -> &str {
        &self.canonical_json
    }

    /// SHA-256 digest of the RFC 8785 canonical JSON bytes.
    pub const fn canonical_sha256(&self) -> [u8; SHA256_LEN] {
        self.canonical_sha256
    }

    /// The executor-created provenance (parser id, version, digests, length, steps, media type).
    pub fn provenance(&self) -> &Provenance {
        &self.provenance
    }

    /// Ordered per-stage provenance chain when this document was validated from a multi-stage
    /// pipeline, or empty for single-parser documents.
    pub fn stages(&self) -> &[StageProvenance] {
        &self.stages
    }

    /// Builds a deterministic envelope `ext` [`Object`] ready for [`crate::envelope::EnvelopeDraft::ext`].
    ///
    /// Carries `parserId`, `parserVersion`, `inputSha256`, `configSha256`, `outputSha256`, and
    /// `inputLen`, plus a `"stages"` array when this document was produced by a multi-stage
    /// pipeline. Enforces canonical byte size `<= max_ext_bytes`.
    ///
    /// # Errors
    /// Returns [`ParseValidationError::Codec`] if canonical encoding exceeds `max_ext_bytes` (or
    /// `max_ext_bytes == 0`), or [`ParseValidationError::Parser`] if any length/step count cannot
    /// be represented exactly as an IEEE-754 integer (`> 2^53 - 1`).
    pub fn provenance_ext_object(
        &self,
        max_ext_bytes: usize,
    ) -> Result<Object, ParseValidationError> {
        let input_len = u64::try_from(self.provenance.input_len())
            .map_err(|_| ParseValidationError::Parser(ParseError::InputTooLarge))?;
        check_safe_input_len(input_len)?;

        let mut ext = Object::new();
        ext.insert(
            String::from("parserId"),
            Value::String(String::from(self.provenance.parser_id())),
        );
        ext.insert(
            String::from("parserVersion"),
            Value::String(String::from(self.provenance.parser_version())),
        );
        ext.insert(
            String::from("inputSha256"),
            Value::String(hex_encode_lower(self.provenance.input_sha256())),
        );
        ext.insert(
            String::from("configSha256"),
            Value::String(hex_encode_lower(self.provenance.config_sha256())),
        );
        ext.insert(
            String::from("outputSha256"),
            Value::String(hex_encode_lower(self.provenance.output_sha256())),
        );
        ext.insert(String::from("inputLen"), Value::Number(input_len as f64));

        let max_depth = if self.stages.is_empty() {
            1
        } else {
            let mut stage_vals = Vec::with_capacity(self.stages.len());
            for stage in &self.stages {
                stage_vals.push(stage_provenance_to_value(stage)?);
            }
            ext.insert(String::from("stages"), Value::Array(stage_vals));
            3
        };

        let value = Value::Object(ext);
        let canon_opts = CanonOptions {
            max_bytes: Some(max_ext_bytes),
            max_depth,
            reject_floats: true,
        };
        let _ = canonicalize(&value, &canon_opts).map_err(ParseValidationError::Codec)?;
        match value {
            Value::Object(obj) => Ok(obj),
            _ => Err(ParseValidationError::Parser(ParseError::Internal)),
        }
    }

    /// Builds a deterministic envelope `ext` JSON object as a [`Value`], bounded by
    /// `max_ext_bytes`.
    ///
    /// # Errors
    /// Same as [`ValidatedDocument::provenance_ext_object`].
    pub fn provenance_ext(&self, max_ext_bytes: usize) -> Result<Value, ParseValidationError> {
        self.provenance_ext_object(max_ext_bytes).map(Value::Object)
    }

    /// Consumes the validated document and returns the strictly parsed [`Value`].
    pub fn into_value(self) -> Value {
        self.value
    }

    /// Splits into `(kind, value, canonical_bytes, provenance)`.
    pub fn into_parts(self) -> (String, Value, Vec<u8>, Provenance) {
        (
            self.kind,
            self.value,
            self.canonical_json.into_bytes(),
            self.provenance,
        )
    }
}

/// Strictly validates a [`ParseOutcome`] using explicit [`ValidationOptions`] (CRP-IP-004).
///
/// # Errors
/// Returns [`ParseValidationError::Codec`] if strict parsing or canonicalization fails, or
/// [`ParseValidationError::Parser`] if `options.schema_check` rejects the parsed document.
pub fn validate_parse_outcome_with(
    outcome: &ParseOutcome,
    options: &ValidationOptions<'_>,
) -> Result<ValidatedDocument, ParseValidationError> {
    let doc = outcome.document();
    let (value, canonical_json) = strict_parse_and_canonicalize(doc, &options.parse_options)?;
    if let Some(check) = options.schema_check {
        check(doc.kind(), &value).map_err(ParseValidationError::Parser)?;
    }
    Ok(ValidatedDocument::from_validated(
        doc.kind(),
        value,
        canonical_json,
        outcome.provenance().clone(),
        Vec::new(),
    ))
}

/// Strictly validates a [`ParseOutcome`] under `limits` (CRP-IP-004).
///
/// Re-parses `outcome.document().json()` with [`parse_strict_bytes`] (rejecting UTF-8 BOM,
/// invalid syntax, duplicate member names at any depth, lone surrogates, non-finite numbers, and
/// raw/depth/canonical size violations) and produces the RFC 8785 canonical JSON via a single call
/// to [`canonicalize`].
///
/// # Errors
/// Returns [`ParseValidationError::Codec`] if strict parsing or canonicalization fails under
/// `limits`.
pub fn validate_parse_outcome(
    outcome: &ParseOutcome,
    limits: &Limits,
) -> Result<ValidatedDocument, ParseValidationError> {
    validate_parse_outcome_with(outcome, &ValidationOptions::from_limits(limits))
}

/// Strictly validates a [`PipelineOutcome`] using explicit [`ValidationOptions`], preserving the
/// full ordered per-stage provenance chain on the returned [`ValidatedDocument`].
///
/// # Errors
/// Returns [`ParseValidationError::Codec`] if strict parsing or canonicalization of the final
/// stage output fails, or [`ParseValidationError::Parser`] if `options.schema_check` rejects it.
pub fn validate_pipeline_outcome(
    outcome: &PipelineOutcome,
    options: &ValidationOptions<'_>,
) -> Result<ValidatedDocument, ParseValidationError> {
    let doc = outcome.document();
    let (value, canonical_json) = strict_parse_and_canonicalize(doc, &options.parse_options)?;
    if let Some(check) = options.schema_check {
        check(doc.kind(), &value).map_err(ParseValidationError::Parser)?;
    }
    Ok(ValidatedDocument::from_validated(
        doc.kind(),
        value,
        canonical_json,
        outcome.provenance().clone(),
        outcome.stages().to_vec(),
    ))
}

/// Runs `parser` via [`run_parser`] (using [`classrupted_crypto::sha256`] for provenance) and
/// immediately validates its output through [`validate_parse_outcome`] (CRP-IP-004).
///
/// # Errors
/// Returns [`ParseValidationError::Parser`] if the parser or executor fails, or
/// [`ParseValidationError::Codec`] if the parser's output fails strict JSON parsing or
/// canonicalization under `protocol_limits`.
pub fn run_and_validate_parser<P: Parser + ?Sized>(
    parser: &P,
    request: &ParseRequest<'_>,
    parse_limits: &ParseLimits,
    protocol_limits: &Limits,
    clock: &mut dyn ParseClock,
) -> Result<ValidatedDocument, ParseValidationError> {
    let outcome = run_parser(
        parser,
        request,
        parse_limits,
        clock,
        &classrupted_crypto::sha256,
    )
    .map_err(ParseValidationError::Parser)?;
    validate_parse_outcome(&outcome, protocol_limits)
}

/// Dispatches `parser_id` through `registry` using [`classrupted_crypto::sha256`] and strictly
/// validates its output using [`ValidationOptions`].
///
/// # Errors
/// Returns [`ParseValidationError::Parser`] or [`ParseValidationError::Codec`].
pub fn run_and_validate_registry_with<R: Registry + ?Sized>(
    registry: &R,
    parser_id: &str,
    request: &ParseRequest<'_>,
    parse_limits: &ParseLimits,
    validation: &ValidationOptions<'_>,
    clock: &mut dyn ParseClock,
) -> Result<ValidatedDocument, ParseValidationError> {
    let outcome = registry
        .parse(
            parser_id,
            request,
            parse_limits,
            clock,
            &classrupted_crypto::sha256,
        )
        .map_err(ParseValidationError::Parser)?;
    validate_parse_outcome_with(&outcome, validation)
}

/// Runs `stages` via [`run_pipeline`] (using [`classrupted_crypto::sha256`]) and strictly
/// validates the final stage output using [`ValidationOptions`].
///
/// Note: intermediate stage outputs are checked only by `check_json_bounds` before being fed to
/// subsequent stages; use [`run_and_validate_pipeline_strict`] to strictly parse every
/// intermediate stage output with [`parse_strict_bytes`] before any downstream stage executes.
///
/// # Errors
/// Returns [`ParseValidationError::Parser`] or [`ParseValidationError::Codec`].
pub fn run_and_validate_pipeline_with(
    stages: &[&dyn ParseStage],
    request: &ParseRequest<'_>,
    pipeline_limits: &PipelineLimits,
    validation: &ValidationOptions<'_>,
    clock: &mut dyn ParseClock,
) -> Result<ValidatedDocument, ParseValidationError> {
    let outcome = run_pipeline(
        stages,
        request,
        pipeline_limits,
        clock,
        &classrupted_crypto::sha256,
    )
    .map_err(ParseValidationError::Parser)?;
    validate_pipeline_outcome(&outcome, validation)
}

/// Runs `stages` under cumulative budgets and strictly validates **every** stage output
/// (intermediate and final) with [`parse_strict_bytes`] and [`canonicalize`] immediately after
/// each stage completes and **before** the next stage executes (CRP-IP-004).
///
/// Closes the intermediate-stage trust gap inside `classrupted-sdk` without adding any codec
/// dependency to `classrupted-parser-api` (preserving `CRP-IP-001`). `validation.schema_check`,
/// when set, is applied to the final stage's validated document.
///
/// # Errors
/// Returns [`ParseValidationError::Parser`] if any stage or limit check fails (or `schema_check`
/// rejects the final output), or [`ParseValidationError::Codec`] if any intermediate or final
/// stage emits malformed/non-canonicalizable JSON.
pub fn run_and_validate_pipeline_strict(
    stages: &[&dyn ParseStage],
    request: &ParseRequest<'_>,
    pipeline_limits: &PipelineLimits,
    validation: &ValidationOptions<'_>,
    clock: &mut dyn ParseClock,
) -> Result<ValidatedDocument, ParseValidationError> {
    let last_idx = stages.len().saturating_sub(1);
    let mut final_validated: Option<(Value, String)> = None;

    let outcome = run_pipeline_with_hook(
        stages,
        request,
        pipeline_limits,
        clock,
        &classrupted_crypto::sha256,
        |stage_idx, doc| -> Result<(), ParseValidationError> {
            let (value, canonical_json) =
                strict_parse_and_canonicalize(doc, &validation.parse_options)?;
            if stage_idx == last_idx {
                if let Some(check) = validation.schema_check {
                    check(doc.kind(), &value).map_err(ParseValidationError::Parser)?;
                }
                final_validated = Some((value, canonical_json));
            }
            Ok(())
        },
    )?;

    let (value, canonical_json) =
        final_validated.ok_or(ParseValidationError::Parser(ParseError::Internal))?;
    Ok(ValidatedDocument::from_validated(
        outcome.document().kind(),
        value,
        canonical_json,
        outcome.provenance().clone(),
        outcome.stages().to_vec(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use classrupted_parser_api::{StoppedClock, SyntheticParser, SYNTHETIC_MEDIA_TYPE};

    #[test]
    fn error_from_conversions_preserve_codes() {
        let pe = ParseValidationError::from(ParseError::InputTooLarge);
        assert_eq!(pe.error_code(), ErrorCode::PayloadTooLarge);
        assert_eq!(pe.reason(), "input_too_large");

        let ce = ParseValidationError::from(CodecError::DuplicateKey);
        assert_eq!(ce.error_code(), ErrorCode::ValidationFailed);
        assert_eq!(ce.reason(), "duplicate_key");
    }

    #[test]
    fn unit_smoke_synthetic_validate() {
        let req = ParseRequest::new(b"hello\n").with_media_type(SYNTHETIC_MEDIA_TYPE);
        let doc = run_and_validate_parser(
            &SyntheticParser::new(),
            &req,
            &ParseLimits::PROTOCOL_DEFAULT,
            &Limits::PROTOCOL_DEFAULT,
            &mut StoppedClock,
        );
        assert!(doc.is_ok());
    }

    #[test]
    fn safe_input_len_matches_js_max_safe_integer() {
        assert!(check_safe_input_len(9_007_199_254_740_991).is_ok());
        assert_eq!(
            check_safe_input_len(1u64 << 53),
            Err(ParseValidationError::Parser(ParseError::InputTooLarge))
        );
    }
}
