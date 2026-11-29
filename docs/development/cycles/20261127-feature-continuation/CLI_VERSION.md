# Public CLI checkout-version reporting

## Gap and plan

The F1 CLI specification names help/version reporting, but the current entry
point treated `--version` as an unsupported command. It exited 1 and printed
help to stderr. This continuation completes that bounded interface:

1. Declare one tracked unreleased development version in the root manifest.
2. Report the same value in one human line or one schema-versioned JSON object.
3. Validate the small argument grammar before reading metadata; use fixed
   failures without argument, path or metadata disclosure.
4. Resolve metadata relative to the script and work before dependency
   installation or setup, from arbitrary working directories and space paths.
5. Preserve help precedence and existing setup/public-record behavior. Verify
   no network, child-process, key or persistent-write operation occurs.
6. Independently review and qualify the combined source on the supported
   platforms before normal integration.

## Implemented interface

The only version authority is root `package.json`, whose value is
`0.0.0-development` and whose `private: true` setting remains intact.

```text
node tools/cli/classrup.mjs --version
ClassRup 0.0.0-development (unreleased checkout)
```

```json
{"schemaVersion":1,"command":"version","ok":true,"name":"classrup","version":"0.0.0-development","releaseStatus":"unreleased"}
```

The JSON form is requested with `--version --json`. Both successful forms exit
0 with empty stderr. Invalid version arguments exit 2 with `USAGE`; unavailable
or invalid metadata exits 3 with `INFRASTRUCTURE_FAILURE`. Human failures use
stderr; JSON failures use the documented versioned result on stdout. Existing
`--help` precedence is unchanged. A development value can span multiple commits,
so exact-source qualification still requires the Git SHA.

## Verification checkpoint

Six new subprocess acceptance cases failed against unchanged source, then
passed after implementation. The complete existing/new CLI suite passed 52/52
with no failures, skips or cancellations, and full TypeScript and whitespace
checks passed. The tests include a copied checkout without dependencies,
unrelated cwd and spaces, metadata authority, fixed negative output, help
without metadata, and a preload that rejects side effects. Independent review
and hosted results are recorded on the pull request against its actual head.

The implementation originated as `966a9dca`, then was transplanted onto storage
completion `054e604a`. Only its six source/test/documentation files were carried.
No rehearsal ancestry is introduced.

## Scope limits

This completes checkout version reporting. Standalone executable packaging,
persisted retained-cache access, encrypted file-vault storage, private CLI
commands and full CLI/PWA parity remain unfinished. No release, package
publication, schema or private-data format change is implied.

## November 28, 2026 Pacific — synchronized local qualification

The existing #173 candidate `a6570fd92fdcb565e34194e059d0110d9205af2d`
was merged without conflicts with prepared #172
`ca19a06fb266cf056f9a273f61a92df11598b6ca`. The tested combined tree is
`b2be5a4aeb849015710f1f7c124f0a1f4f26bb1f`. All nine original #173 paths
and all fourteen prerequisite paths matched their owning commits exactly before
this receipt and the census refresh. No runtime or test source was rewritten.
The disabled production BlindMatch preview gate remains unchanged.

Qualification ran in an isolated Linux worktree with Node `v24.22.3`, Corepack
`0.36.0`, and pinned pnpm `10.28.0`. Offline frozen installation passed with
55 reused packages and no downloads; all 134 workspace dependency links resolve
inside this worktree. The existing ignored-esbuild-build-script warning remained;
the installed `esbuild 0.27.0` executable and CLI build fixtures worked.

- `COREPACK_ENABLE_NETWORK=0 corepack pnpm typecheck`: passed, exit 0.
- `node --test tests/cli/*.test.mjs`: **53/53 passed**, exit 0, 25.38 seconds,
  with no failures, skips or cancellations. This includes all seven checkout
  version cases and the directory-alias/ordinary-import regression. The printed
  invalid-TypeScript diagnostic is expected by the passing build-rollback test.
- Setup, TypeScript and CLI commands captured output with `set -o pipefail`
  and `2>&1 | tee`; their execution receipts and exact-source mapping accompany
  the coordinator's publication package.

`CURRENT_PR_CENSUS.json` was refreshed from the live open-PR listing and actual
main ref observed at **2026-11-29 07:49:04 UTC (November 28, 11:49:04 p.m.
Pacific)**: main `1b387629298025e7d72ea81c60ff2e4bbb6e3019`, eight open
PRs (#8, #165, #166, #167, #172, #173, #174 and #176). The prior snapshot
remains in Git history; older checkpoint counts describe their recorded cutoff.
#167 is rehearsal-only, #8 reference-only, and #176 separately owned. The five
serial successors remain qualification-pending; prepared objects are not merged
features. Reconcile the latest remote heads and comments before continuation.

This is fresh local Linux CLI evidence, not new Windows/macOS or native-browser
execution. Separate reviews, current-source hosted qualification and dependency
integration remain coordinator gates. Root owns remote publication; local
preparation changes no remote branch or PR. Preserve original #173 and the full
prepared #172 parent history, then use an expected-head guarded update of the
existing branch when its serial prerequisites permit.
