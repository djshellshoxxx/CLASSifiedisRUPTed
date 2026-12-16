// First-time-user usability of the setup tools: every failure says what happened,
// why, and what to do next, without raw error codes, absolute paths or secrets.
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import * as cli from '../../tools/cli/classrup.mjs';

// Namespace access keeps one missing export from hiding every other result.
const { ROOT, assertPackageManager, assertRuntime, checkPort, parseOptions, serve, setup, validateConfig } = cli;
const describeSettings = (...args) => cli.describeSettings(...args);
const explainError = (...args) => cli.explainError(...args);
const helpText = (...args) => cli.helpText(...args);

const script = path.join(ROOT, 'tools/cli/classrup.mjs');
const env = { ...process.env, npm_config_user_agent: 'pnpm/10.28.0 npm/? node/v22.18.0' };
const here = path.dirname(fileURLToPath(import.meta.url));

/** A checkout holding only the script and manifest: no installed packages, no settings. */
async function checkout(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'classrup ux with spaces '));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.mkdir(path.join(directory, 'tools/cli'), { recursive: true });
  await fs.copyFile(script, path.join(directory, 'tools/cli/classrup.mjs'));
  await fs.copyFile(path.join(ROOT, 'package.json'), path.join(directory, 'package.json'));
  return { directory, script: path.join(directory, 'tools/cli/classrup.mjs') };
}
function run(selected, args, extraEnv = {}) {
  return spawnSync(process.execPath, [selected.script, ...args], { cwd: selected.directory, env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 20000 });
}
function runAsync(selected, args) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [selected.script, ...args], { cwd: selected.directory, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
}
async function freePort() {
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return port;
}
async function occupied(t) {
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => probe.close(resolve)));
  return probe.address().port;
}
const noLeak = (text, selected) => {
  assert.ok(!text.includes(selected.directory), `output leaks the checkout path: ${text}`);
  assert.ok(!text.includes(os.tmpdir()), `output leaks a temporary path: ${text}`);
  assert.ok(!/\bE[A-Z]{3,}\b/.test(text), `output shows a raw error code: ${text}`);
};

test('configure before setup says to run setup, without errno text or paths', async t => {
  const selected = await checkout(t);
  const result = run(selected, ['configure', '--port', '4181']);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Missing local configuration\. Run (?:corepack )?pnpm run setup\./);
  noLeak(result.stderr, selected);
});

test('build and dev before installing packages say how to install, without module paths', async t => {
  const selected = await checkout(t);
  assert.equal(run(selected, ['setup', '--port', String(await freePort())]).status, 0);
  for (const command of ['build', 'dev']) {
    const result = run(selected, [command]);
    assert.equal(result.status, 1, command);
    assert.match(result.stderr, /corepack pnpm install --frozen-lockfile/, command);
    assert.doesNotMatch(result.stderr, /imported from|Cannot find package/, command);
    noLeak(result.stderr, selected);
  }
});

test('an occupied port is explained in plain words with the exact command to pick another', async t => {
  const port = await occupied(t);
  await assert.rejects(checkPort({ host: '127.0.0.1', port }), error => {
    assert.match(error.message, new RegExp(`Port ${port} on 127\\.0\\.0\\.1 is already in use`));
    assert.match(error.message, /Stop the conflicting service/);
    assert.match(error.message, /corepack pnpm run configure --port \d+/);
    assert.doesNotMatch(error.message, /EADDRINUSE|local\.json/);
    return true;
  });
});

test('preview on an occupied port gives the same guidance instead of a raw listen error', async t => {
  const port = await occupied(t);
  const selected = await checkout(t);
  await setup(selected.directory, { port });
  await fs.mkdir(path.join(selected.directory, 'dist'));
  await fs.writeFile(path.join(selected.directory, 'dist/index.html'), '<title>x</title>');
  await assert.rejects(serve(selected.directory), error => {
    assert.match(error.message, /already in use/);
    assert.match(error.message, /configure --port/);
    assert.doesNotMatch(error.message, /EADDRINUSE|listen/);
    return true;
  });
});

test('dev checks the port before spending time on a build', async t => {
  const port = await occupied(t);
  const selected = await checkout(t);
  assert.equal(run(selected, ['setup', '--port', String(port)]).status, 0);
  const result = await runAsync(selected, ['dev']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /already in use/);
  assert.doesNotMatch(result.stderr, /esbuild|imported from/);
});

test('help is organised, starts with a quick start and lists every command', () => {
  const text = helpText();
  assert.match(text, /^ClassRup local tools/);
  assert.match(text, /Quick start/);
  for (const command of ['setup', 'configure', 'doctor', 'dev', 'build', 'preview', 'record', 'listing', 'search', '--version']) {
    assert.match(text, new RegExp(`^  ${command}\\s`, 'm'), `${command} is listed`);
  }
  assert.match(text, /Exit codes/);
  assert.match(text, /Ctrl\+C/);
  assert.match(text, /corepack pnpm run setup/);
});

test('each command has its own focused help that stays on stdout with exit 0', () => {
  const selected = { directory: ROOT, script };
  const expectations = {
    setup: [/--host HOST/, /--non-interactive/, /preserves/i, /^(?![\s\S]*listing show)/],
    configure: [/--port PORT/, /configure --port 4181/, /^(?![\s\S]*--non-interactive)/],
    doctor: [/Node/, /port/i, /^(?![\s\S]*--min-price)/],
    dev: [/Ctrl\+C/, /build/i],
    build: [/dist\//, /HTTPS/],
    preview: [/dist\//, /build first/i],
    record: [/record verify --file FILE \[--json\]/, /^(?![\s\S]*--min-price)/],
    listing: [/listing list --file FILE/, /listing show --file FILE/, /^(?![\s\S]*--min-price)/],
    search: [/search --file FILE/, /--min-price/, /^(?![\s\S]*listing show)/],
  };
  for (const [command, patterns] of Object.entries(expectations)) {
    const result = run(selected, [command, '--help']);
    assert.equal(result.status, 0, command);
    assert.equal(result.stderr, '', command);
    assert.match(result.stdout, /^Usage:/m, command);
    for (const pattern of patterns) assert.match(result.stdout, pattern, `${command} ${pattern}`);
    assert.ok(result.stdout.split('\n').length < 40, `${command} help stays short`);
  }
});

test('help keeps global precedence for --version and unknown commands', () => {
  const selected = { directory: ROOT, script };
  for (const args of [['--help'], ['--version', '--help'], ['unknown', '--help']]) {
    const result = run(selected, args);
    assert.equal(result.status, 0, args.join(' '));
    assert.match(result.stdout, /Quick start/, args.join(' '));
  }
});

test('an unknown command is named, short, and points to help (exit 1, stderr only)', () => {
  const selected = { directory: ROOT, script };
  const result = run(selected, ['bogus']);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^ClassRup: Unknown command "bogus"\./);
  assert.match(result.stderr, /node tools\/cli\/classrup\.mjs --help/);
  assert.ok(result.stderr.split('\n').length < 8, 'does not dump the full help');
  // Terminal control sequences in a mistyped command are not echoed raw.
  const hostile = run(selected, ['\u001b[31mred']);
  assert.ok(!hostile.stderr.includes('\u001b'));
  // Options on an unknown command do not produce a misleading "options" error.
  assert.match(run(selected, ['bogus', '--port', '1']).stderr, /Unknown command "bogus"/);
});

test('running with no command explains that a command is needed', () => {
  const result = run({ directory: ROOT, script }, []);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^ClassRup: No command given\./);
  assert.match(result.stderr, /setup/);
  assert.match(result.stderr, /--help/);
  assert.ok(result.stderr.split('\n').length < 8);
});

test('option mistakes say which option and what to type', () => {
  assert.throws(() => parseOptions(['--port']), /--port needs a value, for example --port 4180/);
  assert.throws(() => parseOptions(['--host', '--port', '1']), /--host needs a value/);
  assert.throws(() => parseOptions(['extra']), /Unexpected argument "extra"/);
  assert.throws(() => parseOptions(['--bogus', '1']), /Unknown option "--bogus"\. Valid options: --host, --port, --base, --non-interactive\./);
  assert.throws(() => parseOptions(['--port', 'abc']), /Port must be a whole number from 1 to 65535, for example --port 4180\./);
  assert.throws(() => validateConfig({ schemaVersion: 1, host: 'example.com', port: 1, base: '/' }), /Host must be one of/);
  assert.throws(() => parseOptions(['--\u001b[31mx']), error => !error.message.includes('\u001b'));
});

test('setup that would change existing settings shows both values and the exact next command', async t => {
  const selected = await checkout(t);
  await setup(selected.directory, { port: 4173 });
  await assert.rejects(setup(selected.directory, { port: 4999 }), error => {
    assert.match(error.message, /Existing port is 4173, but 4999 was requested/);
    assert.match(error.message, /Setup preserves existing settings/);
    assert.match(error.message, /corepack pnpm run configure --port 4999/);
    return true;
  });
});

test('wrong Node and wrong package manager errors say what was detected and how to fix it', () => {
  assert.throws(() => assertRuntime('20.11.0'), error => {
    assert.match(error.message, /Node 20\.11\.0 is unsupported/);
    assert.match(error.message, /22\.18\.0 or newer/);
    assert.match(error.message, /node --version/);
    return true;
  });
  assert.throws(() => assertPackageManager('pnpm/9.0.0 npm/? node/v22.0.0'), error => {
    assert.match(error.message, /pinned pnpm 10\.28\.0/);
    assert.match(error.message, /pnpm 9\.0\.0/);
    assert.match(error.message, /corepack pnpm run setup/);
    return true;
  });
  assert.throws(() => assertPackageManager('npm/10.0.0 node/v22.0.0'), /npm 10\.0\.0/);
  // An unrecognised or hostile agent string is never echoed.
  assert.throws(() => assertPackageManager('evil/PRIVATE_VALUE\u001b[31m'), error => !/PRIVATE_VALUE|\u001b/.test(error.message) && /pinned pnpm/.test(error.message));
});

test('unexpected system errors become plain guidance with no codes or private paths', () => {
  const root = path.join(os.tmpdir(), 'my checkout');
  const home = '/home/someone';
  const system = (code, message) => Object.assign(new Error(`${code}: ${message}, open '${root}/.classrup/x'`), { code });
  const cases = [
    ['EACCES', /Permission denied/, /folder you own/],
    ['EPERM', /Permission denied/, /folder you own/],
    ['ENOSPC', /disk is full/i, /free some space/i],
    ['EROFS', /read-only/i, /writable/i],
    ['ENOENT', /was not found/i, /pnpm run doctor/],
    ['ENOTDIR', /not a folder/i, /\.classrup/],
  ];
  for (const [code, why, next] of cases) {
    const text = explainError(system(code, 'x'), { root, home });
    assert.match(text, why, code);
    assert.match(text, next, code);
    assert.ok(!text.includes(root) && !text.includes(code), `${code}: ${text}`);
  }
  const missing = explainError(Object.assign(new Error(`Cannot find package 'esbuild' imported from ${root}/tools/cli/classrup.mjs`), { code: 'ERR_MODULE_NOT_FOUND' }), { root, home });
  assert.match(missing, /corepack pnpm install --frozen-lockfile/);
  assert.ok(!missing.includes(root));
  const portTaken = explainError(Object.assign(new Error('listen EADDRINUSE: address already in use 127.0.0.1:4173'), { code: 'EADDRINUSE' }), { root, home });
  assert.match(portTaken, /already in use/);
  assert.match(portTaken, /configure --port/);
  // Our own curated messages pass through; paths inside unknown errors are shortened.
  assert.equal(explainError(new Error('Port must be fine.'), { root, home }), 'Port must be fine.');
  const shortened = explainError(new Error(`Build failed at ${root}/apps/pwa/src/main.ts and ${home}/secret/file`), { root, home });
  assert.ok(!shortened.includes(root) && !shortened.includes(home), shortened);
  assert.match(shortened, /apps\/pwa\/src\/main\.ts/);
  assert.equal(explainError('not an error', { root, home }), 'Something unexpected went wrong. Run corepack pnpm run doctor, then try again.');
});

test('system errors keep a checkout-relative path for debugging, never an outside or absolute one', () => {
  const root = path.join(os.tmpdir(), 'my checkout');
  const inside = Object.assign(new Error('ENOENT'), { code: 'ENOENT', path: path.join(root, 'apps/pwa/index.html') });
  const text = explainError(inside, { root, home: '/home/someone' });
  assert.match(text, /was not found\. Path: apps\/pwa\/index\.html\. Run corepack pnpm run doctor/);
  assert.ok(!text.includes(root));
  const outside = Object.assign(new Error('EACCES'), { code: 'EACCES', path: '/home/someone/private/file' });
  const hidden = explainError(outside, { root, home: '/home/someone' });
  assert.ok(!hidden.includes('/home/someone') && !hidden.includes('Path:'), hidden);
  const hostile = Object.assign(new Error('EACCES'), { code: 'EACCES', path: path.join(root, 'a\u001b[31mb') });
  assert.ok(!explainError(hostile, { root, home: '/home/someone' }).includes('\u001b'));
});

test('settings are described in plain words that a first-time user can act on', () => {
  assert.equal(describeSettings({ schemaVersion: 1, host: '127.0.0.1', port: 4173, base: '/' }),
    'host 127.0.0.1 (this computer only), port 4173, base path /');
  assert.match(describeSettings({ schemaVersion: 1, host: '0.0.0.0', port: 80, base: '/classrup/' }), /other devices on your network/);
});

test('setup, repeat setup and no-op configure print settings and the next step', async t => {
  const selected = await checkout(t);
  const created = run(selected, ['setup', '--port', '4180']);
  assert.equal(created.status, 0, created.stderr);
  assert.match(created.stdout, /^Created \.classrup\/local\.json/);
  assert.match(created.stdout, /port 4180/);
  assert.match(created.stdout, /Browser vault data is untouched/);
  assert.match(created.stdout, /Next: corepack pnpm run doctor/);
  const repeat = run(selected, ['setup']);
  assert.match(repeat.stdout, /^Preserved \.classrup\/local\.json/);
  assert.match(repeat.stdout, /port 4180/);
  const noop = run(selected, ['configure']);
  assert.equal(noop.status, 0, noop.stderr);
  assert.match(noop.stdout, /Nothing was changed/);
  assert.match(noop.stdout, /configure --port 4181/);
  assert.doesNotMatch(noop.stdout, /Updated/);
  const changed = run(selected, ['configure', '--port', '4182']);
  assert.match(changed.stdout, /^Updated/);
  assert.match(changed.stdout, /port 4182/);
  assert.match(changed.stdout, /Next: corepack pnpm run doctor/);
});

test('no setup tool output uses color or escape sequences, so NO_COLOR needs no handling', async t => {
  const selected = await checkout(t);
  for (const args of [['--help'], ['setup'], ['setup'], ['configure'], ['bogus'], ['setup', '--port']]) {
    const result = run(selected, args, { NO_COLOR: '' , FORCE_COLOR: '1' });
    assert.ok(!`${result.stdout}${result.stderr}`.includes('\u001b'), args.join(' '));
  }
});

test('package scripts that users are told to run exist', async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(here, '../../package.json'), 'utf8'));
  for (const name of ['setup', 'configure', 'doctor', 'dev', 'build', 'preview']) assert.ok(manifest.scripts[name], name);
});

test('domain commands add one plain next-step line in human mode and leave JSON unchanged', async t => {
  // The real tool files and installed packages are needed here, so run the real script from a scratch folder.
  const scratch = await checkout(t);
  const selected = { directory: scratch.directory, script };
  const missing = path.join(selected.directory, 'PRIVATE_NAME.json');
  const human = run(selected, ['record', 'verify', '--file', missing]);
  assert.equal(human.status, 3);
  assert.equal(human.stdout, '');
  const lines = human.stderr.trimEnd().split('\n');
  assert.equal(lines[0], 'ClassRup: FILE_UNREADABLE: Unable to read the selected local file.');
  assert.match(lines[1], /^Next step: Check the file path is spelled correctly and that you can read the file\.$/);
  assert.equal(lines.length, 2);
  assert.ok(!human.stderr.includes('PRIVATE_NAME'));
  const json = run(selected, ['record', 'verify', '--file', missing, '--json']);
  assert.equal(json.stderr, '');
  assert.equal(json.stdout, '{"schemaVersion":1,"command":"record.verify","ok":false,"error":{"code":"FILE_UNREADABLE","message":"Unable to read the selected local file."}}\n');
  const usage = run(selected, ['search']);
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /^ClassRup: USAGE: .*\nNext step: Example: node tools\/cli\/classrup\.mjs search --file listing\.json --query bicycle \(details: node tools\/cli\/classrup\.mjs search --help\)\n$/);
  const recordUsage = run(selected, ['record']);
  assert.match(recordUsage.stderr, /Next step: Example: node tools\/cli\/classrup\.mjs record verify --file listing\.json/);
});

test('infrastructure failures say whether Node or the installed packages are the problem, in human mode only', async t => {
  const selected = await checkout(t);
  const old = path.join(selected.directory, 'old-node.mjs');
  await fs.writeFile(old, "Object.defineProperty(process.versions, 'node', { value: '20.11.0', configurable: true });\n");
  const tooOld = spawnSync(process.execPath, ['--import', old, selected.script, 'search', '--file', 'x.json'], { cwd: selected.directory, env, encoding: 'utf8', timeout: 20000 });
  assert.equal(tooOld.status, 3);
  assert.match(tooOld.stderr, /^ClassRup: INFRASTRUCTURE_FAILURE: Public listing queries are unavailable\. Check Node >=22\.18\.0 and the installed pinned dependencies\.\nNext step: Your Node\.js is too old \(20\.11\.0\)\. Install Node 22\.18\.0 or newer, then check with: node --version\n$/);
  const noPackages = run(selected, ['record', 'verify', '--file', 'x.json']);
  assert.equal(noPackages.status, 3);
  assert.match(noPackages.stderr, /\nNext step: Packages are not installed\. Run: corepack pnpm install --frozen-lockfile\n$/);
  const wrongManager = run(selected, ['record', 'verify', '--file', 'x.json'], { npm_config_user_agent: 'unsupported/PRIVATE_VALUE' });
  assert.match(wrongManager.stderr, /Next step: .*pnpm 10\.28\.0/);
  assert.ok(!wrongManager.stderr.includes('PRIVATE_VALUE'));
  const json = run(selected, ['record', 'verify', '--file', 'x.json', '--json']);
  assert.equal(json.stderr, '');
  assert.equal(json.stdout, '{"schemaVersion":1,"command":"record.verify","ok":false,"error":{"code":"INFRASTRUCTURE_FAILURE","message":"Record verification is unavailable. Check Node >=22.18.0 and the installed pinned dependencies."}}\n');
});
