// Repository walker for the structural gates: never follows symlinks.
// tools/lib/walk.mjs uses statSync, which follows links: a link to a directory outside the repo is read and
// scanned, a link loop recurses until the OS stops it, and a dangling link throws. The gates must be able to
// run on untrusted PR content, so links are skipped (files, directories and the start directory itself).
import { lstatSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const SKIP = new Set(['.git', 'node_modules', 'dist', 'coverage', '.vite', 'playwright-report', 'test-results', 'target']);

/** Recursively lists regular files under dir whose path matches the predicate. Symlinks are skipped. */
export function walkFiles(dir, predicate = () => true, out = []) {
  let entries;
  try {
    if (lstatSync(dir).isSymbolicLink()) return out;
    entries = readdirSync(dir, { withFileTypes: true });
  } catch { return out; }
  for (const entry of entries) {
    if (SKIP.has(entry.name) || entry.isSymbolicLink()) continue;
    const p = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(p, predicate, out);
    else if (entry.isFile() && predicate(p)) out.push(p);
  }
  return out;
}

/**
 * Lists symlinks (file or directory links, never followed) under dir as POSIX paths relative to `root`.
 * A link inside a scanned tree hides code from the ratchets while TypeScript and the bundler still resolve it, so
 * the scanning gates report any link instead of skipping it silently.
 */
export function findSymlinks(dir, root = dir, out = []) {
  let entries;
  try {
    if (lstatSync(dir).isSymbolicLink()) { out.push(relative(root, dir).split(sep).join('/')); return out; }
    entries = readdirSync(dir, { withFileTypes: true });
  } catch { return out; }
  for (const entry of entries) {
    if (SKIP.has(entry.name)) continue;
    const p = join(dir, entry.name);
    if (entry.isSymbolicLink()) out.push(relative(root, p).split(sep).join('/'));
    else if (entry.isDirectory()) findSymlinks(p, root, out);
  }
  return out.sort();
}
