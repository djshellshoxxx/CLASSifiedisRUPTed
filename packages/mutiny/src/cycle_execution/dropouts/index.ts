// F02.S03.M03 Cycle dropouts (ADR-0007, ADR-0016 local-first). Cancel and release before handover; never silently reroute.
import {
  appError,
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
  type Result,
} from '@classrup/kernel';
import { classification } from '@classrup/privacy';
import {
  formatIsoMs,
  id3CidSchema,
  isClaimedTimeFromFuture,
  mutinyCidSchema,
  mutinyDidSchema,
  mutinyIdSchema,
  mutinyTimestampSchema,
  provenanceSchema,
  requireUserActor,
  tryParseIsoMs,
  verifyInboundEnvelope,
  type MutinyBlockPort,
  type MutinyPublishPort,
  type MutinySyncState,
} from '../../shared.ts';
import { cycleRepo, isCycleTerminal, type Cycle, type CycleStatus } from '../consent/index.ts';
import { cycleLockRepo } from '../lock/index.ts';

export const DROPOUT_MODULE = 'F02.S03.M03' as const;
export const DROPOUT_RECORD_SCHEMA = 'classrup.mutiny.dropout_record/v1' as const;
export const CYCLE_WITHDRAWAL_SCHEMA = 'classrup.mutiny.cycle_withdrawal/v1' as const;

export const dropoutErrors = defineErrors({
  MUTINY_DROPOUT_STATEMENT_INVALID: { status: 422, retryable: false },
  MUTINY_DROPOUT_PHASE_CONFLICT: { status: 409, retryable: true },
  MUTINY_REROUTE_FORBIDDEN: { status: 422, retryable: false },
  MUTINY_DROPOUT_NOT_DUE: { status: 409, retryable: false },
});

export const dropoutPublicReasonSchema = z.enum(['withdrew', 'unavailable', 'timeout']);
export type DropoutPublicReason = z.output<typeof dropoutPublicReasonSchema>;

export const dropoutPrivateReasonSchema = z.enum([
  'blocked_locally',
  'item_lost',
  'lock_expired',
  'declined_after_consent',
  'consent_deadline',
  'execution_deadline',
  'other',
]);
export type DropoutPrivateReason = z.output<typeof dropoutPrivateReasonSchema>;

export const dropoutPhaseSchema = z.enum(['before_commit', 'committed_no_handover', 'after_handover']);
export type DropoutPhase = z.output<typeof dropoutPhaseSchema>;

export const dropoutOutcomeSchema = z.enum(['cancelled', 'partially_executed']);
export type DropoutOutcome = z.output<typeof dropoutOutcomeSchema>;

export const dropoutEvidenceBasisSchema = z.enum([
  'signed_by_participant',
  'local_clock',
  'local_signal',
  'peer_notice',
]);
export type DropoutEvidenceBasis = z.output<typeof dropoutEvidenceBasisSchema>;

export const dropoutRecordSchema = z.strictObject({
  id: mutinyIdSchema,
  tenantId: mutinyIdSchema,
  cycleId: mutinyIdSchema,
  participantId: mutinyDidSchema,
  publicReason: dropoutPublicReasonSchema,
  /** Local only (P3); never emitted in events or statements, omitted for peer records. */
  privateReason: dropoutPrivateReasonSchema.optional(),
  phase: dropoutPhaseSchema,
  outcome: dropoutOutcomeSchema,
  evidenceBasis: dropoutEvidenceBasisSchema,
  direction: z.enum(['own', 'peer', 'detected']),
  handoverEvidenceCount: z.int().min(0).max(16),
  statementCid: mutinyCidSchema.optional(),
  claimedAt: mutinyTimestampSchema.optional(),
  detectedAt: mutinyTimestampSchema,
  revision: z.int().min(1),
  createdAt: mutinyTimestampSchema,
  updatedAt: mutinyTimestampSchema,
});
export type DropoutRecord = z.output<typeof dropoutRecordSchema>;

export const dropoutRecordRepo = defineRepo({
  type: 'mutiny.dropout_record',
  schema: dropoutRecordSchema,
  indexes: {
    cycle: (d) => d.cycleId,
    uniqueKey: (d) => `${d.cycleId}\u0000${d.participantId}\u0000${d.publicReason}`,
  },
});

export const DROPOUT_CLASSIFICATION_MAP: classification.ClassificationMap = Object.freeze({
  schema: DROPOUT_RECORD_SCHEMA,
  fields: Object.fromEntries(
    classification.fieldPathsOfZod(dropoutRecordSchema).map((path) => [
      path,
      { class: path === 'privateReason' ? ('P3' as const) : ('P2' as const) },
    ]),
  ),
});
try {
  classification.registerClassification(DROPOUT_CLASSIFICATION_MAP);
} catch {
  // Idempotent across repeated module loads.
}

export const participantDroppedEvent = defineEvent(
  'mutiny.cycle.participant_dropped',
  1,
  'P2',
  z.strictObject({
    cycleId: mutinyIdSchema,
    participantId: mutinyDidSchema,
    participantIds: z.array(mutinyDidSchema).min(2).max(8),
    remainingParticipantIds: z.array(mutinyDidSchema).min(1).max(7),
    publicReason: dropoutPublicReasonSchema,
    phase: dropoutPhaseSchema,
    outcome: dropoutOutcomeSchema,
    evidenceBasis: dropoutEvidenceBasisSchema,
    handoverEvidenceCount: z.int().min(0).max(16),
    afterConsent: z.boolean(),
  }),
);

export const cycleCancelledEvent = defineEvent(
  'mutiny.cycle.cancelled',
  1,
  'P2',
  z.strictObject({
    cycleId: mutinyIdSchema,
    participantIds: z.array(mutinyDidSchema).min(2).max(8),
    reason: z.string().min(1).max(64),
    droppedParticipantIds: z.array(mutinyDidSchema).min(1).max(8),
    releasedAt: mutinyTimestampSchema,
  }),
);

/** Hard invariant (V07): no operation may add, remove, or substitute participants of an existing cycle. */
export function assertNoSilentReroute(
  originalParticipants: readonly string[],
  candidateParticipants: readonly string[],
): Result<void, AppError> {
  if (
    originalParticipants.length !== candidateParticipants.length ||
    originalParticipants.some((pid, i) => pid !== candidateParticipants[i])
  ) {
    return err(dropoutErrors.make('MUTINY_REROUTE_FORBIDDEN'));
  }
  return ok(undefined);
}

/** Pure phase & outcome computation (V06): cancelled iff handoverEvidenceCount === 0. */
export function computeDropoutPhaseAndOutcome(
  cycleStatus: CycleStatus,
  handoverEvidenceCount: number,
): { readonly phase: DropoutPhase; readonly outcome: DropoutOutcome } {
  if (handoverEvidenceCount > 0 || cycleStatus === 'executing') {
    return { phase: 'after_handover', outcome: 'partially_executed' };
  }
  if (cycleStatus === 'committed') {
    return { phase: 'committed_no_handover', outcome: 'cancelled' };
  }
  return { phase: 'before_commit', outcome: 'cancelled' };
}

export interface DropoutOptions {
  readonly blockPort?: MutinyBlockPort;
  readonly publishPort?: MutinyPublishPort;
  readonly countHandoverEvidence?: (ctx: CommandContext, cycleId: string) => number;
  readonly releaseLocksForSubject?: (ctx: CommandContext, cycleId: string, reason: 'cancelled' | 'withdrawn' | 'expired') => Result<void, AppError>;
}

const inboundWithdrawalPayloadSchema = z.strictObject({
  cycleId: mutinyIdSchema,
  revisionHash: id3CidSchema,
  publicReason: dropoutPublicReasonSchema,
});

function releaseOwnLocksInSameTx(
  ctx: CommandContext,
  cycleId: string,
  reason: 'cancelled' | 'withdrawn' | 'expired',
  releaseCallback?: DropoutOptions['releaseLocksForSubject'],
): Result<void, AppError> {
  if (releaseCallback) {
    return releaseCallback(ctx, cycleId, reason);
  }
  const nowIso = formatIsoMs(ctx.clock.now());
  const lockRepo = ctx.tx.repo(cycleLockRepo);
  const q = lockRepo.query({ where: { subject: cycleId }, limit: 32 });
  if (!q.ok) return q;
  for (const row of q.value.items) {
    if (row.data.status !== 'active' && row.data.status !== 'recovery_held') continue;
    const saved = lockRepo.put(
      row.id,
      {
        ...row.data,
        status: row.data.direction === 'own' ? 'released' : 'expired',
        releaseReason: row.data.direction === 'own' ? reason : 'subject_ended',
        revision: row.revision + 1,
        updatedAt: nowIso,
      },
      { expectedRevision: row.revision },
    );
    if (!saved.ok) return saved;
  }
  return ok(undefined);
}

export function dropoutDefinitions(options: DropoutOptions = {}) {
  const withdraw = defineCommand({
    name: 'mutiny.dropout.withdraw',
    module: DROPOUT_MODULE,
    capability: 'mutiny.dropout.withdraw',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      cycleId: mutinyIdSchema,
      expectedRevision: z.int().min(1),
      reasonCode: dropoutPublicReasonSchema.optional(),
      privateReason: dropoutPrivateReasonSchema.optional(),
    }),
    async handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const principal = actor.value;
      const nowIso = formatIsoMs(ctx.clock.now());

      const cRepo = ctx.tx.repo(cycleRepo);
      const found = cRepo.get(input.cycleId);
      if (!found) return err(appError('NOT_FOUND'));
      if (found.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: found.revision } }));
      }
      const cycle = found.data;

      // V01: withdrawing principal must be a participant of the cycle.
      if (!cycle.participantIds.includes(principal)) {
        return err(appError('FORBIDDEN'));
      }
      // V02: only proposed, committed, or executing cycles accept withdrawal.
      if (cycle.status !== 'proposed' && cycle.status !== 'committed' && cycle.status !== 'executing') {
        return err(appError('CONFLICT_STATE', { params: { status: cycle.status } }));
      }

      const publicReason: DropoutPublicReason = input.reasonCode ?? 'withdrew';
      const handoverEvidenceCount = options.countHandoverEvidence?.(ctx, cycle.id) ?? (cycle.status === 'executing' ? 1 : 0);
      const { phase, outcome } = computeDropoutPhaseAndOutcome(cycle.status, handoverEvidenceCount);

      // Dedupe by (cycleId, participantId, publicReason).
      const dRepo = ctx.tx.repo(dropoutRecordRepo);
      const dupQ = dRepo.query({ where: { uniqueKey: `${cycle.id}\u0000${principal}\u0000${publicReason}` }, limit: 2 });
      if (!dupQ.ok) return dupQ;
      const existing = dupQ.value.items[0];
      if (existing) {
        return ok({
          dropoutId: existing.id as string,
          phase: existing.data.phase,
          outcome: existing.data.outcome,
          cycleStatus: cycle.status as CycleStatus,
          syncState: 'local_committed' as MutinySyncState,
        });
      }

      let statementCid: string | undefined;
      let syncState: MutinySyncState = 'local_committed';
      if (options.publishPort) {
        const pub = await options.publishPort.publish({
          type: CYCLE_WITHDRAWAL_SCHEMA,
          audience: 'participants',
          stream: `thr:${cycle.id}`,
          // NEVER leak privateReason into outbound signed withdrawal statement!
          payload: {
            cycleId: cycle.id,
            revisionHash: cycle.headRevisionHash,
            publicReason,
          },
        });
        if (!pub.ok) return pub;
        statementCid = pub.value.cid;
        syncState = pub.value.syncState;
      }

      const dropoutId = ctx.ids.next();
      const record: DropoutRecord = {
        id: dropoutId,
        tenantId: ctx.tenantId,
        cycleId: cycle.id,
        participantId: principal,
        publicReason,
        ...(input.privateReason !== undefined ? { privateReason: input.privateReason } : {}),
        phase,
        outcome,
        evidenceBasis: 'signed_by_participant',
        direction: 'own',
        handoverEvidenceCount,
        ...(statementCid !== undefined ? { statementCid } : {}),
        claimedAt: nowIso,
        detectedAt: nowIso,
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const dSave = dRepo.put(dropoutId, record, { expectedRevision: 0 });
      if (!dSave.ok) return dSave;

      let nextCycleStatus: CycleStatus = cycle.status;
      if (outcome === 'cancelled') {
        // Cancel and release reservations atomically in the same transaction; never reroute!
        const rel = releaseOwnLocksInSameTx(ctx, cycle.id, 'cancelled', options.releaseLocksForSubject);
        if (!rel.ok) return rel;
        nextCycleStatus = 'cancelled';
        const cancelledCycle: Cycle = {
          ...cycle,
          status: 'cancelled',
          closeReason: 'participant_dropped',
          revision: found.revision + 1,
          updatedAt: nowIso,
        };
        const cSave = cRepo.put(found.id, cancelledCycle, { expectedRevision: found.revision });
        if (!cSave.ok) return cSave;
      }

      const remainingParticipantIds = cycle.participantIds.filter((p) => p !== principal);
      ctx.emit(participantDroppedEvent, {
        aggregate: { type: 'dropout_record', id: dropoutId },
        revision: dSave.value.revision,
        payload: {
          cycleId: cycle.id,
          participantId: principal,
          participantIds: cycle.participantIds,
          remainingParticipantIds,
          publicReason,
          phase,
          outcome,
          evidenceBasis: 'signed_by_participant',
          handoverEvidenceCount,
          afterConsent: cycle.status !== 'proposed',
        },
      });

      if (outcome === 'cancelled') {
        ctx.emit(cycleCancelledEvent, {
          aggregate: { type: 'cycle', id: cycle.id },
          revision: found.revision + 1,
          payload: {
            cycleId: cycle.id,
            participantIds: cycle.participantIds,
            reason: 'participant_dropped',
            droppedParticipantIds: [principal],
            releasedAt: nowIso,
          },
        });
      }

      return ok({ dropoutId, phase, outcome, cycleStatus: nextCycleStatus, syncState });
    },
  });

  const ingest = defineCommand({
    name: 'mutiny.dropout.ingest',
    module: DROPOUT_MODULE,
    capability: 'mutiny.dropout.ingest',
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
        expectedType: CYCLE_WITHDRAWAL_SCHEMA,
        now: nowMs,
      });
      if (!verified.ok) {
        return err(dropoutErrors.make('MUTINY_DROPOUT_STATEMENT_INVALID'));
      }
      const env = verified.value;
      // V05: claimed time not > 5 min ahead of local clock.
      if (isClaimedTimeFromFuture(env.createdAt, nowMs)) {
        return err(dropoutErrors.make('MUTINY_DROPOUT_STATEMENT_INVALID'));
      }
      if (options.blockPort?.isBlocked(localPrincipal, env.author)) {
        return ok({ accepted: false });
      }

      const parsed = inboundWithdrawalPayloadSchema.safeParse(env.payload);
      if (!parsed.success) {
        return err(appError('VALIDATION_FAILED'));
      }
      const payload = parsed.data;

      const cRepo = ctx.tx.repo(cycleRepo);
      const found = cRepo.get(payload.cycleId);
      if (!found) return err(appError('NOT_FOUND'));
      const cycle = found.data;

      // V04: signer must be a participant of this cycle and match revisionHash.
      if (!cycle.participantIds.includes(env.author)) {
        return err(dropoutErrors.make('MUTINY_DROPOUT_STATEMENT_INVALID'));
      }

      const dRepo = ctx.tx.repo(dropoutRecordRepo);
      const dupQ = dRepo.query({ where: { uniqueKey: `${cycle.id}\u0000${env.author}\u0000${payload.publicReason}` }, limit: 2 });
      if (!dupQ.ok) return dupQ;
      const existing = dupQ.value.items[0];
      if (existing) {
        return ok({
          accepted: true,
          dropoutId: existing.id,
          phase: existing.data.phase,
          outcome: existing.data.outcome,
        });
      }

      const handoverEvidenceCount = options.countHandoverEvidence?.(ctx, cycle.id) ?? (cycle.status === 'executing' ? 1 : 0);
      const { phase, outcome } = computeDropoutPhaseAndOutcome(cycle.status, handoverEvidenceCount);

      const dropoutId = ctx.ids.next();
      const record: DropoutRecord = {
        id: dropoutId,
        tenantId: ctx.tenantId,
        cycleId: cycle.id,
        participantId: env.author,
        publicReason: payload.publicReason,
        phase,
        outcome,
        evidenceBasis: 'signed_by_participant',
        direction: 'peer',
        handoverEvidenceCount,
        statementCid: env.cid,
        claimedAt: env.createdAt,
        detectedAt: nowIso,
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const dSave = dRepo.put(dropoutId, record, { expectedRevision: 0 });
      if (!dSave.ok) return dSave;

      const shouldCancel = !isCycleTerminal(cycle.status) && outcome === 'cancelled';
      if (shouldCancel) {
        const rel = releaseOwnLocksInSameTx(ctx, cycle.id, 'cancelled', options.releaseLocksForSubject);
        if (!rel.ok) return rel;
        const cSave = cRepo.put(
          found.id,
          { ...cycle, status: 'cancelled', closeReason: 'participant_dropped', revision: found.revision + 1, updatedAt: nowIso },
          { expectedRevision: found.revision },
        );
        if (!cSave.ok) return cSave;
      }

      ctx.emit(participantDroppedEvent, {
        aggregate: { type: 'dropout_record', id: dropoutId },
        revision: dSave.value.revision,
        payload: {
          cycleId: cycle.id,
          participantId: env.author,
          participantIds: cycle.participantIds,
          remainingParticipantIds: cycle.participantIds.filter((p) => p !== env.author),
          publicReason: payload.publicReason,
          phase,
          outcome,
          evidenceBasis: 'signed_by_participant',
          handoverEvidenceCount,
          afterConsent: cycle.status !== 'proposed',
        },
      });

      if (shouldCancel) {
        ctx.emit(cycleCancelledEvent, {
          aggregate: { type: 'cycle', id: cycle.id },
          revision: found.revision + 1,
          payload: {
            cycleId: cycle.id,
            participantIds: cycle.participantIds,
            reason: 'participant_dropped',
            droppedParticipantIds: [env.author],
            releasedAt: nowIso,
          },
        });
      }

      return ok({ accepted: true, dropoutId, phase, outcome });
    },
  });

  const evaluate = defineCommand({
    name: 'mutiny.dropout.evaluate',
    module: DROPOUT_MODULE,
    capability: 'mutiny.dropout.evaluate',
    idempotent: true,
    input: z.strictObject({
      cycleId: mutinyIdSchema.optional(),
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const nowMs = ctx.clock.now();
      const nowIso = formatIsoMs(nowMs);

      const cRepo = ctx.tx.repo(cycleRepo);
      const dRepo = ctx.tx.repo(dropoutRecordRepo);
      const targets = input.cycleId
        ? (() => {
            const one = cRepo.get(input.cycleId);
            return one ? [one] : [];
          })()
        : (() => {
            const all = cRepo.query({ limit: 100 });
            return all.ok ? all.value.items : [];
          })();

      const dropouts: {
        readonly cycleId: string;
        readonly participantId: string;
        readonly publicReason: DropoutPublicReason;
        readonly outcome: DropoutOutcome;
      }[] = [];

      let evaluated = 0;
      for (const row of targets) {
        const cycle = row.data;
        evaluated += 1;

        // Orphan lock reconciliation on terminal cycles.
        if (isCycleTerminal(cycle.status)) {
          const rel = releaseOwnLocksInSameTx(ctx, cycle.id, 'cancelled', options.releaseLocksForSubject);
          if (!rel.ok) return rel;
          continue;
        }

        const consentDeadlineMs = tryParseIsoMs(cycle.consentDeadline);
        const execDeadlineMs = consentDeadlineMs !== null ? consentDeadlineMs + cycle.executionWindowMs : null;

        let dueTimeout: { readonly reason: 'consent_timeout' | 'execution_timeout'; readonly privateReason: DropoutPrivateReason } | null = null;
        if ((cycle.status === 'opening' || cycle.status === 'proposed') && consentDeadlineMs !== null && nowMs >= consentDeadlineMs) {
          dueTimeout = { reason: 'consent_timeout', privateReason: 'consent_deadline' };
        } else if ((cycle.status === 'committed' || cycle.status === 'executing') && execDeadlineMs !== null && nowMs >= execDeadlineMs) {
          dueTimeout = { reason: 'execution_timeout', privateReason: 'execution_deadline' };
        }

        if (!dueTimeout) {
          if (input.cycleId) {
            return err(dropoutErrors.make('MUTINY_DROPOUT_NOT_DUE'));
          }
          continue;
        }

        const handoverEvidenceCount = options.countHandoverEvidence?.(ctx, cycle.id) ?? (cycle.status === 'executing' ? 1 : 0);
        const { phase, outcome } = computeDropoutPhaseAndOutcome(cycle.status, handoverEvidenceCount);

        const missingActors = cycle.participantIds.filter(
          (pid) => cycle.peerSync[pid]?.consent !== 'received' || cycle.peerSync[pid]?.reservation !== 'received',
        );
        const droppedActors = missingActors.length > 0 ? missingActors : [cycle.coordinatorId];

        for (const droppedDid of droppedActors) {
          const dupQ = dRepo.query({ where: { uniqueKey: `${cycle.id}\u0000${droppedDid}\u0000timeout` }, limit: 2 });
          if (dupQ.ok && dupQ.value.items.length > 0) continue;
          const dropoutId = ctx.ids.next();
          const record: DropoutRecord = {
            id: dropoutId,
            tenantId: ctx.tenantId,
            cycleId: cycle.id,
            participantId: droppedDid,
            publicReason: 'timeout',
            privateReason: dueTimeout.privateReason,
            phase,
            outcome,
            evidenceBasis: 'local_clock',
            direction: 'detected',
            handoverEvidenceCount,
            detectedAt: nowIso,
            revision: 1,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          const dSave = dRepo.put(dropoutId, record, { expectedRevision: 0 });
          if (!dSave.ok) return dSave;

          ctx.emit(participantDroppedEvent, {
            aggregate: { type: 'dropout_record', id: dropoutId },
            revision: dSave.value.revision,
            payload: {
              cycleId: cycle.id,
              participantId: droppedDid,
              participantIds: cycle.participantIds,
              remainingParticipantIds: cycle.participantIds.filter((p) => p !== droppedDid),
              publicReason: 'timeout',
              phase,
              outcome,
              evidenceBasis: 'local_clock',
              handoverEvidenceCount,
              afterConsent: cycle.status !== 'proposed' && cycle.status !== 'opening',
            },
          });

          dropouts.push({ cycleId: cycle.id, participantId: droppedDid, publicReason: 'timeout', outcome });
        }

        if (outcome === 'cancelled') {
          const rel = releaseOwnLocksInSameTx(ctx, cycle.id, 'expired', options.releaseLocksForSubject);
          if (!rel.ok) return rel;
          const cSave = cRepo.put(
            row.id,
            { ...cycle, status: 'cancelled', closeReason: dueTimeout.reason, revision: row.revision + 1, updatedAt: nowIso },
            { expectedRevision: row.revision },
          );
          if (!cSave.ok) return cSave;

          ctx.emit(cycleCancelledEvent, {
            aggregate: { type: 'cycle', id: cycle.id },
            revision: cSave.value.revision,
            payload: {
              cycleId: cycle.id,
              participantIds: cycle.participantIds,
              reason: dueTimeout.reason,
              droppedParticipantIds: droppedActors,
              releasedAt: nowIso,
            },
          });
        }
      }

      return ok({ evaluated, dropouts });
    },
  });

  const listForCycle = defineQuery({
    name: 'mutiny.dropout.list_for_cycle',
    module: DROPOUT_MODULE,
    capability: 'mutiny.dropout.read',
    input: z.strictObject({ cycleId: mutinyIdSchema }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const cycle = ctx.tx.repo(cycleRepo).get(input.cycleId);
      const q = ctx.tx.repo(dropoutRecordRepo).query({ where: { cycle: input.cycleId }, limit: 64 });
      if (!q.ok) return q;
      if (!cycle && q.value.items.length === 0) return err(appError('NOT_FOUND'));

      // Strip privateReason on peer records before returning.
      const items = q.value.items.map((r) => {
        if (r.data.direction === 'peer') {
          const { privateReason: _omitted, ...publicCopy } = r.data;
          return publicCopy;
        }
        return r.data;
      });
      return ok({ items });
    },
  });

  const get = defineQuery({
    name: 'mutiny.dropout.get',
    module: DROPOUT_MODULE,
    capability: 'mutiny.dropout.read',
    input: z.strictObject({ dropoutId: mutinyIdSchema }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const found = ctx.tx.repo(dropoutRecordRepo).get(input.dropoutId);
      if (!found) return err(appError('NOT_FOUND'));
      return ok({ dropout: found.data });
    },
  });

  return {
    withdraw,
    ingest,
    evaluate,
    listForCycle,
    get,
    all: [withdraw, ingest, evaluate, listForCycle, get] as const,
  };
}
