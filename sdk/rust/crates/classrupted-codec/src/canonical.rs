//! RFC 8785 JSON Canonicalization Scheme, equivalent to `jcs` / `canonicalizeBytes` in
//! `packages/security/src/cryptography/primitives.ts` L138-215 (which wraps npm `canonicalize`):
//!
//! * object members sorted by UTF-16 code units of the member name (NOT by code point / UTF-8);
//! * numbers serialized as ECMAScript `Number::toString` (shortest round-trip digits);
//! * strings as `JSON.stringify` does: `\" \\ \b \f \n \r \t`, other U+0000..U+001F as `\u00xx`
//!   (lower-case hex), everything else raw (including U+007F, U+2028, U+2029);
//! * no insignificant whitespace.

use crate::error::CodecError;
use crate::value::{is_integer, Object, Value};
use crate::ABSOLUTE_MAX_DEPTH;
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;
use classrupted_types::limits::DEFAULT_MAX_JSON_DEPTH;
use core::cmp::Ordering;

/// Options for [`canonicalize`] (the `CanonicalizeOptions` of the TS implementation).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CanonOptions {
    /// Maximum canonical size in UTF-8 bytes; `None` = unbounded.
    pub max_bytes: Option<usize>,
    /// Maximum container nesting (default 32; at most [`ABSOLUTE_MAX_DEPTH`]).
    pub max_depth: usize,
    /// Reject every non-integer number.
    pub reject_floats: bool,
}

impl Default for CanonOptions {
    fn default() -> Self {
        Self {
            max_bytes: None,
            max_depth: DEFAULT_MAX_JSON_DEPTH,
            reject_floats: false,
        }
    }
}

/// Compares two strings by UTF-16 code units, the order RFC 8785 requires for member names.
pub fn cmp_utf16(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// ECMAScript `Number::toString(x)` for finite `x` (`-0` yields `"0"`), as `JSON.stringify` and
/// RFC 8785 section 3.2.2.3 require. Non-finite numbers are [`CodecError::NonFiniteNumber`].
pub fn number_to_string(x: f64) -> Result<String, CodecError> {
    if !x.is_finite() {
        return Err(CodecError::NonFiniteNumber);
    }
    if x == 0.0 {
        return Ok(String::from("0"));
    }
    let ax = x.abs();
    // Rust's `{:e}` prints the shortest digit string that round-trips, e.g. "1.2345e-5",
    // "5e-324", "1e21". ECMAScript additionally fixes the tie-break: among the k-digit decimals
    // inside the rounding interval choose the one closest to x, and on an exact tie the one with
    // an even last digit. Rust's shortest printer breaks such ties upwards (e.g. it prints
    // 2227769183197273.25 as ...273.3 where V8 prints ...273.2), so re-derive the same number of
    // digits with exact-mode formatting, which rounds the exact value half-to-even. Ties only occur
    // for |x| in [2^49, 2^51) with a .25/.75 fraction, but the check is applied to every number.
    let short = format!("{:e}", ax);
    let k_short = short
        .split_once('e')
        .map(|(m, _)| m.chars().filter(|c| *c != '.').count())
        .ok_or(CodecError::InvalidNumber)?;
    let exact = format!("{:.*e}", k_short.saturating_sub(1), ax);
    // The nearest k-digit decimal always lies in the rounding interval, except just below a
    // power of two where the interval is asymmetric: then keep the shortest-printer digits.
    let sci = if exact.parse::<f64>().is_ok_and(|back| back == ax) {
        exact
    } else {
        short
    };
    let (mantissa, exp) = sci.split_once('e').ok_or(CodecError::InvalidNumber)?;
    let exp: i32 = exp.parse().map_err(|_| CodecError::InvalidNumber)?;
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let k = i32::try_from(digits.len()).map_err(|_| CodecError::InvalidNumber)?;
    let n = exp + 1; // value = 0.DIGITS * 10^n
    let mut out = String::new();
    if x < 0.0 {
        out.push('-');
    }
    if k <= n && n <= 21 {
        out.push_str(&digits);
        for _ in 0..(n - k) {
            out.push('0');
        }
    } else if 0 < n && n <= 21 {
        let split = usize::try_from(n).map_err(|_| CodecError::InvalidNumber)?;
        out.push_str(digits.get(..split).ok_or(CodecError::InvalidNumber)?);
        out.push('.');
        out.push_str(digits.get(split..).ok_or(CodecError::InvalidNumber)?);
    } else if -6 < n && n <= 0 {
        out.push_str("0.");
        for _ in 0..(-n) {
            out.push('0');
        }
        out.push_str(&digits);
    } else {
        let e = n - 1;
        let first = digits.get(..1).ok_or(CodecError::InvalidNumber)?;
        out.push_str(first);
        if k > 1 {
            out.push('.');
            out.push_str(digits.get(1..).ok_or(CodecError::InvalidNumber)?);
        }
        out.push('e');
        out.push(if e < 0 { '-' } else { '+' });
        out.push_str(&format!("{}", e.unsigned_abs()));
    }
    Ok(out)
}

struct Out {
    buf: String,
    max: Option<usize>,
}

impl Out {
    fn check(&self) -> Result<(), CodecError> {
        match self.max {
            Some(m) if self.buf.len() > m => Err(CodecError::CanonicalTooLarge),
            _ => Ok(()),
        }
    }
    fn push(&mut self, c: char) -> Result<(), CodecError> {
        self.buf.push(c);
        self.check()
    }
    fn push_str(&mut self, s: &str) -> Result<(), CodecError> {
        self.buf.push_str(s);
        self.check()
    }
}

fn write_string(out: &mut Out, s: &str) -> Result<(), CodecError> {
    out.buf.push('"');
    for c in s.chars() {
        match c {
            '"' => out.buf.push_str("\\\""),
            '\\' => out.buf.push_str("\\\\"),
            '\u{8}' => out.buf.push_str("\\b"),
            '\u{c}' => out.buf.push_str("\\f"),
            '\n' => out.buf.push_str("\\n"),
            '\r' => out.buf.push_str("\\r"),
            '\t' => out.buf.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                out.buf.push_str("\\u00");
                let v = c as u32;
                out.buf.push(hex_digit((v >> 4) & 0xf));
                out.buf.push(hex_digit(v & 0xf));
            }
            c => out.buf.push(c),
        }
        out.check()?;
    }
    out.buf.push('"');
    out.check()
}

fn hex_digit(v: u32) -> char {
    char::from_digit(v, 16).unwrap_or('0')
}

/// Domain validation, run over the whole value *before* any output is produced (as in TS
/// `validateJsonDomain`): depth, finiteness, float policy.
fn validate(v: &Value, depth: usize, o: &CanonOptions) -> Result<(), CodecError> {
    match v {
        Value::Null | Value::Bool(_) | Value::String(_) => Ok(()),
        Value::Number(n) => {
            if !n.is_finite() {
                return Err(CodecError::NonFiniteNumber);
            }
            if o.reject_floats && !is_integer(*n) {
                return Err(CodecError::FloatNotAllowed);
            }
            Ok(())
        }
        Value::Array(items) => {
            if depth + 1 > o.max_depth {
                return Err(CodecError::DepthExceeded);
            }
            items.iter().try_for_each(|i| validate(i, depth + 1, o))
        }
        Value::Object(obj) => {
            if depth + 1 > o.max_depth {
                return Err(CodecError::DepthExceeded);
            }
            obj.iter().try_for_each(|(_, i)| validate(i, depth + 1, o))
        }
    }
}

fn sorted_members(obj: &Object) -> Vec<&(String, Value)> {
    let mut members: Vec<&(String, Value)> = obj.iter().collect();
    members.sort_by(|a, b| cmp_utf16(&a.0, &b.0));
    members
}

fn emit(out: &mut Out, v: &Value) -> Result<(), CodecError> {
    match v {
        Value::Null => out.push_str("null"),
        Value::Bool(true) => out.push_str("true"),
        Value::Bool(false) => out.push_str("false"),
        Value::Number(n) => {
            let s = number_to_string(*n)?;
            out.push_str(&s)
        }
        Value::String(s) => write_string(out, s),
        Value::Array(items) => {
            out.push('[')?;
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',')?;
                }
                emit(out, item)?;
            }
            out.push(']')
        }
        Value::Object(obj) => {
            out.push('{')?;
            for (i, (k, item)) in sorted_members(obj)
                .into_iter()
                .map(|m| (&m.0, &m.1))
                .enumerate()
            {
                if i > 0 {
                    out.push(',')?;
                }
                write_string(out, k)?;
                out.push(':')?;
                emit(out, item)?;
            }
            out.push('}')
        }
    }
}

pub(crate) fn check_options(o: &CanonOptions) -> Result<(), CodecError> {
    if o.max_depth == 0 || o.max_depth > ABSOLUTE_MAX_DEPTH {
        return Err(CodecError::InvalidOption);
    }
    if o.max_bytes == Some(0) {
        return Err(CodecError::InvalidOption);
    }
    Ok(())
}

/// RFC 8785 canonical form of `value` as a `String`.
///
/// Errors: [`CodecError::InvalidOption`], [`CodecError::DepthExceeded`],
/// [`CodecError::NonFiniteNumber`], [`CodecError::FloatNotAllowed`] (all checked before any
/// output), then [`CodecError::CanonicalTooLarge`] (checked while emitting, so oversized values
/// never allocate more than `max_bytes` plus one token).
pub fn canonicalize(value: &Value, options: &CanonOptions) -> Result<String, CodecError> {
    check_options(options)?;
    validate(value, 0, options)?;
    let mut out = Out {
        buf: String::new(),
        max: options.max_bytes,
    };
    emit(&mut out, value)?;
    Ok(out.buf)
}

/// UTF-8 bytes of [`canonicalize`] — the bytes that are hashed and signed.
pub fn canonicalize_bytes(value: &Value, options: &CanonOptions) -> Result<Vec<u8>, CodecError> {
    canonicalize(value, options).map(String::into_bytes)
}
