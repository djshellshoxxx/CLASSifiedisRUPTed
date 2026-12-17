# protocol/schemas

Machine-readable companions of the CR-PROTO specifications (`protocol/specifications/`). Spec set `0.1.0-draft`. When prose and a file here disagree, the disagreement is a defect: file it as a KD entry; do not "fix" silently (CR-PROTO-0001 precedence rules).

| File | Content | Status |
|---|---|---|
| `envelope.schema.json` | JSON Schema 2020-12 for the canonical signed envelope, wire version 1 (CR-PROTO-0003). Each property has a `$comment` citing its `CRP-*` rule. `examples` are the three golden federation envelopes. | Schema: Proposed. Rules: Implemented-TS |
| `did-key.schema.json` | JSON Schema 2020-12 for the Ed25519 `did:key` identifier string (`did:key:z6Mk…`, 56 chars) plus reusable decoded key definitions (CR-PROTO-0003 §3, `CRP-DID-001..006`). `examples` are the three golden synthetic DIDs. | Schema: Proposed. Structural rules: Implemented-TS; strict curve decode (`CRP-DID-006`): Proposed |
| `request-signature.schema.json` | JSON Schema 2020-12 for RFC 9421 / RFC 9530 HTTP request signature inputs, emitted headers, parsed `Signature-Input` parameters, and verification outcomes (CR-PROTO-0008, `CRP-SIG-040..075`). `examples` derive from the golden `classrupDeviceRequest` fixture (no seeds). | Schema: Proposed. Rules: Implemented-TS (library) / Rust SDK |
| `error-response.schema.json` | JSON Schema 2020-12 for RFC 9457 (`application/problem+json`) structured error responses referencing the codes, `extFieldCodes`, `codecReasons`, and `requestReasons` of `error-codes.json` (`CTR-ERR-001`, `CRP-SEC-071`, `CRP-VER-028`). | Schema: Proposed. Catalogue codes: Implemented-TS / Spec-only / Proposed |
| `error-codes.json` | The single error catalogue: codes, HTTP status, retryability, category, source reference, implementation status, plus the codec and request-signature reason slugs and the `ext` field codes. | Implemented-TS entries copied from source; Spec-only entries copied from module specs |
| `third-party-inventory.json` | Machine-readable third-party code, dataset, and meta-schema inventory (`IP-BOUNDARY.md` `CRP-IP-010`): all 81 third-party Rust crates pinned in `sdk/rust/Cargo.lock`, Unicode 17.0.0 / 18.0.0 datasets, and the JSON Schema Draft 2020-12 meta-schema reference (all `proprietary: false`). | Inventory recorded; licence-compatibility sign-off blocked on OD-01 |
| `match-edge.schema.json` | JSON Schema 2020-12 for one Mutiny match edge (CR-PROTO-0004 section 2.1). Closed object: that strictness is Proposed (the TS engine accepts unknown members, KD-30). | Schema Proposed, behaviour Implemented-TS |
| `cycle-discovery-input.schema.json` | `{edges, options}` of `discover_cycles` (CR-PROTO-0004 sections 2.1, 2.2); refers to `match-edge` by `$id`. | Schema Proposed, behaviour Implemented-TS |
| `cycle-discovery-output.schema.json` | `{suggestions, inputHash, stats}` result (CR-PROTO-0004 section 2.3). | Schema Proposed, behaviour Implemented-TS |
| `local-match-input.schema.json` | `{criteria, candidates, options}` of `match_local_candidates` (CR-PROTO-0005 sections 2.2 to 2.5). | Schema Proposed, behaviour Implemented-TS |
| `local-match-output.schema.json` | Result encoding of the local matcher vectors: sorted suggestions or one of four codes (CR-PROTO-0005 section 2.6). | Schema Proposed, behaviour Implemented-TS |

## error-codes.json structure

Top-level metadata: `catalogVersion`, `problem` (RFC 9457 style `type` template `urn:classrup:error:<CODE>`, `application/problem+json`), `statusValues`, `categories`.

Sections (each an array):

| Section | Entry fields | Meaning |
|---|---|---|
| `common` | `code`, `httpStatus`, `category`, `retryable`, `status`, `specRef`, `description` | Kernel common codes (`kernel/src/errors/codes.ts`, CTR-ERR-001) |
| `federation-signatures` | same | Signature layer codes of CR-PROTO-0003 and CR-PROTO-0008 |
| `security-envelope` | same | Security-envelope codes (CR-PROTO-0003 Annex B) |
| `federation-spec-only`, `security-spec-only` | same, `status` = `Spec-only` | Copied from module specs; not implemented anywhere. HTTP status and retryability are the module-spec values |
| `extFieldCodes` | `code`, `path`, `rule`, `httpStatus`, `parentCode`, `status`, `description` | `fields[].code` values under `VALIDATION_FAILED` for `ext` (CRP-ENV-036) |
| `codecReasons` | `slug`, `rule`, `status`, `wireCode`, `description` | Diagnostic `params.reason` slugs for codec failures (CRP-SER-051); never change the wire code |
| `requestReasons` | `slug`, `step`, `outcome`, `rule`, `wireCode`, `httpStatus`, `status`, `description` | `params.reason` of `FEDERATION_REQUEST_SIGNATURE_INVALID` (CR-PROTO-0008, steps RS01..RS12) |
| `matching` | `code`, `httpStatus`, `category`, `retryable`, `status`, `stage`, `specRef`, `description`; engine/admission/proposal entries add `tsKind`, `tsMessage`, `parentCode`; some add `relatedSpecCode`, `relatedEngineCode`, `httpStatusSource`, `rustCommonCode` | 32 entries for CR-PROTO-0004/0005: `stage` `engine` (16 `MUTINY_*` messages of the cycle engine plus the Proposed `MUTINY_INTERNAL`), `admission` (`MUTINY_MATCHING_NOT_ENABLED`), `proposal` (8 literal messages of the alpha exchange machine) and `command` (6 Spec-only codes of the module specs). Only the literal strings of the TS source have status `Implemented-TS`; every other engine code is Proposed (OD-18). BlindMatch defines no code of its own: it uses the four common codes `VALIDATION_FAILED`, `PAYLOAD_TOO_LARGE`, `CONFLICT_REVISION` and `PRECONDITION_FAILED` (CRP-LOC-070). Verified by `protocol/conformance/reference-python/verify_error_catalog.py` |

Rules: a code is stable forever and never reused (CRP-VER-028, CTR-ERR-001 ERR-1). Adding a code or slug is a compatible change; changing `httpStatus` or `retryable` of a published code is breaking. `codecReasons` slugs are Proposed names (the TS parser collapses all of them into `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE`). Ownership and drift control against the TypeScript and Rust catalogues is OD-14 (open).

## What the schemas cannot express

Checked only by a verifier or decoder:
- **Envelope (`envelope.schema.json`, CRP-ENV-040 VS01..VS12):** duplicate member names and the rest of the strict-JSON grammar (CRP-SER-*); raw 1,048,576 B, canonical 262,144 B and depth 32 limits; `len(JCS(ext)) <= 4096`; did:key canonical re-encoding and curve/non-small-order/torsion-free validity (CRP-DID-002/003/006); recomputation of `cid`; the Ed25519 signature and its reject list; existence of every `ext.crit` element in `ext` and the reader's understood set. The base64url patterns do encode the canonical tail-bit rule (the final character of a 43-character `cid` body is one of `AEIMQUYcgkosw048`; of an 86-character `sig`, one of `AQgw`).
- **DID (`did-key.schema.json`, CRP-DID-001..006):** base58btc decoding to 34 bytes starting `0xED 0x01`, canonical re-encoding round-trip equality, and (under `portable` / opt-in strict decode, CRP-DID-006) canonical Edwards encoding, curve membership, rejection of the 8 small-order points, and torsion-free prime-order check.
- **Request signatures (`request-signature.schema.json`, CR-PROTO-0008):** case-insensitive duplicate header ambiguity, ECMAScript `trim`, normal-form `@target-uri` grammar (CRP-SIG-070), RFC 9530 constant-time `Content-Digest` matching, RFC 8941 `Signature-Input` parsing and UTF-16 length cap, `±300 s` clock window and `expires` bounds, key resolution, strict Ed25519 verification of the rebuilt signature base, and atomic `(keyid, nonce)` replay checking.
- **Error responses (`error-response.schema.json`):** exact equality of `type` with `"urn:classrup:error:" + code`, exact per-code `httpStatus` and `retryable` parity with `error-codes.json`, and absence of leaked secrets/payload/sig (CRP-SEC-071).

Differences between `envelope.schema.json` and the TypeScript verifier are KD-06 (absent `payload` verifies), KD-07 (`createdAt` accepted if `Date.parse` succeeds), KD-08 (`seq` above 2^53-1 accepted), and KD-63 (structural-only `did:key` decoding under `compat`). The schemas follow the specification, not those leniencies.

## Validate

```sh
for f in protocol/schemas/*.json; do python3 -m json.tool "$f" > /dev/null; done
python3 - <<'EOF'
import glob, json
from jsonschema import Draft202012Validator   # tested with jsonschema 4.26.0
for path in sorted(glob.glob('protocol/schemas/*.schema.json')):
    s = json.load(open(path))
    Draft202012Validator.check_schema(s)
    print('schema ok', path)
EOF
```

Schema validity is necessary, not sufficient: a verifier MUST still run the full pipeline of CR-PROTO-0003 section 7 (or CR-PROTO-0008 section 5 for request signatures). A validating document is not "verified"; a non-validating one MUST NOT be accepted by a conforming verifier except for the documented KD differences above.

## Validate the matching schemas and the catalogue

```sh
python3 protocol/conformance/reference-python/validate_schemas.py      # 5 matching schemas vs the committed vectors, plus negative documents
python3 protocol/conformance/reference-python/verify_error_catalog.py # `matching` section vs TS literals, module specs, vectors, Rust table
python3 protocol/state-machines/check_state_machine.py                # state machines vs this catalogue
```

The matching schemas cannot express Unicode normalization, `Cc`/`Cf` exclusion, UTF-16 unit lengths, real-calendar validity, cross-member bindings, uniqueness, ordering or limits that depend on other values (each is named in the schema's `$comment`). Where the `$id`-based `$ref` of `cycle-discovery-*` is resolved, register all five schemas by `$id` (see `validate_schemas.py`).

## Maintenance

- Add schemas for other wire objects (security envelope, payload types) only when the corresponding specification section is Implemented or accepted; each new schema cites `CRP-*` rule ids in `$comment`.
- Keep `examples` equal to the golden fixtures under `tests/fixtures/federation/` and `protocol/test-vectors/federation/`; never invent signing keys or real data (synthetic fixtures only).
- Do not copy secrets or seeds into schemas; the golden seeds are public test constants (CRP-SEC-052) and are not stored here.
- Regenerate or drift-check `third-party-inventory.json` whenever `sdk/rust/Cargo.lock`, Unicode tables, or meta-schema references change (`CRP-IP-010`).
