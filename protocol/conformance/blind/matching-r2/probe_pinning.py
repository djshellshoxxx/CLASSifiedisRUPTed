"""Which readings of CR-PROTO-0004 section 15.2 do the committed vectors pin?

For each deliberately wrong (or merely different) variant of the topology
expander, count how many of the 15 topology cases of cycle-discovery.json still
agree with the vector expectations. A variant that passes all 15 is a reading of
the text the vectors cannot distinguish from the right one.

    python3 -B -I probe_pinning.py
"""
import copy
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import run_vectors as rv  # noqa: E402
import topology as T  # noqa: E402


def topo_cases(cases):
    return [c for c in cases if isinstance(c["input"].get("edges"), dict)
            and "topology" in c["input"]["edges"]]


def score_variant(cases, expand_fn):
    orig = T.expand
    T.expand = expand_fn
    try:
        ok = 0
        bad = []
        for c in cases:
            try:
                kind, val = rv.run_case(c)
                m = rv.compare(c, kind, val)
            except Exception as e:  # noqa: BLE001
                m = "EXC %s" % (e,)
            if m is None:
                ok += 1
            else:
                bad.append(c["id"])
        return ok, bad
    finally:
        T.expand = orig


def gen(desc, pairs_fn=None, subst=None, extra_first=False, reverse=False):
    p = desc["topology"]
    name = p["kind"]
    pairs = list((pairs_fn or T._TOPOLOGIES[name])(p))
    sub = subst or T._subst
    out = [{k: sub(v, g, r) for k, v in desc["template"].items()} for g, r in pairs]
    extra = [copy.deepcopy(x) for x in desc.get("extra", [])]
    out = extra + out if extra_first else out + extra
    if reverse:
        out.reverse()
    return out


def lcg_discard_one(p):
    nodes, want = p["nodes"], p["edges"]
    s = p["seed"] % 2 ** 32

    def draw():
        nonlocal s
        s = (s * 1664525 + 1013904223) % 2 ** 32
        return (s * nodes) >> 32
    produced = set()
    frm = draw()
    while len(produced) < want:
        to = draw()
        if frm == to or (frm, to) in produced:
            continue            # keeps `frm`, redraws only `to`
        produced.add((frm, to))
        yield ("p" + T.pad4(frm), "p" + T.pad4(to))
        frm = draw()


def lcg_allow_dups(p):
    nodes, want = p["nodes"], p["edges"]
    s = p["seed"] % 2 ** 32

    def draw():
        nonlocal s
        s = (s * 1664525 + 1013904223) % 2 ** 32
        return (s * nodes) >> 32
    n = 0
    while n < want:
        frm, to = draw(), draw()
        if frm == to:
            continue
        n += 1
        yield ("p" + T.pad4(frm), "p" + T.pad4(to))


def lcg_float(p):
    nodes, want = p["nodes"], p["edges"]
    s = p["seed"] % 2 ** 32

    def draw():
        nonlocal s
        s = (s * 1664525 + 1013904223) % 2 ** 32
        return int((s / 2 ** 32) * nodes)
    produced = set()
    while len(produced) < want:
        frm, to = draw(), draw()
        if frm == to or (frm, to) in produced:
            continue
        produced.add((frm, to))
        yield ("p" + T.pad4(frm), "p" + T.pad4(to))


def lcg_names_unpadded(p):
    for a, b in T._pairs_lcg(p):
        yield ("p" + str(int(a[1:])), "p" + str(int(b[1:])))


def circ_offsets_from0(p):
    n = p["nodes"]
    for i in range(n):
        for k in range(0, p["offsets"]):
            if k:
                yield ("c" + T.pad4(i), "c" + T.pad4((i + k) % n))


def subst_first_only(v, g, r):
    if isinstance(v, str):
        return v.replace("{g}", g, 1).replace("{r}", r, 1)
    return v


def run_all(cases):
    bad = []
    for c in cases:
        try:
            kind, val = rv.run_case(c)
            m = rv.compare(c, kind, val)
        except Exception as e:  # noqa: BLE001
            m = "EXC %s" % (e,)
        if m is not None:
            bad.append(c["id"])
    return bad


def id_bound_variants(all_cases):
    """CRP-CYC-011: which committed vectors kill a wrong id-length rule?"""
    import cyc
    from jcs import has_lone_surrogate, utf16_len
    orig = cyc.is_id
    variants = {
        "limit 511 units": lambda s: isinstance(s, str) and 1 <= utf16_len(s) <= 511 and not has_lone_surrogate(s),
        "limit 513 units": lambda s: isinstance(s, str) and 1 <= utf16_len(s) <= 513 and not has_lone_surrogate(s),
        "count code points (KD-23 style)": lambda s: isinstance(s, str) and 1 <= len(s) <= 512 and not has_lone_surrogate(s),
        "count UTF-8 bytes": lambda s: isinstance(s, str) and 1 <= len(s.encode("utf-8", "surrogatepass")) <= 512 and not has_lone_surrogate(s),
    }
    print("id-bound variants (all %d cases):" % len(all_cases))
    for name, fn in variants.items():
        cyc.is_id = fn
        try:
            bad = run_all(all_cases)
        finally:
            cyc.is_id = orig
        print("  %-36s killed by %d case(s)%s" % (name, len(bad), "" if not bad else ": " + ", ".join(bad[:6])))


def lcg_rejections(p):
    nodes, want = p["nodes"], p["edges"]
    s = p["seed"] % 2 ** 32
    self_, dup, produced = 0, 0, set()
    while len(produced) < want:
        out = []
        for _ in range(2):
            s = (s * 1664525 + 1013904223) % 2 ** 32
            out.append((s * nodes) >> 32)
        if out[0] == out[1]:
            self_ += 1
        elif tuple(out) in produced:
            dup += 1
        else:
            produced.add(tuple(out))
    return self_, dup


def main():
    with open(rv.DEFAULT_VECTORS, encoding="utf-8") as f:
        all_cases = json.load(f)["cases"]
    cases = topo_cases(all_cases)
    print("lcg seed 42 / 1000 nodes / 5000 edges: rejected draws (from==to, duplicate) =", lcg_rejections({"seed": 42, "nodes": 1000, "edges": 5000}))
    print("topology cases:", len(cases))
    variants = [
        ("baseline (spec text)", lambda d: gen(d)),
        ("expanded array REVERSED", lambda d: gen(d, reverse=True)),
        ("extra PREPENDED", lambda d: gen(d, extra_first=True)),
        ("template: first occurrence only", lambda d: gen(d, subst=subst_first_only)),
        ("lcg: float arithmetic floor(s/2^32*n)", lambda d: gen(d, pairs_fn=(lcg_float if d["topology"]["kind"] == "lcg" else None))),
        ("lcg: only the 'to' draw redrawn on reject", lambda d: gen(d, pairs_fn=(lcg_discard_one if d["topology"]["kind"] == "lcg" else None))),
        ("lcg: duplicates allowed", lambda d: gen(d, pairs_fn=(lcg_allow_dups if d["topology"]["kind"] == "lcg" else None))),
        ("lcg: names unpadded", lambda d: gen(d, pairs_fn=(lcg_names_unpadded if d["topology"]["kind"] == "lcg" else None))),
        ("circulant: offsets 0..offsets-1", lambda d: gen(d, pairs_fn=(circ_offsets_from0 if d["topology"]["kind"] == "circulant" else None))),
    ]
    for name, fn in variants:
        ok, bad = score_variant(cases, fn)
        print("  %-46s %2d/%d pass%s" % (name, ok, len(cases), "" if not bad else "  (fail: %s)" % ", ".join(bad[:4] + (["..."] if len(bad) > 4 else []))))
    id_bound_variants(all_cases)


if __name__ == "__main__":
    main()
