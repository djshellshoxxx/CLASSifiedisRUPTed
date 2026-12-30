// F02.S03.M01 Cycle consent and commit verdict (ADR-0007, ADR-0016 local-first).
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
  type ReadScope,
  type Result,
} from '@classrup/kernel';
import { classification } from '@classrup/privacy';
import type { SubjectCanonicalizerPort } from '@classrup/federation';
import {
  CURRENCY_CODE_RE,
  DAY_MS,
  DEFAULT_CONSENT_WINDOW_MS,
  DEFAULT_EXECUTION_WINDOW_MS,
  HOUR_MS,
  MAX_OPEN_SUBJECTS,
  MAX_REVISIONS,
  MAX_TOTAL_WINDOW_MS,
  computeContentCid,
  formatIsoMs,
  id3CidSchema,
  mutinyCidSchema,
  mutinyDidSchema,
  mutinyIdSchema,
  mutinyTimestampSchema,
  paginateItems,
  requireUserActor,
  syncStateSchema,
  tryParseIsoMs,
  type MutinyBlockPort,
  type MutinySyncState,
} from '../../shared.ts';
import {
  computeRevisionContentHash,
  proposalRevisionRepo,
  readCanonicalRevisionBytes,
  type ProposalRevision,
  type RevisionSnapshot,
} from '../../trade_proposals/counteroffer/index.ts';
import { cycleEngineErrors, cycleSuggestionRepo, participantTrustEntrySchema } from '../../cycle_matching/n/index.ts';
import {
  defaultLengthProfileRegistry,
  feasibilityReportRepo,
  isFeasibilityReportStale,
  type LengthProfileRegistry,
} from '../../cycle_matching/feasibility/index.ts';
import { cycleLockRepo, type CycleLock } from '../lock/index.ts';

export const CYCLE_CONSENT_MODULE = 'F02.S03.M01' as const;
export const CYCLE_SCHEMA = 'classrup.mutiny.cycle/v1' as const;
export const CYCLE_CONSENT_SCHEMA = 'classrup.mutiny.cycle_consent/v1' as const;
export const CYCLE_CONSENT_STATEMENT_KEY = 'consent.mutiny.cycle.commit.v1' as const;
export const IMPORTED_PROPOSAL_CONSENT_KEY = 'consent.mutiny.proposal.accept.v1' as const;

export const cycleConsentErrors = defineErrors({
  MUTINY_CYCLE_SUGGESTION_UNUSABLE: { status: 409, retryable: false },
  MUTINY_CYCLE_INFEASIBLE: { status: 422, retryable: false },
  MUTINY_CYCLE_DEADLINE_INVALID: { status: 422, retryable: false },
  MUTINY_CYCLE_LIMIT: { status: 409, retryable: false },
  MUTINY_CYCLE_RESERVATION_FAILED: { status: 409, retryable: false },
  MUTINY_CONSENT_STALE_REVISION: { status: 409, retryable: false },
  MUTINY_CONSENT_STATEMENT_INVALID: { status: 422, retryable: false },
  MUTINY_CONSENT_LATE: { status: 410, retryable: false },
  MUTINY_CONSENT_EQUIVOCATION: { status: 409, retryable: false },
  MUTINY_PARTICIPANT_OVERLOADED: { status: 409, retryable: false },
  MUTINY_CYCLE_FROZEN: { status: 409, retryable: false },
});

export const cycleStatusSchema = z.enum([
  'opening',
  'proposed',
  'committed',
  'executing',
  'completed',
  'partially_executed',
  'declined',
  'cancelled',
  'frozen',
]);
export type CycleStatus = z.output<typeof cycleStatusSchema>;

export const cycleCloseReasonSchema = z.enum([
  'declined',
  'consent_timeout',
  'participant_dropped',
  'lock_lost',
  'fork_detected',
  'equivocation',
  'consent_conflicted',
  'conflicting_promise',
  'clock_disagreement',
  'execution_timeout',
  'import_verification_failed',
  'completed',
  'recovery',
]);

export const cycleLegSummarySchema = z.strictObject({
  legId: mutinyIdSchema,
  giverId: mutinyDidSchema,
  receiverId: mutinyDidSchema,
});

export const cycleSchema = z.strictObject({
  id: mutinyIdSchema,
  tenantId: mutinyIdSchema,
  origin: z.enum(['suggestion', 'trade_proposal', 'peer_revision']),
  sourceId: mutinyIdSchema.optional(),
  cycleKey: mutinyCidSchema.optional(),
  coordinatorId: mutinyDidSchema,
  length: z.int().min(2).max(8),
  participantIds: z.array(mutinyDidSchema).min(2).max(8),
  legs: z.array(cycleLegSummarySchema).min(2).max(8),
  settlementCurrency: z.string().regex(CURRENCY_CODE_RE),
  headRevisionId: mutinyIdSchema,
  headRevisionNo: z.int().min(1).max(MAX_REVISIONS),
  headRevisionHash: id3CidSchema,
  consentDeadline: mutinyTimestampSchema,
  executionWindowMs: z.int().min(DAY_MS).max(23 * DAY_MS),
  status: cycleStatusSchema,
  closeReason: cycleCloseReasonSchema.optional(),
  committedLocallyAt: mutinyTimestampSchema.optional(),
  lastFeasibilityReportId: mutinyIdSchema.optional(),
  peerSync: z.record(
    z.string().max(256),
    z.strictObject({
      consent: z.enum(['none', 'received', 'void', 'revoked']),
      reservation: z.enum(['none', 'received']),
      lastStatementCid: mutinyCidSchema.optional(),
    }),
  ),
  trust: z.array(participantTrustEntrySchema).max(8),
  equivocation: z
    .array(
      z.strictObject({
        revisionNo: z.int().min(1).max(MAX_REVISIONS),
        hashes: z.tuple([id3CidSchema, id3CidSchema]),
        consentIds: z.array(mutinyIdSchema).max(8),
        signerDid: mutinyDidSchema,
      }),
    )
    .max(8)
    .optional(),
  syncStates: z.record(z.string().max(256), syncStateSchema),
  revision: z.int().min(1),
  createdAt: mutinyTimestampSchema,
  updatedAt: mutinyTimestampSchema,
});
export type Cycle = z.output<typeof cycleSchema>;

export const cycleConsentSchema = z.strictObject({
  id: mutinyIdSchema,
  tenantId: mutinyIdSchema,
  cycleId: mutinyIdSchema,
  participantId: mutinyDidSchema,
  subjectType: z.enum(['mutiny_cycle', 'mutiny_proposal']),
  statementKey: z.string().min(1).max(128),
  kind: z.enum(['consent', 'decline']),
  revisionNo: z.int().min(1).max(MAX_REVISIONS),
  revisionHash: id3CidSchema,
  statementLocale: z.string().min(2).max(32),
  consentId: mutinyIdSchema,
  aliasIds: z.array(mutinyCidSchema).max(8),
  statement: z.record(z.string().max(64), z.unknown()),
  direction: z.enum(['own', 'peer']),
  signedAtClaim: mutinyTimestampSchema,
  receivedAtLocal: mutinyTimestampSchema,
  relayReceiptAt: mutinyTimestampSchema.optional(),
  status: z.enum(['valid', 'void', 'late', 'invalid', 'conflicted']),
  voidReason: z
    .enum([
      'revision_changed',
      'declined',
      'cycle_closed',
      'key_revoked',
      'deadline_missed',
      'consent_revoked',
      'conflicted',
      'equivocation',
    ])
    .optional(),
  revision: z.int().min(1),
  createdAt: mutinyTimestampSchema,
  updatedAt: mutinyTimestampSchema,
});
export type CycleConsent = z.output<typeof cycleConsentSchema>;

export const cycleRepo = defineRepo({
  type: 'mutiny.cycle',
  schema: cycleSchema,
  indexes: {
    status: (d) => d.status,
    coordinator: (d) => d.coordinatorId,
  },
});

export const cycleConsentRepo = defineRepo({
  type: 'mutiny.cycle_consent',
  schema: cycleConsentSchema,
  indexes: {
    cycle: (d) => d.cycleId,
    cycleParticipantHash: (d) => `${d.cycleId}\u0000${d.participantId}\u0000${d.revisionHash}`,
  },
});

export const CYCLE_CLASSIFICATION_MAP: classification.ClassificationMap = Object.freeze({
  schema: CYCLE_SCHEMA,
  fields: Object.fromEntries(
    classification.fieldPathsOfZod(cycleSchema).map((path) => [path, { class: 'P2' as const }]),
  ),
});
try {
  classification.registerClassification(CYCLE_CLASSIFICATION_MAP);
} catch {
  // Idempotent across repeated module loads.
}

export const cycleProposedEvent = defineEvent(
  'mutiny.cycle.proposed',
  1,
  'P2',
  z.strictObject({
    cycleId: mutinyIdSchema,
    origin: z.enum(['suggestion', 'trade_proposal', 'peer_revision']),
    suggestionId: mutinyIdSchema.optional(),
    coordinatorId: mutinyDidSchema,
    participantIds: z.array(mutinyDidSchema).min(2).max(8),
    parties: z.array(z.strictObject({ did: mutinyDidSchema, role: z.enum(['coordinator', 'participant']) })).min(2).max(8),
    length: z.int().min(2).max(8),
    revisionNo: z.int().min(1).max(MAX_REVISIONS),
    revisionHash: id3CidSchema,
    consentDeadline: mutinyTimestampSchema,
  }),
);

export const cycleConsentRecordedEvent = defineEvent(
  'mutiny.cycle.consent_recorded',
  1,
  'P2',
  z.strictObject({
    cycleId: mutinyIdSchema,
    participantId: mutinyDidSchema,
    participantIds: z.array(mutinyDidSchema).min(2).max(8),
    consentId: mutinyIdSchema,
    kind: z.enum(['consent', 'decline']),
    revisionNo: z.int().min(1).max(MAX_REVISIONS),
    revisionHash: id3CidSchema,
    direction: z.enum(['own', 'peer']),
    status: z.enum(['valid', 'void', 'late', 'invalid', 'conflicted']),
    voidReason: z.string().max(64).optional(),
  }),
);

export const cycleCommittedEvent = defineEvent(
  'mutiny.cycle.committed',
  1,
  'P2',
  z.strictObject({
    cycleId: mutinyIdSchema,
    revisionNo: z.int().min(1).max(MAX_REVISIONS),
    revisionHash: id3CidSchema,
    participantIds: z.array(mutinyDidSchema).min(2).max(8),
    parties: z.array(z.strictObject({ did: mutinyDidSchema, role: z.enum(['coordinator', 'participant']) })).min(2).max(8),
    legs: z.array(cycleLegSummarySchema).min(2).max(8),
    executionDeadline: mutinyTimestampSchema,
    sourceType: z.enum(['suggestion', 'trade_proposal', 'peer_revision']),
    sourceId: mutinyIdSchema.optional(),
  }),
);

export const cycleDeclinedEvent = defineEvent(
  'mutiny.cycle.declined',
  1,
  'P2',
  z.strictObject({
    cycleId: mutinyIdSchema,
    participantId: mutinyDidSchema,
    participantIds: z.array(mutinyDidSchema).min(2).max(8),
    afterOwnConsent: z.boolean(),
    consentId: mutinyIdSchema,
    cycleKey: mutinyCidSchema.optional(),
  }),
);

export function isCycleTerminal(status: CycleStatus): boolean {
  return (
    status === 'completed' ||
    status === 'partially_executed' ||
    status === 'declined' ||
    status === 'cancelled' ||
    status === 'frozen'
  );
}

/** Inverted registration for F08.S02.M02 SubjectCanonicalizerPort (`subjectType: 'mutiny_cycle'`). */
export function createCycleCanonicalizerPort(tx: ReadScope): SubjectCanonicalizerPort {
  return {
    canonicalBytes(subjectRef: string, revisionNo: number): Uint8Array {
      const cycle = tx.repo(cycleRepo).get(subjectRef)?.data;
      if (!cycle) throw new Error('NOT_FOUND');
      const revType = cycle.origin === 'trade_proposal' ? 'trade_proposal' : 'cycle';
      const bytes = readCanonicalRevisionBytes(tx, revType, subjectRef, revisionNo);
      if (!bytes) throw new Error('NOT_FOUND');
      return bytes;
    },
    currentRevision(subjectRef: string): { revisionNo: number; revisionHash: string } {
      const cycle = tx.repo(cycleRepo).get(subjectRef)?.data;
      if (!cycle) throw new Error('NOT_FOUND');
      return { revisionNo: cycle.headRevisionNo, revisionHash: cycle.headRevisionHash };
    },
    partyRole(subjectRef: string, did: string): string | 'none' {
      const cycle = tx.repo(cycleRepo).get(subjectRef)?.data;
      if (!cycle) return 'none';
      return cycle.participantIds.includes(did) ? 'participant' : 'none';
    },
    isCommitted(subjectRef: string): boolean {
      const cycle = tx.repo(cycleRepo).get(subjectRef)?.data;
      return Boolean(cycle?.committedLocallyAt);
    },
  };
}

export interface CycleVerdictMissingItem {
  readonly code: string;
  readonly actorId?: string;
}

export interface CycleVerdictEvaluation {
  readonly committable: boolean;
  readonly equivocationDetected: boolean;
  readonly declined: boolean;
  readonly conflicted: boolean;
  readonly clockExpired: boolean;
  readonly missing: readonly CycleVerdictMissingItem[];
}

/** Pure local commit verdict evaluation (never depends on any remote "committed" message). */
export function evaluateCycleCommitState(input: {
  readonly cycle: Cycle;
  readonly consents: readonly CycleConsent[];
  readonly locks: readonly CycleLock[];
  readonly nowMs: number;
  readonly feasibilityStaleOrInfeasible?: boolean;
  readonly consentVerifyResults?: ReadonlyMap<string, 'valid' | 'stale' | 'revoked' | 'conflicted' | 'missing'>;
}): CycleVerdictEvaluation {
  const { cycle, consents, locks, nowMs } = input;
  const missing: CycleVerdictMissingItem[] = [];
  let equivocationDetected = false;
  let declined = false;
  let conflicted = false;
  let clockExpired = false;

  if (cycle.status !== 'proposed') {
    missing.push({ code: 'NOT_PROPOSED' });
    return { committable: false, equivocationDetected, declined, conflicted, clockExpired, missing };
  }

  const deadlineMs = tryParseIsoMs(cycle.consentDeadline);
  if (deadlineMs === null || nowMs >= deadlineMs) {
    clockExpired = true;
    missing.push({ code: 'MUTINY_CONSENT_LATE' });
  }

  // Check for equivocation (V14): same headRevisionNo, different revisionHash.
  for (const c of consents) {
    if (c.kind === 'decline' && c.status === 'valid' && c.revisionNo === cycle.headRevisionNo) {
      declined = true;
    }
    if (c.revisionNo === cycle.headRevisionNo && c.revisionHash !== cycle.headRevisionHash && c.status !== 'invalid') {
      equivocationDetected = true;
    }
    if (c.status === 'conflicted') {
      conflicted = true;
    }
  }

  for (const pid of cycle.participantIds) {
    const validConsent = consents.find(
      (c) =>
        c.participantId === pid &&
        c.kind === 'consent' &&
        c.status === 'valid' &&
        c.revisionNo === cycle.headRevisionNo &&
        c.revisionHash === cycle.headRevisionHash &&
        (c.statementKey === CYCLE_CONSENT_STATEMENT_KEY ||
          (cycle.origin === 'trade_proposal' && c.statementKey === IMPORTED_PROPOSAL_CONSENT_KEY)),
    );
    if (!validConsent) {
      missing.push({ code: 'MISSING_CONSENT', actorId: pid });
      continue;
    }
    // V08: receivedAtLocal, signedAtClaim, relayReceiptAt must all be <= consentDeadline.
    if (deadlineMs !== null) {
      const recMs = tryParseIsoMs(validConsent.receivedAtLocal);
      const claimMs = tryParseIsoMs(validConsent.signedAtClaim);
      const relayMs = validConsent.relayReceiptAt ? tryParseIsoMs(validConsent.relayReceiptAt) : null;
      if (
        (recMs !== null && recMs > deadlineMs) ||
        (claimMs !== null && claimMs > deadlineMs) ||
        (relayMs !== null && relayMs > deadlineMs)
      ) {
        clockExpired = true;
        missing.push({ code: 'MUTINY_CONSENT_LATE', actorId: pid });
        continue;
      }
    }
    const ver = input.consentVerifyResults?.get(validConsent.consentId);
    if (ver === 'conflicted') {
      conflicted = true;
      missing.push({ code: 'MUTINY_CONSENT_STALE_REVISION', actorId: pid });
    } else if (ver !== undefined && ver !== 'valid') {
      missing.push({ code: 'MUTINY_CONSENT_STALE_REVISION', actorId: pid });
    }
  }

  // Every giver in legs must hold an active unexpired lock on headRevisionHash.
  const givers = [...new Set(cycle.legs.map((l) => l.giverId))];
  for (const giverId of givers) {
    const activeLock = locks.find((l) => {
      if (l.giverId !== giverId || l.status !== 'active' || l.revisionHash !== cycle.headRevisionHash) return false;
      const exp = tryParseIsoMs(l.expiresAt);
      return exp !== null && exp > nowMs;
    });
    if (!activeLock) {
      missing.push({ code: 'MISSING_RESERVATION', actorId: giverId });
    }
  }

  if (input.feasibilityStaleOrInfeasible) {
    missing.push({ code: 'MUTINY_CYCLE_INFEASIBLE' });
  }
  if (equivocationDetected) missing.push({ code: 'MUTINY_CONSENT_EQUIVOCATION' });
  if (conflicted) missing.push({ code: 'MUTINY_CYCLE_FROZEN' });

  const committable = !clockExpired && !declined && !equivocationDetected && !conflicted && missing.length === 0;
  return { committable, equivocationDetected, declined, conflicted, clockExpired, missing };
}

export interface CycleConsentF08Port {
  sign(input: {
    readonly subjectType: 'mutiny_cycle';
    readonly subjectRef: string;
    readonly subjectRevision: number;
    readonly subjectRevisionHash: string;
    readonly statementKey: typeof CYCLE_CONSENT_STATEMENT_KEY;
    readonly statementLocale: string;
    readonly kind: 'consent' | 'decline';
  }): Promise<Result<{ readonly consentId: string; readonly statement: Readonly<Record<string, unknown>>; readonly syncState: MutinySyncState }, AppError>>
    | Result<{ readonly consentId: string; readonly statement: Readonly<Record<string, unknown>>; readonly syncState: MutinySyncState }, AppError>;
  verify(input: {
    readonly consentId: string;
    readonly subjectRef: string;
    readonly subjectRevision: number;
    readonly subjectRevisionHash: string;
  }): Promise<'valid' | 'stale' | 'revoked' | 'conflicted' | 'missing'>
    | 'valid'
    | 'stale'
    | 'revoked'
    | 'conflicted'
    | 'missing';
}

export interface CycleConsentLockPort {
  reserveOwn(
    ctx: CommandContext,
    input: {
      readonly cycleId: string;
      readonly revisionHash: string;
      readonly consentDeadline: string;
      readonly executionWindowMs: number;
    },
  ): Promise<Result<{ readonly lockId: string; readonly reservationCid: string; readonly expiresAt: string; readonly syncState: MutinySyncState }, AppError>>
    | Result<{ readonly lockId: string; readonly reservationCid: string; readonly expiresAt: string; readonly syncState: MutinySyncState }, AppError>;
  releaseForSubject(ctx: CommandContext, cycleId: string, reason: string): Result<void, AppError>;
}

export interface CycleConsentOptions {
  readonly registry?: LengthProfileRegistry;
  readonly blockPort?: MutinyBlockPort;
  readonly consentPort?: CycleConsentF08Port;
  readonly lockPort?: CycleConsentLockPort;
  readonly onReportFork?: (input: {
    readonly cycleId: string;
    readonly revisionNo: number;
    readonly conflictingHash: string;
    readonly consentId: string;
    readonly signerDid: string;
  }) => Promise<void> | void;
  readonly defaultStatementLocale?: string;
}

export function cycleConsentDefinitions(options: CycleConsentOptions = {}) {
  const registry = options.registry ?? defaultLengthProfileRegistry;
  const defaultLocale = options.defaultStatementLocale ?? 'en';

  function countOtherOpenCycles(tx: ReadScope, excludeCycleId?: string): number {
    const res = tx.repo(cycleRepo).query({ limit: 100 });
    if (!res.ok) return 0;
    return res.value.items.filter(
      (r) =>
        r.id !== excludeCycleId &&
        (r.data.status === 'opening' || r.data.status === 'proposed' || r.data.status === 'committed' || r.data.status === 'executing'),
    ).length;
  }

  async function runEvaluate(ctx: CommandContext, cycleId: string): Promise<
    Result<
      {
        readonly cycleId: string;
        readonly status: CycleStatus;
        readonly localVerdict: 'awaiting_others' | 'committed' | 'frozen' | 'declined';
        readonly missing: readonly CycleVerdictMissingItem[];
      },
      AppError
    >
  > {
    const nowMs = ctx.clock.now();
    const nowIso = formatIsoMs(nowMs);
    const repo = ctx.tx.repo(cycleRepo);
    const found = repo.get(cycleId);
    if (!found) return err(appError('NOT_FOUND'));
    const cycle = found.data;

    const consQ = ctx.tx.repo(cycleConsentRepo).query({ where: { cycle: cycleId }, limit: 64 });
    if (!consQ.ok) return consQ;
    const consents = consQ.value.items.map((r) => r.data);

    const lockQ = ctx.tx.repo(cycleLockRepo).query({ where: { subject: cycleId }, limit: 32 });
    if (!lockQ.ok) return lockQ;
    const locks = lockQ.value.items.map((r) => r.data);

    // Check feasibility if reports exist.
    const feasQ = ctx.tx.repo(feasibilityReportRepo).query({
      where: { subjectHash: `cycle\u0000${cycleId}\u0000${cycle.headRevisionHash}` },
      limit: 10,
    });
    let feasibilityStaleOrInfeasible = false;
    let lastFeasibilityReportId = cycle.lastFeasibilityReportId;
    if (feasQ.ok && feasQ.value.items.length > 0) {
      const latest = feasQ.value.items
        .map((r) => r.data)
        .sort((a, b) => (a.evaluatedAt < b.evaluatedAt ? 1 : -1))[0]!;
      lastFeasibilityReportId = latest.id;
      if (isFeasibilityReportStale(latest, nowMs) || latest.overall === 'infeasible') {
        feasibilityStaleOrInfeasible = true;
      }
    }

    const verifyMap = new Map<string, 'valid' | 'stale' | 'revoked' | 'conflicted' | 'missing'>();
    if (options.consentPort) {
      for (const c of consents) {
        if (c.kind === 'consent' && c.status === 'valid' && c.revisionHash === cycle.headRevisionHash) {
          const v = await options.consentPort.verify({
            consentId: c.consentId,
            subjectRef: cycleId,
            subjectRevision: cycle.headRevisionNo,
            subjectRevisionHash: cycle.headRevisionHash,
          });
          verifyMap.set(c.consentId, v);
        }
      }
    }

    const verdict = evaluateCycleCommitState({
      cycle,
      consents,
      locks,
      nowMs,
      feasibilityStaleOrInfeasible,
      consentVerifyResults: verifyMap,
    });

    if (verdict.equivocationDetected || verdict.conflicted) {
      const badConsent = consents.find(
        (c) => c.revisionNo === cycle.headRevisionNo && c.revisionHash !== cycle.headRevisionHash,
      );
      if (badConsent && options.onReportFork) {
        await options.onReportFork({
          cycleId,
          revisionNo: cycle.headRevisionNo,
          conflictingHash: badConsent.revisionHash,
          consentId: badConsent.consentId,
          signerDid: badConsent.participantId,
        });
      }
      options.lockPort?.releaseForSubject(ctx, cycleId, 'fork_frozen');
      const frozen: Cycle = {
        ...cycle,
        status: 'frozen',
        closeReason: verdict.equivocationDetected ? 'equivocation' : 'consent_conflicted',
        ...(badConsent
          ? {
              equivocation: [
                ...(cycle.equivocation ?? []),
                {
                  revisionNo: cycle.headRevisionNo,
                  hashes: [cycle.headRevisionHash, badConsent.revisionHash],
                  consentIds: [badConsent.consentId],
                  signerDid: badConsent.participantId,
                },
              ],
            }
          : {}),
        revision: found.revision + 1,
        updatedAt: nowIso,
      };
      const saved = repo.put(found.id, frozen, { expectedRevision: found.revision });
      if (!saved.ok) return saved;
      return ok({ cycleId, status: 'frozen' as const, localVerdict: 'frozen' as const, missing: verdict.missing });
    }

    if (verdict.declined) {
      options.lockPort?.releaseForSubject(ctx, cycleId, 'declined');
      const decl: Cycle = {
        ...cycle,
        status: 'declined',
        closeReason: 'declined',
        revision: found.revision + 1,
        updatedAt: nowIso,
      };
      const saved = repo.put(found.id, decl, { expectedRevision: found.revision });
      if (!saved.ok) return saved;
      return ok({ cycleId, status: 'declined' as const, localVerdict: 'declined' as const, missing: verdict.missing });
    }

    if (verdict.committable) {
      const deadlineMs = tryParseIsoMs(cycle.consentDeadline) ?? nowMs;
      const executionDeadline = formatIsoMs(deadlineMs + cycle.executionWindowMs);
      const committed: Cycle = {
        ...cycle,
        status: 'committed',
        committedLocallyAt: nowIso,
        ...(lastFeasibilityReportId !== undefined ? { lastFeasibilityReportId } : {}),
        revision: found.revision + 1,
        updatedAt: nowIso,
      };
      const saved = repo.put(found.id, committed, { expectedRevision: found.revision });
      if (!saved.ok) return saved;

      ctx.emit(cycleCommittedEvent, {
        aggregate: { type: 'cycle', id: found.id },
        revision: saved.value.revision,
        payload: {
          cycleId: found.id,
          revisionNo: cycle.headRevisionNo,
          revisionHash: cycle.headRevisionHash,
          participantIds: cycle.participantIds,
          parties: cycle.participantIds.map((did) => ({
            did,
            role: did === cycle.coordinatorId ? ('coordinator' as const) : ('participant' as const),
          })),
          legs: cycle.legs,
          executionDeadline,
          sourceType: cycle.origin,
          ...(cycle.sourceId !== undefined ? { sourceId: cycle.sourceId } : {}),
        },
      });
      return ok({ cycleId, status: 'committed' as const, localVerdict: 'committed' as const, missing: [] });
    }

    return ok({
      cycleId,
      status: cycle.status,
      localVerdict:
        cycle.status === 'committed'
          ? ('committed' as const)
          : cycle.status === 'frozen'
            ? ('frozen' as const)
            : cycle.status === 'declined'
              ? ('declined' as const)
              : ('awaiting_others' as const),
      missing: verdict.missing,
    });
  }

  const propose = defineCommand({
    name: 'mutiny.cycle.propose',
    module: CYCLE_CONSENT_MODULE,
    capability: 'mutiny.cycle.propose',
    idempotent: true,
    deliveryEligible: true,
    successStatus: 201,
    input: z.strictObject({
      suggestionId: mutinyIdSchema,
      consentDeadlineMs: z.int().optional(),
      executionWindowMs: z.int().optional(),
      settlementCurrency: z.string().regex(CURRENCY_CODE_RE).optional(),
      confirmKeyLinked: z.boolean().optional(),
      statementLocale: z.string().min(2).max(32).optional(),
    }),
    async handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const coordinatorId = actor.value;
      const nowMs = ctx.clock.now();
      const nowIso = formatIsoMs(nowMs);

      // V01: suggestion must exist, status suggested, verifiedLocally, unexpired, coordinator in ring, keyLinked confirmed.
      const suggRepo = ctx.tx.repo(cycleSuggestionRepo);
      const suggFound = suggRepo.get(input.suggestionId);
      if (!suggFound) return err(cycleConsentErrors.make('MUTINY_CYCLE_SUGGESTION_UNUSABLE'));
      const sugg = suggFound.data;
      const suggExp = tryParseIsoMs(sugg.expiresAt);
      if (
        sugg.status !== 'suggested' ||
        !sugg.verifiedLocally ||
        suggExp === null ||
        suggExp <= nowMs ||
        !sugg.legs.some((l) => l.giverId === coordinatorId)
      ) {
        return err(cycleConsentErrors.make('MUTINY_CYCLE_SUGGESTION_UNUSABLE'));
      }
      if (sugg.keyLinked && input.confirmKeyLinked !== true) {
        return err(cycleEngineErrors.make('MUTINY_RING_KEY_LINKED'));
      }

      const participantIds = sugg.legs.map((l) => l.giverId);
      // V03: uniqueness & principal's own block list.
      if (
        participantIds.length < 2 ||
        participantIds.length > 8 ||
        new Set(participantIds).size !== participantIds.length
      ) {
        return err(cycleConsentErrors.make('MUTINY_CYCLE_INFEASIBLE'));
      }
      if (options.blockPort && participantIds.some((p) => p !== coordinatorId && options.blockPort!.isBlocked(coordinatorId, p))) {
        return err(appError('BLOCKED_PARTY'));
      }

      // V04: deadline bounds (1 h .. 7 d, executionWindow 1 d .. 23 d, sum <= 30 d).
      const consentDeadlineMs = input.consentDeadlineMs ?? DEFAULT_CONSENT_WINDOW_MS;
      const executionWindowMs = input.executionWindowMs ?? DEFAULT_EXECUTION_WINDOW_MS;
      if (
        consentDeadlineMs < HOUR_MS ||
        consentDeadlineMs > 7 * DAY_MS ||
        executionWindowMs < DAY_MS ||
        executionWindowMs > 23 * DAY_MS ||
        consentDeadlineMs + executionWindowMs > MAX_TOTAL_WINDOW_MS
      ) {
        return err(cycleConsentErrors.make('MUTINY_CYCLE_DEADLINE_INVALID'));
      }

      // V05 & V15: local open cycle cap and length-profile overload guard.
      const otherOpen = countOtherOpenCycles(ctx.tx);
      if (otherOpen >= MAX_OPEN_SUBJECTS) {
        return err(cycleConsentErrors.make('MUTINY_CYCLE_LIMIT'));
      }
      const profile = registry.get(participantIds.length).profile;
      if (profile.maxOtherOpenCycles !== undefined && otherOpen > profile.maxOtherOpenCycles) {
        return err(cycleConsentErrors.make('MUTINY_PARTICIPANT_OVERLOADED'));
      }

      const cycleId = ctx.ids.next();
      const consentDeadline = formatIsoMs(nowMs + consentDeadlineMs);
      const settlementCurrency = input.settlementCurrency ?? sugg.settlementCurrency;

      const snapshotLegs = sugg.legs.map((l) => ({
        legId: ctx.ids.next(),
        position: l.position,
        giverId: l.giverId,
        receiverId: l.receiverId,
        items: [
          {
            listingId: l.listingId,
            listingCid: l.listingCid,
            ...(l.variantId !== undefined ? { variantId: l.variantId } : {}),
            quantity: 1,
            declaredValue: l.indicativeValue,
          },
        ],
      }));

      const snapshot: RevisionSnapshot = {
        parties: participantIds.map((did, position) => ({
          did,
          role: did === coordinatorId ? ('coordinator' as const) : ('participant' as const),
          position,
          mailboxHints: [{ relayId: 'local', mailboxId: did }],
        })),
        legs: snapshotLegs,
        compensation: [],
        acceptedImbalances: [],
        settlementCurrency,
        normalization: null,
        consentDeadline,
        executionWindowMs,
      };

      const revisionHash = computeRevisionContentHash({
        subjectType: 'cycle',
        subjectId: cycleId,
        revisionNo: 1,
        authorId: coordinatorId,
        snapshot,
      });

      // V09: reserve coordinator's own item before signing consent.
      let syncState: MutinySyncState = 'local_committed';
      if (options.lockPort) {
        const res = await options.lockPort.reserveOwn(ctx, {
          cycleId,
          revisionHash,
          consentDeadline,
          executionWindowMs,
        });
        if (!res.ok) return err(cycleConsentErrors.make('MUTINY_CYCLE_RESERVATION_FAILED'));
        syncState = res.value.syncState;
      }

      const statementLocale = input.statementLocale ?? defaultLocale;
      let consentId: string = ctx.ids.next();
      let statementObj: Record<string, unknown> = {
        subjectType: 'mutiny_cycle',
        subjectRef: cycleId,
        subjectRevision: 1,
        subjectRevisionHash: revisionHash,
        statementKey: CYCLE_CONSENT_STATEMENT_KEY,
        statementLocale,
        kind: 'consent',
      };

      if (options.consentPort) {
        const signed = await options.consentPort.sign({
          subjectType: 'mutiny_cycle',
          subjectRef: cycleId,
          subjectRevision: 1,
          subjectRevisionHash: revisionHash,
          statementKey: CYCLE_CONSENT_STATEMENT_KEY,
          statementLocale,
          kind: 'consent',
        });
        if (!signed.ok) return signed;
        consentId = signed.value.consentId;
        statementObj = { ...signed.value.statement };
        syncState = signed.value.syncState;
      }

      // Persist revision 1.
      const revisionId = ctx.ids.next();
      const revRec: ProposalRevision = {
        id: revisionId,
        tenantId: ctx.tenantId,
        subjectType: 'cycle',
        subjectId: cycleId,
        revisionNo: 1,
        authorId: coordinatorId,
        reason: 'initial',
        snapshot,
        contentHash: revisionHash,
        legIds: snapshotLegs.map((l) => l.legId),
        compensationLegIds: [],
        consentDeadline,
        executionWindowMs,
        createdAtClaim: nowIso,
        sig: `local:${revisionHash}`,
        origin: 'local',
        syncState,
        forked: false,
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const revSave = ctx.tx.repo(proposalRevisionRepo).put(revisionId, revRec, { expectedRevision: 0 });
      if (!revSave.ok) return revSave;

      // Record coordinator's consent.
      const consentRecId = ctx.ids.next();
      const consentRecord: CycleConsent = {
        id: consentRecId,
        tenantId: ctx.tenantId,
        cycleId,
        participantId: coordinatorId,
        subjectType: 'mutiny_cycle',
        statementKey: CYCLE_CONSENT_STATEMENT_KEY,
        kind: 'consent',
        revisionNo: 1,
        revisionHash,
        statementLocale,
        consentId,
        aliasIds: [],
        statement: statementObj,
        direction: 'own',
        signedAtClaim: nowIso,
        receivedAtLocal: nowIso,
        status: 'valid',
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const cSave = ctx.tx.repo(cycleConsentRepo).put(consentRecId, consentRecord, { expectedRevision: 0 });
      if (!cSave.ok) return cSave;

      const peerSync: Cycle['peerSync'] = Object.fromEntries(
        participantIds.map((pid) => [
          pid,
          {
            consent: pid === coordinatorId ? ('received' as const) : ('none' as const),
            reservation: pid === coordinatorId ? ('received' as const) : ('none' as const),
          },
        ]),
      );

      const cycle: Cycle = {
        id: cycleId,
        tenantId: ctx.tenantId,
        origin: 'suggestion',
        sourceId: sugg.id,
        cycleKey: sugg.cycleKey,
        coordinatorId,
        length: participantIds.length,
        participantIds,
        legs: snapshotLegs.map((l) => ({ legId: l.legId, giverId: l.giverId, receiverId: l.receiverId })),
        settlementCurrency,
        headRevisionId: revisionId,
        headRevisionNo: 1,
        headRevisionHash: revisionHash,
        consentDeadline,
        executionWindowMs,
        status: 'proposed',
        peerSync,
        trust: sugg.trust,
        syncStates: { [revisionHash]: syncState },
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const cycleSave = ctx.tx.repo(cycleRepo).put(cycleId, cycle, { expectedRevision: 0 });
      if (!cycleSave.ok) return cycleSave;

      // Mark suggestion proposed.
      const suggUp = suggRepo.put(
        suggFound.id,
        { ...sugg, status: 'proposed', proposedCycleId: cycleId, revision: suggFound.revision + 1, updatedAt: nowIso },
        { expectedRevision: suggFound.revision },
      );
      if (!suggUp.ok) return suggUp;

      ctx.emit(cycleProposedEvent, {
        aggregate: { type: 'cycle', id: cycleId },
        revision: cycleSave.value.revision,
        payload: {
          cycleId,
          origin: 'suggestion',
          suggestionId: sugg.id,
          coordinatorId,
          participantIds,
          parties: participantIds.map((did) => ({
            did,
            role: did === coordinatorId ? ('coordinator' as const) : ('participant' as const),
          })),
          length: participantIds.length,
          revisionNo: 1,
          revisionHash,
          consentDeadline,
        },
      });

      return ok({
        cycleId,
        revisionNo: 1 as const,
        revisionHash,
        participantIds,
        consentDeadline,
        syncState,
      });
    },
  });

  const consent = defineCommand({
    name: 'mutiny.cycle.consent',
    module: CYCLE_CONSENT_MODULE,
    capability: 'mutiny.cycle.consent',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      cycleId: mutinyIdSchema,
      revisionNo: z.int().min(1).max(MAX_REVISIONS),
      revisionHash: id3CidSchema,
      expectedRevision: z.int().min(1),
      statementLocale: z.string().min(2).max(32).optional(),
    }),
    async handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const principal = actor.value;
      const nowMs = ctx.clock.now();
      const nowIso = formatIsoMs(nowMs);

      const repo = ctx.tx.repo(cycleRepo);
      const found = repo.get(input.cycleId);
      if (!found) return err(appError('NOT_FOUND'));
      if (found.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: found.revision } }));
      }
      const cycle = found.data;

      if (!cycle.participantIds.includes(principal)) {
        return err(appError('FORBIDDEN'));
      }
      if (isCycleTerminal(cycle.status)) {
        return err(cycleConsentErrors.make('MUTINY_CYCLE_FROZEN'));
      }
      if (cycle.status !== 'proposed') {
        return err(appError('CONFLICT_STATE', { params: { status: cycle.status } }));
      }

      // V08: local deadline check.
      const deadlineMs = tryParseIsoMs(cycle.consentDeadline);
      if (deadlineMs === null || nowMs >= deadlineMs) {
        return err(cycleConsentErrors.make('MUTINY_CONSENT_LATE'));
      }

      // V06: exact revisionNo and revisionHash match.
      if (input.revisionNo !== cycle.headRevisionNo || input.revisionHash !== cycle.headRevisionHash) {
        return err(cycleConsentErrors.make('MUTINY_CONSENT_STALE_REVISION'));
      }

      // V15: consent-time local overload guard (e.g., maxOtherOpenCycles = 2 for length 4).
      const profile = registry.get(cycle.length).profile;
      const otherOpen = countOtherOpenCycles(ctx.tx, cycle.id);
      if (profile.maxOtherOpenCycles !== undefined && otherOpen > profile.maxOtherOpenCycles) {
        return err(cycleConsentErrors.make('MUTINY_PARTICIPANT_OVERLOADED'));
      }

      // V09: reserve own item if principal is a giver before signing consent.
      let syncState: MutinySyncState = 'local_committed';
      if (cycle.legs.some((l) => l.giverId === principal) && options.lockPort) {
        const res = await options.lockPort.reserveOwn(ctx, {
          cycleId: cycle.id,
          revisionHash: cycle.headRevisionHash,
          consentDeadline: cycle.consentDeadline,
          executionWindowMs: cycle.executionWindowMs,
        });
        if (!res.ok) return err(cycleConsentErrors.make('MUTINY_CYCLE_RESERVATION_FAILED'));
        syncState = res.value.syncState;
      }

      const statementLocale = input.statementLocale ?? defaultLocale;
      let consentId: string = ctx.ids.next();
      let statementObj: Record<string, unknown> = {
        subjectType: 'mutiny_cycle',
        subjectRef: cycle.id,
        subjectRevision: cycle.headRevisionNo,
        subjectRevisionHash: cycle.headRevisionHash,
        statementKey: CYCLE_CONSENT_STATEMENT_KEY,
        statementLocale,
        kind: 'consent',
      };

      if (options.consentPort) {
        const signed = await options.consentPort.sign({
          subjectType: 'mutiny_cycle',
          subjectRef: cycle.id,
          subjectRevision: cycle.headRevisionNo,
          subjectRevisionHash: cycle.headRevisionHash,
          statementKey: CYCLE_CONSENT_STATEMENT_KEY,
          statementLocale,
          kind: 'consent',
        });
        if (!signed.ok) return signed;
        consentId = signed.value.consentId;
        statementObj = { ...signed.value.statement };
        syncState = signed.value.syncState;
      }

      const consRepo = ctx.tx.repo(cycleConsentRepo);
      const recId = ctx.ids.next();
      const consentRecord: CycleConsent = {
        id: recId,
        tenantId: ctx.tenantId,
        cycleId: cycle.id,
        participantId: principal,
        subjectType: 'mutiny_cycle',
        statementKey: CYCLE_CONSENT_STATEMENT_KEY,
        kind: 'consent',
        revisionNo: cycle.headRevisionNo,
        revisionHash: cycle.headRevisionHash,
        statementLocale,
        consentId,
        aliasIds: [],
        statement: statementObj,
        direction: 'own',
        signedAtClaim: nowIso,
        receivedAtLocal: nowIso,
        status: 'valid',
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const cSave = consRepo.put(recId, consentRecord, { expectedRevision: 0 });
      if (!cSave.ok) return cSave;

      const updatedPeerSync = {
        ...cycle.peerSync,
        [principal]: {
          consent: 'received' as const,
          reservation: 'received' as const,
          lastStatementCid: computeContentCid(statementObj),
        },
      };
      const upCycle: Cycle = {
        ...cycle,
        peerSync: updatedPeerSync,
        syncStates: { ...cycle.syncStates, [consentId]: syncState },
        revision: found.revision + 1,
        updatedAt: nowIso,
      };
      const saved = repo.put(found.id, upCycle, { expectedRevision: found.revision });
      if (!saved.ok) return saved;

      ctx.emit(cycleConsentRecordedEvent, {
        aggregate: { type: 'cycle_consent', id: recId },
        revision: cSave.value.revision,
        payload: {
          cycleId: cycle.id,
          participantId: principal,
          participantIds: cycle.participantIds,
          consentId,
          kind: 'consent',
          revisionNo: cycle.headRevisionNo,
          revisionHash: cycle.headRevisionHash,
          direction: 'own',
          status: 'valid',
        },
      });

      const evalRes = await runEvaluate(ctx, cycle.id);
      if (!evalRes.ok) return evalRes;
      const localVerdict = evalRes.value.localVerdict === 'committed' ? ('committed' as const) : ('awaiting_others' as const);
      return ok({ cycleId: cycle.id, consentId, localVerdict, syncState });
    },
  });

  const decline = defineCommand({
    name: 'mutiny.cycle.decline',
    module: CYCLE_CONSENT_MODULE,
    capability: 'mutiny.cycle.decline',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      cycleId: mutinyIdSchema,
      expectedRevision: z.int().min(1),
      reasonCode: z.string().min(1).max(64).optional(),
      statementLocale: z.string().min(2).max(32).optional(),
    }),
    async handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const principal = actor.value;
      const nowIso = formatIsoMs(ctx.clock.now());

      const repo = ctx.tx.repo(cycleRepo);
      const found = repo.get(input.cycleId);
      if (!found) return err(appError('NOT_FOUND'));
      if (found.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: found.revision } }));
      }
      const cycle = found.data;
      if (!cycle.participantIds.includes(principal)) return err(appError('FORBIDDEN'));
      if (cycle.status !== 'proposed') return err(appError('CONFLICT_STATE', { params: { status: cycle.status } }));

      const consRepo = ctx.tx.repo(cycleConsentRepo);
      const existingCons = consRepo.query({ where: { cycle: cycle.id }, limit: 64 });
      const afterOwnConsent = existingCons.ok
        ? existingCons.value.items.some((r) => r.data.participantId === principal && r.data.kind === 'consent' && r.data.status === 'valid')
        : false;

      let consentId: string = ctx.ids.next();
      let syncState: MutinySyncState = 'local_committed';
      if (options.consentPort) {
        const signed = await options.consentPort.sign({
          subjectType: 'mutiny_cycle',
          subjectRef: cycle.id,
          subjectRevision: cycle.headRevisionNo,
          subjectRevisionHash: cycle.headRevisionHash,
          statementKey: CYCLE_CONSENT_STATEMENT_KEY,
          statementLocale: input.statementLocale ?? defaultLocale,
          kind: 'decline',
        });
        if (!signed.ok) return signed;
        consentId = signed.value.consentId;
        syncState = signed.value.syncState;
      }

      options.lockPort?.releaseForSubject(ctx, cycle.id, 'declined');

      const updated: Cycle = {
        ...cycle,
        status: 'declined',
        closeReason: 'declined',
        syncStates: { ...cycle.syncStates, [consentId]: syncState },
        revision: found.revision + 1,
        updatedAt: nowIso,
      };
      const saved = repo.put(found.id, updated, { expectedRevision: found.revision });
      if (!saved.ok) return saved;

      ctx.emit(cycleDeclinedEvent, {
        aggregate: { type: 'cycle', id: found.id },
        revision: saved.value.revision,
        payload: {
          cycleId: found.id,
          participantId: principal,
          participantIds: cycle.participantIds,
          afterOwnConsent,
          consentId,
          ...(cycle.cycleKey !== undefined ? { cycleKey: cycle.cycleKey } : {}),
        },
      });

      return ok({ cycleId: found.id, revision: saved.value.revision, status: 'declined' as const, syncState });
    },
  });

  const evaluate = defineCommand({
    name: 'mutiny.cycle.evaluate',
    module: CYCLE_CONSENT_MODULE,
    capability: 'mutiny.cycle.evaluate',
    idempotent: true,
    input: z.strictObject({
      cycleId: mutinyIdSchema,
      trigger: z.enum(['revision', 'consent', 'decline', 'revocation', 'reservation', 'clock', 'import']),
    }),
    handler(ctx, input) {
      return runEvaluate(ctx, input.cycleId);
    },
  });

  const get = defineQuery({
    name: 'mutiny.cycle.get',
    module: CYCLE_CONSENT_MODULE,
    capability: 'mutiny.cycle.read',
    input: z.strictObject({ cycleId: mutinyIdSchema }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const found = ctx.tx.repo(cycleRepo).get(input.cycleId);
      if (!found) return err(appError('NOT_FOUND'));
      const cycle = found.data;

      const consQ = ctx.tx.repo(cycleConsentRepo).query({ where: { cycle: cycle.id }, limit: 64 });
      const consents = consQ.ok ? consQ.value.items.map((r) => r.data) : [];
      const lockQ = ctx.tx.repo(cycleLockRepo).query({ where: { subject: cycle.id }, limit: 32 });
      const locks = lockQ.ok ? lockQ.value.items.map((r) => r.data) : [];
      const feasQ = ctx.tx.repo(feasibilityReportRepo).query({
        where: { subjectHash: `cycle\u0000${cycle.id}\u0000${cycle.headRevisionHash}` },
        limit: 10,
      });
      const feasibility = feasQ.ok
        ? feasQ.value.items.map((r) => r.data).sort((a, b) => (a.evaluatedAt < b.evaluatedAt ? 1 : -1))[0]
        : undefined;

      const nowMs = ctx.clock.now();
      const awaiting: { readonly actorId: string; readonly kind: 'consent' | 'reservation' }[] = [];
      for (const pid of cycle.participantIds) {
        const hasConsent = consents.some(
          (c) => c.participantId === pid && c.kind === 'consent' && c.status === 'valid' && c.revisionHash === cycle.headRevisionHash,
        );
        if (!hasConsent) awaiting.push({ actorId: pid, kind: 'consent' });
        const hasLock = locks.some((l) => {
          if (l.giverId !== pid || l.status !== 'active' || l.revisionHash !== cycle.headRevisionHash) return false;
          const exp = tryParseIsoMs(l.expiresAt);
          return exp !== null && exp > nowMs;
        });
        if (!hasLock) awaiting.push({ actorId: pid, kind: 'reservation' });
      }

      return ok({
        cycle,
        consents,
        locks,
        ...(feasibility !== undefined ? { feasibility } : {}),
        trust: cycle.trust,
        awaiting,
      });
    },
  });

  const listMine = defineQuery({
    name: 'mutiny.cycle.list_mine',
    module: CYCLE_CONSENT_MODULE,
    capability: 'mutiny.cycle.read',
    input: z.strictObject({
      status: cycleStatusSchema.optional(),
      cursor: z.string().max(64).optional(),
      limit: z.int().min(1).max(50).optional(),
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const principal = actor.value;
      const queried = ctx.tx.repo(cycleRepo).query({ limit: 500 });
      if (!queried.ok) return queried;
      const filtered = queried.value.items
        .map((r) => r.data)
        .filter((c) => c.participantIds.includes(principal) && (input.status === undefined || c.status === input.status));
      return ok(paginateItems(filtered, input.cursor, input.limit ?? 50));
    },
  });

  const explainVerdict = defineQuery({
    name: 'mutiny.cycle.explain_verdict',
    module: CYCLE_CONSENT_MODULE,
    capability: 'mutiny.cycle.read',
    input: z.strictObject({ cycleId: mutinyIdSchema }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const nowMs = ctx.clock.now();
      const found = ctx.tx.repo(cycleRepo).get(input.cycleId);
      if (!found) return err(appError('NOT_FOUND'));
      const cycle = found.data;

      const consQ = ctx.tx.repo(cycleConsentRepo).query({ where: { cycle: cycle.id }, limit: 64 });
      const consents = consQ.ok ? consQ.value.items.map((r) => r.data) : [];
      const lockQ = ctx.tx.repo(cycleLockRepo).query({ where: { subject: cycle.id }, limit: 32 });
      const locks = lockQ.ok ? lockQ.value.items.map((r) => r.data) : [];

      const verdict = evaluateCycleCommitState({ cycle, consents, locks, nowMs });
      return ok({
        committable: verdict.committable,
        missing: verdict.missing,
        evaluatedAt: formatIsoMs(nowMs),
        clockBasis: 'local' as const,
      });
    },
  });

  return {
    propose,
    consent,
    decline,
    evaluate,
    get,
    listMine,
    explainVerdict,
    all: [propose, consent, decline, evaluate, get, listMine, explainVerdict] as const,
  };
}
