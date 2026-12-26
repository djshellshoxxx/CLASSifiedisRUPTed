# OWNER-DECISIONS — Open decisions for the project owner

Spec set: CR-PROTO `0.1.0-draft`, 2026-12-16. Status: **all entries OPEN**. The specifications, schemas and SDK do not decide any of them: where a document must choose to be usable, it follows the behaviour of the existing TypeScript code (the oracle for existing behaviour) and marks the choice here. Nothing in this file is legal advice.

How to close an entry: record the outcome as the next numbered decision in `DECISIONS.md` (last used: D10) and, where the outcome changes wire behaviour or boundaries, as an ADR (last used: ADR-0016, next ADR-0017). Then update the rule IDs listed under "Affects" and move the KD entry to "resolved". Entries are never deleted or renumbered.

## Summary

| ID | Decision | Default recommended | Blocks |
|---|---|---|---|
| OD-01 | Licence, copyright holder, patent grant, brand | Apache-2.0 code; permissive doc licence for specs; CC0 vectors | Any publication, external contribution |
| OD-02 | Alpha → canonical envelope boundary | Canonical for all new federated statements; alpha frozen, read-only; bridge by re-signing | App interop with SDK; stable CR-PROTO-0003 |
| OD-03 | Identity, device authority, key lifecycle | Keep not-checked in 0.x; specify before any relay | Delegation, revocation, relay acceptance |
| OD-04 | Parser ownership and licensing | Decide before any parser is added; contract crate only for now | `classrupted-parser-api` content |
| OD-05 | Canonicalizer unification | JCS for protocol; kernel canonicalizer documented as non-interoperable until differential run | Cross-implementation hashing of app data |
| OD-06 | Crate names, publication, MSRV, trademark | Reserve names; keep `publish = false` | crates.io release |
| OD-07 | Number domain (integers > 2^53, floats) | Keep binary64 for v1; guidance strings; revisit in v2 | Vectors, Rust codec numbers |
| OD-08 | Time rules (`createdAt` grammar, skew, `maxAge`) | Adopt strict grammar before real data exists | Portability of verifiers |
| OD-09 | Unknown top-level members (SCH-2) | Accept at signature layer; reject in record layer for registered types | Relay forwarding rules |
| OD-10 | TS-leniency posture (BOM, `seq` range, absent payload, `createdAt`) | Rust strict (portable); fix TS later | CC-3 definition, differential tests |
| OD-11 | Chain and dedup semantics | Defer to the record-layer phase | CRP-ENV-070/071 |
| OD-12 | Signing-domain inventory and raw prefixes | Record current layouts in the inventory; unify with OD-02 | CRP-SEC-042/045/046 |
| OD-13 | SDK 1.0 scope vs Spec-only areas | 1.0 = codec, crypto, envelope, request signatures, matching | README claims, durability rules |
| OD-14 | Error-catalogue ownership, drift control, API names | `error-codes.json` is the single source; CI drift check | Rust `ErrorCode`, TS parity |
| OD-15 | Algorithm agility, post-quantum, DID methods | None in v1; decide before 1.0 | A future `v=2` |
| OD-16 | Security-findings tracker reconciliation | Update S3-04, keep others open | Readiness statements |
| OD-17 | Which module-spec matching features become protocol-normative | None in 0.x; CC-6a/CC-6b/CC-6c describe only what the code does | Scope of CC-6a, CR-PROTO-0004 Annex B |
| OD-18 | Matching error-code vocabulary and `MUTINY_GRAPH_TOO_LARGE` status | Per-message `MUTINY_INVALID_*` codes (Proposed); keep 422 for graph size | Rust `MatchErrorCode`, TS parity, HTTP bindings |
| OD-19 | Determinism under time budgets | Time budget stays non-deterministic; vectors use scripted clocks | Cross-implementation result comparison |
| OD-20 | Strictness of matching input (unknown members, coerced types, lone surrogates) | Strict as Proposed rules in the Rust SDK; TS unchanged until approved | CRP-CYC-012..014, CRP-LOC-018 |
| OD-21 | Stability and domain separation of `cycleKey` and `inputHash` | Keep bare `digest(JCS(...))` in 0.x; decide before a consent protocol references the key | Proposal and consent references |
| OD-22 | Length units of ids and text fields (UTF-16 units vs code points) | Per component as measured; pin zod 4.6.7 and test it | Rust field validators, vectors |
| OD-23 | Unicode version pin for matching text rules | Pin Unicode 17.0 with published tables | Rust `Cc`/`Cf`, NFC and lower-casing |
| OD-24 | Tolerance and compensation filtering of cycles | Ranking only; no exclusion | Planning MNY-5, CRP-CYC-111 |
| OD-25 | Intent lifecycle and session semantics | Keep self-transitions and revise expiry; adopt the small Proposed fixes | CC-6c, KD-38..43 |
| OD-26 | Admission versus engine money domain (denial of service by one edge) | Tighten admission to the engine domain | Edge admission, CRP-CYC-152/161 |
| OD-27 | `CONFLICT_REVISION` for duplicate local candidates | Keep in 0.x; adopt a validation code when TS may change | CRP-LOC-071, vectors |
| OD-28 | Alpha trade-proposal statement types vs canonical envelope | Alpha machine stays informative, not a conformance target | CRP-STM-020..029 |
| OD-29 | Default conformance profile of the SDK (`Compat` vs `Portable`) | `Portable` default before the first release; `Compat` explicit opt-in for legacy-TS parity | Facade API, CRP-PRF-002, CRP-SEC-070/077 |
| OD-30 | NFC Unicode version of the `nfc` feature (Unicode 18 vs the 17.0 pin) | Pin `unicode-normalization` to a Unicode 17.0 release if verified against the vectors, else keep the documented 34-code-point divergence | Claim of Unicode 17.0 conformance for `nfc` |
| OD-31 | Signer-side strictness (Signature-Input bound, method token, ID-7 `createdAt`) | Bound at signing in SDK and TS together; today parity with TS | CRP-SIG-074/075, CRP-ENV-005, KD-58/61 |
| OD-32 | TypeScript app fixes surfaced by the differential work (`__proto__` member, nonce eviction, float/depth quirks) | App team fixes in a separate change; spec and SDK already strict | KD-52/53/55/56/59, app security posture |
| OD-33 | Rust-only SDK hardening choices (limit clamp, zero-seed refusal, parser executor isolation) | Keep as implemented; require host isolation for untrusted parsers | CRP-CYC-022, CRP-IP-004/005, 0.x API |
| OD-34 | Reserved top-level member names (`__proto__`): ordinary signed member (spec/SDK) or rejected (app port) | Reserve the name: reject in spec, SDK and TS alike | CRP-ENV-010, CRP-SER-006, KD-56, IR-014 |
| OD-35 | Request method case mapping, KD-65 (Unicode-version dependence of `@method` and header-name folding) | Require RFC 9110 tokens (ASCII) for the method and every looked-up or covered header name, signer and verifier, with ASCII-only folding; decide with OD-31 | CRP-SIG-075 leaving Proposed, a CC-5 claim that holds across toolchains |
| OD-36 | `sign_envelope` with an invalid `Limits.max_depth` and a present `ext` reports `VALIDATION_FAILED`, not `INTERNAL` | Map invalid options to `INTERNAL` there too (two lines and a test) | CRP-SER-017 (1) at every entry point |
| OD-37 | Iterative `Drop` for hand-built `Value`s (API shape) | Keep as documented in 0.x; revisit before 1.0 | Abort-free handling of caller-built deep values |

## OD-01 Licence, copyright holder, patent grant, brand

- **Question.** Under what terms are the Rust SDK, the specifications and the test vectors published, who holds copyright, is there an express patent grant, and may the CDL/ClassRupted marks be used by implementers?
- **Facts.** No LICENSE/COPYING/NOTICE exists; every `package.json` is private with no licence; `sdk/rust/Cargo.toml` has `publish = false`; no copyright holder is named (IP-BOUNDARY section 1). Hosted repository settings and other branches were not checked.
- **Options.** (A) Apache-2.0 for code, a permissive documentation licence (CC BY 4.0 or Apache-2.0) for specs, CC0 for vectors. (B) MIT/Apache-2.0 dual for code. (C) Source-available or copyleft (AGPL) for code, open spec. (D) Keep everything unpublished.
- **Recommended default.** A: an express patent grant matters for a protocol others implement; CC0 vectors remove friction for conformance suites; trademark policy separate from copyright.
- **Blocks.** Publishing crates or specs; accepting external contributions (CRP-IP-011); licence-compatibility sign-off against the CRP-IP-010 inventory (`protocol/schemas/third-party-inventory.json`); any SPDX header.
- **Affects.** IP-BOUNDARY, `Cargo.toml` metadata, README.

## OD-02 Alpha → canonical envelope boundary

- **Question.** The app signs the legacy alpha envelope (hex `cid`, 1 MiB, exact 10-key set, `ext` required, per-subject chains, `classrup.alpha.*` types). The fixtures, module spec and TS library define the canonical envelope (base64url `cid`, 256 KiB canonical, unknown members signed, per-`(author, signerKey, stream)` chains, `classrup.federation.*` types). Which is the interoperable format, and how does one become the other?
- **Options.** (A) Canonical everywhere; app migrates by re-signing (CRP-VER-032). (B) Dual-stack discriminated by `cid` shape (71 vs 50 chars), alpha frozen. (C) Alpha kept as the local-only format, canonical for federation. (D) Change the canonical format to match alpha (rejects the existing vectors and module spec).
- **Recommended default.** B now, converging to A: all new federated statements canonical; alpha read-only; migration is re-signing, never rewriting. Per-subject chains remain a record-layer concern.
- **Blocks.** App ↔ SDK interoperability; stability of CR-PROTO-0003; conformance vectors for app data.
- **Affects.** CRP-ENV-011..013, CRP-VER-033, CRP-SEC-044, Annex A, KD-12.

## OD-03 Identity, device authority and key lifecycle

- **Question.** Who may sign for an author? How are devices delegated, keys rotated, revoked and recovered, and what does a verifier check?
- **Facts.** Verification uses `ext.signerKey` else `author`; delegation, revocation and rotation have specifications (`16_Security/02_cryptography/mod_management`, F07) and no code (CRP-ENV-074/075; tracker S3-03).
- **Options.** (A) Implement the full specified lifecycle before any relay. (B) Minimal: author-signed delegation statement and revocation list. (C) Signature layer stays not-checked in 0.x; callers state "not checked".
- **Recommended default.** C for 0.x (already the behaviour); define B before any relay or inbox accepts third-party envelopes.
- **Blocks.** Relay acceptance rules; any claim that a statement is "authorized"; key-loss recovery story.
- **Affects.** CRP-ENV-015/074/075, CRP-SEC-043/060..062.

## OD-04 Parser ownership and licensing

- **Question.** Will there be a proprietary parser, who owns it, under what licence, and is it distributed with or apart from the SDK?
- **Facts.** None exists (IP-BOUNDARY section 1). `classrupted-parser-api` holds the contract and the host side only: the `Parser` trait, the plain-data types, `ParseLimits`, the executor `run_parser` with its non-validating `check_json_bounds`, a static `Registry` and one synthetic parser that counts bytes and lines; it contains no parser for any real format (CRP-IP-002).
- **Options.** (A) No proprietary parser; contract crate only for synthetic and open parsers. (B) Proprietary parser outside the repository, linked by the host. (C) Proprietary parser distributed separately under its own licence.
- **Recommended default.** A until the owner names a concrete component; if B or C, CRP-IP-001..012 apply unchanged.
- **Blocks.** Content of `classrupted-parser-api`; CI allow-list.
- **Affects.** IP-BOUNDARY, ARCHITECTURE.

## OD-05 Canonicalizer unification

- **Question.** The repository has three canonicalizers: strict JCS (`primitives.ts`), kernel `canonicalJson` (omits `undefined`, honours `toJSON`, no surrogate or depth checks) and the alpha `strictCanonicalJson` wrapper. They are not byte-equal on edge cases (CR-PROTO-0002 KD-03).
- **Options.** (A) Migrate all callers to strict JCS (changes hashes of stored records). (B) JCS for the protocol; kernel canonicalizer documented as non-interoperable and local-only. (C) Restrict the kernel canonicalizer to the domain where it equals JCS and fail otherwise.
- **Recommended default.** B now; run a differential over real stored data, then choose C or A with a migration plan.
- **Blocks.** Cross-implementation hashing of application data (comms consent cid, currency snapshot digest, vault records).
- **Affects.** CRP-SER-*, Annex C, CRP-VER-034.

## OD-06 Crate names, publication, MSRV, trademark

- **Question.** Final crate names (`classrupted-*`), crates.io publication, the MSRV policy (workspace declares 1.88, verified with rustc 1.88.0; set by the `sha2` 0.11.3 dependency) and use of the project name as a mark.
- **Options.** (A) Reserve names, publish after OD-01. (B) Rename before reservation. (C) Never publish; vendor only.
- **Recommended default.** A. Keep `publish = false` until OD-01 closes.
- **Blocks.** crates.io release; CRP-VER-043.

## OD-07 Number domain

- **Question.** v1 numbers are binary64 (ECMAScript semantics); integers beyond ±(2^53−1) are silently rounded, `1e-400` becomes 0, `-0` canonicalizes to `0` (CRP-SER-008, KD-02, KD-05). Keep, or reject non-safe integers?
- **Options.** (A) Keep for v1 and publish guidance (decimal strings for money; CRP-SER-009). (B) Reject non-safe integers and non-finite results at parse (stricter than TS). (C) Add a lossless integer type in a future version.
- **Recommended default.** A for `v=1` (byte compatibility with TS vectors), C to be considered for `v=2`.
- **Blocks.** Rust codec number handling and vectors; money and quantity types in later specs.

## OD-08 Time rules

- **Question.** `createdAt` grammar (RFC 3339 millisecond UTC for producers, RFC 3339 for verifiers, versus TS `Date.parse`), future skew (10 min), registry `maxAge`, public timestamp flooring (hour).
- **Options.** (A) Strict grammar now (CRP-ENV-005). (B) Match TS exactly (non-portable across engines). (C) Grammar strict, clock rules left to record layer.
- **Recommended default.** A and C: no real data depends on the lenient parse (no production consumer of the canonical envelope).
- **Blocks.** Portability of verifiers; KD-07; CRP-SEC-032/033/081.

## OD-09 Unknown top-level members

- **Question.** CTR-SCH-001 SCH-2 says federated envelopes keep unknown keys only under `ext`; the TS verifier accepts and signs unknown top-level members (KD-11).
- **Options.** (A) Accept at the signature layer (current). (B) Reject at the signature layer (changes accept set; breaks canonical JCS "sign everything" simplicity). (C) Accept at the signature layer and enforce SCH-2 in the record layer for registered types.
- **Recommended default.** C.
- **Blocks.** Relay forwarding rules; CRP-ENV-010, CRP-VER-005.

## OD-10 TS-leniency posture

- **Question.** The TS verifier accepts: a UTF-8 BOM on the byte path (KD-01), `seq` above 2^53−1 (KD-08), envelopes without `payload` (KD-06), non-RFC-3339 `createdAt` (KD-07). Should Rust copy these?
- **Options.** (A) Bug-compatible. (B) Strict (portable) by default, documented divergences, TS fixed in a later change. (C) Both, selected by a public profile flag.
- **Recommended default.** B, no compat flag in the public API; vectors for these inputs carry the strict expectation and a note naming the TS behaviour.
- **Blocks.** Definition of CC-3; the TS/Rust differential test (must exclude exactly these categories, as in the 2906-case run).
- **Affects.** CRP-SER-002, CRP-ENV-005/006/008, CRP-DID-003/006, CRP-VER-025.
- **Update 2026-12-16.** The profile model was implemented as option C without a public flag in the wire format: `Profile::Compat` (default in code) and `Profile::Portable` (including Proposed strict `did:key` decoding, `CRP-DID-006` / `KD-63` / IR-010); see OD-29 for the default.

## OD-11 Chain and dedup semantics

- **Question.** Chains key `(author, signerKey, stream)` and detect equivocation without gating; dedup by `cid` with precedence rules; alpha uses per-subject chains.
- **Options.** (A) Implement as specified in the record-layer phase. (B) Simplify (dedup only). (C) Per-subject chains.
- **Recommended default.** A, later; no signature-layer rule depends on it.
- **Blocks.** CRP-ENV-070/071, CRP-SEC-025/034; relay behaviour.

## OD-12 Signing-domain inventory and raw prefixes

- **Question.** The inventory lists `classrup/consent/v1` as a security-envelope context while comms signs `classrup.consent.v1 ‖ 0x00 ‖ canonicalJson(payload)`; currency snapshots sign `classrup.commerce.currency_snapshot/v1 ‖ 0x00 …`; most raw-prefix byte layouts are unverified.
- **Options.** (A) Add the two real layouts to the inventory (no byte change). (B) Migrate code to the inventory form. (C) Leave. Independently: adopt an explicit domain tag in `v=2` (CRP-SEC-046).
- **Recommended default.** A now, B together with OD-02.
- **Blocks.** CRP-SEC-042/045; any claim that all signing domains are inventoried.

## OD-13 SDK 1.0 scope vs Spec-only areas

- **Question.** Which Spec-only areas (relay, `/fed/v1/inbox`, durable nonce store, records admission, capability discovery, deprecation removal) are in the 1.0 promise?
- **Options.** (A) 1.0 = codec, crypto, envelope, request signatures, matching, conformance. (B) Add the record layer. (C) Add transport.
- **Recommended default.** A; Spec-only items remain labelled until implemented and vectored.
- **Blocks.** README and release claims; CRP-SEC-031 production requirements; KD-15.

## OD-14 Error-catalogue ownership, drift control and API names

- **Question.** Which artifact is authoritative for error codes (`protocol/schemas/error-codes.json`, `kernel/src/errors/codes.ts`, `ErrorCode` in Rust) and what keeps them equal? The code names functions `signProtocolEnvelope`/`verifyProtocolEnvelope`/`cidOf` while the module spec names `signEnvelope`/`verifyEnvelope` (KD-09).
- **Options.** (A) The JSON catalogue is the single source; generated or drift-tested against TS and Rust. (B) TS source is the source. (C) Per-package catalogues.
- **Recommended default.** A, with a CI drift check on both sides; spec names stay as aliases in the documentation.
- **Blocks.** Rust `ErrorCode` generation; TS parity checks.

## OD-15 Algorithm agility, post-quantum, DID methods

- **Question.** Is there a plan to support a second signature algorithm, post-quantum signatures or other DID methods (`did:web`)?
- **Options.** (A) None in v1; revisit before 1.0. (B) Reserve `v=2` with an explicit domain tag and `alg` member. (C) Add alg agility inside v1 (rejected by CRP-SEC-063).
- **Recommended default.** A, with B documented as the migration path.
- **Blocks.** Nothing in 0.x; a future wire version.

## OD-16 Security-findings tracker reconciliation

- **Question.** `planning/SECURITY_FINDINGS_TRACKER.md` lists 51 findings, all OPEN and provisional. S3-04 (signature verification lacked a canonical contract) is now addressed by specification, implementation and vectors but still shown OPEN; S3-03 and CR-16 remain partly open (CR-PROTO-0007 section 11).
- **Options.** (A) Reconcile S3-04 to "addressed, pending independent review". (B) Leave. (C) Commission an external review of the signature layer first.
- **Recommended default.** A, and C before any production use.
- **Blocks.** Readiness statements; no technical rule.

## OD-17 Which module-spec matching features become protocol-normative

- **Question.** The planning documents (`02_LocalMutiny/02_cycle_matching/mod_n`, `mod_three`, `mod_four`, `mod_feasibility`, `mod_party`) describe a matching engine much larger than the one in `packages/mutiny`: strongly-connected-component and reverse-BFS pruning, partitioning of the graph by L1 cell (`graph_cap`), a 5 % value tolerance (MNY-5) with compensation legs, `CycleSuggestion` records with rank, status, trust panel and expiry, a tenant `maxCycleLength` of 3..6, rate limits (6 runs per hour), a mutex, 24 h expiry and 30-day dismissal. Which of these, if any, are part of the protocol?
- **Facts.** The engine implements the elementary-cycle search, ranking and greedy disjoint selection only (CR-PROTO-0004 sections 8 to 12). The differences are KD-18, KD-21, KD-24..KD-28. The Rust crate `classrupted-matching` follows the engine, not the module spec.
- **Options.** (A) None in 0.x: conformance class CC-6a is the behaviour of the code; the module-spec features stay Spec-only (Annex B). (B) Specify chosen features as Proposed with their own vectors (for example graph partitioning, tolerance), outside CC-6a. (C) Adopt the module spec as the target and change the engine.
- **Recommended default.** A. Writing normative rules for behaviour that has no implementation and no vector invites incompatible readings; B can follow feature by feature.
- **Blocks.** The scope statement of CC-6a; any claim that an implementation "implements cycle matching" beyond the engine.
- **Affects.** CRP-CYC-003, CRP-CYC-004, CR-PROTO-0004 Annex B, KD-18, KD-21, KD-24..KD-28.

## OD-18 Matching error-code vocabulary and the status of `MUTINY_GRAPH_TOO_LARGE`

- **Question.** The TS engine reports failures as native `TypeError`/`RangeError` with messages such as `Invalid lmax`; only `MUTINY_GRAPH_TOO_LARGE` (engine) and `MUTINY_MATCHING_NOT_ENABLED` (admission) are code-like strings, and the app worker maps every throw to `MATCH_FAILED`. The module spec names other codes (`MUTINY_LMAX_INVALID`, `MUTINY_EDGE_INVALID`, ...). Which vocabulary is the protocol's, and which HTTP status does a graph above the size limit carry?
- **Facts.** The catalogue (`protocol/schemas/error-codes.json`, `matching` section, 32 entries) defines one Proposed code per distinct TS message (for example `MUTINY_INVALID_LMAX`, `MUTINY_INVALID_EDGE_MONEY`), with the TS class and message recorded for differential tests, and keeps the module-spec codes as Spec-only command-layer codes (`relatedSpecCode`). `MUTINY_GRAPH_TOO_LARGE` is 422 in the module spec (`mod_n/module.spec.yaml:230`); the Rust crate maps it to the common code `PAYLOAD_TOO_LARGE`, HTTP 413 (`sdk/rust/crates/classrupted-matching/src/cycle/error.rs`). `MUTINY_INVALID_MONOTONIC_CLOCK` is catalogued as 412 (parent `PRECONDITION_FAILED`), a choice with no source. `verify_error_catalog.py` reports the 422 versus 413 difference.
- **Options.** (A) Per-message codes as catalogued; module-spec codes remain command-layer aliases; graph size stays 422 under its own code, and the Rust mapping is aligned to the catalogue. (B) Collapse to the module-spec codes (`MUTINY_LMAX_INVALID`, `MUTINY_EDGE_INVALID`): fewer codes, less detail for differential tests. (C) Use only the common codes (`VALIDATION_FAILED`, `PAYLOAD_TOO_LARGE`, `PRECONDITION_FAILED`): no new vocabulary, no distinction between a bad option and a bad edge.
- **Recommended default.** A. It keeps the differential tests precise and the module spec's status for the one code that exists in code. Until decided, the catalogue records both values and no implementation is wrong.
- **Blocks.** Rust `MatchErrorCode` and its HTTP bindings; TS parity (OD-14); any API that returns these codes.
- **Affects.** CRP-CYC-082, CRP-CYC-140..142, KD-27, KD-28, the `matching` section of `error-codes.json`.

## OD-19 Determinism under time budgets

- **Question.** The planning documents say "equal `inputHash` must give equal output; only the time budget shortens the search". The engine takes `timeBudgetMs` into `inputHash` but measures it with an injected clock, so a run truncated by `time` depends on the machine. What may a conforming implementation promise?
- **Facts.** CRP-CYC-070 states what is identical on every implementation (suggestions, `inputHash`, all stats but `durationMs`) provided no truncation by `time` happens; CRP-CYC-071 lists the exceptions; the vectors drive scripted clocks (`clock` descriptors in `cycle-discovery.json`). `inputHash` excludes the clock, so equal `inputHash` can give different results (KD-22).
- **Options.** (A) Keep: the time budget is a host safeguard; results truncated by `time` are not comparable; conformance uses scripted clocks. (B) Require a "deterministic profile" with `timeBudgetMs` ignored and only `expansionBudget` limiting the search. (C) Remove the time budget from the protocol and bind the engine to the expansion budget alone.
- **Recommended default.** A in 0.x; offer B as a documented profile for cross-implementation comparison and audits.
- **Blocks.** Any claim that two implementations produce the same suggestions for the same input in production.
- **Affects.** CRP-CYC-060..064, CRP-CYC-070..072, KD-22.

## OD-20 Strictness of matching input

- **Question.** Should an implementation reject what the TS code accepts leniently: unknown members in an edge (copied to the output and hashed, KD-30), JS-coerced types such as `currency: ["CAD"]` (KD-31), unvalidated `receiverOfferingListingCid`, lone UTF-16 surrogates in strings (KD-46), and should a `null` option mean "default" (as the code does for four options) or "invalid"?
- **Facts.** Each lenient behaviour was verified by running the TS code (CR-PROTO-0004 CRP-CYC-012..014, CRP-CYC-020; CR-PROTO-0005 CRP-LOC-018). The Proposed rules are strict. The supplement (`protocol/conformance/reference-python/supplement/`) records the TS answers and marks the cases where the specification differs on purpose. OD-10 sets the same posture for the envelope layer (Rust strict, fix TS later).
- **Options.** (A) Adopt the TS leniency as normative. (B) Strict everywhere (Proposed rules), TS changed. (C) Strict in the Rust SDK and the specification now; TS unchanged until the owner approves a change, with the differences marked `knownDivergence`.
- **Recommended default.** C, consistent with OD-10.
- **Blocks.** Differential tests between TS and Rust on those inputs; hashing portability of edges that carry unknown members.
- **Affects.** CRP-CYC-012..014, CRP-CYC-020, CRP-LOC-018, KD-30, KD-31, KD-46.

## OD-21 Stability and domain separation of `cycleKey` and `inputHash`

- **Question.** `cycleKey` is `digest(JCS(canonical ring))` over the whole leg objects, including `valueMinor`, `distanceBucket` and `wantCreatedAt`, with no domain prefix; `inputHash` is `digest(JCS({edges, now, localPrincipal, options}))`. Is that the identity that proposals and consent will reference, and should the digests carry a domain-separation prefix?
- **Facts.** A re-priced but otherwise identical cycle has a different `cycleKey` (CRP-CYC-130); neither digest commits to any signed content (CRP-CYC-134); the digest is base64url without padding of SHA-256 (kernel `digest`). The module spec calls for a key over `{listingId, listingCid, variantId?, wantCid, indicativeValue}` (KD-20). OD-12 inventories the other signing domains.
- **Options.** (A) Keep as is in 0.x and document that the key changes with any edge member. (B) Add a domain-separation prefix (a new version of the digest, `v2`). (C) Define a second, stable identity over the ring's `(listingCid, wantCid)` pairs for proposal references and keep `cycleKey` as the content hash.
- **Recommended default.** A for 0.x; decide B or C before any proposal or consent statement references a cycle.
- **Blocks.** The consent and proposal protocol; cross-implementation caching by key.
- **Affects.** CRP-CYC-130..134, KD-19, KD-20.

## OD-22 Length units of ids and text fields

- **Question.** Mutiny ids are limited to 1..512 UTF-16 code units (engine), BlindMatch and kernel strings to code points, and `query` explicitly to 120 UTF-16 units. Which unit does the protocol use, and how is the zod behaviour pinned?
- **Facts.** zod 4.6.7 `string().min/max` count code points, verified by reading the source and by probes (CR-PROTO-0005 CRP-LOC-021, KD-36); earlier notes and the vector generator README say "UTF-16 units". The engine's own check counts `.length` (UTF-16 units). The two differ only for characters outside the Basic Multilingual Plane. The committed vectors cover the reject side of the bounds; the accept side of the 512-unit and 256-character cycle ids is in the supplement (CRP-CYC-011).
- **Options.** (A) Per component as measured, the unit written in each rule; pin the zod version and keep a probe test. (B) One unit (code points) everywhere, changing the engine's id check. (C) UTF-8 byte limits, the form a Rust or wire implementation sees natively.
- **Recommended default.** A in 0.x; B or C only with a version bump of the affected components.
- **Blocks.** Rust field validators and their boundary vectors; a zod upgrade.
- **Affects.** CRP-CYC-011, CRP-LOC-020, CRP-LOC-021, KD-23, KD-36.

## OD-23 Unicode version pin for matching text rules

- **Question.** The `Cc`/`Cf` rejection, NFC and lower-casing of `query`, `title`, tags and the haystack depend on the Unicode Character Database of the runtime. Which version does the protocol pin?
- **Facts.** The vectors were generated on Node 22.23.5 (ICU 78.3, Unicode 17.0); `unicode-text.json` records the tables. Python 3.13 carries Unicode 15.1.0 and differs in 55 of 1488 single-code-point lower-case mappings (none exercised by a vector). Behaviour changes with the runtime without a code change (KD-48).
- **Options.** (A) Pin Unicode 17.0; implementations report their version; the tables are regenerated and compared when the runtime changes. (B) Pin an older version for wider library availability. (C) Restrict the accepted text to a subset whose properties are stable and reject the rest.
- **Recommended default.** A, with the generator rerun and the diff reviewed on every Node or ICU upgrade.
- **Blocks.** The Rust matcher's `Cc`/`Cf` set, normalizer and case-folder dependencies (their Unicode versions must match); a claim of full conformance on the 17.0 table by any non-TS implementation.
- **Affects.** CRP-LOC-022..024, CRP-LOC-027, CRP-LOC-028, KD-48.
- **Update 2026-12-16.** Option A is implemented for lowercase, Cased, Case_Ignorable and Cf (committed Unicode 17.0 tables in `classrupted-matching`, generated from `unicode-text.json`; independent of the rustc version, verified on 1.88.0 and 1.97.0). NFC remains library-backed: see OD-30.

## OD-24 Tolerance and compensation filtering of cycles

- **Question.** The module spec excludes cycles outside a 5 % value tolerance (MNY-5) unless compensation legs bring them within 250 permille. The engine only ranks by the quantized imbalance and never excludes. Does the protocol add exclusion?
- **Facts.** `imbalancePermille` is the worst per-party relative gap, ranks by `ceil(permille / 10)` ascending, and never filters (CRP-CYC-111, KD-24). No edge type for compensation exists.
- **Options.** (A) Ranking only, as the code does. (B) An optional `tolerancePermille` option (Proposed) excluding cycles above it, default none, folded into `inputHash`. (C) Implement compensation legs, which needs a new edge member and a new vector family.
- **Recommended default.** A. Exclusion by value is a policy that belongs to the host until the owner defines the money model (OD-07 for the number domain).
- **Blocks.** Any user-visible claim of "fair" or "balanced" cycles.
- **Affects.** CRP-CYC-111, CRP-CYC-122, KD-24, CR-PROTO-0004 Annex B.

## OD-25 Intent lifecycle and session semantics

- **Question.** The intent store and session coordinator behave differently from the planning documents in six places: self-transitions advance the revision (KD-38); `revise` checks the new expiry (KD-39); the block list is an optional port, absent meaning nobody is blocked (KD-40); the session request id accepts upper-case UUIDs that the store then rejects (KD-41); an intent owner `did:key:` of 8 code points is accepted by the store but rejected by the matcher (KD-42); the clock bounds and error codes differ between store (`0..253402300799999`, `PRECONDITION_FAILED`) and session (`0..8.64e15`, `VALIDATION_FAILED`) (KD-43). Which are rules and which are defects?
- **Facts.** Derived from `packages/blindmatch/src/intents/local/index.ts` and `.../session/index.ts` and the package's 27 vitest tests (passing); the lifecycle's state, revision and error code per step are replayed from 819 recorded traces of the TS store (`protocol/state-machines/check_intent_trace.py`), and there are no vectors for the session (CR-PROTO-0005 section 15).
- **Options.** (A) Freeze the TS behaviour as normative. (B) Treat KD-40, KD-41 and KD-42 as defects (Proposed fixes: block list required, lower-case id only, one `Did` type with minimum 9) and keep the rest. (C) Rewrite the lifecycle to the planning table (no self-transitions).
- **Recommended default.** B: the three fixes are small and remove a fail-open path and two silent mismatches; self-transitions and the revise expiry check are harmless and already relied on by the tests.
- **Blocks.** CC-6c; an independent implementation of the intent store; any host that omits the block list.
- **Affects.** CRP-STM-001, CRP-STM-008, CRP-STM-010, CRP-STM-011, CRP-LOC-100..105, KD-38..KD-43.

## OD-26 Admission versus engine money domain

- **Question.** Edge admission (in `packages/mutiny`) accepts amounts of up to 78 digits and currencies of 3 to 10 characters `[A-Z0-9]`; the engine accepts 30 digits and exactly 3 letters and fails the **whole** run on one other edge. One hostile or odd listing therefore denies the matching run of every participant in the graph. What closes the gap?
- **Facts.** By inspection of `admission.ts:110,113` and kernel `schemas.ts:50-51`; not exercised by any test (KD-34). The engine's fail-closed rule is deliberate (CRP-CYC-161).
- **Options.** (A) Hosts validate admitted edges against the engine domain before the call (Proposed CRP-CYC-161). (B) Admission tightens to the engine domain, so an out-of-domain listing never becomes an edge. (C) The engine drops invalid edges and reports them, changing the fail-closed rule.
- **Recommended default.** B with A as a host duty. C weakens the integrity of the input check.
- **Blocks.** Any shared or multi-party matching run.
- **Affects.** CRP-CYC-152, CRP-CYC-161, CR-PROTO-0004 Annex A, KD-34.

## OD-27 `CONFLICT_REVISION` for duplicate local candidates

- **Question.** The local matcher returns `CONFLICT_REVISION` when the candidate snapshot lists the same (`ownerId`, `listingId`) twice. The code otherwise means an optimistic-concurrency conflict (CTR-ERR-001) and a client may retry it as a race.
- **Facts.** TS behaviour verified and vectored (`duplicate-pair*` cases; the check runs before the skip rules, so a duplicate is an error even when both copies would be skipped). A retry cannot succeed unless the snapshot changes.
- **Options.** (A) Keep in 0.x; document that the correct reaction is to rebuild the snapshot (CRP-LOC-071). (B) `VALIDATION_FAILED`. (C) A dedicated code (for example `BLINDMATCH_DUPLICATE_CANDIDATE`).
- **Recommended default.** A until TS may change; then C, so the vectors keep a distinct case.
- **Blocks.** Client retry logic; the 579 local vectors if the code changes.
- **Affects.** CRP-LOC-071, KD-44.

## OD-28 Alpha trade-proposal statement types versus the canonical envelope

- **Question.** The proposal, consent and lock flow in `packages/mutiny/src/trade_proposals` uses `classrup.alpha.*` statement types and the alpha envelope, with a smaller state machine than the planning documents (handover, compensation, dropout phases, relay mirrors are absent). Is that machine part of the protocol?
- **Facts.** The machine is modelled in `protocol/state-machines/mutiny-proposal.json` (6 states, 13 events, 25 transitions, checked by `check_state_machine.py`); eight error codes are catalogued from its literals; there are no vectors and the module is marked alpha/experimental (CR-PROTO-0005 section 11, KD-51).
- **Options.** (A) Informative only; replaced when the OD-02 migration to canonical statement types lands. (B) Re-specify now over canonical types. (C) Remove from the specification set.
- **Recommended default.** A. The statement types are expected to change with OD-02, and a model with no vectors must not become a conformance target.
- **Blocks.** Consent and proposal interoperability between app and SDK.
- **Affects.** CRP-STM-020..029, KD-51, the `proposal` stage of the `matching` catalogue.

## OD-29 Default conformance profile of the SDK

- **Question.** `Profile::Compat` (default in code) reproduces the TypeScript verdicts, including a leading BOM, `createdAt` in the ES5-ISO subset, `seq` above 2^53−1 on verify, no signer-key check, and structural-only `did:key` decoding (KD-63). OD-10 recommended strict-by-default with no compat flag. The profile model now exists (CRP-PRF-001..003, CRP-DID-006) and the default is still `Compat`.
- **Facts.** The canonical envelope has no production consumer (OD-02), so changing the default breaks no deployed flow. `Portable` accepts a subset of what `Compat` accepts. SECURITY.md tells new integrators to choose `Portable`.
- **Options.** (A) Keep `Compat` default, document. (B) `Portable` default, `Compat` opt-in. (C) No default: callers must choose.
- **Recommended default.** B (or C) before the first release; the 0.x policy allows the change.
- **Blocks.** Facade defaults, conformance claims (a claim must name its profile, CRP-PRF-003).
- **Affects.** OD-10, CRP-PRF-001..003, CRP-DID-003/006, CRP-SEC-070, CRP-SEC-077, KD-01/07/08/10/63.

## OD-30 NFC Unicode version of the `nfc` feature

- **Question.** The `nfc` feature uses `unicode-normalization` 0.1.26, whose tables are Unicode 18.0.0. The oracle and the pin (OD-23) are Unicode 17.0. Lowercase, Cased, Case_Ignorable and Cf are now committed Unicode 17.0 tables inside the crate; Cc is `char::is_control`.
- **Facts (measured).** Over all 1,112,064 scalar values NFC and NFD agree with the oracle. Combining class differs for exactly 34 code points (unassigned in 17.0, ccc != 0 in 18.0: U+05C8, U+05C9, U+1ADE, U+1ADF, U+1AEC..1AF0, U+10ECB..10ECF, U+10EF0..10EF9, U+1D127, U+1D128, U+1D250..1D252, U+1D25B, U+1D25C, U+1D25F, U+1D280, U+1D281). Only strings containing them can differ (1 mismatch in 400,000 random sequences; 0 after excluding them). A tripwire test pins the finding. A 17.0-embedding release exists: `unicode-normalization` 0.1.25 (Unicode 17.0.0). Phase 5 review measurement (scratch probe of the reviewer, two builds pinned to `=0.1.25` and `=0.1.26`, not committed): 0.1.25 passes the committed NFC cases of `unicode-text.json` (`nfc_single` 1120/1120 and `nfc_sequences` 2427/2427) exactly as 0.1.26 does, and over all 1,112,064 scalar values in a composition context exactly 34 code points differ between the two releases, the list above (the KD-48 list). The **local-matcher vectors with the `nfc` feature pinned to 0.1.25 were not re-run**, so the vector condition of option B is met for the NFC tables and not yet end to end. This is consistent with the verification that main records (COMPATIBILITY.md section 4 and HANDOFF.md section 4, dated 2026-12-17): pinning `=0.1.25` removes all 34 divergences from the 17.0 oracle (0 of 1,112,064 scalar differences and 0 of 50,136 live Node 22 differences, "zero logic/security delta" against 0.1.26). Both say that 0.1.25 agrees with the 17.0 oracle on everything tested and that the two releases differ only on the 34 code points; the main-side numbers are quoted as recorded there, their script and input set were not examined in the Phase 6 pass.
- **Options.** (A) Accept the documented divergence. (B) Pin the 17.0 release after running the vectors. (C) Ship generated NFC tables in the crate like lowercase. (D) Hosts that need exact parity inject their own `TextNormalizer`.
- **Recommended default.** B (viable on the evidence above; re-run the `nfc` local-matcher vectors against the pinned release first), else A; C if exact parity is a release criterion.
- **Blocks.** A full Unicode 17.0 conformance claim for the `nfc` feature.
- **Affects.** OD-23, CRP-LOC-027, KD-48.

## OD-31 Signer-side strictness

- **Question.** TS and the SDK both sign requests that no verifier accepts (`Signature-Input` above 4096 UTF-16 units, KD-58) and accept any method string (KD-61); the signer accepts any `createdAt` of the active grammar although producers are told to emit the ID-7 form (OD-08).
- **Options.** (A) Parity with TS (today). (B) Bound and validate at signing in the SDK and TS together. (C) SDK only (diverges from the oracle).
- **Recommended default.** B: a signer should never emit what its own verifier refuses.
- **Blocks.** CRP-SIG-074/075 leaving Proposed.
- **Affects.** CRP-SIG-054, 074, 075, CRP-ENV-005, KD-58, KD-61. The verifier side of the method token and the Unicode dependence of the case mapping are OD-35 (decide both together).

## OD-32 TypeScript app fixes surfaced by the differential work

- **Question.** The differential and blind-implementation work found behaviours in the TypeScript code that the spec and the SDK do not copy. Who fixes the app?
- **Facts.** KD-56: a top-level `__proto__` member is dropped by the TS envelope verifier (scalar) or rejected (object/array), so an unsigned member can ride along on a valid envelope; the cid mismatch rejects it in the SDK. KD-59: the TS in-memory nonce store evicts at capacity (spec: fail closed). KD-52/53/55: float-literal, `maxDepth` and `seq` signer quirks. These are application files, outside this mission.
- **Options.** (A) App team fixes in a separate change and the vectors move to the strict expectation. (B) Leave the quirks documented. (C) Make the SDK bug-compatible (not recommended).
- **Recommended default.** A, security-relevant item (KD-56) first.
- **Blocks.** Nothing in the SDK; app security posture.
- **Affects.** KD-52, KD-53, KD-55, KD-56, KD-59, vector tags TS-PROTO-01.

## OD-33 Rust-only SDK hardening choices

- **Question.** Choices that exist only in the SDK and have no TypeScript counterpart: (a) `MatchLimits` above the protocol ceilings are clamped, not rejected (CRP-CYC-022); (b) `SecretSeed::generate` refuses an all-zero RNG draw; (c) `UntrustedDocument::check_json_bounds` counts containers, non-member-name strings and bare scalars as nodes (Proposed); (d) `MatchError::ts_kind()/ts_message()` return `Option`; (e) `run_parser` is an in-process executor: steps and time are cooperative, panics are not caught, so untrusted parsers need process, thread or WASM isolation by the host; there is no typed adapter from `ParseOutcome` to a strictly validated value (Proposed).
- **Options.** Per item: keep, or tighten (reject instead of clamp, add the typed adapter, ship an isolation helper).
- **Recommended default.** Keep (a)-(d); document (e) (done) and add the typed adapter before any parser is integrated (OD-04).
- **Blocks.** First publication of the matching and parser-api crates.
- **Affects.** CRP-CYC-022, CRP-IP-004/005/006, OD-04.
- **Update (Phase 5 follow-up).** (b) has a deliberate counterpart: `generate_nonce` does **not** refuse an all-zero draw. A nonce is public (it travels in `Signature-Input`) and is only the replay key `(keyid, nonce)`; zero is a valid value (2^-128 from a CSPRNG); a stuck generator is fail-closed (the second request is a replay, RS12) and one draw cannot show a constant stream anyway, whereas a zero seed is a private key anybody can recompute. Recorded in the rustdoc of `generate_nonce` and in SECURITY.md. (e): the executor's non-catching of panics is now also in the rustdoc of `run_parser` and `Parser`. (f) `MatchOptions::new` defaults (lmax 5, expansion 100,000, time 250 ms, suggestions 500) are not clamped to a tightened `MatchLimits`; a call that passes `MatchOptions::new(now)` under a tightened `MatchLimits` (for example `max_lmax` 3) is refused with `InvalidLmax`/`InvalidTimeBudget` (fail closed, documented in the rustdoc of `MatchOptions::new`; the host sets the option explicitly): keep, or clamp.

## OD-34 Reserved top-level member names

- **Question.** A top-level envelope member named `__proto__` is an ordinary member in the specification and the SDK (CRP-SER-006, CRP-ENV-010: part of the cid and the signed bytes; an appended one gives `FEDERATION_CID_MISMATCH`). The TypeScript verifier drops it silently (KD-56), so it is unsigned and unrejected there. The application port (`docs/protocol/INTERFACE_REQUESTS.md` IR-014) pins `PORT_ENVELOPE_INVALID` for any own `__proto__`. Is the name ordinary or reserved?
- **Options.** (A) Ordinary everywhere: fix TS to cover it (needs an own-property copy). (B) Reserved: reject at the top level in spec, SDK and TS (a signer-side and verifier-side rule; `payload` and `ext` members stay ordinary). (C) Keep the divergence: SDK ordinary, port rejecting.
- **Recommended default.** B. Reserving the name removes a prototype-pollution-shaped trap for every language binding and matches the port; it costs one reserved member name and a spec change (Proposed) that touches CRP-ENV-010, CRP-SER-006 and the `proto-top-level-*` vectors.
- **Blocks.** Closing KD-56 and IR-014; any interoperable claim for envelopes carrying unknown top-level members.
- **Affects.** CR-PROTO-0003 CRP-ENV-010, CR-PROTO-0002 CRP-SER-006, `protocol/test-vectors/federation` (`proto-top-level-*`), HANDOFF next step N2.

## OD-35 Request method case mapping, KD-65

- **Question.** `@method` is upper-cased (CRP-SIG-043) and header names are lower-cased for lookup and for the "covered component names are lower case" rule (CRP-SIG-049, CRP-SIG-071) with the host's **full Unicode case mapping**, as TypeScript `toUpperCase`/`toLowerCase` does and as the SDK does with `str::to_uppercase`/`to_lowercase`. That mapping changes between Unicode releases, so verifiers on different tables derive different signature bases for a non-ASCII method, or decide differently whether a header name matches. Should the protocol remove the dependence, and how?
- **Facts (measured in the Phase 5 and Phase 6 follow-up work, all 1,112,064 scalar values, lower and upper, full mappings; the scratch programs are not committed).** rustc 1.85 equals rustc 1.88 (Unicode 16.0); rustc 1.97 equals Node 22.23.5 (Unicode 17.0), 0 differences. rustc 1.88 differs from rustc 1.97 and Node on 56 code points: lower-case U+A7CE, U+A7D2, U+A7D4, U+16EA0..U+16EB8 (28); upper-case U+A7CF, U+A7D3, U+A7D5, U+16EBB..U+16ED3 (28); none maps to or from ASCII. CPython 3.13 (Unicode 15.1) against Node: 55 upper-case and 55 lower-case differences. The code points that fold into ASCII are identical in every version and in TS (lower: U+212A KELVIN SIGN to `k`; upper: `ß` to `SS`, `ı` to `I`, `ſ` to `S`, U+FB00..U+FB06 ligatures). Demonstration (Phase 5, scratch crate): `build_signature_base` with covered component `x-<U+A7CF>` and header `x-<U+A7CE>` gives `FEDERATION_REQUEST_SIGNATURE_INVALID` on rustc 1.88 and `Ok` on 1.97; method `<U+A7CF>x` gives the base value `<U+A7CF> X` on 1.88 and `<U+A7CE> X` on 1.97. So the SDK itself differs between its MSRV and a current toolchain, for these inputs only.
- **Reachability and effect.** Only a request that a trusted key validly signed and whose covered components or method contain such a character, verified by builds on different Unicode tables: a different base, hence rejection (`bad_signature`) or an ambiguity. It is availability and interoperability, **not** forgery: the verifier rebuilds the base from the bytes it received and an attacker cannot produce a signature. Valid HTTP never carries these strings (methods and field names are ASCII `token`s, RFC 9110); no vector has a non-ASCII method or header name; TS and the SDK accept any non-empty method (KD-61) and the verifier checks no token grammar.
- **Where it is documented today.** CR-PROTO-0008 KD-65 (and CRP-SIG-043, 049, 075), the module rustdoc "Case folding of header names and methods" of `classrupted-core::request`, SECURITY.md and COMPATIBILITY.md. No behaviour was changed.
- **Options.** (A) Keep and document; hosts MUST reject non-ASCII methods and header names before the library. (B) Promote CRP-SIG-075 (method is an RFC 9110 `token`) from SHOULD to MUST for signer **and** verifier, checked when the base is built (RS11, no reason): closes the method case only. (C) B plus: every header field name the verifier looks up or a signer covers is an RFC 9110 `token` (ASCII), else `FEDERATION_REQUEST_SIGNATURE_INVALID` with no reason; the mapping of those names and of `@method` is ASCII-only (`to_ascii_lowercase`/`to_ascii_uppercase`). It needs a new KD (TS accepts non-ASCII names and folds them with version-dependent tables: a header `x-api-<KELVIN SIGN>ey` matches `x-api-key` in TS and, measured on rustc 1.88.0 and 1.97.0, also in the SDK today; option C would make the SDK refuse it), the matching change in the TS application (an OD-32 style change) and vectors for non-ASCII method and header names. (D) Pin one Unicode version in the crate (a generated table like the matcher's `unicode_tables.rs`): more code, and it still diverges from older Node and from every other language's tables.
- **Recommended default.** C. Every real method and header name is an ASCII token, so the cost is a refusal that no HTTP server produces, and it removes the dependence for all inputs (the Phase 5 code worker's option "require tokens on both sides, ASCII folds" and the specification worker's option "promote CRP-SIG-075 plus ASCII-only folding of header names" are this direction). Decide it together with OD-31, whose CRP-SIG-075 is the signer half, so the signer and verifier rules land at once.
- **Blocks.** CRP-SIG-075 leaving Proposed; a CC-5 claim that holds for builds on different Unicode tables.
- **Affects.** CRP-SIG-043, 049, 071, 072, 075, KD-61, KD-65, OD-31, OD-32, vectors `rfc9421-differential.json` (new non-ASCII cases), `classrupted-core` `request/base.rs` and `request/mod.rs`.

## OD-36 `sign_envelope` with invalid Limits and a present `ext`

- **Question.** With a locally built invalid `Limits` (`max_depth` 0 or above 256, `max_envelope_bytes` 0), every entry point of `classrupted-core` that takes a hand-built value reports the options error (`INTERNAL`) before it looks at the value (CRP-SER-017 (1), "invalid options first"), **except** `sign_envelope` with an invalid `max_depth` when the draft carries an `ext` (any `ext` object, shallow or deep): there `validate_ext` maps the codec's invalid-option error to `VALIDATION_FAILED` with the field issue `ext` / `NOT_CANONICALIZABLE`. Should that case also report `INTERNAL`?
- **Facts.** Phase 5 review R2-SEC-01 found that the nesting guard (`Value::check_nesting`) ran before the options check, so a deep hand-built value with invalid `Limits` gave `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE` where the earlier tree gave `INTERNAL`. Fixed: an O(1) options check (`check_limits`) now precedes the guard in `verify_envelope`, `Envelope::to_canonical_json`, `cid_of`, `signing_bytes` and the payload guard of `sign_envelope`; five regression tests (`invalid_limits_outrank_hostile_nesting_in_*`) in `classrupted-core/tests/hardening.rs`. The `ext` path behaved as described before and after the fix. Separately, a hostile-deep `ext` is refused by `validate_ext` for exceeding `max_depth` (`VALIDATION_FAILED` / `ext`) whatever the other limits are, so `max_envelope_bytes` 0 with a deep `ext` also reports `VALIDATION_FAILED` (verifier probe); that is a genuine validation failure, not an options error mapped wrongly, and OD-36 option B would not change it. Probed in the Phase 6 documentation pass (a scratch crate against this tree, not committed; draft without and with an `ext` of one string member): `max_depth` 0 and `max_depth` 257 give `INTERNAL` without an `ext` and `VALIDATION_FAILED` with field `ext` / `NOT_CANONICALIZABLE` with one; `max_envelope_bytes` 0 gives `INTERNAL` with and without an `ext` (`validate_ext` does not read that field); valid limits sign in both cases. No wire input reaches it (a verifier or signer chooses `Limits` locally); both outcomes fail closed. CRP-SER-017 is a SHOULD and Proposed (diagnostic).
- **Options.** (A) Keep and document. (B) Map invalid options to `INTERNAL` in `validate_ext` (two lines and a test).
- **Recommended default.** B, when the code is next touched: no wire effect, and CRP-SER-017 (1) then holds at every entry point.
- **Blocks.** Nothing.
- **Affects.** CRP-SER-016, CRP-SER-017, `classrupted-core` `sign.rs`/`ext.rs`.

## OD-37 Iterative `Drop` for hand-built `Value`s

- **Question.** `classrupted_codec::Value` (and `Object`) derive `Clone`, `PartialEq` and `Debug` and get a compiler-generated `Drop`, all recursive once per nesting level. A hand-built value nested far beyond 256 levels aborts the process (stack overflow) when its owner drops, clones, compares or prints it, including a value that `Value::check_nesting` has just rejected. Should the crate implement a non-recursive `Drop` (and the other three)?
- **Facts (Phase 5 measurements, x86_64 Linux, release; bisection about +-5 %).** Abort depth by operation at 8 MiB (main) / 2 MiB / 256 KiB stacks: drop about 85,000 (arrays) and 133,000 (objects) / 21,500 and 33,000 / 2,700 and 4,000 (array figures re-measured in the Phase 6 verification, release, x86_64); `clone` about 48,000 / 12,000 / 1,500; `==` about 266,000 (arrays) and 180,000 (objects) / 65,000 and 44,000 / 8,000 and 5,000; `{:?}` about 25,000 and 11,000 / 6,400 and 2,800 / about 1,000. Every entry point of `classrupted-core` and `classrupted-codec` that accepts a caller-built value refuses nesting above 256 iteratively before it clones or recurses (155 API/shape runs, no abort). What remains is the caller's own drop of its hostile value. The documentation now states the thresholds and tells integrators to enforce a depth of at most 256 (or their `max_depth`) at construction, or to build values through the parser. An iterative `Drop` needs a manual `Drop` impl, which forbids moving fields out of the enum by pattern (compile error E0509): the call sites in `classrupted-codec` and `classrupted-core` that destructure `Value` change, so this is an API-shaping change, not a drop-in.
- **Options.** (A) Keep and document (today). (B) Manual iterative `Drop` for `Value` and `Object` (explicit stack, moves through `core::mem::take`), and manual non-recursive `Clone`/`PartialEq`/`Debug` if the whole class is to be closed. (C) Keep the type and make construction fallible (a builder that refuses depth above the bound), so a deep value cannot exist.
- **Recommended default.** A in 0.x; decide B or C before 1.0 and before any host builds `Value`s from untrusted data other than through the parser (OD-13 scope).
- **Blocks.** Nothing in 0.x.
- **Affects.** `classrupted-codec` `value.rs`, SECURITY.md ("What is NOT guaranteed", integrator obligation 6), OD-33.
