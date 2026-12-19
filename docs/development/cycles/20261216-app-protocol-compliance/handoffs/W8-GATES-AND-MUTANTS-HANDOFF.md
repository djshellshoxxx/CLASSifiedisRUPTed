# Handoff: W8 gate hardening and strict-minus-one mutants (for the #208 session)

Status: implemented, tested and reviewed on a worker branch; **not merged** into `nodata/compassionate-ride-93tgkd`.
Reason: the files below are owned by the #208 session and wave 1c (`fcfb966`) independently implemented most of the
first W8 round. This handoff carries only what wave 1c does not already cover, fixed per the independent review of
`w8-merged@917dc2b` (no P0 or P1; the P2s are listed under "Review findings").

Patch: `w8-handoff.patch` (a `git diff` of the worker branch over the wave 1c stack `7e55f55`, limited to tools, planning,
docs/protocol, docs/compliance, packages/protocol-port, tests/tooling; 15 files, no app files, `app-boundary` files excluded). Source
commits on branch `worktree-agent-a5154e74eb30bb2d9`: `3ee87fc5` (protocol-port), `70a5c125` (matrix and citations), `b6c3e0f9`
(dup-protocol), `f18d3d02` (shared strip-comments, matrix titles), `7e38a91f` (test timing budget).
Verified on a clean detached `fcfb966` after `git apply`: typecheck, spec:check, deps:check, contracts:check (7/7, dup-protocol 30
findings = its baseline), baseline-prune-only vs `fcfb966`, 284 tooling tests, 265 protocol-port tests, all green.
Baselines: **no baseline file is touched; zero new entries.** The prune-only gate passes against `fcfb966` and the stack.

## What is in the patch

1. **protocol-port: a strict-minus-one verifier oracle and three single-property mutants.**
   - `src/oracles/ed25519-variants.ts` is built ON `oracles/ed25519-textbook.ts` (no second copy of the point math). It is the
     strict verifier minus exactly one property, chosen by a `VerifyRelaxation`: S < L, mixed-order key, mixed-order R,
     cofactored equation, canonical encodings. Small-order keys and R are never relaxed.
   - Mutants `verify-cofactored-accepts-mixed-order-r`, `verify-no-scalar-bound-check`, `verify-no-torsion-check`: each accepts
     exactly one forged vector, and conformance fails exactly that case. Wave 1c has no mutant for a missing `S < L` check
     (the vector `tamper/sig-malleable-S-plus-L` existed but nothing proved the suite catches its absence) and the two
     textbook mutants drop every property at once, so they cannot say which single check a suite needs.
   - `EQUIVALENT_PORT_MUTANTS` records `verify-lenient-point-decoding` as undetectable on purpose, with the reason: every
     non-canonical alias is small-order or mixed-order (the test enumerates them) and the retained checks reject those. The
     argument assumes small-order rejection runs on the decoded point; a bytes-blocklist verifier would be separated by
     `tamper/small-order-key/noncanonical-*`.
   - Tests: `ed25519-variants.test.ts` (17), extra cases in `conformance.test.ts` and `layout.test.ts`. Mutant count is pinned
     exactly (53), not a floor.
2. **dup-protocol scanner** (`tools/contracts/dup-protocol.mjs`, 29 findings, identical to the baseline).
   - Kinds added: `ed25519-library-verify` (noble, stablelib, tweetnacl), `ed25519-node-crypto-verify`, `ed25519-curve-math`
     (the Curve25519 field prime in any spelling, which a hand-rolled verifier needs; the group order is not flagged because
     `@classrup/security` exports `ED25519_ORDER`). Webcrypto detection follows aliases, `this.field`, class properties,
     destructuring, bind/call/apply, non-null `!`, parenthesised and `as` receivers; the skip for HMAC/ECDSA/RSA is anchored.
   - Comments are blanked by the new `tools/contracts/strip-comments.mjs` (regex literals and template expressions understood,
     O(1) per `/`) and the file is scanned under BOTH readings of an ambiguous `/` after `)` `]` `}`; the findings are unioned.
     The earlier doc claim "misjudging never blanks code" was false and is corrected.
   - Excluded oracle paths: the exemption needs the exact header `// independent test oracle: ...` on line 1 for every file
     under an excluded path; and the gate now fails when the baseline's `excluded_paths` differ from the code's.
   - Hostile-input tests: every new regex is bounded; two that were quadratic are fixed (an alias search and the `/` context).
3. **matrix** (`tools/contracts/matrix.mjs`): `testTitles` reads comments through the same module and keeps a title only when
   every reading shows it live (a regex literal holding a backtick used to turn a commented-out `it('FED-2 ...')` into a title
   under `source.mjs`); it drops skipped, todo, `skipIf`, `fails`, `fixme`, `xit`, `xtest`,
   `xdescribe` and everything inside a skipped describe; `ruleIdToken` rejects a `.digit` suffix as well as `-digit`
   (`FED-2` vs `FED-2.1`); `validateCoverage` and `validateMatrix` do not crash on a non-string `requirement_id`.
4. **Stale citations** (matrix DIV-01 row, `docs/protocol/INTERFACE_REQUESTS.md` IR-001/002/004, `TEMP_ADAPTERS.md` T-02):
   `verifyEnvelope` is L133, the strict check L152-153, the plain `Error('Invalid signature')` L153 (they said L136/L118).
   A test pins the DIV-01 citations to the code lines. `docs/compliance/COMPLIANCE_REPORT.md` is regenerated.

## What is deliberately NOT included (wave 1c already covers it, or it is your decision)

| Dropped | Why |
|---|---|
| `validateCoverage` in `check.mjs` | wave 1c already runs it |
| whole-token rule id inside a test title (`ruleIdToken`, `testTitles`, `LEGACY_UNTITLED`) | wave 1c's version kept; only the three deltas above are added |
| FED-2 downgrade to `partially_compliant` | wave 1c keeps `compliant` scoped to the protocol path ("compliant here means the protocol implementation, not the app path") plus a `LEGACY_UNTITLED` exemption that goes stale when a title names FED-2. Both are defensible; this is the #208 owner's call, not changed here |
| `./testing` entry split, mutants unreachable from `.` | wave 1c already ships it and `layout.test.ts` guards it |
| symlink-safe walker, prune-only baseline gate | wave 1c |
| textbook oracle, `verify-nonstrict-textbook` / `-cofactored` mutants | wave 1c; the variants oracle reuses them |
| app files | none touched; `tools/contracts/app-boundary.mjs`, `tools/deps/**`, `tools/contracts/source.mjs`, `tools/contracts/port-barrel.mjs` and `apps/**` are untouched |

## Review findings

Fixed: F-1/E-2/TQ-2 (comment blanking after a regex literal, union of both readings, doc corrected); F-2/E-1/E-3/E-4 (hand-rolled
verifier, multi-line params, non-null and parenthesised receivers, node:crypto, member-field alias); F-3 (anchored algorithm
literal); F-4 (no false positive on `x = (a + b) * 2`); F-5/E-6/TQ-4 (citations; the wave 1c FED-2 row no longer cites L136 and its
L601 and L38 are correct); E-5/F-11/TQ-5 (skipped titles, symmetric lookahead; the title-in-test rule itself is wave 1c's);
TQ-1 and F-6 (small-order key and R forgeries that the textbook oracle accepts, rejected by the variants oracle under no
relaxation, each single relaxation and all at once); F-7/E-7/TQ-7 (the oracle is built on the textbook; cross-check test agrees
on every non-small-order input, cofactorless and cofactored); F-8 (the S+L case must have run); F-9/TQ-3/TQ-8 (README wording,
alias premise asserted, exact mutant count); F-10 (`typeof` guard); E-9/TQ-6 (near-miss header test, layout test that only harness
files import `oracles/`, gate fails on `excluded_paths` drift). E-8 is covered by wave 1c.

Open or listed as known limits (the scanner header lists them; nothing is claimed beyond them):
- A verifier named `ed25519Verify*` is not flagged by name (it would put the vetted `ed25519VerifyStrict` in the baseline).
  A hand-rolled verifier whose field prime is not spelled in one of the five forms, or comes from an import, is not seen.
- A verify reached only through a callback or promise parameter (`p.then((s) => s.verify(...))`), a return value, nested
  destructuring or computed property names is not seen. `createVerify` cannot verify Ed25519 and is ignored.
- A method whose parameter default holds two levels of parentheses is not seen as a method.
- More than 400 aliases of one root in a file are reported as a finding with symbol `<alias-limit>` instead of being analysed.
- `port-barrel.mjs` is now the only gate that still reads comments through `source.mjs` (division-only reading, no regex literals).
  `strip-comments.mjs` is the drop-in (union the findings, as dup-protocol does); `source.mjs` and `port-barrel.mjs` were left
  alone as wave 1c files outside this patch's remit.
- IR-017 (owners tag a title naming FED-2 and FLG-2) is still open; the two `LEGACY_UNTITLED` rows stay until then.

## How to apply (on `fcfb966`, the tip of `nodata/compassionate-ride-93tgkd`)

```
git apply --check w8-handoff.patch && git apply --index w8-handoff.patch
corepack pnpm run contracts:report     # no change expected (the report is in the patch)
corepack pnpm run typecheck && corepack pnpm run deps:check && corepack pnpm run contracts:check
node --test tests/tooling/*.test.mjs
corepack pnpm exec vitest run packages/protocol-port
```
Or cherry-pick `3ee87fc5 70a5c125 b6c3e0f9 f18d3d02 7e38a91f` from the worker branch (same objects, same repository).
Optional: `node tools/contracts/baseline-prune.mjs --baseline-base=fcfb966` passes (no baseline changed).
