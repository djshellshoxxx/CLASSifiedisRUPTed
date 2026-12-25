"""Topology expander of CR-PROTO-0004 section 15.2.

An `edges` value that is an object {topology, template, extra?} is expanded to
an ordered array of edges. The rules (templates, pad4, the three generators) are
written from the text of 15.2; the NESTING of `topology` (an object with a
`kind` member holding the name and the parameters) is not stated by 15.2 and
was read from the vector file: see SPEC-GAPS.md SG-R2-01.
"""
import copy


class TopologyError(Exception):
    pass


def pad4(i):
    return str(i).zfill(4)


def _pairs_disjoint(p):
    for i in range(p["count"]):
        yield ("g%d" % i, "r%d" % i)


def _pairs_circulant(p):
    n = p["nodes"]
    for i in range(n):
        for k in range(1, p["offsets"] + 1):
            yield ("c" + pad4(i), "c" + pad4((i + k) % n))


def _pairs_lcg(p):
    nodes = p["nodes"]
    want = p["edges"]
    if want > nodes * (nodes - 1):
        raise TopologyError("edges > nodes*(nodes-1)")
    s = p["seed"] % (2 ** 32)

    def draw():
        nonlocal s
        s = (s * 1664525 + 1013904223) % (2 ** 32)
        return (s * nodes) >> 32  # floor(s/2^32 * nodes) in exact arithmetic

    produced = set()
    while len(produced) < want:
        frm = draw()
        to = draw()
        if frm == to or (frm, to) in produced:
            continue
        produced.add((frm, to))
        yield ("p" + pad4(frm), "p" + pad4(to))


_TOPOLOGIES = {
    "disjoint-pairs": _pairs_disjoint,
    "circulant": _pairs_circulant,
    "lcg": _pairs_lcg,
}


def _subst(v, g, r):
    if isinstance(v, str):
        return v.replace("{g}", g).replace("{r}", r)
    return copy.deepcopy(v)


def expand(desc):
    """Expand a topology description to a list of edge dicts.

    Shape (learned from the vector file, not from 15.2; SPEC-GAPS SG-R2-01):
    desc = {"topology": {"kind": <name>, <parameters>...}, "template": {...},
            "extra": [...]?}
    """
    p = desc["topology"]
    name = p["kind"]
    if name not in _TOPOLOGIES:
        raise TopologyError("unknown topology %r" % (name,))
    tmpl = desc["template"]
    out = []
    for g, r in _TOPOLOGIES[name](p):
        out.append({k: _subst(v, g, r) for k, v in tmpl.items()})
    for x in desc.get("extra", []):
        out.append(copy.deepcopy(x))
    return out
