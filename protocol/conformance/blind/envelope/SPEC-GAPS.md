# SPEC-GAPS (blind envelope re-implementation, worker B-env)

Process log (time order matters: this is a blindness audit).

| UTC | Event |
|---|---|
| 2026-12-16T09:19Z | Read specs 0001/0002/0003(+annex)/0006/0007/0008, OWNER-DECISIONS, envelope.schema.json, error-codes.json, diagrams. NOT read (blindness): sdk/, packages/, reference-python/, tools/, gen/, git history, protocol/README.md. |
| 2026-12-16T09:20Z | Looked at vector INPUT field names/structures only (envelope_json/parts/bytes_hex, options.understood_ext, steps/headers pairs, seed_hex/draft/signer_key, created_at). Expectation fields (`expect`, `portable`, `divergence`, `compat`, `proposed_reason*`, `rust*`, `ts_error`, `canonical`, `v8_finite`) not read. |
| 2026-12-16T09:21Z | PART A below written BEFORE any code and before any vector run. |
| 2026-12-16T09:25Z | First full library draft complete (codec, ed25519, did, envelope, jsdate, reqsig). Unit-checked ONLY against numbers printed in the SPEC TEXT: codec worked example (hex + digest match), golden rootSigned (cid, sig, 396 B M, 491 B envelope match). No vector run yet. |
| 2026-12-16T09:25-09:27Z | Expectation fields read (`expect`, `portable`, `compat`, `divergence`, `canonical`, `rust*`, `proposed_reason*`, `v8_finite`, `source.compat_model/portable_model/legacy_only`, `portable_note`, `rust_basis`) ONLY AFTER the 09:25 draft existed. |
| 2026-12-16T09:27Z | Run 1 (first run ever): pass=23664 fail=448. |
| 2026-12-16T09:28-09:33Z | Runs 2-4: classify each failure (PART C), fix IMPL_BUG/RUNNER_BUG, rest are SPEC_GAP behaviour taken from vectors. Run 4: pass=24110 fail=0. |
| 2026-12-16T09:34Z | Added optional `xcheck` suite (stock `cryptography` Ed25519 verify cross-check). Final full run (09:37Z): pass=24130 fail=0 (see PART B). |

Leaks (honest list, all small): (1) printed `source.notes` of rfc9421-differential.json: it says KD-14 URIs are "portable only if WHATWG-normal", cases carry `uri_failclosed`, "Rust verifier fails closed at the signature-base step"; (2) printed first `decode` case of did-key.json including its `pk_hex` (all-zero key) and first base64url encode/decode entries (empty string); (3) saw the key NAMES `compat`, `portable`, `divergence`, `proposed_reason`, `uri_failclosed`, `type_violation`, `non_reproducible` in vector files (names only). Nothing else before the draft. Not read at any time: sdk/, packages/, reference-python/, tools/, gen/, git history, protocol/README.md, ARCHITECTURE.md. The shared scratchpad dir contained other agents' files; I read only my own `run*.json/txt` there.

## PART A. Ambiguities found while reading, BEFORE implementing or running vectors

Severity: BLOCKING = cannot implement correctly from text; AMBIGUITY = multiple readings. "Reading" = what I implement unless a vector later says otherwise.

- A01 AMBIGUITY. Profiles "compat" and "portable" are not defined in any normative text I was allowed to read. 0002/0001 use "profile" only for (maxRawBytes,maxBytes,maxDepth) triple and request profiles. OD-10 recommends NO compat flag. Only KD-01/06/07/08 (+KD-16 order) name TS leniencies. Reading: portable = rules of the text; compat = TS behaviour = portable + {BOM stripped on bytes, payload absent ok, seq any integer-valued finite double >= 1, createdAt = JS `Date.parse` finite}.
- A02 AMBIGUITY. Absent `payload` in portable verify: CRP-ENV-008 says Rust verifier SHOULD report `payload: absent` rather than reject; OD-10/schema `required` suggest strict. Reading: accept, report `payload_present=false`, in both profiles.
- A03 BLOCKING (compat only). `createdAt` compat = JS `Date.parse` finite: engine-defined legacy parser (examples `Nov 4 2026`, `1`, `2026-02-30T00:00:00Z`, `...T24:00:00Z`). Not derivable from text. Reading: implement ES2024 date-time string format + documented V8 leniencies + tiny legacy subset; rest unverifiable.
- A04 AMBIGUITY. createdAt grammar (ENV-005): offset hh/mm ranges not stated in text (schema regex says hh 00-23, mm 00-59); fraction `f+` unbounded length; `-00:00`; digits must be ASCII (Python `\d`, `$` hazards: Unicode digits, trailing LF); leading/trailing space. Reading: ASCII only, full match, offset like schema, any fraction length.
- A05 AMBIGUITY. Is `2026-11-04T10:00:00Z` (no fraction) valid for a PRODUCER? ENV-005 grammar allows, but "Producers MUST emit ...mmmZ"; ENV-020 says "createdAt valid (CRP-ENV-005)". Reading: producer accepts any ENV-005 grammar string.
- A06 AMBIGUITY. Producer (ENV-020) lists checks without saying their ORDER or which code wins when several fail (e.g. bad type AND bad author). Reading: list order: v, type, createdAt, seq, prev, payload, author, signerKey, ext, key length. ENV-022 oversize error code unspecified (reading: NOT_CANONICALIZABLE). ENV-024 key/signerKey mismatch error code unspecified (reading: FED_SIGNATURE_INVALID, portable only). Producer `ext.crit`: what is the "understood set" at signing? Draft already carrying `ext.signerKey` that differs from the device key? Draft carrying `cid`/`sig`/`v` members? Reading: ext.crit validated with understood set = names present in ext only if listed...; see code (decision: producer treats every crit target as understood); explicit signer_key overrides ext.signerKey; cid/sig in draft ignored(overwritten).
- A07 AMBIGUITY. VS01 sub-order (raw size, UTF-8, BOM, grammar, depth, canonical size, duplicates) not fixed; only the single wire code is, so only the OPTIONAL reason slug is affected.
- A08 AMBIGUITY. CRP-SER-011 "canonical size" for the codec suite: which error when both depth and size fail. Reason slug only.
- A09 AMBIGUITY. CRP-SER-010 `rejectFloats` for values like `1e-400` (token has no fraction, value 0): accepted? `1E2`, `-0.0`? Reading: reject iff token has `.` or finite value non-integer.
- A10 AMBIGUITY. VS09 text says `[A-Za-z0-9_-]` x43 (no tail check); VS10 compares exactly. Same wire code either way. No effect.
- A11 AMBIGUITY. RS01 "request well-formed": undefined (types of method/target/headers/body). Header container model undefined: list of pairs vs map; duplicate same-name values; non-string values.
- A12 BLOCKING. CRP-SIG-043 "`@target-uri` MUST parse as an absolute URL": no grammar, WHATWG parser implied (KD-14). Which strings are rejected, at which RS step, with which reason, is unspecified. Also `@method` upper-casing (ASCII vs Unicode), and "header value trimmed" (which whitespace).
- A13 AMBIGUITY. RS06 vs RS10 placement of tag/expires/profile checks. Which reason for: device profile without tag (missing_device_tag at RS06 or RS10?), relay profile with a tag (profile? tag_key_mismatch?), unspecified profile with tag != RELAY_REQUEST_TAG, device profile + resolved key kind peer_relay (profile_key_mismatch) vs. tag checks order. Order determines reason when several apply.
- A14 AMBIGUITY. RS10 key resolver returns a key that is not 32 bytes: reason (unknown_key? key_resolution? bad_signature?). Resolved kind other than device/peer_relay (CRP-SIG-053 "not defined").
- A15 AMBIGUITY. Signature-Input grammar holes: bare (valueless) parameters; quoted `created`/`expires`; unquoted `keyid`/`nonce`/`alg`/`tag`; non-ASCII or DEL/control chars inside quoted values at the VERIFIER (signer rejects them, verifier silent); OWS around header value; empty inner list `()`; param named `label`; whether ">4096 characters" counts UTF-16 units, code points or bytes; label other than `sig1`; param names uppercase.
- A16 AMBIGUITY. Covered components other than the 3: "MUST reject a request listing a component it cannot resolve" but resolution of `@authority`, `@path`, `@query`, `@scheme`, `@request-target`, arbitrary headers is only said to exist in TS (not specified). A conforming verifier may or may not resolve them.
- A17 AMBIGUITY. NonceStore: "unexpired" boundary (expiry == now?), capacity: CRP-SIG-062 says fail closed at capacity but also describes TS fair-share eviction; CRP-SEC-031 describes eviction. Contradiction inside spec set.
- A18 AMBIGUITY. Request SIGNER: meaning of `expires` option (absolute epoch seconds vs ttl), relay-profile default (omit?), unspecified-profile default (device?), caller-supplied Signature/Signature-Input headers, which spellings of Content-Digest are removed, URI failure code (reading: FEDERATION_REQUEST_SIGNATURE_INVALID), nonce/keyid control char rejection error code.
- A19 AMBIGUITY. Content-Digest dictionary parse (CRP-SIG-041): empty members, empty header, whitespace inside member, `SHA-256` upper case ("lower-cased" yes), value not `:`-delimited, sha-256 value with params (`;x=1`).
- A20 AMBIGUITY. Spec statement "Signature header: exactly `<label>=:` + base64 + `:`": leading/trailing whitespace; label case.
- A21 NIT. CRP-ENV-036 lists code `NOT_CANONICALIZABLE` for `ext` but no wire-reachable path produces it after VS01.
- A22 NIT. 0003 diagram/flowchart and table agree. VS11 unreachable for wire input (stated).

## PART B. Results

Command (stdlib + `cryptography` verify primitive only; ~9 s on one core):
`cd protocol/conformance/blind/envelope && python3 -I run_vectors.py` -> `TOTAL pass=24130 fail=0` (final, 09:37Z). Run 1 (first ever, 09:27Z): `pass=23664 fail=448`.

"Profile" is the runner's reading of A01: `portable` = text rules, `compat` = text + KD-01/06/07/08/10 TS leniencies; `both` = same expectation for both. Where a vector bucket is `non_reproducible` the compat expectation is its `rust` field and portable is `portable`/`expect`.

| suite | profile | total | pass | fail | note |
|---|---|---|---|---|---|
| codec/strict_json | both | 717 | 717 | 0 | +2 cases not counted: KD-04 (TS UTF-16 raw limit) |
| codec/jcs_numbers | both | 5163 | 5163 | 0 | |
| codec/base64url decode / encode | both | 943 / 73 | all | 0 | |
| codec/base64_std decode / encode | both | 295 / 71 | all | 0 | |
| did-key decode / encode / encode_wrong_length | both | 353 / 68 / 6 | all | 0 | |
| ed25519-strict | both | 354 | 354 | 0 | |
| rfc8032 (sign 5, pubkey 5, verify 5, malleable 1, smallorder-A 8, smallorder-R 8, list 1) | both | 33 | 33 | 0 | |
| rfc8785 (numbers 24, structures 2) | both | 26 | 26 | 0 | |
| ts-constants | both | 7 | 7 | 0 | |
| envelope-golden verify | portable / compat | 3 / 3 | all | 0 | |
| envelope-golden resign | both | 3 | 3 | 0 | |
| envelope-differential | portable | 3176 | 3176 | 0 | 58 reason slugs matched, 0 differ |
| envelope-differential | compat | 3176 | 3176 | 0 | 56 reason slugs matched, 0 differ |
| envelope-differential/non_reproducible | portable / compat | 19 / 19 | all | 0 | |
| envelope-sign-differential | portable / compat | 361 / 361 | all | 0 | |
| envelope-sign-differential/non_reproducible | portable / compat | 3 / 3 | all | 0 | |
| created-at-differential | portable | 3387 | 3387 | 0 | |
| created-at-differential | compat | 3237 | 3237 | 0 | |
| created-at-differential/legacy_only | compat | 150 | 150 | 0 | pass = equals the vector's `compat` model value; all 150 differ from real V8 (`v8_finite`): KNOWN_DIVERGENCE, not emulated |
| rfc9421-fixture (b26 base/verify/pubkey, digests, device-sign x3) | both | 9 | 9 | 0 | |
| rfc9421-differential/content_digest | both | 7 | 7 | 0 | |
| rfc9421-differential/sign | both | 61 | 61 | 0 | |
| rfc9421-differential/signature_base | both | 77 | 77 | 0 | 22 `uri_failclosed` equal TS, 16 fail closed (KD-14, accepted by vector) |
| rfc9421-differential/verify | both | 1749 | 1749 | 0 | 1 `uri_failclosed` fail-closed; 2 `type_violation` steps NOT counted (1 equal TS, 1 differs: see VECTOR_ISSUE V1) |
| rfc9421-differential/verify_digest | both | 198 | 198 | 0 | |
| xcheck-cryptography (every strict-accepted sig also passes stock `cryptography` verify) | both | 20 | 20 | 0 | |

Counted "pass" that is NOT a strict match to the TS value: 150 legacy_only dates, 17 `uri_failclosed` fail-closed cases (16 signature_base + 1 verify; the other 22 signature_base `uri_failclosed` cases match TS exactly), all vector-sanctioned. Uncounted: 2 KD-04, 2 type_violation.

## PART C. Run-1 failures (448) and their classification

Classes: SPEC_GAP (text insufficient or contradicted by vectors; behaviour taken from vectors) | IMPL_BUG (mine, fixed) | RUNNER_BUG (mine, fixed) | KNOWN_DIVERGENCE (spec documents) | VECTOR_ISSUE.

| bucket (run 1) | n | class | evidence / resolution |
|---|---|---|---|
| rfc9421 verify: RS06/RS10 reason placement | 210 | SPEC_GAP SG-07 | want no reason (RS06) but I gave `tag_key_mismatch` 96, `missing_expires` 54, `missing_device_tag` 31; want `missing_device_tag` but I gave `missing_expires` 11; want `missing_device_tag`, I gave none 6; others below |
| rfc9421 verify: Signature-Input tolerances | 12 | SPEC_GAP SG-08 | `siginput-trailing-space` (4, want `bad_signature` not parse reject), `siginput-control-char-in-nonce`, `siginput-expires-quoted-ignored`, `verify-header-whitespace-padded-Signature-Input` (3) |
| rfc9421 verify: empty `Content-Digest` header | 1 | SPEC_GAP SG-05 | `verify-header-empty-Content-Digest`: empty string counts as absent (RS02) |
| rfc9421 verify: fuzz (`verify-fuzz-0228/0751/0784`) | 3 | SPEC_GAP SG-06/SG-08 | trim set and params text (U+FEFF etc.) |
| rfc9421 signature_base | 9 | SPEC_GAP SG-09 + SG-06 + SG-02 | `base-derived-*` (empty query -> `@query: ?`, `@request-target` w/o `?`), `base-covered-duplicate/-empty-covered` must reject, `base-header-feff-trim` (trim U+FEFF), `base-header-nel-no-trim` (keep U+0085) |
| rfc9421 sign | 2 | RUNNER_BUG 1 (`sign-binary-body` needs `body_hex`) + SPEC_GAP SG-11 1 (`sign-method-empty` must fail) | |
| rfc9421 verify_digest | 1 | SPEC_GAP SG-06 | `verify-digest-feff-around` |
| created-at compat | 73 | SPEC_GAP SG-01 | `+275760-09-13T00:00:00.001Z`, `-271821-04-19T23:59:59.999Z` (TimeClip), lowercase `t`/`z`, comma fraction |
| created-at legacy_only compat | 112 | SPEC_GAP SG-01 / KNOWN_DIVERGENCE | my first draft tried a legacy parser; removed; model-only after reading `compat_model` |
| envelope-differential compat (+non_reproducible) | 10 | SPEC_GAP SG-01 | same createdAt buckets (`created-month-name`, `created-rfc-2822`, `created-us-slash`, `created-digit-only-1`, `created-comma-fraction`, expanded-year +-1ms) |
| envelope-sign-differential compat/portable | 16 | SPEC_GAP SG-04 (crit, 4x2) + RUNNER_BUG (`payload_repeat` not expanded, 3x2) + SPEC_GAP SG-01 (compat createdAt 2) | `crit-self-understood`, `crit-two`, `crit-duplicate`, `crit-16`: producer must treat names it lists in `crit` as understood |
| envelope-sign non_reproducible compat | 2 | SG-01 + SG-04 | `created-rfc2822`; `seq-2pow53` (producer bound 2^53-1 in both profiles) |
| codec base64url/base64_std decode | 9 | RUNNER_BUG | runner ignored `max_bytes` |
| codec strict_json | 4 | 2 KNOWN_DIVERGENCE (KD-04 `maxRaw-utf16-units-*`), 1 RUNNER_BUG (`maxDepth-40-ok`: jcs called without max_depth), 1 SPEC_GAP SG-12 (`maxRaw-derived-pad-over`: derived raw limit is "informative" in text but vector-required) | |

IMPL_BUG found later while fixing (not in run 1): `_days_from_civil` era computed wrong with Python floor division (fixed `era = y // 400`); signer crashed on non-finite/negative `now_ms` (now rejected); `@request-target` printed `?` for empty query; NaN/`.5` mapped to wrong reason slug (now `number_grammar`).

After fixes: 0 IMPL_BUG remain open, 0 unexplained failures.

## PART D. Consolidated gaps with proposed replacement text

Severity: BLOCKING = cannot implement correctly from text alone. AMBIGUITY = multiple readings. NIT = editorial. Totals: BLOCKING 2, AMBIGUITY 11, NIT 2 (15 consolidated gaps, SG-13 withdrawn; A-ids from Part A in brackets). A18/A24 and A19/A20 are folded into SG-11, SG-05/SG-06.

### SG-01 BLOCKING (compat only) [A03,A04,A05] CRP-ENV-005 / KD-07 / OD-08
Problem: compat `createdAt` = "any string for which JavaScript `Date.parse` is finite" is an engine-defined legacy parser; not implementable from text. Needed vector metadata (`compat_model`) to learn: ES5 ISO form, TimeClip +-8.64e15 ms, lowercase `t`/`z`, hour 24 only as 24:00[:00[.0*]], no calendar check, unbounded fraction digits, `+-YYYYYY` years, no comma fraction, offset HH 00-23 / mm 00-59. 150 `legacy_only` strings (`Nov 4 2026`, `1`, RFC 2822, `2026/11/04`...) cannot be derived at all.
Evidence: run 1: 73 + 112 + 10 + 3 createdAt failures.
Proposed text (append to CRP-ENV-005, replace "TS accepts any string ... engine-defined and not portable"): "Compat profile (KD-07): a verifier accepts `createdAt` iff it fully matches `(YYYY|[+-]YYYYYY)[-MM[-DD]][(T|t)HH:mm[:ss[.f+]][Z|z|(+|-)HH:mm]]` (ASCII digits; `-000000` rejected; MM 01-12; DD 01-31 without calendar check; HH 00-23, or 24 only when mm=ss=0 and every fraction digit is 0; mm, ss 00-59; offset HH 00-23, mm 00-59), and the instant, computed from the first three fraction digits and the offset, satisfies |t| <= 8 640 000 000 000 000 ms. Strings that only V8's legacy fallback parser accepts (month names, `1`, `/` separators, RFC 2822) are NOT accepted; this is a documented divergence from TS and TS-only inputs of that kind are listed in created-at-differential.json `legacy_only`." Producers: any string valid under CRP-ENV-005 (portable grammar) is acceptable input; emit the ID-7 form.

### SG-02 BLOCKING [A12] CRP-SIG-043 / CRP-SIG-044 (+ KD-14)
Problem: "`@target-uri` ... MUST parse as an absolute URL" gives no grammar and no failure step; WHATWG implied. Which strings are rejected cannot be derived. Derived components (`@authority`, `@path`, ...) depend on URL normalisation (dot segments, IDN, backslash, case, default ports).
Evidence: 22 `uri_failclosed` signature_base cases equal TS, 16 only pass as fail-closed; sign 0; verify 1.
Proposed text: "Absolute URL (this profile): a string with no code point <= U+0020 or U+007F, whose prefix matches `[A-Za-z][A-Za-z0-9+.-]*:`; if it contains `://`, an http/https/ws/wss/ftp scheme additionally needs a non-empty host and a port in 0..65535. `@target-uri` is the string as supplied; it is never normalised. A request whose target is not absolute fails at RS11 with `bad_signature` (verifier) or `FEDERATION_REQUEST_SIGNATURE_INVALID` (signer). Derived components (`@authority`, `@scheme`, `@path`, `@query`, `@request-target`) MUST be resolved only for http/https URIs already in normal form (lower-case scheme/host, no default port, no dot segments, no userinfo, ASCII only, `\` absent); otherwise the component is unresolvable and the request is rejected (fail closed)."

### SG-03 AMBIGUITY [A01,A02] profiles `compat` / `portable`; CRP-ENV-008
Problem: profile names are used by the conformance vectors but defined in no normative text; OD-10 recommends no compat flag; CRP-ENV-008 (SHOULD report absent payload) vs schema `required` vs OD-10.
Proposed text (new subsection in 0003 section 10): "Profiles. `portable` = every MUST of this document. `compat` = `portable` except: KD-01 (UTF-8 BOM stripped on the bytes path), KD-06 (absent `payload` verifies, reported as `payload_present=false`; both profiles), KD-07 (createdAt per SG-01), KD-08 (seq any integer-valued finite double >= 1), KD-10 (no key/signerKey mismatch check at signing). Conformance claims MUST name the profile."

### SG-04 AMBIGUITY [A06,A05] CRP-ENV-020..024
Problem: producer check order, wire codes for oversize / key mismatch, and what "understood" means for `ext.crit` at signing, and producer seq bound in compat are unstated.
Evidence: run 1: `crit-self-understood`, `crit-two`, `crit-duplicate`, `crit-16`; non_reproducible `seq-2pow53`.
Proposed text for CRP-ENV-020 tail: "Checks run in the order listed; the first failure determines the code. Every name a producer places in `ext.crit` is understood by it (the producer defines `ext`); a producer MUST NOT sign `seq` > 2^53-1 in any profile. CRP-ENV-022 failure: `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE`. CRP-ENV-024 failure: `FED_SIGNATURE_INVALID`. A draft member `cid`, `sig`, or `v` != 1 is not accepted from the caller (`v`: `UNSUPPORTED_SCHEMA_VERSION`; `cid`/`sig`: overwritten)." (last sentence = my reading; unverified by vectors.)

### SG-05 AMBIGUITY [A11,A19] RS01 / RS02 / CRP-SIG-041
Problem: "request well-formed" and the header container model are undefined (list of pairs? map? duplicates of the same spelling? empty string?).
Evidence: `verify-header-empty-Content-Digest` (empty value = absent at RS02).
Proposed text: "Headers are a sequence of (name, value) pairs of strings; lookup is case-insensitive; two different spellings of one name make it absent; the same spelling twice: the last value wins; an empty string value counts as absent (RS02). RS01 fails if `method` or `target_uri` is not a string or `nowMs` is not a finite number."

### SG-06 AMBIGUITY [A12,A20] "trimmed" in CRP-SIG-041/043/047
Problem: whitespace set for trimming header values undefined. Vectors need the ECMAScript `String.prototype.trim` set (strips U+FEFF; does NOT strip U+0085).
Evidence: `base-header-feff-trim`, `base-header-nel-no-trim`, `verify-digest-feff-around`, fuzz.
Proposed text: "`trim` removes leading/trailing code points U+0009-U+000D, U+0020, U+00A0, U+1680, U+2000-U+200A, U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF and no others (U+0085 and U+180E are NOT removed)."

### SG-07 AMBIGUITY [A13,A14] CRP-SIG-060 RS06 / RS10, CRP-SIG-050..053
Problem: RS06 wording gives reason only for `missing_expires` in the unspecified profile; RS10 lists four reasons without order. 210 run-1 failures.
Proposed text (replace RS06 and RS10 clauses): "RS06 (invalid, NO reason except where named): profile `device`: fail if `tag` absent or != RELAY_REQUEST_TAG or `expires` absent; profile `relay`: fail if `tag` present; profile unspecified: fail if `tag` present and != RELAY_REQUEST_TAG; if `tag` == RELAY_REQUEST_TAG and `expires` absent fail with reason `missing_expires`. RS10 after key resolution: key not 32 bytes -> `unknown_key`; kind not in {device, peer_relay} -> `profile_key_mismatch`; explicit profile and kind disagree -> `profile_key_mismatch`; kind device: `tag` absent -> `missing_device_tag`, then `expires` absent -> `missing_expires`; kind peer_relay: `tag` present -> `tag_key_mismatch`." (not-32-bytes and unknown-kind rows are my reading; the unknown-kind vector differs, see V1.)

### SG-08 AMBIGUITY [A15] CRP-SIG-046 / CRP-SIG-044
Problem: text says single spaces, quoted escapes `\\` `\"` only, duplicates rejected at parse, `<params>` verbatim; vectors show a more tolerant parser and later failure.
Evidence: `siginput-trailing-space`, `siginput-control-char-in-nonce`, `siginput-expires-quoted-ignored`, `verify-header-whitespace-padded-Signature-Input`.
Proposed text: "The header value is trimmed (SG-06); `<params>` is that value after `label=` with leading whitespace removed. The inner list tolerates leading, trailing and repeated U+0020; an empty component name is a parse failure (RS03). Duplicate components and `@signature-params` in the list are NOT parse failures: they fail when the signature base is built (RS11, reason `bad_signature`). Quoted values may contain any code point except `\` and `"` unescaped; control characters are accepted by verifiers (signers still reject them). A quoted-valued `created` or `expires` is an unrecognised parameter (ignored); `created` is then missing and RS03 fails."

### SG-09 AMBIGUITY [A16] CRP-SIG-043 parenthetical
Problem: the five extra derived components and lower-case header names are "resolved by TS" but not specified.
Proposed text: values: `@scheme` scheme; `@authority` host[:port]; `@path` path; `@query` `?` + query (just `?` when empty); `@request-target` path + (`?` + query only if query non-empty); header component = trimmed value, name must be lower-case; any other component is unresolvable and fails RS11.

### SG-10 AMBIGUITY [A17] CRP-SIG-062 / CRP-SEC-031
Problem: "fail closed at capacity" contradicts the described fair-share eviction; expiry boundary unstated (vector `expires_at_ms == now`).
Proposed text: "An entry is unexpired iff `expiry > nowMs`. At capacity with nothing expirable the store returns `false`. A store that evicts instead (TS) is non-conforming to this rule and MUST be listed in KD."

### SG-11 AMBIGUITY [A18,A24] request signer
Problem: `expires` option unit, defaults, invalid `now_ms`, empty method.
Proposed text: "Signer `expires` is a relative TTL in whole seconds (1..300), `created + TTL` is emitted; default device = 300; relay profile omits it unless given; profile defaults to `device`. Non-finite or negative `nowMs`, a method that is not an RFC 9110 token, empty `keyid`/`nonce`, or control characters in them -> `FEDERATION_REQUEST_SIGNATURE_INVALID`."

### SG-12 AMBIGUITY [A07,A08,A09,A25] CR-PROTO-0002
Problem: (a) section 1 calls the derived raw limit (`max(2*maxBytes, maxBytes+4096)` when only `maxBytes` is given) informative, yet `maxRaw-derived-pad-over` requires it; (b) `rejectFloats` for `1e-400` and `-0.0` unspecified (`1e2`/`1.0`/`1.5` are fixed by CRP-SER-010); (c) option validation (`maxDepth 0`, `maxRawBytes 0`) unspecified (vectors pass only incidentally); (d) order of simultaneous failures (reason slug only); (e) KD-04 unit of raw limit.
Proposed text: (a) make the derived limit normative; (b) CRP-SER-010 already fixes `1e2` accepted, `1.0` and `1.5` rejected; add: "the test uses the token text and the binary64 value: reject iff the token contains `.` or the value is not an integer; `1e-400` (underflows to 0) and `-0` are accepted" (my reading, no vector); (c) "option values MUST be positive integers, otherwise the call fails before parsing".

(SG-13 withdrawn: VS01 sub-order is folded into SG-12(d); it has no wire effect.)

### SG-14 NIT [A23] CR-PROTO-0002 worked example
The worked-example JSON string contains a literal invisible U+2028 after `\u0001`; copy/paste turns it into a space and the stated hex no longer matches. Write the escape ` ` (or state "U+2028 raw") explicitly.

### SG-15 AMBIGUITY [CRP-SIG-053] unknown key kind
`verify-key-kind-unknown` (`type_violation`): kind outside {device, peer_relay}. Spec says "not defined"; TS gives `tag_key_mismatch`, I give `profile_key_mismatch`. Proposed text: "A resolver returning any other kind is a programming error; the verifier MUST fail with reason `profile_key_mismatch`." (vector needs `type_violation` flag or removal; see V1.)

### SG-16 NIT [A21,A22,A10]
CRP-ENV-036 lists `NOT_CANONICALIZABLE` for `ext` but no wire path reaches it after VS01; VS11 unreachable for wire input (already stated); VS09 regex vs VS10 exact compare yield the same wire code (no effect).

## PART E. Vector issues and unverified items

- V1 VECTOR_ISSUE: `rfc9421-differential` `verify-key-kind-unknown` is a `type_violation` case outside CRP-SIG-053; the vector records TS (`tag_key_mismatch`), the text says undefined. Not counted in totals; mine returns `profile_key_mismatch`.
- V2: invalid-option codec vectors (`maxDepth 0`, `maxRawBytes 0`) pass incidentally (SG-12(c)).
- V3: the 150 `legacy_only` createdAt cases carry the model value in `compat` and the real V8 value in `v8_finite`; "pass" there means model agreement only.
- UNVERIFIED: V8 legacy `Date.parse` emulation; resolver returning a key != 32 bytes (reason `unknown_key` is my reading; no vector); producer draft with `cid`/`sig` members; portable producer key/signerKey mismatch code beyond vectors; `rejectFloats` for exponent tokens; behaviour for inputs outside the vectors; no independent third-party crypto review of `cr_ed25519.py` (only RFC 8032 vectors, the ed25519 differential vectors, and the `cryptography` cross-check).
- Licence: no third-party code used. `cryptography` is only the stock Ed25519 verify primitive in the optional xcheck suite (Apache-2.0 / BSD-3-Clause).
