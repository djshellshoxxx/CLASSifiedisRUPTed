// F18.S02.M01 Community governance (PS-147): policy change proposals with multi-party cosigning,
// relay-anchored public comment periods, delegated decider authority lists, conflict detection,
// immutable versioned changelogs, user-controlled trusted publishers and the pending-statement inbox.
import {
  appError,
  canonicalJson,
  defineCommand,
  defineQuery,
  defineSubscriber,
  err,
  ok,
  timestamp,
  z,
  type AppError,
  type CommandContext,
  type Result,
} from '@classrup/kernel';
import { collectAll } from '../../policy/goods/index.ts';
import {
  checkAndRecordRelayRate,
  emitProposalDecided,
  holdPendingStatementRecord,
  issueRelayReceipt,
  nowIso,
  paginateById,
  releasePendingForPublisher,
  sweepCommentPeriods,
  sweepExpiredPendingStatements,
} from './helpers.ts';
import {
  AUTHORITY_LIST_TYPE,
  COMMENT_TOMBSTONE_TYPE,
  DAY_MS,
  DECISION_VALIDITY_MS,
  DEFAULT_COMMENT_PERIOD_HOURS,
  GOVERNANCE_MODULE,
  HOUR_MS,
  MAX_ACK_COMMENT_CIDS,
  MAX_ACTIVE_PROPOSALS,
  MAX_AUTHORITY_ENTRIES,
  MAX_COMMENTS_PER_AUTHOR,
  MAX_COMMENTS_PER_KEY_PER_HOUR,
  MAX_COMMENTS_PER_PREFIX_PER_DAY,
  MAX_NEW_KEY_COMMENTS_PER_AUTHOR,
  MAX_NEW_KEY_COMMENTS_PER_PROPOSAL,
  MAX_PERIOD_HOURS,
  MAX_PROPOSED_CHANGE_BYTES,
  MAX_RELAY_UPLOADS_PER_DAY,
  MAX_STATEMENT_BYTES,
  MAX_TARGET_REFS,
  MAX_USER_TRUSTED_PUBLISHERS,
  MIN_EXPEDITED_PERIOD_HOURS,
  MIN_NORMAL_PERIOD_HOURS,
  NEW_KEY_AGE_MS,
  OPENED_AT_CLOCK_SKEW_MS,
  POLICY_COMMENT_TYPE,
  POLICY_COSIGN_TYPE,
  POLICY_DECISION_TYPE,
  POLICY_PROPOSAL_TYPE,
  POLICY_WITHDRAWAL_TYPE,
  authorityEntryInputSchema,
  authorityListPayloadSchema,
  authorityListRepo,
  changelogEntrySchema,
  commentBodySchema,
  commentTombstonePayloadSchema,
  communityRelayReceiptSchema,
  communityRelayStatementRepo,
  computeContentDigest,
  computePublisherFingerprint,
  decisionOutcomeSchema,
  deletionPauseRepo,
  expeditedReasonSchema,
  governanceError,
  looseEnvelopeSchema,
  pendingReasonSchema,
  pendingStatementMachine,
  pendingStatementRepo,
  pendingStatusSchema,
  policyCommentPayloadSchema,
  policyCommentRepo,
  policyCosignPayloadSchema,
  policyCosignRepo,
  policyDecisionPayloadSchema,
  policyProposalOpened,
  policyProposalPayloadSchema,
  policyProposalRepo,
  policyWithdrawalPayloadSchema,
  principalDidSchema,
  privacyDeletionCancelledEvent,
  privacyDeletionRequestedEvent,
  proposalMachine,
  proposalStatusSchema,
  proposalSummarySchema,
  proposalTitleSchema,
  proposedChangeSchema,
  rationaleSchema,
  reasonKeySchema,
  targetTypeSchema,
  trustScopeSchema,
  trustedPublisherRepo,
  utf8JsonLength,
  uuid,
  type AuthorityEntryStored,
  type CommunityRelayReceipt,
  type PolicyComment,
  type PolicyCommentData,
  type PolicyProposal,
  type PolicyProposalData,
  type TrustScope,
} from './model.ts';
import type { CommunityGovernanceOptions, PendingApplyOutcome } from './ports.ts';
import {
  checkCosignerAuthority,
  checkDeciderAuthority,
  checkRelayReceiptValid,
  computeAnchoredValidUntil,
  findAuthorityListAsOf,
  findLatestVerifiedAuthorityList,
  isPublisherTrustedForScope,
  verifyProposalDecision,
} from './verify.ts';

export * from './model.ts';
export * from './ports.ts';
export * from './verify.ts';
export { sweepCommentPeriods, sweepExpiredPendingStatements } from './helpers.ts';

const PROVENANCE = z.strictObject({
  originRelay: z.string().max(200).optional(),
  receivedAt: timestamp(),
});

const validation = (path: string, code: string): AppError => appError('VALIDATION_FAILED', { fields: [{ path, code }] });

function toProposal(id: string, revision: number, data: PolicyProposalData): PolicyProposal {
  return { id, revision, ...data };
}

function toComment(id: string, revision: number, data: PolicyCommentData): PolicyComment {
  return { id, revision, ...data };
}

function validateProposedChangeKeys(
  targetRefs: readonly string[],
  proposedChange: Readonly<Record<string, unknown>>,
): Result<void, AppError> {
  const refSet = new Set(targetRefs);
  if (refSet.size !== targetRefs.length) return err(validation('targetRefs', 'DUPLICATE_TARGET_REF'));
  const keys = Object.keys(proposedChange);
  if (keys.length === 0) return err(validation('proposedChange', 'EMPTY'));
  for (const k of keys) {
    if (!refSet.has(k)) return err(validation('proposedChange', 'UNKNOWN_TARGET_KEY'));
  }
  for (const ref of refSet) {
    if (!Object.prototype.hasOwnProperty.call(proposedChange, ref)) {
      return err(validation('proposedChange', 'MISSING_TARGET_KEY'));
    }
  }
  let size: number;
  try {
    size = utf8JsonLength(proposedChange);
  } catch {
    return err(validation('proposedChange', 'NOT_JSON'));
  }
  if (size > MAX_PROPOSED_CHANGE_BYTES) return err(validation('proposedChange', 'TOO_LARGE'));
  return ok(undefined);
}

function validateAuthorityEntries(
  publisherId: string,
  entries: readonly { readonly key: string; readonly role: 'decider' | 'cosigner' }[],
): Result<void, AppError> {
  if (entries.length < 1 || entries.length > MAX_AUTHORITY_ENTRIES) {
    return err(governanceError('GOVERNANCE_AUTHORITY_LIST_INVALID'));
  }
  const seen = new Set<string>();
  for (const e of entries) {
    if (e.key === publisherId) return err(governanceError('GOVERNANCE_AUTHORITY_LIST_INVALID'));
    if (seen.has(e.key)) return err(governanceError('GOVERNANCE_AUTHORITY_LIST_INVALID'));
    seen.add(e.key);
  }
  return ok(undefined);
}

export function communityGovernanceDefinitions(options: CommunityGovernanceOptions) {
  const publisherOf = (ctx: CommandContext): Result<string, AppError> => {
    const pub = options.localPublisherId?.() ?? options.localPrincipalId();
    return ctx.actor.kind === 'user' && pub !== undefined ? ok(pub) : err(appError('FORBIDDEN'));
  };

  const principalOf = (ctx: CommandContext): Result<string, AppError> => {
    const principal = options.localPrincipalId();
    return ctx.actor.kind === 'user' && principal !== undefined ? ok(principal) : err(appError('FORBIDDEN'));
  };

  const checkSignerKeyActive = async (did: string, signerKey?: string): Promise<boolean> => {
    if (!options.keyStatus) return true;
    return (await options.keyStatus(did, signerKey)) === 'active';
  };

  /** Shared inbound handler for policy_proposal, policy_decision, policy_withdrawal and policy_cosign. */
  async function receiveProposalStatement(
    ctx: CommandContext,
    input: {
      readonly envelope: { readonly cid: string; readonly type: string; readonly [k: string]: unknown };
      readonly receipt?: CommunityRelayReceipt | undefined;
      readonly provenance: { readonly originRelay?: string | undefined; readonly receivedAt: string };
    },
    scope: 'vault' | 'relay',
  ): Promise<
    Result<
      {
        readonly proposalId?: string;
        readonly accepted: boolean;
        readonly status?: string;
        readonly quarantineReason?: string;
        readonly pendingId?: string;
        readonly conflicted?: boolean;
      },
      AppError
    >
  > {
    let size: number;
    try {
      size = utf8JsonLength(input.envelope);
    } catch {
      return err(appError('VALIDATION_FAILED'));
    }
    if (size > MAX_STATEMENT_BYTES) return err(appError('PAYLOAD_TOO_LARGE'));

    const envType = input.envelope.type;
    const supported = [POLICY_PROPOSAL_TYPE, POLICY_DECISION_TYPE, POLICY_WITHDRAWAL_TYPE, POLICY_COSIGN_TYPE];
    if (!supported.includes(envType)) {
      if (
        envType.startsWith('classrup.governance.policy_proposal/') ||
        envType.startsWith('classrup.governance.policy_decision/') ||
        envType.startsWith('classrup.governance.policy_withdrawal/') ||
        envType.startsWith('classrup.governance.policy_cosign/')
      ) {
        return err(appError('UNSUPPORTED_SCHEMA_VERSION'));
      }
      return err(appError('VALIDATION_FAILED'));
    }

    let verified;
    try {
      verified = await options.verifyStatement(structuredClone(input.envelope));
    } catch {
      return err(appError('VALIDATION_FAILED'));
    }
    if (verified.type !== envType || verified.cid !== input.envelope.cid) {
      return err(appError('VALIDATION_FAILED'));
    }
    if (!(await checkSignerKeyActive(verified.author, verified.signerKey))) {
      return ok({ accepted: false, quarantineReason: 'key_revoked' });
    }

    const now = nowIso(ctx);
    const pRepo = ctx.tx.repo(policyProposalRepo);

    if (envType === POLICY_PROPOSAL_TYPE) {
      const parsed = policyProposalPayloadSchema.safeParse(verified.payload);
      if (!parsed.success) return err(appError('VALIDATION_FAILED'));
      const payload = parsed.data;
      if (payload.publisherId !== verified.author) return err(appError('VALIDATION_FAILED'));
      const keysOk = validateProposedChangeKeys(payload.targetRefs, payload.proposedChange);
      if (!keysOk.ok) return keysOk;
      const expectedDigest = await computeContentDigest(payload.proposedChange);
      if (payload.changeDigest !== expectedDigest) return err(appError('VALIDATION_FAILED'));

      if (payload.commentPeriodHours < MIN_NORMAL_PERIOD_HOURS) {
        if (!payload.expedited || !payload.expeditedReason || !payload.coSignerId || payload.coSignerId === payload.publisherId) {
          return err(governanceError('GOVERNANCE_PROPOSAL_PERIOD_INVALID'));
        }
      }

      if (input.receipt) {
        if (!(await checkRelayReceiptValid(options, input.receipt, verified.cid))) {
          return err(governanceError('GOVERNANCE_PROPOSAL_NOT_VALID'));
        }
        // V11: openedAt >= proposal relay receipt time - 10 min.
        if (Date.parse(payload.openedAt) < Date.parse(input.receipt.receivedAt) - OPENED_AT_CLOCK_SKEW_MS) {
          return err(governanceError('GOVERNANCE_PROPOSAL_NOT_VALID'));
        }
      }

      // Vault-scope trust check (unless this vault is the publisher or the requested co-signer/decider).
      const localPrincipal = options.localPrincipalId();
      if (scope === 'vault' && localPrincipal !== payload.publisherId && localPrincipal !== payload.coSignerId) {
        const trust = isPublisherTrustedForScope(ctx.tx, options, payload.publisherId, 'proposals');
        if (!trust.trusted) {
          const held = holdPendingStatementRecord(ctx, {
            envelope: input.envelope,
            receipt: input.receipt,
            scope: 'proposals',
            publisherDid: payload.publisherId,
            reason: trust.paused ? 'paused_publisher' : 'untrusted_publisher',
            ownerModule: GOVERNANCE_MODULE,
            targetKey: payload.proposalId,
          });
          if (!held.ok) return held;
          return ok({ proposalId: payload.proposalId, accepted: false, pendingId: held.value.pendingId });
        }
      }

      const existing = pRepo.get(payload.proposalId);
      const receipt = input.receipt ?? existing?.data.proposalReceipt;
      const commentEndsAt = receipt
        ? new Date(Date.parse(receipt.receivedAt) + payload.commentPeriodHours * HOUR_MS).toISOString()
        : existing?.data.commentEndsAt;
      const plannedCommentEndsAt = new Date(
        Date.parse(payload.openedAt) + payload.commentPeriodHours * HOUR_MS,
      ).toISOString();

      // If existing already has the same proposalCid, update receipt/commentEndsAt idempotently.
      if (existing && existing.data.proposalCid === verified.cid) {
        let nextStatus = existing.data.status;
        if (nextStatus === 'open_for_comment' && commentEndsAt && Date.parse(commentEndsAt) <= ctx.clock.now()) {
          nextStatus = 'decision_pending';
        }
        const saved = pRepo.put(
          existing.id,
          {
            ...existing.data,
            status: nextStatus,
            ...(receipt ? { proposalReceipt: receipt } : {}),
            ...(commentEndsAt ? { commentEndsAt } : {}),
            updatedAt: now,
          },
          { expectedRevision: existing.revision },
        );
        if (!saved.ok) return saved;
        return ok({ proposalId: existing.id, accepted: true, status: nextStatus });
      }

      // Check existing cosign if expedited.
      const existingCosign = collectAll(ctx.tx.repo(policyCosignRepo), { proposalCid: verified.cid })[0];
      const cosignCid = payload.cosignCid ?? existingCosign?.data.cosignCid;

      const initialStatus =
        commentEndsAt && Date.parse(commentEndsAt) <= ctx.clock.now()
          ? ('decision_pending' as const)
          : ('open_for_comment' as const);
      const data: PolicyProposalData = {
        tenantId: ctx.tenantId,
        publisherId: payload.publisherId,
        title: payload.title,
        summary: payload.summary,
        targetType: payload.targetType,
        targetRefs: payload.targetRefs,
        proposedChange: payload.proposedChange,
        changeDigest: payload.changeDigest,
        changelogEntry: payload.changelogEntry,
        commentPeriodHours: payload.commentPeriodHours,
        expedited: payload.expedited,
        ...(payload.expeditedReason ? { expeditedReason: payload.expeditedReason } : {}),
        ...(payload.coSignerId ? { coSignerId: payload.coSignerId } : {}),
        ...(cosignCid ? { cosignCid } : {}),
        status: initialStatus,
        proposalCid: verified.cid,
        proposalEnvelope: input.envelope,
        openedAt: payload.openedAt,
        plannedCommentEndsAt,
        ...(receipt ? { proposalReceipt: receipt } : {}),
        ...(commentEndsAt ? { commentEndsAt } : {}),
        commentCount: existing?.data.commentCount ?? 0,
        statementCid: verified.cid,
        createdAt: existing?.data.createdAt ?? payload.openedAt,
        updatedAt: now,
      };
      const saved = pRepo.put(payload.proposalId, data, { expectedRevision: existing?.revision ?? 0 });
      if (!saved.ok) return saved;
      return ok({ proposalId: payload.proposalId, accepted: true, status: initialStatus });
    }

    if (envType === POLICY_COSIGN_TYPE) {
      const parsed = policyCosignPayloadSchema.safeParse(verified.payload);
      if (!parsed.success) return err(appError('VALIDATION_FAILED'));
      const payload = parsed.data;
      if (payload.coSignerId !== verified.author) return err(appError('VALIDATION_FAILED'));
      if (payload.coSignerId === payload.publisherId) {
        return err(governanceError('GOVERNANCE_PROPOSAL_SELF_DECISION'));
      }
      // V13: coSignerId listed with role cosigner or decider in publisher's authority list.
      if (
        !checkCosignerAuthority(ctx.tx, {
          publisherId: payload.publisherId,
          coSignerId: payload.coSignerId,
          asOfMs: Date.parse(payload.cosignedAt),
        })
      ) {
        return err(governanceError('GOVERNANCE_PROPOSAL_PERIOD_INVALID'));
      }

      const cRepo = ctx.tx.repo(policyCosignRepo);
      const priorCosign = collectAll(cRepo, { cid: verified.cid })[0];
      if (!priorCosign) {
        const savedCosign = cRepo.put(
          ctx.ids.next(),
          {
            proposalId: payload.proposalId,
            proposalCid: payload.proposalCid,
            publisherId: payload.publisherId,
            coSignerId: payload.coSignerId,
            changeDigest: payload.changeDigest,
            cosignCid: verified.cid,
            envelope: input.envelope,
            ...(input.receipt ? { receipt: input.receipt } : {}),
            cosignedAt: payload.cosignedAt,
          },
          { expectedRevision: 0 },
        );
        if (!savedCosign.ok) return savedCosign;
      }

      // Attach cosignCid to non-draft mirrors; authoring drafts read from policyCosignRepo on open without bumping draft revision.
      const prop = pRepo.get(payload.proposalId);
      if (
        prop &&
        prop.data.status !== 'draft' &&
        prop.data.proposalCid === payload.proposalCid &&
        prop.data.coSignerId === payload.coSignerId
      ) {
        const up = pRepo.put(
          prop.id,
          { ...prop.data, cosignCid: verified.cid, updatedAt: now },
          { expectedRevision: prop.revision },
        );
        if (!up.ok) return up;
      }
      return ok({ proposalId: payload.proposalId, accepted: true, status: prop?.data.status ?? 'draft' });
    }

    if (envType === POLICY_DECISION_TYPE) {
      const parsed = policyDecisionPayloadSchema.safeParse(verified.payload);
      if (!parsed.success) return err(appError('VALIDATION_FAILED'));
      const payload = parsed.data;
      if (payload.deciderId !== verified.author) return err(appError('VALIDATION_FAILED'));

      const prop = pRepo.get(payload.proposalId);
      if (!prop || prop.data.proposalCid !== payload.proposalCid || prop.data.publisherId !== payload.publisherId) {
        return err(governanceError('GOVERNANCE_PROPOSAL_NOT_VALID'));
      }

      // Vault-scope trust check.
      const localPrincipal = options.localPrincipalId();
      if (scope === 'vault' && localPrincipal !== payload.publisherId && localPrincipal !== payload.deciderId) {
        const trust = isPublisherTrustedForScope(ctx.tx, options, payload.publisherId, 'proposals');
        if (!trust.trusted) {
          const held = holdPendingStatementRecord(ctx, {
            envelope: input.envelope,
            receipt: input.receipt,
            scope: 'proposals',
            publisherDid: payload.publisherId,
            reason: trust.paused ? 'paused_publisher' : 'untrusted_publisher',
            ownerModule: GOVERNANCE_MODULE,
            targetKey: payload.proposalId,
          });
          if (!held.ok) return held;
          return ok({ proposalId: payload.proposalId, accepted: false, pendingId: held.value.pendingId });
        }
      }

      // V04: decider differs from publisher and co-signer, delegated >= 14d before proposalReceipt.
      const proposalReceipt = prop.data.proposalReceipt ?? payload.proposalReceipt;
      if (
        !checkDeciderAuthority(ctx.tx, {
          publisherId: payload.publisherId,
          deciderId: payload.deciderId,
          coSignerId: prop.data.coSignerId,
          proposalReceiptAtMs: Date.parse(proposalReceipt.receivedAt),
          decidedAtMs: Date.parse(payload.decidedAt),
        })
      ) {
        return err(governanceError('GOVERNANCE_PROPOSAL_SELF_DECISION'));
      }

      // Idempotent replay of exact same decision statement.
      if (prop.data.decisionCid === verified.cid && prop.data.status !== 'conflicted') {
        if (input.receipt && !prop.data.decisionReceipt) {
          const { validUntilIso } = computeAnchoredValidUntil(payload.decidedAt, input.receipt.receivedAt);
          const up = pRepo.put(
            prop.id,
            {
              ...prop.data,
              proposalReceipt,
              decisionReceipt: input.receipt,
              validUntil: validUntilIso,
              updatedAt: now,
            },
            { expectedRevision: prop.revision },
          );
          if (!up.ok) return up;
        }
        return ok({ proposalId: prop.id, accepted: true, status: prop.data.status });
      }

      // V11: if a decision receipt is attached, verify receipt validity and comment period elapsed.
      if (input.receipt) {
        if (!(await checkRelayReceiptValid(options, input.receipt, verified.cid))) {
          return err(governanceError('GOVERNANCE_PROPOSAL_NOT_VALID'));
        }
        if (input.receipt.relayId !== proposalReceipt.relayId) {
          return err(governanceError('GOVERNANCE_PROPOSAL_NOT_VALID'));
        }
        const commentEndMs = Date.parse(proposalReceipt.receivedAt) + prop.data.commentPeriodHours * HOUR_MS;
        if (Date.parse(input.receipt.receivedAt) < commentEndMs) {
          return err(governanceError('GOVERNANCE_PROPOSAL_NOT_VALID'));
        }
      }

      // Conflict detection: contradicting decision OR existing withdrawal -> terminal conflicted!
      const isConflict =
        prop.data.status === 'conflicted' ||
        prop.data.status === 'withdrawn' ||
        (prop.data.decisionCid !== undefined &&
          prop.data.decisionCid !== verified.cid &&
          (prop.data.outcome !== payload.outcome || prop.data.changeDigest !== payload.changeDigest));

      if (isConflict) {
        const conflicts = new Set<string>(prop.data.conflictCids ?? []);
        if (prop.data.decisionCid) conflicts.add(prop.data.decisionCid);
        if (prop.data.withdrawalCid) conflicts.add(prop.data.withdrawalCid);
        conflicts.add(verified.cid);
        const updated: PolicyProposalData = {
          ...prop.data,
          status: 'conflicted',
          conflictCids: [...conflicts],
          statementCid: verified.cid,
          updatedAt: now,
        };
        const saved = pRepo.put(prop.id, updated, { expectedRevision: prop.revision });
        if (!saved.ok) return saved;
        await emitProposalDecided(ctx, prop.id, saved.value.revision, updated, 'conflicted', scope);
        ctx.log.warn('policy_proposal.conflicted', {
          proposalId: prop.id,
          conflictCount: conflicts.size,
          correlationId: ctx.correlationId,
        });
        return ok({ proposalId: prop.id, accepted: true, status: 'conflicted', conflicted: true });
      }

      // Normal transition: open_for_comment | decision_pending -> approved | rejected.
      const eventName = payload.outcome === 'approved' ? 'approve' : 'reject';
      const next = proposalMachine.next(prop.data.status, eventName);
      if (!next.ok) return err(appError('CONFLICT_STATE'));

      const validUntil = input.receipt
        ? computeAnchoredValidUntil(payload.decidedAt, input.receipt.receivedAt).validUntilIso
        : new Date(Date.parse(payload.decidedAt) + DECISION_VALIDITY_MS).toISOString();

      const updated: PolicyProposalData = {
        ...prop.data,
        status: next.value,
        outcome: payload.outcome,
        rationale: payload.rationale,
        deciderId: payload.deciderId,
        decisionCid: verified.cid,
        decisionEnvelope: input.envelope,
        proposalReceipt,
        commentEndsAt: new Date(Date.parse(proposalReceipt.receivedAt) + prop.data.commentPeriodHours * HOUR_MS).toISOString(),
        ...(input.receipt ? { decisionReceipt: input.receipt } : {}),
        acknowledgedCommentCids: payload.acknowledgedCommentCids,
        decidedAt: payload.decidedAt,
        validUntil,
        statementCid: verified.cid,
        updatedAt: now,
      };
      const saved = pRepo.put(prop.id, updated, { expectedRevision: prop.revision });
      if (!saved.ok) return saved;
      await emitProposalDecided(ctx, prop.id, saved.value.revision, updated, payload.outcome, scope);
      ctx.log.info('policy_proposal.decided', {
        proposalId: prop.id,
        outcome: payload.outcome,
        correlationId: ctx.correlationId,
      });
      return ok({ proposalId: prop.id, accepted: true, status: next.value });
    }

    // POLICY_WITHDRAWAL_TYPE
    const parsed = policyWithdrawalPayloadSchema.safeParse(verified.payload);
    if (!parsed.success) return err(appError('VALIDATION_FAILED'));
    const payload = parsed.data;
    if (payload.publisherId !== verified.author) return err(appError('VALIDATION_FAILED'));

    const prop = pRepo.get(payload.proposalId);
    if (!prop || prop.data.proposalCid !== payload.proposalCid || prop.data.publisherId !== payload.publisherId) {
      return err(governanceError('GOVERNANCE_PROPOSAL_NOT_VALID'));
    }

    if (prop.data.withdrawalCid === verified.cid) {
      return ok({ proposalId: prop.id, accepted: true, status: prop.data.status });
    }

    // Conflict detection: withdrawal arriving after a verified decision -> conflicted!
    if (prop.data.status === 'approved' || prop.data.status === 'rejected' || prop.data.status === 'conflicted') {
      const conflicts = new Set<string>(prop.data.conflictCids ?? []);
      if (prop.data.decisionCid) conflicts.add(prop.data.decisionCid);
      conflicts.add(verified.cid);
      const updated: PolicyProposalData = {
        ...prop.data,
        status: 'conflicted',
        withdrawalCid: verified.cid,
        withdrawalEnvelope: input.envelope,
        conflictCids: [...conflicts],
        statementCid: verified.cid,
        updatedAt: now,
      };
      const saved = pRepo.put(prop.id, updated, { expectedRevision: prop.revision });
      if (!saved.ok) return saved;
      await emitProposalDecided(ctx, prop.id, saved.value.revision, updated, 'conflicted', scope);
      ctx.log.warn('policy_proposal.conflicted', {
        proposalId: prop.id,
        conflictCount: conflicts.size,
        correlationId: ctx.correlationId,
      });
      return ok({ proposalId: prop.id, accepted: true, status: 'conflicted', conflicted: true });
    }

    const next = proposalMachine.next(prop.data.status, 'withdraw');
    if (!next.ok) return err(appError('CONFLICT_STATE'));
    const saved = pRepo.put(
      prop.id,
      {
        ...prop.data,
        status: next.value,
        withdrawalCid: verified.cid,
        withdrawalEnvelope: input.envelope,
        statementCid: verified.cid,
        updatedAt: now,
      },
      { expectedRevision: prop.revision },
    );
    if (!saved.ok) return saved;
    return ok({ proposalId: prop.id, accepted: true, status: next.value });
  }

  /** Shared inbound handler for authority_list statements. */
  async function receiveAuthorityListStatement(
    ctx: CommandContext,
    input: {
      readonly envelope: { readonly cid: string; readonly type: string; readonly [k: string]: unknown };
      readonly receipt?: CommunityRelayReceipt | undefined;
      readonly provenance: { readonly originRelay?: string | undefined; readonly receivedAt: string };
    },
    scope: 'vault' | 'relay',
  ): Promise<Result<{ readonly publisherId: string; readonly version?: number; readonly stored: boolean; readonly pendingId?: string }, AppError>> {
    if (input.envelope.type !== AUTHORITY_LIST_TYPE) {
      return err(
        input.envelope.type.startsWith('classrup.governance.authority_list/')
          ? appError('UNSUPPORTED_SCHEMA_VERSION')
          : appError('VALIDATION_FAILED'),
      );
    }
    let verified;
    try {
      verified = await options.verifyStatement(structuredClone(input.envelope));
    } catch {
      return err(appError('VALIDATION_FAILED'));
    }
    if (verified.type !== AUTHORITY_LIST_TYPE || verified.cid !== input.envelope.cid) {
      return err(appError('VALIDATION_FAILED'));
    }
    const parsed = authorityListPayloadSchema.safeParse(verified.payload);
    if (!parsed.success) return err(governanceError('GOVERNANCE_AUTHORITY_LIST_INVALID'));
    const payload = parsed.data;
    if (payload.publisherId !== verified.author) {
      return err(governanceError('GOVERNANCE_AUTHORITY_LIST_INVALID'));
    }
    const entriesOk = validateAuthorityEntries(payload.publisherId, payload.entries);
    if (!entriesOk.ok) return entriesOk;

    if (input.receipt && !(await checkRelayReceiptValid(options, input.receipt, verified.cid))) {
      return err(governanceError('GOVERNANCE_AUTHORITY_LIST_INVALID'));
    }

    const aRepo = ctx.tx.repo(authorityListRepo);
    const existingByCid = collectAll(aRepo, { cid: verified.cid })[0];
    if (existingByCid) {
      return ok({ publisherId: payload.publisherId, version: existingByCid.data.version, stored: true });
    }

    const localPrincipal = options.localPrincipalId();
    if (scope === 'vault' && localPrincipal !== payload.publisherId) {
      const trust = isPublisherTrustedForScope(ctx.tx, options, payload.publisherId, 'proposals');
      if (!trust.trusted) {
        const held = holdPendingStatementRecord(ctx, {
          envelope: input.envelope,
          receipt: input.receipt,
          scope: 'proposals',
          publisherDid: payload.publisherId,
          reason: trust.paused ? 'paused_publisher' : 'untrusted_publisher',
          ownerModule: GOVERNANCE_MODULE,
          targetKey: `authority_list:${payload.publisherId}`,
        });
        if (!held.ok) return held;
        return ok({ publisherId: payload.publisherId, stored: false, pendingId: held.value.pendingId });
      }
    }

    const priorLists = collectAll(aRepo, { publisher: payload.publisherId }).filter((r) => r.data.status !== 'draft');
    const latest = [...priorLists].sort((a, b) => b.data.version - a.data.version)[0];
    if (latest && payload.version <= latest.data.version) {
      return err(governanceError('GOVERNANCE_AUTHORITY_LIST_INVALID'));
    }

    const anchoredAt = input.receipt?.receivedAt ?? payload.createdAt;
    const priorEntryMap = new Map<string, AuthorityEntryStored>();
    for (const p of priorLists) {
      for (const e of p.data.entries) {
        const cur = priorEntryMap.get(e.key);
        if (!cur || Date.parse(e.firstListedReceiptAt) < Date.parse(cur.firstListedReceiptAt)) {
          priorEntryMap.set(e.key, e);
        }
      }
    }
    const storedEntries: AuthorityEntryStored[] = payload.entries.map((e) => ({
      key: e.key,
      role: e.role,
      firstListedReceiptAt: priorEntryMap.get(e.key)?.firstListedReceiptAt ?? anchoredAt,
    }));

    const prevKeys = new Set((latest?.data.entries ?? []).map((e) => e.key));
    const nextKeys = new Set(payload.entries.map((e) => e.key));
    const addedKeys = [...nextKeys].filter((k) => !prevKeys.has(k));
    const removedKeys = [...prevKeys].filter((k) => !nextKeys.has(k));

    const now = nowIso(ctx);
    for (const p of priorLists) {
      if (p.data.status === 'active') {
        const s = aRepo.put(p.id, { ...p.data, status: 'superseded', updatedAt: now }, { expectedRevision: p.revision });
        if (!s.ok) return s;
      }
    }

    const saved = aRepo.put(
      ctx.ids.next(),
      {
        tenantId: ctx.tenantId,
        publisherId: payload.publisherId,
        version: payload.version,
        status: 'active',
        entries: storedEntries,
        addedKeys,
        removedKeys,
        statementCid: verified.cid,
        envelope: input.envelope,
        ...(input.receipt ? { receipt: input.receipt } : {}),
        anchoredAt,
        createdAt: payload.createdAt,
        updatedAt: now,
      },
      { expectedRevision: 0 },
    );
    if (!saved.ok) return saved;
    return ok({ publisherId: payload.publisherId, version: payload.version, stored: true });
  }

  // ==================== COMMANDS (24) ====================

  const proposalDraft = defineCommand({
    name: 'governance.policy_proposal.draft',
    module: GOVERNANCE_MODULE,
    capability: 'governance.policy_proposal.author',
    idempotent: true,
    input: z.strictObject({
      proposalId: uuid().optional(),
      expectedRevision: z.int().min(1).optional(),
      title: proposalTitleSchema,
      summary: proposalSummarySchema,
      targetType: targetTypeSchema,
      targetRefs: z.array(z.string().min(1).max(200)).min(1).max(MAX_TARGET_REFS),
      proposedChange: proposedChangeSchema,
      changelogEntry: changelogEntrySchema,
      commentPeriodHours: z.int().min(1).max(MAX_PERIOD_HOURS * 2).optional(),
      expedited: z.boolean().optional(),
      expeditedReason: expeditedReasonSchema.optional(),
      coSignerId: principalDidSchema.optional(),
    }),
    async handler(ctx, input) {
      const who = publisherOf(ctx);
      if (!who.ok) return who;
      const publisherId = who.value;

      const keysOk = validateProposedChangeKeys(input.targetRefs, input.proposedChange);
      if (!keysOk.ok) return keysOk;

      const expedited = input.expedited ?? false;
      const commentPeriodHours = input.commentPeriodHours ?? DEFAULT_COMMENT_PERIOD_HOURS;
      if (commentPeriodHours > MAX_PERIOD_HOURS) {
        return err(governanceError('GOVERNANCE_PROPOSAL_PERIOD_INVALID'));
      }
      if (expedited) {
        if (
          commentPeriodHours < MIN_EXPEDITED_PERIOD_HOURS ||
          !input.expeditedReason ||
          !input.coSignerId ||
          input.coSignerId === publisherId
        ) {
          return err(governanceError('GOVERNANCE_PROPOSAL_PERIOD_INVALID'));
        }
      } else if (commentPeriodHours < MIN_NORMAL_PERIOD_HOURS) {
        return err(governanceError('GOVERNANCE_PROPOSAL_PERIOD_INVALID'));
      }

      const changeDigest = await computeContentDigest(input.proposedChange);
      const pRepo = ctx.tx.repo(policyProposalRepo);
      const now = nowIso(ctx);

      if (input.proposalId !== undefined) {
        const rec = pRepo.get(input.proposalId);
        if (!rec || rec.data.publisherId !== publisherId) return err(appError('NOT_FOUND'));
        if (input.expectedRevision === undefined) return err(validation('expectedRevision', 'REQUIRED'));
        if (rec.revision !== input.expectedRevision) {
          return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));
        }
        if (rec.data.status !== 'draft') return err(appError('CONFLICT_STATE'));

        const {
          expeditedReason: _er,
          coSignerId: _cs,
          cosignCid: _cc,
          proposalCid: _pc,
          draftEnvelope: _de,
          ...rest
        } = rec.data;
        const updated: PolicyProposalData = {
          ...rest,
          title: input.title,
          summary: input.summary,
          targetType: input.targetType,
          targetRefs: input.targetRefs,
          proposedChange: input.proposedChange,
          changeDigest,
          changelogEntry: input.changelogEntry,
          commentPeriodHours,
          expedited,
          ...(input.expeditedReason ? { expeditedReason: input.expeditedReason } : {}),
          ...(input.coSignerId ? { coSignerId: input.coSignerId } : {}),
          updatedAt: now,
        };
        const saved = pRepo.put(rec.id, updated, { expectedRevision: input.expectedRevision });
        if (!saved.ok) return saved;
        return ok({ proposalId: rec.id, revision: saved.value.revision, changeDigest, status: 'draft' as const });
      }

      // V09: fewer than 20 active proposals (draft, open_for_comment, decision_pending) per publisher.
      const activeCount = collectAll(pRepo, { publisher: publisherId }).filter(
        (r) => r.data.status === 'draft' || r.data.status === 'open_for_comment' || r.data.status === 'decision_pending',
      ).length;
      if (activeCount >= MAX_ACTIVE_PROPOSALS) {
        return err(governanceError('GOVERNANCE_PROPOSAL_LIMIT'));
      }

      const proposalId = ctx.ids.next();
      const created: PolicyProposalData = {
        tenantId: ctx.tenantId,
        publisherId,
        title: input.title,
        summary: input.summary,
        targetType: input.targetType,
        targetRefs: input.targetRefs,
        proposedChange: input.proposedChange,
        changeDigest,
        changelogEntry: input.changelogEntry,
        commentPeriodHours,
        expedited,
        ...(input.expeditedReason ? { expeditedReason: input.expeditedReason } : {}),
        ...(input.coSignerId ? { coSignerId: input.coSignerId } : {}),
        status: 'draft',
        commentCount: 0,
        createdAt: now,
        updatedAt: now,
      };
      const saved = pRepo.put(proposalId, created, { expectedRevision: 0 });
      if (!saved.ok) return saved;
      return ok({ proposalId, revision: saved.value.revision, changeDigest, status: 'draft' as const });
    },
  });

  const proposalRequestCosign = defineCommand({
    name: 'governance.policy_proposal.request_cosign',
    module: GOVERNANCE_MODULE,
    capability: 'governance.policy_proposal.publish',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      proposalId: uuid(),
      expectedRevision: z.int().min(1),
    }),
    async handler(ctx, input) {
      const who = publisherOf(ctx);
      if (!who.ok) return who;
      const publisherId = who.value;

      const pRepo = ctx.tx.repo(policyProposalRepo);
      const rec = pRepo.get(input.proposalId);
      if (!rec || rec.data.publisherId !== publisherId) return err(appError('NOT_FOUND'));
      if (rec.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));
      }
      if (rec.data.status !== 'draft') return err(appError('CONFLICT_STATE'));
      if (!rec.data.expedited || !rec.data.expeditedReason || !rec.data.coSignerId || rec.data.coSignerId === publisherId) {
        return err(governanceError('GOVERNANCE_PROPOSAL_PERIOD_INVALID'));
      }
      if (!checkCosignerAuthority(ctx.tx, { publisherId, coSignerId: rec.data.coSignerId, asOfMs: ctx.clock.now() })) {
        return err(governanceError('GOVERNANCE_PROPOSAL_PERIOD_INVALID'));
      }

      const now = nowIso(ctx);
      const payload = {
        proposalId: rec.id,
        publisherId,
        title: rec.data.title,
        summary: rec.data.summary,
        targetType: rec.data.targetType,
        targetRefs: rec.data.targetRefs,
        proposedChange: rec.data.proposedChange,
        changeDigest: rec.data.changeDigest,
        changelogEntry: rec.data.changelogEntry,
        commentPeriodHours: rec.data.commentPeriodHours,
        expedited: true,
        expeditedReason: rec.data.expeditedReason,
        coSignerId: rec.data.coSignerId,
        openedAt: now,
      };
      let envelope;
      try {
        envelope = structuredClone(await options.signStatement(POLICY_PROPOSAL_TYPE, payload, rec.revision, null));
        const verified = await options.verifyStatement(envelope);
        if (verified.author !== publisherId || verified.type !== POLICY_PROPOSAL_TYPE || verified.cid !== envelope.cid) {
          return err(appError('FORBIDDEN'));
        }
      } catch {
        return err(appError('VALIDATION_FAILED'));
      }

      const saved = pRepo.put(
        rec.id,
        {
          ...rec.data,
          proposalCid: envelope.cid,
          draftEnvelope: envelope,
          openedAt: now,
          statementCid: envelope.cid,
          updatedAt: now,
        },
        { expectedRevision: input.expectedRevision },
      );
      if (!saved.ok) return saved;
      ctx.tx.sync.enqueue(rec.data.coSignerId, envelope);
      return ok({
        proposalId: rec.id,
        revision: saved.value.revision,
        proposalCid: envelope.cid,
        status: 'draft' as const,
        syncState: 'prepared' as const,
      });
    },
  });

  const proposalCosign = defineCommand({
    name: 'governance.policy_proposal.cosign',
    module: GOVERNANCE_MODULE,
    capability: 'governance.policy_proposal.cosign',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      proposalCid: z.string().min(1).max(200),
      relayIds: z.array(z.string().min(1).max(200)).max(20),
    }),
    async handler(ctx, input) {
      const who = principalOf(ctx);
      if (!who.ok) return who;
      const coSignerId = who.value;

      const pRepo = ctx.tx.repo(policyProposalRepo);
      const rec = collectAll(pRepo, { cid: input.proposalCid })[0];
      if (!rec) return err(appError('NOT_FOUND'));
      if (rec.data.publisherId === coSignerId) {
        return err(governanceError('GOVERNANCE_PROPOSAL_SELF_DECISION'));
      }
      if (!rec.data.expedited || rec.data.coSignerId !== coSignerId) {
        return err(governanceError('GOVERNANCE_PROPOSAL_PERIOD_INVALID'));
      }
      if (
        !checkCosignerAuthority(ctx.tx, {
          publisherId: rec.data.publisherId,
          coSignerId,
          asOfMs: ctx.clock.now(),
        })
      ) {
        return err(governanceError('GOVERNANCE_PROPOSAL_SELF_DECISION'));
      }

      const now = nowIso(ctx);
      const payload = {
        proposalId: rec.id,
        proposalCid: input.proposalCid,
        publisherId: rec.data.publisherId,
        coSignerId,
        changeDigest: rec.data.changeDigest,
        cosignedAt: now,
      };
      let envelope;
      try {
        envelope = structuredClone(await options.signStatement(POLICY_COSIGN_TYPE, payload, 1, input.proposalCid));
        const verified = await options.verifyStatement(envelope);
        if (verified.author !== coSignerId || verified.type !== POLICY_COSIGN_TYPE || verified.cid !== envelope.cid) {
          return err(appError('FORBIDDEN'));
        }
      } catch {
        return err(appError('VALIDATION_FAILED'));
      }

      const savedCosign = ctx.tx.repo(policyCosignRepo).put(
        ctx.ids.next(),
        {
          proposalId: rec.id,
          proposalCid: input.proposalCid,
          publisherId: rec.data.publisherId,
          coSignerId,
          changeDigest: rec.data.changeDigest,
          cosignCid: envelope.cid,
          envelope,
          cosignedAt: now,
        },
        { expectedRevision: 0 },
      );
      if (!savedCosign.ok) return savedCosign;

      const up = pRepo.put(
        rec.id,
        { ...rec.data, cosignCid: envelope.cid, updatedAt: now },
        { expectedRevision: rec.revision },
      );
      if (!up.ok) return up;

      for (const relay of new Set(input.relayIds)) {
        ctx.tx.sync.enqueue(relay, envelope);
      }
      return ok({
        proposalCid: input.proposalCid,
        cosignCid: envelope.cid,
        syncState: 'prepared' as const,
      });
    },
  });

  const proposalOpen = defineCommand({
    name: 'governance.policy_proposal.open',
    module: GOVERNANCE_MODULE,
    capability: 'governance.policy_proposal.publish',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      proposalId: uuid(),
      expectedRevision: z.int().min(1),
      relayIds: z.array(z.string().min(1).max(200)).max(20),
    }),
    async handler(ctx, input) {
      const who = publisherOf(ctx);
      if (!who.ok) return who;
      const publisherId = who.value;

      if (!(await checkSignerKeyActive(publisherId))) return err(appError('FORBIDDEN'));

      const pRepo = ctx.tx.repo(policyProposalRepo);
      const rec = pRepo.get(input.proposalId);
      if (!rec || rec.data.publisherId !== publisherId) return err(appError('NOT_FOUND'));
      if (rec.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));
      }
      if (rec.data.status !== 'draft') return err(appError('CONFLICT_STATE'));

      // V03: expedited or <72h requires verified policy_cosign over proposalCid from delegated coSignerId.
      const needsCosign = rec.data.expedited || rec.data.commentPeriodHours < MIN_NORMAL_PERIOD_HOURS;
      let envelope = rec.data.draftEnvelope;
      let openedAt = rec.data.openedAt ?? nowIso(ctx);
      let cosignCid = rec.data.cosignCid;

      if (needsCosign) {
        if (!rec.data.expedited || !rec.data.expeditedReason || !rec.data.coSignerId || rec.data.coSignerId === publisherId) {
          return err(governanceError('GOVERNANCE_PROPOSAL_PERIOD_INVALID'));
        }
        if (!envelope || !rec.data.proposalCid) {
          return err(governanceError('GOVERNANCE_PROPOSAL_PERIOD_INVALID'));
        }
        const cosigns = collectAll(ctx.tx.repo(policyCosignRepo), { proposalCid: rec.data.proposalCid }).filter(
          (c) =>
            c.data.coSignerId === rec.data.coSignerId &&
            c.data.publisherId === publisherId &&
            c.data.changeDigest === rec.data.changeDigest,
        );
        const validCosign = cosigns[0];
        if (!validCosign) {
          return err(governanceError('GOVERNANCE_PROPOSAL_PERIOD_INVALID'));
        }
        if (
          !checkCosignerAuthority(ctx.tx, {
            publisherId,
            coSignerId: rec.data.coSignerId,
            asOfMs: Date.parse(validCosign.data.cosignedAt),
          })
        ) {
          return err(governanceError('GOVERNANCE_PROPOSAL_PERIOD_INVALID'));
        }
        cosignCid = validCosign.data.cosignCid;
      } else {
        openedAt = nowIso(ctx);
        const payload = {
          proposalId: rec.id,
          publisherId,
          title: rec.data.title,
          summary: rec.data.summary,
          targetType: rec.data.targetType,
          targetRefs: rec.data.targetRefs,
          proposedChange: rec.data.proposedChange,
          changeDigest: rec.data.changeDigest,
          changelogEntry: rec.data.changelogEntry,
          commentPeriodHours: rec.data.commentPeriodHours,
          expedited: false,
          openedAt,
        };
        try {
          envelope = structuredClone(await options.signStatement(POLICY_PROPOSAL_TYPE, payload, rec.revision, null));
          const verified = await options.verifyStatement(envelope);
          if (verified.author !== publisherId || verified.type !== POLICY_PROPOSAL_TYPE || verified.cid !== envelope.cid) {
            return err(appError('FORBIDDEN'));
          }
        } catch {
          return err(appError('VALIDATION_FAILED'));
        }
      }

      const next = proposalMachine.next('draft', 'open');
      if (!next.ok) return next;
      const now = nowIso(ctx);
      const plannedCommentEndsAt = new Date(Date.parse(openedAt) + rec.data.commentPeriodHours * HOUR_MS).toISOString();

      const saved = pRepo.put(
        rec.id,
        {
          ...rec.data,
          status: next.value,
          proposalCid: envelope.cid,
          proposalEnvelope: envelope,
          ...(cosignCid ? { cosignCid } : {}),
          openedAt,
          plannedCommentEndsAt,
          statementCid: envelope.cid,
          updatedAt: now,
        },
        { expectedRevision: input.expectedRevision },
      );
      if (!saved.ok) return saved;

      for (const relay of new Set(input.relayIds)) {
        ctx.tx.sync.enqueue(relay, envelope);
      }

      ctx.emit(policyProposalOpened, {
        aggregate: { type: 'policy_proposal', id: rec.id },
        revision: saved.value.revision,
        payload: {
          proposalId: rec.id,
          publisherId,
          targetType: rec.data.targetType,
          proposalStatementCid: envelope.cid,
          plannedCommentEndsAt,
          ...(rec.data.commentEndsAt ? { commentEndsAt: rec.data.commentEndsAt } : {}),
        },
      });

      return ok({
        proposalId: rec.id,
        revision: saved.value.revision,
        proposalCid: envelope.cid,
        plannedCommentEndsAt,
        statementCid: envelope.cid,
        syncState: 'prepared' as const,
      });
    },
  });

  const proposalDecide = defineCommand({
    name: 'governance.policy_proposal.decide',
    module: GOVERNANCE_MODULE,
    capability: 'governance.policy_proposal.decide',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      proposalCid: z.string().min(1).max(200),
      outcome: decisionOutcomeSchema,
      rationale: rationaleSchema,
      acknowledgedCommentCids: z.array(z.string().min(1).max(200)).max(MAX_ACK_COMMENT_CIDS).default([]),
      relayIds: z.array(z.string().min(1).max(200)).max(20),
    }),
    async handler(ctx, input) {
      const who = principalOf(ctx);
      if (!who.ok) return who;
      const deciderId = who.value;

      if (!(await checkSignerKeyActive(deciderId))) return err(appError('FORBIDDEN'));

      const pRepo = ctx.tx.repo(policyProposalRepo);
      const rec = collectAll(pRepo, { cid: input.proposalCid })[0];
      if (!rec) return err(appError('NOT_FOUND'));

      // V04: self-decision and delegated authority tenure check.
      if (deciderId === rec.data.publisherId || (rec.data.coSignerId !== undefined && deciderId === rec.data.coSignerId)) {
        return err(governanceError('GOVERNANCE_PROPOSAL_SELF_DECISION'));
      }
      if (!rec.data.proposalReceipt) {
        return err(appError('CONFLICT_STATE'));
      }
      const nowMs = ctx.clock.now();
      const now = new Date(nowMs).toISOString();
      if (
        !checkDeciderAuthority(ctx.tx, {
          publisherId: rec.data.publisherId,
          deciderId,
          coSignerId: rec.data.coSignerId,
          proposalReceiptAtMs: Date.parse(rec.data.proposalReceipt.receivedAt),
          decidedAtMs: nowMs,
        })
      ) {
        return err(governanceError('GOVERNANCE_PROPOSAL_SELF_DECISION'));
      }

      // V05: anchored comment period must have elapsed; auto-advance open_for_comment -> decision_pending if elapsed.
      const anchoredEndMs = Date.parse(rec.data.proposalReceipt.receivedAt) + rec.data.commentPeriodHours * HOUR_MS;
      let currentStatus = rec.data.status;
      if (currentStatus === 'open_for_comment' && nowMs >= anchoredEndMs) {
        currentStatus = 'decision_pending';
      }
      if (currentStatus !== 'decision_pending' || nowMs < anchoredEndMs) {
        return err(appError('CONFLICT_STATE'));
      }

      const payload = {
        proposalId: rec.id,
        proposalCid: input.proposalCid,
        publisherId: rec.data.publisherId,
        deciderId,
        outcome: input.outcome,
        rationale: input.rationale,
        targetType: rec.data.targetType,
        targetRefs: rec.data.targetRefs,
        changeDigest: rec.data.changeDigest,
        proposalReceipt: rec.data.proposalReceipt,
        acknowledgedCommentCids: input.acknowledgedCommentCids,
        decidedAt: now,
      };
      let envelope;
      try {
        envelope = structuredClone(await options.signStatement(POLICY_DECISION_TYPE, payload, 1, input.proposalCid));
        const verified = await options.verifyStatement(envelope);
        if (verified.author !== deciderId || verified.type !== POLICY_DECISION_TYPE || verified.cid !== envelope.cid) {
          return err(appError('FORBIDDEN'));
        }
      } catch {
        return err(appError('VALIDATION_FAILED'));
      }

      const next = proposalMachine.next(currentStatus, input.outcome === 'approved' ? 'approve' : 'reject');
      if (!next.ok) return err(appError('CONFLICT_STATE'));

      const validUntil = new Date(nowMs + DECISION_VALIDITY_MS).toISOString();
      const updated: PolicyProposalData = {
        ...rec.data,
        status: next.value,
        outcome: input.outcome,
        rationale: input.rationale,
        deciderId,
        decisionCid: envelope.cid,
        decisionEnvelope: envelope,
        acknowledgedCommentCids: input.acknowledgedCommentCids,
        decidedAt: now,
        validUntil,
        commentEndsAt: new Date(anchoredEndMs).toISOString(),
        statementCid: envelope.cid,
        updatedAt: now,
      };
      const saved = pRepo.put(rec.id, updated, { expectedRevision: rec.revision });
      if (!saved.ok) return saved;

      for (const relay of new Set(input.relayIds)) {
        ctx.tx.sync.enqueue(relay, envelope);
      }

      await emitProposalDecided(ctx, rec.id, saved.value.revision, updated, input.outcome, 'vault');
      ctx.log.info('policy_proposal.decided', {
        proposalId: rec.id,
        outcome: input.outcome,
        correlationId: ctx.correlationId,
      });

      return ok({
        proposalId: rec.id,
        status: next.value,
        decisionCid: envelope.cid,
        statementCid: envelope.cid,
        validUntil,
        syncState: 'prepared' as const,
      });
    },
  });

  const proposalWithdraw = defineCommand({
    name: 'governance.policy_proposal.withdraw',
    module: GOVERNANCE_MODULE,
    capability: 'governance.policy_proposal.publish',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      proposalId: uuid(),
      expectedRevision: z.int().min(1),
      reason: z.string().min(1).max(500).optional(),
      relayIds: z.array(z.string().min(1).max(200)).max(20),
    }),
    async handler(ctx, input) {
      const who = publisherOf(ctx);
      if (!who.ok) return who;
      const publisherId = who.value;

      const pRepo = ctx.tx.repo(policyProposalRepo);
      const rec = pRepo.get(input.proposalId);
      if (!rec || rec.data.publisherId !== publisherId) return err(appError('NOT_FOUND'));
      if (rec.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));
      }
      const now = nowIso(ctx);

      if (rec.data.status === 'draft') {
        const next = proposalMachine.next('draft', 'discard');
        if (!next.ok) return err(appError('CONFLICT_STATE'));
        const localCid = `draft-discard-${rec.id}`;
        const saved = pRepo.put(
          rec.id,
          { ...rec.data, status: next.value, withdrawalCid: localCid, updatedAt: now },
          { expectedRevision: input.expectedRevision },
        );
        if (!saved.ok) return saved;
        return ok({ proposalId: rec.id, revision: saved.value.revision, statementCid: localCid, syncState: 'prepared' as const });
      }

      if (rec.data.status !== 'open_for_comment' && rec.data.status !== 'decision_pending') {
        return err(appError('CONFLICT_STATE'));
      }
      if (!rec.data.proposalCid) return err(appError('CONFLICT_STATE'));

      const payload = {
        proposalId: rec.id,
        proposalCid: rec.data.proposalCid,
        publisherId,
        ...(input.reason ? { reason: input.reason } : {}),
        withdrawnAt: now,
      };
      let envelope;
      try {
        envelope = structuredClone(await options.signStatement(POLICY_WITHDRAWAL_TYPE, payload, rec.revision, rec.data.proposalCid));
        const verified = await options.verifyStatement(envelope);
        if (verified.author !== publisherId || verified.type !== POLICY_WITHDRAWAL_TYPE || verified.cid !== envelope.cid) {
          return err(appError('FORBIDDEN'));
        }
      } catch {
        return err(appError('VALIDATION_FAILED'));
      }

      const next = proposalMachine.next(rec.data.status, 'withdraw');
      if (!next.ok) return err(appError('CONFLICT_STATE'));
      const saved = pRepo.put(
        rec.id,
        {
          ...rec.data,
          status: next.value,
          withdrawalCid: envelope.cid,
          withdrawalEnvelope: envelope,
          statementCid: envelope.cid,
          updatedAt: now,
        },
        { expectedRevision: input.expectedRevision },
      );
      if (!saved.ok) return saved;
      for (const relay of new Set(input.relayIds)) {
        ctx.tx.sync.enqueue(relay, envelope);
      }
      return ok({
        proposalId: rec.id,
        revision: saved.value.revision,
        statementCid: envelope.cid,
        syncState: 'prepared' as const,
      });
    },
  });

  const proposalReceive = defineCommand({
    name: 'governance.policy_proposal.receive',
    module: GOVERNANCE_MODULE,
    capability: 'governance.policy_proposal.receive',
    idempotent: true,
    input: z.strictObject({
      envelope: looseEnvelopeSchema,
      receipt: communityRelayReceiptSchema.optional(),
      provenance: PROVENANCE,
    }),
    handler(ctx, input) {
      return receiveProposalStatement(ctx, input, 'vault');
    },
  });

  const proposalRelayUpload = defineCommand({
    name: 'governance.policy_proposal.relay_upload',
    module: GOVERNANCE_MODULE,
    capability: 'governance.policy_proposal.relay_publish',
    idempotent: true,
    surface: 'relay',
    input: z.strictObject({ envelope: looseEnvelopeSchema }),
    async handler(ctx, input) {
      let size: number;
      try {
        size = utf8JsonLength(input.envelope);
      } catch {
        return err(appError('VALIDATION_FAILED'));
      }
      if (size > MAX_STATEMENT_BYTES) return err(appError('PAYLOAD_TOO_LARGE'));

      const envType = input.envelope.type;
      const kindMap: Record<string, 'policy_proposal' | 'policy_decision' | 'policy_withdrawal' | 'policy_cosign' | 'authority_list'> = {
        [POLICY_PROPOSAL_TYPE]: 'policy_proposal',
        [POLICY_DECISION_TYPE]: 'policy_decision',
        [POLICY_WITHDRAWAL_TYPE]: 'policy_withdrawal',
        [POLICY_COSIGN_TYPE]: 'policy_cosign',
        [AUTHORITY_LIST_TYPE]: 'authority_list',
      };
      const kind = kindMap[envType];
      if (!kind) return err(appError('VALIDATION_FAILED'));

      let verified;
      try {
        verified = await options.verifyStatement(structuredClone(input.envelope));
      } catch {
        return err(appError('VALIDATION_FAILED'));
      }
      if (verified.type !== envType || verified.cid !== input.envelope.cid) {
        return err(appError('VALIDATION_FAILED'));
      }

      // CAP-9: publisher is this relay's operator key or author is delegated in that operator's authority list.
      const operatorId = options.relayOperatorId?.();
      if (!operatorId || ctx.actor.kind === 'anonymous' || (ctx.actor.kind !== 'system' && ctx.actor.id !== verified.author)) {
        return err(appError('FORBIDDEN'));
      }
      const nowMs = ctx.clock.now();
      const isOperator = verified.author === operatorId;
      const isDelegated =
        !isOperator &&
        (findAuthorityListAsOf(ctx.tx, operatorId, nowMs)?.data.entries.some((e) => e.key === verified.author) ?? false);
      if (!isOperator && !isDelegated) {
        return err(appError('FORBIDDEN'));
      }

      // Idempotent by statementCid.
      const relayRepo = ctx.tx.repo(communityRelayStatementRepo);
      const existing = collectAll(relayRepo, { cid: verified.cid })[0];
      if (existing) {
        return ok({ statementCid: existing.data.statementCid, relayReceipt: existing.data.receipt });
      }

      // Rate limit: 50 uploads per day per key.
      const rate = checkAndRecordRelayRate(ctx, `relay_upload:${verified.author}`, DAY_MS, MAX_RELAY_UPLOADS_PER_DAY);
      if (!rate.ok) return rate;

      const now = nowIso(ctx);
      const relayId = options.relayId?.() ?? 'relay:local';
      const relayReceipt = await issueRelayReceipt(options, verified.cid, now, operatorId);

      // Process into relay mirror with the freshly issued receipt.
      let publisherId = operatorId;
      let proposalId: string | undefined;
      let proposalCid: string | undefined;

      if (kind === 'authority_list') {
        if (!isOperator) return err(appError('FORBIDDEN'));
        const res = await receiveAuthorityListStatement(
          ctx,
          { envelope: input.envelope, receipt: relayReceipt, provenance: { originRelay: relayId, receivedAt: now } },
          'relay',
        );
        if (!res.ok) return res;
        publisherId = res.value.publisherId;
      } else {
        const res = await receiveProposalStatement(
          ctx,
          { envelope: input.envelope, receipt: relayReceipt, provenance: { originRelay: relayId, receivedAt: now } },
          'relay',
        );
        if (!res.ok) return res;
        proposalId = res.value.proposalId;
        const p = verified.payload as Record<string, unknown>;
        if (typeof p['publisherId'] === 'string') publisherId = p['publisherId'];
        if (kind === 'policy_proposal') proposalCid = verified.cid;
        else if (typeof p['proposalCid'] === 'string') proposalCid = p['proposalCid'];
      }

      const saved = relayRepo.put(
        ctx.ids.next(),
        {
          statementCid: verified.cid,
          statementType: envType,
          publisherId,
          ...(proposalId ? { proposalId } : {}),
          ...(proposalCid ? { proposalCid } : {}),
          kind,
          envelope: input.envelope,
          receipt: relayReceipt,
          uploadedAt: now,
        },
        { expectedRevision: 0 },
      );
      if (!saved.ok) return saved;
      return ok({ statementCid: verified.cid, relayReceipt });
    },
  });

  const authorityListDraft = defineCommand({
    name: 'governance.authority_list.draft',
    module: GOVERNANCE_MODULE,
    capability: 'governance.authority_list.author',
    idempotent: true,
    input: z.strictObject({
      entries: z.array(authorityEntryInputSchema).min(1).max(MAX_AUTHORITY_ENTRIES),
      expectedVersion: z.int().min(0),
    }),
    handler(ctx, input) {
      const who = publisherOf(ctx);
      if (!who.ok) return who;
      const publisherId = who.value;

      const entriesOk = validateAuthorityEntries(publisherId, input.entries);
      if (!entriesOk.ok) return entriesOk;

      const aRepo = ctx.tx.repo(authorityListRepo);
      const all = collectAll(aRepo, { publisher: publisherId });
      const latestVerified = all.filter((r) => r.data.status !== 'draft').sort((a, b) => b.data.version - a.data.version)[0];
      const currentVersion = latestVerified?.data.version ?? 0;
      if (currentVersion !== input.expectedVersion) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: currentVersion } }));
      }

      const nextVersion = currentVersion + 1;
      const now = nowIso(ctx);
      const priorFirstListed = new Map<string, string>();
      for (const r of all) {
        if (r.data.status === 'draft') continue;
        for (const e of r.data.entries) {
          const prev = priorFirstListed.get(e.key);
          if (!prev || Date.parse(e.firstListedReceiptAt) < Date.parse(prev)) {
            priorFirstListed.set(e.key, e.firstListedReceiptAt);
          }
        }
      }
      const prevKeys = new Set((latestVerified?.data.entries ?? []).map((e) => e.key));
      const nextKeys = new Set(input.entries.map((e) => e.key));
      const storedEntries: AuthorityEntryStored[] = input.entries.map((e) => ({
        key: e.key,
        role: e.role,
        firstListedReceiptAt: priorFirstListed.get(e.key) ?? now,
      }));
      const existingDraft = all.find((r) => r.data.status === 'draft');
      const id = existingDraft?.id ?? ctx.ids.next();
      const saved = aRepo.put(
        id,
        {
          tenantId: ctx.tenantId,
          publisherId,
          version: nextVersion,
          status: 'draft',
          entries: storedEntries,
          addedKeys: [...nextKeys].filter((k) => !prevKeys.has(k)),
          removedKeys: [...prevKeys].filter((k) => !nextKeys.has(k)),
          anchoredAt: now,
          createdAt: existingDraft?.data.createdAt ?? now,
          updatedAt: now,
        },
        { expectedRevision: existingDraft?.revision ?? 0 },
      );
      if (!saved.ok) return saved;
      return ok({ version: nextVersion, entries: input.entries, status: 'draft' as const });
    },
  });

  const authorityListRelease = defineCommand({
    name: 'governance.authority_list.release',
    module: GOVERNANCE_MODULE,
    capability: 'governance.authority_list.author',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      expectedVersion: z.int().min(1),
      relayIds: z.array(z.string().min(1).max(200)).max(20),
    }),
    async handler(ctx, input) {
      const who = publisherOf(ctx);
      if (!who.ok) return who;
      const publisherId = who.value;

      if (!(await checkSignerKeyActive(publisherId))) return err(appError('FORBIDDEN'));

      const aRepo = ctx.tx.repo(authorityListRepo);
      const all = collectAll(aRepo, { publisher: publisherId });
      const draftRec = all.find((r) => r.data.status === 'draft');
      if (!draftRec) return err(appError('NOT_FOUND'));
      if (draftRec.data.version !== input.expectedVersion) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: draftRec.data.version } }));
      }
      const entriesOk = validateAuthorityEntries(publisherId, draftRec.data.entries);
      if (!entriesOk.ok) return entriesOk;

      const latestActive = all.find((r) => r.data.status === 'active');
      const now = nowIso(ctx);
      const payload = {
        publisherId,
        version: draftRec.data.version,
        entries: draftRec.data.entries.map((e) => ({ key: e.key, role: e.role })),
        createdAt: now,
      };
      let envelope;
      try {
        envelope = structuredClone(
          await options.signStatement(AUTHORITY_LIST_TYPE, payload, draftRec.data.version, latestActive?.data.statementCid ?? null),
        );
        const verified = await options.verifyStatement(envelope);
        if (
          verified.author !== publisherId ||
          verified.type !== AUTHORITY_LIST_TYPE ||
          verified.cid !== envelope.cid ||
          canonicalJson(verified.payload) !== canonicalJson(payload)
        ) {
          return err(appError('FORBIDDEN'));
        }
      } catch {
        return err(appError('VALIDATION_FAILED'));
      }

      if (latestActive) {
        const s = aRepo.put(
          latestActive.id,
          { ...latestActive.data, status: 'superseded', updatedAt: now },
          { expectedRevision: latestActive.revision },
        );
        if (!s.ok) return s;
      }

      const saved = aRepo.put(
        draftRec.id,
        {
          ...draftRec.data,
          status: 'active',
          statementCid: envelope.cid,
          envelope,
          anchoredAt: now,
          updatedAt: now,
        },
        { expectedRevision: draftRec.revision },
      );
      if (!saved.ok) return saved;

      for (const relay of new Set(input.relayIds)) {
        ctx.tx.sync.enqueue(relay, envelope);
      }
      return ok({
        version: draftRec.data.version,
        statementCid: envelope.cid,
        syncState: 'prepared' as const,
      });
    },
  });

  const authorityListReceive = defineCommand({
    name: 'governance.authority_list.receive',
    module: GOVERNANCE_MODULE,
    capability: 'governance.authority_list.apply',
    idempotent: true,
    input: z.strictObject({
      envelope: looseEnvelopeSchema,
      receipt: communityRelayReceiptSchema.optional(),
      provenance: PROVENANCE,
    }),
    handler(ctx, input) {
      return receiveAuthorityListStatement(ctx, input, 'vault');
    },
  });

  const commentPost = defineCommand({
    name: 'governance.policy_comment.post',
    module: GOVERNANCE_MODULE,
    capability: 'governance.policy_comment.create',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      proposalCid: z.string().min(1).max(200),
      body: commentBodySchema,
      relayId: z.string().min(1).max(200),
    }),
    async handler(ctx, input) {
      const who = principalOf(ctx);
      if (!who.ok) return who;
      const authorId = who.value;

      // Reversible pause while privacy.deletion.requested is active.
      if (ctx.tx.repo(deletionPauseRepo).get(authorId)?.data.paused) {
        return err(appError('CONFLICT_STATE'));
      }

      const pRepo = ctx.tx.repo(policyProposalRepo);
      const prop = collectAll(pRepo, { cid: input.proposalCid })[0];
      if (!prop) return err(appError('NOT_FOUND'));

      // Check open_for_comment and anchored comment period.
      const nowMs = ctx.clock.now();
      const endIso = prop.data.commentEndsAt ?? prop.data.plannedCommentEndsAt;
      if (prop.data.status !== 'open_for_comment' || (endIso && Date.parse(endIso) <= nowMs)) {
        return err(appError('EXPIRED'));
      }

      // V06: fewer than 5 visible comments per (proposalId, authorId).
      const cRepo = ctx.tx.repo(policyCommentRepo);
      const visibleMine = collectAll(cRepo, { author: `${prop.id}|${authorId}` }).filter((r) => r.data.status === 'visible');
      if (visibleMine.length >= MAX_COMMENTS_PER_AUTHOR) {
        return err(governanceError('GOVERNANCE_COMMENT_LIMIT'));
      }

      const commentId = ctx.ids.next();
      const now = new Date(nowMs).toISOString();
      const payload = {
        commentId,
        proposalId: prop.id,
        proposalCid: input.proposalCid,
        authorId,
        body: input.body,
        createdAt: now,
      };
      let envelope;
      try {
        envelope = structuredClone(await options.signStatement(POLICY_COMMENT_TYPE, payload, 1, input.proposalCid));
        const verified = await options.verifyStatement(envelope);
        if (verified.author !== authorId || verified.type !== POLICY_COMMENT_TYPE || verified.cid !== envelope.cid) {
          return err(appError('FORBIDDEN'));
        }
      } catch {
        return err(appError('VALIDATION_FAILED'));
      }

      const saved = cRepo.put(
        commentId,
        {
          tenantId: ctx.tenantId,
          proposalId: prop.id,
          proposalCid: input.proposalCid,
          authorId,
          body: input.body,
          status: 'visible',
          statementCid: envelope.cid,
          envelope,
          createdAt: now,
          updatedAt: now,
        },
        { expectedRevision: 0 },
      );
      if (!saved.ok) return saved;

      pRepo.put(
        prop.id,
        { ...prop.data, commentCount: prop.data.commentCount + 1, updatedAt: now },
        { expectedRevision: prop.revision },
      );
      ctx.tx.sync.enqueue(input.relayId, envelope);
      return ok({ commentId, statementCid: envelope.cid, syncState: 'prepared' as const });
    },
  });

  const commentWithdraw = defineCommand({
    name: 'governance.policy_comment.withdraw',
    module: GOVERNANCE_MODULE,
    capability: 'governance.policy_comment.withdraw',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      commentId: uuid(),
      relayIds: z.array(z.string().min(1).max(200)).max(20),
    }),
    async handler(ctx, input) {
      const who = principalOf(ctx);
      if (!who.ok) return who;
      const authorId = who.value;

      const cRepo = ctx.tx.repo(policyCommentRepo);
      const rec = cRepo.get(input.commentId);
      if (!rec) return err(appError('NOT_FOUND'));
      if (rec.data.authorId !== authorId) return err(appError('FORBIDDEN'));
      if (rec.data.status === 'withdrawn') return err(appError('CONFLICT_STATE'));

      const now = nowIso(ctx);
      const payload = { target: rec.data.statementCid, reason: 'author_withdrawal' as const, withdrawnAt: now };
      let envelope;
      try {
        envelope = structuredClone(await options.signStatement(COMMENT_TOMBSTONE_TYPE, payload, 1, rec.data.statementCid));
        const verified = await options.verifyStatement(envelope);
        if (verified.author !== authorId || verified.type !== COMMENT_TOMBSTONE_TYPE || verified.cid !== envelope.cid) {
          return err(appError('FORBIDDEN'));
        }
      } catch {
        return err(appError('VALIDATION_FAILED'));
      }

      // Withdrawn comment keeps only cid, status, tombstone (and hide reason if hidden), NEVER body!
      const { body: _b, envelope: _e, ...withoutBody } = rec.data;
      const saved = cRepo.put(
        rec.id,
        { ...withoutBody, status: 'withdrawn', tombstoneCid: envelope.cid, updatedAt: now },
        { expectedRevision: rec.revision },
      );
      if (!saved.ok) return saved;

      if (rec.data.status === 'visible') {
        const pRepo = ctx.tx.repo(policyProposalRepo);
        const prop = pRepo.get(rec.data.proposalId);
        if (prop) {
          pRepo.put(
            prop.id,
            { ...prop.data, commentCount: Math.max(0, prop.data.commentCount - 1), updatedAt: now },
            { expectedRevision: prop.revision },
          );
        }
      }

      for (const relay of new Set(input.relayIds)) {
        ctx.tx.sync.enqueue(relay, envelope);
      }
      return ok({
        commentId: rec.id,
        status: 'withdrawn' as const,
        tombstoneCid: envelope.cid,
        syncState: 'prepared' as const,
      });
    },
  });

  const commentReceive = defineCommand({
    name: 'governance.policy_comment.receive',
    module: GOVERNANCE_MODULE,
    capability: 'governance.policy_comment.receive',
    idempotent: true,
    input: z.strictObject({
      envelope: looseEnvelopeSchema,
      receipt: communityRelayReceiptSchema.optional(),
      provenance: PROVENANCE,
    }),
    async handler(ctx, input) {
      const envType = input.envelope.type;
      if (envType !== POLICY_COMMENT_TYPE && envType !== COMMENT_TOMBSTONE_TYPE) {
        if (envType.startsWith('classrup.governance.policy_comment/') || envType.startsWith('classrup.federation.tombstone/')) {
          return err(appError('UNSUPPORTED_SCHEMA_VERSION'));
        }
        return err(appError('VALIDATION_FAILED'));
      }

      let verified;
      try {
        verified = await options.verifyStatement(structuredClone(input.envelope));
      } catch {
        return err(appError('VALIDATION_FAILED'));
      }
      if (verified.type !== envType || verified.cid !== input.envelope.cid) {
        return err(appError('VALIDATION_FAILED'));
      }

      const cRepo = ctx.tx.repo(policyCommentRepo);
      const now = nowIso(ctx);

      if (envType === COMMENT_TOMBSTONE_TYPE) {
        const parsed = commentTombstonePayloadSchema.safeParse(verified.payload);
        if (!parsed.success) return err(appError('VALIDATION_FAILED'));
        const target = collectAll(cRepo, { cid: parsed.data.target })[0];
        if (!target) return ok({ stored: false, removed: false });
        if (target.data.authorId !== verified.author) return err(appError('FORBIDDEN'));
        if (target.data.status === 'withdrawn') return ok({ commentId: target.id, stored: true, removed: true });
        const { body: _b, envelope: _e, ...rest } = target.data;
        const saved = cRepo.put(
          target.id,
          { ...rest, status: 'withdrawn', tombstoneCid: verified.cid, updatedAt: now },
          { expectedRevision: target.revision },
        );
        if (!saved.ok) return saved;
        return ok({ commentId: target.id, stored: true, removed: true });
      }

      const parsed = policyCommentPayloadSchema.safeParse(verified.payload);
      if (!parsed.success) return err(appError('VALIDATION_FAILED'));
      const payload = parsed.data;
      if (payload.authorId !== verified.author) return err(appError('VALIDATION_FAILED'));

      // N7: silently drop comments from blocked authors.
      if (options.isAuthorBlocked && (await options.isAuthorBlocked(payload.authorId))) {
        return ok({ stored: false });
      }

      const existing = collectAll(cRepo, { cid: verified.cid })[0];
      if (existing) return ok({ commentId: existing.id, stored: true });

      const prop = ctx.tx.repo(policyProposalRepo).get(payload.proposalId);
      if (!prop || prop.data.proposalCid !== payload.proposalCid) {
        return err(appError('VALIDATION_FAILED'));
      }

      // V07: comment relay receipt time must be before proposal relay receipt + commentPeriodHours.
      if (input.receipt && prop.data.commentEndsAt) {
        if (!(await checkRelayReceiptValid(options, input.receipt, verified.cid))) {
          return err(appError('VALIDATION_FAILED'));
        }
        if (Date.parse(input.receipt.receivedAt) >= Date.parse(prop.data.commentEndsAt)) {
          return err(appError('EXPIRED'));
        }
      }

      // V06: max 5 visible comments per author per proposal.
      const visibleByAuthor = collectAll(cRepo, { author: `${payload.proposalId}|${payload.authorId}` }).filter(
        (r) => r.data.status === 'visible',
      );
      if (visibleByAuthor.length >= MAX_COMMENTS_PER_AUTHOR) {
        return err(governanceError('GOVERNANCE_COMMENT_LIMIT'));
      }

      const saved = cRepo.put(
        payload.commentId,
        {
          tenantId: ctx.tenantId,
          proposalId: payload.proposalId,
          proposalCid: payload.proposalCid,
          authorId: payload.authorId,
          body: payload.body,
          status: 'visible',
          statementCid: verified.cid,
          envelope: input.envelope,
          ...(input.receipt ? { relayReceipt: input.receipt, relayReceiptAt: input.receipt.receivedAt } : {}),
          createdAt: payload.createdAt,
          updatedAt: now,
        },
        { expectedRevision: 0 },
      );
      if (!saved.ok) return saved;
      return ok({ commentId: payload.commentId, stored: true });
    },
  });

  const commentAccept = defineCommand({
    name: 'governance.policy_comment.accept',
    module: GOVERNANCE_MODULE,
    capability: 'governance.policy_comment.relay_accept',
    idempotent: true,
    surface: 'relay',
    input: z.strictObject({ envelope: looseEnvelopeSchema }),
    async handler(ctx, input) {
      if (input.envelope.type !== POLICY_COMMENT_TYPE) return err(appError('VALIDATION_FAILED'));
      let verified;
      try {
        verified = await options.verifyStatement(structuredClone(input.envelope));
      } catch {
        return err(appError('VALIDATION_FAILED'));
      }
      if (verified.type !== POLICY_COMMENT_TYPE || verified.cid !== input.envelope.cid) {
        return err(appError('VALIDATION_FAILED'));
      }
      const parsed = policyCommentPayloadSchema.safeParse(verified.payload);
      if (!parsed.success) return err(appError('VALIDATION_FAILED'));
      const payload = parsed.data;
      if (payload.authorId !== verified.author) return err(appError('VALIDATION_FAILED'));

      // Registered relay member key check.
      if (options.isRegisteredRelayKey && !(await options.isRegisteredRelayKey(payload.authorId))) {
        return err(appError('FORBIDDEN'));
      }

      const cRepo = ctx.tx.repo(policyCommentRepo);
      const existing = collectAll(cRepo, { cid: verified.cid })[0];
      if (existing && existing.data.relayReceipt) {
        return ok({ commentId: existing.id, relayReceipt: existing.data.relayReceipt });
      }

      // Proposal must exist on this relay and comment period must not have ended (V07 on relay clock).
      const prop = collectAll(ctx.tx.repo(policyProposalRepo), { cid: payload.proposalCid })[0];
      if (!prop || prop.id !== payload.proposalId) return err(appError('VALIDATION_FAILED'));
      if (!prop.data.proposalReceipt) return err(appError('VALIDATION_FAILED'));

      const nowMs = ctx.clock.now();
      const commentEndMs = Date.parse(prop.data.proposalReceipt.receivedAt) + prop.data.commentPeriodHours * HOUR_MS;
      if (nowMs >= commentEndMs || prop.data.status === 'withdrawn' || prop.data.status === 'approved' || prop.data.status === 'rejected') {
        return err(appError('EXPIRED'));
      }

      // V06: max 5 visible comments per author per proposal.
      const visibleByAuthor = collectAll(cRepo, { author: `${prop.id}|${payload.authorId}` }).filter(
        (r) => r.data.status === 'visible',
      );
      if (visibleByAuthor.length >= MAX_COMMENTS_PER_AUTHOR) {
        return err(governanceError('GOVERNANCE_COMMENT_LIMIT'));
      }

      // V15 rate limits: 10/hr per key, 30/24h per network prefix, new-key (<7d) max 1/key and 25/proposal.
      if (options.relayKeyRegisteredAt) {
        const regAt = await options.relayKeyRegisteredAt(payload.authorId);
        if (regAt !== undefined && nowMs - regAt < NEW_KEY_AGE_MS) {
          if (visibleByAuthor.length >= MAX_NEW_KEY_COMMENTS_PER_AUTHOR) {
            return err(appError('RATE_LIMITED', { retryAfterMs: HOUR_MS }));
          }
          const newKeyRate = checkAndRecordRelayRate(
            ctx,
            `new_key_proposal:${prop.id}`,
            365 * DAY_MS,
            MAX_NEW_KEY_COMMENTS_PER_PROPOSAL,
          );
          if (!newKeyRate.ok) return newKeyRate;
        }
      }

      const keyRate = checkAndRecordRelayRate(ctx, `comment_key:${payload.authorId}`, HOUR_MS, MAX_COMMENTS_PER_KEY_PER_HOUR);
      if (!keyRate.ok) return keyRate;

      const prefix = options.callerNetworkPrefix?.(ctx);
      if (prefix) {
        const prefixRate = checkAndRecordRelayRate(
          ctx,
          `comment_prefix:${prefix}`,
          DAY_MS,
          MAX_COMMENTS_PER_PREFIX_PER_DAY,
        );
        if (!prefixRate.ok) return prefixRate;
      }

      const now = new Date(nowMs).toISOString();
      const receiptKey = options.relayOperatorId?.() ?? 'relay:key';
      const relayReceipt = await issueRelayReceipt(options, verified.cid, now, receiptKey);

      const saved = cRepo.put(
        payload.commentId,
        {
          tenantId: ctx.tenantId,
          proposalId: payload.proposalId,
          proposalCid: payload.proposalCid,
          authorId: payload.authorId,
          body: payload.body,
          status: 'visible',
          statementCid: verified.cid,
          envelope: input.envelope,
          relayReceipt,
          relayReceiptAt: now,
          createdAt: payload.createdAt,
          updatedAt: now,
        },
        { expectedRevision: 0 },
      );
      if (!saved.ok) return saved;
      return ok({ commentId: payload.commentId, relayReceipt });
    },
  });

  const commentRelayWithdraw = defineCommand({
    name: 'governance.policy_comment.relay_withdraw',
    module: GOVERNANCE_MODULE,
    capability: 'governance.policy_comment.relay_tombstone',
    idempotent: true,
    surface: 'relay',
    input: z.strictObject({ tombstoneEnvelope: looseEnvelopeSchema }),
    async handler(ctx, input) {
      if (input.tombstoneEnvelope.type !== COMMENT_TOMBSTONE_TYPE) return err(appError('VALIDATION_FAILED'));
      let verified;
      try {
        verified = await options.verifyStatement(structuredClone(input.tombstoneEnvelope));
      } catch {
        return err(appError('VALIDATION_FAILED'));
      }
      if (verified.type !== COMMENT_TOMBSTONE_TYPE || verified.cid !== input.tombstoneEnvelope.cid) {
        return err(appError('VALIDATION_FAILED'));
      }
      const parsed = commentTombstonePayloadSchema.safeParse(verified.payload);
      if (!parsed.success) return err(appError('VALIDATION_FAILED'));

      const cRepo = ctx.tx.repo(policyCommentRepo);
      const target = collectAll(cRepo, { cid: parsed.data.target })[0];
      if (!target) return err(appError('NOT_FOUND'));
      if (target.data.authorId !== verified.author) return err(appError('FORBIDDEN'));

      const now = nowIso(ctx);
      const receiptKey = options.relayOperatorId?.() ?? 'relay:key';
      const relayReceipt = await issueRelayReceipt(options, verified.cid, now, receiptKey);

      if (target.data.status !== 'withdrawn') {
        const { body: _b, envelope: _e, ...withoutBody } = target.data;
        const saved = cRepo.put(
          target.id,
          { ...withoutBody, status: 'withdrawn', tombstoneCid: verified.cid, updatedAt: now },
          { expectedRevision: target.revision },
        );
        if (!saved.ok) return saved;
      }

      return ok({ commentCid: parsed.data.target, removed: true as const, relayReceipt });
    },
  });

  const commentHide = defineCommand({
    name: 'governance.policy_comment.hide',
    module: GOVERNANCE_MODULE,
    capability: 'governance.policy_comment.relay_hide',
    idempotent: true,
    surface: 'relay',
    input: z.strictObject({
      commentId: uuid(),
      reasonKey: reasonKeySchema,
    }),
    async handler(ctx, input) {
      if (ctx.actor.kind === 'anonymous') return err(appError('FORBIDDEN'));
      const operatorId = options.relayOperatorId?.();
      const isMod = options.isRelayModerator
        ? await options.isRelayModerator(ctx.actor.id)
        : operatorId !== undefined && ctx.actor.id === operatorId;
      if (!isMod && ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));

      const cRepo = ctx.tx.repo(policyCommentRepo);
      const rec = cRepo.get(input.commentId);
      if (!rec) return err(appError('NOT_FOUND'));

      const now = nowIso(ctx);
      const saved = cRepo.put(
        rec.id,
        {
          ...rec.data,
          status: rec.data.status === 'withdrawn' ? 'withdrawn' : 'hidden',
          hiddenReasonKey: input.reasonKey,
          updatedAt: now,
        },
        { expectedRevision: rec.revision },
      );
      if (!saved.ok) return saved;
      return ok({ commentId: rec.id, status: 'hidden' as const });
    },
  });

  const trustedPublisherAdd = defineCommand({
    name: 'governance.trusted_publisher.add',
    module: GOVERNANCE_MODULE,
    capability: 'governance.trusted_publisher.manage',
    idempotent: true,
    input: z.strictObject({
      publisherDid: principalDidSchema,
      scopes: z.array(trustScopeSchema).min(1).max(5),
      fingerprintConfirmed: z.string().min(1).max(64),
      pinned: z.boolean().optional(),
    }),
    async handler(ctx, input) {
      // V14: owner trust dialog ONLY; sync ingestion and internal/system callers refused!
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));

      const computed = await computePublisherFingerprint(input.publisherDid);
      if (input.fingerprintConfirmed !== computed) {
        return err(validation('fingerprintConfirmed', 'FINGERPRINT_MISMATCH'));
      }

      const uniqueScopes = [...new Set(input.scopes)];
      const tRepo = ctx.tx.repo(trustedPublisherRepo);
      const existing = tRepo.get(input.publisherDid);
      const userAddedCount = collectAll(tRepo, { addedVia: 'user_confirmation' }).length;
      if (!existing && userAddedCount >= MAX_USER_TRUSTED_PUBLISHERS) {
        return err(governanceError('GOVERNANCE_TRUST_LIMIT'));
      }

      const now = nowIso(ctx);
      const mergedScopes = existing ? [...new Set([...existing.data.scopes, ...uniqueScopes])] : uniqueScopes;
      let pinnedScopes = existing ? [...existing.data.pinnedScopes] : [];

      if (input.pinned === true) {
        // At most one pinned publisher per scope: unpin overlapping scopes on other publishers.
        for (const other of collectAll(tRepo)) {
          if (other.id === input.publisherDid) continue;
          const remainingPinned = other.data.pinnedScopes.filter((s) => !uniqueScopes.includes(s));
          if (remainingPinned.length !== other.data.pinnedScopes.length) {
            const up = tRepo.put(
              other.id,
              { ...other.data, pinnedScopes: remainingPinned, pinned: remainingPinned.length > 0, updatedAt: now },
              { expectedRevision: other.revision },
            );
            if (!up.ok) return up;
          }
        }
        pinnedScopes = [...new Set([...pinnedScopes, ...uniqueScopes])];
      }

      const trustedAt = existing?.data.trustedAt ?? now;
      const saved = tRepo.put(
        input.publisherDid,
        {
          publisherDid: input.publisherDid,
          fingerprint: computed,
          scopes: mergedScopes,
          pinnedScopes,
          pinned: pinnedScopes.length > 0,
          paused: false,
          addedVia: existing?.data.addedVia ?? 'user_confirmation',
          trustedAt,
          updatedAt: now,
        },
        { expectedRevision: existing?.revision ?? 0 },
      );
      if (!saved.ok) return saved;

      const releasedPendingCount = await releasePendingForPublisher(ctx, options, input.publisherDid, uniqueScopes, [
        'untrusted_publisher',
        'paused_publisher',
      ]);
      return ok({
        publisherDid: input.publisherDid,
        scopes: mergedScopes,
        trustedAt,
        releasedPendingCount,
      });
    },
  });

  const trustedPublisherRemove = defineCommand({
    name: 'governance.trusted_publisher.remove',
    module: GOVERNANCE_MODULE,
    capability: 'governance.trusted_publisher.manage',
    idempotent: true,
    input: z.strictObject({
      publisherDid: principalDidSchema,
      scopes: z.array(trustScopeSchema).min(1).max(5).optional(),
    }),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const tRepo = ctx.tx.repo(trustedPublisherRepo);
      const rec = tRepo.get(input.publisherDid);
      if (!rec) return err(appError('NOT_FOUND'));

      if (!input.scopes) {
        const rm = tRepo.remove(rec.id, { expectedRevision: rec.revision });
        if (!rm.ok) return rm;
        return ok({ publisherDid: input.publisherDid, remainingScopes: [] as TrustScope[] });
      }

      const drop = new Set(input.scopes);
      const remainingScopes = rec.data.scopes.filter((s) => !drop.has(s));
      if (remainingScopes.length === 0) {
        const rm = tRepo.remove(rec.id, { expectedRevision: rec.revision });
        if (!rm.ok) return rm;
        return ok({ publisherDid: input.publisherDid, remainingScopes: [] as TrustScope[] });
      }
      const remainingPinned = rec.data.pinnedScopes.filter((s) => !drop.has(s));
      const saved = tRepo.put(
        rec.id,
        {
          ...rec.data,
          scopes: remainingScopes,
          pinnedScopes: remainingPinned,
          pinned: remainingPinned.length > 0,
          updatedAt: nowIso(ctx),
        },
        { expectedRevision: rec.revision },
      );
      if (!saved.ok) return saved;
      return ok({ publisherDid: input.publisherDid, remainingScopes });
    },
  });

  const trustedPublisherPause = defineCommand({
    name: 'governance.trusted_publisher.pause',
    module: GOVERNANCE_MODULE,
    capability: 'governance.trusted_publisher.manage',
    idempotent: true,
    input: z.strictObject({ publisherDid: principalDidSchema }),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const tRepo = ctx.tx.repo(trustedPublisherRepo);
      const rec = tRepo.get(input.publisherDid);
      if (!rec) return err(appError('NOT_FOUND'));
      const saved = tRepo.put(
        rec.id,
        { ...rec.data, paused: true, updatedAt: nowIso(ctx) },
        { expectedRevision: rec.revision },
      );
      if (!saved.ok) return saved;
      return ok({ publisherDid: input.publisherDid, paused: true as const });
    },
  });

  const trustedPublisherResume = defineCommand({
    name: 'governance.trusted_publisher.resume',
    module: GOVERNANCE_MODULE,
    capability: 'governance.trusted_publisher.manage',
    idempotent: true,
    input: z.strictObject({ publisherDid: principalDidSchema }),
    async handler(ctx, input) {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const tRepo = ctx.tx.repo(trustedPublisherRepo);
      const rec = tRepo.get(input.publisherDid);
      if (!rec) return err(appError('NOT_FOUND'));
      const saved = tRepo.put(
        rec.id,
        { ...rec.data, paused: false, updatedAt: nowIso(ctx) },
        { expectedRevision: rec.revision },
      );
      if (!saved.ok) return saved;
      const releasedPendingCount = await releasePendingForPublisher(ctx, options, input.publisherDid, rec.data.scopes, [
        'paused_publisher',
      ]);
      return ok({ publisherDid: input.publisherDid, paused: false as const, releasedPendingCount });
    },
  });

  const pendingStatementHold = defineCommand({
    name: 'governance.pending_statement.hold',
    module: GOVERNANCE_MODULE,
    capability: 'governance.pending_statement.hold',
    idempotent: true,
    input: z.strictObject({
      envelope: looseEnvelopeSchema,
      receipt: communityRelayReceiptSchema.optional(),
      scope: trustScopeSchema,
      publisherDid: principalDidSchema,
      reason: pendingReasonSchema,
      ownerModule: z.string().min(1).max(40),
      targetKey: z.string().max(200).optional(),
    }),
    handler(ctx, input) {
      return holdPendingStatementRecord(ctx, input);
    },
  });

  const pendingStatementApply = defineCommand({
    name: 'governance.pending_statement.apply',
    module: GOVERNANCE_MODULE,
    capability: 'governance.pending_statement.manage',
    idempotent: true,
    input: z.strictObject({ pendingId: uuid() }),
    async handler(
      ctx,
      input,
    ): Promise<
      Result<
        {
          readonly pendingId: string;
          readonly status: 'applied' | 'pending';
          readonly ownerModuleResult: PendingApplyOutcome;
        },
        AppError
      >
    > {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const repo = ctx.tx.repo(pendingStatementRepo);
      const rec = repo.get(input.pendingId);
      if (!rec) return err(appError('NOT_FOUND'));
      if (rec.data.status !== 'pending') return err(appError('CONFLICT_STATE'));

      const now = nowIso(ctx);
      if (Date.parse(rec.data.expiresAt) <= ctx.clock.now()) {
        const dNext = pendingStatementMachine.next('pending', 'discard');
        if (dNext.ok) {
          repo.put(rec.id, { ...rec.data, status: dNext.value, updatedAt: now }, { expectedRevision: rec.revision });
        }
        return err(appError('EXPIRED'));
      }

      const handler = options.pendingApplyHandlers?.[rec.data.statementType];
      if (!handler) {
        return ok({
          pendingId: rec.id,
          status: 'pending' as const,
          ownerModuleResult: { applied: false, pendingReason: rec.data.reason },
        });
      }

      const res = await handler(ctx, {
        envelope: rec.data.envelope,
        ...(rec.data.receipt ? { receipt: rec.data.receipt } : {}),
        ownerConfirmed: true,
      });

      if (res.applied) {
        const next = pendingStatementMachine.next('pending', 'apply');
        if (!next.ok) return err(appError('CONFLICT_STATE'));
        const saved = repo.put(rec.id, { ...rec.data, status: next.value, updatedAt: now }, { expectedRevision: rec.revision });
        if (!saved.ok) return saved;
        return ok({ pendingId: rec.id, status: 'applied' as const, ownerModuleResult: res });
      }

      if (res.pendingReason && res.pendingReason !== rec.data.reason) {
        const saved = repo.put(rec.id, { ...rec.data, reason: res.pendingReason, updatedAt: now }, { expectedRevision: rec.revision });
        if (!saved.ok) return saved;
      }
      return ok({ pendingId: rec.id, status: 'pending' as const, ownerModuleResult: res });
    },
  });

  const pendingStatementRefuse = defineCommand({
    name: 'governance.pending_statement.refuse',
    module: GOVERNANCE_MODULE,
    capability: 'governance.pending_statement.manage',
    idempotent: true,
    input: z.strictObject({ pendingId: uuid() }),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const repo = ctx.tx.repo(pendingStatementRepo);
      const rec = repo.get(input.pendingId);
      if (!rec) return err(appError('NOT_FOUND'));
      if (rec.data.status !== 'pending') return err(appError('CONFLICT_STATE'));

      const next = pendingStatementMachine.next('pending', 'refuse');
      if (!next.ok) return err(appError('CONFLICT_STATE'));
      const saved = repo.put(rec.id, { ...rec.data, status: next.value, updatedAt: nowIso(ctx) }, { expectedRevision: rec.revision });
      if (!saved.ok) return saved;
      return ok({ pendingId: rec.id, status: 'refused' as const });
    },
  });

  // ==================== QUERIES (10) ====================

  const proposalGet = defineQuery({
    name: 'governance.policy_proposal.get',
    module: GOVERNANCE_MODULE,
    capability: 'governance.policy_proposal.read',
    input: z.union([
      z.strictObject({ proposalId: uuid() }),
      z.strictObject({ proposalCid: z.string().min(1).max(200) }),
    ]),
    handler(ctx, input) {
      const pRepo = ctx.tx.repo(policyProposalRepo);
      const rec =
        'proposalId' in input
          ? pRepo.get(input.proposalId)
          : collectAll(pRepo, { cid: input.proposalCid })[0];
      if (!rec) return err(appError('NOT_FOUND'));
      const cosign = rec.data.proposalCid
        ? collectAll(ctx.tx.repo(policyCosignRepo), { proposalCid: rec.data.proposalCid })[0]?.data
        : undefined;
      return ok({
        proposal: toProposal(rec.id, rec.revision, rec.data),
        ...(rec.data.decisionEnvelope ? { decision: rec.data.decisionEnvelope } : {}),
        ...(rec.data.withdrawalEnvelope ? { withdrawal: rec.data.withdrawalEnvelope } : {}),
        ...(cosign ? { cosign: cosign.envelope } : {}),
      });
    },
  });

  const proposalList = defineQuery({
    name: 'governance.policy_proposal.list',
    module: GOVERNANCE_MODULE,
    capability: 'governance.policy_proposal.read',
    input: z.strictObject({
      publisherId: principalDidSchema.optional(),
      status: proposalStatusSchema.optional(),
      cursor: z.string().max(500).optional(),
      limit: z.int().min(1).max(50).default(50),
    }),
    handler(ctx, input) {
      const rows = collectAll(ctx.tx.repo(policyProposalRepo))
        .filter((r) => (input.publisherId === undefined || r.data.publisherId === input.publisherId) && (input.status === undefined || r.data.status === input.status))
        .sort((a, b) => a.id.localeCompare(b.id));
      const { slice, nextCursor } = paginateById(rows, input.limit, input.cursor);
      return ok({
        items: slice.map((r) => toProposal(r.id, r.revision, r.data)),
        ...(nextCursor ? { nextCursor } : {}),
      });
    },
  });

  const proposalChangelog = defineQuery({
    name: 'governance.policy_proposal.changelog',
    module: GOVERNANCE_MODULE,
    capability: 'governance.policy_proposal.read',
    input: z.strictObject({
      publisherId: principalDidSchema.optional(),
      targetType: targetTypeSchema.optional(),
      cursor: z.string().max(500).optional(),
      limit: z.int().min(1).max(50).default(50),
    }),
    handler(ctx, input) {
      type ChangelogEntry = {
        readonly id: string;
        readonly sortAt: string;
        readonly kind: 'decision' | 'authority_list';
        readonly publisherId: string;
        readonly proposalId?: string;
        readonly changelogEntry?: string;
        readonly decidedAt?: string;
        readonly targetType?: string;
        readonly targetRefs?: readonly string[];
        readonly decisionCid?: string;
        readonly authorityListVersion?: number;
        readonly addedKeys?: readonly string[];
        readonly removedKeys?: readonly string[];
      };

      const entries: ChangelogEntry[] = [];
      for (const r of collectAll(ctx.tx.repo(policyProposalRepo), { status: 'approved' })) {
        if (input.publisherId !== undefined && r.data.publisherId !== input.publisherId) continue;
        if (input.targetType !== undefined && r.data.targetType !== input.targetType) continue;
        const sortAt = r.data.decisionReceipt?.receivedAt ?? r.data.decidedAt ?? r.data.updatedAt;
        entries.push({
          id: `${sortAt}|decision|${r.id}`,
          sortAt,
          kind: 'decision',
          publisherId: r.data.publisherId,
          proposalId: r.id,
          changelogEntry: r.data.changelogEntry,
          ...(r.data.decidedAt ? { decidedAt: r.data.decidedAt } : {}),
          targetType: r.data.targetType,
          targetRefs: [...r.data.targetRefs],
          ...(r.data.decisionCid ? { decisionCid: r.data.decisionCid } : {}),
        });
      }

      if (input.targetType === undefined) {
        for (const r of collectAll(ctx.tx.repo(authorityListRepo))) {
          if (r.data.status === 'draft') continue;
          if (input.publisherId !== undefined && r.data.publisherId !== input.publisherId) continue;
          const sortAt = r.data.anchoredAt;
          entries.push({
            id: `${sortAt}|authority_list|${r.data.publisherId}|${String(r.data.version).padStart(6, '0')}`,
            sortAt,
            kind: 'authority_list',
            publisherId: r.data.publisherId,
            authorityListVersion: r.data.version,
            addedKeys: [...r.data.addedKeys],
            removedKeys: [...r.data.removedKeys],
          });
        }
      }

      entries.sort((a, b) => a.id.localeCompare(b.id));
      const { slice, nextCursor } = paginateById(entries, input.limit, input.cursor);
      return ok({
        items: slice.map(({ id: _id, sortAt: _s, ...item }) => item),
        ...(nextCursor ? { nextCursor } : {}),
      });
    },
  });

  const proposalVerify = defineQuery({
    name: 'governance.policy_proposal.verify',
    module: GOVERNANCE_MODULE,
    capability: 'governance.policy_proposal.verify',
    surface: 'both',
    input: z.strictObject({
      proposalId: uuid(),
      publisherId: principalDidSchema,
      targetType: targetTypeSchema,
      targetRefs: z.array(z.string().min(1).max(200)).min(1).max(MAX_TARGET_REFS),
      changeDigest: z.string().min(1).max(200),
      asOf: timestamp(),
      asOfSource: z.enum(['relay_receipt', 'publisher_claim']),
      priorDecisionCids: z.array(z.string().min(1).max(200)).max(1000).optional(),
    }),
    async handler(ctx, input) {
      const result = await verifyProposalDecision(ctx.tx, options, input);
      return ok(result);
    },
  });

  const proposalRelayGet = defineQuery({
    name: 'governance.policy_proposal.relay_get',
    module: GOVERNANCE_MODULE,
    capability: 'governance.policy_proposal.relay_read',
    surface: 'relay',
    auth: 'public',
    input: z.strictObject({
      proposalId: uuid().optional(),
      statementCid: z.string().min(1).max(200).optional(),
      publisherId: principalDidSchema.optional(),
      kind: z.literal('authority_list').optional(),
    }),
    handler(ctx, input) {
      const repo = ctx.tx.repo(communityRelayStatementRepo);
      let rows;
      if (input.statementCid !== undefined) {
        rows = collectAll(repo, { cid: input.statementCid });
      } else if (input.proposalId !== undefined) {
        rows = collectAll(repo, { proposalId: input.proposalId });
      } else if (input.publisherId !== undefined && input.kind === 'authority_list') {
        rows = collectAll(repo, { publisherKind: `${input.publisherId}|authority_list` });
      } else {
        return err(appError('VALIDATION_FAILED'));
      }
      if (rows.length === 0) return err(appError('NOT_FOUND'));
      rows.sort((a, b) => a.data.uploadedAt.localeCompare(b.data.uploadedAt));
      return ok({
        items: rows.map((r) => ({ envelope: r.data.envelope, receipt: r.data.receipt })),
      });
    },
  });

  const commentList = defineQuery({
    name: 'governance.policy_comment.list',
    module: GOVERNANCE_MODULE,
    capability: 'governance.policy_proposal.read',
    input: z.strictObject({
      proposalId: uuid(),
      cursor: z.string().max(500).optional(),
      limit: z.int().min(1).max(100).default(50),
    }),
    async handler(ctx, input) {
      if (!ctx.tx.repo(policyProposalRepo).get(input.proposalId)) {
        return err(appError('NOT_FOUND'));
      }
      const rows = collectAll(ctx.tx.repo(policyCommentRepo), { proposal: input.proposalId })
        .filter((r) => r.data.status === 'visible')
        .sort((a, b) => a.id.localeCompare(b.id));

      // Filter blocked authors silently (N7).
      const visible: typeof rows = [];
      for (const r of rows) {
        if (options.isAuthorBlocked && (await options.isAuthorBlocked(r.data.authorId))) continue;
        visible.push(r);
      }
      const { slice, nextCursor } = paginateById(visible, input.limit, input.cursor);
      return ok({
        items: slice.map((r) => toComment(r.id, r.revision, r.data)),
        ...(nextCursor ? { nextCursor } : {}),
      });
    },
  });

  const commentRelayList = defineQuery({
    name: 'governance.policy_comment.relay_list',
    module: GOVERNANCE_MODULE,
    capability: 'governance.policy_comment.relay_list',
    surface: 'relay',
    auth: 'required',
    input: z.strictObject({
      proposalCid: z.string().min(1).max(200),
      since: timestamp().optional(),
      cursor: z.string().max(500).optional(),
      limit: z.int().min(1).max(100).default(50),
    }),
    handler(ctx, input) {
      // CAP-8 / CAP-10: comments are P1; anonymous requests refused with UNAUTHENTICATED.
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));

      const prop = collectAll(ctx.tx.repo(policyProposalRepo), { cid: input.proposalCid })[0];
      if (!prop) return err(appError('NOT_FOUND'));

      const all = collectAll(ctx.tx.repo(policyCommentRepo), { proposalCid: input.proposalCid }).sort((a, b) =>
        a.id.localeCompare(b.id),
      );
      const sinceMs = input.since ? Date.parse(input.since) : undefined;
      const filtered = sinceMs === undefined ? all : all.filter((r) => Date.parse(r.data.updatedAt) >= sinceMs);

      const tombstones = filtered
        .filter((r) => r.data.status === 'withdrawn' && r.data.tombstoneCid !== undefined)
        .map((r) => ({ commentCid: r.data.statementCid, tombstoneCid: r.data.tombstoneCid! }));

      const active = filtered.filter((r) => r.data.status !== 'withdrawn' && r.data.envelope !== undefined);
      const { slice, nextCursor } = paginateById(active, input.limit, input.cursor);
      return ok({
        items: slice.map((r) => ({
          envelope: r.data.envelope!,
          ...(r.data.relayReceipt ? { receipt: r.data.relayReceipt } : {}),
          status: r.data.status,
        })),
        tombstones,
        ...(nextCursor ? { nextCursor } : {}),
      });
    },
  });

  const trustedPublisherList = defineQuery({
    name: 'governance.trusted_publisher.list',
    module: GOVERNANCE_MODULE,
    capability: 'governance.trusted_publisher.read',
    input: z.strictObject({ scope: trustScopeSchema.optional() }),
    handler(ctx, input) {
      const items = collectAll(ctx.tx.repo(trustedPublisherRepo))
        .filter((r) => input.scope === undefined || r.data.scopes.includes(input.scope))
        .sort((a, b) => a.data.publisherDid.localeCompare(b.data.publisherDid))
        .map((r) => ({ ...r.data }));
      return ok({ items });
    },
  });

  const trustedPublisherCheck = defineQuery({
    name: 'governance.trusted_publisher.check',
    module: GOVERNANCE_MODULE,
    capability: 'governance.trusted_publisher.read',
    input: z.strictObject({
      publisherDid: principalDidSchema,
      scope: trustScopeSchema,
    }),
    async handler(ctx, input) {
      const fingerprint = await computePublisherFingerprint(input.publisherDid);
      const status = isPublisherTrustedForScope(ctx.tx, options, input.publisherDid, input.scope);
      return ok({ ...status, fingerprint });
    },
  });

  const pendingStatementList = defineQuery({
    name: 'governance.pending_statement.list',
    module: GOVERNANCE_MODULE,
    capability: 'governance.pending_statement.manage',
    input: z.strictObject({
      scope: trustScopeSchema.optional(),
      status: pendingStatusSchema.optional(),
      cursor: z.string().max(500).optional(),
      limit: z.int().min(1).max(50).default(50),
    }),
    handler(ctx, input) {
      const rows = collectAll(ctx.tx.repo(pendingStatementRepo))
        .filter(
          (r) =>
            (input.scope === undefined || r.data.scope === input.scope) &&
            (input.status === undefined || r.data.status === input.status),
        )
        .sort((a, b) => a.id.localeCompare(b.id));
      const { slice, nextCursor } = paginateById(rows, input.limit, input.cursor);
      return ok({
        items: slice.map((r) => {
          const diffSummary = options.pendingDiffSummarizers?.[r.data.statementType]?.(r.data.envelope);
          return { id: r.id, revision: r.revision, ...r.data, ...(diffSummary ? { diffSummary } : {}) };
        }),
        ...(nextCursor ? { nextCursor } : {}),
      });
    },
  });

  // ==================== SUBSCRIBERS (N6a reversible deletion pause) ====================

  const onDeletionRequested = defineSubscriber({
    name: 'governance.community_deletion_requested',
    module: GOVERNANCE_MODULE,
    events: [privacyDeletionRequestedEvent],
    handler(ctx, envelope) {
      const repo = ctx.tx.repo(deletionPauseRepo);
      const id = envelope.payload.principalId;
      const cur = repo.get(id);
      const saved = repo.put(id, { principalId: id, paused: true, updatedAt: nowIso(ctx) }, { expectedRevision: cur?.revision ?? 0 });
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onDeletionCancelled = defineSubscriber({
    name: 'governance.community_deletion_cancelled',
    module: GOVERNANCE_MODULE,
    events: [privacyDeletionCancelledEvent],
    handler(ctx, envelope) {
      const repo = ctx.tx.repo(deletionPauseRepo);
      const id = envelope.payload.principalId;
      const cur = repo.get(id);
      const saved = repo.put(id, { principalId: id, paused: false, updatedAt: nowIso(ctx) }, { expectedRevision: cur?.revision ?? 0 });
      return saved.ok ? ok(undefined) : saved;
    },
  });

  /** Inbound statement handlers keyed by schema type for F11 router and PendingApplyPort. */
  const statementHandlers = {
    [POLICY_PROPOSAL_TYPE]: (ctx: CommandContext, input: { envelope: { cid: string; type: string; [k: string]: unknown }; receipt?: CommunityRelayReceipt; provenance: { originRelay?: string; receivedAt: string } }) =>
      receiveProposalStatement(ctx, input, 'vault'),
    [POLICY_DECISION_TYPE]: (ctx: CommandContext, input: { envelope: { cid: string; type: string; [k: string]: unknown }; receipt?: CommunityRelayReceipt; provenance: { originRelay?: string; receivedAt: string } }) =>
      receiveProposalStatement(ctx, input, 'vault'),
    [POLICY_WITHDRAWAL_TYPE]: (ctx: CommandContext, input: { envelope: { cid: string; type: string; [k: string]: unknown }; receipt?: CommunityRelayReceipt; provenance: { originRelay?: string; receivedAt: string } }) =>
      receiveProposalStatement(ctx, input, 'vault'),
    [POLICY_COSIGN_TYPE]: (ctx: CommandContext, input: { envelope: { cid: string; type: string; [k: string]: unknown }; receipt?: CommunityRelayReceipt; provenance: { originRelay?: string; receivedAt: string } }) =>
      receiveProposalStatement(ctx, input, 'vault'),
    [AUTHORITY_LIST_TYPE]: (ctx: CommandContext, input: { envelope: { cid: string; type: string; [k: string]: unknown }; receipt?: CommunityRelayReceipt; provenance: { originRelay?: string; receivedAt: string } }) =>
      receiveAuthorityListStatement(ctx, input, 'vault'),
  } as const;

  const all = [
    proposalDraft,
    proposalRequestCosign,
    proposalCosign,
    proposalOpen,
    proposalDecide,
    proposalWithdraw,
    proposalReceive,
    proposalRelayUpload,
    authorityListDraft,
    authorityListRelease,
    authorityListReceive,
    commentPost,
    commentWithdraw,
    commentReceive,
    commentAccept,
    commentRelayWithdraw,
    commentHide,
    trustedPublisherAdd,
    trustedPublisherRemove,
    trustedPublisherPause,
    trustedPublisherResume,
    pendingStatementHold,
    pendingStatementApply,
    pendingStatementRefuse,
    proposalGet,
    proposalList,
    proposalChangelog,
    proposalVerify,
    proposalRelayGet,
    commentList,
    commentRelayList,
    trustedPublisherList,
    trustedPublisherCheck,
    pendingStatementList,
    onDeletionRequested,
    onDeletionCancelled,
  ] as const;

  return {
    proposalDraft,
    proposalRequestCosign,
    proposalCosign,
    proposalOpen,
    proposalDecide,
    proposalWithdraw,
    proposalReceive,
    proposalRelayUpload,
    authorityListDraft,
    authorityListRelease,
    authorityListReceive,
    commentPost,
    commentWithdraw,
    commentReceive,
    commentAccept,
    commentRelayWithdraw,
    commentHide,
    trustedPublisherAdd,
    trustedPublisherRemove,
    trustedPublisherPause,
    trustedPublisherResume,
    pendingStatementHold,
    pendingStatementApply,
    pendingStatementRefuse,
    proposalGet,
    proposalList,
    proposalChangelog,
    proposalVerify,
    proposalRelayGet,
    commentList,
    commentRelayList,
    trustedPublisherList,
    trustedPublisherCheck,
    pendingStatementList,
    onDeletionRequested,
    onDeletionCancelled,
    statementHandlers,
    findLatestVerifiedAuthorityList,
    all,
  };
}
