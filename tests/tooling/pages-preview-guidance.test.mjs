// What a first-time user sees when the Pages preview cannot start: a plain reason and the command to run next.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../../tools/pages/', import.meta.url));

async function tree(t, { build }) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'classrup preview guidance '));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const tools = path.join(root, 'tools/pages');
  await fs.mkdir(tools, { recursive: true });
  for (const file of ['serve.mjs', 'package.mjs']) await fs.copyFile(path.join(source, file), path.join(tools, file));
  if (build) {
    await fs.mkdir(path.join(root, 'dist-pages/app'), { recursive: true });
    await fs.writeFile(path.join(root, 'dist-pages/index.html'), 'public landing');
  }
  return { root, script: path.join(tools, 'serve.mjs') };
}
function preview(selected, port) {
  const child = spawn(process.execPath, [selected.script], { env: { ...process.env, CLASSRUP_PAGES_PREVIEW_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const finished = once(child, 'exit').then(([status]) => ({ status, stdout, stderr }));
  return { child, finished };
}

test('a preview before any Pages build says to build first, without a stack trace or the checkout path', { timeout: 30000 }, async t => {
  const selected = await tree(t, { build: false });
  const result = await preview(selected, 0).finished;
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'ClassRup: No Pages build yet. Run: corepack pnpm run build:pages\n');
  assert.ok(!result.stderr.includes(selected.root));
});

test('a taken preview port says what to do next on macOS, Linux and PowerShell', { timeout: 30000 }, async t => {
  const selected = await tree(t, { build: true });
  const blocker = net.createServer();
  await new Promise(resolve => blocker.listen({ host: '127.0.0.1', port: 0, exclusive: true }, resolve));
  t.after(() => new Promise(resolve => blocker.close(resolve)));
  const { port } = blocker.address();
  const result = await preview(selected, port).finished;
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, `ClassRup: Port ${port} on 127.0.0.1 is already in use by another program. Stop it, or choose another port: CLASSRUP_PAGES_PREVIEW_PORT=4188 corepack pnpm run preview:pages (PowerShell: $env:CLASSRUP_PAGES_PREVIEW_PORT = '4188' first)\n`);
  assert.ok(!result.stderr.includes(selected.root));
});

test('a malformed preview port keeps its existing message', { timeout: 30000 }, async t => {
  const selected = await tree(t, { build: true });
  const result = await preview(selected, 'abc').finished;
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /CLASSRUP_PAGES_PREVIEW_PORT must be an integer/);
});
