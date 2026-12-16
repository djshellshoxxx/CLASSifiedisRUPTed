> **STATUS (lead, after independent review round 2): NOT applied anywhere; read `W7-REVIEW-R2-OPEN-FINDINGS.md` first.**
> The reviewers confirmed the forgery fixes (TOCTOU, untrusted-engine veto, latch) but found these statements in this document **overclaim** and they must not be repeated as written:
> - Design rule 3 ("No verdict depends on a runtime probe unless pure-JS gives the same verdict") and the "engine is a veto, never the last word" wording: true for engines that behave on non-probe inputs as they do on the probe inputs; an engine that passes the probe but lies elsewhere has its `true` accepted on the `r-strict` path (reviewer: 200 of 282 forgeries accepted by such an engine). The #208 owner must accept that residual trust explicitly.
> - "Survivors: none": reviewers kept 4 surviving mutants (`record.verdict = undefined` in `startProbe` has forgery impact under concurrency; `known.pending ?? 'untrusted'` default; caller-buffer copies; post-await getter throw).
> - "T12 failed once": adding the two new heavy test files makes the shared `vitest run packages/security packages/federation` run flake T12 more.
> - The dup-protocol baseline shrink is a scanner blind spot (`Reflect.apply`), not a removal, and is order-dependent with the W8 patch: see the review doc.
> - The IR-012 / DIV-01 / protocol-port README text still says the engine leg does not reject a mixed-order R; flip it when this lands.
> - Base SHA `fcfb966` is now `bfcccd8d` / `8b470cbd` (#208 merged to `main`).

# W7 handoff: async Ed25519 verify, engine capability probe (IR-001 / FED-2)

Status: delivered as a patch against `origin/nodata/compassionate-ride-93tgkd` (fcfb966). Not merged into any stack.
One gate follow-up is needed on apply (dup-protocol baseline shrink, below).

## Problem

`ed25519VerifyStrictAsync` took its R policy (reject mixed-order, off-curve, non-canonical R) from the platform
WebCrypto engine alone. Node/OpenSSL is cofactorless and rejects those. An engine that is cofactored (ZIP-215
style), faulty, or a test double answering `true` accepts them, and the async leg would then disagree with
`ed25519VerifyStrict`. Latent today on Node, real on any other engine.

## Design

One rule: the probe selects the path and never changes the verdict for a correct engine.

1. Pre-engine gates, unchanged: S < L, canonical non-small-order R, valid A.
2. The engine is a veto, never the last word. Only an answer of exactly `true` can pass. Anything else (false,
   undefined, 1, "no", an exception) rejects or falls back, never accepts.
3. After an engine `true`, the verdict is either:
   - `r-strict` (the probe vouched for this exact engine): accept. The engine already applies the cofactorless
     equation to R, so the pure-JS verification would give the same answer. Fast path, engine cost only.
   - anything else (`untrusted`): the pure-JS `ed25519VerifyStrict` decides. A probe failure therefore costs time,
     never changes an answer. No verdict depends on a runtime probe unless pure-JS gives the same verdict.
4. Engine unavailable (no `crypto.subtle`, importKey or verify throws): pure-JS decides, as before.

The probe (`ED25519_ENGINE_PROBES`, hex constants in `primitives.ts`, frozen): an honest control that must answer
exactly `true`, and seven signatures that must each answer exactly `false`: mixed-order R of order 8, 2, 4 and a
negated order-8 component, off-curve R, S >= L, non-canonical R (y = p + 1). No small-order R probe on purpose: the
real Node engine accepts R = identity with S = k*a (it compares encodings), which would mark every real engine
untrusted. Small-order R is rejected by the pre-engine gate on every call.

Per-subtle record (`WeakMap<subtle, record>`): verdict, the exact `verify` and `importKey` function objects it was
probed with, one shared pending promise (concurrent first calls neither re-probe nor see a verdict early), a
generation counter (a superseded probe cannot overwrite a newer verdict).

Moving-target hardening (review round 2):
- Each async verify reads `subtle.verify` and `subtle.importKey` once. The probe and the real verification call
  those exact functions through one call site each (`Reflect.apply(fn, subtle, args)`), so a swap during an await
  cannot redirect the real call to something the probe did not vet.
- After the last await, `r-strict` is honoured only if the subtle still exposes the same two functions; otherwise
  pure-JS decides.
- Re-probing is bounded per subtle: initial probe, three identity changes, one retry after a probe that threw (not
  after a wrong answer). Then the subtle is latched `untrusted` and never probed again, so a subtle that mints new
  functions on every read (bind-on-get proxy) cannot make every verify pay for a probe.

Documented limit: an engine that behaves differently on the probe inputs than on other inputs is out of scope.

Code touched: `packages/security/src/cryptography/primitives.ts` only (additive; the sync leg and its tests are
unchanged). New test-only seam `asyncPureJsLeg` (not re-exported from the package index) lets tests prove which path
ran. `ed25519EngineVerdict(subtle)` is exported for tests only.

## Why not the alternatives

- Unconditional R torsion check after every engine true: +1.3 to 1.9 ms per verify (warm key 0.45 to 2.46 ms, 5.5x),
  broke the PS-130 T11 and PS-085 T12 budgets.
- Drop WebCrypto, pure-JS only: pure-JS strict on every call took the owner's mutiny-persistence file from 26 s to
  57-60 s.
- Memoise R verdicts: tried, removed once the probe made it unnecessary.

## Evidence

Tests (all green at the delivered state):
- `ed25519-engine-probe.test.ts` (new, 31 tests): constants recomputed from noble and equal to the literals, every
  probe rejected by the sync verifier, every mixed-order probe accepted by a cofactored textbook check, torsion
  orders 2/4/8 and the negated component pinned, frozen constants, real Node engine is `r-strict` with zero
  pure-JS calls over 40 verifies, cofactored / flat-true / flat-false / accept-exactly-one-probe engines are
  `untrusted`, truthy non-boolean answers are vetoes (trusted and untrusted), control strictness, probe failures
  (importKey throws, verify throws or rejects, undefined, 0, "false"), one retry after a throw then latched,
  per-subtle / per-verify / per-importKey caching, concurrent first calls share one probe, superseded probe cannot
  overwrite a newer verdict, TOCTOU swap during the awaited importKey, replacement during the engine call voids the
  verdict, identity churn (bind-on-get proxy) probes at most 4 times and is never trusted, latch holds even if an
  earlier implementation is restored, real Node accepts R = identity (why no small-order probe), pre-engine gates run
  whatever the verdict.
- `ed25519-strict-negatives.test.ts` (45 tests): R re-validation after an engine true for every torsion class,
  lenient engine via `vi.spyOn(crypto.subtle,'verify').mockResolvedValue(true)`, engine-unavailable fallback (importKey
  throws, verify throws, subtle removed, crypto removed), seeded fast-check sync-vs-async parity (600 real engine,
  600 cofactored engine, 500 flat-true), never-throws on hostile bytes (5 engines x 2 properties x 150). Note: in
  fcfb966 this file does not exist; the patch adds it whole (its first 233 lines are the pre-existing IR-001
  negatives from the integration branch, drop them if you already have that file).
- `packages/federation/src/envelope.test.ts`: the test that counted exactly one `subtle.verify` call now settles the
  probe first and clears the spy before counting (`toHaveBeenCalledTimes(1)` kept).

Mutation checks (throwaway edits to `primitives.ts`, each run against both test files):
- 32 mutants of this design, all killed: post-await identity re-check dropped / verify-only / importKey-only; real
  verify and real import reading the subtle fresh; call-through losing `this`; verdict forced r-strict or untrusted;
  untrusted engine true treated as final; truthiness instead of `=== true`; veto dropped; control and reject
  strictness; identity budget unbounded / zero; retry unbounded / absent / after wrong answers; superseded probe
  overwrite; importKey-only or verify-only identity in the cache hit; global instead of per-subtle cache; optimistic
  r-strict while pending; probe error mapped to r-strict; trust not required; constants not frozen; dropped and rotted
  constants; pure-JS fallback removed; engine throw mapped to accept; latch removed (survived once, killed by the
  latch test added for it).
- Survivors: none. Equivalent and not run: removing the `typeof fn !== 'function'` guards (Reflect.apply throws the
  same TypeError).
- Earlier rounds (previous designs, same tests mostly retained): 13 probe mutants and 13 R-check mutants killed; 3 of 4
  snapshot mutants killed (the fourth, verify against `envelope.signerDid`, is equivalent).

Gates at the delivered state on the integration stack: typecheck, spec:check, deps:check, registry:check exit 0;
`vitest run packages/security packages/federation packages/protocol-port packages/commerce packages/identity
packages/comms tests/compat`: 730 tests green.

## Verified on the owner's stack

Clean detached checkout of `origin/nodata/compassionate-ride-93tgkd` (tip bfcccd8, which is fcfb966 plus one
`tests/browser` change), patch applied: `git apply --check` also passes on fcfb966 itself; typecheck exit 0; deps:check
0 errors; contracts:check 6/7 (only the dup-protocol vanished entry) and 7/7 after `w7-dup-protocol-baseline.patch`;
`vitest run packages/security packages/federation`: 7 files, 156 tests, all pass. The integration stack (more packages,
730 tests across security, federation, protocol-port, commerce, identity, comms, tests/compat) is green as well.
`TEST-PS-085-09.T12` passes alone every time and is the one test that can exceed its wall-clock budget when the
machine is loaded (it failed once at p50 7.95 ms inside a full parallel run at load average 34, on base too).

## Measured (honest; machine load average was 15 to 34 on 4 cores, never quiet)

Microbench, in-process, interleaved base (fcfb966 primitives) vs W7, Node 22.23.5:
- Hot path, same key, CPU time per verify, 24 blocks x 1500, 3 runs: median 154.1 us base vs 155.6 us W7 (+1%); min
  142.8 vs 145.3 (+2%). The steady-state cost of the identity checks is about 2 to 3 us.
- Mixed workloads (3 runs, medians of per-run medians): single key new signature 0.229 vs 0.256 ms; distinct keys
  1.534 vs 1.617 ms; repeat same signature 0.271 vs 0.268 ms. All inside the run-to-run noise (0.93x to 1.22x per run).
  No speedup is claimed.
- First call in a fresh process (12 runs): 15.25 ms base vs 36.20 ms W7 (the probe, once per subtle object).
  Calls 2 and 3: 6.54 and 3.38 ms base vs 0.23 and 0.22 ms W7 (the probe warmed the engine). First three calls
  together: 25.2 vs 36.7 ms, about +11 ms once per process.
- Without the probe, the unconditional torsion check was 0.45 to 2.46 ms per warm verify.

`tests/integration/mutiny-persistence.test.ts` 'keeps a withdrawal slot' (a different base: the integration stack,
primitives.ts swapped between fcfb966 and W7, 6 interleaved pairs):
- Wall: base 21.0, 34.2, 42.2, 42.8, 50.5, 62.8 s (median 42.5); W7 30.5, 36.2, 40.6, 40.6, 46.1, 53.4 s (median
  40.6). The same code ranges 21 to 63 s here because of other tenants; the owner's quiet 22-24 s could not be
  reproduced and should be re-taken on their machine.
- CPU (user+sys of the vitest process, 3 pairs): base 15.1, 17.5, 15.4 s (median 15.4); W7 14.8, 15.2, 15.4 s
  (median 15.2).
- Path evidence (temporary instrumentation, removed): in that test the engine is `r-strict` after one probe, all
  43,000+ async verifies were trusted, and the pure-JS async leg ran zero times. W7 adds no pure-JS work there, so it
  is not slower than base. Where an engine is untrusted, every engine-accepted async verify pays about 1 ms of pure-JS
  verification; if a caller ever needs that cheaper, add a positive-verdict memo at the caller, as federation
  `verifyEnvelope` already does.

Federation `signatures.test.ts` T12 (`TEST-PS-085-09.T12`), run alone, measured with a throwaway copy that logged p50
(13 alternating pairs, load 28-34; temporary instrumentation confirmed all ~115 async verifies were trusted, zero
pure-JS): p50 median 0.363 ms base vs 0.402 ms W7 (+0.04 ms, about +11%), CPU per envelope 0.42 vs 0.46 ms, budget 2 ms.
It showed in both run orders (W7 first or second), so it is not an ordering artifact. The in-process microbench above
(same key, 800 to 1500 verifies per block, 4 KiB and short messages) says +1% (about +2 to 3 us), so I could not
attribute the T12 gap to `primitives.ts` and I am not explaining it away. Batch wall time (budget 250 ms) ranged 80 to
188 ms for W7 and 83 to 149 ms for base; it is load-dominated and flaky on base too.

## Review findings (round 2 of an independent 3-lens review: no P0, no P1, four P2)

| Finding | Status |
| --- | --- |
| B1 / SEC-2 / TQ-1 / B6 TOCTOU: verify/importKey re-read after awaits | Fixed: read once, one call site each via Reflect.apply, post-await identity re-check. Tests: swap during importKey, replacement during the engine call, a call keeps the functions it read |
| B2 / SEC-1 fail-open on untrusted engine true | Fixed: untrusted engine true goes to pure-JS strict. Tests: flat-true engine with wrong message, wrong S, wrong R, wrong key |
| B3 / PERF-1 / TQ-4 identity churn re-probes forever | Fixed: 3 identity misses then latch, one retry after a throw. Tests: bind-on-get proxy, retry, latch |
| B4 / GATE-1 / TQ-7 federation envelope.test.ts counted probe calls | Fixed: settle probe, `spy.mockClear()`, count stays 1 |
| TQ-2 `=== true` pin | Fixed: truthy non-boolean answers tested for untrusted and trusted engines |
| B5 / TQ-3 / TEST-1 importKey half of cache key, control strictness | Fixed: tests for replaced importKey, restore, broken replacement, control answering 1 |
| SEC-3 more torsion classes | Fixed: order-4 and negated order-8 probes, constants recomputed |
| B7 / API-1 mutable constants and seam | Fixed: frozen constants; `strictRCheck` removed (no R decode left), `asyncPureJsLeg` is a commented test-only seam, not re-exported |
| B8 real engine accepts identity R | Fixed: test asserts it, and that the async and sync legs still reject |
| TQ-8 pin zip215:false for y >= p aliases | Not applicable: `decodeStrictR` no longer exists (sync leg untouched, original inline decode). Aliases y+p for y < 19 that are on the curve are small-order (0, 1) or mixed-order (3, 4, 5, 6, 9, 10, 14, 15, 16, 18), none prime-order, so the mutant is equivalent for verdicts |
| TQ-5 warm-up API | Documented the one-time cost in the doc comment; no `warm` export (it would need `packages/security/src/index.ts`) |
| B9 IR-010 handoff stale | Updated on the integration branch (the file does not exist at fcfb966, so not in this patch) |
| DOC-1 | Refuted by the lead, ignored |

Open / for the owner:
1. dup-protocol baseline (below).
2. First-call cost (+about 20 ms once per subtle in a cold process) shows up in latency-sensitive first requests;
   a warm-up call at startup would hide it (not added, needs the package index).
3. Documented limit: an engine that is strict on the probe inputs and lenient elsewhere is trusted.

## How to apply

```
git checkout --detach origin/nodata/compassionate-ride-93tgkd        # fcfb966
git apply --check w7-handoff.patch && git apply w7-handoff.patch
git apply w7-dup-protocol-baseline.patch      # or: node tools/contracts/dup-protocol.mjs --update-baseline
corepack pnpm run typecheck && corepack pnpm run deps:check && corepack pnpm run contracts:check
corepack pnpm exec vitest run packages/security packages/federation
```

dup-protocol: the gate (`tools/contracts/dup-protocol.mjs`) finds `subtle.verify(` textually. W7 calls the engine
through `Reflect.apply(verifyFn, subtle, ...)` (the call-through the TOCTOU fix requires), so the baselined finding
`packages/security/src/cryptography/primitives.ts ed25519-webcrypto-verify ed25519VerifyStrictAsync` vanishes and the
ratchet fails until the baseline is regenerated. The change is one removed entry and nothing added
(`w7-dup-protocol-baseline.patch`; `planning/**` was outside the W7 file ownership, so it is not in `w7-handoff.patch`).
