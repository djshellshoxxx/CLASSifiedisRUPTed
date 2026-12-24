# WebAssembly (`classrupted-wasm`) browser conformance adapter

Runs the compiled `wasm32-unknown-unknown` build of `sdk/rust/wasm` (`wasm-bindgen --target web`) inside Chromium,
Firefox or WebKit and answers `cr-conformance` cases there (`ADAPTER-PROTOCOL.md` v1). The page is served from
`127.0.0.1` with the PWA's Content-Security-Policy (`apps/pwa/index.html`) plus `'wasm-unsafe-eval'`; the app file
itself is not changed. Request handling is shared with the Node adapter (`../wasm-common/handle.mjs`), so the same
operations are covered and unsupported (see `../wasm-node/README.md`).

`browser.test.mjs` adds what the adapter protocol cannot express: the module does not instantiate under the CSP
without `'wasm-unsafe-eval'` (IR-009), and the 59 strict `did:key` vectors give the same verdicts in the browser.

## Build and run

From the repository root, after `corepack pnpm install --frozen-lockfile`, with build outputs outside the repository:

```sh
export CARGO_TARGET_DIR=$HOME/cr-target-wasm
(cd sdk/rust/wasm && cargo build --locked --target wasm32-unknown-unknown --release)
(cd sdk/rust && cargo build --locked -p classrupted-conformance)
wasm-bindgen --target web --out-dir "$CARGO_TARGET_DIR/wasm-web" \
  "$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/classrupted_wasm.wasm"

export WASM_WEB_DIR="$CARGO_TARGET_DIR/wasm-web"
export CR_BROWSER=chromium   # or firefox, webkit (`pnpm exec playwright install <name>` once)
node --test protocol/conformance/adapter-examples/wasm-browser/browser.test.mjs
"$CARGO_TARGET_DIR/debug/cr-conformance" run --strict-annotations --adapter \
  --class CC-2 --suite envelope-golden --suite envelope-differential --class CC-6b \
  -- node protocol/conformance/adapter-examples/wasm-browser/adapter.mjs
```

`CLASSRUP_CHROMIUM_EXECUTABLE` selects another Chromium binary, as in `playwright.config.ts`.
