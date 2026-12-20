// Integration test verifying the Rust SDK ProtocolPort adapter plugs directly into the PWA port seam
// (`apps/pwa/src/protocol-port-wire.ts`) without activating live cutover on `apps/pwa/src/protocol.ts`
// (OD-02 preserved; live PWA stays on alpha-hex-cid).
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createAppProtocol, EnvelopeVerifyError } from '../../apps/pwa/src/protocol-port-wire.ts';
import { createRustSdkPort, type RustSdkWasmBindings } from '../../packages/protocol-port/src/index.ts';
import type { ConformanceCorpus } from '../../packages/protocol-port/src/testing.ts';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const FIXTURES_DIR = resolve(REPO_ROOT, 'tests/fixtures/federation');
const WASM_JS_WRAPPER_URL = pathToFileURL(resolve(REPO_ROOT, 'sdk/rust/wasm/js/index.mjs')).href;

function resolveWasmPkgDir(): string | null {
  const fromEnv = process.env['WASM_PKG_DIR'];
  if (typeof fromEnv !== 'string' || fromEnv.trim().length === 0) {
    return null;
  }
  const entry = resolve(fromEnv, 'classrupted_wasm.js');
  if (!existsSync(entry)) {
    throw new Error(`WASM_PKG_DIR is set to "${fromEnv}" but "${entry}" does not exist`);
  }
  return fromEnv;
}

const WASM_PKG_DIR = resolveWasmPkgDir();

async function loadWasmSdk(pkgDir: string): Promise<RustSdkWasmBindings> {
  const mod = (await import(WASM_JS_WRAPPER_URL)) as {
    loadNodeWasm(dir: string): Promise<RustSdkWasmBindings>;
  };
  return mod.loadNodeWasm(pkgDir);
}

function loadGolden(): ConformanceCorpus['envelopeGolden'] {
  return JSON.parse(readFileSync(resolve(FIXTURES_DIR, 'envelope-golden.json'), 'utf8')) as ConformanceCorpus['envelopeGolden'];
}

describe.runIf(WASM_PKG_DIR !== null)('PWA protocol-port seam with live Rust WASM SDK adapter', () => {
  it('plugs directly into createAppProtocol({ adapter: rustSdkPort, wire: "protocol-b64url-cid" })', async () => {
    const wasmSdk = await loadWasmSdk(WASM_PKG_DIR as string);
    const rustPort = createRustSdkPort(wasmSdk);
    const app = createAppProtocol({ adapter: rustPort, wire: 'protocol-b64url-cid' });
    expect(app.wire).toBe('protocol-b64url-cid');

    const golden = loadGolden();
    const root = golden.federationEnvelopes.rootSigned;
    const device = golden.federationEnvelopes.deviceSigned;
    const relay = golden.federationEnvelopes.relaySigned;
    const now = Date.parse(root.createdAt);

    const vRoot = await app.verifyEnvelope(structuredClone(root), { now });
    expect(vRoot.cid).toBe(root.cid);
    expect(vRoot.author).toBe(root.author);

    const vRelay = await app.verifyEnvelope(structuredClone(relay), { now });
    expect(vRelay.cid).toBe(relay.cid);
    expect(vRelay.author).toBe(relay.author);

    // Delegated deviceSigned has signerKey !== author -> PWA port verifier rejects unauthenticated author claim.
    await expect(app.verifyEnvelope(structuredClone(device), { now })).rejects.toBeInstanceOf(EnvelopeVerifyError);

    const tampered = { ...structuredClone(root), sig: 'A'.repeat(86) };
    await expect(app.verifyEnvelope(tampered, { now })).rejects.toBeInstanceOf(EnvelopeVerifyError);
  });
});
