// CLI failure-path tests for the protocol structural gates. Each gate is run as a child process
// against a synthetic --root so a regression that makes the CI gate exit 0 on failure is caught.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const TOOLS = join(REPO, 'tools/contracts');

function put(root, rel, text) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}
function run(script, args) {
  return spawnSync(process.execPath, [join(TOOLS, script), ...args], { encoding: 'utf8' });
}
function withRoot(fn) {
  const root = mkdtempSync(join(tmpdir(), 'contracts-cli-'));
  try { return fn(root); } finally { rmSync(root, { recursive: true, force: true }); }
}

test('check.mjs exits 1 with a FAIL line when the matrix is missing', () => withRoot((root) => {
  const res = run('check.mjs', ['--root', root]);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /^FAIL matrix/m);
  assert.match(res.stdout, /RESULT: FAIL/);
}));

test('check.mjs --json reports ok:false and exits 1 on an empty root', () => withRoot((root) => {
  const res = run('check.mjs', ['--json', '--root', root]);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.ok, false);
  assert.equal(out.gates.find((g) => g.name === 'vectors').ok, false);
}));

test('dup-protocol.mjs exits 1 with FAIL when a protocol primitive is defined and not baselined', () => withRoot((root) => {
  put(root, 'packages/a/src/crypto.ts', 'export function canonicalJson(v: unknown) { return JSON.stringify(v); }\n');
  put(root, 'planning/compliance/baselines/dup-protocol.json', '{"schema_version":1,"gate":"dup-protocol","findings":[]}\n');
  const res = run('dup-protocol.mjs', ['--root', root]);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /^FAIL dup-protocol/m);
  assert.match(res.stdout, /new duplicate definition: packages\/a\/src\/crypto\.ts canonical-json canonicalJson/);
}));

test('app-boundary.mjs exits 1 with FAIL when an app deep-imports a package internal', () => withRoot((root) => {
  put(root, 'packages/a/package.json', '{"name":"@classrup/a","exports":{".":"./src/index.ts"}}\n');
  put(root, 'packages/a/src/index.ts', 'export {};\n');
  put(root, 'packages/a/src/internal.ts', 'export const x = 1;\n');
  put(root, 'apps/web/src/main.ts', "import { x } from '../../../packages/a/src/internal';\nexport { x };\n");
  put(root, 'planning/compliance/baselines/app-boundary.json', '{"schema_version":1,"gate":"app-boundary","findings":[]}\n');
  const res = run('app-boundary.mjs', ['--root', root]);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /^FAIL app-boundary/m);
  assert.match(res.stdout, /new deep import: apps\/web\/src\/main\.ts/);
}));

test('vectors.mjs exits 1 with FAIL when the manifest is missing', () => withRoot((root) => {
  put(root, 'tests/fixtures/federation/golden.json', '{}\n');
  const res = run('vectors.mjs', ['--root', root]);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /^FAIL vectors/m);
  assert.match(res.stdout, /manifest missing/);
}));

test('report.mjs --check exits 1 with FAIL when the report is missing', () => withRoot((root) => {
  put(root, 'planning/compliance/compliance-matrix.json', JSON.stringify({
    schema_version: 1,
    protocol: { name: 'p', version: 'v', spec_paths: [] },
    sdk: { name: 's', status: 'x', version: null, pin: null },
    entries: [],
  }));
  const res = run('report.mjs', ['--check', '--root', root]);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /^FAIL report/m);
}));

test('--root without a value is a usage error (non-zero exit, message names --root)', () => {
  for (const [script, args] of [
    ['check.mjs', ['--root']],
    ['dup-protocol.mjs', ['--root']],
    ['app-boundary.mjs', ['--root']],
    ['vectors.mjs', ['--root']],
    ['report.mjs', ['--check', '--root']],
    ['check.mjs', ['--root', '--json']],
  ]) {
    const res = run(script, args);
    assert.notEqual(res.status, 0, `${script} ${args.join(' ')} should fail: ${res.stdout}`);
    assert.match(res.stderr, /--root requires a directory/, `${script} ${args.join(' ')}: ${res.stderr}`);
  }
});

test('unknown --root directory is a usage error (exit 2, named in stderr), not a silent pass', () => withRoot((root) => {
  const res = run('check.mjs', ['--root', join(root, 'does-not-exist')]);
  assert.equal(res.status, 2, res.stdout + res.stderr);
  assert.match(res.stderr, /is not an existing directory/);
  assert.doesNotMatch(res.stdout, /PASS/);
}));
