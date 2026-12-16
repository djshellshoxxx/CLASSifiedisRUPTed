# ADR: how the ClassRupted protocol SDK binds into the app

- **Status:** PROPOSED
- **Date:** 2026-12-16
- **Scope:** `apps/pwa` (browser), `packages/protocol-port` (seam), the CLI/Node test runner (`--target nodejs`).
- **Related:** ADR-0016 (local-first hybrid), CTR-FED-001, INTERFACE_REQUESTS.md (IR-001..IR-009), TEMP_ADAPTERS.md.

## Verification status of this document

- **IMPLEMENTED** (checked in this repo on 2026-12-16): the port shape, the legacy adapter, the CSP, the consumers, the absence of any SDK or WASM build.
- **C7** = Context7 facts. These were supplied in the task brief as results fetched 2026-12-16 from `/wasm-bindgen/wasm-pack`, `/websites/rustwasm_github_io_wasm-bindgen` and `/madonoharu/tsify`. **Worker D did not re-run those queries.** Re-check before relying on exact wording.
- **UNVERIFIED**: performance numbers, WASM bundle size, Safari/WebKit behaviour, reproducible-build pinning, CSP requirements per engine. Nothing in this ADR asserts them as fact.

## Context

- No SDK exists (IMPLEMENTED: no Rust/Cargo in the repo; compliance matrix `sdk.status = not-available-in-repo-or-accessible-remotes`). The protocol is TypeScript today: `packages/federation` (envelope and protocol signatures) and `packages/security` (JCS, Ed25519, did:key).
- The app is a browser PWA (`apps/pwa`) that must run offline (ADR-0016). The relay side is optional.
- 12 known divergences (compliance DIV-01..12, IMPLEMENTED) mean there is no single verifier today.
- `packages/protocol-port` (WIP in HEAD, uncommitted edits, IMPLEMENTED) defines `ProtocolPort`: async methods, `PortResult` values, and a `legacy-ts` adapter marked `notSdkCompliance = true`. Conformance and differential harnesses exist there.

## Options compared

Rows are criteria. Cells say what is known. "N/A" means the option does not apply to the browser target.

| Criterion | Native Rust (no binding) | WebAssembly via wasm-bindgen / wasm-pack | Generated TS bindings (tsify) | C FFI | Native platform bindings (JNI, Swift, etc.) |
|---|---|---|---|---|---|
| Performance | UNVERIFIED (fastest on native; no browser path) | UNVERIFIED numbers. Crypto and JCS are plausible hot paths: measure, do not assume | Not a transport: types only, no runtime cost by itself | N/A in browser | UNVERIFIED |
| Portability | Server/CLI only | Browser, Node, Deno via wasm-pack targets (C7) | Depends on the transport it wraps | Native only | Mobile/desktop only |
| Browser compatibility | **N/A** | Needs WebAssembly instantiation allowed by the page CSP (IR-009). Engine behaviour: UNVERIFIED | Same as WASM | **N/A** | **N/A** |
| Memory management | N/A | Exported structs are JS classes needing manual `free()`; after free the pointer is nulled and later use panics (C7). Mitigation: pass only plain values and `Uint8Array` across the boundary | Inherits WASM | Manual; error-prone | Platform-managed |
| Error propagation | Rust `Result` | A `Result<T,E>` return throws a JS exception on `Err`; an async fn rejects its promise on `Err` (C7). Panics/traps are not recoverable values | `#[tsify(into_wasm_abi, from_wasm_abi)]` is **deprecated**: panics and `throw_str` leak memory on failure (C7). Recommended: `Ts<T>` wrapper with `to_rust()` / `into_ts()` inside `Result`, so errors stay recoverable (C7) | Error codes by hand | Platform exceptions |
| Packaging | Crate | wasm-pack targets: `bundler` (default, ESM, `sideEffects: false`), `nodejs` (CommonJS `require`), `web` (native ESM; caller calls `await init()`), `no-modules`, `deno` (C7) | Emits TS declarations appended to `.d.ts` (C7) | Header + lib | Per platform |
| Reproducible builds | Cargo lockfile, toolchain pin needed | Toolchain + wasm-bindgen version must match; pinning details UNVERIFIED | Same as WASM | Toolchain pin | Toolchain per platform |
| Debugging | Native debuggers | Source maps and panic messages: UNVERIFIED for this toolchain | Types help; runtime errors still cross the boundary | Hard | Platform tools |
| Security | Strongest isolation of the verifier | Same memory-safe core; sandboxed in browser; CSP impact (IR-009) | Same as WASM | Native attack surface | Native attack surface |
| Maintenance | Second language and build in the repo (none today) | Second language, plus `wasm-pack` and `wasm-bindgen` versions to track | Adds a codegen step to track | Manual ABI | Most work |

Read-across: tsify does not replace a transport. It only generates TypeScript types. Native Rust alone cannot serve the PWA. C FFI and native platform bindings are not on the browser path.

## Decision (PROPOSED)

Use **WebAssembly behind `ProtocolPort`**:

- Build with `wasm-pack --target web` for the PWA, and `--target nodejs` for the CLI and Node tests (the CLI can also use the legacy adapter until stage 4).
- The SDK lives behind a `wasm-ts` adapter that implements `ProtocolPort`. App code never imports WASM directly.
- Types come from tsify through the `Ts<T>` wrapper pattern (C7), so every boundary call is `Result`-shaped and recoverable. Do not use the deprecated direct `into_wasm_abi` / `from_wasm_abi` form.
- Only plain values and `Uint8Array` cross the boundary. No exported struct handles for ordinary calls (avoids manual `free()`, C7).

Consequences:
- The port seam (`packages/protocol-port`) is the substitution boundary. Swapping the SDK changes one adapter, not the app.
- Differential proof is required before cutover: `diffPorts(legacy-ts, wasm-ts, corpus)` must report zero differences over the full corpus (IR-006).
- The PWA CSP needs `'wasm-unsafe-eval'` only when the adapter ships (IR-009).

## Migration stages

Each stage has an exit condition. Rollback is a port-level switch back to `legacy-ts`.

1. **Port and harnesses.** `ProtocolPort`, `legacy-ts`, `runConformance`, `diffPorts`, mutants (IMPLEMENTED in tree, worker B). Exit: `legacy-ts` passes conformance; `PORT_MUTANTS` are detected by the suite. Rollback: none needed (no behaviour change).
2. **Decide and export the corpus.** Decide IR-001..IR-005 (owner). Export a versioned corpus with a manifest (IR-006). Exit: decisions recorded here and in the matching ADR; corpus checked by a gate. Rollback: revert the decision record.
3. **Rust core.** A Rust implementation passes the same corpus with `cargo test`, outside the app build. Requires a repo or crate decision (owner). Exit: 100% corpus parity natively. Rollback: remove the crate; no app change. (No Rust exists today.)
4. **WASM adapter.** `wasm-pack` builds; `wasm-ts` implements `ProtocolPort`; `runConformance(wasm-ts)` passes; `diffPorts(legacy-ts, wasm-ts)` reports zero differences. Exit: both pass in CI for the nodejs target first, then web. Rollback: do not register the adapter.
5. **Browser packaging and CSP.** IR-009 change in `apps/pwa/index.html` and `tools/pages/package.mjs`, plus the packaging test. Measure bundle size (UNVERIFIED target). The repo does have a money bundle budget gate: `packages/commerce/test/check_money_bundle.mjs` (IMPLEMENTED, imports `measureMoneyBundle` and `MONEY_GZIP_BUDGET_BYTES` from `packages/commerce/test/money_bundle.mjs`), run in CI by `.github/workflows/alpha-checks.yml:56`. Its scope is the money bundle only; whether it could gate a WASM adapter was not read (UNVERIFIED). Exit: the packaged PWA loads the WASM adapter in each supported browser (UNVERIFIED matrix). Rollback: remove the adapter and the CSP token.
6. **Shadow mode behind a flag.** The app keeps `legacy-ts` authoritative. It also runs `wasm-ts` on verify and logs only counts and codes on mismatch, never payloads or keys. Exit: zero mismatches across one release window. Rollback: disable the flag.
7. **Cutover and removal.** Default switches to `wasm-ts`. `legacy-ts` stays for one release as the rollback. Then remove the temporary adapters and paths listed in TEMP_ADAPTERS.md. Exit: no code path in `packages/federation/src/envelope.ts` or the duplicate canonicalizers is reachable from the app. Rollback: flip the default back to `legacy-ts` until the removal release.

## Open questions

- Who owns the Rust crate (stage 3): this repo, or a separate repo? (Owner decision.)
- Is `wasm-ts` required on the CLI, or is `legacy-ts` enough for the CLI until stage 7? (Owner decision.)
- Minimum browser matrix for WASM (UNVERIFIED; no matrix found in this pass).
- Whether stage 6 shadow logs may record error codes (metadata only, no content) under the privacy contract (CTR-PRV-001). Decision needed.

## Alternatives rejected

- **Hand-port the verifier to a second TS implementation.** Adds another divergence (the problem DIV-01..12 already shows).
- **Direct `wasm-bindgen` exports with no port.** The app would depend on WASM types and error model directly, and the legacy path could not be shadowed.
- **C FFI or native bindings.** Not reachable from the browser (N/A).
