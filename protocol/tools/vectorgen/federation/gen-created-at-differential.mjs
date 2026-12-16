#!/usr/bin/env node
// `createdAt` grammar vectors (CRP-ENV-005, KD-07, OD-08). The TS verifier accepts any string for which
// V8 `Date.parse` is finite. The Rust verifier cannot port V8's legacy date parser, so its COMPAT policy
// implements the ES5 ISO 8601 profile of `Date.parse` (+ lower-case t/z) and its PORTABLE policy the strict
// RFC 3339 profile of CR-PROTO-0003. This file pins all three verdicts per string:
//   v8_finite : the TS oracle (`Number.isFinite(Date.parse(s))`), recorded under TZ=UTC
//   compat    : the Rust COMPAT verdict (ES5 ISO model); `compat && !v8_finite` never occurs (soundness is
//               asserted here); `v8_finite && !compat` are legacy-parser forms (known divergence, KD-07)
//   portable  : the Rust PORTABLE verdict (strict RFC 3339 profile, independent predictor)
//
//   TZ=UTC node protocol/tools/vectorgen/federation/gen-created-at-differential.mjs [--check]
import { assertUtc, emit, isoCompatModel, makeRng, rfc3339Ok, v8Finite } from './lib.mjs';

assertUtc();
const rng = makeRng(8601);
const { pick, int } = rng;
const seen = new Set();
const cases = [];
let legacyOnly = 0;

function add(label, s) {
  if (seen.has(s)) return;
  seen.add(s);
  const v8 = v8Finite(s);
  const compat = isoCompatModel(s);
  const portable = rfc3339Ok(s);
  if (compat && !v8) throw new Error(`model unsound (accepts, V8 rejects): ${JSON.stringify(s)}`);
  if (portable && !compat) throw new Error(`portable not within compat: ${JSON.stringify(s)}`);
  if (v8 && !compat) legacyOnly++;
  cases.push({ id: `${label}-${String(cases.length).padStart(4, '0')}`, created_at: s, v8_finite: v8, compat, portable });
}

// curated boundaries
const curated = [
  '2026-11-04T10:00:00.000Z', '2026-11-04T10:00:00Z', '2026-11-04T10:00:00.5Z', '2026-11-04T10:00:00.1234567Z', '2026-11-04T10:00:00+02:00', '2026-11-04T10:00:00-05:30',
  '2026-11-04T10:00:00+23:59', '2026-11-04T10:00:00+24:00', '2026-11-04T10:00:00+01:60', '2026-11-04T10:00:00-24:00', '2026-11-04T10:00:00+0200', '2026-11-04T10:00:00+02',
  '2026-11-04', '2026-11', '2026', '2026-11-04T10:00Z', '2026-11-04T10:00', '2026-11-04T10:00:00', '2026-11-04T10:00:00.5', '2026-11-04T10',
  '2026-02-30T00:00:00Z', '2026-02-31T00:00:00Z', '2026-04-31T00:00:00Z', '2026-01-00T00:00:00Z', '2026-01-32T00:00:00Z', '2026-00-01T00:00:00Z', '2026-13-01T00:00:00Z',
  '2026-11-04T24:00:00Z', '2026-11-04T24:00:00.000Z', '2026-11-04T24:00:00.000000Z', '2026-11-04T24:00:00.001Z', '2026-11-04T24:00:01Z', '2026-11-04T24:01:00Z', '2026-11-04T24:00Z', '2026-11-04T24:00', '2026-11-04T25:00:00Z',
  '2026-11-04T23:59:59Z', '2026-11-04T23:59:60Z', '2026-11-04T23:60:00Z', '2026-11-04T00:00:00Z',
  '0000-01-01T00:00:00Z', '9999-12-31T23:59:59.999Z', '10000-01-01T00:00:00Z', '0001-01-01T00:00:00Z',
  '+002026-11-04T10:00:00Z', '-000001-01-01T00:00:00Z', '-000000-01-01T00:00:00Z', '+000000-01-01T00:00:00Z', '+275760-09-13T00:00:00.000Z', '+275760-09-13T00:00:00.001Z', '+275760-09-13T00:00:00Z',
  '-271821-04-20T00:00:00.000Z', '-271821-04-19T23:59:59.999Z', '+275760-09-13T00:00:00.000-01:00', '+275760-09-13T00:00:00.000+01:00', '-271821-04-20T00:00:00.000+01:00', '-271821-04-20T00:00:00.000-01:00',
  '+275760-09-14T00:00:00Z', '+275761-01-01T00:00:00Z', '-271822-01-01T00:00:00Z', '+275760-09-12T23:59:59.999Z', '+275760-09-13T00:00:00.000-00:01', '+275760-09-13T00:00:00.000+00:01',
  '2026-11-04t10:00:00z', '2026-11-04T10:00:00z', '2026-11-04t10:00:00Z', '2026-11-04 10:00:00', '2026-11-04 10:00:00Z',
  '2026-11-04T10:00:00.Z', '2026-11-04T10:00:00,5Z', ' 2026-11-04T10:00:00Z', '2026-11-04T10:00:00Z ', '2026-11-04T10:00:00Z\n', '2026-11-04T10:00:00Z\u0000', '2026-11-04T10:00:00 Z',
  '2026-11-04T1:00:00Z', '2026-11-04T10:0:00Z', '20261104T100000Z', '２０２６-11-04T10:00:00Z', '2026-11-04T10:00:00Z​', '２026-11-04',
  'Nov 4 2026', '1', '', ' ', 'x', 'junk', 'null', '0', '-1', 'NaN', 'Infinity', 'undefined', '1793786400000', 'Wed, 04 Nov 2026 10:00:00 GMT', '11/04/2026', '2026/11/04',
  '2026-11-04T10:00:00GMT', '2026-11-04T10:00:00UTC', '2026-11-04Z', '2026-11-04+02:00', '2026Z', '2026-11-', '2026-', '12026', '99999', '+02026-11-04',
];
for (const s of curated) add('curated', s);

const digits = (n, lo = 0, hi = 9) => Array.from({ length: n }, () => String(lo + int(hi - lo + 1))).join('');
const num2 = () => (rng.next() < 0.8 ? String(1 + int(28)).padStart(2, '0') : pick(['00', '01', '09', '10', '11', '12', '13', '19', '23', '24', '25', '28', '29', '30', '31', '32', '45', '59', '60', '61', '99']));
const yearPart = () => pick(['2026', '2026', '2026', '2026', '0000', '9999', '0001', '1970', '1999', '2000', '2038', '+002026', '-000001', '+275760', '-271821', '+000000', '-000000', '12026', '202', '20260', '+02026', '-2026', '+2026', digits(4)]);
const fracPart = () => pick(['', '', '', '.0', '.5', '.000', '.999', '.1234567', '.', '.0000001', ',5', '.00', '.000000']);
const tzPart = () => pick(['', 'Z', 'Z', 'Z', 'Z', 'z', '+00:00', '-00:00', '+02:00', '-05:30', '+23:59', '-23:59', '+24:00', '+01:60', '+0200', '+02', '+2:00', ' Z', 'UTC', 'GMT']);
const alphabet = [' ', '-', ':', 'T', 't', 'Z', 'z', '+', '.', ',', '0', '1', '9', 'a', '/', '\u0000', '\t'];
function randomString() {
  let s = yearPart();
  if (rng.next() < 0.9) {
    s += pick(['-', '-', '-', '-', '-', '-', '-', '/', '.', ' ']) + num2();
    if (rng.next() < 0.85) s += pick(['-', '-', '-', '/']) + num2();
  }
  if (rng.next() < 0.85) {
    s += pick(['T', 'T', 'T', 'T', 'T', 'T', 't', ' ', 'T ']) + num2();
    if (rng.next() < 0.9) s += ':' + num2();
    if (rng.next() < 0.8) s += ':' + num2();
    s += fracPart();
    s += tzPart();
  }
  if (rng.next() < 0.18) {
    const k = 1 + int(2);
    for (let i = 0; i < k; i++) {
      const op = rng.next();
      const p = int(s.length + 1);
      if (op < 0.4) s = s.slice(0, p) + pick(alphabet) + s.slice(p);
      else if (op < 0.7) s = s.slice(0, p) + s.slice(p + 1);
      else s = s.slice(0, p) + pick(alphabet) + s.slice(p + 1);
    }
  }
  return s;
}
for (let i = 0; i < 2600; i++) add('random', randomString());
// full date-time strings with component values around their range edges (portable/compat boundary)
const edge = (valid, over) => (rng.next() < 0.75 ? pick(valid) : pick(over));
function fullString() {
  const y = pick(['2026', '0000', '9999', '1970', '2038', '1999']);
  const mo = edge(['01', '02', '06', '12'], ['00', '13']);
  const d = edge(['01', '15', '28', '29', '30', '31'], ['00', '32']);
  const h = edge(['00', '10', '23'], ['24', '25']);
  const mi = edge(['00', '30', '59'], ['60']);
  const se = edge(['00', '30', '59'], ['60', '61']);
  const f = pick(['', '', '.0', '.123', '.999', '.1234567']);
  const tz = edge(['Z', '+00:00', '-00:00', '+05:30', '-08:00', '+23:59', '-23:59'], ['+24:00', '-24:00', '+01:60', '+00:60', 'z']);
  return `${y}-${mo}-${d}T${h}:${mi}:${se}${f}${tz}`;
}
for (let i = 0; i < 700; i++) add('full', fullString());

const nCompat = cases.filter((c) => c.compat).length;
const nPortable = cases.filter((c) => c.portable).length;
const nV8 = cases.filter((c) => c.v8_finite).length;
console.log(`strings ${cases.length}: v8 finite ${nV8}, compat ${nCompat}, portable ${nPortable}, legacy-only (v8 && !compat) ${legacyOnly}`);
emit('created-at-differential.json', {
  suite: 'created-at-differential',
  version: 1,
  source: {
    generator: 'protocol/tools/vectorgen/federation/gen-created-at-differential.mjs',
    oracle: 'Number.isFinite(Date.parse(s)) under TZ=UTC (the exact test of envelope.ts L304 and L477); not part of the signature rules of CR-PROTO-0003 (CRP-ENV-005, KD-07)',
    compat_model: 'ES5 ISO 8601 profile as V8 parses it: year 4DIGIT or +-6DIGIT, optional -MM[-DD], optional T|t time HH:mm[:ss[.f+]] with optional Z|z|+-HH:mm; MM 01-12, DD 01-31, HH 00-23 (24 only as 24:00[:00[.0*]]), mm/ss 00-59, offset 00-23:00-59, instant within +-8.64e15 ms',
    portable_model: 'RFC 3339 profile: YYYY-MM-DDThh:mm:ss[.f+](Z|+-hh:mm), upper-case T/Z, MM 01-12, DD 01-31, hh 00-23, mm 00-59, ss 00-59, offset 00-23:00-59',
    invariants: ['compat implies v8_finite (asserted)', 'portable implies compat (asserted)'],
    legacy_only: legacyOnly,
  },
  cases,
});
