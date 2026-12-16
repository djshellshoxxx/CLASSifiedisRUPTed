import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, symlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { scanAppBoundary, scanAppBoundaryStats, runAppBoundary, BASELINE_PATH } from '../../tools/contracts/app-boundary.mjs';

const REPO = fileURLToPath(new URL('../../', import.meta.url));

function put(root, rel, text) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}
function tmpRoot() {
  const root = mkdtempSync(join(tmpdir(), 'contracts-boundary-'));
  put(root, 'packages/kernel/package.json', JSON.stringify({
    name: '@classrup/kernel',
    exports: { '.': './src/index.ts', './browser': './src/browser/index.ts' },
  }));
  put(root, 'packages/kernel/src/index.ts', 'export const k = 1;\n');
  put(root, 'packages/kernel/src/internal/x.ts', 'export const x = 1;\n');
  put(root, 'apps/pwa/src/main.ts', [
    "import { k } from '../../../packages/kernel/src/index.ts';",
    "import { x } from '../../../packages/kernel/src/internal/x.ts';",
    "import { b } from '@classrup/kernel/browser';",
    "import { s } from '@classrup/kernel/secret';",
    '',
  ].join('\n'));
  return root;
}

test('scan flags deep relative imports and undeclared @classrup subpaths only', () => {
  const root = tmpRoot();
  try {
    const f = scanAppBoundary(root);
    assert.deepEqual(f.map((x) => `${x.file} ${x.specifier}`), [
      'apps/pwa/src/main.ts @classrup/kernel/secret',
      'apps/pwa/src/main.ts ../../../packages/kernel/src/internal/x.ts',
    ].sort(), JSON.stringify(f));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ratchet: new deep import fails, removal of a baselined import fails until baseline shrinks', () => {
  const root = tmpRoot();
  try {
    assert.equal(runAppBoundary(root, { update: true }).ok, true);
    assert.equal(runAppBoundary(root).ok, true);
    put(root, 'apps/pwa/src/extra.ts', "import { x } from '../../../packages/kernel/src/internal/x.ts';\n");
    const added = runAppBoundary(root);
    assert.equal(added.ok, false);
    assert.ok(added.added.some((x) => x.file === 'apps/pwa/src/extra.ts'), JSON.stringify(added));
    assert.equal(runAppBoundary(root, { update: true }).ok, true);
    put(root, 'apps/pwa/src/main.ts', "import { k } from '../../../packages/kernel/src/index.ts';\n");
    const vanished = runAppBoundary(root);
    assert.equal(vanished.ok, false);
    assert.ok(vanished.vanished.length >= 1, JSON.stringify(vanished));
    assert.ok(readFileSync(join(root, BASELINE_PATH), 'utf8').length > 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('committed app-boundary baseline matches the repository and is zero (BV-01..BV-04 closed)', () => {
  const res = runAppBoundary(REPO);
  assert.equal(res.ok, true, JSON.stringify({ added: res.added, vanished: res.vanished }));
  assert.deepEqual(scanAppBoundary(REPO).map((f) => `${f.file} ${f.specifier}`), [], 'apps import packages through src/index.ts only');
  assert.deepEqual(JSON.parse(readFileSync(join(REPO, BASELINE_PATH), 'utf8')).findings, [], 'baseline ratcheted down to zero');
});

test('zero baseline: any new deep import or undeclared subpath fails the gate', () => {
  const root = tmpRoot();
  try {
    put(root, 'apps/pwa/src/main.ts', "import { k } from '../../../packages/kernel/src/index.ts';\nimport { b } from '@classrup/kernel/browser';\n");
    assert.equal(runAppBoundary(root, { update: true }).count, 0);
    assert.equal(runAppBoundary(root).ok, true);
    put(root, 'apps/pwa/src/feature.ts', "import { x } from '../../../packages/kernel/src/internal/x.ts';\n");
    const deep = runAppBoundary(root);
    assert.equal(deep.ok, false);
    assert.deepEqual(deep.added.map((f) => f.specifier), ['../../../packages/kernel/src/internal/x.ts']);
    put(root, 'apps/pwa/src/feature.ts', "import { s } from '@classrup/kernel/secret';\n");
    const sub = runAppBoundary(root);
    assert.equal(sub.ok, false);
    assert.deepEqual(sub.added.map((f) => f.specifier), ['@classrup/kernel/secret']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('scan also covers require(), dynamic import() and export-from re-exports of deep paths', () => {
  const root = tmpRoot();
  try {
    put(root, 'apps/pwa/src/more.ts', [
      "const a = require('../../../packages/kernel/src/internal/req.ts');",
      "const b = await import('../../../packages/kernel/src/internal/x.ts');",
      "export * from '@classrup/kernel/secret';",
      '',
    ].join('\n'));
    const found = scanAppBoundary(root).map((f) => `${f.file} ${f.specifier}`);
    assert.ok(found.includes('apps/pwa/src/more.ts ../../../packages/kernel/src/internal/req.ts'), found.join('\n'));
    assert.ok(found.includes('apps/pwa/src/more.ts ../../../packages/kernel/src/internal/x.ts'), found.join('\n'));
    assert.ok(found.includes('apps/pwa/src/more.ts @classrup/kernel/secret'), found.join('\n'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// With a zero baseline the committed-baseline test passes vacuously if the scanner stops seeing apps/ at all.
// These assertions fail loudly in that case (W9-DEPS item 4).
test('real repository: the scanner visits apps/**/src files and parses package-index imports', () => {
  const stats = scanAppBoundaryStats(REPO);
  assert.ok(stats.filesScanned >= 1, `scanner visited no apps/**/src files: ${JSON.stringify(stats)}`);
  assert.ok(stats.specifiers >= stats.packageIndexImports, JSON.stringify(stats));
  assert.ok(stats.packageIndexImports >= 1, `scanner parsed no package-index import: ${JSON.stringify(stats)}`);
});

test('scan stats count apps src files, specifiers and package-index imports in a temp root', () => {
  const root = tmpRoot();
  try {
    // main.ts: 1 package-index relative import, 1 deep import, 1 declared subpath, 1 undeclared subpath.
    assert.deepEqual(scanAppBoundaryStats(root), { filesScanned: 1, specifiers: 4, packageIndexImports: 1 });
    put(root, 'apps/pwa/src/second.tsx', "import { k } from '@classrup/kernel';\nimport './local.ts';\nconst x = require('../../../packages/kernel/src/index.ts');\n");
    put(root, 'apps/pwa/vite.config.ts', "import { k } from '@classrup/kernel';\n");
    put(root, 'apps/pwa/src/notes.md', "import { k } from '@classrup/kernel';\n");
    assert.deepEqual(scanAppBoundaryStats(root), { filesScanned: 2, specifiers: 7, packageIndexImports: 3 });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('scan stats are zero for a root without apps/ so the real-repo sanity assertion would fail', () => {
  const root = mkdtempSync(join(tmpdir(), 'contracts-boundary-empty-'));
  try {
    put(root, 'packages/kernel/package.json', JSON.stringify({ name: '@classrup/kernel', exports: { '.': './src/index.ts' } }));
    assert.deepEqual(scanAppBoundaryStats(root), { filesScanned: 0, specifiers: 0, packageIndexImports: 0 });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('scanAppBoundary findings are unchanged by stats collection', () => {
  const root = tmpRoot();
  try {
    assert.deepEqual(scanAppBoundary(root).map((f) => f.specifier).sort(), [
      '../../../packages/kernel/src/internal/x.ts', '@classrup/kernel/secret',
    ].sort());
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Wildcard export keys (single '*') declare their subpaths in the shared exports helper (tools/lib/exports.mjs).
test('app-boundary honours wildcard export keys and null-blocked subpaths like the deps gate', () => {
  const root = tmpRoot();
  try {
    put(root, 'packages/kernel/package.json', JSON.stringify({
      name: '@classrup/kernel',
      exports: { '.': './src/index.ts', './features/*': './src/features/*.ts', './features/internal/*': null, './hidden': null },
    }));
    put(root, 'apps/pwa/src/main.ts', [
      "import { a } from '@classrup/kernel/features/a';",
      "import { i } from '@classrup/kernel/features/internal/x';",
      "import { h } from '@classrup/kernel/hidden';",
      "import { e } from '@classrup/kernel/features/';",
      '',
    ].join('\n'));
    assert.deepEqual(scanAppBoundary(root).map((f) => f.specifier).sort(), [
      '@classrup/kernel/features/', '@classrup/kernel/features/internal/x', '@classrup/kernel/hidden',
    ].sort());
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Review finding: a symlink under apps/ hides a deep import from the ratchet while the bundler still follows it.
test('a symlink under apps/ is a gate failure, not a silent skip', () => {
  const root = tmpRoot();
  try {
    runAppBoundary(root, { update: true });
    assert.equal(runAppBoundary(root).ok, true);
    symlinkSync('../..', join(root, 'apps/pwa/src/sneaky'));
    const res = runAppBoundary(root);
    assert.equal(res.ok, false);
    assert.deepEqual(res.symlinks, ['apps/pwa/src/sneaky']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
