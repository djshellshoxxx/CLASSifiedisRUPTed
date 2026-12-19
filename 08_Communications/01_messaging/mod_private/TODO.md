# TODO — F08.S01.M01 Private messages

**Status:** IN PROGRESS — core envelope schema, key commitment (HMAC-SHA256), sealed-sender wrapper validation, mailbox put replay/dedupe/quota/expiry guards, receipt verification, per-device chain check, and aggregate sync-state derivation implemented in `packages/comms/src/messaging/private` (7/7 tests passing); X25519 key wrapping, relay storage/HTTP, RFC 9421 request verification, outbox, and UI remain pending.

- [x] Define ownership and directory contract.
- [x] Specify all ten processes (module.spec.yaml).
- [x] Validate cross-module contracts (spec:check).
- [ ] Implement in `packages/comms/src/messaging/private` (core envelope/wrapper/receipt/guard slice complete; encryption/transport/outbox/UI pending).
- [ ] Tests for every requirement pass (tools/trace).
