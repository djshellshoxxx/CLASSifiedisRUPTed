# Protocol compliance report

> Generated from `planning/compliance/compliance-matrix.json` by `node tools/contracts/report.mjs --write`. Do not edit by hand.
>
> Structural gates (`node tools/contracts/check.mjs`): passing does NOT prove behavioural protocol compliance.
>
> Caveat: scout-derived rows are unverified. Rows with `evidence_basis` `scout-grep-unverified` come from a grep-based pass and have not been executed.

- Protocol: `classrup-protocol`; version `contracts-2026-11+ADR-0016` is a label (not a repository constant)
- SDK: `classrup-rust-sdk`, status `in-repo-at-sdk/rust`, version `0.1.0`, pin `184fbed9`
- Entries: 122 (contract rules: 110, divergences: 12)
- Scout-derived (unverified) rows: 27

## Counts by compliance status

| status | count |
| --- | ---: |
| compliant | 9 |
| partially_compliant | 102 |
| noncompliant | 4 |
| not_implemented | 4 |
| blocked_by_sdk | 0 |
| blocked_by_specification | 0 |
| not_applicable | 1 |
| unverified | 2 |

## Status by evidence basis

| status | test-run | static-read | scout-grep-unverified | total |
| --- | ---: | ---: | ---: | ---: |
| compliant | 9 | 0 | 0 | 9 |
| partially_compliant | 47 | 31 | 24 | 102 |
| noncompliant | 4 | 0 | 0 | 4 |
| not_implemented | 0 | 4 | 0 | 4 |
| blocked_by_sdk | 0 | 0 | 0 | 0 |
| blocked_by_specification | 0 | 0 | 0 | 0 |
| not_applicable | 0 | 0 | 1 | 1 |
| unverified | 0 | 0 | 2 | 2 |

Only `test-run` rows were executed. `static-read` rows were read but not run. `scout-grep-unverified` rows come from a grep pass.

## Counts by severity

Severity is a heuristic: it is assigned from family tables, not measured, and is not a risk score.

| severity | count |
| --- | ---: |
| P0 | 0 |
| P1 | 34 |
| P2 | 67 |
| P3 | 11 |
| none | 10 |

## P0/P1 entries needing work (noncompliant, partially compliant, not implemented)

| requirement_id | status | severity | owner | evidence | evidence_basis |
| --- | --- | --- | --- | --- | --- |
| CTR-CAP-001:CAP-1 | partially_compliant | P1 | kernel | packages/security/src/authz/authorization/policy.ts:78 | test-run |
| CTR-CAP-001:CAP-10 | partially_compliant | P1 | kernel | packages/kernel/src/bus/access.ts:139 | test-run |
| CTR-CAP-001:CAP-2 | partially_compliant | P1 | kernel | packages/security/src/authz/authorization/policy.ts:416 | test-run |
| CTR-CAP-001:CAP-5 | partially_compliant | P1 | kernel | packages/security/src/authz/authorization/policy.ts:685 | test-run |
| CTR-CAP-001:CAP-6 | partially_compliant | P1 | kernel | packages/security/src/authz/authorization/types.ts:62 | test-run |
| CTR-CAP-001:CAP-7 | partially_compliant | P1 | kernel | packages/security/src/authz/authorization/types.ts:94 | test-run |
| CTR-CAP-001:CAP-8 | partially_compliant | P1 | kernel | packages/federation/src/relay_sync/ingest_gate/gate.ts:115 | static-read |
| CTR-COM-001:COM-1 | partially_compliant | P1 | commerce | packages/commerce/src/payments/noncustodial/schema.ts:261 | test-run |
| CTR-COM-001:COM-2 | partially_compliant | P1 | commerce | packages/commerce/src/payments/noncustodial/schema.ts:261 | test-run |
| CTR-COM-001:COM-3 | partially_compliant | P1 | commerce | packages/commerce/src/payments/noncustodial/schema.ts:74 | test-run |
| CTR-COM-001:COM-4 | partially_compliant | P1 | commerce | packages/commerce/src/payments/noncustodial/schema.ts:390 | test-run |
| CTR-COM-001:COM-5 | partially_compliant | P1 | commerce | packages/commerce/src/payments/crypto/check-driver.ts:73 | static-read |
| CTR-COM-001:COM-7 | partially_compliant | P1 | commerce | packages/commerce/src/payments/noncustodial/index.ts:1519 | static-read |
| CTR-COM-001:COM-8 | partially_compliant | P1 | commerce | packages/commerce/src/payments/noncustodial/index.ts:1519 | static-read |
| CTR-FED-001:FED-1 | partially_compliant | P1 | federation | packages/federation/src/protocol/portable/allowlists.ts:718 | test-run |
| CTR-FED-001:FED-10 | partially_compliant | P1 | federation | packages/federation/src/relay_sync/inbox/inbox.ts:113 | static-read |
| CTR-FED-001:FED-11 | partially_compliant | P1 | federation | packages/federation/src/relay_sync/inbox/items.ts:73 | static-read |
| CTR-FED-001:FED-3 | partially_compliant | P1 | federation | packages/federation/src/relay_sync/inbox/maintenance.ts:21 | static-read |
| CTR-FED-001:FED-4 | partially_compliant | P1 | federation | packages/federation/src/relay_sync/inbox/items.ts:163 | static-read |
| CTR-FED-001:FED-5 | partially_compliant | P1 | federation | packages/federation/src/relay_sync/inbox/inbox.ts:51 | static-read |
| CTR-FED-001:FED-8 | partially_compliant | P1 | federation | packages/federation/src/relay_sync/inbox/chain.ts:73 | static-read |
| CTR-FED-001:FED-9 | partially_compliant | P1 | federation | packages/federation/src/relay_sync/inbox/items.ts:163 | static-read |
| CTR-MNY-001:MNY-2 | partially_compliant | P1 | commerce | packages/commerce/src/valuation/currency/index.ts:61 | test-run |
| CTR-MNY-001:MNY-4 | partially_compliant | P1 | commerce | packages/commerce/src/valuation/rates/schema.ts:54 | test-run |
| CTR-MNY-001:MNY-5 | not_implemented | P1 | commerce | packages/mutiny/src/cycle_matching/index.ts:168 | static-read |
| CTR-MNY-001:MNY-6 | partially_compliant | P1 | commerce | packages/commerce/src/valuation/precision/index.ts:47 | test-run |
| CTR-PRV-001:PRV-3 | partially_compliant | P1 | privacy | packages/privacy/src/security_boundaries/model/classes.ts:35 | test-run |
| CTR-PRV-001:PRV-5 | partially_compliant | P1 | privacy | packages/privacy/src/security_boundaries/model/classes.ts:59 | test-run |
| CTR-PRV-001:PRV-6 | partially_compliant | P1 | privacy | packages/federation/src/relay_sync/inbox/items.ts:163 | static-read |
| CTR-PRV-001:PRV-7 | partially_compliant | P1 | privacy | packages/privacy/src/security_boundaries/metadata/image.ts:87 | test-run |
| CTR-PRV-001:PRV-8 | partially_compliant | P1 | privacy | packages/moderation/src/antifraud/signals/sweep.ts:118 | test-run |
| DIV-01 | partially_compliant | P1 | protocol-team | packages/federation/src/envelope.ts:152 | test-run |
| DIV-02 | noncompliant | P1 | protocol-team | packages/federation/src/envelope.ts | test-run |
| DIV-03 | noncompliant | P1 | protocol-team | packages/federation/src/envelope.ts:6 | test-run |

## Divergences (DIV)

| id | severity | owner | summary |
| --- | --- | --- | --- |
| DIV-01 | P1 | protocol-team | Legacy federation path is fixed: packages/federation/src/envelope.ts verifyEnvelope (L152-153) runs the strict check (ed25519VerifyStrict, then ed25519VerifyStrictAsync), with no raw crypto.subtle.verify. Verified by packages/federation/src/envelope.test.ts and tests/compat/protocol-divergence.test.ts ("DIV-01-ed25519-strictness"). IR-013 is also closed (PR #215): packages/commerce/src/valuation/currency/snapshot.ts:71 now calls ed25519VerifyStrict (no raw crypto.subtle.verify), verified against identity-key forgery in tests/compat/matrix-evidence-a3-s3.test.ts. comms consent statement.ts and identity identity.ts also use ed25519VerifyStrict. Remaining gap (IR-012): packages/security/src/cryptography/primitives.ts ed25519VerifyStrictAsync rejects non-canonical S, non-canonical/small-order R, and non-canonical/small-order/non-torsion-free A before WebCrypto, but does not reject mixed-order R on its own, so ed25519VerifyStrictAsync alone is not engine independent. |
| DIV-02 | P1 | protocol-team | Four competing signed-envelope / statement formats remain active (legacy federation hex CID, protocol federation base64url CID, security envelope with ctx/kid/alg/payloadHash, and comms consent hex CID). Pinned by tests/compat/matrix-evidence-a3.test.ts (13/13 pass). |
| DIV-03 | P1 | protocol-team | CID format: same 'sha256-' prefix, two encodings. Locations: packages/federation/src/envelope.ts:6 CID regex hex 64; cid built with kernel sha256Hex (hex) at :127, :146; packages/comms/src/negotiation/consent/statement.ts:7 cidSchema hex; cid = sha256-hex built at :27 (signConsentStatement); packages/federation/src/protocol/signatures/envelope.ts:262 cidOf -> sha256Base64url (43 chars); packages/security/src/cryptography/signatures/envelope.ts:32 CID_RE base64url 43 (used at :652); :284 payloadHashOf base64url. Relation: divergent. Strings with identical prefix are not interchangeable. A hex CID will fail the base64url CID regex and vice versa. Pinned by the characterisation tests DIV-03-cid-encoding in tests/compat/protocol-divergence.test.ts (legacy-signed envelope is rejected by protocol verify with FEDERATION_CID_MISMATCH and the reverse). |
| DIV-04 | P2 | protocol-team | One JCS serializer: kernel canonicalJson; security jcs/canonicalizeBytes add domain checks and delegate to it, federation and comms wrap these. The only other sorted-key writer is the protocol-port test oracle stableStringify. The canonicalize npm library is used by tests only. |
| DIV-05 | P2 | protocol-team | mutiny cycleKey now uses kernel digestBytes. Two primitives remain by design (kernel async WebCrypto, security sync noble) plus inline subtle.digest in packages/vault/src/encrypted-storage.ts and packages/privacy/src/security_boundaries/metadata/image.ts. |
| DIV-06 | P2 | protocol-team | One did:key codec in kernel, re-exported by security and used by comms statement schemas. governance didKeySchema and its goods/prohibited copies, and schemas in several other modules, still check the did:key prefix only. Small-order points are rejected only by strict verification. |
| DIV-07 | P2 | protocol-team | Minor-unit money grammar is defined in at least 11 distinct places with different digit bounds and sign rules (grep of non-test sources at HEAD; inline regexes are the dup-protocol gate's known blind spot). 78 digits: packages/kernel/src/validation/schemas.ts:51 AMOUNT_RE (optional '-'), packages/i18n/src/internationalization/currencies/index.ts:36 AMOUNT_RE (optional '-' on nonzero), packages/discovery/src/search/local-options.ts:6 and packages/blindmatch/src/intents/local/index.ts:5 (non-negative; also the apps/pwa/src/blindmatch.ts:115 HTML pattern). 30 digits ({0,29}): packages/mutiny/src/cycle_matching/index.ts:56, packages/mutiny/src/trade_proposals/index.ts:66, packages/mutiny/src/trade_proposals/repository.ts:9 and apps/pwa/src/matching-worker-protocol.ts:38. Unbounded regex with a separate cap: packages/commerce/src/valuation/precision/index.ts:30 parseMinor (length <= 39, MAX = 10^38-1, rejects -0) and apps/pwa/src/listing-editor.ts:12 (non-negative, no bound). Narrower: packages/governance/src/policy/jurisdictions/validate.ts:228 (positive, {0,14}) and packages/discovery/src/search/filter/index.ts:77 (13 digits, plus MAX_PRICE_MINOR = 1e12). Relation: divergent. A kernel-valid 78-digit amount is rejected by commerce (COMMERCE_MONEY_OVERFLOW, pinned by the DIV-07-money-bound tests in tests/compat/protocol-divergence.test.ts) and by mutiny edge admission (30 digits). |
| DIV-08 | P2 | protocol-team | One base64url codec: kernel, canonical unpadded only with optional maxBytes; security encodeBase64url/decodeBase64url delegate to it. No other btoa/atob base64url copy found in package or app sources. |
| DIV-09 | P2 | protocol-team | Error-code tables: one factory (kernel), many namespaces, and mixed signature-failure codes. Locations: packages/kernel/src/errors/app-error.ts defineErrors (single factory); packages/security/src/cryptography/signatures/envelope.ts:36 securitySignatureErrors (SECURITY_SIGNATURE_INVALID, SECURITY_PAYLOAD_NOT_CANONICAL, ...); packages/federation/src/protocol/signatures/envelope.ts:37 federationSignatureErrors (FED_SIGNATURE_INVALID, FEDERATION_DID_UNSUPPORTED, FEDERATION_ENVELOPE_NOT_CANONICALIZABLE); packages/federation/src/envelope.ts: throws plain Error strings ('Invalid signature', 'CID mismatch', 'Invalid envelope fields') with no code; packages/commerce/src/valuation/precision/index.ts:11 moneyErrors; packages/i18n/src/internationalization/currencies/index.ts:7 currencyErrors; packages/moderation/src/antifraud/signals/index.ts:11 signalErrors; packages/governance/src/policy/jurisdictions/model.ts (jurisdictionErrors). Relation: divergent. The factory is shared (wrapped), but the codes are not. Two different codes for the same failure (FED_SIGNATURE_INVALID vs SECURITY_SIGNATURE_INVALID). federation/envelope.ts errors are still uncoded strings; the PWA now maps them to catalog keys by matching the message text (apps/pwa/src/ui-error.ts). Pinned by the characterisation tests DIV-09-signature-error-codes in tests/compat/protocol-divergence.test.ts (they pass at HEAD). |
| DIV-10 | P3 | protocol-team | Governance now uses kernel uuidv7String. Local copies of the refine(isUuidV7) schema remain in packages/platform/src/configuration/flags/schema.ts, packages/platform/src/operations/backups (schema.ts, drill.ts, guard.ts) and packages/auctions/src/auction_integrity/sniping/schema.ts; all call the one kernel isUuidV7. |
| DIV-11 | P2 | protocol-team | Verified by static read: cycle barter matching (packages/mutiny/src/cycle_matching/index.ts:4 MatchEdge, :63 canonicalRing, :83 cycleKey, :99 discoverCycles; admission.ts:44 admitSignedGraph) and pairwise local matching (packages/blindmatch/src/local_matching/matcher/index.ts:73 matchLocalCandidates; session/index.ts:41 createLocalMatchSession) are distinct domains, not duplicates. packages/mutiny/src/trade_proposals/index.ts:111-125 evaluateCoordination accepts a caller-computed Feasibility report rather than duplicating feasibility logic; apps/pwa/src/barter-runtime.ts:106-120 delegates graph admission to admitSignedGraph and adds PWA-owned proposal-leg membership and local listing/hold checks; apps/pwa/src/matching-worker-protocol.ts:35 re-declares edgeSchema (zod copy) while wrapping admitSignedGraph/discoverCycles at :123-124. |
| DIV-12 | P3 | protocol-team | PWA signed-file imports now go through parseImportJson, which calls the strict parser and rejects duplicate keys. Lenient JSON.parse remains on other untrusted-text paths: packages/kernel/src/http/server.ts and packages/commerce/src/settlement/receipts/service.ts. Tests read, not run. |

