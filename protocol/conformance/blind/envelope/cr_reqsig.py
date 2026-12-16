"""RFC 9421 request signatures + RFC 9530 Content-Digest profile (CR-PROTO-0008).

Request model used here (not specified by the text, see SPEC-GAPS A11):
  request = {"method": str, "target_uri": str,
             "headers": [[name, value], ...]  (or dict name->value),
             "body": str | bytes | None}
"""
from __future__ import annotations

import hashlib
import math
import re
from urllib.parse import urlsplit

import cr_codec as C
import cr_ed25519 as ED

REQUEST_WINDOW_SEC = 300
NONCE_TTL_SEC = 600
RELAY_REQUEST_TAG = "classrup/relay-request/v1"
FED_REQ = "FEDERATION_REQUEST_SIGNATURE_INVALID"
REQUIRED_COMPONENTS = ("@method", "@target-uri", "content-digest")
MAX_SAFE = 2**53 - 1


class ReqError(Exception):
    """FEDERATION_REQUEST_SIGNATURE_INVALID with optional reason; outcome in {invalid, stale, replayed}."""

    code = FED_REQ

    def __init__(self, reason: str | None = None, outcome: str = "invalid", step: str | None = None):
        super().__init__("%s reason=%s" % (step or "", reason))
        self.reason = reason
        self.outcome = outcome
        self.step = step


# ECMAScript String.prototype.trim set (WhiteSpace + LineTerminator). The spec says
# "trimmed" without defining the set (SPEC-GAPS A12/A19).
_JS_WS = (
    "\t\n\x0b\x0c\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008"
    "\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)


def js_trim(s: str) -> str:
    return s.strip(_JS_WS)


# ----------------------------------------------------------------------------
# Content-Digest (CRP-SIG-040..042)
# ----------------------------------------------------------------------------


def _body_bytes(body) -> bytes:
    if body is None:
        return b""
    if isinstance(body, str):
        return body.encode("utf-8")
    return bytes(body)


def content_digest(body) -> str:
    return "sha-256=:" + C.b64std_encode(hashlib.sha256(_body_bytes(body)).digest()) + ":"


def _parse_cd(header: str):
    """Return the 32 digest bytes of the single sha-256 member or raise ValueError."""
    if not isinstance(header, str):
        raise ValueError
    found = None
    for member in header.split(","):
        member = js_trim(member)
        eq = member.find("=")
        if eq < 1:
            raise ValueError("member")
        name = js_trim(member[:eq]).lower()
        value = js_trim(member[eq + 1 :])
        if name == "sha-256":
            if found is not None:
                raise ValueError("dup")
            if not (len(value) >= 2 and value[0] == ":" and value[-1] == ":"):
                raise ValueError("value")
            try:
                found = C.b64std_decode(value[1:-1], 32)
            except C.CodecError:
                raise ValueError("b64")
    if found is None:
        raise ValueError("no sha-256")
    return found


def content_digest_matches(header, body) -> bool:
    try:
        got = _parse_cd(header)
    except ValueError:
        return False
    want = hashlib.sha256(_body_bytes(body)).digest()
    diff = 0
    for a, b in zip(got, want):
        diff |= a ^ b
    return diff == 0 and len(got) == len(want)


# ----------------------------------------------------------------------------
# headers
# ----------------------------------------------------------------------------


def _header_pairs(headers):
    if headers is None:
        return []
    if isinstance(headers, dict):
        return [(k, v) for k, v in headers.items()]
    return [(h[0], h[1]) for h in headers]


def header_lookup(headers, name: str):
    """Case-insensitive; two spellings of one name = ambiguous = absent (CRP-SIG-043)."""
    spellings = {}
    for k, v in _header_pairs(headers):
        if not isinstance(k, str):
            continue
        if k.lower() == name.lower():
            spellings[k] = v  # same spelling twice: last wins (Record semantics)
    if len(spellings) != 1:
        return None
    return next(iter(spellings.values()))


# ----------------------------------------------------------------------------
# target URI helpers
# ----------------------------------------------------------------------------

_SCHEME_RE = re.compile(r"[A-Za-z][A-Za-z0-9+.-]*", re.ASCII)


def uri_is_absolute(uri) -> bool:
    """Minimal absolute-URL check (the text only says "MUST parse as an absolute URL")."""
    if not isinstance(uri, str) or uri == "":
        return False
    for ch in uri:
        o = ord(ch)
        if o <= 0x20 or o == 0x7F:
            return False
    if "://" not in uri:
        # scheme:opaque forms
        sch, sep, rest = uri.partition(":")
        return bool(sep) and _SCHEME_RE.fullmatch(sch) is not None and rest != ""
    try:
        sp = urlsplit(uri)
    except ValueError:
        return False
    if _SCHEME_RE.fullmatch(sp.scheme or "") is None:
        return False
    if sp.scheme.lower() in ("http", "https", "ws", "wss", "ftp"):
        try:
            host = sp.hostname
            sp.port  # noqa: B018  (validates the port)
        except ValueError:
            return False
        if not host:
            return False
    return True


_NORMAL_URI = re.compile(
    r"(?P<scheme>https?)://"
    r"(?P<host>[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|\[[0-9a-f:.]+\])"
    r"(?::(?P<port>[1-9][0-9]{0,4}))?"
    r"(?P<path>/(?:[A-Za-z0-9._~!$&()*+,;=:@/-]|%[0-9A-Fa-f]{2})*)"
    r"(?:\?(?P<query>(?:[A-Za-z0-9._~!$&()*+,;=:@/?-]|%[0-9A-Fa-f]{2})*))?",
    re.ASCII,
)


def _normal_http_uri(uri: str):
    """Fail-closed grammar for URIs whose derived components (@authority, @path ...) we resolve.

    Only an http(s) URI that is already in a canonical lower-case, dot-segment-free form is
    resolved; anything else is refused instead of being re-normalized (KD-14).
    """
    m = _NORMAL_URI.fullmatch(uri)
    if m is None:
        return None
    port = m.group("port")
    if port is not None:
        if int(port) > 65535 or int(port) == {"http": 80, "https": 443}[m.group("scheme")]:
            return None
    for seg in m.group("path").split("/"):
        if seg in (".", "..") or seg.lower() in ("%2e", "%2e%2e", ".%2e", "%2e."):
            return None
    return m


_METHOD_RE = re.compile(r"[!#$%&'*+.^_`|~0-9A-Za-z-]+", re.ASCII)


def _component_value(comp: str, method: str, target_uri: str, headers):
    if comp == "@method":
        return method.upper()
    if comp == "@target-uri":
        return target_uri
    if comp in ("@authority", "@scheme", "@path", "@query", "@request-target"):
        m = _normal_http_uri(target_uri)
        if m is None:
            return None
        if comp == "@scheme":
            return m.group("scheme")
        if comp == "@authority":
            return m.group("host") + (":" + m.group("port") if m.group("port") else "")
        if comp == "@path":
            return m.group("path")
        if comp == "@query":
            return "?" + (m.group("query") or "")
        q = m.group("query")
        return m.group("path") + ("?" + q if q else "")
    if comp.startswith("@"):
        return None
    if comp != comp.lower():
        return None
    v = header_lookup(headers, comp)
    if v is None:
        return None
    return js_trim(v) if isinstance(v, str) else None


def build_signature_base(method: str, target_uri: str, headers, covered, params: str) -> bytes:
    """CRP-SIG-044. Raises KeyError (unresolvable component) or ValueError (malformed input)."""
    if not isinstance(method, str) or _METHOD_RE.fullmatch(method) is None:
        raise ValueError("method")
    if not uri_is_absolute(target_uri):
        raise ValueError("target_uri")
    if not isinstance(covered, (list, tuple)) or len(covered) == 0:
        raise ValueError("covered empty")
    if len(set(covered)) != len(covered):
        raise ValueError("covered duplicate")
    for comp in covered:
        if not isinstance(comp, str) or comp == "" or comp == "@signature-params":
            raise ValueError("covered name")
    lines = []
    for comp in covered:
        val = _component_value(comp, method, target_uri, headers)
        if val is None:
            raise KeyError(comp)
        lines.append('"%s": %s' % (comp, val))
    lines.append('"@signature-params": ' + params)
    return "\n".join(lines).encode("utf-8")


# ----------------------------------------------------------------------------
# signing (CRP-SIG-042..045, 050..052)
# ----------------------------------------------------------------------------


def _quote(s: str) -> str:
    if not isinstance(s, str) or s == "":
        raise ReqError("invalid_param", step="sign")
    for ch in s:
        o = ord(ch)
        if o < 0x20 or o == 0x7F:
            raise ReqError("invalid_param", step="sign")
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"') + '"'


def sign_request(
    seed: bytes,
    keyid: str,
    nonce: str,
    now_ms: int,
    request: dict,
    profile: str = "device",
    expires: int | None = None,
) -> dict:
    """Return {signature_input, signature, content_digest, headers, base, params}.

    `expires` is an ABSOLUTE epoch-second value (SPEC-GAPS A18).
    """
    method = request["method"]
    target = request["target_uri"]
    if not uri_is_absolute(target):
        raise ReqError("invalid_target_uri", step="sign")
    if isinstance(now_ms, bool) or not isinstance(now_ms, (int, float)) or not math.isfinite(now_ms):
        raise ReqError("invalid_now", step="sign")
    created = int(math.floor(now_ms / 1000))
    if created < 0 or created > MAX_SAFE:
        raise ReqError("invalid_now", step="sign")
    if profile == "device":
        if expires is None:
            expires = created + REQUEST_WINDOW_SEC
    elif profile == "relay":
        pass
    else:
        raise ValueError("profile")
    if expires is not None:
        if not (isinstance(expires, int) and created < expires <= created + REQUEST_WINDOW_SEC):
            raise ReqError("expires_bound", step="sign")
    cd = content_digest(request.get("body"))
    hdrs = [(k, v) for k, v in _header_pairs(request.get("headers")) if k.lower() != "content-digest"]
    hdrs.append(("Content-Digest", cd))
    params = '("@method" "@target-uri" "content-digest");created=%d' % created
    if expires is not None:
        params += ";expires=%d" % expires
    params += ";keyid=%s;nonce=%s;alg=\"ed25519\"" % (_quote(keyid), _quote(nonce))
    if profile == "device":
        params += ';tag="%s"' % RELAY_REQUEST_TAG
    try:
        base = build_signature_base(method, target, hdrs, REQUIRED_COMPONENTS, params)
    except (KeyError, ValueError):
        raise ReqError("invalid_request", step="sign")
    sig = ED.sign(bytes(seed), base)
    return {
        "signature_input": "sig1=" + params,
        "signature": "sig1=:" + C.b64std_encode(sig) + ":",
        "content_digest": cd,
        "headers": hdrs,
        "base": base,
        "params": params,
    }


# ----------------------------------------------------------------------------
# Signature-Input / Signature parsing (CRP-SIG-046, 047)
# ----------------------------------------------------------------------------

_LABEL_RE = re.compile(r"[a-zA-Z0-9_.*-]+", re.ASCII)
_PNAME_RE = re.compile(r"[a-z0-9_*-]+", re.ASCII)
_INT_RE = re.compile(r"0|[1-9][0-9]*", re.ASCII)


class _Bad(Exception):
    pass


def _read_quoted(s: str, i: int):
    """s[i] == '"'; return (value, next_index). Only \\ and \" escapes; no other restriction."""
    assert s[i] == '"'
    i += 1
    out = []
    n = len(s)
    while True:
        if i >= n:
            raise _Bad("unterminated")
        c = s[i]
        if c == '"':
            return "".join(out), i + 1
        if c == "\\":
            i += 1
            if i >= n or s[i] not in '\\"':
                raise _Bad("escape")
            out.append(s[i])
            i += 1
            continue
        out.append(c)
        i += 1


def parse_signature_input(hv: str) -> dict:
    """Return {label, covered, params(dict), params_text}. Raises _Bad.  `hv` is already trimmed."""
    if not isinstance(hv, str) or len(hv) > 4096:
        raise _Bad("size")
    eq = hv.find("=")
    if eq < 1:
        raise _Bad("label")
    label = hv[:eq]
    if _LABEL_RE.fullmatch(label) is None:
        raise _Bad("label")
    s = hv[eq + 1 :].lstrip(_JS_WS)  # leading whitespace after "=" is not part of <params>
    params_text = s
    if not s.startswith("("):
        raise _Bad("list")
    i = 1
    covered = []
    n = len(s)
    while True:
        while i < n and s[i] == " ":
            i += 1
        if i >= n:
            raise _Bad("list end")
        if s[i] == ")":
            i += 1
            break
        if s[i] != '"':
            raise _Bad("component")
        if covered and s[i - 1] != " ":
            raise _Bad("separator")
        comp, i = _read_quoted(s, i)
        if comp == "":
            raise _Bad("empty component")  # CRP-SIG-046: components are non-empty quoted strings
        covered.append(comp)
    params: dict = {}
    while i < n:
        if s[i] != ";":
            raise _Bad("param sep")
        i += 1
        j = i
        while j < n and s[j] not in "=;":
            j += 1
        name = s[i:j]
        if _PNAME_RE.fullmatch(name) is None or name in params:
            raise _Bad("param name")
        if j >= n or s[j] != "=":
            raise _Bad("bare param")
        i = j + 1
        if i >= n:
            raise _Bad("param value")
        if s[i] == '"':
            val, i = _read_quoted(s, i)
            params[name] = ("q", val)
        else:
            j = i
            while j < n and s[j] != ";":
                j += 1
            tok = s[i:j]
            i = j
            params[name] = ("t", tok)
    out: dict = {}
    for name in ("created", "expires"):
        if name in params:
            kind, tok = params[name]
            if kind == "q":
                continue  # a quoted value is an unrecognised quoted parameter: ignored
            if _INT_RE.fullmatch(tok) is None or int(tok) > MAX_SAFE:
                raise _Bad(name)
            out[name] = int(tok)
    for name in ("keyid", "nonce", "alg", "tag"):
        if name in params:
            kind, val = params[name]
            if kind != "q":
                raise _Bad(name)
            out[name] = val
    for name, (kind, val) in params.items():
        if name in ("created", "expires", "keyid", "nonce", "alg", "tag"):
            continue
        if kind != "q":
            raise _Bad("unrecognised unquoted param")
    for name in ("created", "keyid", "nonce", "alg"):
        if name not in out:
            raise _Bad("missing " + name)
    if out["keyid"] == "" or out["nonce"] == "" or out["alg"] != "ed25519":
        raise _Bad("values")
    return {"label": label, "covered": covered, "params": out, "params_text": params_text}


def parse_signature_header(hv: str, label: str) -> bytes:
    if not isinstance(hv, str) or len(hv) > 1024:
        raise _Bad("size")
    prefix = label + "=:"
    if not hv.startswith(prefix) or not hv.endswith(":") or len(hv) < len(prefix) + 1:
        raise _Bad("form")
    b64 = hv[len(prefix) : -1]
    if ":" in b64 or "," in b64:
        raise _Bad("multiple")
    try:
        return C.b64std_decode(b64, 64)
    except C.CodecError:
        raise _Bad("b64")


# ----------------------------------------------------------------------------
# nonce store (CRP-SIG-062)
# ----------------------------------------------------------------------------


class NonceStore:
    def __init__(self, capacity: int = 10000):
        self.capacity = capacity
        self.entries: dict = {}

    def check_and_insert(self, keyid: str, nonce: str, now_ms: int, expires_at_ms: int) -> bool:
        k = (keyid, nonce)
        cur = self.entries.get(k)
        if cur is not None and cur > now_ms:
            return False
        if cur is None and len(self.entries) >= self.capacity:
            self.entries = {kk: v for kk, v in self.entries.items() if v > now_ms}
            if len(self.entries) >= self.capacity:
                return False  # fail closed
        self.entries[k] = expires_at_ms
        return True


# ----------------------------------------------------------------------------
# verification (CRP-SIG-060)
# ----------------------------------------------------------------------------


def verify_request(request: dict, resolve_key, nonce_store, now_ms, profile: str | None = None) -> dict:
    """resolve_key(keyid) -> (pk_bytes, kind) | None ; may raise.

    Returns {keyid, nonce, created, ...} or raises ReqError(reason, outcome, step).
    """
    # RS01
    if not isinstance(request, dict) or not isinstance(request.get("method"), str) or not isinstance(
        request.get("target_uri"), str
    ):
        raise ReqError(None, "invalid", "RS01")
    if isinstance(now_ms, bool) or not isinstance(now_ms, (int, float)) or not math.isfinite(now_ms):
        raise ReqError(None, "invalid", "RS01")
    headers = request.get("headers")
    method = request["method"]
    target = request["target_uri"]
    body = request.get("body")
    # RS02
    h_si = header_lookup(headers, "signature-input")
    h_sg = header_lookup(headers, "signature")
    h_cd = header_lookup(headers, "content-digest")
    for hv in (h_si, h_sg, h_cd):
        if not isinstance(hv, str) or hv == "":
            raise ReqError(None, "invalid", "RS02")
    h_si, h_sg, h_cd = js_trim(h_si), js_trim(h_sg), js_trim(h_cd)
    # RS03
    try:
        si = parse_signature_input(h_si)
    except _Bad:
        raise ReqError(None, "invalid", "RS03")
    covered = si["covered"]
    p = si["params"]
    # RS04
    for c in REQUIRED_COMPONENTS:
        if c not in covered:
            raise ReqError(None, "invalid", "RS04")
    # RS05
    try:
        sig = parse_signature_header(h_sg, si["label"])
    except _Bad:
        raise ReqError(None, "invalid", "RS05")
    # RS06 profile / tag / expires (only `missing_expires` carries a reason here)
    tag = p.get("tag")
    expires = p.get("expires")
    if profile == "device":
        if expires is None or tag is None or tag != RELAY_REQUEST_TAG:
            raise ReqError(None, "invalid", "RS06")
    elif profile == "relay":
        if tag is not None:
            raise ReqError(None, "invalid", "RS06")
    else:
        if tag is not None:
            if tag != RELAY_REQUEST_TAG:
                raise ReqError(None, "invalid", "RS06")
            if expires is None:
                raise ReqError("missing_expires", "invalid", "RS06")
    created = p["created"]
    # RS07
    if abs(now_ms - created * 1000) > REQUEST_WINDOW_SEC * 1000:
        raise ReqError("created_window", "stale", "RS07")
    # RS08
    if expires is not None:
        if not (created < expires <= created + REQUEST_WINDOW_SEC):
            raise ReqError("expires_bound", "invalid", "RS08")
        if now_ms > expires * 1000:
            raise ReqError("expired", "stale", "RS08")
    # RS09
    if not content_digest_matches(h_cd, body):
        raise ReqError("content_digest", "invalid", "RS09")
    # RS10
    keyid = p["keyid"]
    try:
        res = resolve_key(keyid)
    except Exception:
        raise ReqError("key_resolution", "invalid", "RS10")
    if res is None:
        raise ReqError("unknown_key", "invalid", "RS10")
    pk, kind = res
    if not isinstance(pk, (bytes, bytearray)) or len(pk) != 32:
        raise ReqError("unknown_key", "invalid", "RS10")
    if kind not in ("device", "peer_relay"):
        raise ReqError("profile_key_mismatch", "invalid", "RS10")
    if profile == "device" and kind != "device":
        raise ReqError("profile_key_mismatch", "invalid", "RS10")
    if profile == "relay" and kind != "peer_relay":
        raise ReqError("profile_key_mismatch", "invalid", "RS10")
    if kind == "device":
        if tag is None:
            raise ReqError("missing_device_tag", "invalid", "RS10")
        if expires is None:
            raise ReqError("missing_expires", "invalid", "RS10")
    else:
        if tag is not None:
            raise ReqError("tag_key_mismatch", "invalid", "RS10")
    # RS11
    try:
        base = build_signature_base(method, target, headers, covered, si["params_text"])
    except (KeyError, ValueError):
        raise ReqError("bad_signature", "invalid", "RS11")
    if not ED.verify_strict(bytes(pk), base, sig):
        raise ReqError("bad_signature", "invalid", "RS11")
    # RS12
    if not nonce_store.check_and_insert(keyid, p["nonce"], int(now_ms), created * 1000 + NONCE_TTL_SEC * 1000):
        raise ReqError("replay", "replayed", "RS12")
    return {"keyid": keyid, "nonce": p["nonce"], "created": created, "kind": kind}
