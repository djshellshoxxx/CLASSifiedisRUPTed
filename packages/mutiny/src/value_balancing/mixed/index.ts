// F02.S04.M01 Mixed-value compensation legs (CTR-MNY-001 MNY-5, CTR-COM-001, ADR-0016). Claims only, never custody.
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
  type QueryContext,
  type Result,
} from '@classrup/kernel';
import { classification } from '@classrup/privacy';
import type { Rational } from '@classrup/commerce';
import {
  DAY_MS,
  compareLex,
  formatIsoMs,
  isBoundedPositiveMinor,
  mutinyCidSchema,
  mutinyDidSchema,
  mutinyIdSchema,
  mutinyTimestampSchema,
  nonNegativeMoneySchema,
  positiveMoneySchema,
  requireUserActor,
  tryParseIsoMs,
  type MutinyMoney,
  type MutinySyncState,
} from '../../shared.ts';
import {
  computeParticipantToleranceMinor,
  convertAbsoluteMinRef,
  defaultLengthProfileRegistry,
  type LengthProfile,
  type LengthProfileRegistry,
} from '../../cycle_matching/feasibility/index.ts';

export const COMPENSATION_MODULE = 'F02.S04.M01' as const;
export const COMPENSATION_LEG_SCHEMA = 'classrup.mutiny.compensation_leg/v1' as const;
export const COMPENSATION_NO_CUSTODY_NOTICE_KEY = 'mutiny.compensation.no_custody' as const;

const COMPENSATION_DUE_TTL_MS = 14 * DAY_MS;
const MAX_COMPENSATION_LEGS = 8;

export const compensationErrors = defineErrors({
  MUTINY_COMPENSATION_PARTY_INVALID: { status: 422, retryable: false },
  MUTINY_COMPENSATION_LIMIT: { status: 409, retryable: false },
  MUTINY_COMPENSATION_NOT_ALLOWED: { status: 409, retryable: false },
  MUTINY_COMPENSATION_CLAIM_NOT_ALLOWED: { status: 409, retryable: false },
});

export const compensationSubjectTypeSchema = z.enum(['trade_proposal', 'cycle', 'recovery_case']);
export type CompensationSubjectType = z.output<typeof compensationSubjectTypeSchema>;

export const compensationKindSchema = z.enum(['money', 'extra_item']);
export type CompensationKind = z.output<typeof compensationKindSchema>;

export const compensationMethodSchema = z.enum(['cash', 'crypto', 'external']);
export type CompensationMethod = z.output<typeof compensationMethodSchema>;

export const compensationStatusSchema = z.enum([
  'proposed',
  'due',
  'claimed',
  'disputed',
  'settled',
  'waived',
  'expired',
  'withdrawn',
]);
export type CompensationStatus = z.output<typeof compensationStatusSchema>;

export const claimStatusLabelSchema = z.enum([
  'claimed_unverified',
  'acknowledged_by_payee',
  'confirmed_on_chain',
  'final',
  'disputed',
  'expired',
]);
export type ClaimStatusLabel = z.output<typeof claimStatusLabelSchema>;

export const compensationLegSchema = z.strictObject({
  id: mutinyIdSchema,
  tenantId: mutinyIdSchema,
  subjectType: compensationSubjectTypeSchema,
  subjectId: mutinyIdSchema,
  kind: compensationKindSchema,
  payerId: mutinyDidSchema,
  payeeId: mutinyDidSchema,
  amount: positiveMoneySchema,
  extraLegId: mutinyIdSchema.optional(),
  planBasis: z.enum(['gap_plan', 'manual']),
  methods: z.array(compensationMethodSchema).min(1).max(3),
  status: compensationStatusSchema,
  sealedByRevision: z.boolean().optional(),
  dueAt: mutinyTimestampSchema.optional(),
  dealId: mutinyIdSchema.optional(),
  obligationId: mutinyIdSchema.optional(),
  contextCid: mutinyCidSchema.optional(),
  paymentClaimId: mutinyIdSchema.optional(),
  claimMethod: compensationMethodSchema.optional(),
  claimRef: boundedString({ max: 128 }).optional(),
  claimStatusLabel: claimStatusLabelSchema.optional(),
  revision: z.int().min(1),
  createdAt: mutinyTimestampSchema,
  updatedAt: mutinyTimestampSchema,
});
export type CompensationLeg = z.output<typeof compensationLegSchema>;

export const compensationLegRepo = defineRepo({
  type: 'mutiny.compensation_leg',
  schema: compensationLegSchema,
  indexes: {
    subject: (d) => d.subjectId,
    subjectTypeId: (d) => `${d.subjectType}\u0000${d.subjectId}`,
    status: (d) => d.status,
    dealId: (d) => d.dealId ?? null,
  },
});

export const COMPENSATION_CLASSIFICATION_MAP: classification.ClassificationMap = Object.freeze({
  schema: COMPENSATION_LEG_SCHEMA,
  fields: Object.fromEntries(
    classification.fieldPathsOfZod(compensationLegSchema).map((path) => [path, { class: 'P2' as const }]),
  ),
});
try {
  classification.registerClassification(COMPENSATION_CLASSIFICATION_MAP);
} catch {
  // Idempotent across repeated module loads.
}

export const compensationProposedEvent = defineEvent(
  'mutiny.compensation.proposed',
  1,
  'P2',
  z.strictObject({
    compensationLegId: mutinyIdSchema,
    subjectType: compensationSubjectTypeSchema,
    subjectId: mutinyIdSchema,
    kind: compensationKindSchema,
    payerId: mutinyDidSchema,
    payeeId: mutinyDidSchema,
    amount: positiveMoneySchema,
    planBasis: z.enum(['gap_plan', 'manual']),
  }),
);

export const compensationClaimedEvent = defineEvent(
  'mutiny.compensation.claimed',
  1,
  'P2',
  z.strictObject({
    compensationLegId: mutinyIdSchema,
    subjectId: mutinyIdSchema,
    payerId: mutinyDidSchema,
    payeeId: mutinyDidSchema,
    amount: positiveMoneySchema,
    method: compensationMethodSchema,
    claimStatusLabel: claimStatusLabelSchema,
  }),
);

export const compensationSettledEvent = defineEvent(
  'mutiny.compensation.settled',
  1,
  'P2',
  z.strictObject({
    compensationLegId: mutinyIdSchema,
    subjectId: mutinyIdSchema,
    payerId: mutinyDidSchema,
    payeeId: mutinyDidSchema,
    amount: positiveMoneySchema,
    via: z.enum(['acknowledged', 'final', 'extra_item_received', 'dispute']),
  }),
);

export interface PlannedCompensationTransfer {
  readonly payerId: string;
  readonly payeeId: string;
  readonly amount: MutinyMoney;
}

export interface ResidualGapEntry {
  readonly actorId: string;
  readonly gapMinor: string;
  readonly withinTolerance: boolean;
}

export interface CompensationPlanResult {
  readonly legs: readonly PlannedCompensationTransfer[];
  readonly residuals: readonly ResidualGapEntry[];
  readonly toleranceBasis: string;
}

export interface ParticipantPositionInput {
  readonly actorId: string;
  readonly givesMinor: string;
  readonly receivesMinor: string;
}

/**
 * Pure deterministic mixed-value compensation planner (F02.S04.M01).
 * Uses largest-first greedy matching with DID-ascending tie-breaking (at most N-1 legs, exact bigint conservation).
 * Never mutates inputs and keeps OD-24 separate from cycle discovery.
 */
export function computeCompensationPlan(input: {
  readonly positions: readonly ParticipantPositionInput[];
  readonly settlementCurrency: string;
  readonly profile?: LengthProfile;
  readonly toleranceRefRate?: Rational;
  readonly settlementDecimals?: number;
  readonly acceptedImbalances?: readonly { readonly actorId: string; readonly maxAmount: MutinyMoney }[];
  readonly existingOffsets?: readonly { readonly payerId: string; readonly payeeId: string; readonly amountMinor: string }[];
  readonly registry?: LengthProfileRegistry;
}): CompensationPlanResult {
  const n = input.positions.length;
  const registry = input.registry ?? defaultLengthProfileRegistry;
  const profile = input.profile ?? registry.get(n).profile;
  const absMinRes = convertAbsoluteMinRef(
    profile.absoluteMinRef,
    input.settlementCurrency,
    input.toleranceRefRate,
    undefined,
    input.settlementDecimals,
  );
  const absMinMinor = absMinRes.ok ? absMinRes.value : BigInt(profile.absoluteMinRef.amount);

  const acceptedByActor = new Map<string, bigint>();
  for (const acc of input.acceptedImbalances ?? []) {
    if (acc.maxAmount.currency === input.settlementCurrency) {
      acceptedByActor.set(acc.actorId, BigInt(acc.maxAmount.amount));
    }
  }

  const net = new Map<string, bigint>();
  const tol = new Map<string, bigint>();
  for (const pos of input.positions) {
    const g = BigInt(pos.givesMinor);
    const r = BigInt(pos.receivesMinor);
    net.set(pos.actorId, r - g);
    tol.set(
      pos.actorId,
      computeParticipantToleranceMinor(g, r, input.settlementCurrency, profile.toleranceBps, absMinMinor),
    );
  }

  // Apply existing compensation offsets (payer pays => reduces positive net; payee receives => increases negative net).
  for (const off of input.existingOffsets ?? []) {
    const amt = BigInt(off.amountMinor);
    net.set(off.payerId, (net.get(off.payerId) ?? 0n) - amt);
    net.set(off.payeeId, (net.get(off.payeeId) ?? 0n) + amt);
  }

  const isCovered = (actorId: string, balance: bigint): boolean => {
    const absBal = balance < 0n ? -balance : balance;
    const t = tol.get(actorId) ?? absMinMinor;
    const accepted = acceptedByActor.get(actorId);
    return absBal <= t || (accepted !== undefined && absBal <= accepted);
  };

  // Identify debtors (received > given) and creditors (given > received) needing compensation.
  const anyOutOfTolerance = [...net.entries()].some(([actorId, bal]) => !isCovered(actorId, bal));
  const planned: PlannedCompensationTransfer[] = [];

  if (anyOutOfTolerance) {
    // Only omit participants whose gap is explicitly covered by an acceptedImbalances entry.
    const debtors: { actorId: string; remaining: bigint }[] = [];
    const creditors: { actorId: string; remaining: bigint }[] = [];

    for (const [actorId, bal] of net.entries()) {
      const absBal = bal < 0n ? -bal : bal;
      const accepted = acceptedByActor.get(actorId);
      if (accepted !== undefined && absBal <= accepted) continue;
      if (bal > 0n) debtors.push({ actorId, remaining: bal });
      else if (bal < 0n) creditors.push({ actorId, remaining: -bal });
    }

    const sortLargestThenDid = (
      a: { readonly actorId: string; readonly remaining: bigint },
      b: { readonly actorId: string; readonly remaining: bigint },
    ): number => (a.remaining > b.remaining ? -1 : a.remaining < b.remaining ? 1 : compareLex(a.actorId, b.actorId));

    while (true) {
      debtors.sort(sortLargestThenDid);
      creditors.sort(sortLargestThenDid);
      const d = debtors.find((x) => x.remaining > 0n);
      const c = creditors.find((x) => x.remaining > 0n);
      if (!d || !c) break;
      const transfer = d.remaining < c.remaining ? d.remaining : c.remaining;
      if (transfer <= 0n) break;
      planned.push({
        payerId: d.actorId,
        payeeId: c.actorId,
        amount: { amount: transfer.toString(), currency: input.settlementCurrency },
      });
      d.remaining -= transfer;
      c.remaining -= transfer;
      net.set(d.actorId, (net.get(d.actorId) ?? 0n) - transfer);
      net.set(c.actorId, (net.get(c.actorId) ?? 0n) + transfer);
    }
  }

  const residuals: ResidualGapEntry[] = input.positions
    .map((pos) => {
      const bal = net.get(pos.actorId) ?? 0n;
      const absBal = bal < 0n ? -bal : bal;
      return {
        actorId: pos.actorId,
        gapMinor: absBal.toString(),
        withinTolerance: isCovered(pos.actorId, bal),
      };
    })
    .sort((a, b) => compareLex(a.actorId, b.actorId));

  return {
    legs: planned,
    residuals,
    toleranceBasis: profile.version,
  };
}

export interface CompensationSubjectContext {
  readonly participants: readonly string[];
  readonly settlementCurrency: string;
  readonly positions?: readonly ParticipantPositionInput[];
  readonly allowedToPropose: boolean;
  readonly subjectStatus: string;
  readonly validExtraLegIds?: readonly string[];
  readonly toleranceRefRate?: Rational;
}

export interface CompensationCommercePort {
  openDeal(input: {
    readonly contextRef: { readonly type: 'cycle_compensation'; readonly id: string };
    readonly contextCid: string;
    readonly parties: readonly { readonly did: string; readonly role: 'payer' | 'payee' }[];
    readonly obligations: readonly {
      readonly obligationId: string;
      readonly payerId: string;
      readonly payeeId: string;
      readonly amount: MutinyMoney;
      readonly allowedMethods: readonly CompensationMethod[];
    }[];
  }): Promise<Result<{ readonly dealId: string }, AppError>> | Result<{ readonly dealId: string }, AppError>;
  createPaymentClaim(input: {
    readonly dealId: string;
    readonly obligationId: string;
    readonly method: CompensationMethod;
    readonly amount: MutinyMoney;
    readonly txRef?: string;
  }): Promise<Result<{ readonly paymentClaimId: string; readonly syncState: MutinySyncState }, AppError>>
    | Result<{ readonly paymentClaimId: string; readonly syncState: MutinySyncState }, AppError>;
}

export interface CompensationOptions {
  readonly registry?: LengthProfileRegistry;
  readonly resolveSubjectContext?: (
    ctx: CommandContext | QueryContext,
    input: { readonly subjectType: CompensationSubjectType; readonly subjectId: string },
  ) => CompensationSubjectContext | undefined;
  readonly isRecoveryOptionAccepted?: (recoveryCaseId: string, compensationLegId: string) => boolean;
  readonly commercePort?: CompensationCommercePort;
}

function hasQuerySecret(ref: string): boolean {
  return /[?&](?:token|key|secret|auth|password|sig)=/i.test(ref);
}

export function compensationDefinitions(options: CompensationOptions = {}) {
  const registry = options.registry ?? defaultLengthProfileRegistry;

  const propose = defineCommand({
    name: 'mutiny.compensation.propose',
    module: COMPENSATION_MODULE,
    capability: 'mutiny.compensation.propose',
    idempotent: true,
    input: z.strictObject({
      subjectType: compensationSubjectTypeSchema,
      subjectId: mutinyIdSchema,
      kind: compensationKindSchema,
      payerId: mutinyDidSchema,
      payeeId: mutinyDidSchema,
      amount: positiveMoneySchema,
      methods: z.array(compensationMethodSchema).min(1).max(3),
      extraLegId: mutinyIdSchema.optional(),
      planBasis: z.enum(['gap_plan', 'manual']).optional(),
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const nowIso = formatIsoMs(ctx.clock.now());

      // V01: payer differs from payee and both are participants when context is provided.
      if (input.payerId === input.payeeId) {
        return err(compensationErrors.make('MUTINY_COMPENSATION_PARTY_INVALID'));
      }
      // V02: bounded positive amount.
      if (!isBoundedPositiveMinor(input.amount.amount)) {
        return err(appError('VALIDATION_FAILED'));
      }
      // V03: distinct methods; extra_item requires extraLegId.
      const distinctMethods = [...new Set(input.methods)];
      if (distinctMethods.length !== input.methods.length) {
        return err(appError('VALIDATION_FAILED'));
      }
      if (input.kind === 'extra_item' && !input.extraLegId) {
        return err(appError('VALIDATION_FAILED'));
      }

      const subjectCtx = options.resolveSubjectContext?.(ctx, {
        subjectType: input.subjectType,
        subjectId: input.subjectId,
      });

      if (subjectCtx) {
        if (!subjectCtx.allowedToPropose) {
          return err(compensationErrors.make('MUTINY_COMPENSATION_NOT_ALLOWED'));
        }
        if (!subjectCtx.participants.includes(input.payerId) || !subjectCtx.participants.includes(input.payeeId)) {
          return err(compensationErrors.make('MUTINY_COMPENSATION_PARTY_INVALID'));
        }
        if (input.amount.currency !== subjectCtx.settlementCurrency) {
          return err(appError('VALIDATION_FAILED', { params: { expectedCurrency: subjectCtx.settlementCurrency } }));
        }
        if (input.kind === 'extra_item' && subjectCtx.validExtraLegIds && !subjectCtx.validExtraLegIds.includes(input.extraLegId!)) {
          return err(appError('VALIDATION_FAILED'));
        }
      }

      const repo = ctx.tx.repo(compensationLegRepo);
      const existingRes = repo.query({ where: { subjectTypeId: `${input.subjectType}\u0000${input.subjectId}` }, limit: 32 });
      if (!existingRes.ok) return existingRes;
      const activeLegs = existingRes.value.items.filter((r) => r.data.status !== 'withdrawn');

      // V04: at most N-1 money legs (and at most 8 total).
      const participantCount = subjectCtx?.participants.length ?? 8;
      const maxMoneyLegs = Math.min(MAX_COMPENSATION_LEGS, Math.max(1, participantCount - 1));
      const activeMoneyLegs = activeLegs.filter((r) => r.data.kind === 'money');
      if (activeLegs.length >= MAX_COMPENSATION_LEGS || (input.kind === 'money' && activeMoneyLegs.length >= maxMoneyLegs)) {
        return err(compensationErrors.make('MUTINY_COMPENSATION_LIMIT'));
      }

      const compensationLegId = ctx.ids.next();
      const planBasis = input.planBasis ?? 'manual';
      const record: CompensationLeg = {
        id: compensationLegId,
        tenantId: ctx.tenantId,
        subjectType: input.subjectType,
        subjectId: input.subjectId,
        kind: input.kind,
        payerId: input.payerId,
        payeeId: input.payeeId,
        amount: input.amount,
        ...(input.extraLegId !== undefined ? { extraLegId: input.extraLegId } : {}),
        planBasis,
        methods: distinctMethods,
        status: 'proposed',
        obligationId: compensationLegId,
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const saved = repo.put(compensationLegId, record, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      ctx.emit(compensationProposedEvent, {
        aggregate: { type: 'compensation_leg', id: compensationLegId },
        revision: saved.value.revision,
        payload: {
          compensationLegId,
          subjectType: input.subjectType,
          subjectId: input.subjectId,
          kind: input.kind,
          payerId: input.payerId,
          payeeId: input.payeeId,
          amount: input.amount,
          planBasis,
        },
      });

      const residualGaps: readonly ResidualGapEntry[] = subjectCtx?.positions
        ? computeCompensationPlan({
            positions: subjectCtx.positions,
            settlementCurrency: subjectCtx.settlementCurrency,
            toleranceRefRate: subjectCtx.toleranceRefRate,
            existingOffsets: [
              ...activeLegs.map((r) => ({ payerId: r.data.payerId, payeeId: r.data.payeeId, amountMinor: r.data.amount.amount })),
              { payerId: input.payerId, payeeId: input.payeeId, amountMinor: input.amount.amount },
            ],
            registry,
          }).residuals
        : [];

      return ok({ compensationLegId, status: 'proposed' as const, residualGaps });
    },
  });

  const withdraw = defineCommand({
    name: 'mutiny.compensation.withdraw',
    module: COMPENSATION_MODULE,
    capability: 'mutiny.compensation.withdraw',
    idempotent: true,
    input: z.strictObject({
      compensationLegId: mutinyIdSchema,
      expectedRevision: z.int().min(1),
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const repo = ctx.tx.repo(compensationLegRepo);
      const found = repo.get(input.compensationLegId);
      if (!found) return err(appError('NOT_FOUND'));
      if (found.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: found.revision } }));
      }
      // V08 & V10: only unsealed proposed legs can be withdrawn.
      if (found.data.status !== 'proposed' || found.data.sealedByRevision === true) {
        return err(appError('CONFLICT_STATE', { params: { status: found.data.status } }));
      }
      const updated: CompensationLeg = {
        ...found.data,
        status: 'withdrawn',
        revision: found.revision + 1,
        updatedAt: formatIsoMs(ctx.clock.now()),
      };
      const saved = repo.put(found.id, updated, { expectedRevision: found.revision });
      if (!saved.ok) return saved;
      return ok({ compensationLegId: found.id, revision: saved.value.revision, status: 'withdrawn' as const });
    },
  });

  const claim = defineCommand({
    name: 'mutiny.compensation.claim',
    module: COMPENSATION_MODULE,
    capability: 'mutiny.compensation.claim',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      compensationLegId: mutinyIdSchema,
      method: compensationMethodSchema,
      claimRef: boundedString({ max: 128 }).optional(),
      expectedRevision: z.int().min(1),
    }),
    async handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const payerId = actor.value;
      const nowIso = formatIsoMs(ctx.clock.now());

      const repo = ctx.tx.repo(compensationLegRepo);
      const found = repo.get(input.compensationLegId);
      if (!found) return err(appError('NOT_FOUND'));
      if (found.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: found.revision } }));
      }
      const leg = found.data;

      // V06: only payer can claim a due leg.
      if (leg.payerId !== payerId || leg.status !== 'due') {
        return err(compensationErrors.make('MUTINY_COMPENSATION_CLAIM_NOT_ALLOWED'));
      }
      // V07: method must be allowed on leg and claimRef must contain no URL query secrets.
      if (!leg.methods.includes(input.method)) {
        return err(appError('VALIDATION_FAILED', { params: { field: 'method' } }));
      }
      if (input.claimRef !== undefined && hasQuerySecret(input.claimRef)) {
        return err(appError('VALIDATION_FAILED', { params: { field: 'claimRef' } }));
      }

      let paymentClaimId: string = ctx.ids.next();
      let syncState: MutinySyncState = 'local_committed';
      if (options.commercePort) {
        const dealId = leg.dealId;
        if (!dealId) return err(appError('DEPENDENCY_UNAVAILABLE'));
        const res = await options.commercePort.createPaymentClaim({
          dealId,
          obligationId: leg.obligationId ?? leg.id,
          method: input.method,
          amount: leg.amount,
          ...(input.claimRef !== undefined ? { txRef: input.claimRef } : {}),
        });
        if (!res.ok) return res;
        paymentClaimId = res.value.paymentClaimId;
        syncState = res.value.syncState;
      }

      // Payment claims NEVER settle a leg directly; status is claimed / claimed_unverified (CTR-COM-001).
      const updated: CompensationLeg = {
        ...leg,
        status: 'claimed',
        paymentClaimId,
        claimMethod: input.method,
        ...(input.claimRef !== undefined ? { claimRef: input.claimRef } : {}),
        claimStatusLabel: 'claimed_unverified',
        revision: found.revision + 1,
        updatedAt: nowIso,
      };
      const saved = repo.put(found.id, updated, { expectedRevision: found.revision });
      if (!saved.ok) return saved;

      ctx.emit(compensationClaimedEvent, {
        aggregate: { type: 'compensation_leg', id: found.id },
        revision: saved.value.revision,
        payload: {
          compensationLegId: found.id,
          subjectId: leg.subjectId,
          payerId: leg.payerId,
          payeeId: leg.payeeId,
          amount: leg.amount,
          method: input.method,
          claimStatusLabel: 'claimed_unverified',
        },
      });

      return ok({
        compensationLegId: found.id,
        paymentClaimId,
        claimStatusLabel: 'claimed_unverified' as const,
        syncState,
      });
    },
  });

  const activate = defineCommand({
    name: 'mutiny.compensation.activate',
    module: COMPENSATION_MODULE,
    capability: 'mutiny.compensation.activate',
    idempotent: true,
    input: z.strictObject({
      compensationLegId: mutinyIdSchema,
      recoveryCaseId: mutinyIdSchema,
      acceptingActionCid: mutinyCidSchema,
    }),
    async handler(ctx, input) {
      const nowMs = ctx.clock.now();
      const nowIso = formatIsoMs(nowMs);
      const repo = ctx.tx.repo(compensationLegRepo);
      const found = repo.get(input.compensationLegId);
      if (!found) return err(appError('NOT_FOUND'));
      const leg = found.data;

      if (leg.status === 'due' && leg.dealId && leg.dueAt) {
        return ok({ compensationLegId: leg.id, status: 'due' as const, dealId: leg.dealId, dueAt: leg.dueAt });
      }
      // V09: only recovery_case proposed legs whose option was accepted by both payer and payee.
      if (leg.subjectType !== 'recovery_case' || leg.subjectId !== input.recoveryCaseId) {
        return err(compensationErrors.make('MUTINY_COMPENSATION_NOT_ALLOWED'));
      }
      if (leg.status !== 'proposed') {
        return err(appError('CONFLICT_STATE', { params: { status: leg.status } }));
      }
      if (options.isRecoveryOptionAccepted && !options.isRecoveryOptionAccepted(input.recoveryCaseId, leg.id)) {
        return err(compensationErrors.make('MUTINY_COMPENSATION_NOT_ALLOWED'));
      }

      const dueAt = formatIsoMs(nowMs + COMPENSATION_DUE_TTL_MS);
      let dealId: string = ctx.ids.next();
      if (options.commercePort) {
        const opened = await options.commercePort.openDeal({
          contextRef: { type: 'cycle_compensation', id: input.recoveryCaseId },
          contextCid: input.acceptingActionCid,
          parties: [
            { did: leg.payerId, role: 'payer' },
            { did: leg.payeeId, role: 'payee' },
          ],
          obligations: [
            {
              obligationId: leg.id,
              payerId: leg.payerId,
              payeeId: leg.payeeId,
              amount: leg.amount,
              allowedMethods: leg.methods,
            },
          ],
        });
        if (!opened.ok) return opened;
        dealId = opened.value.dealId;
      }

      const updated: CompensationLeg = {
        ...leg,
        status: 'due',
        sealedByRevision: true,
        dueAt,
        dealId,
        obligationId: leg.id,
        contextCid: input.acceptingActionCid,
        revision: found.revision + 1,
        updatedAt: nowIso,
      };
      const saved = repo.put(found.id, updated, { expectedRevision: found.revision });
      if (!saved.ok) return saved;

      return ok({ compensationLegId: found.id, status: 'due' as const, dealId, dueAt });
    },
  });

  const suggestPlan = defineQuery({
    name: 'mutiny.compensation.suggest_plan',
    module: COMPENSATION_MODULE,
    capability: 'mutiny.compensation.read',
    input: z.strictObject({
      subjectType: compensationSubjectTypeSchema,
      subjectId: mutinyIdSchema,
      acceptedImbalances: z
        .array(z.strictObject({ actorId: mutinyDidSchema, maxAmount: nonNegativeMoneySchema }))
        .max(8)
        .optional(),
      /** Optional direct positions for standalone planning calls when resolveSubjectContext is not wired. */
      positions: z
        .array(
          z.strictObject({
            actorId: mutinyDidSchema,
            givesMinor: z.string().min(1).max(40),
            receivesMinor: z.string().min(1).max(40),
          }),
        )
        .min(2)
        .max(8)
        .optional(),
      settlementCurrency: z.string().min(3).max(10).optional(),
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const subjectCtx = options.resolveSubjectContext?.(ctx, {
        subjectType: input.subjectType,
        subjectId: input.subjectId,
      });
      const positions = subjectCtx?.positions ?? input.positions;
      const settlementCurrency = subjectCtx?.settlementCurrency ?? input.settlementCurrency;
      if (!positions || !settlementCurrency) {
        return err(appError('NOT_FOUND'));
      }
      const plan = computeCompensationPlan({
        positions,
        settlementCurrency,
        toleranceRefRate: subjectCtx?.toleranceRefRate,
        acceptedImbalances: input.acceptedImbalances,
        registry,
      });
      return ok(plan);
    },
  });

  const get = defineQuery({
    name: 'mutiny.compensation.get',
    module: COMPENSATION_MODULE,
    capability: 'mutiny.compensation.read',
    input: z.strictObject({ compensationLegId: mutinyIdSchema }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const found = ctx.tx.repo(compensationLegRepo).get(input.compensationLegId);
      if (!found) return err(appError('NOT_FOUND'));
      const leg = found.data;
      const dueMs = leg.dueAt ? tryParseIsoMs(leg.dueAt) : null;
      const expiresInMs = dueMs !== null ? Math.max(0, dueMs - ctx.clock.now()) : undefined;
      return ok({
        leg,
        ...(leg.claimStatusLabel !== undefined ? { claimStatusLabel: leg.claimStatusLabel } : {}),
        ...(expiresInMs !== undefined ? { expiresInMs } : {}),
      });
    },
  });

  const listForSubject = defineQuery({
    name: 'mutiny.compensation.list_for_subject',
    module: COMPENSATION_MODULE,
    capability: 'mutiny.compensation.read',
    input: z.strictObject({
      subjectType: compensationSubjectTypeSchema,
      subjectId: mutinyIdSchema,
      status: compensationStatusSchema.optional(),
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const queried = ctx.tx.repo(compensationLegRepo).query({
        where: { subjectTypeId: `${input.subjectType}\u0000${input.subjectId}` },
        limit: 32,
      });
      if (!queried.ok) return queried;
      const allForSubject = queried.value.items.map((r) => r.data);
      const items = input.status ? allForSubject.filter((l) => l.status === input.status) : allForSubject;
      const relevant = allForSubject.filter((l) => l.status !== 'withdrawn' && l.status !== 'waived');
      const allSettled = relevant.every((l) => l.status === 'settled');
      return ok({ items, allSettled });
    },
  });

  return {
    propose,
    withdraw,
    claim,
    activate,
    suggestPlan,
    get,
    listForSubject,
    all: [propose, withdraw, claim, activate, suggestPlan, get, listForSubject] as const,
  };
}
