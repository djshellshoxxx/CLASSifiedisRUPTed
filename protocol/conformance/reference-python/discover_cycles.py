#!/usr/bin/env python3
"""Clean-room reference implementation of CR-PROTO-0004 (cycle discovery), Python 3, standard library only.

Written from the text of protocol/specifications/CR-PROTO-0004-cycle-matching.md (sections 2 to 11 and 17); no TypeScript
logic was consulted while writing it. It exists to test that the specification is sufficient to reproduce the vectors in
protocol/test-vectors/matching/cycle-discovery.json, and as a readable executable form of the rules. It is not an
optimized or production implementation.

Public API
    discover_cycles(edges, options, clock, strict=False) -> dict   (section 2.3 result)
    canonical_ring(legs) -> list
    cycle_key(legs) -> str
    CycleError(code)   code is one of the `matching` engine codes of protocol/schemas/error-codes.json

`clock` is a zero-argument callable returning milliseconds (CRP-CYC-060). `options` is a dict that includes `now`.
`strict=True` adds the Proposed strictness of CRP-CYC-012/013/014 (closed edges, string-typed cids); the default follows
the TypeScript behaviour on those points (unknown members are carried along and hashed).
"""
import base64
import hashlib
import math

MAX_SAFE = 2 ** 53 - 1
EDGE_KEYS = ('giverId', 'receiverId', 'inventoryItemId', 'listingCid', 'wantCid', 'valueMinor', 'currency', 'distanceBucket', 'wantCreatedAt')
OPTIONAL_EDGE_KEYS = ('receiverOfferingListingCid',)
ABSENT = object()


class CycleError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


def fail(code):
    raise CycleError(code)


# ------------------------------------------------------------------------------------------ primitives
def utf16_len(s):
    return len(s.encode('utf-16-le', 'surrogatepass')) // 2


def u16(s):
    """Sort/compare key giving UTF-16 code unit order (CRP-CYC-050): big-endian UTF-16 bytes compare unit by unit."""
    return s.encode('utf-16-be', 'surrogatepass')


def is_str(v):
    return isinstance(v, str)


def is_id(v):
    return is_str(v) and 1 <= utf16_len(v) <= 512


def as_int(v):
    """JSON number with an integer value -> int, else None (token form irrelevant, CRP-SER-008)."""
    if isinstance(v, bool):
        return None
    if isinstance(v, int):
        return v
    if isinstance(v, float) and math.isfinite(v) and v == math.floor(v):
        return int(v)
    return None


def req_int(v, lo, hi, code):
    i = as_int(v)
    if i is None or abs(i) > MAX_SAFE or i < lo or i > hi:
        fail(code)
    return i


def dflt(v, default):
    return default if v is None else v          # JSON null means "absent" for the four numeric options (CRP-CYC-020)


def is_digits(s, lo, hi):
    return is_str(s) and lo <= len(s) <= hi and all('0' <= c <= '9' for c in s)


def valid_value_minor(s):                         # ^(0|[1-9][0-9]{0,29})$ , whole string
    return is_str(s) and (s == '0' or (is_digits(s, 1, 30) and s[0] != '0'))


def valid_currency(s):                            # ^[A-Z]{3}$ , whole string
    return is_str(s) and len(s) == 3 and all('A' <= c <= 'Z' for c in s)


# ------------------------------------------------------------------------------------------ JCS and digest (section 11)
def _jcs_string(s):
    out = ['"']
    for ch in s:
        o = ord(ch)
        if ch == '"':
            out.append('\\"')
        elif ch == '\\':
            out.append('\\\\')
        elif ch == '\b':
            out.append('\\b')
        elif ch == '\t':
            out.append('\\t')
        elif ch == '\n':
            out.append('\\n')
        elif ch == '\f':
            out.append('\\f')
        elif ch == '\r':
            out.append('\\r')
        elif o < 0x20:
            out.append('\\u%04x' % o)
        else:
            out.append(ch)
    out.append('"')
    return ''.join(out)


def jcs(v):
    if v is None:
        return 'null'
    if v is True:
        return 'true'
    if v is False:
        return 'false'
    if isinstance(v, str):
        return _jcs_string(v)
    i = as_int(v)
    if i is not None:
        return str(i)
    if isinstance(v, list):
        return '[' + ','.join(jcs(x) for x in v) + ']'
    if isinstance(v, dict):
        return '{' + ','.join(_jcs_string(k) + ':' + jcs(v[k]) for k in sorted(v, key=u16)) + '}'
    raise TypeError('not canonicalizable: %r' % (v,))


def digest(text):
    return base64.urlsafe_b64encode(hashlib.sha256(text.encode('utf-8')).digest()).rstrip(b'=').decode('ascii')


# ------------------------------------------------------------------------------------------ edge validation (7.8)
def validate_edge(e, now, strict=False):
    if not isinstance(e, dict):
        fail('MUTINY_INVALID_EDGE_IDENTITY')
    if strict and not set(e) <= set(EDGE_KEYS) | set(OPTIONAL_EDGE_KEYS):
        fail('MUTINY_INVALID_EDGE_IDENTITY')
    if strict and 'receiverOfferingListingCid' in e and not is_id(e['receiverOfferingListingCid']):
        fail('MUTINY_INVALID_EDGE_IDENTITY')
    if not all(is_id(e.get(k)) for k in ('giverId', 'receiverId', 'inventoryItemId', 'listingCid', 'wantCid')) or e['giverId'] == e['receiverId']:
        fail('MUTINY_INVALID_EDGE_IDENTITY')
    if not (valid_value_minor(e.get('valueMinor')) and valid_currency(e.get('currency'))):
        fail('MUTINY_INVALID_EDGE_MONEY')
    req_int(e.get('distanceBucket'), 0, 4, 'MUTINY_INVALID_DISTANCE_BUCKET')
    req_int(e.get('wantCreatedAt'), 0, now, 'MUTINY_INVALID_WANT_TIMESTAMP')


# ------------------------------------------------------------------------------------------ canonical ring (section 9)
def canonical_ring(legs, strict=False):
    n = len(legs) if isinstance(legs, list) else None
    if n is None or n < 2 or n > 8:
        fail('MUTINY_INVALID_RING_LENGTH')
    first = 0
    parties, items = set(), set()
    for i in range(n):
        leg = legs[i]
        validate_edge(leg, MAX_SAFE, strict)
        nxt = legs[(i + 1) % n]
        if not isinstance(nxt, dict):
            fail('MUTINY_INVALID_EDGE_IDENTITY')
        if leg['receiverId'] != nxt.get('giverId') or leg['giverId'] in parties or leg['inventoryItemId'] in items:
            fail('MUTINY_INVALID_ELEMENTARY_RING')
        if 'receiverOfferingListingCid' in leg and leg['receiverOfferingListingCid'] != nxt.get('listingCid'):
            fail('MUTINY_WANT_OFFER_MISMATCH')
        parties.add(leg['giverId'])
        items.add(leg['inventoryItemId'])
        if u16(leg['giverId']) < u16(legs[first]['giverId']):
            first = i
    return [dict(x) for x in legs[first:] + legs[:first]]


def cycle_key(legs, strict=False):
    return digest(jcs(canonical_ring(legs, strict)))


# ------------------------------------------------------------------------------------------ score (section 10.1)
def score(legs, now):
    n = len(legs)
    imbalance = 0
    for i in range(n):
        out = int(legs[i]['valueMinor'])
        inc = int(legs[(i - 1) % n]['valueMinor'])
        mx, diff = max(out, inc), abs(out - inc)
        gap = 0 if mx == 0 else (diff * 1000 + mx - 1) // mx
        imbalance = max(imbalance, gap)
    return {
        'participants': n,
        'imbalancePermille': imbalance,
        'maxDistanceBucket': max(l['distanceBucket'] for l in legs),
        'oldestWantAgeDays': (now - min(l['wantCreatedAt'] for l in legs)) // 86400000,
    }


# ------------------------------------------------------------------------------------------ the search (sections 7, 8, 10, 11)
def discover_cycles(edges_in, options, clock, strict=False):
    if not isinstance(options, dict):
        fail('MUTINY_INVALID_NOW')
    now = req_int(options.get('now'), 0, MAX_SAFE, 'MUTINY_INVALID_NOW')
    lmax = req_int(dflt(options.get('lmax'), 5), 2, 8, 'MUTINY_INVALID_LMAX')
    budget = req_int(dflt(options.get('expansionBudget'), 100000), 1, 100000, 'MUTINY_INVALID_EXPANSION_BUDGET')
    tbud = req_int(dflt(options.get('timeBudgetMs'), 250), 1, 250, 'MUTINY_INVALID_TIME_BUDGET')
    maxsug = req_int(dflt(options.get('maxSuggestions'), 500), 1, 500, 'MUTINY_INVALID_SUGGESTION_LIMIT')
    lp = options.get('localPrincipal', ABSENT)          # JSON null is NOT absent
    if lp is not ABSENT and not is_id(lp):
        fail('MUTINY_INVALID_LOCAL_PRINCIPAL')
    if not isinstance(edges_in, list):
        fail('MUTINY_INVALID_EDGE_IDENTITY')
    if len(edges_in) > 20000:
        fail('MUTINY_GRAPH_TOO_LARGE')
    edges = []
    for e in edges_in:                                   # input order decides which error is reported
        validate_edge(e, now, strict)
        edges.append(dict(e))
    edges.sort(key=lambda e: (u16(e['giverId']), u16(e['receiverId'])))
    node_set = set()
    for e in edges:
        node_set.add(e['giverId'])
        node_set.add(e['receiverId'])
    nodes = sorted(node_set, key=u16)
    if len(nodes) > 2000:
        fail('MUTINY_GRAPH_TOO_LARGE')
    adj = {}
    for i, e in enumerate(edges):
        if i > 0 and edges[i - 1]['giverId'] == e['giverId'] and edges[i - 1]['receiverId'] == e['receiverId']:
            fail('MUTINY_DUPLICATE_DIRECTED_EDGE')
        adj.setdefault(e['giverId'], []).append(e)
    input_hash = digest(jcs({'edges': edges, 'now': now, 'localPrincipal': None if lp is ABSENT else lp,
                             'lmax': lmax, 'expansionBudget': budget, 'timeBudgetMs': tbud, 'maxSuggestions': maxsug}))
    t0 = clock()
    if not (isinstance(t0, (int, float)) and math.isfinite(t0)):
        fail('MUTINY_INVALID_MONOTONIC_CLOCK')

    st = {'expansions': 0, 'found': 0, 'truncated': 'none'}
    cands = []
    key16 = {n: u16(n) for n in nodes}                   # cache of UTF-16 keys

    def stopped():
        if st['truncated'] != 'none':
            return True
        if clock() - t0 >= tbud:
            st['truncated'] = 'time'
            return True
        if st['expansions'] >= budget:
            st['truncated'] = 'expansions'
            return True
        return False

    def visit(node, start, seen, items, path):
        for edge in adj.get(node, ()):                   # ascending receiverId
            if stopped():
                return
            st['expansions'] += 1
            if key16[edge['receiverId']] < key16[start] or edge['inventoryItemId'] in items:          # rule a
                continue
            if path and edge['currency'] != path[0]['currency']:                                       # rule b
                continue
            if edge['receiverId'] == start:                                                            # rule c
                if not path:
                    continue
                ring = path + [edge]
                st['found'] += 1
                n = len(ring)
                if any('receiverOfferingListingCid' in ring[i] and ring[i]['receiverOfferingListingCid'] != ring[(i + 1) % n]['listingCid'] for i in range(n)):
                    continue
                if lp is not ABSENT and lp not in seen:
                    continue
                cands.append({'legs': ring, 'score': score(ring, now), 'orderKey': jcs(ring)})
                if len(cands) >= 500:
                    st['truncated'] = 'results'
                    return
            elif len(path) + 1 < lmax and edge['receiverId'] not in seen:                              # rule d
                seen.add(edge['receiverId'])
                items.add(edge['inventoryItemId'])
                path.append(edge)
                visit(edge['receiverId'], start, seen, items, path)
                path.pop()
                items.discard(edge['inventoryItemId'])
                seen.discard(edge['receiverId'])

    for start in nodes:
        if stopped():
            break
        visit(start, start, {start}, set(), [])
    end = clock()
    diff = end - t0
    duration = None if diff != diff else max(0, diff)    # NaN is not representable in JSON (CRP-CYC-063)

    for c in cands:
        c['cycleKey'] = digest(c['orderKey'])
    cands.sort(key=lambda c: (-c['score']['participants'], (c['score']['imbalancePermille'] + 9) // 10,
                              c['score']['maxDistanceBucket'], -c['score']['oldestWantAgeDays'], c['cycleKey']))
    selected, used_parties, used_items = [], set(), set()
    for c in cands:
        if any(l['giverId'] in used_parties or l['inventoryItemId'] in used_items for l in c['legs']):
            continue
        selected.append({'cycleKey': c['cycleKey'], 'legs': c['legs'], 'score': c['score']})
        for l in c['legs']:
            used_parties.add(l['giverId'])
            used_items.add(l['inventoryItemId'])
        if len(selected) == maxsug:
            break
    return {'suggestions': selected, 'inputHash': input_hash,
            'stats': {'nodes': len(nodes), 'edges': len(edges), 'expansions': st['expansions'], 'durationMs': duration,
                      'cyclesFound': st['found'], 'truncated': st['truncated']}}
