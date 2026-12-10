import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { APP_ASSETS, LANDING_ASSETS, PAGES_ASSETS, APP_CSP, packagePages } from '../../tools/pages/package.mjs';
import { mainRunState } from '../../tools/pages/wait-for-main-ci.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'classrup-pages-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'dist'));
  await fs.mkdir(path.join(root, 'apps/demo'), { recursive: true });
  for (const name of LANDING_ASSETS) await fs.writeFile(path.join(root, 'apps/demo', name), `Public landing: ${name}`);
  for (const name of APP_ASSETS) await fs.writeFile(path.join(root, 'dist', name), `Public app: ${name}`);
  await fs.writeFile(path.join(root, 'dist/index.html'), '<!doctype html>\n<html><head>\n<meta charset="utf-8"></head><body><main id="main"><p>Original app</p></main></body></html>');
  await fs.writeFile(path.join(root, 'dist/sw.js'), await fs.readFile(new URL('../../apps/pwa/public/sw.js', import.meta.url)));
  return root;
}

async function files(root, prefix = '') {
  const result = [];
  for (const entry of await fs.readdir(path.join(root, prefix), { withFileTypes: true })) {
    const name = `${prefix}${entry.name}`;
    if (entry.isDirectory()) result.push(...await files(root, `${name}/`));
    else result.push(name);
  }
  return result.sort();
}

test('Pages packaging publishes only public assets, including when build inputs contain private extras', async t => {
  const root = await fixture(t);
  await fs.mkdir(path.join(root, 'dist/private'));
  await fs.writeFile(path.join(root, 'dist/private/vault.json'), 'PRIVATE_VAULT_CANARY');
  await fs.writeFile(path.join(root, 'dist/backup.json'), 'PRIVATE_BACKUP_CANARY');
  await fs.writeFile(path.join(root, 'apps/demo/local.json'), 'PRIVATE_CONFIG_CANARY');
  const { output } = await packagePages(root);
  assert.deepEqual(await files(output), [...PAGES_ASSETS].sort());
  for (const name of APP_ASSETS.filter(name => !['index.html', 'sw.js'].includes(name))) {
    assert.deepEqual(await fs.readFile(path.join(output, 'app', name)), await fs.readFile(path.join(root, 'dist', name)), name);
  }
  for (const name of LANDING_ASSETS) assert.deepEqual(await fs.readFile(path.join(output, name)), await fs.readFile(path.join(root, 'apps/demo', name)));
  for (const name of PAGES_ASSETS) assert.doesNotMatch(await fs.readFile(path.join(output, name), 'utf8'), /PRIVATE_(?:VAULT|BACKUP|CONFIG)_CANARY/);
  const html = await fs.readFile(path.join(output, 'app/index.html'), 'utf8');
  assert.ok(html.includes(`content="${APP_CSP}"`));
  assert.match(html, /<meta name="referrer" content="no-referrer">/);
  assert.match(html, /Development demo · fictional data only/);
  assert.match(html, /href="\.\.\/">Back to the demo guide/);
  assert.match(html, /Original app/);
  assert.equal(await fs.readFile(path.join(output, '.nojekyll'), 'utf8'), '');
});

test('final app HTML and asset changes invalidate its scoped offline cache without changing its allowlist', async t => {
  const root = await fixture(t);
  const originalWorker = await fs.readFile(path.join(root, 'dist/sw.js'), 'utf8');
  const first = await packagePages(root);
  const hostedWorker = await fs.readFile(path.join(first.output, 'app/sw.js'), 'utf8');
  assert.equal(hostedWorker.replace(first.buildId, '__BUILD_ID__'), originalWorker);
  assert.equal((await packagePages(root)).buildId, first.buildId, 'unchanged output is deterministic');
  await fs.appendFile(path.join(root, 'dist/index.html'), '\n<!-- changed app shell -->');
  const changedHtml = await packagePages(root);
  assert.notEqual(changedHtml.buildId, first.buildId);
  await fs.appendFile(path.join(root, 'dist/app.js'), '\n// changed app logic');
  assert.notEqual((await packagePages(root)).buildId, changedHtml.buildId);
  assert.equal(await fs.readFile(path.join(root, 'dist/sw.js'), 'utf8'), originalWorker, 'source build remains untouched');
});

test('missing public assets or a changed app shell cannot replace a previously complete Pages artifact', async t => {
  const root = await fixture(t);
  const { output } = await packagePages(root);
  const prior = await fs.readFile(path.join(output, 'app/index.html'), 'utf8');
  await fs.rm(path.join(root, 'dist/matching-worker.js'));
  await assert.rejects(packagePages(root), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(output, 'app/index.html'), 'utf8'), prior);
  await fs.writeFile(path.join(root, 'dist/matching-worker.js'), 'restored worker');
  await fs.writeFile(path.join(root, 'dist/index.html'), '<html><head></head><body>Unknown app shell</body></html>');
  await assert.rejects(packagePages(root), /app shell changed/);
  assert.equal(await fs.readFile(path.join(output, 'app/index.html'), 'utf8'), prior);
});

test('an allowlisted asset cannot be replaced with a symlink to private content', async t => {
  const root = await fixture(t);
  const secret = path.join(root, 'private-backup.json');
  await fs.writeFile(secret, 'SECRET_EXPORT_CANARY');
  await fs.rm(path.join(root, 'dist/app.js'));
  try { await fs.symlink(secret, path.join(root, 'dist/app.js')); }
  catch (error) { if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) { t.skip('Host does not permit symlinks'); return; } throw error; }
  await assert.rejects(packagePages(root), /regular file/);
  await assert.rejects(fs.access(path.join(root, 'dist-pages')), { code: 'ENOENT' });
  assert.equal(await fs.readFile(secret, 'utf8'), 'SECRET_EXPORT_CANARY');
});

test('Pages deployment requires successful main runs of the exact commit', () => {
  const sha = 'a'.repeat(40);
  const passing = { head_sha: sha, head_branch: 'main', event: 'push', status: 'completed', conclusion: 'success', run_number: 5, run_attempt: 1 };
  assert.equal(mainRunState([], sha), 'pending');
  assert.equal(mainRunState([{ ...passing, head_sha: 'b'.repeat(40) }], sha), 'pending');
  assert.equal(mainRunState([{ ...passing, event: 'pull_request' }], sha), 'pending');
  assert.equal(mainRunState([{ ...passing, head_branch: 'preview' }], sha), 'pending');
  assert.equal(mainRunState([{ ...passing, status: 'in_progress', conclusion: null }], sha), 'pending');
  assert.equal(mainRunState([{ ...passing, conclusion: 'cancelled' }], sha), 'failure');
  assert.equal(mainRunState([{ ...passing, conclusion: 'failure' }], sha), 'failure');
  assert.equal(mainRunState([passing], sha), 'success');
  assert.equal(mainRunState([{ ...passing, event: 'workflow_dispatch' }], sha), 'success');
  assert.equal(mainRunState([passing, { ...passing, run_number: 6, conclusion: 'failure' }], sha), 'failure');
});
