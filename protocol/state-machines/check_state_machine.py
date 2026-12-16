#!/usr/bin/env python3
"""Structural checker for the JSON state machines in this directory (stdlib only).

Usage:  python3 check_state_machine.py [FILE.json ...]      (default: every *.json next to this script)

Checks per machine (exit status 1 if any fails):
  S  structure: required members, unique ids, references to declared states / events / guards
  G  guard hygiene: a transition's guards are listed in non-decreasing 'order'; a guard that only holds
     in some states (holdsIn) is never attached to a transition that starts in another state
  E  error codes: every error code named by a guard (onFail) or a rejection exists in
     ../schemas/error-codes.json (any section)
  D  determinism: for every (event, state) at most one transition applies, unless all applicable
     transitions belong to one branch group with pairwise different branches
  T  totality: every (event, state) pair is covered by exactly one transition (or branch group) or by an
     explicit rejection; an unverified rejection is allowed but reported
  R  reachability: every state is reachable from an initial state; every transition's source is reachable;
     every event is used; no state is a dead end unless declared terminal or a sink (all outgoing 'same')
  I  invariants: each machine-checkable invariant holds over the transition table
"""
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
CATALOG = os.path.join(HERE, '..', 'schemas', 'error-codes.json')
REV_EFFECTS = {'set:1', '+1', 'delete', 'none', 'backup'}
CODE_RE = re.compile(r'^[A-Z][A-Z0-9_]+$')


def load_codes():
    with open(CATALOG, encoding='utf-8') as f:
        cat = json.load(f)
    codes = set()
    for key, val in cat.items():
        if isinstance(val, list):
            for e in val:
                if isinstance(e, dict) and 'code' in e:
                    codes.add(e['code'])
    return codes


def events_of(t):
    return t['events'] if 'events' in t else [t['event']]


def check(path, codes):
    errs, notes = [], []
    with open(path, encoding='utf-8') as f:
        m = json.load(f)
    name = m.get('machine', os.path.basename(path))

    def err(msg):
        errs.append(f'{name}: {msg}')

    for k in ('machine', 'version', 'status', 'specRef', 'states', 'events', 'guards', 'transitions', 'rejections', 'invariants'):
        if k not in m:
            err(f'missing member {k}')
    if errs:
        return errs, notes
    states = [s['id'] for s in m['states']]
    if len(set(states)) != len(states):
        err('duplicate state ids')
    initial = [s['id'] for s in m['states'] if s.get('initial')]
    terminal = {s['id'] for s in m['states'] if s.get('terminal')}
    if not initial:
        err('no initial state')
    events = [e['id'] for e in m['events']]
    if len(set(events)) != len(events):
        err('duplicate event ids')
    guards = {}
    for g in m['guards']:
        if g['id'] in guards:
            err(f"duplicate guard {g['id']}")
        guards[g['id']] = g
        hi = g.get('holdsIn', 'any')
        if hi != 'any' and not (isinstance(hi, list) and set(hi) <= set(states)):
            err(f"guard {g['id']} holdsIn names unknown states")
        if not isinstance(g.get('order'), int):
            err(f"guard {g['id']} has no integer order")
        of = g.get('onFail', '')
        if CODE_RE.match(of) and of != 'NOOP' and of not in codes:
            err(f"guard {g['id']} onFail {of} is not in error-codes.json")
    tids = [t['id'] for t in m['transitions']]
    if len(set(tids)) != len(tids):
        err('duplicate transition ids')
    groups = m.get('branchGroups', {})
    cover = {}  # (event, state) -> list of transitions
    for t in m['transitions']:
        evs = events_of(t)
        for e in evs:
            if e not in events:
                err(f"{t['id']}: unknown event {e}")
        for s in t['from']:
            if s not in states:
                err(f"{t['id']}: unknown from-state {s}")
        if t['to'] != 'same' and t['to'] not in states:
            err(f"{t['id']}: unknown to-state {t['to']}")
        if t.get('revisionEffect') not in REV_EFFECTS:
            err(f"{t['id']}: bad revisionEffect {t.get('revisionEffect')}")
        last = -1
        for gid in t['guards']:
            if gid not in guards:
                err(f"{t['id']}: unknown guard {gid}")
                continue
            g = guards[gid]
            if g['order'] < last:
                err(f"{t['id']}: guard {gid} (order {g['order']}) listed after a guard of higher order")
            last = max(last, g['order'])
            hi = g.get('holdsIn', 'any')
            if hi != 'any' and not set(t['from']) <= set(hi):
                err(f"{t['id']}: guard {gid} holds only in {hi} but the transition starts in {t['from']}")
        if 'branchGroup' in t:
            if t['branchGroup'] not in groups or t.get('branch') not in groups[t['branchGroup']]:
                err(f"{t['id']}: unknown branch group/branch")
        for e in evs:
            for s in t['from']:
                cover.setdefault((e, s), []).append(t)
    rej = {}
    for r in m['rejections']:
        key = (r['event'], r['state'])
        if r['event'] not in events or r['state'] not in states:
            err(f'rejection {key} names unknown event/state')
        if key in rej:
            err(f'duplicate rejection {key}')
        rej[key] = r
        code = r.get('code')
        if code is not None and CODE_RE.match(code) and code not in codes:
            err(f'rejection {key} code {code} is not in error-codes.json')
        if code is None and not r.get('unverified'):
            pass  # "not applicable" rejection
    # determinism and totality
    unverified = []
    for e in events:
        for s in states:
            ts = cover.get((e, s), [])
            r = rej.get((e, s))
            if ts and r:
                err(f'({e},{s}) is both a transition and a rejection')
            if not ts and not r:
                err(f'({e},{s}) is not covered (totality)')
            if len(ts) > 1:
                gs = {t.get('branchGroup') for t in ts}
                brs = [t.get('branch') for t in ts]
                if None in gs or len(gs) != 1 or len(set(brs)) != len(brs):
                    err(f"({e},{s}) is ambiguous: {[t['id'] for t in ts]}")
            if r and r.get('unverified'):
                unverified.append((e, s))
    if unverified:
        notes.append(f'{name}: {len(unverified)} unverified (event,state) pairs: {unverified}')
    # reachability
    reach = set(initial)
    changed = True
    while changed:
        changed = False
        for t in m['transitions']:
            if set(t['from']) & reach:
                targets = set(t['from']) & reach if t['to'] == 'same' else {t['to']}
                if not targets <= reach:
                    reach |= targets
                    changed = True
    for s in states:
        if s not in reach:
            err(f'state {s} is unreachable')
    used = set()
    for t in m['transitions']:
        used.update(events_of(t))
        if not set(t['from']) & reach:
            err(f"transition {t['id']} starts only in unreachable states")
    for e in events:
        if e not in used:
            err(f'event {e} is never used by a transition')
    for s in states:
        out = [t for t in m['transitions'] if s in t['from'] and t['to'] not in ('same', s)]
        if not out and s not in terminal:
            err(f'state {s} has no way out and is not declared terminal')
        if s in terminal and out:
            err(f'terminal state {s} has outgoing transitions {[t["id"] for t in out]}')
    # invariants
    nchecked = 0
    for inv in m['invariants']:
        c = inv.get('check', {})
        if c.get('informative'):
            continue
        flt = c.get('forall', {})
        req = c.get('require', {})
        sel = []
        for t in m['transitions']:
            ok = True
            if 'event' in flt and not set(events_of(t)) & set(flt['event']):
                ok = False
            if 'from' in flt and not set(t['from']) & set(flt['from']):
                ok = False
            if 'to' in flt and t['to'] != flt['to']:
                ok = False
            if ok:
                sel.append(t)
        if not sel:
            err(f"invariant {inv['id']} selects no transition (vacuous)")
        for t in sel:
            if 'to' in req and t['to'] != req['to']:
                err(f"invariant {inv['id']} violated by {t['id']}: to={t['to']}")
            if 'toNot' in req and t['to'] == req['toNot']:
                err(f"invariant {inv['id']} violated by {t['id']}")
            if 'event' in req and not set(events_of(t)) <= set(req['event']):
                err(f"invariant {inv['id']} violated by {t['id']}: events {events_of(t)}")
            if 'from' in req and not set(t['from']) <= set(req['from']):
                err(f"invariant {inv['id']} violated by {t['id']}: from {t['from']}")
            if 'guardsInclude' in req and not set(req['guardsInclude']) <= set(t['guards']):
                err(f"invariant {inv['id']} violated by {t['id']}: missing guards")
            if 'guardsExclude' in req and set(req['guardsExclude']) & set(t['guards']):
                err(f"invariant {inv['id']} violated by {t['id']}: has {set(req['guardsExclude']) & set(t['guards'])}")
            if 'revisionEffect' in req and t['revisionEffect'] != req['revisionEffect']:
                err(f"invariant {inv['id']} violated by {t['id']}: revisionEffect {t['revisionEffect']}")
            if req.get('hasReason') and not t.get('reason'):
                err(f"invariant {inv['id']} violated by {t['id']}: no reason")
        nchecked += 1
    notes.append(f'{name}: {len(states)} states, {len(events)} events, {len(m["transitions"])} transitions, '
                 f'{len(m["rejections"])} rejections, {len(guards)} guards, {nchecked} machine-checked invariants, '
                 f'{len(m["invariants"]) - nchecked} informative, {len(reach)} reachable states')
    return errs, notes


def main(argv):
    files = argv[1:] or sorted(os.path.join(HERE, f) for f in os.listdir(HERE) if f.endswith('.json'))
    codes = load_codes()
    bad = 0
    for f in files:
        errs, notes = check(f, codes)
        for n in notes:
            print('note:', n)
        for e in errs:
            print('FAIL:', e)
        bad += len(errs)
        print(('FAIL ' if errs else 'OK   ') + os.path.basename(f))
    return 1 if bad else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
