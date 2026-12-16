#!/usr/bin/env node
// Dependency-direction check (ADR-0002, ADR-0016): packages import only lower layers;
// cross-module imports inside a package go through the target module's index.ts;
// '@classrup/<pkg>/<subpath>' must be a subpath declared in <pkg>/package.json "exports".
import { existsSync, readFileSync } from 'node:fs';
import { join, relative, dirname, resolve } from 'node:path';
import { ROOT } from '../specgen/model.mjs';
import { walk } from '../lib/walk.mjs';

export const LAYERS = {
  kernel: 0,
  security: 1, privacy: 1, platform: 1, i18n: 1, governance: 1,
  identity: 2, commerce: 2, discovery: 2, comms: 2, notify: 2, moderation: 2, federation: 2,
  bazaar: 3, mutiny: 3, services: 3, auctions: 3, rentals: 3, blindmatch: 3,
  'protocol-port': 3, // app-side port for the ClassRupted protocol (SDK substitution boundary)
  vault: 4, // composition root for the browser vault runtime (and multi-vault tests)
};
const IMPORT = /(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

/** Returns the module directory (packages/<pkg>/src/<sub>/<mod>) containing file, or null. */
function moduleDir(file, root) {
  // Module dirs are packages/<pkg>/src/<subfeature>/<module>/ (directory, not file); the kernel has no spec-module layout.
  const m = /^(packages\/(?!kernel\/)[^/]+\/src\/[^/]+\/[^/]+)\//.exec(relative(root, file));
  return m ? m[1] : null;
}

/** Export keys declared by packages/<dir>/package.json ('.' and './sub' entries); empty when there is no exports map. */
function declaredExports(root, dir) {
  const pj = join(root, 'packages', dir, 'package.json');
  if (!existsSync(pj)) return [];
  const exp = JSON.parse(readFileSync(pj, 'utf8')).exports;
  return typeof exp === 'string' ? ['.'] : Object.keys(exp ?? {});
}

/** True when './<sub>' matches a declared export key, exactly or through a single-'*' pattern key. */
function isDeclaredSubpath(keys, sub) {
  const want = `./${sub}`;
  return keys.some((k) => {
    if (k === want) return true;
    const star = k.indexOf('*');
    return star !== -1 && want.startsWith(k.slice(0, star)) && want.endsWith(k.slice(star + 1)) && want.length >= k.length - 1;
  });
}

export function check(root = ROOT) {
  const errors = [];
  const exportsOf = new Map();
  const files = walk(join(root, 'packages'), (p) => /\.(ts|tsx|mts)$/.test(p));
  for (const f of files) {
    const rel = relative(root, f); const pkg = rel.split('/')[1];
    const layer = LAYERS[pkg];
    if (layer === undefined) { errors.push(`${rel}: package ${pkg} has no layer in tools/deps/deps.mjs`); continue; }
    const src = readFileSync(f, 'utf8');
    for (const m of src.matchAll(IMPORT)) {
      const spec = m[1] || m[2];
      if (spec.startsWith('@classrup/')) {
        const [target, ...subParts] = spec.slice('@classrup/'.length).split('/');
        const sub = subParts.join('/');
        const tl = LAYERS[target];
        if (tl === undefined) errors.push(`${rel}: imports unknown package ${spec}`);
        else if (target !== pkg && tl >= layer) errors.push(`${rel}: ${pkg} (layer ${layer}) must not import ${target} (layer ${tl})`);
        if (target === pkg) errors.push(`${rel}: import own package by relative path, not ${spec}`);
        else if (tl !== undefined && sub) {
          if (!exportsOf.has(target)) exportsOf.set(target, declaredExports(root, target));
          if (!isDeclaredSubpath(exportsOf.get(target), sub)) errors.push(`${rel}: ${spec} is not a declared export of @classrup/${target} (package.json "exports")`);
        }
      } else if (spec.startsWith('.')) {
        const abs = resolve(dirname(f), spec); const from = moduleDir(f, root); const to = moduleDir(abs, root);
        if (from && to && from !== to && !/\/index\.ts$/.test(spec)) errors.push(`${rel}: cross-module import ${spec} must target ${to}/index.ts`);
        if (relative(root, abs).split('/')[1] !== pkg) errors.push(`${rel}: relative import escapes package: ${spec}`);
      } else if (spec.startsWith('node:') && pkg !== 'kernel' && !/\.test\.ts$/.test(f)) {
        errors.push(`${rel}: node: imports are allowed only in kernel Node adapters and tests (ADR-0016 isomorphic core)`);
      }
    }
  }
  return errors;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const errors = check();
  for (const e of errors) console.log(`ERROR ${e}`);
  console.log(`dependency check: ${errors.length} errors`);
  process.exit(errors.length ? 1 : 0);
}
