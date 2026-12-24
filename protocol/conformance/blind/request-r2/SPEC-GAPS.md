# SPEC-GAPS (blind request-signature implementation, round 2)

Spec under test: CR-PROTO-0008 as updated (CRP-SIG-040..075), plus the rules it
references in CR-PROTO-0002 (CRP-SER-033) and CR-PROTO-0003 (CRP-SIG-001..005).
Implementation: `reqsig.py` (library) and `run_vectors.py` (runner), run as
`python3 -B -I run_vectors.py` from this directory (about 1.5 s; `-v` lists
failures, `--raw` compares with the recorded TS expectation also for
`uri_failclosed` cases). Only `cr_ed25519.py` and `cr_codec.py` of the three
allowed helpers are imported (loaded by path, unchanged); `cr_did.py` is unused.

## Result

| Run | Scope | Pass / total |
|---|---|---|
| First execution of the finished code (`--raw`) | `rfc9421-differential.json`: content_digest 7/7, verify_digest 198/198, sign 61/61, verify 1743/1743 (1751 steps), signature_base 49/77 | 2058 / 2086 |
| Same, 28 failures | all 28 are `signature_base` cases with `uri_failclosed`: the recorded `expect` is `ok:true` (TS), CRP-SIG-043/070/072 require fail closed (SG-R2-03) | |
| Final (default mode: flagged cases expect fail-closed) | all five classes | 2086 / 2086 |
| `rfc9421.json` (B.2.6 base and signature, RFC 9530 digests, golden device request sign and verify, replay) | | 12 / 12 (first run and final) |
| Self-checks for rules no vector exercises (`run_selfchecks`) | pair key, capacity fail-closed, atomicity, store-down, verbatim params, cross-relay, round trips | 16 / 16 |

`reqsig.py` was not edited between the first execution and the final run
(sha256 48b18828a7444e5c877a737e1c2bb113d7de95e444c78ddf93ef7dc16d6c0a22).
The first execution was the first time the code ran; there were no failing
intermediate versions. **This is not a pure blind result**: the code was written
after reading the vector data (see "Consulted beyond the specification"), so the
vector-informed decisions below are named. The verdict histogram of my verifier
over the 1751 `verify` steps equals the file's `source.verify_step_histogram`
for every reason (ok 224, no reason 1222, created_window 92, content_digest 72,
unknown_key 46, expired 37, bad_signature 22, missing_device_tag 18,
expires_bound 7, replay 6, tag_key_mismatch 2, profile_key_mismatch 1,
key_resolution 1, missing_expires 1).

### Decisions taken from the vectors, not from the text

1. Signer option name and encoding: the text says "the `expires` option"
   (CRP-SIG-054); the vectors call it `options.expires_in_sec` and encode a
   JavaScript NaN as JSON `null` (also `now_ms: null`) (SG-R2-08).
2. The verifier verdict shape (`ok`, `outcome`, `reason`, and on success `keyid`,
   `kind`, optional `tag`) and the outcome words `ok` and `invalid` (the text
   names only `stale` and `replayed`; `error-codes.json` `requestReasons` gives
   per-reason outcomes) (SG-R2-09).
3. An empty item in the covered list fails at parse (RS03), following CRP-SIG-046
   over CRP-SIG-044; I noticed the conflict while coding and the vector
   `siginput-list-empty-component` confirmed it (SG-R2-01).
4. The RS10 order for an unknown key kind (tag check before the fail-closed
   unknown-kind check): I had read the vector expectation `tag_key_mismatch`
   first; CRP-SIG-053 alone would have led to `profile_key_mismatch` (SG-R2-02).
5. Treatment of `uri_failclosed` vectors (from the vector file's `notes`)
   (SG-R2-03).

## Gaps (most severe first)

### SG-R2-01 (medium, contradiction) CRP-SIG-044 vs CRP-SIG-046: empty component name
044: "Duplicate or empty component names, and `@signature-params` in the covered
list, are **not** parse failures (RS03 passes); they fail when the base is built
(RS11)". 046: "An item is a **non-empty** quoted string" (so `""` is a parse
failure). Evidence: vector `siginput-list-empty-component` (`"@method" "" ...`,
unspecified profile, device key, no tag) expects a failure with **no** reason.
Reading 044 literally lets RS03..RS09 pass and RS10 return `missing_device_tag`.
Reproduced by mutation (empty item accepted at parse): exactly 1 vector fails
(`siginput-list-empty-component`); no other vector separates the two readings.
Only the reason slug differs. Proposed text, replace the last sentence of 044:
"Duplicate component names and `@signature-params` in the covered list are not
parse failures (RS03 passes); they fail when the base is built (RS11,
CRP-SIG-072) with no reason. An empty component name is a parse failure
(CRP-SIG-046, RS03); the 'empty name' case of CRP-SIG-072 applies to callers that
pass a component list to a base builder or signer directly (vector
`base-covered-empty-name`)."

### SG-R2-03 (medium, harness semantics) `uri_failclosed` vectors contradict the normative text unless a rule says otherwise
CRP-SIG-043 ("MUST be ... the normal form of CRP-SIG-070"), 070 and 072 require
fail closed outside the normal form. KD-14 says only that such vectors "carry
`uri_failclosed`". The recorded `expect` is the TS verdict: 38 `signature_base`
cases, 28 of them `ok:true` with WHATWG-normalised derived components (for
example `base-derived-uppercase-host` expects `@authority: relay-a.example`,
`base-derived-dot-segments` expects `@path: /b/c`, `base-derived-space-in-path`
expects `/a%20b`, `base-derived-unicode-host` expects `xn--bcher-kva.example`).
Their `covers` cite `CRP-SIG-043` and `KD-14`, and CRP-VER-001 says a class is
satisfied only if every vector whose `covers` cites its rules passes, so a
literal harness makes a conforming implementation fail 28 vectors (reproduced:
`python3 -B -I run_vectors.py --raw` gives 2058/2086). The rule "flagged means
expect fail closed" appears only in the vector file's `source.notes`, and for
`verify` steps only as "the Rust verifier fails closed at the signature-base
step instead". Proposed text, append to KD-14: "A vector carrying
`uri_failclosed` (on the case, or on the request of a `verify` step) records the
TS verdict for a target URI outside CRP-SIG-070. An implementation conforming to
CRP-SIG-070 MUST NOT reproduce that `expect`: the expected result is `ok:false`
for `signature_base` and `sign`, and, for a `verify` step, the verdict of the
steps before RS11 followed by a no-reason failure at RS11. Vectors SHOULD carry
this result in an `expect_failclosed` member so that a harness needs no rule."
(The one flagged `verify` step, `verify-tamper-target-invalid-url`, already
records a fail-closed result.)

### SG-R2-02 (low, conflict) CRP-SIG-053 vs RS10 on the reason for an unknown key kind
053: a verifier in a dynamically typed language "SHOULD report
`profile_key_mismatch`" for an unknown kind. RS10 (read in the order it lists
the checks): `tag` equal to the relay tag and kind not `device` gives
`tag_key_mismatch` before anything about unknown kinds. Vector
`verify-key-kind-unknown` (no profile, relay tag, kind `service`) expects
`tag_key_mismatch`; `verify-key-kind-unknown-relay-profile` expects
`profile_key_mismatch`. An implementation that applies 053 first fails exactly
`verify-key-kind-unknown` (reproduced with a patched copy, raw comparison; the
runner reports vector `type_violation` cases but does not mask their reasons).
Also, "MUST treat an unknown kind as a programming error and fail closed" does
not say whether to return a verdict or raise; and an unknown kind with no tag and
no profile is reached by neither of RS10's checks (KD-60 says TS accepts it), so
the fail-closed point in the order is unspecified (I put it last in RS10).
Second part: 053 says "a `tag` with a `peer_relay` key MUST be rejected
(`tag_key_mismatch`)"; that reason occurs only for the relay tag with no explicit
profile. With profile `relay`, or any other tag value, RS06 rejects with no
reason (vectors `verify-tag-key-mismatch-peer-relay-key`, whose id promises a
mismatch, and `siginput-tag-other`); with profile `device` RS10 gives
`profile_key_mismatch` first. Proposed text: append to RS10 "...; finally a kind
that is neither `device` nor `peer_relay` fails with `profile_key_mismatch`
(CRP-SIG-053); the checks above take precedence, so an unknown kind with the
relay tag and no profile reports `tag_key_mismatch`"; replace the 053 clause by
"a `tag` equal to the relay tag with a `peer_relay` key and no explicit profile
is rejected with `tag_key_mismatch` (RS10); with an explicit profile or another
tag value RS06 or `profile_key_mismatch` applies first"; and state that a
harness compares `ok` and `reason` of `type_violation` vectors as recorded.

### SG-R2-04 (low) CR-PROTO-0001 CC-5 range and the status of CRP-SIG-043's MUST
CRP-VER-001 CC-5 lists `CRP-SIG-040..064`; the new rules 065 and 070..075 are
outside the class, including 071 (derived and header components), 072 (base
build failures) and 073 (signer input rules), which 0008 marks Implemented-TS
and without which a base cannot be derived. 043 states a MUST for the normal
form while TS violates it by design (KD-57), and 070 is Proposed. A reader cannot
tell whether normal-form enforcement is part of a CC-5 claim. Vector `covers`
cite none of CRP-SIG-049, 054, 065, 070..075 (counts: 040:11, 041:1698, 042:1,
043:157, 044:91, 045:40, 046:1657, 047:1524, 048:6, 050:102, 051:7, 052:3,
053:3, 060:1523, 061:5, 062:6, KD-14:50), so CRP-VER-001's "vectors whose covers
cite those rules" is empty for them. Proposed: CC-5 = `CRP-SIG-040..064,
071..073`, with 065, 070, 074, 075 "Proposed, outside the class until promoted",
043 to say "MUST (Proposed for TS, KD-57)", and the vector `covers` to cite
049, 054, 070..073 where they apply.

### SG-R2-05 (low) What "empty" means for the Content-Digest header
041/049: "An empty `Content-Digest` header value counts as an absent header".
046 and 047 say "measured as received, before trimming" for the other two
headers; 041 does not. A whitespace-only value is either absent (RS02, no
reason) or present and fails RS09 with `content_digest` (or an earlier step's
reason). No vector separates the readings (mutation, whitespace-only mandatory
header treated as absent for all three, and for Content-Digest alone: 0
vectors fail). I implemented "empty means length 0 as received". Proposed text
for 049: "A header value is empty iff its length as received is 0. A
whitespace-only value is present: it fails at RS03 (Signature-Input), RS05
(Signature) or RS09 (Content-Digest, no `sha-256` member)."

### SG-R2-06 (low) CRP-SIG-072 "the method is empty" vs CRP-SIG-043 "an empty method is unresolvable"
072 lists an empty method among build failures unconditionally; 043 makes it a
property of the `@method` component. They differ for a base that does not cover
`@method` (possible for `signature_base` callers; RS04 forces `@method` into
every verified request, so the verifier is unaffected). No vector tests it
(mutation: 0 failures). I implemented 072 (unconditional). Proposed: "the method
is empty (whether or not `@method` is covered)" in 072, and delete the
parenthetical in 043 or keep both consistent.

### SG-R2-07 (low) Character class of inner-list items
046 says a parameter's quoted value may hold "any code point ... controls
included" but for list items only "a non-empty quoted string with only `\\` and
`\"` escapes". Whether an item may contain a control character, a space, `)` or
non-ASCII is not stated. Not pinned by any vector (mutation, items limited to
printable ASCII: 0 failures; the same limit on parameter values fails 5
vectors). I accept every code point except an unescaped `"`. Proposed: "An item
is a non-empty quoted string; like a parameter value it may contain any code
point other than an unescaped `\` or `"`; an item that is not a component name
of CRP-SIG-071 after unescaping fails at RS11."

### SG-R2-08 (low) Signer interface and the vector encoding are not in the text
CRP-SIG-054/073 describe "the signer's `expires` option" and "profile", but the
vector options are `profile` and `expires_in_sec`; a lifetime of JavaScript NaN
and a non-finite clock are encoded as JSON `null` (vectors `sign-expires-nan`,
`sign-now-nan`). Unspecified: `null` as lifetime for profile `relay` (absent or
invalid), an unknown `profile` value, the result triple (`signature_input`,
`signature`, `content_digest`), that `Signature-Input` and `Signature` are
returned as header values including the `sig1=` label, and that a fractional
`now_ms` is floored (045 does say floor). Proposed: a signer interface table in
section 3 (inputs: keyid, nonce, nowMs, request, profile, lifetime; outputs: the
three header values) and a sentence in the vector README that `null` stands for
NaN. Non-integer lifetimes are covered by 054 ("non-integer values fail"), which
is how I read NaN.

### SG-R2-09 (info) Verifier verdict vocabulary
0008 names the outcomes `stale` (RS07, RS08 `expired`) and `replayed`.
`error-codes.json` `requestReasons[].outcome` gives `invalid` for the other
reasons, and `stale` for `created_window` and `expired`. The word `invalid` for
a failure without a reason, `ok`, and the success fields `keyid`, `kind`, `tag`
(present only when the signature carries one) occur only in the vectors.
Proposed: add to CRP-SIG-060 "Result: `{ok:true, keyid, kind, tag?}` or
`{ok:false, outcome ∈ {invalid, stale, replayed}, reason?}`".

### SG-R2-10 (low, reproduced) Unicode version of the case mapping
043: `@method` is "upper-cased with ECMAScript / Unicode full case mapping" and
049 lower-cases header names. The mapping depends on the Unicode version of the
runtime. Reproduced: Python 3.13.18 (`unicodedata` 15.1.0) `str.upper()` and
Node v22.23.5 (Unicode 17.0) `String.prototype.toUpperCase` differ on 55 code
points (examples: U+019B, U+0264, U+A7CD, U+10D70 map in Node and not in
Python; `toLowerCase` differs on 55 as well, e.g. U+A7DC); script
`/tmp/claude-0/s/557284287153/scratchpad/p5/B2-reqsig/casecheck.mjs`. Two
verifiers on different tables derive different bases for a method containing
such a character, so a valid request fails (availability only). The trim set of
049 equals Node's (25 code points, checked). No vector has a non-ASCII method or
header name (mutation: ASCII-only casing fails 0 vectors). Proposed: make 075
a MUST for verifiers too (the method must be an RFC 9110 token, an ASCII set,
before the base is built) or define `@method` casing as ASCII-only and drop the
`straße` example, or pin the Unicode version; header-name folding "identical to
ASCII folding for every valid header name" can stay if names must be tokens.

### SG-R2-11 (info) RS01 "well-formed" for dynamic languages
RS01 says "an object with a headers member" for TS. A dynamically typed
implementation also receives requests with a missing or non-string `method` or
`target_uri` or non-string header values. Where they fail changes the reason
(RS01 and RS11 give none, but RS07..RS10 may give `created_window`, `expired`,
`unknown_key`...). I accept anything with a headers member and fail non-string
method or URI at RS11. Proposed: "RS01 also requires `method` and `target_uri`
to be strings and every header name and value to be a string".

### SG-R2-12 (info) UTF-8 of strings with unpaired surrogates
040 "A string body is its UTF-8 bytes" and the base is "encoded as UTF-8", but an
unpaired surrogate has no UTF-8 encoding (TS `TextEncoder` writes U+FFFD, Python
and Rust refuse). No vector contains one (scanned every string of the file). I
replace with U+FFFD. Proposed: "bodies are byte strings; a string with an
unpaired surrogate is outside the profile and fails".

### SG-R2-13 (low) CR-PROTO-0007 CRP-SEC-054 vs CRP-SIG-041
0007 says comparing a public digest "need not be constant-time" and implementations
SHOULD; 041 says the comparison "MUST be constant-time". Proposed: align 0007
to "MUST (CRP-SIG-041)" or 041 to SHOULD. Also CR-PROTO-0001 lines for CC-5 and
the document table still say `CRP-SIG-040..064` (SG-R2-04).

### SG-R2-14 (info) Rules the vectors do not pin
Found by mutation (an alternative reading of each passes every vector):
whitespace-only mandatory headers (SG-R2-05); same-spelling duplicate headers
(first-wins and last-wins both pass; the text says ambiguous means absent, 049
admits no vector); nonce key as the concatenation `keyid:nonce` (0 failures; 061
requires the pair); capacity exhaustion of the store (062); empty method
(SG-R2-06); item character class (SG-R2-07); non-ASCII method and header
folding (SG-R2-10); the Content-Digest member test "`=` after at least one
character" read before or after trimming (0 failures), and tolerance of an
empty-name member (0 failures); the 4096 bound at signing (074: the longest
signed vector is 1205 characters) and the method token (075); `NONCE_TTL_SEC`
(unobservable: the window of 300 s never reaches the 600 s expiry). Within the
CRP-SIG-070 grammar the vectors pin only: default port, dot segments, missing
path, scheme `http`/`https` (mutations that fail vectors: 4 clauses); not
pinned (0 failures when the clause is dropped): `xn--` labels, a last label
beginning `0x`, "last label all digits means canonical quad", leading-zero quad
octets, octets above 255, leading-zero ports, ports above 65535, the query
apostrophe. To compensate I checked the grammar against Node's WHATWG `URL`
(scripts `urlgen2.py`, `urlcheck.mjs` in the scratch directory): of 400000
generated strings 74357 were accepted by my reading of 070 and **all** satisfy
`href == string` and equal the CRP-SIG-071 derived components (0 differences);
3898 of a first, noisier corpus likewise. So the text of 070 and 071 was
sufficient and consistent with the claim in 070; it is the vectors, not the
text, that leave most clauses unexercised.

## What the text decided without any help from a vector
Header model, lookup and ambiguity (049); the 25-code-point `trim` (checked
against Node); Content-Digest compute and verify (040..042), including the
RFC 9530 examples; the Signature-Input grammar (046) apart from SG-R2-01 and
SG-R2-07; Signature header (047); signature base layout and verbatim params
(044); derived components (071); profile rules and RS06..RS10 ordering
(050..052, 060) apart from SG-R2-02; the replay rules (061, 062); signer
(045, 050, 051, 054, 073): 61/61 sign vectors including byte-exact Signature
values; the worked example of section 6 and the numbers 149 and 3947 of 074
(checked: a keyid and nonce of 3947 characters in total give exactly 4096).

## Consulted beyond the specification (honest list)
- `protocol/test-vectors/federation/rfc9421-differential.json`: layout, `source`
  and `notes`; before writing code I printed every `sign` and `signature_base`
  case with its expectation, the id, `covers` and expectation of every
  non-fuzz `verify` case, all multi-step, preload and resolver cases, the key
  sets, and the shape of `verify_digest`. The 1500 `verify-fuzz` cases were run
  but not individually read. After the first run I used the vectors for
  mutation analysis. `rfc9421.json` was read in full.
- `protocol/schemas/error-codes.json` (`requestReasons`) for outcome words.
- Node v22.23.5 as an oracle (not `packages/`): `toUpperCase`/`toLowerCase`/
  `trim` and `new URL` (SG-R2-10 and the check of 070/071 in SG-R2-14). Python
  stdlib otherwise.
- Source of the two helper libraries I imported (signatures and the length
  bound of `b64std_decode`); `cr_did.py` and the other files of the
  `envelope` directory were not opened. **A directory listing of
  `protocol/conformance/blind/envelope` was printed once by mistake** (it
  showed the names `cr_reqsig.py`, `cr_envelope.py`, `cr_jsdate.py`,
  `run_vectors.py`, `SPEC-GAPS.md`); none of those files was opened or
  grepped. `ls protocol/conformance/blind/` and `git status --short` also
  showed the directory names `matching`, `matching-r2` (not entered).
  `git rev-parse` was run; no git history was read.
- CR-PROTO-0001, 0002, 0003, 0007 were searched by grep for the rules 0008
  references (CRP-SER-033, CRP-SIG-001..005, CRP-SEC-031, 054, 070, CRP-VER-001/
  002, CC-5), not read in full; CR-PROTO-0003 annex, 0004..0006 not read.

## Limits
Pure-Python Ed25519 helper (strict verify is the helper's, not mine). No test
of non-ASCII or unpaired-surrogate bodies beyond the vectors. The nonce store is
single-process. Nothing was compared with the TS or Rust code. SG-R2-01..03
are the only gaps whose literal reading changes a vector result.
