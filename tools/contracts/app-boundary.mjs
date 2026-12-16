#!/usr/bin/env node
// Ratchet: apps/** must import packages only through their public entry points.
// Flags relative imports into packages/<pkg>/ other than src/index.ts, and '@classrup/<pkg>/<sub>'
// specifiers whose subpath is not declared in that package's package.json "exports".
// Existing findings live in planning/compliance/baselines/app-boundary.json (only shrinks).
// Usage: node tools/contracts/app-boundary.mjs [--update-baseline] [--root <dir>]
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, runMain } from './args.mjs';
import { walkFiles, findSymlinks } from './walk.mjs';
import { isSubpathDeclared } from '../lib/exports.mjs';
import { ROOT } from './matrix.mjs';
import { readBaseline, writeBaseline, ratchet } from './baseline.mjs';

export const BASELINE_PATH = 'planning/compliance/baselines/app-boundary.json';
// Module specifiers: static import/export-from, dynamic import() and require(). Template literals are not scanned.
const SPEC = /(?:from\s*|import\s*\(\s*|import\s+|require\s*\(\s*)['"]([^'"]+)['"]/g;

export const keyOf = (f) => `${f.file} ${f.specifier}`;

/** Maps package name (e.g. @classrup/kernel) to its directory and package.json "exports" field. */
function packageIndex(root) {
  const index = new Map();
  const dir = join(root, 'packages');
  if (!existsSync(dir)) return index;
  for (const name of readdirSync(dir)) {
    const pj = join(dir, name, 'package.json');
    if (!existsSync(pj)) continue;
    const json = JSON.parse(readFileSync(pj, 'utf8'));
    index.set(json.name, { dir: name, exports: json.exports });
  }
  return index;
}

/** Walks the src dirs under apps/ and returns { findings, stats } (internal; see scanAppBoundary / scanAppBoundaryStats). */
function scan(root) {
  const pkgs = packageIndex(root);
  const files = walkFiles(join(root, 'apps'), (p) => /\.(ts|tsx|mts)$/.test(p) && /\/src\//.test(p))
    .map((abs) => relative(root, abs).split(sep).join('/'))
    .sort();
  const out = new Map();
  const stats = { filesScanned: files.length, specifiers: 0, packageIndexImports: 0 };
  for (const file of files) {
    const text = readFileSync(join(root, file), 'utf8');
    for (const m of text.matchAll(SPEC)) {
      const spec = m[1];
      stats.specifiers += 1;
      let target = null;
      if (spec.startsWith('.')) {
        const resolved = posix.normalize(posix.join(posix.dirname(file), spec));
        const pm = /^packages\/([^/]+)\/(.*)$/.exec(resolved);
        if (pm && pm[2] !== 'src/index.ts') target = `packages/${pm[1]}/${pm[2]}`;
        else if (pm) stats.packageIndexImports += 1;
      } else if (spec.startsWith('@classrup/')) {
        const parts = spec.split('/');
        const pkg = pkgs.get(`${parts[0]}/${parts[1]}`);
        const sub = parts.slice(2).join('/');
        if (pkg && sub && !isSubpathDeclared(pkg.exports, sub)) target = `packages/${pkg.dir}/package.json#exports ./${sub} (undeclared)`;
        else if (pkg && !sub) stats.packageIndexImports += 1;
      }
      if (target) out.set(`${file} ${spec}`, { file, specifier: spec, target });
    }
  }
  const findings = [...out.values()].sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0));
  return { findings, stats };
}

/** Returns the boundary findings for the repository (or temp root), sorted by key. */
export function scanAppBoundary(root = ROOT) {
  return scan(root).findings;
}

/**
 * Scanner coverage: { filesScanned (ts files under apps/<app>/src visited), specifiers (module specifiers parsed),
 * packageIndexImports (specifiers naming a package's public entry: packages/<pkg>/src/index.ts or bare @classrup/<pkg>) }.
 * Lets a zero baseline prove the scanner still sees apps/ instead of passing vacuously.
 */
export function scanAppBoundaryStats(root = ROOT) {
  return scan(root).stats;
}

/** Runs the ratchet. update=true rewrites the baseline from the current scan. */
export function runAppBoundary(root = ROOT, { update = false } = {}) {
  const findings = scanAppBoundary(root);
  const symlinks = findSymlinks(join(root, 'apps'), root);
  const path = join(root, BASELINE_PATH);
  if (update) {
    writeBaseline(path, 'app-boundary', findings);
    return { ok: symlinks.length === 0, count: findings.length, added: [], vanished: [], symlinks, updated: true };
  }
  const { added, vanished } = ratchet(findings, readBaseline(path), keyOf);
  return { ok: added.length === 0 && vanished.length === 0 && symlinks.length === 0, count: findings.length, added, vanished, symlinks, updated: false };
}

function main(argv) {
  const { root, flags } = parseArgs(argv.slice(2), { flags: ['update-baseline'] });
  const res = runAppBoundary(root, { update: flags.has('update-baseline') });
  if (res.updated) {
    console.log(`PASS app-boundary: baseline updated with ${res.count} deep imports`);
    return 0;
  }
  if (res.ok) {
    console.log(`PASS app-boundary: ${res.count} deep imports match baseline`);
    return 0;
  }
  console.log(`FAIL app-boundary: ${res.count} deep imports`);
  for (const l of res.symlinks) console.log(`  symlink under apps/ (hides imports from the scan): ${l}`);
  for (const f of res.added) console.log(`  new deep import: ${f.file} ${f.specifier} -> ${f.target}`);
  for (const f of res.vanished) console.log(`  baseline entry no longer found (regenerate via --update-baseline): ${f.file} ${f.specifier}`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runMain(main, process.argv);
}
