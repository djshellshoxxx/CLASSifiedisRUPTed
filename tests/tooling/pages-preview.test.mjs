import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../../tools/pages/', import.meta.url));

test('local preview serves public files and rejects redirected artifact directories', { timeout: 15000 }, async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'classrup-preview-'));
  const previews = [];
  t.after(async () => {
    try {
      for (const { child, exited } of previews) {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await exited;
      }
    }
    finally { await fs.rm(root, { recursive: true, force: true }); }
  });
  const tools = path.join(root, 'tools/pages');
  const output = path.join(root, 'dist-pages');
  const app = path.join(output, 'app');
  const synthetic = path.join(root, 'synthetic-fixture');
  await fs.mkdir(tools, { recursive: true });
  await fs.mkdir(app, { recursive: true });
  await fs.mkdir(synthetic);
  for (const file of ['serve.mjs', 'package.mjs']) await fs.copyFile(path.join(source, file), path.join(tools, file));
  await fs.writeFile(path.join(output, 'index.html'), 'public landing');
  await fs.writeFile(path.join(app, 'index.html'), 'public app');
  await fs.writeFile(path.join(synthetic, 'index.html'), 'SYNTHETIC_NONPUBLIC_CANARY');
  const startPreview = async () => {
    const child = spawn(process.execPath, [path.join(tools, 'serve.mjs')], {
      env: { ...process.env, CLASSRUP_PAGES_PREVIEW_PORT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = once(child, 'exit');
    previews.push({ child, exited });
    let diagnostics = '', startup = '';
    child.stderr.on('data', chunk => { diagnostics += chunk; });
    return Promise.race([
      new Promise(resolve => child.stdout.on('data', chunk => {
        startup += chunk;
        const match = startup.match(/ClassRup Pages preview: (http:\/\/127\.0\.0\.1:[1-9]\d*\/CLASSifiedisRUPTed\/)\r?\n/);
        if (match) resolve(match[1]);
      })),
      exited.then(([code]) => { throw new Error(`Preview exited before readiness (${code}): ${diagnostics}`); }),
    ]);
  };
  const base = await startPreview();
  await t.test('two independent preview processes use distinct ephemeral ports', async () => {
    const second = await startPreview();
    assert.notEqual(second, base);
    const response = await fetch(second, { signal: AbortSignal.timeout(3000) });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'public landing');
  });
  await t.test('malformed port settings fail closed without starting a listener', () => {
    for (const value of ['', '-1', '65536', '12junk', '1.5']) {
      const result = spawnSync(process.execPath, [path.join(tools, 'serve.mjs')], {
        env: { ...process.env, CLASSRUP_PAGES_PREVIEW_PORT: value },
        encoding: 'utf8', timeout: 3000,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 1, value);
      assert.match(result.stderr, /CLASSRUP_PAGES_PREVIEW_PORT must be an integer/);
      assert.doesNotMatch(result.stdout, /ClassRup Pages preview:/);
    }
  });
  const read = async (suffix, options) => {
    const response = await fetch(base + suffix, { ...options, signal: AbortSignal.timeout(3000) });
    return { status: response.status, body: await response.text() };
  };
  await t.test('ordinary landing, app, HEAD and unlisted assets', async () => {
    assert.deepEqual(await read(''), { status: 200, body: 'public landing' });
    assert.deepEqual(await read('app/'), { status: 200, body: 'public app' });
    assert.deepEqual(await read('app/', { method: 'HEAD' }), { status: 200, body: '' });
    assert.deepEqual(await read('unlisted.json'), { status: 404, body: '' });
  });
  const link = async (target, name, st) => {
    try { await fs.symlink(target, name, process.platform === 'win32' ? 'junction' : 'dir'); return true; }
    catch (error) { if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) { st.skip('Host does not permit directory links'); return false; } throw error; }
  };
  await t.test('reject redirected app directory after startup', async st => {
    const original = path.join(output, 'app-original');
    await fs.rename(app, original);
    try {
      if (!await link(synthetic, app, st)) return;
      assert.deepEqual(await read('app/'), { status: 404, body: '' });
      assert.deepEqual(await read(''), { status: 200, body: 'public landing' });
    } finally { await fs.rm(app, { force: true, recursive: true }); await fs.rename(original, app); }
  });
  await t.test('reject redirected artifact root after startup', async st => {
    const original = path.join(root, 'dist-pages-original');
    await fs.rename(output, original);
    try {
      if (!await link(synthetic, output, st)) return;
      assert.deepEqual(await read(''), { status: 404, body: '' });
    } finally { await fs.rm(output, { force: true, recursive: true }); await fs.rename(original, output); }
  });
  await t.test('normal artifact remains available after restoration', async () => {
    assert.deepEqual(await read('app/'), { status: 200, body: 'public app' });
  });
});
