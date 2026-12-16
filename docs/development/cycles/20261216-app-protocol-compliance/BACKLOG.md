# App protocol-compliance execution backlog (2026-12-16)

Owner: application mission (PR #209; was stacked on PR #208, which merged to `main` as `8b470cbd`). Scope: application,
protocol-compliance of the app, SDK integration seam, UX, QA. This file does **not**
define protocol behavior; `planning/contracts` and `planning/adr` stay authoritative.
Labels: VERIFIED = command run in this session with result recorded below;
UNVERIFIED = read or reported, not executed.

## Baseline (VERIFIED, this session)

| Check | Base | Result |
|---|---|---|
| main `7cfcb9e`: typecheck, spec:check, deps:check, registry:check | main | all exit 0 |
| PR #208 head `53aef2c`: typecheck, spec:check, deps:check, registry:check | #208 | all exit 0 |
| PR #208: `contracts:check` (6 structural gates) | #208 | PASS 6/6 |
| PR #208: vitest protocol-port, federation, identity, comms/negotiation, tests/compat | #208 | 12 files, 228 tests pass |
| PR #208: `node --test tests/tooling/contracts-*.test.mjs` | #208 | 72/72 pass |

Not run: full domain vitest (previously OOM-killed, exit 137), Playwright suites, Firefox/WebKit.

## Facts from repository evidence

- No Rust, Cargo or SDK source in this repo or in any repo reachable to this session
  (`list_repos` returns only this repo). Protocol today = `planning/contracts/CTR-*` + ADRs.
  The app consumes TypeScript through `@classrup/protocol-port` (TEMPORARY `legacy-ts`
  adapter, `notSdkCompliance = true`). Nothing here is SDK compliance.
- Compliance matrix (PR #208): 122 rows; 5 `test-run`; 42 unverified; 15 not_implemented; 11 noncompliant.
- `main` still contains the P1 WebCrypto small-order forgery path; the fix lives only in
  unmerged draft PR #208. Landing #208 is an owner decision.
- Context7 MCP needs OAuth in this environment. Library facts were taken from installed
  packages and are marked UNVERIFIED where it matters.

## Ownership (file-level, from `gh api pulls/N/files`)

Open PR file lists were read at start (scratch: `pr-files.txt`). Directory-level blocking in
#208's COORDINATION.md was too coarse: `snapshot.ts`, `primitives.ts`, kernel
`canonical.ts`/`schemas.ts`, `publication-backup.ts` are in no open PR. Still forbidden:
`apps/pwa/src/{main,barter,barter-runtime}.ts`, `apps/pwa/index.html`, `public/styles.css`,
`a11y/keyboard/**` (#194/#204/#206), `packages/security/src/authz/**` + `secrets/**` (#203),
`packages/commerce/src/{payments/noncustodial,valuation/rates}/**` (#205),
`packages/federation/src/{protocol/portable,relay_sync}/**` (#200), `packages/kernel/src/bus/**` (#193).

## Workstreams

Status: `integrated` = merged into this branch after independent review and gates; `in review` = independent review running;
`revising` = worker is fixing review findings; `held` = deliberately not applied. Updated 2026-12-16.

| ID | Team | Task | Status |
|---|---|---|---|
| W1 | A | Commerce snapshot strict verify (`ed25519VerifyStrict`) | integrated; `publicKeyFromDid` small-order rejection (IR-010) **held** (changes weak-author code, breaks 19 tests; see `handoffs/IR-010-HANDOFF.md`) |
| W2 | A | Conformance + differential tests for JCS/CID/base64url/money/did (DIV-03..08, 12): 194 tests, fixed seed | integrated + W2-FIX (236 tests; non-small-order-R forgeries, exact pins, DIV-12 row, re-pinned to wave 1c codes) |
| W3 | A/B | Deep-import fixes BV-01..04 (app-boundary baseline 6 -> 0), UUIDv7 pins, comms did:key via `publicKeyFromDid` | integrated |
| W9 | A/E | Scanner hardening from W3 review (side-effect/require/dynamic/export-from, shared `exports.mjs`), real-repo sanity test | integrated |
| W4 | B | App composition point for `ProtocolPort` (`apps/pwa/src/protocol.ts`), live path unchanged; bundle +126 B raw / +30 B gz; adopts wave 1c `PortVerifiedEnvelope.envelope` | **integrated** (merge `eee7897f`). Review 2: no P0/P1; 4 P2 in the port wire, which is OFF: must-fix before enabling (`handoffs/W4-REVIEW-R2-OPEN-FINDINGS.md`) |
| W5 | C | New module F04.S02.M02 anti-sniping soft close (`packages/auctions`) | **NOT integrated**: patch only (`handoffs/W5-anti-sniping-F04.S02.M02.patch`). Review 2: no P0/P1; new wall-clock T12 guard fails under load (8/8 full-suite runs red at load 25-37), host `ext` loosening regression, untested vault checks (`handoffs/W5-REVIEW-R2-OPEN-FINDINGS.md`) |
| W6 | D | CLI + message usability, docs onboarding | **integrated** (merge `a04c7da2` + lead fix `03f4b374` for 2 new regressions found in review 2: unresolvable home folder crash, root-folder home rewriting text). Open: pin gaps, doc overclaims, pre-existing listing control-char gap (`handoffs/W6-REVIEW-R2-OPEN-FINDINGS.md`) |
| W7 | A | Async strict verify: engine capability probe. Measured ~1.0x base (hot path +1%), NOT a speedup | **NOT applied**: patch for the #208 owner (`handoffs/W7-async-verify-engine-probe.patch`, `W7-ASYNC-VERIFY-PROBE-HANDOFF.md`). Review 2: no P0/P1; P2 handoff overclaims vs the owner's constraint, 4 surviving mutants incl. one with forgery impact under concurrency, order-dependent dup-protocol baseline step with W8 (`handoffs/W7-REVIEW-R2-OPEN-FINDINGS.md`) |
| W8 | A/E | Gate hardening, 3 strict-minus-one mutants | **NOT applied**: patch for the #208 owner (`handoffs/W8-gates-and-mutants.patch`, `W8-GATES-AND-MUTANTS-HANDOFF.md`). Review 2: no P0/P1; 11 P2 (cubic/quadratic regexes in new scanner kinds, fail-open comment stripping on lone CR/LS/PS, false positives on W7's tree, unpinned mutants, wall-clock timing guard) (`handoffs/W8-REVIEW-R2-OPEN-FINDINGS.md`) |
| E1 | E | Adversarial review of #208 | done (no P0/P1; P2 async-R torsion -> W7; matrix self-declaration -> W8) |
| E2 | E | Independent review of each worker branch (3 lenses + adversarial verifier), two rounds | done for W1-W9; round 2 findings are in `handoffs/` |

No third fix round was run: workers were wound down at the owner's relayed instruction. Open findings are the next session's starting list.

## CI findings (2026-12-16)

- **RESOLVED.** `domain` / `[webkit] tests/browser/blindmatch-device.spec.ts:11` failed on #208 head and on every head of this branch.
  I reproduced it locally on `main` `7cfcb9e`, `53aef2c` and `295e58a` with Playwright 1.64.1 WebKit (rev 2370) and did not skip or edit it.
  Root cause (found and fixed by the #208 owner in `bfcccd8d`, one test file, no assertion changed): WebKit holds DOM wrappers weakly,
  so the spec's patched `indexedDB.open` could be garbage-collected and the page then called the native one. The earlier "cold Playwright
  cache" correlation and my "pre-existing / host-or-race" reading were incomplete; the fix keeps the cycle reachable from `window`.
  #208 merged to `main` as `8b470cbd`. This branch merged `main` (`2ae920b8`); hosted CI on `2ae920b8` is green including `domain`.

- `domain` vitest on `7e55f55`: single failure, federation T12 (PS-085) p50 2.48 ms > 2 ms. Wall-clock p50 that fails only when the runner CPU is
  oversubscribed (0.47 ms isolated, 2.5-7.9 ms with 4-6 busy loops per the #208 owner; my own cold-key strict verify measurement 1.6-3.2 ms per
  new key). Passed on rerun. Budget not loosened or edited.

## Blocked / owner decisions

- IR-001..IR-005 (policy for strict verify, CID encoding, money bound, error codes, JCS domain).
- Weak-author did:key code (FED-2): `PORT_DID_UNSUPPORTED` vs `PORT_SIGNATURE_INVALID` (blocks IR-010).
- Rust SDK location/ownership (SDK_INTEGRATION stage 3): no SDK exists in any reachable repo.
- Callers in PR-owned files (barter.ts, barter-runtime.ts, main.ts): exact edits go to owners as handoffs.
- W5 owner decisions: `hostKeyId` encoding (did:key assumed; F04.S01.M01 owner), countdown text cadence (UX owner), stale conflicting draft PR #8 (edits `mod_sniping`), events/templates/stream not in the F13/F11 registries, status and trace docs not regenerated (committed status still shows F04.S02.M02 0/33; regenerate from a full-domain results run).
- Before enabling the W4 port wire: the 4 P2 in `handoffs/W4-REVIEW-R2-OPEN-FINDINGS.md` and the IR-002 CID encoding decision.
- W7/W8 apply order: regenerate the dup-protocol baseline with `--update-baseline` at the final merge point; see `handoffs/W7-REVIEW-R2-OPEN-FINDINGS.md`.
- Merge of this stack (PR #209, base `main` since #208 merged as `8b470cbd`): needs owner approval and green hosted CI; not attempted by this mission.
- Patches for the #208 owner (W7 async verify probe, W8 gate hardening): delivered as files under `handoffs/`, applied by them only after their 7 gates and Node 22+24 tooling tests.
