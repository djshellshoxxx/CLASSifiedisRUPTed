#!/usr/bin/env node
// Integrity gate for shared test vectors: every file in the vector directories must be pinned by
// sha256 in tests/fixtures/MANIFEST.json, and every pinned basename must be referenced by at least
// one test, spec or Python file. Changing a vector without regenerating the manifest fails.
// Usage: node tools/contracts/vectors.mjs [--write] [--root <dir>]
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { walk } from '../lib/walk.mjs';
import { ROOT } from './matrix.mjs';

export const MANIFEST_PATH = 'tests/fixtures/MANIFEST.json';
export const VECTOR_DIRS = ['tests/fixtures/federation', 'packages/commerce/test/vectors'];
const REFERENCE_SCOPE = ['tests', 'packages', 'apps', 'tools'];
const REFERENCER = /\.(test|spec)\.[cm]?[jt]sx?$|\.py$/;

const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

/** Repo-relative POSIX paths of every regular file in the vector directories. */
export function listVectorFiles(root = ROOT) {
  const out = [];
  for (const dir of VECTOR_DIRS) {
    const abs = join(root, dir);
    if (!existsSync(abs)) continue;
    for (const name of readdirSync(abs)) {
      if (statSync(join(abs, name)).isFile()) out.push(`${dir}/${name}`);
    }
  }
  return out.sort();
}

/** Builds the manifest object from the current files on disk. */
export function buildManifest(root = ROOT) {
  const files = {};
  for (const rel of listVectorFiles(root)) files[rel] = { sha256: sha256(join(root, rel)) };
  return {
    schema_version: 1,
    description: 'sha256 pins for shared protocol and money test vectors. Regenerate with node tools/contracts/vectors.mjs --write after a deliberate change.',
    files,
  };
}

/** Writes tests/fixtures/MANIFEST.json under root. */
export function writeManifest(root = ROOT) {
  writeFileSync(join(root, MANIFEST_PATH), `${JSON.stringify(buildManifest(root), null, 2)}\n`);
}

function referencedBasenames(root) {
  const corpus = [];
  for (const dir of REFERENCE_SCOPE) {
    const abs = join(root, dir);
    if (!existsSync(abs)) continue;
    for (const p of walk(abs, (f) => REFERENCER.test(f))) corpus.push(readFileSync(p, 'utf8'));
  }
  return corpus;
}

/** Returns a list of error strings (empty when the vectors match the manifest). */
export function checkVectors(root = ROOT) {
  const manifestAbs = join(root, MANIFEST_PATH);
  if (!existsSync(manifestAbs)) return [`manifest missing: ${MANIFEST_PATH}`];
  const manifest = JSON.parse(readFileSync(manifestAbs, 'utf8'));
  const pinned = manifest.files ?? {};
  const errors = [];
  for (const rel of listVectorFiles(root)) {
    if (!(rel in pinned)) errors.push(`unmanifested vector file: ${rel} (run node tools/contracts/vectors.mjs --write)`);
  }
  const corpus = referencedBasenames(root);
  for (const [rel, pin] of Object.entries(pinned)) {
    const abs = join(root, rel);
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      errors.push(`manifest entry missing on disk: ${rel}`);
      continue;
    }
    const actual = sha256(abs);
    if (actual !== pin.sha256) errors.push(`sha256 changed for ${rel}: manifest ${pin.sha256} actual ${actual}`);
    const base = basename(rel);
    if (!corpus.some((text) => text.includes(base))) {
      errors.push(`vector ${rel} is not referenced by any test, spec or py file (basename ${base})`);
    }
  }
  return errors;
}

function main(argv) {
  const args = argv.slice(2);
  const rootIdx = args.indexOf('--root');
  const root = rootIdx >= 0 ? args[rootIdx + 1] : ROOT;
  if (args.includes('--write')) {
    writeManifest(root);
    console.log(`wrote ${MANIFEST_PATH} with ${listVectorFiles(root).length} files`);
    return 0;
  }
  const errors = checkVectors(root);
  if (errors.length === 0) {
    console.log(`PASS vectors: ${listVectorFiles(root).length} files match ${MANIFEST_PATH}`);
    return 0;
  }
  console.log(`FAIL vectors: ${errors.length} problems`);
  for (const e of errors) console.log(`  ${e}`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv);
}
