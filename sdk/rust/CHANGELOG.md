# Changelog

All notable changes to the ClassRupted Rust SDK (`sdk/rust/`) and standalone WebAssembly binding (`sdk/rust/wasm/`) are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to the `0.x` versioning policy in [`docs/COMPATIBILITY.md`](docs/COMPATIBILITY.md) §5 and protocol versioning rules in `protocol/specifications/CR-PROTO-0006-versioning-and-compatibility.md`.

> **Publication status:** **Draft / Unreleased.** No crate has been published to crates.io. All workspace crates and standalone crates (`classrupted-wasm`, `classrupted-fuzz`) carry `publish = false` pending owner licence and copyright decision **`OD-01`** (`protocol/specifications/OWNER-DECISIONS.md`).

## [0.1.0] — Unreleased (Draft)

### Added

- **Statement builders:** `classrupted-wasm/builders` (`buildListing`, `buildProfile`, `buildTombstone`, `publicHour`) builds the public payloads a relay accepts and reports every reason it would refuse them.

- **Pending tombstone cap (breaking):** `tombstone_effect` takes `PendingTombstones` counts and refuses, with `TombstoneError::PendingLimit` (`RATE_LIMITED`), to hold a tombstone for an unseen target over 50 per issuer or 1000 per tenant. The JSON and WASM input takes `issuerPending` and `tenantPending`, required when the target is unseen.

- **Relay client and JavaScript package:** `sdk/rust/wasm/js` is now the installable package `classrupted-wasm` (unpublished) with exports `.`, `./relay` and `./web`, and a `build` script that writes `dist/node` and `dist/web`. `sendRelayBatch` (`./relay`) posts a built batch to a relay inbox and returns a typed result, with injectable `fetch`, per-attempt timeout and bounded retry of repeatable failures. Quickstart in [`README.md`](README.md). The type declarations moved from `index.d.ts` to `index.d.mts`, and `loadNodeWasm()` defaults to `dist/node`.

- **Relay inbox batches:** `classrupted_core::request::sign_relay_batch` (`RelayBatch`, `SignedRelayBatch`, `RelayBatchError`) builds the canonical `{batchId, envelopes}` body and signs it with the RFC 9421 relay profile and `nonce = batchId`. WASM export `build_relay_batch`. The `ProtocolPort` adapters expose it, with the chain operations, as `ExtendedProtocolPort`.

- **Chain and replication rules (`CR-PROTO-0003` `CRP-ENV-070..073`):** `classrupted_core::chain` (facade `classrupted_sdk::chain`): verified chain links, placement (dedup, fork, anchor, next, backfill, reanchor, bounded gap buffer), drain, 24 h expiry with `chainGap`, chain audit, tombstone effects, the `createdAt` window and supersession. Pure and `no_std`, time injected. WASM exports `chain_decide`, `chain_drain`, `chain_expired`, `chain_verify`, `tombstone_effect`, `check_record_time`, `record_supersedes`. Vectors `protocol/test-vectors/federation/chain-order.json` (advisory suite `chain-order`). Delegation of `ext.signerKey` is still not checked (`OD-03`).

- **Workspace crates (`sdk/rust/crates/`, Rust edition 2021, MSRV `1.88`, `#![forbid(unsafe_code)]`, panic lints denied):**
  - `classrupted-types`: protocol limits (`Limits`), version constant (`PROTOCOL_VERSION`), and closed error catalog (`ErrorCode`, `FieldErrorCode`) drift-checked against `protocol/schemas/error-codes.json`.
  - `classrupted-codec`: strict RFC 8259 JSON parser (iterative container stack, duplicate-key rejection, depth bounds up to `ABSOLUTE_MAX_DEPTH = 256`, raw byte/UTF-16 cap checked before UTF-8 scan, `BomPolicy`), RFC 8785 JCS canonicalizer, and canonical unpadded base64url.
  - `classrupted-crypto`: injected `Hasher`, `Verifier`, `Signer`, and `Rng` traits; SHA-256 (`sha2 0.11.3`); `did:key` encode/decode; strict Ed25519 signing/verification (`ed25519-dalek 3.0.0`, `features = ["zeroize"]`) enforcing rules R1–R9 including explicit prime-order subgroup check (`is_torsion_free()`); opt-in strict `did:key` validation (`ed25519::validate_public_key_strict`, `public_key_from_did_strict`, `CRP-DID-006` / `KD-63` / `IR-010`) verified against 59 synthetic vectors (`protocol/test-vectors/crypto/did-key-strict.json`).
  - `classrupted-core`: signed canonical protocol envelope build, sign, and verify (VS01..VS12) with `Profile::Compat` and `Profile::Portable`, opt-in `VerifyOptions::strict_did_keys(bool)` and `SignOptions::strict_did_keys(bool)`, RFC 9530 `Content-Digest`, and RFC 9421 HTTP request signatures (`CR-PROTO-0008`).
  - `classrupted-matching`: bounded elementary barter cycle discovery (`CR-PROTO-0004`) and deterministic BlindMatch local candidate matcher (`CR-PROTO-0005`) with committed Unicode 17.0.0 case/ignorable/format tables (`protocol/tools/gen-rust-unicode-tables.mjs --check`) and optional `nfc` feature (`unicode-normalization`).
  - `classrupted-parser-api`: `no_std` trait contracts and synthetic test parser only (`CRP-IP-001`, zero parsing algorithms).
  - `classrupted-sdk`: semver facade crate (`std`, `ed25519`, `matching`, `parser-api`, `nfc` features), CRP-IP-004 host-side strict parser validation bridge (`run_and_validate_parser`, `validate_parse_outcome`, `ParseValidationError`, `ValidatedDocument`), and 4 standalone non-ClassRupted integration examples (`generic_signed_document`, `http_request_auth`, `custom_parser_pipeline`, `resource_exchange_matching`).
  - `classrupted-conformance`: `cr-conformance` CLI harness covering 18 suites (16 that belong to a class and the advisory `envelope-reasons` and `chain-order` suites; the profiled suites run once per profile, so a builtin run without `--suite all` is 21 non-advisory suite runs) plus external adapter execution (TypeScript, Python, WASM Node, WASM Browser).
  - `classrupted-bench`: Criterion benchmarks for codec, crypto, envelope, and matching paths.
- **Standalone WebAssembly binding (`sdk/rust/wasm/`, `classrupted-wasm`):**
  - `wasm-bindgen = "=0.2.130"` bindings exporting plain-JSON `Result` functions with zero exported class handles requiring `.free()` and zero throws/panics for protocol failures.
  - Ergonomic ESM wrapper (`sdk/rust/wasm/js/index.mjs`) and Node.js integration test suite (`sdk/rust/wasm/tests/node-wasm.test.mjs`).
- **Standalone fuzzing crate (`sdk/rust/fuzz/`, `classrupted-fuzz`):**
  - 9 libFuzzer targets plus stable `--no-default-features --release` corpus replay and security regression tests.
- **API evolution hardening (`AUD-11`):**
  - `#[non_exhaustive]` added to `UnknownErrorCode`, `BomPolicy`, `FieldIssue`, `PayloadPresence`, `ParseValidationError`, `MatchLimits`, `MatchOptions`, `MatchStats`, `MatchResult`, `CycleSuggestion`, `CycleScore`, `Truncation`, `LocalMatchOptions`, `LocalMatchSuggestion`, `Kind`, `Condition`, `Capabilities`, `ParseRequest`, `ParserInfo`, and `ParseLimits` (in addition to previously annotated error, policy, and envelope enums).
  - `Limits`, `ParseOptions`, `CanonOptions`, and `MatchEdge` remain intentionally literal-constructible in `0.1.0` and are tracked for pre-publication `0.2.0` review.

### Changed (Phase 5 and 6 follow-up to the merged protocol and SDK pull request)

No release exists, so none of this is a break of a published API; it is listed because it changes what a conformance claim or an error code means.

- **Conformance suites (claim-affecting):** the suite `ts-constants` is split. `ts-constants` stays in class CC-3 and checks the envelope constants (`MAX_PROTOCOL_ENVELOPE_BYTES`, `MAX_PROTOCOL_ENVELOPE_DEPTH`, `MAX_EXT_BYTES`, `MAX_CRIT_ITEMS`, `MAX_PAYLOAD_BYTES`, `ENVELOPE_FORMAT`) and every wire error code except `FEDERATION_REQUEST_SIGNATURE_INVALID`; the new suite `ts-constants-request` is in class CC-5 and checks `REQUEST_WINDOW_SEC`, `NONCE_TTL_SEC`, `RELAY_REQUEST_TAG` and that one code. Both read `crypto/ts-constants.json`; the adapter operations (`constants.get`, `errors.describe`) are unchanged. A CC-5 claim now needs `ts-constants-request`; a CC-3 claim no longer depends on request constants. Attempted cases on the builtin adapter: 29 and 2 (measured). A vector member that neither suite owns is an error.
- **Error order (`classrupted-core`):** an invalid locally built `Limits` (`max_depth` 0 or above 256, `max_envelope_bytes` 0) is reported as `INTERNAL` before the nesting guard in `verify_envelope`, `Envelope::to_canonical_json`, `cid_of`, `signing_bytes` and the payload guard of `sign_envelope` (CRP-SER-017 (1)); a hostile deep value no longer turns an options error into a depth error. `sign_envelope` with an invalid `max_depth` and an `ext` still reports `VALIDATION_FAILED` / `ext` (`OD-36`).
- **Builtin conformance adapter:** every integer option (`maxBytes`, `maxDepth`, `maxRawBytes`, base64 `max_bytes`, `expires_in_sec`) accepts an integer-valued number in float spelling (`1000.0`, `1e3`), as `ADAPTER-PROTOCOL.md` section 3 requires; fractional, negative, out-of-range, string and `null` values are still refused.
- **`Content-Digest` algorithm name** is matched ASCII case-insensitively instead of with the full Unicode lower-casing (verdict-identical for every scalar value; an exhaustive test pins it).
- **`classrupted-matching` API:** `MatchError::ts_message()` and `MatchError::ts_kind()` return `Option` (`None` for `MatchError::Internal`, which has no TypeScript counterpart). This differs from the earlier draft of the same unreleased `0.1.0`; all callers in the workspace were updated.
- **Documentation only (rustdoc, no behaviour change):** measured stack-overflow depths of hand-built `Value`s and the worst-case stack at depth 256 (`Value`, `ABSOLUTE_MAX_DEPTH`, `Limits::max_depth`); `generate_nonce` deliberately accepts an all-zero draw; `run_parser` does not catch panics; `MatchOptions::new` defaults are not clamped to a tightened `MatchLimits`; case folding of request methods and header names depends on the toolchain's Unicode tables (`KD-65`, `OD-35`).
- **Fuzz:** three regression inputs for the `parser_registry` oracle (`sleeper-*`) and a replay test that pins the depth-before-nodes-before-time order of `run_parser`.

### Verification

- Browser conformance adapter (`protocol/conformance/adapter-examples/wasm-browser/`): the `--target web` build answers 7,780 `cr-conformance` cases and the 59 strict `did:key` vectors inside Chromium, Firefox and WebKit under the PWA CSP plus `'wasm-unsafe-eval'`; CI now also runs the Node WASM conformance vectors.

### Security

- **`AUD-01` (zeroization):** `SecretSeed::generate` and `SecretSeed::from_slice` fill `seed.0` in place (removing unzeroized stack temporaries). `Ed25519Signer` wraps `Box<SigningKey>` and implements `zeroize::ZeroizeOnDrop`.
- **`AUD-02` (key validation, opt-in in `0.1.0`):** Added strict Ed25519 `did:key` decoding rejecting non-canonical, off-curve, small-order, and mixed-order/torsion keys (`CryptoError::DidInvalidPublicKey(VerifyFailure)` -> `FEDERATION_DID_UNSUPPORTED`). Default remains `false` in `0.1.0` pending `OD-29`.
- **`AUD-03` (bounded allocation):** `validate_ext` passes `max_bytes: Some(limits.max_ext_bytes.max(1))` to `canonicalize_bytes` and preserves `max_ext_bytes == 0` rejection.
- **`AUD-04` (DoS resilience):** Enforced `MAX_CONTENT_DIGEST_HEADER_BYTES = 16_384` in `verify_content_digest` and replaced per-lookup `to_lowercase()` allocations in `Request::header` and `digest.rs` with zero-allocation `eq_ignore_ascii_case`.
- **`AUD-07` (constant-time digest compare):** Replaced manual XOR-fold loop in `request/digest.rs` with `subtle::ConstantTimeEq::ct_eq`.
- **`AUD-08` (fail-fast bounds):** `classrupted-parser-api::run_checked` checks `limits.max_output_bytes` before UTF-8 validation.
- **`AUD-12` (path hardening):** `classrupted-conformance/src/manifest.rs` rejects `'\\'`, `':'`, and non-`Component::Normal` manifest paths.
- **`AUD-13` (hygiene):** Corrected `Ed25519Signer::from_seed` and `scalar_is_reduced` comments, switched `ed25519::sign` to `try_sign`, cleaned unused workspace manifest entries, moved test-only `classrupted-parser-api` deps to `[dev-dependencies]`, and resolved Clippy 1.100 `chunks_exact_to_as_chunks`.

### Known open items (owner decisions required before publication)

See `protocol/specifications/OWNER-DECISIONS.md` and `docs/AUDIT_REPORT.md` §8:

- **`OD-01`:** Licence and copyright holder (blocks publication; all crates remain `publish = false`).
- **`OD-08` / `AUD-10`:** Gregorian calendar validity check on `createdAt` in `Profile::Portable`.
- **`OD-20` / `AUD-12`:** `MatchEdge::receiver_offering_listing_cid` length bound.
- **`OD-29` / `AUD-05`:** Switching defaults from `Profile::Compat` and `strict_did_keys(false)` to `Profile::Portable` and `strict_did_keys(true)`.
- **`OD-30`:** Pinning `unicode-normalization = "=0.1.25"` (Unicode 17.0 NFC) vs retaining `0.1.26` (Unicode 18.0 NFC).
- **`OD-31` / `AUD-09`:** Signer-side and quoted-string strictness for RFC 9421 request signatures.
- **`OD-34` / `AUD-06`:** Reserving top-level `"__proto__"` across `CR-PROTO-0003`, Rust SDK, and TypeScript federation.
- **`OD-35`:** Whether request method and header-name case mapping becomes ASCII-only (`KD-65`; today it follows the toolchain's Unicode tables).
- **`OD-36`:** `INTERNAL` instead of `VALIDATION_FAILED` for `sign_envelope` with an invalid `max_depth` and an `ext`.
- **`OD-37`:** Iterative `Drop` (and `Clone`, `==`, `Debug`) for hand-built `Value`s, or a fallible builder.
- **External audit (`CR-PROTO-0007` §11):** Independent third-party cryptographic audit required prior to production deployment.
