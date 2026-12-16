# CR-PROTO-0002 — Canonical serialization (strict JSON, RFC 8785 JCS, base64url)

Spec set: ClassRupted Protocol (CR-PROTO) `0.1.0-draft`. Document status: **Draft, normative** for the sections marked Implemented-TS.

## 0. Conventions

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD", "SHOULD NOT", "RECOMMENDED", "NOT RECOMMENDED", "MAY", and "OPTIONAL" in this document are to be interpreted as described in BCP 14 [RFC 2119] [RFC 8174] when, and only when, they appear in all capitals, as shown here.

Every normative rule has a stable ID `CRP-SER-NNN`. Section status values: **Implemented-TS** (behaviour verified in the TypeScript reference), **Spec-only** (no code), **Proposed** (this document's recommendation; differs from or extends TS). TS source citations are `file:line` under `packages/`; TS is the oracle for existing behaviour, and every deviation is listed in section 9.

Verification evidence (2026-12-16, not a substitute for the repo test suite): an independent Python implementation written from this text agreed with the TS oracle on 3592 generated codec cases (accept/reject and canonical bytes identical, including 1500 random binary64 values) and on 2906 envelope cases.

## 1. Scope and parameters

**Status: Implemented-TS** (`security/src/cryptography/primitives.ts:223-439` parse, `:138-215` JCS, `:35-69` base64).

A *serialization profile* is a triple `(maxRawBytes, maxBytes, maxDepth)`. The strict parser and the JCS serializer take these as explicit parameters; there is no ambient default in this specification. The signed-envelope profile is `(1048576, 262144, 32)` (CRP-LIM-001..003 in CR-PROTO-0003). Informative: the TS parser defaults are `maxDepth=32`, `maxRawBytes = max(2*maxBytes, maxBytes+4096)` when only `maxBytes` is given, else 16 MiB (`primitives.ts:225-237`).

Terminology. *Wire text*: the bytes received. *Value tree*: the parsed JSON value. *Canonical bytes*: `JCS(value tree)` encoded as UTF-8.

## 2. Input encoding

- **CRP-SER-001** Input MUST be a byte string and MUST be valid UTF-8 per RFC 3629. Overlong forms, encoded surrogates (ED A0..BF xx), code points above U+10FFFF and truncated sequences MUST be rejected. (TS: fatal `TextDecoder`, `envelope.ts:219`.)
- **CRP-SER-002** Input MUST NOT begin with a byte-order mark (EF BB BF); a parser MUST reject it (U+FEFF is not JSON whitespace). **Status: Proposed.** TS accepts a BOM on the byte path (silently stripped by `TextDecoder`, verified) and rejects it on the string path: KD-01.
- **CRP-SER-003** The raw length in bytes MUST be checked against `maxRawBytes` before UTF-8 decoding or parsing; excess MUST be rejected. (TS: `envelope.ts:215`, `primitives.ts:237`.)

## 3. Strict JSON grammar

**Status: Implemented-TS.** The accepted language is the RFC 8259 grammar restricted as follows (ABNF, RFC 5234):

```abnf
text     = ws value ws
ws       = *( %x20 / %x09 / %x0A / %x0D )
value    = object / array / string / number / %s"true" / %s"false" / %s"null"
object   = "{" ws [ member *( ws "," ws member ) ] ws "}"
member   = string ws ":" ws value
array    = "[" ws [ value *( ws "," ws value ) ] ws "]"
number   = [ "-" ] int [ "." 1*DIGIT ] [ ( "e" / "E" ) [ "+" / "-" ] 1*DIGIT ]
int      = "0" / ( %x31-39 *DIGIT )
string   = %x22 *( unescaped / escaped ) %x22
unescaped = %x20-21 / %x23-5B / %x5D-10FFFF      ; no C0 controls; surrogates cannot occur in UTF-8
escaped  = %x5C ( %x22 / %x5C / %x2F / %s"b" / %s"f" / %s"n" / %s"r" / %s"t" / ( %s"u" 4HEXDIG ) )
```

- **CRP-SER-004** The input MUST match `text` exactly. In particular MUST be rejected: empty input, comments, trailing commas, single quotes, `NaN`/`Infinity`, a leading `+`, leading zeros (`01`), `.5`, `1.`, hexadecimal numbers, upper-case literals, any whitespace other than the four characters above (NBSP, VT, FF, U+2028 are not whitespace), unescaped U+0000..U+001F in strings, and any content after the top-level value. The top-level value MAY be any JSON value (an envelope additionally requires an object, CR-PROTO-0003). HEXDIG accepts both cases. U+007F, U+2028, U+2029 and Unicode noncharacters (U+FFFE, U+FFFF) are ordinary string characters.
- **CRP-SER-005** `\uXXXX` escapes: a high surrogate escape (D800..DBFF) MUST be immediately followed by a `\u` escape of a low surrogate (DC00..DFFF) and the pair denotes one supplementary code point; a lone high or lone low surrogate escape MUST be rejected. `\u0000` is accepted and denotes U+0000. This applies to member names as well as values.
- **CRP-SER-006** Duplicate member names MUST be rejected at any depth. Names are compared after unescaping, as sequences of code points (so `"a"` and `"a"` collide); `__proto__` is an ordinary name and a duplicate `__proto__` is rejected like any other. The empty name is permitted. Member order in the wire text is not significant and is not preserved.
- **CRP-SER-007** *Depth.* Depth counts nested arrays and objects; the top-level container has depth 1; scalars add no depth. A container whose depth exceeds `maxDepth` MUST be rejected. With `maxDepth=32`, 32 nested arrays are accepted and 33 are rejected (verified). Implementations MUST bound recursion by `maxDepth` (or parse iteratively) so that hostile input cannot exhaust the stack.
- **CRP-SER-008** *Numbers.* A number token denotes the IEEE 754 binary64 value nearest to its decimal value (round-half-to-even; the behaviour of ECMAScript `Number(token)` and of a correctly rounded `f64` parser). If the result is ±infinity the input MUST be rejected. Underflow to zero or a subnormal is accepted (`1e-400` parses as `0`). Negative zero is accepted and canonicalizes to `0` (CRP-SER-022). The token form is not preserved: `1`, `1.0`, `1e0` and `10e-1` denote the same value and canonicalize identically. Integers with magnitude above 2^53 are rounded to the nearest binary64 without error (`9007199254740993` parses as `9007199254740992`); see CRP-SER-009.
- **CRP-SER-009** Producers of payloads SHOULD carry integers outside ±(2^53−1) (e.g. money in minor units) as decimal strings, as the golden fixtures do (`"amountMinor":"4500"`). **Status: Proposed** (guidance; TS does not enforce). Whether a verifier should reject numbers it cannot represent exactly is OD-07.
- **CRP-SER-010** *Float rejection option.* A parser MAY be configured with `rejectFloats`. When set, a number token with a fraction part, or whose value is not an integer, MUST be rejected (`1e2` is accepted, `1.0` and `1.5` are rejected). It is off in the envelope profile and on for security-envelope payload hashing (`primitives.ts:369`; CR-PROTO-0003 Annex B).
- **CRP-SER-011** *Canonical size.* After a successful parse the parser MUST compute `len(JCS(value tree))` in bytes and reject if it exceeds `maxBytes`. An implementation MAY skip the computation when `6 * (input length in UTF-16 code units) <= maxBytes` because canonical output cannot exceed that bound (TS does so, `primitives.ts:435`); the observable result is identical.
- **CRP-SER-012** The parser MUST be all-or-nothing: no partial value, no repair, no normalization of the wire text, no recovery after the first error (fail closed).
- **CRP-SER-013** A verifier MUST derive cid and signed bytes only from `JCS(value tree)`, never from received bytes, and MUST NOT require the wire text to be canonical (pretty-printed, re-ordered and `1.0`-style input verifies if the value tree is correct; verified).
- **CRP-SER-014** Limits (raw size, depth, canonical size) MUST be enforced before any hash or signature operation (TS test T05 spies that no SHA-256/Ed25519 call precedes rejection).

## 4. Canonical serialization (RFC 8785 JCS)

**Status: Implemented-TS** (npm `canonicalize@5.1.0` behind `jcs()`, `primitives.ts:192-206`). The following restates RFC 8785 §3 so that no other document is needed.

- **CRP-SER-020** Output has no whitespace outside strings. Literals are `null`, `true`, `false`. Arrays keep element order. Objects: `{` members `}` with members `name:value` separated by `,`, in the order of CRP-SER-023.
- **CRP-SER-021** *Strings.* Output `"`, then each code point of the (unescaped) string, then `"`. Escape `"` as `\"` and `\` as `\\`; U+0008 `\b`, U+0009 `\t`, U+000A `\n`, U+000C `\f`, U+000D `\r`; every other U+0000..U+001F as `\u` + four **lower-case** hex digits (e.g. `\u0001`, `\u001f`). Nothing else is escaped: `/`, U+007F, U+2028, U+2029, U+FFFF and all supplementary characters are emitted literally (as UTF-8 in the output bytes).
- **CRP-SER-022** *Numbers* (ECMA-262 `Number::toString(10)`, RFC 8785 §3.2.2.3). `0` and `-0` give `0`. For a negative value emit `-` followed by the result for its magnitude. For a positive finite value let `s`, `k`, `n` be integers with `k >= 1`, `10^(k-1) <= s < 10^k`, `s * 10^(n-k)` equal to the value, and `k` as small as possible (if several `s` qualify choose the one closest to the value, ties to even): the shortest round-trip decimal digits `d1..dk`. Then: (a) if `k <= n <= 21`: the digits followed by `n-k` zeros; (b) else if `0 < n <= 21`: the first `n` digits, `.`, the remaining `k-n` digits; (c) else if `-6 < n <= 0`: `0.`, then `-n` zeros, then the digits; (d) else with `e = n-1`: if `k = 1` the digit, else `d1 . d2..dk`; followed by `e`, then `+` if `e >= 0` else `-`, then `|e|` in decimal. Examples: `1e21`→`1e+21`; `1e20`→`100000000000000000000`; `1e-7`→`1e-7`; `0.000001`→`0.000001`; `1.5`→`1.5`; `4.5`→`4.5`; `5e-324`→`5e-324`; `1.7976931348623157e308`→`1.7976931348623157e+308`.
- **CRP-SER-023** *Member order.* Members are sorted ascending by their **unescaped** names compared as sequences of UTF-16 code units (not UTF-8 bytes, not code points). Consequence: U+1F600 (units D83D DE00) sorts before U+FB33 and before U+FFFF, although its code point is larger. Names are unique (CRP-SER-006).
- **CRP-SER-024** The output is encoded as UTF-8 with no BOM and no trailing newline.
- **CRP-SER-025** A serializer MUST reject: non-finite numbers, strings with lone surrogates (not representable in Rust `str`), depth above `maxDepth`, output above `maxBytes`. TS additionally rejects `undefined` members, cycles, non-plain objects, accessors, symbols and `toJSON` (`primitives.ts:138-190`); those inputs do not exist in a Rust value model.
- **CRP-SER-026** `JCS` is idempotent on its own output: `JCS(parse(JCS(x))) == JCS(x)` for every accepted `x` (property-testable invariant).

Worked example (verified in TS and in the independent Python implementation). Input text (`\u` sequences are literal in the wire text):

```
{"b":[1e0,-0,1.50,100e-2,1E21,1e-7,0.000001,123456789012345680000,9007199254740993],"a":"é\u007f/😀\u0001 ","":null,"😀":1,"דּ":2}
```

Canonical bytes (hex): `7b22223a6e756c6c2c2261223a22c3a97f2ff09f98805c7530303031e280a8222c2262223a5b312c302c312e352c312c31652b32312c31652d372c302e3030303030312c3132333435363738393031323334353638303030302c393030373139393235343734303939325d2c22f09f9880223a312c22efacb3223a327d`; `base64url(SHA-256)` = `rnk8kKSyklSFWeHKGQZ8RrxoFN8wU6z9bwvl7HXkBS8`. Note `-0`→`0`, `9007199254740993`→`9007199254740992`, `\u0001` kept escaped, U+007F/U+2028 literal, key order `""`, `a`, `b`, U+1F600, U+FB33.

## 5. Base64url (unpadded, canonical-only)

**Status: Implemented-TS** (`primitives.ts:54-69`).

- **CRP-SER-030** The alphabet is `A-Z a-z 0-9 - _` (RFC 4648 §5). Padding `=`, whitespace, `+` and `/` MUST NOT appear. Encoders MUST NOT pad.
- **CRP-SER-031** *Canonical decoding.* A decoder MUST reject any string that is not the exact encoding of the bytes it decodes to: length ≡ 1 (mod 4) is invalid, and the unused trailing bits of the last character MUST be zero. Equivalent test: decode, re-encode, compare for equality. (A 43-character string for 32 bytes therefore has a last character in `AEIMQUYcgkosw048`; an 86-character string for 64 bytes ends in `AQgw`.)
- **CRP-SER-032** A decoder for a field of known size `n` bytes MUST check `len(string) <= ceil(4n/3)` before allocating, and the decoded length MUST equal `n` where the field is fixed-size (signature 64, digest 32, public key 32).
- **CRP-SER-033** Standard padded base64 (RFC 4648 §4, strict, canonical by the same round-trip rule) is used **only** inside RFC 9421 `Signature` and RFC 9530 `Content-Digest` header values (CR-PROTO-0008). Everywhere else, including every field of the signed envelope, base64url is used.

## 6. Digest text forms

**Status: Implemented-TS.**

- **CRP-SER-040** A SHA-256 digest is rendered as the 7-character prefix `sha256-` followed by the 43-character canonical base64url of the 32 digest bytes (50 characters total). This is the form of the canonical `cid` and of the security-envelope `payloadHash`. Lower-case hex digests (`sha256-` + 64 hex) exist only in the legacy alpha format and in some app records (CR-PROTO-0003 Annex A); they MUST NOT be accepted where the base64url form is required.

## 7. Error behaviour

- **CRP-SER-050** At the signed-envelope layer every violation of sections 2-4 maps to the single code `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE` (HTTP 422, not retryable); the TS parser throws generic errors and the envelope layer collapses them (`envelope.ts:229-236`). The only `params` TS ever attaches is `reason: "unparsed_object"` (CR-PROTO-0003 VS01).
- **CRP-SER-051** Implementations SHOULD expose a diagnostic *reason* for codec failures; the catalogue `protocol/schemas/error-codes.json` section `codecReasons` fixes the slugs: `raw_too_large`, `invalid_utf8`, `bom`, `unexpected_eof`, `unexpected_token`, `unterminated_string`, `control_char`, `invalid_escape`, `lone_surrogate`, `number_grammar`, `number_non_finite`, `duplicate_key`, `depth_exceeded`, `trailing_content`, `canonical_too_large`, `not_an_object`, `invalid_base64url`. **Status: Proposed** (names are new; mapping to the wire code is Implemented-TS). Reasons MUST NOT contain input bytes or secrets and MUST NOT change the wire error code.
- **CRP-SER-052** Failures are deterministic; callers MUST NOT retry the same input.

## 8. Conformance vectors

**Status: informative.**

Vectors for this document: `tests/fixtures/federation/rfc8785.json` (2 structure vectors incl. UTF-16 key order, 24 `numberSamples` given as IEEE 754 hex → expected text), the worked example above, and generated rejection vectors under `protocol/test-vectors/` (owned by other workers). A codec implementation claims conformance when it reproduces all accepted-case canonical bytes and rejects all rejection cases (`covers: CRP-SER-NNN`). Required rejection coverage: duplicate key via escape, lone surrogates, depth 33, raw 1048577 bytes, canonical 262145 bytes, `1e400`, `01`, `1.`, `+1`, `.5`, trailing token, U+0009 inside string, NBSP whitespace, invalid UTF-8, BOM.

## 9. Known divergences and notes

**Status: informative.**

| ID | Item | TS behaviour | This spec | Resolution |
|---|---|---|---|---|
| KD-01 | BOM on byte input | Accepted and stripped (`TextDecoder` default); rejected on string input | CRP-SER-002 rejects | OD-10 |
| KD-02 | Large integers | Accepted, silently rounded to binary64 | Same (CRP-SER-008); guidance CRP-SER-009 | OD-07 |
| KD-03 | Alternative canonicalizers | `kernel/src/hash/canonical.ts:2-40` (`canonicalJson`: omits `undefined` members, `null` in arrays, honours `toJSON`, no surrogate/depth checks) and alpha `strictCanonicalJson` (`federation/src/envelope.ts:42-87`, string-length size budget, depth from 0, 50000 nodes) agree with JCS on JSON-domain inputs but not on edge cases | Only JCS is canonical for protocol bytes | OD-05 |
| KD-04 | Raw limit unit | Byte input: bytes; string input: UTF-16 units (`primitives.ts:237`) | Bytes (CRP-SER-003) | none |
| KD-05 | `1e-400` underflow | Accepted as `0` | Same (CRP-SER-008) | none |
