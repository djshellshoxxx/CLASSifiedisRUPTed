// F04.S01.M01 Auction setup and reserve: pure domain rules, commitment hashing, increment ladder and state machine.
import { appError, defineMachine, err, isTimestamp, ok, parseIso, type AppError, type ReadScope, type Result } from '@classrup/kernel';
import { encodeBase64url, jcs, sha256Base64url } from '@classrup/security';
import { parseMinor, resolveCurrency } from '@classrup/commerce';
import { rulesFor } from '../../auction_integrity/sniping/index.ts';
import {
  ACCEPT_BY_SIGN_WINDOW_MS,
  ACCEPT_BY_START_GRACE_MS,
  AUCTION_STATUSES,
  EDIT_LOCK_EVIDENCE_STALE_MS,
  KNOWN_CURRENCY_DECIMALS,
  MAX_AUCTION_DURATION_MS,
  MAX_INCREMENT_TIERS,
  MAX_PRICE_MINOR,
  MAX_START_AHEAD_MS,
  MAX_START_PAST_SKEW_MS,
  MIN_AUCTION_DURATION_MS,
  MIN_INCREMENT_TIERS,
  reserveErrors,
  type AuctionStatus,
} from './constants.ts';
import type { CurrencyDecimalsPort } from './ports.ts';
import type { AuctionData, AuctionPublicProjection, IncrementTier } from './schema.ts';

const ENCODER = new TextEncoder();

export const auctionMachine = defineMachine({
  initial: 'draft' as AuctionStatus,
  terminal: ['closed', 'cancelled'] as const satisfies readonly AuctionStatus[],
  transitions: [
    { from: 'draft', to: 'proposed', on: 'schedule' },
    { from: 'draft', to: 'cancelled', on: 'cancel_draft' },
    { from: 'proposed', to: 'scheduled', on: 'host_accept' },
    { from: 'proposed', to: 'cancelled', on: 'host_refuse' },
    { from: 'proposed', to: 'cancel_pending', on: 'request_cancel' },
    { from: 'cancel_pending', to: 'cancelled', on: 'confirm_cancel' },
    { from: 'cancel_pending', to: 'open', on: 'refuse_cancel_has_bids' },
    { from: 'cancel_pending', to: 'host_silent', on: 'host_silent' },
    { from: 'scheduled', to: 'open', on: 'open' },
    { from: 'scheduled', to: 'cancelled', on: 'confirm_cancel' },
    { from: 'scheduled', to: 'frozen', on: 'freeze' },
    { from: 'scheduled', to: 'host_silent', on: 'host_silent' },
    { from: 'open', to: 'closed', on: 'close' },
    { from: 'open', to: 'cancelled', on: 'confirm_cancel' },
    { from: 'open', to: 'frozen', on: 'freeze' },
    { from: 'open', to: 'host_silent', on: 'host_silent' },
    { from: 'frozen', to: 'closed', on: 'readopt_close' },
    { from: 'frozen', to: 'cancelled', on: 'confirm_cancel' },
    { from: 'frozen', to: 'host_silent', on: 'host_silent' },
    { from: 'host_silent', to: 'closed', on: 'late_result' },
    { from: 'host_silent', to: 'cancelled', on: 'late_cancel' },
    { from: 'needs_host_check', to: 'scheduled', on: 'host_accept' },
    { from: 'needs_host_check', to: 'open', on: 'open' },
    { from: 'needs_host_check', to: 'closed', on: 'close' },
    { from: 'needs_host_check', to: 'cancelled', on: 'confirm_cancel' },
    { from: 'needs_host_check', to: 'frozen', on: 'freeze' },
    { from: 'needs_host_check', to: 'host_silent', on: 'host_silent' },
  ],
});

/** Generates a 16-byte random base64url salt for sealing a hidden reserve. */
export function generateReserveSalt(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return encodeBase64url(bytes);
}

/**
 * Sealed reserve commitment hash: `sha256-` over canonical JSON (JCS) of `{ amount, currency, salt }`
 * using `@classrup/security` `sha256Base64url`.
 */
export function computeReserveCommitment(reserveAmountMinor: string, currency: string, reserveSalt: string): string {
  const canonical = jcs({ amount: reserveAmountMinor, currency, salt: reserveSalt });
  return `sha256-${sha256Base64url(ENCODER.encode(canonical))}`;
}

export function verifyReserveCommitment(
  reserveAmountMinor: string,
  currency: string,
  reserveSalt: string,
  expectedCommitment: string,
): boolean {
  const actual = computeReserveCommitment(reserveAmountMinor, currency, reserveSalt);
  if (actual.length !== expectedCommitment.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual.charCodeAt(i) ^ expectedCommitment.charCodeAt(i);
  return diff === 0;
}

/** Resolves currency decimals from optional port, commerce registry, or ISO 4217 fallback table. */
export function resolveCurrencyDecimals(scope: ReadScope, currency: string, port?: CurrencyDecimalsPort): number | undefined {
  const fromPort = port?.decimalsFor(scope, currency);
  if (fromPort !== undefined) return fromPort;
  const fromRegistry = resolveCurrency(scope, currency, false);
  if (fromRegistry.ok) return fromRegistry.value.decimals;
  return KNOWN_CURRENCY_DECIMALS[currency];
}

function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - 1n) / denominator;
}

/**
 * Default increment ladder (`default-v1`): major-unit template converted with ceiling to at least 1 minor unit
 * for the currency exponent (PS-035-01.R03, T01).
 */
const DEFAULT_MAJOR_TEMPLATE: readonly { readonly fromMajor: bigint; readonly incCents: bigint }[] = [
  { fromMajor: 1n, incCents: 5n },
  { fromMajor: 10n, incCents: 50n },
  { fromMajor: 50n, incCents: 100n },
  { fromMajor: 250n, incCents: 500n },
  { fromMajor: 1000n, incCents: 2500n },
  { fromMajor: 5000n, incCents: 10000n },
];

export function defaultIncrementTable(startPriceMinor: bigint, decimals: number): IncrementTier[] {
  const scale = 10n ** BigInt(Math.max(0, Math.min(18, decimals)));
  const tiers: { fromMinor: bigint; incrementMinor: bigint }[] = [];

  for (const tpl of DEFAULT_MAJOR_TEMPLATE) {
    let fromMinor = tpl.fromMajor * scale;
    let incMinor = ceilDiv(tpl.incCents * scale, 100n);
    if (incMinor < 1n) incMinor = 1n;
    // Guarantee increment <= 20% of fromMinor
    if (incMinor * 5n > fromMinor) fromMinor = incMinor * 5n;
    if (fromMinor > MAX_PRICE_MINOR) continue;
    const prev = tiers[tiers.length - 1];
    if (prev) {
      if (fromMinor <= prev.fromMinor) continue;
      if (incMinor < prev.incrementMinor) incMinor = prev.incrementMinor;
      if (incMinor * 5n > fromMinor) continue;
    }
    tiers.push({ fromMinor, incrementMinor: incMinor });
  }

  // Ensure the first tier starts at or below startPriceMinor
  if (tiers.length === 0 || tiers[0]!.fromMinor > startPriceMinor) {
    const firstInc = startPriceMinor >= 20n ? startPriceMinor / 20n : 1n;
    const clampedInc = firstInc < 1n ? 1n : firstInc;
    const base = { fromMinor: startPriceMinor, incrementMinor: clampedInc };
    const filtered = tiers.filter((t) => t.fromMinor > base.fromMinor && t.incrementMinor >= base.incrementMinor);
    tiers.length = 0;
    tiers.push(base, ...filtered);
  }

  return tiers.slice(0, MAX_INCREMENT_TIERS).map((t) => ({
    fromMinor: t.fromMinor.toString(),
    incrementMinor: t.incrementMinor.toString(),
  }));
}

/** Validates incrementTable tier rules (V05): 1..8 tiers, strictly increasing from, non-decreasing inc, >= 1, <= 20%. */
export function validateIncrementTable(tiers: readonly IncrementTier[], startPriceMinor: bigint): Result<void, AppError> {
  if (tiers.length < MIN_INCREMENT_TIERS || tiers.length > MAX_INCREMENT_TIERS) {
    return err(reserveErrors.make('AUCTIONS_INCREMENT_INVALID'));
  }
  let prevFrom = 0n;
  let prevInc = 0n;
  for (let i = 0; i < tiers.length; i++) {
    const tier = tiers[i]!;
    const fromParsed = parseMinor(tier.fromMinor);
    const incParsed = parseMinor(tier.incrementMinor);
    if (!fromParsed.ok || !incParsed.ok) return err(reserveErrors.make('AUCTIONS_INCREMENT_INVALID'));
    const from = fromParsed.value;
    const inc = incParsed.value;
    if (from <= 0n || inc < 1n || from > MAX_PRICE_MINOR || inc > MAX_PRICE_MINOR) {
      return err(reserveErrors.make('AUCTIONS_INCREMENT_INVALID'));
    }
    if (i === 0 && from > startPriceMinor) {
      return err(reserveErrors.make('AUCTIONS_INCREMENT_INVALID'));
    }
    if (i > 0 && (from <= prevFrom || inc < prevInc)) {
      return err(reserveErrors.make('AUCTIONS_INCREMENT_INVALID'));
    }
    if (from >= 5n ? inc * 5n > from : inc !== 1n) {
      return err(reserveErrors.make('AUCTIONS_INCREMENT_INVALID'));
    }
    prevFrom = from;
    prevInc = inc;
  }
  return ok(undefined);
}

/** Looks up the increment for a given minor-unit price from the auction's increment ladder. */
export function incrementForPrice(tiers: readonly IncrementTier[], priceMinor: bigint): bigint {
  let chosen = 1n;
  for (const tier of tiers) {
    const from = BigInt(tier.fromMinor);
    const inc = BigInt(tier.incrementMinor);
    if (priceMinor >= from) chosen = inc;
    else break;
  }
  if (tiers.length > 0 && priceMinor < BigInt(tiers[0]!.fromMinor)) {
    return BigInt(tiers[0]!.incrementMinor);
  }
  return chosen;
}

/** Computes the next minimum visible bid amount in minor units. */
export function nextMinBidMinor(
  startPriceMinor: bigint,
  currentPriceMinor: bigint | undefined,
  tiers: readonly IncrementTier[],
): bigint {
  if (currentPriceMinor === undefined) return startPriceMinor;
  return currentPriceMinor + incrementForPrice(tiers, currentPriceMinor);
}

/** Validates start price and optional reserve price (V02, V03). Never echoes the reserve amount in errors. */
export function validatePricesAndReserve(opts: {
  readonly currency: string;
  readonly startPrice: { readonly amount: string; readonly currency: string };
  readonly reservePrice?: { readonly amount: string; readonly currency: string };
  readonly reserveSalt?: string;
  readonly reserveCommitment?: string;
}): Result<{ readonly startMinor: bigint; readonly reserveMinor?: bigint }, AppError> {
  if (opts.startPrice.currency !== opts.currency) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'startPrice.currency', code: 'CURRENCY_MISMATCH' }] }));
  }
  const startParsed = parseMinor(opts.startPrice.amount);
  if (!startParsed.ok || startParsed.value <= 0n || startParsed.value > MAX_PRICE_MINOR) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'startPrice.amount', code: 'OUT_OF_RANGE' }] }));
  }
  if (opts.reservePrice !== undefined) {
    if (opts.reservePrice.currency !== opts.currency) {
      return err(reserveErrors.make('AUCTIONS_RESERVE_INVALID'));
    }
    const resParsed = parseMinor(opts.reservePrice.amount);
    if (!resParsed.ok || resParsed.value < startParsed.value || resParsed.value > MAX_PRICE_MINOR) {
      return err(reserveErrors.make('AUCTIONS_RESERVE_INVALID'));
    }
    if (opts.reserveCommitment !== undefined) {
      if (!opts.reserveSalt || !verifyReserveCommitment(opts.reservePrice.amount, opts.currency, opts.reserveSalt, opts.reserveCommitment)) {
        return err(reserveErrors.make('AUCTIONS_RESERVE_INVALID'));
      }
    }
    return ok({ startMinor: startParsed.value, reserveMinor: resParsed.value });
  }
  return ok({ startMinor: startParsed.value });
}

/** Validates startsAt, scheduledEndsAt duration (1h..14d), start window (now-5m..now+30d) and softCloseRulesVersion (V04, V09). */
export function validateScheduleBounds(opts: {
  readonly startsAt: string;
  readonly scheduledEndsAt: string;
  readonly nowMs: number;
  readonly softCloseRulesVersion: string;
}): Result<{ readonly startsAtMs: number; readonly scheduledEndsAtMs: number; readonly durationMs: number }, AppError> {
  if (!rulesFor(opts.softCloseRulesVersion)) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'softCloseRulesVersion', code: 'UNSUPPORTED_RULES_VERSION' }] }));
  }
  if (!isTimestamp(opts.startsAt) || !isTimestamp(opts.scheduledEndsAt)) {
    return err(reserveErrors.make('AUCTIONS_SCHEDULE_INVALID'));
  }
  const startsAtMs = parseIso(opts.startsAt);
  const scheduledEndsAtMs = parseIso(opts.scheduledEndsAt);
  const durationMs = scheduledEndsAtMs - startsAtMs;
  if (durationMs < MIN_AUCTION_DURATION_MS || durationMs > MAX_AUCTION_DURATION_MS) {
    return err(reserveErrors.make('AUCTIONS_SCHEDULE_INVALID'));
  }
  if (startsAtMs < opts.nowMs - MAX_START_PAST_SKEW_MS || startsAtMs > opts.nowMs + MAX_START_AHEAD_MS) {
    return err(reserveErrors.make('AUCTIONS_SCHEDULE_INVALID'));
  }
  return ok({ startsAtMs, scheduledEndsAtMs, durationMs });
}

/** Computes `acceptBy = min(signingTime + 24h, startsAt + 5m)` per V10. */
export function computeAcceptByIso(signingTimeMs: number, startsAtMs: number): string {
  const bySign = signingTimeMs + ACCEPT_BY_SIGN_WINDOW_MS;
  const byStart = startsAtMs + ACCEPT_BY_START_GRACE_MS;
  return new Date(Math.min(bySign, byStart)).toISOString();
}

/** Projects an Auction to its P0 public representation, strictly stripping reservePrice and reserveSalt. */
export function toPublicProjection(auction: AuctionData): AuctionPublicProjection {
  return {
    id: auction.id,
    ...(auction.listingId !== undefined ? { listingId: auction.listingId } : {}),
    ...(auction.listingCid !== undefined ? { listingCid: auction.listingCid } : {}),
    listingCidHistory: auction.listingCidHistory,
    sellerId: auction.sellerId,
    hostRelayId: auction.hostRelayId,
    hostKeyId: auction.hostKeyId,
    currency: auction.currency,
    startPrice: auction.startPrice,
    ...(auction.reserveCommitment !== undefined ? { reserveCommitment: auction.reserveCommitment } : {}),
    incrementTable: auction.incrementTable,
    softCloseRulesVersion: auction.softCloseRulesVersion,
    startsAt: auction.startsAt,
    scheduledEndsAt: auction.scheduledEndsAt,
    ...(auction.acceptBy !== undefined ? { acceptBy: auction.acceptBy } : {}),
    currentEndsAt: auction.currentEndsAt,
    extensionCount: auction.extensionCount,
    ...(auction.currentPrice !== undefined ? { currentPrice: auction.currentPrice } : {}),
    bidCount: auction.bidCount,
    reserveMet: auction.reserveMet,
    ...(auction.termsCid !== undefined ? { termsCid: auction.termsCid } : {}),
    status: auction.status,
    ...(auction.cancelReason !== undefined ? { cancelReason: auction.cancelReason } : {}),
    ...(auction.freeze !== undefined ? { freeze: auction.freeze } : {}),
    createdAt: auction.createdAt,
  };
}

/** Evaluates N11 edit-lock status for a listing against its active auction. */
export function evaluateEditLock(
  auction: AuctionData | undefined,
  nowMs: number,
): { readonly locked: boolean; readonly bidCount: number; readonly lastKnownAt?: string; readonly auctionId?: string } {
  if (!auction) return { locked: false, bidCount: 0 };
  if (auction.status === 'frozen') {
    return {
      locked: true,
      bidCount: auction.bidCount,
      ...(auction.lastKnownAt ? { lastKnownAt: auction.lastKnownAt } : {}),
      auctionId: auction.id,
    };
  }
  const mayHaveBids = auction.status === 'open' || auction.status === 'cancel_pending' || auction.status === 'needs_host_check';
  if (mayHaveBids && auction.bidCount > 0) {
    return {
      locked: true,
      bidCount: auction.bidCount,
      ...(auction.lastKnownAt ? { lastKnownAt: auction.lastKnownAt } : {}),
      auctionId: auction.id,
    };
  }
  if (auction.status === 'open') {
    const knownMs = auction.lastKnownAt ? parseIso(auction.lastKnownAt) : parseIso(auction.startsAt);
    if (nowMs - knownMs > EDIT_LOCK_EVIDENCE_STALE_MS) {
      return {
        locked: true,
        bidCount: auction.bidCount,
        ...(auction.lastKnownAt ? { lastKnownAt: auction.lastKnownAt } : {}),
        auctionId: auction.id,
      };
    }
  }
  return {
    locked: false,
    bidCount: auction.bidCount,
    ...(auction.lastKnownAt ? { lastKnownAt: auction.lastKnownAt } : {}),
    auctionId: auction.id,
  };
}

export function intervalsOverlap(aFromIso: string, aToIso: string, bFromIso: string, bToIso: string): boolean {
  const aFrom = parseIso(aFromIso);
  const aTo = parseIso(aToIso);
  const bFrom = parseIso(bFromIso);
  const bTo = parseIso(bToIso);
  return aFrom <= bTo && bFrom <= aTo;
}
