# ClassRupted protocol

Independently implementable protocol definition. Application (`packages/`, `apps/`) is one implementation among many.

| Dir | Content |
|---|---|
| `specifications/` | Normative human-readable specs (`CR-PROTO-0001..0008`, RFC 2119/8174), IP boundary (`IP-BOUNDARY.md`), owner decisions (`OWNER-DECISIONS.md`) |
| `schemas/` | JSON Schema 2020-12 contracts (`envelope`, `did-key`, `request-signature`, `error-response`, matching schemas), single error catalogue (`error-codes.json`), and third-party inventory (`third-party-inventory.json`, `CRP-IP-010`) |
| `state-machines/` | JSON state machines (`blindmatch-intent.json`, `mutiny-proposal.json`), structural checker (`check_state_machine.py`), and recorded TS trace verifier (`check_intent_trace.py`) |
| `diagrams/` | Mermaid 11 sources (11 diagrams, each marked *implemented* or *proposed*, covering envelopes, RFC 9421 request signatures, error recovery, trust boundaries, SDK architecture, and matching) |
| `test-vectors/` | Language-neutral vectors + `manifest.json` (sha256, provenance) |
| `conformance/` | Run conformance against any implementation (`README.md`, `ADAPTER-PROTOCOL.md`, `adapter-examples/`); `reference-python/` clean-room checkers; `blind/` spec-only reimplementations with `SPEC-GAPS.md` |
| `tools/` | Vector generators (`vectorgen/`), `check-vector-drift.sh`, `gen-manifest.mjs`, diagram parse check, WASI runners (read-only use of app code) |

Rust SDK: `sdk/rust/` (see `sdk/rust/docs/ARCHITECTURE.md`).
