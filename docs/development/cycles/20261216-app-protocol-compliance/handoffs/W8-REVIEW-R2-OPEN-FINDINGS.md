# W8 review round 2: open findings (NOT fixed)

Reviewed commit `dd709671` (branch `worktree-agent-a5154e74eb30bb2d9`, base `7e55f55`). No P0/P1. Status: **patch is NOT ready to apply as is**; no third fix round was run (work wound down at the owner's instruction, relayed). The patch applies cleanly on `bfcccd8d`/`8b470cbd` and passes its own gates there (reviewer re-ran: typecheck, spec, deps, registry, contracts 7/7, 284 tooling, 265 protocol-port, Node 22 and 24), but the P2 items below are real defects of the scanner/oracle changes.

Source: independent three-lens review (behavior, protocol/security, test-quality) with an adversarial verifier per lens.
Severity: P0 exploitable/data loss/forgery, P1 correctness/security bug, P2 gap/regression risk, P3 nit.
Verdict is the verifier's: `confirmed` = reproduced by the verifier, `unverifiable` = verifier could not decide.

Counts (non-refuted): P2/confirmed x19, P3/confirmed x16

## Author claims not confirmed

- [refuted] (behavior) Handoff doc has no overclaims — See E2-8: 29 vs 30 findings, stale 'tip', 'enumerates them' partial, 'O(1)' is O(40). The core claims (15 files, 0 baseline, counts 284/265, 413/501) are true.
- [unverified] (protocol-security) 4b. dup-protocol kinds ed25519-library-verify, ed25519-node-crypto-verify, ed25519-curve-math; strip-comments scans both readings of ambiguous `/` — The kinds exist and the union logic is as described, but fail-open gaps remain: CR/U+2028/U+2029 after `//` (E-R2-3), destructure and inline require/import evasions (E-R2-4), upper-case hex prime (E-R2-5), `default`/`instanceof`/postfix `!` `++` `--` regex misreads (E-R2-9). New regexes are super-linear on whitespace runs (E-R2-1, E-R2-2).
- [unverified] (protocol-security) 6. EXTRA: a commented `it('FED-2 ...')` after a regex literal holding a backtick was read as live; fixed so a title counts only if every reading shows it live — Fixed for the backtick-in-regex case (the added test passes). The 'every reading' rule does not cover misreads common to both readings: `total! / count; // it('FED-2 commented out', ...)` and `a++ / 2; // it('FED-2 ...')` still return the commented title as live (E-R2-9).
- [refuted] (protocol-security) 7. Known limits documented (name-based verifier, callback aliases, primes not in five forms, createVerify; port-barrel.mjs + source.mjs untouched) — The listed limits are real and port-barrel.mjs/source.mjs are untouched (git diff). 'Nothing is claimed beyond them' (handoff L76) is false: unlisted evasions are `const { verify } = ed`, inline `require(...).verify` and `(await import(...)).verify`, upper-case hex prime, and line terminators CR/LS/PS (E-R2-3, E-R2-4, E-R2-5). port-barrel is evaded by `const r = /\/\//; export * from './oracles/x.
- [unverified] (protocol-security) 8. Hostile-input timing budget raised 2500 to 6000 ms (7e38a91f) after one flake; quadratic cases take 10 s+ — Commit 7e38a91f changes only that constant. The flake cause is plausible: the worst legitimate linear case is 'type imports' 1140ms wall and 445ms CPU on this box (load 28-33 on 4 cores), so 2500 left about 2.2x wall headroom. 6000 is not justified as a guard: the 17 hostile inputs contain none of the cubic or quadratic families (E-R2-1, E-R2-2), the budget is wall-clock (wall about 2x CPU under l
- [refuted] (protocol-security) Handoff doc W8-GATES-AND-MUTANTS-HANDOFF.md accurate — 29 vs 30 findings (L32 vs L12-13), stale 'tip' (L88), 'every new regex is bounded' (L42) and 'nothing is claimed beyond them' (L76) are false (E-R2-13). Not in the patch.
- [unverified] (test-quality) Claim 8 / budget: timing budget raised 2500 -> 6000 ms is justified and still catches the quadratic regressions — Partly: 6000 catches planted regressions >= ~8 s (50.7 s, 12.4 s, 12.6 s, 8.3 s) but a 25x-slower 3.7 s regression passes standalone and was killed only under heavier load, so the assertion is load-dependent both ways (TQ-4). Linear worst case here is 1.2 s, so 6000 gives ~5x headroom. A CPU-time scaling-ratio test (ratio<8) was prototyped and validated: base 4.1-4.5, 12/12 pass under extra load, 
- [refuted] (test-quality) Claim 7: known limits documented — Header omits evasions found on the unmutated tree: destructure/detach/.call/.apply/inline require()/import() on node:crypto and noble (TQ-6), alias chains >= 5 (TQ-7), uppercase/0X hex prime and BigInt/Math.pow spellings (TQ-5). The pinned 'known limits' test certifies the incomplete list.
- [refuted] (test-quality) Handoff doc has no overclaims — Section 2 says 29 findings (line 32) vs 30 actual (TQ-11); test counts (17), files (15), bytes (151846), mutants (53) and the 'hostile tests' counts check out. 'every new regex is bounded' is loose wording.

## Open findings

### E-R2-1 — P2 (confirmed, protocol-security)

- Where: `tools/contracts/dup-protocol.mjs:112`
- Finding: New LIBRARY_IMPORT / NODE_CRYPTO_IMPORT regexes are cubic on a whitespace run after `import`, so hostile input hangs the gate. Handoff says 'every new regex is bounded'.
- Evidence: Ran scanText('packages/a/src/h.ts','import'+' '.repeat(k)) on dd709671: k=500 1047ms, 1000 2925ms, 2000 18318ms. Base bfcccd8d: 0ms at k=2000 and 30000. No size cap in scanText. Superlinear, base fast.
- Suggested fix: Collapse whitespace runs before scanning (replace /[ \t]{2,}/ with ' ' on the stripped text, offsets are not needed for findings) or make the group unambiguous: `import\s+(?:type\s+)?([^;'"\s][^;'"]{0,1499}?)\s+from`. Add a whitespace-run family to the hostile test.

### E-R2-2 — P2 (confirmed, protocol-security)

- Where: `tools/contracts/dup-protocol.mjs:176`
- Finding: Quadratic regexes: collectAliases `assign` (L176) on one long line without `=`, `;` or newline, and FIELD_PRIME[0] (L121) plus other `\s*\s*` shapes on whitespace runs. Whitespace comes from blanked comments.
- Evidence: 'a:'.repeat(k/2): 20k 739ms, 40k 1927ms (base 17ms/0ms). 'const P = 2n ** 255n'+spaces: 20k 1681ms, 40k 6590ms (base 0ms). Quadratic, reproduced.
- Suggested fix: Bound the annotation: `(?::[^=\n;]{1,200})?`. Collapse whitespace runs before scanning, or drop the redundant `\s*` around the optional `\)?`. Add both families to the hostile test.

### E-R2-3 — P2 (confirmed, protocol-security)

- Where: `tools/contracts/strip-comments.mjs:36`
- Finding: Comment blanking ends a `//` comment only at \n. JS also ends it at \r, U+2028 and U+2029, so live code after them is blanked and every scanner kind misses it (fail open).
- Evidence: scanText('// c'+sep+"await crypto.subtle.verify('Ed25519',k,s,m);"): LF and CRLF flagged; CR, U+2028, U+2029 all []. importSpecifiers("// c\rexport * from './oracles/x.ts';") = [] (LF control gives the spec). node actually runs code after U+2028 and CR (printed LIVE-U2028, LIVE-CR). strip-comments.mjs:36 uses indexOf('\n') only.
- Suggested fix: Find the end of `//` with /[\n\r  ]/ (one scan, linear), and keep those characters (not replaced by a space) in the output. Add tests for \r,   and  .

### E-R2-4 — P2 (confirmed, protocol-security)

- Where: `tools/contracts/dup-protocol.mjs:258`
- Finding: The new library and node:crypto verify kinds have trivial evasions not in 'Known limits': shorthand destructuring of the imported namespace, and an inline require()/import() expression used directly.
- Evidence: scanText returned [] for: `const {verify}=ed` (noble ns), `{verify: v}=ed`, `{verify}=ed25519` (curves), `const {verify}=c` (node:crypto ns), require('@noble/ed25519').verify(...), (await import('@noble/ed25519')).verify(...), require('node:crypto').verify(...), (await import('node:crypto')).verify(...). Controls ed.verify / c.verify / const {verify}=require('crypto') flagged. Header Known limits lists only nested destructuring and other modules; these shapes unlisted.
- Suggested fix: Reuse the webcrypto destructure regex with the library and node namespaces as roots. Add a rule for `require\(['"]MODULE['"]\)\s*\.\s*verify` and `\(\s*await\s+import\(...\)\s*\)\s*\.\s*verify`. Otherwise list them in Known limits, tests included.

### E-R2-5 — P2 (confirmed, protocol-security)

- Where: `tools/contracts/dup-protocol.mjs:125`
- Finding: Field-prime hex pattern is only half case-insensitive: upper-case `0x7FFF...ED` and `0X7f...` are not detected, so a hand-rolled verifier evades ed25519-curve-math by upper-casing the constant.
- Evidence: scanText on `export const P = 0x7FFF...FED;` (upper, with and without n) = []; `0X7fff...ed` = []; lowercase control = ed25519-curve-math. Regex hard-codes lowercase `0x7f`.
- Suggested fix: Use the `i` flag: /(?<![\w$])0x7f{1}f{60}ed... with `/gi`, or `0[xX]7[fF]{61}[eE][dD]`. Add upper-case and `0X` cases.

### E-R2-6 — P2 (confirmed, protocol-security)

- Where: `tools/contracts/matrix.mjs:100`
- Finding: closingParen does not understand regex literals, so one unbalanced `)` in a regex inside a skipped describe ends the skip early and the inner titles count as live evidence. The claim 'everything inside a skipped describe is dropped' does not hold.
- Evidence: testTitles("describe.skip('suite', () => {\n const re = /\\)/;\n it('FED-2 inside skipped', () => {});\n});\n",'x.test.ts') = ["FED-2 inside skipped"]. String-paren variant and plain skip control = []. closingParen (matrix.mjs:100-116) tracks only quotes.
- Suggested fix: Compute the skipped range from a token-aware pass (reuse strip-comments scanning state), or treat any skipped call whose body contains a `/` regex as unprovable and fail closed. Add the regex-paren case to the skip test.

### E-R2-7 — P2 (confirmed, protocol-security)

- Where: `tests/tooling/contracts-dup-protocol.test.mjs:593`
- Finding: The 2500 to 6000 ms wall-clock budget is explained by load, but it does not guard the regressions it exists for. The suite has no input for the cubic and quadratic cases above, and the loosened wall budget is a fragile oracle.
- Evidence: Budget went 2500 -> 6000 in 7e38a91f; other wall budgets 1500/2000 (matrix.test:430, port-barrel.test:227, doc-citations:130, dup-protocol.test:266). 17-case hostile set has no whitespace-run or `a:` chain input and the test passes (5.7s) while E-R2-1/2 exist. Measured worst: 'bare import keywords' 1238ms wall/461 cpu, 'type imports' 1131/435 on load avg ~25-30 box, matching the finding. Wall-vs-cpu fragility argument is judgment, coverage gap is factual.
- Suggested fix: Assert scaling, not wall time: take the min of 3 runs of process.cpuUsage() at n and 4n and assert t(4n) <= 8*t(n) + 50ms. Prototype on this tree: linear controls 'bare import keywords' ratio 4.2 and 'type imports' ratio 4.1; defects 'prime+ws' 14.4, 'a:-chain' 14.8, 'import+ws' 57.1 (n=500, 4n=2000). Each case runs in under 1s. Keep one loose absolute backstop (e.g. 30s) and use it for every timing test.

### E-R2-8 — P2 (confirmed, protocol-security)

- Where: `tools/contracts/port-barrel.mjs:45`
- Finding: Pre-existing and acknowledged, but the patch ships the fix and leaves the gate on the weak stripper: port-barrel (the gate that keeps forgeable-verifier mutants and oracles out of the root barrel) is evaded by one regex literal on the same line.
- Evidence: importSpecifiers("const r = /\\/\\//; export * from './oracles/x.ts';\n") = []; control without regex = ["./oracles/x.ts"]. port-barrel.mjs:21,45 uses source.mjs stripComments; diff stat shows port-barrel.mjs and source.mjs untouched. Handoff L83-85 admits it. Pre-existing as the finding says.
- Suggested fix: Switch port-barrel to strippedReadings and union the specifiers, as dup-protocol does. This is a few lines in the patch. Or fail the gate when a line holds a regex literal next to an import/export keyword.

### E2-1 — P2 (confirmed, behavior)

- Where: `tools/contracts/dup-protocol.mjs:194`
- Finding: New webcrypto reach flags non-call reads of subtle.verify and variable-algorithm HMAC/ECDSA verifies. These are new false positives that cannot be baselined (prune-only). A sibling security tree flips PASS to FAIL.
- Evidence: Ran new vs old (7e55f55) scanText: `typeof subtle.verify`, `known.verify === subtle.verify`, `const verify: unknown = subtle.verify`, `subtle.verify.name`, variable-alg HMAC/ECDSA verify with no ed25519 in file: OLD [], NEW ed25519-webcrypto-verify. Real tree wf_33526e5d @43746e3a with --root: OLD `PASS 29 match baseline`, NEW `FAIL 31 findings` adding primitives.ts ed25519EngineVerdict, engineTrustOf (non-verifying code). Baseline is prune-only (baseline-prune.mjs).
- Suggested fix: Report only calls, or detached refs that are bound/called later (`const v = subtle.verify` then `v(`). Drop `===`, `typeof` and `.name` reads. Skip a variable algorithm when the file never mentions ed25519, or document that it needs a rewrite. Add the 43746e3a snippets as clean controls.

### E2-2 — P2 (confirmed, behavior)

- Where: `tools/contracts/strip-comments.mjs:36`
- Finding: A `//` comment is ended only by LF. JS also ends it at lone CR, U+2028 and U+2029, so real code after them is blanked. This is a fail-open of the same class the patch claims to close, and it is not in the header known-limits.
- Evidence: `// c<CR|U+2028|U+2029>export ... crypto.subtle.verify('Ed25519',...)`: OLD finds it, NEW returns []. LF and CRLF found. JS eval confirms CR/LS/PS end a line comment; esbuild parses the CR file with the verify call live. Not in header known-limits (read lines 36-60).
- Suggested fix: End line comments at /[\n\r  ]/ (same for string termination). Add hostile tests for the three terminators. List JSX text under known limits.

### E2-3 — P2 (confirmed, behavior)

- Where: `packages/protocol-port/src/oracles/ed25519-variants.ts:2`
- Finding: The oracle header and README say each strict property is pinned by a vector. The single relaxation acceptMixedOrderKey (prime-order R, k%8==0) is a real forgery no corpus vector kills. It is neither a mutant nor in EQUIVALENT_PORT_MUTANTS. acceptMixedOrderR alone (cofactorless) is provably equivalent but undocumented.
- Evidence: Vitest probe in scratch worktree: A=aB+T8, R=rB, msg ground k%8==0, S=r+k*a. A kind mixed-order, R prime-order. strict=false, variant none=false, {acceptMixedOrderKey:true}=true, {acceptMixedOrderR:true}=false. Ran runConformance + diffPorts on a key-only strictMinusOne mutant: failing [] and empty diff (survives); key+R mutant fails only key-pinned-wire. Header line 2 says mutants 'prove each property is pinned by a vector'. R-only is equivalent (prime-order key => R torsion can't cancel) and undocumented.
- Suggested fix: Add vector `tamper/mixed-order/key-prime-r-k8` (honest-looking signature under a mixed-order key) and mutant `verify-no-mixed-order-key-check` ({acceptMixedOrderKey:true}). Record acceptMixedOrderR-only (cofactorless) as equivalent with the subgroup argument. Reword the header and README.

### E2-4 — P2 (confirmed, behavior)

- Where: `tools/contracts/strip-comments.mjs:5`
- Finding: Matrix `testTitles` still reads a commented-out title as live after a postfix `++`/`--` division. `+` and `-` are in REGEX_PRECEDERS, so `i++ / 2` starts a regex reading in BOTH readings and the intersection does not help. Claim 6 is only partly fixed.
- Evidence: testTitles("let n = i++ / 2; // it('FED-2 fake', () => {});") => ["FED-2 fake"]; i-- with block comment => same; `(a + b) / 2` control => []. + and - are in REGEX_PRECEDERS so both readings agree.
- Suggested fix: Treat `++`/`--` as closers: add `++` and `--` to the ambiguity set that regexAfterCloser covers, and drop `+` and `-` from REGEX_PRECEDERS when doubled. Add the two cases to the hostile test.

### E2-5 — P2 (confirmed, behavior)

- Where: `tools/contracts/matrix.mjs:100`
- Finding: closingParen ignores regex literals, so a skipped describe closes early at an unbalanced `)` inside a regex and its inner titles count as live. This contradicts the claim that everything inside a skipped describe is dropped.
- Evidence: testTitles("describe.skip('S', () => { expect(s).toMatch(/\\)/); it('FED-2 inside skipped', ...) })") => ["FED-2 inside skipped"] (leaks). `/\\(/` variant and plain-regex control => [] (over-skip, fail-closed). closingParen only handles quote/backtick strings (matrix.mjs 100-114), docstring promises everything inside skipped describe is dropped.
- Suggested fix: Scan the skipped body with the same tokenizer as strip-comments (regex-aware, in both readings), or skip by indentation or brace depth on stripped code. Add a regression test with `/\\)/` and `/\\(/`.

### TQ-1 — P2 (confirmed, test-quality)

- Where: `tools/contracts/strip-comments.mjs:5`
- Finding: The regex-vs-division decision (the core of the new module) is almost entirely unpinned by tests: 47 of 56 mutants survive.
- Evidence: Ran mutants vs dup+matrix tests: removing ',' ':' '{' from REGEX_PRECEDERS, keywords return/case/in/of, '}' closer (S38), empty-before (S39), class [ ] (S40), regex newline stop (S42), string newline stop (S43), slice(-40)->slice(-3) (S51) all SURVIVED; only '=' removal killed. S01 ('(' removed) also survives full tooling suite (413 pass) and contracts:check 7/7. Fail-open repro: with S01, `t.replace(/\/\//g,""); return crypto.subtle.verify(...)` scans to []; unmutated gives ed25519-webcrypto-verify:f.
- Suggested fix: Add a table-driven test in contracts-dup-protocol.test.mjs: for each preceder char and each keyword assert stripComments keeps `//` inside a following regex literal (`x${c}/\\/\\//.test(s)`, `${kw} /\\/\\//`), plus `}` closer, leading regex at file start, class `[/]`, newline-terminated regex/string, template `\\``, nested `${ {} }`, unterminated `/*`. Each row is a one-line kill for a surviving mutant.

### TQ-2 — P2 (confirmed, test-quality)

- Where: `tools/contracts/dup-protocol.mjs:360`
- Finding: The union of both readings is one-sided in tests: scanning ONLY the regex-after-closer reading (dropping the default division reading) survives everything, yet that reading alone hides real code.
- Evidence: Mutant U2 (scanText loop over only stripComments(raw,{regexAfterCloser:true})) SURVIVED dup+matrix; mirror U1 killed. Repro src from finding: stripComments(src) keeps 'subtle.verify' = true, regexAfterCloser:true = false; scanText still finds webcrypto-verify:f only via division reading.
- Suggested fix: Add the `(a) / 2; ... "a///b"; crypto.subtle.verify(...)` line to the union test and assert scanText finds it AND that each reading alone behaves as documented (division keeps it, regex hides it). Use a comment body with a real hit (`// crypto.subtle.verify(alg...)` in an ed25519 file) in the ordinary-code test so a false positive from either reading is visible.

### TQ-3 — P2 (confirmed, test-quality)

- Where: `tools/contracts/dup-protocol.mjs:165`
- Finding: ALIAS_LIMIT / '<alias-limit>' fail-closed branch is documented (header, handoff) but has zero tests; its stated performance rationale is not evidenced.
- Evidence: grep tests/ for alias-limit/ALIAS_LIMIT/tooMany: zero hits. A8 (400->4000000), A8b (tooMany=>false), U6 ('<alias-limit>'->'<module>') all SURVIVED. Probe: 399 aliases -> symbol f; 401 and 3000 -> '<alias-limit>'. With guard disabled 3000 aliases scan 84 ms (guarded 93 ms); 399 aliases + 25000x'  x = a ' hostile tail 262 ms vs 284 ms guarded. Perf rationale not evidenced.
- Suggested fix: Add a test: 401 aliases -> exactly one finding with symbol '<alias-limit>'; 399 -> normal symbol; both for webcrypto, library and node:crypto paths (three tooMany returns). Either add a hostile input that actually makes the unguarded alternation slow or drop the performance claim.

### TQ-4 — P2 (confirmed, test-quality)

- Where: `tests/tooling/contracts-dup-protocol.test.mjs:593`
- Finding: 6000 ms wall-clock budget is environment-sensitive in both directions; replace with a CPU-time size-scaling ratio (validated: passes on base 12/12 under heavy load, fails on every planted quadratic regression).
- Evidence: Standalone hostile-case max 856 ms under load avg ~24 (budget 6000). Mutating rename regex [^{}]*? -> [^]*? raised max to 2776 ms, still < 6000, so the planted regression passes the wall-clock test. Their proposed rvq/scaling.test.mjs (CPU-time 4x ratio < 8) passed on base twice and FAILED on that same rename mutant ('node crypto imports' ratio 11.9). Flake-under-load half not demonstrated (no flake seen), but the insensitivity half is real.
- Suggested fix: Use the ratio test above (or keep one very loose 30 s wall-clock sanity bound) instead of `ms < 6000`; apply the same shape to the matrix hostile test (budget 1500) for consistency.

### TQ-5 — P2 (confirmed, test-quality)

- Where: `tools/contracts/dup-protocol.mjs:125`
- Finding: ed25519-curve-math misses the uppercase hex spelling of the field prime (and 0X prefix); the header lists 'the 0x7fff...ffed literal' as covered and tests only exercise lowercase.
- Evidence: Probe: lowercase 0x7fff..ffedn -> [ed25519-curve-math]; same literal with uppercase digits -> []; 0X upper -> []; 0X lower -> []; 0x7F + lowercase tail -> []; BigInt(Math.pow(2,255))-19n, 2n**255n - BigInt(19), -19n + 2n**255n all -> []. Mutant P9 ([fF]{60}[eE][dD] -> lowercase) SURVIVED.
- Suggested fix: Make the hex form case-insensitive: /(?<![\w$])0x7f[f]{60}ed n?(?![\w$])/gi (and 0X); add upper/mixed-case rows to the spellings test; add the mixed BigInt/Math.pow spellings to the documented limits.

### TQ-6 — P2 (confirmed, test-quality)

- Where: `tools/contracts/dup-protocol.mjs:286`
- Finding: New node:crypto and library kinds are evaded by trivial forms the webcrypto kind already handles; tests only cover direct calls and the header limit list does not mention these.
- Evidence: Probe all return []: `const { verify } = crypto` (node:crypto), `const v = crypto.verify; v(...)`, crypto.verify.call, .apply, require('node:crypto').verify(...), (await import('node:crypto')).verify(...), `const { verify } = ed` (noble), (await import('@noble/ed25519')).verify(...). Controls detected: crypto.verify, const v = ed.verify, webcrypto.subtle.verify, `subtle as s`. Mutant C2 (accept() call check dropped) SURVIVED. Header known-limits do not list these forms.
- Suggested fix: Add the destructure-from-namespace, detached/.call/.apply and inline require/import() chain forms to the node:crypto and library detectors (mirror the webcrypto `destructured`/bind handling), or list them in the header Known limits and in the pinned-limits test with an assertion that they are NOT found.

### E-R2-10 — P3 (confirmed, protocol-security)

- Where: `tools/contracts/dup-protocol.mjs:321`
- Finding: curveMathHits strips numeric-separator underscores, so match indices shift and enclosing() can attribute the finding to the wrong symbol, which makes the baseline key unstable.
- Evidence: Source `function a(){}\nconst x = <40 digits with underscores>;\nfunction victim(){return 2n ** 255n - 19n;}` gives symbol 'a'; same without underscores gives 'victim'. curveMathHits returns indices into the underscore-stripped copy (dup-protocol.mjs:321-326).
- Suggested fix: Strip separators with a same-length replacement (replace `_` by a space-free placeholder is wrong), or scan `text` with patterns that allow `_?` between digits.

### E-R2-11 — P3 (confirmed, protocol-security)

- Where: `tools/contracts/strip-comments.mjs:52`
- Finding: code() and template() recurse once per nested `${`, so about 3000 nested template expressions overflow the stack and the gate throws.
- Evidence: stripComments('`${'.repeat(d)): d=2000 ok, 3000/5000/8000 RangeError Maximum call stack size exceeded on node v22.23.5; scanText also throws. check.mjs:21-22 catches as 'gate threw', so fails closed.
- Suggested fix: Make the template-expression stack explicit (iterative with a depth array) or cap depth and treat the rest as code.

### E-R2-12 — P3 (confirmed, protocol-security)

- Where: `packages/protocol-port/src/layout.test.ts:90`
- Finding: The new 'only harness files import oracles' test matches only single-quoted `from './oracles/...'`. Double-quoted, dynamic or `import './oracles/x'` imports evade it.
- Evidence: layout.test.ts:90 regex /from\s*'(?:\.{1,2}\/)+oracles\// tested: matches only `from './oracles/x.ts'`; false for `from "./oracles/x.ts"`, import('./oracles/x.ts'), require(...), `import './oracles/x.ts'`.
- Suggested fix: Use /(?:from|import|require)\s*\(?\s*['"`](?:\.{1,2}\/)+oracles\// .

### E-R2-13 — P3 (confirmed, protocol-security)

- Where: `docs/development/cycles/20261216-app-protocol-compliance/handoffs/W8-GATES-AND-MUTANTS-HANDOFF.md:42`
- Finding: Handoff overclaims and has internal errors.
- Evidence: Mostly true, one factual error in the finding. True: L42 'every new regex is bounded' contradicted by E-R2-1/2; L76 'nothing claimed beyond' contradicted by E-R2-3/4/5; L88 says fcfb966 is the tip of nodata/compassionate-ride-93tgkd but origin tip is bfcccd8d (fcfb966a is its parent); handoff says patch limited to listed paths so docs/development handoff is not in it. Handoff is internally inconsistent (L12 says 30 findings, L32 says 29). CORRECTION: the right number is 29, not 30. Baseline JSON has 29 findings (9+4+8+7+1) and the gate prints 'PASS dup-protocol: 29 findings match baseline'. So L12 is the wrong one and the suggested fix '29 to 30' goes the wrong way.
- Suggested fix: Fix 29 to 30 and the tip. Replace the 'bounded' and 'nothing claimed beyond' sentences with the measured limits, or fix E-R2-1 to E-R2-5 first. Ship the doc with the patch or inline its Known-limits table into the scanner header.

### E-R2-9 — P3 (confirmed, protocol-security)

- Where: `tools/contracts/strip-comments.mjs:5`
- Finding: Regex-vs-division heuristics still misread in BOTH readings, so a commented-out test title can count as live and `default` / `instanceof` regexes hide code.
- Evidence: testTitles("const r = total! / count; // it('FED-2 commented out',...)") = ["FED-2 commented out"]; same for a++ / 2 and a-- / 2; control with plain `total / count` = []. scanText('export default /\\/\\//; await crypto.subtle.verify(...)') = [] and `x = y instanceof /[/*]/; ...` = []; control flagged. REGEX_PRECEDERS has ! + -, REGEX_KEYWORDS lacks default/instanceof.
- Suggested fix: Treat `!`, `++`, `--` as ambiguous (add them to the second reading only) and add `default`, `instanceof`, `extends` to REGEX_KEYWORDS.

### E2-10 — P3 (confirmed, behavior)

- Where: `tools/contracts/dup-protocol.mjs:1`
- Finding: Library detection gaps are missing from the header's known-limits. Matrix NOT_RUN misses `.fail` and `.failing`.
- Evidence: scanText: `const { verify } = ed25519;` after noble/curves import => []; direct `ed25519.verify` control flagged; `(await import('@noble/ed25519')).verifyAsync(...)` => []; `BigInt(2) ** 255n - 19n` => []; `2n ** 255n - 19n` control flagged. testTitles: `test.fail(...)` and `it.failing(...)` returned as live titles; `it.runIf(false)` kept while `skipIf(true)` dropped. Header known-limits (lines 41-60) list none of these.
- Suggested fix: Add `{ verify } = <library object>` destructuring and dynamic-import members to the scan, or list them in the known-limits test phrases. Add `fail` and `failing` to NOT_RUN.

### E2-11 — P3 (confirmed, behavior)

- Where: `tools/contracts/dup-protocol.mjs:1`
- Finding: Runtime cost went up about 4.5x. This is informational and not a regression gate.
- Evidence: Timed `node tools/contracts/check.mjs` three runs each: 7e55f55 worktree 0.67-0.83 s, patched dd709671 2.69-2.85 s (about 3.4x, noisy box load ~34; claim 4.5x same order). Informational only, no gate, no regression in behaviour.
- Suggested fix: None needed. Optionally scan both readings only when a file contains `)`/`]`/`}` followed by `/`.

### E2-7 — P3 (confirmed, behavior)

- Where: `tools/contracts/dup-protocol.mjs:410`
- Finding: excludedMismatch makes runDupProtocol fail, but check.mjs (not in patch) builds its error list only from added/vanished/symlinks. `contracts:check` shows `FAIL dup-protocol (30)` with no reason.
- Evidence: Appended an excluded_paths entry to the baseline: `node tools/contracts/check.mjs` prints `FAIL dup-protocol (29)` / `RESULT: FAIL (6/7 gates)` with no reason line; `node tools/contracts/dup-protocol.mjs` prints the excluded_paths reason. check.mjs lines 42-49 map only added/vanished/symlinks; check.mjs not in the patch (diff --stat empty).
- Suggested fix: Add `...(res.excludedMismatch ? ['baseline excluded_paths differs from EXCLUDED_PATHS'] : [])` to the dup-protocol errors in check.mjs, or ship that one-line change in the patch.

### E2-8 — P3 (confirmed, behavior)

- Where: `docs/development/cycles/20261216-app-protocol-compliance/handoffs/W8-GATES-AND-MUTANTS-HANDOFF.md:32`
- Finding: Handoff overclaims or contradicts itself.
- Evidence: Handoff L12-13 says dup-protocol 30 findings = baseline, L32 says 29 identical to baseline (self-contradiction). Baseline entries: 7e55f55=29, fcfb966=30, bfcccd8d=30. L88 calls fcfb966 'the tip' but origin/nodata/compassionate-ride-93tgkd = bfcccd8d (fcfb966 is an ancestor). Test enumerates only y+P (y 0..18) aliases, not canonical-y x=0 sign-bit twins. No mention of the E2-1/2/4/5 limits anywhere in the doc.
- Suggested fix: Fix the counts and base ref. Say 'the y+p aliases are enumerated; the sign-bit twins are small-order by construction'. Add the known limits.

### E2-9 — P3 (confirmed, behavior)

- Where: `packages/protocol-port/src/mutants.ts:134`
- Finding: Copy-paste and duplication. strictMinusOne is a line-for-line copy of withNonStrictFallback except the verifier call. FIELD_PRIME is redeclared in the oracle and in the test instead of imported. The layout import guard misses double-quoted and dynamic imports. ORACLE_HEADER is now defined in dup-protocol.mjs, layout.test.ts and every oracle.
- Evidence: mutants.ts diff: strictMinusOne is withNonStrictFallback body with only the verifier call swapped. FIELD_PRIME in ed25519-variants.ts, P in ed25519-variants.test.ts and P in ed25519-textbook.ts all redeclare 2n**255n-19n. layout.test.ts importsOracle regex `/from\s*'(?:\.{1,2}\/)+oracles\//` is single-quote only, new in patch. ORACLE_HEADER literal in dup-protocol.mjs, layout.test.ts, contracts test and every oracle file. Nit-level but factually true.
- Suggested fix: Parametrise withNonStrictFallback over a verifier function. Export one prime constant from oracles/ed25519.ts. Accept both quote styles and `import(` in the layout guard.

### TQ-10 — P3 (confirmed, test-quality)

- Where: `tools/contracts/matrix.mjs:96`
- Finding: testTitles treats `.runIf(false)` and `{ skip: true }` options as live evidence, inconsistent with the skipIf handling; `describe.skipIf(c)(...)` inner-title skipping is unpinned.
- Evidence: testTitles: `describe.runIf(false)('S-1', ()=>{ it('FED-2 inner') })` -> ['S-1','FED-2 inner']; `it('FED-2 opt',{skip:true},fn)` -> ['FED-2 opt']; skipIf(true)/skipIf(c) -> []. Mutants X15 (lastIndexOf('(')->indexOf) and X10 (drop \b on NOT_RUN) SURVIVED dup+matrix. Minor: runIf(false) arguably falls under documented 'conditional if(false)' limit; {skip:true} is not listed.
- Suggested fix: Treat .runIf like .skipIf (conservative) or document it; add a `describe.skipIf(cond)('x', () => { it('FED-2 ...') })` row; list `{ skip: true }` options in the documented limits.

### TQ-12 — P3 (confirmed, test-quality)

- Where: `tools/contracts/strip-comments.mjs:98`
- Finding: Deep `${` template nesting overflows the stack (fail-closed crash) and is not in the hostile-input tests; contracts:check got ~4x slower.
- Evidence: scanText('`${'.repeat(n)): n=1000 ok 25 ms; n=5000, 20000, 60000 throw RangeError Maximum call stack size exceeded. Hostile list in dup test has no template-nesting case. contracts:check wall time: patched 1.66-1.94 s vs base 7e55f55 0.35-0.39 s (~4.5x).
- Suggested fix: Add a nesting-depth hostile case that asserts a finding/clean failure rather than a crash; optional: skip the second reading when the file has no ambiguous `/` after a closer (strippedReadings already dedupes identical outputs, scan only once).

### TQ-14 — P3 (confirmed, test-quality)

- Where: `tools/contracts/dup-protocol.mjs:109`
- Finding: Minor surviving mutants (untested lines) in dup-protocol.
- Evidence: Sampled 8 of the listed mutants, all SURVIVE dup+matrix: A3 (drop (?![=>])), D08 (startsWith->includes on oracle path), U3 (mentionsEd25519 from stripped text), W4c (drop verify suffix lookahead), P10 (drop decimal prime lookbehind), M1d (drop override|abstract), C7 (digest literal comma), N3b (backtick bracket access). Not equivalent: A3 makes `a === crypto.subtle` an alias, D08 lets a nested path match the exclusion.
- Suggested fix: One-line fixtures each; low priority.

### TQ-7 — P3 (confirmed, test-quality)

- Where: `tools/contracts/dup-protocol.mjs:171`
- Finding: Alias chains of 5 or more links evade the webcrypto scan; depth 3-4 untested.
- Evidence: Alias chain probe (a0 = crypto.subtle, aK = a(K-1)): K=0..3 detected, K=4,5,6,7 return [] (loop `pass < 4`; same cap as finding, off-by-one only in naming). Mutant A1b (pass<4 -> pass<2) SURVIVED; only depth-2 alias test exists; cap not in header limits.
- Suggested fix: Iterate to a fixpoint (cap by ALIAS_LIMIT, not by 4 passes) or document the depth cap; add a depth-5 test.

### TQ-8 — P3 (confirmed, test-quality)

- Where: `packages/protocol-port/src/oracles/ed25519-variants.ts:62`
- Finding: Oracle validation misses the S == L boundary and the wrong-length guards (vacuous 'rejects wrong lengths' test).
- Evidence: NARROWED. V03 (s>=L -> s>L), V04 (drop sig.length!==64), V05 (drop pk.length!==32) all SURVIVE 265 protocol-port tests. But V03 is effectively equivalent: S==L returns false both strict and relaxed (reduces to S=0, equation fails), so the suggested S==L test cannot kill it. V05 is equivalent: 33-byte key still false via downstream decode. V04 is a real gap: valid 64-byte sig + 1 trailing byte returns true when the sig-length guard is dropped (false with guard), and the existing 'rejects wrong lengths' test (63 zero bytes, 31-byte key) does not catch it.
- Suggested fix: Add S == L and S == L-1 cases (strict false, acceptScalarAtOrAboveOrder true only for S>=L); test the length guard with a VALID 64-byte signature plus one extra trailing byte and a valid 31+1 key so removing the guard flips the verdict.

### TQ-9 — P3 (confirmed, test-quality)

- Where: `packages/protocol-port/src/layout.test.ts:90`
- Finding: The new 'only harness files import src/oracles/**' test only recognises single-quoted static `from '...'` imports.
- Evidence: Injected `import { stableStringify as __x } from "../oracles/stable-stringify.ts";` into adapters/legacy-ts.ts: layout.test.ts 14/14 pass. Same import single-quoted: 4 tests fail. importsOracle regex and RELATIVE_IMPORT only match single-quote.
- Suggested fix: Match both quote styles (/from\s*['"]/) or resolve imports with the TypeScript API as the reachability test intends.

## Refuted by the verifier (not defects)

- E2-6 (P2, behavior) `tests/tooling/contracts-dup-protocol.test.mjs`: The 6000 ms budget is justified against flakes but weak against the quadratic regressions it guards. It is only about 2x under the known regression time on this box. The assertion stays wall-clock and
- TQ-11 (P3, test-quality) `docs/development/cycles/20261216-app-protocol-compliance/handoffs/W8-GATES-AND-MUTANTS-HANDOFF.md`: Handoff doc is internally inconsistent: section 2 says 29 findings, the status block and reality say 30.
- TQ-13 (P3, test-quality) `tests/tooling/contracts-dup-protocol.test.mjs`: Several new tests pin documentation text or line numbers rather than behaviour (implementation trivia / drift traps).
