# CR-PROTO-0005 — Local matching (BlindMatch `matchLocalCandidates`), intent lifecycle and exchange state machines

Spec set: ClassRupted Protocol (CR-PROTO) `0.1.0-draft`, 2026-12-16. Document status: **Draft, normative** for the sections marked Implemented-TS; sections marked Proposed or Spec-only are not conformance targets (CRP-VER-002).

## 0. Conventions

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD", "SHOULD NOT", "RECOMMENDED", "NOT RECOMMENDED", "MAY", and "OPTIONAL" in this document are to be interpreted as described in BCP 14 [RFC 2119] [RFC 8174] when, and only when, they appear in all capitals, as shown here.

Rule IDs: `CRP-LOC-NNN` (local matcher and match session), `CRP-STM-NNN` (state machines: 001..019 BlindMatch intent, 020..029 Mutiny proposal/consent/reservation). Status labels as in CR-PROTO-0001: **Implemented-TS** (verified behaviour of the TypeScript reference, the oracle for existing behaviour), **Spec-only** (planning documents, no code), **Proposed** (introduced here, needs owner acceptance). TS citations are `file:line` under `packages/`; `M` = `blindmatch/src/local_matching/matcher/index.ts`, `I` = `blindmatch/src/intents/local/index.ts`, `S` = `blindmatch/src/local_matching/session/index.ts`, `D` = `discovery/src/search/index.ts`, `K` = `kernel/src/validation/schemas.ts`, `TP` = `mutiny/src/trade_proposals/index.ts`, `TR` = `mutiny/src/trade_proposals/repository.ts`.

The reader of this document does not need the TS or Rust source. Sections 2 to 8 plus the pseudocode in section 14 are sufficient to reproduce `protocol/test-vectors/blindmatch/local-matcher.json` (603 cases; the vector layout is section 12) except where the Unicode data of the implementation differs from the pin (section 3.4); an independent Python implementation written from this text, `protocol/conformance/reference-python/local_matcher.py`, and a second, blind one, `protocol/conformance/blind/matching/local_matcher.py`, are the evidence (section 15).

Machine-readable companions: `protocol/schemas/{local-match-input,local-match-output}.schema.json`, `protocol/schemas/error-codes.json` (the four common codes used here; section `matching` for the Mutiny proposal messages), `protocol/state-machines/{blindmatch-intent,mutiny-proposal}.json` with the checker `protocol/state-machines/check_state_machine.py`, diagram `protocol/diagrams/blindmatch-intent-state.mmd`, and vectors `protocol/test-vectors/blindmatch/{local-matcher,unicode-text}.json`.

## 1. Scope, status, conformance class

**Status: Implemented-TS, feature disabled by default.** The BlindMatch packages are registered with `scope: FUTURE`, default state off, and the PWA gate is a literal constant set to `false` (`apps/pwa/src/main.ts:28`). No release is claimed. This document specifies the verified behaviour of the code so that it can be re-implemented and tested; it does not announce a feature.

- **CRP-LOC-001** *Scope.* This document specifies (a) one pure function `match_local_candidates(criteria, candidates, options)` that applies a conjunction of hard filters to at most 128 already-verified public listings and returns minimal references in a fixed order (sections 2 to 8, Implemented-TS, `M:1-123`); (b) the lifecycle of a private local intent as a state machine (section 9, Implemented-TS, `I:66-187`); (c) the pure admission rules of the match session (section 10, Implemented-TS, `S:1-142`); (d) the coordination state machine of a Mutiny exchange subject (section 11, Implemented-TS but alpha and experimental).
- **CRP-LOC-002** *No scoring.* The matcher has **no** score, rank, relevance or explanation. Its output is the subsequence of the input that satisfies every criterion and every skip rule, sorted by (`ownerId`, `listingId`). An implementation MUST NOT add ranking, truncation, partial results or per-candidate reasons. The planning documents describe scoring, bilateral and confidential matching; none of that exists (KD-45, KD-49, Annex A).
- **CRP-LOC-003** *Purity.* The function MUST NOT perform I/O, MUST NOT verify signatures, MUST NOT read ambient time (the reference time is `options.now`), MUST NOT keep state between calls and MUST NOT log, persist or transmit criteria, candidates or results. It authorizes no disclosure, hold, contact or trade.
- **CRP-LOC-004** *Conformance class.* Class **CC-6b** (local matcher) is satisfied by implementing CRP-LOC-001..089 marked Implemented-TS and reproducing every case of `local-matcher.json` (section 12), under the Unicode pin of section 3.4. The `covers` members of those cases are topic tags, not rule IDs, so a case is not individually bound to a rule; a case-to-rule table is a Proposed follow-up. Sections 9 and 10 are separate conformance targets (**CC-6c**, intent lifecycle and session admission; they have no conformance vectors; the intent lifecycle has the machine-checkable model `blindmatch-intent.json` and 819 recorded traces of the TS store, `protocol/state-machines/traces/intent-traces.json`, replayed by `check_intent_trace.py`). Section 11 is **not** a conformance target (alpha statement types, CRP-STM-020).
- **CRP-LOC-005** *Trust boundary.* The candidates are a snapshot that an adapter has **already** signature-verified (`M:67-68`: "Structural revalidation cannot establish signatures or global freshness"). The function re-checks structure and identity bindings only. A matcher that is fed unverified listings has no security property; hosts MUST NOT call it on data that did not come through envelope verification (CR-PROTO-0003) and listing admission (`D`, `validatePublicListingStatement`).

## 2. Data model

**Status: Implemented-TS** (`M:5-22`, `I:3-16`, `D:5-13`). All values are JSON values (CR-PROTO-0002). Object members are exactly as written (camelCase).

- **CRP-LOC-010** *Closed objects.* Every object type in this section is **closed**: a member not listed is invalid (`z.strictObject`), a missing required member is invalid, and a value of the wrong JSON type is invalid. A value that is an array, `null` or a scalar where an object is required is invalid. An invalid input is reported as `VALIDATION_FAILED` (section 7) unless a rule below says otherwise.
- **CRP-LOC-011** *Numbers.* A "positive integer", "integer" or "non-negative integer" is a JSON number whose mathematical value is an integer in `[-(2^53-1), 2^53-1]` and satisfies the stated bound; the token form is irrelevant (`1`, `1.0`, `1e0` are the same value, CRP-SER-008). A string, boolean, `null`, fraction or out-of-range number is invalid.

### 2.1 Named types

| Name | Domain | Notes |
|---|---|---|
| `Did` | Structurally decodable Ed25519 `did:key` (`CRP-DID-002`): string matching `^did:key:z[1-9A-HJ-NP-Za-km-z]{46,48}$` whose base58btc payload decodes canonically (round-trip identical, no extraneous leading `1`s) to the 34-byte multicodec `0xED 0x01 \|\| 32-byte Ed25519 public key` (always 56 ASCII characters `did:key:z6Mk...`) | `ownerId` of candidates and projections, `options.ownerId` and `blockedOwners` entries (`packages/kernel/src/ids/did-key.ts`; closes DIV-06). Subgroup/curve validity is not checked here (structural decode per `CRP-DID-002`) |
| `Cid` | string; length 1..200 code points | Content id. Opaque |
| `UuidV7` | string matching `^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` | Lower-case hexadecimal only; the whole string must match (a trailing newline is invalid) |
| `Timestamp` | string `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$` that is a real instant (section 3.3) | Milliseconds always present, `Z` only. `[0-9]` is ASCII |
| `RegionCell` | string `^[0123456789bcdefghjkmnpqrstuvwxyz]{4,5}$` | Lower-case base-32 geohash alphabet (no `a`, `i`, `l`, `o`); 4 or 5 characters |
| `Currency` | string `^[A-Z][A-Z0-9]{2,9}$` | 3 to 10 characters, first an upper-case ASCII letter |
| `Amount` | string `^(0\|[1-9][0-9]{0,77})$` | Non-negative integer in minor units, no leading zeros, at most 78 digits |
| `CleanText(min,max)` | string; length `min..max` code points; equal to its own NFC form; contains no code point of General_Category `Cc` or `Cf` | Section 3 |
| `Kind` | `"sell"`, `"wanted"` or `"giveaway"` | |
| `Condition` | `"new"`, `"like_new"`, `"good"`, `"fair"`, `"poor"` or `"for_parts"` | |

### 2.2 Criteria

`Criteria` is the owner's private filter set (`I:11-16`, schema `local-match-input.schema.json#/$defs/criteria`). All members are optional; the empty object `{}` is valid and selects everything.

| Member | Domain | Meaning |
|---|---|---|
| `query` | `CleanText(0,120)` with the extra rule that its length in UTF-16 code units is at most 120; default `""` | Case-insensitive substring over title, description and tags (section 5.4) |
| `categoryId` | `UuidV7` | Exact category |
| `kind` | `Kind` | Exact kind |
| `condition` | `Condition` | Exact condition |
| `regionCell` | `RegionCell` | Prefix match on the listing region cell (section 5.3) |
| `price` | `{currency: Currency, min?: Amount, max?: Amount}`, closed; if both `min` and `max` are present then `min <= max` as integers | Inclusive range in one currency (section 5.2) |

- **CRP-LOC-012** *Criteria.* An implementation MUST reject a criteria value that has a member other than the six above, or a `price` with a member other than `currency`, `min`, `max`. Both ends of an empty-looking range are allowed: `price: {currency}` alone (no bound) is valid and matches every listing whose value is in that currency. `min == max` is valid (vector `criteria-price-min-eq-max-ok`). `min > max` is invalid, including when the digit strings have different lengths (`criteria-price-min-gt-max-len`).
- **CRP-LOC-013** *Query.* The `query` string is validated before use: at most 120 UTF-16 code units (a supplementary-plane character counts 2; 60 such characters are accepted and 61 rejected, `query-60-astral`, `query-61-astral`), already in NFC, and free of `Cc` and `Cf` code points (so TAB, LF, DEL, C1 controls, zero-width space, BOM and soft hyphen are invalid; NBSP and U+2028 are `Zs`/`Zl` and valid, vectors `query-nbsp-allowed`, `query-line-separator-allowed`). A decomposed query is **rejected**, not normalized (`query-decomposed-rejected`). A `null` query is invalid.

### 2.3 Candidate (retained listing metadata)

A *candidate* has exactly the nine members below (`M:7-12`):

| Member | Domain | Notes |
|---|---|---|
| `ownerId` | `Did` | Owner of the listing |
| `listingId` | `UuidV7` | |
| `remoteRevision` | integer >= 1 | |
| `cid` | `Cid` | Content id of the head evidence |
| `envelopes` | array of 1..2 opaque values | Never traversed or checked; any JSON value is accepted as an element |
| `projection` | `null` or a `Projection` (section 2.4) | `null` stands for a tombstone or an unavailable projection |
| `observedAt` | `Timestamp` | Validated, otherwise unused |
| `conflicted` | boolean | |
| `evidenceCids` | array of 1..2 `Cid` | |

- **CRP-LOC-014** *Evidence consistency.* After structural validation a candidate MUST satisfy all three: `len(evidenceCids) == len(envelopes)`; `evidenceCids[0] == cid`; `conflicted == (len(evidenceCids) == 2 and evidenceCids[0] != evidenceCids[1])`. A violation is `VALIDATION_FAILED`. Two identical evidence cids with `conflicted = false` are valid; `conflicted = true` with identical or with a single cid is invalid.
- **CRP-LOC-015** *Projection bindings.* A non-null `projection` MUST satisfy `projection.ownerId == ownerId`, `projection.listingId == listingId` and `projection.revision == remoteRevision`. A violation is `VALIDATION_FAILED`. The bindings are compared as exact strings and integers.

### 2.4 Projection (`PublicListing`)

A *projection* is the public listing payload (`D:5-13`, closed, 15 members):

| Member | Domain |
|---|---|
| `listingId` | `UuidV7` |
| `ownerId` | `Did` (`CRP-DID-002` structurally decodable Ed25519 `did:key`, 56 ASCII characters `did:key:z6Mk...`) |
| `revision` | integer >= 1 |
| `kind` | `Kind` |
| `title` | `CleanText(3,120)` |
| `description` | string of 10..5000 code points. **No** NFC and **no** `Cc`/`Cf` rule applies (vectors `candidate-description-with-control-ok`, `candidate-description-with-format-ok`) |
| `categoryId` | `UuidV7` |
| `condition` | `Condition`, optional |
| `tags` | array of at most 10 `CleanText(2,30)` (duplicates allowed) |
| `locale` | string of 2..35 code points, no further rule |
| `regionCell` | `RegionCell` |
| `barterOptIn` | boolean |
| `availability` | `"available"` or `"unavailable"` |
| `value` | optional closed object `{amount, currency}`: `amount` matches `^(0\|[1-9][0-9]{0,77})$` (a leading `-` is invalid, so are `-0` and negative values), `currency` is a `Currency` |
| `expiresAt` | `Timestamp` |

and two cross-member rules: `kind == "wanted"` **or** `condition` present; `kind != "sell"` **or** `value` present. A violation of either is `VALIDATION_FAILED`.

- **CRP-LOC-016** *Implementation ceilings.* The TS code applies cheap UTF-16 ceilings before the schema (`title.length <= 240`, `description.length <= 10000`, at most 10 tags of at most 60 units, at most 15 projection members, `value` with at most 2 members, `M:48-55`). They are implied by the code-point limits and by closure, so they are not observable: an implementation MAY use any pre-check that rejects only inputs the schema rejects, and MUST NOT reject more.

### 2.5 Options

| Member | Domain | Meaning |
|---|---|---|
| `ownerId` | `Did` | The caller's own principal; their own listings are skipped |
| `now` | integer `0..8 640 000 000 000 000` | Reference time in milliseconds since the Unix epoch. An explicit parameter, never read from a clock |
| `blockedOwners` | array of at most 2000 `Did`, optional (absent = empty) | Owners whose listings are skipped. Duplicates allowed |
| `signal` | cancellation token, optional | Abstract: "already cancelled at call time or during the call". In the JSON vectors the member is a harness flag and the string `"aborted"` stands for an already-cancelled token (CRP-LOC-017) |

- **CRP-LOC-017** *Options are closed.* An `options` object with any other member is invalid (`options-unknown-option`). Every `blockedOwners` entry is validated as a `Did` (`CRP-DID-002`): any malformed or undecodable entry (missing prefix, short payload, >128 code points, wrong multicodec, non-canonical base58btc) makes the whole call `VALIDATION_FAILED` and is **not** ignored (`blocked-invalid-entry`, `blocked-short-entry`, `blocked-entry-129-units`, `blocked-undecodable-short`, `blocked-wrong-multicodec-secp256k1`, `blocked-non-canonical-leading-1`). `now = 0` and `now = 8 640 000 000 000 000` are valid, `-1`, `1.5`, `"1"`, `null` and `8 640 000 000 000 001` are invalid.
- **CRP-LOC-017a** *The cancellation token in the vectors.* In `local-matcher.json` the member `options.signal` is a **harness flag**, not a member of the function's `options`: the harness removes it from `options` before the call and supplies a token that is already cancelled iff the removed value is the string `"aborted"`; every other value, and an absent member, means a token that is never cancelled (the TS generator deletes any other value, the Rust harness removes it). The committed vectors contain only `"aborted"` and `local-match-input.schema.json` constrains the member to that constant. In the function itself the token is a separate input (CRP-LOC-034): the TS function reads an `AbortSignal` from `options.signal` and a value of any other type passed there directly makes the call `VALIDATION_FAILED` (verified by execution; no vector). An implementation that takes the token as its own parameter, as the Rust matcher does, has no such input.

### 2.6 Output

On success the result is the array of **suggestions** `{ownerId, listingId, revision, cid}` (`M:19-24`), each with exactly these four members: `revision` is the candidate's `remoteRevision`, `cid` its `cid`. The array has at most 128 elements. It never contains criteria, amounts, scores, reasons or any other candidate content (vectors `output-fields-minimal`). A *failure* is one of four error codes (section 7); a failure never carries a partial array.

- **CRP-LOC-018** *Lone surrogates.* **Status: Proposed** (OD-20 option C; KD-46). Protocol strings come from strict JSON and never contain lone UTF-16 surrogates (CRP-SER-005). A string containing a lone surrogate in **any member that the matcher validates** (steps L3 to C5 of CRP-LOC-030: `options.ownerId`, every `blockedOwners` entry, the `criteria` strings including `query`, and every string of a candidate and of its projection: `ownerId`, `listingId`, `cid`, `evidenceCids[i]`, `observedAt` and the projection's ids, `title`, `description`, `tags[i]`, `locale`, cells and amounts) MUST make the call `VALIDATION_FAILED`, at the first step that examines that member (so the order of CRP-LOC-030 still decides between this and an earlier failure such as a duplicate). The opaque `envelopes` elements are never inspected (section 2.3), so a lone surrogate inside one does not matter. The TS code accepts lone surrogates in every one of these fields (verified by execution on `cid`, `title`, `description`, `tags`, `locale`, `ownerId`, `query`, `blockedOwners` and the evidence) and lets them influence UTF-16 substring search (KD-46), so this rule differs from TS on such input; no committed vector contains one and the Python references follow TS today. A Rust `&str`, and the value type of the strict codec (`CodecError::LoneSurrogate`), cannot hold a lone surrogate: the Rust matcher satisfies the rule by construction and such input never reaches it.

## 3. Text, length and Unicode rules

**Status: Implemented-TS.** Three different length measures occur and they are not interchangeable.

### 3.1 Length table

| Field | Limit | Unit | Source |
|---|---|---|---|
| `query` (criteria) | 0..120 | **UTF-16 code units** (and, implied, <= 120 code points) | explicit `.length` checks `M:77`, `I:12` |
| `title` | 3..120 | code points | kernel `boundedString`, `K:42-48` |
| `description` | 10..5000 | code points | `K:42-48` |
| each tag | 2..30 | code points | `K:42-48` |
| `locale` | 2..35 | code points | zod `string().min().max()` |
| `ownerId`, `options.ownerId`, `blockedOwners[i]`, projection `ownerId` | `CRP-DID-002` (`did:key:z` + 46..48 base58btc -> `0xED 0x01 \|\| 32 B`; always 56 ASCII chars `did:key:z6Mk...`) | ASCII characters (canonical Ed25519 multicodec) | `packages/kernel/src/ids/did-key.ts`, `CRP-DID-002` (closes DIV-06) |
| `cid`, `evidenceCids[i]` | 1..200 | code points | zod |
| `amount` (criteria and value) | 1..78 | characters (ASCII digits) | regex |
| `candidates` | 0..128 | elements | `M:5` |
| `blockedOwners` | 0..2000 | elements | `M:17` |
| `tags` | 0..10 | elements | `D:9` |
| `envelopes`, `evidenceCids` | 1..2 | elements | `M:10-11` |

- **CRP-LOC-020** *Unit of each limit.* An implementation MUST count each field in the unit of the table. A *code point* is one Unicode scalar value (a surrogate pair is one). In particular, a `cid` of 200 U+10000 characters is valid and of 201 is not (`candidate-cid-200-points-astral-ok`, `bad-candidate-cid-201-points-astral`), and a `locale` of 35 U+10000 characters is valid and of 36 is not (`candidate-locale-35-points-astral-ok`, `bad-candidate-projection-locale-36-points-astral`). `ownerId`, `options.ownerId`, `blockedOwners[i]`, and projection `ownerId` MUST be structurally decodable Ed25519 `did:key` values per `CRP-DID-002` (always 56 ASCII characters `did:key:z6Mk...`; astral or non-base58 `did:key:` strings are rejected as `VALIDATION_FAILED`, e.g. `bad-candidate-owner-128-points-astral`, `options-owner-astral-128-points`, `bad-candidate-owner-wrong-multicodec-secp256k1`, `bad-candidate-owner-non-canonical-leading-1`). A `query` of 60 U+10000 characters (120 UTF-16 units) is valid and 61 is not.
- **CRP-LOC-021** *Why this is pinned.* The code-point counting of the zod-based limits is a property of `zod` 4.6.7 (`string().min/max` count code points; its implementation shortcuts by UTF-16 length only when the answer is certain, `node_modules/zod/v4/core/checks.js`, `$ZodCheckMaxLength`, `$ZodCheckMinLength`). Earlier descriptions of these limits as "UTF-16 units" are wrong for this version (KD-36, OD-22). The protocol states code points; a zod upgrade that changes the measure would be a behaviour change and MUST be detected by the vectors above.

### 3.2 NFC, `Cc`/`Cf`, case folding

- **CRP-LOC-022** *Clean text.* `CleanText` (query, title, tags) requires `s == NFC(s)` and no code point whose General_Category is `Cc` or `Cf`. `Cc` is U+0000..U+001F and U+007F..U+009F. `Cf` is the set recorded as `cf_ranges` in `unicode-text.json`. The test is code point by code point (supplementary characters are examined as one code point). Both sets are defined by the General_Category data of the pinned Unicode version (CRP-LOC-027), not by the host runtime: for 17.0 `Cc` and `Cf` are exactly the inclusive `[first, last]` ranges `cc_ranges` (2 ranges) and `cf_ranges` (21 ranges) of `unicode-text.json`. An implementation MAY compute them from a library (for example `char::is_control` for `Cc`) iff the library's sets are identical to those ranges; the table check, not the library's version number, is the test.
- **CRP-LOC-023** *Lower-casing.* `lower(s)` is the Unicode full case conversion to lower case of the Unicode Standard section 3.13 (default, locale-independent, with the unconditional mappings of SpecialCasing and the `Final_Sigma` context rule; for example U+0130 becomes `i` followed by U+0307 and a capital sigma at the end of a word becomes final sigma U+03C2). The context of `Final_Sigma` is the whole string being converted. Language-specific (Turkish, Azeri, Lithuanian) mappings are **not** applied. The mappings and the properties Cased and Case_Ignorable that `Final_Sigma` needs are the Unicode 17.0.0 data (CRP-LOC-027), independent of the host runtime; the exact `Final_Sigma` test is CRP-LOC-029.
- **CRP-LOC-024** *NFC of the haystack.* `NFC` is Unicode Normalization Form C. The normalization is applied to the whole haystack string before lower-casing; its result is not normalized again, and the query is lower-cased without further normalization. NFC is the Unicode 17.0.0 decomposition, composition and combining-class data, independent of the host runtime (CRP-LOC-027); `nfc_single` and `nfc_sequences` are the check. The Rust crate takes NFC from a host-supplied normalizer; the optional `nfc` feature uses the `unicode-normalization` crate, whose release 0.1.26 embeds Unicode **18.0.0** and so differs from this rule for sequences containing one of 34 code points (KD-48).

### 3.3 Timestamps

- **CRP-LOC-025** *Real instants.* A `Timestamp` is valid iff it matches the pattern of section 2.1 **and** its fields denote a real instant of the proleptic Gregorian calendar with the year in `0000..9999`: month 01..12, day within the month (February has 29 days iff the year is divisible by 4 and not by 100, or divisible by 400; so `1900-02-29` is invalid and `2000-02-29` valid), hour 00..23, minute 00..59, second 00..59 (no leap second: `:60` is invalid), millisecond 000..999. The offset is always `Z`; `+00:00`, lower-case `t` or `z`, a missing millisecond part and any other form are invalid. The value of the instant is the number of milliseconds since 1970-01-01T00:00:00.000Z; years before 1970 are negative and year `0000` is valid (it is always in the past of any `now >= 0`).
- **CRP-LOC-026** *Expiry.* A listing is expired when its `expiresAt` instant is **less than or equal to** `options.now` (`Date.parse(expiresAt) <= now`, `M:115`): a listing expiring exactly at `now` is skipped (vector `skip-expired-equal-now`).

### 3.4 Unicode version pin

- **CRP-LOC-027** *Pin.* The `Cc`/`Cf` sets, NFC and lower-casing (including the properties Cased and Case_Ignorable that `Final_Sigma` uses) depend on the Unicode Character Database version. Conformance for CC-6b is defined against the **Unicode 17.0.0** data (the version of the runtime that generated the vectors: Node 22.23.5, ICU 78.3, recorded in `unicode-text.json` `source.runtime`). All of them are defined by that data **independently of the version of the host runtime** that executes the implementation: a conforming implementation yields for `Cc`, `Cf`, NFC, `lower`, Cased and Case_Ignorable exactly what the Unicode 17.0.0 data defines, whatever its language runtime or library ships. It MAY compute them with a library iff the library's results are identical to the pinned data; a version number is not evidence (a library labelled with another version that equals the table passes, one labelled 17.0 that differs from it fails), the table check is the test. An implementation using other data is conformant only on inputs whose characters have the same properties in both versions, and it MUST report the version it uses (OD-23). `unicode-text.json` (layout: section 12) lists, for the pinned version, the `Cc`, `Cf`, Cased and Case_Ignorable ranges, 1488 single-code-point lower-case mappings, 1120 single-code-point NFC decompositions, 2427 NFC sequences and 77 lower-case sequences; an implementation SHOULD run it as a table check before claiming CC-6b.
- **CRP-LOC-028** *Drift is a defect, not a rule.* The TS runtime's tables change with the Node/ICU build (KD-48). A conforming implementation MUST NOT try to follow them dynamically; it pins a version and regenerates the vectors when the pin moves.
- **CRP-LOC-029** *`Final_Sigma`.* U+03A3 (GREEK CAPITAL LETTER SIGMA) lower-cases to U+03C2 (final sigma) iff **both** hold, and to U+03C3 otherwise: (a) scanning **backwards** from the code point before it and skipping every code point that has the property Case_Ignorable, a code point is reached (the start of the string is not) and it has the property Cased; (b) scanning **forwards** from the code point after it and skipping every code point that has Case_Ignorable, either the end of the string is reached or the code point reached does not have Cased. The context is the whole string being converted (CRP-LOC-023). The test is *skip first, then examine*: a code point that is both Cased and Case_Ignorable (for example U+02B0 MODIFIER LETTER SMALL H) is **skipped** and is never taken as the cased letter, which differs from a literal reading of the Unicode text ("a cased letter followed by zero or more case-ignorable characters") in which such a code point could be that letter. Verified by execution (Node 22.23.5): `ʰΣ` becomes `ʰσ`, `aʰΣ` becomes `aʰς`, `Σʰa` becomes `σʰa` and `ΑΣΣ` becomes `ασς`. The pinned property sets are `cased_ranges` and `case_ignorable_ranges` of `unicode-text.json`; the vectors tagged `final-sigma` (`query-final-sigma-*`) and the sigma entries of `lowercase_sequences` exercise the rule. An implementation that takes `lower` from a library MUST check the library against these cases (CRP-LOC-027).

## 4. The matching algorithm

**Status: Implemented-TS** (`M:69-123`). The function is deterministic and has no random or time-dependent behaviour.

- **CRP-LOC-030** *Ordered checks.* An implementation MUST perform the checks below in this order and MUST return the error of the **first** check that fails; checks after the failing one MUST NOT influence the result. (Error codes are in section 7.)

| Step | Check | Failure |
|---|---|---|
| L1 | `candidates` is a JSON array | `VALIDATION_FAILED` |
| L2 | `len(candidates) <= 128` | `PAYLOAD_TOO_LARGE` |
| L3 | `options` is an object; if `blockedOwners` is present it is an array of at most 2000 elements; `criteria` is an object; if `query` is present it is a string of at most 120 UTF-16 units; if `price` is present it is an object | `VALIDATION_FAILED` |
| L4 | `options` is a valid Options (2.5) and `criteria` a valid Criteria (2.2) | `VALIDATION_FAILED` |
| L5 | the cancellation token is not set | `PRECONDITION_FAILED` |
| L6 | for each candidate in input order: C1 the cancellation token is not set (`PRECONDITION_FAILED`); C2 it is a valid Candidate (2.3), where `projection` is only required to be **present** (its value may be `null` or anything); its type and content are examined at C5, after the duplicate test C4 (`VALIDATION_FAILED`); C3 evidence consistency (CRP-LOC-014) (`VALIDATION_FAILED`); C4 the pair (`ownerId`, `listingId`) was not seen before (`CONFLICT_REVISION`), then it is recorded; C5 if `projection` is not `null`: it is a valid Projection (2.4) and the bindings hold (CRP-LOC-015) (`VALIDATION_FAILED`); C6 skip rules (CRP-LOC-050); C7 filters (CRP-LOC-051..054); C8 append the suggestion | as listed |
| L7 | the cancellation token is not set | `PRECONDITION_FAILED` |
| L8 | sort the suggestions (section 6) and return them | |

- **CRP-LOC-031** *Fail fast, no partial result.* The first failure ends the call. Candidates before it have been fully processed and their suggestions are discarded; candidates after it are never examined. An invalid candidate is an error **even if** it would have been skipped (own listing, blocked owner, tombstone, unavailable, expired, conflicted): vectors `invalid-in-skipped-own`, `invalid-projection-in-blocked-owner`, `invalid-after-skips`.
- **CRP-LOC-032** *Duplicates.* The duplicate test (C4) runs after structural validation and evidence consistency and **before** projection validation and before every skip rule. So a duplicate of a tombstoned, own or filtered-out listing is an error (`duplicate-pair-tombstoned`, `duplicate-pair-own-listing`, `duplicate-pair-filtered-out`); a duplicate with a different `cid` or `remoteRevision` is still a duplicate (`duplicate-pair-different-cid-rev`); the same `listingId` under another owner and the same owner with another `listingId` are not (`duplicate-same-listing-other-owner-ok`, `duplicate-same-owner-other-listing-ok`). An invalid candidate **before** a duplicate decides the error (`invalid-before-later-duplicate`: `VALIDATION_FAILED`); a duplicate before an invalid candidate decides it as `CONFLICT_REVISION` (`duplicate-before-later-invalid`); a duplicate whose own projection is invalid is `CONFLICT_REVISION` (`dup-detected-before-projection-invalid`). This holds for a `projection` of any type: a candidate whose `projection` is, say, a number or a string and which repeats an earlier pair is `CONFLICT_REVISION`, and without a repeat is `VALIDATION_FAILED` at C5; a candidate **without** a `projection` member is `VALIDATION_FAILED` at C2, before the duplicate test (verified by execution in TS; the Rust matcher checks only the presence of `projection` at C2). No committed vector combines a non-object projection with a later duplicate, so this order is evidenced by the TS execution and the Rust implementation, not by a vector.
- **CRP-LOC-033** *Size before anything.* `PAYLOAD_TOO_LARGE` for 129 or more candidates precedes validation of `criteria` and `options` and the cancellation check (vectors `limit-129-before-criteria`, `limit-129-before-options`, `limit-129-before-aborted`); 129 empty objects are `PAYLOAD_TOO_LARGE`, not `VALIDATION_FAILED` (`limit-129-empty-objects`). The matcher never truncates to 128.
- **CRP-LOC-034** *Cancellation.* The cancellation token is observed at L5, before each candidate and at L7. For a synchronous pure function only "cancelled before the call" is observable, and it yields `PRECONDITION_FAILED` **after** the shape and validity checks of `options` and `criteria` (L1..L4) and **before** any candidate is examined, so invalid candidates in a cancelled call do not surface (vectors `aborted-before-candidate-validation`, `aborted-after-criteria-validation`, `aborted-after-options-validation`). An asynchronous host that sets the token during the call MUST stop at the next check point and return `PRECONDITION_FAILED`. In the vectors the token is the harness flag of CRP-LOC-017a.
- **CRP-LOC-035** *Catch-all.* If evaluation raises any unexpected failure the result is `VALIDATION_FAILED` (`M:122`). This is unreachable for valid input in a correct implementation (all numeric comparisons use arbitrary-precision integers); it MUST NOT be used to convert resource exhaustion into a successful result.

## 5. Skip rules and filters

**Status: Implemented-TS** (`M:108-121`).

### 5.1 Skips and exact filters

- **CRP-LOC-050** *Skip rules.* After C5, a candidate is **skipped** (not an error, no suggestion) iff at least one holds: `projection` is `null`; `conflicted` is true; `ownerId == options.ownerId` (exact string comparison; `own-vs-listing-owner-case`); `ownerId` is in `blockedOwners`; `projection.availability != "available"`; `expiresAt <= now` (CRP-LOC-026). Skipped candidates never reach the filters.
- **CRP-LOC-051** *Filters are a conjunction.* A candidate that is not skipped yields a suggestion iff every criterion that is **present** is satisfied; absent criteria impose nothing. There is no weighting and no partial credit (covers tag `and`).
- **CRP-LOC-052** *Exact filters.* `categoryId` and `kind` and `condition` are satisfied iff the projection's member equals the criterion exactly. A projection without `condition` (a `wanted` listing) never satisfies a `condition` criterion.

### 5.2 Price

- **CRP-LOC-053** *Price filter.* If `criteria.price` is present, the candidate satisfies it iff `projection.value` is present, `projection.value.currency == price.currency` (exact, case-sensitive string equality; no conversion), and, treating amounts as arbitrary-precision non-negative integers, `price.min <= projection.value.amount` when `min` is present and `projection.value.amount <= price.max` when `max` is present. Both bounds are inclusive. A listing without `value` never satisfies a price criterion.

### 5.3 Region

- **CRP-LOC-054** *Region filter.* If `criteria.regionCell` is present, the candidate satisfies it iff `projection.regionCell` **starts with** `criteria.regionCell`. A 4-character criterion matches listings in the 4-character cell and in every 5-character cell below it; a 5-character criterion matches only the same 5-character cell and never a 4-character listing cell (vectors `filter-region-5-vs-4-cell`, `filter-region-4-vs-5-cell`). There is no geographic adjacency or distance.

### 5.4 Query

- **CRP-LOC-055** *Text filter.* If `criteria.query` is **non-empty**, define `haystack = title + " " + description + " " + join(tags, " ")` (the separator is one U+0020; with no tags the haystack ends with a space) and the candidate satisfies the criterion iff `lower(NFC(haystack))` **contains** `lower(query)` as a substring of code points. An empty query imposes nothing. A query consisting of one space is non-empty and is contained in every haystack. No word boundary, stemming, fuzzy or tokenized matching is applied: a query that spans the join between two fields matches (vectors `query-join-first-title-second`, `query-join-text-tag-one`, `query-join-tag-one-tag-two`, `query-join-part-of-text-tag`).
- **CRP-LOC-056** *Consequences of CRP-LOC-024.* A decomposed description matches a composed query (`query-nfd-description-hit`); the lower-case of a sigma depends on its position in the whole haystack (`query-case-3c3`, `query-case-3c2`); the Kelvin sign U+212A and the angstrom sign U+212B are singletons that NFC maps to `K` and `Å` (`query-kelvin-sign`, `query-singleton-angstrom`); the single code point U+0130 lower-cases to the two code points `i` U+0307, so a query U+0130 and a query `i` U+0307 both match a title containing U+0130 (verified by execution; vector `query-case-130`), while U+0131 is not lower-cased to `i` (`query-case-131`).

## 6. Output order

- **CRP-LOC-060** *Sort.* The returned suggestions MUST be sorted ascending by `ownerId`, then by `listingId`, comparing **sequences of Unicode code points** lexicographically (a proper prefix sorts first). Because every valid `Did` (`CRP-DID-002`: 56 ASCII characters `did:key:z6Mk...`) and `UuidV7` (36 ASCII characters) consists solely of ASCII characters, Unicode code-point order and UTF-16 code-unit order coincide on all valid inputs; non-ASCII `ownerId` inputs (such as U+E000 / U+10000) are rejected at validation (`VALIDATION_FAILED`, vectors `order-codepoint-vs-utf16`, `order-codepoint-vs-utf16-rev`, `order-codepoint-pair`, `order-owner-prefix`). Valid multi-owner and same-owner outputs sort ascending by (`ownerId`, `listingId`) (`order-owner-then-listing`, `order-same-owner-by-listing`, `order-same-owner-by-listing-hex`). `revision` and `cid` do not take part in the order (`order-ignores-revision-and-cid`).
- **CRP-LOC-061** *Totality and independence.* Because duplicates are rejected (CRP-LOC-032), (`ownerId`, `listingId`) is unique, so the order is total and no tie-break is needed. The output depends only on the multiset of qualifying candidates, not on their input order (covers tag `order-independence`).

## 7. Errors

**Status: Implemented-TS.** The matcher and the session use only common catalogue codes (`protocol/schemas/error-codes.json`, section `common`); they define no codes of their own.

| Code | HTTP | When |
|---|---|---|
| `VALIDATION_FAILED` | 422 | Any malformed input (steps L1, L3, L4, C2, C3, C5), and the catch-all of CRP-LOC-035 |
| `PAYLOAD_TOO_LARGE` | 413 | More than 128 candidates (step L2) |
| `CONFLICT_REVISION` | 409 | Duplicate (`ownerId`, `listingId`) among the candidates (step C4) |
| `PRECONDITION_FAILED` | 412 | Cancellation token set (steps L5, C1, L7) |

- **CRP-LOC-070** *Codes only.* The matcher returns the code and nothing else (no message, no path, no field list, no input excerpt). A host MUST NOT add candidate or criteria content to an error that crosses a trust boundary.
- **CRP-LOC-071** *`CONFLICT_REVISION` overload.* The code is the common optimistic-concurrency code (CTR-ERR-001). Here it reports a **data defect** (the snapshot lists the same listing twice), not a revision race. Clients MUST NOT retry it as a race; the correct reaction is to rebuild the snapshot (KD-44, OD-27).
- **CRP-LOC-072** *No retries inside.* None of the four codes is retryable by itself; `PRECONDITION_FAILED` becomes useful again only if the cancellation token is replaced.
- **CRP-LOC-073** *Vector coverage.* The vectors contain 342 successful results (of which 78 are the empty array), 235 `VALIDATION_FAILED`, 10 `PRECONDITION_FAILED`, 10 `CONFLICT_REVISION` and 6 `PAYLOAD_TOO_LARGE` cases (603 in total).

## 8. Resources, determinism and privacy

- **CRP-LOC-080** *Complexity.* Time is `O(n * (L + |blockedOwners| lookups))` for `n <= 128` candidates plus `O(n log n)` for the sort, where `L` is bounded by the field limits of section 3.1 (at most about 5000 code points of description and 10 tags). Memory is bounded by the input. There is no recursion and no unbounded loop.
- **CRP-LOC-081** *Attack surface.* Input is limited to 128 candidates of bounded fields plus 2000 blocked owners; an attacker who controls the snapshot can force at most 128 times the sum of the field limits of section 3.1 in text processing. An implementation MUST apply the limits of 3.1 **before** allocating work proportional to a field (the TS code applies cheap UTF-16 ceilings first, CRP-LOC-016), MUST NOT normalize or lower-case unbounded strings, and MUST use arbitrary-precision integers (or a validated 78-digit decimal comparison) for amounts.
- **CRP-LOC-082** *Determinism.* For equal arguments (and equal Unicode tables) the result is equal bit for bit, independent of platform, locale, hash-map iteration order and input order of `blockedOwners`.
- **CRP-LOC-083** *Privacy.* The criteria are private to the owner's unlocked vault (confidentiality is the vault's concern, not this function's). The function reads only public listings. It MUST NOT transmit, log or persist criteria, candidates or results (no events, no audit records, no telemetry: `I:62-65`). The result discloses nothing about the criteria beyond "this listing matched", and it implies **no** consent to contact, hold or trade.
- **CRP-LOC-084** *Not confidential matching.* The word "blind" in the package name does not refer to any cryptographic property of this function. It performs plaintext matching in the owner's process. Claims of private set intersection or encrypted computation are Spec-only (Annex A) and MUST NOT be made for it.

## 9. Private intent lifecycle (state machine)

**Status: Implemented-TS** (`I:3-187`), derived from the source and the package tests (`intent.test.ts`, 27 tests of the BlindMatch package pass, `npx vitest run packages/blindmatch`), modelled in `protocol/state-machines/blindmatch-intent.json` and checked by `protocol/state-machines/check_state_machine.py` (reachability, determinism, totality of (event, state), guard order, error codes in the catalogue, nine machine-checked invariants). The machine is the normative statement of this section; the tables below are generated from it. The feature is disabled by default and not released (CRP-LOC section 1).

### 9.1 Entity

- **CRP-STM-001** *Entity.* A **PrivateIntent** has the members `intentId`, `ownerId`, `state`, `expiresAt`, `criteria` (closed object, `I:18-21`): `intentId` is a lower-case UUID version 4 (`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`), `ownerId` a string starting with `did:key:` of at most 128 code points (**no minimum**, KD-42), `state` one of `draft`, `active`, `paused`, `expiresAt` a `Timestamp` (section 3.3), `criteria` a `Criteria` (section 2.2). The record carries a storage `revision` (integer >= 1) outside the data. The data holds no schema or version member (KD-37).
- **CRP-STM-002** *Storage identity.* The stored record type is `blindmatch.private_intent`, tenant = the owner principal, id = `intentId`, one index slot = `ownerId` (`I:22-23`). The planning name `classrup.blindmatch.private_intent/v1` does not occur in the code (KD-37). Confidentiality of the stored JSON is the injected vault storage's responsibility; this module does not encrypt.
- **CRP-STM-003** *States.* There are four states: the three of `PrivateIntent.state` and **absent** (no row). `absent` is the initial state and the state after `erase`. There is no tombstone, event, audit record, idempotency record or deleted-identifier registry: an erased intent and one that never existed are indistinguishable (`I:62-65`; planning "terminal erased" is row absence, KD-47).
- **CRP-STM-004** *Capacity.* An owner holds at most 50 rows (`MAX_LOCAL_INTENTS`). `create` with 50 rows present fails with `PRECONDITION_FAILED`; if more than 50 rows are found, every operation that scans the owner's rows (`create`, `list`) fails with `PRECONDITION_FAILED`.

### 9.2 Commands and gates

- **CRP-STM-005** *Commands.* `create({criteria, expiresAt})`, `revise({id, expectedRevision, criteria, expiresAt})`, `setState({id, expectedRevision, state})` with `state` in {`active`, `paused`} (the machine events `activate` and `pause`), `erase({id, expectedRevision})`, and the read-only `read(id)`, `list()`, `epoch()`. The input objects are closed: a caller cannot choose the intent id, the owner or the state at creation, and unknown members are invalid (`VALIDATION_FAILED`). `expectedRevision` is an integer in `1..2^53-1`; `id` must match the `intentId` pattern (a valid UUID in upper case is `VALIDATION_FAILED`).
- **CRP-STM-006** *Gate precedence.* Every command passes the guards below in ascending order; the first failure decides the error and later guards are not evaluated. `G_INPUT` (parse) precedes everything and has no side effect; the gate (`G_SESSION`, `G_PRINCIPAL`, `G_CLOCK`, `G_ENABLED`) runs before the transaction, again inside it, and again after commit. A gate failure **after** a successful commit hides the result from the caller (`FORBIDDEN` or `PRECONDITION_FAILED`) although the write has been committed. `pause`, `erase`, `read` and `list` do **not** require the feature to be enabled (cleanup and inspection stay possible); `create`, `revise` and `activate` do.
- **CRP-STM-007** *Enabled flag.* The feature is enabled only if the `enabled` option is the boolean `true` (`I:68`); any other value (absent, `1`, `"true"`) means disabled. A disabled feature returns `FEATURE_DISABLED` for the commands that require it and still serves `read`, `list`, `pause` and `erase`.
- **CRP-STM-008** *Clock.* The gate reads the injected clock; a value that is not a safe integer in `0..253402300799999` is `PRECONDITION_FAILED` (KD-43: the session uses a different range and code).

**Guards** (machine `blindmatch-intent.json`; applied in ascending order):

| Guard | Order | Holds in | On failure | Meaning |
|---|---|---|---|---|
| `G_INPUT` | 1 | any | VALIDATION_FAILED | The command input matches its strict schema (unknown members rejected; id is a lowercase UUID v4; expectedRevision is an integer 1..2^53-1; expiresAt is a canonical millisecond UTC timestamp; criteria per CR-PROTO-0005 section 2.2). Evaluated before any gate, without side effects. |
| `G_SESSION` | 2 | any | FORBIDDEN | The store instance is not revoked and isCurrent() returns exactly true. Failure revokes the instance permanently and invalidates the epoch. |
| `G_PRINCIPAL` | 3 | any | FORBIDDEN | The bound principal satisfies the intent ownerId schema (starts with 'did:key:', at most 128 Unicode code points). |
| `G_CLOCK` | 4 | any | PRECONDITION_FAILED | clock.now() is a safe integer in 0..253402300799999. Evaluated before the enabled check. |
| `G_ENABLED` | 5 | any | FEATURE_DISABLED | The store was created with enabled === true (the literal boolean). |
| `G_EXISTS` | 6 | draft, active, paused | NOT_FOUND | A row exists for the id, parses under the strict intent schema, and its ownerId equals the principal and its intentId equals the id. |
| `G_REV` | 7 | draft, active, paused | CONFLICT_REVISION | The stored revision equals expectedRevision (compare-and-set). |
| `G_FUTURE_NEW` | 8 | any | EXPIRED | Date.parse(input.expiresAt) > now (the new expiry is in the future). |
| `G_FUTURE_STORED` | 8 | draft, active, paused | EXPIRED | Date.parse(stored.expiresAt) > now. |
| `G_CAPACITY` | 9 | any | PRECONDITION_FAILED | The owner holds fewer than 50 rows, and every existing row is readable (a corrupt row fails the call with NOT_FOUND; more than 50 rows fails with PRECONDITION_FAILED). |
| `G_GENERATED_ID` | 10 | any | VALIDATION_FAILED | The generated id matches the lowercase UUID v4 pattern. |
| `G_OWNER_MATCH` | 1 | any | (plain Error, not an AppError; the restore of that record fails) | The backup record's ownerId equals the restoring principal. |

### 9.3 Transitions

- **CRP-STM-009** *Revision rule.* Every successful write of an existing row compares the caller's `expectedRevision` with the stored revision (`CONFLICT_REVISION` on mismatch) and advances the stored revision by exactly 1. A new row has revision 1. A row at revision `2^53-1` cannot be written again (the storage raises, the caller sees `INTERNAL`). `erase` compares the revision and deletes the row.
- **CRP-STM-010** *Self-transitions.* `revise` from `draft`, `activate` from `active` and `pause` from `paused` are **accepted** and each advances the revision (KD-38). The planning table lists none of them.
- **CRP-STM-011** *Revise.* `revise` replaces `criteria` and `expiresAt` wholesale and sets `state := draft`, from every state; the new `expiresAt` must be in the future (`Date.parse(expiresAt) > now`, else `EXPIRED`, KD-39). A revised intent must be activated again. Order of checks: row exists (`NOT_FOUND`), revision (`CONFLICT_REVISION`), new expiry (`EXPIRED`).
- **CRP-STM-012** *Activate.* `activate` requires the feature enabled, a current revision and a **stored** `expiresAt` in the future; it does not look at the stored state (so it can reactivate `active`). It cannot create `active` from `absent`.
- **CRP-STM-013** *Pause and erase.* `pause` and `erase` require neither the enabled flag nor an unexpired intent. `erase` removes the row. A second `erase` of the same id is `NOT_FOUND` (not idempotent).
- **CRP-STM-014** *Create.* `create` requires the feature enabled and `expiresAt` in the future (`EXPIRED`), checks capacity, generates the id (a UUID v4 from the host; an invalid injected id is `VALIDATION_FAILED`) and writes the row in state `draft` with `expectedRevision 0`; an id collision with an existing row is `CONFLICT_REVISION`.
- **CRP-STM-015** *No time-driven transitions.* Nothing happens at `expiresAt`: an expired intent stays in its stored state. Expiry is enforced at `create`, `revise`, `activate` and at match admission (CRP-LOC-103), never by a timer.

**Transitions** (all successful paths; `Revision` is the effect on the stored revision):

| Transition | Event | From | To | Revision | Guards | Effects / note |
|---|---|---|---|---|---|---|
| `T-CREATE` | create | absent | draft | set:1 | G_INPUT, G_SESSION, G_PRINCIPAL, G_CLOCK, G_ENABLED, G_FUTURE_NEW, G_CAPACITY, G_GENERATED_ID | state := 'draft'; ownerId := principal; intentId := generated UUID v4; invalidate epoch (write) -- Creates a draft at revision 1. |
| `T-REVISE` | revise | draft, active, paused | draft | +1 | G_INPUT, G_SESSION, G_PRINCIPAL, G_CLOCK, G_ENABLED, G_EXISTS, G_REV, G_FUTURE_NEW | criteria := input.criteria; expiresAt := input.expiresAt; state := 'draft'; invalidate epoch (write) -- Edits reset the state to draft, from any state, including draft itself. |
| `T-ACTIVATE` | activate | draft, paused, active | active | +1 | G_INPUT, G_SESSION, G_PRINCIPAL, G_CLOCK, G_ENABLED, G_EXISTS, G_REV, G_FUTURE_STORED | state := 'active'; invalidate epoch (write) -- Activation needs the feature enabled and unexpired stored content. The current state is not inspected: active to active is allowed and bumps the revision (self-transition, KD-38). |
| `T-PAUSE` | pause | draft, active, paused | paused | +1 | G_INPUT, G_SESSION, G_PRINCIPAL, G_CLOCK, G_EXISTS, G_REV | state := 'paused'; invalidate epoch (write) -- Pausing needs neither the enabled flag nor unexpired content; paused to paused is allowed and bumps the revision (self-transition). |
| `T-ERASE` | erase | draft, active, paused | absent | delete | G_INPUT, G_SESSION, G_PRINCIPAL, G_CLOCK, G_EXISTS, G_REV | remove row; invalidate epoch (write) -- Erase needs neither the enabled flag nor unexpired content. A second erase finds no row (NOT_FOUND). |
| `T-RESTORE` | restore | absent | draft | backup | G_OWNER_MATCH | state := 'draft' (all other fields as in the backup, not re-validated for expiry) -- Backup restore always produces a draft (UNVERIFIED: the revision written by the vault restore path and the behaviour when a row with the same id already exists). |

**Rejections of (event, state) pairs** (every other pair is a transition above):

| Event | State | Code | Why |
|---|---|---|---|
| create | draft | CONFLICT_REVISION | Only when the generated id collides with an existing row (put with expectedRevision 0 on an existing row). |
| create | active | CONFLICT_REVISION | Same as above. |
| create | paused | CONFLICT_REVISION | Same as above. |
| revise | absent | NOT_FOUND | G_EXISTS fails. |
| activate | absent | NOT_FOUND | G_EXISTS fails. |
| pause | absent | NOT_FOUND | G_EXISTS fails. |
| erase | absent | NOT_FOUND | G_EXISTS fails; erase is not idempotent. |
| restore | draft | none (not verified) | Restore over an existing row is handled by the vault restore path; not verified here. |
| restore | active | none (not verified) | Same as above. |
| restore | paused | none (not verified) | Same as above. |

### 9.4 Reads, epoch, restore

- **CRP-STM-016** *Reads.* `read(id)` and `list()` return only rows of the principal. A row that is absent, belongs to another owner, whose stored `intentId` differs from its key, or whose data fails the strict schema is `NOT_FOUND`; because `list` validates every row, **one corrupt row fails the whole call** (and blocks `create`). `list` returns at most 50 rows in ascending key order.
- **CRP-STM-017** *Epoch.* `epoch()` returns an opaque token whose identity (not content) changes whenever a write command passes its first gate and also whenever the session is revoked. The match session compares the token before and after its asynchronous reads (section 10). The token is ephemeral, never persisted and not a registry of deleted objects. A write that fails later (revision conflict, storage failure) still replaces the token.
- **CRP-STM-018** *Restore.* The backup codec accepts a record only if it parses under the strict intent schema and its key equals its `intentId`; **the restored intent always has `state = "draft"`** whatever the backup says (backup content is not processing authority), and its `criteria` and `expiresAt` are accepted if they parse (no expiry check). A record whose `ownerId` differs from the restoring principal is rejected with a plain `Error` ("Private intent backup belongs to another principal", not a catalogue code, KD-50). Restore over an existing row is not modelled (the vault restore path owns it).
- **CRP-STM-019** *Invariants.* The machine declares the invariants below; those marked "machine" are evaluated by `check_state_machine.py` over every transition, the others are informative. The success and rejection paths of `create`, `revise`, `activate`, `pause` and `erase` (state, revision and code after each step) are additionally checked against 819 recorded traces of the TS store (section 12, section 15).

| Invariant | Statement | Checked |
|---|---|---|
| `INV-DRAFT-ENTRY` | create, revise and restore always lead to draft. | machine |
| `INV-ACTIVE-ONLY-VIA-ACTIVATE` | Only the activate event leads to active. | machine |
| `INV-ACTIVATE-GATES` | Activation requires the enabled flag, a current revision and unexpired stored content. | machine |
| `INV-REVISE-GATES` | Revision requires the enabled flag, a current revision and a future new expiry. | machine |
| `INV-CLEANUP-ALWAYS-ALLOWED` | pause and erase work while the feature is disabled and on expired content. | machine |
| `INV-CAS` | Every command on an existing row compares the expected revision. | machine |
| `INV-REVISION-STEP` | A successful write on an existing row advances the revision by exactly 1 (or deletes the row); creation sets 1. | machine |
| `INV-ERASE-ABSENT` | erase leads to absent and deletes the row. | machine |
| `INV-RESTORE-FROM-ABSENT` | restore starts only from absent. | machine |
| `INV-NO-SPONTANEOUS` | There is no time-triggered transition: an intent past expiresAt stays in its stored state; expiry only blocks activation, revision-without-new-expiry and matching (EXPIRED). | machine |
| `INV-EPOCH` | Every write command that passes its first gate replaces the epoch token before the write runs, even if the write later fails; reads never replace it; a failed first gate or failed input parse leaves it unchanged. Not checkable on the transition table; asserted by tests/integration/blindmatch-*.test.ts. | machine |
| `INV-CAPACITY` | An owner holds at most 50 rows; the 51st create fails with PRECONDITION_FAILED. | machine |
| `INV-GATE-ORDER` | Guards are evaluated in ascending 'order'; the first failing guard decides the error. Guards with equal order are alternatives for different events. | machine |

*Diagram:* `protocol/diagrams/blindmatch-intent-state.mmd` (Implemented-TS).

## 10. Match session (admission rules)

**Status: Implemented-TS** (`S:41-139`). The session coordinates one match for one owner: it reads the intent, loads a bounded candidate snapshot through a host port, re-reads the intent, and calls the matcher. The asynchronous plumbing (promises, abort listeners) is a host-language concern; the **order of checks** and the **error codes** below are the conformance-relevant part. The session persists nothing: no job, result, event or deletion history exists (`S:39-40`).

- **CRP-LOC-100** *Request.* `match(request, callOptions?)` takes a closed object `{id, expectedRevision, mode}`: `id` is a UUID version 4 **in either letter case** (KD-41), `expectedRevision` an integer in `1..2^53-1`, `mode` one of `local`, `bilateral-confidential`, `advanced-confidential` with default `local`. Anything else is `VALIDATION_FAILED`.
- **CRP-LOC-101** *Order of checks.* A new `match` first cancels the session's previous active job (supersession). Then, deciding the error at the first failure: (1) the session option `enabled` is not the boolean `true`: `FEATURE_DISABLED`; (2) the host session is not current (`isCurrent()` is not `true` or throws): `FORBIDDEN`; (3) the request is invalid: `VALIDATION_FAILED`; (4) `mode != "local"`: `DEPENDENCY_UNAVAILABLE` (the confidential modes are not implemented and nothing is read or loaded, KD-49); (5) the caller's cancellation token is already set: `PRECONDITION_FAILED`; (6) read the intent (first read); (7) admission checks on that intent (CRP-LOC-102); (8) load candidates through the host port; (9) read the intent again and repeat the admission checks; (10) read the block list; (11) take the admission time again; (12) call the matcher (section 4) with the intent's criteria; (13) final session check.
- **CRP-LOC-102** *Intent admission.* After each of the two reads: the read result is passed through unchanged if it is an error (`NOT_FOUND`, `FORBIDDEN`, `VALIDATION_FAILED`: a request `id` in upper case passes step (3) and is then rejected by the store's lower-case pattern, KD-41); `intent.ownerId != principal`: `FORBIDDEN`; stored revision `!= expectedRevision`: `CONFLICT_REVISION`; `state != "active"`: `PRECONDITION_FAILED`.
- **CRP-LOC-103** *Admission time.* After the first read and again before the matcher call the session reads the injected clock: a value that is not a safe integer in `0..8 640 000 000 000 000` is `VALIDATION_FAILED`; an intent whose `expiresAt` is at or before the time is `EXPIRED`. The second time is the one passed to the matcher as `options.now`, so the intent and the listings are admitted at the same instant.
- **CRP-LOC-104** *Loader port.* The candidate loader receives **only** a cancellation token and the constant limit 128 (never the criteria, the intent id or the owner); it MUST NOT contact a relay or provider at call time (the snapshot is "already retained", `S:7-9`). A loader that returns more than 128 candidates yields `PAYLOAD_TOO_LARGE` from the matcher; the session never truncates.
- **CRP-LOC-105** *Block list.* The block-list port is optional. If it is absent the matcher receives an empty list (KD-40); if it returns a non-array the result is `DEPENDENCY_UNAVAILABLE`. It is read **after** the second intent read so that a block added while candidates were loading is honoured.
- **CRP-LOC-106** *Final check and result.* After the matcher returns, the session checks that it is still the active job, not cancelled, still bound to the same host session and that the intent store's epoch is unchanged; if not it returns `PRECONDITION_FAILED` and drops the result. Otherwise the result is `{mode: "local", intentRevision: <revision from the second read>, items: <matcher output>}`. A matcher error is passed through. Any thrown error becomes `DEPENDENCY_UNAVAILABLE` if the job is still admitted and `PRECONDITION_FAILED` if it is not. A cancellation, a supersession by a later `match`, an erase or a revision of the intent while the call is in flight therefore yields `PRECONDITION_FAILED`, never a stale result.
- **CRP-LOC-107** *Disclosure.* The session result is a list of public references. Returning it authorizes nothing: no contact, no hold, no disclosure of the owner's criteria and no trade (consent and disclosure are separate, later steps; Annex A).

## 11. Mutiny proposal, consent and reservation (state machine; alpha, experimental)

**Status: Implemented-TS, ALPHA and EXPERIMENTAL; not a conformance target.** The code under `packages/mutiny/src/trade_proposals/` signs and verifies five **alpha** statement types, `classrup.alpha.proposal_revision/v1`, `classrup.alpha.consent/v1`, `classrup.alpha.reservation/v1`, `classrup.alpha.reservation_release/v1` and `classrup.alpha.withdrawal/v1`, which "deliberately do not claim wire compatibility with the full canonical schemas" (`packages/mutiny/README.md`). The canonical planning modules under `02_LocalMutiny/03_cycle_execution` (`mod_consent`, `mod_lock`, `mod_dropouts`, `mod_recovery`) specify a larger machine (revision per author turn, equivocation, handover, compensation, dropout phases, relay mirrors) that is **Spec-only** and **not modelled here** (KD-51, OD-28). The model `protocol/state-machines/mutiny-proposal.json` exists so that the alpha behaviour is recorded and checkable, not to freeze it. It is derived from `TP:75-213` and `TR:55-215`, checked by `check_state_machine.py`, and has no test vectors.

- **CRP-STM-020** *Status of the machine.* An implementation MUST NOT claim conformance to the Mutiny exchange protocol on the basis of this section. The alpha statement types MAY change or be replaced by the canonical envelope types (OD-02, OD-28) without a protocol version change of the matching specifications.
- **CRP-STM-021** *Entity.* One **subject** per exchange proposal: the signed proposal head (`snapshot` with legs, coordinator, revision number, consent deadline and execution window; `revisionHash`), `status`, `reason`, the evidence envelopes, one consent and one reservation envelope per participant, `lastObservedAt`, `committedLocallyAt` and the last feasibility report. At most 5 subjects in `proposed` or `committed`, 100 subjects in all, 200 ordinary evidence envelopes per subject plus one reserved slot for a terminal withdrawal, release or fork evidence (`TR:11-24,147-148`). The proposal's ring is a canonical elementary ring of 2..8 legs (CR-PROTO-0004 section 9).
- **CRP-STM-022** *States.* `absent` (initial), `proposed`, `committed`, and the three terminal states `cancelled`, `declined`, `frozen`. A terminal state is a sink: no transition leaves it and every later statement is ignored **without being verified** (INV-TERMINAL-SINK).
- **CRP-STM-023** *Verification first.* Every statement is verified at the signature layer (CR-PROTO-0003) at the local time before any guard of this machine is evaluated; an unverifiable statement fails as `VALIDATION_FAILED` at the command layer. All throws inside the machine collapse to `VALIDATION_FAILED` at the command layer (`TR:130,184,214`); the literal messages (`MUTINY_CYCLE_FROZEN`, `MUTINY_REVISION_STALE`, `MUTINY_CONSENT_STALE_REVISION`, `MUTINY_CONSENT_LATE`, `MUTINY_LOCK_STATEMENT_INVALID`, `FORBIDDEN_PROPOSAL`, `FORBIDDEN_PARTICIPANT`, `FORBIDDEN_COORDINATOR`) are catalogued in `error-codes.json` section `matching` (stage `proposal`) with HTTP statuses that are Proposed unless a module spec gives them.
- **CRP-STM-024** *Commit is local and derived.* The only transition into `committed` is the local evaluation (`T-COMMIT`): fresh feasibility for the same revision hash, a consent and an unexpired reservation of **every** participant, and the local principal's own inventory hold (INV-COMMIT-ONLY-VIA-EVALUATE, INV-COMMIT-GUARDS). There is no commit command and no commit statement.
- **CRP-STM-025** *Revisions.* A new revision from the coordinator clears **all** consents and reservations (`T-REVISE-NEXT`); a replay of the head is idempotent; a revision that does not extend the head (wrong parent hash or number) freezes the subject with reason `fork_detected` instead of choosing a winner; a revision with a lower number than the head is `MUTINY_REVISION_STALE`; a change of the participant set requires a new proposal.
- **CRP-STM-026** *Freezing.* A subject is frozen (never silently continued) on: `fork_detected`, `conflicting_promise` (two live subjects reserve the same giver and item), `reservation_expired`, `reservation_released` (release after commit), `local_reservation_lost` (committed but the local hold is gone), and `restore_requires_review` (a committed subject after backup restore; it is never re-committed automatically, INV-NO-AUTO-RECOMMIT). Every transition into `frozen` carries a reason (INV-FREEZE-HAS-REASON).
- **CRP-STM-027** *Withdrawals.* `decline` and `dropout` by any participant and `cancel` by the coordinator only (`FORBIDDEN_COORDINATOR` otherwise) are never blocked by the consent deadline (INV-WITHDRAW-ALWAYS); they end in `declined` or `cancelled`. Time moves a `proposed` subject to `cancelled` with reason `consent_timeout` when `max(now, lastObservedAt) >= consentDeadline`.
- **CRP-STM-028** *Clock.* The local clock observation is monotone: `lastObservedAt = max(now, lastObservedAt)` and is applied at the start of every operation.
- **CRP-STM-029** *Not modelled (Spec-only).* Counter-offers, revisions per author turn, consent equivocation detection, handover, compensation, dropout phases, relay mirrors, mutex, rate limits, and the canonical statement schemas.

**Guards** (machine `mutiny-proposal.json`; ascending order within an event):

| Guard | Order | Holds in | On failure | Meaning |
|---|---|---|---|---|
| `G_NOT_TERMINAL` | 0 | any | NOOP | The current state, after tick, is not cancelled, declined or frozen. For ingest a terminal state returns the state unchanged WITHOUT verifying the statement (index.ts:150); for revise it is an error. |
| `G_PROPOSED_ONLY` | 0 | any | MUTINY_CYCLE_FROZEN | After tick the status is proposed (committed and terminal states reject revisions). |
| `G_VERIFIED` | 1 | any | VALIDATION_FAILED | The envelope passes signature-layer verification (CR-PROTO-0003) at the local time, with the expected type (and for revise the coordinator as expected author). |
| `G_PREPARE_VALID` | 2 | any | TypeError (collapsed to VALIDATION_FAILED at the command layer) | The payload is a valid proposal snapshot: exact keys; 2..8 legs forming a canonical elementary ring (CR-PROTO-0004 section 9); createdAt in 0..now; consentDeadline in [createdAt+1h, createdAt+7d] and > now; executionWindowMs in [1d, 30d]; consentDeadline + executionWindow - createdAt <= 30d; coordinator is a giver; one currency; no wantCreatedAt after createdAt; revisionNo 1..20; previousHash null iff revisionNo is 1; revisionHash = sha256 hex of the canonical JSON of the snapshot. |
| `G_COORDINATOR_AND_PARTICIPANT` | 3 | any | FORBIDDEN_PROPOSAL | Envelope author equals snapshot.coordinatorId, the local principal is a participant (a giver of some leg), and revisionNo is 1. |
| `G_SAME_SUBJECT` | 3 | any | FORBIDDEN_PROPOSAL | For revise: subjectId and coordinatorId equal those of the current proposal. |
| `G_SAME_HASH` | 4 | any | (branch) | branch same: the revisionHash equals the current one (idempotent replay). |
| `G_NOT_STALE` | 5 | any | MUTINY_REVISION_STALE | revisionNo is not below the current revisionNo. |
| `G_PARENT_OK` | 6 | any | (branch fork: frozen with reason fork_detected) | branch next: previousHash equals the current revisionHash and revisionNo equals the current revisionNo + 1. |
| `G_PARENT_BAD` | 6 | any | (branch) | branch fork: the parent hash or the revision number does not follow the current head. |
| `G_SAME_PARTICIPANTS` | 7 | any | TypeError | The sorted set of participants equals the current one; a change requires a new proposal (message 'Participant changes require a new proposal', no stable code). |
| `G_PARTICIPANT` | 2 | any | FORBIDDEN_PARTICIPANT | The author is a participant of the current proposal. |
| `G_NEW_EVIDENCE` | 3 | any | NOOP | No envelope with this cid is already in the evidence. |
| `G_CURRENT_REVISION` | 4 | any | MUTINY_CONSENT_STALE_REVISION | payload.subjectId and payload.revisionHash equal the current ones, and (for every type except reservation and reservation_release) payload.revisionNo equals the current revisionNo. |
| `G_ON_TIME` | 5 | any | MUTINY_CONSENT_LATE | For consent and reservation statements: envelope.createdAt is before the consent deadline (withdrawals and releases are exempt). |
| `G_CONSENT_SHAPE` | 6 | any | TypeError | Payload has exactly {subjectId, revisionHash, revisionNo}. |
| `G_RESERVATION_VALID` | 6 | any | MUTINY_LOCK_STATEMENT_INVALID | Payload has exactly {subjectId, revisionHash, giverId, itemId, expiresAt, holdId}; giverId is the author; itemId is the item of the author's leg; expiresAt is a canonical UTC timestamp, at least consentDeadline + executionWindowMs and after now. |
| `G_RELEASE_MATCHES_HOLD` | 6 | any | MUTINY_LOCK_STATEMENT_INVALID | Payload has exactly {subjectId, revisionHash, giverId, itemId, holdId, reason}; reason is released, withdrawn or expired; giver and item are the author's; a reservation by the author with the same holdId is recorded. |
| `G_WITHDRAWAL_SHAPE` | 6 | any | TypeError | Payload has exactly {subjectId, revisionHash, revisionNo, reason} with reason decline, dropout or cancel. |
| `G_COORDINATOR_ONLY` | 7 | any | FORBIDDEN_COORDINATOR | For cancel: the author is the coordinator. |
| `G_DEADLINE_REACHED` | 1 | any | (branch) | max(now, lastObservedAt) >= consentDeadline while proposed. |
| `G_RESERVATION_LOST_OR_EXPIRED` | 1 | any | (branch) | While committed, some participant has no reservation evidence or its expiresAt is not a valid date or is <= the observed time. |
| `G_FEASIBLE_FRESH` | 1 | any | (branch none) | The report is feasible, names the current revisionHash, checkedAt <= lastObservedAt and lastObservedAt - checkedAt <= 600000 ms. |
| `G_ALL_CONSENT_AND_RESERVATION` | 2 | any | (branch none) | Every participant has a consent and a reservation in the evidence, the reservation unexpired at lastObservedAt. |
| `G_OWNS_LOCAL_HOLD` | 3 | any | (branch none) | Repository layer: the local principal owns its inventory hold for this proposal (the report is ANDed with this). |
| `G_SHARED_HELD_ITEM` | 1 | any | (not applicable) | Another live subject holds an unexpired reservation on the same (giver, itemId). |
| `G_HOLD_MISSING` | 1 | any | (not applicable) | Repository layer: committed but the local principal does not own its hold. |

**Transitions** (`same` = state unchanged; a reason accompanies every move into a terminal state):

| Transition | Event | From | To | Revision | Guards | Effects / note |
|---|---|---|---|---|---|---|
| `T-OPEN` | open | absent | proposed | set:1 | G_VERIFIED, G_PREPARE_VALID, G_COORDINATOR_AND_PARTICIPANT | Evidence = [proposal]; consents and reservations empty. |
| `T-REVISE-SAME` | revise | proposed | same | none | G_PROPOSED_ONLY, G_VERIFIED, G_PREPARE_VALID, G_SAME_SUBJECT, G_SAME_HASH | Idempotent replay of the current head; evidence unchanged. |
| `T-REVISE-NEXT` | revise | proposed | same | +1 | G_PROPOSED_ONLY, G_VERIFIED, G_PREPARE_VALID, G_SAME_SUBJECT, G_NOT_STALE, G_PARENT_OK, G_SAME_PARTICIPANTS | New head; ALL consents and reservations are cleared; evidence appended. |
| `T-REVISE-FORK` | revise | proposed | frozen (fork_detected) | +1 | G_PROPOSED_ONLY, G_VERIFIED, G_PREPARE_VALID, G_SAME_SUBJECT, G_NOT_STALE, G_PARENT_BAD | A different revision that does not extend the head freezes the subject instead of choosing a winner; evidence appended. |
| `T-IGNORED-TERMINAL` | consent, reserve, release, decline, dropout, cancel | cancelled, declined, frozen | same | none |  | A terminal state ignores every statement without verifying it (index.ts:150). |
| `T-CONSENT` | consent | proposed, committed | same | +1 | G_VERIFIED, G_PARTICIPANT, G_NEW_EVIDENCE, G_CURRENT_REVISION, G_ON_TIME, G_CONSENT_SHAPE | consentCids[author] := cid; evidence appended. A consent in committed is still recorded. |
| `T-RESERVE` | reserve | proposed, committed | same | +1 | G_VERIFIED, G_PARTICIPANT, G_NEW_EVIDENCE, G_CURRENT_REVISION, G_ON_TIME, G_RESERVATION_VALID | reservationCids[author] := cid; evidence appended. |
| `T-RELEASE-PENDING` | release | proposed | same | +1 | G_VERIFIED, G_PARTICIPANT, G_NEW_EVIDENCE, G_CURRENT_REVISION, G_RELEASE_MATCHES_HOLD | The author's reservation entry is removed; evidence appended. |
| `T-RELEASE-COMMITTED` | release | committed | frozen (reservation_released) | +1 | G_VERIFIED, G_PARTICIPANT, G_NEW_EVIDENCE, G_CURRENT_REVISION, G_RELEASE_MATCHES_HOLD | A release after commit freezes the subject. |
| `T-DECLINE` | decline | proposed, committed | declined (decline) | +1 | G_VERIFIED, G_PARTICIPANT, G_NEW_EVIDENCE, G_CURRENT_REVISION, G_WITHDRAWAL_SHAPE | Any participant may decline; not subject to the consent deadline. |
| `T-DROPOUT` | dropout | proposed, committed | cancelled (dropout) | +1 | G_VERIFIED, G_PARTICIPANT, G_NEW_EVIDENCE, G_CURRENT_REVISION, G_WITHDRAWAL_SHAPE | Any participant may drop out; there is no substitution of participants. |
| `T-CANCEL` | cancel | proposed, committed | cancelled (cancel) | +1 | G_VERIFIED, G_PARTICIPANT, G_NEW_EVIDENCE, G_CURRENT_REVISION, G_WITHDRAWAL_SHAPE, G_COORDINATOR_ONLY | Only the coordinator may cancel. |
| `T-TICK-TIMEOUT` | tick | proposed | cancelled (consent_timeout) | +1 | G_DEADLINE_REACHED | Time moves the subject out of proposed; no statement is sent. |
| `T-TICK-PROPOSED` | tick | proposed | same | none |  | Only lastObservedAt advances (monotone). |
| `T-TICK-EXPIRED` | tick | committed | frozen (reservation_expired) | +1 | G_RESERVATION_LOST_OR_EXPIRED | A committed exchange whose evidence of any reservation is missing or expired is frozen. |
| `T-TICK-COMMITTED` | tick | committed | same | none |  | Only lastObservedAt advances. |
| `T-TICK-TERMINAL` | tick | cancelled, declined, frozen | same | none |  | Terminal states are unaffected. |
| `T-COMMIT` | evaluate | proposed | committed | +1 | G_FEASIBLE_FRESH, G_ALL_CONSENT_AND_RESERVATION, G_OWNS_LOCAL_HOLD | committedLocallyAt := lastObservedAt; commitFeasibility := the report. |
| `T-EVALUATE-NONE` | evaluate | proposed | same | none |  | Conditions not met: state unchanged. |
| `T-EVALUATE-OTHER` | evaluate | committed, cancelled, declined, frozen | same | none |  | evaluate acts only on proposed. |
| `T-CONFLICT` | conflict | proposed, committed | frozen (conflicting_promise) | +1 | G_SHARED_HELD_ITEM | Every subject involved in a double-promise is frozen; all subjects of the principal are re-evaluated together. |
| `T-CONFLICT-TERMINAL` | conflict | cancelled, declined, frozen | same | none |  | Terminal subjects are skipped. |
| `T-HOLD-LOST` | hold_lost | committed | frozen (local_reservation_lost) | +1 | G_HOLD_MISSING | Repository layer only. |
| `T-RESTORE-COMMITTED` | restore | committed | frozen (restore_requires_review) | backup | G_VERIFIED | A previously committed exchange is never automatically re-committed after restore. |
| `T-RESTORE-OTHER` | restore | proposed, cancelled, declined, frozen | same | backup | G_VERIFIED | The state is rebuilt from signed evidence and re-evaluated; terminal states are kept. |

**Rejections of (event, state) pairs** (every other pair is a transition above):

| Event | State | Code | Why |
|---|---|---|---|
| revise | committed | MUTINY_CYCLE_FROZEN | A committed exchange cannot be revised. |
| revise | cancelled | MUTINY_CYCLE_FROZEN | Terminal. |
| revise | declined | MUTINY_CYCLE_FROZEN | Terminal. |
| revise | frozen | MUTINY_CYCLE_FROZEN | Terminal. |
| revise | absent | none | Not applicable: a first revision is the open event. |
| consent | absent | none | Not applicable: no subject; the command layer opens a subject only from a proposal statement. |
| reserve | absent | none | Not applicable. |
| release | absent | none | Not applicable. |
| decline | absent | none | Not applicable. |
| dropout | absent | none | Not applicable. |
| cancel | absent | none | Not applicable. |
| tick | absent | none | Not applicable. |
| evaluate | absent | none | Not applicable. |
| conflict | absent | none | Not applicable. |
| hold_lost | absent | none | Not applicable. |
| hold_lost | proposed | none | Not applicable: the local hold only matters while committed (a missing hold simply prevents commit). |
| hold_lost | cancelled | none | Not applicable. |
| hold_lost | declined | none | Not applicable. |
| hold_lost | frozen | none | Not applicable. |
| restore | absent | none | Not applicable: restore rebuilds an existing record from evidence. |
| open | proposed | none | Not applicable: an existing subject receives proposal statements as revise. |
| open | committed | none | Not applicable. |
| open | cancelled | none | Not applicable. |
| open | declined | none | Not applicable. |
| open | frozen | none | Not applicable. |

**Invariants:**

| Invariant | Statement | Checked |
|---|---|---|
| `INV-TERMINAL-SINK` | No transition leaves cancelled, declined or frozen for another state. | machine |
| `INV-COMMIT-ONLY-VIA-EVALUATE` | The only transition into committed is the local evaluation. | machine |
| `INV-COMMIT-GUARDS` | Committing needs fresh feasibility for the same revision hash, a consent and an unexpired reservation for every participant, and the local hold. | machine |
| `INV-OPEN-FROM-ABSENT` | A subject is opened only from absent and only into proposed. | machine |
| `INV-WITHDRAW-ALWAYS` | decline, dropout and cancel are never blocked by the consent deadline. | machine |
| `INV-FREEZE-HAS-REASON` | Every transition into frozen carries a reason. | machine |
| `INV-NO-AUTO-RECOMMIT` | Restore never produces committed. | machine |
| `INV-ALPHA` | This machine covers only the alpha statement types; it is not the canonical consent machine of the planning documents. | machine |

## 12. Conformance vectors, schemas and checkers

**Status: informative.**

- `protocol/test-vectors/blindmatch/local-matcher.json` (603 cases) is generated by `protocol/tools/vectorgen/blindmatch/gen-local-matcher-vectors.mjs` from the TS matcher with `now = 1795651200000` (2026-11-26T00:00:00Z). Case shape: `{id, covers[], input:{criteria, candidates, options}, expect}` with `expect = {ok: true, value: [suggestion...]}` or `{ok: false, code}`. `options.signal` is the harness flag of CRP-LOC-017a (`"aborted"` for an already-cancelled token, removed from `options` before the call); every other `options` member is passed as is. `expect.value` is the array of suggestions `{ownerId, listingId, revision, cid}`; a result is equal iff the arrays are equal element by element (the order is part of the result, CRP-LOC-060), an error iff the code is equal. `covers` tags group the cases by rule (`validation`, `candidate`, `criteria`, `options`, `projection-schema`, `filter:*`, `limit:*`, `order:codepoint`, `precedence`, `duplicate`, `skip`, `unicode`, `nfc`, `lowercase`, `final-sigma`, `random`, `mixture`, ...). 170 cases are seeded random mixtures (the generator's LCG seed is fixed). All data is synthetic.
- `protocol/test-vectors/blindmatch/unicode-text.json` is the table check for the Unicode 17.0.0 data of CRP-LOC-027 (generated by `protocol/tools/vectorgen/blindmatch/gen-unicode-vectors.mjs` in the Node 22.23.5 / ICU 78.3 runtime recorded in `source.runtime`). It is a JSON object `{suite: "blindmatch-unicode-text", version: 1, source, cc_ranges, cf_ranges, cased_ranges, case_ignorable_ranges, lowercase_single, nfc_single, nfc_sequences, lowercase_sequences}`. Code points are JSON numbers; surrogate code points (U+D800..U+DFFF) occur in no table. `cc_ranges` (2 ranges), `cf_ranges` (21), `cased_ranges` (158) and `case_ignorable_ranges` (464) are ascending arrays of inclusive `[first, last]` pairs: the code points with General_Category `Cc`, with `Cf`, with the property Cased and with the property Case_Ignorable; a code point inside a range has the property and one outside does not. `lowercase_single` (1488 entries) and `nfc_single` (1120) are arrays of `[codePoint, [resultCodePoint, ...]]` that list **only** the code points whose context-free lower-case (respectively NFC) result differs from the code point itself, so an absent code point maps to itself; U+03A3 is listed as `[963]` (the non-final form, `Final_Sigma` needs context, CRP-LOC-029) and U+0130 as `[105, 775]`. `nfc_sequences` (2427) and `lowercase_sequences` (77, including the `Final_Sigma` contexts) are arrays of `[input, expected]` pairs of JSON strings and cover the context-dependent behaviour (reordering, composition, `Final_Sigma`). A table check passes iff the implementation reproduces every entry and every range membership.
- `protocol/schemas/local-match-input.schema.json` and `local-match-output.schema.json` (JSON Schema 2020-12) describe the matcher input and output. They express shapes, closure, enums, patterns, numeric bounds and counts; they **cannot** express the NFC and `Cc`/`Cf` rules, the UTF-16 bound on `query`, the code-point lengths where a regular expression would be needed in a flavour without `\p` classes, real-calendar validity of timestamps, the bindings of CRP-LOC-015, evidence consistency, uniqueness of (`ownerId`, `listingId`) or the order of the output (each is stated in a `$comment`). A document that validates is not thereby accepted by section 4.
- `protocol/state-machines/check_state_machine.py` checks both machine files; `protocol/state-machines/trace_intent.mjs` drives the real TS intent store through 819 event sequences of length 1 to 3 (nine events: `create` and, for `revise`, `activate`, `pause`, `erase`, the current revision or a wrong one) and writes `traces/intent-traces.json`, which `check_intent_trace.py` replays against `blindmatch-intent.json` (state, revision and error code after every step); `protocol/conformance/reference-python/verify_error_catalog.py` checks the catalogue against the TS literals, the module specs, the vectors and the Rust table; `protocol/conformance/reference-python/run_vectors.py` runs the Python reference implementations against the vector files (section 15).
- Supplemental cases that the committed vectors do not contain (accept side of the 512-unit and 256-character cycle ids, `null` options, unknown members, a lone-surrogate query, price with currency only, and others) are in `protocol/conformance/reference-python/supplement/`, generated by running the TS code (`gen_supplement.mjs`).
- `protocol/conformance/reference-python/mutation_check.py` runs 24 single-rule mutants of the two Python references in temporary copies and reports which of the vectors and the supplement kill them (section 15).

## 13. Known divergences

Numbering continues CR-PROTO-0004 (KD-17..KD-35). "Planning" is the specification tree outside `packages/` (`19_BlindMatch`, `docs/blindmatch/SPEC.md`, `02_LocalMutiny`).

| ID | Topic | Planning / other source says | TS does | Resolution here |
|---|---|---|---|---|
| KD-36 | Length unit | Earlier notes and the vector generator README describe `ownerId`, `cid` and `locale` limits as "UTF-16 units, switching to code points near a bound" | zod 4.6.7 `string().min/max` count **code points** (the UTF-16 shortcut is an optimization that never changes the answer); `title`, `description`, tags use kernel `boundedString` (code points); only `query` is explicitly UTF-16 units; `ownerId` additionally enforces canonical Ed25519 `did:key` (`CRP-DID-002`). Verified by execution | CRP-LOC-020, 021 state code points (and `CRP-DID-002` for `Did`); OD-22 (pin the zod version) |
| KD-37 | Intent schema id | Schema id `classrup.blindmatch.private_intent/v1` | Stored record type is `blindmatch.private_intent`; the row data holds no schema or version member | CRP-STM-002 states what is stored |
| KD-38 | Self-transitions | Lifecycle table of 9 transitions, none from a state to itself | `revise` from `draft`, `activate` from `active`, `pause` from `paused` succeed and bump the revision | CRP-STM-010; OD-25 |
| KD-39 | Revise and expiry | Validation rule V03 omits an expiry check on revise | `revise` rejects a new `expiresAt` that is not in the future (`EXPIRED`) | CRP-STM-011; OD-25 |
| KD-40 | Block list | Matching must exclude blocked owners and re-check blocks after the last awaited read | The session's `blockedOwners` port is optional; absent means "nobody is blocked" (fail-open). The recheck after the last read is implemented | CRP-LOC-105. Proposed: hosts MUST supply a block list (OD-25) |
| KD-41 | Session id case | n/a | Session request `id` uses zod `uuidv4` (accepts upper case); the store pattern is lower-case only, so an upper-case id passes the session check and is rejected by the store read with `VALIDATION_FAILED` | CRP-LOC-100, 102. Proposed: lower-case only in the request schema (OD-25) |
| KD-42 | `ownerId` minimum | n/a | Intent and store schemas accept `did:key:` alone (8 code points); the matcher requires canonical Ed25519 `did:key` (`CRP-DID-002`, 56 ASCII characters `did:key:z6Mk...`). A principal `did:key:` can create intents but every match fails with `VALIDATION_FAILED` | CRP-STM-001. Proposed: one `Did` type (`CRP-DID-002`, OD-25) |
| KD-43 | Clock bounds and codes | n/a | Store gate: safe integer `0..253402300799999`, else `PRECONDITION_FAILED`. Session and matcher: `0..8 640 000 000 000 000`, else `VALIDATION_FAILED` | CRP-STM-008, CRP-LOC-103; OD-25 |
| KD-44 | `CONFLICT_REVISION` for duplicate candidates | The code means optimistic-concurrency conflict (CTR-ERR-001) | Returned when the snapshot lists (`ownerId`, `listingId`) twice | CRP-LOC-071; OD-27 |
| KD-45 | Scoring and ranking | Planning BM-05 describes scoring, deterministic tie rules and stable ordering of ranked results | No score exists; output is boolean AND of filters sorted by (`ownerId`, `listingId`) | CRP-LOC-002, Annex A |
| KD-46 | Lone surrogates | Strict JSON excludes them (CRP-SER-005) | Accepted in every validated string (`cid`, `query`, `title`, `description`, tags, `locale`, ids, `blockedOwners`, `options.ownerId`); a lone low-surrogate `query` matches inside a supplementary character because substring search is by UTF-16 unit (verified: a query U+DE00 matches a title containing U+1F600) | CRP-LOC-018 Proposed: MUST reject as `VALIDATION_FAILED` (OD-20); a Rust `&str` cannot hold one, so the Rust matcher satisfies it by construction |
| KD-47 | "erased" terminal state | Lifecycle diagram has terminal state `erased` | No such state exists; erase deletes the row, leaving no trace; a second erase is `NOT_FOUND` | CRP-STM-003, 013 |
| KD-48 | Unicode data dependence | n/a | `Cc`/`Cf`, NFC, lower-casing, Cased and Case_Ignorable follow the runtime's ICU (Node 22.23.5: Unicode 17.0). A different runtime can accept or reject different inputs | CRP-LOC-027 pins them to the Unicode 17.0.0 data independently of any runtime; CRP-LOC-028; OD-23. Rust: lower-casing, Cased, Case_Ignorable and `Cf` are committed Unicode 17.0.0 tables checked against `unicode-text.json`, `Cc` is `char::is_control`; NFC through `unicode-normalization` 0.1.26 is Unicode **18.0.0** data and differs from the pin for sequences containing one of 34 code points (U+05C8, U+05C9, U+1ADE, U+1ADF, U+1AEC..U+1AF0, U+10ECB..U+10ECF, U+10EF0..U+10EF9, U+1D127, U+1D128, U+1D250..U+1D252, U+1D25B, U+1D25C, U+1D25F, U+1D280, U+1D281), which are unassigned in 17.0 and combining marks in 18.0; every single code point agrees. Release 0.1.25 of that crate embeds 17.0.0 (read from the crate source in the local registry, not run against the vectors): pinning it is an owner decision |
| KD-49 | Confidential modes | Planning BM-03 defines bilateral-confidential and advanced-confidential modes | The session accepts the two mode names and always returns `DEPENDENCY_UNAVAILABLE` without reading anything | CRP-LOC-101 step 4; Annex A |
| KD-50 | Restore across principals | n/a | The backup codec throws a plain `Error` (not a catalogue code) if the record's `ownerId` is not the restoring principal | CRP-STM-018 |
| KD-51 | Alpha proposal statements | Canonical `02_LocalMutiny/03_cycle_execution` modules specify consent, reservation and execution statements with a richer machine | `classrup.alpha.*` statement types with a smaller machine and throws that collapse to `VALIDATION_FAILED` | CRP-STM-020, 029; OD-28 |

## 14. Reference pseudocode (complete)

**Status: informative**, equivalent to sections 2 to 8. `fail(c)` aborts the call with code `c`. `cp(s)` is the number of code points, `u16(s)` the number of UTF-16 units, `nfc`, `lower`, `cat(c)` as in section 3.2. All integers are arbitrary precision. `canceled()` reads the cancellation token. Strings are well-formed (CRP-LOC-018).

```python
UUID7    = re(r'[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}')   # full match
DID_KEY  = re(r'did:key:z[1-9A-HJ-NP-Za-km-z]{46,48}')
REGION   = re(r'[0123456789bcdefghjkmnpqrstuvwxyz]{4,5}')
CURRENCY = re(r'[A-Z][A-Z0-9]{2,9}')
AMOUNT   = re(r'0|[1-9][0-9]{0,77}')
KINDS    = {'sell', 'wanted', 'giveaway'}
CONDS    = {'new', 'like_new', 'good', 'fair', 'poor', 'for_parts'}

def clean(s, lo, hi):                       # CleanText
    return is_str(s) and lo <= cp(s) <= hi and s == nfc(s) and not any(cat(c) in ('Cc', 'Cf') for c in s)

def did(s):                                 # Did (CRP-DID-002 / DIV-06): canonical Ed25519 did:key
    if not (is_str(s) and DID_KEY.full(s)): return False
    raw = base58btc_decode(s[9:])           # big-endian integer -> minimal bytes
    return len(raw) == 34 and raw[0] == 0xED and raw[1] == 0x01 and ('did:key:z' + base58btc_encode(raw)) == s

def sint(v, lo, hi): return is_int_number(v) and max(lo, -(2**53 - 1)) <= v <= min(hi, 2**53 - 1)

def valid_criteria(c):                      # returns normalized criteria or None
    if not is_obj(c) or not keys(c) <= {'query','categoryId','kind','condition','regionCell','price'}: return None
    q = c.get('query', '')
    if not (clean(q, 0, 120) and u16(q) <= 120): return None
    if 'categoryId' in c and not (is_str(c['categoryId']) and UUID7.full(c['categoryId'])): return None
    if 'kind' in c and c['kind'] not in KINDS: return None
    if 'condition' in c and c['condition'] not in CONDS: return None
    if 'regionCell' in c and not (is_str(c['regionCell']) and REGION.full(c['regionCell'])): return None
    if 'price' in c:
        p = c['price']
        if not is_obj(p) or not keys(p) <= {'currency','min','max'} or 'currency' not in p: return None
        if not (is_str(p['currency']) and CURRENCY.full(p['currency'])): return None
        for k in ('min', 'max'):
            if k in p and not (is_str(p[k]) and AMOUNT.full(p[k])): return None
        if 'min' in p and 'max' in p and int(p['min']) > int(p['max']): return None
    return {**c, 'query': q}

def valid_options(o):
    if not is_obj(o) or not keys(o) <= {'ownerId','now','blockedOwners','signal'}: return None
    if 'ownerId' not in o or 'now' not in o or not did(o['ownerId']) or not sint(o['now'], 0, 8_640_000_000_000_000): return None
    if 'blockedOwners' in o and not (is_list(o['blockedOwners']) and len(o['blockedOwners']) <= 2000
                                      and all(did(x) for x in o['blockedOwners'])): return None
    return o

def valid_projection(p):                    # section 2.4
    if not is_obj(p) or not keys(p) <= PROJECTION_KEYS or not REQUIRED_PROJECTION_KEYS <= keys(p): return None
    ok = (is_str(p['listingId']) and UUID7.full(p['listingId'])
          and did(p['ownerId'])
          and sint(p['revision'], 1, 2**53 - 1) and p['kind'] in KINDS
          and clean(p['title'], 3, 120) and is_str(p['description']) and 10 <= cp(p['description']) <= 5000
          and is_str(p['categoryId']) and UUID7.full(p['categoryId'])
          and ('condition' not in p or p['condition'] in CONDS)
          and is_list(p['tags']) and len(p['tags']) <= 10 and all(clean(t, 2, 30) for t in p['tags'])
          and is_str(p['locale']) and 2 <= cp(p['locale']) <= 35
          and is_str(p['regionCell']) and REGION.full(p['regionCell'])
          and is_bool(p['barterOptIn']) and p['availability'] in ('available', 'unavailable')
          and timestamp_ms(p['expiresAt']) is not None
          and (p['kind'] == 'wanted' or 'condition' in p) and (p['kind'] != 'sell' or 'value' in p))
    if 'value' in p:
        v = p['value']
        ok = ok and is_obj(v) and keys(v) == {'amount', 'currency'} and is_str(v['amount']) and AMOUNT.full(v['amount']) \
                and is_str(v['currency']) and CURRENCY.full(v['currency'])
    return p if ok else None

def valid_candidate(r):                     # section 2.3 + CRP-LOC-014
    if not is_obj(r) or keys(r) != CANDIDATE_KEYS: return None
    if not (did(r['ownerId']) and is_str(r['listingId']) and UUID7.full(r['listingId'])
            and sint(r['remoteRevision'], 1, 2**53 - 1) and is_str(r['cid']) and 1 <= cp(r['cid']) <= 200
            and is_list(r['envelopes']) and 1 <= len(r['envelopes']) <= 2
            and is_list(r['evidenceCids']) and 1 <= len(r['evidenceCids']) <= 2
            and all(is_str(e) and 1 <= cp(e) <= 200 for e in r['evidenceCids'])
            and timestamp_ms(r['observedAt']) is not None and is_bool(r['conflicted'])):
        return None
    e = r['evidenceCids']
    if len(e) != len(r['envelopes']) or e[0] != r['cid']: return None
    if r['conflicted'] != (len(e) == 2 and e[0] != e[1]): return None
    return r

def match_local_candidates(criteria, candidates, options, canceled):
    if not is_list(candidates):                                     fail('VALIDATION_FAILED')   # L1
    if len(candidates) > 128:                                       fail('PAYLOAD_TOO_LARGE')   # L2
    if not is_obj(options) or ('blockedOwners' in options and not (is_list(options['blockedOwners'])
            and len(options['blockedOwners']) <= 2000)):            fail('VALIDATION_FAILED')   # L3
    if not is_obj(criteria) or ('query' in criteria and not (is_str(criteria['query']) and u16(criteria['query']) <= 120)) \
            or ('price' in criteria and not is_obj(criteria['price'])): fail('VALIDATION_FAILED')
    o = valid_options(options); c = valid_criteria(criteria)        # L4
    if o is None or c is None:                                      fail('VALIDATION_FAILED')
    if canceled():                                                  fail('PRECONDITION_FAILED') # L5
    blocked, seen, out, q = set(o.get('blockedOwners', [])), set(), [], lower(c['query'])
    for cand in candidates:                                         # L6
        if canceled():                                              fail('PRECONDITION_FAILED')
        r = valid_candidate(cand)
        if r is None:                                               fail('VALIDATION_FAILED')
        key = (r['ownerId'], r['listingId'])
        if key in seen:                                             fail('CONFLICT_REVISION')
        seen.add(key)
        p = None
        if r['projection'] is not None:
            p = valid_projection(r['projection'])
            if p is None or p['ownerId'] != r['ownerId'] or p['listingId'] != r['listingId'] \
                    or p['revision'] != r['remoteRevision']:        fail('VALIDATION_FAILED')
        if (p is None or r['conflicted'] or r['ownerId'] == o['ownerId'] or r['ownerId'] in blocked
                or p['availability'] != 'available' or timestamp_ms(p['expiresAt']) <= o['now']):
            continue                                                # skip rules
        if 'categoryId' in c and p['categoryId'] != c['categoryId']: continue
        if 'kind' in c and p['kind'] != c['kind']: continue
        if 'condition' in c and p.get('condition') != c['condition']: continue
        if 'regionCell' in c and not p['regionCell'].startswith(c['regionCell']): continue
        if 'price' in c:
            v, pr = p.get('value'), c['price']
            if v is None or v['currency'] != pr['currency']: continue
            if 'min' in pr and int(v['amount']) < int(pr['min']): continue
            if 'max' in pr and int(v['amount']) > int(pr['max']): continue
        if q and q not in lower(nfc(p['title'] + ' ' + p['description'] + ' ' + ' '.join(p['tags']))): continue
        out.append({'ownerId': r['ownerId'], 'listingId': r['listingId'], 'revision': r['remoteRevision'], 'cid': r['cid']})
    if canceled():                                                  fail('PRECONDITION_FAILED') # L7
    return sorted(out, key=lambda s: (code_points(s['ownerId']), code_points(s['listingId'])))  # L8
```

`timestamp_ms(s)` returns the instant of section 3.3 in milliseconds, or `None` if `s` is not a valid `Timestamp`; `code_points(s)` is the list of the code points of `s`. The projection key sets are the 15 members of section 2.4 (required: all except `condition` and `value`); `CANDIDATE_KEYS` is the nine members of section 2.3.

## 15. Independent verification

**Status: informative.** An implementation of sections 2 to 8 in Python 3 (standard library only), `protocol/conformance/reference-python/local_matcher.py`, was written from the text of this document and is run against `local-matcher.json` and the supplement by `run_vectors.py`. The result of the run is recorded below. Limits of this evidence: the same author wrote the specification and the reference, so the reference shares the author's understanding of the TS code; the vectors are generated from the TS code, so agreement shows that the specification reproduces the TS behaviour on those inputs, not that the TS behaviour is right; Python's `unicodedata` carries Unicode 15.1, not the pinned 17.0 (CRP-LOC-027), so disagreements on characters assigned after 15.1 are expected and are reported as Unicode drift, not as specification defects.

**Result** (command `python3 -B protocol/conformance/reference-python/run_vectors.py`):

| Suite | File | Cases | Agree |
| --- | --- | --- | --- |
| Local matcher | `protocol/test-vectors/blindmatch/local-matcher.json` | 603 | 603 |
| Supplement, local and cycle, ordinary cases | `protocol/conformance/reference-python/supplement/*.json` | 43 | 43 |
| Supplement, cases with `knownDivergence` | same | 4 | reference agrees with TS on 2 (KD-30 unknown edge member, KD-46 lone surrogate in a `cid`), differs from TS on 2 (KD-31 array coerced to `currency`, KD-46 lone low surrogate in `query` matching inside an astral character), as the specification intends |
| Cycle engine, for comparison | `protocol/test-vectors/matching/cycle-discovery.json` | 806 | 806 (CR-PROTO-0004 section 18) |

**Blind implementation.** A second implementation, `protocol/conformance/blind/matching/local_matcher.py`, was written from the text of the earlier revision of this document (no TS source, no first reference; the layout of `local-matcher.json` is described in section 12, the layout of `unicode-text.json` was not and is now) and updated for `CRP-DID-002` `did:key` decoding (DIV-06); `python3 -B protocol/conformance/blind/matching/run_vectors.py` reports local 603 of 603 (and cycle 806 of 806, CR-PROTO-0004 section 18) and the same table differences against Python's bundled `unicodedata` as below. The questions it recorded are in `protocol/conformance/blind/matching/SPEC-GAPS.md`; this revision answers them as follows: the layout of `unicode-text.json` (section 12), the definition of `Cc`/`Cf`/NFC/`lower` as pinned data (CRP-LOC-022, 027), `Final_Sigma` (CRP-LOC-029), the position of the `projection` type test (CRP-LOC-030, 032; both Python references give `CONFLICT_REVISION` for a duplicate whose projection is a number, a string or an array and `VALIDATION_FAILED` without the duplicate, checked), the harness flag `options.signal` (CRP-LOC-017a) and lone surrogates (CRP-LOC-018, Proposed). Same limit as above: the evidence shows that the text is sufficient, not that the TS behaviour is right.

**Unicode drift.** The table checks of `unicode-text.json` against Python 15.0/15.1 differ in 55 of 1488 `lowercase_single` entries (code points assigned or re-mapped after Unicode 15.1) and in none of the Cc, Cf, `nfc_single` (1120), `nfc_sequences` (2427) and `lowercase_sequences` (77) entries. None of the 55 characters occurs in any string of `local-matcher.json` or `local-supplement.json` (checked), which is why all 603 cases agree; a Python 3 release with Unicode 17.0 data is needed to claim agreement on the full pinned table (unverified, CRP-LOC-027).

**Mutation check** (`python3 -B protocol/conformance/reference-python/mutation_check.py`, 24 single-rule mutants of the two references, run in temporary copies; the baseline passes and every non-expected mutant is killed): 22 killed, 2 expected survivors. The 10 cycle mutants (imbalance quantum without the ceiling, code-point instead of UTF-16 order, expansion budget checked before the clock, 501 instead of 500 candidates, `cyclesFound` counted after the filters, `localPrincipal: null` treated as absent, no currency rule, no inventory-item reuse check, greedy selection ignoring used items, budget off by one) are all killed; the `localPrincipal: null` mutant only by the supplement. Of the 14 local mutants, 12 are killed by the 603 vector cases and supplement; the two expected survivors are: (1) `loc-abort-checked-late` (removal of check L5, cancellation observed after option validation and before the first candidate: checks L6 and L7 produce the same result for every committed input); and (2) `loc-sort-utf16` (UTF-16 instead of code-point sort on `ownerId`/`listingId`: under `CRP-DID-002`, every valid `ownerId` is a canonical 56-character ASCII Ed25519 `did:key` and every valid `listingId` is a 36-character ASCII `UuidV7`, so UTF-16 code-unit order and Unicode code-point order coincide on all valid inputs, section 6).

**Schemas.** `validate_schemas.py` validated all 350 successful local inputs against `local-match-input.schema.json` and all 579 `expect` values against `local-match-output.schema.json` on the pre-DIV-06 579-case suite (178 of 227 error cases rejected by schema alone; not re-executed here after the 603-case `CRP-DID-002` expansion because `jsonschema` is not installed in the verification VM, though both schemas were updated for `CRP-DID-002`).

**Intent lifecycle trace check.** `node protocol/state-machines/trace_intent.mjs --check protocol/state-machines/traces/intent-traces.json` regenerates the traces from the real TS store and reports `identical: 819 traces`; `python3 -B protocol/state-machines/check_intent_trace.py` replays them against `blindmatch-intent.json` using only the machine's transition table, rejection list and the `onFail` code of `G_REV`: `819/819 traces agree with blindmatch-intent (2358 steps checked)`, 18 distinct outcomes (event, stale or current revision, ok, code) exercised. Four mutants of the machine file (`T-PAUSE.to`, `T-ACTIVATE.to`, `T-ERASE.revisionEffect`, `T-REVISE.revisionEffect`) are rejected by the replay (794, 794, 793 and 794 of 819 traces agree). Scope: valid input, enabled store, clock before expiry, constant generated id; the disabled store, expiry, capacity, foreign owners, invalid input and restore are covered only by the package's own tests and by reading the source.

**Not verified by this evidence.** (a) The session coordinator (section 10) has no vectors and no trace check; it was derived from the TS source and the 27 tests of `packages/blindmatch` (`npx vitest run packages/blindmatch`: 2 files, 27 tests passed). The intent lifecycle is checked only on the traces above; `check_state_machine.py` checks the internal consistency of the machine file. (b) The Mutiny proposal machine (section 11) is alpha and has no vectors and no conformance target. (c) Restore over an existing row (CRP-STM-018) is unverified. (d) The pseudocode of section 14 was written by the same author as the reference; section 14 is the specification, the Python file is a second reading of it.


## Annex A. BlindMatch features that are Spec-only

**Status: Spec-only.** Nothing in this annex exists in code. It is listed so that implementers do not infer behaviour from the planning documents (`docs/blindmatch/SPEC.md` BM-01..BM-08, `19_BlindMatch`).

- **A.1 Modes** (BM-03). *Bilateral confidential* (private set intersection or multi-party computation of a bounded predicate by a reviewed provider) and *advanced confidential* (optional homomorphic or MPC provider, exact comparisons, weighted scoring) are described with their allowed claims. The code accepts the mode names and returns `DEPENDENCY_UNAVAILABLE` (KD-49). *Public matching* by the existing engine is the local matcher of this document. A confidential mode MUST NOT silently fall back to local matching.
- **A.2 Contracts** (BM-04). `MatchAuthorization` (owner-signed purpose, fields, audience, scope, intent revision binding, expiry, revocation), future remote jobs, future cross-party suggestions, `DisclosureGrant`, `TradeProposalRef`, future intent extensions (have/want roles, quantity, soft rules) and the provider boundary (pending, verified eligible, verified ineligible, failed, cancelled, unknown) are design sketches, "not frozen wire format". None has a schema, a statement type or a vector.
- **A.3 Matching semantics** (BM-05). Bilateral eligibility (both sides' hard constraints, both authorizations current, compatible revisions, neither participant blocked; price overlap as buyer maximum >= seller minimum in one exact currency), scoring before and after hard constraints, deterministic tie rules and stable ordering for ranked results, and cycle search over authorized snapshots are described. The local matcher implements the hard-constraint conjunction for **one** side only and sorts by identifier; the cycle search that exists is CR-PROTO-0004 over Mutiny edges, with no link to BlindMatch intents (KD-45).
- **A.4 Lifecycle extras** (BM-06). Retention and recovery rules beyond "erase deletes the row" (CRP-STM-013), cross-domain erasure and consent/disclosure flows are not implemented; the intent store erases only its own rows and says so (`I:62-65`).
- **A.5 Release gates.** Real-device 128-candidate latency and memory, screen-reader qualification, activation budgets and cross-domain erasure remain open gates in the planning documents; no release is claimed.
