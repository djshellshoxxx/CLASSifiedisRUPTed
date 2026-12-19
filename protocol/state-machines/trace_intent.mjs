#!/usr/bin/env node
// Drives the REAL TypeScript private-intent store (packages/blindmatch/src/intents/local/index.ts) through every event sequence of
// length 1..3 over nine events and records what it did, for check_intent_trace.py to compare with blindmatch-intent.json.
//
//   events: create, and each of revise / activate / pause / erase with the current revision ("x") or a wrong one ("x_stale").
//   fixed: the store is enabled, the clock is before the intent's expiry, the generated id is constant (so a second `create`
//   while a row exists is the id-collision case of the model), the input is always valid.
//   Not covered (by design; they need other inputs): disabled store, expired intent, capacity (50 rows), foreign owners,
//   invalid input, restore. The model's guards for those are checked by the package's own tests only.
//
//   node trace_intent.mjs --out FILE      write the traces      node trace_intent.mjs --check FILE   exit 1 unless identical
// Prerequisites: Node >= 22.18 and `corepack pnpm install --frozen-lockfile` once (workspace links of @classrup/kernel).
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const { createFakeClock, createMemoryStorage } = await import(`file://${repoRoot}/packages/kernel/src/index.ts`);
const { createLocalIntentStore } = await import(`file://${repoRoot}/packages/blindmatch/src/intents/local/index.ts`);

const OWNER = 'did:key:owner';
const ID = '00000000-0000-4000-8000-000000000001';
const EXPIRY = '2026-11-05T10:00:00.000Z';
const EVENTS = ['create', 'revise', 'revise_stale', 'activate', 'activate_stale', 'pause', 'pause_stale', 'erase', 'erase_stale'];

function sequences(maxLen) {
  const out = [];
  const walk = (prefix) => {
    if (prefix.length > 0) out.push(prefix);
    if (prefix.length === maxLen) return;
    for (const e of EVENTS) walk([...prefix, e]);
  };
  walk([]);
  return out;
}

async function view(store) {
  const r = await store.read(ID);
  return r.ok ? { state: r.value.data.state, revision: r.value.revision } : { state: 'absent', revision: null, readCode: r.error.code };
}

async function run(seq) {
  const store = createLocalIntentStore({ storage: createMemoryStorage(), principal: OWNER, clock: createFakeClock(), enabled: true,
    isCurrent: () => true, randomId: () => ID });
  const steps = [];
  let n = 0;
  for (const ev of seq) {
    const before = await view(store);
    const base = ev.replace(/_stale$/, '');
    const stale = ev.endsWith('_stale');
    const rev = (before.revision ?? 0) + (stale ? 1 : 0) || 1; // absent: any positive number (G_EXISTS fails first)
    const content = { criteria: { query: `q${++n}` }, expiresAt: EXPIRY };
    let res;
    if (base === 'create') res = await store.create(content);
    else if (base === 'revise') res = await store.revise({ id: ID, expectedRevision: rev, ...content });
    else if (base === 'activate') res = await store.setState({ id: ID, expectedRevision: rev, state: 'active' });
    else if (base === 'pause') res = await store.setState({ id: ID, expectedRevision: rev, state: 'paused' });
    else res = await store.erase({ id: ID, expectedRevision: rev });
    const after = await view(store);
    steps.push({ event: ev, ok: res.ok, code: res.ok ? null : res.error.code, state: after.state, revision: after.revision });
  }
  return { id: seq.join(' '), steps };
}

const traces = [];
for (const seq of sequences(3)) traces.push(await run(seq));
const head = JSON.stringify({ suite: 'blindmatch-intent-traces', events: EVENTS, maxLength: 3, count: traces.length,
  source: 'packages/blindmatch/src/intents/local/index.ts driven by trace_intent.mjs' });
const text = `${head.slice(0, -1)},\n"traces":[\n${traces.map((t) => JSON.stringify(t)).join(',\n')}\n]}\n`;

const args = process.argv.slice(2);
const out = args[args.indexOf('--out') + 1], check = args[args.indexOf('--check') + 1];
if (args.includes('--out')) { writeFileSync(out, text); console.log(`wrote ${traces.length} traces to ${out}`); }
else if (args.includes('--check')) {
  if (readFileSync(check, 'utf8') !== text) { console.error('traces differ from a fresh run'); process.exit(1); }
  console.log(`identical: ${traces.length} traces`);
} else { console.error('usage: --out FILE | --check FILE'); process.exit(2); }
