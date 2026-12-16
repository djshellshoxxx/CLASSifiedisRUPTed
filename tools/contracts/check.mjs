#!/usr/bin/env node
// Runs every protocol structural gate and prints PASS/FAIL per gate. Exit 1 on any failure.
// Usage: node tools/contracts/check.mjs [--json] [--root <dir>]
import { pathToFileURL } from 'node:url';
import { rootArg, runMain } from './args.mjs';
import { ROOT, loadMatrix, validateMatrix } from './matrix.mjs';
import { checkReport } from './report.mjs';
import { runDupProtocol } from './dup-protocol.mjs';
import { runAppBoundary } from './app-boundary.mjs';
import { checkVectors, listVectorFiles } from './vectors.mjs';
import { runDocCitations } from './doc-citations.mjs';

export const BANNER = 'PROTOCOL STRUCTURAL GATES -- passing does NOT prove behavioural protocol compliance; see planning/compliance/compliance-matrix.json';

function gate(name, fn) {
  try {
    return { name, ...fn() };
  } catch (err) {
    return { name, ok: false, count: 0, errors: [`gate threw: ${err.message}`] };
  }
}

/** Runs all six gates against root and returns their results. */
export function runAllGates(root = ROOT) {
  return [
    gate('matrix', () => {
      const m = loadMatrix(root);
      const errors = validateMatrix(m, { root });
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
      ];
      return { ok: res.ok, count: res.count, errors };
    }),
    gate('app-boundary', () => {
      const res = runAppBoundary(root);
      const errors = [
        ...res.added.map((f) => `new deep import: ${f.file} ${f.specifier}`),
        ...res.vanished.map((f) => `baseline entry no longer found: ${f.file} ${f.specifier}`),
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
  ];
}

function main(argv) {
  const args = argv.slice(2);
  const root = rootArg(args);
  const gates = runAllGates(root);
  const ok = gates.every((g) => g.ok);
  if (args.includes('--json')) {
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
