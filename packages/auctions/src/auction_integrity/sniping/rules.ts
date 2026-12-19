// F04.S02.M02 pure decision rules: qualification (V01-V03), chain arithmetic and host-time monotonicity.
// No I/O, no clock: every input is host-side data (PS-038-02.R01) and every outcome is deterministic.
import { appError, defineErrors, err, isTimestamp, ok, parseIso, type AppError, type Result } from '@classrup/kernel';
import { MAX_EXTENSIONS, type SoftCloseRules } from './constants.ts';
import type { ExtensionData, TriggerKind } from './schema.ts';

/** Module error codes (PS-038-04 module errors); the common CTR-ERR-001 codes are used unchanged. */
export const extensionErrors = defineErrors({
  /** The entry does not qualify for an extension; internal, never shown to bidders. */
  AUCTIONS_EXTENSION_NOT_QUALIFIED: { status: 409, retryable: false },
  /** Thirty extensions have been used; internal, never shown to bidders. */
  AUCTIONS_EXTENSION_LIMIT: { status: 409, retryable: false },
  /** An extension failed signature, rules version, sequence or previous-end checks in a vault; quarantined. */
  AUCTIONS_EXTENSION_INVALID: { status: 422, retryable: false },
});
export type ExtensionErrorCode = keyof typeof extensionErrors.codes;

export type NotQualifiedReason = 'trigger_kind' | 'no_visible_amount' | 'not_in_window' | 'after_end' | 'invalid_input';

export interface DecisionInput {
  readonly rules: SoftCloseRules;
  readonly triggerKind: TriggerKind;
  readonly hasVisibleAmount: boolean;
  /** Effective host time (already made non-decreasing by effectiveHostTimeMs), epoch ms. */
  readonly hostTimeMs: number;
  readonly currentEndsAtMs: number;
  /** Extensions used so far; the next one is number extensionCount + 1. */
  readonly extensionCount: number;
}

export type ExtensionDecision =
  | {
      readonly extend: true;
      readonly seq: number;
      readonly previousEndsAtMs: number;
      readonly newEndsAtMs: number;
      readonly remainingMs: number;
    }
  | {
      readonly extend: false;
      readonly code: 'AUCTIONS_EXTENSION_NOT_QUALIFIED' | 'AUCTIONS_EXTENSION_LIMIT';
      readonly reason: NotQualifiedReason | 'limit_reached';
    };

function isInt(n: number): boolean {
  return Number.isSafeInteger(n);
}

/** Largest instant an RFC 3339 timestamp (4-digit year, ID-7) can express: 9999-12-31T23:59:59.999Z. */
export const MAX_TIMESTAMP_MS = 253_402_300_799_999;

/**
 * Decides whether an accepted bid extends the auction. V01: only a bidder-submitted manual or proxy bid with a visible
 * amount qualifies. V02: host time is strictly before the end and at most windowMs before it. V03: fewer than the cap.
 * Anything malformed fails closed as not qualified; non-qualifying entries are never errors for the bidder (R03).
 */
export function decideExtension(i: DecisionInput): ExtensionDecision {
  if (!isInt(i.hostTimeMs) || !isInt(i.currentEndsAtMs) || !isInt(i.extensionCount) || i.extensionCount < 0) {
    return { extend: false, code: 'AUCTIONS_EXTENSION_NOT_QUALIFIED', reason: 'invalid_input' };
  }
  if (i.triggerKind !== 'manual' && i.triggerKind !== 'proxy') {
    return { extend: false, code: 'AUCTIONS_EXTENSION_NOT_QUALIFIED', reason: 'trigger_kind' };
  }
  if (i.hasVisibleAmount !== true) {
    return { extend: false, code: 'AUCTIONS_EXTENSION_NOT_QUALIFIED', reason: 'no_visible_amount' };
  }
  if (i.currentEndsAtMs + i.rules.extensionMs > MAX_TIMESTAMP_MS) {
    // the moved end would not be a valid timestamp: refuse instead of producing a record that cannot be stored
    return { extend: false, code: 'AUCTIONS_EXTENSION_NOT_QUALIFIED', reason: 'invalid_input' };
  }
  const remainingMs = i.currentEndsAtMs - i.hostTimeMs;
  if (remainingMs <= 0) return { extend: false, code: 'AUCTIONS_EXTENSION_NOT_QUALIFIED', reason: 'after_end' };
  if (remainingMs > i.rules.windowMs) return { extend: false, code: 'AUCTIONS_EXTENSION_NOT_QUALIFIED', reason: 'not_in_window' };
  if (i.extensionCount >= i.rules.maxExtensions) return { extend: false, code: 'AUCTIONS_EXTENSION_LIMIT', reason: 'limit_reached' };
  return {
    extend: true,
    seq: i.extensionCount + 1,
    previousEndsAtMs: i.currentEndsAtMs,
    newEndsAtMs: i.currentEndsAtMs + i.rules.extensionMs,
    remainingMs,
  };
}

/**
 * hostTime never decreases: the maximum of the caller's reading, the last ledger time and the last extension time, so an
 * NTP step backwards can never make remaining time grow (edge case, T10).
 */
export function effectiveHostTimeMs(...candidates: readonly (number | undefined)[]): number {
  let best = Number.NEGATIVE_INFINITY;
  for (const c of candidates) if (c !== undefined && Number.isFinite(c) && c > best) best = c;
  return best;
}

export function extensionsLeft(rules: SoftCloseRules, used: number): number {
  return Math.max(0, Math.min(rules.maxExtensions, MAX_EXTENSIONS) - used);
}

export interface ChainState {
  readonly lastSeq: number;
  readonly lastCid: string | null;
  readonly endsAt: string;
  readonly lastHostTime: string | null;
  /** Trigger bid sequence of the newest extension; every later extension must be triggered by a strictly later bid. */
  readonly lastTriggerBidSeq: number | null;
}

/** State of an auction's extension chain from its stored rows (any order) and the scheduled end. */
export function chainStateOf(scheduledEndsAt: string, rows: readonly Pick<ExtensionData, 'seq' | 'statementCid' | 'newEndsAt' | 'hostTime' | 'triggerBidSeq'>[]): ChainState {
  let last: Pick<ExtensionData, 'seq' | 'statementCid' | 'newEndsAt' | 'hostTime' | 'triggerBidSeq'> | undefined;
  for (const r of rows) if (!last || r.seq > last.seq) last = r;
  return last
    ? { lastSeq: last.seq, lastCid: last.statementCid, endsAt: last.newEndsAt, lastHostTime: last.hostTime, lastTriggerBidSeq: last.triggerBidSeq }
    : { lastSeq: 0, lastCid: null, endsAt: scheduledEndsAt, lastHostTime: null, lastTriggerBidSeq: null };
}

export type HistoryIssue =
  | 'seq_gap'
  | 'previous_end_mismatch'
  | 'chain_mismatch'
  | 'duration_invalid'
  | 'window_invalid'
  | 'time_regression'
  | 'trigger_regression'
  | 'rules_version_mismatch'
  | 'terms_mismatch'
  | 'scheduled_end_invalid'
  | 'over_cap';

/**
 * Pure structural check of a stored history (sorted by seq): consecutive from 1, previousEndsAt chaining from the
 * scheduled end, constant extension, window invariant, non-decreasing host time, prev links, one rules version and terms.
 * Signatures are verified separately (verify.ts); import and host-restore use both (PS-038-10.R02, T14).
 */
export function checkHistoryShape(
  scheduledEndsAt: string,
  rules: SoftCloseRules,
  termsCid: string,
  rows: readonly ExtensionData[],
): Result<void, { readonly issue: HistoryIssue; readonly seq: number }> {
  if (rows.length > rules.maxExtensions) return err({ issue: 'over_cap', seq: rows.length });
  // the scheduled end comes from a port: a malformed value is a coded error, never a thrown RangeError (CTR-ERR-001 ERR-3)
  if (!isTimestamp(scheduledEndsAt)) return err({ issue: 'scheduled_end_invalid', seq: 0 });
  let expectedEnd = parseIso(scheduledEndsAt);
  let lastHost = Number.NEGATIVE_INFINITY;
  let lastCid: string | null = null;
  let lastTrigger = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const seq = i + 1;
    if (r.seq !== seq) return err({ issue: 'seq_gap', seq: r.seq });
    if (r.rulesVersion !== rules.version) return err({ issue: 'rules_version_mismatch', seq });
    if (r.termsCid !== termsCid) return err({ issue: 'terms_mismatch', seq });
    const prevEnd = parseIso(r.previousEndsAt);
    const newEnd = parseIso(r.newEndsAt);
    const host = parseIso(r.hostTime);
    if (prevEnd !== expectedEnd) return err({ issue: 'previous_end_mismatch', seq });
    if (newEnd - prevEnd !== rules.extensionMs) return err({ issue: 'duration_invalid', seq });
    const remaining = prevEnd - host;
    if (remaining <= 0 || remaining > rules.windowMs) return err({ issue: 'window_invalid', seq });
    // Defence in depth only: for softclose-v1 (extension = window) the checks above already imply host_i > previousEnd_i - window
    // = previousEnd_(i-1) > host_(i-1), so no input reaches this branch and it is deliberately not counted as test coverage.
    if (host < lastHost) return err({ issue: 'time_regression', seq });
    if (r.envelope.prev !== lastCid) return err({ issue: 'chain_mismatch', seq });
    if (r.triggerBidSeq <= lastTrigger) return err({ issue: 'trigger_regression', seq });
    expectedEnd = newEnd;
    lastHost = host;
    lastCid = r.statementCid;
    lastTrigger = r.triggerBidSeq;
  }
  return ok(undefined);
}

/** Total shift of the end caused by a chain; never above maxTotalMs (PS-038-01 invariant, acceptance criterion). */
export function totalExtensionMs(rows: readonly Pick<ExtensionData, 'previousEndsAt' | 'newEndsAt'>[]): number {
  let sum = 0;
  for (const r of rows) sum += parseIso(r.newEndsAt) - parseIso(r.previousEndsAt);
  return sum;
}

export function invalidExtension(reason: string, extra: Readonly<Record<string, unknown>> = {}): AppError {
  return extensionErrors.make('AUCTIONS_EXTENSION_INVALID', { params: { reason, ...extra } });
}

export function notFound(): AppError {
  return appError('NOT_FOUND');
}

