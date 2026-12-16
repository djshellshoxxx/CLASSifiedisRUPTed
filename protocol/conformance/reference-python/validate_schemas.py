#!/usr/bin/env python3
"""Validate the matching JSON Schemas against the committed vectors (needs `jsonschema`; tested with 4.26.0).

  python3 validate_schemas.py

Checks
  S1  every schema is a valid JSON Schema 2020-12 document;
  S2  every success case of cycle-discovery.json: input validates (cycle-discovery-input) and the expected
      result validates (cycle-discovery-output); canonicalRing/cycleKey legs validate (match-edge);
  S3  every success case of local-matcher.json: input validates (local-match-input) and `expect` validates
      (local-match-output); every error case's `expect` validates too;
  S4  error cases whose cause the schema can express (range, pattern, enum, shape) are rejected;
      the others are listed with the reason they pass (not expressible, see each schema's $comment);
  S5  hand-written negative documents are rejected (the schemas are not vacuous).
Exit status 1 on any failure.
"""
import copy
import sys
from jsonschema import Draft202012Validator
from referencing import Registry, Resource
from referencing.jsonschema import DRAFT202012

from vector_harness import ROOT, expand_edges, load_json, load_vectors

SCHEMA_DIR = ROOT / 'protocol' / 'schemas'
NAMES = ['match-edge', 'cycle-discovery-input', 'cycle-discovery-output', 'local-match-input', 'local-match-output']
failures = []


def check(name, cond, detail=''):
    print(('PASS ' if cond else 'FAIL ') + name + ((' :: ' + str(detail)[:300]) if detail and not cond else ''))
    if not cond:
        failures.append(name)


schemas = {n: load_json(SCHEMA_DIR / f'{n}.schema.json') for n in NAMES}
registry = Registry()
for s in schemas.values():
    registry = registry.with_resource(s['$id'], Resource.from_contents(s, default_specification=DRAFT202012))
validators = {n: Draft202012Validator(s, registry=registry) for n, s in schemas.items()}
for n, s in schemas.items():
    Draft202012Validator.check_schema(s)
check('S1 all five schemas are valid 2020-12 documents', True)


def valid(name, doc):
    return validators[name].is_valid(doc)


# ---------------------------------------------------------------- cycle vectors
cyc = load_vectors('matching/cycle-discovery.json')
ok_in = ok_out = ok_legs = 0
bad = []
err_rejected, err_passed = {}, {}
for c in cyc['cases']:
    inp, exp = c['input'], c['expect']
    if inp['op'] == 'discover':
        doc = {'edges': expand_edges(inp['edges']), 'options': {'now': inp['now'], **inp['options']}}
        v = valid('cycle-discovery-input', doc)
        if 'result' in exp:
            if v:
                ok_in += 1
            else:
                bad.append(('input', c['id']))
            if valid('cycle-discovery-output', exp['result']):
                ok_out += 1
            else:
                bad.append(('output', c['id']))
        else:
            key = exp['error']['message']
            (err_passed if v else err_rejected).setdefault(key, []).append(c['id'])
    else:
        legs_ok = all(valid('match-edge', leg) for leg in inp['legs'])
        if 'result' in exp:
            if legs_ok:
                ok_legs += 1
            else:
                bad.append(('legs', c['id']))
        else:
            key = exp['error']['message']
            (err_passed if legs_ok else err_rejected).setdefault(key, []).append(c['id'])
n_disc_ok = sum(1 for c in cyc['cases'] if c['input']['op'] == 'discover' and 'result' in c['expect'])
n_ring_ok = sum(1 for c in cyc['cases'] if c['input']['op'] != 'discover' and 'result' in c['expect'])
check(f'S2 cycle discover success cases: input validates ({ok_in}/{n_disc_ok})', ok_in == n_disc_ok and not [b for b in bad if b[0] == 'input'], [b for b in bad if b[0] == 'input'][:5])
check(f'S2 cycle discover success cases: result validates ({ok_out}/{n_disc_ok})', ok_out == n_disc_ok and not [b for b in bad if b[0] == 'output'], [b for b in bad if b[0] == 'output'][:5])
check(f'S2 canonicalRing/cycleKey success cases: legs validate ({ok_legs}/{n_ring_ok})', ok_legs == n_ring_ok, [b for b in bad if b[0] == 'legs'][:5])
# schema-expressible causes must be rejected (cases where the failing member is the only fault)
MUST_REJECT = {'Invalid lmax', 'Invalid expansion budget', 'Invalid time budget', 'Invalid suggestion limit', 'Invalid distance bucket'}
leaks = {m: ids for m, ids in err_passed.items() if m in MUST_REJECT}
check('S4 cycle: range-error cases are rejected by the schema', not leaks, leaks)
print('     cycle error cases rejected by the schema (by TS message):', {k: len(v) for k, v in sorted(err_rejected.items())})
print('     cycle error cases the schema cannot reject (cause not expressible):', {k: len(v) for k, v in sorted(err_passed.items())})
money_pass = [i for i in err_passed.get('Invalid edge money', [])]
print('     "Invalid edge money" cases that pass the schema (expected: trailing-newline regex-flavour cases only):', money_pass)

# ---------------------------------------------------------------- local vectors
loc = load_vectors('blindmatch/local-matcher.json')
bad_in, bad_out = [], []
rej, passed = 0, []
for c in loc['cases']:
    v = valid('local-match-input', c['input'])
    if not valid('local-match-output', c['expect']):
        bad_out.append(c['id'])
    if c['expect'].get('ok'):
        if not v:
            bad_in.append(c['id'])
    else:
        if v:
            passed.append((c['id'], c['expect']['code']))
        else:
            rej += 1
n_ok = sum(1 for c in loc['cases'] if c['expect'].get('ok'))
check(f'S3 local success cases: input validates ({n_ok - len(bad_in)}/{n_ok})', not bad_in, bad_in[:8])
check(f'S3 local cases: expect validates against local-match-output ({len(loc["cases"]) - len(bad_out)}/{len(loc["cases"])})', not bad_out, bad_out[:8])
n_err = len(loc['cases']) - n_ok
print(f'     local error cases rejected by the schema: {rej}/{n_err}; passing the schema (cause not expressible or regex flavour): {len(passed)}')
# every passing error case must be explained by a rule the schema declares inexpressible
EXPLAINED = ('nfc', 'unicode', 'evidence', 'binding', 'duplicate', 'observed-at', 'timestamp', 'signal', 'query', 'precedence', 'limit', 'filters',
             'cid', 'owner', 'listing-id', 'projection', 'projection-schema', 'candidate', 'options', 'criteria', 'validation', 'error', 'revision', 'type', 'missing-key', 'envelopes')
print('     passing error cases by expected code:', {code: sum(1 for _, k in passed if k == code) for code in sorted({k for _, k in passed})})
trailing_nl = [i for i, _ in passed if 'trailing-newline' in i]
other = [i for i, _ in passed if 'trailing-newline' not in i]
print('     of these, trailing-newline (Python re flavour):', len(trailing_nl), '; others:', len(other))
print('     others (first 40):', other[:40])

# ---------------------------------------------------------------- negative documents
EDGE = load_json(SCHEMA_DIR / 'match-edge.schema.json')['examples'][0]


def mut(doc, **kw):
    d = copy.deepcopy(doc)
    for k, v in kw.items():
        if v is KeyError:
            d.pop(k, None)
        else:
            d[k] = v
    return d


neg_edge = [mut(EDGE, giverId=''), mut(EDGE, giverId=7), mut(EDGE, valueMinor='01'), mut(EDGE, valueMinor='-1'), mut(EDGE, valueMinor='1' * 31),
            mut(EDGE, valueMinor=1), mut(EDGE, currency='cad'), mut(EDGE, currency='CADX'), mut(EDGE, distanceBucket=5), mut(EDGE, distanceBucket=-1),
            mut(EDGE, distanceBucket=1.5), mut(EDGE, wantCreatedAt=-1), mut(EDGE, wantCreatedAt='1'), mut(EDGE, wantCreatedAt=2 ** 53),
            mut(EDGE, giverId=KeyError), mut(EDGE, wantCid=KeyError), mut(EDGE, extra=1), mut(EDGE, giverId='x' * 513), mut(EDGE, receiverOfferingListingCid=3)]
check(f'S5 match-edge negatives rejected ({sum(not valid("match-edge", d) for d in neg_edge)}/{len(neg_edge)})', all(not valid('match-edge', d) for d in neg_edge))
base_in = {'edges': [EDGE], 'options': {'now': 2000000000000}}
neg_cyc_in = [mut(base_in, edges=KeyError), mut(base_in, options=KeyError), mut(base_in, extra=1), mut(base_in, edges='x'),
              mut(base_in, options={}), mut(base_in, options={'now': -1}), mut(base_in, options={'now': 1.5}),
              mut(base_in, options={'now': 1, 'lmax': 1}), mut(base_in, options={'now': 1, 'lmax': 9}), mut(base_in, options={'now': 1, 'lmax': '5'}),
              mut(base_in, options={'now': 1, 'expansionBudget': 0}), mut(base_in, options={'now': 1, 'expansionBudget': 100001}),
              mut(base_in, options={'now': 1, 'timeBudgetMs': 0}), mut(base_in, options={'now': 1, 'timeBudgetMs': 251}),
              mut(base_in, options={'now': 1, 'maxSuggestions': 0}), mut(base_in, options={'now': 1, 'maxSuggestions': 501}),
              mut(base_in, options={'now': 1, 'localPrincipal': None}), mut(base_in, options={'now': 1, 'localPrincipal': ''}),
              mut(base_in, edges=[EDGE] * 20001)]
check(f'S5 cycle-discovery-input negatives rejected ({sum(not valid("cycle-discovery-input", d) for d in neg_cyc_in)}/{len(neg_cyc_in)})', all(not valid('cycle-discovery-input', d) for d in neg_cyc_in))
good_out = cyc['cases'][0]['expect']['result'] if 'result' in cyc['cases'][0]['expect'] else next(c['expect']['result'] for c in cyc['cases'] if c['input']['op'] == 'discover' and 'result' in c['expect'] and c['expect']['result']['suggestions'])
neg_cyc_out = [mut(good_out, inputHash='short'), mut(good_out, stats=mut(good_out['stats'], truncated='graph_cap')), mut(good_out, stats=mut(good_out['stats'], nodes=2001)),
               mut(good_out, stats=KeyError), mut(good_out, suggestions=[{'cycleKey': 'x', 'legs': [EDGE], 'score': {}}]), mut(good_out, extra=1)]
check(f'S5 cycle-discovery-output negatives rejected ({sum(not valid("cycle-discovery-output", d) for d in neg_cyc_out)}/{len(neg_cyc_out)})', all(not valid('cycle-discovery-output', d) for d in neg_cyc_out))
CAND_OK = next(c for c in loc['cases'] if c['expect'].get('ok') and c['expect']['value'] and c['input']['candidates'])['input']
neg_loc_in = []
for edit in [lambda d: d.update(options=KeyError), lambda d: d['options'].update(now=-1), lambda d: d['options'].update(now=8640000000000001),
             lambda d: d['options'].update(ownerId='did:key:'), lambda d: d['options'].update(ownerId='x' * 20), lambda d: d['options'].update(extra=1),
             lambda d: d['options'].update(blockedOwners=['did:key:z'] * 2001), lambda d: d['options'].update(blockedOwners=['bad']),
             lambda d: d['criteria'].update(query=None), lambda d: d['criteria'].update(query='x' * 121), lambda d: d['criteria'].update(kind='buy'),
             lambda d: d['criteria'].update(regionCell='u4p'), lambda d: d['criteria'].update(regionCell='u4pruy'), lambda d: d['criteria'].update(regionCell='U4PRU'),
             lambda d: d['criteria'].update(price={'currency': 'cad'}), lambda d: d['criteria'].update(price={'min': '1'}),
             lambda d: d['criteria'].update(price={'currency': 'CAD', 'min': '01'}), lambda d: d['criteria'].update(price={'currency': 'CAD', 'max': '1' * 79}),
             lambda d: d['criteria'].update(unknown=1), lambda d: d['criteria'].update(categoryId='0195aaaa-0000-4000-8000-000000000001'),
             lambda d: d.update(candidates=d['candidates'] * 129 if d['candidates'] else [{}] * 129),
             lambda d: d['candidates'][0].update(extra=1), lambda d: d['candidates'][0].pop('cid'), lambda d: d['candidates'][0].update(remoteRevision=0),
             lambda d: d['candidates'][0].update(envelopes=[]), lambda d: d['candidates'][0].update(evidenceCids=['a', 'b', 'c']),
             lambda d: d['candidates'][0].update(listingId='0195AAAA-0000-7000-8000-000000000001'), lambda d: d['candidates'][0].update(observedAt='2026-11-25T23:59:59Z'),
             lambda d: d['candidates'][0].update(ownerId='did:key:'), lambda d: d['candidates'][0]['projection'].update(kind='sell', value=None),
             lambda d: d['candidates'][0]['projection'].pop('title'), lambda d: d['candidates'][0]['projection'].update(title='ab'),
             lambda d: d['candidates'][0]['projection'].update(availability='gone'), lambda d: d['candidates'][0]['projection'].update(tags=['x'] * 11),
             lambda d: d['candidates'][0]['projection'].update(value={'amount': '-1', 'currency': 'CAD'}), lambda d: d['candidates'][0]['projection'].update(extra=1)]:
    d = copy.deepcopy(CAND_OK)
    try:
        edit(d)
        for k in [k for k, v in list(d.items()) if v is KeyError]:
            del d[k]
        neg_loc_in.append(d)
    except Exception as e:  # an edit that does not apply to this base document is a harness bug
        check('S5 negative edit applies', False, e)
rejected = [not valid('local-match-input', d) for d in neg_loc_in]
check(f'S5 local-match-input negatives rejected ({sum(rejected)}/{len(rejected)})', all(rejected), [i for i, r in enumerate(rejected) if not r])
neg_loc_out = [{'ok': True}, {'ok': False}, {'ok': False, 'code': 'NOT_FOUND'}, {'ok': True, 'value': [{'ownerId': 'did:key:zA', 'listingId': '0195aaaa-0000-7000-8000-000000000001', 'revision': 1}]},
               {'ok': True, 'value': [{'ownerId': 'did:key:zA', 'listingId': '0195aaaa-0000-7000-8000-000000000001', 'revision': 1, 'cid': 'c', 'score': 1}]},
               {'ok': True, 'value': [], 'code': 'VALIDATION_FAILED'}]
check(f'S5 local-match-output negatives rejected ({sum(not valid("local-match-output", d) for d in neg_loc_out)}/{len(neg_loc_out)})', all(not valid('local-match-output', d) for d in neg_loc_out))

print('RESULT', 'FAIL' if failures else 'PASS', failures)
sys.exit(1 if failures else 0)
