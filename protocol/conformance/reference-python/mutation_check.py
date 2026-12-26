#!/usr/bin/env python3
"""Mutation check of the clean-room references (standard library only).

For every mutant: copy this directory to a temporary directory, apply one textual change to discover_cycles.py or
local_matcher.py there, run `run_vectors.py` in the copy against the real vectors (CLASSRUPTED_ROOT points at the repository)
and report whether the suites notice (non-zero exit). The files in this directory are never modified.

  python3 mutation_check.py          # prints one line per mutant and a summary; exit 0 only if the baseline passes and every
                                     # mutant that is not listed in SURVIVORS is killed
A mutant that survives means the committed vectors and supplement do not distinguish the changed rule; SURVIVORS lists the
known ones with the reason.
"""
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]

DC, LM = 'discover_cycles.py', 'local_matcher.py'
# (name, file, old text (must occur exactly once), new text); old and new may be tuples of equal length for a mutant that changes several places
MUTANTS = [
    ('cyc-rank-imbalance-no-ceil', DC, "(c['score']['imbalancePermille'] + 9) // 10", "c['score']['imbalancePermille'] // 10"),
    ('cyc-order-codepoint-not-utf16', DC, "return s.encode('utf-16-be', 'surrogatepass')", "return s.encode('utf-8', 'surrogatepass')"),
    ('cyc-expansions-checked-before-time', DC, "        if clock() - t0 >= tbud:\n            st['truncated'] = 'time'\n            return True\n        if st['expansions'] >= budget:\n            st['truncated'] = 'expansions'\n            return True\n",
     "        if st['expansions'] >= budget:\n            st['truncated'] = 'expansions'\n            return True\n        if clock() - t0 >= tbud:\n            st['truncated'] = 'time'\n            return True\n"),
    ('cyc-cap-501', DC, "if len(cands) >= 500:", "if len(cands) >= 501:"),
    ('cyc-found-counted-after-filters', DC, "                st['found'] += 1\n                n = len(ring)\n", "                n = len(ring)\n"),
    ('cyc-null-local-principal-is-absent', DC, "lp = options.get('localPrincipal', ABSENT)", "lp = options.get('localPrincipal') if options.get('localPrincipal') is not None else ABSENT"),
    ('cyc-no-currency-rule', DC, "if path and edge['currency'] != path[0]['currency']:", "if False:"),
    ('cyc-rule-a-no-item-reuse-check', DC, " or edge['inventoryItemId'] in items:          # rule a", ":          # rule a"),
    ('cyc-greedy-ignores-used-items', DC, "if any(l['giverId'] in used_parties or l['inventoryItemId'] in used_items for l in c['legs']):", "if any(l['giverId'] in used_parties for l in c['legs']):"),
    ('cyc-budget-off-by-one', DC, "if st['expansions'] >= budget:", "if st['expansions'] > budget:"),
    ('loc-sort-utf16', LM, "[ord(ch) for ch in s['ownerId']], [ord(ch) for ch in s['listingId']]", "s['ownerId'].encode('utf-16-be', 'surrogatepass'), s['listingId'].encode('utf-16-be', 'surrogatepass')"),
    ('loc-duplicate-checked-after-skips', LM, "        key = (r['ownerId'], r['listingId'])\n        if key in seen:\n            fail('CONFLICT_REVISION')\n        seen.add(key)\n", "        key = (r['ownerId'], r['listingId'])\n"),
    ('loc-expiry-strict-less', LM, "timestamp_ms(p['expiresAt']) <= o['now']", "timestamp_ms(p['expiresAt']) < o['now']"),
    ('loc-no-nfc', LM, "unicodedata.normalize('NFC', p['title'] + ' ' + p['description'] + ' ' + ' '.join(p['tags'])).lower()", "(p['title'] + ' ' + p['description'] + ' ' + ' '.join(p['tags'])).lower()"),
    ('loc-tags-joined-without-trailing-space-semantics', LM, "' '.join(p['tags'])", "''.join(p['tags'])"),
    ('loc-price-max-exclusive', LM, "int(v['amount']) > int(pr['max'])", "int(v['amount']) >= int(pr['max'])"),
    ('loc-price-min-exclusive', LM, "int(v['amount']) < int(pr['min'])", "int(v['amount']) <= int(pr['min'])"),
    ('loc-region-equality-not-prefix', LM, "not p['regionCell'].startswith(c['regionCell'])", "p['regionCell'] != c['regionCell']"),
    ('loc-no-currency-check', LM, "v is None or v['currency'] != pr['currency']", "v is None"),
    ('loc-own-listing-case-insensitive', LM, "r['ownerId'] == o['ownerId']", "r['ownerId'].lower() == o['ownerId'].lower()"),
    ('loc-timestamp-no-hour-check', LM, "h <= 23 and mi <= 59 and se <= 59", "mi <= 59 and se <= 59"),
    ('loc-timestamp-no-day-of-month-check', LM, "1 <= d <= dim[mo - 1]", "1 <= d <= 31"),
    ('loc-query-length-codepoints', LM, ("u16(q) <= 120", "u16(criteria['query']) <= 120"), ("cp(q) <= 120", "cp(criteria['query']) <= 120")),
    ('loc-abort-checked-late', LM, "    if canceled():                                                                           # L5\n        fail('PRECONDITION_FAILED')\n", ""),
]

# name -> reason; these are expected to survive and are reported, not failures
SURVIVORS = {
    'loc-sort-utf16': 'under CRP-DID-002 (DIV-06 closure), every valid ownerId is a canonical 56-character ASCII Ed25519 did:key and every valid listingId is a 36-character ASCII UuidV7, so UTF-16 code-unit order and Unicode code-point order coincide on all valid inputs (CR-PROTO-0005 section 6)',
    'loc-abort-checked-late': 'check L5 (cancellation after option validation, before the first candidate) is not separately observable: the per-candidate check L6 and the final check L7 produce the same result for every committed input (CR-PROTO-0005 section 4)',
}

RESULT = re.compile(r'^(cycles|local|supplement):\s+(\d+)/(\d+)', re.M)


def run(workdir):
    env = dict(os.environ, CLASSRUPTED_ROOT=str(ROOT), PYTHONDONTWRITEBYTECODE='1')
    p = subprocess.run([sys.executable, '-B', 'run_vectors.py'], cwd=workdir, env=env, capture_output=True, text=True, timeout=300)
    scores = {m.group(1): f'{m.group(2)}/{m.group(3)}' for m in RESULT.finditer(p.stdout)}
    return p.returncode, scores, p.stderr.strip().split('\n')[-1] if p.returncode not in (0, 1) else ''


def main():
    results = []
    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp) / 'baseline'
        shutil.copytree(HERE, base, ignore=shutil.ignore_patterns('__pycache__'))
        rc, sc, err = run(base)
        print(f'baseline: exit {rc} {sc}')
        if rc != 0:
            print('baseline fails, no mutation result is meaningful', err)
            return 2
        for i, (name, fn, old, new) in enumerate(MUTANTS):
            d = Path(tmp) / f'm{i}'
            shutil.copytree(HERE, d, ignore=shutil.ignore_patterns('__pycache__'))
            src = (d / fn).read_text(encoding='utf-8')
            for o, n in zip(old if isinstance(old, tuple) else (old,), new if isinstance(new, tuple) else (new,)):
                if src.count(o) != 1:
                    print(f'{name}: SETUP ERROR, old text occurs {src.count(o)} times in {fn}')
                    return 2
                src = src.replace(o, n)
            (d / fn).write_text(src, encoding='utf-8')
            rc, sc, err = run(d)
            killed = rc != 0
            results.append((name, killed))
            print(f'{name}: {"killed" if killed else "SURVIVED"} (exit {rc}) {sc}{" " + err if err else ""}')
    survived = [n for n, k in results if not k]
    unexpected = [n for n in survived if n not in SURVIVORS]
    print(f'mutants {len(results)}, killed {len(results) - len(survived)}, survived {len(survived)}: {survived}')
    for n in survived:
        print(f'  expected survivor {n}: {SURVIVORS.get(n, "NOT EXPECTED")}')
    return 1 if unexpected else 0


if __name__ == '__main__':
    sys.exit(main())
