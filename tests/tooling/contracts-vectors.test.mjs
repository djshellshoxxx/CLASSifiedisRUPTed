import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, unlinkSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { writeManifest, checkVectors, MANIFEST_PATH } from '../../tools/contracts/vectors.mjs';

const REPO = fileURLToPath(new URL('../../', import.meta.url));

function put(root, rel, text) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}
function tmpRoot() {
  const root = mkdtempSync(join(tmpdir(), 'contracts-vectors-'));
  put(root, 'tests/fixtures/federation/a.json', '{"v":1}\n');
  put(root, 'packages/commerce/test/vectors/money.json', '{"m":"1.00"}\n');
  put(root, 'packages/commerce/test/check_money.py', "open('money.json')\n");
  put(root, 'tests/federation.test.ts', "readFileSync('a.json')\n");
  return root;
}

test('fresh manifest validates clean', () => {
  const root = tmpRoot();
  try {
    writeManifest(root);
    assert.deepEqual(checkVectors(root), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('tampered fixture (changed hash) is detected', () => {
  const root = tmpRoot();
  try {
    writeManifest(root);
    put(root, 'tests/fixtures/federation/a.json', '{"v":2}\n');
    const errs = checkVectors(root);
    assert.ok(errs.some((e) => /a\.json/.test(e) && /sha256|changed|hash/i.test(e)), errs.join('\n'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('tampered money vector (changed hash) is detected', () => {
  const root = tmpRoot();
  try {
    writeManifest(root);
    put(root, 'packages/commerce/test/vectors/money.json', '{"m":"9.99"}\n');
    const errs = checkVectors(root);
    assert.ok(errs.some((e) => /money\.json/.test(e)), errs.join('\n'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('unmanifested fixture file is detected', () => {
  const root = tmpRoot();
  try {
    writeManifest(root);
    put(root, 'tests/fixtures/federation/new.json', '{}\n');
    const errs = checkVectors(root);
    assert.ok(errs.some((e) => /unmanifested/i.test(e) && /new\.json/.test(e)), errs.join('\n'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('manifest entry whose file is gone is detected', () => {
  const root = tmpRoot();
  try {
    writeManifest(root);
    unlinkSync(join(root, 'tests/fixtures/federation/a.json'));
    const errs = checkVectors(root);
    assert.ok(errs.some((e) => /missing/i.test(e) && /a\.json/.test(e)), errs.join('\n'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('fixture whose basename is never referenced by a test, spec or py file is detected', () => {
  const root = tmpRoot();
  try {
    put(root, 'tests/fixtures/federation/orphan.json', '{}\n');
    writeManifest(root);
    const errs = checkVectors(root);
    assert.ok(errs.some((e) => /orphan\.json/.test(e) && /referenced/i.test(e)), errs.join('\n'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('committed MANIFEST.json covers every vector file and validates', () => {
  assert.deepEqual(checkVectors(REPO), [], `manifest at ${MANIFEST_PATH}`);
});

test('manifest keys with .. segments or absolute paths are rejected (no path escape out of the vector dirs)', () => {
  const root = tmpRoot();
  try {
    writeManifest(root);
    const path = join(root, MANIFEST_PATH);
    const m = JSON.parse(readFileSync(path, 'utf8'));
    m.files['tests/fixtures/federation/../../../etc/passwd'] = { sha256: 'x' };
    m.files['/etc/hosts'] = { sha256: 'x' };
    writeFileSync(path, JSON.stringify(m));
    const errors = checkVectors(root);
    assert.ok(errors.some((e) => /unsafe manifest key.*\.\.\/|unsafe manifest key.*passwd/.test(e)), errors.join('\n'));
    assert.ok(errors.some((e) => /unsafe manifest key.*\/etc\/hosts/.test(e)), errors.join('\n'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a vector referenced only by a contracts tooling test does not count as referenced (self-reference)', () => {
  const root = tmpRoot();
  try {
    put(root, 'tests/tooling/contracts-vectors-self.test.mjs', "readFileSync('a.json')\n");
    writeManifest(root);
    // Remove the legitimate reference, leaving only the tooling test that mentions the basename.
    unlinkSync(join(root, 'tests/federation.test.ts'));
    const errors = checkVectors(root);
    assert.ok(errors.some((e) => /tests\/fixtures\/federation\/a\.json is not referenced/.test(e)), errors.join('\n'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
