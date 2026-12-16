#!/usr/bin/env node
// Ratchet: flags DEFINITIONS of protocol primitives (canonical JSON, Ed25519 WebCrypto verify,
// base64url codecs, sha256 helpers, did:key codecs, minor-unit money grammar) in non-test sources.
// Existing findings live in planning/compliance/baselines/dup-protocol.json. New findings fail;
// baseline entries whose definition vanished also fail, so the baseline only shrinks.
// Known gap: only named declarations and named const regex literals are seen. Inline regexes (for
// example zod .regex(/.../) in the money grammar) are not detected, so minor-unit grammar currently
// yields no findings. Tracked as DIV-07 in planning/compliance/compliance-matrix.json.
// Usage: node tools/contracts/dup-protocol.mjs [--update-baseline] [--root <dir>]
import { readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { walk } from '../lib/walk.mjs';
import { ROOT } from './matrix.mjs';
import { readBaseline, writeBaseline, ratchet } from './baseline.mjs';

export const BASELINE_PATH = 'planning/compliance/baselines/dup-protocol.json';

const NAME_KINDS = [
  ['canonical-json', /^(canonical(Json|JSON)\w*|canonicalize\w*|jcs\w*|strictCanonical\w*|stableStringify\w*)$/i],
  ['base64url-codec', /base64url|b64url/i],
  ['sha256-helper', /sha256/i],
  ['did-key-codec', /did_?key/i],
];
const FUNCTION_DECL = /(?:^|\n)[ \t]*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g;
const CONST_FN_DECL = /(?:^|\n)[ \t]*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*(?:async\s+)?(?:function\b|\(|[A-Za-z_$][\w$]*\s*=>)/g;
const CONST_REGEX_DECL = /(?:^|\n)[ \t]*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*\/[^\n]+\//g;
const WEBCRYPTO_ED25519_VERIFY = /subtle\.verify\s*\(/g;

const isInScope = (rel) => (
  (/^packages\/[^/]+\/src\/.+\.ts$/.test(rel) || /^apps\/pwa\/src\/.+\.ts$/.test(rel))
  && !/\.(test|spec)\.ts$|\.d\.ts$/.test(rel)
  && !/(^|\/)(test|__tests__)\//.test(rel)
);

/** Lists non-test .ts sources that the scan covers, as repo-relative POSIX paths. */
function scopedFiles(root) {
  return walk(join(root, 'packages'), () => true)
    .concat(walk(join(root, 'apps', 'pwa', 'src'), () => true))
    .map((abs) => relative(root, abs).split(sep).join('/'))
    .filter(isInScope)
    .sort();
}

/** Returns the findings for one file's text: { file, kind, symbol }. */
export function scanText(file, text) {
  const decls = [];
  for (const re of [FUNCTION_DECL, CONST_FN_DECL]) {
    for (const m of text.matchAll(re)) decls.push({ index: m.index, name: m[1] });
  }
  decls.sort((a, b) => a.index - b.index);
  const out = new Map();
  const add = (kind, symbol) => out.set(`${file}|${kind}|${symbol}`, { file, kind, symbol });
  for (const d of decls) {
    const hit = NAME_KINDS.find(([, re]) => re.test(d.name));
    if (hit) add(hit[0], d.name);
  }
  for (const m of text.matchAll(CONST_REGEX_DECL)) {
    if (/minor/i.test(m[1])) add('minor-unit-money-regex', m[1]);
  }
  if (/Ed25519/.test(text)) {
    for (const m of text.matchAll(WEBCRYPTO_ED25519_VERIFY)) {
      const enclosing = decls.filter((d) => d.index <= m.index).pop();
      add('ed25519-webcrypto-verify', enclosing ? enclosing.name : '<module>');
    }
  }
  return [...out.values()];
}

/** Scans the repository (or a temp root) and returns every finding, sorted by key. */
export function scanDuplicates(root = ROOT) {
  const findings = [];
  for (const file of scopedFiles(root)) {
    findings.push(...scanText(file, readFileSync(join(root, file), 'utf8')));
  }
  return findings.sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
}

export const keyOf = (f) => `${f.file}|${f.kind}|${f.symbol}`;

/** Runs the ratchet. update=true rewrites the baseline from the current scan. */
export function runDupProtocol(root = ROOT, { update = false } = {}) {
  const findings = scanDuplicates(root);
  const path = join(root, BASELINE_PATH);
  if (update) {
    writeBaseline(path, 'dup-protocol', findings);
    return { ok: true, count: findings.length, added: [], vanished: [], updated: true };
  }
  const baseline = readBaseline(path);
  const { added, vanished } = ratchet(findings, baseline, keyOf);
  return { ok: added.length === 0 && vanished.length === 0, count: findings.length, added, vanished, updated: false };
}

function main(argv) {
  const args = argv.slice(2);
  const rootIdx = args.indexOf('--root');
  const root = rootIdx >= 0 ? args[rootIdx + 1] : ROOT;
  const res = runDupProtocol(root, { update: args.includes('--update-baseline') });
  if (res.updated) {
    console.log(`PASS dup-protocol: baseline updated with ${res.count} findings`);
    return 0;
  }
  if (res.ok) {
    console.log(`PASS dup-protocol: ${res.count} findings match baseline`);
    return 0;
  }
  console.log(`FAIL dup-protocol: ${res.count} findings`);
  for (const f of res.added) console.log(`  new duplicate definition: ${f.file} ${f.kind} ${f.symbol}`);
  for (const f of res.vanished) console.log(`  baseline entry no longer found (remove it via --update-baseline): ${f.file} ${f.kind} ${f.symbol}`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv);
}
