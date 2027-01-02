# ClassRupted Rust SDK — architecture and engineering contract

Status: **IMPLEMENTED** for all 11 workspace crates (`types`, `codec`, `crypto`, `core`, `matching`, `parser-api`, `sdk`, `audit`, `verify`, `conformance`, `bench`) plus standalone `sdk/rust/wasm` (`classrupted-wasm`) and `sdk/rust/fuzz`. **Proposed, not created:** `classrupted-state`, `classrupted-storage-api`, `classrupted-transport-api`. Diagrams labelled *proposed* are not implemented.
Scope owner: SDK & protocol engineering (`docs/development/OWNERSHIP.json`: `rust-core`, `matching`, `parsing`, `verification`, `protocol-spec`). Query the live crate/package DAG via `node tools/inventory/locate.mjs --graph`.

## 1. Crates, responsibilities, dependency policy

| Crate | Responsibility | Allowed deps | `no_std`+`alloc` |
|---|---|---|---|
| `classrupted-types` | Limits/constants, `ErrorCode` catalog, protocol version types | none | yes |
| `classrupted-codec` | Strict JSON parse (dup keys, depth, size), RFC 8785 JCS, base64url (unpadded, canonical-only) | types | yes |
| `classrupted-crypto` | `Hasher`/`Verifier`/`Signer`/`Rng` traits; SHA-256; strict Ed25519 (`ed25519` feature → `ed25519-dalek` `verify_strict` + torsion-free + extra checks); `did:key` (`public_key_from_did` + `public_key_from_did_strict`); zeroize | types, codec (base64url), sha2, ed25519-dalek, zeroize | yes |
| `classrupted-core` | Envelope model, `cid`, sign/verify pipeline VS01–VS12, limits, error mapping; RFC 9421 request signatures with injected `NonceStore`/`KeyResolver`; chain, dedup and record rules CRP-ENV-070..073 (`chain`, pure decisions over caller-owned state, injected time) | types, codec, crypto | yes |
| `classrupted-matching` | `cycle` (`discover_cycles`, `PreparedGraph`, weighted/filtered ranking, wire codecs), `local` (`match_local_candidates`, `PreparedCriteria`, Unicode 17.0 tables), `ranking` (relevance, fairness, audit, wire codecs); pure, deterministic, injected clock | types, codec, crypto (hash only) | yes |
| `classrupted-parser-api` | `Parser` trait, host-side executor `run_parser` (limits, memory budget, provenance), `Pipeline`, `Registry`, `SyntheticParser` test impl. **No parsing algorithms (`CRP-IP-001`).** | types **only** | yes |
| `classrupted-sdk` | Facade, feature-gated re-exports, `validated_parse` / `run_and_validate_pipeline_strict` CRP-IP-004 host bridges, semver surface for apps | all portable crates | follows features |
| `classrupted-audit` | Offline signed audit checkpoint & evidence bundle verifier (`EvidenceVerifier`, streaming & legacy formats). **Isolated from matching, parser-api, core, sdk (`tools/boundary/rules.json`).** | types, codec, crypto (ed25519) | yes |
| `classrupted-verify` | Standalone `cr-verify` offline verification CLI (`evidence`, `log`, `inspect`, `hash-entry`). **Isolated from matching, parser-api, core, sdk (`tools/boundary/rules.json`).** | audit (+ dev: codec, crypto) | no |
| `classrupted-conformance` | `cr-conformance` CLI: built-in vector runner and language-neutral adapter protocol (JSON-Lines over stdio, `protocol/conformance/ADAPTER-PROTOCOL.md`); stress/concurrency tests. Never a dependency of other crates | portable crates + serde_json | no |
| `classrupted-bench` | Criterion benchmarks (`sdk/rust/docs/BENCHMARKS.md`). Not published, never a dependency | portable crates + criterion | no |
| `classrupted-wasm` (`sdk/rust/wasm`) | Standalone `wasm-bindgen = "=0.2.130"` JS/WASM bindings + ESM wrapper (`sdk/rust/wasm/js/index.mjs`); zero `.free()` class handles, plain JSON `Result` envelopes | `classrupted-sdk` + `wasm-bindgen` + `serde_json` | `wasm32-unknown-unknown` |
| `classrupted-fuzz` (`sdk/rust/fuzz`) | Standalone `cargo-fuzz` targets and stable corpus replay tests (`sdk/rust/docs/FUZZING.md`) | portable crates | no |

Rules (enforced by `protocol/tools/check-ip-boundary.mjs`, `tools/boundary/check.mjs`, and CI): one-way deps (graph below), no cycles; no `unsafe`; no `unwrap/expect/panic/indexing` in non-test code (workspace lints); no global mutable state; clock, RNG, storage, transport are **injected**; every limit is an explicit parameter with a protocol-default constant; no `std::time`/OS RNG in portable crates; no application, DB, runtime or transport assumptions. Planned-but-**proposed** crates (not created; add only when a consumer exists): `classrupted-state` (proposal/consent/reservation FSM), `classrupted-storage-api`, `classrupted-transport-api`.

```mermaid
flowchart LR
  types --> codec --> crypto
  types --> crypto
  codec --> core
  crypto --> core
  types --> core
  codec --> matching
  crypto -->|hash only| matching
  types --> matching
  types --> parser_api["parser-api (CRP-IP-001)"]
  core --> sdk
  matching --> sdk
  parser_api --> sdk
  sdk --> wasm["classrupted-wasm (standalone)"]
  types --> audit["audit (isolated)"]
  codec --> audit
  crypto --> audit
  audit --> verify["cr-verify (isolated)"]
  core --> conformance
  matching --> conformance
  parser_api --> conformance
```

## 2. Source-of-truth policy (no duplicate truth)

1. Normative prose: `protocol/specifications/` (`CR-PROTO-0001`–`0008`, `IP-BOUNDARY.md`, `OWNER-DECISIONS.md`; RFC 2119/8174 language).
2. Machine-readable: `protocol/schemas/` (9 JSON Schema 2020-12 files), `protocol/schemas/error-codes.json` (single error catalog; Rust `ErrorCode` is checked against it by a test), `protocol/state-machines/` (2 JSON state machines).
3. Executable truth: Rust reference + vectors in `protocol/test-vectors/` (manifest with sha256) and `sdk/rust/crates/classrupted-audit/tests/vectors/audit-evidence-v1.json`. Vectors derived from the existing TypeScript app are **differential oracles of verified current behaviour**, generated by `protocol/tools/vectorgen/` (read-only use of app code); app fixtures `tests/fixtures/federation/` are mirrored byte-for-byte and drift-checked.
4. When spec, TS code and vectors disagree: current verified TS behaviour wins for **matching** (no silent semantic change); the spec records the discrepancy under "Known divergences"; protocol-level decisions go to `protocol/specifications/OWNER-DECISIONS.md`. Never "fix" semantics silently.

## 3. Cross-cutting engineering contract

- TDD: failing test/vector first (red→green). Acceptance = vectors green + clippy `-D warnings` + fmt + `cargo test --locked --workspace --all-features` + doc tests + boundary checks.
- Determinism: JS string order is **UTF-16 code-unit** order; ids bounded in UTF-16 units; ordering/ties documented per spec.
- Errors: typed enums, stable string codes from `protocol/schemas/error-codes.json`; no stringly-typed errors.
- Resource limits: explicit and tested (size, depth, nodes, edges, expansion budget, time budget via injected clock).
- Secrets: synthetic fixtures only (RFC 8032 / repo golden seeds). Zeroize secret key material. Fail closed.
- Library API must be verified against the **pinned crate version** by compiling, not recalled (`ed25519-dalek` 3.x, `sha2` 0.11, `base64` 0.23).
- Proprietary-parser and verifier boundaries: public portable crates never depend on `classrupted-parser-api` (`protocol/specifications/IP-BOUNDARY.md`); `classrupted-audit` and `classrupted-verify` stay strictly isolated (`tools/boundary/rules.json`).

## 4. Ownership & Build Hygiene

Authoritative ownership is maintained in `docs/development/OWNERSHIP.json` (query with `node tools/inventory/ownership.mjs who <path>`):

- `rust-core`: `sdk/rust/crates/{classrupted-types,classrupted-codec,classrupted-crypto,classrupted-core,classrupted-sdk,classrupted-conformance,classrupted-bench}`, `sdk/rust/wasm`, `sdk/rust/fuzz`, workspace config and docs
- `matching`: `sdk/rust/crates/classrupted-matching`
- `parsing`: `sdk/rust/crates/classrupted-parser-api`
- `verification`: `sdk/rust/crates/classrupted-audit`, `sdk/rust/crates/classrupted-verify`
- `protocol-spec`: `protocol/`, `packages/protocol-port/`, `docs/protocol/`, `planning/compliance/`

Always set `CARGO_TARGET_DIR` outside the repository (e.g., `CARGO_TARGET_DIR=/tmp/classrupted-cargo-target`) so no build artifacts accumulate under `sdk/rust/`.

## 5. Qualification documents

| Doc | Content |
|---|---|
| `sdk/rust/AGENTS.md` | Compact scoped instructions and verification commands for agents |
| `sdk/rust/docs/COMPATIBILITY.md` | Measured platform, feature and MSRV matrix; what was executed vs type-checked only |
| `sdk/rust/docs/SECURITY.md` | Threat model, profile semantics, hardening notes, review findings |
| `sdk/rust/docs/AUDIT_REPORT.md` | Phase 5 security, constant-time, zeroization, and supply-chain audit findings |
| `sdk/rust/docs/FUZZING.md` | 9 cargo-fuzz targets, corpus policy, replay on stable |
| `sdk/rust/docs/BENCHMARKS.md` | Criterion benches, indicative numbers, method |
| `sdk/rust/docs/MIGRATION.md` | Application migration guide and breaking-change compatibility checklist |
| `protocol/conformance/README.md` | How to claim conformance (classes CC-1..CC-6) with `cr-conformance` |
| `protocol/conformance/blind/` | Spec-only reimplementations and their `SPEC-GAPS.md` |
