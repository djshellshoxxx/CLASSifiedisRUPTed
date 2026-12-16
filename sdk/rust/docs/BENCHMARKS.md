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

From `sdk/rust` (stable toolchain; CI pins `RUST_TOOLCHAIN: 1.97.0`, MSRV is 1.88):

```sh
# quick smoke (what the numbers below used)
CARGO_TARGET_DIR=/path/outside/repo cargo bench -p classrupted-bench -j 2 -- \
  --warm-up-time 1 --measurement-time 2

# default criterion settings (3 s warm-up, 5 s measurement; slower, tighter intervals)
cargo bench -p classrupted-bench

# one group, e.g. matching
cargo bench -p classrupted-bench -- matching

# just compile the benches
cargo bench -p classrupted-bench --no-run
```

Criterion writes HTML and raw data to `$CARGO_TARGET_DIR/criterion/` (never inside the repo
when `CARGO_TARGET_DIR` points elsewhere). `[lib] bench = false` in the crate manifest keeps the
libtest harness from rejecting criterion flags.

For credible numbers: quiet machine, performance governor, no other builds, pin cores
(`taskset -c 2,3 ...`), run at least twice and compare, use the default measurement time.

## Machine

- 4 vCPU Intel Xeon @ 2.30 GHz (VM), 16 GB RAM, Linux 6.18, shared with another build/fuzz agent
  (load was low, about 0.2, during the recorded runs, but the host is not isolated).
- rustc 1.97.0 stable, cargo's default `bench` profile (inherits `release`; the workspace sets no custom profile).
- Date: 2026-12-16. Criterion 0.8.2, `--warm-up-time 1 --measurement-time 2`, sample size 100
  (20 for the two heavy `discover_cycles` cases).

## Results (point estimates, smoke run, run 2 of 2)

| Bench | Time | Throughput |
| --- | --- | --- |
| `sha256/1KiB` | 658 ns | 1.45 GiB/s |
| `sha256/64KiB` | 36.0 us | 1.70 GiB/s |
| `codec/parse_strict/envelope_typical` | 2.43 us | 193 MiB/s |
| `codec/canonicalize/envelope_typical` | 1.57 us | 297 MiB/s |
| `codec/parse_strict+canonicalize/envelope_typical` | 4.21 us | 111 MiB/s |
| `codec/parse_strict/payload_256KiB` | 1.61 ms | 156 MiB/s |
| `codec/canonicalize/payload_256KiB` | 1.27 ms | 194 MiB/s |
| `codec/parse_strict+canonicalize/payload_256KiB` | 2.88 ms | 87 MiB/s |
| `base64url/encode/64B` | 114 ns | 533 MiB/s |
| `base64url/decode/64B` | 163 ns | 374 MiB/s |
| `base64url/encode/1KiB` | 1.50 us | 650 MiB/s |
| `base64url/decode/1KiB` | 2.65 us | 369 MiB/s |
| `ed25519/verify_strict/golden_envelope` | 78.4 us | |
| `envelope/verify_end_to_end/compat` | 94.9 us | 4.9 MiB/s |
| `envelope/verify_end_to_end/portable` | 95.3 us | 4.9 MiB/s |
| `envelope_sign/ed25519_portable` | 41.1 us | |
| `request_rfc9421/verify/golden_device_request` | 93.3 us | |
| `request_rfc9421/sign/golden_device_request` | 51.9 us | |
| `matching/discover_cycles/lcg_1000n_5000e_lmax5_seed42` | 15.1 ms | |
| `matching/discover_cycles/tiny_3_ring` | 11.4 us | |
| `matching/discover_cycles/dense_circulant_24n_192e_lmax5` | 3.93 ms | |
| `matching/local_match/128_rows` | 235 us | |
| `parser_api/run_parser/synthetic_64KiB` | 57.4 us | 1.06 GiB/s |

Run-to-run spread seen between the two smoke runs: most benches within 2-6 percent; outliers
were `envelope/verify_end_to_end/portable` (128 us in run 1, 95 us in run 2), `local_match`
(206 us in run 1, 235 us in run 2) and `discover_cycles` (15.9 ms in run 1, 15.1 ms in run 2).
Criterion's own confidence intervals in the logs are wider than usual because of the 2 s
measurement window.

Reading the table:

- Envelope verify is dominated by the Ed25519 verification (78 of about 95 us); parse plus
  canonicalize is about 4 us, sha256 under 1 us.
- JCS canonicalize of a 256 KiB document is faster than the strict parse of it (194 vs 156
  MiB/s): the parser builds the `Value` tree and checks duplicate keys, depth, numbers and
  UTF-8.
- `discover_cycles` on the README graph hits the 100000-expansion budget (by design,
  `Truncation::Expansions`), so its time is the cost of one full budget, not of exhausting the
  graph.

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
