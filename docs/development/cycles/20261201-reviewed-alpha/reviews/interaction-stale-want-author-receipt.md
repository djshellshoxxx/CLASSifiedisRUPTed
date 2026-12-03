# Stale unrelated want and durable withdrawal: author receipt

Date: 2026-12-01 (America/Vancouver).
Author: agent `/root/review_barter`. This new test requires a separate reviewer;
the author's earlier reviews do not independently approve this new change.

Base: `094d196eaefb756280bdf91bb2d580da66a90726`.
Candidate: `40843b2c1f5d25d213802f5805db901ce60cf2a8`.
Changed file: `tests/integration/mutiny-persistence.test.ts`, +55/-1.
No production, policy, timeout or dependency changes; no remote mutations.

## Test behavior

The existing real signed/runtime/fake-IndexedDB fixture commits a two-party
exchange and holds inventory. A third owner's valid signed listing and want are
retained locally, then the listing is replaced by a valid signed higher revision.
The test proves the retained envelope set contains only the new revision while
the retained want still refers to the removed original CID.

A participant's signed dropout must cancel the original exchange and release
the local hold despite that unrelated stale want. Restart, refresh and replay
must preserve the cancelled state and released hold. The remote vault, which
has not ingested that withdrawal, keeps its own committed state and active hold.

## Executed evidence

Node 24.22.3, pinned pnpm 10.28.0, Vitest 5.1.0. Frozen install succeeded.

```sh
corepack pnpm exec vitest run tests/integration/mutiny-persistence.test.ts --maxWorkers=1 -t 'unrelated stale retained want'
corepack pnpm typecheck
git diff --check
```

- Final authored test first passed in 1.38 seconds (1 selected test, 17 filtered).
- Negative control replaced **only** `packages/mutiny/src/cycle_matching/admission.ts`
  with original main `61d2625` bytes. The test failed exactly at withdrawal
  ingestion with `VALIDATION_FAILED` (422), after its retained-state witness
  assertions. Invocation: 2.94 seconds.
- Exact candidate runtime was restored in a `finally` block and checked byte for
  byte. Same selected test passed again: 3.37 seconds, 1 pass/17 filtered.
- Final TypeScript and diff checks passed before commit; worktree is clean.
- Raw control output: `interaction-stale-want-redgreen.log`.

An initial authoring run failed before the withdrawal at the retained-envelope
witness: the new third-party listing had inherited revision 2 from the fixture's
published local listing, making its supposed replacement another revision 2 and
therefore a correctly detected fork. The fixture was corrected to explicitly
start the independent listing at revision 1. This was a test-fixture error, not
a production finding. Assertions and runtime were not weakened.

No broad test suite was repeated. This test uses the production kernel/domain
code and native Ed25519, with fake-IndexedDB persistence; it does not establish
native-browser durability or physical-device acceptance. Full combined-source
qualification and independent review remain with the parent coordinator.
