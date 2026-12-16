# W7 async Ed25519 verify engine probe: review round 2, open findings

Reviewed commit `ee049550` (branch `worktree-agent-aff552a31a505ebfd`). Security-critical; no P0/P1 (forgery repros all rejected on the delivered code; the reviewer's TOCTOU mutant M7 shows the captured-function call-through is needed). **Delivered as patches for the #208 owner, NOT applied to PR #209** (primitives.ts is IR-012 area, owned by #208). Patches: `W7-async-verify-engine-probe.patch` (apply-checks on `bfcccd8d`), `W7-dup-protocol-baseline-shrink.patch` (see baseline treatment below; do NOT apply it blindly). Perf (reviewer-reproduced, CPU-based, load avg 30): hot path +1%, first call in a fresh process +10 ms wall for the first three calls (probe once per subtle), `mutiny-persistence` 'keeps a withdrawal slot' no CPU regression (base 14.8 s vs W7 14.7 s median; wall is load-bound), T12 alone no measurable difference (author's +0.04 ms not reproduced). **Baseline treatment (reviewer recommendation):** the shrink patch only hides `ed25519VerifyStrictAsync` from the *current* textual scanner (it cannot see `Reflect.apply(verifyFn, subtle, ...)`); the W8 hardened scanner still sees it plus 3 helpers (`engineVerify`, `engineTrustOf`, `ed25519EngineVerdict`). If W7 lands before W8: apply the shrink, then regenerate with `node tools/contracts/dup-protocol.mjs --update-baseline` when W8 lands (expect +4 vs the shrunk file). If W8 lands first: do not apply the shrink; regenerate (+3). Never hand-merge the JSON. No third fix round was run (workers wound down at the owner's instruction, relayed).

Source: independent three-lens review (behavior, protocol/security, test-quality) with an adversarial verifier per lens.
Severity: P0 exploitable/data loss/forgery, P1 correctness/security bug, P2 gap/regression risk, P3 nit.
Verdict is the verifier's: `confirmed` = reproduced by the verifier, `unverifiable` = verifier could not decide.

Counts (non-refuted): P2/confirmed x6, P3/confirmed x17

## Author claims not confirmed

- [unverified] (behavior) vitest packages/security + packages/federation: 7 files / 156 tests green — 155/156 pass. T12 (TEST-PS-085-09.T12) failed in the parallel run at load 31 (p50 2.63 ms > 2). T12 passes alone 8/8 for both base and W7. See F6 and F7: with only the original tests T12 flakes at the same rate on base and W7, and the new heavy test files raise the failure rate in the shared run.
- [unverified] (behavior) 32 new mutants killed, 0 survivors — I did not re-run their 32. I ran 11 of my own (10 killed). M12 survives (101/101 pass); see F8.
- [refuted] (behavior) PERF: T12 alone p50 0.363 base vs 0.402 W7 ms (+0.04 ms, unattributed) — I could not reproduce the gap. 8 alternating pairs with a throwaway p50/cpu dump at load 28: p50 median base 0.397 ms vs W7 0.374 ms; cpu/env 0.449 vs 0.439 ms; batch 115.4 vs 114.3 ms. The delta is within noise, so the author's +0.04 ms was likely noise.
- [refuted] (behavior) Dup-protocol baseline shrink is a legitimate removal (entry vanished because `subtle.verify(` no longer appears textually) — See F1. The WebCrypto verify still exists at engineVerify (primitives.ts:721-723), and the hardened W8 scanner reports 4 symbols for primitives.ts; the shrink patch makes the W8 gate fail with 4 new definitions.
- [refuted] (behavior) No verdict depends on a runtime probe unless pure-JS gives the same verdict (owner's hard constraint) — True for correct engines and for every engine that fails a probe. False for an engine that passes the probe but lies elsewhere (200/282 forgeries accepted). It is documented as a limit, but the handoff sentence at line 24 is unqualified. See F2.
- [refuted] (protocol-security) vitest packages/security + packages/federation: 7 files / 156 tests green. — Reproduced the counts (7 files, 156 tests) but not the green: 5 full runs on W7 under load 28-33 each failed 1-2 perf tests (run 1 T11 + T12; runs 2-4 T12 only, 3 of those 4 with the new test files included; excluded-files runs 3/3 green). The two wall-clock budget tests T11 (PS-130) and T12 (PS-085) both fail, T12 on every full run that includes the two new test files. Base also failed T11 once i
- [refuted] (protocol-security) The probe selects the path and never changes the verdict for a correct engine; no verdict depends on a runtime probe unless pure-JS gives the same verdict. — True for engines consistent with their probe behaviour: real Node engine, 112 adversarial cases (all 8 torsion R and A, mixed-order R for each torsion with 3 nonces, y>=p aliases, S+kL, S=L, mixed A, identity A) gave async == sync, 0 mismatches, verdict r-strict, 0 pure-JS calls. False for a probe-aware or inconsistent engine: it is trusted and its `true` is final (primitives.ts:853), so wrong-mes
- [refuted] (protocol-security) The dup-protocol baseline shrink is a legitimate removal (the entry vanished because `subtle.verify(` no longer appears). — The WebCrypto verify is still there via `const verifyFn = subtle.verify` plus Reflect.apply. The W8 scanner at dd709671 reports 4 ed25519-webcrypto-verify findings on W7 primitives.ts (engineVerify, engineTrustOf, ed25519EngineVerdict, ed25519VerifyStrictAsync) against 1 on bfcccd8d. Running the W8 gate on W7 with the shrink applied gives FAIL with 4 new definitions. The shrink is only mechanicall
- [unverified] (protocol-security) 32 new mutants (Q1..Q25), 32 killed, 0 survivors. — I did not re-run the author's Q set. Independent spot-check of 17 mutants of my own: 16 killed (including a retry-unbounded mutant, killed only after a clean re-run), 1 survived: `known.pending ?? 'untrusted'` -> 'r-strict' at primitives.ts:767, with a reachable forgery acceptance proved by re-entrant importKey (W7R2-TQ-1). '0 survivors' therefore only holds for the author's set.
- [refuted] (protocol-security) Perf: signatures.test.ts T12 alone, p50 0.363 base vs 0.402 W7 ms (+0.04 ms). — Not reproduced. 6 interleaved pairs, test run alone with a logging copy: p50 median 0.381 base vs 0.361 W7 ms, CPU/env 0.435 vs 0.4495 ms (+3%, within noise, min/max overlap), batch 94.9 vs 88.5 ms. The 2 ms and 250 ms budgets pass with wide margin alone. The author's own +0.04 ms is inside noise.
- [refuted] (test-quality) 32 new mutants, all killed, 0 survivors — Independent harness /tmp/claude-0/s/802794077092/scratchpad/rv-W7r2-tq-mut.py (plus mut2.py, mut3.py). 94 mutants of primitives.ts (T4 was a no-op and is excluded), each run against probe, negatives, envelope and primitives.test: 77 killed, 17 survived. Survivors: 7 equivalent (C5, C6, C7, R3, G7, X4, X12), 6 harmless or untested-benign (C8, V10, R16, R23, X7, X8), 4 real gaps (R2 = forgery-impact
- [unverified] (test-quality) Item (2): adversarial engines (probe poisoning, getter-swapped verify, importKey that swaps verify), small-order and torsion matrix, forgeries, prototype pollut — Outside my lens (test-quality and mutation) and not executed beyond what the mutants, TOCTOU tests and fuzz parity cover. Context7 unavailable, so noble API facts rest on the installed types. Browser device qualification (Playwright) not run. Scratch worktrees removed. Artifacts remain in /tmp/claude-0/s/802794077092/scratchpad/ (rv-W7r2-tq-extra.test.ts, rv-W7r2-tq-mut*.py, rv-W7r2-tq-out*/).

## Open findings

### F1 — P2 (confirmed, behavior)

- Where: `planning/compliance/baselines/dup-protocol.json:151`
- Finding: w7-dup-protocol-baseline.patch removes a baseline entry for a WebCrypto verify that still exists. The entry vanishes only because the current textual scanner cannot see Reflect.apply(verifyFn, subtle, ...). It is not a legitimate removal. The hardened W8 scanner still sees it, and under W8 the shrink patch turns the gate red.
- Evidence: Own runs. Current scanner on W7 tree + unshrunk baseline: FAIL 'baseline entry no longer found ... ed25519VerifyStrictAsync' (28 findings here, not 29; base differs, immaterial). primitives.ts:721-723 engineVerify still does Reflect.apply(verifyFn, subtle, ['Ed25519',...]), so the verify is live, scanner just blind. W8 scanText (a5154e74 @ dd709671) on W7 primitives.ts gives 4 ed25519-webcrypto-verify symbols (engineVerify, engineTrustOf, ed25519EngineVerdict, ed25519VerifyStrictAsync); on W8 tree it gives 1. W8 dup-protocol --root on W7 packages+baseline: shrunk -> 4 'new duplicate definition'; unshrunk -> 3. Handoff does disclose the Reflect.apply cause, but not the W8 order-dependence.
- Suggested fix: Do not ship the baseline patch as a plain shrink. Tell the owner to regenerate with `node tools/contracts/dup-protocol.mjs --update-baseline` using the scanner actually in the tree, and to state that primitives.ts stays the one sanctioned WebCrypto verify site. Pre-W8 scanner: net -1 (ed25519VerifyStrictAsync), labelled 'scanner is blind to Reflect.apply', not 'definition removed'. W8 scanner (dd709671): KEEP ed25519VerifyStrictAsync and ADD engineVerify, engineTrustOf, ed25519EngineVerdict (net +3); do NOT apply the shrink patch. Whichever of W7/W8 lands second regenerates the baseline, and the handoff should say so. Optional: confine `.verify` reads to one helper so W8 sees 1-2 symbols, but do not contort the code to dodge a regex.

### F2 — P2 (confirmed, behavior)

- Where: `packages/security/src/cryptography/primitives.ts:853`
- Finding: The owner's HARD CONSTRAINT ('no verdict may depend on a runtime engine probe unless pure-JS gives the same verdict') holds only for engines that behave on non-probe inputs as they do on the probe inputs. The handoff states it unqualified. `if (trusted) return true` accepts the engine's true with no pure-JS check, so a probe-passing, non-probe-lying engine gets forgeries accepted.
- Evidence: Repro in scratch worktree of ee049550: fake subtle honest on the 8 probe sigs, returns true elsewhere -> ed25519EngineVerdict=r-strict and ed25519VerifyStrictAsync(valid sig, WRONG message) = true (line 853 'if (trusted) return true'). Mechanic is by design. Overstated as a defect: handoff top rule says 'for a correct engine', Design has 'Documented limit', open item 3 and primitives.ts doc comment ('Limit: ...') all state it. Only line 24 is literally unqualified. Owner's 'HARD CONSTRAINT' text not in repo, cannot check. Real issue = doc wording / owner acceptance, severity closer to P3.
- Suggested fix: Qualify handoff line 24 to say the guarantee holds for engines whose behaviour on non-probe inputs matches their probe behaviour. Have the #208 owner explicitly accept this residual trust, since the constraint is only met modulo engine-correctness. The only way to remove it is a pure-JS check on every engine true (about 1 ms), which the author measured as breaking the budgets.

### TQ-1 — P2 (confirmed, test-quality)

- Where: `packages/security/src/cryptography/primitives.ts:744`
- Finding: Mutation survivor with forgery impact: deleting `record.verdict = undefined` in startProbe is not caught by any shipped test. A concurrent caller during the re-probe of a swapped-in implementation then inherits the old r-strict verdict.
- Evidence: Scratch copy of ee049550. Deleted primitives.ts:744 `record.verdict = undefined;`. Shipped suites (security+federation 156 tests, protocol-port+tests/compat 473) all green. RX1 (rv-W7r2-tq-extra.test.ts): green on unmutated code, red 3/3 on mutant with 'mixed-order forgery during re-probe: expected true to be false'. Mechanism matches code (startProbe resets verdict; without it the concurrent caller hits engineTrustOf's known.verdict path and returns stale 'r-strict'). Handoff 'Survivors: none' is false for this mutant. Test gap, not a live exploit.
- Suggested fix: Add RX1 to ed25519-engine-probe.test.ts (about 20 lines, deterministic: only a 5 ms yield inside the slow verify). Optionally assert in the same test that `ed25519EngineVerdict` is undefined until the re-probe settles.

### TQ-2 — P2 (confirmed, test-quality)

- Where: `packages/security/src/cryptography/ed25519-strict-negatives.test.ts:499`
- Finding: Order-dependent latch: earlier tests spy on the global real crypto.subtle, which exhausts its 3-miss identity budget. Every later 'real engine' test then runs the pure-JS fallback, never the trusted fast path. The 600-case real-engine parity fuzz does not cover the path where the engine decides alone.
- Evidence: Instrumented copy of ed25519-strict-negatives.test.ts, logged ed25519EngineVerdict(globalThis.crypto.subtle) in beforeEach: 'r-strict' through the CASES test (l.369), 'undefined' for l.380-436, then 'untrusted' (latched) from the 600-case real-engine parity fuzz (l.499) through every remaining test, including both 'real engine' hostile-bytes properties and the degenerate-input tests. Latch is caused by earlier vi.spyOn(crypto.subtle, ...) calls using up the 3-miss budget. Caveat: probe test l.172/183 still cover the real r-strict path on a few inputs, so only the fuzz/hostile-bytes breadth misses it.
- Suggested fix: In the 'real engine' parity fuzz and the two 'real engine' hostile-bytes tests, use a fresh delegating subtle (as ed25519-engine-probe.test.ts delegating() does). Assert ed25519EngineVerdict === 'r-strict' and that the asyncPureJsLeg.verify spy has zero calls. Do not spy on the shared crypto.subtle in that file.

### W7R2-GATE-1 — P2 (confirmed, protocol-security)

- Where: `planning/compliance/baselines/dup-protocol.json:148`
- Finding: The baseline shrink hides the site from the current scanner but does not remove it. ed25519VerifyStrictAsync still performs a WebCrypto Ed25519 verify through a captured `subtle.verify` and `Reflect.apply`. The W8 hardened scanner (dd709671) still sees it, plus 3 helpers. W7 plus its shrink patch plus the W8 gate FAILS the ratchet.
- Evidence: Current scanner: W7 primitives without shrink FAIL (vanished ed25519VerifyStrictAsync), with w7-dup-protocol-baseline.patch PASS 28. W8 scanner (dd709671) scanText: base prim 1 ed25519-webcrypto-verify finding, W7 prim 4 (engineVerify, engineTrustOf, ed25519EngineVerdict, ed25519VerifyStrictAsync). W8 tree + W7 primitives + shrink patch (applies cleanly) = FAIL dup-protocol with exactly those 4 'new duplicate definition'. The shrink hides the site from the old scanner only.
- Suggested fix: Exact treatment. (a) On the #208 head with the current scanner only: apply w7-dup-protocol-baseline.patch, but record it as a scanner blind spot, not a removal. (b) If W8 lands in the same stack, do NOT apply the shrink patch on top of the W8 baseline. After both are applied, run `node tools/contracts/dup-protocol.mjs --update-baseline` and review. Either accept primitives.ts carrying ed25519VerifyStrictAsync plus helper symbols, or first refactor W7 so the hardened scanner reports only ed25519VerifyStrictAsync: rename the record fields, reword the strings, keep `subtle.verify` reads in one function. Add the W8 scanner result to the handoff.

### W7R2-SEC-1 — P2 (confirmed, protocol-security)

- Where: `docs/development/cycles/20261216-app-protocol-compliance/handoffs/W7-ASYNC-VERIFY-PROBE-HANDOFF.md:24`
- Finding: The handoff overclaims against the #208 owner's hard constraint. 'No verdict depends on a runtime probe unless pure-JS gives the same verdict' and 'the engine is a veto, never the last word' (line 18) are false for an r-strict engine. For that engine the engine's `true` is final and pure-JS never runs. The author concedes this only in the 'Documented limit' (lines 47 and 168).
- Evidence: Repro on ee049550: delegating engine true for non-probe sigs gives verdict r-strict; async accepts the forged mixed-order R and the wrong-msg sig, sync rejects both (primitives.ts:853 `if (trusted) return true`). A flat-true engine is untrusted and the forgery is rejected. Handoff L18 'never the last word' is contradicted by its own r-strict bullet; L24 holds only for consistent engines; limit documented at L47 and L168. Facts true, severity is a wording nit (documented limit, not a regression, needs in-process engine control).
- Suggested fix: Reword lines 18 and 24: 'for an engine that applies the cofactorless equation to R on all inputs (as the probe infers), async == pure-JS'. State plainly that r-strict makes the engine's `true` final. Have the #208 owner explicitly accept the residual (engine strict on probes, lenient elsewhere), or pay about 1 ms per verify for pure-JS after every engine true.

### F3 — P3 (confirmed, behavior)

- Where: `packages/security/src/cryptography/primitives.ts:618`
- Finding: `asyncPureJsLeg` is an exported, unfrozen, mutable object that sits on the verdict path. Overwriting `.verify` turns the untrusted-engine branch into accept-all. It is a test-only seam shipped in production code.
- Evidence: Repro: flat-true untrusted engine, wrong-message sig -> false; then asyncPureJsLeg.verify = () => true -> true. Object.isFrozen(asyncPureJsLeg)=false. Reachability limited as claimed: package.json exports only '.', index.ts and cryptography/index.ts do not re-export asyncPureJsLeg, ed25519EngineVerdict or ED25519_ENGINE_PROBES; only deep in-package imports reach it. Any in-process code could do worse, so P3 stands.
- Suggested fix: Accept as is with the existing comment. A stronger option is a module-private binding with a setter that only tests can reach, or detecting the pure-JS leg via an observable side effect instead of a swappable function. Do not claim in the handoff that all verdict-path state is frozen.

### F4 — P3 (confirmed, behavior)

- Where: `packages/security/src/cryptography/primitives.ts:774`
- Finding: The identity latch is permanent and counts restores. Two spy/restore cycles on the real subtle (vi.spyOn(crypto.subtle,'verify') plus mockRestore) latch the real engine 'untrusted' for the life of the module instance. Every later honest verify then runs the pure-JS leg (about +1 ms). A throw twice in a row does the same. There is no recovery path.
- Evidence: Repro with real Node subtle: initial verdict r-strict; after spy+restore cycle 1 r-strict, 0 pure-JS calls; after cycle 2 verdict untrusted, 5/5 honest verifies hit asyncPureJsLeg.verify; cycle 3 unchanged (latched). envelope.test.ts has spyOn(crypto.subtle,'verify') at lines 166,178,183,188 plus importKey spy at 203, so real engine ends latched in that file. Handoff documents the latch only for churning proxies.
- Suggested fix: Document it. Optionally let a restored original function (the identity first probed) reuse its cached verdict instead of costing a miss. Warn the owner that any test file with perf budgets that spies on subtle.verify or importKey twice loses the fast path.

### F5 — P3 (confirmed, behavior)

- Where: `tests/integration/blindmatch-candidates.test.ts:181`
- Finding: Call site outside the diff: any freshly spied or mocked `verify` now sees 8 probe verifies before the first real one. The blindmatch 'cancel / session-change during an asynchronous signature check' tests gate on the FIRST spy call, which is now the probe's control verify. The test still passes but no longer pins what it says it pins.
- Evidence: Instrumented copy of tests/integration/blindmatch-candidates.test.ts on ee049550: in both it.each iterations the first spy call (the one that does entered.resolve() and blocks on release) is the probe control sig (61d278ed...), followed by 7 more probe sigs, and the real signature is call 9 (4708926f...). So cancel/revoke lands during the probe, before the real engine verify starts. Test still passes (14/14), so it is intent drift only, as stated.
- Suggested fix: In that test, gate on the call whose signature is not ED25519_ENGINE_PROBES.control, or settle the probe before installing the spy, as the envelope.test.ts patch does. List this call site in the handoff.

### F6 — P3 (confirmed, behavior)

- Where: `docs/development/cycles/20261216-app-protocol-compliance/handoffs/W7-ASYNC-VERIFY-PROBE-HANDOFF.md:3`
- Finding: Handoff and the owner's docs have stale or misleading statements. (a) IR-012, DIV-01 and the protocol-port README still say the engine leg does not reject a mixed-order R. The patch does not update them and the handoff does not name IR-012. (b) The status line and 'How to apply' pin fcfb966 while the owner tip is bfcccd8d. (c) The findings table cites `strictRCheck` and `decodeStrictR`, which never existed in the owner's tree. (d) 'Verified ... 156 tests, all pass' did not reproduce under load. (e) The author's claim of '+204/-3' for primitives.ts is a miscount.
- Evidence: (a) TRUE: at bfcccd8d docs/protocol/INTERFACE_REQUESTS.md:134 IR-012 open text, protocol-port README:181-185 ('fix is the IR-012 change'), compliance-matrix DIV-01 text with L616/628/630/633/646/653 are all untouched by W7 and handoff never names IR-012 (grep). (b) TRUE: handoff lines 3 and 173 say fcfb966; doc itself notes tip bfcccd8 and apply --check passes on both, so harmless. (c) TRUE: strictRCheck/decodeStrictR appear at handoff lines 157,159; git grep finds neither in bfcccd8d or fcfb966. (d) PARTLY REFUTED: same paragraph (handoff 108-110) already carries the T12 load caveat; the failure itself is real (see F7). (e) Source of '+204/-3' not in handoff or commit msgs; numstat vs fcfb966/bfcccd8d is +201/-3, finding's number is right but moot. Net: doc hygiene P3 holds, driven by (a)-(c).
- Suggested fix: Add a follow-up list to the handoff: flip IR-012, DIV-01 and the README paragraph, refresh the matrix line citations, and name IR-012 in the title line. Replace fcfb966 with 'bfcccd8d (tip)' in both places. Drop internal review IDs (B1/SEC-2/TQ-x, strictRCheck, decodeStrictR) from the owner-facing table. Qualify 'all pass' with the T12 load caveat.

### F7 — P3 (confirmed, behavior)

- Where: `packages/security/src/cryptography/ed25519-strict-negatives.test.ts:462`
- Finding: The two new test files add heavy CPU (about 6 s) to the same parallel run as the load-sensitive T12 perf test. In `vitest run packages/security packages/federation`, as the handoff instructs, T12 failed 3 of 3 runs with the new files. With only the original tests on identical production code it failed 0 of 3 for base and 1 of 4 for W7. This is contention, not W7 production code.
- Evidence: Own A/B in scratch worktree of ee049550, same production code, 3 interleaved pairs of `vitest run packages/security packages/federation` at load 22-26 on 4 cores: with ed25519-engine-probe.test.ts + ed25519-strict-negatives.test.ts: 3/3 FAIL (T12 numbers: 450 ms > 250, p50 4.52 > 2, p50 3.20 > 2; 155/156); without them: 3/3 pass (80/80). Matches the claim that it is contention from the heavy test files, not production code. Note: relative to this branch's own base (2310826) both files already exist; 'new' is relative to owner tip bfcccd8d.
- Suggested fix: Cut fast-check iteration counts or tag the heavy negatives file so it does not share a worker pool with the T12 file. At minimum warn the owner that `vitest run packages/security packages/federation` may flake T12 on a loaded machine.

### F8 — P3 (confirmed, behavior)

- Where: `packages/security/src/cryptography/ed25519-engine-probe.test.ts:446`
- Finding: Test gaps: a reviewer mutant survives, and the TOCTOU test contains dead code. `engineAnswered = false` in the catch block of ed25519VerifyStrictAsync is not pinned by any test (it matters only if a subtle.verify or importKey getter throws after the engine answered). The first `d.subtle.importKey = ...` assignment at lines 446-449 is overwritten at line 452 before it can run.
- Evidence: Mutant M12 (replace line 847 `engineAnswered = false` in the catch of ed25519VerifyStrictAsync with a comment) run against probe + negatives + federation envelope.test.ts: 3 files, 101/101 pass, so it survives. Dead code: ed25519-engine-probe.test.ts lines 446-449 assign d.subtle.importKey and line 452 overwrites it immediately, with no call in between (trustOf awaited earlier), so the first closure, `swapped` pk2 branch included, can never run. Handoff '32 mutants, 0 survivors' is limited to the author's own set.
- Suggested fix: Add a test where a verify getter throws on the post-await read (expect the pure-JS verdict). Delete the dead first importKey assignment.

### TQ-3 — P3 (confirmed, test-quality)

- Where: `packages/security/src/cryptography/primitives.ts:806`
- Finding: The caller-buffer copy (sigCopy/msgCopy/pubCopy) is unpinned. W7 adds an await (the probe) before the engine and pure-JS legs, which widens the window in which a caller could mutate its buffers.
- Evidence: Mutants on scratch copy: X1 (engine gets `signature`), X2 (engine gets `message`), X3 (pure-JS leg gets caller buffers). Shipped suites 156/156 green for X1 and X3. X2 had one red run, but it was the flaky PS-085 T12 timing budget (3.87 ms > 2 ms), and 2 of 3 reruns were green, so X2 survives. RX2 is green unmutated and red on X1 ('trusted engine: caller buffers mutated after the call: expected false to be true'), X2 (same message) and X3 ('untrusted (flat-true) engine ...').
- Suggested fix: Add RX2 (about 20 lines) to the probe test file.

### TQ-4 — P3 (confirmed, test-quality)

- Where: `tests/integration/blindmatch-candidates.test.ts:183`
- Finding: Tests outside the diff that race cancel/revoke 'during an asynchronous signature check' now race the engine probe's control verify, not a real listing signature check.
- Evidence: Instrumented tests/integration/blindmatch-candidates.test.ts cancel/session-change cases. Both log 9 verify calls through the spy. Call 1 is the probe control signature (probeControl=true), calls 2-8 are the 7 probe rejects, call 9 is the real listing. `entered` resolves on the probe control, so abort/revoke lands in the probe, not the listing check. Tests stay green (14/14). envelope.test.ts was patched with a warm-up, the sibling file was not. The Playwright blindmatch-device.ts part is by inspection only: the wrapper is installed via defineProperty (new identity, so it re-probes) and counts `valid`, and the probe control returns true. It could not be run here.
- Suggested fix: In blindmatch-candidates.test.ts, settle the probe through the wrapper (one verify, `entered` not yet armed) before arming `entered`/`release`. Apply the same warm-up to blindmatch-device.ts, or subtract the probe's single valid verify.

### TQ-5 — P3 (confirmed, test-quality)

- Where: `docs/development/cycles/20261216-app-protocol-compliance/handoffs/W7-ASYNC-VERIFY-PROBE-HANDOFF.md:51`
- Finding: Handoff overclaims: 'Survivors: none', and 'No verdict depends on a runtime probe unless pure-JS gives the same verdict' (the #208 owner's hard constraint).
- Evidence: Handoff l.93 says 'Survivors: none', but R2 and X1-X3 survive (see TQ-1, TQ-3). Handoff l.24 says 'No verdict depends on a runtime probe unless pure-JS gives the same verdict'. Ran an engine that delegates the 8 probe signatures to the real engine and answers true elsewhere: verdict r-strict, ed25519VerifyStrictAsync(sig, WRONG msg, pk)=true, sync strict=false. The doc discloses this as open item 3 (l.168) and l.47, so it is a wording overclaim rather than a concealed hole. The base code also trusted the engine, so no regression.
- Suggested fix: Reword to 'for an engine that behaves the same on probe and non-probe inputs'. Report survivors honestly: R2 and X1-X3 until tests are added. State explicitly to the owner that the r-strict path is the one place the verdict rests on engine consistency.

### TQ-6 — P3 (confirmed, test-quality)

- Where: `planning/compliance/baselines/dup-protocol.json:151`
- Finding: The 1-entry shrink is correct only for the current textual scanner. Under W8's hardened scanner the entry does not vanish and 3 new findings appear, so the patch is wrong once W8 lands.
- Evidence: W8 scanner (dd709671) run on patched primitives.ts with the pre-shrink baseline: old entry ed25519VerifyStrictAsync still found, 3 NEW ed25519-webcrypto-verify findings (ed25519EngineVerdict, engineTrustOf, engineVerify). --update-baseline gives +3 and keeps the old entry. With the w7-dup-protocol-baseline.patch shrink applied under W8, it fails with 4 new (the 3 plus the removed ed25519VerifyStrictAsync). On the branch's current scanner (fcfb966): unshrunk fails 'baseline entry no longer found', and shrunk passes (28 findings match). The shrink is delivered as a separate patch, not in the branch diff. The handoff already offers --update-baseline as an alternative, so this is an ordering hazard, not a flat error.
- Suggested fix: Order-dependent treatment. If W7 lands before W8: apply the shrink (needed for 7/7 now), and on W8 integration run `node tools/contracts/dup-protocol.mjs --update-baseline` (expect +4 relative to the shrunk file: the old entry plus the 3 new ones). If W8 lands first: do NOT apply the shrink; run --update-baseline for +3 entries. Either way, regenerate at the final merge point and never hand-merge the JSON. Reflect.apply is needed only in the sense that a captured function must be called, since a direct call re-reads the property. `fn.call(subtle, ...)` or `fn.apply(subtle, ...)` would do equally well, so this is style, not a requirement.

### TQ-7 — P3 (confirmed, test-quality)

- Where: `packages/security/src/cryptography/ed25519-engine-probe.test.ts:446`
- Finding: Test hygiene: dead code in the TOCTOU test, and an assertion weakened versus rev 1.
- Evidence: ed25519-engine-probe.test.ts l.446-450 assigns d.subtle.importKey keyed on pk2 and l.452 overwrites it before any call, so the first closure is dead (the comment about pk3 shows it is a leftover). l.239 asserts only `typeof ... === 'boolean'` for all six failure cases. Nit-level. One small inaccuracy: for the '0' and '"false"' engines honest sigs return true, so only the 'undefined' case is vetoed, which makes the `true` assertion even more feasible.
- Suggested fix: Delete the first importKey assignment. Assert `true` for the three failure cases.

### W7R2-API-1 — P3 (confirmed, protocol-security)

- Where: `packages/security/src/cryptography/primitives.ts:618`
- Finding: `asyncPureJsLeg` is a mutable module-level seam on the verification boundary in production code. Reassigning `.verify` replaces the verifier that decides for untrusted or unavailable engines. It is not re-exported (cryptography/index.ts and src/index.ts do not list it, and package.json exports only '.'), so the exposure is in-package only. `cryptoPrimitives` is already mutable.
- Evidence: primitives.ts:618 `export const asyncPureJsLeg = { verify: ed25519VerifyStrict }` is a mutable object read on every fall-through. cryptography/index.ts and src/index.ts do not re-export it, and package.json exports only '.'. Referenced only in primitives.ts and ed25519-engine-probe.test.ts. Facts hold, in-package only, a nit as the finding itself says.
- Suggested fix: Nit: keep it and accept the existing trust level, or Object.freeze it and give tests another seam.

### W7R2-DOC-1 — P3 (confirmed, protocol-security)

- Where: `planning/compliance/compliance-matrix.json:1677`
- Finding: Matrix row DIV-01 goes stale if W7 lands: it cites primitives.ts L616/L628/L630/L633/L646/L653 and says 'a mixed-order R is not rejected there, so ed25519VerifyStrictAsync alone is not engine independent (IR-012)'. W7 moves the function to L798 and closes IR-012. The patch does not touch planning/**, so this is not in the handoff.
- Evidence: compliance-matrix.json:1677 (and COMPLIANCE_REPORT.md:97) cite ed25519VerifyStrictAsync at L616 with L628/630/633/646/653 and say a mixed-order R is not rejected, so it is not engine independent (IR-012). At ee049550 the function is at primitives.ts:798. The branch diff 2310826..ee049550 touches no planning/**, and IR-012 is still open in INTERFACE_REQUESTS.md and protocol-port README. The drift already existed at 2310826 (function at L744).
- Suggested fix: Update DIV-01 current_behavior, evidence lines and remediation (IR-012 resolved, IR-013 snapshot.ts still open) in the same change as the baseline patch.

### W7R2-ENV-1 — P3 (confirmed, protocol-security)

- Where: `packages/security/src/cryptography/primitives.ts:817`
- Finding: Pre-existing, retained by W7: `const subtle = globalThis.crypto?.subtle;` sits outside the try, so a throwing `crypto.subtle` getter rejects the promise. The doc comment still says 'Returns false (never throws)'.
- Evidence: vi.stubGlobal('crypto', {get subtle(){throw new Error('boom')}}): ed25519VerifyStrictAsync rejects with 'boom'. primitives.ts:817 `const subtle = globalThis.crypto?.subtle;` is outside the try and is unchanged context in the diff (base L635). One correction: the 'Returns false (never throws)' doc comment is not pre-existing, it is added by W7 (absent in bfcccd8d). Contrived, since real runtimes do not throw there.
- Suggested fix: Move the `subtle` read into the try, or narrow the doc claim to 'hostile input bytes'.

### W7R2-PERF-1 — P3 (confirmed, protocol-security)

- Where: `packages/security/src/cryptography/primitives.ts:706`
- Finding: The identity-churn budget is per subtle object and the latch is permanent and silent. (a) A getter that returns a fresh subtle on every read is unbounded: 11 engine ops per verify instead of 2. (b) Repeated spyOn/restore of crypto.subtle.verify latches the real global subtle untrusted for good, so every later verify pays about 1 ms pure-JS, with no log or metric. Correctness is unaffected (fail-closed).
- Evidence: (a) crypto stub with `get subtle()` returning a fresh delegating object each read: 10 verifies gave 110 engine ops and 10 subtle objects. (b) 6 spyOn(crypto.subtle,'verify')/mockRestore cycles: verdict r-strict after cycle 0, untrusted from cycle 1 on and final untrusted on the real global subtle, silently. Correctness unaffected.
- Suggested fix: Document both in the handoff. Optionally cap total probes process-wide, or expose a counter for the latch so an APM-style re-wrapper is visible.

### W7R2-SEC-2 — P3 (confirmed, protocol-security)

- Where: `packages/security/src/cryptography/primitives.ts:620`
- Finding: VERIFY_KEY_CACHE is keyed per subtle only, not per verify/importKey identity. After the engine functions are swapped, CryptoKeys minted by the old importKey are fed to the new, newly probed verify, which can veto a valid signature. The doc's 'replaced importKey voids an inherited verdict' covers the verdict, not the key cache.
- Evidence: Delegating subtle: honest verify true and key cached. Swap in an importKey/verify pair with opaque handles that does not recognise the old CryptoKey: honest signature now returns false ('SEC2 before true after false'). VERIFY_KEY_CACHE is keyed per subtle only. Fail-closed, swap-only, contrived, low impact.
- Suggested fix: Key the cache entry by (importKeyFn, key), or clear the per-subtle cache when engineTrustOf detects an identity miss.

### W7R2-TQ-1 — P3 (confirmed, protocol-security)

- Where: `packages/security/src/cryptography/primitives.ts:767`
- Finding: The fail-closed default `known.pending ?? 'untrusted'` has no test. It is a security-relevant branch: mutating it to 'r-strict' survives all 76 new tests. The doc's '32 mutants, 0 survivors' holds only for the author's own mutant set.
- Evidence: Mutated primitives.ts:767 to `known.pending ?? 'r-strict'`: ed25519-engine-probe.test.ts plus ed25519-strict-negatives.test.ts still 76/76 pass (survives). Re-entrant importKey during the probe with a flat-true engine and a mixed-order forgery: real code outer false, inner false; mutant outer false, inner true. Branch reachable, real code safe, no test covers it.
- Suggested fix: Add a test: importKey re-enters ed25519VerifyStrictAsync synchronously with a mixed-order forgery against a flat-true engine, and expect false for both calls. Use the scratch zz-rv-adv3 repro as the starting point.

## Refuted by the verifier (not defects)

- W7R2-TEST-1 (P2, protocol-security) `packages/security/src/cryptography/ed25519-strict-negatives.test.ts`: The two new test files add about 5.6 s CPU (fast-check 600+600+500 async cases and more) to the same vitest run as the wall-clock perf tests T11 and T12. Under load, full `vitest run packages/security
