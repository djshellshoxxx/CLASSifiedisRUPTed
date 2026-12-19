# ClassRupted Rust SDK: benchmarks

Crate: `sdk/rust/crates/classrupted-bench` (`publish = false`, criterion 0.8.2, `harness = false`,
bench target `sdk`). Source: `benches/sdk.rs`; fixtures: `src/lib.rs`.

**All numbers on this page are INDICATIVE.** They come from a short smoke run on a shared 4 vCPU
VM (see [Machine](#machine)), not from a quiet benchmark host. Treat them as order-of-magnitude
only. Do not use them for regression gates or for marketing claims. Re-run on a quiet machine
before quoting anything (see [Reproducing](#reproducing)).

## What is measured

| Group / bench id | Input | Notes |
| --- | --- | --- |
| `sha256/1KiB`, `sha256/64KiB` | constant-byte buffer | `classrupted_crypto::sha256` (`sha2`) |
| `codec/parse_strict/envelope_typical` | golden envelope `rootSigned` (491 bytes) | `parse_strict_bytes` with `ParseOptions::from_limits(PROTOCOL_DEFAULT)` |
| `codec/canonicalize/envelope_typical` | same, pre-parsed `Value` | JCS (RFC 8785), `canonicalize_bytes` |
| `codec/parse_strict+canonicalize/envelope_typical` | same | both in one iteration |
| `codec/{parse_strict,canonicalize,parse_strict+canonicalize}/payload_256KiB` | synthetic JSON array, 256 KiB (`payload_json`) | default limits; throughput counted on input bytes (canonicalize: output bytes) |
| `base64url/{encode,decode}/{64B,1KiB}` | patterned bytes | canonical-only decode with explicit max length |
| `ed25519/verify_strict/golden_envelope` | signature, signing bytes and did:key of the golden envelope | `ed25519::verify_strict` (rules R1-R9 + dalek `verify_strict`) |
| `envelope/verify_end_to_end/{compat,portable}` | golden envelope `rootSigned` bytes | `verify_envelope_bytes`: parse, shape checks, canonical bytes, content id, did:key resolve, signature, both profiles |
| `envelope_sign/ed25519_portable` | small listing payload | `sign_envelope`, public test seed (not a secret) |
| `request_rfc9421/verify/golden_device_request` | `classrupDeviceRequest` from `rfc9421.json` | `verify_request` (digest, signature base, nonce store, resolver) |
| `request_rfc9421/sign/golden_device_request` | same unsigned request | `sign_request` |
| `matching/discover_cycles/lcg_1000n_5000e_lmax5_seed42` | 1000 nodes, 5000 edges, LCG seed 42, `lmax` 5 | the README / CR-PROTO-0004 known-answer benchmark; sample size 20 |
| `matching/discover_cycles/tiny_3_ring` | 3 nodes, 3 edges | fixed-overhead case |
| `matching/discover_cycles/dense_circulant_24n_192e_lmax5` | circulant graph, 24 nodes, 192 edges | dense graph that does yield suggestions at `lmax` 5; sample size 20 |
| `matching/local_match/128_rows` | 128 candidate rows (the cap) | `match_local_candidates_value` with `UnicodeNfc` (feature `nfc`), never cancelled |
| `parser_api/run_parser/synthetic_64KiB` | 64 KiB buffer | `Registry::parse` with `SyntheticParser`, `StoppedClock`, `sha256` passed as the digest callback (host hashing is part of the measured call) |

Known-answer guards (checked before timing, not just in tests):

- `discover_cycles` on the LCG graph must return `input_hash ==
  kH-jkwCOzBUflsaqyt14kQqXI1GjYo6iHx0X8N36vOY` and `Truncation::Expansions`.
  This value is the **inputHash** of the benchmark result (spec CR-PROTO-0004, vector
  `known-answer-benchmark-seed42`, `packages/mutiny/README.md`), not a cycleKey. The unit test
  `readme_benchmark_known_answer` also pins nodes 1000, edges 5000, expansions 100000,
  cyclesFound 119 and 20 suggestions.
- Golden envelope must verify under both profiles; golden request must verify; the 128-row local
  match must find 64 rows; the 256 KiB payload must round-trip.
- `cargo test -p classrupted-bench` runs these checks (6 tests) without timing anything.

## Reproducing

From `sdk/rust` (stable toolchain; MSRV is 1.88, verified on 1.97.0 and 1.100.0):

```sh
# quick smoke (what the 2026-12-17 VM qualification run below used)
CARGO_TARGET_DIR=/path/outside/repo cargo bench --locked -p classrupted-bench -- \
  --warm-up-time 1 --measurement-time 2 --sample-size 20

# default criterion settings (3 s warm-up, 5 s measurement; slower, tighter intervals)
cargo bench --locked -p classrupted-bench

# one group, e.g. matching
cargo bench --locked -p classrupted-bench -- matching

# just compile the benches
cargo bench --locked -p classrupted-bench --no-run
```

Criterion writes HTML and raw data to `$CARGO_TARGET_DIR/criterion/` (never inside the repo
when `CARGO_TARGET_DIR` points elsewhere). `[lib] bench = false` in the crate manifest keeps the
libtest harness from rejecting criterion flags. `classrupted-parser-api` and `criterion` are
declared under `[dev-dependencies]` so Cargo 1.100+ emits zero unused-dependency warnings for
`classrupted-bench`.

For credible numbers: quiet machine, performance governor, no other builds, pin cores
(`taskset -c 2,3 ...`), run at least twice and compare, use the default measurement time.

## Machine

**2026-12-17 qualification run (VM-measured, indicative):**

- Host: 4 vCPU `Intel(R) Xeon(R) CPU @ 2.30GHz` (KVM hypervisor, `x86_64`, `avx2`, **no `sha_ni`**),
  15 GiB RAM (8 GiB swap), Linux `6.18.65` (`#1-DevBox SMP PREEMPT_DYNAMIC`).
- Contention: shared multi-worker VM (concurrent parallel Rust/test workloads active on the same
  4-vCPU host during the run; not an isolated benchmark machine).
- Toolchain: `rustc 1.100.0 (0ef1bc386 2026-11-09)`, LLVM `23.1.5`, `cargo 1.100.0`, default
  `bench` profile (inherits `release`).
- Criterion `0.8.2`, flags `--warm-up-time 1 --measurement-time 2 --sample-size 20` (note:
  `tiny_3_ring` and `local_match/128_rows` override `sample_size(100)` inside `benches/sdk.rs`).

**2026-12-16 prior smoke run (historical reference):**

- 4 vCPU Intel Xeon @ 2.30 GHz (VM), 16 GB RAM, Linux 6.18, low load (~0.2), `rustc 1.97.0`
  stable, Criterion `0.8.2`, `--warm-up-time 1 --measurement-time 2`, sample size 100 (20 for the
  two heavy `discover_cycles` cases).

## Results (VM-measured indicative point estimates)

All figures below are **VM-measured indicative numbers** from the 2026-12-17 `rustc 1.100.0`
qualification run (`[low, point, high]` 95% Criterion interval), shown alongside the earlier
quiet-load 2026-12-16 `rustc 1.97.0` smoke run for reference.

| Bench | 2026-12-17 (`rustc 1.100.0`, shared VM) | 95% CI (`[low, high]`) | Throughput (2026-12-17) | Prior quiet ref (`rustc 1.97.0`, 2026-12-16) |
| --- | --- | --- | --- | --- |
| `sha256/1KiB` | 10.74 µs | `[9.27, 12.20] µs` | 90.9 MiB/s | 658 ns (1.45 GiB/s) |
| `sha256/64KiB` | 570.3 µs | `[478.3, 668.4] µs` | 109.6 MiB/s | 36.0 µs (1.70 GiB/s) |
| `codec/parse_strict/envelope_typical` | 5.25 µs | `[5.23, 5.28] µs` | 89.2 MiB/s | 2.43 µs (193 MiB/s) |
| `codec/canonicalize/envelope_typical` | 4.22 µs | `[4.08, 4.41] µs` | 110.9 MiB/s | 1.57 µs (297 MiB/s) |
| `codec/parse_strict+canonicalize/envelope_typical` | 9.60 µs | `[9.48, 9.76] µs` | 48.8 MiB/s | 4.21 µs (111 MiB/s) |
| `codec/parse_strict/payload_256KiB` | 3.95 ms | `[3.53, 4.56] ms` | 63.2 MiB/s | 1.61 ms (156 MiB/s) |
| `codec/canonicalize/payload_256KiB` | 4.51 ms | `[4.28, 4.71] ms` | 54.6 MiB/s | 1.27 ms (194 MiB/s) |
| `codec/parse_strict+canonicalize/payload_256KiB` | 6.74 ms | `[6.59, 6.99] ms` | 37.1 MiB/s | 2.88 ms (87 MiB/s) |
| `base64url/encode/64B` | 367.4 ns | `[345.6, 384.5] ns` | 166.1 MiB/s | 114 ns (533 MiB/s) |
| `base64url/decode/64B` | 503.6 ns | `[451.4, 570.5] ns` | 121.2 MiB/s | 163 ns (374 MiB/s) |
| `base64url/encode/1KiB` | 5.13 µs | `[4.88, 5.56] µs` | 190.2 MiB/s | 1.50 µs (650 MiB/s) |
| `base64url/decode/1KiB` | 6.38 µs | `[6.15, 6.73] µs` | 153.0 MiB/s | 2.65 µs (369 MiB/s) |
| `ed25519/verify_strict/golden_envelope` | 139.6 µs | `[137.8, 141.5] µs` | | 78.4 µs |
| `envelope/verify_end_to_end/compat` | 165.4 µs | `[163.6, 167.4] µs` | 2.83 MiB/s | 94.9 µs (4.9 MiB/s) |
| `envelope/verify_end_to_end/portable` | 164.3 µs | `[163.3, 165.7] µs` | 2.85 MiB/s | 95.3 µs (4.9 MiB/s) |
| `envelope_sign/ed25519_portable` | 76.1 µs | `[75.6, 76.9] µs` | | 41.1 µs |
| `request_rfc9421/verify/golden_device_request` | 140.1 µs | `[137.7, 144.0] µs` | | 93.3 µs |
| `request_rfc9421/sign/golden_device_request` | 62.7 µs | `[61.9, 63.7] µs` | | 51.9 µs |
| `matching/discover_cycles/lcg_1000n_5000e_lmax5_seed42` | 40.88 ms | `[39.77, 42.84] ms` | | 15.1 ms |
| `matching/discover_cycles/tiny_3_ring` | 30.94 µs | `[30.78, 31.13] µs` | | 11.4 µs |
| `matching/discover_cycles/dense_circulant_24n_192e_lmax5` | 11.08 ms | `[11.04, 11.13] ms` | | 3.93 ms |
| `matching/local_match/128_rows` | 461.7 µs | `[460.1, 463.5] µs` | | 235 µs |
| `parser_api/run_parser/synthetic_64KiB` | 530.8 µs | `[471.9, 592.2] µs` | 117.7 MiB/s | 57.4 µs (1.06 GiB/s) |

Reading the table:

- **Envelope verification is dominated by strict Ed25519 verification** (~139.6 µs out of ~164–165 µs
  on the 2026-12-17 VM run; ~78.4 µs out of ~95 µs on the quieter 2026-12-16 run). Parse +
  canonicalize of a typical 491-byte envelope is ~9.6 µs (4.2 µs quiet), and `Compat` vs
  `Portable` profiles have virtually identical verification latency (~165.4 vs ~164.3 µs).
- **Ed25519 signing is ~2x faster than verification**: ~76.1 µs for `sign_envelope` and ~62.7 µs
  for `sign_request` (~140.1 µs for `verify_request`).
- **SHA-256 and `parser_api` variance between hosts**: this KVM VM exposes `avx2` without
  hardware `sha_ni`, so `sha2` executes its software path (~110 MiB/s on 64 KiB, directly
  bounding `parser_api/run_parser/synthetic_64KiB` at ~531 µs / 118 MiB/s because host SHA-256
  is part of the measured call). In addition, concurrent multi-worker VM load accounts for the
  uniform ~1.8x–2.7x wall-clock shift and 5–25% Criterion outlier rates across CPU-bound benches
  compared with the quieter 2026-12-16 run.
- `discover_cycles` on the README graph hits the 100,000-expansion budget by design
  (`Truncation::Expansions`, `inputHash = kH-jkwCOzBUflsaqyt14kQqXI1GjYo6iHx0X8N36vOY`), so its
  time (~40.9 ms shared VM / ~15.1 ms quiet VM) measures one full expansion budget rather than
  exhausting the graph.
- All 6 known-answer unit guards (`cargo test --locked -p classrupted-bench --all-features`) pass
  on `rustc 1.100.0`.

## TypeScript comparison (one data point, not a benchmark)

The same input (the README graph, `lmax` 5, seed 42, same `inputHash`) was timed on the TS
engine in the same VM, Node v22.23.5:

| Run | Statistic | Time |
| --- | --- | --- |
| `node packages/mutiny/benchmark.ts` (its own harness, 100 runs) | enumeration p95 | 26.7 ms |
| same | total p95 | 56.1 ms |
| scratch script, 20 warm-up + 200 timed runs of `discoverCycles` | min / median / mean / p95 | 30.4 / 36.1 / 38.1 / 52.9 ms |
| Rust `discover_cycles` (criterion, above) | mean | 15.1 ms |

Rough ratio: Rust is about 2.4x faster than the TS median on this input (15.1 vs 36.1 ms).
Caveats: different warm-up and statistics, JIT variance, Node timers vs criterion, shared VM.
Both produce the identical `inputHash`, which is the only strict equivalence claim here.
The scratch script is not part of the repo; reproduce with `node packages/mutiny/benchmark.ts`
(its p95 figures are the comparable published numbers).

## Caveats

- Indicative only: shared VM, 2 s measurement windows, point estimates quoted without intervals.
- Fixtures are synthetic or copied from public test vectors. The Ed25519 seeds used for signing
  are the public RFC 8032 style test seeds already in `protocol/test-vectors`.
- `request_rfc9421/verify` uses a bench-only nonce store (`FreshNonces`) that accepts every
  nonce and records nothing, so it measures verification only, not replay-store cost. A real
  host store (Redis, SQLite) will dominate that number.
- `envelope/verify_end_to_end` includes did:key decoding but no network or key lookup; real
  deployments add key resolution latency.
- The matching benches use a fixed clock (`FixedClock(0.0)`), so the time budget never trips;
  only the expansion budget (100000) bounds work.
- Hot-cache, single-thread, steady-state numbers; no cold-start, no allocator comparison, no
  memory measurement (peak RSS was not measured; use `/usr/bin/time -v` on the bench binary if
  needed).
- No cross-library comparison (ed25519-dalek alone, `serde_json`, etc.) was done.
- `no_std`/embedded or WASM targets were not benchmarked.
- Criterion output directories (`target/criterion`) are build artifacts, not committed.
