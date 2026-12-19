import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, readdirSync, existsSync, unlinkSync, symlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { scanDuplicates, scanText, stripComments, runDupProtocol, BASELINE_PATH, EXCLUDED_PATHS, ORACLE_HEADER } from '../../tools/contracts/dup-protocol.mjs';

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
    put(root, 'packages/protocol-port/src/oracles/independent.ts', `${ORACLE_HEADER}\nexport function canonicalJson(v: unknown) { return ""; }\n`);
    put(root, 'packages/protocol-port/src/oracles/deep/nested.ts', `${ORACLE_HEADER}\nexport function sha256Hex(v: unknown) { return ""; }\n`);
    put(root, 'packages/protocol-port/src/oracles-extra/x.ts', 'export function canonicalJson(v: unknown) { return ""; }\n');
    put(root, 'packages/protocol-port/src/bytes.ts', 'export function encodeBase64url(v: unknown) { return ""; }\n');
    const f = scanDuplicates(root).map((x) => x.file);
    assert.ok(!f.some((p) => p.startsWith('packages/protocol-port/src/oracles/')), JSON.stringify(f));
    assert.ok(f.includes('packages/protocol-port/src/oracles-extra/x.ts'), JSON.stringify(f));
    assert.ok(f.includes('packages/protocol-port/src/bytes.ts'), JSON.stringify(f));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an oracles/ file is exempt only with the exact independent-oracle header on line 1: missing, late and near-miss headers are scanned', () => {
  const root = mkdtempSync(join(tmpdir(), 'contracts-dup-hdr-'));
  try {
    const def = 'export function canonicalJson(v: unknown) { return ""; }\n';
    const files = {
      'sneaky.ts': def,
      'late-header.ts': `export const x = 1;\n${ORACLE_HEADER}\n${def}`,
      'blank-first.ts': `\n${ORACLE_HEADER}\n${def}`,
      'no-space.ts': `${ORACLE_HEADER.replace('// ', '//')}\n${def}`,
      'upper.ts': `${ORACLE_HEADER.toUpperCase()}\n${def}`,
      'block-comment.ts': `/* ${ORACLE_HEADER.slice(3)} */\n${def}`,
      'prefix.ts': `${ORACLE_HEADER} (ok)\n${def}`,
      'bom.ts': `﻿${ORACLE_HEADER}\n${def}`,
      'leading-space.ts': ` ${ORACLE_HEADER}\n${def}`,
      'crlf.ts': `${ORACLE_HEADER}\r\n${def}`,
      'trailing-space.ts': `${ORACLE_HEADER}  \n${def}`,
      'exact.ts': `${ORACLE_HEADER}\n${def}`,
    };
    for (const [name, text] of Object.entries(files)) put(root, `packages/protocol-port/src/oracles/${name}`, text);
    const scanned = new Set(scanDuplicates(root).map((x) => x.file.split('/').pop()));
    for (const name of Object.keys(files)) {
      const exempt = ['crlf.ts', 'trailing-space.ts', 'exact.ts'].includes(name);
      assert.equal(!scanned.has(name), exempt, `${name} should be ${exempt ? 'exempt' : 'scanned'}; scanned = ${[...scanned].join(',')}`);
    }
    assert.equal(ORACLE_HEADER, '// independent test oracle: intentionally not shared with production code');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('every committed oracle starts with the exact header, so the exemption in the committed tree is the header and not a path', () => {
  const dir = join(REPO, 'packages/protocol-port/src/oracles');
  const names = readdirSync(dir).filter((n) => n.endsWith('.ts'));
  assert.ok(names.length >= 6, names.join(','));
  for (const n of names) assert.equal(readFileSync(join(dir, n), 'utf8').split('\n', 1)[0].trimEnd(), ORACLE_HEADER, n);
});

test('the gate fails when the baseline excluded_paths differ from EXCLUDED_PATHS (a widened or narrowed exclusion list needs a baseline change)', () => {
  const root = tmpRoot();
  try {
    runDupProtocol(root, { update: true });
    assert.equal(runDupProtocol(root).ok, true);
    const path = join(root, BASELINE_PATH);
    const base = JSON.parse(readFileSync(path, 'utf8'));
    const write = (excluded) => writeFileSync(path, JSON.stringify({ ...base, excluded_paths: excluded }));
    for (const [name, excluded] of [
      ['removed', []],
      ['extra entry', [...EXCLUDED_PATHS, { path: 'packages/a/src/', reason: 'hides everything under packages/a' }]],
      ['changed path', [{ ...EXCLUDED_PATHS[0], path: 'packages/protocol-port/src/oracle/' }]],
      ['changed reason', [{ ...EXCLUDED_PATHS[0], reason: `${EXCLUDED_PATHS[0].reason} (edited)` }]],
      ['missing key', undefined],
    ]) {
      write(excluded);
      const res = runDupProtocol(root);
      assert.equal(res.ok, false, name);
      assert.equal(res.excludedMismatch, true, name);
      assert.deepEqual(res.added, [], name);
      assert.deepEqual(res.vanished, [], name);
    }
    write(EXCLUDED_PATHS.map((e) => ({ reason: e.reason, path: e.path }))); // key order does not matter
    assert.equal(runDupProtocol(root).ok, true);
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
    assert.deepEqual(JSON.parse(readFileSync(join(REPO, BASELINE_PATH), 'utf8')).excluded_paths, EXCLUDED_PATHS, 'the committed baseline records the same list');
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

// --- evasions of the WebCrypto / library Ed25519 verify scan and of the definition shapes. ---
const SUBTLE_EVASIONS = {
  'optional chaining on verify': 'const alg = "ed25519";\nexport async function f(k) { return await crypto.subtle?.verify("Ed25519", k, s, m); }\n',
  'optional chaining on crypto and subtle': 'const alg = "ed25519";\nexport async function f(k) { return await crypto?.subtle?.verify(alg, k, s, m); }\n',
  'optional call': 'const alg = "ed25519";\nexport async function f(k) { return await crypto.subtle.verify?.(alg, k, s, m); }\n',
  'bracket subtle': 'const alg = "ed25519";\nexport async function f(k) { return await crypto["subtle"].verify(alg, k, s, m); }\n',
  'bracket subtle and verify': 'const alg = "ed25519";\nexport async function f(k) { return await crypto["subtle"]["verify"](alg, k, s, m); }\n',
  'bracket through globalThis with optional chaining': "const alg = 'ed25519';\nexport async function f(k) { return await globalThis['crypto']?.['subtle']?.['verify'](alg, k, s, m); }\n",
  'const alias of crypto.subtle': 'const alg = "ed25519";\nexport async function f(k) { const s = crypto.subtle; return s.verify(alg, k, sig, m); }\n',
  'typed alias with cast': 'const alg = "ed25519";\nexport async function f(k) { const s: SubtleCrypto = globalThis.crypto.subtle as SubtleCrypto; return s.verify(alg, k, sig, m); }\n',
  'alias through a nullish fallback': 'const alg = "ed25519";\nexport async function f(k) { const s = custom ?? globalThis.crypto?.subtle; return s.verify(alg, k, sig, m); }\n',
  'alias through a conditional': 'const alg = "ed25519";\nexport async function f(k) { const s = useShim ? shim : crypto.subtle; return s.verify(alg, k, sig, m); }\n',
  'alias of an alias': 'const alg = "ed25519";\nexport async function f(k) { const a = crypto.subtle; const b = a; return b.verify(alg, k, sig, m); }\n',
  'destructured rename of subtle': 'const alg = "ed25519";\nexport async function f(k) { const { subtle: s } = globalThis.crypto; return s.verify(alg, k, sig, m); }\n',
  'destructured verify': 'const alg = "ed25519";\nexport async function f(k) { const { verify } = crypto.subtle; return verify(alg, k, sig, m); }\n',
  'verify detached from its receiver': 'const alg = "ed25519";\nexport async function f(k) { const v = crypto.subtle.verify.bind(crypto.subtle); return v(alg, k, sig, m); }\n',
  'SubtleCrypto-typed parameter': 'const alg = "ed25519";\nexport async function f(s: SubtleCrypto, k) { return s.verify(alg, k, sig, m); }\n',
  'file never says ed25519 (algorithm is a variable)': 'export async function f(k) { return await crypto.subtle.verify(ALG, k, sig, m); }\n',
  'file never says ed25519 (algorithm is built)': "export async function f(k) { return await crypto.subtle.verify('Ed' + '25519', k, sig, m); }\n",
};
for (const [name, text] of Object.entries(SUBTLE_EVASIONS)) {
  test(`webcrypto verify is detected: ${name}`, () => {
    const f = scanText('packages/a/src/v.ts', text);
    assert.ok(kinds(f).includes('ed25519-webcrypto-verify:f'), JSON.stringify(f));
  });
}

test('webcrypto verify controls: other algorithms, other methods and comments are not findings', () => {
  const clean = {
    hmac: "export async function f(k) { return await crypto.subtle.verify('HMAC', k, sig, m); }\n",
    ecdsa: "export async function f(k) { return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, k, sig, m); }\n",
    digest: 'const alg = "ed25519";\nexport async function f(b) { return await crypto.subtle.digest("SHA-256", b); }\n',
    comment: 'const alg = "ed25519";\n// crypto.subtle.verify(alg, k, s, m) is engine dependent\n/* subtle.verify( */\nexport function f() { return 1; }\n',
    unrelatedAlias: 'const alg = "ed25519";\nexport function f(signer) { return signer.verify(alg, k, s, m); }\n',
    arrayOfNames: "export const names = ['subtle', 'verify'];\n",
  };
  for (const [name, text] of Object.entries(clean)) assert.deepEqual(scanText('packages/a/src/c.ts', text), [], name);
});

test('results of other subtle calls are not aliases of subtle', () => {
  const f = scanText('packages/a/src/o.ts', 'const alg = "ed25519";\nexport async function f(k, b) { const key = await crypto.subtle.importKey("raw", b, alg, false, ["verify"]); const d = await crypto.subtle.digest("SHA-256", b); return key.verify(d); }\n');
  assert.equal(f.length, 0, JSON.stringify(f));
});

test('an unrelated verify on an object that is not subtle stays clean even when the file mentions ed25519', () => {
  const f = scanText('packages/a/src/o.ts', 'const alg = "ed25519";\nexport function f(registry) { const s = registry.get(); return s.verify(alg); }\n');
  assert.equal(f.length, 0, JSON.stringify(f));
});

const LIBRARY_EVASIONS = {
  'noble ed25519 namespace import': "import * as ed from '@noble/ed25519';\nexport function f(s, m, k) { return ed.verify(s, m, k); }\n",
  'noble ed25519 async': "import * as ed from '@noble/ed25519';\nexport async function f(s, m, k) { return await ed.verifyAsync(s, m, k); }\n",
  'noble ed25519 named import': "import { verify } from '@noble/ed25519';\nexport function f(s, m, k) { return verify(s, m, k); }\n",
  'noble ed25519 renamed named import': "import { verifyAsync as check } from '@noble/ed25519';\nexport function f(s, m, k) { return check(s, m, k); }\n",
  'noble curves ed25519 object': "import { ed25519 } from '@noble/curves/ed25519.js';\nexport function f(s, m, k) { return ed25519.verify(s, m, k); }\n",
  'noble curves without extension': "import { ed25519 as curve } from '@noble/curves/ed25519';\nexport function f(s, m, k) { return curve.verify(s, m, k); }\n",
  'noble alias': "import { ed25519 } from '@noble/curves/ed25519.js';\nconst e = ed25519;\nexport function f(s, m, k) { return e.verify(s, m, k); }\n",
  'noble optional chaining and bracket': "import { ed25519 } from '@noble/curves/ed25519.js';\nexport function f(s, m, k) { return ed25519?.['verify'](s, m, k); }\n",
  'tweetnacl default import': "import nacl from 'tweetnacl';\nexport function f(s, m, k) { return nacl.sign.detached.verify(m, s, k); }\n",
  'tweetnacl namespace import': "import * as nacl from 'tweetnacl';\nexport function f(s, m, k) { return nacl.sign.detached.verify(m, s, k); }\n",
  'tweetnacl sign.open': "import nacl from 'tweetnacl';\nexport function f(sm, k) { return nacl.sign.open(sm, k); }\n",
  'tweetnacl named sign': "import { sign } from 'tweetnacl';\nexport function f(s, m, k) { return sign.detached.verify(m, s, k); }\n",
  'tweetnacl require': "const nacl = require('tweetnacl');\nexport function f(s, m, k) { return nacl.sign.detached.verify(m, s, k); }\n",
  'stablelib ed25519': "import { verify } from '@stablelib/ed25519';\nexport function f(k, m, s) { return verify(k, m, s); }\n",
};
for (const [name, text] of Object.entries(LIBRARY_EVASIONS)) {
  test(`library Ed25519 verify is detected: ${name}`, () => {
    const f = scanText('packages/a/src/l.ts', text);
    assert.ok(f.some((x) => x.kind === 'ed25519-library-verify'), JSON.stringify(f));
  });
}

test('library controls: noble point math, signing and key derivation are not verify; unrelated imports are ignored', () => {
  const strictImpl = "import { ed25519 } from '@noble/curves/ed25519.js';\nexport function f(k) { return ed25519.Point.fromBytes(k, false).multiplyUnsafe(1n); }\nexport const pub = (s) => ed25519.getPublicKey(s);\nexport const sig = (m, s) => ed25519.sign(m, s);\n";
  assert.deepEqual(scanText('packages/a/src/n.ts', strictImpl), []);
  assert.deepEqual(scanText('packages/a/src/h.ts', "import { sha256 } from '@noble/hashes/sha2.js';\nexport function f(b) { return sha256(b); }\n").map((x) => x.kind), []);
  assert.deepEqual(scanText('packages/a/src/u.ts', "import { verify } from './local-verify.ts';\nexport function f(a) { return verify(a); }\n"), []);
  assert.deepEqual(scanText('packages/a/src/c.ts', "// import { verify } from '@noble/ed25519';\nexport const x = 1;\n"), []);
});

test('static, accessor and modifier-prefixed methods and class-property arrows are definitions', () => {
  const cases = {
    'static canonicalJson(v: unknown): string { return ""; }': 'canonical-json:canonicalJson',
    'public static async sha256Hex(v: unknown): Promise<string> { return ""; }': 'sha256-helper:sha256Hex',
    'private static encodeBase64url(b: Uint8Array): string { return ""; }': 'base64url-codec:encodeBase64url',
    'get didKeyEncode(): number { return 1; }': 'did-key-codec:didKeyEncode',
    'canonicalJson = (v: unknown): string => "";': 'canonical-json:canonicalJson',
    'static readonly sha256Hex = async (b: Uint8Array): Promise<string> => "";': 'sha256-helper:sha256Hex',
    'protected encodeBase64url = function (b: Uint8Array) { return ""; };': 'base64url-codec:encodeBase64url',
  };
  for (const [member, expected] of Object.entries(cases)) {
    const f = scanText('packages/a/src/k.ts', `export class V {\n  ${member}\n}\n`);
    assert.ok(kinds(f).includes(expected), `${member} -> ${JSON.stringify(f)}`);
  }
});

test('stripComments blanks comments in place, keeps strings, regexes and template text, and preserves offsets and newlines', () => {
  const src = [
    '// line comment crypto.subtle.verify(',
    'const url = "https://example.com/a//b"; /* block',
    'comment */ const re = /\\/\\/[/]x/; const t = `a // ${1 /* inner */ + 2} b`;',
    "const q = 'it\\'s // not a comment'; // real comment",
    '',
  ].join('\n');
  const out = stripComments(src);
  assert.equal(out.length, src.length);
  assert.equal(out.split('\n').length, src.split('\n').length);
  assert.ok(!out.includes('crypto.subtle'), out);
  assert.ok(!out.includes('block') && !out.includes('real comment') && !out.includes('inner'), out);
  assert.ok(out.includes('"https://example.com/a//b"'), out);
  assert.ok(out.includes('`a // ${1'), out);
  assert.ok(out.includes("'it\\'s // not a comment'"), out);
  assert.ok(out.includes('const re = /\\/\\/[/]x/;'), out);
});

test('a real code line after a string containing // is still scanned', () => {
  const f = scanText('packages/a/src/s.ts', 'const alg = "ed25519";\nexport async function f(k) { const u = "a//b"; return crypto.subtle.verify(alg, k, s, m); }\n');
  assert.ok(kinds(f).includes('ed25519-webcrypto-verify:f'), JSON.stringify(f));
});


// --- Review round: evasions found by the independent review of the W8 scanner, and false positives it fixed. ---
test('stripComments: a regex literal after ) ] } cannot hide real code; scanText reports the union of both readings', () => {
  // Read as division, `/[/*]/` exposes a `/*` that blanks everything up to the next `*/`: real code disappears.
  const hidden = "if (ok) /[/*]/.test(s);\nexport function canonicalJson(v) { return ''; }\n/* note */\n";
  assert.ok(!stripComments(hidden).includes('canonicalJson'), 'the division reading really does blank the code (this is what the union guards against)');
  assert.ok(stripComments(hidden, { regexAfterCloser: true }).includes('canonicalJson'));
  assert.ok(kinds(scanText('packages/a/src/r.ts', hidden)).includes('canonical-json:canonicalJson'));
  // The same-line form: `//` inside the regex read as a comment would hide the verify call that follows on the line.
  const sameLine = "const alg = 'ed25519';\nexport async function f(k) { if (x) /\\/\\//.test(y); return crypto.subtle.verify(alg, k, s, m); }\n";
  assert.ok(kinds(scanText('packages/a/src/r.ts', sameLine)).includes('ed25519-webcrypto-verify:f'));
  for (const closer of [')', ']', '}']) {
    const t = `const a = ${closer === ')' ? '(1)' : closer === ']' ? '[1]' : '{ b: 1 }'}\n/[/*]/.test(s);\nfunction canonicalJson() {}\n/* c */\n`;
    assert.ok(kinds(scanText('packages/a/src/r.ts', t)).includes('canonical-json:canonicalJson'), closer);
  }
});

test('stripComments: division and comments after ) ] } are unchanged, and the extra reading adds no finding to ordinary code', () => {
  const ordinary = "const half = (a + b) / 2; // function canonicalJson(v) {}\nconst arr = [1, 2][0] / 3; /* sha256Hex */\nconst o = { a: 1 }.a / 4;\n";
  assert.deepEqual(scanText('packages/a/src/d.ts', ordinary), []);
  assert.ok(!stripComments(ordinary).includes('canonicalJson'));
  assert.equal(stripComments(ordinary).length, ordinary.length);
});

test('hand-rolled Ed25519: the Curve25519 field prime in any spelling is a finding (ed25519-curve-math); similar numbers and the group order are not', () => {
  const spellings = {
    power: 'const P = 2n ** 255n - 19n;\n',
    'power no spaces': 'const P = 2n**255n-19n;\n',
    'parenthesised power': 'const P = (2n ** 255n) - 19n;\n',
    shift: 'const P = (1n << 255n) - 19n;\n',
    BigInt: 'const P = BigInt(2) ** BigInt(255) - BigInt(19);\n',
    decimal: 'const P = 57896044618658097711785492504343953926634992332820282019728792003956564819949n;\n',
    hex: 'const P = 0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffedn;\n',
    'hex string': "const P = BigInt('0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffed');\n",
    'hex with numeric separators': 'const P = 0x7fff_ffff_ffff_ffff_ffff_ffff_ffff_ffff_ffff_ffff_ffff_ffff_ffff_ffff_ffff_ffedn;\n',
  };
  for (const [name, text] of Object.entries(spellings)) {
    const f = scanText('packages/a/src/curve.ts', `${text}export function addPoints(a, b) { return (a + b) % P; }\n`);
    assert.ok(f.some((x) => x.kind === 'ed25519-curve-math'), `${name}: ${JSON.stringify(f)}`);
  }
  const inFn = scanText('packages/a/src/curve.ts', 'export function mod(a) {\n  const p = 2n ** 255n - 19n;\n  return a % p;\n}\n');
  assert.deepEqual(kinds(inFn), ['ed25519-curve-math:mod']);
  const clean = {
    'group order': 'export const ED25519_ORDER = 2n ** 252n + 27742317777372353535851937790883648493n;\n',
    'other exponent': 'const x = 2n ** 256n - 189n; const y = 2n ** 254n - 19n;\n',
    'other offset': 'const y = 2n ** 255n - 190n; const z = 2n ** 255n - 1n;\n',
    'larger base': 'const z = 12n ** 255n - 19n; const w = a.2n ** 255n - 19n;\n',
    'longer decimal': 'const z = 578960446186580977117854925043439539266349923328202820197287920039565648199490n;\n',
    comment: '// P = 2n ** 255n - 19n\nexport const x = 1;\n',
  };
  for (const [name, text] of Object.entries(clean)) assert.deepEqual(scanText('packages/a/src/curve.ts', text).filter((x) => x.kind === 'ed25519-curve-math'), [], name);
});

test('methods whose parameter list spans several lines (or holds a call) are definitions', () => {
  const cases = {
    'multi-line parameters': 'export class V {\n  canonicalJson(\n    v: unknown,\n    opts: Opts,\n  ): string {\n    return "";\n  }\n}\n',
    'multi-line with modifiers': 'export class V {\n  public static async sha256Hex(\n    b: Uint8Array,\n  ): Promise<string> {\n    return "";\n  }\n}\n',
    'call in a default value': 'export class V {\n  encodeBase64url(b: Uint8Array, n = clamp(1, 2)): string {\n    return "";\n  }\n}\n',
    'allman brace': 'export class V {\n  didKeyEncode(\n    k: Uint8Array,\n  )\n  {\n    return "";\n  }\n}\n',
    'object method': 'export const o = {\n  stableStringify(\n    v: unknown,\n  ): string {\n    return "";\n  },\n};\n',
    'multi-line property arrow': 'export class V {\n  private readonly canonicalJson = (\n    v: unknown,\n  ): string => "";\n}\n',
    'property arrow with return type on the next line': 'export class V {\n  sha256Hex = async (b: Uint8Array)\n    : Promise<string> => "";\n}\n',
  };
  for (const [name, text] of Object.entries(cases)) assert.ok(scanText('packages/a/src/m.ts', text).some((x) => x.kind !== 'ed25519-curve-math'), `${name}: ${JSON.stringify(scanText('packages/a/src/m.ts', text))}`);
  assert.ok(kinds(scanText('packages/a/src/m.ts', cases['multi-line parameters'])).includes('canonical-json:canonicalJson'));
  assert.ok(kinds(scanText('packages/a/src/m.ts', cases['allman brace'])).includes('did-key-codec:didKeyEncode'));
});

test('an indented assignment is a definition only when the right side is a function: parenthesised expressions, calls and reassignments are not', () => {
  const clean = {
    'parenthesised expression': 'function f(a, b) {\n  sha256Total = (a + b) * 2;\n}\n',
    'parenthesised then call': 'function f(a) {\n  canonicalJson = (a || fallback)(1);\n}\n',
    'call on the right': 'function f(a) {\n  canonicalJson = wrap(a);\n}\n',
    reassignment: 'function f(a) {\n  base64urlCodec = other;\n}\n',
    'conditional on the right': 'function f(a) {\n  sha256Hex = (cond) ? a : b;\n}\n',
  };
  for (const [name, text] of Object.entries(clean)) assert.deepEqual(scanText('packages/a/src/p.ts', text), [], name);
  for (const text of [
    'class V {\n  canonicalJson = (v) => "";\n}\n',
    'class V {\n  canonicalJson = async (v): Promise<string> => "";\n}\n',
    'class V {\n  canonicalJson = <T,>(v: T) => "";\n}\n',
    'class V {\n  canonicalJson = v => "";\n}\n',
    'class V {\n  canonicalJson = function (v) { return ""; };\n}\n',
    'function f() {\n  canonicalJson = (v) => "";\n}\n',
  ]) assert.ok(kinds(scanText('packages/a/src/p.ts', text)).includes('canonical-json:canonicalJson'), text);
});

test('the other-algorithm skip needs the literal closed and the argument ended there: an expression that merely starts with HMAC is still a finding', () => {
  const finds = [
    "export async function f(k) { return crypto.subtle.verify('HMAC' + suffix, k, s, m); }\n",
    "export async function f(k) { return crypto.subtle.verify(`HMAC${suffix}`, k, s, m); }\n",
    "export async function f(k) { return crypto.subtle.verify('HMAC' || 'Ed25519', k, s, m); }\n",
    "export async function f(k) { return crypto.subtle.verify({ name: 'ECDSA' + x }, k, s, m); }\n",
    "export async function f(k) { return crypto.subtle.verify('HMACX', k, s, m); }\n",
    "export async function f(k) { return crypto.subtle.verify('RSA-PSSX', k, s, m); }\n",
  ];
  for (const text of finds) assert.ok(kinds(scanText('packages/a/src/h.ts', text)).includes('ed25519-webcrypto-verify:f'), text);
  const skips = [
    "export async function f(k) { return crypto.subtle.verify('HMAC', k, s, m); }\n",
    'export async function f(k) { return crypto.subtle.verify("hmac" , k, s, m); }\n',
    "export async function f(k) { return crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, k, s, m); }\n",
    "export async function f(k) { return crypto.subtle.verify({ name: 'RSA-PSS', saltLength: 32 }, k, s, m); }\n",
    "export async function f(k) { return crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5' }, k, s, m); }\n",
  ];
  for (const text of skips) assert.deepEqual(scanText('packages/a/src/h.ts', text), [], text);
  assert.ok(kinds(scanText('packages/a/src/h.ts', `const alg = 'ed25519';\n${skips[0]}`)).includes('ed25519-webcrypto-verify:f'), 'a file that mentions ed25519 never skips');
});

test('TypeScript non-null assertions and parenthesised or cast receivers do not hide crypto.subtle.verify', () => {
  const cases = {
    'non-null crypto and subtle': "export async function f(k) { return await crypto!.subtle!.verify('Ed25519', k, s, m); }\n",
    'non-null on a call result is not needed': "export async function f(k) { return await globalThis.crypto!.subtle.verify('Ed25519', k, s, m); }\n",
    'parenthesised receiver': "export async function f(k) { return await (crypto.subtle).verify('Ed25519', k, s, m); }\n",
    'parenthesised with as any': "export async function f(k) { return await (crypto as any).subtle.verify('Ed25519', k, s, m); }\n",
    'cast of subtle': "export async function f(k) { return await (globalThis.crypto.subtle as SubtleCrypto).verify('Ed25519', k, s, m); }\n",
    'satisfies': "export async function f(k) { return await (crypto.subtle satisfies SubtleCrypto).verify('Ed25519', k, s, m); }\n",
    'alias with non-null': "export async function f(k) { const s = crypto!.subtle!; return s.verify('Ed25519', k, sig, m); }\n",
    'non-null alias use': "export async function f(k) { const s = crypto.subtle; return s!.verify('Ed25519', k, sig, m); }\n",
    'optional and non-null': "export async function f(k) { return await crypto?.subtle!?.verify('Ed25519', k, s, m); }\n",
  };
  for (const [name, text] of Object.entries(cases)) assert.ok(kinds(scanText('packages/a/src/n.ts', text)).includes('ed25519-webcrypto-verify:f'), `${name}: ${JSON.stringify(scanText('packages/a/src/n.ts', text))}`);
  assert.deepEqual(scanText('packages/a/src/n.ts', 'export function f(a, b) { return a != b && (a !== b) && !(a) && a!.x; }\n'), [], 'negation and inequality are untouched');
});

test('a member field or class property that holds crypto.subtle is an alias (this.field.verify, private x = crypto.subtle)', () => {
  const cases = {
    'class property initialiser': "class A {\n  private readonly engine = crypto.subtle;\n  async chk(k, s, m) { return this.engine.verify('Ed25519', k, s, m); }\n}\n",
    'constructor assignment': "class A {\n  constructor() { this.engine = crypto.subtle; }\n  async chk(k, s, m) { return this.engine.verify('Ed25519', k, s, m); }\n}\n",
    'typed property': "class A {\n  engine: SubtleCrypto = globalThis.crypto.subtle;\n  async chk(k, s, m) { return this.engine.verify('Ed25519', k, s, m); }\n}\n",
    'field typed SubtleCrypto': "class A {\n  constructor(private readonly engine: SubtleCrypto) {}\n  async chk(k, s, m) { return this.engine.verify('Ed25519', k, s, m); }\n}\n",
  };
  for (const [name, text] of Object.entries(cases)) {
    const f = scanText('packages/a/src/field.ts', text);
    assert.ok(f.some((x) => x.kind === 'ed25519-webcrypto-verify'), `${name}: ${JSON.stringify(f)}`);
  }
  assert.deepEqual(scanText('packages/a/src/field.ts', "class A {\n  engine = makeEngine();\n  async chk(k, s, m) { return this.engine.verify('Ed25519', k, s, m); }\n}\n"), [], 'a field that does not hold crypto.subtle');
});

test('node:crypto verify is a finding (null algorithm = Ed25519); RSA/ECDSA digest calls and createVerify are not', () => {
  const finds = {
    'named import': "import { verify } from 'node:crypto';\nexport function chk(k, s, m) { return verify(null, m, k, s); }\n",
    'named import with alias': "import { verify as check } from 'node:crypto';\nexport function chk(k, s, m) { return check(null, m, k, s); }\n",
    'default import': "import crypto from 'node:crypto';\nexport function chk(k, s, m) { return crypto.verify(null, m, k, s); }\n",
    'namespace import without the node: prefix': "import * as nc from 'crypto';\nexport function chk(k, s, m) { return nc.verify(undefined, m, k, s); }\n",
    require: "const crypto = require('node:crypto');\nexport function chk(k, s, m) { return crypto.verify(null, m, k, s); }\n",
    'destructured require': "const { verify } = require('crypto');\nexport function chk(k, s, m) { return verify(null, m, k, s); }\n",
    'alias of the module': "import crypto from 'node:crypto';\nconst c = crypto;\nexport function chk(k, s, m) { return c.verify(null, m, k, s); }\n",
    'digest literal but the file is about Ed25519': "import crypto from 'node:crypto';\nconst alg = 'Ed25519';\nexport function chk(k, s, m) { return crypto.verify('sha256', m, k, s); }\n",
  };
  for (const [name, text] of Object.entries(finds)) assert.ok(kinds(scanText('packages/a/src/nc.ts', text)).includes('ed25519-node-crypto-verify:chk'), `${name}: ${JSON.stringify(scanText('packages/a/src/nc.ts', text))}`);
  const clean = {
    'rsa digest': "import crypto from 'node:crypto';\nexport function chk(k, s, m) { return crypto.verify('sha256', m, k, s); }\n",
    'rsa digest named': "import { verify, createHash } from 'node:crypto';\nexport function chk(k, s, m) { return verify('sha256', m, k, s); }\n",
    createVerify: "import { createVerify } from 'node:crypto';\nexport function chk(k, s) { return createVerify('sha256').verify(k, s); }\n",
    'hash only': "import { createHash, randomBytes } from 'node:crypto';\nexport function h(b) { return createHash('sha256').update(b).digest(); }\n",
    'unrelated verify on a different object': "import crypto from 'node:crypto';\nexport function chk(s) { return s.verify(null); }\nexport const r = crypto.randomBytes(4);\n",
    'verify only mentioned in the import list text': "import { verifyThing } from 'node:crypto';\nexport const x = verifyThing;\n",
    'comment': "// import { verify } from 'node:crypto';\nexport const x = 1;\n",
  };
  for (const [name, text] of Object.entries(clean)) assert.deepEqual(scanText('packages/a/src/nc.ts', text).filter((x) => x.kind === 'ed25519-node-crypto-verify'), [], name);
});

test('known limits stay documented: what the scan does not see is listed in the file header, not claimed away', () => {
  const header = readFileSync(join(REPO, 'tools/contracts/dup-protocol.mjs'), 'utf8').split('\nimport ', 1)[0];
  for (const phrase of ['Known limits', 'regex literals', 'name-based kind', 'callback or promise parameter', 'two levels of parentheses', 'BOTH readings', 'ORACLE_HEADER', 'ed25519-curve-math', 'ed25519-node-crypto-verify']) {
    assert.ok(header.includes(phrase), `header must mention: ${phrase}`);
  }
  assert.ok(!/never blanks code/.test(header), 'the false claim "misjudging never blanks code" must not come back');
  // Not detected, on purpose and documented: a name-based verifier and a promise-callback alias.
  assert.deepEqual(scanText('packages/a/src/limit.ts', 'export function ed25519VerifyFast(a, b, c) { return a === b; }\n'), []);
  assert.deepEqual(scanText('packages/a/src/limit.ts', "export function f(p) { return p.then((s) => s.verify('Ed25519', k, sig, m)); }\n"), []);
});

test('the new detectors scale linearly on hostile inputs (CPU-time 4x ratio, E-R2-7)', () => {
  const factories = {
    'nested parens in method heads': (n) => `class A {\n${'  m((((((((((\n'.repeat(n)}`,
    'unterminated parameter lists': (n) => `class A {\n${'  canonicalJson('.repeat(n)}`,
    'property arrows': (n) => `${'  x = ('.repeat(n)}`,
    'chained access': (n) => `${'(a.a.a.a.a.a.a.a.a.'.repeat(n)}`,
    'parenthesised casts': (n) => `${'(a as b as c '.repeat(n)}`,
    'non-null runs': (n) => `${'a!'.repeat(n * 4)}`,
    'prime prefixes': (n) => `${'2n ** 255n - 1'.repeat(n)}`,
    'digit runs': (n) => `${'5789604461865809771178549250434395392663499233282028201972879200395656481994'.repeat(Math.max(1, Math.floor(n / 4)))}`,
    'hex runs': (n) => `0x7f${'f'.repeat(n * 4)}`,
    'node crypto imports': (n) => `${"import { a, b } from 'node:crypto';\n".repeat(Math.max(1, Math.floor(n / 2)))}`,
    'unterminated node crypto import': (n) => `import ${'a, '.repeat(n * 2)}`,
    'bare import keywords': (n) => `${'import '.repeat(n * 2)}`,
    'bare require braces': (n) => `${'const { '.repeat(n * 2)}`,
    'alias assignments without a terminator': (n) => `${'  x = a '.repeat(n * 2)}`,
    'type imports': (n) => `${'import type '.repeat(n)}`,
    'ambiguous slashes': (n) => `${') / ] / } / '.repeat(n)}`,
    'regex brackets': (n) => `${') /[['.repeat(n * 2)}`,
    'E-R2-1 import whitespace run': (n) => `import${' '.repeat(n * 2)}`,
    'E-R2-2 alias colon chain': (n) => `${'a:'.repeat(n)}`,
    'E-R2-2 prime whitespace run': (n) => `const P = 2n ** 255n${' '.repeat(n * 2)}`,
  };
  const minCpuMs = (text) => {
    let best = Infinity;
    for (let r = 0; r < 3; r += 1) {
      const u0 = process.cpuUsage();
      scanText('packages/a/src/hostile.ts', text);
      const du = process.cpuUsage(u0);
      const ms = (du.user + du.system) / 1000;
      if (ms < best) best = ms;
    }
    return best;
  };
  const N = 1500;
  for (const [name, make] of Object.entries(factories)) {
    const t0 = performance.now();
    const c1 = minCpuMs(make(N));
    const c4 = minCpuMs(make(N * 4));
    const wall = performance.now() - t0;
    assert.ok(wall < 30_000, `${name}: absolute backstop exceeded (${wall.toFixed(0)} ms >= 30000 ms)`);
    assert.ok(c4 <= 8 * c1 + 50, `${name}: superlinear CPU scaling (n=${N}: ${c1.toFixed(2)} ms, 4n=${N * 4}: ${c4.toFixed(2)} ms, limit ${(8 * c1 + 50).toFixed(2)} ms)`);
  }
});

test('W8 R2 E2-1: non-call metadata/comparison reads of subtle.verify are not flagged, while calls and detached refs stay flagged', () => {
  const clean = [
    ['typeof', 'export function f(s: SubtleCrypto) { return typeof s.verify === "function"; }\n'],
    ['equality rhs', 'export function f(s: SubtleCrypto, known: { verify: unknown }) { return known.verify === s.verify; }\n'],
    ['equality lhs', 'export function f(s: SubtleCrypto, known: { verify: unknown }) { return s.verify !== known.verify; }\n'],
    ['property name', 'export function f(s: SubtleCrypto) { return s.verify.name; }\n'],
    ['property length', 'export function f(s: SubtleCrypto) { return s.verify.length; }\n'],
  ];
  for (const [label, src] of clean) {
    const hits = scanText('packages/a/src/clean.ts', src).filter((h) => h.kind === 'ed25519-webcrypto-verify');
    assert.deepEqual(hits, [], `${label}: expected no finding, got ${JSON.stringify(hits)}`);
  }
  const flagged = [
    ['direct call', "export async function f(s: SubtleCrypto, k, sig, m) { return s.verify('Ed25519', k, sig, m); }\n"],
    ['bound detach', 'export async function f(s: SubtleCrypto, k, sig, m) { const v = s.verify.bind(s); return v("Ed25519", k, sig, m); }\n'],
    ['alias assign', 'export function f(s: SubtleCrypto) { const v = s.verify; return v; }\n'],
    ['Reflect.apply', 'export async function f(s: SubtleCrypto, args: unknown[]) { const v = s.verify; return Reflect.apply(v, s, args); }\n'],
  ];
  for (const [label, src] of flagged) {
    const hits = scanText('packages/a/src/real.ts', src).filter((h) => h.kind === 'ed25519-webcrypto-verify');
    assert.ok(hits.length > 0, `${label}: expected finding`);
  }
});

test('W8 R2 E-R2-3 / E2-2: CR, U+2028, and U+2029 terminate // line comments so live code is never blanked', () => {
  for (const [label, sep] of [['CR', '\r'], ['LS', '\u2028'], ['PS', '\u2029']]) {
    const src = `// comment${sep}export async function f(k, s, m) { return crypto.subtle.verify('Ed25519', k, s, m); }\n`;
    const hits = scanText('packages/a/src/lt.ts', src);
    assert.ok(hits.some((h) => h.kind === 'ed25519-webcrypto-verify'), `${label}: expected finding, got ${JSON.stringify(hits)}`);
  }
});

test('W8 R2 E-R2-4 / TQ-6: destructured namespace and inline require/import verify calls are detected', () => {
  const cases = [
    ['noble ns destructure', "import * as ed from '@noble/ed25519';\nexport function f() { const { verify } = ed; return verify; }\n", 'ed25519-library-verify'],
    ['noble ns destructure rename', "import * as ed from '@noble/ed25519';\nexport function f() { const { verify: v } = ed; return v; }\n", 'ed25519-library-verify'],
    ['curves ns destructure', "import { ed25519 } from '@noble/curves/ed25519';\nexport function f() { const { verify } = ed25519; return verify; }\n", 'ed25519-library-verify'],
    ['inline require noble', "export function f(s, m, p) { return require('@noble/ed25519').verify(s, m, p); }\n", 'ed25519-library-verify'],
    ['inline dynamic import noble', "export async function f(s, m, p) { return (await import('@noble/ed25519')).verify(s, m, p); }\n", 'ed25519-library-verify'],
    ['node:crypto ns destructure', "import * as c from 'node:crypto';\nexport function f(d, k, s) { const { verify } = c; return verify(null, d, k, s); }\n", 'ed25519-node-crypto-verify'],
    ['inline require node:crypto', "export function f(d, k, s) { return require('node:crypto').verify(null, d, k, s); }\n", 'ed25519-node-crypto-verify'],
    ['inline dynamic import node:crypto', "export async function f(d, k, s) { return (await import('node:crypto')).verify(null, d, k, s); }\n", 'ed25519-node-crypto-verify'],
  ];
  for (const [label, src, kind] of cases) {
    const hits = scanText('packages/a/src/evasion.ts', src);
    assert.ok(hits.some((h) => h.kind === kind), `${label}: expected ${kind}, got ${JSON.stringify(hits)}`);
  }
});

test('W8 R2 E-R2-5 / TQ-5: uppercase and 0X hex Curve25519 field prime literals are detected', () => {
  const lower = `7f${'f'.repeat(60)}ed`;
  const upper = lower.toUpperCase();
  for (const lit of [`0x${lower}`, `0x${upper}`, `0X${lower}`, `0X${upper}`, `0x${upper}n`, `0X${lower}n`]) {
    const hits = scanText('packages/a/src/prime.ts', `export const P = ${lit};\n`);
    assert.ok(hits.some((h) => h.kind === 'ed25519-curve-math'), `${lit}: expected ed25519-curve-math`);
  }
});

test('W8 R2 E-R2-9 / E2-4: default/instanceof/extends regex literals never hide following code', () => {
  for (const src of [
    "export default /\\/\\//;\nexport const g = (k, s, m) => crypto.subtle.verify('Ed25519', k, s, m);\n",
    "export function f(x, y, k, s, m) { const b = x instanceof /\\/\\//; return crypto.subtle.verify('Ed25519', k, s, m); }\n",
  ]) {
    const hits = scanText('packages/a/src/kw.ts', src);
    assert.ok(hits.some((h) => h.kind === 'ed25519-webcrypto-verify'), `${src}: expected finding`);
  }
});

test('W8 R2 E-R2-10: numeric separators do not shift enclosing symbol attribution', () => {
  const src = `function a() {}\nconst x = 1${'_000'.repeat(15)};\nfunction victim() { return 2n ** 255n - 19n; }\n`;
  const hits = scanText('packages/a/src/sep.ts', src).filter((h) => h.kind === 'ed25519-curve-math');
  assert.deepEqual(hits.map((h) => h.symbol), ['victim']);
});
