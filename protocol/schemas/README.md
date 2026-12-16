# protocol/schemas

Machine-readable companions of the CR-PROTO specifications (`protocol/specifications/`). Spec set `0.1.0-draft`. When prose and a file here disagree, the disagreement is a defect: file it as a KD entry; do not "fix" silently (CR-PROTO-0001 precedence rules).

| File | Content | Status |
|---|---|---|
| `envelope.schema.json` | JSON Schema 2020-12 for the canonical signed envelope, wire version 1 (CR-PROTO-0003). Each property has a `$comment` citing its `CRP-*` rule. `examples` are the three golden federation envelopes. | Schema: Proposed. Rules: Implemented-TS |
| `error-codes.json` | The single error catalogue: codes, HTTP status, retryability, category, source reference, implementation status, plus the codec and request-signature reason slugs and the `ext` field codes. | Implemented-TS entries copied from source; Spec-only entries copied from module specs |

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
| `matching` | none | Intentionally empty. Matching specifications (CR-PROTO-0004/0005) are a later phase |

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

## Maintenance

- Add schemas for other wire objects (security envelope, request-signature parameters, payload types) only when the corresponding specification section is Implemented or accepted; each new schema cites `CRP-*` rule ids in `$comment`.
- Keep `examples` equal to the golden fixtures under `tests/fixtures/federation/` and `protocol/test-vectors/federation/`; never invent signing keys or real data (synthetic fixtures only).
- Do not copy secrets or seeds into schemas; the golden seeds are public test constants (CRP-SEC-052) and are not stored here.
