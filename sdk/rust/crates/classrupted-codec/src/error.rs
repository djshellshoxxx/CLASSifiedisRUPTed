//! Codec errors. Stable `snake_case` reason strings via [`CodecError::as_str`].

use core::fmt;

macro_rules! codec_errors {
    ($( $(#[$m:meta])* $variant:ident => $s:literal ),+ $(,)?) => {
        /// Reason a parse, canonicalization or base64 operation failed.
        ///
        /// Deliberately carries no input excerpt or offset (inputs may be secrets). The mapping
        /// to protocol [`classrupted_types::ErrorCode`]s is context dependent (e.g. a malformed
        /// `sig` is `FED_SIGNATURE_INVALID`, a malformed envelope is
        /// `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE`) and is done by the caller (`classrupted-core`).
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
        #[non_exhaustive]
        pub enum CodecError {
            $( $(#[$m])* $variant, )+
        }

        impl CodecError {
            /// Every variant.
            pub const ALL: &'static [CodecError] = &[ $( CodecError::$variant, )+ ];

            /// Stable reason string.
            pub const fn as_str(self) -> &'static str {
                match self { $( CodecError::$variant => $s, )+ }
            }
        }
    };
}

codec_errors! {
    /// An option is out of range (zero limit, depth above `ABSOLUTE_MAX_DEPTH`).
    InvalidOption => "invalid_option",
    /// Raw input exceeds the raw-size limit: counted in bytes by the byte entry point, in UTF-16
    /// code units (JS `string.length`) by the text entry point.
    RawInputTooLarge => "raw_input_too_large",
    /// Input bytes are not valid UTF-8 (this also rejects encoded surrogates).
    InvalidUtf8 => "invalid_utf8",
    /// Input starts with a UTF-8 byte-order mark and the policy is to reject it.
    ByteOrderMark => "byte_order_mark",
    /// Input ended where a value was required.
    UnexpectedEnd => "unexpected_end",
    /// A character that cannot start a value (or other unexpected token).
    UnexpectedToken => "unexpected_token",
    /// Non-whitespace after the top-level value.
    TrailingCharacters => "trailing_characters",
    /// An object has two members with the same name (after unescaping).
    DuplicateKey => "duplicate_key",
    /// Container nesting deeper than `max_depth`.
    DepthExceeded => "depth_exceeded",
    /// An object member name must be a string.
    ExpectedString => "expected_string",
    /// A `:` is required after an object member name.
    ExpectedColon => "expected_colon",
    /// A `,` or the closing bracket/brace is required.
    ExpectedCommaOrClose => "expected_comma_or_close",
    /// A string is not terminated.
    UnterminatedString => "unterminated_string",
    /// An object is not terminated.
    UnterminatedObject => "unterminated_object",
    /// An array is not terminated.
    UnterminatedArray => "unterminated_array",
    /// A raw control character (< U+0020) inside a string.
    UnescapedControlCharacter => "unescaped_control_character",
    /// A backslash escape other than `\" \\ \/ \b \f \n \r \t \uXXXX`.
    InvalidEscape => "invalid_escape",
    /// `\u` not followed by four hex digits.
    InvalidUnicodeEscape => "invalid_unicode_escape",
    /// An unpaired UTF-16 surrogate escape.
    LoneSurrogate => "lone_surrogate",
    /// A number that does not follow the RFC 8259 grammar.
    InvalidNumber => "invalid_number",
    /// An integer part with a leading zero.
    LeadingZero => "leading_zero",
    /// A number that is not finite as an IEEE-754 double (e.g. `1e400`, NaN).
    NonFiniteNumber => "non_finite_number",
    /// A non-integer number where floats are not allowed.
    FloatNotAllowed => "float_not_allowed",
    /// Canonical output exceeds `max_bytes`.
    CanonicalTooLarge => "canonical_too_large",
    /// base64 input contains a character outside the alphabet (incl. padding where forbidden, whitespace).
    InvalidBase64Alphabet => "invalid_base64_alphabet",
    /// base64 input has an impossible length.
    InvalidBase64Length => "invalid_base64_length",
    /// base64 input has non-zero trailing bits or misplaced padding (not the canonical encoding).
    NonCanonicalBase64 => "non_canonical_base64",
    /// base64 input or output exceeds the size limit.
    Base64TooLarge => "base64_too_large",
}

impl fmt::Display for CodecError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl core::error::Error for CodecError {}
