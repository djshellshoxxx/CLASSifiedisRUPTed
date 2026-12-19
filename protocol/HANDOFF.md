# Protocol and Rust SDK: handoff

Branch `claude/protocol-rust-sdk-20261216` (reconciled with `origin/main` at `8b470cbd`, PR #208). Updated **2026-12-17**. Everything below states exactly what was **run** and what was **not**. Nothing here is a third-party cryptographic audit: the Phase 5 security, constant-time, assembly, and zeroization audit (`sdk/rust/docs/AUDIT_REPORT.md`) and Wave 2 re-review were performed by fresh independent AI reviewers without the implementers' context.

## 1. What is in the branch

| Area | Path | State |
|---|---|---|
| Normative specs `CR-PROTO-0001..0008`, annex, `IP-BOUNDARY.md`, `OWNER-DECISIONS.md` (`OD-01..34`) | `protocol/specifications/` | **Reconciled** (372 `CRP-*` rules, 63 `KD-01..63` divergences, 34 owner decisions, 0 undefined refs; `SG-01..SG-16` and `CRP-DID-006`/`KD-63` applied). Rules marked **Proposed** await owner sign-off (`OD-29`, `OD-31`, `OD-34`, `OD-08`, `OD-20`). |
| Schemas, error catalogue, and third-party inventory | `protocol/schemas/` | **9** Draft 2020-12 JSON Schemas (added `did-key.schema.json`, `request-signature.schema.json`, `error-response.schema.json`), `error-codes.json` (single source), and `third-party-inventory.json` (`CRP-IP-010`: 81 external Cargo.lock crates + 2 Unicode datasets + Draft 2020-12 meta-schema). All 9 pass Draft 2020-12 meta-validation and `validate_schemas.py`. |
| State machines + diagrams | `protocol/state-machines/`, `protocol/diagrams/` | 2 machine-checked JSON state machines (`blindmatch-intent`, `mutiny-proposal`), 819/819 intent traces, and **11/11** Mermaid 11 `.mmd` diagrams (added `request-signature-sequence.mmd` and `error-recovery-flowchart.mmd`). |
| Test vectors + manifest (sha256, case counts, spec refs) | `protocol/test-vectors/` | **16 files, 24,378 cases** (added `crypto/did-key-strict.json` with 59 synthetic vectors; added mutant-killing cases in `cycle-discovery.json` 804->806 and `local-matcher.json` 577->579). Generators reproduce byte for byte (`check-vector-drift.sh --regen`: `no drift`). |
| Rust SDK workspace (9 crates) + standalone `fuzz` + standalone `wasm` | `sdk/rust/` | Workspace: `types`, `codec`, `crypto`, `core`, `matching`, `parser-api`, `sdk` (with CRP-IP-004 `validated_parse` bridge and 4 standalone non-ClassRupted examples), `conformance`, `bench`. Standalone: `sdk/rust/fuzz` (9 targets + 8 replay/regression tests), **`sdk/rust/wasm`** (`classrupted-wasm`, `wasm-bindgen 0.2.130`, 21 plain-JSON exports, zero `.free()` class handles, 814,062 B raw / 250,165 B gzip-9). |
| Conformance CLI + 4-way adapter interoperability | `protocol/conformance/`, `classrupted-conformance` | `cr-conformance` verified across **4 live targets**: Rust builtin (21 suites, 0 fail), TypeScript reference adapter (`ts-reference/adapter.mjs`, 15/15 suites, 18,554 cases, 0 fail under `--profile compat`), compiled WASM Node adapter (`wasm-node/adapter.mjs`, 7,780/7,780 cases, `--strict-annotations`), and Python reference adapter (`python-reference/adapter.py`, CC-6a + CC-6b, 1,385/1,385). |
| Clean-room checkers and spec-only reimplementations | `protocol/conformance/{reference-python,blind}/` | Reference Python (`806/806` cycles, `579/579` local, `43/43` supplement), blind envelope (`24,110/24,110`, 0 fail), blind matching (`806/806` + `579/579`, 0 fail). |
| IP-boundary verifier & CI | `protocol/tools/check-ip-boundary.mjs`, `.github/workflows/rust-sdk.yml` | `check-ip-boundary.mjs` passes **7/7** checks (81/81 crates, 16/16 vectors, 9/9 `publish = false`, `parser-api` closure). CI workflow updated with pinned `actions/setup-node` + IP-boundary gate; pushed to PR #211 for hosted run. |

## 2. Verified on 2026-12-17 (`rustc 1.100.0`, LLVM `23.1.5`)

* `cargo fmt --check`, `cargo clippy --locked --all-targets --all-features -- -D warnings`, `RUSTDOCFLAGS="-D warnings" cargo doc`, `cargo-deny 0.22.3`, and `cargo-audit 0.23.0` (**0 advisories** across 90 workspace + 40 fuzz + 47 wasm crates) all **PASS** across `sdk/rust`, `sdk/rust/fuzz`, and `sdk/rust/wasm`.
* `cargo test --locked --workspace --all-features` (`x86_64`): **439 passed** (426 unit/integration + 13 doctests), **0 failed**, **4 ignored** (heavy stress); all 4 standalone non-ClassRupted `classrupted-sdk` examples compile and run cleanly.
* **Cross-target execution on the Wave 2.5 tree (`rustc 1.100.0`, `--release --all-features`):** all 7 portable crates (`types`, `codec`, `crypto`, `core`, `matching`, `parser-api`, `sdk`) pass identically with **309 passed, 0 failed, 0 ignored** on:
  * `i686-unknown-linux-gnu` (`qemu-i386`, 32-bit pointers),
  * `s390x-unknown-linux-gnu` (`qemu-s390x`, 64-bit big-endian), and
  * `wasm32-wasip1` (`wasmtime 51.0.0`, 32-bit WASI).
* **Live compiled `wasm32-unknown-unknown` execution (`classrupted-wasm` in Node 22):** `cargo test` native **9/9 PASS**, `node --test sdk/rust/wasm/tests/node-wasm.test.mjs` **10/10 PASS** (incl. all 59 `did-key-strict.json` vectors), and `cr-conformance` live WASM adapter **7,780/7,780 PASS** (`--strict-annotations`).
* **`no_std` builds (`rustc 1.100.0`):** `thumbv7em-none-eabi` and `wasm32-unknown-unknown` build cleanly with `--no-default-features --features ed25519,matching,parser-api,nfc` (build only for `thumbv7em-none-eabi`).
* **Phase 5 Security, Constant-Time, Zeroize & Supply-Chain Audit + Wave 2 Remediations (`sdk/rust/docs/AUDIT_REPORT.md`):** 0 P0, 0 P1; remediated `AUD-01` (in-place `SecretSeed`, `Box<SigningKey>` + `ZeroizeOnDrop`), `AUD-02` (opt-in strict `did:key` + 59 vectors), `AUD-03` (bounded `validate_ext` incl. `max_ext_bytes == 0`), `AUD-04` (`MAX_CONTENT_DIGEST_HEADER_BYTES = 16 KiB` + zero-alloc ASCII header match), `AUD-07` (`subtle::ConstantTimeEq`), `AUD-08` (`max_output_bytes` before UTF-8 scan), `AUD-12` (`manifest.rs` Windows path hardening), and `AUD-13` (Cargo/Clippy 1.100 warnings & doc fixes).
* **Fuzz replay (`sdk/rust/fuzz`):** **8/8 tests PASS** in `--release` over **5,635 corpus inputs** + 4 new security regression suites (`S+L` malleability, `KD-04`, `__proto__`, fail-closed replay), 0 crashes.
* **App boundary integrity:** `node tools/contracts/check.mjs` **PASS (7/7)**; zero application-owned files modified.

## 3. NOT verified

* macOS and Windows native test runs (`.github/workflows/rust-sdk.yml` `platforms` job runs on `main`/schedule/manual), real mobile/embedded hardware (`thumbv7em-none-eabi`, Android, iOS), and real browser WASM engines (verified in Node 22 V8, not Chromium/Firefox/Safari).
* `rustc 1.88.0` MSRV re-run on the Wave 1/2 tree (verified on 2026-12-16 baseline; only `rustc 1.100.0` installed in this VM).
* Code coverage (`llvm-cov`), `cargo-nextest`, `miri`, and quiet dedicated-host benchmarks (`BENCHMARKS.md` numbers are from a shared VM).
* Owner-gated `Proposed` rules (`OD-29` `Profile::Portable` default, `OD-30` Unicode 17 NFC pin, `OD-31` signer-side strictness, `OD-34` top-level `__proto__` reservation, `OD-08` Gregorian `createdAt` calendar validity, `OD-20` `MatchEdge` receiver CID cap) are specified/documented and await owner decision.
* Professional third-party cryptographic audit prior to production deployment (`CR-PROTO-0007` §11).
* Environment disclosures: Context7 MCP was unavailable in this session; no skill named "Mats Engineering Skills" exists in the environment skill catalog.

## 4. Open owner decisions (see `protocol/specifications/OWNER-DECISIONS.md`)

Licence and copyright holder (`OD-01`, blocks publication; all crates remain `publish = false`), alpha vs canonical envelope boundary (`OD-02`), identity and device authority (`OD-03`), parser ownership (`OD-04`), `createdAt` calendar validity (`OD-08`), `MatchEdge` receiver CID cap (`OD-20`), default profile `Compat` vs `Portable` (`OD-29`), NFC Unicode 17 vs 18 (`OD-30`, empirically verified `unicode-normalization = "=0.1.25"` gives 0/50,136 Node 22 diffs with zero logic/security delta), signer-side strictness (`OD-31`), TypeScript fixes (`OD-32`), Rust-only hardening (`OD-33`), and top-level `__proto__` reservation (`OD-34`).

## 5. Answers to `docs/protocol/INTERFACE_REQUESTS.md` (IR-001..IR-019 on `main` at `8b470cbd`)

| IR | Status on the protocol/SDK side | Where |
|---|---|---|
| 001 strict Ed25519 normative | **Specified and implemented.** Rejects `S >= L`, non-canonical/small-order `R`, small-order and torsion keys (explicit `is_torsion_free()`). 354 strict verdicts + RFC 8032 vectors. | `CRP-SIG-003..007`; `classrupted-crypto/src/ed25519.rs`; `test-vectors/crypto/ed25519-strict.json` |
| 002 CID encoding | Canonical envelope: `sha256-` + 43 base64url. Legacy hex CID is the alpha envelope (annex, informative). **Migration is `OD-02`.** | `CR-PROTO-0003`, annex, `sdk/rust/docs/MIGRATION.md` |
| 003 money bounds | Matching engine money domain specified; admission vs engine mismatch is **`OD-26`**. | `CR-PROTO-0004`, `OD-26` |
| 004 one error namespace | `protocol/schemas/error-codes.json` is the single catalogue, drift-tested in Rust; TS alias mapping is the app's. | `OD-14`, `protocol/schemas/error-response.schema.json` |
| 005 JCS edge semantics | Normative JSON domain, strict parse (duplicate keys, depth 32/256, no lone surrogates), RFC 8785 numbers. | `CR-PROTO-0002`, `classrupted-codec` |
| 006 corpus export/versioning | `manifest.json` (16 files, 24,378 cases; sha256, provenance, spec refs), generators + `check-vector-drift.sh`, `CR-PROTO-0006`. | `protocol/test-vectors/`, `CR-PROTO-0006` |
| 007 binding surface | **Implemented (Rust + standalone WASM).** Rust `Result<_, Error>` + closed `ErrorCode`, panic-lints denied, `unsafe` forbidden, fuzzed. Standalone **`sdk/rust/wasm` (`classrupted-wasm`)** exposes 21 plain-JSON Result functions with zero exported class handles (zero `.free()`), zero throws/panics, 814 KiB raw / 250 KiB gzip-9, verified by 10/10 Node 22 tests + 7,780/7,780 `cr-conformance`. | `classrupted-sdk`, `sdk/rust/wasm/` |
| 008 rules without implementation (FED-8/9, MNY-5) | Chain/dedup deferred (**`OD-11`**); MNY-5 tolerance: ranking only (**`OD-24`**). | `OD-11`, `OD-24` |
| 009 CSP for WASM | `sdk/rust/wasm` (`classrupted-wasm`) compiles cleanly to `wasm32-unknown-unknown` without `eval` or dynamic JS generation; browser CSP (`wasm-unsafe-eval` / streaming instantiate) stays app-owned when integrated. | `sdk/rust/wasm/`, `COMPATIBILITY.md` |
| 010 reject small-order keys at DID decode | **Implemented (opt-in in SDK 0.1).** `ed25519::validate_public_key_strict`, `public_key_from_did_strict`, `VerifyOptions::strict_did_keys(true)`, `SignOptions::strict_did_keys(true)`, WASM `did_key_decode_strict` / `strictDidKeys`, 59 synthetic vectors (`did-key-strict.json`), `CRP-DID-006`, `KD-63`. Default stays `false` in SDK 0.1 to preserve 12 weak-`author` cases in `envelope-differential.json` until `OD-29`. | `classrupted-crypto/src/{ed25519,did_key}.rs`, `classrupted-core`, `sdk/rust/wasm`, `test-vectors/crypto/did-key-strict.json` |
| 011 no mutable global crypto | **By design.** Hasher, Verifier, Signer, Rng, clock, NonceStore, KeyResolver injected; zero global state in all 7 portable crates. | `ARCHITECTURE.md`, `AUDIT_REPORT.md` §5 |
| 012 async verify not engine independent | Not applicable: pure strict verifier; mixed-order `R` mathematically proved impossible under R7 + R9 (`AUDIT_REPORT.md` §4). | `CRP-SIG-003`, `AUDIT_REPORT.md` §4 |
| 013 commerce raw WebCrypto verify | App-side change; SDK + WASM provide the strict verifier. | `sdk/rust/docs/MIGRATION.md` |
| 014 `__proto__` unsigned member | Confirmed (`KD-56`). **TS `main` adopted `OD-34` Option B (PR #215)**, rejecting top-level own `__proto__` with `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE` (`reason: 'reserved_member'`). Rust SDK default still treats `__proto__` as an ordinary member covered by `cid`/`sig` (`fuzz/tests/replay.rs`) pending `OD-34` owner ratification; the 9 `proto-top-level-*` vector cases remain annotated as `non_reproducible` (`KD-56`, `OD-34`). | `KD-56`, `OD-34`, `AUDIT_REPORT.md` `AUD-06` |
| 015 layering of contract types | App-side decision (`docs/protocol/SDK_INTEGRATION.md` aligned with `classrupted-wasm`). | `sdk/rust/docs/MIGRATION.md` |
| 016–018 | App-side. | - |
| 019 BOM and number lexemes | **Decided in spec text.** BOM: `Profile::Portable` rejects, `Profile::Compat` accepts (`KD-01`, `OD-29`). Lexemes `1.0`/`1e0`: accepted, `cid`/`sig` cover canonical form (`CRP-SER-008`). | `CR-PROTO-0002`, `CRP-PRF-001..003` |

## 6. Needs from the app side

1. Fix the pre-existing `Alpha verification / domain` wall-clock flake `TEST-PS-085-09.T12` (`packages/federation/src/protocol/signatures/signatures.test.ts:541`, `<= 2 ms` budget on shared GitHub runners — currently red on `main` as well as PRs).
2. TS `__proto__` verify gap fixed on `main` via PR #215 (`IR-014` / `KD-56`, `OD-34` Option B); ratify `OD-34` for the Rust SDK default.
3. Decide `OD-01` (licence/publication), `OD-02` (alpha to canonical envelope migration), `OD-29` (`Profile::Portable` + strict `did:key` default), and `OD-30` (`unicode-normalization = "=0.1.25"` Unicode 17 NFC pin).
4. Add `paths-ignore: ['sdk/**', 'protocol/**']` to app workflows (or exclude `sdk/` & `protocol/` from full app matrix) and skip `target/` in `tools/trace` & `tools/lib/walk.mjs`.

## 7. Remaining next engineering missions (after owner decisions)

1. **Owner Sign-Off & First Release Prep (`OD-01`, `OD-29`, `OD-30`, `OD-31`, `OD-34`):** add approved licence/SPDX headers, set `Profile::Portable` + `strict_did_keys(true)` default, pin `unicode-normalization = "=0.1.25"` if Unicode 17 chosen, reserve top-level `__proto__`, finalize remaining `#[non_exhaustive]` types (`AUD-11`), create `CHANGELOG.md`, and enable `publish = true` for `0.1.0`/`0.2.0`.
2. **External Cryptographic Audit & Extended Dynamic Verification:** run `cargo-llvm-cov`, `miri` (portable pure-Rust paths), extended libFuzzer campaigns, quiet dedicated-machine benchmarks, and third-party cryptographic audit (`CR-PROTO-0007` §11).
3. **Browser WASM & Native Platform CI Verification:** run `classrupted-wasm` (`--target web`) inside Chromium/Firefox/WebKit (`wasm-bindgen-test` / Playwright) and verify macOS/Windows native CI runs once merged to `main`.
4. **Application `ProtocolPort` WASM Adapter Integration (app team, post-`OD-02` / `OD-34`):** consume `sdk/rust/wasm` behind `@classrup/protocol-port` following `sdk/rust/docs/MIGRATION.md` and `docs/protocol/SDK_INTEGRATION.md`.

