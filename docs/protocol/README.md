# ClassRupted protocol: index

Status legend used in every file in this folder:

- **IMPLEMENTED**: code exists in the repo and was read or grepped in this pass.
- **PROPOSED**: decided on paper or in the working tree, not on `HEAD`.
- **UNVERIFIED**: stated from scout output or memory, not checked in this pass.

Snapshot: 2026-12-16, after PR #208 merged (`main` is `8b470cbd`). The strict-Ed25519 change, the protocol port, the matrix and the gates are on `main`. Line numbers inside the other files cite the commit named in each file; `7cfcb9e` is the pre-fix state. Final state and next steps: [HANDOFF_20261216.md](HANDOFF_20261216.md).

Version labels such as `contracts-2026-11+ADR-0016` are label strings from the compliance matrix, not repo constants.

## Files

| File | Purpose |
|---|---|
| [COORDINATION.md](COORDINATION.md) | Protocol version, SDK status, open PR ownership, worker ownership, handoffs, known incompatibilities. |
| [INTERFACE_REQUESTS.md](INTERFACE_REQUESTS.md) | Numbered requests (IR-001..IR-019) to the protocol/SDK side. |
| [SDK_INTEGRATION.md](SDK_INTEGRATION.md) | ADR (PROPOSED, 2026-12-16): how a future SDK is bound into the app. |
| [HANDOFF_20261216.md](HANDOFF_20261216.md) | Final handoff for wave 1 to 1c: delivered, verified vs not verified, measurements, owner decisions, next tasks. |
| [TEMP_ADAPTERS.md](TEMP_ADAPTERS.md) | Register of temporary adapters and duplicate implementations, with replacement conditions. |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Mermaid diagrams: layers, module dependencies, verify data flow, trust boundaries, error recovery. |

## Hierarchy

The intended stack is **Protocol -> SDK -> integration adapters -> app services -> UI**. The protocol is the written spec in `planning/contracts/` (CTR-*.md) and `planning/adr/` (ADR-*.md). No SDK exists yet (IMPLEMENTED: no Rust/Cargo in the repo; see COORDINATION.md). Today the protocol is implemented in TypeScript inside `packages/federation` (envelope, protocol signatures) and `packages/security` (JCS, Ed25519, did:key). The app-side integration point is the **ProtocolPort** in `packages/protocol-port` (IMPLEMENTED in the package, committed since `53aef2c`; one adapter, `legacy-ts`; no app imports it yet; PROPOSED as the permanent seam, layer 3). App services live in the layered packages (`packages/*`, layers 0 to 4 as defined in `tools/deps/deps.mjs` `LAYERS`), and the UI is `apps/pwa`. Layers are enforced by `tools/deps/deps.mjs`: a package may import only lower layers, and cross-module imports go through `index.ts`.

Actual layer map (IMPLEMENTED, from `tools/deps/deps.mjs` at HEAD):

- L0 `kernel`
- L1 `security`, `privacy`, `platform`, `i18n`, `governance`
- L2 `identity`, `commerce`, `discovery`, `comms`, `notify`, `moderation`, `federation`
- L3 `bazaar`, `mutiny`, `services`, `auctions`, `rentals`, `blindmatch`, `protocol-port` (`tools/deps/deps.mjs:14`, present at HEAD)
- L4 `vault` (composition root for the browser vault runtime)

The ADR-0016 text names a relay app (the "relay app" in its wording). No such app directory exists in the repo (PROPOSED or not yet built; relay code today is in `packages/*` plus the kernel `http` adapter). The app layer is `apps/demo`, `apps/pwa`.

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
