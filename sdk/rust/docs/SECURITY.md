# ClassRupted Rust SDK: cryptography and parsing security notes

Scope: `classrupted-types`, `classrupted-codec`, `classrupted-crypto`. Higher crates (`core`,
`matching`, `sdk`) add protocol logic on top; this file covers only what these three guarantee, how
they were checked against the TypeScript implementation, and what they do **not** guarantee.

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
map to `FEDERATION_DID_UNSUPPORTED`. The decoded key is not checked to be a curve point here;
verification does that.

## Secret handling and randomness

* `SecretSeed`: not `Clone`/`Copy`/`PartialEq`/`Display`; `Debug` prints `SecretSeed(<redacted>)`;
  zeroized on drop and through `Zeroize`; bytes only through the explicit `expose_secret()`.
* `Ed25519Signer` stores a dalek `SigningKey` (zeroized on drop with feature `zeroize`) and a public
  key; its `Debug` is redacted. Tests assert that neither seed hex, base64url nor a `[0, 1, 2…]`
  array dump appears in `{:?}` / `{:#?}`.
* `SecretSeed::generate(&mut impl Rng)` calls `fill_bytes` once, wipes its local copy, and on
  error returns the error with the half-filled seed already dropped (zeroized). It never retries
  and never falls back to another entropy source.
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
  counter RNG on purpose).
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
| UTF-8 BOM | the envelope byte parser (`TextDecoder`, `fatal`) silently strips one leading BOM; `parseStrictJson` on a string rejects U+FEFF | `parse_strict_bytes` rejects a BOM by default (`BomPolicy::Reject`); `BomPolicy::Strip` reproduces the TS envelope path | a stripped BOM means two different byte strings carry the same envelope; rejecting is safer, parity is one option away |
| Nesting depth | no hard cap beyond the caller's `maxDepth` | `ABSOLUTE_MAX_DEPTH = 256`; larger `max_depth` is `InvalidOption`. The parser is iterative (1,000,000 `[` returns `DepthExceeded` without stack growth) | defends embedders that pass a huge limit |
| Raw size unit | JS `string.length` (UTF-16 code units) | same, measured in UTF-16 units | parity |

## Reproduce

```sh
cd sdk/rust
export CARGO_TARGET_DIR=/home/user/cr-target
cargo test -p classrupted-types -p classrupted-codec -p classrupted-crypto --all-features
cargo clippy -p classrupted-types -p classrupted-codec -p classrupted-crypto --all-targets --all-features -- -D warnings
cargo build --target thumbv7em-none-eabi --no-default-features -p classrupted-types -p classrupted-codec -p classrupted-crypto
cargo build --target wasm32-unknown-unknown -p classrupted-codec -p classrupted-crypto --features ed25519

# regenerate vectors (deterministic; output must be byte-identical)
node protocol/test-vectors/crypto/gen/gen-ed25519-strict.mjs > protocol/test-vectors/crypto/ed25519-strict.json
```
