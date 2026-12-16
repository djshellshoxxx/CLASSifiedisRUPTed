// "Is this subpath declared by the package.json exports map?" has ONE implementation (tools/lib/exports.mjs)
// shared by the dependency gate and the app-boundary ratchet. Semantics follow Node package exports
// (conditions sugar, '*' patterns, null targets block); the Node docs were not re-read for this change (UNVERIFIED).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { isSubpathDeclared } from '../../tools/lib/exports.mjs';
import { check } from '../../tools/deps/deps.mjs';
import { scanAppBoundary } from '../../tools/contracts/app-boundary.mjs';

/** [description, exports field, subpath (without './'; '' is the package root), declared?] */
const CASES = [
  ['exact key', { '.': './i.ts', './browser': './b.ts' }, 'browser', true],
  ['exact key: nested path', { './a/b': './x.ts' }, 'a/b', true],
  ['exact key: undeclared sibling', { '.': './i.ts', './browser': './b.ts' }, 'secret', false],
  ['exact key: not a prefix match', { './browser': './b.ts' }, 'browser/deep', false],
  ['package root is declared by "."', { '.': './i.ts' }, '', true],
  ['package root is not declared when only subpaths exist', { './browser': './b.ts' }, '', false],
  ['string exports declare only the root', './i.ts', '', true],
  ['string exports do not declare subpaths', './i.ts', 'browser', false],
  ['array exports declare only the root', ['./i.ts'], '', true],
  ['array exports do not declare subpaths', ['./i.ts'], 'browser', false],
  ['conditions sugar declares only the root', { import: './i.mjs', default: './i.cjs' }, '', true],
  ['conditions sugar does not declare subpaths', { import: './i.mjs', default: './i.cjs' }, 'import', false],
  ['missing exports declares nothing', undefined, 'browser', false],
  ['missing exports declares no root either', undefined, '', false],
  ['null exports declares nothing', null, 'browser', false],

  // null targets block a subpath
  ['null target: exact key is blocked', { '.': './i.ts', './internal': null }, 'internal', false],
  ['null target: sibling keys stay declared', { './internal': null, './ok': './ok.ts' }, 'ok', true],
  ['null target: root can be blocked', { '.': null, './ok': './ok.ts' }, '', false],
  ['null target: wildcard key is blocked', { './internal/*': null }, 'internal/x', false],
  ['condition object with only null branches is blocked', { './x': { import: null, default: null } }, 'x', false],
  ['condition object with a string branch is declared', { './x': { import: null, default: './x.js' } }, 'x', true],
  ['array target with only null entries is blocked', { './x': [null] }, 'x', false],
  ['array target with a string entry is declared', { './x': [null, './x.js'] }, 'x', true],

  // '*' patterns: star matches one or more characters, slashes included, never the empty string
  ['wildcard: matches a segment', { './features/*': './s/*.ts' }, 'features/a', true],
  ['wildcard: matches across slashes', { './features/*': './s/*.ts' }, 'features/a/b', true],
  ['wildcard: other prefix is not declared', { './features/*': './s/*.ts' }, 'other/b', false],
  ['wildcard: wrong prefix is not declared even when the subpath is long enough', { './features/*': './s/*.ts' }, 'otherdir/long/path/b', false],
  ['wildcard: bare prefix without the slash is not declared', { './features/*': './s/*.ts' }, 'features', false],
  ['wildcard: empty star match is not declared', { './features/*': './s/*.ts' }, 'features/', false],
  ['wildcard: root is not matched by a subpath pattern', { './features/*': './s/*.ts' }, '', false],
  ['suffix pattern: matches the suffix', { './*.js': './s/*.js' }, 'a.js', true],
  ['suffix pattern: matches across slashes', { './*.js': './s/*.js' }, 'x/y.js', true],
  ['suffix pattern: wrong suffix is not declared', { './*.js': './s/*.js' }, 'a.ts', false],
  ['suffix pattern: longer extension is not declared', { './*.js': './s/*.js' }, 'a.json', false],
  ['suffix pattern: empty star match is not declared', { './*.js': './s/*.js' }, '.js', false],
  ['prefix+suffix pattern: matches both ends', { './features/*.js': './s/*.js' }, 'features/a.js', true],
  ['prefix+suffix pattern: same prefix, wrong suffix', { './features/*.js': './s/*.js' }, 'features/a.ts', false],
  ['prefix+suffix pattern: right suffix, wrong prefix', { './features/*.js': './s/*.js' }, 'other/a.js', false],
  ['prefix+suffix pattern: right suffix, wrong prefix, long enough', { './features/*.js': './s/*.js' }, 'otherdir/long/path/a.js', false],
  ['prefix+suffix pattern: empty star match', { './features/*.js': './s/*.js' }, 'features/.js', false],
  ['pattern whose base and suffix would overlap', { './a*a': './s/*.js' }, 'a', false],
  ['key with two stars is not a pattern', { './a/*/*': './s/*.js' }, 'a/b/*', false],

  // the most specific matching key decides (Node: longest base wins), including a null override
  ['specific null overrides a broader wildcard', { './features/*': './s/*.ts', './features/internal/*': null }, 'features/internal/x', false],
  ['broader wildcard still serves non-overridden paths', { './features/*': './s/*.ts', './features/internal/*': null }, 'features/a', true],
  ['null override needs its full prefix', { './features/*': './s/*.ts', './features/internal/*': null }, 'features/internalx', true],
  ['exact key beats a wildcard even when null', { './features/*': './s/*.ts', './features/secret': null }, 'features/secret', false],
  ['exact non-null key beats a null wildcard', { './features/*': null, './features/ok': './ok.ts' }, 'features/ok', true],
  ['specific wildcard beats a broader null wildcard', { './a/*': null, './a/b/*': './s/*.ts' }, 'a/b/c', true],
  ['equal base: the longer key (suffix pattern) wins and may be live', { './a/*': null, './a/*.js': './s/*.js' }, 'a/x.js', true],
  ['equal base: the shorter null key blocks paths the suffix pattern does not match', { './a/*': null, './a/*.js': './s/*.js' }, 'a/x.ts', false],
  ['equal base: the longer null suffix pattern blocks', { './a/*': './s/*', './a/*.js': null }, 'a/x.js', false],
];

for (const [name, exp, sub, want] of CASES) {
  test(`isSubpathDeclared: ${name}`, () => {
    assert.equal(isSubpathDeclared(exp, sub), want, `${JSON.stringify(exp)} + '${sub}'`);
  });
}

function put(root, rel, text) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}
/** kernel declares `exp`; comms (deps gate) and apps/pwa (app-boundary) both import `@classrup/kernel/<sub>`. */
function gateRoot(exp, sub) {
  const root = mkdtempSync(join(tmpdir(), 'exports-parity-'));
  if (exp !== undefined) put(root, 'packages/kernel/package.json', JSON.stringify({ name: '@classrup/kernel', exports: exp }));
  else put(root, 'packages/kernel/package.json', JSON.stringify({ name: '@classrup/kernel' }));
  put(root, 'packages/kernel/src/index.ts', 'export const k = 1;\n');
  put(root, 'packages/comms/package.json', JSON.stringify({ name: '@classrup/comms', exports: { '.': './src/index.ts' } }));
  put(root, 'packages/comms/src/index.ts', `import '@classrup/kernel/${sub}';\n`);
  put(root, 'apps/pwa/src/main.ts', `import '@classrup/kernel/${sub}';\n`);
  return root;
}

// Only subpath cases (non-empty): bare-package imports are never subpath-checked by either gate.
for (const [name, exp, sub, want] of CASES.filter((c) => c[2] !== '')) {
  test(`both gates agree: ${name}`, () => {
    const root = gateRoot(exp, sub);
    try {
      const depsFlagged = check(root).some((e) => e.includes('is not a declared export'));
      const boundaryFlagged = scanAppBoundary(root).some((f) => f.target.includes('(undeclared)'));
      assert.equal(depsFlagged, !want, `deps gate for ${JSON.stringify(exp)} + '${sub}'`);
      assert.equal(boundaryFlagged, !want, `app-boundary gate for ${JSON.stringify(exp)} + '${sub}'`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test('deps gate: a package without package.json cannot be verified, so a subpath import into it is an error', () => {
  const root = gateRoot({ '.': './src/index.ts', './browser': './b.ts' }, 'browser');
  try {
    rmSync(join(root, 'packages/kernel/package.json'));
    put(root, 'packages/comms/src/index.ts', "import '@classrup/kernel/browser';\nimport '@classrup/kernel';\n");
    assert.deepEqual(check(root), [
      'packages/comms/src/index.ts: @classrup/kernel/browser cannot be verified: packages/kernel/package.json is missing',
    ]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('deps gate: an unparseable package.json is reported instead of crashing the gate', () => {
  const root = gateRoot({ '.': './src/index.ts', './browser': './b.ts' }, 'browser');
  try {
    put(root, 'packages/kernel/package.json', '{ not json');
    const errors = check(root);
    assert.equal(errors.length, 1, errors.join('\n'));
    assert.match(errors[0], /^packages\/comms\/src\/index\.ts: @classrup\/kernel\/browser cannot be verified: packages\/kernel\/package\.json is not valid JSON/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('deps gate: null-blocked subpath is reported through a side-effect import with the usual message', () => {
  const root = gateRoot({ '.': './src/index.ts', './internal': null }, 'internal');
  try {
    assert.deepEqual(check(root), [
      'packages/comms/src/index.ts: @classrup/kernel/internal is not a declared export of @classrup/kernel (package.json "exports")',
    ]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
