# ClassRupted protocol: index

Status legend used in every file in this folder:

- **IMPLEMENTED**: code exists in the repo and was read or grepped in this pass.
- **PROPOSED**: decided on paper or in the working tree, not on `HEAD`.
- **UNVERIFIED**: stated from scout output or memory, not checked in this pass.

Snapshot: 2026-12-28 (reconciled on `feat/sdk-protocol-consolidation-20261228` atop `origin/main` `181dc0a9`; prior 2026-12-20 baseline `6217d5ad`). `sdk/rust/` (11 workspace crates incl. `classrupted-audit` and `classrupted-verify`, plus standalone `fuzz` and standalone `wasm` `classrupted-wasm`), `protocol/` (specs, 9 schemas, 17 protocol vector files / 24,449 cases + 222 audit evidence cases), `packages/protocol-port`, `apps/relay`, the compliance matrix, and the gates are all in-repo. Line numbers inside the other files cite the commit named in each file; `7cfcb9e` is the pre-fix state. Current persistent engineering state & app-session handoff: [ENGINEERING_STATE.md](ENGINEERING_STATE.md); Wave 1-1c historical record: [HANDOFF_20261216.md](HANDOFF_20261216.md); Rust SDK handoff: `protocol/HANDOFF.md`; owner-gated patches (`OD-01`, `OD-02`, `OD-29`, `OD-30`, `OD-31`, `OD-34`): `docs/development/cycles/20261219-rust-sdk-protocol-port/README.md`.

Version labels such as `contracts-2026-11+ADR-0016` are label strings from the compliance matrix, not repo constants.

## Files

| File | Purpose |
|---|---|
| [ENGINEERING_STATE.md](ENGINEERING_STATE.md) | Persistent SDK/protocol state, verified counts, branch/PR census, and app-session handoff checklist. |
| [COORDINATION.md](COORDINATION.md) | Protocol version, SDK status, branch reconciliation, worker ownership, handoffs, known incompatibilities. |
| [INTERFACE_REQUESTS.md](INTERFACE_REQUESTS.md) | Numbered requests (IR-001..IR-019) to the protocol/SDK side. |
| [SDK_INTEGRATION.md](SDK_INTEGRATION.md) | ADR (ACCEPTED): how the Rust SDK (`classrupted-wasm`) binds into the app via `ProtocolPort`. |
| [HANDOFF_20261216.md](HANDOFF_20261216.md) | Historical handoff for wave 1 to 1c (PR #208). |
| [TEMP_ADAPTERS.md](TEMP_ADAPTERS.md) | Register of temporary adapters and duplicate implementations, with replacement conditions. |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Mermaid diagrams: layers, module dependencies, verify data flow, trust boundaries, error recovery. |

## Hierarchy

The intended stack is **Protocol -> SDK -> integration adapters -> app services -> UI**. The protocol is the normative specification set in `protocol/specifications/` (`CR-PROTO-0001` through `CR-PROTO-0008`) alongside `planning/contracts/` (CTR-*.md) and `planning/adr/` (ADR-*.md). The Rust SDK (`sdk/rust/`, 11 workspace crates + standalone `sdk/rust/wasm` and `sdk/rust/fuzz`) is merged on `main` (`publish = false` pending `OD-01`). Today the live PWA runtime still binds to TypeScript (`packages/federation`, `packages/security`) and `apps/pwa/src/protocol.ts` remains on `alpha-hex-cid` (`alpha_backup/v1` preserved) pending `OD-02`. The app-side integration point is **ProtocolPort** in `packages/protocol-port` (`legacy-ts` default; `createRustSdkPort` WASM adapter; layer 3). App services live in the layered packages (`packages/*`, layers 0 to 4 as defined in `tools/deps/deps.mjs` `LAYERS`), and the apps are `apps/pwa`, `apps/demo`, and `apps/relay`. Layers are enforced by `tools/deps/deps.mjs`: a package may import only lower layers, and cross-module imports go through `index.ts`.

Actual layer map (IMPLEMENTED, from `tools/deps/deps.mjs` at HEAD):

- L0 `kernel`
- L1 `security`, `privacy`, `platform`, `i18n`, `governance`
- L2 `identity`, `commerce`, `discovery`, `comms`, `notify`, `moderation`, `federation`
- L3 `bazaar`, `mutiny`, `services`, `auctions`, `rentals`, `blindmatch`, `protocol-port` (`tools/deps/deps.mjs:14`, present at HEAD)
- L4 `vault` (composition root for the browser vault runtime)

The app layer is `apps/demo`, `apps/pwa`, and `apps/relay` (`node:sqlite` federation inbox server, inbound peer batches only; outbound sync and per-user submit routes remain unimplemented).

## Protocol version label

`contracts-2026-11+ADR-0016` is a label string (IMPLEMENTED, from `planning/compliance/compliance-matrix.json` `protocol.version`). It is not a repo constant and no `packages/` or `apps/` code reads it. See COORDINATION.md section 1.

## Structural gates

`node tools/contracts/check.mjs` (also `pnpm contracts:check`) runs these gates and fails on any red one. They are structural: passing does NOT prove behavioural compliance.

| Gate | What it checks |
|---|---|
| matrix | Every matrix row is well formed, evidence and verification paths exist, a `compliant` row cites a test whose title names the rule id as a whole token, and every `planning/contracts/CTR-*.md` bullet has a row (and the reverse). |
| report | `docs/compliance/COMPLIANCE_REPORT.md` and the counts block in COORDINATION.md equal a fresh render of the matrix. |
| dup-protocol | Ratchet over definitions of protocol primitives outside the port (baseline: `planning/compliance/baselines/dup-protocol.json`). |
| app-boundary | Ratchet over deep imports from `apps/**` into package internals (baseline: `app-boundary.json`). |
| vectors | The shared test vectors match the sha256 manifest `tests/fixtures/MANIFEST.json`. |
| doc-citations | `path:line` citations in `docs/protocol` and `docs/compliance` resolve (inside the repo, ascending ranges, within file length). |
| port-barrel | The `@classrup/protocol-port` root entry reaches no oracle or test-only module; test support lives behind `./testing`. |

On pull requests, `node tools/contracts/baseline-prune.mjs --baseline-base=<base ref>` (or `check.mjs --baseline-base=<ref>`) also fails if a baseline gained an entry versus the base branch: baselines may shrink, never grow. Who must review baseline changes (CODEOWNERS) is an owner decision (IR-018).
