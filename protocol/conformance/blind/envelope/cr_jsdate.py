"""Emulation of "ECMAScript Date.parse(s) is finite" for the ISO-8601 profile (KD-07, compat only).

The spec text defines the compat createdAt rule only as "any string for which
JavaScript Date.parse is finite" (engine defined).  This module implements the
ES5/ES2024 date-time string format as V8 parses it (the model documented in
created-at-differential.json `compat_model`, read AFTER the first vector run:
see SPEC-GAPS.md A03): year 4DIGIT or +-6DIGIT, optional -MM[-DD], optional
T|t HH:mm[:ss[.f+]] with optional Z|z|+-HH:mm, MM 01-12, DD 01-31 (no calendar
check), HH 00-23 (24 only as 24:00[:00[.0*]]), mm/ss 00-59, offset 00-23:00-59,
and the ECMAScript TimeClip range |t| <= 8.64e15 ms.

NOT emulated: V8 legacy formats ("Nov 4 2026", "1", "2026/11/04", RFC 2822...).
"""
from __future__ import annotations

import re

_ISO = re.compile(
    r"(?P<year>[+-]\d{6}|\d{4})"
    r"(?:-(?P<month>\d{2})(?:-(?P<day>\d{2}))?)?"
    r"(?:[Tt](?P<hour>\d{2}):(?P<minute>\d{2})(?::(?P<second>\d{2})(?:\.(?P<frac>\d+))?)?"
    r"(?P<tz>[Zz]|[+-]\d{2}:\d{2})?)?",
    re.ASCII,
)

MAX_TIME_MS = 8_640_000_000_000_000


def _days_from_civil(y: int, m: int, d: int) -> int:
    """Days since 1970-01-01 of proleptic Gregorian y-m-d (d may exceed the month length)."""
    y -= m <= 2
    era = y // 400
    yoe = y - era * 400
    doy = (153 * (m + (-3 if m > 2 else 9)) + 2) // 5 + d - 1
    doe = yoe * 365 + yoe // 4 - yoe // 100 + doy
    return era * 146097 + doe - 719468


def date_parse_finite(s: str) -> bool:
    if not isinstance(s, str):
        return False
    m = _ISO.fullmatch(s)
    if not m:
        return False
    ys = m.group("year")
    if ys == "-000000":
        return False
    year = int(ys)
    month = int(m.group("month") or 1)
    day = int(m.group("day") or 1)
    if not (1 <= month <= 12 and 1 <= day <= 31):
        return False
    h = mi = sec = 0
    ms = 0
    off_min = 0
    if m.group("hour") is not None:
        h = int(m.group("hour"))
        mi = int(m.group("minute"))
        sec = int(m.group("second") or 0)
        frac = m.group("frac") or ""
        if h > 24 or mi > 59 or sec > 59:
            return False
        ms = int((frac + "000")[:3]) if frac else 0
        if h == 24 and (mi != 0 or sec != 0 or frac.strip("0") != ""):
            return False
        tz = m.group("tz")
        if tz and tz not in ("Z", "z"):
            oh, om = int(tz[1:3]), int(tz[4:6])
            if oh > 23 or om > 59:
                return False
            off_min = (oh * 60 + om) * (1 if tz[0] == "+" else -1)
    t = (
        _days_from_civil(year, month, day) * 86_400_000
        + h * 3_600_000
        + mi * 60_000
        + sec * 1000
        + ms
        - off_min * 60_000
    )
    return abs(t) <= MAX_TIME_MS
