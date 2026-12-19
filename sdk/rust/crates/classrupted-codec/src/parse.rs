//! Strict JSON parser equivalent to `parseStrictJson`
//! (`packages/security/src/cryptography/primitives.ts` L217-439).
//!
//! Differences that are *implementation* rather than *behaviour*:
//! * iterative (explicit container stack) instead of recursive, so hostile nesting cannot
//!   overflow the native stack;
//! * input is `&str`/`&[u8]`, so raw lone surrogates are unrepresentable and surface as
//!   [`CodecError::InvalidUtf8`] at the byte entry point (the TS entry point decodes UTF-8 with
//!   `fatal: true`, which rejects the same byte sequences).
//! * the raw-size limit is in **bytes** on the byte entry point and in **UTF-16 units** on the text
//!   entry point (CRP-SER-003, KD-04); see [`ParseOptions::max_raw_bytes`].

use crate::canonical::{canonicalize, check_options, CanonOptions};
use crate::error::CodecError;
use crate::value::{is_integer, Object, Value};
use crate::ABSOLUTE_MAX_DEPTH;
use alloc::collections::BTreeSet;
use alloc::string::String;
use alloc::vec::Vec;
use classrupted_types::limits::{DEFAULT_MAX_JSON_DEPTH, DEFAULT_MAX_RAW_JSON_BYTES};
use classrupted_types::Limits;

/// What [`parse_strict_bytes`] does with a leading UTF-8 byte-order mark (`EF BB BF`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum BomPolicy {
    /// Reject with [`CodecError::ByteOrderMark`]. RFC 8259 section 8.1: implementations MUST NOT
    /// add a BOM; a strict protocol parser must not tolerate one (it would give two byte strings
    /// the same meaning). Default.
    Reject,
    /// Strip exactly one BOM, like the TS envelope layer's `TextDecoder` (`ignoreBOM: false`).
    /// Only for byte-for-byte TS compatibility; see `OWNER-DECISIONS` / SECURITY.md.
    Strip,
}

/// Options for [`parse_strict`] (the `StrictJsonOptions` of the TS implementation).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ParseOptions {
    /// Maximum canonical (JCS) UTF-8 size of the parsed value. `None` = no canonical-size check.
    pub max_bytes: Option<usize>,
    /// Maximum container nesting (default 32; at most [`ABSOLUTE_MAX_DEPTH`]).
    pub max_depth: usize,
    /// Maximum raw input size. `None` = derived: `max(2*max_bytes, max_bytes + 4096)` if
    /// `max_bytes` is set, else 16 MiB.
    ///
    /// The unit depends on the entry point (CRP-SER-003, KD-04, CRP-LIM-001):
    /// [`parse_strict_bytes`] counts **bytes** (BOM included) and checks them before UTF-8 decoding
    /// and before any scan of the input; [`parse_strict`] takes text and counts **UTF-16 code
    /// units** (JS `string.length`), exactly like the TS string path.
    pub max_raw_bytes: Option<usize>,
    /// Reject any number with a fraction part or a non-integer value.
    pub reject_floats: bool,
    /// Byte-order-mark handling for [`parse_strict_bytes`].
    pub bom: BomPolicy,
}

impl Default for ParseOptions {
    fn default() -> Self {
        Self {
            max_bytes: None,
            max_depth: DEFAULT_MAX_JSON_DEPTH,
            max_raw_bytes: None,
            reject_floats: false,
            bom: BomPolicy::Reject,
        }
    }
}

impl ParseOptions {
    /// The options the envelope reader uses (`parseStrictRaw` in `envelope.ts` L229-233):
    /// canonical size, depth and raw size from [`Limits`].
    pub fn from_limits(limits: &Limits) -> Self {
        Self {
            max_bytes: Some(limits.max_envelope_bytes),
            max_depth: limits.max_depth,
            max_raw_bytes: Some(limits.max_raw_bytes),
            reject_floats: false,
            bom: BomPolicy::Reject,
        }
    }
}

const UTF8_BOM: [u8; 3] = [0xEF, 0xBB, 0xBF];

/// Strictly parses UTF-8 bytes.
///
/// Order of verdicts (CRP-SER-003; the TS byte path is `bytes.length > max` then the fatal
/// `TextDecoder`): invalid options -> [`CodecError::InvalidOption`]; `bytes.len()` (a BOM counts)
/// above the raw limit -> [`CodecError::RawInputTooLarge`], decided before the input is looked at
/// again, so an oversize input is never decoded or scanned; a BOM is handled per
/// [`ParseOptions::bom`]; invalid UTF-8 (overlongs, encoded surrogates, > U+10FFFF) ->
/// [`CodecError::InvalidUtf8`]; then everything [`parse_strict`] checks.
pub fn parse_strict_bytes(bytes: &[u8], options: &ParseOptions) -> Result<Value, CodecError> {
    check_parse_options(options)?;
    if bytes.len() > raw_limit(options) {
        return Err(CodecError::RawInputTooLarge);
    }
    let body = if bytes.starts_with(&UTF8_BOM) {
        match options.bom {
            BomPolicy::Reject => return Err(CodecError::ByteOrderMark),
            BomPolicy::Strip => bytes.get(UTF8_BOM.len()..).unwrap_or(&[]),
        }
    } else {
        bytes
    };
    let text = core::str::from_utf8(body).map_err(|_| CodecError::InvalidUtf8)?;
    parse_strict(text, options)
}

/// The effective raw limit (TS: `maxRawBytes ?? (maxBytes !== undefined ? max(2*maxBytes,
/// maxBytes + 4096) : 16 MiB)`), in the unit of the entry point that asks.
fn raw_limit(options: &ParseOptions) -> usize {
    options
        .max_raw_bytes
        .unwrap_or_else(|| match options.max_bytes {
            Some(m) => m.saturating_mul(2).max(m.saturating_add(4096)),
            None => DEFAULT_MAX_RAW_JSON_BYTES,
        })
}

fn utf16_len(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
}

/// Strictly parses JSON text. Rules (each is tested individually):
///
/// * RFC 8259 grammar only; whitespace is exactly space, tab, LF, CR;
/// * no duplicate member names at any depth (names compared after unescaping);
/// * no lone surrogate escapes; no raw control characters in strings; only the standard escapes;
/// * numbers: no leading zeros, no `+`, no bare `.`, must be finite doubles, optionally integer-only;
/// * container depth ≤ `max_depth`; raw size ≤ the raw limit; canonical size ≤ `max_bytes`.
pub fn parse_strict(text: &str, options: &ParseOptions) -> Result<Value, CodecError> {
    check_parse_options(options)?;
    let units = utf16_len(text);
    if units > raw_limit(options) {
        return Err(CodecError::RawInputTooLarge);
    }
    let mut p = Parser {
        text,
        bytes: text.as_bytes(),
        pos: 0,
        options,
    };
    let value = p.parse_document()?;
    if let Some(max_bytes) = options.max_bytes {
        // TS: `maxBytes !== undefined && (rejectFloats || text.length * 6 > maxBytes)`. A UTF-16
        // unit expands to at most 6 canonical bytes, so skipping the measurement when
        // `units * 6 <= max_bytes` can never hide an oversize value.
        if options.reject_floats || units.saturating_mul(6) > max_bytes {
            let co = CanonOptions {
                max_bytes: Some(max_bytes),
                max_depth: options.max_depth,
                reject_floats: options.reject_floats,
            };
            canonicalize(&value, &co)?;
        }
    }
    Ok(value)
}

fn check_parse_options(o: &ParseOptions) -> Result<(), CodecError> {
    if o.max_depth == 0 || o.max_depth > ABSOLUTE_MAX_DEPTH {
        return Err(CodecError::InvalidOption);
    }
    if o.max_bytes == Some(0) || o.max_raw_bytes == Some(0) {
        return Err(CodecError::InvalidOption);
    }
    check_options(&CanonOptions {
        max_bytes: o.max_bytes,
        max_depth: o.max_depth,
        reject_floats: o.reject_floats,
    })
}

enum Frame {
    Array(Vec<Value>),
    Object {
        members: Vec<(String, Value)>,
        seen: BTreeSet<String>,
        key: String,
    },
}

struct Parser<'a> {
    text: &'a str,
    bytes: &'a [u8],
    pos: usize,
    options: &'a ParseOptions,
}

impl Parser<'_> {
    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn looking_at(&self, literal: &[u8]) -> bool {
        self.bytes
            .get(self.pos..)
            .is_some_and(|rest| rest.starts_with(literal))
    }

    fn skip_ws(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.pos += 1;
        }
    }

    fn parse_document(&mut self) -> Result<Value, CodecError> {
        let mut stack: Vec<Frame> = Vec::new();
        loop {
            // ---- read the start of a value ----
            self.skip_ws();
            let b = self.peek().ok_or(CodecError::UnexpectedEnd)?;
            let mut completed = match b {
                b'{' => {
                    if stack.len() + 1 > self.options.max_depth {
                        return Err(CodecError::DepthExceeded);
                    }
                    self.pos += 1;
                    self.skip_ws();
                    if self.peek() == Some(b'}') {
                        self.pos += 1;
                        Value::Object(Object::new())
                    } else {
                        let mut seen = BTreeSet::new();
                        let key = self.parse_member_name(&mut seen)?;
                        stack.push(Frame::Object {
                            members: Vec::new(),
                            seen,
                            key,
                        });
                        continue;
                    }
                }
                b'[' => {
                    if stack.len() + 1 > self.options.max_depth {
                        return Err(CodecError::DepthExceeded);
                    }
                    self.pos += 1;
                    self.skip_ws();
                    if self.peek() == Some(b']') {
                        self.pos += 1;
                        Value::Array(Vec::new())
                    } else {
                        stack.push(Frame::Array(Vec::new()));
                        continue;
                    }
                }
                b'"' => Value::String(self.parse_string()?),
                b't' if self.looking_at(b"true") => {
                    self.pos += 4;
                    Value::Bool(true)
                }
                b'f' if self.looking_at(b"false") => {
                    self.pos += 5;
                    Value::Bool(false)
                }
                b'n' if self.looking_at(b"null") => {
                    self.pos += 4;
                    Value::Null
                }
                b'-' | b'0'..=b'9' => Value::Number(self.parse_number()?),
                _ => return Err(CodecError::UnexpectedToken),
            };

            // ---- a value is complete: attach it to its parent, closing containers as needed ----
            loop {
                match stack.last_mut() {
                    None => {
                        self.skip_ws();
                        if self.pos != self.bytes.len() {
                            return Err(CodecError::TrailingCharacters);
                        }
                        return Ok(completed);
                    }
                    Some(Frame::Array(items)) => {
                        items.push(completed);
                        self.skip_ws();
                        match self.peek().ok_or(CodecError::UnterminatedArray)? {
                            b']' => {
                                self.pos += 1;
                                completed = match stack.pop() {
                                    Some(Frame::Array(items)) => Value::Array(items),
                                    _ => return Err(CodecError::UnexpectedToken),
                                };
                            }
                            b',' => {
                                self.pos += 1;
                                break; // parse the next element
                            }
                            _ => return Err(CodecError::ExpectedCommaOrClose),
                        }
                    }
                    Some(Frame::Object { members, key, .. }) => {
                        members.push((core::mem::take(key), completed));
                        self.skip_ws();
                        match self.peek().ok_or(CodecError::UnterminatedObject)? {
                            b'}' => {
                                self.pos += 1;
                                completed = match stack.pop() {
                                    Some(Frame::Object { members, .. }) => {
                                        Value::Object(Object::from_unique_members(members))
                                    }
                                    _ => return Err(CodecError::UnexpectedToken),
                                };
                            }
                            b',' => {
                                self.pos += 1;
                                let next = match stack.last_mut() {
                                    Some(Frame::Object { seen, .. }) => {
                                        self.parse_member_name(seen)?
                                    }
                                    _ => return Err(CodecError::UnexpectedToken),
                                };
                                if let Some(Frame::Object { key, .. }) = stack.last_mut() {
                                    *key = next;
                                }
                                break; // parse the member value
                            }
                            _ => return Err(CodecError::ExpectedCommaOrClose),
                        }
                    }
                }
            }
        }
    }

    /// `skipWs; key = parseString(); dup check; skipWs; ':'` — the exact order of the TS parser.
    fn parse_member_name(&mut self, seen: &mut BTreeSet<String>) -> Result<String, CodecError> {
        self.skip_ws();
        let key = self.parse_string()?;
        if seen.contains(&key) {
            return Err(CodecError::DuplicateKey);
        }
        seen.insert(key.clone());
        self.skip_ws();
        if self.peek() != Some(b':') {
            return Err(CodecError::ExpectedColon);
        }
        self.pos += 1;
        Ok(key)
    }

    fn parse_hex4(&mut self) -> Result<u32, CodecError> {
        let end = self
            .pos
            .checked_add(4)
            .ok_or(CodecError::InvalidUnicodeEscape)?;
        let digits = self
            .bytes
            .get(self.pos..end)
            .ok_or(CodecError::InvalidUnicodeEscape)?;
        let mut code = 0u32;
        for d in digits {
            let v = match d {
                b'0'..=b'9' => d - b'0',
                b'A'..=b'F' => d - b'A' + 10,
                b'a'..=b'f' => d - b'a' + 10,
                _ => return Err(CodecError::InvalidUnicodeEscape),
            };
            code = (code << 4) | u32::from(v);
        }
        self.pos = end;
        Ok(code)
    }

    fn parse_string(&mut self) -> Result<String, CodecError> {
        if self.peek() != Some(b'"') {
            return Err(CodecError::ExpectedString);
        }
        self.pos += 1;
        let mut out = String::new();
        let mut chunk_start = self.pos;
        loop {
            let ch = *self
                .bytes
                .get(self.pos)
                .ok_or(CodecError::UnterminatedString)?;
            self.pos += 1;
            match ch {
                b'"' => {
                    let tail = self
                        .text
                        .get(chunk_start..self.pos - 1)
                        .ok_or(CodecError::InvalidUtf8)?;
                    out.push_str(tail);
                    return Ok(out);
                }
                0x00..=0x1f => return Err(CodecError::UnescapedControlCharacter),
                b'\\' => {
                    let head = self
                        .text
                        .get(chunk_start..self.pos - 1)
                        .ok_or(CodecError::InvalidUtf8)?;
                    out.push_str(head);
                    let esc = *self
                        .bytes
                        .get(self.pos)
                        .ok_or(CodecError::UnterminatedString)?;
                    self.pos += 1;
                    match esc {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\u{8}'),
                        b'f' => out.push('\u{c}'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let u1 = self.parse_hex4()?;
                            if (0xd800..=0xdbff).contains(&u1) {
                                if !self
                                    .bytes
                                    .get(self.pos..)
                                    .is_some_and(|r| r.starts_with(b"\\u"))
                                {
                                    return Err(CodecError::LoneSurrogate);
                                }
                                self.pos += 2;
                                let u2 = self.parse_hex4()?;
                                if !(0xdc00..=0xdfff).contains(&u2) {
                                    return Err(CodecError::LoneSurrogate);
                                }
                                let cp = 0x10000 + ((u1 - 0xd800) << 10) + (u2 - 0xdc00);
                                out.push(char::from_u32(cp).ok_or(CodecError::LoneSurrogate)?);
                            } else if (0xdc00..=0xdfff).contains(&u1) {
                                return Err(CodecError::LoneSurrogate);
                            } else {
                                out.push(
                                    char::from_u32(u1).ok_or(CodecError::InvalidUnicodeEscape)?,
                                );
                            }
                        }
                        _ => return Err(CodecError::InvalidEscape),
                    }
                    chunk_start = self.pos;
                }
                _ => {} // plain character (UTF-8 continuation bytes included): kept in the chunk
            }
        }
    }

    fn skip_digits(&mut self) {
        while matches!(self.peek(), Some(b'0'..=b'9')) {
            self.pos += 1;
        }
    }

    fn parse_number(&mut self) -> Result<f64, CodecError> {
        let start = self.pos;
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        match self.peek() {
            None => return Err(CodecError::InvalidNumber),
            Some(b'0') => {
                self.pos += 1;
                if matches!(self.peek(), Some(b'0'..=b'9')) {
                    return Err(CodecError::LeadingZero);
                }
            }
            Some(b'1'..=b'9') => self.skip_digits(),
            Some(_) => return Err(CodecError::InvalidNumber),
        }
        let mut has_fraction = false;
        if self.peek() == Some(b'.') {
            has_fraction = true;
            self.pos += 1;
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err(CodecError::InvalidNumber);
            }
            self.skip_digits();
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.pos += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err(CodecError::InvalidNumber);
            }
            self.skip_digits();
        }
        let raw = self
            .text
            .get(start..self.pos)
            .ok_or(CodecError::InvalidNumber)?;
        // The grammar above guarantees `raw` is valid input for Rust's correctly-rounded parser.
        let num: f64 = raw.parse().map_err(|_| CodecError::InvalidNumber)?;
        if !num.is_finite() {
            return Err(CodecError::NonFiniteNumber);
        }
        if self.options.reject_floats && (has_fraction || !is_integer(num)) {
            return Err(CodecError::FloatNotAllowed);
        }
        Ok(num)
    }
}
