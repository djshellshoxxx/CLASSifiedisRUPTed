//! `YYYY-MM-DDTHH:MM:SS[.mmm]Z`, and nothing else: no offsets, no leap second.

/// Milliseconds since 1970-01-01T00:00:00Z.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct Instant(i64);

impl Instant {
    pub(crate) fn parse(text: &str) -> Option<Self> {
        let (date_time, millis) = match text.as_bytes() {
            [head @ .., b'.', a, b, c, b'Z'] => (head, number(&[*a, *b, *c])?),
            [head @ .., b'Z'] => (head, 0),
            _ => return None,
        };
        let [y0, y1, y2, y3, b'-', mo0, mo1, b'-', d0, d1, b'T', h0, h1, b':', mi0, mi1, b':', s0, s1] =
            date_time
        else {
            return None;
        };
        let year = number(&[*y0, *y1, *y2, *y3])?;
        let month = number(&[*mo0, *mo1])?;
        let day = number(&[*d0, *d1])?;
        let hour = number(&[*h0, *h1])?;
        let minute = number(&[*mi0, *mi1])?;
        let second = number(&[*s0, *s1])?;
        if day < 1 || day > days_in_month(year, month)? || hour > 23 || minute > 59 || second > 59 {
            return None;
        }
        let days = days_since_epoch(year, month, day);
        let seconds = ((days * 24 + hour) * 60 + minute) * 60 + second;
        Some(Self(seconds * 1000 + millis))
    }

    /// Later by whole days. Saturates, which cannot happen for a parsed year of four digits.
    pub(crate) const fn plus_days(self, days: i64) -> Self {
        Self(self.0.saturating_add(days.saturating_mul(86_400_000)))
    }
}

fn number(digits: &[u8]) -> Option<i64> {
    digits.iter().try_fold(0i64, |acc, d| {
        d.is_ascii_digit().then(|| acc * 10 + i64::from(d - b'0'))
    })
}

fn is_leap(year: i64) -> bool {
    year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)
}

fn days_in_month(year: i64, month: i64) -> Option<i64> {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => Some(31),
        4 | 6 | 9 | 11 => Some(30),
        2 if is_leap(year) => Some(29),
        2 => Some(28),
        _ => None,
    }
}

/// Proleptic Gregorian day number for a year in 0..=9999. Years are counted from March, so the
/// leap day is the last day of a year.
fn days_since_epoch(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let shifted_month = (month + 9) % 12;
    let day_of_year = (153 * shifted_month + 2) / 5 + day - 1;
    y * 365 + y.div_euclid(4) - y.div_euclid(100) + y.div_euclid(400) + day_of_year - 719_468
}

#[cfg(test)]
mod tests {
    use super::Instant;

    fn ms(text: &str) -> Option<i64> {
        Instant::parse(text).map(|i| i.0)
    }

    #[test]
    fn known_instants() {
        // Values from `Date.parse`.
        assert_eq!(ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(ms("1970-01-01T00:00:00.001Z"), Some(1));
        assert_eq!(ms("1969-12-31T23:59:59.999Z"), Some(-1));
        assert_eq!(ms("2000-02-29T12:34:56.789Z"), Some(951_827_696_789));
        assert_eq!(ms("2026-12-24T00:00:00Z"), Some(1_798_070_400_000));
        assert_eq!(ms("9999-12-31T23:59:59.999Z"), Some(253_402_300_799_999));
        assert_eq!(ms("0000-01-01T00:00:00Z"), Some(-62_167_219_200_000));
    }

    #[test]
    fn rejects_everything_else() {
        for text in [
            "",
            "Z",
            "2026-01-01",
            "2026-01-01T00:00:00",
            "2026-01-01T00:00:00+00:00",
            "2026-01-01t00:00:00z",
            "2026-01-01 00:00:00Z",
            "2026-01-01T00:00:00.1Z",
            "2026-01-01T00:00:00.12Z",
            "2026-01-01T00:00:00.1234Z",
            "2026-01-01T00:00:00.Z",
            "2026-01-01T00:00:60Z",
            "2026-01-01T00:60:00Z",
            "2026-01-01T24:00:00Z",
            "2026-00-01T00:00:00Z",
            "2026-13-01T00:00:00Z",
            "2026-01-00T00:00:00Z",
            "2026-01-32T00:00:00Z",
            "2026-04-31T00:00:00Z",
            "2026-02-29T00:00:00Z",
            "1900-02-29T00:00:00Z",
            "+026-01-01T00:00:00Z",
            "2026-01-01T00:00:00Z ",
            "2026-01-01T00:00:0\u{0661}Z",
        ] {
            assert_eq!(ms(text), None, "{text:?}");
        }
    }

    #[test]
    fn plus_days() {
        let start = Instant::parse("2026-02-25T00:00:00Z").unwrap();
        assert_eq!(
            Some(start.plus_days(7)),
            Instant::parse("2026-03-04T00:00:00.000Z")
        );
    }

    #[test]
    fn consecutive_days_are_one_day_apart() {
        let mut previous = None;
        for year in [0, 4, 99, 100, 1899, 1900, 1999, 2000, 2023, 2024, 9999] {
            for month in 1..=12 {
                for day in 1..=super::days_in_month(year, month).unwrap() {
                    let n = super::days_since_epoch(year, month, day);
                    if let Some((y, p)) = previous {
                        if y == year {
                            assert_eq!(n, p + 1, "{year}-{month}-{day}");
                        }
                    }
                    previous = Some((year, n));
                }
            }
        }
    }
}
