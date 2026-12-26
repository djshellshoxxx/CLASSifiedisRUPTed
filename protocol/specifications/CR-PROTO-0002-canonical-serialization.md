# CR-PROTO-0002 — Canonical serialization (strict JSON, RFC 8785 JCS, base64url)

Spec set: ClassRupted Protocol (CR-PROTO) `0.1.0-draft`. Document status: **Draft, normative** for the sections marked Implemented-TS.

## 0. Conventions

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD", "SHOULD NOT", "RECOMMENDED", "NOT RECOMMENDED", "MAY", and "OPTIONAL" in this document are to be interpreted as described in BCP 14 [RFC 2119] [RFC 8174] when, and only when, they appear in all capitals, as shown here.

Every normative rule has a stable ID `CRP-SER-NNN`. Section status values: **Implemented-TS** (behaviour verified in the TypeScript reference), **Spec-only** (no code), **Proposed** (this document's recommendation; differs from or extends TS; where the Rust SDK 0.1 implements it the rule says so). **Proposed, not implemented** marks a recommendation that neither TS nor the Rust SDK 0.1 implements: it cannot be part of a conformance claim until an implementation exists (CR-PROTO-0001 CRP-VER-001). TS source citations are `file:line` under `packages/`; TS is the oracle for existing behaviour, and every deviation is listed in section 9.

The conformance profiles `portable` and `compat` (CR-PROTO-0003 CRP-PRF-001) name two rule sets for the envelope layer. This document differs between them only in CRP-SER-002 (byte-order mark, KD-01); every other rule of this document applies to both. Every conformance claim in this document names the profile it is about.

Verification evidence (2026-12-16, not a substitute for the repo test suite): an independent Python implementation written from an earlier revision of this text agreed with the TS oracle on 3592 generated codec cases (accept/reject and canonical bytes identical, including 1500 random binary64 values) and on 2906 envelope cases. A second, blind Python implementation written from the specification text only (`protocol/conformance/blind/envelope`, run with `python3 -B run_vectors.py`) reproduced all 24130 vectors of `protocol/test-vectors` (both profiles) but only after consulting the vectors for 15 gaps in the previous revision (`protocol/conformance/blind/envelope/SPEC-GAPS.md`, SG-01..SG-16 without the withdrawn SG-13); this revision closes or marks each of them (this document: CRP-SER-003, 010, 015, 016, 017 and the worked example in section 4; CR-PROTO-0003: CRP-PRF-001..003, CRP-ENV-005, 006, 008, 020, 024..027, 036, 044; CR-PROTO-0008: CRP-SIG-043, 044, 046, 049, 053, 054, 060, 062, 065, 070..075; CR-PROTO-0007: CRP-SEC-070, 077).

## 1. Scope and parameters

**Status: Implemented-TS** (`security/src/cryptography/primitives.ts:223-439` parse, `:138-215` JCS, `:35-69` base64).

A *serialization profile* is a triple `(maxRawBytes, maxBytes, maxDepth)`. The strict parser and the JCS serializer take these as explicit parameters; there is no ambient default for the signed envelope. The signed-envelope profile is `(1048576, 262144, 32)` (CRP-LIM-001..003 in CR-PROTO-0003). A serialization profile is not a conformance profile: `portable` and `compat` (CR-PROTO-0003 CRP-PRF-001) are rule sets, not limit triples. Defaults for a parser that is not given every parameter are normative: CRP-SER-015; invalid parameters: CRP-SER-016.

Terminology. *Wire text*: the bytes received. *Value tree*: the parsed JSON value. *Canonical bytes*: `JCS(value tree)` encoded as UTF-8.

## 2. Input encoding

- **CRP-SER-001** Input MUST be a byte string and MUST be valid UTF-8 per RFC 3629. Overlong forms, encoded surrogates (ED A0..BF xx), code points above U+10FFFF and truncated sequences MUST be rejected. (TS: fatal `TextDecoder`, `envelope.ts:219`.)
- **CRP-SER-002** Input MUST NOT begin with a byte-order mark (EF BB BF); a parser MUST reject it (U+FEFF is not JSON whitespace; reason `bom`). **Status: Proposed** (implemented by the Rust SDK under profile `portable`). **Profile `compat`** (CR-PROTO-0003 CRP-PRF-001) is the documented exception: on the byte path a verifier strips exactly one leading EF BB BF and parses the rest (a second one is an unexpected token), as TS does (`TextDecoder`, verified); the BOM counts toward the raw limit (CRP-SER-003). On a text path (input already decoded to a string) a leading U+FEFF is an unexpected token in both profiles, in TS as well. Two different byte strings (with and without the BOM) then verify to the same `cid`; see CR-PROTO-0007 CRP-SEC-070 and CRP-SEC-077. KD-01.
- **CRP-SER-003** *Raw size.* The raw length MUST be checked against `maxRawBytes` before UTF-8 decoding and before any scan of the input; excess MUST be rejected, so an oversize input is reported as too large even when it is also not UTF-8. The unit depends on the entry point. On the **byte path** (the input is the received byte string; the only form a verifier of wire data may use) the length is the number of **bytes** and a byte-order mark counts. On a **text path** (the input is an already decoded string, e.g. a host-language string) the length is the number of **UTF-16 code units** (ECMAScript `string.length`, TS parity, KD-04); text with many multi-byte characters can therefore pass a text entry point and fail the byte entry point on the same data. CRP-LIM-001 states the envelope value in the same two units. (TS: `envelope.ts:215` for bytes, `primitives.ts:237` for strings; Rust SDK: `parse_strict_bytes` and `parse_strict`.) Status: Implemented-TS; the unit statement for the byte path is the rule, the text-path unit is TS parity.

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
- **CRP-SER-006** Duplicate member names MUST be rejected at any depth. Names are compared after unescaping, as sequences of code points (so `"a"` and `"\u0061"` collide); `__proto__` is an ordinary name and a duplicate `__proto__` is rejected like any other. The empty name is permitted. Member order in the wire text is not significant and is not preserved.
- **CRP-SER-007** *Depth.* Depth counts nested arrays and objects; the top-level container has depth 1; scalars add no depth. A container whose depth exceeds `maxDepth` MUST be rejected. With `maxDepth=32`, 32 nested arrays are accepted and 33 are rejected (verified). Implementations MUST bound recursion by `maxDepth` (or parse iteratively) so that hostile input cannot exhaust the stack.
- **CRP-SER-008** *Numbers.* A number token denotes the IEEE 754 binary64 value nearest to its decimal value (round-half-to-even; the behaviour of ECMAScript `Number(token)` and of a correctly rounded `f64` parser). If the result is ±infinity the input MUST be rejected. Underflow to zero or a subnormal is accepted (`1e-400` parses as `0`). Negative zero is accepted and canonicalizes to `0` (CRP-SER-022). The token form is not preserved: `1`, `1.0`, `1e0` and `10e-1` denote the same value and canonicalize identically. Integers with magnitude above 2^53 are rounded to the nearest binary64 without error (`9007199254740993` parses as `9007199254740992`); see CRP-SER-009.
- **CRP-SER-009** Producers of payloads SHOULD carry integers outside ±(2^53−1) (e.g. money in minor units) as decimal strings, as the golden fixtures do (`"amountMinor":"4500"`). **Status: Proposed** (guidance; TS does not enforce). Whether a verifier should reject numbers it cannot represent exactly is OD-07.
- **CRP-SER-010** *Float rejection option.* A parser MAY be configured with `rejectFloats`. When set, a number token MUST be rejected if the token contains a `.` (a fraction part, even `.0`) **or** the binary64 value it denotes is not an integer; the decision uses these two facts about the input token and nothing else. Accepted: `1e2`, `1E21`, `0e0`, `-0`, and `1e-400` (underflows to the integer 0). Rejected: `1.0`, `0.0`, `-0.0`, `1.5`, `1.0e2`, `5e-324`. (Verified on TS and on the Rust SDK; both profiles.) The test applies to the input token, not to the canonical text: the integer literal `1234567890123456789012` is accepted, yet its canonical text `1.2345678901234568e+21` contains a `.`, so parsing **that text** with the same option is rejected and such a parser does not re-accept its own canonical output (only the re-parse fails; the literal itself is accepted by TS and the Rust SDK): KD-52 (inherited from TS, `primitives.ts:369`). The option is off in the envelope profile and on for security-envelope payload hashing (CR-PROTO-0003 Annex B), whose payloads should carry large integers as decimal strings (CRP-SER-009).
- **CRP-SER-011** *Canonical size.* After a successful parse the parser MUST compute `len(JCS(value tree))` in bytes and reject if it exceeds `maxBytes`. An implementation MAY skip the computation when `6 * (input length in UTF-16 code units) <= maxBytes` because canonical output cannot exceed that bound (TS does so, `primitives.ts:435`); the observable result is identical.
- **CRP-SER-012** The parser MUST be all-or-nothing: no partial value, no repair, no normalization of the wire text, no recovery after the first error (fail closed).
- **CRP-SER-013** A verifier MUST derive cid and signed bytes only from `JCS(value tree)`, never from received bytes, and MUST NOT require the wire text to be canonical (pretty-printed, re-ordered and `1.0`-style input verifies if the value tree is correct; verified).
- **CRP-SER-014** Limits (raw size, depth, canonical size) MUST be enforced before any hash or signature operation (TS test T05 spies that no SHA-256/Ed25519 call precedes rejection).
- **CRP-SER-015** *Derived raw limit.* If a parser is given `maxBytes` but no `maxRawBytes`, the raw limit is `max(2 × maxBytes, maxBytes + 4096)`; if it is given neither, the raw limit is 16 777 216 (16 MiB); the unit is that of CRP-SER-003. These defaults are normative (vectors `maxRaw-derived-*` depend on them). The envelope profile passes both limits explicitly. **Status: Implemented-TS** (`primitives.ts:225-237`; Rust SDK identical).
- **CRP-SER-016** *Option validation.* `maxDepth`, `maxBytes` and `maxRawBytes`, when given, MUST be positive integers; otherwise the call MUST fail before the input is examined. This is an error of the calling program, not a wire failure: it has no `FEDERATION_*` code (TS throws `RangeError`; the Rust codec returns its own `invalid_option` error, which is not a catalogue `codecReasons` slug, and the Rust envelope layer maps it to `INTERNAL` with no reason). An implementation MAY refuse a `maxDepth` above an implementation bound that keeps recursion and memory bounded (Rust SDK: 256; TS: none; KD-53). **Status: Implemented-TS** (the positivity rule); the bound is an implementation hardening.
- **CRP-SER-017** *Order of simultaneous failures.* When several failures apply to one input the wire code is identical (CRP-SER-050); only the optional reason slug (CRP-SER-051) can depend on which failure is reported. Implementations SHOULD report, in this order: (1) invalid options (CRP-SER-016); (2) raw size (CRP-SER-003); (3) byte-order mark (CRP-SER-002); (4) invalid UTF-8 (CRP-SER-001); (5) the first grammar or structure error in input order, where a container deeper than `maxDepth` is an error when it opens, a duplicate name is an error when its second occurrence is read, and a `rejectFloats` number is an error when its token is read; (6) canonical size (CRP-SER-011). **Status: Proposed** (diagnostic only; implemented by the Rust SDK, verified on probe inputs; TS reports no reasons).

## 4. Canonical serialization (RFC 8785 JCS)

**Status: Implemented-TS** (npm `canonicalize@5.1.0` behind `jcs()`, `primitives.ts:192-206`). The following restates RFC 8785 §3 so that no other document is needed.

- **CRP-SER-020** Output has no whitespace outside strings. Literals are `null`, `true`, `false`. Arrays keep element order. Objects: `{` members `}` with members `name:value` separated by `,`, in the order of CRP-SER-023.
- **CRP-SER-021** *Strings.* Output `"`, then each code point of the (unescaped) string, then `"`. Escape `"` as `\"` and `\` as `\\`; U+0008 `\b`, U+0009 `\t`, U+000A `\n`, U+000C `\f`, U+000D `\r`; every other U+0000..U+001F as `\u` + four **lower-case** hex digits (e.g. `\u0001`, `\u001f`). Nothing else is escaped: `/`, U+007F, U+2028, U+2029, U+FFFF and all supplementary characters are emitted literally (as UTF-8 in the output bytes).
- **CRP-SER-022** *Numbers* (ECMA-262 `Number::toString(10)`, RFC 8785 §3.2.2.3). `0` and `-0` give `0`. For a negative value emit `-` followed by the result for its magnitude. For a positive finite value let `s`, `k`, `n` be integers with `k >= 1`, `10^(k-1) <= s < 10^k`, `s * 10^(n-k)` equal to the value, and `k` as small as possible (if several `s` qualify choose the one closest to the value, ties to even): the shortest round-trip decimal digits `d1..dk`. Then: (a) if `k <= n <= 21`: the digits followed by `n-k` zeros; (b) else if `0 < n <= 21`: the first `n` digits, `.`, the remaining `k-n` digits; (c) else if `-6 < n <= 0`: `0.`, then `-n` zeros, then the digits; (d) else with `e = n-1`: if `k = 1` the digit, else `d1 . d2..dk`; followed by `e`, then `+` if `e >= 0` else `-`, then `|e|` in decimal. Examples: `1e21`→`1e+21`; `1e20`→`100000000000000000000`; `1e-7`→`1e-7`; `0.000001`→`0.000001`; `1.5`→`1.5`; `4.5`→`4.5`; `5e-324`→`5e-324`; `1.7976931348623157e308`→`1.7976931348623157e+308`.
- **CRP-SER-023** *Member order.* Members are sorted ascending by their **unescaped** names compared as sequences of UTF-16 code units (not UTF-8 bytes, not code points). Consequence: U+1F600 (units D83D DE00) sorts before U+FB33 and before U+FFFF, although its code point is larger. Names are unique (CRP-SER-006).
- **CRP-SER-024** The output is encoded as UTF-8 with no BOM and no trailing newline.
- **CRP-SER-025** A serializer MUST reject: non-finite numbers, strings with lone surrogates (not representable in Rust `str`), depth above `maxDepth`, output above `maxBytes`. TS additionally rejects `undefined` members, cycles, non-plain objects, accessors, symbols and `toJSON` (`primitives.ts:138-190`); those inputs do not exist in a Rust value model.
- **CRP-SER-026** `JCS` is idempotent on its own output: `JCS(parse(JCS(x))) == JCS(x)` for every accepted `x` (property-testable invariant).

Worked example (verified in TS, in the Rust SDK and in two independent Python implementations; both profiles). The input is given in two forms of the same value tree so that no copy, paste, editor or normalisation step can corrupt it. **Form A** is pure ASCII: every non-ASCII code point is written as a `\uXXXX` escape (the surrogate pair `\ud83d\ude00` is U+1F600; `\u2028` is the line separator U+2028, which many editors silently replace by a space or a line break when it is written literally). The `\u` sequences are literal characters of the wire text. Copy Form A:

```
{"b":[1e0,-0,1.50,100e-2,1E21,1e-7,0.000001,123456789012345680000,9007199254740993],"a":"\u00e9\u007f/\ud83d\ude00\u0001\u2028","":null,"\ud83d\ude00":1,"\ufb33":2}
```

Form A as bytes (UTF-8, 164 bytes, hex): `7b2262223a5b3165302c2d302c312e35302c313030652d322c314532312c31652d372c302e3030303030312c3132333435363738393031323334353638303030302c393030373139393235343734303939335d2c2261223a225c75303065395c75303037662f5c75643833645c75646530305c75303030315c7532303238222c22223a6e756c6c2c225c75643833645c7564653030223a312c225c7566623333223a327d`.

**Form B** carries the same value tree with U+00E9, U+1F600 (as a raw 4-byte UTF-8 sequence, twice) and U+FB33, and U+2028 written as raw UTF-8 (`e2 80 a8`), still with `\u007f` and `\u0001` as escapes. Form B is normative only as the byte string below (a text editor may normalise U+FB33 to U+05D3 U+05BC and turn U+2028 into a space; do not retype it): 138 bytes, hex `7b2262223a5b3165302c2d302c312e35302c313030652d322c314532312c31652d372c302e3030303030312c3132333435363738393031323334353638303030302c393030373139393235343734303939335d2c2261223a22c3a95c75303037662ff09f98805c7530303031e280a8222c22223a6e756c6c2c22f09f9880223a312c22efacb3223a327d`.

Both forms parse to the same value tree and have the same canonical bytes (125 bytes, hex): `7b22223a6e756c6c2c2261223a22c3a97f2ff09f98805c7530303031e280a8222c2262223a5b312c302c312e352c312c31652b32312c31652d372c302e3030303030312c3132333435363738393031323334353638303030302c393030373139393235343734303939325d2c22f09f9880223a312c22efacb3223a327d`; `base64url(SHA-256)` = `rnk8kKSyklSFWeHKGQZ8RrxoFN8wU6z9bwvl7HXkBS8`. Note `-0`→`0`, `9007199254740993`→`9007199254740992`, `\u0001` kept escaped (`5c 75 30 30 30 31`), U+007F (`7f`) and U+2028 (`e2 80 a8`) emitted as raw UTF-8, key order `""`, `a`, `b`, U+1F600, U+FB33 (UTF-16 code unit order).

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

Vectors for this document: `tests/fixtures/federation/rfc8785.json` (2 structure vectors incl. UTF-16 key order, 24 `numberSamples` given as IEEE 754 hex → expected text), the worked example in section 4 (Form A and Form B), and generated rejection vectors under `protocol/test-vectors/` (owned by other workers). A codec implementation claims conformance **under profile `portable`** (CR-PROTO-0003 CRP-PRF-001) when it reproduces all accepted-case canonical bytes and rejects all rejection cases (`covers: CRP-SER-NNN`); a claim **under profile `compat`** differs only in the BOM case (CRP-SER-002, KD-01). Required rejection coverage: duplicate key via escape, lone surrogates, depth 33, raw 1048577 bytes, canonical 262145 bytes, `1e400`, `01`, `1.`, `+1`, `.5`, trailing token, U+0009 inside string, NBSP whitespace, invalid UTF-8, BOM (`portable` only; under `compat` the BOM vectors expect acceptance, vector field `compat`).

## 9. Known divergences and notes

**Status: informative.**

| ID | Item | TS behaviour | This spec | Resolution |
|---|---|---|---|---|
| KD-01 | BOM on byte input | Accepted and stripped (`TextDecoder` default); rejected on string input | CRP-SER-002 rejects under profile `portable`; profile `compat` keeps the TS behaviour on the byte path (the Rust SDK default profile is `compat`; CR-PROTO-0007 CRP-SEC-070, CRP-SEC-077) | OD-10 |
| KD-02 | Large integers | Accepted, silently rounded to binary64 | Same (CRP-SER-008); guidance CRP-SER-009 | OD-07 |
| KD-03 | Alternative canonicalizers | `kernel/src/hash/canonical.ts:2-40` (`canonicalJson`: omits `undefined` members, `null` in arrays, honours `toJSON`, no surrogate/depth checks) and alpha `strictCanonicalJson` (`federation/src/envelope.ts:42-87`, string-length size budget, depth from 0, 50000 nodes) agree with JCS on JSON-domain inputs but not on edge cases | Only JCS is canonical for protocol bytes | OD-05 |
| KD-04 | Raw limit unit | Byte input: bytes (`envelope.ts:215`); string input: UTF-16 code units (`primitives.ts:237`) | Bytes on the byte path, a BOM counting toward the limit; UTF-16 code units on a text path only, as TS (CRP-SER-003). A verifier of wire data uses the byte path | none |
| KD-05 | `1e-400` underflow | Accepted as `0` | Same (CRP-SER-008) | none |
| KD-52 | `rejectFloats` and integer literals of 1e21 or more | An integer literal of 1e21 or more whose canonical text contains a `.` (two or more shortest digits; for example `1234567890123456789012`, canonical `1.2345678901234568e+21`) is **accepted** at parse under `rejectFloats` (no `.` in the token, integer-valued value; the canonical-size pass of the same parse also accepts it) and canonicalizes with `rejectFloats` set; only a later parse of its **canonical text** under the same option is rejected (`Floating-point number is not allowed`, the token now contains a `.`). So a `rejectFloats` parser does not re-accept its own canonical output for such values. `1e21` and `1E21` (canonical `1e+21`) are accepted and their canonical text is re-parseable (probed 2026-12-16 in TS and in the Rust SDK, identical; pinned by `sdk/rust/fuzz/tests/replay.rs` `reject_floats_canonical_text_quirk_is_pinned`) | Inherited as is (CRP-SER-010): `rejectFloats` is not a statement about the canonical text of an accepted token | none |
| KD-53 | Upper bound of `maxDepth` | TS accepts any positive `maxDepth` (probed: 257 and 100000 accepted), so deeply nested input can exhaust the host stack | The Rust SDK rejects `maxDepth` above 256 as an invalid option (CRP-SER-016); the envelope profile (32) is unaffected | none; a Proposed bound for TS is out of scope for this document |
