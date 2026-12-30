# apps/pwa — Application Engineering Guide & Inventory

Compact entry point for `apps/pwa` and `apps/demo`. Read root [AGENTS.md](../../AGENTS.md) first. Own application files (`apps/pwa/**`, `apps/demo/**`, PWA i18n catalogs in `packages/i18n/messages/*.json`, and PWA tests); coordinate SDK/protocol work (`sdk/rust/**`, `protocol/**`, `packages/protocol-port/**`, `packages/federation/**`, `packages/security/**`) with the SDK & protocol session.

## 1. Entry Points & Code-Split Boundary (`OBS-5`)

- **Shell boot**: [`apps/pwa/index.html`](index.html) -> [`apps/pwa/src/main.ts`](src/main.ts) (initial chunk; keep free of heavy domain packages).
- **Post-unlock lazy barrel**: [`apps/pwa/src/domain.ts`](src/domain.ts) dynamically imported by `main.ts` on first unlock/restore.
- **Data export lazy chunk**: [`apps/pwa/src/data-export.ts`](src/data-export.ts) dynamically imported on export click.
- **Dedicated matching worker**: [`apps/pwa/src/matching-worker.ts`](src/matching-worker.ts) (`matching-worker.js`), driven via [`matching-worker-client.ts`](src/matching-worker-client.ts) + [`matching-worker-protocol.ts`](src/matching-worker-protocol.ts).
- **Offline cache**: [`apps/pwa/public/sw.js`](public/sw.js) allowlists static public assets + build-injected chunk list (`tools/cli/classrup.mjs`, `tools/pages/package.mjs`).
- **Pages demo**: [`apps/demo/index.html`](../demo/index.html) + [`apps/demo/styles.css`](../demo/styles.css) + [`apps/demo/icon.svg`](../demo/icon.svg) (static landing page linking to `./app/`).

## 2. Component & Module Map (`apps/pwa/src/`)

| Area | Files | Responsibility |
|---|---|---|
| **Shell & shared UI** | `main.ts`, `domain.ts`, `ui-dom.ts`, `ui-text.ts`, `ui-error.ts`, `confirm-dialog.ts`, `loading.ts`, `passphrase-reveal.ts`, `publish-warning.ts`, `action-queue.ts`, `vault-session.ts` | Boot, unlock/lock/auto-lock, download fallback, shared DOM/money/file helpers, localized errors, FIFO session-scoped action queue |
| **Bus & maintenance** | `app-bus.ts`, `maintenance.ts`, `search-rate-limit.ts`, `listing-maintenance.ts`, `listing-list.ts` | Capability-checked vault bus, audit pruning, read-only `pwa.maintenance.due` sweep gate, PRV-2 proximity search rate limit |
| **Listings & discovery** | `listing-editor.ts`, `listing-closure.ts`, `listing-history.ts`, `peer-search.ts`, `location-preferences.ts` | Local draft/published edits, closure + withdrawal download, paginated revision history, peer search filters, coarse geohash preferences |
| **Offers, deals & payments** | `market.ts`, `market-runtime.ts`, `market-statements.ts`, `market-currency.ts`, `market-backup.ts` | Purchase offers, material-change reconfirmation (`PS-011-04.R03`), counter-offers, noncustodial deals/claims/disputes, signed statement chains |
| **Barter & matching** | `barter.ts`, `barter-runtime.ts`, `matching-worker.ts`, `matching-worker-client.ts`, `matching-worker-protocol.ts` | Wants, worker-isolated cycle discovery, proposals/consents/holds, recovery mode |
| **Notifications** | `notifications.ts`, `notification-delivery.ts` | Local text-only inbox, preference toggles, outbox drain (`notify.*`, `bazaar.*`, `commerce.*`) |
| **Backup & export** | `backup-codecs.ts`, `backup-coverage.ts`, `backup-age.ts`, `archive-backup.ts`, `publication-backup.ts`, `retained-backup.ts`, `data-export.ts`, `import-json.ts` | Production encrypted backup codecs, coverage inspection, 30d age warning, signed `classrup-export/v1` export, strict JSON import (`DIV-12`) |
| **Protocol seam** | `protocol.ts` (live `alpha-hex-cid`), `protocol-port-wire.ts`, `protocol-verify.ts` (both staged for `OD-02`) | Live envelope verification seam (`publication-backup`, `retained-backup`, `blindmatch-candidates`); staged `ProtocolPort` / WASM verifier isolated from prod bundle |
| **BlindMatch (gated)** | `blindmatch.ts`, `blindmatch-candidates.ts`, `blindmatch-language.ts` | Private local discovery panel; **must remain off** (`ENABLE_LOCAL_BLINDMATCH_PREVIEW = false` in `main.ts`) pending owner launch gate |
| **Keyboard a11y** | `a11y/keyboard/{index,types,tokens,dialog,motion,skip-link,route-focus,viewport,_dom}.ts` (runtime); `{roving,pointer-alternatives,shortcuts,sanitization}.ts` (barrel/tests); `{lint,overlay,checklist}.ts` (CI/test-only — never import in prod) | WCAG 2.2 AA modal dialog stack, focus management, visual-viewport insets, static lint |

## 3. Persistent Implementation Inventory

- **Implemented & wired on `main` (incl. P3 feature completion)**:
  - Encrypted browser vault (`create`/`unlock`/`lock`/idle+hidden auto-lock/in-place `rotatePassphrase` UI/encrypted backup+restore/30d backup-age warning/coverage check/signed JSONL data export).
  - Listing creation (all 6 conditions: `new`, `like_new`, `good`, `fair`, `poor`, `for_parts`), draft & published local editing, **Publish changes**, pre-publish recall warning (`PRV-6`), unpublish/archive/restore/closure with signed withdrawals, paginated revision history, background expiry/archive sweep.
  - Retained peer listing import & coarse search/ranking; coarse home location preferences with one-shot snapped GPS; encrypted persistent block list (`pwa.blocked_owners` + `identity.block.added` propagation + backup/export codecs + peer search/barter/offer filtering).
  - Purchase offers (listing-currency default, buyer material-change reconfirmation diff UI), counter-offer negotiation (`listingChangedSinceRound` guard), frozen offer/negotiation/deal recovery (`bazaar.offer.resolve_conflict`, `bazaar.negotiation.{discard_frozen,keep_frozen}` with `holdActive`), noncustodial deals, payment claims/acknowledge (including disputed non-crypto claims)/dispute/mutual cancel, signed completion export (`commerce.deal.export_completion`), crypto payment requests & cancel + honest no-chain-verifier warnings, bounded ordered multi-part exchange exports (`<= 500` statements, `<= 2 MiB`) + multi-link `#download-fallback`, and buffered-statement import warnings (`commerce.statement.diagnostics`).
  - Local barter wants, off-main-thread Web Worker cycle matching, signed proposals/consents/holds, recovery mode.
  - Local notifications inbox (`cycles` and `offers` preference toggles + `notify`/`bazaar`/`commerce` delivery failure visibility).
- **Remaining genuine blockers (outside unilateral application scope)**:
  - Automated crypto chain verification (`duet-e13a87b66c` full closure): blocked on `ChainLookupConsentPort` (`F10.S01.M01`) and CSP `connect-src` / external RPC consent design; PWA currently surfaces explicit unverified-crypto warnings on offer selection and open crypto deals.
  - `ENABLE_LOCAL_BLINDMATCH_PREVIEW = false` (`apps/pwa/src/main.ts`) — owner launch gate (`F19`).
  - `OD-02` wire cutover (`alpha-hex-cid` -> `protocol-b64url-cid` + CSP `'wasm-unsafe-eval'`) — owner decision & SDK session coordination.
  - External-ownership items tracked in `.duetscan.json` / `DECISIONS.md`: `packages/commerce` signed dispute statement binding, sale-hold 30d/20-renewal cap, currency snapshot release key, `apps/relay` membership & sync (`relay` owner), `packages/moderation` signal events (PR `#266`).

## 4. Hard Application Invariants

1. **Public package entry points only**: `apps/*/src/` may import packages only via `packages/<pkg>/src/index.ts` or declared `package.json#exports` (`node tools/contracts/app-boundary.mjs`, baseline must stay `0`).
2. **Protocol bundle isolation**: `apps/pwa/src/protocol.ts` stays <= 512 B in `main.ts` bundle and must NOT statically import `protocol-port-wire.ts` or `protocol-verify.ts` (`tests/integration/pwa-protocol-bundle.test.ts`).
3. **New vault repo checklist**: Every new `defineRepo(...)` in `apps/pwa/src/` MUST be registered in **both** `apps/pwa/src/backup-codecs.ts` (`productionBackupCodecs`, or vault backup blocks!) and `apps/pwa/src/data-export.ts` (`appSection`, enforced by `tests/integration/pwa-app-features.test.ts`).
4. **i18n parity & UX compliance**: Every new shell key must be added to all 4 catalogs (`packages/i18n/messages/{en,de,es,fr}.json`) with matching `{placeholders}` within size budget; `apps/pwa/public/styles.css` must use logical CSS only and pass `lintCssSource`; never pass string literals to `message(...)` in `main.ts`; never call `window.confirm` (`tests/compat/matrix-evidence-ux.test.ts`).
5. **Strict JSON import (`DIV-12`)**: Always parse user-imported JSON files through `parseImportJson` / `readJsonFile` in `import-json.ts`, never raw `JSON.parse`.

## 5. SDK & Protocol Coordination Ledger (For SDK Session)

1. **Signer-callback API on `ProtocolPort`**: PWA `UnlockedIdentity` holds a non-extractable WebCrypto key and exposes only `sign(bytes): Promise<Uint8Array>`, whereas `ProtocolPort.signEnvelope` currently requires raw `secretKey: Uint8Array`. Add a signer-callback or signing-bytes + assemble API before PWA signing migrates off `packages/federation`.
2. **Alpha -> canonical dual-read (`OD-02`)**: Stored vault records and `alpha_backup/v1` retain 71-char hex CIDs (`sha256-[0-9a-f]{64}`); keep read-only fallback when `OD-02` cuts `protocol.ts` to 50-char base64url CIDs.
3. **WASM packaging (`OD-02` / `IR-009`)**: Wire `--target web` `.wasm` asset into `sw.js`, `tools/cli/classrup.mjs`, `tools/pages/package.mjs`, and CSP `'wasm-unsafe-eval'` only when `OD-02` closes; keep zero tracked `.wasm` binaries in repo (`CRP-IP-009`).
4. **Matching worker cutover**: `matching-worker-protocol.ts` uses TS `packages/mutiny`; Rust `classrupted-matching` cutover awaits `OD-17..OD-28`, `OD-30`.

## 6. Targeted Verification Commands

```sh
corepack pnpm typecheck && corepack pnpm contracts:check && corepack pnpm build
corepack pnpm exec vitest run tests/compat/matrix-evidence-ux.test.ts tests/integration/pwa-app-features.test.ts tests/integration/pwa-protocol-bundle.test.ts tests/integration/pwa-protocol-callers.test.ts
corepack pnpm run test:tooling && node --test tests/cli/serviceworker.test.mjs
CLASSRUP_CHROMIUM_EXECUTABLE=/usr/bin/google-chrome corepack pnpm exec playwright test tests/browser/theme-focus.spec.ts tests/browser/offers-payments.spec.ts tests/browser/offer-currency.spec.ts --project=chromium
```
