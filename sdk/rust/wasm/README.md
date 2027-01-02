# `classrupted-wasm`

Standalone, portable WebAssembly (`wasm-bindgen`) binding crate for [`classrupted-sdk`](../crates/classrupted-sdk).

> **Standalone crate:** This directory carries its own `[workspace]` table and `Cargo.lock` so `wasm-bindgen` never enters native or `no_std` builds of the protocol crates under `sdk/rust/crates/*`. It is `publish = false` (see `protocol/specifications/OWNER-DECISIONS.md` OD-01 / OD-06).

## Design Contract (IR-007 & `docs/protocol/SDK_INTEGRATION.md`)

- **Zero exported struct handles:** No JS classes requiring manual `.free()`. Only plain JSON strings, primitive numbers, and `Uint8Array` slices cross the WASM boundary.
- **Zero throws or panics for protocol failures:** Every exported function catches all errors and returns a JSON-encoded `Result` envelope:
  - Success: `{"ok":true,"value":...}`
  - Failure: `{"ok":false,"error":{"code":"...","reason":...,"message":"..."}}`
  - Error messages never include input excerpts or secret/key material (CRP-SEC-071/075).
- **Pure Rust core:** All business logic lives in `src/api.rs` (`#[forbid(unsafe_code)]`) and is tested natively via `cargo test`; `src/lib.rs` contains only thin `#[wasm_bindgen]` delegation wrappers.
- **General-purpose protocol surface:** Not coupled to any specific application; usable in Node.js, browsers (`--target web`), bundlers (`--target bundler`), or Deno (`--target deno`).
- **Default envelope profile:** `sign_envelope`, `verify_envelope_bytes`, and `verify_envelope_text` default to `"portable"` (spec-strict: rejects leading UTF-8 BOM, enforces RFC 3339 `createdAt`, enforces signer-key match at signing). Pass `{"profile":"compat"}` explicitly when legacy TypeScript parity is required.
- **Browser CSP note (IR-009):** Instantiating WebAssembly in a browser page with a strict CSP requires `'wasm-unsafe-eval'` in `script-src` (never `'unsafe-eval'`).

## Exported Surface

| WASM Export | JS Wrapper (`js/index.mjs`) | Purpose |
|---|---|---|
| `sdk_info()` | `sdkInfo()` | Protocol version, SDK version, enabled features, Unicode table version |
| `canonicalize_json(raw_utf8)` | `canonicalizeJson(rawUtf8)` | Strict RFC 8259 parse + RFC 8785 JCS canonicalization |
| `parse_strict_json(raw_utf8, options_json)` | `parseStrictJson(rawUtf8, options?)` | Strict JSON parse with explicit depth/size/float/BOM options |
| `sha256_base64url(bytes)` | `sha256Base64url(bytes)` | Unpadded base64url SHA-256 digest |
| `base64url_encode(bytes)` | `base64urlEncode(bytes)` | Canonical unpadded base64url encode |
| `base64url_decode(text, max_bytes)` | `base64urlDecode(text, maxBytes)` | Canonical unpadded base64url decode with size limit |
| `did_key_encode(public_key)` | `didKeyEncode(publicKey)` | Encode 32-byte Ed25519 public key to `did:key:z...` |
| `did_key_decode(did)` | `didKeyDecode(did)` | Decode canonical Ed25519 `did:key:z...` |
| `did_key_decode_strict(did)` | `didKeyDecodeStrict(did)` | Strictly decode Ed25519 `did:key:z...` (rejects non-canonical, off-curve, small-order, and non-torsion-free keys; IR-010 / `CRP-DID-006`) |
| `ed25519_public_key(seed)` | `ed25519PublicKey(seed)` | Derive 32-byte Ed25519 public key + `did:key` from 32-byte seed |
| `ed25519_sign(seed, message)` | `ed25519Sign(seed, message)` | Deterministic RFC 8032 Ed25519 signing |
| `ed25519_verify_strict(pk, msg, sig)` | `ed25519VerifyStrict(pk, msg, sig)` | Strict Ed25519 verify (rejects small-order/torsion keys & malleable `S`) |
| `cid_of_envelope(envelope_json)` | `cidOfEnvelope(envelope)` | Compute canonical `sha256-...` content id |
| `sign_envelope(draft_json, seed, options_json)` | `signEnvelope(draft, seed, options?)` | Build & sign a canonical protocol envelope (supports `strictDidKeys`) |
| `verify_envelope_bytes(raw_bytes, options_json)` | `verifyEnvelopeBytes(rawBytes, options?)` | Verify envelope bytes through VS01..VS12; returns verified metadata + `canonical` JSON (supports opt-in `strictDidKeys` and `rejectReservedProto`, both default `false`) |
| `verify_envelope_text(raw_text, options_json)` | `verifyEnvelopeText(rawText, options?)` | Verify envelope UTF-8 text through VS01..VS12; returns verified metadata + `canonical` JSON (supports opt-in `strictDidKeys` and `rejectReservedProto`, both default `false`) |
| `compute_content_digest(body)` | `computeContentDigest(body)` | Compute RFC 9530 `Content-Digest` (`sha-256=:...:`) |
| `verify_content_digest(header, body)` | `verifyContentDigest(header, body)` | Verify RFC 9530 `Content-Digest` |
| `sign_request(input_json, seed)` | `signRequest(input, seed)` | Sign HTTP request headers per RFC 9421 (CR-PROTO-0008) |
| `build_relay_batch(input_json, seed)` | `buildRelayBatch(input, seed)` | Build and sign a relay inbox batch: canonical body, relay profile, `nonce = batchId`, 1..100 envelopes |
| `discover_cycles(input_json)` | `discoverCycles(input)` | Bounded elementary barter cycle discovery (CR-PROTO-0004) |
| `match_local_candidates(input_json)` | `matchLocalCandidates(input)` | Deterministic BlindMatch local candidate matcher (CR-PROTO-0005) |
| `chain_decide(envelope_text, input_json, options_json)` | `chainDecide(envelopeText, input, options?)` | Verify an envelope, then place it: duplicate, held on fork, fork, anchor, next, backfill, reanchor or buffer (CRP-ENV-070/071) |
| `chain_drain(input_json)` | `chainDrain(input)` | Release buffered rows of one chain that follow its head |
| `chain_expired(input_json)` | `chainExpired(input)` | Release rows past the 24 h window with `chainGap`, plus the ranges to fetch |
| `chain_verify(input_json)` | `chainVerify(input)` | Segments, gaps and forks of one stored chain |
| `tombstone_effect(input_json)` | `tombstoneEffect(input)` | Whether a verified tombstone or relay removal deletes, waits, or only advises (CRP-ENV-072). For an unseen target pass `issuerPending` and `tenantPending`; over 50 and 1000 it returns `RATE_LIMITED` |
| `check_record_time(input_json)` | `checkRecordTime(input)` | `createdAt` at most 10 minutes ahead and within `maxAge` (CRP-ENV-073) |
| `record_supersedes(input_json)` | `recordSupersedes(input)` | Supersession by registry version or per-chain `seq`, never `createdAt` |
| `build_signature_base(input_json)` | `buildSignatureBase(input)` | Build RFC 9421 signature base string (CR-PROTO-0008) |
| `verify_request(input_json)` | `verifyRequest(input)` | Stateless RFC 9421 HTTP request verification with caller-supplied `keys`, `resolverThrows`, and `seenNonces` (CR-PROTO-0008) |
| `canonical_ring(input_json)` | `canonicalRing(input)` | Rotate an elementary barter cycle to its canonical ring order (CR-PROTO-0004) |
| `cycle_key(input_json)` | `cycleKey(input)` | Compute deterministic SHA-256 base64url cycle key for an elementary ring (CR-PROTO-0004) |
| `rank_relevance(input_json)` | `rankRelevance(input)` | Score and deterministically sort relevance candidates (`{candidates, config?, context}`) |
| `rerank_fairness(input_json)` | `rerankFairness(input)` | Apply author-cap, new-author-slot, and promoted-share fairness reranking (`{candidates, pageParams, options}`) |
| `rerank_fairness_windowed(input_json)` | `rerankFairnessWindowed(input)` | Apply cross-page windowed fairness reranking with carry state (`{candidates, pageParams, options}`) |
| `audit_fairness_page(input_json)` | `auditFairnessPage(input)` | Audit a reranked page against fairness invariants (`{items, options?}`) |

## JavaScript package

`js/` is the package `classrupted-wasm` (not published). `node js/build.mjs` (or `npm run build` inside `js/`)
writes `js/dist/node` and `js/dist/web`, which git ignores.

| Import | Contains |
|---|---|
| `classrupted-wasm` | `loadNodeWasm()`, `createClassRuptedWasm(raw)` |
| `classrupted-wasm/relay` | `sendRelayBatch(url, batch, options?)` for a relay inbox |
| `classrupted-wasm/builders` | `buildListing`, `buildProfile`, `buildTombstone`, `publicHour` |
| `classrupted-wasm/web` | the `--target web` bindings |

A quickstart against `apps/relay` is in [`../README.md`](../README.md).

## Building & Testing

Keep build outputs (`CARGO_TARGET_DIR` and `wasm-bindgen --out-dir`) outside the git repository so `target/` and `pkg/` are never checked in:

```bash
export CARGO_TARGET_DIR=/tmp/classrupted-wasm-target

# 1. Native Rust unit/integration tests and lints
cargo clippy --all-targets -- -D warnings
cargo test

# 2. Release WebAssembly build (wasm32-unknown-unknown)
cargo build --target wasm32-unknown-unknown --release

# 3. Generate Node.js bindings with wasm-bindgen (version must match Cargo.toml: 0.2.130)
wasm-bindgen --target nodejs \
  --out-dir "$CARGO_TARGET_DIR/wasm-pkg" \
  "$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/classrupted_wasm.wasm"

# 4. Run end-to-end Node.js tests against the compiled .wasm binary
WASM_PKG_DIR="$CARGO_TARGET_DIR/wasm-pkg" node --test tests/node-wasm.test.mjs
```

For browser ESM usage:

```bash
wasm-bindgen --target web \
  --out-dir "$CARGO_TARGET_DIR/wasm-web" \
  "$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/classrupted_wasm.wasm"
```

```js
import init, * as raw from './wasm-web/classrupted_wasm.js';
import { createClassRuptedWasm } from './js/index.mjs';

await init();
const sdk = createClassRuptedWasm(raw);
const info = sdk.sdkInfo();
```
