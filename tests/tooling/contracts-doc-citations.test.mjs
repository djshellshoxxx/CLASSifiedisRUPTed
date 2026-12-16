// Doc citation gate: path[:line] references in docs/protocol and docs/compliance must name a real file,
// and a line number must not exceed the file length. Synthetic roots only, plus one real-repo check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { scanDocCitations, runDocCitations } from '../../tools/contracts/doc-citations.mjs';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const SCRIPT = join(REPO, 'tools/contracts/doc-citations.mjs');

function put(root, rel, text) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}
function withRoot(fn) {
  const root = mkdtempSync(join(tmpdir(), 'contracts-doccit-'));
  try {
    put(root, 'packages/a/src/x.ts', 'line1\nline2\nline3\n');
    return fn(root);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('valid path and in-range line citations pass', () => withRoot((root) => {
  put(root, 'docs/protocol/ok.md', 'See `packages/a/src/x.ts:2` and packages/a/src/x.ts:1-3 and packages/a/src/x.ts.\n');
  const res = runDocCitations(root);
  assert.equal(res.ok, true, JSON.stringify(res.failures));
  assert.equal(res.count, 3);
}));

test('line beyond end of file is a failure, with the doc location', () => withRoot((root) => {
  put(root, 'docs/protocol/bad-line.md', 'ok\nsee packages/a/src/x.ts:99\n');
  const res = runDocCitations(root);
  assert.equal(res.ok, false);
  assert.deepEqual(res.failures.map((f) => [f.doc, f.line, f.reason]), [['docs/protocol/bad-line.md', 2, 'line 99 > file length 3']]);
}));

test('range end beyond end of file is a failure', () => withRoot((root) => {
  put(root, 'docs/compliance/range.md', 'packages/a/src/x.ts:2-40\n');
  const res = runDocCitations(root);
  assert.equal(res.ok, false);
  assert.match(res.failures[0].reason, /line 40 > file length 3/);
}));

test('missing cited file is a failure', () => withRoot((root) => {
  put(root, 'docs/protocol/missing.md', 'see packages/gone/src/y.ts:4\n');
  const res = runDocCitations(root);
  assert.equal(res.ok, false);
  assert.equal(res.failures[0].reason, 'cited file does not exist');
}));

test('globs, templates and placeholders are skipped, not failed', () => withRoot((root) => {
  put(root, 'docs/protocol/skip.md', 'all packages/a/src/*.ts:9999 and packages/a/{name}.ts:12 and packages/<pkg>/x.ts:3 and packages/a/...:5\n');
  const res = runDocCitations(root);
  assert.equal(res.ok, true, JSON.stringify(res.failures));
  assert.equal(res.count, 0);
}));

test('only docs/protocol and docs/compliance are scanned', () => withRoot((root) => {
  put(root, 'docs/other/x.md', 'packages/gone/src/y.ts:4\n');
  put(root, 'README.md', 'packages/gone/src/y.ts:4\n');
  assert.equal(runDocCitations(root).ok, true);
  assert.deepEqual(scanDocCitations(root), []);
}));

test('CLI exits 1 with a FAIL line on a bad citation and 0 on a clean root', () => withRoot((root) => {
  put(root, 'docs/protocol/bad.md', 'packages/a/src/x.ts:50\n');
  const bad = spawnSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8' });
  assert.equal(bad.status, 1, bad.stdout + bad.stderr);
  assert.match(bad.stdout, /^FAIL doc-citations/m);
  assert.match(bad.stdout, /docs\/protocol\/bad\.md:1/);
  rmSync(join(root, 'docs/protocol/bad.md'));
  const good = spawnSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8' });
  assert.equal(good.status, 0, good.stdout + good.stderr);
  assert.match(good.stdout, /^PASS doc-citations/m);
}));

test('real repository: doc citations are reported (no ratchet); result matches the CLI', () => {
  const res = runDocCitations(REPO);
  const cli = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
  assert.equal(cli.status === 0, res.ok, cli.stdout);
});
