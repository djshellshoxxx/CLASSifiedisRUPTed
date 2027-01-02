// Shared internal helpers for F18.S02.M01 Community governance (receipts, sweeps, conflict handling, pending inbox).
import {
  appError,
  err,
  ok,
  sha256Hex,
  type AppError,
  type CommandContext,
  type Result,
} from '@classrup/kernel';
import { collectAll } from '../../policy/goods/index.ts';
import {
  COMMUNITY_RELAY_RECEIPT_SCHEMA,
  DECISION_PENDING_EXPIRY_MS,
  MAX_PENDING_STATEMENTS,
  PENDING_TTL_MS,
  communityRelayLogRepo,
  computeContentDigest,
  pendingStatementMachine,
  pendingStatementRepo,
  policyProposalDecided,
  policyProposalRepo,
  proposalMachine,
  utf8JsonLength,
  type CommunityRelayReceipt,
  type PendingStatementData,
  type PendingStatementReason,
  type PolicyProposalData,
  type TrustScope,
} from './model.ts';
import type { CommunityGovernanceOptions } from './ports.ts';

export const nowIso = (ctx: { readonly clock: { now(): number } }): string => new Date(ctx.clock.now()).toISOString();

export async function issueRelayReceipt(
  options: CommunityGovernanceOptions,
  cid: string,
  now: string,
  keyId: string,
): Promise<CommunityRelayReceipt> {
  if (options.signRelayReceipt) {
    return options.signRelayReceipt(cid, now);
  }
  const relayId = options.relayId?.() ?? 'relay:local';
  const digest = await sha256Hex(`${relayId}|${cid}|${now}`);
  return {
    schema: COMMUNITY_RELAY_RECEIPT_SCHEMA,
    relayId,
    receivedAt: now,
    cid,
    keyId,
    sig: `sig-${digest.slice(0, 40)}`,
  };
}

/** Sliding-window relay rate check stored in communityRelayLogRepo. */
export function checkAndRecordRelayRate(
  ctx: CommandContext,
  bucketId: string,
  windowMs: number,
  maxCount: number,
): Result<void, AppError> {
  const repo = ctx.tx.repo(communityRelayLogRepo);
  const rec = repo.get(bucketId);
  const nowMs = ctx.clock.now();
  const recent = (rec?.data.timestamps ?? []).filter((t) => Date.parse(t) > nowMs - windowMs);
  if (recent.length >= maxCount) {
    const oldest = Date.parse(recent[0]!);
    return err(appError('RATE_LIMITED', { retryAfterMs: Math.max(1, oldest + windowMs - nowMs) }));
  }
  const saved = repo.put(bucketId, { timestamps: [...recent, new Date(nowMs).toISOString()] }, { expectedRevision: rec?.revision ?? 0 });
  return saved.ok ? ok(undefined) : saved;
}

/** Discards pending statements whose expiresAt <= now. */
export function sweepExpiredPendingStatements(ctx: CommandContext): number {
  const repo = ctx.tx.repo(pendingStatementRepo);
  const nowMs = ctx.clock.now();
  const now = new Date(nowMs).toISOString();
  let discarded = 0;
  for (const r of collectAll(repo, { status: 'pending' })) {
    if (Date.parse(r.data.expiresAt) <= nowMs) {
      const next = pendingStatementMachine.next('pending', 'discard');
      if (!next.ok) continue;
      if (repo.put(r.id, { ...r.data, status: next.value, updatedAt: now }, { expectedRevision: r.revision }).ok) {
        discarded += 1;
      }
    }
  }
  return discarded;
}

/**
 * Advances open_for_comment proposals whose anchored commentEndsAt has elapsed to decision_pending,
 * and marks publisher-owned decision_pending proposals withdrawn after 60 days without a decision.
 */
export function sweepCommentPeriods(ctx: CommandContext, localPublisherId?: string): {
  readonly movedToPending: string[];
  readonly expiredToWithdrawn: string[];
} {
  const repo = ctx.tx.repo(policyProposalRepo);
  const nowMs = ctx.clock.now();
  const now = new Date(nowMs).toISOString();
  const movedToPending: string[] = [];
  const expiredToWithdrawn: string[] = [];

  for (const r of collectAll(repo, { status: 'open_for_comment' })) {
    if (r.data.commentEndsAt && Date.parse(r.data.commentEndsAt) <= nowMs) {
      const next = proposalMachine.next('open_for_comment', 'period_ended');
      if (next.ok && repo.put(r.id, { ...r.data, status: next.value, updatedAt: now }, { expectedRevision: r.revision }).ok) {
        movedToPending.push(r.id);
      }
    }
  }

  if (localPublisherId) {
    for (const r of collectAll(repo, { status: 'decision_pending' })) {
      if (
        r.data.publisherId === localPublisherId &&
        r.data.commentEndsAt &&
        Date.parse(r.data.commentEndsAt) + DECISION_PENDING_EXPIRY_MS <= nowMs
      ) {
        const next = proposalMachine.next('decision_pending', 'withdraw');
        if (next.ok && repo.put(r.id, { ...r.data, status: next.value, updatedAt: now }, { expectedRevision: r.revision }).ok) {
          expiredToWithdrawn.push(r.id);
        }
      }
    }
  }

  return { movedToPending, expiredToWithdrawn };
}

/** Holds an inbound statement in the F18.S02.M01 pending inbox with dedupe, supersession, and 200-cap eviction. */
export function holdPendingStatementRecord(
  ctx: CommandContext,
  input: {
    readonly envelope: { readonly cid: string; readonly type: string; readonly [k: string]: unknown };
    readonly receipt?: CommunityRelayReceipt | undefined;
    readonly scope: TrustScope;
    readonly publisherDid: string;
    readonly reason: PendingStatementReason;
    readonly ownerModule: string;
    readonly targetKey?: string | undefined;
  },
): Result<{ readonly pendingId: string; readonly expiresAt: string }, AppError> {
  sweepExpiredPendingStatements(ctx);
  const repo = ctx.tx.repo(pendingStatementRepo);
  const existing = collectAll(repo, { cid: input.envelope.cid })[0];
  if (existing && existing.data.status === 'pending') {
    return ok({ pendingId: existing.id, expiresAt: existing.data.expiresAt });
  }
  const now = nowIso(ctx);
  const expiresAt = new Date(ctx.clock.now() + PENDING_TTL_MS).toISOString();

  // Supersede older pending entries from same publisher + scope + targetKey.
  if (input.targetKey !== undefined) {
    for (const r of collectAll(repo, { publisher: input.publisherDid })) {
      if (r.data.status === 'pending' && r.data.scope === input.scope && r.data.targetKey === input.targetKey) {
        const next = pendingStatementMachine.next('pending', 'discard');
        if (next.ok) {
          repo.put(r.id, { ...r.data, status: next.value, updatedAt: now }, { expectedRevision: r.revision });
        }
      }
    }
  }

  // Enforce cap of MAX_PENDING_STATEMENTS (200), oldest discarded first.
  const activePending = collectAll(repo, { status: 'pending' }).sort(
    (a, b) => Date.parse(a.data.receivedAt) - Date.parse(b.data.receivedAt),
  );
  if (activePending.length >= MAX_PENDING_STATEMENTS) {
    const excess = activePending.length - MAX_PENDING_STATEMENTS + 1;
    for (const old of activePending.slice(0, excess)) {
      const next = pendingStatementMachine.next('pending', 'discard');
      if (next.ok) {
        repo.put(old.id, { ...old.data, status: next.value, updatedAt: now }, { expectedRevision: old.revision });
      }
    }
  }

  const pendingId = ctx.ids.next();
  const data: PendingStatementData = {
    statementCid: input.envelope.cid,
    statementType: input.envelope.type,
    scope: input.scope,
    publisherDid: input.publisherDid,
    ...(input.targetKey !== undefined ? { targetKey: input.targetKey } : {}),
    envelope: input.envelope,
    ...(input.receipt ? { receipt: input.receipt } : {}),
    reason: input.reason,
    ownerModule: input.ownerModule,
    receivedAt: now,
    expiresAt,
    status: 'pending',
    updatedAt: now,
  };
  const saved = repo.put(pendingId, data, { expectedRevision: 0 });
  if (!saved.ok) return saved;
  return ok({ pendingId, expiresAt });
}

/** Releases matching pending statements through PendingApplyPort when trust is granted or resumed. */
export async function releasePendingForPublisher(
  ctx: CommandContext,
  options: CommunityGovernanceOptions,
  publisherDid: string,
  scopes: readonly TrustScope[],
  allowedReasons: readonly PendingStatementReason[],
): Promise<number> {
  sweepExpiredPendingStatements(ctx);
  const repo = ctx.tx.repo(pendingStatementRepo);
  const scopeSet = new Set(scopes);
  const reasonSet = new Set(allowedReasons);
  const now = nowIso(ctx);
  let released = 0;

  for (const r of collectAll(repo, { publisher: publisherDid })) {
    if (r.data.status !== 'pending') continue;
    if (!scopeSet.has(r.data.scope) || !reasonSet.has(r.data.reason)) continue;
    const handler = options.pendingApplyHandlers?.[r.data.statementType];
    if (!handler) continue;
    try {
      const res = await handler(ctx, {
        envelope: r.data.envelope,
        ...(r.data.receipt ? { receipt: r.data.receipt } : {}),
        ownerConfirmed: false,
      });
      if (res.applied) {
        const next = pendingStatementMachine.next('pending', 'apply');
        if (next.ok && repo.put(r.id, { ...r.data, status: next.value, updatedAt: now }, { expectedRevision: r.revision }).ok) {
          released += 1;
        }
      } else if (res.pendingReason && res.pendingReason !== r.data.reason) {
        repo.put(r.id, { ...r.data, reason: res.pendingReason, updatedAt: now }, { expectedRevision: r.revision });
      }
    } catch {
      // Leave pending on handler failure.
    }
  }
  return released;
}

/** Emits governance.policy_proposal.decided carrying proposedChange (<= 16 KiB) or proposedChangeCid. */
export async function emitProposalDecided(
  ctx: CommandContext,
  proposalId: string,
  revision: number,
  proposal: PolicyProposalData,
  outcome: 'approved' | 'rejected' | 'conflicted',
  scope: 'vault' | 'relay',
): Promise<void> {
  const inlineOk = utf8JsonLength(proposal.proposedChange) <= 16 * 1024;
  const proposedChangeCid = inlineOk ? undefined : await computeContentDigest(proposal.proposedChange);
  ctx.emit(policyProposalDecided, {
    aggregate: { type: 'policy_proposal', id: proposalId },
    revision,
    payload: {
      proposalId,
      publisherId: proposal.publisherId,
      ...(proposal.deciderId ? { deciderId: proposal.deciderId } : {}),
      outcome,
      targetType: proposal.targetType,
      targetRefs: [...proposal.targetRefs],
      ...(inlineOk ? { proposedChange: proposal.proposedChange } : { proposedChangeCid }),
      changeDigest: proposal.changeDigest,
      ...(proposal.proposalCid ? { proposalStatementCid: proposal.proposalCid } : {}),
      ...(proposal.decisionCid ? { decisionCid: proposal.decisionCid } : {}),
      changelogEntry: proposal.changelogEntry,
      ...(proposal.validUntil ? { validUntil: proposal.validUntil } : {}),
      scope,
    },
  });
}

/** Paginates a deterministically sorted list by string id cursor. */
export function paginateById<T extends { readonly id: string }>(
  items: readonly T[],
  limit: number,
  cursor?: string,
): { readonly slice: T[]; readonly nextCursor?: string } {
  const start = cursor ? items.findIndex((item) => item.id > cursor) : 0;
  const offset = start < 0 ? items.length : start;
  const slice = items.slice(offset, offset + limit);
  const last = slice[slice.length - 1];
  const nextCursor = offset + limit < items.length && last ? last.id : undefined;
  return nextCursor !== undefined ? { slice, nextCursor } : { slice };
}
