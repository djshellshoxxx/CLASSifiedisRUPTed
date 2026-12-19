//! Error-code catalog.
//!
//! Codes are stable forever (`packages/kernel/src/errors/codes.ts` L1). The set here is every
//! code the canonical envelope verifier and the codecs can emit: the 17 common codes
//! (`COMMON_ERRORS`), the 5 federation signature codes (`federationSignatureErrors`) and the 7
//! security-envelope codes (`securitySignatureErrors`). Kernel-internal `PLATFORM_*` codes are
//! deliberately not part of the wire protocol.

use core::fmt;
use core::str::FromStr;

/// Error returned when parsing an unknown error-code string.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct UnknownErrorCode;

impl fmt::Display for UnknownErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("unknown error code")
    }
}

impl core::error::Error for UnknownErrorCode {}

macro_rules! error_codes {
    ($( $(#[$m:meta])* $variant:ident => ($s:literal, $status:literal, $retry:literal) ),+ $(,)?) => {
        /// A protocol error code. The wire form is [`ErrorCode::as_str`].
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
        #[non_exhaustive]
        pub enum ErrorCode {
            $( $(#[$m])* $variant, )+
        }

        impl ErrorCode {
            /// Every code, in catalog order.
            pub const ALL: &'static [ErrorCode] = &[ $( ErrorCode::$variant, )+ ];

            /// The exact wire string (e.g. `"FED_SIGNATURE_INVALID"`).
            pub const fn as_str(self) -> &'static str {
                match self { $( ErrorCode::$variant => $s, )+ }
            }

            /// HTTP status associated with the code.
            pub const fn http_status(self) -> u16 {
                match self { $( ErrorCode::$variant => $status, )+ }
            }

            /// Whether a client may retry the failed operation unchanged.
            pub const fn retryable(self) -> bool {
                match self { $( ErrorCode::$variant => $retry, )+ }
            }
        }

        impl FromStr for ErrorCode {
            type Err = UnknownErrorCode;
            fn from_str(s: &str) -> Result<Self, Self::Err> {
                match s {
                    $( $s => Ok(ErrorCode::$variant), )+
                    _ => Err(UnknownErrorCode),
                }
            }
        }
    };
}

error_codes! {
    // --- common (packages/kernel/src/errors/codes.ts L7-23) ---
    /// Request or value failed validation (often with per-field codes, see [`FieldErrorCode`]).
    ValidationFailed => ("VALIDATION_FAILED", 422, false),
    /// Authentication missing or invalid.
    Unauthenticated => ("UNAUTHENTICATED", 401, false),
    /// Authenticated but not allowed.
    Forbidden => ("FORBIDDEN", 403, false),
    /// Resource not found.
    NotFound => ("NOT_FOUND", 404, false),
    /// Optimistic-concurrency revision conflict.
    ConflictRevision => ("CONFLICT_REVISION", 409, false),
    /// Operation conflicts with current state.
    ConflictState => ("CONFLICT_STATE", 409, false),
    /// Idempotency key reused with different input.
    IdempotencyKeyReused => ("IDEMPOTENCY_KEY_REUSED", 422, false),
    /// Precondition failed.
    PreconditionFailed => ("PRECONDITION_FAILED", 412, false),
    /// Resource or credential expired.
    Expired => ("EXPIRED", 410, false),
    /// Rate limit hit; retry later.
    RateLimited => ("RATE_LIMITED", 429, true),
    /// Feature disabled.
    FeatureDisabled => ("FEATURE_DISABLED", 404, false),
    /// Payload exceeds a size limit.
    PayloadTooLarge => ("PAYLOAD_TOO_LARGE", 413, false),
    /// Unsupported schema/protocol version (`v` != 1).
    UnsupportedSchemaVersion => ("UNSUPPORTED_SCHEMA_VERSION", 400, false),
    /// Counterparty is blocked.
    BlockedParty => ("BLOCKED_PARTY", 403, false),
    /// A dependency is unavailable; retry later.
    DependencyUnavailable => ("DEPENDENCY_UNAVAILABLE", 503, true),
    /// Internal error.
    Internal => ("INTERNAL", 500, true),
    /// Identifier timestamp too far from the local clock.
    IdTimestampSkew => ("ID_TIMESTAMP_SKEW", 422, false),
    // --- federation signatures (packages/federation/src/protocol/signatures/envelope.ts L37-43) ---
    /// Envelope signature does not verify (or is malformed).
    FedSignatureInvalid => ("FED_SIGNATURE_INVALID", 400, false),
    /// Signed HTTP request (RFC 9421) failed verification.
    FederationRequestSignatureInvalid => ("FEDERATION_REQUEST_SIGNATURE_INVALID", 401, false),
    /// Claimed `cid` does not match the recomputed content identifier.
    FederationCidMismatch => ("FEDERATION_CID_MISMATCH", 422, false),
    /// Input cannot be strictly parsed / canonicalized within limits.
    FederationEnvelopeNotCanonicalizable => ("FEDERATION_ENVELOPE_NOT_CANONICALIZABLE", 422, false),
    /// DID is not a supported Ed25519 `did:key`.
    FederationDidUnsupported => ("FEDERATION_DID_UNSUPPORTED", 422, false),
    // --- security envelope (packages/security/src/cryptography/signatures/envelope.ts L36-44) ---
    /// Security-envelope signature invalid.
    SecuritySignatureInvalid => ("SECURITY_SIGNATURE_INVALID", 422, false),
    /// Signing context does not match the expected context.
    SecurityContextMismatch => ("SECURITY_CONTEXT_MISMATCH", 422, false),
    /// Payload is not in canonical form.
    SecurityPayloadNotCanonical => ("SECURITY_PAYLOAD_NOT_CANONICAL", 422, false),
    /// Signer key is unknown.
    SecuritySignerUnknown => ("SECURITY_SIGNER_UNKNOWN", 422, false),
    /// Binding (e.g. subject revision) does not match.
    SecurityBindingMismatch => ("SECURITY_BINDING_MISMATCH", 422, false),
    /// Signer key is revoked or expired.
    SecurityKeyRevoked => ("SECURITY_KEY_REVOKED", 422, false),
    /// `payloadHash` does not match the payload.
    SecurityPayloadHashMismatch => ("SECURITY_PAYLOAD_HASH_MISMATCH", 422, false),
}

impl fmt::Display for ErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

macro_rules! field_codes {
    ($( $(#[$m:meta])* $variant:ident => $s:literal ),+ $(,)?) => {
        /// Per-field issue code carried in `VALIDATION_FAILED.fields[].code` by the envelope
        /// `ext` validation (`envelope.ts` L137-171).
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
        #[non_exhaustive]
        pub enum FieldErrorCode {
            $( $(#[$m])* $variant, )+
        }

        impl FieldErrorCode {
            /// Every field code, in the order the TS validator can raise them.
            pub const ALL: &'static [FieldErrorCode] = &[ $( FieldErrorCode::$variant, )+ ];

            /// The exact wire string.
            pub const fn as_str(self) -> &'static str {
                match self { $( FieldErrorCode::$variant => $s, )+ }
            }
        }

        impl FromStr for FieldErrorCode {
            type Err = UnknownErrorCode;
            fn from_str(s: &str) -> Result<Self, Self::Err> {
                match s {
                    $( $s => Ok(FieldErrorCode::$variant), )+
                    _ => Err(UnknownErrorCode),
                }
            }
        }

        impl fmt::Display for FieldErrorCode {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(self.as_str())
            }
        }
    };
}

field_codes! {
    /// `ext` is not a plain object.
    InvalidType => "INVALID_TYPE",
    /// `ext` cannot be canonicalized (domain/depth).
    NotCanonicalizable => "NOT_CANONICALIZABLE",
    /// Canonical `ext` exceeds [`crate::limits::MAX_EXT_BYTES`].
    MaxBytesExceeded => "MAX_BYTES_EXCEEDED",
    /// `ext.crit` is not an array of 1..=16 entries.
    InvalidCritArray => "INVALID_CRIT_ARRAY",
    /// `ext.crit` entry is not a distinct non-empty string.
    InvalidCritMember => "INVALID_CRIT_MEMBER",
    /// `ext.crit` names a member that is absent from `ext`.
    MissingCritTarget => "MISSING_CRIT_TARGET",
    /// `ext.crit` names an extension the reader does not understand.
    UnknownCriticalExt => "UNKNOWN_CRITICAL_EXT",
}
