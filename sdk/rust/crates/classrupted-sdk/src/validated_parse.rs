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
    run_parser, run_pipeline, ParseClock, ParseError, ParseLimits, ParseOutcome, ParseRequest,
    ParseStage, Parser, PipelineLimits, Provenance, Registry, StageProvenance,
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

/// A parser output that has crossed the CRP-IP-004 host-side strict validation boundary.
///
/// Fields are private so a [`ValidatedDocument`] can only be constructed by
/// [`validate_parse_outcome`] (or [`ValidatedDocument::validate_strict`],
/// [`run_and_validate_parser`], [`ValidatedDocument::run_and_validate_registry`], or
/// [`ValidatedDocument::run_and_validate_pipeline`]), guaranteeing that its JSON was strictly parsed
/// with [`parse_strict_bytes`] (rejecting duplicate keys, lone surrogates, BOM, non-finite numbers,
/// and grammar errors) and canonicalized per RFC 8785 under [`Limits`].
#[derive(Clone, Debug, PartialEq)]
pub struct ValidatedDocument {
    kind: String,
    value: Value,
    canonical_json: String,
    canonical_sha256: [u8; SHA256_LEN],
    provenance: Provenance,
}

impl ValidatedDocument {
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
        if limits.max_envelope_bytes == 0 {
            return Err(ParseValidationError::Codec(CodecError::InvalidOption));
        }
        let doc = outcome.document();
        let parse_opts = ParseOptions {
            max_bytes: None,
            max_depth: limits.max_depth,
            max_raw_bytes: Some(limits.max_raw_bytes),
            reject_floats,
            bom: BomPolicy::Reject,
        };
        let value =
            parse_strict_bytes(doc.json(), &parse_opts).map_err(ParseValidationError::Codec)?;
        let canon_opts = CanonOptions {
            max_bytes: Some(limits.max_envelope_bytes),
            max_depth: limits.max_depth,
            reject_floats,
        };
        let canonical_json =
            canonicalize(&value, &canon_opts).map_err(ParseValidationError::Codec)?;
        schema_check(doc.kind(), &value).map_err(ParseValidationError::Parser)?;
        let canonical_sha256 = classrupted_crypto::sha256(canonical_json.as_bytes());
        Ok(ValidatedDocument {
            kind: String::from(doc.kind()),
            value,
            canonical_json,
            canonical_sha256,
            provenance: outcome.provenance().clone(),
        })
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
        let outcome = registry
            .parse(
                parser_id,
                request,
                parse_limits,
                clock,
                &classrupted_crypto::sha256,
            )
            .map_err(ParseValidationError::Parser)?;
        validate_parse_outcome(&outcome, protocol_limits)
    }

    /// Runs a multi-stage `stages` pipeline using [`classrupted_crypto::sha256`] and strictly
    /// validates the final output under `protocol_limits`, returning both the validated document
    /// and the ordered per-stage provenance chain.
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
        let outcome = run_pipeline(
            stages,
            request,
            pipeline_limits,
            clock,
            &classrupted_crypto::sha256,
        )
        .map_err(ParseValidationError::Parser)?;
        let stage_provs = outcome.stages().to_vec();
        let parse_outcome = outcome.into_parse_outcome();
        let validated = validate_parse_outcome(&parse_outcome, protocol_limits)?;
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

    /// Builds a deterministic envelope `ext` JSON object carrying `parserId`, `parserVersion`,
    /// `inputSha256`, `configSha256`, `outputSha256`, and `inputLen`, bounded by `max_ext_bytes`.
    ///
    /// # Errors
    /// Returns [`ParseValidationError::Codec`] if canonical encoding exceeds `max_ext_bytes` (or
    /// `max_ext_bytes == 0`), or [`ParseValidationError::Parser`] if `inputLen` cannot be
    /// represented exactly as an IEEE-754 integer (`> 2^53 - 1`).
    pub fn provenance_ext(&self, max_ext_bytes: usize) -> Result<Value, ParseValidationError> {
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

        let value = Value::Object(ext);
        let canon_opts = CanonOptions {
            max_bytes: Some(max_ext_bytes),
            max_depth: 1,
            reject_floats: true,
        };
        let _ = canonicalize(&value, &canon_opts).map_err(ParseValidationError::Codec)?;
        Ok(value)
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
    ValidatedDocument::validate_strict(outcome, limits, false, |_, _| Ok(()))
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
