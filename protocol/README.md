# ClassRupted protocol

Independently implementable protocol definition. Application (`packages/`, `apps/`) is one implementation among many.

| Dir | Content |
|---|---|
| `specifications/` | Normative human-readable specs (RFC 2119/8174), IP boundary, owner decisions |
| `schemas/` | JSON Schema 2020-12 + error-code catalog (machine-readable source of truth) |
| `state-machines/` | JSON state machines |
| `diagrams/` | Mermaid sources (each marked *implemented* or *proposed*) |
| `test-vectors/` | Language-neutral vectors + `manifest.json` (sha256, provenance) |
| `conformance/` | How to run conformance against any implementation; independent reference harnesses |
| `tools/` | Vector generators and drift checks (read-only use of app code) |

Rust SDK: `sdk/rust/` (see `sdk/rust/docs/ARCHITECTURE.md`).
