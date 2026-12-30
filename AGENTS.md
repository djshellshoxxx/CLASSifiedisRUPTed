# AGENTS.md — ClassRupted AI Engineering Entry Point

Read this file first. Do **not** bulk-load historical archives (`docs/archive/`, `docs/audits/`, `docs/security-planning/`, or `docs/status/` except `docs/status/FEATURE_STATUS.md`). Use the discovery CLI and [docs/NAVIGATION.md](docs/NAVIGATION.md).

## 1. Current Codebase State

Local-first classifieds and cyclic barter with user-held Ed25519 keys (`did:key`) and optional relays:

- **Browser vault (`apps/pwa`, `packages/vault`)**: Primary product (IndexedDB). `apps/pwa/src/protocol.ts` still uses `alpha-hex-cid` (`alpha_backup/v1` preserved read-only) pending `OD-02`. BlindMatch (`packages/blindmatch`, `F19`) is gated behind `ENABLE_LOCAL_BLINDMATCH_PREVIEW = false`.
- **ProtocolPort (`packages/protocol-port`)**: Permanent app seam (`legacy-ts` default; `createRustSdkPort` wraps `sdk/rust/wasm` `classrupted-wasm`).
- **Relay server (`apps/relay`)**: Node `node:sqlite` federation inbox (`POST /fed/v1/inbox`, backups, maintenance; no build step). Inbound peer batches only; outbound sync and per-user submit routes are unimplemented.
- **Rust SDK & Offline Verifier (`sdk/rust/`)**: 11 workspace crates (incl. `classrupted-core`, `classrupted-matching`, `classrupted-parser-api`, `classrupted-audit`, `classrupted-verify` / `cr-verify` CLI) + standalone `sdk/rust/wasm` and `sdk/rust/fuzz`. All crates keep `publish = false` pending `OD-01`.

## 2. Fast Discovery CLI

```sh
node tools/inventory/locate.mjs --summary                  # Repo inventory counts
node tools/inventory/locate.mjs --graph                    # Live Rust/TS dependency & boundary graph
node tools/inventory/locate.mjs <subsystem|Fxx|PS-nnn|pkg> # Specs, contracts, paths, crates, tests, ODs
node tools/inventory/locate.mjs --changed                  # Affected pkgs/crates + targeted checks
node tools/inventory/locate.mjs --check-links              # Validate doc path references
```

- **22-subsystem map**: [docs/NAVIGATION.md](docs/NAVIGATION.md)
- **SDK & protocol state + scoped guides**: [docs/protocol/ENGINEERING_STATE.md](docs/protocol/ENGINEERING_STATE.md), [sdk/rust/AGENTS.md](sdk/rust/AGENTS.md), [protocol/AGENTS.md](protocol/AGENTS.md), [packages/protocol-port/AGENTS.md](packages/protocol-port/AGENTS.md)
- **Branch, ownership & supply-chain tools**: [docs/development/ENGINEERING_TOOLS.md](docs/development/ENGINEERING_TOOLS.md)
- **Ownership**: `docs/development/OWNERSHIP.json` (`node tools/inventory/ownership.mjs who <path>`)

## 3. Architecture & Layering

Package layers enforced by `tools/deps/deps.mjs` (`corepack pnpm deps:check`):
- **L0**: `kernel` (only package allowed `node:*` imports outside `*.test.ts`)
- **L1**: `security`, `privacy`, `platform`, `i18n`, `governance`
- **L2**: `identity`, `commerce`, `discovery`, `comms`, `notify`, `moderation`, `federation`
- **L3**: `bazaar`, `mutiny`, `services`, `auctions`, `rentals`, `blindmatch`, `protocol-port`
- **L4**: `vault` -> **Apps**: `apps/pwa`, `apps/demo`, `apps/relay`

Rules: import only strictly lower layers; cross-module relative imports target `index.ts`; apps import packages only via public entry points (`tools/contracts/app-boundary.mjs`). Never hand-edit `packages/platform/src/configuration/feature/registry.generated.ts` — edit `planning/modules.yaml` or `*/module.spec.yaml` and run `corepack pnpm registry:generate`. Do not leave extra worktrees inside the repo root when running `corepack pnpm test` (`signatures.test.ts` walks for `module.spec.yaml`).

## 4. IP & Verifier Boundaries (Hard Gates)

Enforced by `node protocol/tools/check-ip-boundary.mjs` and `node tools/boundary/check.mjs`:
- **`classrupted-parser-api` (`CRP-IP-001`)**: `sdk/rust/crates/classrupted-parser-api` may depend **only** on `classrupted-types`. Portable crates (`types`, `codec`, `crypto`, `core`, `matching`) must **never** depend on `classrupted-parser-api` (incl. dev/build).
- **Verifier isolation (`tools/boundary/rules.json`)**: `classrupted-audit` and `classrupted-verify` (`cr-verify`) must stay isolated from `classrupted-matching`, `classrupted-parser-api`, `classrupted-core`, and `classrupted-sdk`. TS `packages/security/src/authz/authorization/evidence*.ts` must never import matching, marketplace, or `apps/`.
- **Artifacts & vectors (`CRP-IP-009`, `OD-01`)**: No tracked `.wasm`/`.node`/`.so`/`.dll`/`.dylib`/`.exe` under `protocol/` or `sdk/rust/`; all crates keep `publish = false`; vectors in `protocol/test-vectors/` must match `protocol/test-vectors/manifest.json`.

## 5. Owner-Decision Boundaries

Do not unilaterally close or apply owner-gated decisions (`protocol/specifications/OWNER-DECISIONS.md`, `DECISIONS.md`):
- **Unapplied staged patches** in `docs/development/cycles/20261219-rust-sdk-protocol-port/`: `OD-01` (licence/publish), `OD-02` (PWA `alpha-hex-cid` -> `protocol-b64url-cid` + CSP `'wasm-unsafe-eval'`), `OD-29` (`Profile::Portable` + `strict_did_keys` default), `OD-30` (`unicode-normalization = "=0.1.25"`), `OD-31` (signer strictness), `OD-34` (top-level `__proto__` in `classrupted-core`).
- **Other open owner gates**: BlindMatch launch (`ENABLE_LOCAL_BLINDMATCH_PREVIEW = false`), relay membership policy, currency snapshot release key, sale-hold 30d/20-renewal cap, signed dispute statement binding, pending tombstone cap.

## 6. Verification Commands

Run targeted checks from `node tools/inventory/locate.mjs --changed` first. Core gates:
```sh
corepack pnpm typecheck && corepack pnpm spec:check && corepack pnpm deps:check && corepack pnpm registry:check
corepack pnpm contracts:check                             # 7 structural gates (does not prove behaviour)
corepack pnpm run secrets:scan -- --all && corepack pnpm toolchain:check
node protocol/tools/check-ip-boundary.mjs && node tools/boundary/check.mjs
```
Suites: `corepack pnpm test`, `corepack pnpm exec vitest run apps/relay --maxWorkers=1`, `corepack pnpm run test:tooling`, `corepack pnpm run test:cli`, `corepack pnpm run test:browser`, `node --test sdk/rust/wasm/tests/node-wasm.test.mjs`, `cargo test --locked --workspace --all-features` (in `sdk/rust/`), `python3 -I packages/commerce/test/check_money_vectors.py`, `node packages/commerce/test/check_money_bundle.mjs`.
