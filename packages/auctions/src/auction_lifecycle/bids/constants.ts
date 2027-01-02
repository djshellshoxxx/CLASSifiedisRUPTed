// F04.S01.M02 Bidding: constants, statement types, limits, capabilities and errors (PS-033).
import { defineErrors } from '@classrup/kernel';

export const BIDS_MODULE_ID = 'F04.S01.M02';

export const BID_SCHEMA_ID = 'classrup.auctions.bid/v1';
export const BID_STATEMENT_TYPE = BID_SCHEMA_ID;
export const BID_RECEIPT_STATEMENT_TYPE = 'classrup.auctions.bid_receipt/v1';
export const BID_RETRACTION_STATEMENT_TYPE = 'classrup.auctions.bid_retraction/v1';
export const RETRACTION_RECEIPT_STATEMENT_TYPE = 'classrup.auctions.retraction_receipt/v1';
export const BID_OUTBID_STATEMENT_TYPE = 'classrup.auctions.bid_outbid/v1';
export const RELAY_RECEIPT_STATEMENT_TYPE = 'classrup.platform.relay_receipt/v1';

export const PROXY_RULES_VERSION = 'proxy-v1';
export const BID_EXPORT_SECTION = 'auctions.bids';

export const BID_NOT_AFTER_MAX_MS = 60_000; // 60 s
export const BID_NOT_PLACED_GRACE_MS = 45_000; // 45 s
export const BID_IDEMPOTENCY_TTL_MS = 24 * 3_600_000; // 24 h
export const BID_LEASE_TTL_MS = 5_000; // 5 s
export const RETRACTION_CUTOFF_MS = 12 * 3_600_000; // 12 h
export const MAX_RETRACTIONS_PER_BIDDER_PER_AUCTION = 1;
export const MAX_BIDS_PER_MINUTE_PER_BIDDER = 10;
export const MAX_BIDS_PER_BIDDER_PER_AUCTION = 200;
export const MAX_LEDGER_ENTRIES_PER_AUCTION = 5_000;
export const MAX_BID_ENVELOPE_BYTES = 16_384;
export const BID_QUARANTINE_CAP = 64;

export const BID_KINDS = ['manual', 'proxy', 'auto', 'retraction'] as const;
export type BidKind = (typeof BID_KINDS)[number];

export const BID_STATUSES = [
  'submitted',
  'winning',
  'outbid',
  'retracted',
  'rejected',
  'won',
  'lost',
  'void',
  'not_placed',
  'host_silent',
] as const;
export type BidStatus = (typeof BID_STATUSES)[number];

export const CAP_BID_SUBMIT = 'auctions.bid.submit';
export const CAP_BID_PLACE = 'auctions.bid.place';
export const CAP_BID_RETRACT = 'auctions.bid.retract';
export const CAP_BID_APPLY_RETRACTION = 'auctions.bid.apply_retraction';
export const CAP_BID_RECEIVE = 'auctions.bid.receive';
export const CAP_BID_READ_PUBLIC = 'auctions.bid.read_public';
export const CAP_BID_READ_OWN = 'auctions.bid.read_own';
export const CAP_BID_FREEZE = 'auctions.bid.freeze';

export const bidErrors = defineErrors({
  AUCTIONS_HOST_NOT_ACCEPTED: { status: 409, retryable: false },
  AUCTIONS_NOT_OPEN: { status: 409, retryable: false },
  AUCTIONS_BID_TOO_LOW: { status: 409, retryable: false },
  AUCTIONS_MAX_DECREASE: { status: 409, retryable: false },
  AUCTIONS_BID_LIMIT: { status: 409, retryable: false },
  AUCTIONS_RETRACT_NOT_ALLOWED: { status: 409, retryable: false },
  AUCTIONS_RECEIPT_INVALID: { status: 422, retryable: false },
});

export type BidErrorCode = keyof typeof bidErrors.codes;

export const BID_STATEMENT_REGISTRATIONS = Object.freeze([
  { type: BID_STATEMENT_TYPE, version: 1, privacy: 'P2', signerRole: 'bidder_key', moduleId: BIDS_MODULE_ID },
  { type: BID_RETRACTION_STATEMENT_TYPE, version: 1, privacy: 'P2', signerRole: 'bidder_key', moduleId: BIDS_MODULE_ID },
  { type: BID_RECEIPT_STATEMENT_TYPE, version: 1, privacy: 'P2', signerRole: 'host_key', moduleId: BIDS_MODULE_ID },
  { type: RETRACTION_RECEIPT_STATEMENT_TYPE, version: 1, privacy: 'P2', signerRole: 'host_key', moduleId: BIDS_MODULE_ID },
  { type: BID_OUTBID_STATEMENT_TYPE, version: 1, privacy: 'P2', signerRole: 'host_key', moduleId: BIDS_MODULE_ID },
] as const);

export function bidStreamOf(auctionId: string): string {
  return `auction:${auctionId}:bids`;
}
