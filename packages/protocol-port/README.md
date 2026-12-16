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
| `src/conformance.ts` | `runConformance(port, corpus)`: 180+ cases, returns data, never throws. |
| `src/differential.ts` | `diffPorts(a, b, corpus)` / `diffPortsReport`: identical inputs, compare outputs. |
| `src/mutants.ts` | `PORT_MUTANTS`: deliberately broken ports; prove the suite bites. |
| `src/vectors.ts` | One vector source for both conformance (asserts) and diff (compares). |
| `src/corpus.ts` | `ConformanceCorpus` shape. Caller loads JSON (no fs here: ADR-0016 isomorphic core). |

Layer 3 in `tools/deps/deps.mjs` (above federation=2, security=1, kernel=0). Deps: federation, security, kernel only.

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
| `cidOf(envelope)` | `PortResult<string>` | `sha256-`+b64url(SHA-256(JCS(env minus sig,cid))); `cid`/`sig` in input ignored |
| `didKeyEncode(pub32)` / `didKeyDecode(did)` | `PortResult<string>` / `PortResult<Uint8Array>` | Ed25519 did:key only |
| `signEnvelope(draft, secretKey32)` | `PortResult<SignedEnvelope>` | deterministic; `ext.signerKey` picks device key; never mutates `draft` |
| `verifyEnvelope(raw, {understoodExt?})` | `PortResult<{cid,author,signerKey}>` | `raw` = strict JSON text or its UTF-8 bytes |

### Deviation from the brief (why)
`canonicalize` and `sha256Base64url` return `PortResult<…>`, not bare `Uint8Array`/`string`. Reason: repo reality.
`canonicalizeBytes` **throws** on non-JSON input; "never throw for protocol failures" + "non-canonical input rejected"
need a value channel for the rejection. Uniform shape also fits WASM (traps become `PORT_INTERNAL`, not exceptions).

### Contract pins (from legacy behaviour; change only by explicit decision)
- `verifyEnvelope` check order: strict parse/limits (262144 B, depth 32, no dup keys, no lone surrogate, no non-finite) -> `ext` rules ->
  `v` -> structure -> author/`ext.signerKey` did -> `sig` format (unpadded b64url, 64 B) -> `cid` -> Ed25519 **strict** verify.
  So `v:2` with stale cid is `PORT_UNSUPPORTED_VERSION`, bad author did is `PORT_DID_UNSUPPORTED` even if cid also wrong.
- Wire form need not be canonical: key order and whitespace are irrelevant (JCS applied on parsed value). What is rejected
  is *non-canonicalizable* input, not *non-canonical-looking* input.
- Strict verify: malleable `S+L` signature => `PORT_SIGNATURE_INVALID`.
- `signEnvelope`: bad key length/type => `PORT_INVALID_INPUT`; `v!=1` => `PORT_UNSUPPORTED_VERSION`; bad seq/type/createdAt/prev/payload/size => `PORT_NOT_CANONICAL`.
- Mistyped arguments (non-bytes, non-string) => `PORT_INVALID_INPUT`, never a throw.

## Error codes and the legacy mapping

`PORT_SIGNATURE_INVALID | PORT_NOT_CANONICAL | PORT_CID_MISMATCH | PORT_UNSUPPORTED_VERSION | PORT_DID_UNSUPPORTED | PORT_INVALID_INPUT | PORT_INTERNAL`

`LEGACY_CODE_MAP` is an explicit table (drift-guarded: a new upstream `FED_*`/`FEDERATION_*`/`SECURITY_*` code with no row fails `errors.test.ts`).
Unknown legacy code => `PORT_INTERNAL` (fail closed, never a protocol verdict).

**Divergence, not hidden (`CODE_DIVERGENCES`):** *two codes for one failure.*
`FED_SIGNATURE_INVALID` (federation) = `SECURITY_SIGNATURE_INVALID` (security) = `FEDERATION_REQUEST_SIGNATURE_INVALID` (HTTP) -> one `PORT_SIGNATURE_INVALID`.
`FEDERATION_CID_MISMATCH` = `SECURITY_PAYLOAD_HASH_MISMATCH`. `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE` = `SECURITY_PAYLOAD_NOT_CANONICAL`.
Also the reverse: legacy overloads one code for several failures (`FED_SIGNATURE_INVALID` also = malformed sig + bad key length;
`FEDERATION_ENVELOPE_NOT_CANONICALIZABLE` also = missing field, size, depth). Port keeps the overload; finer split needs a contract change.
Security trust verdicts (`SECURITY_CONTEXT_MISMATCH`, `SIGNER_UNKNOWN`, `BINDING_MISMATCH`, `KEY_REVOKED`) are out of port scope -> `PORT_INTERNAL`.

## What the legacy adapter wraps, and what it does not

Wraps **only** `packages/federation/src/protocol/signatures/envelope.ts` (CTR-FED-001, `sha256-`+base64url cid,
strict Ed25519) via the `@classrup/federation` barrel. It does **not** cover:

- `federation/src/envelope.ts` (alpha envelope: hex cid, `crypto.subtle` non-strict verify). **apps/pwa still uses that one**, not this port.
  Three envelope formats + two cid encodings coexist; the port deliberately picks the CTR-FED-001 one.
- `security/.../signatures/envelope.ts` (`payloadHash` format), RFC 9421 request signing, nonce store, seq/prev chain
  validation, tombstones, key resolution/revocation. Not part of this port yet.

Legacy quirk handled in the adapter: `signProtocolEnvelope` deep-freezes `draft.payload` **in place**. Adapter signs a
detached JSON copy (`sign/does-not-mutate-input` conformance case; mutant `sign-freezes-caller-input`).

## Run conformance + diff

```ts
import { readFileSync } from 'node:fs';           // caller side only; package itself has no node: imports
import { createLegacyTsPort, runConformance, diffPorts, type ConformanceCorpus } from '@classrup/protocol-port';
const rd = (n: string) => JSON.parse(readFileSync(`tests/fixtures/federation/${n}.json`, 'utf8'));
const corpus = { rfc8785: rd('rfc8785'), rfc8032: rd('rfc8032'), envelopeGolden: rd('envelope-golden') } as ConformanceCorpus;
const report = await runConformance(createLegacyTsPort(), corpus);   // {results:[{name,ok,detail}], totals}
const diffs  = await diffPorts(createLegacyTsPort(), sdkPort, corpus); // [] required
```
Case names are stable ids (`jcs/…`, `sha256/…`, `did/…`, `cid/…`, `rfc8032/…`, `sign/…`, `verify/…`, `tamper/…`, `golden/…`).
`diffPorts` compares ok/err, error **code**, exact bytes/strings. Not `info()`, not messages, not `cause`; a throw is always a mismatch.
Limit: output-only, so input-mutation bugs are conformance-only.

## How the Rust SDK adapter plugs in

1. Implement `ProtocolPort` (e.g. `src/adapters/rust-sdk.ts`) over WASM/bindings. Map SDK errors to `PortErrorCode` in one table; unknown -> `PORT_INTERNAL`. Set `info().sdkVersion` to the SDK semver.
2. `runConformance(sdkPort, corpus)` => `totals.failed === 0`.
3. `diffPorts(createLegacyTsPort(), sdkPort, corpus)` => `[]`.
4. Mutation check: wrap a known-good base with `PORT_MUTANTS[i].mutate(base)`; suite must still fail each (detects a gutted suite).
5. Swap the port at the composition root; keep legacy for one release behind `diffPorts` in CI; then delete it.

## TEMPORARY adapter policy

```
id: legacy-ts   owner: app-integration   status: temporary   notSdkCompliance: true
replacementCondition: Rust SDK adapter passes runConformance() and diffPorts() with 0 diffs against
                      tests/fixtures/federation corpus, then legacy adapter is removed
```
Do not market, document, or flag-gate `legacy-ts` as "SDK-backed". No new features land in the legacy adapter; new protocol
surface is added to `ProtocolPort` + conformance first, then to adapters.
