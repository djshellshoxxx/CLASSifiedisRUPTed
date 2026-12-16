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

## OD-01 Licence, copyright holder, patent grant, brand

- **Question.** Under what terms are the Rust SDK, the specifications and the test vectors published, who holds copyright, is there an express patent grant, and may the CDL/ClassRupted marks be used by implementers?
- **Facts.** No LICENSE/COPYING/NOTICE exists; every `package.json` is private with no licence; `sdk/rust/Cargo.toml` has `publish = false`; no copyright holder is named (IP-BOUNDARY section 1). Hosted repository settings and other branches were not checked.
- **Options.** (A) Apache-2.0 for code, a permissive documentation licence (CC BY 4.0 or Apache-2.0) for specs, CC0 for vectors. (B) MIT/Apache-2.0 dual for code. (C) Source-available or copyleft (AGPL) for code, open spec. (D) Keep everything unpublished.
- **Recommended default.** A: an express patent grant matters for a protocol others implement; CC0 vectors remove friction for conformance suites; trademark policy separate from copyright.
- **Blocks.** Publishing crates or specs; accepting external contributions (CRP-IP-011); the CRP-IP-010 licence inventory; any SPDX header.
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
- **Facts.** None exists (IP-BOUNDARY section 1). `classrupted-parser-api` is a stub.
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

- **Question.** Final crate names (`classrupted-*`), crates.io publication, the MSRV policy (workspace currently declares 1.85) and use of the project name as a mark.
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
- **Affects.** CRP-SER-002, CRP-ENV-005/006/008, CRP-VER-025.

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
