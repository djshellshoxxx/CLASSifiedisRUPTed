// Shared ratchet helpers for the protocol structural gates.
// A ratchet fails on NEW findings and on VANISHED baseline entries, so the baseline can only shrink
// unless someone regenerates it deliberately with --update-baseline.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** Reads a baseline JSON file; a missing file is an empty baseline. */
export function readBaseline(path) {
  if (!existsSync(path)) return { schema_version: 1, findings: [] };
  const data = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(data.findings)) throw new Error(`baseline ${path} has no findings array`);
  return data;
}

/** Writes a baseline JSON file (stable formatting, trailing newline). */
export function writeBaseline(path, gate, findings, extra = {}) {
  mkdirSync(dirname(path), { recursive: true });
  const body = { schema_version: 1, gate, ...extra, findings };
  writeFileSync(path, `${JSON.stringify(body, null, 2)}\n`);
}

/** Compares current findings with a baseline. Returns the new and the vanished entries. */
export function ratchet(found, baseline, keyOf) {
  const current = new Map(found.map((f) => [keyOf(f), f]));
  const known = new Set(baseline.findings.map(keyOf));
  const added = [...current.entries()].filter(([k]) => !known.has(k)).map(([, f]) => f);
  const vanished = baseline.findings.filter((f) => !current.has(keyOf(f)));
  return { added, vanished };
}

/** Repo-relative POSIX path. */
export function rel(root, abs) {
  return abs.slice(root.length + 1).split('\\').join('/');
}
