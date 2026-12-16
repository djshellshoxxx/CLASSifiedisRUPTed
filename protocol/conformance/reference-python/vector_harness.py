#!/usr/bin/env python3
"""Shared helpers for the conformance scripts in this directory (standard library only).

* expand_edges(spec)   expands the large-graph descriptors of protocol/test-vectors/matching/cycle-discovery.json
                       (rules: header comment of protocol/tools/vectorgen/mutiny/gen-cycle-vectors.mjs).
* make_clock(spec)     builds the scripted monotonic clocks of the same file.
* error_table()        maps catalogue codes to (TS class, TS message) from protocol/schemas/error-codes.json.
* load_vectors(name)   loads a vector file.

This module knows nothing about the specifications' algorithms; it only reproduces the vector file conventions.
"""
import json
import math
import os
from pathlib import Path

# CLASSRUPTED_ROOT overrides the repository root; mutation_check.py uses it to run copies of the scripts against the real vectors.
ROOT = Path(os.environ['CLASSRUPTED_ROOT']).resolve() if os.environ.get('CLASSRUPTED_ROOT') else Path(__file__).resolve().parents[3]
VEC = ROOT / 'protocol' / 'test-vectors'


def load_json(path):
    with open(path, encoding='utf-8') as f:
        return json.load(f)


def load_vectors(rel):
    return load_json(VEC / rel)


def _fill(template, g, r):
    return {k: (v.replace('{g}', g).replace('{r}', r) if isinstance(v, str) else v) for k, v in template.items()}


def expand_edges(spec):
    """Array of edges or a descriptor {topology, template, extra?} -> list of edge dicts."""
    if isinstance(spec, list):
        return spec
    t, tpl = spec['topology'], spec['template']
    out = []
    kind = t['kind']
    if kind == 'disjoint-pairs':
        out = [_fill(tpl, f'g{i}', f'r{i}') for i in range(t['count'])]
    elif kind == 'circulant':
        n = t['nodes']
        for i in range(n):
            for k in range(1, t['offsets'] + 1):
                out.append(_fill(tpl, 'c%04d' % i, 'c%04d' % ((i + k) % n)))
    elif kind == 'lcg':
        s = t['seed']
        nodes = t['nodes']
        seen = {}                      # insertion-ordered; first insertion position wins, value is overwritten
        while len(seen) < t['edges']:
            s = (s * 1664525 + 1013904223) & 0xFFFFFFFF
            frm = math.floor(s / 4294967296 * nodes)
            s = (s * 1664525 + 1013904223) & 0xFFFFFFFF
            to = math.floor(s / 4294967296 * nodes)
            if frm == to:
                continue
            g, r = 'p%04d' % frm, 'p%04d' % to
            seen[f'{g}/{r}'] = _fill(tpl, g, r)
        out = list(seen.values())
    else:
        raise ValueError('unknown topology ' + kind)
    return out + list(spec.get('extra', []))


def make_clock(spec):
    """Scripted clock: returns a zero-argument callable giving a float on every call."""
    kind = spec['kind']
    if kind == 'zero':
        return lambda: 0
    if kind == 'tick':
        state = {'t': 0}

        def tick():
            v = state['t']
            state['t'] += spec['step']
            return v
        return tick
    if kind == 'list':
        values, state = spec['values'], {'i': 0}

        def lst():
            v = values[min(state['i'], len(values) - 1)]
            state['i'] += 1
            return v
        return lst
    if kind == 'nan':
        return lambda: math.nan
    if kind == 'infinity':
        return lambda: math.inf
    raise ValueError('unknown clock ' + kind)


def error_table():
    """code -> (tsKind, tsMessage) for the engine entries of the `matching` catalogue section."""
    cat = load_json(ROOT / 'protocol' / 'schemas' / 'error-codes.json')
    return {e['code']: (e['tsKind'], e['tsMessage']) for e in cat['matching'] if e.get('stage') == 'engine' and e.get('tsMessage')}
