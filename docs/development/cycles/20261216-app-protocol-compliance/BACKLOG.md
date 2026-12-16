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

| ID | Team | Task | Status |
|---|---|---|---|
| W1 | A | Commerce snapshot strict verify; `publicKeyFromDid` rejects small-order (IR-001, IR-010) | dispatched |
| W2 | A | Conformance + differential tests for JCS/CID/base64url/money/did (DIV-03..08) | dispatched |
| W3 | A/B | Deep-import fixes BV-01..04, app-boundary ratchet, UUIDv7 dedupe (T-10), did schemas (T-08) | dispatched |
| W4 | B | App composition point for `ProtocolPort`; migrate free `verifyEnvelope` callers | dispatched |
| W5 | C | One unstarted module end-to-end with TDD and self-audit | dispatched |
| W6 | D | CLI + message usability, plain language, docs onboarding | dispatched |
| E1 | E | Adversarial review of #208 strict-verify + protocol-port + gates | dispatched |
| E2 | E | Independent review of each worker branch before integration | after W1-W6 |

## Blocked / owner decisions

- IR-001..IR-005 (policy for strict verify, CID encoding, money bound, error codes, JCS domain).
- Rust SDK location/ownership (SDK_INTEGRATION stage 3).
- Callers in PR-owned files (barter.ts, barter-runtime.ts, main.ts): exact edits go to owners as handoffs.
- Merge of #208 and of this stack: needs owner approval and green hosted CI; not attempted.
