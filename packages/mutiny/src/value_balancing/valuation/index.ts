// F02.S04.M03 Participant valuation (ADR-0016 local-first). Declared values only, never a platform appraisal.
import {
  appError,
  boundedString,
  codePointLength,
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
  DAY_MS,
  computeContentCid,
  formatIsoMs,
  isBoundedPositiveMinor,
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
  type MutinyFederationConsentPort,
  type MutinyMoney,
  type MutinyPublishPort,
  type MutinySyncState,
} from '../../shared.ts';

export const VALUATION_MODULE = 'F02.S04.M03' as const;
export const ITEM_VALUATION_SCHEMA = 'classrup.mutiny.item_valuation/v1' as const;
export const ITEM_VALUATION_PROJECTION_SCHEMA = 'classrup.mutiny.item_valuation_projection/v1' as const;
export const VALUATION_FLAG_SCHEMA = 'classrup.mutiny.valuation_flag/v1' as const;
export const VALUATION_NOT_APPRAISAL_NOTICE_KEY = 'mutiny.valuation.not_an_appraisal' as const;

const FLAG_COOLDOWN_MS = 30 * DAY_MS;
const MAX_STORED_FLAGS = 10;
const MAX_FLAG_COUNT = 100;

export const valuationErrors = defineErrors({
  MUTINY_VALUATION_ITEM_INVALID: { status: 422, retryable: false },
  MUTINY_VALUATION_LOCKED: { status: 409, retryable: false },
  MUTINY_VALUATION_FLAG_NOT_ALLOWED: { status: 403, retryable: false },
  MUTINY_VALUATION_ACK_INVALID: { status: 422, retryable: false },
  MUTINY_VALUATION_STATEMENT_INVALID: { status: 422, retryable: false },
});

export const valuationBasisSchema = z.enum([
  'retail_estimate',
  'purchase_price',
  'replacement_cost',
  'other',
]);
export type ValuationBasis = z.output<typeof valuationBasisSchema>;

export const valuationPlausibilitySchema = z.enum(['ok', 'low', 'high', 'unchecked']);
export type ValuationPlausibility = z.output<typeof valuationPlausibilitySchema>;

export const valuationStatusSchema = z.enum(['declared', 'flagged', 'acknowledged', 'superseded']);
export type ValuationStatus = z.output<typeof valuationStatusSchema>;

export const valuationFlagReasonSchema = z.enum(['too_high', 'too_low', 'unclear', 'implausible_auto']);
export type ValuationFlagReason = z.output<typeof valuationFlagReasonSchema>;

export const valuationFlagEntrySchema = z.strictObject({
  flagId: mutinyIdSchema,
  byActorId: mutinyDidSchema,
  subjectType: z.enum(['trade_proposal', 'cycle']),
  subjectId: mutinyIdSchema,
  reason: valuationFlagReasonSchema,
  comment: note280Schema.optional(),
  status: z.enum(['open', 'answered', 'closed']),
  flaggedAtLocal: mutinyTimestampSchema,
});
export type ValuationFlagEntry = z.output<typeof valuationFlagEntrySchema>;

/** Whitelisted public projection payload (V10). Never carries flags, flagCount, lockedBySubjectId, referencePrice, or ratioPermille. */
export const itemValuationProjectionPayloadSchema = z.strictObject({
  ownerId: mutinyDidSchema,
  inventoryItemId: mutinyIdSchema,
  listingCid: mutinyCidSchema,
  declared: positiveMoneySchema,
  basis: valuationBasisSchema,
  note: note280Schema.optional(),
  plausibility: valuationPlausibilitySchema,
  ackNote: boundedString({ min: 10, max: 280 }).optional(),
  seq: z.int().min(1),
  prev: mutinyCidSchema.optional(),
});
export type ItemValuationProjectionPayload = z.output<typeof itemValuationProjectionPayloadSchema>;

export const valuationFlagPayloadSchema = z.strictObject({
  kind: z.enum(['flag', 'ack']),
  subjectType: z.enum(['trade_proposal', 'cycle']),
  subjectId: mutinyIdSchema,
  inventoryItemId: mutinyIdSchema,
  reason: z.enum(['too_high', 'too_low', 'unclear']).optional(),
  comment: note280Schema.optional(),
  flagId: mutinyIdSchema.optional(),
  ackNote: boundedString({ min: 10, max: 280 }).optional(),
});
export type ValuationFlagPayload = z.output<typeof valuationFlagPayloadSchema>;

export const itemValuationSchema = z.strictObject({
  id: mutinyIdSchema,
  tenantId: mutinyIdSchema,
  ownerId: mutinyDidSchema,
  inventoryItemId: mutinyIdSchema,
  listingCid: mutinyCidSchema,
  declared: positiveMoneySchema,
  basis: valuationBasisSchema,
  note: note280Schema.optional(),
  referencePrice: positiveMoneySchema.optional(),
  ratioPermille: z.int().min(0).optional(),
  plausibility: valuationPlausibilitySchema,
  projectionCid: mutinyCidSchema.optional(),
  status: valuationStatusSchema,
  flagCount: z.int().min(0).max(MAX_FLAG_COUNT),
  flags: z.array(valuationFlagEntrySchema).max(MAX_STORED_FLAGS),
  ackNote: boundedString({ min: 10, max: 280 }).optional(),
  lastFlagStateChangeAt: mutinyTimestampSchema.optional(),
  lockedBySubjectId: mutinyIdSchema.optional(),
  seq: z.int().min(1),
  prev: mutinyCidSchema.optional(),
  cid: mutinyCidSchema,
  sig: z.string().min(1).max(512),
  origin: z.enum(['local', 'peer']),
  provenance: provenanceSchema.optional(),
  revision: z.int().min(1),
  createdAt: mutinyTimestampSchema,
  updatedAt: mutinyTimestampSchema,
});
export type ItemValuation = z.output<typeof itemValuationSchema>;

export const itemValuationRepo = defineRepo({
  type: 'mutiny.item_valuation',
  schema: itemValuationSchema,
  indexes: {
    owner: (d) => d.ownerId,
    item: (d) => d.inventoryItemId,
    status: (d) => d.status,
    current: (d) => (d.status !== 'superseded' ? `${d.ownerId}\u0000${d.inventoryItemId}` : null),
  },
});

export const VALUATION_CLASSIFICATION_MAP: classification.ClassificationMap = Object.freeze({
  schema: ITEM_VALUATION_SCHEMA,
  fields: Object.fromEntries(
    classification.fieldPathsOfZod(itemValuationSchema).map((path) => [
      path,
      {
        class: /^(ownerId|inventoryItemId|listingCid|declared|basis|note|plausibility|seq|prev|cid|sig|projectionCid)$/.test(path)
          ? ('P0' as const)
          : ('P2' as const),
      },
    ]),
  ),
});
try {
  classification.registerClassification(VALUATION_CLASSIFICATION_MAP);
} catch {
  // Idempotent across repeated module loads.
}

export const valuationDeclaredEvent = defineEvent(
  'mutiny.valuation.declared',
  1,
  'P0',
  z.strictObject({
    valuationId: mutinyIdSchema,
    ownerId: mutinyDidSchema,
    inventoryItemId: mutinyIdSchema,
    declared: positiveMoneySchema,
    basis: valuationBasisSchema,
    plausibility: valuationPlausibilitySchema,
    status: valuationStatusSchema,
    seq: z.int().min(1),
    origin: z.enum(['local', 'peer']),
  }),
);

export const valuationFlaggedEvent = defineEvent(
  'mutiny.valuation.flagged',
  1,
  'P2',
  z.strictObject({
    valuationId: mutinyIdSchema,
    ownerId: mutinyDidSchema,
    inventoryItemId: mutinyIdSchema,
    kind: z.enum(['auto', 'peer']),
    scope: z.enum(['global', 'subject']),
    subjectType: z.enum(['trade_proposal', 'cycle']).optional(),
    subjectId: mutinyIdSchema.optional(),
    reason: valuationFlagReasonSchema,
    origin: z.enum(['local', 'peer']),
  }),
);

/** Pure integer plausibility computation (V05): floor(declared * 1000 / ref). <200 low, >5000 high, else ok. */
export function computeValuationPlausibility(
  declared: MutinyMoney,
  referencePrice?: MutinyMoney,
): { readonly plausibility: ValuationPlausibility; readonly ratioPermille?: number } {
  if (!referencePrice || referencePrice.currency !== declared.currency) {
    return { plausibility: 'unchecked' };
  }
  const decl = BigInt(declared.amount);
  const ref = BigInt(referencePrice.amount);
  if (ref <= 0n) return { plausibility: 'unchecked' };
  const ratioBig = (decl * 1000n) / ref;
  const ratioPermille = ratioBig > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(ratioBig);
  if (ratioBig < 200n) return { plausibility: 'low', ratioPermille };
  if (ratioBig > 5000n) return { plausibility: 'high', ratioPermille };
  return { plausibility: 'ok', ratioPermille };
}

/** Builds the strictly whitelisted public projection payload (V10). */
export function buildValuationProjectionPayload(input: {
  readonly ownerId: string;
  readonly inventoryItemId: string;
  readonly listingCid: string;
  readonly declared: MutinyMoney;
  readonly basis: ValuationBasis;
  readonly note?: string;
  readonly plausibility: ValuationPlausibility;
  readonly ackNote?: string;
  readonly seq: number;
  readonly prev?: string;
}): ItemValuationProjectionPayload {
  return itemValuationProjectionPayloadSchema.parse({
    ownerId: input.ownerId,
    inventoryItemId: input.inventoryItemId,
    listingCid: input.listingCid,
    declared: input.declared,
    basis: input.basis,
    ...(input.note !== undefined ? { note: input.note } : {}),
    plausibility: input.plausibility,
    ...(input.ackNote !== undefined ? { ackNote: input.ackNote } : {}),
    seq: input.seq,
    ...(input.prev !== undefined ? { prev: input.prev } : {}),
  });
}

/** Checks whether a valuation currently blocks matching globally (auto-flag) or consent in a specific subject (peer flag). */
export function isValuationBlockedForSubject(valuation: ItemValuation, subjectId?: string): boolean {
  if (valuation.status === 'flagged') return true;
  if (!subjectId) return false;
  return valuation.flags.some((f) => f.status === 'open' && f.subjectId === subjectId);
}

export interface ValuationItemInfo {
  readonly ownerId: string;
  readonly listingCid: string;
  readonly published: boolean;
  readonly barterAcceptable: boolean;
  readonly referencePrice?: MutinyMoney;
}

export interface ValuationOptions {
  readonly getItemInfo?: (ctx: CommandContext, inventoryItemId: string) => ValuationItemInfo | undefined;
  readonly isCurrencyKnown?: (code: string) => boolean;
  readonly canFlagSubject?: (input: {
    readonly subjectType: 'trade_proposal' | 'cycle';
    readonly subjectId: string;
    readonly inventoryItemId: string;
    readonly ownerId: string;
    readonly flaggerId: string;
  }) => boolean;
  readonly blockPort?: MutinyBlockPort;
  readonly consentPort?: MutinyFederationConsentPort;
  readonly publishPort?: MutinyPublishPort;
}

export function valuationDefinitions(options: ValuationOptions = {}) {
  const declare = defineCommand({
    name: 'mutiny.valuation.declare',
    module: VALUATION_MODULE,
    capability: 'mutiny.valuation.declare',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      inventoryItemId: mutinyIdSchema,
      declared: positiveMoneySchema,
      basis: valuationBasisSchema,
      note: note280Schema.optional(),
      listingCid: mutinyCidSchema.optional(),
      referencePrice: positiveMoneySchema.optional(),
    }),
    async handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const ownerId = actor.value;

      if (!isBoundedPositiveMinor(input.declared.amount)) {
        return err(appError('VALIDATION_FAILED'));
      }
      if (options.isCurrencyKnown && !options.isCurrencyKnown(input.declared.currency)) {
        return err(appError('VALIDATION_FAILED', { params: { currency: input.declared.currency } }));
      }

      const itemInfo = options.getItemInfo?.(ctx, input.inventoryItemId);
      if (options.getItemInfo) {
        if (!itemInfo || itemInfo.ownerId !== ownerId || !itemInfo.published || !itemInfo.barterAcceptable) {
          return err(valuationErrors.make('MUTINY_VALUATION_ITEM_INVALID'));
        }
      }

      const listingCid = itemInfo?.listingCid ?? input.listingCid ?? computeContentCid({ ownerId, inventoryItemId: input.inventoryItemId });
      const referencePrice = itemInfo?.referencePrice ?? input.referencePrice;

      const repo = ctx.tx.repo(itemValuationRepo);
      const existingQuery = repo.query({ where: { current: `${ownerId}\u0000${input.inventoryItemId}` }, limit: 5 });
      if (!existingQuery.ok) return existingQuery;
      const currentRec = existingQuery.value.items[0];

      if (currentRec?.data.lockedBySubjectId) {
        return err(valuationErrors.make('MUTINY_VALUATION_LOCKED'));
      }

      // Check federation_publish consent per relay when consentPort is configured (V11).
      let consentedRelays: readonly string[] | undefined;
      if (options.consentPort) {
        const selected = options.consentPort.selectedRelays?.() ?? [];
        consentedRelays = selected.filter((r) => options.consentPort!.isFederationPublishGranted(r));
        if (selected.length > 0 && consentedRelays.length === 0) {
          return err(appError('PRECONDITION_FAILED', { params: { reason: 'federation_publish_not_granted' } }));
        }
      }

      const nowIso = formatIsoMs(ctx.clock.now());
      const { plausibility, ratioPermille } = computeValuationPlausibility(input.declared, referencePrice);
      const status: ValuationStatus = plausibility === 'low' || plausibility === 'high' ? 'flagged' : 'declared';
      const seq = (currentRec?.data.seq ?? 0) + 1;
      const prev = currentRec?.data.projectionCid;

      const projection = buildValuationProjectionPayload({
        ownerId,
        inventoryItemId: input.inventoryItemId,
        listingCid,
        declared: input.declared,
        basis: input.basis,
        note: input.note,
        plausibility,
        seq,
        prev,
      });

      let projectionCid = computeContentCid(projection);
      let sig = `local:${projectionCid}`;
      let syncState: MutinySyncState = 'local_committed';

      if (options.publishPort) {
        const pub = await options.publishPort.publish({
          type: ITEM_VALUATION_PROJECTION_SCHEMA,
          audience: 'public',
          payload: projection,
          relays: consentedRelays,
        });
        if (!pub.ok) return pub;
        projectionCid = pub.value.cid;
        sig = pub.value.sig;
        syncState = pub.value.syncState;
      }

      if (currentRec) {
        const superseded: ItemValuation = {
          ...currentRec.data,
          status: 'superseded',
          revision: currentRec.revision + 1,
          updatedAt: nowIso,
        };
        const supSave = repo.put(currentRec.id, superseded, { expectedRevision: currentRec.revision });
        if (!supSave.ok) return supSave;
      }

      const valuationId = ctx.ids.next();
      const record: ItemValuation = {
        id: valuationId,
        tenantId: ctx.tenantId,
        ownerId,
        inventoryItemId: input.inventoryItemId,
        listingCid,
        declared: input.declared,
        basis: input.basis,
        ...(input.note !== undefined ? { note: input.note } : {}),
        ...(referencePrice !== undefined ? { referencePrice } : {}),
        ...(ratioPermille !== undefined ? { ratioPermille } : {}),
        plausibility,
        projectionCid,
        status,
        flagCount: 0,
        flags: [],
        seq,
        ...(prev !== undefined ? { prev } : {}),
        cid: projectionCid,
        sig,
        origin: 'local',
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const saved = repo.put(valuationId, record, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      ctx.emit(valuationDeclaredEvent, {
        aggregate: { type: 'item_valuation', id: valuationId },
        revision: saved.value.revision,
        payload: {
          valuationId,
          ownerId,
          inventoryItemId: input.inventoryItemId,
          declared: input.declared,
          basis: input.basis,
          plausibility,
          status,
          seq,
          origin: 'local',
        },
      });

      if (status === 'flagged') {
        ctx.emit(valuationFlaggedEvent, {
          aggregate: { type: 'item_valuation', id: valuationId },
          revision: saved.value.revision,
          payload: {
            valuationId,
            ownerId,
            inventoryItemId: input.inventoryItemId,
            kind: 'auto',
            scope: 'global',
            reason: 'implausible_auto',
            origin: 'local',
          },
        });
      }

      return ok({ valuationId, seq, plausibility, status, syncState });
    },
  });

  const flag = defineCommand({
    name: 'mutiny.valuation.flag',
    module: VALUATION_MODULE,
    capability: 'mutiny.valuation.flag',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      valuationId: mutinyIdSchema,
      subjectType: z.enum(['trade_proposal', 'cycle']),
      subjectId: mutinyIdSchema,
      reason: z.enum(['too_high', 'too_low', 'unclear']),
      comment: note280Schema.optional(),
    }),
    async handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const flaggerId = actor.value;
      const nowMs = ctx.clock.now();
      const nowIso = formatIsoMs(nowMs);

      const repo = ctx.tx.repo(itemValuationRepo);
      const found = repo.get(input.valuationId);
      if (!found) return err(appError('NOT_FOUND'));
      const val = found.data;

      if (val.ownerId === flaggerId) {
        return err(valuationErrors.make('MUTINY_VALUATION_FLAG_NOT_ALLOWED'));
      }
      if (
        options.canFlagSubject &&
        !options.canFlagSubject({
          subjectType: input.subjectType,
          subjectId: input.subjectId,
          inventoryItemId: val.inventoryItemId,
          ownerId: val.ownerId,
          flaggerId,
        })
      ) {
        return err(valuationErrors.make('MUTINY_VALUATION_FLAG_NOT_ALLOWED'));
      }

      // V06: same flagger cannot flag same item within 30 days.
      const priorByFlagger = val.flags.find((f) => {
        if (f.byActorId !== flaggerId) return false;
        const at = tryParseIsoMs(f.flaggedAtLocal);
        return at !== null && nowMs - at < FLAG_COOLDOWN_MS;
      });
      if (priorByFlagger) {
        return err(valuationErrors.make('MUTINY_VALUATION_FLAG_NOT_ALLOWED'));
      }

      const flagId = ctx.ids.next();
      const entry: ValuationFlagEntry = {
        flagId,
        byActorId: flaggerId,
        subjectType: input.subjectType,
        subjectId: input.subjectId,
        reason: input.reason,
        ...(input.comment !== undefined ? { comment: input.comment } : {}),
        status: 'open',
        flaggedAtLocal: nowIso,
      };

      let syncState: MutinySyncState = 'local_committed';
      if (options.publishPort) {
        const pub = await options.publishPort.publish({
          type: VALUATION_FLAG_SCHEMA,
          audience: 'direct',
          payload: {
            kind: 'flag',
            subjectType: input.subjectType,
            subjectId: input.subjectId,
            inventoryItemId: val.inventoryItemId,
            reason: input.reason,
            ...(input.comment !== undefined ? { comment: input.comment } : {}),
            flagId,
          },
        });
        if (!pub.ok) return pub;
        syncState = pub.value.syncState;
      }

      const nextFlags = val.flags.length < MAX_STORED_FLAGS ? [...val.flags, entry] : val.flags;
      const updated: ItemValuation = {
        ...val,
        flagCount: Math.min(MAX_FLAG_COUNT, val.flagCount + 1),
        flags: nextFlags,
        revision: found.revision + 1,
        updatedAt: nowIso,
      };
      const saved = repo.put(found.id, updated, { expectedRevision: found.revision });
      if (!saved.ok) return saved;

      return ok({ flagId, syncState });
    },
  });

  const acknowledge = defineCommand({
    name: 'mutiny.valuation.acknowledge',
    module: VALUATION_MODULE,
    capability: 'mutiny.valuation.acknowledge',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      valuationId: mutinyIdSchema,
      ackNote: boundedString({ min: 10, max: 280 }),
      flagId: mutinyIdSchema.optional(),
      expectedRevision: z.int().min(1),
    }),
    async handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const ownerId = actor.value;

      const repo = ctx.tx.repo(itemValuationRepo);
      const found = repo.get(input.valuationId);
      if (!found) return err(appError('NOT_FOUND'));
      if (found.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: found.revision } }));
      }

      const val = found.data;
      if (val.ownerId !== ownerId) {
        return err(valuationErrors.make('MUTINY_VALUATION_ACK_INVALID'));
      }
      if (val.lockedBySubjectId) {
        return err(valuationErrors.make('MUTINY_VALUATION_LOCKED'));
      }
      if (codePointLength(input.ackNote) < 10 || codePointLength(input.ackNote) > 280) {
        return err(valuationErrors.make('MUTINY_VALUATION_ACK_INVALID'));
      }

      const nowIso = formatIsoMs(ctx.clock.now());
      let syncState: MutinySyncState = 'local_committed';

      // Peer flag acknowledgement (scoped to that flag's subject; does not publish ackNote to public projection).
      if (input.flagId !== undefined) {
        const flagEntry = val.flags.find((f) => f.flagId === input.flagId && f.status === 'open');
        if (!flagEntry) {
          return err(valuationErrors.make('MUTINY_VALUATION_ACK_INVALID'));
        }
        if (options.publishPort) {
          const pub = await options.publishPort.publish({
            type: VALUATION_FLAG_SCHEMA,
            audience: 'participants',
            payload: {
              kind: 'ack',
              subjectType: flagEntry.subjectType,
              subjectId: flagEntry.subjectId,
              inventoryItemId: val.inventoryItemId,
              flagId: flagEntry.flagId,
              ackNote: input.ackNote,
            },
          });
          if (!pub.ok) return pub;
          syncState = pub.value.syncState;
        }
        const nextFlags = val.flags.map((f) => (f.flagId === input.flagId ? { ...f, status: 'answered' as const } : f));
        const updated: ItemValuation = {
          ...val,
          flags: nextFlags,
          ackNote: input.ackNote,
          status: val.status === 'flagged' ? 'flagged' : 'acknowledged',
          revision: found.revision + 1,
          updatedAt: nowIso,
        };
        const saved = repo.put(found.id, updated, { expectedRevision: found.revision });
        if (!saved.ok) return saved;

        ctx.emit(valuationDeclaredEvent, {
          aggregate: { type: 'item_valuation', id: found.id },
          revision: saved.value.revision,
          payload: {
            valuationId: found.id,
            ownerId,
            inventoryItemId: val.inventoryItemId,
            declared: val.declared,
            basis: val.basis,
            plausibility: val.plausibility,
            status: updated.status,
            seq: val.seq,
            origin: 'local',
          },
        });
        return ok({ valuationId: found.id, seq: val.seq, status: 'acknowledged' as const, syncState });
      }

      // Automatic plausibility flag acknowledgement: publishes seq+1 projection carrying ackNote.
      if (val.status !== 'flagged') {
        return err(valuationErrors.make('MUTINY_VALUATION_ACK_INVALID'));
      }

      const nextSeq = val.seq + 1;
      const projection = buildValuationProjectionPayload({
        ownerId,
        inventoryItemId: val.inventoryItemId,
        listingCid: val.listingCid,
        declared: val.declared,
        basis: val.basis,
        note: val.note,
        plausibility: val.plausibility,
        ackNote: input.ackNote,
        seq: nextSeq,
        prev: val.projectionCid,
      });

      let projectionCid = computeContentCid(projection);
      let sig = `local:${projectionCid}`;
      if (options.publishPort) {
        const pub = await options.publishPort.publish({
          type: ITEM_VALUATION_PROJECTION_SCHEMA,
          audience: 'public',
          payload: projection,
        });
        if (!pub.ok) return pub;
        projectionCid = pub.value.cid;
        sig = pub.value.sig;
        syncState = pub.value.syncState;
      }

      const updated: ItemValuation = {
        ...val,
        ackNote: input.ackNote,
        status: 'acknowledged',
        seq: nextSeq,
        prev: val.projectionCid,
        projectionCid,
        cid: projectionCid,
        sig,
        revision: found.revision + 1,
        updatedAt: nowIso,
      };
      const saved = repo.put(found.id, updated, { expectedRevision: found.revision });
      if (!saved.ok) return saved;

      ctx.emit(valuationDeclaredEvent, {
        aggregate: { type: 'item_valuation', id: found.id },
        revision: saved.value.revision,
        payload: {
          valuationId: found.id,
          ownerId,
          inventoryItemId: val.inventoryItemId,
          declared: val.declared,
          basis: val.basis,
          plausibility: val.plausibility,
          status: 'acknowledged',
          seq: nextSeq,
          origin: 'local',
        },
      });

      return ok({ valuationId: found.id, seq: nextSeq, status: 'acknowledged' as const, syncState });
    },
  });

  const ingest = defineCommand({
    name: 'mutiny.valuation.ingest',
    module: VALUATION_MODULE,
    capability: 'mutiny.valuation.ingest',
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

      const verified = await verifyInboundEnvelope(input.envelope, { now: nowMs });
      if (!verified.ok) {
        return err(valuationErrors.make('MUTINY_VALUATION_STATEMENT_INVALID'));
      }
      const env = verified.value;
      if (isClaimedTimeFromFuture(env.createdAt, nowMs)) {
        return err(valuationErrors.make('MUTINY_VALUATION_STATEMENT_INVALID'));
      }
      // N7: silently drop statements from DIDs the principal blocked.
      if (options.blockPort?.isBlocked(localPrincipal, env.author)) {
        return ok({ accepted: false });
      }

      const repo = ctx.tx.repo(itemValuationRepo);

      if (env.type === ITEM_VALUATION_PROJECTION_SCHEMA) {
        const parsed = itemValuationProjectionPayloadSchema.safeParse(env.payload);
        if (!parsed.success) {
          return err(valuationErrors.make('MUTINY_VALUATION_STATEMENT_INVALID'));
        }
        const payload = parsed.data;
        if (payload.ownerId !== env.author || !isBoundedPositiveMinor(payload.declared.amount)) {
          return err(valuationErrors.make('MUTINY_VALUATION_STATEMENT_INVALID'));
        }

        const existingQuery = repo.query({
          where: { current: `${payload.ownerId}\u0000${payload.inventoryItemId}` },
          limit: 5,
        });
        if (!existingQuery.ok) return existingQuery;
        const currentRec = existingQuery.value.items[0];
        if (currentRec) {
          if (currentRec.data.cid === env.cid) {
            return ok({ accepted: true, valuationId: currentRec.id });
          }
          if (payload.seq <= currentRec.data.seq || payload.prev !== currentRec.data.cid) {
            return ok({ accepted: false, quarantineReason: 'MUTINY_VALUATION_STATEMENT_INVALID' });
          }
          const supSave = repo.put(
            currentRec.id,
            { ...currentRec.data, status: 'superseded', revision: currentRec.revision + 1, updatedAt: nowIso },
            { expectedRevision: currentRec.revision },
          );
          if (!supSave.ok) return supSave;
        }

        const status: ValuationStatus =
          payload.plausibility === 'low' || payload.plausibility === 'high'
            ? payload.ackNote
              ? 'acknowledged'
              : 'flagged'
            : 'declared';
        const valuationId = ctx.ids.next();
        const record: ItemValuation = {
          id: valuationId,
          tenantId: ctx.tenantId,
          ownerId: payload.ownerId,
          inventoryItemId: payload.inventoryItemId,
          listingCid: payload.listingCid,
          declared: payload.declared,
          basis: payload.basis,
          ...(payload.note !== undefined ? { note: payload.note } : {}),
          plausibility: payload.plausibility,
          projectionCid: env.cid,
          status,
          flagCount: 0,
          flags: [],
          ...(payload.ackNote !== undefined ? { ackNote: payload.ackNote } : {}),
          seq: payload.seq,
          ...(payload.prev !== undefined ? { prev: payload.prev } : {}),
          cid: env.cid,
          sig: env.sig,
          origin: 'peer',
          provenance: {
            ...input.provenance,
            receivedAt: nowIso,
            verifiedAt: nowIso,
          },
          revision: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        const saved = repo.put(valuationId, record, { expectedRevision: 0 });
        if (!saved.ok) return saved;

        ctx.emit(valuationDeclaredEvent, {
          aggregate: { type: 'item_valuation', id: valuationId },
          revision: saved.value.revision,
          payload: {
            valuationId,
            ownerId: payload.ownerId,
            inventoryItemId: payload.inventoryItemId,
            declared: payload.declared,
            basis: payload.basis,
            plausibility: payload.plausibility,
            status,
            seq: payload.seq,
            origin: 'peer',
          },
        });
        return ok({ accepted: true, valuationId });
      }

      if (env.type === VALUATION_FLAG_SCHEMA) {
        const parsed = valuationFlagPayloadSchema.safeParse(env.payload);
        if (!parsed.success) {
          return err(valuationErrors.make('MUTINY_VALUATION_STATEMENT_INVALID'));
        }
        const payload = parsed.data;
        const itemQuery = repo.query({ where: { item: payload.inventoryItemId }, limit: 20 });
        if (!itemQuery.ok) return itemQuery;
        const targetRec = itemQuery.value.items.find((r) => r.data.status !== 'superseded');
        if (!targetRec) {
          return ok({ accepted: false, quarantineReason: 'NOT_FOUND' });
        }

        const val = targetRec.data;
        if (payload.kind === 'ack') {
          if (env.author !== val.ownerId || !payload.flagId || !payload.ackNote) {
            return err(valuationErrors.make('MUTINY_VALUATION_STATEMENT_INVALID'));
          }
          const nextFlags = val.flags.map((f) => (f.flagId === payload.flagId ? { ...f, status: 'answered' as const } : f));
          const updated: ItemValuation = {
            ...val,
            flags: nextFlags,
            ackNote: payload.ackNote,
            revision: targetRec.revision + 1,
            updatedAt: nowIso,
          };
          const saved = repo.put(targetRec.id, updated, { expectedRevision: targetRec.revision });
          if (!saved.ok) return saved;
          return ok({ accepted: true, valuationId: targetRec.id });
        }

        // Peer flag (kind === 'flag'): V06 & V09 checks.
        if (!payload.reason || env.author === val.ownerId) {
          return err(valuationErrors.make('MUTINY_VALUATION_FLAG_NOT_ALLOWED'));
        }
        if (
          options.canFlagSubject &&
          !options.canFlagSubject({
            subjectType: payload.subjectType,
            subjectId: payload.subjectId,
            inventoryItemId: payload.inventoryItemId,
            ownerId: val.ownerId,
            flaggerId: env.author,
          })
        ) {
          return err(valuationErrors.make('MUTINY_VALUATION_FLAG_NOT_ALLOWED'));
        }
        const recentByAuthor = val.flags.some((f) => {
          if (f.byActorId !== env.author) return false;
          const at = tryParseIsoMs(f.flaggedAtLocal);
          return at !== null && nowMs - at < FLAG_COOLDOWN_MS;
        });
        if (recentByAuthor) {
          return err(valuationErrors.make('MUTINY_VALUATION_FLAG_NOT_ALLOWED'));
        }

        const lastChangeMs = val.lastFlagStateChangeAt ? tryParseIsoMs(val.lastFlagStateChangeAt) : null;
        const within30dCooldown = lastChangeMs !== null && nowMs - lastChangeMs < FLAG_COOLDOWN_MS;
        if (within30dCooldown) {
          const countedOnly: ItemValuation = {
            ...val,
            flagCount: Math.min(MAX_FLAG_COUNT, val.flagCount + 1),
            revision: targetRec.revision + 1,
            updatedAt: nowIso,
          };
          const saved = repo.put(targetRec.id, countedOnly, { expectedRevision: targetRec.revision });
          if (!saved.ok) return saved;
          return err(appError('RATE_LIMITED', { params: { reason: 'flag_cooldown_30d' } }));
        }

        const flagEntry: ValuationFlagEntry = {
          flagId: payload.flagId ?? ctx.ids.next(),
          byActorId: env.author,
          subjectType: payload.subjectType,
          subjectId: payload.subjectId,
          reason: payload.reason,
          ...(payload.comment !== undefined ? { comment: payload.comment } : {}),
          status: 'open',
          flaggedAtLocal: nowIso,
        };
        const updated: ItemValuation = {
          ...val,
          flagCount: Math.min(MAX_FLAG_COUNT, val.flagCount + 1),
          flags: val.flags.length < MAX_STORED_FLAGS ? [...val.flags, flagEntry] : val.flags,
          lastFlagStateChangeAt: nowIso,
          revision: targetRec.revision + 1,
          updatedAt: nowIso,
        };
        const saved = repo.put(targetRec.id, updated, { expectedRevision: targetRec.revision });
        if (!saved.ok) return saved;

        ctx.emit(valuationFlaggedEvent, {
          aggregate: { type: 'item_valuation', id: targetRec.id },
          revision: saved.value.revision,
          payload: {
            valuationId: targetRec.id,
            ownerId: val.ownerId,
            inventoryItemId: val.inventoryItemId,
            kind: 'peer',
            scope: 'subject',
            subjectType: payload.subjectType,
            subjectId: payload.subjectId,
            reason: payload.reason,
            origin: 'peer',
          },
        });
        return ok({ accepted: true, valuationId: targetRec.id });
      }

      return err(appError('UNSUPPORTED_SCHEMA_VERSION', { params: { type: env.type } }));
    },
  });

  const get = defineQuery({
    name: 'mutiny.valuation.get',
    module: VALUATION_MODULE,
    capability: 'mutiny.valuation.read',
    input: z.strictObject({ valuationId: mutinyIdSchema }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const found = ctx.tx.repo(itemValuationRepo).get(input.valuationId);
      if (!found) return err(appError('NOT_FOUND'));
      return ok({ valuation: found.data });
    },
  });

  const listMine = defineQuery({
    name: 'mutiny.valuation.list_mine',
    module: VALUATION_MODULE,
    capability: 'mutiny.valuation.read',
    input: z.strictObject({
      status: valuationStatusSchema.optional(),
      cursor: z.string().max(64).optional(),
      limit: z.int().min(1).max(50).optional(),
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const queried = ctx.tx.repo(itemValuationRepo).query({ where: { owner: actor.value }, limit: 500 });
      if (!queried.ok) return queried;
      const filtered = queried.value.items
        .map((r) => r.data)
        .filter((v) => (input.status === undefined ? true : v.status === input.status));
      return ok(paginateItems(filtered, input.cursor, input.limit ?? 50));
    },
  });

  const listForItems = defineQuery({
    name: 'mutiny.valuation.list_for_items',
    module: VALUATION_MODULE,
    capability: 'mutiny.valuation.read',
    input: z.strictObject({
      inventoryItemIds: z.array(mutinyIdSchema).min(1).max(200),
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const repo = ctx.tx.repo(itemValuationRepo);
      const items: ItemValuation[] = [];
      for (const itemId of input.inventoryItemIds) {
        const res = repo.query({ where: { item: itemId }, limit: 10 });
        if (!res.ok) return res;
        const current = res.value.items.find((r) => r.data.status !== 'superseded');
        if (current) items.push(current.data);
      }
      return ok({ items });
    },
  });

  return {
    declare,
    flag,
    acknowledge,
    ingest,
    get,
    listMine,
    listForItems,
    all: [declare, flag, acknowledge, ingest, get, listMine, listForItems] as const,
  };
}
