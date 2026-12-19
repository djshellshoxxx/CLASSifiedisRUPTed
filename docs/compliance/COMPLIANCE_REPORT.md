# Protocol compliance report

> Generated from `planning/compliance/compliance-matrix.json` by `node tools/contracts/report.mjs --write`. Do not edit by hand.
>
> Structural gates (`node tools/contracts/check.mjs`): passing does NOT prove behavioural protocol compliance.
>
> Caveat: scout-derived rows are unverified. Rows with `evidence_basis` `scout-grep-unverified` come from a grep-based pass and have not been executed.

- Protocol: `classrup-protocol`; version `contracts-2026-11+ADR-0016` is a label (not a repository constant)
- SDK: `classrup-rust-sdk`, status `in-repo-at-sdk/rust`, version `0.1.0`, pin `d8e64629`
- Entries: 122 (contract rules: 110, divergences: 12)
- Scout-derived (unverified) rows: 86

## Counts by compliance status

| status | count |
| --- | ---: |
| compliant | 2 |
| partially_compliant | 65 |
| noncompliant | 8 |
| not_implemented | 6 |
| blocked_by_sdk | 0 |
| blocked_by_specification | 0 |
| not_applicable | 1 |
| unverified | 40 |

## Status by evidence basis

| status | test-run | static-read | scout-grep-unverified | total |
| --- | ---: | ---: | ---: | ---: |
| compliant | 2 | 0 | 0 | 2 |
| partially_compliant | 22 | 4 | 39 | 65 |
| noncompliant | 8 | 0 | 0 | 8 |
| not_implemented | 0 | 0 | 6 | 6 |
| blocked_by_sdk | 0 | 0 | 0 | 0 |
| blocked_by_specification | 0 | 0 | 0 | 0 |
| not_applicable | 0 | 0 | 1 | 1 |
| unverified | 0 | 0 | 40 | 40 |

Only `test-run` rows were executed. `static-read` rows were read but not run. `scout-grep-unverified` rows come from a grep pass.

## Counts by severity

Severity is a heuristic: it is assigned from family tables, not measured, and is not a risk score.

| severity | count |
| --- | ---: |
| P0 | 0 |
| P1 | 34 |
| P2 | 74 |
| P3 | 11 |
| none | 3 |

## P0/P1 entries needing work (noncompliant, partially compliant, not implemented)

| requirement_id | status | severity | owner | evidence | evidence_basis |
| --- | --- | --- | --- | --- | --- |
| CTR-CAP-001:CAP-1 | partially_compliant | P1 | kernel | packages/kernel/src/bus/bus.ts:142 | scout-grep-unverified |
| CTR-CAP-001:CAP-10 | partially_compliant | P1 | kernel | packages/kernel/src/bus/access.ts:135 | scout-grep-unverified |
| CTR-CAP-001:CAP-2 | partially_compliant | P1 | kernel | packages/kernel/src/bus/bus.ts:142 | scout-grep-unverified |
| CTR-CAP-001:CAP-5 | not_implemented | P1 | kernel | packages/moderation/src/antifraud/signals/index.ts:368 | scout-grep-unverified |
| CTR-CAP-001:CAP-6 | partially_compliant | P1 | kernel | packages/kernel/src/bus/access.ts:166 | scout-grep-unverified |
| CTR-CAP-001:CAP-7 | partially_compliant | P1 | kernel | packages/kernel/src/bus/bus.ts | scout-grep-unverified |
| CTR-CAP-001:CAP-8 | partially_compliant | P1 | kernel | packages/mutiny/src/trade_proposals/index.ts | scout-grep-unverified |
| CTR-COM-001:COM-1 | partially_compliant | P1 | commerce | packages/commerce/src/payments/noncustodial/schema.ts:261 | test-run |
| CTR-COM-001:COM-2 | partially_compliant | P1 | commerce | packages/commerce/src/payments/noncustodial/schema.ts:261 | test-run |
| CTR-COM-001:COM-3 | partially_compliant | P1 | commerce | packages/commerce/src/payments/noncustodial/schema.ts:74 | test-run |
| CTR-COM-001:COM-4 | partially_compliant | P1 | commerce | packages/commerce/src/payments/noncustodial/schema.ts:390 | test-run |
| CTR-COM-001:COM-5 | not_implemented | P1 | commerce | planning/contracts/CTR-COM-001.md:9 | scout-grep-unverified |
| CTR-COM-001:COM-7 | partially_compliant | P1 | commerce | packages/commerce/src/payments/noncustodial/schema.ts:87 | test-run |
| CTR-COM-001:COM-8 | partially_compliant | P1 | commerce | packages/commerce/src/payments/noncustodial/schema.ts:29 | static-read |
| CTR-FED-001:FED-1 | partially_compliant | P1 | federation | packages/federation/src/protocol/portable/allowlists.ts:718 | test-run |
| CTR-FED-001:FED-10 | partially_compliant | P1 | federation | packages/federation/src/protocol/signatures/http-sig.ts:144 | test-run |
| CTR-FED-001:FED-11 | partially_compliant | P1 | federation | packages/federation/src/protocol/portable/registry.ts:541 | test-run |
| CTR-FED-001:FED-3 | partially_compliant | P1 | federation | packages/federation/src/relay_sync/dedup/decide.ts:428 | test-run |
| CTR-FED-001:FED-4 | partially_compliant | P1 | federation | packages/bazaar/src/listings/lifecycle.ts | scout-grep-unverified |
| CTR-FED-001:FED-5 | partially_compliant | P1 | federation | packages/federation/src/protocol/signatures/http-sig.ts | scout-grep-unverified |
| CTR-FED-001:FED-8 | partially_compliant | P1 | federation | packages/federation/src/relay_sync/dedup/decide.ts:56 | test-run |
| CTR-FED-001:FED-9 | partially_compliant | P1 | federation | packages/federation/src/protocol/portable/registry.ts:172 | test-run |
| CTR-MNY-001:MNY-2 | partially_compliant | P1 | commerce | packages/commerce/src/valuation/currency/index.ts:61 | scout-grep-unverified |
| CTR-MNY-001:MNY-4 | partially_compliant | P1 | commerce | packages/commerce/src/valuation/rates/schema.ts:54 | test-run |
| CTR-MNY-001:MNY-5 | not_implemented | P1 | commerce | planning/contracts/CTR-MNY-001.md:9 | scout-grep-unverified |
| CTR-MNY-001:MNY-6 | partially_compliant | P1 | commerce | packages/commerce/src/valuation/precision/index.ts:85 | scout-grep-unverified |
| CTR-PRV-001:PRV-3 | partially_compliant | P1 | privacy | packages/privacy/src/security_boundaries/model/classes.ts:37 | scout-grep-unverified |
| CTR-PRV-001:PRV-5 | partially_compliant | P1 | privacy | packages/privacy/src/security_boundaries/model/classes.ts | scout-grep-unverified |
| CTR-PRV-001:PRV-6 | partially_compliant | P1 | privacy | packages/bazaar/src/listings/lifecycle.ts | scout-grep-unverified |
| CTR-PRV-001:PRV-7 | partially_compliant | P1 | privacy | packages/privacy/src/security_boundaries/metadata/image.ts:87 | scout-grep-unverified |
| CTR-PRV-001:PRV-8 | not_implemented | P1 | privacy | planning/contracts/CTR-PRV-001.md:48 | scout-grep-unverified |
| DIV-01 | partially_compliant | P1 | protocol-team | packages/federation/src/envelope.ts:136 | test-run |
| DIV-02 | noncompliant | P1 | protocol-team | packages/federation/src/envelope.ts | test-run |
| DIV-03 | noncompliant | P1 | protocol-team | packages/federation/src/envelope.ts:6 | test-run |

## Divergences (DIV)

| id | severity | owner | summary |
| --- | --- | --- | --- |
| DIV-01 | P1 | protocol-team | Legacy federation path is fixed: packages/federation/src/envelope.ts verifyEnvelope (L118) now runs the strict check (ed25519VerifyStrict, then ed25519VerifyStrictAsync, L136), with no raw crypto.subtle.verify. Verified by tests: packages/federation/src/envelope.test.ts and tests/compat/protocol-divergence.test.ts test id "DIV-01-ed25519-strictness identity-key forgery is rejected by legacy verifyEnvelope and by protocol verify". Engine leg: packages/security/src/cryptography/primitives.ts ed25519VerifyStrictAsync (L616) rejects a non-canonical S (L628), a non-canonical or small-order R (L630) and a non-canonical, small-order or non-torsion-free A through getValidatedPublicKeyEntry (L633, defined L528-551) before it reaches WebCrypto (importKey L646, verify L653). So the engine leg's safety rests on those S/R prechecks and getValidatedPublicKeyEntry, not on publicKeyFromDid (L87-109), which does no point check and is not a guard on this path. Gap in the prechecks: a mixed-order R is not rejected there, so ed25519VerifyStrictAsync alone is not engine independent (IR-012). Still open: packages/commerce/src/valuation/currency/snapshot.ts:67-69 uses raw crypto.subtle.importKey and verify for the trusted currency snapshot (PR #205 area, IR-013). comms consent statement.ts and identity identity.ts now use ed25519VerifyStrict. |
| DIV-02 | P1 | protocol-team | Four competing signed-envelope / statement formats remain active (legacy federation hex CID, protocol federation base64url CID, security envelope with ctx/kid/alg/payloadHash, and comms consent hex CID). Pinned by tests/compat/matrix-evidence-a3.test.ts (13/13 pass). |
| DIV-03 | P1 | protocol-team | CID format: same 'sha256-' prefix, two encodings. Locations: packages/federation/src/envelope.ts:6 CID regex hex 64; cid built with kernel sha256Hex (hex) at :127, :146; packages/comms/src/negotiation/consent/statement.ts:7 cidSchema hex; cid = sha256-hex built at :27 (signConsentStatement); packages/federation/src/protocol/signatures/envelope.ts:262 cidOf -> sha256Base64url (43 chars); packages/security/src/cryptography/signatures/envelope.ts:32 CID_RE base64url 43 (used at :652); :284 payloadHashOf base64url. Relation: divergent. Strings with identical prefix are not interchangeable. A hex CID will fail the base64url CID regex and vice versa. Pinned by the characterisation tests DIV-03-cid-encoding in tests/compat/protocol-divergence.test.ts (legacy-signed envelope is rejected by protocol verify with FEDERATION_CID_MISMATCH and the reverse). |
| DIV-04 | P2 | protocol-team | Canonical JSON (JCS) implemented twice, plus wrappers. Locations: packages/kernel/src/hash/canonical.ts:36 canonicalJson (own recursive impl, no npm dep); packages/security/src/cryptography/primitives.ts:3 imports npm 'canonicalize' 5.1.0; :192 jcs; :208 canonicalizeBytes (adds domain validation: validateJsonDomain, optional rejectFloats, lone-surrogate and accessor checks); packages/federation/src/envelope.ts:42 strictCanonicalJson: own validation then calls kernel canonicalJson (wrap + extra checks); packages/federation/src/protocol/signatures/envelope.ts:189 canonicalize -> security canonicalizeBytes (wrap); Wrappers of kernel canonicalJson: comms/src/negotiation/consent/statement.ts:20, mutiny/src/cycle_matching/index.ts:61 ringKeyInput, apps/pwa/src/barter-runtime.ts:63,72, apps/pwa/src/blindmatch-candidates.ts:73. Relation: divergent. Kernel (layer 0) cannot import security (layer 1), so the duplication is structural. Edge behavior differs: kernel silently drops undefined object members, honours toJSON, and throws on bigint; security rejects non-JSON domain and lone surrogates. Byte-identical only for plain JSON with finite numbers. Not fuzzed; this is a reading-based judgment. Pinned by the characterisation tests DIV-04-canonical-json in tests/compat/protocol-divergence.test.ts (they pass at HEAD). |
| DIV-05 | P2 | protocol-team | SHA-256 implemented in kernel (WebCrypto, hex, lossy on lone surrogates) and security (noble, bytes/base64url), plus mutiny cycleKey inline WebCrypto + btoa copy. Pinned by tests/compat/cid-hash-differential.test.ts (27/27 pass). |
| DIV-06 | P2 | protocol-team | did:key decode diverges: governance didKeySchema checks prefix+length only; security publicKeyFromDid accepts small-order and non-canonical points until strict verify (IR-010). comms consent signerDid is now decoder-gated (T-08). Pinned by tests/compat/did-key-decode.test.ts (31/31 pass). |
| DIV-07 | P2 | protocol-team | Minor-unit money grammar is defined in at least 11 distinct places with different digit bounds and sign rules (grep of non-test sources at HEAD; inline regexes are the dup-protocol gate's known blind spot). 78 digits: packages/kernel/src/validation/schemas.ts:51 AMOUNT_RE (optional '-'), packages/i18n/src/internationalization/currencies/index.ts:36 AMOUNT_RE (optional '-' on nonzero), packages/discovery/src/search/local-options.ts:6 and packages/blindmatch/src/intents/local/index.ts:5 (non-negative; also the apps/pwa/src/blindmatch.ts:115 HTML pattern). 30 digits ({0,29}): packages/mutiny/src/cycle_matching/index.ts:56, packages/mutiny/src/trade_proposals/index.ts:66, packages/mutiny/src/trade_proposals/repository.ts:9 and apps/pwa/src/matching-worker-protocol.ts:38. Unbounded regex with a separate cap: packages/commerce/src/valuation/precision/index.ts:30 parseMinor (length <= 39, MAX = 10^38-1, rejects -0) and apps/pwa/src/listing-editor.ts:12 (non-negative, no bound). Narrower: packages/governance/src/policy/jurisdictions/validate.ts:228 (positive, {0,14}) and packages/discovery/src/search/filter/index.ts:77 (13 digits, plus MAX_PRICE_MINOR = 1e12). Relation: divergent. A kernel-valid 78-digit amount is rejected by commerce (COMMERCE_MONEY_OVERFLOW, pinned by the DIV-07-money-bound tests in tests/compat/protocol-divergence.test.ts) and by mutiny edge admission (30 digits). |
| DIV-08 | P2 | protocol-team | kernel base64urlToBytes accepts 6 non-canonical aliases (AB, QR, _x, AAB, -_, A-) and has no maxBytes bound; security decodeBase64url rejects non-canonical encodings and enforces maxBytes. Pinned by tests/compat/base64url-strictness.test.ts (30/30 pass). |
| DIV-09 | P2 | protocol-team | Error-code tables: one factory (kernel), many namespaces, and mixed signature-failure codes. Locations: packages/kernel/src/errors/app-error.ts defineErrors (single factory); packages/security/src/cryptography/signatures/envelope.ts:36 securitySignatureErrors (SECURITY_SIGNATURE_INVALID, SECURITY_PAYLOAD_NOT_CANONICAL, ...); packages/federation/src/protocol/signatures/envelope.ts:37 federationSignatureErrors (FED_SIGNATURE_INVALID, FEDERATION_DID_UNSUPPORTED, FEDERATION_ENVELOPE_NOT_CANONICALIZABLE); packages/federation/src/envelope.ts: throws plain Error strings ('Invalid signature', 'CID mismatch', 'Invalid envelope fields') with no code; packages/commerce/src/valuation/precision/index.ts:11 moneyErrors; packages/i18n/src/internationalization/currencies/index.ts:7 currencyErrors; packages/moderation/src/antifraud/signals/index.ts:11 signalErrors; packages/governance/src/policy/jurisdictions/model.ts (jurisdictionErrors). Relation: divergent. The factory is shared (wrapped), but the codes are not. Two different codes for the same failure (FED_SIGNATURE_INVALID vs SECURITY_SIGNATURE_INVALID). federation/envelope.ts errors are unmapped strings, so the pwa cannot map them to user-facing codes. Pinned by the characterisation tests DIV-09-signature-error-codes in tests/compat/protocol-divergence.test.ts (they pass at HEAD). |
| DIV-10 | P3 | protocol-team | UUIDv7 id generation and the uuidv7 schema redefined per module. Locations: packages/kernel/src/ids/uuidv7.ts:25 isUuidV7, :90 createUuidV7Generator (authoritative); packages/kernel/src/validation/schemas.ts:10-13 uuidv7() schema; apps/pwa/src/barter.ts:28 and apps/pwa/src/main.ts:29 createUuidV7Generator (wrap); packages/governance/src/policy/jurisdictions/model.ts:67 uuid, packages/governance/src/policy/goods/model.ts:28 uuidv7, packages/governance/src/policy/prohibited/index.ts:21 and prohibited/model.ts:32 uuid (copies of z.string().refine(isUuidV7, INVALID_UUIDV7)); packages/platform/src/configuration/flags/schema.ts:13 uuidV7String (copy); packages/kernel/src/bus/bus.ts:105 inline isUuidV7 check. Relation: wrapped. Behavior is identical: every cited copy calls the single kernel isUuidV7 (read at HEAD: governance model.ts:67, goods/model.ts:28, prohibited/index.ts:21 and prohibited/model.ts:32, platform flags/schema.ts:13, kernel bus.ts:105). The primitive is authoritative and delegated to; what remains is schema redefinition per module, which is duplication, not a behavioural divergence. Governance and platform could import kernel uuidv7(). apps/pwa/src/location-preferences.ts:42 already uses the kernel export (good). |
| DIV-11 | P2 | protocol-team | Matching: cycle barter graph (mutiny) vs pairwise local matcher (blindmatch) and pwa-side edge schema and feasibility check. Locations: packages/mutiny/src/cycle_matching/index.ts:4 MatchEdge, :63 canonicalRing, :83 cycleKey, :99 discoverCycles; packages/mutiny/src/cycle_matching/admission.ts:44 admitSignedGraph (re-exported by mutiny/src/index.ts:4); packages/blindmatch/src/local_matching/matcher/index.ts:69 matchLocalCandidates; local_matching/session/index.ts:41 createLocalMatchSession (distinct domain, not a duplicate); apps/pwa/src/matching-worker-protocol.ts:124-125 wraps admitSignedGraph/discoverCycles (wrap); apps/pwa/src/matching-worker-protocol.ts:36 edgeSchema re-declares MatchEdge shape (zod copy); apps/pwa/src/barter-runtime.ts:63,72 re-implements proposal-leg membership against graph edges via canonicalJson string equality (not in a package export; unverified whether mutiny/src/trade_proposals already provides an equivalent). Relation: divergent. barter-runtime.ts feasibility check is pwa-owned protocol logic that a package export may duplicate. Worth checking trade_proposals before accepting it. Status unverified: no evidence in this pass that the PWA feasibility check diverges from a package export (mutiny trade_proposals not compared), and the cycle and pairwise matchers are distinct domains, not duplicates. |
| DIV-12 | P3 | protocol-team | Strict JSON parsing (parseStrictJson) rejects duplicate keys, lone surrogates, depth, and non-finite numbers; legacy PWA import path (JSON.parse then verifyEnvelope) still accepts last-wins duplicate keys. Pinned by DIV-12-strict-json-parse in tests/compat/adversarial-fuzz.test.ts (24/24 pass). |

