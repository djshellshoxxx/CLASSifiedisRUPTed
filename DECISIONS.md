# Unresolved decisions and recommended defaults

All entries resolved by ADRs on 2026-11-04. New open questions are added below with status OPEN.

| ID | Decision | Recommended default | Status |
|---|---|---|---|
| D01 | Federated record protocol | Versioned signed envelopes and explicit opt-in; evaluate standards | ACCEPTED — [ADR-0004](planning/adr/ADR-0004.md) |
| D02 | Cycle optimizer | Bounded deterministic graph search with explicit constraints | ACCEPTED — [ADR-0005](planning/adr/ADR-0005.md) |
| D03 | Mixed currency valuation | Pinned quotes, integer minor units and expiry | ACCEPTED — [ADR-0006](planning/adr/ADR-0006.md) |
| D04 | Partial barter execution | Explicit per-party attestations and compensating recovery; no atomic real-world guarantee | ACCEPTED — [ADR-0007](planning/adr/ADR-0007.md) |
| D05 | Geoprivacy | Coarse public regions and user-initiated precision disclosure | ACCEPTED — [ADR-0008](planning/adr/ADR-0008.md) |
| D06 | Receipts | Signed statements only; external verification separate | ACCEPTED — [ADR-0009](planning/adr/ADR-0009.md) |
| D07 | Retention | Minimal per-category defaults with legal-hold exceptions | ACCEPTED — [ADR-0010](planning/adr/ADR-0010.md) |
| D08 | PWA offline writes | Local pending queue until authenticated relay acknowledgment | ACCEPTED — [ADR-0011](planning/adr/ADR-0011.md) |
| D09 | Rentals/deposits | No platform custody; external/direct arrangement evidence | ACCEPTED — [ADR-0012](planning/adr/ADR-0012.md) |
| D10 | Auth and portability | User-controlled keys with documented recovery and rotation | ACCEPTED — [ADR-0013](planning/adr/ADR-0013.md) |
| OD-34 / KD-56 | Top-level own `__proto__` envelope member (2026-12-19) | Reject top-level own `__proto__` everywhere (Option B) | PARTIAL — TS adopted OD-34 Option B on `main` (PR #215, `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE` / `reason: 'reserved_member'`); Rust SDK default pending owner ratification (`proto-top-level-*` annotated `non_reproducible`) |
