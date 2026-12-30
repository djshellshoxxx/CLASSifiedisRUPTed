//! Configurable, bounded multi-stage pipeline executor with per-stage digest provenance.
//!
//! Runs a statically supplied slice of [`ParseStage`] implementations under a single shared
//! [`ParseContext`] so step, time, and cooperative memory budgets accumulate across every stage.
//! Host-side label, output-size, UTF-8, and JSON structural bound checks execute after every
//! stage, and each stage's input/output SHA-256 digests are chained into [`StageProvenance`].

use crate::error::ParseError;
use crate::limits::{
    MemoryBudget, ParseClock, ParseContext, ParseLimits, DEFAULT_MAX_MEMORY_BYTES,
    DEFAULT_MAX_STAGES,
};
use crate::parser::{
    is_label, is_parser_id, is_version, normalize_media_type_essence, ParseOutcome, ParseRequest,
    Parser, Provenance, UntrustedDocument,
};
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;
use classrupted_types::limits::SHA256_LEN;

/// Declared role of a stage inside a multi-stage parsing pipeline.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum StageRole {
    /// Canonicalize or clean raw input bytes before extraction.
    Normalize,
    /// Extract structured fields from normalized input.
    Extract,
    /// Assign deterministic classification candidates or labels.
    Classify,
    /// Detect or suppress duplicate records using canonical keys.
    Deduplicate,
    /// Application-defined stage role.
    Custom,
}

impl StageRole {
    /// Stable lowercase role slug for diagnostics and logs.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Normalize => "normalize",
            Self::Extract => "extract",
            Self::Classify => "classify",
            Self::Deduplicate => "deduplicate",
            Self::Custom => "custom",
        }
    }
}

/// Input handed to a single [`ParseStage::process`] invocation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct StageInput<'a> {
    /// Raw input bytes for stage 0, or the previous stage's validated UTF-8 JSON bytes.
    pub bytes: &'a [u8],
    /// Normalized media-type essence (for stage 0, if supplied) or `Some("application/json")`
    /// for subsequent stages.
    pub media_type: Option<&'a str>,
    /// Opaque configuration bytes from the root [`ParseRequest`].
    pub config: &'a [u8],
    /// Zero-based index of the executing stage.
    pub stage_index: usize,
    /// Kind label emitted by the preceding stage, if `stage_index > 0`.
    pub previous_kind: Option<&'a str>,
}

/// Object-safe contract for one stage in a bounded multi-stage parsing pipeline.
pub trait ParseStage {
    /// Stable identifier, `[a-z0-9][a-z0-9._-]{0,63}`.
    fn id(&self) -> &str;

    /// Version label, ASCII graphic characters, at most 64 bytes.
    fn version(&self) -> &str;

    /// Declared role in the pipeline.
    fn role(&self) -> StageRole;

    /// Executes this stage against `input` under the shared cumulative budget `ctx`.
    ///
    /// # Errors
    /// Any [`ParseError`]; [`run_pipeline`] adds host-side checks after every stage.
    fn process(
        &self,
        input: &StageInput<'_>,
        ctx: &mut ParseContext<'_>,
    ) -> Result<UntrustedDocument, ParseError>;
}

/// Adapts any [`Parser`] into a [`ParseStage`] so existing parsers plug directly into
/// [`run_pipeline`] and [`run_pipeline_with_hook`].
///
/// On stage 0 (`input.stage_index == 0`), checks `parser.capabilities().media_types` when a media
/// type is present on the request. On every stage, enforces `parser.capabilities().max_input_bytes`
/// before delegating to [`Parser::parse`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ParserStageAdapter<P> {
    parser: P,
    role: StageRole,
}

impl<P> ParserStageAdapter<P> {
    /// Wraps `parser` as a pipeline stage with the given [`StageRole`].
    pub const fn new(parser: P, role: StageRole) -> Self {
        Self { parser, role }
    }

    /// Wraps `parser` as a [`StageRole::Extract`] pipeline stage.
    pub const fn extract(parser: P) -> Self {
        Self {
            parser,
            role: StageRole::Extract,
        }
    }

    /// Borrows the wrapped parser.
    pub const fn inner(&self) -> &P {
        &self.parser
    }

    /// Unwraps and returns the underlying parser.
    pub fn into_inner(self) -> P {
        self.parser
    }
}

impl<P: Parser> ParseStage for ParserStageAdapter<P> {
    fn id(&self) -> &str {
        self.parser.id()
    }

    fn version(&self) -> &str {
        self.parser.version()
    }

    fn role(&self) -> StageRole {
        self.role
    }

    fn process(
        &self,
        input: &StageInput<'_>,
        ctx: &mut ParseContext<'_>,
    ) -> Result<UntrustedDocument, ParseError> {
        let caps = self.parser.capabilities();
        if input.stage_index == 0 {
            if let Some(media_type) = input.media_type {
                if !caps.accepts_media_type(media_type) {
                    return Err(ParseError::UnsupportedMediaType);
                }
            }
        }
        if let Some(own_limit) = caps.max_input_bytes {
            if input.bytes.len() > own_limit {
                return Err(ParseError::InputTooLarge);
            }
        }
        let mut request = ParseRequest::new(input.bytes).with_config(input.config);
        if let Some(media_type) = input.media_type {
            request = request.with_media_type(media_type);
        }
        self.parser.parse(&request, ctx)
    }
}

/// Resource limits governing a multi-stage pipeline execution.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct PipelineLimits {
    /// Maximum number of stages allowed in one execution.
    pub max_stages: usize,
    /// Per-stage output/depth/node limits and cumulative step/time limits.
    pub parse_limits: ParseLimits,
    /// Cumulative cooperative working-memory budget across all stages.
    pub max_memory_bytes: usize,
}

impl PipelineLimits {
    /// Default pipeline limits.
    pub const PROTOCOL_DEFAULT: PipelineLimits = PipelineLimits {
        max_stages: DEFAULT_MAX_STAGES,
        parse_limits: ParseLimits::PROTOCOL_DEFAULT,
        max_memory_bytes: DEFAULT_MAX_MEMORY_BYTES,
    };

    /// Creates explicit pipeline limits.
    pub const fn new(
        max_stages: usize,
        parse_limits: ParseLimits,
        max_memory_bytes: usize,
    ) -> Self {
        Self {
            max_stages,
            parse_limits,
            max_memory_bytes,
        }
    }

    /// Sets [`PipelineLimits::max_stages`].
    #[must_use]
    pub const fn with_max_stages(mut self, max_stages: usize) -> Self {
        self.max_stages = max_stages;
        self
    }

    /// Sets [`PipelineLimits::parse_limits`].
    #[must_use]
    pub const fn with_parse_limits(mut self, parse_limits: ParseLimits) -> Self {
        self.parse_limits = parse_limits;
        self
    }

    /// Sets [`PipelineLimits::max_memory_bytes`].
    #[must_use]
    pub const fn with_max_memory_bytes(mut self, max_memory_bytes: usize) -> Self {
        self.max_memory_bytes = max_memory_bytes;
        self
    }

    /// Sets [`PipelineLimits::max_memory_bytes`] from a [`MemoryBudget`].
    #[must_use]
    pub const fn with_memory_budget(mut self, budget: MemoryBudget) -> Self {
        self.max_memory_bytes = budget.max_bytes();
        self
    }

    /// Returns the configured cumulative [`MemoryBudget`].
    pub const fn memory_budget(&self) -> MemoryBudget {
        MemoryBudget::new(self.max_memory_bytes)
    }
}

impl Default for PipelineLimits {
    fn default() -> Self {
        Self::PROTOCOL_DEFAULT
    }
}

/// Tamper-proof digest and budget record for one completed pipeline stage.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StageProvenance {
    stage_index: usize,
    stage_id: String,
    stage_version: String,
    role: StageRole,
    input_sha256: [u8; SHA256_LEN],
    output_sha256: [u8; SHA256_LEN],
    output_len: usize,
    output_kind: String,
    steps_charged: u64,
}

impl StageProvenance {
    /// Zero-based index of the stage.
    pub const fn stage_index(&self) -> usize {
        self.stage_index
    }

    /// Validated stage identifier.
    pub fn stage_id(&self) -> &str {
        &self.stage_id
    }

    /// Validated stage version.
    pub fn stage_version(&self) -> &str {
        &self.stage_version
    }

    /// Declared stage role.
    pub const fn role(&self) -> StageRole {
        self.role
    }

    /// SHA-256 of the exact bytes passed into this stage.
    pub const fn input_sha256(&self) -> &[u8; SHA256_LEN] {
        &self.input_sha256
    }

    /// SHA-256 of the exact UTF-8 JSON bytes emitted by this stage.
    pub const fn output_sha256(&self) -> &[u8; SHA256_LEN] {
        &self.output_sha256
    }

    /// Byte length of the stage output.
    pub const fn output_len(&self) -> usize {
        self.output_len
    }

    /// Validated kind label of the stage output.
    pub fn output_kind(&self) -> &str {
        &self.output_kind
    }

    /// Cooperative steps charged by this stage alone.
    pub const fn steps_charged(&self) -> u64 {
        self.steps_charged
    }
}

/// Result of a completed multi-stage pipeline execution.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PipelineOutcome {
    document: UntrustedDocument,
    provenance: Provenance,
    stages: Vec<StageProvenance>,
}

impl PipelineOutcome {
    /// Final untrusted document produced by the last stage.
    pub fn document(&self) -> &UntrustedDocument {
        &self.document
    }

    /// Aggregate provenance covering root input, config, final output, and cumulative steps.
    pub fn provenance(&self) -> &Provenance {
        &self.provenance
    }

    /// Ordered per-stage provenance chain.
    pub fn stages(&self) -> &[StageProvenance] {
        &self.stages
    }

    /// Splits into `(document, provenance, stages)`.
    pub fn into_parts(self) -> (UntrustedDocument, Provenance, Vec<StageProvenance>) {
        (self.document, self.provenance, self.stages)
    }

    /// Converts into a [`ParseOutcome`] suitable for host-side strict validation.
    pub fn into_parse_outcome(self) -> ParseOutcome {
        ParseOutcome::new(self.document, self.provenance)
    }
}

/// Executes `stages` sequentially under cumulative budgets, host-side output checks, and a
/// host-injected per-stage validation hook `on_stage_output` invoked immediately after each stage's
/// bound checks and **before** the next stage executes.
///
/// This enables a host (such as `classrupted-sdk`) to strictly re-parse every intermediate stage's
/// JSON output with `classrupted_codec::parse_strict_bytes` without this crate depending on any
/// codec (preserving `CRP-IP-001`).
///
/// # Errors
/// Returns `E` from any [`ParseError`] (converted via `From<ParseError>`) or from
/// `on_stage_output`.
pub fn run_pipeline_with_hook<D, V, E>(
    stages: &[&dyn ParseStage],
    request: &ParseRequest<'_>,
    limits: &PipelineLimits,
    clock: &mut dyn ParseClock,
    digest: &D,
    mut on_stage_output: V,
) -> Result<PipelineOutcome, E>
where
    D: Fn(&[u8]) -> [u8; SHA256_LEN],
    V: FnMut(usize, &UntrustedDocument) -> Result<(), E>,
    E: From<ParseError>,
{
    if stages.is_empty() {
        return Err(E::from(ParseError::InvalidConfig));
    }
    if stages.len() > limits.max_stages {
        return Err(E::from(ParseError::StageLimitExceeded));
    }
    let normalized_media = if let Some(raw_media) = request.media_type {
        Some(
            normalize_media_type_essence(raw_media)
                .ok_or_else(|| E::from(ParseError::UnsupportedMediaType))?,
        )
    } else {
        None
    };
    if request.bytes.len() > limits.parse_limits.max_input_bytes {
        return Err(E::from(ParseError::InputTooLarge));
    }

    let root_input_sha256 = digest(request.bytes);
    let config_sha256 = digest(request.config);
    let mut ctx =
        ParseContext::with_memory_budget(&limits.parse_limits, clock, limits.memory_budget());

    let mut prev_doc: Option<UntrustedDocument> = None;
    let mut prev_digest = root_input_sha256;
    let mut stage_provs = Vec::with_capacity(stages.len());
    let mut last_stage_id = String::new();
    let mut last_stage_version = String::new();

    for (idx, &stage) in stages.iter().enumerate() {
        let stage_id = String::from(stage.id());
        let stage_version = String::from(stage.version());
        let role = stage.role();
        if !is_parser_id(&stage_id) || !is_version(&stage_version) {
            return Err(E::from(ParseError::InvalidParserIdentity));
        }

        let stage_input = match &prev_doc {
            None => StageInput {
                bytes: request.bytes,
                media_type: normalized_media.as_deref(),
                config: request.config,
                stage_index: idx,
                previous_kind: None,
            },
            Some(doc) => StageInput {
                bytes: doc.json(),
                media_type: Some("application/json"),
                config: request.config,
                stage_index: idx,
                previous_kind: Some(doc.kind()),
            },
        };

        let steps_before = ctx.steps();
        let doc = stage.process(&stage_input, &mut ctx).map_err(E::from)?;
        let stage_steps = ctx.steps().saturating_sub(steps_before);

        if !is_label(doc.kind(), 64, b"._/-") {
            return Err(E::from(ParseError::InvalidOutput));
        }
        if doc.json().len() > limits.parse_limits.max_output_bytes {
            return Err(E::from(ParseError::OutputTooLarge));
        }
        if core::str::from_utf8(doc.json()).is_err() {
            return Err(E::from(ParseError::InvalidOutput));
        }
        doc.check_json_bounds(&limits.parse_limits)
            .map_err(E::from)?;
        if ctx.steps() > limits.parse_limits.max_steps {
            return Err(E::from(ParseError::StepBudgetExceeded));
        }
        if ctx.memory_bytes() > ctx.max_memory_bytes() {
            return Err(E::from(ParseError::MemoryBudgetExceeded));
        }
        ctx.check_time().map_err(E::from)?;
        if idx + 1 < stages.len() && doc.json().len() > limits.parse_limits.max_input_bytes {
            return Err(E::from(ParseError::InputTooLarge));
        }
        on_stage_output(idx, &doc)?;

        let output_sha256 = digest(doc.json());
        stage_provs.push(StageProvenance {
            stage_index: idx,
            stage_id: stage_id.clone(),
            stage_version: stage_version.clone(),
            role,
            input_sha256: prev_digest,
            output_sha256,
            output_len: doc.json().len(),
            output_kind: String::from(doc.kind()),
            steps_charged: stage_steps,
        });
        prev_digest = output_sha256;
        last_stage_id = stage_id;
        last_stage_version = stage_version;
        prev_doc = Some(doc);
    }

    let final_doc = prev_doc.ok_or_else(|| E::from(ParseError::Internal))?;
    let provenance = Provenance::new(
        last_stage_id,
        last_stage_version,
        root_input_sha256,
        request.bytes.len(),
        config_sha256,
        request.config.len(),
        prev_digest,
        final_doc.json().len(),
        ctx.steps(),
        normalized_media,
    );
    Ok(PipelineOutcome {
        document: final_doc,
        provenance,
        stages: stage_provs,
    })
}

/// Executes `stages` sequentially under cumulative budgets and host-side output enforcement after
/// every stage.
///
/// # Errors
/// * [`ParseError::InvalidConfig`] if `stages` is empty.
/// * [`ParseError::StageLimitExceeded`] if `stages.len() > limits.max_stages`.
/// * [`ParseError::UnsupportedMediaType`] if `request.media_type` is malformed.
/// * [`ParseError::InputTooLarge`] if `request.bytes.len() > limits.parse_limits.max_input_bytes`
///   or an intermediate stage output exceeds `limits.parse_limits.max_input_bytes`.
/// * Any [`ParseError`] produced by stage identity validation, stage execution, or host checks.
pub fn run_pipeline<D>(
    stages: &[&dyn ParseStage],
    request: &ParseRequest<'_>,
    limits: &PipelineLimits,
    clock: &mut dyn ParseClock,
    digest: &D,
) -> Result<PipelineOutcome, ParseError>
where
    D: Fn(&[u8]) -> [u8; SHA256_LEN],
{
    run_pipeline_with_hook(stages, request, limits, clock, digest, |_, _| {
        Ok::<(), ParseError>(())
    })
}

/// Deterministic synthetic normalization stage for tests and examples (CRP-IP-002, CRP-IP-008).
///
/// Performs no real-format parsing: trims outer ASCII whitespace, normalizes CRLF/CR line endings
/// to LF, and emits `{"lines":L,"normalizedBytes":N}` as kind `"synthetic.normalized/v1"`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SyntheticNormalizeStage;

impl SyntheticNormalizeStage {
    /// Creates a synthetic normalization stage.
    pub const fn new() -> Self {
        Self
    }
}

impl ParseStage for SyntheticNormalizeStage {
    fn id(&self) -> &str {
        "synthetic.normalize"
    }

    fn version(&self) -> &str {
        "1.0.0"
    }

    fn role(&self) -> StageRole {
        StageRole::Normalize
    }

    fn process(
        &self,
        input: &StageInput<'_>,
        ctx: &mut ParseContext<'_>,
    ) -> Result<UntrustedDocument, ParseError> {
        ctx.charge(u64::try_from(input.bytes.len()).unwrap_or(u64::MAX))?;
        ctx.charge_memory(input.bytes.len())?;
        ctx.check_depth(1)?;
        ctx.check_nodes(3)?;
        if input.bytes.is_empty() {
            return Err(ParseError::InvalidInput);
        }
        let text = core::str::from_utf8(input.bytes).map_err(|_| ParseError::InvalidInput)?;
        let trimmed = text.trim_matches(|c: char| c.is_ascii_whitespace());
        if trimmed.is_empty() {
            return Err(ParseError::InvalidInput);
        }
        let mut normalized = String::with_capacity(trimmed.len());
        let mut chars = trimmed.chars().peekable();
        while let Some(ch) = chars.next() {
            if ch == '\r' {
                if chars.peek() == Some(&'\n') {
                    let _ = chars.next();
                }
                normalized.push('\n');
            } else {
                normalized.push(ch);
            }
        }
        let lines = normalized.bytes().filter(|&b| b == b'\n').count() + 1;
        let json = format!(
            r#"{{"lines":{lines},"normalizedBytes":{}}}"#,
            normalized.len()
        );
        ctx.check_output_bytes(json.len())?;
        Ok(UntrustedDocument::new(
            "synthetic.normalized/v1",
            json.into_bytes(),
        ))
    }
}
