# Interface requests to the protocol / SDK team

Each request asks the protocol side for a decision or a change. Repo references were checked on 2026-12-16 (wave 1b). Labels: IMPLEMENTED (read or grepped here), PROPOSED (a resolution offered, not decided), UNVERIFIED (not checked here), OPEN (known gap, not fixed in this tree).

Line references are tagged with the commit they were read at: `7cfcb9e` is the pre-fix `main` commit; `ca5ac47` is the current branch HEAD (it contains the strict-verify WIP commits `0758d5c`, `65a6fc2`, `ca5ac47`). Where only one commit is named, the line was read at that commit and matches the working tree.

Priorities: **P1** blocks SDK or protocol work or is security-relevant; **P2** correctness or consistency; **P3** cleanup.

---

## IR-001: Make strict Ed25519 verification normative

- **Need.** One verify policy for every signed envelope. Today the policy differs by path, and it is changing during this run.
  - IMPLEMENTED at `7cfcb9e` (pre-fix): `packages/federation/src/envelope.ts:130-131` imported the key with `crypto.subtle.importKey('raw', ..., 'Ed25519', ...)` and called `crypto.subtle.verify`. This is the WebCrypto path, which varies per engine on small-order and non-canonical inputs.
  - IMPLEMENTED at `ca5ac47` (HEAD): the same function (`packages/federation/src/envelope.ts:136`) calls `ed25519VerifyStrict` (sync, `@classrup/security`) and then `ed25519VerifyStrictAsync`. The comment block is at L130-132. The `7cfcb9e` line numbers no longer apply.
  - IMPLEMENTED: `packages/federation/src/protocol/signatures/envelope.ts:618` and `:644` (`verifyProtocolEnvelope`, through `federationCryptoOps`) and `packages/security/src/cryptography/signatures/envelope.ts:804` (`ed25519VerifyStrictAsync`) use the strict verifier. The pure-JS implementation is `packages/security/src/cryptography/primitives.ts:578`.
  - OPEN: `packages/commerce/src/valuation/currency/snapshot.ts:67` and `:69` still call `crypto.subtle.importKey` and `crypto.subtle.verify` directly. This file is in the PR #205 area and was not edited here.
  - Root cause, OPEN (see IR-010): `publicKeyFromDid` accepts small-order keys, so the strict verifier is the only guard on that path.
  - Worker C reproduced a universal forgery on a small-order `did:key` against the pre-fix WebCrypto path (scratch run, `packages/federation/src/envelope.test.ts`). D did not re-run this.
- **Affected app behaviour.** Any PWA path that calls `verifyEnvelope` (`apps/pwa/src/barter.ts`, `publication-backup.ts`, `barter-runtime.ts`, `blindmatch-candidates.ts`, `main.ts`, `retained-backup.ts`; grep, IMPLEMENTED) can accept a signature another path rejects, depending on the browser engine (pre-fix). Protocol-port pins strict behaviour: malleable `S+L` is `PORT_SIGNATURE_INVALID` (IMPLEMENTED: `packages/protocol-port/README.md` L80-83).
- **Proposed resolution (PROPOSED).** Normative: RFC 8032 verify with malleability rejection (canonical `S < L`, reject small-order and mixed-order keys and `R`, reject non-canonical point encodings). The SDK and all TS paths use one pure implementation. WebCrypto is not used for verification. Add the RFC 8032 vector file (`tests/fixtures/federation/rfc8032.json`, IMPLEMENTED) plus malleability and small-order negatives to the vector corpus (IR-006).
- **Open detail (UNVERIFIED).** The exact cofactor algorithm of `ed25519VerifyStrict` was not read. The doc comment at `primitives.ts:572-577` states the intended behaviour (cofactorless equation, rejects `S >= L`, small-order and mixed-order `A` and `R`); the body was not checked against it.
- **Contract refs.** CTR-FED-001 FED-2; ADR-0016 §4 (signed statements). Compliance DIV-01 (matrix text still cites `envelope.ts:131` and is stale; see COORDINATION section 8).
- **Priority.** P1 (security-relevant).

## IR-002: One normative CID encoding (hex vs base64url) and a migration for existing records

- **Need.** Two encodings share the `sha256-` prefix.
  - IMPLEMENTED: legacy `packages/federation/src/envelope.ts:6` regex `^sha256-[a-f0-9]{64}$` (hex). The CID is built with `sha256Hex` at `envelope.ts:127` (verify) and `envelope.ts:146` (sign), at `ca5ac47`. At `7cfcb9e` the sign call was at L141.
  - IMPLEMENTED: `packages/comms/src/negotiation/consent/statement.ts:7` (`cidSchema`, hex), `:16` (`statementSchema` field `cid: cidSchema`), and `:27` (CID built with `sha256Hex`, hex).
  - IMPLEMENTED: `packages/federation/src/protocol/signatures/envelope.ts:262` `cidOf` builds the CID through `federationCryptoOps.sha256Base64url` (L285, base64url, 43 chars). `packages/security/src/cryptography/signatures/envelope.ts:32` `CID_RE` is base64url. (L19 of that file is an import line.)
  - ADR-0016 / CTR-FED-001 FED-7 and ID-9 say base64url.
- **Affected app behaviour.** A hex CID fails the base64url regex and the reverse. Stored records are keyed by the legacy CID: `apps/pwa/src/publication-backup.ts` sets `recordId` to `envelope.cid`. Changing the encoding without migration makes existing backups unreadable or duplicated.
- **Proposed resolution (PROPOSED).** Base64url is normative (matches ADR-0016). Legacy hex CIDs are accepted read-only in a one-off migration: recompute the base64url CID from the same JCS bytes, store both, and keep a mapping. No silent re-keying. Whether "legacy alpha envelopes" exist as a separate format is UNVERIFIED (a grep for `alpha` in `packages/federation/src` found no non-test hit).
- **Contract refs.** CTR-ID-001 ID-3 (superseded by ID-9); CTR-FED-001 FED-7. Compliance DIV-03.
- **Priority.** P1.

## IR-003: Money bounds, one normative decision

- **Need.** Four different money grammars.
  - IMPLEMENTED: `packages/kernel/src/validation/schemas.ts:51` `AMOUNT_RE = /^-?(0|[1-9][0-9]{0,77})$/` (up to 78 digits; `-0` handled by `signOk`).
  - IMPLEMENTED: `packages/commerce/src/valuation/precision/index.ts:19` `MAX = 10n ** 38n - 1n` (38 digits); `parseMinor` is at `:27`. `bounded()` returns `COMMERCE_MONEY_OVERFLOW`; `parseMinor` rejects `-0` (the `-0` part is UNVERIFIED in this pass).
  - IMPLEMENTED: `apps/pwa/src/listing-editor.ts:12` re-implements a non-negative grammar (`/^(0|[1-9][0-9]*)$/`, no bound); `packages/discovery/src/search/filter/index.ts:15` caps price at `MAX_PRICE_MINOR = 1_000_000_000_000` (1e12).
- **Affected app behaviour.** A value that passes the kernel schema (up to 78 digits) can fail commerce `money()` with overflow. The listing editor can reject input the schema allows.
- **Proposed resolution (PROPOSED).** Option A: 38 digits and `|amount| <= 10^38 - 1` everywhere, kernel narrows, PWA uses the kernel export. Option B: 78 digits everywhere, commerce widens (bigint makes this cheap). Recommendation: A, plus a check that no stored value exceeds 38 digits (UNVERIFIED: not checked). Decide `-0` once (reject).
- **Contract refs.** CTR-MNY-001 MNY-1, MNY-2. Compliance DIV-07.
- **Priority.** P2.

## IR-004: One error-code namespace for signature failure

- **Need.** Two codes for the same failure.
  - IMPLEMENTED: `FED_SIGNATURE_INVALID` in `packages/federation/src/protocol/signatures/envelope.ts:37` (`federationSignatureErrors`), the code CTR-FED-001 FED-2 names.
  - IMPLEMENTED: `SECURITY_SIGNATURE_INVALID` in `packages/security/src/cryptography/signatures/envelope.ts:36` (`securitySignatureErrors`).
  - IMPLEMENTED: the legacy `packages/federation/src/envelope.ts:136` throws plain `Error('Invalid signature')` with no code. The strict verify change (IR-001) did not add a code.
  - IMPLEMENTED: `packages/protocol-port/src/errors.ts` maps codes to `PORT_SIGNATURE_INVALID` through `LEGACY_CODE_MAP`.
- **Affected app behaviour.** UI and retry logic branch on codes. With plain `Error` strings, the PWA cannot tell a bad signature from a bad CID or a bad window (the errors are free text).
- **Proposed resolution (PROPOSED).** One code per failure, from the protocol namespace (`FED_SIGNATURE_INVALID`). Security keeps its own code only as an alias documented in the table. The legacy path returns a coded error instead of `Error` text. Codes are stable forever (CTR-ERR-001).
- **Contract refs.** CTR-FED-001 FED-2; CTR-ERR-001 ERR-1. Compliance DIV-09.
- **Priority.** P2 (P1 if the legacy path is kept after SDK migration).

## IR-005: JCS edge semantics

- **Need.** Two canonicalizers with different edges.
  - IMPLEMENTED: `packages/kernel/src/hash/canonical.ts` `canonicalJson` (`:36`): throws `TypeError` on `bigint` (L15-16); honours `toJSON` (L24-25); drops object members whose value is `undefined` (L30). Lone surrogates: not checked here (UNVERIFIED).
  - IMPLEMENTED: `packages/security/src/cryptography/primitives.ts` `canonicalizeBytes` (L208) calls `jcs(value, options)` and can enforce `maxBytes`. Its domain checks (rejecting non-JSON, lone surrogates, accessors) are per the scout, UNVERIFIED line by line.
  - IMPLEMENTED: `packages/federation/src/envelope.ts` `strictCanonicalJson` (`:42`) rejects lone surrogates, non-finite numbers, symbol keys, accessors, cycles and depth above 32, then calls kernel `canonicalJson`.
- **Affected app behaviour.** Bytes that differ between canonicalizers break CID and signature checks. Byte-identical output is only guaranteed for plain JSON with finite numbers.
- **Proposed resolution (PROPOSED).** Define the normative JSON domain: no `undefined` members, no `bigint`, no `toJSON` hook (values are plain JSON), no lone surrogates, finite numbers only, no duplicate keys. Number serialization per RFC 8785 section 3.2.2.3. Every adapter must reject out-of-domain input with the same code (`PORT_NOT_CANONICAL`). Add the edge cases as corpus cases (IR-006).
- **Contract refs.** CTR-FED-001 (JCS); ID-3 / FED-7. Compliance DIV-04.
- **Priority.** P2.

## IR-006: Canonical vector corpus export and versioning for SDK differential tests

- **Need.** A language-neutral corpus that both the TS adapter and any SDK run, with a version.
  - IMPLEMENTED: `tests/fixtures/federation/{envelope-golden,rfc8032,rfc8785,rfc9421}.json` (the scout counted these as consumed by `packages/federation/src/protocol/signatures/signatures.test.ts` and `packages/security/src/cryptography/*.test.ts`).
  - IMPLEMENTED: `tests/fixtures/federation/rfc8032.json` contains `smallOrderPublicKeys` (8 entries, counted by D with a node one-liner).
  - IMPLEMENTED (tracked at HEAD): `tests/fixtures/MANIFEST.json`.
  - IMPLEMENTED (WIP in HEAD, with uncommitted edits, worker B): `packages/protocol-port/src/corpus.ts` (`ConformanceCorpus` at `:31`; caller loads JSON, no `fs`), `vectors.ts`, `differential.ts` (`diffPorts`), `mutants.ts`.
  - State at wave 1 review: `ConformanceCorpus` did not carry the small-order or malleable vectors, so a non-strict verifier could pass conformance and differential checks. The working tree now references `smallOrderPublicKeys` in `packages/protocol-port/src/conformance.ts` and `vectors.test.ts` (grep only; D did not re-run the suite). Whether the vectors now cover every case is UNVERIFIED.
- **Affected app behaviour.** Without a shared corpus, "SDK matches TS" can only be tested by hand.
- **Proposed resolution (PROPOSED).** Versioned corpus `corpus_version` tied to the protocol label `contracts-2026-11+ADR-0016` (a label string, not a code constant; see COORDINATION section 1). Each case: `id`, input (base64url bytes or JSON text), expected `{ok:true,value}` or `{ok:false,code}`. Ship a SHA-256 manifest. Every case is asserted by at least one test (the scout's gate proposal). Include the small-order key cases (IR-010) and the malleable `S+L` cases.
- **Contract refs.** CTR-ID-001 (vectors); CTR-TST-001 (test contract, read it before finalising). Compliance gate proposals in the scout's `ci.missing_gates`.
- **Priority.** P1 (blocks SDK differential proof).

## IR-007: SDK binding surface: async, Result-style, typed errors, no throws for protocol failures

- **Need.** Stable function shapes for every binding.
- **Current state.** IMPLEMENTED in `packages/protocol-port/src/port.ts`: every method is `async`; protocol failures are values (`PortResult<T> = {ok:true,value} | {ok:false,error:{code,message,cause?}}`); a rejected promise means an adapter defect. `PortErrorCode` is a closed union defined in `packages/protocol-port/src/errors.ts:5-14` (`PORT_ERROR_CODES`): `PORT_SIGNATURE_INVALID`, `PORT_NOT_CANONICAL`, `PORT_CID_MISMATCH`, `PORT_UNSUPPORTED_VERSION`, `PORT_DID_UNSUPPORTED`, `PORT_EXT_REJECTED`, `PORT_INVALID_INPUT`, `PORT_INTERNAL`. (`PORT_EXT_REJECTED` was missing from earlier drafts of this list.)
- **Why values, not throws.** The canonicalizer in `packages/security` throws on non-JSON input. A Rust/WASM binding that traps becomes an exception with no recoverable code. A value channel keeps the error code recoverable.
- **Proposed resolution (PROPOSED).** The SDK exposes: async functions; `Result`-style return for every protocol failure; a closed error-code enum generated from one source; no panics or traps reachable from valid or invalid input (fuzz gate). The binding layer must not require callers to `free()` objects for ordinary calls (wasm-bindgen structs need manual `free`, see SDK_INTEGRATION.md).
- **Contract refs.** CTR-ERR-001 ERR-3 (domain functions return `Result`; throw is for programmer errors). CTR-SCH-001 (schema).
- **Priority.** P1.

## IR-008: Normative rules with no implementation found

These come from the scout's `contracts.rules`, status `not_implemented`. Grep for `chainGap`, `relay_removal` and `tolerance` over `packages/` and `apps/` (non-test `.ts` and `.mjs`) returned **no hits** when re-run by D in this pass. The scout's status is a grep guess, so treat it as a strong signal only.

- **FED-8: chain keying and gaps.** Chains keyed by `(author, signerKey, ext.stream)`, anchored on first sight, gaps released with `chainGap` after 24 h, forks only on `seq` collision. No `chainGap` or stream keying found. (Also FED-3's 24 h gap buffer: scout says partial.)
- **FED-9: relay removal.** Only author-signed tombstones are binding. Relay removal is a signed `classrup.federation.relay_removal/v1` advisory. The schema name appears but no non-test behaviour was found.
- **MNY-5: barter value tolerance.** Tolerance of `max(5% of larger side, absolute minimum)`; beyond it a compensation leg or explicit acceptance is required. No tolerance logic found outside tests.
- **Proposed resolution (PROPOSED).** Decide per rule: implement in SDK v1, defer with an ADR amendment, or retire. Recommendation: MNY-5 belongs in the app's mutiny layer, not the SDK, because it is a policy and not a byte rule. FED-8 and FED-9 are wire-visible and belong in the SDK's envelope rules.
- **Contract refs.** CTR-FED-001 FED-8, FED-9 (ADR-0016 amend.); CTR-MNY-001 MNY-5.
- **Priority.** P2 (decision needed; implementation not in this pass).

## IR-009: PWA CSP must allow WebAssembly if the SDK is WASM

- **Need.** A WASM SDK needs the browser to instantiate WebAssembly.
- **Current state.** IMPLEMENTED: `apps/pwa/index.html:8` has `Content-Security-Policy: default-src 'none'; script-src 'self'; ...` with no `wasm-unsafe-eval`. IMPLEMENTED: `tools/pages/package.mjs:9` `APP_CSP` is the same string and the packager refuses a different app-shell CSP (`:35`). No WASM is used anywhere in `apps/pwa` or `tools/pages` today.
- **Affected app behaviour.** Without a CSP change, `WebAssembly.instantiate` is blocked in browsers that gate it on `wasm-unsafe-eval` (UNVERIFIED for each engine: stated from general CSP knowledge, not checked against current docs here).
- **Proposed resolution (PROPOSED).** Add `'wasm-unsafe-eval'` to `script-src` in both places only when the WASM adapter ships, not before. Do not widen to `'unsafe-eval'`. Update `tools/pages/package.mjs` and the pages test in the same change. Owner of `apps/pwa/**` decides (PR #204/#194 area).
- **Contract refs.** SDK_INTEGRATION.md (stage 5).
- **Priority.** P2 (blocks WASM path only).

## IR-010: Reject small-order and non-canonical keys at DID decode (normative)

- **Need.** A `did:key` author is decoded into an Ed25519 public key with no check on the point itself.
  - IMPLEMENTED: `packages/security/src/cryptography/primitives.ts` `publicKeyFromDid` (`:87`) checks the DID pattern, the multicodec `0xed 0x01` and length 34 (L100), and that `didFromPublicKey(key) === did` (L102). It does not reject small-order keys or non-canonical point encodings. Strictness is left to the verifier.
  - IMPLEMENTED: the federation legacy and protocol paths call `publicKeyFromDid` and then the strict verifier (IR-001), so the strict verifier is the only guard. The same decoder feeds `packages/commerce/src/valuation/currency/snapshot.ts:67` (raw WebCrypto verify, OPEN, IR-001).
  - Reproduced by worker C in scratch (pre-fix): a small-order `did:key` yielded a universal forgery on the WebCrypto path. D did not re-run this.
- **Affected app behaviour.** Any consumer that reads `author` after a verify that does not use the strict verifier can accept an author key that no honest signer can use. A decoder that rejects these keys removes the class, not only the verifier path.
- **Proposed resolution (PROPOSED, normative).** `did:key` decode rejects: (a) small-order public keys (the 8 encodings in `tests/fixtures/federation/rfc8032.json` `smallOrderPublicKeys`); (b) non-canonical point encodings; (c) any DID string that does not round-trip. Port-level code: `PORT_DID_UNSUPPORTED` (`errors.ts`, already defined). Add the 8 keys as corpus negatives (IR-006). Owner: security package (PR #203 area: do not edit while #203 is open).
- **Contract refs.** CTR-FED-001 FED-2 (did:key author); ADR-0016 §4. Compliance DIV-06 (did:key: one decoder; schema-only checks elsewhere).
- **Priority.** P1 (security-relevant).

## IR-011: `federationCryptoOps` must not be a mutable process-wide global

- **Need.** `packages/federation/src/protocol/signatures/envelope.ts:48` declares `export const federationCryptoOps = { ... }` as a plain object literal. It is not frozen (no `Object.freeze` next to it), so its members are writable.
  - IMPLEMENTED: `federationCryptoOps` supplies the functions the protocol path uses: `sha256Base64url` (`:285`, CID), `ed25519Sign` (`:375`, signing), `ed25519VerifyStrict` (`:618`) and `ed25519VerifyStrictAsync` (`:644`, verification).
- **Affected app behaviour.** Any code in the same process that assigns a member (a test, a mock, or a bug) changes what `verifyProtocolEnvelope` does for every caller. A stub that returns `true` would make the protocol path accept forgeries, and the conformance suite would not catch it unless it runs in a separate process. No per-call injection exists, so a test hook and production code share the same object.
- **Proposed resolution (PROPOSED).** (1) `Object.freeze` the object in production. (2) Give tests an explicit options parameter (per-call or per-instance) instead of mutating the global. (3) Add a test asserting the members are non-writable and that verify uses the strict functions. Priority P2, raised to P1 if any non-test code path can assign to the object.
- **Contract refs.** None checked against CTR text in this pass (UNVERIFIED for any CTR clause). Related: IR-001, IR-010.
- **Priority.** P2.
