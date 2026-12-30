// F10.S01.M04 Account and data deletion (ADR-0015, ADR-0016):
// 14-day grace period, up to 30-day open-commitment deferral, ordered resumable DeletionPort execution,
// signed relay deletion application with active legal-hold refusal (via ../retention/index.ts),
// BlindMatch RET-OWNER-LIVE zero-tombstone / no-identifying-deletion-history erasure, and 180-day residue deletion ledger.
import {
  appError,
  canonicalJson,
  defineCommand,
  defineQuery,
  err,
  ok,
  sha256Hex,
  uuidv7String,
  z,
  type AnyDefinition,
  type AppError,
  type Clock,
  type CommandContext,
  type QueryContext,
  type ReadRepo,
  type Result,
  type Storage,
} from '@classrup/kernel';
import {
  evaluateDeletionEligibility,
  isSubjectHeld,
  type DeletionDecision,
  type RetentionClass,
  type RetentionPurgePort,
} from '../retention/index.ts';
import type { ImportGuardPort } from '../export/index.ts';
import {
  DELETION_ACTIVE_STATUSES,
  DELETION_FRESH_UNLOCK_MS,
  DELETION_GRACE_MS,
  DELETION_LEDGER_RETENTION_MS,
  DELETION_MAX_DEFERRAL_MS,
  DELETION_MAX_STEP_ATTEMPTS,
  DELETION_MAX_TOMBSTONES_PER_BATCH,
  DELETION_MODULE,
  DELETION_NOTICE_TYPE,
  DELETION_REQUEST_SCHEMA,
  DELETION_STATEMENT_CLOCK_SKEW_MS,
  DELETION_STATEMENT_MAX_AGE_MS,
  DELETION_STATEMENT_TYPE,
  DELETION_STATUSES,
  DELETION_STEP_ORDER,
  deletionBlockerRecordSchema,
  deletionCancelledEvent,
  deletionCommitmentNoticePayloadSchema,
  deletionCompletedEvent,
  deletionCounterpartyStateSchema,
  deletionDepartureNoticePayloadSchema,
  deletionErrors,
  deletionLedgerEntrySchema,
  deletionLedgerMetaRepo,
  deletionLedgerMetaSchema,
  deletionLedgerRepo,
  deletionMachine,
  deletionNoticePayloadSchema,
  deletionRelayAppliedRepo,
  deletionRelayAppliedSchema,
  deletionRelayStateSchema,
  deletionRequestRecordSchema,
  deletionRequestRepo,
  deletionRequestedEvent,
  deletionStatementPayloadSchema,
  deletionStepSchema,
  deriveDeletionPseudonym,
  deriveLedgerKey,
  randomSaltHex,
  type DeletionBlocker,
  type DeletionBlockerSummary,
  type DeletionCounterpartyState,
  type DeletionExecuteContext,
  type DeletionExecuteResult,
  type DeletionLedgerEntry,
  type DeletionNoticePayload,
  type DeletionNoticeRecipient,
  type DeletionPlan,
  type DeletionPlanContext,
  type DeletionPort,
  type DeletionPseudonymizeContext,
  type DeletionPseudonymizeResult,
  type DeletionRelayAppliedRecord,
  type DeletionRelayState,
  type DeletionRequestRecord,
  type DeletionStatementPayload,
  type DeletionStatus,
  type DeletionStepName,
  type DeletionStepState,
} from './model.ts';

export {
  DELETION_ACTIVE_STATUSES,
  DELETION_FRESH_UNLOCK_MS,
  DELETION_GRACE_MS,
  DELETION_LEDGER_RETENTION_MS,
  DELETION_MAX_DEFERRAL_MS,
  DELETION_MAX_STEP_ATTEMPTS,
  DELETION_MAX_TOMBSTONES_PER_BATCH,
  DELETION_MODULE,
  DELETION_NOTICE_TYPE,
  DELETION_REQUEST_SCHEMA,
  DELETION_STATEMENT_CLOCK_SKEW_MS,
  DELETION_STATEMENT_MAX_AGE_MS,
  DELETION_STATEMENT_TYPE,
  DELETION_STATUSES,
  DELETION_STEP_ORDER,
  deletionBlockerRecordSchema,
  deletionCancelledEvent,
  deletionCommitmentNoticePayloadSchema,
  deletionCompletedEvent,
  deletionCounterpartyStateSchema,
  deletionDepartureNoticePayloadSchema,
  deletionErrors,
  deletionLedgerEntrySchema,
  deletionLedgerMetaRepo,
  deletionLedgerMetaSchema,
  deletionLedgerRepo,
  deletionMachine,
  deletionNoticePayloadSchema,
  deletionRelayAppliedRepo,
  deletionRelayAppliedSchema,
  deletionRelayStateSchema,
  deletionRequestRecordSchema,
  deletionRequestRepo,
  deletionRequestedEvent,
  deletionStatementPayloadSchema,
  deletionStepSchema,
  deriveDeletionPseudonym,
  deriveLedgerKey,
  randomSaltHex,
  type DeletionBlocker,
  type DeletionBlockerSummary,
  type DeletionCounterpartyState,
  type DeletionExecuteContext,
  type DeletionExecuteResult,
  type DeletionLedgerEntry,
  type DeletionNoticePayload,
  type DeletionNoticeRecipient,
  type DeletionPlan,
  type DeletionPlanContext,
  type DeletionPort,
  type DeletionPseudonymizeContext,
  type DeletionPseudonymizeResult,
  type DeletionRelayAppliedRecord,
  type DeletionRelayState,
  type DeletionRequestRecord,
  type DeletionStatementPayload,
  type DeletionStatus,
  type DeletionStepName,
  type DeletionStepState,
};

export interface VerifiedRelayDeletionStatement {
  readonly valid: boolean;
  readonly cid: string;
  readonly type: string;
  readonly authorDid: string;
  readonly payload: unknown;
  /** True when signer key is registered and not revoked, or revoked solely by account_deleted listing this cid. */
  readonly signerAuthorized: boolean;
}

export interface RelayDeletionStatementVerifier {
  verify(statement: unknown): VerifiedRelayDeletionStatement | Promise<VerifiedRelayDeletionStatement>;
}

export interface DeletionModuleOptions {
  /** Returns timestamp (ms) of the last vault unlock for fresh-unlock enforcement (V01 <= 5 min). */
  readonly lastUnlockAtMs?: (tenantId: string) => number | undefined;
  /** Returns the expected typed confirmation pseudonym for this vault (V02). */
  readonly expectedConfirmText?: (tenantId: string) => string | undefined;
  /** Returns true when the IOX-6 export prompt was shown before deletion request (V13). */
  readonly wasExportPromptShown?: (tenantId: string) => boolean;
  /** Registered DeletionPort implementations discovered via the kernel port registry. */
  readonly deletionPorts?: readonly DeletionPort[];
  /** Connected relay IDs for preview & summary plan reporting. */
  readonly connectedRelays?: (tenantId: string) => readonly string[];
  /** Count of other registered device keys for preview warning. */
  readonly otherDeviceKeyCount?: (tenantId: string) => number;
  /** Whether a recovery kit exists for preview warning. */
  readonly recoveryKitExists?: (tenantId: string) => boolean;
  /** Receiving relay's canonical relayId for privacy.deletion.relay_apply. */
  readonly relayId?: string;
  /** Relay-side verifier for classrup.privacy.deletion_statement/v1 (V08). */
  readonly relayVerifier?: RelayDeletionStatementVerifier;
  /** Relay-side RetentionPurgePorts invoked by privacy.deletion.relay_apply for non-held subjects. */
  readonly relayPurgePorts?: readonly RetentionPurgePort[];
  /** Optional BlindMatch RET-OWNER-LIVE immediate erasure callback on relays (zero tombstones, no identifying history). */
  readonly purgeOwnerLive?: (authorDid: string) => number | Promise<number>;
}

export interface ErasurePlanInput {
  readonly retentionClass: RetentionClass;
  readonly nowMs: number;
  readonly deletedAtMs?: number;
  readonly lastActivityMs?: number;
  readonly legalHoldActive?: boolean;
  readonly federated?: boolean;
  readonly encryptedBlob?: boolean;
  readonly retentionOverrideMs?: number;
}

export interface ErasurePlanDecision extends DeletionDecision {
  /** True for BlindMatch RET-OWNER-LIVE: immediate purge, zero tombstones, zero identifying deletion history. */
  readonly zeroTombstoneNoHistory: boolean;
}

/**
 * Evaluates per-item erasure semantics via F10.S01.M02 evaluateDeletionEligibility, explicitly surfacing
 * the BlindMatch RET-OWNER-LIVE zero-tombstone / no-identifying-deletion-history rule.
 */
export function planItemErasure(input: ErasurePlanInput): ErasurePlanDecision {
  const decision = evaluateDeletionEligibility(input);
  const zeroTombstoneNoHistory =
    input.retentionClass === 'RET-OWNER-LIVE' &&
    decision.action === 'purge' &&
    decision.tombstoneRequired === false &&
    decision.recordDeletionHistory === false;
  return {
    ...decision,
    zeroTombstoneNoHistory,
  };
}

/** Validates a classrup.privacy.deletion_notice/v1 payload and recipient list against DeletionPort plans (V12). */
export function validateDeletionNotice(
  payload: unknown,
  recipientDid: string,
  plans: readonly DeletionPlan[],
): Result<DeletionNoticePayload, AppError> {
  const parsed = deletionNoticePayloadSchema.safeParse(payload);
  if (!parsed.success) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'payload', code: 'INVALID_NOTICE_ALLOWLIST' }] }));
  }
  const notice = parsed.data;
  if (notice.kind === 'commitment') {
    const allowed = plans.some((p) =>
      p.blockers.some(
        (b) =>
          b.kind === notice.commitmentRef.type &&
          b.ref === notice.commitmentRef.id &&
          b.counterparties.includes(recipientDid),
      ),
    );
    if (!allowed) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'recipientDid', code: 'UNLISTED_COMMITMENT_RECIPIENT' }] }));
    }
  } else {
    const allowed = plans.some((p) => (p.noticeRecipients ?? []).some((r) => r.did === recipientDid));
    if (!allowed) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'recipientDid', code: 'UNLISTED_DEPARTURE_RECIPIENT' }] }));
    }
  }
  return ok(notice);
}

const validation = (path: string, code: string): AppError =>
  appError('VALIDATION_FAILED', { fields: [{ path, code }] });

const statementInvalid = (reason: string): AppError =>
  deletionErrors.make('PRIVACY_DELETION_STATEMENT_INVALID', { params: { reason } });

function collectAll<T, K extends string>(repo: ReadRepo<T, K>, where?: Partial<Readonly<Record<K, string>>>): { id: string; revision: number; data: T }[] {
  const out: { id: string; revision: number; data: T }[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = repo.query({ ...(where ? { where } : {}), limit: 200, ...(cursor ? { cursor } : {}) });
    if (!page.ok) break;
    out.push(...page.value.items);
    if (!page.value.nextCursor) break;
    cursor = page.value.nextCursor;
  }
  return out;
}

function stripSalt(record: DeletionRequestRecord): Omit<DeletionRequestRecord, 'salt'> {
  const { salt: _salt, ...rest } = record;
  return rest;
}

function checkFreshUnlock(
  tenantId: string,
  nowMs: number,
  options: DeletionModuleOptions,
): Result<void, AppError> {
  if (!options.lastUnlockAtMs) return ok(undefined);
  const unlockedAt = options.lastUnlockAtMs(tenantId);
  if (unlockedAt === undefined || nowMs - unlockedAt > DELETION_FRESH_UNLOCK_MS || unlockedAt > nowMs + 60_000) {
    return err(appError('UNAUTHENTICATED', { params: { reason: 'fresh_unlock_required' } }));
  }
  return ok(undefined);
}

async function gatherPlans(
  ports: readonly DeletionPort[],
  ctx: DeletionPlanContext,
): Promise<Result<readonly DeletionPlan[], AppError>> {
  const plans: DeletionPlan[] = [];
  const seenModules = new Set<string>();
  for (const port of ports) {
    let plan: DeletionPlan;
    try {
      plan = await port.plan(ctx);
    } catch {
      return err(deletionErrors.make('PRIVACY_DELETION_PLAN_MISSING', { params: { reason: 'plan_threw' } }));
    }
    if (!plan || !plan.moduleId || !Array.isArray(plan.steps)) {
      return err(deletionErrors.make('PRIVACY_DELETION_PLAN_MISSING', { params: { reason: 'invalid_plan' } }));
    }
    if (seenModules.has(plan.moduleId)) {
      return err(deletionErrors.make('PRIVACY_DELETION_PLAN_MISSING', { params: { reason: 'duplicate_module', moduleId: plan.moduleId } }));
    }
    seenModules.add(plan.moduleId);
    plans.push(plan);
  }
  return ok(plans);
}

/**
 * Advances a pending_grace / deferred / failed deletion request through its strict DeletionPort step order
 * (sign -> revoke_keys -> pseudonymize -> shred -> purge -> destroy_keys), enforcing:
 *  - V05 grace period cannot be shortened
 *  - V06 max 30-day deferral for open commitments
 *  - V07 every registered DeletionPort must provide a plan
 *  - V10 strict phase ordering across all modules before destroy_keys
 *  - BlindMatch RET-OWNER-LIVE zero-tombstone / no-identifying-deletion-history erasure
 *  - Salt destruction, DID removal, residue ledger insertion, and privacy.deletion.completed notification.
 */
export async function runDeletionExecution(
  ctx: Pick<CommandContext, 'tx' | 'tenantId' | 'clock' | 'emit'>,
  requestId: string,
  options: DeletionModuleOptions & { readonly signer?: unknown; readonly outbox?: unknown } = {},
): Promise<Result<Omit<DeletionRequestRecord, 'salt'>, AppError>> {
  const repo = ctx.tx.repo(deletionRequestRepo);
  const existing = repo.get(requestId);
  if (!existing) return err(appError('NOT_FOUND'));

  let record = existing.data;
  let rev = existing.revision;
  const nowMs = ctx.clock.now();
  const nowIso = new Date(nowMs).toISOString();

  // V05: execution starts only at or after graceEndsAt
  if (nowMs < Date.parse(record.graceEndsAt)) {
    return err(
      deletionErrors.make('PRIVACY_DELETION_GRACE_ACTIVE', {
        params: { requestId, graceEndsAt: record.graceEndsAt },
      }),
    );
  }

  const ports = options.deletionPorts ?? [];
  const principalDid = record.did ?? ctx.tenantId;
  const plansRes = await gatherPlans(ports, {
    requestId,
    did: principalDid,
    keepEvidence: record.keepEvidence,
  });
  if (!plansRes.ok) return plansRes;
  const plans = plansRes.value;
  const portByModule = new Map(plans.map((p, i) => [p.moduleId, { plan: p, port: ports[i]! }]));

  const currentBlockers: DeletionBlockerSummary[] = plans
    .flatMap((p) => p.blockers.map((b) => ({ kind: b.kind, ref: b.ref })))
    .slice(0, 50);

  // Transition pending_grace / deferred / failed -> executing (or deferred if blockers remain within 30d limit)
  if (record.status === 'pending_grace') {
    if (currentBlockers.length > 0) {
      const deferNext = deletionMachine.next(record.status, 'defer');
      if (!deferNext.ok) return deferNext;
      const deferredUntil = new Date(Date.parse(record.graceEndsAt) + DELETION_MAX_DEFERRAL_MS).toISOString();
      const saved = repo.put(
        requestId,
        {
          ...record,
          status: deferNext.value,
          deferredUntil,
          blockers: currentBlockers,
          revision: rev + 1,
        },
        { expectedRevision: rev },
      );
      if (!saved.ok) return saved;
      return ok(stripSalt(saved.value.data));
    }
    const execNext = deletionMachine.next(record.status, 'begin_execution');
    if (!execNext.ok) return execNext;
    record = { ...record, status: execNext.value, blockers: [], revision: rev + 1 };
    const saved = repo.put(requestId, record, { expectedRevision: rev });
    if (!saved.ok) return saved;
    rev = saved.value.revision;
  } else if (record.status === 'deferred') {
    const maxDeferralMs = Date.parse(record.graceEndsAt) + DELETION_MAX_DEFERRAL_MS;
    const effectiveDeferredUntilMs = record.deferredUntil ? Date.parse(record.deferredUntil) : maxDeferralMs;
    if (effectiveDeferredUntilMs > maxDeferralMs) {
      return err(deletionErrors.make('PRIVACY_DELETION_DEFERRAL_LIMIT', { params: { requestId } }));
    }
    if (currentBlockers.length > 0 && nowMs < effectiveDeferredUntilMs) {
      const saved = repo.put(
        requestId,
        { ...record, blockers: currentBlockers, revision: rev + 1 },
        { expectedRevision: rev },
      );
      if (!saved.ok) return saved;
      return ok(stripSalt(saved.value.data));
    }
    const execNext = deletionMachine.next(record.status, 'begin_execution');
    if (!execNext.ok) return execNext;
    record = { ...record, status: execNext.value, blockers: currentBlockers, revision: rev + 1 };
    const saved = repo.put(requestId, record, { expectedRevision: rev });
    if (!saved.ok) return saved;
    rev = saved.value.revision;
  } else if (record.status === 'failed') {
    const retryNext = deletionMachine.next(record.status, 'retry');
    if (!retryNext.ok) return retryNext;
    record = { ...record, status: retryNext.value, revision: rev + 1 };
    const saved = repo.put(requestId, record, { expectedRevision: rev });
    if (!saved.ok) return saved;
    rev = saved.value.revision;
  } else if (record.status !== 'executing') {
    return err(appError('CONFLICT_STATE', { params: { status: record.status } }));
  }

  // Derive per-deletion pseudonym if not already derived
  const salt = record.salt ?? randomSaltHex();
  const pseudonym = record.pseudonym ?? (await deriveDeletionPseudonym(salt, principalDid));
  const existingSteps = new Map(record.steps.map((s) => [`${s.moduleId}\u0001${s.step}`, s]));
  const orderedSteps: DeletionStepState[] = [];

  for (const stepName of DELETION_STEP_ORDER) {
    for (const plan of plans) {
      const declared = plan.steps.includes(stepName) || (stepName === 'pseudonymize' && plan.willPseudonymize.length > 0);
      if (!declared) continue;
      // BlindMatch RET-OWNER-LIVE never signs tombstones or retains pseudonymized history
      if (plan.retentionClass === 'RET-OWNER-LIVE' && (stepName === 'sign' || stepName === 'pseudonymize')) {
        continue;
      }
      const key = `${plan.moduleId}\u0001${stepName}`;
      orderedSteps.push(
        existingSteps.get(key) ?? {
          moduleId: plan.moduleId,
          step: stepName,
          state: 'pending',
          attempts: 0,
        },
      );
    }
  }

  let tombstoneCount = record.tombstoneCount;
  let statementsSignedAt = record.statementsSignedAt;

  // V10: execute step phases in strict global order across all modules
  for (const phase of DELETION_STEP_ORDER) {
    const phaseSteps = orderedSteps.filter((s) => s.step === phase);
    for (let i = 0; i < phaseSteps.length; i++) {
      const stepState = phaseSteps[i]!;
      if (stepState.state === 'done') continue;
      const entry = portByModule.get(stepState.moduleId);
      if (!entry) continue;

      try {
        if (phase === 'pseudonymize') {
          if (record.keepEvidence) {
            await entry.port.pseudonymize({
              requestId,
              tenantId: ctx.tenantId,
              pseudonym,
            });
          }
        } else {
          // Signer is available ONLY in sign and revoke_keys steps!
          const execCtx: DeletionExecuteContext = {
            requestId,
            tenantId: ctx.tenantId,
            step: phase,
            ...(phase === 'sign' || phase === 'revoke_keys'
              ? { ...(options.signer !== undefined ? { signer: options.signer } : {}), ...(options.outbox !== undefined ? { outbox: options.outbox } : {}) }
              : {}),
          };
          const execRes = await entry.port.execute(execCtx);
          if (!execRes.done) throw new Error('step incomplete');
          if (phase === 'sign' && entry.plan.retentionClass !== 'RET-OWNER-LIVE') {
            tombstoneCount += execRes.counts['tombstones'] ?? 0;
            if (!statementsSignedAt) statementsSignedAt = nowIso;
          }
        }
        stepState.state = 'done';
      } catch {
        stepState.attempts = Math.min(DELETION_MAX_STEP_ATTEMPTS, stepState.attempts + 1);
        stepState.state = 'failed';
        const nextStatus =
          stepState.attempts >= DELETION_MAX_STEP_ATTEMPTS ? 'failed' : 'executing';
        const saved = repo.put(
          requestId,
          {
            ...record,
            status: nextStatus,
            pseudonym,
            steps: orderedSteps,
            ...(statementsSignedAt !== undefined ? { statementsSignedAt } : {}),
            tombstoneCount,
            revision: rev + 1,
          },
          { expectedRevision: rev },
        );
        if (!saved.ok) return saved;
        return ok(stripSalt(saved.value.data));
      }
    }
  }

  // All steps done (ending with destroy_keys): transition executing -> completed,
  // destroy salt, remove did, record 180-day residue ledger entry (HMAC only, no did/requestId/pseudonym).
  const completedStatus = deletionMachine.next('executing', 'complete');
  if (!completedStatus.ok) return completedStatus;

  const completedAt = new Date(ctx.clock.now()).toISOString();
  const ledgerUntil = new Date(ctx.clock.now() + DELETION_LEDGER_RETENTION_MS).toISOString();

  // Ensure residue ledger salt exists
  const metaRepo = ctx.tx.repo(deletionLedgerMetaRepo);
  const metaRow = metaRepo.get('residue_ledger_salt');
  let ledgerSalt = metaRow?.data.ledgerSalt;
  if (!ledgerSalt) {
    ledgerSalt = randomSaltHex();
    const metaSaved = metaRepo.put('residue_ledger_salt', { ledgerSalt }, { expectedRevision: 0 });
    if (!metaSaved.ok) return metaSaved;
  }

  const ledgerKey = await deriveLedgerKey(ledgerSalt, principalDid);
  const ledgerRepo = ctx.tx.repo(deletionLedgerRepo);
  const existingLedger = ledgerRepo.get(ledgerKey);
  const ledgerSaved = ledgerRepo.put(
    ledgerKey,
    { ledgerKey, ledgerUntil },
    { expectedRevision: existingLedger?.revision ?? 0 },
  );
  if (!ledgerSaved.ok) return ledgerSaved;

  // Residue record: did and salt are permanently removed!
  const { did: _removedDid, salt: _destroyedSalt, ...residueBase } = record;
  const completedRecord: DeletionRequestRecord = {
    ...residueBase,
    status: completedStatus.value,
    pseudonym,
    steps: orderedSteps,
    ...(statementsSignedAt !== undefined ? { statementsSignedAt } : {}),
    tombstoneCount,
    completedAt,
    ledgerUntil,
    residue: true,
    revision: rev + 1,
  };

  const finalSaved = repo.put(requestId, completedRecord, { expectedRevision: rev });
  if (!finalSaved.ok) return finalSaved;

  // privacy.deletion.completed is notification only (carries no did and no pseudonym)
  ctx.emit(deletionCompletedEvent, {
    aggregate: { type: 'privacy.deletion_request', id: requestId },
    revision: finalSaved.value.revision,
    payload: {
      requestId,
      tombstoneCount,
      completedAt,
    },
  });

  return ok(stripSalt(finalSaved.value.data));
}

/** Inverted-registration ImportGuardPort backed by the residue deletion ledger (F10.S01.M03 IOX-2). */
export function createImportGuardPort(
  storage: Storage,
  tenantId: string,
  clock: Pick<Clock, 'now'>,
): ImportGuardPort {
  return {
    async check(did: string) {
      const salt = await storage.read((tx) => {
        const meta = tx.records.get<{ readonly ledgerSalt: string }>(
          tenantId,
          deletionLedgerMetaRepo.type,
          'residue_ledger_salt',
        );
        return meta?.data.ledgerSalt;
      });
      if (!salt) return { deleted: false };
      const ledgerKey = await deriveLedgerKey(salt, did);
      const entry = await storage.read((tx) =>
        tx.records.get<DeletionLedgerEntry>(tenantId, deletionLedgerRepo.type, ledgerKey),
      );
      if (!entry) return { deleted: false };
      if (Date.parse(entry.data.ledgerUntil) <= clock.now()) {
        return { deleted: false };
      }
      return { deleted: true, ledgerUntil: entry.data.ledgerUntil };
    },
  };
}

const relayApplyInputSchema = z.strictObject({
  author: z.string().min(1).max(128).optional(),
  cid: z.string().min(1).max(200).optional(),
  type: z.string().min(1).max(120).optional(),
  sig: z.string().min(1).max(512).optional(),
  payload: z.unknown().optional(),
  statement: z.unknown().optional(),
});

/** All 7 F10.S01.M04 commands and queries. */
export function deletionDefinitions(options: DeletionModuleOptions = {}) {
  const requestDeletion = defineCommand({
    name: 'privacy.deletion.request',
    module: 'F10.S01.M04',
    capability: 'privacy.deletion.request',
    idempotent: true,
    input: z.strictObject({
      confirmText: z.string().min(1).max(128),
      keepEvidence: z.boolean().default(true),
    }),
    async handler(ctx, input) {
      const nowMs = ctx.clock.now();
      // V01: fresh unlock within 5 minutes
      const fresh = checkFreshUnlock(ctx.tenantId, nowMs, options);
      if (!fresh.ok) return fresh;

      // V13: export prompt must have been shown in this flow
      if (options.wasExportPromptShown && !options.wasExportPromptShown(ctx.tenantId)) {
        return err(appError('PRECONDITION_FAILED', { params: { reason: 'export_prompt_required' } }));
      }

      // V02: typed confirmation must equal the principal's pseudonym
      const expected = options.expectedConfirmText?.(ctx.tenantId);
      if (expected !== undefined && input.confirmText !== expected) {
        return err(validation('confirmText', 'CONFIRM_TEXT_MISMATCH'));
      }

      const repo = ctx.tx.repo(deletionRequestRepo);
      // V03: at most one active deletion request per vault
      const active = collectAll(repo, { active: 'active' })[0];
      if (active) {
        return err(appError('PRECONDITION_FAILED', { params: { activeRequestId: active.id } }));
      }

      const requestId = ctx.ids.next();
      const principalDid = ctx.actor.kind === 'anonymous' ? ctx.tenantId : ctx.actor.id;
      const ports = options.deletionPorts ?? [];
      const plansRes = await gatherPlans(ports, {
        requestId,
        did: principalDid,
        keepEvidence: input.keepEvidence,
      });
      if (!plansRes.ok) return plansRes;
      const plans = plansRes.value;

      const requestedAt = new Date(nowMs).toISOString();
      // Grace period is ALWAYS exactly 14 days and can never be shortened.
      const graceEndsAt = new Date(nowMs + DELETION_GRACE_MS).toISOString();
      const salt = randomSaltHex();

      const steps: DeletionStepState[] = [];
      for (const stepName of DELETION_STEP_ORDER) {
        for (const plan of plans) {
          const declared = plan.steps.includes(stepName) || (stepName === 'pseudonymize' && plan.willPseudonymize.length > 0);
          if (!declared) continue;
          if (plan.retentionClass === 'RET-OWNER-LIVE' && (stepName === 'sign' || stepName === 'pseudonymize')) {
            continue;
          }
          steps.push({ moduleId: plan.moduleId, step: stepName, state: 'pending', attempts: 0 });
        }
      }

      const blockers: DeletionBlockerSummary[] = plans
        .flatMap((p) => p.blockers.map((b) => ({ kind: b.kind, ref: b.ref })))
        .slice(0, 50);

      const relays = options.connectedRelays ? [...options.connectedRelays(ctx.tenantId)] : [];
      const threadCounterpartyDids = new Set(
        plans.flatMap((p) => (p.noticeRecipients ?? []).map((r) => r.did)),
      );

      const record: DeletionRequestRecord = {
        id: requestId,
        vaultId: ctx.tenantId,
        did: principalDid,
        status: 'pending_grace',
        requestedAt,
        graceEndsAt,
        keepEvidence: input.keepEvidence,
        salt,
        steps,
        blockers,
        relays: relays.slice(0, 20).map((relayId) => ({
          relayId,
          statementCids: [],
          syncState: 'prepared',
        })),
        counterparties: [],
        tombstoneCount: 0,
        residue: false,
        revision: 1,
      };

      const saved = repo.put(requestId, record, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      ctx.emit(deletionRequestedEvent, {
        aggregate: { type: 'privacy.deletion_request', id: requestId },
        revision: saved.value.revision,
        payload: {
          requestId,
          graceEndsAt,
          keepEvidence: input.keepEvidence,
        },
      });

      return ok({
        requestId,
        status: 'pending_grace' as const,
        graceEndsAt,
        summaryPlan: {
          pseudonymize: input.keepEvidence ? plans.flatMap((p) => p.willPseudonymize) : [],
          delete: plans.flatMap((p) => p.willDelete),
          relays,
          threadCounterparties: threadCounterpartyDids.size,
        },
      });
    },
  });

  const cancelDeletion = defineCommand({
    name: 'privacy.deletion.cancel',
    module: 'F10.S01.M04',
    capability: 'privacy.deletion.cancel',
    idempotent: true,
    input: z.strictObject({
      requestId: uuidv7String(),
      expectedRevision: z.int().min(1),
    }),
    handler(ctx, input) {
      const repo = ctx.tx.repo(deletionRequestRepo);
      const existing = repo.get(input.requestId);
      if (!existing) return err(appError('NOT_FOUND'));
      if (existing.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: existing.revision } }));
      }

      // V04: cancel only while pending_grace or deferred (executing / completed / cancelled / failed -> CONFLICT_STATE)
      const next = deletionMachine.next(existing.data.status, 'cancel');
      if (!next.ok) return next;

      const cancelledAt = new Date(ctx.clock.now()).toISOString();
      // Destroy salt immediately on cancellation
      const { salt: _destroyedSalt, ...withoutSalt } = existing.data;
      const updated: DeletionRequestRecord = {
        ...withoutSalt,
        status: next.value,
        revision: existing.revision + 1,
      };

      const saved = repo.put(existing.id, updated, { expectedRevision: existing.revision });
      if (!saved.ok) return saved;

      ctx.emit(deletionCancelledEvent, {
        aggregate: { type: 'privacy.deletion_request', id: existing.id },
        revision: saved.value.revision,
        payload: {
          requestId: existing.id,
          cancelledAt,
        },
      });

      return ok({
        requestId: existing.id,
        revision: saved.value.revision,
        status: 'cancelled' as const,
      });
    },
  });

  const relayApply = defineCommand({
    name: 'privacy.deletion.relay_apply',
    module: 'F10.S01.M04',
    capability: 'privacy.deletion.relay_apply',
    surface: 'relay',
    idempotent: true,
    input: relayApplyInputSchema,
    async handler(ctx, input) {
      const rawStatement = input.statement !== undefined ? input.statement : input;
      if (!options.relayVerifier) {
        return err(statementInvalid('verifier_unconfigured'));
      }

      // V08: verify signature over JCS bytes and signer key registration / account_deleted final-cid status
      let verified: VerifiedRelayDeletionStatement;
      try {
        verified = await options.relayVerifier.verify(rawStatement);
      } catch {
        return err(statementInvalid('signature_verification_failed'));
      }
      if (!verified.valid || !verified.signerAuthorized || !verified.authorDid || !verified.cid) {
        return err(statementInvalid('signature_or_signer_invalid'));
      }
      if (verified.type !== DELETION_STATEMENT_TYPE) {
        return err(statementInvalid('invalid_statement_type'));
      }

      // Pre-check V11 batch bounds & tombstone limit so oversized batches return VALIDATION_FAILED
      if (verified.payload !== null && typeof verified.payload === 'object') {
        const rawPayload = verified.payload as Record<string, unknown>;
        const rawTombstones = rawPayload['tombstones'];
        if (Array.isArray(rawTombstones) && rawTombstones.length > DELETION_MAX_TOMBSTONES_PER_BATCH) {
          return err(validation('tombstones', 'TOO_MANY_TOMBSTONES'));
        }
        const rawBatch = rawPayload['batch'];
        if (rawBatch !== null && typeof rawBatch === 'object') {
          const b = rawBatch as Record<string, unknown>;
          if (typeof b['index'] === 'number' && typeof b['total'] === 'number' && b['index'] > b['total']) {
            return err(validation('batch.index', 'BATCH_INDEX_EXCEEDS_TOTAL'));
          }
        }
      }

      const parsed = deletionStatementPayloadSchema.safeParse(verified.payload);
      if (!parsed.success) {
        return err(statementInvalid('payload_allowlist_failed'));
      }
      const payload = parsed.data;

      // V11: batch index within total
      if (payload.batch.index > payload.batch.total) {
        return err(validation('batch.index', 'BATCH_INDEX_EXCEEDS_TOTAL'));
      }

      // V08: audience relayId matches receiving relay
      if (options.relayId !== undefined && payload.relayId !== options.relayId) {
        return err(statementInvalid('relay_audience_mismatch'));
      }

      // V08: signedAt at most 30 days old and at most 10 minutes in the future
      const nowMs = ctx.clock.now();
      const signedAtMs = Date.parse(payload.signedAt);
      if (
        Number.isNaN(signedAtMs) ||
        nowMs - signedAtMs > DELETION_STATEMENT_MAX_AGE_MS ||
        signedAtMs - nowMs > DELETION_STATEMENT_CLOCK_SKEW_MS
      ) {
        return err(statementInvalid('statement_outside_acceptance_window'));
      }

      // V08: replay dedupe on (authorDid, requestId, batchIndex) with batchHash content check
      const batchHash = await sha256Hex(canonicalJson(payload));
      const appliedRepo = ctx.tx.repo(deletionRelayAppliedRepo);
      const dedupeKey = `${verified.authorDid}:${payload.requestId}:${payload.batch.index}`;
      const prior = appliedRepo.get(dedupeKey);
      if (prior) {
        if (prior.data.batchHash !== batchHash) {
          return err(statementInvalid('replayed_batch_content_changed'));
        }
        return ok({
          accepted: true,
          purgedCount: prior.data.purgedCount,
          someRetained: prior.data.someRetained,
        });
      }

      const relayId = options.relayId ?? payload.relayId;
      let purgedCount = 0;
      let someRetained = false;

      // BlindMatch RET-OWNER-LIVE erasure rule: always erases immediately regardless of legal holds,
      // emitting zero tombstones and recording zero identifying deletion history.
      const ownerLiveDecision = planItemErasure({
        retentionClass: 'RET-OWNER-LIVE',
        nowMs,
        legalHoldActive: true,
      });
      if (ownerLiveDecision.zeroTombstoneNoHistory && options.purgeOwnerLive) {
        purgedCount += await options.purgeOwnerLive(verified.authorDid);
      }

      // Active legal-hold check via F10.S01.M02 (../retention/index.ts), fail-closed!
      const authorHold = isSubjectHeld(ctx.tx, relayId, { kind: 'author', ref: verified.authorDid });
      const purgePorts = options.relayPurgePorts ?? [];

      if (authorHold.held) {
        // Author under active legal hold: keep sealed & out of public serving; never leak retained count.
        someRetained = true;
      } else {
        for (const port of purgePorts) {
          let cursor: string | undefined;
          for (;;) {
            const res = await port.purgeSubject({
              subject: { kind: 'author', ref: verified.authorDid },
              limit: 1000,
              ...(cursor !== undefined ? { cursor } : {}),
            });
            purgedCount += res.purged;
            if (res.sealed > 0) someRetained = true;
            if (!res.nextCursor) break;
            cursor = res.nextCursor;
          }
        }
      }

      // Apply listed tombstones while honoring record-level legal holds
      for (const targetCid of payload.tombstones) {
        const recordHold = isSubjectHeld(ctx.tx, relayId, { kind: 'record', ref: targetCid });
        if (recordHold.held) {
          someRetained = true;
          continue;
        }
        for (const port of purgePorts) {
          let cursor: string | undefined;
          for (;;) {
            const res = await port.purgeSubject({
              subject: { kind: 'record', ref: targetCid },
              limit: 1000,
              ...(cursor !== undefined ? { cursor } : {}),
            });
            purgedCount += res.purged;
            if (res.sealed > 0) someRetained = true;
            if (!res.nextCursor) break;
            cursor = res.nextCursor;
          }
        }
      }

      const appliedRecord: DeletionRelayAppliedRecord = {
        authorDid: verified.authorDid,
        requestId: payload.requestId,
        relayId,
        batchIndex: payload.batch.index,
        batchHash,
        purgedCount,
        someRetained,
        appliedAt: new Date(nowMs).toISOString(),
      };
      const saved = appliedRepo.put(dedupeKey, appliedRecord, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      return ok({
        accepted: true,
        purgedCount,
        someRetained,
      });
    },
  });

  const getDeletion = defineQuery({
    name: 'privacy.deletion.get',
    module: 'F10.S01.M04',
    capability: 'privacy.deletion.read',
    input: z.strictObject({
      requestId: uuidv7String().optional(),
    }),
    handler(ctx: QueryContext, input) {
      const repo = ctx.tx.repo(deletionRequestRepo);
      const found =
        input.requestId !== undefined
          ? repo.get(input.requestId)
          : collectAll(repo, { active: 'active' })[0] ??
            collectAll(repo).sort((a, b) => (a.data.requestedAt > b.data.requestedAt ? -1 : 1))[0];

      if (!found) return err(appError('NOT_FOUND'));

      const request = { ...stripSalt(found.data), revision: found.revision };
      return ok({
        request,
        blockers: found.data.blockers,
        relayStates: found.data.relays,
        counterpartyStates: found.data.counterparties,
      });
    },
  });

  const previewDeletion = defineQuery({
    name: 'privacy.deletion.preview',
    module: 'F10.S01.M04',
    capability: 'privacy.deletion.read',
    input: z.strictObject({}),
    async handler(ctx: QueryContext) {
      const principalDid = ctx.actor.kind === 'anonymous' ? ctx.tenantId : ctx.actor.id;
      const ports = options.deletionPorts ?? [];
      const plansRes = await gatherPlans(ports, {
        requestId: 'preview',
        did: principalDid,
        keepEvidence: true,
      });
      if (!plansRes.ok) return plansRes;

      const perModule = plansRes.value.map((plan) => ({
        moduleId: plan.moduleId,
        willDelete: [...plan.willDelete],
        willPseudonymize: [...plan.willPseudonymize],
        cannotRecall: plan.cannotRecall ? [...plan.cannotRecall] : [],
      }));

      return ok({
        perModule,
        relays: options.connectedRelays ? [...options.connectedRelays(ctx.tenantId)] : [],
        thisDeviceOnly: true as const,
        otherDeviceKeys: options.otherDeviceKeyCount ? options.otherDeviceKeyCount(ctx.tenantId) : 0,
        recoveryKitExists: options.recoveryKitExists ? options.recoveryKitExists(ctx.tenantId) : false,
      });
    },
  });

  const assertNotPending = defineQuery({
    name: 'privacy.deletion.assert_not_pending',
    module: 'F10.S01.M04',
    capability: 'privacy.deletion.guard',
    input: z.strictObject({
      capability: z.string().min(1).max(120),
    }),
    handler(ctx: QueryContext, input) {
      // V09: refuse publishing and new commitments while any deletion request is pending_grace, deferred, executing, or failed
      const active = collectAll(ctx.tx.repo(deletionRequestRepo), { active: 'active' })[0];
      if (active) {
        return err(
          deletionErrors.make('PRIVACY_DELETION_PENDING', {
            params: {
              requestId: active.id,
              graceEndsAt: active.data.graceEndsAt,
              capability: input.capability,
            },
          }),
        );
      }
      return ok({ ok: true as const });
    },
  });

  const ledgerCheck = defineQuery({
    name: 'privacy.deletion.ledger_check',
    module: 'F10.S01.M04',
    capability: 'privacy.deletion.ledger_check',
    input: z.strictObject({
      did: z.string().min(1).max(128),
    }),
    async handler(ctx: QueryContext, input) {
      const meta = ctx.tx.repo(deletionLedgerMetaRepo).get('residue_ledger_salt');
      if (!meta) return ok({ deleted: false });

      const ledgerKey = await deriveLedgerKey(meta.data.ledgerSalt, input.did);
      const entry = ctx.tx.repo(deletionLedgerRepo).get(ledgerKey);
      if (!entry) return ok({ deleted: false });

      if (Date.parse(entry.data.ledgerUntil) <= ctx.clock.now()) {
        return ok({ deleted: false });
      }
      return ok({
        deleted: true,
        ledgerUntil: entry.data.ledgerUntil,
      });
    },
  });

  const all: readonly AnyDefinition[] = [
    requestDeletion,
    cancelDeletion,
    relayApply,
    getDeletion,
    previewDeletion,
    assertNotPending,
    ledgerCheck,
  ];

  return {
    requestDeletion,
    cancelDeletion,
    relayApply,
    getDeletion,
    previewDeletion,
    assertNotPending,
    ledgerCheck,
    all,
  };
}
