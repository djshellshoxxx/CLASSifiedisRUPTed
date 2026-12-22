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
| PWA recall warning + UX evidence | PRV-6 (UI half), UX-1..UX-5 | `apps/pwa/src/publish-warning.ts`, `apps/pwa/src/main.ts`, i18n seed catalogs, `tests/compat/matrix-evidence-ux.test.ts`, `tests/browser/publish-recall-warning.spec.ts` | VERIFIED on merged head: `vitest run tests/compat/matrix-evidence-ux.test.ts` + relay_sync + cap8 test: 5 files, 86 tests pass; `typecheck`, `deps:check`, `spec:check` 150/150, contracts 7/7 pass. REPORTED by worker, not re-run by lead: Chromium Playwright journey 1/1, plus a11y-keyboard, listing-value, alpha, storage-lifecycle, identity-keygen specs pass; `build` ok. Chromium only; Firefox/WebKit not run. |
| Executed evidence for unverified rows | ID-2/4/5, IDM-2/3/8/9, ERR-3/4, SCH-3/6, EVT-1/2/3/5/6/8, TST-3/4, PRV-1/2/4, IOX-4/7 | `tests/compat/matrix-evidence-unverified-kernel.test.ts`, `tests/compat/matrix-evidence-unverified-privacy-platform.test.ts` | VERIFIED on merged head: 2 files, 46 tests pass; `typecheck` clean; contracts 7/7. No production code changed. Real gaps are pinned by `<ID> gap:` tests. Per-rule verdicts are in the worker report; the lead sets matrix status by hand, not from test titles. |

CAP-8 and PRV-6 relay rows stay `partially_compliant`. No relay ingest loop or server calls either module; neither is exported from `packages/federation/src/index.ts`; no persistent store, role resolver or purge adapter exists.

## In progress (workers resumed after a usage-limit cut-off; work lives on local worktree branches until merged)

- IOX-3 relay backup planner/retention/restore-drill (`packages/platform`) plus PRV-8 signal sweeper (`packages/moderation`): files uncommitted when the limit hit.

## Verdicts from the unverified-row evidence lane (REPORTED by worker; tests VERIFIED green)

- Met, no gap test: ID-2, ID-4, IDM-2, IDM-9, ERR-3, EVT-2, EVT-3, EVT-8, PRV-1 (`compliant` candidates; ID-2, IDM-2, EVT-8 have caveats noted by the worker).
- Partial or gap pinned: ID-5 (no slug allowlist), IDM-3 (holder unconstrained), IDM-8, ERR-4 (hide-forbidden is opt-in), SCH-6 (no max-items helper), EVT-1, EVT-5, EVT-6 (`platform.deadletter.replay` has no command), TST-3, TST-4, PRV-2, PRV-4 (relay blob upload accepts GPS JPEG), IOX-4, IOX-7.
- Noncompliant: SCH-3 (no previous-major window, only /v1 types exist).
- No code, no test written: PRV-9 (no redact/1 disclosure), PRV-10 (only a 24 h constant, no identifier store or purge job), IOX-5 (no F10.S01.M03 export orchestrator).
- Matrix ids are written `CTR-<FAMILY>-001:<ID>` in `planning/compliance/compliance-matrix.json`; the worker used bare ids.

## Gaps pinned by the UX evidence tests (product code not changed)

UX-1 no axe-core audit. UX-2 errors show raw English text, no retry control, destructive confirms use `window.confirm`. UX-3 `packages/i18n/messages/<locale>.json` does not exist (TS seed catalogs are the real layout); most shell strings are inline English. UX-4 approximate-money display is not used in any PWA surface. UX-5 no passphrase show/hide toggle. All five rows stay `partially_compliant`.

## Next steps

1. Merge each worker branch after its focused tests, `typecheck`, `spec:check`, `deps:check` pass.
2. Review new tests for fake passes (a gap must be pinned as a `gap` test, not asserted as compliant).
3. Update the matrix rows from the worker reports, regenerate report/status/trace once, run contracts gates.
4. Run domain suite once, alone (wall-clock test PS-085 T12 flakes under CPU load; do not edit it).

## Open owner questions

- Tombstone policy (from the CAP-8/PRV-6 worker): an author's own later chain position (seq above the tombstone's) is allowed, because bazaar `unpublish` then `publish` does this today. Blocking a listing id for good would break republish. Keep, or forbid?
- `classrup.federation.tombstone/v1` (protocol envelope) is not handled by the relay tombstone ingest, only `classrup.alpha.tombstone/v1`. Needed before OD-02 cutover?
- Publish warning is inline text above the button, not a blocking confirm step, because 15+ existing Playwright specs click "Publish signed file" and expect an immediate download. A hard confirm needs those specs edited. Keep inline, or require confirm?
- de/fr/es text of the recall warning is machine-written, not native-reviewed.
- `dist/app.js` is about 229 KiB gzip, already over the 150 KiB initial-JS budget (OBS-5) before this change (+1 KiB gzip here); no test enforces it.
- Carried over, still blocked on the owner: OD-24 (blocks MNY-5), OD-01, OD-02, OD-29, OD-30, OD-31, OD-34 (see `docs/protocol/COORDINATION.md` section 4).
