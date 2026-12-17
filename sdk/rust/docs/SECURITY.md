# ClassRupted Rust SDK: cryptography and parsing security notes

Scope: `classrupted-types`, `classrupted-codec`, `classrupted-crypto`, plus the integrator
obligations of `classrupted-core` (envelope and request signatures; see
[Integrator obligations](#integrator-obligations)). Higher crates (`matching`, `sdk`) add logic on
top; this file covers what these crates guarantee, how they were checked against the TypeScript
implementation, and what they do **not** guarantee.

Oracle rule: the TypeScript code (`packages/security/src/cryptography/primitives.ts`,
`packages/federation/src/protocol/signatures/envelope.ts`, `packages/kernel/src/errors/codes.ts`)
is the reference for existing behaviour. Where this document says "equivalent" it means
"reproduces every recorded TS verdict", not "proven equal" (see [Evidence](#evidence)).

## Component diagram

```mermaid
flowchart LR
  subgraph host["Caller / host (owns all I/O, time, entropy)"]
    RNG["Rng impl<br/>(OS RNG, HSM, test double)"]
    STORE["Key storage<br/>(never inside the SDK)"]
  end

  subgraph types["classrupted-types (no deps, no_std)"]
    LIM["limits + Limits"]
    ERR["ErrorCode / FieldErrorCode"]
  end

  subgraph codec["classrupted-codec (no_std + alloc, no serde)"]
    PARSE["parse_strict / parse_strict_bytes<br/>(iterative, dup-key reject)"]
    JCS["canonicalize / canonicalize_bytes<br/>(RFC 8785, ES6 numbers)"]
    B64["base64url (canonical, unpadded)<br/>base64 (padded, RFC 9421 only)"]
  end

  subgraph crypto["classrupted-crypto (no_std + alloc)"]
    TRAITS["traits: Hasher / Verifier / Signer / Rng"]
    SHA["sha256 + sha256_base64url<br/>(sha2)"]
    DID["did:key 0xed01 + base58btc<br/>(own base58, canonical-only)"]
    subgraph ed["feature ed25519"]
      VS["ed25519::verify_strict<br/>explicit rules R1-R9 + dalek verify_strict"]
      SIGN["ed25519::sign / Ed25519Signer<br/>(ed25519-dalek, seed based)"]
      SEED["SecretSeed<br/>zeroize on drop, redacted Debug"]
    end
  end

  types --> codec --> crypto
  types --> crypto
  RNG -- "fill_bytes (only entropy source)" --> SEED
  STORE -- "seed bytes" --> SEED
  SEED --> SIGN
  B64 --> SHA
  B64 --> DID
  PARSE --> JCS
  JCS -. "bytes that get hashed / signed (core)" .-> SHA
  JCS -. "bytes that get signed (core)" .-> SIGN
  TRAITS --- VS
  TRAITS --- SIGN
  TRAITS --- SHA
```

Data that crosses a trust boundary is always bytes or `&str` and goes through
`parse_strict*` first. Nothing in these crates reads a clock, the OS RNG, the environment, the file
system or the network; the only source of entropy is the `Rng` trait object the caller passes in.

## Library choices and why

| Concern | Choice | Version (lock) | Why | Alternatives rejected |
|---|---|---|---|---|
| Ed25519 | `ed25519-dalek` (feature `ed25519`, default features off, feature `zeroize` on) | 3.0.0 (+ `curve25519-dalek` 5.1.0) | pure Rust, `no_std`, builds for `wasm32-unknown-unknown` and `thumbv7em-none-eabi`; `SigningKey` zeroizes on drop; `verify_strict` rejects small-order `A`/`R`, non-reduced `S` and non-canonical `R`; exposes `is_weak()` and `to_edwards().is_torsion_free()` for the extra rules | `ring`/OpenSSL (C code, no `no_std` or `wasm32-unknown-unknown` story); hand-rolled curve arithmetic (never) |
| SHA-256 | `sha2` | 0.11.3 | RustCrypto, `no_std`, always on | hand-rolled |
| Secret wiping | `zeroize` | 1.9.2 | volatile writes the optimizer may not remove; `Zeroize` is implemented by `SecretSeed` | `Drop` with plain assignment (can be elided) |
| JSON | own parser (`codec`) | n/a | TS `parseStrictJson` rejects duplicate keys, lone surrogates, BOM and over-deep input, and its numbers are ES6 doubles; a general-purpose parser such as `serde_json` keeps the last duplicate key and has an integer/float number split. A byte-exact, deterministic, depth-bounded, iterative parser is the protocol. No `serde` in library code | `serde_json` (differs on duplicates and numbers) |
| RFC 8785 | own (`codec`) | n/a | needs ES6 `Number::toString` incl. V8 tie-breaking; verified on 5163 doubles | Rust shortest-float formatting alone (differs from V8 on ties, see Evidence) |
| base64url / base64 | own (`codec`) | n/a | canonical-only decoding (trailing bits zero, no padding, strict alphabet) with a size cap before allocation | `base64` crate (configurable leniency = more surface to pin down) |
| base58btc | own (`crypto`, `pub(crate)`) | n/a | `did:key` only; about 60 lines; inputs capped at 256 chars so the quadratic decode is bounded | a dependency for 60 lines |
| Randomness | injected `Rng` trait | n/a | no `getrandom`/OS dependency, works on wasm/embedded, tests use deterministic doubles, every use of entropy is visible at the call site | `rand` / `getrandom` (hidden entropy, platform features) |

`crypto` depends on `codec` for base64url (`sha256_base64url`, `Signature::to_base64url`). The
dependency list in `docs/ARCHITECTURE.md` row `classrupted-crypto` (`types, sha2, ed25519-dalek,
zeroize`) omits `codec`; the mermaid graph there (`types --> codec --> crypto`) is correct. Please
reconcile the table.

## Strict Ed25519 profile

`ed25519::verify_strict(sig, msg, pk)` takes raw slices (like the TS function) and fails closed.
Every failure is a `CryptoError::VerificationFailed(VerifyFailure)`; `error_code()` maps all of them
to `FED_SIGNATURE_INVALID`. Rules run in this order (first failure wins; only the verdict is part
of the contract, the reason is diagnostic and must not be sent to remote parties):

| # | Rule | TS (`primitives.ts`) | `VerifyFailure` | Verdict gap vs dalek `verify_strict` alone |
|---|---|---|---|---|
| R1 | `len(sig) == 64`, `len(pk) == 32` | `hasCanonicalScalarS`, `getValidatedPublicKeyEntry` | `SignatureLength`, `PublicKeyLength` | none |
| R2 | `sig[63] <= 0x10` | `hasCanonicalScalarS` | `ScalarHighBits` | none (precise reason only) |
| R3 | `S < L` (little-endian compare) | `hasCanonicalScalarS` | `ScalarNotReduced` | none (precise reason only) |
| R4 | `A` canonical encoding: `y < 2^255-19`; no `x = 0` with sign bit | `isCanonicalPointEncoding` L484-L512 | `PublicKeyNonCanonical` | none observable (see below) |
| R5 | `A` decodes to a curve point | `Point.fromBytes(.., false)` | `PublicKeyNotOnCurve` | none |
| R6 | `A` is not small-order | `isSmallOrder` | `PublicKeySmallOrder` | none |
| R7 | **`A` is torsion-free** (`[L]A` = identity) | `isTorsionFree` | `PublicKeyNotTorsionFree` | **yes: dalek accepts mixed-order `A`** |
| R8 | `R` canonical, decodes, not small-order | `fromBytes(R, false)`, `isSmallOrder` | `RNonCanonical`, `RNotOnCurve`, `RSmallOrder` | none |
| R9 | cofactorless `[S]B = R + [k]A`, `k = SHA-512(R‖A‖M) mod L` | `ed25519VerifyStrict` L578-L607 | `EquationMismatch` | none |

R9 is delegated to dalek's `verify_strict`, which recomputes `R` and compares **bytes**, so a
non-canonical `R` can never match even if R8 were removed.

Finding (verified by test, not just by reading docs): `ed25519-dalek` `verify_strict` is **necessary
but not sufficient**. Its documentation lists only small-order `R`/`A`, non-canonical `S` and the
equation. It does not check that `A` is in the prime-order subgroup. For the 7 non-identity torsion
points `T` the corpus builds `A = aB + T` and grinds a message until `k·T = 0`, which makes the
cofactorless equation hold; dalek `verify_strict` accepts those, the TS verifier rejects them, and
this crate rejects them via R7. `tests/ed25519.rs::dalek_verify_strict_alone_is_not_sufficient`
asserts exactly this: the only cases dalek accepts and TS rejects are the `mixedA-*-equation-holds`
ones, and all are rejected here with `PublicKeyNotTorsionFree`.

Mutation results (rules removed one at a time, corpus re-run, then restored):

| Mutation | Corpus verdicts that changed | Interpretation |
|---|---|---|
| drop R7 (torsion-free) | 7 cases flip to accept (`mixedA-torsion{1..7}-equation-holds`) | R7 is the only load-bearing extra rule |
| drop R4 (canonical `A`) | none | verdict-redundant on this corpus: a non-canonical `A` of a non-small-order point needs `y < 19` and a known discrete log, which nobody has. Kept for exact TS parity, early rejection and a precise reason. Reasoned, not proven |
| drop R6 (small-order `A`) | none | dalek `verify_strict` rejects weak `A` itself; kept for the precise reason (`every_small_order_public_key_is_rejected` asserts it) |
| drop R8 (canonical `R`) | none | dalek compares recomputed `R` bytewise, so any non-canonical `R` mismatches |
| drop R2 and R3 | none (only the reported reason of 8 cases changes to `EquationMismatch`) | dalek's own canonical-`S` check covers the verdict |

The Rust API additionally has typed entry points (`Ed25519Verifier::verify(&PublicKey, &[u8],
&Signature)`) which cannot express wrong lengths; they call the same function.

## Evidence

Everything below is reproducible; vectors are synthetic (RFC 8032 keys and the repo's
`000102…1f` golden seeds) and generated deterministically from the TS code by
`protocol/test-vectors/crypto/gen/*.mjs` (Node ≥ 22.18, no network, no clock, no OS randomness).

| Suite | File | Cases | Checked by |
|---|---|---|---|
| Ed25519 strict | `protocol/test-vectors/crypto/ed25519-strict.json` | 354 (20 accept, 334 reject), TS sync vs async WebCrypto disagreements: 0 | `crates/classrupted-crypto/tests/ed25519.rs` |
| did:key | `protocol/test-vectors/crypto/did-key.json` | 68 encode, 6 wrong-length, 353 decode | `tests/did_key.rs` |
| strict JSON | `codec-differential.json` `strict_json` | 719 | `crates/classrupted-codec/tests/differential.rs` |
| JCS numbers | `codec-differential.json` `jcs_numbers` | 5163 doubles (all powers of 2 and 10, ES6 ties, random bits) | same |
| base64url / base64 | `codec-differential.json` | 73+943 / 71+295 | same |
| Constants and error codes | `protocol/test-vectors/crypto/ts-constants.json` | 29 codes, limits | `crates/classrupted-types/tests/ts_oracle.rs` |
| Golden envelopes | `protocol/test-vectors/federation/*.json` (copies of `tests/fixtures/federation/*`) | 3 envelopes: `cid` reproduces, signatures verify, tampering is rejected | `tests/golden_envelope.rs` |

Real divergence the differential test caught during development: for the double
`2227769183197273.25` Rust's shortest formatter breaks a decimal tie upward (`…273.3`) while V8
rounds half to even (`…273.2`). `number_to_string` now formats in exact mode first and falls back
to the shortest digits only if the exact output does not round-trip.

## did:key

`did:key:z` + base58btc(`0xed 0x01` ‖ 32-byte key) (`primitives.ts` L72-L109). `public_key_from_did`
fails closed in this order: shape (prefix, 46-48 base58 chars, alphabet) → `InvalidDid`; not
exactly `ed01` + 32 bytes → `DidUnsupportedCodec` (secp256k1, x25519 and other multicodecs are
reported this way, as in TS); re-encoding differs from the input → `DidNonCanonical`. All three
map to `FEDERATION_DID_UNSUPPORTED`. For TypeScript-oracle parity (`did-key.json` and the 12
weak-key cases in `envelope-differential.json`, which expect `FED_SIGNATURE_INVALID` at VS12),
`public_key_from_did` does not validate the decoded bytes as a curve point.

**Strict DID decoding (N1 / IR-010, feature `ed25519`):** `ed25519::validate_public_key_strict`
factors out public-key rules R4–R7 (canonical encoding `y < 2^255 - 19` and no negative-zero `x`,
on-curve decompression, non-small-order `!is_weak()`, and torsion-free `is_torsion_free()`) and is
reused directly by `ed25519::verify_strict`. `public_key_from_did_strict` runs `public_key_from_did`
followed by `validate_public_key_strict`, returning `CryptoError::DidInvalidPublicKey(VerifyFailure)`
(mapped to `FEDERATION_DID_UNSUPPORTED`) for any weak, non-canonical, off-curve, or mixed-order
point. In `classrupted-core`, `VerifyOptions::strict_did_keys(true)` and
`SignOptions::strict_did_keys(true)` opt into strict DID validation at VS06 (`author`), VS07
(`ext.signerKey`), and signing. Notably, without `strict_did_keys(true)`, a delegated envelope
combining a weak/non-canonical `author` DID with a valid `ext.signerKey` passes verification because
VS12 only checks `ext.signerKey`; enabling `strict_did_keys(true)` closes that gap at VS06.

## Parser output validation bridge (CRP-IP-004)

`classrupted-parser-api` deliberately has no dependency on `classrupted-codec`
(`protocol/specifications/IP-BOUNDARY.md` §5). Its executor `run_parser` enforces parser identity,
media type, input/output byte limits, kind label syntax, UTF-8, and `UntrustedDocument::check_json_bounds`
(an allocation-free, non-validating depth/node scan). Because `check_json_bounds` is not a JSON
validator, a buggy or hostile parser can return malformed JSON, duplicate object keys, lone
surrogates, UTF-8 BOMs, or non-finite numbers and still obtain a `ParseOutcome`.

The facade crate `classrupted-sdk` (behind feature `parser-api`) provides the host-side CRP-IP-004
strict validation bridge under `classrupted_sdk::parser_api`:

* `validate_parse_outcome(&ParseOutcome, &Limits) -> Result<ValidatedDocument, ParseValidationError>`
  re-parses `UntrustedDocument::json()` with `classrupted_codec::parse_strict_bytes`
  (`BomPolicy::Reject`) and canonicalizes the result via RFC 8785 `canonicalize` under `Limits`.
* `run_and_validate_parser(...)` runs `run_parser` with `classrupted_crypto::sha256` for provenance
  and immediately applies `validate_parse_outcome`.
* `ValidatedDocument` holds private fields (`kind`, `Value`, canonical RFC 8785 JSON/bytes,
  `Provenance`) so it can only be constructed by passing strict codec validation.
* `ParseValidationError` is `Copy`, carries no input excerpts, and maps every failure to a stable
  protocol `ErrorCode` (`PAYLOAD_TOO_LARGE` for size/depth bounds, `VALIDATION_FAILED` for malformed
  JSON or invalid input, `NOT_FOUND` for unknown parser, `INTERNAL` for invalid limits or parser
  contract violations).

What this bridge does **not** replace: application-level schema validation of the claimed `kind`,
and OS/process/Wasm isolation for untrusted parser implementations (CRP-IP-005, CRP-IP-006).

## Secret handling and randomness

* `SecretSeed`: not `Clone`/`Copy`/`PartialEq`/`Display`; `Debug` prints `SecretSeed(<redacted>)`;
  zeroized on drop and through `Zeroize`; bytes only through the explicit `expose_secret()`.
* `Ed25519Signer` stores a dalek `SigningKey` (zeroized on drop with feature `zeroize`) and a public
  key; its `Debug` is redacted. Tests assert that neither seed hex, base64url nor a `[0, 1, 2…]`
  array dump appears in `{:?}` / `{:#?}`.
* `SecretSeed::generate(&mut impl Rng)` calls `fill_bytes` once, wipes its local copy, and on
  error returns the error with the half-filled seed already dropped (zeroized). It never retries
  and never falls back to another entropy source. **The caller must pass a CSPRNG** (CRP-SEC-051):
  a counter, a fixed buffer or a seeded test double gives a predictable private key. The one
  defect it can detect, an **all-zero draw** (2^-256 from a real CSPRNG, the symptom of a stubbed
  or uninitialised generator), is refused with `CryptoError::Rng` (checked over every byte without
  an early exit; `from_bytes`/`from_slice` take caller-chosen bytes and are not affected).
* No `unsafe` anywhere (`#![forbid(unsafe_code)]` plus workspace lint). No `unwrap`, `expect`,
  `panic!` or slice indexing in library code (clippy `deny`); parsers are fuzz-shaped
  (`proptest` "never panics" properties over arbitrary bytes).

## Threat assumptions

1. The attacker controls every byte of every envelope, signature, DID, header and message handed to
   `parse_strict*`, `verify_strict`, `public_key_from_did` and the base64 decoders, and can choose
   public keys (including weak, small-order, mixed-order and non-canonical ones).
2. The attacker cannot read process memory, cannot observe timing of **signing** with a secret key
   at fine granularity, and cannot choose the injected RNG's output.
3. The host supplies a cryptographically secure `Rng`; the library cannot detect a bad one.
4. Compiler, `core`/`alloc`, `sha2`, `ed25519-dalek`, `curve25519-dalek` and `zeroize` are correct.
5. The TS implementation is the specification of record for the strict profile; the spec
   (`protocol/specifications/CR-PROTO-0003-signed-envelope.md` CRP-SIG-003/005/006) agrees with the
   rules above.
6. Input size limits are enforced by the caller choosing `Limits`/`ParseOptions`; the defaults are
   the protocol constants (`MAX_PROTOCOL_ENVELOPE_BYTES = 262144`, depth 32).

## What is NOT guaranteed

* **Equivalence is empirical.** It holds for the recorded corpora and properties, not by proof. A
  bug in the TS verifier is reproduced here by design.
* **Verification is not constant-time.** It operates on public data (key, signature, message). Only
  signing touches secrets and relies on dalek's constant-time scalar arithmetic. No claim is made
  about cache or power side channels on wasm or embedded targets.
* **Zeroization is best effort.** Copies made by the caller (the array passed to
  `SecretSeed::from_bytes`), moves, stack spills, swap, core dumps and hibernation images are out of
  scope.
* **Entropy quality** is the caller's: the library cannot tell a CSPRNG from a counter (tests use a
  counter RNG on purpose); it only refuses an all-zero seed draw.
* **Hand-built `Value`s are not bounded.** The parser never nests deeper than its `max_depth`
  (at most 256), but a `Value` you assemble yourself can be nested a million levels deep, and
  cloning, comparing (`==`), `Debug`-printing or dropping such a value recurses once per level and
  aborts the process on a stack overflow. This crate cannot fix that for a value that already
  exists (a custom `Drop` would forbid moving fields out of the enum). What it does: every public
  entry that accepts a caller-built value (`canonicalize*`, `verify_envelope`, `sign_envelope`,
  `Envelope::to_canonical_json`, `cid_of`, `signing_bytes`) refuses nesting beyond 256 with the
  ordinary depth error **before** it clones or recurses (`Value::check_nesting`, iterative, 256
  frames of memory). Build values from untrusted data only through the parser, or call
  `check_nesting` as you build.
* **A `did:key` has no checksum.** A single changed character usually decodes to a different valid
  key; the did-key vectors contain many such accepted mutations. A DID is an identifier, never an
  integrity proof.
* **No protocol policy:** no key-status or revocation lookup, delegation chain, replay or nonce
  handling, expiry, or request-signature windows. That is `classrupted-core`.
* **JSON numbers are IEEE-754 doubles** like JavaScript. Integers above 2^53 lose precision, and
  different source texts can canonicalize to the same bytes. This is protocol behaviour, not a bug.
* **`ErrorCode` is a subset catalog:** the 17 common, 5 federation-signature and 7 `SECURITY_*`
  codes. `PLATFORM_*` codes are deliberately absent.
* **Not audited, not FIPS-validated, not formally verified.** Dependencies carry their own review
  histories; this crate adds the strict-profile glue and the codecs.

## Deliberate differences from the TS code (owner decisions needed)

| Topic | TS | Rust | Why |
|---|---|---|---|
| UTF-8 BOM | the envelope byte parser (`TextDecoder`, `fatal`) silently strips one leading BOM; `parseStrictJson` on a string rejects U+FEFF | `parse_strict_bytes` rejects a BOM by default (`BomPolicy::Reject`); `BomPolicy::Strip` reproduces the TS envelope path. **`classrupted-core` defaults to `Profile::Compat`, which strips** (KD-01, OD-10); `Profile::Portable` rejects (reason `bom`) | a stripped BOM means two different byte strings carry the same envelope; rejecting is safer, parity is one option away. New integrators choose `Portable` |
| Nesting depth | no hard cap beyond the caller's `maxDepth` | `ABSOLUTE_MAX_DEPTH = 256`; larger `max_depth` is `InvalidOption`. The parser is iterative (1,000,000 `[` returns `DepthExceeded` without stack growth). Hand-built values over 256 deep are refused before any clone (`Value::check_nesting`) | defends embedders that pass a huge limit, and hostile hand-built values. Tiny reason-slug difference: a hand-built value deeper than 256 that also holds an earlier non-finite number reports `depth_exceeded`, not `number_non_finite` (same wire code) |
| Raw size unit | string input: JS `string.length` (UTF-16 code units). Byte input (`parseStrictRaw`): `bytes.length > 4 * 262144` is rejected **before** UTF-8 decoding (the later UTF-16 check is implied) | string entry points (`parse_strict`, `verify_envelope_text`): UTF-16 units, parity. **Byte entry points (`parse_strict_bytes`, `verify_envelope_bytes`, `Envelope::parse_bytes`): bytes, BOM included, checked before decoding or any scan**, so an oversize invalid-UTF-8 input is `raw_too_large`, not `invalid_utf8` | CRP-SER-003, CRP-LIM-001, KD-04. A byte input that is within the limit in UTF-16 units but over it in bytes (3-byte characters, padding) was accepted by an earlier revision of this crate and is now `raw_too_large`, as in TS. Pinned by crate tests (`strict_json.rs`, `hardening.rs`). A one-off Node differential of 4,003 generated boundary cases against the TS byte path agreed; its script is not committed, because the vector schema carries text, not bytes, for valid UTF-8 (so the two `maxRaw-utf16-units-*` string vectors are run through the text entry point in `differential.rs`) |
| `sign_request` size | no bound on the `Signature-Input` it emits; its own verifier refuses > 4096 UTF-16 units | same (parity; documented on `sign_request`, pinned by `tests/hardening.rs`) | a `keyid` + `nonce` over ~3.9 KiB yields a request no verifier accepts; keep both short (`generate_nonce` gives 22 characters) |
| `Signature-Input` component list | `"(" *SP [ item *( 1*SP item ) *SP ] ")"` (RFC 8941 inner list): several spaces, a space after `(` or before `)` are accepted | same (pinned both ways by `tests/hardening.rs`) | CRP-SIG-046 says "single spaces"; the code follows RFC 9421/8941 and the spec text is to be relaxed. The list is signed verbatim, so the spacing cannot be altered in transit |
| `SecretSeed::generate` all-zero draw | n/a (no TS equivalent) | `CryptoError::Rng` | a zero seed is a public key; cheap to refuse, consistent with CRP-SEC-051 |

<a id="integrator-obligations"></a>
## Integrator obligations

The library fails closed on everything it can see. These are the things it cannot see, which are
therefore yours. Each is also in the rustdoc of the item concerned.

1. **Choose `Profile::Portable`.** `Profile::Compat` is the default because the first consumer is
   the legacy TypeScript application and the Rust verifier must agree with it byte for byte. It
   accepts a leading UTF-8 byte-order mark (KD-01, OD-10; CRP-SER-002 says a verifier MUST reject
   one): the same envelope then arrives as two different byte strings with one `cid`, which breaks
   any system that hashes, stores or de-duplicates the *received bytes* instead of the `cid`.
   `Portable` rejects it (reason `bom`) and also applies the stricter `createdAt` and `seq` rules
   (KD-07, KD-08) and the signer-key check at signing (KD-10). Set it explicitly on every
   `VerifyOptions` and `SignOptions`. Choose `Compat` on purpose, for TS parity only, and
   de-duplicate by `cid`.
2. **Only ever tighten `Limits`.** The fields of `Limits` are public and nothing stops you from
   raising them. Do not: CRP-LIM-008 forbids a verifier from raising them for envelopes from
   untrusted peers, and each one multiplies what a hostile envelope can cost (raw and canonical
   size: parse, canonicalization, hashing; depth: stack). The protocol defaults are the ceiling.
   This is advisory and not enforced in code (the TS implementation does not enforce it either).
3. **Pass your own canonical destination as `Request::target_uri` when verifying.** `@target-uri`
   is what stops a request signed for relay A from verifying at relay B (CRP-SIG-043). The binding
   exists only if the verifier supplies the URI from its own configuration. Never rebuild it from
   the `Host` header, `X-Forwarded-Host`/`Forwarded`, an absolute-form request line or the scheme
   a proxy reports: the sender chooses all of them, and a verifier that trusts them verifies a
   request signed for any other relay.
4. **Key your `NonceStore` on the pair, not on a concatenation.** `keyid` and `nonce` are
   attacker-chosen text; they are only required to be non-empty and within the header size, so
   control characters and every separator character can occur in either. Use a tuple or a
   length-prefixed encoding. `("a", "b:c")` and `("a:b", "c")` collide under `"{keyid}:{nonce}"`,
   which lets one signer's nonce suppress another signer's request. Make check-and-insert atomic,
   bound the store and fail closed when it is full (CRP-SIG-062). A restart empties an in-memory
   store: requests captured in the last 300 s are replayable afterwards (CRP-SEC-031).
5. **Supply a CSPRNG** to `SecretSeed::generate` and `generate_nonce` (CRP-SEC-051). The library
   cannot tell. It refuses only an all-zero seed draw.
6. **Never build deep `Value`s by hand without bounding them.** See the first bullet of
   "What is NOT guaranteed" for what the library does and does not do about hand-built nesting.
   Dropping, cloning, comparing or printing a value nested hundreds of thousands of levels deep
   aborts the process; no entry point of this crate can prevent that for a value that already
   exists.
7. **Keep `keyid` and `nonce` short when signing requests.** `sign_request` does not bound the
   `Signature-Input` header (parity with TS) and `verify_request` refuses more than 4096 UTF-16
   units, so a ~4 KB `nonce` produces a request that signs and then fails everywhere, including
   at the signer's own verifier.
8. **A valid signature is not authorization** (CRP-ENV-043). `VerifiedEnvelope::not_checked()`
   lists what was not looked at: chain position, de-duplication and replay of envelopes,
   delegation of `ext.signerKey`, revocation. Do not show a verified envelope as "authentic" or
   "approved" without the record layer having established it.
9. **Enable `strict_did_keys(true)` on new deployments (N1 / IR-010).** When `feature = "ed25519"`
   is enabled, set `.strict_did_keys(true)` on `VerifyOptions` and `SignOptions` (alongside
   `Profile::Portable`) so weak, non-canonical, off-curve, and mixed-order `author` and
   `ext.signerKey` DIDs are rejected at VS06/VS07 rather than deferred to VS12 — closing the
   delegated-envelope gap where a weak `author` DID would otherwise never be checked at VS12.
   Leave it `false` only when exact parity with legacy TS `FED_SIGNATURE_INVALID` error codes on
   weak `author` DIDs is required.
10. **Validate every `ParseOutcome` through `validate_parse_outcome` (CRP-IP-004).** Never pass raw
    `UntrustedDocument::json()` bytes to signing, hashing, storage, or transmission directly; always
    cross the strict codec boundary via `classrupted_sdk::parser_api::validate_parse_outcome` (or
    `run_and_validate_parser`) and then apply your application's schema for `doc.kind()`.

## Reproduce

```sh
cd sdk/rust
export CARGO_TARGET_DIR=/home/user/cr-target
cargo test -p classrupted-types -p classrupted-codec -p classrupted-crypto -p classrupted-core --all-features
cargo clippy -p classrupted-types -p classrupted-codec -p classrupted-crypto -p classrupted-core --all-targets --all-features -- -D warnings
cargo build --target thumbv7em-none-eabi --no-default-features -p classrupted-types -p classrupted-codec -p classrupted-crypto -p classrupted-core
cargo build --target wasm32-unknown-unknown -p classrupted-codec -p classrupted-crypto --features ed25519

# regenerate vectors (deterministic; output must be byte-identical)
node protocol/test-vectors/crypto/gen/gen-ed25519-strict.mjs > protocol/test-vectors/crypto/ed25519-strict.json
```
