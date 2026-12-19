# WebAssembly (`classrupted-wasm`) Node.js conformance adapter

Drives the compiled `wasm32-unknown-unknown` binary of `sdk/rust/wasm` (`classrupted-wasm`, generated with `wasm-bindgen --target nodejs`) through `protocol/conformance/ADAPTER-PROTOCOL.md` (v1, JSON-Lines over stdio) so `cr-conformance` can verify the real compiled WebAssembly module directly in Node.js.

## Build and run

Keep all Cargo and `wasm-bindgen` build outputs outside the repository:

```sh
export CARGO_TARGET_DIR=$HOME/cr-target-wasm
(cd sdk/rust/wasm && cargo build --locked --target wasm32-unknown-unknown --release)
wasm-bindgen --target nodejs --out-dir "$CARGO_TARGET_DIR/wasm-pkg" \
  "$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/classrupted_wasm.wasm"

WASM_PKG_DIR="$CARGO_TARGET_DIR/wasm-pkg" \
  "$CARGO_TARGET_DIR/debug/cr-conformance" run --adapter \
  --class CC-2 --suite envelope-golden --suite envelope-differential --class CC-6b \
  -- node protocol/conformance/adapter-examples/wasm-node/adapter.mjs
```

## Covered operations

- **CC-2 (complete):** `ed25519.public_key`, `ed25519.sign`, `ed25519.verify_strict`, `did.encode`, `did.decode` (`rfc8032`, `ed25519-strict`, `did-key`).
- **Envelope verification:** `envelope.verify` (`envelope-golden`, `envelope-differential` under both `compat` and `portable`).
- **Codec & digests:** `json.parse_strict`, `base64url.encode`, `base64url.decode`, `request.content_digest`, `request.verify_digest`.
- **Matching:** `cycle.discover` (`mutiny-cycle-discovery` for typed cycle calls), `local.match` (`blindmatch-local-matcher`, CC-6b complete).
- Operations not exposed on the thin WASM facade (`jcs.number`, `base64.*`, `created_at.parse`, `envelope.sign` invalid-draft differential, `request.signature_base`, `request.verify_sequence`, `cycle.canonical_ring`, `cycle.cycle_key`) answer `ADAPTER_UNSUPPORTED`.
