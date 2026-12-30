// F01.S04.M01 Purchase offers. Domain layer only: every external authority arrives through PricingPorts.
import {
  appError, defineCommand, defineEvent, defineQuery, defineSubscriber, err, ok, quarantiningIntake, receivedFrom, uuidv7, z,
  type AppError, type CommandContext, type Result, type StoredRecord,
} from '@classrup/kernel';
import { deriveDealId, type StoredStatementEnvelope } from '@classrup/commerce';
import { consentRepo } from '@classrup/comms';
import { publicListingSchema } from '@classrup/discovery';
import { encodeBase64url } from '@classrup/security';
import { completeSale, inventoryHoldRepo, listingRepo, placeSaleHold, publicationRepo, releaseSubjectReservations } from '../../listings/index.ts';
import {
  amountSchema, cidSchema, DAY_MS, DECISION_STATEMENT, decisionStatementSchema, HOUR_MS, lifetimeSchema, noteSchema,
  OFFER_CONSENT_KEY, OFFER_STATEMENT, offerAcceptedEvent, offerErrors, offerExpiredEvent, offerIntakeQuarantineRepo, offerMadeEvent, offerRejectedEvent, offerRepo,
  offerStatementSchema, offerStatusSchema, offerWithdrawnEvent, RESERVATION_STATEMENT, WITHDRAWAL_STATEMENT,
  withdrawalStatementSchema, type DecisionReason, type Offer, type OfferReason,
} from './schema.ts';
import type { PricingPorts } from './ports.ts';
import { offerDealTerms, type OfferContextTerms } from './terms.ts';
import { allRows, listingTerms, pricingKit, subjectHashOf, termsDiffer, type Inbound } from './shared.ts';

export * from './schema.ts';
export * from './ports.ts';
export * from './terms.ts';
export * from './shared.ts';
export * from './privacy.ts';

export type OfferOptions = PricingPorts & { readonly contextTerms: OfferContextTerms };

const MAX_OPEN_PER_LISTING = 50;
const RATE_PER_HOUR = 20;
const GRACE_MS = DAY_MS;
const DEAL_DAYS = 7;

/** Intake refusals that leave a CAP-8 record; transient failures (dependencies, a stale revision) do not. */
const REFUSED_INTAKE: readonly AppError['code'][] = ['VALIDATION_FAILED', 'UNSUPPORTED_SCHEMA_VERSION', 'CONFLICT_STATE', 'RATE_LIMITED', 'EXPIRED',
  'BAZAAR_LISTING_NOT_OFFERABLE', 'BAZAAR_OFFER_CURRENCY_NOT_ACCEPTED', 'BAZAAR_OFFER_SELF', 'BAZAAR_OFFER_DUPLICATE'];

export const listingEditedView = defineEvent('bazaar.listing.edited', 1, 'P1', z.object({ listingId: z.string().max(512), material: z.boolean() }));
export const listingChangedView = defineEvent('bazaar.listing.changed', 1, 'P3', z.object({ listingId: z.string().max(512), action: z.string().max(256) }));
export const inventoryChangedView = defineEvent('bazaar.inventory.changed', 1, 'P2', z.object({ listingId: z.string().max(512), state: z.string().max(64) }));
export const inventoryConflictView = defineEvent('bazaar.inventory.conflict_detected', 1, 'P2', z.object({ holdIds: z.array(z.string().max(512)).max(50).optional() }));
export const blockAddedView = defineEvent('identity.block.added', 1, 'P3', z.object({ blockerDid: z.string().max(512), blockedDid: z.string().max(512) }));
export const recordAcceptedView = defineEvent('federation.record.accepted', 1, 'P2', z.object({ cid: z.string().max(512), type: z.string().max(256), author: z.string().max(512) }));
export const tombstoneAppliedView = defineEvent('federation.tombstone.applied', 1, 'P0', z.object({ targetCid: z.string().max(512).optional(), issuerKind: z.string().max(64) }));
export const consentReceivedView = defineEvent('comms.consent.received', 1, 'P2', z.object({ consentId: z.string().max(512), subjectType: z.string().max(256), subjectRef: z.string().max(512) }));
export const conflictDetectedView = defineEvent('federation.conflict.detected', 1, 'P2', z.object({ freezeScope: z.union([z.string().max(1024), z.array(z.string().max(1024)).max(10_000)]) }));
export const conflictResolvedView = defineEvent('federation.conflict.resolved', 1, 'P2', z.object({ freezeScope: z.union([z.string().max(1024), z.array(z.string().max(1024)).max(10_000)]), decision: z.string().max(256) }));
export const dealCancelledView = defineEvent('commerce.deal.cancelled', 1, 'P2', z.object({ dealId: z.string().max(128) }));
export const dealCompletedView = defineEvent('commerce.deal.completed', 1, 'P2', z.object({ dealId: z.string().max(128) }));

/** Ids named by a freeze scope such as consent:bazaar_offer:<id>. */
export function frozenIds(scope: string | readonly string[], subjectType: string): string[] {
  const prefix = `consent:${subjectType}:`;
  return (typeof scope === 'string' ? [scope] : scope).filter((entry) => entry.startsWith(prefix)).map((entry) => entry.slice(prefix.length));
}

const makeFields = {
  listingCid: cidSchema, amount: amountSchema, note: noteSchema.optional(), expiresInMs: lifetimeSchema,
};
const decideInput = z.strictObject({ offerId: uuidv7(), expectedRevision: z.int().min(1) });

export function offerDefinitions(options: OfferOptions) {
  const kit = pricingKit(options);
  const { me, isLocal, asLocal, guard, publish, remember, quarantine } = kit;
  const subject = (offerId: string) => `consent:bazaar_offer:${offerId}`;
  const byListing = (ctx: CommandContext, listingId: string) => allRows((cursor) =>
    ctx.tx.repo(offerRepo).query({ where: { listing: listingId }, limit: 500, ...(cursor ? { cursor } : {}) }));
  const toCounterparty = (offer: Offer) => ({ did: offer.localRole === 'buyer' ? offer.sellerId : offer.buyerId, mailboxes: offer.peerMailboxes });
  const eventBase = (row: StoredRecord<Offer>) => ({ offerId: uuidv7().parse(row.id), listingId: row.data.listingId, buyerId: row.data.buyerId, sellerId: row.data.sellerId });
  const eventMeta = (row: StoredRecord<Offer>) => ({ aggregate: { type: 'offer', id: row.id }, revision: row.revision });
  const terms = (row: StoredRecord<Offer>) => ({ quantity: row.data.quantity, amount: row.data.amount, ...(row.data.variantId ? { variantId: row.data.variantId } : {}) });

  function save(ctx: CommandContext, row: StoredRecord<Offer>, patch: Partial<Offer>) {
    return ctx.tx.repo(offerRepo).put(row.id, { ...row.data, ...patch, updatedAt: ctx.clock.iso() }, { expectedRevision: row.revision });
  }

  /** Every terminal transition goes through here so the matching event is emitted in the same transaction. */
  function end(ctx: CommandContext, row: StoredRecord<Offer>, status: 'rejected' | 'withdrawn' | 'expired', reason: OfferReason, patch: Partial<Offer> = {}): Result<StoredRecord<Offer>, AppError> {
    const saved = save(ctx, row, { ...patch, status, decisionReason: reason });
    if (!saved.ok || reason === 'below_minimum') return saved;
    const next = saved.value;
    const extra = { ...eventBase(next), localRole: next.data.localRole };
    const deal = next.data.dealId ? { dealId: next.data.dealId } : {};
    if (status === 'rejected') ctx.emit(offerRejectedEvent, { ...eventMeta(next), payload: { ...extra, reason } });
    else if (status === 'withdrawn') ctx.emit(offerWithdrawnEvent, { ...eventMeta(next), payload: { ...extra, ...deal, reason: reason === 'blocked' ? 'blocked' : 'buyer_withdrew' } });
    else ctx.emit(offerExpiredEvent, { ...eventMeta(next), payload: { ...extra, ...deal, reason } });
    return saved;
  }

  /** Signed seller-side close (PS-011-03.R07). */
  function decision(ctx: CommandContext, row: StoredRecord<Offer>, outcome: 'rejected' | 'expired', reason: DecisionReason) {
    const sent = publish(ctx.tx, row.id, DECISION_STATEMENT, { offerId: row.id, offerCid: row.data.offerCid, outcome, reason },
      row.data.streamId, toCounterparty(row.data));
    return sent.ok ? ok(sent.value.cid) : sent;
  }

  function decideAndEnd(ctx: CommandContext, row: StoredRecord<Offer>, status: 'rejected' | 'expired', reason: DecisionReason, local: OfferReason = reason) {
    const sent = decision(ctx, row, status, reason);
    return sent.ok ? end(ctx, row, status, local, { decisionCid: sent.value }) : sent;
  }

  /**
   * Closes the seller's open offers on a listing. Hidden below-minimum offers still inside their lifetime get the same
   * statement, so a probe cannot tell them from unanswered offers (PS-011-07 T06).
   */
  function endOpenOffers(ctx: CommandContext, listingId: string, reason: 'listing_unavailable' | 'superseded', exceptId?: string): Result<void, AppError> {
    for (const row of byListing(ctx, listingId)) {
      const offer = row.data;
      if (offer.localRole !== 'seller' || row.id === exceptId) continue;
      if (offer.status === 'made') {
        const closed = decideAndEnd(ctx, row, 'expired', reason);
        if (!closed.ok) return closed;
      } else if (offer.decisionReason === 'below_minimum' && !offer.decisionCid && Date.parse(offer.expiresAt) > ctx.clock.now()) {
        const sent = decision(ctx, row, 'expired', reason);
        if (!sent.ok) return sent;
        const saved = save(ctx, row, { decisionCid: sent.value });
        if (!saved.ok) return saved;
      }
    }
    return ok(undefined);
  }

  function own(ctx: CommandContext, offerId: string, localRole: Offer['localRole']): Result<StoredRecord<Offer>, AppError> {
    const row = ctx.tx.repo(offerRepo).get(offerId);
    return row && isLocal(ctx) && row.data.localRole === localRole && !row.data.hiddenFromSeller
      && (localRole === 'buyer' ? row.data.buyerId : row.data.sellerId) === me() ? ok(row) : err(appError('NOT_FOUND'));
  }

  /** State before revision: a competing tab learns that the offer is closed, not merely that it is stale. */
  function open(ctx: CommandContext, input: { offerId: string; expectedRevision: number }, localRole: Offer['localRole']) {
    const found = own(ctx, input.offerId, localRole);
    if (!found.ok) return found;
    if (found.value.data.status !== 'made') return err(appError('CONFLICT_STATE'));
    if (found.value.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: found.value.revision } }));
    const clear = guard(ctx.tx, subject(input.offerId));
    return clear.ok ? found : clear;
  }

  async function makeOffer(ctx: CommandContext, input: {
    listingId: Offer['listingId']; listingCid: string; listingEnvelope?: unknown; relayId?: string | undefined; variantId?: string | undefined;
    quantity: number; amount: Offer['amount']; note?: string | undefined; expiresInMs: number;
  }) {
    const buyer = me();
    let view = options.listingView(ctx.tx, input.listingId, { listingCid: input.listingCid });
    if (view?.listingCid !== input.listingCid && input.listingEnvelope !== undefined && input.relayId) {
      const imported = await options.importListing?.(ctx, input.listingEnvelope, input.relayId);
      if (!imported?.ok || imported.value.cid !== input.listingCid) return err(offerErrors.make('BAZAAR_LISTING_NOT_OFFERABLE'));
      view = options.listingView(ctx.tx, input.listingId, { listingCid: input.listingCid });
    }
    if (!view || view.listingCid !== input.listingCid || view.kind !== 'sell' || view.tombstoned || !(Date.parse(view.expiresAt) > ctx.clock.now())) {
      return err(offerErrors.make('BAZAAR_LISTING_NOT_OFFERABLE'));
    }
    if (view.sellerId === buyer) return err(offerErrors.make('BAZAAR_OFFER_SELF'));
    if (options.blocks.isBlockedEither(buyer, view.sellerId)) return err(appError('BLOCKED_PARTY'));
    if (!kit.withinLimit(input.amount)) return err(appError('VALIDATION_FAILED'));
    if (!view.acceptedCurrencies.includes(input.amount.currency)) return err(offerErrors.make('BAZAAR_OFFER_CURRENCY_NOT_ACCEPTED'));
    // Listings are single-item without variants, so one unit is all that can be in stock.
    if (input.variantId || input.quantity !== 1 || !view.inStock) return err(appError('VALIDATION_FAILED'));
    const mine = allRows((cursor) => ctx.tx.repo(offerRepo).query({ where: { buyer }, limit: 500, ...(cursor ? { cursor } : {}) }));
    if (mine.some((row) => row.data.status === 'made' && row.data.listingId === input.listingId && row.data.sellerId === view.sellerId)) return err(offerErrors.make('BAZAAR_OFFER_DUPLICATE'));
    if (mine.filter((row) => Date.parse(row.data.createdAt) > ctx.clock.now() - HOUR_MS).length >= RATE_PER_HOUR) return err(appError('RATE_LIMITED', { retryAfterMs: HOUR_MS }));
    const replyMailboxes = options.ownMailboxes(ctx.tx).slice(0, 3);
    const peerMailboxes = view.mailboxes.slice(0, 3);
    if (!replyMailboxes.length || !peerMailboxes.length) return err(appError('DEPENDENCY_UNAVAILABLE'));

    const offerId = ctx.ids.next();
    const streamId = `thr:${encodeBase64url(crypto.getRandomValues(new Uint8Array(16)))}`;
    const expiresAt = new Date(ctx.clock.now() + input.expiresInMs).toISOString();
    const note = input.note ? { note: input.note } : {};
    const sent = publish(ctx.tx, offerId, OFFER_STATEMENT, { offerId, listingId: input.listingId, listingCid: input.listingCid,
      listingRevision: view.revision, quantity: input.quantity, amount: input.amount, expiresAt, ...note, streamId, replyMailboxes: [...replyMailboxes] },
    streamId, { did: view.sellerId, mailboxes: peerMailboxes });
    if (!sent.ok) return sent;
    const asset = view.assets?.[input.amount.currency];
    const now = ctx.clock.iso();
    const saved = ctx.tx.repo(offerRepo).put(offerId, {
      localRole: 'buyer', listingId: input.listingId, listingCid: input.listingCid, buyerId: buyer, sellerId: view.sellerId,
      quantity: input.quantity, amount: input.amount, ...note, expiresAt, status: 'made', hiddenFromSeller: false,
      listingRevisionAtOffer: view.revision, listingTerms: listingTerms(view), listingChangedSinceOffer: false, listingUnavailable: false,
      offerCid: sent.value.cid, subjectHash: await subjectHashOf(sent.value), streamId,
      paymentMethods: [...view.paymentMethods], ...(asset ? { asset } : {}),
      replyMailboxes: [...replyMailboxes], peerMailboxes: [...peerMailboxes], createdAt: now, updatedAt: now,
    }, { expectedRevision: 0 });
    if (!saved.ok) return saved;
    ctx.emit(offerMadeEvent, { ...eventMeta(saved.value), payload: { ...eventBase(saved.value), ...terms(saved.value), expiresAt, localRole: 'buyer' } });
    return ok({ offerId: saved.value.id, revision: saved.value.revision, expiresAt, offerCid: sent.value.cid, syncState: 'prepared' as const });
  }

  function withdrawOffer(ctx: CommandContext, row: StoredRecord<Offer>, reason: 'buyer_withdrew' | 'blocked') {
    const sent = publish(ctx.tx, row.id, WITHDRAWAL_STATEMENT, { offerId: row.id, offerCid: row.data.offerCid, reason: 'buyer_withdrew' },
      row.data.streamId, toCounterparty(row.data));
    if (!sent.ok) return sent;
    const saved = end(ctx, row, 'withdrawn', reason, { withdrawalCid: sent.value.cid });
    return saved.ok ? ok({ offerId: row.id, revision: saved.value.revision, withdrawalCid: sent.value.cid, syncState: 'prepared' as const }) : saved;
  }

  const make = defineCommand({ name: 'bazaar.offer.make', module: 'F01.S04.M01', capability: 'bazaar.offer.make', idempotent: true,
    input: z.strictObject({ ...makeFields, listingId: uuidv7(), listingEnvelope: z.unknown().optional(), relayId: z.string().min(1).max(253).optional(),
      variantId: uuidv7().optional(), quantity: z.int().min(1).max(100).default(1) })
      .refine((input) => (input.listingEnvelope === undefined) === (input.relayId === undefined), { path: ['relayId'], message: 'listingEnvelope and relayId go together.' }),
    async handler(ctx, input) { return isLocal(ctx) ? makeOffer(ctx, input) : err(appError('FORBIDDEN')); } });

  /** The buyer re-commits to a materially changed listing: the old offer is withdrawn and a new one made atomically. */
  const reconfirm = defineCommand({ name: 'bazaar.offer.reconfirm', module: 'F01.S04.M01', capability: 'bazaar.offer.make', idempotent: true,
    input: z.strictObject({ ...makeFields, amount: amountSchema.optional(), offerId: uuidv7(), expectedRevision: z.int().min(1) }),
    async handler(ctx, input) {
      const found = open(ctx, input, 'buyer');
      if (!found.ok) return found;
      const offer = found.value.data;
      const view = options.listingView(ctx.tx, offer.listingId, { listingCid: input.listingCid });
      if (!view || view.sellerId !== offer.sellerId || view.listingCid !== input.listingCid || !termsDiffer(offer.listingTerms, listingTerms(view))) return err(appError('CONFLICT_STATE'));
      const withdrawn = withdrawOffer(ctx, found.value, 'buyer_withdrew');
      if (!withdrawn.ok) return withdrawn;
      return makeOffer(ctx, { listingId: offer.listingId, listingCid: input.listingCid, quantity: offer.quantity, amount: input.amount ?? offer.amount,
        note: input.note ?? offer.note, expiresInMs: input.expiresInMs });
    } });

  const withdraw = defineCommand({ name: 'bazaar.offer.withdraw', module: 'F01.S04.M01', capability: 'bazaar.offer.withdraw', idempotent: true, input: decideInput,
    handler(ctx, input) {
      const found = open(ctx, input, 'buyer');
      return found.ok ? withdrawOffer(ctx, found.value, 'buyer_withdrew') : found;
    } });

  async function receiveOffer(ctx: CommandContext, envelope: StoredStatementEnvelope): Promise<Result<Inbound, AppError>> {
    const parsed = offerStatementSchema.safeParse(envelope.payload);
    if (!parsed.success) return err(appError('VALIDATION_FAILED'));
    const statement = parsed.data;
    const seller = me();
    const buyer = envelope.author;
    // N7: statements from a blocked party are dropped without any trace the sender could observe.
    if (options.blocks.isBlockedEither(seller, buyer)) return ok({ accepted: false });
    const listing = ctx.tx.repo(listingRepo).get(statement.listingId);
    if (!listing || listing.data.ownerId !== seller || ctx.tx.repo(offerRepo).get(statement.offerId)) return quarantine(ctx, 'binding_mismatch', envelope.cid);
    if (buyer === seller) return err(offerErrors.make('BAZAAR_OFFER_SELF'));
    const publication = ctx.tx.repo(publicationRepo).get(statement.listingCid);
    const projection = publication?.data.listingId === statement.listingId ? publicListingSchema.safeParse(publication.data.envelope['payload']) : undefined;
    const sell = options.sellTerms(ctx.tx, statement.listingId);
    const now = ctx.clock.now();
    if (!projection?.success || !sell || listing.data.kind !== 'sell' || listing.data.status !== 'published' || !(Date.parse(listing.data.expiresAt ?? '') > now)) {
      return err(offerErrors.make('BAZAAR_LISTING_NOT_OFFERABLE'));
    }
    if (projection.data.revision !== statement.listingRevision) return quarantine(ctx, 'binding_mismatch', envelope.cid);
    const { currency } = statement.amount;
    if (!kit.withinLimit(statement.amount)) return err(appError('VALIDATION_FAILED'));
    if (!sell.acceptedCurrencies.includes(currency)) return err(offerErrors.make('BAZAAR_OFFER_CURRENCY_NOT_ACCEPTED'));
    if (Date.parse(statement.expiresAt) <= now) return err(appError('EXPIRED'));
    if (Date.parse(statement.expiresAt) > now + 7 * DAY_MS + 600_000) return err(appError('VALIDATION_FAILED'));
    const held = allRows((cursor) => ctx.tx.repo(inventoryHoldRepo).query({ where: { listing: listing.id, state: 'active' }, limit: 500, ...(cursor ? { cursor } : {}) }))
      .some((hold) => Date.parse(hold.data.expiresAt) > now);
    if (statement.variantId || statement.quantity !== 1 || listing.data.onHand !== 1 || held) return err(appError('VALIDATION_FAILED'));
    const clear = guard(ctx.tx, subject(statement.offerId));
    if (!clear.ok) return clear;

    const onListing = byListing(ctx, listing.id).filter((row) => row.data.localRole === 'seller');
    if (onListing.some((row) => row.data.status === 'made' && row.data.buyerId === buyer)) return err(offerErrors.make('BAZAAR_OFFER_DUPLICATE'));
    // V15: keys this vault first saw within the last hour share one per-listing hourly allowance.
    const known = (did: string) => allRows((cursor) => ctx.tx.repo(offerRepo).query({ where: { buyer: did }, limit: 500, ...(cursor ? { cursor } : {}) }))
      .some((row) => Date.parse(row.data.createdAt) <= now - HOUR_MS);
    if (!known(buyer) && onListing.filter((row) => Date.parse(row.data.createdAt) > now - HOUR_MS && !known(row.data.buyerId)).length >= RATE_PER_HOUR) {
      return err(appError('RATE_LIMITED', { retryAfterMs: HOUR_MS }));
    }

    const full = onListing.filter((row) => row.data.status === 'made').length >= MAX_OPEN_PER_LISTING;
    const low = !full && sell.minOffer?.currency === currency && BigInt(statement.amount.amount) < BigInt(sell.minOffer.amount);
    const kept = remember(ctx.tx, statement.offerId, envelope);
    if (!kept.ok) return kept;
    const asset = sell.assets?.[currency];
    const reviewed = listingTerms(projection.data);
    const at = ctx.clock.iso();
    const saved = ctx.tx.repo(offerRepo).put(statement.offerId, {
      localRole: 'seller', listingId: statement.listingId, listingCid: statement.listingCid, buyerId: buyer, sellerId: seller,
      quantity: statement.quantity, amount: statement.amount, ...(statement.note ? { note: statement.note } : {}), expiresAt: statement.expiresAt,
      status: low ? 'rejected' : 'made', ...(low ? { decisionReason: 'below_minimum' as const } : {}), hiddenFromSeller: low,
      listingRevisionAtOffer: statement.listingRevision, listingTerms: reviewed,
      listingChangedSinceOffer: termsDiffer(reviewed, listingTerms(listing.data)), listingUnavailable: false,
      offerCid: envelope.cid, subjectHash: await subjectHashOf(envelope), streamId: statement.streamId,
      paymentMethods: [...sell.paymentMethods], ...(asset ? { asset } : {}),
      replyMailboxes: statement.replyMailboxes, peerMailboxes: statement.replyMailboxes, createdAt: at, updatedAt: at,
    }, { expectedRevision: 0 });
    if (!saved.ok) return saved;
    if (low) return ok({ offerId: saved.value.id, accepted: true, status: 'rejected' });
    if (full) {
      const closed = decideAndEnd(ctx, saved.value, 'rejected', 'listing_full');
      return closed.ok ? ok({ offerId: saved.value.id, accepted: true, status: 'rejected' }) : closed;
    }
    ctx.emit(offerMadeEvent, { ...eventMeta(saved.value), payload: { ...eventBase(saved.value), ...terms(saved.value), expiresAt: statement.expiresAt, localRole: 'seller' } });
    return ok({ offerId: saved.value.id, accepted: true, status: 'made' });
  }

  function receiveWithdrawal(ctx: CommandContext, envelope: StoredStatementEnvelope): Result<Inbound, AppError> {
    const parsed = withdrawalStatementSchema.safeParse(envelope.payload);
    if (!parsed.success) return err(appError('VALIDATION_FAILED'));
    const statement = parsed.data;
    const row = ctx.tx.repo(offerRepo).get(statement.offerId);
    if (!row || row.data.localRole !== 'seller') return quarantine(ctx, 'unknown_offer', envelope.cid);
    const offer = row.data;
    if (envelope.author !== offer.buyerId) return quarantine(ctx, 'role_mismatch', envelope.cid);
    if (statement.offerCid !== offer.offerCid) return quarantine(ctx, 'binding_mismatch', envelope.cid);
    if (options.blocks.isBlockedEither(offer.sellerId, offer.buyerId)) return ok({ accepted: false });
    const clear = guard(ctx.tx, subject(row.id));
    if (!clear.ok) return clear;
    const kept = remember(ctx.tx, row.id, envelope);
    if (!kept.ok) return kept;
    if (offer.hiddenFromSeller) return ok({ offerId: row.id, accepted: true, status: offer.status });
    const timedOut = statement.reason === 'timeout';
    // Each side expires on its own clock, so the buyer's timeout close normally finds the offer already expired.
    if (timedOut && offer.status === 'expired') return ok({ offerId: row.id, accepted: true, status: offer.status });
    if (offer.status !== 'made' && offer.status !== 'accepted') return err(appError('CONFLICT_STATE'));
    if (offer.status === 'accepted') {
      if (!offer.dealId) return err(appError('CONFLICT_STATE'));
      const voided = kit.voidDeal(ctx, row.id, offer.dealId, timedOut ? 'buyer_timeout' : 'withdrawn_before_accept',
        { holdId: offer.holdId, listingId: offer.listingId, streamId: offer.streamId, to: toCounterparty(offer) });
      if (!voided.ok) return voided;
    }
    const saved = end(ctx, row, timedOut ? 'expired' : 'withdrawn', timedOut ? 'timeout' : 'buyer_withdrew', { withdrawalCid: envelope.cid });
    return saved.ok ? ok({ offerId: row.id, accepted: true, status: saved.value.data.status }) : saved;
  }

  function receiveDecision(ctx: CommandContext, envelope: StoredStatementEnvelope): Result<Inbound, AppError> {
    const parsed = decisionStatementSchema.safeParse(envelope.payload);
    if (!parsed.success) return err(appError('VALIDATION_FAILED'));
    const statement = parsed.data;
    const row = ctx.tx.repo(offerRepo).get(statement.offerId);
    if (!row || row.data.localRole !== 'buyer') return quarantine(ctx, 'unknown_offer', envelope.cid);
    const offer = row.data;
    if (envelope.author !== offer.sellerId) return quarantine(ctx, 'role_mismatch', envelope.cid);
    if (statement.offerCid !== offer.offerCid) return quarantine(ctx, 'binding_mismatch', envelope.cid);
    if (options.blocks.isBlockedEither(offer.buyerId, offer.sellerId)) return ok({ accepted: false });
    const clear = guard(ctx.tx, subject(row.id));
    if (!clear.ok) return clear;
    const dropped = statement.outcome === 'rejected' && statement.reason === 'conflict_resolved' && (offer.status === 'accepted' || offer.status === 'frozen');
    if (offer.status !== 'made' && !dropped) return err(appError('CONFLICT_STATE'));
    const kept = remember(ctx.tx, row.id, envelope);
    if (!kept.ok) return kept;
    const saved = end(ctx, row, statement.outcome, statement.reason, { decisionCid: envelope.cid });
    return saved.ok ? ok({ offerId: row.id, accepted: true, status: saved.value.data.status }) : saved;
  }

  const receive = defineCommand({ name: 'bazaar.offer.receive', module: 'F01.S04.M01', capability: 'bazaar.offer.receive', idempotent: true,
    input: z.strictObject({ envelope: z.unknown(), provenance: z.unknown().optional() }),
    handler: quarantiningIntake(offerIntakeQuarantineRepo, 'bazaar.offer.receive', REFUSED_INTAKE,
      async (ctx, input: { envelope?: unknown; provenance?: unknown }): Promise<Result<Inbound, AppError>> => {
        if (!isLocal(ctx)) return err(appError('FORBIDDEN'));
        const checked = await kit.inbound(ctx, input.envelope);
        if (!checked.ok) return checked;
        if ('done' in checked.value) return ok(checked.value.done);
        const { envelope } = checked.value;
        // EVT-9: what follows results from the other party's verified statement.
        const received = receivedFrom(ctx, envelope, me());
        if (envelope.type === OFFER_STATEMENT) return receiveOffer(received, envelope);
        if (envelope.type === WITHDRAWAL_STATEMENT) return receiveWithdrawal(received, envelope);
        if (envelope.type === DECISION_STATEMENT) return receiveDecision(received, envelope);
        return err(appError('UNSUPPORTED_SCHEMA_VERSION'));
      }) });

  const accept = defineCommand({ name: 'bazaar.offer.accept', module: 'F01.S04.M01', capability: 'bazaar.offer.accept', idempotent: true,
    // readConfirmed is the F08.S02.M02 attestation that the user saw the wording; it cannot be assumed here.
    input: z.strictObject({ offerId: uuidv7(), expectedRevision: z.int().min(1), readConfirmed: z.literal(true) }),
    async handler(ctx, input) {
      const found = open(ctx, input, 'seller');
      if (!found.ok) return found;
      const row = found.value;
      const offer = row.data;
      const now = ctx.clock.now();
      if (now >= Date.parse(offer.expiresAt)) return err(appError('EXPIRED'));
      const clear = guard(ctx.tx, `reservation:bazaar_listing:${offer.listingId}`);
      if (!clear.ok) return clear;
      if (options.blocks.isBlockedEither(offer.sellerId, offer.buyerId)) return err(appError('BLOCKED_PARTY'));
      const listing = ctx.tx.repo(listingRepo).get(offer.listingId);
      if (!listing || listing.data.ownerId !== offer.sellerId || listing.data.status !== 'published' || !(Date.parse(listing.data.expiresAt ?? '') > now)) return err(appError('CONFLICT_STATE'));
      // The buyer agreed to the reviewed terms only; they must reconfirm a materially changed listing.
      if (termsDiffer(offer.listingTerms, listingTerms(listing.data))) return err(appError('CONFLICT_STATE', { params: { state: 'listing_changed' } }));
      const textHash = options.consentTextHash(OFFER_CONSENT_KEY);
      if (!textHash) return err(appError('DEPENDENCY_UNAVAILABLE'));

      const holdId = ctx.ids.next();
      const holdUntil = new Date(now + DEAL_DAYS * DAY_MS).toISOString();
      let consentId: string;
      let dealId: string;
      try {
        const signed = await options.consent.sign(ctx, { subjectType: 'bazaar_offer', subjectRef: uuidv7().parse(row.id),
          subjectRevision: 1, subjectRevisionHash: offer.subjectHash, statementKey: OFFER_CONSENT_KEY, statementTextHash: textHash, kind: 'consent', readConfirmed: true });
        if (!signed.ok) return signed;
        consentId = signed.value.consentId;
        const sent = kit.sendConsent(ctx, row.id, consentId, offer.streamId, toCounterparty(offer));
        if (!sent.ok) return sent;
        const held = placeSaleHold(ctx, { listingId: offer.listingId, holdId, subjectId: row.id, revisionHash: offer.subjectHash, expiresAt: holdUntil });
        if (!held.ok) return err(offerErrors.make('BAZAAR_OFFER_HOLD_FAILED'));
        const opened = await options.contextTerms.within(ctx.tx, () => options.deals.open(ctx, {
          contextRef: { type: 'offer', id: row.id }, contextCid: offer.offerCid, ...offerDealTerms(offer),
          recipients: offer.replyMailboxes.map((mailbox) => ({ did: offer.buyerId, mailboxId: mailbox.mailboxId })), expiresInDays: DEAL_DAYS,
        }));
        if (!opened.ok) return opened;
        dealId = opened.value.dealId;
      } catch { return err(appError('DEPENDENCY_UNAVAILABLE')); }

      const reserved = publish(ctx.tx, row.id, RESERVATION_STATEMENT,
        { subjectId: row.id, revisionHash: offer.subjectHash, giverId: offer.sellerId, itemId: offer.listingId, expiresAt: holdUntil, holdId },
        offer.streamId, toCounterparty(offer));
      if (!reserved.ok) return reserved;
      const saved = save(ctx, row, { status: 'accepted', consentCid: consentId, dealId, holdId, reservationCid: reserved.value.cid });
      if (!saved.ok) return saved;
      ctx.emit(offerAcceptedEvent, { ...eventMeta(saved.value), payload: { ...eventBase(saved.value), ...terms(saved.value), dealId, holdId, localRole: 'seller' } });
      const others = endOpenOffers(ctx, offer.listingId, 'superseded', row.id);
      if (!others.ok) return others;
      return ok({ offerId: row.id, revision: saved.value.revision, dealId, holdId, consentCid: consentId, reservationCid: reserved.value.cid });
    } });

  const reject = defineCommand({ name: 'bazaar.offer.reject', module: 'F01.S04.M01', capability: 'bazaar.offer.reject', idempotent: true,
    // `countered` is reachable only through closeAsCountered, inside the F01.S04.M02 counter transaction.
    input: z.strictObject({ offerId: uuidv7(), expectedRevision: z.int().min(1), reason: z.literal('seller_rejected').default('seller_rejected') }),
    handler(ctx, input) {
      const found = open(ctx, input, 'seller');
      if (!found.ok) return found;
      const saved = decideAndEnd(ctx, found.value, 'rejected', 'seller_rejected');
      return saved.ok ? ok({ offerId: saved.value.id, revision: saved.value.revision, decisionCid: saved.value.data.decisionCid }) : saved;
    } });

  const resolveConflict = defineCommand({ name: 'bazaar.offer.resolve_conflict', module: 'F01.S04.M01', capability: 'bazaar.offer.resolve_conflict', idempotent: true,
    // expectedRevision is the kept offer's. Optional, so a caller that does not send it keeps working.
    input: z.strictObject({ keepOfferId: uuidv7(), dropOfferIds: z.array(uuidv7()).min(1).max(10), expectedRevision: z.int().min(1).optional() }),
    handler(ctx, input) {
      const keep = own(ctx, input.keepOfferId, 'seller');
      if (!keep.ok) return keep;
      if (input.dropOfferIds.includes(input.keepOfferId) || new Set(input.dropOfferIds).size !== input.dropOfferIds.length) return err(appError('CONFLICT_STATE'));
      const drops: StoredRecord<Offer>[] = [];
      for (const offerId of input.dropOfferIds) {
        const found = own(ctx, offerId, 'seller');
        if (!found.ok) return found;
        drops.push(found.value);
      }
      for (const row of [keep.value, ...drops]) {
        if (row.data.status !== 'frozen' || row.data.listingId !== keep.value.data.listingId) return err(appError('CONFLICT_STATE'));
        const clear = guard(ctx.tx, subject(row.id));
        if (!clear.ok) return clear;
      }
      if (input.expectedRevision !== undefined && keep.value.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: keep.value.revision } }));
      }
      const dropped: { offerId: string; decisionCid: string; cancelledDealId: string }[] = [];
      for (const row of drops) {
        const offer = row.data;
        if (!offer.dealId) return err(appError('CONFLICT_STATE'));
        const voided = kit.voidDeal(ctx, row.id, offer.dealId, 'conflict_resolved',
          { holdId: offer.holdId, listingId: offer.listingId, streamId: offer.streamId, to: toCounterparty(offer) });
        if (!voided.ok) return voided;
        const sent = decision(ctx, row, 'rejected', 'conflict_resolved');
        if (!sent.ok) return sent;
        const saved = end(ctx, row, 'rejected', 'conflict_resolved', { decisionCid: sent.value });
        if (!saved.ok) return saved;
        dropped.push({ offerId: row.id, decisionCid: sent.value, cancelledDealId: offer.dealId });
      }
      const dealId = keep.value.data.dealId;
      if (dealId && options.deals.unfreeze) {
        const thawed = options.contextTerms.within(ctx.tx, () => options.deals.unfreeze!(ctx, dealId));
        if (!thawed.ok) return thawed;
      }
      const saved = save(ctx, keep.value, { status: 'accepted' });
      return saved.ok ? ok({ keptOfferId: saved.value.id, dropped }) : saved;
    } });

  /** Seller vault expires at expiresAt silently; buyer vault waits 24 h more and sends a timeout close (PS-011-03.R05). */
  const sweep = defineCommand({ name: 'bazaar.offer.sweep', module: 'F01.S04.M01', capability: 'bazaar.offer.sweep', idempotent: true,
    input: z.strictObject({ limit: z.int().min(1).max(500).default(500) }),
    handler(ctx, input) {
      if (!isLocal(ctx)) return err(appError('FORBIDDEN'));
      const withStatus = (status: Offer['status']) => allRows((cursor) => ctx.tx.repo(offerRepo).query({ where: { status }, limit: 500, ...(cursor ? { cursor } : {}) }));
      let renewed = 0;
      for (const row of [...withStatus('accepted'), ...withStatus('frozen')]) {
        if (row.data.localRole !== 'seller') continue;
        const held = kit.renewHold(ctx, { subjectId: row.id, listingId: row.data.listingId, dealId: row.data.dealId });
        if (!held.ok) return held;
        renewed += held.value;
      }
      const rows = withStatus('made');
      let expired = 0;
      for (const row of rows) {
        if (expired >= input.limit) break;
        const offer = row.data;
        const deadline = Date.parse(offer.expiresAt) + (offer.localRole === 'buyer' ? GRACE_MS : 0);
        if (deadline > ctx.clock.now() || !guard(ctx.tx, subject(row.id)).ok) continue;
        const patch: Partial<Offer> = {};
        if (offer.localRole === 'buyer') {
          const sent = publish(ctx.tx, row.id, WITHDRAWAL_STATEMENT, { offerId: row.id, offerCid: offer.offerCid, reason: 'timeout' }, offer.streamId, toCounterparty(offer));
          if (!sent.ok) return sent;
          patch.withdrawalCid = sent.value.cid;
        }
        const saved = end(ctx, row, 'expired', 'timeout', patch);
        if (!saved.ok) return saved;
        expired++;
      }
      return ok({ expired, ...(renewed ? { renewed } : {}) });
    } });

  const page = <T>(rows: readonly T[], cursor: string | undefined, limit: number) => {
    const from = Number(cursor ?? 0);
    return { items: rows.slice(from, from + limit), ...(from + limit < rows.length ? { nextCursor: String(from + limit) } : {}) };
  };
  const pageFields = { cursor: z.string().regex(/^\d{1,9}$/).optional(), limit: z.int().min(1).max(50).default(50) };

  const listForListing = defineQuery({ name: 'bazaar.offer.list_for_listing', module: 'F01.S04.M01', capability: 'bazaar.offer.read_as_seller',
    input: z.strictObject({ ...pageFields, listingId: uuidv7(), status: z.enum(['made', 'all']).default('made'), sort: z.enum(['amount_desc', 'created_desc']).default('created_desc') }),
    handler(ctx, input) {
      const listing = ctx.tx.repo(listingRepo).get(input.listingId);
      if (!listing || !isLocal(ctx) || listing.data.ownerId !== me()) return err(appError('NOT_FOUND'));
      const rows = allRows((cursor) => ctx.tx.repo(offerRepo).query({ where: { listing: input.listingId }, limit: 500, ...(cursor ? { cursor } : {}) }))
        .filter((row) => row.data.localRole === 'seller' && !row.data.hiddenFromSeller && (input.status === 'all' || row.data.status === 'made'));
      const newest = (a: StoredRecord<Offer>, b: StoredRecord<Offer>) => Date.parse(b.data.createdAt) - Date.parse(a.data.createdAt) || b.id.localeCompare(a.id);
      rows.sort(input.sort === 'created_desc' ? newest : (a, b) => {
        // Exact integer minor units; amounts in different currencies are grouped, never converted.
        const byCurrency = a.data.amount.currency.localeCompare(b.data.amount.currency);
        const difference = BigInt(b.data.amount.amount) - BigInt(a.data.amount.amount);
        return byCurrency || (difference > 0n ? 1 : difference < 0n ? -1 : newest(a, b));
      });
      return ok(page(rows, input.cursor, input.limit));
    } });

  const listMine = defineQuery({ name: 'bazaar.offer.list_mine', module: 'F01.S04.M01', capability: 'bazaar.offer.read_own',
    input: z.strictObject({ ...pageFields, status: offerStatusSchema.optional() }),
    handler(ctx, input) {
      if (!isLocal(ctx)) return err(appError('FORBIDDEN'));
      const rows = allRows((cursor) => ctx.tx.repo(offerRepo).query({ where: { buyer: me() }, limit: 500, ...(cursor ? { cursor } : {}) }))
        .filter((row) => row.data.localRole === 'buyer' && (!input.status || row.data.status === input.status))
        .sort((a, b) => Date.parse(b.data.createdAt) - Date.parse(a.data.createdAt) || b.id.localeCompare(a.id));
      return ok(page(rows, input.cursor, input.limit));
    } });

  // Event consumers. Seller vault: listing, inventory and block events. Buyer vault: mirror and consent events.
  const onListingEdited = defineSubscriber({ name: 'bazaar.offer.listing_edited', module: 'F01.S04.M01', events: [listingEditedView],
    handler(ctx, event) {
      if (!event.payload.material) return ok(undefined);
      const local = asLocal(ctx);
      for (const row of byListing(local, event.payload.listingId)) {
        if (row.data.localRole !== 'seller' || row.data.status !== 'made' || row.data.listingChangedSinceOffer) continue;
        const saved = save(local, row, { listingChangedSinceOffer: true });
        if (!saved.ok) return saved;
      }
      return ok(undefined);
    } });
  const onListingEnded = defineSubscriber({ name: 'bazaar.offer.listing_ended', module: 'F01.S04.M01', events: [listingChangedView],
    handler(ctx, event) {
      if (!['unpublished', 'closed', 'archived', 'expired', 'sold'].includes(event.payload.action)) return ok(undefined);
      return endOpenOffers(asLocal(ctx), event.payload.listingId, 'listing_unavailable');
    } });
  const onInventoryHeld = defineSubscriber({ name: 'bazaar.offer.inventory_held', module: 'F01.S04.M01', events: [inventoryChangedView],
    handler(ctx, event) {
      // No module emits bazaar.inventory.depleted yet: an active hold on a single item means the last unit is taken.
      if (event.payload.state !== 'active') return ok(undefined);
      const hold = ctx.tx.repo(inventoryHoldRepo).get(event.aggregate.id);
      if (!hold || hold.data.state !== 'active') return ok(undefined);
      return endOpenOffers(asLocal(ctx), hold.data.listingId, 'superseded', hold.data.subjectId);
    } });

  function freeze(ctx: CommandContext, row: StoredRecord<Offer> | undefined): Result<void, AppError> {
    if (!row || row.data.status !== 'accepted') return ok(undefined);
    const saved = save(ctx, row, { status: 'frozen' });
    return saved.ok ? ok(undefined) : saved;
  }
  const onInventoryConflict = defineSubscriber({ name: 'bazaar.offer.inventory_conflict', module: 'F01.S04.M01', events: [inventoryConflictView],
    handler(ctx, event) {
      const holds = new Set(event.payload.holdIds ?? []);
      const local = asLocal(ctx);
      const accepted = allRows((cursor) => ctx.tx.repo(offerRepo).query({ where: { status: 'accepted' }, limit: 500, ...(cursor ? { cursor } : {}) }));
      for (const row of accepted) {
        if (!row.data.holdId || !holds.has(row.data.holdId)) continue;
        const frozen = freeze(local, row);
        if (!frozen.ok) return frozen;
      }
      return ok(undefined);
    } });
  const onBlock = defineSubscriber({ name: 'bazaar.offer.block_added', module: 'F01.S04.M01', events: [blockAddedView],
    handler(ctx, event) {
      const { blockerDid, blockedDid } = event.payload;
      if (blockerDid !== me()) return ok(undefined);
      const local = asLocal(ctx);
      const open = allRows((cursor) => ctx.tx.repo(offerRepo).query({ where: { status: 'made' }, limit: 500, ...(cursor ? { cursor } : {}) }));
      for (const row of open) {
        // The seller's decision says seller_rejected so the block is never revealed (N7).
        const closed = row.data.localRole === 'seller' && row.data.buyerId === blockedDid ? decideAndEnd(local, row, 'rejected', 'seller_rejected', 'blocked')
          : row.data.localRole === 'buyer' && row.data.sellerId === blockedDid ? withdrawOffer(local, row, 'blocked') : undefined;
        if (closed && !closed.ok) return closed;
      }
      return ok(undefined);
    } });

  function refreshFromMirror(ctx: CommandContext, include: (offer: Offer) => boolean, tombstoned: boolean): Result<void, AppError> {
    const open = allRows((cursor) => ctx.tx.repo(offerRepo).query({ where: { status: 'made' }, limit: 500, ...(cursor ? { cursor } : {}) }));
    for (const row of open) {
      const offer = row.data;
      if (offer.localRole !== 'buyer' || !include(offer)) continue;
      const view = options.listingView(ctx.tx, offer.listingId, { sellerId: offer.sellerId });
      const changed = !!view && view.revision > offer.listingRevisionAtOffer && termsDiffer(offer.listingTerms, listingTerms(view));
      const unavailable = tombstoned || !view || view.tombstoned || !view.inStock || !(Date.parse(view.expiresAt) > ctx.clock.now());
      if ((changed || offer.listingChangedSinceOffer) === offer.listingChangedSinceOffer && unavailable === offer.listingUnavailable) continue;
      const saved = save(ctx, row, { listingChangedSinceOffer: changed || offer.listingChangedSinceOffer, listingUnavailable: unavailable });
      if (!saved.ok) return saved;
    }
    return ok(undefined);
  }
  const onMirrorUpdate = defineSubscriber({ name: 'bazaar.offer.record_accepted', module: 'F01.S04.M01', events: [recordAcceptedView],
    handler(ctx, event) {
      if (event.payload.type !== 'classrup.bazaar.listing/v1') return ok(undefined);
      return refreshFromMirror(asLocal(ctx), (offer) => offer.sellerId === event.payload.author, false);
    } });
  const onTombstone = defineSubscriber({ name: 'bazaar.offer.tombstone_applied', module: 'F01.S04.M01', events: [tombstoneAppliedView],
    handler(ctx, event) {
      const { targetCid, issuerKind } = event.payload;
      // Only the author's own tombstone withdraws a signed statement; a relay removal changes no offer.
      if (issuerKind !== 'author' || !targetCid) return ok(undefined);
      return refreshFromMirror(asLocal(ctx), (offer) => offer.listingCid === targetCid || options.listingView(ctx.tx, offer.listingId, { sellerId: offer.sellerId })?.listingCid === targetCid, true);
    } });

  const onConsent = defineSubscriber({ name: 'bazaar.offer.consent_received', module: 'F01.S04.M01', events: [consentReceivedView],
    async handler(ctx, event) {
      if (event.payload.subjectType !== 'bazaar_offer') return ok(undefined);
      const row = ctx.tx.repo(offerRepo).get(event.payload.subjectRef);
      if (!row || row.data.localRole !== 'buyer' || (row.data.status !== 'made' && row.data.status !== 'accepted')) return ok(undefined);
      const offer = row.data;
      const local = asLocal(ctx);
      if (!guard(ctx.tx, subject(row.id)).ok) return err(appError('DEPENDENCY_UNAVAILABLE'));
      const record = ctx.tx.repo(consentRepo).get(event.payload.consentId);
      if (!record || record.data.statement.payload.signerDid !== offer.sellerId) return ok(undefined);
      // N13: echo the received statement to the other participant before committing on it.
      const echoed = kit.sendConsent(local, row.id, event.payload.consentId, offer.streamId, toCounterparty(offer));
      if (!echoed.ok) return echoed;
      const verified = await options.consent.verify(local, { subjectType: 'bazaar_offer', subjectRef: record.data.statement.payload.subjectRef,
        subjectRevisionHash: offer.subjectHash, signerDid: offer.sellerId, statementKey: OFFER_CONSENT_KEY });
      if (!verified.ok) return verified;
      if (verified.value.result === 'conflicted') return freeze(local, row);
      if (verified.value.result !== 'valid' || offer.status !== 'made') return ok(undefined);
      if (ctx.clock.now() > Date.parse(offer.expiresAt) + GRACE_MS) {
        const sent = publish(ctx.tx, row.id, WITHDRAWAL_STATEMENT, { offerId: row.id, offerCid: offer.offerCid, reason: 'timeout' }, offer.streamId, toCounterparty(offer));
        if (!sent.ok) return sent;
        const closed = end(local, row, 'expired', 'timeout', { withdrawalCid: sent.value.cid });
        return closed.ok ? ok(undefined) : closed;
      }
      const dealId = deriveDealId({ type: 'offer', id: row.id }, offer.offerCid);
      const saved = save(local, row, { status: 'accepted', consentCid: event.payload.consentId, dealId });
      if (!saved.ok) return saved;
      ctx.emit(offerAcceptedEvent, { ...eventMeta(saved.value), payload: { ...eventBase(saved.value), ...terms(saved.value), dealId, localRole: 'buyer' } });
      return ok(undefined);
    } });

  const onConflictDetected = defineSubscriber({ name: 'bazaar.offer.conflict_detected', module: 'F01.S04.M01', events: [conflictDetectedView],
    handler(ctx, event) {
      for (const offerId of frozenIds(event.payload.freezeScope, 'bazaar_offer')) {
        const frozen = freeze(asLocal(ctx), ctx.tx.repo(offerRepo).get(offerId));
        if (!frozen.ok) return frozen;
      }
      return ok(undefined);
    } });
  const onConflictResolved = defineSubscriber({ name: 'bazaar.offer.conflict_resolved', module: 'F01.S04.M01', events: [conflictResolvedView],
    handler(ctx, event) {
      const local = asLocal(ctx);
      for (const offerId of frozenIds(event.payload.freezeScope, 'bazaar_offer')) {
        const row = ctx.tx.repo(offerRepo).get(offerId);
        if (!row || row.data.status !== 'frozen') continue;
        if (event.payload.decision === 'superseded') {
          const saved = save(local, row, { status: 'accepted' });
          if (!saved.ok) return saved;
        } else if (event.payload.decision === 'drop_all') {
          if (row.data.localRole === 'seller' && row.data.dealId) {
            const voided = kit.voidDeal(local, row.id, row.data.dealId, 'conflict_resolved',
              { holdId: row.data.holdId, listingId: row.data.listingId, streamId: row.data.streamId, to: toCounterparty(row.data) });
            if (!voided.ok) return voided;
          }
          const closed = end(local, row, 'rejected', 'conflict_resolved');
          if (!closed.ok) return closed;
        }
      }
      return ok(undefined);
    } });
  const onDealCancelled = defineSubscriber({ name: 'bazaar.offer.deal_cancelled', module: 'F01.S04.M01', events: [dealCancelledView],
    handler(ctx, event) {
      const local = asLocal(ctx);
      const found = ctx.tx.repo(offerRepo).query({ where: { deal: event.payload.dealId }, limit: 10 });
      if (!found.ok) return found;
      for (const row of found.value.items) {
        if (row.data.localRole !== 'seller') continue;
        // A cancelled Deal must not keep the item locked for the rest of the hold lifetime.
        const released = releaseSubjectReservations(local, row.id);
        if (!released.ok) return released;
        if (row.data.status !== 'frozen') continue;
        const closed = end(local, row, 'expired', 'timeout');
        if (!closed.ok) return closed;
      }
      return ok(undefined);
    } });

  const onDealCompleted = defineSubscriber({ name: 'bazaar.offer.deal_completed', module: 'F01.S04.M01', events: [dealCompletedView],
    handler(ctx, event) {
      const local = asLocal(ctx);
      const found = ctx.tx.repo(offerRepo).query({ where: { deal: event.payload.dealId }, limit: 10 });
      if (!found.ok) return found;
      for (const row of found.value.items) {
        if (row.data.localRole !== 'seller') continue;
        const sold = completeSale(local, { listingId: row.data.listingId, subjectId: row.id });
        if (!sold.ok) return sold;
      }
      return ok(undefined);
    } });

  /** F01.S04.M02: the first counter closes the root offer in the counter transaction, without a decision (N10). */
  function closeAsCountered(ctx: CommandContext, offerId: string): Result<void, AppError> {
    const row = ctx.tx.repo(offerRepo).get(offerId);
    if (!row || row.data.status !== 'made' || row.data.hiddenFromSeller) return err(appError('CONFLICT_STATE'));
    const clear = guard(ctx.tx, subject(offerId));
    if (!clear.ok) return clear;
    const saved = end(ctx, row, 'rejected', 'countered');
    return saved.ok ? ok(undefined) : saved;
  }

  const subscribers = [onListingEdited, onListingEnded, onInventoryHeld, onInventoryConflict, onBlock, onMirrorUpdate, onTombstone,
    onConsent, onConflictDetected, onConflictResolved, onDealCancelled, onDealCompleted] as const;
  return {
    make, reconfirm, receive, accept, reject, withdraw, resolveConflict, sweep, listForListing, listMine, closeAsCountered,
    all: [make, reconfirm, receive, accept, reject, withdraw, resolveConflict, sweep, listForListing, listMine, ...subscribers] as const,
  };
}
