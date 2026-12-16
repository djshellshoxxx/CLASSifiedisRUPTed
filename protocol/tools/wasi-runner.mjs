#!/usr/bin/env node
// Cargo test runner for the `wasm32-wasip1` target: executes a test binary under Node's built-in WASI.
// Purpose: EXECUTE (not just build) the portable crates' tests on a 32-bit-pointer, little-endian,
// non-x86 target. No dependencies; Node >= 22.
//
//   CARGO_TARGET_WASM32_WASIP1_RUNNER="node protocol/tools/wasi-runner.mjs" \
//     cargo test --target wasm32-wasip1 -p classrupted-codec
//
// Cargo invokes: node wasi-runner.mjs <test.wasm> [test args...]. The repository root is preopened at
// the same absolute path the tests were compiled with (CARGO_MANIFEST_DIR based vector loading).
import { readFile } from 'node:fs/promises';
import { WASI } from 'node:wasi';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [wasmPath, ...args] = process.argv.slice(2);
if (!wasmPath) {
  console.error('usage: wasi-runner.mjs <module.wasm> [args...]');
  process.exit(2);
}
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const wasi = new WASI({
  version: 'preview1',
  args: [wasmPath, ...args],
  env: { ...process.env },
  preopens: { [repoRoot]: repoRoot },
  returnOnExit: true,
});
const module = await WebAssembly.compile(await readFile(wasmPath));
const instance = await WebAssembly.instantiate(module, wasi.getImportObject());
process.exitCode = wasi.start(instance);
