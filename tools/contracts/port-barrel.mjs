#!/usr/bin/env node
// Gate: the protocol-port root barrel must not reach oracles or test-only modules.
// Starting at the package's root entry (package.json exports ".", default src/index.ts), follow every
// relative import and re-export transitively. It is a violation to reach
//   - src/oracles/**            (independent test oracles, including a raw WebCrypto Ed25519 verify),
//   - conformance / differential / mutants / vectors* modules and *.test / *.spec files,
//   - the `./testing` entry (package.json exports "./testing", or src/testing.ts and src/testing/**).
// Test support is allowed only behind the separate `./testing` subpath: that entry is never walked,
// because it is a different entry point and an app that imports only the root never loads it.
// Without this a first app import of '@classrup/protocol-port' bundles PORT_MUTANTS (deliberately forgeable
// verifiers) and the raw WebCrypto verify.
// Limits (name heuristic): type-only imports (`import type`, `export type`) are erased and skipped; inline
// `import { type X }` counts. Non-relative specifiers are not followed. Comments are ignored; a regex literal
// holding an unbalanced quote can desync the scan. Symlinked files are not followed.
// Usage: node tools/contracts/port-barrel.mjs [--root <dir>]
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, runMain } from './args.mjs';
import { ROOT } from './matrix.mjs';
import { strippedReadings } from './strip-comments.mjs';

export const PORT_PACKAGE = 'packages/protocol-port';
const EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.json'];
const TS_FOR_JS = { '.js': ['.ts', '.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] };
const TEST_ONLY_NAME = /^(?:conformance|differential|mutants|vectors)(?:-[A-Za-z0-9-]+)?\.[cm]?[jt]sx?$/;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

/** True for a path relative to the package src dir (or a bare name) that is test-only by this gate's rules. */
export function isTestOnlyModule(rel) {
  const parts = String(rel).split('/');
  const name = parts.at(-1);
  if (parts.slice(0, -1).includes('oracles')) return true;
  if (parts[0] === 'testing' || /^testing\.[cm]?[jt]sx?$/.test(parts[0])) return true;
  return TEST_ONLY_NAME.test(name) || TEST_FILE.test(name);
}

const FROM = /\bfrom\s*(['"])([^'"\n]+)\1/g;
const SIDE_EFFECT = /\bimport\s*(['"])([^'"\n]+)\1/g;
const DYNAMIC = /\b(?:import|require)\s*\(\s*(['"])([^'"\n]+)\1/g;
const KEYWORD = /\b(?:import|export)\b/g;

function specifiersOfCode(code) {
  const keywords = [...code.matchAll(KEYWORD)].map((m) => m.index);
  const found = [];
  for (const m of code.matchAll(FROM)) {
    // The statement keyword is the nearest import/export before `from`; `import type` / `export type` is erased.
    let lo = 0;
    let hi = keywords.length - 1;
    let at = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (keywords[mid] < m.index) { at = keywords[mid]; lo = mid + 1; } else hi = mid - 1;
    }
    if (at >= 0 && /^(?:import|export)\s+type\b/.test(code.slice(at, at + 24))) continue;
    found.push({ index: m.index, spec: m[2] });
  }
  for (const re of [SIDE_EFFECT, DYNAMIC]) for (const m of code.matchAll(re)) found.push({ index: m.index, spec: m[2] });
  found.sort((a, b) => a.index - b.index);
  return found;
}

/** Runtime module specifiers in a source text, in source order, de-duplicated across both regex/division readings. */
export function importSpecifiers(text) {
  const all = strippedReadings(String(text)).flatMap(specifiersOfCode);
  all.sort((a, b) => a.index - b.index);
  return [...new Set(all.map((f) => f.spec))];
}

/** 'file' for a regular file, 'symlink' for a symbolic link (never followed), null otherwise. */
function kindOf(abs) {
  try {
    const st = lstatSync(abs);
    return st.isFile() ? 'file' : st.isSymbolicLink() ? 'symlink' : null;
  } catch { return null; }
}
const isFile = (abs) => kindOf(abs) === 'file';

/** Resolves a relative specifier to { file } (repo-relative regular file), { symlink }, or null. */
function resolveRelative(root, fromFile, spec) {
  const base = posix.normalize(posix.join(posix.dirname(fromFile), spec));
  const candidates = [base];
  const ext = posix.extname(base);
  for (const alt of TS_FOR_JS[ext] ?? []) candidates.push(base.slice(0, -ext.length) + alt);
  for (const e of EXTENSIONS) candidates.push(base + e);
  for (const e of EXTENSIONS) candidates.push(`${base}/index${e}`);
  for (const c of candidates) {
    const kind = kindOf(join(root, c));
    if (kind === 'file') return { file: c };
    if (kind === 'symlink') return { symlink: c };
  }
  return null;
}

/**
 * Walks the root barrel of the port package under root.
 * Returns { ok, count, entry, violations: [{ file, chain }], errors }. count is the number of files reached.
 */
export function scanPortBarrel(root = ROOT, { pkg = PORT_PACKAGE } = {}) {
  const errors = [];
  const pjPath = join(root, pkg, 'package.json');
  if (!existsSync(pjPath)) return { ok: false, count: 0, entry: null, violations: [], errors: [`${pkg}/package.json not found`] };
  let exportsField = {};
  try {
    exportsField = JSON.parse(readFileSync(pjPath, 'utf8')).exports ?? {};
  } catch (err) {
    return { ok: false, count: 0, entry: null, violations: [], errors: [`${pkg}/package.json is not valid JSON: ${err.message}`] };
  }
  const target = (key) => {
    const v = exportsField?.[key];
    const s = typeof v === 'string' ? v : (v && typeof v === 'object' ? (v.import ?? v.default ?? null) : null);
    return typeof s === 'string' ? posix.normalize(posix.join(pkg, s)) : null;
  };
  const entry = target('.') ?? `${pkg}/src/index.ts`;
  const testingEntry = target('./testing');
  if (!isFile(join(root, entry))) {
    return { ok: false, count: 0, entry, violations: [], errors: [`entry ${entry} not found`] };
  }
  const srcRel = (file) => (file.startsWith(`${pkg}/src/`) ? file.slice(pkg.length + 5) : file.slice(pkg.length + 1));
  const isTestOnly = (file) => file === testingEntry || isTestOnlyModule(srcRel(file));

  const parent = new Map([[entry, null]]);
  const queue = [entry];
  const violations = [];
  const chainOf = (file) => {
    const chain = [];
    for (let f = file; f !== null; f = parent.get(f)) chain.unshift(f);
    return chain;
  };
  for (let i = 0; i < queue.length; i += 1) {
    const file = queue[i];
    if (file !== entry && isTestOnly(file)) {
      violations.push({ file, chain: chainOf(file) });
      continue; // do not expand: the first test-only module on a path is the boundary that leaks
    }
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
    for (const spec of importSpecifiers(readFileSync(join(root, file), 'utf8'))) {
      if (!spec.startsWith('.')) continue;
      const resolved = resolveRelative(root, file, spec);
      if (resolved === null || resolved.symlink) {
        errors.push(resolved === null ? `cannot resolve '${spec}' imported by ${file}` : `cannot resolve '${spec}' imported by ${file}: ${resolved.symlink} is a symlink and symlinks are not followed`);
        continue;
      }
      const next = resolved.file;
      if (!next.startsWith(`${pkg}/`)) continue; // leaves the package: not part of its barrel
      if (parent.has(next)) continue;
      parent.set(next, file);
      queue.push(next);
    }
  }
  violations.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  for (const v of violations) errors.push(`root barrel reaches test-only module ${v.file}: ${v.chain.join(' -> ')}`);
  return { ok: errors.length === 0, count: queue.length, entry, violations, errors };
}

function main(argv) {
  const { root } = parseArgs(argv.slice(2));
  const res = scanPortBarrel(root);
  if (res.ok) {
    console.log(`PASS port-barrel: ${res.count} files reachable from ${res.entry}, none test-only`);
    return 0;
  }
  console.log(`FAIL port-barrel: ${res.errors.length} problems`);
  for (const e of res.errors) console.log(`  ${e}`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runMain(main, process.argv);
}
