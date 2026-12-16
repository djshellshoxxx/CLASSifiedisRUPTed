# Architecture diagrams

Every diagram says which parts are IMPLEMENTED and which are PROPOSED. Repo paths were checked on 2026-12-16. Where a step was not read in this pass, the diagram says UNVERIFIED.

Sources read for these diagrams: `apps/pwa/src/barter.ts`, `apps/pwa/src/publication-backup.ts`, `packages/federation/src/envelope.ts` (read at branch HEAD; line numbers in the cited files may move), `packages/federation/src/protocol/signatures/envelope.ts` (by grep and the protocol-port README), `packages/protocol-port/README.md`, `tools/deps/deps.mjs`.

## (a) Layered architecture: IMPLEMENTED vs PROPOSED

Solid nodes are IMPLEMENTED. Dashed nodes are PROPOSED or absent.

```mermaid
flowchart TB
  subgraph UI["UI (IMPLEMENTED)"]
    PWA["apps/pwa: installable PWA"]
    DEMO["apps/demo"]
  end
  subgraph L4["L4 (IMPLEMENTED)"]
    VAULT["vault: browser vault runtime"]
  end
  subgraph L3["L3 services (IMPLEMENTED)"]
    L3P["bazaar, mutiny, services, auctions, rentals, blindmatch"]
  end
  subgraph ADAPT["Integration adapters"]
    PORT["protocol-port: ProtocolPort (IMPLEMENTED in the package; no app imports it yet)"]
    LEGACY["legacy-ts adapter (IMPLEMENTED, temporary)"]
    WASMAD["wasm-ts adapter (PROPOSED)"]
  end
  subgraph SDK["SDK"]
    RSDK["Rust SDK: NOT AVAILABLE (no repo, no crate)"]:::prop
    WASM["WASM build of SDK (PROPOSED)"]:::prop
  end
  subgraph L2["L2 (IMPLEMENTED)"]
    L2P["identity, commerce, discovery, comms, notify, moderation, federation"]
  end
  subgraph L1["L1 (IMPLEMENTED)"]
    L1P["security, privacy, platform, i18n, governance"]
  end
  subgraph L0["L0 (IMPLEMENTED)"]
    KERNEL["kernel"]
  end
  subgraph SPEC["Protocol spec (IMPLEMENTED as text)"]
    SPECT["planning/contracts CTR-*.md + planning/adr"]
  end
  RELAY["relay app (named in ADR-0016; not in repo)"]:::prop

  PWA --> VAULT --> L3P --> L2P --> L1P --> KERNEL
  PWA -. "PROPOSED: no app imports the port yet" .-> PORT
  PORT --> LEGACY --> L2P
  PORT -. "future" .-> WASMAD -.-> WASM -.-> RSDK
  RELAY -. "future" .-> L2P
  SPECT -. "specifies" .-> L2P
  classDef prop stroke-dasharray:5 5,fill:#fff,color:#555
```

Note: `protocol-port` is layer 3 in `tools/deps/deps.mjs` (line 14, at HEAD). It may import federation, security and kernel only, per its README. Mermaid was not rendered in this pass (no Mermaid CLI in the repo; UNVERIFIED that the `classDef` line renders). The dotted `PWA -.-> PORT` edge is PROPOSED: no file outside `packages/protocol-port` imports the port yet (IMPLEMENTED: grep; the only references are `tools/deps/deps.mjs` and the contracts tooling). The solid edges are IMPLEMENTED.

## (b) Module dependency: the actual LAYERS

Arrows show the allowed direction from `tools/deps/deps.mjs`: a package may import only packages in a strictly lower layer. This is the rule, enforced by `check()`. It is not a full list of real imports.

```mermaid
flowchart BT
  L0["L0: kernel"]
  L1["L1: security, privacy, platform, i18n, governance"]
  L2["L2: identity, commerce, discovery, comms, notify, moderation, federation"]
  L3["L3: bazaar, mutiny, services, auctions, rentals, blindmatch, protocol-port"]
  L4["L4: vault"]
  L1 -->|"lower only"| L0
  L2 -->|"lower only"| L1
  L3 -->|"lower only"| L2
  L4 -->|"lower only"| L3
  PP["protocol-port"] -.->|"README: deps"| FED["federation"]
  PP -.-> SEC["security"]
  PP -.-> KER["kernel"]
```

Enforced rules (IMPLEMENTED, `tools/deps/deps.mjs`): upward and same-layer `@classrup/*` imports are errors; cross-module relative imports must target `index.ts`; `node:` imports only in kernel and tests; a package with no layer entry fails. Not enforced: intra-package cycles, `apps/` imports (the walk is `packages/` only), and internal subpaths of `@classrup/<pkg>/<subpath>`.

## (c) Signed-file verify data flow

Three paths. The user imports a signed JSON file (barter.ts labels the import: want, proposal, consent, reservation, reservation release or withdrawal). The file is checked before anything is stored.

```mermaid
flowchart LR
  FILE["user-chosen signed JSON file"] --> IMP["barter.ts import handler"]
  IMP --> CALL{"which verify?"}

  CALL -->|"A: legacy (today)"| LEG["federation verifyEnvelope (envelope.ts)"]
  LEG --> LP1["parse via strictCanonicalJson (size, depth, Unicode)"]
  LP1 --> LP2["shape: exact keys, v=1, type regex, cid hex, did author, createdAt, seq, prev, sig 64 B"]
  LP2 --> LP3["expectedType / expectedAuthor / window (5 min future skew, maxAgeMs)"]
  LP3 --> LP4["recompute cid: sha256Hex(JCS minus cid,sig) (hex)"]
  LP4 --> LP5["Ed25519: strict sync + async at HEAD ca5ac47 (WebCrypto at 7cfcb9e, pre-fix)"]
  LP5 --> LOUT["VerifiedEnvelope (frozen) or Error text"]

  CALL -->|"B: protocol envelope (candidate)"| PRO["federation verifyProtocolEnvelope (protocol/signatures/envelope.ts)"]
  PRO --> PR1["strict parse, limits 262144 B, depth 32, ext rules"]
  PR1 --> PR2["v, structure, author did, signerKey, sig format"]
  PR2 --> PR3["cidOf: base64url sha256 (43 chars)"]
  PR3 --> PR4["Ed25519 strict (security primitives)"]
  PR4 --> POUT["signed result or FED_SIGNATURE_INVALID etc."]

  CALL -->|"C: ProtocolPort (PROPOSED seam)"| PORT["ProtocolPort.verifyEnvelope(raw)"]
  PORT --> AD["adapter: legacy-ts today, wasm-ts later"]
  AD --> PRO
  AD -.->|"PORT_* code map"| PCODE["PortResult: ok or error.code"]

  LOUT --> VAL["validatePublicationRecord / mutiny statement handling (bazaar, mutiny)"]
  VAL --> STORE["store in vault (IndexedDB), keyed by envelope.cid"]
```

Notes:
- The legacy path (A) is what `apps/pwa/src/barter.ts`, `publication-backup.ts`, `barter-runtime.ts`, `blindmatch-candidates.ts`, `main.ts` and `retained-backup.ts` call today (IMPLEMENTED: imports and `validatePublicationRecord(input, verifyEnvelope)` in publication-backup).
- Path B is exported from the federation index (`signProtocolEnvelope`, `verifyProtocolEnvelope`, `cidOf`) but no PWA file calls it (IMPLEMENTED: grep).
- Path C is WIP in HEAD with uncommitted edits (IMPLEMENTED) and only `legacy-ts` is registered.
- Store keying: publication backups key records by the legacy hex CID (IR-002).

## (d) Trust boundaries

Dashed lines are trust boundaries. Everything inside the browser origin is trusted only as far as the local principal. Anything crossing a boundary is verified or treated as a claim.

```mermaid
flowchart TB
  subgraph ORIGIN["Browser origin (PWA)"]
    UI2["UI: apps/pwa main.ts, barter.ts"]
    WK["matching worker: matching-worker.ts (same origin)"]
    VAULT2[("vault: IndexedDB, one per principal")]
    UI2 -->|"typed messages: matching-worker-protocol.ts"| WK
    UI2 --> VAULT2
  end
  FILEIN["signed file import (user-supplied, untrusted)"] -.->|"boundary 1: verify before use"| UI2
  RELAY2["relay (optional; never authoritative for records)"] -.->|"boundary 2: relay relays, vault decides"| UI2
  PEER["peer vault (other principal; statements only)"] -.->|"boundary 3: signed statements, verified and role-checked"| UI2
  ENV["CSP: default-src none; script-src self (index.html L8)"] -.->|"boundary 4: page policy"| UI2
```

Boundary rules (from ADR-0016, IMPLEMENTED as text): vault policy accepts incoming statements only from authorized keys (boundary 3); relay policy governs only the relay's own resources (boundary 2); stopping a relay leaves records intact and marks delivery unknown or pending. The worker boundary (matching) is a same-origin message channel; whether it validates messages is UNVERIFIED beyond the protocol file.

## (e) Error and recovery flow for verify failure

```mermaid
flowchart TD
  START["verify(raw)"] --> PARSE{"parse + shape ok?"}
  PARSE -->|no| E1["reject: Error text (legacy) / PORT_NOT_CANONICAL, PORT_ENVELOPE_INVALID, PORT_LIMIT_EXCEEDED or PORT_EXT_REJECTED (port)"]
  PARSE -->|yes| WIN{"type, author, window ok?"}
  WIN -->|no| E2["reject: wrong type / unauthorized author / outside validity window"]
  WIN -->|yes| CID{"cid recomputes?"}
  CID -->|no| E3["reject: CID mismatch (PORT_CID_MISMATCH on port path)"]
  CID -->|yes| SIG{"Ed25519 strict verify ok?"}
  SIG -->|no| E4["reject: Invalid signature (legacy) / PORT_SIGNATURE_INVALID"]
  SIG -->|yes| OK["VerifiedEnvelope: store and validate"]
  E1 --> UIERR["user message via barter action() (UNVERIFIED: exact handler)"]
  E2 --> UIERR
  E3 --> UIERR
  E4 --> UIERR
  UIERR --> NOSTORE["nothing stored: verify precedes store (publication-backup validate hook)"]
  OK --> FROZEN{"later conflict?"}
  FROZEN -->|"fork_detected / conflicting_promise / reservation_expired ..."| FZ["coordination frozen (barter.ts frozenExplanation)"]
  FZ --> RENEG["explicit renegotiation; no automatic winner (ADR-0016 section 5)"]
```

Recovery:
- A rejected file should change no local state. The publication codec wires verification into its `validate` hook (IMPLEMENTED: `publication-backup.ts`). That the store step runs only after `validate` succeeds is UNVERIFIED (the `backupCodec` internals were not read).
- The import error reaches the user as text. Whether a rejected file is quarantined is UNVERIFIED (not found in this pass).
- Frozen coordinations have explicit reasons, listed in `barter.ts` (`restore_requires_review`, `reservation_expired`, `local_reservation_lost`, `reservation_released`, `conflicting_promise`, `fork_detected`). No automatic resolution.
- Error codes differ by path (IR-004): the legacy path returns free text. This is the reason a UI cannot yet tell a signature failure from a CID failure.

## IP boundary note (owner decision required)

- IMPLEMENTED: there is no `LICENSE` file in the repo root (`ls LICENSE*` returns nothing on 2026-12-16).
- UNVERIFIED: recon found no proprietary-parser boundary doc. Worker D did not re-search for one.
- No licence text, licence choice or IP claim is proposed here. The repo owner decides, and this folder records the decision when it is made.
- Relevance to the protocol: a future SDK (Rust or WASM) that is licensed differently from the app needs that decision first (SDK_INTEGRATION.md open questions).
