#!/usr/bin/env node
// Differential vector generator for the Mutiny cycle engine (packages/mutiny/src/cycle_matching/index.ts).
//
// It calls the repository's TypeScript engine directly (the oracle for existing behaviour) and records
// its verdicts as language-neutral vectors. Output is byte-reproducible: every input is derived from
// fixed constants and one seeded LCG, the engine clock is injected, and nothing time- or host-dependent
// is written to the file.
//
//   node protocol/tools/vectorgen/mutiny/gen-cycle-vectors.mjs                 # JSON to stdout
//   node protocol/tools/vectorgen/mutiny/gen-cycle-vectors.mjs --out FILE      # write FILE
//   node protocol/tools/vectorgen/mutiny/gen-cycle-vectors.mjs --check FILE    # exit 1 unless FILE is identical
//
// Prerequisites: Node >= 22.18 (native TypeScript type stripping), a git checkout, and workspace
// dependencies installed via `corepack pnpm install --frozen-lockfile` (`cycle_matching/index.ts`
// imports `z` via `@classrup/kernel`).
import { register } from 'node:module';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../../..');
register(new URL('./resolve.mjs', import.meta.url));
const engine = await import(pathToFileURL(path.join(repoRoot, 'packages/mutiny/src/cycle_matching/index.ts')).href);
const { discoverCycles, cycleKey, canonicalRing } = engine;

const NOW = 2_000_000_000_000;
const DAY = 86_400_000;
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

// ---------------------------------------------------------------------------------------------
// deterministic randomness (same LCG as packages/mutiny/benchmark.ts and the oracle tests)
let seed = 42;
const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
const ri = (n) => Math.floor(rnd() * n);

// ---------------------------------------------------------------------------------------------
// fixtures
const edge = (g, r, o = {}) => ({ giverId: g, receiverId: r, inventoryItemId: `item:${g}`, listingCid: `listing:${g}`, wantCid: `want:${r}`, valueMinor: '100', currency: 'CAD', distanceBucket: 0, wantCreatedAt: NOW - DAY, ...o });
const ring = (...n) => n.map((x, i) => edge(x, n[(i + 1) % n.length]));
const pad2 = (i) => String(i).padStart(2, '0');
const pad4 = (i) => String(i).padStart(4, '0');

// Large graphs are described, not inlined. Every implementation expands them identically:
//   topology disjoint-pairs {count}: i in 0..count -> (g<i>, r<i>)
//   topology circulant {nodes, offsets}: i in 0..nodes, k in 1..=offsets -> (c<pad4 i>, c<pad4 (i+k)%nodes>)
//   topology lcg {seed, nodes, edges}: benchmark.ts graph; Map keyed "g/r", first insertion wins, insertion order
// `template` string values have {g} and {r} replaced by the giver / receiver ids. Optional `extra` edges
// (literal objects) are appended after the generated ones.
const BENCH_TEMPLATE = { giverId: '{g}', receiverId: '{r}', inventoryItemId: 'item-{g}', listingCid: 'listing-{g}', wantCid: 'want-{r}', valueMinor: '100', currency: 'CAD', distanceBucket: 0, wantCreatedAt: 0 };
const PAIR_TEMPLATE = { giverId: '{g}', receiverId: '{r}', inventoryItemId: 'item:{g}', listingCid: 'listing:{g}', wantCid: 'want:{r}', valueMinor: '100', currency: 'CAD', distanceBucket: 0, wantCreatedAt: NOW - DAY };
function expand(spec) {
  if (Array.isArray(spec)) return spec;
  const fill = (g, r) => Object.fromEntries(Object.entries(spec.template).map(([k, v]) => [k, typeof v === 'string' ? v.replaceAll('{g}', g).replaceAll('{r}', r) : v]));
  const t = spec.topology;
  const out = [];
  if (t.kind === 'disjoint-pairs') { for (let i = 0; i < t.count; i++) out.push(fill(`g${i}`, `r${i}`)); return [...out, ...(spec.extra ?? [])]; }
  if (t.kind === 'circulant') { for (let i = 0; i < t.nodes; i++) for (let k = 1; k <= t.offsets; k++) out.push(fill(`c${pad4(i)}`, `c${pad4((i + k) % t.nodes)}`)); return [...out, ...(spec.extra ?? [])]; }
  if (t.kind === 'lcg') {
    let s = t.seed; const random = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
    const m = new Map();
    while (m.size < t.edges) {
      const from = Math.floor(random() * t.nodes), to = Math.floor(random() * t.nodes);
      if (from === to) continue;
      const g = `p${pad4(from)}`, r = `p${pad4(to)}`;
      m.set(`${g}/${r}`, fill(g, r));
    }
    return [...m.values(), ...(spec.extra ?? [])];
  }
  throw new Error(`unknown topology ${t.kind}`);
}

function makeClock(c) {
  switch (c.kind) {
    case 'zero': return () => 0;
    case 'tick': { let t = 0; return () => (t += c.step) - c.step; }
    case 'list': { let i = 0; return () => c.values[Math.min(i++, c.values.length - 1)]; }
    case 'nan': return () => NaN;
    case 'infinity': return () => Infinity;
    default: throw new Error(`unknown clock ${c.kind}`);
  }
}
const failure = (e) => ({ error: { type: e.constructor.name, message: e.message } });

const cases = [];
const ids = new Set();
function push(id, covers, input, expect) {
  if (ids.has(id)) throw new Error(`duplicate case id ${id}`);
  ids.add(id);
  cases.push({ id, covers, input, expect });
}
// discover: `edges` is an array or a generator description; `options` holds the engine options except `now`.
async function discover(id, covers, edges, options = {}, clock = { kind: 'zero' }, now = NOW) {
  const input = { op: 'discover', now, edges, options, clock };
  try {
    const r = await discoverCycles(expand(edges), { now, ...options, monotonicNow: makeClock(clock) });
    push(id, covers, input, { result: { suggestions: r.suggestions, inputHash: r.inputHash, stats: r.stats } });
  } catch (e) { push(id, covers, input, failure(e)); }
}
async function ringOp(op, id, covers, legs) {
  const input = { op, legs };
  try {
    if (op === 'cycleKey') push(id, covers, input, { result: { key: await cycleKey(legs) } });
    else push(id, covers, input, { result: { ring: canonicalRing(legs) } });
  } catch (e) { push(id, covers, input, failure(e)); }
}

// ---- 1. simple rings ------------------------------------------------------------------------
for (const n of [2, 3, 4, 5, 6, 7, 8, 9]) {
  const r = ring(...Array.from({ length: n }, (_, i) => `party-${i}`));
  await discover(`ring${n}-lmax8`, ['ring', `size-${n}`, 'lmax'], r, { lmax: 8 });
  await discover(`ring${n}-default`, ['ring', `size-${n}`, 'default-lmax'], r);
}
await discover('ring6-lmax5', ['ring', 'lmax'], ring(...Array.from({ length: 6 }, (_, i) => `party-${i}`)), { lmax: 5 });
await discover('ring2-lmax2', ['ring', 'lmax-min'], ring('a', 'b'), { lmax: 2 });
await discover('ring3-lmax2', ['ring', 'lmax-min'], ring('a', 'b', 'c'), { lmax: 2 });
await discover('empty', ['empty'], []);
await discover('empty-localPrincipal', ['empty', 'local-principal'], [], { localPrincipal: 'x' });
await discover('single-edge', ['no-cycle'], [edge('a', 'b')]);
await discover('chain-no-cycle', ['no-cycle'], [edge('a', 'b'), edge('b', 'c'), edge('c', 'd')]);
await discover('receiver-only-node', ['nodes'], [edge('a', 'b'), edge('b', 'a'), edge('b', 'z')]);
await discover('greedy-longer-first', ['greedy', 'ranking:participants'], [...ring('a', 'b', 'c', 'd'), edge('b', 'a')]);
await discover('greedy-shared-party', ['greedy', 'disjoint:party'], [...ring('a', 'b'), ...ring('a', 'c')]);
await discover('greedy-shared-item', ['greedy', 'disjoint:item'], [edge('a', 'b'), edge('b', 'a'), edge('c', 'd', { inventoryItemId: 'item:a' }), edge('d', 'c')]);
await discover('two-disjoint-rings', ['greedy', 'multiple'], [...ring('a', 'b'), ...ring('c', 'd', 'e')]);

// ---- 2. exhaustive small graphs --------------------------------------------------------------
{
  const all = ['a', 'b', 'c'].flatMap((a) => ['a', 'b', 'c'].filter((b) => b !== a).map((b) => edge(a, b)));
  for (let m = 0; m < 64; m++) await discover(`v3-mask${m}`, ['exhaustive', 'v3'], all.filter((_, i) => m & (1 << i)), { lmax: 3 });
}
{
  const all = ['a', 'b', 'c', 'd'].flatMap((a) => ['a', 'b', 'c', 'd'].filter((b) => b !== a).map((b) => edge(a, b)));
  for (let s = 0; s < 100; s++) {
    const m = ri(4096);
    const inp = all.filter((_, i) => m & (1 << i));
    await discover(`v4-${s}`, ['random', 'v4'], inp, { lmax: 4 });
    await discover(`v4-${s}-rev`, ['random', 'v4', 'order-independence'], [...inp].reverse(), { lmax: 4 });
  }
}

// ---- 3. weighted random graphs: the whole ranking tuple varies --------------------------------
for (let s = 0; s < 60; s++) {
  const n = 4 + ri(9);
  const edges = [];
  const seen = new Set();
  const m = n + ri(n * 3);
  for (let k = 0; k < m; k++) {
    const a = ri(n), b = ri(n);
    if (a === b || seen.has(`${a}/${b}`)) continue;
    seen.add(`${a}/${b}`);
    edges.push(edge(`p${pad2(a)}`, `p${pad2(b)}`, {
      valueMinor: String([0, 1, 50, 90, 95, 100, 105, 110, 150, 1000, '9'.repeat(30)][ri(11)]),
      distanceBucket: ri(5), wantCreatedAt: NOW - ri(40) * 43200000 - ri(DAY), currency: ri(12) === 0 ? 'USD' : 'CAD',
      inventoryItemId: ri(6) === 0 ? `shared${ri(3)}` : `item:p${pad2(a)}`,
    }));
  }
  for (const lmax of [2, 3, 5, 8]) await discover(`w${s}-lmax${lmax}`, ['random', 'weighted', 'ranking'], edges, { lmax, maxSuggestions: ri(5) === 0 ? 1 : 500 });
  if (s % 6 === 0) await discover(`w${s}-localPrincipal`, ['random', 'weighted', 'local-principal'], edges, { lmax: 5, localPrincipal: `p${pad2(ri(n))}` });
}

// ---- 4. ranking tuple, one dimension at a time ------------------------------------------------
// Disjoint 2-cycles listed in shuffled input order; output order is the rank order.
{
  const pair = (x, y, o1 = {}, o2 = {}) => [edge(x, y, o1), edge(y, x, o2)];
  await discover('rank-participants', ['ranking:participants'], [...pair('a', 'b'), ...ring('c', 'd', 'e'), ...ring('f', 'g', 'h', 'i')]);
  await discover('rank-distance', ['ranking:distance'], [...pair('a', 'b', { distanceBucket: 3 }), ...pair('c', 'd', { distanceBucket: 0 }), ...pair('e', 'f', { distanceBucket: 4 }), ...pair('g', 'h', { distanceBucket: 1 }, { distanceBucket: 2 })]);
  await discover('rank-age', ['ranking:age'], [...pair('a', 'b', { wantCreatedAt: NOW - 2 * DAY }), ...pair('c', 'd', { wantCreatedAt: NOW - 30 * DAY }), ...pair('e', 'f', { wantCreatedAt: NOW - DAY + 1 }), ...pair('g', 'h', { wantCreatedAt: NOW })]);
  await discover('rank-age-floor', ['ranking:age'], [...pair('a', 'b', { wantCreatedAt: NOW - DAY + 1 }), ...pair('c', 'd', { wantCreatedAt: NOW - DAY }), ...pair('e', 'f', { wantCreatedAt: NOW - 2 * DAY + 1 })]);
  await discover('rank-imbalance', ['ranking:imbalance'], [...pair('a', 'b', { valueMinor: '100' }, { valueMinor: '91' }), ...pair('c', 'd', { valueMinor: '100' }, { valueMinor: '100' }), ...pair('e', 'f', { valueMinor: '100' }, { valueMinor: '99' }), ...pair('g', 'h', { valueMinor: '100' }, { valueMinor: '95' })]);
  await discover('rank-imbalance-quantum', ['ranking:imbalance', 'quantum'], [...pair('a', 'b', { valueMinor: '1000', distanceBucket: 2 }, { valueMinor: '991', distanceBucket: 2 }), ...pair('c', 'd', { valueMinor: '1000', distanceBucket: 1 }, { valueMinor: '990', distanceBucket: 1 }), ...pair('e', 'f', { valueMinor: '1000', distanceBucket: 0 }, { valueMinor: '999', distanceBucket: 0 })]);
  await discover('rank-imbalance-extremes', ['ranking:imbalance', 'bigint'], [...pair('a', 'b', { valueMinor: '0' }, { valueMinor: '0' }), ...pair('c', 'd', { valueMinor: '0' }, { valueMinor: '1' }), ...pair('e', 'f', { valueMinor: '9'.repeat(30) }, { valueMinor: '1' }), ...pair('g', 'h', { valueMinor: '1' + '0'.repeat(29) }, { valueMinor: '9'.repeat(30) })]);
  await discover('rank-tiebreak-key', ['ranking:cycle-key'], [...pair('a', 'b'), ...pair('c', 'd'), ...pair('e', 'f'), ...pair('g', 'h'), ...pair('i', 'j'), ...pair('k', 'l')]);
  await discover('rank-all-dimensions', ['ranking'], [
    ...pair('a', 'b', { distanceBucket: 1, wantCreatedAt: NOW - 5 * DAY }, { distanceBucket: 1, wantCreatedAt: NOW - 5 * DAY }),
    ...pair('c', 'd', { distanceBucket: 1, wantCreatedAt: NOW - 9 * DAY }),
    ...pair('e', 'f', { distanceBucket: 0, wantCreatedAt: NOW - DAY }, { valueMinor: '90' }),
    ...pair('g', 'h', { distanceBucket: 0, wantCreatedAt: NOW - 3 * DAY }),
    ...ring('i', 'j', 'k').map((e) => ({ ...e, distanceBucket: 4 })),
  ]);
  await discover('rank-maxSuggestions-1', ['ranking', 'max-suggestions'], [...pair('a', 'b', { distanceBucket: 3 }), ...pair('c', 'd', { distanceBucket: 0 })], { maxSuggestions: 1 });
  await discover('rank-maxSuggestions-2', ['ranking', 'max-suggestions'], [...pair('a', 'b'), ...pair('c', 'd'), ...pair('e', 'f')], { maxSuggestions: 2 });
  await discover('rank-overlap-prefers-better', ['greedy', 'ranking', 'disjoint:party'], [...pair('a', 'b', { distanceBucket: 4 }, { distanceBucket: 4 }), ...pair('a', 'c', { distanceBucket: 0 }, { distanceBucket: 0 })]);
  await discover('rank-overlap-item-excludes', ['greedy', 'disjoint:item'], [edge('a', 'b', { inventoryItemId: 'shared' }), edge('b', 'a'), edge('c', 'd', { inventoryItemId: 'shared', distanceBucket: 3 }), edge('d', 'c', { distanceBucket: 3 })]);
}

// ---- 5. budgets and truncation ----------------------------------------------------------------
{
  const g = [...ring('a', 'b', 'c'), edge('b', 'a'), edge('c', 'b')];
  for (let b = 1; b <= 16; b++) await discover(`budget${b}`, ['budget:expansions', 'truncation'], g, { expansionBudget: b });
  const t = [edge('a', 'b'), edge('b', 'a'), edge('b', 'c', { inventoryItemId: 'x' })];
  for (let b = 3; b <= 7; b++) await discover(`trailing-budget${b}`, ['budget:expansions', 'truncation', 'quirk:false-truncation'], t, { expansionBudget: b });
  const k4 = ['a', 'b', 'c', 'd'].flatMap((x) => ['a', 'b', 'c', 'd'].filter((y) => y !== x).map((y) => edge(x, y)));
  for (const b of [1, 5, 10, 20, 30, 40, 60, 80, 100]) await discover(`k4-budget${b}`, ['budget:expansions', 'truncation'], k4, { expansionBudget: b, lmax: 4 });
  const nodes20 = Array.from({ length: 20 }, (_, i) => `n${pad2(i)}`);
  const dense20 = nodes20.flatMap((a) => nodes20.filter((b) => a !== b).map((b) => edge(a, b)));
  await discover('dense20-results-cap', ['truncation', 'budget:results', 'dense'], dense20);
  await discover('dense20-results-cap-lmax2', ['truncation', 'budget:results', 'dense'], dense20, { lmax: 2 });
  await discover('dense20-localPrincipal-last', ['truncation', 'budget:results', 'local-principal', 'dense'], dense20, { localPrincipal: 'n19' });
  await discover('dense20-localPrincipal-first', ['truncation', 'budget:results', 'local-principal', 'dense'], dense20, { localPrincipal: 'n00', lmax: 3 });
  await discover('dense20-exp1000', ['truncation', 'budget:expansions', 'dense'], dense20, { expansionBudget: 1000 });
  await discover('dense20-maxSuggestions3', ['max-suggestions', 'dense'], dense20, { maxSuggestions: 3 });
  const n8 = Array.from({ length: 8 }, (_, i) => String(i));
  const dense8 = n8.flatMap((a) => n8.filter((b) => a !== b).map((b) => edge(a, b)));
  await discover('dense8-lmax8', ['truncation', 'budget:results', 'dense'], dense8, { lmax: 8 });
  await discover('dense8-lmax8-exp3000', ['truncation', 'budget:expansions', 'dense'], dense8, { lmax: 8, expansionBudget: 3000 });
  await discover('dense8-lmax4-complete', ['dense'], dense8, { lmax: 4 });
  // cycles found but filtered still count towards cyclesFound
  await discover('filtered-cycles-count', ['stats:cycles-found', 'rolc'], [edge('a', 'b', { receiverOfferingListingCid: 'nope' }), edge('b', 'a'), edge('b', 'c'), edge('c', 'b')]);
}

// ---- 6. injected clock / time budget ------------------------------------------------------------
{
  const g = [...ring('a', 'b', 'c'), edge('b', 'a'), edge('c', 'b')];
  for (const tb of [1, 2, 3, 5, 8, 13, 20]) await discover(`tick-time${tb}`, ['budget:time', 'clock:tick', 'truncation'], g, { timeBudgetMs: tb }, { kind: 'tick', step: 1 });
  await discover('tick-half-step', ['budget:time', 'clock:tick', 'fractional'], g, { timeBudgetMs: 3 }, { kind: 'tick', step: 0.5 });
  await discover('tick-big-step', ['budget:time', 'clock:tick'], g, { timeBudgetMs: 250 }, { kind: 'tick', step: 250 });
  await discover('tick-step-249', ['budget:time', 'clock:tick'], g, { timeBudgetMs: 250 }, { kind: 'tick', step: 249 });
  await discover('tick-step-small-no-trunc', ['clock:tick', 'duration'], g, {}, { kind: 'tick', step: 0.25 });
  await discover('clock-list-backwards', ['clock:list', 'duration', 'clamp'], ring('a', 'b'), {}, { kind: 'list', values: [10, 5] });
  await discover('clock-list-negative-start', ['clock:list', 'duration'], ring('a', 'b'), {}, { kind: 'list', values: [-5, -4, -3, -2, -1, 0] });
  await discover('clock-list-exact-budget', ['clock:list', 'budget:time', 'boundary'], ring('a', 'b'), { timeBudgetMs: 5 }, { kind: 'list', values: [100, 100, 105] });
  await discover('clock-list-just-under', ['clock:list', 'budget:time', 'boundary'], ring('a', 'b'), { timeBudgetMs: 5 }, { kind: 'list', values: [100, 100, 104.5] });
  await discover('clock-nan', ['clock:nan', 'error'], ring('a', 'b'), {}, { kind: 'nan' });
  await discover('clock-infinity', ['clock:infinity', 'error'], ring('a', 'b'), {}, { kind: 'infinity' });
  await discover('time-before-expansions', ['budget:time', 'budget:expansions', 'precedence'], g, { timeBudgetMs: 1, expansionBudget: 1 }, { kind: 'tick', step: 1 });
  // both budgets are exhausted at the same stopped() call (clock reading #4): `time` wins, expansions are not reported
  await discover('time-and-expansions-same-check', ['budget:time', 'budget:expansions', 'precedence'], ring('a', 'b'), { timeBudgetMs: 5, expansionBudget: 1 }, { kind: 'list', values: [0, 0, 0, 5] });
  await discover('expansions-when-time-not-yet', ['budget:time', 'budget:expansions', 'precedence'], ring('a', 'b'), { timeBudgetMs: 5, expansionBudget: 1 }, { kind: 'list', values: [0, 0, 0, 4.999] });
  await discover('time-hits-at-start-node-check', ['budget:time', 'precedence'], ring('a', 'b'), { timeBudgetMs: 5 }, { kind: 'list', values: [0, 5] });
  await discover('time-hits-mid-search', ['budget:time', 'precedence'], [...ring('a', 'b', 'c'), edge('b', 'a')], { timeBudgetMs: 5 }, { kind: 'list', values: [0, 0, 0, 0, 0, 9] });
  await discover('time-hit-after-cycle-found', ['budget:time', 'precedence'], [...ring('a', 'b'), ...ring('c', 'd')], { timeBudgetMs: 5 }, { kind: 'list', values: [0, 0, 0, 0, 0, 0, 5] });
}

// ---- 7. string order (UTF-16 code units), ids, escaping ------------------------------------------
{
  const A = '\u{10000}', B = '�', C = '', D = '\u{1F600}', E = '～';
  await discover('utf16-vs-utf8-2', ['order:utf16'], [edge(A, B), edge(B, A)]);
  await discover('utf16-vs-utf8-3', ['order:utf16', 'canonical-rotation'], ring(B, A, 'z'));
  await discover('utf16-private-use', ['order:utf16'], [edge(C, A), edge(A, C)]);
  await discover('utf16-emoji-vs-fullwidth', ['order:utf16'], [edge(D, E), edge(E, D)]);
  await discover('utf16-triple', ['order:utf16', 'canonical-rotation'], ring(C, D, B));
  await discover('utf16-nodes-order', ['order:utf16', 'adjacency'], [edge(B, A), edge(A, B), edge(B, 'a'), edge('a', B), edge(A, 'a'), edge('a', A)], { lmax: 3 });
  await discover('unicode-ids', ['unicode'], [edge('é', 'ß'), edge('ß', 'é'), edge('日本', 'é'), edge('é', '日本')]);
  await discover('escape-ids', ['escape', 'canonical-json'], [edge('a"b', 'c\\d'), edge('c\\d', 'a"b'), edge('x\ny', 'a"b'), edge('a"b', 'x\ny')]);
  await discover('control-char-ids', ['escape', 'canonical-json'], [edge('a\u0001b', 'c\u001fd'), edge('c\u001fd', 'a\u0001b'), edge('t\tq\r', 'a\u0001b')]);
  await discover('del-and-separators', ['escape', 'canonical-json'], [edge('a\u007f', 'b '), edge('b ', 'a\u007f'), edge(' ', 'a\u007f'), edge('a\u007f', ' ')]);
  await discover('ids-case-sensitive', ['order:utf16'], [edge('A', 'a'), edge('a', 'A')]);
  await discover('ids-prefix-order', ['order:utf16'], [edge('ab', 'a'), edge('a', 'ab'), edge('abc', 'ab'), edge('ab', 'abc')], { lmax: 3 });
  await discover('ids-numeric-strings', ['order:utf16'], [edge('10', '9'), edge('9', '10'), edge('2', '10'), edge('10', '2')]);
  await discover('id-512-units', ['limit:id-length'], ring('a'.repeat(512), 'b'));
  await discover('id-513-units', ['limit:id-length', 'error'], ring('a'.repeat(513), 'b'));
  await discover('id-256-astral', ['limit:id-length', 'utf16-units'], ring('\u{1F600}'.repeat(256), 'b'));
  await discover('id-257-astral', ['limit:id-length', 'utf16-units', 'error'], ring('\u{1F600}'.repeat(257), 'b'));
  await discover('id-512-units-accept', ['limit:id-length', 'accept-side'], [
    edge('a'.repeat(512), 'b', { inventoryItemId: 'item-a', listingCid: 'l-a', wantCid: 'w-b' }),
    edge('b', 'a'.repeat(512), { inventoryItemId: 'item-b', listingCid: 'l-b', wantCid: 'w-a' }),
  ]);
  await discover('id-256-astral-accept', ['limit:id-length', 'utf16-units', 'accept-side'], [
    edge('\u{1F600}'.repeat(256), 'b', { inventoryItemId: 'item-a', listingCid: 'l-a', wantCid: 'w-b' }),
    edge('b', '\u{1F600}'.repeat(256), { inventoryItemId: 'item-b', listingCid: 'l-b', wantCid: 'w-a' }),
  ]);
  await discover('id-empty-giver', ['error', 'edge-identity'], [edge('', 'b')]);
  await discover('id-empty-item', ['error', 'edge-identity'], [edge('a', 'b', { inventoryItemId: '' })]);
  await discover('id-empty-listingCid', ['error', 'edge-identity'], [edge('a', 'b', { listingCid: '' })]);
  await discover('id-empty-wantCid', ['error', 'edge-identity'], [edge('a', 'b', { wantCid: '' })]);
  await discover('id-long-wantCid', ['error', 'edge-identity'], [edge('a', 'b', { wantCid: 'w'.repeat(513) })]);
  await discover('id-long-item', ['error', 'edge-identity'], [edge('a', 'b', { inventoryItemId: 'i'.repeat(513) })]);
  await discover('id-long-listingCid-ok', ['limit:id-length'], [edge('a', 'b', { listingCid: 'l'.repeat(512) }), edge('b', 'a')]);
  await discover('receiverOfferingListingCid-unvalidated', ['rolc'], [edge('a', 'b', { receiverOfferingListingCid: '' }), edge('b', 'a')]);
  await discover('receiverOfferingListingCid-long-unvalidated', ['rolc'], [edge('a', 'b', { receiverOfferingListingCid: 'x'.repeat(1000) }), edge('b', 'a')]);
}

// ---- 8. receiverOfferingListingCid, currency, items, local principal ---------------------------------
{
  await discover('rOLC-match', ['rolc'], [edge('a', 'b', { receiverOfferingListingCid: 'listing:b' }), edge('b', 'a', { receiverOfferingListingCid: 'listing:a' })]);
  await discover('rOLC-mismatch', ['rolc'], [edge('a', 'b', { receiverOfferingListingCid: 'nope' }), edge('b', 'a')]);
  await discover('rOLC-mismatch-second-leg', ['rolc'], [edge('a', 'b'), edge('b', 'a', { receiverOfferingListingCid: 'nope' })]);
  await discover('rOLC-mixed', ['rolc'], [...ring('a', 'b', 'c').map((e, i) => (i === 1 ? { ...e, receiverOfferingListingCid: 'listing:c' } : e)), edge('b', 'a')]);
  await discover('rOLC-3ring-wraps', ['rolc', 'wrap'], ring('a', 'b', 'c').map((e, i) => ({ ...e, receiverOfferingListingCid: `listing:${['b', 'c', 'a'][i]}` })));
  await discover('rOLC-3ring-wrap-mismatch', ['rolc', 'wrap'], ring('a', 'b', 'c').map((e, i) => ({ ...e, receiverOfferingListingCid: `listing:${['b', 'c', 'b'][i]}` })));
  await discover('currency-mixed-blocks', ['currency'], [edge('a', 'b'), edge('b', 'a', { currency: 'USD' })]);
  await discover('currency-mixed-three', ['currency'], [...ring('a', 'b', 'c'), edge('c', 'a', { currency: 'USD', inventoryItemId: 'alt' })]);
  await discover('currency-usd-ring', ['currency'], ring('a', 'b').map((e) => ({ ...e, currency: 'USD' })));
  await discover('item-reuse-blocks', ['items'], [edge('a', 'b'), edge('b', 'a', { inventoryItemId: 'item:a' })]);
  await discover('item-reuse-inner', ['items'], [edge('a', 'b'), edge('b', 'c', { inventoryItemId: 'item:a' }), edge('c', 'a')]);
  await discover('lp-in-ring', ['local-principal'], ring('a', 'b', 'c'), { localPrincipal: 'b' });
  await discover('lp-not-in-ring', ['local-principal'], ring('a', 'b', 'c'), { localPrincipal: 'z' });
  await discover('lp-receiver-only-node', ['local-principal'], [...ring('a', 'b'), edge('b', 'z')], { localPrincipal: 'z' });
  await discover('lp-selects-among-rings', ['local-principal'], [...ring('a', 'b'), ...ring('c', 'd'), ...ring('b', 'e')], { localPrincipal: 'e' });
  await discover('lp-512', ['local-principal', 'limit:id-length'], ring('a', 'b'), { localPrincipal: 'a'.repeat(512) });
  await discover('lp-513', ['local-principal', 'limit:id-length', 'error'], ring('a', 'b'), { localPrincipal: 'a'.repeat(513) });
  await discover('lp-inputhash-null', ['local-principal', 'input-hash'], ring('a', 'b'), {});
  await discover('input-hash-options-explicit-defaults', ['input-hash', 'defaults'], ring('a', 'b'), { lmax: 5, expansionBudget: 100000, timeBudgetMs: 250, maxSuggestions: 500 });
  await discover('input-hash-now-differs', ['input-hash'], ring('a', 'b'), {}, { kind: 'zero' }, NOW + 1);
  await discover('input-hash-lmax-differs', ['input-hash'], ring('a', 'b'), { lmax: 4 });
  await discover('input-hash-budget-differs', ['input-hash'], ring('a', 'b'), { expansionBudget: 99999 });
}

// ---- 9. money / numeric boundaries ------------------------------------------------------------------
{
  const v = (valueMinor) => [edge('a', 'b', { valueMinor }), edge('b', 'a')];
  await discover('value-zero', ['money'], v('0'));
  await discover('value-30-nines', ['money', 'limit:value-digits'], v('9'.repeat(30)));
  await discover('value-1e29', ['money', 'limit:value-digits'], v('1' + '0'.repeat(29)));
  await discover('value-31-digits', ['money', 'limit:value-digits', 'error'], v('1' + '0'.repeat(30)));
  await discover('value-leading-zero', ['money', 'error'], v('01'));
  await discover('value-double-zero', ['money', 'error'], v('00'));
  await discover('value-negative', ['money', 'error'], v('-1'));
  await discover('value-decimal', ['money', 'error'], v('1.5'));
  await discover('value-empty', ['money', 'error'], v(''));
  await discover('value-plus', ['money', 'error'], v('+1'));
  await discover('value-space', ['money', 'error'], v(' 1'));
  await discover('value-exp', ['money', 'error'], v('1e3'));
  await discover('value-unicode-digit', ['money', 'error'], v('١'));
  await discover('value-trailing-newline', ['money', 'error', 'regex-anchors'], v('1\n'));
  await discover('currency-lower', ['currency', 'error'], [edge('a', 'b', { currency: 'cad' })]);
  await discover('currency-two', ['currency', 'error'], [edge('a', 'b', { currency: 'CA' })]);
  await discover('currency-four', ['currency', 'error'], [edge('a', 'b', { currency: 'USDC' })]);
  await discover('currency-digit', ['currency', 'error'], [edge('a', 'b', { currency: 'C4D' })]);
  await discover('currency-empty', ['currency', 'error'], [edge('a', 'b', { currency: '' })]);
  await discover('currency-trailing-newline', ['currency', 'error', 'regex-anchors'], [edge('a', 'b', { currency: 'CAD\n' })]);
  await discover('bucket-0-4-ok', ['distance'], [edge('a', 'b', { distanceBucket: 4 }), edge('b', 'a', { distanceBucket: 0 })]);
  await discover('bucket-5', ['distance', 'error'], [edge('a', 'b', { distanceBucket: 5 })]);
  await discover('bucket-negative', ['distance', 'error'], [edge('a', 'b', { distanceBucket: -1 })]);
  await discover('want-ts-equal-now', ['timestamp'], [edge('a', 'b', { wantCreatedAt: NOW }), edge('b', 'a', { wantCreatedAt: NOW })]);
  await discover('want-ts-zero', ['timestamp'], [edge('a', 'b', { wantCreatedAt: 0 }), edge('b', 'a', { wantCreatedAt: 0 })]);
  await discover('want-ts-future', ['timestamp', 'error'], [edge('a', 'b', { wantCreatedAt: NOW + 1 })]);
  await discover('want-ts-negative', ['timestamp', 'error'], [edge('a', 'b', { wantCreatedAt: -1 })]);
  await discover('want-ts-unsafe', ['timestamp', 'error'], [edge('a', 'b', { wantCreatedAt: 2 ** 53 })], {}, { kind: 'zero' }, 2 ** 53 - 1);
  await discover('now-max-safe', ['now'], [edge('a', 'b', { wantCreatedAt: 2 ** 53 - 1 }), edge('b', 'a', { wantCreatedAt: 0 })], {}, { kind: 'zero' }, 2 ** 53 - 1);
  await discover('now-zero', ['now'], [edge('a', 'b', { wantCreatedAt: 0 }), edge('b', 'a', { wantCreatedAt: 0 })], {}, { kind: 'zero' }, 0);
  await discover('now-negative', ['now', 'error'], [], {}, { kind: 'zero' }, -1);
  await discover('now-unsafe', ['now', 'error'], [], {}, { kind: 'zero' }, 2 ** 53);
  await discover('age-days-large', ['ranking:age', 'numeric'], [edge('a', 'b', { wantCreatedAt: 0 }), edge('b', 'a', { wantCreatedAt: 0 })], {}, { kind: 'zero' }, 2 ** 53 - 1);
}

// ---- 10. option validation -----------------------------------------------------------------------------
{
  for (const [k, vals] of [['lmax', [1, 2, 8, 9, 0, -1]], ['expansionBudget', [0, 1, 100000, 100001, -5]], ['timeBudgetMs', [0, 1, 250, 251, -1]], ['maxSuggestions', [0, 1, 500, 501, -1]]]) {
    for (const x of vals) await discover(`opt-${k}-${x}`, ['options', 'error-or-boundary'], ring('a', 'b'), { [k]: x });
  }
  await discover('opt-localPrincipal-empty', ['options', 'error'], [], { localPrincipal: '' });
  await discover('opt-order-lmax-before-budget', ['options', 'precedence'], [], { lmax: 9, expansionBudget: 0 });
  await discover('opt-order-now-first', ['options', 'precedence'], [], { lmax: 9 }, { kind: 'zero' }, -1);
  await discover('opt-order-options-before-size', ['options', 'precedence'], { topology: { kind: 'disjoint-pairs', count: 20001 }, template: PAIR_TEMPLATE }, { timeBudgetMs: 0 });
  await discover('opt-order-budget-before-timebudget', ['options', 'precedence'], [], { expansionBudget: 0, timeBudgetMs: 0 });
  await discover('opt-order-time-before-suggestions', ['options', 'precedence'], [], { timeBudgetMs: 0, maxSuggestions: 0 });
  await discover('opt-order-suggestions-before-principal', ['options', 'precedence'], [], { maxSuggestions: 0, localPrincipal: '' });
}

// ---- 11. structural errors ---------------------------------------------------------------------------------
{
  await discover('err-dup', ['error', 'duplicate-edge'], [edge('a', 'b'), edge('a', 'b', { inventoryItemId: 'z' })]);
  await discover('err-dup-nonadjacent-input', ['error', 'duplicate-edge'], [edge('a', 'b'), edge('c', 'd'), edge('a', 'b', { inventoryItemId: 'z' })]);
  await discover('err-self', ['error', 'edge-identity'], [edge('a', 'a')]);
  await discover('err-first-invalid-wins', ['error', 'precedence'], [edge('a', 'b', { valueMinor: '01' }), edge('a', 'a')]);
  await discover('err-identity-before-money', ['error', 'precedence'], [edge('a', 'a', { valueMinor: '01' })]);
  await discover('err-money-before-bucket', ['error', 'precedence'], [edge('a', 'b', { valueMinor: '01', distanceBucket: 9 })]);
  await discover('err-bucket-before-timestamp', ['error', 'precedence'], [edge('a', 'b', { distanceBucket: 9, wantCreatedAt: NOW + 1 })]);
  await discover('err-edge-before-dup', ['error', 'precedence'], [edge('a', 'b'), edge('a', 'b'), edge('c', 'd', { valueMinor: 'x' })]);
  await discover('err-dup-before-clock', ['error', 'precedence'], [edge('a', 'b'), edge('a', 'b')], {}, { kind: 'nan' });
  await discover('err-nodes-before-dup', ['error', 'precedence'], { topology: { kind: 'disjoint-pairs', count: 1001 }, template: PAIR_TEMPLATE, extra: [edge('g0', 'r0')] });
  await discover('err-edges-before-validation', ['error', 'precedence'], { topology: { kind: 'disjoint-pairs', count: 20001 }, template: { ...PAIR_TEMPLATE, valueMinor: 'bad' } });
  await discover('err-edges-20001', ['error', 'limit:edges'], { topology: { kind: 'disjoint-pairs', count: 20001 }, template: PAIR_TEMPLATE });
  await discover('err-nodes-2002', ['error', 'limit:nodes'], { topology: { kind: 'disjoint-pairs', count: 1001 }, template: PAIR_TEMPLATE });
  await discover('ok-nodes-2000', ['limit:nodes'], { topology: { kind: 'disjoint-pairs', count: 1000 }, template: PAIR_TEMPLATE });
  await discover('err-nodes-2001', ['error', 'limit:nodes'], { topology: { kind: 'disjoint-pairs', count: 1000 }, template: PAIR_TEMPLATE, extra: [edge('g0', 'extra')] });
  await discover('ok-nodes-2000-with-cycle', ['limit:nodes'], { topology: { kind: 'disjoint-pairs', count: 999 }, template: PAIR_TEMPLATE, extra: [edge('x', 'y'), edge('y', 'x')] });
  await discover('ok-edges-20000-circulant', ['limit:edges', 'limit:nodes', 'truncation'], { topology: { kind: 'circulant', nodes: 2000, offsets: 10 }, template: { ...BENCH_TEMPLATE, wantCreatedAt: 0 } });
  await discover('ok-edges-20000-circulant-lmax2', ['limit:edges', 'limit:nodes'], { topology: { kind: 'circulant', nodes: 2000, offsets: 10 }, template: { ...BENCH_TEMPLATE, wantCreatedAt: 0 } }, { lmax: 2 });
  await discover('ok-circulant-small', ['circulant'], { topology: { kind: 'circulant', nodes: 12, offsets: 3 }, template: { ...BENCH_TEMPLATE, wantCreatedAt: 0 } }, { lmax: 4 });
  // the README / benchmark.ts known answer (packages/mutiny/README.md, "Reproducible search probe")
  await discover('known-answer-benchmark-seed42', ['known-answer', 'input-hash', 'truncation', 'large'], { topology: { kind: 'lcg', seed: 42, nodes: 1000, edges: 5000 }, template: BENCH_TEMPLATE }, { lmax: 5 }, { kind: 'zero' }, 86_400_000);
  await discover('benchmark-seed42-lmax3', ['large', 'truncation'], { topology: { kind: 'lcg', seed: 42, nodes: 1000, edges: 5000 }, template: BENCH_TEMPLATE }, { lmax: 3 }, { kind: 'zero' }, 86_400_000);
  await discover('benchmark-seed42-lmax2-local', ['large', 'local-principal'], { topology: { kind: 'lcg', seed: 42, nodes: 1000, edges: 5000 }, template: BENCH_TEMPLATE }, { lmax: 2, localPrincipal: 'p0007' }, { kind: 'zero' }, 86_400_000);
  await discover('benchmark-seed42-small-budget', ['large', 'budget:expansions'], { topology: { kind: 'lcg', seed: 42, nodes: 1000, edges: 5000 }, template: BENCH_TEMPLATE }, { lmax: 5, expansionBudget: 7777 }, { kind: 'zero' }, 86_400_000);
}

// ---- 12. canonicalRing / cycleKey --------------------------------------------------------------------------
{
  const r3 = ring('a', 'b', 'c');
  const rot = (l, k) => [...l.slice(k), ...l.slice(0, k)];
  for (const [name, legs] of [['ab', ring('a', 'b')], ['abc', r3], ['acb', ring('a', 'c', 'b')], ['abc-valued', r3.map((e, i) => (i === 0 ? { ...e, valueMinor: '101' } : e))],
    ['abc-rolc', r3.map((e, i) => ({ ...e, receiverOfferingListingCid: `listing:${['b', 'c', 'a'][i]}` }))], ['8-ring', ring(...'abcdefgh'.split(''))], ['unicode', ring('\u{10000}', '�', 'x')], ['escape', ring('a"b', 'c\\d')]]) {
    await ringOp('cycleKey', `key-${name}`, ['cycle-key'], legs);
    await ringOp('canonicalRing', `ring-${name}`, ['canonical-ring'], legs);
    await ringOp('cycleKey', `key-${name}-rot1`, ['cycle-key', 'rotation'], rot(legs, 1));
    await ringOp('canonicalRing', `ring-${name}-rot1`, ['canonical-ring', 'rotation'], rot(legs, 1));
  }
  await ringOp('canonicalRing', 'ring-rot-by-2', ['canonical-ring', 'rotation'], rot(r3, 2));
  await ringOp('canonicalRing', 'ring-utf16-min', ['canonical-ring', 'order:utf16'], rot(ring('\u{10000}', '�', 'x'), 1));
  await ringOp('canonicalRing', 'ring-err-length-0', ['canonical-ring', 'error'], []);
  await ringOp('canonicalRing', 'ring-err-length-1', ['canonical-ring', 'error'], [edge('a', 'a')]);
  await ringOp('canonicalRing', 'ring-err-length-9', ['canonical-ring', 'error'], ring(...'abcdefghi'.split('')));
  await ringOp('canonicalRing', 'ring-err-not-closed', ['canonical-ring', 'error'], [edge('a', 'b'), edge('b', 'c')]);
  await ringOp('canonicalRing', 'ring-err-wrong-order', ['canonical-ring', 'error'], [edge('a', 'b'), edge('c', 'a'), edge('b', 'c')]);
  await ringOp('canonicalRing', 'ring-err-dup-party', ['canonical-ring', 'error'], [edge('a', 'b'), edge('b', 'a'), edge('a', 'b')]);
  await ringOp('canonicalRing', 'ring-err-dup-item', ['canonical-ring', 'error'], [edge('a', 'b'), edge('b', 'a', { inventoryItemId: 'item:a' })]);
  await ringOp('canonicalRing', 'ring-err-rolc', ['canonical-ring', 'error', 'rolc'], [edge('a', 'b', { receiverOfferingListingCid: 'x' }), edge('b', 'a')]);
  await ringOp('canonicalRing', 'ring-err-edge-money', ['canonical-ring', 'error', 'precedence'], [edge('a', 'b', { valueMinor: '01' }), edge('b', 'a')]);
  await ringOp('canonicalRing', 'ring-err-edge-before-ring', ['canonical-ring', 'error', 'precedence'], [edge('a', 'c', { valueMinor: '01' }), edge('b', 'a')]);
  await ringOp('canonicalRing', 'ring-err-ring-before-later-edge', ['canonical-ring', 'error', 'precedence'], [edge('a', 'c'), edge('b', 'a', { valueMinor: '01' })]);
  await ringOp('canonicalRing', 'ring-err-self', ['canonical-ring', 'error'], [edge('a', 'a'), edge('a', 'a')]);
  await ringOp('canonicalRing', 'ring-future-want-ok', ['canonical-ring', 'now-unbounded'], ring('a', 'b').map((e) => ({ ...e, wantCreatedAt: 2 ** 53 - 1 })));
  await ringOp('canonicalRing', 'ring-err-want-unsafe', ['canonical-ring', 'error'], ring('a', 'b').map((e) => ({ ...e, wantCreatedAt: 2 ** 53 })));
  await ringOp('canonicalRing', 'ring-err-bucket', ['canonical-ring', 'error'], ring('a', 'b').map((e) => ({ ...e, distanceBucket: 5 })));
  await ringOp('canonicalRing', 'ring-currency-mixed-ok', ['canonical-ring', 'quirk:no-currency-check'], [edge('a', 'b'), edge('b', 'a', { currency: 'USD' })]);
  await ringOp('cycleKey', 'key-distinguishes-value', ['cycle-key'], ring('a', 'b').map((e, i) => (i === 1 ? { ...e, valueMinor: '7' } : e)));
  await ringOp('cycleKey', 'key-distinguishes-bucket', ['cycle-key'], ring('a', 'b').map((e, i) => (i === 1 ? { ...e, distanceBucket: 2 } : e)));
  await ringOp('cycleKey', 'key-distinguishes-age', ['cycle-key'], ring('a', 'b').map((e, i) => (i === 1 ? { ...e, wantCreatedAt: 1 } : e)));
  await ringOp('cycleKey', 'key-err-short', ['cycle-key', 'error'], [edge('a', 'b')]);
}

// ---------------------------------------------------------------------------------------------------------
function gitCommit(files) {
  try { return execFileSync('git', ['log', '-1', '--format=%H', '--', ...files], { cwd: repoRoot, encoding: 'utf8' }).trim() || 'uncommitted'; } catch { return 'unknown'; }
}
const sourceFiles = [
  'packages/mutiny/src/cycle_matching/index.ts',
  'packages/kernel/src/hash/canonical.ts',
  'packages/kernel/src/storage/base64url.ts',
  'packages/kernel/src/validation/schemas.ts',
];
const generatorFiles = ['protocol/tools/vectorgen/mutiny/gen-cycle-vectors.mjs', 'protocol/tools/vectorgen/mutiny/resolve.mjs'];
const known = cases.find((c) => c.id === 'known-answer-benchmark-seed42');
if (known?.expect.result?.inputHash !== 'kH-jkwCOzBUflsaqyt14kQqXI1GjYo6iHx0X8N36vOY') throw new Error('README benchmark inputHash not reproduced');
const casesJson = cases.map((c) => JSON.stringify(c));
const header = {
  suite: 'mutiny-cycle-discovery',
  version: 1,
  synthetic: true,
  source: {
    files: sourceFiles.map((p) => ({ path: p, sha256: sha256(readFileSync(path.join(repoRoot, p))) })),
    gitCommit: gitCommit(sourceFiles),
    generator: generatorFiles.map((p) => ({ path: p, sha256: sha256(readFileSync(path.join(repoRoot, p))) })),
    casesSha256: sha256(`[${casesJson.join(',')}]`),
    note: 'Synthetic data only. `expect` is what the TypeScript engine returned with the injected clock. Large graphs are described by `edges.topology` + `edges.template` (see gen-cycle-vectors.mjs).',
  },
  caseCount: cases.length,
};
const head = JSON.stringify(header).slice(0, -1);
const output = `${head},"cases":[\n${casesJson.join(',\n')}\n]}\n`;

// `source.gitCommit` is provenance only (depends on commit history); --check compares all content hashes & cases.
const withoutGitCommit = (text) => {
  const d = JSON.parse(text);
  delete d.source.gitCommit;
  return JSON.stringify(d);
};

const args = process.argv.slice(2);
if (args[0] === '--out') writeFileSync(args[1], output);
else if (args[0] === '--check') {
  const same = withoutGitCommit(readFileSync(args[1], 'utf8')) === withoutGitCommit(output);
  process.stderr.write(same ? `OK ${cases.length} cases identical\n` : 'DIFFERENT: regenerate with --out\n');
  process.exit(same ? 0 : 1);
} else process.stdout.write(output);
