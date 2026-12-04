import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// This intentionally pins the small publication policy and guards against drift.
// Hosted Actions evaluation and the exact-main guard remain separate gates.
const source = readFileSync(new URL('../../.github/workflows/pages-demo.yml', import.meta.url), 'utf8');
const guard = "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && inputs.commit_sha == github.sha";
const verify = source.split('\n  verify:\n')[1]?.split('\n  deploy:\n')[0];
const deploy = source.split('\n  deploy:\n')[1];

test('push and pull request remain verification triggers, not publication authority', () => {
  assert.match(source, /^on:\n  push:\n    branches: \[main\]\n/m);
  assert.match(source, /^  pull_request:\n/m);
  assert.match(source, /^  workflow_dispatch:\n    inputs:\n      commit_sha:\n        description: [^\n]+\n        required: true\n        type: string\npermissions:/m);
  assert.match(verify, /Real demo journeys at the Pages subpath/);
});

test('only explicit exact-main dispatch may upload the public artifact', () => {
  assert.ok(verify.includes(`      - name: Package the verified public site\n        if: ${guard}\n        uses: actions/upload-pages-artifact@`));
  assert.equal((source.match(/uses: actions\/upload-pages-artifact@/g) ?? []).length, 1);
});

test('only explicit exact-main dispatch may enter the deploy job', () => {
  assert.ok(deploy.startsWith(`    if: ${guard}\n    needs: verify\n`));
  assert.equal((source.match(/uses: actions\/deploy-pages@/g) ?? []).length, 1);
  assert.match(deploy, /uses: actions\/deploy-pages@/);
});

test('deployment retains exact-main checks, scoped permissions and ordering', () => {
  assert.match(source, /^permissions:\n  contents: read\n/m);
  assert.doesNotMatch(verify, /(?:pages|id-token): write/);
  assert.match(deploy, /permissions:\n      contents: read\n      actions: read\n      pages: write\n      id-token: write/);
  assert.match(deploy, /environment:\n      name: github-pages/);
  assert.ok(deploy.indexOf('run: node tools/pages/wait-for-main-ci.mjs') >= 0);
  assert.ok(deploy.indexOf('run: node tools/pages/wait-for-main-ci.mjs') < deploy.indexOf('uses: actions/configure-pages@'));
  assert.ok(deploy.indexOf('uses: actions/configure-pages@') < deploy.indexOf('uses: actions/deploy-pages@'));
});

test('verification runs this policy regression before packaging', () => {
  const required = ['pages-demo', 'pages-publication-policy', 'pages-main-gate', 'pages-preview', 'pages-publication-recovery'].map(name => `tests/tooling/${name}.test.mjs`);
  const command = verify.split('\n').find(line => line.trim().startsWith('run: node --test tests/tooling/pages-demo.test.mjs'));
  assert.deepEqual(command?.trim().split(/\s+/).slice(3), required);
  assert.ok(verify.indexOf(command ?? '') < verify.indexOf('Package the verified public site'));
});
