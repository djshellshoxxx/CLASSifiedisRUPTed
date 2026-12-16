import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { scanDuplicates, runDupProtocol, BASELINE_PATH } from '../../tools/contracts/dup-protocol.mjs';

const REPO = fileURLToPath(new URL('../../', import.meta.url));

function put(root, rel, text) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}
function tmpRoot() {
  const root = mkdtempSync(join(tmpdir(), 'contracts-dup-'));
  put(root, 'packages/a/src/crypto.ts', [
    'export function canonicalJson(v: unknown): string { return JSON.stringify(v); }',
    'export const sha256Hex = async (b: Uint8Array) => b.length.toString();',
    '',
  ].join('\n'));
  // test files are excluded from the scan
  put(root, 'packages/a/src/crypto.test.ts', 'export function canonicalJson() {}\n');
  return root;
}

test('scanDuplicates finds canonical JSON and sha256 definitions, ignores test files', () => {
  const root = tmpRoot();
  try {
    const f = scanDuplicates(root);
    assert.ok(f.some((x) => x.file === 'packages/a/src/crypto.ts' && x.kind === 'canonical-json' && x.symbol === 'canonicalJson'), JSON.stringify(f));
    assert.ok(f.some((x) => x.file === 'packages/a/src/crypto.ts' && x.kind === 'sha256-helper' && x.symbol === 'sha256Hex'), JSON.stringify(f));
    assert.ok(!f.some((x) => x.file.endsWith('.test.ts')), JSON.stringify(f));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ratchet: a new protocol primitive definition fails the gate', () => {
  const root = tmpRoot();
  try {
    assert.equal(runDupProtocol(root, { update: true }).ok, true);
    assert.ok(existsSync(join(root, BASELINE_PATH)));
    assert.equal(runDupProtocol(root).ok, true, 'unchanged tree must pass');
    put(root, 'apps/pwa/src/b64.ts', 'export function encodeBase64Url(b: Uint8Array): string { return ""; }\n');
    const res = runDupProtocol(root);
    assert.equal(res.ok, false);
    assert.ok(res.added.some((x) => x.file === 'apps/pwa/src/b64.ts' && x.kind === 'base64url-codec' && x.symbol === 'encodeBase64Url'), JSON.stringify(res));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ratchet: a baseline entry whose definition vanished fails the gate (forces shrinking)', () => {
  const root = tmpRoot();
  try {
    runDupProtocol(root, { update: true });
    unlinkSync(join(root, 'packages/a/src/crypto.ts'));
    const res = runDupProtocol(root);
    assert.equal(res.ok, false);
    assert.ok(res.vanished.length >= 2, JSON.stringify(res));
    assert.equal(runDupProtocol(root, { update: true }).ok, true);
    assert.equal(JSON.parse(readFileSync(join(root, BASELINE_PATH), 'utf8')).findings.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('committed dup-protocol baseline matches the repository (ratchet passes)', () => {
  const res = runDupProtocol(REPO);
  assert.equal(res.ok, true, JSON.stringify({ added: res.added, vanished: res.vanished }));
});
