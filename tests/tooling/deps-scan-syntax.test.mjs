// The dependency gate must see every module-specifier syntax, not only `import ... from`.
// Each syntax is exercised with a violating and a legal specifier in a temp workspace (W9-DEPS item 1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { check } from '../../tools/deps/deps.mjs';

function put(root, rel, text) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}
/** kernel (layer 0, declared subpaths), security (layer 1), comms (layer 2). */
function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'deps-syntax-'));
  put(root, 'packages/kernel/package.json', JSON.stringify({
    name: '@classrup/kernel', exports: { '.': './src/index.ts', './browser': './src/browser.ts' },
  }));
  put(root, 'packages/kernel/src/index.ts', 'export const k = 1;\n');
  put(root, 'packages/security/package.json', JSON.stringify({ name: '@classrup/security', exports: { '.': './src/index.ts' } }));
  put(root, 'packages/security/src/index.ts', 'export const s = 1;\n');
  put(root, 'packages/comms/package.json', JSON.stringify({ name: '@classrup/comms', exports: { '.': './src/index.ts' } }));
  put(root, 'packages/comms/src/index.ts', 'export const c = 1;\n');
  return root;
}

/** Every syntax through which TypeScript/JavaScript can name a module, as a function of the specifier. */
const SYNTAXES = [
  ['static named import', (s) => `import { a } from '${s}';`],
  ['static default import, double quotes', (s) => `import a from "${s}";`],
  ['import type', (s) => `import type { A } from '${s}';`],
  ['multi-line named import', (s) => `import {\n  a,\n  b,\n} from '${s}';`],
  ['side-effect import', (s) => `import '${s}';`],
  ['side-effect import, double quotes, no semicolon', (s) => `import "${s}"\n`],
  ['side-effect import, compact', (s) => `import'${s}';`],
  ['dynamic import()', (s) => `export const lazy = () => import('${s}');`],
  ['dynamic import() with whitespace', (s) => `const m = await import(  '${s}'  );`],
  ['require()', (s) => `const m = require('${s}');`],
  ['import = require()', (s) => `import m = require('${s}');`],
  ['export named from', (s) => `export { a } from '${s}';`],
  ['export star from', (s) => `export * from '${s}';`],
  ['export namespace from', (s) => `export * as ns from '${s}';`],
  ['export type from', (s) => `export type { T } from '${s}';`],
  ['compact import-from without spaces', (s) => `import{a}from'${s}';`],
  ['compact export-from without spaces', (s) => `export*from'${s}';`],
  ['multi-line export from', (s) => `export {\n  a,\n  b,\n} from '${s}';`],
];

for (const [name, make] of SYNTAXES) {
  test(`${name}: violating specifiers are reported, legal ones are not`, () => {
    const root = workspace();
    try {
      put(root, 'packages/kernel/src/layering.ts', `${make('@classrup/security')}\n`);
      put(root, 'packages/comms/src/undeclared.ts', `${make('@classrup/kernel/secret')}\n`);
      put(root, 'packages/comms/src/escape.ts', `${make('../../kernel/src/index.ts')}\n`);
      put(root, 'packages/comms/src/node-adapter.ts', `${make('node:fs')}\n`);
      put(root, 'packages/comms/src/own.ts', `${make('@classrup/comms')}\n`);
      put(root, 'packages/comms/src/legal.ts', [
        make('@classrup/kernel'), make('@classrup/kernel/browser'), make('@classrup/security'), make('./index.ts'), '',
      ].join('\n'));
      assert.deepEqual(check(root).sort(), [
        'packages/comms/src/escape.ts: relative import escapes package: ../../kernel/src/index.ts',
        'packages/comms/src/node-adapter.ts: node: imports are allowed only in kernel Node adapters and tests (ADR-0016 isomorphic core)',
        'packages/comms/src/own.ts: import own package by relative path, not @classrup/comms',
        'packages/comms/src/undeclared.ts: @classrup/kernel/secret is not a declared export of @classrup/kernel (package.json "exports")',
        'packages/kernel/src/layering.ts: kernel (layer 0) must not import security (layer 1)',
      ]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test('an unknown @classrup package is reported through side-effect, dynamic and require forms', () => {
  const root = workspace();
  try {
    put(root, 'packages/comms/src/ghost.ts', [
      "import '@classrup/ghost-a';", "const b = import('@classrup/ghost-b');", "const c = require('@classrup/ghost-c');", '',
    ].join('\n'));
    assert.deepEqual(check(root).sort(), [
      'packages/comms/src/ghost.ts: imports unknown package @classrup/ghost-a',
      'packages/comms/src/ghost.ts: imports unknown package @classrup/ghost-b',
      'packages/comms/src/ghost.ts: imports unknown package @classrup/ghost-c',
    ]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('method calls named require/import/from on an object are not module specifiers', () => {
  const root = workspace();
  try {
    put(root, 'packages/comms/src/methods.ts', [
      "const a = loader.require('@classrup/kernel/secret');",
      "const b = loader.import('@classrup/kernel/secret');",
      "const c = Buffer.from('@classrup/kernel/secret');",
      "const d = myrequire('@classrup/kernel/secret');",
      '',
    ].join('\n'));
    assert.deepEqual(check(root), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
