# IP-BOUNDARY — Public SDK and proprietary-component boundary

Spec set: CR-PROTO `0.1.0-draft`. Status of this document: **Draft; rules CRP-IP-001..012 are Proposed** (no owner decision has been recorded about licensing or proprietary components; see OD-01, OD-04). The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD", "SHOULD NOT", "RECOMMENDED", "NOT RECOMMENDED", "MAY", and "OPTIONAL" in this document are to be interpreted as described in BCP 14 [RFC 2119] [RFC 8174] when, and only when, they appear in all capitals, as shown here. This is an engineering boundary description, **not legal advice** and not a licence.

## 1. What exists today (verified, 2026-12-16)

**Status: factual, verified 2026-12-16.**

- **There is no proprietary parser in this repository.** A search of the whole tree found no text mentioning proprietary, trade-secret, closed-source, source-available or NDA parsing code, no binary artifacts (`*.wasm`, `*.node`, `*.so`, `*.dll`), no git submodules, no vendored third-party tree. Everything that parses protocol bytes is plain TypeScript in the public tree: the strict JSON parser (`packages/federation/src/protocol/signatures/envelope.ts`, `packages/security/src/cryptography/primitives.ts`), the alpha envelope parser, the vault backup codecs, the `record verify` CLI. There is nothing to wall off; any boundary below is a **design for what may be added**, created by owner decision.
- **No licence is declared.** The repository has no `LICENSE`, `COPYING` or `NOTICE` file; every `package.json` is `"private": true` with no `license`, `author` or `repository` field; the workspace `Cargo.toml` has `publish = false` and no `license`. Without a grant the default is all rights reserved; no copyright holder is named anywhere. Whether other branches or the hosted repository settings carry a licence was **not** checked. Publishing the SDK or this specification requires OD-01 first.
- **IP-adjacent evidence concerns material outside the repository:** cycle notes state that no expanded private or patent-review BlindMatch material is incorporated into the public change (`docs/development/cycles/20261126-blindmatch-local/OWNERSHIP.md`, `…/20261127-blindmatch-view/ANALYSIS.md`), and `docs/blindmatch/*` is described as a public specification. The existence and content of the private material is unverified; this specification does not and must not describe it.
- The Rust crate `classrupted-parser-api` is a scaffold stub: `no_std`, depends only on `classrupted-types`, contains no code (`sdk/rust/crates/classrupted-parser-api`).

## 2. Purpose of the boundary

**Status: Proposed.**

The public SDK and the protocol must be implementable and verifiable by anyone from the published specification, vectors and open code. A *parser* (anything that turns external, application-specific bytes such as documents, files, exports or imports into the typed data a statement carries) may be implemented by the owner as proprietary software, by third parties, or openly, **without changing what the protocol means**. The boundary keeps the three apart:

1. protocol (specification, vectors, schemas): public, normative;
2. SDK (crates): public, permissively or otherwise licensed per OD-01;
3. parser implementations: any licence, outside the public workspace.

## 3. Rules

- **CRP-IP-001** *Dependency direction.* Public SDK crates MUST NOT depend, directly or transitively, on any proprietary, closed-source or unpublished crate or binary, at build time or run time. The allowed edge is one way: `parser implementation → classrupted-parser-api → classrupted-types`. `classrupted-core`, `classrupted-codec`, `classrupted-crypto`, `classrupted-matching` MUST NOT depend on `classrupted-parser-api` or any parser. The facade `classrupted-sdk` MAY re-export `classrupted-parser-api` (traits) and nothing else from this boundary.
- **CRP-IP-002** *Contract crate content.* `classrupted-parser-api` MUST contain only: trait definitions, plain-data input and output types, error types (mapped to the common error catalogue, not a parallel one), limits as explicit parameters with protocol-default constants, and a deterministic synthetic implementation used only for tests and examples. It MUST NOT contain parsing algorithms for real formats, models, tables or heuristics. Status: Spec-only (crate is a stub).
- **CRP-IP-003** *Determinism and purity.* A parser contract implementation MUST be a pure function of `(input bytes, configuration, explicit parameters)`: no network, file or environment access, no wall clock or randomness except through injected traits, no global mutable state. The same inputs MUST give the same outputs byte for byte on every supported platform.
- **CRP-IP-004** *Output is untrusted.* The SDK MUST re-validate everything a parser returns under the same strict limits as external input (CRP-LIM-*, CRP-SER-*) before it signs, hashes, stores or transmits it. A parser can therefore never cause a signed byte sequence the core would not accept, and a parser bug cannot widen what a verifier accepts. A parser's claim of "validated" has no effect.
- **CRP-IP-005** *Bounded resources.* The contract MUST pass a maximum input size, output size, nesting depth, node count and a time/step budget (time through the injected clock). The SDK enforces its own budgets around the call; a parser exceeding them yields a typed error, never a partial result.
- **CRP-IP-006** *Failure and errors.* A parser either returns a complete result or an error from a closed enumeration; it MUST NOT panic across the boundary, MUST NOT return partial results, and MUST NOT include input excerpts, key material or file paths in error text (CRP-SEC-071, CRP-SEC-075).
- **CRP-IP-007** *No data exfiltration.* A parser receives only the bytes and configuration needed for the call; it MUST NOT receive secrets, keys, vault handles, tokens or user identifiers beyond what the call requires, MUST NOT emit telemetry and MUST NOT retain input after returning. Outside the SDK process the same constraints apply to any out-of-process or WebAssembly plug-in.
- **CRP-IP-008** *Protocol independence.* Nothing in CR-PROTO-0002..0008, the vectors or the conformance suite MAY require a proprietary parser. Conformance claims (CRP-VER-001) are about the protocol classes; they say nothing about parser quality. Tests use only the synthetic parser.
- **CRP-IP-009** *Public surface only.* Public repositories, documentation, vectors, issues and generated artifacts MUST NOT contain proprietary parser source, sample proprietary data, model weights, trade-secret algorithms, private BlindMatch or patent-review material, customer data or credentials. Vectors are synthetic; a fixture that could not be published if the parser were opened is not a fixture.
- **CRP-IP-010** *Third-party code and data.* Every non-first-party dependency, data set or schema imported into a public crate MUST have a recorded name, version and licence in a machine-readable inventory before release, and its licence MUST be compatible with the SDK licence chosen under OD-01. Vendor SDKs that are not openly licensed count as proprietary under CRP-IP-001. Status: Proposed (a CI licence check is not present; Rust `deny`-style policy is for the SDK worker).
- **CRP-IP-011** *Contribution and provenance.* Until OD-01 fixes the licence, copyright holder and contribution terms, no external contribution to the protocol or SDK may be merged on the assumption of a particular licence, and files SHOULD NOT carry a licence header or SPDX identifier. After OD-01, each file's header and the repository licence MUST agree.
- **CRP-IP-012** *Plug-in loading.* The SDK protocol crates MUST NOT load code dynamically (`dlopen`, plug-in directories, remote code). A host application links or spawns a parser itself and passes it to the SDK through the trait (static composition or an application-chosen process boundary). Status: Proposed.

## 4. What counts as proprietary (for CRP-IP-001, 009, 010)

**Status: Proposed.**

Counts: unpublished algorithms, formats and heuristics owned by the project owner or a third party; trained models and data sets; non-openly licensed vendor SDKs, binaries and services; and private or patent-review material for BlindMatch or other products. Does **not** count: the protocol, the vectors, this specification, the open TypeScript reference, RFC-defined algorithms, and openly licensed third-party libraries whose licences are recorded (CRP-IP-010).

## 5. Dependency graph (normative direction, Proposed)

```
 proprietary parser (out of repo)  -->  classrupted-parser-api  -->  classrupted-types
 public SDK crates (core/codec/crypto/matching)  -->  classrupted-types      (no edge to parser-api)
 classrupted-sdk (facade)  -->  all public crates, may re-export parser-api traits
 any proprietary crate  -/->  must never be depended on by a public crate
```

## 6. Verification of the boundary (Proposed)

A CI job SHOULD fail when: the dependency graph of a public crate contains a crate absent from the allow-list; a public crate depends on `classrupted-parser-api` other than the facade; a file under `protocol/` or `sdk/rust/` matches a configured deny-list of proprietary identifiers (kept outside the repository); a vector or fixture is not marked synthetic. These checks belong to the SDK and CI owners; this document defines only the requirement.

## 7. Open decisions

**Status: open (OWNER-DECISIONS.md).**

- **OD-01** Licence, copyright holder, patent grant and brand use for the SDK, the specification and the vectors (each may differ, e.g. specification under a permissive document licence, code under Apache-2.0 or MIT, vectors CC0).
- **OD-04** Whether a proprietary parser will exist, who owns it, its licence, and whether it is distributed with or separately from the SDK.
- **OD-06** Crate names, publication and trademark for the public crates.
