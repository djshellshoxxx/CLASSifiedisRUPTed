"""Cycle engine written from CR-PROTO-0004 (sections 2-12, 17) only.

discover_cycles(edges, opts, clock), canonical_ring(legs), cycle_key(legs).
Errors are raised as CycError(code) with the MUTINY_* code of section 12.
"""
import copy
import re

from jcs import jcs, digest, utf16_key, utf16_len, has_lone_surrogate

MAX_SAFE = 2 ** 53 - 1

# Section 12: code -> (TS class, TS message)
ERRORS = {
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

EDGE_MEMBERS = {
    "giverId", "receiverId", "inventoryItemId", "listingCid", "wantCid",
    "receiverOfferingListingCid", "valueMinor", "currency", "distanceBucket",
    "wantCreatedAt",
}
ID_MEMBERS = ("giverId", "receiverId", "inventoryItemId", "listingCid", "wantCid")

_VALUE_RE = re.compile(r"(0|[1-9][0-9]{0,29})")
_CUR_RE = re.compile(r"[A-Z]{3}")

ABSENT = object()


class CycError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


def fail(code):
    raise CycError(code)


def _is_str(x):
    return isinstance(x, str)


def is_id(s):
    # non-empty, <= 512 UTF-16 units; lone surrogate rejected (CRP-CYC-015)
    return _is_str(s) and 1 <= utf16_len(s) <= 512 and not has_lone_surrogate(s)


def is_int_in(v, lo, hi):
    """JSON number whose value is an integer in [lo, hi] (CRP-CYC-010)."""
    if isinstance(v, bool):
        return False
    if isinstance(v, int):
        return lo <= v <= hi
    if isinstance(v, float):
        if v != v or v in (float("inf"), float("-inf")):
            return False
        return v == int(v) and lo <= v <= hi
    return False


def req_int(v, lo, hi, code):
    if not is_int_in(v, lo, hi):
        fail(code)


def dflt(v, d):
    return d if v is None else v


def _norm_int(v):
    """Integer-valued JSON number -> int (token form is irrelevant)."""
    if isinstance(v, float):
        return int(v)
    return v


def validate_edge(e, now):
    """Section 7 step 8 order; returns a normalized copy."""
    if not isinstance(e, dict):
        fail("MUTINY_INVALID_EDGE_IDENTITY")  # CRP-CYC-082 c
    # CRP-CYC-012 (Proposed): unknown member is the FIRST test of identity.
    for k in e:
        if k not in EDGE_MEMBERS:
            fail("MUTINY_INVALID_EDGE_IDENTITY")
    for k in ID_MEMBERS:
        if k not in e or not is_id(e[k]):
            fail("MUTINY_INVALID_EDGE_IDENTITY")
    if e["giverId"] == e["receiverId"]:
        fail("MUTINY_INVALID_EDGE_IDENTITY")
    if "receiverOfferingListingCid" in e:
        r = e["receiverOfferingListingCid"]
        # CRP-CYC-013 (Proposed): a JSON string, otherwise unvalidated;
        # CRP-CYC-015: no lone surrogate.
        if not _is_str(r) or has_lone_surrogate(r):
            fail("MUTINY_INVALID_EDGE_IDENTITY")
    vm = e.get("valueMinor")
    cu = e.get("currency")
    if not (_is_str(vm) and _VALUE_RE.fullmatch(vm) and _is_str(cu) and _CUR_RE.fullmatch(cu)):
        fail("MUTINY_INVALID_EDGE_MONEY")
    req_int(e.get("distanceBucket"), 0, 4, "MUTINY_INVALID_DISTANCE_BUCKET")
    req_int(e.get("wantCreatedAt"), 0, now, "MUTINY_INVALID_WANT_TIMESTAMP")
    c = dict(e)
    c["distanceBucket"] = _norm_int(c["distanceBucket"])
    c["wantCreatedAt"] = _norm_int(c["wantCreatedAt"])
    return c


# ---------------------------------------------------------------- score ---

def score(legs, now):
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
        "maxDistanceBucket": max(l["distanceBucket"] for l in legs),
        "oldestWantAgeDays": (now - min(l["wantCreatedAt"] for l in legs)) // 86400000,
    }


# ----------------------------------------------------------- canonical ---

def canonical_ring(legs):
    if not isinstance(legs, list):
        fail("MUTINY_INVALID_RING_LENGTH")  # CRP-CYC-082 d
    n = len(legs)
    if not (2 <= n <= 8):
        fail("MUTINY_INVALID_RING_LENGTH")
    first = 0
    parties = set()
    items = set()
    copies = []
    for i in range(n):
        leg = validate_edge(legs[i], MAX_SAFE)
        copies.append(leg)
        nxt = legs[(i + 1) % n]
        nxt_giver = nxt.get("giverId", ABSENT) if isinstance(nxt, dict) else ABSENT
        if (nxt_giver is ABSENT or leg["receiverId"] != nxt_giver
                or leg["giverId"] in parties or leg["inventoryItemId"] in items):
            fail("MUTINY_INVALID_ELEMENTARY_RING")
        if "receiverOfferingListingCid" in leg:
            nl = nxt.get("listingCid", ABSENT)
            if leg["receiverOfferingListingCid"] != nl:
                fail("MUTINY_WANT_OFFER_MISMATCH")
        parties.add(leg["giverId"])
        items.add(leg["inventoryItemId"])
        if utf16_key(leg["giverId"]) < utf16_key(copies[first]["giverId"]):
            first = i
    return copies[first:] + copies[:first]


def cycle_key(legs):
    return digest(jcs(canonical_ring(legs)))


# ------------------------------------------------------------- discover ---

def prepare(edges_in, opts):
    """Steps 1-12 of section 7: validation, sort, node set, duplicate check,
    inputHash. Returns a dict (no clock involved)."""
    if not isinstance(opts, dict):
        opts = {}
    now = opts.get("now")
    req_int(now, 0, MAX_SAFE, "MUTINY_INVALID_NOW")
    now = _norm_int(now)
    lmax = dflt(opts.get("lmax"), 5)
    req_int(lmax, 2, 8, "MUTINY_INVALID_LMAX")
    lmax = _norm_int(lmax)
    budget = dflt(opts.get("expansionBudget"), 100000)
    req_int(budget, 1, 100000, "MUTINY_INVALID_EXPANSION_BUDGET")
    budget = _norm_int(budget)
    tbud = dflt(opts.get("timeBudgetMs"), 250)
    req_int(tbud, 1, 250, "MUTINY_INVALID_TIME_BUDGET")
    tbud = _norm_int(tbud)
    maxsug = dflt(opts.get("maxSuggestions"), 500)
    req_int(maxsug, 1, 500, "MUTINY_INVALID_SUGGESTION_LIMIT")
    maxsug = _norm_int(maxsug)
    lp = opts.get("localPrincipal", ABSENT)  # JSON null is NOT absent here
    if lp is not ABSENT and not is_id(lp):
        fail("MUTINY_INVALID_LOCAL_PRINCIPAL")
    if not isinstance(edges_in, list):
        fail("MUTINY_INVALID_EDGE_IDENTITY")  # CRP-CYC-082 a, at step 7
    if len(edges_in) > 20000:
        fail("MUTINY_GRAPH_TOO_LARGE")
    edges = []
    for e in edges_in:
        edges.append(validate_edge(e, now))
    edges.sort(key=lambda e: (utf16_key(e["giverId"]), utf16_key(e["receiverId"])))
    nodes = sorted({e["giverId"] for e in edges} | {e["receiverId"] for e in edges},
                   key=utf16_key)
    if len(nodes) > 2000:
        fail("MUTINY_GRAPH_TOO_LARGE")
    adj = {}
    for i, e in enumerate(edges):
        if i > 0 and edges[i - 1]["giverId"] == e["giverId"] and edges[i - 1]["receiverId"] == e["receiverId"]:
            fail("MUTINY_DUPLICATE_DIRECTED_EDGE")
        adj.setdefault(e["giverId"], []).append(e)

    input_hash = digest(jcs({
        "edges": edges, "now": now,
        "localPrincipal": None if lp is ABSENT else lp,
        "lmax": lmax, "expansionBudget": budget,
        "timeBudgetMs": tbud, "maxSuggestions": maxsug}))
    return {"now": now, "lmax": lmax, "budget": budget, "tbud": tbud,
            "maxsug": maxsug, "lp": lp, "edges": edges, "nodes": nodes,
            "adj": adj, "input_hash": input_hash}


def input_hash(edges_in, opts):
    return prepare(edges_in, opts)["input_hash"]


def discover_cycles(edges_in, opts, clock):
    P = prepare(edges_in, opts)
    now, lmax, budget, tbud = P["now"], P["lmax"], P["budget"], P["tbud"]
    maxsug, lp, edges, nodes, adj = P["maxsug"], P["lp"], P["edges"], P["nodes"], P["adj"]
    input_hash = P["input_hash"]

    t0 = clock()
    if not isinstance(t0, (int, float)) or t0 != t0 or t0 in (float("inf"), float("-inf")):
        fail("MUTINY_INVALID_MONOTONIC_CLOCK")

    st = {"expansions": 0, "cycles": 0, "trunc": "none"}
    cands = []

    def stopped():
        if st["trunc"] != "none":
            return True
        if clock() - t0 >= tbud:
            st["trunc"] = "time"
            return True
        if st["expansions"] >= budget:
            st["trunc"] = "expansions"
            return True
        return False

    def visit(start, node, seen, items, path):
        for edge in adj.get(node, ()):
            if stopped():
                return
            st["expansions"] += 1
            rid = edge["receiverId"]
            if utf16_key(rid) < utf16_key(start) or edge["inventoryItemId"] in items:
                continue
            if path and edge["currency"] != path[0]["currency"]:
                continue
            if rid == start:
                if not path:
                    continue
                ring = path + [edge]
                st["cycles"] += 1
                n = len(ring)
                bad = False
                for i, l in enumerate(ring):
                    if "receiverOfferingListingCid" in l and \
                            l["receiverOfferingListingCid"] != ring[(i + 1) % n]["listingCid"]:
                        bad = True
                        break
                if bad:
                    continue
                if lp is not ABSENT and lp not in seen:
                    continue
                cands.append({"legs": ring, "score": score(ring, now), "orderKey": jcs(ring)})
                if len(cands) >= 500:
                    st["trunc"] = "results"
                    return
            elif len(path) + 1 < lmax and rid not in seen:
                seen.add(rid)
                items.add(edge["inventoryItemId"])
                path.append(edge)
                visit(start, rid, seen, items, path)
                path.pop()
                items.discard(edge["inventoryItemId"])
                seen.discard(rid)

    for start in nodes:
        if stopped():
            break
        visit(start, start, {start}, set(), [])
    t1 = clock()
    try:
        duration = max(0, t1 - t0)
    except Exception:
        duration = None

    for c in cands:
        c["cycleKey"] = digest(c["orderKey"])
    cands.sort(key=lambda c: (-c["score"]["participants"],
                              (c["score"]["imbalancePermille"] + 9) // 10,
                              c["score"]["maxDistanceBucket"],
                              -c["score"]["oldestWantAgeDays"],
                              c["cycleKey"]))
    selected = []
    up = set()
    ui = set()
    for c in cands:
        if any(l["giverId"] in up or l["inventoryItemId"] in ui for l in c["legs"]):
            continue
        selected.append({"cycleKey": c["cycleKey"], "legs": c["legs"], "score": c["score"]})
        for l in c["legs"]:
            up.add(l["giverId"])
            ui.add(l["inventoryItemId"])
        if len(selected) == maxsug:
            break
    return {"suggestions": selected, "inputHash": input_hash,
            "stats": {"nodes": len(nodes), "edges": len(edges),
                      "expansions": st["expansions"], "durationMs": duration,
                      "cyclesFound": st["cycles"], "truncated": st["trunc"]}}
