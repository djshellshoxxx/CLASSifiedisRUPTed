# Handoff: IR-010 `publicKeyFromDid` small-order / non-canonical rejection (HELD, not integrated)

Status: implemented and tested on a worker branch, **held back** from this stack. The patch is
`IR-010-publicKeyFromDid-small-order.patch` (one 3-line production change + `did-key-strict.test.ts`,
author commit `62e8587`, applies on top of `53aef2c` + the W1 commits).

## Why it is held

The change is small, but it alters a protocol-visible outcome and breaks tests outside its scope. The
protocol owner should decide before it lands. The application mission does not set protocol behavior.

1. **Rejection code changes.** CTR-FED-001 FED-2: "Invalid signature => reject `FED_SIGNATURE_INVALID`".
   With the patch, an envelope whose `author` is a small-order or non-canonical did:key fails at
   DID decode (`Unsupported DID key point`) before verification, so the port reports
   `PORT_DID_UNSUPPORTED` instead of `PORT_SIGNATURE_INVALID`. Either mapping is defensible; the
   contract does not say which code a weak author key gets. Decision needed: IR-001 / IR-010.
2. **Fallout in 19 existing tests** (all still fail closed, but their expected code/message changes):
   federation `envelope.test.ts` (6), comms `consent.test.ts` (3), identity `identity.test.ts` (1),
   protocol-port conformance (5), differential (1), vectors (1), `tests/compat/protocol-divergence` (1),
   federation protocol signatures T23 (1).
3. **Scope is byte checks only.** Off-curve and mixed-order keys still decode (a torsion check costs
   about 1 ms per distinct DID and identity tests use fake keys such as `fill(7)`). The strict verifier
   remains the gate for those.

## Why it is not security-urgent

`ed25519VerifyStrict` already rejects small-order and mixed-order `A` and `R`, and the P1 forgery
(small-order `did:key`, `R=identity`, `S=0`) is closed by the strict verifier in PR #208 and in the
commerce snapshot fix in this stack. IR-010 removes the class at the decoder (defense in depth) and
makes consumers that read `author` without verifying safer.

## To land it

1. Protocol owner decides the code for a weak author key (FED-2 text or ADR note).
2. Apply the patch, update the 19 tests' expected code/message per the decision, re-run
   `contracts:check` and the targeted suites listed above.
3. Update the port's small-order vectors (`PORT_SIGNATURE_INVALID` vs `PORT_DID_UNSUPPORTED`) in
   `packages/protocol-port/src/vectors-*.ts` in the same change.

## Separate open item found by the same worker (IR-001 detail)

`ed25519VerifyStrictAsync` takes mixed-order `R` and off-curve `R` rejection from the platform engine
only; a mocked engine that returns `true` accepts both. Characterization is in the independent review
of the W1 branch. Recorded as `it.todo` in `ed25519-strict-negatives.test.ts`. Async-only callers:
`packages/security/src/cryptography/signatures/envelope.ts:804` and
`packages/federation/src/protocol/**/http-sig.ts:542`.
