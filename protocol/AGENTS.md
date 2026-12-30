# AGENTS.md — ClassRupted Protocol & Conformance (`protocol/`)

Scoped engineering instructions for `protocol/`. Read root [AGENTS.md](../AGENTS.md) and persistent state [docs/protocol/ENGINEERING_STATE.md](../docs/protocol/ENGINEERING_STATE.md).

## Source-of-Truth Hierarchy

1. **Normative specs (`protocol/specifications/`):** `CR-PROTO-0001..0008` (`0.1.0-draft`), `CR-PROTO-0003-annex-informative.md`, `IP-BOUNDARY.md` (`CRP-IP-001..012`), `OWNER-DECISIONS.md` (`OD-01..OD-37`).
2. **Machine-readable schemas (`protocol/schemas/`):** 9 Draft 2020-12 JSON Schemas, `error-codes.json` (single error catalogue, drift-tested by Rust), `third-party-inventory.json` (`CRP-IP-010`).
3. **Executable truth (`protocol/test-vectors/`):** 17 vector files indexed by `manifest.json` (SHA-256, bytes, case counts, `specRefs`, `synthetic: true`), plus `sdk/rust/crates/classrupted-audit/tests/vectors/audit-evidence-v1.json` for offline audit verification.
4. **Conformance & clean-room (`protocol/conformance/`):** `ADAPTER-PROTOCOL.md` (JSON-Lines stdio protocol for `cr-conformance`), reference adapters (`ts-reference`, `wasm-node`, `wasm-browser`, `python-reference`), and blind reimplementations (`blind/`).
5. **State machines & diagrams:** `protocol/state-machines/` (checked by Python verifiers) and `protocol/diagrams/` (11 Mermaid `.mmd` files).

## Hard Rules

- **Never silently change semantics:** when TS oracle and spec diverge, preserve oracle parity in `Compat` / matching unless an owner decision (`OD-*`) closes in `DECISIONS.md`; record divergences as `KD-*`.
- **Synthetic fixtures only (`CRP-IP-009`):** never put real keys or binary artifacts under `protocol/`; keep LF line endings on all vector JSON files (`.gitattributes`).
- **Regenerate manifest on any vector change:** run `node protocol/tools/gen-manifest.mjs` and verify `bash protocol/tools/check-vector-drift.sh --regen`.
- **Staged owner-decision patches** live in `docs/development/cycles/20261219-rust-sdk-protocol-port/`; do not apply them unilaterally, and keep them cleanly applicable (`node --test tests/tooling/staged-patches.test.mjs`).

## Verification

```sh
bash protocol/tools/check-vector-drift.sh --regen
node protocol/tools/check-ip-boundary.mjs
corepack pnpm contracts:check
```
