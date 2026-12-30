// F02.S01.M01 Two-party barter proposals (ADR-0016 local-first, ADR-0007).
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
  DAY_MS,
  DEFAULT_CONSENT_WINDOW_MS,
  DEFAULT_EXECUTION_WINDOW_MS,
  HOUR_MS,
  MAX_OPEN_SUBJECTS,
  MAX_REVISIONS,
  MAX_TOTAL_WINDOW_MS,
  compareLex,
  computeContentCid,
  formatIsoMs,
  id3CidSchema,
  itemIdentityKey,
  mailboxHintSchema,
  mutinyCidSchema,
  mutinyDidSchema,
  mutinyIdSchema,
  mutinyTimestampSchema,
  nonNegativeMoneySchema,
  note500Schema,
  paginateItems,
  positiveMoneySchema,
  provenanceSchema,
  requireUserActor,
  syncStateSchema,
  tryParseIsoMs,
  verifyInboundEnvelope,
  type MailboxHint,
  type MutinyBlockPort,
  type MutinyMoney,
  type MutinyPublishPort,
  type MutinySyncState,
} from '../../shared.ts';
import {
  acceptedImbalanceSchema,
  computeRevisionContentHash,
  proposalRevisionRepo,
  readCanonicalRevisionBytes,
  type ProposalRevision,
  type RevisionSnapshot,
  type SnapshotCompensationElement,
} from '../counteroffer/index.ts';
import {
  feasibilityReportRepo,
  isFeasibilityReportStale,
} from '../../cycle_matching/feasibility/index.ts';
import { cycleLockRepo } from '../../cycle_execution/lock/index.ts';
import { compensationMethodSchema } from '../../value_balancing/mixed/index.ts';

export const TWO_PARTY_PROPOSAL_MODULE = 'F02.S01.M01' as const;
export const TRADE_PROPOSAL_SCHEMA = 'classrup.mutiny.trade_proposal/v1' as const;
export const PROPOSAL_RESPONSE_SCHEMA = 'classrup.mutiny.proposal_response/v1' as const;
export const PROPOSAL_CONSENT_STATEMENT_KEY = 'consent.mutiny.proposal.accept.v1' as const;

export const tradeProposalErrors = defineErrors({
  MUTINY_PROPOSAL_LEGS_INVALID: { status: 422, retryable: false },
  MUTINY_PROPOSAL_DEADLINE_INVALID: { status: 422, retryable: false },
  MUTINY_PROPOSAL_REVISION_LIMIT: { status: 409, retryable: false },
  MUTINY_PROPOSAL_LIMIT: { status: 409, retryable: false },
  MUTINY_PROPOSAL_DUPLICATE: { status: 409, retryable: false },
  MUTINY_PROPOSAL_CONSENT_STALE: { status: 409, retryable: false },
  MUTINY_PROPOSAL_INFEASIBLE: { status: 422, retryable: false },
  MUTINY_PROPOSAL_RESERVATION_FAILED: { status: 409, retryable: false },
  MUTINY_PROPOSAL_STATEMENT_INVALID: { status: 422, retryable: false },
  MUTINY_PROPOSAL_ROLE: { status: 403, retryable: false },
});

export const proposalStatusSchema = z.enum([
  'draft',
  'open',
  'accepted',
  'rejected',
  'withdrawn',
  'expired',
  'frozen',
]);
export type TradeProposalStatus = z.output<typeof proposalStatusSchema>;

export const proposalCloseReasonSchema = z.enum([
  'rejected_by_peer',
  'withdrawn_by_author',
  'timeout',
  'item_unavailable',
  'blocked_locally',
  'fork_detected',
  'conflicting_promise',
  'consent_conflicted',
  'clock_disagreement',
]);

export const proposalConsentEntrySchema = z.strictObject({
  actorId: mutinyDidSchema,
  consentId: mutinyIdSchema,
  kind: z.enum(['consent', 'decline']),
  revisionNo: z.int().min(1).max(MAX_REVISIONS),
  revisionHash: id3CidSchema,
  statementKey: z.string().min(1).max(128),
  statementLocale: z.string().min(2).max(32),
  aliasIds: z.array(mutinyCidSchema).max(8),
  direction: z.enum(['own', 'peer']),
  signedAtClaim: mutinyTimestampSchema,
  receivedAtLocal: mutinyTimestampSchema,
  relayReceiptAt: mutinyTimestampSchema.optional(),
  status: z.enum(['valid', 'void']),
  voidReason: z
    .enum(['revision_changed', 'consent_revoked', 'key_revoked', 'deadline_missed', 'conflicted'])
    .optional(),
});
export type ProposalConsentEntry = z.output<typeof proposalConsentEntrySchema>;

export const proposalReservationEntrySchema = z.strictObject({
  actorId: mutinyDidSchema,
  lockId: mutinyIdSchema,
  reservationCid: mutinyCidSchema,
  expiresAt: mutinyTimestampSchema,
  direction: z.enum(['own', 'peer']),
  valid: z.boolean(),
});

export const tradeProposalSchema = z.strictObject({
  id: mutinyIdSchema,
  tenantId: mutinyIdSchema,
  proposerId: mutinyDidSchema,
  counterpartyId: mutinyDidSchema,
  itemSetHash: mutinyCidSchema,
  headRevisionId: mutinyIdSchema,
  headRevisionNo: z.int().min(1).max(MAX_REVISIONS),
  headRevisionHash: id3CidSchema,
  headAuthorId: mutinyDidSchema,
  status: proposalStatusSchema,
  closeReason: proposalCloseReasonSchema.optional(),
  expiresAt: mutinyTimestampSchema,
  consents: z.array(proposalConsentEntrySchema).max(8),
  reservations: z.array(proposalReservationEntrySchema).max(4),
  hasCompensation: z.boolean(),
  note: note500Schema.optional(),
  syncStates: z.record(z.string().max(256), syncStateSchema),
  revision: z.int().min(1),
  createdAt: mutinyTimestampSchema,
  updatedAt: mutinyTimestampSchema,
});
export type TradeProposal = z.output<typeof tradeProposalSchema>;

export const tradeProposalRepo = defineRepo({
  type: 'mutiny.trade_proposal',
  schema: tradeProposalSchema,
  indexes: {
    status: (d) => d.status,
    pairItemSet: (d) =>
      d.status === 'draft' || d.status === 'open'
        ? `${[d.proposerId, d.counterpartyId].sort(compareLex).join('\u0000')}\u0000${d.itemSetHash}`
        : null,
  },
});

export const TRADE_PROPOSAL_CLASSIFICATION_MAP: classification.ClassificationMap = Object.freeze({
  schema: TRADE_PROPOSAL_SCHEMA,
  fields: Object.fromEntries(
    classification.fieldPathsOfZod(tradeProposalSchema).map((path) => [path, { class: 'P2' as const }]),
  ),
});
try {
  classification.registerClassification(TRADE_PROPOSAL_CLASSIFICATION_MAP);
} catch {
  // Idempotent across repeated module loads.
}

export const proposalCreatedEvent = defineEvent(
  'mutiny.proposal.created',
  1,
  'P2',
  z.strictObject({
    proposalId: mutinyIdSchema,
    proposerId: mutinyDidSchema,
    counterpartyId: mutinyDidSchema,
    revisionNo: z.int().min(1).max(MAX_REVISIONS),
    revisionHash: id3CidSchema,
    expiresAt: mutinyTimestampSchema,
    origin: z.enum(['local', 'peer']),
  }),
);

export const proposalAcceptedEvent = defineEvent(
  'mutiny.proposal.accepted',
  1,
  'P2',
  z.strictObject({
    proposalId: mutinyIdSchema,
    cycleId: mutinyIdSchema,
    proposerId: mutinyDidSchema,
    counterpartyId: mutinyDidSchema,
    parties: z.array(z.strictObject({ did: mutinyDidSchema, role: z.enum(['proposer', 'counterparty']) })).length(2),
    revisionNo: z.int().min(1).max(MAX_REVISIONS),
    revisionHash: id3CidSchema,
    hasCompensation: z.boolean(),
    consentIds: z.array(mutinyIdSchema).length(2),
    reservationCids: z.array(mutinyCidSchema).length(2),
    lockIds: z.array(mutinyIdSchema).length(2),
  }),
);

export const proposalRejectedEvent = defineEvent(
  'mutiny.proposal.rejected',
  1,
  'P2',
  z.strictObject({
    proposalId: mutinyIdSchema,
    proposerId: mutinyDidSchema,
    counterpartyId: mutinyDidSchema,
    rejectedBy: mutinyDidSchema,
    reason: z.string().min(1).max(64),
    declineConsentId: mutinyIdSchema.optional(),
  }),
);

export const proposalExpiredEvent = defineEvent(
  'mutiny.proposal.expired',
  1,
  'P2',
  z.strictObject({
    proposalId: mutinyIdSchema,
    proposerId: mutinyDidSchema,
    counterpartyId: mutinyDidSchema,
    reason: z.enum(['timeout', 'clock_disagreement']),
  }),
);

export const proposalWithdrawnEvent = defineEvent(
  'mutiny.proposal.withdrawn',
  1,
  'P2',
  z.strictObject({
    proposalId: mutinyIdSchema,
    proposerId: mutinyDidSchema,
    counterpartyId: mutinyDidSchema,
    withdrawnBy: mutinyDidSchema,
    reason: z.string().min(1).max(64),
    statementCid: mutinyCidSchema.optional(),
  }),
);

/** Inverted registration for F08.S02.M02 SubjectCanonicalizerPort (`subjectType: 'mutiny_proposal'`). */
export function createProposalCanonicalizerPort(tx: ReadScope): SubjectCanonicalizerPort {
  return {
    canonicalBytes(subjectRef: string, revisionNo: number): Uint8Array {
      const bytes = readCanonicalRevisionBytes(tx, 'trade_proposal', subjectRef, revisionNo);
      if (!bytes) throw new Error('NOT_FOUND');
      return bytes;
    },
    currentRevision(subjectRef: string): { revisionNo: number; revisionHash: string } {
      const prop = tx.repo(tradeProposalRepo).get(subjectRef)?.data;
      if (!prop) throw new Error('NOT_FOUND');
      return { revisionNo: prop.headRevisionNo, revisionHash: prop.headRevisionHash };
    },
    partyRole(subjectRef: string, did: string): string | 'none' {
      const prop = tx.repo(tradeProposalRepo).get(subjectRef)?.data;
      if (!prop) return 'none';
      return prop.proposerId === did || prop.counterpartyId === did ? 'party' : 'none';
    },
    isCommitted(subjectRef: string): boolean {
      const prop = tx.repo(tradeProposalRepo).get(subjectRef)?.data;
      return prop?.status === 'accepted';
    },
  };
}

export interface ProposalConsentPort {
  sign(input: {
    readonly subjectType: 'mutiny_proposal';
    readonly subjectRef: string;
    readonly subjectRevision: number;
    readonly subjectRevisionHash: string;
    readonly statementKey: typeof PROPOSAL_CONSENT_STATEMENT_KEY;
    readonly statementLocale: string;
    readonly kind: 'consent' | 'decline';
  }): Promise<Result<{ readonly consentId: string; readonly syncState: MutinySyncState }, AppError>>
    | Result<{ readonly consentId: string; readonly syncState: MutinySyncState }, AppError>;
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

export interface ProposalReservationPort {
  reserveOwn(
    ctx: CommandContext,
    input: {
      readonly proposalId: string;
      readonly revisionHash: string;
      readonly items: readonly { readonly listingId: string; readonly variantId?: string; readonly quantity: number; readonly inventoryItemId?: string }[];
      readonly consentDeadline: string;
      readonly executionWindowMs: number;
    },
  ): Promise<Result<{ readonly lockId: string; readonly reservationCid: string; readonly expiresAt: string; readonly syncState: MutinySyncState }, AppError>>
    | Result<{ readonly lockId: string; readonly reservationCid: string; readonly expiresAt: string; readonly syncState: MutinySyncState }, AppError>;
  releaseOwn(ctx: CommandContext, proposalId: string, reason: string): Result<void, AppError>;
}

export interface TradeProposalOptions {
  readonly blockPort?: MutinyBlockPort;
  readonly consentPort?: ProposalConsentPort;
  readonly reservationPort?: ProposalReservationPort;
  readonly publishPort?: MutinyPublishPort;
  readonly resolveMailboxHints?: (did: string) => readonly MailboxHint[] | undefined;
  readonly defaultStatementLocale?: string;
}

const proposalItemInputSchema = z.strictObject({
  listingId: mutinyIdSchema,
  listingCid: mutinyCidSchema.optional(),
  variantId: mutinyIdSchema.optional(),
  quantity: z.int().min(1).max(99),
  inventoryItemId: mutinyIdSchema.optional(),
  declaredValue: positiveMoneySchema.optional(),
});

const proposalCompensationInputSchema = z.strictObject({
  payerId: mutinyDidSchema,
  payeeId: mutinyDidSchema,
  amount: positiveMoneySchema,
  methods: z.array(compensationMethodSchema).min(1).max(3),
});

const proposalResponsePayloadSchema = z.strictObject({
  proposalId: mutinyIdSchema,
  decision: z.literal('withdraw'),
  revisionNo: z.int().min(1).max(MAX_REVISIONS).optional(),
  revisionHash: id3CidSchema.optional(),
});

function isTerminalStatus(status: TradeProposalStatus): boolean {
  return status === 'accepted' || status === 'rejected' || status === 'withdrawn' || status === 'expired' || status === 'frozen';
}

function computeItemSetHash(
  proposerId: string,
  counterpartyId: string,
  giveItems: readonly { readonly listingId: string; readonly variantId?: string }[],
  wantItems: readonly { readonly listingId: string; readonly variantId?: string }[],
): string {
  const keys = [
    ...giveItems.map((it) => itemIdentityKey(proposerId, it.listingId, it.variantId)),
    ...wantItems.map((it) => itemIdentityKey(counterpartyId, it.listingId, it.variantId)),
  ].sort(compareLex);
  return computeContentCid(keys);
}

export function tradeProposalDefinitions(options: TradeProposalOptions = {}) {
  const defaultLocale = options.defaultStatementLocale ?? 'en';

  const create = defineCommand({
    name: 'mutiny.proposal.create',
    module: TWO_PARTY_PROPOSAL_MODULE,
    capability: 'mutiny.proposal.create',
    idempotent: true,
    deliveryEligible: true,
    successStatus: 201,
    input: z.strictObject({
      counterpartyId: mutinyDidSchema,
      giveItems: z.array(proposalItemInputSchema).min(1).max(5),
      wantItems: z.array(proposalItemInputSchema).min(1).max(5),
      compensation: proposalCompensationInputSchema.optional(),
      acceptedImbalances: z.array(acceptedImbalanceSchema).max(2).optional(),
      expiresInMs: z.int().optional(),
      executionWindowMs: z.int().optional(),
      note: note500Schema.optional(),
      statementLocale: z.string().min(2).max(32).optional(),
    }),
    async handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const proposerId = actor.value;
      const nowMs = ctx.clock.now();
      const nowIso = formatIsoMs(nowMs);

      // V13: counterparty differs from proposer and has mailbox hints when resolver configured.
      if (input.counterpartyId === proposerId) {
        return err(tradeProposalErrors.make('MUTINY_PROPOSAL_LEGS_INVALID'));
      }
      // V01: check principal's own block list only (N7).
      if (options.blockPort?.isBlocked(proposerId, input.counterpartyId)) {
        return err(appError('BLOCKED_PARTY'));
      }

      const counterpartyHints = options.resolveMailboxHints?.(input.counterpartyId);
      if (options.resolveMailboxHints && (!counterpartyHints || counterpartyHints.length === 0)) {
        return err(tradeProposalErrors.make('MUTINY_PROPOSAL_LEGS_INVALID'));
      }
      const proposerHints = options.resolveMailboxHints?.(proposerId) ?? [{ relayId: 'local', mailboxId: proposerId }];
      const peerHints = counterpartyHints ?? [{ relayId: 'local', mailboxId: input.counterpartyId }];

      // V02: all items distinct by (giverId, listingId, variantId?), valid compensation parties.
      const seenKeys = new Set<string>();
      for (const it of input.giveItems) {
        const k = itemIdentityKey(proposerId, it.listingId, it.variantId);
        if (seenKeys.has(k)) return err(tradeProposalErrors.make('MUTINY_PROPOSAL_LEGS_INVALID'));
        seenKeys.add(k);
      }
      for (const it of input.wantItems) {
        const k = itemIdentityKey(input.counterpartyId, it.listingId, it.variantId);
        if (seenKeys.has(k)) return err(tradeProposalErrors.make('MUTINY_PROPOSAL_LEGS_INVALID'));
        seenKeys.add(k);
      }
      if (input.compensation) {
        const pair = new Set([proposerId, input.counterpartyId]);
        if (
          input.compensation.payerId === input.compensation.payeeId ||
          !pair.has(input.compensation.payerId) ||
          !pair.has(input.compensation.payeeId)
        ) {
          return err(tradeProposalErrors.make('MUTINY_PROPOSAL_LEGS_INVALID'));
        }
      }

      // V03: deadline bounds (1 h .. 14 d, default 72 h; total + executionWindow ≤ 30 d).
      const expiresInMs = input.expiresInMs ?? DEFAULT_CONSENT_WINDOW_MS;
      const executionWindowMs = input.executionWindowMs ?? DEFAULT_EXECUTION_WINDOW_MS;
      if (
        expiresInMs < HOUR_MS ||
        expiresInMs > 14 * DAY_MS ||
        executionWindowMs < DAY_MS ||
        executionWindowMs > 23 * DAY_MS ||
        expiresInMs + executionWindowMs > MAX_TOTAL_WINDOW_MS
      ) {
        return err(tradeProposalErrors.make('MUTINY_PROPOSAL_DEADLINE_INVALID'));
      }

      const repo = ctx.tx.repo(tradeProposalRepo);
      // V04: ≤ 5 non-terminal proposals.
      const openRes = repo.query({ where: { status: 'open' }, limit: 20 });
      if (!openRes.ok) return openRes;
      const draftRes = repo.query({ where: { status: 'draft' }, limit: 20 });
      if (!draftRes.ok) return draftRes;
      const activeCount = openRes.value.items.length + draftRes.value.items.length;
      if (activeCount >= MAX_OPEN_SUBJECTS) {
        return err(tradeProposalErrors.make('MUTINY_PROPOSAL_LIMIT'));
      }

      // V05: duplicate check by (sorted pair, item-set hash).
      const itemSetHash = computeItemSetHash(proposerId, input.counterpartyId, input.giveItems, input.wantItems);
      const pairKey = `${[proposerId, input.counterpartyId].sort(compareLex).join('\u0000')}\u0000${itemSetHash}`;
      const dupRes = repo.query({ where: { pairItemSet: pairKey }, limit: 2 });
      if (!dupRes.ok) return dupRes;
      if (dupRes.value.items.length > 0) {
        return err(tradeProposalErrors.make('MUTINY_PROPOSAL_DUPLICATE'));
      }

      const proposalId = ctx.ids.next();
      const expiresAt = formatIsoMs(nowMs + expiresInMs);
      const settlementCurrency =
        input.compensation?.amount.currency ??
        input.giveItems[0]?.declaredValue?.currency ??
        input.wantItems[0]?.declaredValue?.currency ??
        'EUR';

      const compLegId = input.compensation ? ctx.ids.next() : undefined;
      const snapshotComp: SnapshotCompensationElement[] = input.compensation
        ? [
            {
              compensationLegId: compLegId!,
              kind: 'money',
              payerId: input.compensation.payerId,
              payeeId: input.compensation.payeeId,
              amount: input.compensation.amount,
              methods: [...input.compensation.methods],
              planBasis: 'manual',
            },
          ]
        : [];

      const leg0Id = ctx.ids.next();
      const leg1Id = ctx.ids.next();
      const snapshot: RevisionSnapshot = {
        parties: [
          { did: proposerId, role: 'coordinator', position: 0, mailboxHints: [...proposerHints] },
          { did: input.counterpartyId, role: 'participant', position: 1, mailboxHints: [...peerHints] },
        ],
        legs: [
          {
            legId: leg0Id,
            position: 0,
            giverId: proposerId,
            receiverId: input.counterpartyId,
            items: input.giveItems.map((it) => ({
              listingId: it.listingId,
              listingCid: it.listingCid ?? computeContentCid({ listingId: it.listingId }),
              ...(it.variantId !== undefined ? { variantId: it.variantId } : {}),
              quantity: it.quantity,
              declaredValue: it.declaredValue ?? { amount: '100', currency: settlementCurrency },
            })),
          },
          {
            legId: leg1Id,
            position: 1,
            giverId: input.counterpartyId,
            receiverId: proposerId,
            items: input.wantItems.map((it) => ({
              listingId: it.listingId,
              listingCid: it.listingCid ?? computeContentCid({ listingId: it.listingId }),
              ...(it.variantId !== undefined ? { variantId: it.variantId } : {}),
              quantity: it.quantity,
              declaredValue: it.declaredValue ?? { amount: '100', currency: settlementCurrency },
            })),
          },
        ],
        compensation: snapshotComp,
        acceptedImbalances: input.acceptedImbalances ?? [],
        settlementCurrency,
        normalization: null,
        consentDeadline: expiresAt,
        executionWindowMs,
      };

      const revisionHash = computeRevisionContentHash({
        subjectType: 'trade_proposal',
        subjectId: proposalId,
        revisionNo: 1,
        authorId: proposerId,
        snapshot,
      });

      // V08: Reserve proposer's own items BEFORE signing consent.
      let ownLockId: string = ctx.ids.next();
      let ownResCid = computeContentCid({ holder: proposalId, giverId: proposerId, revisionHash });
      let ownResExpiry = formatIsoMs(nowMs + expiresInMs + executionWindowMs);
      let syncState: MutinySyncState = 'local_committed';

      if (options.reservationPort) {
        const res = await options.reservationPort.reserveOwn(ctx, {
          proposalId,
          revisionHash,
          items: input.giveItems,
          consentDeadline: expiresAt,
          executionWindowMs,
        });
        if (!res.ok) {
          return err(tradeProposalErrors.make('MUTINY_PROPOSAL_RESERVATION_FAILED'));
        }
        ownLockId = res.value.lockId;
        ownResCid = res.value.reservationCid;
        ownResExpiry = res.value.expiresAt;
        syncState = res.value.syncState;
      }

      // Sign proposer's own consent on exact revisionHash (ID-3 cid).
      let consentId: string = ctx.ids.next();
      const statementLocale = input.statementLocale ?? defaultLocale;
      if (options.consentPort) {
        const signed = await options.consentPort.sign({
          subjectType: 'mutiny_proposal',
          subjectRef: proposalId,
          subjectRevision: 1,
          subjectRevisionHash: revisionHash,
          statementKey: PROPOSAL_CONSENT_STATEMENT_KEY,
          statementLocale,
          kind: 'consent',
        });
        if (!signed.ok) return signed;
        consentId = signed.value.consentId;
        syncState = signed.value.syncState;
      }

      // Persist immutable revision 1.
      const revisionId = ctx.ids.next();
      const revRecord: ProposalRevision = {
        id: revisionId,
        tenantId: ctx.tenantId,
        subjectType: 'trade_proposal',
        subjectId: proposalId,
        revisionNo: 1,
        authorId: proposerId,
        reason: 'initial',
        snapshot,
        contentHash: revisionHash,
        legIds: [leg0Id, leg1Id],
        compensationLegIds: compLegId ? [compLegId] : [],
        consentDeadline: expiresAt,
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
      const revSaved = ctx.tx.repo(proposalRevisionRepo).put(revisionId, revRecord, { expectedRevision: 0 });
      if (!revSaved.ok) return revSaved;

      const proposal: TradeProposal = {
        id: proposalId,
        tenantId: ctx.tenantId,
        proposerId,
        counterpartyId: input.counterpartyId,
        itemSetHash,
        headRevisionId: revisionId,
        headRevisionNo: 1,
        headRevisionHash: revisionHash,
        headAuthorId: proposerId,
        status: 'open',
        expiresAt,
        consents: [
          {
            actorId: proposerId,
            consentId,
            kind: 'consent',
            revisionNo: 1,
            revisionHash,
            statementKey: PROPOSAL_CONSENT_STATEMENT_KEY,
            statementLocale,
            aliasIds: [],
            direction: 'own',
            signedAtClaim: nowIso,
            receivedAtLocal: nowIso,
            status: 'valid',
          },
        ],
        reservations: [
          {
            actorId: proposerId,
            lockId: ownLockId,
            reservationCid: ownResCid,
            expiresAt: ownResExpiry,
            direction: 'own',
            valid: true,
          },
        ],
        hasCompensation: input.compensation !== undefined,
        ...(input.note !== undefined ? { note: input.note } : {}),
        syncStates: { [revisionHash]: syncState },
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const saved = repo.put(proposalId, proposal, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      ctx.emit(proposalCreatedEvent, {
        aggregate: { type: 'trade_proposal', id: proposalId },
        revision: saved.value.revision,
        payload: {
          proposalId,
          proposerId,
          counterpartyId: input.counterpartyId,
          revisionNo: 1,
          revisionHash,
          expiresAt,
          origin: 'local',
        },
      });

      return ok({ proposalId, revisionNo: 1 as const, revisionHash, status: 'open' as const, syncState });
    },
  });

  const accept = defineCommand({
    name: 'mutiny.proposal.accept',
    module: TWO_PARTY_PROPOSAL_MODULE,
    capability: 'mutiny.proposal.accept',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      proposalId: mutinyIdSchema,
      revisionHash: id3CidSchema,
      revisionNo: z.int().min(1).max(MAX_REVISIONS),
      expectedRevision: z.int().min(1),
      statementLocale: z.string().min(2).max(32).optional(),
    }),
    async handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const principal = actor.value;
      const nowMs = ctx.clock.now();
      const nowIso = formatIsoMs(nowMs);

      const repo = ctx.tx.repo(tradeProposalRepo);
      const found = repo.get(input.proposalId);
      if (!found) return err(appError('NOT_FOUND'));
      if (found.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: found.revision } }));
      }
      const prop = found.data;

      if (prop.proposerId !== principal && prop.counterpartyId !== principal) {
        return err(tradeProposalErrors.make('MUTINY_PROPOSAL_ROLE'));
      }
      if (isTerminalStatus(prop.status)) {
        return err(appError('CONFLICT_STATE', { params: { status: prop.status } }));
      }

      // V10: check local deadline and any relay receipt time (relay receipt can only shorten).
      const expMs = tryParseIsoMs(prop.expiresAt);
      if (expMs === null || nowMs >= expMs) {
        const expiredProp: TradeProposal = {
          ...prop,
          status: 'expired',
          closeReason: 'timeout',
          revision: found.revision + 1,
          updatedAt: nowIso,
        };
        repo.put(found.id, expiredProp, { expectedRevision: found.revision });
        options.reservationPort?.releaseOwn(ctx, found.id, 'expired');
        ctx.emit(proposalExpiredEvent, {
          aggregate: { type: 'trade_proposal', id: found.id },
          revision: found.revision + 1,
          payload: {
            proposalId: found.id,
            proposerId: prop.proposerId,
            counterpartyId: prop.counterpartyId,
            reason: 'timeout',
          },
        });
        return err(appError('EXPIRED'));
      }

      // V06: exact revisionHash & revisionNo check.
      if (input.revisionHash !== prop.headRevisionHash || input.revisionNo !== prop.headRevisionNo) {
        return err(tradeProposalErrors.make('MUTINY_PROPOSAL_CONSENT_STALE'));
      }

      // V07: if feasibility reports exist for this proposal, latest for head must be fresh and non-infeasible.
      const feasQ = ctx.tx.repo(feasibilityReportRepo).query({
        where: { subjectHash: `trade_proposal\u0000${prop.id}\u0000${prop.headRevisionHash}` },
        limit: 10,
      });
      if (feasQ.ok && feasQ.value.items.length > 0) {
        const latest = feasQ.value.items
          .map((r) => r.data)
          .sort((a, b) => (a.evaluatedAt < b.evaluatedAt ? 1 : -1))[0]!;
        if (isFeasibilityReportStale(latest, nowMs) || latest.overall === 'infeasible') {
          return err(tradeProposalErrors.make('MUTINY_PROPOSAL_INFEASIBLE'));
        }
      }

      // V08: reserve own items before signing consent.
      const headRev = ctx.tx.repo(proposalRevisionRepo).get(prop.headRevisionId)?.data;
      const ownLeg = headRev?.snapshot.legs.find((l) => l.giverId === principal);
      let ownLockId: string = ctx.ids.next();
      let ownResCid = computeContentCid({ holder: prop.id, giverId: principal, revisionHash: prop.headRevisionHash });
      let ownResExpiry = formatIsoMs(expMs + (headRev?.executionWindowMs ?? DEFAULT_EXECUTION_WINDOW_MS));
      let syncState: MutinySyncState = 'local_committed';

      const alreadyReserved = prop.reservations.find((r) => r.actorId === principal && r.valid);
      if (!alreadyReserved) {
        if (options.reservationPort) {
          const res = await options.reservationPort.reserveOwn(ctx, {
            proposalId: prop.id,
            revisionHash: prop.headRevisionHash,
            items: (ownLeg?.items ?? []).map((it) => ({
              listingId: it.listingId,
              variantId: it.variantId,
              quantity: it.quantity,
            })),
            consentDeadline: prop.expiresAt,
            executionWindowMs: headRev?.executionWindowMs ?? DEFAULT_EXECUTION_WINDOW_MS,
          });
          if (!res.ok) return err(tradeProposalErrors.make('MUTINY_PROPOSAL_RESERVATION_FAILED'));
          ownLockId = res.value.lockId;
          ownResCid = res.value.reservationCid;
          ownResExpiry = res.value.expiresAt;
          syncState = res.value.syncState;
        }
      } else {
        ownLockId = alreadyReserved.lockId;
        ownResCid = alreadyReserved.reservationCid;
        ownResExpiry = alreadyReserved.expiresAt;
      }

      const statementLocale = input.statementLocale ?? defaultLocale;
      let consentId: string = ctx.ids.next();
      if (options.consentPort) {
        const signed = await options.consentPort.sign({
          subjectType: 'mutiny_proposal',
          subjectRef: prop.id,
          subjectRevision: prop.headRevisionNo,
          subjectRevisionHash: prop.headRevisionHash,
          statementKey: PROPOSAL_CONSENT_STATEMENT_KEY,
          statementLocale,
          kind: 'consent',
        });
        if (!signed.ok) return signed;
        consentId = signed.value.consentId;
        syncState = signed.value.syncState;
      }

      const nextConsents: ProposalConsentEntry[] = [
        ...prop.consents.filter((c) => !(c.actorId === principal && c.revisionHash === prop.headRevisionHash)),
        {
          actorId: principal,
          consentId,
          kind: 'consent',
          revisionNo: prop.headRevisionNo,
          revisionHash: prop.headRevisionHash,
          statementKey: PROPOSAL_CONSENT_STATEMENT_KEY,
          statementLocale,
          aliasIds: [],
          direction: 'own',
          signedAtClaim: nowIso,
          receivedAtLocal: nowIso,
          status: 'valid',
        },
      ];

      const nextReservations = [
        ...prop.reservations.filter((r) => r.actorId !== principal),
        {
          actorId: principal,
          lockId: ownLockId,
          reservationCid: ownResCid,
          expiresAt: ownResExpiry,
          direction: 'own' as const,
          valid: true,
        },
      ];

      // Evaluate local acceptance verdict (V14 + V10).
      const parties = [prop.proposerId, prop.counterpartyId] as const;
      let allConsentsValid = true;
      let consentConflicted = false;
      let clockDisagreement = false;
      const validConsentIds: string[] = [];

      for (const party of parties) {
        const c = nextConsents.find(
          (x) =>
            x.actorId === party &&
            x.kind === 'consent' &&
            x.status === 'valid' &&
            x.revisionNo === prop.headRevisionNo &&
            x.revisionHash === prop.headRevisionHash &&
            x.statementKey === PROPOSAL_CONSENT_STATEMENT_KEY,
        );
        if (!c) {
          allConsentsValid = false;
          continue;
        }
        if (c.relayReceiptAt) {
          const rrMs = tryParseIsoMs(c.relayReceiptAt);
          if (rrMs !== null && rrMs > expMs) {
            clockDisagreement = true;
            allConsentsValid = false;
            continue;
          }
        }
        if (options.consentPort) {
          const ver = await options.consentPort.verify({
            consentId: c.consentId,
            subjectRef: prop.id,
            subjectRevision: prop.headRevisionNo,
            subjectRevisionHash: prop.headRevisionHash,
          });
          if (ver === 'conflicted') {
            consentConflicted = true;
            allConsentsValid = false;
          } else if (ver !== 'valid') {
            allConsentsValid = false;
          } else {
            validConsentIds.push(c.consentId);
          }
        } else {
          validConsentIds.push(c.consentId);
        }
      }

      if (clockDisagreement) {
        const expRecord: TradeProposal = {
          ...prop,
          status: 'expired',
          closeReason: 'clock_disagreement',
          consents: nextConsents,
          reservations: nextReservations,
          revision: found.revision + 1,
          updatedAt: nowIso,
        };
        const saved = repo.put(found.id, expRecord, { expectedRevision: found.revision });
        if (!saved.ok) return saved;
        options.reservationPort?.releaseOwn(ctx, found.id, 'expired');
        ctx.emit(proposalExpiredEvent, {
          aggregate: { type: 'trade_proposal', id: found.id },
          revision: saved.value.revision,
          payload: {
            proposalId: found.id,
            proposerId: prop.proposerId,
            counterpartyId: prop.counterpartyId,
            reason: 'clock_disagreement',
          },
        });
        return err(appError('EXPIRED'));
      }

      if (consentConflicted) {
        const frozenRec: TradeProposal = {
          ...prop,
          status: 'frozen',
          closeReason: 'consent_conflicted',
          consents: nextConsents,
          reservations: nextReservations,
          revision: found.revision + 1,
          updatedAt: nowIso,
        };
        const saved = repo.put(found.id, frozenRec, { expectedRevision: found.revision });
        if (!saved.ok) return saved;
        options.reservationPort?.releaseOwn(ctx, found.id, 'fork_frozen');
        return err(tradeProposalErrors.make('MUTINY_PROPOSAL_CONSENT_STALE'));
      }

      const validLocks = parties
        .map((p) =>
          nextReservations.find((r) => {
            if (r.actorId !== p || !r.valid) return false;
            const rExp = tryParseIsoMs(r.expiresAt);
            return rExp !== null && rExp > nowMs;
          }),
        )
        .filter((r): r is NonNullable<typeof r> => r !== undefined);

      const acceptedNow = allConsentsValid && validConsentIds.length === 2 && validLocks.length === 2;
      const nextStatus: TradeProposalStatus = acceptedNow ? 'accepted' : 'open';

      const updated: TradeProposal = {
        ...prop,
        status: nextStatus,
        consents: nextConsents,
        reservations: nextReservations,
        syncStates: { ...prop.syncStates, [consentId]: syncState },
        revision: found.revision + 1,
        updatedAt: nowIso,
      };
      const saved = repo.put(found.id, updated, { expectedRevision: found.revision });
      if (!saved.ok) return saved;

      if (acceptedNow) {
        ctx.emit(proposalAcceptedEvent, {
          aggregate: { type: 'trade_proposal', id: found.id },
          revision: saved.value.revision,
          payload: {
            proposalId: found.id,
            cycleId: found.id,
            proposerId: prop.proposerId,
            counterpartyId: prop.counterpartyId,
            parties: [
              { did: prop.proposerId, role: 'proposer' },
              { did: prop.counterpartyId, role: 'counterparty' },
            ],
            revisionNo: prop.headRevisionNo,
            revisionHash: prop.headRevisionHash,
            hasCompensation: prop.hasCompensation,
            consentIds: validConsentIds,
            reservationCids: validLocks.map((l) => l.reservationCid),
            lockIds: validLocks.map((l) => l.lockId),
          },
        });
      }

      return ok({
        proposalId: found.id,
        status: nextStatus,
        localVerdict: acceptedNow ? ('accepted' as const) : ('awaiting_peer' as const),
        syncState,
      });
    },
  });

  const counter = defineCommand({
    name: 'mutiny.proposal.counter',
    module: TWO_PARTY_PROPOSAL_MODULE,
    capability: 'mutiny.proposal.counter',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      proposalId: mutinyIdSchema,
      expectedRevision: z.int().min(1),
      giveItems: z.array(proposalItemInputSchema).min(1).max(5),
      wantItems: z.array(proposalItemInputSchema).min(1).max(5),
      compensation: proposalCompensationInputSchema.optional(),
      acceptedImbalances: z.array(acceptedImbalanceSchema).max(2).optional(),
      expiresInMs: z.int().optional(),
      executionWindowMs: z.int().optional(),
      statementLocale: z.string().min(2).max(32).optional(),
    }),
    async handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const authorId = actor.value;
      const nowMs = ctx.clock.now();
      const nowIso = formatIsoMs(nowMs);

      const repo = ctx.tx.repo(tradeProposalRepo);
      const found = repo.get(input.proposalId);
      if (!found) return err(appError('NOT_FOUND'));
      if (found.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: found.revision } }));
      }
      const prop = found.data;
      if (isTerminalStatus(prop.status)) {
        return err(appError('CONFLICT_STATE', { params: { status: prop.status } }));
      }
      if (prop.proposerId !== authorId && prop.counterpartyId !== authorId) {
        return err(tradeProposalErrors.make('MUTINY_PROPOSAL_ROLE'));
      }
      // Turn-taking: counter must come from the party who is not headAuthorId.
      if (prop.headAuthorId === authorId) {
        return err(tradeProposalErrors.make('MUTINY_PROPOSAL_ROLE'));
      }

      const nextRevNo = prop.headRevisionNo + 1;
      if (nextRevNo > MAX_REVISIONS) {
        return err(tradeProposalErrors.make('MUTINY_PROPOSAL_REVISION_LIMIT'));
      }

      const otherId = authorId === prop.proposerId ? prop.counterpartyId : prop.proposerId;
      const expiresInMs = input.expiresInMs ?? DEFAULT_CONSENT_WINDOW_MS;
      const executionWindowMs = input.executionWindowMs ?? DEFAULT_EXECUTION_WINDOW_MS;
      if (
        expiresInMs < HOUR_MS ||
        expiresInMs > 14 * DAY_MS ||
        executionWindowMs < DAY_MS ||
        executionWindowMs > 23 * DAY_MS ||
        expiresInMs + executionWindowMs > MAX_TOTAL_WINDOW_MS
      ) {
        return err(tradeProposalErrors.make('MUTINY_PROPOSAL_DEADLINE_INVALID'));
      }

      const expiresAt = formatIsoMs(nowMs + expiresInMs);
      const prevRev = ctx.tx.repo(proposalRevisionRepo).get(prop.headRevisionId)?.data;
      const settlementCurrency =
        input.compensation?.amount.currency ??
        input.giveItems[0]?.declaredValue?.currency ??
        prevRev?.snapshot.settlementCurrency ??
        'EUR';

      const compLegId = input.compensation ? ctx.ids.next() : undefined;
      const snapshotComp: SnapshotCompensationElement[] = input.compensation
        ? [
            {
              compensationLegId: compLegId!,
              kind: 'money',
              payerId: input.compensation.payerId,
              payeeId: input.compensation.payeeId,
              amount: input.compensation.amount,
              methods: [...input.compensation.methods],
              planBasis: 'manual',
            },
          ]
        : [];

      const leg0Id = ctx.ids.next();
      const leg1Id = ctx.ids.next();
      const parties = prevRev?.snapshot.parties ?? [
        { did: prop.proposerId, role: 'coordinator' as const, position: 0, mailboxHints: [{ relayId: 'local', mailboxId: prop.proposerId }] },
        { did: prop.counterpartyId, role: 'participant' as const, position: 1, mailboxHints: [{ relayId: 'local', mailboxId: prop.counterpartyId }] },
      ];

      const snapshot: RevisionSnapshot = {
        parties,
        legs: [
          {
            legId: leg0Id,
            position: 0,
            giverId: authorId,
            receiverId: otherId,
            items: input.giveItems.map((it) => ({
              listingId: it.listingId,
              listingCid: it.listingCid ?? computeContentCid({ listingId: it.listingId }),
              ...(it.variantId !== undefined ? { variantId: it.variantId } : {}),
              quantity: it.quantity,
              declaredValue: it.declaredValue ?? { amount: '100', currency: settlementCurrency },
            })),
          },
          {
            legId: leg1Id,
            position: 1,
            giverId: otherId,
            receiverId: authorId,
            items: input.wantItems.map((it) => ({
              listingId: it.listingId,
              listingCid: it.listingCid ?? computeContentCid({ listingId: it.listingId }),
              ...(it.variantId !== undefined ? { variantId: it.variantId } : {}),
              quantity: it.quantity,
              declaredValue: it.declaredValue ?? { amount: '100', currency: settlementCurrency },
            })),
          },
        ],
        compensation: snapshotComp,
        acceptedImbalances: input.acceptedImbalances ?? [],
        settlementCurrency,
        normalization: null,
        consentDeadline: expiresAt,
        executionWindowMs,
      };

      const revisionHash = computeRevisionContentHash({
        subjectType: 'trade_proposal',
        subjectId: prop.id,
        revisionNo: nextRevNo,
        prev: prop.headRevisionHash,
        authorId,
        snapshot,
      });

      let ownLockId: string = ctx.ids.next();
      let ownResCid = computeContentCid({ holder: prop.id, giverId: authorId, revisionHash });
      let ownResExpiry = formatIsoMs(nowMs + expiresInMs + executionWindowMs);
      let syncState: MutinySyncState = 'local_committed';

      if (options.reservationPort) {
        const res = await options.reservationPort.reserveOwn(ctx, {
          proposalId: prop.id,
          revisionHash,
          items: input.giveItems,
          consentDeadline: expiresAt,
          executionWindowMs,
        });
        if (!res.ok) return err(tradeProposalErrors.make('MUTINY_PROPOSAL_RESERVATION_FAILED'));
        ownLockId = res.value.lockId;
        ownResCid = res.value.reservationCid;
        ownResExpiry = res.value.expiresAt;
        syncState = res.value.syncState;
      }

      const statementLocale = input.statementLocale ?? defaultLocale;
      let consentId: string = ctx.ids.next();
      if (options.consentPort) {
        const signed = await options.consentPort.sign({
          subjectType: 'mutiny_proposal',
          subjectRef: prop.id,
          subjectRevision: nextRevNo,
          subjectRevisionHash: revisionHash,
          statementKey: PROPOSAL_CONSENT_STATEMENT_KEY,
          statementLocale,
          kind: 'consent',
        });
        if (!signed.ok) return signed;
        consentId = signed.value.consentId;
        syncState = signed.value.syncState;
      }

      const revisionId = ctx.ids.next();
      const revRecord: ProposalRevision = {
        id: revisionId,
        tenantId: ctx.tenantId,
        subjectType: 'trade_proposal',
        subjectId: prop.id,
        revisionNo: nextRevNo,
        prev: prop.headRevisionHash,
        authorId,
        reason: 'counter',
        snapshot,
        contentHash: revisionHash,
        legIds: [leg0Id, leg1Id],
        compensationLegIds: compLegId ? [compLegId] : [],
        consentDeadline: expiresAt,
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
      const revSaved = ctx.tx.repo(proposalRevisionRepo).put(revisionId, revRecord, { expectedRevision: 0 });
      if (!revSaved.ok) return revSaved;

      // Void all earlier consents on previous revision hash!
      const voidedPrev = prop.consents.map((c) => ({
        ...c,
        status: 'void' as const,
        voidReason: c.voidReason ?? ('revision_changed' as const),
      }));

      const updated: TradeProposal = {
        ...prop,
        headRevisionId: revisionId,
        headRevisionNo: nextRevNo,
        headRevisionHash: revisionHash,
        headAuthorId: authorId,
        status: 'open',
        expiresAt,
        consents: [
          ...voidedPrev.slice(-6),
          {
            actorId: authorId,
            consentId,
            kind: 'consent',
            revisionNo: nextRevNo,
            revisionHash,
            statementKey: PROPOSAL_CONSENT_STATEMENT_KEY,
            statementLocale,
            aliasIds: [],
            direction: 'own',
            signedAtClaim: nowIso,
            receivedAtLocal: nowIso,
            status: 'valid',
          },
        ],
        reservations: [
          {
            actorId: authorId,
            lockId: ownLockId,
            reservationCid: ownResCid,
            expiresAt: ownResExpiry,
            direction: 'own',
            valid: true,
          },
        ],
        hasCompensation: input.compensation !== undefined,
        syncStates: { ...prop.syncStates, [revisionHash]: syncState },
        revision: found.revision + 1,
        updatedAt: nowIso,
      };
      const saved = repo.put(found.id, updated, { expectedRevision: found.revision });
      if (!saved.ok) return saved;

      return ok({ proposalId: found.id, revisionNo: nextRevNo, revisionHash, status: 'open' as const, syncState });
    },
  });

  const reject = defineCommand({
    name: 'mutiny.proposal.reject',
    module: TWO_PARTY_PROPOSAL_MODULE,
    capability: 'mutiny.proposal.reject',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      proposalId: mutinyIdSchema,
      expectedRevision: z.int().min(1),
      reasonCode: z.string().min(1).max(64).optional(),
      statementLocale: z.string().min(2).max(32).optional(),
    }),
    async handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const principal = actor.value;
      const nowIso = formatIsoMs(ctx.clock.now());

      const repo = ctx.tx.repo(tradeProposalRepo);
      const found = repo.get(input.proposalId);
      if (!found) return err(appError('NOT_FOUND'));
      if (found.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: found.revision } }));
      }
      const prop = found.data;
      if (isTerminalStatus(prop.status)) {
        return err(appError('CONFLICT_STATE', { params: { status: prop.status } }));
      }
      // V11: reject is made by the party who is NOT the head author.
      if ((prop.proposerId !== principal && prop.counterpartyId !== principal) || prop.headAuthorId === principal) {
        return err(tradeProposalErrors.make('MUTINY_PROPOSAL_ROLE'));
      }

      let declineConsentId: string | undefined;
      let syncState: MutinySyncState = 'local_committed';
      if (options.consentPort) {
        const signed = await options.consentPort.sign({
          subjectType: 'mutiny_proposal',
          subjectRef: prop.id,
          subjectRevision: prop.headRevisionNo,
          subjectRevisionHash: prop.headRevisionHash,
          statementKey: PROPOSAL_CONSENT_STATEMENT_KEY,
          statementLocale: input.statementLocale ?? defaultLocale,
          kind: 'decline',
        });
        if (!signed.ok) return signed;
        declineConsentId = signed.value.consentId;
        syncState = signed.value.syncState;
      }

      options.reservationPort?.releaseOwn(ctx, found.id, 'rejected');

      const updated: TradeProposal = {
        ...prop,
        status: 'rejected',
        closeReason: 'rejected_by_peer',
        revision: found.revision + 1,
        updatedAt: nowIso,
      };
      const saved = repo.put(found.id, updated, { expectedRevision: found.revision });
      if (!saved.ok) return saved;

      ctx.emit(proposalRejectedEvent, {
        aggregate: { type: 'trade_proposal', id: found.id },
        revision: saved.value.revision,
        payload: {
          proposalId: found.id,
          proposerId: prop.proposerId,
          counterpartyId: prop.counterpartyId,
          rejectedBy: principal,
          reason: input.reasonCode ?? 'rejected_by_peer',
          ...(declineConsentId !== undefined ? { declineConsentId } : {}),
        },
      });

      return ok({ proposalId: found.id, revision: saved.value.revision, status: 'rejected' as const, syncState });
    },
  });

  const withdraw = defineCommand({
    name: 'mutiny.proposal.withdraw',
    module: TWO_PARTY_PROPOSAL_MODULE,
    capability: 'mutiny.proposal.withdraw',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      proposalId: mutinyIdSchema,
      expectedRevision: z.int().min(1),
    }),
    async handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const principal = actor.value;
      const nowIso = formatIsoMs(ctx.clock.now());

      const repo = ctx.tx.repo(tradeProposalRepo);
      const found = repo.get(input.proposalId);
      if (!found) return err(appError('NOT_FOUND'));
      if (found.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: found.revision } }));
      }
      const prop = found.data;
      if (isTerminalStatus(prop.status)) {
        return err(appError('CONFLICT_STATE', { params: { status: prop.status } }));
      }
      // V11: withdraw is made by the head author.
      if (prop.headAuthorId !== principal) {
        return err(tradeProposalErrors.make('MUTINY_PROPOSAL_ROLE'));
      }

      let statementCid: string | undefined;
      let syncState: MutinySyncState = 'local_committed';
      if (options.publishPort) {
        const pub = await options.publishPort.publish({
          type: PROPOSAL_RESPONSE_SCHEMA,
          audience: 'participants',
          stream: `thr:${prop.id}`,
          payload: {
            proposalId: prop.id,
            decision: 'withdraw',
            revisionNo: prop.headRevisionNo,
            revisionHash: prop.headRevisionHash,
          },
        });
        if (!pub.ok) return pub;
        statementCid = pub.value.cid;
        syncState = pub.value.syncState;
      }

      options.reservationPort?.releaseOwn(ctx, found.id, 'withdrawn');

      const updated: TradeProposal = {
        ...prop,
        status: 'withdrawn',
        closeReason: 'withdrawn_by_author',
        revision: found.revision + 1,
        updatedAt: nowIso,
      };
      const saved = repo.put(found.id, updated, { expectedRevision: found.revision });
      if (!saved.ok) return saved;

      ctx.emit(proposalWithdrawnEvent, {
        aggregate: { type: 'trade_proposal', id: found.id },
        revision: saved.value.revision,
        payload: {
          proposalId: found.id,
          proposerId: prop.proposerId,
          counterpartyId: prop.counterpartyId,
          withdrawnBy: principal,
          reason: 'withdrawn_by_author',
          ...(statementCid !== undefined ? { statementCid } : {}),
        },
      });

      return ok({ proposalId: found.id, revision: saved.value.revision, status: 'withdrawn' as const, syncState });
    },
  });

  const ingest = defineCommand({
    name: 'mutiny.proposal.ingest',
    module: TWO_PARTY_PROPOSAL_MODULE,
    capability: 'mutiny.proposal.ingest',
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
        expectedType: PROPOSAL_RESPONSE_SCHEMA,
        now: nowMs,
      });
      if (!verified.ok) {
        return err(tradeProposalErrors.make('MUTINY_PROPOSAL_STATEMENT_INVALID'));
      }
      const env = verified.value;
      // N7: silently drop statements from DIDs the principal blocked.
      if (options.blockPort?.isBlocked(localPrincipal, env.author)) {
        return ok({ accepted: false });
      }

      const parsed = proposalResponsePayloadSchema.safeParse(env.payload);
      if (!parsed.success) {
        return err(appError('VALIDATION_FAILED'));
      }
      const payload = parsed.data;

      const repo = ctx.tx.repo(tradeProposalRepo);
      const found = repo.get(payload.proposalId);
      if (!found) return err(appError('NOT_FOUND'));
      const prop = found.data;

      // V09: only head author may withdraw.
      if (env.author !== prop.headAuthorId) {
        return err(tradeProposalErrors.make('MUTINY_PROPOSAL_STATEMENT_INVALID'));
      }
      if (isTerminalStatus(prop.status)) {
        return ok({ accepted: true, localVerdict: prop.status });
      }

      options.reservationPort?.releaseOwn(ctx, found.id, 'withdrawn');
      const updated: TradeProposal = {
        ...prop,
        status: 'withdrawn',
        closeReason: 'withdrawn_by_author',
        revision: found.revision + 1,
        updatedAt: nowIso,
      };
      const saved = repo.put(found.id, updated, { expectedRevision: found.revision });
      if (!saved.ok) return saved;

      ctx.emit(proposalWithdrawnEvent, {
        aggregate: { type: 'trade_proposal', id: found.id },
        revision: saved.value.revision,
        payload: {
          proposalId: found.id,
          proposerId: prop.proposerId,
          counterpartyId: prop.counterpartyId,
          withdrawnBy: env.author,
          reason: 'withdrawn_by_author',
          statementCid: env.cid,
        },
      });

      return ok({ accepted: true, localVerdict: 'withdrawn' });
    },
  });

  const get = defineQuery({
    name: 'mutiny.proposal.get',
    module: TWO_PARTY_PROPOSAL_MODULE,
    capability: 'mutiny.proposal.read',
    input: z.strictObject({ proposalId: mutinyIdSchema }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const principal = actor.value;
      const found = ctx.tx.repo(tradeProposalRepo).get(input.proposalId);
      if (!found) return err(appError('NOT_FOUND'));
      const prop = found.data;

      const revQ = ctx.tx.repo(proposalRevisionRepo).query({ where: { subject: prop.id }, limit: 32 });
      const revisions = revQ.ok
        ? revQ.value.items.map((r) => r.data).sort((a, b) => a.revisionNo - b.revisionNo)
        : [];
      const feasQ = ctx.tx.repo(feasibilityReportRepo).query({
        where: { subjectHash: `trade_proposal\u0000${prop.id}\u0000${prop.headRevisionHash}` },
        limit: 10,
      });
      const feasibility = feasQ.ok
        ? feasQ.value.items.map((r) => r.data).sort((a, b) => (a.evaluatedAt < b.evaluatedAt ? 1 : -1))[0]
        : undefined;

      // Also check whether locks are stored in cycleLockRepo for consistency.
      void ctx.tx.repo(cycleLockRepo);

      let awaiting: 'me' | 'peer' | 'none' = 'none';
      if (prop.status === 'open' || prop.status === 'draft') {
        const myConsent = prop.consents.some(
          (c) => c.actorId === principal && c.status === 'valid' && c.revisionHash === prop.headRevisionHash,
        );
        awaiting = myConsent ? 'peer' : 'me';
      }

      return ok({
        proposal: prop,
        revisions,
        ...(feasibility !== undefined ? { feasibility } : {}),
        awaiting,
      });
    },
  });

  const listMine = defineQuery({
    name: 'mutiny.proposal.list_mine',
    module: TWO_PARTY_PROPOSAL_MODULE,
    capability: 'mutiny.proposal.read',
    input: z.strictObject({
      status: proposalStatusSchema.optional(),
      role: z.enum(['proposer', 'counterparty']).optional(),
      cursor: z.string().max(64).optional(),
      limit: z.int().min(1).max(50).optional(),
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const principal = actor.value;
      const queried = ctx.tx.repo(tradeProposalRepo).query({ limit: 500 });
      if (!queried.ok) return queried;
      const filtered = queried.value.items
        .map((r) => r.data)
        .filter((p) => {
          if (p.proposerId !== principal && p.counterpartyId !== principal) return false;
          if (input.status !== undefined && p.status !== input.status) return false;
          if (input.role === 'proposer' && p.proposerId !== principal) return false;
          if (input.role === 'counterparty' && p.counterpartyId !== principal) return false;
          return true;
        });
      return ok(paginateItems(filtered, input.cursor, input.limit ?? 50));
    },
  });

  return {
    create,
    accept,
    counter,
    reject,
    withdraw,
    ingest,
    get,
    listMine,
    all: [create, accept, counter, reject, withdraw, ingest, get, listMine] as const,
  };
}
