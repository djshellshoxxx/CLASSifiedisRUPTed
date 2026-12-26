# Mutiny cycle-discovery vector generator

`gen-cycle-vectors.mjs` calls the repository's TypeScript engine (`packages/mutiny/src/cycle_matching/index.ts`: `discoverCycles`, `canonicalRing`, `cycleKey`) and records its answers as `protocol/test-vectors/matching/cycle-discovery.json`. The TypeScript code is the oracle; the Rust crate `classrupted-matching` must reproduce every case (`sdk/rust/crates/classrupted-matching/tests/cycle_vectors.rs`).

```sh
node protocol/tools/vectorgen/mutiny/gen-cycle-vectors.mjs --out protocol/test-vectors/matching/cycle-discovery.json
node protocol/tools/vectorgen/mutiny/gen-cycle-vectors.mjs --check protocol/test-vectors/matching/cycle-discovery.json   # exit 1 unless byte-identical
```

* Prerequisites: Node >= 22.18 (native TypeScript type stripping), a git checkout, and `corepack pnpm install --frozen-lockfile`: `resolve.mjs` maps `@classrup/kernel` directly to `packages/kernel/src/index.ts` (which supplies `bytesToBase64url`, `canonicalJson`, `digestBytes`, `minorAmountPattern`, and `z`).
* Determinism: all inputs come from fixed constants and one LCG (seed 42, the `packages/mutiny/benchmark.ts` generator); the engine clock is injected (`zero | tick | list | nan | infinity` descriptors); the file records no time, path or host data. The header pins the source files (SHA-256 and last git commit that touched them), the generator files and a digest of the cases. The run asserts that the README benchmark known answer `kH-jkwCOzBUflsaqyt14kQqXI1GjYo6iHx0X8N36vOY` is reproduced (1 000 nodes, 5 000 edges, seed 42).
* Case shape: `{id, covers[], input:{op, ...}, expect:{result}|{error:{type,message}}}`. Ops: `discover`, `canonicalRing`, `cycleKey`. Large graphs are described (`edges.topology` = `disjoint-pairs | circulant | lcg`, plus `template` and `extra`) instead of inlined; the expansion rules are in the generator header and are implemented identically by `tests/cycle_vectors.rs`.
* Data is synthetic. Expected errors keep the TypeScript `TypeError`/`RangeError` class and message, which is the only error contract of the reference.
* After changing the engine or the generator, regenerate with `--out`, review the diff, and run `cargo test -p classrupted-matching --test cycle_vectors`.
