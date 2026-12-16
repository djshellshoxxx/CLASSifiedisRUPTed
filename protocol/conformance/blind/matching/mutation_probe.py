#!/usr/bin/env python3
"""Probe: which single-rule / interpretation mutants of the blind implementations do the vectors kill?
Runs in a temporary copy (never edits this directory). Usage: python3 -B mutation_probe.py
A SURVIVING mutant = a rule (or reading of an ambiguous rule) that the committed vectors cannot discriminate."""
import os, shutil, subprocess, sys, tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
VEC = os.path.abspath(os.path.join(HERE, "..", "..", "..", "test-vectors"))
FILES = ["cycle_engine.py", "local_matcher.py", "run_vectors.py"]

# (id, file, old, new, note)
MUTANTS = [
    ("cyc-utf16->codepoint-order", "cycle_engine.py", "def u16key(s: str) -> bytes:\n    \"\"\"Order-preserving key: big-endian UTF-16 code units compare as unit sequences.\"\"\"\n    return s.encode(\"utf-16-be\", \"surrogatepass\")", "def u16key(s: str) -> bytes:\n    return s.encode(\"utf-32-be\", \"surrogatepass\")", "CRP-CYC-050"),
    ("cyc-cyclesFound-after-filters", "cycle_engine.py", "                    st[\"cycles\"] += 1  # BEFORE the filters\n", "", "CRP-CYC-092 (count moved)"),
    ("cyc-imbalance-no-ceiling-quantum", "cycle_engine.py", "(c[\"score\"][\"imbalancePermille\"] + 9) // 10", "c[\"score\"][\"imbalancePermille\"] // 10", "CRP-CYC-120"),
    ("cyc-cap-501", "cycle_engine.py", "CANDIDATE_CAP = 500", "CANDIDATE_CAP = 501", "CRP-CYC-096"),
    ("cyc-no-currency-rule", "cycle_engine.py", "if path and edge[\"currency\"] != path[0][\"currency\"]:", "if False:", "CRP-CYC rule b"),
    ("cyc-null-lp-as-absent", "cycle_engine.py", "lp = options.get(\"localPrincipal\", _MISSING)", "lp = options.get(\"localPrincipal\") if options.get(\"localPrincipal\") is not None else _MISSING", "CRP-CYC-020 (no committed vector per spec)"),
    ("cyc-null-lmax-invalid", "cycle_engine.py", "    if v is None:  # CRP-CYC-020: null == absent for these four options\n        v = default\n", "", "CRP-CYC-020 (no committed vector per spec)"),
    ("cyc-lenient-edges(strict=False default)", "cycle_engine.py", "def discover_cycles(edges_in: Any, options: Any, clock: Optional[Callable[[], float]] = None, strict: bool = True)", "def discover_cycles(edges_in: Any, options: Any, clock: Optional[Callable[[], float]] = None, strict: bool = False)", "CRP-CYC-012..014 Proposed strictness"),
    ("cyc-ring-next-nonobject->ELEMENTARY", "cycle_engine.py", "        if not isinstance(nxt, dict):\n            fail(\"MUTINY_INVALID_EDGE_IDENTITY\")  # CRP-CYC-103 recommended code", "        if not isinstance(nxt, dict):\n            fail(\"MUTINY_INVALID_ELEMENTARY_RING\")", "CRP-CYC-103 (any code allowed)"),
    ("cyc-expansion-before-time-check", "cycle_engine.py", "        if clock() - t0 >= tbud:\n            st[\"trunc\"] = \"time\"\n            return True\n        if st[\"expansions\"] >= budget:\n            st[\"trunc\"] = \"expansions\"\n            return True\n        return False", "        if st[\"expansions\"] >= budget:\n            st[\"trunc\"] = \"expansions\"\n            return True\n        if clock() - t0 >= tbud:\n            st[\"trunc\"] = \"time\"\n            return True\n        return False", "CRP-CYC-093"),
    ("cyc-unknown-member-check-last", "cycle_engine.py", "    if strict and not set(e.keys()) <= EDGE_KNOWN:  # CRP-CYC-012 (Proposed)\n        fail(\"MUTINY_INVALID_EDGE_IDENTITY\")\n", "", "position of CRP-CYC-012 check (also removes it)"),
    ("cyc-lone-surrogate-id-accepted", "cycle_engine.py", "return isinstance(s, str) and not has_lone_surrogate(s) and 1 <= u16len(s) <= MAX_ID_UNITS", "return isinstance(s, str) and 1 <= u16len(s) <= MAX_ID_UNITS", "P1-C04 (no rule)"),
    ("loc-no-L5-cancel-check", "local_matcher.py", "    if canceled():  # L5\n        fail(\"PRECONDITION_FAILED\")\n", "", "L5 (spec says untestable)"),
    ("loc-final-L7-removed", "local_matcher.py", "    if canceled():  # L7\n        fail(\"PRECONDITION_FAILED\")\n", "", "L7"),
    ("loc-projection-type-checked-at-C2", "local_matcher.py", "    e = r[\"evidenceCids\"]\n    if len(e) != len(r[\"envelopes\"])", "    if r[\"projection\"] is not None and not is_obj(r[\"projection\"]):\n        return None\n    e = r[\"evidenceCids\"]\n    if len(e) != len(r[\"envelopes\"])", "P1-L02 (C2 vs C5 for non-object projection)"),
    ("loc-dup-check-after-skips", "local_matcher.py", "        if key in seen:  # C4\n            fail(\"CONFLICT_REVISION\")\n        seen.add(key)\n", "", "CRP-LOC-032 (moved: removed here, re-added after skip below)"),
    ("loc-expiry-lt-not-le", "local_matcher.py", "timestamp_ms(p[\"expiresAt\"]) <= now", "timestamp_ms(p[\"expiresAt\"]) < now", "CRP-LOC-026"),
    ("loc-no-nfc-haystack", "local_matcher.py", "lower(nfc(p[\"title\"] + \" \" + p[\"description\"] + \" \" + \" \".join(p[\"tags\"])))", "lower(p[\"title\"] + \" \" + p[\"description\"] + \" \" + \" \".join(p[\"tags\"]))", "CRP-LOC-024"),
    ("loc-tags-join-no-space", "local_matcher.py", "\" \".join(p[\"tags\"])", "\"\".join(p[\"tags\"])", "CRP-LOC-055"),
    ("loc-sort-utf16", "local_matcher.py", "key=lambda s: ([ord(ch) for ch in s[\"ownerId\"]], [ord(ch) for ch in s[\"listingId\"]])", "key=lambda s: (s[\"ownerId\"].encode(\"utf-16-be\"), s[\"listingId\"].encode(\"utf-16-be\"))", "CRP-LOC-060"),
    ("loc-query-len-codepoints", "local_matcher.py", "is_str(q) and u16(q) <= 120 and clean(q, 0, 120)", "is_str(q) and clean(q, 0, 120)", "CRP-LOC-013 (UTF-16 bound)"),
    ("loc-L3-query-check-removed", "local_matcher.py", "    if \"query\" in criteria and not (is_str(criteria[\"query\"]) and u16(criteria[\"query\"]) <= 120):\n        fail(\"VALIDATION_FAILED\")\n", "", "L3 duplicate of L4 (indistinguishable by design)"),
    ("loc-lone-surrogate-accepted", "local_matcher.py", "    return isinstance(s, str) and not lone_surrogate(s)", "    return isinstance(s, str)", "CRP-LOC-018 (SHOULD, no vector)"),
    ("loc-signal-any-truthy-cancels", "run_vectors.py", "opts.get(\"signal\") == \"aborted\"", "bool(opts.get(\"signal\"))", "P1-L03 (harness only)"),
]


def run(mut):
    mid, fname, old, new, note = mut
    with tempfile.TemporaryDirectory(dir=os.environ.get("TMPDIR")) as td:
        for f in FILES:
            shutil.copy(os.path.join(HERE, f), td)
        path = os.path.join(td, fname)
        src = open(path, encoding="utf-8").read()
        if old not in src:
            return mid, "PATTERN-NOT-FOUND", note
        src = src.replace(old, new, 1)
        if mid == "loc-dup-check-after-skips":  # re-add duplicate test after skip rules
            src = src.replace("        # C7 filters\n", "        if (r[\"ownerId\"], r[\"listingId\"]) in seen2:\n            fail(\"CONFLICT_REVISION\")\n        seen2.add((r[\"ownerId\"], r[\"listingId\"]))\n        # C7 filters\n", 1)
            src = src.replace("    seen: set = set()\n    out: list = []", "    seen: set = set()\n    seen2: set = set()\n    out: list = []", 1)
        open(path, "w", encoding="utf-8").write(src)
        env = dict(os.environ, CR_VEC_DIR=VEC, PYTHONDONTWRITEBYTECODE="1")
        p = subprocess.run([sys.executable, "-B", os.path.join(td, "run_vectors.py"), "--suite", "all", "--classify", "/nonexistent"],
                           capture_output=True, text=True, env=env, timeout=600)
        out = p.stdout
        fails = [l for l in out.splitlines() if l.startswith("suite ") and "fail-unclassified" in l]
        nf = 0
        for l in fails:
            try:
                nf += int(l.split("fail-unclassified")[1].split()[0])
            except Exception:
                pass
        if p.returncode not in (0, 1):
            return mid, "ERROR rc=%d %s" % (p.returncode, p.stderr[-200:]), note
        return mid, ("KILLED (%d failing cases)" % nf) if nf else "SURVIVED", note


if __name__ == "__main__":
    surv = 0
    for m in MUTANTS:
        mid, res, note = run(m)
        if res == "SURVIVED":
            surv += 1
        print("%-44s %-26s %s" % (mid, res, note))
    print("mutants: %d, survived: %d" % (len(MUTANTS), surv))
