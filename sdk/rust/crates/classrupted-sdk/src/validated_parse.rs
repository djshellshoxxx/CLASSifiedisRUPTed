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
    canonicalize, parse_strict_bytes, CanonOptions, CodecError, ParseOptions, Value,
};
use classrupted_parser_api::{
    run_parser, ParseClock, ParseError, ParseLimits, ParseOutcome, ParseRequest, Parser, Provenance,
};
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

/// A parser output that has crossed the CRP-IP-004 host-side strict validation boundary.
///
/// Fields are private so a [`ValidatedDocument`] can only be constructed by
/// [`validate_parse_outcome`] (or [`run_and_validate_parser`]), guaranteeing that its JSON was
/// strictly parsed with [`parse_strict_bytes`] (rejecting duplicate keys, lone surrogates, BOM,
/// non-finite numbers, and grammar errors) and canonicalized per RFC 8785 under [`Limits`].
#[derive(Clone, Debug, PartialEq)]
pub struct ValidatedDocument {
    kind: String,
    value: Value,
    canonical_json: String,
    provenance: Provenance,
}

impl ValidatedDocument {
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

    /// The executor-created provenance (parser id, version, SHA-256 and length of raw input).
    pub fn provenance(&self) -> &Provenance {
        &self.provenance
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
/// raw/depth/canonical size violations) and produces the RFC 8785 canonical JSON via
/// [`canonicalize`].
///
/// # Errors
/// Returns [`ParseValidationError::Codec`] if strict parsing or canonicalization fails under
/// `limits`.
pub fn validate_parse_outcome(
    outcome: &ParseOutcome,
    limits: &Limits,
) -> Result<ValidatedDocument, ParseValidationError> {
    let doc = outcome.document();
    let parse_opts = ParseOptions::from_limits(limits);
    let value = parse_strict_bytes(doc.json(), &parse_opts).map_err(ParseValidationError::Codec)?;
    let canon_opts = CanonOptions {
        max_bytes: Some(limits.max_envelope_bytes),
        max_depth: limits.max_depth,
        reject_floats: false,
    };
    let canonical_json = canonicalize(&value, &canon_opts).map_err(ParseValidationError::Codec)?;
    Ok(ValidatedDocument {
        kind: String::from(doc.kind()),
        value,
        canonical_json,
        provenance: outcome.provenance().clone(),
    })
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
}
