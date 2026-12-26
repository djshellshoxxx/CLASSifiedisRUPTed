"""RFC 9421 request-signature profile of CR-PROTO-0008 (CRP-SIG-040..075).

Blind re-implementation, round 2: written from the specification text of
CR-PROTO-0008 (plus CR-PROTO-0002/0003/0007 for the referenced base64 and
Ed25519 rules).  Only the three allowed helper modules are imported, and they
are imported unchanged, from their file paths:

    cr_ed25519  strict Ed25519 verify / sign (CRP-SIG-001..005)
    cr_codec    canonical padded base64 (CRP-SER-033)

Everything else (header model, trim, header lookup, Signature-Input and
Signature parsing, Content-Digest, the normal-form URI grammar, signature base,
profiles, verification order, nonce store, signer) is implemented here.
"""
from __future__ import annotations

import hashlib
import hmac
import importlib.util
import math
import os
import re
import threading

_HERE = os.path.dirname(os.path.abspath(__file__))
_ENVELOPE = os.path.join(_HERE, "..", "envelope")


def _load(name: str):
    path = os.path.join(_ENVELOPE, name + ".py")
    spec = importlib.util.spec_from_file_location("_blind_" + name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


cr_ed25519 = _load("cr_ed25519")
cr_codec = _load("cr_codec")

# --------------------------------------------------------------------------
# Constants (CRP-SIG-064)
# --------------------------------------------------------------------------
REQUEST_WINDOW_SEC = 300
NONCE_TTL_SEC = 600
RELAY_REQUEST_TAG = "classrup/relay-request/v1"
WIRE_CODE = "FEDERATION_REQUEST_SIGNATURE_INVALID"
MAX_SAFE_INT = 2**53 - 1
REQUIRED_COMPONENTS = ("@method", "@target-uri", "content-digest")

# --------------------------------------------------------------------------
# trim, UTF-16 length, UTF-8 (CRP-SIG-049)
# --------------------------------------------------------------------------
_TRIM_CHARS = (
    "\u0009\u000a\u000b\u000c\u000d   "
    "           "
    "    　﻿"
)
assert len(_TRIM_CHARS) == 25


def js_trim(s: str) -> str:
    return s.strip(_TRIM_CHARS)


def u16len(s: str) -> int:
    return len(s.encode("utf-16-le", "surrogatepass")) // 2


def utf8(s: str) -> bytes:
    """UTF-8 bytes; a lone surrogate becomes U+FFFD (WHATWG encoder)."""
    try:
        return s.encode("utf-8")
    except UnicodeEncodeError:
        return s.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "replace").encode("utf-8")


def body_bytes(body) -> bytes:
    if body is None:
        return b""
    if isinstance(body, (bytes, bytearray)):
        return bytes(body)
    return utf8(body)


# --------------------------------------------------------------------------
# Header model (CRP-SIG-049)
# --------------------------------------------------------------------------
def header_lookup(headers, name: str):
    """Value of the header, or None when absent or ambiguous (>1 entries)."""
    ln = name.lower()
    found = [v for (n, v) in headers if n.lower() == ln]
    if len(found) != 1:
        return None
    return found[0]


def mandatory_header(headers, name: str):
    """Mandatory headers: ambiguous, absent and empty-valued all count as absent."""
    v = header_lookup(headers, name)
    if v is None or v == "":
        return None
    return v


# --------------------------------------------------------------------------
# Content-Digest (CRP-SIG-040..042)
# --------------------------------------------------------------------------
def compute_content_digest(body) -> str:
    d = hashlib.sha256(body_bytes(body)).digest()
    return "sha-256=:" + cr_codec.b64std_encode(d) + ":"


def parse_content_digest(value: str):
    """32 digest bytes of the single sha-256 member, or None (malformed)."""
    v = js_trim(value)
    sha = None
    for member in v.split(","):
        i = member.find("=")
        if i < 1:
            return None
        name = js_trim(member[:i]).lower()
        val = js_trim(member[i + 1:])
        if name == "":
            return None
        if name == "sha-256":
            if sha is not None:
                return None
            sha = val
    if sha is None:
        return None
    if len(sha) < 3 or sha[0] != ":" or sha[-1] != ":":
        return None
    try:
        return cr_codec.b64std_decode(sha[1:-1], expect_len=32)
    except Exception:
        return None


def verify_content_digest(header_value: str, body) -> bool:
    got = parse_content_digest(header_value)
    if got is None:
        return False
    want = hashlib.sha256(body_bytes(body)).digest()
    return hmac.compare_digest(got, want)


# --------------------------------------------------------------------------
# Target URI normal form (CRP-SIG-070) and derived components (CRP-SIG-071)
# --------------------------------------------------------------------------
_PATH_RE = re.compile(r"(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/]|%[0-9A-Fa-f]{2})*", re.ASCII)
_QUERY_RE = re.compile(r"(?:[A-Za-z0-9\-._~!$&()*+,;=:@/?]|%[0-9A-Fa-f]{2})*", re.ASCII)
_LABEL_RE = re.compile(r"[a-z0-9\-]+", re.ASCII)
_DIGITS_RE = re.compile(r"[0-9]+", re.ASCII)
_PORT_RE = re.compile(r"[0-9]{1,5}", re.ASCII)
_DOT_SEGMENTS = {".", "..", "%2e", ".%2e", "%2e.", "%2e%2e"}


def _host_ok(host: str) -> bool:
    labels = host.split(".")
    for lab in labels:
        if not _LABEL_RE.fullmatch(lab):
            return False
        if lab.startswith("xn--"):
            return False
    last = labels[-1]
    if _DIGITS_RE.fullmatch(last):
        # must be a canonical dotted quad
        if len(labels) != 4:
            return False
        for lab in labels:
            if not _DIGITS_RE.fullmatch(lab):
                return False
            if len(lab) > 1 and lab[0] == "0":
                return False
            if int(lab) > 255:
                return False
        return True
    if last.startswith("0x"):
        return False
    return True


def parse_target_uri(uri):
    """Return dict(scheme, authority, path, query) for a normal-form URI, else None."""
    if not isinstance(uri, str):
        return None
    if uri.startswith("https://"):
        scheme, rest = "https", uri[8:]
    elif uri.startswith("http://"):
        scheme, rest = "http", uri[7:]
    else:
        return None
    slash = rest.find("/")
    if slash < 0:
        return None
    authority, pathq = rest[:slash], rest[slash:]
    q = pathq.find("?")
    if q < 0:
        path, query = pathq, None
    else:
        path, query = pathq[:q], pathq[q + 1:]
    # authority = host [ ":" port ]
    host, colon, port = authority.partition(":")
    if not _host_ok(host):
        return None
    if colon:
        if not _PORT_RE.fullmatch(port):
            return None
        if len(port) > 1 and port[0] == "0":
            return None
        pv = int(port)
        if pv > 65535:
            return None
        if (scheme == "http" and pv == 80) or (scheme == "https" and pv == 443):
            return None
    if not _PATH_RE.fullmatch(path):
        return None
    for seg in path.split("/"):
        if seg.lower() in _DOT_SEGMENTS:
            return None
    if query is not None and not _QUERY_RE.fullmatch(query):
        return None
    return {"scheme": scheme, "authority": authority, "path": path, "query": query}


# --------------------------------------------------------------------------
# Signature base (CRP-SIG-043, 044, 071, 072)
# --------------------------------------------------------------------------
def build_signature_base(method, target_uri, headers, covered, params):
    """Signature base string, or None when building fails (CRP-SIG-072)."""
    if not covered:
        return None
    if not isinstance(method, str) or method == "":
        return None
    uri = parse_target_uri(target_uri)
    if uri is None:
        return None
    seen = set()
    lines = []
    for name in covered:
        if name == "" or name == "@signature-params" or name in seen:
            return None
        seen.add(name)
        if name.startswith("@"):
            if name == "@method":
                val = method.upper()
            elif name == "@target-uri":
                val = target_uri
            elif name == "@scheme":
                val = uri["scheme"]
            elif name == "@authority":
                val = uri["authority"]
            elif name == "@path":
                val = uri["path"]
            elif name == "@query":
                val = "?" + (uri["query"] or "")
            elif name == "@request-target":
                val = uri["path"] + ("?" + uri["query"] if uri["query"] else "")
            else:
                return None
        else:
            if name != name.lower():
                return None
            raw = header_lookup(headers, name)
            if raw is None:
                return None
            val = js_trim(raw)
        lines.append('"%s": %s' % (name, val))
    lines.append('"@signature-params": ' + params)
    return "\n".join(lines)


# --------------------------------------------------------------------------
# Signature-Input / Signature parsing (CRP-SIG-046, 047)
# --------------------------------------------------------------------------
_LABEL_TOKEN_RE = re.compile(r"[A-Za-z0-9_.*\-]+", re.ASCII)
_PNAME_RE = re.compile(r"[a-z0-9_*\-]+", re.ASCII)
_INT_RE = re.compile(r"0|[1-9][0-9]*", re.ASCII)


def _quoted(s: str, pos: int):
    """Parse a quoted string at s[pos] == '"'.  (value, next_pos) or None."""
    assert s[pos] == '"'
    i = pos + 1
    out = []
    n = len(s)
    while i < n:
        c = s[i]
        if c == "\\":
            if i + 1 >= n or s[i + 1] not in ('\\', '"'):
                return None
            out.append(s[i + 1])
            i += 2
        elif c == '"':
            return "".join(out), i + 1
        else:
            out.append(c)
            i += 1
    return None


class SigInput:
    __slots__ = ("label", "params", "covered", "created", "expires", "keyid", "nonce", "alg", "tag")


def parse_signature_input(raw: str):
    """Parse a Signature-Input header value (CRP-SIG-046) or return None."""
    if not (1 <= u16len(raw) <= 4096):
        return None
    v = js_trim(raw)
    eq = v.find("=")
    if eq < 0:
        return None
    label = js_trim(v[:eq])
    if not _LABEL_TOKEN_RE.fullmatch(label):
        return None
    tail = js_trim(v[eq + 1:])
    n = len(tail)
    if n == 0 or tail[0] != "(":
        return None
    pos = 1
    while pos < n and tail[pos] == " ":
        pos += 1
    items = []
    while True:
        if pos >= n or tail[pos] != '"':
            return None
        r = _quoted(tail, pos)
        if r is None:
            return None
        s, pos = r
        if s == "":
            return None
        items.append(s)
        if pos < n and tail[pos] == " ":
            while pos < n and tail[pos] == " ":
                pos += 1
            if pos < n and tail[pos] == ")":
                break
            continue
        if pos < n and tail[pos] == ")":
            break
        return None
    pos += 1  # ')'
    quoted_vals = {}
    int_vals = {}
    seen = set()
    while pos < n:
        if tail[pos] != ";":
            return None
        pos += 1
        m = _PNAME_RE.match(tail, pos)
        if not m:
            return None
        name = m.group(0)
        pos = m.end()
        if name in seen:
            return None
        seen.add(name)
        if pos >= n or tail[pos] != "=":
            return None
        pos += 1
        if pos >= n:
            return None
        if tail[pos] == '"':
            r = _quoted(tail, pos)
            if r is None:
                return None
            quoted_vals[name], pos = r
        else:
            if name not in ("created", "expires"):
                return None
            m = _INT_RE.match(tail, pos)
            if not m:
                return None
            iv = int(m.group(0))
            if iv > MAX_SAFE_INT:
                return None
            int_vals[name] = iv
            pos = m.end()
    si = SigInput()
    si.label = label
    si.params = tail
    si.covered = items
    si.created = int_vals.get("created")
    si.expires = int_vals.get("expires")
    si.keyid = quoted_vals.get("keyid")
    si.nonce = quoted_vals.get("nonce")
    si.alg = quoted_vals.get("alg")
    si.tag = quoted_vals.get("tag")
    if si.created is None or not si.keyid or not si.nonce or si.alg != "ed25519":
        return None
    return si


def parse_signature_header(raw: str, label: str):
    """64 signature bytes of `<label>=:<b64>:` (CRP-SIG-047) or None."""
    if not (1 <= u16len(raw) <= 1024):
        return None
    v = js_trim(raw)
    prefix = label + "=:"
    if not v.startswith(prefix) or len(v) < len(prefix) + 1 or not v.endswith(":"):
        return None
    try:
        return cr_codec.b64std_decode(v[len(prefix):-1], expect_len=64)
    except Exception:
        return None


# --------------------------------------------------------------------------
# Nonce store (CRP-SIG-061, 062)
# --------------------------------------------------------------------------
class StoreUnavailable(Exception):
    pass


class InMemoryNonceStore:
    """Atomic insert-if-absent keyed on the (keyid, nonce) pair itself."""

    def __init__(self, capacity: int = 10000):
        self._cap = capacity
        self._d = {}
        self._lock = threading.Lock()

    def preload(self, keyid, nonce, expires_at_ms):
        with self._lock:
            self._d[(keyid, nonce)] = expires_at_ms

    def check_and_insert(self, keyid, nonce, now_ms, expires_at_ms) -> bool:
        key = (keyid, nonce)
        with self._lock:
            e = self._d.get(key)
            if e is not None and e > now_ms:
                return False
            if e is None and len(self._d) >= self._cap:
                for k in [k for k, x in self._d.items() if x <= now_ms]:
                    del self._d[k]
                if len(self._d) >= self._cap:
                    # fail closed; never evict an unexpired entry of another pair
                    raise StoreUnavailable("nonce store full")
            self._d[key] = expires_at_ms
            return True


# --------------------------------------------------------------------------
# Verification (CRP-SIG-060)
# --------------------------------------------------------------------------
def _fail(reason=None, outcome="invalid"):
    r = {"ok": False, "outcome": outcome, "code": WIRE_CODE}
    if reason is not None:
        r["reason"] = reason
    return r


def verify_request(request, resolve_key, nonce_store, now_ms, profile=None):
    """request: dict(method, target_uri, headers=[(name, value)], body).

    resolve_key(keyid) -> None | dict(public_key=bytes, kind=str); may raise.
    Returns dict: ok, outcome, [reason], and on success keyid, kind, [tag].
    """
    # RS01
    if not isinstance(request, dict) or "headers" not in request:
        return _fail()
    if isinstance(now_ms, bool) or not isinstance(now_ms, (int, float)) or not math.isfinite(now_ms):
        return _fail()
    headers = request["headers"]
    # RS02
    h_si = mandatory_header(headers, "Signature-Input")
    h_sig = mandatory_header(headers, "Signature")
    h_cd = mandatory_header(headers, "Content-Digest")
    if h_si is None or h_sig is None or h_cd is None:
        return _fail()
    # RS03
    si = parse_signature_input(h_si)
    if si is None:
        return _fail()
    # RS04
    for c in REQUIRED_COMPONENTS:
        if c not in si.covered:
            return _fail()
    # RS05
    sig = parse_signature_header(h_sig, si.label)
    if sig is None:
        return _fail()
    # RS06
    tag = si.tag
    if profile == "device":
        if tag is None or tag != RELAY_REQUEST_TAG or si.expires is None:
            return _fail()
    elif profile == "relay":
        if tag is not None:
            return _fail()
    else:
        if tag is not None and tag != RELAY_REQUEST_TAG:
            return _fail()
        if tag == RELAY_REQUEST_TAG and si.expires is None:
            return _fail("missing_expires")
    # RS07
    created = si.created
    if abs(now_ms - created * 1000) > REQUEST_WINDOW_SEC * 1000:
        return _fail("created_window", "stale")
    # RS08
    if si.expires is not None:
        if not (created < si.expires <= created + REQUEST_WINDOW_SEC):
            return _fail("expires_bound")
        if now_ms > si.expires * 1000:
            return _fail("expired", "stale")
    # RS09
    if not verify_content_digest(h_cd, request.get("body")):
        return _fail("content_digest")
    # RS10
    try:
        key = resolve_key(si.keyid)
    except Exception:
        return _fail("key_resolution")
    if key is None:
        return _fail("unknown_key")
    pk = key.get("public_key")
    if not isinstance(pk, (bytes, bytearray)) or len(pk) != 32:
        return _fail("unknown_key")
    kind = key.get("kind")
    if profile == "device" and kind != "device":
        return _fail("profile_key_mismatch")
    if profile == "relay" and kind != "peer_relay":
        return _fail("profile_key_mismatch")
    if tag == RELAY_REQUEST_TAG and kind != "device":
        return _fail("tag_key_mismatch")
    if kind == "device":
        if tag is None:
            return _fail("missing_device_tag")
        if si.expires is None:
            return _fail("missing_expires")
    elif kind != "peer_relay":
        # CRP-SIG-053: unknown kind in a dynamically typed language fails closed
        return _fail("profile_key_mismatch")
    # RS11
    base = build_signature_base(
        request.get("method"), request.get("target_uri"), headers, si.covered, si.params
    )
    if base is None:
        return _fail()
    if not cr_ed25519.verify_strict(bytes(pk), utf8(base), sig):
        return _fail("bad_signature")
    # RS12
    try:
        fresh = nonce_store.check_and_insert(si.keyid, si.nonce, now_ms, created * 1000 + NONCE_TTL_SEC * 1000)
    except Exception:
        return {"ok": False, "outcome": "unavailable", "code": "DEPENDENCY_UNAVAILABLE"}
    if not fresh:
        return _fail("replay", "replayed")
    res = {"ok": True, "outcome": "ok", "keyid": si.keyid, "kind": kind}
    if tag is not None:
        res["tag"] = tag
    return res


# --------------------------------------------------------------------------
# Signing (CRP-SIG-042, 045, 050, 051, 054, 073)
# --------------------------------------------------------------------------
class SignError(Exception):
    """FEDERATION_REQUEST_SIGNATURE_INVALID with no reason."""


_BAD_CTRL = re.compile("[\u0000-\u001f\u007f]")


def _quote(s: str) -> str:
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"') + '"'


def sign_request(seed: bytes, keyid, nonce, now_ms, request, options=None):
    options = options or {}
    for s in (keyid, nonce):
        if not isinstance(s, str) or s == "" or _BAD_CTRL.search(s):
            raise SignError("keyid/nonce")
    if (
        isinstance(now_ms, bool)
        or not isinstance(now_ms, (int, float))
        or not math.isfinite(now_ms)
        or now_ms < 0
    ):
        raise SignError("now")
    profile = options.get("profile", "device")
    if profile not in ("device", "relay"):
        raise SignError("profile")
    lifetime = None
    if "expires_in_sec" in options:
        lt = options["expires_in_sec"]
        if isinstance(lt, bool) or not isinstance(lt, (int, float)) or not math.isfinite(lt):
            raise SignError("lifetime")
        if lt != int(lt) or not (1 <= lt <= REQUEST_WINDOW_SEC):
            raise SignError("lifetime")
        lifetime = int(lt)
    if profile == "device" and lifetime is None:
        lifetime = REQUEST_WINDOW_SEC
    created = int(math.floor(now_ms / 1000))
    digest = compute_content_digest(request.get("body"))
    headers = [(n, v) for (n, v) in request.get("headers", []) if n.lower() != "content-digest"]
    headers.append(("content-digest", digest))
    params = '("@method" "@target-uri" "content-digest");created=%d' % created
    if lifetime is not None:
        params += ";expires=%d" % (created + lifetime)
    params += ";keyid=%s;nonce=%s;alg=\"ed25519\"" % (_quote(keyid), _quote(nonce))
    if profile == "device":
        params += ";tag=" + _quote(RELAY_REQUEST_TAG)
    base = build_signature_base(
        request.get("method"), request.get("target_uri"), headers, list(REQUIRED_COMPONENTS), params
    )
    if base is None:
        raise SignError("base")
    try:
        sig = cr_ed25519.sign(seed, utf8(base))
    except Exception:
        raise SignError("sign")
    return {
        "signature_input": "sig1=" + params,
        "signature": "sig1=:" + cr_codec.b64std_encode(sig) + ":",
        "content_digest": digest,
    }
