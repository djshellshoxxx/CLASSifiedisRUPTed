# Independent consolidation review: 094d196

Date: 2026-12-01 (America/Vancouver).
Reviewer: independent agent `/root/review_barter`.
Read-only product-source review; no remote mutation or additional full-suite run.

## Reviewed combination

- Commit: `094d196eaefb756280bdf91bb2d580da66a90726`
- Tree: `2e4cf56a82a75610e7644bbec0ca36f0d9612989`
- Original reference main: `61d2625b6b4f1766aab19b2c33ea4dca69f05a44`
- Actual main containing #178: `7a01f8296148371773478afaeea613d4b1a14d9f`

## Independently checked source integrity

For each source below, checked ancestry with `git merge-base --is-ancestor`,
enumerated its changed paths relative to original main, and compared each
complete `git ls-tree` entry (mode/type/blob/path) with the consolidated commit.
The union of those paths exactly equals the consolidated diff; no source path
overlaps another, and no changed source leaf is missing or altered.

| Source | Exact head | Changed paths | Preserved |
|---|---|---:|---|
| #178 | `94e45e58086e64cdaaa4af3e9cf19b5f1b1ed5d2` | 4 | Ancestry and exact leaves |
| #177 | `13b98941965c586bd738a85049f60d4e50e212f9` | 2 | Ancestry and exact leaves |
| #179 | `ccf1f4bc8c234e42b3fd9ed892f1fb1634c75000` | 1 | Ancestry and exact leaves |
| #180 | `39013879edbc411a54a4e7eb40384674352ecb66` | 3 | Ancestry and exact leaves |
| #181 | `eade1906b9e3b84c13ecd5a5249623cd4ba8178c` | 2 | Ancestry and exact leaves |
| #182 | `736ce92638567d278fdf80e7a3ef4312ea93f0de` | 1 | Ancestry and exact leaves |
| #183 | `87d780766b70bcde62ccc8aba9c0bf475bb813a8` | 2 | Ancestry and exact leaves |
| Prepared #184 | `f6e47e223d5a2eb6a1028c32e546ba10cab328a1` | 8 | Ancestry and exact leaves |

Total: **23 exact changed paths** from original main; **19 remaining changed
paths** from actual main containing #178. The consolidated Git tree hash matches
the parent's stated `2e4cf56a82a75610e7644bbec0ca36f0d9612989`.

## Cross-change assessment

No new blocking interaction found in the bounded review.

- #178 keeps affected exact proposal legs infeasible while admitting unrelated
  valid graph components. #179's local deadline and transactional hold-release
  semantics remain unchanged. Its shared-clock fixture is unchanged by default.
- #180 moves focus through the existing session opening/locking paths. #181
  uses the existing session-bound action queue, command/query guards, active-view
  check and session-scoped status callback. The new reset callback introduces no
  alternative session authority or focus change.
- #177 changes formatting failure handling only. Coordination deadlines and
  expiry checks use their own parsed numeric dates; the placeholder is not used
  as an authority or deadline value.
- #182 is a listing-specific test with no production change. It uses the real
  bus/harness replay path; the metrics changes do not alter its idempotency data.
- #183 normalizes failed dependency results before successful filter compilation.
  It leaves retained listing/want admission and successful query shapes intact.
- Prepared #184 changes in-memory registry definitions and series indexing.
  Production registration sites use stable literal names/help/allowed labels;
  no production caller mutates the exported frozen arrays. The PWA composition
  examined here does not instantiate or send registry telemetry. The separate
  pre-existing drop-counter policy conflict remains outside this compatibility
  approval and is not claimed resolved.

Source integrity and inspection are not substitutes for the parent's full
combined native and hosted qualification. In particular, prepared #184's
published older-head CI does not qualify its new prepared bytes.

## One useful remaining interaction regression

Add a focused durable coordination case in which an unrelated valid retained
want becomes stale after its listing is revised or withdrawn, while a separate
cycle holds inventory. Then deliver late final consent or a signed withdrawal
for the unaffected cycle and verify cancellation, local hold release, and stable
restart/refresh/replay.

Reason: coordination ingestion invokes graph feasibility before final persistence
and hold release. #178's new graph tests and #179's deadline test cover these
halves separately; the combined scenario would guard against stale unrelated
data again blocking terminal cleanup. This is a specific acceptance gap, not a
reproduced defect or an assertion that the current code fails.

The earlier #178/#179 native verification, including the preserved 60-second
timeout and subsequent isolated baseline/candidate passes, is recorded in
`independent-review-178-179.md`. No tests were rerun for this cross-change review.
