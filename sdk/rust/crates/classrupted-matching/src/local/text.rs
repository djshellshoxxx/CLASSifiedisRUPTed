//! Text rules: Unicode NFC (injected), default lowercase, and the control/format-character check.

use super::unicode_tables::{CASED, CASE_IGNORABLE, CF, LOWER_MULTI, LOWER_SINGLE};
use alloc::string::String;
use core::cmp::Ordering;

/// Unicode canonical composition (NFC), supplied by the host.
///
/// This crate does not embed Unicode composition tables. Implement the trait with the library of your
/// platform, or enable the `nfc` feature for [`UnicodeNfc`] (backed by the `unicode-normalization`
/// crate, which is `no_std`). The matcher needs NFC in two places: *checking* that queries, titles and
/// tags are already NFC, and *normalizing* the searched text before the substring test.
///
/// An implementation MUST be a pure function and MUST implement NFC exactly as defined by the
/// Unicode standard of the version it declares; differences between Unicode versions change results
/// only for characters added or re-mapped between them. The protocol's reference runtime is Unicode 17.0
/// ([`UNICODE_VERSION`](super::UNICODE_VERSION)); lowercase, by contrast, is pinned inside this crate and
/// does not depend on the normalizer.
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
///
/// **Unicode version.** `unicode-normalization 0.1.26` embeds Unicode **18.0.0**
/// (`unicode_normalization::UNICODE_VERSION`), the reference runtime of the protocol is Unicode **17.0**
/// ([`UNICODE_VERSION`](super::UNICODE_VERSION)). For every single scalar value the two agree. They differ
/// for sequences containing one of 34 code points that are unassigned in 17.0 and combining marks in 18.0
/// (`U+05C8`, `U+05C9`, `U+1ADE`, `U+1ADF`, `U+1AEC..1AF0`, `U+10ECB..=10ECF`, `U+10EF0..=10EF9`,
/// `U+1D127`, `U+1D128`, `U+1D250..=1D252`, `U+1D25B`, `U+1D25C`, `U+1D25F`, `U+1D280`, `U+1D281`): the
/// oracle treats them as starters, this normalizer reorders them. A host that needs Unicode 17.0 exactly
/// implements [`TextNormalizer`] itself. The crate's tests pin the dependency's version so that an upgrade
/// is a conscious decision.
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

/// Binary search in a sorted table of inclusive `(lo, hi)` ranges.
fn in_ranges(ranges: &[(char, char)], c: char) -> bool {
    ranges
        .binary_search_by(|&(lo, hi)| {
            if c < lo {
                Ordering::Greater
            } else if c > hi {
                Ordering::Less
            } else {
                Ordering::Equal
            }
        })
        .is_ok()
}

/// Unicode `Cased` (pinned table, not the compiler's).
fn is_cased(c: char) -> bool {
    in_ranges(CASED, c)
}

/// Unicode `Case_Ignorable` (pinned table, not the compiler's).
fn is_case_ignorable(c: char) -> bool {
    in_ranges(CASE_IGNORABLE, c)
}

/// Appends the lowercase mapping of one character that is not `U+03A3`.
fn push_lowercase(c: char, out: &mut String) {
    if c.is_ascii() {
        out.push(c.to_ascii_lowercase());
    } else if c == '\u{0130}' {
        // Unicode 17.0 `LOWER_MULTI` contains only U+0130 -> i + U+0307 (pinned by unit tests).
        out.push_str("\u{69}\u{307}");
    } else if let Ok(i) = LOWER_SINGLE.binary_search_by_key(&c, |&(from, _)| from) {
        out.push(LOWER_SINGLE.get(i).map_or(c, |&(_, to)| to));
    } else if LOWER_MULTI.len() > 1 {
        if let Ok(i) = LOWER_MULTI.binary_search_by_key(&c, |&(from, _)| from) {
            out.push_str(LOWER_MULTI.get(i).map_or("", |&(_, to)| to));
        } else {
            out.push(c);
        }
    } else {
        out.push(c);
    }
}

/// `value.toLowerCase()`: the full Unicode default case mapping including the final-sigma rule and
/// the unconditional special mappings (e.g. `U+0130` -> `i` + `U+0307`). Locale-independent.
///
/// The mappings and the `Cased` / `Case_Ignorable` properties come from the committed Unicode 17.0
/// tables of the reference runtime ([`UNICODE_VERSION`](super::UNICODE_VERSION)); this function does NOT
/// call `str::to_lowercase`, whose tables follow the compiler version (MSRV 1.88: Unicode 16.0) and would
/// make matching depend on the toolchain.
///
/// Complexity: strict `O(s.len())` worst case. `prev_cased` tracks the last non-`Case_Ignorable`
/// character seen so far. Because `U+03A3` is not `Case_Ignorable` (pinned by unit tests), any
/// forward lookahead across `Case_Ignorable` characters terminates at or before the next `U+03A3`,
/// so lookahead ranges never overlap and every byte is scanned at most once.
pub(crate) fn lowercase(s: &str) -> String {
    if s.is_ascii() {
        let mut out = String::from(s);
        out.make_ascii_lowercase();
        return out;
    }
    let mut out = String::with_capacity(s.len());
    let mut prev_cased = false;
    for (i, c) in s.char_indices() {
        if c == SIGMA {
            let after = s.get(i + SIGMA.len_utf8()..).unwrap_or_default();
            let mut fwd_cased = false;
            for ac in after.chars() {
                if !is_case_ignorable(ac) {
                    fwd_cased = is_cased(ac);
                    break;
                }
            }
            // Final_Sigma: preceded by a cased letter (+ case-ignorables) and not followed by one.
            let word_final = prev_cased && !fwd_cased;
            out.push(if word_final { FINAL_SIGMA } else { SMALL_SIGMA });
            // U+03A3 is Cased and not Case_Ignorable (pinned by unit tests).
            prev_cased = true;
        } else {
            push_lowercase(c, &mut out);
            if !is_case_ignorable(c) {
                prev_cased = is_cased(c);
            }
        }
    }
    out
}

const SIGMA: char = '\u{3A3}';
const SMALL_SIGMA: char = '\u{3C3}';
const FINAL_SIGMA: char = '\u{3C2}';

/// `/[\p{Cc}\p{Cf}]/u.test(s)` for one character. Cc (control) is `char::is_control` (frozen by the
/// Unicode stability policy); Cf (format) is the pinned Unicode 17.0 table of the reference runtime.
#[cfg(test)]
pub(crate) fn is_control_or_format(c: char) -> bool {
    if c.is_control() {
        return true;
    }
    in_ranges(CF, c)
}

#[cfg(not(test))]
fn is_control_or_format(c: char) -> bool {
    if c.is_control() {
        return true;
    }
    in_ranges(CF, c)
}

/// `/[\p{Cc}\p{Cf}]/u.test(s)`.
pub(crate) fn contains_control_or_format(s: &str) -> bool {
    if s.is_ascii() {
        return s.bytes().any(|b| b < 0x20 || b == 0x7F);
    }
    s.chars().any(is_control_or_format)
}

/// JavaScript `string.length`: UTF-16 code units.
pub(crate) fn utf16_len(s: &str) -> usize {
    if s.is_ascii() {
        s.len()
    } else {
        s.chars().map(char::len_utf16).sum()
    }
}

/// Unicode code points (the `codePointLength` of the kernel).
pub(crate) fn code_points(s: &str) -> usize {
    if s.is_ascii() {
        s.len()
    } else {
        s.chars().count()
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::indexing_slicing)]
mod tests {
    use super::super::unicode_tables::{
        CASED, CASE_IGNORABLE, CF, LOWER_MULTI, LOWER_SINGLE, UNICODE_VERSION,
    };
    use super::{in_ranges, is_control_or_format, lowercase};
    use alloc::collections::BTreeMap;
    use alloc::format;
    use alloc::string::String;
    use alloc::vec::Vec;
    use serde_json::Value as J;

    const UNICODE_TEXT: &str =
        include_str!("../../../../../../protocol/test-vectors/blindmatch/unicode-text.json");

    fn doc() -> J {
        serde_json::from_str(UNICODE_TEXT).expect("unicode-text.json parses")
    }

    fn cps(v: &J) -> String {
        v.as_array()
            .expect("array of code points")
            .iter()
            .map(|c| char::from_u32(c.as_u64().expect("number") as u32).expect("scalar value"))
            .collect()
    }

    /// `toLowerCase` of the reference runtime (Unicode 17.0) for every scalar value, independent of the
    /// Unicode version of the compiler that builds this crate.
    #[test]
    fn lowercase_equals_the_reference_runtime_for_every_scalar_value() {
        let doc = doc();
        let mut expected = BTreeMap::new();
        for pair in doc["lowercase_single"].as_array().expect("array") {
            expected.insert(pair[0].as_u64().expect("cp") as u32, cps(&pair[1]));
        }
        let mut mismatches = Vec::new();
        for cp in 0..=0x0010_FFFF_u32 {
            let Some(c) = char::from_u32(cp) else {
                continue;
            };
            let s = String::from(c);
            let want = expected.get(&cp).cloned().unwrap_or_else(|| s.clone());
            let got = lowercase(&s);
            if got != want {
                mismatches.push(format!("U+{cp:04X}: js {want:?} got {got:?}"));
            }
        }
        assert!(
            mismatches.is_empty(),
            "{} lowercase differences, first: {:?}",
            mismatches.len(),
            &mismatches[..mismatches.len().min(10)]
        );
    }

    #[test]
    fn lowercase_sequences_equal_the_reference_runtime() {
        let doc = doc();
        for pair in doc["lowercase_sequences"].as_array().expect("array") {
            let (input, want) = (
                pair[0].as_str().expect("str"),
                pair[1].as_str().expect("str"),
            );
            assert_eq!(lowercase(input), want, "sequence {input:?}");
        }
    }

    fn range_table(v: &J) -> Vec<(char, char)> {
        let to_char = |n: &J| char::from_u32(n.as_u64().expect("number") as u32).expect("scalar");
        v.as_array()
            .expect("array")
            .iter()
            .map(|r| (to_char(&r[0]), to_char(&r[1])))
            .collect()
    }

    /// The committed Rust tables are exactly the vector file's (the generator
    /// `protocol/tools/gen-rust-unicode-tables.mjs --check` proves the same byte for byte).
    #[test]
    fn embedded_tables_equal_the_vector_file() {
        let doc = doc();
        let mut single = Vec::new();
        let mut multi = Vec::new();
        for pair in doc["lowercase_single"].as_array().expect("array") {
            let from = char::from_u32(pair[0].as_u64().expect("cp") as u32).expect("scalar");
            let to = cps(&pair[1]);
            if to.chars().count() == 1 {
                single.push((from, to.chars().next().expect("one char")));
            } else {
                multi.push((from, to));
            }
        }
        assert_eq!(LOWER_SINGLE, single.as_slice(), "LOWER_SINGLE");
        assert_eq!(LOWER_MULTI.len(), multi.len(), "LOWER_MULTI length");
        for (&(a, ta), (b, tb)) in LOWER_MULTI.iter().zip(&multi) {
            assert_eq!((a, ta), (*b, tb.as_str()), "LOWER_MULTI");
        }
        assert_eq!(CASED, range_table(&doc["cased_ranges"]).as_slice(), "CASED");
        assert_eq!(
            CASE_IGNORABLE,
            range_table(&doc["case_ignorable_ranges"]).as_slice(),
            "CASE_IGNORABLE"
        );
        assert_eq!(CF, range_table(&doc["cf_ranges"]).as_slice(), "CF");
        let unicode = doc["source"]["runtime"]["unicode"]
            .as_str()
            .expect("version");
        let (major, minor) = unicode.split_once('.').expect("major.minor");
        assert_eq!(
            UNICODE_VERSION,
            (
                major.parse().expect("major"),
                minor.parse().expect("minor"),
                0
            )
        );
        assert_eq!(
            UNICODE_VERSION,
            (17, 0, 0),
            "the protocol is pinned to Unicode 17.0"
        );
    }

    /// Sorted, non-overlapping tables are what makes the binary searches correct.
    #[test]
    fn embedded_tables_are_sorted() {
        assert!(LOWER_SINGLE.windows(2).all(|w| w[0].0 < w[1].0));
        assert!(LOWER_MULTI.windows(2).all(|w| w[0].0 < w[1].0));
        for table in [CASED, CASE_IGNORABLE, CF] {
            assert!(table.iter().all(|&(lo, hi)| lo <= hi));
            assert!(table.windows(2).all(|w| w[0].1 < w[1].0));
        }
        // every LOWER_MULTI key is absent from LOWER_SINGLE (the lookup order cannot matter)
        for &(k, _) in LOWER_MULTI {
            assert!(LOWER_SINGLE.binary_search_by_key(&k, |&(f, _)| f).is_err());
        }
        // `push_lowercase` fast-paths U+0130 directly; assert no extra entries exist.
        assert_eq!(LOWER_MULTI, &[('\u{130}', "\u{69}\u{307}")]);
        // `lowercase` sets `prev_cased = true` directly after U+03A3.
        assert!(in_ranges(CASED, '\u{3A3}'));
        assert!(!in_ranges(CASE_IGNORABLE, '\u{3A3}'));
    }

    #[test]
    fn range_lookup_boundaries() {
        let t: &[(char, char)] = &[('b', 'd'), ('x', 'x')];
        for (c, want) in [
            ('a', false),
            ('b', true),
            ('c', true),
            ('d', true),
            ('e', false),
            ('w', false),
            ('x', true),
            ('y', false),
            ('\u{10FFFF}', false),
        ] {
            assert_eq!(in_ranges(t, c), want, "{c:?}");
        }
        assert!(!in_ranges(&[], 'a'));
    }

    /// Cc and Cf, exhaustively against the reference runtime's ranges.
    #[test]
    fn control_or_format_equals_the_reference_runtime_for_every_scalar_value() {
        let doc = doc();
        let cc = range_table(&doc["cc_ranges"]);
        let cf = range_table(&doc["cf_ranges"]);
        for c in (0..=0x0010_FFFF_u32).filter_map(char::from_u32) {
            let want = cc.iter().chain(&cf).any(|&(lo, hi)| c >= lo && c <= hi);
            assert_eq!(is_control_or_format(c), want, "U+{:04X}", u32::from(c));
        }
    }

    /// The Unicode 17.0 additions that rustc 1.88 (Unicode 16.0) does not know are lowercased.
    #[test]
    fn unicode_17_additions_are_lowercased_on_every_toolchain() {
        assert_eq!(
            lowercase("\u{A7CE}\u{A7D2}\u{A7D4}"),
            "\u{A7CF}\u{A7D3}\u{A7D5}"
        );
        assert_eq!(lowercase("\u{16EA0}\u{16EA1}"), "\u{16EBB}\u{16EBC}");
        // Final_Sigma, ICU style: U+02B0 is Cased and Case_Ignorable and counts as ignorable
        assert_eq!(lowercase("\u{391}\u{3A3}"), "\u{3B1}\u{3C2}");
        assert_eq!(lowercase("\u{391}\u{3A3}\u{391}"), "\u{3B1}\u{3C3}\u{3B1}");
        assert_eq!(lowercase("\u{2B0}\u{3A3}"), "\u{2B0}\u{3C3}");
        assert_eq!(lowercase("\u{130}"), "i\u{307}");
        assert_eq!(lowercase(""), "");
    }

    use super::{code_points, utf16_len};
    use alloc::vec;
    use proptest::prelude::*;

    fn unicode_text_strategy() -> impl Strategy<Value = String> {
        let interesting = prop_oneof![
            Just('\u{0391}'),  // Greek capital Alpha
            Just('\u{03A3}'),  // Greek capital Sigma
            Just('\u{03C2}'),  // Greek final sigma
            Just('\u{03C3}'),  // Greek small sigma
            Just('\u{02B0}'),  // Cased + Case_Ignorable modifier letter
            Just('\u{0130}'),  // Latin capital I with dot above -> i + U+0307
            Just('\u{0307}'),  // Combining dot above
            Just('\u{A7CE}'),  // Unicode 17.0 addition
            Just('\u{16EA0}'), // Astral Unicode 17.0 addition
            Just('\u{E000}'),  // BMP private use (UTF-16 > surrogate)
            Just('\u{10000}'), // Astral char (len_utf16 == 2)
            Just('\u{1F600}'), // Emoji (len_utf16 == 2)
            any::<char>(),
        ];
        prop_oneof![
            any::<String>(),
            proptest::collection::vec(interesting, 0..32)
                .prop_map(|chars| chars.into_iter().collect::<String>()),
        ]
    }

    proptest! {
        #![proptest_config(ProptestConfig { cases: 400, failure_persistence: None, ..ProptestConfig::default() })]

        #[test]
        fn lowercase_is_idempotent_for_arbitrary_unicode(s in unicode_text_strategy()) {
            let once = lowercase(&s);
            let twice = lowercase(&once);
            prop_assert_eq!(twice, once);
        }

        #[test]
        fn utf16_len_and_code_points_match_std_invariants(s in unicode_text_strategy()) {
            let units = utf16_len(&s);
            let cps = code_points(&s);
            prop_assert_eq!(units, s.encode_utf16().count());
            prop_assert_eq!(cps, s.chars().count());
            prop_assert!(cps <= units);
            prop_assert!(units <= cps.saturating_mul(2));
        }
    }
}
