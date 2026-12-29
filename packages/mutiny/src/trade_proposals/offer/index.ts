// F02.S01.M03 Barter offer items: trade legs (ADR-0016 local-first).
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
  type CommandContext,
} from '@classrup/kernel';
import { classification } from '@classrup/privacy';
import {
  computeContentCid,
  formatIsoMs,
  isBoundedPositiveMinor,
  itemIdentityKey,
  mutinyCidSchema,
  mutinyDidSchema,
  mutinyIdSchema,
  mutinyTimestampSchema,
  positiveMoneySchema,
  requireUserActor,
  subjectTypeCoreSchema,
  type MutinyMoney,
} from '../../shared.ts';
import { proposalPartyRepo } from '../party/index.ts';
import { itemValuationRepo } from '../../value_balancing/valuation/index.ts';

export const TRADE_LEG_MODULE = 'F02.S01.M03' as const;
export const TRADE_LEG_SCHEMA = 'classrup.mutiny.trade_leg/v1' as const;

const MAX_LEGS_PER_SUBJECT = 8;
const MAX_DIRECT_ITEMS_PER_LEG = 5;
const MAX_DEFINED_UNREFERENCED_LEGS = 200;

export const tradeLegErrors = defineErrors({
  MUTINY_LEG_ITEMS_INVALID: { status: 422, retryable: false },
  MUTINY_LEG_PARTY_INVALID: { status: 422, retryable: false },
  MUTINY_LEG_LIMIT: { status: 409, retryable: false },
  MUTINY_ITEM_UNAVAILABLE: { status: 409, retryable: false },
  MUTINY_ITEM_NOT_OWNED: { status: 422, retryable: false },
  MUTINY_ITEM_DUPLICATE: { status: 422, retryable: false },
});

export const tradeLegItemSchema = z.strictObject({
  listingId: mutinyIdSchema,
  listingCid: mutinyCidSchema,
  listingRevisionHash: mutinyCidSchema,
  variantId: mutinyIdSchema.optional(),
  quantity: z.int().min(1).max(99),
  declaredValue: positiveMoneySchema,
  valuationId: mutinyIdSchema.optional(),
  /** Vault-local only (N29); never included in cross-vault snapshots. */
  inventoryItemId: mutinyIdSchema.optional(),
});
export type TradeLegItem = z.output<typeof tradeLegItemSchema>;

export const tradeLegStatusSchema = z.enum(['defined', 'referenced', 'voided']);
export type TradeLegStatus = z.output<typeof tradeLegStatusSchema>;

export const tradeLegSchema = z.strictObject({
  id: mutinyIdSchema,
  tenantId: mutinyIdSchema,
  subjectType: subjectTypeCoreSchema,
  subjectId: mutinyIdSchema,
  position: z.int().min(0).max(7),
  giverId: mutinyDidSchema,
  receiverId: mutinyDidSchema,
  items: z.array(tradeLegItemSchema).min(1).max(MAX_DIRECT_ITEMS_PER_LEG),
  legValue: positiveMoneySchema,
  basis: z.enum(['local_inventory', 'signed_listing']),
  status: tradeLegStatusSchema,
  origin: z.enum(['local', 'peer']),
  listingChanged: z.boolean().optional(),
  provenance: z
    .strictObject({
      revisionId: mutinyIdSchema.optional(),
      author: mutinyDidSchema.optional(),
      receivedAt: mutinyTimestampSchema,
    })
    .optional(),
  revision: z.int().min(1),
  createdAt: mutinyTimestampSchema,
  updatedAt: mutinyTimestampSchema,
});
export type TradeLeg = z.output<typeof tradeLegSchema>;

export const tradeLegRepo = defineRepo({
  type: 'mutiny.trade_leg',
  schema: tradeLegSchema,
  indexes: {
    subject: (d) => d.subjectId,
    subjectStatus: (d) => `${d.subjectId}\u0000${d.status}`,
    status: (d) => d.status,
  },
});

export const TRADE_LEG_CLASSIFICATION_MAP: classification.ClassificationMap = Object.freeze({
  schema: TRADE_LEG_SCHEMA,
  fields: Object.fromEntries(
    classification.fieldPathsOfZod(tradeLegSchema).map((path) => [path, { class: 'P2' as const }]),
  ),
});
try {
  classification.registerClassification(TRADE_LEG_CLASSIFICATION_MAP);
} catch {
  // Idempotent across repeated module loads.
}

export const legDefinedEvent = defineEvent(
  'mutiny.leg.defined',
  1,
  'P2',
  z.strictObject({
    legId: mutinyIdSchema,
    subjectType: subjectTypeCoreSchema,
    subjectId: mutinyIdSchema,
    position: z.int().min(0).max(7),
    giverId: mutinyDidSchema,
    receiverId: mutinyDidSchema,
    itemCount: z.int().min(1).max(MAX_DIRECT_ITEMS_PER_LEG),
    legValue: positiveMoneySchema,
    origin: z.enum(['local', 'peer']),
  }),
);

export interface LegInventoryCheckResult {
  readonly available: boolean;
  readonly ownedByPrincipal: boolean;
  readonly inventoryItemId: string;
  readonly listingRevisionHash?: string;
}

export interface LegPeerListingCheckResult {
  readonly exists: boolean;
  readonly tombstoned: boolean;
  readonly ownerId: string;
  readonly barterAcceptable: boolean;
  readonly listingRevisionHash: string;
  readonly latestRevisionHash?: string;
}

export interface TradeLegOptions {
  readonly checkOwnInventory?: (
    ctx: CommandContext,
    input: { readonly ownerId: string; readonly listingId: string; readonly variantId?: string; readonly quantity: number },
  ) => LegInventoryCheckResult | undefined;
  readonly checkPeerListing?: (
    ctx: CommandContext,
    input: { readonly listingId: string; readonly listingCid: string; readonly variantId?: string },
  ) => LegPeerListingCheckResult | undefined;
  readonly isCurrencyKnown?: (code: string) => boolean;
}

function sumLegMoney(items: readonly { readonly declaredValue: MutinyMoney; readonly quantity: number }[]): MutinyMoney | null {
  const first = items[0];
  if (!first) return null;
  const currency = first.declaredValue.currency;
  let total = 0n;
  for (const item of items) {
    if (item.declaredValue.currency !== currency) return null;
    if (!isBoundedPositiveMinor(item.declaredValue.amount)) return null;
    total += BigInt(item.declaredValue.amount) * BigInt(item.quantity);
  }
  const amount = total.toString();
  if (!isBoundedPositiveMinor(amount)) return null;
  return { amount, currency };
}

export function tradeLegDefinitions(options: TradeLegOptions = {}) {
  const define = defineCommand({
    name: 'mutiny.leg.define',
    module: TRADE_LEG_MODULE,
    capability: 'mutiny.leg.define',
    idempotent: true,
    input: z.strictObject({
      subjectType: subjectTypeCoreSchema,
      subjectId: mutinyIdSchema,
      position: z.int().min(0).max(7),
      giverId: mutinyDidSchema,
      receiverId: mutinyDidSchema,
      items: z
        .array(
          z.strictObject({
            listingId: mutinyIdSchema,
            listingCid: mutinyCidSchema,
            listingRevisionHash: mutinyCidSchema.optional(),
            variantId: mutinyIdSchema.optional(),
            quantity: z.int().min(1).max(99),
            declaredValue: positiveMoneySchema.optional(),
            valuationId: mutinyIdSchema.optional(),
            inventoryItemId: mutinyIdSchema.optional(),
          }),
        )
        .min(1)
        .max(MAX_DIRECT_ITEMS_PER_LEG),
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const localPrincipal = actor.value;
      const nowIso = formatIsoMs(ctx.clock.now());

      // V01: cycle legs have exactly 1 item line with quantity 1.
      if (input.subjectType === 'cycle' && (input.items.length !== 1 || input.items[0]!.quantity !== 1)) {
        return err(tradeLegErrors.make('MUTINY_LEG_ITEMS_INVALID'));
      }

      // V02: giver differs from receiver and both are in roster if roster exists.
      if (input.giverId === input.receiverId) {
        return err(tradeLegErrors.make('MUTINY_LEG_PARTY_INVALID'));
      }
      const partyQuery = ctx.tx.repo(proposalPartyRepo).query({ where: { subject: input.subjectId }, limit: 16 });
      if (!partyQuery.ok) return partyQuery;
      if (partyQuery.value.items.length > 0) {
        const partySet = new Set(partyQuery.value.items.map((p) => p.data.actorId));
        if (!partySet.has(input.giverId) || !partySet.has(input.receiverId)) {
          return err(tradeLegErrors.make('MUTINY_LEG_PARTY_INVALID'));
        }
      }

      const repo = ctx.tx.repo(tradeLegRepo);
      const subjectLegsRes = repo.query({ where: { subject: input.subjectId }, limit: 32 });
      if (!subjectLegsRes.ok) return subjectLegsRes;
      const activeSubjectLegs = subjectLegsRes.value.items.filter((r) => r.data.status !== 'voided');

      // V06: max 8 legs per subject.
      if (activeSubjectLegs.length >= MAX_LEGS_PER_SUBJECT) {
        return err(tradeLegErrors.make('MUTINY_LEG_LIMIT'));
      }

      // Cap unreferenced defined legs at 200 per vault.
      const definedCount = repo.query({ where: { status: 'defined' }, limit: MAX_DEFINED_UNREFERENCED_LEGS + 1 });
      if (!definedCount.ok) return definedCount;
      if (definedCount.value.items.length >= MAX_DEFINED_UNREFERENCED_LEGS) {
        return err(tradeLegErrors.make('MUTINY_LEG_LIMIT'));
      }

      // Build existing item keys for V05 duplicate check.
      const existingItemKeys = new Set<string>();
      for (const leg of activeSubjectLegs) {
        for (const it of leg.data.items) {
          existingItemKeys.add(itemIdentityKey(leg.data.giverId, it.listingId, it.variantId));
        }
      }

      const valRepo = ctx.tx.repo(itemValuationRepo);
      const isOwn = input.giverId === localPrincipal;
      const basis: 'local_inventory' | 'signed_listing' = isOwn ? 'local_inventory' : 'signed_listing';
      let listingChanged = false;
      const resolvedItems: TradeLegItem[] = [];
      const localKeys = new Set<string>();

      for (const raw of input.items) {
        const key = itemIdentityKey(input.giverId, raw.listingId, raw.variantId);
        if (existingItemKeys.has(key) || localKeys.has(key)) {
          return err(tradeLegErrors.make('MUTINY_ITEM_DUPLICATE'));
        }
        localKeys.add(key);

        let listingRevisionHash = raw.listingRevisionHash ?? raw.listingCid;
        let inventoryItemId = isOwn ? raw.inventoryItemId : undefined;

        if (isOwn && options.checkOwnInventory) {
          const check = options.checkOwnInventory(ctx, {
            ownerId: localPrincipal,
            listingId: raw.listingId,
            variantId: raw.variantId,
            quantity: raw.quantity,
          });
          if (!check || !check.ownedByPrincipal || !check.available) {
            return err(tradeLegErrors.make('MUTINY_ITEM_UNAVAILABLE'));
          }
          inventoryItemId = check.inventoryItemId;
          if (check.listingRevisionHash) listingRevisionHash = check.listingRevisionHash;
        } else if (!isOwn && options.checkPeerListing) {
          const peer = options.checkPeerListing(ctx, {
            listingId: raw.listingId,
            listingCid: raw.listingCid,
            variantId: raw.variantId,
          });
          if (!peer || !peer.exists || peer.tombstoned || peer.ownerId !== input.giverId || !peer.barterAcceptable) {
            return err(tradeLegErrors.make('MUTINY_ITEM_NOT_OWNED'));
          }
          listingRevisionHash = peer.listingRevisionHash;
          if (peer.latestRevisionHash && peer.latestRevisionHash !== peer.listingRevisionHash) {
            listingChanged = true;
          }
        }

        const storedValuation = raw.valuationId ? valRepo.get(raw.valuationId)?.data : undefined;
        const declaredValue = raw.declaredValue ?? storedValuation?.declared;
        if (!declaredValue || !isBoundedPositiveMinor(declaredValue.amount)) {
          return err(appError('VALIDATION_FAILED'));
        }
        if (options.isCurrencyKnown && !options.isCurrencyKnown(declaredValue.currency)) {
          return err(appError('VALIDATION_FAILED'));
        }

        resolvedItems.push({
          listingId: raw.listingId,
          listingCid: raw.listingCid,
          listingRevisionHash,
          ...(raw.variantId !== undefined ? { variantId: raw.variantId } : {}),
          quantity: raw.quantity,
          declaredValue,
          ...(raw.valuationId !== undefined ? { valuationId: raw.valuationId } : {}),
          ...(isOwn && inventoryItemId !== undefined ? { inventoryItemId } : {}),
        });
      }

      const legValue = sumLegMoney(resolvedItems);
      if (!legValue) {
        return err(appError('VALIDATION_FAILED'));
      }

      const legId = ctx.ids.next();
      const record: TradeLeg = {
        id: legId,
        tenantId: ctx.tenantId,
        subjectType: input.subjectType,
        subjectId: input.subjectId,
        position: input.position,
        giverId: input.giverId,
        receiverId: input.receiverId,
        items: resolvedItems,
        legValue,
        basis,
        status: 'defined',
        origin: 'local',
        listingChanged,
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const saved = repo.put(legId, record, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      ctx.emit(legDefinedEvent, {
        aggregate: { type: 'trade_leg', id: legId },
        revision: saved.value.revision,
        payload: {
          legId,
          subjectType: input.subjectType,
          subjectId: input.subjectId,
          position: input.position,
          giverId: input.giverId,
          receiverId: input.receiverId,
          itemCount: resolvedItems.length,
          legValue,
          origin: 'local',
        },
      });

      return ok({ legId, legValue, basis, listingChanged });
    },
  });

  const voidLeg = defineCommand({
    name: 'mutiny.leg.void',
    module: TRADE_LEG_MODULE,
    capability: 'mutiny.leg.void',
    idempotent: true,
    input: z.strictObject({
      legId: mutinyIdSchema,
      expectedRevision: z.int().min(1),
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const repo = ctx.tx.repo(tradeLegRepo);
      const found = repo.get(input.legId);
      if (!found) return err(appError('NOT_FOUND'));
      if (found.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: found.revision } }));
      }
      // V08: only unreferenced defined legs can be voided.
      if (found.data.status !== 'defined') {
        return err(appError('CONFLICT_STATE', { params: { status: found.data.status } }));
      }
      const updated: TradeLeg = {
        ...found.data,
        status: 'voided',
        revision: found.revision + 1,
        updatedAt: formatIsoMs(ctx.clock.now()),
      };
      const saved = repo.put(found.id, updated, { expectedRevision: found.revision });
      if (!saved.ok) return saved;
      return ok({ legId: found.id, revision: saved.value.revision, status: 'voided' as const });
    },
  });

  const materialize = defineCommand({
    name: 'mutiny.leg.materialize',
    module: TRADE_LEG_MODULE,
    capability: 'mutiny.leg.materialize',
    idempotent: true,
    input: z.strictObject({
      subjectType: subjectTypeCoreSchema,
      subjectId: mutinyIdSchema,
      revisionId: mutinyIdSchema.optional(),
      legs: z
        .array(
          z.strictObject({
            legId: mutinyIdSchema,
            position: z.int().min(0).max(7),
            giverId: mutinyDidSchema,
            receiverId: mutinyDidSchema,
            items: z
              .array(
                z.strictObject({
                  listingId: mutinyIdSchema,
                  listingCid: mutinyCidSchema,
                  variantId: mutinyIdSchema.optional(),
                  quantity: z.int().min(1).max(99),
                  declaredValue: positiveMoneySchema,
                }),
              )
              .min(1)
              .max(MAX_DIRECT_ITEMS_PER_LEG),
          }),
        )
        .min(1)
        .max(MAX_LEGS_PER_SUBJECT),
      provenance: z.strictObject({
        author: mutinyDidSchema,
        receivedAt: mutinyTimestampSchema,
      }),
    }),
    handler(ctx, input) {
      const nowIso = formatIsoMs(ctx.clock.now());
      const repo = ctx.tx.repo(tradeLegRepo);
      const seenItemKeys = new Set<string>();
      const legIds: string[] = [];

      if (input.legs.length > MAX_LEGS_PER_SUBJECT) {
        return err(tradeLegErrors.make('MUTINY_LEG_LIMIT'));
      }

      for (const leg of input.legs) {
        if (input.subjectType === 'cycle' && (leg.items.length !== 1 || leg.items[0]!.quantity !== 1)) {
          return err(tradeLegErrors.make('MUTINY_LEG_ITEMS_INVALID'));
        }
        if (leg.giverId === leg.receiverId) {
          return err(tradeLegErrors.make('MUTINY_LEG_PARTY_INVALID'));
        }
        const resolvedItems: TradeLegItem[] = [];
        for (const item of leg.items) {
          const key = itemIdentityKey(leg.giverId, item.listingId, item.variantId);
          if (seenItemKeys.has(key)) {
            return err(tradeLegErrors.make('MUTINY_ITEM_DUPLICATE'));
          }
          seenItemKeys.add(key);

          let listingRevisionHash = item.listingCid;
          if (options.checkPeerListing) {
            const peer = options.checkPeerListing(ctx, {
              listingId: item.listingId,
              listingCid: item.listingCid,
              variantId: item.variantId,
            });
            if (!peer || !peer.exists || peer.tombstoned || peer.ownerId !== leg.giverId || !peer.barterAcceptable) {
              return err(tradeLegErrors.make('MUTINY_ITEM_NOT_OWNED'));
            }
            listingRevisionHash = peer.listingRevisionHash;
          }
          resolvedItems.push({
            listingId: item.listingId,
            listingCid: item.listingCid,
            listingRevisionHash,
            ...(item.variantId !== undefined ? { variantId: item.variantId } : {}),
            quantity: item.quantity,
            declaredValue: item.declaredValue,
          });
        }

        const legValue = sumLegMoney(resolvedItems);
        if (!legValue) return err(appError('VALIDATION_FAILED'));

        const existing = repo.get(leg.legId);
        if (existing) {
          const existingSig = computeContentCid({
            giverId: existing.data.giverId,
            receiverId: existing.data.receiverId,
            items: existing.data.items.map(({ inventoryItemId: _omitted, ...rest }) => rest),
          });
          const incomingSig = computeContentCid({
            giverId: leg.giverId,
            receiverId: leg.receiverId,
            items: resolvedItems,
          });
          if (existingSig !== incomingSig) {
            return err(appError('CONFLICT_STATE'));
          }
          legIds.push(existing.id);
          continue;
        }

        const record: TradeLeg = {
          id: leg.legId,
          tenantId: ctx.tenantId,
          subjectType: input.subjectType,
          subjectId: input.subjectId,
          position: leg.position,
          giverId: leg.giverId,
          receiverId: leg.receiverId,
          items: resolvedItems,
          legValue,
          basis: 'signed_listing',
          status: 'referenced',
          origin: 'peer',
          provenance: {
            ...(input.revisionId !== undefined ? { revisionId: input.revisionId } : {}),
            author: input.provenance.author,
            receivedAt: input.provenance.receivedAt,
          },
          revision: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        const saved = repo.put(leg.legId, record, { expectedRevision: 0 });
        if (!saved.ok) return saved;
        legIds.push(leg.legId);

        ctx.emit(legDefinedEvent, {
          aggregate: { type: 'trade_leg', id: leg.legId },
          revision: saved.value.revision,
          payload: {
            legId: leg.legId,
            subjectType: input.subjectType,
            subjectId: input.subjectId,
            position: leg.position,
            giverId: leg.giverId,
            receiverId: leg.receiverId,
            itemCount: resolvedItems.length,
            legValue,
            origin: 'peer',
          },
        });
      }

      return ok({ legIds, count: legIds.length });
    },
  });

  const get = defineQuery({
    name: 'mutiny.leg.get',
    module: TRADE_LEG_MODULE,
    capability: 'mutiny.leg.read',
    input: z.strictObject({ legId: mutinyIdSchema }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const found = ctx.tx.repo(tradeLegRepo).get(input.legId);
      if (!found) return err(appError('NOT_FOUND'));
      return ok({ leg: found.data, listingChanged: found.data.listingChanged ?? false });
    },
  });

  const listForSubject = defineQuery({
    name: 'mutiny.leg.list_for_subject',
    module: TRADE_LEG_MODULE,
    capability: 'mutiny.leg.read',
    input: z.strictObject({
      subjectType: subjectTypeCoreSchema,
      subjectId: mutinyIdSchema,
      status: tradeLegStatusSchema.optional(),
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const res = ctx.tx.repo(tradeLegRepo).query({ where: { subject: input.subjectId }, limit: 32 });
      if (!res.ok) return res;
      const items = res.value.items
        .map((r) => r.data)
        .filter((l) => l.subjectType === input.subjectType && (input.status === undefined || l.status === input.status))
        .sort((a, b) => a.position - b.position);
      if (items.length === 0) return err(appError('NOT_FOUND'));
      return ok({ items });
    },
  });

  return {
    define,
    voidLeg,
    materialize,
    get,
    listForSubject,
    all: [define, voidLeg, materialize, get, listForSubject] as const,
  };
}
