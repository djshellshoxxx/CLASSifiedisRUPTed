# Temporary adapters and duplicate implementations

Register of code that exists only until the protocol SDK (or a single authoritative primitive) replaces it. Each row has a replacement condition. A row closes when its condition is met and the code is removed.

Status: IMPLEMENTED means checked in this repo on 2026-12-16. DIV-nn refers to `planning/compliance/compliance-matrix.json` (12 rows, all `noncompliant`).

## Register

| ID | Item | Location (IMPLEMENTED) | Why it is temporary | Replacement condition | Owner | DIV |
|---|---|---|---|---|---|---|
| T-01 | `legacy-ts` ProtocolPort adapter | `packages/protocol-port/src/adapters/legacy-ts.ts` (`TEMPORARY_ADAPTER.notSdkCompliance = true`, `info().sdkVersion = null`) | Wraps TS, not an SDK | A WASM or Rust adapter passes `runConformance` and `diffPorts` with zero differences on the full corpus, and shadow mode is clean for one release window (SDK_INTEGRATION.md stages 4 to 7). | B | - |
| T-02 | Legacy federation envelope path | `packages/federation/src/envelope.ts` (`signEnvelope`, `verifyEnvelope`, `strictCanonicalJson`; exported from `packages/federation/src/index.ts`) | Hex CID (`:6`), free-text errors (`Error('Invalid signature')` at `:136`), and a verify policy that differed from the protocol path until the strict change. Pre-fix `7cfcb9e` used WebCrypto at L130-131; HEAD `ca5ac47` uses `ed25519VerifyStrict` (sync) and `ed25519VerifyStrictAsync` at L136. The protocol path is strict; `packages/commerce/src/valuation/currency/snapshot.ts:67,69` still uses WebCrypto (OPEN, PR #205 area). | All consumers call `ProtocolPort`, IR-001 and IR-002 are decided, stored hex-CID records are migrated (IR-002), and IR-004 codes replace the plain `Error` strings. | C | DIV-01, DIV-02, DIV-03, DIV-12 |
| T-03 | Protocol envelope exports under the federation index | `packages/federation/src/protocol/signatures/envelope.ts` exported as `signProtocolEnvelope`, `verifyProtocolEnvelope`, `cidOf` (IMPLEMENTED via `packages/federation/src/index.ts`) | Two envelope formats coexist in one package; the protocol form is the candidate, but it is reached only through the port | The protocol form is the single envelope implementation behind the port. Legacy T-02 is removed. | C | DIV-02 |
| T-04 | Duplicate JCS (kernel `canonicalJson` vs security `canonicalizeBytes`) | `packages/kernel/src/hash/canonical.ts:36`; `packages/security/src/cryptography/primitives.ts:208` | Kernel is layer 0 and cannot import security (layer 1). One must move or be wrapped. | One authoritative JCS behind the port, with the IR-005 domain rules; kernel keeps a value-level helper only if layering allows. | Protocol owner + B | DIV-04 |
| T-05 | Duplicate SHA-256 and inline digest | `packages/kernel/src/hash/canonical.ts:42` (`sha256Hex`, WebCrypto hex); `packages/security/src/cryptography/primitives.ts:441,446` (noble); `packages/mutiny/src/cycle_matching/index.ts:78-81` (inline WebCrypto digest + `btoa` base64url at `:80`; `cycleKey` at `:83-85` delegates to it) | Three copies, two encodings | Mutiny's cycle key uses one exported digest function (CID-compatible base64url) from an allowed layer. | Mutiny owner (PR #194 area; avoid `packages/mutiny/**` edits while #194 is open) | DIV-05 |
| T-06 | Money grammar duplicates | `packages/kernel/src/validation/schemas.ts:51`; `packages/commerce/src/valuation/precision/index.ts:19,27`; `apps/pwa/src/listing-editor.ts:12` (re-implements non-negative grammar); `packages/discovery/src/search/filter/index.ts:15` (`MAX_PRICE_MINOR = 1e12`) | Different bounds (78 vs 38 digits) | IR-003 decided; PWA uses the kernel export; discovery cap reviewed against the decision. | Commerce + PWA owner (#205 touches commerce; PWA owner for `listing-editor.ts`) | DIV-07 |
| T-07 | base64url duplicates | `packages/kernel/src/storage/base64url.ts:5,11` (no round-trip check); `packages/security/src/cryptography/primitives.ts:54,60` (round-trip check, `maxBytes`); `packages/mutiny/src/cycle_matching/index.ts:80` (`btoa` base64url copy) | Kernel accepts non-canonical encodings | One strict decoder (security's behaviour) behind the port; kernel keeps only non-security use if layering allows. | Kernel owner (#193 touches kernel: do not edit now) | DIV-08 |
| T-08 | did:key schema-only checks | `packages/governance/src/policy/jurisdictions/model.ts:68` (`didKeySchema`: prefix and length only); `packages/comms/src/negotiation/consent/statement.ts:9` (prefix only) | Accept strings the decoder rejects | Schemas call the authoritative decoder (`packages/security/src/cryptography/primitives.ts:87` `publicKeyFromDid`) or the port's `didKeyDecode`. | Governance and comms owners | DIV-06 |
| T-09 | Error-code namespaces | `packages/security/src/cryptography/signatures/envelope.ts:36` (`securitySignatureErrors`); `packages/federation/src/protocol/signatures/envelope.ts:37` (`federationSignatureErrors`); `packages/commerce/src/valuation/precision/index.ts:11`; `packages/i18n/src/internationalization/currencies/index.ts:7`; `packages/moderation/src/antifraud/signals/index.ts:11` | One factory, many codes; two codes for signature failure | IR-004 decided; the legacy envelope path returns coded errors. | Protocol owner | DIV-09 |
| T-10 | UUIDv7 redefinitions | Scout: governance and platform each redefine the schema; `packages/kernel/src/ids/uuidv7.ts:25,90` is authoritative. `apps/pwa/src/location-preferences.ts:42` already uses the kernel export (IMPLEMENTED) | Behaviour identical (all call `isUuidV7`) | Remove local copies and import from kernel. Low risk. | Governance and platform owners | DIV-10 |
| T-11 | Matching duplicates | `packages/mutiny/src/cycle_matching/index.ts` (cycle graph); `packages/blindmatch` (pairwise local matcher); `apps/pwa/src/barter-runtime.ts:63,72` (feasibility and edge schema, PWA-owned) | Three matchers with different rules | Feasibility check moves into one package export; PWA calls it. Verify against `trade_proposals` first (scout note). | Mutiny + blindmatch owners; PWA owner (#194) | DIV-11 |
| T-12 | Strict JSON parse split | Security `parseStrictJson` (`packages/security/src/cryptography/primitives.ts`, strict RFC 8259 parser); protocol path `parseStrictJson(str, {...})` at `packages/federation/src/protocol/signatures/envelope.ts:229`; legacy `packages/federation/src/envelope.ts` `parse()` runs `JSON.parse(strictCanonicalJson(input, limits))` at `:99` (`strictCanonicalJson` at `:42`) | Duplicate-key rejection on the legacy path is UNVERIFIED (scout: not fully read). `:99` parses the output of `strictCanonicalJson(input)`, and `input` is already a JS value (`unknown`), so raw-text duplicate-key handling happens upstream of this file (not read) | Legacy path uses the strict parser for raw text inputs, or the port's `raw` text input is the only entry. | C | DIV-12 |

## Boundary violations (not adapters, but tracked here)

Recon reports these as deep imports from `apps/pwa` into package internals. `tools/deps/deps.mjs` walks only `packages/`, so `deps:check` does not see them (IMPLEMENTED: the recon's `boundary_violations` and `tools/deps/deps.mjs` `walk(join(ROOT,'packages'))`).

| ID | Import | Fix |
|---|---|---|
| BV-01 | `apps/pwa/src/matching-worker-protocol.ts:3-4` imports `packages/mutiny/src/cycle_matching/admission.ts` and `cycle_matching/index.ts` | Import from `packages/mutiny/src/index.ts` (re-exported, per recon). |
| BV-02 | `apps/pwa/src/backup-codecs.ts:7` imports `packages/blindmatch/src/intents/local/index.ts` | Import from `packages/blindmatch/src/index.ts:2` (re-exported, per recon). |
| BV-03 | `apps/pwa/src/blindmatch.ts:1` imports `packages/i18n/src/internationalization/languages/blindmatch/en.ts` (private catalog) | Use the i18n index export. |
| BV-04 | `apps/pwa/src/blindmatch-language.ts:4-5` imports language index files | Use the i18n index export. |

Gap: `tools/deps/deps.mjs` checks only the first segment of `@classrup/<pkg>/<subpath>`, so internal subpath misuse is not detected either (recon). Adding an `apps/` walk is a tooling change owned by A (`tools/contracts/**`) or the tooling owner; not done here.

## Removal order (proposal)

1. T-10 (no behaviour change).
2. T-06 and T-07 once IR-003 and the kernel owner decide.
3. T-02, T-12, T-09 once IR-001, IR-002, IR-004 are decided and T-01 is passing conformance.
4. T-04, T-05 with the port as the single implementation.
5. T-01 at SDK stage 7.
