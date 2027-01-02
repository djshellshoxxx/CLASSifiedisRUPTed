// F02.S03.M04 Cycle execution attestations and partial-execution recovery (ADR-0007, ADR-0016 local-first).
// Signatures evidence signer assertions, never physical delivery; no atomic cross-vault or real-world guarantee exists.
import {
  appError,
  boundedString,
  defineCommand,
  defineErrors,
  defineEvent,
  defineQuery,
  defineRepo,
  err,
  ok,
  z,
  type AppError,
  type CommandContext,
  type ReadScope,
  type Result,
} from '@classrup/kernel';
import { classification } from '@classrup/privacy';
import type { DisputeContextPort } from '@classrup/commerce';
import {
  BLOB_REF_RE,
  DAY_MS,
  HOUR_MS,
  compareLex,
  computeContentCid,
  formatIsoMs,
  id3CidSchema,
  isClaimedTimeFromFuture,
  mutinyCidSchema,
  mutinyDidSchema,
  mutinyIdSchema,
  mutinyTimestampSchema,
  note280Schema,
  paginateItems,
  positiveMoneySchema,
  provenanceSchema,
  requireUserActor,
  tryParseIsoMs,
  verifyInboundEnvelope,
  type MutinyBlockPort,
  type MutinyMoney,
  type MutinyPublishPort,
  type MutinySyncState,
} from '../../shared.ts';
import { cycleRepo, type Cycle } from '../consent/index.ts';
import { compensationLegRepo } from '../../value_balancing/mixed/index.ts';

export const RECOVERY_MODULE = 'F02.S03.M04' as const;
export const HANDOVER_ATTESTATION_SCHEMA = 'classrup.mutiny.handover_attestation/v1' as const;
export const RECOVERY_CASE_SCHEMA = 'classrup.mutiny.recovery_case/v1' as const;
export const RECOVERY_ACTION_SCHEMA = 'classrup.mutiny.recovery_action/v1' as const;

const ISSUE_WAIT_WINDOW_MS = 48 * HOUR_MS;
const RECOVERY_DEADLINE_MS = 14 * DAY_MS;
const MAX_OPTIONS_PER_CASE = 12;
const MAX_ATTESTATIONS_PER_LEG = 6;
const MAX_ATTESTATIONS_PER_CYCLE = 64;

export const recoveryErrors = defineErrors({
  MUTINY_ATTESTATION_NOT_ALLOWED: { status: 409, retryable: false },
  MUTINY_ATTESTATION_ROLE_INVALID: { status: 403, retryable: false },
  MUTINY_ATTESTATION_STATEMENT_INVALID: { status: 422, retryable: false },
  MUTINY_ATTESTATION_ITEMS_MISMATCH: { status: 422, retryable: false },
  MUTINY_ATTESTATION_DUPLICATE: { status: 409, retryable: false },
  MUTINY_ISSUE_NOT_ALLOWED: { status: 409, retryable: false },
  MUTINY_RECOVERY_OPTION_INVALID: { status: 422, retryable: false },
  MUTINY_RECOVERY_ROLE_INVALID: { status: 403, retryable: false },
  MUTINY_RECOVERY_DISPOSITION_UNSIGNED: { status: 409, retryable: false },
});

export const attestationKindSchema = z.enum([
  'handed_over',
  'received',
  'issue_reported',
  'returned',
  'return_confirmed',
]);
export type AttestationKind = z.output<typeof attestationKindSchema>;

export const issueCodeSchema = z.enum(['not_received', 'not_as_described', 'damaged', 'other']);
export type IssueCode = z.output<typeof issueCodeSchema>;

export const attestationItemSchema = z.strictObject({
  inventoryItemId: mutinyIdSchema,
  quantity: z.int().min(1).max(99),
});

export const handoverAttestationSchema = z.strictObject({
  id: mutinyIdSchema,
  tenantId: mutinyIdSchema,
  cycleId: mutinyIdSchema,
  legId: mutinyIdSchema,
  kind: attestationKindSchema,
  attestorId: mutinyDidSchema,
  attestorRole: z.enum(['giver', 'receiver']),
  items: z.array(attestationItemSchema).min(1).max(5),
  issueCode: issueCodeSchema.optional(),
  note: note280Schema.optional(),
  evidenceRefs: z.array(z.string().regex(BLOB_REF_RE)).max(3),
  claimedAt: mutinyTimestampSchema,
  receivedAtLocal: mutinyTimestampSchema,
  direction: z.enum(['own', 'peer']),
  cid: mutinyCidSchema,
  sig: z.string().min(1).max(512),
  deviceKeyId: mutinyIdSchema,
  status: z.enum(['valid', 'invalid']),
  provenance: provenanceSchema.optional(),
  revision: z.int().min(1),
  createdAt: mutinyTimestampSchema,
  updatedAt: mutinyTimestampSchema,
});
export type HandoverAttestation = z.output<typeof handoverAttestationSchema>;

export const recoveryOptionKindSchema = z.enum(['return_item', 'compensation', 'waive', 'dispute']);
export type RecoveryOptionKind = z.output<typeof recoveryOptionKindSchema>;

export const recoveryOptionSchema = z.strictObject({
  optionId: mutinyIdSchema,
  kind: recoveryOptionKindSchema,
  legId: mutinyIdSchema.optional(),
  compensationLegId: mutinyIdSchema.optional(),
  proposedBy: mutinyDidSchema,
  proposalCid: mutinyCidSchema,
  requiredSignerIds: z.array(mutinyDidSchema).min(1).max(8),
  acceptedBy: z.array(z.strictObject({ did: mutinyDidSchema, actionCid: mutinyCidSchema })).max(8),
  status: z.enum(['proposed', 'accepted', 'rejected', 'completed']),
});
export type RecoveryOption = z.output<typeof recoveryOptionSchema>;

export const legDispositionSchema = z.strictObject({
  legId: mutinyIdSchema,
  disposition: z.enum(['converted', 'released', 'waived']),
  backedBy: z.strictObject({
    kind: z.enum(['signed_acceptance', 'dispute_outcome']),
    cids: z.array(mutinyCidSchema).min(1).max(8),
  }),
});
export type LegDisposition = z.output<typeof legDispositionSchema>;

export const recoveryCaseStatusSchema = z.enum(['open', 'escalated', 'resolved', 'closed_unresolved']);
export type RecoveryCaseStatus = z.output<typeof recoveryCaseStatusSchema>;

export const recoveryTriggerSchema = z.enum([
  'participant_dropped',
  'execution_timeout',
  'issue_reported',
  'late_attestation',
]);

export const recoveryCaseSchema = z.strictObject({
  id: mutinyIdSchema,
  tenantId: mutinyIdSchema,
  cycleId: mutinyIdSchema,
  trigger: recoveryTriggerSchema,
  handedOverLegIds: z.array(mutinyIdSchema).max(8),
  receivedLegIds: z.array(mutinyIdSchema).max(8),
  pendingLegIds: z.array(mutinyIdSchema).max(8),
  options: z.array(recoveryOptionSchema).max(MAX_OPTIONS_PER_CASE),
  dispositions: z.array(legDispositionSchema).max(8),
  disputeCaseId: mutinyIdSchema.optional(),
  status: recoveryCaseStatusSchema,
  outcome: z.enum(['agreed', 'dispute_outcome', 'unresolved']).optional(),
  participantIds: z.array(mutinyDidSchema).min(2).max(8),
  openedAt: mutinyTimestampSchema,
  deadlineAt: mutinyTimestampSchema,
  lastActivityAt: mutinyTimestampSchema,
  closedAt: mutinyTimestampSchema.optional(),
  revision: z.int().min(1),
  createdAt: mutinyTimestampSchema,
  updatedAt: mutinyTimestampSchema,
});
export type RecoveryCase = z.output<typeof recoveryCaseSchema>;

export const handoverAttestationRepo = defineRepo({
  type: 'mutiny.handover_attestation',
  schema: handoverAttestationSchema,
  indexes: {
    cycle: (d) => d.cycleId,
    leg: (d) => d.legId,
    cid: (d) => d.cid,
    legKind: (d) => (d.status === 'valid' ? `${d.legId}\u0000${d.kind}` : null),
  },
});

export const recoveryCaseRepo = defineRepo({
  type: 'mutiny.recovery_case',
  schema: recoveryCaseSchema,
  indexes: {
    cycle: (d) => d.cycleId,
    status: (d) => d.status,
    openCycle: (d) => (d.status === 'open' || d.status === 'escalated' ? d.cycleId : null),
  },
});

export const RECOVERY_CLASSIFICATION_MAP: classification.ClassificationMap = Object.freeze({
  schema: RECOVERY_CASE_SCHEMA,
  fields: Object.fromEntries(
    classification.fieldPathsOfZod(recoveryCaseSchema).map((path) => [path, { class: 'P2' as const }]),
  ),
});
try {
  classification.registerClassification(RECOVERY_CLASSIFICATION_MAP);
} catch {
  // Idempotent across repeated module loads.
}

export const legHandedOverEvent = defineEvent(
  'mutiny.leg.handed_over',
  1,
  'P2',
  z.strictObject({
    cycleId: mutinyIdSchema,
    legId: mutinyIdSchema,
    giverId: mutinyDidSchema,
    receiverId: mutinyDidSchema,
    participantIds: z.array(mutinyDidSchema).min(2).max(8),
    attestationId: mutinyIdSchema,
    attestationCid: mutinyCidSchema,
    direction: z.enum(['own', 'peer']),
  }),
);

export const legReceivedEvent = defineEvent(
  'mutiny.leg.received',
  1,
  'P2',
  z.strictObject({
    cycleId: mutinyIdSchema,
    legId: mutinyIdSchema,
    giverId: mutinyDidSchema,
    receiverId: mutinyDidSchema,
    participantIds: z.array(mutinyDidSchema).min(2).max(8),
    attestationId: mutinyIdSchema,
    attestationCid: mutinyCidSchema,
    inventoryItemIds: z.array(mutinyIdSchema).min(1).max(5),
    direction: z.enum(['own', 'peer']),
  }),
);

export const cycleCompletedEvent = defineEvent(
  'mutiny.cycle.completed',
  1,
  'P2',
  z.strictObject({
    cycleId: mutinyIdSchema,
    contextId: mutinyIdSchema,
    contextType: z.literal('cycle'),
    completionCid: id3CidSchema,
    receiptCids: z.array(mutinyCidSchema).min(2).max(8),
    revisionHash: id3CidSchema,
    parties: z.array(z.strictObject({ did: mutinyDidSchema, role: z.literal('participant') })).min(2).max(8),
    participantIds: z.array(mutinyDidSchema).min(2).max(8),
    legs: z.array(z.strictObject({ legId: mutinyIdSchema, giverId: mutinyDidSchema, receiverId: mutinyDidSchema })).min(2).max(8),
    completedAtLocal: mutinyTimestampSchema,
    compensationSettled: z.boolean(),
  }),
);

export const cyclePartiallyExecutedEvent = defineEvent(
  'mutiny.cycle.partially_executed',
  1,
  'P2',
  z.strictObject({
    cycleId: mutinyIdSchema,
    participantIds: z.array(mutinyDidSchema).min(2).max(8),
    trigger: recoveryTriggerSchema,
    handedOverLegIds: z.array(mutinyIdSchema).max(8),
    receivedLegIds: z.array(mutinyIdSchema).max(8),
    pendingLegIds: z.array(mutinyIdSchema).max(8),
    recoveryCaseId: mutinyIdSchema,
  }),
);

export const recoveryOpenedEvent = defineEvent(
  'mutiny.recovery.opened',
  1,
  'P2',
  z.strictObject({
    recoveryCaseId: mutinyIdSchema,
    cycleId: mutinyIdSchema,
    participantIds: z.array(mutinyDidSchema).min(2).max(8),
    trigger: recoveryTriggerSchema,
    deadlineAt: mutinyTimestampSchema,
  }),
);

export const recoveryResolvedEvent = defineEvent(
  'mutiny.recovery.resolved',
  1,
  'P2',
  z.strictObject({
    recoveryCaseId: mutinyIdSchema,
    cycleId: mutinyIdSchema,
    contextId: mutinyIdSchema,
    participantIds: z.array(mutinyDidSchema).min(2).max(8),
    parties: z.array(z.strictObject({ did: mutinyDidSchema, role: z.literal('participant') })).min(2).max(8),
    legs: z.array(z.strictObject({ legId: mutinyIdSchema, giverId: mutinyDidSchema, receiverId: mutinyDidSchema })).min(2).max(8),
    outcome: z.enum(['agreed', 'dispute_outcome', 'unresolved']),
    dispositions: z.array(legDispositionSchema).max(8),
    reviewUnlock: z.strictObject({
      unlocked: z.literal(true),
      disputeFlag: z.boolean(),
      evidenceCids: z.array(mutinyCidSchema).max(64),
    }),
  }),
);

/** Deterministic verifiable completion CID over sorted receipt and settlement evidence CIDs (N3). */
export function computeCompletionCid(input: {
  readonly cycleId: string;
  readonly revisionHash: string;
  readonly receipts: readonly string[];
  readonly settlements: readonly string[];
}): string {
  return computeContentCid({
    cycleId: input.cycleId,
    revisionHash: input.revisionHash,
    receipts: [...input.receipts].sort(compareLex),
    settlements: [...input.settlements].sort(compareLex),
  });
}

/** Derives exact `requiredSignerIds` per option kind (V13). */
export function deriveRecoveryRequiredSigners(input: {
  readonly kind: RecoveryOptionKind;
  readonly proposerId: string;
  readonly leg?: { readonly giverId: string; readonly receiverId: string };
  readonly compensation?: { readonly payerId: string; readonly payeeId: string };
  readonly lossBearerId?: string;
  readonly participantIds: readonly string[];
}): Result<readonly string[], AppError> {
  const isParticipant = (did: string) => input.participantIds.includes(did);
  if (input.kind === 'return_item') {
    if (!input.leg || !isParticipant(input.leg.giverId) || !isParticipant(input.leg.receiverId)) {
      return err(recoveryErrors.make('MUTINY_RECOVERY_OPTION_INVALID'));
    }
    return ok([...new Set([input.leg.giverId, input.leg.receiverId])].sort(compareLex));
  }
  if (input.kind === 'compensation') {
    if (
      !input.compensation ||
      input.compensation.payerId === input.compensation.payeeId ||
      !isParticipant(input.compensation.payerId) ||
      !isParticipant(input.compensation.payeeId)
    ) {
      return err(recoveryErrors.make('MUTINY_RECOVERY_OPTION_INVALID'));
    }
    return ok([...new Set([input.compensation.payerId, input.compensation.payeeId])].sort(compareLex));
  }
  if (input.kind === 'waive') {
    if (!input.lossBearerId || !isParticipant(input.lossBearerId)) {
      return err(recoveryErrors.make('MUTINY_RECOVERY_OPTION_INVALID'));
    }
    return ok([input.lossBearerId]);
  }
  if (!isParticipant(input.proposerId)) {
    return err(recoveryErrors.make('MUTINY_RECOVERY_OPTION_INVALID'));
  }
  return ok([input.proposerId]);
}

/** Inverted registration for F09.S02.M02 DisputeContextPort (`contextType: 'cycle'`). */
export function createCycleDisputeContextPort(tx: ReadScope): DisputeContextPort {
  return {
    types: ['cycle'],
    resolve(contextRef) {
      if (contextRef.type !== 'cycle') return undefined;
      const cycle = tx.repo(cycleRepo).get(contextRef.id)?.data;
      if (!cycle) return undefined;
      const hasRecovery = tx.repo(recoveryCaseRepo).query({ where: { cycle: cycle.id }, limit: 2 });
      const hasCase = hasRecovery.ok && hasRecovery.value.items.length > 0;
      if (!cycle.committedLocallyAt && !hasCase) return undefined;
      return {
        parties: cycle.participantIds.map((did) => ({ did, role: 'participant' })),
        contextCid: cycle.headRevisionHash,
      };
    },
  };
}

export interface RecoveryDisputePort {
  openDispute(input: {
    readonly contextRef: { readonly type: 'cycle'; readonly id: string };
    readonly reason: 'not_received' | 'not_as_described' | 'damage' | 'other';
    readonly description: string;
    readonly respondentIds: readonly string[];
    readonly evidence: readonly string[];
    readonly idempotencyRef: string;
  }): Promise<Result<{ readonly disputeCaseId: string; readonly syncState: MutinySyncState }, AppError>>
    | Result<{ readonly disputeCaseId: string; readonly syncState: MutinySyncState }, AppError>;
}

export interface RecoveryOptions {
  readonly blockPort?: MutinyBlockPort;
  readonly publishPort?: MutinyPublishPort;
  readonly disputePort?: RecoveryDisputePort;
  readonly verifyStrippedEvidenceBlob?: (blobRef: string) => boolean;
  readonly onActivateRecoveryCompensation?: (
    ctx: CommandContext,
    input: { readonly compensationLegId: string; readonly recoveryCaseId: string; readonly acceptingActionCid: string },
  ) => Promise<Result<void, AppError>> | Result<void, AppError>;
}

const inboundAttestationPayloadSchema = z.strictObject({
  cycleId: mutinyIdSchema,
  legId: mutinyIdSchema,
  kind: attestationKindSchema,
  items: z.array(attestationItemSchema).min(1).max(5),
  issueCode: issueCodeSchema.optional(),
  note: note280Schema.optional(),
  evidenceRefs: z.array(z.string().regex(BLOB_REF_RE)).max(3).optional(),
  deviceKeyId: mutinyIdSchema.optional(),
});

const inboundRecoveryActionPayloadSchema = z.strictObject({
  recoveryCaseId: mutinyIdSchema,
  action: z.enum(['propose', 'accept', 'reject']),
  optionId: mutinyIdSchema,
  kind: recoveryOptionKindSchema.optional(),
  legId: mutinyIdSchema.optional(),
  compensationLegId: mutinyIdSchema.optional(),
  requiredSignerIds: z.array(mutinyDidSchema).min(1).max(8).optional(),
});

function expectedAttestorRole(kind: AttestationKind): 'giver' | 'receiver' {
  return kind === 'handed_over' || kind === 'returned' || kind === 'return_confirmed' ? 'giver' : 'receiver';
}

export function recoveryDefinitions(options: RecoveryOptions = {}) {
  function openOrUpdateRecoveryCase(
    ctx: CommandContext,
    cycle: Cycle,
    trigger: z.output<typeof recoveryTriggerSchema>,
    nowMs: number,
  ): Result<RecoveryCase, AppError> {
    const nowIso = formatIsoMs(nowMs);
    const attQ = ctx.tx.repo(handoverAttestationRepo).query({ where: { cycle: cycle.id }, limit: 100 });
    const attestations = attQ.ok ? attQ.value.items.map((r) => r.data).filter((a) => a.status === 'valid') : [];
    const handedOverLegIds = [...new Set(attestations.filter((a) => a.kind === 'handed_over').map((a) => a.legId))];
    const receivedLegIds = [...new Set(attestations.filter((a) => a.kind === 'received').map((a) => a.legId))];
    const activeSet = new Set([...handedOverLegIds, ...receivedLegIds]);
    const pendingLegIds = cycle.legs.map((l) => l.legId).filter((id) => !activeSet.has(id));

    const caseRepo = ctx.tx.repo(recoveryCaseRepo);
    const existingQ = caseRepo.query({ where: { openCycle: cycle.id }, limit: 2 });
    if (!existingQ.ok) return existingQ;
    const existing = existingQ.value.items[0];
    if (existing) {
      const updated: RecoveryCase = {
        ...existing.data,
        handedOverLegIds,
        receivedLegIds,
        pendingLegIds,
        lastActivityAt: nowIso,
        revision: existing.revision + 1,
        updatedAt: nowIso,
      };
      const saved = caseRepo.put(existing.id, updated, { expectedRevision: existing.revision });
      if (!saved.ok) return saved;
      return ok(updated);
    }

    const recoveryCaseId = ctx.ids.next();
    const deadlineAt = formatIsoMs(nowMs + RECOVERY_DEADLINE_MS);
    const record: RecoveryCase = {
      id: recoveryCaseId,
      tenantId: ctx.tenantId,
      cycleId: cycle.id,
      trigger,
      handedOverLegIds,
      receivedLegIds,
      pendingLegIds,
      options: [],
      dispositions: [],
      status: 'open',
      participantIds: [...cycle.participantIds],
      openedAt: nowIso,
      deadlineAt,
      lastActivityAt: nowIso,
      revision: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const saved = caseRepo.put(recoveryCaseId, record, { expectedRevision: 0 });
    if (!saved.ok) return saved;

    if (cycle.status === 'committed' || cycle.status === 'executing') {
      const cRepo = ctx.tx.repo(cycleRepo);
      const cFound = cRepo.get(cycle.id);
      if (cFound) {
        const cSave = cRepo.put(
          cFound.id,
          { ...cFound.data, status: 'partially_executed', revision: cFound.revision + 1, updatedAt: nowIso },
          { expectedRevision: cFound.revision },
        );
        if (!cSave.ok) return cSave;
      }
      ctx.emit(cyclePartiallyExecutedEvent, {
        aggregate: { type: 'cycle', id: cycle.id },
        revision: 1,
        payload: {
          cycleId: cycle.id,
          participantIds: cycle.participantIds,
          trigger,
          handedOverLegIds,
          receivedLegIds,
          pendingLegIds,
          recoveryCaseId,
        },
      });
    }

    ctx.emit(recoveryOpenedEvent, {
      aggregate: { type: 'recovery_case', id: recoveryCaseId },
      revision: 1,
      payload: {
        recoveryCaseId,
        cycleId: cycle.id,
        participantIds: cycle.participantIds,
        trigger,
        deadlineAt,
      },
    });
    return ok(record);
  }

  function evaluateCycleCompletion(ctx: CommandContext, cycle: Cycle, nowIso: string): Result<Cycle['status'], AppError> {
    if (cycle.status !== 'committed' && cycle.status !== 'executing') return ok(cycle.status);
    const attQ = ctx.tx.repo(handoverAttestationRepo).query({ where: { cycle: cycle.id }, limit: 100 });
    if (!attQ.ok) return attQ;
    const validReceipts = attQ.value.items
      .map((r) => r.data)
      .filter((a) => a.status === 'valid' && a.kind === 'received');

    const receiptByLeg = new Map(validReceipts.map((r) => [r.legId, r.cid]));
    const allLegsReceived = cycle.legs.every((l) => receiptByLeg.has(l.legId));

    const compQ = ctx.tx.repo(compensationLegRepo).query({ where: { subjectTypeId: `cycle\u0000${cycle.id}` }, limit: 32 });
    const compLegs = compQ.ok ? compQ.value.items.map((r) => r.data).filter((c) => c.status !== 'withdrawn' && c.status !== 'waived') : [];
    const compensationSettled = compLegs.every((c) => c.status === 'settled');

    if (allLegsReceived && compensationSettled) {
      const receiptCids = cycle.legs.map((l) => receiptByLeg.get(l.legId)!).sort(compareLex);
      const settlementCids = compLegs.map((c) => c.paymentClaimId ?? c.id).sort(compareLex);
      const completionCid = computeCompletionCid({
        cycleId: cycle.id,
        revisionHash: cycle.headRevisionHash,
        receipts: receiptCids,
        settlements: settlementCids,
      });

      const cRepo = ctx.tx.repo(cycleRepo);
      const cFound = cRepo.get(cycle.id);
      if (cFound) {
        const cSave = cRepo.put(
          cFound.id,
          { ...cFound.data, status: 'completed', closeReason: 'completed', revision: cFound.revision + 1, updatedAt: nowIso },
          { expectedRevision: cFound.revision },
        );
        if (!cSave.ok) return cSave;
      }

      ctx.emit(cycleCompletedEvent, {
        aggregate: { type: 'cycle', id: cycle.id },
        revision: (cRepo.get(cycle.id)?.revision ?? 1),
        payload: {
          cycleId: cycle.id,
          contextId: cycle.id,
          contextType: 'cycle',
          completionCid,
          receiptCids,
          revisionHash: cycle.headRevisionHash,
          parties: cycle.participantIds.map((did) => ({ did, role: 'participant' as const })),
          participantIds: cycle.participantIds,
          legs: cycle.legs,
          completedAtLocal: nowIso,
          compensationSettled,
        },
      });
      return ok('completed');
    }

    if (cycle.status === 'committed') {
      const cRepo = ctx.tx.repo(cycleRepo);
      const cFound = cRepo.get(cycle.id);
      if (cFound) {
        const cSave = cRepo.put(
          cFound.id,
          { ...cFound.data, status: 'executing', revision: cFound.revision + 1, updatedAt: nowIso },
          { expectedRevision: cFound.revision },
        );
        if (!cSave.ok) return cSave;
      }
      return ok('executing');
    }

    return ok(cycle.status);
  }

  const attest = defineCommand({
    name: 'mutiny.attestation.attest',
    module: RECOVERY_MODULE,
    capability: 'mutiny.attestation.attest',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      cycleId: mutinyIdSchema,
      legId: mutinyIdSchema,
      kind: attestationKindSchema,
      items: z.array(attestationItemSchema).min(1).max(5).optional(),
      issueCode: issueCodeSchema.optional(),
      note: note280Schema.optional(),
      evidenceRefs: z.array(z.string().regex(BLOB_REF_RE)).max(3).optional(),
    }),
    async handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const attestorId = actor.value;
      const nowMs = ctx.clock.now();
      const nowIso = formatIsoMs(nowMs);

      const cFound = ctx.tx.repo(cycleRepo).get(input.cycleId);
      if (!cFound) return err(appError('NOT_FOUND'));
      const cycle = cFound.data;

      const leg = cycle.legs.find((l) => l.legId === input.legId);
      if (!leg) return err(appError('NOT_FOUND'));

      // V02: role check on leg.
      const role = expectedAttestorRole(input.kind);
      const requiredDid = role === 'giver' ? leg.giverId : leg.receiverId;
      if (attestorId !== requiredDid) {
        return err(recoveryErrors.make('MUTINY_ATTESTATION_ROLE_INVALID'));
      }

      // V01: cycle state / recovery state check.
      if (input.kind === 'returned' || input.kind === 'return_confirmed') {
        const openCaseQ = ctx.tx.repo(recoveryCaseRepo).query({ where: { openCycle: cycle.id }, limit: 2 });
        const openCase = openCaseQ.ok ? openCaseQ.value.items[0]?.data : undefined;
        const hasAcceptedReturn = openCase?.options.some(
          (o) => o.kind === 'return_item' && o.legId === leg.legId && o.status === 'accepted',
        );
        if (!hasAcceptedReturn) {
          return err(recoveryErrors.make('MUTINY_ATTESTATION_NOT_ALLOWED'));
        }
      } else if (cycle.status !== 'committed' && cycle.status !== 'executing') {
        return err(recoveryErrors.make('MUTINY_ATTESTATION_NOT_ALLOWED'));
      }

      // V08: evidenceRefs stripped & bounded.
      const evidenceRefs = input.evidenceRefs ?? [];
      if (options.verifyStrippedEvidenceBlob) {
        for (const ref of evidenceRefs) {
          if (!options.verifyStrippedEvidenceBlob(ref)) {
            return err(appError('VALIDATION_FAILED', { params: { field: 'evidenceRefs' } }));
          }
        }
      }

      const attRepo = ctx.tx.repo(handoverAttestationRepo);
      const cycleAttsQ = attRepo.query({ where: { cycle: cycle.id }, limit: MAX_ATTESTATIONS_PER_CYCLE + 1 });
      if (!cycleAttsQ.ok) return cycleAttsQ;
      if (cycleAttsQ.value.items.length >= MAX_ATTESTATIONS_PER_CYCLE) {
        return err(appError('PRECONDITION_FAILED'));
      }
      const legAtts = cycleAttsQ.value.items.map((r) => r.data).filter((a) => a.legId === leg.legId);
      if (legAtts.length >= MAX_ATTESTATIONS_PER_LEG) {
        return err(appError('PRECONDITION_FAILED'));
      }

      // V06: unique handed_over / received per leg.
      if ((input.kind === 'handed_over' || input.kind === 'received') && legAtts.some((a) => a.kind === input.kind && a.status === 'valid')) {
        return err(recoveryErrors.make('MUTINY_ATTESTATION_DUPLICATE'));
      }

      // V07: issue_reported requires issueCode and either giver's handed_over or >= 48 h since local commit.
      if (input.kind === 'issue_reported') {
        if (!input.issueCode) return err(recoveryErrors.make('MUTINY_ISSUE_NOT_ALLOWED'));
        const hasGiverHandedOver = legAtts.some((a) => a.kind === 'handed_over' && a.status === 'valid');
        const commitMs = cycle.committedLocallyAt ? tryParseIsoMs(cycle.committedLocallyAt) : null;
        const waited48h = commitMs !== null && nowMs - commitMs >= ISSUE_WAIT_WINDOW_MS;
        if (!hasGiverHandedOver && !waited48h) {
          return err(recoveryErrors.make('MUTINY_ISSUE_NOT_ALLOWED'));
        }
      }

      const items = input.items ?? [{ inventoryItemId: leg.legId, quantity: 1 }];
      const payload = {
        cycleId: cycle.id,
        legId: leg.legId,
        kind: input.kind,
        items,
        ...(input.issueCode !== undefined ? { issueCode: input.issueCode } : {}),
        ...(input.note !== undefined ? { note: input.note } : {}),
        evidenceRefs,
        deviceKeyId: attestorId,
      };

      let cid = computeContentCid({ type: HANDOVER_ATTESTATION_SCHEMA, author: attestorId, payload, claimedAt: nowIso });
      let sig = `local:${cid}`;
      let syncState: MutinySyncState = 'local_committed';

      if (options.publishPort) {
        const pub = await options.publishPort.publish({
          type: HANDOVER_ATTESTATION_SCHEMA,
          audience: 'participants',
          stream: `thr:${cycle.id}`,
          payload,
        });
        if (!pub.ok) return pub;
        cid = pub.value.cid;
        sig = pub.value.sig;
        syncState = pub.value.syncState;
      }

      const attestationId = ctx.ids.next();
      const record: HandoverAttestation = {
        id: attestationId,
        tenantId: ctx.tenantId,
        cycleId: cycle.id,
        legId: leg.legId,
        kind: input.kind,
        attestorId,
        attestorRole: role,
        items,
        ...(input.issueCode !== undefined ? { issueCode: input.issueCode } : {}),
        ...(input.note !== undefined ? { note: input.note } : {}),
        evidenceRefs,
        claimedAt: nowIso,
        receivedAtLocal: nowIso,
        direction: 'own',
        cid,
        sig,
        deviceKeyId: attestorId,
        status: 'valid',
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const saved = attRepo.put(attestationId, record, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      if (input.kind === 'handed_over') {
        ctx.emit(legHandedOverEvent, {
          aggregate: { type: 'handover_attestation', id: attestationId },
          revision: 1,
          payload: {
            cycleId: cycle.id,
            legId: leg.legId,
            giverId: leg.giverId,
            receiverId: leg.receiverId,
            participantIds: cycle.participantIds,
            attestationId,
            attestationCid: cid,
            direction: 'own',
          },
        });
      } else if (input.kind === 'received') {
        ctx.emit(legReceivedEvent, {
          aggregate: { type: 'handover_attestation', id: attestationId },
          revision: 1,
          payload: {
            cycleId: cycle.id,
            legId: leg.legId,
            giverId: leg.giverId,
            receiverId: leg.receiverId,
            participantIds: cycle.participantIds,
            attestationId,
            attestationCid: cid,
            inventoryItemIds: items.map((it) => it.inventoryItemId),
            direction: 'own',
          },
        });
      }

      let nextCycleStatus: Cycle['status'] = cycle.status;
      if (input.kind === 'issue_reported') {
        const opened = openOrUpdateRecoveryCase(ctx, cycle, 'issue_reported', nowMs);
        if (!opened.ok) return opened;
        nextCycleStatus = 'partially_executed';
      } else if (input.kind === 'handed_over' || input.kind === 'received') {
        const comp = evaluateCycleCompletion(ctx, cycle, nowIso);
        if (!comp.ok) return comp;
        nextCycleStatus = comp.value;
      }

      return ok({ attestationId, cid, cycleStatus: nextCycleStatus, legStatus: input.kind, syncState });
    },
  });

  const ingestAttestation = defineCommand({
    name: 'mutiny.attestation.ingest',
    module: RECOVERY_MODULE,
    capability: 'mutiny.attestation.ingest',
    idempotent: true,
    input: z.strictObject({
      envelope: z.unknown(),
      provenance: provenanceSchema.optional(),
    }),
    async handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const localPrincipal = actor.value;
      const nowMs = ctx.clock.now();
      const nowIso = formatIsoMs(nowMs);

      const verified = await verifyInboundEnvelope(input.envelope, {
        expectedType: HANDOVER_ATTESTATION_SCHEMA,
        now: nowMs,
      });
      if (!verified.ok) {
        return err(recoveryErrors.make('MUTINY_ATTESTATION_STATEMENT_INVALID'));
      }
      const env = verified.value;
      if (isClaimedTimeFromFuture(env.createdAt, nowMs)) {
        return err(recoveryErrors.make('MUTINY_ATTESTATION_STATEMENT_INVALID'));
      }
      if (options.blockPort?.isBlocked(localPrincipal, env.author)) {
        return ok({ accepted: false });
      }

      const parsed = inboundAttestationPayloadSchema.safeParse(env.payload);
      if (!parsed.success) {
        return err(appError('VALIDATION_FAILED'));
      }
      const payload = parsed.data;

      const cFound = ctx.tx.repo(cycleRepo).get(payload.cycleId);
      if (!cFound) return err(appError('NOT_FOUND'));
      const cycle = cFound.data;
      const leg = cycle.legs.find((l) => l.legId === payload.legId);
      if (!leg) return err(recoveryErrors.make('MUTINY_ATTESTATION_STATEMENT_INVALID'));

      const role = expectedAttestorRole(payload.kind);
      const expectedSigner = role === 'giver' ? leg.giverId : leg.receiverId;
      if (env.author !== expectedSigner) {
        return err(recoveryErrors.make('MUTINY_ATTESTATION_ROLE_INVALID'));
      }

      const attRepo = ctx.tx.repo(handoverAttestationRepo);
      const dupCid = attRepo.query({ where: { cid: env.cid }, limit: 2 });
      if (dupCid.ok && dupCid.value.items[0]) {
        return ok({ accepted: true, attestationId: dupCid.value.items[0].id, cycleStatus: cycle.status });
      }
      if (payload.kind === 'handed_over' || payload.kind === 'received') {
        const dupKind = attRepo.query({ where: { legKind: `${leg.legId}\u0000${payload.kind}` }, limit: 2 });
        if (dupKind.ok && dupKind.value.items.length > 0) {
          return err(recoveryErrors.make('MUTINY_ATTESTATION_DUPLICATE'));
        }
      }

      const attestationId = ctx.ids.next();
      const record: HandoverAttestation = {
        id: attestationId,
        tenantId: ctx.tenantId,
        cycleId: cycle.id,
        legId: leg.legId,
        kind: payload.kind,
        attestorId: env.author,
        attestorRole: role,
        items: payload.items,
        ...(payload.issueCode !== undefined ? { issueCode: payload.issueCode } : {}),
        ...(payload.note !== undefined ? { note: payload.note } : {}),
        evidenceRefs: payload.evidenceRefs ?? [],
        claimedAt: env.createdAt,
        receivedAtLocal: nowIso,
        direction: 'peer',
        cid: env.cid,
        sig: env.sig,
        deviceKeyId: payload.deviceKeyId ?? env.author,
        status: 'valid',
        provenance: { ...input.provenance, receivedAt: nowIso, verifiedAt: nowIso },
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const saved = attRepo.put(attestationId, record, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      // Late attestation arriving after cancellation never reopens the cycle; opens a standalone recovery case!
      if (cycle.status === 'cancelled') {
        const lateCase = openOrUpdateRecoveryCase(ctx, cycle, 'late_attestation', nowMs);
        if (!lateCase.ok) return lateCase;
        return ok({ accepted: true, attestationId, cycleStatus: 'cancelled' });
      }

      if (payload.kind === 'handed_over') {
        ctx.emit(legHandedOverEvent, {
          aggregate: { type: 'handover_attestation', id: attestationId },
          revision: 1,
          payload: {
            cycleId: cycle.id,
            legId: leg.legId,
            giverId: leg.giverId,
            receiverId: leg.receiverId,
            participantIds: cycle.participantIds,
            attestationId,
            attestationCid: env.cid,
            direction: 'peer',
          },
        });
      } else if (payload.kind === 'received') {
        ctx.emit(legReceivedEvent, {
          aggregate: { type: 'handover_attestation', id: attestationId },
          revision: 1,
          payload: {
            cycleId: cycle.id,
            legId: leg.legId,
            giverId: leg.giverId,
            receiverId: leg.receiverId,
            participantIds: cycle.participantIds,
            attestationId,
            attestationCid: env.cid,
            inventoryItemIds: payload.items.map((it) => it.inventoryItemId),
            direction: 'peer',
          },
        });
      }

      let nextStatus: Cycle['status'] = cycle.status;
      if (payload.kind === 'issue_reported') {
        const opened = openOrUpdateRecoveryCase(ctx, cycle, 'issue_reported', nowMs);
        if (!opened.ok) return opened;
        nextStatus = 'partially_executed';
      } else if (payload.kind === 'handed_over' || payload.kind === 'received') {
        const comp = evaluateCycleCompletion(ctx, cycle, nowIso);
        if (!comp.ok) return comp;
        nextStatus = comp.value;
      }

      return ok({ accepted: true, attestationId, cycleStatus: nextStatus });
    },
  });

  const listAttestationsForCycle = defineQuery({
    name: 'mutiny.attestation.list_for_cycle',
    module: RECOVERY_MODULE,
    capability: 'mutiny.attestation.read',
    input: z.strictObject({ cycleId: mutinyIdSchema }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const cycle = ctx.tx.repo(cycleRepo).get(input.cycleId)?.data;
      if (!cycle) return err(appError('NOT_FOUND'));
      const q = ctx.tx.repo(handoverAttestationRepo).query({ where: { cycle: cycle.id }, limit: 100 });
      if (!q.ok) return q;
      const items = q.value.items.map((r) => r.data);
      const legSummary = cycle.legs.map((l) => ({
        legId: l.legId,
        handedOver: items.some((a) => a.legId === l.legId && a.kind === 'handed_over' && a.status === 'valid'),
        received: items.some((a) => a.legId === l.legId && a.kind === 'received' && a.status === 'valid'),
        issue: items.some((a) => a.legId === l.legId && a.kind === 'issue_reported' && a.status === 'valid'),
      }));
      return ok({ items, legSummary });
    },
  });

  const proposeOption = defineCommand({
    name: 'mutiny.recovery.propose_option',
    module: RECOVERY_MODULE,
    capability: 'mutiny.recovery.propose_option',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      recoveryCaseId: mutinyIdSchema,
      kind: recoveryOptionKindSchema,
      legId: mutinyIdSchema.optional(),
      compensation: z
        .strictObject({
          payerId: mutinyDidSchema,
          payeeId: mutinyDidSchema,
          amount: positiveMoneySchema,
        })
        .optional(),
      lossBearerId: mutinyDidSchema.optional(),
      expectedRevision: z.int().min(1),
    }),
    async handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const proposerId = actor.value;
      const nowIso = formatIsoMs(ctx.clock.now());

      const repo = ctx.tx.repo(recoveryCaseRepo);
      const found = repo.get(input.recoveryCaseId);
      if (!found) return err(appError('NOT_FOUND'));
      if (found.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: found.revision } }));
      }
      const rc = found.data;
      if (rc.status !== 'open') return err(appError('CONFLICT_STATE', { params: { status: rc.status } }));
      if (!rc.participantIds.includes(proposerId) || rc.options.length >= MAX_OPTIONS_PER_CASE) {
        return err(recoveryErrors.make('MUTINY_RECOVERY_OPTION_INVALID'));
      }

      const cycle = ctx.tx.repo(cycleRepo).get(rc.cycleId)?.data;
      const leg = input.legId ? cycle?.legs.find((l) => l.legId === input.legId) : undefined;
      const reqSignersRes = deriveRecoveryRequiredSigners({
        kind: input.kind,
        proposerId,
        leg,
        compensation: input.compensation,
        lossBearerId: input.lossBearerId,
        participantIds: rc.participantIds,
      });
      if (!reqSignersRes.ok) return reqSignersRes;
      const requiredSignerIds = [...reqSignersRes.value];

      let compensationLegId: string | undefined;
      if (input.kind === 'compensation' && input.compensation) {
        compensationLegId = ctx.ids.next();
        const compSave = ctx.tx.repo(compensationLegRepo).put(
          compensationLegId,
          {
            id: compensationLegId,
            tenantId: ctx.tenantId,
            subjectType: 'recovery_case',
            subjectId: rc.id,
            kind: 'money',
            payerId: input.compensation.payerId,
            payeeId: input.compensation.payeeId,
            amount: input.compensation.amount,
            planBasis: 'manual',
            methods: ['cash', 'crypto', 'external'],
            status: 'proposed',
            obligationId: compensationLegId,
            revision: 1,
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          { expectedRevision: 0 },
        );
        if (!compSave.ok) return compSave;
      }

      const optionId = ctx.ids.next();
      let proposalCid = computeContentCid({
        recoveryCaseId: rc.id,
        optionId,
        kind: input.kind,
        legId: input.legId ?? null,
        compensationLegId: compensationLegId ?? null,
        requiredSignerIds,
        proposedBy: proposerId,
      });
      let syncState: MutinySyncState = 'local_committed';

      if (options.publishPort) {
        const pub = await options.publishPort.publish({
          type: RECOVERY_ACTION_SCHEMA,
          audience: 'participants',
          stream: `thr:${rc.cycleId}`,
          payload: {
            recoveryCaseId: rc.id,
            action: 'propose',
            optionId,
            kind: input.kind,
            ...(input.legId !== undefined ? { legId: input.legId } : {}),
            ...(compensationLegId !== undefined ? { compensationLegId } : {}),
            requiredSignerIds,
          },
        });
        if (!pub.ok) return pub;
        proposalCid = pub.value.cid;
        syncState = pub.value.syncState;
      }

      const newOption: RecoveryOption = {
        optionId,
        kind: input.kind,
        ...(input.legId !== undefined ? { legId: input.legId } : {}),
        ...(compensationLegId !== undefined ? { compensationLegId } : {}),
        proposedBy: proposerId,
        proposalCid,
        requiredSignerIds,
        acceptedBy: [],
        status: 'proposed',
      };
      const updated: RecoveryCase = {
        ...rc,
        options: [...rc.options, newOption],
        lastActivityAt: nowIso,
        revision: found.revision + 1,
        updatedAt: nowIso,
      };
      const saved = repo.put(found.id, updated, { expectedRevision: found.revision });
      if (!saved.ok) return saved;

      return ok({ recoveryCaseId: found.id, optionId, revision: saved.value.revision, syncState });
    },
  });

  const respond = defineCommand({
    name: 'mutiny.recovery.respond',
    module: RECOVERY_MODULE,
    capability: 'mutiny.recovery.respond',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      recoveryCaseId: mutinyIdSchema,
      optionId: mutinyIdSchema,
      decision: z.enum(['accept', 'reject']),
      expectedRevision: z.int().min(1),
    }),
    async handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const responderId = actor.value;
      const nowIso = formatIsoMs(ctx.clock.now());

      const repo = ctx.tx.repo(recoveryCaseRepo);
      const found = repo.get(input.recoveryCaseId);
      if (!found) return err(appError('NOT_FOUND'));
      if (found.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: found.revision } }));
      }
      const rc = found.data;
      if (rc.status !== 'open') return err(appError('CONFLICT_STATE', { params: { status: rc.status } }));

      const opt = rc.options.find((o) => o.optionId === input.optionId);
      if (!opt) return err(appError('NOT_FOUND'));
      if (opt.status !== 'proposed') return err(appError('CONFLICT_STATE', { params: { status: opt.status } }));

      // V10: only a DID in requiredSignerIds may respond.
      if (!opt.requiredSignerIds.includes(responderId)) {
        return err(recoveryErrors.make('MUTINY_RECOVERY_ROLE_INVALID'));
      }

      let actionCid = computeContentCid({
        recoveryCaseId: rc.id,
        optionId: opt.optionId,
        action: input.decision,
        responderId,
      });
      let syncState: MutinySyncState = 'local_committed';

      if (options.publishPort) {
        const pub = await options.publishPort.publish({
          type: RECOVERY_ACTION_SCHEMA,
          audience: 'participants',
          stream: `thr:${rc.cycleId}`,
          payload: {
            recoveryCaseId: rc.id,
            action: input.decision,
            optionId: opt.optionId,
          },
        });
        if (!pub.ok) return pub;
        actionCid = pub.value.cid;
        syncState = pub.value.syncState;
      }

      let nextOpt: RecoveryOption;
      if (input.decision === 'reject') {
        nextOpt = { ...opt, status: 'rejected' };
      } else {
        const already = opt.acceptedBy.some((a) => a.did === responderId);
        const acceptedBy = already ? opt.acceptedBy : [...opt.acceptedBy, { did: responderId, actionCid }];
        const allSigned = opt.requiredSignerIds.every((reqDid) => acceptedBy.some((a) => a.did === reqDid));
        nextOpt = { ...opt, acceptedBy, status: allSigned ? 'accepted' : 'proposed' };
      }

      // If last requiredSignerId accepted a compensation option, activate the CompensationLeg in the same tx!
      if (nextOpt.status === 'accepted' && nextOpt.kind === 'compensation' && nextOpt.compensationLegId && options.onActivateRecoveryCompensation) {
        const actRes = await options.onActivateRecoveryCompensation(ctx, {
          compensationLegId: nextOpt.compensationLegId,
          recoveryCaseId: rc.id,
          acceptingActionCid: actionCid,
        });
        if (!actRes.ok) return actRes;
      }

      // V12: only record a leg disposition when BOTH that leg's giver and receiver signed acceptance!
      const cycle = ctx.tx.repo(cycleRepo).get(rc.cycleId)?.data;
      const nextDispositions = [...rc.dispositions];
      if (nextOpt.status === 'accepted' && nextOpt.legId && cycle) {
        const leg = cycle.legs.find((l) => l.legId === nextOpt.legId);
        if (leg) {
          const giverSigned = nextOpt.acceptedBy.some((a) => a.did === leg.giverId);
          const receiverSigned = nextOpt.acceptedBy.some((a) => a.did === leg.receiverId);
          if (giverSigned && receiverSigned && !nextDispositions.some((d) => d.legId === leg.legId)) {
            nextDispositions.push({
              legId: leg.legId,
              disposition: nextOpt.kind === 'return_item' ? 'released' : 'waived',
              backedBy: {
                kind: 'signed_acceptance',
                cids: nextOpt.acceptedBy.map((a) => a.actionCid),
              },
            });
          }
        }
      }

      const nextOptions = rc.options.map((o) => (o.optionId === opt.optionId ? nextOpt : o));
      const allLegsDisposed = cycle ? cycle.legs.every((l) => nextDispositions.some((d) => d.legId === l.legId)) : false;
      const nextCaseStatus: RecoveryCaseStatus = allLegsDisposed ? 'resolved' : rc.status;

      const updated: RecoveryCase = {
        ...rc,
        options: nextOptions,
        dispositions: nextDispositions,
        status: nextCaseStatus,
        ...(nextCaseStatus === 'resolved' ? { outcome: 'agreed', closedAt: nowIso } : {}),
        lastActivityAt: nowIso,
        revision: found.revision + 1,
        updatedAt: nowIso,
      };
      const saved = repo.put(found.id, updated, { expectedRevision: found.revision });
      if (!saved.ok) return saved;

      if (nextCaseStatus === 'resolved' && cycle) {
        ctx.emit(recoveryResolvedEvent, {
          aggregate: { type: 'recovery_case', id: found.id },
          revision: saved.value.revision,
          payload: {
            recoveryCaseId: found.id,
            cycleId: cycle.id,
            contextId: cycle.id,
            participantIds: cycle.participantIds,
            parties: cycle.participantIds.map((did) => ({ did, role: 'participant' as const })),
            legs: cycle.legs,
            outcome: 'agreed',
            dispositions: nextDispositions,
            reviewUnlock: {
              unlocked: true,
              disputeFlag: false,
              evidenceCids: nextDispositions.flatMap((d) => d.backedBy.cids),
            },
          },
        });
      }

      return ok({
        recoveryCaseId: found.id,
        optionId: opt.optionId,
        status: nextOpt.status,
        caseStatus: nextCaseStatus,
        syncState,
      });
    },
  });

  const escalate = defineCommand({
    name: 'mutiny.recovery.escalate',
    module: RECOVERY_MODULE,
    capability: 'mutiny.recovery.escalate',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      recoveryCaseId: mutinyIdSchema,
      summary: boundedString({ min: 1, max: 1000 }),
      expectedRevision: z.int().min(1),
    }),
    async handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const principal = actor.value;
      const nowIso = formatIsoMs(ctx.clock.now());

      const repo = ctx.tx.repo(recoveryCaseRepo);
      const found = repo.get(input.recoveryCaseId);
      if (!found) return err(appError('NOT_FOUND'));
      if (found.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: found.revision } }));
      }
      const rc = found.data;
      if (!rc.participantIds.includes(principal)) return err(appError('FORBIDDEN'));
      if (rc.status !== 'open') return err(appError('CONFLICT_STATE', { params: { status: rc.status } }));

      const attQ = ctx.tx.repo(handoverAttestationRepo).query({ where: { cycle: rc.cycleId }, limit: 100 });
      const atts = attQ.ok ? attQ.value.items.map((r) => r.data) : [];
      const firstIssue = atts.find((a) => a.kind === 'issue_reported');
      const disputeReason: 'not_received' | 'not_as_described' | 'damage' | 'other' =
        firstIssue?.issueCode === 'not_received'
          ? 'not_received'
          : firstIssue?.issueCode === 'not_as_described'
            ? 'not_as_described'
            : firstIssue?.issueCode === 'damaged'
              ? 'damage'
              : 'other';

      const evidenceCids = [
        ...atts.map((a) => a.cid),
        ...rc.options.map((o) => o.proposalCid),
      ];
      const respondentIds = rc.participantIds.filter((did) => did !== principal);

      let disputeCaseId: string = ctx.ids.next();
      let syncState: MutinySyncState = 'local_committed';
      if (options.disputePort) {
        const opened = await options.disputePort.openDispute({
          contextRef: { type: 'cycle', id: rc.cycleId },
          reason: disputeReason,
          description: input.summary,
          respondentIds,
          evidence: evidenceCids,
          idempotencyRef: rc.id,
        });
        if (!opened.ok) return opened;
        disputeCaseId = opened.value.disputeCaseId;
        syncState = opened.value.syncState;
      }

      const updated: RecoveryCase = {
        ...rc,
        disputeCaseId,
        status: 'escalated',
        lastActivityAt: nowIso,
        revision: found.revision + 1,
        updatedAt: nowIso,
      };
      const saved = repo.put(found.id, updated, { expectedRevision: found.revision });
      if (!saved.ok) return saved;

      return ok({ recoveryCaseId: found.id, disputeCaseId, caseStatus: 'escalated' as const, syncState });
    },
  });

  const ingestRecovery = defineCommand({
    name: 'mutiny.recovery.ingest',
    module: RECOVERY_MODULE,
    capability: 'mutiny.recovery.ingest',
    idempotent: true,
    input: z.strictObject({
      envelope: z.unknown(),
      provenance: provenanceSchema.optional(),
    }),
    async handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const localPrincipal = actor.value;
      const nowMs = ctx.clock.now();
      const nowIso = formatIsoMs(nowMs);

      const verified = await verifyInboundEnvelope(input.envelope, {
        expectedType: RECOVERY_ACTION_SCHEMA,
        now: nowMs,
      });
      if (!verified.ok) {
        return err(recoveryErrors.make('MUTINY_ATTESTATION_STATEMENT_INVALID'));
      }
      const env = verified.value;
      if (isClaimedTimeFromFuture(env.createdAt, nowMs)) {
        return err(recoveryErrors.make('MUTINY_ATTESTATION_STATEMENT_INVALID'));
      }
      if (options.blockPort?.isBlocked(localPrincipal, env.author)) {
        return ok({ accepted: false });
      }

      const parsed = inboundRecoveryActionPayloadSchema.safeParse(env.payload);
      if (!parsed.success) return err(appError('VALIDATION_FAILED'));
      const payload = parsed.data;

      const repo = ctx.tx.repo(recoveryCaseRepo);
      const found = repo.get(payload.recoveryCaseId);
      if (!found) return ok({ accepted: false, quarantineReason: 'NOT_FOUND' });
      const rc = found.data;
      if (!rc.participantIds.includes(env.author)) {
        return err(recoveryErrors.make('MUTINY_RECOVERY_ROLE_INVALID'));
      }
      if (rc.status !== 'open') {
        return ok({ accepted: false, recoveryCaseId: rc.id, quarantineReason: 'CONFLICT_STATE' });
      }

      let nextOptions = [...rc.options];
      const nextDispositions = [...rc.dispositions];

      if (payload.action === 'propose') {
        if (!payload.kind || !payload.requiredSignerIds || rc.options.length >= MAX_OPTIONS_PER_CASE) {
          return err(recoveryErrors.make('MUTINY_RECOVERY_OPTION_INVALID'));
        }
        if (!rc.options.some((o) => o.optionId === payload.optionId)) {
          nextOptions.push({
            optionId: payload.optionId,
            kind: payload.kind,
            ...(payload.legId !== undefined ? { legId: payload.legId } : {}),
            ...(payload.compensationLegId !== undefined ? { compensationLegId: payload.compensationLegId } : {}),
            proposedBy: env.author,
            proposalCid: env.cid,
            requiredSignerIds: payload.requiredSignerIds,
            acceptedBy: [],
            status: 'proposed',
          });
        }
      } else {
        const opt = rc.options.find((o) => o.optionId === payload.optionId);
        if (!opt) return err(recoveryErrors.make('MUTINY_RECOVERY_OPTION_INVALID'));
        if (!opt.requiredSignerIds.includes(env.author)) {
          return err(recoveryErrors.make('MUTINY_RECOVERY_ROLE_INVALID'));
        }
        if (payload.action === 'reject') {
          nextOptions = nextOptions.map((o) => (o.optionId === opt.optionId ? { ...o, status: 'rejected' as const } : o));
        } else {
          const acceptedBy = opt.acceptedBy.some((a) => a.did === env.author)
            ? opt.acceptedBy
            : [...opt.acceptedBy, { did: env.author, actionCid: env.cid }];
          const allSigned = opt.requiredSignerIds.every((reqDid) => acceptedBy.some((a) => a.did === reqDid));
          const updatedOpt: RecoveryOption = { ...opt, acceptedBy, status: allSigned ? 'accepted' : 'proposed' };
          nextOptions = nextOptions.map((o) => (o.optionId === opt.optionId ? updatedOpt : o));

          if (updatedOpt.status === 'accepted' && updatedOpt.legId) {
            const cycle = ctx.tx.repo(cycleRepo).get(rc.cycleId)?.data;
            const leg = cycle?.legs.find((l) => l.legId === updatedOpt.legId);
            if (
              leg &&
              acceptedBy.some((a) => a.did === leg.giverId) &&
              acceptedBy.some((a) => a.did === leg.receiverId) &&
              !nextDispositions.some((d) => d.legId === leg.legId)
            ) {
              nextDispositions.push({
                legId: leg.legId,
                disposition: updatedOpt.kind === 'return_item' ? 'released' : 'waived',
                backedBy: { kind: 'signed_acceptance', cids: acceptedBy.map((a) => a.actionCid) },
              });
            }
          }
        }
      }

      const cycle = ctx.tx.repo(cycleRepo).get(rc.cycleId)?.data;
      const allLegsDisposed = cycle ? cycle.legs.every((l) => nextDispositions.some((d) => d.legId === l.legId)) : false;
      const nextStatus: RecoveryCaseStatus = allLegsDisposed ? 'resolved' : rc.status;

      const updated: RecoveryCase = {
        ...rc,
        options: nextOptions,
        dispositions: nextDispositions,
        status: nextStatus,
        ...(nextStatus === 'resolved' ? { outcome: 'agreed', closedAt: nowIso } : {}),
        lastActivityAt: nowIso,
        revision: found.revision + 1,
        updatedAt: nowIso,
      };
      const saved = repo.put(found.id, updated, { expectedRevision: found.revision });
      if (!saved.ok) return saved;

      if (nextStatus === 'resolved' && cycle) {
        ctx.emit(recoveryResolvedEvent, {
          aggregate: { type: 'recovery_case', id: found.id },
          revision: saved.value.revision,
          payload: {
            recoveryCaseId: found.id,
            cycleId: cycle.id,
            contextId: cycle.id,
            participantIds: cycle.participantIds,
            parties: cycle.participantIds.map((did) => ({ did, role: 'participant' as const })),
            legs: cycle.legs,
            outcome: 'agreed',
            dispositions: nextDispositions,
            reviewUnlock: {
              unlocked: true,
              disputeFlag: false,
              evidenceCids: nextDispositions.flatMap((d) => d.backedBy.cids),
            },
          },
        });
      }

      return ok({ accepted: true, recoveryCaseId: found.id });
    },
  });

  const getRecovery = defineQuery({
    name: 'mutiny.recovery.get',
    module: RECOVERY_MODULE,
    capability: 'mutiny.recovery.read',
    input: z.strictObject({ recoveryCaseId: mutinyIdSchema }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const found = ctx.tx.repo(recoveryCaseRepo).get(input.recoveryCaseId);
      if (!found) return err(appError('NOT_FOUND'));
      const rc = found.data;
      const cycle = ctx.tx.repo(cycleRepo).get(rc.cycleId)?.data;
      const deadlineMs = tryParseIsoMs(rc.deadlineAt);
      const pastDeadline = deadlineMs !== null && ctx.clock.now() >= deadlineMs;
      const availableOptions =
        rc.status !== 'open'
          ? []
          : pastDeadline
            ? ['waive', 'dispute']
            : ['return_item', 'compensation', 'waive', 'dispute'];
      return ok({
        case: rc,
        cycleStatus: cycle?.status ?? 'partially_executed',
        availableOptions,
      });
    },
  });

  const listMineRecovery = defineQuery({
    name: 'mutiny.recovery.list_mine',
    module: RECOVERY_MODULE,
    capability: 'mutiny.recovery.read',
    input: z.strictObject({
      status: recoveryCaseStatusSchema.optional(),
      cursor: z.string().max(64).optional(),
      limit: z.int().min(1).max(50).optional(),
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const principal = actor.value;
      const queried = ctx.tx.repo(recoveryCaseRepo).query({ limit: 500 });
      if (!queried.ok) return queried;
      const filtered = queried.value.items
        .map((r) => r.data)
        .filter((rc) => rc.participantIds.includes(principal) && (input.status === undefined || rc.status === input.status));
      return ok(paginateItems(filtered, input.cursor, input.limit ?? 50));
    },
  });

  return {
    attest,
    ingestAttestation,
    listAttestationsForCycle,
    proposeOption,
    respond,
    escalate,
    ingestRecovery,
    getRecovery,
    listMineRecovery,
    all: [
      attest,
      ingestAttestation,
      listAttestationsForCycle,
      proposeOption,
      respond,
      escalate,
      ingestRecovery,
      getRecovery,
      listMineRecovery,
    ] as const,
  };
}
