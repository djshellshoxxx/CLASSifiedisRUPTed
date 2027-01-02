// F04.S02.M03 Auction fraud review: constants, statement types, windows, capabilities and errors (PS-037).
import { defineErrors } from '@classrup/kernel';

export const FRAUD_MODULE_ID = 'F04.S02.M03';

export const REVIEW_SCHEMA_ID = 'classrup.auctions.review/v1';
export const VOID_STATEMENT_TYPE = 'classrup.auctions.void/v1';
export const VOID_RESCISSION_STATEMENT_TYPE = 'classrup.auctions.void_rescission/v1';

export const REVIEW_OPERATOR_EXPORT_SECTION = 'auctions.reviews';
export const VOID_USER_EXPORT_SECTION = 'auctions.voids';

export const VOID_WINDOW_MAX_MS = 60 * 86_400_000; // 60 days after close
export const VOID_PROPOSAL_TTL_MS = 72 * 3_600_000; // 72 hours
export const REVIEW_UNASSIGNED_EXPIRY_MS = 30 * 86_400_000; // 30 days
export const REVIEW_HIGH_PRIORITY_ALERT_MS = 24 * 3_600_000; // 24 hours
export const MODERATOR_VOIDS_24H_ALERT_THRESHOLD = 5;
export const WINNER_DEFAULTS_WINDOW_MS = 30 * 86_400_000; // 30 days
export const WINNER_DEFAULTS_TRIGGER_COUNT = 2;

export const MIN_FINDINGS_CP = 20;
export const MAX_FINDINGS_CP = 2000;
export const MIN_FACTS_SUMMARY_CP = 50;
export const MAX_FACTS_SUMMARY_CP = 2000;
export const MIN_RULE_REFS = 1;
export const MAX_RULE_REFS = 5;
export const MAX_TRIGGERS_PER_REVIEW = 10;
export const MAX_VOID_ENVELOPE_BYTES = 16_384;
export const VOID_QUARANTINE_CAP = 64;

export const REVIEW_STATUSES = ['opened', 'in_review', 'void_proposed', 'voided', 'dismissed'] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

export const OPEN_REVIEW_STATUSES: ReadonlySet<ReviewStatus> = new Set(['opened', 'in_review', 'void_proposed']);

export const REVIEW_PRIORITIES = ['normal', 'high'] as const;
export type ReviewPriority = (typeof REVIEW_PRIORITIES)[number];

export const REVIEW_TRIGGER_KINDS = [
  'shill_suspected',
  'report',
  'winner_defaults',
  'listing_changed',
  'manual',
] as const;
export type ReviewTriggerKind = (typeof REVIEW_TRIGGER_KINDS)[number];

export const REVIEW_DECISIONS = ['dismiss', 'cancel_auction', 'void_result'] as const;
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number];

export const VOID_REASONS = [
  'shill_bidding',
  'seller_fraud',
  'bidder_collusion',
  'listing_prohibited',
  'technical_error',
] as const;
export type VoidReason = (typeof VOID_REASONS)[number];

export const APPEAL_OUTCOMES = ['upheld', 'overturned', 'reduced'] as const;
export type AppealOutcome = (typeof APPEAL_OUTCOMES)[number];

export const REVIEW_AUDIT_ACTIONS = [
  'opened',
  'trigger_merged',
  'assigned',
  'dismissed',
  'auction_cancelled',
  'void_proposed',
  'void_confirmed',
  'void_rejected',
  'void_lapsed',
  'void_rescinded',
  'appeal_recorded',
] as const;
export type ReviewAuditAction = (typeof REVIEW_AUDIT_ACTIONS)[number];

export const CAP_REVIEW_OPEN = 'auctions.review.open';
export const CAP_REVIEW_DECIDE = 'auctions.review.decide';
export const CAP_REVIEW_CONFIRM = 'auctions.review.confirm';
export const CAP_REVIEW_RESCIND = 'auctions.review.rescind';
export const CAP_REVIEW_READ = 'auctions.review.read';
export const CAP_REVIEW_RECEIVE = 'auctions.review.receive';

export const fraudErrors = defineErrors({
  AUCTIONS_RESULT_NOT_VOIDABLE: { status: 409, retryable: false },
  AUCTIONS_REVIEW_DUPLICATE: { status: 409, retryable: false },
});

export type FraudErrorCode = keyof typeof fraudErrors.codes;

export const FRAUD_STATEMENT_REGISTRATIONS = Object.freeze([
  { type: VOID_STATEMENT_TYPE, version: 1, privacy: 'P2', signerRole: 'host_key', moduleId: FRAUD_MODULE_ID },
  { type: VOID_RESCISSION_STATEMENT_TYPE, version: 1, privacy: 'P2', signerRole: 'host_key', moduleId: FRAUD_MODULE_ID },
] as const);

export function voidStreamOf(auctionId: string): string {
  return `auction:${auctionId}:void`;
}
