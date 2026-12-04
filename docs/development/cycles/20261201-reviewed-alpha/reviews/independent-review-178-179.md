# Independent review: ClassRupted PRs #178 and #179

Review date: 2026-12-01 (America/Vancouver).
Reviewer: independent agent `/root/review_barter`; not the author of either patch.
This is independent agent review evidence, not a submitted GitHub approval.

## Verdict

No blocking correctness or privacy defect found in either reviewed change.
Approve the changes for the normal integration process, subject to current-source
CI and actual main-push gates. Preserve the failed local full-file run below;
the successful isolated comparison does not retroactively make that run green.

## Exact sources

| Item | Identity |
|---|---|
| Original main | `61d2625b6b4f1766aab19b2c33ea4dca69f05a44` |
| PR #178 | `94e45e58086e64cdaaa4af3e9cf19b5f1b1ed5d2` |
| PR #179 | `ccf1f4bc8c234e42b3fd9ed892f1fb1634c75000` |
| Combined #178 + #179 tree | `2c8db7632e46194be887af5f2975d585cf1a6e5a` |
| #178 admission runtime blob | `8ef3409ce9ca0b86e4967207b95fefe9e4975344` |
| #179 persistence-test blob | `344eae0fc40d67d221225279f691b4153eded032` |

The combination was made only in the isolated review worktree with
`git merge --no-commit --no-ff ccf1f4bc8c234e42b3fd9ed892f1fb1634c75000`
while detached at the exact #178 head. No remote ref or PR was changed by this
reviewer. After verification the merge was aborted, leaving that worktree clean
at #178. The parent coordinates actual integration separately.

## PR #178: stale retained listing references

Reviewed the entire four-file patch, the surrounding admission and proposal
recheck code, production barter input/feasibility composition, retained-cache
tests, and relevant current-main matching/consent specifications and alpha guide.

- Signature verification and strict want-payload parsing precede missing-reference
  exclusion. Invalid signed input still fails closed.
- A present offered listing owned by another signer still throws, including when
  the requested listing is missing.
- Missing references increment the rejected count and exclude only their wants.
  No edge is inferred and no CID is redirected to a newer listing revision.
- Existing eligibility, expiry, tombstone, fork, block, unknown-identity and
  coarse-region checks remain intact.
- `recheckProposal` and the production barter feasibility path compare exact
  canonical legs. An affected proposal cannot become feasible from missing data.
- The new retained-cache tests use real signed revisions and withdrawals through
  the production command composition, checking that unrelated cycles remain
  byte-equivalent to the corresponding original suggestions.

This is compatible with the bounded alpha contract in `docs/BARTER_ALPHA.md`.
It does not establish completion of canonical relay federation or the larger
matching specifications.

## PR #179: delayed final consent on an independent local clock

Reviewed the entire test/fixture patch against current `F02.S03.M01`, relevant
`TEST-PS-021-09.T06` requirements, coordination ingestion/reconstruction, and
transactional reservation release.

- Independent per-peer clocks are opt-in; existing scenarios retain the same
  shared-clock object and behavior.
- The final consent is signed before the deadline and received promptly by three
  vaults, but arrives after the fourth vault's local deadline.
- The late vault stays cancelled, admits no late consent/evidence or cached
  commitment, and releases its local hold.
- Restart, refresh and replay cannot reopen the cancelled coordination; the
  other three vaults retain their own committed states and active holds.
- The requirement ID is a source comment, not a passing test-title claim for all
  T06 diagnostics/disclosure acceptance.

No production code changes occur in #179. The test is compatible with #178's
exact-reference admission behavior.

## Executed checks and original commands

Environment: Node `24.22.3`, pinned pnpm `10.28.0`, repository Vitest `5.1.0`.
Frozen dependency installation succeeded. No timeout or assertion was weakened.

### Exact #178 source

```sh
corepack pnpm exec vitest run packages/mutiny/src/cycle_matching/admission.test.ts tests/integration/production-barter-recovery.test.ts --maxWorkers=2
```

Result: **2 files passed; 15 tests passed; 26.06 seconds**.

### Combined #178 + #179 source

```sh
git diff --check
corepack pnpm typecheck
corepack pnpm exec vitest run tests/integration/mutiny-persistence.test.ts packages/mutiny/src/trade_proposals --maxWorkers=2
```

Diff and full TypeScript checks passed. The test command selected the persistence
test file; `trade_proposals` has no matching test file. Result: **16 passed,
1 failed out of 17; invocation 68.65 seconds**. The existing
`keeps a withdrawal slot when repeated signed evidence exhausts the ordinary budget`
case at line 409 timed out after its unchanged **60,000 ms** limit (reported
duration 60,064 ms). The new four-party deadline case passed. This is a failed
full-file run and must remain recorded as such.

### Focused baseline/candidate timeout comparison

Ran exactly this command once on original main and once on the combined source:

```sh
corepack pnpm exec vitest run tests/integration/mutiny-persistence.test.ts --maxWorkers=1 -t 'keeps a withdrawal slot'
```

| Source | Actual result |
|---|---|
| Original main `61d2625` | 1 passed, 15 filtered/skipped; invocation 41.47 seconds |
| Combined tree `2c8db763` | 1 passed, 16 filtered/skipped; invocation 55.84 seconds |

Both passed with the original 60,000 ms test limit. No functional regression was
reproduced. Timing variation and limited candidate headroom were observed; the
specific cause was not established, so CPU contention is not claimed as fact.
The isolated passes do not substitute for the recorded full-file failure or
remaining hosted integration gates. No broader test reruns were performed.

## Limits

Native Node crypto and repository Vitest ran. IndexedDB persistence tests use
`fake-indexeddb`; they are not browser/device durability or fault-injection proof.
This review did not execute browser, physical-device, deployment or full-workspace
acceptance. It did not modify product source, remote refs, PRs, production gates
or assertion/time limits.
