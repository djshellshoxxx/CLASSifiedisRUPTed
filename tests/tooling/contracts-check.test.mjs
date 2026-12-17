import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { runAllGates, BANNER } from '../../tools/contracts/check.mjs';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const SCRIPT = join(REPO, 'tools/contracts/check.mjs');

function put(root, rel, text) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}

test('runner reports seven named gates and the real repository passes all of them', () => {
  const gates = runAllGates(REPO);
  assert.deepEqual(gates.map((g) => g.name), ['matrix', 'report', 'dup-protocol', 'app-boundary', 'vectors', 'doc-citations', 'port-barrel']);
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
  assert.match(res.stdout, /RESULT: PASS \(7\/7 gates\)/);
});

test('CLI --json emits machine-readable gate results', () => {
  const res = spawnSync(process.execPath, [SCRIPT, '--json'], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.banner, BANNER);
  assert.equal(out.gates.length, 7);
});

// The advertised single entry point must enforce contract-bullet <-> matrix-row coverage itself, not only the node:test file.
function coverageRoot(entries) {
  const root = mkdtempSync(join(tmpdir(), 'contracts-check-cov-'));
  put(root, 'planning/contracts/CTR-X-001.md', '# X\n- **X-1** first rule.\n- **X-2** second rule.\n');
  put(root, 'src/a.ts', 'export const a = 1;\n');
  put(root, 'planning/compliance/compliance-matrix.json', JSON.stringify({
    schema_version: 1,
    protocol: { name: 'classrup-protocol', version: 'v', version_is_label: true, spec_paths: ['planning/contracts'] },
    sdk: { name: 's', version: null, pin: null, status: 'x' },
    entries,
  }));
  return root;
}
const row = (id) => ({
  requirement_id: id, protocol_version: 'v', application_component: 'kernel', sdk_interface: 'none-yet',
  compliance_status: 'unverified', severity: 'P2', evidence: 'src/a.ts:1', current_behavior: 'x', expected_behavior: 'y',
  remediation: 'z', owner: 'kernel', verification: 'none', evidence_basis: 'scout-grep-unverified',
});

test('check.mjs matrix gate fails when a contract bullet has no matrix row (coverage is part of the gate)', () => {
  const root = coverageRoot([row('CTR-X-001:X-1')]);
  try {
    const gate = runAllGates(root).find((g) => g.name === 'matrix');
    assert.equal(gate.ok, false, JSON.stringify(gate));
    assert.deepEqual(gate.errors, ['contract bullet without matrix row: CTR-X-001:X-2']);
    const cli = spawnSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8' });
    assert.equal(cli.status, 1, cli.stdout + cli.stderr);
    assert.match(cli.stdout, /^FAIL matrix/m);
    assert.match(cli.stdout, /contract bullet without matrix row: CTR-X-001:X-2/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('check.mjs matrix gate fails when a matrix row has no contract bullet, and passes when both sides match', () => {
  const extra = coverageRoot([row('CTR-X-001:X-1'), row('CTR-X-001:X-2'), row('CTR-X-001:X-9')]);
  const matched = coverageRoot([row('CTR-X-001:X-1'), row('CTR-X-001:X-2')]);
  try {
    const bad = runAllGates(extra).find((g) => g.name === 'matrix');
    assert.equal(bad.ok, false);
    assert.deepEqual(bad.errors, ['matrix row without contract bullet: CTR-X-001:X-9']);
    const good = runAllGates(matched).find((g) => g.name === 'matrix');
    assert.equal(good.ok, true, JSON.stringify(good));
  } finally {
    rmSync(extra, { recursive: true, force: true });
    rmSync(matched, { recursive: true, force: true });
  }
});
