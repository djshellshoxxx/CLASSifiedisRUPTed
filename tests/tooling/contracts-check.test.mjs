import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { runAllGates, BANNER } from '../../tools/contracts/check.mjs';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const SCRIPT = join(REPO, 'tools/contracts/check.mjs');

test('runner reports five named gates and the real repository passes all of them', () => {
  const gates = runAllGates(REPO);
  assert.deepEqual(gates.map((g) => g.name), ['matrix', 'report', 'dup-protocol', 'app-boundary', 'vectors', 'doc-citations']);
  for (const g of gates) assert.equal(g.ok, true, `${g.name}: ${g.errors.join('; ')}`);
});

test('runner fails closed on an empty root (no matrix, no manifest)', () => {
  const root = mkdtempSync(join(tmpdir(), 'contracts-check-'));
  try {
    const gates = runAllGates(root);
    assert.equal(gates.find((g) => g.name === 'matrix').ok, false);
    assert.equal(gates.find((g) => g.name === 'vectors').ok, false);
    assert.equal(gates.every((g) => g.ok), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('CLI exits 0 on the real repository and prints the structural-gates banner', () => {
  const res = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.ok(res.stdout.includes(BANNER));
  assert.match(res.stdout, /RESULT: PASS \(6\/6 gates\)/);
});

test('CLI --json emits machine-readable gate results', () => {
  const res = spawnSync(process.execPath, [SCRIPT, '--json'], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.banner, BANNER);
  assert.equal(out.gates.length, 6);
});
