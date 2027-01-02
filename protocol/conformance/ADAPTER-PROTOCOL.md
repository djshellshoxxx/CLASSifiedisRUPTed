# ClassRupted conformance adapter protocol

Status: informative; part of the conformance kit, not of the protocol. Adapter protocol version: **1**.

This document lets an implementation in **any language** run the ClassRupted conformance vectors
(`protocol/test-vectors/`) without linking to Rust. The runner (`cr-conformance`, crate
`classrupted-conformance`) reads the vectors, turns every case into one request, sends it to a child
process over standard input/output and compares the answer with what the vector expects. The adapter
is a thin program that maps each request onto the implementation under test and prints the answer.

The vectors were recorded from the TypeScript implementation (the oracle) and from published RFC
values. Reading this file plus `protocol/specifications/CR-PROTO-0001..0008` is enough to write an
adapter; no Rust is needed. A complete example is
`protocol/conformance/adapter-examples/python-reference/adapter.py`.

Contents: 1 Transport, 2 Messages, 3 Conventions and comparison rules, 4 Operations, 5 Translating
vector cases, 6 Profiles and annotations, 7 Conformance claims, 8 Runner behaviour and exit status,
9 Writing an adapter.

## 1. Transport

* The runner starts the adapter **once** per run, with the argument vector given after `--` on the
  command line (`cr-conformance run --adapter -- python3 adapter.py`). The command is executed
  directly, never through a shell; arguments are passed verbatim. The adapter inherits the runner's
  environment and working directory.
* **Standard input** carries requests, **standard output** carries responses, both as **JSON
  Lines**: one JSON object per line, UTF-8, `\n` terminated (`\r\n` is tolerated). Blank lines are
  ignored in both directions. A line is at most 64 MiB.
* **Standard output carries nothing but responses.** Logging, progress and diagnostics go to
  **standard error**, which the runner passes through to its own standard error.
* The runner sends **one request at a time** and waits for its response before sending the next
  (no pipelining), so an adapter may be single-threaded and may keep state between requests, but
  must not rely on it: each request is self-contained.
* End of input (the runner closes the adapter's standard input) means "exit now". The runner then
  waits briefly and kills the process if it does not exit.
* **Timeout.** Each request has a time limit (default 60 s, `--timeout-ms`). If no complete response
  line arrives in time the runner kills the adapter (SIGKILL / `TerminateProcess`), counts the case
  as failed and starts a new process for the next request. A run starts at most 16 processes and
  abandons a suite after five consecutive requests without an answer.

## 2. Messages

### 2.1 Request

```json
{"id": 17, "suite": "did-key", "op": "did.decode", "profile": "compat", "input": {"did": "did:key:z6Mk..."}}
```

| member | type | meaning |
| --- | --- | --- |
| `id` | unsigned integer | echoed in the response; unique within a run |
| `suite` | string | suite id (see section 7); informative, **adapters dispatch on `op`** |
| `op` | string | operation name, section 4 |
| `profile` | `"compat"` or `"portable"`, optional | present for the suites that depend on it (section 6) |
| `input` | object | operation input, section 4 |

Unknown members must be ignored by the adapter.

### 2.2 Response

Success:

```json
{"id": 17, "ok": true, "result": {"pk_hex": "d75a98..."}}
```

Protocol-level failure (the implementation *rejected* the input, which is a verdict the vectors
test):

```json
{"id": 17, "ok": false, "error": {"code": "FEDERATION_DID_UNSUPPORTED"}}
```

| member | type | meaning |
| --- | --- | --- |
| `id` | unsigned integer | the request's `id` (a response with another id is a protocol error) |
| `ok` | boolean | `true`: `result` is present; `false`: `error` is present |
| `result` | object | operation result (always an object) |
| `error` | object | at least `code` (string); further members are operation specific |

`ok:false` is **not** an adapter failure: it is the implementation's answer "this input is
rejected". Which error code the vectors expect is stated per operation. The codes are the stable
codes of `protocol/schemas/error-codes.json` (for example `FED_SIGNATURE_INVALID`,
`FEDERATION_ENVELOPE_NOT_CANONICALIZABLE`, `VALIDATION_FAILED`, `MUTINY_INVALID_NOW`).

### 2.3 Reserved adapter codes

Codes starting with `ADAPTER_` are reserved for the adapter itself and are **never** compared with a
vector:

| code | when | runner treats it as |
| --- | --- | --- |
| `ADAPTER_UNSUPPORTED` | the adapter does not implement this `op` | the case is **skipped** and counted as `unsupported`; the suite cannot be claimed |
| `ADAPTER_BAD_REQUEST` | the `input` is malformed (missing member, wrong type) | a **failed** case (the runner and the adapter disagree about the protocol) |
| `ADAPTER_INTERNAL` | the implementation crashed or threw something that is not a protocol error | a **failed** case |

Any other code starting with `ADAPTER_` is also a failed case; the `message` member of such an
error is shown in the report. An adapter must catch every exception of the implementation: an uncaught crash looks like a timeout
or a closed pipe. A *rejection that the protocol defines* is `ok:false` with the protocol code;
anything else is `ADAPTER_INTERNAL`.

### 2.4 Handshake

The first request of every run is

```json
{"id": 0, "suite": "meta", "op": "meta.hello", "input": {"protocol": 1}}
```

The adapter must answer it, either with a result

```json
{"id": 0, "ok": true, "result": {"adapter": "my-impl", "version": "1.2.3", "protocol": 1}}
```

(`adapter` and `version` are printed in the report; further members are ignored) or with
`ADAPTER_UNSUPPORTED`. A run whose adapter cannot be started, exits, times out, or answers with
something that is not a response to `id` 0 is aborted with exit status 2 before any case runs.

## 3. Conventions and comparison rules

* **Bytes** travel as lower-case hex (`*_hex`); the runner decodes upper-case hex too and an adapter
  may accept both. **Text** is JSON strings. **Times** are integer milliseconds since the Unix epoch
  (`now`, `now_ms`), always injected by the runner: the implementation must not read the clock.
* **Numbers.** The runner parses vector numbers as IEEE 754 doubles and writes them back without
  loss. Integers beyond 2^53 never appear as JSON numbers (the vectors carry them as strings).
  Where the runner compares numbers, `1` and `1.0` are equal. The same holds on the way in: an
  integer-valued number is an integer whatever its spelling (`1000`, `1000.0`, `1e3`), so an adapter
  whose JSON library decodes every number to a double must still accept it wherever an integer is
  expected (sizes, limits, `expires_in_sec`, `now_ms`, matching options). The builtin adapter does for
  every integer option (tested with every integer of all requests rewritten to its float spelling).
  A fractional, negative or out-of-range value, a string or a `null` where an integer is required is
  not a spelling difference: it is refused as the protocol says for that operation.
* **Result comparison.** For each operation section 4 lists the result members that are compared;
  other members are ignored. Strings are compared byte for byte, booleans and numbers by value.
  Where a whole result is compared (cycle discovery) the comparison is *JSON equality*: objects
  member by member in any order (a member that is absent differs from a member that is `null`),
  arrays element by element in order, numbers by value.
* **Error comparison.** An expected rejection is satisfied by `ok:false` whose `error.code` equals
  the expected code. Where a vector records no code ("any rejection"), any `ok:false` whose code is
  not an `ADAPTER_*` code satisfies it. An error `message` or `reason` is a diagnostic and is not
  compared unless section 4 says so. Answering `ok:true` to an input the vector rejects fails the
  case; answering `ok:false` to an accepted input fails it too.
* **`stats.durationMs`** of a cycle result is the difference of an injected clock and is **never
  compared** (CRP-CYC-031). It may be any JSON number or `null`.

## 4. Operations

`H` below is lower-case hex of bytes. "compared" lists what the runner checks. Operations are
grouped by suite family; an adapter implements the operations of the classes it claims
(section 7) and answers `ADAPTER_UNSUPPORTED` for the rest.

### 4.1 Codec (class CC-1; CR-PROTO-0002)

| op | input | result | compared |
| --- | --- | --- | --- |
| `json.parse_strict` | `input_hex` H; optional `options` `{maxBytes, maxDepth, maxRawBytes, rejectFloats}` (`maxRawBytes` is counted in **UTF-16 code units** on the text entry and in **bytes** on the byte entry, see below) | `{canonical}`: the RFC 8785 text of the parsed value | accept: `canonical`; reject: any `ok:false` (the builtin adapter uses code `CODEC_REJECTED` with `reason`) |
| `jcs.number` | `bits_hex` (16 hex digits, the IEEE 754 bits) | `{text}`: the canonical number text | `text` |
| `base64url.encode` / `base64.encode` | `bytes_hex` | `{text}` | `text` |
| `base64url.decode` / `base64.decode` | `text`; `max_bytes` | `{bytes_hex}` | accept: `bytes_hex`; reject: any `ok:false` |

`json.parse_strict` is *strict* JSON (CRP-SER-001..014: UTF-8 without BOM, no duplicate member names,
depth and size limits, `\u` surrogate rules); the options use the TypeScript names. The input is the
raw bytes, so invalid UTF-8 and lone surrogates reach the adapter. `base64url` is the unpadded
canonical alphabet of RFC 4648 section 5, `base64` the padded standard alphabet; both decoders
reject non-canonical text (CRP-SER-030..033). `max_bytes` bounds the decoded size.

The option `maxRawBytes` is counted in the **unit of the entry point that reads it** (CRP-SER-003,
KD-04): **bytes** on an entry that takes bytes, **UTF-16 code units** on an entry that takes text (the
TypeScript `string.length`). The adapter always receives bytes (`input_hex`), but the vector decides
the unit: `maxRaw-utf16-units-astral-ok` (`"` + U+1F600 + `"`, 6 bytes, 4 units, limit 4: accept),
`maxRaw-utf16-units-astral-over` (limit 3: reject) and `maxRaw-utf16-units-bmp` (`"` + U+20AC + `"`,
5 bytes, 3 units, limit 3: accept) expect the UTF-16 count. An adapter whose library has both entries
therefore decodes valid UTF-8 and calls the text entry, and sends only input that is not valid UTF-8
(invalid sequences, lone surrogates as WTF-8) to the byte entry, where the limit is in bytes; the
builtin adapter does exactly this. A library with only a byte entry counts bytes and fails those three
vectors for a reason that is documented (KD-04), not a defect of the vector. The tests of the Rust
crates (`classrupted-codec` `strict_json.rs`, `classrupted-core` `hardening.rs`) drive the byte entry
with non-ASCII input directly.

### 4.2 Crypto (class CC-2; CR-PROTO-0003 sections on signatures and DIDs)

| op | input | result | compared |
| --- | --- | --- | --- |
| `ed25519.public_key` | `seed_hex` (32 bytes) | `{pk_hex}` | `pk_hex` |
| `ed25519.sign` | `seed_hex`; `msg_hex` | `{sig_hex}` (deterministic, 64 bytes) | `sig_hex` |
| `ed25519.verify_strict` | `pk_hex`; `msg_hex`; `sig_hex` | `{}` when valid | valid: `ok:true`; invalid: code `FED_SIGNATURE_INVALID` |
| `did.encode` | `pk_hex` | `{did}` | `did`; a key that is not 32 bytes: any `ok:false` |
| `did.decode` | `did` | `{pk_hex}` | accept: `pk_hex`; reject: code `FEDERATION_DID_UNSUPPORTED` |
| `did.decode_strict` | `did` | `{pk_hex}` | advisory (`did-key-strict`): rejects non-canonical, off-curve, small-order, or non-torsion-free keys with `FEDERATION_DID_UNSUPPORTED` |

`ed25519.verify_strict` is the strict verification of CRP-SIG-003/004: `S < L`, canonical `R` and
`A`, small-order and non-canonical public keys rejected, cofactorless equation. A lax RFC 8032
verifier fails the `ed25519-strict` and `rfc8032` suites by design.

### 4.3 Envelopes (classes CC-3 and CC-4; CR-PROTO-0003)

| op | input | result | compared |
| --- | --- | --- | --- |
| `created_at.parse` | `value` (text) | `{valid}` boolean | `valid` (profile dependent, section 6) |
| `envelope.verify` | `bytes_hex` **or** `envelope_json` (text); `now`; `understood_ext` (array of names) | `{cid, author, signer_key}` | accept: all three; reject: `error.code` and `error.fields` |
| `envelope.sign` | `seed_hex`; optional `signer_key` (did); `draft` | `{canonical, cid, sig}` | accept: all three; reject: `error.code` and `error.fields` |

`envelope.verify` runs the verification steps VS01..VS12 of CR-PROTO-0003 under the request's
profile. A rejection reports `error: {code, fields: [{path, code}, ...]}`: `fields` lists the field
issues in order (an empty list when there are none) and is compared element by element
(`path` and `code`, for example `{"path": "ext.crit", "code": "MAX_BYTES_EXCEEDED"}`). An optional
`error.reason` (a diagnostic slug of CR-PROTO-0002 section 7) is compared only by the advisory suite
`envelope-reasons`.

`envelope.sign`'s `draft` is the vector's draft object passed through verbatim (members `type`,
`author`, `createdAt`, `seq`, `prev` (a cid string or `null`), `payload`, optionally `ext`; the
differential vectors also send drafts that are invalid on purpose, so do not pre-validate in the
adapter). When `signer_key` (a did string) is present, the envelope is signed by that device key
(`seed_hex` is that key's seed) and the signer sets `ext.signerKey` to it (CRP-ENV-014,
CRP-ENV-020..024). `canonical` is the RFC 8785 text of the signed envelope, `cid` its content id,
`sig` the signature. For envelopes too large to embed in a vector the vector records only
`canonical_len` and `canonical_sha256`, and the runner compares those, derived from your `canonical`.

### 4.4 Request signatures (class CC-5; CR-PROTO-0008)

A *request* object is `{method, target_uri, headers: [[name, value], ...], body_hex}`. Header names
keep the spelling the vector gives; the order of the list is the order of the vector, after the
runner removed repeated identical spellings (section 5).

| op | input | result | compared |
| --- | --- | --- | --- |
| `request.content_digest` | `body_hex` | `{header}`: `sha-256=:<base64>:` | `header` |
| `request.verify_digest` | `header`; `body_hex` | `{valid}` | `valid` |
| `request.signature_base` | `method`, `target_uri`, `headers`, `covered` (array of component names), `params_tail` (text) | `{base}` | success: `base`; failure: code `FEDERATION_REQUEST_SIGNATURE_INVALID` without a `reason` |
| `request.sign` | `seed_hex`; `keyid`; `nonce`; `now_ms`; `request`; `options` `{profile?: "device"\|"relay", expires_in_sec?}` | `{signature_input, signature, content_digest}` | success: the three; failure: code `FEDERATION_REQUEST_SIGNATURE_INVALID` without a `reason` |
| `request.verify_sequence` | `keys`; `resolver_throws`; `preload_nonces`; optional `request_profile`; `steps` | `{steps: [step, ...]}` | each step, below |

`now_ms` may be a fractional number (floor it) or `null` (a clock that is not a finite number: the
request cannot be signed, answer `FEDERATION_REQUEST_SIGNATURE_INVALID`); `expires_in_sec` that is
negative, fractional or not a number is likewise unsignable (a JSON `null` stands for a JavaScript
`NaN`: the option was given and is not a whole number; an absent member means "not given",
CR-PROTO-0008 CRP-SIG-045a).

`request.verify_sequence` is one operation because verification is **stateful** (RS12 records the
nonce). The adapter creates a **fresh in-memory nonce store** for each call and processes the steps
in order against it:

* `keys`: object `keyid -> {public_key_hex, kind}` with `kind` `"device"` or `"peer_relay"`. A key
  whose `public_key_hex` is not 32 bytes counts as **unknown** (the resolver returns nothing).
* `resolver_throws`: array of key ids whose lookup **fails** (the resolver throws/errors); that is a
  rejection, not "unknown key".
* `preload_nonces`: array of `{keyid, nonce, expires_at_ms}` inserted into the store before step 0.
* `request_profile`: `"device"` or `"relay"`, the profile the verifier requires; absent: either.
* `steps`: array of `{request, now_ms}`; each is verified with `now_ms` as the clock.
* Nonce store semantics (CRP-SIG-062): `check_and_insert(keyid, nonce, now_ms, expires_at_ms)` is
  atomic; an entry with `expires_at_ms > now_ms` is live and makes the request a **replay**; an
  expired entry is replaced and the nonce accepted. The nonce is recorded only after the signature
  verified (CRP-SIG-061).

A step result is `{ok: true, keyid, kind, tag?}` (`kind` is `"device"` or `"peer_relay"`; `tag` is
present when the request carried one) or `{ok: false, code, outcome, reason?}` with
`code` `FEDERATION_REQUEST_SIGNATURE_INVALID`, `outcome` one of `invalid`, `stale`, `replayed`, and
`reason` the diagnostic slug of CRP-SIG-060 (for example `bad_signature`, `replay`, `unknown_key`).
The runner compares `keyid`, `kind` and `tag` on success and `reason`, `outcome` and `code` on
failure (a missing `reason` equals an expected absent one).

**Fail-closed target URIs (KD-14).** CR-PROTO-0008 supports a conservative subset of target URIs; the
TypeScript oracle accepts some URIs outside it. The vector of a case marked `uri_failclosed` records
the **TypeScript** verdict only (28 of the 38 `signature_base` cases record `ok: true`); the
fail-closed expectation is applied by the harness, by the rules below (CR-PROTO-0008 KD-14, CRP-SIG-070,
CRP-SIG-072). A request marked `uri_failclosed` may be refused by the implementation while the
signature base is built:

* `request.sign` and `request.signature_base`: the refusal `ok:false`, code
  `FEDERATION_REQUEST_SIGNATURE_INVALID`, **no `reason`**, is the documented verdict; lenient
  annotations also accept the TypeScript result.
* `request.verify_sequence`: when the TypeScript step succeeded, or failed with reason `bad_signature`
  or `replay`, a fail-closed implementation reports `{ok: false, code, outcome: "invalid"}` **without
  `reason`** (it never reached the check that would have produced one); for other reasons the
  TypeScript verdict is unchanged. Lenient annotations also accept the TypeScript step result.

### 4.5 Cycle matching (class CC-6a; CR-PROTO-0004)

| op | input | result | compared |
| --- | --- | --- | --- |
| `cycles.discover` | `now`; `edges` (array of edge objects); `options`; `clock` | `{suggestions, inputHash, stats}` | JSON equality of the whole result (no extra members) except `stats.durationMs` |
| `cycles.canonical_ring` | `legs` (array of edges) | `{ring}`: the legs in canonical order | the whole result (`{ring}`) |
| `cycles.cycle_key` | `legs` | `{key}` | the whole result (`{key}`) |

An edge is `{giverId, receiverId, inventoryItemId, listingCid, wantCid, receiverOfferingListingCid?,
valueMinor, currency, distanceBucket, wantCreatedAt}` (`valueMinor` is a decimal **string**).
`options` is the vector's object (`localPrincipal`, `lmax`, `expansionBudget`, `timeBudgetMs`,
`maxSuggestions`; each optional) and `now` is passed beside it. The result members are those of
CR-PROTO-0004 section 2.3 (`suggestions[].legs`, `cycleKey`, `score`, `inputHash`, `stats.nodes`,
`edges`, `expansions`, `cyclesFound`, `truncated`).

`clock` is a **scripted monotonic clock** the adapter must use for the time budget instead of the
real clock:

| descriptor | the n-th reading (n = 0, 1, ...) |
| --- | --- |
| `{"kind":"zero"}` | `0` |
| `{"kind":"tick","step":s}` | `s * n` |
| `{"kind":"list","values":[...]}` | `values[n]`, then the last value forever |
| `{"kind":"nan"}` / `{"kind":"infinity"}` | `NaN` / `+Infinity` (the engine must reject a non-finite first reading) |

Errors: a rejection is `ok:false` whose `error.code` is the **catalogue code** of the engine error
(`protocol/schemas/error-codes.json`, section `matching`, entries with `stage` `engine`), for
example `MUTINY_INVALID_NOW`, `MUTINY_GRAPH_TOO_LARGE`, `MUTINY_DUPLICATE_DIRECTED_EDGE`. The
vectors record the TypeScript error class and message; the runner maps them to the code through the
catalogue, so an adapter reports the code of its own error type. `edges` is always a literal array;
the runner expands the generator descriptions of the vector file (section 5).

### 4.6 Local matcher (class CC-6b; CR-PROTO-0005)

| op | input | result | compared |
| --- | --- | --- | --- |
| `local.match` | `criteria`; `candidates`; `options`; `cancelled` (boolean) | `{value: [{ownerId, listingId, revision, cid}, ...]}` | accept: `value` by JSON equality; reject: `error.code` |

`criteria`, `candidates` and `options` are passed through exactly as the vector gives them
(arbitrary JSON, including values of the wrong type: input validation is the point of the suite).
`cancelled: true` means the cancellation signal was already raised when the call started (the
vectors' `options.signal: "aborted"`; the `signal` member is removed from `options`). Rejections use
the four common codes `VALIDATION_FAILED`, `PAYLOAD_TOO_LARGE`, `CONFLICT_REVISION`,
`PRECONDITION_FAILED`. The Unicode rules (NFC, `Cc`/`Cf`, full lower-casing) follow the **Unicode
17.0 pin** of CRP-LOC-027; a runtime with another Unicode version may disagree on a few characters
(the Python reference does not on any current vector).

### 4.7 Constants (classes CC-3 and CC-5; CR-PROTO-0003 / 0008)

| op | input | result | compared |
| --- | --- | --- | --- |
| `constants.get` | `{}` | `{limits: {MAX_PROTOCOL_ENVELOPE_BYTES, MAX_PROTOCOL_ENVELOPE_DEPTH, MAX_EXT_BYTES, MAX_CRIT_ITEMS, REQUEST_WINDOW_SEC, NONCE_TTL_SEC, MAX_PAYLOAD_BYTES}, strings: {RELAY_REQUEST_TAG, ENVELOPE_FORMAT}}` | every member listed in `crypto/ts-constants.json` |
| `errors.describe` | `code` | `{status, retryable}` (HTTP status and retry hint of the catalogue entry) | `status`, `retryable` for each wire code of `common`, `federation_signature` and `security_signature` |

Both operations are called by **two suites** that read the same vector file (`crypto/ts-constants.json`)
and belong to different classes (CRP-VER-001 claims constants with the class that uses them):

| suite | class | `constants.get` members compared | `errors.describe` codes compared |
| --- | --- | --- | --- |
| `ts-constants` | CC-3 | `limits`: `MAX_PROTOCOL_ENVELOPE_BYTES`, `MAX_PROTOCOL_ENVELOPE_DEPTH`, `MAX_EXT_BYTES`, `MAX_CRIT_ITEMS`, `MAX_PAYLOAD_BYTES`; `strings`: `ENVELOPE_FORMAT` | every wire code of `common`, `federation_signature` and `security_signature` except `FEDERATION_REQUEST_SIGNATURE_INVALID` (28 codes) |
| `ts-constants-request` | CC-5 | `limits`: `REQUEST_WINDOW_SEC`, `NONCE_TTL_SEC`; `strings`: `RELAY_REQUEST_TAG` | `FEDERATION_REQUEST_SIGNATURE_INVALID` only |

An envelope-only implementation therefore passes `ts-constants` and fails `ts-constants-request`, and a
request-signature-only implementation the other way round. The operations and the JSON shapes are the
same for both; a vector member that neither suite owns makes the runner report an error instead of
skipping it. (`MAX_PAYLOAD_BYTES`, `ENVELOPE_FORMAT` and the `security_signature` group belong to the
security envelope of `packages/security`, which is not the CR-PROTO-0003 envelope; they are still
checked by `ts-constants`, a grouping this document does not change.)

An implementation that does not expose such an introspection API can still implement the two
operations in its adapter from the constants it hard-codes.

### 4.8 Chain rules (advisory suite `chain-order`; CR-PROTO-0003 CRP-ENV-070/071)

| op | input | result |
| --- | --- | --- |
| `chain.decide` | `envelope` (JSON text); `view`; `source`; `nowMs` | the decision object `{kind, ...}`; the envelope is verified under profile `portable` first |
| `chain.drain` | `head`; `bufferedEntries` | `{accepted, skippedDuplicates, forks, remaining, head}` (rows by `id`) |
| `chain.expired` | `bufferedEntries`; `nowMs`; optional `headSeq`, `headSeqByChain`, `lastObservedNowMs`, `heldOnForkIds` | `{released, remaining, fetch, fetchByChain, nextObservedNowMs}` |
| `chain.verify_chain` | `links` | `{segments, gaps, forks}` |

The whole result is compared, or for a rejection the whole `error` object
`{code, reason?, cap?, fields?}`. A vector case with a `rust` member is a documented divergence from
the TypeScript reference (`divergence` says why): either verdict passes, except that the in-process
SDK must give `rust`.

## 5. Translating vector cases

The runner does the translation, an adapter only sees the request. For a second runner or for
reading the vectors by hand:

* **Headers** (`rfc9421-differential`): the vector's header list is normalised the way the
  TypeScript oracle saw it, as a record: a name repeated with the *same spelling* overwrites the
  earlier value in place, spellings that differ only in case stay separate entries (so ambiguity
  detection is the implementation's job). The adapter receives the resulting ordered list.
* **Bodies** become `body_hex` (UTF-8 bytes of `body`, or `body_hex` as is).
* **Repeated text** in vectors (`payload_repeat`, `envelope_parts` with `repeat`/`times`) is expanded
  to the full string before sending; requests can be hundreds of kilobytes.
* **Graph descriptions** of `cycle-discovery.json`: `edges` is either a literal array or
  `{topology, template, extra?}`; the runner expands it to a literal array before sending. In every
  string member of `template`, `{g}` is replaced by the giver id and `{r}` by the receiver id;
  `extra` (literal edges) is appended. Topologies: `disjoint-pairs {count}`: for i in 0..count,
  `g<i>` -> `r<i>`; `circulant {nodes, offsets}`: for i in 0..nodes, for k in 1..=offsets,
  `c<i:04>` -> `c<(i+k) mod nodes:04>` (zero-padded to 4 digits); `lcg {seed, nodes, edges}`:
  `state = (state * 1664525 + 1013904223) mod 2^32` (u32 wrap), `random() = state / 2^32`;
  repeat `from = floor(random()*nodes)`, `to = floor(random()*nodes)` (two draws in this order),
  skip `from == to` and already seen `(from, to)` pairs, otherwise emit `p<from:04>` -> `p<to:04>`,
  until `edges` distinct edges exist. The rules are also in the header of
  `protocol/tools/vectorgen/mutiny/gen-cycle-vectors.mjs` and implemented in
  `protocol/conformance/reference-python/vector_harness.py` (`expand_edges`).
* **Cycle errors**: vector `expect.error` (`{type, message}`) is turned into the expected code with
  the error catalogue (`--catalog FILE` overrides its location).
* **Excluded cases**: a `rfc9421-differential` verify case marked `type_violation` (an input that is
  outside the protocol's types, such as a header value that is not text) is not sent; it is counted
  as skipped with the reason `excluded: type_violation` and does **not** void a claim.
* `unicode-text.json` (code point tables) has no operation: it is covered by the Rust crate test and
  the Python reference, not by this protocol.

## 6. Profiles and annotations

The protocol has two envelope profiles (CR-PROTO-0003 CRP-PRF-001..003): **`compat`** reproduces the TypeScript implementation
(including accepted legacy forms such as the V8-parsed `createdAt` variants of KD-07) and
**`portable`** is the strict, specification-only behaviour. Suites whose verdict depends on the
profile (`created-at-differential`, `envelope-golden`, `envelope-golden-sign`,
`envelope-differential`, `envelope-sign-differential`, `envelope-reasons`) are sent once per profile
with `"profile"` set; the others have no `profile` member and run once. Only the classes CC-3 and CC-4
depend on the profile (CRP-PRF-003): the codec, crypto, request-signature and matching suites contain no
profile-dependent expectation, and `--profile P` has no effect on them. `--profile P` restricts the
profiled suites to one profile.

Some vector cases carry **annotations** because the TypeScript oracle and the specification differ
on purpose, or because one input cannot be reproduced: `non_reproducible` (with a documented
`rust` verdict), `uri_failclosed`, `portable` overrides, legacy `createdAt` forms. The report counts
cases that matched only through an annotation as `annotated` (a subset of `passed`).

* **Strict annotations** (default for the in-process Rust SDK, `--strict-annotations`): the
  *documented* verdict is required.
* **Lenient annotations** (default for `--adapter`, `--lenient-annotations`): the documented verdict
  **or** the TypeScript verdict is accepted, because a new implementation may legitimately follow
  either. A claim states which one was used.

## 7. Conformance claims

CR-PROTO-0001 section 7 defines conformance classes. This section defines what a claim means in
terms of runs of this suite.

**Definition.** An implementation *conforms to class CC-n of CR-PROTO* (for CC-3 and CC-4: *under
profile P*) when a run with `--class CC-n` (`--profile P` for CC-3 and CC-4; or the equivalent explicit
`--suite` list) reports, for **every** suite the class needs, **zero failed cases, zero unsupported cases, at least one passed case and no
aborted suite**. Cases the vectors exclude themselves (`excluded:` reasons, section 5) do not count
against the claim. Suites that do not depend on a profile count for both profiles. The claim also
names the vector manifest (the `manifestSha256` of the report, the SHA-256 of `manifest.json`) and
whether annotations were strict or lenient. CRP-VER-001 (CR-PROTO-0001 section 7) fixes the wording:
a claim names the specification version, the wire version and the class, and for the classes that
depend on the envelope profile (CC-3 and CC-4 only) also the profile: `CR-PROTO/0.1 wire=1 class=CC-3
profile=portable` (or `profile=compat`); a CC-3 or CC-4 claim without a profile is not a claim
(CRP-PRF-003). The other classes carry none: `CR-PROTO/0.1 wire=1 class=CC-5`, and a profile written on
one has no meaning. A claim for CC-3, CC-4 or CC-5 (the classes with annotated vectors) SHOULD say
whether it reproduced the documented verdict (*strict*) or also accepted the TypeScript verdict
(*lenient*). The suite lists below are the machine-checkable form of CRP-VER-001 ("every vector whose `covers`
field cites those rules passes"); the normative text is the specification.

| class | suites a claim needs (dependencies included) |
| --- | --- |
| CC-1 Codec | `codec-differential`, `rfc8785` |
| CC-2 Crypto | `rfc8032`, `ed25519-strict`, `did-key` |
| CC-3 Envelope verifier (profile) | CC-1, CC-2, `ts-constants` (envelope constants), `created-at-differential`, `envelope-golden`, `envelope-differential` |
| CC-4 Envelope producer (profile) | CC-3, `envelope-golden-sign`, `envelope-sign-differential` |
| CC-5 Request signer/verifier | CC-2, `ts-constants-request` (request-signature constants), `rfc9421`, `rfc9421-differential` |
| CC-6a Cycle engine | `mutiny-cycle-discovery` |
| CC-6b Local matcher | `blindmatch-local-matcher` |
| CC-6c Intent lifecycle | no vectors (model-checked, `protocol/state-machines/`) |

The suite `envelope-reasons` is **advisory**: it checks the *Proposed* diagnostic slugs of
CR-PROTO-0002 section 7. It is not part of any class, is excluded from the default selection and
runs only with `--suite envelope-reasons` or `--suite all`.
The suite `chain-order` is advisory in the same way, while CRP-ENV-070/071 are Spec-only.

Example, a Go implementation claiming CC-3 under the portable profile:

```sh
cr-conformance run --adapter --class CC-3 --profile portable --json -- ./go-adapter > report.json
```

The claim is true if the command exits 0. Keep `report.json` with the claim.

## 8. Runner behaviour and exit status

* The vector files are verified against `protocol/test-vectors/manifest.json` (SHA-256 and size)
  **before** a case is read; a changed or unlisted file aborts the suite with the reason
  (`--skip-manifest-check` exists for development only and is recorded in the report).
* Per suite and profile the report has `total`, `passed`, `failed`, `skipped`, `unsupported` (a
  subset of `skipped`), `annotated` (a subset of `passed`), the first 25 failures with the case id
  and what differed, and `aborted` when the suite was abandoned. `total = passed + failed + skipped`
  counts the cases *attempted*; it can be lower than the vector's case count when a suite aborts.
* Exit status: **0** every selected suite passed; **1** at least one suite failed, had unsupported
  cases or aborted; **2** usage or environment error (unknown suite, vectors not found, adapter not
  startable or not answering `meta.hello`).
* `--json` prints one JSON document: `{tool, toolVersion, mode, implementation, vectorsDir,
  manifestSha256, ok, reports: [{suite, profile, advisory, total, passed, failed, skipped,
  unsupported, annotated, skipReasons, failures, failuresOmitted, aborted, elapsedMs}]}`.

## 9. Writing an adapter

1. Read lines from standard input until end of file; parse each as JSON.
2. Dispatch on `op`. Answer `meta.hello`. For an operation you do not implement answer
   `{"ok": false, "error": {"code": "ADAPTER_UNSUPPORTED"}}`.
3. Call your implementation. A rejection the protocol defines becomes `ok:false` with the code of
   the specification; anything unexpected becomes `ADAPTER_INTERNAL` with a `message`.
4. Print exactly one JSON line with the same `id` and flush.
5. Never write anything else to standard output.

```python
for line in sys.stdin:
    req = json.loads(line)
    try:
        out = {"id": req["id"], "ok": True, "result": HANDLERS[req["op"]](req["input"])}
    except Rejected as e:                       # a verdict defined by the protocol
        out = {"id": req["id"], "ok": False, "error": {"code": e.code}}
    except KeyError:
        out = {"id": req["id"], "ok": False, "error": {"code": "ADAPTER_UNSUPPORTED"}}
    print(json.dumps(out), flush=True)
```

Start with the smallest class that fits (CC-1, then CC-2) and run it with `--suite` to see the first
failing case id and what differed. Run `cr-conformance list` for the suites, their class, the vector
files and the specification they exercise. Do not edit the vectors; if a vector looks wrong, open an
issue with the case id: the vectors are pinned by hash and regenerated from the TypeScript oracle
(`protocol/tools/gen-manifest.mjs`, `protocol/tools/check-vector-drift.sh`).

Security: the runner executes the command it is given and feeds it synthetic data only. It does not
sandbox the adapter; run untrusted adapters in a container.
