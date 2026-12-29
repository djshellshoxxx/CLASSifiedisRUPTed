// F04.S01.M03 Auction close: constants, statement types, windows, capabilities and errors (PS-034).
import { defineErrors } from '@classrup/kernel';

export const CLOSE_MODULE_ID = 'F04.S01.M03';

export const RESULT_SCHEMA_ID = 'classrup.auctions.result/v1';
export const RESULT_STATEMENT_TYPE = RESULT_SCHEMA_ID;
export const RESULT_DISCLOSURE_STATEMENT_TYPE = 'classrup.auctions.result_disclosure/v1';
export const NON_PAYMENT_REPORT_STATEMENT_TYPE = 'classrup.auctions.non_payment_report/v1';
export const SECOND_CHANCE_CANDIDATES_STATEMENT_TYPE = 'classrup.auctions.second_chance_candidates/v1';
export const SECOND_CHANCE_OFFER_STATEMENT_TYPE = 'classrup.auctions.second_chance_offer/v1';
export const SECOND_CHANCE_RESPONSE_STATEMENT_TYPE = 'classrup.auctions.second_chance_response/v1';

export const RESULT_EXPORT_SECTION = 'auctions.results';

export const CLOSE_LEASE_TTL_MS = 30_000; // 30 s
export const NON_PAYMENT_MIN_AGE_MS = 3 * 86_400_000; // day 3
export const NON_PAYMENT_MAX_AGE_MS = 30 * 86_400_000; // day 30
export const SECOND_CHANCE_DECISION_WINDOW_MS = 7 * 86_400_000; // 7 days
export const SECOND_CHANCE_OFFER_TTL_MS = 48 * 3_600_000; // 48 hours
export const SECOND_CHANCE_RESPONSE_GRACE_MS = 5 * 60_000; // + 5 minutes
export const MAX_SECOND_CHANCE_CANDIDATES = 3;
export const MAX_RESULT_ENVELOPE_BYTES = 16_384;
export const RESULT_QUARANTINE_CAP = 64;

export const RESULT_OUTCOMES = ['won', 'unsold'] as const;
export type ResultOutcome = (typeof RESULT_OUTCOMES)[number];

export const UNSOLD_REASONS = ['no_bids', 'reserve_not_met'] as const;
export type UnsoldReason = (typeof UNSOLD_REASONS)[number];

export const RESERVE_CHECKS = ['none', 'met', 'not_met'] as const;
export type ReserveCheckStatus = (typeof RESERVE_CHECKS)[number];

export const RESULT_ROLES = ['host', 'seller', 'winner', 'bidder', 'candidate'] as const;
export type ResultRole = (typeof RESULT_ROLES)[number];

export const RESULT_STATES = [
  'determined',
  'recorded',
  'pending_deal',
  'awaiting_payment',
  'completed',
  'non_payment',
  'second_chance_offered',
  'failed',
  'unsold',
  'voided',
] as const;
export type ResultState = (typeof RESULT_STATES)[number];

export const RESULT_FAIL_REASONS = ['blocked', 'no_candidate', 'declined', 'expired', 'lapsed'] as const;
export type ResultFailReason = (typeof RESULT_FAIL_REASONS)[number];

export const SECOND_CHANCE_STATUSES = ['offered', 'accepted', 'declined', 'expired', 'withdrawn'] as const;
export type SecondChanceStatus = (typeof SECOND_CHANCE_STATUSES)[number];

export const CAP_RESULT_DETERMINE = 'auctions.result.determine';
export const CAP_RESULT_RECEIVE = 'auctions.result.receive';
export const CAP_RESULT_REPORT_NON_PAYMENT = 'auctions.result.report_non_payment';
export const CAP_RESULT_RECORD_NON_PAYMENT = 'auctions.result.record_non_payment';
export const CAP_RESULT_NOMINATE = 'auctions.result.nominate';
export const CAP_RESULT_OFFER_SECOND_CHANCE = 'auctions.result.offer_second_chance';
export const CAP_RESULT_RESPOND_SECOND_CHANCE = 'auctions.result.respond_second_chance';
export const CAP_RESULT_READ_PUBLIC = 'auctions.result.read_public';
export const CAP_RESULT_READ_OWN = 'auctions.result.read_own';
export const CAP_RESULT_FREEZE = 'auctions.result.freeze';
export const CAP_RESULT_READOPT = 'auctions.result.readopt';

export const resultErrors = defineErrors({
  AUCTIONS_NOT_CLOSABLE: { status: 409, retryable: false },
  AUCTIONS_RESULT_INVALID: { status: 422, retryable: false },
  AUCTIONS_NONPAYMENT_NOT_ALLOWED: { status: 409, retryable: false },
  AUCTIONS_SECOND_CHANCE_NOT_ALLOWED: { status: 409, retryable: false },
});

export type ResultErrorCode = keyof typeof resultErrors.codes;

export const RESULT_STATEMENT_REGISTRATIONS = Object.freeze([
  { type: RESULT_STATEMENT_TYPE, version: 1, privacy: 'P0', signerRole: 'host_key', moduleId: CLOSE_MODULE_ID },
  { type: RESULT_DISCLOSURE_STATEMENT_TYPE, version: 1, privacy: 'P2', signerRole: 'host_key', moduleId: CLOSE_MODULE_ID },
  { type: SECOND_CHANCE_CANDIDATES_STATEMENT_TYPE, version: 1, privacy: 'P2', signerRole: 'host_key', moduleId: CLOSE_MODULE_ID },
  { type: NON_PAYMENT_REPORT_STATEMENT_TYPE, version: 1, privacy: 'P2', signerRole: 'seller_key', moduleId: CLOSE_MODULE_ID },
  { type: SECOND_CHANCE_OFFER_STATEMENT_TYPE, version: 1, privacy: 'P2', signerRole: 'seller_key', moduleId: CLOSE_MODULE_ID },
  { type: SECOND_CHANCE_RESPONSE_STATEMENT_TYPE, version: 1, privacy: 'P2', signerRole: 'candidate_key', moduleId: CLOSE_MODULE_ID },
] as const);

export function resultStreamOf(auctionId: string): string {
  return `auction:${auctionId}:result`;
}
