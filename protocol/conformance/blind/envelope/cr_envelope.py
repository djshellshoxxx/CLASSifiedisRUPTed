"""Signed envelope (CR-PROTO-0003): cid, sign, verify VS01..VS12, profiles.

Profiles
  portable : the normative text (CRP-SER-002 BOM rejected, CRP-ENV-005 grammar,
             CRP-ENV-006 seq <= 2^53-1).
  compat   : TS behaviour = portable + KD-01 (BOM stripped), KD-07 (createdAt is
             any string with finite JS Date.parse), KD-08 (seq any integer-valued
             finite double >= 1), KD-10 (no key/signerKey mismatch check at
             signing).  Absent payload (KD-06) is accepted and reported in both.
"""
from __future__ import annotations

import hashlib
import math
import re

import cr_codec as C
import cr_did as DID
import cr_ed25519 as ED
import cr_jsdate as JD

NOT_CANON = "FEDERATION_ENVELOPE_NOT_CANONICALIZABLE"
VALIDATION_FAILED = "VALIDATION_FAILED"
UNSUPPORTED_VERSION = "UNSUPPORTED_SCHEMA_VERSION"
DID_UNSUPPORTED = "FEDERATION_DID_UNSUPPORTED"
SIG_INVALID = "FED_SIGNATURE_INVALID"
CID_MISMATCH = "FEDERATION_CID_MISMATCH"

MAX_EXT_BYTES = 4096
MAX_CRIT = 16
SEQ_MAX = 2**53 - 1
SIG_OVERHEAD = 95

PROFILES = ("portable", "compat")


class EnvError(Exception):
    def __init__(self, code: str, reason: str | None = None, fields: list | None = None):
        super().__init__(code + (" (" + reason + ")" if reason else ""))
        self.code = code
        self.reason = reason
        self.fields = fields


def _check_profile(profile: str) -> None:
    if profile not in PROFILES:
        raise ValueError("unknown profile %r" % (profile,))


# ----------------------------------------------------------------------------
# field validators
# ----------------------------------------------------------------------------

_CREATED_RE = re.compile(
    r"(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})", re.ASCII
)


def created_at_valid(s, profile: str = "portable") -> bool:
    if not isinstance(s, str):
        return False
    if profile == "compat":
        return JD.date_parse_finite(s)
    m = _CREATED_RE.fullmatch(s)
    if not m:
        return False
    mo, d, h, mi, se = (int(m.group(i)) for i in (2, 3, 4, 5, 6))
    if not (1 <= mo <= 12 and 1 <= d <= 31 and h <= 23 and mi <= 59 and se <= 59):
        return False
    tz = m.group(8)
    if tz != "Z":
        if int(tz[1:3]) > 23 or int(tz[4:6]) > 59:
            return False
    return True


def seq_valid(v, profile: str = "portable") -> bool:
    if isinstance(v, bool) or not isinstance(v, float):
        return False
    if math.isnan(v) or math.isinf(v) or v != math.floor(v) or v < 1:
        return False
    if profile == "portable" and v > SEQ_MAX:
        return False
    return True


def _vf(path: str, code: str) -> EnvError:
    return EnvError(VALIDATION_FAILED, None, [{"path": path, "code": code}])


def validate_ext(ext, understood) -> None:
    """Section 6 (CRP-ENV-030..036); raises EnvError(VALIDATION_FAILED, fields)."""
    if not isinstance(ext, dict):
        raise _vf("ext", "INVALID_TYPE")
    try:
        n = len(C.jcs(ext))
    except C.CodecError:
        raise _vf("ext", "NOT_CANONICALIZABLE")
    if n > MAX_EXT_BYTES:
        raise _vf("ext", "MAX_BYTES_EXCEEDED")
    if "crit" in ext:
        crit = ext["crit"]
        if not isinstance(crit, list) or not (1 <= len(crit) <= MAX_CRIT):
            raise _vf("ext.crit", "INVALID_CRIT_ARRAY")
        seen = set()
        for el in crit:
            if not isinstance(el, str) or el == "" or el in seen:
                raise _vf("ext.crit", "INVALID_CRIT_MEMBER")
            seen.add(el)
            if el not in ext:
                raise _vf("ext.crit", "MISSING_CRIT_TARGET")
            if el not in understood:
                raise _vf("ext.crit", "UNKNOWN_CRITICAL_EXT")


def cid_of_unsigned(u: dict) -> str:
    """cid = "sha256-" + b64url(SHA-256(JCS(U))), U = envelope without cid and sig."""
    body = {k: v for k, v in u.items() if k not in ("cid", "sig")}
    return "sha256-" + C.b64url_encode(hashlib.sha256(C.jcs(body)).digest())


_CID_RE = re.compile(r"sha256-[A-Za-z0-9_-]{43}", re.ASCII)


# ----------------------------------------------------------------------------
# verification pipeline VS01..VS12 (CRP-ENV-040)
# ----------------------------------------------------------------------------


def verify_envelope(data: bytes, understood_ext=(), profile: str = "portable") -> dict:
    """Verify wire bytes. Returns {cid, author, signerKey, payload_present} or raises EnvError."""
    _check_profile(profile)
    understood = set(understood_ext)
    # VS01 limits + strict parse
    try:
        e = C.parse_strict(data, accept_bom=(profile == "compat"))
    except C.CodecError as ce:
        raise EnvError(NOT_CANON, ce.reason)
    # VS02
    if not isinstance(e, dict):
        raise EnvError(NOT_CANON, "not_an_object")
    # VS03
    if "ext" in e:
        validate_ext(e["ext"], understood)
    # VS04
    if "v" not in e:
        raise EnvError(NOT_CANON, "missing_v")
    v = e["v"]
    if not (isinstance(v, float) and v == 1.0):
        raise EnvError(UNSUPPORTED_VERSION)
    # VS05
    t = e.get("type")
    if not isinstance(t, str) or t == "":
        raise EnvError(NOT_CANON, "type")
    if not isinstance(e.get("author"), str):
        raise EnvError(NOT_CANON, "author")
    if not created_at_valid(e.get("createdAt"), profile):
        raise EnvError(NOT_CANON, "createdAt")
    if not seq_valid(e.get("seq"), profile):
        raise EnvError(NOT_CANON, "seq")
    if "prev" not in e or not (e["prev"] is None or isinstance(e["prev"], str)):
        raise EnvError(NOT_CANON, "prev")
    # VS06
    try:
        author_pk = DID.did_decode(e["author"])
    except DID.DidError:
        raise EnvError(DID_UNSUPPORTED, "author")
    # VS07
    signer = e["author"]
    verify_pk = author_pk
    ext = e.get("ext")
    if isinstance(ext, dict) and "signerKey" in ext:
        try:
            verify_pk = DID.did_decode(ext["signerKey"])
        except DID.DidError:
            raise EnvError(DID_UNSUPPORTED, "signerKey")
        signer = ext["signerKey"]
    # VS08
    sig_s = e.get("sig")
    try:
        sig = C.b64url_decode(sig_s, 64)
    except C.CodecError:
        raise EnvError(SIG_INVALID, "invalid_base64url")
    # VS09
    cid = e.get("cid")
    if not isinstance(cid, str) or _CID_RE.fullmatch(cid) is None:
        raise EnvError(CID_MISMATCH, "cid_form")
    # VS10
    u = {k: x for k, x in e.items() if k not in ("cid", "sig")}
    try:
        ub = C.jcs(u, max_bytes=C.ENV_MAX_BYTES)
    except C.CodecError:
        raise EnvError(NOT_CANON, "canonical_too_large")
    if "sha256-" + C.b64url_encode(hashlib.sha256(ub).digest()) != cid:
        raise EnvError(CID_MISMATCH, "cid_differs")
    # VS11
    m_src = {k: x for k, x in e.items() if k != "sig"}
    try:
        m = C.jcs(m_src, max_bytes=C.ENV_MAX_BYTES)
    except C.CodecError:
        raise EnvError(NOT_CANON, "canonical_too_large")
    # VS12
    if not ED.verify_strict(verify_pk, m, sig):
        raise EnvError(SIG_INVALID, "bad_signature")
    return {"cid": cid, "author": e["author"], "signerKey": signer, "payload_present": "payload" in e}


# ----------------------------------------------------------------------------
# production (CRP-ENV-020..024)
# ----------------------------------------------------------------------------


def sign_envelope(
    seed: bytes,
    draft: dict,
    signer_key: str | None = None,
    profile: str = "portable",
    understood_ext=(),
) -> dict:
    """Produce a signed envelope. Returns {envelope, bytes, cid, sig, M} or raises EnvError."""
    _check_profile(profile)
    try:
        d = C.normalize_value(draft)
    except C.CodecError:
        raise EnvError(NOT_CANON, "number")
    if not isinstance(d, dict):
        raise EnvError(NOT_CANON, "not_an_object")
    # ENV-020 checks, in the order the text lists them
    if "v" in d and not (isinstance(d["v"], float) and d["v"] == 1.0):
        raise EnvError(UNSUPPORTED_VERSION)
    t = d.get("type")
    if not isinstance(t, str) or t == "":
        raise EnvError(NOT_CANON, "type")
    if not created_at_valid(d.get("createdAt"), profile):
        raise EnvError(NOT_CANON, "createdAt")
    if not seq_valid(d.get("seq"), "portable"):  # producers never emit unsafe integers (both profiles)
        raise EnvError(NOT_CANON, "seq")
    if "prev" not in d or not (d["prev"] is None or isinstance(d["prev"], str)):
        raise EnvError(NOT_CANON, "prev")
    if "payload" not in d:
        raise EnvError(NOT_CANON, "payload_absent")
    author = d.get("author")
    try:
        author_pk = DID.did_decode(author)
    except DID.DidError:
        raise EnvError(DID_UNSUPPORTED, "author")
    ext = d.get("ext")
    signing_did = author
    signing_pk = author_pk
    if signer_key is not None:
        try:
            signing_pk = DID.did_decode(signer_key)
        except DID.DidError:
            raise EnvError(DID_UNSUPPORTED, "signerKey")
        signing_did = signer_key
        if ext is None:
            ext = {}
        elif isinstance(ext, dict):
            ext = dict(ext)
        # (non-dict ext is reported by validate_ext below)
        if isinstance(ext, dict):
            ext["signerKey"] = signer_key
    elif isinstance(ext, dict) and "signerKey" in ext:
        try:
            signing_pk = DID.did_decode(ext["signerKey"])
        except DID.DidError:
            raise EnvError(DID_UNSUPPORTED, "signerKey")
        signing_did = ext["signerKey"]
    if "ext" in d or signer_key is not None:
        # a producer understands every member it chose to name in crit (SPEC-GAPS A06)
        own = set(ext.keys()) if isinstance(ext, dict) else set()
        validate_ext(ext, own | set(understood_ext))
    if not isinstance(seed, (bytes, bytearray)) or len(seed) != 32:
        raise EnvError(SIG_INVALID, "key_length")
    if profile == "portable":
        if ED.public_key_from_seed(bytes(seed)) != signing_pk:
            raise EnvError(SIG_INVALID, "key_mismatch")
    body = {k: x for k, x in d.items() if k not in ("cid", "sig", "ext")}
    body["v"] = 1.0
    if ext is not None or "ext" in d:
        body["ext"] = ext
    try:
        cid = cid_of_unsigned(body)
        e = dict(body)
        e["cid"] = cid
        m = C.jcs(e)
    except C.CodecError:
        raise EnvError(NOT_CANON, "not_canonicalizable")
    if len(m) + SIG_OVERHEAD > C.ENV_MAX_BYTES:
        raise EnvError(NOT_CANON, "canonical_too_large")
    sig = ED.sign(bytes(seed), m)
    e["sig"] = C.b64url_encode(sig)
    return {"envelope": e, "bytes": C.jcs(e), "cid": cid, "sig": e["sig"], "M": m, "signerKey": signing_did}
