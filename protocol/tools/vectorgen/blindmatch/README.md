# BlindMatch local-matcher vector generators

Two generators record what the repository's TypeScript code does so that the Rust crate `classrupted-matching` can be proven equivalent. The TypeScript code is the oracle.

| Generator | Output | Rust test |
|---|---|---|
| `gen-local-matcher-vectors.mjs` | `protocol/test-vectors/blindmatch/local-matcher.json` (`matchLocalCandidates`: filters, price, text, ordering, limits, malformed input, seeded random mixtures) | `tests/local_vectors.rs::rust_reproduces_every_typescript_case` |
| `gen-unicode-vectors.mjs` | `protocol/test-vectors/blindmatch/unicode-text.json` (runtime Unicode tables: lowercase, Cased/Case_Ignorable, Cc/Cf, NFC) | `src/local/text.rs` unit tests and `tests/local_vectors.rs` (lowercase, NFC, Cc/Cf: all code points) |
| `../../gen-rust-unicode-tables.mjs` | `sdk/rust/crates/classrupted-matching/src/local/unicode_tables.rs` (from `unicode-text.json`) | the same unit tests compare the committed tables with the vector file |

```sh
corepack pnpm install --frozen-lockfile        # once; only populates git-ignored node_modules (zod via workspace links)
node protocol/tools/vectorgen/blindmatch/gen-local-matcher-vectors.mjs --out protocol/test-vectors/blindmatch/local-matcher.json
node protocol/tools/vectorgen/blindmatch/gen-unicode-vectors.mjs       --out protocol/test-vectors/blindmatch/unicode-text.json
# regenerate the committed Rust tables from unicode-text.json (after any change of that file)
node protocol/tools/gen-rust-unicode-tables.mjs
# verify the committed files are reproduced byte for byte (exit 1 otherwise)
node protocol/tools/vectorgen/blindmatch/gen-local-matcher-vectors.mjs --check protocol/test-vectors/blindmatch/local-matcher.json
node protocol/tools/vectorgen/blindmatch/gen-unicode-vectors.mjs       --check protocol/test-vectors/blindmatch/unicode-text.json
node protocol/tools/gen-rust-unicode-tables.mjs --check
```

* Prerequisites: Node >= 22.18 (native TypeScript stripping). `gen-local-matcher-vectors.mjs` imports the matcher and `publicListingSchema` by path and needs the pnpm workspace links (it exits with an install hint otherwise). `gen-unicode-vectors.mjs` needs no install.
* Determinism: fixed constants, one seeded LCG (20261127), constant `NOW`; no host data in the output. Candidates are built through the real `publicListingSchema`, so they are valid by construction unless a case says otherwise. `options.signal: "aborted"` is a harness flag meaning "pass an already-aborted `AbortSignal`".
* `unicode-text.json` depends on the Node/ICU build's Unicode data, recorded in `source.runtime` (the committed file: Node 22.23.5, Unicode 17.0, ICU 78.3). If a different runtime produces a different file, the difference is exactly the Unicode drift the Rust tests are meant to expose; do not regenerate it casually. `--check` ignores `source.gitCommit` (provenance: the last commit that touched the generator), so it does not report drift merely because the file was produced before the commit that now exists. The Rust crate embeds `lowercase_single`, `cased_ranges`, `case_ignorable_ranges` and `cf_ranges` through `gen-rust-unicode-tables.mjs`; regenerate the Rust file whenever those change.
* Lengths: `title`/`description`/`tags` count code points, `query` UTF-16 units (explicit check), `cid`/`locale` follow zod 4.6.7's `string().min/max`, which counts **code points** (CRP-LOC-020/021, KD-36; zod looks at the UTF-16 length first only where that cannot change the answer, so the result is the code point count; earlier versions of this README called it "UTF-16 units, switching to code points near a bound", which was the wrong description), and `ownerId` enforces canonical Ed25519 `did:key` (`CRP-DID-002`, always 56 ASCII characters `did:key:z6Mk...`); the vectors pin each with astral-character boundary cases (`candidate-cid-200-points-astral-ok`, `candidate-locale-35-points-astral-ok`, and rejected non-ASCII/undecodable `ownerId` cases such as `bad-candidate-owner-128-points-astral`, `options-owner-astral-128-points`).
* Data is synthetic; no real owners, listings or text.
