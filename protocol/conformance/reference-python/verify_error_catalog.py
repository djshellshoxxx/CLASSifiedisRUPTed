#!/usr/bin/env python3
"""Verify the `matching` section of protocol/schemas/error-codes.json (CR-PROTO-0004/0005).

Stdlib only. Run from anywhere: python3 verify_error_catalog.py
Checks (each prints PASS/FAIL, exit status 1 on any FAIL):
  1. structure: required fields, status/category vocabularies, unique codes, parentCode exists.
  2. TS literals: every entry with tsMessage has `new <tsKind>('<tsMessage>')` (or the
     `integer(..., '<name>')` template for `Invalid <name>`) on each cited source line.
  3. module-spec values: `CODE | HTTP | yes/no |` lines of the 02_LocalMutiny module specs agree
     with httpStatus and retryable for every entry that cites such a line.
  4. vectors: every error message in protocol/test-vectors/matching/cycle-discovery.json maps to
     exactly one catalogue entry with the same TS class.
  5. Rust: the match_errors! table of classrupted-matching/src/cycle/error.rs equals the catalogue
     (code, message, class); the Rust protocol_error_code is compared with parentCode and every
     difference is listed (not failed) as a known divergence.
"""
import json, re, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
CAT = json.loads((ROOT / 'protocol/schemas/error-codes.json').read_text(encoding='utf-8'))
M = CAT['matching']
fails = []

def ok(name, cond, detail=''):
    print(('PASS ' if cond else 'FAIL ') + name + ((' :: ' + detail) if detail and not cond else ''))
    if not cond:
        fails.append(name)

# 1. structure -------------------------------------------------------------------------------
req = ['code', 'httpStatus', 'category', 'retryable', 'status', 'specRef', 'description', 'stage']
all_codes = {e['code'] for sec in CAT.values() if isinstance(sec, list) for e in sec if isinstance(e, dict) and 'code' in e}
common = {e['code'] for e in CAT['common']}
ok('entries present', len(M) == 32, f'{len(M)} entries')
ok('required fields', all(all(k in e for k in req) for e in M))
ok('status vocabulary', all(e['status'] in CAT['statusValues'] for e in M))
ok('category vocabulary', all(e['category'] in CAT['categories'] for e in M))
ok('unique codes in matching', len({e['code'] for e in M}) == len(M))
ok('no clash with other sections', not ({e['code'] for e in M} & {e['code'] for k, s in CAT.items() if k != 'matching' and isinstance(s, list) for e in s if isinstance(e, dict) and 'code' in e}))
ok('parentCode in common', all(e.get('parentCode') in common for e in M if e.get('parentCode')))
ok('http status plausible', all(isinstance(e['httpStatus'], int) and 400 <= e['httpStatus'] <= 599 for e in M))
ok('Spec-only entries have no ts literal', all(e.get('tsMessage') is None for e in M if e['status'] == 'Spec-only'))

# 2. TS literals -------------------------------------------------------------------------------
src_cache = {}
def lines_of(path):
    if path not in src_cache:
        src_cache[path] = (ROOT / path).read_text(encoding='utf-8').split('\n')
    return src_cache[path]

bad = []
checked = 0
for e in M:
    msg = e.get('tsMessage')
    if not msg:
        continue
    m = re.match(r'(packages/mutiny/src/[a-z_]+/[a-z_]+\.ts):([0-9,]+)', e['specRef'])
    if not m:
        bad.append((e['code'], 'no source ref'))
        continue
    path, lines = m.group(1), [int(x) for x in m.group(2).split(',')]
    for ln in lines:
        text = lines_of(path)[ln - 1]
        lit = f"new {e['tsKind']}('{msg}')"
        tmpl = None
        if msg.startswith('Invalid '):
            name = msg[len('Invalid '):]
            tmpl = ("`Invalid ${name}`" in text) or (f"'{name}')" in text)
        if lit in text or tmpl:
            checked += 1
        else:
            bad.append((e['code'], f'{path}:{ln} does not contain {lit}'))
ok('TS literals at cited lines', not bad, str(bad))
print(f'     ({checked} line citations checked)')
# helper `integer` template exists and the names used
eng = lines_of('packages/mutiny/src/cycle_matching/index.ts')
ok('integer() helper throws TypeError(`Invalid ${name}`)', any('throw new TypeError(`Invalid ${name}`)' in l for l in eng))

# 3. module-spec values ------------------------------------------------------------------------
spec_re = re.compile(r'"([A-Z_]+) \| (\d{3}) \| (yes|no) \|')
mod_checked = 0
mod_bad = []
for e in M:
    for m in re.finditer(r'(02_LocalMutiny/[A-Za-z0-9_/]+/module\.spec\.yaml):(\d+)', e['specRef'] + ' ' + str(e.get('httpStatusSource', ''))):
        text = lines_of(m.group(1))[int(m.group(2)) - 1]
        sm = spec_re.search(text)
        if not sm:
            mod_bad.append((e['code'], 'no code line at ' + m.group(0)))
            continue
        mod_checked += 1
        if sm.group(1) != e['code'] and sm.group(1) != e.get('relatedSpecCode'):
            mod_bad.append((e['code'], f'line names {sm.group(1)}'))
        elif sm.group(1) == e['code'] and (int(sm.group(2)) != e['httpStatus'] or (sm.group(3) == 'yes') != e['retryable']):
            mod_bad.append((e['code'], f'spec {sm.group(2)}/{sm.group(3)} vs catalogue {e["httpStatus"]}/{e["retryable"]}'))
ok('module-spec status/retryable', not mod_bad, str(mod_bad))
print(f'     ({mod_checked} module-spec lines checked)')
specs = [e for e in M if e['status'] == 'Spec-only']
ok('every Spec-only entry cites a module-spec line', all(re.search(r'module\.spec\.yaml:\d+', e['specRef']) for e in specs))

# 4. vectors -----------------------------------------------------------------------------------
by_msg = {}
for e in M:
    if e.get('tsMessage') and e['stage'] == 'engine':
        by_msg.setdefault((e['tsKind'], e['tsMessage']), []).append(e['code'])
vec = json.loads((ROOT / 'protocol/test-vectors/matching/cycle-discovery.json').read_text(encoding='utf-8'))
seen = {}
for c in vec['cases']:
    err = c['expect'].get('error')
    if err:
        seen.setdefault((err['type'], err['message']), 0)
        seen[(err['type'], err['message'])] += 1
unmapped = [k for k in seen if k not in by_msg]
ok('every vector error maps to one catalogue entry', not unmapped and all(len(by_msg[k]) == 1 for k in seen), str(unmapped))
print(f'     ({len(seen)} distinct error messages, {sum(seen.values())} error cases)')
print('     not exercised by any vector: ' + ', '.join(sorted(c for k, v in by_msg.items() if k not in seen for c in v)))

# 5. Rust table --------------------------------------------------------------------------------
rs = (ROOT / 'sdk/rust/crates/classrupted-matching/src/cycle/error.rs').read_text(encoding='utf-8')
rows = re.findall(r'(\w+) => \("([A-Z_]+)", "([^"]*)", (TypeError|RangeError), (\w+)\)', rs)
camel = lambda s: re.sub(r'(?<!^)(?=[A-Z])', '_', s).upper()
rust_diffs = []
cat_by_code = {e['code']: e for e in M}
rust_bad = []
for var, code, msg, kind, common_variant in rows:
    e = cat_by_code.get(code)
    if e is None:
        rust_bad.append((code, 'missing in catalogue'))
        continue
    if code != 'MUTINY_INTERNAL' and (e['tsMessage'], e['tsKind']) != (msg, kind):
        rust_bad.append((code, f'catalogue {e["tsKind"]}:{e["tsMessage"]} vs rust {kind}:{msg}'))
    expected_common = e.get('rustCommonCode', e.get('parentCode'))
    if camel(common_variant) != expected_common:
        rust_diffs.append(f'{code}: rust {camel(common_variant)} vs catalogue parentCode {e.get("parentCode")} rustCommonCode {e.get("rustCommonCode")}')
engine_codes = {e['code'] for e in M if e['stage'] == 'engine'}
ok('rust table rows found', len(rows) == 17, f'{len(rows)} rows')
ok('rust table equals catalogue engine entries', not rust_bad and {r[1] for r in rows} == engine_codes, str(rust_bad))
ok('rust common-code mapping consistent with catalogue (parentCode / rustCommonCode)', not rust_diffs, str(rust_diffs))
for e in M:
    if e.get('rustCommonCode') and e.get('rustCommonCode') != e.get('parentCode'):
        print(f'     divergence: {e["code"]} httpStatus {e["httpStatus"]} (module spec) vs rust {e["rustCommonCode"]} -> OD-18')

print('RESULT', 'FAIL' if fails else 'PASS', fails)
sys.exit(1 if fails else 0)
