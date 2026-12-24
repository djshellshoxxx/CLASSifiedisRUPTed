# @classrup/protocol-port

App-side **port** for the ClassRupted protocol. App code talks to `ProtocolPort`; implementation behind it
swaps from today's TypeScript (`packages/{federation,security}`) to the Rust SDK (WASM/bindings) with
**differential proof**, not trust.

> **Status: Both `legacy-ts` (temporary) and `rust-sdk-wasm` (`createRustSdkPort`) adapters are available.**
> `legacy-ts` remains the temporary TypeScript adapter (`TEMPORARY_ADAPTER.notSdkCompliance = true`, `info().sdkVersion === null`).
> `createRustSdkPort(bindings, options?)` wraps compiled `classrupted-wasm` (`sdk/rust/wasm`) via the isomorphic `RustSdkWasmBindings`
> contract (`RUST_SDK_ADAPTER_CONTRACT.notSdkCompliance = false`, `info().sdkVersion = "0.1.0"`) and passes `runConformance()`
> and `diffPorts(createLegacyTsPort(), rustSdkPort, corpus)` with 0 diffs while keeping `apps/pwa/src/protocol.ts` on its
> live `alpha-hex-cid` wire until OD-02 cutover.

## Layout

| File | What |
|---|---|
| `src/index.ts` | **The contract, and only the contract** (`@classrup/protocol-port`): port types, `PortErrorCode`, `createLegacyTsPort`, `TEMPORARY_ADAPTER`, `createRustSdkPort`, `RUST_SDK_ADAPTER_CONTRACT`, `RUST_SDK_DECLARED_DIVERGENCES`, `SDK_ERROR_MAP`. See "Entry points". |
| `src/testing.ts` | **The harness** (`@classrup/protocol-port/testing`): conformance, differential, mutants, corpus shapes, unpinned behaviours. Tests and CI gates only. |
| `src/port.ts` | `ProtocolPort` interface + `PortResult`/`PortError`/`PortVerifiedEnvelope`. Imports nothing from impl packages. |
| `src/errors.ts` | `PortErrorCode`, `PORT_ERROR_MEANING`, `LEGACY_CODE_MAP`, `mapLegacyCode`, `CODE_DIVERGENCES`. |
| `src/adapters/legacy-ts.ts` | `createLegacyTsPort()`, `TEMPORARY_ADAPTER` (temporary TypeScript adapter). |
| `src/adapters/rust-sdk.ts` | `createRustSdkPort()`, `RUST_SDK_ADAPTER_CONTRACT`, `RUST_SDK_DECLARED_DIVERGENCES`, `SDK_ERROR_MAP`, `RustSdkWasmBindings` (isomorphic Rust SDK WASM adapter). |
| `src/adapters/snapshot.ts` | The one-pass own-descriptor snapshot both adapters validate AND serialise from (see "One snapshot"). |
| `src/conformance.ts` | `runConformance(port, corpus, options?)`: 318 cases against the committed corpus, returns data (incl. `corpusDigest`), never throws. `options.only` = case-name prefixes (mutation tests only; a gate passes no options), `options.expectedCorpusDigest` pins the corpus. |
| `src/differential.ts` | `diffPorts(a, b, corpus, options?)` / `diffPortsReport`: identical inputs, compare outputs (319 comparisons). `options.ops` / `options.only` narrow the set (harness tests only; a gate passes no options). |
| `src/mutants.ts` | `PORT_MUTANTS`: 53 deliberately broken ports (10 `visibleToDiff:false`; the count is pinned exactly in `conformance.test.ts`); prove the suite bites. Non-strict-verify mutants use the pure-JS textbook oracle (or the strict-minus-one oracle built on it), never the host engine. `EQUIVALENT_PORT_MUTANTS`: relaxations proven undetectable on purpose. |
| `src/vectors.ts`, `vectors-base.ts`, `vectors-forgery.ts`, `vectors-boundary.ts` | One vector source for conformance (asserts) and diff (compares). Forged-signature vectors, ext/size/did-syntax/impersonation pins. |
| `src/unpinned.ts` | `UNPINNED_LEGACY_BEHAVIOURS`: legacy laxness that is deliberately NOT contract (data, not hidden). |
| `src/corpus.ts` | `ConformanceCorpus` shape. Caller loads JSON (no fs here: ADR-0016 isomorphic core). |
| `src/oracles/*.ts` | **Independent test oracles.** Line 1 of each file: `// independent test oracle: intentionally not shared with production code`. See "No protocol primitive lives here". |

### Entry points

`package.json` exports exactly two paths and declares `"sideEffects": false`:

| Import | Contains | For |
|---|---|---|
| `@classrup/protocol-port` | port types, `PORT_ERROR_CODES`, `PORT_ERROR_MEANING`, `LEGACY_CODE_MAP`, `mapLegacyCode`, `CODE_DIVERGENCES`, `portOk`/`portErr`, `createLegacyTsPort`, `TEMPORARY_ADAPTER`, `createRustSdkPort`, `RUST_SDK_ADAPTER_CONTRACT`, `RUST_SDK_DECLARED_DIVERGENCES`, `SDK_ERROR_MAP` | app code, composition roots |
| `@classrup/protocol-port/testing` | `runConformance`, `diffPorts`, `diffPortsReport`, `PORT_MUTANTS`, `COMMITTED_CORPUS_DIGEST`, `AREA_MIN_CASES`, `UNPINNED_LEGACY_BEHAVIOURS`, corpus types | tests, CI gates, SDK adapter authors |

Conformance, differential, mutants, vectors and oracles used to be re-exported from the root barrel, so an app importing
`createLegacyTsPort` also pulled the forgery maths and the test oracles into its bundle (and a bundler had to prove they were
side-effect free). They are now unreachable from the root: `src/layout.test.ts` walks the relative imports of `src/index.ts` and
fails if anything under `src/oracles/` or any harness file is reachable, pins the exact reachable set
(`adapters/legacy-ts.ts`, `adapters/rust-sdk.ts`, `adapters/snapshot.ts`, `errors.ts`, `index.ts`, `port.ts`) and the root export list, and checks the
`exports`/`sideEffects` fields. `tools/contracts/port-barrel.mjs` is the structural CI gate for the same rule.

Layer 3 in `tools/deps/deps.mjs` (above federation=2, security=1, kernel=0). Deps: federation, security, kernel only.

### Layering: who may import this package

`deps.mjs` rejects an import whose target layer is >= the importer's layer. This package is layer 3, so the other layer-3
packages (`bazaar`, `mutiny`, `services`, `auctions`, `rentals`, `blindmatch`) **cannot import it**; today only layer >= 4
(`vault`) and `apps/pwa` (not scanned) can. That is intended, not a bug: **inject** the port from the composition root.
A lower-layer package declares the minimal structural type it needs (for example `Pick<ProtocolPort, 'verifyEnvelope'>`,
copied or re-declared locally; `port.ts` itself imports no implementation package, so SDK adapters implement it unchanged)
and receives an instance as a constructor/factory argument from the vault or the PWA, which builds it with
`createLegacyTsPort()` today and the Rust adapter later. Today the only consumer is `apps/pwa/src/protocol-port-wire.ts` (the adapter seam), and it is off by default for live data: the PWA still verifies its hex-CID envelopes directly, so `apps/pwa/src/protocol.ts` (the live binding) does not import this package.

### Known design debt (pending architecture decision)

The **contract** (the `ProtocolPort` types, `PortResult`/`PortError`, `PortErrorCode`, `PortVerifiedEnvelope`, the envelope
draft/signed types) lives in a **layer-3** package, but it is the thing every domain package would have to name. A layer-3
domain package (`bazaar`, `mutiny`, `services`, `auctions`, `rentals`, `blindmatch`) cannot import a layer-3 package, so
today each of them would re-declare the structural types it needs (the `Pick<ProtocolPort, ...>` workaround above), and those
copies can drift from the real contract with no compiler to notice.

The structural fix is to move the contract types and error codes (`port.ts`, `errors.ts`; they import no implementation
package) into a package at **layer <= 1**, leaving `legacy-ts` and the harness here at layer 3. That is a **pending
architecture decision, not done here**: it changes `tools/deps/deps.mjs` layering, package names and the import paths of
every adapter, so it needs an owner and an ADR. Until then the workaround above stands, and the root barrel is kept
contract-only (see "Entry points") so that the later move is a re-export, not a rewrite.

## Interface contract

All methods `async` (WASM-friendly). **Protocol failures are values**: `{ok:true,value}` or
`{ok:false,error:{code,message,cause?}}`. A *rejected promise* = adapter defect (conformance records it as failure).
App code branches on `error.code` (`PortErrorCode`) only. `message`/`cause` are debug text, never compared, never
contain key material.

| Method | Result | Notes |
|---|---|---|
| `info()` | `{implementation, protocolVersion:1, sdkVersion: string\|null}` | legacy: `'legacy-ts'`, `null` |
| `canonicalize(value)` | `PortResult<Uint8Array>` | RFC 8785 JCS. A value outside the JSON domain => `PORT_CANONICALIZATION_FAILED`; depth > 32 => `PORT_LIMIT_EXCEEDED` |
| `sha256Base64url(bytes)` | `PortResult<string>` | 43 chars unpadded |
| `cidOf(envelope)` | `PortResult<string>` | `sha256-`+b64url(SHA-256(JCS(env minus TOP-LEVEL sig,cid))); top-level `cid`/`sig` in the input ignored, same-named members nested in `payload`/`ext` are content; unknown members ARE hashed; an own `__proto__` member is refused |
| `didKeyEncode(pub32)` / `didKeyDecode(did)` | `PortResult<string>` / `PortResult<Uint8Array>` | Ed25519 did:key only, exact syntax (multibase `z` only, no fragment, `/path`, `?query`, whitespace, other-case prefix) |
| `signEnvelope(draft, secretKey32)` | `PortResult<SignedEnvelope>` | deterministic; `ext.signerKey` picks device key; every member but `ext` is REQUIRED (nothing defaulted) and signed exactly as given (no trim, no normalisation); never mutates `draft`/`secretKey`; the result is a **deep-frozen** copy that shares no objects with `draft` |
| `verifyEnvelope(raw, {understoodExt?})` | `PortResult<PortVerifiedEnvelope>` = `{cid,author,signerKey,signerIsAuthor,envelope}` | `raw` = strict JSON text or its UTF-8 bytes. `envelope` is the verified content: the parsed wire, deep-copied and **deep-frozen** (the whole result is frozen). Use it; never re-parse `raw` |

### Security: `author` is a CLAIM unless `signerIsAuthor`

`verifyEnvelope` returning `ok` proves one thing: **the key named by `signerKey` signed exactly these bytes.** It does **not**
prove that `author` wrote them. Any key can sign an envelope with `author = <victim did>` and
`ext.signerKey = <attacker did>`; verification succeeds and returns `author = victim`. The port resolves no device->principal
delegations (CTR-FED-001 FED-7 only says `ext.signerKey` names the signing device key).

- `PortVerifiedEnvelope.signerIsAuthor === (signerKey === author)`. When `true`, the author's own key signed it and `author` is
  authenticated by the signature alone.
- When `false`, treat `author` as **unauthenticated** until *you* verify a delegation from `signerKey` to `author`.
- Pinned: conformance case `verify/impersonation/author-claim-not-authenticated` (another key signs with the root did as
  `author`: verify is `ok`, `signerIsAuthor` is `false`); mutant `verify-signer-is-author-always-true` must fail it.
  The other direction is pinned too: `verify/signer-key-equals-author` (`ext.signerKey` present and naming the author: `signerIsAuthor`
  is `true`; mutant `verify-signer-is-author-false-when-signer-key-present`), and every successful verify vector is checked for
  `signerIsAuthor === (signerKey === author)` (mutant `verify-signer-key-reports-author`). All of these go through the SIGN path.

### `signEnvelope` signs with whatever key it is given (cross-key behaviour)

`signEnvelope(draft, secretKey)` does **not** check that `secretKey` belongs to `draft.author` or to `draft.ext.signerKey`. The
port has no `publicKeyOf`, and none is added: no test needs one. Signing `author = A` with key `B` succeeds and yields an envelope
that `verifyEnvelope` then rejects with `PORT_SIGNATURE_INVALID` (pinned by `rfc8032/cross-key` and in `legacy-ts.test.ts`). Callers
that need "this key is that author" check it themselves before signing (derive the did from the key with `didKeyEncode`).

### `payload`: required to sign, not required to verify

`signEnvelope` requires `payload` (a draft without it is `PORT_ENVELOPE_INVALID`: `sign/reject/missing-payload`). `verifyEnvelope` does
**not** check that the wire has one: a payload-less envelope whose cid and signature cover exactly its bytes verifies `ok`. CTR-FED-001
does not say whether `payload` is optional, so the port documents the asymmetry rather than pick a side; it is pinned in
`adapters/legacy-ts.test.ts` and an SDK must match it until the CTR owner decides (the safe direction later is the stricter one: reject).

### Deviation from the brief (why)
`canonicalize` and `sha256Base64url` return `PortResult<…>`, not bare `Uint8Array`/`string`. Reason: repo reality.
`canonicalizeBytes` **throws** on non-JSON input; "never throw for protocol failures" + "non-canonical input rejected"
need a value channel for the rejection. Uniform shape also fits WASM (traps become `PORT_INTERNAL`, not exceptions).

### Contract pins (from legacy behaviour; change only by explicit decision)
- `verifyEnvelope` check order: strict parse/limits (262144 B, depth 32, no dup keys, no lone surrogate, no non-finite) -> `ext` rules ->
  **reserved member** (an own top-level `__proto__`: `PORT_ENVELOPE_INVALID`) -> `v` -> structure -> author/`ext.signerKey` did ->
  `sig` format (unpadded b64url, 64 B) -> `cid` -> Ed25519 **strict** verify.
  So `v:2` with stale cid is `PORT_UNSUPPORTED_VERSION`, bad author did is `PORT_DID_UNSUPPORTED` even if cid also wrong, and
  a bad `ext` beats a bad version (`verify/order/ext-before-version`).
- **Own `__proto__` member: refused everywhere** (`tamper/proto-member-unsigned/*`, `sign/reject/proto-member`, `cid/reject/proto-member`). JSON.parse
  makes it an own data property; a plain JS copy (`copy[k] = v`) turns it into a prototype assignment and DROPS it from the cid and signed
  bytes, so an envelope could verify over different bytes than the app then sees. The adapter rejects it before federation sees it; the
  durable fix belongs upstream (see "Interface requests"). An SDK must reject it too, or the two ports diverge on such a wire.
- JSON whitespace is exactly SP, HT, LF, CR: NBSP, VT, FF and U+FEFF in front of a string wire are `PORT_NOT_CANONICAL` (`verify/strict/whitespace-*`,
  `verify/strict/bom-string`; mutant `verify-trims-unicode-whitespace`), ASCII padding is fine (`verify/whitespace-ascii-padded`). A BOM at the start of
  **bytes** is NOT pinned (legacy decodes it away, see "Interface requests").
- `ext.crit` is checked as **ALL** members, by **exact** match: every critical member must appear in `understoodExt` verbatim (case-sensitive,
  whole string, no prefix/superstring/trim), an empty `understoodExt` understands nothing, order and extra entries are irrelevant
  (`verify/ext-crit-partially-understood[-reversed]`, `-all-understood`, `-understood-case-differs|prefix|superstring|padded`,
  `-empty-understood-list`; one mutant per way to get it wrong).
- Wire form need not be canonical: key order and whitespace are irrelevant (JCS applied on parsed value). What is rejected
  is *non-canonicalizable* input, not *non-canonical-looking* input.
- **Strict verify** = RFC 8032 cofactorless equation PLUS: `S < L` (malleable `S+L` rejected), canonical point encodings,
  and **small-order or mixed-order keys and small-order or mixed-order `R` rejected**. The contracts do not state this; it is
  pinned from `@classrup/security` `ed25519VerifyStrict` and enforced by the forged-signature vectors (below). An SDK whose
  "strict" mode only rejects small-order points (no torsion/mixed-order check) will differ on `tamper/mixed-order/*`.
- `ext` (CTR-FED-001 ext rules): must be a plain object, canonical size <= 4096 B, `crit` is 1..16 distinct non-empty strings, each
  present in `ext` and listed in `understoodExt`. A violation found **while verifying** is `PORT_EXT_REJECTED`; the same
  violation in a draft being **signed** is the caller's bug: `PORT_INVALID_INPUT`.
- `signEnvelope` draft: only `v,type,author,createdAt,seq,prev,payload,ext` exist and **all but `ext` are required** (`sign/reject/missing-*`: a draft is never
  completed with defaults). **Any other top-level key is rejected with `PORT_ENVELOPE_INVALID`** (never silently dropped from the signed bytes). A
  non-JSON-domain value anywhere in `payload` (NaN, Date, accessor, cycle, class instance) is `PORT_CANONICALIZATION_FAILED`; nesting beyond 32 or a
  signed size beyond 262144 B is `PORT_LIMIT_EXCEEDED`. `verify` ACCEPTS unknown top-level members when cid and signature cover them (JCS covers the whole
  envelope): `verify/unknown-top-level-field-signed`.
- Members are signed **exactly as given**: no trim of `type`, no rewrite of `createdAt` (`sign/accept/type-with-spaces`, `sign/accept/createdAt-*`; mutants
  `sign-trims-type`, `sign-normalizes-created-at`). The runner compares every signed member of every accepted sign vector with its draft.
- Bad key length/type (incl. a 64-byte `seed||public` secret: `sign/reject/secret-64-bytes`) => `PORT_INVALID_INPUT`; `v!=1` => `PORT_UNSUPPORTED_VERSION`;
  bad seq/type/createdAt/prev/author/missing member => `PORT_ENVELOPE_INVALID`.
- Sizes: a signed envelope is <= 262144 B **including** the `,"sig":"<86 chars>"` overhead (+95 B): `sign/accept/max-size-exact`,
  `sign/reject/max-size-plus-1`, `verify/boundary/max-size-exact`, `verify/strict/oversize-plus-1`.
- `createdAt`: RFC 3339 forms (`Z`, `+hh:mm`, with or without fractional seconds) accepted; empty/non-string rejected. `seq`: integer
  >= 1, `2^53-1` accepted, 0/negative/fraction/string rejected. `prev`: `null` or a string, anything else rejected.
- Mistyped arguments (non-bytes, non-string, a `number[]` for bytes) => `PORT_INVALID_INPUT`, never a throw.
- **Results are deep-frozen** (`sign/result-deep-frozen`, `verify/result-envelope-detached`; mutants `sign-result-not-frozen`,
  `verify-envelope-unfrozen-copy`, `verify-envelope-shared-object`, `verify-envelope-content-tampered`): a caller cannot edit what was signed or what
  was verified, and two verifies of one wire return distinct objects.
- **Never mutates inputs, never aliases outputs** (conformance, mutants `visibleToDiff:false`): `secretKey`, raw wire bytes,
  `publicKey`, sha256 input bytes and the draft stay byte-identical; two `canonicalize`/`didKeyDecode` calls return distinct buffers.

### Deliberately NOT pinned (`UNPINNED_LEGACY_BEHAVIOURS`)
Legacy accepts `createdAt` anything `Date.parse` accepts (`'1'`, `'2026'`, `'2026-11-04'`, RFC 2822: engine-dependent, not RFC 3339),
`prev` any string (`'garbage'`, `''`; chain validation is outside the port), `seq` above `2^53-1`. No vector depends on these, so a stricter
SDK passes conformance; apps must emit RFC 3339 / `sha256-<43>` / safe integers. `adapters/legacy-ts.test.ts` characterizes them.

## Forged-signature vectors (why the suite cannot false-pass a non-strict verifier)

A verifier that falls back to a non-strict Ed25519 (the engine's WebCrypto/OpenSSL verify is what the alpha envelope used before the P1 fix)
accepts universal forgeries yet passes every honest-envelope case. **The reference for "non-strict" is the pure-JS textbook verifier in
`src/oracles/ed25519-textbook.ts`, not the host engine**: engine behaviour differs by Node build (observed: Node 22.23.5 accepts the identity-key
and small-order-R forgeries, Node 24.22.3 rejects them but still accepts the mixed-order key wire; both report OpenSSL 3.5.9), so no TEST ASSERTION consults it.

**One adapter-side dependency remains, by design of the finding it pins (IR-012, matrix DIV-01).** The verdict of the legacy adapter on
`tamper/mixed-order/r-pinned-wire` (honest prime-order key, R = rB + T8) comes from the federation verifier's WebCrypto leg, because
`ed25519VerifyStrictAsync` alone does not reject a mixed-order R in pure JS. Both CI Node builds use a cofactorless OpenSSL engine, so the adapter rejects it. On
a cofactored (ZIP-215-style) engine the legacy adapter would return `ok` and conformance FAILS on that one vector. That failure is the detector doing its job,
not a flaky test; the fix is the IR-012 change in `@classrup/security` (reject a torsion component of R in pure JS). The key-pinned wire and the identity-key
forgery are rejected in pure JS and do not depend on the engine.
`vectors-forgery.ts` adds, all expecting `PORT_SIGNATURE_INVALID` (cid correct and did decodable, so only the signature check can reject):

| Case prefix | Shape |
|---|---|
| `tamper/small-order-key/<8 canonical>` | author = did of each of the 8 canonical small-order encodings, `sig = R(identity) \|\| S(0)`; a nonce is **ground** (deterministic) until `[k]A = identity` so a textbook verifier genuinely accepts |
| `tamper/small-order-key/noncanonical-*` | identity with sign bit set; `y = p+1` alias |
| `tamper/small-order-r/own-key-identity-r` | honest golden key, `R` = identity encoding, `S = k*a mod L` |
| `tamper/mixed-order/{key,r}-pinned-wire` | pinned wires: `A = P + T8` (any cofactorless verifier accepts); `R = rB + T8` (only cofactored / ZIP-215 verifiers accept) |
| `tamper/alpha-bound-control/*` | the two alpha-envelope shapes copied from `packages/federation/src/envelope.test.ts`; message-bound negative controls |

The three message-independent alpha shapes (identity-class keys, `SIG_IDENTITY_R_ZERO_S`) are the same keys as the first rows;
`vectors.test.ts` proves the copied constants equal the derived ones. Each vector is validated in `vectors.test.ts` by the textbook oracle
(it ACCEPTS the forgery: cofactorless for all but `r-pinned-wire`, which only the cofactored equation accepts), by point math (small-order keys
have exactly the recorded order; the pinned wires carry a torsion component), by `@classrup/security` strict verify (REJECTS) and by the port
(`PORT_SIGNATURE_INVALID`). The corpus must carry `rfc8032.smallOrderPublicKeys` (the 8 keys, set-equal to the pinned list): a corpus without it
fails `corpus/shape`, never skips.

### Non-strict reference and mutants (engine-free)

`src/oracles/ed25519-textbook.ts` is a BigInt/SHA-512 verifier of the RFC 8032 group equation with lenient point decoding and no torsion policy
(S < L is kept: it is RFC-mandated). It is itself validated in `oracles.test.ts` against the RFC 8032 vectors, the strict production verifier
on honest/tampered signatures, its own curve algebra (`[L]B = identity`, orders of the 8 small-order points) and the closed-form
`identityForgeryHolds` predicate. Mutants built on it accept the same forgeries on EVERY Node build:

| Mutant | Reference verifier | Accepts (so conformance must fail) |
|---|---|---|
| `verify-nonstrict-textbook` | cofactorless `[S]B == R + [k]A` | 10 `small-order-key/*`, `small-order-r/own-key-identity-r`, `mixed-order/key-pinned-wire` (12) |
| `verify-nonstrict-cofactored` | ZIP-215 `[8][S]B == [8]R + [8][k]A` | the 12 above plus `mixed-order/r-pinned-wire` (13) |
| `verify-accepts-identity-key-forgery` | none (byte compare, no point math) | only the canonical identity-key vector `small-order-key/01000000..00000000` |

#### Strict-minus-one mutants: one verification property at a time

The two textbook mutants above drop every strictness property at once, so they cannot say which single check a suite needs. The oracle
`src/oracles/ed25519-variants.ts` (validated in `ed25519-variants.test.ts`) is built ON the textbook oracle (no second copy of the point math):
it rejects S >= L, small-order keys and R, mixed-order keys and R and non-canonical encodings, and a `VerifyRelaxation` switches off ONE of those
(or switches to the cofactored equation). Small-order keys and R are never relaxed, so these mutants stay vulnerable to one forgery shape only:

| Mutant | Relaxation | Accepts (so conformance must fail) |
|---|---|---|
| `verify-cofactored-accepts-mixed-order-r` | cofactored equation + mixed-order R tolerated | only `tamper/mixed-order/r-pinned-wire` |
| `verify-no-scalar-bound-check` | S >= L accepted (reduced mod L) | only `tamper/sig-malleable-S-plus-L` (the textbook mutants keep S < L, so they are blind to it) |
| `verify-no-torsion-check` | no mixed-order check on key or R, cofactorless | only `tamper/mixed-order/key-pinned-wire` (its torsion-cancelling R is itself mixed-order, so key AND R must be tolerated) |

`ed25519-variants.test.ts` pins the oracle three ways. (1) With no relaxation it agrees with `ed25519VerifyStrict` on honest, bit-flipped,
wrong-key and wrong-message inputs. (2) Small-order rejection is exercised by real forgeries that the textbook oracle ACCEPTS: for each of the 10
small-order keys (8 canonical + 2 non-canonical identity) `R = [a]B`, `S = a`, and a message ground until the challenge `k % 8 == 0` makes
`[k]A` the identity; and, for each of the 7 non-identity small-order points as R under an honest key, `S = k*a mod L` under the cofactored equation.
The variant oracle rejects all of them with no relaxation, with each single relaxation and with all relaxations on. (3) With the torsion and
canonical checks off, it agrees exactly with the textbook oracle (cofactorless and cofactored) on every input that contains no small-order point.

#### Equivalent mutant: lenient point decoding

`verify-lenient-point-decoding` (`EQUIVALENT_PORT_MUTANTS`, not in `PORT_MUTANTS`) relaxes the canonical-encoding property alone. It survives the whole
conformance suite and every diff on purpose: every non-canonical alias of a point (`y + p < 2^255`, i.e. y in 0..18, or the x = 0 sign-bit twin) decodes to a
small-order or mixed-order point, never a prime-order one, so a verifier that keeps the small-order and mixed-order checks rejects every alias anyway
(`ed25519-variants.test.ts` enumerates them). The argument assumes the small-order check runs on the DECODED point. A verifier that blocklists the 8
canonical byte strings instead would accept the two non-canonical identity keys; `tamper/small-order-key/noncanonical-*` catch that, and the test asserts
those two encodings are not in the 8-string list, so the note cannot go stale.

`oracles.test.ts` ends with ONE informational engine probe (`console.info`): which forged vectors this host's WebCrypto accepts, next to the
textbook / cofactored / strict columns. It documents the Node build the suite ran on (visible with `vitest run --silent=false`); its only assertion is that the probe ran.

## Error codes and the legacy mapping

`PORT_SIGNATURE_INVALID | PORT_NOT_CANONICAL | PORT_CANONICALIZATION_FAILED | PORT_ENVELOPE_INVALID | PORT_LIMIT_EXCEEDED | PORT_CID_MISMATCH | PORT_UNSUPPORTED_VERSION | PORT_DID_UNSUPPORTED | PORT_EXT_REJECTED | PORT_INVALID_INPUT | PORT_INTERNAL`

`PORT_ERROR_MEANING` (in `errors.ts`, exported from the root) is the one-sentence meaning of each code; `errors.test.ts` pins that every code has a
row and no two share a meaning. The old catch-all `PORT_NOT_CANONICAL` (which used to mean "bad JSON", "non-JSON value", "missing field", "too big" and
"too deep" all at once) is split into four codes that answer four different questions:

| Code | Question | Typical source |
|---|---|---|
| `PORT_NOT_CANONICAL` | Is this wire **text/bytes** strict JSON? | `verifyEnvelope(raw)`: syntax error, duplicate key, invalid UTF-8, lone surrogate, non-finite number, trailing garbage |
| `PORT_CANONICALIZATION_FAILED` | Can this in-memory **value** be written as canonical JSON? | `canonicalize`, `cidOf`, `signEnvelope`: `undefined`, NaN, Date, cycle, accessor, class instance, symbol key, sparse array |
| `PORT_ENVELOPE_INVALID` | Is this a well-formed **envelope**? | missing/ill-typed/out-of-range member, unknown or reserved (`__proto__`) member, valid JSON that is not an object |
| `PORT_LIMIT_EXCEEDED` | Is it **too big or too deep**? | signed envelope > 262144 B (signature overhead included), nesting > 32 |

- A **whole argument of the wrong type** is uniformly `PORT_INVALID_INPUT` (`didKeyDecode(5)`, `verifyEnvelope(123)`, `signEnvelope(d, 'k')`,
  `cidOf('abc')`, `cidOf([])`, `signEnvelope([], k)`); a right-typed argument with unusable *content* gets the structural code above.
- `PORT_INVALID_INPUT` is **caller bug only** (mistyped argument, bad key length, ext rule violated in a draft being signed). It is never
  produced from wire data.
- `PORT_EXT_REJECTED` is the **wire-side** ext verdict (ext not an object, > 4096 B, bad/unknown/missing `ext.crit`): hostile or newer-peer
  input, not a local bug, so do not alert/retry as if your code were wrong.
- `PORT_INTERNAL` = adapter defect, thrown exception, unmapped legacy code, upstream drift (an unrecognized JCS error text), a failed crypto
  self-check or a replaced crypto hook (see "Crypto-hook gate"): never a verdict.

`LEGACY_CODE_MAP` is an explicit table (drift-guarded: a new upstream `FED_*`/`FEDERATION_*`/`SECURITY_*` code with no row fails `errors.test.ts`).
Unknown legacy code => `PORT_INTERNAL` (fail closed, never a protocol verdict). The adapter's catch blocks are narrowed the same way:
only the known `Error` texts of legacy JCS are canonicalization verdicts; `RangeError`/`TypeError`/unknown text => `PORT_INTERNAL` (`classifyThrow`).
Legacy overloads `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE` for all four questions above; its row maps to `PORT_ENVELOPE_INVALID` by default and carries
`refinedTo: ['PORT_NOT_CANONICAL','PORT_CANONICALIZATION_FAILED','PORT_LIMIT_EXCEEDED']`, the codes the adapter may report instead after it classified the
failure from context. `mapLegacyCode` itself stays a pure lookup of the default.

**Divergence, not hidden (`CODE_DIVERGENCES`):** *two codes for one failure.*
`FED_SIGNATURE_INVALID` (federation) = `SECURITY_SIGNATURE_INVALID` (security) = `FEDERATION_REQUEST_SIGNATURE_INVALID` (HTTP) -> one `PORT_SIGNATURE_INVALID`.
`FEDERATION_CID_MISMATCH` = `SECURITY_PAYLOAD_HASH_MISMATCH`.
Also the reverse: legacy overloads one code for several failures (`FED_SIGNATURE_INVALID` also = malformed sig + bad key length, which the port still
collapses into `PORT_SIGNATURE_INVALID`; `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE` = the four questions above, which the port now splits).
Security trust verdicts (`SECURITY_CONTEXT_MISMATCH`, `SIGNER_UNKNOWN`, `BINDING_MISMATCH`, `KEY_REVOKED`) are out of port scope -> `PORT_INTERNAL`.

## What the legacy adapter wraps, and what it does not

Wraps **only** `packages/federation/src/protocol/signatures/envelope.ts` (CTR-FED-001, `sha256-`+base64url cid,
strict Ed25519), imported through the `@classrup/federation` barrel (which re-exports the `@classrup/security` primitives). It does **not** cover:

- `federation/src/envelope.ts` (alpha envelope: hex cid). Its verify now uses the same **strict** Ed25519 policy (P1 fix: noble strict
  verify, no raw engine verify), but the signed bytes and cid encoding differ, so it is a different format. **apps/pwa still uses that one**, not this port.
  Three envelope formats + two cid encodings coexist; the port deliberately picks the CTR-FED-001 one.
- `security/.../signatures/envelope.ts` (`payloadHash` format), RFC 9421 request signing, nonce store, seq/prev chain
  validation, tombstones, key resolution/revocation. Not part of this port yet.

### One snapshot: validate and serialise the SAME bytes (TOCTOU)

`signProtocolEnvelope` deep-freezes `draft.payload` and `ext` members **in place**, and legacy validates a value and then serialises it
in a second pass, so an object that answers differently on the second read (a `Proxy`, a getter, a `toJSON`) could pass validation and
sign different bytes. The adapter therefore takes **one structured snapshot** (`src/adapters/snapshot.ts`) and hands federation only the copy:
`Object.getPrototypeOf` once, `Reflect.ownKeys` once per object, `getOwnPropertyDescriptor` once per key; `get` is never invoked, accessors never
run, copies are built with `defineProperty`. A draft with unknown top-level keys, a reserved `__proto__`, an accessor, a symbol key, a sparse or decorated
array, a cycle, a class instance or a depth > 32 is refused before any signing. The same snapshot feeds `canonicalize`, `cidOf` and `signEnvelope`, and
`verifyEnvelope` snapshots `understoodExt` once and verifies the very object it parsed. Tested with a `Proxy` whose answers change between reads
(`adapters/legacy-ts.test.ts`: the old code signed the proxy's second answer); conformance: `sign/does-not-mutate-input`,
`sign/does-not-mutate-input-with-extra-nonjson-key`, `sign/output-not-aliased`; mutant `sign-freezes-caller-input`.

### Crypto-hook gate: `federationCryptoOps` is global and mutable
Legacy verification calls the functions on the exported, **non-frozen** `federationCryptoOps` object in
`packages/federation/src/protocol/signatures/envelope.ts` ("hook surface for tests"). Any module in the same bundle can replace one
(`federationCryptoOps.ed25519VerifyStrictAsync = async () => true`) and neuter signature verification process-wide. The adapter cannot freeze
someone else's object, so it **fails closed** instead:

1. `createLegacyTsPort()` snapshots the function references it depends on (`sha256`, `sha256Base64url`, `ed25519Sign`, `ed25519VerifyStrictAsync`).
2. On first use of a port it runs a known-answer self-check through those references: an RFC 8032 signature and SHA-256("abc") must come out right,
   an honest signature must verify, and the **identity-key forgery** (R = identity, S = 0 under the identity key, valid for any message) must be rejected by the
   strict path. The forgery verdict does not depend on the host engine (the strict verifier rejects small-order keys before any engine call).
3. Right before every `cidOf`/`signEnvelope`/`verifyEnvelope` it compares the live hooks with the snapshot (synchronously, no `await` in between).

Any mismatch or failed check returns `PORT_INTERNAL` with a message naming the cause, for every operation that reaches legacy crypto; the
tests tamper with `federationCryptoOps` and restore it in `finally`. Limits, stated: the adapter can only **detect** a replaced hook, not make
federation use its snapshot, and a hook replaced and restored between two calls is invisible. The durable fix is still upstream: freeze the object
or move the hook behind a test-only entry (see "Interface requests").

### Interface requests (not fixable inside `packages/protocol-port`)
- **federation**: freeze `federationCryptoOps` (or move it behind a test-only entry). The adapter fails closed meanwhile.
- **federation (fixed for IR-014 / KD-56)**: `parseStrictRaw`, `prepareProtocolVerification`, `cidOf`, and `signProtocolEnvelope` now reject an own top-level `__proto__` (`FEDERATION_ENVELOPE_NOT_CANONICALIZABLE`, `reason: 'reserved_member'`), and `prepareProtocolVerification` builds `unsignedBody` with `Object.create(null)`. The adapter keeps its pre-check as defense in depth.
- **federation / CTR-FED-001 owner**: is `payload` required on verify? The CTR is silent; the port pins the sign/verify asymmetry (above).
- **federation**: the strict wire decoder uses a default `TextDecoder`, which strips a leading UTF-8 BOM: BOM **bytes** verify, a BOM **string** is
  rejected. Reject BOM-prefixed bytes (`ignoreBOM: true`) so string and bytes agree. Not pinned until then.
- **federation**: number lexemes `1.0`, `1e0` and integers above `2^53` verify as their parsed value. Pin or reject upstream.
- The adapter does not handle cross-realm `Uint8Array` (`instanceof`), a known gap.

## No protocol primitive lives here

Worker A's ratchet (`tools/contracts/dup-protocol.mjs`) flags definitions of canonical-JSON, base64url, sha256, did:key and
WebCrypto-Ed25519-verify helpers in non-test source. Production code here (everything outside `src/oracles/` and `*.test.ts`)
defines none: base64url comes from `@classrup/security` (`encodeBase64url`/`decodeBase64url`, strict). The helpers that are
**deliberately independent** (so a bug in production code cannot hide in a shared copy) live in `src/oracles/`, each starting with
`// independent test oracle: intentionally not shared with production code`: `stable-stringify.ts`, `did-key.ts`
(`didKeyFromMulticodec`), `jcs-codepoint-order.ts` (the wrong-on-purpose key sort of a mutant), `ed25519.ts` (BigInt/SHA-512 forgery math),
`ed25519-textbook.ts` (pure-JS non-strict verifier: the reference of the non-strict mutants and of the forgery vectors),
`ed25519-variants.ts` (strict-minus-one verifier built on the textbook oracle: the reference of the single-property mutants),
`engine-verify.ts` (raw `crypto.subtle` verify, used ONLY by the informational engine probe, never for a verdict or a mutant).
`src/layout.test.ts` guards this layout; oracles are validated against independent implementations in `src/oracles.test.ts`.

## Run conformance + diff

```ts
import { readFileSync } from 'node:fs';           // caller side only; package itself has no node: imports
import { createLegacyTsPort } from '@classrup/protocol-port';
import { runConformance, diffPorts, COMMITTED_CORPUS_DIGEST, type ConformanceCorpus } from '@classrup/protocol-port/testing';
const rd = (n: string) => JSON.parse(readFileSync(`tests/fixtures/federation/${n}.json`, 'utf8'));
const corpus = { rfc8785: rd('rfc8785'), rfc8032: rd('rfc8032'), envelopeGolden: rd('envelope-golden') } as ConformanceCorpus;
const report = await runConformance(createLegacyTsPort(), corpus, { expectedCorpusDigest: COMMITTED_CORPUS_DIGEST }); // {results:[{name,ok,detail}], totals, corpusDigest}
const diffs  = await diffPorts(createLegacyTsPort(), sdkPort, corpus); // [] required
```
`runConformance(port, corpus, { only: ['tamper/'] })` and `diffPorts(a, b, corpus, { ops: ['verifyEnvelope'], only: ['golden/'] })` run a slice; they exist
so the mutation tests do not re-run the whole corpus per mutant. **A release gate must call them without options.**
Case names are stable ids (`jcs/…`, `sha256/…`, `did/…`, `cid/…`, `rfc8032/…`, `sign/…`, `verify/…`, `tamper/…`, `golden/…`).
`diffPorts` compares ok/err, error **code**, exact bytes/strings and the `PortVerifiedEnvelope` fields (incl. `envelope`). Not `info()`, not messages, not `cause`; a throw is always a mismatch.
Limit: output-only, so input-mutation, output-aliasing and frozen-ness bugs are conformance-only (10 mutants are `visibleToDiff:false`).

### A trimmed corpus cannot pass silently

A conformance run is only worth the corpus behind it, and a corpus that quietly lost vectors used to produce a green run. Three layers:
1. **Minimum sizes** (`corpus/shape`): `rfc8785.vectors >= 2`, `rfc8785.numberSamples >= 24`, `rfc8032.vectors >= 5`, exactly the 8 small-order keys, and the golden keys/envelopes with
   `did`, `publicKeyBase64url`, `cid`, `sig`, `author`. Anything smaller fails `corpus/shape` and no vector case runs.
2. **Corpus digest**: `report.corpusDigest` = `sha256-`b64url of the JCS bytes of `{rfc8785, rfc8032, envelopeGolden}` (port-independent, computed with `@classrup/security`).
   `COMMITTED_CORPUS_DIGEST` is the digest of the committed fixtures; a gate passes it as `options.expectedCorpusDigest` and `corpus/shape` fails on any other corpus.
   `conformance.test.ts` pins the same value as an independent literal, so a fixture edit must change both, in review.
3. **Per-area case counts**: a full run (no `only`) ends with `corpus/area-counts`, which fails when an area (`jcs`, `sha256`, `did`, `cid`, `rfc8032`, `sign`, `verify`,
   `tamper`, `golden`, `info`) ran fewer cases than `AREA_MIN_CASES`, the counts of the day they were pinned. A sliced run (`only`) makes no such claim and omits the case.

## How the Rust SDK adapter plugs in (`createRustSdkPort`)

`src/adapters/rust-sdk.ts` implements `ProtocolPort` over any initialized `RustSdkWasmBindings` (satisfied directly by
`ClassRuptedWasmSdk` from `sdk/rust/wasm/js/index.mjs` across `nodejs`, `web`, `bundler`, and `deno` targets):

```ts
import { loadNodeWasm } from '../../sdk/rust/wasm/js/index.mjs'; // or createClassRuptedWasm(raw) in browser/bundler
import { createRustSdkPort, RUST_SDK_DECLARED_DIVERGENCES } from '@classrup/protocol-port';

const wasmSdk = await loadNodeWasm(process.env.WASM_PKG_DIR!);
const rustSdkPort = createRustSdkPort(wasmSdk); // default: profile='compat', strictDidKeys=false, rejectReservedProto=true
```

- `SDK_ERROR_MAP` maps every Rust SDK error code/reason explicitly to `PortErrorCode`; unmapped codes, malformed binding envelopes, or thrown exceptions fail closed to `PORT_INTERNAL`.
- `RUST_SDK_ADAPTER_CONTRACT` declares `id: 'rust-sdk-wasm'`, `notSdkCompliance: false`, `preservesAlphaWire: true`.
- `RUST_SDK_DECLARED_DIVERGENCES` records open owner decisions (`OD-34` top-level `__proto__` opt-in vs default, `OD-29` profile/strict-did default, `OD-02` alpha hex-CID wire preservation, `OD-30` NFC version, `OD-31` RFC 9421 strictness).
- Live WASM verification (`WASM_PKG_DIR=... pnpm exec vitest run packages/protocol-port`) proves:
  1. `runConformance(rustSdkPort, corpus, { expectedCorpusDigest: COMMITTED_CORPUS_DIGEST })` => `totals.failed === 0`.
  2. `diffPorts(createLegacyTsPort(), rustSdkPort, corpus)` => `[]` (0 diffs).
  3. `createAppProtocol({ adapter: rustSdkPort, wire: 'protocol-b64url-cid' })` verifies golden envelopes and rejects tampered ones while live `apps/pwa/src/protocol.ts` remains untouched on `alpha-hex-cid`.
  4. `PORT_MUTANTS` still fail against `rustSdkPort` (detects a gutted suite).
- See `sdk/rust/wasm/examples/protocol-port-consumer.mjs` for a runnable standalone external consumer example.

## Relay batches and chain rules (`ExtendedProtocolPort`)

Both adapters return `ProtocolPort & RelayBatchPort & ChainPort`. `ProtocolPort` itself is unchanged.

```ts
const batch = await port.buildRelayBatch(
  { targetUri: 'https://relay-a.example/fed/v1/inbox', keyid, batchId, envelopes, nowMs: Date.now() },
  requestSigningSeed, // used for this call only; never stored or logged
);
if (batch.ok) await fetch(batch.value.targetUri, batch.value); // method, headers, body; send unchanged
```

- The request uses the RFC 9421 relay profile with `nonce = batchId`; the body is canonical JSON and both adapters produce the same bytes. Use a new `batchId` for every new batch. Envelope signatures are not checked here; the receiving inbox verifies them.
- `targetUri` must be the receiver's configured inbox URI. The Rust SDK accepts only the normal-form subset (`CRP-SIG-070`); legacy TS accepts more (KD-57).
- Chain operations (`chainDecide`, `chainDrain`, `chainExpired`, `chainVerify`, `tombstoneEffect`, `checkRecordTime`, `recordSupersedes`) are pure decisions over state the caller owns. Rows other than the envelope given to `chainDecide` are metadata the caller vouches for.
- Errors are `ExtensionErrorCode`: the port codes plus `PORT_UNSUPPORTED` and `PORT_BUFFER_FULL`.
- In chain inputs an optional member set to `undefined` counts as left out, at any depth.
- `tombstoneEffect` needs `issuerPending` and `tenantPending` when the target is unseen, and answers `refused_pending_limit` over 50 and 1000.
- `legacy-ts` has no pure form of `tombstoneEffect`, `checkRecordTime` and `recordSupersedes`: they answer `PORT_UNSUPPORTED`. So does the Rust adapter for any operation its bindings lack.
- Known difference: legacy `chainDecide` requires `ext.signerKey`; the SDK falls back to `author`.
- A `neighbours` cid counts as known in both adapters, so its redelivery is `duplicate`. The legacy adapter adds this:
  the TypeScript `decide` itself checks only `knownCids` and `head.cid` (vector `diverge-neighbour-redelivered`).

## Test cost

`vitest run packages/protocol-port` is kept cheap on purpose (it shares CPU with perf-budget tests in CI): one full-corpus conformance run and one full
self-diff per worker (module-level memo), mutants run their `detectedBy` prefixes plus a small smoke set (`only`), the textbook verifier memoises its
pure verdicts, and the side-effect mutants are proven diff-invisible on the whole corpus once (all ten stacked) and per overridden operation. The mutant
divergence tests live in `differential-mutants.test.ts` so vitest runs them on their own worker; the whole package suite stays under 5 s on Node 22.

## TEMPORARY adapter policy

```
id: legacy-ts   owner: app-integration   status: temporary   notSdkCompliance: true
replacementCondition: Rust SDK adapter passes runConformance() and diffPorts() with 0 diffs against
                      tests/fixtures/federation corpus, then legacy adapter is removed
```
Do not market, document, or flag-gate `legacy-ts` as "SDK-backed". No new features land in the legacy adapter; new protocol
surface is added to `ProtocolPort` + conformance first, then to adapters.
