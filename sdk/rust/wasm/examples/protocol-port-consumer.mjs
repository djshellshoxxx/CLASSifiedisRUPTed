#!/usr/bin/env node
/**
 * Standalone external consumer example:
 * Loads the compiled `classrupted-wasm` bindings (`wasm-bindgen --target nodejs`),
 * wraps them in `createRustSdkPort` from `@classrup/protocol-port`, verifies exact-byte
 * compatibility against `rust-sdk-protocol-port-fixtures.json` and `createLegacyTsPort()`,
 * demonstrates `signerIsAuthor` authentication checking, and prints declared OD divergences.
 *
 * Usage:
 *   WASM_PKG_DIR=/path/to/wasm-pkg node sdk/rust/wasm/examples/protocol-port-consumer.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadNodeWasm } from '../js/index.mjs';
import {
  RUST_SDK_ADAPTER_CONTRACT,
  RUST_SDK_DECLARED_DIVERGENCES,
  createLegacyTsPort,
  createRustSdkPort,
} from '../../../../packages/protocol-port/src/index.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '../../../..');

const pkgDir =
  process.env.WASM_PKG_DIR ||
  (process.env.CARGO_TARGET_DIR ? resolve(process.env.CARGO_TARGET_DIR, 'wasm-pkg') : '');
if (!pkgDir) {
  console.error(
    'Set WASM_PKG_DIR (or CARGO_TARGET_DIR) to the wasm-bindgen --target nodejs output directory.',
  );
  process.exit(2);
}

const toHex = (u8) => Buffer.from(u8).toString('hex');

const wasmSdk = await loadNodeWasm(pkgDir);
const rustPort = createRustSdkPort(wasmSdk);
const legacyPort = createLegacyTsPort();

const info = await rustPort.info();
assert.equal(info.implementation, RUST_SDK_ADAPTER_CONTRACT.id);
assert.equal(info.protocolVersion, 1);
assert.equal(typeof info.sdkVersion, 'string');
console.log(
  `[ok] loaded ${info.implementation} (protocolVersion=${info.protocolVersion}, sdkVersion=${info.sdkVersion})`,
);

// 1. Sign & verify a fresh envelope through ProtocolPort (author-signed vs delegated device-signed).
const seed = Uint8Array.from({ length: 32 }, (_, i) => i);
const derived = wasmSdk.ed25519PublicKey(seed);
assert.equal(derived.ok, true);

const draft = {
  v: 1,
  type: 'example.consumer.note/v1',
  author: derived.value.did,
  createdAt: '2026-11-04T10:00:00.000Z',
  seq: 1,
  prev: null,
  payload: { message: 'hello from external consumer', count: 1 },
  ext: { stream: 'pub' },
};

const signed = await rustPort.signEnvelope(draft, seed);
assert.equal(signed.ok, true);
const legacySigned = await legacyPort.signEnvelope(draft, seed);
assert.equal(legacySigned.ok, true);
assert.deepEqual(signed.value, legacySigned.value);

const wire = JSON.stringify(signed.value);
const verified = await rustPort.verifyEnvelope(wire);
assert.equal(verified.ok, true);
assert.equal(verified.value.cid, signed.value.cid);
assert.equal(verified.value.signerIsAuthor, true);
console.log(
  `[ok] signed & verified envelope cid=${verified.value.cid} signerIsAuthor=${verified.value.signerIsAuthor}`,
);

// 2. Verify exact-byte compatibility against shared fixtures & legacy-ts.
const fixturesPath = resolve(
  repoRoot,
  'protocol/conformance/interop/rust-sdk-protocol-port-fixtures.json',
);
const fixtures = JSON.parse(readFileSync(fixturesPath, 'utf8'));

for (const c of fixtures.jcs) {
  const val = JSON.parse(c.inputJson);
  const r = await rustPort.canonicalize(val);
  const l = await legacyPort.canonicalize(val);
  assert.equal(r.ok && l.ok, true, `jcs ${c.id}`);
  assert.equal(toHex(r.value), c.expectedUtf8Hex, `jcs rust hex ${c.id}`);
  assert.equal(toHex(l.value), c.expectedUtf8Hex, `jcs legacy hex ${c.id}`);
}

for (const c of fixtures.envelopes) {
  const envSeed = Uint8Array.from(c.seedBytes);
  const s = await rustPort.signEnvelope(c.draft, envSeed);
  assert.equal(s.ok, true, `sign ${c.id}`);
  assert.equal(s.value.cid, c.expectedCid, `cid ${c.id}`);
  assert.equal(s.value.sig, c.expectedSig, `sig ${c.id}`);
  const v = await rustPort.verifyEnvelope(c.expectedCanonical);
  assert.equal(v.ok, true, `verify ${c.id}`);
  assert.equal(v.value.signerIsAuthor, c.expectedSignerIsAuthor, `signerIsAuthor ${c.id}`);
}

for (const c of fixtures.rejections) {
  const r = await rustPort.verifyEnvelope(c.wire);
  const l = await legacyPort.verifyEnvelope(c.wire);
  assert.equal(r.ok, false, `reject rust ${c.id}`);
  assert.equal(l.ok, false, `reject legacy ${c.id}`);
  assert.equal(r.error.code, c.expectedPortError, `reject code rust ${c.id}`);
  assert.equal(l.error.code, c.expectedPortError, `reject code legacy ${c.id}`);
}

console.log(
  `[ok] verified ${fixtures.jcs.length} JCS, ${fixtures.envelopes.length} golden envelopes, and ${fixtures.rejections.length} rejection fixtures byte-for-byte against legacy-ts`,
);

// 3. Report declared open owner-decision divergences honestly.
console.log('[info] declared open owner-decision divergences:');
for (const div of RUST_SDK_DECLARED_DIVERGENCES) {
  const count = div.affectedVectors ? ` (${div.affectedVectors.length} vectors)` : '';
  console.log(`  - ${div.decisionId}: ${div.summary}${count}`);
}
