# TODO — F08.S03.M01 Safe meetup guidance

**Status:** IN PROGRESS — core statements, L2 cell/address guards, commands/queries (`draft`, `sign`, `publish`, `retire`, `report`, `curator_list.update`, `suggest`, `set_trust`, `list_for_cell`, `curator_list.get`, `checklist`), and trust ranking implemented in `packages/comms/src/meetups/safe` (6/6 tests passing); RFC 9421 request auth, rate-limit port, F10 privacy ports, and UI remain pending.

- [x] Define ownership and directory contract.
- [x] Specify all ten processes (module.spec.yaml).
- [x] Validate cross-module contracts (spec:check).
- [ ] Implement in `packages/comms/src/meetups/safe` (core statement/command/query/ranking slice complete; relay auth/rate-limit/F10/UI wiring pending).
- [ ] Tests for every requirement pass (tools/trace).
