// F01.S03.M01 Inventory availability: local stock tracking, multi-line atomic leases, signed reservations and peer evidence.
import {
  appError, canonicalUtf8Length, decodableDid, defineCommand, defineErrors, defineEvent, defineQuery, defineRepo,
  defineSubscriber, err, ok, timestamp, uuidv7, z,
  type AppError, type CommandContext, type QueryContext, type ReadScope, type Result, type StoredRecord, type WriteScope,
} from '@classrup/kernel';
import { signerIsAuthor, storedStatementEnvelopeSchema, type StatementPublisherPort, type StoredStatementEnvelope } from '@classrup/commerce';
import { type VerifiedStatement } from '@classrup/discovery';
import { classification } from '@classrup/privacy';
import { encodeBase64url, sha256 } from '@classrup/security';
import { inventoryHoldRepo, listingDeletedEvent, listingRepo } from '../../listings/index.ts';

const ENCODER = new TextEncoder();
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const DEFAULT_TTL_MS = 15 * MINUTE_MS;
const MAX_TTL_MS = 14 * DAY_MS;
const MAX_LIFETIME_MS = 30 * DAY_MS;
const MAX_ACTIVE_HOLDS = 500;
const MAX_RENEWALS = 20;
const MAX_QUANTITY = 100_000;
const MAX_CIPHERTEXT_BYTES = 12_288;

export const INVENTORY_ITEM_SCHEMA = 'classrup.bazaar.inventory_item/v1';
export const INVENTORY_HOLD_SCHEMA = 'classrup.bazaar.inventory_hold/v1';
export const PEER_RESERVATION_SCHEMA = 'classrup.bazaar.peer_reservation/v1';
export const INVENTORY_RESERVATION_STATEMENT = 'classrup.bazaar.reservation/v1';
export const INVENTORY_RELEASE_STATEMENT = 'classrup.bazaar.reservation_release/v1';

export const inventoryErrors = defineErrors({
  BAZAAR_INVENTORY_NOT_HOLDABLE: { status: 409, retryable: false },
  BAZAAR_INVENTORY_INSUFFICIENT: { status: 409, retryable: false },
  BAZAAR_INVENTORY_HOLD_LIMIT: { status: 409, retryable: false },
  BAZAAR_INVENTORY_HOLD_LIFETIME: { status: 409, retryable: false },
  BAZAAR_INVENTORY_BELOW_RESERVED: { status: 409, retryable: false },
  BAZAAR_INVENTORY_FROZEN: { status: 409, retryable: false },
});

const cidSchema = z.string().min(1).max(200);
const streamIdSchema = z.string().regex(/^thr:[A-Za-z0-9_-]{22}$/);
const didOrPseudoSchema = z.union([decodableDid(), z.string().min(1).max(200).regex(/^(?!did:)/)]);
export const holderTypeSchema = z.enum(['offer', 'negotiation', 'deal', 'cycle', 'giveaway']);
export type HolderType = z.output<typeof holderTypeSchema>;
export const holderRefSchema = z.strictObject({ type: holderTypeSchema, id: uuidv7() });
export type HolderRef = z.output<typeof holderRefSchema>;
export const holdStatusSchema = z.enum(['active', 'frozen', 'converted', 'released', 'expired']);
export const releaseReasonSchema = z.enum(['released', 'owner_override', 'listing_gone', 'deal_cancelled', 'frozen', 'expired']);
export const audienceRecipientSchema = z.strictObject({ did: didOrPseudoSchema, mailboxId: z.string().min(1).max(200) });

export const inventoryItemSchema = z.strictObject({
  listingId: uuidv7(),
  variantId: uuidv7().optional(),
  ownerId: didOrPseudoSchema,
  onHand: z.int().min(0).max(MAX_QUANTITY),
  nextAllocationSeq: z.int().min(1),
  supersededAt: timestamp().optional(),
  retiredAt: timestamp().optional(),
  depletedSince: timestamp().optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type InventoryItem = z.output<typeof inventoryItemSchema>;

export const inventoryLeaseSchema = z.strictObject({
  itemId: uuidv7(),
  listingId: uuidv7(),
  variantId: uuidv7().optional(),
  ownerId: didOrPseudoSchema,
  quantity: z.int().min(1).max(MAX_QUANTITY),
  holderType: holderTypeSchema,
  holderId: uuidv7(),
  linkedDealId: z.string().min(1).max(128).optional(),
  status: holdStatusSchema,
  expiresAt: timestamp(),
  maxExpiresAt: timestamp(),
  allocationSeq: z.int().min(1),
  renewals: z.int().min(0).max(MAX_RENEWALS),
  reservationCids: z.array(cidSchema).max(20).optional(),
  reservationAudience: z.array(audienceRecipientSchema).max(10).optional(),
  reservationStream: streamIdSchema.optional(),
  releaseCid: cidSchema.optional(),
  releaseReason: releaseReasonSchema.optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type InventoryLease = z.output<typeof inventoryLeaseSchema>;

export const peerReservationStatusSchema = z.enum(['valid', 'frozen', 'released', 'expired', 'superseded']);
export const peerReservationSchema = z.strictObject({
  ownerId: didOrPseudoSchema,
  reservationCid: cidSchema,
  issuerDid: didOrPseudoSchema,
  listingId: uuidv7(),
  variantId: uuidv7().optional(),
  holder: holderRefSchema,
  quantity: z.int().min(1).max(MAX_QUANTITY),
  expiresAt: timestamp(),
  status: peerReservationStatusSchema,
  releaseCid: cidSchema.optional(),
  provenance: z.strictObject({
    receivedVia: z.enum(['relay', 'direct', 'import']),
    relayId: z.string().min(1).max(253).optional(),
    receivedAt: timestamp(),
    verifiedAt: timestamp(),
  }),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type PeerReservation = z.output<typeof peerReservationSchema>;

export const inventoryItemRepo = defineRepo({
  type: 'bazaar.inventory_item',
  schema: inventoryItemSchema,
  indexes: {
    listing: (d) => d.listingId,
    variant: (d) => d.variantId ?? null,
    owner: (d) => d.ownerId,
  },
});

export const inventoryLeaseRepo = defineRepo({
  type: 'bazaar.inventory_lease',
  schema: inventoryLeaseSchema,
  indexes: {
    item: (d) => d.itemId,
    listing: (d) => d.listingId,
    holder: (d) => `${d.holderType}:${d.holderId}`,
    status: (d) => d.status,
  },
});

export const peerReservationRepo = defineRepo({
  type: 'bazaar.peer_reservation',
  schema: peerReservationSchema,
  indexes: {
    issuer: (d) => d.issuerDid,
    listing: (d) => d.listingId,
    cid: (d) => d.reservationCid,
    status: (d) => d.status,
  },
});

export const inventoryQuarantineRepo = defineRepo({
  type: 'bazaar.inventory_quarantine',
  schema: z.strictObject({
    cid: cidSchema.optional(),
    reason: z.enum(['signature_invalid', 'signer_not_listing_author', 'unknown_reservation', 'duplicate']),
    at: timestamp(),
  }),
  indexes: { at: (d) => d.at },
});

export const inventoryHeldEvent = defineEvent('bazaar.inventory.held', 1, 'P2', z.strictObject({
  holdId: uuidv7(), listingId: uuidv7(), variantId: uuidv7().optional(), quantity: z.int().min(1),
  holderType: holderTypeSchema, holderId: uuidv7(), linkedDealId: z.string().max(128).optional(), expiresAt: timestamp(),
}));

export const inventoryReleasedEvent = defineEvent('bazaar.inventory.released', 1, 'P2', z.strictObject({
  holdId: uuidv7(), listingId: uuidv7(), variantId: uuidv7().optional(), quantity: z.int().min(1),
  holderType: holderTypeSchema, holderId: uuidv7(), linkedDealId: z.string().max(128).optional(),
  reason: z.enum(['released', 'expired', 'owner_override', 'listing_gone', 'deal_cancelled']),
  releaseCid: cidSchema.optional(),
}));

export const inventoryDepletedEvent = defineEvent('bazaar.inventory.depleted', 1, 'P2', z.strictObject({
  listingId: uuidv7(), variantId: uuidv7().optional(), reason: z.enum(['held', 'sold']),
}));

export const inventoryRestockedEvent = defineEvent('bazaar.inventory.restocked', 1, 'P2', z.strictObject({
  listingId: uuidv7(), variantId: uuidv7().optional(), available: z.int().min(0),
}));

export const inventoryConvertedEvent = defineEvent('bazaar.inventory.converted', 1, 'P2', z.strictObject({
  holdId: uuidv7(), listingId: uuidv7(), variantId: uuidv7().optional(), quantity: z.int().min(1),
  holderType: holderTypeSchema, holderId: uuidv7(), linkedDealId: z.string().max(128).optional(), onHand: z.int().min(0),
}));

export const inventoryConflictDetectedEvent = defineEvent('bazaar.inventory.conflict_detected', 1, 'P2', z.strictObject({
  listingId: uuidv7(), variantId: uuidv7().optional(),
  holdIds: z.array(uuidv7()).max(50),
  holders: z.array(holderRefSchema).max(50),
  linkedDealIds: z.array(z.string().max(128)).max(50),
  reason: z.literal('forked_reservation'),
}));

const reservationPayloadSchema = z.strictObject({
  holder: holderRefSchema,
  items: z.array(z.strictObject({
    listingId: uuidv7(),
    listingCid: cidSchema.optional(),
    variantId: uuidv7().optional(),
    quantity: z.int().min(1).max(MAX_QUANTITY),
    allocationSeq: z.int().min(1),
  })).min(1).max(20),
  expiresAt: timestamp(),
  ext: z.strictObject({
    subjectType: z.string().max(128).optional(),
    revisionHash: z.string().max(200).optional(),
    supersedesCid: cidSchema.optional(),
  }).optional(),
});

const releasePayloadSchema = z.strictObject({
  releasesCid: cidSchema,
  holder: holderRefSchema,
  reason: z.enum(['released', 'owner_override', 'listing_gone', 'deal_cancelled', 'frozen', 'conflict_resolved']),
});

const listingCreatedView = defineEvent('bazaar.listing.created', 1, 'P3', z.object({ listingId: z.string().max(512), ownerId: z.string().max(512), kind: z.string().max(64) }));
const listingArchivedView = defineEvent('bazaar.listing.archived', 1, 'P1', z.object({ listingId: z.string().max(512) }));
const variantChangedView = defineEvent('bazaar.variant.changed', 1, 'P1', z.object({ listingId: z.string().max(512), variantId: z.string().max(512), change: z.string().max(64) }));
const dealCompletedView = defineEvent('commerce.deal.completed', 1, 'P2', z.object({ dealId: z.string().max(128) }));
const dealCancelledView = defineEvent('commerce.deal.cancelled', 1, 'P2', z.object({ dealId: z.string().max(128) }));
const conflictDetectedView = defineEvent('federation.conflict.detected', 1, 'P2', z.object({
  statementClass: z.string().max(64).optional(),
  candidateCids: z.array(z.string().max(200)).max(100).optional(),
  freezeScope: z.union([z.string().max(1024), z.array(z.string().max(1024)).max(10_000)]).optional(),
}));
const conflictResolvedView = defineEvent('federation.conflict.resolved', 1, 'P2', z.object({
  decision: z.string().max(64),
  candidateCids: z.array(z.string().max(200)).max(100).optional(),
  freezeScope: z.union([z.string().max(1024), z.array(z.string().max(1024)).max(10_000)]).optional(),
}));

export interface InventoryAvailabilityOptions {
  readonly localPrincipal?: () => string;
  readonly publisher?: StatementPublisherPort;
  readonly verifyStatement?: (envelope: unknown) => Promise<VerifiedStatement>;
  readonly conflicts?: { isFrozen(tx: ReadScope, subjectRef: string): Result<{ readonly frozen: boolean }, AppError> };
  readonly listingAuthor?: (tx: ReadScope, listingId: string) => string | undefined;
  readonly blocks?: { isBlockedEither(a: string, b: string): boolean };
}

function queryAll<T, K extends string>(
  tx: ReadScope,
  repo: { readonly type: string; readonly schema: z.ZodType<T>; readonly slots: Record<K, 1 | 2 | 3 | 4>; readonly indexes: Record<K, (d: T) => string | null | undefined> },
  where?: Partial<Record<K, string>>,
): StoredRecord<T>[] {
  const out: StoredRecord<T>[] = [];
  let cursor: string | undefined;
  do {
    const page = tx.repo(repo).query({ ...(where ? { where } : {}), limit: 500, ...(cursor ? { cursor } : {}) });
    if (!page.ok) throw new Error(`invalid query on ${repo.type}`);
    out.push(...page.value.items);
    cursor = page.value.nextCursor;
  } while (cursor);
  return out;
}

function reservationSubjectRef(listingId: string, variantId?: string): string {
  return `reservation:${listingId}:${variantId ?? '_'}`;
}

function derivedStreamForHolder(holder: HolderRef): string {
  const digest = sha256(ENCODER.encode(`${holder.type}:${holder.id}`)).slice(0, 16);
  return `thr:${encodeBase64url(digest)}`;
}

export function findActiveInventoryItem(tx: ReadScope, listingId: string, variantId?: string): StoredRecord<InventoryItem> | undefined {
  const rows = queryAll(tx, inventoryItemRepo, { listing: listingId });
  return rows.find(r => !r.data.supersededAt && (variantId ? r.data.variantId === variantId : r.data.variantId === undefined));
}

export function listActiveHoldsForItem(tx: ReadScope, itemId: string, nowMs: number): StoredRecord<InventoryLease>[] {
  return queryAll(tx, inventoryLeaseRepo, { item: itemId })
    .filter(h => h.data.status === 'active' && Date.parse(h.data.expiresAt) > nowMs);
}

export function listActiveOrFrozenHoldsForItem(tx: ReadScope, itemId: string, nowMs: number): StoredRecord<InventoryLease>[] {
  return queryAll(tx, inventoryLeaseRepo, { item: itemId })
    .filter(h => (h.data.status === 'active' || h.data.status === 'frozen') && Date.parse(h.data.expiresAt) > nowMs);
}

export function getItemAvailability(tx: ReadScope, listingId: string, variantId: string | undefined, nowMs: number): {
  readonly item: StoredRecord<InventoryItem> | undefined;
  readonly onHand: number;
  readonly reserved: number;
  readonly available: number;
} {
  const item = findActiveInventoryItem(tx, listingId, variantId);
  if (!item) return { item: undefined, onHand: 0, reserved: 0, available: 0 };
  const reserved = listActiveHoldsForItem(tx, item.id, nowMs).reduce((sum, h) => sum + h.data.quantity, 0);
  const available = Math.max(0, item.data.onHand - reserved);
  return { item, onHand: item.data.onHand, reserved, available };
}

export function hasActiveHoldsOnListing(tx: ReadScope, listingId: string, nowMs: number): number {
  const leaseCount = queryAll(tx, inventoryLeaseRepo, { listing: listingId })
    .filter(h => (h.data.status === 'active' || h.data.status === 'frozen') && Date.parse(h.data.expiresAt) > nowMs).length;
  const legacyPage = tx.repo(inventoryHoldRepo).query({ where: { listing: listingId, state: 'active' }, limit: 500 });
  const legacyCount = legacyPage.ok
    ? legacyPage.value.items.filter(h => h.data.state === 'active' && Date.parse(h.data.expiresAt) > nowMs).length
    : 0;
  return leaseCount + legacyCount;
}

/** Synchronous upsert used by F01.S03.M01 set_quantity and F01.S03.M02 variant commands in the same transaction. */
export function setQuantityInTx(
  ctx: CommandContext,
  input: { readonly listingId: string; readonly variantId?: string; readonly onHand: number; readonly expectedRevision?: number },
): Result<{
  readonly itemId: string;
  readonly created: boolean;
  readonly supersededItemId?: string;
  readonly onHand: number;
  readonly available: number;
  readonly revision: number;
}, AppError> {
  if (!Number.isInteger(input.onHand) || input.onHand < 0 || input.onHand > MAX_QUANTITY) {
    return err(appError('VALIDATION_FAILED'));
  }
  const listing = ctx.tx.repo(listingRepo).get(input.listingId);
  if (!listing) return err(appError('NOT_FOUND'));
  if (ctx.actor.kind === 'user' && listing.data.ownerId !== ctx.actor.id) return err(appError('NOT_FOUND'));
  if (ctx.actor.kind !== 'user' && ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));

  const now = ctx.clock.now();
  const nowIso = ctx.clock.iso();
  const existing = findActiveInventoryItem(ctx.tx, input.listingId, input.variantId);
  if (existing) {
    if (input.expectedRevision !== undefined && existing.revision !== input.expectedRevision) {
      return err(appError('CONFLICT_REVISION', { params: { currentRevision: existing.revision } }));
    }
    const reserved = listActiveHoldsForItem(ctx.tx, existing.id, now).reduce((sum, h) => sum + h.data.quantity, 0);
    if (input.onHand < reserved) return err(inventoryErrors.make('BAZAAR_INVENTORY_BELOW_RESERVED'));
    const prevAvailable = Math.max(0, existing.data.onHand - reserved);
    const available = input.onHand - reserved;
    const nextData: InventoryItem = {
      ...existing.data,
      onHand: input.onHand,
      ...(available === 0 ? { depletedSince: existing.data.depletedSince ?? nowIso } : {}),
      updatedAt: nowIso,
    };
    if (available > 0) delete nextData.depletedSince;
    const saved = ctx.tx.repo(inventoryItemRepo).put(existing.id, nextData, { expectedRevision: existing.revision });
    if (!saved.ok) return saved;
    if (prevAvailable > 0 && available === 0) {
      ctx.emit(inventoryDepletedEvent, {
        aggregate: { type: 'inventory_item', id: saved.value.id },
        revision: saved.value.revision,
        payload: { listingId: uuidv7().parse(input.listingId), ...(input.variantId ? { variantId: uuidv7().parse(input.variantId) } : {}), reason: 'sold' },
      });
    } else if (prevAvailable === 0 && available > 0) {
      ctx.emit(inventoryRestockedEvent, {
        aggregate: { type: 'inventory_item', id: saved.value.id },
        revision: saved.value.revision,
        payload: { listingId: uuidv7().parse(input.listingId), ...(input.variantId ? { variantId: uuidv7().parse(input.variantId) } : {}), available },
      });
    }
    return ok({ itemId: saved.value.id, created: false, onHand: input.onHand, available, revision: saved.value.revision });
  }

  let supersededItemId: string | undefined;
  if (input.variantId) {
    const listingLevel = findActiveInventoryItem(ctx.tx, input.listingId, undefined);
    if (listingLevel) {
      const liveHolds = listActiveOrFrozenHoldsForItem(ctx.tx, listingLevel.id, now);
      if (liveHolds.length > 0) return err(appError('CONFLICT_STATE'));
      const retired = ctx.tx.repo(inventoryItemRepo).put(
        listingLevel.id,
        { ...listingLevel.data, supersededAt: nowIso, updatedAt: nowIso },
        { expectedRevision: listingLevel.revision },
      );
      if (!retired.ok) return retired;
      supersededItemId = listingLevel.id;
    }
  }

  const itemId = ctx.ids.next();
  const created = ctx.tx.repo(inventoryItemRepo).put(itemId, {
    listingId: uuidv7().parse(input.listingId),
    ...(input.variantId ? { variantId: uuidv7().parse(input.variantId) } : {}),
    ownerId: listing.data.ownerId,
    onHand: input.onHand,
    nextAllocationSeq: 1,
    ...(input.onHand === 0 ? { depletedSince: nowIso } : {}),
    createdAt: nowIso,
    updatedAt: nowIso,
  }, { expectedRevision: 0 });
  if (!created.ok) return created;
  return ok({
    itemId: created.value.id,
    created: true,
    ...(supersededItemId ? { supersededItemId } : {}),
    onHand: input.onHand,
    available: input.onHand,
    revision: created.value.revision,
  });
}

function checkNotFrozen(options: InventoryAvailabilityOptions, tx: ReadScope, subjectRef: string): Result<void, AppError> {
  if (!options.conflicts) return ok(undefined);
  let res: Result<{ readonly frozen: boolean }, AppError>;
  try { res = options.conflicts.isFrozen(tx, subjectRef); } catch { return err(appError('DEPENDENCY_UNAVAILABLE')); }
  if (!res.ok) return err(appError('DEPENDENCY_UNAVAILABLE'));
  if (res.value.frozen) return err(inventoryErrors.make('BAZAAR_INVENTORY_FROZEN'));
  return ok(undefined);
}

function publishReleaseForHold(
  options: InventoryAvailabilityOptions,
  tx: WriteScope,
  hold: InventoryLease,
  reason: 'released' | 'owner_override' | 'listing_gone' | 'deal_cancelled' | 'frozen' | 'conflict_resolved',
): Result<string[], AppError> {
  if (hold.holderType === 'cycle' || !hold.reservationCids?.length || !hold.reservationAudience?.length || !options.publisher) {
    return ok([]);
  }
  const stream = hold.reservationStream ?? derivedStreamForHolder({ type: hold.holderType, id: hold.holderId });
  const cids: string[] = [];
  for (const releasesCid of hold.reservationCids) {
    const body = { releasesCid, holder: { type: hold.holderType, id: hold.holderId }, reason };
    if (canonicalUtf8Length(body) > MAX_CIPHERTEXT_BYTES) return err(appError('PAYLOAD_TOO_LARGE'));
    const sent = options.publisher.publish(tx, {
      type: INVENTORY_RELEASE_STATEMENT,
      body,
      audience: 'participants',
      recipients: hold.reservationAudience.map(r => ({ did: r.did, mailboxId: r.mailboxId })),
      stream,
      maxCiphertextBytes: MAX_CIPHERTEXT_BYTES,
    });
    if (!sent.ok) return sent;
    cids.push(sent.value.cid);
  }
  return ok(cids);
}

const lineByListingSchema = z.strictObject({ listingId: uuidv7(), variantId: uuidv7().optional(), quantity: z.int().min(1).max(MAX_QUANTITY) });
const lineByItemSchema = z.strictObject({ inventoryItemId: uuidv7(), quantity: z.int().min(1).max(MAX_QUANTITY) });
const holdLineSchema = z.union([lineByListingSchema, lineByItemSchema]);

export function inventoryAvailabilityDefinitions(options: InventoryAvailabilityOptions = {}) {
  const resolveActorDid = (ctx: CommandContext | QueryContext): string | undefined =>
    options.localPrincipal?.() ?? (ctx.actor.kind === 'user' ? ctx.actor.id : undefined);

  function resolveLineItem(ctx: CommandContext | QueryContext, line: z.output<typeof holdLineSchema>): StoredRecord<InventoryItem> | undefined {
    const item = 'inventoryItemId' in line
      ? ctx.tx.repo(inventoryItemRepo).get(line.inventoryItemId)
      : findActiveInventoryItem(ctx.tx, line.listingId, line.variantId);
    if (!item || item.data.supersededAt) return undefined;
    if (ctx.actor.kind === 'user' && item.data.ownerId !== ctx.actor.id) return undefined;
    return item;
  }

  function releaseHoldRecord(
    ctx: CommandContext,
    row: StoredRecord<InventoryLease>,
    reason: 'released' | 'owner_override' | 'listing_gone' | 'deal_cancelled' | 'expired',
  ): Result<string[], AppError> {
    if (row.data.status !== 'active' && row.data.status !== 'frozen') return ok([]);
    const releaseCids = reason === 'expired'
      ? ok([] as string[])
      : publishReleaseForHold(options, ctx.tx, row.data, reason);
    if (!releaseCids.ok) return releaseCids;
    const saved = ctx.tx.repo(inventoryLeaseRepo).put(
      row.id,
      {
        ...row.data,
        status: reason === 'expired' ? 'expired' : 'released',
        releaseReason: reason,
        ...(releaseCids.value[0] ? { releaseCid: releaseCids.value[0] } : {}),
        updatedAt: ctx.clock.iso(),
      },
      { expectedRevision: row.revision },
    );
    if (!saved.ok) return saved;
    ctx.emit(inventoryReleasedEvent, {
      aggregate: { type: 'inventory_hold', id: row.id },
      revision: saved.value.revision,
      payload: {
        holdId: uuidv7().parse(row.id),
        listingId: row.data.listingId,
        ...(row.data.variantId ? { variantId: row.data.variantId } : {}),
        quantity: row.data.quantity,
        holderType: row.data.holderType,
        holderId: row.data.holderId,
        ...(row.data.linkedDealId ? { linkedDealId: row.data.linkedDealId } : {}),
        reason,
        ...(releaseCids.value[0] ? { releaseCid: releaseCids.value[0] } : {}),
      },
    });
    const item = ctx.tx.repo(inventoryItemRepo).get(row.data.itemId);
    if (item && !item.data.supersededAt) {
      const avail = getItemAvailability(ctx.tx, item.data.listingId, item.data.variantId, ctx.clock.now()).available;
      if (avail > 0 && item.data.depletedSince) {
        const { depletedSince: _d, ...rest } = item.data;
        const updated = ctx.tx.repo(inventoryItemRepo).put(item.id, { ...rest, updatedAt: ctx.clock.iso() }, { expectedRevision: item.revision });
        if (!updated.ok) return updated;
        ctx.emit(inventoryRestockedEvent, {
          aggregate: { type: 'inventory_item', id: item.id },
          revision: updated.value.revision,
          payload: { listingId: item.data.listingId, ...(item.data.variantId ? { variantId: item.data.variantId } : {}), available: avail },
        });
      }
    }
    return ok(releaseCids.value);
  }

  const hold = defineCommand({
    name: 'bazaar.inventory.hold',
    module: 'F01.S03.M01',
    capability: 'bazaar.inventory.hold',
    idempotent: true,
    input: z.strictObject({
      holder: holderRefSchema,
      ttlMs: z.int().min(MINUTE_MS).max(MAX_TTL_MS).default(DEFAULT_TTL_MS),
      maxExpiresAt: timestamp().optional(),
      linkedDealId: z.string().min(1).max(128).optional(),
      lines: z.array(holdLineSchema).min(1).max(20),
    }),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user' && ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));
      const now = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const expiresAtMs = now + input.ttlMs;
      const maxExpiresAtMs = input.maxExpiresAt ? Date.parse(input.maxExpiresAt) : now + MAX_LIFETIME_MS;
      if (Number.isNaN(maxExpiresAtMs) || maxExpiresAtMs < expiresAtMs || maxExpiresAtMs > now + MAX_LIFETIME_MS) {
        return err(appError('VALIDATION_FAILED'));
      }

      const activeTotal = queryAll(ctx.tx, inventoryLeaseRepo, { status: 'active' })
        .filter(h => Date.parse(h.data.expiresAt) > now).length;
      if (activeTotal + input.lines.length > MAX_ACTIVE_HOLDS) {
        return err(inventoryErrors.make('BAZAAR_INVENTORY_HOLD_LIMIT'));
      }

      const seenItems = new Set<string>();
      const resolved: Array<{ item: StoredRecord<InventoryItem>; quantity: number; existingHold?: StoredRecord<InventoryLease> }> = [];
      for (const line of input.lines) {
        const item = resolveLineItem(ctx, line);
        if (!item || item.data.retiredAt) return err(inventoryErrors.make('BAZAAR_INVENTORY_NOT_HOLDABLE'));
        if (seenItems.has(item.id)) return err(appError('VALIDATION_FAILED'));
        seenItems.add(item.id);
        const listing = ctx.tx.repo(listingRepo).get(item.data.listingId);
        const holdableListing = listing && (
          listing.data.status === 'published'
          || (listing.data.status === 'unpublished' && (input.holder.type === 'deal' || input.holder.type === 'cycle' || input.linkedDealId !== undefined))
        );
        if (!holdableListing) return err(inventoryErrors.make('BAZAAR_INVENTORY_NOT_HOLDABLE'));
        const freezeCheck = checkNotFrozen(options, ctx.tx, reservationSubjectRef(item.data.listingId, item.data.variantId));
        if (!freezeCheck.ok) return freezeCheck;

        const existingHold = listActiveOrFrozenHoldsForItem(ctx.tx, item.id, now)
          .find(h => h.data.holderType === input.holder.type && h.data.holderId === input.holder.id);
        if (existingHold) {
          if (existingHold.data.status === 'frozen') return err(inventoryErrors.make('BAZAAR_INVENTORY_FROZEN'));
          resolved.push({ item, quantity: line.quantity, existingHold });
          continue;
        }
        const reserved = listActiveHoldsForItem(ctx.tx, item.id, now).reduce((sum, h) => sum + h.data.quantity, 0);
        if (item.data.onHand - reserved < line.quantity) {
          return err(inventoryErrors.make('BAZAAR_INVENTORY_INSUFFICIENT'));
        }
        resolved.push({ item, quantity: line.quantity });
      }

      const holdsOut: Array<{
        readonly holdId: string;
        readonly inventoryItemId: string;
        readonly listingId: string;
        readonly variantId?: string;
        readonly quantity: number;
        readonly expiresAt: string;
        readonly maxExpiresAt: string;
      }> = [];

      const expiresAtIso = new Date(expiresAtMs).toISOString();
      const maxExpiresAtIso = new Date(maxExpiresAtMs).toISOString();

      for (const entry of resolved) {
        if (entry.existingHold) {
          holdsOut.push({
            holdId: entry.existingHold.id,
            inventoryItemId: entry.item.id,
            listingId: entry.item.data.listingId,
            ...(entry.item.data.variantId ? { variantId: entry.item.data.variantId } : {}),
            quantity: entry.existingHold.data.quantity,
            expiresAt: entry.existingHold.data.expiresAt,
            maxExpiresAt: entry.existingHold.data.maxExpiresAt,
          });
          continue;
        }
        const allocationSeq = entry.item.data.nextAllocationSeq;
        const holdId = ctx.ids.next();
        const savedHold = ctx.tx.repo(inventoryLeaseRepo).put(holdId, {
          itemId: uuidv7().parse(entry.item.id),
          listingId: entry.item.data.listingId,
          ...(entry.item.data.variantId ? { variantId: entry.item.data.variantId } : {}),
          ownerId: entry.item.data.ownerId,
          quantity: entry.quantity,
          holderType: input.holder.type,
          holderId: input.holder.id,
          ...(input.linkedDealId ? { linkedDealId: input.linkedDealId } : {}),
          status: 'active',
          expiresAt: expiresAtIso,
          maxExpiresAt: maxExpiresAtIso,
          allocationSeq,
          renewals: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
        }, { expectedRevision: 0 });
        if (!savedHold.ok) return savedHold;

        const nextReserved = listActiveHoldsForItem(ctx.tx, entry.item.id, now).reduce((sum, h) => sum + h.data.quantity, 0);
        const depleted = entry.item.data.onHand - nextReserved <= 0;
        const savedItem = ctx.tx.repo(inventoryItemRepo).put(entry.item.id, {
          ...entry.item.data,
          nextAllocationSeq: allocationSeq + 1,
          ...(depleted ? { depletedSince: entry.item.data.depletedSince ?? nowIso } : {}),
          updatedAt: nowIso,
        }, { expectedRevision: entry.item.revision });
        if (!savedItem.ok) return savedItem;

        ctx.emit(inventoryHeldEvent, {
          aggregate: { type: 'inventory_hold', id: holdId },
          revision: savedHold.value.revision,
          payload: {
            holdId: uuidv7().parse(holdId),
            listingId: entry.item.data.listingId,
            ...(entry.item.data.variantId ? { variantId: entry.item.data.variantId } : {}),
            quantity: entry.quantity,
            holderType: input.holder.type,
            holderId: input.holder.id,
            ...(input.linkedDealId ? { linkedDealId: input.linkedDealId } : {}),
            expiresAt: expiresAtIso,
          },
        });
        if (depleted) {
          ctx.emit(inventoryDepletedEvent, {
            aggregate: { type: 'inventory_item', id: entry.item.id },
            revision: savedItem.value.revision,
            payload: {
              listingId: entry.item.data.listingId,
              ...(entry.item.data.variantId ? { variantId: entry.item.data.variantId } : {}),
              reason: 'held',
            },
          });
        }

        holdsOut.push({
          holdId,
          inventoryItemId: entry.item.id,
          listingId: entry.item.data.listingId,
          ...(entry.item.data.variantId ? { variantId: entry.item.data.variantId } : {}),
          quantity: entry.quantity,
          expiresAt: expiresAtIso,
          maxExpiresAt: maxExpiresAtIso,
        });
      }
      return ok({ holds: holdsOut });
    },
  });

  const release = defineCommand({
    name: 'bazaar.inventory.release',
    module: 'F01.S03.M01',
    capability: 'bazaar.inventory.release',
    idempotent: true,
    input: z.strictObject({
      holder: holderRefSchema.optional(),
      holdIds: z.array(uuidv7()).min(1).max(50).optional(),
      reason: z.enum(['released', 'owner_override', 'deal_cancelled', 'listing_gone']).default('released'),
    }).refine(d => (d.holder === undefined) !== (d.holdIds === undefined), { path: ['holder'], message: 'Provide holder or holdIds.' }),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user' && ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));
      const actorId = ctx.actor.kind === 'user' ? ctx.actor.id : undefined;
      const targets: StoredRecord<InventoryLease>[] = [];
      if (input.holdIds) {
        for (const id of input.holdIds) {
          const row = ctx.tx.repo(inventoryLeaseRepo).get(id);
          if (!row || (actorId !== undefined && row.data.ownerId !== actorId)) return err(appError('NOT_FOUND'));
          targets.push(row);
        }
      } else if (input.holder) {
        const rows = queryAll(ctx.tx, inventoryLeaseRepo, { holder: `${input.holder.type}:${input.holder.id}` })
          .filter(r => actorId === undefined || r.data.ownerId === actorId);
        if (rows.length === 0) return err(appError('NOT_FOUND'));
        targets.push(...rows);
      }

      const activeTargets = targets.filter(t => t.data.status === 'active' || t.data.status === 'frozen');
      if (activeTargets.length === 0) return err(appError('CONFLICT_STATE'));

      const releaseCids: string[] = [];
      for (const row of activeTargets) {
        const res = releaseHoldRecord(ctx, row, input.reason);
        if (!res.ok) return res;
        releaseCids.push(...res.value);
      }
      return ok({ released: activeTargets.length, releaseCids });
    },
  });

  const renew = defineCommand({
    name: 'bazaar.inventory.renew',
    module: 'F01.S03.M01',
    capability: 'bazaar.inventory.renew',
    idempotent: true,
    input: z.strictObject({
      holder: holderRefSchema,
      ttlMs: z.int().min(MINUTE_MS).max(MAX_TTL_MS),
    }),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user' && ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));
      const actorId = ctx.actor.kind === 'user' ? ctx.actor.id : undefined;
      const rows = queryAll(ctx.tx, inventoryLeaseRepo, { holder: `${input.holder.type}:${input.holder.id}` })
        .filter(r => actorId === undefined || r.data.ownerId === actorId);
      if (rows.length === 0) return err(appError('NOT_FOUND'));

      const now = ctx.clock.now();
      const updated: Array<{ readonly holdId: string; readonly expiresAt: string; readonly renewals: number }> = [];
      for (const row of rows) {
        if (row.data.status === 'frozen') return err(inventoryErrors.make('BAZAAR_INVENTORY_FROZEN'));
        if (row.data.status !== 'active') return err(appError('CONFLICT_STATE'));
        if (Date.parse(row.data.expiresAt) <= now) return err(appError('EXPIRED'));
        const freezeCheck = checkNotFrozen(options, ctx.tx, reservationSubjectRef(row.data.listingId, row.data.variantId));
        if (!freezeCheck.ok) return freezeCheck;
        if (row.data.renewals >= MAX_RENEWALS) return err(inventoryErrors.make('BAZAAR_INVENTORY_HOLD_LIFETIME'));
        const maxMs = Math.min(Date.parse(row.data.maxExpiresAt), Date.parse(row.data.createdAt) + MAX_LIFETIME_MS);
        const nextMs = Math.min(now + input.ttlMs, maxMs);
        if (nextMs <= Date.parse(row.data.expiresAt)) return err(inventoryErrors.make('BAZAAR_INVENTORY_HOLD_LIFETIME'));
        const nextIso = new Date(nextMs).toISOString();
        const saved = ctx.tx.repo(inventoryLeaseRepo).put(
          row.id,
          { ...row.data, expiresAt: nextIso, renewals: row.data.renewals + 1, updatedAt: ctx.clock.iso() },
          { expectedRevision: row.revision },
        );
        if (!saved.ok) return saved;
        updated.push({ holdId: row.id, expiresAt: nextIso, renewals: saved.value.data.renewals });
      }
      return ok({ holds: updated });
    },
  });

  const convert = defineCommand({
    name: 'bazaar.inventory.convert',
    module: 'F01.S03.M01',
    capability: 'bazaar.inventory.convert',
    idempotent: true,
    input: z.strictObject({
      holder: holderRefSchema.optional(),
      linkedDealId: z.string().min(1).max(128).optional(),
    }).refine(d => (d.holder === undefined) !== (d.linkedDealId === undefined), { path: ['holder'], message: 'Provide holder or linkedDealId.' }),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user' && ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));
      const actorId = ctx.actor.kind === 'user' ? ctx.actor.id : undefined;
      const rows = input.holder
        ? queryAll(ctx.tx, inventoryLeaseRepo, { holder: `${input.holder.type}:${input.holder.id}` })
        : queryAll(ctx.tx, inventoryLeaseRepo).filter(r => r.data.linkedDealId === input.linkedDealId);
      const owned = rows.filter(r => actorId === undefined || r.data.ownerId === actorId);
      if (owned.length === 0) return err(appError('NOT_FOUND'));

      const now = ctx.clock.now();
      let lastOnHand = 0;
      for (const row of owned) {
        if (row.data.status === 'frozen') return err(inventoryErrors.make('BAZAAR_INVENTORY_FROZEN'));
        if (row.data.status !== 'active') return err(appError('CONFLICT_STATE'));
        if (Date.parse(row.data.expiresAt) <= now) return err(appError('EXPIRED'));
        const freezeCheck = checkNotFrozen(options, ctx.tx, reservationSubjectRef(row.data.listingId, row.data.variantId));
        if (!freezeCheck.ok) return freezeCheck;

        const item = ctx.tx.repo(inventoryItemRepo).get(row.data.itemId);
        if (!item) return err(appError('NOT_FOUND'));
        const nextOnHand = Math.max(0, item.data.onHand - row.data.quantity);
        const savedHold = ctx.tx.repo(inventoryLeaseRepo).put(
          row.id,
          { ...row.data, status: 'converted', updatedAt: ctx.clock.iso() },
          { expectedRevision: row.revision },
        );
        if (!savedHold.ok) return savedHold;

        const remainingReserved = listActiveHoldsForItem(ctx.tx, item.id, now).reduce((sum, h) => sum + h.data.quantity, 0);
        const available = Math.max(0, nextOnHand - remainingReserved);
        const savedItem = ctx.tx.repo(inventoryItemRepo).put(
          item.id,
          { ...item.data, onHand: nextOnHand, ...(available === 0 ? { depletedSince: item.data.depletedSince ?? ctx.clock.iso() } : {}), updatedAt: ctx.clock.iso() },
          { expectedRevision: item.revision },
        );
        if (!savedItem.ok) return savedItem;
        lastOnHand = nextOnHand;

        ctx.emit(inventoryConvertedEvent, {
          aggregate: { type: 'inventory_hold', id: row.id },
          revision: savedHold.value.revision,
          payload: {
            holdId: uuidv7().parse(row.id),
            listingId: row.data.listingId,
            ...(row.data.variantId ? { variantId: row.data.variantId } : {}),
            quantity: row.data.quantity,
            holderType: row.data.holderType,
            holderId: row.data.holderId,
            ...(row.data.linkedDealId ? { linkedDealId: row.data.linkedDealId } : {}),
            onHand: nextOnHand,
          },
        });
        if (available === 0) {
          ctx.emit(inventoryDepletedEvent, {
            aggregate: { type: 'inventory_item', id: item.id },
            revision: savedItem.value.revision,
            payload: {
              listingId: item.data.listingId,
              ...(item.data.variantId ? { variantId: item.data.variantId } : {}),
              reason: 'sold',
            },
          });
        }
      }
      return ok({ converted: owned.length, onHand: lastOnHand });
    },
  });

  const setQuantity = defineCommand({
    name: 'bazaar.inventory.set_quantity',
    module: 'F01.S03.M01',
    capability: 'bazaar.inventory.adjust',
    idempotent: true,
    input: z.strictObject({
      listingId: uuidv7(),
      variantId: uuidv7().optional(),
      onHand: z.int().min(0).max(MAX_QUANTITY),
      expectedRevision: z.int().min(1).optional(),
    }),
    handler(ctx, input) {
      return setQuantityInTx(ctx, input);
    },
  });

  const issueReservation = defineCommand({
    name: 'bazaar.inventory.issue_reservation',
    module: 'F01.S03.M01',
    capability: 'bazaar.inventory.issue_reservation',
    idempotent: true,
    input: z.strictObject({
      holdId: uuidv7().optional(),
      holdIds: z.array(uuidv7()).min(1).max(20).optional(),
      holder: holderRefSchema.optional(),
      audience: z.array(audienceRecipientSchema).min(1).max(10),
      stream: streamIdSchema.optional(),
      expiresAt: timestamp().optional(),
      ext: z.strictObject({
        subjectType: z.string().max(128).optional(),
        revisionHash: z.string().max(200).optional(),
        supersedesCid: cidSchema.optional(),
      }).optional(),
    }).refine(
      d => [d.holdId !== undefined, d.holdIds !== undefined, d.holder !== undefined].filter(Boolean).length === 1,
      { path: ['holdId'], message: 'Provide exactly one of holdId, holdIds, or holder.' },
    ),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      if (!options.publisher) return err(appError('DEPENDENCY_UNAVAILABLE'));
      const actorId = ctx.actor.id;
      const holds: StoredRecord<InventoryLease>[] = [];
      if (input.holdId) {
        const row = ctx.tx.repo(inventoryLeaseRepo).get(input.holdId);
        if (!row || row.data.ownerId !== actorId) return err(appError('NOT_FOUND'));
        holds.push(row);
      } else if (input.holdIds) {
        for (const id of input.holdIds) {
          const row = ctx.tx.repo(inventoryLeaseRepo).get(id);
          if (!row || row.data.ownerId !== actorId) return err(appError('NOT_FOUND'));
          holds.push(row);
        }
      } else if (input.holder) {
        const rows = queryAll(ctx.tx, inventoryLeaseRepo, { holder: `${input.holder.type}:${input.holder.id}` })
          .filter(r => r.data.ownerId === actorId && r.data.status === 'active');
        if (rows.length === 0) return err(appError('NOT_FOUND'));
        holds.push(...rows);
      }

      const first = holds[0]!;
      const now = ctx.clock.now();
      let minMaxExpiresMs = Infinity;
      for (const h of holds) {
        if (h.data.holderType !== first.data.holderType || h.data.holderId !== first.data.holderId) {
          return err(appError('VALIDATION_FAILED'));
        }
        if (h.data.status === 'frozen') return err(inventoryErrors.make('BAZAAR_INVENTORY_FROZEN'));
        if (h.data.status !== 'active' || Date.parse(h.data.expiresAt) <= now) return err(appError('CONFLICT_STATE'));
        const freezeCheck = checkNotFrozen(options, ctx.tx, reservationSubjectRef(h.data.listingId, h.data.variantId));
        if (!freezeCheck.ok) return freezeCheck;
        minMaxExpiresMs = Math.min(minMaxExpiresMs, Date.parse(h.data.maxExpiresAt));
      }

      const defaultExpiresAt = first.data.linkedDealId ? first.data.maxExpiresAt : first.data.expiresAt;
      const targetExpiresAt = input.expiresAt ?? defaultExpiresAt;
      const targetMs = Date.parse(targetExpiresAt);
      if (Number.isNaN(targetMs) || targetMs <= now || targetMs > minMaxExpiresMs) {
        return err(appError('VALIDATION_FAILED'));
      }
      if (first.data.holderType !== 'cycle' && input.expiresAt !== undefined) {
        const allowedExpiry = first.data.linkedDealId ? first.data.maxExpiresAt : first.data.expiresAt;
        if (input.expiresAt !== allowedExpiry) return err(appError('VALIDATION_FAILED'));
      }

      const holder: HolderRef = { type: first.data.holderType, id: first.data.holderId };
      const stream = input.stream ?? derivedStreamForHolder(holder);
      const body = {
        holder,
        items: holds.map(h => ({
          listingId: h.data.listingId,
          ...(h.data.variantId ? { variantId: h.data.variantId } : {}),
          quantity: h.data.quantity,
          allocationSeq: h.data.allocationSeq,
        })),
        expiresAt: targetExpiresAt,
        ...(input.ext ? { ext: input.ext } : {}),
      };
      if (canonicalUtf8Length(body) > MAX_CIPHERTEXT_BYTES) return err(appError('PAYLOAD_TOO_LARGE'));

      const sent = options.publisher.publish(ctx.tx, {
        type: INVENTORY_RESERVATION_STATEMENT,
        body,
        audience: 'participants',
        recipients: input.audience.map(a => ({ did: a.did, mailboxId: a.mailboxId })),
        stream,
        maxCiphertextBytes: MAX_CIPHERTEXT_BYTES,
      });
      if (!sent.ok) return sent;

      for (const h of holds) {
        const nextCids = [...(h.data.reservationCids ?? []), sent.value.cid].slice(-20);
        const saved = ctx.tx.repo(inventoryLeaseRepo).put(h.id, {
          ...h.data,
          reservationCids: nextCids,
          reservationAudience: [...input.audience],
          reservationStream: stream,
          updatedAt: ctx.clock.iso(),
        }, { expectedRevision: h.revision });
        if (!saved.ok) return saved;
      }

      return ok({ reservationCid: sent.value.cid, seq: sent.value.seq, expiresAt: targetExpiresAt });
    },
  });

  const recordPeerReservation = defineCommand({
    name: 'bazaar.inventory.record_peer_reservation',
    module: 'F01.S03.M01',
    capability: 'bazaar.inventory.record_peer',
    idempotent: true,
    input: z.strictObject({
      statement: z.unknown(),
      provenance: z.strictObject({
        receivedVia: z.enum(['relay', 'direct', 'import']).default('direct'),
        relayId: z.string().min(1).max(253).optional(),
        receivedAt: timestamp().optional(),
      }).optional(),
    }),
    async handler(ctx, input) {
      const ownerId = resolveActorDid(ctx);
      if (!ownerId) return err(appError('FORBIDDEN'));
      const parsedEnv = storedStatementEnvelopeSchema.safeParse(input.statement);
      if (!parsedEnv.success) return err(appError('VALIDATION_FAILED'));
      const envelope: StoredStatementEnvelope = parsedEnv.data;

      if (envelope.type !== INVENTORY_RESERVATION_STATEMENT && envelope.type !== INVENTORY_RELEASE_STATEMENT) {
        return err(appError('UNSUPPORTED_SCHEMA_VERSION'));
      }
      if (options.blocks?.isBlockedEither(ownerId, envelope.author)) {
        return ok({ accepted: false });
      }
      if (!options.verifyStatement) return err(appError('DEPENDENCY_UNAVAILABLE'));
      let verified: VerifiedStatement | undefined;
      try { verified = await options.verifyStatement(structuredClone(input.statement)); } catch { verified = undefined; }
      if (!verified || verified.cid !== envelope.cid || verified.author !== envelope.author || verified.type !== envelope.type || !signerIsAuthor(envelope)) {
        ctx.tx.repo(inventoryQuarantineRepo).put(ctx.ids.next(), { cid: envelope.cid, reason: 'signature_invalid', at: ctx.clock.iso() }, { expectedRevision: 0 });
        return ok({ accepted: false, quarantineReason: 'signature_invalid' as const });
      }

      const nowIso = ctx.clock.iso();
      if (envelope.type === INVENTORY_RELEASE_STATEMENT) {
        const parsed = releasePayloadSchema.safeParse(envelope.payload);
        if (!parsed.success) return err(appError('VALIDATION_FAILED'));
        const rows = queryAll(ctx.tx, peerReservationRepo, { cid: parsed.data.releasesCid });
        const matching = rows.filter(r => r.data.issuerDid === envelope.author);
        if (matching.length === 0) {
          ctx.tx.repo(inventoryQuarantineRepo).put(ctx.ids.next(), { cid: envelope.cid, reason: 'unknown_reservation', at: nowIso }, { expectedRevision: 0 });
          return ok({ accepted: false, quarantineReason: 'unknown_reservation' as const });
        }
        const nextStatus: PeerReservation['status'] = parsed.data.reason === 'frozen' ? 'frozen' : 'released';
        for (const row of matching) {
          if (row.data.releaseCid === envelope.cid) {
            return ok({ peerReservationId: row.id, accepted: false, status: row.data.status, quarantineReason: 'duplicate' as const });
          }
          const saved = ctx.tx.repo(peerReservationRepo).put(
            row.id,
            { ...row.data, status: nextStatus, releaseCid: envelope.cid, updatedAt: nowIso },
            { expectedRevision: row.revision },
          );
          if (!saved.ok) return saved;
        }
        return ok({ peerReservationId: matching[0]!.id, accepted: true, status: nextStatus });
      }

      const parsed = reservationPayloadSchema.safeParse(envelope.payload);
      if (!parsed.success) return err(appError('VALIDATION_FAILED'));
      const existingByCid = queryAll(ctx.tx, peerReservationRepo, { cid: envelope.cid });
      if (existingByCid.length > 0) {
        return ok({ peerReservationId: existingByCid[0]!.id, accepted: false, status: existingByCid[0]!.data.status, quarantineReason: 'duplicate' as const });
      }

      for (const item of parsed.data.items) {
        if (options.listingAuthor) {
          const expectedAuthor = options.listingAuthor(ctx.tx, item.listingId);
          if (expectedAuthor && expectedAuthor !== envelope.author) {
            ctx.tx.repo(inventoryQuarantineRepo).put(ctx.ids.next(), { cid: envelope.cid, reason: 'signer_not_listing_author', at: nowIso }, { expectedRevision: 0 });
            return ok({ accepted: false, quarantineReason: 'signer_not_listing_author' as const });
          }
        }
      }

      if (parsed.data.ext?.supersedesCid) {
        const oldRows = queryAll(ctx.tx, peerReservationRepo, { cid: parsed.data.ext.supersedesCid })
          .filter(r => r.data.issuerDid === envelope.author && (r.data.status === 'valid' || r.data.status === 'frozen'));
        for (const old of oldRows) {
          const upd = ctx.tx.repo(peerReservationRepo).put(old.id, { ...old.data, status: 'superseded', updatedAt: nowIso }, { expectedRevision: old.revision });
          if (!upd.ok) return upd;
        }
      }

      const status: PeerReservation['status'] = Date.parse(parsed.data.expiresAt) <= ctx.clock.now() ? 'expired' : 'valid';
      let firstId = '';
      for (const item of parsed.data.items) {
        const id = ctx.ids.next();
        if (!firstId) firstId = id;
        const saved = ctx.tx.repo(peerReservationRepo).put(id, {
          ownerId,
          reservationCid: envelope.cid,
          issuerDid: envelope.author,
          listingId: item.listingId,
          ...(item.variantId ? { variantId: item.variantId } : {}),
          holder: parsed.data.holder,
          quantity: item.quantity,
          expiresAt: parsed.data.expiresAt,
          status,
          provenance: {
            receivedVia: input.provenance?.receivedVia ?? 'direct',
            ...(input.provenance?.relayId ? { relayId: input.provenance.relayId } : {}),
            receivedAt: input.provenance?.receivedAt ?? nowIso,
            verifiedAt: nowIso,
          },
          createdAt: nowIso,
          updatedAt: nowIso,
        }, { expectedRevision: 0 });
        if (!saved.ok) return saved;
      }
      return ok({ peerReservationId: firstId, accepted: true, status });
    },
  });

  const check = defineQuery({
    name: 'bazaar.inventory.check',
    module: 'F01.S03.M01',
    capability: 'bazaar.inventory.read',
    input: z.strictObject({ lines: z.array(holdLineSchema).min(1).max(20) }),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user' && ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));
      const now = ctx.clock.now();
      const lines = input.lines.map((line) => {
        const item = resolveLineItem(ctx, line);
        if (!item || item.data.retiredAt) {
          const listingId = 'listingId' in line ? line.listingId : '';
          const variantId = 'listingId' in line ? line.variantId : undefined;
          return { listingId, ...(variantId ? { variantId } : {}), available: 0, ok: false };
        }
        const reserved = listActiveHoldsForItem(ctx.tx, item.id, now).reduce((sum, h) => sum + h.data.quantity, 0);
        const available = Math.max(0, item.data.onHand - reserved);
        return {
          listingId: item.data.listingId,
          ...(item.data.variantId ? { variantId: item.data.variantId } : {}),
          available,
          ok: available >= line.quantity,
        };
      });
      return ok({ ok: lines.every(l => l.ok), lines });
    },
  });

  const getItem = defineQuery({
    name: 'bazaar.inventory.get_item',
    module: 'F01.S03.M01',
    capability: 'bazaar.inventory.read',
    input: z.strictObject({
      listingId: uuidv7().optional(),
      variantId: uuidv7().optional(),
      inventoryItemId: uuidv7().optional(),
    }).refine(d => (d.listingId !== undefined) !== (d.inventoryItemId !== undefined), { path: ['listingId'], message: 'Provide listingId or inventoryItemId.' }),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user' && ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));
      const item = input.inventoryItemId
        ? ctx.tx.repo(inventoryItemRepo).get(input.inventoryItemId)
        : findActiveInventoryItem(ctx.tx, input.listingId!, input.variantId);
      if (!item || item.data.supersededAt) return err(appError('NOT_FOUND'));
      if (ctx.actor.kind === 'user' && item.data.ownerId !== ctx.actor.id) return err(appError('NOT_FOUND'));
      const reserved = listActiveHoldsForItem(ctx.tx, item.id, ctx.clock.now()).reduce((sum, h) => sum + h.data.quantity, 0);
      return ok({ item, reserved, available: Math.max(0, item.data.onHand - reserved) });
    },
  });

  const listHolds = defineQuery({
    name: 'bazaar.inventory.list_holds',
    module: 'F01.S03.M01',
    capability: 'bazaar.inventory.read',
    input: z.strictObject({
      listingId: uuidv7().optional(),
      status: holdStatusSchema.optional(),
      holderType: holderTypeSchema.optional(),
      linkedDealId: z.string().max(128).optional(),
      cursor: z.string().regex(/^\d{1,9}$/).optional(),
      limit: z.int().min(1).max(50).default(50),
    }),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user' && ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));
      const actorId = ctx.actor.kind === 'user' ? ctx.actor.id : undefined;
      const where: Partial<Record<'listing' | 'status', string>> = {};
      if (input.listingId) where.listing = input.listingId;
      if (input.status) where.status = input.status;
      const rows = queryAll(ctx.tx, inventoryLeaseRepo, where)
        .filter(r => (actorId === undefined || r.data.ownerId === actorId)
          && (!input.holderType || r.data.holderType === input.holderType)
          && (!input.linkedDealId || r.data.linkedDealId === input.linkedDealId))
        .sort((a, b) => Date.parse(b.data.createdAt) - Date.parse(a.data.createdAt) || b.id.localeCompare(a.id));
      const from = Number(input.cursor ?? 0);
      const items = rows.slice(from, from + input.limit);
      return ok({ items, ...(from + input.limit < rows.length ? { nextCursor: String(from + input.limit) } : {}) });
    },
  });

  const listPeerReservations = defineQuery({
    name: 'bazaar.inventory.list_peer_reservations',
    module: 'F01.S03.M01',
    capability: 'bazaar.inventory.read_peer',
    input: z.strictObject({
      issuerDid: didOrPseudoSchema.optional(),
      listingId: uuidv7().optional(),
      holder: holderRefSchema.optional(),
      status: peerReservationStatusSchema.optional(),
      cursor: z.string().regex(/^\d{1,9}$/).optional(),
      limit: z.int().min(1).max(50).default(50),
    }),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user' && ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));
      const actorId = ctx.actor.kind === 'user' ? ctx.actor.id : undefined;
      const where: Partial<Record<'issuer' | 'listing' | 'status', string>> = {};
      if (input.issuerDid) where.issuer = input.issuerDid;
      if (input.listingId) where.listing = input.listingId;
      if (input.status) where.status = input.status;
      const rows = queryAll(ctx.tx, peerReservationRepo, where)
        .filter(r => (actorId === undefined || r.data.ownerId === actorId)
          && (!input.holder || (r.data.holder.type === input.holder.type && r.data.holder.id === input.holder.id)))
        .sort((a, b) => Date.parse(b.data.createdAt) - Date.parse(a.data.createdAt) || b.id.localeCompare(a.id));
      const from = Number(input.cursor ?? 0);
      const items = rows.slice(from, from + input.limit);
      return ok({ items, ...(from + input.limit < rows.length ? { nextCursor: String(from + input.limit) } : {}) });
    },
  });

  const onListingCreated = defineSubscriber({
    name: 'bazaar.inventory.listing_created',
    module: 'F01.S03.M01',
    events: [listingCreatedView],
    handler(ctx, event) {
      if (!['sell', 'giveaway', 'rental'].includes(event.payload.kind)) return ok(undefined);
      if (findActiveInventoryItem(ctx.tx, event.payload.listingId)) return ok(undefined);
      const nowIso = ctx.clock.iso();
      const saved = ctx.tx.repo(inventoryItemRepo).put(ctx.ids.next(), {
        listingId: uuidv7().parse(event.payload.listingId),
        ownerId: event.payload.ownerId,
        onHand: 1,
        nextAllocationSeq: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      }, { expectedRevision: 0 });
      return saved.ok ? ok(undefined) : saved;
    },
  });

  const onListingArchived = defineSubscriber({
    name: 'bazaar.inventory.listing_archived',
    module: 'F01.S03.M01',
    events: [listingArchivedView],
    handler(ctx, event) {
      const localCtx: CommandContext = { ...ctx, actor: { kind: 'system', id: 'bazaar.inventory', roles: ['system'] }, commandId: ctx.causationId, expectedRevision: undefined };
      const holds = queryAll(ctx.tx, inventoryLeaseRepo, { listing: event.payload.listingId })
        .filter(h => h.data.status === 'active' && !h.data.linkedDealId && h.data.holderType !== 'cycle');
      for (const h of holds) {
        const res = releaseHoldRecord(localCtx, h, 'listing_gone');
        if (!res.ok) return res;
      }
      return ok(undefined);
    },
  });

  const onListingDeleted = defineSubscriber({
    name: 'bazaar.inventory.listing_deleted',
    module: 'F01.S03.M01',
    events: [listingDeletedEvent],
    handler(ctx, event) {
      const items = queryAll(ctx.tx, inventoryItemRepo, { listing: event.payload.listingId });
      for (const item of items) {
        if (!item.data.supersededAt) {
          const saved = ctx.tx.repo(inventoryItemRepo).put(item.id, { ...item.data, supersededAt: ctx.clock.iso(), updatedAt: ctx.clock.iso() }, { expectedRevision: item.revision });
          if (!saved.ok) return saved;
        }
      }
      return ok(undefined);
    },
  });

  const onVariantChanged = defineSubscriber({
    name: 'bazaar.inventory.variant_changed',
    module: 'F01.S03.M01',
    events: [variantChangedView],
    handler(ctx, event) {
      const item = findActiveInventoryItem(ctx.tx, event.payload.listingId, event.payload.variantId);
      if (!item) return ok(undefined);
      const nowIso = ctx.clock.iso();
      if (event.payload.change === 'retired') {
        const saved = ctx.tx.repo(inventoryItemRepo).put(item.id, { ...item.data, retiredAt: nowIso, updatedAt: nowIso }, { expectedRevision: item.revision });
        return saved.ok ? ok(undefined) : saved;
      }
      if (event.payload.change === 'reactivated' && item.data.retiredAt) {
        const { retiredAt: _r, ...rest } = item.data;
        const saved = ctx.tx.repo(inventoryItemRepo).put(item.id, { ...rest, updatedAt: nowIso }, { expectedRevision: item.revision });
        return saved.ok ? ok(undefined) : saved;
      }
      if (event.payload.change === 'removed') {
        if (listActiveOrFrozenHoldsForItem(ctx.tx, item.id, ctx.clock.now()).length > 0) return ok(undefined);
        const saved = ctx.tx.repo(inventoryItemRepo).put(item.id, { ...item.data, supersededAt: nowIso, updatedAt: nowIso }, { expectedRevision: item.revision });
        return saved.ok ? ok(undefined) : saved;
      }
      return ok(undefined);
    },
  });

  const onDealCompleted = defineSubscriber({
    name: 'bazaar.inventory.deal_completed',
    module: 'F01.S03.M01',
    events: [dealCompletedView],
    async handler(ctx, event) {
      const localCtx: CommandContext = { ...ctx, actor: { kind: 'system', id: 'bazaar.inventory', roles: ['system'] }, commandId: ctx.causationId, expectedRevision: undefined };
      const matching = queryAll(ctx.tx, inventoryLeaseRepo, { status: 'active' }).filter(h => h.data.linkedDealId === event.payload.dealId);
      if (matching.length === 0) return ok(undefined);
      const res = await convert.handler(localCtx, { linkedDealId: event.payload.dealId });
      return res.ok ? ok(undefined) : res;
    },
  });

  const onDealCancelled = defineSubscriber({
    name: 'bazaar.inventory.deal_cancelled',
    module: 'F01.S03.M01',
    events: [dealCancelledView],
    handler(ctx, event) {
      const localCtx: CommandContext = { ...ctx, actor: { kind: 'system', id: 'bazaar.inventory', roles: ['system'] }, commandId: ctx.causationId, expectedRevision: undefined };
      const matching = queryAll(ctx.tx, inventoryLeaseRepo)
        .filter(h => (h.data.status === 'active' || h.data.status === 'frozen') && h.data.linkedDealId === event.payload.dealId);
      for (const h of matching) {
        const res = releaseHoldRecord(localCtx, h, 'deal_cancelled');
        if (!res.ok) return res;
      }
      return ok(undefined);
    },
  });

  const onConflictDetected = defineSubscriber({
    name: 'bazaar.inventory.conflict_detected_sub',
    module: 'F01.S03.M01',
    events: [conflictDetectedView],
    handler(ctx, event) {
      const cids = new Set(event.payload.candidateCids ?? []);
      const scopes = new Set(typeof event.payload.freezeScope === 'string' ? [event.payload.freezeScope] : (event.payload.freezeScope ?? []));
      const active = queryAll(ctx.tx, inventoryLeaseRepo, { status: 'active' });
      const affected = active.filter(h =>
        (h.data.reservationCids?.some(c => cids.has(c)) ?? false)
        || scopes.has(reservationSubjectRef(h.data.listingId, h.data.variantId)),
      );
      if (affected.length === 0) return ok(undefined);
      const byListing = new Map<string, StoredRecord<InventoryLease>[]>();
      for (const h of affected) {
        const sent = publishReleaseForHold(options, ctx.tx, h.data, 'frozen');
        if (!sent.ok) return sent;
        const saved = ctx.tx.repo(inventoryLeaseRepo).put(h.id, {
          ...h.data,
          status: 'frozen',
          releaseReason: 'frozen',
          ...(sent.value[0] ? { releaseCid: sent.value[0] } : {}),
          updatedAt: ctx.clock.iso(),
        }, { expectedRevision: h.revision });
        if (!saved.ok) return saved;
        const key = `${h.data.listingId}:${h.data.variantId ?? '_'}`;
        const list = byListing.get(key) ?? [];
        list.push(saved.value);
        byListing.set(key, list);
      }
      for (const group of byListing.values()) {
        const first = group[0]!;
        ctx.emit(inventoryConflictDetectedEvent, {
          aggregate: { type: 'inventory_item', id: first.data.itemId },
          revision: first.revision,
          payload: {
            listingId: first.data.listingId,
            ...(first.data.variantId ? { variantId: first.data.variantId } : {}),
            holdIds: group.map(g => uuidv7().parse(g.id)),
            holders: group.map(g => ({ type: g.data.holderType, id: g.data.holderId })),
            linkedDealIds: group.flatMap(g => g.data.linkedDealId ? [g.data.linkedDealId] : []),
            reason: 'forked_reservation',
          },
        });
      }
      return ok(undefined);
    },
  });

  const onConflictResolved = defineSubscriber({
    name: 'bazaar.inventory.conflict_resolved_sub',
    module: 'F01.S03.M01',
    events: [conflictResolvedView],
    handler(ctx, event) {
      if (event.payload.decision !== 'drop_all') return ok(undefined);
      const localCtx: CommandContext = { ...ctx, actor: { kind: 'system', id: 'bazaar.inventory', roles: ['system'] }, commandId: ctx.causationId, expectedRevision: undefined };
      const cids = new Set(event.payload.candidateCids ?? []);
      const scopes = new Set(typeof event.payload.freezeScope === 'string' ? [event.payload.freezeScope] : (event.payload.freezeScope ?? []));
      const frozen = queryAll(ctx.tx, inventoryLeaseRepo, { status: 'frozen' }).filter(h =>
        (h.data.reservationCids?.some(c => cids.has(c)) ?? false)
        || scopes.has(reservationSubjectRef(h.data.listingId, h.data.variantId)),
      );
      for (const h of frozen) {
        const res = releaseHoldRecord(localCtx, h, 'owner_override');
        if (!res.ok) return res;
      }
      return ok(undefined);
    },
  });

  const subscribers = [
    onListingCreated, onListingArchived, onListingDeleted, onVariantChanged,
    onDealCompleted, onDealCancelled, onConflictDetected, onConflictResolved,
  ] as const;

  return {
    hold, release, renew, convert, setQuantity, issueReservation, recordPeerReservation,
    check, getItem, listHolds, listPeerReservations, subscribers,
    all: [
      hold, release, renew, convert, setQuantity, issueReservation, recordPeerReservation,
      check, getItem, listHolds, listPeerReservations, ...subscribers,
    ] as const,
  };
}

for (const [schema, shape] of [
  [INVENTORY_ITEM_SCHEMA, inventoryItemSchema],
  [INVENTORY_HOLD_SCHEMA, inventoryLeaseSchema],
  [PEER_RESERVATION_SCHEMA, peerReservationSchema],
] as const) {
  const map: classification.ClassificationMap = {
    schema,
    fields: Object.fromEntries(classification.fieldPathsOfZod(shape).map((path) => [path, { class: 'P2' as const }])),
  };
  try { classification.registerClassification(map); } catch { /* already registered */ }
}
