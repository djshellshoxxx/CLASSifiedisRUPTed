# ClassRupted Protocol & Rust SDK — Versioned Interfaces, Compliance & Application Migration Guide

- **Document version:** 2026-12-20 (reconciled against `main` at `6217d5ad`)
- **Protocol specification set:** `CR-PROTO 0.1.0-draft` (`protocol/specifications/CR-PROTO-0001..0008`)
- **Wire envelope version:** `v = 1` (frozen by `CR-PROTO-0006` CRP-VER-020)
- **Rust SDK version:** `0.1.0` (`publish = false`, blocked on owner decision `OD-01`; gated patch staged)
- **Target audience:** ClassRupted Application Team (`apps/pwa`, `packages/protocol-port`, `packages/federation`, `packages/security`, `packages/mutiny`, `packages/blindmatch`, `packages/commerce`, `tools/cli`).

This document fulfills the mission handoff contract: it publishes the versioned Rust SDK interface surface, maps every application interface request (`IR-001`..`IR-019`) and open owner decision (`OD-01`..`OD-34`) to concrete migration actions, provides a step-by-step migration playbook from `legacy-ts` (`packages/protocol-port`) to the Rust SDK, and defines the mandatory breaking-change governance policy so no breaking change enters the protocol or SDK without documented compatibility analysis.

---

## 1. Versioned SDK Interface Matrix

### 1.1 Supported Version Axes (`CR-PROTO-0006`)

| Axis | Current Version | Stability Contract | Source of Truth |
| --- | --- | --- | --- |
| Protocol specification | `CR-PROTO 0.1.0-draft` | `0.x` draft; rule IDs never renumbered/reused (`CRP-VER-040`). `1.0.0` requires closing `OD-02`, `OD-05`, `OD-07`, `OD-10`. | `protocol/specifications/CR-PROTO-*.md` |
| Wire envelope version | `v = 1` (`PROTOCOL_VERSION = 1`) | **Frozen** (`CRP-VER-020`): member set, `cid` derivation, signing bytes `JCS(E - sig)`, strict Ed25519, `did:key`, limits, `ext` rules. Incompatible change requires `v = 2`. | `CR-PROTO-0003`, `CR-PROTO-0006` |
| Request signature profile | `classrup/relay-request/v1` | **Frozen** (`CRP-VER-029`): required components `@method`, `@target-uri`, `content-digest`, ±300 s window, 600 s nonce TTL. | `CR-PROTO-0008` |
| Error code catalogue | `protocol/schemas/error-codes.json` | **Append-only** (`CRP-VER-028`, `CTR-ERR-001` ERR-1): codes never removed, renamed, or re-meaninged. Drift-tested by `classrupted-types` and `classrupted-conformance`. | `protocol/schemas/error-codes.json` |
| Vector corpus | `protocol/test-vectors/manifest.json` | **16 files, 24,378 cases**, SHA-256 verified by `cr-conformance verify-manifest` and `protocol/tools/check-ip-boundary.mjs`. Never silently edited post-release (`CRP-VER-041`). | `protocol/test-vectors/manifest.json` |
| Rust SDK facade | `classrupted-sdk 0.1.0` | `0.y.z`: `y` may break Rust API, `z` is backwards compatible. **Only `classrupted-sdk` (and `classrupted-wasm` for JS/WASM hosts) is the semver-stable application entry point** (`COMPATIBILITY.md` §5). | `sdk/rust/crates/classrupted-sdk`, `sdk/rust/wasm` |

### 1.2 Per-Crate Stability & Feature Surface

| Crate | Facade Path (`classrupted_sdk::*`) | Stability Tier | `no_std` + `alloc` | Feature Gate | Public Surface Summary |
| --- | --- | --- | :---: | --- | --- |
| `classrupted-sdk` | crate root | **Primary App API** | Follows features | `default = ["std", "ed25519", "matching", "parser-api"]`; optional `nfc` | Re-exports all portable crates; declares semver compatibility. |
| `classrupted-wasm` | standalone (`sdk/rust/wasm`) | **Primary JS/WASM API** | `wasm32-unknown-unknown` | `ed25519`, `matching`, `parser-api`, `nfc` | 21 plain-JSON `Result` exports (`wasm-bindgen 0.2.130`), zero `.free()` class handles, zero throws/panics. |
| `classrupted-types` | `classrupted_sdk::types` | Internal (re-exported) | Yes (no alloc) | Always on | `PROTOCOL_VERSION`, `Limits`, `limits::*`, `ErrorCode`, `FieldErrorCode`. |
| `classrupted-codec` | `classrupted_sdk::codec` | Internal (re-exported) | Yes | Always on | `parse_strict[_bytes]`, `canonicalize[_bytes]`, `base64url`, `base64`, `Value`, `Object`, `BomPolicy`, `ABSOLUTE_MAX_DEPTH`. |
| `classrupted-crypto` | `classrupted_sdk::crypto` | Internal (re-exported) | Yes | Core always on; `ed25519` gated | `Hasher`/`Verifier`/`Signer`/`Rng`, `sha256[_base64url]`, `did_from_public_key`/`public_key_from_did[_strict]`, `SecretSeed`, `ed25519::{verify_strict, sign, validate_public_key_strict, Ed25519Signer, Ed25519Verifier}`. |
| `classrupted-core` | `classrupted_sdk::envelope` | Internal (re-exported) | Yes | Core always on; `ed25519` forwarded | `Envelope`, `EnvelopeDraft`, `sign_envelope`, `verify_envelope[_bytes/_text]`, `cid_of`, `signing_bytes`, `Profile`, `request::{sign_request, verify_request, build_signature_base, compute_content_digest, verify_content_digest, generate_nonce}`. |
| `classrupted-matching` | `classrupted_sdk::matching` | Internal (re-exported) | Yes | `matching` (default on); `nfc` (default off) | `cycle::{discover_cycles[_with], canonical_ring, cycle_key, MatchLimits, MatchOptions}`, `local::{match_local_candidates[_value], TextNormalizer, UnicodeNfc}`. |
| `classrupted-parser-api` | `classrupted_sdk::parser_api` | Internal (re-exported) | Yes | `parser-api` (default on) | `Parser`, `Registry`, `run_parser`, `ParseLimits`, `UntrustedDocument`, `Provenance`, `SyntheticParser`. **No real parsers.** |
| `classrupted-conformance` | *(not re-exported)* | CLI / QA only | No (`std`) | n/a | `cr-conformance` runner (built-in + stdio JSON-Lines adapter protocol). Never linked by apps. |
| `classrupted-bench` / `fuzz` | *(not re-exported)* | Internal QA only | No (`std`) | n/a | Criterion benchmarks and cargo-fuzz harness (`publish = false`). |

### 1.3 `#[non_exhaustive]` Evolution Contract

- **Already `#[non_exhaustive]`:** All error enums (`ErrorCode`, `FieldErrorCode`, `CodecError`, `CryptoError`, `VerifyFailure`, `Reason`, `VerifyStep`, `RequestReason`, `RequestOutcome`, `MatchError`, `LocalMatchError`, `ParseError`), core option/result structs (`VerifyOptions`, `SignOptions`, `EnvelopeDraft`, `VerifiedEnvelope`, `Request`, `ResolvedKey`, `SignRequestOptions`, `SignedRequestHeaders`, `VerifyRequestOptions`, `VerifiedRequest`), policy enums (`Profile`, `CreatedAtCheck`, `NotChecked`, `CreatedAtStatus`, `RequestProfile`, `KeyKind`), and Wave 2 additions (`UnknownErrorCode`, `BomPolicy`, `FieldIssue`, `PayloadPresence`, `ParseValidationError`, `MatchLimits`, `MatchOptions`, `MatchStats`, `MatchResult`, `CycleSuggestion`, `CycleScore`, `Truncation`, `LocalMatchOptions`, `LocalMatchSuggestion`, `Kind`, `Condition`, `Capabilities`, `ParseRequest`, `ParserInfo`, `ParseLimits`). Callers **must** construct option structs via their `::new()` / builder methods and include wildcard arms (`_ => ...`) when matching enums.
- **Pre-`0.2.0` / `1.0.0` action (`AUDIT_REPORT.md` `AUD-11`):** `Limits`, `ParseOptions`, `CanonOptions`, and `MatchEdge` remain literal-constructible in `0.1.0` (tracked for `0.2.0` pre-publication review). Application code should prefer `::PROTOCOL_DEFAULT` / `::default()` + struct-update syntax (`..Default::default()`) or helper constructors so adding `#[non_exhaustive]` before `1.0.0` causes minimal churn.

---

## 2. Protocol Compliance & Interface Request Status (`IR-001`..`IR-019`)

Cross-reference against `docs/protocol/INTERFACE_REQUESTS.md` and `protocol/HANDOFF.md` on `main` (`6217d5ad`):

| IR | Priority | Topic | SDK / Protocol Status | Application Team Action Required |
| --- | :---: | --- | --- | --- |
| **IR-001** | P1 | Normative strict Ed25519 | **Implemented & verified** in `classrupted-crypto` (R1–R9, cofactorless, `S < L`, canonical `A`/`R`, small-order `A`/`R`, torsion-free `A`; 354 verdicts + RFC 8032). | **Done on `main` (PR #215):** `packages/commerce/src/valuation/currency/snapshot.ts:71` now calls `ed25519VerifyStrict` (`IR-013`). |
| **IR-002** | P1 | Normative CID encoding (hex vs base64url) | **Specified** (`sha256-` + 43 base64url in `CR-PROTO-0003`); legacy hex CID documented in informative Annex A. **Blocked on `OD-02`.** | Decide `OD-02` (`OD-02-pwa-protocol-wire-cutover.patch` staged). `apps/pwa/src/protocol.ts` stays on `alpha-hex-cid`, and `alpha_backup/v1` + alpha signatures remain preserved read-only; migrate statements only by **re-signing** new canonical envelopes (`CRP-VER-032`), discriminated by CID length (`71` hex vs `50` base64url). |
| **IR-003** | P2 | Unified money bounds | Matching engine domain specified (30 digits, `^[A-Z]{3}$` in `CR-PROTO-0004`); admission vs engine gap tracked in `OD-26`. | Close `OD-26` and unify the 11 app-side money grammars (`TEMP_ADAPTERS.md` `T-06`). Tighten `packages/mutiny` admission to engine domain so one edge cannot DoS a batch. |
| **IR-004** | P2 | One error-code namespace | **Implemented & drift-tested:** `protocol/schemas/error-codes.json` is the single catalogue (`ErrorCode` in `classrupted-types`). | Replace untyped `Error('Invalid signature')` in `packages/federation/src/envelope.ts:136` when retiring alpha `T-02`; route app branching through `PortErrorCode` / `error-codes.json`. |
| **IR-005** | P2 | JCS edge semantics | **Implemented & verified:** strict RFC 8259 parser + RFC 8785 JCS (`classrupted-codec`, 5,163 ES6 double vectors + 719 strict JSON vectors, 0 diffs vs Node). | Retire duplicate canonicalizers (`TEMP_ADAPTERS.md` `T-04`, `OD-05`). |
| **IR-006** | P1 | Versioned vector corpus | **Implemented:** `protocol/test-vectors/manifest.json` (**16 files, 24,378 cases**, SHA-256 manifest, deterministic generators, `cr-conformance`). | Wire `cr-conformance` or `ProtocolPort` `runConformance` / `diffPorts` against the versioned corpus in CI. |
| **IR-007** | P1 | Async / `Result` / no-throw binding surface | **Implemented & merged on `main` (Rust + standalone WASM):** `classrupted-sdk` (`Result<T, E>`, `#![forbid(unsafe_code)]`, panic lints denied) and standalone **`sdk/rust/wasm` (`classrupted-wasm`)** exposing 21 plain-JSON `Result` functions with zero `.free()` class handles and zero throws/panics. | Wire `createRustSdkPort` in `packages/protocol-port` over `classrupted-wasm` (`legacy-ts` remains app default until `OD-02` cutover). |
| **IR-008** | P2 | Spec-only rules (`FED-8`, `FED-9`, `MNY-5`) | **Not implemented in SDK** (`OD-11`, `OD-24`): chain/dedup deferred to record layer; `MNY-5` is ranking-only (no exclusion). | Implement chain/dedup/revocation at record layer (vault/relay) before trusting `VerifiedEnvelope` as authorized (`CRP-ENV-043`). |
| **IR-009** | P2 | PWA CSP for WASM | `classrupted-wasm` compiles cleanly to `wasm32-unknown-unknown` without `eval`. PWA CSP unchanged on `main` while `apps/pwa/src/protocol.ts` stays on `alpha-hex-cid`. | Apply `OD-02-pwa-protocol-wire-cutover.patch` (adds `'wasm-unsafe-eval'`, never `'unsafe-eval'`, to `script-src` in `apps/pwa/index.html:8` and `tools/pages/package.mjs:9`) only upon `OD-02` cutover. |
| **IR-010** | P1 | Reject small-order / non-canonical keys at DID decode | **Implemented on `main` (`AUD-02` resolved; opt-in in `classrupted-core`):** `public_key_from_did_strict`, `VerifyOptions::strict_did_keys(true)`, `SignOptions::strict_did_keys(true)`, WASM `did_key_decode_strict` / `strictDidKeys`, 59 vectors in `crypto/did-key-strict.json`. | `classrupted-core` default stays `false` until `OD-29` (`OD-29-portable-default-and-strict-did.patch` staged); `classrupted-wasm` defaults `portable` profile / opt-in strict DID. |
| **IR-011** | P2 | No mutable global crypto hooks | **Satisfied by design in Rust SDK:** zero global state; `Hasher`/`Verifier`/`Signer`/`Rng`/clock/`NonceStore`/`KeyResolver` are injected. | App-side: `Object.freeze(federationCryptoOps)` in `packages/federation/src/protocol/signatures/envelope.ts:48`. |
| **IR-012** | P2 | Engine-independent async strict verify (mixed-order `R`) | **Not applicable to Rust SDK:** single pure strict verifier; cofactorless `[S]B = R + [k]A` + torsion-free `A` mathematically excludes mixed-order `R` (`AUDIT_REPORT.md` §4). | App-side: require `ed25519VerifyStrict` inside `ed25519VerifyStrictAsync` (`packages/security/src/cryptography/primitives.ts:616`). |
| **IR-013** | P2 | Commerce currency snapshot raw WebCrypto | **Fixed on `main` (PR #215):** `packages/commerce/src/valuation/currency/snapshot.ts:71` now calls `ed25519VerifyStrict` directly; no raw `crypto.subtle.verify` call remains. | None (verified on `main`). |
| **IR-014** | P1 | Top-level `__proto__` unsigned member (`KD-56`) | **TS `main` adopted `OD-34` Option B (PR #215)** (`FEDERATION_ENVELOPE_NOT_CANONICALIZABLE`, `reason: 'reserved_member'`). **PR #226 aligned vector expectations (`envelope-differential.json`) without resolving `OD-34`:** `classrupted-core` default still treats `__proto__` as an ordinary member covered by `cid`/`sig`, and all **9** `proto-top-level-*` vectors remain documented `non_reproducible` divergences (`KD-56`, `OD-34`). | `classrupted-wasm` keeps `rejectReservedProto` opt-in (`default: false`); `createRustSdkPort` opts in (`rejectReservedProto: true`) for `ProtocolPort` parity. Ratify `OD-34` to apply `OD-34-reserve-top-level-proto.patch` and regenerate the 9 vectors. |
| **IR-015** | P2 | Layering of `ProtocolPort` contract types | App-side architecture decision. | Move pure contract types (`port.ts`, `errors.ts`) to layer ≤ 1 (`tools/deps/deps.mjs`) so domain packages stop duplicating `Pick<ProtocolPort, ...>`. |
| **IR-016..018** | P2/P3 | `IdentityCryptoStage`, matrix test titles, `CODEOWNERS` | App-side cleanup / governance. | Remove unreachable `'import-public-key'`, update `LEGACY_UNTITLED` tests, add `CODEOWNERS` for compliance baselines/gates. |
| **IR-019** | P2 | BOM bytes & number lexemes (`1.0`, `1e0`) | **Decided in spec:** BOM rejected in `Profile::Portable`, stripped in `Profile::Compat` (`OD-29`). Number lexemes `1.0`/`1e0` accepted in both (`CRP-SER-008`; wire form is not unique, `cid`/`sig` cover JCS). | Always key dedup/caching/storage on `cid` (never raw received bytes, `CRP-SEC-077`). Select `Profile::Portable` for new integrations. |

---

## 3. Compatibility Impact of Open Owner Decisions (Blocking Cutover / Release)

Before cutting over production traffic from `legacy-ts` to the Rust SDK or publishing crates, the owner and application team must resolve these decisions (`protocol/specifications/OWNER-DECISIONS.md`). Concrete, verified `.patch` artifacts for `OD-01`, `OD-02`, `OD-29`, `OD-30`, `OD-31`, and `OD-34` are staged in `docs/development/cycles/20261219-rust-sdk-protocol-port/`:

| Decision | Impact on Migration | Compatibility Analysis & Required Action |
| --- | --- | --- |
| **OD-01** (Licence & copyright) | Blocks crate publication (`publish = false`) and SPDX headers. | Keep SDK vendored/path-referenced in monorepo until licence (`OD-01-license-and-publish.patch` stages an owner-selectable `Apache-2.0` placeholder), copyright holder, and `LICENSE`/`NOTICE` are ratified. |
| **OD-02** (Alpha vs canonical envelope) | **Blocks direct app ↔ SDK envelope interop.** `apps/pwa` currently signs and verifies the legacy alpha envelope (`packages/federation/src/envelope.ts`: 71-char hex `cid`, 1 MiB cap, 10 exact keys, `alpha_backup/v1`), while `classrupted-core` and `packages/protocol-port` implement the canonical envelope (50-char base64url `cid`, 256 KiB canonical cap, unknown top-level members signed). | Neither verifier accepts the other's format (fail-closed: `FEDERATION_CID_MISMATCH`). Keep `apps/pwa/src/protocol.ts` on `alpha-hex-cid` and `alpha_backup/v1` + alpha signatures preserved until `OD-02` sign-off (`OD-02-pwa-protocol-wire-cutover.patch` staged). Discriminate stored records by `cid` length (`71` hex vs `50` base64url), keep alpha read-only, and migrate statements only by **re-signing** new canonical envelopes (`CRP-VER-032`). |
| **OD-10 / OD-29** (`Profile::Compat` vs `Profile::Portable` + `strict_did_keys`) | `classrupted-core` currently defaults to `Profile::Compat` (strips leading UTF-8 BOM, wider `createdAt`, `seq > 2^53-1`, no signer-key match check at sign) and `strict_did_keys: false`. (`classrupted-wasm` already defaults to `Profile::Portable`.) | **Migration rule:** Pass `.profile(Profile::Portable)` and `.strict_did_keys(true)` explicitly on every new `VerifyOptions` and `SignOptions` call. Use `Profile::Compat` *only* for legacy-TS corpus parity, and never mix `Compat` and `Portable` verifiers on the same trust decision without keying dedup on `cid` (`CRP-SEC-077`). `OD-29-portable-default-and-strict-did.patch` is staged to flip `classrupted-core` defaults before `1.0.0`. |
| **OD-30** (`nfc` feature Unicode 18 vs 17) | `classrupted-matching` embeds Unicode 17.0 tables for lowercase/`Cased`/`Case_Ignorable`/`Cf`, while feature `nfc` pulls `unicode-normalization 0.1.26` (Unicode **18.0.0**). | Differs from Node 22 / Unicode 17.0 oracle only on sequences containing 34 newly assigned combining marks (`OWNER-DECISIONS.md` OD-30). Apps requiring bit-exact Node 22 NFC parity inject a custom `TextNormalizer` (e.g., JS `String.prototype.normalize('NFC')` across WASM) or apply `OD-30-unicode17-nfc-pin.patch` (`=0.1.25`) + lockfile/inventory refresh upon sign-off. |
| **OD-31** (Signer-side strictness) | `sign_request` currently mirrors TS by not bounding emitted `Signature-Input` to 4096 UTF-16 units (`KD-58`) or validating RFC 9110 HTTP method tokens (`KD-61`). | Keep `keyid` short and use `generate_nonce` (22 chars). Applying `OD-31-signer-strictness.patch` rejects oversized headers and invalid HTTP methods at sign time (fail-closed; breaks only callers emitting already-unverifiable requests). |
| **OD-34** (Top-level `__proto__`) | TS `main` adopted Option B in PR #215 (`FEDERATION_ENVELOPE_NOT_CANONICALIZABLE`, `reason: 'reserved_member'`); PR #226 aligned vector annotations without changing `classrupted-core`. `classrupted-core` default still accepts a signed `__proto__` (and rejects unsigned append with `FEDERATION_CID_MISMATCH`); 9 `proto-top-level-*` vectors remain documented `non_reproducible` divergences. | `classrupted-wasm` keeps `rejectReservedProto` opt-in (`default: false`); `createRustSdkPort` opts in (`rejectReservedProto: true`) so `diffPorts` reports 0 diffs against `legacy-ts`. Apply `OD-34-reserve-top-level-proto.patch` and regenerate the 9 vectors once `OD-34` is ratified. |
| **OD-03 / OD-11** (Delegation, revocation, chains, dedup) | `VerifiedEnvelope::not_checked()` explicitly reports `ChainPosition`, `Dedup`, `Delegation`, and `Revocation` as **unchecked**. | App/record layer **must** verify `verified.signer_key == verified.author` (or check a device delegation), enforce `cid` dedup, check key revocation, and enforce `createdAt` skew/maxAge before displaying any envelope as authorized (`CRP-ENV-043`, `CRP-SEC-024`). |

---

## 4. Step-by-Step Migration Playbook (`legacy-ts` -> Rust SDK)

This playbook aligns with `docs/protocol/SDK_INTEGRATION.md` (Stages 1–7) and `packages/protocol-port/README.md`.

### Path A: Native Rust Services / CLI / Relays (Available Today)

Native Rust hosts (relays, verification workers, CLI tools) can integrate `classrupted-sdk` directly today (path dependency while `publish = false`):

1. **Depend on the facade crate only** (`classrupted-sdk`), enabling only needed features:
   ```toml
   [dependencies]
   classrupted-sdk = { path = "sdk/rust/crates/classrupted-sdk", default-features = false, features = ["std", "ed25519", "matching"] }
   ```
   For `no_std` + `alloc` targets, drop `"std"`. For local matching NFC without a host normalizer, add `"nfc"` (reviewing `OD-30`).
2. **Pin `Profile::Portable` and `strict_did_keys(true)` explicitly** on all new envelope calls:
   ```rust
   use classrupted_sdk::crypto::ed25519::Ed25519Verifier;
   use classrupted_sdk::envelope::{verify_envelope_bytes, Profile, VerifyOptions};

   let opts = VerifyOptions::new(now_ms)
       .profile(Profile::Portable)
       .strict_did_keys(true);
   let verified = verify_envelope_bytes(wire_bytes, &opts, &Ed25519Verifier)?;
   // Enforce record-layer obligations (not checked by signature layer):
   let signer_is_author = verified.signer_key == verified.author;
   ```
3. **Wire all host-injected collaborators** (zero ambient authority):
   - **CSPRNG (`Rng`):** OS CSPRNG (`getrandom`) for `SecretSeed::generate` and `request::generate_nonce`. Never pass a deterministic RNG in production (`CRP-SEC-051`).
   - **Canonical `target_uri`:** Pass the service's own configured canonical URI (`https://relay.example/fed/v1/inbox`), **never** reconstructed from `Host` / `X-Forwarded-Host` (`CRP-SIG-043`, `SECURITY.md` #3).
   - **Durable atomic `NonceStore`:** Key on the `(keyid, nonce)` tuple or composite primary key (**never** `"{keyid}:{nonce}"`), enforce atomic check-and-insert, bound capacity, and fail closed (`Err(NonceStoreError)` -> `DEPENDENCY_UNAVAILABLE`) when full or unreachable (`CRP-SIG-061..062`, `SECURITY.md` #4).
   - **Never loosen `Limits`:** `Limits::PROTOCOL_DEFAULT` is the ceiling for untrusted peers (`CRP-LIM-008`).
   - **Untrusted parser outputs:** Re-parse `ParseOutcome::document().json()` with `classrupted_sdk::codec::parse_strict_bytes` before trusting or signing (`CRP-IP-004`), and run untrusted third-party parsers behind OS process / WASM isolation (`CRP-IP-007`).

### Path B: Browser PWA & Node App via `ProtocolPort` + WASM Adapter (`classrupted-wasm`)

`sdk/rust/wasm` (`classrupted-wasm`, Stage 4) is merged on `main`, exposing 21 plain-JSON `Result` functions (`sdk/rust/wasm/js/index.mjs`) with zero exported struct handles (zero `.free()`) and zero throws/panics. `packages/protocol-port` binds it through `createRustSdkPort` (`rust-sdk-wasm`), while `legacy-ts` remains the default app adapter and `apps/pwa/src/protocol.ts` remains on `alpha-hex-cid` until `OD-02` cutover:

1. **WASM boundary contract (`sdk/rust/wasm`, implemented on `main`):**
   - Depends on `classrupted-sdk` with `default-features = false, features = ["ed25519", "matching", "parser-api", "nfc"]`, building cleanly to `wasm32-unknown-unknown` for `--target nodejs` and `--target web`.
   - Passes only plain JSON strings, numbers, and `Uint8Array` slices across the boundary (no exported struct handles requiring manual `.free()`).
   - Never panics/traps on untrusted input (`{"ok":true,"value":...}` / `{"ok":false,"error":...}`).
2. **`ProtocolPort` adapter (`packages/protocol-port`, `createRustSdkPort`):**
   - `info()` -> `{ implementation: 'rust-sdk-wasm', protocolVersion: 1, sdkVersion: '0.1.0' }`.
   - **Error mapping table (one table, fail-closed to `PORT_INTERNAL`):**

| Rust SDK Error (`EnvelopeError` / `CodecError` / `CryptoError`) | `PortErrorCode` | Notes |
| --- | --- | --- |
| `ErrorCode::FedSignatureInvalid` / `CryptoError::VerificationFailed(_)` / `CryptoError::InvalidEncoding` | `PORT_SIGNATURE_INVALID` | Never expose diagnostic `VerifyFailure` / `step` to remote callers. |
| `ErrorCode::FederationCidMismatch` | `PORT_CID_MISMATCH` | Covers both malformed `cid` (VS09) and recompute mismatch (VS10). |
| `ErrorCode::UnsupportedSchemaVersion` | `PORT_UNSUPPORTED_VERSION` | `v != 1` (VS04). |
| `ErrorCode::FederationDidUnsupported` / `CryptoError::{InvalidDid, DidUnsupportedCodec, DidNonCanonical}` | `PORT_DID_UNSUPPORTED` | `did_key_decode_strict` / `strictDidKeys` enforces strict curve-point validation (`IR-010`). |
| `ErrorCode::ValidationFailed` (on `verifyEnvelope`) | `PORT_EXT_REJECTED` | Wire-side `ext` / `ext.crit` violation (VS03). |
| `ErrorCode::ValidationFailed` (on `signEnvelope`) | `PORT_INVALID_INPUT` | Caller-built draft `ext` violation (`packages/protocol-port/src/errors.ts:79`). |
| `ErrorCode::FederationEnvelopeNotCanonicalizable` + `Reason::{RawTooLarge, CanonicalTooLarge, DepthExceeded}` or `CodecError::{RawInputTooLarge, CanonicalTooLarge, DepthExceeded}` | `PORT_LIMIT_EXCEEDED` | Refines overloaded legacy code per `LEGACY_CODE_MAP`. |
| `ErrorCode::FederationEnvelopeNotCanonicalizable` at `VS01` (syntax, UTF-8, BOM, dup key, lone surrogate, non-finite) | `PORT_NOT_CANONICAL` | Wire parse failure on `verifyEnvelope`. |
| `CodecError::{NonFiniteNumber, DepthExceeded, ...}` on in-memory `canonicalize`/`cidOf`/`signEnvelope` | `PORT_CANONICALIZATION_FAILED` (or `PORT_LIMIT_EXCEEDED` for depth/size) | Snapshot JS value once (`snapshot.ts`) before crossing WASM boundary to prevent Proxy/getter TOCTOU. |
| `ErrorCode::FederationEnvelopeNotCanonicalizable` at `VS02`/`VS04`/`VS05` (not object, bad member shape/range) or own `__proto__` (`rejectReservedProto: true`) | `PORT_ENVELOPE_INVALID` | Adapter opts into `rejectReservedProto: true` for `ProtocolPort` parity until `OD-34` closes. |
| Wrong argument type, non-32-byte `secretKey`, unknown draft top-level keys | `PORT_INVALID_INPUT` | Validated on JS wrapper before WASM call. |
| Any unmapped code / `ErrorCode::Internal` / WASM trap | `PORT_INTERNAL` | Fail closed; never a protocol verdict. |

   - **Contract pins the `rust-sdk-wasm` adapter preserves:**
     - `signerIsAuthor = (verified.signer_key === verified.author)`.
     - Deep-freeze returned `SignedEnvelope` and `PortVerifiedEnvelope` (`Object.freeze` recursively); never mutate caller inputs; return freshly allocated `Uint8Array`s (no output aliasing).
     - `signEnvelope` uses `Profile::Compat` ONLY if matching the `legacy-ts` pin that cross-key signing succeeds (`packages/protocol-port/README.md` §"cross-key behaviour"), OR updates that port contract pin together with `OD-29` (`Profile::Portable` rejects cross-key signing).
     - Opts into `rejectReservedProto: true` (`OD-34`) and refuses unknown draft keys on `signEnvelope`.
     - Re-hydrates `PortVerifiedEnvelope.envelope` from the SDK's verified canonical JSON (`to_canonical_json`), never from a separate re-parse of `raw`.
3. **Differential & Mutation Qualification Gate (Stage 4 exit):**
   - `runConformance(rustSdkPort, corpus, { expectedCorpusDigest: COMMITTED_CORPUS_DIGEST })` -> `totals.failed === 0`.
   - `diffPorts(createLegacyTsPort(), rustSdkPort, corpus)` -> `[]` (zero diffs across all 319 comparisons).
   - Every mutant in `PORT_MUTANTS` (all 50) must still be caught by `runConformance`.
4. **PWA Packaging & CSP Update (Stage 5 — gated on `OD-02`):**
   - Apply `docs/development/cycles/20261219-rust-sdk-protocol-port/OD-02-pwa-protocol-wire-cutover.patch` upon owner `OD-02` sign-off to wire `apps/pwa/src/protocol.ts` to `protocol-b64url-cid` (keeping alpha hex-CID fallback read-only) and add `'wasm-unsafe-eval'` to `script-src` in `apps/pwa/index.html:8` and `tools/pages/package.mjs:9` (never `'unsafe-eval'`), along with packaging tests and bundle-size measurement (`IR-009`).
5. **Shadow Mode & Cutover (Stages 6–7 — post-`OD-02`):**
   - Run `rust-sdk-wasm` in shadow mode behind a feature flag on `verifyEnvelope`, logging only mismatch counts and error codes (never payloads, keys, or raw bytes; `CRP-SEC-075`, `CRP-SEC-086`).
   - After zero shadow mismatches across one release window, switch default at the composition root (`vault` / `apps/pwa`), keep `legacy-ts` as rollback for one release, keep `alpha_backup/v1` and stored alpha hex-CID records readable, then retire temporary adapters (`TEMP_ADAPTERS.md` removal order `T-10 -> T-06/T-07 -> T-02/T-12/T-09 -> T-04/T-05 -> T-01`).

---

## 5. Breaking-Change Governance & Compatibility Policy

To prevent breaking changes from being introduced without documented compatibility analysis (`CR-PROTO-0006` CRP-VER-020..042):

### 5.1 What Counts as a Breaking Change

| Layer | Breaking Change (Requires Compatibility Analysis + Decision Record) | Non-Breaking Change (Compatible) |
| --- | --- | --- |
| **Wire format (`v = 1`)** | Any change altering which byte strings verify, what `cid` an envelope computes, signed bytes `M`, `did:key` syntax, strict Ed25519 reject set, `ext` limits, or RFC 9421 signature base (`CRP-VER-020`). **Requires `v = 2`**, never a patch of `v = 1`. | Tightening a `Proposed` rule accepted via `OWNER-DECISIONS.md` before `1.0.0` with updated vectors and KD closure; adding optional payload fields within a statement major (`CRP-VER-026`). |
| **Error catalogue** | Removing, renaming, re-meaning, or changing HTTP status/retryability of a published code in `protocol/schemas/error-codes.json` (`CRP-VER-028`). | Appending a new error code or diagnostic reason slug. |
| **Rust SDK public API (`classrupted-sdk`)** | Removing/renaming public items; changing function/trait signatures; adding fields to exhaustive public structs or variants to exhaustive enums; raising MSRV without policy approval (`OD-06`); changing default `Profile` (`Compat -> Portable`, `OD-29`). | Adding fields/variants to `#[non_exhaustive]` types; adding new optional Cargo features; internal refactors in leaf crates that preserve `classrupted-sdk` re-exports and behavior. |
| **Matching determinism** | Changing ranking order, tie-breakers, UTF-16 sorting, `cycleKey`/`inputHash` encoding, or Unicode 17.0 case-folding tables (`OD-21`, `OD-23`). | Performance optimizations that preserve bit-exact output on all 806 cycle and 579 local vectors. |

### 5.2 Mandatory Pre-Merge Compatibility Gate

No pull request introducing a breaking wire, behavioral, or `classrupted-sdk` API change may merge without ALL of the following:

1. **Written Compatibility Analysis:** Document the exact delta, affected callers/stored records, wire-version impact (`v = 1` vs `v = 2`), rollback path, and deprecation timeline (minimum **180 days** for deprecated wire versions/statement majors/profiles per `CRP-VER-030`, with stored signed records remaining verifiable indefinitely).
2. **Decision Record:** Close the corresponding `OD-nn` in `protocol/specifications/OWNER-DECISIONS.md`, record the decision in `DECISIONS.md` / `ADR-nnnn`, and update the affected `CR-PROTO-*` rule IDs and KD table.
3. **Versioned Vector Update & Drift Check:** Never mutate released vectors silently (`CRP-VER-041`). Regenerate affected vectors deterministically, update `protocol/test-vectors/manifest.json`, and pass `cr-conformance run --builtin` plus `protocol/tools/check-vector-drift.sh`.
4. **SDK & Port Differential Verification:** Pass `cargo test --locked --workspace --all-features`, `cargo clippy --locked --workspace --all-targets --all-features -- -D warnings`, `cargo test --manifest-path sdk/rust/fuzz/Cargo.toml --locked --no-default-features --release`, `node --test sdk/rust/wasm/tests/node-wasm.test.mjs`, and `runConformance` + `diffPorts` with 0 unexplained diffs.
5. **Changelog & Semver Bump:** Record deprecations and breaking changes in `sdk/rust/CHANGELOG.md` (unreleased `0.1.0` draft pending `OD-01`) with the appropriate `0.y.0` (pre-1.0) or `MAJOR.0.0` (post-1.0) version bump on `classrupted-sdk`.

### Environment Disclosures
- Context7 MCP is unavailable in this environment; Matt Pocock / Engineering Suite skills are not present in the installed skill catalog; Trail of Bits `audit-context-building` and `differential-review` skills are not separately installed.
