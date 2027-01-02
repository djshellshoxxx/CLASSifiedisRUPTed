// F04.S01.M03 Auction close: state machine, winner commitment, second-chance context UUID, and candidate ranking.
import { defineMachine, uuidV8FromDigest } from '@classrup/kernel';
import { encodeBase64url, jcs, sha256, sha256Base64url } from '@classrup/security';
import type { BidData } from '../bids/index.ts';
import { MAX_SECOND_CHANCE_CANDIDATES, RESULT_STATES, type ResultState } from './constants.ts';
import type { SecondChanceCandidateEntry } from './schema.ts';

const ENCODER = new TextEncoder();

export const resultMachine = defineMachine({
  initial: 'determined' as ResultState,
  terminal: ['unsold', 'completed', 'failed', 'voided'] as const satisfies readonly ResultState[],
  transitions: [
    { from: 'determined', to: 'recorded', on: 'record' },
    { from: 'determined', to: 'unsold', on: 'unsold' },
    { from: 'determined', to: 'pending_deal', on: 'open_deal' },
    { from: 'determined', to: 'failed', on: 'fail' },
    { from: 'pending_deal', to: 'awaiting_payment', on: 'deal_opened' },
    { from: 'pending_deal', to: 'voided', on: 'void' },
    { from: 'awaiting_payment', to: 'completed', on: 'deal_completed' },
    { from: 'awaiting_payment', to: 'non_payment', on: 'report_non_payment' },
    { from: 'awaiting_payment', to: 'voided', on: 'void' },
    { from: 'non_payment', to: 'completed', on: 'deal_completed' },
    { from: 'non_payment', to: 'second_chance_offered', on: 'offer_second_chance' },
    { from: 'non_payment', to: 'failed', on: 'fail' },
    { from: 'non_payment', to: 'voided', on: 'void' },
    { from: 'recorded', to: 'second_chance_offered', on: 'receive_second_chance_offer' },
    { from: 'recorded', to: 'voided', on: 'void' },
    { from: 'second_chance_offered', to: 'pending_deal', on: 'accept_second_chance' },
    { from: 'second_chance_offered', to: 'failed', on: 'fail' },
    { from: 'second_chance_offered', to: 'recorded', on: 'decline_as_candidate' },
    { from: 'second_chance_offered', to: 'voided', on: 'void' },
  ],
});

/** Generates a 16-byte random base64url salt for winner key commitment. */
export function generateWinnerSalt(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return encodeBase64url(bytes);
}

/** Winner commitment hash `sha256-` over canonical `{ winnerId, salt }` via `@classrup/security`. */
export function computeWinnerCommitment(winnerId: string, winnerSalt: string): string {
  const canonical = jcs({ winnerId, salt: winnerSalt });
  return `sha256-${sha256Base64url(ENCODER.encode(canonical))}`;
}

export function verifyWinnerCommitment(winnerId: string, winnerSalt: string, expectedCommitment: string): boolean {
  const actual = computeWinnerCommitment(winnerId, winnerSalt);
  if (actual.length !== expectedCommitment.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual.charCodeAt(i) ^ expectedCommitment.charCodeAt(i);
  return diff === 0;
}

/** Deterministic UUIDv8 derived from the first 16 bytes of SHA-256(offerCid) for second-chance Deal contextRef (PS-034). */
export function secondChanceContextId(offerCid: string): string {
  return uuidV8FromDigest(sha256(ENCODER.encode(offerCid)));
}

/**
 * Ranks up to 3 eligible second-chance candidates from the auction's bid records (V05):
 * - excludes the winner and any bidder who retracted
 * - uses each candidate's highest accepted visible bid (`lastVisibleBid`)
 * - filters to `lastVisibleBid >= reserveMinor` when a reserve exists
 * - deterministic sort: highest visible bid desc, tie-break by lowest first-reaching `seq` asc.
 */
export function rankSecondChanceCandidates(opts: {
  readonly bids: readonly BidData[];
  readonly winnerId: string;
  readonly currency: string;
  readonly reserveMinor?: bigint;
}): SecondChanceCandidateEntry[] {
  const retracted = new Set<string>();
  for (const b of opts.bids) {
    if (b.kind === 'retraction' || b.status === 'retracted') retracted.add(b.bidderId);
  }

  const bestByBidder = new Map<string, { readonly amountMinor: bigint; readonly seq: number }>();
  for (const b of opts.bids) {
    if (b.bidderId === opts.winnerId || retracted.has(b.bidderId)) continue;
    if (b.kind !== 'manual' && b.kind !== 'proxy') continue;
    if (b.status === 'rejected' || b.status === 'not_placed') continue;
    if (!b.amount || b.seq === undefined) continue;
    const amt = BigInt(b.amount.amount);
    const prev = bestByBidder.get(b.bidderId);
    if (!prev || amt > prev.amountMinor) {
      bestByBidder.set(b.bidderId, { amountMinor: amt, seq: b.seq });
    }
  }

  const eligible: { readonly candidateId: string; readonly amountMinor: bigint; readonly seq: number }[] = [];
  for (const [candidateId, info] of bestByBidder.entries()) {
    if (opts.reserveMinor !== undefined && info.amountMinor < opts.reserveMinor) continue;
    eligible.push({ candidateId, amountMinor: info.amountMinor, seq: info.seq });
  }

  eligible.sort((a, b) => {
    if (b.amountMinor !== a.amountMinor) return b.amountMinor > a.amountMinor ? 1 : -1;
    if (a.seq !== b.seq) return a.seq - b.seq;
    return a.candidateId < b.candidateId ? -1 : 1;
  });

  return eligible.slice(0, MAX_SECOND_CHANCE_CANDIDATES).map((e) => ({
    candidateId: e.candidateId,
    lastVisibleBid: { amount: e.amountMinor.toString(), currency: opts.currency },
  }));
}
