//! The closed set of parser failures and their mapping onto the common error catalogue.

use classrupted_types::ErrorCode;
use core::fmt;

/// Why a parse did not produce a result. A parser either returns a complete document or one of
/// these; it never returns a partial result (CRP-IP-006).
///
/// The type is `Copy` and carries **no text from the input**: no excerpts, no paths, no key
/// material (CRP-IP-006, CRP-SEC-071, CRP-SEC-075). The wire code is the *common* catalogue code
/// from [`ParseError::error_code`]; [`ParseError::reason`] is a stable lower-case slug for logs and
/// tests that tells the variants apart (several variants share one wire code).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum ParseError {
    /// The input is longer than the effective input limit.
    InputTooLarge,
    /// The output is longer than [`crate::ParseLimits::max_output_bytes`].
    OutputTooLarge,
    /// Nesting deeper than [`crate::ParseLimits::max_depth`].
    DepthExceeded,
    /// More nodes than [`crate::ParseLimits::max_nodes`].
    NodeLimitExceeded,
    /// More steps than [`crate::ParseLimits::max_steps`].
    StepBudgetExceeded,
    /// The injected clock reached [`crate::ParseLimits::time_budget_ms`].
    TimeBudgetExceeded,
    /// Cooperative memory accounting exceeded the configured memory budget.
    MemoryBudgetExceeded,
    /// A pipeline configuration or execution exceeded its maximum stage count.
    StageLimitExceeded,
    /// The requested media type is not one of the parser's [`crate::Capabilities::media_types`].
    UnsupportedMediaType,
    /// The input is not well-formed for this parser. Carries no detail by design.
    InvalidInput,
    /// Required fields or records were missing so no complete output could be produced.
    IncompleteInput,
    /// Competing interpretations could not be disambiguated within the configured policy.
    AmbiguousInput,
    /// The configuration bytes are not acceptable to this parser.
    InvalidConfig,
    /// The parser returned something the contract does not allow (bad kind label, non-UTF-8 text).
    InvalidOutput,
    /// The parser declared an id or version that is not a valid label.
    InvalidParserIdentity,
    /// No parser with the requested id is registered.
    UnknownParser,
    /// A bug or an unrecoverable condition inside the parser. Carries no detail by design.
    Internal,
}

impl ParseError {
    /// The common error-catalogue code to report. Mapping (Proposed, see the crate docs):
    ///
    /// | Variant | Code |
    /// |---|---|
    /// | `InputTooLarge`, `OutputTooLarge`, `DepthExceeded`, `NodeLimitExceeded`, `StepBudgetExceeded`, `TimeBudgetExceeded`, `MemoryBudgetExceeded`, `StageLimitExceeded` | `PAYLOAD_TOO_LARGE` |
    /// | `UnsupportedMediaType`, `InvalidInput`, `IncompleteInput`, `AmbiguousInput`, `InvalidConfig` | `VALIDATION_FAILED` |
    /// | `UnknownParser` | `NOT_FOUND` |
    /// | `InvalidOutput`, `InvalidParserIdentity`, `Internal` | `INTERNAL` |
    pub const fn error_code(self) -> ErrorCode {
        match self {
            ParseError::InputTooLarge
            | ParseError::OutputTooLarge
            | ParseError::DepthExceeded
            | ParseError::NodeLimitExceeded
            | ParseError::StepBudgetExceeded
            | ParseError::TimeBudgetExceeded
            | ParseError::MemoryBudgetExceeded
            | ParseError::StageLimitExceeded => ErrorCode::PayloadTooLarge,
            ParseError::UnsupportedMediaType
            | ParseError::InvalidInput
            | ParseError::IncompleteInput
            | ParseError::AmbiguousInput
            | ParseError::InvalidConfig => ErrorCode::ValidationFailed,
            ParseError::UnknownParser => ErrorCode::NotFound,
            ParseError::InvalidOutput
            | ParseError::InvalidParserIdentity
            | ParseError::Internal => ErrorCode::Internal,
        }
    }

    /// A stable lower-case slug naming the variant, for logs and tests (not a wire code).
    pub const fn reason(self) -> &'static str {
        match self {
            ParseError::InputTooLarge => "input_too_large",
            ParseError::OutputTooLarge => "output_too_large",
            ParseError::DepthExceeded => "depth_exceeded",
            ParseError::NodeLimitExceeded => "node_limit_exceeded",
            ParseError::StepBudgetExceeded => "step_budget_exceeded",
            ParseError::TimeBudgetExceeded => "time_budget_exceeded",
            ParseError::MemoryBudgetExceeded => "memory_budget_exceeded",
            ParseError::StageLimitExceeded => "stage_limit_exceeded",
            ParseError::UnsupportedMediaType => "unsupported_media_type",
            ParseError::InvalidInput => "invalid_input",
            ParseError::IncompleteInput => "incomplete_input",
            ParseError::AmbiguousInput => "ambiguous_input",
            ParseError::InvalidConfig => "invalid_config",
            ParseError::InvalidOutput => "invalid_output",
            ParseError::InvalidParserIdentity => "invalid_parser_identity",
            ParseError::UnknownParser => "unknown_parser",
            ParseError::Internal => "internal",
        }
    }

    /// Every variant, for exhaustive tests of the mapping.
    pub const ALL: &'static [ParseError] = &[
        ParseError::InputTooLarge,
        ParseError::OutputTooLarge,
        ParseError::DepthExceeded,
        ParseError::NodeLimitExceeded,
        ParseError::StepBudgetExceeded,
        ParseError::TimeBudgetExceeded,
        ParseError::MemoryBudgetExceeded,
        ParseError::StageLimitExceeded,
        ParseError::UnsupportedMediaType,
        ParseError::InvalidInput,
        ParseError::IncompleteInput,
        ParseError::AmbiguousInput,
        ParseError::InvalidConfig,
        ParseError::InvalidOutput,
        ParseError::InvalidParserIdentity,
        ParseError::UnknownParser,
        ParseError::Internal,
    ];
}

impl fmt::Display for ParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "parse failed: {} ({})", self.reason(), self.error_code())
    }
}

impl core::error::Error for ParseError {}
