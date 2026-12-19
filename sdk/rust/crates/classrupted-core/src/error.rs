//! Errors of the envelope layer: one [`ErrorCode`] per failure, plus the *diagnostic* detail the
//! specification allows next to it (pipeline step, reason slug, `ext` field issue).
//!
//! The wire-visible part of a failure is [`EnvelopeError::code`] (and, for `VALIDATION_FAILED`,
//! [`EnvelopeError::fields`]). The step and reason are for logs and tests; they are never a
//! protocol requirement and must not be exposed to remote parties as an oracle
//! (CR-PROTO-0003 CRP-ENV-040, CR-PROTO-0002 section 7).

use classrupted_codec::CodecError;
use classrupted_types::{ErrorCode, FieldErrorCode};
use core::fmt;

/// A step of the verification pipeline (CR-PROTO-0003 CRP-ENV-040, VS01..VS12).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
#[non_exhaustive]
pub enum VerifyStep {
    /// VS01: size, UTF-8, strict parse, depth, canonical size, duplicate keys.
    Vs01,
    /// VS02: the top-level value is an object.
    Vs02,
    /// VS03: `ext` is valid (type, size, `crit`).
    Vs03,
    /// VS04: `v` is present and equals 1.
    Vs04,
    /// VS05: `type`, `author`, `createdAt`, `seq`, `prev` are well formed.
    Vs05,
    /// VS06: `author` is an Ed25519 `did:key`.
    Vs06,
    /// VS07: `ext.signerKey`, if present, is an Ed25519 `did:key`.
    Vs07,
    /// VS08: `sig` is canonical unpadded base64url of exactly 64 bytes.
    Vs08,
    /// VS09: `cid` has the `sha256-` + 43 base64url characters shape.
    Vs09,
    /// VS10: the cid recomputed over the envelope minus `cid` and `sig` equals the claimed one.
    Vs10,
    /// VS11: the signed bytes `JCS(E - sig)` are built within the size limit.
    Vs11,
    /// VS12: strict Ed25519 verification.
    Vs12,
}

impl VerifyStep {
    /// The step identifier used in the specification (`"VS01"` ... `"VS12"`).
    pub const fn as_str(self) -> &'static str {
        match self {
            VerifyStep::Vs01 => "VS01",
            VerifyStep::Vs02 => "VS02",
            VerifyStep::Vs03 => "VS03",
            VerifyStep::Vs04 => "VS04",
            VerifyStep::Vs05 => "VS05",
            VerifyStep::Vs06 => "VS06",
            VerifyStep::Vs07 => "VS07",
            VerifyStep::Vs08 => "VS08",
            VerifyStep::Vs09 => "VS09",
            VerifyStep::Vs10 => "VS10",
            VerifyStep::Vs11 => "VS11",
            VerifyStep::Vs12 => "VS12",
        }
    }
}

impl fmt::Display for VerifyStep {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

macro_rules! reasons {
    ($( $(#[$m:meta])* $variant:ident => $s:literal ),+ $(,)?) => {
        /// Diagnostic reason slug for a wire-level failure (`codecReasons` of
        /// `protocol/schemas/error-codes.json`; CR-PROTO-0002 section 7, status *Proposed*).
        ///
        /// A reason refines an [`ErrorCode`]; it never changes it.
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
        #[non_exhaustive]
        pub enum Reason {
            $( $(#[$m])* $variant, )+
        }

        impl Reason {
            /// Every reason.
            pub const ALL: &'static [Reason] = &[ $( Reason::$variant, )+ ];

            /// The stable slug.
            pub const fn as_str(self) -> &'static str {
                match self { $( Reason::$variant => $s, )+ }
            }
        }
    };
}

reasons! {
    /// Raw input longer than the raw limit.
    RawTooLarge => "raw_too_large",
    /// Input is not valid UTF-8.
    InvalidUtf8 => "invalid_utf8",
    /// Input begins with a UTF-8 byte-order mark (`portable` policy; KD-01).
    Bom => "bom",
    /// Input ended inside a value.
    UnexpectedEof => "unexpected_eof",
    /// A token the grammar does not allow.
    UnexpectedToken => "unexpected_token",
    /// A string has no closing quote.
    UnterminatedString => "unterminated_string",
    /// Unescaped control character inside a string.
    ControlChar => "control_char",
    /// Unknown or malformed backslash escape.
    InvalidEscape => "invalid_escape",
    /// Unpaired surrogate escape.
    LoneSurrogate => "lone_surrogate",
    /// Number token outside the RFC 8259 grammar.
    NumberGrammar => "number_grammar",
    /// Number token that overflows binary64.
    NumberNonFinite => "number_non_finite",
    /// Duplicate member name at any depth.
    DuplicateKey => "duplicate_key",
    /// Container depth above the limit.
    DepthExceeded => "depth_exceeded",
    /// Non-whitespace content after the top-level value.
    TrailingContent => "trailing_content",
    /// Canonical form larger than the limit.
    CanonicalTooLarge => "canonical_too_large",
    /// Top-level value is not an object.
    NotAnObject => "not_an_object",
    /// Text is not canonical unpadded base64url.
    InvalidBase64url => "invalid_base64url",
}

impl Reason {
    /// The reason a codec failure maps to, if the catalogue has one.
    ///
    /// `None` for [`CodecError::InvalidOption`] (a programming error, not a wire failure),
    /// [`CodecError::FloatNotAllowed`] (the envelope parser never rejects floats) and codec errors
    /// added after this crate was written.
    pub const fn from_codec(e: CodecError) -> Option<Reason> {
        Some(match e {
            CodecError::RawInputTooLarge => Reason::RawTooLarge,
            CodecError::InvalidUtf8 => Reason::InvalidUtf8,
            CodecError::ByteOrderMark => Reason::Bom,
            CodecError::UnexpectedEnd
            | CodecError::UnterminatedArray
            | CodecError::UnterminatedObject => Reason::UnexpectedEof,
            CodecError::UnexpectedToken
            | CodecError::ExpectedString
            | CodecError::ExpectedColon
            | CodecError::ExpectedCommaOrClose => Reason::UnexpectedToken,
            CodecError::UnterminatedString => Reason::UnterminatedString,
            CodecError::UnescapedControlCharacter => Reason::ControlChar,
            CodecError::InvalidEscape | CodecError::InvalidUnicodeEscape => Reason::InvalidEscape,
            CodecError::LoneSurrogate => Reason::LoneSurrogate,
            CodecError::InvalidNumber | CodecError::LeadingZero => Reason::NumberGrammar,
            CodecError::NonFiniteNumber => Reason::NumberNonFinite,
            CodecError::DuplicateKey => Reason::DuplicateKey,
            CodecError::DepthExceeded => Reason::DepthExceeded,
            CodecError::TrailingCharacters => Reason::TrailingContent,
            CodecError::CanonicalTooLarge => Reason::CanonicalTooLarge,
            CodecError::InvalidBase64Alphabet
            | CodecError::InvalidBase64Length
            | CodecError::NonCanonicalBase64
            | CodecError::Base64TooLarge => Reason::InvalidBase64url,
            _ => return None,
        })
    }
}

impl fmt::Display for Reason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// One entry of `VALIDATION_FAILED.fields` (`{path, code}`) raised by `ext` validation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub struct FieldIssue {
    /// `"ext"` or `"ext.crit"`.
    pub path: &'static str,
    /// The field code.
    pub code: FieldErrorCode,
}

/// A failed envelope operation.
///
/// The wire contract is [`code`](Self::code) and, for `VALIDATION_FAILED`,
/// [`fields`](Self::fields). [`step`](Self::step) and [`reason`](Self::reason) are diagnostics.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EnvelopeError {
    code: ErrorCode,
    step: Option<VerifyStep>,
    reason: Option<Reason>,
    field: Option<FieldIssue>,
    detail: Option<&'static str>,
}

impl EnvelopeError {
    pub(crate) const fn new(code: ErrorCode, step: Option<VerifyStep>) -> Self {
        Self {
            code,
            step,
            reason: None,
            field: None,
            detail: None,
        }
    }

    pub(crate) const fn at(code: ErrorCode, step: VerifyStep) -> Self {
        Self::new(code, Some(step))
    }

    pub(crate) const fn in_step(mut self, step: VerifyStep) -> Self {
        self.step = Some(step);
        self
    }

    pub(crate) const fn detached(mut self) -> Self {
        self.step = None;
        self
    }

    pub(crate) const fn with_reason(mut self, reason: Reason) -> Self {
        self.reason = Some(reason);
        self
    }

    pub(crate) const fn with_field(mut self, path: &'static str, code: FieldErrorCode) -> Self {
        self.field = Some(FieldIssue { path, code });
        self
    }

    pub(crate) const fn with_detail(mut self, detail: &'static str) -> Self {
        self.detail = Some(detail);
        self
    }

    pub(crate) fn from_codec(e: CodecError, step: VerifyStep) -> Self {
        let code = match e {
            CodecError::InvalidOption => ErrorCode::Internal,
            _ => ErrorCode::FederationEnvelopeNotCanonicalizable,
        };
        let mut out = Self::at(code, step);
        out.reason = Reason::from_codec(e);
        out
    }

    /// The protocol error code (the only part remote parties may see).
    pub const fn code(&self) -> ErrorCode {
        self.code
    }

    /// The verification step that failed (`None` for signing and other non-pipeline failures).
    pub const fn step(&self) -> Option<VerifyStep> {
        self.step
    }

    /// The diagnostic reason slug, if there is one.
    pub const fn reason(&self) -> Option<Reason> {
        self.reason
    }

    /// The `fields` of a `VALIDATION_FAILED` error: empty, or exactly one `{path, code}` entry.
    pub fn fields(&self) -> &[FieldIssue] {
        self.field.as_slice()
    }

    /// A short static note naming the failed rule for failures that have no reason slug
    /// (for example `"seq"` or `"createdAt"`). Diagnostic only.
    pub const fn detail(&self) -> Option<&'static str> {
        self.detail
    }
}

impl fmt::Display for EnvelopeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code.as_str())?;
        if let Some(step) = self.step {
            write!(f, " at {step}")?;
        }
        if let Some(reason) = self.reason {
            write!(f, " ({reason})")?;
        }
        if let Some(field) = self.field {
            write!(f, " {}:{}", field.path, field.code)?;
        }
        if let Some(detail) = self.detail {
            write!(f, " [{detail}]")?;
        }
        Ok(())
    }
}

impl core::error::Error for EnvelopeError {}
