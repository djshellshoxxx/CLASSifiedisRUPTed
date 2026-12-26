import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { testRepo } from '../../tools/inventory/test-repo.mjs';
import { check, globRegExp, globsIntersect, parseOwnership, validate, who } from '../../tools/inventory/ownership.mjs';

const CLI = 'tools/inventory/ownership.mjs';
const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
const area = (name, paths, status = 'active') => ({ name, status, contact: `${name} maintainer`, paths });
const config = (...areas) => ({ version: 1, areas });
const DEFAULT = config(area('tools', ['tools/**', 'docs/development/OWNERSHIP.json']), area('app', ['apps/**'], 'external'), area('old', ['legacy/*.txt'], 'frozen'));

function fixture(t, ownership = DEFAULT) {
  const repo = testRepo(t);
  repo.commit({ 'docs/development/OWNERSHIP.json': JSON.stringify(ownership), 'tools/a.mjs': '1\n', 'apps/x.ts': '1\n', 'legacy/l.txt': '1\n' });
  repo.publish('main');
  repo.git('switch', '-q', '-c', 'work');
  return repo;
}

test('globs match whole paths; * stays inside a segment', () => {
  assert.ok(globRegExp('tools/**').test('tools/a/b.mjs'));
  assert.ok(!globRegExp('tools/**').test('toolsx/a'));
  assert.ok(globRegExp('a/evidence*.ts').test('a/evidence-import.ts'));
  assert.ok(!globRegExp('a/evidence*.ts').test('a/evidence/x.ts'));
  assert.ok(!globRegExp('a/b.c').test('a/bxc'));
});

test('glob intersection is decided without any file', () => {
  assert.ok(globsIntersect('a/**', 'a/b/c.ts'));
  assert.ok(globsIntersect('a/x*.ts', 'a/*y.ts'));
  assert.ok(!globsIntersect('a/x*.ts', 'a/y*.ts'));
  assert.ok(!globsIntersect('a/*', 'a/b/c'));
});

test('malformed ownership files are refused', () => {
  for (const bad of [null, { version: 2, areas: [] }, config(), config(area('a', [])), config(area('a', ['x/**/y'])), config(area('a', ['{x,y}'])),
    config(area('a', ['/x'])), config(area('a', ['x'], 'open')), config(area('a', ['x']), area('a', ['y'])),
    config({ name: 'a', status: 'active', paths: ['x'] }), config(area('a', [{ glob: 'x', pending: 'yes' }])), config(area('a', [{ glob: 'x', extra: 1 }]))]) {
    assert.throws(() => parseOwnership(JSON.stringify(bad)), /ownership/, JSON.stringify(bad));
  }
  assert.throws(() => parseOwnership('{'), /ownership/);
});

test('check passes a diff inside the area and fails one outside it', (t) => {
  const { root, commit } = fixture(t);
  commit({ 'tools/b.mjs': '2\n' });
  assert.deepEqual(check({ root, owner: 'tools', base: 'main' }).outside, []);
  commit({ 'apps/x.ts': '2\n' });
  const report = check({ root, owner: 'tools', base: 'main' });
  assert.deepEqual(report.outside, [{ path: 'apps/x.ts', areas: ['app'] }]);
  assert.equal(report.ok, false);
  assert.equal(run('check', '--owner', 'tools', '--base', 'main', '--root', root).status, 1);
});

test('check counts uncommitted, untracked and renamed-away paths', (t) => {
  const { root, git, write } = fixture(t);
  write('loose.txt', 'x\n');
  git('mv', 'apps/x.ts', 'tools/x.ts');
  assert.deepEqual(check({ root, owner: 'tools', base: 'main' }).outside.map((o) => o.path), ['apps/x.ts', 'loose.txt']);
});

test('changes already on the base since the fork are not charged to the branch', (t) => {
  const { root, git, commit, publish } = fixture(t);
  commit({ 'tools/b.mjs': '2\n' });
  git('switch', '-q', 'main');
  commit({ 'apps/x.ts': '3\n' });
  publish('main');
  git('switch', '-q', 'work');
  assert.deepEqual(check({ root, owner: 'tools' }).changed, ['tools/b.mjs']);
});

test('a branch cannot widen its own area by editing the ownership file', (t) => {
  const { root, commit } = fixture(t);
  commit({ 'docs/development/OWNERSHIP.json': JSON.stringify(config(area('tools', ['**']))), 'apps/x.ts': '2\n' });
  assert.deepEqual(check({ root, owner: 'tools', base: 'main' }).outside.map((o) => o.path), ['apps/x.ts']);
});

test('frozen areas and paths claimed twice fail; unknown owners are usage errors', (t) => {
  const { root, commit } = fixture(t, config(area('a', ['tools/**']), area('b', ['tools/b.mjs']), area('old', ['legacy/*.txt'], 'frozen')));
  commit({ 'legacy/l.txt': '2\n' });
  assert.equal(check({ root, owner: 'old', base: 'main' }).ok, false);
  commit({ 'tools/b.mjs': '2\n' });
  assert.deepEqual(check({ root, owner: 'a', base: 'main' }).outside.map((o) => o.path), ['legacy/l.txt', 'tools/b.mjs']);
  assert.equal(run('check', '--owner', 'nobody', '--base', 'main', '--root', root).status, 2);
  assert.equal(run('check', '--base', 'main', '--root', root).status, 2);
  assert.equal(run('check', '--owner', 'a', '--base=-x', '--root', root).status, 2);
});

test('who names every claiming area and exits 1 for unowned or contested paths', (t) => {
  const { root } = fixture(t);
  assert.deepEqual(who({ root, path: './apps/new.ts' }).areas, [{ name: 'app', status: 'external', contact: 'app maintainer' }]);
  assert.equal(run('who', 'apps/x.ts', '--root', root).status, 0);
  assert.equal(run('who', 'nowhere.txt', '--root', root).status, 1);
  assert.equal(run('who', '../etc', '--root', root).status, 2);
  assert.equal(run('who', '--root', root).status, 2);
});

test('validate reports overlaps and dead globs, and only notes pending ones', (t) => {
  const { root, write } = fixture(t);
  write('docs/development/OWNERSHIP.json', JSON.stringify(config(
    area('a', ['tools/**', 'gone/**', { glob: 'soon/**', pending: true }, { glob: 'legacy/l.txt', pending: true }]),
    area('b', ['tools/*.mjs', { glob: 'soon/x.ts', pending: true }]))));
  const report = validate({ root });
  assert.deepEqual(report.errors, [
    'areas a and b overlap: soon/** and soon/x.ts',
    'areas a and b overlap: tools/** and tools/*.mjs',
    'area a: glob gone/** matches no tracked file',
  ]);
  assert.deepEqual(report.notes, [
    'area a: pending glob legacy/l.txt now matches files; drop the pending flag',
    'area a: pending glob soon/** matches no tracked file yet',
    'area b: pending glob soon/x.ts matches no tracked file yet',
  ]);
  assert.equal(run('validate', '--root', root).status, 1);
  assert.equal(run('frobnicate', '--root', root).status, 2);
});

test('the repository ownership file is valid and covers the required areas', () => {
  const report = validate({ root: process.cwd() });
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.areas, ['application', 'developer-infrastructure', 'marketplace', 'matching', 'parsing', 'protocol-spec', 'relay', 'rust-core', 'verification']);
});
