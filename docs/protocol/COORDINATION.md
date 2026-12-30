# Protocol coordination record

Snapshot 2026-12-28 (reconciled on `feat/sdk-protocol-consolidation-20261228` atop `origin/main` `181dc0a9`; see [ENGINEERING_STATE.md](ENGINEERING_STATE.md) for the live operational state). Open-PR data was verified via `gh` (`7` open non-SDK PRs `#260`–`#266`, `0` unmerged SDK/protocol branches). Every other status below is labelled IMPLEMENTED, PROPOSED or UNVERIFIED (see README.md).

## 1. Protocol version

- Protocol: `classrup-protocol`, version label `contracts-2026-11+ADR-0016` (IMPLEMENTED: `planning/compliance/compliance-matrix.json` `protocol.version`). This is a **label string**, not a repo constant: grep finds it only in `planning/compliance/`, `docs/compliance/COMPLIANCE_REPORT.md`, `tests/tooling/contracts-matrix.test.mjs`, `tests/tooling/contracts-report.test.mjs` and `docs/protocol/`, and never in `packages/` or `apps/`.
- Normative protocol specifications: `protocol/specifications/` (`CR-PROTO-0001` through `CR-PROTO-0008`, `CR-PROTO 0.1.0-draft`, `KD-01..66` with `KD-64` unallocated, `OD-01..37` owner decisions), alongside app-side `planning/contracts` (15 CTR-*.md files) and `planning/adr` (ADR-0001..0016).
- ADR-0016 (local-first hybrid) is ACCEPTED 2026-11-04 and amends CTR-CAP-001, CTR-EVT-001, CTR-IDM-001, CTR-IOX-001, CTR-OBS-001, CTR-PRV-001 (IMPLEMENTED: `planning/adr/ADR-0016.md`, "Consequences for contracts").
- CTR-FED-001 is APPROVED (IMPLEMENTED: `planning/contracts/CTR-FED-001.md` header). The envelope, the signing rule (Ed25519 over RFC 8785 JCS, minus `sig`) and the rejection code `FED_SIGNATURE_INVALID` come from there.
- Matrix rows: counts are generated from `planning/compliance/compliance-matrix.json` into the block in section 8 (never typed by hand). Per-rule status is partly scout output (UNVERIFIED), see section 8.

## 2. SDK status

**The Rust SDK, offline verifier, and WASM bindings are merged on `main`** (IMPLEMENTED checks, 2026-12-28):

- `sdk/rust/` contains **11 workspace crates** (`classrupted-types`, `classrupted-codec`, `classrupted-crypto`, `classrupted-core`, `classrupted-matching`, `classrupted-parser-api`, `classrupted-sdk`, `classrupted-audit`, `classrupted-verify`, `classrupted-conformance`, `classrupted-bench`), standalone `sdk/rust/fuzz` (9 targets, 12 replay/regression tests), and standalone `sdk/rust/wasm` (`classrupted-wasm`, **37 plain-JSON `Result` exports**, zero `.free()` handles, 1,513,201 B raw / 361,809 B gzip-9, `publish = false` pending `OD-01`).
- `protocol/test-vectors/manifest.json` contains **17 vector files, 24,449 cases** plus **222 audit evidence vector cases** in `sdk/rust/crates/classrupted-audit/tests/vectors/audit-evidence-v1.json` (`check-vector-drift.sh --regen`: no drift; `check-ip-boundary.mjs`: 7/7 PASS; `tools/boundary/check.mjs`: 0 findings).
- `planning/compliance/compliance-matrix.json` metadata (`sdk.status` / `sdk.pin`) is refreshed alongside `DIV-04`/`DIV-08` promotion to `compliant` and `dup-protocol` ratchet reduction (`26 -> 22`).
- On the application side, `packages/protocol-port` provides `ProtocolPort`, `legacy-ts` (`notSdkCompliance = true`, current app default), and `createRustSdkPort` (WASM adapter). `apps/pwa/src/protocol.ts` remains on `alpha-hex-cid` (`alpha_backup/v1` and alpha hex-CID records preserved) pending `OD-02`. See `SDK_INTEGRATION.md`, `ENGINEERING_STATE.md`, and `docs/development/cycles/20261219-rust-sdk-protocol-port/README.md`.

## 3. Stable vs provisional interfaces

| Interface | Status | Basis |
|---|---|---|
| CTR-FED-001 envelope shape (`v,type,cid,author,createdAt,seq,prev,payload,ext,sig`) | Stable (APPROVED) | `planning/contracts/CTR-FED-001.md` |
| Ed25519 over JCS minus `sig`; did:key author | Stable (contract) | CTR-FED-001 FED-2; enforced by `packages/security` strict verify and `classrupted-crypto` |
| `cid` = `sha256-` + base64url(SHA-256(JCS(envelope minus sig and cid))) | Stable in ADR-0016 / `CR-PROTO-0003`; **not** what the legacy alpha envelope emits (IR-002 / `OD-02`) | ADR-0016 amend. ID-9 / FED-7 |
| `packages/federation/src/envelope.ts` `verifyEnvelope`/`signEnvelope` (hex CID) | Legacy, provisional (TEMP T-02); live PWA wire until `OD-02` | `planning/compliance` DIV-03 |
| `packages/federation/src/protocol/signatures/envelope.ts` `signProtocolEnvelope`/`verifyProtocolEnvelope`/`cidOf` (base64url CID) | Protocol TS implementation; exported by `packages/federation/src/index.ts` | IMPLEMENTED (exports verified) |
| `ProtocolPort` (`packages/protocol-port/src/port.ts`) | Permanent app seam (`legacy-ts` default; `createRustSdkPort` WASM adapter) | IMPLEMENTED |
| `PORT_*` error codes | Provisional | `packages/protocol-port/src/errors.ts` |

## 4. Pending breaking changes

Owner-gated decisions (`OD-01`, `OD-02`, `OD-29`, `OD-30`, `OD-31`, `OD-34`) are staged as decision-ready `.patch` files in `docs/development/cycles/20261219-rust-sdk-protocol-port/` (verified automatically by `tests/tooling/staged-patches.test.mjs`) and are **not** applied on `main`:
- `OD-01`: crate licence/copyright/publication (`publish = false` remains on all crates).
- `OD-02` (`IR-002`, `IR-009`): alpha hex-CID -> canonical base64url-CID PWA cutover (`apps/pwa/src/protocol.ts` stays on `alpha-hex-cid`; `alpha_backup/v1` preserved).
- `OD-29`: `Profile::Compat` -> `Profile::Portable` and `strict_did_keys: false` -> `true` defaults in `classrupted-core`.
- `OD-30`: `unicode-normalization = "=0.1.25"` Unicode 17.0 NFC pin.
- `OD-31`: signer-side `Signature-Input <= 4096` and RFC 9110 HTTP method token checks.
- `OD-34` (`KD-56`, `IR-014`): top-level `__proto__` reservation in `classrupted-core`. Note: PR #226 aligned the 9 `proto-top-level-*` vector expectations in `protocol/test-vectors/federation/envelope-differential.json` with PR #215 Option B **without** resolving `OD-34`; those 9 vectors remain documented `non_reproducible` divergences.

## 5. Open PR ownership & branch reconciliation (verified 2026-12-28)

- **Open PRs:** `7` non-SDK/app-owned PRs (`#260`–`#266`: User Guide, `ci/plan.mjs`, `.duetscan.json`, PWA UI, moderation signals), all left untouched by the SDK/protocol session.
- **Branch reconciliation:** All 266 non-main remote branches on `origin` were audited on 2026-12-28 -> **0 unmerged SDK/protocol branches** (`origin/claude/protocol-sdk-phase6-followup` was recovered into `main` in `eca2a342`/`3f2a6869` and superseded by `main`).
- **Recent merged SDK/protocol milestones:** PR #215 (`2ef19c74`), #225–#236, relay/chain & audit verifier merges up to `181dc0a9`, followed by `feat/sdk-protocol-consolidation-20261228`.

## 6. Worker ownership & recent milestones

| Area | Scope (owned paths) | Status |
|---|---|---|
| Compliance & structural gates | `planning/compliance/**`, `docs/compliance/**`, `tools/contracts/**`, `.github/workflows/protocol-compliance.yml` | `7/7` gates PASS (`dup-protocol` shrunk `26 -> 22`, `app-boundary = 0`). Regenerate report with `node tools/contracts/report.mjs --write`. |
| `ProtocolPort` & adapters | `packages/protocol-port/**` (`ProtocolPort`, `legacy-ts`, `createRustSdkPort`, conformance, differential, 50 mutants) | `legacy-ts` default + `createRustSdkPort` live WASM differential proof (`0` diffs). |
| Rust SDK, Verifier & WASM | `sdk/rust/**`, `protocol/**` | 11 workspace crates + `fuzz` (12 replay tests) + `wasm` (37 exports, 11,599 live conformance cases), 17 protocol + 1 audit vector files. |
| `docs/protocol/**` & gated patches | `docs/protocol/**`, `docs/development/cycles/20261219-rust-sdk-protocol-port/**` | Refreshed 2026-12-28 with `ENGINEERING_STATE.md`, scoped `AGENTS.md` files, and `tests/tooling/staged-patches.test.mjs`. |

`tools/deps/deps.mjs` has `'protocol-port': 3` (L14).

Update 2026-12-19 (PR #215 merged to `main` at `2ef19c74`): `IR-014` / `KD-56` Option B (top-level own `__proto__` reservation in `packages/federation/src/protocol/signatures/envelope.ts`), `IR-013` (`packages/commerce/src/valuation/currency/snapshot.ts:71` uses `ed25519VerifyStrict`), W4 R2 port-wire P2s (`E-01`..`E-04`, `F3`), and W8 `tools/contracts/` gate hardening are on `main`.

Update 2026-12-20 (`main` at `6217d5ad`, PR #225/#226/#233 merged): `createRustSdkPort` (`packages/protocol-port`) bridges `classrupted-wasm` (`sdk/rust/wasm`) with opt-in `rejectReservedProto: true` for `ProtocolPort` parity, while `legacy-ts` remains the app default and `apps/pwa/src/protocol.ts` remains on `alpha-hex-cid` pending `IR-002` / `OD-02`. PR #226 aligned `envelope-differential.json` annotations without resolving `OD-34` (9 `proto-top-level-*` divergences retained).

Update 2026-12-28 (`feat/sdk-protocol-consolidation-20261228` atop `181dc0a9`): fixed Rust/TS parity gaps (`MAX_CLOCK_SKEW_MS = 10m` in relay inbox, `decodableDid()` in tombstone & authz, `audit_page` option/promo & code-point IDs in `classrupted-matching`, checkpoint cap + streaming CLI in `classrupted-audit`/`cr-verify`, 222 audit evidence vectors covering 35/35 codes), expanded `classrupted-wasm` to 37 exports and live WASM conformance to 11,599 passed cases (13 suites / 17 runs, incl. `did-key-strict`, `envelope-sign-*`, `rfc9421*`, `chain-order`), wired `chain-order` in TS reference adapter, added `MemoryBudget`/`ParserStageAdapter`/`run_pipeline_with_hook` (`CRP-IP-001` intact), added scoped `AGENTS.md` files + `locate.mjs --graph` + `ENGINEERING_STATE.md`.

## 7. Required handoffs

1. **SDK / Port -> protocol owner**: ratify `OD-01`, `OD-02`, `OD-29`, `OD-30`, `OD-31`, `OD-34` using the decision-ready `.patch` files in `docs/development/cycles/20261219-rust-sdk-protocol-port/`.
2. **Protocol -> PWA & app owners**: see [ENGINEERING_STATE.md](ENGINEERING_STATE.md) §5 (4 remaining moderation `did:key:` schemas for `DIV-06`, `DIV-10` test tag, `DIV-12` HTTP/receipt strict JSON, and `OD-02` PWA cutover for `verifyEnvelope` callers `apps/pwa/src/barter.ts`, `publication-backup.ts`, `barter-runtime.ts`, `blindmatch-candidates.ts`, `main.ts`, `retained-backup.ts`; `alpha_backup/v1` and alpha hex-CID records preserved read-only).
3. **Compliance -> everyone**: DIV rows and the report are generated. Rerun `node tools/contracts/report.mjs --write` after matrix changes; do not hand-edit the generated block below.
4. **Tooling disclosure**: Context7 MCP is unavailable in this environment; Matt Pocock / Engineering Suite skills are not present in the installed skill catalog.

## 8. Known incompatibilities

Source: `planning/compliance/compliance-matrix.json` (DIV rows, owner `protocol-team`, IMPLEMENTED). Generated report: `docs/compliance/COMPLIANCE_REPORT.md`. A DIV row measures a duplicate or a divergence between implementations, not a violation of a contract clause; its status says how far the evidence goes (see the matrix `evidence_basis`).

<!-- matrix-counts:begin (generated by node tools/contracts/report.mjs --write; do not edit) -->
- Entries: 122 (contract rules: 110, divergences: 12), counted from `planning/compliance/compliance-matrix.json`.
- CTR rows (110): 9 `compliant`, 94 `partially_compliant`, 4 `not_implemented`, 1 `not_applicable`, 2 `unverified` (sums to 110).
- DIV rows (12): 2 `compliant`, 6 `partially_compliant`, 4 `noncompliant` (sums to 12).

| DIV row | Severity | Status |
| --- | --- | --- |
| DIV-01 | P1 | partially_compliant |
| DIV-02 | P1 | noncompliant |
| DIV-03 | P1 | noncompliant |
| DIV-04 | none | compliant |
| DIV-05 | P2 | partially_compliant |
| DIV-06 | P2 | partially_compliant |
| DIV-07 | P2 | noncompliant |
| DIV-08 | none | compliant |
| DIV-09 | P2 | noncompliant |
| DIV-10 | P3 | partially_compliant |
| DIV-11 | P2 | partially_compliant |
| DIV-12 | P3 | partially_compliant |
<!-- matrix-counts:end -->

| Row | Sev | Summary |
|---|---|---|
| DIV-01 | P1 | Ed25519 verify policy differs between envelope paths (WebCrypto vs strict). Legacy path is strict; the engine leg of `ed25519VerifyStrictAsync` is guarded by the S, R and A prechecks (`primitives.ts:628-633`), not by `publicKeyFromDid`, and mixed-order R is not rejected there (IR-012 / W7 pending owner sign-off). `packages/commerce/src/valuation/currency/snapshot.ts:71` now uses `ed25519VerifyStrict` (IR-013 fixed). See IR-001, IR-010. |
| DIV-02 | P1 | Three signed-envelope formats plus a fourth signing scheme. |
| DIV-03 | P1 | CID: same `sha256-` prefix, hex vs base64url. Pinned by a characterisation test. See IR-002. |
| DIV-04 | P2 | JCS implemented twice (kernel `canonicalJson`, security `canonicalizeBytes`). Pinned by a characterisation test. See IR-005. |
| DIV-05 | P2 | SHA-256 in kernel (WebCrypto, hex) and security (noble, bytes); inline copies. |
| DIV-06 | P2 | did:key: one decoder; schema-only checks elsewhere. |
| DIV-07 | P2 | Minor-unit money grammar in at least 11 places with different bounds (13, 15, 30, 38, 78 digits, unbounded). Pinned by a characterisation test. See IR-003. |
| DIV-08 | P2 | base64url strictness differs (kernel accepts non-canonical). |
| DIV-09 | P2 | Error codes: mixed namespaces; two codes for signature failure. Pinned by a characterisation test. See IR-004. |
| DIV-10 | P3 | UUIDv7 schema redefined per module; behaviour identical (every copy calls kernel `isUuidV7`). |
| DIV-11 | P2 | Matching duplicated across three places; UNVERIFIED whether the PWA feasibility check diverges from a package export. |
| DIV-12 | P3 | Strict JSON parse: the PWA import paths `JSON.parse` file text before `verifyEnvelope`, so duplicate members collapse (confirmed by reading); the protocol path uses `parseStrictJson`. |

Its `evidence_basis` for most CTR rows is scout grep only; they are not confirmed gaps.

## 9. Boundary notes

- `apps/pwa/src/matching-worker-protocol.ts`, `backup-codecs.ts`, `blindmatch.ts`, `blindmatch-language.ts` deep-import package internals (IMPLEMENTED, recon). `tools/deps/deps.mjs` walks only `packages/`, so these are invisible to `deps:check`. Tracked in TEMP_ADAPTERS.md.
