//! Text rules: Unicode NFC (injected), default lowercase, and the control/format-character check.

use alloc::string::String;

/// Unicode canonical composition (NFC), supplied by the host.
///
/// This crate does not embed Unicode composition tables. Implement the trait with the library of your
/// platform, or enable the `nfc` feature for [`UnicodeNfc`] (backed by the `unicode-normalization`
/// crate, which is `no_std`). The matcher needs NFC in two places: *checking* that queries, titles and
/// tags are already NFC, and *normalizing* the searched text before the substring test.
///
/// An implementation MUST be a pure function and MUST implement NFC exactly as defined by the
/// Unicode standard of the version it declares; differences between Unicode versions change results
/// only for characters added or re-mapped between them.
pub trait TextNormalizer {
    /// `s` in NFC.
    fn nfc(&self, s: &str) -> String;

    /// Whether `s` is already NFC. The default compares with [`TextNormalizer::nfc`]; override with a
    /// quick-check where available.
    fn is_nfc(&self, s: &str) -> bool {
        self.nfc(s) == s
    }
}

/// NFC through the `unicode-normalization` crate.
#[cfg(feature = "nfc")]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct UnicodeNfc;

#[cfg(feature = "nfc")]
impl TextNormalizer for UnicodeNfc {
    fn nfc(&self, s: &str) -> String {
        use unicode_normalization::UnicodeNormalization;
        s.nfc().collect()
    }

    fn is_nfc(&self, s: &str) -> bool {
        unicode_normalization::is_nfc(s)
    }
}

/// `value.toLowerCase()`: the full Unicode default case mapping including the final-sigma rule and
/// the unconditional special mappings (e.g. `U+0130` -> `i` + `U+0307`). Locale-independent.
pub(crate) fn lowercase(s: &str) -> String {
    s.to_lowercase()
}

/// Inclusive code point ranges of general category Cf (format), Unicode 17.0, as reported by the
/// reference runtime (`protocol/test-vectors/blindmatch/unicode-text.json`, `cf_ranges`). The Cc
/// (control) category is `char::is_control`. A test compares this table with the vector file.
pub(crate) const CF_RANGES: &[(u32, u32)] = &[
    (0xAD, 0xAD),
    (0x600, 0x605),
    (0x61C, 0x61C),
    (0x6DD, 0x6DD),
    (0x70F, 0x70F),
    (0x890, 0x891),
    (0x8E2, 0x8E2),
    (0x180E, 0x180E),
    (0x200B, 0x200F),
    (0x202A, 0x202E),
    (0x2060, 0x2064),
    (0x2066, 0x206F),
    (0xFEFF, 0xFEFF),
    (0xFFF9, 0xFFFB),
    (0x110BD, 0x110BD),
    (0x110CD, 0x110CD),
    (0x13430, 0x1343F),
    (0x1BCA0, 0x1BCA3),
    (0x1D173, 0x1D17A),
    (0xE0001, 0xE0001),
    (0xE0020, 0xE007F),
];

/// `/[\p{Cc}\p{Cf}]/u.test(s)` for one character.
pub(crate) fn is_control_or_format(c: char) -> bool {
    if c.is_control() {
        return true;
    }
    let cp = u32::from(c);
    CF_RANGES.iter().any(|&(lo, hi)| cp >= lo && cp <= hi)
}

/// `/[\p{Cc}\p{Cf}]/u.test(s)`.
pub(crate) fn contains_control_or_format(s: &str) -> bool {
    s.chars().any(is_control_or_format)
}

/// JavaScript `string.length`: UTF-16 code units.
pub(crate) fn utf16_len(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
}

/// Unicode code points (the `codePointLength` of the kernel).
pub(crate) fn code_points(s: &str) -> usize {
    s.chars().count()
}
