# CR-PROTO-0003 Annex — Related and legacy formats (INFORMATIVE)

Spec set: CR-PROTO `0.1.0-draft`. This annex is **informative**. Nothing here creates conformance requirements; rule IDs of the main document govern. Implemented-TS facts were checked against the source on 2026-12-16 at repository HEAD `7cfcb9e` plus the scaffold commit; "verified" means executed, not recalled.

## Annex A — Legacy alpha envelope ("alpha statement"): NOT canonical

**Status: Implemented-TS, in production use by the app, informative only.** Source: `packages/federation/src/envelope.ts` (145 lines). Used by the PWA, vault, bazaar, mutiny, discovery, `tools/cli/records.mjs` (`record verify`). It is **not** interoperable with the canonical envelope of CR-PROTO-0003 and is not a conformance target of this specification set. Whether, when and how the alpha format is retired, frozen, bridged or migrated is **OWNER DECISION OD-02** and is deliberately not decided here; `REMAINING_WORK` lists it as open (P1, XL).

Exact differences (every row from source; rows marked ✓ were also executed):

| Aspect | Alpha (`envelope.ts`) | Canonical (CR-PROTO-0003) |
|---|---|---|
| Member set | Exactly `author,cid,createdAt,ext,payload,prev,seq,sig,type,v`; any other name → `Invalid envelope fields` (`:100`) | Same ten plus unknown top-level members accepted and signed (CRP-ENV-010) |
| `ext` | REQUIRED, object (`{}` default at signing, `:107,139`); no `signerKey`/`crit` semantics | Optional; `signerKey`, `crit`, size ≤ 4096 B (CRP-ENV-030..036) |
| `cid` text | `sha256-` + **64 lowercase hex** (`/^sha256-[a-f0-9]{64}$/`, 71 chars; `:6`) of `SHA-256(canonicalJson(E−{cid,sig}))` (`:127`) | `sha256-` + **43 base64url** (50 chars) of `SHA-256(JCS(U))` (CRP-ENV-011) |
| Signed bytes | `strictCanonicalJson(E−sig)` (`:131`); `sig` unpadded b64url 64 B (`:108`) | `JCS(E−sig)` (CRP-ENV-012) |
| Canonicalizer | kernel `canonicalJson` behind a domain visitor (`kernel/src/hash/canonical.ts`; KD-03) | RFC 8785 JCS with strict domain (`primitives.ts:192`) |
| Size/complexity | 1,048,576 bytes (`:4`), measured as running sum of string/key lengths in UTF-16 units **and** final UTF-8 length; ≤ 50,000 nodes; depth counted from 0 for the root **including scalars**, `> 32` rejected (a scalar nested in 32 containers is accepted, in 33 rejected; an empty 33rd container is accepted) ✓ | raw 1,048,576, canonical 262,144 B, container depth ≤ 32 (CRP-LIM-001..003) |
| `type` | `^classrup\.[a-z][a-z0-9_.]{0,100}/v1$` (`:101`); major fixed `v1` | any non-empty string (CRP-ENV-003) |
| `createdAt` | `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$`, `Date.parse` finite, ISO round-trip equal (`:104`); ≤ now + 5 min (`:126`); optional `maxAgeMs` | Profile grammar (RFC 3339 for `portable`, ES5-ISO subset for `compat`), no clock check (CRP-ENV-005, CRP-PRF-001) |
| `seq`/`prev` | safe integer ≥ 1; `seq==1` ⇒ `prev===null`, else `prev` matches the alpha cid regex (`:105-106`) | integer 1..2^53-1; `prev` null/string, relation unchecked |
| Verifier key | `author` only (`:130`); `ext.signerKey` not interpreted | `ext.signerKey` else `author` (CRP-ENV-014) |
| Ed25519 | WebCrypto `subtle.verify` only; no explicit small-order/canonical-S/torsion pre-checks in this path (`:130-131`) | Strict profile (CRP-SIG-003) |
| Errors | Plain `Error` messages without codes (`Invalid envelope identity`, `Invalid timestamp`, `Invalid sequence`, `Invalid previous CID`, `Invalid extensions`, `Invalid signature encoding`, `CID mismatch`, `Invalid signature`, `Statement outside validity window`, `Wrong statement type`, `Unauthorized author`) | Stable catalogue codes (`error-codes.json`) |
| Chains | Per **subject** (e.g. per listing; tombstone continues the listing chain; reservations are `seq 1`, `prev null`) | Per `(author, signerKey, ext.stream)` (FED-8; Spec-only) |
| Statement types | `classrup.bazaar.listing/v1`, `classrup.alpha.{tombstone,reservation,reservation_release,proposal_revision,consent,withdrawal,want}/v1`, `classrup.vault.alpha_backup/v1`, … (alpha payloads such as the tombstone `{target,reason,listingId,ownerId,revision}` differ from the canonical registry names/payloads, e.g. `classrup.federation.tombstone/v1`) | Registry-driven (Spec-only) |

Executed cross-checks (2026-12-16):
- An alpha-signed envelope (root seed `000102…1f`) verified by the canonical verifier → `FEDERATION_CID_MISMATCH` ✓.
- That alpha signature strict-verifies over `JCS(E−sig)` under the canonical signature rule (`true`) ✓: for JSON-domain values the signed-bytes **structure** is identical; only the `cid` encoding and the field rules differ.
- The canonical golden `rootSigned` verified by the alpha verifier → `Invalid envelope identity` ✓ (cid shape).
- The two cid shapes are disjoint (71 vs 50 characters), so a reader can discriminate by `cid` form without trial verification. This observation is input to OD-02, not a decision.

## Annex B — Security envelope `classrup.security.envelope/v1` (domain-separated)

**Status: Implemented-TS library; no consumer outside tests** (`security/src/cryptography/signatures/envelope.ts`, 910 lines; inventory `inventory.ts`, 387 lines). Different from the federation envelope: it signs a small **header** that carries the context, and the payload is bound by hash.

- Members: `v`(=1), `ctx`, `kid`, `alg`(= `"ed25519"`), `signedAt`, `payloadHash`, optional inline `payload`, `sig`; any other member is rejected (`:30-31`).
- Signed bytes: `JCS({v:1, ctx, kid, alg:"ed25519", signedAt, payloadHash})`, i.e. `{"alg":"ed25519","ctx":"…","kid":"…","payloadHash":"sha256-…","signedAt":"…","v":1}` (`:346-358`). No byte prefix; domain separation is the `ctx` member inside the signed bytes. `payloadHash = "sha256-" + b64url(SHA-256(JCS(payload)))` with floats rejected, payload ≤ 65536 B (`:284`, `:27`).
- Contexts (frozen inventory, grammar `^classrup\/[a-z0-9-]+\/v\d+$`): `classrup/consent/v1` (device key, revision-bound, ≤ 65536 B), `classrup/receipt/v1` (device), `classrup/revocation-list/v1` (relay, ≤ 4096 B), `classrup/release-hold/v1` (release key, ≤ 4096 B). Leading bytes of each signed header are `{"alg":"ed25519","ctx":"<ctx>"`.
- Verification order (summary, `:494-910`): key-status lookup (timeout 5 s) → strict parse (wire ≤ 65536 + 16384 B) → unknown member rejects → `v` (missing: `SECURITY_SIGNATURE_INVALID`; ≠ 1: `UNSUPPORTED_SCHEMA_VERSION`) → `ctx` known and equal to expected (`SECURITY_CONTEXT_MISMATCH`) → header syntax → clock claim flag (|signedAt − now| > 300 s is a **flag**, not a rejection) → payload canonical (`SECURITY_PAYLOAD_NOT_CANONICAL`) → size (`PAYLOAD_TOO_LARGE`) → key resolution (`SECURITY_SIGNER_UNKNOWN`) → strict Ed25519 over the header → `payloadHash` (`SECURITY_PAYLOAD_HASH_MISMATCH`) → binding fields (`SECURITY_BINDING_MISMATCH`) → key status (`SECURITY_KEY_REVOKED`, expired treated as revoked; a revoked key listed as final may still be accepted with flag `finalStatement`).
- `kid` has no code-enforced derivation; the golden convention is `base64url(SHA-256(raw public key))` (43 chars), verified for the golden device key.
- Raw (non-JSON) signing prefixes in the inventory: `classrup-login:v1:`, `classrup-device-link:v1:`, `classrup-device-link-auth:v1`, `classrup-handle:v1`, `classrup-recovery-notice:v1`, `classrup-recovery-dispute:v1`, `classrup-review:v1`, `classrup-review-ticket:v1`, `classrup-attestation:v1`, `classrup-attestation-cosign:v1`, `classrup-attestation-endorsement:v1`, `classrup-relay-receipt:v1`, `classrup-relay-rotate:v1`, `classrup-relay-revoke:v1`, `classrup-relay-restore:v1`, `classrup-backup:v1`, `classrup-backup-manifest:v1`, `classrup-tenant-config:v1`, `classrup-release:v1` (grammar `^classrup-[a-z0-9-]+:v\d+:?$`); plus `ctr-fed-001` (leading `{"author":`, 262144 B) and the request formats `classrup/relay-request/v1` (leading `"@method":`), `fed-10-relay-request`. Byte layouts of most raw prefixes are **unverified** (only login `…:<relayId>:<nonce>`, device-link `…:<did>:<newPublicKey>:<nonce>` [Spec-only] and relay receipt `…\n` are specified). `findPrefixConflicts` flags `prefix_ambiguity`, `leading_bytes_collision`, `missing_challenge_binding`, `invalid_grammar`.
- Spec-only extensions: payload schemas per context, revocation-list heads (`listSeq` strictly increasing, `nextUpdateBy ≤ issuedAt + 24 h`), key-status freshness (relay mode max age 60 s).

## Annex C — Other signing layouts present in app code (diverge from the inventory)

**Status: Implemented-TS, informative.** (1) Comms consent (`comms/src/negotiation/consent/statement.ts`): signed bytes = UTF-8 `classrup.consent.v1` ‖ `0x00` ‖ kernel `canonicalJson(payload)`; statement `{payload, signature(86 b64url), cid}` with `cid = "sha256-" + hex(SHA-256(canonicalJson({payload,signature})))`. (2) Currency snapshot (`commerce/src/valuation/currency/snapshot.ts:51-53`): signed bytes = UTF-8 `classrup.commerce.currency_snapshot/v1` ‖ `0x00` ‖ `canonicalJson(payload)`; digest `sha256Hex` of those bytes. Neither is in the signing inventory; the inventory lists `classrup/consent/v1` as a security-envelope context instead. Unification is OD-12.

## Annex D — Formats outside the signature layer (status only)

Implemented-TS at application level, not part of the wire protocol: sealed secret `classrup.sealed/v1` (scrypt N=2^17 r=8 p=1 → XChaCha20-Poly1305, AAD = UTF-8 `classrup.sealed/v1;scrypt=131072,8,1;xchacha20poly1305`; `identity/src/identity.ts`), encrypted storage rows `classrup.storage-row/v1` (AES-256-GCM, HKDF-SHA256), blob refs `blob:sha256-<43 b64url>`. Spec-only (no code): comms message E2EE (XChaCha20-Poly1305, per-device X25519 wrapping, 256-byte padding buckets), attachments (STREAM, 64 KiB chunks), relay backup chunking (AES-256-GCM, 1 MiB chunks), `classrup.security.wrappedkey/v1`, X25519 agreement keys derived from Ed25519 keys. None of these is specified further here.
