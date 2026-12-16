# ClassRupted protocol: index

Status legend used in every file in this folder:

- **IMPLEMENTED**: code exists in the repo and was read or grepped in this pass.
- **PROPOSED**: decided on paper or in the working tree, not on `HEAD`.
- **UNVERIFIED**: stated from scout output or memory, not checked in this pass.

Snapshot: 2026-12-16, branch `nodata/compassionate-ride-93tgkd` (== `main` 7cfcb9e), with uncommitted edits from other workers in the tree.

## Files

| File | Purpose |
|---|---|
| [COORDINATION.md](COORDINATION.md) | Protocol version, SDK status, open PR ownership, worker ownership, handoffs, known incompatibilities. |
| [INTERFACE_REQUESTS.md](INTERFACE_REQUESTS.md) | Numbered requests (IR-001..) to the protocol/SDK side. |
| [SDK_INTEGRATION.md](SDK_INTEGRATION.md) | ADR (PROPOSED, 2026-12-16): how a future SDK is bound into the app. |
| [TEMP_ADAPTERS.md](TEMP_ADAPTERS.md) | Register of temporary adapters and duplicate implementations, with replacement conditions. |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Mermaid diagrams: layers, module dependencies, verify data flow, trust boundaries, error recovery. |

## Hierarchy

The intended stack is **Protocol -> SDK -> integration adapters -> app services -> UI**. The protocol is the written spec in `planning/contracts/` (CTR-*.md) and `planning/adr/` (ADR-*.md). No SDK exists yet (IMPLEMENTED: no Rust/Cargo in the repo; see COORDINATION.md). Today the protocol is implemented in TypeScript inside `packages/federation` (envelope, protocol signatures) and `packages/security` (JCS, Ed25519, did:key). The app-side integration point is the **ProtocolPort** in `packages/protocol-port` (IMPLEMENTED in the working tree as an untracked package, with one adapter, `legacy-ts`; PROPOSED as the permanent seam, layer 3). App services live in the layered packages (`packages/*`, layers 0 to 4 as defined in `tools/deps/deps.mjs` `LAYERS`), and the UI is `apps/pwa`. Layers are enforced by `tools/deps/deps.mjs`: a package may import only lower layers, and cross-module imports go through `index.ts`.

Actual layer map (IMPLEMENTED, from `tools/deps/deps.mjs` in the working tree):

- L0 `kernel`
- L1 `security`, `privacy`, `platform`, `i18n`, `governance`
- L2 `identity`, `commerce`, `discovery`, `comms`, `notify`, `moderation`, `federation`
- L3 `bazaar`, `mutiny`, `services`, `auctions`, `rentals`, `blindmatch`, `protocol-port` (the `protocol-port` entry is uncommitted, so it is in the working tree but not yet in `HEAD`)
- L4 `vault` (composition root for the browser vault runtime)

The ADR-0016 text names a relay app (the "relay app" in its wording). No such app directory exists in the repo (PROPOSED or not yet built; relay code today is in `packages/*` plus the kernel `http` adapter). The app layer is `apps/demo`, `apps/pwa`.

## Protocol version pin

`contracts-2026-11+ADR-0016` (IMPLEMENTED, from `planning/compliance/compliance-matrix.json` `protocol.version`). See COORDINATION.md for detail.
