# Independent review: stale retained want and durable withdrawal

Date: 2026-12-01. Reviewer: independent worker `/root/review_pwa`.

## Decision and exact source

**Approved for normal gated integration. No blocking finding.**

| Source | Exact identity |
| --- | --- |
| Parent | `094d196eaefb756280bdf91bb2d580da66a90726` |
| Reviewed test commit | `40843b2c1f5d25d213802f5805db901ce60cf2a8` |
| Reviewed tree | `54ce07cb8ad170be57a10d3e80ec788d1fbf9182` |

The delta is confined to `tests/integration/mutiny-persistence.test.ts`:
55 additions and 1 deletion. Production source, fixture algorithms, timeouts,
privacy policy and activation gates are unchanged.

## Oracle and actual execution path

The test starts with an actual signed two-party commitment and an active local
inventory hold, established through the existing bus, domain commands and
IndexedDB storage adapter. A separately generated third identity signs an
unrelated listing and want; the want requests a current participant's listing
but offers the unrelated listing's old content ID. The third identity signs a
valid next revision of its listing. The test explicitly confirms that retained
listing storage contains only the replacement while want storage still points
to the old content ID. This establishes the stale-reference precondition
without directly fabricating or altering stored records.

The remote participant then signs a withdrawal. The test exercises the real
`mutiny.coordination.ingest` command, signature verification, coordination
evaluation and `admitSignedGraph` feasibility path. Its fixed expectations are
local `cancelled`/`dropout`, the exact withdrawal CID as the final evidence entry,
and a released local hold. These expectations are not computed by replaying the
implementation as an oracle.

After closing and reopening the local IndexedDB adapter, the test runs the real
refresh command and replays the same signed withdrawal using the normal command
path. It compares the complete coordination state with the previously observed
cancelled state and again checks the released hold. The other peer still has
committed status and an active hold, establishing the asserted local-only
outcome. It does not claim every remote record is byte-identical.

## Evidence inspected

The reviewer inspected the authored test, existing scenario fixture, coordination
repository and production PWA composition, plus the author's actual execution
log at `classrupted-review-evidence/interaction-stale-want-redgreen.log`.

Command recorded in that log:

```sh
corepack pnpm exec vitest run tests/integration/mutiny-persistence.test.ts \
  --maxWorkers=1 -t 'unrelated stale retained want'
```

| Execution | Observed result |
| --- | --- |
| Admission-only baseline negative control | 1 selected test failed at `local.ingest(withdrawal)` with `VALIDATION_FAILED`; 17 tests excluded by the name filter |
| Restored candidate | 1 selected test passed; 17 tests excluded by the same filter |

The author reports that only `admission.ts` was replaced by its main
`61d2625b6b4f1766aab19b2c33ea4dca69f05a44` version for the negative control.
The failure location and source inspection are consistent with that control:
baseline graph admission throws on the unrelated missing reference before the
withdrawal and hold release can commit. The restored candidate reaches all
durability, replay and peer-isolation assertions.

These are the author's executions, independently inspected by this reviewer;
the reviewer did not repeat them or claim a full-suite pass. The reviewed
worktree was clean at the exact commit, and the delta passed `git diff --check`.

## Fixture and acceptance boundaries

The scenario uses native Ed25519 key generation/signatures and the actual
IndexedDB storage adapter over `fake-indexeddb`. Its own header correctly states
that it does not test passphrase/key encryption. It has separate peer stores and
bus contexts, deterministic clocks and IDs, and existing per-test storage
cleanup. The added third identity is locked in `finally`.

The fixture supplies feasibility and reservation-release ports to the actual
Mutiny domain. Its feasibility port invokes the actual admission function;
its reservation-release callback writes through the actual transactional repo.
It does not mount `createBarterRuntime`, execute the browser UI, or use an
encrypted production vault. Therefore this is meaningful signed/domain/adapter
interaction coverage, not complete PWA or encrypted-vault acceptance.

No sleeps, retries or enlarged timeouts were added; the existing 20-second
default remains in force, and the inspected selected case completes in roughly
1.4–1.7 seconds of test execution. All records, keys and exchanges are synthetic.
No real user data, network delivery, payment settlement, confidential matching
or production activation is introduced. Final combined-source full gates remain
the integration coordinator's responsibility.
