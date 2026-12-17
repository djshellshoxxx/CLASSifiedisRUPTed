# CR-PROTO-0006 — Versioning and compatibility

Spec set: CR-PROTO `0.1.0-draft`. Status of this document: **Draft, normative**. The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD", "SHOULD NOT", "RECOMMENDED", "NOT RECOMMENDED", "MAY", and "OPTIONAL" in this document are to be interpreted as described in BCP 14 [RFC 2119] [RFC 8174] when, and only when, they appear in all capitals, as shown here. Rule IDs `CRP-VER-020..049` (CRP-VER-001..009 are in CR-PROTO-0001: conformance classes and unknown-field/type policy). Status tags: Implemented-TS, Spec-only, Proposed. Honest summary: **v1 of the wire format exists, is frozen by this document, and has no negotiation, no deprecation tooling and no second version**; everything about moving to a v2 is a stated policy, not exercised code.

## 1. Version axes

| Axis | Identifier | Where it appears | Scheme | Status |
|---|---|---|---|---|
| Wire version | `v` member of the envelope (number, today only `1`) | every envelope | integer; changes only for incompatible signed-bytes or acceptance changes | Implemented-TS (`UNSUPPORTED_SCHEMA_VERSION` otherwise) |
| Statement schema | major in `type`: `classrup.<slug>.<entity>/v<major>` | `type` member | CTR-SCH-001 SCH-3: additive optional fields within a major; breaking ⇒ new major | Spec-only (registry); the signature layer does not parse it |
| Specification | `CR-PROTO x.y.z[-draft]` | this document set, `protocol/test-vectors` metadata | SemVer (below) | Proposed (currently `0.1.0-draft`) |
| SDK | crate versions | `Cargo.toml` | SemVer per crate; each release states the spec and wire versions implemented | Proposed (`publish = false` today, OD-06) |
| HTTP transport | path `/fed/v1/…` | inbox and related endpoints | major in path | Spec-only |
| Error catalogue | `protocol/schemas/error-codes.json` `catalogVersion` | schema file | additive minor; codes never removed or reused | Proposed for the file (the stability rule is the CTR-ERR-001 ERR-1 contract) |
| Request-signature profile | `tag` `classrup/relay-request/v1` | `Signature-Input` | tag carries its own major | Implemented-TS |
| Security-envelope context | `ctx` `classrup/<name>/v<n>` | security header | in the context string; frozen inventory | Implemented-TS |

## 2. Frozen invariants of wire version 1

- **CRP-VER-020** For `v = 1` the following are frozen: the member names and types of CRP-ENV-002..009; `cid` derivation (CRP-ENV-011) and text form (CRP-SER-040); signed bytes `JCS(E−sig)` (CRP-ENV-012); `sig` form and the strict Ed25519 reject list (CRP-SIG-002..005); the `did:key` form (CRP-DID-001..002, 006); the limits of CRP-LIM-001..007; the `ext` rules (CRP-ENV-030..036) and the strict JSON profile (CRP-SER-*). A change to any of these that alters which bytes verify, what `cid` a given object has, or which inputs are accepted or rejected, is a new wire version; it MUST NOT be shipped as a patch of v1. Tightening that only rejects inputs the TS reference also rejects is not a change; tightening beyond TS (CRP-ENV-005, 006, CRP-SER-002, CRP-DID-006; profile `portable`, CRP-PRF-001) needs owner acceptance first (OD-10, OD-29).
- **CRP-VER-021** *No capability negotiation.* The protocol has no handshake, feature flags, version advertisement or "supports" header for envelopes. A sender cannot learn what a receiver understands, and a receiver learns a sender's version only from `v`. The only negotiated-like mechanisms are: `ext.crit` (sender-declared must-understand members, CRP-ENV-033) and the request-signature `tag`/profile (receiver-selected, CRP-SIG-050..052). Implementations MUST NOT invent negotiation (e.g. downgrade on failure, try-both) outside a future version of this specification; OD-13 covers whether a capability document is part of the 1.0 SDK scope. Status: Implemented-TS (absence verified).
- **CRP-VER-022** *New wire versions.* A new wire version `v = n+1` MUST: (a) be defined in a numbered revision of CR-PROTO-0003 (or a new document) with its own rule IDs; (b) not change the meaning of any member of lower versions; (c) use signed bytes that cannot be confused with any lower version's (CRP-SEC-046); (d) keep verification of `v = n` envelopes available for at least the deprecation period (section 4) in implementations that claim conformance to both; (e) ship vectors for every new accept and reject case. Status: Proposed.
- **CRP-VER-023** *Dispatch.* A verifier that supports several wire versions MUST read `v` first and apply only that version's rules; a verifier that does not support the value returns `UNSUPPORTED_SCHEMA_VERSION` (HTTP 400) and MUST NOT attempt a lower version. Status: Proposed for multi-version verifiers. KD-16: the v1 TS verifier checks `ext` (VS03) before `v` (VS04), so `{"v":2,"ext":[]…}` reports `VALIDATION_FAILED`, not `UNSUPPORTED_SCHEMA_VERSION` (CRP-ENV-041). v1-only verifiers MUST keep that order for byte-for-byte agreement with the reference; the observable difference is only the error code of an input that is rejected either way.

## 3. Compatibility rules

- **CRP-VER-024** *Forward compatibility (new data, old reader).* A v1 reader MUST accept and preserve unknown top-level members, unknown `ext` members not in `crit`, and unknown `type` values (CRP-VER-003, 005). It MUST reject, with the stable code, everything outside v1: unknown `v`, unknown did method, unknown critical extension. It MUST NOT drop or reorder unknown members when forwarding: the canonical form is derived from all members.
- **CRP-VER-025** *Backward compatibility (old data, new reader).* A reader of wire version `n` MUST accept every envelope a conforming v1 producer emitted, for as long as v1 is supported (CRP-VER-022 (d)), including envelopes whose verification still depends on frozen quirks (e.g. `createdAt` strings accepted by TS but outside CRP-ENV-005 are the one place this is **not** promised; see KD-07, CRP-PRF-001, OD-10, OD-29).
- **CRP-VER-026** *Statement types.* Within a type major: add only optional payload members; never change a member's type, meaning or requiredness; never reuse a removed member name with other meaning (CTR-SCH-001 SCH-3). A breaking change creates `…/v<major+1>`; records of the old major remain verifiable (they are signed bytes) and are interpreted by the old schema. Relays accept the current and previous major for 180 days (SCH-3). Status: Spec-only (no registry or relay code).
- **CRP-VER-027** *Optional members and omission.* Adding an optional member changes `cid` of any envelope that carries it, never of envelopes that omit it. Producers MUST NOT emit `null` or defaults to represent "absent": an absent member and a present `null` are different signed bytes.
- **CRP-VER-028** *Errors.* The error catalogue follows CTR-ERR-001 ERR-1: a code, once published in `error-codes.json`, keeps its meaning forever and is never reused; adding a code or a reason slug is a compatible (minor) change; changing an HTTP status or retryability of a published code is a breaking change. Structured HTTP error responses follow RFC 9457 `application/problem+json` (`protocol/schemas/error-response.schema.json`). Receivers MUST treat an unknown code by status class (CRP-VER-006).
- **CRP-VER-029** *Request signatures.* Adding a covered component, a new `tag`, a profile or a parameter is a new profile identifier; the `…/v1` tag and the three required covered components (`@method`, `@target-uri`, `content-digest`) are frozen. Status: Implemented-TS.

## 4. Deprecation and sunset

- **CRP-VER-030** A wire version, statement major or profile is *deprecated* by a dated note in the specification and in the SDK changelog; it remains accepted for at least **180 days** after the deprecation date (CTR-SCH-001 SCH-3) and for as long as any stored record needs verification by the owning vault (stored signed records are never invalidated by a deprecation). Removal needs a new minor of the SDK and an owner decision (OD-13). Status: Proposed.
- **CRP-VER-031** Deprecated behaviour MUST NOT be silently dropped by a verifier: it either verifies as before or returns a specific code (`UNSUPPORTED_SCHEMA_VERSION`), never a generic failure.

## 5. Migration

- **CRP-VER-032** *Pure migrations.* A migration from `vN` to `vN+1` of a statement or stored record is a pure, deterministic function registered per schema (CTR-SCH-001 SCH-4). A migration MUST NOT modify a signed envelope: a migrated statement is a **new** envelope signed by the author under the new version, linking to the old one through `prev` or an explicit payload member; the old envelope stays valid and is never rewritten. Status: Spec-only; Proposed for the signature rule.
- **CRP-VER-033** *Alpha to canonical (Implemented-TS legacy; boundary undecided).* The app today signs the alpha envelope (CR-PROTO-0003 Annex A). Whether the app migrates to the canonical envelope, runs both, or freezes alpha, and whether chains remain per-subject or become per `(author, signerKey, stream)`, is **OWNER DECISION OD-02**. This specification imposes only: the two formats are distinguishable by `cid` shape (71 vs 50 characters, executed), neither verifier accepts the other's output, and a bridge MUST re-sign (CRP-VER-032), never rewrite.
- **CRP-VER-034** Unification of the three canonicalizers (CR-PROTO-0002 KD-03) is OD-05; until decided, a record that is hashed with the kernel `canonicalJson` and one hashed with JCS are different identifiers even for the same data.

## 6. Specification and SDK versions

- **CRP-VER-040** The specification uses SemVer `MAJOR.MINOR.PATCH`. `0.x` is draft: any rule may change, but rule IDs are never renumbered or reused (CR-PROTO-0001 section 10) and every change is recorded with the KD/OD it resolves. `1.0.0` is declared only when the owner accepts the open decisions that block it (OD-02, OD-05, OD-07, OD-10; `OWNER-DECISIONS.md`). After 1.0: MAJOR = wire or conformance-breaking, MINOR = new rule, new optional feature, new vectors that all existing conforming implementations pass, PATCH = editorial or clarification with no behaviour change. Status: Proposed.
- **CRP-VER-041** Test vectors under `protocol/test-vectors` carry the specification version they were generated for and the rule IDs they cover; a vector is never edited in place after release: a new vector supersedes it (a corrected expectation is a bug report against the spec and a KD).
- **CRP-VER-042** SDK versioning: each crate follows SemVer; the workspace declares the supported `(specification, wire)` range in one documented place (README of `sdk/rust`), not only in release notes. An SDK MAJOR is required for a breaking change of the public API; a change in verification outcome for an input of a frozen v1 rule is a bug, never a minor change.
- **CRP-VER-043** The workspace declares `rust-version = 1.88` (verified by `cargo +1.88.0 check --workspace --all-targets --all-features`; 1.85 fails because `sha2` 0.11.3 requires 1.88); the MSRV raise policy, crate names, publication and licence are open (OD-01, OD-06); no compatibility promise about them is made here.

## 7. Compatibility matrix (as of 2026-12-16)

**Status: informative.**

| Component | Wire v1 canonical | Alpha envelope | Request sig profile v1 | Security envelope ctx v1 | Matching (CR-PROTO-0004/0005) |
|---|---|---|---|---|---|
| TS reference `federation/protocol/signatures` | verify + sign | n/a (separate module `federation/envelope.ts`) | sign + verify | n/a (`security/…/signatures`) | separate packages (`mutiny`, `blindmatch`) |
| App (PWA, vault, bazaar, mutiny, discovery, CLI) | not used | sign + verify (production) | not used | not used | cycle engine + local matcher (BlindMatch off by default) |
| Rust SDK `0.1.x` (workspace, unpublished) | target: CC-1..CC-4 | out of scope | target: CC-5 | out of scope | target: CC-6a, CC-6b (`classrupted-matching`) |
| Spec `0.1.0-draft` | normative | informative (Annex A) | normative (0008) | informative (Annex B) | normative (0004, 0005 §§2–10); alpha proposal machine informative |

"Target" means a conformance goal of the SDK, verified only by the vectors and conformance tests that other workstreams produce; this document makes no claim that the Rust crates pass.

## 8. Known divergences

**Status: informative.**

| ID | Item | Behaviour | Resolution |
|---|---|---|---|
| KD-16 | `ext` validated before `v` | v1 TS verifier (CRP-ENV-041) | CRP-VER-023: kept in v1; multi-version verifiers dispatch on `v` first |
