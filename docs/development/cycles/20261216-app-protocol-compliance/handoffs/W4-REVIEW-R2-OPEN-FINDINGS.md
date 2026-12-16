# W4 ProtocolPort composition point (apps/pwa): review round 2, open findings

Reviewed commit `dd0e19b` (branch `worktree-agent-a547b9e6772c96c99`, base `1bf6f9d`); **integrated into PR #209** (merge `eee7897f`; typecheck, spec, deps, registry, contracts 7/7, tooling 355/355, 22 vitest files / 616 tests green on the merged stack). No P0/P1. The LIVE verification path is a pass-through to the existing federation `verifyEnvelope` (reviewer confirmed callers differ only by the import; bundle +126 B raw, +30 B gzip; no port module in the main bundle graph; Playwright blindmatch-ui chromium 27 passed). The findings below are in the **port-wire path, which is OFF** (and blocked from cutover by IR-002: hex vs base64url CID). **They are MUST-FIX BEFORE the port wire is enabled.** No third fix round was run (workers wound down at the owner's instruction, relayed). Note: reviewer F11 (36 compat tests red at base 1bf6f9d) is already fixed on this stack by W2-FIX (`7e55f55`).

Source: independent three-lens review (behavior, protocol/security, test-quality) with an adversarial verifier per lens.
Severity: P0 exploitable/data loss/forgery, P1 correctness/security bug, P2 gap/regression risk, P3 nit.
Verdict is the verifier's: `confirmed` = reproduced by the verifier, `unverifiable` = verifier could not decide.

Counts (non-refuted): P2/confirmed x8, P3/confirmed x18

## Author claims not confirmed

- [refuted] (behavior) 3) 60 mutants, 58 killed, 2 equivalent (M18 verified===null; M30 timestamp regex); re-run and add own — I ran 40 + 13 + 17 own mutants. M30 is NOT equivalent: with the TIMESTAMP regex removed, a re-signed createdAt '-000001-01-01T00:00:00.000Z' is ACCEPTED on the port wire while legacy rejects it (E-03). The verified===null equivalence is confirmed (E-09). All 13 of the author's named probes were killed: return input, skip clone, judge-before-clone, drop signerIsAuthor half, drop signerKey half, dro
- [refuted] (behavior) 4) Equivalence tests compare legacy vs app-over-port on tamper/re-signed rows and would catch divergence of message/order — Rows exist as claimed (Feb 30, month 13, +00:00, prev garbage/empty, seq 2^60, wire 'bogus', frozen binding, understoodExt, 300 KB oversize). The message-parity mutants are killed. Order is not pinned: five order-swap mutants survived (E-04). The single multi-fault test is tamper + wrong expectedType.
- [refuted] (behavior) 5d) Replaced assertion: reparse cross-check -> verdict-vs-.envelope cases — The old check compared the verdict to the app's own parse of the verified bytes. The new check compares the verdict to the same adapter's `.envelope`. The tampered-envelope PORT_MUTANT is accepted, returning payload {} (E-01). This is weaker defense-in-depth, though it follows the port's documented 'use .envelope' contract.
- [refuted] (behavior) Security (d): hostile input limits (1 MiB / 50k nodes) enforced before expensive work — Size, node, depth and `new Array(2**31)` limits are enforced before the adapter is called. Sparse arrays shared by reference defeat the O(limits) bound (14.5 s at 4000 refs vs <1 ms legacy) (E-02).
- [refuted] (protocol-security) 3) 60 mutants, 58 killed, 2 equivalent (M18, M30); re-run >=10 and add own; challenge the two 'equivalent' claims — I ran 56 own mutants (R01-R56) against seam+equivalence+callers. 44 killed, including return-caller-input, skip clone, judge-before-clone, drop signerIsAuthor half, drop signerKey half, drop expectedAuthor/expectedType, swapped code mapping, remove pre-walk, skip freeze, envelope-less verdict, fabricated verdict, canonicalize bypass and drop pre-screen. Survivors: R27 (M30) is NOT equivalent: exte
- [refuted] (test-quality) 3) 60 mutants, 58 killed, 2 equivalent (M18, M30); re-run >=10 and add own — I ran 120 mutants across 9 batches (return caller input, skip clone, judge before clone, drop signerIsAuthor half, drop signerKey half, drop expectedAuthor/Type, swap all 11 code messages, remove pre-walk, remove pre-screen, skip freeze, envelope-less verdict with input fallback, skip port verify, swallow rejections, live option strip, caller bypass, bundle, bounds and structure mutations). 98 kil
- [refuted] (test-quality) 5) Removed/replaced assertions are of equal or stronger strength — (a) hand-built accept-all stub -> PORT_MUTANTS verify-trusts-wire: equal or stronger (real broken adapter, and the real port still rejects). (b) 8-code table -> closed Record over 11 codes + key-set==PORT_ERROR_CODES: stronger; B01-B11 all killed. (c) NOT_CANONICAL at canonicalize -> CANONICALIZATION_FAILED/LIMIT_EXCEEDED rows plus 9 'other code -> PORT_INTERNAL' rows: stronger; I01-I05 killed. (d
- [unverified] (test-quality) Security (d): hostile input DoS limits (1 MiB / 50k nodes) enforced before expensive work — Enforced in the code and pinned for object payloads (A09, C04-C07, C09-C12 killed; calls===[] asserted). Not pinned for array elements (F3, mutant I11 survives and measurably lets hostile array content reach the adapter) or at the exact boundaries (F6).

## Open findings

### E-01 — P2 (confirmed, behavior)

- Where: `apps/pwa/src/protocol-verify.ts:253`
- Finding: Returned content is the adapter's `.envelope`, with no binding to the bytes the port verified. The removed re-parse is replaced by weaker trust, not an equal check.
- Evidence: Ran app port-wire verifier over PORT_MUTANT verify-envelope-content-tampered with genuine signed envelope payload {note:'SIGNED CONTENT'}: ACCEPT, returned payload {}. Real adapter returns the note. grep: mutant id appears only in protocol-port package, 0 hits in tests/integration/pwa-*. 705c8f5 returned the app's own parse of the verified bytes, so this class could not forge content. Caveats: port.ts says 'USE envelope, never re-parse', and seam test L302 pins 'what the port says wins' on purpose. The suggested canonicalize(copy)==bytes fix rejects the mutant and keeps real ACCEPT, but breaks 7 existing seam tests that script a divergent .envelope, so those tests need rework.
- Suggested fix: After structuredClone, call `port.canonicalize(copy)` and require byte-equality with `bytes` (else internal()). Add a seam test using PORT_MUTANTS verify-envelope-content-tampered.

### E-02 — P2 (confirmed, behavior)

- Where: `apps/pwa/src/protocol-verify.ts:142`
- Finding: checkBounds is not O(limits). Holes or accessor elements in a sparse array shared by reference cost no node, so the pre-walk is amplified. Claim (d) is false on the port wire.
- Evidence: Probe payload=Array(N).fill(new Array(49_999)) on port wire: N=10 64ms, N=100 382ms, N=1000 2130ms (linear in N, the 4005ms figure differs by machine), message 'Not a JSON value'. Legacy gives 'Sparse or decorated array' in 0-1ms. checkBounds L150-152 does a descriptor lookup per hole and counts no node, so the O(limits) doc claim is false (it is about limits squared). Needs an in-memory hostile object; the port wire is off by default.
- Suggested fix: Count holes/non-data elements toward `nodes` (nodes += v.length per array) or reject sparse/decorated arrays up front like legacy (getOwnPropertyNames length === length+1). Add a test with a shared sparse array.

### E-03 — P2 (confirmed, behavior)

- Where: `apps/pwa/src/protocol-verify.ts:175`
- Finding: Author claim that the TIMESTAMP regex mutant is 'equivalent' (M30) is refuted. Removing it makes the port wire ACCEPT a negative-year createdAt that legacy rejects, and no test pins it.
- Evidence: Mutant (delete the TIMESTAMP.test clause) with re-signed createdAt '-000001-01-01T00:00:00.000Z': legacy 'Invalid timestamp', original port wire 'Invalid timestamp', mutant port wire ACCEPT. '+010000-01-01...' gives 'Statement outside validity window' under the mutant. seam+equivalence+callers suites all pass with the mutant (122/122, SURVIVED). Control mutants (delete expectedType check, swap prev/seq) were KILLED, so the harness works. No test row for either date. The regex is load-bearing, so 'equivalent' is false.
- Suggested fix: Add equivalence rows for re-signed createdAt '-000001-01-01T00:00:00.000Z' and '+010000-01-01T00:00:00.000Z' expecting 'Invalid timestamp' on both paths.

### E-04 — P2 (confirmed, behavior)

- Where: `tests/integration/pwa-protocol-equivalence.test.ts:1`
- Finding: 'Legacy order' of checks is not pinned. Only one multi-fault pair is tested, so reordering the structure and policy checks passes.
- Evidence: Own mutants run on the scratch worktree: swap expectedType/expectedAuthor order, move window check before type/author, move seq before timestamp, move identity before type, move ext before timestamp. All SURVIVED (122/122 pass). Controls (prev-vs-seq swap, drop type check) KILLED. Legacy envelope.ts L115-141 order matches the current code, so no live bug. Tests cover only single faults, yet the describe is titled 'messages, order, fail-closed'.
- Suggested fix: Table-test pairs of simultaneous faults (type+author, author+future, bad type+bad cid, bad seq+bad ts, bad ext+bad ts) comparing legacy and port-wire messages.

### F1 — P2 (confirmed, protocol-security)

- Where: `apps/pwa/src/protocol-verify.ts:173`
- Finding: Author's 'equivalent' mutant M30 (timestamp regex redundant with toISOString round trip) is NOT equivalent. The TIMESTAMP regex is load-bearing and no test pins it (my mutant R27 survives).
- Evidence: Ran on a scratch copy of dd0e19b. createdAt '-000001-01-01T00:00:00.000Z' (also +010000 and -271821) round-trips through toISOString and has a finite Date.parse. Legacy verifyEnvelope gives 'Invalid timestamp'. With the regex in place the port wire gives the same. With `|| !TIMESTAMP.test(createdAt)` deleted, the port wire gives 'accepted' for -000001 and -271821, with and without maxAgeMs 1e18. The mutant R27 passes seam, equivalence and callers (122/122). Baseline is 122/122. R26 (drop round trip) and R28 (drop isFinite) each fail 1 test. So the regex is load-bearing and unpinned, and M30 is not equivalent. The line is 174, not 173; this does not matter.
- Suggested fix: Add an equivalence row with createdAt '-000001-01-01T00:00:00.000Z' (re-signed on both wires) expecting 'Invalid timestamp' on both paths. Strike M30 from the equivalent list.

### F1 — P2 (confirmed, test-quality)

- Where: `apps/pwa/src/protocol-verify.ts:248`
- Finding: Removing the old re-parse cross-check left content authenticity entirely to the adapter. An adapter that returns a verified .envelope with the payload replaced is accepted and returned.
- Evidence: Repro: the port mutant verify-envelope-content-tampered, run through createAppProtocol({wire:'protocol-b64url-cid'}) on a genuine envelope, returns payload {} instead of {note:'synthetic'}. The seam tests never use this mutant (grep: only in the port package). Old 705c8f54 returned JSON.parse of the app's own canonical bytes, so it was tamper-proof here. Caveat: port.ts documents `.envelope` as authoritative, and a test pins 'what the port says wins'. verify-trusts-wire is likewise accepted by design. It is a defense-in-depth gap, not a bug that needs no adapter fault. Downgrade from P2 is reasonable.
- Suggested fix: Cheap check: reject (PORT_INTERNAL) unless canonicalize(envelope) equals `bytes`, or at least envelope.cid === input.cid and canonical-equal. Add a PORT_MUTANTS 'verify-envelope-content-tampered' seam test expecting 'Envelope verification unavailable'.

### F2 — P2 (confirmed, test-quality)

- Where: `apps/pwa/src/protocol-verify.ts:88`
- Finding: Claim 3 is refuted for mutant M30: the TIMESTAMP regex is not equivalent to the toISOString round trip. The regex is load-bearing, and no test pins it.
- Evidence: Removed `!TIMESTAMP.test(createdAt) ||`. All 4 pwa-protocol suites stay green (127/127). Re-signed createdAt '-000001-01-01T00:00:00.000Z': port wire with regex gives 'Invalid timestamp', legacy gives 'Invalid timestamp', port itself is OK. Without regex the port wire gives ACCEPT while legacy still rejects. '+010000-...' without regex gives 'Statement outside validity window' only because it is in the future.
- Suggested fix: Add re-signed rows for '-000001-...' and '+010000-...' in the equivalence 'rows only the app rule can reject' list, expecting 'Invalid timestamp' on both paths.

### F3 — P2 (confirmed, test-quality)

- Where: `apps/pwa/src/protocol-verify.ts:147`
- Finding: The array branch of checkBounds, the DoS pre-walk (property d), has no test. Deleting the element walk leaves the suite green while hostile content in arrays reaches the adapter.
- Evidence: Removed the visit() call in the checkBounds array loop. All 4 suites stay green. Spy adapter, unmutated: ['x'*1.1e6] gives 'Envelope too large' with calls=[]; [60k-member object] gives 'JSON complexity exceeded' with calls=[] in 35 ms. Mutated: both reach the adapter (calls=[canonicalize,verify]); the 60k case takes 682 ms against 35 ms. Nested arrays 40 deep: unmutated calls=[], mutated calls=[canonicalize] and the port refuses it.
- Suggested fix: Add rows to the equivalence 'bounded work' table: oversized string inside an array, array nested >32, array holding a wide object, and a getter element. Each must expect calls===[].

### E-05 — P3 (confirmed, behavior)

- Where: `apps/pwa/src/protocol-verify.ts:9`
- Finding: Header claims 'Messages are the legacy messages; identical for single-fault inputs'. False for several single-fault hostile inputs on the port wire.
- Evidence: Probe, legacy vs port wire message: lone surrogate 'Invalid Unicode' vs 'Not a JSON value'; sparse array and decorated array 'Sparse or decorated array' vs 'Not a JSON value'; accessor and non-enumerable property 'Invalid object property' vs 'Not a JSON value'; 300k string payload legacy ACCEPT vs port 'Envelope too large'; bad sig encoding legacy 'Invalid base64url' vs port 'Invalid signature' (exact legacy text differs from the finding's 'Invalid signature encoding', same divergence). All still reject on the port wire. Header L10 says identical for single-fault inputs, which is false. The out-of-domain test asserts only .ok===false.
- Suggested fix: Soften the header to list the known message divergences, or map them; assert exact messages in the out-of-domain test.

### E-06 — P3 (confirmed, behavior)

- Where: `apps/pwa/src/protocol-verify.ts:196`
- Finding: Unknown-code guard `Object.hasOwn(MESSAGE, code)` is unpinned. Mutant `code in MESSAGE` survives.
- Evidence: Mutant hasOwn -> `in` SURVIVED all suites. Adapter error codes toString, __proto__, constructor with the mutant give message 'function toString() { [native code] }', '[object Object]', 'function Object() ...' and portCode set to the hostile string. Original gives 'Envelope verification unavailable' with PORT_INTERNAL. Only the unknown-code test row is 'PORT_FROM_THE_FUTURE'. It still fails closed.
- Suggested fix: Add unknown-code rows 'toString', 'constructor', '__proto__' expecting UNAVAILABLE/PORT_INTERNAL.

### E-07 — P3 (confirmed, behavior)

- Where: `apps/pwa/src/protocol-verify.ts:88`
- Finding: Error `cause` propagation is untested. Dropping it from reject(), rejectValue() or internal() is not detected.
- Evidence: Mutants dropping cause in rejectValue (both throw sites), reject() and internal() all SURVIVED 122/122. grep 'cause' in tests/integration/pwa-protocol-*: only a test title in callers.test.ts, no .cause assertion.
- Suggested fix: Assert `error.cause` for an adapter throw and for a port error carrying a cause.

### E-08 — P3 (confirmed, behavior)

- Where: `apps/pwa/src/protocol.ts:1`
- Finding: Header says app modules import `appProtocol` 'from here and from nowhere else'. main.ts, barter.ts and barter-runtime.ts still import federation verifyEnvelope directly (documented handoff), so the single composition point covers only 3 of 9 call sites.
- Evidence: protocol.ts L1-2 says app modules import appProtocol from here and nowhere else. grep: barter.ts:2/132, barter-runtime.ts:5/120, main.ts:21/185/190/289/293 import and call federation verifyEnvelope directly. Only publication-backup, retained-backup and blindmatch-candidates use appProtocol. The diff touches none of the direct callers. No test or gate enforces the sentence. It is a doc over-claim only.
- Suggested fix: Reword the header as a target state, or add a gate or test listing the remaining direct callers until the handoffs land.

### E-09 — P3 (confirmed, behavior)

- Where: `apps/pwa/src/protocol-verify.ts:213`
- Finding: Dead defensive branches: `verified === null` (L211) and `'value' in x` (L109) are redundant, so the nearby `try` and later checks decide the same outcome.
- Evidence: Mutant deleting `if (verified === null) return internal()` SURVIVED: the null deref lands in the structuredClone try/catch and returns internal(cause). Mutant isPortResult ok===true without the 'value' check SURVIVED: the undefined value is caught by readVerdict or the instanceof Uint8Array check, both ending in PORT_INTERNAL. The branches are redundant, as claimed. Line anchors in the finding are off (actual lines are 108 and 242). Nothing to fix; it is informational.
- Suggested fix: None required. Optionally drop the dead branches, or keep them with a comment saying they are belt and braces.

### F10 — P3 (confirmed, test-quality)

- Where: `tests/integration/pwa-protocol-equivalence.test.ts:261`
- Finding: The weak assertion `not.toBe('PORT_SIGNATURE_INVALID')` cannot distinguish 'only the app rule rejects' from other failures. Its comment is wrong for the month-13 row.
- Evidence: Direct port verdicts for the six rows: Feb30=OK, offset=OK, prev garbage=OK, prev empty=OK, seq1+prev=OK, month13=PORT_ENVELOPE_INVALID. So the port DOES reject month13, contradicting the test comment 'the port alone has no opinion' and the title 'rows only the app rule can reject'. `.not.toBe('PORT_SIGNATURE_INVALID')` would also pass for any other code.
- Suggested fix: Assert the exact expected port code per row ('OK' vs PORT_ENVELOPE_INVALID).

### F11 — P3 (confirmed, test-quality)

- Where: `tests/compat/jcs-conformance.test.ts:1`
- Finding: Pre-existing, outside the reviewed diff: tests/compat/did-key-decode.test.ts and jcs-conformance.test.ts fail 36 tests at BOTH base 1bf6f9d and dd0e19b, e.g. expected 'reject:PORT_CANONICALIZATION_FAILED' to be 'reject:PORT_NOT_CANONICAL'.
- Evidence: `vitest run tests/compat/did-key-decode.test.ts tests/compat/jcs-conformance.test.ts` gives '36 failed | 36 passed (72)' at both 1bf6f9d and dd0e19bd. Failures include expected 'reject:PORT_CANONICALIZATION_FAILED' to be 'reject:PORT_NOT_CANONICAL'. `git diff 1bf6f9d dd0e19bd -- tests/compat` is empty, so the failures are pre-existing and not caused by this diff.
- Suggested fix: Owner of wave 1c to update the compat expectations for the split error codes.

### F2 — P3 (confirmed, protocol-security)

- Where: `apps/pwa/src/protocol-verify.ts:291`
- Finding: The app trusts the adapter's `signerKey` and `signerIsAuthor`, and never cross-checks them against `envelope.ext.signerKey` or the bytes it handed over. A coherent adapter lie accepts a device-signed envelope as author-signed.
- Evidence: Probe on a scratch copy of dd0e19b. A device-key-signed envelope (ext.signerKey = device did, author = principal) gives 'Unauthorized author' through the real adapter. A wrapper that patches the real verdict to {signerKey: author, signerIsAuthor: true} gives 'accepted'. Code at protocol-verify.ts:255 compares only verified.signerKey against envelope.author and never reads envelope.ext.signerKey. The seam test 'what the port says wins' (line 302) accepts a payload that differs from the input. Real, but it is defence-in-depth against a coherently lying adapter, which the finding itself concedes. The file has 258 lines, so 'line 291' is wrong; the check is at line 255.
- Suggested fix: Recompute `const signer = envelope.ext['signerKey'] ?? envelope.author` from the copied `.envelope` and require `verified.signerKey === signer && signer === envelope.author`. Optionally require canonicalize(envelope) bytes to equal the bytes handed to verify.

### F3 — P3 (confirmed, protocol-security)

- Where: `apps/pwa/src/protocol-verify.ts:29`
- Finding: Order-of-checks claim is overstated on the port wire. The step-2 comment says the pre-screen runs 'in the legacy order', and a seam test title says 'the legacy order wins'. Legacy runs the DID and sig-encoding checks before expectedType/expectedAuthor and the clock; the port wire runs them after.
- Evidence: Probe on a scratch copy of dd0e19b, legacy vs port wire. Bad DID + wrong expectedType: 'Unsupported DID' vs 'Wrong statement type'. Bad DID + bad timestamp: 'Unsupported DID' vs 'Invalid timestamp'. Bad sig encoding + wrong expectedType: 'Invalid signature encoding' vs 'Wrong statement type'. Bad sig encoding + future createdAt: 'Invalid signature encoding' vs 'Statement outside validity window'. Legacy parse() runs publicKeyFromDid and the sig-length check before the expectedType check and the clock check. The step-2 comment (protocol-verify.ts:234) says 'in the legacy order', and the seam test title (line 289) says 'the legacy order wins'. The header (lines 10-13) concedes the message order can differ. 'Unsupported DID' appears in the tests only in the code-to-message table, and 'Invalid signature encoding' never appears. The reject verdict is identical, so this is a P3 wording issue.
- Suggested fix: Reword the step-2 comment and the test title ('legacy order' -> 'same verdict, message order may differ for DID/sig-format faults'). Or add the legacy DID and sig-format checks to the pre-screen and pin them.

### F4 — P3 (confirmed, protocol-security)

- Where: `tests/integration/pwa-protocol-seam.test.ts:365`
- Finding: Several guard behaviours in protocol-verify.ts are unpinned by tests (survivors of my own mutants). The post-copy re-application of policy, the one-read claim and deep-freeze are only partly covered.
- Evidence: Applied each mutant to a scratch copy and ran seam, equivalence and callers (122/122 baseline). R46 (readVerdict returns x), R48 (deepFreeze skips arrays), R49 (post-copy maxAgeMs dropped), R38 (ext check dropped) and R53 (path.delete removed) all survive at 122/122. R23 (MAX_DEPTH 33) survives too, and the finding already calls it observably equivalent. Control mutants (drop signerKey check, drop post-copy expectedType) fail 1-2 tests, so the harness works. Behaviour probes show the survivors are real differences, not equivalents. R46: a getter that flips signerKey gives 'accepted' where the original gives 'Unauthorized author'. R48: the objects inside a payload array stay unfrozen (items[0] is not frozen). R49: an older `.envelope` with maxAgeMs gives 'accepted' where the original gives 'Statement outside validity window'. R38: `.envelope` ext 'x' gives 'accepted' where the original gi
- Suggested fix: Add: a verdict whose cid/author/signerKey getters flip on the second read; a payload array of objects asserted frozen; a scripted `.envelope` that breaks maxAgeMs/ext; a payload that references one object twice (accepted, as legacy does); a depth-33 payload asserting the adapter is never called.

### F4 — P3 (confirmed, test-quality)

- Where: `apps/pwa/src/protocol-verify.ts:188`
- Finding: maxAgeMs NaN or Infinity validation is unpinned. Dropping isFinite(maxAgeMs) flips legacy 'Invalid verification clock' to ACCEPT.
- Evidence: Mutated `(!Number.isFinite(options.maxAgeMs) || options.maxAgeMs < 0)` to `(options.maxAgeMs < 0)`. Suites pass 127/127, and the probe passes too. With maxAgeMs NaN or Infinity: mutated port wire gives ACCEPT, legacy gives 'Invalid verification clock', unmutated port wire gives 'Invalid verification clock'. Tests only cover maxAgeMs:-1.
- Suggested fix: Add maxAgeMs NaN and Infinity rows to both the live and port-wire option tables.

### F5 — P3 (confirmed, protocol-security)

- Where: `apps/pwa/src/protocol-verify.ts:43`
- Finding: AppVerifiedEnvelope is an unbranded structural interface, so any object literal satisfies it. The live verifier now returns that type instead of federation's branded `VerifiedEnvelope`, so type-level provenance is lost for anything that adopts appProtocol.
- Evidence: AppVerifiedEnvelope (protocol-verify.ts:33) is a plain structural interface with no brand, so any matching object literal satisfies it. federation envelope.ts:35 defines VerifiedEnvelope as Envelope & {[verified]: true}, with `declare const verified: unique symbol`. mutiny trade_proposals/index.ts:25 and cycle_matching/admission.ts:51 require the brand. The three PWA callers (publication-backup, retained-backup, blindmatch-candidates) now pass appProtocol.verifyEnvelope instead of federation verifyEnvelope. They consume structural VerifiedStatement types, so tsc --noEmit exits 0 and nothing breaks today. The brand is lost at the app boundary, and the finding is a forward-looking design point.
- Suggested fix: Re-export federation's branded type for the live wire. Or add a brand to AppVerifiedEnvelope that only the two verifiers can produce.

### F5 — P3 (confirmed, test-quality)

- Where: `apps/pwa/src/protocol-verify.ts:98`
- Finding: deepFreeze is not pinned for arrays. A regression that leaves arrays and their elements mutable passes.
- Evidence: Added `&& !Array.isArray(value)` to the deepFreeze guard. Suites pass 127/127. Grep shows isFrozen asserted only on result and result.payload (objects), never on an array or its elements.
- Suggested fix: Use a payload with an array of objects and assert Object.isFrozen on the array and its elements.

### F6 — P3 (confirmed, protocol-security)

- Where: `apps/pwa/src/protocol.ts:1`
- Finding: The header says app modules import appProtocol 'from here and from nowhere else: never the federation envelope code'. Four PWA modules still do, and nothing enforces the rule. The removed source-text architecture test has no replacement.
- Evidence: protocol.ts lines 1-2 say app modules import appProtocol 'from here and from nowhere else: never the federation envelope code'. grep of apps/pwa/src finds federation imports in main.ts:21 (signEnvelope, verifyEnvelope), barter.ts:2, barter-runtime.ts:5 and matching-worker-protocol.ts:2 (strictCanonicalJson), plus protocol.ts:13 itself. The `callers use the composition point only` describe block (added in 0c179509, removed in 705c8f54) is gone and nothing replaces it. dd0e19b has no readFileSync or readdirSync source-text assertions in the callers or seam tests. The bundle test covers only the main.ts graph (regex protocol-port|protocol-verify). The three caller modules are still covered behaviourally by the mocked-stub tests in pwa-protocol-callers.test.ts. protocol-verify.ts:22 does take a type-only import of the port, while the README says protocol-port-wire.ts is the 'only consumer'.
- Suggested fix: Soften the header to say it is the target state. Extend the bundle guard to the matching-worker entry, or add a cheap import-graph assertion that protocol-verify.ts imports the port type-only.

### F6 — P3 (confirmed, test-quality)

- Where: `apps/pwa/src/protocol-verify.ts:87`
- Finding: TYPE grammar limits are unpinned, and so are the checkBounds boundary and DAG cases.
- Evidence: Applied each mutant separately and ran the 4 suites; all survive at 127/127. I06 {0,100} to {0,200}: a 150-char type is ACCEPTED, base gives 'Unsupported envelope type/version'. I07 [a-z] to [a-zA-Z]: 'classrup.X/v1' is ACCEPTED. C08 (path.delete removed): a shared sub-object {x:s,y:s} gives 'Cyclic JSON', base ACCEPTs. C02 (> to >=) and C03 (> to >=) also survive. Legacy regex is identical to base.
- Suggested fix: Add exact-boundary rows: type of 101 and 102 trailing chars, 'classrup.X/v1', 50,000 vs 50,001 nodes, depth 32 vs 33, a shared sub-object.

### F7 — P3 (confirmed, test-quality)

- Where: `apps/pwa/src/protocol-verify.ts:184`
- Finding: The order of the expectedType vs expectedAuthor checks is not pinned. Both wrong at once gives legacy 'Wrong statement type' first, and nothing locks that.
- Evidence: Swapped the expectedType and expectedAuthor lines in checkPolicy. Suites pass 127/127. Legacy envelope.ts checks the type line first, then the author line, so the order is real and unpinned.
- Suggested fix: Add a both-wrong row (expectedType and expectedAuthor) expecting 'Wrong statement type' on both paths.

### F8 — P3 (confirmed, test-quality)

- Where: `apps/pwa/src/protocol-verify.ts:10`
- Finding: The header claim 'messages are identical for single-fault inputs' is false for two single-fault cases, and the equivalence tests only assert ok:false there.
- Evidence: Probe, both wires re-signed. Lone-surrogate payload value and lone-surrogate key: port wire 'Not a JSON value', legacy 'Invalid Unicode'. Author did:key with codec 0xe701 (56-char DID): port wire 'Unsupported DID', legacy 'Unsupported DID codec' (primitives.ts:100). Equivalence test lines 160-166 assert only `.ok` for the surrogate rows. The protocol-verify.ts:10 header claim 'identical for single-fault inputs' is false.
- Suggested fix: Soften the comment, or map the two texts and pin both rows.

### F9 — P3 (confirmed, test-quality)

- Where: `tests/integration/pwa-protocol-bundle.test.ts:18`
- Finding: Two of the five main-bundle markers are vacuous and the non-vacuity test checks only one marker. The '+31,768 B' figure is not reproducible.
- Evidence: Bundling protocol-port-wire.ts: 'legacy-ts', 'PORT_SIGNATURE_INVALID' and 'Envelope verification unavailable' are present; 'tamper/small-order' and 'verify-nonstrict-engine' are absent, so those two are vacuous in the main.ts check. The non-vacuity test asserts only 'legacy-ts' plus an input path. Measured protocol.ts minus the federation reference: 0c179509 gives +45,038 B, dd0e19bd gives +106 B. +31,768 appears nowhere in the repo or commit messages and I could not reproduce it.
- Suggested fix: Assert each marker is present in the wire bundle in the non-vacuity test, or drop the two always-absent markers from the main-graph loop.
