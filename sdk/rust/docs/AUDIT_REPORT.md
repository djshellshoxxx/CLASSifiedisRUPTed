# ClassRupted Rust SDK — Independent Phase 5 Security, Constant-Time, Zeroize & Code Quality Audit

- **Audit date:** 2026-12-17
- **Audited revision:** Base SHA `b7042b6a` (`w5/audit-qualification` worktree, read-only audit of all SDK crates and normative specs)
- **Toolchain & host:** `rustc 1.100.0 (0ef1bc386 2026-11-09)`, LLVM `23.1.5`, `cargo 1.100.0`, `cargo-deny 0.22.3`, `cargo-audit 0.23.0`, `x86_64-unknown-linux-gnu`
- **Scope:** All 10 Rust crates (`classrupted-types`, `classrupted-codec`, `classrupted-crypto`, `classrupted-core`, `classrupted-matching`, `classrupted-parser-api`, `classrupted-sdk`, `classrupted-conformance`, `classrupted-bench`, `classrupted-fuzz`) and protocol specifications (`protocol/specifications/CR-PROTO-0001..0008`, `IP-BOUNDARY.md`, `OWNER-DECISIONS.md`).
- **Disclaimer:** This is an independent internal/AI-assisted engineering audit with compiler-level LLVM IR and x86-64 assembly inspection across optimization levels (`-O0`, `-Os`, `-O3`), static code review, and supply-chain scanning. It is **not** a substitute for an external third-party cryptographic audit prior to production deployment (`CR-PROTO-0007` §11).

---

## 1. Executive Summary

The ClassRupted Rust SDK demonstrates unusually strong engineering and security hygiene across its portable core:

- **Zero P0 (Critical) and zero P1 (High) vulnerabilities** in the Rust SDK itself.
- **Zero `unsafe` code** across every library and conformance crate (`#![forbid(unsafe_code)]` enforced both per-crate and via `[workspace.lints.rust]`).
- **Zero homegrown cryptographic primitives:** SHA-256 delegates to `sha2 0.11.3`, strict Ed25519 signing/verification delegates to `ed25519-dalek 3.0.0` (`features = ["zeroize"]`, `curve25519-dalek 5.1.0`) augmented with explicit strict verification rules R1–R9 (including the load-bearing prime-order subgroup check `is_torsion_free()` that `ed25519-dalek::VerifyingKey::verify_strict` omits).
- **Zero panic primitives in library code:** `unwrap_used`, `expect_used`, `panic`, `indexing_slicing`, `todo`, `dbg_macro` are workspace-denied by clippy (only relaxed in test/bench harnesses).
- **Zero RustSec advisories:** `cargo audit` (1,654 advisories loaded) scanned 90 workspace dependencies and 40 fuzz dependencies with **0 vulnerabilities**; `cargo deny check` passed `advisories`, `bans`, `licenses`, and `sources`.
- **Constant-time verification confirmed at assembly level** across `-O0`, `-Os`, and `-O3` for `verify_content_digest` (branchless SSE2 SIMD at `-O3`, fixed 32-byte XOR-fold loop at `-Os`/`-O0`; zero `memcmp`/`bcmp`, zero secret-dependent `div`/`idiv`).
- **Compiler-level zeroization audit surfaced concrete `STACK_RETENTION` findings (`AUD-01`)** where LLVM 23 hoists `bytes.zeroize()` in `SecretSeed::generate` to an unused stack slot and where by-value return moves in `Ed25519Signer::from_seed` leave an unzeroized 32-byte seed copy on the stack after `retq`.

### Findings Summary

| Severity | Count | Finding IDs |
| --- | ---: | --- |
| **P0 (Critical)** | 0 | — |
| **P1 (High)** | 0 | — |
| **P2 (Medium)** | 6 | `AUD-01`, `AUD-02`, `AUD-03`, `AUD-04`, `AUD-05`, `AUD-06` |
| **P3 (Low)** | 6 | `AUD-07`, `AUD-08`, `AUD-09`, `AUD-10`, `AUD-11`, `AUD-12` |
| **Informational** | 1 | `AUD-13` (consolidated doc/manifest/supply-chain hygiene items) |

---

## 2. Crate-by-Crate Security Coverage Matrix

| Crate | `no_std` | `#![forbid(unsafe_code)]` | Panic Lints Denied | Secrets / Crypto Touched | Resource Bounds | Status |
| --- | :---: | :---: | :---: | --- | --- | --- |
| `classrupted-types` | Yes (no alloc) | Yes (`lib.rs:12`) | Yes (workspace) | None | `Limits::PROTOCOL_DEFAULT` (advisory) | Clean (`AUD-11` non-exhaustive) |
| `classrupted-codec` | Yes (+alloc) | Yes (`lib.rs:21`) | Yes (workspace) | None (error types carry no excerpts) | Iterative parse, `ABSOLUTE_MAX_DEPTH=256`, `Value::check_nesting`, byte-before-UTF-8 raw cap, streaming `CanonOptions::max_bytes` | Clean (`AUD-11` non-exhaustive) |
| `classrupted-crypto` | Yes (+alloc) | Yes (`lib.rs:16`) | Yes (workspace) | `SecretSeed`, `Ed25519Signer`, `ed25519::sign`, `ed25519::verify_strict`, `sha256`, `did:key` | `MAX_BASE58_LEN=256` before quadratic decode | `AUD-01`, `AUD-02`, `AUD-13` |
| `classrupted-core` | Yes (+alloc) | Yes (`lib.rs:34`) | Yes (workspace) | Delegated via `Signer`/`Verifier`; `verify_content_digest`, RFC 9421 `NonceStore`, `NormalUri` | Iterative `check_nesting` before clone; `ext` 4 KiB cap (post-canon); `Signature-Input` 4096 / `Signature` 1024; `Content-Digest` uncapped | `AUD-03`, `AUD-04`, `AUD-05`, `AUD-06`, `AUD-07`, `AUD-09`, `AUD-10` |
| `classrupted-matching` | Yes (+alloc) | Yes (`lib.rs:11`) | Yes (workspace) | SHA-256 only (`Hasher`); no secrets | `MatchLimits::clamped` enforces ceilings; 128 local candidates cap; `O(n)` Final_Sigma lowercasing | `AUD-11`, `AUD-12` |
| `classrupted-parser-api` | Yes (+alloc) | Yes (`lib.rs:157`) | Yes (workspace) | None (provenance via injected SHA-256) | Executor enforces input/output/depth/nodes; steps/time cooperative (documented) | `AUD-08`, `AUD-11` |
| `classrupted-sdk` | Feature-gated | Yes (`lib.rs:51`) | Yes (workspace) | Re-exports only | Delegates to leaf crates | Clean |
| `classrupted-conformance` | `std` (tool) | Yes (`lib.rs:22`) | Yes (workspace) | Synthetic test seeds only | `MAX_LINE_BYTES=64 MiB`, `MAX_SPAWNS=16`, per-case timeout, no shell exec | `AUD-12` (Windows `\` path check) |
| `classrupted-bench` | `std` (bench) | Workspace lint | Relaxed (`lib.rs:10`, bench fixtures only) | Public test seeds only | Synthetic fixtures only | Fixed Cargo 1.100 unused deps in this branch |
| `classrupted-fuzz` | `std` (standalone) | Yes (`lib.rs:10`) | Intentional assertions | Public test seeds only | 5,633 corpus files (<1.72 MB), 2 regressions, 0 crashes | Strengthened invariants in this branch |

---

## 3. Detailed Findings

### AUD-01 [P2 — Medium] Stack Retention of Secret Seed Copies in `SecretSeed::generate`, `Ed25519Signer::from_seed`, and `SecretSeed::from_slice`

- **Category:** Zeroization / `STACK_RETENTION` (`C-ASM1`, `SECRET_COPY`)
- **Locations:**
  - `sdk/rust/crates/classrupted-crypto/src/keys.rs:113-117` (`SecretSeed::from_slice`)
  - `sdk/rust/crates/classrupted-crypto/src/keys.rs:135-148` (`SecretSeed::generate`)
  - `sdk/rust/crates/classrupted-crypto/src/ed25519.rs:154-158` (`Ed25519Signer::from_seed`)
- **Compiler Evidence (`rustc 1.100.0`, LLVM `23.1.5`, `x86_64-unknown-linux-gnu`, `-O3`):**
  1. **What passed (verified in LLVM IR & x86-64 asm):**
     - `SecretSeed::zeroize` and `SecretSeed::drop` (`keys.rs:156-166`) emit 32 volatile `store volatile i8 0` instructions in LLVM IR and 32 un-elided `movb $0, N(%rdi)` stores in x86-64 asm (`Drop::drop` aliases `Zeroize::zeroize`).
     - `ed25519-dalek 3.0.0` is enabled with `features = ["zeroize"]` (`classrupted-crypto/Cargo.toml:20`), which activates `curve25519-dalek/zeroize`, `impl Drop for SigningKey` (`self.secret_key.zeroize()`), `impl ZeroizeOnDrop for SigningKey`, and `impl Drop for ExpandedSecretKey` (`self.scalar.zeroize(); self.hash_prefix.zeroize()`).
     - `ed25519::sign` (`ed25519.rs:139-143`) and `ed25519::public_key_from_seed` (`ed25519.rs:132-135`) both emit explicit calls to `ExpandedSecretKey::drop` and `SigningKey::drop` (on both normal and unwind paths) targeting the exact stack slots holding the local key copies before `retq`.
  2. **Confirmed stack retention in `SecretSeed::generate` (`keys.rs:135-148`):**
     - Source allocates `let mut bytes = [0u8; 32]`, calls `rng.fill_bytes(&mut bytes)`, copies `let seed = Self(bytes)`, and calls `bytes.zeroize()`.
     - In the monomorphized release assembly (`_RINvMs4_...SecretSeed::generate::<CounterRng>`), LLVM hoists the 32 volatile `movb $0` stores from `bytes.zeroize()` to `0(%rsp)..31(%rsp)` **at the very top of the function before filling**, stores the generated secret seed into `32(%rsp)..79(%rsp)`, copies `48(%rsp)..79(%rsp)` into the `sret` return slot `1(%rdi)`, and executes `addq $88, %rsp; retq` **without zeroizing `32(%rsp)..79(%rsp)`**. Even on the `all_zero` error path (`.LBB1_2`), `SecretSeed::drop` wipes `48(%rsp)..79(%rsp)` while leaving `32(%rsp)..47(%rsp)` untouched.
  3. **Confirmed stack retention in `Ed25519Signer::from_seed` (`ed25519.rs:154-158`):**
     - `SigningKey::from_bytes` (`#[inline]`) constructs `SigningKey` in local stack slot `64(%rsp)..288(%rsp)` (with the 32-byte raw seed written via `movups` to `256(%rsp)..288(%rsp)`). Moving `signing` into `Self { signing, public }` executes `memcpy(%rbx, 64(%rsp), 224)` and returns via `addq $480, %rsp; retq` without zeroizing `256(%rsp)..288(%rsp)` because Rust suppresses `Drop` on moved-from locals.
  4. **Intermediate stack copy in `SecretSeed::from_slice` (`keys.rs:113-117`):**
     - `<[u8; 32]>::try_from(bytes).map(Self)` constructs an unzeroized `[u8; 32]` temporary before wrapping in `Self`.
- **Impact:** Out of scope for remote attackers (`CR-PROTO-0007` CRP-SEC-003, `SECURITY.md` §"What is NOT guaranteed": best-effort zeroization), but degrades defense-in-depth against local memory disclosure / core dumps, and contradicts the explicit `bytes.zeroize()` comment at `keys.rs:141-142`.
- **Remediation:**
  1. Rewrite `SecretSeed::generate` to fill `&mut seed.0` directly (`let mut seed = Self([0u8; ED25519_SEED_LEN]); let filled = rng.fill_bytes(&mut seed.0); ...`), removing the intermediate `bytes` array so `SecretSeed::drop` wipes `seed.0` on every error path.
  2. Rewrite `SecretSeed::from_slice` to validate `bytes.len() == ED25519_SEED_LEN` and copy directly into `seed.0`.
  3. Consider storing `Box<SigningKey>` inside `Ed25519Signer` (eliminating move-induced stack copies on return and across moves of `Ed25519Signer` while removing the redundant `public: PublicKey` field since `SigningKey::verifying_key()` is already stored inside `SigningKey`), and add an explicit `impl zeroize::ZeroizeOnDrop for Ed25519Signer {}`.

---

### AUD-02 [P2 — Medium] `public_key_from_did` Accepts Small-Order, Non-Canonical, and Mixed-Order Ed25519 Keys (`IR-010` / `HANDOFF` N1)

- **Category:** Cryptographic Defense-in-Depth / Key Validation
- **Location:** `sdk/rust/crates/classrupted-crypto/src/did_key.rs:38-57`
- **Evidence:** `public_key_from_did` verifies prefix `did:key:z`, base58btc alphabet and length `46..=48`, `[0xed, 0x01]` multicodec header, 32-byte length, and canonical round-trip (`did_from_public_key(&key) == did`), but explicitly does **not** check that the 32 bytes represent a canonical, on-curve, non-small-order, torsion-free Ed25519 point (`did_key.rs:36-37`).
- **Impact:** Inside `classrupted-core::verify_envelope*`, step VS12 calls `ed25519::verify_strict` which enforces R4–R7 and rejects all such keys with `FED_SIGNATURE_INVALID`. However, any caller using `public_key_from_did` standalone (identity admission, peer allowlisting, or an external non-strict verifier — see `docs/protocol/INTERFACE_REQUESTS.md` `IR-010`) will accept invalid/small-order/torsion keys as valid DIDs.
- **Remediation:** Implement strict key validation on DID decode (canonical encoding, curve point decoding, `!is_weak()`, `is_torsion_free()`) when `feature = "ed25519"` is enabled (or via a normative `public_key_from_did_strict` / updated `CR-PROTO-0003` CRP-DID-001 and `did-key.json` vector update, coordinating the `ed25519`-off feature matrix).

---

### AUD-03 [P2 — Medium] `validate_ext` Canonicalizes `ext` Without Passing `limits.max_ext_bytes`

- **Category:** Resource Safety / Bounded Allocation
- **Location:** `sdk/rust/crates/classrupted-core/src/ext.rs:39-48`
- **Evidence:**
  ```rust
  let options = CanonOptions {
      max_bytes: None,
      max_depth: limits.max_depth,
      reject_floats: false,
  };
  let bytes = canonicalize_bytes(ext, &options)
      .map_err(|_| invalid("ext", FieldErrorCode::NotCanonicalizable))?;
  if bytes.len() > limits.max_ext_bytes {
      return Err(invalid("ext", FieldErrorCode::MaxBytesExceeded));
  }
  ```
- **Impact:** On `verify_envelope_bytes`, `ext` is already bounded by `max_envelope_bytes` (256 KiB), so worst-case overshoot before failure is 64× (`256 KiB` allocated for a `4 KiB` cap). On `sign_envelope` (`sign.rs:176-180`), `draft.ext` has **no prior byte-size check**, so a caller passing an oversized `ext` allocates the entire canonicalized string before `validate_ext` rejects it.
- **Remediation:** Set `max_bytes: Some(limits.max_ext_bytes.max(1))` in `CanonOptions`, match `Err(CodecError::CanonicalTooLarge) => return Err(invalid("ext", FieldErrorCode::MaxBytesExceeded))`, `Err(_) => return Err(invalid("ext", FieldErrorCode::NotCanonicalizable))`, and retain `if bytes.len() > limits.max_ext_bytes` to preserve behavior when `limits.max_ext_bytes == 0`.

---

### AUD-04 [P2 — Medium] Unbounded `Content-Digest` Header Scanning and Per-Header Allocations in `request`

- **Category:** Resource Safety / DoS Resilience
- **Locations:**
  - `sdk/rust/crates/classrupted-core/src/request/digest.rs:37-62` (`verify_content_digest`)
  - `sdk/rust/crates/classrupted-core/src/request/mod.rs:153-165` (`Request::header`)
- **Evidence:**
  - `request/header.rs:64` caps `Signature-Input` at `4096` UTF-16 units and `request/header.rs:199` caps `Signature` at `1024` UTF-16 units, but `verify_content_digest` imposes **no length limit** on `Content-Digest`. For every comma-separated member, `digest.rs:47` allocates a lowercased `String` (`trim_js(...).to_lowercase()`).
  - `Request::header` (`request/mod.rs:153-165`) allocates `k.to_lowercase()` on every header in `self.headers` on every lookup (invoked 3+ times per `verify_request`).
- **Impact:** In HTTP deployments behind a reverse proxy with standard header limits (8–64 KiB), impact is low. When `verify_request` or `verify_content_digest` is called directly on untrusted inputs without an external header cap, a multi-megabyte `Content-Digest` header containing many comma-separated dummy members (`a=b,a=b,...`) triggers linear CPU work and `O(N)` heap allocations.
- **Remediation:** Define an explicit `MAX_CONTENT_DIGEST_HEADER_BYTES` bound (e.g., `1024` or `4096` UTF-16 units, coordinated with `CR-PROTO-0008` and TS `http-sig.ts`), and avoid per-item heap allocation by using `eq_ignore_ascii_case` for ASCII header/algorithm names (`k.is_ascii() && name.is_ascii()` fast path).

---

### AUD-05 [P2 — Medium] Default `Profile::Compat` Accepts BOM-Prefixed Bytes and Skips Signer-Key Verification (`OD-29`)

- **Category:** Secure Defaults / Wire Canonicality
- **Location:** `sdk/rust/crates/classrupted-core/src/policy.rs:35-44, 115-123, 159-173`
- **Evidence:** `Profile` derives `#[default] Compat`. `VerifyOptions::new(now)` and `SignOptions::new()` silently select `Profile::Compat`, which strips a leading UTF-8 BOM (`BomPolicy::Strip`, KD-01), accepts ES5-ISO `createdAt` (KD-07), accepts `seq > 2^53 - 1` (KD-08), and skips checking `signer.public_key() == verify_key` at signing time (KD-10). Both `SECURITY.md` §"Integrator obligations" #1 and `CR-PROTO-0007` CRP-SEC-070/077 advise new integrators to use `Profile::Portable`.
- **Impact:** Any integrator calling `VerifyOptions::new(now)` without `.profile(Profile::Portable)` inadvertently accepts two distinct byte sequences (with and without BOM) for one `cid`, breaking raw-byte dedup/caching, and `sign_envelope` can silently emit un-verifiable envelopes when handed the wrong `Signer`.
- **Remediation:** Close `OD-29` before first publication (`publish = true` or `0.2.0`/`1.0.0`) by changing the default to `Profile::Portable` (or requiring an explicit `Profile` argument to `VerifyOptions::new` / `SignOptions::new`).

---

### AUD-06 [P2 — Medium] Top-Level `__proto__` Handling Divergence Between SDK and `ProtocolPort` (`OD-34` / `IR-014` / `KD-56`)

- **Category:** Cross-Implementation Security Parity
- **Locations:**
  - `sdk/rust/crates/classrupted-core/src/verify.rs:196-298`
  - `sdk/rust/crates/classrupted-core/src/sign.rs:117-232`
  - `packages/protocol-port/src/port.ts:98-99, 110, 121`
  - `packages/federation/src/protocol/signatures/envelope.ts:533` (app-side defect, out of SDK edit scope)
- **Evidence:** The Rust SDK safely treats top-level `"__proto__"` as an ordinary `Object` member covered by `cid` and `sig`, rejecting any unsigned appended `"__proto__"` at VS10 with `FEDERATION_CID_MISMATCH` (verified by test in `fuzz/tests/replay.rs`). However, `@classrup/protocol-port` pins rejecting any own top-level `"__proto__"` with `PORT_ENVELOPE_INVALID` on `verifyEnvelope`, `signEnvelope`, and `cidOf`.
- **Impact:** No vulnerability inside the Rust SDK itself, **but** a `wasm-ts` adapter wrapping `classrupted-core` will fail `ProtocolPort` conformance (`tamper/proto-member-unsigned/*`, `sign/reject/proto-member`, `cid/reject/proto-member`) unless resolved.
- **Remediation:** Close `OD-34` (recommended Option B: reserve top-level `"__proto__"` across `CR-PROTO-0003`, Rust SDK, and TS federation). Until closed, any `wasm-ts` adapter must enforce the own-`__proto__` pre-check at the port boundary.

---

### AUD-07 [P3 — Low] Hand-Rolled XOR-Fold Comparison in `verify_content_digest` & Unused `subtle` Workspace Dependency

- **Category:** Constant-Time Robustness / Manifest Hygiene
- **Locations:**
  - `sdk/rust/crates/classrupted-core/src/request/digest.rs:69-73`
  - `sdk/rust/Cargo.toml:22-23`
- **Evidence:** `verify_content_digest` compares the 32-byte decoded digest against `sha256(body)` via a manual loop (`diff |= a ^ b; diff == 0`) rather than `subtle::ConstantTimeEq`. Compiler assembly inspection (`rustc 1.100.0`, LLVM `23.1.5`, x86-64) confirms that **today** all tested optimization levels are branchless:
  - `-O3`: branchless SSE2 (`pcmpeqb` ×2, `pand`, `pmovmskb`, `xorl $65535`, `sete %al`); zero `bcmp`/`memcmp`.
  - `-Os`: fixed 32-iteration `xorb` / `orb` loop, `testb %sil, %sil; sete %bl`; zero `bcmp`/`memcmp`.
  - `-O0`: full 32-iteration iterator loop + `BitXor` + `orb` + `sete`; zero `bcmp`/`memcmp`.
  - Note also that `Content-Digest` is a SHA-256 of the public HTTP body (not a secret MAC/tag).
  - Meanwhile, `sdk/rust/Cargo.toml:22` already declares `subtle = { version = "2.6.1", default-features = false }`, which is currently unused and triggers a Cargo 1.100 `unused_workspace_dependencies` warning.
- **Impact:** No timing leak on current `rustc 1.100.0`/LLVM 23, and input is public; however, a hand-rolled XOR loop carries no `black_box`/optimization barrier against future LLVM idiom recognition lowering it to `bcmp`.
- **Remediation:** Wire `subtle.workspace = true` into `classrupted-core` and replace `digest.rs:69-73` with `bool::from(got.as_slice().ct_eq(&expected))` (aligning with `CR-PROTO-0007` CRP-SEC-054 and clearing the unused `subtle` warning). Remove unused `base64` (`Cargo.toml:23`) and unused `workspace.package.repository` (`Cargo.toml:10`) or inherit `repository.workspace = true` in member manifests.

---

### AUD-08 [P3 — Low] `run_checked` Scans Full UTF-8 Before Checking `limits.max_output_bytes`

- **Category:** Resource Safety / Fail-Fast Ordering
- **Location:** `sdk/rust/crates/classrupted-parser-api/src/parser.rs:397-402`
- **Evidence:** `run_checked` validates `core::str::from_utf8(document.json())` on line 397 **before** checking `if document.json().len() > limits.max_output_bytes` on line 400.
- **Impact:** A misbehaving parser returning a huge non-UTF-8 buffer triggers a full `O(n)` UTF-8 scan before rejecting (unlike `classrupted-codec::parse_strict_bytes`, which enforces the raw byte cap in `O(1)` before UTF-8 validation).
- **Remediation:** Move `if document.json().len() > limits.max_output_bytes { return Err(ParseError::OutputTooLarge); }` ahead of `core::str::from_utf8` (and verify contract tests in `classrupted-parser-api/tests/contract.rs` do not depend on `InvalidOutput` winning over `OutputTooLarge`).

---

### AUD-09 [P3 — Low] Request Signer/Parser Input Asymmetries (`OD-31` / `KD-58` / `KD-61` / Control Chars / Nonce All-Zero Check)

- **Category:** Input Validation / Defense-in-Depth
- **Locations:**
  - `sdk/rust/crates/classrupted-core/src/request/sign.rs:93-140` (`sign_request`: no 4096-unit output cap, no HTTP `tchar` check on `req.method`)
  - `sdk/rust/crates/classrupted-core/src/request/sign.rs:159-163` (`generate_nonce`: does not reject an all-zero 16-byte RNG draw)
  - `sdk/rust/crates/classrupted-core/src/request/header.rs:36-60` (`parse_quoted`: accepts raw ASCII control characters `0x00..=0x1f`, `0x7f` and non-ASCII bytes in `Signature-Input` quoted strings, wider than RFC 8941 §3.3.3 `%x20-7E`)
- **Impact:** Cannot forge signatures (verifier fails closed on >4096 units and signs `params_tail` verbatim), but: (a) a broken/stubbed all-zero `Rng` passed to `generate_nonce` silently yields colliding `"AAAAAAAAAAAAAAAAAAAAAA"` nonces; (b) accepting control characters in `keyid`/`nonce` increases log-injection and delimiter-collision risk for hosts that violate `SECURITY.md` obligation #4.
- **Remediation:** On closing `OD-31`, enforce `MAX_SIGNATURE_INPUT_HEADER_BYTES` and RFC 9110 `tchar` validation on `req.method` in `sign_request`; refuse all-zero draws in `generate_nonce` (consistent with `SecretSeed::generate`); consider restricting `parse_quoted` to RFC 8941 `%x20-7E` in lockstep with TS `http-sig.ts`.

---

### AUD-10 [P3 — Low] `created_at::parse_portable` Skips Calendar-Date Validation (Spec-Aligned Deviation from Strict RFC 3339 §5.7)

- **Category:** Cross-Implementation Interoperability
- **Location:** `sdk/rust/crates/classrupted-core/src/created_at.rs:224-277` (specifically line 269)
- **Evidence:** `parse_portable` checks `(1..=12).contains(&month) && (1..=31).contains(&day)` without validating days-in-month / leap years (so `2026-02-31T00:00:00Z` parses and rolls over to `2026-03-03`). This **matches `CR-PROTO-0003` CRP-ENV-005 verbatim** ("no calendar-validity check (`2026-02-30T00:00:00Z` is accepted)"), whereas `classrupted-matching/src/local/time.rs:43` enforces exact Gregorian `days_in_month(year, month)` calendar validity.
- **Impact:** Conforms to the current `CR-PROTO-0003` draft and maintains `Portable ⊆ Compat`, but external third-party RFC 3339 verifiers implementing RFC 3339 §5.7 strictly will reject calendar-invalid dates accepted by `Profile::Portable`.
- **Remediation:** Track under `OD-08`: before freezing `CR-PROTO 1.0`, decide whether `Profile::Portable` should add `days_in_month` calendar validation (matching `local/time.rs`).

---

### AUD-11 [P3 — Low] Incomplete `#[non_exhaustive]` Coverage on Extensible Public Structs/Enums (`COMPATIBILITY.md` §5 Audit Item)

- **Category:** Semver & API Evolution Safety
- **Locations:**
  - `classrupted-types`: `Limits` (`limits.rs:103`)
  - `classrupted-codec`: `ParseOptions` (`parse.rs:37`), `CanonOptions` (`canonical.rs:21`), `BomPolicy` (`parse.rs:25`)
  - `classrupted-matching`: `MatchLimits` (`cycle/limits.rs:53`), `MatchOptions` (`cycle/limits.rs:137`), `MatchEdge` (`cycle/edge.rs:20`), `MatchStats` (`cycle/discover.rs:18`), `MatchResult` (`cycle/discover.rs:35`), `CycleSuggestion` (`cycle/select.rs:20`), `CycleScore` (`cycle/policy.rs:13`), `Truncation` (`cycle/search.rs:17`), `LocalMatchOptions` (`local/schema.rs:489`), `LocalMatchSuggestion` (`local/matcher.rs:48`), `Kind` (`local/schema.rs:153`), `Condition` (`local/schema.rs:175`)
  - `classrupted-parser-api`: `ParseLimits` (`limits.rs:40`), `Capabilities` (`parser.rs:12`), `ParseRequest` (`parser.rs:25`), `ParserInfo` (`registry.rs:11`)
- **Evidence:** `classrupted-types` errors, `classrupted-codec` errors, `classrupted-crypto` errors, `classrupted-core` options/results/enums, and `classrupted-parser-api` errors are well-annotated with `#[non_exhaustive]`. The types listed above omit `#[non_exhaustive]`, allowing external callers to construct them with struct literals or match exhaustively.
- **Impact:** Adding any field or enum variant to those types post-publication will be a semver-breaking API change.
- **Remediation:** Before `0.2.0` / `1.0.0`, add `#[non_exhaustive]` (plus builder/constructor helpers where absent) to all extensible options, limits, stats, and result types (`Limits`, `ParseOptions`, `CanonOptions`, `MatchLimits`, `MatchOptions`, `ParseLimits`, `MatchStats`, `MatchResult`, `Truncation`, `LocalMatchOptions`). Explicitly document intentionally exhaustive data types (`Value`, `PayloadPresence`, `MatchEdge`).

---

### AUD-12 [P3 — Low] Minor Hardening Items in `conformance` and `matching`

- **Locations:**
  1. `sdk/rust/crates/classrupted-conformance/src/manifest.rs:215`: `VectorStore::read` rejects `..` and leading `/` by splitting on `'/'`, but does not reject `'\\'` or Windows drive prefixes (`Component::Prefix`). On Windows hosts, a malformed manifest entry containing `..\` could escape `dir`. (Test-only CLI crate; low impact.)
  2. `sdk/rust/crates/classrupted-matching/src/cycle/edge.rs:33, 77-102`: `MatchEdge::receiver_offering_listing_cid` is not bounded by `limits.max_id_units` (documented inherited TS quirk, `OD-20`), allowing an unbounded string to flow into `input_digest` (`cycle/hash.rs:33-35`).
- **Remediation:**
  1. In `manifest.rs:215`, reject `'\\'` and verify `Path::new(rel).components().all(|c| matches!(c, Component::Normal(_)))`.
  2. Document clearly in host integration guidance (and close under `OD-20`) that untrusted `MatchEdge` inputs should bound `receiver_offering_listing_cid` at admission.

---

### AUD-13 [Informational] Documentation Accuracy, Dead Unwrap Pad, and Cargo 1.100 Workspace Manifest Warnings

1. **Inverted doc comment on `Ed25519Signer::from_seed`** (`sdk/rust/crates/classrupted-crypto/src/ed25519.rs:152-153`): states "(the seed itself is not retained; the expanded key is, zeroized on drop by `ed25519-dalek`)". Verified in `ed25519-dalek 3.0.0` (`src/signing.rs:77-82, 606-609`): `SigningKey` retains the 32-byte `secret_key` seed (zeroized on drop) and computes `ExpandedSecretKey` per `sign()` call (also zeroized on drop).
2. **Imprecise comment on `scalar_is_reduced`** (`sdk/rust/crates/classrupted-crypto/src/ed25519.rs:36`): calls the MSB-first comparison a "constant-structure scan", though line 40 returns early on `a != b`. Safe because `S` is a public signature scalar (see §4).
3. **Dead `unwrap_failed` stub in `ed25519::sign`** (`sdk/rust/crates/classrupted-crypto/src/ed25519.rs:142`): calling `ed25519_dalek::Signer::sign` emits a dead `core::result::unwrap_failed` landing pad in x86-64 asm (unreachable because `SigningKey::try_multipart_sign` is infallible); switching to `try_sign` (as `Ed25519Signer::sign` already does) eliminates the dead panic call site.
4. **Cargo / Clippy 1.100.0 warnings outside owned crates**:
   - Cargo 1.100 emits 3 workspace manifest warnings in `sdk/rust/Cargo.toml:10, 22, 23` (unused `workspace.package.repository`, unused workspace dep `subtle`, unused workspace dep `base64`) and 1 crate manifest warning in `sdk/rust/crates/classrupted-conformance/Cargo.toml:26` (unused dependency `classrupted-parser-api`, used only in integration tests so it belongs in `[dev-dependencies]`). (The 2 warnings in `classrupted-bench/Cargo.toml` for `classrupted-parser-api` and `criterion` were resolved in this branch by moving them to `[dev-dependencies]`.)
   - Clippy 1.100.0 flags `clippy::chunks_exact_to_as_chunks` at `sdk/rust/crates/classrupted-conformance/src/util.rs:31` (`bytes.chunks_exact(2)` -> `bytes.as_chunks::<2>().0.iter()`; `slice::as_chunks` is stable since MSRV 1.88). All 8 other workspace crates pass `cargo clippy --locked --all-targets --all-features -- -D warnings` on `rustc 1.100.0` with 0 warnings.
5. **Reconciled note in `SECURITY.md`** (`sdk/rust/docs/SECURITY.md:77-80`): notes that `ARCHITECTURE.md` omits `codec` from `classrupted-crypto`'s dependency list, which has already been fixed in `ARCHITECTURE.md:12`.

---

## 4. Constant-Time Analysis & Triage Table

Method: Static source inspection of every branch, comparison, division, and table lookup across `classrupted-crypto` and `classrupted-core`, corroborated by x86-64 assembly and LLVM IR emitted by `rustc 1.100.0` (LLVM `23.1.5`) at `-O0`, `-Os`, and `-O3`.

| Routine | Location | Operation Inspected | Data Classification | Compiler Output (`x86_64`) | Verdict |
| --- | --- | --- | --- | --- | --- |
| `SecretSeed::generate` all-zero check | `crypto/src/keys.rs:139` | `bytes.iter().fold(0u8, \|acc, b\| acc \| b) == 0` | Secret seed (only 1-bit predicate `seed == 0`, rejected on match) | `-O3`: branchless SIMD `por` + `pcmpeqb` + `pmovmskb` over all 32 bytes; branch only on final `all_zero` rejection | **Clean** (no secret-dependent early exit) |
| `ed25519::sign` / `Ed25519Signer::sign` / `public_key_from_seed` | `crypto/src/ed25519.rs:132-181` | Scalar clamping, SHA-512, scalar-basepoint mul | Secret seed / `ExpandedSecretKey` | Delegated to `ed25519-dalek 3.0.0` / `curve25519-dalek 5.1.0`; 0 `div`/`idiv` in wrapper functions | **Clean** (constant-time guarantees owned by `curve25519-dalek`) |
| `verify_content_digest` digest compare | `core/src/request/digest.rs:69-73` | 32-byte XOR-fold (`diff \|= a ^ b; diff == 0`) | Public body SHA-256 (not secret MAC) | `-O3`: branchless SSE2 (`pcmpeqb`/`pand`/`pmovmskb`/`xorl`/`sete`); `-Os`: 32-iter `xorb`/`orb`; `-O0`: 32-iter loop; 0 `bcmp`/`memcmp`, 0 `div` | **Clean** (`AUD-07` recommends `subtle::ConstantTimeEq` for future compiler resilience) |
| `ed25519::scalar_is_reduced` | `crypto/src/ed25519.rs:37-44` | Early-exit loop comparing `s` vs `L_LE` | **Public** signature scalar `S` | Branching compare | **False Positive** (public input only; see `AUD-13` comment nit) |
| `ed25519::is_canonical_point_encoding` | `crypto/src/ed25519.rs:48-65` | Branches on `y_top`, `sign`, `b0` | **Public** point `A` or `R` | Branching compare | **False Positive** (public input only) |
| `ed25519::verify_strict` | `crypto/src/ed25519.rs:73-120` | Sequential R1–R9 early returns | **Public** `(sig, msg, pk)` | Variable-time fail-fast | **False Positive** (all inputs public; `CR-PROTO-0007` CRP-SEC-054) |
| `base58::encode` / `base58::decode` | `crypto/src/base58.rs:21-77` | `carry % 58`, `carry /= 58`, table lookup | **Public** Ed25519 public key (`did:key` only) | Uses division/modulo | **False Positive** (never called on secrets; public keys only) |
| `verify_from_vs04` `cid` compare | `core/src/verify.rs:270` | `cid_text(&unsigned) != claimed` | **Public** content hash | String `!=` | **False Positive** (public content identifier; `CRP-SEC-054`) |

### Mathematical Verification of Mixed-Order `R` in `ed25519::verify_strict`

`ed25519::verify_strict` (`ed25519.rs:73-120`) checks `key.to_edwards().is_torsion_free()` on `A` (R7), checks `r_point.is_weak()` on `R` (R8, rejecting all 8 small-order points), and then delegates to `key.verify_strict(message, sig)` (R9, cofactorless equation `[S]B = R + [k]A`). Does omitting an explicit `is_torsion_free()` call on `R` allow any mixed-order `R = R_L + T` (with non-identity torsion component `T ∈ E[8] \ {0}`) to verify?

**Proof that mixed-order `R` can never pass R7 + R9:**
1. The basepoint `B` has prime order `L`, so `[S]B ∈ E[L]` (torsion-free).
2. Rule R7 guarantees `A ∈ E[L]`, so `[k]A ∈ E[L]` (torsion-free).
3. Under the cofactorless equation R9 (`[S]B = R + [k]A`), any accepted `R` satisfies `R = [S]B - [k]A ∈ E[L]` (since `E[L]` is a subgroup).
4. Therefore, any `R` with a non-trivial torsion component `T ≠ 0` has `R + [k]A ∉ E[L]`, which can never equal `[S]B ∈ E[L]`, and `verify_strict` fails deterministically with `EquationMismatch`.

---

## 5. Error Leakage & Privacy Audit

Inspected every public error type and sensitive type across all crates:

- **`SecretSeed`** (`crypto/src/keys.rs:104-172`): No `Clone`, `Copy`, `PartialEq`, `Display`, or `Serialize`. `Debug` prints literal `"SecretSeed(<redacted>)"` (verified in assembly: static 22-byte string, never touches `self.0`).
- **`Ed25519Signer`** (`crypto/src/ed25519.rs:146-168`): `Debug` outputs `public_key` and literal `"<redacted>"` for `secret` (verified in assembly).
- **`ErrorCode` / `FieldErrorCode` / `UnknownErrorCode`** (`types/src/error.rs`): Unit/copy enums, static wire strings only.
- **`CodecError`** (`codec/src/error.rs`): Copy enum, static `snake_case` slugs only; zero input excerpts, zero offsets, zero paths.
- **`CryptoError` / `VerifyFailure`** (`crypto/src/error.rs`): Copy enums, static slugs only; zero key bytes or signature bytes.
- **`EnvelopeError`** (`core/src/error.rs:187-289`): Holds only `ErrorCode`, `Option<VerifyStep>`, `Option<Reason>`, `Option<FieldIssue>` (`path: &'static str`), and `Option<&'static str>` detail. Zero dynamic/attacker-controlled strings.
- **`RequestError` / `RequestReason` / `RequestOutcome`** (`core/src/request/mod.rs:274-424`): Copy types, static strings only.
- **`MatchError` / `LocalMatchError`** (`matching/src/{cycle,local}/error.rs`): Copy enums, static strings only.
- **`ParseError`** (`parser-api/src/error.rs`): Copy enum, static strings only; zero input excerpts or file paths (`CRP-IP-006`, `CRP-SEC-071`).
- **Telemetry / Ambient I/O (`CRP-SEC-014`, `CRP-SEC-086`):** Confirmed zero `std::time`, `std::fs`, `std::net`, `std::env`, `getrandom`, `static mut`, or `OnceLock`/`LazyLock` in all 7 portable crates (`types`, `codec`, `crypto`, `core`, `matching`, `parser-api`, `sdk`).

---

## 6. Dependency, Licensing & Supply-Chain Audit

Executed on 2026-12-17 with `cargo-deny 0.22.3` and `cargo-audit 0.23.0` (RustSec Advisory DB: `1654` security advisories loaded from `/opt/cargo/advisory-db`):

| Scope | Tool | Exact Result | Notes |
| --- | --- | --- | --- |
| `sdk/rust` (workspace, 90 lockfile crates) | `cargo deny check` | **PASS** (`advisories ok, bans ok, licenses ok, sources ok`) | 1 warning: duplicate `syn` (`2.0.119` via `curve25519-dalek-derive`/`zerocopy-derive` vs `3.0.10` via `serde_derive` used only by `criterion`/`classrupted-bench`). Zero duplicates in shipping library crates. |
| `sdk/rust` (workspace, 90 lockfile crates) | `cargo audit` | **PASS** (`0` vulnerabilities, `0` warnings) | Scanned 90 crate dependencies against 1,654 advisories. |
| `sdk/rust/fuzz` (standalone, 40 lockfile crates) | `cargo audit` | **PASS** (`0` vulnerabilities, `0` warnings) | Scanned 40 crate dependencies against 1,654 advisories. |
| `sdk/rust/fuzz` (standalone, against `../deny.toml`) | `cargo deny --config ../deny.toml check` | `advisories ok, bans ok, sources ok`; `licenses FAILED` on `libfuzzer-sys 0.4.13` only | Expected & documented in `docs/FUZZING.md`: `libfuzzer-sys` is `(MIT OR Apache-2.0) AND NCSA` (OSI-approved LLVM runtime); fuzz crate is non-shipping and excluded from workspace. |

### `sdk/rust/deny.toml` Policy Review
- `advisories.yanked = "deny"`, `ignore = []` — strict, no suppressed CVEs.
- `licenses.allow` — permissive OSI/FSF licenses only (`MIT`, `Apache-2.0`, `Apache-2.0 WITH LLVM-exception`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`, `Unicode-3.0`, `Unicode-DFS-2016`, `Zlib`, `CC0-1.0`, `Unlicense`). Workspace crates are `publish = false` with no license yet (`OD-01`), ignored via `[licenses.private] ignore = true`.
- `bans.wildcards = "deny"`, `sources.unknown-registry = "deny"`, `sources.unknown-git = "deny"` — strictly pinned to crates.io.

---

## 7. Prioritized Wave 2 Remediation Checklist (for Coordinator)

| Priority | Finding | Concrete Fix | Target File(s) |
| :---: | --- | --- | --- |
| 1 | `AUD-01` (P2) | Fill `&mut seed.0` directly in `SecretSeed::generate` and `SecretSeed::from_slice`; consider `Box<SigningKey>` + `ZeroizeOnDrop` on `Ed25519Signer`. | `classrupted-crypto/src/{keys,ed25519}.rs` |
| 2 | `AUD-03` (P2) | Pass `max_bytes: Some(limits.max_ext_bytes.max(1))` in `validate_ext` and map `CanonicalTooLarge` -> `MaxBytesExceeded`. | `classrupted-core/src/ext.rs` |
| 3 | `AUD-04` (P2) | Add `MAX_CONTENT_DIGEST_HEADER_BYTES` cap in `verify_content_digest` and zero-alloc ASCII folding in `Request::header` / `digest.rs`. | `classrupted-core/src/request/{digest,mod}.rs`, `CR-PROTO-0008` |
| 4 | `AUD-02` (P2) | Strict point validation in `public_key_from_did` (coordinated with `IR-010`, `ed25519` feature, `did-key.json` vectors). | `classrupted-crypto/src/did_key.rs` |
| 5 | `AUD-05` / `AUD-06` (P2) | Close owner decisions `OD-29` (`Profile::Portable` default) and `OD-34` (reserve top-level `__proto__`). | `classrupted-core/src/{policy,verify,sign}.rs` |
| 6 | `AUD-07` / `AUD-13` (P3/Info) | Use `subtle::ConstantTimeEq` in `digest.rs` (clearing unused `subtle`), remove unused `base64` / fix `repository` in `sdk/rust/Cargo.toml`, fix `Ed25519Signer::from_seed` doc comment, use `try_sign` in `ed25519::sign`. | `sdk/rust/Cargo.toml`, `classrupted-core/src/request/digest.rs`, `classrupted-crypto/src/ed25519.rs` |
| 7 | `AUD-08` / `AUD-09` / `AUD-11` / `AUD-12` (P3) | Check `max_output_bytes` before `from_utf8` in `run_checked`; refuse all-zero draw in `generate_nonce`; finalize `#[non_exhaustive]` before `0.2.0`/`1.0.0`; harden Windows path check in `manifest.rs`. | `classrupted-parser-api/src/parser.rs`, `classrupted-core/src/request/sign.rs`, `classrupted-conformance/src/manifest.rs` |

---

## 8. Wave 2 & Wave 2.5 Remediation Verification Status

All actionable engineering findings from §§3–7 that do not depend on open owner decisions (`OD-29`, `OD-31`, `OD-34`, `OD-08`, `OD-20`) were remediated in Wave 2 (`73bc1f17`) and hardened in Wave 2.5 after an independent fresh-agent code review of `73bc1f17`.

| Finding | Severity | Status | Evidence / Resolution |
| --- | :---: | :---: | --- |
| `AUD-01` | P2 | **RESOLVED** | `SecretSeed::generate` and `SecretSeed::from_slice` (`classrupted-crypto/src/keys.rs`) now construct `Self([0u8; 32])` first and fill `&mut seed.0` in place (eliminating the unzeroized intermediate stack buffer). `Ed25519Signer` (`classrupted-crypto/src/ed25519.rs`) now wraps `Box<SigningKey>` and implements `zeroize::ZeroizeOnDrop`, eliminating move-induced stack copies of the raw seed. |
| `AUD-02` | P2 | **RESOLVED (opt-in SDK 0.1)** | Implemented `ed25519::validate_public_key_strict`, `CryptoError::DidInvalidPublicKey(VerifyFailure)` -> `FEDERATION_DID_UNSUPPORTED`, `public_key_from_did_strict`, `VerifyOptions::strict_did_keys(bool)`, `SignOptions::strict_did_keys(bool)`, and WASM `did_key_decode_strict` / `strictDidKeys`. Verified against 59 synthetic vectors in `protocol/test-vectors/crypto/did-key-strict.json` (8 small-order, 18 non-canonical, 4 off-curve, 21 mixed-order/torsion, 8 valid) in both Rust (`classrupted-crypto`) and compiled WASM (`sdk/rust/wasm/tests/node-wasm.test.mjs`). Default remains `false` in SDK 0.1 to preserve 12 weak-`author` cases in `envelope-differential.json` (`CR-PROTO-0003` `CRP-DID-006`, `KD-63`, `OD-29`). |
| `AUD-03` | P2 | **RESOLVED** | `validate_ext` (`classrupted-core/src/ext.rs`) now passes `max_bytes: Some(limits.max_ext_bytes.max(1))` into `canonicalize_bytes`, maps `CodecError::CanonicalTooLarge` -> `FieldErrorCode::MaxBytesExceeded`, and retains the `bytes.len() > limits.max_ext_bytes` post-check for `max_ext_bytes == 0`. Regression-tested in `classrupted-core/tests/hardening.rs` for both oversized `ext` and `max_ext_bytes == 0`. |
| `AUD-04` | P2 | **RESOLVED** | Added `MAX_CONTENT_DIGEST_HEADER_BYTES = 16_384` cap in `verify_content_digest` (`classrupted-core/src/request/digest.rs`) and replaced per-lookup `to_lowercase()` allocations in `Request::header` (`classrupted-core/src/request/mod.rs`) and algorithm matching in `digest.rs` with zero-alloc `eq_ignore_ascii_case`. Regression-tested in `classrupted-core/tests/hardening.rs`. |
| `AUD-05` | P2 | **OPEN (Owner Decision `OD-29`)** | `Profile::Compat` remains the SDK 0.1 default pending owner approval of `OD-29` (`Profile::Portable` default). Integrators should explicitly call `.profile(Profile::Portable)` and `.strict_did_keys(true)`. |
| `AUD-06` | P2 | **OPEN (Owner Decision `OD-34`)** | Top-level `"__proto__"` reservation across `CR-PROTO-0003`, Rust SDK, and TS federation requires owner sign-off (`OD-34`, `IR-014`). Rust SDK safely includes `"__proto__"` in `cid`/`sig` and rejects unsigned tampering (`fuzz/tests/replay.rs`). |
| `AUD-07` | P3 | **RESOLVED** | Wired `subtle.workspace = true` into `classrupted-core` (`classrupted-core/Cargo.toml`, `sdk/rust/fuzz/Cargo.lock`) and replaced the manual XOR loop in `request/digest.rs` with `subtle::ConstantTimeEq::ct_eq`. |
| `AUD-08` | P3 | **RESOLVED** | `run_checked` (`classrupted-parser-api/src/parser.rs`) now checks `document.json().len() > limits.max_output_bytes` in `O(1)` before scanning UTF-8 (`core::str::from_utf8`); doc comment updated to match. |
| `AUD-09` | P3 | **OPEN (Owner Decision `OD-31`)** | Request signer/parser strictness (`MAX_SIGNATURE_INPUT_HEADER_BYTES` on sign, RFC 9110 `tchar` check, RFC 8941 `%x20-7E` quoted strings, all-zero nonce draw) tracked under `OD-31` so Rust/TS differential parity stays intact until approved. |
| `AUD-10` | P3 | **OPEN (Owner Decision `OD-08`)** | `created_at::parse_portable` matches `CR-PROTO-0003` `CRP-ENV-005` verbatim; Gregorian calendar validity (`days_in_month`) tracked under `OD-08` prior to `CR-PROTO 1.0` freeze. |
| `AUD-11` | P3 | **PARTIALLY RESOLVED** | Wave 1 (`370781ac`, `a5ad8f9c`) added `#[non_exhaustive]` to `UnknownErrorCode`, `BomPolicy`, `FieldIssue`, `PayloadPresence`, `ParseValidationError`, `MatchLimits`, `MatchOptions`, `MatchStats`, `MatchResult`, `CycleSuggestion`, `CycleScore`, `Truncation`, `LocalMatchOptions`, `LocalMatchSuggestion`, `Kind`, `Condition`, `Capabilities`, `ParseRequest`, `ParserInfo`, and `ParseLimits`. Remaining open types intentionally left constructible in `0.1.0` (or deferred to `0.2.0` pre-publication): `Limits`, `ParseOptions`, `CanonOptions`, `MatchEdge`. |
| `AUD-12` | P3 | **PARTIALLY RESOLVED** | (1) `classrupted-conformance/src/manifest.rs`: **RESOLVED** — now rejects `'\\'` and `':'` and requires every path component to be `Component::Normal(_)` (verified by unit tests). (2) `MatchEdge::receiver_offering_listing_cid` bound: **OPEN (Owner Decision `OD-20`)** — documented as inherited TS parity quirk. |
| `AUD-13` | Info | **RESOLVED** | Fixed `Ed25519Signer::from_seed` and `scalar_is_reduced` doc comments; switched `ed25519::sign` to `try_sign`; removed unused `base64`/`repository` from `sdk/rust/Cargo.toml`; moved `classrupted-parser-api` to `[dev-dependencies]` in `conformance` and `bench`; resolved Clippy 1.100 `chunks_exact_to_as_chunks` in `conformance/src/util.rs:31`. Full workspace passes `cargo clippy --locked --all-targets --all-features -- -D warnings` with 0 warnings on `rustc 1.100.0`. |

