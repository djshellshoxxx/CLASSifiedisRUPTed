import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync, unlinkSync, symlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { scanDuplicates, scanText, runDupProtocol, BASELINE_PATH, EXCLUDED_PATHS } from '../../tools/contracts/dup-protocol.mjs';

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

// --- Hardening (wave 1 review item 6). Each case is a synthetic source snippet. ---
const kinds = (f) => f.map((x) => `${x.kind}:${x.symbol}`);

test('scanText: export default function is a definition', () => {
  const f = scanText('packages/a/src/d.ts', 'export default function canonicalJson(v: unknown): string { return ""; }\n');
  assert.ok(kinds(f).includes('canonical-json:canonicalJson'), JSON.stringify(f));
});

test('scanText: generic arrow function is a definition', () => {
  const f = scanText('packages/a/src/g.ts', 'export const canonicalJson = <T>(v: T): string => "";\n');
  assert.ok(kinds(f).includes('canonical-json:canonicalJson'), JSON.stringify(f));
});

test('scanText: alias assignment of a protocol name is a definition under the alias', () => {
  const f = scanText('packages/a/src/al.ts', 'import { sha256Hex as h } from "x";\nexport const digest = sha256Hex;\nconst canon = canonicalJson;\n');
  assert.ok(kinds(f).includes('sha256-helper:digest'), JSON.stringify(f));
  assert.ok(kinds(f).includes('canonical-json:canon'), JSON.stringify(f));
});

test('scanText: method shorthand inside an object literal is a definition', () => {
  const f = scanText('packages/a/src/m.ts', 'export const codec = {\n  encodeBase64url(b: Uint8Array): string { return ""; },\n};\n');
  assert.ok(kinds(f).includes('base64url-codec:encodeBase64url'), JSON.stringify(f));
});

test('scanText: export { local as protocolName } is a definition under the exported name', () => {
  const f = scanText('packages/a/src/e.ts', 'function impl(b: Uint8Array) { return ""; }\nexport { impl as sha256Hex };\n');
  assert.ok(kinds(f).includes('sha256-helper:sha256Hex'), JSON.stringify(f));
});

test('scanText: Ed25519 is case-insensitive and subtle.verify tolerates whitespace and bracket access', () => {
  const a = scanText('packages/a/src/v1.ts', 'const alg = "ed25519";\nexport async function check(k: CryptoKey) { return await subtle . verify(alg, k, s, m); }\n');
  assert.ok(kinds(a).includes('ed25519-webcrypto-verify:check'), JSON.stringify(a));
  const b = scanText('packages/a/src/v2.ts', "export async function check2(k: CryptoKey) { return crypto.subtle['verify']('Ed25519', k, s, m); }\nconst name = 'ED25519';\n");
  assert.ok(kinds(b).includes('ed25519-webcrypto-verify:check2'), JSON.stringify(b));
});

test('scanDuplicates: .tsx, .mts, .js and .mjs sources are scanned; test files are not', () => {
  const root = mkdtempSync(join(tmpdir(), 'contracts-dup-ext-'));
  try {
    for (const ext of ['tsx', 'mts', 'js', 'mjs']) put(root, `packages/a/src/x.${ext}`, 'export function canonicalJson(v) { return ""; }\n');
    put(root, 'apps/pwa/src/x.tsx', 'export function sha256Hex(v) { return ""; }\n');
    put(root, 'packages/a/src/x.test.tsx', 'export function canonicalJson() {}\n');
    const f = scanDuplicates(root).map((x) => x.file).sort();
    assert.deepEqual(f, ['apps/pwa/src/x.tsx', 'packages/a/src/x.js', 'packages/a/src/x.mjs', 'packages/a/src/x.mts', 'packages/a/src/x.tsx'].sort());
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('exclusion: packages/protocol-port/src/oracles/ is excluded, but sibling paths and new port definitions are still scanned', () => {
  const root = mkdtempSync(join(tmpdir(), 'contracts-dup-excl-'));
  try {
    put(root, 'packages/protocol-port/src/oracles/independent.ts', 'export function canonicalJson(v: unknown) { return ""; }\n');
    put(root, 'packages/protocol-port/src/oracles/deep/nested.ts', 'export function sha256Hex(v: unknown) { return ""; }\n');
    put(root, 'packages/protocol-port/src/oracles-extra/x.ts', 'export function canonicalJson(v: unknown) { return ""; }\n');
    put(root, 'packages/protocol-port/src/bytes.ts', 'export function encodeBase64url(v: unknown) { return ""; }\n');
    const f = scanDuplicates(root).map((x) => x.file);
    assert.ok(!f.some((p) => p.startsWith('packages/protocol-port/src/oracles/')), JSON.stringify(f));
    assert.ok(f.includes('packages/protocol-port/src/oracles-extra/x.ts'), JSON.stringify(f));
    assert.ok(f.includes('packages/protocol-port/src/bytes.ts'), JSON.stringify(f));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('baseline records excluded_paths with a reason; the code and the baseline agree', () => {
  const root = mkdtempSync(join(tmpdir(), 'contracts-dup-base-'));
  try {
    runDupProtocol(root, { update: true });
    const base = JSON.parse(readFileSync(join(root, BASELINE_PATH), 'utf8'));
    assert.deepEqual(base.excluded_paths, EXCLUDED_PATHS);
    assert.deepEqual(EXCLUDED_PATHS.map((e) => e.path), ['packages/protocol-port/src/oracles/']);
    assert.ok(EXCLUDED_PATHS.every((e) => typeof e.reason === 'string' && e.reason.length > 20));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('scanText: named const minor-unit money regex is a definition; inline regex is a documented blind spot', () => {
  const named = scanText('packages/a/src/money.ts', 'export const MINOR_UNIT_RE = /^(0|[1-9][0-9]*)$/;\n');
  assert.ok(kinds(named).includes('minor-unit-money-regex:MINOR_UNIT_RE'), JSON.stringify(named));
  const inline = scanText('packages/a/src/zod.ts', 'export const money = z.string().regex(/^(0|[1-9][0-9]*)$/);\n');
  assert.equal(inline.length, 0, 'inline regex is not detected (see header known gap)');
});

// --- Hardening: symlinks and linear-time scanning (gates-matrix review). ---
test('the scan never follows symlinks: a link to a file or directory outside the repo is not read', () => {
  const root = mkdtempSync(join(tmpdir(), 'contracts-dup-link-'));
  const outside = mkdtempSync(join(tmpdir(), 'contracts-dup-outside-'));
  try {
    put(outside, 'evil.ts', 'export function canonicalJson(v: unknown) { return ""; }\n');
    put(outside, 'dir/evil2.ts', 'export function sha256Hex(v: unknown) { return ""; }\n');
    put(root, 'packages/a/src/ok.ts', 'export const fine = 1;\n');
    symlinkSync(join(outside, 'evil.ts'), join(root, 'packages/a/src/linkfile.ts'));
    symlinkSync(join(outside, 'dir'), join(root, 'packages/a/src/linkdir'));
    symlinkSync(outside, join(root, 'apps-link'));
    const f = scanDuplicates(root);
    assert.deepEqual(f, [], JSON.stringify(f));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('a symlink loop and a dangling symlink do not crash the scan', () => {
  const root = mkdtempSync(join(tmpdir(), 'contracts-dup-loop-'));
  try {
    put(root, 'packages/a/src/ok.ts', 'export function canonicalJson(v: unknown) { return ""; }\n');
    symlinkSync('..', join(root, 'packages/a/src/loop'));
    symlinkSync('/nonexistent/zzz/missing.ts', join(root, 'packages/a/src/dangling.ts'));
    const f = scanDuplicates(root);
    assert.deepEqual(f.map((x) => `${x.file}:${x.symbol}`), ['packages/a/src/ok.ts:canonicalJson']);
    // Not following a link is not the same as not seeing it: the gate reports it (see the next test).
    const res = runDupProtocol(root, { update: true });
    assert.deepEqual(res.symlinks, ['packages/a/src/dangling.ts', 'packages/a/src/loop']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Review finding: a symlink under a scanned tree hides code from the ratchet while TypeScript still compiles it.
test('a symlink under a scanned tree is a gate failure, not a silent skip (dup-protocol)', () => {
  const root = tmpRoot();
  try {
    runDupProtocol(root, { update: true });
    assert.equal(runDupProtocol(root).ok, true);
    symlinkSync('crypto.ts', join(root, 'packages/a/src/alias.ts'));
    const res = runDupProtocol(root);
    assert.equal(res.ok, false);
    assert.deepEqual(res.symlinks, ['packages/a/src/alias.ts']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('scanText runs in linear time on hostile input: 200k chars of unterminated `export {` (one line and 25k lines)', () => {
  const oneLine = `export { ${'a, '.repeat(66000)}`;
  const manyLines = 'export {\n'.repeat(25000);
  const braces = `export {${' export {'.repeat(25000)}`;
  const spaces = `\n${' '.repeat(200000)}export {`;
  for (const [name, text] of [['one line', oneLine], ['many lines', manyLines], ['nested braces', braces], ['spaces', spaces]]) {
    assert.ok(text.length >= 190000, name);
    const t0 = performance.now();
    const f = scanText('packages/a/src/hostile.ts', text);
    const ms = performance.now() - t0;
    assert.ok(ms < 1500, `${name}: scan took ${ms.toFixed(0)} ms (budget 1500)`);
    assert.deepEqual(f, [], name);
  }
});

test('EXPORT_LIST still finds multi-line export lists and ignores re-exports', () => {
  const f = scanText('packages/a/src/e.ts', 'function impl() {}\nexport {\n  impl as sha256Hex,\n  other,\n};\nexport { x as canonicalJson } from "./y.ts";\n');
  assert.deepEqual(f.map((x) => `${x.kind}:${x.symbol}`), ['sha256-helper:sha256Hex']);
});
