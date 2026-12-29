import {
  appError,
  defineCommand,
  defineQuery,
  defineSubscriber,
  err,
  isTimestamp,
  ok,
  parseIso,
  z,
  type AppError,
  type CommandContext,
  type Id,
  type ReadScope,
  type Result,
  type Storage,
  type StoredRecord,
  type Tx,
} from '@classrup/kernel';
import { decodeBase64url, ed25519VerifyStrict, jcs, publicKeyFromDid, sha256Base64url } from '@classrup/security';
import {
  cleanPlainText,
  codePointLen,
  moneyWireSchema,
  UUID_ANY_RE,
  type StatementHandlerPort,
} from '../../payments/noncustodial/index.ts';
import type { DisputeOptions } from './ports.ts';
import {
  DEFAULT_DEAL_DISPOSITION,
  DISPUTE_CLASSIFICATION_MAP,
  DISPUTE_EVIDENCE_SCHEMA,
  DISPUTE_EXPORT_SECTION,
  DISPUTE_MEDIATOR_ACCEPT_SCHEMA,
  DISPUTE_MEDIATOR_SCHEMA,
  DISPUTE_OUTCOME_ACCEPT_SCHEMA,
  DISPUTE_OUTCOME_SCHEMA,
  DISPUTE_RESPONSE_SCHEMA,
  DISPUTE_SCHEMA,
  DISPUTE_SIGN_CONTEXT,
  DISPUTE_WITHDRAW_SCHEMA,
  DISPUTES_MODULE,
  EVIDENCE_WINDOW_MS,
  LAPSE_WINDOW_MS,
  MAX_ATTACHMENT_BYTES,
  MAX_CAPTION_CODE_POINTS,
  MAX_CASE_EVIDENCE_BYTES,
  MAX_CASES_PER_DAY,
  MAX_DESCRIPTION_CODE_POINTS,
  MAX_DISPUTE_INGEST_PER_HOUR_PER_PARTY,
  MAX_EVIDENCE_PER_HOUR_PER_PARTY,
  MAX_EVIDENCE_PER_PARTY,
  MAX_OUTCOME_ROUNDS,
  DISPUTE_MAX_QUARANTINE_BYTES,
  DISPUTE_MAX_QUARANTINE_ENTRIES,
  PROPOSAL_WINDOW_MS,
  RESPONSE_WINDOW_MS,
  canTransitionDispute,
  computeDisputeCid,
  disputeDeletionCompletedView,
  deriveDisputeCaseId,
  disputeCaseRepo,
  disputeContextRefSchema,
  disputeDispositionSchema,
  disputeEvidenceAddedEvent,
  disputeEvidenceKindSchema,
  disputeMediatorDirectoryEntrySchema,
  disputeMediatorDirectoryListingSchema,
  disputeOpenedEvent,
  disputeOutcomeProposedEvent,
  disputeOutcomeTypeSchema,
  disputeReasonSchema,
  disputeResolvedEvent,
  disputeRespondedEvent,
  disputeSecurityEnvelopeSchema,
  disputeServiceScopeSchema,
  disputeWithdrawnEvent,
  disputesErrors,
  paymentDisputedView,
  registerDisputeClassifications,
  servicesDisputeOpenedView,
  type DisputeCase,
  type DisputeDisposition,
  type DisputeEvidenceItem,
  type DisputeMediatorDirectoryListing,
  type DisputeOutcome,
  type DisputeResolution,
  type DisputeResponseRecord,
} from './schema.ts';

registerDisputeClassifications();

const ENCODER = new TextEncoder();
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const READ_PAGE_SIZE = 500;
const REF_CID_RE = /^(?:blob:)?sha256-[A-Za-z0-9_-]{43}$/;
const CID_RE = /^sha256-[A-Za-z0-9_-]{43}$/;

function byteLength(str: string): number {
  return ENCODER.encode(str).length;
}

export interface DisputeRuntimeState {
  readonly dailyOpenByActor: Map<string, number[]>;
  readonly evidenceHourByActor: Map<string, number[]>;
  readonly ingestHourByActor: Map<string, number[]>;
  readonly seenStatementCids: Set<string>;
  readonly quarantine: Array<{ readonly cid: string; readonly bytes: number; readonly reason: string; readonly storedAt: number }>;
  quarantineBytes: number;
  readonly draftClaims: Set<string>;
}

export function createDisputeRuntimeState(): DisputeRuntimeState {
  return {
    dailyOpenByActor: new Map(),
    evidenceHourByActor: new Map(),
    ingestHourByActor: new Map(),
    seenStatementCids: new Set(),
    quarantine: [],
    quarantineBytes: 0,
    draftClaims: new Set(),
  };
}

function checkWindow(map: Map<string, number[]>, key: string, nowMs: number, windowMs: number, max: number): boolean {
  const list = map.get(key) ?? [];
  map.set(key, list);
  const cutoff = nowMs - windowMs;
  while (list.length > 0 && list[0]! <= cutoff) list.shift();
  if (list.length >= max) return false;
  list.push(nowMs);
  return true;
}

function actorIdOf(ctx: { actor: { kind: string; id?: string } }): string | undefined {
  return ctx.actor.kind === 'user' || ctx.actor.kind === 'system' ? ctx.actor.id : undefined;
}

function partyDidsOf(c: DisputeCase): string[] {
  return c.parties.map((p) => p.did);
}

function isParty(c: DisputeCase, did: string): boolean {
  return c.parties.some((p) => p.did === did);
}

function isActiveMediator(c: DisputeCase, did: string): boolean {
  return c.mediator?.status === 'active' && c.mediator.did === did;
}

/** ERR-4: to anyone else the case is indistinguishable from a missing one. */
function mayKnow(c: DisputeCase, did: string): boolean {
  return isParty(c, did) || isActiveMediator(c, did);
}

function defaultDispositionFor(
  c: DisputeCase,
  resolution: DisputeResolution,
  outcome?: DisputeOutcome,
): DisputeDisposition | undefined {
  if (outcome?.disposition) return outcome.disposition;
  if (c.contextRef.type === 'deal' || c.contextRef.type === 'payment_claim') {
    const kind = DEFAULT_DEAL_DISPOSITION[resolution];
    return {
      kind,
      ...(resolution === 'refund_claimed' && outcome?.advisoryRefund ? { agreedAmount: outcome.advisoryRefund } : {}),
    };
  }
  return undefined;
}

function queryAllCases(
  scope: ReadScope,
  where?: { opener?: string; context?: string; idem?: string; status?: string },
): Result<StoredRecord<DisputeCase>[], AppError> {
  const out: StoredRecord<DisputeCase>[] = [];
  let cursor: string | undefined;
  for (;;) {
    const res = scope.repo(disputeCaseRepo).query({
      ...(where ? { where } : {}),
      limit: READ_PAGE_SIZE,
      ...(cursor ? { cursor } : {}),
    });
    if (!res.ok) return res;
    out.push(...res.value.items);
    if (!res.value.nextCursor) return ok(out);
    cursor = res.value.nextCursor;
  }
}

function findCasesByContext(scope: ReadScope, contextRef: { type: string; id: string }): readonly StoredRecord<DisputeCase>[] {
  const res = queryAllCases(scope, { context: `${contextRef.type}:${contextRef.id}` });
  return res.ok ? res.value : [];
}

function findCasesByIdem(scope: ReadScope, idempotencyRef: string): readonly StoredRecord<DisputeCase>[] {
  const res = queryAllCases(scope, { idem: idempotencyRef });
  return res.ok ? res.value : [];
}

function findAllOpenCases(scope: ReadScope): StoredRecord<DisputeCase>[] {
  const out: StoredRecord<DisputeCase>[] = [];
  for (const status of ['opened', 'evidence', 'mediation', 'outcome_proposed'] as const) {
    const res = queryAllCases(scope, { status });
    if (res.ok) out.push(...res.value);
  }
  return out;
}

function pseudonymizeDisputeCase(c: DisputeCase, did: string, pseudonym: string): { changed: boolean; updated: DisputeCase } {
  let changed = false;
  const replace = (v: string): string => {
    if (v === did) {
      changed = true;
      return pseudonym;
    }
    return v;
  };
  const openerId = replace(c.openerId);
  const respondentIds = c.respondentIds.map(replace);
  const parties = c.parties.map((p) => (p.did === did ? ((changed = true), { ...p, did: pseudonym }) : p));
  const responses = c.responses?.map((r) => (r.respondentId === did ? ((changed = true), { ...r, respondentId: pseudonym }) : r));
  const evidence = c.evidence.map((e) => (e.authorId === did ? ((changed = true), { ...e, authorId: pseudonym }) : e));
  const mediator = c.mediator
    ? {
        ...c.mediator,
        did: replace(c.mediator.did),
        ...(c.mediator.directoryEntry
          ? {
              directoryEntry: {
                ...c.mediator.directoryEntry,
                mediatorDid: replace(c.mediator.directoryEntry.mediatorDid),
              },
            }
          : {}),
        acceptedBy: c.mediator.acceptedBy.map(replace),
      }
    : undefined;
  const outcome = c.outcome
    ? {
        ...c.outcome,
        proposedBy: replace(c.outcome.proposedBy),
        acceptedBy: c.outcome.acceptedBy.map(replace),
        rejectedBy: c.outcome.rejectedBy.map(replace),
        ...(c.outcome.disposition
          ? {
              disposition: {
                ...c.outcome.disposition,
                ...(c.outcome.disposition.favouredDid !== undefined
                  ? { favouredDid: replace(c.outcome.disposition.favouredDid) }
                  : {}),
              },
            }
          : {}),
      }
    : undefined;
  const peerSync: DisputeCase['peerSync'] = {};
  for (const [k, v] of Object.entries(c.peerSync)) {
    if (k === did) {
      changed = true;
      peerSync[pseudonym] = v;
    } else {
      peerSync[k] = v;
    }
  }
  if (!changed) return { changed: false, updated: c };
  return {
    changed: true,
    updated: {
      ...c,
      openerId,
      respondentIds,
      parties,
      ...(responses !== undefined ? { responses } : {}),
      evidence,
      ...(mediator !== undefined ? { mediator } : {}),
      ...(outcome !== undefined ? { outcome } : {}),
      peerSync,
      revision: c.revision + 1,
    },
  };
}

function emitResolved(ctx: CommandContext, c: DisputeCase, resolution: DisputeResolution, outcome?: DisputeOutcome): void {
  const disposition = defaultDispositionFor(c, resolution, outcome);
  ctx.emit(disputeResolvedEvent, {
    aggregate: { type: 'commerce_dispute', id: c.id },
    revision: c.revision,
    payload: {
      caseId: c.id,
      caseCid: c.caseCid,
      contextRef: c.contextRef,
      contextCid: c.contextCid,
      openerId: c.openerId,
      respondentIds: c.respondentIds,
      parties: c.parties,
      resolution,
      ...(outcome ? { outcomeType: outcome.type } : {}),
      ...(outcome?.advisoryRefund ? { advisoryRefund: outcome.advisoryRefund } : {}),
      ...(disposition ? { disposition } : {}),
      acceptedBy: outcome ? outcome.acceptedBy : [],
      ...(outcome && resolution !== 'lapsed' ? { outcomeCid: outcome.outcomeCid } : {}),
    },
  });
}

function recordQuarantine(state: DisputeRuntimeState, cid: string, bytes: number, reason: string, nowMs: number, knownParty: boolean): boolean {
  while (
    state.quarantine.length > 0 &&
    (state.quarantine.length >= DISPUTE_MAX_QUARANTINE_ENTRIES || state.quarantineBytes + bytes > DISPUTE_MAX_QUARANTINE_BYTES)
  ) {
    if (!knownParty) return false;
    const evicted = state.quarantine.shift()!;
    state.quarantineBytes -= evicted.bytes;
  }
  if (state.quarantine.length >= DISPUTE_MAX_QUARANTINE_ENTRIES || state.quarantineBytes + bytes > DISPUTE_MAX_QUARANTINE_BYTES) {
    return false;
  }
  state.quarantine.push({ cid, bytes, reason, storedAt: nowMs });
  state.quarantineBytes += bytes;
  return true;
}

const openInput = z.strictObject({
  contextRef: disputeContextRefSchema,
  reason: disputeReasonSchema,
  description: z
    .string().max(4096)
    .min(1)
    .refine((s) => codePointLen(s) <= MAX_DESCRIPTION_CODE_POINTS, { message: 'DESCRIPTION_TOO_LONG' })
    .refine((s) => cleanPlainText(s), { message: 'DESCRIPTION_INVALID' }),
  serviceScope: disputeServiceScopeSchema.optional(),
  idempotencyRef: z.string().min(1).max(64).optional(),
});

const addEvidenceInput = z.strictObject({
  caseId: z.string().regex(UUID_ANY_RE),
  expectedRevision: z.int().min(1),
  kind: disputeEvidenceKindSchema,
  refCid: z.string().regex(REF_CID_RE),
  sha256: z.string().regex(CID_RE).optional(),
  sizeBytes: z.int().min(0).optional(),
  stripped: z.boolean().optional(),
  caption: z
    .string().max(4096)
    .refine((s) => codePointLen(s) <= MAX_CAPTION_CODE_POINTS, { message: 'CAPTION_TOO_LONG' })
    .refine((s) => cleanPlainText(s), { message: 'CAPTION_INVALID' })
    .optional(),
  sharedWithMediator: z.boolean().optional(),
});

const respondInput = z.strictObject({
  caseId: z.string().regex(UUID_ANY_RE),
  expectedRevision: z.int().min(1),
  response: z.enum(['accept_facts', 'contest', 'partial']),
  description: z
    .string().max(4096)
    .min(1)
    .refine((s) => codePointLen(s) <= MAX_DESCRIPTION_CODE_POINTS, { message: 'DESCRIPTION_TOO_LONG' })
    .refine((s) => cleanPlainText(s), { message: 'DESCRIPTION_INVALID' }),
});

const selectMediatorInput = z.strictObject({
  caseId: z.string().regex(UUID_ANY_RE),
  expectedRevision: z.int().min(1),
  mediatorDid: z.string().min(1).max(256),
  relayId: z.string().min(1).max(128),
  directoryEntry: disputeMediatorDirectoryEntrySchema.optional(),
});

const acceptMediatorInput = z.strictObject({
  caseId: z.string().regex(UUID_ANY_RE),
  expectedRevision: z.int().min(1),
});

const proposeOutcomeInput = z.strictObject({
  caseId: z.string().regex(UUID_ANY_RE),
  expectedRevision: z.int().min(1),
  type: disputeOutcomeTypeSchema,
  advisoryRefund: moneyWireSchema.optional(),
  disposition: disputeDispositionSchema.optional(),
  note: z
    .string().max(4096)
    .refine((s) => codePointLen(s) <= 500, { message: 'NOTE_TOO_LONG' })
    .refine((s) => cleanPlainText(s), { message: 'NOTE_INVALID' })
    .optional(),
});

const acceptOutcomeInput = z.strictObject({
  caseId: z.string().regex(UUID_ANY_RE),
  expectedRevision: z.int().min(1),
  accept: z.boolean(),
  outcomeCid: z.string().regex(CID_RE).optional(),
});

const withdrawInput = z.strictObject({
  caseId: z.string().regex(UUID_ANY_RE),
  expectedRevision: z.int().min(1),
});

const ingestInput = z.strictObject({
  caseId: z.string().regex(UUID_ANY_RE),
  statementType: z.string().min(1).max(128),
  authorId: z.string().min(1).max(256),
  payload: z.record(z.string().max(512), z.unknown()),
  envelope: disputeSecurityEnvelopeSchema.optional(),
  keyLink: z.record(z.string().max(512), z.unknown()).optional(),
});

const ingestStatementPayloadSchemas: Readonly<Record<string, z.ZodType>> = Object.freeze({
  [DISPUTE_SCHEMA]: z.strictObject({
    contextRef: disputeContextRefSchema,
    reason: disputeReasonSchema,
    description: z
      .string().max(4096)
      .min(1)
      .refine((s) => codePointLen(s) <= MAX_DESCRIPTION_CODE_POINTS, { message: 'DESCRIPTION_TOO_LONG' })
      .refine((s) => cleanPlainText(s), { message: 'DESCRIPTION_INVALID' }),
    serviceScope: disputeServiceScopeSchema.optional(),
  }),
  [DISPUTE_RESPONSE_SCHEMA]: z.strictObject({
    response: z.enum(['accept_facts', 'contest', 'partial']),
    description: z
      .string().max(4096)
      .min(1)
      .refine((s) => codePointLen(s) <= MAX_DESCRIPTION_CODE_POINTS, { message: 'DESCRIPTION_TOO_LONG' })
      .refine((s) => cleanPlainText(s), { message: 'DESCRIPTION_INVALID' }),
  }),
  [DISPUTE_EVIDENCE_SCHEMA]: z.strictObject({
    kind: disputeEvidenceKindSchema,
    refCid: z.string().regex(REF_CID_RE),
    sha256: z.string().regex(CID_RE).optional(),
    sizeBytes: z.int().min(0).optional(),
    stripped: z.boolean().optional(),
    caption: z
      .string().max(4096)
      .refine((s) => codePointLen(s) <= MAX_CAPTION_CODE_POINTS, { message: 'CAPTION_TOO_LONG' })
      .refine((s) => cleanPlainText(s), { message: 'CAPTION_INVALID' })
      .optional(),
    sharedWithMediator: z.boolean().optional(),
  }),
  [DISPUTE_MEDIATOR_SCHEMA]: z.strictObject({
    mediatorDid: z.string().min(1).max(256),
    relayId: z.string().min(1).max(128),
    directoryEntry: disputeMediatorDirectoryEntrySchema.optional(),
  }),
  [DISPUTE_MEDIATOR_ACCEPT_SCHEMA]: z.strictObject({
    mediatorDid: z.string().min(1).max(256).optional(),
  }),
  [DISPUTE_OUTCOME_SCHEMA]: z.strictObject({
    type: disputeOutcomeTypeSchema,
    advisoryRefund: moneyWireSchema.optional(),
    disposition: disputeDispositionSchema.optional(),
    note: z
      .string().max(4096)
      .refine((s) => codePointLen(s) <= 500, { message: 'NOTE_TOO_LONG' })
      .refine((s) => cleanPlainText(s), { message: 'NOTE_INVALID' })
      .optional(),
  }),
  [DISPUTE_OUTCOME_ACCEPT_SCHEMA]: z.strictObject({
    accept: z.boolean(),
    outcomeCid: z.string().regex(CID_RE).optional(),
  }),
  [DISPUTE_WITHDRAW_SCHEMA]: z.strictObject({}),
});

export function disputesDefinitions(opts: DisputeOptions, sharedState?: DisputeRuntimeState) {
  const state = sharedState ?? createDisputeRuntimeState();

  const openCommand = defineCommand({
    name: 'commerce.dispute.open',
    module: DISPUTES_MODULE,
    capability: 'commerce.dispute.open',
    input: openInput,
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    handler(ctx, input) {
      const actorId = actorIdOf(ctx);
      if (!actorId) return err(appError('UNAUTHENTICATED'));

      // V16: serviceScope allowed ONLY for booking contexts
      if (input.serviceScope && input.contextRef.type !== 'booking') {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'serviceScope', code: 'BOOKING_ONLY' }] }));
      }

      // Repeat open with same idempotencyRef scoped to (actorId, contextRef) returns existing case
      if (input.idempotencyRef) {
        const match = findCasesByIdem(ctx.tx, input.idempotencyRef).find(
          (r) =>
            r.data.openerId === actorId &&
            r.data.contextRef.type === input.contextRef.type &&
            r.data.contextRef.id === input.contextRef.id,
        );
        if (match) {
          const c = match.data;
          return ok({ caseId: c.id, revision: c.revision, caseCid: c.caseCid, parties: c.parties, deadlines: c.deadlines, peerSync: c.peerSync });
        }
      }

      // V01: registered context type + resolve includes actor (never refused with BLOCKED_PARTY)
      if (!opts.contextPort.types.includes(input.contextRef.type)) {
        return err(disputesErrors.make('COMMERCE_DISPUTE_CONTEXT_INVALID', { params: { reason: 'unregistered_type' } }));
      }
      const resolved = opts.contextPort.resolve(input.contextRef);
      if (!resolved || !resolved.parties.some((p) => p.did === actorId)) {
        return err(disputesErrors.make('COMMERCE_DISPUTE_CONTEXT_INVALID', { params: { reason: 'not_party' } }));
      }
      const respondentIds = resolved.parties.filter((p) => p.did !== actorId).map((p) => p.did);
      if (respondentIds.length < 1 || respondentIds.length > 19) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'respondents', code: 'OUT_OF_RANGE' }] }));
      }

      // V03: at most one non-terminal case per (contextRef, openerId)
      const existing = findCasesByContext(ctx.tx, input.contextRef);
      if (existing.some((r) => r.data.openerId === actorId && r.data.status !== 'resolved' && r.data.status !== 'withdrawn')) {
        return err(disputesErrors.make('COMMERCE_DISPUTE_DUPLICATE'));
      }

      const nowMs = ctx.clock.now();
      if (!checkWindow(state.dailyOpenByActor, actorId, nowMs, DAY_MS, MAX_CASES_PER_DAY)) {
        return err(appError('RATE_LIMITED'));
      }

      const nowIso = ctx.clock.iso();
      const openedSeq = existing.filter((r) => r.data.openerId === actorId).length + 1;
      const caseId = deriveDisputeCaseId(input.contextRef, actorId, openedSeq);
      const caseCid = computeDisputeCid({
        type: DISPUTE_SCHEMA,
        contextRef: input.contextRef,
        contextCid: resolved.contextCid,
        openerId: actorId,
        reason: input.reason,
        description: input.description,
        ...(input.serviceScope ? { serviceScope: input.serviceScope } : {}),
      });
      const deadlines = {
        responseBy: new Date(nowMs + RESPONSE_WINDOW_MS).toISOString(),
        evidenceBy: new Date(nowMs + EVIDENCE_WINDOW_MS).toISOString(),
        proposalBy: new Date(nowMs + PROPOSAL_WINDOW_MS).toISOString(),
        lapseAt: new Date(nowMs + LAPSE_WINDOW_MS).toISOString(),
      };
      const peerSync: DisputeCase['peerSync'] = {};
      for (const did of respondentIds) peerSync[did] = 'prepared';

      const disputeCase: DisputeCase = {
        id: caseId,
        vaultId: opts.vaultId as Id<string>,
        contextRef: input.contextRef,
        contextCid: resolved.contextCid,
        parties: [...resolved.parties],
        openerId: actorId,
        respondentIds,
        reason: input.reason,
        ...(input.serviceScope ? { serviceScope: input.serviceScope } : {}),
        ...(input.idempotencyRef ? { idempotencyRef: input.idempotencyRef } : {}),
        description: input.description,
        evidence: [],
        round: 1,
        noResponseReceivedHere: false,
        hiddenFromBlocked: 0,
        status: 'opened',
        deadlines,
        caseCid,
        forkDetected: false,
        peerSync,
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const put = ctx.tx.repo(disputeCaseRepo).put(caseId, disputeCase, { expectedRevision: 0 });
      if (!put.ok) return put;

      ctx.emit(disputeOpenedEvent, {
        aggregate: { type: 'commerce_dispute', id: caseId },
        revision: 1,
        payload: {
          caseId,
          caseCid,
          contextRef: disputeCase.contextRef,
          contextCid: disputeCase.contextCid,
          openerId: actorId,
          respondentIds,
          parties: disputeCase.parties,
          reason: disputeCase.reason,
          ...(disputeCase.serviceScope ? { serviceScope: disputeCase.serviceScope } : {}),
          ...(disputeCase.idempotencyRef ? { idempotencyRef: disputeCase.idempotencyRef } : {}),
        },
      });
      return ok({ caseId, revision: 1, caseCid, parties: disputeCase.parties, deadlines, peerSync });
    },
  });

  const addEvidenceCommand = defineCommand({
    name: 'commerce.dispute.add_evidence',
    module: DISPUTES_MODULE,
    capability: 'commerce.dispute.add_evidence',
    input: addEvidenceInput,
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    handler(ctx, input) {
      const actorId = actorIdOf(ctx);
      if (!actorId) return err(appError('UNAUTHENTICATED'));
      const rec = ctx.tx.repo(disputeCaseRepo).get(input.caseId);
      if (!rec || !mayKnow(rec.data, actorId)) return err(appError('NOT_FOUND'));
      const c = rec.data;
      if (c.forkDetected) return err(disputesErrors.make('COMMERCE_DISPUTE_FORK'));
      if (c.status === 'resolved' || c.status === 'withdrawn') return err(appError('CONFLICT_STATE'));
      if (ctx.clock.now() >= parseIso(c.deadlines.lapseAt)) return err(appError('CONFLICT_STATE'));
      if (c.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: c.revision } }));

      // V14: attachments must be stripped before encryption
      if (input.kind === 'attachment' && input.stripped !== true) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'stripped', code: 'METADATA_NOT_STRIPPED' }] }));
      }
      if (input.kind === 'attachment' && input.sizeBytes === undefined) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'sizeBytes', code: 'REQUIRED' }] }));
      }
      const sizeBytes = input.sizeBytes ?? 0;
      if (input.kind === 'attachment' && sizeBytes > MAX_ATTACHMENT_BYTES) {
        return err(disputesErrors.make('COMMERCE_DISPUTE_EVIDENCE_LIMIT', { params: { reason: 'attachment_too_large' } }));
      }
      const partyCount = c.evidence.filter((e) => e.authorId === actorId).length;
      if (partyCount >= MAX_EVIDENCE_PER_PARTY) {
        return err(disputesErrors.make('COMMERCE_DISPUTE_EVIDENCE_LIMIT', { params: { reason: 'per_party_limit' } }));
      }
      const totalBytes = c.evidence.reduce((sum, e) => sum + (e.sizeBytes ?? 0), 0);
      if (totalBytes + sizeBytes > MAX_CASE_EVIDENCE_BYTES) {
        return err(disputesErrors.make('COMMERCE_DISPUTE_EVIDENCE_LIMIT', { params: { reason: 'case_size_limit' } }));
      }
      if (!checkWindow(state.evidenceHourByActor, actorId, ctx.clock.now(), HOUR_MS, MAX_EVIDENCE_PER_HOUR_PER_PARTY)) {
        return err(appError('RATE_LIMITED'));
      }

      const evidenceId = ctx.ids.next();
      const item: DisputeEvidenceItem = {
        id: evidenceId,
        authorId: actorId,
        kind: input.kind,
        refCid: input.refCid,
        ...(input.sha256 ? { sha256: input.sha256 } : {}),
        ...(input.sizeBytes !== undefined ? { sizeBytes: input.sizeBytes } : {}),
        stripped: input.stripped ?? (input.kind !== 'attachment'),
        ...(input.caption ? { caption: input.caption } : {}),
        sharedWithMediator: c.mediator?.status === 'active' ? (input.sharedWithMediator ?? false) : false,
      };
      const updated: DisputeCase = {
        ...c,
        evidence: [...c.evidence, item],
        revision: c.revision + 1,
        updatedAt: ctx.clock.iso(),
      };
      const put = ctx.tx.repo(disputeCaseRepo).put(c.id, updated, { expectedRevision: rec.revision });
      if (!put.ok) return put;

      ctx.emit(disputeEvidenceAddedEvent, {
        aggregate: { type: 'commerce_dispute', id: c.id },
        revision: updated.revision,
        payload: {
          caseId: c.id,
          contextRef: c.contextRef,
          evidenceId,
          authorId: actorId,
          kind: item.kind,
          openerId: c.openerId,
          respondentIds: c.respondentIds,
          parties: c.parties,
        },
      });
      return ok({ caseId: c.id, revision: updated.revision, evidenceId, peerSync: updated.peerSync });
    },
  });

  const respondCommand = defineCommand({
    name: 'commerce.dispute.respond',
    module: DISPUTES_MODULE,
    capability: 'commerce.dispute.respond',
    input: respondInput,
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    handler(ctx, input) {
      const actorId = actorIdOf(ctx);
      if (!actorId) return err(appError('UNAUTHENTICATED'));
      const rec = ctx.tx.repo(disputeCaseRepo).get(input.caseId);
      if (!rec || !mayKnow(rec.data, actorId)) return err(appError('NOT_FOUND'));
      const c = rec.data;
      if (c.forkDetected) return err(disputesErrors.make('COMMERCE_DISPUTE_FORK'));
      if (c.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: c.revision } }));
      if (!c.respondentIds.includes(actorId)) return err(appError('FORBIDDEN'));
      if (c.status !== 'opened' && c.status !== 'evidence') return err(appError('CONFLICT_STATE'));
      if (ctx.clock.now() >= parseIso(c.deadlines.lapseAt)) return err(appError('CONFLICT_STATE'));

      const nowIso = ctx.clock.iso();
      const entry: DisputeResponseRecord = {
        respondentId: actorId,
        response: input.response,
        description: input.description,
        respondedAt: nowIso,
      };
      const priorResponses = (c.responses ?? []).filter((r) => r.respondentId !== actorId);
      const updated: DisputeCase = {
        ...c,
        responses: [...priorResponses, entry],
        noResponseReceivedHere: false,
        status: 'evidence',
        revision: c.revision + 1,
        updatedAt: nowIso,
      };
      const put = ctx.tx.repo(disputeCaseRepo).put(c.id, updated, { expectedRevision: rec.revision });
      if (!put.ok) return put;

      ctx.emit(disputeRespondedEvent, {
        aggregate: { type: 'commerce_dispute', id: c.id },
        revision: updated.revision,
        payload: {
          caseId: c.id,
          contextRef: c.contextRef,
          respondentId: actorId,
          response: input.response,
          openerId: c.openerId,
          respondentIds: c.respondentIds,
          parties: c.parties,
        },
      });
      return ok({ caseId: c.id, revision: updated.revision, status: updated.status });
    },
  });

  const selectMediatorCommand = defineCommand({
    name: 'commerce.dispute.select_mediator',
    module: DISPUTES_MODULE,
    capability: 'commerce.dispute.select_mediator',
    input: selectMediatorInput,
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    handler(ctx, input) {
      const actorId = actorIdOf(ctx);
      if (!actorId) return err(appError('UNAUTHENTICATED'));
      const rec = ctx.tx.repo(disputeCaseRepo).get(input.caseId);
      if (!rec || !mayKnow(rec.data, actorId)) return err(appError('NOT_FOUND'));
      const c = rec.data;
      if (c.forkDetected) return err(disputesErrors.make('COMMERCE_DISPUTE_FORK'));
      if (c.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: c.revision } }));
      if (!isParty(c, actorId)) return err(appError('FORBIDDEN'));
      if (c.status !== 'opened' && c.status !== 'evidence') return err(appError('CONFLICT_STATE'));
      if (ctx.clock.now() >= parseIso(c.deadlines.lapseAt)) return err(appError('CONFLICT_STATE'));
      if (isParty(c, input.mediatorDid)) {
        return err(disputesErrors.make('COMMERCE_DISPUTE_MEDIATOR_UNAVAILABLE', { params: { reason: 'mediator_is_party' } }));
      }

      const entryValid =
        input.directoryEntry !== undefined &&
        input.directoryEntry.mediatorDid === input.mediatorDid &&
        input.directoryEntry.relayId === input.relayId &&
        (opts.mediatorDirectory?.verifyEntry(input.directoryEntry) ?? false);
      const trust = entryValid ? ('relay_verified' as const) : ('self_declared' as const);
      const updated: DisputeCase = {
        ...c,
        mediator: {
          did: input.mediatorDid,
          relayId: input.relayId,
          ...(input.directoryEntry ? { directoryEntry: input.directoryEntry } : {}),
          trust,
          acceptedBy: [actorId],
          status: 'proposed',
        },
        revision: c.revision + 1,
        updatedAt: ctx.clock.iso(),
      };
      const put = ctx.tx.repo(disputeCaseRepo).put(c.id, updated, { expectedRevision: rec.revision });
      if (!put.ok) return put;
      return ok({ caseId: c.id, revision: updated.revision, mediatorStatus: 'proposed', trust, acceptedBy: [actorId] });
    },
  });

  const acceptMediatorCommand = defineCommand({
    name: 'commerce.dispute.accept_mediator',
    module: DISPUTES_MODULE,
    capability: 'commerce.dispute.accept_mediator',
    input: acceptMediatorInput,
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    handler(ctx, input) {
      const actorId = actorIdOf(ctx);
      if (!actorId) return err(appError('UNAUTHENTICATED'));
      const rec = ctx.tx.repo(disputeCaseRepo).get(input.caseId);
      if (!rec || !mayKnow(rec.data, actorId)) return err(appError('NOT_FOUND'));
      const c = rec.data;
      if (c.forkDetected) return err(disputesErrors.make('COMMERCE_DISPUTE_FORK'));
      if (c.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: c.revision } }));
      if (!isParty(c, actorId)) return err(appError('FORBIDDEN'));
      if (!c.mediator || c.mediator.status !== 'proposed') return err(appError('CONFLICT_STATE'));
      if (ctx.clock.now() >= parseIso(c.deadlines.lapseAt)) return err(appError('CONFLICT_STATE'));

      const acceptedBy = [...new Set([...c.mediator.acceptedBy, actorId])];
      const allAccepted = partyDidsOf(c).every((did) => acceptedBy.includes(did));
      const mediatorStatus = allAccepted ? ('active' as const) : ('proposed' as const);
      const nextStatus = allAccepted ? ('mediation' as const) : c.status;
      const updated: DisputeCase = {
        ...c,
        status: nextStatus,
        mediator: { ...c.mediator, acceptedBy, status: mediatorStatus },
        revision: c.revision + 1,
        updatedAt: ctx.clock.iso(),
      };
      const put = ctx.tx.repo(disputeCaseRepo).put(c.id, updated, { expectedRevision: rec.revision });
      if (!put.ok) return put;
      return ok({ caseId: c.id, revision: updated.revision, status: nextStatus, acceptedBy, mediatorStatus });
    },
  });

  const proposeOutcomeCommand = defineCommand({
    name: 'commerce.dispute.propose_outcome',
    module: DISPUTES_MODULE,
    capability: 'commerce.dispute.propose_outcome',
    input: proposeOutcomeInput,
    output: z.strictObject({
      caseId: z.string().max(512),
      revision: z.int().min(1),
      status: z.string().max(256),
      resolution: z.string().max(4096).optional(),
      round: z.int().min(1),
      proposalBy: z.string().max(512).optional(),
      requiresAcceptanceBy: z.array(z.string().max(512)).max(100),
    }),
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    handler(ctx, input) {
      const actorId = actorIdOf(ctx);
      if (!actorId) return err(appError('UNAUTHENTICATED'));
      const rec = ctx.tx.repo(disputeCaseRepo).get(input.caseId);
      if (!rec || !mayKnow(rec.data, actorId)) return err(appError('NOT_FOUND'));
      const c = rec.data;
      if (c.forkDetected) return err(disputesErrors.make('COMMERCE_DISPUTE_FORK'));
      if (c.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: c.revision } }));
      const party = isParty(c, actorId);
      const activeMed = isActiveMediator(c, actorId);
      if (!canTransitionDispute(c.status, 'outcome_proposed')) {
        return err(appError('CONFLICT_STATE'));
      }
      if (ctx.clock.now() >= parseIso(c.deadlines.lapseAt)) return err(appError('CONFLICT_STATE'));
      if (c.round > MAX_OUTCOME_ROUNDS) return err(appError('CONFLICT_STATE'));

      const isMediatorOnlyType = input.type === 'no_fault_close' || input.type === 'enforcement_referral';
      if (isMediatorOnlyType && !activeMed) {
        return err(appError('FORBIDDEN'));
      }

      // V08: advisoryRefund allowed ONLY with refund_claimed and known currency
      if (input.advisoryRefund) {
        if (input.type !== 'refund_claimed') return err(disputesErrors.make('COMMERCE_DISPUTE_OUTCOME_INVALID'));
        if (opts.currencyPort && !opts.currencyPort.isKnownCurrency(input.advisoryRefund.currency)) {
          return err(disputesErrors.make('COMMERCE_DISPUTE_OUTCOME_INVALID'));
        }
      }
      // V13: disposition validation
      if (input.disposition) {
        if (input.disposition.favouredDid && !isParty(c, input.disposition.favouredDid)) {
          return err(disputesErrors.make('COMMERCE_DISPUTE_OUTCOME_INVALID'));
        }
        if (input.disposition.agreedAmount) {
          if (input.disposition.kind !== 'settled') return err(disputesErrors.make('COMMERCE_DISPUTE_OUTCOME_INVALID'));
          if (opts.currencyPort && !opts.currencyPort.isKnownCurrency(input.disposition.agreedAmount.currency)) {
            return err(disputesErrors.make('COMMERCE_DISPUTE_OUTCOME_INVALID'));
          }
        }
      }

      const outcomeCid = computeDisputeCid({
        type: DISPUTE_OUTCOME_SCHEMA,
        caseId: c.id,
        outcomeType: input.type,
        proposedBy: actorId,
        round: c.round,
        ...(input.advisoryRefund !== undefined ? { advisoryRefund: input.advisoryRefund } : {}),
        ...(input.disposition !== undefined ? { disposition: input.disposition } : {}),
        ...(input.note !== undefined ? { note: input.note } : {}),
      });

      if (activeMed && isMediatorOnlyType) {
        if (c.mediator?.trust !== 'relay_verified') {
          return err(disputesErrors.make('COMMERCE_DISPUTE_MEDIATOR_UNVERIFIED'));
        }
        const outcome: DisputeOutcome = {
          type: input.type,
          proposedBy: actorId,
          ...(input.advisoryRefund ? { advisoryRefund: input.advisoryRefund } : {}),
          ...(input.disposition ? { disposition: input.disposition } : {}),
          ...(input.note ? { note: input.note } : {}),
          acceptedBy: [actorId],
          rejectedBy: [],
          outcomeCid,
        };
        const updated: DisputeCase = {
          ...c,
          status: 'resolved',
          resolution: input.type,
          outcome,
          revision: c.revision + 1,
          updatedAt: ctx.clock.iso(),
        };
        const put = ctx.tx.repo(disputeCaseRepo).put(c.id, updated, { expectedRevision: rec.revision });
        if (!put.ok) return put;
        emitResolved(ctx, updated, input.type, outcome);
        return ok({ caseId: c.id, revision: updated.revision, status: 'resolved', resolution: input.type, round: c.round, requiresAcceptanceBy: [] });
      }

      if (!canTransitionDispute(c.status, 'outcome_proposed')) return err(appError('CONFLICT_STATE'));
      const proposalBy = new Date(ctx.clock.now() + PROPOSAL_WINDOW_MS).toISOString();
      const outcome: DisputeOutcome = {
        type: input.type,
        proposedBy: actorId,
        ...(input.advisoryRefund ? { advisoryRefund: input.advisoryRefund } : {}),
        ...(input.disposition ? { disposition: input.disposition } : {}),
        ...(input.note ? { note: input.note } : {}),
        acceptedBy: party ? [actorId] : [],
        rejectedBy: [],
        outcomeCid,
      };
      const updated: DisputeCase = {
        ...c,
        status: 'outcome_proposed',
        outcome,
        deadlines: { ...c.deadlines, proposalBy },
        revision: c.revision + 1,
        updatedAt: ctx.clock.iso(),
      };
      const put = ctx.tx.repo(disputeCaseRepo).put(c.id, updated, { expectedRevision: rec.revision });
      if (!put.ok) return put;

      ctx.emit(disputeOutcomeProposedEvent, {
        aggregate: { type: 'commerce_dispute', id: c.id },
        revision: updated.revision,
        payload: {
          caseId: c.id,
          contextRef: c.contextRef,
          openerId: c.openerId,
          respondentIds: c.respondentIds,
          parties: c.parties,
          outcomeType: input.type,
          ...(input.disposition ? { disposition: input.disposition } : {}),
          proposedBy: actorId,
          round: c.round,
          proposalBy,
        },
      });
      return ok({ caseId: c.id, revision: updated.revision, status: 'outcome_proposed', round: c.round, proposalBy, requiresAcceptanceBy: partyDidsOf(c) });
    },
  });

  const acceptOutcomeCommand = defineCommand({
    name: 'commerce.dispute.accept_outcome',
    module: DISPUTES_MODULE,
    capability: 'commerce.dispute.accept_outcome',
    input: acceptOutcomeInput,
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    handler(ctx, input) {
      const actorId = actorIdOf(ctx);
      if (!actorId) return err(appError('UNAUTHENTICATED'));
      const rec = ctx.tx.repo(disputeCaseRepo).get(input.caseId);
      if (!rec || !mayKnow(rec.data, actorId)) return err(appError('NOT_FOUND'));
      const c = rec.data;
      if (c.forkDetected) return err(disputesErrors.make('COMMERCE_DISPUTE_FORK'));
      if (c.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: c.revision } }));
      if (!isParty(c, actorId)) return err(appError('FORBIDDEN'));
      if (c.status !== 'outcome_proposed' || !c.outcome) return err(appError('CONFLICT_STATE'));
      const nowMs = ctx.clock.now();
      if (nowMs >= parseIso(c.deadlines.lapseAt) || nowMs >= parseIso(c.deadlines.proposalBy)) {
        return err(appError('CONFLICT_STATE'));
      }

      // Fork detection: return ok(...) so the transaction commits forkDetected=true instead of rolling back
      if (input.accept && input.outcomeCid && input.outcomeCid !== c.outcome.outcomeCid) {
        const frozen: DisputeCase = { ...c, forkDetected: true, revision: c.revision + 1, updatedAt: ctx.clock.iso() };
        const put = ctx.tx.repo(disputeCaseRepo).put(c.id, frozen, { expectedRevision: rec.revision });
        if (!put.ok) return put;
        return ok({
          caseId: c.id,
          revision: frozen.revision,
          status: frozen.status,
          outcome: 'fork_detected' as const,
          forkDetected: true,
          reason: 'COMMERCE_DISPUTE_FORK',
        });
      }

      if (!input.accept) {
        const updated: DisputeCase = {
          ...c,
          status: 'evidence',
          outcome: { ...c.outcome, rejectedBy: [...new Set([...c.outcome.rejectedBy, actorId])] },
          round: c.round + 1,
          revision: c.revision + 1,
          updatedAt: ctx.clock.iso(),
        };
        const put = ctx.tx.repo(disputeCaseRepo).put(c.id, updated, { expectedRevision: rec.revision });
        if (!put.ok) return put;
        return ok({ caseId: c.id, revision: updated.revision, status: 'evidence' });
      }

      const acceptedBy = [...new Set([...c.outcome.acceptedBy, actorId])];
      const allAccepted = partyDidsOf(c).every((did) => acceptedBy.includes(did));
      const outcome: DisputeOutcome = { ...c.outcome, acceptedBy };
      if (allAccepted) {
        const updated: DisputeCase = {
          ...c,
          status: 'resolved',
          resolution: outcome.type,
          outcome,
          revision: c.revision + 1,
          updatedAt: ctx.clock.iso(),
        };
        const put = ctx.tx.repo(disputeCaseRepo).put(c.id, updated, { expectedRevision: rec.revision });
        if (!put.ok) return put;
        emitResolved(ctx, updated, outcome.type, outcome);
        return ok({ caseId: c.id, revision: updated.revision, status: 'resolved', resolution: outcome.type });
      }

      const updated: DisputeCase = { ...c, outcome, revision: c.revision + 1, updatedAt: ctx.clock.iso() };
      const put = ctx.tx.repo(disputeCaseRepo).put(c.id, updated, { expectedRevision: rec.revision });
      if (!put.ok) return put;
      return ok({ caseId: c.id, revision: updated.revision, status: 'outcome_proposed' });
    },
  });

  const withdrawCommand = defineCommand({
    name: 'commerce.dispute.withdraw',
    module: DISPUTES_MODULE,
    capability: 'commerce.dispute.withdraw',
    input: withdrawInput,
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    handler(ctx, input) {
      const actorId = actorIdOf(ctx);
      if (!actorId) return err(appError('UNAUTHENTICATED'));
      const rec = ctx.tx.repo(disputeCaseRepo).get(input.caseId);
      if (!rec || !mayKnow(rec.data, actorId)) return err(appError('NOT_FOUND'));
      const c = rec.data;
      if (c.forkDetected) return err(disputesErrors.make('COMMERCE_DISPUTE_FORK'));
      if (c.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: c.revision } }));
      if (c.openerId !== actorId) return err(appError('FORBIDDEN'));
      if (!canTransitionDispute(c.status, 'withdrawn')) return err(appError('CONFLICT_STATE'));

      const updated: DisputeCase = { ...c, status: 'withdrawn', revision: c.revision + 1, updatedAt: ctx.clock.iso() };
      const put = ctx.tx.repo(disputeCaseRepo).put(c.id, updated, { expectedRevision: rec.revision });
      if (!put.ok) return put;

      ctx.emit(disputeWithdrawnEvent, {
        aggregate: { type: 'commerce_dispute', id: c.id },
        revision: updated.revision,
        payload: {
          caseId: c.id,
          caseCid: c.caseCid,
          contextRef: c.contextRef,
          openerId: c.openerId,
          respondentIds: c.respondentIds,
          parties: c.parties,
        },
      });
      return ok({ caseId: c.id, revision: updated.revision, status: 'withdrawn' });
    },
  });

  const ingestCommand = defineCommand({
    name: 'commerce.dispute.ingest',
    module: DISPUTES_MODULE,
    capability: 'commerce.dispute.ingest',
    input: ingestInput,
    output: z.strictObject({
      outcome: z.enum(['applied', 'stored_blocked', 'buffered', 'quarantined', 'duplicate', 'dropped']),
      reason: z.string().max(4096).optional(),
    }),
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    async handler(ctx, input) {
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const inputBytes = byteLength(JSON.stringify(input));
      const rec = ctx.tx.repo(disputeCaseRepo).get(input.caseId);
      const cid = computeDisputeCid({
        caseId: input.caseId,
        statementType: input.statementType,
        authorId: input.authorId,
        payload: input.payload,
        ...(input.envelope ? { envelope: input.envelope } : {}),
      });
      if (!rec) {
        recordQuarantine(state, cid, inputBytes, 'context_unknown', nowMs, false);
        return ok({ outcome: 'quarantined' as const, reason: 'context_unknown' });
      }
      const c = rec.data;
      if (c.forkDetected) return err(disputesErrors.make('COMMERCE_DISPUTE_FORK'));

      // Deduplicate by statement CID before rate limits or side effects
      const seenKey = `${c.id}:${cid}`;
      if (state.seenStatementCids.has(seenKey)) {
        return ok({ outcome: 'duplicate' as const });
      }

      // Validate payload against strict schema for statementType
      const payloadSchema = Object.hasOwn(ingestStatementPayloadSchemas, input.statementType)
        ? ingestStatementPayloadSchemas[input.statementType]
        : undefined;
      if (!payloadSchema) {
        recordQuarantine(state, cid, inputBytes, 'unknown_statement_type', nowMs, isParty(c, input.authorId));
        return err(disputesErrors.make('COMMERCE_DISPUTE_STATEMENT_INVALID', { params: { reason: 'unknown_statement_type' } }));
      }
      const parsedPayload = payloadSchema.safeParse(input.payload);
      if (!parsedPayload.success) {
        recordQuarantine(state, cid, inputBytes, 'invalid_payload', nowMs, isParty(c, input.authorId));
        return err(disputesErrors.make('COMMERCE_DISPUTE_STATEMENT_INVALID', { params: { reason: 'invalid_payload' } }));
      }

      if (!isParty(c, input.authorId) && !isActiveMediator(c, input.authorId)) {
        recordQuarantine(state, cid, inputBytes, 'signer_not_party', nowMs, false);
        return err(disputesErrors.make('COMMERCE_DISPUTE_STATEMENT_INVALID', { params: { reason: 'signer_not_party' } }));
      }

      // Rate limit per party/hour
      if (!checkWindow(state.ingestHourByActor, input.authorId, nowMs, HOUR_MS, MAX_DISPUTE_INGEST_PER_HOUR_PER_PARTY)) {
        recordQuarantine(state, cid, inputBytes, 'rate_limited', nowMs, true);
        return ok({ outcome: 'quarantined' as const, reason: 'rate_limited' });
      }

      // Fail closed when unsigned; verify signed envelope when provided
      if (!input.envelope) {
        recordQuarantine(state, cid, inputBytes, 'unsigned_statement', nowMs, true);
        return err(disputesErrors.make('COMMERCE_DISPUTE_STATEMENT_INVALID', { params: { reason: 'unsigned_statement' } }));
      }
      if (input.envelope.ctx !== DISPUTE_SIGN_CONTEXT) {
        recordQuarantine(state, cid, inputBytes, 'context_mismatch', nowMs, true);
        return err(disputesErrors.make('COMMERCE_DISPUTE_STATEMENT_INVALID', { params: { reason: 'context_mismatch' } }));
      }
      if (opts.keyStatus?.isRevoked?.(input.envelope.kid)) {
        recordQuarantine(state, cid, inputBytes, 'key_revoked', nowMs, true);
        return err(disputesErrors.make('COMMERCE_DISPUTE_STATEMENT_INVALID', { params: { reason: 'key_revoked' } }));
      }
      // `authorId` is not part of the signed header. The key counts for it only through a verified device link, or
      // when it is the author's own did:key; a key registry alone does not say whose key `kid` is.
      let pubKey: Uint8Array | undefined;
      if (opts.deviceLinkVerifier) {
        const linkRes = opts.deviceLinkVerifier.verifyLink({
          signerId: input.authorId,
          signingKeyId: input.envelope.kid,
          ...(input.keyLink ? { keyLink: input.keyLink } : {}),
        });
        if (!linkRes.verified) {
          recordQuarantine(state, cid, inputBytes, linkRes.reason ?? 'party_unbound', nowMs, true);
          return err(disputesErrors.make('COMMERCE_DISPUTE_STATEMENT_INVALID', { params: { reason: linkRes.reason ?? 'party_unbound' } }));
        }
        pubKey = linkRes.publicKey ?? opts.keyStatus?.getPublicKey?.(input.envelope.kid);
      } else if (input.envelope.kid === input.authorId) {
        try { pubKey = publicKeyFromDid(input.authorId); } catch { pubKey = undefined; }
      } else {
        recordQuarantine(state, cid, inputBytes, 'party_unbound', nowMs, true);
        return err(disputesErrors.make('COMMERCE_DISPUTE_STATEMENT_INVALID', { params: { reason: 'party_unbound' } }));
      }
      if (!pubKey) {
        recordQuarantine(state, cid, inputBytes, 'unverified_signer', nowMs, true);
        return err(disputesErrors.make('COMMERCE_DISPUTE_STATEMENT_INVALID', { params: { reason: 'unverified_signer' } }));
      }
      const expectedPayloadHash = `sha256-${sha256Base64url(ENCODER.encode(jcs(input.payload)))}`;
      if (input.envelope.payloadHash !== expectedPayloadHash) {
        recordQuarantine(state, cid, inputBytes, 'payload_hash_mismatch', nowMs, true);
        return err(disputesErrors.make('COMMERCE_DISPUTE_STATEMENT_INVALID', { params: { reason: 'payload_hash_mismatch' } }));
      }
      if (input.envelope.payload !== undefined) {
        const inlineHash = `sha256-${sha256Base64url(ENCODER.encode(jcs(input.envelope.payload)))}`;
        if (inlineHash !== expectedPayloadHash) {
          recordQuarantine(state, cid, inputBytes, 'payload_hash_mismatch', nowMs, true);
          return err(disputesErrors.make('COMMERCE_DISPUTE_STATEMENT_INVALID', { params: { reason: 'payload_hash_mismatch' } }));
        }
      }
      let sigOk = false;
      try {
        const sigBytes = decodeBase64url(input.envelope.sig, 64);
        const header = {
          alg: input.envelope.alg,
          ctx: input.envelope.ctx,
          kid: input.envelope.kid,
          payloadHash: input.envelope.payloadHash,
          signedAt: input.envelope.signedAt,
          v: input.envelope.v,
        };
        sigOk = sigBytes.length === 64 && ed25519VerifyStrict(sigBytes, ENCODER.encode(jcs(header)), pubKey);
      } catch {
        sigOk = false;
      }
      if (!sigOk) {
        recordQuarantine(state, cid, inputBytes, 'signature_invalid', nowMs, true);
        return err(disputesErrors.make('COMMERCE_DISPUTE_STATEMENT_INVALID', { params: { reason: 'signature_invalid' } }));
      }

      // Check block against local principal (fallback to openerId when localPrincipal port not supplied)
      const localPrincipal = opts.localPrincipal?.() ?? c.openerId;
      const blocked = opts.blockPort?.isBlockedEither(localPrincipal, input.authorId) ?? false;
      if (c.status === 'resolved' || c.status === 'withdrawn') {
        if (blocked) return ok({ outcome: 'dropped' as const, reason: 'blocked' });
        return err(appError('CONFLICT_STATE'));
      }
      const isResponse = input.statementType === DISPUTE_RESPONSE_SCHEMA;
      const nextStatus = isResponse && c.status === 'opened' ? 'evidence' : c.status;
      let nextResponses = c.responses;
      if (isResponse) {
        const rp = parsedPayload.data as { response: 'accept_facts' | 'contest' | 'partial'; description: string };
        const entry: DisputeResponseRecord = {
          respondentId: input.authorId,
          response: rp.response,
          description: rp.description,
          respondedAt: nowIso,
        };
        nextResponses = [...(c.responses ?? []).filter((r) => r.respondentId !== input.authorId), entry];
      }
      const updated: DisputeCase = {
        ...c,
        ...(nextResponses !== undefined ? { responses: nextResponses } : {}),
        status: nextStatus,
        hiddenFromBlocked: blocked ? c.hiddenFromBlocked + 1 : c.hiddenFromBlocked,
        noResponseReceivedHere: isResponse ? false : c.noResponseReceivedHere,
        revision: c.revision + 1,
        updatedAt: nowIso,
      };
      const put = ctx.tx.repo(disputeCaseRepo).put(c.id, updated, { expectedRevision: rec.revision });
      if (!put.ok) return put;
      state.seenStatementCids.add(seenKey);
      return ok({ outcome: blocked ? ('stored_blocked' as const) : ('applied' as const) });
    },
  });

  const sweepCommand = defineCommand({
    name: 'commerce.dispute.sweep',
    module: DISPUTES_MODULE,
    capability: 'commerce.dispute.read',
    input: z.strictObject({}),
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    handler(ctx) {
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      let updatedCount = 0;
      for (const rec of findAllOpenCases(ctx.tx)) {
        const c = rec.data;
        if (nowMs >= parseIso(c.deadlines.lapseAt) && canTransitionDispute(c.status, 'resolved')) {
          const lapsed: DisputeCase = {
            ...c,
            status: 'resolved',
            resolution: 'lapsed',
            revision: c.revision + 1,
            updatedAt: nowIso,
          };
          const put = ctx.tx.repo(disputeCaseRepo).put(c.id, lapsed, { expectedRevision: rec.revision });
          if (put.ok) {
            emitResolved(ctx, lapsed, 'lapsed');
            updatedCount += 1;
          }
          continue;
        }
        if (c.status === 'outcome_proposed' && nowMs >= parseIso(c.deadlines.proposalBy)) {
          const reverted: DisputeCase = {
            ...c,
            status: 'evidence',
            round: c.round + 1,
            revision: c.revision + 1,
            updatedAt: nowIso,
          };
          const put = ctx.tx.repo(disputeCaseRepo).put(c.id, reverted, { expectedRevision: rec.revision });
          if (put.ok) updatedCount += 1;
          continue;
        }
        if (c.status === 'opened' && nowMs >= parseIso(c.deadlines.responseBy)) {
          const moved: DisputeCase = {
            ...c,
            status: 'evidence',
            noResponseReceivedHere: true,
            revision: c.revision + 1,
            updatedAt: nowIso,
          };
          const put = ctx.tx.repo(disputeCaseRepo).put(c.id, moved, { expectedRevision: rec.revision });
          if (put.ok) updatedCount += 1;
        }
      }
      return ok({ updatedCount });
    },
  });

  const getQuery = defineQuery({
    name: 'commerce.dispute.get',
    module: DISPUTES_MODULE,
    capability: 'commerce.dispute.read',
    input: z.strictObject({ caseId: z.string().regex(UUID_ANY_RE) }),
    surface: 'vault',
    auth: 'required',
    handler(ctx, input) {
      const actorId = actorIdOf(ctx);
      if (!actorId) return err(appError('UNAUTHENTICATED'));
      const rec = ctx.tx.repo(disputeCaseRepo).get(input.caseId);
      if (!rec || !mayKnow(rec.data, actorId)) return err(appError('NOT_FOUND'));
      return ok({ case: rec.data, statements: [] });
    },
  });

  const listMineQuery = defineQuery({
    name: 'commerce.dispute.list_mine',
    module: DISPUTES_MODULE,
    capability: 'commerce.dispute.read',
    input: z.strictObject({ status: z.enum(['open', 'resolved', 'withdrawn', 'all']).optional(), limit: z.int().min(1).max(50).optional() }),
    surface: 'vault',
    auth: 'required',
    handler(ctx, input) {
      const actorId = actorIdOf(ctx);
      if (!actorId) return err(appError('UNAUTHENTICATED'));
      const allRes = queryAllCases(ctx.tx);
      if (!allRes.ok) return allRes;
      const limit = input.limit ?? 50;
      const items = allRes.value
        .map((r) => r.data)
        .filter((c) => isParty(c, actorId) || isActiveMediator(c, actorId))
        .filter((c) => {
          if (!input.status || input.status === 'all') return true;
          if (input.status === 'open') return c.status !== 'resolved' && c.status !== 'withdrawn';
          return c.status === input.status;
        })
        .slice(0, limit);
      return ok({ items });
    },
  });

  const listMediatorsQuery = defineQuery({
    name: 'commerce.dispute.list_mediators',
    module: DISPUTES_MODULE,
    // Spec capability: commerce.dispute.mediator_list; uses registered read capability until domain-capabilities.ts adds it.
    capability: 'commerce.dispute.read',
    input: z.strictObject({ relayId: z.string().min(1).max(128) }),
    output: z.strictObject({ items: z.array(disputeMediatorDirectoryListingSchema).max(200) }),
    surface: 'vault',
    auth: 'public',
    async handler(ctx, input) {
      if (!opts.mediatorDirectory?.listEntries) {
        return err(appError('DEPENDENCY_UNAVAILABLE', { params: { reason: 'mediator_directory_unavailable' } }));
      }
      let raw: readonly DisputeMediatorDirectoryListing[];
      try {
        raw = await opts.mediatorDirectory.listEntries(input.relayId);
      } catch {
        return err(appError('DEPENDENCY_UNAVAILABLE', { params: { reason: 'mediator_directory_unavailable' } }));
      }
      const nowMs = ctx.clock.now();
      const items: DisputeMediatorDirectoryListing[] = [];
      for (const candidate of raw) {
        if (items.length >= 200) break;
        const parsed = disputeMediatorDirectoryListingSchema.safeParse(candidate);
        if (!parsed.success) continue;
        const entry = parsed.data;
        if (entry.relayId !== input.relayId) continue;
        if (parseIso(entry.validUntil) <= nowMs) continue;
        const verified = opts.mediatorDirectory.verifyEntry({
          mediatorDid: entry.mediatorDid,
          relayId: entry.relayId,
          policyUrl: entry.policyUrl,
          validUntil: entry.validUntil,
          relaySig: entry.relaySig,
        });
        if (!verified) continue;
        items.push(entry);
      }
      return ok({ items });
    },
  });

  const onPaymentDisputed = defineSubscriber({
    name: 'commerce.dispute_payment_disputed',
    module: DISPUTES_MODULE,
    events: [paymentDisputedView],
    handler(_ctx, env) {
      if (env.payload.claimId) state.draftClaims.add(env.payload.claimId);
      return ok(undefined); // Never opens a case automatically
    },
  });

  const onServicesDisputeOpened = defineSubscriber({
    name: 'commerce.dispute_services_opened',
    module: DISPUTES_MODULE,
    events: [servicesDisputeOpenedView],
    handler() {
      return ok(undefined); // Never opens a case automatically; federated events ignored
    },
  });

  const onDeletionCompleted = defineSubscriber({
    name: 'commerce.dispute_deletion_completed',
    module: DISPUTES_MODULE,
    events: [disputeDeletionCompletedView],
    handler(ctx, env) {
      const { did, pseudonym } = env.payload;
      if (!did || !pseudonym) return ok(undefined);
      const allRes = queryAllCases(ctx.tx);
      if (!allRes.ok) return err(allRes.error);
      for (const row of allRes.value) {
        const { changed, updated } = pseudonymizeDisputeCase(row.data, did, pseudonym);
        if (!changed) continue;
        const put = ctx.tx.repo(disputeCaseRepo).put(row.id, updated, { expectedRevision: row.revision });
        if (!put.ok) return err(put.error);
      }
      return ok(undefined);
    },
  });

  return [
    openCommand,
    addEvidenceCommand,
    respondCommand,
    selectMediatorCommand,
    acceptMediatorCommand,
    proposeOutcomeCommand,
    acceptOutcomeCommand,
    withdrawCommand,
    ingestCommand,
    sweepCommand,
    getQuery,
    listMineQuery,
    listMediatorsQuery,
    onPaymentDisputed,
    onServicesDisputeOpened,
    onDeletionCompleted,
  ] as const;
}

export function createDisputeStatementHandler(
  _opts: DisputeOptions,
  onApply?: StatementHandlerPort['apply'],
): StatementHandlerPort {
  return {
    types: [
      DISPUTE_SCHEMA,
      DISPUTE_EVIDENCE_SCHEMA,
      DISPUTE_RESPONSE_SCHEMA,
      DISPUTE_MEDIATOR_SCHEMA,
      DISPUTE_MEDIATOR_ACCEPT_SCHEMA,
      DISPUTE_OUTCOME_SCHEMA,
      DISPUTE_OUTCOME_ACCEPT_SCHEMA,
      DISPUTE_WITHDRAW_SCHEMA,
    ],
    signerRole: () => 'party',
    apply(tx, envelope, deal) {
      if (!onApply) {
        return err(appError('DEPENDENCY_UNAVAILABLE', { params: { reason: 'dispute_ingest_unconfigured' } }));
      }
      return onApply(tx, envelope, deal);
    },
  };
}

function readAllCases(tx: Tx, tenantId: string): StoredRecord<DisputeCase>[] {
  const out: StoredRecord<DisputeCase>[] = [];
  let after: { value: null; id: string } | undefined;
  for (;;) {
    const rows = tx.records.query<DisputeCase>({
      tenant: tenantId,
      type: disputeCaseRepo.type,
      filters: [],
      orderSlot: 0,
      dir: 'asc',
      limit: READ_PAGE_SIZE,
      ...(after ? { after } : {}),
    });
    out.push(...rows);
    if (rows.length < READ_PAGE_SIZE) return out;
    const last = rows[rows.length - 1]!;
    after = { value: null, id: last.id };
  }
}

function idxOfCase(c: DisputeCase): [string | null, string | null, string | null, string | null] {
  return [c.openerId, `${c.contextRef.type}:${c.contextRef.id}`, c.idempotencyRef ?? '', c.status];
}

export function createDisputeExportSectionPort(storage: Storage) {
  return {
    section() {
      return {
        name: DISPUTE_EXPORT_SECTION,
        moduleId: DISPUTES_MODULE,
        schemas: [DISPUTE_SCHEMA],
        media: true,
        classifications: { [DISPUTE_SCHEMA]: DISPUTE_CLASSIFICATION_MAP.fields },
      };
    },
    async count(snapshot: { readonly tenantId: string }): Promise<number> {
      return storage.read((tx) => readAllCases(tx, snapshot.tenantId).length);
    },
    async *lines(snapshot: { readonly tenantId: string }): AsyncIterable<{ readonly schema: string; readonly record: unknown }> {
      const rows = await storage.read((tx) => readAllCases(tx, snapshot.tenantId));
      for (const r of rows) yield { schema: DISPUTE_SCHEMA, record: r.data };
    },
  };
}

export function createDisputeDeletionPort(storage: Storage) {
  return {
    plan() {
      return {
        moduleId: DISPUTES_MODULE,
        willDelete: ['commerce.dispute_case.evidence (deleted principal blobs)'],
        willPseudonymize: [
          'commerce.dispute_case.openerId',
          'commerce.dispute_case.respondentIds',
          'commerce.dispute_case.parties',
          'commerce.dispute_case.responses[].respondentId',
          'commerce.dispute_case.evidence[].authorId',
          'commerce.dispute_case.mediator.did',
          'commerce.dispute_case.mediator.directoryEntry.mediatorDid',
          'commerce.dispute_case.mediator.acceptedBy',
          'commerce.dispute_case.outcome.proposedBy',
          'commerce.dispute_case.outcome.acceptedBy',
          'commerce.dispute_case.outcome.rejectedBy',
          'commerce.dispute_case.outcome.disposition.favouredDid',
          'commerce.dispute_case.peerSync',
        ],
        blockers: [],
        steps: [],
      };
    },
    async execute() {
      return { done: true, counts: {} };
    },
    async pseudonymize(ctx: { readonly requestId: string; readonly tenantId: string; readonly did: string; readonly pseudonym: string }): Promise<{ count: number }> {
      const res = await storage.transaction((tx) => {
        let count = 0;
        for (const row of readAllCases(tx, ctx.tenantId)) {
          const { changed, updated } = pseudonymizeDisputeCase(row.data, ctx.did, ctx.pseudonym);
          if (!changed) continue;
          const put = tx.records.put({
            tenant: ctx.tenantId,
            type: disputeCaseRepo.type,
            id: row.id,
            data: updated,
            idx: idxOfCase(updated),
            expectedRevision: row.revision,
            now: 0,
          });
          if (!put.ok) return put;
          count += 1;
        }
        return ok(count);
      });
      return res.ok ? { count: res.value } : { count: 0 };
    },
  };
}

export function createDisputeRetentionPurgePort(storage: Storage, tenantId: string) {
  return {
    kinds() {
      return [{ kind: disputeCaseRepo.type, class: 'RET-EVIDENCE' as const, anchorField: 'updatedAt' }];
    },
    async purge(q: { readonly kind: string; readonly olderThan: string; readonly limit: number }) {
      if (q.kind !== disputeCaseRepo.type || !isTimestamp(q.olderThan)) {
        return { purged: 0, rolledUp: 0, skippedHeld: 0 };
      }
      const thresholdMs = parseIso(q.olderThan);
      const res = await storage.transaction((tx) => {
        let purged = 0;
        for (const row of readAllCases(tx, tenantId)) {
          if (purged >= q.limit) break;
          if (parseIso(row.data.updatedAt) < thresholdMs) {
            const rm = tx.records.remove(tenantId, disputeCaseRepo.type, row.id, row.revision);
            if (!rm.ok) return rm;
            purged += 1;
          }
        }
        return ok(purged);
      });
      return { purged: res.ok ? res.value : 0, rolledUp: 0, skippedHeld: 0 };
    },
  };
}
