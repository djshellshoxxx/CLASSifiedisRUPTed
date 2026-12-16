// Behaviours of today's TypeScript implementation that are deliberately NOT part of the port contract: no conformance
// or diff vector depends on them, so a Rust SDK may be stricter WITHOUT failing runConformance(). Apps must not rely on
// them: produce RFC 3339 `createdAt`, `sha256-<43 chars>` prev, safe-integer seq. Listed as data (like CODE_DIVERGENCES)
// so nothing is hidden; adapters/legacy-ts.test.ts characterizes that legacy-ts still accepts each one.
export interface UnpinnedBehaviour {
  readonly id: string;
  readonly field: 'createdAt' | 'prev' | 'seq';
  readonly value: unknown;
  readonly why: string;
}

const ENGINE = 'legacy checks Number.isFinite(Date.parse(createdAt)): engine-dependent (V8 legacy date grammar), not RFC 3339; an SDK date parser will not reproduce it';

export const UNPINNED_LEGACY_BEHAVIOURS: readonly UnpinnedBehaviour[] = Object.freeze([
  { id: 'createdAt-bare-year', field: 'createdAt', value: '2026', why: ENGINE },
  { id: 'createdAt-bare-number-string', field: 'createdAt', value: '1', why: ENGINE },
  { id: 'createdAt-date-only', field: 'createdAt', value: '2026-11-04', why: ENGINE },
  { id: 'createdAt-rfc2822', field: 'createdAt', value: 'Thu, 01 Jan 2026 00:00:00 GMT', why: ENGINE },
  { id: 'prev-garbage', field: 'prev', value: 'garbage', why: 'prev format (sha256-<43 chars>) is chain validation (CTR-FED-001 FED-8), outside the port; legacy only requires string|null' },
  { id: 'prev-empty-string', field: 'prev', value: '', why: 'prev format (sha256-<43 chars>) is chain validation (CTR-FED-001 FED-8), outside the port; legacy only requires string|null' },
  { id: 'seq-unsafe-integer', field: 'seq', value: 2 ** 60, why: 'beyond 2^53-1 a JSON number is not exactly representable in JS; an SDK with u64 or arbitrary-precision numbers may read a different integer' },
] as const);
