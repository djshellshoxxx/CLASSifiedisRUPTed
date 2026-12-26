# CR-PROTO-0001 — ClassRupted protocol: overview, terminology, conformance

Spec set: ClassRupted Protocol (CR-PROTO) `0.1.0-draft`, 2026-12-16. Document status: **Draft, normative** for sections 7 (conformance), 8 (unknown/extension policy); other sections are descriptive. Honest scope statement: of the protocol described by the repository's planning documents, **only the signature layer (strict codec, JCS, did:key, canonical envelope, RFC 9421 request signatures; CR-PROTO-0002/0003/0008) and the matching engines (Mutiny cycle discovery and BlindMatch local matcher/intent/session; CR-PROTO-0004/0005, BlindMatch disabled by default) are implemented in TypeScript** (the app still signs the legacy alpha envelope of CR-PROTO-0003 Annex A); an unpublished Rust SDK workspace (`sdk/rust/`) targets CC-1..CC-6b. Everything else (relay, inbox transport, record layer, delegation, revocation, confidential matching) is Spec-only or Proposed and is labelled so.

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
| Profile | Used in three distinct senses: (1) envelope conformance profile `portable` or `compat` (`CRP-PRF-001`); (2) serialization limit triple `(maxRawBytes, maxBytes, maxDepth)` (`CR-PROTO-0002 §1`); (3) request-signature profile `device` or `relay` (`CR-PROTO-0008 §4`) |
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
| did:key encode/decode (Ed25519) | Implemented-TS (`compat`); Proposed strict (`portable`, CRP-DID-006) | CR-PROTO-0003 §3 |
| Compute `cid`; sign envelope; verify envelope → `{cid, author, signerKey}` | Implemented-TS | CR-PROTO-0003 §4-8 |
| Sign/verify HTTP request (RFC 9421 + RFC 9530), nonce store | Implemented-TS (library only) | CR-PROTO-0008 |
| Security envelope with domain-separated header (`ctx`) | Implemented-TS (library, unwired) | CR-PROTO-0003 Annex B |
| Legacy alpha envelope sign/verify (app) | Implemented-TS (production, legacy) | CR-PROTO-0003 Annex A |
| Chains, dedup, tombstones, registry, delegation, key lifecycle, relay receipts, inbox transport | Spec-only | CR-PROTO-0003 §9 |
| Cycle discovery (Mutiny) | Implemented-TS in apps' packages | CR-PROTO-0004 |
| Local candidate matching, private intent lifecycle and matching session (BlindMatch); Mutiny trade-proposal machine | Implemented-TS in apps' packages (proposal machine: alpha, informative); confidential matching modes: Spec-only | CR-PROTO-0005 |

## 5. Trust boundaries (summary; diagram `protocol/diagrams/trust-boundaries.mmd`, normative text CR-PROTO-0007 §2)

B1 untrusted bytes → codec/verifier (everything received is hostile until VS01..VS12 pass). B2 verified envelope → record layer (a valid signature is not authorization, freshness, uniqueness or delegation). B3 vault ↔ relay (relay is trusted for availability only). B4 relay ↔ peer relay (allowlisted peers, signed requests, per-peer quotas; Spec-only transport). B5 SDK ↔ host (clock, RNG, storage, transport injected; no ambient authority). B6 SDK ↔ parser plug-in (output of a parser is untrusted data and is re-validated by the SDK; IP-BOUNDARY).

## 6. Version model (summary; normative in CR-PROTO-0006)

**Status: Implemented-TS (wire `v`), Proposed (spec and SDK versions); summary only.**

Three independent axes: **wire version** (`v`, an integer; 1 today; fixed semantics per value), **protocol (specification) version** (semantic version of this spec set, `0.1.0-draft`), **SDK version** (SemVer of each Rust crate; the SDK states which protocol and wire versions it implements). Statement schemas additionally carry a major in `type` (`…/v1`). There is no capability negotiation (CRP-VER-021).

## 7. Conformance

- **CRP-VER-001** An implementation claims conformance per *class*. A claim names the specification version, the wire version and the class, and for the classes marked "yes" in the *Profile* column below also the envelope profile of CRP-PRF-001 (`portable` or `compat`): `CR-PROTO/0.1 wire=1 class=CC-3 profile=portable`, `CR-PROTO/0.1 wire=1 class=CC-5`. A class is satisfied only if **every** rule listed for it is implemented, except the rules that are Spec-only or Proposed (not targets until promoted, CRP-VER-002), and every vector whose `covers` field cites those rules passes. Vectors that carry an annotation (`non_reproducible`, `uri_failclosed`: the TS verdict is recorded but is not the expectation of this specification; CRP-PRF-003, CR-PROTO-0008 KD-14) are evaluated as the document named there says; `type_violation` vectors are excluded for typed implementations (CRP-SIG-053). A claim for a class with annotated vectors (CC-3, CC-4, CC-5) SHOULD state whether it reproduced the documented verdict (*strict*) or also accepted the TS verdict (*lenient*); only a strict claim covers the behaviour that the annotations protect against the TS verdict (KD-54, KD-55, KD-56, KD-57).

| Class | Name | Rules | Profile |
|---|---|---|---|
| CC-1 | Codec | CRP-SER-* | no |
| CC-2 | Crypto | CRP-DID-*, CRP-SIG-001..007, SHA-256 (FIPS 180-4) | no |
| CC-3 | Envelope verifier | CC-1, CC-2, CRP-ENV-001..016, 030..036, 040..043, CRP-LIM-*, CRP-PRF-001..003 (CRP-ENV-044 is informative) | yes |
| CC-4 | Envelope producer | CC-3, CRP-ENV-020..027 | yes |
| CC-5 | Request signer/verifier | CC-2, CRP-SER-033, CRP-SIG-040..064, 071..073 (not 065, 070, 074, 075, which are Proposed) | no |
| CC-6a | Cycle engine (`discover_cycles`, `canonical_ring`, `cycle_key`) | CRP-CYC-* (CR-PROTO-0004) | no |
| CC-6b | Local matcher (`match_local_candidates`) | CRP-LOC-001..089 (CR-PROTO-0005) | no |
| CC-6c | Intent lifecycle and matching-session admission | CRP-STM-001..019, CRP-LOC-100..107 (CR-PROTO-0005; model-checked, no vectors) | no |

A range such as `CRP-ENV-001..016` names an allocation of the id space, and its endpoints are upper bounds: only ids that the cited document defines are rules (no `CRP-ENV` id between 016 and 020 is defined, `CRP-LOC` has none between 085 and 099, and `CRP-CYC` none above 163). Where a document marks a rule inside a listed range Proposed or Spec-only, the rule is outside the class until promoted (CRP-VER-002). Constants are claimed with the class that uses them: CC-3 needs the envelope constants (CRP-LIM-001..008 and the numbers of CRP-ENV-0nn), CC-5 the request-signature constants (`REQUEST_WINDOW_SEC`, `NONCE_TTL_SEC`, `RELAY_REQUEST_TAG`, CRP-SIG-064). The profile column follows what changes between `portable` and `compat` (CRP-PRF-001: BOM stripping by the verifier, `createdAt`, `seq` verification, signing-key check): the codec, the crypto, the request signatures and the matching classes behave identically under both, their suites run once, and a profile written on such a claim has no meaning (CRP-PRF-003).

- **CRP-VER-002** An implementation MUST NOT claim a class if any rule marked Implemented-TS in that class is knowingly unimplemented, MUST NOT weaken a MUST, and MAY implement stricter behaviour only where this specification says "MAY reject". Spec-only and Proposed rules are conformance targets only when a later revision of the document promotes them.

## 8. Extension, unknown-field and unknown-type policy

**Status: Implemented-TS (behaviour) / Proposed (record-layer wording).**

- **CRP-VER-003** *Unknown `type`.* The signature layer verifies an envelope of any non-empty `type`. A record layer that does not implement a type MUST NOT interpret its payload, MAY store and forward the envelope opaquely, and MUST NOT report it as accepted for application purposes. Types are `classrup.<slug>.<entity>/v<major>` (CTR-ID-001 ID-5); a major it does not support is treated as an unknown type.
- **CRP-VER-004** *Unknown `v`.* Any `v` other than 1 → `UNSUPPORTED_SCHEMA_VERSION` (HTTP 400); never "best effort" parsing.
- **CRP-VER-005** *Unknown top-level members* are accepted, covered by `cid` and `sig`, and preserved byte-exact when forwarded (CRP-ENV-010). *Unknown `ext` members* are preserved and ignored unless named in `ext.crit`, in which case the envelope is refused with `VALIDATION_FAILED`/`UNKNOWN_CRITICAL_EXT` (CRP-ENV-033). *Unknown `payload` members* are governed by the payload schema of the type (CTR-SCH-001 SCH-2/3: additive optional fields within a major).
- **CRP-VER-006** *Unknown did method or multicodec* → `FEDERATION_DID_UNSUPPORTED`. *Unknown error code* received from a peer: classify by HTTP status class (4xx not retryable except 429; 5xx retryable) and never treat as success.
- **CRP-VER-007** Extensions MUST NOT change the meaning of `v=1` fields. New envelope semantics require a new `v` (CR-PROTO-0006). Experimental extension members SHOULD use a name prefix `x-` (Proposed).

## 9. Failure and recovery summary

Structured HTTP error responses use RFC 9457 `application/problem+json` (`protocol/schemas/error-response.schema.json`) backed by the single catalogue `protocol/schemas/error-codes.json` and MUST redact secrets, signatures, payload bytes and attacker-controlled strings longer than 64 characters (CRP-SEC-071). Full classification and recovery flow: `protocol/diagrams/error-recovery-flowchart.mmd`.

| Failure | Wire code / outcome | Behaviour | Retry / recovery |
|---|---|---|---|
| Malformed/oversize/duplicate-key input (VS01–VS02, VS05); bad `did:key` (VS06–VS07); bad `sig` (VS08, VS12); `cid` mismatch (VS09–VS10); unsupported `v` (VS04); bad `ext` / `ext.crit` (VS03) | `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE` (422), `FEDERATION_DID_UNSUPPORTED` (422), `FED_SIGNATURE_INVALID` (400), `FEDERATION_CID_MISMATCH` (422), `UNSUPPORTED_SCHEMA_VERSION` (400), `VALIDATION_FAILED` + `fields` (422) | Fail closed; reject whole input with one stable code, no partial effects, count per peer, never downgrade `v` | Never retry identical bytes (`retryable: false`); fix producer/input |
| Request signature stale (`created_window`, `expired`) | `FEDERATION_REQUEST_SIGNATURE_INVALID` (401), `outcome: "stale"` | Reject request before nonce insertion (RS07–RS08) | Re-sync clock and re-sign with fresh `created` and new `nonce` |
| Request signature replayed (`replay`) | `FEDERATION_REQUEST_SIGNATURE_INVALID` (401), `outcome: "replayed"` | Reject duplicate `(keyid, nonce)` at RS12; inbox receiver may answer from Idempotency-Key store (Spec-only, CRP-SIG-063) | Never replay same nonce; generate a fresh nonce for a new request |
| Request signature invalid (missing headers, malformed `Signature-Input`/`Signature`, `content_digest`, key/profile/tag mismatch, `bad_signature`) | `FEDERATION_REQUEST_SIGNATURE_INVALID` (401), `outcome: "invalid"` | Reject whole request at RS01–RS11 before nonce insertion (CRP-SIG-061) | Never retry unchanged (`retryable: false`); fix sender headers, key role, or target URI |
| Nonce store or downstream dependency unavailable; rate limited | `DEPENDENCY_UNAVAILABLE` (503, `retryable: true`); `RATE_LIMITED` (429, `retryable: true`, `retryAfterMs`) | Verifier fails closed (never accepts when nonce store fails: CRP-SIG-062, CRP-SEC-031) | Retry with bounded backoff (honour `retryAfterMs`); re-sign HTTP request on each attempt |
| Transport / relay unreachable | Network error / 5xx | Local vault state unchanged; delivery status "unknown/pending" (ADR-0016) | Outbox with exponential full-jitter backoff, base 500 ms, cap 30 s, 8 attempts then dead letter (app-level, Implemented-TS in `kernel/src/outbox/{backoff,dispatcher}.ts`; informative) |
| Unknown error code from peer | Uncatalogued code (CRP-VER-006) | Never treat as success; classify by HTTP status class | 4xx (except 429): do not retry; 429 or 5xx: retry with bounded backoff |
| Matching engine validation / graph size / duplicate snapshot / cancellation | `MUTINY_*` (CR-PROTO-0004 §12), `VALIDATION_FAILED` (422), `PAYLOAD_TOO_LARGE` (413), `CONFLICT_REVISION` (409), `PRECONDITION_FAILED` (412) | Fail closed; no partial suggestions (`CRP-CYC-140`, `CRP-LOC-070`) | Never retry unchanged; prune invalid admitted edges (`CRP-CYC-161`), rebuild candidate snapshot (`CRP-LOC-071`), or supply a fresh cancellation token (`CRP-LOC-072`); never tight-loop `MUTINY_INTERNAL` (500) |
| Verifier restart / nonce-store loss | n/a | Stateless envelope verification unaffected; request replay is possible only while its `created` window (±300 s of the verifier clock) is still open, that is until `created` + 300 s, which is up to about 600 s after capture for a request whose `created` lay 300 s in the verifier's future, unless the store is durable (CRP-SEC-031) | Use durable shared nonce store in production |
| Valid signature, unauthorized/unknown semantics | Record-layer code (Spec-only) | Record layer rejects or stores opaque; signature layer reports `not-checked` for chain/delegation/revocation (CRP-ENV-043) | Per record-layer rule |
| Resource exhaustion | `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE` (422), `PAYLOAD_TOO_LARGE` (413), `MUTINY_GRAPH_TOO_LARGE` (422/413) | Limits are checked before crypto or search (CRP-SER-014, CRP-ENV-040, CRP-CYC-040, CRP-LOC-033) | Sender must shrink input |

## 10. Document map and rule-ID allocation

**Status: Proposed.**

| File | Content | Rule IDs |
|---|---|---|
| CR-PROTO-0001 | This overview | CRP-VER-001..009 |
| CR-PROTO-0002 | Canonical serialization | CRP-SER-001..052 |
| CR-PROTO-0003 (+ annex) | Signed envelope; did:key; Ed25519; limits; envelope profiles; legacy and related formats | CRP-ENV-001..079, CRP-DID-001..006, CRP-SIG-001..007, CRP-LIM-001..008, CRP-PRF-001..003 |
| CR-PROTO-0004 | Cycle matching (Mutiny `discoverCycles`) | CRP-CYC-001..189 |
| CR-PROTO-0005 | Local matching (BlindMatch matcher, intent lifecycle, session, Mutiny proposal machine) | CRP-LOC-001..107, CRP-STM-001..029 |
| CR-PROTO-0006 | Versioning and compatibility | CRP-VER-020..049 |
| CR-PROTO-0007 | Security and privacy | CRP-SEC-001..099 |
| CR-PROTO-0008 | Request signatures | CRP-SIG-040..075 |
| IP-BOUNDARY | Proprietary-component boundary | CRP-IP-001..012 |
| OWNER-DECISIONS | Open owner decisions OD-01..37 | - |

Companions: `protocol/schemas/` (`envelope`, `did-key`, `request-signature`, `error-response`, `match-edge`, `cycle-discovery-input`, `cycle-discovery-output`, `local-match-input`, `local-match-output` `*.schema.json`, plus `error-codes.json` and `third-party-inventory.json`), `protocol/diagrams/*.mmd` (`envelope-sign-verify-sequence`, `envelope-verification-flowchart`, `request-signature-sequence`, `error-recovery-flowchart`, `trust-boundaries`, `sdk-integration`, `sdk-module-dependencies`, `matching-flowchart`, `matching-data-flow`, `blindmatch-intent-state`, `mutiny-proposal-state`), `protocol/state-machines/` (`blindmatch-intent.json`, `mutiny-proposal.json`, `check_state_machine.py`, `check_intent_trace.py`), `protocol/test-vectors/` and `protocol/conformance/` (including `reference-python/`, the clean-room Python references, and `blind/`, the spec-only reimplementations). Tests and vectors cite rules in a `covers` field using these IDs. IDs are never renumbered or reused; a withdrawn rule is marked `WITHDRAWN`. The ranges of this table are allocations (upper bounds), not claims that every id in the range is defined (section 7).

## 11. References

**Status: informative.**

Normative: RFC 2119, RFC 8174 (BCP 14); RFC 8259 (JSON); RFC 8785 (JCS); RFC 8032 (Ed25519); RFC 3629 (UTF-8); RFC 4648 (base64/base64url); RFC 3339; RFC 5234 (ABNF); RFC 9421 (HTTP Message Signatures); RFC 9530 (Digest Fields); FIPS 180-4 (SHA-256); ECMA-262 `Number::toString` (via RFC 8785 §3.2.2.3); W3C `did:key` method with Multibase/Multicodec. Informative: RFC 9457 (problem details), RFC 7493 (I-JSON), RFC 9562 (UUIDv7), RFC 8941 (structured fields). Repository contracts: `planning/contracts/CTR-FED-001, CTR-ID-001, CTR-SCH-001, CTR-ERR-001`, ADR-0004, ADR-0016.
