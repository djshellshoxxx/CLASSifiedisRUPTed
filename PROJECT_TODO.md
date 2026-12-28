# Implementation work remaining

Current evidence: [project status](docs/status/PROJECT_STATUS.md), [generated feature inventory](docs/status/FEATURE_STATUS.md), and [protocol compliance report](docs/compliance/COMPLIANCE_REPORT.md). Specifications describe intended behavior; their presence does not establish implemented features.

## Current flagship work: BlindMatch

- [x] Implement the experimental local foundation: private intent lifecycle, owner/session guards, exact local filtering, erasure without identifying deletion history, and inactive backup restore. See [scope and remaining gates](packages/blindmatch/README.md).
- [x] Define F19 / PS-149 / PS-150 canonical module ownership and preserve the published broader [specification](docs/blindmatch/SPEC.md), [diagrams](docs/blindmatch/DIAGRAMS.md) and [roadmap](docs/blindmatch/ROADMAP.md), with the local privacy contract taking precedence.
- [x] Implement the bounded authenticated retained-public-candidate adapter; provenance and qualification receipts are recorded in [historical provenance](docs/archive/HISTORICAL_PROVENANCE.md). This does not establish combined browser or release qualification.
- [x] Implement the gated local editor/results UI, authenticated bounded discovery adapter and vault/view lifecycle cancellation (see [historical provenance](docs/archive/HISTORICAL_PROVENANCE.md); implementation is not activation approval).
- [ ] Complete current-source browser, real-device resource and manual accessibility qualification before activating F19. Production launch remains false.
- [ ] Qualify the unchanged-CSP browser harness in Chromium, Firefox and WebKit, then complete real mobile/manual accessibility acceptance. Keep production activation false until the relevant gates pass.
- [ ] Complete cross-domain erasure, consent/disclosure and identity/recovery composition as independent milestones.
- [ ] Select and independently qualify a confidential protocol before any cross-user confidential mode is available.

## Existing alpha and platform work

- [x] Specify the original 148 modules and resolve their strict specification errors/warnings; the two F19 modules bring the current canonical catalog to 150.
- [x] Consolidate the reviewed runnable alpha and expose retained-listing search, local barter inbox, and draft/unpublished editing on PR #37.
- [x] Qualify and merge consolidated alpha PR #37 after successful Alpha verification and six CLI platform jobs.
- [x] Qualify and merge encrypted domain persistence, migration and tamper detection through PR #38.
- [x] Qualify and integrate owner listing history PR #39; preserve unfinished published-edit and offer-reconfirmation work below.
- [x] Implement owner closure, signed expiry, bounded unlocked-vault maintenance, and verified withdrawal re-download; final-source browser CI passed; purge and full retention remain pending.
- [x] Implement session idle/hidden lock, local unlock backoff and stale-result/export guards; canonical device/session recovery remains pending.
- [x] Implement exact-money arithmetic and signed-consent foundations with fresh independent review.
- [x] Implement encrypted coarse-location preferences, optional one-shot GPS snapping, and explicit listing/search copies.
- [x] Move signed barter admission and matching to a cancellable background worker with offline asset packaging.
- [x] Implement an opt-in currency registry with authenticated snapshot admission and immutable currency bindings.
- [ ] Supply an authenticated release snapshot and canonical vault/usage adapters before enabling registry-backed commerce in the PWA.
- [ ] Qualify money performance on its specified target; wire consent adapters, wording UI, backup validation and quarantine before enabling it in the PWA.
- [ ] Complete remaining encrypted-storage load/rotation/recovery contracts after the implemented row-encryption and migration slice.
- [ ] Finish canonical identity/device rotation, revocation and recovery contracts.
- [x] Implement vault-local domain editing of published listings: no signing, material-change revisions/events, and fail-closed refusal under holds or from expiry.
- [x] Expose vault-local published editing, **Publish changes**, and material-change buyer offer reconfirmation UI (`bazaar.offer.reconfirm`, `PS-011-04.R03`) in the PWA.
- [ ] Complete kind-specific terms, quantity/variant inventory and media workflows.
- [ ] Complete purchase-offer, negotiation, payment-claim, settlement-evidence and receipt workflows; the existing signed-file composition is not proof of end-to-end settlement.
- [ ] Qualify and enforce the marketplace exchange export/import bounds (500 statements, 2 MiB), preserving signed statement contents, withdrawal-before-replacement order, explicit delivery, retry and saved-offer recovery. Cover partial/out-of-order receipt, lock/reopen and all required browser engines; do not relax import limits or silently truncate files.
- [ ] Finish barter matching profiles, execution, handover and recovery beyond signed coordination evidence.
- [ ] Implement private messaging, consent capture/revocation and safe-meetup workflows.
- [ ] Finish canonical federation streams, relay delivery, import preflight and recovery compatibility.
- [ ] Complete governance/moderation application wiring, notification channels, retention/deletion/export and remaining specified operations.
- [ ] Implement services, auctions, rentals and reputation workflows.
- [ ] Reconcile historical security findings with runtime controls and negative tests; none are closed solely by preserving their reports.
- [ ] Complete requirement-level acceptance, fuzz/security testing and manual accessibility qualification.

The generated inventory measures source paths, interfaces and passing mapped tests; it is not a completion percentage or evidence that all requirements in those modules are met. Continue from current `main`, [AGENTS.md](AGENTS.md), and the [comprehensive consolidation record](docs/development/BRANCH_CONSOLIDATION.md), using the prioritized [remaining-work register](docs/development/REMAINING_WORK.md). Historical parallel-integration checkpoints (`bdd2971`, PR #42) are summarized in [historical provenance](docs/archive/HISTORICAL_PROVENANCE.md). Neither earlier checkpoints nor the current consolidation establish full-product completion.
