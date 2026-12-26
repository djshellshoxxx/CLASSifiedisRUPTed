"""JCS (RFC 8785) restricted to the value domain of CR-PROTO-0004 section 11,
plus the digest of CRP-SER-030 / CRP-CYC-130.

Written from CR-PROTO-0002 section 4 and CR-PROTO-0004 section 11 only.
Domain: dict (str keys), list, str, bool, None, int (safe integers).
"""
import base64
import hashlib


class JcsError(Exception):
    pass


_ESC = {'"': '\\"', "\\": "\\\\", "\b": "\\b", "\t": "\\t", "\n": "\\n",
        "\f": "\\f", "\r": "\\r"}


def utf16_key(s):
    """Sort key giving UTF-16 code unit order (CRP-CYC-050).

    UTF-16BE bytes compare exactly like the code unit sequence. 'surrogatepass'
    lets a lone surrogate be ordered too (it can only occur in hosts that can
    hold one; strict JSON never delivers it).
    """
    return s.encode("utf-16-be", "surrogatepass")


def utf16_len(s):
    return len(s.encode("utf-16-le", "surrogatepass")) // 2


def has_lone_surrogate(s):
    try:
        s.encode("utf-8")
        return False
    except UnicodeEncodeError:
        return True


def _jcs_string(s, out):
    if has_lone_surrogate(s):
        raise JcsError("lone surrogate")  # CRP-SER-025
    out.append('"')
    for ch in s:
        e = _ESC.get(ch)
        if e is not None:
            out.append(e)
        elif ord(ch) < 0x20:
            out.append("\\u%04x" % ord(ch))
        else:
            out.append(ch)
    out.append('"')


def _jcs(v, out):
    if v is None:
        out.append("null")
    elif v is True:
        out.append("true")
    elif v is False:
        out.append("false")
    elif isinstance(v, int):
        out.append(str(v))
    elif isinstance(v, float):
        # Only integer-valued binary64 inside the safe range occurs in the
        # hashed domain (validated integers). Anything else is outside the
        # domain of this module.
        if v != v or v in (float("inf"), float("-inf")):
            raise JcsError("non-finite")
        if v == int(v) and abs(v) <= 2 ** 53 - 1:
            out.append(str(int(v)))
        else:
            raise JcsError("non-integer number outside supported domain")
    elif isinstance(v, str):
        _jcs_string(v, out)
    elif isinstance(v, (list, tuple)):
        out.append("[")
        first = True
        for x in v:
            if not first:
                out.append(",")
            first = False
            _jcs(x, out)
        out.append("]")
    elif isinstance(v, dict):
        out.append("{")
        first = True
        for k in sorted(v.keys(), key=utf16_key):
            if not first:
                out.append(",")
            first = False
            _jcs_string(k, out)
            out.append(":")
            _jcs(v[k], out)
        out.append("}")
    else:
        raise JcsError("unsupported type %r" % type(v))


def jcs(v):
    out = []
    _jcs(v, out)
    return "".join(out)


def digest(text):
    """base64url_nopad(SHA-256(UTF-8(text))), 43 chars (CRP-SER-030)."""
    h = hashlib.sha256(text.encode("utf-8")).digest()
    return base64.urlsafe_b64encode(h).decode("ascii").rstrip("=")
