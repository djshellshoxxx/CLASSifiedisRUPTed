# Slice 5 combined: relay, SDK, app and review fixes (December 24, 2026)

Branch `feat/slice5-combined`, draft PR #252. It includes #237 and #238 and
replaces #240 to #251. Nothing is merged.

## In the branch

- Relay server, signed relay batches in the SDK, offers and payments in the app.
- Review fixes. The serious one: statement signers were not bound to their
  author, so one participant could act as another.
- Full data export, audit pruning, backup age warning, sale hold renewal,
  pending tombstone caps, schema bounds and one `did:key` grammar.

## Checks CI runs beyond typecheck and vitest

Run these before pushing. Several have caught real breaks:

- `pnpm run test:pages` (the app served from a subfolder)
- `pnpm run test:tooling` and `node --test tests/cli/*.test.mjs`
- `pnpm registry:check`, `pnpm spec:check`, `pnpm run secrets:scan -- --all`
- `node packages/commerce/test/check_money_bundle.mjs` (12 KiB budget)

A new record type needs a backup codec in the app, or one stored record of that
type blocks every vault backup.

## Waiting on the owner

- Relay membership policy.
- OD-02: until the format cutover the app cannot use the relay.
- A release key for the currency snapshot.
- OD-09: unknown envelope members.
- The signed dispute statement does not cover author, type or case.
- F01.S03 caps a sale hold at 30 days and 20 renewals. Holds are now renewed
  while the deal lives, so the caps are not enforced.
- The other rows marked as owner decisions in the compliance matrix.

## Not done

- End to end encryption for private messaging (PRV-5, F08.S01.M01).
- Importer for exported bundles (IOX-2).
- Relay login endpoints (CAP-10).
- Firefox, WebKit, stress and security testing.
- A tombstone waiting for its target is not dropped when another author's record
  arrives at that id. It keeps counting against the caps for 180 days.
