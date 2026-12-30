# Rust SDK -> `ProtocolPort` Milestone: Branch Reconciliation & Owner-Gated Patches

- **Baseline `origin/main` SHA:** `6217d5ad297f600c0f5d3b4ba9e2d8e87f2efecf` (`Merge pull request #233 from djshellshoxxx/team-fix/phase5-fuzz`)
- **Snapshot Date:** 2026-12-20 UTC
- **Scope:** Reconcile surviving December 2026 SDK/protocol branches against `main`, refresh stale status documentation, and stage verified, owner-gated `.patch` artifacts for `OD-01`, `OD-02`, `OD-29`, `OD-30`, `OD-31`, and `OD-34` without applying unapproved breaking changes on `main`.

---

## 1. SHA-Pinned Branch Reconciliation (`6217d5ad`)

All open PRs (`0`) and recent closed unmerged PRs (`0`) were checked on GitHub. Every surviving December 2026 SDK, protocol, conformance, and CI branch on `origin` has **`ahead = 0`** against `main` (`6217d5ad`); no unmerged branch on `origin` contains diffs under `sdk/`, `protocol/`, `packages/protocol-port/`, `docs/protocol/`, `.github/workflows/rust-sdk.yml`, or `.github/workflows/protocol-compliance.yml`.

| Branch | Head SHA | Ahead of `main` | Behind `main` | Disposition |
|---|---:|---:|---:|---|
| `origin/claude/protocol-rust-sdk-20261216` | `897f5960` | 0 | 162 | Fully merged into `main` |
| `origin/team-a/rust-wasm-sdk` | `9cfb1cf2` | 0 | 78 | Fully merged into `main` |
| `origin/team-a/conformance-vectors` | `3117c5c2` | 0 | 77 | Fully merged into `main` |
| `origin/team-a/protocol-compliance` | `44343270` | 0 | 75 | Fully merged into `main` |
| `origin/team-a/rust-sdk-ci-nostd` | `af69a9d2` | 0 | 66 | Fully merged into `main` |
| `origin/team-a/conformance-slice2` | `d952c8d5` | 0 | 57 | Fully merged into `main` |
| `origin/team-a/protocol-slice2` | `15d6ecb0` | 0 | 56 | Fully merged into `main` |
| `origin/team-a/kd56-vector-alignment` | `b6eff62c` | 0 | 34 | Fully merged into `main` (PR #226) |
| `origin/fix/rust-ci-win-cross` | `1283dc6f` | 0 | 30 | Fully merged into `main` (PR #225) |
| `origin/nodata/charming-dijkstra-rn51bi` | `863ba46c` | 0 | 152 | Fully merged into `main` |
| `origin/nodata/compassionate-ride-93tgkd` | `c403c8bb` | 0 | 185 | Fully merged into `main` |

Older November 2026 branches (`codex/classrup-*`, `claude/bold-mccarthy-qklhl6`, etc.) belong to unrelated storage/UI/Stage-3 draft lanes with zero diffs in the SDK/protocol paths and are left untouched.

### Recent Key Merges on `main`
- **PR #215 (`2ef19c74`):** Adopted `OD-34` Option B (`reserved_member` for own top-level `__proto__`) in `packages/federation/src/protocol/signatures/envelope.ts`, fixed `IR-013` (`packages/commerce/src/valuation/currency/snapshot.ts:71` uses `ed25519VerifyStrict`), and landed W4 R2 / W8 hardening.
- **PR #225 (`390d39c9`):** Pinned LF endings for vector fixtures and split `i686` cross-execution in Rust CI.
- **PR #226 (`72e0bf53`):** Aligned the `KD-56` / `OD-34` vector expectations in `protocol/test-vectors/federation/envelope-differential.json` with PR #215 (did **not** resolve `OD-34` in `classrupted-core` — the 9 `proto-top-level-*` vectors remain documented `non_reproducible` divergences).
- **PR #233 (`6217d5ad`):** Added Phase 5 fuzz/property tests and fixed `sortMessagesForDisplay` tiebreaker (`main` HEAD).

---

## 2. What Is Unblocked Now vs. Owner-Gated

- **Unblocked in this milestone (no owner decision required):**
  - Implementing `createRustSdkPort` in `@classrup/protocol-port` backed by `sdk/rust/wasm` (`classrupted-wasm`), while keeping `legacy-ts` as the application default and keeping `apps/pwa/src/protocol.ts` on `alpha-hex-cid`.
  - Adding opt-in `rejectReservedProto` (default `false`) in `classrupted-wasm` so `createRustSdkPort` can opt into `rejectReservedProto: true` for exact `ProtocolPort` / `legacy-ts` parity without changing `classrupted-core` defaults.
  - Refreshing stale documentation against `6217d5ad` (`16` vector files / `24,378` cases, `0` open PRs, `sdk/rust/` and `sdk/rust/wasm` merged on `main`, `IR-013` and `IR-014` fixed on TS `main`).
  - Maintaining all `IP-BOUNDARY.md` invariants (zero tracked `.wasm`/`.node` binaries under `protocol/` or `sdk/rust/`, `classrupted-parser-api` dependency closure strictly `[classrupted-types]`, `alpha_backup/v1` and alpha hex-CID records preserved read-only).
- **Blocked on owner sign-off (staged as `.patch` files below, NOT applied on `main`):**
  - `OD-01`, `OD-02`, `OD-29`, `OD-30`, `OD-31`, `OD-34`.

---

## 3. Decision-Ready Owner Blocker Table & Patch Index

Every patch below applies cleanly onto `main` (`6217d5ad`) via `git apply --check`. Do **not** apply any patch until its corresponding `OD-*` decision is closed in `protocol/specifications/OWNER-DECISIONS.md` and `DECISIONS.md`.

| Decision | Patch File | Unblocked Today | What the Patch Activates | Affected Files / Tests / Vectors | Rollback Path |
|---|---|---|---|---|---|
| **OD-01** Licence, copyright holder & crates.io publication | [`OD-01-license-and-publish.patch`](./OD-01-license-and-publish.patch) | Path/monorepo usage of `sdk/rust` with `publish = false`; `cargo-deny` treats private crates as exempt. | Sets `license = "Apache-2.0"` (**owner-selectable placeholder** — replace with chosen SPDX expression, add `LICENSE`/`NOTICE`/copyright holder) in `sdk/rust/Cargo.toml` and `sdk/rust/wasm/Cargo.toml`, removes `publish = false` on the 7 portable publishable workspace crates (`types`, `codec`, `crypto`, `core`, `matching`, `parser-api`, `sdk`), and keeps `publish = false` on `classrupted-bench`, `classrupted-conformance`, and `classrupted-wasm`. | `sdk/rust/Cargo.toml`, `sdk/rust/crates/*/Cargo.toml`, `sdk/rust/wasm/Cargo.toml`. **Follow-up on sign-off:** add `LICENSE` / `NOTICE` / SPDX headers, create `CHANGELOG.md` entries, and update `protocol/tools/check-ip-boundary.mjs` (`od-01-publish-false` check) so publishable crates are permitted. | `git apply -R` (reverts `publish = false` before any crates.io upload; published crates.io versions cannot be deleted). |
| **OD-02** Alpha hex-CID -> canonical base64url-CID PWA cutover (`IR-002`, `IR-009`) | [`OD-02-pwa-protocol-wire-cutover.patch`](./OD-02-pwa-protocol-wire-cutover.patch) | `apps/pwa/src/protocol.ts` runs `alpha-hex-cid`; `apps/pwa/src/protocol-port-wire.ts` tests `protocol-b64url-cid` in isolation; CSP has no `'wasm-unsafe-eval'`. | Switches `apps/pwa/src/protocol.ts` `appProtocol` to `createAppProtocol({ wire: 'protocol-b64url-cid' })` while keeping `alphaEnvelopeVerifier` / `verifyAlphaReadOnly` exported read-only for alpha hex-CID records (`alpha_backup/v1` and stored hex-CID records untouched); adds `'wasm-unsafe-eval'` to `script-src` in `apps/pwa/index.html` and `tools/pages/package.mjs`. | `apps/pwa/src/protocol.ts`, `apps/pwa/index.html`, `tools/pages/package.mjs`. **Follow-up on sign-off:** switch `createAppProtocolPort()` in `protocol-port-wire.ts` from `createLegacyTsPort()` to `createRustSdkPort()`, add CID-discriminated (`71` hex vs `50` base64url) re-sign migration, and update `tests/integration/pwa-protocol-{bundle,seam,equivalence}.test.ts` (which intentionally assert the pre-cutover `alpha-hex-cid` bundle/wire). | `git apply -R` (restores `alpha-hex-cid` live binding and strict `'self'` CSP; stored canonical records remain readable via `protocol-port-wire.ts`). |
| **OD-29** `Profile::Portable` & `strict_did_keys: true` defaults | [`OD-29-portable-default-and-strict-did.patch`](./OD-29-portable-default-and-strict-did.patch) | Callers can opt into `.profile(Profile::Portable)` and `.strict_did_keys(true)` explicitly (already the default in `classrupted-wasm`). | Flips `Profile::default()` from `Compat` to `Portable`, and changes `VerifyOptions::new` and `SignOptions::default`/`new` in `classrupted-core` to `Profile::Portable` + `strict_did_keys: true`. | `sdk/rust/crates/classrupted-core/src/policy.rs`. **Follow-up on sign-off:** update tests that explicitly assert old defaults (`classrupted-core/tests/hardening.rs` `compat_is_the_default_...` & `strict_did_keys_defaults_false_...`, `classrupted-core/tests/envelope.rs` L270 cross-key sign test, `sdk/rust/fuzz/tests/replay.rs` BOM test) to pass `Profile::Compat` / `strict_did_keys(false)` explicitly. | `git apply -R` (restores `Compat` and `strict_did_keys: false` defaults; callers passing explicit options are unaffected). |
| **OD-30** Unicode 17.0 NFC dependency pin (`nfc` feature) | [`OD-30-unicode17-nfc-pin.patch`](./OD-30-unicode17-nfc-pin.patch) | Hosts needing exact Unicode 17.0 NFC inject a custom `TextNormalizer` (e.g., JS `String.prototype.normalize('NFC')`); `unicode-normalization 0.1.26` (Unicode 18.0) stays documented for the 34 new combining marks. | Pins `unicode-normalization = "=0.1.25"` in `sdk/rust/Cargo.toml` and `sdk/rust/crates/classrupted-matching/Cargo.toml`, and updates the tripwire test in `sdk/rust/crates/classrupted-matching/tests/local_vectors.rs` from `(18, 0, 0)` to `(17, 0, 0)`. | `sdk/rust/Cargo.toml`, `sdk/rust/crates/classrupted-matching/Cargo.toml`, `sdk/rust/crates/classrupted-matching/tests/local_vectors.rs`. **Follow-up on sign-off:** run `cargo update -p unicode-normalization --precise 0.1.25` in `sdk/rust`, `sdk/rust/wasm`, and `sdk/rust/fuzz` to refresh `Cargo.lock` files, update `protocol/schemas/third-party-inventory.json` (checked by `check-ip-boundary.mjs`), and update `sdk/rust/crates/classrupted-matching/src/local/text.rs` / `README.md`. | `git apply -R` + `cargo update -p unicode-normalization --precise 0.1.26` and inventory restore. |
| **OD-31** Request signer strictness (`CRP-SIG-074`, `CRP-SIG-075`) | [`OD-31-signer-strictness.patch`](./OD-31-signer-strictness.patch) | `verify_request` already enforces `MAX_SIGNATURE_INPUT_HEADER_BYTES` (4096 UTF-16 units); `sign_request` matches TS oracle by not rejecting >4096 or non-token methods. | Enforces `Signature-Input` <= 4096 UTF-16 code units (`CRP-SIG-074`, `KD-58`) and RFC 9110 `token` HTTP method (`CRP-SIG-075`, `KD-61`) at sign time in `classrupted-core::request::sign_request` (`FEDERATION_REQUEST_SIGNATURE_INVALID`, no reason). All 61 existing `sign` vectors in `rfc9421-differential.json` still pass. | `sdk/rust/crates/classrupted-core/src/request/sign.rs`. **Follow-up on sign-off:** update `sdk/rust/crates/classrupted-core/tests/hardening.rs` `sign_request_signs_a_signature_input_its_own_verifier_refuses` (which currently pins emitting 4097-char headers), mirror the same checks in `packages/federation/src/protocol/signatures/http-sig.ts` (`OD-31` Option B), and promote `CRP-SIG-074`/`075` from `Proposed`. | `git apply -R` (restores TS parity at sign time; `verify_request` remains strict). |
| **OD-34** Reserve top-level `__proto__` (`KD-56`, `IR-014`) | [`OD-34-reserve-top-level-proto.patch`](./OD-34-reserve-top-level-proto.patch) | TS `main` (PR #215) and `ProtocolPort` (incl. `createRustSdkPort` via opt-in `rejectReservedProto: true`) reject own top-level `__proto__`; `classrupted-core` keeps ordinary-member behavior. | Rejects own top-level `"__proto__"` in `classrupted-core` (`Envelope::from_parsed`, `verify_from_vs04`, `cid_of_object`, `signing_bytes_of_object`) with `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE` (`Reason::ReservedMember => "reserved_member"`), and adds `reserved_member` to `protocol/schemas/error-codes.json` and `error-response.schema.json`. Nested `__proto__` inside `payload` / `ext` stays allowed. | `sdk/rust/crates/classrupted-core/src/{error,envelope,verify}.rs`, `protocol/schemas/{error-codes.json,error-response.schema.json}`. **Follow-up on sign-off:** update `CR-PROTO-0002` (`CRP-SER-006`) / `CR-PROTO-0003` (`CRP-ENV-010`) / `KD-56`, regenerate `envelope-differential.json` + `manifest.json` (moving the 9 `proto-top-level-*` cases from `non_reproducible` to `cases`), and update `sdk/rust/fuzz/tests/replay.rs` (`envelope_depth_bom_and_proto_security_invariants`). | `git apply -R` and restore `non_reproducible` vector bucket. |

---

## 4. Retained `OD-34` / `KD-56` Divergent Vectors (9 Cases)

PR #226 aligned the `expect` (TS) and `rust` annotations in `protocol/test-vectors/federation/envelope-differential.json` with PR #215 Option B, **without** resolving `OD-34` in `classrupted-core`. All **9** cases below remain in `non_reproducible` until `OD-34` is ratified and [`OD-34-reserve-top-level-proto.patch`](./OD-34-reserve-top-level-proto.patch) is applied:

1. `proto-top-level-appended-number` (`expect`: `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE` / `reserved_member`; `rust`: `FEDERATION_CID_MISMATCH`)
2. `proto-top-level-appended-null` (`expect`: `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE` / `reserved_member`; `rust`: `FEDERATION_CID_MISMATCH`)
3. `proto-top-level-appended-string` (`expect`: `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE` / `reserved_member`; `rust`: `FEDERATION_CID_MISMATCH`)
4. `proto-top-level-appended-true` (`expect`: `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE` / `reserved_member`; `rust`: `FEDERATION_CID_MISMATCH`)
5. `proto-top-level-appended-array` (`expect`: `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE` / `reserved_member`; `rust`: `FEDERATION_CID_MISMATCH`)
6. `proto-top-level-appended-object` (`expect`: `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE` / `reserved_member`; `rust`: `FEDERATION_CID_MISMATCH`)
7. `proto-top-level-signed-number` (`expect`: `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE` / `reserved_member`; `rust`: `ok: true`)
8. `proto-top-level-signed-string` (`expect`: `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE` / `reserved_member`; `rust`: `ok: true`)
9. `proto-top-level-signed-object` (`expect`: `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE` / `reserved_member`; `rust`: `ok: true`)

(Note: `proto-payload-signed` and `proto-ext-signed` are in `cases` and pass on both TS and Rust because nested `__proto__` inside `payload` and `ext` is an ordinary JCS member.)

### Regenerating the 9 Vectors When `OD-34` Is Ratified
After applying [`OD-34-reserve-top-level-proto.patch`](./OD-34-reserve-top-level-proto.patch) and updating `protocol/tools/vectorgen/federation/gen-envelope-differential.mjs` (lines 583–596, moving those 9 vectors from `addNonReproducible(...)` to `add(...)` with `reason: 'reserved_member'`):

```bash
node protocol/tools/vectorgen/federation/gen-envelope-differential.mjs
node protocol/tools/gen-manifest.mjs
bash protocol/tools/check-vector-drift.sh
node protocol/tools/check-ip-boundary.mjs
```

---

## 5. Verification & Environment Disclosures

- **Patch verification on `main` (`6217d5ad`):** All 6 `.patch` files pass `git apply --check`.
- **2026-12-28 rebase & automated guard (`181dc0a9` / `feat/sdk-protocol-consolidation-20261228`):** Rebased `OD-01-license-and-publish.patch` (adding `classrupted-audit` and `classrupted-verify` hunks), `OD-02-pwa-protocol-wire-cutover.patch`, and `OD-34-reserve-top-level-proto.patch` against current `main`. Added `tests/tooling/staged-patches.test.mjs` so `corepack pnpm run test:tooling` automatically runs `git apply --check` on all 6 staged patches and prevents silent patch rot.
- **Compile/test spot-checks in temporary detached worktree (`6217d5ad`):**
  - `OD-01`: `cargo metadata --locked` + `cargo check --locked --workspace` PASS.
  - `OD-02`: `node --test tests/tooling/pages-demo.test.mjs` 5/5 PASS.
  - `OD-29`: `cargo check --locked --workspace --all-features` + `cargo check --locked -p classrupted-core --no-default-features` PASS.
  - `OD-31`: `cargo test --locked -p classrupted-core --all-features --test rfc9421 --test rfc9421_differential` (10/10 + 4/4 PASS) + `cargo clippy -- -D warnings` PASS.
  - `OD-34`: `cargo test --locked -p classrupted-core --all-features --test catalog --test envelope --test robustness` (4/4 + 13/13 + 3/3 PASS) + `cargo clippy -- -D warnings` PASS.
  - `OD-30`: Verified against exact manifests and tripwire test; not cargo-built in this VM because `unicode-normalization 0.1.25` is not in the offline `Cargo.lock`.
- **Unavailable tools disclosed honestly:** Context7 MCP is unavailable in this environment; Matt Pocock / Engineering Suite skills are not present in the installed skill catalog; Trail of Bits `audit-context-building` and `differential-review` skills are not separately installed.
