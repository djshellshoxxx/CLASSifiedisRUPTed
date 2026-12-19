# TODO — F07.S02.M01 Portable identity

**Status:** IN PROGRESS — core signing, verification, revocation union, fork/rollback, gap buffer, and recovery-hold slice implemented in `packages/identity/src/profiles/portable` (10/10 unit tests passing); kernel command/relay publish/GDPR port wiring and full requirement trace remain pending.

- [x] Define ownership and directory contract.
- [x] Specify all ten processes (module.spec.yaml).
- [x] Validate cross-module contracts (spec:check).
- [ ] Implement in `packages/identity/src/profiles/portable` (core statement/store/state-machine slice complete; command/relay/port composition pending).
- [ ] Tests for every requirement pass (tools/trace).
