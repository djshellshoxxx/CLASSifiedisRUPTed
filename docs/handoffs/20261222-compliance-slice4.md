# Handoff: compliance slice 4 (running note)

Branch: `claude/trusting-cannon-jjcch2`, started from `main` `570e11bc` (PR #236 merged).
Status words: VERIFIED = command run, result recorded. REPORTED = worker said so, not re-run by lead. NOT DONE = not started or not finished.
This file is a running note. Update it on every push. The compliance matrix, generated report, `docs/status/*` and `planning/TRACEABILITY.md` are NOT updated yet; the lead regenerates them once at the end (`node tools/contracts/report.mjs --write`, then status/trace).

## Baseline (VERIFIED at `570e11bc`)

`typecheck` 0, `spec:check` 150/150 (0 errors, 0 warnings), `deps:check` 0 errors, `node tools/contracts/check.mjs` 7/7 PASS. Full domain suite, browser suites and CLI/tooling suites: NOT run in this session.

## Done

| Lane | Rows | Where | Evidence |
|---|---|---|---|
| Federated ingest gate | CAP-8 | `packages/federation/src/relay_sync/ingest_gate/` | VERIFIED: `vitest run packages/federation/src/relay_sync tests/compat/matrix-evidence-cap8-prv6.test.ts`: 4 files, 62 tests pass. Worker also reported `typecheck`, `spec:check`, `deps:check`, contracts 7/7 clean and two mutation checks (REPORTED). |
| Relay tombstone ingest | PRV-6 (relay half) | `packages/federation/src/relay_sync/tombstone/` | same run as above |

Both rows stay `partially_compliant`. No relay ingest loop or server calls either module; neither is exported from `packages/federation/src/index.ts`; no persistent store, role resolver or purge adapter exists.

## In progress (workers resumed after a usage-limit cut-off; work lives on local worktree branches until merged)

- IOX-3 relay backup planner/retention/restore-drill (`packages/platform`) plus PRV-8 signal sweeper (`packages/moderation`): files uncommitted when the limit hit.
- PRV-6 UI half (pre-publish recall warning in `apps/pwa`) plus UX-1..5 evidence tests: 3 commits plus uncommitted edits; i18n layout fix pending.
- Evidence tests for unverified kernel rows (ID, IDM, ERR, SCH, EVT, TST): committed `d6916ff2`; privacy/platform file (PRV-1/2/4/9/10, IOX-4/5/7) uncommitted.

## Next steps

1. Merge each worker branch after its focused tests, `typecheck`, `spec:check`, `deps:check` pass.
2. Review new tests for fake passes (a gap must be pinned as a `gap` test, not asserted as compliant).
3. Update the matrix rows from the worker reports, regenerate report/status/trace once, run contracts gates.
4. Run domain suite once, alone (wall-clock test PS-085 T12 flakes under CPU load; do not edit it).

## Open owner questions

- Tombstone policy (from the CAP-8/PRV-6 worker): an author's own later chain position (seq above the tombstone's) is allowed, because bazaar `unpublish` then `publish` does this today. Blocking a listing id for good would break republish. Keep, or forbid?
- `classrup.federation.tombstone/v1` (protocol envelope) is not handled by the relay tombstone ingest, only `classrup.alpha.tombstone/v1`. Needed before OD-02 cutover?
- Carried over, still blocked on the owner: OD-24 (blocks MNY-5), OD-01, OD-02, OD-29, OD-30, OD-31, OD-34 (see `docs/protocol/COORDINATION.md` section 4).
