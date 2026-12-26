# Blind implementation, round 2 (B2-topology): spec gaps

Scope of this round: can the UPDATED text of CR-PROTO-0004 (sections 11 and 15, with the cross-references they need: 2, 4, 7, 8, 9, 10, 12, 17) reproduce the large-graph vectors of `protocol/test-vectors/matching/cycle-discovery.json` without any generator source? Everything here was written from the specification text; the engine, the loader and the topology expander were not edited after the first vector run except for the one change recorded in SG-R2-01.

Run: `python3 -B -I run_vectors.py` (about 4 s). Extra probes: `spec_claims.py` (46 checks of worked examples and "verified" statements of the spec, no vector file), `probe_pinning.py` (which wrong readings the committed vectors cannot detect).

## Count note (added in the Phase 6 documentation pass)

The figures in this file (804 cases, 804/804, 678/720/19, the SG-R2-03 statement that a UTF-8-byte id counter passes every vector) are the historical result of the blind run against the vector file as it was then. The committed `cycle-discovery.json` now has **806** cases (752 `discover`, 34 `canonicalRing`, 20 `cycleKey`): two accept-side id-bound vectors, `id-512-units-accept` and `id-256-astral-accept`, were added by the commit "mutant-killing vectors" that is already in `main`. Re-run on the current tree: `run_vectors.py` 806/806 (stage 1: 680/680 `inputHash`, 722/722 `cycleKey` of expected legs, 19/19 `cycleKey` op), `spec_claims.py` 46 checks 0 failed, and `probe_pinning.py` reports the limit-511 variant killed by `id-512-units-accept`, `id-256-astral-accept`, `id-long-listingCid-ok`, `lp-512`, the code-point counter killed by `id-256-astral` and `id-257-astral`, and the **UTF-8-byte counter killed by `id-256-astral-accept`**. So SG-R2-03's claim "no accepted non-ASCII id near the bound; a UTF-8 counter passes every committed vector" is true only for the earlier file; CR-PROTO-0004 CRP-CYC-011 carries the same sentence and has not been changed to match (the specifications are not edited by this pass).

## Result

| Stage | Cases | Agree |
|---|---|---|
| inputHash of every `discover` case with a result (loader + topology expander + validation/sort + JCS + SHA-256 + base64url) | 678 | 678 |
| `cycleKey` of every expected suggestion, recomputed from the expected legs | 720 | 720 |
| `cycleKey` op (canonical ring + hash) | 19 of 20 (the 20th is the error case) | 19 |
| full engine, all cases | 804 (750 discover, 34 canonicalRing, 20 cycleKey) | 804 |

First run, before any fix: 789 of 804. The 15 failures were exactly the 15 topology cases, all with the same crash (`topology` is an object, not a string). After reading the shape of the `topology` member from the vector file (SG-R2-01) the second run gave 804 of 804, including the known-answer `inputHash` `kH-jkwCOzBUflsaqyt14kQqXI1GjYo6iHx0X8N36vOY` for the LCG graph (seed 42, 1000 nodes, 5000 edges) and the two worked examples of section 11 (`key-ab`, `ring2-lmax8`), which `spec_claims.py` also reproduces byte for byte from the quoted JCS texts without the vector file.

So: the text alone got me to 789 of 804 (everything except the 15 topology cases) and, with one fact read from the data, to 804 of 804. The 15.2 rules themselves (templates, `pad4`, the three generators, the LCG draw/reject loop, `extra`) needed no peeking and were right first time; the LCG rule is pinned (variants "redraw only `to`", "allow duplicates", "unpadded names" all fail the known answer).

## What I consulted beyond the specification text

- Before writing code I printed the top-level keys and `source` of the vector file and case 0 (`ring2-lmax8`) to see the case layout. 15.1 already defines it, nothing in my loader depends on anything 15.1 does not say, but I cannot claim I wrote the loader without having seen one case.
- After the first run I printed, for each of the 15 topology cases, the `edges` object without its template (SG-R2-01), and the templates (3 distinct).
- Data checks of statements of section 15 and CRP-CYC-011 against the vector file (counts, clock steps, ids, option nulls, `MUTINY_` strings, vector names): SG-R2-02..04. These are checks of the text, not inputs of the implementation.
- `protocol/schemas/error-codes.json` (matching section) and `cycle-discovery-input.schema.json`, only to cross-check the error table I had typed from section 12 (identical) and the option notes. Not used as a source for any behaviour.
- Not read: CR-PROTO-0003, 0005, 0007 (not needed for this task). Not opened: anything in the forbidden list.

## SG-R2-01 (peeked at the data for meaning) `topology` is an object with a `kind` member

Where: 15.2, first paragraph and the three headings (`disjoint-pairs {count}`, `circulant {nodes, offsets}`, `lcg {seed, nodes, edges}`); 15.1 ("or a topology description").
Problem: 15.2 says `edges` may be an object `{topology, template, extra?}`. A reader takes `topology` as the name (a string) and looks for `count`, `nodes`, `offsets`, `seed`, `edges` as siblings, or in some `params` member. The real shape is `{"topology": {"kind": "lcg", "seed": 42, "nodes": 1000, "edges": 5000}, "template": {...}, "extra": [...]?}`: the name is `topology.kind`, the parameters are the other members of `topology`. The member name `kind` is not mentioned anywhere in the text. In `lcg` the parameter `edges` (a number) lives inside a member that itself sits in an object that is the value of `input.edges`, which is easy to misread. My first expander assumed siblings and a string name and crashed on all 15 cases.
Proposed text (replace the first sentence of 15.2):

> Large graphs are described, not inlined: `edges` may be a JSON object instead of an array, with the members `topology` (object, required), `template` (object, required) and `extra` (array of edge objects, optional). The member `topology` is itself an object: its member `kind` is the topology name (`"disjoint-pairs"`, `"circulant"` or `"lcg"`) and its other members are the parameters named in the headings below (`count`; `nodes`, `offsets`; `seed`, `nodes`, `edges`). In `lcg`, `topology.edges` is the number of edges to generate, an integer, not an array. Example: `{"topology": {"kind": "circulant", "nodes": 12, "offsets": 3}, "template": {...nine members...}}`. A value of `input.edges` is a description if and only if it is a JSON object (not an array) that has a member `topology`.

## SG-R2-02 (wrong statement) "The file contains no `MUTINY_*` code"

Where: 15.1, the paragraph on `expect`.
Problem: the five `RangeError` cases carry `"message": "MUTINY_GRAPH_TOO_LARGE"` (the TS message is the code name, as row `MUTINY_GRAPH_TOO_LARGE` of section 12 says). The string `MUTINY_` occurs 5 times in the file. The sentence is true only if read as "no separate code member". A harness author who takes it literally may strip or reject such a string.
Evidence: `err-nodes-before-dup`, `err-edges-before-validation`, `err-edges-20001`, `err-nodes-2002`, `err-nodes-2001`.
Proposed text: "The file has no member holding a `MUTINY_*` code. (For the graph-size error the TS message is itself the string `MUTINY_GRAPH_TOO_LARGE`, so that string does occur, as `message`.)"

## SG-R2-03 (wrong statement) CRP-CYC-011: "the committed file has no accept-side case for the id bound"

Where: CRP-CYC-011, and the same claim in 18's supplement paragraph.
Problem: there are two accept-side cases at exactly 512 UTF-16 units, both ASCII: `id-long-listingCid-ok` (a 512-unit `listingCid`, result expected) and `lp-512` (a 512-unit `localPrincipal`, result expected). A limit of 511 units is killed by both (`probe_pinning.py`). What is true: there is no accept-side case with a non-ASCII id near the bound (the four boundary-named vectors reject because the derived `item:<giverId>` / `listing:<giverId>` / `want:<receiverId>` exceed 512), and an implementation that counts UTF-8 bytes instead of UTF-16 units passes all 804 cases (verified: "count UTF-8 bytes" variant, 0 failures). The code-point counter (KD-23 style) is killed by `id-256-astral` and `id-257-astral`, which the text does not say.
Proposed text: "The committed file accepts ASCII ids of exactly 512 units (`id-long-listingCid-ok`, `lp-512`) and rejects 513. It contains no accepted non-ASCII id near the bound: the vectors `id-512-units`, `id-513-units`, `id-256-astral`, `id-257-astral` all fail on the derived `inventoryItemId`/`listingCid`/`wantCid`. They do kill a code-point counter, but an implementation that counts UTF-8 bytes passes every committed vector."

## SG-R2-04 (stale names) Vector names that do not resolve

Where: section 11 (`known-answer`), CRP-CYC-091 (`budget-*`), CRP-CYC-096 (`dense20`, `dense8`).
Problem: the ids in the file are `known-answer-benchmark-seed42`; `budget1`..`budget16` and `k4-budget1`..`k4-budget100` (no `budget-` prefix); `dense20-results-cap`, `dense20-exp1000`, ..., `dense8-lmax8`, ... (`dense` is the `covers` tag). A reader grepping the file for the cited names finds nothing. All other cited names resolve (`trailing-budget3..7`, `opt-order-*`, `err-*`, `lp-*`, `key-ab`, `ring2-lmax8`, ... checked by script).
Proposed text: use the real ids (`known-answer-benchmark-seed42`, `budget1..budget16`, `dense20-results-cap`, `dense8-lmax8`).

## SG-R2-05 (unpinned) 15.2 says the order of the expanded array "is part of the input"; no committed vector observes it

Where: 15.2, first paragraph; also "each occurrence of `{g}`".
Problem: the order matters only for which error an invalid edge reports (CRP-CYC-071 c). In the 15 committed topology cases the template and `extra` are valid whenever the case reaches validation (the only invalid template, `valueMinor: "bad"`, sits in `err-edges-before-validation`, which fails the size check first), and edges are sorted before hashing. Reversing the whole expansion, prepending `extra` instead of appending it, and replacing only the first occurrence of `{g}`/`{r}` all pass 15 of 15 (`probe_pinning.py`; every committed template has at most one occurrence per member). A harness that expands in another order is therefore not detected.
Proposed: add vectors, for example (a) `disjoint-pairs count 2`, template with `valueMinor: "bad"`, `extra` holding an edge with an empty `giverId`: expected `Invalid edge money` if generated edges come first, `Invalid edge identity` if `extra` does; (b) a template member `"{g}/{g}:{r}"`. Or say in 15.2 that the order is not observable by the committed file.

## SG-R2-06 (imprecise) CRP-CYC-062/063: what a non-finite later clock value does

Where: CRP-CYC-062 and CRP-CYC-063, and the pseudocode `duration = max(0, clock() - t0)` in 17.
Problem, checked by running: (a) a later call that returns `+infinity` does not make the difference NaN: `inf - finite` is `+inf`, and in `stopped()` `inf - t0 >= timeBudgetMs` is true, so the search ends with `truncated = "time"` at once (clock `[0, 0, inf]` on `a<->b`: `truncated = "time"`, `durationMs = inf`). CRP-CYC-062 only describes NaN ("time truncation never fires"). (b) With NaN, `max(0, NaN)` is `0` in Python and in Rust (`f64::max`), and `NaN` only in JavaScript (`Math.max`), so the sentence "the difference is NaN, which JSON encodes as null" is not what the pseudocode gives in a host that is not JavaScript. No vector can express either case (`list` values are JSON numbers; `nan`/`infinity` clocks fail on the first call) and `durationMs` is not compared, so this affects no verdict.
Proposed text for 063: "`durationMs` is `max(0, end - start)` with the JavaScript `Math.max` semantics for NaN. If `end` is `+infinity` with finite `start` the value is `+infinity`; if either operand is NaN it is NaN; JSON encodes both as `null`. Hosts whose `max` ignores NaN report `0`; `durationMs` is not part of conformance either way." And in 062 add: "a later `+infinity` makes the next `stopped()` set `truncated = "time"`."

## SG-R2-07 (ambiguity, no verdict effect) Proposed rules stated as MUST

Where: CRP-CYC-012..015 versus CRP-CYC-003 and CRP-VER-002; section 18 ("the reference's default is the TS-compatible non-strict mode (CRP-CYC-012)").
Problem: 012 says an edge with an unknown member MUST be rejected, 013/014/015 likewise, while 003/VER-002 make Proposed rules non-targets and 18 refers to a "TS-compatible non-strict mode" that 012 does not define. A blind implementer must pick one. I implemented the strict Proposed behaviour (reject unknown edge members as the first test of the identity step, non-string `receiverOfferingListingCid`, lone surrogates). No committed vector distinguishes the two (stage 1 and 2 pass either way; no vector has an unknown member, a non-string offering cid or a lone surrogate).
Proposed text (add to CRP-CYC-012): "A CC-6a implementation MAY follow the TS behaviour described in KD-30/31/62 instead of the Proposed rules; `cycle-discovery.json` accepts both. An implementation that follows the TS behaviour hashes unknown members."

## SG-R2-08 (unpinned, info) JCS short escapes and `/`

Where: section 11 ("the minimal escapes of CRP-SER-021"), CRP-SER-021.
Observation (mutation of my JCS, all 804 cases): writing U+0008 and U+000C as `\u0008` / `\u000c` instead of `\b` / `\f`, and escaping `/` as `\/`, are not detected by any committed vector (no vector input contains U+0008, U+000C or `/` in a hashed string). Upper-case hex in `\u00XX` is killed by `control-char-ids`; writing `\t`, `\n`, `\r` long is killed by `escape-ids` and `control-char-ids`. The rules are stated unambiguously in the text; this is a coverage note only.

## Things in the text that were clear (no gap)

15.1 layout and op table, `expect` encodings and the comparison rule; 15.3 clock descriptors (member names `kind`, `step`, `values`; `i * step`; `values[min(i, len-1)]`); `pad4`; the LCG loop (two draws, both discarded on reject, exact integer form of the index); circulant order; `disjoint-pairs` names without padding; `extra` appended; template substitution of `{g}`/`{r}` in string members only; the (type, message) error mapping through the table of 12; section 11 JCS and digest; the `H` member list and the `null` principal; 7 (validation order); 8 and 17 (enumeration, clock call protocol: 7 calls for `a<->b`, the exact-budget quirk with budgets 3..7, time-before-expansions); 9 (canonical ring, leg-by-leg order, non-object `next`); 10 (score, ranking quantum, greedy selection). Every worked example and every "verified" statement I could reproduce without the vector file (46 checks in `spec_claims.py`) holds.
