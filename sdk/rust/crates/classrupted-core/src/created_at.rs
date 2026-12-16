//! `createdAt` grammar (CR-PROTO-0003 CRP-ENV-005, known divergence KD-07).
//!
//! The canonical TypeScript verifier accepts any string for which `Date.parse` is finite, which
//! is an engine-defined legacy parser. This module defines the two profiles the Rust verifier
//! offers instead:
//!
//! * [`parse_compat`] -- the ES5 ISO 8601 profile V8 implements (what every well-formed timestamp
//!   TS produces looks like). Legacy-only V8 forms (`2026-11-04 10:00:00`, `+0200` offsets,
//!   `Nov 4 2026`, one-digit months, ...) are **rejected** here too: they are not reproducible
//!   without embedding a copy of V8's legacy date parser, and no honest client emits them.
//! * [`parse_portable`] -- strict RFC 3339: `YYYY-MM-DDThh:mm:ss[.f+](Z|+hh:mm|-hh:mm)`, upper-case
//!   `T` and `Z`.
//!
//! Both return the instant as milliseconds since the Unix epoch. Neither consults a clock.

use alloc::string::String;

const MS_PER_SEC: i64 = 1_000;
const MS_PER_MIN: i64 = 60_000;
const MS_PER_HOUR: i64 = 3_600_000;
const MS_PER_DAY: i64 = 86_400_000;
/// ECMAScript time value bound (`+-8.64e15` ms).
const MAX_TIME_VALUE: i64 = 8_640_000_000_000_000;

struct Cursor<'a> {
    b: &'a [u8],
    pos: usize,
}

impl<'a> Cursor<'a> {
    fn new(s: &'a str) -> Self {
        Self {
            b: s.as_bytes(),
            pos: 0,
        }
    }

    fn peek(&self) -> Option<u8> {
        self.b.get(self.pos).copied()
    }

    fn eat(&mut self, c: u8) -> bool {
        if self.peek() == Some(c) {
            self.pos += 1;
            true
        } else {
            false
        }
    }

    fn eat_any(&mut self, set: &[u8]) -> Option<u8> {
        let c = self.peek()?;
        if set.contains(&c) {
            self.pos += 1;
            Some(c)
        } else {
            None
        }
    }

    /// Exactly `n` ASCII digits, as a number.
    fn digits(&mut self, n: usize) -> Option<i64> {
        let end = self.pos.checked_add(n)?;
        let part = self.b.get(self.pos..end)?;
        let mut v: i64 = 0;
        for d in part {
            if !d.is_ascii_digit() {
                return None;
            }
            v = v * 10 + i64::from(d - b'0');
        }
        self.pos = end;
        Some(v)
    }

    /// One or more ASCII digits. Returns `(milliseconds, all_zero)`: the first three digits
    /// right-padded with zeros (further digits are truncated, as ECMAScript does), and whether
    /// every digit is `0` (needed for the `24:00:00.000` end-of-day form).
    fn fraction(&mut self) -> Option<(i64, bool)> {
        let start = self.pos;
        while self.peek().is_some_and(|c| c.is_ascii_digit()) {
            self.pos += 1;
        }
        let digits = self.b.get(start..self.pos)?;
        if digits.is_empty() {
            return None;
        }
        let mut ms = 0_i64;
        for i in 0..3 {
            let d = digits.get(i).map_or(0, |c| i64::from(c - b'0'));
            ms = ms * 10 + d;
        }
        Some((ms, digits.iter().all(|c| *c == b'0')))
    }

    fn at_end(&self) -> bool {
        self.pos == self.b.len()
    }
}

/// Days from 1970-01-01 to the civil date (proleptic Gregorian; `day` may exceed the month length,
/// which overflows into the following month exactly like ECMAScript `MakeDay`).
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Civil date of a day number (inverse of [`days_from_civil`] for in-range dates).
fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// Parses an offset `+hh:mm` / `-hh:mm` (the sign byte has been consumed) into milliseconds to
/// *subtract* from local time to get UTC. `None` if out of range.
fn offset_ms(c: &mut Cursor<'_>, negative: bool) -> Option<i64> {
    let h = c.digits(2)?;
    if !c.eat(b':') {
        return None;
    }
    let m = c.digits(2)?;
    if h > 23 || m > 59 {
        return None;
    }
    let off = h * MS_PER_HOUR + m * MS_PER_MIN;
    Some(if negative { -off } else { off })
}

/// ES5 ISO profile as V8 parses it (see the module docs). Returns the instant in epoch
/// milliseconds, or `None` if the string is outside the profile.
///
/// Grammar: `year[-MM[-DD]][(T|t)HH:mm[:ss[.f+]][Z|z|(+|-)HH:mm]]` with `year` = 4 digits or a
/// signed 6 digits (`-000000` is rejected); `MM` 01-12; `DD` 01-31 (no calendar check, like
/// V8); `HH` 00-23, or 24 only as `24:00[:00[.0+]]`; `mm`, `ss` 00-59; offset hours 00-23,
/// minutes 00-59; the instant must lie within the ECMAScript time range. A time without an
/// offset is read as UTC.
pub fn parse_compat(s: &str) -> Option<i64> {
    let mut c = Cursor::new(s);
    let year = match c.peek()? {
        b'+' | b'-' => {
            let negative = c.peek() == Some(b'-');
            c.pos += 1;
            let y = c.digits(6)?;
            if negative {
                if y == 0 {
                    return None;
                }
                -y
            } else {
                y
            }
        }
        _ => c.digits(4)?,
    };
    let mut month = 1;
    let mut day = 1;
    if c.eat(b'-') {
        month = c.digits(2)?;
        if c.eat(b'-') {
            day = c.digits(2)?;
        }
    }
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let mut ms_of_day = 0_i64;
    let mut utc_shift = 0_i64;
    if c.eat_any(b"Tt").is_some() {
        let h = c.digits(2)?;
        if !c.eat(b':') {
            return None;
        }
        let mi = c.digits(2)?;
        let mut se = 0;
        let mut frac_ms = 0;
        let mut frac_zero = true;
        if c.eat(b':') {
            se = c.digits(2)?;
            if c.eat(b'.') {
                let (f, zero) = c.fraction()?;
                frac_ms = f;
                frac_zero = zero;
            }
        }
        if h > 24 || mi > 59 || se > 59 {
            return None;
        }
        if h == 24 && (mi != 0 || se != 0 || !frac_zero) {
            return None;
        }
        ms_of_day = h * MS_PER_HOUR + mi * MS_PER_MIN + se * MS_PER_SEC + frac_ms;
        match c.peek() {
            Some(b'Z' | b'z') => c.pos += 1,
            Some(sign @ (b'+' | b'-')) => {
                c.pos += 1;
                utc_shift = offset_ms(&mut c, sign == b'-')?;
            }
            _ => {}
        }
    }
    if !c.at_end() {
        return None;
    }
    let t = days_from_civil(year, month, day)
        .checked_mul(MS_PER_DAY)?
        .checked_add(ms_of_day)?
        .checked_sub(utc_shift)?;
    (t.abs() <= MAX_TIME_VALUE).then_some(t)
}

/// Strict RFC 3339 profile: `YYYY-MM-DDThh:mm:ss[.f+](Z|+hh:mm|-hh:mm)`, upper-case `T`/`Z`,
/// month 01-12, day 01-31 (no calendar check, like the compat profile, so both profiles agree on
/// every string both accept), hour 00-23, minute 00-59, second 00-59, offset 00-23:00-59.
/// Returns the instant in epoch milliseconds.
pub fn parse_portable(s: &str) -> Option<i64> {
    let mut c = Cursor::new(s);
    let year = c.digits(4)?;
    if !c.eat(b'-') {
        return None;
    }
    let month = c.digits(2)?;
    if !c.eat(b'-') {
        return None;
    }
    let day = c.digits(2)?;
    if !c.eat(b'T') {
        return None;
    }
    let h = c.digits(2)?;
    if !c.eat(b':') {
        return None;
    }
    let mi = c.digits(2)?;
    if !c.eat(b':') {
        return None;
    }
    let se = c.digits(2)?;
    let mut frac_ms = 0;
    if c.eat(b'.') {
        frac_ms = c.fraction()?.0;
    }
    let utc_shift = match c.peek()? {
        b'Z' => {
            c.pos += 1;
            0
        }
        sign @ (b'+' | b'-') => {
            c.pos += 1;
            offset_ms(&mut c, sign == b'-')?
        }
        _ => return None,
    };
    if !c.at_end() {
        return None;
    }
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || h > 23 || mi > 59 || se > 59 {
        return None;
    }
    let ms_of_day = h * MS_PER_HOUR + mi * MS_PER_MIN + se * MS_PER_SEC + frac_ms;
    days_from_civil(year, month, day)
        .checked_mul(MS_PER_DAY)?
        .checked_add(ms_of_day)?
        .checked_sub(utc_shift)
}

/// Formats an instant as the canonical `createdAt` text `YYYY-MM-DDThh:mm:ss.mmmZ` (what
/// JavaScript `toISOString()` prints). Use it to stamp a draft from an *injected* clock; the
/// library never reads one.
///
/// `None` outside years 0000-9999 (the 4-digit year range of both profiles).
pub fn format_instant(ms: i64) -> Option<String> {
    use core::fmt::Write;
    let days = ms.div_euclid(MS_PER_DAY);
    let rem = ms.rem_euclid(MS_PER_DAY);
    let (y, m, d) = civil_from_days(days);
    if !(0..=9999).contains(&y) {
        return None;
    }
    let mut out = String::new();
    write!(
        out,
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / MS_PER_HOUR,
        rem / MS_PER_MIN % 60,
        rem / MS_PER_SEC % 60,
        rem % MS_PER_SEC
    )
    .ok()?;
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn epoch_values() {
        assert_eq!(parse_compat("1970-01-01T00:00:00.000Z"), Some(0));
        assert_eq!(parse_portable("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(
            parse_portable("2026-11-04T10:00:00.000Z"),
            Some(1_793_786_400_000)
        );
        assert_eq!(
            parse_portable("2026-11-04T12:00:00+02:00"),
            Some(1_793_786_400_000)
        );
        assert_eq!(
            parse_portable("2026-11-04T05:00:00-05:00"),
            Some(1_793_786_400_000)
        );
    }

    #[test]
    fn format_round_trips() {
        for ms in [
            0,
            1,
            999,
            1_793_786_400_123,
            -1,
            -86_400_000,
            253_402_300_799_999,
        ] {
            let text = format_instant(ms).unwrap();
            assert_eq!(parse_portable(&text), Some(ms), "{text}");
            assert_eq!(parse_compat(&text), Some(ms), "{text}");
        }
        assert_eq!(format_instant(253_402_300_800_000), None);
        assert_eq!(format_instant(-62_167_219_200_001), None);
    }

    #[test]
    fn compat_edges() {
        assert!(parse_compat("2026").is_some());
        assert!(parse_compat("2026-11").is_some());
        assert!(parse_compat("2026-11-04T10:00").is_some());
        assert!(parse_compat("2026-11-04T24:00:00").is_some());
        assert!(parse_compat("2026-11-04T24:00:01").is_none());
        assert!(parse_compat("-000000-01-01").is_none());
        assert!(parse_compat("+275760-09-13T00:00:00.000Z").is_some());
        assert!(parse_compat("+275760-09-13T00:00:00.001Z").is_none());
        assert!(parse_compat("2026-11-04 10:00:00").is_none());
        assert!(parse_compat("2026-11-04T10:00:00\n").is_none());
        assert!(parse_portable("2026-11-04t10:00:00Z").is_none());
        assert!(parse_portable("2026-11-04T10:00:00").is_none());
    }
}
