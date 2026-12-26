# Historical Provenance & Preserved Lessons

This file preserves exact commit SHAs, CI run IDs, and technical findings from historical consolidation cycles, reviews, and handoffs removed from the working tree in Wave 2. All removed snapshots remain permanently retrievable in git history (parent commit `e75fea2e` and earlier).

## 1. Key Preserved Engineering & Security Lessons

- **WebKit native Ed25519 keygen defect (2026-11-18):**
  - Observed on Linux Playwright `1.64.1` / WebKit build `2370` (CI run [`44260769800`](https://github.com/djshellshoxxx/CLASSifiedisRUPTed/actions/runs/44260769800), job `134657774064`, and diagnostic probe at `764557187d51903630d3f864c4ee2fa56c3b7c6a`, run `44268543372`, job `134679038898`).
  - 7/512 native `generateKey` calls failed with `OperationError`; leading-zero and all-zero private-key imports failed with `DataError`.
  - **Mitigation:** `packages/identity` retries up to 3 sequential native Ed25519 generations only on `DOMException` `OperationError`, before export/persistence; unlocking and restoring never regenerate an identity. The deterministic leading-zero WebKit import defect remains an engine compatibility limitation.
- **Orphan branch `claude/busy-cerf-vg3hz3` (`34a6892cff8b`, reviewed 2026-11-17):**
  - Incompatible architecture (prefixed ULIDs, `ed25519:<b64url>` IDs, synchronous `Deps`/`Collection`, `{v,ctx,signer,payload,sig}` envelope) — must **not** be merged wholesale.
  - Confirmed legacy privacy defect in `34a6892cff8b:packages/comms/src/messaging/strip.ts:16-21`: JFIF `APP0` embedded thumbnail survived stripping and PNG chunks skipped CRC checks. Main's whitelist container rebuilder (`packages/privacy/src/security_boundaries/metadata/`) rejects malformed containers and strips thumbnails; preserve main's implementation.
- **2026-11-15 Security Audits (51 planning/readiness findings):**
  - Moved from repo root to [`docs/audits/20261115/`](../audits/20261115/) and tracked in [`planning/SECURITY_FINDINGS_TRACKER.md`](../../planning/SECURITY_FINDINGS_TRACKER.md). These are planning/readiness gaps, not 51 confirmed runtime vulnerabilities (`S3-04` signature contract addressed in `CR-PROTO-0003`/`0008` + `classrupted-crypto`, awaiting owner reconciliation `OD-16`).
- **BlindMatch (`F19`) IP-Boundary & Qualification Provenance:**
  - `20261126-blindmatch-local` (base main `2ee8b924a71338617d6166679f3d33282ea17789`, PR #168 `f9e247f3285e5595aa2a619e73dfa7430c418d13`): headless local intents and bounded local matcher (`ENABLE_LOCAL_BLINDMATCH_PREVIEW = false`). Confirmed no expanded private or patent-review material incorporated into the public repository (`protocol/specifications/IP-BOUNDARY.md`).
  - `20261127-blindmatch-view`: PR #186 (`0d29b8df`, head `d6737489`, tree `8953172e`) added live owner-block invalidation; PR #187 (`1785d726`, head `5907fb1f`, tree `d8d19b31`) added physical-device qualification fixture (`tests/qualification/`, `tests/browser/blindmatch-device.spec.ts`) and editor keyboard focus fixes (`1,164` domain assertions, `48` browser journeys). Desktop Chromium 158, Firefox 157, and WebKit 27.2 passed; real Android/iOS hardware latency and human screen-reader (`BM-T11`/`BM-T12`) remain open before activation.

## 2. Historical Milestone & Consolidation SHAs

| Date | Milestone / PR | Exact Commit / Run Provenance | Notes |
|---|---|---|---|
| 2026-11-10 | PR #13 wiki & maintenance snapshot | Base `95c46be4123352` / PR #13 `19edded385d4aa` | Superseded by `docs/wiki/` and `AGENTS.md`. |
| 2026-11-11 | Consolidated alpha + kernel | PR #8 (`a403614bb34d3d176d4693730e512e14959718b8`), PR #10, PR #16–#23, PR #34 (`6406a036`) | Stage 3/4 kernel + alpha vault, listings, barter, CLI. |
| 2026-11-16 | Parallel continuation & PR #37–#42 | `bdd2971c675d99`, PR #37–#39 | Owner closure, idle/hidden lock, exact-money, consent core, coarse location. |
| 2026-11-18 | Exhaustive consolidation (PR #48, #50, #51, #53, #54) | Start `c4f733e8f2e1`, PR #48 `e331e561`, main `5a502aa9ebcc` (tree `12fd6bc8`), Alpha run `44275307064` | Extracted feature registry (PR #48); 52-branch/57-branch reconciliation; `695` domain, `27` tooling, `72` browser journeys, `6` CLI jobs. |
| 2026-11-19..25 | Recovery, storage, CLI F1b | PR #56 (`e63a7ecf`), PR #57 (`137d88e3`, Alpha `44671014883`, CLI `44671014863`), PR #63 (`449a619f`, Alpha `44713847841`, CLI `44713847763`), PR #72 (`93dae370`), PR #162–#166 (`39cb2c7e`) | Public `listing`/`search` CLI, encrypted storage/rollback/lease settlement, value editing. |
| 2026-12-01..03 | Reviewed alpha & published-edit slice | PR #178 (`7a01f829`), PR #184 (`f54c51a7`, tested `f18d256e`, tree `50c7e4df`, Alpha `47020367504`, CLI `47020367297`: `1,207` domain, `153` browser, `53` CLI, `6` OS/Node jobs) | CDL branding, demo build, published listing vault-local edit. |
| 2026-12-16..20 | Rust SDK, conformance & `ProtocolPort` | PR #208, PR #209 (`nodata/charming-dijkstra-rn51bi` `4abf89f2`), PR #215 (`2ef19c74`), PR #225 (`390d39c9`), PR #226 (`72e0bf53`), PR #233 (`6217d5ad`) | Merged 9 workspace crates + `fuzz` + `wasm`, 16 vector files / 24,378 cases, `createRustSdkPort`; staged `OD-*` patches in `docs/development/cycles/20261219-rust-sdk-protocol-port/`. |
| 2026-12-22..25 | Relay, verifier, audit & inventory | PR #252 (`875f064b`, head `0a6972d7`), PR #253–#256 (`0f9191fd`), PR #257 (`0a26ea7c`), Wave 1 (`e75fea2e`) | Added `apps/relay`, `classrupted-audit`, `classrupted-verify` (`cr-verify`), `tools/inventory/`, `AGENTS.md`, `docs/NAVIGATION.md`. |
