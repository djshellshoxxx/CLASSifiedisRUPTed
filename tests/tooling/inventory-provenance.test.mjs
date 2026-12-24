import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testRepo } from '../../tools/inventory/test-repo.mjs';
import { parseRange, provenance } from '../../tools/inventory/commit-provenance.mjs';

const CLI = 'tools/inventory/commit-provenance.mjs';
const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });

/** work = one commit copied to main, one copied to another branch, one original; plus a branch stacked on work. */
function fixture(t) {
  const repo = testRepo(t);
  const { git, commit, publish } = repo;
  commit({ 'README.md': 'base\n' });
  publish('main');
  git('switch', '-q', '-c', 'work');
  const inMain = commit({ 'a.txt': 'a\n' }, 'add a');
  const inOther = commit({ 'b.txt': 'b\n' }, 'add b');
  const original = commit({ 'c.txt': 'c\n' }, 'add c');
  publish('work');
  git('switch', '-q', '-c', 'stacked');
  commit({ 'd.txt': 'd\n' }, 'add d');
  publish('stacked');
  git('switch', '-q', 'main');
  commit({ 'main.txt': 'm\n' });
  git('cherry-pick', inMain);
  const mainCopy = git('rev-parse', 'HEAD');
  publish('main');
  git('switch', '-q', '-c', 'other');
  git('cherry-pick', inOther);
  const otherCopy = git('rev-parse', 'HEAD');
  publish('other');
  return { ...repo, inMain, inOther, original, mainCopy, otherCopy };
}

test('commits whose patch already exists in base or another branch are listed with where', (t) => {
  const { root, inMain, inOther, mainCopy, otherCopy } = fixture(t);
  const report = provenance({ root, range: 'origin/main..origin/work', base: 'origin/main' });
  assert.equal(report.commits, 3);
  assert.equal(report.complete, true);
  assert.deepEqual(report.duplicates.map((d) => [d.sha, d.subject, d.inBase, d.matches]), [
    [inMain, 'add a', false, [{ sha: mainCopy, inBase: true, branches: ['other'] }]],
    [inOther, 'add b', false, [{ sha: otherCopy, inBase: false, branches: ['other'] }]],
  ]);
});

test('a branch that merely contains the same commit is stacking, not duplication', (t) => {
  const { root, original } = fixture(t);
  const report = provenance({ root, range: `${original}~1..${original}` });
  assert.deepEqual(report.duplicates, []);
});

test('a commit that is itself already in the base is reported', (t) => {
  const { root, mainCopy } = fixture(t);
  const report = provenance({ root, range: `${mainCopy}~1..${mainCopy}` });
  assert.deepEqual(report.duplicates.map((d) => [d.sha, d.inBase]), [[mainCopy, true]]);
});

test('different content for the same file is not a duplicate, including binary content', (t) => {
  const { root, git } = fixture(t);
  const binary = (branch, bytes) => {
    git('switch', '-q', '-c', branch, 'main');
    writeFileSync(join(root, 'blob.bin'), Buffer.from(bytes));
    git('add', '-A');
    git('commit', '-q', '-m', branch);
    git('update-ref', `refs/remotes/origin/${branch}`, 'HEAD');
  };
  binary('bin1', [0, 1, 2]);
  binary('bin2', [0, 9, 9]);
  assert.deepEqual(provenance({ root, range: 'origin/main..origin/bin1' }).duplicates, []);
});

test('ranges are validated and the CLI exit status reflects findings', (t) => {
  const { root, original } = fixture(t);
  for (const bad of [undefined, '', 'a', 'a...b', '..b', 'a..', '-x..b', 'a..--all']) assert.throws(() => parseRange(bad), /range/, String(bad));
  assert.equal(run('--root', root, 'origin/main..origin/work').status, 1);
  const clean = run(`${original}~1..${original}`, '--root', root);
  assert.equal(clean.status, 0, clean.stderr);
  const json = run('origin/main..origin/work', '--root', root, '--json');
  assert.equal(JSON.parse(json.stdout).duplicates.length, 2);
  assert.match(run('origin/main..origin/work', '--root', root).stdout, /same patch as [0-9a-f]{8} in base, other/);
  for (const args of [[], ['nope..origin/work'], ['origin/main..origin/work', '--base=-x'], ['--root', root]]) assert.equal(run(...args).status, 2, args.join(' '));
});
