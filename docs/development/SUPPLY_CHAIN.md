# Software inventory, boundary checks and release readiness

Three read-only tools. All take `--json`, and `--root DIR` to run against another checkout.
Exit codes: 0 success, 1 finding or not ready, 2 usage or environment error.

## Software inventory

```
node tools/supply/sbom.mjs --out sbom.json                              # Rust workspace and npm
node tools/supply/sbom.mjs --rust-package classrupted-crypto --out c.json  # one crate, normal + build deps
node tools/supply/sbom.mjs --npm --json                                 # pnpm-lock.yaml only
```

CycloneDX 1.6 JSON. Output is reproducible: `serialNumber` and `timestamp` appear only with `--serial` or `--timestamp`.

- Rust licences are what each crate declares to cargo. npm licences are not in `pnpm-lock.yaml`, so they are left
  out and counted in `classrup:unknown-licence-count`. They are never guessed.
- First-party packages carry no licence; owner decision OD-01 is open.
- Cargo features are all enabled and every target platform is included, so the list can be larger than one build links.

It does not replace `protocol/schemas/third-party-inventory.json` (reviewed licences and roles, checked by
`protocol/tools/check-ip-boundary.mjs`) or `sdk/rust/deny.toml` (licence and source policy).

## Boundary checks

```
node tools/boundary/check.mjs                                  # crate closure and TypeScript imports
node tools/boundary/check.mjs --only artifact --artifact DIR   # release leakage
```

Rules live in `tools/boundary/rules.json`.

- `classrupted-audit` and `classrupted-verify` may use only the listed protocol crates, plus external crates those
  protocol crates already need. A missing crate is a failure.
- The evidence sources, and every file they reach by relative import, may not import matching, marketplace or app code.
  Imports of other workspace packages by name are not followed into those packages.
- The artifact check looks at paths, private-key blocks, `CLASSRUP-PROPRIETARY` / `CLASSRUP-INTERNAL-ONLY` markers
  and source maps with embedded sources. It prints paths and rule ids only. Symlinks and archives are findings, so
  unpack an archive before checking it. Code that a bundler merged into one file is only caught if it carries a marker.

## Release readiness

```
node tools/release/readiness.mjs
node tools/release/readiness.mjs --skip unit-tests,rust-tests,rust-clippy
```

Runs the gates in `tools/release/gates.json` one after another, without a shell. A gate is `pass`, `fail` or `not_run`
(not selected, or a prerequisite such as `cargo deny` or `dist-pages` is missing). Ready means every required gate
passed and there is no blocker. OD-01 blocks publication until its entry in `OWNER-DECISIONS.md` has a
`- **Status.** Closed (D<n>)` line and the file header no longer says all entries are open.

Gate output is not captured; run a failing gate's command yourself to see why. The tool never publishes, tags or pushes.
