#!/usr/bin/env node
// Prune-only gate for the ratchet baselines (planning/compliance/baselines/*.json).
// `--update-baseline` regenerates a whole baseline, so it can add findings as well as remove them. This gate
// compares each baseline with the same file at a base ref (read with `git show <ref>:<path>`) and FAILS when the
// working-tree file gained an entry: a baseline may shrink in a PR, never grow. Entries are compared by the
// owning gate's own key (so a changed non-key field is not growth); `excluded_paths` and any other array
// are compared as whole items. A baseline file that does not exist at the base is an introduction: it is
// allowed and noted, because the first baseline of a new gate has to be created somewhere.
// Not a substitute for review: the checker itself ships in the PR, so a required reviewer on
// planning/compliance/baselines/** and tools/contracts/** (CODEOWNERS) is still an owner decision.
// Usage: node tools/contracts/baseline-prune.mjs --baseline-base=<ref> [--root <dir>]
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { UsageError, parseArgs, runMain } from './args.mjs';
import { ROOT } from './matrix.mjs';
import { keyOf as dupKey } from './dup-protocol.mjs';
import { keyOf as appKey } from './app-boundary.mjs';

export const BASELINE_DIR = 'planning/compliance/baselines';
// Key function AND required key fields per gate. Selected from the baseline FILE NAME (<gate>.json), never from the
// `gate` field inside the file: that field is PR-controlled and the owning gates ignore it.
const GATE_KEYS = {
  'dup-protocol': { key: dupKey, fields: ['file', 'kind', 'symbol'] },
  'app-boundary': { key: appKey, fields: ['file', 'specifier'] },
};
// A ref must not start with '-' (git would read it as an option) and may not hold spaces or shell characters.
const SAFE_REF = /^[A-Za-z0-9_][A-Za-z0-9_./@~^-]*$/;

function git(root, args) {
  const res = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { ok: res.status === 0 && !res.error, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

/** Deterministic JSON text for comparing whole items (sorted object keys). */
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}

function parse(text, label, errors) {
  try {
    const doc = JSON.parse(text);
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('not an object');
    return doc;
  } catch (err) {
    errors.push(`${label} is not valid JSON: ${err.message}`);
    return null;
  }
}

const describeItem = (item, keyFn) => (typeof item === 'object' && item !== null && keyFn === dupKey
  ? `${item.file} | ${item.kind} | ${item.symbol}`
  : keyFn === appKey ? `${item.file} ${item.specifier}` : stable(item));

/** Entries of each array in `head` that are absent from the same array in `base`. Key rules come from the file's gate. */
function gained(base, head, keyFn) {
  const out = [];
  for (const [name, items] of Object.entries(head)) {
    if (!Array.isArray(items)) continue;
    const fn = name === 'findings' ? keyFn : stable;
    const known = new Set((Array.isArray(base[name]) ? base[name] : []).map((i) => fn(i)));
    const added = items.filter((i) => !known.has(fn(i)));
    if (added.length > 0) out.push({ array: name, added: added.map((i) => describeItem(i, fn)) });
  }
  return out;
}

/** Problems with the gate label and the shape of `findings`, judged against the gate the FILE NAME selects. */
function shapeProblems(rel, name, baseDoc, headDoc) {
  const gateName = name.replace(/\.json$/, '');
  const spec = GATE_KEYS[gateName];
  if (!spec) return [`${rel} has no registered gate key (known: ${Object.keys(GATE_KEYS).join(', ')}); register it in baseline-prune.mjs before baselining it`];
  const problems = [];
  if (headDoc.gate !== gateName) problems.push(`${rel} gate label is ${JSON.stringify(headDoc.gate)}, expected ${JSON.stringify(gateName)} (the label must match the file name)`);
  if (baseDoc.gate !== undefined && headDoc.gate !== baseDoc.gate) problems.push(`${rel} gate label changed from ${JSON.stringify(baseDoc.gate)} to ${JSON.stringify(headDoc.gate)}`);
  headDoc.findings.forEach((f, i) => {
    const missing = spec.fields.filter((k) => typeof f?.[k] !== 'string' || f[k] === '');
    if (missing.length > 0) problems.push(`${rel} findings[${i}] is missing key field(s) ${missing.join(', ')}`);
  });
  return problems;
}

/**
 * Compares every baseline under root with its version at base ref.
 * Returns { ok, errors, notes, files }. Fails closed on an unreadable ref, an invalid ref or invalid JSON.
 */
export function checkBaselinePruneOnly(root = ROOT, ref) {
  const errors = [];
  const notes = [];
  if (typeof ref !== 'string' || !SAFE_REF.test(ref)) {
    return { ok: false, errors: [`${JSON.stringify(ref)} is not a valid git ref`], notes, files: [] };
  }
  if (!git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).ok) {
    return { ok: false, errors: [`base ref ${ref} not found; fetch it first (git fetch --depth=1 origin <base-branch>)`], notes, files: [] };
  }
  const headDir = join(root, BASELINE_DIR);
  const headNames = existsSync(headDir) ? readdirSync(headDir).filter((n) => n.endsWith('.json')) : [];
  const tree = git(root, ['ls-tree', '--name-only', ref, `${BASELINE_DIR}/`]);
  const baseNames = tree.ok ? tree.stdout.split('\n').filter((n) => n.endsWith('.json')).map((n) => n.slice(BASELINE_DIR.length + 1)) : [];
  const names = [...new Set([...headNames, ...baseNames])].sort();
  for (const name of names) {
    const rel = `${BASELINE_DIR}/${name}`;
    const inHead = headNames.includes(name);
    const inBase = baseNames.includes(name);
    if (!inHead) {
      notes.push(`${rel} was deleted relative to ${ref}`);
      continue;
    }
    if (!inBase) {
      notes.push(`${rel} is new relative to ${ref}: introduction of a baseline, review its entries by hand`);
      const headDoc = parse(readFileSync(join(root, rel), 'utf8'), `head ${rel}`, errors);
      if (headDoc && !Array.isArray(headDoc.findings)) errors.push(`head ${rel} has no findings array`);
      continue;
    }
    const show = git(root, ['show', `${ref}:${rel}`]);
    if (!show.ok) {
      errors.push(`cannot read ${rel} at ${ref}: ${show.stderr.trim()}`);
      continue;
    }
    const before = errors.length;
    const baseDoc = parse(show.stdout, `base ${rel}`, errors);
    const headDoc = parse(readFileSync(join(root, rel), 'utf8'), `head ${rel}`, errors);
    if (errors.length > before || !baseDoc || !headDoc) continue;
    if (!Array.isArray(headDoc.findings)) {
      errors.push(`head ${rel} has no findings array`);
      continue;
    }
    const problems = shapeProblems(rel, name, baseDoc, headDoc);
    if (problems.length > 0) {
      errors.push(...problems);
      continue;
    }
    for (const g of gained(baseDoc, headDoc, GATE_KEYS[name.replace(/\.json$/, '')].key)) {
      const label = g.array === 'findings' ? 'gained' : `${g.array} gained`;
      const count = g.added.length;
      errors.push(`${rel} ${label} ${count} ${count === 1 ? 'entry' : 'entries'} vs ${ref}: ${g.added.join('; ')}. A baseline may only shrink; fix the code or ask the baseline owner to approve growth.`);
    }
  }
  return { ok: errors.length === 0, errors, notes, files: names.map((n) => `${BASELINE_DIR}/${n}`) };
}

function main(argv) {
  const { root, values } = parseArgs(argv.slice(2), { values: ['baseline-base'] });
  const ref = values.get('baseline-base');
  if (ref === undefined) throw new UsageError('--baseline-base is required (a git ref such as origin/main)');
  const res = checkBaselinePruneOnly(root, ref);
  for (const n of res.notes) console.log(`NOTE ${n}`);
  if (res.ok) {
    console.log(`PASS baseline-prune-only: ${res.files.length} baseline files checked, none grew vs ${ref}${res.notes.length > 0 ? ` (${res.notes.length} noted above)` : ''}`);
    return 0;
  }
  console.log(`FAIL baseline-prune-only: ${res.errors.length} problems`);
  for (const e of res.errors) console.log(`  ${e}`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runMain(main, process.argv);
}
