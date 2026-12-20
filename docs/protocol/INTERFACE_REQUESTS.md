# Interface requests to the protocol / SDK team

Each request asks the protocol side for a decision or a change. Repo references were checked on 2026-12-16 (wave 1b); IR-012..IR-018 were added in wave 2 from the wave 2 reviews and carry their own labels. Labels: IMPLEMENTED (read or grepped here), PROPOSED (a resolution offered, not decided), UNVERIFIED (not checked here), OPEN (known gap, not fixed in this tree).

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
- **Contract refs.** CTR-FED-001 FED-2; ADR-0016 §4 (signed statements). Compliance DIV-01 (the matrix row cites `envelope.ts:136` and describes the fix; see COORDINATION section 8).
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
- **Proposed resolution (PROPOSED).** Define the normative JSON domain: no `undefined` members, no `bigint`, no `toJSON` hook (values are plain JSON), no lone surrogates, finite numbers only, no duplicate keys. Number serialization per RFC 8785 section 3.2.2.3. Every adapter must reject out-of-domain input with the same code: `PORT_CANONICALIZATION_FAILED` for an in-memory value outside the JSON domain, `PORT_NOT_CANONICAL` for wire text that is not strict JSON (the port splits the two; see `PORT_ERROR_MEANING` in `errors.ts`). Add the edge cases as corpus cases (IR-006).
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

- **Status (2026-12-20):** **IMPLEMENTED on `main` (`6217d5ad`)** in `sdk/rust/` (`classrupted-sdk` + standalone `sdk/rust/wasm` `classrupted-wasm`, exposing 21 plain-JSON `Result` functions with zero exported `.free()` handles and zero throws/panics); `createRustSdkPort` implements `ProtocolPort` (`packages/protocol-port`) over `classrupted-wasm` while `legacy-ts` remains the app default.
- **Need.** Stable function shapes for every binding.
- **Current state.** IMPLEMENTED in `packages/protocol-port/src/port.ts`: every method is `async`; protocol failures are values (`PortResult<T> = {ok:true,value} | {ok:false,error:{code,message,cause?}}`); a rejected promise means an adapter defect. `PortErrorCode` is a closed union defined in `packages/protocol-port/src/errors.ts` (`PORT_ERROR_CODES`, 11 codes, each with a one-line meaning in `PORT_ERROR_MEANING`): `PORT_SIGNATURE_INVALID`, `PORT_NOT_CANONICAL`, `PORT_CANONICALIZATION_FAILED`, `PORT_ENVELOPE_INVALID`, `PORT_LIMIT_EXCEEDED`, `PORT_CID_MISMATCH`, `PORT_UNSUPPORTED_VERSION`, `PORT_DID_UNSUPPORTED`, `PORT_EXT_REJECTED`, `PORT_INVALID_INPUT`, `PORT_INTERNAL`. The list changes with the code: `errors.test.ts` pins that every code has a meaning row, so read the file, not this paragraph, for the current set.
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

- **Status (2026-12-20):** **IMPLEMENTED on `main` (`6217d5ad`) in Rust SDK (`AUD-02` resolved; `CRP-DID-006` / `KD-63`):** `classrupted-crypto` provides `ed25519::validate_public_key_strict` and `public_key_from_did_strict`, `classrupted-core` provides opt-in `VerifyOptions::strict_did_keys(true)` / `SignOptions::strict_did_keys(true)`, and `classrupted-wasm` exposes `did_key_decode_strict` / `strictDidKeys` (59 synthetic vectors in `protocol/test-vectors/crypto/did-key-strict.json`). `classrupted-core` default remains `false` pending `OD-29` (`OD-29-portable-default-and-strict-did.patch` staged). On the TypeScript side, `packages/security/src/cryptography/primitives.ts:87` `publicKeyFromDid` remains structural-only (strict point checks stay in the verifier; commerce snapshot fixed in IR-013).
- **Need.** A `did:key` author is decoded into an Ed25519 public key with no check on the point itself.
  - IMPLEMENTED: `packages/security/src/cryptography/primitives.ts` `publicKeyFromDid` (`:87`) checks the DID pattern, the multicodec `0xed 0x01` and length 34 (L100), and that `didFromPublicKey(key) === did` (L102). It does not reject small-order keys or non-canonical point encodings. Strictness is left to the verifier.
  - IMPLEMENTED: the federation legacy and protocol paths call `publicKeyFromDid` and then the strict verifier (IR-001), so the strict verifier is the only guard. The same decoder feeds `packages/commerce/src/valuation/currency/snapshot.ts:67` (raw WebCrypto verify at wave 1b; fixed on `main` in PR #215, see IR-013).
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

## IR-012: `ed25519VerifyStrictAsync` alone is not engine independent for a mixed-order R

- **Need.** The async strict verifier must give the same verdict on every JS engine, as the sync one does.
  - IMPLEMENTED (read): `packages/security/src/cryptography/primitives.ts:616` `ed25519VerifyStrictAsync` rejects a non-canonical S (`:628`), a non-canonical or small-order R (`:630`) and a non-canonical, small-order or non-torsion-free key through `getValidatedPublicKeyEntry` (`:633`, defined `:528-551`). It then hands the verdict to WebCrypto (`importKey` `:646`, `verify` `:653`). A mixed-order R (R with a torsion component that is not small order) passes every precheck, so an engine that checks the cofactored equation can accept what the sync strict verifier (`:599` and the cofactorless equation) rejects.
  - UNVERIFIED by G1 (reviewer scratch run): with an honest prime-order key and R = rB + T8, Node 22 returned false; with `crypto.subtle.verify` forced true to simulate a cofactored engine, `ed25519VerifyStrict` returned false and `ed25519VerifyStrictAsync` returned true.
  - Callers that use the async verifier alone: `packages/federation/src/protocol/signatures/envelope.ts:644`, `packages/federation/src/protocol/signatures/http-sig.ts:542`, `packages/security/src/cryptography/signatures/envelope.ts:804`. The legacy `packages/federation/src/envelope.ts:136` also requires the sync result, for this reason.
- **Affected app behaviour.** Signature uniqueness and malleability across engines. Impact is low: forging needs the signer's own secret, because k depends on R.
- **Proposed resolution (PROPOSED).** In `ed25519VerifyStrictAsync`, return false unless `ed25519VerifyStrict(sig, msg, pub)` is true, then consult the engine (this also removes the double validation of the key). Add a mixed-order-R vector to the corpus (IR-006). Owner: security team (PR #203 area: do not edit `packages/security/**` while #203 is open). Related: IR-001, IR-010; matrix DIV-01. Cost note (measured in this repo): running the pure-JS strict leg on every call roughly doubled `verifyEnvelope` re-verification time (`tests/integration/mutiny-persistence.test.ts` 26 s -> 57-60 s, over its 60 s timeout) and the protocol-path T12 budget (p50 <= 2 ms) is already tight, so the owner should pair this change with a verified-signature memo (federation's `verifyEnvelope` keeps one keyed by author, cid and signature) or a cheaper torsion test for R.
- **Contract refs.** CTR-FED-001 FED-2.
- **Priority.** P2.

## IR-013: Commerce currency snapshot verifies with raw WebCrypto

- **Status (2026-12-20): FIXED on `main` (PR #215, verified at `6217d5ad`).** `packages/commerce/src/valuation/currency/snapshot.ts:71` now calls `ed25519VerifyStrict(decodeBase64url(envelope.signature, 64), bytes, publicKeyFromDid(trustedSignerDid))` directly; no raw `crypto.subtle.verify` call remains there.
- **Need (historical).** Previously `packages/commerce/src/valuation/currency/snapshot.ts:67-69` called `crypto.subtle.importKey('raw', publicKeyFromDid(trustedSignerDid), 'Ed25519', ...)` and `crypto.subtle.verify('Ed25519', ...)` directly. Its verdict depended on the engine for small-order, non-canonical and malleable inputs.
- **Affected app behaviour.** The trusted signer is the pinned `trustedSignerDid` from release config, so exposure was limited to a bad release key or signature malleability. On an engine without raw Ed25519 import it failed closed (`PRECONDITION_FAILED`).
- **Contract refs.** CTR-FED-001 FED-2 (policy), compliance DIV-01.
- **Priority.** P2 (resolved).

## IR-014: `prepareProtocolVerification` accepts an unsigned top-level `__proto__` member

- **Status (2026-12-20): FIXED in TS `main` (PR #215, Option B / `KD-56`); Rust SDK gated on `OD-34`.** `packages/federation/src/protocol/signatures/envelope.ts` (`parseStrictRaw`, `prepareProtocolVerification`, `cidOf`, and `signProtocolEnvelope`) rejects any own top-level `__proto__` member with `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE` (`params: { reason: 'reserved_member' }`) after strict parse and `ext` checks and before version/structure checks, and `prepareProtocolVerification` builds `unsignedBody` with `Object.create(null)` (`packages/federation/src/protocol/signatures/proto-member.test.ts`; nested `__proto__` inside `payload` remains valid JCS data). PR #226 aligned the 9 `proto-top-level-*` vector expectations in `protocol/test-vectors/federation/envelope-differential.json` with PR #215 **without** resolving `OD-34`: `classrupted-core` still treats top-level `__proto__` as an ordinary member covered by `cid`/`sig`, and all **9** `proto-top-level-*` vectors remain documented `non_reproducible` divergences (`KD-56` / `OD-34`). `classrupted-wasm` keeps `rejectReservedProto` opt-in (`default: false`), `createRustSdkPort` opts in (`rejectReservedProto: true`) for `ProtocolPort` parity, and `docs/development/cycles/20261219-rust-sdk-protocol-port/OD-34-reserve-top-level-proto.patch` is staged pending `OD-34` ratification.
- **Need (historical).** `packages/federation/src/protocol/signatures/envelope.ts:533` previously copied members with `unsignedBody[k] = envObj[k]`. For the key `__proto__` that hit the prototype setter, leaving the member out of the canonical bytes that were hashed and verified. `cidOf` built its body with `defineProperty` and disagreed with verify on the same object.
- **Affected app behaviour.** A member the signer never signed was accepted next to a valid signature, breaking CTR-FED-001 FED-7 and the port README pin.
- **Contract refs.** CTR-FED-001 FED-2, FED-7; `KD-56`, `OD-34` Option B.
- **Priority.** P1 (TS resolved; Rust SDK default gated on `OD-34`).

## IR-015: Protocol contract types and error codes must live in a package at layer 1 or below

- **Need.** `packages/protocol-port/src/port.ts` and `errors.ts` are the pure contract (no implementation imports). They sit in `packages/protocol-port`, which depends on `@classrup/federation` and is layer 3 (`tools/deps/deps.mjs:14`). A package may import only strictly lower layers, so the layer-3 domain packages (mutiny, bazaar, services, auctions, rentals, blindmatch) cannot import the contract type. The package README tells them to copy `Pick<ProtocolPort, ...>`, which drifts when the contract changes at SDK arrival (reviewer finding; the layer table was read at `tools/deps/deps.mjs:9-16`).
- **Affected app behaviour.** Domain code that needs a protocol operation cannot depend on the port type and either copies it or reaches into federation.
- **Proposed resolution (PROPOSED, design decision).** Move `port.ts` and `errors.ts` to a contract package at layer 1 or below (or into kernel), keep adapters, conformance and mutants in `protocol-port`, and re-export the contract from `protocol-port` for app code. Needs a decision on the package name and layer, and a `tools/deps/deps.mjs` change. Owner: architecture (decision); G2 and the protocol-port owner implement after the decision.
- **Contract refs.** SDK_INTEGRATION.md; ADR-0016 layering.
- **Priority.** P2.

## IR-016: `IdentityCryptoStage` still lists the unreachable `import-public-key`

- **Need.** `packages/identity/src/identity.ts:11` keeps `'import-public-key'` in the exported union `IdentityCryptoStage` (IMPLEMENTED, read). Verification moved to the pure-JS strict verifier, so no code path raises that stage; the union is exported from `packages/identity/src/index.ts`.
  - Reviewer finding (UNVERIFIED by G1): no consumer of the stage name exists in `apps/pwa`, `tools/cli`, `packages` or tests apart from `packages/vault/src/vault.ts:835` (`instanceof IdentityCryptoError`) and `tests/browser/identity-keygen.spec.ts:115` (`'generate-key'`). `'verify'` now wraps pure JS and no longer signals a browser primitive failure; a principal the engine cannot import used to raise `IdentityCryptoError` (no backoff) and now yields `Identity key mismatch`, which counts toward backoff. Reachable only for a corrupted stored principal.
- **Proposed resolution (PROPOSED).** Drop `'import-public-key'` from the union and, optionally, call `ed25519VerifyStrict` directly without the `cryptoOperation('verify')` wrapper. Owner: identity.
- **Contract refs.** None.
- **Priority.** P3.

## IR-017: Name the rule id in a test title for each `compliant` matrix row

- **Need.** The matrix gate now requires a `compliant` row to cite a test file with a test or describe title that contains the rule id as a whole token (`FED-1` does not match `FED-10`). Two rows predate this and are listed in `LEGACY_UNTITLED` in `tools/contracts/matrix.mjs` with a reason: `CTR-FED-001:FED-2` (`packages/federation/src/protocol/signatures/signatures.test.ts`: titles carry `TEST-PS-085-09.Tnn` ids and no `FED-2`; `FED-10` appears only in one title and one comment) and `CTR-FLG-001:FLG-2` (`packages/platform/src/configuration/flags/flags.test.ts`: `FLG-2` appears only in comments, at `:453`, `:1275`, `:1838`).
- **Proposed resolution (PROPOSED).** Federation and platform owners add the rule id to the title of the test that proves it (for example `it('FED-2 TEST-PS-085-09.T03 ...')`). The gate then reports the exemption as stale and the entry is removed from `LEGACY_UNTITLED` (the list only shrinks). Until then those two rows are accepted on a rule-id or cited-symbol match anywhere in the file, which is weaker than the title rule.
- **Contract refs.** CTR-FED-001 FED-2; CTR-FLG-001 FLG-2.
- **Priority.** P3.

## IR-018: Required reviewers (CODEOWNERS) for the ratchet baselines and the gates

- **Need.** `planning/compliance/baselines/*.json` and `tools/contracts/**` decide what the structural gates accept. There is no CODEOWNERS file in the repository (IMPLEMENTED: `find -iname CODEOWNERS` returns nothing). The PR-only prune-only step (`.github/workflows/protocol-compliance.yml`, `node tools/contracts/baseline-prune.mjs --baseline-base=...`) fails when a baseline gains an entry versus the base branch, but the checker ships in the same PR, so a PR can change both.
- **Proposed resolution (OWNER DECISION).** Whether to add a CODEOWNERS entry for `planning/compliance/baselines/**`, `tools/contracts/**` and `.github/workflows/protocol-compliance.yml`, and who the owners are, is a repository owner decision. No owner is named here. If the workflow becomes a required check, remove its `paths:` filters (see its header comment).
- **Contract refs.** None.
- **Priority.** P2.

## IR-019: Wire-level encodings the legacy adapter accepts and a strict SDK may reject

- **Need.** Two inputs verify `ok` in the legacy adapter although they are alternative encodings of the same signed content, so one signed envelope has several accepted wire forms (found by the wave-1b/1c independent review; neither is pinned in the conformance corpus yet): (a) a byte array that starts with a UTF-8 BOM verifies `ok`, while the same text as a string is rejected with `PORT_NOT_CANONICAL`; (b) number lexemes `1.0` and `1e0` parse to the same value as `1` and verify `ok` with the same cid.
- **Affected app behaviour.** A Rust SDK that rejects either form would diverge from the TS path without conformance noticing, and a relay could re-encode a signed envelope without invalidating it (non-malleability of the wire is not guaranteed).
- **Proposed resolution (PROPOSED, needs a normative decision from the protocol team).** Either (1) reject BOM-prefixed bytes (decode with `ignoreBOM: true` semantics) and reject non-canonical number lexemes at parse, or (2) state that the wire form is not unique and that the cid/signature cover the canonical form only. Whichever is chosen, add both cases to the corpus (IR-006) so every adapter returns the same verdict. Do not pin either behaviour in the corpus before the decision.
- **Contract refs.** CTR-FED-001 (JCS, cid), CTR-SCH-001. Compliance DIV-04.
- **Priority.** P2.
