// Tooling tests for tools/release/readiness.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadGates, ownerBlockers, runReadiness } from '../../tools/release/readiness.mjs';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const CLI = path.join(ROOT, 'tools/release/readiness.mjs');
const OPEN = 'Status: **all entries OPEN**.\n\n## OD-01 Licence\n\n- **Question.** Which?\n\n## OD-02 Other\n';
const CLOSED = 'Status: mixed.\n\n## OD-01 Licence\n\n- **Status.** Closed (D11)\n\n## OD-02 Other\n';

const gate = (id, code, extra = {}) => ({ id, required: true, command: ['node', '-e', code], timeoutMs: 20000, ...extra });
const statuses = (report) => Object.fromEntries(report.gates.map((g) => [g.id, g.status]));

test('OD-01 blocks unless it carries an explicit closing marker', () => {
  assert.deepEqual(ownerBlockers(OPEN).map((b) => b.id), ['OD-01']);
  assert.deepEqual(ownerBlockers(CLOSED), []);
  assert.deepEqual(ownerBlockers(CLOSED.replace('mixed', '**all entries OPEN**')).map((b) => b.id), ['OD-01']);
  assert.deepEqual(ownerBlockers('nothing here').map((b) => b.id), ['OD-01']);
  assert.deepEqual(ownerBlockers(undefined).map((b) => b.id), ['OD-01']);
});

test('ready only when every required gate passed and nothing blocks', async () => {
  const gates = [gate('ok', ''), gate('opt', 'process.exit(1)', { required: false })];
  const report = await runReadiness({ root: ROOT, gates, blockers: [] });
  assert.deepEqual(statuses(report), { ok: 'pass', opt: 'fail' });
  assert.equal(report.ready, true);
  assert.equal((await runReadiness({ root: ROOT, gates, blockers: [{ id: 'OD-01', message: 'x' }] })).ready, false);
});

test('gates that did not run are not_run, never pass', async () => {
  const gates = [
    gate('skipped', ''),
    gate('absent', '', { command: ['classrup-no-such-binary'] }),
    gate('unprobed', '', { probe: ['node', '-e', 'process.exit(1)'] }),
    gate('ran', ''),
  ];
  const report = await runReadiness({ root: ROOT, gates, blockers: [], skip: ['skipped'] });
  assert.deepEqual(statuses(report), { skipped: 'not_run', absent: 'not_run', unprobed: 'not_run', ran: 'pass' });
  assert.equal(report.ready, false);
  const only = await runReadiness({ root: ROOT, gates, blockers: [], only: ['ran'] });
  assert.equal(statuses(only).skipped, 'not_run');
  assert.equal(only.ready, false);
});

test('a failing or hanging gate fails, without a shell and without echoing output', async () => {
  const gates = [
    gate('bad', 'console.log("secret-body"); process.exit(3)'),
    gate('hang', 'setInterval(() => {}, 1000)', { timeoutMs: 300 }),
    gate('noshell', 'process.exit(process.argv[1] === "$HOME; true" ? 0 : 1)', {}),
  ];
  gates[2].command.push('$HOME; true');
  const report = await runReadiness({ root: ROOT, gates, blockers: [] });
  assert.deepEqual(statuses(report), { bad: 'fail', hang: 'fail', noshell: 'pass' });
  assert.equal(report.gates[1].reason, 'timeout');
  assert.equal(JSON.stringify(report).includes('secret-body'), false);
});

test('unknown gate ids and unsafe or malformed gate configs are rejected', async () => {
  await assert.rejects(runReadiness({ root: ROOT, gates: [gate('a', '')], blockers: [], only: ['b'] }), /unknown gate/);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'classrup-ready-')), 'gates.json');
  const write = (gates) => fs.writeFileSync(file, JSON.stringify({ schema: 'classrup.release_gates/v1', gates }));
  for (const bad of [[], [gate('a', ''), gate('a', '')], [{ ...gate('a', ''), command: 'node x' }], [{ ...gate('a', ''), timeoutMs: 0 }],
    [{ ...gate('a', ''), command: ['cargo', 'publish'] }], [{ ...gate('a', ''), command: ['git', 'push'] }]]) {
    write(bad);
    assert.throws(() => loadGates(file), JSON.stringify(bad));
  }
  assert.ok(loadGates(path.join(ROOT, 'tools/release/gates.json')).length > 0);
});

test('CLI exit codes: 0 ready, 1 not ready, 2 usage', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'classrup-ready-'));
  const file = path.join(root, 'gates.json');
  fs.writeFileSync(file, JSON.stringify({ schema: 'classrup.release_gates/v1', gates: [gate('a', '')] }));
  const decisions = path.join(root, 'protocol/specifications/OWNER-DECISIONS.md');
  fs.mkdirSync(path.dirname(decisions), { recursive: true });
  const run = (...args) => spawnSync(process.execPath, [CLI, '--root', root, '--gates', file, ...args], { encoding: 'utf8' });
  fs.writeFileSync(decisions, CLOSED);
  assert.equal(run().status, 0);
  fs.writeFileSync(decisions, OPEN);
  const blocked = run('--json');
  assert.equal(blocked.status, 1);
  assert.equal(JSON.parse(blocked.stdout).ready, false);
  assert.equal(run('--only', 'zzz').status, 2);
  assert.equal(run('--nope').status, 2);
});
