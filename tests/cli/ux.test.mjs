// First-time-user usability of the setup tools: every failure says what happened,
// why, and what to do next, without raw error codes, absolute paths or secrets.
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import * as cli from '../../tools/cli/classrup.mjs';
import { ROOT, checkout, env, freePort, noLeak, occupied, run, runAsync, script } from './ux-support.mjs';

// Namespace access keeps one missing export from hiding every other result.
const { assertPackageManager, assertRuntime, checkPort, parseOptions, serve, setup, validateConfig } = cli;
const describeSettings = (...args) => cli.describeSettings(...args);
const explainError = (...args) => cli.explainError(...args);
const helpText = (...args) => cli.helpText(...args);

const here = path.dirname(fileURLToPath(import.meta.url));

test('configure before setup says to run setup, without errno text or paths', async t => {
  const selected = await checkout(t);
  const result = run(selected, ['configure', '--port', '4181']);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Missing local configuration\. Run corepack pnpm run setup\./);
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
    ['ENOTDIR', /not a folder/i, /real folders/],
    ['EEXIST', /in the way/i, /Move or delete it/],
    ['EBUSY', /in use by another program/i, /Close the other program/],
    ['EISDIR', /is a folder/i, /Move or delete the folder/],
    ['MODULE_NOT_FOUND', /required package is not installed/i, /corepack pnpm install --frozen-lockfile/],
    ['ERR_MODULE_NOT_FOUND', /required package is not installed/i, /corepack pnpm install --frozen-lockfile/],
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
  assert.match(text, /was not found\. Path: apps[\\/]pwa[\\/]index\.html\. Run corepack pnpm run doctor/);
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
  assert.match(noop.stdout, /^No option given; settings left as they are\. Current settings: host 127\.0\.0\.1 \(this computer only\), port 4180, base path \/\n/);
  assert.match(noop.stdout, /configure --port 4181/);
  assert.doesNotMatch(noop.stdout, /Nothing was changed/);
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
  const tooOld = spawnSync(process.execPath, ['--import', pathToFileURL(old).href, selected.script, 'search', '--file', 'x.json'], { cwd: selected.directory, env, encoding: 'utf8', timeout: 20000 });
  assert.equal(tooOld.status, 3);
  assert.match(tooOld.stderr, /^ClassRup: INFRASTRUCTURE_FAILURE: Public listing queries are unavailable\. Check Node >=22\.18\.0 and the installed pinned dependencies\.\nNext step: Your Node\.js is too old \(20\.11\.0\)\. Install Node 22\.18\.0 or newer, then check with: node --version\n$/);
  const wrongManager = run(selected, ['record', 'verify', '--file', 'x.json'], { npm_config_user_agent: 'unsupported/PRIVATE_VALUE' });
  assert.match(wrongManager.stderr, /Next step: .*pnpm 10\.28\.0/);
  assert.ok(!wrongManager.stderr.includes('PRIVATE_VALUE'));
  const json = run(selected, ['record', 'verify', '--file', 'x.json', '--json']);
  assert.equal(json.stderr, '');
  assert.equal(json.stdout, '{"schemaVersion":1,"command":"record.verify","ok":false,"error":{"code":"INFRASTRUCTURE_FAILURE","message":"Record verification is unavailable. Check Node >=22.18.0 and the installed pinned dependencies."}}\n');
});

// Tool files present but packages absent: the stubs stand in for sources whose own imports are not installed.
async function missingPackagesCheckout(t, body) {
  const selected = await checkout(t);
  for (const file of ['records.mjs', 'listings.mjs']) await fs.copyFile(path.join(ROOT, 'tools/cli', file), path.join(selected.directory, 'tools/cli', file));
  for (const name of ['kernel', 'security', 'federation', 'discovery']) {
    await fs.mkdir(path.join(selected.directory, 'packages', name, 'src'), { recursive: true });
    await fs.writeFile(path.join(selected.directory, 'packages', name, 'src/index.ts'), body);
  }
  return selected;
}
test('a real missing-packages checkout says packages are not installed; any other start-up failure is hedged', async t => {
  const missing = await missingPackagesCheckout(t, "import 'definitely-not-installed-package';\n");
  for (const args of [['record', 'verify', '--file', 'x.json'], ['search', '--file', 'x.json']]) {
    const result = run(missing, args);
    assert.equal(result.status, 3, args.join(' '));
    assert.match(result.stderr, /\nNext step: Packages are not installed\. Run: corepack pnpm install --frozen-lockfile\n$/, args.join(' '));
    noLeak(result.stderr, missing);
  }
  const broken = await missingPackagesCheckout(t, 'export const = ;\n');
  const result = run(broken, ['record', 'verify', '--file', 'x.json']);
  assert.equal(result.status, 3);
  assert.doesNotMatch(result.stderr, /Packages are not installed/);
  assert.match(result.stderr, /\nNext step: The tool could not start\. Run corepack pnpm run doctor to check your setup; for technical details, run the command again with CLASSRUP_DEBUG=1\.\n$/);
  noLeak(result.stderr, broken);
  const debug = run(broken, ['record', 'verify', '--file', 'x.json'], { CLASSRUP_DEBUG: '1' });
  assert.match(debug.stderr, /\nTechnical details \(CLASSRUP_DEBUG=1\): /);
  assert.ok(!debug.stderr.includes(broken.directory), debug.stderr);
  const json = run(broken, ['record', 'verify', '--file', 'x.json', '--json'], { CLASSRUP_DEBUG: '1' });
  assert.equal(json.stderr, '', 'JSON mode never prints diagnostics on stderr');
});

test('mistyped input is escaped completely: C0, DEL, C1 (CSI), bidirectional and line-separator characters', () => {
  const hostile = '\u001b[31m\u007f\u009b31m\u202etxt\u2028\u200b\ud83c';
  for (const attempt of [() => parseOptions([`--${hostile}`]), () => parseOptions([hostile])]) {
    assert.throws(attempt, error => {
      assert.ok(!/[\u0000-\u001f\u007f-\u009f\u202e\u2028\u200b]/.test(error.message), JSON.stringify(error.message));
      assert.match(error.message, /\\u009b/);
      assert.match(error.message, /\\u202e/);
      return true;
    });
  }
  const text = explainError(Object.assign(new Error('x'), { code: 'EACCES', path: path.join(ROOT, `a\u009b\u202eb`) }), { root: ROOT, home: '/home/someone' });
  assert.ok(!/[\u0000-\u001f\u007f-\u009f\u202e]/.test(text), JSON.stringify(text));
  const passthrough = explainError(new Error('plain\u009b\u202e text\nsecond line'), { root: ROOT, home: '/home/someone' });
  assert.equal(passthrough, 'plain?? text\nsecond line');
});

test('port guidance covers each failure with a different, valid suggestion and never shows a raw code', () => {
  const portProblem = (...args) => cli.portProblem(...args);
  assert.equal(portProblem({ host: '127.0.0.1', port: 4173, code: 'EADDRINUSE' }),
    'Port 4173 on 127.0.0.1 is already in use by another program. Stop the conflicting service (it may be another ClassRup window), or choose another port: corepack pnpm run configure --port 4181');
  assert.match(portProblem({ host: '127.0.0.1', port: 4181, code: 'EADDRINUSE' }), /--port 4182$/);
  assert.equal(portProblem({ host: '127.0.0.1', port: 80, code: 'EACCES' }),
    'Port 80 on 127.0.0.1 needs permissions this account does not have. Ports below 1024 are usually reserved; choose another port: corepack pnpm run configure --port 4181');
  for (const code of ['EADDRNOTAVAIL', 'EAFNOSUPPORT']) {
    assert.equal(portProblem({ host: '::1', port: 4173, code }), 'This computer has no address ::1. Use 127.0.0.1 (this computer only): corepack pnpm run configure --host 127.0.0.1', code);
    assert.equal(portProblem({ code }), 'The configured host is not available on this computer. Use 127.0.0.1 (this computer only): corepack pnpm run configure --host 127.0.0.1', code);
  }
  assert.equal(portProblem({ host: '127.0.0.1', port: 4173, code: 'ESOMETHING' }), 'Port 4173 on 127.0.0.1 cannot be used. Try another port: corepack pnpm run configure --port 4181');
  assert.equal(portProblem({}), 'The port ClassRup wants is already in use by another program. Stop the conflicting service (it may be another ClassRup window), or choose another port: corepack pnpm run configure --port 4181');
  assert.match(describeSettings({ schemaVersion: 1, host: '::', port: 4173, base: '/' }), /\(other devices on your network can connect\)/);
  assert.match(describeSettings({ schemaVersion: 1, host: 'localhost', port: 4173, base: '/' }), /\(this computer only\)/);
});

test('guidance is specific to where the failure happened and never points back at itself', () => {
  const root = path.join(os.tmpdir(), 'my checkout');
  const home = '/home/someone';
  const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  assert.match(explainError(enoent, { root, home, command: 'build' }), /Run corepack pnpm run doctor to see what is missing\./);
  const doctoring = explainError(enoent, { root, home, command: 'doctor' });
  assert.doesNotMatch(doctoring, /pnpm run doctor/);
  assert.match(doctoring, /Check that you are in the project folder and that the checkout is complete \(git status shows missing files\)\./);
  const notFolder = Object.assign(new Error('ENOTDIR'), { code: 'ENOTDIR', path: path.join(root, 'dist/app.js') });
  const derived = explainError(notFolder, { root, home });
  assert.match(derived, /Path: dist[\\/]app\.js\. Check that every part of this path is a folder, not a file\./);
  assert.doesNotMatch(derived, /\.classrup/);
  assert.match(explainError(Object.assign(new Error('x'), { code: 'ENOTDIR' }), { root, home }), /Check that the folders in your project path are real folders, not files\./);
  // A sibling folder that merely starts with the checkout's name is outside the checkout.
  const sibling = Object.assign(new Error('x'), { code: 'EACCES', path: `${root}-evil${path.sep}secret` });
  assert.doesNotMatch(explainError(sibling, { root, home }), /Path:|evil/);
  // Unknown system codes never print raw; they point at the opt-in details.
  const odd = explainError(Object.assign(new Error(`EXDEV: cross-device link, rename '${root}/a' -> '/elsewhere/b'`), { code: 'EXDEV' }), { root, home });
  assert.equal(odd, 'A file or system operation failed. Run corepack pnpm run doctor to check your setup. For technical details, run the command again with CLASSRUP_DEBUG=1.');
  assert.doesNotMatch(odd, /EXDEV|elsewhere/);
});
