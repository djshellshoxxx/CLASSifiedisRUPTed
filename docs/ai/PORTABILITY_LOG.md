# Portability log

One small, behaviour-preserving change per entry toward simpler, more efficient, more portable modules. Each entry records baseline and after checks.

## 2027-01-02 05:55 UTC: kernel UUID formatting (`packages/kernel/src/ids`)

- **Module:** `@classrup/kernel` ids (`uuidv7.ts`, `uuidv8.ts`).
- **Change:** UUIDv7 and UUIDv8 each had their own copy of the bytes-to-`8-4-4-4-12` hex formatting. The UUIDv7 helper is now `formatUuid` (module-internal export, not added to the package index) and `uuidV8FromDigest` calls it instead of its own copy.
- **Why simpler / portable:** one formatter for both UUID versions, so a fix or speed-up lands once; no new dependency, no `node:*` import, public API of `@classrup/kernel` unchanged.
- **Lines:** +5 / -4 (one duplicate implementation removed; the rest is the import and a doc comment).
- **Baseline (main `63ea4a49`):** `pnpm typecheck` ok; `pnpm deps:check` 0 errors; `pnpm exec vitest run` 3343 passed, 1 failed, 11 skipped (246 files).
- **After:** `pnpm typecheck` ok; `pnpm deps:check` 0 errors; `spec:check`, `registry:check`, `contracts:check` (7/7) and `tools/boundary/check.mjs` pass; `pnpm exec vitest run` 3343 passed, 1 failed, 11 skipped (same counts). The one failure is `TEST-PS-044-09.T07` in `packages/discovery/src/search/filter/filter.test.ts`, a timing check ("validation stays fast") that fails only under full-suite load; run alone it passes on main and on this branch (13/13, twice). It does not touch kernel ids.
- **Commands:** `corepack pnpm typecheck && corepack pnpm deps:check && corepack pnpm exec vitest run`.

