# SPEC-GAPS: blind, spec-only reimplementation of CR-PROTO-0004 (cycle matching) and CR-PROTO-0005 sections 2-8 (local matching)

Worker B-match. Files here: `cycle_engine.py` (discover_cycles, canonical_ring, cycle_key), `local_matcher.py` (match_local_candidates), `run_vectors.py` (runner), `spec_examples.py` (121 checks from examples/claims inside the spec text plus seeded property tests), `mutation_probe.py` (which readings the vectors can discriminate). Python 3 stdlib only. Run: `python3 -B protocol/conformance/blind/matching/run_vectors.py` (`--suite cycle|local|unicode`, `--show N`, `--id ID`, `--list-fail`).

## 0. Result in one paragraph

Count note (added later): this run was made against `local-matcher.json` with **567** cases (commit `3dd0d03`); the file has **579** now (ten cases were added in `e6ee7e0`, after the gaps below were applied; 579 is the count at the Phase 6 follow-up). The `567/567` figures in this file are the historical result of that run, not the current count. Current result of the clean-room Python reference on the committed vectors: `python3 -B protocol/conformance/reference-python/run_vectors.py` prints `local: 579/579 cases agree` (reviewer measurement, Phase 5).

From the spec text alone both engines reproduce every vector: cycle 804/804, local 567/567, plus 121/121 spec-text self-checks. Zero implementation bugs were found after the first draft; the two engine files were never edited after the first vector run (mtimes 09:43:29Z and 09:43:59Z, first run 09:45:30Z). All 46 first-run failures were harness-level (vector layout not described in the spec, topology expansion) and were fixed in `run_vectors.py` only. Unicode: Python `unicodedata` is 15.1.0, the spec pins 17.0; 55 of 1488 `lowercase_single` table entries differ (all 55 code points are unassigned in 15.1), no other table differs, and no vector case is affected.

Gap counts (rule gaps in the specs/schemas, not code defects): **blocking 1** (harness-level only: topology/LCG expansion of large-graph vectors is not defined anywhere in the allowed text; no engine rule is blocking), **ambiguity 9**, **minor 3**, **vector issue 1**. Engine behaviour that the text fully determined: everything the 1371 vector cases exercise.

## 0a. Blindness record and time order (UTC, 2026-12-16)

Read: CR-PROTO-0001, 0002, 0004 (all), 0005 (sections 0-8 and 12-15; sections 9-11 intent lifecycle / session / proposal machine skipped, out of CC-6b scope), OWNER-DECISIONS.md (summary + OD-17..OD-28), the five matching schemas, `error-codes.json` (`matching` section, summarised by script), `matching-flowchart.mmd`, `matching-data-flow.mmd`. Not read: `sdk/` (including ARCHITECTURE.md), `packages/`, `protocol/conformance/reference-python/`, `protocol/tools/`, `test-vectors/*/gen/`, state-machine traces, git history, `/tmp` scratchpads. `protocol/README.md` was not read (not on the allowed list).

| Time | Event |
|---|---|
| 09:42:23 | all allowed specs read; ambiguity log (section 1) written 09:42:53 |
| 09:43:29 / 09:43:59 | `cycle_engine.py` / `local_matcher.py` first full draft written (never modified afterwards) |
| 09:44:10 | draft frozen; self-check against worked examples printed inside the spec text (key-ab cycleKey, ring2-lmax8 inputHash, 7 clock calls): all matched |
| after 09:44:10 | case `input` members inspected (layout only, no `expect`), runner written |
| 09:45:30 | first run: local 567/567; cycle 758/804 (46 harness failures, section 2); `expect` fields first read here |

Before the draft the only vector content seen: top-level keys and the first ~600 characters of each top-level value (file hashes, commit ids, `cc_ranges`, `cf_ranges` in full because CRP-LOC-022 delegates to them, and the first 12-40 entries of the four Unicode tables). No `cases[*].expect` and no case `input` before the draft was frozen.

## 1. Ambiguity log written BEFORE any vector run (09:42:53)

Severity: A ambiguity, M minor, B blocking. "Choice" is what the draft did. Outcome column filled after the run.

| ID | Sev | Topic | Choice | Outcome |
|---|---|---|---|---|
| P1-C01 | A | code for non-array `edges`, non-object `options`, non-array `legs` (CRP-CYC-082 gives codes only for non-object edge) | `options`->`MUTINY_INVALID_NOW`, `edges`->`MUTINY_INVALID_EDGE_IDENTITY`, `legs`->`MUTINY_INVALID_RING_LENGTH` | untested by vectors (SG-03) |
| P1-C02 | A | CRP-CYC-103 "any of the codes above" for non-object `next` leg | `MUTINY_INVALID_EDGE_IDENTITY` (recommended) | untested (SG-03) |
| P1-C03 | A | position of Proposed unknown-member check (CRP-CYC-012) in the 7.8 order | first, inside identity | untested (SG-04) |
| P1-C04 | A | lone surrogate in cycle ids / `receiverOfferingListingCid` | identity error | untested (SG-05) |
| P1-C05 | A | unknown `options` members: only the input schema `$comment` says ignored and not hashed | ignored, not hashed | untested (SG-06) |
| P1-C06 | M | `1.0` / `-0` number tokens inside edges | integer-valued floats accepted, JCS prints ES numbers | consistent with vectors |
| P1-C08 | A | clock descriptors: sign of `infinity`, empty `list` | +inf, 0 | `clock-infinity` passes (first call non-finite either sign) |
| P1-C09 | B (harness) | large-graph vectors `topology` expansion "defined in the generator header" (forbidden path); LCG recurrence, node names, template substitution undefined | best-effort guess | WRONG on first run, see SG-02 |
| P1-L02 | A | does C2 include a shallow `projection` type test before the duplicate test C4? pseudocode says no | follow pseudocode (type first seen at C5) | undetectable by vectors (SG-07) |
| P1-L03 | A | meaning of `options.signal` values other than `"aborted"` | key allowed with any value, cancelled iff `== "aborted"` | only `"aborted"` occurs in vectors (SG-08) |
| P1-L04 | A | CRP-LOC-018 lone surrogates "unspecified" | reject in validated strings | untested (SG-09) |
| P1-L05 | A | CRP-LOC-022 Cf := file table vs library | library (`unicodedata`) | table check: 0 differences (SG-10) |
| P1-L06 | A | Final_Sigma case-ignorable detail | rely on `str.lower()` | `lowercase_sequences` 49/49 agree |
| P1-L01, L07-L11, C07, C10-C13 | M/none | recorded as consistent or editorial in the first draft of this file | n/a | no action |

## 2. Failures of the first run and their classification

First cycle run: 758/804. All 46 failures were in the harness, none in `cycle_engine.py`:

| Cases | Class | Cause | Fix |
|---|---|---|---|
| 39 (`key-*`, `ring-*` success cases) | SPEC_GAP (SG-01) | `expect.result` is `{"ring":[...]}` for `canonicalRing` and `{"key":"..."}` for `cycleKey`; spec §15 only says `expect:{result}`. The 15 error cases among them passed already | wrap in runner |
| 3 (`ok-edges-20000-circulant`, `-lmax2`, `ok-circulant-small`) | SPEC_GAP (SG-02) | node names of `circulant` not defined: `c0000`.. not `p0000`; engine statistics (expansions 100000 / 828, cyclesFound 3, truncated) already matched, only `inputHash` differed | rename in runner |
| 4 (`known-answer-benchmark-seed42`, `benchmark-seed42-lmax3`, `-lmax2-local`, `-small-budget`) | SPEC_GAP (SG-02) | LCG undefined in the allowed text; generator reconstructed by trying about a hundred textbook variants (6 LCG constant sets, 4 index derivations, 2 self-edge rules) against the inputHash of the known-answer vector (oracle-fitted, so these 4 cases confirm the engine only conditionally on the reconstruction; the exact `inputHash` equality for 5000 edges makes a wrong reconstruction that still passes implausible) | `_lcg()` in runner |

First local run: 567/567 (no failures). Final: cycle 804/804, local 567/567, unicode tables as in section 0. Classification counts at the end: IMPL_BUG 0, KNOWN_DIVERGENCE 0, VECTOR_ISSUE 0 failing cases (see SG-14 for a naming issue that does not fail), UNICODE_VERSION 0 failing cases.

UNICODE_VERSION: `unicode-text.json` vs Python 15.1.0: `cc_ranges` 0 differ, `cf_ranges` 0, `nfc_single` 0, `nfc_sequences` 0, `lowercase_sequences` 0, `lowercase_single` 55 of 1488 (U+1C89, U+A7CB..A7CC, U+A7CE, U+A7D2, U+A7D4, U+A7DA, U+A7DC, U+10D50..10D65, U+16EA0..16EB8; all 55 are unassigned, category Cn, in 15.1). This reproduces independently the figure "55 of 1488" stated in CR-PROTO-0005 section 15. None of the 55 occurs in any string of `local-matcher.json`. A full claim of CC-6b on the 17.0 table needs a Python build with Unicode 17.0 data (unverified).

## 3. Spec gaps with proposed wording

Severity B/A/M as above. "CRP" = rule id to change or add.

**SG-01 (A) Vector case layout and result encodings are not specified.** CRP-CYC-003 / section 15 (informative; proposed as a new rule: the id `CRP-CYC-170` was a placeholder of this file and is **not allocated**, no such rule exists in CR-PROTO-0004; the case layout is now described in its section 15.1). Evidence: section 2 row 1. Proposed text, replacing the sentence "Case shape: ...": "Case shape: `{id, covers[], input, expect}`. `input.op` is `discover`, `canonicalRing` or `cycleKey`. For `discover`: `input.now` (copied into `options.now`), `input.options` (object, never contains `now`), `input.clock` (descriptor), `input.edges` (array or topology object). For the other two: `input.legs`. `expect` is `{result}` or `{error:{type,message}}`; `result` is `{suggestions, inputHash, stats}` for `discover`, `{ring:[...]}` for `canonicalRing` and `{key:string}` for `cycleKey`."

**SG-02 (B, harness only) Topology objects of the large-graph vectors cannot be expanded from the specification.** CRP-CYC-003 / section 15. Evidence: section 2 rows 2-3. 7 cases (3 circulant, 4 LCG) cannot be reproduced from allowed text. Proposed text (reverse-engineered from the vectors; the generator author must confirm): "Template substitution: every string member of `template` has each occurrence of `{g}` replaced by the giver name and `{r}` by the receiver name; `extra` edges are appended unchanged after the generated ones; array order is irrelevant to the result except for which invalid edge is first. `disjoint-pairs {count}`: for i in 0..count-1 one edge with giver `g<i>`, receiver `r<i>` (decimal, no padding). `circulant {nodes, offsets}`: node names `c<i>` zero-padded to 4 digits; for i in 0..nodes-1 and k in 1..offsets one edge `c<i> -> c<(i+k) mod nodes>`. `lcg {seed, nodes, edges}`: node names `p<i>` zero-padded to 4 digits; `state = seed`; to draw: `state = (state*1664525 + 1013904223) mod 2^32`, value `state / 2^32`, index `floor(value * nodes)`; per edge draw the giver then the receiver; if they are equal or the ordered pair was already generated, discard both and redraw; stop at `edges` distinct edges."

**SG-03 (A) Error codes for structurally wrong arguments are unspecified or "any".** CRP-CYC-082 and CRP-CYC-103. Mutation probe: changing the `next` code leaves all vectors green. Proposed text: "A non-array edge list MUST be reported as `MUTINY_INVALID_EDGE_IDENTITY`, an `options` that is not an object as `MUTINY_INVALID_NOW`, a `legs` argument of `canonical_ring` or `cycle_key` that is not an array as `MUTINY_INVALID_RING_LENGTH`, and in `canonical_ring` a `next` leg that is not an object as `MUTINY_INVALID_EDGE_IDENTITY` (replacing 'any of the codes above')." (Note: TS reports native exceptions here, so this is Proposed.)

**SG-04 (A) Position of the Proposed unknown-member check.** CRP-CYC-012. Add: "The check is the first test of the identity step of 7.8 and of the per-leg edge validation of section 9."

**SG-05 (A) Lone surrogates in cycle input.** New rule CRP-CYC-015 (Proposed): "An Id, `localPrincipal` or `receiverOfferingListingCid` that contains a lone UTF-16 surrogate MUST be rejected as `MUTINY_INVALID_EDGE_IDENTITY` (`MUTINY_INVALID_LOCAL_PRINCIPAL` for `localPrincipal`); strict JSON never produces one (CRP-SER-005)." Reason: JCS cannot encode them (CRP-SER-025) so hashing would otherwise fail late.

**SG-06 (A) Unknown `options` members.** CRP-CYC-021 (text) vs `cycle-discovery-input.schema.json` `$comment` (only place). Add to CRP-CYC-021: "Members of `options` other than the six defined in 2.2 are ignored and take no part in `inputHash`."

**SG-07 (A) Where a non-object `projection` is detected.** CRP-LOC-030 step C2 vs C5. The pseudocode decides (C5), the table says "valid Candidate (2.3)" which lists `projection` as `null` or a Projection. Two vectors have a non-object non-null projection but none combines it with a later duplicate, so the order is undetectable (mutant survived). Proposed replacement of the C2 text: "C2 it is a valid Candidate (2.3), where `projection` is only required to be present; its type and content are examined at C5, after the duplicate test C4".

**SG-08 (A) `options.signal` values.** CRP-LOC-017, CRP-LOC-034. Add: "`signal` may carry any JSON value without violating the closed-options rule. In the vector encoding only the string `"aborted"` denotes a cancelled token; every other value denotes a token that is never cancelled."

**SG-09 (A) Lone surrogates in the matcher are unspecified.** CRP-LOC-018 ("SHOULD", behaviour unspecified, no vector). Under OD-20 option C: change SHOULD to MUST and state: "a string containing a lone surrogate in any member that the matcher validates (steps L3-C5) makes the call `VALIDATION_FAILED`; opaque `envelopes` elements are never inspected."

**SG-10 (A) Definition of `Cf` and the Unicode pin.** CRP-LOC-022 and CRP-LOC-027. Text says `Cf` "is the set recorded as `cf_ranges`", while NFC and lower-casing are library data. Propose: "`Cc` and `Cf` are the sets of code points with that General_Category in the pinned Unicode version; for 17.0 they equal the inclusive ranges `cc_ranges` and `cf_ranges` of `unicode-text.json`. An implementation MAY compute them from its library if its version's sets are identical." Evidence: Python 15.1 gives exactly the 17.0 Cc and Cf sets (0 differences), so the table adds no information for 15.1..17.0 beyond what a library gives.

**SG-11 (M) Layout of `unicode-text.json` not described.** CRP-LOC-027 lists counts only. Add: "`cc_ranges`, `cf_ranges`: inclusive `[first,last]` code points; `lowercase_single`, `nfc_single`: `[codePoint, [resultCodePoints]]`; `nfc_sequences`, `lowercase_sequences`: `[inputString, expectedString]`; surrogates omitted."

**SG-12 (M) Wording of the 87 error cases.** CR-PROTO-0004 section 18: "750 `discover`, of which 87 are error cases". Counted in the vector file: 87 error cases in total over the three ops (72 `discover`, 14 `canonicalRing`, 1 `cycleKey`); `discover` has 72. Replace with "804 cases (750 `discover`, 34 `canonicalRing`, 20 `cycleKey`), of which 87 are error cases (72, 14 and 1)".

**SG-13 (M) Invisible U+2028 in the JCS worked example.** CR-PROTO-0002 section 4. The input text contains a literal U+2028 after `\u0001` which renders as a space; copying the rendered text gives different bytes (reproduced here: first attempt gave `PRLXfauH...` instead of `rnk8kKSy...`). Replace the character by the escape ` ` in the input text (same value tree, same canonical bytes, since the output keeps it literal) or say "followed by a literal U+2028".

**SG-14 (vector issue, no failure) Boundary vectors named after accept cases expect rejection.** `id-512-units`, `id-513-units`, `id-256-astral`, `id-257-astral` all expect `Invalid edge identity` (checked) because `inventoryItemId` becomes `item:<giverId>`; CRP-CYC-011 documents it. Suggest renaming (`...-item-overflow`) or adding the accept side to the committed vectors (today only the supplement has it; blind implementers cannot see it).

**Observation (not a gap).** CR-PROTO-0005 section 14 is a near-complete transcription source for the matcher, so for CC-6b the blind test measures "prose consistent with pseudocode and vectors", not "prose alone suffices". The prose was read first and ambiguities P1-L01..L11 written down before the pseudocode was used for coding; the pseudocode resolved only P1-L02. Section 17 of CR-PROTO-0004 likewise.

## 4. What the committed vectors cannot discriminate (`mutation_probe.py`, 24 mutants)

Killed (rule is vector-covered): UTF-16 vs code point order (cycle), `cyclesFound` after filters, imbalance quantum without ceiling, cap 501, no currency rule, time check after expansion check, duplicate test after skips, `expiresAt < now`, no NFC of haystack, tags joined without separator, code point vs UTF-16 output sort. Survived (spec-stated or new): `localPrincipal: null` read as absent (CRP-CYC-020, spec says no vector), lenient edge mode (CRP-CYC-012..014), non-object `next` code (SG-03), position/absence of unknown-member check (SG-04), lone surrogate accepted (SG-05, SG-09), removal of L5 and of L7 (as CRP-LOC-034 admits), `projection` type test at C2 vs C5 (SG-07), `signal` truthiness (SG-08). Two further survivors (`query` code point bound, L3 query check) are artefacts of the draft implementing the L3 and L4 checks redundantly, not spec findings. One mutant (`null` lmax treated as invalid) was badly built (it also broke absent options) and is not evidence. Recommend adding vectors for: null options, `localPrincipal: null`, unknown edge member, null `receiverOfferingListingCid`, `["CAD"]` currency, accept side of the 512/256 id bound, a non-object projection followed by a duplicate.

## 5. Limits of this evidence

Same-text circularity is reduced but not removed: the vectors come from the TS code, so agreement shows the text reproduces TS behaviour on those inputs. The LCG/topology reconstruction (SG-02) was fitted to the oracle. Python 15.1 vs pinned 17.0 is unverified beyond the tables. Section 9-11 of CR-PROTO-0005 (CC-6c) and admission (Annex A) were out of scope and not implemented.
