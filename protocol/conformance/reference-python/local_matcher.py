#!/usr/bin/env python3
"""Clean-room reference implementation of CR-PROTO-0005 sections 2 to 8 (local matcher), Python 3, standard library only.

Written from the text of protocol/specifications/CR-PROTO-0005-local-matching.md (sections 2 to 8 and the pseudocode of
section 14); no TypeScript logic was consulted while writing it. Executable form of the rules, for differential testing against
protocol/test-vectors/blindmatch/local-matcher.json. Not optimized.

    match_local_candidates(criteria, candidates, options, canceled=lambda: False) -> list of suggestions
    raises MatchError(code) with code in VALIDATION_FAILED, PAYLOAD_TOO_LARGE, CONFLICT_REVISION, PRECONDITION_FAILED

`options` is a dict without the cancellation token; `canceled()` reports it (CRP-LOC-034).

Unicode caveat (CRP-LOC-027): Cc/Cf, NFC and lower-casing come from Python's `unicodedata` / `str.lower`, whose Unicode version
(`unicodedata.unidata_version`) can be older than the 17.0 pinned by the specification and the vectors.
"""
import re
import unicodedata

MAX_SAFE = 2 ** 53 - 1


class MatchError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


def fail(code):
    raise MatchError(code)


# ------------------------------------------------------------------------------------------ primitives
def is_str(v):
    return isinstance(v, str)


def is_obj(v):
    return isinstance(v, dict)


def is_list(v):
    return isinstance(v, list)


def is_bool(v):
    return isinstance(v, bool)


def u16(s):
    return len(s.encode('utf-16-le', 'surrogatepass')) // 2


def cp(s):
    return len(s)                                       # Python str length counts code points


def as_int(v):
    if isinstance(v, bool):
        return None
    if isinstance(v, int):
        return v
    if isinstance(v, float) and v == v and v not in (float('inf'), float('-inf')) and v == int(v):
        return int(v)
    return None


def sint(v, lo, hi):
    i = as_int(v)
    return i is not None and abs(i) <= MAX_SAFE and lo <= i <= hi


def in_enum(v, allowed):
    return is_str(v) and v in allowed


def full(rx, s):
    return is_str(s) and re.fullmatch(rx, s) is not None


UUID7 = r'[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
REGION = r'[0123456789bcdefghjkmnpqrstuvwxyz]{4,5}'
CURRENCY = r'[A-Z][A-Z0-9]{2,9}'
AMOUNT = r'0|[1-9][0-9]{0,77}'
KINDS = {'sell', 'wanted', 'giveaway'}
CONDS = {'new', 'like_new', 'good', 'fair', 'poor', 'for_parts'}
CRITERIA_KEYS = {'query', 'categoryId', 'kind', 'condition', 'regionCell', 'price'}
OPTION_KEYS = {'ownerId', 'now', 'blockedOwners', 'signal'}
CANDIDATE_KEYS = {'ownerId', 'listingId', 'remoteRevision', 'cid', 'envelopes', 'projection', 'observedAt', 'conflicted', 'evidenceCids'}
PROJECTION_KEYS = {'listingId', 'ownerId', 'revision', 'kind', 'title', 'description', 'categoryId', 'condition', 'tags', 'locale',
                   'regionCell', 'barterOptIn', 'availability', 'value', 'expiresAt'}
PROJECTION_REQUIRED = PROJECTION_KEYS - {'condition', 'value'}


def clean(s, lo, hi):                                   # CleanText (CRP-LOC-022)
    return (is_str(s) and lo <= cp(s) <= hi and s == unicodedata.normalize('NFC', s)
            and not any(unicodedata.category(c) in ('Cc', 'Cf') for c in s))


_BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
_BASE58_INDEX = {ch: idx for idx, ch in enumerate(_BASE58_ALPHABET)}
_DID_KEY = re.compile(r'did:key:z[1-9A-HJ-NP-Za-km-z]{46,48}')


def _encode_did_key(key_bytes):
    n = int.from_bytes(b'\xed\x01' + key_bytes, 'big')
    chars = []
    while n > 0:
        n, rem = divmod(n, 58)
        chars.append(_BASE58_ALPHABET[rem])
    return 'did:key:z' + ''.join(reversed(chars))


def did(s):                                             # Did (CRP-DID-002 / DIV-06)
    if not is_str(s) or _DID_KEY.fullmatch(s) is None:
        return False
    n = 0
    for ch in s[9:]:
        n = n * 58 + _BASE58_INDEX[ch]
    if n == 0:
        return False
    raw = n.to_bytes((n.bit_length() + 7) // 8, 'big')
    if len(raw) != 34 or raw[0] != 0xED or raw[1] != 0x01:
        return False
    return _encode_did_key(raw[2:]) == s


def cid(s):
    return is_str(s) and 1 <= cp(s) <= 200


# ------------------------------------------------------------------------------------------ timestamps (CRP-LOC-025)
_TS = re.compile(r'([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})\.([0-9]{3})Z')


def _days_from_civil(y, m, d):
    y -= m <= 2
    era = y // 400
    yoe = y - era * 400
    doy = (153 * (m + (-3 if m > 2 else 9)) + 2) // 5 + d - 1
    doe = yoe * 365 + yoe // 4 - yoe // 100 + doy
    return era * 146097 + doe - 719468


def timestamp_ms(s):
    """Milliseconds since the epoch of a valid Timestamp, else None."""
    m = _TS.fullmatch(s) if is_str(s) else None
    if not m:
        return None
    y, mo, d, h, mi, se, ms = (int(x) for x in m.groups())
    leap = (y % 4 == 0 and y % 100 != 0) or y % 400 == 0
    dim = [31, 29 if leap else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    if not (1 <= mo <= 12 and 1 <= d <= dim[mo - 1] and h <= 23 and mi <= 59 and se <= 59):
        return None
    return (((_days_from_civil(y, mo, d) * 24 + h) * 60 + mi) * 60 + se) * 1000 + ms


# ------------------------------------------------------------------------------------------ validators (section 2)
def valid_criteria(c):
    if not is_obj(c) or not set(c) <= CRITERIA_KEYS:
        return None
    q = c.get('query', '')
    if not (clean(q, 0, 120) and u16(q) <= 120):
        return None
    if 'categoryId' in c and not full(UUID7, c['categoryId']):
        return None
    if 'kind' in c and not in_enum(c['kind'], KINDS):
        return None
    if 'condition' in c and not in_enum(c['condition'], CONDS):
        return None
    if 'regionCell' in c and not full(REGION, c['regionCell']):
        return None
    if 'price' in c:
        p = c['price']
        if not is_obj(p) or not set(p) <= {'currency', 'min', 'max'} or 'currency' not in p or not full(CURRENCY, p['currency']):
            return None
        for k in ('min', 'max'):
            if k in p and not full(AMOUNT, p[k]):
                return None
        if 'min' in p and 'max' in p and int(p['min']) > int(p['max']):
            return None
    return dict(c, query=q)


def valid_options(o):
    if not is_obj(o) or not set(o) <= OPTION_KEYS:
        return None
    if 'ownerId' not in o or 'now' not in o or not did(o['ownerId']) or not sint(o['now'], 0, 8_640_000_000_000_000):
        return None
    if 'blockedOwners' in o:
        b = o['blockedOwners']
        if not (is_list(b) and len(b) <= 2000 and all(did(x) for x in b)):
            return None
    return o


def valid_projection(p):
    if not is_obj(p) or not set(p) <= PROJECTION_KEYS or not PROJECTION_REQUIRED <= set(p):
        return None
    ok = (full(UUID7, p['listingId'])
          and did(p['ownerId'])
          and sint(p['revision'], 1, MAX_SAFE) and in_enum(p['kind'], KINDS)
          and clean(p['title'], 3, 120)
          and is_str(p['description']) and 10 <= cp(p['description']) <= 5000
          and full(UUID7, p['categoryId'])
          and ('condition' not in p or in_enum(p['condition'], CONDS))
          and is_list(p['tags']) and len(p['tags']) <= 10 and all(clean(t, 2, 30) for t in p['tags'])
          and is_str(p['locale']) and 2 <= cp(p['locale']) <= 35
          and full(REGION, p['regionCell'])
          and is_bool(p['barterOptIn']) and in_enum(p['availability'], ('available', 'unavailable'))
          and timestamp_ms(p['expiresAt']) is not None)
    if not ok:
        return None
    if not (p['kind'] == 'wanted' or 'condition' in p) or not (p['kind'] != 'sell' or 'value' in p):
        return None
    if 'value' in p:
        v = p['value']
        if not (is_obj(v) and set(v) == {'amount', 'currency'} and full(AMOUNT, v['amount']) and full(CURRENCY, v['currency'])):
            return None
    return p


def valid_candidate(r):
    if not is_obj(r) or set(r) != CANDIDATE_KEYS:
        return None
    if not (did(r['ownerId']) and full(UUID7, r['listingId']) and sint(r['remoteRevision'], 1, MAX_SAFE) and cid(r['cid'])
            and is_list(r['envelopes']) and 1 <= len(r['envelopes']) <= 2
            and is_list(r['evidenceCids']) and 1 <= len(r['evidenceCids']) <= 2 and all(cid(e) for e in r['evidenceCids'])
            and timestamp_ms(r['observedAt']) is not None and is_bool(r['conflicted'])):
        return None
    e = r['evidenceCids']
    if len(e) != len(r['envelopes']) or e[0] != r['cid']:
        return None
    if r['conflicted'] != (len(e) == 2 and e[0] != e[1]):
        return None
    return r


# ------------------------------------------------------------------------------------------ the matcher (section 4)
def match_local_candidates(criteria, candidates, options, canceled=lambda: False):
    if not is_list(candidates):                                                              # L1
        fail('VALIDATION_FAILED')
    if len(candidates) > 128:                                                                # L2
        fail('PAYLOAD_TOO_LARGE')
    if not is_obj(options) or ('blockedOwners' in options and not (is_list(options['blockedOwners']) and len(options['blockedOwners']) <= 2000)):
        fail('VALIDATION_FAILED')                                                            # L3
    if not is_obj(criteria) or ('query' in criteria and not (is_str(criteria['query']) and u16(criteria['query']) <= 120)) \
            or ('price' in criteria and not is_obj(criteria['price'])):
        fail('VALIDATION_FAILED')
    o = valid_options(options)                                                               # L4
    c = valid_criteria(criteria)
    if o is None or c is None:
        fail('VALIDATION_FAILED')
    if canceled():                                                                           # L5
        fail('PRECONDITION_FAILED')
    blocked, seen, out = set(o.get('blockedOwners', [])), set(), []
    q = c['query'].lower()
    for cand in candidates:                                                                  # L6
        if canceled():
            fail('PRECONDITION_FAILED')
        r = valid_candidate(cand)
        if r is None:
            fail('VALIDATION_FAILED')
        key = (r['ownerId'], r['listingId'])
        if key in seen:
            fail('CONFLICT_REVISION')
        seen.add(key)
        p = None
        if r['projection'] is not None:
            p = valid_projection(r['projection'])
            if p is None or p['ownerId'] != r['ownerId'] or p['listingId'] != r['listingId'] or p['revision'] != r['remoteRevision']:
                fail('VALIDATION_FAILED')
        if (p is None or r['conflicted'] or r['ownerId'] == o['ownerId'] or r['ownerId'] in blocked
                or p['availability'] != 'available' or timestamp_ms(p['expiresAt']) <= o['now']):
            continue
        if 'categoryId' in c and p['categoryId'] != c['categoryId']:
            continue
        if 'kind' in c and p['kind'] != c['kind']:
            continue
        if 'condition' in c and p.get('condition') != c['condition']:
            continue
        if 'regionCell' in c and not p['regionCell'].startswith(c['regionCell']):
            continue
        if 'price' in c:
            v, pr = p.get('value'), c['price']
            if v is None or v['currency'] != pr['currency']:
                continue
            if 'min' in pr and int(v['amount']) < int(pr['min']):
                continue
            if 'max' in pr and int(v['amount']) > int(pr['max']):
                continue
        if q and q not in unicodedata.normalize('NFC', p['title'] + ' ' + p['description'] + ' ' + ' '.join(p['tags'])).lower():
            continue
        out.append({'ownerId': r['ownerId'], 'listingId': r['listingId'], 'revision': r['remoteRevision'], 'cid': r['cid']})
    if canceled():                                                                           # L7
        fail('PRECONDITION_FAILED')
    return sorted(out, key=lambda s: ([ord(ch) for ch in s['ownerId']], [ord(ch) for ch in s['listingId']]))   # L8
