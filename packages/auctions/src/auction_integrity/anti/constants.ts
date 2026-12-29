// F04.S02.M01 Anti-shill controls: constants, scoring table shill-v1 bounds, capabilities and errors (PS-036).
import { defineErrors } from '@classrup/kernel';

export const ANTI_MODULE_ID = 'F04.S02.M01';

export const SHILL_CHECK_SCHEMA_ID = 'classrup.auctions.shill_check/v1';
export const SHILL_SCORING_VERSION = 'shill-v1';
export const SHILL_EXPORT_SECTION = 'auctions.shill_checks';

export const SHILL_FLAG_THRESHOLD = 60;
export const SHILL_HIGH_PRIORITY_THRESHOLD = 85;
export const SHILL_MAX_HEURISTIC_SCORE = 99;
export const SHILL_DETERMINISTIC_SCORE = 100;

export const SHILL_WINDOW_MAX_BIDS = 20;
export const SHILL_WINDOW_MS = 30 * 86_400_000; // 30 days
export const LINKAGE_CACHE_MAX_AGE_MS = 24 * 3_600_000; // 24 hours
export const REVOKED_ATTESTATION_GRACE_MS = 30 * 86_400_000; // 30 days
export const ATTESTATION_MAX_HOPS = 3;
export const PROBING_WINDOW_MS = 10 * 60_000; // 10 minutes
export const NEW_KEY_WINDOW_MS = 7 * 86_400_000; // 7 days
export const SMALL_HOST_SELLER_THRESHOLD = 5;
export const ALLOW_LIST_MIN_REASON_CP = 10;
export const ALLOW_LIST_MAX_REASON_CP = 500;

export const SHILL_DETERMINISTIC_REASONS = [
  'seller_self',
  'linked_identity_doc',
  'linked_attestation',
  'linked_host_registration',
  'revoked_key',
] as const;
export type ShillDeterministicReason = (typeof SHILL_DETERMINISTIC_REASONS)[number];

export const SHILL_HEURISTIC_REASONS = [
  'concentration',
  'alternation',
  'probing',
  'price_pump',
  'new_key',
  'never_wins',
] as const;
export type ShillHeuristicReason = (typeof SHILL_HEURISTIC_REASONS)[number];

export const SHILL_ALL_REASONS = [
  ...SHILL_DETERMINISTIC_REASONS,
  ...SHILL_HEURISTIC_REASONS,
  'linkage_stale',
] as const;
export type ShillReason = (typeof SHILL_ALL_REASONS)[number];

export const ALLOW_LIST_COVERED_REASONS = ['linked_host_registration', 'linked_attestation'] as const;
export type AllowListCoveredReason = (typeof ALLOW_LIST_COVERED_REASONS)[number];

export const SHILL_STATUSES = [
  'evaluated',
  'denied',
  'flagged',
  'under_review',
  'confirmed',
  'dismissed',
  'expired',
] as const;
export type ShillStatus = (typeof SHILL_STATUSES)[number];

export const SHILL_VERDICTS = ['deny', 'flag'] as const;
export type ShillVerdict = (typeof SHILL_VERDICTS)[number];

export const CAP_SHILL_CHECK = 'auctions.shill.check';
export const CAP_SHILL_SCORE = 'auctions.shill.score';
export const CAP_SHILL_ALLOW_PAIR = 'auctions.shill.allow_pair';
export const CAP_SHILL_READ_REVIEW = 'auctions.shill.read_review';
export const CAP_SHILL_READ_PUBLIC = 'auctions.shill.read_public';

export const shillErrors = defineErrors({
  AUCTIONS_BIDDER_NOT_ELIGIBLE: { status: 403, retryable: false },
});

export type ShillErrorCode = keyof typeof shillErrors.codes;

export const DEFAULT_POLICY_CONTROLS: readonly string[] = Object.freeze([
  'Blocks the seller key, revoked keys, shared identity document device keys, dual-signed same_owner attestations (up to 3 hops), and keys co-registered or sharing a relay access-token session on this host.',
  'Scores bidding patterns asynchronously with deterministic scoring table shill-v1 (concentration, alternation, probing, price_pump, new_key, never_wins) and flags high scores for human moderator review.',
  'Heuristics never deny a bid automatically; only deterministic linkage or key revocation denies eligibility.',
]);

export const DEFAULT_POLICY_LIMITS: readonly string[] = Object.freeze([
  'Cannot detect a seller using a fresh, unlinked key; pseudonymity is not anonymity and linkage checks rely solely on signed or host-recorded co-occurrence.',
  'IP addresses, network ranges, timing proximity, and device fingerprints are never used as linkage evidence.',
  'Enforcement and review decisions apply only on this hosting relay.',
]);
