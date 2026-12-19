#!/usr/bin/env python3
"""Replay traces of the REAL TypeScript intent store against blindmatch-intent.json (stdlib only).

  python3 check_intent_trace.py [traces/intent-traces.json]

`traces/intent-traces.json` is produced by `node trace_intent.mjs --out traces/intent-traces.json` (819 sequences of 1..3 events,
nine events, constant generated id, valid input, store enabled, clock before expiry). The model is built ONLY from the machine file:
the transition table (`from`, `to`, `revisionEffect`), the `rejections` list and the `onFail` code of the guard G_REV. For every
step the script predicts ok / code / resulting state / resulting revision and compares them with what the store did.
Scope: it does not exercise the disabled store, expiry, capacity, foreign owners, invalid input or restore (see trace_intent.mjs).
Exit status 1 on any difference.
"""
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
machine = json.loads((HERE / 'blindmatch-intent.json').read_text(encoding='utf-8'))
path = Path(sys.argv[1]) if len(sys.argv) > 1 else HERE / 'traces' / 'intent-traces.json'
data = json.loads(path.read_text(encoding='utf-8'))

TRANS = {}
for t in machine['transitions']:
    if t['event'] != 'restore':
        TRANS[t['event']] = t
REJ = {(r['event'], r['state']): r['code'] for r in machine['rejections']}
GUARD = {g['id']: g for g in machine['guards']}
REV_CODE = GUARD['G_REV']['onFail']
EXISTS_CODE = GUARD['G_EXISTS']['onFail']


def predict(state, rev, ev):
    """-> (ok, code, state', revision')"""
    base, stale = (ev[:-6], True) if ev.endswith('_stale') else (ev, False)
    t = TRANS[base]
    if state not in t['from']:
        code = REJ.get((base, state))
        if code is None:
            raise SystemExit(f'model has no rejection for ({base}, {state})')
        return False, code, state, rev
    if base != 'create' and stale and 'G_REV' in t['guards']:
        return False, REV_CODE, state, rev
    eff = t['revisionEffect']
    if eff == 'set:1':
        return True, None, t['to'], 1
    if eff == '+1':
        return True, None, t['to'], rev + 1
    if eff == 'delete':
        return True, None, t['to'], None
    raise SystemExit(f'unexpected revisionEffect {eff}')


# the model's absent-state rejections for stale events: G_EXISTS comes before G_REV, so the same code as the fresh event
assert EXISTS_CODE == 'NOT_FOUND'
bad, steps, seen = [], 0, set()
for tr in data['traces']:
    state, rev = 'absent', None
    for i, s in enumerate(tr['steps']):
        ok, code, state, rev = predict(state, rev, s['event'])
        steps += 1
        seen.add((s['event'].replace('_stale', ''), s['event'].endswith('_stale'), ok, code))
        got = (s['ok'], s['code'], s['state'], s['revision'])
        if got != (ok, code, state, rev):
            bad.append((tr['id'], i, got, (ok, code, state, rev)))
            break
print(f'{len(data["traces"]) - len(bad)}/{len(data["traces"])} traces agree with {machine["machine"]} ({steps} steps checked)')
for b in bad[:10]:
    print('  MISMATCH', b)
print('distinct (event, stale, ok, code) outcomes exercised:', len(seen))
sys.exit(1 if bad else 0)
