#!/usr/bin/env node
// Dependency-direction check (ADR-0002, ADR-0016): packages import only lower layers;
// cross-module imports inside a package go through the target module's index.ts;
// '@classrup/<pkg>/<subpath>' must be a subpath declared in <pkg>/package.json "exports".
import { existsSync, readFileSync } from 'node:fs';
import { join, relative, dirname, resolve } from 'node:path';
import { ROOT } from '../specgen/model.mjs';
import { walk } from '../lib/walk.mjs';
import { isSubpathDeclared } from '../lib/exports.mjs';

export const LAYERS = {
  kernel: 0,
  security: 1, privacy: 1, platform: 1, i18n: 1, governance: 1,
  identity: 2, commerce: 2, discovery: 2, comms: 2, notify: 2, moderation: 2, federation: 2,
  bazaar: 3, mutiny: 3, services: 3, auctions: 3, rentals: 3, blindmatch: 3,
  'protocol-port': 3, // app-side port for the ClassRupted protocol (SDK substitution boundary)
  vault: 4, // composition root for the browser vault runtime (and multi-vault tests)
};
// Module specifiers: `import|export ... from 'x'`, side-effect `import 'x'`, dynamic `import('x')` and `require('x')`
// (also TS `import a = require('x')`). Method calls such as `loader.require('x')` are not specifiers; template-literal
// specifiers cannot be resolved statically and are not scanned.
const IMPORT = /\b(?:import|export)\b[^'"]*?\bfrom\s*['"]([^'"]+)['"]|(?<![\w$.])(?:import\s*\(\s*|import\s*|require\s*\(\s*)['"]([^'"]+)['"]/g;

/** Returns the module directory (packages/<pkg>/src/<sub>/<mod>) containing file, or null. */
function moduleDir(file, root) {
  // Module dirs are packages/<pkg>/src/<subfeature>/<module>/ (directory, not file); the kernel has no spec-module layout.
  const m = /^(packages\/(?!kernel\/)[^/]+\/src\/[^/]+\/[^/]+)\//.exec(relative(root, file));
  return m ? m[1] : null;
}

/**
 * Reads packages/<dir>/package.json. Returns { exports } for a parseable manifest, or { problem } when the manifest
 * is missing or not valid JSON (the gate then cannot verify the package's subpaths, which is an error, not a skip).
 */
function readManifest(root, dir) {
  const rel = `packages/${dir}/package.json`;
  const pj = join(root, rel);
  if (!existsSync(pj)) return { problem: `${rel} is missing` };
  try { return { exports: JSON.parse(readFileSync(pj, 'utf8')).exports }; }
  catch (e) { return { problem: `${rel} is not valid JSON (${e.message})` }; }
}

export function check(root = ROOT) {
  const errors = [];
  const manifests = new Map();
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
          if (!manifests.has(target)) manifests.set(target, readManifest(root, target));
          const manifest = manifests.get(target);
          if (manifest.problem) errors.push(`${rel}: ${spec} cannot be verified: ${manifest.problem}`);
          else if (!isSubpathDeclared(manifest.exports, sub)) errors.push(`${rel}: ${spec} is not a declared export of @classrup/${target} (package.json "exports")`);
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
