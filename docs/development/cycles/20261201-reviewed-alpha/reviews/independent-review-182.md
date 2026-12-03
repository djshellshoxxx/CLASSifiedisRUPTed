# Independent review: ClassRupted PR #182

Review date: December 1, 2026.
Reviewer: independent audit_current_work worker.
Reviewed head: 736ce92638567d278fdf80e7a3ef4312ea93f0de.
Original base: 61d2625b6b4f1766aab19b2c33ea4dca69f05a44.

## Disposition

APPROVE the bounded test-only change. No blocking finding. The diff changes only packages/bazaar/src/listings/listings.test.ts (+25/-0). No runtime, specification, dependency, workflow, feature gate or deployment change.

This independent engineering review is not a formal submitted GitHub approval. The integration coordinator must qualify the patch on current main, because main has advanced since the reviewed original base.

## Assertion and contract review

Read the new assertion in its complete listings test context, canonical PS-002 creation specification (failure_recovery_idempotency and T08), the real Bazaar create command, createTestKernel adapter, and command-bus idempotency/publish paths.

- The test uses real bazaarDefinitions and createBus dispatch, with the existing transactional memory storage and idempotency table. The adapter passes the explicitly supplied idempotencyKey through unchanged.
- First create must return replayed:false, persist exactly one revision-1 owner draft, and emit exactly one bazaar.listing.changed event.
- Identical key and identical input must return replayed:true with the first command's original value and an empty event list.
- Different input changes both listingId (a fresh deterministic valid UUIDv7) and a valid title while preserving the same actor, tenant, command and idempotency key. The required response is specifically IDEMPOTENCY_KEY_REUSED, so ordinary invalid-input rejection cannot satisfy the assertion.
- The complete queried listing records and accumulated event sequence remain equal to the initial snapshots after replay and conflict.
- This is a domain-specific check of the existing kernel behavior; it does not falsely claim a newly fixed runtime defect.
- The source explicitly identifies a focused PS-002-06.R01 create-key replay slice. It does not include TEST-PS-002-09.T08. Two-tab editing, durable crash/reopen and the full 24-hour retention window are not tested or claimed by this added case.

## Native verification

Environment: Node v24.22.3, pnpm 10.28.0, Vitest 5.1.0. Unchanged frozen lockfile dependencies installed offline from cache with lifecycle scripts disabled.

Command:
corepack pnpm exec vitest run packages/bazaar/src/listings/listings.test.ts --maxWorkers=1

Result: 1 test file passed; 25/25 tests passed. Runtime 6.45 seconds. git diff --check passed. The detached worktree remains clean at the exact reviewed head:
 /workspace/scratch/c78d6e90d6f4/classrupted-review182

A baseline RED result is neither expected nor claimed for this test-only acceptance addition; it exercises behavior already implemented on the original base. No further optional mutation or stress expansion was warranted for this bounded review. Full combined-tree/domain/build/browser checks remain coordinator gates.

## Related #179 coordination

No additional independent approval blocker was established outside the #179 review already assigned to another worker. Its published Alpha 46414553357 and CLI 46414553371 are successful, and advisory writer claim was explicitly released in #174 comment 7277865043. The necessary integration interaction remains #178 stale-reference behavior plus #179 durable late-consent acceptance on the combined actual source. This note is not a duplicate source review or approval of #179.

No external writes, comments, reviews, merges, workflow reruns, deployment or activation were performed.
