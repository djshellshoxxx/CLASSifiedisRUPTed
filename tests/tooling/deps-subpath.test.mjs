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
/** Minimal workspace: kernel (layer 0) with declared subpaths, comms (layer 2), security without an exports map. */
function tmpRoot(commsSource) {
  const root = mkdtempSync(join(tmpdir(), 'deps-subpath-'));
  put(root, 'packages/kernel/package.json', JSON.stringify({
    name: '@classrup/kernel',
    exports: { '.': './src/index.ts', './browser': './src/browser.ts', './testing': './src/testing/index.ts' },
  }));
  put(root, 'packages/kernel/src/index.ts', 'export const k = 1;\n');
  put(root, 'packages/security/package.json', JSON.stringify({ name: '@classrup/security' }));
  put(root, 'packages/security/src/index.ts', 'export const s = 1;\n');
  put(root, 'packages/comms/package.json', JSON.stringify({ name: '@classrup/comms', exports: { '.': './src/index.ts' } }));
  put(root, 'packages/comms/src/index.ts', commsSource);
  return root;
}
const errorsFor = (source) => {
  const root = tmpRoot(source);
  try { return check(root); } finally { rmSync(root, { recursive: true, force: true }); }
};

test('layering still holds: a layer-0 package must not import a higher layer', () => {
  const root = tmpRoot("import { k } from '@classrup/kernel';\n");
  try {
    put(root, 'packages/kernel/src/bad.ts', "import { s } from '@classrup/security';\n");
    const errors = check(root);
    assert.ok(errors.some((e) => /kernel \(layer 0\) must not import security/.test(e)), errors.join('\n'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('declared package subpaths and the bare package specifier are allowed', () => {
  assert.deepEqual(errorsFor([
    "import { k } from '@classrup/kernel';",
    "import { b } from '@classrup/kernel/browser';",
    "import { t } from '@classrup/kernel/testing';",
    "export const x = [k, b, t];",
    '',
  ].join('\n')), []);
});

test('an @classrup subpath missing from the target package exports is reported', () => {
  const errors = errorsFor("import { s } from '@classrup/kernel/secret';\n");
  assert.equal(errors.length, 1, errors.join('\n'));
  assert.match(errors[0], /packages\/comms\/src\/index\.ts: @classrup\/kernel\/secret is not a declared export of @classrup\/kernel/);
});

test('subpath misuse is caught for export-from, dynamic import and a target without an exports map', () => {
  const errors = errorsFor([
    "export * from '@classrup/kernel/internal';",
    "export const lazy = () => import('@classrup/kernel/src/index.ts');",
    "import { s } from '@classrup/security/internal';",
    '',
  ].join('\n'));
  assert.equal(errors.length, 3, errors.join('\n'));
  for (const spec of ['@classrup/kernel/internal', '@classrup/kernel/src/index.ts', '@classrup/security/internal']) {
    assert.ok(errors.some((e) => e.includes(`${spec} is not a declared export`)), errors.join('\n'));
  }
});

test('wildcard export keys match their subpaths only', () => {
  const root = tmpRoot("import { a } from '@classrup/kernel/features/a';\nimport { b } from '@classrup/kernel/other/b';\n");
  try {
    put(root, 'packages/kernel/package.json', JSON.stringify({
      name: '@classrup/kernel', exports: { '.': './src/index.ts', './features/*': './src/features/*.ts' },
    }));
    const errors = check(root);
    assert.equal(errors.length, 1, errors.join('\n'));
    assert.match(errors[0], /@classrup\/kernel\/other\/b is not a declared export/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the repository has no layering or subpath violations', () => {
  assert.deepEqual(check(), []);
});
