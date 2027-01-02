// F02.S01.M04 Barter counteroffers and immutable proposal revisions (ADR-0016 local-first, ADR-0007).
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
import {
  CURRENCY_CODE_RE,
  DAY_MS,
  DEFAULT_CONSENT_WINDOW_MS,
  DEFAULT_EXECUTION_WINDOW_MS,
  HOUR_MS,
  MAX_CROSS_CURRENCY_WINDOW_MS,
  MAX_REVISIONS,
  MAX_TOTAL_WINDOW_MS,
  compareLex,
  computeContentCid,
  encodeJcsUtf8,
  formatIsoMs,
  id3CidSchema,
  isClaimedTimeFromFuture,
  encodedUtf8ByteLength,
  mailboxHintSchema,
  mutinyCidSchema,
  mutinyDidSchema,
  mutinyIdSchema,
  mutinyTimestampSchema,
  nonNegativeMoneySchema,
  positiveMoneySchema,
  provenanceSchema,
  requireUserActor,
  subjectTypeCoreSchema,
  tryParseIsoMs,
  verifyInboundEnvelope,
  type MutinyBlockPort,
  type MutinyPublishPort,
  type MutinySyncState,
  type SubjectTypeCore,
} from '../../shared.ts';
import { proposalPartyRepo, type ProposalParty } from '../party/index.ts';
import { tradeLegRepo, type TradeLeg } from '../offer/index.ts';
import { feasibilityErrors } from '../../cycle_matching/feasibility/index.ts';
import {
  compensationLegRepo,
  compensationMethodSchema,
  type CompensationLeg,
} from '../../value_balancing/mixed/index.ts';
import { normalizationRepo, toleranceRefSchema } from '../../value_balancing/currency/index.ts';

export const REVISION_MODULE = 'F02.S01.M04' as const;
export const PROPOSAL_REVISION_SCHEMA = 'classrup.mutiny.proposal_revision/v1' as const;

const MAX_SNAPSHOT_BYTES = 65_536;
const GAP_BUFFER_TTL_MS = 24 * HOUR_MS;

export const revisionErrors = defineErrors({
  MUTINY_REVISION_LIMIT: { status: 409, retryable: false },
  MUTINY_REVISION_DUPLICATE: { status: 409, retryable: false },
  MUTINY_REVISION_GAP: { status: 409, retryable: true },
  MUTINY_REVISION_CHAIN_INVALID: { status: 422, retryable: false },
  MUTINY_REVISION_AUTHOR_INVALID: { status: 403, retryable: false },
  MUTINY_REVISION_TURN: { status: 409, retryable: false },
  MUTINY_REVISION_HASH_MISMATCH: { status: 422, retryable: false },
  MUTINY_REVISION_MATERIAL_FORBIDDEN: { status: 422, retryable: false },
  MUTINY_REVISION_REFERENCE_INVALID: { status: 422, retryable: false },
  MUTINY_REVISION_FORK: { status: 409, retryable: false },
  MUTINY_REVISION_PROJECTION_MISSING: { status: 409, retryable: true },
  MUTINY_STATEMENT_SIGNATURE_INVALID: { status: 422, retryable: false },
  MUTINY_STATEMENT_FROM_FUTURE: { status: 422, retryable: false },
});

export const revisionReasonSchema = z.enum([
  'initial',
  'counter',
  'compensation_added',
  'quote_refresh',
  'deadline_change',
  'acceptance_policy_change',
]);
export type RevisionReason = z.output<typeof revisionReasonSchema>;

export const snapshotPartySchema = z.strictObject({
  did: mutinyDidSchema,
  role: z.enum(['coordinator', 'participant']),
  position: z.int().min(0).max(7),
  mailboxHints: z.array(mailboxHintSchema).min(1).max(3),
  projectionCid: mutinyCidSchema.optional(),
});
export type SnapshotParty = z.output<typeof snapshotPartySchema>;

/** Cross-vault item reference (N29): never carries local inventoryItemId. */
export const snapshotLegItemSchema = z.strictObject({
  listingId: mutinyIdSchema,
  listingCid: mutinyCidSchema,
  variantId: mutinyIdSchema.optional(),
  quantity: z.int().min(1).max(99),
  declaredValue: positiveMoneySchema,
});

export const snapshotLegSchema = z.strictObject({
  legId: mutinyIdSchema,
  position: z.int().min(0).max(7),
  giverId: mutinyDidSchema,
  receiverId: mutinyDidSchema,
  items: z.array(snapshotLegItemSchema).min(1).max(5),
});
export type SnapshotLeg = z.output<typeof snapshotLegSchema>;

/** Exact compensation element contract shared across vaults so every vault derives identical Deal obligations. */
export const snapshotCompensationElementSchema = z.strictObject({
  compensationLegId: mutinyIdSchema,
  kind: z.enum(['money', 'extra_item']),
  payerId: mutinyDidSchema,
  payeeId: mutinyDidSchema,
  amount: positiveMoneySchema,
  methods: z.array(compensationMethodSchema).min(1).max(3),
  extraLegId: mutinyIdSchema.optional(),
  planBasis: z.enum(['gap_plan', 'manual']),
});
export type SnapshotCompensationElement = z.output<typeof snapshotCompensationElementSchema>;

export const acceptedImbalanceSchema = z.strictObject({
  actorId: mutinyDidSchema,
  maxAmount: nonNegativeMoneySchema,
});
export type AcceptedImbalance = z.output<typeof acceptedImbalanceSchema>;

export const revisionSnapshotSchema = z.strictObject({
  parties: z.array(snapshotPartySchema).min(2).max(8),
  legs: z.array(snapshotLegSchema).min(1).max(8),
  compensation: z.array(snapshotCompensationElementSchema).max(8),
  acceptedImbalances: z.array(acceptedImbalanceSchema).max(8),
  settlementCurrency: z.string().regex(CURRENCY_CODE_RE),
  normalization: z.unknown().nullable().optional(),
  toleranceRef: toleranceRefSchema.optional(),
  consentDeadline: mutinyTimestampSchema,
  executionWindowMs: z.int().min(DAY_MS).max(23 * DAY_MS),
  feasibilityReportHash: mutinyCidSchema.optional(),
});
export type RevisionSnapshot = z.output<typeof revisionSnapshotSchema>;

export const proposalRevisionSchema = z.strictObject({
  id: mutinyIdSchema,
  tenantId: mutinyIdSchema,
  subjectType: subjectTypeCoreSchema,
  subjectId: mutinyIdSchema,
  revisionNo: z.int().min(1).max(MAX_REVISIONS),
  prev: id3CidSchema.optional(),
  authorId: mutinyDidSchema,
  reason: revisionReasonSchema,
  snapshot: revisionSnapshotSchema,
  contentHash: id3CidSchema,
  legIds: z.array(mutinyIdSchema).min(1).max(8),
  compensationLegIds: z.array(mutinyIdSchema).max(8),
  normalizationId: mutinyIdSchema.optional(),
  consentDeadline: mutinyTimestampSchema,
  executionWindowMs: z.int().min(DAY_MS).max(23 * DAY_MS),
  createdAtClaim: mutinyTimestampSchema,
  sig: z.string().min(1).max(512),
  origin: z.enum(['local', 'peer']),
  syncState: z.enum(['local_committed', 'prepared', 'transport_acknowledged', 'peer_accepted']).optional(),
  provenance: provenanceSchema.optional(),
  forked: z.boolean(),
  revision: z.int().min(1),
  createdAt: mutinyTimestampSchema,
  updatedAt: mutinyTimestampSchema,
});
export type ProposalRevision = z.output<typeof proposalRevisionSchema>;

export const revisionSubjectMetaSchema = z.strictObject({
  subjectType: subjectTypeCoreSchema,
  subjectId: mutinyIdSchema,
  closed: z.boolean(),
  forked: z.boolean(),
  forkedHashes: z.array(id3CidSchema).max(2).optional(),
  updatedAt: mutinyTimestampSchema,
});

export const revisionGapBufferSchema = z.strictObject({
  subjectId: mutinyIdSchema,
  revisionNo: z.int().min(1).max(MAX_REVISIONS),
  envelope: z.unknown(),
  bufferedAt: mutinyTimestampSchema,
  expiresAt: mutinyTimestampSchema,
});

export const proposalRevisionRepo = defineRepo({
  type: 'mutiny.proposal_revision',
  schema: proposalRevisionSchema,
  indexes: {
    subject: (d) => d.subjectId,
    subjectNo: (d) => `${d.subjectId}\u0000${d.revisionNo}`,
    contentHash: (d) => d.contentHash,
  },
});

export const revisionSubjectMetaRepo = defineRepo({
  type: 'mutiny.revision_subject_meta',
  schema: revisionSubjectMetaSchema,
  indexes: {
    subject: (d) => `${d.subjectType}\u0000${d.subjectId}`,
  },
});

export const revisionGapBufferRepo = defineRepo({
  type: 'mutiny.revision_gap_buffer',
  schema: revisionGapBufferSchema,
  indexes: {
    subject: (d) => d.subjectId,
  },
});

export const PROPOSAL_REVISION_CLASSIFICATION_MAP: classification.ClassificationMap = Object.freeze({
  schema: PROPOSAL_REVISION_SCHEMA,
  fields: Object.fromEntries(
    classification.fieldPathsOfZod(proposalRevisionSchema).map((path) => [path, { class: 'P2' as const }]),
  ),
});
try {
  classification.registerClassification(PROPOSAL_REVISION_CLASSIFICATION_MAP);
} catch {
  // Idempotent across repeated module loads.
}

export const proposalRevisedEvent = defineEvent(
  'mutiny.proposal.revised',
  1,
  'P2',
  z.strictObject({
    subjectType: subjectTypeCoreSchema,
    subjectId: mutinyIdSchema,
    revisionId: mutinyIdSchema,
    revisionNo: z.int().min(1).max(MAX_REVISIONS),
    contentHash: id3CidSchema,
    authorId: mutinyDidSchema,
    parties: z.array(snapshotPartySchema).min(2).max(8),
    reason: revisionReasonSchema,
    legIds: z.array(mutinyIdSchema).min(1).max(8),
    compensationLegIds: z.array(mutinyIdSchema).max(8),
    compensation: z.array(snapshotCompensationElementSchema).max(8),
    acceptedImbalances: z.array(acceptedImbalanceSchema).max(8),
    consentDeadline: mutinyTimestampSchema,
    origin: z.enum(['local', 'peer']),
  }),
);

export const revisionForkedEvent = defineEvent(
  'mutiny.revision.forked',
  1,
  'P2',
  z.strictObject({
    subjectType: subjectTypeCoreSchema,
    subjectId: mutinyIdSchema,
    revisionNo: z.int().min(1).max(MAX_REVISIONS),
    contentHashes: z.tuple([id3CidSchema, id3CidSchema]),
    parties: z.array(z.strictObject({ did: mutinyDidSchema, role: z.enum(['coordinator', 'participant']) })).min(2).max(8),
    evidence: z.enum(['revision', 'consent']),
    detectedAt: mutinyTimestampSchema,
  }),
);

export interface RevisionCanonicalInput {
  readonly subjectType: SubjectTypeCore;
  readonly subjectId: string;
  readonly revisionNo: number;
  readonly prev?: string;
  readonly authorId: string;
  readonly snapshot: RevisionSnapshot;
}

/** Exact canonical bytes hashed by `contentHash` and supplied behind F08 `SubjectCanonicalizerPort` (N13). */
export function canonicalRevisionBytes(input: RevisionCanonicalInput): Uint8Array {
  return encodeJcsUtf8({
    subjectType: input.subjectType,
    subjectId: input.subjectId,
    revisionNo: input.revisionNo,
    prev: input.prev ?? null,
    authorId: input.authorId,
    snapshot: input.snapshot,
  });
}

/** Computes ID-3 `sha256-<base64url>` contentHash over the canonical revision object (never hex). */
export function computeRevisionContentHash(input: RevisionCanonicalInput): string {
  return computeContentCid({
    subjectType: input.subjectType,
    subjectId: input.subjectId,
    revisionNo: input.revisionNo,
    prev: input.prev ?? null,
    authorId: input.authorId,
    snapshot: input.snapshot,
  });
}

/** Reads canonical bytes of a stored revision for F08 SubjectCanonicalizerPort registrations. */
export function readCanonicalRevisionBytes(
  tx: ReadScope,
  subjectType: SubjectTypeCore,
  subjectId: string,
  revisionNo: number,
): Uint8Array | null {
  const res = tx.repo(proposalRevisionRepo).query({ where: { subjectNo: `${subjectId}\u0000${revisionNo}` }, limit: 5 });
  if (!res.ok) return null;
  const rev = res.value.items.find((r) => r.data.subjectType === subjectType && !r.data.forked)?.data;
  if (!rev) return null;
  return canonicalRevisionBytes({
    subjectType: rev.subjectType,
    subjectId: rev.subjectId,
    revisionNo: rev.revisionNo,
    prev: rev.prev,
    authorId: rev.authorId,
    snapshot: rev.snapshot,
  });
}

export interface RevisionDiffChange {
  readonly path: string;
  readonly kind: 'added' | 'removed' | 'changed';
  readonly before?: unknown;
  readonly after?: unknown;
}

/** Deterministic diff between two revision snapshots for the consent review screen. */
export function diffRevisionSnapshots(fromSnap: RevisionSnapshot, toSnap: RevisionSnapshot): RevisionDiffChange[] {
  const changes: RevisionDiffChange[] = [];
  const compareScalar = (path: string, a: unknown, b: unknown) => {
    const ca = computeContentCid(a ?? null);
    const cb = computeContentCid(b ?? null);
    if (ca === cb) return;
    if (a === undefined && b !== undefined) changes.push({ path, kind: 'added', after: b });
    else if (a !== undefined && b === undefined) changes.push({ path, kind: 'removed', before: a });
    else changes.push({ path, kind: 'changed', before: a, after: b });
  };

  compareScalar('settlementCurrency', fromSnap.settlementCurrency, toSnap.settlementCurrency);
  compareScalar('consentDeadline', fromSnap.consentDeadline, toSnap.consentDeadline);
  compareScalar('executionWindowMs', fromSnap.executionWindowMs, toSnap.executionWindowMs);
  compareScalar('normalization', fromSnap.normalization, toSnap.normalization);
  compareScalar('toleranceRef', fromSnap.toleranceRef, toSnap.toleranceRef);

  // Legs diff by position
  const fromLegs = new Map(fromSnap.legs.map((l) => [l.position, l]));
  const toLegs = new Map(toSnap.legs.map((l) => [l.position, l]));
  const legPositions = [...new Set([...fromLegs.keys(), ...toLegs.keys()])].sort((a, b) => a - b);
  for (const pos of legPositions) {
    compareScalar(`legs[${pos}]`, fromLegs.get(pos), toLegs.get(pos));
  }

  // Compensation diff by compensationLegId
  const fromComp = new Map(fromSnap.compensation.map((c) => [c.compensationLegId, c]));
  const toComp = new Map(toSnap.compensation.map((c) => [c.compensationLegId, c]));
  const compIds = [...new Set([...fromComp.keys(), ...toComp.keys()])].sort(compareLex);
  for (const cid of compIds) {
    compareScalar(`compensation.${cid}`, fromComp.get(cid), toComp.get(cid));
  }

  // Accepted imbalances diff by actorId
  const fromAcc = new Map(fromSnap.acceptedImbalances.map((a) => [a.actorId, a]));
  const toAcc = new Map(toSnap.acceptedImbalances.map((a) => [a.actorId, a]));
  const accIds = [...new Set([...fromAcc.keys(), ...toAcc.keys()])].sort(compareLex);
  for (const did of accIds) {
    compareScalar(`acceptedImbalances.${did}`, fromAcc.get(did), toAcc.get(did));
  }

  return changes;
}

const inboundRevisionPayloadSchema = z.strictObject({
  subjectType: subjectTypeCoreSchema,
  subjectId: mutinyIdSchema,
  revisionNo: z.int().min(1),
  prev: id3CidSchema.optional(),
  authorId: mutinyDidSchema,
  reason: revisionReasonSchema,
  contentHash: id3CidSchema,
  legIds: z.array(mutinyIdSchema).min(1).max(8),
  compensationLegIds: z.array(mutinyIdSchema).max(8),
  normalizationId: mutinyIdSchema.optional(),
  snapshot: revisionSnapshotSchema,
});

export interface RevisionOptions {
  readonly blockPort?: MutinyBlockPort;
  readonly publishPort?: MutinyPublishPort;
  /** Checks whether a referenced listingCid is retained locally as a verified listing projection of giverId. */
  readonly hasVerifiedListingProjection?: (giverId: string, listingCid: string) => boolean;
  /** Optional bootstrap hook invoked inside peer revision 1 ingest (joins roster + materializes legs). */
  readonly onBootstrapPeerRevision1?: (
    ctx: CommandContext,
    input: {
      readonly subjectType: SubjectTypeCore;
      readonly subjectId: string;
      readonly authorId: string;
      readonly snapshot: RevisionSnapshot;
      readonly receivedAt: string;
    },
  ) => Promise<Result<void, AppError>> | Result<void, AppError>;
}

function getOrderedRevisions(tx: ReadScope, subjectId: string): Result<ProposalRevision[], AppError> {
  const res = tx.repo(proposalRevisionRepo).query({ where: { subject: subjectId }, limit: 64 });
  if (!res.ok) return res;
  const items = res.value.items
    .map((r) => r.data)
    .sort((a, b) => a.revisionNo - b.revisionNo || compareLex(a.contentHash, b.contentHash));
  return ok(items);
}

function latestHeadRevision(revisions: readonly ProposalRevision[]): ProposalRevision | undefined {
  const nonForked = revisions.filter((r) => !r.forked);
  return nonForked.length > 0 ? nonForked[nonForked.length - 1] : undefined;
}

export function revisionDefinitions(options: RevisionOptions = {}) {
  const create = defineCommand({
    name: 'mutiny.revision.create',
    module: REVISION_MODULE,
    capability: 'mutiny.revision.create',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      subjectType: subjectTypeCoreSchema,
      subjectId: mutinyIdSchema,
      expectedHeadRevisionNo: z.int().min(0).max(MAX_REVISIONS),
      reason: revisionReasonSchema,
      legIds: z.array(mutinyIdSchema).min(1).max(8),
      compensationLegIds: z.array(mutinyIdSchema).max(8).optional(),
      acceptedImbalances: z.array(acceptedImbalanceSchema).max(8).optional(),
      normalizationId: mutinyIdSchema.optional(),
      settlementCurrency: z.string().regex(CURRENCY_CODE_RE).optional(),
      consentDeadline: mutinyTimestampSchema.optional(),
      executionWindowMs: z.int().min(DAY_MS).max(23 * DAY_MS).optional(),
      feasibilityReportHash: mutinyCidSchema.optional(),
    }),
    async handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const authorId = actor.value;
      const nowMs = ctx.clock.now();
      const nowIso = formatIsoMs(nowMs);

      // V06: Check subject not closed or forked.
      const meta = ctx.tx.repo(revisionSubjectMetaRepo).get(input.subjectId)?.data;
      if (meta?.forked) return err(revisionErrors.make('MUTINY_REVISION_FORK'));
      if (meta?.closed) return err(appError('CONFLICT_STATE'));

      const existingRes = getOrderedRevisions(ctx.tx, input.subjectId);
      if (!existingRes.ok) return existingRes;
      const revisions = existingRes.value;
      if (revisions.some((r) => r.forked)) {
        return err(revisionErrors.make('MUTINY_REVISION_FORK'));
      }

      const head = latestHeadRevision(revisions);
      const currentHeadNo = head?.revisionNo ?? 0;
      if (currentHeadNo !== input.expectedHeadRevisionNo) {
        return err(appError('CONFLICT_REVISION', { params: { currentHeadRevisionNo: currentHeadNo } }));
      }

      // V01: max 20 revisions.
      const nextRevNo = currentHeadNo + 1;
      if (nextRevNo > MAX_REVISIONS) {
        return err(revisionErrors.make('MUTINY_REVISION_LIMIT'));
      }

      // Load roster (F02.S01.M02).
      const partyRes = ctx.tx.repo(proposalPartyRepo).query({ where: { subject: input.subjectId }, limit: 16 });
      if (!partyRes.ok) return partyRes;
      const parties: ProposalParty[] = partyRes.value.items
        .map((r) => r.data)
        .filter((p) => p.subjectType === input.subjectType)
        .sort((a, b) => a.position - b.position);
      if (parties.length < 2) {
        return err(revisionErrors.make('MUTINY_REVISION_REFERENCE_INVALID'));
      }

      // V02: author must be a party of the subject.
      const authorParty = parties.find((p) => p.actorId === authorId);
      if (!authorParty) {
        return err(revisionErrors.make('MUTINY_REVISION_AUTHOR_INVALID'));
      }

      // V03: turn-taking on trade_proposal; coordinator-only on cycle.
      if (input.subjectType === 'cycle') {
        if (authorParty.role !== 'coordinator') {
          return err(revisionErrors.make('MUTINY_REVISION_TURN'));
        }
      } else if (head && head.authorId === authorId) {
        return err(revisionErrors.make('MUTINY_REVISION_TURN'));
      }

      // V07: cycle revisions cannot change party set or legIds.
      if (input.subjectType === 'cycle' && head) {
        const sameLegs =
          head.legIds.length === input.legIds.length &&
          [...head.legIds].sort().join(',') === [...input.legIds].sort().join(',');
        if (!sameLegs) {
          return err(revisionErrors.make('MUTINY_REVISION_MATERIAL_FORBIDDEN'));
        }
      }

      // V08: resolve legs and ensure they belong to subject and are not voided.
      const legRepo = ctx.tx.repo(tradeLegRepo);
      const loadedLegs: TradeLeg[] = [];
      for (const legId of input.legIds) {
        const rec = legRepo.get(legId);
        if (!rec || rec.data.subjectId !== input.subjectId || rec.data.status === 'voided') {
          return err(revisionErrors.make('MUTINY_REVISION_REFERENCE_INVALID'));
        }
        loadedLegs.push(rec.data);
      }
      loadedLegs.sort((a, b) => a.position - b.position);

      // Resolve compensation legs and build snapshot.compensation sorted by compensationLegId ascending.
      const compRepo = ctx.tx.repo(compensationLegRepo);
      const compIds = [...(input.compensationLegIds ?? [])].sort(compareLex);
      const snapshotComp: SnapshotCompensationElement[] = [];
      const loadedCompRecs: { readonly id: string; readonly revision: number; readonly data: CompensationLeg }[] = [];
      for (const cid of compIds) {
        const rec = compRepo.get(cid);
        if (!rec || rec.data.subjectId !== input.subjectId || rec.data.status === 'withdrawn') {
          return err(revisionErrors.make('MUTINY_REVISION_REFERENCE_INVALID'));
        }
        loadedCompRecs.push(rec);
        snapshotComp.push({
          compensationLegId: rec.data.id,
          kind: rec.data.kind,
          payerId: rec.data.payerId,
          payeeId: rec.data.payeeId,
          amount: rec.data.amount,
          methods: [...rec.data.methods],
          ...(rec.data.kind === 'extra_item' && rec.data.extraLegId !== undefined ? { extraLegId: rec.data.extraLegId } : {}),
          planBasis: rec.data.planBasis,
        });
      }

      // Resolve optional NormalizationRecord (V09 cross-currency checks).
      const normRec = input.normalizationId ? ctx.tx.repo(normalizationRepo).get(input.normalizationId)?.data : undefined;
      if (input.normalizationId && (!normRec || normRec.subjectId !== input.subjectId)) {
        return err(revisionErrors.make('MUTINY_REVISION_REFERENCE_INVALID'));
      }

      const settlementCurrency =
        input.settlementCurrency ?? normRec?.settlementCurrency ?? loadedLegs[0]!.legValue.currency;

      // V15: acceptedImbalances must name subject parties, at most one per party, in settlementCurrency.
      const partyDids = new Set(parties.map((p) => p.actorId));
      const seenAcc = new Set<string>();
      const acceptedImbalances = input.acceptedImbalances ?? [];
      for (const acc of acceptedImbalances) {
        if (!partyDids.has(acc.actorId) || seenAcc.has(acc.actorId) || acc.maxAmount.currency !== settlementCurrency) {
          return err(appError('VALIDATION_FAILED'));
        }
        seenAcc.add(acc.actorId);
      }

      // V09: consentDeadline & executionWindowMs checks.
      const consentDeadline = input.consentDeadline ?? formatIsoMs(nowMs + DEFAULT_CONSENT_WINDOW_MS);
      const executionWindowMs = input.executionWindowMs ?? DEFAULT_EXECUTION_WINDOW_MS;
      const deadlineMs = tryParseIsoMs(consentDeadline);
      const maxConsentDelta = input.subjectType === 'trade_proposal' ? 14 * DAY_MS : 7 * DAY_MS;
      if (
        deadlineMs === null ||
        deadlineMs - nowMs < HOUR_MS ||
        deadlineMs - nowMs > maxConsentDelta ||
        executionWindowMs < DAY_MS ||
        executionWindowMs > 23 * DAY_MS ||
        deadlineMs - nowMs + executionWindowMs > MAX_TOTAL_WINDOW_MS
      ) {
        return err(feasibilityErrors.make('MUTINY_DEADLINE_INVALID'));
      }
      if (normRec) {
        if (deadlineMs - nowMs > MAX_CROSS_CURRENCY_WINDOW_MS) {
          return err(feasibilityErrors.make('MUTINY_DEADLINE_INVALID'));
        }
        if (normRec.earliestQuoteExpiry) {
          const qExp = tryParseIsoMs(normRec.earliestQuoteExpiry);
          if (qExp !== null && deadlineMs > qExp) {
            return err(feasibilityErrors.make('MUTINY_DEADLINE_INVALID'));
          }
        }
      }

      const snapshotParties: SnapshotParty[] = parties.map((p) => ({
        did: p.actorId,
        role: p.role,
        position: p.position,
        mailboxHints: [...p.mailboxHints],
        ...(p.projectionCid !== undefined ? { projectionCid: p.projectionCid } : {}),
      }));

      // Strip vault-local inventoryItemId from snapshot legs (N29).
      const snapshotLegs: SnapshotLeg[] = loadedLegs.map((l) => ({
        legId: l.id,
        position: l.position,
        giverId: l.giverId,
        receiverId: l.receiverId,
        items: l.items.map((it) => ({
          listingId: it.listingId,
          listingCid: it.listingCid,
          ...(it.variantId !== undefined ? { variantId: it.variantId } : {}),
          quantity: it.quantity,
          declaredValue: it.declaredValue,
        })),
      }));

      const snapshot: RevisionSnapshot = {
        parties: snapshotParties,
        legs: snapshotLegs,
        compensation: snapshotComp,
        acceptedImbalances,
        settlementCurrency,
        normalization: normRec
          ? {
              normalizationId: normRec.id,
              normalizationHash: normRec.normalizationHash,
              items: normRec.items,
              quotes: normRec.quotes,
              earliestQuoteExpiry: normRec.earliestQuoteExpiry,
            }
          : null,
        ...(normRec?.toleranceRef !== undefined ? { toleranceRef: normRec.toleranceRef } : {}),
        consentDeadline,
        executionWindowMs,
        ...(input.feasibilityReportHash !== undefined ? { feasibilityReportHash: input.feasibilityReportHash } : {}),
      };

      // V04: snapshot size ≤ 64 KiB.
      if (encodedUtf8ByteLength(snapshot) > MAX_SNAPSHOT_BYTES) {
        return err(revisionErrors.make('MUTINY_REVISION_HASH_MISMATCH'));
      }

      const prev = head?.contentHash;
      const contentHash = computeRevisionContentHash({
        subjectType: input.subjectType,
        subjectId: input.subjectId,
        revisionNo: nextRevNo,
        prev,
        authorId,
        snapshot,
      });

      let sig = `local:${contentHash}`;
      let syncState: MutinySyncState = 'local_committed';

      if (options.publishPort) {
        const recipients = parties
          .filter((p) => p.actorId !== authorId && p.status === 'active')
          .map((p) => ({
            did: p.actorId,
            relayId: p.mailboxHints[0]!.relayId,
            mailboxId: p.mailboxHints[0]!.mailboxId,
          }));
        const pub = await options.publishPort.publish({
          type: PROPOSAL_REVISION_SCHEMA,
          audience: 'participants',
          stream: `thr:${input.subjectId}`,
          recipients,
          payload: {
            subjectType: input.subjectType,
            subjectId: input.subjectId,
            revisionNo: nextRevNo,
            ...(prev !== undefined ? { prev } : {}),
            authorId,
            reason: input.reason,
            contentHash,
            legIds: loadedLegs.map((l) => l.id),
            compensationLegIds: compIds,
            ...(input.normalizationId !== undefined ? { normalizationId: input.normalizationId } : {}),
            snapshot,
          },
        });
        if (!pub.ok) return pub;
        sig = pub.value.sig;
        syncState = pub.value.syncState;
      }

      // Mark referenced legs and compensation legs as sealed.
      for (const leg of loadedLegs) {
        if (leg.status === 'defined') {
          const rec = legRepo.get(leg.id);
          if (rec) {
            const up = legRepo.put(
              rec.id,
              { ...rec.data, status: 'referenced', revision: rec.revision + 1, updatedAt: nowIso },
              { expectedRevision: rec.revision },
            );
            if (!up.ok) return up;
          }
        }
      }
      for (const crec of loadedCompRecs) {
        if (!crec.data.sealedByRevision) {
          const up = compRepo.put(
            crec.id,
            { ...crec.data, sealedByRevision: true, revision: crec.revision + 1, updatedAt: nowIso },
            { expectedRevision: crec.revision },
          );
          if (!up.ok) return up;
        }
      }

      const revisionId = ctx.ids.next();
      const record: ProposalRevision = {
        id: revisionId,
        tenantId: ctx.tenantId,
        subjectType: input.subjectType,
        subjectId: input.subjectId,
        revisionNo: nextRevNo,
        ...(prev !== undefined ? { prev } : {}),
        authorId,
        reason: input.reason,
        snapshot,
        contentHash,
        legIds: loadedLegs.map((l) => l.id),
        compensationLegIds: compIds,
        ...(input.normalizationId !== undefined ? { normalizationId: input.normalizationId } : {}),
        consentDeadline,
        executionWindowMs,
        createdAtClaim: nowIso,
        sig,
        origin: 'local',
        syncState,
        forked: false,
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const saved = ctx.tx.repo(proposalRevisionRepo).put(revisionId, record, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      ctx.emit(proposalRevisedEvent, {
        aggregate: { type: 'proposal_revision', id: revisionId },
        revision: saved.value.revision,
        payload: {
          subjectType: input.subjectType,
          subjectId: input.subjectId,
          revisionId,
          revisionNo: nextRevNo,
          contentHash,
          authorId,
          parties: snapshotParties,
          reason: input.reason,
          legIds: record.legIds,
          compensationLegIds: compIds,
          compensation: snapshotComp,
          acceptedImbalances,
          consentDeadline,
          origin: 'local',
        },
      });

      return ok({ revisionId, revisionNo: nextRevNo, contentHash, syncState });
    },
  });

  const ingest = defineCommand({
    name: 'mutiny.revision.ingest',
    module: REVISION_MODULE,
    capability: 'mutiny.revision.ingest',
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

      // V05: signature verification via federation verifyEnvelope.
      const verified = await verifyInboundEnvelope(input.envelope, {
        expectedType: PROPOSAL_REVISION_SCHEMA,
        now: nowMs,
      });
      if (!verified.ok) {
        return err(revisionErrors.make('MUTINY_STATEMENT_SIGNATURE_INVALID'));
      }
      const env = verified.value;
      // N7: silently drop revisions from blocked DIDs.
      if (options.blockPort?.isBlocked(localPrincipal, env.author)) {
        return ok({ accepted: false });
      }
      // V10: claimed time not > 5 min in future.
      if (isClaimedTimeFromFuture(env.createdAt, nowMs)) {
        return err(revisionErrors.make('MUTINY_STATEMENT_FROM_FUTURE'));
      }

      const parsed = inboundRevisionPayloadSchema.safeParse(env.payload);
      if (!parsed.success) {
        return err(appError('VALIDATION_FAILED'));
      }
      const payload = parsed.data;
      if (payload.authorId !== env.author) {
        return err(revisionErrors.make('MUTINY_REVISION_AUTHOR_INVALID'));
      }

      // V04: snapshot size ≤ 64 KiB and contentHash recomputation.
      if (encodedUtf8ByteLength(payload.snapshot) > MAX_SNAPSHOT_BYTES) {
        return err(revisionErrors.make('MUTINY_REVISION_HASH_MISMATCH'));
      }
      const expectedHash = computeRevisionContentHash({
        subjectType: payload.subjectType,
        subjectId: payload.subjectId,
        revisionNo: payload.revisionNo,
        prev: payload.prev,
        authorId: payload.authorId,
        snapshot: payload.snapshot,
      });
      if (expectedHash !== payload.contentHash) {
        return err(revisionErrors.make('MUTINY_REVISION_HASH_MISMATCH'));
      }

      // Fixed check order per spec: V01 limit -> V12 duplicate -> V11 fork -> V13 gap -> V14 chain -> V16/V17 -> V02/V03/V06..V09.
      // V01: revisionNo 1..20.
      if (payload.revisionNo < 1 || payload.revisionNo > MAX_REVISIONS) {
        return err(revisionErrors.make('MUTINY_REVISION_LIMIT'));
      }

      const existingRes = getOrderedRevisions(ctx.tx, payload.subjectId);
      if (!existingRes.ok) return existingRes;
      const existing = existingRes.value;

      // V12: duplicate check.
      const exactDup = existing.find((r) => r.revisionNo === payload.revisionNo && r.contentHash === payload.contentHash);
      if (exactDup) {
        return err(revisionErrors.make('MUTINY_REVISION_DUPLICATE'));
      }

      // V11: fork check (same revisionNo with different contentHash).
      const conflictTwin = existing.find((r) => r.revisionNo === payload.revisionNo && r.contentHash !== payload.contentHash);
      if (conflictTwin) {
        const repo = ctx.tx.repo(proposalRevisionRepo);
        const twinStored = repo.get(conflictTwin.id);
        if (twinStored && !twinStored.data.forked) {
          const markTwin = repo.put(
            twinStored.id,
            { ...twinStored.data, forked: true, revision: twinStored.revision + 1, updatedAt: nowIso },
            { expectedRevision: twinStored.revision },
          );
          if (!markTwin.ok) return markTwin;
        }
        const forkId = ctx.ids.next();
        const forkRec: ProposalRevision = {
          id: forkId,
          tenantId: ctx.tenantId,
          subjectType: payload.subjectType,
          subjectId: payload.subjectId,
          revisionNo: payload.revisionNo,
          ...(payload.prev !== undefined ? { prev: payload.prev } : {}),
          authorId: payload.authorId,
          reason: payload.reason,
          snapshot: payload.snapshot,
          contentHash: payload.contentHash,
          legIds: payload.legIds,
          compensationLegIds: payload.compensationLegIds,
          ...(payload.normalizationId !== undefined ? { normalizationId: payload.normalizationId } : {}),
          consentDeadline: payload.snapshot.consentDeadline,
          executionWindowMs: payload.snapshot.executionWindowMs,
          createdAtClaim: env.createdAt,
          sig: env.sig,
          origin: 'peer',
          provenance: { ...input.provenance, receivedAt: nowIso, verifiedAt: nowIso },
          forked: true,
          revision: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        const saveFork = repo.put(forkId, forkRec, { expectedRevision: 0 });
        if (!saveFork.ok) return saveFork;

        const metaRepo = ctx.tx.repo(revisionSubjectMetaRepo);
        const oldMeta = metaRepo.get(payload.subjectId);
        const hashes: [string, string] = [conflictTwin.contentHash, payload.contentHash];
        const mSave = metaRepo.put(
          payload.subjectId,
          {
            subjectType: payload.subjectType,
            subjectId: payload.subjectId,
            closed: true,
            forked: true,
            forkedHashes: hashes,
            updatedAt: nowIso,
          },
          { expectedRevision: oldMeta?.revision ?? 0 },
        );
        if (!mSave.ok) return mSave;

        ctx.emit(revisionForkedEvent, {
          aggregate: { type: 'proposal_revision', id: forkId },
          revision: 1,
          payload: {
            subjectType: payload.subjectType,
            subjectId: payload.subjectId,
            revisionNo: payload.revisionNo,
            contentHashes: hashes,
            parties: payload.snapshot.parties.map((p) => ({ did: p.did, role: p.role })),
            evidence: 'revision',
            detectedAt: nowIso,
          },
        });
        return err(revisionErrors.make('MUTINY_REVISION_FORK'));
      }

      const head = latestHeadRevision(existing);
      const headNo = head?.revisionNo ?? 0;

      // V13: gap buffering when revisionNo > headNo + 1.
      if (payload.revisionNo > headNo + 1) {
        const gapKey = `${payload.subjectId}:${payload.revisionNo}`;
        const gapRepo = ctx.tx.repo(revisionGapBufferRepo);
        const oldGap = gapRepo.get(gapKey);
        const gSave = gapRepo.put(
          gapKey,
          {
            subjectId: payload.subjectId,
            revisionNo: payload.revisionNo,
            envelope: input.envelope,
            bufferedAt: nowIso,
            expiresAt: formatIsoMs(nowMs + GAP_BUFFER_TTL_MS),
          },
          { expectedRevision: oldGap?.revision ?? 0 },
        );
        if (!gSave.ok) return gSave;
        return err(revisionErrors.make('MUTINY_REVISION_GAP'));
      }

      // V14: chain continuity check.
      if (payload.revisionNo === 1) {
        if (payload.prev !== undefined) return err(revisionErrors.make('MUTINY_REVISION_CHAIN_INVALID'));
      } else if (!head || payload.prev !== head.contentHash) {
        return err(revisionErrors.make('MUTINY_REVISION_CHAIN_INVALID'));
      }

      // V06: closed/forked subject rejects new revisions.
      const meta = ctx.tx.repo(revisionSubjectMetaRepo).get(payload.subjectId)?.data;
      if (meta?.forked) return err(revisionErrors.make('MUTINY_REVISION_FORK'));
      if (meta?.closed) return err(appError('CONFLICT_STATE'));

      // V16: peer revision 1 bootstrap check.
      const snapParties = payload.snapshot.parties;
      const authorParty = snapParties.find((p) => p.did === payload.authorId);
      const localParty = snapParties.find((p) => p.did === localPrincipal);
      if (!authorParty || !localParty) {
        return err(revisionErrors.make('MUTINY_REVISION_AUTHOR_INVALID'));
      }
      if (payload.subjectType === 'cycle' && authorParty.role !== 'coordinator') {
        return err(revisionErrors.make('MUTINY_REVISION_AUTHOR_INVALID'));
      }
      if (payload.subjectType === 'trade_proposal' && head && head.authorId === payload.authorId) {
        return err(revisionErrors.make('MUTINY_REVISION_TURN'));
      }

      // V17: check referenced listing projections exist locally when port is configured.
      if (payload.revisionNo === 1 && options.hasVerifiedListingProjection) {
        for (const leg of payload.snapshot.legs) {
          for (const item of leg.items) {
            if (!options.hasVerifiedListingProjection(leg.giverId, item.listingCid)) {
              return err(revisionErrors.make('MUTINY_REVISION_PROJECTION_MISSING'));
            }
          }
        }
      }

      // V07: cycle revision may not alter parties or legIds.
      if (payload.subjectType === 'cycle' && head) {
        const sameLegs =
          head.legIds.length === payload.legIds.length &&
          [...head.legIds].sort().join(',') === [...payload.legIds].sort().join(',');
        if (!sameLegs) {
          return err(revisionErrors.make('MUTINY_REVISION_MATERIAL_FORBIDDEN'));
        }
      }

      if (payload.revisionNo === 1 && options.onBootstrapPeerRevision1) {
        const boot = await options.onBootstrapPeerRevision1(ctx, {
          subjectType: payload.subjectType,
          subjectId: payload.subjectId,
          authorId: payload.authorId,
          snapshot: payload.snapshot,
          receivedAt: nowIso,
        });
        if (!boot.ok) return boot;
      }

      const revisionId = ctx.ids.next();
      const record: ProposalRevision = {
        id: revisionId,
        tenantId: ctx.tenantId,
        subjectType: payload.subjectType,
        subjectId: payload.subjectId,
        revisionNo: payload.revisionNo,
        ...(payload.prev !== undefined ? { prev: payload.prev } : {}),
        authorId: payload.authorId,
        reason: payload.reason,
        snapshot: payload.snapshot,
        contentHash: payload.contentHash,
        legIds: payload.legIds,
        compensationLegIds: payload.compensationLegIds,
        ...(payload.normalizationId !== undefined ? { normalizationId: payload.normalizationId } : {}),
        consentDeadline: payload.snapshot.consentDeadline,
        executionWindowMs: payload.snapshot.executionWindowMs,
        createdAtClaim: env.createdAt,
        sig: env.sig,
        origin: 'peer',
        provenance: { ...input.provenance, receivedAt: nowIso, verifiedAt: nowIso },
        forked: false,
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const saved = ctx.tx.repo(proposalRevisionRepo).put(revisionId, record, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      ctx.emit(proposalRevisedEvent, {
        aggregate: { type: 'proposal_revision', id: revisionId },
        revision: saved.value.revision,
        payload: {
          subjectType: payload.subjectType,
          subjectId: payload.subjectId,
          revisionId,
          revisionNo: payload.revisionNo,
          contentHash: payload.contentHash,
          authorId: payload.authorId,
          parties: payload.snapshot.parties,
          reason: payload.reason,
          legIds: payload.legIds,
          compensationLegIds: payload.compensationLegIds,
          compensation: payload.snapshot.compensation,
          acceptedImbalances: payload.snapshot.acceptedImbalances,
          consentDeadline: payload.snapshot.consentDeadline,
          origin: 'peer',
        },
      });

      return ok({ revisionId, accepted: true });
    },
  });

  const reportFork = defineCommand({
    name: 'mutiny.revision.report_fork',
    module: REVISION_MODULE,
    capability: 'mutiny.revision.report_fork',
    idempotent: true,
    input: z.strictObject({
      subjectType: subjectTypeCoreSchema,
      subjectId: mutinyIdSchema,
      revisionNo: z.int().min(1).max(MAX_REVISIONS),
      conflictingHash: id3CidSchema,
      evidence: z.strictObject({
        kind: z.literal('consent'),
        consentId: mutinyIdSchema,
        signerDid: mutinyDidSchema,
      }),
    }),
    handler(ctx, input) {
      const nowIso = formatIsoMs(ctx.clock.now());
      const repo = ctx.tx.repo(proposalRevisionRepo);
      const q = repo.query({ where: { subjectNo: `${input.subjectId}\u0000${input.revisionNo}` }, limit: 10 });
      if (!q.ok) return q;
      const headRec = q.value.items.find((r) => r.data.subjectType === input.subjectType);
      if (!headRec) return err(appError('NOT_FOUND'));

      if (headRec.data.contentHash === input.conflictingHash) {
        return err(appError('VALIDATION_FAILED'));
      }

      const hashes: [string, string] = [headRec.data.contentHash, input.conflictingHash];
      if (!headRec.data.forked) {
        const up = repo.put(
          headRec.id,
          { ...headRec.data, forked: true, revision: headRec.revision + 1, updatedAt: nowIso },
          { expectedRevision: headRec.revision },
        );
        if (!up.ok) return up;
      }

      const metaRepo = ctx.tx.repo(revisionSubjectMetaRepo);
      const oldMeta = metaRepo.get(input.subjectId);
      const alreadyForked = oldMeta?.data.forked === true;
      const mSave = metaRepo.put(
        input.subjectId,
        {
          subjectType: input.subjectType,
          subjectId: input.subjectId,
          closed: true,
          forked: true,
          forkedHashes: hashes,
          updatedAt: nowIso,
        },
        { expectedRevision: oldMeta?.revision ?? 0 },
      );
      if (!mSave.ok) return mSave;

      if (!alreadyForked) {
        ctx.emit(revisionForkedEvent, {
          aggregate: { type: 'proposal_revision', id: headRec.id },
          revision: headRec.revision + 1,
          payload: {
            subjectType: input.subjectType,
            subjectId: input.subjectId,
            revisionNo: input.revisionNo,
            contentHashes: hashes,
            parties: headRec.data.snapshot.parties.map((p) => ({ did: p.did, role: p.role })),
            evidence: 'consent',
            detectedAt: nowIso,
          },
        });
      }

      return ok({
        subjectId: input.subjectId,
        revisionNo: input.revisionNo,
        forked: true as const,
        contentHashes: hashes,
      });
    },
  });

  const get = defineQuery({
    name: 'mutiny.revision.get',
    module: REVISION_MODULE,
    capability: 'mutiny.revision.read',
    input: z.strictObject({ revisionId: mutinyIdSchema }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const found = ctx.tx.repo(proposalRevisionRepo).get(input.revisionId);
      if (!found) return err(appError('NOT_FOUND'));
      const rev = found.data;
      const recomputed = computeRevisionContentHash({
        subjectType: rev.subjectType,
        subjectId: rev.subjectId,
        revisionNo: rev.revisionNo,
        prev: rev.prev,
        authorId: rev.authorId,
        snapshot: rev.snapshot,
      });
      return ok({
        revision: rev,
        signatureVerified: recomputed === rev.contentHash,
        syncState: rev.syncState ?? 'local_committed',
      });
    },
  });

  const listForSubject = defineQuery({
    name: 'mutiny.revision.list_for_subject',
    module: REVISION_MODULE,
    capability: 'mutiny.revision.read',
    input: z.strictObject({
      subjectType: subjectTypeCoreSchema,
      subjectId: mutinyIdSchema,
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const res = getOrderedRevisions(ctx.tx, input.subjectId);
      if (!res.ok) return res;
      const items = res.value.filter((r) => r.subjectType === input.subjectType);
      if (items.length === 0) return err(appError('NOT_FOUND'));
      const head = latestHeadRevision(items);
      const meta = ctx.tx.repo(revisionSubjectMetaRepo).get(input.subjectId)?.data;
      return ok({
        items,
        headRevisionNo: head?.revisionNo ?? items[items.length - 1]!.revisionNo,
        forked: meta?.forked === true || items.some((r) => r.forked),
      });
    },
  });

  const diff = defineQuery({
    name: 'mutiny.revision.diff',
    module: REVISION_MODULE,
    capability: 'mutiny.revision.read',
    input: z.strictObject({
      subjectId: mutinyIdSchema,
      fromRevisionNo: z.int().min(1).max(MAX_REVISIONS),
      toRevisionNo: z.int().min(1).max(MAX_REVISIONS),
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      if (input.fromRevisionNo === input.toRevisionNo) {
        return ok({ changes: [] });
      }
      const res = getOrderedRevisions(ctx.tx, input.subjectId);
      if (!res.ok) return res;
      const fromRev = res.value.find((r) => r.revisionNo === input.fromRevisionNo);
      const toRev = res.value.find((r) => r.revisionNo === input.toRevisionNo);
      if (!fromRev || !toRev) return err(appError('NOT_FOUND'));
      return ok({ changes: diffRevisionSnapshots(fromRev.snapshot, toRev.snapshot) });
    },
  });

  return {
    create,
    ingest,
    reportFork,
    get,
    listForSubject,
    diff,
    all: [create, ingest, reportFork, get, listForSubject, diff] as const,
  };
}
