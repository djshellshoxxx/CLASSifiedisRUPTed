# Independent review: ClassRupted PRs #177 and #183

Review date: December 1, 2026.
Reviewer: independent audit_current_work worker.
Baseline: 61d2625b6b4f1766aab19b2c33ea4dca69f05a44.
No external mutations, comments, reviews, merges, workflow reruns or feature activation were performed.

## Disposition

APPROVE the bounded source changes in PR #177 at 13b98941965c586bd738a85049f60d4e50e212f9 and PR #183 at 87d780766b70bcde62ccc8aba9c0bf475bb813a8. No blocking finding identified in either diff. This independent engineering review is not a formal submitted GitHub approval and does not replace combined-tree qualification, current ownership checks or post-merge verification.

## PR #177 — date fallback

Reviewed both changed files and the full language runtime/canonical PS-113 contract. The original fallback itself could throw RangeError for an invalid Date, NaN, infinities or out-of-range epoch. The nested catch returns a visible unavailable value only after both primary and English/UTC attempts fail. Valid dates, requested options, invalid-locale fallback, and the prior valid-date fallback remain intact. The active createI18n interface delegates through the same helper. No storage, network, catalog or activation behavior changes.

Native exact-head language suite:
- Command: corepack pnpm exec vitest run packages/i18n/src/internationalization/languages/languages.test.ts --maxWorkers=1
- Result: 1 file, 29/29 tests passed.
- Baseline-runtime negative control retained candidate tests and temporarily replaced only index.ts with the baseline blob. The unavailable-date test failed with RangeError: Invalid time value; the valid-boundary control passed.
- Restored exact candidate source, both selected new tests passed (27 existing tests unselected by the targeted name filter).
- Runtime Git blob verified restored: e5ef14bb43983b6336cb1f90a6a50c9a0fae695e.
- Worktree clean after review: /workspace/scratch/c78d6e90d6f4/classrupted-review177.
- Native RED/GREEN log: pr177-native-redgreen.log.

Hosted evidence independently rechecked: Alpha 46314387218 and CLI 46314387370 completed successfully. Actual Alpha domain job 141507846325 logs show prospective checkout fd3441a730da2352292be090a17d7f1967888c58, 1,148 passed domain assertions and zero failed/pending/skipped/todo, plus 41 browser passes. These historical passes are not new test executions by this review.

## PR #183 — dependency errors

Reviewed both changed files, full filter runtime and existing filter suite, and PS-044 failure-recovery requirement and T10. Returned currency or category read-port errors now use the same generic DEPENDENCY_UNAVAILABLE as thrown port errors. This prevents unexpected internal error codes/diagnostic params escaping through the public result. Known-invalid currency/category validation results retain their documented distinct errors. Structural admission, SQL parameterization, expansion bounds, geography precision and allowed radii are unchanged.

Native exact-head filter suite:
- Command: corepack pnpm exec vitest run packages/discovery/src/search/filter --maxWorkers=1
- Result: 2 files, 18/18 tests passed, including the existing SQLite comparison/property/fuzz cases and five new dependency cases.
- Baseline-runtime negative control retained candidate tests and temporarily replaced only index.ts with the baseline blob. Three new cases failed because the runtime returned INTERNAL/status 500 and diagnostic params instead of DEPENDENCY_UNAVAILABLE/status 503; two validation/privacy controls passed.
- Restored exact candidate source, all 5/5 dependency cases passed.
- Runtime Git blob verified restored: 599455189d522d50ac4d95550e19243755867fae.
- Worktree clean after review: /workspace/scratch/c78d6e90d6f4/classrupted-review183.
- Native RED/GREEN log: pr183-native-redgreen.log.

Hosted Alpha 46416022564 and CLI 46416022591 are completed/success at this published head. Their workflow conclusions were rechecked; no fresh exhaustive log review is claimed for #183 here.

## Native environment

Node v24.22.3, pnpm 10.28.0, Vitest 5.1.0. Both detached worktrees installed unchanged frozen lockfile dependencies from the available cache with lifecycle scripts disabled; no package or lockfile changes. Both native suites executed normally. No full workspace or product browser rerun was performed by this reviewer; the integration coordinator owns combined-source qualification.

## Queue and duplicate-work risks

Historical snapshot taken before #178 merged and before prepared #184
qualification; use [QUALIFICATION.md](../QUALIFICATION.md) for the current
integration state. The original observations below are preserved.

All eight published engineering drafts #177–184 currently have successful Alpha/CLI runs. Ten open PRs are drafts: #8, #176 and #177–184. #176 is the separately owned specification port; #8 is historical selective-recovery material. #174 advisory handoffs release prior writer/integration claims and recommend #178 followed by #177 under serialized integration and actual-main verification. This review does not establish an atomic remote lock.

Historical six-donor 28-file recovery audit and full-tree census already exist in #174 comments 7277856113 and 7278057263. Do not repeat unchanged inventory or introduce competing PRs.

#184 has prepared unpublished cumulative commit f6e47e223d5a2eb6a1028c32e546ba10cab328a1, tree 32ba0590fdc9433fea55e1adfa304d47af06d2c4. It is already present in the parent's local Git object database and can be checked out directly; no archive reconstruction is necessary. Its parent chain preserves published f5a43c29c9d503630d324bb690a7c212ce030cd9 via c2f6a0eff86c239836a57cd246db3e502da54e69 and de255918fe4c052556399f5d7ba71bd1263bd337. Relative to published head, exactly four files change: metrics.ts, metric-series-key.test.ts, metric-cap-configuration.test.ts and metric-constants.test.ts. Latest owner comment 7307450990 says no writer/integration claim retained. Existing green hosted results qualify the published head only; native candidate verification and independent review remain needed. The separate drop-counter policy conflict (per-family accounting versus applying the same series cap to the internal counter) is unresolved in comment 7305966874 and must not be silently bypassed or misreported as fixed.

BlindMatch production gate remains disabled; unpublished private correction and existing candidate ownership restrictions remain in effect.
