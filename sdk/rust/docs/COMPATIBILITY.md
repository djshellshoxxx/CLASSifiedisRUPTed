# ClassRupted Rust SDK: compatibility and verified platforms

Status: **measured**, updated **2026-12-17** (`rustc 1.100.0` x86_64 qualification) on top of the **2026-12-16** cross-target baseline (`rustc 1.97.0` / `1.88.0`). Every row states the exact toolchain and date executed. Anything not listed — or not re-run on `rustc 1.100.0` — is marked explicitly as **not verified** or **not re-executed on 1.100.0**. Protocol-level versioning rules are normative in `protocol/specifications/CR-PROTO-0006-versioning-and-compatibility.md`; application migration guidance is in `sdk/rust/docs/MIGRATION.md`.

## 1. Toolchain

| Item | Value | Evidence |
|---|---|---|
| Edition | 2021 | `sdk/rust/Cargo.toml` |
| MSRV | **1.88** | **2026-12-16:** `cargo +1.88.0 test --workspace --all-features` passed: 390 passed, 0 failed, 4 ignored (heavy stress), identical to 1.97.0. 1.85 fails (`sha2` 0.11.3 and `proptest` 1.12.0 require 1.88). Unicode 17.0 tables are committed in `classrupted-matching` so results do not follow rustc's stdlib Unicode version. *(Not re-executed on 2026-12-17; only `rustc 1.100.0` was present in the qualification VM.)* |
| Baseline tested with | `rustc 1.97.0` stable | **2026-12-16:** full cross-target matrix in §2 below |
| Qualification re-verified with | **`rustc 1.100.0`** (`0ef1bc386 2026-11-09`, LLVM `23.1.5`) | **2026-12-17 (`x86_64-unknown-linux-gnu`):** `cargo test --locked --workspace --all-features` passed **390 passed** (377 unit/integration + 13 doctests), **0 failed**, **4 ignored** (heavy stress); `sdk/rust/fuzz` stable replay passed **8/8 tests** over **5,635 inputs** (0 crashes); `cargo-deny 0.22.3` passed (`advisories/bans/licenses/sources ok`); `cargo-audit 0.23.0` passed (0 advisories across 90 workspace + 40 fuzz crates). |
| Clippy (`-D warnings`) on `rustc 1.100.0` | 8 / 9 workspace crates clean; 1 new 1.100 lint in `conformance` | **2026-12-17:** `types`, `codec`, `crypto`, `core`, `matching`, `parser-api`, `sdk`, and `bench` pass `cargo clippy --locked --all-targets --all-features -- -D warnings` with 0 errors. `classrupted-conformance/src/util.rs:31` triggers the new Clippy 1.100 lint `clippy::chunks_exact_to_as_chunks` (tracked in `AUDIT_REPORT.md` `AUD-13`; `slice::as_chunks` is stable since MSRV 1.88). Cargo 1.100 manifest warnings: `classrupted-bench` fixed (0 crate warnings); 4 remaining non-fatal manifest warnings in `sdk/rust/Cargo.toml:10,22,23` and `crates/classrupted-conformance/Cargo.toml:26` tracked in `AUD-13`. |
| `unsafe` | forbidden in every crate (`#![forbid(unsafe_code)]`, workspace lint) | compile-time |
| Panics from untrusted input | denied by lint (`unwrap/expect/panic/indexing/todo/dbg`) outside tests | enforced on all 8 shipping/bench crates on `1.100.0` (`conformance` pending `AUD-13` lint fix) |
| Publication | **blocked**: `publish = false`. No licence or copyright holder exists in the repository (`OD-01`) | owner decision |

## 2. Platforms (what was executed, what was only compiled)

| Target | Level | What ran | Tooling & verification date |
|---|---|---|---|
| `x86_64-unknown-linux-gnu` | **executed** | full workspace tests (390 passed, 4 ignored), fuzz stable replay (5,635 inputs), Criterion smoke bench, `cargo-deny`, `cargo-audit`, clippy (see §1) | **2026-12-17** `rustc 1.100.0` (and **2026-12-16** `rustc 1.97.0` incl. rustdoc) |
| `i686-unknown-linux-gnu` (32-bit pointers) | **executed (prior baseline only)** | all tests of types, codec, crypto, core, matching, parser-api (`--all-features`) | **2026-12-16** `rustc 1.97.0`, native on x86-64 kernel, `gcc-multilib`. **NOT re-executed on `rustc 1.100.0`.** |
| `s390x-unknown-linux-gnu` (**big-endian**, 64-bit) | **executed (prior baseline only)** | same crates and tests | **2026-12-16** `rustc 1.97.0`, `qemu-s390x` 8.2.2 user-mode emulation, `s390x-linux-gnu-gcc`. **NOT re-executed on `rustc 1.100.0`.** |
| `wasm32-wasip1` (32-bit, wasm) | **executed (prior baseline only)** | same crates and tests (all pass, incl. 3176 envelope and 804 cycle vectors) | **2026-12-16** `rustc 1.97.0`, `python -m wasmtime` 51.0.0 via `protocol/tools/wasi-runner-wasmtime.py`; Node 22.23.5 WASI segfaults on debug `cycle_vectors` (release + wasmtime pass; see §6). **NOT re-executed on `rustc 1.100.0`.** |
| `thumbv7em-none-eabi` (Cortex-M4/M7, `no_std`, no OS) | **build only (prior baseline only)** | types, codec, crypto (`ed25519`), core, matching (+`nfc`), parser-api, sdk facade with `--no-default-features` | **2026-12-16** `rustc 1.97.0`; not executed (no emulator/hardware). **NOT re-built on `rustc 1.100.0`.** |
| `wasm32-unknown-unknown` (browser / JS host) | **build only (prior baseline only)** | same crates | **2026-12-16** `rustc 1.97.0`; not executed in a browser or JS engine. **NOT re-built on `rustc 1.100.0`.** |
| `aarch64-linux-android`, `aarch64-apple-ios`, `aarch64-apple-darwin`, `x86_64-pc-windows-msvc` | **type-check only (prior baseline only)** | `cargo check -p classrupted-sdk --all-features`; nothing executed, nothing linked | **2026-12-16** `rustc 1.97.0`; no NDK, Xcode or MSVC available. **NOT re-checked on `rustc 1.100.0`.** |
| macOS, Windows native test runs | **not verified** | defined in `.github/workflows/rust-sdk.yml` job `platforms` (main, nightly, manual only); have not run yet | not verified |
| Real devices (Android, iOS, embedded, browser WASM runtime) | **not verified** | — | not verified |

The portable crates contain no `std::time`, OS RNG, filesystem, thread or network use. The remaining platform risk is therefore concentrated in `ed25519-dalek` / `curve25519-dalek` and `sha2` backends (selected by `cfg(target_arch)`), exercised above on x86-64 (1.97.0 & 1.100.0), and on i686, s390x and wasm32 (1.97.0 baseline).

Test counts per executed target (everything passes; `--all-features`): types 9, codec 70, crypto 33 (incl. 354 Ed25519 verdicts, 353 DID decodes), core 59 (incl. 3176 envelope-verify, 361 sign, 2086 request-signature cases), matching 24 (804 cycle, 567 local-matcher cases), parser-api 18 (27 contract tests on `x86_64` with full feature set), sdk 5, bench 6, conformance 103 (+ 4 ignored heavy stress) + 13 doctests = 390 passed total on `x86_64`. Stress, concurrency, fuzz and benchmark crates need threads or nightly and are native-only.

## 3. Cargo features

| Feature (facade `classrupted-sdk`) | Default | Adds | `no_std` |
|---|---|---|---|
| `std` | yes | forwards `std` to the crates (they only `extern crate std`) | n/a |
| `ed25519` | yes | `ed25519-dalek` strict Ed25519 sign/verify, torsion-free check | yes (alloc) |
| `matching` | yes | `classrupted-matching` | yes |
| `nfc` | no | `unicode-normalization` for the local matcher | yes |
| `parser-api` | yes | trait contracts only | yes |

All crates are `#![no_std]` + `alloc`. Without `ed25519` a caller must inject a `Verifier`/`Signer`. The matrix `default`, `--no-default-features`, `+ed25519`, `+matching,nfc`, `+parser-api` was `cargo check`ed on 2026-12-16 (`1.97.0`), and `--no-default-features --features ed25519,matching,parser-api,nfc` was built for `thumbv7em-none-eabi` and `wasm32-unknown-unknown` (2026-12-16; not re-checked individually on `1.100.0`).

## 4. Behavioural compatibility with the TypeScript app

* The TypeScript code is the **oracle** for behaviour that exists today. Rust results are compared case by case with committed vectors generated from it (`protocol/test-vectors/**`, generators under `protocol/tools/vectorgen/**`); drift is detected by `--check` runs.
* Where the spec deliberately differs from the TypeScript (numbered `KD-nn` in the specs), the envelope layer exposes `Profile::Compat` (default, reproduces the TypeScript verdict) and `Profile::Portable` (spec-strict). Profile choice and the alpha-envelope migration are **owner decisions** (OD-02, OD-10).
* The app today signs the **legacy alpha envelope** (`packages/federation/src/envelope.ts`: hex `cid`, 1 MiB limit). The SDK implements the **canonical protocol envelope** (`packages/federation/src/protocol/signatures/`), which has no production consumer yet. Interop with the running app needs the owner's migration decision (OD-02); see `protocol/specifications/CR-PROTO-0003-annex-informative.md` and `sdk/rust/docs/MIGRATION.md`.
* Matching: SDK results equal the TypeScript engines on every committed vector, including preserved quirks (documented in `classrupted-matching/README.md`). Unicode: lowercase, Cased, Case_Ignorable and Cf are committed **Unicode 17.0.0** tables generated from `protocol/test-vectors/blindmatch/unicode-text.json` (`protocol/tools/gen-rust-unicode-tables.mjs --check` is part of the drift check), so results do not depend on the rustc version; Cc is `char::is_control`. NFC (feature `nfc`) uses `unicode-normalization` 0.1.26 = **Unicode 18.0.0**, which differs from the 17.0 oracle for strings containing any of 34 code points that are unassigned in 17.0 and have a combining class in 18.0 (list in OD-30 and CR-PROTO-0005 KD-48): 0 NFC/NFD differences over all scalar values, 1 sequence mismatch in 400,000 random sequences, 0 after excluding those code points (pinned by a tripwire test). Owner decision OD-30.
* Rust-only hardening that the TypeScript code does not have (all recorded as spec KDs or owner decisions): nesting bound of 256 on caller-built values before any clone or recursion (`Value::check_nesting`); `MatchLimits` clamped to the protocol ceilings (CRP-CYC-022); `SecretSeed::generate` refuses an all-zero RNG draw; `run_parser` enforces JSON depth and node bounds on parser output and reads the parser identity once; byte entry points count the raw limit in bytes (KD-04), text entry points in UTF-16 units like TypeScript.
* Profiles: the default is `Profile::Compat` (legacy-TS parity, including a leading BOM); new integrators should choose `Profile::Portable` (CRP-PRF-001..003, OD-29). `Compat` is **not** full TypeScript parity for `createdAt`: 150 legacy-only V8 date forms are rejected (KD-54).

## 5. Semver policy (0.x)

* `0.y.z`: any `y` bump may break the Rust API; `z` is backwards compatible. The **wire formats and error codes** follow CR-PROTO-0006 (error codes are append-only; removing or re-meaning one is a protocol major change).
* The semver surface for applications is `classrupted-sdk` only. Internal crates are re-exported; their own paths are not a stability promise before 1.0.
* Adding a field to a non-exhaustive public struct or an enum variant to a documented non-exhaustive enum is not breaking. **2026-12-17 audit status:** `AUDIT_REPORT.md` (`AUD-11`) audited `#[non_exhaustive]` coverage across all crates and identified 13 public option/result/enum types currently missing `#[non_exhaustive]` (`Limits`, `ParseOptions`, `CanonOptions`, `BomPolicy`, `MatchLimits`, `MatchOptions`, `MatchStats`, `MatchResult`, `Truncation`, `LocalMatchOptions`, `ParseLimits`, `Provenance`, `ParserOutput`); these should be annotated before the first `0.1.0` publication.
* Deprecations stay for at least one minor release and are listed in `CHANGELOG.md` (not yet created; no release exists). See `sdk/rust/docs/MIGRATION.md` §6 for the mandatory breaking-change compatibility analysis gate.

## 6. Known platform caveats

* Node 22.23.5 WASI segfaults (SIGSEGV, not a JS exception) on the debug `cycle_vectors` test. Reproduced with `--liftoff-only`, `--no-wasm-tier-up`, larger native stack (up to 40 MB) and a 16 MiB wasm shadow stack, so it is not stack exhaustion; wasmtime 51.0.0 and Node with the release build pass. Attributed to the Node/V8 runtime; not investigated further.
* Wall-clock time budgets (`MatchLimits`/`time_budget_ms`) are machine dependent by design; vectors use scripted clocks. Hosts supply a monotonic clock through `MonotonicClock`.
* Running `cargo` inside the repository without `CARGO_TARGET_DIR` creates `sdk/rust/target/`. The app's `tools/trace` and `tools/lib/walk.mjs` do not skip `target/`; set `CARGO_TARGET_DIR` outside the repo for local work, or ask the app team to skip it.
