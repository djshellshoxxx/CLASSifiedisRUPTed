#!/usr/bin/env python3
"""Runner for the blind (spec-only) matching implementations.

Usage (from anywhere; add -B to avoid __pycache__ in the repo):
  python3 -B protocol/conformance/blind/matching/run_vectors.py                  # all suites, per-suite summary
  python3 -B .../run_vectors.py --suite local --show 5                           # mismatch details (first 5)
  python3 -B .../run_vectors.py --id some-case-id --show 1                       # one case
  python3 -B .../run_vectors.py --classify classify.json                         # apply a classification file
Suites: cycle (matching/cycle-discovery.json), local (blindmatch/local-matcher.json),
        unicode (blindmatch/unicode-text.json table check, reports Unicode-version drift separately).
Exit status 0 iff every case either passes or is classified as non-bug in the classification file
(default: KNOWN-CLASSIFICATION.json next to this script, if it exists).
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys
import unicodedata

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import cycle_engine as ce  # noqa: E402
import local_matcher as lm  # noqa: E402

ROOT = os.path.abspath(os.path.join(HERE, "..", "..", ".."))  # protocol/
VEC = os.environ.get("CR_VEC_DIR") or os.path.join(ROOT, "test-vectors")  # override for mutation checks

CYCLE_FILE = os.path.join(VEC, "matching", "cycle-discovery.json")
LOCAL_FILE = os.path.join(VEC, "blindmatch", "local-matcher.json")
UNICODE_FILE = os.path.join(VEC, "blindmatch", "unicode-text.json")


# ---------------------------------------------------------------------------------------
# harness: clocks (CR-PROTO-0004 section 15) and large-graph topologies
# ---------------------------------------------------------------------------------------

def make_clock(desc):
    kind = desc["kind"]
    if kind == "zero":
        return lambda: 0
    if kind == "tick":
        step = desc["step"]
        state = {"t": 0}

        def tick():
            v = state["t"]
            state["t"] = v + step
            return v
        return tick
    if kind == "list":
        values = desc["values"]
        state = {"i": 0}

        def lst():
            i = state["i"]
            state["i"] += 1
            if not values:
                return 0
            return values[min(i, len(values) - 1)]
        return lst
    if kind == "nan":
        return lambda: float("nan")
    if kind == "infinity":
        return lambda: float("inf")
    raise ValueError("unknown clock kind %r" % kind)


def _subst(template: dict, g: str, r: str) -> dict:
    out = {}
    for k, v in template.items():
        out[k] = v.replace("{g}", g).replace("{r}", r) if isinstance(v, str) else v
    return out


def _lcg(seed: int):
    """HARNESS RECONSTRUCTION (spec gap C09): the text never defines the LCG of `topology.kind == "lcg"`.
    Found by searching a handful of textbook generators against the inputHash of the `known-answer` vector
    (i.e. oracle-fitted, not derived from the spec): Numerical-Recipes 32-bit LCG, value in [0,1) = state / 2**32,
    node index = floor(value * nodes), two draws per edge (giver, receiver), self edges and repeats redrawn."""
    state = seed & 0xFFFFFFFF

    def nxt() -> float:
        nonlocal state
        state = (state * 1664525 + 1013904223) & 0xFFFFFFFF
        return state / 4294967296.0
    return nxt


def expand_edges(desc):
    """List -> as is. Object {topology, template, extra?} -> expanded by HARNESS GUESSES (spec gap C09)."""
    if not isinstance(desc, dict):
        return desc
    topo, tpl = desc["topology"], desc["template"]
    kind = topo["kind"]
    edges = []
    if kind == "disjoint-pairs":
        for i in range(topo["count"]):
            edges.append(_subst(tpl, "g%d" % i, "r%d" % i))
    elif kind == "circulant":
        n, k = topo["nodes"], topo["offsets"]
        for i in range(n):
            for o in range(1, k + 1):
                edges.append(_subst(tpl, "c%04d" % i, "c%04d" % ((i + o) % n)))
    elif kind == "lcg":
        nxt = _lcg(topo["seed"])
        n = topo["nodes"]
        seen = set()
        while len(edges) < topo["edges"]:
            a = int(nxt() * n)
            b = int(nxt() * n)
            if a == b or (a, b) in seen:
                continue
            seen.add((a, b))
            edges.append(_subst(tpl, "p%04d" % a, "p%04d" % b))
    else:
        raise ValueError("unknown topology %r" % kind)
    edges.extend(desc.get("extra", []))
    return edges


# ---------------------------------------------------------------------------------------
# cycle suite
# ---------------------------------------------------------------------------------------

def _norm_stats(stats):
    return {k: v for k, v in stats.items() if k != "durationMs"}


def run_cycle_case(case):
    i = case["input"]
    op = i["op"]
    try:
        if op == "discover":
            opts = dict(i.get("options") or {})
            if "now" in i:
                opts["now"] = i["now"]
            res = ce.discover_cycles(expand_edges(i["edges"]), opts, make_clock(i["clock"]))
            got = {"result": {"suggestions": res["suggestions"], "inputHash": res["inputHash"],
                              "stats": _norm_stats(res["stats"])}}
        elif op == "canonicalRing":
            got = {"result": {"ring": ce.canonical_ring(i["legs"])}}
        elif op == "cycleKey":
            got = {"result": {"key": ce.cycle_key(i["legs"])}}
        else:
            raise ValueError("unknown op %r" % op)
    except ce.MatchError as e:
        t, m = e.ts
        got = {"error": {"type": t, "message": m}, "_code": e.code}
    exp = case["expect"]
    if "result" in exp and op == "discover" and isinstance(exp["result"], dict):
        r = dict(exp["result"])
        if "stats" in r:
            r["stats"] = _norm_stats(r["stats"])
        exp = {"result": r}
    cmp_got = {k: v for k, v in got.items() if k != "_code"}
    return cmp_got == exp, got, exp


# ---------------------------------------------------------------------------------------
# local suite
# ---------------------------------------------------------------------------------------

def run_local_case(case):
    i = case["input"]
    opts = i.get("options")
    canceled = (lambda: isinstance(opts, dict) and opts.get("signal") == "aborted")
    got = lm.match_result(i.get("criteria"), i.get("candidates"), opts, canceled)
    return got == case["expect"], got, case["expect"]


# ---------------------------------------------------------------------------------------
# unicode table check
# ---------------------------------------------------------------------------------------

def run_unicode():
    d = json.load(open(UNICODE_FILE, encoding="utf-8"))
    results = {}

    def rng(name, cats):
        ranges = d[name]
        want = set()
        for lo, hi in ranges:
            want.update(range(lo, hi + 1))
        mism = []
        # compare on the union of table and my category over all non-surrogate code points
        for c in range(0x110000):
            if 0xD800 <= c <= 0xDFFF:
                continue
            has = unicodedata.category(chr(c)) in cats
            if has != (c in want):
                mism.append(c)
        results[name] = (len(want), mism)

    rng("cc_ranges", {"Cc"})
    rng("cf_ranges", {"Cf"})
    mm = []
    for cpt, out in d["lowercase_single"]:
        if [ord(x) for x in chr(cpt).lower()] != out:
            mm.append(cpt)
    results["lowercase_single"] = (len(d["lowercase_single"]), mm)
    mm = []
    for cpt, out in d["nfc_single"]:
        if [ord(x) for x in unicodedata.normalize("NFC", chr(cpt))] != out:
            mm.append(cpt)
    results["nfc_single"] = (len(d["nfc_single"]), mm)
    mm = []
    for a, b in d["nfc_sequences"]:
        if unicodedata.normalize("NFC", a) != b:
            mm.append(a)
    results["nfc_sequences"] = (len(d["nfc_sequences"]), mm)
    mm = []
    for a, b in d["lowercase_sequences"]:
        if a.lower() != b:
            mm.append(a)
    results["lowercase_sequences"] = (len(d["lowercase_sequences"]), mm)
    return results


# ---------------------------------------------------------------------------------------
# main
# ---------------------------------------------------------------------------------------

def short(x, n=900):
    s = json.dumps(x, ensure_ascii=True, sort_keys=True)
    return s if len(s) <= n else s[:n] + "...(%d chars)" % len(s)


def load_class(path):
    if path and os.path.exists(path):
        return json.load(open(path, encoding="utf-8"))
    return {}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--suite", choices=["cycle", "local", "unicode", "all"], default="all")
    ap.add_argument("--show", type=int, default=0, help="print details of the first N mismatches per suite")
    ap.add_argument("--id", action="append", default=[], help="run only these case ids")
    ap.add_argument("--classify", default=os.path.join(HERE, "KNOWN-CLASSIFICATION.json"))
    ap.add_argument("--list-fail", action="store_true", help="list ids of all mismatches")
    args = ap.parse_args()
    klass = load_class(args.classify)
    rc = 0
    print("python %s, unicodedata %s (spec pin: Unicode 17.0)" % (sys.version.split()[0], unicodedata.unidata_version))
    suites = []
    if args.suite in ("cycle", "all"):
        suites.append(("cycle", CYCLE_FILE, run_cycle_case))
    if args.suite in ("local", "all"):
        suites.append(("local", LOCAL_FILE, run_local_case))
    for name, path, fn in suites:
        d = json.load(open(path, encoding="utf-8"))
        cases = d["cases"]
        if args.id:
            cases = [c for c in cases if c["id"] in args.id]
        npass = 0
        fails = []
        by_class = {}
        for c in cases:
            try:
                ok, got, exp = fn(c)
            except Exception as ex:  # harness/implementation crash is a failure
                ok, got, exp = False, {"CRASH": "%s: %s" % (type(ex).__name__, ex)}, c.get("expect")
            if ok:
                npass += 1
            else:
                k = klass.get(name, {}).get(c["id"])
                if k:
                    by_class.setdefault(k, []).append(c["id"])
                else:
                    fails.append((c, got, exp))
        total = len(cases)
        classified = sum(len(v) for v in by_class.values())
        print("suite %-7s total %4d  pass %4d  fail-unclassified %3d  classified-nonbug %3d  (%s)" % (
            name, total, npass, len(fails), classified, os.path.relpath(path, ROOT)))
        for k, ids in sorted(by_class.items()):
            print("    classified %-18s %3d  %s" % (k, len(ids), ", ".join(ids[:6]) + (" ..." if len(ids) > 6 else "")))
        if fails:
            rc = 1
            if args.list_fail:
                for c, _, _ in fails:
                    print("    FAIL", c["id"])
            for c, got, exp in fails[: args.show]:
                print("  --- MISMATCH", c["id"], c.get("covers"))
                print("      got     :", short(got))
                print("      expected:", short(exp))
    if args.suite in ("unicode", "all"):
        res = run_unicode()
        print("suite unicode (table check vs Python unicodedata %s; spec pin 17.0):" % unicodedata.unidata_version)
        for k, (n, mism) in res.items():
            print("    %-20s entries %5d  differ %4d%s" % (k, n, len(mism),
                  ("  e.g. " + ", ".join("U+%04X" % x if isinstance(x, int) else repr(x) for x in mism[:8])) if mism else ""))
    return rc


if __name__ == "__main__":
    sys.exit(main())
