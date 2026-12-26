"""Blind (spec-only) implementation of CR-PROTO-0005 sections 2-8: match_local_candidates.

Written from the specification text only. Python 3 stdlib only. Unicode data = Python's `unicodedata`
(see UNICODE_VERSION); the spec pins 17.0 (CRP-LOC-027), differences are reported by the runner.
"""
from __future__ import annotations

import math
import re
import unicodedata
from typing import Any, Callable, Optional

UNICODE_VERSION = unicodedata.unidata_version

MAX_SAFE = 2**53 - 1
NOW_MAX = 8_640_000_000_000_000

_RE_UUID7 = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
_RE_REGION = re.compile(r"[0123456789bcdefghjkmnpqrstuvwxyz]{4,5}")
_RE_CURRENCY = re.compile(r"[A-Z][A-Z0-9]{2,9}")
_RE_AMOUNT = re.compile(r"0|[1-9][0-9]{0,77}")
_RE_TS = re.compile(r"([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})\.([0-9]{3})Z")

KINDS = frozenset({"sell", "wanted", "giveaway"})
CONDS = frozenset({"new", "like_new", "good", "fair", "poor", "for_parts"})
CRITERIA_KEYS = frozenset({"query", "categoryId", "kind", "condition", "regionCell", "price"})
PRICE_KEYS = frozenset({"currency", "min", "max"})
OPTIONS_KEYS = frozenset({"ownerId", "now", "blockedOwners", "signal"})
PROJECTION_KEYS = frozenset({
    "listingId", "ownerId", "revision", "kind", "title", "description", "categoryId", "condition",
    "tags", "locale", "regionCell", "barterOptIn", "availability", "value", "expiresAt",
})
PROJECTION_REQUIRED = PROJECTION_KEYS - {"condition", "value"}
CANDIDATE_KEYS = frozenset({
    "ownerId", "listingId", "remoteRevision", "cid", "envelopes", "projection",
    "observedAt", "conflicted", "evidenceCids",
})


class LocalMatchError(Exception):
    """One of the four common codes of section 7."""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def fail(code: str):
    raise LocalMatchError(code)


# --------------------------------------------------------------------------------------
# primitive validators
# --------------------------------------------------------------------------------------

def is_obj(v: Any) -> bool:
    return isinstance(v, dict)


def is_list(v: Any) -> bool:
    return isinstance(v, list)


def is_str(v: Any) -> bool:
    return isinstance(v, str)


def is_bool(v: Any) -> bool:
    return isinstance(v, bool)


def lone_surrogate(s: str) -> bool:
    for ch in s:
        if "\ud800" <= ch <= "\udfff":
            return True
    return False


def wf(s: Any) -> bool:
    """A well-formed string (CRP-LOC-018: SHOULD reject lone surrogates)."""
    return isinstance(s, str) and not lone_surrogate(s)


def cp(s: str) -> int:
    return len(s)


def u16(s: str) -> int:
    return sum(2 if ord(c) > 0xFFFF else 1 for c in s)


def nfc(s: str) -> str:
    return unicodedata.normalize("NFC", s)


def lower(s: str) -> str:
    return s.lower()


def cat(c: str) -> str:
    return unicodedata.category(c)


def sint(v: Any, lo: int, hi: int) -> bool:
    """Integer JSON number within [lo, hi] intersected with +-(2^53-1) (CRP-LOC-011)."""
    if isinstance(v, bool):
        return False
    lo = max(lo, -MAX_SAFE)
    hi = min(hi, MAX_SAFE)
    if isinstance(v, int):
        return lo <= v <= hi
    if isinstance(v, float):
        if not math.isfinite(v) or not v.is_integer():
            return False
        return lo <= v <= hi
    return False


def clean(s: Any, lo: int, hi: int) -> bool:
    """CleanText(lo, hi)."""
    if not wf(s):
        return False
    n = cp(s)
    if not lo <= n <= hi:
        return False
    if s != nfc(s):
        return False
    for c in s:
        if cat(c) in ("Cc", "Cf"):
            return False
    return True


_BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
_BASE58_INDEX = {ch: idx for idx, ch in enumerate(_BASE58_ALPHABET)}
_RE_DID_KEY = re.compile(r"did:key:z[1-9A-HJ-NP-Za-km-z]{46,48}")


def _encode_did_key(key_bytes: bytes) -> str:
    n = int.from_bytes(b"\xed\x01" + key_bytes, "big")
    chars = []
    while n > 0:
        n, rem = divmod(n, 58)
        chars.append(_BASE58_ALPHABET[rem])
    return "did:key:z" + "".join(reversed(chars))


def did(s: Any) -> bool:
    """Did (CRP-DID-002 / DIV-06): structurally decodable Ed25519 did:key."""
    if not wf(s) or _RE_DID_KEY.fullmatch(s) is None:
        return False
    n = 0
    for ch in s[9:]:
        n = n * 58 + _BASE58_INDEX[ch]
    if n == 0:
        return False
    raw = n.to_bytes((n.bit_length() + 7) // 8, "big")
    if len(raw) != 34 or raw[0] != 0xED or raw[1] != 0x01:
        return False
    return _encode_did_key(raw[2:]) == s


def member(v: Any, allowed: frozenset) -> bool:
    return isinstance(v, str) and v in allowed


def full(rx: "re.Pattern[str]", s: Any) -> bool:
    return isinstance(s, str) and rx.fullmatch(s) is not None


# --------------------------------------------------------------------------------------
# timestamps (3.3)
# --------------------------------------------------------------------------------------

def _is_leap(y: int) -> bool:
    return y % 4 == 0 and (y % 100 != 0 or y % 400 == 0)


_MDAYS = (31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)


def _days_from_civil(y: int, m: int, d: int) -> int:
    y -= 1 if m <= 2 else 0
    era = y // 400
    yoe = y - era * 400
    mp = m + 9 if m <= 2 else m - 3
    doy = (153 * mp + 2) // 5 + d - 1
    doe = yoe * 365 + yoe // 4 - yoe // 100 + doy
    return era * 146097 + doe - 719468


def timestamp_ms(s: Any) -> Optional[int]:
    if not isinstance(s, str):
        return None
    m = _RE_TS.fullmatch(s)
    if not m:
        return None
    y, mo, d, hh, mi, ss, ms = (int(g) for g in m.groups())
    if not 1 <= mo <= 12:
        return None
    dim = _MDAYS[mo - 1] + (1 if mo == 2 and _is_leap(y) else 0)
    if not 1 <= d <= dim:
        return None
    if hh > 23 or mi > 59 or ss > 59:
        return None
    days = _days_from_civil(y, mo, d)
    return ((days * 24 + hh) * 60 + mi) * 60_000 + ss * 1000 + ms


# --------------------------------------------------------------------------------------
# structure validators (return normalized object or None)
# --------------------------------------------------------------------------------------

def valid_criteria(c: Any):
    if not is_obj(c) or not set(c.keys()) <= CRITERIA_KEYS:
        return None
    q = c.get("query", "")
    if not (is_str(q) and u16(q) <= 120 and clean(q, 0, 120)):
        return None
    if "categoryId" in c and not full(_RE_UUID7, c["categoryId"]):
        return None
    if "kind" in c and not member(c["kind"], KINDS):
        return None
    if "condition" in c and not member(c["condition"], CONDS):
        return None
    if "regionCell" in c and not full(_RE_REGION, c["regionCell"]):
        return None
    if "price" in c:
        p = c["price"]
        if not is_obj(p) or not set(p.keys()) <= PRICE_KEYS or "currency" not in p:
            return None
        if not full(_RE_CURRENCY, p["currency"]):
            return None
        for k in ("min", "max"):
            if k in p and not full(_RE_AMOUNT, p[k]):
                return None
        if "min" in p and "max" in p and int(p["min"]) > int(p["max"]):
            return None
    out = dict(c)
    out["query"] = q
    return out


def valid_options(o: Any):
    if not is_obj(o) or not set(o.keys()) <= OPTIONS_KEYS:
        return None
    if "ownerId" not in o or "now" not in o:
        return None
    if not did(o["ownerId"]) or not sint(o["now"], 0, NOW_MAX):
        return None
    if "blockedOwners" in o:
        b = o["blockedOwners"]
        if not (is_list(b) and len(b) <= 2000 and all(did(x) for x in b)):
            return None
    return o


def valid_projection(p: Any):
    if not is_obj(p):
        return None
    ks = set(p.keys())
    if not ks <= PROJECTION_KEYS or not PROJECTION_REQUIRED <= ks:
        return None
    ok = (
        full(_RE_UUID7, p["listingId"])
        and did(p["ownerId"])
        and sint(p["revision"], 1, MAX_SAFE)
        and member(p["kind"], KINDS)
        and clean(p["title"], 3, 120)
        and wf(p["description"]) and 10 <= cp(p["description"]) <= 5000
        and full(_RE_UUID7, p["categoryId"])
        and ("condition" not in p or member(p["condition"], CONDS))
        and is_list(p["tags"]) and len(p["tags"]) <= 10 and all(clean(t, 2, 30) for t in p["tags"])
        and wf(p["locale"]) and 2 <= cp(p["locale"]) <= 35
        and full(_RE_REGION, p["regionCell"])
        and is_bool(p["barterOptIn"])
        and member(p["availability"], frozenset({"available", "unavailable"}))
        and timestamp_ms(p["expiresAt"]) is not None
        and (p["kind"] == "wanted" or "condition" in p)
        and (p["kind"] != "sell" or "value" in p)
    )
    if not ok:
        return None
    if "value" in p:
        v = p["value"]
        if not (is_obj(v) and set(v.keys()) == {"amount", "currency"}
                and full(_RE_AMOUNT, v["amount"]) and full(_RE_CURRENCY, v["currency"])):
            return None
    return p


def valid_candidate(r: Any):
    if not is_obj(r) or set(r.keys()) != CANDIDATE_KEYS:
        return None
    if not (
        did(r["ownerId"])
        and full(_RE_UUID7, r["listingId"])
        and sint(r["remoteRevision"], 1, MAX_SAFE)
        and wf(r["cid"]) and 1 <= cp(r["cid"]) <= 200
        and is_list(r["envelopes"]) and 1 <= len(r["envelopes"]) <= 2
        and is_list(r["evidenceCids"]) and 1 <= len(r["evidenceCids"]) <= 2
        and all(wf(e) and 1 <= cp(e) <= 200 for e in r["evidenceCids"])
        and timestamp_ms(r["observedAt"]) is not None
        and is_bool(r["conflicted"])
    ):
        return None
    e = r["evidenceCids"]
    if len(e) != len(r["envelopes"]) or e[0] != r["cid"]:
        return None
    if r["conflicted"] != (len(e) == 2 and e[0] != e[1]):
        return None
    return r


# --------------------------------------------------------------------------------------
# match_local_candidates (section 4)
# --------------------------------------------------------------------------------------

def match_local_candidates(criteria: Any, candidates: Any, options: Any,
                           canceled: Optional[Callable[[], bool]] = None) -> list:
    """Returns the list of suggestions or raises LocalMatchError with one of the four codes."""
    if canceled is None:
        canceled = lambda: False  # noqa: E731
    try:
        return _match(criteria, candidates, options, canceled)
    except LocalMatchError:
        raise
    except Exception:  # CRP-LOC-035 catch-all
        raise LocalMatchError("VALIDATION_FAILED")


def _match(criteria, candidates, options, canceled) -> list:
    if not is_list(candidates):
        fail("VALIDATION_FAILED")  # L1
    if len(candidates) > 128:
        fail("PAYLOAD_TOO_LARGE")  # L2
    if not is_obj(options):  # L3
        fail("VALIDATION_FAILED")
    if "blockedOwners" in options and not (is_list(options["blockedOwners"]) and len(options["blockedOwners"]) <= 2000):
        fail("VALIDATION_FAILED")
    if not is_obj(criteria):
        fail("VALIDATION_FAILED")
    if "query" in criteria and not (is_str(criteria["query"]) and u16(criteria["query"]) <= 120):
        fail("VALIDATION_FAILED")
    if "price" in criteria and not is_obj(criteria["price"]):
        fail("VALIDATION_FAILED")
    o = valid_options(options)  # L4
    c = valid_criteria(criteria)
    if o is None or c is None:
        fail("VALIDATION_FAILED")
    if canceled():  # L5
        fail("PRECONDITION_FAILED")
    blocked = set(o.get("blockedOwners", []))
    seen: set = set()
    out: list = []
    q = lower(c["query"])
    own = o["ownerId"]
    now = int(o["now"])
    for cand in candidates:  # L6
        if canceled():  # C1
            fail("PRECONDITION_FAILED")
        r = valid_candidate(cand)  # C2, C3
        if r is None:
            fail("VALIDATION_FAILED")
        key = (r["ownerId"], r["listingId"])
        if key in seen:  # C4
            fail("CONFLICT_REVISION")
        seen.add(key)
        p = None
        if r["projection"] is not None:  # C5
            p = valid_projection(r["projection"])
            if (p is None or p["ownerId"] != r["ownerId"] or p["listingId"] != r["listingId"]
                    or p["revision"] != r["remoteRevision"]):
                fail("VALIDATION_FAILED")
        # C6 skip rules
        if (p is None or r["conflicted"] or r["ownerId"] == own or r["ownerId"] in blocked
                or p["availability"] != "available" or timestamp_ms(p["expiresAt"]) <= now):
            continue
        # C7 filters
        if "categoryId" in c and p["categoryId"] != c["categoryId"]:
            continue
        if "kind" in c and p["kind"] != c["kind"]:
            continue
        if "condition" in c and p.get("condition") != c["condition"]:
            continue
        if "regionCell" in c and not p["regionCell"].startswith(c["regionCell"]):
            continue
        if "price" in c:
            v, pr = p.get("value"), c["price"]
            if v is None or v["currency"] != pr["currency"]:
                continue
            if "min" in pr and int(v["amount"]) < int(pr["min"]):
                continue
            if "max" in pr and int(v["amount"]) > int(pr["max"]):
                continue
        if q and q not in lower(nfc(p["title"] + " " + p["description"] + " " + " ".join(p["tags"]))):
            continue
        out.append({"ownerId": r["ownerId"], "listingId": r["listingId"],
                    "revision": int(r["remoteRevision"]), "cid": r["cid"]})  # C8
    if canceled():  # L7
        fail("PRECONDITION_FAILED")
    # L8: ascending by code point sequences (Python str comparison is code point order)
    return sorted(out, key=lambda s: ([ord(ch) for ch in s["ownerId"]], [ord(ch) for ch in s["listingId"]]))


def match_result(criteria: Any, candidates: Any, options: Any, canceled: Optional[Callable[[], bool]] = None) -> dict:
    """Result encoding of the vectors: {ok: true, value: [...]} or {ok: false, code}."""
    try:
        return {"ok": True, "value": match_local_candidates(criteria, candidates, options, canceled)}
    except LocalMatchError as e:
        return {"ok": False, "code": e.code}
