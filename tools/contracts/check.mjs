#!/usr/bin/env node
// Runs every protocol structural gate and prints PASS/FAIL per gate. Exit 1 on any failure.
// Usage: node tools/contracts/check.mjs [--json] [--root <dir>] [--baseline-base=<ref>]
// --baseline-base=<ref> adds the baseline-prune-only gate: no ratchet baseline may gain an entry vs <ref>.
import { pathToFileURL } from 'node:url';
import { parseArgs, runMain } from './args.mjs';
import { ROOT, loadMatrix, validateCoverage, validateMatrix } from './matrix.mjs';
import { checkReport } from './report.mjs';
import { runDupProtocol } from './dup-protocol.mjs';
import { runAppBoundary } from './app-boundary.mjs';
import { checkVectors, listVectorFiles } from './vectors.mjs';
import { runDocCitations } from './doc-citations.mjs';
import { scanPortBarrel } from './port-barrel.mjs';
import { checkBaselinePruneOnly } from './baseline-prune.mjs';

export const BANNER = 'PROTOCOL STRUCTURAL GATES -- passing does NOT prove behavioural protocol compliance; see planning/compliance/compliance-matrix.json';

function gate(name, fn) {
  try {
    return { name, ...fn() };
  } catch (err) {
    return { name, ok: false, count: 0, errors: [`gate threw: ${err.message}`] };
  }
}

/**
 * Runs every gate against root and returns their results: matrix (row validation plus contract-bullet coverage),
 * report, dup-protocol, app-boundary, vectors, doc-citations and port-barrel. With baselineBase set, a final
 * baseline-prune-only gate fails when a ratchet baseline gained an entry vs that git ref.
 */
export function runAllGates(root = ROOT, { baselineBase = null } = {}) {
  const gates = [
    gate('matrix', () => {
      const m = loadMatrix(root);
      const errors = [...validateMatrix(m, { root }), ...validateCoverage(m, { root }).errors];
      return { ok: errors.length === 0, count: m.entries.length, errors };
    }),
    gate('report', () => {
      const res = checkReport(root);
      return { ok: res.ok, count: 1, errors: res.ok ? [] : [res.message] };
    }),
    gate('dup-protocol', () => {
      const res = runDupProtocol(root);
      const errors = [
        ...res.added.map((f) => `new duplicate definition: ${f.file} ${f.kind} ${f.symbol}`),
        ...res.vanished.map((f) => `baseline entry no longer found: ${f.file} ${f.kind} ${f.symbol}`),
        ...res.symlinks.map((l) => `symlink under a scanned tree: ${l}`),
        ...(res.excludedMismatch ? ['baseline excluded_paths differs from EXCLUDED_PATHS'] : []),
      ];
      return { ok: res.ok, count: res.count, errors };
    }),
    gate('app-boundary', () => {
      const res = runAppBoundary(root);
      const errors = [
        ...res.added.map((f) => `new deep import: ${f.file} ${f.specifier}`),
        ...res.vanished.map((f) => `baseline entry no longer found: ${f.file} ${f.specifier}`),
        ...res.symlinks.map((l) => `symlink under apps/: ${l}`),
      ];
      return { ok: res.ok, count: res.count, errors };
    }),
    gate('vectors', () => {
      const errors = checkVectors(root);
      return { ok: errors.length === 0, count: listVectorFiles(root).length, errors };
    }),
    gate('doc-citations', () => {
      const res = runDocCitations(root);
      const errors = res.failures.map((f) => `${f.doc}:${f.line} ${f.citation} -> ${f.reason}`);
      return { ok: res.ok, count: res.count, errors };
    }),
    gate('port-barrel', () => {
      const res = scanPortBarrel(root);
      return { ok: res.ok, count: res.count, errors: res.errors };
    }),
  ];
  if (baselineBase !== null) {
    gates.push(gate('baseline-prune-only', () => {
      const res = checkBaselinePruneOnly(root, baselineBase);
      return { ok: res.ok, count: res.files.length, errors: res.errors };
    }));
  }
  return gates;
}

function main(argv) {
  const { root, flags, values } = parseArgs(argv.slice(2), { flags: ['json'], values: ['baseline-base'] });
  const gates = runAllGates(root, { baselineBase: values.get('baseline-base') ?? null });
  const ok = gates.every((g) => g.ok);
  if (flags.has('json')) {
    console.log(JSON.stringify({ banner: BANNER, ok, gates }, null, 2));
  } else {
    console.log(BANNER);
    for (const g of gates) {
      console.log(`${g.ok ? 'PASS' : 'FAIL'} ${g.name} (${g.count})`);
      for (const e of g.errors) console.log(`  - ${e}`);
    }
    console.log(`RESULT: ${ok ? 'PASS' : 'FAIL'} (${gates.filter((g) => g.ok).length}/${gates.length} gates)`);
  }
  return ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runMain(main, process.argv);
}
