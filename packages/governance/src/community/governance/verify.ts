// Pure and read-scope verification logic for F18.S02.M01 (V01-V14, authority delegation, receipt anchoring, conflicts).
import type { ReadScope } from '@classrup/kernel';
import { collectAll } from '../../policy/goods/index.ts';
import {
  AUTHORITY_MIN_TENURE_MS,
  DECISION_VALIDITY_MS,
  HOUR_MS,
  OPENED_AT_CLOCK_SKEW_MS,
  authorityListRepo,
  computeContentDigest,
  policyProposalRepo,
  restrictProposedChange,
  trustedPublisherRepo,
  type AuthorityListData,
  type CommunityRelayReceipt,
  type PolicyProposalData,
  type TrustScope,
} from './model.ts';
import type { CommunityGovernanceOptions, VerifyProposalInput, VerifyProposalOutput } from './ports.ts';

/** Latest verified (non-draft) authority list for `publisherId` anchored no later than `asOfMs`. */
export function findAuthorityListAsOf(
  tx: ReadScope,
  publisherId: string,
  asOfMs: number,
): { readonly id: string; readonly data: AuthorityListData } | undefined {
  const lists = collectAll(tx.repo(authorityListRepo), { publisher: publisherId })
    .filter((r) => r.data.status !== 'draft' && Date.parse(r.data.anchoredAt) <= asOfMs)
    .sort((a, b) => b.data.version - a.data.version);
  return lists[0];
}

/** Latest verified (non-draft) authority list for `publisherId` regardless of time. */
export function findLatestVerifiedAuthorityList(
  tx: ReadScope,
  publisherId: string,
): { readonly id: string; readonly revision: number; readonly data: AuthorityListData } | undefined {
  const lists = collectAll(tx.repo(authorityListRepo), { publisher: publisherId })
    .filter((r) => r.data.status !== 'draft')
    .sort((a, b) => b.data.version - a.data.version);
  return lists[0];
}

/**
 * Checks V04: decider key differs from publisherId and coSignerId, appears with role `decider` in the
 * publisher's latest verified authority list anchored no later than `decidedAtMs`, and was first listed
 * at least 14 days before `proposalReceiptAtMs`.
 */
export function checkDeciderAuthority(
  tx: ReadScope,
  params: {
    readonly publisherId: string;
    readonly deciderId: string;
    readonly coSignerId?: string | undefined;
    readonly proposalReceiptAtMs: number;
    readonly decidedAtMs: number;
  },
): boolean {
  if (params.deciderId === params.publisherId) return false;
  if (params.coSignerId !== undefined && params.deciderId === params.coSignerId) return false;
  const list = findAuthorityListAsOf(tx, params.publisherId, params.decidedAtMs);
  if (!list) return false;
  const entry = list.data.entries.find((e) => e.key === params.deciderId && e.role === 'decider');
  if (!entry) return false;
  const listedAt = Date.parse(entry.firstListedReceiptAt);
  return listedAt <= params.proposalReceiptAtMs - AUTHORITY_MIN_TENURE_MS;
}

/**
 * Checks V13: co-signer key differs from publisherId and is listed with role `cosigner` or `decider`
 * in the publisher's latest verified authority list anchored no later than `asOfMs`.
 */
export function checkCosignerAuthority(
  tx: ReadScope,
  params: {
    readonly publisherId: string;
    readonly coSignerId: string;
    readonly asOfMs: number;
  },
): boolean {
  if (params.coSignerId === params.publisherId) return false;
  const list = findAuthorityListAsOf(tx, params.publisherId, params.asOfMs);
  if (!list) return false;
  return list.data.entries.some((e) => e.key === params.coSignerId && (e.role === 'cosigner' || e.role === 'decider'));
}

/** Checks whether a publisher is trusted (and not paused) for `scope`, including bundled publisher and local publisher. */
export function isPublisherTrustedForScope(
  tx: ReadScope,
  options: CommunityGovernanceOptions,
  publisherDid: string,
  scope: TrustScope,
): { readonly trusted: boolean; readonly paused: boolean; readonly pinned: boolean } {
  const localPub = options.localPublisherId?.() ?? options.localPrincipalId();
  if (localPub && publisherDid === localPub) {
    return { trusted: true, paused: false, pinned: false };
  }
  const bundled = options.bundledPublisherId?.();
  if (bundled && publisherDid === bundled) {
    return { trusted: true, paused: false, pinned: true };
  }
  const rec = tx.repo(trustedPublisherRepo).get(publisherDid)?.data;
  if (!rec) return { trusted: false, paused: false, pinned: false };
  const hasScope = rec.scopes.includes(scope);
  return {
    trusted: hasScope && !rec.paused,
    paused: hasScope && rec.paused,
    pinned: hasScope && rec.pinnedScopes.includes(scope),
  };
}

/** Verifies receipt integrity when a verifier callback is provided, plus matching CID. */
export async function checkRelayReceiptValid(
  options: CommunityGovernanceOptions,
  receipt: CommunityRelayReceipt | undefined,
  expectedCid: string,
): Promise<boolean> {
  if (!receipt || receipt.cid !== expectedCid) return false;
  if (options.verifyRelayReceipt) {
    try {
      return await options.verifyRelayReceipt(receipt, expectedCid);
    } catch {
      return false;
    }
  }
  return true;
}

/** Computes anchored validUntil = min(decidedAt claim, decisionReceipt.receivedAt) + 30 days. */
export function computeAnchoredValidUntil(decidedAtIso: string, decisionReceiptAtIso: string): {
  readonly anchorMs: number;
  readonly validUntilMs: number;
  readonly validUntilIso: string;
} {
  const anchorMs = Math.min(Date.parse(decidedAtIso), Date.parse(decisionReceiptAtIso));
  const validUntilMs = anchorMs + DECISION_VALIDITY_MS;
  return { anchorMs, validUntilMs, validUntilIso: new Date(validUntilMs).toISOString() };
}

/** Checks V11: openedAt >= proposalReceipt - 10 min, and decisionReceipt from same relay >= proposalReceipt + commentPeriodHours. */
export async function checkAnchoredPeriod(
  options: CommunityGovernanceOptions,
  proposal: PolicyProposalData,
): Promise<boolean> {
  if (!proposal.proposalCid || !proposal.proposalReceipt || !proposal.decisionCid || !proposal.decisionReceipt) {
    return false;
  }
  if (!(await checkRelayReceiptValid(options, proposal.proposalReceipt, proposal.proposalCid))) return false;
  if (!(await checkRelayReceiptValid(options, proposal.decisionReceipt, proposal.decisionCid))) return false;
  if (proposal.decisionReceipt.relayId !== proposal.proposalReceipt.relayId) return false;

  const proposalReceiptMs = Date.parse(proposal.proposalReceipt.receivedAt);
  if (proposal.openedAt !== undefined) {
    const openedMs = Date.parse(proposal.openedAt);
    if (openedMs < proposalReceiptMs - OPENED_AT_CLOCK_SKEW_MS) return false;
  }
  const commentEndMs = proposalReceiptMs + proposal.commentPeriodHours * HOUR_MS;
  const decisionReceiptMs = Date.parse(proposal.decisionReceipt.receivedAt);
  return decisionReceiptMs >= commentEndMs;
}

/** Full V04 / V10 / V11 decision verification used by governance.policy_proposal.verify. */
export async function verifyProposalDecision(
  tx: ReadScope,
  options: CommunityGovernanceOptions,
  input: VerifyProposalInput,
): Promise<VerifyProposalOutput> {
  const asOfIsClaim = input.asOfSource === 'publisher_claim';
  const rec = tx.repo(policyProposalRepo).get(input.proposalId);
  if (!rec) {
    return { valid: false, reason: 'decision_unavailable', asOfIsClaim };
  }
  const proposal = rec.data;

  // Check trust in the publisher for scope proposals.
  const trust = isPublisherTrustedForScope(tx, options, proposal.publisherId, 'proposals');
  if (!trust.trusted) {
    return { valid: false, reason: 'untrusted_publisher', asOfIsClaim };
  }

  // Conflict always fails verification.
  if (proposal.status === 'conflicted') {
    return { valid: false, reason: 'conflicted', asOfIsClaim };
  }

  // Must be approved with decision metadata present.
  if (proposal.status !== 'approved' || proposal.outcome !== 'approved' || !proposal.decisionCid || !proposal.deciderId || !proposal.decidedAt) {
    return { valid: false, reason: 'not_approved', asOfIsClaim };
  }

  // Publisher binding.
  if (proposal.publisherId !== input.publisherId) {
    return { valid: false, reason: 'publisher_mismatch', asOfIsClaim };
  }

  // Target type & exact targetRefs subset check.
  if (proposal.targetType !== input.targetType) {
    return { valid: false, reason: 'target_mismatch', asOfIsClaim };
  }
  const approvedTargets = new Set(proposal.targetRefs);
  for (const ref of input.targetRefs) {
    if (!approvedTargets.has(ref)) {
      return { valid: false, reason: 'target_mismatch', asOfIsClaim };
    }
  }

  // Exact content digest check over proposedChange restricted to requested targetRefs.
  const restricted = restrictProposedChange(proposal.proposedChange, input.targetRefs);
  const expectedDigest = await computeContentDigest(restricted);
  if (input.changeDigest !== expectedDigest) {
    return { valid: false, reason: 'content_mismatch', asOfIsClaim };
  }

  // Prior decision replay prevention.
  if (input.priorDecisionCids?.includes(proposal.decisionCid)) {
    return { valid: false, reason: 'already_used', asOfIsClaim };
  }

  // V11 anchored period check via relay receipts (a decision without verifiable receipts returns period_not_elapsed).
  if (!(await checkAnchoredPeriod(options, proposal))) {
    return { valid: false, reason: 'period_not_elapsed', asOfIsClaim };
  }

  // V04 decider delegation & 14-day tenure check.
  const proposalReceiptAtMs = Date.parse(proposal.proposalReceipt!.receivedAt);
  const decidedAtMs = Date.parse(proposal.decidedAt);
  if (
    !checkDeciderAuthority(tx, {
      publisherId: proposal.publisherId,
      deciderId: proposal.deciderId,
      coSignerId: proposal.coSignerId,
      proposalReceiptAtMs,
      decidedAtMs,
    })
  ) {
    return { valid: false, reason: 'decider_unauthorized', asOfIsClaim };
  }

  // V10 activation window check: decision anchor <= asOf <= validUntil (anchor + 30d).
  const { anchorMs, validUntilMs, validUntilIso } = computeAnchoredValidUntil(
    proposal.decidedAt,
    proposal.decisionReceipt!.receivedAt,
  );
  const asOfMs = Date.parse(input.asOf);
  if (Number.isNaN(asOfMs) || asOfMs < anchorMs || asOfMs > validUntilMs) {
    return { valid: false, reason: 'expired', decisionCid: proposal.decisionCid, validUntil: validUntilIso, asOfIsClaim };
  }

  return {
    valid: true,
    decisionCid: proposal.decisionCid,
    validUntil: validUntilIso,
    asOfIsClaim,
  };
}
