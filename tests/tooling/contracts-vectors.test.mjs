import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, unlinkSync } from 'node:fs';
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
