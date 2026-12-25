# `classrupted-wasm` External Consumer Examples

## `relay-quickstart.mjs`

Signs a listing, sends it to a local `apps/relay` and prints the typed result. It imports the installed
package, so run it as the quickstart in [`../../README.md`](../../README.md) shows.

## `protocol-port-consumer.mjs`

Demonstrates an external JavaScript/Node.js consumer loading the compiled `classrupted-wasm` WebAssembly module via `loadNodeWasm`, wrapping it in `createRustSdkPort` from `@classrup/protocol-port`, signing and verifying a canonical envelope (including checking `PortVerifiedEnvelope.signerIsAuthor`), verifying exact-byte parity against `protocol/conformance/interop/rust-sdk-protocol-port-fixtures.json` and `createLegacyTsPort()`, and reporting `RUST_SDK_DECLARED_DIVERGENCES`.

### Prerequisites

Build `classrupted-wasm` outside the git repository so no `.wasm` or `pkg/` artifacts are created inside the working tree:

```bash
export CARGO_TARGET_DIR=/tmp/classrupted-wasm-target

(cd sdk/rust/wasm && cargo build --locked --target wasm32-unknown-unknown --release)
wasm-bindgen --target nodejs \
  --out-dir "$CARGO_TARGET_DIR/wasm-pkg" \
  "$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/classrupted_wasm.wasm"
```

### Run

```bash
WASM_PKG_DIR="$CARGO_TARGET_DIR/wasm-pkg" node sdk/rust/wasm/examples/protocol-port-consumer.mjs
```
