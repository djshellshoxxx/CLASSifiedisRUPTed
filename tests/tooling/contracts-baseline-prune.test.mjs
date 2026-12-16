// Baseline prune-only gate: a PR may shrink a ratchet baseline but must not grow it.
// The base side is read with `git show <ref>:<path>`. Every test builds a throwaway git repo in a tmp dir.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { checkBaselinePruneOnly, BASELINE_DIR } from '../../tools/contracts/baseline-prune.mjs';
import { runAllGates } from '../../tools/contracts/check.mjs';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const SCRIPT = join(REPO, 'tools/contracts/baseline-prune.mjs');
const DUP = `${BASELINE_DIR}/dup-protocol.json`;
const APP = `${BASELINE_DIR}/app-boundary.json`;

function git(root, ...args) {
  const res = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd: root, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  assert.equal(res.status, 0, `git ${args.join(' ')}: ${res.stdout}${res.stderr}`);
  return res.stdout.trim();
}
function put(root, rel, text) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}
const dup = (findings, extra = {}) => `${JSON.stringify({ schema_version: 1, gate: 'dup-protocol', ...extra, findings }, null, 2)}\n`;
const app = (findings) => `${JSON.stringify({ schema_version: 1, gate: 'app-boundary', findings }, null, 2)}\n`;
const f1 = { file: 'packages/a/src/x.ts', kind: 'canonical-json', symbol: 'canonicalJson' };
const f2 = { file: 'packages/b/src/y.ts', kind: 'sha256-helper', symbol: 'sha256Hex' };
const f3 = { file: 'packages/c/src/z.ts', kind: 'base64url-codec', symbol: 'encodeBase64url' };

/** Creates a repo whose HEAD commit ('base') holds the given baseline files; the callback edits the working tree. */
function withRepo(baseFiles, fn) {
  const root = mkdtempSync(join(tmpdir(), 'contracts-prune-'));
  try {
    git(root, 'init', '-q', '-b', 'main');
    put(root, 'README.md', 'base\n');
    for (const [rel, text] of Object.entries(baseFiles)) put(root, rel, text);
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'base');
    return fn(root);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('an unchanged baseline passes', () => withRepo({ [DUP]: dup([f1, f2]), [APP]: app([]) }, (root) => {
  const res = checkBaselinePruneOnly(root, 'HEAD');
  assert.equal(res.ok, true, res.errors.join('\n'));
  assert.deepEqual(res.errors, []);
}));

test('pruning entries passes (the baseline may only shrink)', () => withRepo({ [DUP]: dup([f1, f2, f3]) }, (root) => {
  put(root, DUP, dup([f2]));
  const res = checkBaselinePruneOnly(root, 'HEAD');
  assert.equal(res.ok, true, res.errors.join('\n'));
}));

test('a baseline that gained an entry fails and names the entry and the file', () => withRepo({ [DUP]: dup([f1]) }, (root) => {
  put(root, DUP, dup([f1, f2]));
  const res = checkBaselinePruneOnly(root, 'HEAD');
  assert.equal(res.ok, false);
  assert.equal(res.errors.length, 1);
  assert.match(res.errors[0], new RegExp(`${DUP.replaceAll('/', '\\/')} gained 1 entry vs HEAD`));
  assert.match(res.errors[0], /packages\/b\/src\/y\.ts \| sha256-helper \| sha256Hex/);
}));

test('prune plus add in the same change is still growth and fails (the swap hides a new finding)', () => withRepo({ [DUP]: dup([f1, f2]) }, (root) => {
  put(root, DUP, dup([f2, f3]));
  const res = checkBaselinePruneOnly(root, 'HEAD');
  assert.equal(res.ok, false);
  assert.match(res.errors.join('\n'), /packages\/c\/src\/z\.ts \| base64url-codec \| encodeBase64url/);
}));

test('a change in a non-key field of an existing entry is not growth', () => withRepo({
  [APP]: app([{ file: 'apps/pwa/src/a.ts', specifier: '../../../packages/k/src/x.ts', target: 'packages/k/src/x.ts' }]),
}, (root) => {
  put(root, APP, app([{ file: 'apps/pwa/src/a.ts', specifier: '../../../packages/k/src/x.ts', target: 'renamed target text' }]));
  assert.equal(checkBaselinePruneOnly(root, 'HEAD').ok, true);
  put(root, APP, app([{ file: 'apps/pwa/src/a.ts', specifier: '../../../packages/k/src/x.ts', target: 't' }, { file: 'apps/pwa/src/b.ts', specifier: '../../../packages/k/src/y.ts', target: 't' }]));
  const grown = checkBaselinePruneOnly(root, 'HEAD');
  assert.equal(grown.ok, false);
  assert.match(grown.errors.join('\n'), /apps\/pwa\/src\/b\.ts \.\.\/\.\.\/\.\.\/packages\/k\/src\/y\.ts/);
}));

test('a new excluded_paths entry is growth too (it blinds the gate)', () => withRepo({
  [DUP]: dup([f1], { excluded_paths: [{ path: 'packages/p/src/oracles/', reason: 'oracles' }] }),
}, (root) => {
  put(root, DUP, dup([f1], { excluded_paths: [{ path: 'packages/p/src/oracles/', reason: 'oracles' }, { path: 'packages/q/src/', reason: 'hide everything' }] }));
  const res = checkBaselinePruneOnly(root, 'HEAD');
  assert.equal(res.ok, false);
  assert.match(res.errors.join('\n'), /excluded_paths gained 1 entry/);
}));

test('a baseline file that is new relative to the base is an introduction: allowed and noted, not growth', () => withRepo({ [DUP]: dup([f1]) }, (root) => {
  put(root, APP, app([{ file: 'apps/pwa/src/a.ts', specifier: '../../../packages/k/src/x.ts', target: 't' }]));
  const res = checkBaselinePruneOnly(root, 'HEAD');
  assert.equal(res.ok, true, res.errors.join('\n'));
  assert.ok(res.notes.some((n) => /app-boundary\.json is new relative to HEAD/.test(n)), res.notes.join('\n'));
}));

test('a deleted baseline file is not growth', () => withRepo({ [DUP]: dup([f1]), [APP]: app([]) }, (root) => {
  unlinkSync(join(root, APP));
  const res = checkBaselinePruneOnly(root, 'HEAD');
  assert.equal(res.ok, true, res.errors.join('\n'));
}));

test('the base is a ref, not HEAD: a committed branch that grew the baseline fails against main', () => withRepo({ [DUP]: dup([f1]) }, (root) => {
  git(root, 'checkout', '-q', '-b', 'feature');
  put(root, DUP, dup([f1, f2]));
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'grow');
  // Working tree equals HEAD (the PR merge commit in CI); the base is the other branch.
  assert.equal(checkBaselinePruneOnly(root, 'HEAD').ok, true);
  const res = checkBaselinePruneOnly(root, 'main');
  assert.equal(res.ok, false);
  assert.match(res.errors[0], /gained 1 entry vs main/);
}));

test('an unknown base ref fails closed with an instruction to fetch it', () => withRepo({ [DUP]: dup([f1]) }, (root) => {
  const res = checkBaselinePruneOnly(root, 'origin/main');
  assert.equal(res.ok, false);
  assert.match(res.errors.join('\n'), /base ref origin\/main not found; fetch it first/);
}));

test('refs that could be read as git options are rejected before git runs', () => withRepo({ [DUP]: dup([f1]) }, (root) => {
  for (const ref of ['--output=/tmp/x', '-p', 'a b', 'main;rm', '$(id)', '']) {
    const res = checkBaselinePruneOnly(root, ref);
    assert.equal(res.ok, false, ref);
    assert.match(res.errors.join('\n'), /not a valid git ref/, ref);
  }
}));

test('a base file that is not valid JSON, or a head file without findings, fails closed', () => withRepo({ [DUP]: '{not json' }, (root) => {
  put(root, DUP, dup([f1]));
  const badBase = checkBaselinePruneOnly(root, 'HEAD');
  assert.equal(badBase.ok, false);
  assert.match(badBase.errors.join('\n'), /base .*dup-protocol\.json is not valid JSON/);
}));

test('a head baseline that is not valid JSON fails closed', () => withRepo({ [DUP]: dup([f1]) }, (root) => {
  put(root, DUP, '{"findings": [');
  const res = checkBaselinePruneOnly(root, 'HEAD');
  assert.equal(res.ok, false);
  assert.match(res.errors.join('\n'), /head .*dup-protocol\.json is not valid JSON/);
}));

test('a directory that is not a git repository fails closed', () => {
  const root = mkdtempSync(join(tmpdir(), 'contracts-prune-nogit-'));
  try {
    put(root, DUP, dup([f1]));
    const res = checkBaselinePruneOnly(root, 'HEAD');
    assert.equal(res.ok, false);
    assert.match(res.errors.join('\n'), /base ref HEAD not found/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('CLI: exit 0 when pruned, exit 1 with a FAIL line on growth, exit 2 without --baseline-base or on an invalid ref', () => withRepo({ [DUP]: dup([f1, f2]) }, (root) => {
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  put(root, DUP, dup([f1]));
  const ok = run('--baseline-base=HEAD', `--root=${root}`);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /^PASS baseline-prune-only/m);
  put(root, DUP, dup([f1, f2, f3]));
  const bad = run('--baseline-base', 'HEAD', '--root', root);
  assert.equal(bad.status, 1, bad.stdout + bad.stderr);
  assert.match(bad.stdout, /^FAIL baseline-prune-only/m);
  assert.match(bad.stdout, /gained 1 entry vs HEAD/);
  const noFlag = run('--root', root);
  assert.equal(noFlag.status, 2, noFlag.stdout + noFlag.stderr);
  assert.match(noFlag.stderr, /--baseline-base requires a value|--baseline-base is required/);
  const dash = run('--baseline-base=-p', `--root=${root}`);
  assert.equal(dash.status, 1, dash.stdout + dash.stderr);
  assert.match(dash.stdout, /not a valid git ref/);
}));

test('check.mjs adds the baseline-prune-only gate only when a base ref is given', () => withRepo({ [DUP]: dup([f1]) }, (root) => {
  assert.ok(!runAllGates(root).some((g) => g.name === 'baseline-prune-only'));
  put(root, DUP, dup([f1, f2]));
  const gates = runAllGates(root, { baselineBase: 'HEAD' });
  const gate = gates.find((g) => g.name === 'baseline-prune-only');
  assert.ok(gate, gates.map((g) => g.name).join(','));
  assert.equal(gate.ok, false);
  assert.match(gate.errors.join('\n'), /gained 1 entry vs HEAD/);
  // check.mjs CLI: --baseline-base=<ref> is accepted and the gate shows in the output
  const cli = spawnSync(process.execPath, [join(REPO, 'tools/contracts/check.mjs'), '--baseline-base=HEAD', `--root=${root}`], { encoding: 'utf8' });
  assert.equal(cli.status, 1, cli.stdout + cli.stderr);
  assert.match(cli.stdout, /^FAIL baseline-prune-only/m);
}));

// Review finding: the key function must come from the baseline FILE NAME, never from a field the PR controls.
test('relabelling the gate field cannot hide growth (dup-protocol.json labelled app-boundary)', () => withRepo({ [DUP]: dup([f1]) }, (root) => {
  const added = { file: f1.file, kind: 'sha256-helper', symbol: 'sha256Hex' }; // new finding in an already-baselined file
  put(root, DUP, `${JSON.stringify({ schema_version: 1, gate: 'app-boundary', findings: [f1, added] }, null, 2)}\n`);
  const res = checkBaselinePruneOnly(root, 'HEAD');
  assert.equal(res.ok, false);
  assert.match(res.errors.join('\n'), /gate/i);
}));

test('a changed gate label fails even when no entry was added', () => withRepo({ [DUP]: dup([f1]) }, (root) => {
  put(root, DUP, `${JSON.stringify({ schema_version: 1, gate: 'something-else', findings: [f1] }, null, 2)}\n`);
  const res = checkBaselinePruneOnly(root, 'HEAD');
  assert.equal(res.ok, false);
  assert.match(res.errors.join('\n'), /gate/i);
}));

test('a finding without its gate key fields fails (it would otherwise collapse onto one key)', () => withRepo({ [DUP]: dup([f1]) }, (root) => {
  put(root, DUP, dup([f1, { file: f1.file }, { file: f1.file, other: 1 }]));
  const res = checkBaselinePruneOnly(root, 'HEAD');
  assert.equal(res.ok, false);
  assert.match(res.errors.join('\n'), /key field|missing/i);
}));

test('a baseline file with no registered gate key fails closed', () => withRepo({ [`${BASELINE_DIR}/mystery.json`]: `${JSON.stringify({ schema_version: 1, gate: 'mystery', findings: [{ a: 1 }] })}\n` }, (root) => {
  put(root, `${BASELINE_DIR}/mystery.json`, `${JSON.stringify({ schema_version: 1, gate: 'mystery', findings: [{ a: 1 }, { a: 2 }] })}\n`);
  const res = checkBaselinePruneOnly(root, 'HEAD');
  assert.equal(res.ok, false);
  assert.match(res.errors.join('\n'), /registered|unknown gate|mystery/i);
}));
