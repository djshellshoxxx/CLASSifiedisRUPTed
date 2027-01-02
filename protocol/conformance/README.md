# ClassRupted protocol conformance kit

This directory is how you find out whether an implementation of the ClassRupted protocol
(`protocol/specifications/CR-PROTO-0001..0008`) agrees with the reference behaviour, and how you
**claim** that it does. It has three parts:

| part | where | what it is |
| --- | --- | --- |
| vectors | `protocol/test-vectors/` | 16 JSON files, 24378 recorded cases, pinned by `manifest.json` |
| runner | `sdk/rust/crates/classrupted-conformance` (`cr-conformance`) | reads the vectors, drives an implementation, prints a verdict |
| adapter protocol | [`ADAPTER-PROTOCOL.md`](ADAPTER-PROTOCOL.md) | the language-neutral contract that lets any implementation be driven |

Other material in this directory: `reference-python/` (a clean-room Python reference of the
matching engines and a vector harness, used as a cross-check) and `adapter-examples/` (working
Python and TypeScript reference adapters, section 5).

## 1. Where the vectors come from

The TypeScript application is the oracle for existing behaviour. Its outputs (and the published
RFC test values) were recorded into the vector files by generators (`protocol/tools/vectorgen/**`
and `protocol/test-vectors/crypto/gen/`, run with Node), so every vector says what the oracle did,
together with the rule ids it covers (`covers: ["CRP-ENV-013", ...]`). Four files are byte copies of
the application's own fixtures (`kind` `app-fixture-mirror` or `rfc` in the manifest). Where the new
specification deliberately differs from the oracle the case carries an annotation instead of being
changed:

* `non_reproducible`: the oracle behaviour cannot be reproduced by a conforming implementation; the
  documented verdict (`rust`) is given next to the TypeScript one (`expect`).
* `portable`: the verdict of the strict **portable** profile where it differs from **compat**.
* `uri_failclosed` (KD-14): the vector records the TypeScript verdict for a target URI outside the
  normal form of CRP-SIG-070; the file does not record the fail-closed expectation, the harness
  applies it (ADAPTER-PROTOCOL.md section 4.4, CR-PROTO-0008 KD-14), and the runner also accepts the
  TypeScript verdict unless `--strict-annotations` is given.
* `type_violation`: an input outside the protocol's types; excluded, not run.

Profiles: **compat** reproduces the TypeScript behaviour, including accepted legacy forms;
**portable** is the strict specification-only behaviour (CR-PROTO-0003 CRP-PRF-001..003). Only
the envelope classes CC-3 and CC-4 depend on the profile. The runner applies both profiles to the
suites whose verdict differs and runs every other suite once, whatever `--profile` says.

| file | suite id | cases (manifest) | class |
| --- | --- | --- | --- |
| `crypto/codec-differential.json` | `codec-differential` | 7264 | CC-1 |
| `federation/rfc8785.json` | `rfc8785` | 26 | CC-1 |
| `federation/rfc8032.json` | `rfc8032` | 14 | CC-2 |
| `crypto/ed25519-strict.json` | `ed25519-strict` | 354 | CC-2 |
| `crypto/did-key.json` | `did-key` | 427 | CC-2 |
| `crypto/did-key-strict.json` | `did-key-strict` (advisory; IR-010 / N1) | 59 | CC-2 |
| `crypto/ts-constants.json` | `ts-constants`, `ts-constants-request` | 73 | CC-3 / CC-5 |
| `federation/created-at-differential.json` | `created-at-differential` | 3387 | CC-3 |
| `federation/envelope-golden.json` | `envelope-golden`, `envelope-golden-sign` | 6 | CC-3 / CC-4 |
| `federation/envelope-differential.json` | `envelope-differential` (`envelope-reasons`, advisory) | 3176 | CC-3 |
| `federation/envelope-sign-differential.json` | `envelope-sign-differential` | 361 | CC-4 |
| `federation/chain-order.json` | `chain-order` (advisory) | 47 | CC-3 |
| `federation/rfc9421.json` | `rfc9421` | 3 | CC-5 |
| `federation/rfc9421-differential.json` | `rfc9421-differential` | 2086 | CC-5 |
| `matching/cycle-discovery.json` | `mutiny-cycle-discovery` | 806 | CC-6a |
| `blindmatch/local-matcher.json` | `blindmatch-local-matcher` | 603 | CC-6b |
| `blindmatch/unicode-text.json` | not run by `cr-conformance` (see 6) | 5757 | CC-6b |

The runner reports the number of **checks it executed**, which can differ from the manifest's
`caseCount`: a vector file can hold several kinds of entry that become one request each (for
example `rfc8032` is 14 manifest cases and 24 checks), and profiled suites are run once per profile. One file can feed two suites: `crypto/ts-constants.json` is read by `ts-constants` (the envelope constants and the catalogue entries of CC-3, 29 checks) and by `ts-constants-request` (the request-signature constants of CC-5, 2 checks); the manifest counts the 73 leaf values of the file once. There are 19 suites: 16 that belong to a class and the advisory `envelope-reasons`, `chain-order`, and `did-key-strict` suites. CC-6c (intent lifecycle) is model-checked (`protocol/state-machines/`) and has no vectors.

## 2. Run the in-process Rust SDK

```sh
cd sdk/rust
cargo build -p classrupted-conformance --release          # or omit --release for a debug build
target/release/cr-conformance run --builtin                # every non-advisory suite, both profiles
target/release/cr-conformance run --builtin --suite all    # also the advisory suite envelope-reasons
target/release/cr-conformance run --builtin --class CC-3 --profile portable
target/release/cr-conformance list                         # suites, classes, files, specs
target/release/cr-conformance verify-manifest              # only check the vectors against manifest.json
```

Use `CARGO_TARGET_DIR` to keep the build output out of the checkout. The Rust test
`cargo test -p classrupted-conformance` runs the same suites (`tests/conformance_builtin.rs`) and
adds negative controls: a reject-everything adapter, an accept-everything adapter and an adapter
that flips every tenth answer must all **fail**, so a green run cannot come from a runner that
accepts anything.

Exit status: `0` all selected suites passed, `1` something failed, was unsupported or the suite was
abandoned, `2` usage or environment error. `--json` prints one JSON document
(`cr-conformance list --json` the suite catalogue) for CI.

## 3. Test an implementation in any language

1. Write an adapter: a program that reads one JSON request per line on standard input and writes one
   JSON response per line on standard output. Everything about the lines, the operations and the
   expected answers is in [`ADAPTER-PROTOCOL.md`](ADAPTER-PROTOCOL.md).
2. Start with the smallest class that applies and look at the first failing case:

   ```sh
   cr-conformance run --adapter --class CC-1 -- python3 my_adapter.py
   cr-conformance run --adapter --suite did-key -- ./target/release/my-adapter --flag
   ```

   Everything after `--` is the adapter command, executed directly (no shell). The vectors default
   to this checkout; `--vectors DIR` or `CR_VECTORS_DIR` points at another copy (it is verified
   against its `manifest.json` first, so a modified vector is refused).
3. A failing suite prints its first failures as `! <suite> [<profile>] <case id>: <what differed>`
   (`--json` keeps 25 per suite); find the case in the vector file by `id` and read the rules it
   `covers` in the specification.
4. Operations the adapter does not implement answer `ADAPTER_UNSUPPORTED`; they show up as
   `unsupported` and the suite cannot be claimed, but the other suites still run.

An example adapter that passes the two matching suites is in
`protocol/conformance/adapter-examples/python-reference/` (section 5).

## 4. Claiming conformance

An implementation **conforms to class CC-n** (for CC-3 and CC-4: **under profile P**) when

```sh
cr-conformance run --adapter --class CC-n --profile P --json -- <adapter command> > report.json
```

exits with status 0. That means every suite the class needs has no failed case, no unsupported
case, at least one passed case, and was not abandoned. Cases the vectors themselves exclude do not
count against you. `--profile P` matters only for CC-3 and CC-4; for CC-1, CC-2, CC-5, CC-6a and
CC-6b leave it out (a profile given there has no effect: those suites run once). Publish
`report.json` with the claim; it names the vector manifest hash. Wording per CRP-VER-001:
`CR-PROTO/0.1 wire=1 class=CC-3 profile=portable` for the envelope classes CC-3 and CC-4 (a CC-3 or
CC-4 claim without a profile is not a claim, CRP-PRF-003), and `CR-PROTO/0.1 wire=1 class=CC-5` for
every class that has no profile (CC-1, CC-2, CC-5, CC-6a, CC-6b, CC-6c).

| class | needs the suites |
| --- | --- |
| CC-1 Codec | `codec-differential`, `rfc8785` |
| CC-2 Crypto | `rfc8032`, `ed25519-strict`, `did-key` |
| CC-3 Envelope verifier (profile) | CC-1, CC-2, `ts-constants` (envelope constants only), `created-at-differential`, `envelope-golden`, `envelope-differential` |
| CC-4 Envelope producer (profile) | CC-3, `envelope-golden-sign`, `envelope-sign-differential` |
| CC-5 Request signer/verifier | CC-2, `ts-constants-request`, `rfc9421`, `rfc9421-differential` |
| CC-6a Cycle engine | `mutiny-cycle-discovery` |
| CC-6b Local matcher | `blindmatch-local-matcher` |
| CC-6c | no vectors; model-checked |

For an adapter the annotated cases accept the documented verdict **or** the TypeScript verdict
(*lenient*); the report counts them as `annotated`. `--strict-annotations` requires the documented
verdict, which is what the Rust SDK is held to. A claim for CC-3, CC-4 or CC-5 (the classes with
annotated vectors) SHOULD say which one it used (CRP-VER-001).
The suite `envelope-reasons` (the *Proposed* diagnostic slugs) is advisory: it belongs to no class and
runs only with `--suite envelope-reasons` or `--suite all`.

## 5. Example adapters (Python and TypeScript)

* `adapter-examples/python-reference/adapter.py` drives the clean-room Python references in
  `reference-python/` (imported read-only, standard library only). It implements CC-6a and CC-6b and
  answers `ADAPTER_UNSUPPORTED` for everything else.
* `adapter-examples/ts-reference/adapter.mjs` drives the repository's TypeScript packages
  (`packages/kernel`, `security`, `federation`, `mutiny`, `blindmatch`, imported read-only on Node >= 22.18)
  across all seven vector-backed classes (`CC-1`..`CC-5`, `CC-6a`, `CC-6b`). See its README for exact
  `compat` vs `portable` counts and documented TS vs specification divergences.

```sh
cr-conformance run --adapter --class CC-6a --class CC-6b \
  -- python3 -B protocol/conformance/adapter-examples/python-reference/adapter.py
# mutiny-cycle-discovery   806/806 OK   blindmatch-local-matcher   603/603 OK   RESULT PASS   (exit 0)

TZ=UTC cr-conformance run --adapter --profile compat \
  -- node protocol/conformance/adapter-examples/ts-reference/adapter.mjs
# 16/16 non-advisory suites OK (18579 pass, 201 annotated, 2 excluded)   RESULT PASS   (exit 0)
```

`cargo test -p classrupted-conformance --test adapter_process` runs both reference adapters end to end
(skipping cleanly when `python3` or Node + `node_modules` are absent) next to shell-script adapters that
are broken on purpose (hangs, garbage lines, wrong ids, no handshake).

## 6. Keeping the vectors honest

| tool | what it does |
| --- | --- |
| `node protocol/tools/gen-manifest.mjs` | writes `protocol/test-vectors/manifest.json`: for each vector file the sha256, size, case count, suite id, kind (`oracle-derived`, `rfc`, `app-fixture-mirror`), `synthetic: true`, the rule ids it covers and the generator that makes it. Deterministic, no dependencies, Node 22.18 or later |
| `node protocol/tools/gen-manifest.mjs --check` | exits non-zero and names the file when the manifest is stale or a file changed |
| `protocol/tools/check-vector-drift.sh` | the four mirrored goldens equal the application fixtures (`CR_APP_FIXTURES`, default `tests/fixtures/federation`) and the manifest is current |
| `protocol/tools/check-vector-drift.sh --regen` | additionally re-runs every generator in check mode (`TZ=UTC`) and reports any vector that no longer matches its generator; about 9 s |
| `node protocol/tools/check-ip-boundary.mjs` | enforces `IP-BOUNDARY.md` §§5–6: `classrupted-parser-api` dependency closure, portable crate isolation, `publish = false` (OD-01), approved registry/path sources, no tracked binaries, vector manifest SHA-256 & synthetic provenance, and `third-party-inventory.json` coverage when present |

`cr-conformance` performs the same manifest check before it reads a vector. The runner has no
operation for `unicode-text.json` (code point tables); that file is checked by
`cargo test -p classrupted-matching` (`tests/local_vectors.rs`) and by the Python reference
(`python3 -B protocol/conformance/reference-python/run_vectors.py`, which also runs the matching
vectors).

## 7. Stress, concurrency and resource tests

`sdk/rust/crates/classrupted-conformance/tests/` holds, besides the conformance runs:

| test file | what it checks |
| --- | --- |
| `stress_send_sync.rs` | public types of every crate are `Send + Sync` where they must be (compile-time) |
| `stress_concurrency.rs` | one shared nonce store behind a mutex, 8 threads replaying the same signed requests: exactly one accepts per nonce; forged requests never burn a nonce; signing and verification are deterministic across threads |
| `stress_limits.rs` | each limit is exact at the boundary: JSON depth 32/33 (absolute 256/257), envelope 262144/262145 bytes, raw input 1048576/1048577, `ext` 4096/4097; hostile 1 000 000-deep nesting does not overflow the stack |
| `stress_hostile.rs` | fixed-seed mutation and random-input loops: nothing panics, nothing invalid verifies, errors stay inside the catalogue |
| `stress_matching.rs` | adversarial graphs (complete graph, hub, ladders with huge ring counts, circulants) stay inside the expansion, time and suggestion budgets; exact input limits; determinism across runs, threads and input order |
| `stress_resources.rs` | a bounded nonce store stays within its TTL window, fails closed when full, and memory does not grow over repeated 256 KiB verifications |

```sh
cd sdk/rust
CARGO_TARGET_DIR=/path/outside/the/checkout cargo test -p classrupted-conformance --all-features
# the heavy variants (bigger graphs, 16 threads, 10x hostile iterations, 1e6 nonces) are #[ignore]d:
CARGO_TARGET_DIR=... cargo test -p classrupted-conformance -- --ignored --test-threads=1
```

The whole default set runs in under a minute in a debug build; the ignored set takes a few minutes.
Tests that measure memory read `/proc/self/statm` and skip the measurement on other platforms.

## 8. Limits of this kit

* The vectors prove agreement on **recorded** behaviour. They do not prove the absence of other
  differences; extend a suite by adding a generator case, regenerating and committing the manifest.
* The runner executes the adapter command without sandboxing and with the caller's environment; run
  adapters you did not write in a container.
* Timing: only cycle `stats.durationMs` is never compared; budgets that depend on a clock use the
  scripted clock of the vector (see ADAPTER-PROTOCOL.md section 4.5), not wall time.
* Vector data are synthetic. The signing seeds in the vectors are public test values; never use
  them for anything else.
