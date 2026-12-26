// tools/toolchain/check.mjs and doctor.mjs against throwaway fixture repositories.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPins, runCheck } from '../../tools/toolchain/check.mjs';
import { collectReport, formatReport } from '../../tools/toolchain/doctor.mjs';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const CHECK = join(REPO, 'tools/toolchain/check.mjs');
const SHA = 'a'.repeat(40);

const workflow = ({ toolchain = '1.97.0', msrv = '1.88.0', bindgen = '0.2.130', uses = `actions/checkout@${SHA}`, permissions = 'permissions:\n  contents: read\n' } = {}) =>
  `name: x\non: push\n${permissions}env:\n  RUST_TOOLCHAIN: ${toolchain}\n  MSRV_TOOLCHAIN: ${msrv}\n  WASM_BINDGEN_VERSION: ${bindgen}\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ${uses}\n`;
const manifest = (extra = {}) => JSON.stringify({ name: 'p', engines: { node: '>=22.18.0' }, ...extra });

const GOOD = {
  'package.json': manifest({ packageManager: 'pnpm@10.28.0', devDependencies: { yaml: '2.9.1', '@classrup/i18n': 'workspace:*' } }),
  'sdk/rust/rust-toolchain.toml': '[toolchain]\nchannel = "1.97.0"\n',
  'sdk/rust/Cargo.toml': '[workspace]\nmembers = ["crates/*"]\n\n[workspace.package]\nrust-version = "1.88"\n',
  'sdk/rust/wasm/Cargo.toml': '[dependencies]\nwasm-bindgen = "=0.2.130"\n',
  '.github/workflows/rust-sdk.yml': workflow(),
  'packages/a/package.json': manifest({ dependencies: { zod: '4.6.7' } }),
  'apps/b/package.json': manifest({ dependencies: { zod: '4.6.7' } }),
};

function fixture(t, overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'toolchain-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries({ ...GOOD, ...overrides })) {
    if (text === null) continue;
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  return root;
}
const ids = (result) => result.findings.map((f) => f.id);
const cli = (...args) => spawnSync(process.execPath, [CHECK, ...args], { encoding: 'utf8' });

test('a consistent repository passes with exit 0 in both output modes', (t) => {
  const root = fixture(t);
  assert.deepEqual(ids(runCheck(root)), []);
  assert.equal(cli('--root', root).status, 0);
  const json = cli('--root', root, '--json');
  assert.equal(json.status, 0);
  assert.equal(JSON.parse(json.stdout).ok, true);
});

const CASES = [
  ['toolchain channel differs from a workflow', { '.github/workflows/rust-sdk.yml': workflow({ toolchain: '1.96.0' }) }, /^rust-toolchain:\.github/],
  ['toolchain file lists components', { 'sdk/rust/rust-toolchain.toml': '[toolchain]\nchannel = "1.97.0"\ncomponents = ["clippy"]\n' }, /^rust-toolchain-extra:/],
  ['toolchain channel is not exact', { 'sdk/rust/rust-toolchain.toml': '[toolchain]\nchannel = "stable"\n' }, /^rust-toolchain-channel/],
  ['toolchain file missing', { 'sdk/rust/rust-toolchain.toml': null }, /^rust-toolchain-channel/],
  ['MSRV drift', { '.github/workflows/rust-sdk.yml': workflow({ msrv: '1.89.0' }) }, /^msrv:/],
  ['wasm-bindgen drift', { '.github/workflows/rust-sdk.yml': workflow({ bindgen: '0.2.131' }) }, /^wasm-bindgen:/],
  ['wasm-bindgen range instead of pin', { 'sdk/rust/wasm/Cargo.toml': '[dependencies]\nwasm-bindgen = "0.2.130"\n' }, /^wasm-bindgen-pin/],
  ['inexact packageManager', { 'package.json': manifest({ packageManager: 'pnpm@10' }) }, /^package-manager/],
  ['ranged root devDependency', { 'package.json': manifest({ packageManager: 'pnpm@10.28.0', devDependencies: { yaml: '^2.9.1' } }) }, /^dev-dependency:yaml/],
  ['dependency drift between packages', { 'apps/b/package.json': manifest({ dependencies: { zod: '4.6.6' } }) }, /^dependency-version:zod/],
  ['action pinned to a tag', { '.github/workflows/rust-sdk.yml': workflow({ uses: 'actions/checkout@v4' }) }, /^unpinned-action:.*actions\/checkout@v4$/],
  ['local action has no commit', { '.github/workflows/rust-sdk.yml': workflow({ uses: './.github/actions/x' }) }, /^unpinned-action:/],
  ['reusable workflow by branch', { '.github/workflows/y.yaml': `on: push\npermissions: {}\njobs:\n  a:\n    uses: o/r/.github/workflows/w.yml@main\n` }, /^unpinned-action:.*@main$/],
  ['workflow without permissions', { '.github/workflows/rust-sdk.yml': workflow({ permissions: '' }) }, /^permissions:/],
  ['engines.node disagreement', { 'apps/b/package.json': manifest({ engines: { node: '>=20' } }) }, /^engines-node:apps\/b/],
];
for (const [name, overrides, pattern] of CASES) {
  test(`finding: ${name}`, (t) => {
    const root = fixture(t, overrides);
    assert.ok(ids(runCheck(root)).some((id) => pattern.test(id)), ids(runCheck(root)).join(','));
    assert.equal(cli('--root', root).status, 1);
  });
}

test('a listed exception with a reason silences exactly its finding and stays visible', (t) => {
  const drift = { 'apps/b/package.json': manifest({ dependencies: { zod: '4.6.6' } }) };
  const root = fixture(t, { ...drift, 'tools/toolchain/exceptions.json': JSON.stringify({ exceptions: [{ id: 'dependency-version:zod', reason: 'owned elsewhere' }] }) });
  const result = runCheck(root);
  assert.equal(result.ok, true);
  assert.deepEqual(result.excepted.map((e) => [e.id, e.reason]), [['dependency-version:zod', 'owned elsewhere']]);
  assert.match(cli('--root', root).stdout, /dependency-version:zod.*owned elsewhere/);
});

test('a stale exception is an error', (t) => {
  const root = fixture(t, { 'tools/toolchain/exceptions.json': JSON.stringify({ exceptions: [{ id: 'dependency-version:zod', reason: 'gone' }] }) });
  assert.deepEqual(ids(runCheck(root)), ['stale-exception:dependency-version:zod']);
});

test('usage and unreadable input exit 2', (t) => {
  assert.equal(cli('--nope').status, 2);
  assert.equal(cli('--root').status, 2);
  for (const overrides of [
    { 'tools/toolchain/exceptions.json': JSON.stringify({ exceptions: [{ id: 'x', reason: ' ' }] }) },
    { 'package.json': '{' },
    { '.github/workflows/rust-sdk.yml': 'a: [' },
  ]) assert.equal(cli('--root', fixture(t, overrides)).status, 2);
});

test('output is deterministic', (t) => {
  const root = fixture(t, { 'apps/b/package.json': manifest({ engines: { node: '>=20' }, dependencies: { zod: '4.6.6' } }) });
  assert.equal(cli('--root', root, '--json').stdout, cli('--root', root, '--json').stdout);
});

test('this repository passes its own check', () => {
  assert.deepEqual(runCheck(REPO).findings, []);
});

const GIB = 1024 ** 3;
const facts = (over = {}) => ({ platform: 'linux', release: '6.18.44-secret-host', arch: 'x64', cpus: 8, totalMemory: 16 * GIB, availableMemory: 12 * GIB, freeDisk: 50 * GIB, node: '24.1.0', ...over });
function fakeRun(answers, calls = []) {
  return (command, args) => {
    calls.push([command, ...args].join(' '));
    return answers[[command, ...args].join(' ')] ?? null;
  };
}
const ANSWERS = {
  'corepack pnpm --version': '10.28.0\n',
  'git --version': 'git version 2.50.0\n',
  'rustup toolchain list': `stable-x86_64-unknown-linux-gnu (default)\n1.97.0-x86_64-unknown-linux-gnu (${homedir()}/x)\n1.88.0-x86_64-unknown-linux-gnu\n`,
  'rustup run 1.97.0 rustc --version': 'rustc 1.97.0 (abc 2026-07-07)\n',
  'rustup run 1.97.0 cargo --version': 'cargo 1.97.0 (abc 2026-06-30)\n',
  'rustup target list --installed --toolchain 1.97.0': 'thumbv7em-none-eabi\nwasm32-unknown-unknown\nx86_64-unknown-linux-gnu\n',
};

test('doctor reports a compatible machine without host names, users or paths', () => {
  const report = collectReport({ pins: readPins(REPO), system: facts(), run: fakeRun(ANSWERS) });
  assert.equal(report.ok, true, report.problems.join('; '));
  assert.equal(report.parallelism.heavyJobs, 8);
  const text = formatReport(report) + JSON.stringify(report);
  for (const secret of [hostname(), homedir(), 'secret-host', tmpdir() + '/']) assert.ok(!text.includes(secret), `leaked ${secret}`);
});

test('doctor limits parallelism by memory and by CPU count', () => {
  const jobs = (over) => collectReport({ pins: readPins(REPO), system: facts(over), run: fakeRun(ANSWERS) }).parallelism.heavyJobs;
  assert.equal(jobs({ totalMemory: 7 * GIB }), 3);
  assert.equal(jobs({ cpus: 2 }), 2);
  assert.equal(jobs({ totalMemory: GIB }), 1);
});

test('doctor fails closed on missing tools and never runs a command that could install', () => {
  const calls = [];
  const report = collectReport({ pins: readPins(REPO), system: facts({ node: '20.0.0' }), run: fakeRun({ 'rustup toolchain list': 'stable-x86_64-unknown-linux-gnu\n' }, calls) });
  assert.equal(report.ok, false);
  for (const word of [/Node/, /pnpm/, /git/, /1\.97\.0/]) assert.ok(report.problems.some((p) => word.test(p)), `${word}: ${report.problems}`);
  assert.ok(!calls.some((c) => /\b(install|add|update)\b|rustup run/.test(c)), calls.join(';'));
});

test('doctor command line: JSON report, exit 0 or 1, unknown option exits 2', () => {
  const doctor = join(REPO, 'tools/toolchain/doctor.mjs');
  const run = spawnSync(process.execPath, [doctor, '--json'], { encoding: 'utf8' });
  assert.ok([0, 1].includes(run.status), run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.ok, run.status === 0);
  assert.ok(!run.stdout.includes(homedir() + '/') && !run.stdout.includes(hostname()));
  assert.equal(spawnSync(process.execPath, [doctor, '--register']).status, 2);
});
