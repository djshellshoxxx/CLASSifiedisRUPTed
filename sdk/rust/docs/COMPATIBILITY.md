# ClassRupted Rust SDK: compatibility and verified platforms

Status: **measured**, 2026-12-16, branch `claude/protocol-rust-sdk-20261216`. Every row says exactly what was done. Anything not listed is **not verified**. Protocol-level versioning rules are normative in `protocol/specifications/CR-PROTO-0006-versioning-and-compatibility.md`; this file covers the SDK build and platform matrix.

## 1. Toolchain

| Item | Value | Evidence |
|---|---|---|
| Edition | 2021 | `sdk/rust/Cargo.toml` |
| MSRV | **1.88** | `cargo +1.88.0 test --workspace --all-features` passes: 390 passed, 0 failed, 4 ignored (heavy stress), identical to 1.97.0. 1.85 (first guess) fails: `sha2` 0.11.3 and `proptest` 1.12.0 require 1.88. The first 1.88.0 test run (Phase 3 review) found a real divergence: the local matcher lowercased with `std`, whose Unicode tables follow rustc (16.0 on 1.88, 17.0 on 1.97). Fixed by committed Unicode 17.0 tables in the crate; the CI `msrv` job now runs tests, not only `check` |
| Developed and tested with | rustc 1.97.0 stable | all test rows below |
| `unsafe` | forbidden in every crate (`#![forbid(unsafe_code)]`, workspace lint) | compile-time |
| Panics from untrusted input | denied by lint (`unwrap/expect/panic/indexing/todo/dbg`) outside tests | clippy `-D warnings` clean |
| Publication | **blocked**: `publish = false`. No licence or copyright holder exists in the repository (OD-01) | owner decision |

## 2. Platforms (what was executed, what was only compiled)

| Target | Level | What ran | Tooling |
|---|---|---|---|
| `x86_64-unknown-linux-gnu` | **executed** | full workspace tests, clippy, rustdoc | rustc 1.97.0 |
| `i686-unknown-linux-gnu` (32-bit pointers) | **executed** | all tests of types, codec, crypto, core, matching, parser-api (`--all-features`) | native on x86-64 kernel, `gcc-multilib` |
| `s390x-unknown-linux-gnu` (**big-endian**, 64-bit) | **executed** | same crates and tests | `qemu-s390x` 8.2.2 user-mode emulation, `s390x-linux-gnu-gcc` |
| `wasm32-wasip1` (32-bit, wasm) | **executed** | same crates and tests (all pass, incl. 3176 envelope and 804 cycle vectors) | `python -m wasmtime` 51.0.0 via `protocol/tools/wasi-runner-wasmtime.py`; Node 22.23.5 WASI (`wasi-runner.mjs`) passes types/codec/crypto/core but **segfaults** on the debug build of `classrupted-matching/tests/cycle_vectors.rs` (the same wasm passes under wasmtime and the release build passes under Node; V8/Node issue, not an SDK fault; see section 6) |
| `thumbv7em-none-eabi` (Cortex-M4/M7, `no_std`, no OS) | **build only** | types, codec, crypto (`ed25519`), core, matching (+`nfc`), parser-api, sdk facade with `--no-default-features` | not executed: no emulator, no hardware |
| `wasm32-unknown-unknown` (browser / JS host) | **build only** | same crates | not executed in a browser or JS engine |
| `aarch64-linux-android`, `aarch64-apple-ios`, `aarch64-apple-darwin`, `x86_64-pc-windows-msvc` | **type-check only** (`cargo check -p classrupted-sdk --all-features`) | nothing executed, nothing linked | no NDK, Xcode or MSVC available |
| macOS, Windows native test runs | **not verified here**; defined in `.github/workflows/rust-sdk.yml` job `platforms` (main, nightly, manual only). They have not run yet | |
| Real devices (Android, iOS, embedded) | **not verified** | |

The portable crates contain no `std::time`, OS RNG, filesystem, thread or network use. The remaining platform risk is therefore concentrated in `ed25519-dalek` / `curve25519-dalek` and `sha2` backends (selected by `cfg(target_arch)`), exercised above on x86-64, i686, s390x and wasm32.

Test counts per executed target (everything passes; `--all-features`): types 9, codec 70, crypto 33 (incl. 354 Ed25519 verdicts, 353 DID decodes), core 59 (incl. 3176 envelope-verify, 361 sign, 2086 request-signature cases), matching 24 (804 cycle, 567 local-matcher cases), parser-api 18. Stress, concurrency, fuzz and benchmark crates need threads or nightly and are native-only.

## 3. Cargo features

| Feature (facade `classrupted-sdk`) | Default | Adds | `no_std` |
|---|---|---|---|
| `std` | yes | forwards `std` to the crates (they only `extern crate std`) | n/a |
| `ed25519` | yes | `ed25519-dalek` strict Ed25519 sign/verify, torsion-free check | yes (alloc) |
| `matching` | yes | `classrupted-matching` | yes |
| `nfc` | no | `unicode-normalization` for the local matcher | yes |
| `parser-api` | yes | trait contracts only | yes |

All crates are `#![no_std]` + `alloc`. Without `ed25519` a caller must inject a `Verifier`/`Signer`. The matrix `default`, `--no-default-features`, `+ed25519`, `+matching,nfc`, `+parser-api` was `cargo check`ed; `--no-default-features --features ed25519,matching,parser-api,nfc` was built for `thumbv7em-none-eabi` and `wasm32-unknown-unknown`.

## 4. Behavioural compatibility with the TypeScript app

* The TypeScript code is the **oracle** for behaviour that exists today. Rust results are compared case by case with committed vectors generated from it (`protocol/test-vectors/**`, generators under `protocol/tools/vectorgen/**`); drift is detected by `--check` runs.
* Where the spec deliberately differs from the TypeScript (numbered `KD-nn` in the specs), the envelope layer exposes `Profile::Compat` (default, reproduces the TypeScript verdict) and `Profile::Portable` (spec-strict). Profile choice and the alpha-envelope migration are **owner decisions** (OD-02, OD-10).
* The app today signs the **legacy alpha envelope** (`packages/federation/src/envelope.ts`: hex `cid`, 1 MiB limit). The SDK implements the **canonical protocol envelope** (`packages/federation/src/protocol/signatures/`), which has no production consumer yet. Interop with the running app needs the owner's migration decision (OD-02); see `protocol/specifications/CR-PROTO-0003-annex-informative.md`.
* Matching: SDK results equal the TypeScript engines on every committed vector, including preserved quirks (documented in `classrupted-matching/README.md`). Unicode: lowercase, Cased, Case_Ignorable and Cf are committed **Unicode 17.0.0** tables generated from `protocol/test-vectors/blindmatch/unicode-text.json` (`protocol/tools/gen-rust-unicode-tables.mjs --check` is part of the drift check), so results do not depend on the rustc version; Cc is `char::is_control`. NFC (feature `nfc`) uses `unicode-normalization` 0.1.26 = **Unicode 18.0.0**, which differs from the 17.0 oracle for strings containing any of 34 code points that are unassigned in 17.0 and have a combining class in 18.0 (list in OD-30 and CR-PROTO-0005 KD-48): 0 NFC/NFD differences over all scalar values, 1 sequence mismatch in 400,000 random sequences, 0 after excluding those code points (pinned by a tripwire test). Owner decision OD-30.
* Rust-only hardening that the TypeScript code does not have (all recorded as spec KDs or owner decisions): nesting bound of 256 on caller-built values before any clone or recursion (`Value::check_nesting`); `MatchLimits` clamped to the protocol ceilings (CRP-CYC-022); `SecretSeed::generate` refuses an all-zero RNG draw; `run_parser` enforces JSON depth and node bounds on parser output and reads the parser identity once; byte entry points count the raw limit in bytes (KD-04), text entry points in UTF-16 units like TypeScript.
* Profiles: the default is `Profile::Compat` (legacy-TS parity, including a leading BOM); new integrators should choose `Profile::Portable` (CRP-PRF-001..003, OD-29). `Compat` is **not** full TypeScript parity for `createdAt`: 150 legacy-only V8 date forms are rejected (KD-54).

## 5. Semver policy (0.x)

* `0.y.z`: any `y` bump may break the Rust API; `z` is backwards compatible. The **wire formats and error codes** follow CR-PROTO-0006 (error codes are append-only; removing or re-meaning one is a protocol major change).
* The semver surface for applications is `classrupted-sdk` only. Internal crates are re-exported; their own paths are not a stability promise before 1.0.
* Adding a field to a non-exhaustive public struct or an enum variant to a documented non-exhaustive enum is not breaking. (Audit item: confirm `#[non_exhaustive]` coverage before the first publication.)
* Deprecations stay for at least one minor release and are listed in `CHANGELOG.md` (not yet created; no release exists).

## 6. Known platform caveats

* Node 22.23.5 WASI segfaults (SIGSEGV, not a JS exception) on the debug `cycle_vectors` test. Reproduced with `--liftoff-only`, `--no-wasm-tier-up`, larger native stack (up to 40 MB) and a 16 MiB wasm shadow stack, so it is not stack exhaustion; wasmtime 51.0.0 and Node with the release build pass. Attributed to the Node/V8 runtime; not investigated further.
* Wall-clock time budgets (`MatchLimits`/`time_budget_ms`) are machine dependent by design; vectors use scripted clocks. Hosts supply a monotonic clock through `MonotonicClock`.
* Running `cargo` inside the repository without `CARGO_TARGET_DIR` creates `sdk/rust/target/`. The app's `tools/trace` and `tools/lib/walk.mjs` do not skip `target/`; set `CARGO_TARGET_DIR` outside the repo for local work, or ask the app team to skip it.
