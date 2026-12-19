// Shared fixtures for the first-time-user tests. Not a test file: the runner only loads *.test.mjs.
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const script = path.join(ROOT, 'tools/cli/classrup.mjs');
export const env = { ...process.env, npm_config_user_agent: 'pnpm/10.28.0 npm/? node/v22.18.0' };
delete env.CLASSRUP_DEBUG;

/** A checkout holding only the script and manifest: no installed packages, no settings. */
export async function checkout(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'classrup ux with spaces '));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.mkdir(path.join(directory, 'tools/cli'), { recursive: true });
  await fs.copyFile(script, path.join(directory, 'tools/cli/classrup.mjs'));
  await fs.copyFile(path.join(ROOT, 'package.json'), path.join(directory, 'package.json'));
  return { directory, script: path.join(directory, 'tools/cli/classrup.mjs') };
}
/** Directory links; junctions need no privileges on Windows. */
export const link = (target, name) => fs.symlink(target, name, process.platform === 'win32' ? 'junction' : 'dir');
/** A checkout whose packages and sources are the real, installed ones, with its own settings and output. */
export async function installedCheckout(t) {
  const selected = await checkout(t);
  await fs.copyFile(path.join(ROOT, 'pnpm-lock.yaml'), path.join(selected.directory, 'pnpm-lock.yaml'));
  for (const name of ['node_modules', 'packages', 'apps']) await link(path.join(ROOT, name), path.join(selected.directory, name));
  return selected;
}
export function run(selected, args, extraEnv = {}) {
  return spawnSync(process.execPath, [selected.script, ...args], { cwd: selected.directory, env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 60000 });
}
export function runAsync(selected, args, extraEnv = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [selected.script, ...args], { cwd: selected.directory, env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
}
/** Start a long-running command; resolves with helpers once `ready` matches stdout. */
export function start(selected, args, ready, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [selected.script, ...args], { cwd: selected.directory, env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = ''; let settled = false;
    const timer = setTimeout(() => { child.kill(); reject(new Error(`not ready: ${stdout}${stderr}`)); }, 60000);
    const finished = new Promise(done => child.on('close', status => done({ status, stdout, stderr })));
    child.stdout.on('data', chunk => { stdout += chunk; if (ready.test(stdout) && !settled) { settled = true; clearTimeout(timer); setTimeout(() => resolve({ child, finished, output: () => stdout }), 300); } });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', () => { if (!settled) { clearTimeout(timer); reject(new Error(`exited early: ${stdout}${stderr}`)); } });
  });
}
export async function freePort() {
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return port;
}
export async function occupied(t) {
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => probe.close(resolve)));
  return probe.address().port;
}
export const noLeak = (text, selected) => {
  if (selected) assert.ok(!text.includes(selected.directory), `output leaks the checkout path: ${text}`);
  assert.ok(!text.includes(os.tmpdir()), `output leaks a temporary path: ${text}`);
  assert.ok(!/\bE[A-Z]{3,}\b/.test(text), `output shows a raw error code: ${text}`);
};
