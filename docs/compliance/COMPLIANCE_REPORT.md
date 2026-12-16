# Protocol compliance report

> Generated from `planning/compliance/compliance-matrix.json` by `node tools/contracts/report.mjs --write`. Do not edit by hand.
>
> Structural gates (`node tools/contracts/check.mjs`): passing does NOT prove behavioural protocol compliance.
>
> Caveat: scout-derived rows are unverified. Rows with `evidence_basis` `scout-grep-unverified` come from a grep-based pass and have not been executed.

- Protocol: `classrup-protocol`; version `contracts-2026-11+ADR-0016` is a label (not a repository constant)
- SDK: `classrup-rust-sdk`, status `not-available-in-repo-or-accessible-remotes`, version none, pin none
- Entries: 122 (contract rules: 110, divergences: 12)
- Scout-derived (unverified) rows: 116

## Counts by compliance status

| status | count |
| --- | ---: |
| compliant | 2 |
| partially_compliant | 51 |
| noncompliant | 11 |
| not_implemented | 15 |
| blocked_by_sdk | 0 |
| blocked_by_specification | 0 |
| not_applicable | 1 |
| unverified | 42 |

## Status by evidence basis

| status | test-run | static-read | scout-grep-unverified | total |
| --- | ---: | ---: | ---: | ---: |
| compliant | 2 | 0 | 0 | 2 |
| partially_compliant | 4 | 0 | 47 | 51 |
| noncompliant | 0 | 0 | 11 | 11 |
| not_implemented | 0 | 0 | 15 | 15 |
| blocked_by_sdk | 0 | 0 | 0 | 0 |
| blocked_by_specification | 0 | 0 | 0 | 0 |
| not_applicable | 0 | 0 | 1 | 1 |
| unverified | 0 | 0 | 42 | 42 |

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
| CTR-COM-001:COM-1 | not_implemented | P1 | commerce | planning/contracts/CTR-COM-001.md:5 | scout-grep-unverified |
| CTR-COM-001:COM-2 | not_implemented | P1 | commerce | planning/contracts/CTR-COM-001.md:6 | scout-grep-unverified |
| CTR-COM-001:COM-3 | not_implemented | P1 | commerce | planning/contracts/CTR-COM-001.md:7 | scout-grep-unverified |
| CTR-COM-001:COM-4 | not_implemented | P1 | commerce | planning/contracts/CTR-COM-001.md:8 | scout-grep-unverified |
| CTR-COM-001:COM-5 | not_implemented | P1 | commerce | planning/contracts/CTR-COM-001.md:9 | scout-grep-unverified |
| CTR-COM-001:COM-7 | not_implemented | P1 | commerce | planning/contracts/CTR-COM-001.md:13 | scout-grep-unverified |
| CTR-COM-001:COM-8 | not_implemented | P1 | commerce | planning/contracts/CTR-COM-001.md:14 | scout-grep-unverified |
| CTR-FED-001:FED-1 | partially_compliant | P1 | federation | packages/privacy/src/security_boundaries/model/classes.ts | scout-grep-unverified |
| CTR-FED-001:FED-10 | partially_compliant | P1 | federation | packages/federation/src/protocol/signatures/http-sig.ts:144 | scout-grep-unverified |
| CTR-FED-001:FED-11 | partially_compliant | P1 | federation | packages/federation/src/envelope.ts:37 | scout-grep-unverified |
| CTR-FED-001:FED-3 | partially_compliant | P1 | federation | packages/federation/src/protocol/signatures/envelope.ts:307 | scout-grep-unverified |
| CTR-FED-001:FED-4 | partially_compliant | P1 | federation | packages/bazaar/src/listings/lifecycle.ts | scout-grep-unverified |
| CTR-FED-001:FED-5 | partially_compliant | P1 | federation | packages/federation/src/protocol/signatures/http-sig.ts | scout-grep-unverified |
| CTR-FED-001:FED-8 | not_implemented | P1 | federation | planning/contracts/CTR-FED-001.md:20 | scout-grep-unverified |
| CTR-FED-001:FED-9 | not_implemented | P1 | federation | planning/contracts/CTR-FED-001.md:21 | scout-grep-unverified |
| CTR-MNY-001:MNY-2 | partially_compliant | P1 | commerce | packages/commerce/src/valuation/currency/index.ts:61 | scout-grep-unverified |
| CTR-MNY-001:MNY-4 | partially_compliant | P1 | commerce | packages/commerce/src/valuation/precision/index.ts:7 | scout-grep-unverified |
| CTR-MNY-001:MNY-5 | not_implemented | P1 | commerce | planning/contracts/CTR-MNY-001.md:9 | scout-grep-unverified |
| CTR-MNY-001:MNY-6 | partially_compliant | P1 | commerce | packages/commerce/src/valuation/precision/index.ts:85 | scout-grep-unverified |
| CTR-PRV-001:PRV-3 | partially_compliant | P1 | privacy | packages/privacy/src/security_boundaries/model/classes.ts:37 | scout-grep-unverified |
| CTR-PRV-001:PRV-5 | partially_compliant | P1 | privacy | packages/privacy/src/security_boundaries/model/classes.ts | scout-grep-unverified |
| CTR-PRV-001:PRV-6 | partially_compliant | P1 | privacy | packages/bazaar/src/listings/lifecycle.ts | scout-grep-unverified |
| CTR-PRV-001:PRV-7 | partially_compliant | P1 | privacy | packages/privacy/src/security_boundaries/metadata/image.ts:87 | scout-grep-unverified |
| CTR-PRV-001:PRV-8 | not_implemented | P1 | privacy | planning/contracts/CTR-PRV-001.md:48 | scout-grep-unverified |
| DIV-01 | partially_compliant | P1 | protocol-team | packages/federation/src/envelope.ts:136 | test-run |
| DIV-02 | noncompliant | P1 | protocol-team | packages/federation/src/envelope.ts | scout-grep-unverified |
| DIV-03 | noncompliant | P1 | protocol-team | packages/federation/src/envelope.ts:6 | scout-grep-unverified |

## Divergences (DIV)

| id | severity | owner | summary |
| --- | --- | --- | --- |
| DIV-01 | P1 | protocol-team | Legacy federation path is fixed: packages/federation/src/envelope.ts verifyEnvelope (L118) now runs the noble strict check (ed25519VerifyStrict, L136) and the async strict leg (L136), with no raw crypto.subtle.verify. Verified by tests: packages/federation/src/envelope.test.ts and tests/compat/protocol-divergence.test.ts test id "DIV-01-ed25519-strictness identity-key forgery is rejected by legacy verifyEnvelope and by protocol verify". Still open: packages/commerce/src/valuation/currency/snapshot.ts:67-69 uses raw crypto.subtle.verify for the trusted currency snapshot (commerce is frozen, PR #205). packages/security/src/cryptography/primitives.ts:642-649 is the engine leg inside the async strict path; its safety depends on the publicKeyFromDid key checks (root cause to confirm). comms consent statement.ts and identity identity.ts now use ed25519VerifyStrict. |
| DIV-02 | P1 | protocol-team | Three competing signed-envelope formats in packages, plus a fourth signing scheme. Locations: packages/federation/src/envelope.ts: signEnvelope:140, verifyEnvelope:118, strictCanonicalJson:42 (type classrup.*/v1, cid hex, sig over JCS minus sig); packages/federation/src/protocol/signatures/envelope.ts: signProtocolEnvelope:288, verifyProtocolEnvelope:601, cidOf:262 (different field set and CID encoding); packages/security/src/cryptography/signatures/envelope.ts: sign:299, verify:494, ENVELOPE_FORMAT 'classrup.security.envelope/v1' (payloadHash + header/payload split); packages/comms/src/negotiation/consent/statement.ts:20 consentSigningBytes ('classrup.consent.v1\0' + kernel canonicalJson). Relation: divergent. Four different signing-bytes constructions. federation/envelope.ts is consumed by apps/pwa (barter.ts:2, main.ts:21). The protocol envelope lives in federation but is not exported from federation/src/index.ts as signEnvelope. Verify that the pwa path never accepts a protocol-envelope cid as a federation cid. |
| DIV-03 | P1 | protocol-team | CID format: same 'sha256-' prefix, two encodings. Locations: packages/federation/src/envelope.ts:6 CID regex hex 64; cid built with kernel sha256Hex (hex) at :127, :146; packages/comms/src/negotiation/consent/statement.ts:7 cidSchema hex; cid = sha256-hex at :25 (statement.ts, not re-checked this pass); packages/federation/src/protocol/signatures/envelope.ts:262 cidOf -> sha256Base64url (43 chars); packages/security/src/cryptography/signatures/envelope.ts:19 CID_RE base64url 43; :284 payloadHashOf base64url. Relation: divergent. Strings with identical prefix are not interchangeable. A hex CID will fail the base64url CID regex and vice versa. Any cross-package reference (for example a consent statement pointing at a federation envelope cid) would fail validation. |
| DIV-04 | P2 | protocol-team | Canonical JSON (JCS) implemented twice, plus wrappers. Locations: packages/kernel/src/hash/canonical.ts:36 canonicalJson (own recursive impl, no npm dep); packages/security/src/cryptography/primitives.ts:3 imports npm 'canonicalize' 5.1.0; :192 jcs; :208 canonicalizeBytes (adds domain validation: validateJsonDomain, optional rejectFloats, lone-surrogate and accessor checks); packages/federation/src/envelope.ts:42 strictCanonicalJson: own validation then calls kernel canonicalJson (wrap + extra checks); packages/federation/src/protocol/signatures/envelope.ts:189 canonicalize -> security canonicalizeBytes (wrap); Wrappers of kernel canonicalJson: comms/src/negotiation/consent/statement.ts:20, mutiny/src/cycle_matching/index.ts:61 ringKeyInput, apps/pwa/src/barter-runtime.ts:63,72, apps/pwa/src/blindmatch-candidates.ts:73. Relation: divergent. Kernel (layer 0) cannot import security (layer 1), so the duplication is structural. Edge behavior differs: kernel silently drops undefined object members, honours toJSON, and throws on bigint; security rejects non-JSON domain and lone surrogates. Byte-identical only for plain JSON with finite numbers. Not fuzzed; this is a reading-based judgment. |
| DIV-05 | P2 | protocol-team | SHA-256 implemented in kernel (WebCrypto, hex) and security (noble, bytes); inline digest copies. Locations: packages/kernel/src/hash/canonical.ts:42 sha256Hex (async WebCrypto); packages/security/src/cryptography/primitives.ts:441 sha256, :446 sha256Base64url (noble); packages/federation/src/protocol/signatures/envelope.ts:48-50 federationCryptoOps wraps security (wrap); packages/moderation/src/policy/spam/heuristics.ts:85 sha256HexSync wraps security sha256 (wrap); :90 hmacSha256Hex own RFC2104 impl; packages/mutiny/src/cycle_matching/index.ts:83-86 digest() inline WebCrypto + btoa base64url (copy of security sha256Base64url); packages/kernel/src/storage/sqlite.ts:248 node:crypto createHash (allowed kernel node adapter). Relation: divergent. mutiny cycleKey digest is a re-implementation of federation/security sha256Base64url that is not imported from a package export. Kernel cannot wrap security (layering). |
| DIV-06 | P2 | protocol-team | did:key encode/decode: one authoritative implementation, with weaker re-validation elsewhere. Locations: packages/security/src/cryptography/primitives.ts:72 didFromPublicKey, :87 publicKeyFromDid (authoritative, canonical-form check, cache); packages/federation/src/protocol/signatures/envelope.ts:173,181 didKeyEncode/didKeyDecode wrap security (wrap); packages/identity/src/identity.ts:1-2 re-exports (wrap); packages/governance/src/policy/jurisdictions/model.ts:68 didKeySchema = startsWith('did:key:') + length only (format-only, no decode); packages/comms/src/negotiation/consent/statement.ts:9 did schema startsWith only. Relation: divergent. Encoding is wrapped; schema-level checks accept strings that publicKeyFromDid would reject. Callers must still decode before trust. |
| DIV-07 | P2 | protocol-team | Minor-unit money grammar defined in 4 places with different bounds. Locations: packages/kernel/src/validation/schemas.ts:51 AMOUNT_RE /^-?(0\|[1-9][0-9]{0,77})$/ and :61 money() schema (allows -0 handling via signOk); packages/commerce/src/valuation/precision/index.ts:27 parseMinor /^(?:0\|-?[1-9][0-9]*)$/ with MAX=10^38-1 (rejects -0); packages/i18n/src/internationalization/currencies/index.ts:228 parseMoneyInput (locale text -> minor string, own bounds); :154 formatMoney; apps/pwa/src/listing-editor.ts:12 re-implements /^(0\|[1-9][0-9]*)$/ (non-negative only) instead of using kernel money() or commerce money(); packages/discovery/src/search/filter/index.ts:15 MAX_PRICE_MINOR = 1e12 (separate cap). Relation: divergent. Kernel accepts up to 78 digits; commerce caps at 38 digits, so a value valid for the kernel schema can fail commerce money(). apps/pwa/src/listing-editor.ts is a re-implementation of a package export. |
| DIV-08 | P2 | protocol-team | base64url implemented in kernel and security with different strictness. Locations: packages/kernel/src/storage/base64url.ts:5 bytesToBase64url, :11 base64urlToBytes (atob, no round-trip check); packages/security/src/cryptography/primitives.ts:54 encodeBase64url, :60 decodeBase64url (round-trip check, maxBytes); packages/mutiny/src/cycle_matching/index.ts:85 inline btoa base64url. Relation: divergent. kernel base64urlToBytes accepts non-canonical encodings that security decodeBase64url rejects. Kernel cannot import security (layering). |
| DIV-09 | P2 | protocol-team | Error-code tables: one factory (kernel), many namespaces, and mixed signature-failure codes. Locations: packages/kernel/src/errors/app-error.ts defineErrors (single factory); packages/security/src/cryptography/signatures/envelope.ts:36 securitySignatureErrors (SECURITY_SIGNATURE_INVALID, SECURITY_PAYLOAD_NOT_CANONICAL, ...); packages/federation/src/protocol/signatures/envelope.ts:37 federationSignatureErrors (FED_SIGNATURE_INVALID, FEDERATION_DID_UNSUPPORTED, FEDERATION_ENVELOPE_NOT_CANONICALIZABLE); packages/federation/src/envelope.ts: throws plain Error strings ('Invalid signature', 'CID mismatch', 'Invalid envelope fields') with no code; packages/commerce/src/valuation/precision/index.ts:11 moneyErrors; packages/i18n/src/internationalization/currencies/index.ts:7 currencyErrors; packages/moderation/src/antifraud/signals/index.ts:11 signalErrors; packages/governance/src/policy/jurisdictions/model.ts (jurisdictionErrors). Relation: divergent. The factory is shared (wrapped), but the codes are not. Two different codes for the same failure (FED_SIGNATURE_INVALID vs SECURITY_SIGNATURE_INVALID). federation/envelope.ts errors are unmapped strings, so the pwa cannot map them to user-facing codes. |
| DIV-10 | P3 | protocol-team | UUIDv7 id generation and the uuidv7 schema redefined per module. Locations: packages/kernel/src/ids/uuidv7.ts:25 isUuidV7, :90 createUuidV7Generator (authoritative); packages/kernel/src/validation/schemas.ts:10-13 uuidv7() schema; apps/pwa/src/barter.ts:28 and apps/pwa/src/main.ts:29 createUuidV7Generator (wrap); packages/governance/src/policy/jurisdictions/model.ts:67 uuid, packages/governance/src/policy/goods/model.ts:28 uuidv7, packages/governance/src/policy/prohibited/index.ts:21 and prohibited/model.ts:32 uuid (copies of z.string().refine(isUuidV7, INVALID_UUIDV7)); packages/platform/src/configuration/flags/schema.ts:13 uuidV7String (copy); packages/kernel/src/bus/bus.ts:105 inline isUuidV7 check. Relation: wrapped. Behavior is identical because all copies call the same isUuidV7. Governance and platform could import kernel uuidv7(). apps/pwa/src/location-preferences.ts:42 already uses the kernel export (good). |
| DIV-11 | P2 | protocol-team | Matching: cycle barter graph (mutiny) vs pairwise local matcher (blindmatch) and pwa-side edge schema and feasibility check. Locations: packages/mutiny/src/cycle_matching/index.ts:4 MatchEdge, :63 canonicalRing, :83 cycleKey, :99 discoverCycles; packages/mutiny/src/cycle_matching/admission.ts:44 admitSignedGraph (re-exported by mutiny/src/index.ts:4); packages/blindmatch/src/local_matching/matcher/index.ts:69 matchLocalCandidates; local_matching/session/index.ts:41 createLocalMatchSession (distinct domain, not a duplicate); apps/pwa/src/matching-worker-protocol.ts:124-125 wraps admitSignedGraph/discoverCycles (wrap); apps/pwa/src/matching-worker-protocol.ts:36 edgeSchema re-declares MatchEdge shape (zod copy); apps/pwa/src/barter-runtime.ts:63,72 re-implements proposal-leg membership against graph edges via canonicalJson string equality (not in a package export; unverified whether mutiny/src/trade_proposals already provides an equivalent). Relation: divergent. barter-runtime.ts feasibility check is pwa-owned protocol logic that a package export may duplicate. Worth checking trade_proposals before accepting it. |
| DIV-12 | P3 | protocol-team | Strict JSON parsing: security parseStrictJson is the only strict parser, but federation/envelope.ts uses its own parse path. Locations: packages/security/src/cryptography/primitives.ts:223 parseStrictJson (duplicate keys, lone surrogates, depth, bytes); packages/federation/src/protocol/signatures/envelope.ts parseStrictRaw uses parseStrictJson (wrap); packages/federation/src/envelope.ts: parse() (not read in full; uses strictCanonicalJson validation, not parseStrictJson). Relation: divergent. federation/envelope.ts parse() was not fully read, so duplicate-key rejection on the legacy envelope path is unconfirmed. |

