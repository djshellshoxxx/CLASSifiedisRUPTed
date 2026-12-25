import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { testRepo } from '../../tools/inventory/test-repo.mjs';
import { inventory, supportsAheadBehind, render } from '../../tools/inventory/branches.mjs';

const CLI = 'tools/inventory/branches.mjs';
const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });

/** main has one commit after the fork; a <- b are stacked; c overlaps a; merged is in main; twin equals c. */
function fixture(t) {
  const repo = testRepo(t);
  const { git, commit, publish } = repo;
  commit({ 'README.md': 'base\n' });
  publish('merged');
  git('switch', '-q', '-c', 'a');
  commit({ 'src/shared.txt': 'a\n' });
  publish('a');
  git('switch', '-q', '-c', 'b');
  commit({ 'src/b.txt': 'b\n' });
  publish('b');
  git('switch', '-q', '-c', 'c', 'main');
  commit({ 'src/shared.txt': 'c\n', 'docs/c.md': 'c\n' });
  publish('c');
  publish('twin');
  git('switch', '-q', 'main');
  commit({ 'main.txt': 'm\n' });
  publish('main');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  return repo;
}
const byName = (report) => Object.fromEntries(report.branches.map((b) => [b.name, b]));

test('reports ahead/behind, containment, stacking and changed files', (t) => {
  const { root, git } = fixture(t);
  const report = inventory({ root });
  const branches = byName(report);
  assert.deepEqual(Object.keys(branches), ['a', 'b', 'c', 'merged', 'twin']);
  assert.equal(branches.a.sha, git('rev-parse', 'a'));
  assert.deepEqual([branches.a.ahead, branches.a.behind, branches.a.merged], [1, 1, false]);
  assert.deepEqual(branches.a.containedIn, ['b']);
  assert.deepEqual(branches.a.files, ['src/shared.txt']);
  assert.deepEqual(branches.b.files, ['src/b.txt', 'src/shared.txt']);
  assert.deepEqual(branches.b.containedIn, []);
  assert.deepEqual(branches.c.sameAs, ['twin']);
  assert.deepEqual([branches.merged.merged, branches.merged.containedIn, branches.merged.files], [true, null, []]);
  assert.equal(report.complete, true);
});

test('orders contained branches first and pairs only non-stacked branches sharing files', (t) => {
  const { root } = fixture(t);
  const report = inventory({ root });
  assert.deepEqual(report.order, ['a', 'c', 'twin', 'b']);
  assert.deepEqual(report.overlaps.map((o) => [o.a, o.b, o.files]), [
    ['a', 'c', ['src/shared.txt']], ['a', 'twin', ['src/shared.txt']],
    ['b', 'c', ['src/shared.txt']], ['b', 'twin', ['src/shared.txt']],
  ]);
});

test('--paths limits files and overlaps to the given prefixes', (t) => {
  const { root } = fixture(t);
  const report = inventory({ root, paths: ['docs/'] });
  assert.deepEqual(byName(report).c.files, ['docs/c.md']);
  assert.deepEqual(byName(report).a.files, []);
  assert.deepEqual(report.overlaps, []);
});

test('the rev-list fallback gives the same counts as for-each-ref ahead-behind', (t) => {
  const { root } = fixture(t);
  assert.deepEqual(inventory({ root, aheadBehind: false }), inventory({ root, aheadBehind: true }));
  assert.equal(supportsAheadBehind('git version 2.41.0'), true);
  assert.equal(supportsAheadBehind('git version 3.0.0'), true);
  assert.equal(supportsAheadBehind('git version 2.40.1.windows.1'), false);
  assert.equal(supportsAheadBehind('nonsense'), false);
});

test('a branch with unrelated history is reported as unknown, not as unchanged', (t) => {
  const { root, git, commit, publish } = fixture(t);
  git('switch', '-q', '--orphan', 'orphan');
  commit({ 'o.txt': 'o\n' });
  publish('orphan');
  const report = inventory({ root });
  assert.equal(byName(report).orphan.files, null);
  assert.equal(report.complete, false);
  assert.match(report.warnings.join('\n'), /orphan/);
  assert.match(render(report), /orphan.*files unknown/);
  assert.equal(run('--root', root).status, 1);
});

test('the CLI prints JSON and human output and only reads', (t) => {
  const { root } = fixture(t);
  const refs = () => execFileSync('git', ['-C', root, 'for-each-ref'], { encoding: 'utf8' });
  const before = refs();
  const json = run('--root', root, '--json', '--paths', 'src/');
  assert.equal(json.status, 0, json.stderr);
  assert.equal(JSON.parse(json.stdout).branches.length, 5);
  const human = run('--root', root);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /base origin\/main/);
  assert.equal(refs(), before);
});

test('option-like refs, unknown refs and unknown options exit 2', (t) => {
  const { root } = fixture(t);
  for (const args of [['--base=-x'], ['--base', 'nope'], ['--remote=-o'], ['--remote', 'o*'], ['--remote', 'absent'], ['--bogus'], ['--paths', ',']]) {
    const result = run('--root', root, ...args);
    assert.equal(result.status, 2, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
    assert.ok(result.stderr.length > 0);
  }
});
