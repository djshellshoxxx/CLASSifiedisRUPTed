# TODO — F07.S01.M03 Account recovery

**Status:** IN PROGRESS — core kit-core parameter/checksum validation, 72h/7d recovery window enforcement, root-signed notice and active-device dispute verification, backoff policy, and `CTR-ID-001:ID-8` hourly public UUIDv7 helpers implemented in `packages/identity/src/accounts/recovery` (6/6 tests passing); 24-word BIP-39 mnemonic/checksum, printable QR sheet, kernel commands, and relay/peer propagation remain pending.

- [x] Define ownership and directory contract.
- [x] Specify all ten processes (module.spec.yaml).
- [x] Validate cross-module contracts (spec:check).
- [ ] Implement in `packages/identity/src/accounts/recovery` (core validation/window/statement/backoff/ID-8 slice complete; mnemonic/QR/commands/UI pending).
- [ ] Tests for every requirement pass (tools/trace).
