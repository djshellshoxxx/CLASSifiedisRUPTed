#!/usr/bin/env node
// Ratchet: flags DEFINITIONS of protocol primitives (canonical JSON, Ed25519 WebCrypto verify,
// base64url codecs, sha256 helpers, did:key codecs, minor-unit money grammar) in non-test sources.
// Existing findings live in planning/compliance/baselines/dup-protocol.json. New findings fail;
// baseline entries whose definition vanished also fail, so the baseline only shrinks.
// Detected shapes: function declarations (incl. export default, async, generator), const arrow and
// generic-arrow functions, pure alias assignments of a protocol name, object/class method shorthand,
// `export { local as name }`, and subtle.verify calls in files that mention Ed25519 (case-insensitive,
// tolerant of whitespace and bracket access). Scanned: .ts .tsx .mts .js .mjs under packages/*/src and
// apps/pwa/src, excluding test and spec files and .d.ts.
// Excluded: EXCLUDED_PATHS (independent test oracles), recorded in the baseline with a reason.
// Known gap: inline regex literals are not seen (for example zod .regex(/.../) in the money grammar),
// so minor-unit grammar only yields findings for a named const regex. Tracked as DIV-07 in
// planning/compliance/compliance-matrix.json. Name-based heuristic: it cannot prove two definitions
// are semantically equal and cannot see indirect re-implementations under unrelated names.
// Usage: node tools/contracts/dup-protocol.mjs [--update-baseline] [--root <dir>]
import { readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, runMain } from './args.mjs';
import { walkFiles, findSymlinks } from './walk.mjs';
import { ROOT } from './matrix.mjs';
import { readBaseline, writeBaseline, ratchet } from './baseline.mjs';

export const BASELINE_PATH = 'planning/compliance/baselines/dup-protocol.json';

/** Source paths the scan deliberately skips. Matched as a path prefix (directory with trailing slash). */
export const EXCLUDED_PATHS = [{
  path: 'packages/protocol-port/src/oracles/',
  reason: 'Independent test oracles: they re-implement protocol primitives on purpose so the port conformance suite is not circular. Must not be ratcheted as duplicates.',
}];

const NAME_KINDS = [
  ['canonical-json', /^(canonical(Json|JSON)\w*|canonicalize\w*|jcs\w*|strictCanonical\w*|stableStringify\w*)$/i],
  ['base64url-codec', /base64url|b64url/i],
  ['sha256-helper', /sha256/i],
  ['did-key-codec', /did_?key/i],
];
const FUNCTION_DECL = /(?:^|\n)[ \t]*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/g;
const CONST_FN_DECL = /(?:^|\n)[ \t]*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*(?:async\s+)?(?:function\b|<[^>\n]*>\s*\(|\(|[A-Za-z_$][\w$]*\s*=>)/g;
const METHOD_DECL = /(?:^|\n)[ \t]+(?:async\s+)?(?!(?:if|for|while|switch|catch|return|function|with)\b)([A-Za-z_$][\w$]*)\s*(?:<[^>\n]*>)?\s*\([^)\n]*\)\s*(?::[^{\n]+)?\{/g;
const ALIAS_DECL = /(?:^|\n)[ \t]*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*([A-Za-z_$][\w$]*)\s*;/g;
// Only local renames count: `export { impl as name }` without `from`. Plain re-exports are not definitions.
// `[^{}]*` (not `[^}]*`): an export list holds no braces, and the narrower class keeps the scan linear when a file
// has many unterminated `export {` lines (each attempt used to run to end of file).
const EXPORT_LIST = /(?:^|\n)[ \t]*export\s*\{([^{}]*)\}(?!\s*from\b)/g;
const CONST_REGEX_DECL = /(?:^|\n)[ \t]*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*\/[^\n]+\//g;
const WEBCRYPTO_ED25519_VERIFY = /subtle\s*\.\s*verify\s*\(|subtle\s*\[\s*['"]verify['"]\s*\]\s*\(/g;

const SOURCE_EXT = /\.(ts|tsx|mts|js|mjs)$/;
const isExcluded = (rel) => EXCLUDED_PATHS.some((e) => rel.startsWith(e.path));
const isInScope = (rel) => (
  (/^packages\/[^/]+\/src\/.+$/.test(rel) || /^apps\/pwa\/src\/.+$/.test(rel))
  && SOURCE_EXT.test(rel)
  && !/\.(test|spec)\.(ts|tsx|mts|js|mjs)$|\.d\.ts$/.test(rel)
  && !/(^|\/)(test|__tests__)\//.test(rel)
  && !isExcluded(rel)
);

/** Lists non-test .ts sources that the scan covers, as repo-relative POSIX paths. */
function scopedFiles(root) {
  return walkFiles(join(root, 'packages'), () => true)
    .concat(walkFiles(join(root, 'apps', 'pwa', 'src'), () => true))
    .map((abs) => relative(root, abs).split(sep).join('/'))
    .filter(isInScope)
    .sort();
}

/** Returns the findings for one file's text: { file, kind, symbol }. */
export function scanText(file, text) {
  const decls = [];
  for (const re of [FUNCTION_DECL, CONST_FN_DECL, METHOD_DECL]) {
    for (const m of text.matchAll(re)) decls.push({ index: m.index, name: m[1] });
  }
  decls.sort((a, b) => a.index - b.index);
  const out = new Map();
  const add = (kind, symbol) => out.set(`${file}|${kind}|${symbol}`, { file, kind, symbol });
  const kindOf = (name) => NAME_KINDS.find(([, re]) => re.test(name))?.[0];
  for (const d of decls) {
    const kind = kindOf(d.name);
    if (kind) add(kind, d.name);
  }
  // Pure aliases: const local = protocolName;  (the alias itself is the definition)
  for (const m of text.matchAll(ALIAS_DECL)) {
    const kind = kindOf(m[2]);
    if (kind) add(kind, m[1]);
  }
  // export { impl as protocolName }: the exported name is the definition
  for (const m of text.matchAll(EXPORT_LIST)) {
    for (const part of m[1].split(',')) {
      const [local, exported] = part.trim().split(/\s+as\s+/);
      if (!exported || local === exported) continue;
      const kind = kindOf(exported);
      if (kind) add(kind, exported);
    }
  }
  for (const m of text.matchAll(CONST_REGEX_DECL)) {
    if (/minor/i.test(m[1])) add('minor-unit-money-regex', m[1]);
  }
  if (/ed25519/i.test(text)) {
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
  const symlinks = [...findSymlinks(join(root, 'packages'), root), ...findSymlinks(join(root, 'apps', 'pwa', 'src'), root)];
  const path = join(root, BASELINE_PATH);
  if (update) {
    writeBaseline(path, 'dup-protocol', findings, { excluded_paths: EXCLUDED_PATHS });
    return { ok: symlinks.length === 0, count: findings.length, added: [], vanished: [], symlinks, updated: true };
  }
  const baseline = readBaseline(path);
  const { added, vanished } = ratchet(findings, baseline, keyOf);
  return { ok: added.length === 0 && vanished.length === 0 && symlinks.length === 0, count: findings.length, added, vanished, symlinks, updated: false };
}

function main(argv) {
  const { root, flags } = parseArgs(argv.slice(2), { flags: ['update-baseline'] });
  const res = runDupProtocol(root, { update: flags.has('update-baseline') });
  if (res.updated) {
    console.log(`PASS dup-protocol: baseline updated with ${res.count} findings`);
    return 0;
  }
  if (res.ok) {
    console.log(`PASS dup-protocol: ${res.count} findings match baseline`);
    return 0;
  }
  console.log(`FAIL dup-protocol: ${res.count} findings`);
  for (const l of res.symlinks) console.log(`  symlink under a scanned tree (hides code from the scan): ${l}`);
  for (const f of res.added) console.log(`  new duplicate definition: ${f.file} ${f.kind} ${f.symbol}`);
  for (const f of res.vanished) console.log(`  baseline entry no longer found (remove it via --update-baseline): ${f.file} ${f.kind} ${f.symbol}`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runMain(main, process.argv);
}
