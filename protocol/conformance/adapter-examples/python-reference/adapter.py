#!/usr/bin/env python3
"""ClassRupted conformance adapter over the clean-room Python references (standard library only).

Protocol: protocol/conformance/ADAPTER-PROTOCOL.md (JSON Lines on stdin/stdout, one response per request).
Scope: CC-6a (cycles.*) and CC-6b (local.match). Every other operation answers ADAPTER_UNSUPPORTED, so
the runner reports those suites as skipped/unsupported instead of failing them.

The references in protocol/conformance/reference-python/ are imported, not modified. The repository root
comes from CLASSRUPTED_ROOT or, by default, from this file's location.

    cr-conformance run --adapter --suite mutiny-cycle-discovery --suite blindmatch-local-matcher \
        -- python3 -B protocol/conformance/adapter-examples/python-reference/adapter.py
"""
import json
import math
import os
import sys
from pathlib import Path

ROOT = Path(os.environ.get('CLASSRUPTED_ROOT') or Path(__file__).resolve().parents[4]).resolve()
sys.path.insert(0, str(ROOT / 'protocol' / 'conformance' / 'reference-python'))
os.environ.setdefault('CLASSRUPTED_ROOT', str(ROOT))
sys.dont_write_bytecode = True

import discover_cycles as dc  # noqa: E402
import local_matcher as lm  # noqa: E402
from vector_harness import make_clock  # noqa: E402

PROTOCOL = 1
OPS = ('meta.hello', 'cycles.discover', 'cycles.canonical_ring', 'cycles.cycle_key', 'local.match')


class BadRequest(Exception):
    pass


def need(obj, key, kind=None):
    if not isinstance(obj, dict) or key not in obj:
        raise BadRequest('missing input member `%s`' % key)
    v = obj[key]
    if kind is not None and not isinstance(v, kind):
        raise BadRequest('input member `%s` has the wrong type' % key)
    return v


def op_hello(_):
    return {'adapter': 'python-reference', 'version': '0.1.0', 'protocol': PROTOCOL, 'ops': list(OPS)}


def op_discover(inp):
    edges = need(inp, 'edges', list)
    options = dict(inp.get('options') or {})
    options['now'] = need(inp, 'now')
    clock = inp.get('clock')
    if not isinstance(clock, dict):
        raise BadRequest('input member `clock` is not an object')
    try:
        clock_fn = make_clock(clock)
    except (KeyError, ValueError) as e:
        raise BadRequest('bad clock descriptor: %s' % e)
    result = dc.discover_cycles(edges, options, clock_fn)
    stats = result.get('stats')
    if isinstance(stats, dict) and isinstance(stats.get('durationMs'), float) and not math.isfinite(stats['durationMs']):
        stats['durationMs'] = None  # JSON has no NaN/Infinity; the runner never compares durationMs (CRP-CYC-031)
    return result


def op_canonical_ring(inp):
    return {'ring': dc.canonical_ring(need(inp, 'legs', list))}


def op_cycle_key(inp):
    return {'key': dc.cycle_key(need(inp, 'legs', list))}


def op_local_match(inp):
    cancelled = bool(inp.get('cancelled', False))
    value = lm.match_local_candidates(need(inp, 'criteria'), need(inp, 'candidates'), need(inp, 'options'), lambda: cancelled)
    return {'value': value}


HANDLERS = {
    'meta.hello': op_hello,
    'cycles.discover': op_discover,
    'cycles.canonical_ring': op_canonical_ring,
    'cycles.cycle_key': op_cycle_key,
    'local.match': op_local_match,
}


def respond(req):
    rid = req.get('id')
    op = req.get('op')
    handler = HANDLERS.get(op)
    if handler is None:
        return {'id': rid, 'ok': False, 'error': {'code': 'ADAPTER_UNSUPPORTED', 'op': op}}
    try:
        return {'id': rid, 'ok': True, 'result': handler(req.get('input'))}
    except (dc.CycleError, lm.MatchError) as e:
        return {'id': rid, 'ok': False, 'error': {'code': e.code}}
    except BadRequest as e:
        return {'id': rid, 'ok': False, 'error': {'code': 'ADAPTER_BAD_REQUEST', 'message': str(e)}}
    except Exception as e:  # a reference crash is an adapter fault, never a protocol verdict
        return {'id': rid, 'ok': False, 'error': {'code': 'ADAPTER_INTERNAL', 'message': '%s: %s' % (type(e).__name__, e)}}


def main():
    out = sys.stdout
    for raw in sys.stdin.buffer:
        line = raw.strip()
        if not line:
            continue
        try:
            req = json.loads(line.decode('utf-8'))
            if not isinstance(req, dict) or 'id' not in req:
                raise ValueError('not a request object')
        except ValueError as e:
            out.write(json.dumps({'id': None, 'ok': False, 'error': {'code': 'ADAPTER_BAD_REQUEST', 'message': str(e)}}) + '\n')
            out.flush()
            continue
        out.write(json.dumps(respond(req), allow_nan=False) + '\n')
        out.flush()


if __name__ == '__main__':
    main()
