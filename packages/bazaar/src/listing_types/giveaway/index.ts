// F01.S02.M03 Giveaway listing type: free-item requests, tie-drawn queues, anti-hoarding limits and signed selections.
import {
  appError, boundedString, decodableDid, defineCommand, defineErrors, defineEvent, defineQuery, defineRepo,
  defineSubscriber, err, ok, timestamp, uuidv7, z,
  type AppError, type CommandContext, type QueryContext, type ReadScope, type Result, type StoredRecord,
} from '@classrup/kernel';
import { signerIsAuthor, storedStatementEnvelopeSchema, type StatementPublisherPort, type StoredStatementEnvelope } from '@classrup/commerce';
import { type VerifiedStatement } from '@classrup/discovery';
import { classification } from '@classrup/privacy';
import { encodeBase64url, sha256 } from '@classrup/security';
import { listingRepo } from '../../listings/index.ts';
import {
  findActiveInventoryItem, getItemAvailability, inventoryItemRepo, inventoryLeaseRepo,
} from '../../inventory/availability/index.ts';

const ENCODER = new TextEncoder();
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const SELECTION_TTL_MS = 72 * HOUR_MS;
const MAX_REQUESTS_PER_HOUR = 20;
const MAX_UNCOLLECTED_SELECTED = 2;
const MAX_COLLECTED_7D = 5;
const FIXED_FRESH_KEY_SHARE = 50;

export const GIVEAWAY_TERMS_SCHEMA = 'classrup.bazaar.giveaway_terms/v1';
export const GIVEAWAY_REQUEST_RECORD_SCHEMA = 'classrup.bazaar.giveaway_request_record/v1';
export const GIVEAWAY_REQUEST_STATEMENT = 'classrup.bazaar.giveaway_request/v1';
export const GIVEAWAY_WITHDRAWAL_STATEMENT = 'classrup.bazaar.giveaway_withdrawal/v1';
export const GIVEAWAY_SELECTION_STATEMENT = 'classrup.bazaar.giveaway_selection/v1';
export const GIVEAWAY_DECISION_STATEMENT = 'classrup.bazaar.giveaway_decision/v1';

export const giveawayErrors = defineErrors({
  BAZAAR_GIVEAWAY_CLOSED: { status: 409, retryable: false },
  BAZAAR_GIVEAWAY_DUPLICATE_REQUEST: { status: 409, retryable: false },
  BAZAAR_GIVEAWAY_LIMIT: { status: 429, retryable: false },
  BAZAAR_GIVEAWAY_NOT_SELECTABLE: { status: 409, retryable: false },
});

const cidSchema = z.string().min(1).max(200);
const didOrPseudoSchema = z.union([decodableDid(), z.string().min(1).max(200).regex(/^(?!did:)/)]);
const noteSchema = boundedString({ max: 280 }).refine(v => !/[\p{Cc}\p{Cf}]/u.test(v));
export const giveawaySelectionModeSchema = z.enum(['first_come', 'giver_choice']);
export const giveawayRequestStatusSchema = z.enum(['pending', 'selected', 'collected', 'declined', 'withdrawn', 'expired']);

export const giveawayTermsSchema = z.strictObject({
  listingId: uuidv7(),
  ownerId: didOrPseudoSchema,
  selectionMode: giveawaySelectionModeSchema,
  queueLimit: z.int().min(1).max(200),
  closesAt: timestamp().optional(),
  maxPendingPerRequester: z.int().min(1).max(3),
  freshKeyShare: z.literal(FIXED_FRESH_KEY_SHARE),
  pickupNote: noteSchema.optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type GiveawayTerms = z.output<typeof giveawayTermsSchema>;

export const giveawayRequestSchema = z.strictObject({
  localRole: z.enum(['giver', 'requester']),
  listingId: uuidv7(),
  listingCid: cidSchema.optional(),
  giverId: didOrPseudoSchema,
  requesterId: didOrPseudoSchema,
  note: noteSchema.optional(),
  pickupNote: noteSchema.optional(),
  quantity: z.int().min(1).max(10),
  receiptSeq: z.int().min(1).optional(),
  tieGroup: z.int().min(1).optional(),
  tieBatchId: z.string().max(200).optional(),
  receivedAt: timestamp().optional(),
  drawRank: z.int().min(0).optional(),
  freshKey: z.boolean(),
  claimedAt: timestamp(),
  status: giveawayRequestStatusSchema,
  holdId: uuidv7().optional(),
  selectionCid: cidSchema.optional(),
  declineCid: cidSchema.optional(),
  selectedUntil: timestamp().optional(),
  requestCid: cidSchema,
  peerMailboxes: z.array(z.strictObject({ relayId: z.string().min(1).max(253), mailboxId: z.string().min(1).max(200) })).max(3).optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type GiveawayRequest = z.output<typeof giveawayRequestSchema>;

export const giveawayTermsRepo = defineRepo({
  type: 'bazaar.giveaway_terms',
  schema: giveawayTermsSchema,
  indexes: {
    listing: (d) => d.listingId,
    owner: (d) => d.ownerId,
  },
});

export const giveawayRequestRepo = defineRepo({
  type: 'bazaar.giveaway_request',
  schema: giveawayRequestSchema,
  indexes: {
    listing: (d) => d.listingId,
    requester: (d) => d.requesterId,
    giver: (d) => d.giverId,
    status: (d) => d.status,
  },
});

export const giveawayStatementRepo = defineRepo({
  type: 'bazaar.giveaway_statement',
  schema: z.strictObject({
    requestId: uuidv7(),
    envelope: storedStatementEnvelopeSchema,
  }),
  indexes: { request: (d) => d.requestId },
});

export const giveawayQuarantineRepo = defineRepo({
  type: 'bazaar.giveaway_quarantine',
  schema: z.strictObject({
    cid: cidSchema.optional(),
    reason: z.enum(['signature_invalid', 'signer_not_listing_author', 'role_mismatch', 'binding_mismatch', 'unknown_request', 'duplicate']),
    at: timestamp(),
  }),
  indexes: { at: (d) => d.at },
});

export const giveawayRecipientSelectedEvent = defineEvent('bazaar.giveaway.recipient_selected', 1, 'P2', z.strictObject({
  listingId: uuidv7(),
  requestId: uuidv7(),
  giverId: didOrPseudoSchema,
  recipientId: didOrPseudoSchema,
  quantity: z.int().min(1).max(10),
  holdId: uuidv7(),
  selectedUntil: timestamp(),
  selectionMode: giveawaySelectionModeSchema,
}));

const requestStatementSchema = z.strictObject({
  requestId: uuidv7(),
  listingId: uuidv7(),
  listingCid: cidSchema.optional(),
  requesterId: didOrPseudoSchema,
  quantity: z.int().min(1).max(10).default(1),
  note: noteSchema.optional(),
  claimedAt: timestamp(),
  replyMailboxes: z.array(z.strictObject({ relayId: z.string().min(1).max(253), mailboxId: z.string().min(1).max(200) })).max(3).optional(),
});

const withdrawalStatementSchema = z.strictObject({
  requestId: uuidv7(),
  requestCid: cidSchema,
  listingId: uuidv7(),
});

const selectionStatementSchema = z.strictObject({
  requestId: uuidv7(),
  requestCid: cidSchema,
  listingId: uuidv7(),
  quantity: z.int().min(1).max(10),
  selectedUntil: timestamp(),
  pickupNote: noteSchema.optional(),
});

const decisionStatementSchema = z.strictObject({
  requestId: uuidv7(),
  requestCid: cidSchema,
  listingId: uuidv7(),
  reason: z.enum(['declined', 'closed', 'full', 'sold_out']),
});

const listingUnpublishedView = defineEvent('bazaar.listing.unpublished', 1, 'P0', z.object({ listingId: z.string().max(512) }));
const listingExpiredView = defineEvent('bazaar.listing.expired', 1, 'P0', z.object({ listingId: z.string().max(512) }));
const listingClosedView = defineEvent('bazaar.listing.closed', 1, 'P0', z.object({ listingId: z.string().max(512) }));
const blockAddedView = defineEvent('identity.block.added', 1, 'P3', z.object({ blockerDid: z.string().max(512), blockedDid: z.string().max(512) }));
const tombstoneAppliedView = defineEvent('federation.tombstone.applied', 1, 'P0', z.object({ targetCid: z.string().max(512).optional(), issuerKind: z.string().max(64) }));

export interface GiveawayMirrorView {
  readonly listingId: string;
  readonly listingCid: string;
  readonly giverId: string;
  readonly kind: string;
  readonly closesAt?: string;
  readonly tombstoned: boolean;
  readonly mailboxes: readonly { readonly relayId: string; readonly mailboxId: string }[];
}

export interface GiveawayOptions {
  readonly localPrincipal?: () => string;
  readonly publisher?: StatementPublisherPort;
  readonly verifyStatement?: (envelope: unknown) => Promise<VerifiedStatement>;
  readonly mirrorView?: (tx: ReadScope, listingId: string, listingCid?: string) => GiveawayMirrorView | undefined;
  readonly ownMailboxes?: (tx: ReadScope) => readonly { readonly relayId: string; readonly mailboxId: string }[];
  readonly blocks?: { isBlockedEither(a: string, b: string): boolean };
  readonly randomUint32?: () => number;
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

export function readGiveawayTermsForListing(tx: ReadScope, listingId: string): StoredRecord<GiveawayTerms> | undefined {
  const page = tx.repo(giveawayTermsRepo).query({ where: { listing: listingId }, limit: 1 });
  return page.ok ? page.value.items[0] : undefined;
}

function streamForRequest(requestId: string): string {
  return `thr:${encodeBase64url(sha256(ENCODER.encode(`giveaway:${requestId}`)).slice(0, 16))}`;
}

function compareQueueOrder(a: StoredRecord<GiveawayRequest>, b: StoredRecord<GiveawayRequest>): number {
  const tgA = a.data.tieGroup ?? Number.MAX_SAFE_INTEGER;
  const tgB = b.data.tieGroup ?? Number.MAX_SAFE_INTEGER;
  if (tgA !== tgB) return tgA - tgB;
  const drA = a.data.drawRank ?? Number.MAX_SAFE_INTEGER;
  const drB = b.data.drawRank ?? Number.MAX_SAFE_INTEGER;
  if (drA !== drB) return drA - drB;
  const seqA = a.data.receiptSeq ?? Number.MAX_SAFE_INTEGER;
  const seqB = b.data.receiptSeq ?? Number.MAX_SAFE_INTEGER;
  return seqA - seqB || a.id.localeCompare(b.id);
}

function drawRandomRank(custom?: () => number): number {
  if (custom) return Math.abs(Math.trunc(custom()));
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return buf[0]!;
}

export function giveawayDefinitions(options: GiveawayOptions = {}) {
  const me = (ctx: CommandContext | QueryContext): string | undefined =>
    options.localPrincipal?.() ?? (ctx.actor.kind === 'user' ? ctx.actor.id : undefined);

  const isBlocked = (a: string, b: string): boolean => options.blocks?.isBlockedEither(a, b) ?? false;

  function publishToPeer(
    ctx: CommandContext,
    requestId: string,
    type: string,
    body: unknown,
    peerDid: string,
    peerMailboxes?: readonly { readonly relayId: string; readonly mailboxId: string }[],
  ): Result<string, AppError> {
    if (!options.publisher) {
      const digest = `sha256-${encodeBase64url(sha256(ENCODER.encode(JSON.stringify({ type, body, requestId }))))}`;
      return ok(digest);
    }
    const recipients = (peerMailboxes && peerMailboxes.length > 0 ? peerMailboxes : [{ relayId: 'local', mailboxId: peerDid }])
      .map(m => ({ did: peerDid, mailboxId: m.mailboxId }));
    const sent = options.publisher.publish(ctx.tx, {
      type,
      body,
      audience: 'participants',
      recipients,
      stream: streamForRequest(requestId),
      maxCiphertextBytes: 12288,
    });
    if (!sent.ok) return sent;
    const kept = ctx.tx.repo(giveawayStatementRepo).put(sent.value.cid, { requestId: uuidv7().parse(requestId), envelope: sent.value.envelope }, { expectedRevision: 0 });
    return kept.ok ? ok(sent.value.cid) : kept;
  }

  function releaseGiveawayHold(ctx: CommandContext, holdId: string | undefined): Result<void, AppError> {
    if (!holdId) return ok(undefined);
    const hold = ctx.tx.repo(inventoryLeaseRepo).get(holdId);
    if (!hold || (hold.data.status !== 'active' && hold.data.status !== 'frozen')) return ok(undefined);
    const saved = ctx.tx.repo(inventoryLeaseRepo).put(
      hold.id,
      { ...hold.data, status: 'released', releaseReason: 'released', updatedAt: ctx.clock.iso() },
      { expectedRevision: hold.revision },
    );
    return saved.ok ? ok(undefined) : saved;
  }

  function takeGiveawayHold(ctx: CommandContext, listingId: string, ownerId: string, requestId: string, quantity: number, selectedUntil: string): Result<string, AppError> {
    const now = ctx.clock.now();
    const nowIso = ctx.clock.iso();
    let item = findActiveInventoryItem(ctx.tx, listingId);
    if (!item) {
      const listing = ctx.tx.repo(listingRepo).get(listingId);
      if (!listing || listing.data.onHand < quantity) return err(giveawayErrors.make('BAZAAR_GIVEAWAY_NOT_SELECTABLE'));
      const created = ctx.tx.repo(inventoryItemRepo).put(ctx.ids.next(), {
        listingId: uuidv7().parse(listingId),
        ownerId,
        onHand: listing.data.onHand,
        nextAllocationSeq: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      }, { expectedRevision: 0 });
      if (!created.ok) return created;
      item = created.value;
    }
    const avail = getItemAvailability(ctx.tx, listingId, undefined, now).available;
    if (avail < quantity) return err(giveawayErrors.make('BAZAAR_GIVEAWAY_NOT_SELECTABLE'));
    const holdId = ctx.ids.next();
    const savedHold = ctx.tx.repo(inventoryLeaseRepo).put(holdId, {
      itemId: uuidv7().parse(item.id),
      listingId: uuidv7().parse(listingId),
      ownerId,
      quantity,
      holderType: 'giveaway',
      holderId: uuidv7().parse(requestId),
      status: 'active',
      expiresAt: selectedUntil,
      maxExpiresAt: selectedUntil,
      allocationSeq: item.data.nextAllocationSeq,
      renewals: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    }, { expectedRevision: 0 });
    if (!savedHold.ok) return savedHold;
    const savedItem = ctx.tx.repo(inventoryItemRepo).put(
      item.id,
      { ...item.data, nextAllocationSeq: item.data.nextAllocationSeq + 1, updatedAt: nowIso },
      { expectedRevision: item.revision },
    );
    return savedItem.ok ? ok(holdId) : savedItem;
  }

  function convertGiveawayHold(ctx: CommandContext, holdId: string | undefined): Result<void, AppError> {
    if (!holdId) return ok(undefined);
    const hold = ctx.tx.repo(inventoryLeaseRepo).get(holdId);
    if (!hold || hold.data.status !== 'active') return ok(undefined);
    const item = ctx.tx.repo(inventoryItemRepo).get(hold.data.itemId);
    const savedHold = ctx.tx.repo(inventoryLeaseRepo).put(
      hold.id,
      { ...hold.data, status: 'converted', updatedAt: ctx.clock.iso() },
      { expectedRevision: hold.revision },
    );
    if (!savedHold.ok) return savedHold;
    if (item) {
      const nextOnHand = Math.max(0, item.data.onHand - hold.data.quantity);
      const savedItem = ctx.tx.repo(inventoryItemRepo).put(
        item.id,
        { ...item.data, onHand: nextOnHand, updatedAt: ctx.clock.iso() },
        { expectedRevision: item.revision },
      );
      if (!savedItem.ok) return savedItem;
    }
    return ok(undefined);
  }

  const defineTerms = defineCommand({
    name: 'bazaar.giveaway_terms.define',
    module: 'F01.S02.M03',
    capability: 'bazaar.giveaway_terms.define',
    idempotent: true,
    input: z.strictObject({
      listingId: uuidv7(),
      expectedRevision: z.int().min(1).optional(),
      selectionMode: giveawaySelectionModeSchema,
      queueLimit: z.int().min(1).max(200).default(50),
      closesAt: timestamp().optional(),
      maxPendingPerRequester: z.int().min(1).max(3).default(3),
      pickupNote: noteSchema.optional(),
    }),
    handler(ctx, input) {
      if (ctx.actor.kind !== 'user') return err(appError('FORBIDDEN'));
      const listing = ctx.tx.repo(listingRepo).get(input.listingId);
      if (!listing || listing.data.ownerId !== ctx.actor.id) return err(appError('NOT_FOUND'));
      if (listing.data.kind !== 'giveaway' || !['draft', 'published', 'unpublished'].includes(listing.data.status)) {
        return err(appError('CONFLICT_STATE'));
      }
      const now = ctx.clock.now();
      if (input.closesAt) {
        const closeMs = Date.parse(input.closesAt);
        if (Number.isNaN(closeMs) || closeMs < now + HOUR_MS || closeMs > now + 30 * DAY_MS) {
          return err(appError('VALIDATION_FAILED'));
        }
      }
      const existing = readGiveawayTermsForListing(ctx.tx, listing.id);
      if (existing) {
        if (input.expectedRevision === undefined || existing.revision !== input.expectedRevision) {
          return err(appError('CONFLICT_REVISION', { params: { currentRevision: existing.revision } }));
        }
      } else if (input.expectedRevision !== undefined) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: 0 } }));
      }

      const termsId = existing ? existing.id : ctx.ids.next();
      const nowIso = ctx.clock.iso();
      const saved = ctx.tx.repo(giveawayTermsRepo).put(termsId, {
        listingId: input.listingId,
        ownerId: listing.data.ownerId,
        selectionMode: input.selectionMode,
        queueLimit: input.queueLimit,
        ...(input.closesAt ? { closesAt: input.closesAt } : {}),
        maxPendingPerRequester: input.maxPendingPerRequester,
        freshKeyShare: FIXED_FRESH_KEY_SHARE,
        ...(input.pickupNote !== undefined ? { pickupNote: input.pickupNote } : {}),
        createdAt: existing?.data.createdAt ?? nowIso,
        updatedAt: nowIso,
      }, { expectedRevision: existing?.revision ?? 0 });
      return saved.ok ? ok({ termsId: saved.value.id, revision: saved.value.revision }) : saved;
    },
  });

  const request = defineCommand({
    name: 'bazaar.giveaway_request.request',
    module: 'F01.S02.M03',
    capability: 'bazaar.giveaway_request.create',
    idempotent: true,
    input: z.strictObject({
      listingId: uuidv7(),
      listingCid: cidSchema,
      quantity: z.int().min(1).max(10).default(1),
      note: noteSchema.optional(),
    }),
    handler(ctx, input) {
      const requester = me(ctx);
      if (ctx.actor.kind !== 'user' || !requester) return err(appError('FORBIDDEN'));
      const view = options.mirrorView?.(ctx.tx, input.listingId, input.listingCid);
      if (!view) return err(appError('NOT_FOUND'));
      const now = ctx.clock.now();
      if (view.kind !== 'giveaway' || view.tombstoned || (view.closesAt && Date.parse(view.closesAt) <= now)) {
        return err(giveawayErrors.make('BAZAAR_GIVEAWAY_CLOSED'));
      }
      if (view.giverId === requester || isBlocked(requester, view.giverId)) {
        return err(appError('BLOCKED_PARTY'));
      }
      const mine = queryAll(ctx.tx, giveawayRequestRepo, { requester }).filter(r => r.data.localRole === 'requester');
      if (mine.some(r => r.data.listingId === input.listingId && (r.data.status === 'pending' || r.data.status === 'selected'))) {
        return err(giveawayErrors.make('BAZAAR_GIVEAWAY_DUPLICATE_REQUEST'));
      }
      if (mine.filter(r => Date.parse(r.data.createdAt) > now - HOUR_MS).length >= MAX_REQUESTS_PER_HOUR) {
        return err(appError('RATE_LIMITED', { retryAfterMs: HOUR_MS }));
      }

      const requestId = ctx.ids.next();
      const nowIso = ctx.clock.iso();
      const replyMailboxes = options.ownMailboxes?.(ctx.tx).slice(0, 3) ?? [];
      const body = {
        requestId,
        listingId: input.listingId,
        listingCid: input.listingCid,
        requesterId: requester,
        quantity: input.quantity,
        ...(input.note ? { note: input.note } : {}),
        claimedAt: nowIso,
        ...(replyMailboxes.length ? { replyMailboxes: [...replyMailboxes] } : {}),
      };
      const sent = publishToPeer(ctx, requestId, GIVEAWAY_REQUEST_STATEMENT, body, view.giverId, view.mailboxes);
      if (!sent.ok) return sent;

      const saved = ctx.tx.repo(giveawayRequestRepo).put(requestId, {
        localRole: 'requester',
        listingId: input.listingId,
        listingCid: input.listingCid,
        giverId: view.giverId,
        requesterId: requester,
        ...(input.note ? { note: input.note } : {}),
        quantity: input.quantity,
        freshKey: false,
        claimedAt: nowIso,
        status: 'pending',
        requestCid: sent.value,
        peerMailboxes: [...view.mailboxes.slice(0, 3)],
        createdAt: nowIso,
        updatedAt: nowIso,
      }, { expectedRevision: 0 });
      if (!saved.ok) return saved;
      return ok({ requestId, requestCid: sent.value, syncState: 'prepared' as const });
    },
  });

  const receive = defineCommand({
    name: 'bazaar.giveaway_request.receive',
    module: 'F01.S02.M03',
    capability: 'bazaar.giveaway_request.receive',
    idempotent: true,
    input: z.strictObject({
      envelope: z.unknown(),
      provenance: z.strictObject({
        syncBatchId: z.string().min(1).max(200),
        receivedAt: timestamp(),
        relayId: z.string().min(1).max(253).optional(),
      }),
    }),
    async handler(ctx, input) {
      const giver = me(ctx);
      if (!giver) return err(appError('FORBIDDEN'));
      const parsedEnv = storedStatementEnvelopeSchema.safeParse(input.envelope);
      if (!parsedEnv.success) return err(appError('VALIDATION_FAILED'));
      const envelope: StoredStatementEnvelope = parsedEnv.data;

      if (envelope.type !== GIVEAWAY_REQUEST_STATEMENT && envelope.type !== GIVEAWAY_WITHDRAWAL_STATEMENT) {
        return err(appError('VALIDATION_FAILED'));
      }
      if (isBlocked(giver, envelope.author)) {
        return ok({ accepted: false });
      }
      if (!options.verifyStatement) return err(appError('DEPENDENCY_UNAVAILABLE'));
      let verified: VerifiedStatement | undefined;
      try { verified = await options.verifyStatement(structuredClone(input.envelope)); } catch { verified = undefined; }
      const nowIso = ctx.clock.iso();
      if (!verified || verified.cid !== envelope.cid || verified.author !== envelope.author || verified.type !== envelope.type || !signerIsAuthor(envelope)) {
        ctx.tx.repo(giveawayQuarantineRepo).put(ctx.ids.next(), { cid: envelope.cid, reason: 'signature_invalid', at: nowIso }, { expectedRevision: 0 });
        return ok({ accepted: false, quarantineReason: 'signature_invalid' as const });
      }
      if (ctx.tx.repo(giveawayStatementRepo).get(envelope.cid)) {
        return ok({ accepted: false, quarantineReason: 'duplicate' as const });
      }

      if (envelope.type === GIVEAWAY_WITHDRAWAL_STATEMENT) {
        const parsed = withdrawalStatementSchema.safeParse(envelope.payload);
        if (!parsed.success) return err(appError('VALIDATION_FAILED'));
        const row = ctx.tx.repo(giveawayRequestRepo).get(parsed.data.requestId);
        if (!row || row.data.localRole !== 'giver' || row.data.giverId !== giver) {
          ctx.tx.repo(giveawayQuarantineRepo).put(ctx.ids.next(), { cid: envelope.cid, reason: 'unknown_request', at: nowIso }, { expectedRevision: 0 });
          return ok({ accepted: false, quarantineReason: 'unknown_request' as const });
        }
        if (row.data.requesterId !== envelope.author) {
          ctx.tx.repo(giveawayQuarantineRepo).put(ctx.ids.next(), { cid: envelope.cid, reason: 'role_mismatch', at: nowIso }, { expectedRevision: 0 });
          return ok({ accepted: false, quarantineReason: 'role_mismatch' as const });
        }
        if (row.data.requestCid !== parsed.data.requestCid || row.data.listingId !== parsed.data.listingId) {
          ctx.tx.repo(giveawayQuarantineRepo).put(ctx.ids.next(), { cid: envelope.cid, reason: 'binding_mismatch', at: nowIso }, { expectedRevision: 0 });
          return ok({ accepted: false, quarantineReason: 'binding_mismatch' as const });
        }
        ctx.tx.repo(giveawayStatementRepo).put(envelope.cid, { requestId: uuidv7().parse(row.id), envelope }, { expectedRevision: 0 });
        if (row.data.status === 'pending' || row.data.status === 'selected') {
          const released = releaseGiveawayHold(ctx, row.data.holdId);
          if (!released.ok) return released;
          const saved = ctx.tx.repo(giveawayRequestRepo).put(row.id, { ...row.data, status: 'withdrawn', updatedAt: nowIso }, { expectedRevision: row.revision });
          if (!saved.ok) return saved;
        }
        return ok({ requestId: row.id, accepted: true });
      }

      const parsed = requestStatementSchema.safeParse(envelope.payload);
      if (!parsed.success) return err(appError('VALIDATION_FAILED'));
      const stmt = parsed.data;
      if (stmt.requesterId !== envelope.author) {
        ctx.tx.repo(giveawayQuarantineRepo).put(ctx.ids.next(), { cid: envelope.cid, reason: 'role_mismatch', at: nowIso }, { expectedRevision: 0 });
        return ok({ accepted: false, quarantineReason: 'role_mismatch' as const });
      }
      if (stmt.requesterId === giver) return err(appError('BLOCKED_PARTY'));

      const listing = ctx.tx.repo(listingRepo).get(stmt.listingId);
      const terms = readGiveawayTermsForListing(ctx.tx, stmt.listingId);
      const now = ctx.clock.now();
      if (!listing || listing.data.ownerId !== giver || listing.data.kind !== 'giveaway' || listing.data.status !== 'published' || !terms) {
        return err(giveawayErrors.make('BAZAAR_GIVEAWAY_CLOSED'));
      }
      if (terms.data.closesAt && Date.parse(terms.data.closesAt) <= now) {
        return err(giveawayErrors.make('BAZAAR_GIVEAWAY_CLOSED'));
      }

      const onListing = queryAll(ctx.tx, giveawayRequestRepo, { listing: listing.id }).filter(r => r.data.localRole === 'giver');
      if (onListing.some(r => r.data.requesterId === stmt.requesterId && (r.data.status === 'pending' || r.data.status === 'selected'))) {
        return err(giveawayErrors.make('BAZAAR_GIVEAWAY_DUPLICATE_REQUEST'));
      }
      const pendingOnListing = onListing.filter(r => r.data.status === 'pending');
      if (pendingOnListing.length >= terms.data.queueLimit) {
        return err(giveawayErrors.make('BAZAAR_GIVEAWAY_CLOSED'));
      }

      // Per-giver anti-hoarding limits across all giveaways owned by this giver (V05, V06)
      const allGiverRequests = queryAll(ctx.tx, giveawayRequestRepo, { giver }).filter(r => r.data.localRole === 'giver');
      const fromRequester = allGiverRequests.filter(r => r.data.requesterId === stmt.requesterId);
      const freshKey = fromRequester.length === 0;
      const pendingByRequester = fromRequester.filter(r => r.data.status === 'pending').length;
      const uncollectedByRequester = fromRequester.filter(r => r.data.status === 'selected').length;
      const collected7d = fromRequester.filter(r => r.data.status === 'collected' && Date.parse(r.data.updatedAt) > now - 7 * DAY_MS).length;
      if (pendingByRequester >= terms.data.maxPendingPerRequester || uncollectedByRequester >= MAX_UNCOLLECTED_SELECTED || collected7d >= MAX_COLLECTED_7D) {
        return err(giveawayErrors.make('BAZAAR_GIVEAWAY_LIMIT'));
      }

      // Fresh-key share cap: at most 50% of queueLimit pending requests from never-seen keys (V11)
      if (freshKey) {
        const freshLimit = Math.floor((terms.data.queueLimit * terms.data.freshKeyShare) / 100);
        const currentFresh = pendingOnListing.filter(r => r.data.freshKey).length;
        if (currentFresh >= freshLimit) {
          return err(giveawayErrors.make('BAZAAR_GIVEAWAY_LIMIT'));
        }
      }

      // Tie group assignment: same syncBatchId or within 60 s of the most recent pending arrival share a tieGroup
      const maxSeq = onListing.reduce((max, r) => Math.max(max, r.data.receiptSeq ?? 0), 0);
      const receiptSeq = maxSeq + 1;
      const receivedMs = Date.parse(input.provenance.receivedAt);
      const latest = onListing.reduce<StoredRecord<GiveawayRequest> | undefined>(
        (best, r) => (!best || (r.data.receiptSeq ?? 0) > (best.data.receiptSeq ?? 0)) ? r : best,
        undefined,
      );
      const sameBatch = latest?.data.tieBatchId === input.provenance.syncBatchId;
      const withinWindow = latest?.data.receivedAt !== undefined && Math.abs(receivedMs - Date.parse(latest.data.receivedAt)) <= MINUTE_MS;
      const tieGroup = latest && (sameBatch || withinWindow)
        ? (latest.data.tieGroup ?? 1)
        : (latest?.data.tieGroup ?? 0) + 1;
      const drawRank = drawRandomRank(options.randomUint32);

      ctx.tx.repo(giveawayStatementRepo).put(envelope.cid, { requestId: stmt.requestId, envelope }, { expectedRevision: 0 });
      const saved = ctx.tx.repo(giveawayRequestRepo).put(stmt.requestId, {
        localRole: 'giver',
        listingId: stmt.listingId,
        ...(stmt.listingCid ? { listingCid: stmt.listingCid } : {}),
        giverId: giver,
        requesterId: stmt.requesterId,
        ...(stmt.note ? { note: stmt.note } : {}),
        quantity: stmt.quantity,
        receiptSeq,
        tieGroup,
        tieBatchId: input.provenance.syncBatchId,
        receivedAt: input.provenance.receivedAt,
        drawRank,
        freshKey,
        claimedAt: stmt.claimedAt,
        status: 'pending',
        requestCid: envelope.cid,
        ...(stmt.replyMailboxes ? { peerMailboxes: stmt.replyMailboxes } : {}),
        createdAt: nowIso,
        updatedAt: nowIso,
      }, { expectedRevision: 0 });
      if (!saved.ok) return saved;
      return ok({ requestId: saved.value.id, accepted: true, tieGroup });
    },
  });

  const receiveSelection = defineCommand({
    name: 'bazaar.giveaway_selection.receive',
    module: 'F01.S02.M03',
    capability: 'bazaar.giveaway_selection.receive',
    idempotent: true,
    input: z.strictObject({
      envelope: z.unknown(),
      provenance: z.unknown().optional(),
    }),
    async handler(ctx, input): Promise<Result<{
      readonly requestId?: string;
      readonly accepted: boolean;
      readonly status?: GiveawayRequest['status'];
      readonly quarantineReason?: 'signature_invalid' | 'signer_not_listing_author' | 'binding_mismatch' | 'unknown_request' | 'duplicate';
    }, AppError>> {
      const requester = me(ctx);
      if (!requester) return err(appError('FORBIDDEN'));
      const parsedEnv = storedStatementEnvelopeSchema.safeParse(input.envelope);
      if (!parsedEnv.success) return err(appError('VALIDATION_FAILED'));
      const envelope: StoredStatementEnvelope = parsedEnv.data;

      if (envelope.type !== GIVEAWAY_SELECTION_STATEMENT && envelope.type !== GIVEAWAY_DECISION_STATEMENT) {
        return err(appError('UNSUPPORTED_SCHEMA_VERSION'));
      }
      if (!options.verifyStatement) return err(appError('DEPENDENCY_UNAVAILABLE'));
      let verified: VerifiedStatement | undefined;
      try { verified = await options.verifyStatement(structuredClone(input.envelope)); } catch { verified = undefined; }
      const nowIso = ctx.clock.iso();
      if (!verified || verified.cid !== envelope.cid || verified.author !== envelope.author || verified.type !== envelope.type || !signerIsAuthor(envelope)) {
        ctx.tx.repo(giveawayQuarantineRepo).put(ctx.ids.next(), { cid: envelope.cid, reason: 'signature_invalid', at: nowIso }, { expectedRevision: 0 });
        return ok({ accepted: false, quarantineReason: 'signature_invalid' as const });
      }
      if (ctx.tx.repo(giveawayStatementRepo).get(envelope.cid)) {
        return ok({ accepted: false, quarantineReason: 'duplicate' as const });
      }

      const isSelection = envelope.type === GIVEAWAY_SELECTION_STATEMENT;
      const parsed = isSelection ? selectionStatementSchema.safeParse(envelope.payload) : decisionStatementSchema.safeParse(envelope.payload);
      if (!parsed.success) return err(appError('VALIDATION_FAILED'));
      const stmt = parsed.data;
      const row = ctx.tx.repo(giveawayRequestRepo).get(stmt.requestId);
      if (!row || row.data.localRole !== 'requester' || row.data.requesterId !== requester) {
        ctx.tx.repo(giveawayQuarantineRepo).put(ctx.ids.next(), { cid: envelope.cid, reason: 'unknown_request', at: nowIso }, { expectedRevision: 0 });
        return ok({ accepted: false, quarantineReason: 'unknown_request' as const });
      }
      const mirrorAuthor = options.mirrorView?.(ctx.tx, row.data.listingId, row.data.listingCid)?.giverId ?? row.data.giverId;
      if (envelope.author !== mirrorAuthor) {
        ctx.tx.repo(giveawayQuarantineRepo).put(ctx.ids.next(), { cid: envelope.cid, reason: 'signer_not_listing_author', at: nowIso }, { expectedRevision: 0 });
        return ok({ requestId: row.id, accepted: false, quarantineReason: 'signer_not_listing_author' as const });
      }
      if (stmt.requestCid !== row.data.requestCid || stmt.listingId !== row.data.listingId) {
        ctx.tx.repo(giveawayQuarantineRepo).put(ctx.ids.next(), { cid: envelope.cid, reason: 'binding_mismatch', at: nowIso }, { expectedRevision: 0 });
        return ok({ requestId: row.id, accepted: false, quarantineReason: 'binding_mismatch' as const });
      }
      if (row.data.status !== 'pending') return err(appError('CONFLICT_STATE'));

      ctx.tx.repo(giveawayStatementRepo).put(envelope.cid, { requestId: uuidv7().parse(row.id), envelope }, { expectedRevision: 0 });
      if (isSelection) {
        const sel = stmt as z.output<typeof selectionStatementSchema>;
        const status: GiveawayRequest['status'] = Date.parse(sel.selectedUntil) <= ctx.clock.now() ? 'expired' : 'selected';
        const saved = ctx.tx.repo(giveawayRequestRepo).put(row.id, {
          ...row.data,
          status,
          selectionCid: envelope.cid,
          selectedUntil: sel.selectedUntil,
          ...(sel.pickupNote ? { pickupNote: sel.pickupNote } : {}),
          updatedAt: nowIso,
        }, { expectedRevision: row.revision });
        return saved.ok ? ok({ requestId: row.id, accepted: true, status }) : saved;
      }

      const saved = ctx.tx.repo(giveawayRequestRepo).put(row.id, {
        ...row.data,
        status: 'declined',
        declineCid: envelope.cid,
        updatedAt: nowIso,
      }, { expectedRevision: row.revision });
      return saved.ok ? ok({ requestId: row.id, accepted: true, status: 'declined' as const }) : saved;
    },
  });

  const select = defineCommand({
    name: 'bazaar.giveaway_request.select',
    module: 'F01.S02.M03',
    capability: 'bazaar.giveaway_request.decide',
    idempotent: true,
    input: z.strictObject({
      requestId: uuidv7(),
      expectedRevision: z.int().min(1),
      confirmProposal: z.boolean().optional(),
    }),
    handler(ctx, input) {
      const giver = me(ctx);
      if (ctx.actor.kind !== 'user' || !giver) return err(appError('FORBIDDEN'));
      const row = ctx.tx.repo(giveawayRequestRepo).get(input.requestId);
      if (!row || row.data.localRole !== 'giver' || row.data.giverId !== giver) return err(appError('NOT_FOUND'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      if (row.data.status !== 'pending') return err(giveawayErrors.make('BAZAAR_GIVEAWAY_NOT_SELECTABLE'));
      const terms = readGiveawayTermsForListing(ctx.tx, row.data.listingId);
      if (!terms) return err(appError('CONFLICT_STATE'));

      if (terms.data.selectionMode === 'first_come') {
        if (input.confirmProposal !== true) return err(giveawayErrors.make('BAZAAR_GIVEAWAY_NOT_SELECTABLE'));
        const queue = queryAll(ctx.tx, giveawayRequestRepo, { listing: row.data.listingId })
          .filter(r => r.data.localRole === 'giver' && r.data.status === 'pending')
          .sort(compareQueueOrder);
        if (queue[0]?.id !== row.id) return err(giveawayErrors.make('BAZAAR_GIVEAWAY_NOT_SELECTABLE'));
      }

      const selectedUntil = new Date(ctx.clock.now() + SELECTION_TTL_MS).toISOString();
      const held = takeGiveawayHold(ctx, row.data.listingId, giver, row.id, row.data.quantity, selectedUntil);
      if (!held.ok) return held;

      const sent = publishToPeer(
        ctx,
        row.id,
        GIVEAWAY_SELECTION_STATEMENT,
        {
          requestId: row.id,
          requestCid: row.data.requestCid,
          listingId: row.data.listingId,
          quantity: row.data.quantity,
          selectedUntil,
          ...(terms.data.pickupNote ? { pickupNote: terms.data.pickupNote } : {}),
        },
        row.data.requesterId,
        row.data.peerMailboxes,
      );
      if (!sent.ok) return sent;

      const saved = ctx.tx.repo(giveawayRequestRepo).put(row.id, {
        ...row.data,
        status: 'selected',
        holdId: uuidv7().parse(held.value),
        selectedUntil,
        selectionCid: sent.value,
        updatedAt: ctx.clock.iso(),
      }, { expectedRevision: input.expectedRevision });
      if (!saved.ok) return saved;

      ctx.emit(giveawayRecipientSelectedEvent, {
        aggregate: { type: 'giveaway_request', id: row.id },
        revision: saved.value.revision,
        payload: {
          listingId: row.data.listingId,
          requestId: input.requestId,
          giverId: giver,
          recipientId: row.data.requesterId,
          quantity: row.data.quantity,
          holdId: uuidv7().parse(held.value),
          selectedUntil,
          selectionMode: terms.data.selectionMode,
        },
      });
      return ok({ requestId: row.id, revision: saved.value.revision, holdId: held.value, selectedUntil, selectionCid: sent.value });
    },
  });

  const decline = defineCommand({
    name: 'bazaar.giveaway_request.decline',
    module: 'F01.S02.M03',
    capability: 'bazaar.giveaway_request.decide',
    idempotent: true,
    input: z.strictObject({ requestId: uuidv7(), expectedRevision: z.int().min(1) }),
    handler(ctx, input) {
      const giver = me(ctx);
      if (ctx.actor.kind !== 'user' || !giver) return err(appError('FORBIDDEN'));
      const row = ctx.tx.repo(giveawayRequestRepo).get(input.requestId);
      if (!row || row.data.localRole !== 'giver' || row.data.giverId !== giver) return err(appError('NOT_FOUND'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      if (row.data.status !== 'pending') return err(appError('CONFLICT_STATE'));

      const sent = publishToPeer(
        ctx,
        row.id,
        GIVEAWAY_DECISION_STATEMENT,
        { requestId: row.id, requestCid: row.data.requestCid, listingId: row.data.listingId, reason: 'declined' },
        row.data.requesterId,
        row.data.peerMailboxes,
      );
      if (!sent.ok) return sent;

      const saved = ctx.tx.repo(giveawayRequestRepo).put(row.id, {
        ...row.data,
        status: 'declined',
        declineCid: sent.value,
        updatedAt: ctx.clock.iso(),
      }, { expectedRevision: input.expectedRevision });
      return saved.ok ? ok({ requestId: row.id, revision: saved.value.revision }) : saved;
    },
  });

  const withdraw = defineCommand({
    name: 'bazaar.giveaway_request.withdraw',
    module: 'F01.S02.M03',
    capability: 'bazaar.giveaway_request.create',
    idempotent: true,
    input: z.strictObject({ requestId: uuidv7() }),
    handler(ctx, input) {
      const requester = me(ctx);
      if (ctx.actor.kind !== 'user' || !requester) return err(appError('FORBIDDEN'));
      const row = ctx.tx.repo(giveawayRequestRepo).get(input.requestId);
      if (!row || row.data.localRole !== 'requester' || row.data.requesterId !== requester) return err(appError('NOT_FOUND'));
      if (row.data.status !== 'pending' && row.data.status !== 'selected') return err(appError('CONFLICT_STATE'));

      const sent = publishToPeer(
        ctx,
        row.id,
        GIVEAWAY_WITHDRAWAL_STATEMENT,
        { requestId: row.id, requestCid: row.data.requestCid, listingId: row.data.listingId },
        row.data.giverId,
        row.data.peerMailboxes,
      );
      if (!sent.ok) return sent;

      const saved = ctx.tx.repo(giveawayRequestRepo).put(row.id, {
        ...row.data,
        status: 'withdrawn',
        updatedAt: ctx.clock.iso(),
      }, { expectedRevision: row.revision });
      return saved.ok ? ok({ requestId: row.id, syncState: 'prepared' as const }) : saved;
    },
  });

  const confirmCollected = defineCommand({
    name: 'bazaar.giveaway_request.confirm_collected',
    module: 'F01.S02.M03',
    capability: 'bazaar.giveaway_request.decide',
    idempotent: true,
    input: z.strictObject({ requestId: uuidv7(), expectedRevision: z.int().min(1) }),
    handler(ctx, input) {
      const actorDid = me(ctx);
      if (ctx.actor.kind !== 'user' || !actorDid) return err(appError('FORBIDDEN'));
      const row = ctx.tx.repo(giveawayRequestRepo).get(input.requestId);
      if (!row) return err(appError('NOT_FOUND'));
      const isGiver = row.data.localRole === 'giver' && row.data.giverId === actorDid;
      const isRequester = row.data.localRole === 'requester' && row.data.requesterId === actorDid;
      if (!isGiver && !isRequester) return err(appError('NOT_FOUND'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      if (row.data.status !== 'selected') return err(appError('CONFLICT_STATE'));
      if (row.data.selectedUntil && Date.parse(row.data.selectedUntil) <= ctx.clock.now()) {
        return err(appError('EXPIRED'));
      }
      if (isGiver) {
        const converted = convertGiveawayHold(ctx, row.data.holdId);
        if (!converted.ok) return converted;
      }
      const saved = ctx.tx.repo(giveawayRequestRepo).put(row.id, {
        ...row.data,
        status: 'collected',
        updatedAt: ctx.clock.iso(),
      }, { expectedRevision: input.expectedRevision });
      return saved.ok ? ok({ requestId: row.id, revision: saved.value.revision, status: 'collected' as const }) : saved;
    },
  });

  const listForListing = defineQuery({
    name: 'bazaar.giveaway_request.list_for_listing',
    module: 'F01.S02.M03',
    capability: 'bazaar.giveaway_request.read_as_giver',
    input: z.strictObject({
      listingId: uuidv7(),
      status: giveawayRequestStatusSchema.optional(),
      cursor: z.string().regex(/^\d{1,9}$/).optional(),
      limit: z.int().min(1).max(50).default(50),
    }),
    handler(ctx, input) {
      const giver = me(ctx);
      if (ctx.actor.kind !== 'user' || !giver) return err(appError('FORBIDDEN'));
      const listing = ctx.tx.repo(listingRepo).get(input.listingId);
      if (!listing || listing.data.ownerId !== giver) return err(appError('NOT_FOUND'));
      const all = queryAll(ctx.tx, giveawayRequestRepo, { listing: input.listingId })
        .filter(r => r.data.localRole === 'giver' && r.data.giverId === giver)
        .sort(compareQueueOrder);
      const terms = readGiveawayTermsForListing(ctx.tx, input.listingId);
      const proposedNext = terms?.data.selectionMode === 'first_come'
        ? all.find(r => r.data.status === 'pending')
        : undefined;
      const filtered = input.status ? all.filter(r => r.data.status === input.status) : all;
      const from = Number(input.cursor ?? 0);
      const items = filtered.slice(from, from + input.limit);
      return ok({
        items,
        ...(proposedNext ? { proposedNext } : {}),
        ...(from + input.limit < filtered.length ? { nextCursor: String(from + input.limit) } : {}),
      });
    },
  });

  const listMine = defineQuery({
    name: 'bazaar.giveaway_request.list_mine',
    module: 'F01.S02.M03',
    capability: 'bazaar.giveaway_request.read_own',
    input: z.strictObject({
      status: giveawayRequestStatusSchema.optional(),
      cursor: z.string().regex(/^\d{1,9}$/).optional(),
      limit: z.int().min(1).max(50).default(50),
    }),
    handler(ctx, input) {
      const requester = me(ctx);
      if (ctx.actor.kind !== 'user' || !requester) return err(appError('FORBIDDEN'));
      const rows = queryAll(ctx.tx, giveawayRequestRepo, { requester })
        .filter(r => r.data.localRole === 'requester' && (!input.status || r.data.status === input.status))
        .sort((a, b) => Date.parse(b.data.createdAt) - Date.parse(a.data.createdAt) || b.id.localeCompare(a.id));
      const from = Number(input.cursor ?? 0);
      const items = rows.slice(from, from + input.limit);
      return ok({ items, ...(from + input.limit < rows.length ? { nextCursor: String(from + input.limit) } : {}) });
    },
  });

  const onListingEnded = defineSubscriber({
    name: 'bazaar.giveaway.listing_ended',
    module: 'F01.S02.M03',
    events: [listingUnpublishedView, listingExpiredView, listingClosedView],
    handler(ctx, event) {
      const rows = queryAll(ctx.tx, giveawayRequestRepo, { listing: event.payload.listingId })
        .filter(r => r.data.localRole === 'giver' && r.data.status === 'pending');
      for (const row of rows) {
        const saved = ctx.tx.repo(giveawayRequestRepo).put(row.id, { ...row.data, status: 'expired', updatedAt: ctx.clock.iso() }, { expectedRevision: row.revision });
        if (!saved.ok) return saved;
      }
      return ok(undefined);
    },
  });

  const onBlockAdded = defineSubscriber({
    name: 'bazaar.giveaway.block_added',
    module: 'F01.S02.M03',
    events: [blockAddedView],
    handler(ctx, event) {
      const { blockerDid, blockedDid } = event.payload;
      const localCtx: CommandContext = { ...ctx, actor: { kind: 'system', id: 'bazaar.giveaway', roles: ['system'] }, commandId: ctx.causationId, expectedRevision: undefined };
      const pending = queryAll(ctx.tx, giveawayRequestRepo, { status: 'pending' });
      for (const row of pending) {
        const match = (row.data.giverId === blockerDid && row.data.requesterId === blockedDid)
          || (row.data.requesterId === blockerDid && row.data.giverId === blockedDid);
        if (!match) continue;
        const released = releaseGiveawayHold(localCtx, row.data.holdId);
        if (!released.ok) return released;
        const saved = ctx.tx.repo(giveawayRequestRepo).put(row.id, { ...row.data, status: 'declined', updatedAt: ctx.clock.iso() }, { expectedRevision: row.revision });
        if (!saved.ok) return saved;
      }
      return ok(undefined);
    },
  });

  const onTombstone = defineSubscriber({
    name: 'bazaar.giveaway.tombstone_applied',
    module: 'F01.S02.M03',
    events: [tombstoneAppliedView],
    handler(ctx, event) {
      if (event.payload.issuerKind !== 'author' || !event.payload.targetCid) return ok(undefined);
      const pending = queryAll(ctx.tx, giveawayRequestRepo, { status: 'pending' })
        .filter(r => r.data.localRole === 'requester' && r.data.listingCid === event.payload.targetCid);
      for (const row of pending) {
        const saved = ctx.tx.repo(giveawayRequestRepo).put(row.id, { ...row.data, status: 'expired', updatedAt: ctx.clock.iso() }, { expectedRevision: row.revision });
        if (!saved.ok) return saved;
      }
      return ok(undefined);
    },
  });

  const subscribers = [onListingEnded, onBlockAdded, onTombstone] as const;
  return {
    defineTerms, request, receive, receiveSelection, select, decline, withdraw, confirmCollected,
    listForListing, listMine, subscribers,
    all: [
      defineTerms, request, receive, receiveSelection, select, decline, withdraw, confirmCollected,
      listForListing, listMine, ...subscribers,
    ] as const,
  };
}

for (const [schema, shape, cls] of [
  [GIVEAWAY_TERMS_SCHEMA, giveawayTermsSchema, 'P3'],
  [GIVEAWAY_REQUEST_RECORD_SCHEMA, giveawayRequestSchema, 'P2'],
] as const) {
  const map: classification.ClassificationMap = {
    schema,
    fields: Object.fromEntries(classification.fieldPathsOfZod(shape).map((path) => [path, { class: cls }])),
  };
  try { classification.registerClassification(map); } catch { /* already registered */ }
}
