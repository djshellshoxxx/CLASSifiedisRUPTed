# BlindMatch local view — continuation handoff

## December 1, 2026 — live owner blocks

[PR #186](https://github.com/djshellshoxxx/CLASSifiedisRUPTed/pull/186) merged as `0d29b8df3a897688d8cccba08c19d82525ded868` after Alpha and CLI passed on `d67374891bdb16ea5538687a96a70c0b48f47120`. Its main tree `8953172e6e7d72bbd110644b68272347c371c6c9` exactly matches the qualified tree. The earlier checkpoint below describes that integration.

The next product commit on that main is `f29aa75e0231cd04659c1e46839c80c832a5938e`, tree `e16b00ed59ca5afda510d7b6bcbfdea29592267d`. The coordinator reused `fix/blindmatch-local-admission` for the live owner-block change. A newly blocked seller previously remained visible while a workspace action was queued. The private view now clears its results synchronously when the block field changes, cancels any pending match, and reads the current validated list before returning a fresh match. Malformed entries withhold results and a corrected field permits an explicit retry. The production gate remains disabled.

Runtime ownership is limited to the block-field reader and invalidation in `apps/pwa/src/barter.ts` and its BlindMatch wiring in `apps/pwa/src/main.ts`. Regressions are in `tests/integration/matching-worker.test.ts` and `tests/browser/blindmatch-ui.spec.ts`. The baseline native test reproduced the stale seller reference. The changed product tree passed 1,164/1,164 domain assertions, all 15 Chromium BlindMatch journeys, TypeScript and build. Independent review exercised 36 focused assertions and rehearsed merging the shared main.ts with #184 without conflict. Other workers retain ownership of the broader barter and Pages changes.

The same [PR #187](https://github.com/djshellshoxxx/CLASSifiedisRUPTed/pull/187) also corrects keyboard focus in the private editor. The combined product commit is `b50a9aded0aa97f3703323818a2d14b0a168fe3b`, tree `c713479168a99cabd033abcdc004a3b72d199841`. With two saved intents, keyboard Run on the second previously left focus on the page body and Tab selected the first intent. Save and Run now focus the affected intent heading or the localized rejection alert when the initiating keyboard action still owns focus. Intervening navigation, pointer input, page blur or view revocation relinquishes it. Changes are in `apps/pwa/src/blindmatch.ts` and its browser journey. Fifteen targeted native tests passed across Chromium, Firefox and WebKit. A Chromium axe audit at 320 × 720 covered 32 combinations of editor state and locale, with zero reported violations; 72 accessible-name checks passed. Human screen-reader qualification remains open.

**Successor assignment.** In https://github.com/djshellshoxxx/CLASSifiedisRUPTed, resolve the current PR for the branch above. Verify its base, head, reviews and Alpha/CLI results, merge with the expected head when eligible, then verify the resulting main tree. Reuse this handoff. Test with `corepack pnpm exec vitest run blindmatch matching-worker barter-want-intent`, `corepack pnpm exec playwright test 'blindmatch-(ui|foundation)\.spec\.ts' --trace off`, `corepack pnpm typecheck` and `corepack pnpm build`. Next qualify BM-T11 on actual Android/iOS hardware at 128 signed listings, including cancellation, latency and memory, and BM-T12 using a screen reader. Desktop Back tests recreated the unlocked page and verified fresh opt-in, empty private UI and zero automatic matches; an actual BFCache restoration of that view remains unverified. BM-C needs a separately reviewed subject, retention and revocation contract compatible with owner erasure before implementing cross-party disclosure. Do not register an intent as a retained shared consent subject.


## December 1, 2026 — current integration checkpoint

Repository: [CLASSifiedisRUPTed](https://github.com/djshellshoxxx/CLASSifiedisRUPTed). Base main `7a01f8296148371773478afaeea613d4b1a14d9f`. Continue on [PR #186](https://github.com/djshellshoxxx/CLASSifiedisRUPTed/pull/186), branch `fix/blindmatch-local-admission`. The code and test head is `39eb034df59adae984af7239ce8c131bac3ccc4a`, tree `d694df788a5dd351d91cc9e887271a12e8c35240`; this handoff follows it. Check the live PR for the integration receipt.

* Private intent access requires literal session approval. Local matching requires a usable configured block list and compares intent and listing expiry at the same time after reading policy. Owned paths: `packages/blindmatch/src/intents/local/`, `packages/blindmatch/src/local_matching/session/` and their intent/session tests.
* The authenticated candidate adapter compares snapshots one row at a time. All 128 real signed synthetic listings passed through discovery retention, authentication and matching with the expected references. An addition between reads invalidates the snapshot. See `apps/pwa/src/blindmatch-candidates.ts` and `tests/integration/blindmatch-candidates.test.ts`.
* The private editor rejects Unicode currency aliases, returns focus after keyboard edit cancellation and refreshes saved revisions after cancelling an in-flight activation. The user can run a fresh match before the old acknowledgement returns. See `apps/pwa/src/blindmatch.ts`, `tests/integration/blindmatch-form.test.ts` and `tests/browser/blindmatch-ui.spec.ts`.
* Final product tree: 1,163/1,163 domain assertions passed. The independent focused run passed 91/91 and all 42 BlindMatch browser journeys passed across Chromium 158, Firefox 157 and WebKit 27.2 WPE. Typecheck and production build passed. The earlier admission pass also ran 27 tooling and 53 CLI tests. The cancellation regression first failed with an active intent at revision 2 and an editor attempting revision 1. A source reviewer found no blocker. GitHub reviews and hosted gate results are recorded separately on the PR.
* Desktop Chromium 158 reopened an encrypted IndexedDB vault containing 128 signed synthetic listings. A single first match returned all 128 expected references in 204.1 ms end to end (194.0 ms in the adapter). Cancellation at signature 64 settled in 0.5 ms, returned no items and did not start signature 65. An explicit retry returned all 128 in 48.9 ms. These single-run observations establish neither memory bounds nor physical-device or screen-reader acceptance.
* The historical spec, local foundation, editor, lifecycle and localization branches have no unique product work to port. The old macOS branch only adds superseded diagnostic CI. The #184 consolidation, #185 Pages demo, and the shared LocalBazaar/LocalMutiny sources remain separately owned. The default launch gate remains false.

**Executable successor.** In the repository above, fetch current main and #186, compare their trees with the pinned code head, and use the existing PR for all corrections. Inspect the latest Alpha and CLI runs, job logs and required reviews. Run `corepack pnpm install --frozen-lockfile`, `corepack pnpm typecheck`, `corepack pnpm exec vitest run blindmatch`, `corepack pnpm exec playwright test 'blindmatch-(ui|foundation)\.spec\.ts' --trace off`, and `corepack pnpm build`. Require current-target CI, merge ordinarily with the expected head and verify ancestry on main. Once integrated, the next BM-T11/T12 qualification is the supported physical-device 128-candidate cancellation/latency run and manual screen-reader editor workflow. Record actual device, engine, workload, latency, memory and cancellation outcome. Keep activation gated; external disclosure needs its own erasure-compatible consent contract. Update this same handoff with verified results and the next source-pinned assignment.


Date: 2026-11-27. Branch: `codex/blindmatch-local-ui-20261127`.
Inspected main: `2ee8b924a71338617d6166679f3d33282ea17789`.
This candidate preserves #169 `9543224da6da794a2a0b9b923cc4ea718263c58b` and
#168 `f9e247f3285e5595aa2a619e73dfa7430c418d13` in ancestry. Their refs and the
separately owned storage sequence #162–#167 are unchanged. The [analysis](ANALYSIS.md)
records the unfinished-work census and source-specific earlier evidence.

## Delivered implementation

The private view supports session opt-in, draft creation/editing, exact price
filters, explicit activation/matching, pause, cancellation and confirmed erasure.
It reuses the encrypted intent store and sixteen-codec recovery registry. Saved
active intents never run automatically on view/vault reopen. Native date input
normalization preserves an unchanged expiry's subsecond precision.

The local candidate adapter verifies canonical keys, real signatures and
author/subject/revision/projection/fork binding, then rejects a changed second
snapshot. Its input contains only an abort signal and fixed limit, never private
criteria or intent IDs. It has no network, write or logging port. **More than 128
total retained rows**, including withdrawn/conflicted records, rejects the entire
load. This bounds admission/signature work, not whole-vault decryption cost.
Results are minimal public references to a verified local snapshot, not current
global availability, contact permission, consent, reservations or trade authority.

View generation, operation identity and row-render generation guard every
asynchronous completion. Disable, lock, replacement and destroy revoke the view
before cancellation and clear private forms/cards/results. Policy or listing
refresh invalidates pending matching even while activation/read is awaiting.
The main action handler excludes BlindMatch buttons so unrelated work cannot
disable Cancel or overwrite the component's button state. Cancellation and late
errors do not claim rollback of writes that may already have committed.

Local erasure retains no identifying event, hash, tombstone, request or completion
history. Independent backups, peer copies and physical storage remnants are
outside this operation; account/profile/item/media/derivative erasure is separate.

## Activation and acceptance boundaries

Production keeps literal `ENABLE_LOCAL_BLINDMATCH_PREVIEW = false`, with no URL,
local-storage or runtime override. F19 stays `FUTURE`. The native test fixture
mounts the real component/vault/adapter through same-origin parser-loaded HTML
under the production CSP. It is component qualification, not public activation.

Browser acceptance covers actual production vault unlock with the gate off,
keyboard opt-in/matching, adjacent 18-digit prices, encrypted native persistence,
save/edit/pause/erase/reopen, unsaved-form clearing, 320/375-pixel layouts, and
delayed results after cancel/disable/lock/account replacement. All material is
synthetic. No real keys, funds, provider or confidential protocol is introduced.

The prior #169 Firefox failure remains preserved. Parser loading follows normal
production script loading without weakening CSP. Dependency code includes a
guarded evaluation-capability probe, so source inspection does not prove the
original failure's sole cause. Native execution is the repair gate.

Local browser downloads returned HTTP 403; the system Chromium launcher targeted
a missing executable and exited before assertions. Bundling/discovery is not a
browser pass. Hosted Chromium/Firefox/WebKit execution remains required.

## Review and continuation

Independent runtime review found the global button-ownership issue; integration
fixed it. Independent browser-source review prompted unsaved-canary clearing and
complete selected-filter assertions. The view worker corrected native expiry
normalization. No source review is a submitted GitHub approval or cryptographic
certification. The landscape reviewer approved the gated runtime after inspecting
the button selector fix. The UI author separately reviewed browser fixture/oracle
source and did not self-approve their implementation.

Finish source-specific hosted gates, merge ordinarily,
then verify the actual main-push checks. Real-device resource/latency/cancellation,
manual screen-reader/accessibility, localization and explicit activation review
remain open. Continue cross-domain erasure and consent/disclosure as separate
milestones; confidential matching needs a separately reviewed protocol. Storage
#162–#166 retains its own serial integration process. No release, deployment,
force push or branch deletion is part of this continuation.

## Local verification receipt

Runtime/test candidate: `c361c650` (documentation closeout follows). Full domain
execution began at `8be21259`; subsequent edits affected documentation, browser
acceptance and the main button selector, not domain source or domain tests.
TypeScript and build were verified after the selector change. The final PR must
still pass its own exact-source hosted gates.

| Check | Observed result |
|---|---|
| Full domain/integration suite | **1,100/1,100 passed**, zero failed or pending; JSON report `test-results/domain.json`. |
| Canonical specifications | 150/150 modules, zero errors/warnings. |
| Dependency / generated registry | Passed: 19 features, 150 modules, 568 edges. |
| TypeScript / setup / production build | Passed. |
| CLI / tooling | 46/46 CLI and 27/27 tooling tests passed. |
| Independent Python money reference | 331 vectors passed. |
| Money bundle budget | 2,355 gzip bytes; budget 12,288 bytes. |
| Browser discovery | 99 journeys in seven files, across Chromium/Firefox/WebKit. **Discovery is not execution.** |
| Native local execution | Environment-blocked as described above; no native pass claimed. |
| Execution-backed requirement trace | 487/4,570 requirements covered; 152 gaps in implemented MVP modules. Generated counts are not a product completion percentage. |

Focused foundation, form and adapter counts are included within the full 1,100,
not additional assertions. The matcher also includes bounded independent-oracle
property cases. Real mobile devices and manual accessibility were not executed.
Actual hosted runs and merge identities belong to the integration PR after
observation; a parent result cannot qualify a changed candidate.

## Hosted browser diagnosis

The first published candidate passed all 1,100 domain assertions and the six
CLI platform jobs, but Alpha run `45983924162` was cancelled with ten UI failure
markers before its final browser report. The job now prints each failure as it
happens and allows 30 minutes for the expanded serial suite; per-test limits,
zero retries, all three engines, assertions and CSP remain unchanged.

Focused Linux diagnostic `45988430917` identified Playwright rejecting
`2026-11-28T12:00:00` at the native `datetime-local` fill before save. The fixture
now supplies the control's normalized minute representation and explicitly
asserts the same canonical UTC expiry after save and edit. This repairs test
input, not production parsing or the activation gate. The temporary PR diagnostic
workflow is removed. Full final-source browser and main-push qualification still
belong to the integration PR's observed receipts.
