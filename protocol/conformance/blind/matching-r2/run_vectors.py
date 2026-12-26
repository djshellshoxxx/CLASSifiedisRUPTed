"""Vector runner for protocol/test-vectors/matching/cycle-discovery.json.

Written from CR-PROTO-0004 sections 11, 12, 15 only (blind, round 2).

    python3 -B -I run_vectors.py [path-to-cycle-discovery.json]

Stage 1 (loader, topology expander, inputHash, cycleKey): for every case whose
expectation carries an inputHash or a cycleKey.
Stage 2: the full engine over all cases (result or error, section 15.1).
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import cyc  # noqa: E402
import topology  # noqa: E402
from jcs import jcs, digest  # noqa: E402

DEFAULT_VECTORS = os.path.normpath(os.path.join(
    HERE, "..", "..", "..", "test-vectors", "matching", "cycle-discovery.json"))


# ------------------------------------------------------------- clocks ---

def make_clock(desc):
    """15.3: clock() as a function of the number i of calls made so far."""
    calls = [0]
    kind = desc["kind"]

    def clock():
        i = calls[0]
        calls[0] += 1
        if kind == "zero":
            return 0
        if kind == "tick":
            return i * desc["step"]
        if kind == "list":
            vs = desc["values"]
            return vs[min(i, len(vs) - 1)]
        if kind == "nan":
            return float("nan")
        if kind == "infinity":
            return float("inf")
        raise ValueError("unknown clock kind %r" % (kind,))

    clock.calls = calls
    return clock


# ------------------------------------------------------------ equality ---

def jeq(a, b, path=""):
    """JSON value equality: member order and number token form irrelevant;
    bool is not a number. Returns None if equal else a path string."""
    if isinstance(a, bool) or isinstance(b, bool):
        return None if (isinstance(a, bool) and isinstance(b, bool) and a == b) else path
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return None if a == b else path
    if isinstance(a, str) and isinstance(b, str):
        return None if a == b else path
    if a is None and b is None:
        return None
    if isinstance(a, list) and isinstance(b, list):
        if len(a) != len(b):
            return path + "[len]"
        for i, (x, y) in enumerate(zip(a, b)):
            r = jeq(x, y, "%s[%d]" % (path, i))
            if r:
                return r
        return None
    if isinstance(a, dict) and isinstance(b, dict):
        if set(a) != set(b):
            return path + "{keys %s}" % sorted(set(a) ^ set(b))
        for k in a:
            r = jeq(a[k], b[k], path + "." + k)
            if r:
                return r
        return None
    return path or "<type>"


def strip_duration(res):
    r = json.loads(json.dumps(res))
    if isinstance(r, dict) and isinstance(r.get("stats"), dict):
        r["stats"].pop("durationMs", None)
    return r


# ------------------------------------------------------------- loading ---

def load_edges(edges):
    """15.2: an `edges` object is a topology description."""
    if isinstance(edges, dict) and "topology" in edges:
        return topology.expand(edges)
    return edges


def run_case(case):
    """Run one case. Returns ('result', value) or ('error', (type, message))."""
    inp = case["input"]
    op = inp["op"]
    try:
        if op == "discover":
            opts = dict(inp["options"])
            opts["now"] = inp["now"]
            edges = load_edges(inp["edges"])
            clock = make_clock(inp["clock"])
            return "result", cyc.discover_cycles(edges, opts, clock)
        if op == "canonicalRing":
            return "result", {"ring": cyc.canonical_ring(inp["legs"])}
        if op == "cycleKey":
            return "result", {"key": cyc.cycle_key(inp["legs"])}
        raise ValueError("unknown op %r" % (op,))
    except cyc.CycError as e:
        return "error", cyc.ERRORS[e.code]


def compare(case, kind, val):
    ex = case["expect"]
    if "error" in ex:
        if kind != "error":
            return "expected error %s, got result" % (ex["error"],)
        want = (ex["error"]["type"], ex["error"]["message"])
        if tuple(val) != want:
            return "error mismatch: want %s got %s" % (want, tuple(val))
        return None
    if kind != "result":
        return "expected result, got error %s" % (tuple(val),)
    r = jeq(strip_duration(val), strip_duration(ex["result"]))
    return None if r is None else "result mismatch at %s" % r


# --------------------------------------------------------------- stages ---

def stage1(cases):
    """inputHash and cycleKey: every case that carries one."""
    n_ih = ok_ih = n_ck = ok_ck = n_op = ok_op = 0
    bad = []
    for case in cases:
        inp = case["input"]
        ex = case["expect"]
        res = ex.get("result")
        if inp["op"] == "discover" and res and "inputHash" in res:
            n_ih += 1
            try:
                opts = dict(inp["options"])
                opts["now"] = inp["now"]
                h = cyc.input_hash(load_edges(inp["edges"]), opts)
            except Exception as e:  # noqa: BLE001
                h = "EXC %r" % (e,)
            if h == res["inputHash"]:
                ok_ih += 1
            else:
                bad.append(("inputHash", case["id"], h, res["inputHash"]))
            for s in res.get("suggestions", []):
                n_ck += 1
                k = digest(jcs(s["legs"]))
                if k == s["cycleKey"]:
                    ok_ck += 1
                else:
                    bad.append(("suggestion-cycleKey", case["id"], k, s["cycleKey"]))
        if inp["op"] == "cycleKey" and res and "key" in res:
            n_op += 1
            try:
                k = cyc.cycle_key(inp["legs"])
            except Exception as e:  # noqa: BLE001
                k = "EXC %r" % (e,)
            if k == res["key"]:
                ok_op += 1
            else:
                bad.append(("cycleKey-op", case["id"], k, res["key"]))
    return {"inputHash": (n_ih, ok_ih), "suggestion cycleKey (hash of expected legs)": (n_ck, ok_ck),
            "cycleKey op (canonical ring + hash)": (n_op, ok_op)}, bad


def stage2(cases):
    tally = {}
    fails = []
    for case in cases:
        op = case["input"]["op"]
        try:
            kind, val = run_case(case)
            msg = compare(case, kind, val)
        except Exception as e:  # noqa: BLE001
            msg = "EXC %s: %s" % (type(e).__name__, e)
        t = tally.setdefault(op, [0, 0])
        t[0] += 1
        if msg is None:
            t[1] += 1
        else:
            fails.append((case["id"], msg))
    return tally, fails


def main():
    path = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_VECTORS
    with open(path, encoding="utf-8") as f:
        doc = json.load(f)
    cases = doc["cases"]
    assert doc["caseCount"] == len(cases)
    print("vectors: %s (%d cases)" % (path, len(cases)))

    s1, bad1 = stage1(cases)
    print("== stage 1: hashes ==")
    for k, (n, ok) in s1.items():
        print("  %-48s %d/%d" % (k, ok, n))
    for b in bad1[:20]:
        print("  FAIL", b)

    tally, fails = stage2(cases)
    print("== stage 2: full engine ==")
    tot = ok = 0
    for op, (n, k) in sorted(tally.items()):
        print("  %-14s %d/%d" % (op, k, n))
        tot += n
        ok += k
    print("  TOTAL          %d/%d" % (ok, tot))
    for cid, msg in fails[:40]:
        print("  FAIL %s: %s" % (cid, msg))
    return 0 if (not bad1 and not fails) else 1


if __name__ == "__main__":
    sys.exit(main())
