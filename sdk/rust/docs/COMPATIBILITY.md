# ClassRupted Rust SDK: compatibility and verified platforms

Status: **measured**, updated **2026-12-17** (`rustc 1.100.0` native, cross-target, `no_std`, and live compiled `wasm32-unknown-unknown` qualification) on top of the **2026-12-16** MSRV (`rustc 1.88.0`) baseline. Every row states the exact toolchain and date executed. Anything not listed — or not re-run on `rustc 1.100.0` — is marked explicitly as **not verified** or **not re-executed on 1.100.0**. Protocol-level versioning rules are normative in `protocol/specifications/CR-PROTO-0006-versioning-and-compatibility.md`; application migration guidance is in `sdk/rust/docs/MIGRATION.md`.

## 1. Toolchain

| Item | Value | Evidence |
|---|---|---|
| Edition | 2021 | `sdk/rust/Cargo.toml` |
| MSRV | **1.88** | **2026-12-16:** `cargo +1.88.0 test --workspace --all-features` passed (390 passed, 0 failed, 4 ignored) on the pre-Wave-1 tree; 1.85 fails (`sha2` 0.11.3 and `proptest` 1.12.0 require 1.88). Unicode 17.0 tables are committed in `classrupted-matching` so results do not follow rustc's stdlib Unicode version. *(Not re-executed on 2026-12-17; only `rustc 1.100.0` was present in the qualification VM.)* |
| Baseline tested with | `rustc 1.97.0` stable | **2026-12-16:** initial cross-target matrix |
| Qualification verified with | **`rustc 1.100.0`** (`0ef1bc386 2026-11-09`, LLVM `23.1.5`) | **2026-12-17 (`x86_64-unknown-linux-gnu`):** `cargo test --locked --workspace --all-features` passed **439 passed** (426 unit/integration + 13 doctests), **0 failed**, **4 ignored** (heavy stress); all 4 standalone `classrupted-sdk` examples compiled and executed cleanly; `sdk/rust/wasm` passed **9/9** native tests + **10/10** live Node 22 tests on compiled `wasm32-unknown-unknown` + **7,780/7,780** `cr-conformance` live WASM cases (`--strict-annotations`); `sdk/rust/fuzz` release replay passed **8/8 tests** over **5,635 corpus inputs** (0 crashes); `RUSTDOCFLAGS="-D warnings"` passed on both `sdk/rust` and `sdk/rust/wasm`; `cargo-deny 0.22.3` passed (`advisories/bans/licenses/sources ok` on workspace + `wasm`); `cargo-audit 0.23.0` passed (**0 vulnerabilities** across 90 workspace + 40 fuzz + 47 wasm dependencies). |
| Clippy (`-D warnings`) on `rustc 1.100.0` | **All crates clean** (9/9 workspace + `fuzz` + `wasm`) | **2026-12-17:** `cargo clippy --locked --workspace --all-targets --all-features -- -D warnings` (plus `sdk/rust/fuzz` and `sdk/rust/wasm`) passes with **0 errors and 0 warnings** (`AUD-13` `chunks_exact_to_as_chunks` and Cargo 1.100 manifest warnings resolved). |
| `unsafe` | forbidden in every crate (`#![forbid(unsafe_code)]`, workspace lint) | compile-time across workspace, `fuzz`, and `wasm` |
| Panics from untrusted input | denied by lint (`unwrap/expect/panic/indexing/todo/dbg`) outside tests | enforced on all 9 workspace crates + `wasm` on `rustc 1.100.0` |
| Publication | **blocked**: `publish = false`. No licence or copyright holder exists in the repository (`OD-01`) | owner decision (enforced by `protocol/tools/check-ip-boundary.mjs`) |

## 2. Platforms (what was executed, what was only compiled)

| Target | Level | What ran | Tooling & verification date |
|---|---|---|---|
| `x86_64-unknown-linux-gnu` | **executed** | full workspace tests (**439 passed**, 0 failed, 4 ignored), 4 standalone examples, fuzz release replay (**8/8**, 5,635 inputs), rustdoc `-D warnings`, `cargo-deny`, `cargo-audit`, clippy `-D warnings`, Criterion smoke bench, 4-way `cr-conformance` interop (Rust builtin, TS reference, Python reference, WASM Node) | **2026-12-17** `rustc 1.100.0` |
| `i686-unknown-linux-gnu` (32-bit pointers) | **executed** | all 7 portable crates (`types`, `codec`, `crypto`, `core`, `matching`, `parser-api`, `sdk`) with `--release --all-features --lib --tests`: **309 passed, 0 failed, 0 ignored** | **2026-12-17** `rustc 1.100.0`, `i686-linux-gnu-gcc`, `qemu-i386 -L /usr/i686-linux-gnu` |
| `s390x-unknown-linux-gnu` (**big-endian**, 64-bit) | **executed** | same 7 portable crates (`--release --all-features --lib --tests`): **309 passed, 0 failed, 0 ignored** | **2026-12-17** `rustc 1.100.0`, `s390x-linux-gnu-gcc`, `qemu-s390x -L /usr/s390x-linux-gnu` |
| `wasm32-wasip1` (32-bit, WASI) | **executed** | same 7 portable crates (`--release --all-features --lib --tests`): **309 passed, 0 failed, 0 ignored** (incl. 3,176 envelope, 806 cycle, 579 local-matcher, 59 `did-key-strict` vectors) | **2026-12-17** `rustc 1.100.0`, `python -m wasmtime` 51.0.0 via `protocol/tools/wasi-runner-wasmtime.py` |
| `wasm32-unknown-unknown` (Node 22 / JS host via `classrupted-wasm`) | **executed (Node 22); browser not executed** | `sdk/rust/wasm` compiled with `--release --target wasm32-unknown-unknown` + `wasm-bindgen 0.2.130 --target nodejs` (**814,062 B** raw / **250,165 B** gzip-9, ~244 KiB): **10/10** Node 22 tests (incl. 59 `did-key-strict` vectors, RFC 8032, golden envelopes, RFC 9421, cycle + local matching, zero exported class handles / zero `.free()`) + **7,780/7,780** `cr-conformance` live WASM cases (`CC-2`, `envelope-golden` compat+portable, `envelope-differential` compat+portable, `CC-6b`, `--strict-annotations`). Also `no_std` build verified for `classrupted-sdk --no-default-features --features ed25519,matching,parser-api,nfc`. | **2026-12-17** `rustc 1.100.0`, `wasm-bindgen 0.2.130`, Node 22 |
| `thumbv7em-none-eabi` (Cortex-M4/M7, `no_std`, no OS) | **build only** | `classrupted-sdk --no-default-features --features ed25519,matching,parser-api,nfc` (`types`, `codec`, `crypto`, `core`, `matching` + `nfc`, `parser-api`, `sdk`) | **2026-12-17** `rustc 1.100.0`; not executed (no emulator/hardware) |
| `aarch64-linux-android`, `aarch64-apple-ios`, `aarch64-apple-darwin`, `x86_64-pc-windows-msvc` | **type-check only (prior baseline only)** | `cargo check -p classrupted-sdk --all-features`; nothing executed, nothing linked | **2026-12-16** `rustc 1.97.0`; no NDK, Xcode or MSVC available. **NOT re-checked on `rustc 1.100.0`.** |
| macOS, Windows native test runs | **not verified** | defined in `.github/workflows/rust-sdk.yml` job `platforms` (main, nightly, manual only) | not verified |
| Real devices (Android, iOS, embedded, browser WASM runtime) | **not verified** | — | not verified |

The portable crates contain no `std::time`, OS RNG, filesystem, thread or network use. The remaining platform risk is therefore concentrated in `ed25519-dalek` / `curve25519-dalek` and `sha2` backends (selected by `cfg(target_arch)`), verified on `rustc 1.100.0` across `x86_64`, `i686`, `s390x` (big-endian), `wasm32-wasip1`, and live Node 22 `wasm32-unknown-unknown`.

Test counts per executed target on `rustc 1.100.0` (everything passes; `--all-features`):
- **7 portable crates (identical on `x86_64`, `i686`, `s390x`, `wasm32-wasip1` — 309 passed, 0 failed):** `types` 9, `codec` 82, `crypto` 47 (incl. 354 Ed25519 strict, 427 DID, 59 strict DID), `core` 70 (incl. 3,176 envelope-verify, 361 sign, 2,086 request-signature, strict DID keys, bounded `ext`, bounded `Content-Digest`), `matching` 50 (806 cycle, 579 local-matcher, property tests), `parser-api` 36 (28 contract + 8 property tests), `sdk` 15 (incl. `validated_parse` CRP-IP-004 host bridge).
- **Native-only workspace suites (`x86_64`):** `bench` 6, `conformance` 111 (+ 4 ignored heavy stress), doctests 13 -> **439 passed, 0 failed, 4 ignored**.
- **Standalone crates:** `classrupted-wasm` (9 native + 10 live Node 22 WASM + 7,780 live WASM `cr-conformance`), `classrupted-fuzz` (8 release replay tests over 5,635 corpus inputs, 0 crashes).

## 3. Cargo features

| Feature (facade `classrupted-sdk`) | Default | Adds | `no_std` |
|---|---|---|---|
| `std` | yes | forwards `std` to the crates (they only `extern crate std`) | n/a |
| `ed25519` | yes | `ed25519-dalek` strict Ed25519 sign/verify, torsion-free check, `public_key_from_did_strict` | yes (alloc) |
| `matching` | yes | `classrupted-matching` | yes |
| `nfc` | no | `unicode-normalization` for the local matcher | yes |
| `parser-api` | yes | trait contracts only (and `validated_parse` bridge in `classrupted-sdk`) | yes |

All 7 portable crates are `#![no_std]` + `alloc`. Without `ed25519` a caller must inject a `Verifier`/`Signer`. On 2026-12-17 (`rustc 1.100.0`), `--no-default-features --features ed25519,matching,parser-api,nfc` was built cleanly for both `thumbv7em-none-eabi` and `wasm32-unknown-unknown`.

## 4. Behavioural compatibility with the TypeScript app

* The TypeScript code is the **oracle** for behaviour that exists today. Rust results are compared case by case with committed vectors generated from it (`protocol/test-vectors/**`, generators under `protocol/tools/vectorgen/**`); drift is detected by `--check` runs. Additionally, `protocol/conformance/adapter-examples/ts-reference/adapter.mjs` executes the live TypeScript implementation directly under `cr-conformance --profile compat` (**15/15 non-advisory suites, 18,554 cases, 0 fail**, surfacing the exact 200 strict-compat / 436 portable divergences).
* Where the spec deliberately differs from the TypeScript (numbered `KD-01..KD-63` in the specs), the envelope layer exposes `Profile::Compat` (default, reproduces the TypeScript verdict) and `Profile::Portable` (spec-strict), plus opt-in `.strict_did_keys(true)` (`CRP-DID-006` / `KD-63`). Profile choice and the alpha-envelope migration are **owner decisions** (`OD-02`, `OD-10`, `OD-29`).
* The app today signs the **legacy alpha envelope** (`packages/federation/src/envelope.ts`: hex `cid`, 1 MiB limit). The SDK implements the **canonical protocol envelope** (`packages/federation/src/protocol/signatures/`), which has no production consumer yet. Interop with the running app needs the owner's migration decision (`OD-02`); see `protocol/specifications/CR-PROTO-0003-annex-informative.md` and `sdk/rust/docs/MIGRATION.md`.
* Matching: SDK results equal the TypeScript engines on every committed vector, including preserved quirks (documented in `classrupted-matching/README.md`). Unicode: lowercase, Cased, Case_Ignorable and Cf are committed **Unicode 17.0.0** tables generated from `protocol/test-vectors/blindmatch/unicode-text.json` (`protocol/tools/gen-rust-unicode-tables.mjs --check` is part of the drift check), so results do not depend on the rustc version; Cc is `char::is_control`. NFC (feature `nfc`) uses `unicode-normalization` 0.1.26 = **Unicode 18.0.0**, which differs from the 17.0 oracle for strings containing any of 34 code points that are unassigned in 17.0 and have a combining class in 18.0 (list in `OD-30` and `CR-PROTO-0005` `KD-48`). Empirical verification on 2026-12-17 confirmed that pinning `unicode-normalization = "=0.1.25"` eliminates all 34 divergences (`0/1,112,064` scalar diffs, `0/50,136` live Node 22 diffs) with zero logic/security delta vs `0.1.26`; `0.1.26` is retained pending owner `OD-30`.
* Rust-only hardening that the TypeScript code does not have (all recorded as spec KDs or owner decisions): nesting bound of 256 on caller-built values before any clone or recursion (`Value::check_nesting`); bounded `ext` canonicalization (`AUD-03`); `MAX_CONTENT_DIGEST_HEADER_BYTES = 16 KiB` cap (`AUD-04`); `subtle::ConstantTimeEq` digest comparison (`AUD-07`); opt-in strict Ed25519 `did:key` decoding (`CRP-DID-006`, `IR-010`); `MatchLimits` clamped to protocol ceilings (`CRP-CYC-022`); `SecretSeed::generate` refuses all-zero RNG draw and fills in place with `Box<SigningKey>` + `ZeroizeOnDrop` (`AUD-01`); `run_parser` enforces `max_output_bytes` before UTF-8 scan (`AUD-08`), enforces JSON depth/node bounds, and reads parser identity once; byte entry points count the raw limit in bytes (`KD-04`), text entry points in UTF-16 units like TypeScript.
* Profiles: the default is `Profile::Compat` (legacy-TS parity, including a leading BOM); new integrators should choose `Profile::Portable` and `.strict_did_keys(true)` (`CRP-PRF-001..003`, `CRP-DID-006`, `OD-29`). `Compat` is **not** full TypeScript parity for `createdAt`: 150 legacy-only V8 date forms are rejected (`KD-54`).

## 5. Semver policy (0.x)

* `0.y.z`: any `y` bump may break the Rust API; `z` is backwards compatible. The **wire formats and error codes** follow `CR-PROTO-0006` (error codes are append-only; removing or re-meaning one is a protocol major change).
* The semver surface for applications is `classrupted-sdk` (and `classrupted-wasm` for JS/WASM hosts). Internal crates are re-exported; their own paths are not a stability promise before 1.0.
* Adding a field to a non-exhaustive public struct or an enum variant to a documented non-exhaustive enum is not breaking. **2026-12-17 status (`AUDIT_REPORT.md` `AUD-11`):** `#[non_exhaustive]` has been added to `UnknownErrorCode`, `BomPolicy`, `FieldIssue`, `PayloadPresence`, `ParseValidationError`, `MatchLimits`, `MatchOptions`, `MatchStats`, `MatchResult`, `CycleSuggestion`, `CycleScore`, `Truncation`, `LocalMatchOptions`, `LocalMatchSuggestion`, `Kind`, `Condition`, `Capabilities`, `ParseRequest`, `ParserInfo`, and `ParseLimits`. Remaining open structs intentionally left literal-constructible in `0.1.0` (tracked for `0.2.0` pre-publication review): `Limits`, `ParseOptions`, `CanonOptions`, `MatchEdge`.
* Deprecations stay for at least one minor release and are listed in `CHANGELOG.md` (not yet created; no release exists). See `sdk/rust/docs/MIGRATION.md` §6 for the mandatory breaking-change compatibility analysis gate.

## 6. Known platform caveats

* Node 22.23.5 WASI segfaults (SIGSEGV, not a JS exception) on the debug `cycle_vectors` test (`wasm32-wasip1`). Reproduced with `--liftoff-only`, `--no-wasm-tier-up`, larger native stack (up to 40 MB) and a 16 MiB wasm shadow stack, so it is not stack exhaustion; `wasmtime 51.0.0` and Node with the release build pass. By contrast, `classrupted-wasm` (`wasm32-unknown-unknown` via `wasm-bindgen`) runs cleanly in Node 22 (10/10 unit/integration + 7,780/7,780 `cr-conformance`).
* Wall-clock time budgets (`MatchLimits`/`time_budget_ms`) are machine dependent by design; vectors use scripted clocks. Hosts supply a monotonic clock through `MonotonicClock`.
* Running `cargo` inside the repository without `CARGO_TARGET_DIR` creates `sdk/rust/target/`. The app's `tools/trace` and `tools/lib/walk.mjs` do not skip `target/`; set `CARGO_TARGET_DIR` outside the repo for local work, or ask the app team to skip it.

