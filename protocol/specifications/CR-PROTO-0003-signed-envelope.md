# CR-PROTO-0003 — Signed envelope (canonical, wire version 1)

Spec set: CR-PROTO `0.1.0-draft`. Status of this document: **Draft, normative**. Implemented-TS: `federation/src/protocol/signatures/envelope.ts` (728 lines) over `security/src/cryptography/primitives.ts`; used by tests and the library only. **The application does not use this format today; it uses the legacy alpha format (Annex A)**; the boundary between them is OWNER DECISION OD-02 and is not decided here.

The key words MUST, MUST NOT, REQUIRED, SHALL, SHALL NOT, SHOULD, SHOULD NOT, RECOMMENDED, NOT RECOMMENDED, MAY, OPTIONAL are to be interpreted as described in BCP 14 [RFC 2119] [RFC 8174] when, and only when, they appear in all capitals. Serialization primitives (strict JSON, JCS, base64url) are defined in CR-PROTO-0002 and are referenced as `CRP-SER-NNN`. Status tags per section: Implemented-TS / Spec-only / Proposed. **Proposed, not implemented** marks a recommendation that neither TS nor the Rust SDK 0.1 implements; it cannot be part of a conformance claim until an implementation exists (CR-PROTO-0001 CRP-VER-001). Rule IDs: `CRP-ENV` (envelope), `CRP-SIG` (signatures), `CRP-DID` (identifiers), `CRP-LIM` (limits), `CRP-PRF` (conformance profiles, section 12).

**Conformance profiles.** The envelope layer has two named rule sets, `portable` (the rules as written) and `compat` (legacy-TypeScript parity, four documented deltas). They are defined once, in section 12 (CRP-PRF-001..003). A sentence below that depends on the profile says which one; a sentence that names none holds in both. Every conformance claim names its profile (CRP-PRF-003).

## 1. Model

**Status: Implemented-TS.** A *signed envelope* is a JSON object that carries one statement (`payload`) of a given `type`, attributed to an `author` principal (a `did:key`), optionally signed by a delegated device key (`ext.signerKey`), identified by a content id `cid`, and authenticated by an Ed25519 signature `sig`. A valid signature is evidence only that the holder of the verification key asserted these bytes. It proves nothing about delivery, truth, freshness, uniqueness, delegation, or real-world identity (module spec F11.S01.M03 summary). Authority sources: `planning/contracts/CTR-FED-001.md` FED-2, FED-7; `11_Federation/01_protocol/mod_signatures/module.spec.yaml` rules V01-V08.

## 2. Members

| Member | JSON type | Required to sign | Required to verify | Rule |
|---|---|---|---|---|
| `v` | number, value 1 | yes | yes | CRP-ENV-002 |
| `type` | string, non-empty | yes | yes | CRP-ENV-003 |
| `author` | string, Ed25519 `did:key` | yes | yes | CRP-ENV-004 |
| `createdAt` | string, grammar of the profile (RFC 3339 for `portable`) | yes | yes | CRP-ENV-005 |
| `seq` | number, integer 1..2^53-1 (any integer ≥ 1 when verified under `compat`) | yes | yes | CRP-ENV-006 |
| `prev` | string or `null` | yes | yes | CRP-ENV-007 |
| `payload` | any JSON value (incl. `null`) | yes | **no** (KD-06) | CRP-ENV-008 |
| `ext` | object | no | no | CRP-ENV-009, section 6 |
| `cid` | string `sha256-` + 43 base64url | computed | yes | CRP-ENV-011 |
| `sig` | string, 86 base64url | computed | yes | CRP-ENV-013 |
| other top-level names | any JSON value | no | accepted, signed | CRP-ENV-010 |

- **CRP-ENV-001** An envelope is exactly one JSON object parsed under the envelope profile (CRP-LIM-001..003). A top-level value that is not an object MUST be rejected.
- **CRP-ENV-002** `v` MUST be present; absent → reject (VS04). It MUST be the number 1; any other value, including `"1"`, `2`, `null`, `true`, is rejected as an unsupported version. The token `1.0` or `1e0` denotes 1 and is accepted (CRP-SER-008); producers MUST emit `1`.
- **CRP-ENV-003** `type` MUST be a non-empty string. Producers SHOULD use `classrup.<slug>.<entity>/v<major>` (CTR-ID-001 ID-5). The signature layer does not validate the format or the registry; unknown types are verified like any other (CR-PROTO-0001 CRP-VER-003).
- **CRP-ENV-004** `author` MUST be a string and a valid Ed25519 `did:key` (CRP-DID-002). It names the principal; it is the verification key unless `ext.signerKey` is present (CRP-ENV-014).
- **CRP-ENV-005** `createdAt` MUST be a string in the grammar of the active profile (CRP-PRF-001); any string outside it is rejected (VS05, `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE`).
  - **Profile `portable`** (RFC 3339 §5.6): `YYYY-MM-DD"T"hh:mm:ss[.f+](Z|±hh:mm)`. ASCII digits only; upper-case `T` and `Z`; month 01-12, day 01-31, hour 00-23, minute 00-59, second 00-59 (so `:60` is rejected); offset hour 00-23 and minute 00-59 (`-00:00` is accepted); the fraction has one or more digits (only the first three are significant for the instant); no calendar-validity check (`2026-02-30T00:00:00Z` is accepted). A space instead of `T`, a missing offset, a `+hhmm` offset without colon and a lower-case `t` or `z` are rejected.
  - **Profile `compat`** (the ECMAScript date-time string format as V8 parses it; KD-07, KD-54): the string MUST match `(YYYY|[+-]YYYYYY)[-MM[-DD]][(T|t)hh:mm[:ss[.f+]][Z|z|(+|-)hh:mm]]` fully; ASCII digits; the 6-digit year `-000000` is rejected; month 01-12; day 01-31 (no calendar check); hour 00-23, or 24 only as `24:00`, `24:00:00` or `24:00:00.0` (one or more zero fraction digits); minute and second 00-59; offset hour 00-23 and minute 00-59; and the instant (from the first three fraction digits and the offset; a time without offset is read as UTC) MUST lie within ±8 640 000 000 000 000 ms of the epoch. Examples accepted under `compat` and rejected under `portable`: `2026`, `2026-11-04`, `2026-11-04T10:00`, `2026-11-04T10:00:00z`, `2026-11-04t10:00:00Z`, `2026-11-04T24:00:00Z`. TS reads a date-time without offset in the process time zone and the SDK reads it as UTC; the accept/reject decision is the same except within one day of the ±8.64e15 ms bound (unverified outside time zone UTC).
  - Every string accepted by `portable` is accepted by `compat` (asserted by the `created-at-differential.json` vectors; the two grammars were also compared with the Rust SDK on 77301 generated strings, 0 differences).
  - Producers MUST emit the CTR-ID-001 ID-7 form `YYYY-MM-DDThh:mm:ss.mmmZ` (UTC, millisecond). A signer applies the grammar of the active profile and does **not** enforce the ID-7 form (`2026-11-04T10:00:00Z` signs under both profiles; the SDK offers `created_at::format_instant` to produce it from an injected clock). Enforcing ID-7 at signing is **Proposed, not implemented** (OD-08).
  - A verifier at the signature layer does **not** reject on the clock: age and skew are record-layer concerns (section 9). A verifier MAY report `|createdAt - now|` against a caller-supplied bound as information (Rust SDK: `CreatedAtCheck::ReportSkew`, default off) and MUST NOT fail verification because of it.
  - **Status.** Profile `portable`: **Proposed** (implemented by the Rust SDK, `created_at::parse_portable`). Profile `compat`: implemented by the Rust SDK (`created_at::parse_compat`) as a **subset** of what TS accepts. TS accepts any string for which JavaScript `Date.parse` is finite, which is engine-defined, so `compat` is not full TS parity: 150 legacy-only forms (`Nov 4 2026`, `2026/11/04`, `1`, `2026-11-04 10:00:00`, `2026-11-04T10:00:00+0200`, RFC 2822, one-digit months, comma fractions) are accepted by TS and rejected by `compat` (KD-54; vectors `created-at-differential.json` `legacy_only` and the `non_reproducible` entries of `envelope-differential.json`). OD-08.
- **CRP-ENV-006** `seq` MUST be a JSON number whose value is an integer ≥ 1. Tokens such as `1.0`, `1e0` are accepted (CRP-SER-008); producers MUST emit integer tokens. **Verification:** profile `portable` accepts 1..2^53-1 and rejects larger values (`9007199254740992` and `1e300` are rejected); profile `compat` accepts every integer-valued finite double ≥ 1, as TS does (e.g. `1e300`; KD-08, OD-10). **Production:** a producer MUST NOT sign `seq` > 2^53-1 in any profile (the Rust draft carries `seq` as an unsigned 64-bit integer and rejects 2^53 and above in both profiles; TS signs any integer-valued double: KD-55). **Status: Proposed upper bound** (implemented by the Rust SDK under `portable`). `seq` ordering semantics belong to chains (Spec-only, section 9); the signature layer does not relate `seq` and `prev` (`seq:1` with a non-null `prev` verifies; verified).
- **CRP-ENV-007** `prev` MUST be present and MUST be `null` or a string. The signature layer does not check the string's format; the intended value is the `cid` of the predecessor (CTR-FED-001 FED-3, FED-8).
- **CRP-ENV-008** Producers MUST include `payload` (any JSON value, `null` allowed). A verifier MUST NOT reject an envelope merely because `payload` is absent: such an envelope verifies if every other check passes, **in both profiles** (KD-06; the signature covers whatever members exist), and the verifier SHOULD report `payload: absent` to its caller in the success result (Rust SDK: `PayloadPresence::Absent`; TS reports nothing). Absence is a record-layer error (payload schema, statement registry, Spec-only). `protocol/schemas/envelope.schema.json` lists `payload` as required because it describes envelopes as produced; it is not the verifier's acceptance test.
- **CRP-ENV-009** `ext`, if present, MUST be a JSON object (not `null`, not an array) satisfying section 6.
- **CRP-ENV-010** Unknown top-level members MUST be accepted by the signature layer; they are part of `cid` and of the signed bytes (removing one invalidates the signature) and MUST be preserved by relays. The TS producer cannot emit them. CTR-SCH-001 SCH-2 says unknown keys live only under `ext`; enforcing that is a record-layer matter and is **Proposed** (OD-09). A top-level member named `__proto__` is an ordinary member (CRP-SER-006): it is part of `U` and `M` like any other. The TS verifier does not treat it so (KD-56); a conforming verifier does.

## 3. Identifiers: did:key

**Status: Implemented-TS** (`primitives.ts:71-109`).

- **CRP-DID-001** An Ed25519 public key `pk` (32 bytes) is encoded as `did:key:z` + base58btc(`0xED 0x01` ‖ `pk`) (multibase `z` = base58btc; `0xED 0x01` = unsigned-varint multicodec `ed25519-pub`). Base58 alphabet: `123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz`. Every valid string has 56 characters and begins `did:key:z6Mk` (verified over 20000 random keys).
- **CRP-DID-002** To decode `s`, an implementation MUST: (1) require `s` to match `^did:key:z[1-9A-HJ-NP-Za-km-z]{46,48}$` over the whole string (no fragment, query, path or whitespace); (2) base58-decode the part after `z` to bytes; (3) require exactly 34 bytes with byte0 = `0xED` and byte1 = `0x01`; (4) re-encode the last 32 bytes and require equality with `s`. Any failure → `FEDERATION_DID_UNSUPPORTED` (HTTP 422). Multicodecs for secp256k1 (`0xE7`), P-256 (`0x80 0x24`) and every other method (`did:web`, ...) are rejected.
- **CRP-DID-003** Decoding does not test that the 32 bytes are a valid curve point; such keys fail at VS12 with `FED_SIGNATURE_INVALID`.
- **CRP-DID-004** The same decoder serves `author` and `ext.signerKey`. A producer asked to encode a key of any length other than 32 MUST fail with `FEDERATION_DID_UNSUPPORTED`.
- **CRP-DID-005** A `did:key` is a pseudonymous identifier that links every statement of one author (CR-PROTO-0007).

## 4. Content id, signed bytes, signature

**Status: Implemented-TS** (`envelope.ts:262-286, 520-598`).

Let `E` be the parsed envelope object (all members, including unknown ones).

- **CRP-ENV-011** *Unsigned body* `U = E` without members `cid` and `sig`. `cid = "sha256-" ‖ base64url(SHA-256(JCS(U)))` (CRP-SER-040): 7 + 43 = 50 characters. `cid` is not checked for hex or other encodings (alpha hex cids are rejected, Annex A).
- **CRP-ENV-012** *Signed bytes* `M = JCS(E without member sig)`; the `cid` member is **included**, so the cid is covered by the signature and cannot be swapped without invalidating it. `M` is exactly the byte string that is signed and verified.
- **CRP-ENV-013** `sig = base64url(Ed25519-Sign(sk, M))`, 64 bytes → 86 characters, canonical (CRP-SER-031). The final transmitted envelope contains `sig`.
- **CRP-ENV-014** *Verification key.* If `ext` is an object that has a member `signerKey` (any JSON value, including `null`), the key is decoded from that member under CRP-DID-002 (non-string → `FEDERATION_DID_UNSUPPORTED`) and is the verification key; otherwise the key is that of `author`. The result's `signerKey` field is the did string of the key used (equals `author` when none).
- **CRP-ENV-015** The verifier does **not** decide whether `signerKey` is authorized to sign for `author` (delegation, F11.S01.M02 V14, Spec-only; OD-03). A successful result MUST be reported to callers as `{cid, author, signerKey}` and MUST NOT be presented as "authorized".
- **CRP-ENV-016** Because `JCS` sorts member names, `M` is independent of wire member order and whitespace. (TS contains an optimisation that splices `,"cid":"…"` after the `author` member when all names are standard; it is observationally identical to the definition and MUST NOT be treated as normative.)

Worked example (golden `rootSigned`, `tests/fixtures/federation/envelope-golden.json`; root seed `000102…1f`, public key hex `03a107bff3ce10be1d70dd18e74bc09967e4d6309ba50d5f1ddc8664125531b8`, `did:key:z6MkehRgf7yJbgaGfYsdoAsKdBPE3dj2CYhowQdcjqSJgvVd`). `JCS(U)` (337 bytes):

```
{"author":"did:key:z6MkehRgf7yJbgaGfYsdoAsKdBPE3dj2CYhowQdcjqSJgvVd","createdAt":"2026-11-04T10:00:00.000Z","ext":{"audience":"public","stream":"pub"},"payload":{"amountMinor":"4500","currency":"EUR","listingId":"0192f3a4-5b6c-7d8e-9f01-23456789abcd","title":"Vintage Bike"},"prev":null,"seq":1,"type":"classrup.bazaar.listing/v1","v":1}
```

SHA-256 = `ce54fbce22fd29124325bd8e7b2b1642707d4d9c657296cf0504dc3ee21c2887` → `cid = sha256-zlT7ziL9KRJDJb2OeysWQnB9TZxlcpbPBQTcPuIcKIc`. `M` (396 bytes) is the same text with `,"cid":"sha256-zlT7ziL9KRJDJb2OeysWQnB9TZxlcpbPBQTcPuIcKIc"` inserted after the `author` member. `sig = 6r8lm9Yrr1W7PzVvdZD4m492CZeQljRF79f09uvKfEDa4uEJvU0NrDn2xu7QocpRSLM0kfruZFBVLm0e2859Aw`; the final canonical envelope is 491 bytes. Other goldens: `deviceSigned` (seq 2, `prev` = root cid, `ext.signerKey` = device did, cid `sha256-EZTts0Kn3aEI9jK66zh1joT3nSpQzoMWMTBhpTT9E3w`), `relaySigned` (cid `sha256-n-V6Oe8RpzcgMcrc2H2pVH3paH4GRJFECLun_rF53go`).

## 5. Production (signing)

**Status: Implemented-TS** (`signProtocolEnvelope`, `envelope.ts:288-386`; module spec names it `signEnvelope`, KD-09).

- **CRP-ENV-020** A producer MUST, before signing, check and fail as follows (codes per section 7 of CR-PROTO-0002/this document): `type` empty, `createdAt` outside the grammar of the active profile (CRP-ENV-005), `seq` not an integer in 1..2^53-1 in **either** profile (CRP-ENV-006), or `payload` absent → `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE`; `author`, or the key named by the `signerKey` argument or by an existing `ext.signerKey`, not an Ed25519 did:key (a non-string `ext.signerKey` included) → `FEDERATION_DID_UNSUPPORTED`; `ext` not a valid `ext` (section 6, with the understood set of CRP-ENV-026) → `VALIDATION_FAILED`; `v` other than 1 → `UNSUPPORTED_SCHEMA_VERSION` (TS only: the Rust draft has no `v` member, it is always 1); the signing key not exactly 32 bytes (TS only: the Rust signer is typed) or the signing operation failing → `FED_SIGNATURE_INVALID`; `len(M) + 95 > 262144` (CRP-ENV-022) → `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE`; and the key/`signerKey` mismatch of CRP-ENV-024 (profile `portable` only) → `FED_SIGNATURE_INVALID`. **Status: Implemented-TS** for the checks and codes; the `seq` bound and the portable mismatch check are Proposed (implemented by the Rust SDK).
- **CRP-ENV-021** Order: build `U` (CRP-ENV-011) → compute `cid` → form `E` with `cid` → `M = JCS(E)` → sign → add `sig`.
- **CRP-ENV-022** A producer MUST reject an envelope whose `len(M) + 95 > 262144`; 95 = `len(,"sig":"` + 86 + `")` is the size `sig` adds (CRP-LIM-006).
- **CRP-ENV-023** Signing is deterministic (RFC 8032): the same `(M, key)` yields the identical `sig`; producers need no randomness.
- **CRP-ENV-024** *Signing key versus named key.* Profile `portable`: a producer MUST check that the public key of the signing secret equals the key named by `ext.signerKey` (or by `author` when absent) and fail with `FED_SIGNATURE_INVALID` (SDK detail `signer_key_mismatch`) otherwise, because the envelope would not verify (VS12). Profile `compat`: not checked (TS behaviour); the producer emits an envelope that fails VS12 (KD-10). When a device key signs, the producer MUST set `ext.signerKey` to that key's did; TS and the Rust SDK merge it into `ext` (`envelope.ts:326-330`) and overwrite a value the draft carries. **Status: Proposed** (implemented by the Rust SDK under `portable`; TS does not check).
- **CRP-ENV-025** *Order of simultaneous producer faults.* The wire code of a failed signing call is the code of the first failing check. Reference order: (1) TS only: the signing key length (`FED_SIGNATURE_INVALID`), then `v` (`UNSUPPORTED_SCHEMA_VERSION`); (2) `type`, `createdAt`, `seq` and, in TS, `prev` and the presence of `payload` (all `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE`, so their relative order is not observable); (3) `author` did; (4) `signerKey` did (the argument, else an existing `ext.signerKey`; TS reports a non-object `ext` as `VALIDATION_FAILED` / `INVALID_TYPE` between 3 and 4, which the typed Rust draft cannot express); (5) `ext` per section 6; (6) profile `portable` only: key/`signerKey` mismatch (CRP-ENV-024); (7) nesting of the caller-built `payload`, `cid`, canonical size (CRP-ENV-022); (8) the signing operation. For every pair of faults that both implementations can express, TS and the Rust SDK report the same code; they differ only through checks that exist on one side. No vector has two simultaneous producer faults, so this order is established by reading both sources and is not exercised by any test. **Status: Proposed** (diagnostic; callers MUST NOT depend on the order).
- **CRP-ENV-026** *Understood set at signing.* A producer defines the `ext` it signs, so every string named in `ext.crit` is understood by the producer: the understood set used at signing is the set of strings in the `crit` array (TS: `validateExt(extObj, new Set(crit))`; Rust SDK: the same). The other `crit` rules of CRP-ENV-033 still apply (array of 1..16 elements, non-empty strings, no duplicates, every name present in `ext`; a non-string element is `INVALID_CRIT_MEMBER`). A producer can therefore sign an envelope that a verifier with an empty understood set refuses with `UNKNOWN_CRITICAL_EXT`; that is the intended `crit` semantics. **Status: Implemented-TS** (also in the Rust SDK).
- **CRP-ENV-027** *Draft members.* A producer builds the unsigned body only from `type`, `author`, `createdAt`, `seq`, `prev`, `payload`, the optional `ext`, and the constant `v = 1`; it computes `cid` and `sig` itself. A caller-supplied `cid`, `sig` or unknown top-level member is never signed: TS ignores them (the body is built from named draft members), and the Rust draft type has no member for `cid`, `sig` or `v`. Unknown top-level members therefore enter an envelope only through other producers and are handled by verifiers under CRP-ENV-010. **Status: Implemented-TS** (also in the Rust SDK; read from the sources, no vector feeds a draft with `cid` or `sig`).

## 6. The `ext` member

**Status: Implemented-TS** (`validateExt`, `envelope.ts:137-171`; CTR-SCH-001 SCH-2).

- **CRP-ENV-030** `ext` MUST be a JSON object; `null`, arrays and scalars are rejected (`INVALID_TYPE`).
- **CRP-ENV-031** `len(JCS(ext)) ≤ 4096` bytes, else `MAX_BYTES_EXCEEDED` (4096 accepted, 4097 rejected; verified). Depth is limited by CRP-LIM-003.
- **CRP-ENV-032** *Registered members* (informative here; registry is Spec-only): `stream` (string; `pub` or `thr:<b64url 16 bytes>`, ≤ 64 chars, chain scope, FED-8), `audience` (string), `signerKey` (did, CRP-ENV-014), `crit` (below). The signature layer validates **only** `signerKey` and `crit`; the types and values of `stream` and `audience` are not checked.
- **CRP-ENV-033** `crit`, if the member exists, MUST be an array of 1..16 elements (`INVALID_CRIT_ARRAY` otherwise). Each element, in order, MUST be a non-empty string not seen earlier (`INVALID_CRIT_MEMBER`), MUST name a member present in `ext` (`MISSING_CRIT_TARGET`), and MUST be in the reader's *understood set* (`UNKNOWN_CRITICAL_EXT`). Checks run per element in that order; the first failing element decides the field code (so a duplicate of an un-understood name reports `UNKNOWN_CRITICAL_EXT`).
- **CRP-ENV-034** The understood set is an input of the verifier (empty by default). The protocol defines no built-in understood members: `crit:["signerKey"]` with an empty set is rejected. A relay or application passes the names it implements.
- **CRP-ENV-035** `ext` members not named in `crit` are preserved byte-exact (as values), accepted whether understood or not, and stay inside the signed bytes.
- **CRP-ENV-036** All `ext` failures are `VALIDATION_FAILED` (HTTP 422) with one `fields` entry `{path, code}`: paths `ext` or `ext.crit`; codes `INVALID_TYPE`, `NOT_CANONICALIZABLE`, `MAX_BYTES_EXCEEDED`, `INVALID_CRIT_ARRAY`, `INVALID_CRIT_MEMBER`, `MISSING_CRIT_TARGET`, `UNKNOWN_CRITICAL_EXT`. `NOT_CANONICALIZABLE` is unreachable for wire input: an `ext` that came out of VS01 always canonicalizes. It is reachable only for a caller-built (not parsed) `ext` object, for instance at signing (an unbounded-nesting or non-serializable value in a draft).

## 7. Verification pipeline

**Status: Implemented-TS** (`prepareProtocolVerification`, `envelope.ts:445-599`; `verifyProtocolEnvelope`, `:601`). Inputs: wire bytes, understood-ext set. Output: `{cid, author, signerKey}` or exactly one error.

- **CRP-ENV-040** A verifier MUST evaluate VS01..VS12 in this order and MUST return the code of the first failing step; the order and the codes are the same in both profiles (section 12). All steps up to VS11 are cheap and MUST precede any signature verification; limits (VS01) MUST precede any hash.

| Step | Check | Failure code | Module-spec rule | Rules |
|---|---|---|---|---|
| VS01 | Raw bytes ≤ 1048576 (a BOM counts); BOM per profile (CRP-SER-002); valid UTF-8; strict parse; depth ≤ 32; `len(JCS(E)) ≤ 262144`; no duplicate names (reason slugs per CRP-SER-051) | `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE` | V01 | SER-001..014, LIM-001..003 |
| VS02 | Top-level value is an object (a pre-parsed in-memory object that did not come from VS01 is also rejected, `params.reason="unparsed_object"`) | same | V01 | ENV-001 |
| VS03 | If `ext` member exists: valid per section 6 | `VALIDATION_FAILED` + `fields` | V08 | ENV-030..036 |
| VS04 | `v` present; `v == 1` | missing: `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE`; other value: `UNSUPPORTED_SCHEMA_VERSION` (400) | - | ENV-002 |
| VS05 | `type` non-empty string; `author` string; `createdAt` valid under the profile; `seq` valid under the profile; `prev` present and null/string | `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE` | - | ENV-003..007 |
| VS06 | `author` decodes as Ed25519 did:key | `FEDERATION_DID_UNSUPPORTED` | V03 | DID-002 |
| VS07 | If `ext` has `signerKey`: string and decodes as Ed25519 did:key | `FEDERATION_DID_UNSUPPORTED` | V07 | ENV-014 |
| VS08 | `sig` is a string, canonical base64url, exactly 64 bytes | `FED_SIGNATURE_INVALID` (400) | V02 | SIG-002 |
| VS09 | `cid` is a string of the form `sha256-` + 43 `[A-Za-z0-9_-]` | `FEDERATION_CID_MISMATCH` | V05 | ENV-011 |
| VS10 | `len(JCS(U)) ≤ 262144`; `"sha256-"+b64url(SHA-256(JCS(U)))` equals `cid` exactly | `…NOT_CANONICALIZABLE` (size) / `FEDERATION_CID_MISMATCH` | V05 | ENV-011 |
| VS11 | `M = JCS(E−sig)` exists and `len(M) ≤ 262144` (implied by VS01 for wire input) | `…NOT_CANONICALIZABLE` | V01 | ENV-012 |
| VS12 | Strict Ed25519 verify of `sig` over `M` with the verification key | `FED_SIGNATURE_INVALID` | V04 | SIG-001..005 |

- **CRP-ENV-041** *Consequences of the order* (all verified): an envelope with neither `sig` nor `cid` reports `FED_SIGNATURE_INVALID`, not `FEDERATION_CID_MISMATCH`; a tampered payload with a stale `cid` reports `FEDERATION_CID_MISMATCH`, not a signature error; an `ext` error precedes the `v` check (a `v:2` envelope with an invalid `ext` reports `VALIDATION_FAILED`); an unknown `ext.crit` member is refused before any hash.
- **CRP-ENV-042** Verification never partially succeeds and has no side effects. A failure MUST NOT be retried with the same input. Diagnostics MAY log the first 12 characters of `cid`, the first 16 of `author` and the error code; they MUST NOT log `sig`, `payload` or key material (module spec, privacy section).
- **CRP-ENV-043** A success result carries no claim about chain position, dedup, time, delegation or revocation (section 9). Implementations SHOULD surface these as explicit `not-checked` values (the `record verify` CLI contract already does: chain/revocation `unchecked`, ownership `not-established`; `docs/future-cli-spec.md`).

- **CRP-ENV-044** *Reachability notes (informative).* For wire input (bytes that passed VS01) the following checks cannot fail: the `NOT_CANONICALIZABLE` size outcomes of VS10 and VS11 (`len(JCS(U))` and `len(M)` are at most `len(JCS(E))`, which VS01 bounds), and `NOT_CANONICALIZABLE` of `ext` at VS03 (CRP-ENV-036). VS09 (pattern of `cid`) and VS10 (exact comparison with the recomputed cid) report the same code, `FEDERATION_CID_MISMATCH`, for a malformed `cid`, so an implementation MAY merge them; there is no wire-visible effect. The VS02 `unparsed_object` outcome applies only to a pre-parsed object handed to the verifier API. **Status: informative** (derived from the table above; checked by reading the TS and Rust sources).

Differential evidence (2026-12-16; not a substitute for the repo test suite): an independent Python implementation of VS01..VS12 written from an earlier revision of this text agreed with the TS oracle on 2906 generated envelopes (valid, tampered, re-signed with structural mutations, byte-level mutations) except exactly KD-01, KD-07, KD-08, that is, it realised profile `portable`. A second, blind Python implementation (`protocol/conformance/blind/envelope`, `python3 -B run_vectors.py`) reproduced all 24130 vectors it covers under the profile each vector names (`expect` for `compat`, `portable` where present for `portable`, `rust` for `non_reproducible` entries), after 15 gaps in the previous text that this revision addresses (`protocol/conformance/blind/envelope/SPEC-GAPS.md`).

## 8. Strict Ed25519 verification

**Status: Implemented-TS** (`ed25519VerifyStrict`, `primitives.ts:564-607`; `…Async` `:612-655`, WebCrypto after identical pre-checks).

- **CRP-SIG-001** The algorithm is pure Ed25519 (RFC 8032 §5.1): no context, no prehash (not Ed25519ctx/ph); public key 32 bytes; signature 64 bytes = `R(32) ‖ S(32)`; message = `M`.
- **CRP-SIG-002** `sig` text: unpadded canonical base64url (CRP-SER-031), exactly 64 decoded bytes; padded, standard-alphabet, 63- or 65-byte, or non-canonical-tail text → `FED_SIGNATURE_INVALID`.
- **CRP-SIG-003** *Reject list.* Verification MUST fail (`FED_SIGNATURE_INVALID`) if any of: (a) `S ≥ L`, with `L = 2^252 + 27742317777372353535851937790883648493` and `S` read little-endian (malleability; `S+L` forms are rejected); (b) the public-key encoding is non-canonical (`y ≥ 2^255-19`, or `x = 0` with sign bit 1) or does not decode to a curve point; (c) the public key is of small order (order dividing 8); (d) the public key is not torsion-free (`[L]A ≠ identity`, "mixed order"); (e) the encoding of `R` is non-canonical (same test as b) or does not decode; (f) `R` is of small order; (g) the equation of CRP-SIG-004 fails.
- **CRP-SIG-004** The equation is cofactorless: `[S]B = R + [k]A` with `k = SHA-512(R ‖ A ‖ M) mod L`, hash input being the raw 32-byte encodings as received, `k` read little-endian. Cofactored or batch equations MUST NOT be used to accept a signature that individual cofactorless verification rejects.
- **CRP-SIG-005** The eight small-order encodings (hex; identical to `rfc8032.json` `smallOrderPublicKeys`). Implementations MUST reject every one of them as `A` and as `R`:

```
0100000000000000000000000000000000000000000000000000000000000000
ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f
0000000000000000000000000000000000000000000000000000000000000080
0000000000000000000000000000000000000000000000000000000000000000
c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a
c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa
26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05
26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85
```

- **CRP-SIG-006** Implementation note: `ed25519-dalek` `verify_strict` alone does not enforce (b)/(d) completely (it rejects small-order `A`/`R` and `S ≥ L` but accepts mixed-order `A`); the Rust crate MUST add the extra checks (ARCHITECTURE crypto row). The TS suite covers mixed-order and small-order forgeries synchronously and asynchronously (T23, `signatures.test.ts`, mixed key `b502ff3d92e31d8190b4aa4ea0414005167fad089c4de9dac8a2fc850fed4f58`).
- **CRP-SIG-007** Differential evidence for CRP-SIG-003/004: an independent Python implementation of the reject list agreed with TS `ed25519VerifyStrict` on 1811 generated `(sig, msg, pub)` cases (RFC 8032 vectors, bit flips, `S+L`, small-order and non-canonical `A`/`R`, mixed-order `A`, truncated and extended signatures); 0 differences.

## 9. Reserved and Spec-only

Nothing below is checked by the signature layer. Implementations MUST NOT infer it from a valid signature, and MUST report it as not-checked (CRP-ENV-043).

| ID | Item | Status | Source |
|---|---|---|---|
| CRP-ENV-070 | Chains: `(author, signerKey, ext.stream)`, anchored on first sight, gaps buffered ≤ 24 h then `chainGap`, forks only on `seq` collision, chains detect equivocation and never gate acceptance (OD-11) | Spec-only | CTR-FED-001 FED-8; no code under `federation/src/protocol/records` |
| CRP-ENV-071 | Dedup by `cid`; precedence duplicate > held_on_fork > fork > anchor > next > backfill > reanchor > buffer; gap ≤ 100 buffered; buffer caps 50/5/500/5000 | Spec-only | `11_Federation` mod_dedup |
| CRP-ENV-072 | Tombstones: only author-signed tombstones bind (`classrup.federation.tombstone/v1`); `classrup.federation.relay_removal/v1` is advisory and index-local; stubs kept ≥ max(180 d, type `maxAge`) | Spec-only | FED-9 |
| CRP-ENV-073 | Statement registry (`type`, owner, signerRole, payloadSchema, `maxAge`, privacy class); `createdAt` ≤ 10 min in future and ≤ registry `maxAge` old; supersession by registry version, never `createdAt` | Spec-only | FED-11, mod_records V08 |
| CRP-ENV-074 | Delegation: `ext.signerKey` authorized by the author's portable identity document | Spec-only (OD-03) | F11.S01.M02 V14, F07 |
| CRP-ENV-075 | Key lifecycle: statuses active/revocation_pending/contested/revoked/expired, rotation, revocation lists, device-link | Spec-only | `16_Security/02_cryptography/mod_management` |
| CRP-ENV-076 | Relay receipts: signed bytes `"classrup-relay-receipt:v1" ‖ 0x0A ‖ JCS(body)`, body `{relayId,keyId,destination,digest,cid?,receivedAt,epoch,seq}`; relay rotation/revocation statements | Spec-only | `15_Platform` mod_relays |
| CRP-ENV-077 | Transport: `POST /fed/v1/inbox`, batch 1..100, body ≤ 4194304 B, each envelope ≤ 262144 B, participant envelopes ≤ 12288 B, quotas 6000 envelopes/h and 10 batches/min per peer; participant statements never via inbox | Spec-only | FED-10, mod_records V03-V08 |
| CRP-ENV-078 | Replay of identical envelopes is neutralised only by cid dedup at the receiving record layer; no freshness is provided (CR-PROTO-0007 CRP-SEC-030) | Spec-only | - |
| CRP-ENV-079 | Provenance (`receivedFromRelay`, `via`) is display-only; no canonical origin relay | Spec-only | FED-11 |

## 10. Limits

- **CRP-LIM-001** Raw input ≤ 1048576 bytes (4 × 262144); the unit is bytes on the byte path (a BOM counts) and UTF-16 code units on a text path (CRP-SER-003, KD-04). **CRP-LIM-002** `len(JCS(E))` ≤ 262144 bytes, `E` including `sig`. **CRP-LIM-003** Container depth ≤ 32 (CRP-SER-007). **CRP-LIM-004** `len(JCS(ext))` ≤ 4096. **CRP-LIM-005** `crit` 1..16 elements. **CRP-LIM-006** Signing-time bound `len(M) + 95 ≤ 262144`. **CRP-LIM-007** Fixed text sizes: `cid` 50, `sig` 86, `did:key` 56 characters. (`Status: Implemented-TS`, constants `envelope.ts:28-31`.)
- **CRP-LIM-008** Limits are explicit parameters in every implementation with these values as defaults; they MUST NOT be raised by a verifier for envelopes from untrusted peers. CTR-SCH-001 SCH-6 (JSON body ≤ 256 KiB) is the same bound for API bodies.

## 11. Known divergences

| ID | Item | TS | Resolution |
|---|---|---|---|
| KD-06 | `payload` absent | verifies | CRP-ENV-008 (report, record layer) |
| KD-07 | `createdAt` grammar | any `Date.parse`-able string | CRP-ENV-005: `portable` RFC 3339; `compat` ES5-ISO subset of TS (KD-54); OD-08 |
| KD-08 | `seq` > 2^53-1 at verification | accepted | CRP-ENV-006: `portable` rejects, `compat` accepts; OD-10 |
| KD-09 | Names | code: `signProtocolEnvelope`/`verifyProtocolEnvelope[Async]`/`cidOf`/`parseStrict`; spec: `signEnvelope`/`verifyEnvelope` | OD-14 |
| KD-10 | Key/`signerKey` mismatch at signing | not checked | CRP-ENV-024: `portable` rejects at signing, `compat` does not check |
| KD-11 | Unknown top-level members | verified (module spec edge case agrees); CTR-SCH-001 SCH-2 says only under `ext` | CRP-ENV-010; OD-09 |
| KD-12 | CTR-FED-001 FED-2..6 vs FED-7..11 | amended text appended, old text kept | FED-7..11 govern (this spec) |
| KD-13 | CTR-ID-001 ID-3 (`cid` over `JCS(payload)`) | superseded in-file by ID-9 | ID-9 / CRP-ENV-011 govern |
| KD-54 | `compat` is a subset of TS for `createdAt` | `Number.isFinite(Date.parse(s))`: V8 also accepts legacy forms (month names, `/` separators, `2026-11-04 10:00:00`, `+0200` offsets, RFC 2822, one-digit months, comma fractions, a lone `1`, some strings containing NUL) | Profile `compat` rejects all 150 such forms listed as `legacy_only` in `created-at-differential.json` and the `created-*` entries of `non_reproducible` in `envelope-differential.json` (and in `envelope-sign-differential.json`), because they are not reproducible without embedding V8's legacy date parser; `compat` is therefore **not** full TS parity. Of 4260 strings accepted by the `compat` grammar in a generated corpus, all are finite under `Date.parse` with the same instant (checked under `TZ=UTC`, 2026-12-16). OD-08 |
| KD-55 | Producer `seq` bound | `signProtocolEnvelope` signs any integer-valued double ≥ 1 (e.g. `1e300`, `9007199254740992`) | A producer MUST NOT sign `seq` > 2^53-1 in either profile (CRP-ENV-006, CRP-ENV-020); the Rust draft type is `u64` and the bound is checked. Vector `seq-2pow53` of `envelope-sign-differential.json` is `non_reproducible` for this reason (tagged KD-08 in the vector). OD-10 |
| KD-56 | Top-level `__proto__` member (vector tag TS-PROTO-01) | The TS verifier copies top-level members by assignment, so a scalar `__proto__` member is dropped: it is covered by neither `cid` nor `sig` and is not rejected (appending `,"__proto__":1` to the golden `rootSigned` still verifies; probed 2026-12-16), and an object or array value is rejected as `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE` | `__proto__` is an ordinary member (CRP-SER-006, CRP-ENV-010): appended after signing it gives `FEDERATION_CID_MISMATCH`; signed in, it verifies and is covered. Vectors `proto-top-level-*` are `non_reproducible` (the `rust` verdict applies in both profiles). Payload and `ext` members named `__proto__` are ordinary in TS too (vectors `proto-payload-signed`, `proto-ext-signed`). Owner decision: OD-34 (recommend reserving the top-level name) |

## 12. Conformance profiles

**Status: Proposed** (implemented by the Rust SDK 0.1: `Profile::Portable` and `Profile::Compat` of `classrupted-core`, selected on `VerifyOptions` and `SignOptions`; the vectors under `protocol/test-vectors/federation` carry the per-profile expectations). TypeScript has exactly one behaviour, which is `compat` apart from KD-54, KD-55 and KD-56.

- **CRP-PRF-001** *The two profiles.* The envelope layer (CR-PROTO-0002, sections 2-7 and 10 of this document) has exactly two conformance profiles. **`portable`** is the rule set exactly as written in this specification. **`compat`** is `portable` with exactly the following four deltas and no others:

| Delta | `portable` | `compat` | Rule |
|---|---|---|---|
| KD-01 | A leading UTF-8 byte-order mark is rejected (reason `bom`) | Exactly one leading BOM is stripped (it counts toward the raw limit) | CRP-SER-002 |
| KD-07 | `createdAt`: the RFC 3339 profile | `createdAt`: the ES5-ISO profile (a subset of what TS accepts, KD-54) | CRP-ENV-005 |
| KD-08 | `seq` verified in 1..2^53-1 | `seq` verified as any integer-valued number ≥ 1 | CRP-ENV-006 |
| KD-10 | Signing with a key other than the named key is refused | Not checked | CRP-ENV-024 |

Everything else is common to both profiles and is not a profile difference: the order VS01..VS12, every error code and reason, every limit, strict Ed25519, the `ext` and `crit` rules, unknown top-level members (CRP-ENV-010), the producer bound `seq` ≤ 2^53-1, and KD-06 (an envelope without `payload` verifies in both and is reported as such, CRP-ENV-008). Each of the four deltas relaxes `portable`, so an envelope accepted by a `portable` verifier is accepted by a `compat` verifier, and the converse does not hold. The request-signature layer (CR-PROTO-0008) has no profile switch and is common; its `device` and `relay` request profiles are unrelated to the profiles of this section, and the `(maxRawBytes, maxBytes, maxDepth)` triple of CR-PROTO-0002 section 1 is a *serialization* profile, which is a third, unrelated use of the word.

- **CRP-PRF-002** *Selection.* The profile is a local configuration of the party that operates the verifier or producer. It MUST NOT be chosen by data from the sender (an envelope member, a header, a peer claim). New integrations SHOULD choose `portable`. `compat` exists to agree with the legacy TS verifier byte for byte (OD-10) and SHOULD be chosen only where envelopes written by that implementation have to be read. Under `compat`, two different byte strings (with and without a leading BOM) verify to the same `cid`; a deployment on `compat` MUST therefore store and deduplicate by `cid` and never by received bytes (CR-PROTO-0007 CRP-SEC-070, CRP-SEC-077). The Rust SDK 0.1 defaults to `compat` (a parity default) and documents `portable` as the recommendation; whether the default should change is OD-10, which is open.
- **CRP-PRF-003** *Claims and vectors.* Every conformance claim for the envelope layer (CR-PROTO-0001 CRP-VER-001, classes CC-1, CC-3, CC-4) MUST name its profile, as `profile=portable` or `profile=compat`; a claim that names no profile is not a conformance claim. (The claim string itself is defined in CR-PROTO-0001; until that document carries a `profile` field, the profile is written next to the claim string.) A vector case states its expectation as follows. Under `compat`: the `expect` field (the TS verdict); for `createdAt` cases of `created-at-differential.json` the `compat` field. Under `portable`: the `portable` field where present, otherwise `expect`; for `createdAt` cases the `portable` field. For entries of `non_reproducible` the field `rust` is the expectation in **both** profiles (`divergence` and `rust_basis` say why the TS verdict is not reproduced: KD-54, KD-55, KD-56). Cases marked `uri_failclosed` and `type_violation` belong to CR-PROTO-0008 (CRP-SIG-070, CRP-SIG-053). An implementation claims a profile by reproducing every vector under that profile's expectation.

