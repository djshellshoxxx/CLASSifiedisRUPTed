# CR-PROTO-0008 — Request signatures (RFC 9421 HTTP Message Signatures profile)

Spec set: CR-PROTO `0.1.0-draft`. Document status: **Draft, normative**. Implemented-TS: `federation/src/protocol/signatures/http-sig.ts` (721 lines) — library and tests only; **no relay, inbox handler or production caller exists** (`apps/relay` does not exist, ADR-0016). The transport that uses these signatures (`POST /fed/v1/inbox`) is Spec-only.

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD", "SHOULD NOT", "RECOMMENDED", "NOT RECOMMENDED", "MAY", and "OPTIONAL" in this document are to be interpreted as described in BCP 14 [RFC 2119] [RFC 8174] when, and only when, they appear in all capitals, as shown here. Rule IDs `CRP-SIG-040..` (envelope signature rules are `CRP-SIG-001..` in CR-PROTO-0003). Normative references: RFC 9421, RFC 9530, RFC 8941 (structured field syntax, restricted below), RFC 4648.

## 1. Purpose and non-goals

**Status: informative.**

A request signature authenticates one HTTP request (method, full target URI, body digest) to a receiving relay or vault, binds it to the destination, and bounds its replay window. It is separate from, and does not replace, envelope signatures: envelopes authenticate statements; request signatures authenticate the carrying request (CTR-FED-001 FED-10). Not covered: authorization of the key, rate limits, batch semantics.

## 2. Content-Digest (RFC 9530)

**Status: Implemented-TS (library only).**

- **CRP-SIG-040** `Content-Digest` is `sha-256=:` + standard **padded** base64 (RFC 4648 §4) of `SHA-256(body bytes)` + `:`. A string body is its UTF-8 bytes; an absent body is the empty byte string, giving `sha-256=:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=:`. Example: body `{"envelopes":[]}` → `sha-256=:AOEXwLZnrsbHKviJqQPCAcwx+yPJR7fJUJruY07/ick=:`.
- **CRP-SIG-041** A verifier MUST parse the header as a comma-separated dictionary of `alg=value` members (names trimmed and lower-cased, values trimmed); each member needs `=` after at least one character; there MUST be exactly one `sha-256` member (a second one → fail); its value MUST be `:`-delimited strict canonical base64 (CRP-SER-033) decoding to exactly 32 bytes; members of other algorithms are ignored. The comparison with the locally computed digest MUST be constant-time. Any malformation → fail.
- **CRP-SIG-042** A signer MUST remove any caller-supplied `Content-Digest` header and add the computed one before building the signature base.

## 3. Signature-Input and Signature headers

**Status: Implemented-TS (library only).**

- **CRP-SIG-043** *Signed components.* A signer MUST cover exactly `"@method" "@target-uri" "content-digest"`, in this order. A verifier MUST require that the covered list contains at least these three and MUST reject a request listing a component it cannot resolve. (TS also resolves `@authority`, `@scheme`, `@path`, `@query`, `@request-target` and lower-case header names; they are not produced by this profile.) Component values: `@method` = method upper-cased; `@target-uri` = the target URI string exactly as supplied by the caller (it MUST include the destination authority, so a request signed for relay A fails at relay B; it MUST parse as an absolute URL); `content-digest` = header value trimmed. Header lookup is case-insensitive; a header name occurring twice with different spellings is ambiguous and treated as absent.
- **CRP-SIG-044** *Signature base.* One line per covered component, in covered order: `"<component>": <value>`; then the final line `"@signature-params": <params>`; lines are joined with LF (0x0A); no trailing LF; encoded as UTF-8. `<params>` is the Signature-Input member value after `label=` verbatim (inner list and parameters). Duplicate or empty component names, and `@signature-params` in the covered list, are rejected.
- **CRP-SIG-045** *Signature-Input* (signer output): `sig1=("@method" "@target-uri" "content-digest");created=<int>[;expires=<int>];keyid="<s>";nonce="<s>";alg="ed25519"[;tag="classrup/relay-request/v1"]`. `created = floor(nowMs / 1000)`. `keyid` and `nonce` are non-empty; `\` and `"` are escaped with `\`; U+0000..U+001F and U+007F are rejected. Label is `sig1` for signers.
- **CRP-SIG-046** *Signature-Input parsing* (verifier; ≤ 4096 characters). Form `label=(` components `)` `;param=value`…. `label` matches `[a-zA-Z0-9_.*-]+`. Components are non-empty quoted strings separated by single spaces. Parameter names match `[a-z0-9_*-]+` and MUST NOT repeat. Integer values (`created`, `expires`) match `0|[1-9][0-9]*` and are safe integers. Quoted values allow only `\\` and `\"` escapes. `created`, `keyid` (non-empty), `nonce` (non-empty) and `alg` (exactly `ed25519`) are REQUIRED. An unrecognised parameter with an unquoted value is rejected; an unrecognised parameter with a quoted value is accepted and is covered by the signature through the verbatim `<params>`.
- **CRP-SIG-047** *Signature header* (≤ 1024 characters): exactly `<label>=:` + standard padded base64 + `:` for the same label, decoding to exactly 64 bytes. Multiple signatures in one header are rejected.
- **CRP-SIG-048** The signature is Ed25519 over the UTF-8 bytes of the signature base, verified with strict verification (CRP-SIG-001..005) under the key resolved for `keyid`.

## 4. Profiles

- **CRP-SIG-050** *device* profile (device→relay): `expires` REQUIRED with `created < expires ≤ created + 300`; `tag="classrup/relay-request/v1"` REQUIRED; the resolved key kind MUST be `device`. Signer default `expires = created + 300`; any other value MUST be an integer in 1..300 seconds after `created`.
- **CRP-SIG-051** *relay* profile (relay→relay, FED-10): `tag` MUST be absent; `expires` optional (same bound when present); resolved key kind MUST be `peer_relay`. `nonce` is the `batchId` for inbox batches (Spec-only).
- **CRP-SIG-052** *Unspecified profile* (caller does not pick): `tag`, if present, MUST equal `classrup/relay-request/v1` and then `expires` is required; a resolved `device` key requires tag and `expires`; a `peer_relay` key may omit both.
- **CRP-SIG-053** A key kind other than `device` or `peer_relay` is not defined; a `tag` with a `peer_relay` key MUST be rejected.

## 5. Verification order

**Status: Implemented-TS** (`verifyRequest`, `http-sig.ts:426-564`). Inputs: request (method, target URI, headers, body), `resolveKey(keyid)`, `nonceStore`, `nowMs`, optional profile. Every failure is `FEDERATION_REQUEST_SIGNATURE_INVALID` (HTTP 401, not retryable) with an optional `params.reason`; the first failing step decides.

- **CRP-SIG-060** Steps, in order: **RS01** request well-formed and `nowMs` finite; **RS02** the three headers present; **RS03** Signature-Input parses (CRP-SIG-046); **RS04** covered list includes the three required components; **RS05** Signature header parses for the same label; **RS06** profile/tag/expires constraints of CRP-SIG-050..052 (reason `missing_expires` when a tag is present without `expires` in the unspecified profile); **RS07** `|nowMs − created·1000| ≤ 300000`, else reason `created_window` (outcome *stale*); **RS08** if `expires` present: `created < expires ≤ created + 300` (reason `expires_bound`) and `nowMs ≤ expires·1000` (reason `expired`, stale); **RS09** `Content-Digest` equals the digest of the received body (reason `content_digest`); **RS10** `resolveKey(keyid)` returns a 32-byte key (reasons `key_resolution` on exception, `unknown_key` on none) and kind/tag rules hold (reasons `profile_key_mismatch`, `tag_key_mismatch`, `missing_device_tag`, `missing_expires`); **RS11** rebuild the signature base from the **received** request and strict-verify (reason `bad_signature`); **RS12** only now, `nonceStore.checkAndInsert(keyid, nonce, nowMs, created·1000 + 600000)`; `false` → reason `replay` (outcome *replayed*).
- **CRP-SIG-061** The nonce MUST be recorded only after the signature has verified (RS12 after RS11), so unauthenticated traffic cannot fill or poison the store. The key is the pair `(keyid, nonce)`.
- **CRP-SIG-062** `nonceStore.checkAndInsert` MUST be atomic insert-if-absent. It returns `false` when an unexpired entry for the pair exists, and `true` otherwise (an expired entry may be replaced). Entries expire 600 s after `created` (`NONCE_TTL_SEC`). If capacity is exhausted the store MUST fail closed (return `false`). The TS reference store (`createInMemoryNonceStore`, `http-sig.ts:578-721`) is in-memory, default capacity 10000, optional per-key cap, expiry heap, and fair-share eviction of the oldest nonce of the largest bucket; it is a single-process store and offers no cross-restart or cross-node protection (CR-PROTO-0007 CRP-SEC-031).
- **CRP-SIG-063** On `replay` an inbox receiver is expected to answer from its Idempotency-Key store when a stored response exists and refuse otherwise (module spec; Spec-only).
- **CRP-SIG-064** Constants: `REQUEST_WINDOW_SEC = 300`, `NONCE_TTL_SEC = 600`, `RELAY_REQUEST_TAG = "classrup/relay-request/v1"` (`http-sig.ts:7-9`).

## 6. Worked example (golden `classrupDeviceRequest`, `tests/fixtures/federation/rfc9421.json`)

**Status: Implemented-TS (executed against the fixture).**

Seed `000102…1f`, `keyid` = root did, `nowMs = 1793786400000`, `POST https://relay-a.example/fed/v1/inbox`, body `{"envelopes":[]}`, nonce `0192f3a4-5b6c-7d8e-9f01-23456789abcd`, profile `device`. Signature base (4 lines):

```
"@method": POST
"@target-uri": https://relay-a.example/fed/v1/inbox
"content-digest": sha-256=:AOEXwLZnrsbHKviJqQPCAcwx+yPJR7fJUJruY07/ick=:
"@signature-params": ("@method" "@target-uri" "content-digest");created=1793786400;expires=1793786700;keyid="did:key:z6MkehRgf7yJbgaGfYsdoAsKdBPE3dj2CYhowQdcjqSJgvVd";nonce="0192f3a4-5b6c-7d8e-9f01-23456789abcd";alg="ed25519";tag="classrup/relay-request/v1"
```

`Signature: sig1=:YGgOT/BPxO/WZEqIWUeUTZaYC9Jbe6KFxUSB1OqIjBS20Ocuchw/h/dSb1O9rvd1E1w0jxLRStkv4wviu3FDAQ==:`. The RFC 9421 Appendix B.2.6 Ed25519 vector (same fixture file) exercises the base construction for other components (`date`, `@path`, `@authority`, …) and is not accepted by `verifyRequest` (it has no `nonce`/`alg`).

## 7. Known divergences and open points

**Status: informative.**

- **KD-14** `@target-uri` and `@authority` depend on the platform URL parser (WHATWG `URL` in TS: it parses the URI for validity and lower-cases `@authority`). Cross-implementation interop requires callers to pass the exact URI string that is sent on the wire; implementations MUST NOT re-normalize `@target-uri`. Vectors use only normalized lower-case-host, default-port URIs.
- **KD-15** Nonce store durability, multi-node sharing and inbox idempotency are relay concerns and unspecified (OD-13).
- Module spec V06 and this document agree on `created ± 300 s`, `created < expires ≤ created + 300`, `(keyid, nonce)` memory 600 s. Reasons are enumerated in `protocol/schemas/error-codes.json` (`requestReasons`).
