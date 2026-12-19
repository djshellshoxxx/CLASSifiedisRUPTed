"""Blind (spec-only) implementation of CR-PROTO-0004: discover_cycles, canonical_ring, cycle_key.

Written from the specification text only (CR-PROTO-0002 JCS, CR-PROTO-0004). Python 3 stdlib only.
No vector id is special-cased and no expected value appears in this file.
"""
from __future__ import annotations

import base64
import hashlib
import math
import re
import time
from decimal import Decimal
from typing import Any, Callable, Optional

MAX_SAFE = 2**53 - 1
MAX_ID_UNITS = 512
MAX_EDGES = 20000
MAX_NODES = 2000
CANDIDATE_CAP = 500
DAY_MS = 86400000

EDGE_REQUIRED = (
    "giverId", "receiverId", "inventoryItemId", "listingCid", "wantCid",
    "valueMinor", "currency", "distanceBucket", "wantCreatedAt",
)
EDGE_KNOWN = frozenset(EDGE_REQUIRED) | {"receiverOfferingListingCid"}

_RE_VALUE = re.compile(r"(0|[1-9][0-9]{0,29})")
_RE_CURRENCY = re.compile(r"[A-Z]{3}")

# Section 12: code -> (TS class, TS message). Class/message are only used for differential testing.
TS_ERRORS = {
    "MUTINY_INVALID_NOW": ("TypeError", "Invalid now"),
    "MUTINY_INVALID_LMAX": ("TypeError", "Invalid lmax"),
    "MUTINY_INVALID_EXPANSION_BUDGET": ("TypeError", "Invalid expansion budget"),
    "MUTINY_INVALID_TIME_BUDGET": ("TypeError", "Invalid time budget"),
    "MUTINY_INVALID_SUGGESTION_LIMIT": ("TypeError", "Invalid suggestion limit"),
    "MUTINY_INVALID_LOCAL_PRINCIPAL": ("TypeError", "Invalid local principal"),
    "MUTINY_GRAPH_TOO_LARGE": ("RangeError", "MUTINY_GRAPH_TOO_LARGE"),
    "MUTINY_INVALID_EDGE_IDENTITY": ("TypeError", "Invalid edge identity"),
    "MUTINY_INVALID_EDGE_MONEY": ("TypeError", "Invalid edge money"),
    "MUTINY_INVALID_DISTANCE_BUCKET": ("TypeError", "Invalid distance bucket"),
    "MUTINY_INVALID_WANT_TIMESTAMP": ("TypeError", "Invalid want timestamp"),
    "MUTINY_DUPLICATE_DIRECTED_EDGE": ("TypeError", "Duplicate directed edge"),
    "MUTINY_INVALID_MONOTONIC_CLOCK": ("TypeError", "Invalid monotonic clock"),
    "MUTINY_INVALID_RING_LENGTH": ("TypeError", "Invalid ring length"),
    "MUTINY_INVALID_ELEMENTARY_RING": ("TypeError", "Invalid elementary directed ring"),
    "MUTINY_WANT_OFFER_MISMATCH": ("TypeError", "Want offer does not match next leg"),
}


class MatchError(Exception):
    """Failure with a stable protocol code (CRP-CYC-140)."""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code

    @property
    def ts(self):
        return TS_ERRORS.get(self.code, (None, None))


def fail(code: str):
    raise MatchError(code)


# --------------------------------------------------------------------------------------
# String helpers: UTF-16 code unit order (CRP-CYC-050)
# --------------------------------------------------------------------------------------

def u16key(s: str) -> bytes:
    """Order-preserving key: big-endian UTF-16 code units compare as unit sequences."""
    return s.encode("utf-16-be", "surrogatepass")


def u16len(s: str) -> int:
    return len(u16key(s)) // 2


def has_lone_surrogate(s: str) -> bool:
    # Python str from strict JSON never contains surrogate code points (pairs are joined).
    for ch in s:
        if "\ud800" <= ch <= "\udfff":
            return True
    return False


def is_id(s: Any) -> bool:
    return isinstance(s, str) and not has_lone_surrogate(s) and 1 <= u16len(s) <= MAX_ID_UNITS


def is_int_in(v: Any, lo: int, hi: int) -> bool:
    """JSON number whose value is an integer in [lo, hi]; token form irrelevant (CRP-CYC-010)."""
    if isinstance(v, bool):
        return False
    if isinstance(v, int):
        return lo <= v <= hi
    if isinstance(v, float):
        if not math.isfinite(v) or not v.is_integer():
            return False
        return lo <= v <= hi
    return False


def as_int(v: Any) -> int:
    return int(v)


# --------------------------------------------------------------------------------------
# JCS (RFC 8785 as restated in CR-PROTO-0002 section 4) and digest
# --------------------------------------------------------------------------------------

def _jcs_number(v: Any) -> str:
    if isinstance(v, bool):
        raise ValueError("bool is not a number")
    f = float(v)  # JSON numbers denote binary64 values (CRP-SER-008)
    if not math.isfinite(f):
        raise ValueError("non-finite number")
    if f == 0:
        return "0"
    sign = "-" if f < 0 else ""
    f = abs(f)
    d = Decimal(repr(f))
    _, digs, exp = d.as_tuple()
    digits = "".join(str(x) for x in digs)
    # strip trailing zeros of the digit string (shortest representation), adjusting the exponent
    stripped = digits.rstrip("0")
    exp += len(digits) - len(stripped)
    digits = stripped.lstrip("0") or "0"
    k = len(digits)
    n = k + exp  # value = 0.d1d2..dk * 10^n  ==  s * 10^(n-k)
    if k <= n <= 21:
        out = digits + "0" * (n - k)
    elif 0 < n <= 21:
        out = digits[:n] + "." + digits[n:]
    elif -6 < n <= 0:
        out = "0." + "0" * (-n) + digits
    else:
        e = n - 1
        mant = digits[0] if k == 1 else digits[0] + "." + digits[1:]
        out = mant + "e" + ("+" if e >= 0 else "-") + str(abs(e))
    return sign + out


_ESC = {0x22: '\\"', 0x5C: "\\\\", 0x08: "\\b", 0x09: "\\t", 0x0A: "\\n", 0x0C: "\\f", 0x0D: "\\r"}


def _jcs_string(s: str) -> str:
    if has_lone_surrogate(s):
        raise ValueError("lone surrogate")
    out = ['"']
    for ch in s:
        o = ord(ch)
        if o in _ESC:
            out.append(_ESC[o])
        elif o < 0x20:
            out.append("\\u%04x" % o)
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


def jcs(v: Any) -> str:
    if v is None:
        return "null"
    if v is True:
        return "true"
    if v is False:
        return "false"
    if isinstance(v, (int, float)):
        return _jcs_number(v)
    if isinstance(v, str):
        return _jcs_string(v)
    if isinstance(v, (list, tuple)):
        return "[" + ",".join(jcs(x) for x in v) + "]"
    if isinstance(v, dict):
        names = sorted(v.keys(), key=u16key)
        return "{" + ",".join(_jcs_string(k) + ":" + jcs(v[k]) for k in names) + "}"
    raise ValueError("unsupported type")


def jcs_bytes(v: Any) -> bytes:
    return jcs(v).encode("utf-8")


def digest(text: str) -> str:
    h = hashlib.sha256(text.encode("utf-8")).digest()
    return base64.urlsafe_b64encode(h).decode("ascii").rstrip("=")


def _digest_json(v: Any) -> str:
    try:
        return digest(jcs(v))
    except ValueError:
        # unreachable for validated data (CRP-CYC-141a)
        raise MatchError("MUTINY_INTERNAL")


# --------------------------------------------------------------------------------------
# Edge validation (section 7 step 8)
# --------------------------------------------------------------------------------------

def validate_edge(e: Any, now: int, strict: bool = True) -> None:
    if not isinstance(e, dict):
        fail("MUTINY_INVALID_EDGE_IDENTITY")
    if strict and not set(e.keys()) <= EDGE_KNOWN:  # CRP-CYC-012 (Proposed)
        fail("MUTINY_INVALID_EDGE_IDENTITY")
    for k in ("giverId", "receiverId", "inventoryItemId", "listingCid", "wantCid"):
        if k not in e or not is_id(e[k]):
            fail("MUTINY_INVALID_EDGE_IDENTITY")
    if e["giverId"] == e["receiverId"]:
        fail("MUTINY_INVALID_EDGE_IDENTITY")
    if "receiverOfferingListingCid" in e:
        r = e["receiverOfferingListingCid"]
        if strict and not isinstance(r, str):  # CRP-CYC-013 (Proposed)
            fail("MUTINY_INVALID_EDGE_IDENTITY")
        if isinstance(r, str) and has_lone_surrogate(r):
            fail("MUTINY_INVALID_EDGE_IDENTITY")
    vm = e.get("valueMinor")
    cur = e.get("currency")
    if not (isinstance(vm, str) and _RE_VALUE.fullmatch(vm) and isinstance(cur, str) and _RE_CURRENCY.fullmatch(cur)):
        fail("MUTINY_INVALID_EDGE_MONEY")
    if not is_int_in(e.get("distanceBucket"), 0, 4):
        fail("MUTINY_INVALID_DISTANCE_BUCKET")
    if not is_int_in(e.get("wantCreatedAt"), 0, now):
        fail("MUTINY_INVALID_WANT_TIMESTAMP")


# --------------------------------------------------------------------------------------
# canonical_ring / cycle_key (section 9, 11)
# --------------------------------------------------------------------------------------

def canonical_ring(legs: Any, strict: bool = True) -> list:
    if not isinstance(legs, (list, tuple)):
        fail("MUTINY_INVALID_RING_LENGTH")
    n = len(legs)
    if not 2 <= n <= 8:
        fail("MUTINY_INVALID_RING_LENGTH")
    first = 0
    parties: set = set()
    items: set = set()
    for i in range(n):
        leg = legs[i]
        validate_edge(leg, MAX_SAFE, strict)
        nxt = legs[(i + 1) % n]  # read unvalidated
        if not isinstance(nxt, dict):
            fail("MUTINY_INVALID_EDGE_IDENTITY")  # CRP-CYC-103 recommended code
        if (leg["receiverId"] != nxt.get("giverId", _MISSING)
                or leg["giverId"] in parties
                or leg["inventoryItemId"] in items):
            fail("MUTINY_INVALID_ELEMENTARY_RING")
        if "receiverOfferingListingCid" in leg and leg["receiverOfferingListingCid"] != nxt.get("listingCid", _MISSING):
            fail("MUTINY_WANT_OFFER_MISMATCH")
        parties.add(leg["giverId"])
        items.add(leg["inventoryItemId"])
        if u16key(leg["giverId"]) < u16key(legs[first]["giverId"]):
            first = i
    rot = list(legs[first:]) + list(legs[:first])
    return [dict(x) for x in rot]


_MISSING = object()


def cycle_key(legs: Any, strict: bool = True) -> str:
    return _digest_json(canonical_ring(legs, strict))


# --------------------------------------------------------------------------------------
# Scoring (section 10.1)
# --------------------------------------------------------------------------------------

def _score(legs: list, now: int) -> dict:
    n = len(legs)
    imbalance = 0
    for i in range(n):
        out = int(legs[i]["valueMinor"])
        inc = int(legs[(i - 1) % n]["valueMinor"])
        mx = max(out, inc)
        diff = abs(out - inc)
        gap = 0 if mx == 0 else (diff * 1000 + mx - 1) // mx
        imbalance = max(imbalance, gap)
    return {
        "participants": n,
        "imbalancePermille": imbalance,
        "maxDistanceBucket": max(int(l["distanceBucket"]) for l in legs),
        "oldestWantAgeDays": (now - min(int(l["wantCreatedAt"]) for l in legs)) // DAY_MS,
    }


# --------------------------------------------------------------------------------------
# discover_cycles (sections 7, 8, 10, 11)
# --------------------------------------------------------------------------------------

def _opt(options: dict, name: str, default: int, lo: int, hi: int, code: str) -> int:
    v = options.get(name)
    if v is None:  # CRP-CYC-020: null == absent for these four options
        v = default
    if not is_int_in(v, lo, hi):
        fail(code)
    return int(v)


def _default_clock() -> float:
    return time.perf_counter() * 1000.0


def discover_cycles(edges_in: Any, options: Any, clock: Optional[Callable[[], float]] = None, strict: bool = True) -> dict:
    if clock is None:
        clock = _default_clock
    if not isinstance(options, dict):
        fail("MUTINY_INVALID_NOW")
    now_v = options.get("now")
    if not is_int_in(now_v, 0, MAX_SAFE):
        fail("MUTINY_INVALID_NOW")
    now = int(now_v)
    lmax = _opt(options, "lmax", 5, 2, 8, "MUTINY_INVALID_LMAX")
    budget = _opt(options, "expansionBudget", 100000, 1, 100000, "MUTINY_INVALID_EXPANSION_BUDGET")
    tbud = _opt(options, "timeBudgetMs", 250, 1, 250, "MUTINY_INVALID_TIME_BUDGET")
    maxsug = _opt(options, "maxSuggestions", 500, 1, 500, "MUTINY_INVALID_SUGGESTION_LIMIT")
    lp = options.get("localPrincipal", _MISSING)  # JSON null is NOT absent here
    if lp is not _MISSING and not is_id(lp):
        fail("MUTINY_INVALID_LOCAL_PRINCIPAL")
    if not isinstance(edges_in, (list, tuple)):
        fail("MUTINY_INVALID_EDGE_IDENTITY")
    if len(edges_in) > MAX_EDGES:
        fail("MUTINY_GRAPH_TOO_LARGE")
    edges = []
    for e in edges_in:  # input order decides which error
        validate_edge(e, now, strict)
        edges.append(dict(e))
    edges.sort(key=lambda e: (u16key(e["giverId"]), u16key(e["receiverId"])))
    node_set = set()
    for e in edges:
        node_set.add(e["giverId"])
        node_set.add(e["receiverId"])
    nodes = sorted(node_set, key=u16key)
    if len(nodes) > MAX_NODES:
        fail("MUTINY_GRAPH_TOO_LARGE")
    adj: dict = {}
    for i, e in enumerate(edges):
        if i > 0 and edges[i - 1]["giverId"] == e["giverId"] and edges[i - 1]["receiverId"] == e["receiverId"]:
            fail("MUTINY_DUPLICATE_DIRECTED_EDGE")
        adj.setdefault(e["giverId"], []).append(e)
    h = {
        "edges": edges, "now": now,
        "localPrincipal": None if lp is _MISSING else lp,
        "lmax": lmax, "expansionBudget": budget, "timeBudgetMs": tbud, "maxSuggestions": maxsug,
    }
    input_hash = _digest_json(h)

    t0 = clock()
    if not _finite(t0):
        fail("MUTINY_INVALID_MONOTONIC_CLOCK")

    st = {"expansions": 0, "cycles": 0, "trunc": "none"}
    cands: list = []

    def stopped() -> bool:
        if st["trunc"] != "none":
            return True
        if clock() - t0 >= tbud:
            st["trunc"] = "time"
            return True
        if st["expansions"] >= budget:
            st["trunc"] = "expansions"
            return True
        return False

    for start in nodes:
        if stopped():
            break
        seen = {start}
        items: set = set()
        path: list = []
        start_key = u16key(start)

        def visit(node: str) -> None:
            for edge in adj.get(node, ()):
                if stopped():
                    return
                st["expansions"] += 1
                # a.
                if u16key(edge["receiverId"]) < start_key or edge["inventoryItemId"] in items:
                    continue
                # b.
                if path and edge["currency"] != path[0]["currency"]:
                    continue
                if edge["receiverId"] == start:  # c.
                    if not path:
                        continue
                    ring = path + [edge]
                    st["cycles"] += 1  # BEFORE the filters
                    n = len(ring)
                    bad = False
                    for i in range(n):
                        r = ring[i].get("receiverOfferingListingCid", _MISSING)
                        if r is not _MISSING and r != ring[(i + 1) % n]["listingCid"]:
                            bad = True
                            break
                    if bad:
                        continue
                    if lp is not _MISSING and lp not in seen:
                        continue
                    cands.append({"legs": list(ring), "score": _score(ring, now)})
                    if len(cands) >= CANDIDATE_CAP:
                        st["trunc"] = "results"
                        return
                elif len(path) + 1 < lmax and edge["receiverId"] not in seen:  # d.
                    seen.add(edge["receiverId"])
                    items.add(edge["inventoryItemId"])
                    path.append(edge)
                    visit(edge["receiverId"])
                    path.pop()
                    items.discard(edge["inventoryItemId"])
                    seen.discard(edge["receiverId"])

        visit(start)

    t1 = clock()
    d = t1 - t0
    duration = max(0, d) if _finite(d) else None

    for c in cands:
        c["cycleKey"] = _digest_json(c["legs"])
    cands.sort(key=lambda c: (
        -c["score"]["participants"],
        (c["score"]["imbalancePermille"] + 9) // 10,
        c["score"]["maxDistanceBucket"],
        -c["score"]["oldestWantAgeDays"],
        c["cycleKey"],
    ))
    selected = []
    used_p: set = set()
    used_i: set = set()
    for c in cands:
        if any(l["giverId"] in used_p or l["inventoryItemId"] in used_i for l in c["legs"]):
            continue
        selected.append({"cycleKey": c["cycleKey"], "legs": c["legs"], "score": c["score"]})
        for l in c["legs"]:
            used_p.add(l["giverId"])
            used_i.add(l["inventoryItemId"])
        if len(selected) == maxsug:
            break
    return {
        "suggestions": selected,
        "inputHash": input_hash,
        "stats": {
            "nodes": len(nodes), "edges": len(edges), "expansions": st["expansions"],
            "durationMs": duration, "cyclesFound": st["cycles"], "truncated": st["trunc"],
        },
    }


def _finite(x: Any) -> bool:
    return isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x)
