# AGENTS.md — `packages/protocol-port/` (L3 App–SDK Seam)

Scoped engineering instructions for `@classrup/protocol-port`. See [README.md](README.md) for the full contract and [docs/protocol/SDK_INTEGRATION.md](../../docs/protocol/SDK_INTEGRATION.md) for migration stages.

## Architecture & Entry Points

- **Layer:** L3 (`tools/deps/deps.mjs`). Permanent async boundary between application code and protocol implementations; never import `apps/` or L4 (`vault`).
- **Barrel split (enforced by `tools/contracts/port-barrel.mjs` & `src/layout.test.ts`):**
  - Root entry (`src/index.ts`): contract types (`ProtocolPort`, `ExtendedProtocolPort`), `createLegacyTsPort`, `createRustSdkPort`, error codes. Must **never** re-export test harnesses or `src/oracles/`.
  - Test entry (`src/testing.ts`): `runConformance`, `diffPorts`, corpus, mutants, independent oracles (every file in `src/oracles/` starts with `// independent test oracle: intentionally not shared with production code`).
- **Adapters:**
  - `src/adapters/legacy-ts.ts`: temporary TS default (`TEMPORARY_ADAPTER.notSdkCompliance = true`).
  - `src/adapters/rust-sdk.ts`: isomorphic WASM adapter (`createRustSdkPort`, zero `node:*` imports). Defaults to `profile: 'compat'`, `strictDidKeys: false`, and opts into `rejectReservedProto: true` for 0-diff parity with `ProtocolPort` / `legacy-ts` pending `OD-29` & `OD-34`.

## Hard Rules

- Protocol failures return `PortResult` / `ExtensionResult` values; promises never reject (`PORT_INTERNAL` on adapter defect).
- Inputs are snapshotted in one pass (`src/adapters/snapshot.ts`), never mutated; outputs are freshly allocated and deep-frozen.
- Preserve `apps/pwa/src/protocol.ts` on `alpha-hex-cid` (`alpha_backup/v1` read-only) until `OD-02` closes.

## Verification

```sh
corepack pnpm exec vitest run packages/protocol-port
node tools/contracts/port-barrel.mjs && corepack pnpm contracts:check && corepack pnpm deps:check
```
