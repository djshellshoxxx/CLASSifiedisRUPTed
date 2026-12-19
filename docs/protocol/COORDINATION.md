# Protocol coordination record

Snapshot 2026-12-16. Open-PR data was read from the GitHub REST API (`repos/djshellshoxxx/CLASSifiedisRUPTed/pulls?state=open`); GraphQL is unavailable in this session. Every other status below is labelled IMPLEMENTED, PROPOSED or UNVERIFIED (see README.md).

## 1. Protocol version

- Protocol: `classrup-protocol`, version label `contracts-2026-11+ADR-0016` (IMPLEMENTED: `planning/compliance/compliance-matrix.json` `protocol.version`). This is a **label string**, not a repo constant: grep finds it only in `planning/compliance/`, `docs/compliance/COMPLIANCE_REPORT.md`, `tests/tooling/contracts-matrix.test.mjs`, `tests/tooling/contracts-report.test.mjs` and `docs/protocol/`, and never in `packages/` or `apps/`.
- Spec paths: `planning/contracts` (15 CTR-*.md files), `planning/adr` (ADR-0001..0016).
- ADR-0016 (local-first hybrid) is ACCEPTED 2026-11-04 and amends CTR-CAP-001, CTR-EVT-001, CTR-IDM-001, CTR-IOX-001, CTR-OBS-001, CTR-PRV-001 (IMPLEMENTED: `planning/adr/ADR-0016.md`, "Consequences for contracts").
- CTR-FED-001 is APPROVED (IMPLEMENTED: `planning/contracts/CTR-FED-001.md` header). The envelope, the signing rule (Ed25519 over RFC 8785 JCS, minus `sig`) and the rejection code `FED_SIGNATURE_INVALID` come from there.
- Matrix rows: counts are generated from `planning/compliance/compliance-matrix.json` into the block in section 8 (never typed by hand). Per-rule status is partly scout output (UNVERIFIED), see section 8.

## 2. SDK status

**No SDK is available.** (IMPLEMENTED checks, 2026-12-16):

- No Rust, Cargo or `*.rs` sources in the repo.
- Compliance matrix: `sdk.name = classrup-rust-sdk`, `status = not-in-this-repository-remotes-unchecked`, `version = null`, `pin = null`.
- The GitHub scope for this session is this one repository. The account repository list (via `list_repos`) was not used to hunt for an SDK repo in this pass; treat "no SDK repo" as UNVERIFIED beyond this repo.

Consequence: the app binds to TypeScript (`packages/federation`, `packages/security`) through `packages/protocol-port`. `info().sdkVersion` is `null` for the legacy adapter, and `TEMPORARY_ADAPTER.notSdkCompliance = true` (IMPLEMENTED: `packages/protocol-port/README.md`). See SDK_INTEGRATION.md for the binding decision.

## 3. Stable vs provisional interfaces

| Interface | Status | Basis |
|---|---|---|
| CTR-FED-001 envelope shape (`v,type,cid,author,createdAt,seq,prev,payload,ext,sig`) | Stable (APPROVED) | `planning/contracts/CTR-FED-001.md` |
| Ed25519 over JCS minus `sig`; did:key author | Stable (contract) | CTR-FED-001 FED-2; enforced by `packages/security` strict verify |
| `cid` = `sha256-` + base64url(SHA-256(JCS(envelope minus sig and cid))) | Stable in ADR-0016 text; **not** what the legacy envelope emits (IR-002) | ADR-0016 amend. ID-9 / FED-7 |
| `packages/federation/src/envelope.ts` `verifyEnvelope`/`signEnvelope` (hex CID) | Legacy, provisional (TEMP T-02) | `planning/compliance` DIV-03 |
| `packages/federation/src/protocol/signatures/envelope.ts` `signProtocolEnvelope`/`verifyProtocolEnvelope`/`cidOf` (base64url CID) | Candidate protocol implementation; exported by `packages/federation/src/index.ts` | IMPLEMENTED (exports verified) |
| `ProtocolPort` (`packages/protocol-port/src/port.ts`) | Provisional, PROPOSED as the app seam; committed on the branch (`53aef2c`); no code outside the package imports it yet | IMPLEMENTED (grep) |
| `PORT_*` error codes | Provisional | `packages/protocol-port/src/errors.ts` |

## 4. Pending breaking changes

None known and decided. Open decisions that would be breaking if taken: CID encoding (IR-002, hex vs base64url), strict vs WebCrypto Ed25519 policy (IR-001), money bound (IR-003), error code for signature failure (IR-004). Each one changes accepted inputs or stored keys, so each needs an explicit owner decision before anyone edits code.

## 5. Open PR ownership (REST read, 2026-12-16)

All nine are `open`. #8 is a draft.

| PR | Branch | Title (short) | Area | Do-not-touch for workers here |
|---|---|---|---|---|
| #193 | `codex/classrup-observability-settlement-20261209` | Preserve committed command outcomes when observability ports fail | kernel | `packages/kernel/**` |
| #194 | `codex/classrup-publication-history-20261209` | Retain distinct signed publication history for barter matching | apps/pwa + mutiny | `apps/pwa/**`, `packages/mutiny/**` (matching/publication paths) |
| #200 | `feat/federation-portable-dedup` | F11.S01.M01 portable record packaging, F11.S02.M02 federated dedup | federation | `packages/federation/src/protocol/**`, `packages/federation/src/relay_sync/**`, `packages/federation/src/index.ts` |
| #203 | `feat/security-secrets-authz` | F16.S01.M02 secrets, F16.S01.M01 authz policy | security | `packages/security/**`, `packages/kernel/**` |
| #204 | `feat/accessibility-keyboard` | F14.S01.M01 keyboard operability (PS-109) | apps/pwa | `apps/pwa/**` |
| #205 | `feat/commerce-fx-claims` | F09.S03.M02 FX rates, F09.S01.M01 noncustodial payment claims | commerce | `packages/commerce/**` |
| #206 | `codex/blindmatch-clock-qualification-20261211` | BlindMatch observed in-job clock rollback admission | blindmatch | blindmatch clock/admission paths; `apps/pwa/**` |
| #207 | `codex/classrup-cli-gate-qualification-20261215` | Fail-closed CLI matrix receipt gate | CI/CLI | `.github/workflows/alpha-checks.yml`, `.github/workflows/cli-setup.yml`, root `package.json` |
| #8 | `claude/bold-mccarthy-qklhl6` | Draft: reconcile remaining Stage 3/4 foundation work after alpha consolidation | reference draft | read-only reference |

Notes:
- The path lists come from the brief's "never touch" rule and from the PR titles. Only #200, #203 and #193 touch protocol-adjacent code, so they block any change to federation protocol, security or kernel.
- #194 touches `apps/pwa` and mutiny, so IR-style fixes to `apps/pwa/src/barter.ts` or `publication-backup.ts` need a handoff to that PR owner.

## 6. Worker ownership for this session

| Worker | Scope (owned paths) | Status |
|---|---|---|
| A | Compliance matrix and report: `planning/compliance/**`, `docs/compliance/**`, `tools/contracts/**`, `tests/tooling/contracts-*.test.mjs`, `.github/workflows/protocol-compliance.yml` | Wave 1b committed (`53aef2c`, `c28ddca`). `docs/compliance/COMPLIANCE_REPORT.md` is generated; regenerate with `node tools/contracts/report.mjs --write`. |
| B | `packages/protocol-port/**` (ProtocolPort, `legacy-ts` adapter, conformance, differential) | Wave 1b committed (`53aef2c`, `c28ddca`). |
| C | Legacy federation envelope path: `packages/federation/src/envelope.ts` and its test | Strict verify (`ed25519VerifyStrict` sync + async) is committed at HEAD (`0758d5c`, last touched by `ca5ac47` for the test file). At D's check, `envelope.ts` had no uncommitted diff; `packages/federation/src/envelope.test.ts` had uncommitted edits. Worker C-fix for `packages/comms/src/negotiation/consent/statement.ts` and `packages/identity/src/identity.ts` is also committed (`65a6fc2`). |
| D | `docs/protocol/**` (this folder). Docs only. | Updated in wave 2. |
| E, F | Not defined in the brief | UNASSIGNED in this record. |

`tools/deps/deps.mjs` has `'protocol-port': 3` (L14). Workers A and B work (waves 1b and 1c) is merged to `main` as `8b470cbd` (PR #208). On 2026-12-16 the user ordered ClassRupted workers to finish their running jobs, push, leave handoff notes and stop; see [HANDOFF_20261216.md](HANDOFF_20261216.md). Application-side work continues only in draft PR #209 (separate session).

Update 2026-12-19 (PR #215 merged to `main` at `2ef19c74`): `IR-014` / `KD-56` Option B (top-level own `__proto__` reservation in `packages/federation/src/protocol/signatures/envelope.ts`), `IR-013` (`packages/commerce/src/valuation/currency/snapshot.ts:71` uses `ed25519VerifyStrict`), W4 R2 port-wire P2s (`E-01`..`E-04`, `F3`), and W8 `tools/contracts/` gate hardening are on `main`. The PWA port wire (`protocol-b64url-cid`) remains **OFF** (`apps/pwa/src/protocol.ts` stays on `alpha-hex-cid`) pending `IR-002` / `OD-02`.

## 7. Required handoffs

1. **B -> protocol owner**: when a strict-Ed25519 policy is decided (IR-001), `legacy-ts` must match it. Until then the `legacy-ts` verify and the federation envelope verify can disagree.
2. **C -> PWA owners (#194, #204, #206)**: `verifyEnvelope` callers are `apps/pwa/src/barter.ts`, `publication-backup.ts`, `barter-runtime.ts`, `blindmatch-candidates.ts`, `main.ts`, `retained-backup.ts` (IMPLEMENTED: grep). Any change to the verify function's policy reaches them.
3. **A -> everyone**: DIV rows and the report are generated. Rerun the generator after code changes; do not hand-edit the report.
4. **Protocol owner -> D**: decide IR-001..IR-008; D records the outcome here and in the matching ADR.

## 8. Known incompatibilities

Source: `planning/compliance/compliance-matrix.json` (DIV rows, owner `protocol-team`, IMPLEMENTED). Generated report: `docs/compliance/COMPLIANCE_REPORT.md`. A DIV row measures a duplicate or a divergence between implementations, not a violation of a contract clause; its status says how far the evidence goes (see the matrix `evidence_basis`).

<!-- matrix-counts:begin (generated by node tools/contracts/report.mjs --write; do not edit) -->
- Entries: 122 (contract rules: 110, divergences: 12), counted from `planning/compliance/compliance-matrix.json`.
- CTR rows (110): 2 `compliant`, 62 `partially_compliant`, 6 `not_implemented`, 1 `not_applicable`, 39 `unverified` (sums to 110).
- DIV rows (12): 3 `partially_compliant`, 8 `noncompliant`, 1 `unverified` (sums to 12).

| DIV row | Severity | Status |
| --- | --- | --- |
| DIV-01 | P1 | partially_compliant |
| DIV-02 | P1 | noncompliant |
| DIV-03 | P1 | noncompliant |
| DIV-04 | P2 | noncompliant |
| DIV-05 | P2 | noncompliant |
| DIV-06 | P2 | noncompliant |
| DIV-07 | P2 | noncompliant |
| DIV-08 | P2 | noncompliant |
| DIV-09 | P2 | noncompliant |
| DIV-10 | P3 | partially_compliant |
| DIV-11 | P2 | unverified |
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
