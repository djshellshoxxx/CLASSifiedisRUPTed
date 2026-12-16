# @classrup/protocol-port

App-side **port** for the ClassRupted protocol. App code talks to `ProtocolPort`; implementation behind it
swaps from today's TypeScript (`packages/{federation,security}`) to the Rust SDK (WASM/bindings) with
**differential proof**, not trust.

> **Status: TEMPORARY legacy adapter only.** No Rust SDK exists in this repo or reachable remotes.
> `legacy-ts` is **not SDK compliance** (`TEMPORARY_ADAPTER.notSdkCompliance = true`, `info().sdkVersion === null`).
> Protocol today = `planning/contracts/CTR-*.md` + `planning/adr/*.md`, implemented in TS.

## Layout

| File | What |
|---|---|
| `src/port.ts` | `ProtocolPort` interface + `PortResult`/`PortError`. Imports nothing from impl packages. |
| `src/errors.ts` | `PortErrorCode`, `LEGACY_CODE_MAP`, `mapLegacyCode`, `CODE_DIVERGENCES`. |
| `src/adapters/legacy-ts.ts` | `createLegacyTsPort()`, `TEMPORARY_ADAPTER` (the only adapter today). |
| `src/conformance.ts` | `runConformance(port, corpus, options?)`: 269 cases against the committed corpus, returns data, never throws. `options.only` = case-name prefixes (mutation tests only; a gate passes no options). |
| `src/differential.ts` | `diffPorts(a, b, corpus, options?)` / `diffPortsReport`: identical inputs, compare outputs (272 comparisons). `options.ops` / `options.only` narrow the set (harness tests only; a gate passes no options). |
| `src/mutants.ts` | `PORT_MUTANTS`: 22 deliberately broken ports (7 `visibleToDiff:false`); prove the suite bites. Non-strict-verify mutants use the pure-JS textbook oracle, never the host engine. |
| `src/vectors.ts`, `vectors-base.ts`, `vectors-forgery.ts`, `vectors-boundary.ts` | One vector source for conformance (asserts) and diff (compares). Forged-signature vectors, ext/size/did-syntax/impersonation pins. |
| `src/unpinned.ts` | `UNPINNED_LEGACY_BEHAVIOURS`: legacy laxness that is deliberately NOT contract (data, not hidden). |
| `src/corpus.ts` | `ConformanceCorpus` shape. Caller loads JSON (no fs here: ADR-0016 isomorphic core). |
| `src/oracles/*.ts` | **Independent test oracles.** Line 1 of each file: `// independent test oracle: intentionally not shared with production code`. See "No protocol primitive lives here". |

Layer 3 in `tools/deps/deps.mjs` (above federation=2, security=1, kernel=0). Deps: federation, security, kernel only.

### Layering: who may import this package

`deps.mjs` rejects an import whose target layer is >= the importer's layer. This package is layer 3, so the other layer-3
packages (`bazaar`, `mutiny`, `services`, `auctions`, `rentals`, `blindmatch`) **cannot import it**; today only layer >= 4
(`vault`) and `apps/pwa` (not scanned) can. That is intended, not a bug: **inject** the port from the composition root.
A lower-layer package declares the minimal structural type it needs (for example `Pick<ProtocolPort, 'verifyEnvelope'>`,
copied or re-declared locally; `port.ts` itself imports no implementation package, so SDK adapters implement it unchanged)
and receives an instance as a constructor/factory argument from the vault or the PWA, which builds it with
`createLegacyTsPort()` today and the Rust adapter later. Today the only consumer is `apps/pwa/src/protocol-port-wire.ts` (the adapter seam), and it is off by default for live data: the PWA still verifies its hex-CID envelopes directly, so `apps/pwa/src/protocol.ts` (the live binding) does not import this package.

## Interface contract

All methods `async` (WASM-friendly). **Protocol failures are values**: `{ok:true,value}` or
`{ok:false,error:{code,message,cause?}}`. A *rejected promise* = adapter defect (conformance records it as failure).
App code branches on `error.code` (`PortErrorCode`) only. `message`/`cause` are debug text, never compared, never
contain key material.

| Method | Result | Notes |
|---|---|---|
| `info()` | `{implementation, protocolVersion:1, sdkVersion: string\|null}` | legacy: `'legacy-ts'`, `null` |
| `canonicalize(value)` | `PortResult<Uint8Array>` | RFC 8785 JCS. Non-JSON input => `PORT_NOT_CANONICAL` |
| `sha256Base64url(bytes)` | `PortResult<string>` | 43 chars unpadded |
| `cidOf(envelope)` | `PortResult<string>` | `sha256-`+b64url(SHA-256(JCS(env minus sig,cid))); `cid`/`sig` in input ignored; unknown members ARE hashed |
| `didKeyEncode(pub32)` / `didKeyDecode(did)` | `PortResult<string>` / `PortResult<Uint8Array>` | Ed25519 did:key only, exact syntax (no fragment, whitespace, upper-case prefix) |
| `signEnvelope(draft, secretKey32)` | `PortResult<SignedEnvelope>` | deterministic; `ext.signerKey` picks device key; never mutates `draft`/`secretKey`; result shares no objects with `draft` |
| `verifyEnvelope(raw, {understoodExt?})` | `PortResult<{cid,author,signerKey,signerIsAuthor}>` | `raw` = strict JSON text or its UTF-8 bytes |

### Security: `author` is a CLAIM unless `signerIsAuthor`

`verifyEnvelope` returning `ok` proves one thing: **the key named by `signerKey` signed exactly these bytes.** It does **not**
prove that `author` wrote them. Any key can sign an envelope with `author = <victim did>` and
`ext.signerKey = <attacker did>`; verification succeeds and returns `author = victim`. The port resolves no device->principal
delegations (CTR-FED-001 FED-7 only says `ext.signerKey` names the signing device key).

- `VerifiedEnvelope.signerIsAuthor === (signerKey === author)`. When `true`, the author's own key signed it and `author` is
  authenticated by the signature alone.
- When `false`, treat `author` as **unauthenticated** until *you* verify a delegation from `signerKey` to `author`.
- Pinned: conformance case `verify/impersonation/author-claim-not-authenticated` (another key signs with the root did as
  `author`: verify is `ok`, `signerIsAuthor` is `false`); mutant `verify-signer-is-author-always-true` must fail it.

### Deviation from the brief (why)
`canonicalize` and `sha256Base64url` return `PortResult<…>`, not bare `Uint8Array`/`string`. Reason: repo reality.
`canonicalizeBytes` **throws** on non-JSON input; "never throw for protocol failures" + "non-canonical input rejected"
need a value channel for the rejection. Uniform shape also fits WASM (traps become `PORT_INTERNAL`, not exceptions).

### Contract pins (from legacy behaviour; change only by explicit decision)
- `verifyEnvelope` check order: strict parse/limits (262144 B, depth 32, no dup keys, no lone surrogate, no non-finite) -> `ext` rules ->
  `v` -> structure -> author/`ext.signerKey` did -> `sig` format (unpadded b64url, 64 B) -> `cid` -> Ed25519 **strict** verify.
  So `v:2` with stale cid is `PORT_UNSUPPORTED_VERSION`, bad author did is `PORT_DID_UNSUPPORTED` even if cid also wrong, and
  a bad `ext` beats a bad version (`verify/order/ext-before-version`).
- Wire form need not be canonical: key order and whitespace are irrelevant (JCS applied on parsed value). What is rejected
  is *non-canonicalizable* input, not *non-canonical-looking* input.
- **Strict verify** = RFC 8032 cofactorless equation PLUS: `S < L` (malleable `S+L` rejected), canonical point encodings,
  and **small-order or mixed-order keys and small-order or mixed-order `R` rejected**. The contracts do not state this; it is
  pinned from `@classrup/security` `ed25519VerifyStrict` and enforced by the forged-signature vectors (below). An SDK whose
  "strict" mode only rejects small-order points (no torsion/mixed-order check) will differ on `tamper/mixed-order/*`.
- `ext` (CTR-FED-001 ext rules): must be a plain object, canonical size <= 4096 B, `crit` is 1..16 distinct non-empty strings, each
  present in `ext` and listed in `understoodExt`. A violation found **while verifying** is `PORT_EXT_REJECTED`; the same
  violation in a draft being **signed** is the caller's bug: `PORT_INVALID_INPUT`.
- `signEnvelope` draft: only `v,type,author,createdAt,seq,prev,payload,ext` exist. **Any other enumerable top-level key is
  rejected with `PORT_NOT_CANONICAL`** (never silently dropped from the signed bytes), and so is any non-JSON-domain value
  anywhere in the draft (undefined member, NaN, Date, accessor, cycle, class instance). `verify` ACCEPTS unknown top-level
  members when cid and signature cover them (JCS covers the whole envelope): `verify/unknown-top-level-field-signed`.
- Bad key length/type => `PORT_INVALID_INPUT`; `v!=1` => `PORT_UNSUPPORTED_VERSION`; bad seq/type/createdAt/prev/payload/size => `PORT_NOT_CANONICAL`.
- Sizes: a signed envelope is <= 262144 B **including** the `,"sig":"<86 chars>"` overhead (+95 B): `sign/accept/max-size-exact`,
  `sign/reject/max-size-plus-1`, `verify/boundary/max-size-exact`, `verify/strict/oversize-plus-1`.
- `createdAt`: RFC 3339 forms (`Z`, `+hh:mm`, with or without fractional seconds) accepted; empty/non-string rejected. `seq`: integer
  >= 1, `2^53-1` accepted, 0/negative/fraction/string rejected. `prev`: `null` or a string, anything else rejected.
- Mistyped arguments (non-bytes, non-string) => `PORT_INVALID_INPUT`, never a throw.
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
and small-order-R forgeries, Node 24.22.3 rejects them but still accepts the mixed-order key wire; both report OpenSSL 3.5.9), so no assertion consults it.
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

`oracles.test.ts` ends with ONE informational engine probe (`console.info`): which forged vectors this host's WebCrypto accepts, next to the
textbook / cofactored / strict columns. It documents the Node build the suite ran on (visible with `vitest run --silent=false`); its only assertion is that the probe ran.

## Error codes and the legacy mapping

`PORT_SIGNATURE_INVALID | PORT_NOT_CANONICAL | PORT_CID_MISMATCH | PORT_UNSUPPORTED_VERSION | PORT_DID_UNSUPPORTED | PORT_EXT_REJECTED | PORT_INVALID_INPUT | PORT_INTERNAL`

- `PORT_INVALID_INPUT` is **caller bug only** (mistyped argument, bad key length, ext rule violated in a draft being signed). It is never
  produced from wire data. The "mistyped" boundary: a wrong *type* for a whole argument (`didKeyDecode(5)`, `verifyEnvelope(123)`,
  `signEnvelope(d, 'k')`) is `PORT_INVALID_INPUT`; a right-typed argument with unusable *content* (`cidOf('abc')`,
  `signEnvelope([], k)`: not a plain object) is `PORT_NOT_CANONICAL` / `PORT_DID_UNSUPPORTED`.
- `PORT_EXT_REJECTED` is the **wire-side** ext verdict (ext not an object, > 4096 B, bad/unknown/missing `ext.crit`): hostile or newer-peer
  input, not a local bug, so do not alert/retry as if your code were wrong.
- `PORT_INTERNAL` = adapter defect, thrown exception, unmapped legacy code, upstream drift (an unrecognized JCS error text): never a verdict.

`LEGACY_CODE_MAP` is an explicit table (drift-guarded: a new upstream `FED_*`/`FEDERATION_*`/`SECURITY_*` code with no row fails `errors.test.ts`).
Unknown legacy code => `PORT_INTERNAL` (fail closed, never a protocol verdict). The adapter's catch blocks are narrowed the same way:
only the known `Error` texts of legacy JCS are `PORT_NOT_CANONICAL`; `RangeError`/`TypeError`/unknown text => `PORT_INTERNAL` (`classifyThrow`).

**Divergence, not hidden (`CODE_DIVERGENCES`):** *two codes for one failure.*
`FED_SIGNATURE_INVALID` (federation) = `SECURITY_SIGNATURE_INVALID` (security) = `FEDERATION_REQUEST_SIGNATURE_INVALID` (HTTP) -> one `PORT_SIGNATURE_INVALID`.
`FEDERATION_CID_MISMATCH` = `SECURITY_PAYLOAD_HASH_MISMATCH`. `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE` = `SECURITY_PAYLOAD_NOT_CANONICAL`.
Also the reverse: legacy overloads one code for several failures (`FED_SIGNATURE_INVALID` also = malformed sig + bad key length;
`FEDERATION_ENVELOPE_NOT_CANONICALIZABLE` also = missing field, size, depth). Port keeps the overload; finer split needs a contract change.
Security trust verdicts (`SECURITY_CONTEXT_MISMATCH`, `SIGNER_UNKNOWN`, `BINDING_MISMATCH`, `KEY_REVOKED`) are out of port scope -> `PORT_INTERNAL`.

## What the legacy adapter wraps, and what it does not

Wraps **only** `packages/federation/src/protocol/signatures/envelope.ts` (CTR-FED-001, `sha256-`+base64url cid,
strict Ed25519), imported through the `@classrup/federation` barrel (which re-exports the `@classrup/security` primitives). It does **not** cover:

- `federation/src/envelope.ts` (alpha envelope: hex cid). Its verify now uses the same **strict** Ed25519 policy (P1 fix: noble strict
  verify, no raw engine verify), but the signed bytes and cid encoding differ, so it is a different format. **apps/pwa still uses that one**, not this port.
  Three envelope formats + two cid encodings coexist; the port deliberately picks the CTR-FED-001 one.
- `security/.../signatures/envelope.ts` (`payloadHash` format), RFC 9421 request signing, nonce store, seq/prev chain
  validation, tombstones, key resolution/revocation. Not part of this port yet.

### The detach shield
`signProtocolEnvelope` deep-freezes `draft.payload` and `ext` members **in place**. The adapter never hands it the caller's
objects: it checks the draft is a plain object, rejects unknown top-level keys, reads only the eight known members through their
data descriptors (getters are never invoked), validates each with legacy JCS limits and deep-clones it. On any failure it returns
`PORT_NOT_CANONICAL` (or `PORT_INTERNAL` for an unrecognized throw): it never falls back to the original. Conformance:
`sign/does-not-mutate-input`, `sign/does-not-mutate-input-with-extra-nonjson-key`, `sign/output-not-aliased`; mutant `sign-freezes-caller-input`.

### Trust boundary caveat: `federationCryptoOps` is global and mutable
Legacy verification calls `federationCryptoOps.ed25519VerifyStrictAsync` of the exported, **non-frozen** object in
`packages/federation/src/protocol/signatures/envelope.ts` ("hook surface for tests"). Any module in the same bundle can replace it
(`federationCryptoOps.ed25519VerifyStrictAsync = async () => true`) and neuter signature verification process-wide; this adapter
cannot detect that. The port is the stated trust boundary, so this belongs to the **federation/security owners**: freeze the object
(`Object.freeze`) or move the hook behind a test-only entry. Upstream issue to file there (and coordinate with PR #200, which owns
that code); not fixable inside `packages/protocol-port`.

## No protocol primitive lives here

Worker A's ratchet (`tools/contracts/dup-protocol.mjs`) flags definitions of canonical-JSON, base64url, sha256, did:key and
WebCrypto-Ed25519-verify helpers in non-test source. Production code here (everything outside `src/oracles/` and `*.test.ts`)
defines none: base64url comes from `@classrup/security` (`encodeBase64url`/`decodeBase64url`, strict). The helpers that are
**deliberately independent** (so a bug in production code cannot hide in a shared copy) live in `src/oracles/`, each starting with
`// independent test oracle: intentionally not shared with production code`: `stable-stringify.ts`, `did-key.ts`
(`didKeyFromMulticodec`), `jcs-codepoint-order.ts` (the wrong-on-purpose key sort of a mutant), `ed25519.ts` (BigInt/SHA-512 forgery math),
`ed25519-textbook.ts` (pure-JS non-strict verifier: the reference of the non-strict mutants and of the forgery vectors),
`engine-verify.ts` (raw `crypto.subtle` verify, used ONLY by the informational engine probe, never for a verdict or a mutant).
`src/layout.test.ts` guards this layout; oracles are validated against independent implementations in `src/oracles.test.ts`.

## Run conformance + diff

```ts
import { readFileSync } from 'node:fs';           // caller side only; package itself has no node: imports
import { createLegacyTsPort, runConformance, diffPorts, type ConformanceCorpus } from '@classrup/protocol-port';
const rd = (n: string) => JSON.parse(readFileSync(`tests/fixtures/federation/${n}.json`, 'utf8'));
const corpus = { rfc8785: rd('rfc8785'), rfc8032: rd('rfc8032'), envelopeGolden: rd('envelope-golden') } as ConformanceCorpus;
const report = await runConformance(createLegacyTsPort(), corpus);   // {results:[{name,ok,detail}], totals}
const diffs  = await diffPorts(createLegacyTsPort(), sdkPort, corpus); // [] required
```
`runConformance(port, corpus, { only: ['tamper/'] })` and `diffPorts(a, b, corpus, { ops: ['verifyEnvelope'], only: ['golden/'] })` run a slice; they exist
so the mutation tests do not re-run the whole corpus per mutant. **A release gate must call them without options.**
Case names are stable ids (`jcs/…`, `sha256/…`, `did/…`, `cid/…`, `rfc8032/…`, `sign/…`, `verify/…`, `tamper/…`, `golden/…`).
`diffPorts` compares ok/err, error **code**, exact bytes/strings and the `VerifiedEnvelope` fields. Not `info()`, not messages, not `cause`; a throw is always a mismatch.
Limit: output-only, so input-mutation and output-aliasing bugs are conformance-only (7 mutants are `visibleToDiff:false`).

## How the Rust SDK adapter plugs in

1. Implement `ProtocolPort` (e.g. `src/adapters/rust-sdk.ts`) over WASM/bindings. Map SDK errors to `PortErrorCode` in one table; unknown -> `PORT_INTERNAL`. Set `info().sdkVersion` to the SDK semver. Copy the contract pins above, especially: strict verify rejects small-order **and mixed-order** keys/R, `signerIsAuthor`, `PORT_EXT_REJECTED` vs `PORT_INVALID_INPUT`, unknown draft keys refused, no input mutation, no output aliasing.
2. `runConformance(sdkPort, corpus)` => `totals.failed === 0` (the corpus must include `rfc8032.smallOrderPublicKeys`).
3. `diffPorts(createLegacyTsPort(), sdkPort, corpus)` => `[]`.
4. Mutation check: wrap a known-good base with `PORT_MUTANTS[i].mutate(base)` (explicit delegation: class-based adapters work); suite must still fail each (detects a gutted suite). `{ only: m.detectedBy }` is enough for a quick run: it executes exactly the cases the mutant must fail.
5. Swap the port at the composition root; keep legacy for one release behind `diffPorts` in CI; then delete it.

## Test cost

`vitest run packages/protocol-port` is kept cheap on purpose (it shares CPU with perf-budget tests in CI): one full-corpus conformance run and one full
self-diff per worker (module-level memo), mutants run their `detectedBy` prefixes plus a small smoke set (`only`), the textbook verifier memoises its
pure verdicts, and the side-effect mutants are proven diff-invisible on the whole corpus once (all seven stacked) and per overridden operation.

## TEMPORARY adapter policy

```
id: legacy-ts   owner: app-integration   status: temporary   notSdkCompliance: true
replacementCondition: Rust SDK adapter passes runConformance() and diffPorts() with 0 diffs against
                      tests/fixtures/federation corpus, then legacy adapter is removed
```
Do not market, document, or flag-gate `legacy-ts` as "SDK-backed". No new features land in the legacy adapter; new protocol
surface is added to `ProtocolPort` + conformance first, then to adapters.
