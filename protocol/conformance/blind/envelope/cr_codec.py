"""Strict JSON parser, RFC 8785 JCS serializer, base64url / base64 (CR-PROTO-0002).

Blind re-implementation: written from the specification text only.
Value model: dict (object), list (array), str, float (EVERY JSON number is a
binary64), bool, None.  Python bool/int are never used for numbers after
parsing; `normalize_value` converts caller supplied Python ints to floats.
"""
from __future__ import annotations

import base64
import math
import re
from decimal import Decimal

ENV_MAX_RAW = 1048576
ENV_MAX_BYTES = 262144
ENV_MAX_DEPTH = 32

FED_NOT_CANON = "FEDERATION_ENVELOPE_NOT_CANONICALIZABLE"


class CodecError(Exception):
    """Codec failure; `reason` is a CRP-SER-051 slug."""

    def __init__(self, reason: str, detail: str = ""):
        super().__init__(reason + (": " + detail if detail else ""))
        self.reason = reason


# ----------------------------------------------------------------------------
# Strict JSON parser (CRP-SER-001..014)
# ----------------------------------------------------------------------------

_WS = " \t\n\r"
_HEX = "0123456789abcdefABCDEF"


class _Parser:
    def __init__(self, text: str, max_depth: int, reject_floats: bool):
        self.s = text
        self.n = len(text)
        self.i = 0
        self.max_depth = max_depth
        self.reject_floats = reject_floats

    def ws(self) -> None:
        s, n, i = self.s, self.n, self.i
        while i < n and s[i] in _WS:
            i += 1
        self.i = i

    def parse_text(self):
        self.ws()
        if self.i >= self.n:
            raise CodecError("unexpected_eof")
        v = self.value(0)
        self.ws()
        if self.i != self.n:
            raise CodecError("trailing_content")
        return v

    def value(self, depth: int):
        if self.i >= self.n:
            raise CodecError("unexpected_eof")
        c = self.s[self.i]
        if c == "{":
            return self.obj(depth + 1)
        if c == "[":
            return self.arr(depth + 1)
        if c == '"':
            return self.string()
        if c == "-" or ("0" <= c <= "9"):
            return self.number()
        if c == "." or self.s.startswith("NaN", self.i) or self.s.startswith("Infinity", self.i):
            raise CodecError("number_grammar")  # catalogue: bare ".", NaN are number-grammar failures
        if self.s.startswith("true", self.i):
            self.i += 4
            return True
        if self.s.startswith("false", self.i):
            self.i += 5
            return False
        if self.s.startswith("null", self.i):
            self.i += 4
            return None
        raise CodecError("unexpected_token")

    def obj(self, depth: int):
        if depth > self.max_depth:
            raise CodecError("depth_exceeded")
        self.i += 1  # {
        out: dict = {}
        self.ws()
        if self.i < self.n and self.s[self.i] == "}":
            self.i += 1
            return out
        while True:
            self.ws()
            if self.i >= self.n:
                raise CodecError("unexpected_eof")
            if self.s[self.i] != '"':
                raise CodecError("unexpected_token")
            k = self.string()
            self.ws()
            if self.i >= self.n:
                raise CodecError("unexpected_eof")
            if self.s[self.i] != ":":
                raise CodecError("unexpected_token")
            self.i += 1
            self.ws()
            v = self.value(depth)
            if k in out:
                raise CodecError("duplicate_key")
            out[k] = v
            self.ws()
            if self.i >= self.n:
                raise CodecError("unexpected_eof")
            c = self.s[self.i]
            if c == ",":
                self.i += 1
                continue
            if c == "}":
                self.i += 1
                return out
            raise CodecError("unexpected_token")

    def arr(self, depth: int):
        if depth > self.max_depth:
            raise CodecError("depth_exceeded")
        self.i += 1  # [
        out: list = []
        self.ws()
        if self.i < self.n and self.s[self.i] == "]":
            self.i += 1
            return out
        while True:
            self.ws()
            out.append(self.value(depth))
            self.ws()
            if self.i >= self.n:
                raise CodecError("unexpected_eof")
            c = self.s[self.i]
            if c == ",":
                self.i += 1
                continue
            if c == "]":
                self.i += 1
                return out
            raise CodecError("unexpected_token")

    def hex4(self) -> int:
        h = self.s[self.i : self.i + 4]
        if len(h) < 4:
            raise CodecError("unterminated_string" if self.i + len(h) >= self.n else "invalid_escape")
        for ch in h:
            if ch not in _HEX:
                raise CodecError("invalid_escape")
        self.i += 4
        return int(h, 16)

    def string(self) -> str:
        s, n = self.s, self.n
        self.i += 1  # opening quote
        out = []
        while True:
            if self.i >= n:
                raise CodecError("unterminated_string")
            c = s[self.i]
            if c == '"':
                self.i += 1
                return "".join(out)
            o = ord(c)
            if o < 0x20:
                raise CodecError("control_char")
            if c != "\\":
                out.append(c)
                self.i += 1
                continue
            # escape
            self.i += 1
            if self.i >= n:
                raise CodecError("unterminated_string")
            e = s[self.i]
            self.i += 1
            if e == '"':
                out.append('"')
            elif e == "\\":
                out.append("\\")
            elif e == "/":
                out.append("/")
            elif e == "b":
                out.append("\b")
            elif e == "f":
                out.append("\f")
            elif e == "n":
                out.append("\n")
            elif e == "r":
                out.append("\r")
            elif e == "t":
                out.append("\t")
            elif e == "u":
                cp = self.hex4()
                if 0xD800 <= cp <= 0xDBFF:
                    if s.startswith("\\u", self.i):
                        self.i += 2
                        lo = self.hex4()
                        if not (0xDC00 <= lo <= 0xDFFF):
                            raise CodecError("lone_surrogate")
                        cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00)
                    else:
                        raise CodecError("lone_surrogate")
                elif 0xDC00 <= cp <= 0xDFFF:
                    raise CodecError("lone_surrogate")
                out.append(chr(cp))
            else:
                raise CodecError("invalid_escape")

    def number(self) -> float:
        s, n = self.s, self.n
        st = self.i
        i = st
        if s[i] == "-":
            i += 1
        if i >= n:
            raise CodecError("number_grammar")
        if s[i] == "0":
            i += 1
        elif "1" <= s[i] <= "9":
            while i < n and "0" <= s[i] <= "9":
                i += 1
        else:
            raise CodecError("number_grammar")
        has_frac = False
        if i < n and s[i] == ".":
            i += 1
            j = i
            while i < n and "0" <= s[i] <= "9":
                i += 1
            if i == j:
                raise CodecError("number_grammar")
            has_frac = True
        if i < n and s[i] in "eE":
            i += 1
            if i < n and s[i] in "+-":
                i += 1
            j = i
            while i < n and "0" <= s[i] <= "9":
                i += 1
            if i == j:
                raise CodecError("number_grammar")
        tok = s[st:i]
        # a following digit (e.g. "01") would have stopped the int part at "0"
        # and the caller sees an unexpected token next; make it explicit
        if i < n and ("0" <= s[i] <= "9"):
            raise CodecError("number_grammar")
        self.i = i
        v = float(tok)
        if math.isinf(v):
            raise CodecError("number_non_finite")
        if self.reject_floats:
            if has_frac or v != math.floor(v):
                raise CodecError("number_grammar", "float rejected")
        return v


def parse_strict(
    data: bytes,
    *,
    max_raw_bytes: int = ENV_MAX_RAW,
    max_bytes: int = ENV_MAX_BYTES,
    max_depth: int = ENV_MAX_DEPTH,
    reject_floats: bool = False,
    accept_bom: bool = False,
):
    """Parse wire bytes under a serialization profile; return the value tree.

    accept_bom=True is the TS-compat leniency (KD-01); portable rejects.
    """
    if not isinstance(data, (bytes, bytearray)):
        raise CodecError("invalid_utf8", "not bytes")
    if len(data) > max_raw_bytes:
        raise CodecError("raw_too_large")
    if data[:3] == b"\xef\xbb\xbf":
        if accept_bom:
            data = data[3:]
        else:
            raise CodecError("bom")
    try:
        text = bytes(data).decode("utf-8")  # strict by default
    except UnicodeDecodeError:
        raise CodecError("invalid_utf8")
    value = _Parser(text, max_depth, reject_floats).parse_text()
    if len(jcs(value, max_depth=max_depth)) > max_bytes:
        raise CodecError("canonical_too_large")
    return value


# ----------------------------------------------------------------------------
# JCS (CRP-SER-020..026)
# ----------------------------------------------------------------------------

_ESC = {0x08: "\\b", 0x09: "\\t", 0x0A: "\\n", 0x0C: "\\f", 0x0D: "\\r", 0x22: '\\"', 0x5C: "\\\\"}


def _jcs_string(s: str) -> str:
    out = ['"']
    for ch in s:
        o = ord(ch)
        e = _ESC.get(o)
        if e is not None:
            out.append(e)
        elif o < 0x20:
            out.append("\\u%04x" % o)
        elif 0xD800 <= o <= 0xDFFF:
            raise CodecError("lone_surrogate")
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


def jcs_number(x: float) -> str:
    """ECMA-262 Number::toString(10) per CRP-SER-022."""
    if isinstance(x, bool) or not isinstance(x, float):
        raise CodecError("number_grammar", "not a float")
    if math.isnan(x) or math.isinf(x):
        raise CodecError("number_non_finite")
    if x == 0:
        return "0"
    neg = x < 0
    d = Decimal(repr(abs(x)))
    sign, digits, exp = d.as_tuple()
    digs = list(digits)
    # strip trailing zeros
    while len(digs) > 1 and digs[-1] == 0:
        digs.pop()
        exp += 1
    k = len(digs)
    n = k + exp  # value = 0.d1..dk * 10^n  (s * 10^(n-k))
    ds = "".join(str(c) for c in digs)
    if k <= n <= 21:
        r = ds + "0" * (n - k)
    elif 0 < n <= 21:
        r = ds[:n] + "." + ds[n:]
    elif -6 < n <= 0:
        r = "0." + "0" * (-n) + ds
    else:
        e = n - 1
        mant = ds[0] if k == 1 else ds[0] + "." + ds[1:]
        r = mant + "e" + ("+" if e >= 0 else "-") + str(abs(e))
    return ("-" if neg else "") + r


def _utf16_key(s: str) -> bytes:
    try:
        return s.encode("utf-16-be")
    except UnicodeEncodeError:
        raise CodecError("lone_surrogate")


def _ser(v, depth: int, max_depth: int, out: list) -> None:
    if v is None:
        out.append("null")
    elif v is True:
        out.append("true")
    elif v is False:
        out.append("false")
    elif isinstance(v, str):
        out.append(_jcs_string(v))
    elif isinstance(v, float):
        out.append(jcs_number(v))
    elif isinstance(v, list):
        if depth + 1 > max_depth:
            raise CodecError("depth_exceeded")
        out.append("[")
        first = True
        for e in v:
            if not first:
                out.append(",")
            first = False
            _ser(e, depth + 1, max_depth, out)
        out.append("]")
    elif isinstance(v, dict):
        if depth + 1 > max_depth:
            raise CodecError("depth_exceeded")
        out.append("{")
        first = True
        for k in sorted(v.keys(), key=_utf16_key):
            if not first:
                out.append(",")
            first = False
            out.append(_jcs_string(k))
            out.append(":")
            _ser(v[k], depth + 1, max_depth, out)
        out.append("}")
    else:
        raise CodecError("number_grammar", "unsupported value type %s" % type(v).__name__)


def jcs(value, *, max_depth: int = ENV_MAX_DEPTH, max_bytes: int | None = None) -> bytes:
    out: list = []
    _ser(value, 0, max_depth, out)
    try:
        b = "".join(out).encode("utf-8")
    except UnicodeEncodeError:
        raise CodecError("lone_surrogate")
    if max_bytes is not None and len(b) > max_bytes:
        raise CodecError("canonical_too_large")
    return b


def normalize_value(v):
    """Convert a Python JSON-ish tree (from json.load, ints allowed) into the value model."""
    if v is None or isinstance(v, (bool, str)):
        return v
    if isinstance(v, int):
        try:
            f = float(v)
        except OverflowError:
            raise CodecError("number_non_finite")
        return f
    if isinstance(v, float):
        if math.isnan(v) or math.isinf(v):
            raise CodecError("number_non_finite")
        return v
    if isinstance(v, list):
        return [normalize_value(e) for e in v]
    if isinstance(v, dict):
        return {k: normalize_value(e) for k, e in v.items()}
    raise CodecError("number_grammar", "unsupported type")


# ----------------------------------------------------------------------------
# base64url / base64 (CRP-SER-030..033)
# ----------------------------------------------------------------------------

_B64URL_RE = re.compile(r"[A-Za-z0-9_-]*", re.ASCII)
_B64STD_RE = re.compile(r"[A-Za-z0-9+/]*={0,2}", re.ASCII)


def b64url_encode(b: bytes) -> str:
    return base64.urlsafe_b64encode(bytes(b)).decode("ascii").rstrip("=")


def b64url_decode(s: str, expect_len: int | None = None, max_bytes: int | None = None) -> bytes:
    """Canonical unpadded base64url decode; raises CodecError('invalid_base64url').

    expect_len: fixed-size field (decoded length must equal it).
    max_bytes : variable-size field bound (decoded length must not exceed it).
    Both bound the TEXT length first (CRP-SER-032: len(s) <= ceil(4n/3)).
    """
    if not isinstance(s, str):
        raise CodecError("invalid_base64url")
    bound = expect_len if expect_len is not None else max_bytes
    if bound is not None:
        # CRP-SER-032: bound before allocating
        if len(s) > -(-4 * bound // 3):
            raise CodecError("invalid_base64url")
    if _B64URL_RE.fullmatch(s) is None:
        raise CodecError("invalid_base64url")
    if len(s) % 4 == 1:
        raise CodecError("invalid_base64url")
    pad = "=" * (-len(s) % 4)
    try:
        raw = base64.b64decode(s.replace("-", "+").replace("_", "/") + pad, validate=True)
    except Exception:
        raise CodecError("invalid_base64url")
    if b64url_encode(raw) != s:
        raise CodecError("invalid_base64url")
    if expect_len is not None and len(raw) != expect_len:
        raise CodecError("invalid_base64url")
    if max_bytes is not None and len(raw) > max_bytes:
        raise CodecError("invalid_base64url")
    return raw


def b64std_encode(b: bytes) -> str:
    return base64.b64encode(bytes(b)).decode("ascii")


def b64std_decode(s: str, expect_len: int | None = None, max_bytes: int | None = None) -> bytes:
    """Strict canonical padded standard base64 (CRP-SER-033)."""
    if not isinstance(s, str):
        raise CodecError("invalid_base64url")
    bound = expect_len if expect_len is not None else max_bytes
    if bound is not None and len(s) > 4 * (-(-bound // 3)):
        raise CodecError("invalid_base64url")
    if _B64STD_RE.fullmatch(s) is None or len(s) % 4 != 0:
        raise CodecError("invalid_base64url")
    try:
        raw = base64.b64decode(s, validate=True)
    except Exception:
        raise CodecError("invalid_base64url")
    if b64std_encode(raw) != s:
        raise CodecError("invalid_base64url")
    if expect_len is not None and len(raw) != expect_len:
        raise CodecError("invalid_base64url")
    if max_bytes is not None and len(raw) > max_bytes:
        raise CodecError("invalid_base64url")
    return raw
