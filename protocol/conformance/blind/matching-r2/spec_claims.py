"""Check the worked examples and 'verified' claims printed in CR-PROTO-0004
against the blind engine, without using the vector file.

    python3 -B -I spec_claims.py
"""
import hashlib
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import cyc  # noqa: E402
from jcs import jcs, digest  # noqa: E402

SPEC = os.path.normpath(os.path.join(HERE, "..", "..", "..", "specifications",
                                     "CR-PROTO-0004-cycle-matching.md"))

results = []


def check(name, cond, detail=""):
    results.append((name, bool(cond)))
    print("%-4s %s%s" % ("ok" if cond else "FAIL", name, "" if cond else "  -> " + str(detail)))


def edge(g, r, **kw):
    e = {"giverId": g, "receiverId": r, "inventoryItemId": "item:" + g,
         "listingCid": "listing:" + g, "wantCid": "want:" + r, "valueMinor": "100",
         "currency": "CAD", "distanceBucket": 0, "wantCreatedAt": 1999913600000}
    e.update(kw)
    return e


def zero():
    return lambda: 0


def counting(vals=None):
    calls = [0]

    def c():
        i = calls[0]
        calls[0] += 1
        return 0 if vals is None else vals[min(i, len(vals) - 1)]
    c.calls = calls
    return c


def err(fn):
    try:
        fn()
    except cyc.CycError as e:
        return e.code
    return None


def main():
    text = open(SPEC, encoding="utf-8").read()
    # ---- section 11 worked examples: the quoted JCS texts and digests -----
    blocks = re.findall(r"```\n(.*?)\n```", text, re.S)
    ring_text = next(b for b in blocks if b.startswith('[{"currency"'))
    hash_text = next(b for b in blocks if b.startswith('{"edges":[{"currency"'))
    ring = [edge("a", "b"), edge("b", "a")]
    check("key-ab: JCS text of the ring equals the quoted text", jcs(cyc.canonical_ring(ring)) == ring_text)
    check("key-ab: SHA-256 hex equals quoted", hashlib.sha256(ring_text.encode()).hexdigest()
          == "ec9db5eb7f26e1e0399a604f3531cf66f46582c413b312aae4a39d0784c9dd4f")
    check("key-ab: cycleKey equals quoted", cyc.cycle_key(ring) == "7J21638m4eA5mmBPNTHPZvRlgsQTsxKq5KOdB4TJ3U8")
    check("key-ab: cycleKey invariant under rotation", cyc.cycle_key(ring[::-1]) == cyc.cycle_key(ring))

    e2 = [edge("party-0", "party-1", wantCid="want:party-1"), edge("party-1", "party-0", wantCid="want:party-0")]
    for e in e2:
        e["inventoryItemId"] = "item:" + e["giverId"]
        e["listingCid"] = "listing:" + e["giverId"]
    P = cyc.prepare(e2, {"now": 2000000000000, "lmax": 8})
    htext = jcs({"edges": P["edges"], "now": 2000000000000, "localPrincipal": None, "lmax": 8,
                 "expansionBudget": 100000, "timeBudgetMs": 250, "maxSuggestions": 500})
    check("ring2-lmax8: H text equals quoted text", htext == hash_text)
    check("ring2-lmax8: H text is 565 bytes", len(htext.encode()) == 565, len(htext.encode()))
    check("ring2-lmax8: inputHash equals quoted", P["input_hash"] == "kC3d3Gf-7Pp9W-wZjO4wRTwOy9Y8SHXTsC6VBcHcHdY")
    # explicit defaults give the same hash (CRP-CYC-021)
    check("explicit defaults == {} (CRP-CYC-021)",
          cyc.input_hash(e2, {"now": 2000000000000, "lmax": 8, "expansionBudget": 100000, "timeBudgetMs": 250, "maxSuggestions": 500})
          == cyc.input_hash(e2, {"now": 2000000000000, "lmax": 8}))
    check("unknown option members ignored in hash (CRP-CYC-021)",
          cyc.input_hash(e2, {"now": 2000000000000, "foo": 1}) == cyc.input_hash(e2, {"now": 2000000000000}))
    check("input order irrelevant", cyc.input_hash(e2[::-1], {"now": 2000000000000}) == cyc.input_hash(e2, {"now": 2000000000000}))
    check("integer token forms equal (1e12 == 1000000000000 in wantCreatedAt)",
          cyc.input_hash([edge("a", "b", wantCreatedAt=1e12), edge("b", "a")], {"now": 2000000000000.0})
          == cyc.input_hash([edge("a", "b", wantCreatedAt=1000000000000), edge("b", "a")], {"now": 2000000000000}))

    # ---- CRP-CYC-061: 7 clock calls for a->b, b->a -------------------------
    c = counting()
    cyc.discover_cycles([edge("a", "b"), edge("b", "a")], {"now": 2000000000000}, c)
    check("CRP-CYC-061: {a->b,b->a} makes 7 clock calls", c.calls[0] == 7, c.calls[0])

    # ---- CRP-CYC-095 trailing budget quirk --------------------------------
    g3 = [edge("a", "b"), edge("b", "a"), edge("b", "c")]
    want = {3: ("expansions", 3), 4: ("expansions", 4), 5: ("expansions", 5), 6: ("none", 5), 7: ("none", 5)}
    got = {}
    for b in want:
        r = cyc.discover_cycles(g3, {"now": 2000000000000, "expansionBudget": b}, zero())
        got[b] = (r["stats"]["truncated"], r["stats"]["expansions"])
    check("CRP-CYC-095: budgets 3..7 on a->b,b->a,b->c", got == want, got)

    # ---- CRP-CYC-093 time precedence -------------------------------------
    r = cyc.discover_cycles([edge("a", "b"), edge("b", "a")],
                            {"now": 2000000000000, "timeBudgetMs": 1, "expansionBudget": 1},
                            counting([0, 5]))
    check("CRP-CYC-093: time before expansions, expansions 0", (r["stats"]["truncated"], r["stats"]["expansions"]) == ("time", 0), r["stats"])

    # ---- CRP-CYC-062/063 clock ------------------------------------------
    check("CRP-CYC-062: NaN first call", err(lambda: cyc.discover_cycles([], {"now": 1}, lambda: float("nan"))) == "MUTINY_INVALID_MONOTONIC_CLOCK")
    check("CRP-CYC-062: infinity first call", err(lambda: cyc.discover_cycles([], {"now": 1}, lambda: float("inf"))) == "MUTINY_INVALID_MONOTONIC_CLOCK")
    r = cyc.discover_cycles([edge("a", "b"), edge("b", "a")], {"now": 2000000000000}, counting([10, 5]))
    check("CRP-CYC-063: backwards clock gives durationMs 0", r["stats"]["durationMs"] == 0, r["stats"])
    r = cyc.discover_cycles([], {"now": 1}, zero())
    check("CRP-CYC-083: empty input", r["suggestions"] == [] and r["stats"]["nodes"] == 0 and r["stats"]["truncated"] == "none")

    # ---- CRP-CYC-110 known imbalance values ---------------------------------
    def imb(a, b):
        r = [edge("a", "b", valueMinor=a), edge("b", "a", valueMinor=b)]
        return cyc.discover_cycles(r, {"now": 2000000000000}, zero())["suggestions"][0]["score"]["imbalancePermille"]
    check("CRP-CYC-110: 100 vs 91 -> 90", imb("100", "91") == 90)
    check("CRP-CYC-110: 0 vs 0 -> 0", imb("0", "0") == 0)
    check("CRP-CYC-110: 0 vs 1 -> 1000", imb("0", "1") == 1000)
    check("CRP-CYC-110: 10^30-1 vs 1 -> 1000", imb("9" * 30, "1") == 1000)

    # ---- CRP-CYC-011 id bound (accept side, not in vectors) ---------------
    def ring_with_ids(g, r):
        return [edge(g, r, inventoryItemId="i1", listingCid="l1", wantCid="w1"),
                edge(r, g, inventoryItemId="i2", listingCid="l2", wantCid="w2")]
    ok512 = "x" * 512
    check("CRP-CYC-011: 512-unit ASCII id accepted", err(lambda: cyc.discover_cycles(ring_with_ids(ok512, "b"), {"now": 2000000000000}, zero())) is None)
    check("CRP-CYC-011: 513-unit id rejected", err(lambda: cyc.discover_cycles(ring_with_ids("x" * 513, "b"), {"now": 2000000000000}, zero())) == "MUTINY_INVALID_EDGE_IDENTITY")
    check("CRP-CYC-011: 256 astral accepted", err(lambda: cyc.discover_cycles(ring_with_ids("\U0001F600" * 256, "b"), {"now": 2000000000000}, zero())) is None)
    check("CRP-CYC-011: 257 astral rejected", err(lambda: cyc.discover_cycles(ring_with_ids("\U0001F600" * 257, "b"), {"now": 2000000000000}, zero())) == "MUTINY_INVALID_EDGE_IDENTITY")

    # ---- section 17 note: trailing newline does not match ----------------
    check("fullmatch: '100\\n' invalid money", err(lambda: cyc.discover_cycles([edge("a", "b", valueMinor="100\n"), edge("b", "a")], {"now": 2000000000000}, zero())) == "MUTINY_INVALID_EDGE_MONEY")
    check("regex ASCII only: Arabic-Indic digit invalid", err(lambda: cyc.discover_cycles([edge("a", "b", valueMinor="١"), edge("b", "a")], {"now": 2000000000000}, zero())) == "MUTINY_INVALID_EDGE_MONEY")
    check("currency lower case invalid", err(lambda: cyc.discover_cycles([edge("a", "b", currency="cad"), edge("b", "a")], {"now": 2000000000000}, zero())) == "MUTINY_INVALID_EDGE_MONEY")

    # ---- CRP-CYC-020 null options ---------------------------------------
    base = cyc.input_hash(e2, {"now": 2000000000000})
    check("CRP-CYC-020: null lmax is default", cyc.input_hash(e2, {"now": 2000000000000, "lmax": None}) == base)
    check("CRP-CYC-020: null localPrincipal invalid", err(lambda: cyc.discover_cycles(e2, {"now": 2000000000000, "localPrincipal": None}, zero())) == "MUTINY_INVALID_LOCAL_PRINCIPAL")
    check("CRP-CYC-020: lmax '5' invalid", err(lambda: cyc.discover_cycles(e2, {"now": 2000000000000, "lmax": "5"}, zero())) == "MUTINY_INVALID_LMAX")
    check("CRP-CYC-020: lmax 2.5 invalid", err(lambda: cyc.discover_cycles(e2, {"now": 2000000000000, "lmax": 2.5}, zero())) == "MUTINY_INVALID_LMAX")
    check("CRP-CYC-020: lmax 2.0 is 2", err(lambda: cyc.discover_cycles(e2, {"now": 2000000000000, "lmax": 2.0}, zero())) is None)
    check("bool is not an integer", err(lambda: cyc.discover_cycles(e2, {"now": 2000000000000, "lmax": True}, zero())) == "MUTINY_INVALID_LMAX")

    # ---- CRP-CYC-051 order table (UTF-16 vs code point) -------------------
    def first_giver(a, b):
        r = [edge(a, b), edge(b, a)]
        return cyc.canonical_ring(r)[0]["giverId"]
    check("CRP-CYC-051: U+10000 before U+FFFD", first_giver("\U00010000", "�") == "\U00010000")
    check("CRP-CYC-051: U+1F600 before U+FF5E", first_giver("\U0001F600", "～") == "\U0001F600")
    check("CRP-CYC-051: U+10000 before U+E000", first_giver("\U00010000", "") == "\U00010000")
    check("CRP-CYC-051: '10' before '9'", first_giver("10", "9") == "10")
    check("CRP-CYC-051: 'a' before 'ab'", first_giver("a", "ab") == "a")

    # ---- CRP-CYC-103 / 082: non-object legs ---------------------------------
    check("CRP-CYC-103: non-object next (5) of leg 0 -> ELEMENTARY_RING",
          err(lambda: cyc.canonical_ring([edge("a", "b"), 5])) == "MUTINY_INVALID_ELEMENTARY_RING")
    check("CRP-CYC-103: null next of leg 0 -> ELEMENTARY_RING (not a crash)",
          err(lambda: cyc.canonical_ring([edge("a", "b"), None])) == "MUTINY_INVALID_ELEMENTARY_RING")
    check("CRP-CYC-082c: non-object leg reached as leg -> EDGE_IDENTITY",
          err(lambda: cyc.canonical_ring([5, edge("b", "a")])) == "MUTINY_INVALID_EDGE_IDENTITY")
    check("CRP-CYC-082d: legs not an array -> RING_LENGTH",
          err(lambda: cyc.canonical_ring({"a": 1})) == "MUTINY_INVALID_RING_LENGTH")
    check("CRP-CYC-082a: edges not an array -> EDGE_IDENTITY (after option checks)",
          err(lambda: cyc.discover_cycles({"x": 1}, {"now": 1}, zero())) == "MUTINY_INVALID_EDGE_IDENTITY"
          and err(lambda: cyc.discover_cycles({"x": 1}, {"now": 1, "lmax": 1}, zero())) == "MUTINY_INVALID_LMAX")
    check("CRP-CYC-082b: options not an object -> INVALID_NOW",
          err(lambda: cyc.discover_cycles([], "x", zero())) == "MUTINY_INVALID_NOW")

    # ---- CRP-CYC-062/063 text vs arithmetic: durationMs with an infinite clock --
    r = cyc.discover_cycles([edge("a", "b"), edge("b", "a")], {"now": 2000000000000}, counting([0, 0, float("inf")]))
    print("      (clock [0,0,inf,...]: truncated=%r durationMs=%r; spec 063 says the difference is NaN -> null)"
          % (r["stats"]["truncated"], r["stats"]["durationMs"]))
    r = cyc.discover_cycles([edge("a", "b"), edge("b", "a")], {"now": 2000000000000}, counting([0, 0, float("nan")]))
    print("      (clock [0,0,nan,...]: truncated=%r durationMs=%r; max(0, nan) in Python is 0, JS Math.max gives NaN)"
          % (r["stats"]["truncated"], r["stats"]["durationMs"]))

    bad = [n for n, ok in results if not ok]
    print("\n%d checks, %d failed" % (len(results), len(bad)))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
