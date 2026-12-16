# Protocol and Rust SDK: handoff

Branch `claude/protocol-rust-sdk-20261216`. Dated 2026-12-16. Everything below says what was **run** and what was **not**. Nothing here is a professional security audit: the reviews were AI-assisted and independent only in the sense of fresh agents without the author's context.

## 1. What is in the branch

| Area | Path | State |
|---|---|---|
| Normative specs CR-PROTO-0001..0008, IP boundary, owner decisions OD-01..33 | `protocol/specifications/` | written; several rules marked **Proposed** (not implemented) |
| Schemas + error-code catalogue (single source) | `protocol/schemas/` | validated by `reference-python/validate_schemas.py` |
| State machines + diagrams | `protocol/state-machines/`, `protocol/diagrams/` | checkers pass; diagrams parse with Mermaid 11 (syntax only) |
| Test vectors + manifest (sha256, case counts, spec refs) | `protocol/test-vectors/` | 15 files, 24315 cases; generators reproduce them byte for byte |
| Rust SDK (types, codec, crypto, core, matching, parser-api, sdk facade, conformance, bench, fuzz) | `sdk/rust/` | built and tested, see section 2 |
| Conformance CLI + adapter protocol (any language) | `protocol/conformance/`, crate `classrupted-conformance` | Python adapter passes CC-6a/6b |
| Clean-room checkers and spec-only reimplementations | `protocol/conformance/{reference-python,blind}/` | see section 2 |
| CI | `.github/workflows/rust-sdk.yml` | YAML valid, `ci-plan` test passes, **never run on GitHub** |

## 2. Verified (commands were run; results are in the PR description and `sdk/rust/docs/COMPATIBILITY.md`)

* `cargo fmt --check`, `clippy -D warnings`, rustdoc `-D warnings`, `cargo deny`, `cargo audit` clean.
* `cargo test --workspace --all-features`: 390 passed, 0 failed, 4 heavy ignored, identically on rustc 1.97.0 and on the MSRV 1.88.0.
* Tests **executed** on x86_64, i686 (32-bit), s390x (big-endian, qemu) and wasm32-wasip1 (wasmtime) for the portable crates (Phase 2 tree; **rerun on the final tree is listed under "not verified" until done**).
* `no_std` builds: thumbv7em-none-eabi, wasm32-unknown-unknown (build only, not executed).
* Differentials against the TypeScript code (the oracle): about 1.8 million independent cases in the security review plus about 52,000 matching cases; every difference was classified (all documented KD rows).
* Fuzz: 9 targets, 120 s each (240 s for 4), 0 crashes. Crashes found earlier were harness bugs.
* Two spec-only reimplementations in Python (envelope + request signatures: 24130/24130 vector checks; matching: 804/804 cycle, 577/577 local) after consulting vectors for the gaps listed in their `SPEC-GAPS.md`; the gaps were applied to the specs.

## 3. NOT verified

* GitHub CI has not run. macOS and Windows native tests, real devices, browsers (wasm32-unknown-unknown) and an embedded target were not executed.
* The Phase 5 re-audit of the fixes was still running when this file was written; its results are not in this document.
* Coverage, nextest, miri, quiet-machine benchmarks: not yet run. `BENCHMARKS.md` numbers are indicative only (noisy shared VM).
* The `Proposed` spec rules (strict matching input, signer-side bounds, `Profile::Portable` default, typed parser adapter) are not implemented.
* The independent reviews are not a substitute for a professional audit.
* "Mats Engineering Skills" was not available in this environment.

## 4. Open owner decisions (see `protocol/specifications/OWNER-DECISIONS.md`)

Licence and copyright holder (OD-01, blocks publication; crates are `publish = false`), alpha vs canonical envelope boundary (OD-02), identity and device authority (OD-03), parser ownership (OD-04), default profile Compat vs Portable (OD-29), NFC Unicode 17 vs 18 (OD-30), signer-side strictness (OD-31), TypeScript fixes (OD-32), Rust-only hardening choices (OD-33).

## 5. Answers to `docs/protocol/INTERFACE_REQUESTS.md` (IR-001..IR-019 on classifiedisrupted main, read at 8b470cbd)

| IR | Status on the protocol/SDK side | Where |
|---|---|---|
| 001 strict Ed25519 normative | **Specified and implemented.** Reject list: `S >= L`, non-canonical/small-order R, small-order and torsion keys. dalek `verify_strict` alone is insufficient; an explicit torsion-free check is added. 354 strict verdicts + RFC 8032 vectors; Python RFC 8032 reference: 550 cases, 0 mismatches | CRP-SIG-003..007; `classrupted-crypto/src/ed25519.rs`; `test-vectors/crypto/ed25519-strict.json` |
| 002 CID encoding | Canonical envelope: `sha256-` + 43 base64url. Legacy hex CID is the alpha envelope (annex, informative). **Migration is OD-02**, not decided | CR-PROTO-0003, annex |
| 003 money bounds | Matching engine money domain is specified; admission vs engine domain mismatch is **OD-26** (recommend tightening admission to the engine domain). No single 38/78-digit decision is made here | CR-PROTO-0004, OD-26 |
| 004 one error namespace | `protocol/schemas/error-codes.json` is the single catalogue, drift-tested in Rust (`FED_SIGNATURE_INVALID` etc.); TS alias mapping is the app's | OD-14 |
| 005 JCS edge semantics | Normative JSON domain, strict parse (duplicate keys, depth 32/256, no lone surrogates, number grammar), RFC 8785 numbers: 807,595 doubles vs Node, 0 diffs | CR-PROTO-0002 |
| 006 corpus export/versioning | `manifest.json` (sha256, provenance, case counts, spec refs), generators + `check-vector-drift.sh`, versioning rules | `protocol/test-vectors/`, CR-PROTO-0006 |
| 007 binding surface | Rust API returns `Result` with a closed `ErrorCode` enum; no panics by lint (`unwrap/expect/panic/indexing` denied, `unsafe` forbidden); fuzzed. **No async/WASM binding crate exists** (proposed, not built) | `classrupted-sdk` |
| 008 rules without implementation (FED-8/9, MNY-5) | Chain/dedup deferred (**OD-11**); MNY-5 tolerance: ranking only (**OD-24**). Not implemented in the SDK | OD-11, OD-24 |
| 009 CSP for WASM | Nothing to change until a WASM adapter exists; the SDK builds for wasm32 but no `wasm-bindgen` binding is provided | COMPATIBILITY.md |
| 010 reject small-order keys at DID decode | **Gap.** `public_key_from_did` only checks shape, multicodec, length and round-trip (same as TS); small-order and torsion keys are rejected at verify, not at decode. Stricter decode is compatible and recommended; **not yet implemented** | `classrupted-crypto/src/did_key.rs`; next step N1 |
| 011 no mutable global crypto | **By design.** Hasher, Verifier, Signer, Rng, clock, NonceStore, KeyResolver are injected; no global state in any crate | ARCHITECTURE.md |
| 012 async verify not engine independent | Not applicable: the SDK does not call an engine; it uses one pure strict verifier. A mixed-order `R` is rejected by the strict equation (checked against OpenSSL: 0 Rust-accepts/OpenSSL-rejects) | CRP-SIG-003 |
| 013 commerce raw WebCrypto verify | App-side change. The SDK offers the strict verifier | - |
| 014 `__proto__` unsigned member | Confirmed independently (KD-56): in TS a top-level `__proto__` member is dropped by verify. The SDK treats `__proto__` as an ordinary member covered by `cid`/`sig`: an appended unsigned one fails (cid mismatch). **The port pins a stricter rule (`PORT_ENVELOPE_INVALID` for any own `__proto__`)**: one decision is needed (recommend: reserve the name, reject in spec and SDK alike) | KD-56, OD-32, next step N2 |
| 015 layering of contract types | App-side decision | - |
| 016-018 | App-side | - |
| 019 BOM and number lexemes | **Decided in spec text.** BOM: `Profile::Portable` rejects, `Profile::Compat` (current code default) accepts (KD-01, OD-29). Lexemes `1.0`/`1e0`: accepted by TS and by the SDK; wire form is not unique, `cid`/`sig` cover the canonical form (CRP-SER-008). If the app wants uniqueness it must reject at parse (spec change needed) | CR-PROTO-0002, CRP-PRF-001..003 |

## 6. Needs from the app side

1. Fix the TS `__proto__` verify gap (IR-014 / KD-56) and decide N2.
2. Decide OD-02 (alpha to canonical envelope) before any SDK interop test with the running app: the app signs the legacy alpha envelope.
3. Paths `sdk/**` and `protocol/**` are not in the app workflows' `paths-ignore`, and `.github/workflows/` is in `tools/ci/plan.mjs` SHARED, so the first PR runs the full app matrix. Suggest `paths-ignore: ['sdk/**', 'protocol/**']` in the app workflows.
4. `tools/trace` and `tools/lib/walk.mjs` do not skip `target/`: build with `CARGO_TARGET_DIR` outside the repository.

## 7. Next steps (for whoever continues)

* N1 stricter `did:key` decode (small-order, torsion) in `classrupted-crypto`, with vectors and spec text (IR-010).
* N2 decision (OD-34) and implementation for reserved top-level member names (`__proto__`).
* Triage the Phase 5 audit reports; rerun i686, s390x, wasi on the final tree; coverage, nextest, miri, quiet benchmarks.
* First real CI run; consider the supply-chain and fuzz-smoke jobs (schedule/dispatch only).
* A `wasm-bindgen`/napi binding crate (IR-007, IR-009) once OD-02/OD-06 are settled.
