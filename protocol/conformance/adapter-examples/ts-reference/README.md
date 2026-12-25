# TypeScript reference conformance adapter

A working conformance adapter (`ADAPTER-PROTOCOL.md` v1, JSON-Lines over stdio) driving the
repository's canonical TypeScript packages **read-only** (zero edits to `packages/**`) on Node.js
22+ using native TypeScript type stripping.

## Scope

Implements all 7 vector-backed conformance classes (`CC-1` through `CC-6b`, 24 operations plus
`meta.hello`):

| Class | Operations | Repository TS source (read-only) |
| --- | --- | --- |
| Handshake | `meta.hello` | `adapter.mjs` |
| CC-1 Codec | `json.parse_strict`, `jcs.number`, `base64url.encode/decode`, `base64.encode/decode` | `packages/security/src/index.ts` |
| CC-2 Crypto | `ed25519.public_key`, `ed25519.sign`, `ed25519.verify_strict`, `did.encode`, `did.decode` | `packages/security/src/index.ts`, `packages/federation/src/protocol/signatures/index.ts` |
| CC-3 Envelope verifier | `constants.get`, `errors.describe`, `created_at.parse`, `envelope.verify` | `packages/kernel/src/index.ts`, `packages/security/src/index.ts`, `packages/federation/src/protocol/signatures/index.ts` |
| CC-4 Envelope producer | `envelope.sign` | `packages/federation/src/protocol/signatures/index.ts` |
| CC-5 Request signatures | `request.content_digest`, `request.verify_digest`, `request.signature_base`, `request.sign`, `request.verify_sequence` | `packages/federation/src/protocol/signatures/index.ts` |
| CC-6a Cycle engine | `cycles.discover`, `cycles.canonical_ring`, `cycles.cycle_key` | `packages/mutiny/src/cycle_matching/index.ts` (errors mapped via `protocol/schemas/error-codes.json`) |
| CC-6b Local matcher | `local.match` | `packages/blindmatch/src/local_matching/matcher/index.ts` |

## Prerequisites & running

Requires Node.js >= 22.18 and workspace `node_modules` installed (`corepack pnpm install --frozen-lockfile`).
Run with `TZ=UTC` because V8 `Date.parse` interprets offset-less date-times in the host timezone.

```sh
# All 7 conformance classes under compat profile (default lenient annotations):
TZ=UTC cr-conformance run --adapter --profile compat --json \
  -- node protocol/conformance/adapter-examples/ts-reference/adapter.mjs

# Explicit class selection:
TZ=UTC cr-conformance run --adapter --profile compat \
  --class CC-1 --class CC-2 --class CC-3 --class CC-4 --class CC-5 --class CC-6a --class CC-6b \
  -- node protocol/conformance/adapter-examples/ts-reference/adapter.mjs

# Inspect genuine TS vs strict portable-profile divergences:
TZ=UTC cr-conformance run --adapter --profile portable \
  -- node protocol/conformance/adapter-examples/ts-reference/adapter.mjs
```

Set `CLASSRUPTED_ROOT` when launching outside the repository checkout.

## Measured interoperability results (Node v22.23.5, TZ=UTC)

### 1. `--profile compat` (lenient annotations, default for `--adapter`)

**Result: `PASS` (exit 0) — 16/16 non-advisory suites pass (18,555 passed, 201 annotated, 0 failed, 2 excluded `type_violation`).** Re-measured on the Phase 6 follow-up tree, after `ts-constants` was split into `ts-constants` (CC-3) and `ts-constants-request` (CC-5); the per-suite table below is the pre-split run except for those two rows.

| Suite | Class | Profile | Total | Pass | Fail | Skipped | Annotated | Status |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| `codec-differential` | CC-1 | - | 7264 | 7264 | 0 | 0 | 0 | OK |
| `rfc8785` | CC-1 | - | 26 | 26 | 0 | 0 | 0 | OK |
| `rfc8032` | CC-2 | - | 24 | 24 | 0 | 0 | 0 | OK |
| `ed25519-strict` | CC-2 | - | 354 | 354 | 0 | 0 | 0 | OK |
| `did-key` | CC-2 | - | 427 | 427 | 0 | 0 | 0 | OK |
| `ts-constants` | CC-3 | - | 29 | 29 | 0 | 0 | 0 | OK |
| `ts-constants-request` | CC-5 | - | 2 | 2 | 0 | 0 | 0 | OK |
| `created-at-differential` | CC-3 | `compat` | 3387 | 3387 | 0 | 0 | 150 | OK |
| `envelope-golden` | CC-3 | `compat` | 3 | 3 | 0 | 0 | 0 | OK |
| `envelope-golden-sign` | CC-4 | `compat` | 3 | 3 | 0 | 0 | 0 | OK |
| `envelope-differential` | CC-3 | `compat` | 3195 | 3195 | 0 | 0 | 19 | OK |
| `envelope-sign-differential` | CC-4 | `compat` | 364 | 364 | 0 | 0 | 3 | OK |
| `rfc9421` | CC-5 | - | 8 | 8 | 0 | 0 | 0 | OK |
| `rfc9421-differential` | CC-5 | - | 2086 | 2084 | 0 | 2 | 29 | OK |
| `mutiny-cycle-discovery` | CC-6a | - | 806 | 806 | 0 | 0 | 0 | OK |
| `blindmatch-local-matcher` | CC-6b | - | 579 | 579 | 0 | 0 | 0 | OK |

### 2. `--profile compat --strict-annotations`

With `--strict-annotations`, the runner requires the Rust/spec documented verdict on every
annotated case instead of accepting either the TypeScript or documented verdict. The TypeScript
packages diverge on **200** cases across 4 suites (all other 11 suites remain 0 failures):

- `created-at-differential [compat]`: 3237 pass, **150 fail** (`KD-07` — V8 legacy `Date.parse` forms outside the ES5 ISO profile).
- `envelope-differential [compat]`: 3176 pass, **19 fail** (`non_reproducible`: 10 `KD-07` V8 legacy dates + 9 `TS-PROTO-01` / `KD-56` top-level `__proto__` cases).
- `envelope-sign-differential [compat]`: 361 pass, **3 fail** (`non_reproducible`: 2 `KD-07` V8 legacy dates + 1 `KD-08` `seq = 2^53`).
- `rfc9421-differential`: 2056 pass (1 annotated), **28 fail**, 2 skipped (`KD-14` `uri_failclosed`: TS normalizes non-canonical WHATWG target URIs that Rust fails closed).

### 3. `--profile portable` (lenient annotations)

The TypeScript packages do not implement a strict `portable` profile switch; the adapter never
synthesizes portable rejections on their behalf. As a result (measured before the `ts-constants` split, not re-run since), 12/15 suites pass and **3** suites
surface **436** genuine TS vs `portable` spec divergences:

- `created-at-differential [portable]`: 3082/3387 pass, **305 fail** (`KD-07` — V8 `Date.parse` accepts non-RFC3339 forms forbidden by `CRP-ENV-005`).
- `envelope-differential [portable]`: 3083/3195 pass (19 annotated), **112 fail**:
  - 62 × `KD-08` (`seq >= 2^53` accepted by TS, rejected by portable `CRP-ENV-006`).
  - 29 × `KD-01` (leading UTF-8 BOM accepted on byte path by TS, rejected by portable `CRP-SER-002`).
  - 21 × `KD-07` (non-RFC3339 `createdAt` accepted by TS, rejected by portable `CRP-ENV-005`).
- `envelope-sign-differential [portable]`: 345/364 pass (3 annotated), **19 fail**:
  - 17 × `KD-07` (non-RFC3339 `createdAt` signed by TS, rejected by portable `CRP-ENV-005`).
  - 2 × `KD-10` (signing key does not match named `author` / `ext.signerKey`; accepted by TS, rejected by portable `CRP-ENV-024`).

### 4. Advisory suite (`--suite envelope-reasons`)

- `envelope-reasons [compat]`: 0/56 pass (56 fail).
- `envelope-reasons [portable]`: 0/58 pass (58 fail).
- Reason: TS `verifyProtocolEnvelope` does not emit the Proposed CR-PROTO-0002 §7 diagnostic `reason` slugs.

## Documented TS vs specification divergences (not hidden by adapter)

- **KD-01 (UTF-8 BOM):** TS `TextDecoder('utf-8')` strips leading UTF-8 BOM on byte inputs; `portable` rejects it (`CRP-SER-002`).
- **KD-04 (Raw size unit):** TS `parseStrictJson` measures `maxRawBytes` in UTF-16 code units on string inputs rather than UTF-8 bytes (`CRP-SER-003`).
- **KD-07 (`createdAt` grammar):** TS checks `Number.isFinite(Date.parse(s))` (V8 legacy + non-RFC3339 forms), whereas `compat` specifies the ES5 ISO subset and `portable` specifies strict RFC 3339 (`CRP-ENV-005`).
- **KD-08 (`seq` safe-integer upper bound):** TS accepts `seq >= 2^53`; `portable` requires `1 <= seq <= 2^53 - 1` (`CRP-ENV-006`).
- **KD-10 (Signer/key binding):** TS `signProtocolEnvelope` does not verify that the signing seed derives the named `author` or `ext.signerKey`; `portable` enforces this (`CRP-ENV-024`).
- **KD-14 (`uri_failclosed`):** TS accepts and normalizes non-canonical WHATWG target URIs (`default port`, `fragment`, `dot-segments`, `uppercase host`, etc.) that the conservative `CR-PROTO-0008` subset fails closed on.
- **KD-56 / `TS-PROTO-01` (IR-014, `__proto__`):** TS `verifyProtocolEnvelope` drops an unsigned top-level `__proto__` member during object copying; the Rust SDK and `protocol-port` treat it as a covered or forbidden member (9 cases in `envelope-differential` `non_reproducible`).
- **IR-010 / N1 (`did:key` strict decode):** TS `publicKeyFromDid` / `didKeyDecode` performs legacy syntax + multicodec + round-trip validation only (`CRP-DID-002/003`), accepting small-order, non-canonical, off-curve, and mixed-order keys until signature verification; strict decode vectors are tracked in `protocol/test-vectors/crypto/did-key-strict.json`.
