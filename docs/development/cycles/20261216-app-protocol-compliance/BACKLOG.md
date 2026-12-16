# App protocol-compliance execution backlog (2026-12-16)

Owner: application mission (stacked on PR #208 head `53aef2c`). Scope: application,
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
| W4 | B | App composition point for `ProtocolPort` (`apps/pwa/src/protocol.ts`), live path unchanged; bundle +126 B raw / +30 B gz; adopts wave 1c `PortVerifiedEnvelope.envelope` | revision 2 in independent re-review |
| W5 | C | New module F04.S02.M02 anti-sniping soft close (`packages/auctions`) | review: 1 P1 (flaky unseeded property test), 7 P2 (retention leak, dup-cid accept shortcut, push payload, untested vault checks); worker fixing |
| W6 | D | CLI + message usability, docs onboarding | review: no P0/P1, 5 P2 (pnpm build raw error, archive message, Windows test, no debug escape hatch, unpinned outputs); worker fixing |
| W7 | A | Async strict verify: engine capability probe (replaces per-verify R check). Measured ~1.0x base, NOT a speedup | review: no P0/P1, 4 P2 (TOCTOU, untrusted engine still decides, identity churn, red envelope test); worker fixing. Hand to #208 owner as patch (primitives.ts is theirs) |
| W8 | A/E | Gate hardening, 3 strict-minus-one mutants, FED-2 matrix honesty | review: no P0/P1, P2 scanner evasions; **NOT merged into #209** (files owned by #208 owner, wave 1c overlaps): delta ported to a handoff patch against fcfb966 |
| E1 | E | Adversarial review of #208 | done (no P0/P1; P2 async-R torsion -> W7; matrix self-declaration -> W8) |
| E2 | E | Independent review of each worker branch (3 lenses + adversarial verifier) | running per branch |

## CI findings (2026-12-16)

- `domain` / `[webkit] tests/browser/blindmatch-device.spec.ts:11` fails on #208 head and on every head of this branch (206/207).
  Reproduced locally on `main` `7cfcb9e`, `53aef2c` and `295e58a` (last CI-green head) with pinned Playwright 1.64.1 WebKit (rev 2370):
  **pre-existing / host-or-race, not from #208 or #209**. Not skipped, not edited. Owner: BlindMatch mission (`codex/blindmatch-*`).
  Hidden until now because earlier #208 heads failed at tooling/vitest before the browser stage.

- `domain` vitest on `7e55f55`: single failure, federation T12 (PS-085) p50 2.48 ms > 2 ms: load-sensitive perf budget (cold-key strict verify 1.6-3.2 ms), fails on the #208 base too; owner: #208 session (strict verify cost). Not loosened.

## Blocked / owner decisions

- IR-001..IR-005 (policy for strict verify, CID encoding, money bound, error codes, JCS domain).
- Weak-author did:key code (FED-2): `PORT_DID_UNSUPPORTED` vs `PORT_SIGNATURE_INVALID` (blocks IR-010).
- Rust SDK location/ownership (SDK_INTEGRATION stage 3): no SDK exists in any reachable repo.
- Callers in PR-owned files (barter.ts, barter-runtime.ts, main.ts): exact edits go to owners as handoffs.
- Merge of #208 and of this stack: needs owner approval and green hosted CI; not attempted.
- BlindMatch WebKit spec (above).
