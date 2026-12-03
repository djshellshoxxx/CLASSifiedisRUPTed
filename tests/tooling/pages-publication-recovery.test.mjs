import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { APP_ASSETS, LANDING_ASSETS, PAGES_ASSETS, packagePages } from '../../tools/pages/package.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'classrup-publication-recovery-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'apps/demo'), { recursive: true });
  await fs.mkdir(path.join(root, 'dist'));
  for (const name of LANDING_ASSETS) await fs.writeFile(path.join(root, 'apps/demo', name), `Landing ${name}`);
  for (const name of APP_ASSETS) await fs.writeFile(path.join(root, 'dist', name), `App ${name}`);
  await fs.writeFile(path.join(root, 'dist/index.html'), '<html><head></head><body><main id="main">Version 1</main></body></html>');
  await fs.writeFile(path.join(root, 'dist/sw.js'), "const BUILD_ID = '__BUILD_ID__';\n");
  return root;
}

async function snapshot(directory) {
  const paths = [];
  async function walk(prefix = '') {
    for (const entry of await fs.readdir(path.join(directory, prefix), { withFileTypes: true })) {
      const relative = path.posix.join(prefix, entry.name);
      if (entry.isDirectory()) await walk(relative);
      else paths.push(relative);
    }
  }
  await walk();
  return Object.fromEntries(await Promise.all(paths.sort().map(async name => [name, await fs.readFile(path.join(directory, name))])));
}

function injectedFailure(label) {
  return Object.assign(new Error(label), { code: 'EIO' });
}

function interruptInstall(t, root, { failRollback = false } = {}) {
  const original = fs.rename.bind(fs);
  const work = path.join(root, '.classrup');
  const output = path.join(root, 'dist-pages');
  const installError = injectedFailure('synthetic publication interruption');
  const rollbackError = injectedFailure('synthetic restoration interruption');
  const operations = [];
  const replacement = t.mock.method(fs, 'rename', async (from, to) => {
    if (to === output && path.dirname(from) === work) {
      const restoring = path.basename(from).startsWith('pages-previous-');
      operations.push(restoring ? 'restore' : 'install');
      if (!restoring) throw installError;
      if (failRollback) throw rollbackError;
    }
    if (from === output && path.dirname(to) === work) operations.push('park');
    return original(from, to);
  });
  return { installError, rollbackError, operations, restore: () => replacement.mock.restore() };
}

test('interrupted replacement restores every byte of the prior complete public artifact', async t => {
  const root = await fixture(t);
  const first = await packagePages(root);
  const prior = await snapshot(first.output);
  assert.deepEqual(Object.keys(prior), [...PAGES_ASSETS].sort());
  await fs.writeFile(path.join(root, 'dist/app.js'), 'Version 2 app');
  const fault = interruptInstall(t, root);
  try {
    await assert.rejects(packagePages(root), error => error === fault.installError);
    assert.deepEqual(fault.operations, ['park', 'install', 'restore']);
    assert.deepEqual(await snapshot(first.output), prior);
    assert.deepEqual(await fs.readdir(path.join(root, '.classrup')), []);
  } finally { fault.restore(); }
  const next = await packagePages(root);
  assert.notEqual(next.buildId, first.buildId);
  assert.equal(await fs.readFile(path.join(next.output, 'app/app.js'), 'utf8'), 'Version 2 app');
  assert.deepEqual(Object.keys(await snapshot(next.output)), [...PAGES_ASSETS].sort());
});

test('interrupted first publication leaves no partial output and permits a clean retry', async t => {
  const root = await fixture(t);
  const fault = interruptInstall(t, root);
  try {
    await assert.rejects(packagePages(root), error => error === fault.installError);
    assert.deepEqual(fault.operations, ['install']);
    await assert.rejects(fs.lstat(path.join(root, 'dist-pages')), { code: 'ENOENT' });
    assert.deepEqual(await fs.readdir(path.join(root, '.classrup')), []);
  } finally { fault.restore(); }
  const result = await packagePages(root);
  assert.deepEqual(Object.keys(await snapshot(result.output)), [...PAGES_ASSETS].sort());
});

test('if both installation and restoration fail, keep the entire previous artifact recoverable', async t => {
  const root = await fixture(t);
  const first = await packagePages(root);
  const prior = await snapshot(first.output);
  await fs.writeFile(path.join(root, 'dist/app.js'), 'Version 2 app');
  const fault = interruptInstall(t, root, { failRollback: true });
  try {
    let recoveryPath;
    await assert.rejects(packagePages(root), error => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors, [fault.installError, fault.rollbackError]);
      assert.match(error.message, /Previous complete artifact retained at/);
      recoveryPath = error.recoveryPath;
      assert.equal(path.dirname(recoveryPath), path.join(root, '.classrup'));
      assert.ok(error.message.includes(recoveryPath));
      return true;
    });
    assert.deepEqual(fault.operations, ['park', 'install', 'restore']);
    await assert.rejects(fs.lstat(first.output), { code: 'ENOENT' });
    const work = path.join(root, '.classrup');
    const names = await fs.readdir(work);
    assert.equal(names.length, 1);
    assert.match(names[0], /^pages-previous-/);
    assert.equal(recoveryPath, path.join(work, names[0]));
    assert.deepEqual(await snapshot(recoveryPath), prior);
  } finally { fault.restore(); }
});

test('failed stage cleanup cannot hide the retained artifact or either rename failure', async t => {
  const root = await fixture(t);
  const first = await packagePages(root);
  const prior = await snapshot(first.output);
  const work = path.join(root, '.classrup');
  await fs.writeFile(path.join(root, 'dist/app.js'), 'Version 2 app');
  const fault = interruptInstall(t, root, { failRollback: true });
  const cleanupError = injectedFailure('synthetic stage cleanup interruption');
  const originalRm = fs.rm.bind(fs);
  const cleanup = t.mock.method(fs, 'rm', async (name, options) => {
    if (path.dirname(name) === work && /^pages-(?!previous-)/.test(path.basename(name))) throw cleanupError;
    return originalRm(name, options);
  });
  let recoveryPath;
  try {
    await assert.rejects(packagePages(root), error => {
      assert.ok(error instanceof AggregateError);
      assert.ok(error.errors[0] instanceof AggregateError);
      assert.deepEqual(error.errors[0].errors, [fault.installError, fault.rollbackError]);
      assert.equal(error.errors[1], cleanupError);
      recoveryPath = error.recoveryPath;
      assert.equal(recoveryPath, error.errors[0].recoveryPath);
      assert.ok(error.message.includes(recoveryPath));
      return true;
    });
    assert.deepEqual(await snapshot(recoveryPath), prior);
    await assert.rejects(fs.lstat(first.output), { code: 'ENOENT' });
  } finally { cleanup.mock.restore(); fault.restore(); }
  // A clean rebuild must not delete the earlier retained artifact.
  const next = await packagePages(root);
  assert.equal(await fs.readFile(path.join(next.output, 'app/app.js'), 'utf8'), 'Version 2 app');
  assert.deepEqual(await snapshot(recoveryPath), prior);
});
