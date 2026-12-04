import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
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

test('overlapping writers cannot replace the output while its previous artifact is parked', { timeout: 10000 }, async t => {
  const root = await fixture(t);
  const first = await packagePages(root);
  const output = first.output;
  const work = path.join(root, '.classrup');
  let parked;
  const didPark = new Promise(resolve => { parked = resolve; });
  let resume;
  const canResume = new Promise(resolve => { resume = resolve; });
  const rename = fs.rename.bind(fs);
  const hook = t.mock.method(fs, 'rename', async (from, to) => {
    await rename(from, to);
    if (from === output && path.basename(to).startsWith('pages-previous-')) {
      parked();
      await canResume;
    }
  });
  await fs.writeFile(path.join(root, 'dist/app.js'), 'Writer A');
  // Observe rejection immediately; no unhandled rejection while inspecting B.
  const a = packagePages(root).then(value => ({ value }), error => ({ error }));
  try {
    await Promise.race([didPark, a.then(result => { throw new Error('Writer A settled before parking', { cause: result.error }); })]);
    await fs.writeFile(path.join(root, 'dist/app.js'), 'Writer B');
    await assert.rejects(packagePages(root), { code: 'PAGES_PACKAGE_BUSY' });
    await assert.rejects(fs.lstat(output), { code: 'ENOENT' });
  } finally {
    resume();
    await a;
    hook.mock.restore();
  }
  const result = await a;
  assert.ok(result.value, result.error?.message);
  assert.equal(await fs.readFile(path.join(output, 'app/app.js'), 'utf8'), 'Writer A');
  assert.deepEqual(await fs.readdir(work), []);
  const next = await packagePages(root);
  assert.equal(await fs.readFile(path.join(next.output, 'app/app.js'), 'utf8'), 'Writer B');
  assert.deepEqual(await fs.readdir(work), []);
});

test('an interrupted separate process leaves a recoverable artifact and a lock that is never stolen', { timeout: 10000 }, async t => {
  const root = await fixture(t);
  const first = await packagePages(root);
  const prior = await snapshot(first.output);
  const work = path.join(root, '.classrup');
  const lock = path.join(work, 'pages-package.lock');
  await fs.writeFile(path.join(root, 'dist/app.js'), 'Interrupted writer');
  const moduleUrl = new URL('../../tools/pages/package.mjs', import.meta.url).href;
  const script = `
    import { promises as fs } from 'node:fs';
    import path from 'node:path';
    import { packagePages } from ${JSON.stringify(moduleUrl)};
    const root = process.argv[1];
    const rename = fs.rename.bind(fs);
    fs.rename = async (from, to) => {
      await rename(from, to);
      if (from === path.join(root, 'dist-pages') && path.basename(to).startsWith('pages-previous-')) {
        process.send({ parked: to });
        await new Promise(resolve => process.once('message', resolve));
      }
    };
    await packagePages(root);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script, root], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', text => { stderr += text; });
  // Register close before waiting for the child to reach the real filesystem rename.
  const closed = once(child, 'close');
  let previous;
  try {
    const [message] = await Promise.race([
      once(child, 'message', { signal: t.signal }),
      closed.then(([code, signal]) => { throw new Error(`Packager exited before parking (${code}, ${signal}): ${stderr}`); }),
    ]);
    previous = message.parked;
    assert.equal(path.dirname(previous), work);
    assert.deepEqual(await snapshot(previous), prior);
    assert.ok((await fs.lstat(lock)).isDirectory());
    await assert.rejects(packagePages(root), { code: 'PAGES_PACKAGE_BUSY', lockPath: lock });
    await assert.rejects(fs.lstat(first.output), { code: 'ENOENT' });
  } finally {
    child.kill();
    await closed;
  }
  // Actual process exit is observed. A fresh writer still must not steal its lock.
  await assert.rejects(packagePages(root), { code: 'PAGES_PACKAGE_BUSY', lockPath: lock });
  assert.deepEqual(await snapshot(previous), prior);
  await assert.rejects(fs.lstat(first.output), { code: 'ENOENT' });
  // Mimic the documented manual recovery in this synthetic temporary checkout.
  await fs.rename(previous, first.output);
  await fs.rmdir(lock);
  assert.deepEqual(await snapshot(first.output), prior);
  const retainedStages = (await fs.readdir(work)).sort();
  assert.equal(retainedStages.length, 1);
  assert.match(retainedStages[0], /^pages-/);
  const next = await packagePages(root);
  assert.equal(await fs.readFile(path.join(next.output, 'app/app.js'), 'utf8'), 'Interrupted writer');
  assert.deepEqual((await fs.readdir(work)).sort(), retainedStages);
});

test('a failed lock release preserves the original installation and restoration diagnostics', async t => {
  const root = await fixture(t);
  const first = await packagePages(root);
  const prior = await snapshot(first.output);
  const lock = path.join(root, '.classrup', 'pages-package.lock');
  const fault = interruptInstall(t, root, { failRollback: true });
  const releaseError = injectedFailure('synthetic lock release interruption');
  const rmdir = fs.rmdir.bind(fs);
  const hook = t.mock.method(fs, 'rmdir', async name => {
    if (name === lock) throw releaseError;
    return rmdir(name);
  });
  try {
    let previous;
    await assert.rejects(packagePages(root), error => {
      assert.ok(error instanceof AggregateError);
      assert.ok(error.errors[0] instanceof AggregateError);
      assert.deepEqual(error.errors[0].errors, [fault.installError, fault.rollbackError]);
      assert.equal(error.errors[1], releaseError);
      previous = error.recoveryPath;
      assert.equal(previous, error.errors[0].recoveryPath);
      assert.ok(error.message.includes(previous));
      assert.ok(error.message.includes(lock));
      return true;
    });
    assert.deepEqual(await snapshot(previous), prior);
    await assert.rejects(packagePages(root), { code: 'PAGES_PACKAGE_BUSY' });
  } finally { hook.mock.restore(); fault.restore(); }
});

test('a failed lock release after successful installation reports the installed artifact accurately', async t => {
  const root = await fixture(t);
  const lock = path.join(root, '.classrup', 'pages-package.lock');
  const releaseError = injectedFailure('synthetic lock release interruption');
  const rmdir = fs.rmdir.bind(fs);
  const hook = t.mock.method(fs, 'rmdir', async name => {
    if (name === lock) throw releaseError;
    return rmdir(name);
  });
  try {
    await assert.rejects(packagePages(root), error => {
      assert.match(error.message, /artifact installed, but packaging lock release failed/);
      assert.ok(error.message.includes(lock));
      assert.equal(error.cause, releaseError);
      return true;
    });
    assert.deepEqual(Object.keys(await snapshot(path.join(root, 'dist-pages'))), [...PAGES_ASSETS].sort());
    await assert.rejects(packagePages(root), { code: 'PAGES_PACKAGE_BUSY' });
  } finally { hook.mock.restore(); }
  await fs.rmdir(lock);
  await packagePages(root);
  assert.deepEqual(await fs.readdir(path.join(root, '.classrup')), []);
});
