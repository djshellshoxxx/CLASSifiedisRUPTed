//! The parser contract: the trait, its plain-data input and output types, and the host-side
//! executor that enforces the contract around a call.

use crate::error::ParseError;
use crate::limits::{ParseClock, ParseContext, ParseLimits};
use alloc::string::String;
use alloc::vec::Vec;
use classrupted_types::limits::SHA256_LEN;

/// What a parser can read. Static data, so a registry can list it without running anything.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Capabilities {
    /// Media types the parser accepts (e.g. `"application/x-example"`). A request that names a type
    /// outside this list is rejected by the executor with [`ParseError::UnsupportedMediaType`]; a
    /// request without a media type is passed through (the parser may sniff).
    pub media_types: &'static [&'static str],
    /// The parser's own input bound, if smaller than the host's: the effective limit is the minimum
    /// of the two.
    pub max_input_bytes: Option<usize>,
}

/// The input of one parse: bytes, optional media type, opaque configuration. The result must be a
/// pure function of this and the limits (CRP-IP-003).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ParseRequest<'a> {
    /// The external bytes to parse. Untrusted.
    pub bytes: &'a [u8],
    /// The media type the caller claims, if any.
    pub media_type: Option<&'a str>,
    /// Parser-specific configuration, opaque to the host (empty if none). Must not contain secrets
    /// (CRP-IP-007).
    pub config: &'a [u8],
}

impl<'a> ParseRequest<'a> {
    /// A request for `bytes` with no media type and no configuration.
    pub const fn new(bytes: &'a [u8]) -> Self {
        Self {
            bytes,
            media_type: None,
            config: &[],
        }
    }

    /// Sets the media type.
    #[must_use]
    pub const fn with_media_type(mut self, media_type: &'a str) -> Self {
        self.media_type = Some(media_type);
        self
    }

    /// Sets the configuration bytes.
    #[must_use]
    pub const fn with_config(mut self, config: &'a [u8]) -> Self {
        self.config = config;
        self
    }
}

/// What a parser returns: a kind label and UTF-8 JSON text.
///
/// **Untrusted** (CRP-IP-004): this crate checks only the output size, the label syntax and that
/// the text is valid UTF-8. The SDK re-validates the text with the strict codec and the protocol
/// limits before it signs, hashes, stores or transmits anything derived from it; a parser's claim
/// that the output is valid has no effect.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UntrustedDocument {
    kind: String,
    json: Vec<u8>,
}

impl UntrustedDocument {
    /// A document of the given kind. `kind` is a short ASCII label naming the shape of the JSON,
    /// `[A-Za-z0-9._/-]{1,64}` (e.g. `"synthetic/v1"`); it is checked by the executor.
    pub fn new(kind: impl Into<String>, json: impl Into<Vec<u8>>) -> Self {
        Self {
            kind: kind.into(),
            json: json.into(),
        }
    }

    /// The kind label.
    pub fn kind(&self) -> &str {
        &self.kind
    }

    /// The JSON text, not yet validated.
    pub fn json(&self) -> &[u8] {
        &self.json
    }

    /// Splits into `(kind, json)`.
    pub fn into_parts(self) -> (String, Vec<u8>) {
        (self.kind, self.json)
    }
}

/// Where a document came from: created by the executor only, so a parser cannot forge it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Provenance {
    parser_id: String,
    parser_version: String,
    input_sha256: [u8; SHA256_LEN],
    input_len: usize,
}

impl Provenance {
    /// The parser's id.
    pub fn parser_id(&self) -> &str {
        &self.parser_id
    }

    /// The parser's version.
    pub fn parser_version(&self) -> &str {
        &self.parser_version
    }

    /// SHA-256 of the exact input bytes (computed by the host with the digest it injected, before
    /// the parser ran).
    pub fn input_sha256(&self) -> &[u8; SHA256_LEN] {
        &self.input_sha256
    }

    /// Length of the input in bytes.
    pub fn input_len(&self) -> usize {
        self.input_len
    }
}

/// A complete parse result with its provenance.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParseOutcome {
    document: UntrustedDocument,
    provenance: Provenance,
}

impl ParseOutcome {
    /// The untrusted document.
    pub fn document(&self) -> &UntrustedDocument {
        &self.document
    }

    /// The provenance.
    pub fn provenance(&self) -> &Provenance {
        &self.provenance
    }

    /// Splits into the document and the provenance.
    pub fn into_parts(self) -> (UntrustedDocument, Provenance) {
        (self.document, self.provenance)
    }
}

/// The contract every parser implements, whoever owns it: a proprietary component outside this
/// repository, an open-source one, a third-party one, or the [`crate::SyntheticParser`].
///
/// An implementation MUST be a pure function of `(request, limits)` (CRP-IP-003): no network, file
/// or environment access, no wall clock or randomness, no global mutable state. It MUST return a
/// complete result or a [`ParseError`], MUST NOT panic, and MUST honour the limits it sees through
/// the [`ParseContext`] (CRP-IP-005, CRP-IP-006). The trait is object safe; whether to dispatch
/// statically (see [`crate::Registry`]) or dynamically is the host's choice.
pub trait Parser {
    /// Stable identifier, `[a-z0-9][a-z0-9._-]{0,63}` (e.g. `"acme.invoice"`).
    fn id(&self) -> &str;

    /// Version label of the implementation, ASCII graphic characters, at most 64 bytes.
    fn version(&self) -> &str;

    /// What the parser accepts.
    fn capabilities(&self) -> Capabilities;

    /// Parses `request`. Budgets are charged through `ctx`.
    ///
    /// # Errors
    /// Any [`ParseError`]; the executor [`run_parser`] adds the host-side checks.
    fn parse(
        &self,
        request: &ParseRequest<'_>,
        ctx: &mut ParseContext<'_>,
    ) -> Result<UntrustedDocument, ParseError>;
}

fn is_label(s: &str, max: usize, extra: &[u8]) -> bool {
    !s.is_empty()
        && s.len() <= max
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || extra.contains(&b))
}

fn is_parser_id(s: &str) -> bool {
    let starts_ok = s
        .bytes()
        .next()
        .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit());
    starts_ok
        && s.len() <= 64
        && s.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-')
        })
}

fn is_version(s: &str) -> bool {
    !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_graphic())
}

/// Runs `parser` under the host's enforcement. This is the only way to obtain a [`ParseOutcome`]:
/// provenance is created here, never by the parser.
///
/// Order of checks: parser identity; media type; input length (`min(limits, capabilities)`); input
/// digest (computed **before** the parser runs); the parser; output kind label, UTF-8 and size
/// (`limits.max_output_bytes`); finally the time budget once more, so a parser that overran its
/// budget without charging it still yields [`ParseError::TimeBudgetExceeded`] and no result.
///
/// `digest` is injected because this crate depends only on `classrupted-types`: hosts pass
/// `classrupted_crypto::sha256`. It MUST be SHA-256; the crate cannot check that.
///
/// # Errors
/// Any [`ParseError`].
pub fn run_parser<P, D>(
    parser: &P,
    request: &ParseRequest<'_>,
    limits: &ParseLimits,
    clock: &mut dyn ParseClock,
    digest: &D,
) -> Result<ParseOutcome, ParseError>
where
    P: Parser + ?Sized,
    D: Fn(&[u8]) -> [u8; SHA256_LEN],
{
    if !is_parser_id(parser.id()) || !is_version(parser.version()) {
        return Err(ParseError::InvalidParserIdentity);
    }
    let capabilities = parser.capabilities();
    if let Some(media_type) = request.media_type {
        if !capabilities.media_types.contains(&media_type) {
            return Err(ParseError::UnsupportedMediaType);
        }
    }
    let input_limit = capabilities
        .max_input_bytes
        .map_or(limits.max_input_bytes, |own| {
            own.min(limits.max_input_bytes)
        });
    if request.bytes.len() > input_limit {
        return Err(ParseError::InputTooLarge);
    }
    let input_sha256 = digest(request.bytes);

    let mut ctx = ParseContext::new(limits, clock);
    let document = parser.parse(request, &mut ctx)?;

    if !is_label(document.kind(), 64, b"._/-") || core::str::from_utf8(document.json()).is_err() {
        return Err(ParseError::InvalidOutput);
    }
    if document.json().len() > limits.max_output_bytes {
        return Err(ParseError::OutputTooLarge);
    }
    ctx.check_time()?;

    Ok(ParseOutcome {
        document,
        provenance: Provenance {
            parser_id: String::from(parser.id()),
            parser_version: String::from(parser.version()),
            input_sha256,
            input_len: request.bytes.len(),
        },
    })
}
