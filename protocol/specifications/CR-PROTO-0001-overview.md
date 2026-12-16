# CR-PROTO-0001 — ClassRupted protocol: overview, terminology, conformance

Spec set: ClassRupted Protocol (CR-PROTO) `0.1.0-draft`, 2026-12-16. Document status: **Draft, normative** for sections 7 (conformance), 8 (unknown/extension policy); other sections are descriptive. Honest scope statement: of the protocol described by the repository's planning documents, **only the signature layer (strict codec, JCS, did:key, canonical envelope, RFC 9421 request signatures) is implemented**, and only as a TypeScript library with tests; the app uses a different legacy format (CR-PROTO-0003 Annex A). Everything else is Spec-only or Proposed and is labelled so.

The key words MUST, MUST NOT, REQUIRED, SHALL, SHALL NOT, SHOULD, SHOULD NOT, RECOMMENDED, NOT RECOMMENDED, MAY, OPTIONAL in this specification set are to be interpreted as described in BCP 14 [RFC 2119] [RFC 8174] when, and only when, they appear in all capitals, as shown here.

Status vocabulary used in every document: **Implemented-TS** (behaviour present in the TS reference and verified), **Spec-only** (specified in the planning documents, no code), **Proposed** (introduced by this spec set; needs owner acceptance). Precedence when sources disagree: owner decisions (`OWNER-DECISIONS.md`) > these specifications > verified TS behaviour for *existing* semantics (never silently changed; deviations are logged as `KD-nn`) > planning documents. Machine-readable truth: `protocol/schemas/`, `protocol/test-vectors/` (ARCHITECTURE §2).

## 1. Objectives

**Status: Proposed (descriptive).**

- **O1** Let independent implementations exchange *signed statements* and obtain identical bytes, ids and verdicts (byte-exact interop).
- **O2** Local-first: a user's vault is authoritative for the user's records; relays are optional, user-selected and never authoritative (ADR-0016).
- **O3** Fail closed, bounded resources, deterministic errors with stable codes.
- **O4** Honesty: a valid signature proves only that a key holder asserted bytes (CRP-ENV-015, CR-PROTO-0007).
- **Non-objectives**: confidentiality of public statements, anonymity, global ordering or consensus, delivery guarantees, payments, identity proofing.

## 2. Terminology

**Status: informative; terms are normative where a rule cites them.**

| Term | Meaning |
|---|---|
| Statement | A claim a party may rely on (listing, offer, consent, tombstone, receipt…) carried as the `payload` of an envelope |
| Envelope | Signed JSON object, CR-PROTO-0003 |
| Principal / author | The identity named in `author`: an Ed25519 `did:key` (CRP-DID-001) |
| Device / signer key | Key that actually signed; named by `ext.signerKey`, else equals the author key |
| `cid` | Content id `sha256-` + base64url(SHA-256(JCS(envelope without `sig`,`cid`))) |
| JCS | JSON Canonicalization Scheme, RFC 8785 |
| Strict JSON | The restricted RFC 8259 profile of CR-PROTO-0002 |
| Verifier / Producer | Party checking / creating envelopes |
| Understood set | The `ext` member names a verifier implements (CRP-ENV-034) |
| Vault | The user's local encrypted store; authoritative for the user's records |
| Relay | Optional self-hostable service: indexes public projections, forwards sealed mailboxes, federates; never authoritative (`apps/relay` does not exist yet) |
| Wire version | The envelope member `v` |
| Profile | A named parameter set (limits, key kinds) such as the envelope profile or `device`/`relay` request profiles |
| KD / OD | Known divergence / owner decision identifiers |

## 3. Participants and roles

| Role | Does | Must not |
|---|---|---|
| Author principal | Owns a root key; is named in `author` | Be assumed to be a real-world identity |
| Device | Holds a key; signs on behalf of the author when delegated (delegation check Spec-only, OD-03) | Sign without the author's delegation (not enforced by the signature layer) |
| Vault (verifier+producer) | Verifies incoming statements, keeps provenance, decides acceptance | Treat relay-supplied time/order as authoritative |
| Relay | Verifies envelopes and requests, indexes, forwards, rate-limits, federates with allowlisted peers | Alter statements, hold user secrets, be authoritative for user records |
| Peer relay | Same, reached by `relay`-profile signed requests | - |
| Implementer / SDK | Provides codec, crypto, envelope, request signatures through injected clock/RNG/storage | Depend on proprietary code in public crates (IP-BOUNDARY) |

## 4. Supported operations

| Operation | Status | Specification |
|---|---|---|
| Strict-parse JSON, canonicalize (JCS), base64url | Implemented-TS | CR-PROTO-0002 |
| did:key encode/decode (Ed25519) | Implemented-TS | CR-PROTO-0003 §3 |
| Compute `cid`; sign envelope; verify envelope → `{cid, author, signerKey}` | Implemented-TS | CR-PROTO-0003 §4-8 |
| Sign/verify HTTP request (RFC 9421 + RFC 9530), nonce store | Implemented-TS (library only) | CR-PROTO-0008 |
| Security envelope with domain-separated header (`ctx`) | Implemented-TS (library, unwired) | CR-PROTO-0003 Annex B |
| Legacy alpha envelope sign/verify (app) | Implemented-TS (production, legacy) | CR-PROTO-0003 Annex A |
| Chains, dedup, tombstones, registry, delegation, key lifecycle, relay receipts, inbox transport | Spec-only | CR-PROTO-0003 §9 |
| Cycle discovery (Mutiny) | Implemented-TS in apps' packages | CR-PROTO-0004 |
| Local candidate matching, private intent lifecycle and matching session (BlindMatch); Mutiny trade-proposal machine | Implemented-TS in apps' packages (proposal machine: alpha, informative); confidential matching modes: Spec-only | CR-PROTO-0005 |

## 5. Trust boundaries (summary; diagram `protocol/diagrams/trust-boundaries.mmd`, normative text CR-PROTO-0007 §3)

B1 untrusted bytes → codec/verifier (everything received is hostile until VS01..VS12 pass). B2 verified envelope → record layer (a valid signature is not authorization, freshness, uniqueness or delegation). B3 vault ↔ relay (relay is trusted for availability only). B4 relay ↔ peer relay (allowlisted peers, signed requests, per-peer quotas; Spec-only transport). B5 SDK ↔ host (clock, RNG, storage, transport injected; no ambient authority). B6 SDK ↔ parser plug-in (output of a parser is untrusted data and is re-validated by the SDK; IP-BOUNDARY).

## 6. Version model (summary; normative in CR-PROTO-0006)

**Status: Implemented-TS (wire `v`), Proposed (spec and SDK versions); summary only.**

Three independent axes: **wire version** (`v`, an integer; 1 today; fixed semantics per value), **protocol (specification) version** (semantic version of this spec set, `0.1.0-draft`), **SDK version** (SemVer of each Rust crate; the SDK states which protocol and wire versions it implements). Statement schemas additionally carry a major in `type` (`…/v1`). There is no capability negotiation (CRP-VER-021).

## 7. Conformance

- **CRP-VER-001** An implementation claims conformance per *class*; a claim names the spec version, wire version and class, e.g. `CR-PROTO/0.1 wire=1 class=CC-3`. A class is satisfied only if **every** rule listed for it is implemented and every vector whose `covers` field cites those rules passes.

| Class | Name | Rules |
|---|---|---|
| CC-1 | Codec | CRP-SER-* |
| CC-2 | Crypto | CRP-DID-*, CRP-SIG-001..007, SHA-256 (FIPS 180-4) |
| CC-3 | Envelope verifier | CC-1, CC-2, CRP-ENV-001..016, 030..043, CRP-LIM-* |
| CC-4 | Envelope producer | CC-3, CRP-ENV-020..024 |
| CC-5 | Request signer/verifier | CC-2, CRP-SIG-040..064 |
| CC-6a | Cycle engine (`discover_cycles`, `canonical_ring`, `cycle_key`) | CRP-CYC-* (CR-PROTO-0004) |
| CC-6b | Local matcher (`match_local_candidates`) | CRP-LOC-001..089 (CR-PROTO-0005) |
| CC-6c | Intent lifecycle and matching-session admission | CRP-STM-001..019, CRP-LOC-100..107 (CR-PROTO-0005; model-checked, no vectors) |

- **CRP-VER-002** An implementation MUST NOT claim a class if any rule marked Implemented-TS in that class is knowingly unimplemented, MUST NOT weaken a MUST, and MAY implement stricter behaviour only where this specification says "MAY reject". Spec-only and Proposed rules are conformance targets only when a later revision of the document promotes them.

## 8. Extension, unknown-field and unknown-type policy

**Status: Implemented-TS (behaviour) / Proposed (record-layer wording).**

- **CRP-VER-003** *Unknown `type`.* The signature layer verifies an envelope of any non-empty `type`. A record layer that does not implement a type MUST NOT interpret its payload, MAY store and forward the envelope opaquely, and MUST NOT report it as accepted for application purposes. Types are `classrup.<slug>.<entity>/v<major>` (CTR-ID-001 ID-5); a major it does not support is treated as an unknown type.
- **CRP-VER-004** *Unknown `v`.* Any `v` other than 1 → `UNSUPPORTED_SCHEMA_VERSION` (HTTP 400); never "best effort" parsing.
- **CRP-VER-005** *Unknown top-level members* are accepted, covered by `cid` and `sig`, and preserved byte-exact when forwarded (CRP-ENV-010). *Unknown `ext` members* are preserved and ignored unless named in `ext.crit`, in which case the envelope is refused with `VALIDATION_FAILED`/`UNKNOWN_CRITICAL_EXT` (CRP-ENV-033). *Unknown `payload` members* are governed by the payload schema of the type (CTR-SCH-001 SCH-2/3: additive optional fields within a major).
- **CRP-VER-006** *Unknown did method or multicodec* → `FEDERATION_DID_UNSUPPORTED`. *Unknown error code* received from a peer: classify by HTTP status class (4xx not retryable except 429; 5xx retryable) and never treat as success.
- **CRP-VER-007** Extensions MUST NOT change the meaning of `v=1` fields. New envelope semantics require a new `v` (CR-PROTO-0006). Experimental extension members SHOULD use a name prefix `x-` (Proposed).

## 9. Failure and recovery summary

| Failure | Behaviour | Retry |
|---|---|---|
| Malformed/oversize/duplicate-key input; bad did; bad signature; cid mismatch; unsupported `v`; bad `ext` | Reject whole input, one stable code (error-codes.json), no partial effects, count per peer | Never (deterministic) |
| Request stale, replayed, wrong key kind | `FEDERATION_REQUEST_SIGNATURE_INVALID` + reason | Sender may re-sign with fresh `created`/`nonce` |
| Transport/relay unreachable | Local state unchanged; delivery status "unknown/pending" (ADR-0016) | Outbox with exponential full-jitter backoff, base 500 ms, cap 30 s, 8 attempts then dead letter (app-level, Implemented-TS in `kernel/src/outbox/{backoff,dispatcher}.ts`; informative) |
| Verifier restart / nonce-store loss | Stateless verification unaffected; replay of a request is possible only inside the ±300 s `created` window (CRP-SEC-031) | - |
| Valid signature, unauthorized/unknown semantics | Record layer rejects or stores opaque; signature layer reports `not-checked` for chain/delegation/revocation | Per record-layer rule |
| Resource exhaustion | Limits are checked before crypto (CRP-SER-014, CRP-ENV-040) | Sender must shrink input |

## 10. Document map and rule-ID allocation

**Status: Proposed.**

| File | Content | Rule IDs |
|---|---|---|
| CR-PROTO-0001 | This overview | CRP-VER-001..009 |
| CR-PROTO-0002 | Canonical serialization | CRP-SER-001..052 |
| CR-PROTO-0003 (+ annex) | Signed envelope; did:key; Ed25519; limits; legacy and related formats | CRP-ENV-001..079, CRP-DID-001..005, CRP-SIG-001..007, CRP-LIM-001..008 |
| CR-PROTO-0004 | Cycle matching (Mutiny `discoverCycles`) | CRP-CYC-001..189 |
| CR-PROTO-0005 | Local matching (BlindMatch matcher, intent lifecycle, session, Mutiny proposal machine) | CRP-LOC-001..107, CRP-STM-001..029 |
| CR-PROTO-0006 | Versioning and compatibility | CRP-VER-020..049 |
| CR-PROTO-0007 | Security and privacy | CRP-SEC-001..099 |
| CR-PROTO-0008 | Request signatures | CRP-SIG-040..064 |
| IP-BOUNDARY | Proprietary-component boundary | CRP-IP-001..012 |
| OWNER-DECISIONS | Open owner decisions OD-01.. | - |

Companions: `protocol/schemas/envelope.schema.json`, `error-codes.json`, `protocol/diagrams/*.mmd` (matching: `matching-flowchart`, `matching-data-flow`, `blindmatch-intent-state`, `mutiny-proposal-state`), `protocol/state-machines/` (`blindmatch-intent.json`, `mutiny-proposal.json`, `check_state_machine.py`), the matching schemas (`match-edge`, `cycle-discovery-input`, `cycle-discovery-output`, `local-match-input`, `local-match-output`), `protocol/test-vectors/` and `protocol/conformance/` (including `reference-python/`, the clean-room Python references for CR-PROTO-0004 and 0005). Tests and vectors cite rules in a `covers` field using these IDs. IDs are never renumbered or reused; a withdrawn rule is marked `WITHDRAWN`.

## 11. References

**Status: informative.**

Normative: RFC 2119, RFC 8174 (BCP 14); RFC 8259 (JSON); RFC 8785 (JCS); RFC 8032 (Ed25519); RFC 3629 (UTF-8); RFC 4648 (base64/base64url); RFC 3339; RFC 5234 (ABNF); RFC 9421 (HTTP Message Signatures); RFC 9530 (Digest Fields); FIPS 180-4 (SHA-256); ECMA-262 `Number::toString` (via RFC 8785 §3.2.2.3); W3C `did:key` method with Multibase/Multicodec. Informative: RFC 9457 (problem details), RFC 7493 (I-JSON), RFC 9562 (UUIDv7), RFC 8941 (structured fields). Repository contracts: `planning/contracts/CTR-FED-001, CTR-ID-001, CTR-SCH-001, CTR-ERR-001`, ADR-0004, ADR-0016.
