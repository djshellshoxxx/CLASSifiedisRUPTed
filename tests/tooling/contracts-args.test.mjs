// CLI argument handling for the protocol structural gates: --root forms, unknown flags, bad roots.
// A mistyped flag must fail loudly: silently running against the real repository gives a false PASS
// (and, with --update-baseline or --write, rewrites the real baseline or manifest).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { parseArgs, rootArg, UsageError } from '../../tools/contracts/args.mjs';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const TOOLS = join(REPO, 'tools/contracts');

function put(root, rel, text) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}
function run(script, args) {
  return spawnSync(process.execPath, [join(TOOLS, script), ...args], { encoding: 'utf8' });
}
function withRoot(fn) {
  const root = mkdtempSync(join(tmpdir(), 'contracts-args-'));
  try { return fn(root); } finally { rmSync(root, { recursive: true, force: true }); }
}

const SCRIPTS = [
  ['check.mjs', []],
  ['dup-protocol.mjs', []],
  ['app-boundary.mjs', []],
  ['vectors.mjs', []],
  ['report.mjs', ['--check']],
  ['doc-citations.mjs', []],
];

test('parseArgs accepts --root <dir> and --root=<dir> and resolves them', () => withRoot((root) => {
  assert.equal(parseArgs(['--root', root]).root, resolve(root));
  assert.equal(parseArgs([`--root=${root}`]).root, resolve(root));
  assert.equal(rootArg([`--root=${root}`]), resolve(root));
}));

test('parseArgs returns declared flags and value options', () => withRoot((root) => {
  const a = parseArgs(['--json', '--baseline-base=origin/main', '--root', root], { flags: ['json'], values: ['baseline-base'] });
  assert.equal(a.flags.has('json'), true);
  assert.equal(a.values.get('baseline-base'), 'origin/main');
  const b = parseArgs(['--baseline-base', 'HEAD~1'], { values: ['baseline-base'] });
  assert.equal(b.values.get('baseline-base'), 'HEAD~1');
}));

test('parseArgs rejects --root=, an unknown flag, a stray positional, a repeated --root and a missing directory', () => withRoot((root) => {
  assert.throws(() => parseArgs(['--root=']), (e) => e instanceof UsageError && /--root requires a directory/.test(e.message));
  assert.throws(() => parseArgs(['--root']), /--root requires a directory/);
  assert.throws(() => parseArgs(['--root', '--json'], { flags: ['json'] }), /--root requires a directory/);
  assert.throws(() => parseArgs(['--rot', root]), (e) => e instanceof UsageError && /unknown option --rot/.test(e.message));
  assert.throws(() => parseArgs(['--json'], {}), /unknown option --json/);
  assert.throws(() => parseArgs(['stray']), /unexpected argument: stray/);
  assert.throws(() => parseArgs(['--root', root, `--root=${root}`]), /--root given more than once/);
  assert.throws(() => parseArgs([`--root=${join(root, 'nope')}`]), /is not an existing directory/);
  assert.throws(() => parseArgs(['--flagless=1'], { flags: ['flagless'] }), /takes no value/);
  assert.throws(() => parseArgs(['--baseline-base'], { values: ['baseline-base'] }), /--baseline-base requires a value/);
}));

test('--root=<dir> is honoured by the real CLI (not silently ignored)', () => withRoot((root) => {
  put(root, 'packages/a/src/crypto.ts', 'export function canonicalJson(v: unknown) { return JSON.stringify(v); }\n');
  put(root, 'planning/compliance/baselines/dup-protocol.json', '{"schema_version":1,"gate":"dup-protocol","findings":[]}\n');
  const res = run('dup-protocol.mjs', [`--root=${root}`]);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /new duplicate definition: packages\/a\/src\/crypto\.ts canonical-json canonicalJson/);
  const spaced = run('dup-protocol.mjs', ['--root', root]);
  assert.equal(spaced.status, 1, spaced.stdout + spaced.stderr);
}));

test('--root=<dir> does not touch the real baseline: --update-baseline writes inside the given root only', () => withRoot((root) => {
  put(root, 'packages/a/src/crypto.ts', 'export function canonicalJson(v: unknown) { return JSON.stringify(v); }\n');
  const res = run('dup-protocol.mjs', ['--update-baseline', `--root=${root}`]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const base = JSON.parse(spawnSync('cat', [join(root, 'planning/compliance/baselines/dup-protocol.json')], { encoding: 'utf8' }).stdout);
  assert.deepEqual(base.findings.map((f) => f.symbol), ['canonicalJson']);
}));

test('every gate script exits 2 with a usage message on a nonexistent root, in both --root forms', () => withRoot((root) => {
  const gone = join(root, 'does-not-exist');
  for (const [script, extra] of SCRIPTS) {
    for (const args of [['--root', gone], [`--root=${gone}`]]) {
      const res = run(script, [...extra, ...args]);
      assert.equal(res.status, 2, `${script} ${args.join(' ')}: ${res.stdout}${res.stderr}`);
      assert.match(res.stderr, /is not an existing directory/, `${script} ${args.join(' ')}: ${res.stderr}`);
    }
  }
}));

test('every gate script rejects an unknown flag and a stray positional with exit 2 (no silent PASS)', () => {
  for (const [script, extra] of SCRIPTS) {
    const flag = run(script, [...extra, '--rot=/tmp']);
    assert.equal(flag.status, 2, `${script}: ${flag.stdout}${flag.stderr}`);
    assert.match(flag.stderr, /unknown option --rot/, script);
    const pos = run(script, [...extra, 'somewhere']);
    assert.equal(pos.status, 2, `${script}: ${pos.stdout}${pos.stderr}`);
    assert.match(pos.stderr, /unexpected argument: somewhere/, script);
  }
});

test('a flag that belongs to another gate is rejected (check.mjs does not take --update-baseline or --write)', () => {
  assert.equal(run('check.mjs', ['--update-baseline']).status, 2);
  assert.equal(run('check.mjs', ['--write']).status, 2);
  assert.equal(run('doc-citations.mjs', ['--write']).status, 2);
  assert.equal(run('dup-protocol.mjs', ['--write']).status, 2);
});
