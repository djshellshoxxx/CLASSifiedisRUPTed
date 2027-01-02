# AGENTS.md — ClassRupted Rust SDK & WASM (`sdk/rust/`)

Scoped engineering instructions for `sdk/rust/`. Read root [AGENTS.md](../../AGENTS.md) first; query deps/impact via `node tools/inventory/locate.mjs --graph` or `node tools/inventory/locate.mjs rust-sdk`.

## Crate Map & Dependency DAG

- **Workspace (11 crates, `publish = false` pending `OD-01`, edition 2021, MSRV `1.88`, pinned CI `1.97.0`):**
  - **Portable core (`#![no_std]` + `alloc`, `#![forbid(unsafe_code)]`, panic/indexing lints denied):**
    - `classrupted-types` (no deps) -> `classrupted-codec` -> `classrupted-crypto` -> `classrupted-core` (envelope VS01..VS12, RFC 9421, chain/tombstone/record rules)
    - `classrupted-matching` (`types`, `codec`, `crypto` hash-only): `cycle` (discover/prepared/weighted/wire), `local` (matcher/prepared/Unicode 17 tables), `ranking` (relevance/fairness/wire)
    - `classrupted-parser-api` (**ONLY** `classrupted-types`; no real parsers — `CRP-IP-001`)
    - `classrupted-sdk` (semver facade re-exporting all portable crates + CRP-IP-004 `validated_parse` bridge)
  - **Offline verifier (isolated — `tools/boundary/rules.json`):**
    - `classrupted-audit` (`no_std`, ONLY `types`, `codec`, `crypto`) -> `classrupted-verify` (`cr-verify` CLI; ONLY `audit` + its deps)
  - **Tooling (not shipped):** `classrupted-conformance` (`cr-conformance` CLI), `classrupted-bench` (Criterion)
- **Standalone crates (own `[workspace]` + `Cargo.lock`):**
  - `sdk/rust/wasm` (`classrupted-wasm`, `wasm-bindgen = "=0.2.130"`, zero `.free()` handles, JSON `Result` envelopes, JS package in `wasm/js/`)
  - `sdk/rust/fuzz` (cargo-fuzz targets + stable corpus replay tests)

## Hard Rules

1. **Build outside repo:** always set `CARGO_TARGET_DIR=/tmp/classrupted-cargo-target` (avoid creating a `target/` directory inside `sdk/rust/`).
2. **IP & Verifier boundaries:** never add `classrupted-parser-api` to portable crates; never add `matching`, `parser-api`, `core`, or `sdk` to `classrupted-audit`/`classrupted-verify`; never commit `.wasm`/`.node`/binary artifacts; never change `Cargo.lock` without updating `protocol/schemas/third-party-inventory.json`.
3. **Owner gates (`protocol/specifications/OWNER-DECISIONS.md`):** keep `publish = false` (`OD-01`), `Profile::Compat` + `strict_did_keys = false` default in `classrupted-core` (`OD-29`), `unicode-normalization = 0.1.26` (`OD-30`), signer strictness (`OD-31`), and top-level `__proto__` default (`OD-34`) until ratified.

## Verification

```sh
CARGO_TARGET_DIR=/tmp/classrupted-cargo-target cargo fmt --all --check
CARGO_TARGET_DIR=/tmp/classrupted-cargo-target cargo clippy --locked --workspace --all-targets --all-features -- -D warnings
CARGO_TARGET_DIR=/tmp/classrupted-cargo-target cargo test --locked --workspace --all-features
CARGO_TARGET_DIR=/tmp/classrupted-cargo-target RUSTDOCFLAGS="-D warnings" cargo doc --locked --workspace --no-deps --all-features
node protocol/tools/check-ip-boundary.mjs && node tools/boundary/check.mjs && corepack pnpm toolchain:check
```
