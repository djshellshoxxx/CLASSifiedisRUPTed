// What the setup tools print on success and on each diagnostic, pinned with real checkouts and real child processes.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import * as cli from '../../tools/cli/classrup.mjs';
import { ROOT, checkout, env, freePort, installedCheckout, noLeak, occupied, run, runAsync, start } from './ux-support.mjs';

const { checkPort, doctor, setup } = cli;
const explainError = (...args) => cli.explainError(...args);
const SKIP_SIGNAL = process.platform === 'win32' ? 'a child cannot receive SIGINT on Windows' : false;

test('the real `pnpm build` script before installing gives install guidance, not a module error', async t => {
  const selected = await checkout(t);
  await fs.mkdir(path.join(selected.directory, 'packages/platform/scripts'), { recursive: true });
  await fs.copyFile(path.join(ROOT, 'packages/platform/scripts/gen-registry.mjs'), path.join(selected.directory, 'packages/platform/scripts/gen-registry.mjs'));
  const childEnv = { ...process.env }; delete childEnv.npm_config_user_agent; delete childEnv.CLASSRUP_DEBUG;
  for (const script of ['build', 'build:pages']) {
    const result = spawnSync('corepack', ['pnpm', 'run', script], { cwd: selected.directory, env: childEnv, encoding: 'utf8', timeout: 120000, shell: process.platform === 'win32' });
    assert.ifError(result.error);
    assert.notEqual(result.status, 0, script);
    assert.match(result.stderr, /ClassRup: Packages are not installed\. Run: corepack pnpm install --frozen-lockfile/, `${script}: ${result.stderr}`);
    assert.doesNotMatch(result.stderr, /ERR_MODULE_NOT_FOUND|Cannot find package|imported from/, script);
    noLeak(result.stderr, selected);
  }
});

test('doctor, build and preview print the next step, the address and how to stop, then stop politely', async t => {
  const selected = await installedCheckout(t);
  const port = await freePort();
  assert.equal(run(selected, ['setup', '--port', String(port)]).status, 0);
  const doctored = run(selected, ['doctor']);
  assert.equal(doctored.status, 0, doctored.stderr);
  assert.equal(doctored.stderr, '');
  assert.equal(doctored.stdout, `All checks passed: Node ${process.versions.node} is supported, packages are installed, settings are valid and port ${port} is free.\nNo relay or server account is needed.\nNext: corepack pnpm dev\n`);
  const built = run(selected, ['build']);
  assert.equal(built.status, 0, built.stderr);
  assert.equal(built.stdout, 'Built dist/ (public files only; no keys or vault data).\nNext: corepack pnpm preview to try it on this computer, or publish dist/ to a static host that uses HTTPS.\n');
  await fs.access(path.join(selected.directory, 'dist/index.html'));
  const server = await start(selected, ['preview'], /not for public hosting\./);
  try {
    assert.equal(server.output(), `ClassRup: http://127.0.0.1:${port}/\nOpen this address in your browser. Press Ctrl+C to stop.\nThis server is for trying the app on this computer, not for public hosting.\n`);
    assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 200);
  } finally { server.child.kill('SIGINT'); }
  const stopped = await server.finished;
  if (!SKIP_SIGNAL) { assert.match(stopped.stdout, /\nServer stopped\.\n$/); assert.equal(stopped.status, 0); }
});

test('dev builds first, prints the address and how to stop, and says when it stopped', { skip: SKIP_SIGNAL }, async t => {
  const selected = await installedCheckout(t);
  const port = await freePort();
  assert.equal(run(selected, ['setup', '--port', String(port)]).status, 0);
  const server = await start(selected, ['dev'], /not for public hosting\./);
  server.child.kill('SIGINT');
  const stopped = await server.finished;
  assert.equal(stopped.stdout, `Building the app...\nClassRup: http://127.0.0.1:${port}/\nOpen this address in your browser. Press Ctrl+C to stop.\nThis server is for trying the app on this computer, not for public hosting.\nServer stopped.\n`);
  assert.equal(stopped.stderr, '');
});

test('an explicit LAN host adds a plain notice about who can connect and about HTTPS', async t => {
  const selected = await installedCheckout(t);
  const port = await freePort();
  assert.equal(run(selected, ['setup', '--host', '0.0.0.0', '--port', String(port)]).status, 0);
  assert.equal(run(selected, ['build']).status, 0);
  const server = await start(selected, ['preview'], /HTTPS for those devices\./);
  try { assert.match(server.output(), /\nOther devices on your network can connect\. Browsers allow the app's encryption only on localhost or over HTTPS, so use HTTPS for those devices\.\n$/); }
  finally { server.child.kill('SIGINT'); await server.finished; }
});

// Each doctor failure is rewritten into what happened plus the fix. A small root drives one failure at a time.
async function miniRoot(t, { manifest = {}, lock = true, config = true, main = true, modules = {} } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'classrup doctor fixture '));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'mini', version: '1.0.0', packageManager: 'pnpm@10.28.0', ...manifest }));
  if (lock) await fs.writeFile(path.join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
  if (config) await setup(root, { port: await freePort() });
  else await fs.mkdir(path.join(root, '.classrup'));
  if (main) { await fs.mkdir(path.join(root, 'apps/pwa/src'), { recursive: true }); await fs.writeFile(path.join(root, 'apps/pwa/src/main.ts'), ''); }
  for (const [name, version] of Object.entries(modules)) {
    await fs.mkdir(path.join(root, 'node_modules', name), { recursive: true });
    await fs.writeFile(path.join(root, 'node_modules', name, 'package.json'), JSON.stringify({ name, version }));
  }
  return root;
}
async function withPnpm(fn) {
  const saved = process.env.npm_config_user_agent;
  process.env.npm_config_user_agent = 'pnpm/10.28.0';
  try { return await fn(); } finally { if (saved === undefined) delete process.env.npm_config_user_agent; else process.env.npm_config_user_agent = saved; }
}

test('every doctor failure says what is wrong and the command that fixes it', async t => {
  const cases = [
    ['no settings', { config: false }, /^Missing local configuration\. Run corepack pnpm run setup\.$/],
    ['wrong pinned pnpm', { manifest: { packageManager: 'pnpm@9.0.0' } }, /^package\.json must pin pnpm@10\.28\.0 in its packageManager field\. Restore package\.json from Git\.$/],
    ['no lockfile', { lock: false }, /^Missing pnpm-lock\.yaml\. Restore it from Git \(git checkout -- pnpm-lock\.yaml\) before installing\.$/],
    ['missing package', { manifest: { devDependencies: { 'left-pad': '1.2.3' } } }, /^Packages are not installed \(missing left-pad for mini\)\. Run: corepack pnpm install --frozen-lockfile$/],
    ['wrong package version', { manifest: { devDependencies: { 'left-pad': '1.2.3' } }, modules: { 'left-pad': '1.0.0' } }, /^Package left-pad is version 1\.0\.0 but 1\.2\.3 is required\. Reinstall with: corepack pnpm install --frozen-lockfile$/],
    ['no app source', { main: false }, /^The app source apps\/pwa\/src\/main\.ts is missing\. Restore it from Git \(git status shows what changed\)\.$/],
  ];
  for (const [name, options, expected] of cases) {
    const root = await miniRoot(t, options);
    await withPnpm(async () => {
      await assert.rejects(doctor(root), error => { assert.match(error.message, expected, name); return true; });
    });
  }
  const good = await miniRoot(t, { manifest: { devDependencies: { 'left-pad': '1.2.3' } }, modules: { 'left-pad': '1.2.3' } });
  await withPnpm(async () => assert.equal((await doctor(good)).host, '127.0.0.1'));
});

test('the dev port pre-check binds exactly the configured host, exclusively', async () => {
  const calls = [];
  const port = await freePort();
  const original = net.Server.prototype.listen;
  net.Server.prototype.listen = function (...args) { calls.push(args[0]); return original.apply(this, args); };
  try {
    await checkPort({ host: '127.0.0.1', port });
    assert.deepEqual(calls.splice(0), [{ host: '127.0.0.1', port, exclusive: true }]);
    await checkPort({ host: '::1', port }).catch(() => {});
    assert.deepEqual(calls.splice(0), [{ host: '::1', port, exclusive: true }]);
    await checkPort({ host: '0.0.0.0', port }).catch(() => {});
    assert.deepEqual(calls.splice(0), [{ host: '0.0.0.0', port, exclusive: true }]);
  } finally { net.Server.prototype.listen = original; }
});

test('a busy 127.0.0.1 port does not block a different configured host, and the failure is about the host if it is unusable', async t => {
  const port = await occupied(t);
  await checkPort({ host: '::1', port }).then(() => {}, error => {
    assert.doesNotMatch(error.message, /already in use/);
    assert.match(error.message, /Use 127\.0\.0\.1 \(this computer only\): corepack pnpm run configure --host 127\.0\.0\.1/);
  });
  const selected = await checkout(t);
  assert.equal(run(selected, ['setup', '--host', '::1', '--port', String(port)]).status, 0);
  const result = await runAsync(selected, ['dev']);
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stderr, /already in use/);
});

test('CLASSRUP_DEBUG=1 adds sanitised technical details to every kind of error, and only then', async t => {
  const root = path.join(os.tmpdir(), 'my checkout');
  const home = path.join(os.tmpdir(), 'someone home');
  // Built with path.join so the separators are the platform's own (the redaction matches the root plus path.sep).
  const make = (code, extra = {}) => Object.assign(new Error(`${code}: boom, open '${path.join(root, '.classrup', 'x')}' and '${path.join(home, 'private', 'y')}'`), { code, syscall: 'open', errno: -2, ...extra });
  const errors = ['EACCES', 'EPERM', 'ENOSPC', 'EROFS', 'ENOENT', 'ENOTDIR', 'EEXIST', 'EBUSY', 'EISDIR', 'EMFILE', 'ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND', 'ERR_SOMETHING', 'EADDRINUSE', 'EADDRNOTAVAIL', 'EAFNOSUPPORT']
    .map(code => make(code, code.startsWith('EADDR') || code === 'EAFNOSUPPORT' ? { address: '127.0.0.1', port: 4173 } : {}));
  errors.push(new Error('Port must be fine.', { cause: new Error(`inner ${root}/z`) }), Object.assign(new Error('with cause'), { cause: 'string cause' }));
  for (const error of errors) {
    const plain = explainError(error, { root, home, debug: false });
    const detailed = explainError(error, { root, home, debug: true });
    assert.doesNotMatch(plain, /Technical details/, error.code);
    assert.ok(detailed.startsWith(plain), error.code);
    assert.match(detailed, /\nTechnical details \(CLASSRUP_DEBUG=1\): /, error.code);
    if (error.code) assert.match(detailed, new RegExp(`code=${error.code}`), error.code);
    if (error.syscall) assert.match(detailed, /syscall=open/, error.code);
    assert.ok(!detailed.includes(root) && !detailed.includes(home), `${error.code}: ${detailed}`);
    // The original message (shortened paths) is added when the plain text replaced it, and not repeated when it is the plain text.
    if (error.code) assert.match(detailed, /; message="[^"]*boom, open '\.classrup[\\/]+x' and '~[\\/]+private[\\/]+y'"/, error.code);
    else assert.doesNotMatch(detailed, /message=/);
  }
  const hostile = Object.assign(new Error('x\u001b[31m\u009b‮'), { code: 'EACCES\u001b', syscall: 'open\nfake' });
  const shown = explainError(hostile, { root, home, debug: true });
  assert.ok(!/[\u001b\u009b‮]/.test(shown), shown);
  assert.doesNotMatch(shown, /code=EACCES\u001b|syscall=open\nfake/);
  // End to end: a file where the settings folder should be is a real EEXIST from the file system.
  const selected = await checkout(t);
  await fs.writeFile(path.join(selected.directory, '.classrup'), 'not a folder');
  const quiet = run(selected, ['setup']);
  assert.equal(quiet.status, 1);
  assert.doesNotMatch(quiet.stderr, /Technical details|EEXIST/);
  noLeak(quiet.stderr, selected);
  const verbose = run(selected, ['setup'], { CLASSRUP_DEBUG: '1' });
  assert.equal(verbose.status, 1);
  assert.match(verbose.stderr, /Technical details \(CLASSRUP_DEBUG=1\): .*code=EEXIST.*syscall=mkdir/);
  assert.ok(!verbose.stderr.includes(selected.directory), verbose.stderr);
  assert.ok(!verbose.stderr.includes(os.homedir()) || os.homedir() === '/', verbose.stderr);
});

// Regression from the second review (W6r2-B1/B2): guidance must survive an account whose home folder cannot be resolved.
test('an unresolvable home folder still gives one line of guidance, not a raw stack', async t => {
  const selected = await checkout(t);
  const preload = path.join(selected.directory, 'no-home.mjs');
  await fs.writeFile(preload, "import os from 'node:os'; os.homedir = () => { throw new Error('uv_os_homedir returned ENOENT'); };\n");
  for (const debug of [false, true]) {
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, selected.script, 'bogus-command'], {
      cwd: selected.directory, env: { ...env, ...(debug ? { CLASSRUP_DEBUG: '1' } : {}) }, encoding: 'utf8', timeout: 60000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /^ClassRup: /, result.stderr);
    assert.doesNotMatch(result.stderr, /uv_os_homedir|ERR_SYSTEM_ERROR|\n\s+at /, result.stderr);
    noLeak(result.stderr, selected);
  }
});

test('a home folder that is the file system root is never used to rewrite text', () => {
  const root = path.join(os.tmpdir(), 'my checkout');
  const error = Object.assign(new Error('could not reach http://127.0.0.1:4173//x from /var/lib/other'), { code: 'EACCES', syscall: 'open' });
  for (const home of ['/', '']) {
    const detailed = explainError(error, { root, home, debug: true });
    assert.match(detailed, /http:\/\/127\.0\.0\.1:4173\/\/x from \/var\/lib\/other/, `home=${JSON.stringify(home)}: ${detailed}`);
    assert.doesNotMatch(detailed, /~/, `home=${JSON.stringify(home)}: ${detailed}`);
  }
});
