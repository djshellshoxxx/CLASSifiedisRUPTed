# SDK & Protocol Engineering State

Authoritative persistent state for SDK/protocol sessions and cross-session coordination with the application engineering session (synced with GitHub issue #197). Keep this file compact; load subsystem details on demand via `node tools/inventory/locate.mjs`.

- **Snapshot Date:** 2026-12-28 UTC
- **Base `origin/main` SHA:** `181dc0a9`
- **Active SDK Consolidation Branch:** `feat/sdk-protocol-consolidation-20261228`

## 1. Fast Targeted Context Loading (P1)

Read only what your task touches:
- **Scoped agent instructions:** `sdk/rust/AGENTS.md`, `protocol/AGENTS.md`, `packages/protocol-port/AGENTS.md` (plus root `AGENTS.md`).
- **Live dependency & boundary graph:** `node tools/inventory/locate.mjs --graph` (reads Rust crate DAG, TS layer graph, `tools/boundary/rules.json`, and staged `OD-*` patches).
- **Inventory & targeted test planner:** `node tools/inventory/locate.mjs --summary`, `--changed`, `<subsystem|Fxx|PS-nnn|pkg|crate>`, `--check-links`.
- **Ownership boundaries:** `docs/development/OWNERSHIP.json` (`node tools/inventory/ownership.mjs who <path>`).

## 2. Live Verified Inventory

| Component | Current State | Verification Gate |
|---|---|---|
| Rust workspace (`sdk/rust/Cargo.toml`) | **11 crates**: `types`, `codec`, `crypto`, `core`, `matching`, `parser-api`, `sdk`, `audit`, `verify` (`cr-verify`), `conformance` (`cr-conformance`), `bench`. All `publish = false` (`OD-01`), `#![forbid(unsafe_code)]`, portable crates + `audit` are `#![no_std]` + `alloc`. | `cargo test --locked --workspace --all-features` (in `sdk/rust/`), `clippy -D warnings`, `RUSTDOCFLAGS="-D warnings" cargo doc`, `thumbv7em-none-eabi` + `wasm32-unknown-unknown` `no_std` builds |
| WASM bindings (`sdk/rust/wasm`) | **37 plain-JSON `Result` exports** (`wasm-bindgen = "=0.2.130"`, zero `.free()` handles, zero throws/panics; 1,513,201 B raw / 361,809 B gzip-9). Includes `build_signature_base`, `verify_request`, `canonical_ring`, `cycle_key`, `rank_relevance`, `rerank_fairness`, `rerank_fairness_windowed`, `audit_fairness_page`. | `cargo test --locked` (14/14), `node --test sdk/rust/wasm/tests/node-wasm.test.mjs` (15/15), live `cr-conformance` across 13 suites / 17 runs (11,599 passed, 0 fail), Vitest WASM integration (5 files / 27 tests) |
| Fuzz & regression replay (`sdk/rust/fuzz`) | **9 libFuzzer targets** + **12 stable replay/regression tests** (covering strict Ed25519, strict JSON/KD-04, RFC 9421 replay/URI binding, envelope depth/BOM/`__proto__`, chain/tombstone/record-time, matching ranking/cycle wire, and `parser-api` `MemoryBudget`/pipeline hooks). | `cargo test --manifest-path sdk/rust/fuzz/Cargo.toml --locked --no-default-features --release` (12/12) |
| Protocol & audit vectors | **`protocol/test-vectors/manifest.json`**: **17 files, 24,449 cases** (includes letter-suffix `CRP-*` spec refs). **`sdk/rust/crates/classrupted-audit/tests/vectors/audit-evidence-v1.json`**: **222 cases** covering **35/35** `FailureCode`s. | `bash protocol/tools/check-vector-drift.sh --regen` (checks all 17 protocol generators + `gen-audit-evidence-vectors.mjs --check`) |
| Conformance (`cr-conformance`) | **19 suites** (16 class + 3 advisory: `envelope-reasons`, `chain-order`, `did-key-strict`). TS reference adapter (`protocol/conformance/adapter-examples/ts-reference/adapter.mjs`) covers compat classes + `chain-order`. WASM adapter covers CC-2 (incl. `did-key-strict`), CC-3, CC-4, CC-5, CC-6a, CC-6b, and `chain-order`. | `cargo test --locked -p classrupted-conformance --all-features` |
| Offline verifier (`classrupted-audit`, `cr-verify`) | Streaming 64 KiB file/stdin verifier with `--max-lines`, `--json` on `inspect`/`hash-entry`, multiple-stdin guard, legacy checkpoint cap (2,000,000), and UTF-8/lone-surrogate parity in TS `packages/security/src/authz/authorization/evidence-verify.ts`. | `node tools/toolchain/standalone-verifier.mjs`, `node tools/boundary/check.mjs` |
| `ProtocolPort` & compliance gates | `packages/protocol-port` (`legacy-ts` default; `createRustSdkPort` live WASM parity). `node tools/contracts/check.mjs`: **7/7 PASS** (`dup-protocol` baseline shrunk `26 -> 22`, `app-boundary = 0`; `DIV-04` and `DIV-08` promoted to `compliant`). | `corepack pnpm contracts:check`, `node tools/contracts/baseline-prune.mjs --baseline-base=main`, `node protocol/tools/check-ip-boundary.mjs` |

## 3. Remote Branch & Open PR Census (P2 — Audited 2026-12-28)

- **Remote branches:** All 266 non-main remote branches audited -> **0 unmerged SDK/protocol branches** (`origin/claude/protocol-sdk-phase6-followup` was already recovered into `main` in `eca2a342`/`3f2a6869` and superseded by `main`).
- **Open GitHub PRs untouched (non-SDK / app-owned):** `#260`–`#266` (User Guide, `ci/plan.mjs`, `.duetscan.json`, PWA UI, moderation signals).

## 4. Hard Boundaries & Open Owner Decisions (Do Not Apply Unilaterally)

- **IP boundary (`CRP-IP-001`):** `classrupted-parser-api` depends ONLY on `classrupted-types`; portable crates never depend on `classrupted-parser-api`.
- **Verifier isolation (`tools/boundary/rules.json`):** `classrupted-audit` and `classrupted-verify` stay isolated from `classrupted-matching`, `classrupted-parser-api`, `classrupted-core`, and `classrupted-sdk`.
- **Oracle SHA-256 lock:** `packages/federation/src/protocol/signatures/envelope.ts` and `packages/security/src/cryptography/primitives.ts` are hashed into vector `oracle_sha256` digests; do not alter casually.
- **Staged owner-gated patches** (`docs/development/cycles/20261219-rust-sdk-protocol-port/`, guarded by `tests/tooling/staged-patches.test.mjs`):
  - `OD-01` (licence & crates.io publish — `publish = false` kept on all crates)
  - `OD-02` (PWA `alpha-hex-cid` -> `protocol-b64url-cid` + CSP `'wasm-unsafe-eval'`; `alpha_backup/v1` preserved read-only)
  - `OD-29` (`Profile::Portable` + `strict_did_keys = true` default in `classrupted-core`)
  - `OD-30` (`unicode-normalization = "=0.1.25"` Unicode 17.0 NFC pin)
  - `OD-31` (signer-side `Signature-Input <= 4096` and HTTP method token checks)
  - `OD-34` (top-level `__proto__` reservation in `classrupted-core`; 9 `proto-top-level-*` vectors remain in `non_reproducible`)
- **Other open owner decisions:** `OD-35` (request method/header ASCII case mapping), `OD-36` (`sign_envelope` invalid `max_depth` + `ext` error code), `OD-37` (iterative `Value::drop`), BlindMatch launch (`ENABLE_LOCAL_BLINDMATCH_PREVIEW = false`), relay membership policy, currency snapshot release key.

## 5. Application Engineering Session Handoff (Non-SDK Items)

SDK/protocol session closed every SDK-owned divergence (`MAX_CLOCK_SKEW_MS = 10m` in `packages/federation/src/relay_sync/inbox/items.ts`, `decodableDid()` in `tombstone/ingest.ts` and `packages/security/src/authz/authorization/{types,commands}.ts`, `DIV-04`/`DIV-08` matrix promotions, `dup-protocol` `26 -> 22`, `FED-2` legacy retirement). Remaining app-owned items for the application session:

1. **`DIV-06` (4 remaining prefix-only `did:key:` schemas):** All 4 live in `packages/moderation/`:
   - `packages/moderation/src/antifraud/risk/index.ts`
   - `packages/moderation/src/antifraud/signals/index.ts` (note open PR #266 touches `signals`)
   - `packages/moderation/src/antifraud/limits/index.ts`
   - `packages/moderation/src/policy/spam/index.ts`
   Replacing prefix regexes with `decodableDid()` from `@classrup/security` closes `DIV-06`.
2. **`DIV-10` (UUIDv7 schema check):** Zero duplicate UUIDv7 definitions remain in `packages/` (all use kernel `uuidv7String`). Adding a `DIV-10`-tagged characterization test allows promoting `DIV-10` to `compliant`.
3. **`DIV-05` (SHA-256 helpers):** Zero inline `subtle.digest` copies remain in `mutiny`, `vault`, or `privacy`; `packages/kernel/src/hash/canonical.ts:48` is the sole non-oracle caller.
4. **`DIV-12` (Strict JSON parse):** PWA imports already use `parseImportJson`; lenient `JSON.parse` remains in `packages/kernel/src/http/server.ts` and `packages/commerce/src/settlement/receipts/service.ts`.
5. **App boundary (`BV-01..BV-04`):** All 4 historical deep-import findings are closed (`planning/compliance/baselines/app-boundary.json` has `0` entries).
6. **PWA cutover (`OD-02`):** Ready behind `createRustSdkPort` + staged `OD-02-pwa-protocol-wire-cutover.patch` once the owner approves `OD-02`.

## 6. Environment & Tooling Disclosure

- **Installed & used:** Rust `1.97.0` (`wasm32-unknown-unknown`, `thumbv7em-none-eabi`) + `1.100.0`, `wasm-bindgen 0.2.130`, Node `v22.23.5`, pnpm `10.28.0`, Trail of Bits skills (`spec-to-code-compliance`, `constant-time-analysis`, `zeroize-audit`, `property-based-testing`, `audit-prep-assistant`, `verification-before-completion`).
- **Not installed in this VM:** Context7 MCP, Matt Pocock / Engineering Suite skills.
