import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const guard = fileURLToPath(new URL('../../tools/pages/wait-for-main-ci.mjs', import.meta.url));
const sha = 'a'.repeat(40);
const preload = `
const sha = 'a'.repeat(40);
const scenario = process.env.TEST_SCENARIO;
let refs = 0, alpha = 0, cli = 0, elapsed = 0;
const start = Date.now();
Date.now = () => start + elapsed;
globalThis.setTimeout = (callback, delay) => { elapsed += delay; if (scenario === 'timeout') elapsed += 35 * 60_000; queueMicrotask(callback); };
const pass = { head_sha: sha, head_branch: 'main', event: 'push', status: 'completed', conclusion: 'success', run_number: 5, run_attempt: 1 };
const response = (data, status = 200) => ({ ok: status === 200, status, json: async () => data });
globalThis.fetch = async (url, options) => {
  if (!url.startsWith('https://api.github.com/repos/example/classrup/') || options.headers.Authorization !== 'Bearer synthetic-token') throw new Error('Unexpected request');
  const route = url.split('/repos/example/classrup')[1];
  console.log('mock request: ' + route);
  if (route === '/git/ref/heads/main') {
    refs++;
    return response({ object: { sha: scenario === 'moved-first' || (scenario === 'moved-final' && refs > 1) ? 'b'.repeat(40) : sha } });
  }
  const match = /^\\/actions\\/workflows\\/(alpha-checks|cli-setup)\\.yml\\/runs\\?branch=main&head_sha=([a-f0-9]{40})&per_page=100$/.exec(route);
  if (!match || match[2] !== sha) throw new Error('Unexpected workflow query');
  const isAlpha = match[1] === 'alpha-checks';
  const count = isAlpha ? ++alpha : ++cli;
  if (scenario === 'api-error' && isAlpha) return response({}, 403);
  if (scenario === 'failure' && !isAlpha) return response({ workflow_runs: [{ ...pass, conclusion: 'failure' }] });
  if (scenario === 'cancelled' && isAlpha) return response({ workflow_runs: [{ ...pass, conclusion: 'cancelled' }] });
  if (scenario === 'retry-pending' && count === 1) return response({ workflow_runs: [pass, { ...pass, run_attempt: 2, status: 'queued', conclusion: null }] });
  if (scenario === 'timeout') return response({ workflow_runs: [{ ...pass, head_sha: 'b'.repeat(40) }, { ...pass, event: 'pull_request' }] });
  return response({ workflow_runs: [pass] });
};
`;

async function run(t, scenario, override = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'classrup-main-gate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const mock = join(dir, 'mock.mjs');
  await writeFile(mock, preload);
  const result = spawnSync(process.execPath, ['--import', mock, guard], {
    env: { PATH: process.env.PATH ?? '', GITHUB_REPOSITORY: 'example/classrup', GITHUB_SHA: sha, GITHUB_REF: 'refs/heads/main', GH_TOKEN: 'synthetic-token', TEST_SCENARIO: scenario, ...override },
    encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.doesNotMatch(result.stdout + result.stderr, /synthetic-token|Unexpected request|Unexpected workflow query/);
  return result;
}

test('both exact main workflows succeed and final ref is reread', async t => {
  const r = await run(t, 'success');
  assert.equal(r.status, 0, r.stderr);
  assert.equal((r.stdout.match(/mock request: \/git\/ref\/heads\/main/g) ?? []).length, 2);
  assert.match(r.stdout, /alpha-checks.yml: success; cli-setup.yml: success/);
});
for (const scenario of ['moved-first', 'moved-final']) {
  test(`fails closed when main moves: ${scenario}`, async t => {
    const r = await run(t, scenario);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Main moved/);
    if (scenario === 'moved-first') assert.doesNotMatch(r.stdout, /mock request: \/actions/);
    else assert.match(r.stdout, /alpha-checks.yml: success; cli-setup.yml: success/);
  });
}
for (const scenario of ['failure', 'cancelled']) {
  test(`fails closed on required workflow ${scenario}`, async t => {
    const r = await run(t, scenario);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /verification workflow failed/);
  });
}
test('latest pending retry overrides stale success and requires fresh results', async t => {
  const r = await run(t, 'retry-pending');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /alpha-checks.yml: pending; cli-setup.yml: pending/);
  assert.match(r.stdout, /alpha-checks.yml: success; cli-setup.yml: success/);
  assert.equal((r.stdout.match(/mock request: \/git\/ref\/heads\/main/g) ?? []).length, 3);
});
test('wrong revision and PR-only success cannot qualify main; timeout fails closed', async t => {
  const r = await run(t, 'timeout');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /alpha-checks.yml: pending; cli-setup.yml: pending/);
  assert.match(r.stderr, /Timed out waiting/);
});
test('API authorization failure blocks deployment', async t => {
  const r = await run(t, 'api-error');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /HTTP 403/);
});
for (const [key, value] of [['GITHUB_REF', 'refs/heads/preview'], ['GITHUB_SHA', 'wrong'], ['GH_TOKEN', '']]) {
  test(`invalid ${key} stops before any API requests`, async t => {
    const r = await run(t, 'success', { [key]: value });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /requires an exact commit and GitHub Actions credentials/);
    assert.doesNotMatch(r.stdout, /mock request:/);
  });
}
