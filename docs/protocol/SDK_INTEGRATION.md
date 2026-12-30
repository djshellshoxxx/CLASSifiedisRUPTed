# ADR: how the ClassRupted protocol SDK binds into the app

- **Status:** ACCEPTED (Stages 1–4 on `main` / in progress; Stage 5+ cutover gated on `OD-02`)
- **Date:** 2026-12-28 (reconciled on `feat/sdk-protocol-consolidation-20261228` atop `origin/main` `181dc0a9`; prior reconciliation 2026-12-20; original draft 2026-12-16)
- **Scope:** `apps/pwa` (browser), `packages/protocol-port` (seam), the CLI/Node test runner (`--target nodejs`).
- **Related:** ADR-0016 (local-first hybrid), CTR-FED-001, ENGINEERING_STATE.md, INTERFACE_REQUESTS.md (IR-001..IR-019), TEMP_ADAPTERS.md, `sdk/rust/wasm/README.md`, `docs/development/cycles/20261219-rust-sdk-protocol-port/README.md`.

## Verification status of this document

- **IMPLEMENTED** (checked 2026-12-28):
  - `sdk/rust/` (11 workspace crates + standalone `fuzz` + standalone `sdk/rust/wasm` `classrupted-wasm`) is in-repo.
  - `classrupted-wasm` (`wasm-bindgen 0.2.130`, `wasm32-unknown-unknown`) exposes **37 plain-JSON `Result` functions** (`sdk/rust/wasm/js/index.mjs`) with zero exported struct handles (zero `.free()`), zero throws/panics, **1,513,201 B raw / 361,809 B gzip-9**, verified by 14/14 native Rust tests, 15/15 Node 22 tests, and **11,599 passed / 0 fail** `cr-conformance` live WASM cases across 13 suites / 17 runs (CC-2 incl. `did-key-strict`, CC-3, CC-4, CC-5, CC-6a, CC-6b, and `chain-order`).
  - `packages/protocol-port` (`ProtocolPort`, `legacy-ts`, `createRustSdkPort`, conformance, differential, 50 mutants) is merged and passes live WASM differential proof (`diffPorts`: 0 diffs) while `legacy-ts` remains the app default and `apps/pwa/src/protocol.ts` remains on `alpha-hex-cid` (`alpha_backup/v1` preserved).
  - `protocol/test-vectors/manifest.json` carries **17 files, 24,449 cases** (plus **222 audit evidence vector cases** in `sdk/rust/crates/classrupted-audit/tests/vectors/audit-evidence-v1.json`; `check-vector-drift.sh --regen`: no drift; `check-ip-boundary.mjs`: 7/7 PASS).
- **C7 / Tooling disclosure:** Context7 MCP is unavailable in this environment (prior 2026-12-16 Context7 facts are retained as historical comparison context only); Matt Pocock / Engineering Suite skills are not present in the installed skill catalog. Note that the implemented `classrupted-wasm` crate uses `serde` / `serde_json` JSON-encoded `Result` strings plus `Uint8Array` slices rather than `tsify`, preserving the exact zero-`.free()` / no-throw contract.
- **Browser engines (added 2026-12-24):** the `wasm-browser` CI job (`.github/workflows/rust-sdk.yml`) runs the `--target web` build in headless Linux Chromium, Firefox and WebKit under the PWA CSP plus `'wasm-unsafe-eval'`.
- **UNVERIFIED**: shipping browsers on real devices, reproducible-build pinning, and production bundle size after Stage 5 PWA cutover.

## Context

- The Rust SDK (`sdk/rust/`, 11 workspace crates + `fuzz` + `wasm`) is merged on `main`, alongside the normative protocol specifications in `protocol/specifications/` (`CR-PROTO-0001` through `CR-PROTO-0008`). The TypeScript implementation (`packages/federation`, `packages/security`) remains the live application runtime until `OD-02` cutover.
- The app is a browser PWA (`apps/pwa`) that must run offline (ADR-0016). The relay side is optional.
- `packages/protocol-port` defines `ProtocolPort`: async methods, `PortResult` values, a `legacy-ts` adapter (`notSdkCompliance = true`), conformance and differential harnesses (`diffPorts`), and `createRustSdkPort` (WASM-backed adapter).
- `apps/pwa/src/protocol.ts` remains on `alpha-hex-cid` (`alpha_backup/v1` and alpha hex-CID signatures preserved) pending owner decision `OD-02`.

## Options compared

Rows are criteria. Cells say what is known. "N/A" means the option does not apply to the browser target.

| Criterion | Native Rust (no binding) | WebAssembly via wasm-bindgen / wasm-pack | Generated TS bindings (tsify / JSON Result) | C FFI | Native platform bindings (JNI, Swift, etc.) |
|---|---|---|---|---|---|
| Performance | Fastest on native; no browser path | Measured in Node 22 V8 (`classrupted-wasm` 1,513,201 B raw / 361,809 B gzip-9 with all 37 exports); browser engines run correctness tests only, speed not measured | Not a transport: types/serialization only | N/A in browser | UNVERIFIED |
| Portability | Server/CLI only | Browser, Node, Deno via `wasm-bindgen` targets (`--target nodejs`, `--target web`, `--target bundler`) | Depends on the transport it wraps | Native only | Mobile/desktop only |
| Browser compatibility | **N/A** | Needs `'wasm-unsafe-eval'` in page CSP (IR-009, gated on `OD-02`). Correctness run in Chromium, Firefox, WebKit engines in CI | Same as WASM | **N/A** | **N/A** |
| Memory management | N/A | Exported structs are JS classes needing manual `free()`; after free the pointer is nulled and later use panics (C7). Mitigation implemented in `classrupted-wasm`: pass only plain JSON strings, primitive numbers, and `Uint8Array` across the boundary (zero `.free()` handles). | Inherits WASM | Manual; error-prone | Platform-managed |
| Error propagation | Rust `Result` | `classrupted-wasm` catches all protocol errors into `{"ok":true,"value":...}` / `{"ok":false,"error":...}` JSON `Result` strings; zero panics/throws on untrusted input | `#[tsify(into_wasm_abi, from_wasm_abi)]` is deprecated (C7). `classrupted-wasm` chose explicit `serde_json` `Result` envelopes with typed JS wrappers (`sdk/rust/wasm/js/index.mjs`) | Error codes by hand | Platform exceptions |
| Packaging | Crate | `wasm-bindgen` targets: `bundler`, `nodejs`, `web`, `deno` | `.d.ts` / JS wrapper | Header + lib | Per platform |
| Reproducible builds | Cargo lockfile, toolchain pin needed | `Cargo.lock` + `wasm-bindgen = "=0.2.130"` pinned in `sdk/rust/wasm/Cargo.toml` | Same as WASM | Toolchain pin | Toolchain per platform |
| Debugging | Native debuggers | Native Rust tests (`14/14` in `sdk/rust/wasm/tests/api.rs`) + Node 22 tests (`15/15`) | Types help; runtime errors cross boundary as coded JSON | Hard | Platform tools |
| Security | Strongest isolation of the verifier | `#![forbid(unsafe_code)]` core + panic lints denied; sandboxed in browser; CSP impact (`IR-009`, `OD-02`) | Same as WASM | Native attack surface | Native attack surface |
| Maintenance | Rust workspace in `sdk/rust/` | `sdk/rust/wasm` standalone crate keeps `wasm-bindgen` out of native/`no_std` builds | Explicit wrapper in `sdk/rust/wasm/js/index.mjs` | Manual ABI | Most work |

Read-across: native Rust alone cannot serve the PWA. C FFI and native platform bindings are not on the browser path.

## Decision

Use **WebAssembly behind `ProtocolPort`** (`classrupted-wasm` + `createRustSdkPort`):

- `sdk/rust/wasm` (`classrupted-wasm`) builds with `wasm-bindgen --target nodejs` for CLI/Node tests and `--target web` for the browser PWA.
- The SDK lives behind `createRustSdkPort` implementing `ProtocolPort`. App code never imports WASM directly.
- Only plain JSON values, primitive numbers, and `Uint8Array` cross the boundary (zero exported struct handles requiring manual `.free()`). Every protocol failure returns a coded `Result` value (no throws/panics).
- Until `OD-34` is ratified for `classrupted-core`, `classrupted-wasm` keeps `rejectReservedProto` opt-in (`default: false`), and `createRustSdkPort` passes `rejectReservedProto: true` so `ProtocolPort` / `legacy-ts` parity holds while preserving the 9 documented `proto-top-level-*` divergences in `protocol/test-vectors/federation/envelope-differential.json`.

Consequences:
- The port seam (`packages/protocol-port`) is the substitution boundary. `legacy-ts` remains the default app adapter until `OD-02` cutover.
- Differential proof is required before cutover: `diffPorts(legacy-ts, rust-sdk-wasm, corpus)` must report zero unexplained differences over the full corpus (`IR-006`).
- The PWA CSP stays strict (`script-src 'self'`) on `main` and adds `'wasm-unsafe-eval'` only when `OD-02` ships (`docs/development/cycles/20261219-rust-sdk-protocol-port/OD-02-pwa-protocol-wire-cutover.patch`).

## Migration stages

Each stage has an exit condition. Rollback is a port-level switch back to `legacy-ts`.

1. **Port and harnesses — IMPLEMENTED on `main`.** `ProtocolPort`, `legacy-ts`, `runConformance`, `diffPorts`, and 50 mutants are merged and green.
2. **Corpus and manifest — IMPLEMENTED on `main`.** `protocol/test-vectors/manifest.json` (17 files, 24,449 cases, SHA-256 verified) plus `audit-evidence-v1.json` (222 cases) with deterministic generators and `check-vector-drift.sh --regen` + `check-ip-boundary.mjs`.
3. **Rust core — IMPLEMENTED on `main`.** `sdk/rust/` (11 workspace crates + standalone `fuzz`) passes native `x86_64`, `i686`, `s390x`, `wasm32-wasip1`, `no_std`, and `cr-conformance`.
4. **WASM adapter — IMPLEMENTED on `main`** (`classrupted-wasm` + `createRustSdkPort`). `sdk/rust/wasm` passes 14/14 native tests, 15/15 Node 22 tests, and 11,599 passed / 0 fail `cr-conformance` cases (13 suites / 17 runs). `createRustSdkPort` implements `ProtocolPort` in `packages/protocol-port` with `runConformance` and `diffPorts` verification (`legacy-ts` remains app default).
5. **Browser packaging and CSP — GATED on `OD-02`.** `docs/development/cycles/20261219-rust-sdk-protocol-port/OD-02-pwa-protocol-wire-cutover.patch` stages the `apps/pwa/src/protocol.ts` wire cutover (`protocol-b64url-cid`, keeping alpha hex-CID fallback read-only) and the `'wasm-unsafe-eval'` CSP update in `apps/pwa/index.html` and `tools/pages/package.mjs`. The existing money bundle budget gate (`packages/commerce/test/check_money_bundle.mjs`, run in `.github/workflows/alpha-checks.yml:56`) covers only the money bundle. Exit: packaged PWA loads the WASM adapter in each supported browser. Rollback: revert the cutover patch.
6. **Shadow mode behind a flag — PENDING `OD-02`.** Keep authoritative legacy verification while shadowing `verifyEnvelope` through `createRustSdkPort`, logging only mismatch counts and error codes (never payloads or keys). Exit: zero mismatches across one release window. Rollback: disable the flag.
7. **Cutover and removal — PENDING `OD-02`.** Default switches to `rust-sdk-wasm`. `legacy-ts` stays for one release as rollback, and `alpha_backup/v1` / alpha hex-CID records remain readable. Then retire temporary adapters listed in TEMP_ADAPTERS.md.

## Open questions

- Crate publication & licence (`OD-01`): `sdk/rust/` lives in-repo with `publish = false`; owner must pick licence, copyright holder, and crates.io release posture (`OD-01-license-and-publish.patch` staged).
- Alpha-to-canonical cutover (`OD-02`): when `apps/pwa` moves from `alpha-hex-cid` to `protocol-b64url-cid` (`OD-02-pwa-protocol-wire-cutover.patch` staged).
- Minimum browser versions for WASM (undecided; CI covers only the engine builds shipped with the pinned Playwright).
- Whether stage 6 shadow logs may record error codes (metadata only, no content) under the privacy contract (CTR-PRV-001).

## Alternatives rejected

- **Hand-port the verifier to a second TS implementation.** Adds another divergence (the problem DIV-01..12 already shows).
- **Direct `wasm-bindgen` exports with no port.** The app would depend on WASM types and error model directly, and the legacy path could not be shadowed.
- **C FFI or native bindings.** Not reachable from the browser (N/A).
