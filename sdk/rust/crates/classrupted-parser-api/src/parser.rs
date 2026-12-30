//! The parser contract: the trait, its plain-data input and output types, and the host-side
//! executor that enforces the contract around a call.

use crate::error::ParseError;
use crate::limits::{MemoryBudget, ParseClock, ParseContext, ParseLimits};
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;
use classrupted_types::limits::SHA256_LEN;
use core::fmt;

/// A validated, lowercase RFC 6838 media-type essence (`type/subtype`, parameters stripped).
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct MediaType(String);

impl MediaType {
    /// Parses and normalizes a media type string into its lowercase essence.
    ///
    /// Returns `None` if `raw` contains control characters, lacks a single `/`, or violates
    /// restricted-name token syntax (`[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}`).
    pub fn parse(raw: &str) -> Option<Self> {
        normalize_media_type_essence(raw).map(Self)
    }

    /// The canonical lowercase `type/subtype` essence.
    pub fn essence(&self) -> &str {
        &self.0
    }

    /// Whether `raw` normalizes to the same media-type essence.
    pub fn matches(&self, raw: &str) -> bool {
        normalize_media_type_essence(raw).as_deref() == Some(self.0.as_str())
    }
}

impl fmt::Display for MediaType {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

fn is_media_name(part: &str) -> bool {
    let mut bytes = part.bytes();
    let first_ok = bytes.next().is_some_and(|b| b.is_ascii_alphanumeric());
    first_ok
        && part.len() <= 127
        && bytes.all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(
                    b,
                    b'!' | b'#' | b'$' | b'&' | b'^' | b'_' | b'.' | b'+' | b'-'
                )
        })
}

/// Normalizes a media type to its ASCII-lowercase `type/subtype` essence by stripping any `;params`
/// suffix and trimming HTTP optional whitespace (`' '`, `'\t'`).
///
/// Rejects control characters anywhere in `raw`, missing or duplicate `/`, empty parts, and
/// non-token characters.
pub fn normalize_media_type_essence(raw: &str) -> Option<String> {
    if raw.bytes().any(|b| (b < 0x20 && b != b'\t') || b == 0x7f) {
        return None;
    }
    let essence = raw
        .split(';')
        .next()
        .unwrap_or(raw)
        .trim_matches(|c| c == ' ' || c == '\t');
    let (ty, sub) = essence.split_once('/')?;
    if !is_media_name(ty) || !is_media_name(sub) {
        return None;
    }
    Some(format!(
        "{}/{}",
        ty.to_ascii_lowercase(),
        sub.to_ascii_lowercase()
    ))
}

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

impl Capabilities {
    /// Returns `true` if `media_type` is well-formed and matches one of
    /// [`Capabilities::media_types`] by normalized essence (case-insensitive, `;params` ignored).
    pub fn accepts_media_type(&self, media_type: &str) -> bool {
        let Some(target) = normalize_media_type_essence(media_type) else {
            return false;
        };
        self.media_types.iter().any(|allowed| {
            normalize_media_type_essence(allowed).as_deref() == Some(target.as_str())
        })
    }
}

/// The input of one parse: bytes, optional media type, opaque configuration. The result must be a
/// pure function of this and the limits (CRP-IP-003).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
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
/// **Untrusted** (CRP-IP-004): [`run_parser`] checks the output size, the label syntax, that the text
/// is valid UTF-8 and, with [`UntrustedDocument::check_json_bounds`], the nesting depth and node count.
/// None of that is JSON validation. The host MUST still re-validate the text with the strict codec
/// (`classrupted_codec::parse_strict_bytes`, which this crate cannot depend on) and the protocol limits
/// before it signs, hashes, stores or transmits anything derived from it; a parser's claim that the
/// output is valid has no effect.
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

    /// Checks the nesting depth and the node count of the JSON text against `limits.max_depth` and
    /// `limits.max_nodes` without trusting the parser to have done so ([`run_parser`] calls this on every
    /// result, after the size check).
    ///
    /// This is a **bound check, not a JSON validator**: one pass over the bytes, no allocation, no
    /// recursion (so a 100 000-level document cannot exhaust the stack or the heap), and no judgement on
    /// whether the text is well-formed. Strict validation (grammar, duplicate names, number rules,
    /// canonical limits) is the host's job with `classrupted_codec::parse_strict_bytes`.
    ///
    /// * **Depth** is the number of containers open at the same time (`[` and `{`); a container opened at
    ///   depth `d` is rejected when `d > max_depth`, the same rule as `ParseContext::check_depth` and the
    ///   strict codec. A scalar document has depth 0. Closers never take the depth below 0.
    /// * **Nodes** are JSON values: every container, every string that is not an object member name,
    ///   and every bare scalar token (number, `true`, `false`, `null`). A string followed by `:` (after
    ///   optional whitespace) is a member name and is not counted. A document is rejected when the count
    ///   exceeds `max_nodes`.
    /// * Brackets, quotes and colons inside string literals are text; a backslash escapes the next byte,
    ///   so `\"` does not end a string. An unterminated string runs to the end of the input.
    /// * An empty or whitespace-only document passes.
    ///
    /// The checks run in document order and the first violation is returned; at a container opener the
    /// depth is checked before the node count.
    ///
    /// # Errors
    /// [`ParseError::DepthExceeded`] or [`ParseError::NodeLimitExceeded`].
    pub fn check_json_bounds(&self, limits: &ParseLimits) -> Result<(), ParseError> {
        scan_json_bounds(&self.json, limits.max_depth, limits.max_nodes)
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
    config_sha256: [u8; SHA256_LEN],
    config_len: usize,
    output_sha256: [u8; SHA256_LEN],
    output_len: usize,
    steps_charged: u64,
    media_type: Option<String>,
}

impl Provenance {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn new(
        parser_id: String,
        parser_version: String,
        input_sha256: [u8; SHA256_LEN],
        input_len: usize,
        config_sha256: [u8; SHA256_LEN],
        config_len: usize,
        output_sha256: [u8; SHA256_LEN],
        output_len: usize,
        steps_charged: u64,
        media_type: Option<String>,
    ) -> Self {
        Self {
            parser_id,
            parser_version,
            input_sha256,
            input_len,
            config_sha256,
            config_len,
            output_sha256,
            output_len,
            steps_charged,
            media_type,
        }
    }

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

    /// SHA-256 of the exact configuration bytes (computed by the host before the parser ran).
    pub fn config_sha256(&self) -> &[u8; SHA256_LEN] {
        &self.config_sha256
    }

    /// Length of the configuration bytes.
    pub fn config_len(&self) -> usize {
        self.config_len
    }

    /// SHA-256 of the untrusted document JSON bytes emitted by the parser or final pipeline stage.
    pub fn output_sha256(&self) -> &[u8; SHA256_LEN] {
        &self.output_sha256
    }

    /// Length of the emitted document JSON bytes.
    pub fn output_len(&self) -> usize {
        self.output_len
    }

    /// Total cooperative steps charged across the parse or pipeline.
    pub fn steps_charged(&self) -> u64 {
        self.steps_charged
    }

    /// Normalized lowercase media-type essence from the request, if one was supplied.
    pub fn media_type(&self) -> Option<&str> {
        self.media_type.as_deref()
    }
}

/// A complete parse result with its provenance.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParseOutcome {
    document: UntrustedDocument,
    provenance: Provenance,
}

impl ParseOutcome {
    pub(crate) fn new(document: UntrustedDocument, provenance: Provenance) -> Self {
        Self {
            document,
            provenance,
        }
    }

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
/// complete result or a [`ParseError`], MUST NOT panic (the executor [`run_parser`] does not catch a
/// panic), and MUST honour the limits it sees through the [`ParseContext`] (CRP-IP-005,
/// CRP-IP-006). The trait is object safe; whether to dispatch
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

pub(crate) fn is_label(s: &str, max: usize, extra: &[u8]) -> bool {
    !s.is_empty()
        && s.len() <= max
        && s.bytes().any(|b| b.is_ascii_alphanumeric())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || extra.contains(&b))
}

pub(crate) fn is_parser_id(s: &str) -> bool {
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

pub(crate) fn is_version(s: &str) -> bool {
    !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_graphic())
}

/// JSON structural whitespace.
const fn is_json_space(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | b'\r')
}

/// Bytes that end a bare scalar token (number, `true`, `false`, `null`, or garbage).
const fn ends_bare_token(b: u8) -> bool {
    is_json_space(b) || matches!(b, b',' | b':' | b'[' | b']' | b'{' | b'}' | b'"')
}

/// The scan behind [`UntrustedDocument::check_json_bounds`]: iterative, allocation-free, linear.
fn scan_json_bounds(bytes: &[u8], max_depth: usize, max_nodes: usize) -> Result<(), ParseError> {
    let mut depth = 0_usize;
    let mut nodes = 0_usize;
    let mut i = 0_usize;
    while let Some(&b) = bytes.get(i) {
        match b {
            b'{' | b'[' => {
                depth = depth.saturating_add(1);
                if depth > max_depth {
                    return Err(ParseError::DepthExceeded);
                }
                nodes = nodes.saturating_add(1);
                if nodes > max_nodes {
                    return Err(ParseError::NodeLimitExceeded);
                }
                i += 1;
            }
            b'}' | b']' => {
                depth = depth.saturating_sub(1);
                i += 1;
            }
            b'"' => {
                // one string literal: a backslash escapes the next byte; unterminated runs to the end
                let mut j = i + 1;
                while let Some(&c) = bytes.get(j) {
                    j += if c == b'\\' { 2 } else { 1 };
                    if c == b'"' {
                        break;
                    }
                }
                let j = j.min(bytes.len());
                // a string followed by `:` is an object member name, not a value
                let mut k = j;
                while bytes.get(k).copied().is_some_and(is_json_space) {
                    k += 1;
                }
                if bytes.get(k) != Some(&b':') {
                    nodes = nodes.saturating_add(1);
                    if nodes > max_nodes {
                        return Err(ParseError::NodeLimitExceeded);
                    }
                }
                i = j;
            }
            b',' | b':' => i += 1,
            _ if is_json_space(b) => i += 1,
            _ => {
                // a bare scalar token
                nodes = nodes.saturating_add(1);
                if nodes > max_nodes {
                    return Err(ParseError::NodeLimitExceeded);
                }
                while bytes.get(i).copied().is_some_and(|c| !ends_bare_token(c)) {
                    i += 1;
                }
            }
        }
    }
    Ok(())
}

/// Runs `parser` under the host's enforcement. This is the only way to obtain a [`ParseOutcome`]:
/// provenance is created here, never by the parser.
///
/// Order of checks: parser identity (`id()` and `version()` are each read **once**, and the validated
/// copies are what [`Provenance`] publishes, so a stateful parser cannot present one identity to the
/// validation and another to the provenance); media type; input length (`min(limits, capabilities)`);
/// input and config digests (computed **before** the parser runs); the parser; output kind label,
/// size (`limits.max_output_bytes`), and UTF-8; output nesting depth and node count
/// ([`UntrustedDocument::check_json_bounds`], `limits.max_depth` / `limits.max_nodes`); finally the
/// time budget once more, so a parser that overran its budget without charging it still yields
/// [`ParseError::TimeBudgetExceeded`] and no result; then the output digest.
///
/// # What is enforced by the host and what is cooperative
///
/// * **Enforced here, whatever the parser does:** input size, output size, label, UTF-8, depth and
///   node count of the returned document, the final time check.
/// * **Cooperative:** `max_steps` and `time_budget_ms` are checked only when the parser calls
///   [`ParseContext::charge`] / [`ParseContext::check_time`] (and once more after it returns). A safe
///   synchronous function cannot be preempted: a parser that never charges and never returns, or that
///   burns CPU without charging, is detected (time budget, with an injected clock that advances) only
///   after it returns, if at all. Hosts that run parsers they do not trust MUST put them behind a
///   process, thread or WebAssembly boundary with its own resource and wall-clock limits
///   (CRP-IP-007, CRP-IP-012). Likewise the depth and node limits bound what the parser may *return*,
///   not the memory it uses while working.
/// * **Not done here:** JSON validation. The host re-parses the document with the strict codec
///   (CRP-IP-004) before using it.
/// * **Not caught here:** panics. `run_parser` contains no `catch_unwind` (this crate is `no_std`),
///   so a parser that panics unwinds through `run_parser` into the host, or aborts the process
///   under `panic = "abort"`; the "MUST NOT panic" of [`Parser`] is a requirement on the parser,
///   not something the executor turns into a [`ParseError`] (CRP-IP-006). A host that has to
///   survive a faulty parser isolates it as above (process, thread or WebAssembly boundary).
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
    run_checked_with_memory_budget(
        parser,
        None,
        request,
        limits,
        MemoryBudget::PROTOCOL_DEFAULT,
        clock,
        digest,
    )
}

/// Runs `parser` under host enforcement with an explicit cooperative [`MemoryBudget`].
///
/// Identical to [`run_parser`], except the [`ParseContext`] handed to `parser` starts with
/// `memory_budget` instead of [`MemoryBudget::PROTOCOL_DEFAULT`].
///
/// # Errors
/// Any [`ParseError`], including [`ParseError::MemoryBudgetExceeded`] when cooperative memory
/// charges exceed `memory_budget.max_bytes()`.
pub fn run_parser_with_memory_budget<P, D>(
    parser: &P,
    request: &ParseRequest<'_>,
    limits: &ParseLimits,
    memory_budget: MemoryBudget,
    clock: &mut dyn ParseClock,
    digest: &D,
) -> Result<ParseOutcome, ParseError>
where
    P: Parser + ?Sized,
    D: Fn(&[u8]) -> [u8; SHA256_LEN],
{
    run_checked_with_memory_budget(parser, None, request, limits, memory_budget, clock, digest)
}

/// [`run_parser`] that additionally requires the parser's (single) `id()` read to equal `expected_id`:
/// used by the registry so the id it dispatched on is the id that ends up in the provenance.
pub(crate) fn run_checked<P, D>(
    parser: &P,
    expected_id: Option<&str>,
    request: &ParseRequest<'_>,
    limits: &ParseLimits,
    clock: &mut dyn ParseClock,
    digest: &D,
) -> Result<ParseOutcome, ParseError>
where
    P: Parser + ?Sized,
    D: Fn(&[u8]) -> [u8; SHA256_LEN],
{
    run_checked_with_memory_budget(
        parser,
        expected_id,
        request,
        limits,
        MemoryBudget::PROTOCOL_DEFAULT,
        clock,
        digest,
    )
}

fn run_checked_with_memory_budget<P, D>(
    parser: &P,
    expected_id: Option<&str>,
    request: &ParseRequest<'_>,
    limits: &ParseLimits,
    memory_budget: MemoryBudget,
    clock: &mut dyn ParseClock,
    digest: &D,
) -> Result<ParseOutcome, ParseError>
where
    P: Parser + ?Sized,
    D: Fn(&[u8]) -> [u8; SHA256_LEN],
{
    // One read of each, owned: validation, dispatch comparison and provenance all see the same values.
    let parser_id = String::from(parser.id());
    let parser_version = String::from(parser.version());
    if !is_parser_id(&parser_id)
        || !is_version(&parser_version)
        || expected_id.is_some_and(|expected| expected != parser_id)
    {
        return Err(ParseError::InvalidParserIdentity);
    }
    let capabilities = parser.capabilities();
    let normalized_media = if let Some(media_type) = request.media_type {
        let Some(essence) = normalize_media_type_essence(media_type) else {
            return Err(ParseError::UnsupportedMediaType);
        };
        if !capabilities.media_types.iter().any(|allowed| {
            normalize_media_type_essence(allowed).as_deref() == Some(essence.as_str())
        }) {
            return Err(ParseError::UnsupportedMediaType);
        }
        Some(essence)
    } else {
        None
    };
    let input_limit = capabilities
        .max_input_bytes
        .map_or(limits.max_input_bytes, |own| {
            own.min(limits.max_input_bytes)
        });
    if request.bytes.len() > input_limit {
        return Err(ParseError::InputTooLarge);
    }
    let input_sha256 = digest(request.bytes);
    let config_sha256 = digest(request.config);

    let mut ctx = ParseContext::with_memory_budget(limits, clock, memory_budget);
    let document = parser.parse(request, &mut ctx)?;

    if !is_label(document.kind(), 64, b"._/-") {
        return Err(ParseError::InvalidOutput);
    }
    if document.json().len() > limits.max_output_bytes {
        return Err(ParseError::OutputTooLarge);
    }
    if core::str::from_utf8(document.json()).is_err() {
        return Err(ParseError::InvalidOutput);
    }
    document.check_json_bounds(limits)?;
    if ctx.steps() > limits.max_steps {
        return Err(ParseError::StepBudgetExceeded);
    }
    if ctx.memory_bytes() > ctx.max_memory_bytes() {
        return Err(ParseError::MemoryBudgetExceeded);
    }
    ctx.check_time()?;

    let output_sha256 = digest(document.json());
    let output_len = document.json().len();

    Ok(ParseOutcome::new(
        document,
        Provenance::new(
            parser_id,
            parser_version,
            input_sha256,
            request.bytes.len(),
            config_sha256,
            request.config.len(),
            output_sha256,
            output_len,
            ctx.steps(),
            normalized_media,
        ),
    ))
}
