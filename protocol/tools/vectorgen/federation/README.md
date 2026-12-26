# Federation differential vector generators

Deterministic generators that drive the repository's **canonical TypeScript implementation** headlessly and
record its verdicts as language-neutral JSON vectors under `protocol/test-vectors/federation/`. The Rust crate
`classrupted-core` (and any other implementation) must reproduce them; the TypeScript code is the oracle for
*existing* behaviour (CR-PROTO-0003, CR-PROTO-0008).

| Generator | Output | Oracle |
|---|---|---|
| `gen-envelope-differential.mjs` | `envelope-differential.json` (3176 verify cases + `non_reproducible`) | `verifyProtocolEnvelope` (`packages/federation/src/protocol/signatures/envelope.ts`) |
| `gen-envelope-sign-differential.mjs` | `envelope-sign-differential.json` (361 sign cases + `non_reproducible`) | `signProtocolEnvelope` |
| `gen-created-at-differential.mjs` | `created-at-differential.json` (3387 strings) | `Number.isFinite(Date.parse(s))` (the `createdAt` test of `envelope.ts`) |
| `gen-rfc9421-differential.mjs` | `rfc9421-differential.json` (2086 cases: digest, base, sign, verify) | `http-sig.ts` (`computeContentDigest`, `verifyContentDigest`, `buildRfc9421SignatureBase`, `signRequest`, `verifyRequest`, `createInMemoryNonceStore`) |

`lib.mjs` holds the shared helpers (PRNG, loader, writer, the independent createdAt and request-target models).
The four byte-copied golden files (`envelope-golden.json`, `rfc8032.json`, `rfc8785.json`, `rfc9421.json`) are
inputs only; the generators never write them.

## Prerequisites

* Node.js >= 22.18 (type stripping; the TS sources are imported directly, nothing is compiled).
* `corepack pnpm install --frozen-lockfile` at the repository root (workspace links and `@noble/*`, exactly as
  for the TypeScript test suite). No application file is modified.
* `TZ=UTC` (the generators assert it: `Date.parse` of offset-less strings is time-zone dependent).

## Run

```sh
TZ=UTC node protocol/tools/vectorgen/federation/gen-envelope-differential.mjs        # (re)write
TZ=UTC node protocol/tools/vectorgen/federation/gen-envelope-differential.mjs --check # fail on drift
```

Every generator is deterministic: fixed PRNG seeds, a fixed injected clock (`2026-11-04T10:00:00.000Z`), no OS
randomness, no wall clock, synthetic keys only (the repository golden seeds). `--check` recomputes the file and
exits non-zero if it differs from disk. Each output records `sha256` digests of the oracle sources, so a change
in the TypeScript implementation shows up as vector drift.

## Vector semantics

Envelope verify case: `{id, covers, envelope_json | envelope_parts | bytes_hex, now, options:{understood_ext},
expect, portable?, divergence?, proposed_reason?, proposed_reason_portable?}`.

* `expect` is the TypeScript verdict. A Rust verifier in **compat** policy MUST reproduce `{ok, cid, author,
  signer_key}` or `{error_code, fields?}` exactly.
* `portable` is present only where the spec-strict policy differs (KD-01 BOM, KD-07 createdAt grammar, KD-08 `seq`
  above 2^53-1). It is computed by an independent predictor in the generator, not by TypeScript.
* `proposed_reason` / `proposed_reason_portable` are CR-PROTO-0002 section 7 diagnostic slugs (status *Proposed*;
  TypeScript does not emit them).
* `non_reproducible[]` holds cases the Rust verifier deliberately does not reproduce, each with the verdict it
  gives instead (`rust`) and why (`rust_basis`): V8 legacy `Date.parse` forms (KD-07) and the `__proto__`
  member quirk of the TypeScript verifier (TS-PROTO-01).
* `envelope_parts` is run-length encoding for inputs with long runs (`{text}` / `{repeat, times}` parts).

Sign case: `{id, seed_hex, signer_key?, draft, expect:{ok,canonical|canonical_len+canonical_sha256,cid,sig} |
{error_code, fields?}, portable?}`; Ed25519 is deterministic, so the signed envelope is byte-reproducible.

RFC 9421 cases are described in the `source.notes` of `rfc9421-differential.json`; cases whose target URI is not
in WHATWG normal form carry `uri_failclosed` (KD-14: Rust fails closed instead of re-implementing the URL
parser) and cases that feed TypeScript an out-of-type value carry `type_violation`.

* A `uri_failclosed` case records the **TypeScript** verdict only; the file does not record the fail-closed
  expectation. A harness applies it by the rule in CR-PROTO-0008 KD-14 and
  `protocol/conformance/ADAPTER-PROTOCOL.md` section 4.4 (`signature_base` and `sign`: `ok:false`, no reason;
  `verify` step: the recorded verdict when it fails at or before RS10, otherwise `ok:false`, outcome `invalid`,
  no reason). In the committed file 28 of the 38 `signature_base` cases that carry the flag record `ok: true`.
* In a `sign` case a JSON `null` in `options.expires_in_sec` or in `now_ms` stands for a JavaScript `NaN`
  (JSON has none): the option was given and is not a whole number, so signing fails; an absent member means
  "not given" (CR-PROTO-0008 CRP-SIG-045a).
