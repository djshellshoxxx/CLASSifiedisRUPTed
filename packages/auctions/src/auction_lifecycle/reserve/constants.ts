// F04.S01.M01 Auction setup and reserve: constants, statement types, limits and errors (PS-035).
import { defineErrors } from '@classrup/kernel';
import { MAX_TOTAL_EXTENSION_MS, SOFT_CLOSE_RULES_VERSION } from '../../auction_integrity/sniping/index.ts';

export const RESERVE_MODULE_ID = 'F04.S01.M01';

export const AUCTION_SCHEMA_ID = 'classrup.auctions.auction/v1';
export const AUCTION_TERMS_STATEMENT_TYPE = AUCTION_SCHEMA_ID;
export const AUCTION_CANCEL_STATEMENT_TYPE = 'classrup.auctions.auction_cancel/v1';
export const HOST_ACCEPTANCE_STATEMENT_TYPE = 'classrup.auctions.host_acceptance/v1';
export const AUCTION_OPENED_STATEMENT_TYPE = 'classrup.auctions.auction_opened/v1';
export const HOST_CANCEL_STATEMENT_TYPE = 'classrup.auctions.host_cancel/v1';
export const RELAY_RESTORE_STATEMENT_TYPE = 'classrup.platform.relay_restore/v1';

export const DEFAULT_SOFT_CLOSE_RULES_VERSION = SOFT_CLOSE_RULES_VERSION;
export const DEFAULT_INCREMENT_TABLE_VERSION = 'default-v1';

export const MIN_AUCTION_DURATION_MS = 3_600_000; // 1 hour
export const MAX_AUCTION_DURATION_MS = 14 * 86_400_000; // 14 days
export const MAX_START_AHEAD_MS = 30 * 86_400_000; // 30 days
export const MAX_START_PAST_SKEW_MS = 5 * 60_000; // 5 minutes
export const ACCEPT_BY_SIGN_WINDOW_MS = 24 * 3_600_000; // 24 hours
export const ACCEPT_BY_START_GRACE_MS = 5 * 60_000; // 5 minutes
export const HOST_SILENT_GRACE_MS = 72 * 3_600_000; // 72 hours
export const FROZEN_SILENT_GRACE_MS = 96 * 3_600_000; // 96 hours
export const FROZEN_AUTO_CANCEL_MS = 72 * 3_600_000; // 72 hours
export const EDIT_LOCK_EVIDENCE_STALE_MS = 5 * 60_000; // 5 minutes
export const AUCTION_MAX_EXTENSION_MS = MAX_TOTAL_EXTENSION_MS; // 60 minutes

export const MAX_PRICE_MINOR = 1_000_000_000_000n;
export const MIN_INCREMENT_TIERS = 1;
export const MAX_INCREMENT_TIERS = 8;
export const MAX_LIVE_AUCTIONS_PER_SELLER = 20;
export const MAX_AUCTION_ENVELOPE_BYTES = 16_384;
export const AUCTION_QUARANTINE_CAP = 64;
export const AUCTION_EXPORT_SECTION = 'auctions.auctions';

export const AUCTION_STATUSES = [
  'draft',
  'proposed',
  'cancel_pending',
  'scheduled',
  'open',
  'frozen',
  'closed',
  'cancelled',
  'host_silent',
  'needs_host_check',
] as const;
export type AuctionStatus = (typeof AUCTION_STATUSES)[number];

export const LIVE_AUCTION_STATUSES: ReadonlySet<AuctionStatus> = new Set([
  'proposed',
  'cancel_pending',
  'scheduled',
  'open',
  'frozen',
  'needs_host_check',
]);

export const CANCEL_REASONS = [
  'seller',
  'host_unreachable',
  'host_refused',
  'host_policy',
  'listing_unavailable',
  'accept_window_passed',
  'host_restore',
] as const;
export type AuctionCancelReason = (typeof CANCEL_REASONS)[number];

export const FREEZE_CAUSES = ['bids_possibly_lost', 'close_possibly_lost'] as const;
export type AuctionFreezeCause = (typeof FREEZE_CAUSES)[number];

export const SYNC_STATES = ['prepared', 'transport_acknowledged', 'peer_accepted'] as const;
export type AuctionSyncState = (typeof SYNC_STATES)[number];

export const CAP_AUCTION_CREATE = 'auctions.auction.create';
export const CAP_AUCTION_SCHEDULE = 'auctions.auction.schedule';
export const CAP_AUCTION_CANCEL = 'auctions.auction.cancel';
export const CAP_AUCTION_HOST_ACCEPT = 'auctions.auction.host_accept';
export const CAP_AUCTION_HOST_CANCEL = 'auctions.auction.host_cancel';
export const CAP_AUCTION_RUN = 'auctions.auction.run';
export const CAP_AUCTION_RECEIVE = 'auctions.auction.receive';
export const CAP_AUCTION_READ_PUBLIC = 'auctions.auction.read_public';
export const CAP_AUCTION_READ_OWN = 'auctions.auction.read_own';

export const reserveErrors = defineErrors({
  AUCTIONS_HOST_REQUIRED: { status: 409, retryable: false },
  AUCTIONS_RESERVE_INVALID: { status: 422, retryable: false },
  AUCTIONS_SCHEDULE_INVALID: { status: 422, retryable: false },
  AUCTIONS_INCREMENT_INVALID: { status: 422, retryable: false },
  AUCTIONS_LISTING_NOT_ELIGIBLE: { status: 409, retryable: false },
  AUCTIONS_SELLER_LIMIT: { status: 409, retryable: false },
  AUCTIONS_HAS_BIDS: { status: 409, retryable: false },
  AUCTIONS_HOST_STATEMENT_INVALID: { status: 422, retryable: false },
});

export type ReserveErrorCode = keyof typeof reserveErrors.codes;

/** Known ISO 4217 exponents for default increment table conversion when no currency registry port is wired. */
export const KNOWN_CURRENCY_DECIMALS: Readonly<Record<string, number>> = Object.freeze({
  BHD: 3,
  IQD: 3,
  JOD: 3,
  KWD: 3,
  LYD: 3,
  OMR: 3,
  TND: 3,
  BIF: 0,
  CLP: 0,
  DJF: 0,
  GNF: 0,
  ISK: 0,
  JPY: 0,
  KMF: 0,
  KRW: 0,
  PYG: 0,
  RWF: 0,
  UGX: 0,
  VND: 0,
  VUV: 0,
  XAF: 0,
  XOF: 0,
  XPF: 0,
  AUD: 2,
  BRL: 2,
  CAD: 2,
  CHF: 2,
  CNY: 2,
  CZK: 2,
  DKK: 2,
  EUR: 2,
  GBP: 2,
  HKD: 2,
  HUF: 2,
  IDR: 2,
  ILS: 2,
  INR: 2,
  MXN: 2,
  MYR: 2,
  NOK: 2,
  NZD: 2,
  PHP: 2,
  PLN: 2,
  RON: 2,
  SAR: 2,
  SEK: 2,
  SGD: 2,
  THB: 2,
  TRY: 2,
  TWD: 2,
  USD: 2,
  ZAR: 2,
});

export const AUCTION_STATEMENT_REGISTRATIONS = Object.freeze([
  { type: AUCTION_TERMS_STATEMENT_TYPE, version: 1, privacy: 'P0', signerRole: 'seller_key', moduleId: RESERVE_MODULE_ID },
  { type: AUCTION_CANCEL_STATEMENT_TYPE, version: 1, privacy: 'P0', signerRole: 'seller_key', moduleId: RESERVE_MODULE_ID },
  { type: HOST_ACCEPTANCE_STATEMENT_TYPE, version: 1, privacy: 'P0', signerRole: 'host_key', moduleId: RESERVE_MODULE_ID },
  { type: AUCTION_OPENED_STATEMENT_TYPE, version: 1, privacy: 'P0', signerRole: 'host_key', moduleId: RESERVE_MODULE_ID },
  { type: HOST_CANCEL_STATEMENT_TYPE, version: 1, privacy: 'P0', signerRole: 'host_key', moduleId: RESERVE_MODULE_ID },
] as const);

export function auctionStreamOf(auctionId: string): string {
  return `auction:${auctionId}`;
}
