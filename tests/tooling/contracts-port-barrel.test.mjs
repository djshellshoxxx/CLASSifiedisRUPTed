// Port barrel gate: the protocol-port root entry must not reach oracles or test-only modules
// (conformance, differential, mutants, vectors*) except through the future ./testing subpath.
// Synthetic fixture trees only, plus one real-repository smoke check that reports the chains.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { scanPortBarrel, isTestOnlyModule, importSpecifiers } from '../../tools/contracts/port-barrel.mjs';
import { runAllGates } from '../../tools/contracts/check.mjs';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const SCRIPT = join(REPO, 'tools/contracts/port-barrel.mjs');
const PKG = 'packages/protocol-port';

function put(root, rel, text) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}
function tree(files, { exportsField = { '.': './src/index.ts' } } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'contracts-barrel-'));
  put(root, `${PKG}/package.json`, JSON.stringify({ name: '@classrup/protocol-port', exports: exportsField }));
  for (const [rel, text] of Object.entries(files)) put(root, `${PKG}/src/${rel}`, text);
  return root;
}
function clean(fn, files, opts) {
  const root = tree(files, opts);
  try { return fn(root); } finally { rmSync(root, { recursive: true, force: true }); }
}

test('a barrel that reaches only production modules passes', () => clean((root) => {
  const res = scanPortBarrel(root);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(res.violations, []);
  assert.equal(res.count, 3);
}, {
  'index.ts': "export * from './port.ts';\nexport { createPort } from './adapters/legacy.ts';\n",
  'port.ts': 'export type Port = {};\n',
  'adapters/legacy.ts': "import type { Port } from '../port.ts';\nexport const createPort = (): Port => ({});\n",
}));

test('re-exporting a test-only module from the barrel is a violation, with the import chain', () => clean((root) => {
  const res = scanPortBarrel(root);
  assert.equal(res.ok, false);
  assert.deepEqual(res.violations.map((v) => v.file), [`${PKG}/src/conformance.ts`, `${PKG}/src/mutants.ts`]);
  const conf = res.violations.find((v) => v.file.endsWith('conformance.ts'));
  assert.deepEqual(conf.chain, [`${PKG}/src/index.ts`, `${PKG}/src/conformance.ts`]);
  assert.ok(res.errors.some((e) => /index\.ts -> .*conformance\.ts/.test(e)), res.errors.join('\n'));
}, {
  'index.ts': "export * from './port.ts';\nexport * from './conformance.ts';\nexport * from './mutants.ts';\n",
  'port.ts': 'export type Port = {};\n',
  'conformance.ts': "import { x } from './oracles/stable.ts';\nexport const run = x;\n",
  'mutants.ts': "import { y } from './oracles/ed.ts';\nexport const PORT_MUTANTS = [y];\n",
  'oracles/stable.ts': 'export const x = 1;\n',
  'oracles/ed.ts': 'export const y = 2;\n',
}));

test('a production module that imports an oracle is reached transitively and reported', () => clean((root) => {
  const res = scanPortBarrel(root);
  assert.equal(res.ok, false);
  assert.deepEqual(res.violations.map((v) => v.file), [`${PKG}/src/oracles/ed25519.ts`]);
  assert.deepEqual(res.violations[0].chain, [`${PKG}/src/index.ts`, `${PKG}/src/port.ts`, `${PKG}/src/helpers/verify.ts`, `${PKG}/src/oracles/ed25519.ts`]);
}, {
  'index.ts': "export * from './port.ts';\n",
  'port.ts': "import { verify } from './helpers/verify.ts';\nexport const port = { verify };\n",
  'helpers/verify.ts': "import { raw } from '../oracles/ed25519.ts';\nexport const verify = raw;\n",
  'oracles/ed25519.ts': 'export const raw = 1;\n',
}));

test('vectors*, differential and spec files are test-only; unrelated names are not', () => {
  for (const rel of ['conformance.ts', 'differential.ts', 'mutants.ts', 'vectors.ts', 'vectors-base.ts', 'vectors-forgery.ts', 'oracles/a.ts', 'oracles/deep/b.ts', 'x.test.ts', 'x.spec.mts', 'testing.ts', 'testing/index.ts', 'testing/x.ts', 'mutants-doc.ts', 'conformance-types.ts']) {
    assert.equal(isTestOnlyModule(rel), true, rel);
  }
  for (const rel of ['index.ts', 'port.ts', 'errors.ts', 'corpus.ts', 'unpinned.ts', 'bytes.ts', 'adapters/legacy-ts.ts', 'vectorize.ts', 'differentiate.ts', 'conformances.ts', 'oracles-extra/x.ts']) {
    assert.equal(isTestOnlyModule(rel), false, rel);
  }
});

test('the ./testing subpath is the only way to reach test-only code: a testing entry outside the root graph passes', () => clean((root) => {
  const res = scanPortBarrel(root);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.count, 2);
}, {
  'index.ts': "export * from './port.ts';\n",
  'port.ts': 'export const port = {};\n',
  'testing.ts': "export * from './conformance.ts';\nexport * from './mutants.ts';\n",
  'conformance.ts': "import { x } from './oracles/stable.ts';\nexport const run = x;\n",
  'mutants.ts': "import { y } from './oracles/ed.ts';\nexport const PORT_MUTANTS = [y];\n",
  'oracles/stable.ts': 'export const x = 1;\n',
  'oracles/ed.ts': 'export const y = 2;\n',
}, { exportsField: { '.': './src/index.ts', './testing': './src/testing.ts' } }));

test('re-exporting ./testing from the root barrel defeats the split and is a violation', () => clean((root) => {
  const res = scanPortBarrel(root);
  assert.equal(res.ok, false);
  assert.deepEqual(res.violations.map((v) => v.file), [`${PKG}/src/testing.ts`]);
}, {
  'index.ts': "export * from './port.ts';\nexport * from './testing.ts';\n",
  'port.ts': 'export const port = {};\n',
  'testing.ts': "export * from './conformance.ts';\n",
  'conformance.ts': 'export const run = 1;\n',
}, { exportsField: { '.': './src/index.ts', './testing': './src/testing.ts' } }));

test('a custom ./testing entry named in package.json exports is honoured wherever it lives', () => clean((root) => {
  const res = scanPortBarrel(root);
  assert.equal(res.ok, false);
  assert.deepEqual(res.violations.map((v) => v.file), [`${PKG}/src/harness/entry.ts`]);
}, {
  'index.ts': "export * from './harness/entry.ts';\n",
  'harness/entry.ts': 'export const h = 1;\n',
}, { exportsField: { '.': './src/index.ts', './testing': './src/harness/entry.ts' } }));

test('type-only imports and exports are erased and do not count; inline type specifiers, dynamic import and require do', () => {
  const typeOnly = "import type { A } from './conformance.ts';\nexport type { B } from './mutants.ts';\nexport type * from './differential.ts';\n";
  assert.deepEqual(importSpecifiers(typeOnly), []);
  const runtime = "import { type A, b } from './a.ts';\nexport * from './b.ts';\nexport { c } from './c.ts';\nimport './side.ts';\nconst d = await import('./d.ts');\nconst e = require('./e.cjs');\nexport * as ns from './f.ts';\n";
  assert.deepEqual(importSpecifiers(runtime), ['./a.ts', './b.ts', './c.ts', './side.ts', './d.ts', './e.cjs', './f.ts']);
});

test('comments and package imports are ignored; only relative specifiers are followed', () => clean((root) => {
  const res = scanPortBarrel(root);
  assert.equal(res.ok, true, JSON.stringify(res));
}, {
  'index.ts': "// export * from './conformance.ts';\n/* import './mutants.ts' */\nimport { sign } from '@classrup/security';\nexport * from './port.ts';\nexport const s = sign;\n",
  'port.ts': 'export const port = {};\n',
  'conformance.ts': 'export const run = 1;\n',
  'mutants.ts': 'export const m = 1;\n',
}));

test('resolution covers extensionless, .js-to-.ts, and directory index specifiers; cycles terminate', () => clean((root) => {
  const res = scanPortBarrel(root);
  assert.equal(res.ok, false);
  assert.deepEqual(res.violations.map((v) => v.file), [`${PKG}/src/vectors-base.ts`]);
}, {
  'index.ts': "export * from './a';\nexport * from './b.js';\nexport * from './dir';\n",
  'a.ts': "export * from './index.ts';\nexport const a = 1;\n",
  'b.ts': 'export const b = 1;\n',
  'dir/index.ts': "export * from '../vectors-base.ts';\n",
  'vectors-base.ts': 'export const v = 1;\n',
}));

test('an unresolvable relative import fails closed instead of being skipped', () => clean((root) => {
  const res = scanPortBarrel(root);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => /cannot resolve '\.\/missing\.ts'/.test(e)), res.errors.join('\n'));
}, { 'index.ts': "export * from './missing.ts';\n" }));

test('a missing package or entry file fails closed', () => {
  const empty = mkdtempSync(join(tmpdir(), 'contracts-barrel-empty-'));
  try {
    const res = scanPortBarrel(empty);
    assert.equal(res.ok, false);
    assert.match(res.errors.join('\n'), /package.json not found/);
  } finally { rmSync(empty, { recursive: true, force: true }); }
  clean((root) => {
    const res = scanPortBarrel(root);
    assert.equal(res.ok, false);
    assert.match(res.errors.join('\n'), /entry .*index\.ts not found/);
  }, { 'port.ts': 'export {};\n' });
});

test('an import that leaves the package directory is not part of the barrel and is not followed', () => clean((root) => {
  put(root, 'packages/other/src/conformance.ts', 'export const outside = 1;\n');
  const res = scanPortBarrel(root);
  assert.equal(res.ok, true, JSON.stringify(res));
}, { 'index.ts': "export * from '../../other/src/conformance.ts';\nexport const here = 1;\n" }));

test('a symlinked module is never followed: importing one fails closed instead of reading outside the package', () => clean((root) => {
  put(root, 'packages/other/src/conformance.ts', 'export const outside = 1;\n');
  symlinkSync(join(root, 'packages/other/src/conformance.ts'), join(root, `${PKG}/src/link.ts`));
  const res = scanPortBarrel(root);
  assert.equal(res.ok, false);
  assert.match(res.errors.join('\n'), /link\.ts is a symlink and symlinks are not followed/);
}, { 'index.ts': "export * from './link.ts';\n" }));

test('CLI exits 1 with a FAIL line and the chain on a violation, 0 on a clean tree', () => {
  const bad = tree({ 'index.ts': "export * from './mutants.ts';\n", 'mutants.ts': 'export const m = 1;\n' });
  const good = tree({ 'index.ts': 'export const ok = 1;\n' });
  try {
    const f = spawnSync(process.execPath, [SCRIPT, '--root', bad], { encoding: 'utf8' });
    assert.equal(f.status, 1, f.stdout + f.stderr);
    assert.match(f.stdout, /^FAIL port-barrel/m);
    assert.match(f.stdout, /src\/index\.ts -> .*src\/mutants\.ts/);
    const p = spawnSync(process.execPath, [SCRIPT, `--root=${good}`], { encoding: 'utf8' });
    assert.equal(p.status, 0, p.stdout + p.stderr);
    assert.match(p.stdout, /^PASS port-barrel/m);
  } finally {
    rmSync(bad, { recursive: true, force: true });
    rmSync(good, { recursive: true, force: true });
  }
});

test('check.mjs runs the port-barrel gate and fails when the barrel reaches test-only code', () => {
  const bad = tree({ 'index.ts': "export * from './differential.ts';\n", 'differential.ts': 'export const d = 1;\n' });
  try {
    const gate = runAllGates(bad).find((g) => g.name === 'port-barrel');
    assert.ok(gate, 'port-barrel gate missing from runAllGates');
    assert.equal(gate.ok, false);
    assert.ok(gate.errors.some((e) => /differential\.ts/.test(e)), gate.errors.join('\n'));
  } finally { rmSync(bad, { recursive: true, force: true }); }
});

test('real repository: the gate runs and reports a chain for every violation (red until the barrel is split from ./testing)', () => {
  const res = scanPortBarrel(REPO);
  assert.equal(typeof res.ok, 'boolean');
  for (const v of res.violations) {
    assert.equal(v.chain[0], `${PKG}/src/index.ts`);
    assert.equal(v.chain.at(-1), v.file);
  }
  assert.deepEqual(res.errors.filter((e) => /cannot resolve|not found/.test(e)), [], 'every relative import under the real barrel must resolve');
});

test('importSpecifiers runs in linear time on hostile 200k-character inputs', () => {
  const hostile = [
    `${'import '.repeat(30000)}`,
    `${'export '.repeat(30000)}from './a.ts';`,
    `from ${"'".repeat(100000)}`,
    `${"import x from './a.ts';\n".repeat(8000)}`,
    `${'/*'.repeat(100000)}`,
  ];
  for (const text of hostile) {
    const t0 = performance.now();
    importSpecifiers(text);
    const ms = performance.now() - t0;
    assert.ok(ms < 1500, `${text.slice(0, 24)}...: ${ms.toFixed(0)} ms (budget 1500)`);
  }
});

test('W8 R2 E-R2-8: a regex literal holding // on the same line does not hide a following export/import', () => {
  assert.deepEqual(importSpecifiers("const r = /\\/\\//; export * from './oracles/x.ts';\n"), ['./oracles/x.ts']);
  assert.deepEqual(importSpecifiers("// comment\rexport * from './oracles/x.ts';\n"), ['./oracles/x.ts']);
});
