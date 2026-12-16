// Doc citation gate: path[:line] references in docs/protocol and docs/compliance must name a real file,
// and a line number must not exceed the file length. Synthetic roots only, plus one real-repo check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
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

// --- Hardening: path escape, reversed ranges, linear time. ---
test('a citation with a .. segment is rejected even when the target exists (no escape from the repo root)', () => withRoot((root) => {
  put(root, 'README.md', 'a\nb\n');
  put(root, 'docs/protocol/escape.md', 'see packages/../README.md:2 and packages/a/../a/src/x.ts:1\n');
  const res = runDocCitations(root);
  assert.equal(res.ok, false);
  assert.equal(res.failures.length, 2, JSON.stringify(res.failures));
  for (const f of res.failures) assert.match(f.reason, /unsafe path/);
}));

test('a citation that climbs out of the root and reaches a real file outside it is rejected', () => withRoot((root) => {
  const outside = mkdtempSync(join(tmpdir(), 'contracts-doccit-outside-'));
  try {
    writeFileSync(join(outside, 'secret.txt'), 'x\n');
    const rel = `packages/${'../'.repeat(12)}${outside.replace(/^\//, '')}/secret.txt`;
    put(root, 'docs/protocol/outside.md', `see ${rel}:1\n`);
    const res = runDocCitations(root);
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.match(res.failures[0].reason, /unsafe path/);
  } finally { rmSync(outside, { recursive: true, force: true }); }
}));

test('a reversed line range is a failure, a single-line range and an ascending range pass', () => withRoot((root) => {
  put(root, 'docs/protocol/rev.md', 'packages/a/src/x.ts:3-2\n');
  const rev = runDocCitations(root);
  assert.equal(rev.ok, false);
  assert.match(rev.failures[0].reason, /reversed range 3-2/);
  put(root, 'docs/protocol/rev.md', 'packages/a/src/x.ts:2-2 and packages/a/src/x.ts:1-3\n');
  assert.equal(runDocCitations(root).ok, true);
}));

test('line 0 and a zero-start range are failures', () => withRoot((root) => {
  put(root, 'docs/protocol/zero.md', 'packages/a/src/x.ts:0 and packages/a/src/x.ts:0-2\n');
  const res = runDocCitations(root);
  assert.equal(res.failures.length, 2, JSON.stringify(res.failures));
}));

test('a hostile 200k-character line is scanned in linear time', () => withRoot((root) => {
  const hostile = `packages/${'a.'.repeat(100000)}\n${'packages/'.repeat(25000)}\n${'x '.repeat(100000)}\n`;
  put(root, 'docs/protocol/hostile.md', hostile);
  const t0 = performance.now();
  scanDocCitations(root);
  const ms = performance.now() - t0;
  assert.ok(ms < 2000, `scan took ${ms.toFixed(0)} ms`);
}));

// Review finding: a cited path that is a symlink (here to a file outside the repo) must not resolve.
test('a citation whose target is a symlink is a failure, even when the link points at a real file', () => withRoot((root) => {
  const outside = mkdtempSync(join(tmpdir(), 'contracts-doccit-outside-'));
  try {
    put(outside, 'secret.txt', 'a\nb\nc\nd\ne\n');
    symlinkSync(join(outside, 'secret.txt'), join(root, 'packages/a/src/link.ts'));
    put(root, 'docs/protocol/link.md', 'see packages/a/src/link.ts:2\n');
    const res = runDocCitations(root);
    assert.equal(res.ok, false);
    assert.match(res.failures[0].reason, /symlink/);
  } finally { rmSync(outside, { recursive: true, force: true }); }
}));
