#!/usr/bin/env node
/**
 * ClassRupted conformance adapter (ADAPTER-PROTOCOL.md v1) backed by the compiled
 * WebAssembly (`wasm32-unknown-unknown` via `wasm-bindgen --target nodejs`) `classrupted-wasm`
 * binary.
 *
 * Proves that the compiled WebAssembly build passes the language-neutral `cr-conformance`
 * suites directly in Node.js (CC-1 partial, CC-2, CC-3 partial, CC-4, CC-6a, CC-6b).
 * Request handling is shared with the browser adapter (`../wasm-common/handle.mjs`).
 *
 * Environment:
 *   WASM_PKG_DIR — directory containing `wasm-bindgen --target nodejs` output (`classrupted_wasm.js`
 *                  and `classrupted_wasm_bg.wasm`). Required.
 */
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { loadNodeWasm } from '../../../../sdk/rust/wasm/js/index.mjs';
import { createLineHandler } from '../wasm-common/handle.mjs';

const rawPkgDir = process.env.WASM_PKG_DIR;
if (!rawPkgDir) {
  process.stderr.write(
    'WASM_PKG_DIR must be set to the directory containing wasm-bindgen --target nodejs output.\n',
  );
  process.exit(2);
}
const pkgDir = resolve(rawPkgDir);
const sdk = await loadNodeWasm(pkgDir);

const handleLine = createLineHandler(sdk, 'classrupted-rust-wasm-node');

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (line.trim()) process.stdout.write(handleLine(line) + '\n');
});
