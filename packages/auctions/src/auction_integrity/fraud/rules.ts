// F04.S02.M03 Auction fraud review: state machine, voidability rules, and immutable hash-chained audit trail.
import { defineMachine, err, ok, parseIso, type AppError, type ReadScope, type Result, type WriteScope } from '@classrup/kernel';
import { jcs, sha256Base64url } from '@classrup/security';
import type { AuctionResultData } from '../../auction_lifecycle/close/index.ts';
import {
  REVIEW_STATUSES,
  VOID_WINDOW_MAX_MS,
  fraudErrors,
  type ReviewAuditAction,
  type ReviewStatus,
} from './constants.ts';
import { reviewAuditRepo, type ReviewAuditData } from './schema.ts';

const ENCODER = new TextEncoder();

export const reviewMachine = defineMachine({
  initial: 'opened' as ReviewStatus,
  terminal: ['voided', 'dismissed'] as const satisfies readonly ReviewStatus[],
  transitions: [
    { from: 'opened', to: 'in_review', on: 'assign' },
    { from: 'opened', to: 'dismissed', on: 'dismiss' },
    { from: 'in_review', to: 'dismissed', on: 'dismiss' },
    { from: 'in_review', to: 'in_review', on: 'cancel_auction' },
    { from: 'in_review', to: 'void_proposed', on: 'propose_void' },
    { from: 'void_proposed', to: 'voided', on: 'confirm_void' },
    { from: 'void_proposed', to: 'in_review', on: 'reject_or_lapse_void' },
  ],
});

export const REVIEW_AUDIT_GENESIS_HASH = `sha256-${sha256Base64url(ENCODER.encode(jcs({ genesis: 'classrup.auctions.review_audit/v1' })))}`;

export function computeReviewAuditHash(entry: {
  readonly reviewId: string;
  readonly auctionId: string;
  readonly seq: number;
  readonly action: ReviewAuditAction;
  readonly actorId: string;
  readonly at: string;
  readonly prevHash: string;
  readonly summary: string;
}): string {
  return `sha256-${sha256Base64url(ENCODER.encode(jcs(entry)))}`;
}

export function loadReviewAuditEntries(scope: ReadScope, reviewId: string): ReviewAuditData[] {
  const page = scope.repo(reviewAuditRepo).query({ where: { review: reviewId }, limit: 500 });
  if (!page.ok) return [];
  return page.value.items.map((r) => r.data).sort((a, b) => a.seq - b.seq);
}

/** Appends one immutable hash-chained audit entry to `auctions.review_audit`. */
export function appendReviewAudit(
  tx: WriteScope,
  input: {
    readonly tenantId: string;
    readonly reviewId: string;
    readonly auctionId: string;
    readonly action: ReviewAuditAction;
    readonly actorId: string;
    readonly at: string;
    readonly summary: string;
  },
): Result<ReviewAuditData, AppError> {
  const entries = loadReviewAuditEntries(tx, input.reviewId);
  const last = entries[entries.length - 1];
  const seq = (last?.seq ?? 0) + 1;
  const prevHash = last?.hash ?? REVIEW_AUDIT_GENESIS_HASH;
  const hash = computeReviewAuditHash({
    reviewId: input.reviewId,
    auctionId: input.auctionId,
    seq,
    action: input.action,
    actorId: input.actorId,
    at: input.at,
    prevHash,
    summary: input.summary,
  });
  const id = `${input.reviewId}:${String(seq).padStart(6, '0')}`;
  const record: ReviewAuditData = {
    id,
    tenantId: input.tenantId,
    reviewId: input.reviewId,
    auctionId: input.auctionId,
    seq,
    action: input.action,
    actorId: input.actorId,
    at: input.at,
    prevHash,
    hash,
    summary: input.summary,
  };
  const put = tx.repo(reviewAuditRepo).put(id, record, { expectedRevision: 0 });
  return put.ok ? ok(record) : put;
}

/** Verifies the hash chain integrity of a review's immutable audit trail. */
export function verifyReviewAuditChain(entries: readonly ReviewAuditData[]): boolean {
  const sorted = [...entries].sort((a, b) => a.seq - b.seq);
  let prev = REVIEW_AUDIT_GENESIS_HASH;
  for (let i = 0; i < sorted.length; i++) {
    const e = sorted[i]!;
    if (e.seq !== i + 1 || e.prevHash !== prev) return false;
    const expected = computeReviewAuditHash({
      reviewId: e.reviewId,
      auctionId: e.auctionId,
      seq: e.seq,
      action: e.action,
      actorId: e.actorId,
      at: e.at,
      prevHash: e.prevHash,
      summary: e.summary,
    });
    if (expected !== e.hash) return false;
    prev = e.hash;
  }
  return true;
}

/** V05: checks whether a host result is voidable (won, not already voided, closed <= 60 days ago). */
export function checkResultVoidable(
  result: AuctionResultData | undefined,
  nowMs: number,
): Result<AuctionResultData, AppError> {
  if (!result) return err(fraudErrors.make('AUCTIONS_RESULT_NOT_VOIDABLE', { params: { reason: 'not_closed' } }));
  if (result.outcome !== 'won') return err(fraudErrors.make('AUCTIONS_RESULT_NOT_VOIDABLE', { params: { reason: 'unsold' } }));
  if (result.state === 'voided' || result.hostVoid !== undefined) {
    return err(fraudErrors.make('AUCTIONS_RESULT_NOT_VOIDABLE', { params: { reason: 'already_voided' } }));
  }
  const closedMs = parseIso(result.closedAtHost);
  if (nowMs - closedMs > VOID_WINDOW_MAX_MS) {
    return err(fraudErrors.make('AUCTIONS_RESULT_NOT_VOIDABLE', { params: { reason: 'window_expired' } }));
  }
  return ok(result);
}
