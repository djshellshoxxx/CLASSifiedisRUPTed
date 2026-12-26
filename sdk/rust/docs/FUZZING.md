# ClassRupted Rust SDK: fuzzing

Crate: `sdk/rust/fuzz` (`classrupted-fuzz`, standalone cargo-fuzz crate, `publish = false`, **not** a
member of the `sdk/rust` workspace: it carries an empty `[workspace]` table and its own
`Cargo.lock`). Targets use `libfuzzer-sys =0.4.13` and `arbitrary =1.5.0`.

Nine targets exercise the SDK's parsers and verifiers with hostile input and assert protocol
invariants, not just "does not panic". Everything is synthetic; the only keys are the public test
seeds that already appear in `protocol/test-vectors/**`.

## Prerequisites

```sh
rustup toolchain install nightly --profile minimal
cargo +nightly install --locked cargo-fuzz       # tested with cargo-fuzz 0.13.2, nightly 2026-12-15
```

Keep the target directory out of the repo: `export CARGO_TARGET_DIR=$HOME/cr-target-fuzz`
(`cargo-fuzz` honours it; binaries land in
`$CARGO_TARGET_DIR/x86_64-unknown-linux-gnu/release/`).

## Running

All commands run in `sdk/rust/fuzz`:

```sh
cargo +nightly fuzz list                            # the nine targets
cargo +nightly fuzz build                           # build all (ASAN, release, debug=1)
cargo +nightly fuzz run codec_parse -- -max_total_time=120 -rss_limit_mb=2048 -max_len=8192
cargo +nightly fuzz run local_match -- -max_total_time=120 -max_len=4000
cargo +nightly fuzz cmin codec_parse -- -max_len=8192   # shrink the corpus to a covering subset
cargo +nightly fuzz tmin codec_parse artifacts/codec_parse/crash-<hash>   # minimise a crash
cargo +nightly fuzz fmt codec_parse artifacts/codec_parse/crash-<hash>    # print the crash input bytes
```

Notes:

- `-max_len=8192` matches the seed cap (`local_match`: 4000). Without it libFuzzer uses
  `max(4096, longest corpus input)`, which is also fine.
- Use `-j 2` (or `CARGO_BUILD_JOBS=2`) on shared machines. `-rss_limit_mb=2048` mirrors CI.
- libFuzzer writes crash inputs to `fuzz/artifacts/<target>/` (git-ignored). Minimise the crash,
  fix the bug, then copy the minimised input to `fuzz/regressions/<target>/<descriptive-name>`
  (see [Regressions](#regressions)).
- A crash is any `assert!`/`panic!` in `fuzz/src/*` (an invariant violation) or in the SDK
  (the workspace lints deny `unwrap`, `expect`, `panic` and indexing in non-test SDK code, so SDK
  panics are bugs by definition).

### Stable replay (no nightly, no libFuzzer)

`tests/replay.rs` re-runs every file in `corpus/<target>/` and `regressions/<target>/` through
the target's invariant function, plus smoke inputs, the two pinned corpus regression tests, and
four explicit security invariant regression tests (Ed25519 `S+L` malleability / small-order /
mixed-order torsion; codec lone surrogates / BOM / depth / duplicate keys / KD-04 raw byte cap;
RFC 9421 cross-URI binding / duplicate header / fail-closed nonce store / replay; envelope depth /
BOM / top-level `__proto__`):

```sh
cd sdk/rust/fuzz
cargo test --locked --no-default-features --release     # ~1.5–4 s over 5,638 inputs (9 tests)
cargo test --locked --no-default-features               # debug profile: slower, same coverage
```

`--no-default-features` drops the `libfuzzer` feature, so no libFuzzer runtime is linked and a
stable toolchain suffices (default features also build on stable; the bins have
`required-features = ["libfuzzer"]`).

### Regenerating seeds

```sh
python3 tools/gen-seeds.py                     # additive; file name = SHA-1 of content
python3 tools/gen-seeds.py --only codec_parse  # one target
python3 tools/gen-seeds.py --clean             # wipe seed files it owns first
```

The generator reads `protocol/test-vectors/**` (envelopes, RFC 9421, did:key, matching,
canonical JSON, base64url) and builds inputs in each target's layout.

## Targets and invariants

Every target is a `pub fn <name>(&[u8])` in `fuzz/src/*.rs`; `fuzz_targets/<name>.rs` is a
three-line shim, so the same code runs under libFuzzer and under `cargo test`. Structured inputs
are decoded by `Reader` (`src/reader.rs`, over `arbitrary::Unstructured`): `u8` is one byte,
`u16` and `i64` are little-endian, `bytes()` is a u16-LE length (clamped to what remains) plus
payload, `rest()` is the remainder; an exhausted reader yields zeros. The layout is part of
the corpus contract: changing it invalidates seeds (regenerate with `tools/gen-seeds.py`).

| Target | SDK surface | Input layout |
| --- | --- | --- |
| `codec_parse` | `classrupted-codec`: `parse_strict[_bytes]`, `canonicalize` | `[flags][depth_sel][JSON bytes]` |
| `base64url_roundtrip` | `base64url`, `base64` | raw bytes, used both as data to encode and (UTF-8 or lossy) as text to decode |
| `did_key` | `classrupted-crypto`: `public_key_from_did`, `did_from_public_key` | raw bytes, used as DID text and (first 32 bytes) as a key |
| `ed25519_verify` | `ed25519::verify_strict`, `Ed25519Verifier`, signing | `[mode]` + `pk sig msg` (even) or length-prefixed fields (odd) |
| `envelope_verify` | `classrupted-core`: `verify_envelope[_bytes/_text]`, `sign_envelope` | `[mode][clock_offset]...`, `mode % 3` = raw, fixup, sign |
| `request_verify` | `core::request`: `verify_request`, `sign_request`, `NonceStore`, `KeyResolver` | `[mode]...`, `mode % 2` = arbitrary headers, mutated valid request |
| `cycle_discover` | `classrupted-matching`: `discover_cycles`, `cycle_key` | 8-byte header, then 7-byte edges (at most 48) |
| `local_match` | `matching::local`: `match_local_candidates[_value]` | one JSON document `{criteria, candidates, options}` |
| `parser_registry` | `classrupted-parser-api`: `registry`, `run_parser`, `SyntheticParser` | limits, clock, parser selector, config bytes, input bytes |

Invariants asserted (each violation is a crash):

- **`codec_parse`**: never panics under any bytes and option set (BOM strip, `reject_floats`,
  depth, canonical size cap, raw size cap); the `&str` and `&[u8]` entry points agree when the raw
  input fits within `max_raw_bytes` (KD-04: byte entry points measure bytes while text entry points
  measure UTF-16 code units, so multi-byte inputs whose byte length exceeds `max_raw_bytes` must
  return `RawInputTooLarge` from `parse_strict_bytes`); parse `Ok` implies `canonicalize` `Ok`
  under the same limits; canonical text re-parses and canonicalizing it again is byte-identical
  (idempotent); canonical output respects the cap and orders object members by UTF-16 code units
  (RFC 8785); every number round-trips through its ECMAScript text; `reject_floats` leaves only
  integers.
- **`base64url_roundtrip`**: `decode(encode(x)) == x`; output length equals `encoded_len` and
  uses the URL-safe alphabet without padding; the byte bound is enforced; for arbitrary text,
  `decode(s) == Ok(x)` implies `encode(x) == s` (only the canonical spelling is accepted) and agrees
  with an independent reference decoder in this crate on accept/reject and value; padded standard
  base64 is canonical-only too.
- **`did_key`**: `public_key_from_did(s) == Ok(pk)` implies `did_from_public_key(pk) == s` (one
  text per key); every 32-byte key encodes to a `did:key:z6Mk...` that decodes back; never panics.
- **`ed25519_verify`**: never panics, deterministic; accepted implies 32-byte key, 64-byte
  signature, `sig[63] <= 0x10` (S below the group order bound), the typed `Verifier` agrees, and the
  signature fails for a different message, a flipped `R` byte, a flipped `S` byte, and the
  canonical malleability vector `S' = S + L` (no malleability, R3/R9); a seed taken from the input
  always signs a message that verifies and rejects `S + L`.
- **`envelope_verify`** (both `Profile::Compat` and `Profile::Portable`): never panics; the
  verdict does not depend on the injected clock (CRP-ENV-005; only the error step may);
  `Portable` accept implies `Compat` accept with identical `cid`, author, signer key and
  `createdAt`; accept implies the canonical re-serialization verifies identically and is
  canonical-stable; text, bytes and typed entry points agree; mode 1 repairs `sig` and `cid` so the
  fuzzer reaches the late steps (VS11/VS12, run with an accept-all verifier and the real one);
  mode 2 signs with a public test seed (sign `Ok` implies verify `Ok` in both profiles) and no
  accepted single-byte mutation changes the envelope's meaning (no forgery).
- **`request_verify`** (RFC 9421, `classrup-device` and `classrup-relay` profiles): never panics;
  fail-closed nonce store (a failing store never yields acceptance); a nonce is recorded exactly
  once per accepted request and never on a rejection that is not a replay ("forged requests cannot
  burn nonces"); accept implies a replay is refused; mutated-valid mode: the unmutated request must
  verify, and any accepted mutation leaves the signed components (upper-cased method, target URI,
  body bytes) unchanged.
- **`cycle_discover`**: on `Ok`: deterministic; independent of input edge order; every suggestion
  is an elementary directed cycle of input edges, length `2..=lmax`, one currency, distinct givers
  and items; `cycleKey` is rotation-invariant and the ring starts at the smallest giver in UTF-16
  order; suggestions are pairwise disjoint, unique, in ranking order, at most `max_suggestions`;
  `expansions <= budget`; `suggestions <= cyclesFound`; a `local_principal` gives in every
  suggestion. Party names include astral and high-BMP characters so UTF-16 order differs from code
  point order; out-of-range option values are generated on purpose to cover the error paths.
- **`local_match`**: never panics; deterministic; `Ok` has at most 128 rows, strictly ascending by
  `(owner_id, listing_id)`, each a retained input row (same owner, listing, revision, cid), never
  the caller's own or a blocked owner's; more than 128 rows is `PayloadTooLarge`; an `Ok` result
  does not depend on candidate order; a raised cancellation never yields `Ok`; the typed options
  API agrees with the untrusted-value API.
- **`parser_registry`** (hostile limits, four test parsers: charger, liar, sleeper, bad-id): never
  panics; deterministic; unknown id gives `UnknownParser` and a registered id never does; `Ok`
  implies output within `max_output_bytes`, valid kind label, UTF-8, input within `max_input_bytes`
  and provenance that names the requested parser and carries the SHA-256 and length of the exact
  input; the synthetic parser never succeeds with a zero time budget or with more bytes than the
  step budget allows; an input over `max_input_bytes` never succeeds; of two parsers sharing an
  id, the first registered one runs.

## Corpus policy

- Location: `fuzz/corpus/<target>/`, committed. Total size must stay **under 2 MB** (currently
  about 1.7 MB, see [Results](#results)); each input at most 8 KiB (`local_match`: 4000 bytes).
- Seeds come from the repo's own vectors via `tools/gen-seeds.py`: `crypto/codec-differential.json`,
  `federation/rfc8785.json`, `crypto/did-key.json`, `crypto/ed25519-strict.json`,
  `federation/envelope-golden.json` and `envelope-differential.json`, `federation/rfc9421.json` and
  `rfc9421-differential.json` (negative cases included), `blindmatch/local-matcher.json`. The
  `cycle_discover` seeds (rings, shared items, mixed currencies, the mutiny LCG over 11 parties in
  small form) and `parser_registry` seeds (limit and parser-selector probes) are hand-built in the
  generator. libFuzzer discoveries are merged in after `cmin`.
- Before committing: `cargo +nightly fuzz cmin <target> -- -max_len=8192` (keeps only inputs that
  add coverage), then check `du -sb fuzz/corpus` is under 2,000,000 bytes. Remove anything over the
  per-input cap and re-run `cmin` if you do.
- No secrets, no real personal data. Signing seeds are the public ones from the vectors
  (`[7;32]`, `[9;32]`, `[11;32]` and the golden `16*k+i` byte patterns inside the harness).
- File names are SHA-1 of the content (libFuzzer and the generator agree), so merges never
  conflict.

## Regressions

`fuzz/regressions/<target>/` holds minimised inputs of past crashes. They are replayed by
`cargo test` (`corpus_and_regressions_replay`), so a fixed bug stays fixed even if `cmin` later
drops a corpus entry. Current entries:

| File | What it pins |
| --- | --- |
| `regressions/codec_parse/huge-integer-canonical-has-fraction` | `reject_floats` accepts a 22-digit integer literal, whose canonical text is `1.2345678901234568e+21`; see finding F1 |
| `regressions/request_verify/oversized-nonce-signs-but-does-not-verify` | a 4000-byte nonce makes `sign_request` emit a `Signature-Input` over 4096 UTF-16 units that `verify_request` rejects; see finding F2 |
| `regressions/parser_registry/sleeper-depth-zero-wins-over-time-budget` | `run_parser` checks the depth of the returned document, then its node count, before the final time check; the `parser_registry` oracle for the never-charging `sleeper` expects `DepthExceeded` for `max_depth` 0 (and `max_nodes` 100) although the time budget is also 0; Phase 5 finding R2-match-F1 |
| `regressions/parser_registry/sleeper-node-limit-zero-wins-over-time-budget` | same oracle, `max_depth` 32 and `max_nodes` 0: expects `NodeLimitExceeded` before `TimeBudgetExceeded` |
| `regressions/parser_registry/sleeper-depth-and-nodes-zero-depth-reported-first` | same oracle, both bounds 0: expects `DepthExceeded` (depth is checked before the node count) |

The three `sleeper-*` inputs are also built by `tests/replay.rs` (`sleeper_oracle_depth_and_node_branches_are_replayed`), which checks against the real executor that each lands in the branch it is named for. The oracle was already correct at the head the reviewer started from (commit `bbcd0a3` fixed it after `a9e0f20` had been red in the CI step "Fuzz corpus replay"); what was missing was an input per branch, so the corpus hitting them was luck.

## Results

Run on 2026-12-16 (4 vCPU Xeon 2.3 GHz shared VM, nightly 1.102.0 2026-12-15, cargo-fuzz 0.13.2,
ASAN, `-max_len=8192` for every target, `-rss_limit_mb=2048`), sequentially, one process per
target, starting from the committed seed corpus plus 10 s smoke-pass discoveries. Peak RSS stayed
under about 540 MB. "Cov" is libFuzzer's final `cov:` (edges), "ft" its feature count.

| Target | Duration | Runs | Execs/s | Cov | Ft | Crashes (final) |
| --- | --- | --- | --- | --- | --- | --- |
| `codec_parse` | 120 s | 3,989,057 | 32,967 | 1327 | 6955 | 0 |
| `base64url_roundtrip` | 120 s | 4,634,184 | 38,299 | 255 | 863 | 0 |
| `did_key` | 120 s | 3,660,132 | 30,249 | 251 | 798 | 0 |
| `ed25519_verify` | 120 s | 179,304 | 1,481 | 1265 | 2765 | 0 |
| `envelope_verify` | 120 s | 42,578 | 351 | 3520 | 12175 | 0 |
| `request_verify` | 120 s (rerun after F2 fix) | 117,528 | 971 | 2372 | 6122 | 0 |
| `cycle_discover` | 120 s | 112,464 | 929 | 1593 | 6717 | 0 |
| `local_match` | 120 s | 1,179,332 | 9,746 | 2214 | 8082 | 0 |
| `parser_registry` | 120 s | 9,744,849 | 80,535 | 396 | 598 | 0 |

Second pass (same day, same machine, same flags) of the four targets with the deepest per-input work,
240 s each, starting from the corpus the 120 s runs had grown:

| Target | Duration | Runs | Execs/s | Cov | Ft | New units | Crashes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `envelope_verify` | 240 s | 71,344 | 296 | 3587 | 12794 | 734 | 0 |
| `request_verify` | 240 s | 207,420 | 860 | 2401 | 6418 | 613 | 0 |
| `cycle_discover` | 240 s | 162,916 | 676 | 1619 | 6931 | 160 | 0 |
| `local_match` | 240 s | 3,626,683 | 15,048 | 2227 | 7830 | 4,677 | 0 |

Total fuzzing time recorded: 9 x 120 s + 4 x 240 s (plus short smoke passes and one 120 s rerun of
`request_verify`). Peak RSS was 481 to 578 MB in the second pass.

"Crashes (final)" counts crashes in the last run recorded here. Crashes found earlier in this
work and fixed in the harness are listed under [Findings](#findings): `codec_parse` (F1, during
the 10 s smoke pass) and `request_verify` (F2, during the first 120 s run); `parser_registry` also
tripped a wrong assertion of the harness's own (sleeper time budget with `max_output_bytes < 2`)
in the smoke pass, fixed in `src/parser.rs`.

Corpus after the final `cmin`: 5,633 corpus files + 2 regression files = **5,635 replayed inputs**,
1,716,783 bytes in `fuzz/corpus/` (limit 2,000,000), largest file 8,089 bytes. Per target
(corpus files / bytes): `base64url_roundtrip` 174 / 4,576; `codec_parse` 1,483 / 287,441;
`cycle_discover` 515 / 104,680; `did_key` 219 / 10,197; `ed25519_verify` 187 / 59,251;
`envelope_verify` 943 / 217,263; `local_match` 1,404 / 793,523 (all at most 4,000 bytes);
`parser_registry` 90 / 10,416; `request_verify` 618 / 229,436.

### Stable replay verification (2026-12-17, `rustc 1.100.0`)

Re-verified on 2026-12-17 (`rustc 1.100.0 (0ef1bc386 2026-11-09)`, `cargo test --locked --no-default-features --release -- --nocapture`) after strengthening the fuzz harnesses (`S + L` malleability check in `src/crypto.rs`, KD-04 raw byte cap check in `src/codec.rs`) and adding four targeted security regression tests to `tests/replay.rs`:

- **Total inputs replayed:** 5,635 (5,633 corpus + 2 regression), **0 crashes**.
- **Test results:** 8 passed, 0 failed, 0 ignored (`4.03 s` release on shared 4-vCPU VM):
  1. `corpus_and_regressions_replay` (5,635 inputs)
  2. `smoke_inputs`
  3. `reject_floats_canonical_text_quirk_is_pinned`
  4. `oversized_signature_input_signs_but_does_not_verify`
  5. `ed25519_malleability_small_order_and_torsion_rejected` (all 8 small-order points, non-canonical `y = p`, mixed-order torsion `A`, `S + L` malleability, `S = L`)
  6. `codec_surrogates_bom_depth_dup_keys_and_kd04_raw_limit` (lone high/low/reversed surrogates, valid surrogate pair, UTF-8 BOM rejection/strip, depth 32 / `ABSOLUTE_MAX_DEPTH = 256` / 10,000 iterative stack-safety, duplicate keys including escaped forms, KD-04 byte vs UTF-16 raw limit)
  7. `request_verify_replay_uri_binding_and_fail_closed_store` (cross-URI replay rejected without burning nonce, duplicate `Signature-Input` rejected, failing nonce store returns `DependencyUnavailable`, replay rejected with `RequestReason::Replay`)
  8. `envelope_depth_bom_and_proto_security_invariants` (BOM accepted in `Compat` / rejected in `Portable`, nesting depth 33 rejected, top-level `__proto__` ordinary-member behavior pinned per `OD-34` / `IR-014`)

**Phase 6 follow-up tree (measured in the documentation pass, `x86_64`, `rustc 1.97.0`, `cargo test --locked --offline --no-default-features --release -- --nocapture`):** 9 passed, 0 failed, 0 ignored in 1.61 s; `corpus_and_regressions_replay` printed `replayed 5638 inputs` (5,633 corpus files + 5 regression files: the two above plus the three `sleeper-*` inputs). The ninth test is `sleeper_oracle_depth_and_node_branches_are_replayed`. The 8-test, 5,635-input figures above are the earlier tree.

Unit of work caveat: `envelope_verify`, `request_verify`, `cycle_discover` and `ed25519_verify` do
heavy work per input (Ed25519 verification, both profiles, graph search), so low exec/s is
expected; their coverage was still growing at the end of 120 s. Treat the table as "no crash
found in this budget", not as evidence of absence.

## Findings

No SDK defect was found during fuzzing. Three crashes during development turned into observations or harness
fixes (see `sdk/rust/docs/AUDIT_REPORT.md` for the independent Phase 5 security, constant-time, and zeroize audit):

- **F1 (info/low, inherited)**: with `reject_floats` the parser accepts an integer literal larger than
  `2^53` (for example `1234567890123456789012`), but its JCS output is `1.2345678901234568e+21`,
  which contains `.` and is then rejected by the same `reject_floats` parser. Cause: the check at
  `packages/security/src/cryptography/primitives.ts` L369
  (`rejectFloats && (hasFraction || !Number.isInteger(num))`) looks at literal spelling. The
  Rust code is faithful to TypeScript (oracle rule). Harness consequence: the canonical text is
  re-parsed with `reject_floats: false`, and integrality is still checked on the value. Pinned by the
  regression file and the test `reject_floats_canonical_text_quirk_is_pinned`.
- **F2 (low, inherited asymmetry)**: `sign_request` does not bound the `Signature-Input` it emits,
  while `verify_request` rejects values over 4096 UTF-16 units (TS: `http-sig.ts` L303 and L398,
  checked on parse only). A caller-chosen nonce of about 4 KB therefore produces a request that
  its own verifier refuses. Harness consequence: nonces are capped at 40 characters. Pinned by test
  `oversized_signature_input_signs_but_does_not_verify`. Suggested follow-up (owner decision, not
  made here): reject over-long nonces or inputs at signing time (also tracked in `AUDIT_REPORT.md` `AUD-09`).
- **Harness only**: the `parser_registry` sleeper time-budget assertion was wrong for
  `max_output_bytes < 2` (the output-size error comes first); fixed in the harness.

## What is not fuzzed

- No target for `cargo test`-level logic that needs I/O (network, storage, clock): the SDK has none.
- `classrupted-conformance` and `classrupted-sdk` facade code: they only compose the targets above.
- `discover_cycles` time budgets are exercised only through injected fake clocks (fixed, ticking
  0.5 and 250 ms per call, NaN); a real monotonic clock is never used.
- `no_std` builds (alloc-only) are compiled by CI, not fuzzed separately; the fuzz crate uses
  `std`.
- Differential fuzzing against the TypeScript implementation is out of scope here; the
  conformance suite and vectors cover TS equivalence. A cross-language differential target
  (Rust vs Node on the same bytes) would be the natural next step.

## CI

`.github/workflows/rust-sdk.yml` (job `fuzz-smoke`, schedule and manual dispatch only) installs
nightly and cargo-fuzz and runs each target in `sdk/rust/fuzz` for 60 s with
`-rss_limit_mb=2048`. It does not run the stable replay; suggested addition for a regular PR job:

```sh
cargo test --manifest-path sdk/rust/fuzz/Cargo.toml --locked --no-default-features --release
```

Licences & advisories: `libfuzzer-sys` is `(MIT OR Apache-2.0) AND NCSA` (the LLVM libFuzzer
runtime; NCSA is a permissive OSI licence) and `arbitrary` is `MIT OR Apache-2.0`. The fuzz crate
is outside the workspace and is not shipped. Re-verified on 2026-12-17 with `cargo-deny 0.22.3`
and `cargo-audit 0.23.0`: `cargo audit` in `sdk/rust/fuzz` scans 40 crates with 0 vulnerabilities;
`cargo deny --manifest-path sdk/rust/fuzz/Cargo.toml --config sdk/rust/deny.toml check` passes
`advisories`, `bans`, and `sources`, failing `licenses` on `libfuzzer-sys 0.4.13` (`NCSA`) only.
The workspace run (`cargo deny check` in `sdk/rust`) does not see the fuzz graph and passes all
four checks. If the fuzz graph is ever added to CI, allow NCSA via an `exceptions` entry for
`libfuzzer-sys` instead of a global allow.
