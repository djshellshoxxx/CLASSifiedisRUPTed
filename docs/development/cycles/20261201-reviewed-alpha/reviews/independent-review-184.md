# Independent review: prepared PR #184

Date: 2026-12-01. Reviewer: independent worker `/root/review_pwa`.

## Decision and exact source

**No blocking regression found. Approve the prepared source for ordinary gated
integration, retaining the known dropped-series accounting limitation explicitly.**

| Source | Exact commit |
| --- | --- |
| Base main | `61d2625b6b4f1766aab19b2c33ea4dca69f05a44` |
| Published PR #184 head at review | `f5a43c29c9d503630d324bb690a7c212ce030cd9` |
| Prepared cumulative candidate | `f6e47e223d5a2eb6a1028c32e546ba10cab328a1` |

The reviewer inspected both the cumulative diff from main and the incremental
diff after the published PR head. The cumulative candidate changes eight files,
with 322 additions and 9 deletions. The parent-controlled prepared worktree
remained clean and unchanged throughout this review.

## Code, functional and defensive review

### Registration snapshots and admission

Registration copies label and histogram-bucket arrays before validating and
storing them, and captures the name/help strings. Caller mutation therefore
cannot change registered identity, rendering, bucket arithmetic, later series
creation or drop attribution. Sparse bucket arrays become explicit undefined
values during copying and are rejected before registration. Duplicate declared
label names are rejected. Help text is included when deciding whether a second
registration has an identical definition.

### Configured series cap

The positive-safe-integer check rejects nonfinite values, fractions, zero,
negative values and unsafe integers before creating a registry. The default
remains 1,000. Existing retained series continue updating after the cap is
reached; excess series remain absent. Inspected production call sites use the
normal default or valid explicit limits. This does not create an exception for
the dropped-series diagnostic counter.

### Series identity

JSON encoding of the ordered declared-label values is unambiguous for supported
string values, including delimiter characters, quotes, backslashes, newlines and
lone surrogates. Label-object insertion order does not affect identity. The
existing omitted/empty-value equivalence remains unchanged. Exposition uses the
original label values; the change is to internal series identity encoding.

### Exported constants

The label allowlist and default buckets contain primitives, so shallow
`Object.freeze` protects their relevant complete structure. Inspected production
call sites do not mutate either constant. No external metrics export or
telemetry is enabled by this change.

## Verification evidence and provenance

The reviewer executed a direct probe against the actual prepared TypeScript
source using Node's native type stripping. It passed:

- Six distinct label tuples containing separator collisions, quotes,
  backslashes, newlines and lone surrogates retained independent values.
- Reversed object-property order read the same existing series.
- Both exported constant arrays were frozen.
- NaN and infinity caps threw `RangeError`.
- `Number.MAX_SAFE_INTEGER` was accepted as a valid cap.

The probe emitted:

```json
{
  "distinctTupleProbe": "6/6 pass",
  "frozenConstants": true,
  "capAdmission": true,
  "knownDropCounterLimitation": [
    {"source": "baseline", "firstDroppedCount": 1, "secondDroppedCountPresent": false},
    {"source": "prepared", "firstDroppedCount": 1, "secondDroppedCountPresent": false}
  ]
}
```

The reviewer also parsed the parent's native focused Vitest report at
`/workspace/scratch/c78d6e90d6f4/evidence/pr184-prepared-focused.json`:
**48 passed, 0 failed, 0 pending**. That suite was executed by the parent, not by
this reviewer. The parent separately reported a successful full TypeScript
check. The reviewer did not repeat those checks or count the direct probe as
additional Vitest tests.

## Known dropped-counter limitation remains open

The dropped-series counter uses the same per-metric series cap. With cap 1,
overflow in a first metric family creates its diagnostic series. Overflow in a
second family cannot create another diagnostic series and therefore is not
reported. The recursion guard prevents a diagnostic overflow loop; it does not
preserve complete accounting for all rejected metric families.

The reviewer reproduced this behavior against both main-equivalent source and
the prepared candidate. **The limitation is unchanged, neither introduced nor
resolved by this candidate.** An absolute cap on every metric family conflicts
with unbounded complete per-family drop accounting. Preserve this as an explicit
contract/policy issue. Do not silently exempt or expand the diagnostic counter,
and do not describe the PR as completing all dropped-series accounting.

## Qualification boundary

This is independent source and focused functional/defensive review approval,
not a submitted GitHub approval. Successful hosted workflows for the earlier
published head do not qualify the prepared successor. Final-source full
applicable gates and hosted qualification remain the integration coordinator's
responsibility.

No native browser execution was attempted for this metrics review. The separate
PWA review records the actual local browser-launch failures and must not be used
as browser-pass evidence for any candidate. No source edits, commits, remote
comments, PR changes or policy changes were made by this reviewer.
