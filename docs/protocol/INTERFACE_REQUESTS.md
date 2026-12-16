# Interface requests to the protocol / SDK team

Each request asks the protocol side for a decision or a change. Repo references were checked on 2026-12-16. Labels: IMPLEMENTED (read or grepped here), PROPOSED (a resolution offered, not decided), UNVERIFIED (not checked here).

Priorities: **P1** blocks SDK or protocol work or is security-relevant; **P2** correctness or consistency; **P3** cleanup.

---

## IR-001: Make strict Ed25519 verification normative

- **Need.** One verify policy for every signed envelope. Today two policies exist.
  - IMPLEMENTED at `HEAD`: `packages/federation/src/envelope.ts:130-131` imports the key with `crypto.subtle.importKey('raw', ..., 'Ed25519', ...)` and calls `crypto.subtle.verify`. This is the WebCrypto path, which varies per engine on small-order and non-canonical inputs (the file's own comment says so).
  - IMPLEMENTED in the working tree (uncommitted, worker C): the same function now calls `ed25519VerifyStrict` from `@classrup/security`.
  - IMPLEMENTED: `packages/federation/src/protocol/signatures/envelope.ts` (verify at about L601-644) and `packages/security/src/cryptography/signatures/envelope.ts` use the strict verifier (`packages/security/src/cryptography/primitives.ts:578`, pure JS).
- **Affected app behaviour.** Any PWA path that calls `verifyEnvelope` (`apps/pwa/src/barter.ts`, `publication-backup.ts`, `barter-runtime.ts`, `blindmatch-candidates.ts`, `main.ts`, `retained-backup.ts`) can accept a signature the other path rejects, depending on the browser engine. Protocol-port pins strict behaviour: malleable `S+L` is `PORT_SIGNATURE_INVALID` (IMPLEMENTED: `packages/protocol-port/README.md`).
- **Proposed resolution (PROPOSED).** Normative: RFC 8032 verify with malleability rejection (canonical `S < L`, reject small-order keys and non-canonical point encodings). The SDK and all TS paths use one pure implementation. WebCrypto is not used for verification. Add the RFC 8032 vector file (`tests/fixtures/federation/rfc8032.json`, IMPLEMENTED) plus malleability negatives to the vector corpus (IR-006).
- **Open detail (UNVERIFIED).** The exact cofactor semantics of `ed25519VerifyStrict` were not read in this pass.
- **Contract refs.** CTR-FED-001 FED-2; ADR-0016 §4 (signed statements). Compliance DIV-01.
- **Priority.** P1 (security-relevant).

## IR-002: One normative CID encoding (hex vs base64url) and a migration for existing records

- **Need.** Two encodings share the `sha256-` prefix.
  - IMPLEMENTED: legacy `packages/federation/src/envelope.ts:4-5` regex `^sha256-[a-f0-9]{64}$` (hex). CID is built from `sha256Hex` (`envelope.ts:93,120`).
  - IMPLEMENTED: `packages/comms/src/negotiation/consent/statement.ts:7,25` uses hex too.
  - IMPLEMENTED: `packages/federation/src/protocol/signatures/envelope.ts:262` `cidOf` uses base64url (43 chars). `packages/security/src/cryptography/signatures/envelope.ts:19` `CID_RE` is base64url.
  - ADR-0016 / CTR-FED-001 FED-7 and ID-9 say base64url.
- **Affected app behaviour.** A hex CID fails the base64url regex and the reverse. Stored records are keyed by the legacy CID: `apps/pwa/src/publication-backup.ts` sets `recordId` to `envelope.cid`. Changing the encoding without migration makes existing backups unreadable or duplicated.
- **Proposed resolution (PROPOSED).** Base64url is normative (matches ADR-0016). Legacy hex CIDs are accepted read-only in a one-off migration: recompute the base64url CID from the same JCS bytes, store both, and keep a mapping. No silent re-keying. Whether "legacy alpha envelopes" exist as a separate format is UNVERIFIED (a grep for `alpha` in `packages/federation/src` found no non-test hit).
- **Contract refs.** CTR-ID-001 ID-3 (superseded by ID-9); CTR-FED-001 FED-7. Compliance DIV-03.
- **Priority.** P1.

## IR-003: Money bounds, one normative decision

- **Need.** Four different money grammars.
  - IMPLEMENTED: `packages/kernel/src/validation/schemas.ts:51` `AMOUNT_RE = /^-?(0|[1-9][0-9]{0,77})$/` (up to 78 digits; `-0` handled by `signOk`).
  - IMPLEMENTED: `packages/commerce/src/valuation/precision/index.ts:19` `MAX = 10n ** 38n - 1n` (38 digits); `bounded()` returns `COMMERCE_MONEY_OVERFLOW`; `parseMinor` rejects `-0`.
  - IMPLEMENTED: `apps/pwa/src/listing-editor.ts:12` re-implements a non-negative grammar; `packages/discovery/src/search/filter/index.ts:15` caps price at `1e12`.
- **Affected app behaviour.** A value that passes the kernel schema (up to 78 digits) can fail commerce `money()` with overflow. The listing editor can reject input the schema allows.
- **Proposed resolution (PROPOSED).** Option A: 38 digits and `|amount| <= 10^38 - 1` everywhere, kernel narrows, PWA uses the kernel export. Option B: 78 digits everywhere, commerce widens (bigint makes this cheap). Recommendation: A, plus a check that no stored value exceeds 38 digits (UNVERIFIED: not checked). Decide `-0` once (reject).
- **Contract refs.** CTR-MNY-001 MNY-1, MNY-2. Compliance DIV-07.
- **Priority.** P2.

## IR-004: One error-code namespace for signature failure

- **Need.** Two codes for the same failure.
  - IMPLEMENTED: `FED_SIGNATURE_INVALID` in `packages/federation/src/protocol/signatures/envelope.ts` (`federationSignatureErrors`), the code CTR-FED-001 FED-2 names.
  - IMPLEMENTED: `SECURITY_SIGNATURE_INVALID` in `packages/security/src/cryptography/signatures/envelope.ts` (`securitySignatureErrors`).
  - IMPLEMENTED: the legacy `packages/federation/src/envelope.ts` throws plain `Error('Invalid signature')` with no code.
  - IMPLEMENTED: `packages/protocol-port/src/errors.ts` maps codes to `PORT_SIGNATURE_INVALID` through `LEGACY_CODE_MAP`.
- **Affected app behaviour.** UI and retry logic branch on codes. With plain `Error` strings, the PWA cannot tell a bad signature from a bad CID or a bad window (the errors are free text).
- **Proposed resolution (PROPOSED).** One code per failure, from the protocol namespace (`FED_SIGNATURE_INVALID`). Security keeps its own code only as an alias documented in the table. The legacy path returns a coded error instead of `Error` text. Codes are stable forever (CTR-ERR-001).
- **Contract refs.** CTR-FED-001 FED-2; CTR-ERR-001 ERR-1. Compliance DIV-09.
- **Priority.** P2 (P1 if the legacy path is kept after SDK migration).

## IR-005: JCS edge semantics

- **Need.** Two canonicalizers with different edges.
  - IMPLEMENTED: `packages/kernel/src/hash/canonical.ts` `canonicalJson`: drops object members whose value is `undefined` (about L30-33); honours `toJSON` (L24-25); throws `TypeError` on `bigint` (L15-16). Lone surrogates: not checked here (UNVERIFIED).
  - IMPLEMENTED: `packages/security/src/cryptography/primitives.ts` `canonicalizeBytes` (L208) calls `jcs(value, options)` and can enforce `maxBytes`. Its domain checks (rejecting non-JSON, lone surrogates, accessors) are per the scout, UNVERIFIED line by line.
  - IMPLEMENTED: `packages/federation/src/envelope.ts` `strictCanonicalJson` rejects lone surrogates, non-finite numbers, symbol keys, accessors, cycles and depth above 32, then calls kernel `canonicalJson`.
- **Affected app behaviour.** Bytes that differ between canonicalizers break CID and signature checks. Byte-identical output is only guaranteed for plain JSON with finite numbers.
- **Proposed resolution (PROPOSED).** Define the normative JSON domain: no `undefined` members, no `bigint`, no `toJSON` hook (values are plain JSON), no lone surrogates, finite numbers only, no duplicate keys. Number serialization per RFC 8785 section 3.2.2.3. Every adapter must reject out-of-domain input with the same code (`PORT_NOT_CANONICAL`). Add the edge cases as corpus cases (IR-006).
- **Contract refs.** CTR-FED-001 (JCS); ID-3 / FED-7. Compliance DIV-04.
- **Priority.** P2.

## IR-006: Canonical vector corpus export and versioning for SDK differential tests

- **Need.** A language-neutral corpus that both the TS adapter and any SDK run, with a version.
  - IMPLEMENTED: `tests/fixtures/federation/{envelope-golden,rfc8032,rfc8785,rfc9421}.json` (the scout counted these as consumed by `packages/federation/src/protocol/signatures/signatures.test.ts` and `packages/security/src/cryptography/*.test.ts`).
  - IMPLEMENTED (untracked, worker A/B): `tests/fixtures/MANIFEST.json`.
  - IMPLEMENTED (untracked, worker B): `packages/protocol-port/src/corpus.ts` (`ConformanceCorpus` shape; caller loads JSON, no `fs`), `vectors.ts`, `differential.ts` (`diffPorts`), `mutants.ts`.
- **Affected app behaviour.** Without a shared corpus, "SDK matches TS" can only be tested by hand.
- **Proposed resolution (PROPOSED).** Versioned corpus `corpus_version` tied to `contracts-2026-11+ADR-0016`. Each case: `id`, input (base64url bytes or JSON text), expected `{ok:true,value}` or `{ok:false,code}`. Ship a SHA-256 manifest. Every case is asserted by at least one test (the scout's gate proposal).
- **Contract refs.** CTR-ID-001 (vectors); CTR-TST-001 (test contract, read it before finalising). Compliance gate proposals in the scout's `ci.missing_gates`.
- **Priority.** P1 (blocks SDK differential proof).

## IR-007: SDK binding surface: async, Result-style, typed errors, no throws for protocol failures

- **Need.** Stable function shapes for every binding.
- **Current state.** IMPLEMENTED in `packages/protocol-port/src/port.ts`: every method is `async`; protocol failures are values (`PortResult<T> = {ok:true,value} | {ok:false,error:{code,message,cause?}}`); a rejected promise means an adapter defect; `PortErrorCode` is a closed union (`PORT_SIGNATURE_INVALID`, `PORT_NOT_CANONICAL`, `PORT_CID_MISMATCH`, `PORT_UNSUPPORTED_VERSION`, `PORT_DID_UNSUPPORTED`, `PORT_INVALID_INPUT`, `PORT_INTERNAL`).
- **Why values, not throws.** The canonicalizer in `packages/security` throws on non-JSON input. A Rust/WASM binding that traps becomes an exception with no recoverable code. A value channel keeps the error code recoverable.
- **Proposed resolution (PROPOSED).** The SDK exposes: async functions; `Result`-style return for every protocol failure; a closed error-code enum generated from one source; no panics or traps reachable from valid or invalid input (fuzz gate). The binding layer must not require callers to `free()` objects for ordinary calls (wasm-bindgen structs need manual `free`, see SDK_INTEGRATION.md).
- **Contract refs.** CTR-ERR-001 ERR-3 (domain functions return `Result`; throw is for programmer errors). CTR-SCH-001 (schema).
- **Priority.** P1.

## IR-008: Normative rules with no implementation found

These come from the scout's `contracts.rules`, status `not_implemented`. Grep for `chainGap`, `relay_removal` and `tolerance` over `packages/` and `apps/` found **no non-test hits** (IMPLEMENTED, this pass). The scout's status is a grep guess, so treat it as a strong signal only.

- **FED-8: chain keying and gaps.** Chains keyed by `(author, signerKey, ext.stream)`, anchored on first sight, gaps released with `chainGap` after 24 h, forks only on `seq` collision. No `chainGap` or stream keying found. (Also FED-3's 24 h gap buffer: scout says partial.)
- **FED-9: relay removal.** Only author-signed tombstones are binding. Relay removal is a signed `classrup.federation.relay_removal/v1` advisory. The schema name appears but no non-test behaviour was found.
- **MNY-5: barter value tolerance.** Tolerance of `max(5% of larger side, absolute minimum)`; beyond it a compensation leg or explicit acceptance is required. No tolerance logic found outside tests.
- **Proposed resolution (PROPOSED).** Decide per rule: implement in SDK v1, defer with an ADR amendment, or retire. Recommendation: MNY-5 belongs in the app's mutiny layer, not the SDK, because it is a policy and not a byte rule. FED-8 and FED-9 are wire-visible and belong in the SDK's envelope rules.
- **Contract refs.** CTR-FED-001 FED-8, FED-9 (ADR-0016 amend.); CTR-MNY-001 MNY-5.
- **Priority.** P2 (decision needed; implementation not in this pass).

## IR-009: PWA CSP must allow WebAssembly if the SDK is WASM

- **Need.** A WASM SDK needs the browser to instantiate WebAssembly.
- **Current state.** IMPLEMENTED: `apps/pwa/index.html:8` has `Content-Security-Policy: default-src 'none'; script-src 'self'; ...` with no `wasm-unsafe-eval`. IMPLEMENTED: `tools/pages/package.mjs:9` `APP_CSP` is the same string and the packager refuses a different app-shell CSP (L35). No WASM is used anywhere in `apps/pwa` or `tools/pages` today.
- **Affected app behaviour.** Without a CSP change, `WebAssembly.instantiate` is blocked in browsers that gate it on `wasm-unsafe-eval` (UNVERIFIED for each engine: stated from general CSP knowledge, not checked against current docs here).
- **Proposed resolution (PROPOSED).** Add `'wasm-unsafe-eval'` to `script-src` in both places only when the WASM adapter ships, not before. Do not widen to `'unsafe-eval'`. Update `tools/pages/package.mjs` and the pages test in the same change. Owner of `apps/pwa/**` decides (PR #204/#194 area).
- **Contract refs.** SDK_INTEGRATION.md (stage 5).
- **Priority.** P2 (blocks WASM path only).
