# Toolchains

`corepack pnpm toolchain:check` fails when any two of the pins below disagree. Run it after every bump.

## Pins

| What | Where it is set | Also has to match |
|---|---|---|
| Rust 1.97.0 | `sdk/rust/rust-toolchain.toml` (channel only) | `RUST_TOOLCHAIN` in every workflow that sets it |
| Rust MSRV 1.88 | `rust-version` in `sdk/rust/Cargo.toml` | `MSRV_TOOLCHAIN` in `.github/workflows/rust-sdk.yml` |
| wasm-bindgen 0.2.130 | `sdk/rust/wasm/Cargo.toml` (`=0.2.130`) | `WASM_BINDGEN_VERSION` in workflows |
| pnpm 10.28.0 | `packageManager` in `package.json` | see the bump notes |
| Node 22.18.0 or newer | `engines.node` in every `package.json` | |
| npm packages | exact versions | one version per package across `packages/` and `apps/` |
| GitHub Actions | full 40 character commit SHA | every workflow also declares top-level `permissions` |

The toolchain file lists no components or targets on purpose, so a CI job only downloads what its own steps ask for.

If a mismatch has to stay for a while, add `{ "id": "...", "reason": "..." }` to `tools/toolchain/exceptions.json`, using the id the check prints. An entry that no longer matches anything fails the check, so remove it once fixed.

## Bumping a pin

- **Rust:** change `channel` and every `RUST_TOOLCHAIN` together. Re-run the Rust gates and update `sdk/rust/docs/COMPATIBILITY.md`.
- **MSRV:** change `rust-version` and `MSRV_TOOLCHAIN` together, then run `cargo +<version> test --locked --workspace --all-features` in `sdk/rust`. The toolchain file does not affect `cargo +<version>`. Also update `rust-version` in `sdk/rust/wasm/Cargo.toml`, which the check does not read.
- **wasm-bindgen:** change the `=x.y.z` pin and `WASM_BINDGEN_VERSION`, then update `sdk/rust/wasm/Cargo.lock`. The CLI and the library must be the same version.
- **pnpm:** change `packageManager`. The version is also written into `tools/cli/classrup.mjs` (and possibly its tests), so search for the old number. Refresh `pnpm-lock.yaml`.
- **Node:** change `engines.node` in all `package.json` files. `rust-sdk.yml` pins an exact Node for vector regeneration; read the comment there before touching it.
- **npm packages:** change every `package.json` that uses it, then `corepack pnpm install` and commit the lockfile.
- **Actions:** resolve the release tag to its commit SHA and replace it in every workflow.

## Local setup

```bash
# install the pinned Rust toolchain and the targets the builds need
rustup toolchain install 1.97.0 --profile minimal -c rustfmt -c clippy -t thumbv7em-none-eabi -t wasm32-unknown-unknown
# only if you want to check the MSRV
rustup toolchain install 1.88.0 --profile minimal
# install JavaScript dependencies and check the machine
corepack pnpm install --frozen-lockfile
corepack pnpm run doctor
node tools/toolchain/doctor.mjs
```

`classrup doctor` (`corepack pnpm run doctor`) checks installed packages, local settings and the port. `tools/toolchain/doctor.mjs` checks whether the machine can build at the pinned versions. It only reads: it installs nothing, registers nothing, and prints no host name, user name, home path or environment value. `--json` gives the same report for tooling. Exit codes are 0 compatible, 1 not compatible, 2 could not run.

## When CI fails

`node tools/ci/classify-failure.mjs <log file>` prints a failure class, the first matching line and whether a retry can help. It is a hint from text patterns, so read the log before acting on it. The printed line comes straight from the log, so treat it with the same care as the log.

## Offline verifier

`node tools/toolchain/standalone-verifier.mjs` copies the `audit`, `types`, `codec` and `crypto` crates out of the repository and builds them there. `.github/workflows/verifier.yml` runs it on pull requests that touch the verifier.

## Self-hosted runners

No approved M900 runner plan was found in this repository. Nothing is registered or configured for one, and all workflows use GitHub-hosted runners.

Before anyone proposes one, an owner should review the output of `node tools/toolchain/doctor.mjs --json` from that machine:

- `os` and `arch`
- `cpus`, `memoryGiB` and `freeDiskGiB`
- `tools` compared with `pins`, including the installed Rust targets
- `parallelism.heavyJobs` (about one heavy job per 2 GiB, at most one per CPU)
- every entry in `problems` and `warnings`

The report does not cover security. A self-hosted runner executes whatever a workflow run contains, so who can trigger jobs, how the machine is isolated and cleaned, and which workflows may target it need their own decision.
