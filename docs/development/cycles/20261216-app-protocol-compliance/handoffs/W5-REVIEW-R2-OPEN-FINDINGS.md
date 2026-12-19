# W5 anti-sniping soft close (F04.S02.M02): review round 2, open findings

Reviewed commit `a08ef06f` (branch `worktree-agent-ad468e261db1a431a`, base `7e55f55`). No P0/P1. **Not integrated into PR #209**: the new wall-clock guard in T12 (`p95(extending) <= 25 ms`) failed 8 of 8 full-suite runs at load 25-37 on 4 cores (green in isolation), which would replace round 1's flaky test with a new CI flake; plus an untested/regressed host-side `ext` shape check and several untested vault checks. No third fix round was run (workers wound down at the owner's instruction, relayed). The module is delivered as `W5-anti-sniping-F04.S02.M02.patch` (`git diff 7e55f55 a08ef06f`, 20 files, applies cleanly on the stack head; 76 tests pass in isolation, typecheck/spec/deps/registry/contracts exit 0 per author and re-run by reviewers). The module has no consumers yet (only `packages/vault` lists it as a dependency, no imports).

Source: independent three-lens review (behavior, protocol/security, test-quality) with an adversarial verifier per lens.
Severity: P0 exploitable/data loss/forgery, P1 correctness/security bug, P2 gap/regression risk, P3 nit.
Verdict is the verifier's: `confirmed` = reproduced by the verifier, `unverifiable` = verifier could not decide.

Counts (non-refuted): P2/confirmed x15, P3/confirmed x16

## Author claims not confirmed

- [refuted] (behavior) 8. 76 tests (29 main + 5 model + 42 review); 5 consecutive vitest run packages/auctions green; gates exit 0 — Counts confirmed: `vitest run packages/auctions` reports 76 (29 in sniping.test.ts); title diff b737cde->a08ef06f shows no test removed (2 retitled, +2 model tests), per-test expect() counts equal or higher, 415 removed lines of sniping.test.ts were helpers moved to testing/kit.ts. Gates (deps:check, registry:check, contracts:check, spec:check, typecheck) all exit 0 on a08ef06f. BUT 'consecutive g
- [refuted] (behavior) 9. ~126 scratch mutants, 122 killed, 4 survivors all documented equivalents — See F6: 116 independent mutants, 18 survivors, 5 match the documented equivalents, 13 do not; three proven non-equivalent by probe (F3, F4, F5).
- [unverified] (behavior) 10. Not done by design: hostKeyId encoding, countdown cadence, PR #8, status/trace docs not regenerated, event/template/stream not in spec registry; T15/T18 bro — Confirmed: docs/status/FEATURE_STATUS.md:75 still `F04.S02.M02 ... 0/4 | 0/33`; cap_reached event and notify.tpl.auctions.extended absent from 04_Auctions and F13 specs (only the metric name is in the spec). PR #8 state and T15/T18 not checked (no network use). 'p95 ~6 ms under load' not reproduced: 19-26 ms isolated at load 37, 26-62 ms in the full suite (F1).
- [unverified] (protocol-security) C6 lying signer (13 fields), lying adjuster, closed-before-flip, 3+ promotions, import/restore tamper, verifyRestoredHistories — Related mutants KILLED (promote re-verify, closed event, adjuster, row mismatch). But signerKey substitution at verify.ts:98 and host.ts:221 untested (E-01); did not enumerate all 13 fields.
- [refuted] (protocol-security) C7 T19 retry, budget before stringify, deletion port role, no RangeError, cap_reached post-commit, ext loose + extensionCompatibleSchema deleted, index trimmed, — Budget guard (M08), deletion role (M13, M40), cap_reached origin/post-commit (M43), extensionCompatibleSchema removed (index diff) confirmed; git diff 7e55f55..a08ef06f over planning/contracts planning/adr planning/compliance tools .github is empty. Refuted parts: RangeError still thrown by hostRetentionCutoffIso (E-06); index.ts header invariant false because repos still exported (E-05).
- [refuted] (protocol-security) C8 76 tests (29+5+42), 5 consecutive green, gates exit 0 — Counts confirmed (29 main -t T12 '1 passed|28 skipped (29)', model 5, total 76). Gates typecheck, spec:check, deps:check (0 errors), registry:check, contracts:check (PASS 7/7) all exit 0 in detached worktree at a08ef06f. 4 consecutive full runs green on quiet/loaded box, but unmutated runs failed T12 twice under contention (E-02), so 'green x5' is load-dependent. Test-title diff: 32 old titles all
- [refuted] (protocol-security) C9 ~126 mutants, 122 killed, 4 survivors all documented equivalents — Of 44 mutants I ran, survivors: verify.ts:98 signerKey, host.ts:221 signerKey, auctionRowCount quarantine part, import EVIDENCE_CAP, push recipient cap, purgeSubject ref length, plus documented ones (anon guard, sig.value.cid, host self-check author). Undocumented survivors exist (E-01, E-07).
- [unverified] (test-quality) C1b: flake before was 9/30 failed — Not reproduced. The old test is unseeded with `reachedCap > 0`; the mechanism is plausible but I did not measure the rate.
- [refuted] (test-quality) C8b: 5 consecutive `vitest run packages/auctions` green — Not reproducible on a loaded host: 4 failures in 7 runs of T12 (53.9, 27.2, 25.9, 28.5 ms vs the 25 ms guard) at load average 22-37 on 4 cores. Passes when not contended. See F3.
- [refuted] (test-quality) C9: ~126 scratch mutants, 122 killed, 4 survivors all documented equivalent — My own 168 mutants (bounds, schema, verify, vault, host, store, commands, constants, rules, privacy): 137 killed, 31 survived. Of the survivors, 13 are equivalent, perf-only or documented: B04, B07, B10-B13, V24, V36, H16, H17, H23, H36, VA08. The other 18 are real test gaps: V02, V04, V05, V23, H15, H11, VA02, C09, P03, P05, P08, P11, P16, P17, P18, P21, M02, M03. The security-relevant signerKey 
- [unverified] (test-quality) C10: handoffs not done by design (hostKeyId encoding, countdown cadence, PR #8, status/trace docs, event and template key not in registry, extending-path p95 ~6 — Disclosure is present in docs/development/F04.S02.M02-implementation-notes.md. Event name auctions.extension.cap_reached absent from spec and registry outside module code (grep), consistent. Extending-path p95 was observed at 25-54 ms under heavy load; idle value not measured. Browser, axe and PR #8 not checked.

## Open findings

### E-01 — P2 (confirmed, protocol-security)

- Where: `packages/auctions/src/auction_integrity/sniping/verify.ts:98`
- Finding: Device-key substitution check (sig.value.signerKey !== terms.hostKeyId) has no test; same on host self-check host.ts:221. Only anti-forgery gate for author=host + attacker ext.signerKey.
- Evidence: Own repro in scratch worktree. grep signerKey in sniping tests+kit: 0 hits. Mutant 1: drop 'sig.value.signerKey !== terms.hostKeyId' at verify.ts:98 -> 75 passed 1 skipped (survived). Probe on mutant: stmt(author=HOST, sk=ATT_SK, ext.signerKey=ATT) receive => accepted:true, end 10:02:00, rows=1. Unmutated: quarantined AUCTIONS_EXTENSION_INVALID, rows=0, verify reason host_key_mismatch. Mutant 2: drop signerKey cond at host.ts:221 -> also 75 passed (survived); envelopeMatchesDraft (host.ts:93-110) does not compare ext.signerKey so selfCheck is sole gate there. Notes survivor list (auth, sig cid, host author cmp, type literal) does not cover it. Production safe today; test gap real.
- Suggested fix: Add negative test: statement author=hostKeyId, ext.signerKey=another did:key, signed by that key => quarantined, hostSigned=false, not retained. Add host test with a lying signer that returns such a statement => apply Err + rollback. Update the survivor list in the notes.

### E-02 — P2 (confirmed, protocol-security)

- Where: `packages/auctions/src/auction_integrity/sniping/sniping.test.ts:579`
- Finding: New wall-clock assertion p95(extending) <= 25 ms (added in this round) fails under CPU contention; replaces one flaky test class with another. Claim of 5 consecutive green holds only on a quiet box.
- Evidence: Reproduced on unmutated a08ef06f. T12 alone at box load ~25: 5/5 green. With a concurrent full 'vitest run packages/auctions' (plus ambient load ~25): T12 failed twice: 'expected 47.43 to be <= 25' and 'expected 38.93 to be <= 25' (the new extending-path assert). Caveat: pre-existing wall-clock asserts in T12 (p95<=5 ms, list<=50 ms) already existed in b737cde, so it is not 'replacing' flakiness, it adds a new load-sensitive threshold. Core claim (new wall-clock assert fails under CPU contention) holds.
- Suggested fix: Remove wall-clock thresholds from the default suite (move T12 to a perf-tagged/opt-in project or assert operation counts), or use a relative bound against an in-test baseline; do not claim 'green x5' without stating load.

### E-04 — P2 (confirmed, protocol-security)

- Where: `packages/auctions/src/auction_integrity/sniping/verify.ts:107`
- Finding: Vault rejection rules not in spec V06 are wire-affecting but not documented as such: envelope.createdAt === payload.hostTime (undocumented anywhere), ext.stream === 'auction:<id>', triggerBidSeq strictly increasing (verify.ts:123). Notes heading says 'no protocol rule invented'.
- Evidence: verify.ts:107 enforces createdAt===payload.hostTime, ext.stream==='auction:<id>'; verify.ts:123 strictly increasing triggerBidSeq. None in V06 or domain_schema. grep createdAt in notes = 0 hits (undocumented). stream and trigger ARE in notes under 'no protocol rule invented' heading (stream with F11 FED-8 registration handoff; trigger with vault quarantine stated), so only createdAt is wholly undocumented and the rest are mis-filed. Downgrade: docs nit (P3). The 'conformant F04.S01.M01 host' scenario is wrong: statement is signed by this module's own host.ts (createdAt=hostTime, stream set), F04.S01.M01 does not produce it.
- Suggested fix: Move these three rules to the 'Deviations / handoff' table with owner F11.S01.M01 / F04.S01.M01 and mark them as additional vault rules; drop createdAt==hostTime unless the spec owner adopts it.

### F1 — P2 (confirmed, behavior)

- Where: `packages/auctions/src/auction_integrity/sniping/sniping.test.ts:579`
- Finding: New wall-clock guard p95(extending)<=25 ms (T12) fails under CPU contention; 'p95 ~6 ms, 5 green runs' not reproduced
- Evidence: Scratch worktree at a08ef06f, load avg ~28 on 4 cores. Added a log of p95(extending) and ran full `vitest run packages/auctions` 9 times. 2 of 9 failed T12 at the wall-clock guard with p95 25.76 ms and 25.87 ms (limit 25). The stream p95 was 0.07 ms. The other 7 passed. Fail rate is lower than the claimed 6/6, but the guard fails under heavy oversubscription (~7x cores), and the code and test comment show only ~4x headroom over the measured ~6 ms.
- Suggested fix: Drop the wall-clock assertion or make it a relative/regression check (compare to an in-test baseline op), or run it in a serial project; do not claim 5 green runs without stating load.

### F1 — P2 (confirmed, test-quality)

- Where: `packages/auctions/src/auction_integrity/sniping/verify.ts:98`
- Finding: Vault check that the signing key (ext.signerKey) equals the host key is not pinned by any test: removing it leaves all 76 tests green, and a forged host-authored statement is then accepted.
- Evidence: Mutant V23 (drop signerKey conjunct, verify.ts:98): 70 tests pass, 1 skipped (T12). Probe stmt({author:HOST, sk:SK2, ext:{signerKey:HOST2}}). Unmutated: accepted=false, quarantined, rows 0. Mutated: accepted=true, rows 1. No test uses signerKey in sniping/.
- Suggested fix: Add a negative case to the T08 table or a verifyExtension unit test: author=HOST, signed by SK2, ext.signerKey=HOST2, expecting reject('host_key_mismatch', hostSigned=false) and no row stored. Pair it with the accepted control.

### F2 — P2 (confirmed, behavior)

- Where: `packages/auctions/src/auction_integrity/sniping/schema.ts:44`
- Finding: Loosening envelope ext to looseObject removed the host-side exact-shape guard: host now stores any extra ext member a signer returns (unclaimed behavior change, no test)
- Evidence: The diff b737cde..a08ef06f shows ext changed from strictObject to looseObject. host.ts envelopeMatchesDraft compares only ext.stream. Probe: a HostSignerPort that signs the draft with ext {stream, bidder: BIDDER1} makes bid return OK with 1 stored row whose ext holds the bidder DID. No lying-signer table case covers ext extras. Caveat: implementation-notes line 19 documents ext as loose for vault-side additive members, so 'unclaimed' is only partly true. The host-side consequence is not documented or tested.
- Suggested fix: Host path: require signed.ext to equal draft.ext (own keys exactly ['stream']) in envelopeMatchesDraft; keep loose only on the vault reader. Add the case to the lying-signer table.

### F2 — P2 (confirmed, test-quality)

- Where: `packages/auctions/src/auction_integrity/sniping/host.ts:221`
- Finding: Round 2 loosened envelope `ext` (schema.ts:44) but envelopeMatchesDraft only compares ext.stream (host.ts:102). The host now accepts, stores and publishes any extra signed ext members from the signer, with no size bound. The signerKey conjunct of the self-check is untested.
- Evidence: Lying signer probes, unmutated: ext.extra='x' gives OK and vault accepts. ext.junk 3400 B gives OK, stored 4106 B, vault returns AUCTIONS_EXTENSION_INVALID. 4000 B gives stored 4706 B, vault returns VALIDATION_FAILED. 8000 B gives DEPENDENCY_UNAVAILABLE. Schema ext went strictObject to looseObject in the round-2 diff. ext.signerKey=HOST2 signed with SK2: unmutated DEPENDENCY_UNAVAILABLE, with H15 mutant (drop selfCheck signerKey conjunct) OK. H15 survives 70 tests.
- Suggested fix: In envelopeMatchesDraft require deep equality of signed.ext with the draft ext (or an allow-list of keys), and enforce byte length <= MAX_EXTENSION_ENVELOPE_BYTES on JSON.stringify(envelope) before adjust_end. Add lying-signer rows for ext.signerKey and ext.junk.

### F3 — P2 (confirmed, behavior)

- Where: `packages/auctions/src/auction_integrity/sniping/verify.ts:98`
- Finding: Vault signer-key binding (author + ext.signerKey == hostKeyId) is untested: deleting the line survives all 76 tests and a delegated signer is then accepted
- Evidence: Deleted verify.ts:98 (author/signerKey vs hostKeyId). sniping.test + review: 71/71 pass, and the model file (5/5) also passes, so the mutant survives. Probe with an envelope whose author is HOST and ext.signerKey is HOST2, signed by SK2 via signProtocolEnvelope(draft,SK2,HOST2): unmutated gives accepted:false, quarantined, 0 rows. Mutant gives accepted:true, 1 row.
- Suggested fix: Add negative case: delegated ext.signerKey (valid sig by another key) must quarantine with host_key_mismatch and store nothing, paired with the honest control.

### F3 — P2 (confirmed, test-quality)

- Where: `packages/auctions/src/auction_integrity/sniping/sniping.test.ts:579`
- Finding: A new wall-clock guard (extending-path p95 <= 25 ms) in T12 replaces the old flake with a new one. It fails often on a loaded host, so the '5 consecutive green' claim holds only on an idle machine.
- Evidence: T12 alone x5 sequential passed at load ~25 on 4 cores. `vitest run packages/auctions` x3 concurrently: 3/3 failed T12 with 'expected 82.2 / 79.3 / 84.3 to be <= 25' (sniping.test.ts:579). Wall-clock guard flakes under contention. Minor: the title's 5 ms matches the stream assertion in the same test, so the title nit is weak.
- Suggested fix: Move wall-clock perf assertions out of the default suite into a separate perf project or script, or use a relative or median-ratio guard. Alternatively assert op counts (writes per bid) instead of ms. Rename the test title to match what is asserted.

### F4 — P2 (confirmed, behavior)

- Where: `packages/auctions/src/auction_integrity/sniping/verify.ts:130`
- Finding: Claim 3 (duplicate cid accepted only if deep-equal) is only half-tested: key-set and array/object checks of sameEnvelope can be deleted without a red test
- Evidence: Mutant 1 replaces `ka.length !== kb.length || ka.some(...)` with `ka.some(...)`. Mutant 2 deletes the Array.isArray line (verify.ts:133). Both pass 71/71 and the model file, so both survive. Probe: redeliver stored e1 with ext {stream, zextra:'y'}. Unmutated gives accepted:false. Keylen mutant gives accepted:true. Probe: stored ext {x:[]} redelivered as {x:{}}. Unmutated gives accepted:false. Array mutant gives accepted:true.
- Suggested fix: Add forged-duplicate cases: extra ext member, missing member, [] vs {} in ext; assert accepted:false and no row/event.

### F4 — P2 (confirmed, test-quality)

- Where: `packages/auctions/src/auction_integrity/sniping/vault.ts:73`
- Finding: The `!loadMeta` guard in retain() is untested. Without it, retaining evidence on an auction that already has bookkeeping resets that bookkeeping.
- Evidence: Mutant VA02 (`if (!loadMeta(...))` to `if (true)`) survives 70 tests. Probe: accept e1, then receive host-signed seq-5 statement. Unmutated: meta unchanged {extensionCount:1, anchorAt 09:59}. Mutated: meta reset to {extensionCount:0, anchorAt 09:50}.
- Suggested fix: Add a test: accept a seq, close the auction (final meta), then receive evidence, and assert that meta (extensionCount, final, finalizedAt, anchorAt) is unchanged.

### F5 — P2 (confirmed, behavior)

- Where: `packages/auctions/src/auction_integrity/sniping/host.ts:221`
- Finding: Host self-check signerKey conjunct untested: removing it lets a signer-key substitution be signed, stored and returned in receipts
- Evidence: Dropped `|| selfCheck.value.signerKey !== auction.hostKeyId` in host.ts. Suites pass 71/71 and the model file passes, so the mutant survives. Probe: signer = signProtocolEnvelope(draft,SK2,HOST2) with keyId HOST. Unmutated gives DEPENDENCY_UNAVAILABLE, 0 rows. Mutant gives extended=true, 1 row stored.
- Suggested fix: Add lying-signer case with ext.signerKey of another key; expect rollback and adjustCalls==0.

### F5 — P2 (confirmed, test-quality)

- Where: `packages/auctions/src/auction_integrity/sniping/verify.ts:136`
- Finding: The deep-equal duplicate-cid fix is only partly pinned. The key-count, null and array branches of sameEnvelope are untested, so mutation reopens the 'accepted:true unverified' shortcut from review 1.
- Evidence: V02 (drop key-length check), V04 (drop Array.isArray mismatch) and V05 (drop null guard) each survive 70 tests. V02: redelivered e1 with extra ext.zzz gives accepted=true (unmutated: quarantined). V04: sameEnvelope({a:[]},{a:{}}) is true. V05: sameEnvelope with null vs {} throws TypeError. Exact object and string redelivery stays idempotent.
- Suggested fix: Add unit tests for sameEnvelope: extra member sorting after stream, null versus object, array versus object. Add a vault test redelivering with an extra later-sorting ext member, expecting quarantined.

### F6 — P2 (confirmed, behavior)

- Where: `docs/development/F04.S02.M02-implementation-notes.md:51`
- Finding: Claim 9 ('122/126 killed, 4 survivors all equivalent') not reproducible: independent 116 mutants -> 18 survivors, 13 not documented
- Evidence: The notes claim 4 survivors, all equivalent (122/126 caught). I reproduced 11+ undocumented survivors against sniping.test+review, all passing 71/71. These are verify.ts:98 sigauthor, host selfcheck signerKey, sameEnvelope keylen, sameEnvelope array, bounds.ts keys.length guard, `remaining > windowMs` to `>=`, privacy purge `> limit` to `>=`, import evidence cap, MAX_PUSH_RECIPIENTS slice, the isFinite guard in hostRetentionCutoffIso, and the vault.ts finalizedAt anchor. The window, finalizedAt-anchor and isFinite mutants also survive the model file. The deletion-role mutant is covered by F7. I did not re-run the 116-mutant batch, so the exact 18 and 13 counts are unchecked.
- Suggested fix: Soften the claim; add tests for the listed survivors.

### F6 — P2 (confirmed, test-quality)

- Where: `packages/auctions/src/auction_integrity/sniping/privacy.ts:261`
- Finding: Several round-2 retention and import fixes are not pinned. Ten surviving mutants (8 in privacy.ts: P03, P05, P08, P11, P16, P17, P18, P21; plus M02 and M03 elsewhere) show gaps in the evidence-only import anchor, the purge row count and the cutoff helper.
- Evidence: All ten mutants survive 70 tests: P03, P05, P08, P11, P16 (final and finalizedAt variants), P17, P18, P21, M02, M03. Each was applied by a script that asserted a single textual match. P11 is not equivalent: NaN gives a RangeError instead of AppErrorException VALIDATION_FAILED, and the test asserts only .toThrow() (review.test.ts:688). P03 is not equivalent: a second evidence-only import onto an auction with meta throws CONFLICT_REVISION. No other test file references these functions.
- Suggested fix: Add: a second evidence-only import onto an auction with meta; a purge limit test with retained evidence rows (limit exactly equal to a history size); an import-path purge with olderThan=now-1s; a closed-auction evidence-only import checking final/finalizedAt/readOnly; assert the AppError code VALIDATION_FAILED for hostRetentionCutoffIso(NaN).

### E-05 — P3 (confirmed, protocol-security)

- Where: `packages/auctions/src/auction_integrity/sniping/index.ts:4`
- Finding: Header claims 'nothing outside this module can create, verify-bypass or rewrite a row' but index still exports extensionRepo, extensionMetaRepo, extensionQuarantineRepo, extensionRecordId, extensionSchema.
- Evidence: index.ts:4 header says nothing outside the module can create/verify-bypass/rewrite a row; index.ts export block still exports extensionRepo, extensionMetaRepo, extensionQuarantineRepo, extensionRecordId, extensionSchema; package export './auction_integrity/sniping' and 'sniping' namespace in src/index.ts expose them. kernel defineRepo (repo.ts:26-38) has no ownership check. Comment overstates; P3.
- Suggested fix: Stop exporting write-capable repo defs (export read-only view helpers) or delete the claim.

### E-06 — P3 (confirmed, protocol-security)

- Where: `packages/auctions/src/auction_integrity/sniping/privacy.ts:391`
- Finding: hostRetentionCutoffIso throws RangeError for finite out-of-range input and returns non-RFC3339 strings for large input; contradicts 'no RangeError' claim.
- Evidence: Probe: hostRetentionCutoffIso(1e20), (Number.MAX_VALUE), (-1e20) => RangeError 'Invalid time value'; (8.64e15) => '+275760-06-15T00:00:00.000Z'. Guard is only Number.isFinite (privacy.ts:392). Caveat: the 'no RangeError' comments (rules.ts:141, vault.ts:233) concern port-supplied scheduled ends, not this function, and the input is a caller clock so practical impact is nil; P3 nit.
- Suggested fix: Validate the computed instant against MAX_TIMESTAMP_MS/isTimestamp and throw validationError, not RangeError.

### E-07 — P3 (confirmed, protocol-security)

- Where: `packages/auctions/src/auction_integrity/sniping/privacy.ts:120`
- Finding: Four more undocumented surviving mutants: quarantine rows in auctionRowCount (l.120-122), EVIDENCE_CAP on import (l.236), MAX_PUSH_RECIPIENTS slice (commands.ts:232), purgeSubject ref length>128 (l.453).
- Evidence: Each single-line mutant on scratch copy, suite minus T12: M30 drop quarantine rows from auctionRowCount (privacy.ts:120-122) -> 75 passed; M31 drop 'evidence.length < EVIDENCE_CAP' (privacy.ts:236) -> 75 passed; M33 drop .slice(0, MAX_PUSH_RECIPIENTS) (commands.ts:232) -> 75 passed; M37 drop 'ref.length > 128' in purgeSubject -> 75 passed. All behavior-changing (observable), not equivalent. With E-01 (2 mutants) that is 6 undocumented survivors vs notes 'four equivalent survivors'.
- Suggested fix: Add tests: purge limit with evidence-only rows crossing the limit; import of >64 host-signed rejects; >1000 recipients; ref of 129 chars.

### E-08 — P3 (confirmed, protocol-security)

- Where: `packages/auctions/src/auction_integrity/sniping/constants.ts:77`
- Finding: EXTENSION_STATEMENT_REGISTRATION (public export) does not match the F11.S01.M01 registry entry shape: uses moduleId/privacy/retention; lacks audience, roleResolution, payloadSchema, maxAge (FED-11), acknowledger.
- Evidence: constants.ts EXTENSION_STATEMENT_REGISTRATION = {type, version, privacy, signerRole:'host_key', moduleId, retention}. 11_Federation/01_protocol/mod_portable/domain_schema.md:27 entry shape {type, owner, audience, signerRole, roleResolution, payloadSchema, subjectKey?, version?, commitment?, maxAge, acknowledger, privacyClass, aliasOf?}; spec role for this row is 'named relay' (hostKeyId of terms), not 'host_key'. No F11 registry code in tree and test T19 pins the non-conformant object. P3 handoff gap; notes only say 'registration object only'.
- Suggested fix: Use the registry field names or mark the constant as a non-conformant placeholder in the notes handoff.

### E-09 — P3 (confirmed, protocol-security)

- Where: `packages/auctions/src/auction_integrity/sniping/verify.ts:141`
- Finding: Import accepts any UUIDv7 row id; rowMatchesEnvelope ignores id, so non-hour-floored ids (CTR-ID-001 ID-8) enter the P0 public list.
- Evidence: Probe on vault: importLines with row id '0192f3a4-5b6c-7d8e-9f01-23456789abcd' => imported:1, v.rows()[0].id equals it. schema.ts:51 only uuidV7String; rowMatchesEnvelope (verify.ts:141-156) ignores id; import puts data:row as-is. Repo's own test helper rowOf uses unfloored ids.next(). ID-8 violation is mechanical; impact is nil (id timestamp is attacker/owner-chosen, no leak beyond ms hostTime already in row); P3 hardening.
- Suggested fix: On import, re-derive id via floorUuidV7ToHour or reject ids whose timestamp is not hour-floored.

### E-10 — P3 (confirmed, protocol-security)

- Where: `packages/auctions/src/auction_integrity/sniping/vault.ts:106`
- Finding: Vault-derived auctions.auction.extended events use the extension row revision (always 1) as aggregate revision on aggregate {auction, id}; host falls back to the same when adjuster omits revision (host.ts:263).
- Evidence: Probe: vault receives chain(3) => events [[auction,1],[auction,1],[auction,1]]; vault.ts:106-108 uses put.value.revision (fresh row = 1) on aggregate {auction,id}; host falls back to same (host.ts:263). CTR-EVT-001 EVT-2 orders per (aggregate.id, revision). Caveat: ties are harmless today (stable sort in dispatcher orderBatch, dedupe by eventId), collision with F04.S01.M01 is hypothetical (not in tree). Design nit, P3.
- Suggested fix: Emit on a module-owned aggregate type (as cap_reached does) or require revision from the port.

### F10 — P3 (confirmed, behavior)

- Where: `packages/auctions/src/auction_integrity/sniping/schema.ts:161`
- Finding: Unclaimed error-code change: oversized object envelope now rejected at command input as VALIDATION_FAILED; oversized string envelope still AUCTIONS_EXTENSION_INVALID
- Evidence: The diff shows b737cde accepted an object with <=16 keys at the schema and parseExtensionEnvelope returned invalidExtension('oversized'), i.e. AUCTIONS_EXTENSION_INVALID. In a08ef06f the schema refine(jsonWithinBudget) rejects it first as VALIDATION_FAILED. Review test line 225 asserts VALIDATION_FAILED for objects and line 207 asserts AUCTIONS_EXTENSION_INVALID for the string path. The spec's receive error list is AUCTIONS_EXTENSION_INVALID, UNSUPPORTED_SCHEMA_VERSION, NOT_FOUND. The two codes are real. Nit-level.
- Suggested fix: Document or unify the code.

### F10 — P3 (confirmed, test-quality)

- Where: `packages/auctions/src/auction_integrity/sniping/index.ts:3`
- Finding: The comment claims 'nothing outside this module can create, verify-bypass or rewrite a row'. The trimmed index still exports the repo definitions and the record-id helper, so any in-process holder of a WriteScope can put rows without verification.
- Evidence: index.ts:1-4 comment says nothing outside the module can create, verify-bypass or rewrite a row. index.ts still value-exports extensionRepo, extensionMetaRepo, extensionQuarantineRepo and extensionRecordId (lines 44-53). The package index re-exports the namespace (`export * as sniping`). testing/kit.ts is imported only by the two test files. The comment is overstated.
- Suggested fix: Soften the comment, or stop exporting the repo definitions once the consumers (F04.S01.M01, export, retention) are composed through ports.

### F12 — P3 (confirmed, behavior)

- Where: `packages/auctions/src/auction_integrity/sniping/host.ts:144`
- Finding: Decided-once guard trusts meta.lastTriggerBidSeq only; apply does not cross-check input.triggerBidSeq against the stored chain's last trigger, and restore verification does not compare meta to rows
- Evidence: host.ts:144 guards on meta.lastTriggerBidSeq only. chainStateOf already carries lastTriggerBidSeq from the rows, but apply never compares it. Probe: bid.lean seq 5 extends; delete the meta record; bid.lean seq 3 then extends again and the rows are [[1,5],[2,3]]. A trigger regression is signed, and vaults would quarantine it as trigger_regression. verifyRestoredHistories checks rows only. Requires missing or behind meta (restore or partial backup), so P3 hardening, as the finding states.
- Suggested fix: Fail closed in apply when input.triggerBidSeq <= chain.lastTriggerBidSeq (precondition history_inconsistent) and compare meta in verifyRestoredHistories.

### F14 — P3 (confirmed, behavior)

- Where: `packages/auctions/src/auction_integrity/sniping/commands.ts:244`
- Finding: Nits: push catch drops the cause and failing recipient; dead code left
- Evidence: commands.ts:244 `catch { return err(dependency('notify')) }` drops the cause and the recipient. rules.ts:184 notFound() has zero users (grep). host.ts saveMeta runs on every decided non-extending bid. One sub-claim is wrong: VerifiedExtension is used as the return type of verifyExtension (verify.ts:93), though callers only read `.ok`. Nit-level and mostly accurate.
- Suggested fix: Log recipient index/error class; delete dead exports.

### F7 — P3 (confirmed, behavior)

- Where: `packages/auctions/src/auction_integrity/sniping/privacy.ts:348`
- Finding: Deletion port role is required only by the type: omitted at runtime it silently becomes the destructive vault variant (docs say 'fail closed')
- Evidence: `createExtensionDeletionPort({storage} as never).plan(...)` returned steps ['purge'] with willDelete listing the vault tables. Mutant `isHost = opts.role !== 'vault'` (fail closed) passes 71/71 and the model file, so it survives. The privacy.ts:337 comment says 'Required ... (fail closed)', but this holds only at type level. P3, since it needs a type bypass.
- Suggested fix: Throw on role not in {'vault','host'} at construction; test it.

### F7 — P3 (confirmed, test-quality)

- Where: `packages/auctions/src/auction_integrity/sniping/sniping.model.test.ts:148`
- Finding: With pinned seeds, the adaptive property (400 runs) and the random property (100000 runs) never reach the 30-extension cap. The cap interplay with clock steps and ledger times is covered only by hand-built scenarios.
- Evidence: Instrumented model test with the committed seeds: random property 100000 runs, max 5 extensions, cap reached 0 times. Adaptive property 400 runs, max 17, cap reached 0, clockBack in 400/400 runs. The old reachedCap>0 assertion is gone. Discrepancy: the finding says the qualifying property reaches the cap, but my run shows max 12 and 0 cap hits (400 runs). Only the deterministic hand-built test reaches 30. So the gap is wider than stated.
- Suggested fix: Bias the adaptive generator so a fixed fraction of runs reaches 30 (for example clockBack only on some steps). Assert a coverage counter (cap reached in >= N of 400 runs) with the pinned seed, which is deterministic.

### F8 — P3 (confirmed, behavior)

- Where: `packages/auctions/src/auction_integrity/sniping/privacy.ts:391`
- Finding: hostRetentionCutoffIso still throws RangeError for finite out-of-range input and can emit non-RFC3339 strings, contradicting 'no RangeError'
- Evidence: Probe: hostRetentionCutoffIso(1e20) and (-1e20) throw RangeError 'Invalid time value'. (8.64e15) returns '+275760-06-15T00:00:00.000Z' and isTimestamp is false. NaN and Infinity give a coded VALIDATION_FAILED. Caveat: I found no doc claim of 'no RangeError' for this helper; the 'never a thrown RangeError' comments are in rules.ts:141 and vault.ts:233 and are about the scheduled end. Trusted-clock input, so low impact.
- Suggested fix: Validate with Number.isSafeInteger and range-check to year 0..9999, or build via a try/isTimestamp check.

### F8 — P3 (confirmed, test-quality)

- Where: `packages/auctions/src/auction_integrity/sniping/bounds.ts:15`
- Finding: jsonWithinBudget throws on hostile objects instead of returning false. Its 128-node limit is stricter than the 4096-byte bound, so the same valid signed envelope is accepted as a string and refused as an object.
- Evidence: jsonWithinBudget({get b(){throw}}) throws 'boom'. A Proxy with a throwing ownKeys throws. parseExtensionEnvelope with a throwing getter throws. Valid signed envelope with ext.list of 150 ones, 1006 B: as object gives VALIDATION_FAILED and 0 rows; as JSON text gives accepted and 1 row. A 200k-key object returns false after 53 ms because Object.keys runs before the key-count check.
- Suggested fix: Wrap the walk in try/catch and return false. Either raise the node bound to what 4096 bytes allows or document it, and add an object-versus-string parity test.

### F9 — P3 (confirmed, behavior)

- Where: `packages/auctions/src/auction_integrity/sniping/bounds.ts:37`
- Finding: jsonWithinBudget is not O(budget) for wide objects and lets throwing getters escape
- Evidence: Probe: a flat object with 2,000,000 keys makes jsonWithinBudget return false after 1.4 s, because Object.keys materializes all keys before the keys.length check. An object with a throwing enumerable getter makes it throw 'boom' out of the function. The B-keys mutant (delete the keys.length guard) passes 71/71 and the model file, so it survives. The schema.ts comment claims 'O(budget)'. P3.
- Suggested fix: Use for..in with a counter and early exit; wrap in try/catch returning false; test the keys guard.

### F9 — P3 (confirmed, test-quality)

- Where: `packages/auctions/src/auction_integrity/sniping/host.ts:185`
- Finding: Smaller surviving mutants: the cap_reached event revision, the push recipient cap and the duplicate receipt value are not asserted.
- Evidence: H11 (`revision: decided.value` to `1`) and C09 (drop .slice(0, MAX_PUSH_RECIPIENTS), commands.ts:232) both survive 70 tests. Docs: implementation-notes.md:30 says 'up to 29 rows', privacy.ts:436 says 'at most 30 extensions'. The wording difference is trivial; the surviving mutants are real.
- Suggested fix: Add a test with more than 1000 recipients, and assert the cap_reached event revision equals the meta revision. Make the 29/30 wording consistent.

## Refuted by the verifier (not defects)

- F11 (P3, behavior) `packages/auctions/src/auction_integrity/sniping/index.ts`: snipingModuleDef.events omits the new auctions.extension.cap_reached event that apply emits; cap counter now depends on the new subscriber being registered
- F13 (P3, behavior) `packages/auctions/src/auction_integrity/sniping/privacy.ts`: Retention purge selects only anchorAt < olderThan and ignores meta.final: an open auction older than the cutoff is purged with its rows
- E-03 (P2, protocol-security) `packages/auctions/src/auction_integrity/sniping/privacy.ts`: RetentionPurgePort deletes histories of OPEN auctions (no final/closed guard) and purgeSubject has no role gate, contradicting the new host-role deletion port (privacy.ts:361). Purging a live host auc
- E-11 (P3, protocol-security) `packages/auctions/src/auction_integrity/sniping/verify.ts`: UNSUPPORTED_SCHEMA_VERSION echoes the attacker-supplied type string unbounded (v is sliced to 8 at l.48, type is not); bounds.ts:37-38 materializes all keys before the node check.
