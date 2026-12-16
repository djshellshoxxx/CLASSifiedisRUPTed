//! Failures of the local matcher.
//!
//! The TypeScript matcher returns `err(appError(CODE))` with one of four common error codes
//! (`packages/kernel/src/errors/codes.ts`); any unexpected exception becomes `VALIDATION_FAILED`.
//! The same four codes are the only failures here, as a closed enum that maps to the shared
//! [`ErrorCode`] catalogue.

use classrupted_types::ErrorCode;
use core::fmt;

/// Why [`crate::local::match_local_candidates`] refused its input.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum LocalMatchError {
    /// Criteria, options, a candidate or a projection is malformed or inconsistent
    /// (`VALIDATION_FAILED`).
    ValidationFailed,
    /// More than 128 candidates (`PAYLOAD_TOO_LARGE`); checked before anything else is validated.
    PayloadTooLarge,
    /// Two candidates have the same `(ownerId, listingId)` (`CONFLICT_REVISION`, overloaded as in
    /// TypeScript): the adapter must resolve retained history before matching.
    ConflictRevision,
    /// The cancellation signal was already raised (`PRECONDITION_FAILED`).
    PreconditionFailed,
}

impl LocalMatchError {
    /// Every variant.
    pub const ALL: &'static [LocalMatchError] = &[
        LocalMatchError::ValidationFailed,
        LocalMatchError::PayloadTooLarge,
        LocalMatchError::ConflictRevision,
        LocalMatchError::PreconditionFailed,
    ];

    /// The shared catalogue code.
    pub const fn error_code(self) -> ErrorCode {
        match self {
            LocalMatchError::ValidationFailed => ErrorCode::ValidationFailed,
            LocalMatchError::PayloadTooLarge => ErrorCode::PayloadTooLarge,
            LocalMatchError::ConflictRevision => ErrorCode::ConflictRevision,
            LocalMatchError::PreconditionFailed => ErrorCode::PreconditionFailed,
        }
    }

    /// The wire string, e.g. `"VALIDATION_FAILED"`.
    pub const fn code(self) -> &'static str {
        self.error_code().as_str()
    }
}

impl fmt::Display for LocalMatchError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

impl core::error::Error for LocalMatchError {}
