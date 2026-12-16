# protocol/schemas

Machine-readable companions of the CR-PROTO specifications (`protocol/specifications/`). Spec set `0.1.0-draft`. When prose and a file here disagree, the disagreement is a defect: file it as a KD entry; do not "fix" silently (CR-PROTO-0001 precedence rules).

| File | Content | Status |
|---|---|---|
| `envelope.schema.json` | JSON Schema 2020-12 for the canonical signed envelope, wire version 1 (CR-PROTO-0003). Each property has a `$comment` citing its `CRP-*` rule. `examples` are the three golden federation envelopes. | Schema: Proposed. Rules: Implemented-TS |
| `error-codes.json` | The single error catalogue: codes, HTTP status, retryability, category, source reference, implementation status, plus the codec and request-signature reason slugs and the `ext` field codes. | Implemented-TS entries copied from source; Spec-only entries copied from module specs |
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

## What the envelope schema cannot express

Checked only by a verifier (CRP-ENV-040 VS01..VS12): duplicate member names and the rest of the strict-JSON grammar (CRP-SER-*); raw 1,048,576 B, canonical 262,144 B and depth 32 limits; `len(JCS(ext)) <= 4096`; did:key canonical re-encoding and curve validity; recomputation of `cid`; the Ed25519 signature and its reject list; existence of every `ext.crit` element in `ext` and the reader's understood set. The base64url patterns do encode the canonical tail-bit rule (the final character of a 43-character `cid` body is one of `AEIMQUYcgkosw048`; of an 86-character `sig`, one of `AQgw`).

Differences between this schema and the TypeScript verifier are KD-06 (absent `payload` verifies), KD-07 (`createdAt` accepted if `Date.parse` succeeds) and KD-08 (`seq` above 2^53-1 accepted). The schema follows the specification, not those leniencies.

## Validate

```sh
python3 -m json.tool protocol/schemas/envelope.schema.json > /dev/null
python3 -m json.tool protocol/schemas/error-codes.json > /dev/null
python3 - <<'EOF'
import json
from jsonschema import Draft202012Validator   # tested with jsonschema 4.26.0
s = json.load(open('protocol/schemas/envelope.schema.json'))
Draft202012Validator.check_schema(s)
v = Draft202012Validator(s)
g = json.load(open('tests/fixtures/federation/envelope-golden.json'))['federationEnvelopes']
for name, env in g.items():
    v.validate(env)
    print('valid', name)
EOF
```

Schema validity is necessary, not sufficient: a verifier MUST still run the full pipeline of CR-PROTO-0003 section 7. A validating document is not "verified"; a non-validating one MUST NOT be accepted by a conforming verifier except for the three KD differences above.

## Validate the matching schemas and the catalogue

```sh
python3 protocol/conformance/reference-python/validate_schemas.py      # 5 schemas vs the committed vectors, plus negative documents
python3 protocol/conformance/reference-python/verify_error_catalog.py # `matching` section vs TS literals, module specs, vectors, Rust table
python3 protocol/state-machines/check_state_machine.py                # state machines vs this catalogue
```

The matching schemas cannot express Unicode normalization, `Cc`/`Cf` exclusion, UTF-16 unit lengths, real-calendar validity, cross-member bindings, uniqueness, ordering or limits that depend on other values (each is named in the schema's `$comment`). Where the `$id`-based `$ref` of `cycle-discovery-*` is resolved, register all five schemas by `$id` (see `validate_schemas.py`).

## Maintenance

- Add schemas for other wire objects (security envelope, request-signature parameters, payload types) only when the corresponding specification section is Implemented or accepted; each new schema cites `CRP-*` rule ids in `$comment`.
- Keep `examples` equal to the golden fixtures under `tests/fixtures/federation/` and `protocol/test-vectors/federation/`; never invent signing keys or real data (synthetic fixtures only).
- Do not copy secrets or seeds into schemas; the golden seeds are public test constants (CRP-SEC-052) and are not stored here.
