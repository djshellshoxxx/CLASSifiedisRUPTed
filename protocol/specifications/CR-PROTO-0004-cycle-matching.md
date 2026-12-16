# CR-PROTO-0004 — Cycle matching (Mutiny `discoverCycles`)

Spec set: ClassRupted Protocol (CR-PROTO) `0.1.0-draft`, 2026-12-16. Document status: **Draft, normative** for the sections marked Implemented-TS; sections marked Proposed or Spec-only are not conformance targets (CRP-VER-002).

## 0. Conventions

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD", "SHOULD NOT", "RECOMMENDED", "NOT RECOMMENDED", "MAY", and "OPTIONAL" in this document are to be interpreted as described in BCP 14 [RFC 2119] [RFC 8174] when, and only when, they appear in all capitals, as shown here.

Every normative rule has a stable ID `CRP-CYC-NNN` (area CYC = cycle matching). Status labels as in CR-PROTO-0001: **Implemented-TS** (verified behaviour of the TypeScript reference), **Spec-only** (planning documents, no code), **Proposed** (introduced here, needs owner acceptance). TS citations are `file:line` under `packages/`; `E` = `mutiny/src/cycle_matching/index.ts`, `A` = `mutiny/src/cycle_matching/admission.ts`, `K` = `kernel/src/hash/canonical.ts`. The TS code is the oracle for existing behaviour; every deviation from the planning documents is a Known Divergence `KD-nn` (section 16). Where this document says "the reference" it means the TS engine `E`.

The reader of this document does not need the TS or Rust source. Sections 3 to 12 plus the pseudocode in section 17 are sufficient to reproduce `protocol/test-vectors/matching/cycle-discovery.json` bit for bit (an independent Python implementation written from this text, `protocol/conformance/reference-python/discover_cycles.py`, is the evidence; see section 18).

Machine-readable companions: `protocol/schemas/{match-edge,cycle-discovery-input,cycle-discovery-output}.schema.json`, `protocol/schemas/error-codes.json` (section `matching`), `protocol/diagrams/{matching-flowchart,matching-data-flow}.mmd`, vectors `protocol/test-vectors/matching/cycle-discovery.json`.

## 1. Scope, status, conformance class

**Status: Implemented-TS** (`E:1-179`; the engine is exported from `mutiny/src/index.ts`).

- **CRP-CYC-001** *Scope.* This document specifies one pure function, `discover_cycles(edges, options, clock)`, and two helpers, `canonical_ring(legs)` and `cycle_key(legs)`. The input is a set of **already admitted** directed *edges* ("giver gives an item to receiver"); the output is a bounded, ranked list of pairwise-disjoint elementary cycles ("rings") together with statistics and an `inputHash`. The function is advice-only: a suggestion binds nobody, reserves nothing and carries no signature or consent (module spec F02.S02.M03 summary; ADR-0005).
- **CRP-CYC-002** *Purity.* The function MUST NOT perform I/O, MUST NOT verify signatures (`E:3`), MUST NOT read ambient time or randomness, and MUST take the wall/monotonic clock only through the injected `clock` (section 5). It MUST NOT keep state between calls.
- **CRP-CYC-003** *Conformance class.* Class **CC-6a** (cycle engine) is satisfied by implementing CRP-CYC-001..189 marked Implemented-TS and reproducing every case of `cycle-discovery.json` (section 15). The `covers` members of those cases are topic tags (`ring`, `size-2`, `lmax`, ...), not rule IDs, so a case is not individually bound to a rule; a case-to-rule table is a Proposed follow-up. Edge **admission** (turning signed statements into edges, Annex A) is Implemented-TS in the app packages but is **not** part of CC-6a: it needs envelope verification, discovery schemas and retained state that are other specification areas.
- **CRP-CYC-004** *Out of scope.* Proposals, consent, reservation (CR-PROTO-0005 section 11 and `protocol/state-machines/mutiny-proposal.json`), persistence, rate limits, mutex, UI. The planning documents specify more than the code does (SCC pruning, tolerance, trust panel, compensation, relay mode); every such feature is **Spec-only** and listed in Annex B. A conforming implementation of this document MUST NOT claim them.

## 2. Data model

**Status: Implemented-TS** (`E:4-48`). JSON member names are exactly as written (camelCase). All strings are Unicode; at the protocol level they come from strict JSON (CR-PROTO-0002) and therefore never contain lone surrogates (CRP-SER-005).

### 2.1 Edge

An *edge* is a JSON object (`match-edge.schema.json`):

| Member | Type / domain | Required | Meaning |
|---|---|---|---|
| `giverId` | Id | yes | Party that gives the item (a principal identifier, e.g. a `did:key`) |
| `receiverId` | Id | yes | Party that receives it; the author of the satisfied want. `receiverId != giverId` |
| `inventoryItemId` | Id | yes | The item given (the listing id of the requested listing in admission, Annex A) |
| `listingCid` | Id | yes | Content id of the item's signed listing |
| `wantCid` | Id | yes | Content id of the signed want that this edge satisfies |
| `receiverOfferingListingCid` | string | no | If present: the listing the receiver offers in exchange; the ring is usable only if it equals the `listingCid` of the **next** leg |
| `valueMinor` | string `^(0\|[1-9][0-9]{0,29})$` | yes | Value of the item given, non-negative integer minor units, at most 30 digits |
| `currency` | string `^[A-Z]{3}$` | yes | Currency of `valueMinor`; exactly three upper-case ASCII letters |
| `distanceBucket` | integer 0..4 | yes | Ordinal distance bucket between giver and receiver |
| `wantCreatedAt` | integer 0..`now` | yes | Creation time of the want, milliseconds since the Unix epoch |

*Id* = a non-empty string of at most **512 UTF-16 code units** (`E:50`; "units" are counted as in `String.length`: a supplementary-plane character counts 2).

- **CRP-CYC-010** An edge MUST contain the nine required members and MAY contain `receiverOfferingListingCid`. Numeric members are JSON numbers whose value is an integer in the stated range; the token form is irrelevant (`1`, `1.0` and `1e0` are the same value, CRP-SER-008); a string, boolean, `null`, fraction or out-of-range number is invalid.
- **CRP-CYC-011** *Id domain.* Ids are compared for equality and order only as UTF-16 code unit sequences (section 4). They are opaque: no normalization, case folding or syntax check is applied. The length limit counts UTF-16 units, **not** code points and not bytes: 256 supplementary characters (512 units) are valid, 257 are not (verified by execution: a 512-unit ASCII id and a 256-character U+1F600 id are accepted, 513 and 257 are rejected; the vectors `id-512-units`, `id-513-units`, `id-256-astral`, `id-257-astral` name this boundary but derive `inventoryItemId` from `giverId` as `item:<giverId>`, which exceeds 512 and so exercises only the rejection side; the accept side is covered by the supplemental cases in `protocol/conformance/reference-python/supplement/`; KD-23 compares BlindMatch, which counts code points).
- **CRP-CYC-012** *Unknown members.* **Status: Proposed.** An edge MUST contain no member other than the ten defined above; an implementation MUST reject an edge with an unknown member as `MUTINY_INVALID_EDGE_IDENTITY`. TS behaviour is lenient (KD-30): it accepts unknown members, copies them into `legs`, and hashes them into `cycleKey` and `inputHash` (verified by execution). No vector contains an unknown member.
- **CRP-CYC-013** `receiverOfferingListingCid`, when present, is **not validated** by the reference beyond equality (`E:72`, `E:151`): any string (including empty or longer than 512 units, vectors `receiverOfferingListingCid-unvalidated`, `-long-unvalidated`) is accepted and simply never equals a valid listing cid, so every ring through that leg is dropped (section 8 step c). **Status: Proposed** (KD-31): it MUST be a JSON string; any other JSON type (`null`, number, object) MUST be rejected as `MUTINY_INVALID_EDGE_IDENTITY`. (TS accepts `null` and numbers, drops the rings, and still hashes the value.)
- **CRP-CYC-014** *Type strictness.* **Status: Proposed** (KD-31). `valueMinor` and `currency` MUST be JSON strings and the five Id members MUST be JSON strings; TS tests the money regexes with `RegExp.test`, which coerces: a one-element array `["CAD"]` passes the currency check (verified). That is a JavaScript artefact, not protocol behaviour. A non-string member is invalid.

### 2.2 Options

| Member | Domain | Default | Notes |
|---|---|---|---|
| `now` | integer 0..2^53-1 | none, **required** | Reference time in ms since the epoch; an explicit parameter, never read from a clock |
| `localPrincipal` | Id | absent | If set, only rings whose participants include this id are returned |
| `lmax` | integer 2..8 | 5 | Maximum ring length |
| `expansionBudget` | integer 1..100000 | 100000 | Maximum edge examinations |
| `timeBudgetMs` | integer 1..250 | 250 | Maximum search time in injected-clock milliseconds |
| `maxSuggestions` | integer 1..500 | 500 | Maximum suggestions returned |

- **CRP-CYC-020** A JSON `null` for `lmax`, `expansionBudget`, `timeBudgetMs` or `maxSuggestions` is treated as **absent** (default applies; `E:102-105` use `??`; verified for `lmax: null`). A JSON `null` for `localPrincipal` is **invalid** (`E:108` tests `!== undefined`; verified: `MUTINY_INVALID_LOCAL_PRINCIPAL`). Non-integer, non-number or out-of-range values are invalid (`"5"`, `2.5`, `NaN`); `2.0` is the integer 2. No vector covers `null` options (KD-31 note).
- **CRP-CYC-021** The effective values (defaults resolved) are part of `inputHash` (section 11), so `{}` and `{lmax:5,expansionBudget:100000,timeBudgetMs:250,maxSuggestions:500}` give the same `inputHash` (vector `input-hash-options-explicit-defaults`).
- **CRP-CYC-022** The limits in this table are protocol defaults and **maxima**. An implementation MAY expose them as parameters but MUST NOT accept a larger value for a request from an untrusted party than the maximum stated here (CRP-LIM-008 posture). Smaller maxima MAY be configured by a host; a request above the host's maximum is invalid as for the protocol maximum.

### 2.3 Result

```
Result      = { suggestions: [Suggestion], inputHash: string, stats: Stats }
Suggestion  = { cycleKey: string, legs: [Edge], score: Score }
Score       = { participants: int, imbalancePermille: int, maxDistanceBucket: int, oldestWantAgeDays: int }
Stats       = { nodes: int, edges: int, expansions: int, durationMs: number,
                cyclesFound: int, truncated: "none" | "expansions" | "time" | "results" }
```

- **CRP-CYC-030** `legs` are copies of the input edges in the **canonical rotation** (section 9), i.e. `legs[0].giverId` is the smallest giver id in UTF-16 order, `legs[i].receiverId == legs[(i+1) mod n].giverId`. `cycleKey` and `inputHash` are 43-character canonical base64url strings (CRP-SER-030/031; no `sha256-` prefix, unlike the envelope `cid`, CRP-SER-040).
- **CRP-CYC-031** `stats.nodes` is the number of distinct ids among all `giverId` and `receiverId` values; `stats.edges` is the number of input edges; `stats.expansions`, `stats.cyclesFound`, `stats.truncated` are defined in sections 8 and 10; `stats.durationMs` is the injected-clock difference (section 5) and is **not deterministic** and MUST NOT be compared in conformance tests.

## 3. Limits

**Status: Implemented-TS** (`E:50,101,106-109,113,155`).

| Constant | Value | Source | Failure |
|---|---|---|---|
| Max id length | 512 UTF-16 units | `E:50` | `MUTINY_INVALID_EDGE_IDENTITY` |
| Max input edges | 20000 | `E:109` | `MUTINY_GRAPH_TOO_LARGE` |
| Max distinct nodes | 2000 | `E:113` | `MUTINY_GRAPH_TOO_LARGE` |
| `lmax` range / default | 2..8 / 5 | `E:102,106` | `MUTINY_INVALID_LMAX` |
| `expansionBudget` range / default | 1..100000 / 100000 | `E:103,106` | `MUTINY_INVALID_EXPANSION_BUDGET` |
| `timeBudgetMs` range / default | 1..250 / 250 | `E:104,107` | `MUTINY_INVALID_TIME_BUDGET` |
| `maxSuggestions` range / default | 1..500 / 500 | `E:105,107` | `MUTINY_INVALID_SUGGESTION_LIMIT` |
| Candidate cap | 500 | `E:155` | none (truncation `results`) |
| `valueMinor` digits | 1..30 | `E:56` | `MUTINY_INVALID_EDGE_MONEY` |
| Ring length | 2..8 | `E:64` | `MUTINY_INVALID_RING_LENGTH` |

- **CRP-CYC-040** All limits are checked before any search work (section 7 order). The candidate cap 500 is independent of `maxSuggestions` (it bounds retained candidates and post-search hashing, `E:154`).

## 4. String comparison

**Status: Implemented-TS** (`E:49`, ECMAScript `<` on strings).

- **CRP-CYC-050** Every ordering and equality of ids (`giverId`, `receiverId`, `inventoryItemId`, `localPrincipal`) and of `cycleKey` text is the **lexicographic order of UTF-16 code units** (the order of JavaScript's `<` and of `Array.prototype.sort` without a comparator). It is **not** UTF-8 byte order, not code point order, not locale order and not Unicode-normalized. Equality is exact code unit equality (`"A" != "a"`; no case folding).
- **CRP-CYC-051** The three orders agree on the Basic Multilingual Plane **except** where a supplementary-plane character (UTF-16 units `D800..DFFF`) is compared with a BMP character in `E000..FFFF`. Examples (each verified by a vector):

| Pair | UTF-16 unit order | UTF-8 byte order | Code point order |
|---|---|---|---|
| U+10000 (`D800 DC00`) vs U+FFFD (`FFFD`) | U+10000 first | U+FFFD first (`EF BF BD` < `F0 90 80 80`) | U+FFFD first |
| U+1F600 (`D83D DE00`) vs U+FF5E (`FF5E`) | U+1F600 first | U+FF5E first | U+FF5E first |
| U+10000 vs U+E000 (`E000`) | U+10000 first | U+E000 first | U+E000 first |
| `"a"` vs `"ab"` | `"a"` first (prefix first) | same | same |
| `"10"` vs `"9"` | `"10"` first (`0x31 < 0x39`) | same | same |

(vectors `utf16-vs-utf8-2`, `utf16-emoji-vs-fullwidth`, `utf16-private-use`, `utf16-triple`, `utf16-nodes-order`, `ids-prefix-order`, `ids-numeric-strings`, `ids-case-sensitive`.) An implementation in a language whose native strings are UTF-8 or code point sequences MUST convert to UTF-16 units (or use the order-preserving transform that swaps the code units `E000..FFFF` above the surrogate range) before comparing. Using `str::cmp` of Rust is **non-conformant**; it equals code point order.
- **CRP-CYC-052** The base64url `cycleKey` strings are ASCII; their order is the byte order `-` < digits < upper-case letters < `_` < lower-case letters.

## 5. The clock

**Status: Implemented-TS** (`E:123-125,130-135,165`).

- **CRP-CYC-060** The engine receives `clock()`, a function returning a finite binary64 number in **milliseconds**, intended to be monotonic non-decreasing. It is a parameter of the function (the reference defaults to `performance.now()`; a host SHOULD supply a monotonic clock, never wall time).
- **CRP-CYC-061** *Call protocol.* `clock()` is called: (1) once, exactly at the start of the search, after all validation and after `inputHash` is computed; (2) once for every evaluation of `stopped()` (section 8) **while `truncated` is `none`** (so: once before each start node and once before each edge examination, until a truncation is set); (3) once after the search ends. No other calls are made. The sequence of calls is observable with a scripted clock and is therefore normative for conformance (vectors with clock kind `tick` or `list`). For `{a→b, b→a}` the total is 7 calls (verified).
- **CRP-CYC-062** If the first call returns a non-finite value (NaN, ±infinity) the call fails with `MUTINY_INVALID_MONOTONIC_CLOCK` (`E:125`; vectors `clock-nan`, `clock-infinity`). Later calls are **not** validated: a NaN compares false in `clock() - start >= timeBudgetMs`, so time truncation never fires (the host is responsible for the clock).
- **CRP-CYC-063** `stats.durationMs = max(0, clock_end - clock_start)` computed in binary64 (`E:165`). A clock that goes backwards therefore gives `0` (vector `clock-list-backwards`). Hashing and ranking are outside the measured interval. If an operand is not finite (a later clock call returned NaN or an infinity), the difference is NaN, which JSON encodes as `null`; the vectors do not compare `durationMs` (CRP-CYC-031), so a consumer MUST NOT assume `durationMs` is a finite number when the host clock misbehaves (the Python reference reports `null`).
- **CRP-CYC-064** `now` (a calendar instant) and `clock` (an elapsed-time source) are independent. Implementations MUST NOT derive one from the other.

## 6. Determinism

**Status: Implemented-TS** (tests `matching.test.ts:31-37`, oracle test `tests/integration/mutiny-oracle.test.ts`; verified by vectors).

- **CRP-CYC-070** *Claim.* For identical `(edges as a set, options)`, an identical `inputHash` and any clock, the following result members are identical on every implementation and every run **provided `stats.truncated != "time"`**: `suggestions` (order, `legs`, `score`, `cycleKey`), `inputHash`, `stats.nodes`, `stats.edges`, `stats.expansions`, `stats.cyclesFound`, `stats.truncated`. Input order is irrelevant to the result (edges are sorted, section 7 step 5). Truncation by `expansions` or `results` is a deterministic prefix of the enumeration (section 8).
- **CRP-CYC-071** *Exceptions.* (a) If the search is truncated by `time`, the point of truncation depends on the clock; `suggestions`, `expansions` and `cyclesFound` are then a clock-dependent prefix and MUST NOT be compared across machines. (b) `stats.durationMs` is never deterministic. (c) Which error is reported for an input with several faults depends on input order (section 7: the first invalid edge in **input** order decides) — the verdict "error" is deterministic, the code may not be.
- **CRP-CYC-072** `inputHash` does **not** identify a result by itself: it excludes the clock, so equal `inputHash` with time truncation can give different outputs (KD-22). It does cover `now`, all four numeric options and `localPrincipal`.

## 7. Validation and graph construction

**Status: Implemented-TS** (`E:99-121`, order verified by vectors `opt-order-*`, `err-*`).

- **CRP-CYC-080** *Order of checks.* The first failing step decides the error; no partial result is ever returned. Steps are:
  1. `now` is an integer in `0..2^53-1` → else `MUTINY_INVALID_NOW`.
  2. `lmax` (default 5) integer 2..8 → `MUTINY_INVALID_LMAX`.
  3. `expansionBudget` (default 100000) integer 1..100000 → `MUTINY_INVALID_EXPANSION_BUDGET`.
  4. `timeBudgetMs` (default 250) integer 1..250 → `MUTINY_INVALID_TIME_BUDGET`.
  5. `maxSuggestions` (default 500) integer 1..500 → `MUTINY_INVALID_SUGGESTION_LIMIT`.
  6. `localPrincipal`, if not absent: an Id → else `MUTINY_INVALID_LOCAL_PRINCIPAL`.
  7. number of input edges `<= 20000` → else `MUTINY_GRAPH_TOO_LARGE` (**before** any edge is examined, vector `err-edges-before-validation`).
  8. For each edge **in input order**: identity (five Ids valid and `giverId != receiverId`) → `MUTINY_INVALID_EDGE_IDENTITY`; then money (`valueMinor` string matching the regex, `currency` matching the regex) → `MUTINY_INVALID_EDGE_MONEY`; then `distanceBucket` integer 0..4 → `MUTINY_INVALID_DISTANCE_BUCKET`; then `wantCreatedAt` integer in `0..now` (**inclusive**: `wantCreatedAt == now` is valid, `now + 1` is not) → `MUTINY_INVALID_WANT_TIMESTAMP`. The first invalid edge decides; the checks within an edge run in the order given (vectors `err-identity-before-money`, `err-money-before-bucket`, `err-bucket-before-timestamp`, `err-first-invalid-wins`).
  9. Sort edges by `(giverId, receiverId)` in UTF-16 order (section 4).
  10. Compute the node set (all givers and receivers), sorted in UTF-16 order; if it has more than 2000 members → `MUTINY_GRAPH_TOO_LARGE` (vector `err-nodes-before-dup`).
  11. If two **adjacent** sorted edges have equal `(giverId, receiverId)` → `MUTINY_DUPLICATE_DIRECTED_EDGE` (vector `err-dup-before-clock`). At most one edge per ordered pair is permitted; which of two parallel edges to keep is the **caller's** decision (admission, Annex A, keeps the smaller `JSON([listingCid, wantCid])`).
  12. Compute `inputHash` (section 11).
  13. Call `clock()` once; non-finite → `MUTINY_INVALID_MONOTONIC_CLOCK`.
- **CRP-CYC-081** *Adjacency.* After step 11 the adjacency list of party `g` is the sub-sequence of the sorted edge list whose `giverId == g`, i.e. the outgoing edges of `g` in ascending `receiverId` order. This ordering is the **neighbour visiting order** of the search.
- **CRP-CYC-082** Input that is not an array of objects, or an `options` that is not an object, is invalid. The reference crashes with an engine-specific native error (`input.map is not a function`); an implementation MUST return `MUTINY_INVALID_EDGE_IDENTITY` for a non-object edge and SHOULD reject a non-array edge list with `MUTINY_INVALID_EDGE_IDENTITY`. Such messages are not part of any contract. **Status: Proposed** (the TS reaches the same verdict, "error", through a native exception).
- **CRP-CYC-083** Empty input is valid and yields `{suggestions: [], inputHash, stats: {nodes: 0, edges: 0, expansions: 0, durationMs, cyclesFound: 0, truncated: "none"}}` (vector `empty`); a graph with no cycle is not an error (`no-cycle`).

## 8. Enumeration

**Status: Implemented-TS** (`E:126-164`; pseudocode in section 17 is complete).

**State.** `expansions = 0`, `cyclesFound = 0`, `truncated = "none"`, `candidates = []`.

**`stopped()`** (`E:130-135`):

```
stopped():
  if truncated != "none": return true               # no clock call
  if clock() - start_time >= timeBudgetMs: truncated = "time"; return true    # one clock call
  if expansions >= expansionBudget: truncated = "expansions"; return true
  return false
```

**Search** (`E:136-164`): for each `start` in the sorted node list, in order:

```
for start in nodes:
    if stopped(): break
    seen = {start}; items = {}; path = []
    visit(start)

visit(node):
    for edge in adjacency[node]:                      # ascending receiverId
        if stopped(): return
        expansions += 1                                # counts EVERY edge examination
        a. if edge.receiverId < start (UTF-16 order) or edge.inventoryItemId in items: continue
        b. if path nonempty and edge.currency != path[0].currency: continue
        c. if edge.receiverId == start:
               if path is empty: continue              # unreachable: no self edges
               ring = path + [edge]
               cyclesFound += 1                        # BEFORE the filters below
               if any leg i of ring has receiverOfferingListingCid present
                  and != ring[(i+1) mod n].listingCid: continue
               if localPrincipal present and localPrincipal not in seen: continue
               candidates.append({legs: ring, score: score(ring), orderKey: JCS(ring)})
               if len(candidates) >= 500: truncated = "results"; return
        d. else if len(path) + 1 < lmax and edge.receiverId not in seen:
               seen.add(edge.receiverId); items.add(edge.inventoryItemId); path.push(edge)
               visit(edge.receiverId)
               path.pop(); items.remove(edge.inventoryItemId); seen.remove(edge.receiverId)
```

- **CRP-CYC-090** *Each elementary cycle is found exactly once*, from its smallest giver (rule a prunes every edge into a node smaller than `start`, so `start` is the minimum of the ring; the rotation of the ring in `legs` is therefore already canonical). A ring is a sequence of distinct givers, distinct items, a single currency (the currency of `path[0]`, which also constrains the closing edge), length `2..lmax` (`len(path)+1 < lmax` before pushing means the closing edge makes length `<= lmax`).
- **CRP-CYC-091** *Expansion counting.* `expansions` counts **edge examinations** (iterations of the inner loop that passed `stopped()`), including edges skipped by rules a/b/c/d. It is not a node count. A budget of `N` yields exactly `N` expansions when the search is truncated by `expansions` (budget 2 gives 2; vectors `budget-*`).
- **CRP-CYC-092** *`cyclesFound`* counts every closing-edge hit that reaches rule c after `path` is non-empty, **before** the `receiverOfferingListingCid` and `localPrincipal` filters. Rings rejected by those filters still consume expansions and count (vectors `filtered-cycles-count`, `lp-*`). Discarded rings still occupy budget: with `localPrincipal` set the engine enumerates the whole graph and discards rings not containing it (it does not root the search at `localPrincipal`; the module spec's "rooted at the local principal" is Spec-only, KD-17).
- **CRP-CYC-093** *Time precedence.* In `stopped()` the time check precedes the expansions check. With `timeBudgetMs=1`, `expansionBudget=1` and a clock that has advanced past 1 ms at the first `stopped()` evaluation the result is `truncated = "time"` with `expansions = 0` (vector `time-before-expansions`).
- **CRP-CYC-094** *Truncation causes.* `truncated` is the **first** cause set; later causes never overwrite it. `none` means no cause was set. After a cause is set `stopped()` returns true without calling the clock and the search unwinds (still running the `path.pop` bookkeeping, which has no effect on the result).
- **CRP-CYC-095** *The exact-budget quirk (false `expansions` truncation).* `stopped()` is also evaluated once before each **start node**. If the search has performed exactly `expansionBudget` expansions and at least one start node remains (even one that has no outgoing edge or is a mere receiver), that evaluation sets `truncated = "expansions"` although the enumeration was complete. Example: edges `a→b, b→a, b→c` (nodes a,b,c; the full search needs 5 expansions): budgets 3, 4 and 5 all give `truncated = "expansions"` with `expansions` equal to the budget (for 5 nothing was cut at all: the false case; for 3 and 4 only work that cannot yield a further ring was left), budgets 6 and 7 give `truncated = "none"` with `expansions = 5` (vectors `trailing-budget3..7`). Implementations MUST reproduce this: the flag means "the budget was reached before the loop over start nodes finished", not "results were lost". (Informative: KD-32.)
- **CRP-CYC-096** *Candidate cap.* The 500th retained candidate sets `truncated = "results"` immediately (even if that was the last cycle that exists) and ends the search. Candidates filtered out by rule c do not count towards the 500. The cap is independent of `maxSuggestions` (vectors `dense20`, `dense8`: 20 fully connected nodes with the default `lmax` give `cyclesFound = 500`, `truncated = "results"`).
- **CRP-CYC-097** Search recursion depth is at most `lmax <= 8`; implementations MAY use an explicit stack but MUST visit edges in the same order and evaluate `stopped()` at the same points (CRP-CYC-061).
- **CRP-CYC-098** *No pruning.* The reference does **not** restrict the search to strongly connected components, does not use reverse-reachability or depth pruning, and does not partition by region (KD-17). An implementation that prunes produces different `expansions` and `truncated` values and is non-conformant to CC-6a; pruning that provably changes neither the candidate sequence nor the counters is allowed.

## 9. Canonical ring

**Status: Implemented-TS** (`E:60-77`).

`canonical_ring(legs)` validates a ring given by the caller (it is also used by the proposal layer) and returns it rotated so that the smallest `giverId` is first:

```
canonical_ring(legs):
  n = len(legs); require 2 <= n <= 8                     -> MUTINY_INVALID_RING_LENGTH
  first = 0; parties = {}; items = {}
  for i in 0..n-1:
      leg = legs[i]
      validate_edge(leg, now = 2^53-1)                    # identity, money, bucket, timestamp as in 7.8
      next = legs[(i+1) mod n]                            # read unvalidated
      if leg.receiverId != next.giverId or leg.giverId in parties or leg.inventoryItemId in items:
          -> MUTINY_INVALID_ELEMENTARY_RING
      if leg.receiverOfferingListingCid present and != next.listingCid: -> MUTINY_WANT_OFFER_MISMATCH
      parties.add(leg.giverId); items.add(leg.inventoryItemId)
      if leg.giverId < legs[first].giverId (UTF-16 order): first = i
  return copies of legs[first:] + legs[:first]
```

- **CRP-CYC-100** The checks run **leg by leg**: leg `i` is completely validated (edge fields, ring structure, offer match) before leg `i+1` is looked at, so a ring-structure error at an earlier leg precedes an edge-field error at a later leg (vectors `ring-err-edge-before-ring`, `ring-err-ring-before-later-edge`).
- **CRP-CYC-101** `canonical_ring` does **not** check that all legs share one currency (the search does, rule b); `[CAD, USD]` rings are accepted (vector `ring-currency-mixed-ok`, KD-33). It validates edges against `now = 2^53-1`, so any `wantCreatedAt` up to 2^53-1 is accepted. The direction of the ring is preserved (reversing a ring gives a different ring and key).
- **CRP-CYC-102** The returned legs are copies; rotation by `first` is the only reordering.
- **CRP-CYC-103** `next` may be unvalidated at the moment it is read; if it is not an object the reference raises a native `TypeError`. Implementations MUST return an error (any of the codes above; recommended `MUTINY_INVALID_EDGE_IDENTITY`).

## 10. Scoring, ranking, selection

**Status: Implemented-TS** (`E:86-97,167-177`).

### 10.1 Score

For a ring `legs` of length `n` and the options' `now`:

```
score(legs):
  imbalance = 0
  for i in 0..n-1:
      out = int(legs[i].valueMinor)                       # arbitrary-precision integer
      inc = int(legs[(i-1) mod n].valueMinor)             # value received by the giver of leg i
      mx  = max(out, inc);  diff = |out - inc|
      gap = 0 if mx == 0 else (diff * 1000 + mx - 1) // mx      # ceiling of diff*1000/mx
      imbalance = max(imbalance, gap)
  participants       = n
  imbalancePermille  = imbalance                           # 0..1000
  maxDistanceBucket  = max(leg.distanceBucket)
  oldestWantAgeDays  = (now - min(leg.wantCreatedAt)) // 86400000   # integer division, >= 0
```

- **CRP-CYC-110** The arithmetic is **exact integer arithmetic** on decimal strings of up to 30 digits: `diff * 1000` reaches 33 digits, so a 128-bit unsigned integer (about 3.4e38) is sufficient, and 64-bit is not; binary floating point MUST NOT be used. Verified known values: `100` vs `91` gives 90 (`ceil(9000/100)`); `0` vs `0` gives 0; `0` vs `1` gives 1000; `10^30-1` vs `1` gives 1000.
- **CRP-CYC-111** `imbalancePermille` is the **worst** per-party relative gap (relative to the larger of the two values), so it is symmetric and lies in `0..1000`. It only ranks; it never excludes (no tolerance filter, KD-24).
- **CRP-CYC-112** `oldestWantAgeDays` is non-negative because `wantCreatedAt <= now` is validated. For `canonical_ring` callers `now` is not supplied and no score is computed.

### 10.2 Ranking

After the search, each candidate gets `cycleKey = base64url(SHA-256(UTF-8(orderKey)))` (section 12) where `orderKey = JCS(ring)`. Candidates are sorted with this comparator (all comparisons on integers or ASCII strings; the keys are unique so stability is irrelevant):

1. `participants` **descending** (longer rings first);
2. `ceil(imbalancePermille / 10)` **ascending** (a 10-permille quantum: `(imbalancePermille + 9) // 10`; so 0 → 0, 1..10 → 1, 11..20 → 2);
3. `maxDistanceBucket` ascending;
4. `oldestWantAgeDays` **descending** (older wants first);
5. `cycleKey` ascending, compared as ASCII text (CRP-CYC-052), **not** as raw digest bytes.

- **CRP-CYC-120** The ranking tuple above is normative. Two candidates that differ only in `imbalancePermille` inside one quantum are ordered by the later keys.

### 10.3 Greedy disjoint selection

```
selected = []; used_parties = {}; used_items = {}
for c in ranked:
    if any(leg.giverId in used_parties or leg.inventoryItemId in used_items for leg in c.legs): continue
    selected.append(c); mark every leg.giverId and leg.inventoryItemId as used
    if len(selected) == maxSuggestions: break
return selected                                            # in selection order
```

- **CRP-CYC-121** The output order is the selection order (which is the ranking order restricted to the selected). The result is **not** an optimal packing (maximum-weight cycle packing is NP-hard for cycle length >= 3, ADR-0005); greedy selection from a possibly truncated candidate set can omit better or additional disjoint cycles. Two suggestions never share a giver or an item. Because every participant of a ring is a giver, they never share a participant.
- **CRP-CYC-122** *Currency.* A ring has one currency (rule b); the engine performs no currency conversion and imbalance compares raw minor-unit integers of that one currency. Compensation legs, tolerance and per-participant thresholds do not exist (Annex B).

## 11. `cycleKey` and `inputHash`: exact bytes

**Status: Implemented-TS** (`E:78-85,122`, `K:2-38`).

**Canonical JSON text.** All hashed texts are produced by the kernel `canonicalJson`, which on the value domain used here (objects, arrays, strings, booleans, `null`, safe integers) is exactly RFC 8785 JCS (CRP-SER-020..023, KD-03): no whitespace; object members sorted by name in **UTF-16 code unit order**; strings with the minimal escapes of CRP-SER-021 (`\" \\ \b \t \n \f \r`, other controls as `\u00xx` lower-case hex, nothing else escaped, DEL and U+2028/2029 literal); integers as plain decimal digits (no exponent: all numbers here are safe integers); members whose value is absent are omitted.

**Digest.** `digest(text) = base64url_nopad(SHA-256(UTF-8(text)))`: the 32 SHA-256 bytes encoded with the alphabet of RFC 4648 §5, no padding, giving 43 characters (CRP-SER-030).

- **CRP-CYC-130** `cycleKey(ring) = digest(JCS(canonical_ring(ring)))`, where `JCS` is applied to the **array of whole leg objects** (every member of every leg, including `valueMinor`, `distanceBucket`, `wantCreatedAt`, `listingCid`, `wantCid` and `receiverOfferingListingCid` when present). It is invariant under rotation of the input ring, sensitive to direction, and **changes whenever any member of any leg changes** (KD-20). The array order is the canonical rotation. Worked example (vector `key-ab`): ring `a→b`, `b→a` with all values `100`, currency `CAD`, `distanceBucket 0`, `wantCreatedAt 1999913600000`:

```
[{"currency":"CAD","distanceBucket":0,"giverId":"a","inventoryItemId":"item:a","listingCid":"listing:a","receiverId":"b","valueMinor":"100","wantCid":"want:b","wantCreatedAt":1999913600000},{"currency":"CAD","distanceBucket":0,"giverId":"b","inventoryItemId":"item:b","listingCid":"listing:b","receiverId":"a","valueMinor":"100","wantCid":"want:a","wantCreatedAt":1999913600000}]
```

SHA-256 = `ec9db5eb7f26e1e0399a604f3531cf66f46582c413b312aae4a39d0784c9dd4f`, `cycleKey` = `7J21638m4eA5mmBPNTHPZvRlgsQTsxKq5KOdB4TJ3U8`.
- **CRP-CYC-131** `inputHash = digest(JCS(H))` with `H = {edges, now, localPrincipal, lmax, expansionBudget, timeBudgetMs, maxSuggestions}` where `edges` is the **sorted** (by `(giverId, receiverId)`, section 7 step 9) array of the validated edge copies (every member as received, including `receiverOfferingListingCid` if present), `now` the integer, `localPrincipal` the string or JSON `null` when absent, and the four numeric options with defaults resolved. The node list and the clock are **not** included. Member order in the text is the JCS order: `edges`, `expansionBudget`, `lmax`, `localPrincipal`, `maxSuggestions`, `now`, `timeBudgetMs`. It is computed **after** the duplicate check and **before** the search. Worked example (vector `ring2-lmax8`: two edges `party-0→party-1`, `party-1→party-0`, `lmax 8`, `now 2000000000000`):

```
{"edges":[{"currency":"CAD","distanceBucket":0,"giverId":"party-0","inventoryItemId":"item:party-0","listingCid":"listing:party-0","receiverId":"party-1","valueMinor":"100","wantCid":"want:party-1","wantCreatedAt":1999913600000},{"currency":"CAD","distanceBucket":0,"giverId":"party-1","inventoryItemId":"item:party-1","listingCid":"listing:party-1","receiverId":"party-0","valueMinor":"100","wantCid":"want:party-0","wantCreatedAt":1999913600000}],"expansionBudget":100000,"lmax":8,"localPrincipal":null,"maxSuggestions":500,"now":2000000000000,"timeBudgetMs":250}
```

(565 bytes) `inputHash` = `kC3d3Gf-7Pp9W-wZjO4wRTwOy9Y8SHXTsC6VBcHcHdY`. Known answer for a large graph: LCG seed 42, 1000 nodes, 5000 edges (generator of `packages/mutiny/benchmark.ts`, vector `known-answer`): `kH-jkwCOzBUflsaqyt14kQqXI1GjYo6iHx0X8N36vOY`.
- **CRP-CYC-132** Hashing is performed **only on bounded data** (at most 500 candidate texts plus one input text) and **after** enumeration (`E:166`); implementations MUST NOT hash inside the budgeted search (the clock interval would include it).
- **CRP-CYC-133** The ring text hashed in `cycleKey` is exactly the ring the search found (`E:153` uses `JCS(ring)` of the legs in search order, whose rotation is canonical by CRP-CYC-090) and equals `JCS(canonical_ring(ring))`.
- **CRP-CYC-134** Neither hash is a commitment to anything signed: they bind no listing or want content other than the fields present in the edges (`listingCid`, `wantCid` are opaque ids here); equality of hashes proves equality of the hashed edge data only.

## 12. Error model

**Status: Implemented-TS (condition and message), Proposed (code names).**

The reference reports every failure as a native `TypeError` (invalid argument or data) or `RangeError` (size) with a fixed message string; the tests assert message substrings and no structured code exists (`E:52,55-59,64,71-72,101-125`; the worker maps any throw to the opaque `MATCH_FAILED`, KD-27). Stable protocol codes are catalogued in `protocol/schemas/error-codes.json`, section `matching` (each entry cites the TS message in `tsMessage`):

| Code | TS class / message | Step |
|---|---|---|
| `MUTINY_INVALID_NOW` | TypeError `Invalid now` | 7.1 |
| `MUTINY_INVALID_LMAX` | TypeError `Invalid lmax` | 7.2 |
| `MUTINY_INVALID_EXPANSION_BUDGET` | TypeError `Invalid expansion budget` | 7.3 |
| `MUTINY_INVALID_TIME_BUDGET` | TypeError `Invalid time budget` | 7.4 |
| `MUTINY_INVALID_SUGGESTION_LIMIT` | TypeError `Invalid suggestion limit` | 7.5 |
| `MUTINY_INVALID_LOCAL_PRINCIPAL` | TypeError `Invalid local principal` | 7.6 |
| `MUTINY_GRAPH_TOO_LARGE` | RangeError `MUTINY_GRAPH_TOO_LARGE` | 7.7, 7.10 |
| `MUTINY_INVALID_EDGE_IDENTITY` | TypeError `Invalid edge identity` | 7.8 |
| `MUTINY_INVALID_EDGE_MONEY` | TypeError `Invalid edge money` | 7.8 |
| `MUTINY_INVALID_DISTANCE_BUCKET` | TypeError `Invalid distance bucket` | 7.8 |
| `MUTINY_INVALID_WANT_TIMESTAMP` | TypeError `Invalid want timestamp` | 7.8 |
| `MUTINY_DUPLICATE_DIRECTED_EDGE` | TypeError `Duplicate directed edge` | 7.11 |
| `MUTINY_INVALID_MONOTONIC_CLOCK` | TypeError `Invalid monotonic clock` | 7.13 |
| `MUTINY_INVALID_RING_LENGTH` | TypeError `Invalid ring length` | section 9 |
| `MUTINY_INVALID_ELEMENTARY_RING` | TypeError `Invalid elementary directed ring` | section 9 |
| `MUTINY_WANT_OFFER_MISMATCH` | TypeError `Want offer does not match next leg` | section 9 |

- **CRP-CYC-140** An implementation MUST report each failure with the code of its row, SHOULD also expose the TS class and message for differential testing, and MUST NOT return a partial result with an error. Within the engine and the admission step only two code names exist verbatim in the TS source: `MUTINY_GRAPH_TOO_LARGE` (`E:109,113`, `A:46`) and `MUTINY_MATCHING_NOT_ENABLED` (`A:45`, thrown by admission, never by the engine); every other engine code name is Proposed, and the TS engine reports those failures as native `TypeError`/`RangeError` messages (OD-18 in `OWNER-DECISIONS.md`). `MUTINY_GRAPH_TOO_LARGE` has HTTP status 422 in the module spec, while the Rust crate `classrupted-matching` maps it to the common code `PAYLOAD_TOO_LARGE` (413); the catalogue records the module-spec value and `rustCommonCode` (OD-18). All codes are deterministic and not retryable. HTTP status for HTTP bindings is in the catalogue (all 422 except `MUTINY_INVALID_MONOTONIC_CLOCK` 412).
- **CRP-CYC-141** Running out of a budget is **not** an error: the result is returned with `stats.truncated` set (`expansions`, `time`, `results`). A graph above the size limits **is** an error, not a truncation (the planning documents' `graph_cap` truncation does not exist, KD-18).
- **CRP-CYC-141a** `MUTINY_INTERNAL` (Proposed, HTTP 500) is reserved for a failure of the implementation itself, such as an unexpected failure to canonicalize already validated data; it has no TS counterpart and is unreachable for validated input.
- **CRP-CYC-142** The module-spec codes `MUTINY_LMAX_INVALID`, `MUTINY_EDGE_INVALID`, `MUTINY_RUN_IN_PROGRESS`, `MUTINY_PROFILE_NOT_ELIGIBLE`, `MUTINY_SUGGESTION_UNVERIFIED`, `MUTINY_RING_KEY_LINKED` and `RATE_LIMITED` are command-layer concerns of the planning documents; they are catalogued as Spec-only and are not produced by the engine (KD-27). The module-spec code `MUTINY_MATCHING_NOT_ENABLED` is the exception: it is **Implemented-TS** in the admission step (`A:45`, catalogue stage `admission`, Annex A) and is not an engine error. The catalogue records which engine code each module-spec code corresponds to (`relatedSpecCode`).

## 13. Resource consumption and attack surface

**Status: Implemented-TS (limits), informative (estimates).**

- **CRP-CYC-150** *Time.* Validation and sorting are `O(E log E)` id comparisons (`E <= 20000`, each comparison up to 512 units). The search performs at most `expansionBudget <= 100000` edge examinations, each `O(1)` set/map operations on ids plus a score computation `O(lmax)` per found ring; at most 500 rings are scored and hashed. Wall time is additionally bounded by `timeBudgetMs <= 250` of **search** time (the interval excludes validation, sorting, hashing, ranking). The module spec's "250 ms" target is therefore not a bound on the whole call (README of `mutiny`: no whole-run claim).
- **CRP-CYC-151** *Memory.* `O(E + N + 500 * lmax)` plus the recursion stack `<= 8`. Worst-case id text: `20000 edges * 5 ids * 512 units` is about 51 million UTF-16 units (about 100 MB in UTF-16, up to about 154 MB as UTF-8 text); the engine imposes no byte limit. A host MUST bound the serialized input before calling (the PWA matching worker rejects inputs above 32 MiB, `apps/pwa/src/matching-worker-protocol.ts`, informative). No whole-run memory or mobile latency claim is made (README of `mutiny`).
- **CRP-CYC-152** *Adversarial inputs.* (a) Dense graphs exhaust `expansionBudget` or the 500-candidate cap in tens of milliseconds: truncation, not failure; rings of the smallest start nodes are enumerated first, so a hostile participant with a small id can crowd out others' rings but cannot make the search exceed its budgets. (b) A hostile edge with an unsupported money domain makes the **whole** call fail (`MUTINY_INVALID_EDGE_MONEY`): admission accepts currencies of 3 to 10 characters and amounts of up to 78 digits while the engine accepts 3 letters and 30 digits (Annex A, KD-34). (c) Sybil rings: the engine has no trust panel; every participant is just an id. (d) Id strings are untrusted display data and MUST NOT be interpreted.
- **CRP-CYC-153** The engine MUST NOT log or persist edges or results; they reveal who wants what from whom (CR-PROTO-0007 privacy; the planning documents classify rings as P2).

## 14. Security and privacy

**Status: informative, with Proposed requirements.**

- **CRP-CYC-160** *Trust boundary.* Edges MUST come from admission over verified statements (Annex A) in the same trust domain as the caller. The engine trusts its input (no signatures); an implementation exposing it to unauthenticated edges has no security property. A **relay** computing rings for others is out of scope (Spec-only, `compute_public`); a ring received from elsewhere MUST be re-derived locally before it is shown as "rechecked".
- **CRP-CYC-161** *Fail closed.* Any invalid input fails the whole call (no partial acceptance), which makes a single poisoned edge a denial-of-service vector against a user's run (KD-34). Hosts SHOULD validate admission output against the engine's domain before the call and drop the offending edge rather than the run. **Status: Proposed.**
- **CRP-CYC-162** The result discloses the full set of rings including values and want ages to the local user. It MUST NOT be forwarded to ring participants without their consent (planning documents: "signed files exposing cycle composition must stay under explicit participant-controlled exchange").
- **CRP-CYC-163** `inputHash` and `cycleKey` are not secrets and not authenticators; they let a user detect that two runs saw the same input or the same ring.

## 15. Conformance vectors

**Status: informative.** `protocol/test-vectors/matching/cycle-discovery.json` (804 cases: 750 `discover`, 34 `canonicalRing`, 20 `cycleKey`) is generated by `protocol/tools/vectorgen/mutiny/gen-cycle-vectors.mjs` from the TS engine. Case shape: `{id, covers[], input:{op, ...}, expect:{result}|{error:{type,message}}}`. Large graphs are described, not inlined: `edges` may be an object `{topology, template, extra?}` with `topology.kind` one of `disjoint-pairs {count}`, `circulant {nodes, offsets}`, `lcg {seed, nodes, edges}`; the expansion is defined in the generator header and re-implemented by the reference. Clock descriptors: `zero` (always 0), `tick {step}` (returns 0, step, 2·step, … i.e. `t += step` returning the old value), `list {values}` (returns `values[min(i, len-1)]` on call `i`), `nan`, `infinity`. A conforming run compares `suggestions`, `inputHash` and `stats` except `durationMs` for results, and error type and message for errors (a Rust implementation compares its code against the `tsMessage` mapping of section 12).

## 16. Known divergences

**Status: informative.** Numbering continues CR-PROTO-0001..0008 (KD-01..KD-16). "Spec" = module spec `02_LocalMutiny/02_cycle_matching/mod_n/module.spec.yaml` (and ADR-0005); "Code" = TS reference (normative for Implemented-TS parts).

| ID | Item | Planning document (Spec) | Code (this spec) | Resolution |
|---|---|---|---|---|
| KD-17 | Search algorithm | "Johnson-style DFS ... restricted to SCC", reverse-BFS depth pruning `depth+d(v) > Lmax`; relay/vault "rooted at the local principal" | Plain DFS from every node with start-minimality; no SCC, no pruning, no rooting; `localPrincipal` only filters after enumeration (`E:136-164`) | Code normative (CRP-CYC-092, -098). Pruning would change `expansions`/`truncated`: Proposed profile only |
| KD-18 | `truncated` enum | `none \| expansions \| time \| graph_cap` | `none \| expansions \| time \| results`; oversize graph throws | CRP-CYC-141 |
| KD-19 | `inputHash` | `sha256` of JCS(sorted nodes, sorted edges, parameters) | `digest(JCS({edges (sorted), now, localPrincipal\|null, lmax, expansionBudget, timeBudgetMs, maxSuggestions}))`; no node list; includes `now` and both budgets; base64url not `sha256-hex` | CRP-CYC-131 |
| KD-20 | `cycleKey` | sha256 of JCS of the ring with legs `{listingId, listingCid, variantId?, wantCid, indicativeValue, ...}` | `digest(JCS(legs))` over whole edge objects incl. value, distance bucket, want time: the key changes when any of them changes; a re-priced identical cycle is a different key | CRP-CYC-130; OD-21 (key stability) |
| KD-21 | Suggestion shape | `CycleSuggestion` with `id, tenantId, runId, mode, length, settlementCurrency, rank, status, trust, keyLinked, projectionAsOf, expiresAt, ...` | `{cycleKey, legs, score}` only (`E:32-36`); no expiry, status, trust, rank | Annex B |
| KD-22 | Determinism claim | "equal inputHash must give equal output; only the time budget shortens the search" | `inputHash` includes `timeBudgetMs`; `durationMs` is wall time; a time-truncated run differs between machines | CRP-CYC-070..072; OD-19 |
| KD-23 | Id length unit | Spec: "did"; ADR-0005 silent | Engine counts UTF-16 units (512). The BlindMatch matcher counts **Unicode code points** (zod 4.6.7, CR-PROTO-0005 KD-36) | Per-component; OD-22 |
| KD-24 | Score | "minus relative value imbalance"; MNY-5 tolerance 5 %; compensation within 250 permille | Quantized `ceil(permille/10)` ranking only; no tolerance, no exclusion, no compensation | CRP-CYC-111; Annex B; OD-24 |
| KD-25 | Edge admission rules | V03 matching profiles, V05 category/condition/budget, V06 real cell distance, V11 trust history | Alpha: exact-item wants, distance `0` or `4` only (Annex A) | Annex A/B |
| KD-26 | Operational features | rate limit (6 runs/h), Web Locks mutex, 24 h suggestion expiry, 30-day dismissal, persistence, tenant `maxCycleLength` 3..6 | Not in the package (README "Remaining work") | Spec-only |
| KD-27 | Error codes | `MUTINY_LMAX_INVALID`, `MUTINY_EDGE_INVALID`, `RATE_LIMITED`, ... as structured codes | Native `TypeError`/`RangeError` messages; the worker maps every throw to `MATCH_FAILED` (`apps/pwa/src/matching-worker-protocol.ts`) | CRP-CYC-140, catalogue |
| KD-28 | Graph caps | "≤ 2000 nodes and ≤ 20000 edges **after partitioning by L1 cell**" (`graph_cap`) | Rejected with `MUTINY_GRAPH_TOO_LARGE` before any partitioning; no partition exists | CRP-CYC-141 |
| KD-29 | Code location | `packages/mutiny/src/cycle_matching/n/index.ts` | `packages/mutiny/src/cycle_matching/index.ts` | none |
| KD-30 | Unknown edge members | n/a | Accepted, copied to output, hashed (verified) | CRP-CYC-012 Proposed strict (MUST reject); OD-20 |
| KD-31 | Types of optional/JS-coerced members | n/a | `receiverOfferingListingCid` any type accepted; `currency` array `["CAD"]` accepted by regex coercion; `null` option = default for four options, error for `localPrincipal` | CRP-CYC-013, -014, -020 Proposed strict |
| KD-32 | "Budget exhausted" semantics | "the run is marked truncated and returns the deterministic prefix" | `expansions` truncation is also set when the budget equals the work needed and only start-node checks remain | CRP-CYC-095 (quirk preserved) |
| KD-33 | `canonicalRing` currency / time | `settlementCurrency` single currency invariant | `canonical_ring`/`cycle_key` accept mixed currencies and validate with `now = 2^53-1` | CRP-CYC-101 |
| KD-34 | Admission vs engine money domain | Money = amount ≤ 78 digits, currency 3..10 `[A-Z0-9]` (CTR-MNY-001) | Engine accepts ≤ 30 digits and exactly 3 letters; an admitted edge outside that domain makes the whole run fail (by inspection of `A:110,113` and kernel `schemas.ts:50-51`; not exercised by tests) | CRP-CYC-152/161; Annex A; OD-26 |
| KD-35 | Node order | ADR-0005 "UUIDv7 ascending node order" | UTF-16 order of the principal id strings (DIDs are `did:key`, not UUIDv7) | CRP-CYC-050 |

## 17. Reference pseudocode (complete)

**Status: Implemented-TS.** Python-like; `<` on strings is UTF-16 code unit order; `ceil_div(a,b) = (a + b - 1) // b`; `int()` is arbitrary precision; `JCS` and `digest` as in section 11.

```python
def discover_cycles(edges_in, opts, clock):
    now = opts["now"]
    req_int(now, 0, 2**53 - 1, "MUTINY_INVALID_NOW")
    lmax   = dflt(opts.get("lmax"), 5);              req_int(lmax, 2, 8, "MUTINY_INVALID_LMAX")
    budget = dflt(opts.get("expansionBudget"), 100000); req_int(budget, 1, 100000, "MUTINY_INVALID_EXPANSION_BUDGET")
    tbud   = dflt(opts.get("timeBudgetMs"), 250);    req_int(tbud, 1, 250, "MUTINY_INVALID_TIME_BUDGET")
    maxsug = dflt(opts.get("maxSuggestions"), 500);  req_int(maxsug, 1, 500, "MUTINY_INVALID_SUGGESTION_LIMIT")
    lp = opts.get("localPrincipal", ABSENT)          # JSON null is NOT absent here
    if lp is not ABSENT and not is_id(lp): fail("MUTINY_INVALID_LOCAL_PRINCIPAL")
    if len(edges_in) > 20000: fail("MUTINY_GRAPH_TOO_LARGE")
    edges = []
    for e in edges_in:                               # input order decides which error
        validate_edge(e, now); edges.append(copy(e))
    edges.sort(key=lambda e: (utf16(e.giverId), utf16(e.receiverId)))
    nodes = sorted(set(giver and receiver ids), key=utf16)
    if len(nodes) > 2000: fail("MUTINY_GRAPH_TOO_LARGE")
    adj = {}
    for i, e in enumerate(edges):
        if i > 0 and edges[i-1].giverId == e.giverId and edges[i-1].receiverId == e.receiverId:
            fail("MUTINY_DUPLICATE_DIRECTED_EDGE")
        adj.setdefault(e.giverId, []).append(e)
    input_hash = digest(JCS({"edges": edges, "now": now, "localPrincipal": None if lp is ABSENT else lp,
                             "lmax": lmax, "expansionBudget": budget, "timeBudgetMs": tbud, "maxSuggestions": maxsug}))
    t0 = clock()
    if not finite(t0): fail("MUTINY_INVALID_MONOTONIC_CLOCK")
    expansions = cycles_found = 0; truncated = "none"; cands = []
    # stopped(), visit(): section 8
    for start in nodes:
        if stopped(): break
        seen = {start}; items = set(); path = []
        visit(start)
    duration = max(0, clock() - t0)
    for c in cands: c.cycleKey = digest(c.orderKey)
    cands.sort(key=lambda c: (-c.score.participants, ceil_div(c.score.imbalancePermille, 10),
                              c.score.maxDistanceBucket, -c.score.oldestWantAgeDays, utf16(c.cycleKey)))
    selected = []; up = set(); ui = set()
    for c in cands:
        if any(l.giverId in up or l.inventoryItemId in ui for l in c.legs): continue
        selected.append({"cycleKey": c.cycleKey, "legs": c.legs, "score": c.score})
        for l in c.legs: up.add(l.giverId); ui.add(l.inventoryItemId)
        if len(selected) == maxsug: break
    return {"suggestions": selected, "inputHash": input_hash,
            "stats": {"nodes": len(nodes), "edges": len(edges), "expansions": expansions,
                      "durationMs": duration, "cyclesFound": cycles_found, "truncated": truncated}}

def validate_edge(e, now):                           # order of 7.8
    if not all(is_id(e[k]) for k in ("giverId","receiverId","inventoryItemId","listingCid","wantCid")) or e.giverId == e.receiverId:
        fail("MUTINY_INVALID_EDGE_IDENTITY")
    if not (is_str(e.valueMinor) and fullmatch(r"(0|[1-9][0-9]{0,29})", e.valueMinor)
            and is_str(e.currency) and fullmatch(r"[A-Z]{3}", e.currency)): fail("MUTINY_INVALID_EDGE_MONEY")
    req_int(e.distanceBucket, 0, 4, "MUTINY_INVALID_DISTANCE_BUCKET")
    req_int(e.wantCreatedAt, 0, now, "MUTINY_INVALID_WANT_TIMESTAMP")

def is_id(s): return is_str(s) and 1 <= utf16_length(s) <= 512
```

`fullmatch` is an anchored whole-string match: a trailing newline does **not** match (`"100\n"` is invalid, verified; JavaScript `$` without the multiline flag, unlike Python `re.match(...$)`). The ASCII classes `[0-9]` and `[A-Z]` do not match other scripts' digits or letters.

## 18. Independent verification

**Status: informative (evidence, not a normative rule).** `protocol/conformance/reference-python/discover_cycles.py` was written from this text only (stdlib; no TS logic copied). Result of `python3 -B protocol/conformance/reference-python/run_vectors.py` against the 804 TS-generated cases of `protocol/test-vectors/matching/cycle-discovery.json`: 804 of 804 agree (34 `canonicalRing`, 20 `cycleKey`, 750 `discover`, of which 87 are error cases compared by TS class and message through the catalogue). The 20 cases of `protocol/conformance/reference-python/supplement/cycle-supplement.json` (accept side of the 512-unit id bound and other inputs the vectors lack, generated by running the TS code) all agree except the one marked `knownDivergence` that differs from TS on purpose (`supp-currency-array-coerced`, KD-31); the other (`supp-unknown-edge-member`, KD-30) agrees with TS because the reference's default is the TS-compatible non-strict mode (CRP-CYC-012). `python3 -B protocol/conformance/reference-python/mutation_check.py` applies 10 single-rule mutants to the cycle reference (rank quantum, UTF-16 order, budget order, 500 cap, `cyclesFound` placement, `null` principal, currency rule, item reuse, greedy selection, budget off by one): all 10 are killed, one of them (`localPrincipal: null` treated as absent) only by the supplement because no committed vector carries it. Limits: the same author wrote this text and the reference, so the reference shares that author's reading of the TS engine; the vectors come from the TS engine, so agreement shows that the text reproduces TS behaviour on those inputs, not that the behaviour is right; the reference was written after the pseudocode of section 17 existed. Every disagreement discovered while writing it was either a defect of this specification (fixed here) or a TS quirk (recorded as a `KD`).

## Annex A. Edge admission (informative; Implemented-TS in the app, not CC-6a)

`admitSignedGraph(listings, wants, options)` (`A:44-123`) turns verified signed statements into edges. It exists so that edge fields have a defined origin; it is **not** specified normatively here (it depends on envelope verification, CR-PROTO-0003, and discovery schemas).

1. Guard `A:45`: `now` is a safe integer `>= 0`, `localPrincipal` is truthy and `optedIn === true`, else `MUTINY_MATCHING_NOT_ENABLED`; more than 4000 listing or 20000 want statements → `MUTINY_GRAPH_TOO_LARGE` (`A:46`); `maxDistanceBucket` default 4, integer 0..4.
2. Every listing/want envelope is verified (`verifyEnvelope`, `now`). Listings: type `classrup.bazaar.listing/v1` (tombstones `classrup.alpha.tombstone/v1` are collected); payload schema `publicListingSchema` with `ownerId == envelope.author`; forks (same `(owner, listing, revision)` with different `cid`) exclude the listing; the head is the maximum revision; tombstones (author-bound) remove revisions up to their declared revision.
3. A listing is *usable* (`A:81-89`) iff not forked, not conflicted at head, head `cid` equals the envelope, revision above the tombstone, `0 <= now - createdAt <= 30 days`, `expiresAt > now`, `barterOptIn`, `availability == available`, `kind != wanted`, has a `value`, owner not blocked, and (`includeUnknownIdentities` or owner is the local principal or a known owner).
4. Wants (`classrup.alpha.want/v1`, payload exactly `{offeringListingCid, requestedListingCid, expiresAt}`, `A:31-38`) are deduplicated by `cid`. A want whose *offered* listing exists but has another author **throws** (`A:104`, whole run fails); a missing offered or requested listing is `rejected++`. A want is rejected (counted, not thrown) if either listing is unusable, the requested author equals the want author, the want is younger than 15 minutes or older than 30 days, its `expiresAt <= now`, the regions' first 4 characters differ, the currencies differ, or the distance bucket exceeds the limit.
5. `distanceBucket = 0` iff both region cells have 5 characters and are equal, else `4` (only 0 and 4 occur). Edge: `giverId` = requested listing owner, `receiverId` = want author (= offered listing owner), `inventoryItemId` = requested `listingId`, `listingCid` = requested envelope `cid`, `wantCid` = want `cid`, `receiverOfferingListingCid` = offered envelope `cid`, `valueMinor` = requested `value.amount`, `currency` = requested `value.currency`, `wantCreatedAt` = want `createdAt` as epoch ms (`A:113`).
6. One edge per ordered `(giver, receiver)` is kept: the smaller `JSON.stringify([listingCid, wantCid])` (`A:118`), independent of delivery order. `allEdges` retains all accepted edges for `recheckProposal` (`A:126-130`: a proposal is feasible iff every leg's canonical JSON is in the canonical-JSON set of `allEdges`).

Gap (KD-34, by inspection): admission accepts amounts up to 78 digits and currencies of 3 to 10 characters `[A-Z0-9]`, the engine only 30 digits and 3 letters; one such edge fails the whole run.

## Annex B. Planning-document features not implemented (Spec-only / Proposed)

Listed so that implementers do not infer behaviour from the module spec. None of these is a conformance target (OD-17 asks which, if any, become normative); a profile adding them MUST define its own vectors and MUST NOT change the CC-6a results above.

- *Spec-only* (module spec `02_LocalMutiny/02_cycle_matching/mod_n`): CompatibilityGraph with SCC/reverse-BFS pruning and L1 partitioning; compatibility from matching profiles, valuations, category/condition/budget (V03..V06, V11); pair distance cell to cell; tolerance MNY-5 and compensation legs (`mod_three`, `mod_four`, `mod_feasibility`, `mod_party`); `CycleSuggestion` records with `id`, `rank`, `status`, `expiresAt`, trust panel, `keyLinked`; persistence, 24 h expiry, 30-day dismissal; relay `compute_public`, tenant `maxCycleLength` 3..6, mutex, rate limits.
- *Proposed* (this document): strict edge members (CRP-CYC-012..014), non-array/non-object input errors (CRP-CYC-082), the validation of admission output before the call (CRP-CYC-161).
