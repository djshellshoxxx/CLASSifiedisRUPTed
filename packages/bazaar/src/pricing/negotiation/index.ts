// F01.S04.M02 Price negotiation: counteroffer chains rooted in an F01.S04.M01 offer. Domain layer only.
import {
  appError, defineCommand, defineQuery, defineSubscriber, err, ok, receivedFrom, uuidv7, z,
  type AppError, type CommandContext, type ReadScope, type Result, type StoredRecord,
} from '@classrup/kernel';
import { deriveDealId, type StoredStatementEnvelope } from '@classrup/commerce';
import { consentRepo, type consent } from '@classrup/comms';
import { publicListingSchema } from '@classrup/discovery';
import { completeSale, inventoryHoldRepo, listingRepo, placeSaleHold, publicationRepo, releaseSubjectReservations } from '../../listings/index.ts';
import {
  allRows, amountSchema, blockAddedView, cidSchema, conflictDetectedView, conflictResolvedView, consentReceivedView, DAY_MS,
  dealCancelledView, dealCompletedView, frozenIds, HOUR_MS, inventoryChangedView, inventoryConflictView, lifetimeSchema, listingChangedView, listingEditedView, listingTerms, noteSchema, offerDealTerms, offerRepo,
  pricingKit, recordAcceptedView, RESERVATION_STATEMENT, subjectHashOf, termsDiffer,
  type Inbound, type NegotiationTermsPort, type Offer, type OfferContextTerms, type PricingPorts,
} from '../offers/index.ts';
import {
  CLOSE_STATEMENT, closedEvent, closeStatementSchema, CONFIRM_STATEMENT, confirmStatementSchema, counteredEvent, MAX_ROUNDS,
  NEGOTIATION_CONSENT_KEY, negotiationErrors, negotiationRepo, negotiationStatusSchema, ROUND_STATEMENT, roundRepo,
  roundStatementSchema, type CloseOutcome, type Negotiation, type NegotiationRound, type StatementOutcome,
} from './schema.ts';

export * from './schema.ts';
export * from './privacy.ts';

export type NegotiationOptions = PricingPorts & {
  readonly contextTerms: OfferContextTerms;
  /** Closes the root offer as countered in the counter transaction (offerDefinitions().closeAsCountered). */
  closeRootOffer(ctx: CommandContext, offerId: string): Result<void, AppError>;
};

const HARD_MS = 14 * DAY_MS;
const GRACE_MS = DAY_MS;
const DEAL_DAYS = 7;
const ROUNDS_PER_HOUR = 20;
const OPEN_PER_LISTING = 50;
const LIVE = new Set<Negotiation['status']>(['open', 'frozen', 'accept_sent']);

export const negotiationConsentWording = (textHash: string): consent.ConsentWording =>
  ({ key: NEGOTIATION_CONSENT_KEY, subjectType: 'bazaar_negotiation', textHash, roles: ['buyer', 'seller'] });

/** F08.S02.M02 ConsentSubjectPort for bazaar_negotiation: the subject revision is the round number. */
export function negotiationConsentSubject(tx: ReadScope, ref: string, revision?: number): consent.ConsentSubject | undefined {
  const chain = tx.repo(negotiationRepo).get(ref)?.data;
  if (!chain) return undefined;
  const wanted = revision ?? chain.lastRoundNo;
  const rows = allRows((cursor) => tx.repo(roundRepo).query({ where: { negotiation: ref }, limit: 500, ...(cursor ? { cursor } : {}) }));
  const round = wanted === chain.lastRoundNo ? rows.find((row) => row.data.statementCid === chain.lastRoundCid) : rows.find((row) => row.data.roundNo === wanted);
  if (!round) return undefined;
  return { revision: wanted, currentRevision: chain.lastRoundNo, hash: round.data.subjectHash, committed: chain.status === 'accepted',
    participants: [{ did: chain.buyerId, roles: ['buyer'] }, { did: chain.sellerId, roles: ['seller'] }] };
}

/** Lets the offer ContextTermsPort verify a Deal opened on the latest round of a live or accepted chain. */
export const negotiationTerms: NegotiationTermsPort = {
  terms(tx, rootOfferId, roundCid) {
    const round = tx.repo(roundRepo).get(roundCid)?.data;
    const chain = round ? tx.repo(negotiationRepo).get(round.negotiationId)?.data : undefined;
    if (!round || chain?.rootOfferId !== rootOfferId) return undefined;
    // A buyer is bound only by a price the buyer proposed or signed consent to. The seller's vault is exempt: it
    // commits on the buyer's consent while its own round is still the open one.
    const bound = chain.localRole === 'seller' || round.proposerId === chain.buyerId || chain.acceptanceConsentCid !== undefined;
    return { amount: round.amount, agreeable: bound && chain.lastRoundCid === roundCid && ['open', 'accept_sent', 'accepted', 'frozen'].includes(chain.status) };
  },
};

export function negotiationDefinitions(options: NegotiationOptions) {
  const kit = pricingKit(options);
  const { me, isLocal, asLocal, guard, answers, publish, remember, quarantine } = kit;
  options.contextTerms.registerNegotiationTerms(negotiationTerms);
  const subject = (id: string) => `consent:bazaar_negotiation:${id}`;
  const roundsOf = (tx: ReadScope, id: string) => allRows((cursor) => tx.repo(roundRepo).query({ where: { negotiation: id }, limit: 500, ...(cursor ? { cursor } : {}) }))
    .sort((a, b) => a.data.roundNo - b.data.roundNo || a.id.localeCompare(b.id));
  const chainsWhere = (ctx: CommandContext, where: { listing?: string; status?: string; offer?: string }) =>
    allRows((cursor) => ctx.tx.repo(negotiationRepo).query({ where, limit: 500, ...(cursor ? { cursor } : {}) }));
  const counterparty = (chain: Negotiation) => (chain.localRole === 'buyer' ? chain.sellerId : chain.buyerId);
  const meta = (row: StoredRecord<Negotiation>) => ({ aggregate: { type: 'negotiation', id: row.id }, revision: row.revision });

  function rootOffer(tx: ReadScope, chain: { readonly rootOfferId: string }): Offer {
    const offer = tx.repo(offerRepo).get(chain.rootOfferId);
    if (!offer) throw new Error('Negotiation without root offer');
    return offer.data;
  }
  const peer = (tx: ReadScope, chain: Negotiation) => ({ did: counterparty(chain), mailboxes: rootOffer(tx, chain).peerMailboxes });

  function save(ctx: CommandContext, row: StoredRecord<Negotiation>, patch: Partial<Negotiation>) {
    return ctx.tx.repo(negotiationRepo).put(row.id, { ...row.data, ...patch, updatedAt: ctx.clock.iso() }, { expectedRevision: row.revision });
  }

  function emitClosed(ctx: CommandContext, row: StoredRecord<Negotiation>, outcome: CloseOutcome) {
    const chain = row.data;
    const last = ctx.tx.repo(roundRepo).get(chain.lastRoundCid)?.data;
    ctx.emit(closedEvent, { ...meta(row), payload: {
      negotiationId: uuidv7().parse(row.id), listingId: chain.listingId, buyerId: chain.buyerId, sellerId: chain.sellerId, outcome,
      quantity: chain.quantity, localRole: chain.localRole, ...(chain.variantId ? { variantId: chain.variantId } : {}),
      ...(outcome === 'accepted' && last ? { finalAmount: last.amount } : {}),
      ...(chain.dealId ? { dealId: chain.dealId } : {}), ...(chain.holdId ? { holdId: chain.holdId } : {}),
    } });
  }

  function end(ctx: CommandContext, row: StoredRecord<Negotiation>, status: 'rejected' | 'withdrawn' | 'expired', outcome: CloseOutcome) {
    const saved = save(ctx, row, { status, closeOutcome: outcome });
    if (saved.ok) emitClosed(ctx, saved.value, outcome);
    return saved;
  }

  /** Signed close bound to the round it answers, then the local terminal transition. */
  function closeWithStatement(ctx: CommandContext, row: StoredRecord<Negotiation>, status: 'rejected' | 'withdrawn' | 'expired', outcome: StatementOutcome, local: CloseOutcome = outcome) {
    const sent = publish(ctx.tx, row.id, CLOSE_STATEMENT, { negotiationId: row.id, answersCid: row.data.lastRoundCid, outcome }, row.data.streamId, peer(ctx.tx, row.data));
    return sent.ok ? end(ctx, row, status, local) : sent;
  }

  function own(ctx: CommandContext, negotiationId: string, expectedRevision: number, statuses: readonly Negotiation['status'][]): Result<StoredRecord<Negotiation>, AppError> {
    const row = ctx.tx.repo(negotiationRepo).get(negotiationId);
    if (!row || !isLocal(ctx) || (row.data.localRole === 'buyer' ? row.data.buyerId : row.data.sellerId) !== me()) return err(appError('NOT_FOUND'));
    if (!statuses.includes(row.data.status)) return err(appError('CONFLICT_STATE'));
    return row.revision === expectedRevision ? ok(row) : err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
  }

  /** The published projection the seller's buyers can see; undefined when the listing cannot be negotiated. */
  function published(ctx: CommandContext, listingId: string) {
    const listing = ctx.tx.repo(listingRepo).get(listingId);
    if (!listing || listing.data.ownerId !== me() || listing.data.status !== 'published' || !(Date.parse(listing.data.expiresAt ?? '') > ctx.clock.now())) return undefined;
    const record = listing.data.publicationCid ? ctx.tx.repo(publicationRepo).get(listing.data.publicationCid) : undefined;
    const projection = publicListingSchema.safeParse(record?.data.envelope['payload']);
    const sell = options.sellTerms(ctx.tx, listingId);
    return projection.success && sell ? { listing, projection: projection.data, sell, unsent: termsDiffer(listingTerms(projection.data), listingTerms(listing.data)) } : undefined;
  }

  /** V06 per vault: the revision a party may propose on or accept, and the listing's rules for amounts. */
  function current(ctx: CommandContext, localRole: Negotiation['localRole'], { listingId, sellerId }: { readonly listingId: string; readonly sellerId: string }) {
    if (localRole === 'seller') {
      const found = published(ctx, listingId);
      return found && !found.unsent && found.sell.negotiable
        ? { revision: found.projection.revision, currencies: found.sell.acceptedCurrencies, asking: found.projection.value } : undefined;
    }
    const view = options.listingView(ctx.tx, listingId, { sellerId });
    return view && !view.tombstoned && view.negotiable && view.inStock && Date.parse(view.expiresAt) > ctx.clock.now()
      ? { revision: view.revision, currencies: view.acceptedCurrencies, asking: view.value } : undefined;
  }

  /** V04: every counter lies between the buyer's last amount and the seller's last amount (asking price at first). */
  function converges(rounds: readonly StoredRecord<NegotiationRound>[], offer: Offer, asking: { amount: string; currency: string } | undefined, amount: string): boolean {
    const lastOf = (did: string) => [...rounds].reverse().find((row) => row.data.proposerId === did)?.data.amount.amount;
    const low = BigInt(lastOf(offer.buyerId) ?? offer.amount.amount);
    const high = lastOf(offer.sellerId) ?? (asking?.currency === offer.amount.currency ? asking.amount : undefined);
    return BigInt(amount) >= low && (high === undefined || BigInt(amount) <= BigInt(high));
  }

  function countered(ctx: CommandContext, row: StoredRecord<Negotiation>, round: NegotiationRound) {
    ctx.emit(counteredEvent, { ...meta(row), payload: {
      negotiationId: uuidv7().parse(row.id), rootOfferId: row.data.rootOfferId, listingId: row.data.listingId,
      ...(row.data.variantId ? { variantId: row.data.variantId } : {}), roundNo: round.roundNo, proposerId: round.proposerId,
      recipientId: row.data.awaiting, amount: round.amount, listingRevision: round.listingRevision, expiresAt: round.expiresAt,
    } });
  }

  async function storeRound(ctx: CommandContext, envelope: StoredStatementEnvelope, round: Omit<NegotiationRound, 'statementCid' | 'subjectHash' | 'createdAt'>) {
    return ctx.tx.repo(roundRepo).put(envelope.cid, { ...round, statementCid: envelope.cid, subjectHash: await subjectHashOf(envelope), createdAt: ctx.clock.iso() }, { expectedRevision: 0 });
  }

  const counter = defineCommand({ name: 'bazaar.negotiation.counter', module: 'F01.S04.M02', capability: 'bazaar.negotiation.counter', idempotent: true,
    input: z.strictObject({ offerId: uuidv7().optional(), negotiationId: uuidv7().optional(), expectedRevision: z.int().min(1).optional(),
      amount: amountSchema, note: noteSchema.optional(), expiresInMs: lifetimeSchema })
      .refine((input) => (input.offerId === undefined) !== (input.negotiationId === undefined), { path: ['negotiationId'], message: 'Give offerId or negotiationId.' })
      .refine((input) => input.negotiationId === undefined || input.expectedRevision !== undefined, { path: ['expectedRevision'], message: 'Required with negotiationId.' }),
    async handler(ctx, input) {
      if (!isLocal(ctx)) return err(appError('FORBIDDEN'));
      const now = ctx.clock.now();
      let row: StoredRecord<Negotiation> | undefined;
      let offer: Offer;
      let negotiationId: string;
      if (input.negotiationId) {
        const found = own(ctx, input.negotiationId, input.expectedRevision!, ['open']);
        if (!found.ok) return found;
        row = found.value;
        negotiationId = row.id;
        if (row.data.awaiting !== me()) return err(appError('CONFLICT_STATE'));
        if (row.data.lastRoundNo >= MAX_ROUNDS) return err(negotiationErrors.make('BAZAAR_NEGOTIATION_ROUND_LIMIT'));
        offer = rootOffer(ctx.tx, row.data);
      } else {
        // Round 1 answers the buyer's offer, so only the seller vault can open a chain.
        const found = ctx.tx.repo(offerRepo).get(input.offerId!);
        if (!found || found.data.localRole !== 'seller' || found.data.sellerId !== me() || found.data.hiddenFromSeller) return err(appError('NOT_FOUND'));
        if (found.data.status !== 'made' || Date.parse(found.data.expiresAt) <= now) return err(appError('CONFLICT_STATE'));
        if (input.expectedRevision !== undefined && found.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION', { params: { currentRevision: found.revision } }));
        offer = found.data;
        const open = chainsWhere(ctx, { listing: offer.listingId }).filter((chain) => LIVE.has(chain.data.status));
        if (open.some((chain) => chain.data.buyerId === offer.buyerId)) return err(appError('CONFLICT_STATE'));
        if (open.length >= OPEN_PER_LISTING) return err(appError('RATE_LIMITED', { retryAfterMs: HOUR_MS }));
        negotiationId = ctx.ids.next();
      }
      const clear = guard(ctx.tx, subject(negotiationId));
      if (!clear.ok) return clear;
      if (options.blocks.isBlockedEither(offer.buyerId, offer.sellerId)) return err(appError('BLOCKED_PARTY'));
      const recent = allRows((cursor) => ctx.tx.repo(roundRepo).query({ where: { proposer: me() }, limit: 500, ...(cursor ? { cursor } : {}) }))
        .filter((round) => Date.parse(round.data.createdAt) > now - HOUR_MS);
      if (recent.length >= ROUNDS_PER_HOUR) return err(appError('RATE_LIMITED', { retryAfterMs: HOUR_MS }));
      const listing = current(ctx, offer.localRole, offer);
      if (!listing) return err(negotiationErrors.make('BAZAAR_NEGOTIATION_LISTING_CHANGED'));
      // V13: the chain is pinned to the root offer's currency and quantity.
      if (input.amount.currency !== offer.amount.currency || !listing.currencies.includes(input.amount.currency) || !kit.withinLimit(input.amount)) return err(appError('VALIDATION_FAILED'));
      const history = row ? roundsOf(ctx.tx, negotiationId) : [];
      if (!converges(history, offer, listing.asking, input.amount.amount)) return err(negotiationErrors.make('BAZAAR_NEGOTIATION_NOT_CONVERGING'));
      const hardDeadline = row?.data.hardDeadline ?? new Date(now + HARD_MS).toISOString();
      const expiresAt = new Date(now + input.expiresInMs).toISOString();
      if (Date.parse(expiresAt) > Date.parse(hardDeadline)) return err(appError('VALIDATION_FAILED'));

      const roundNo = (row?.data.lastRoundNo ?? 0) + 1;
      const rootOfferId = row?.data.rootOfferId ?? input.offerId!;
      const body = { negotiationId: uuidv7().parse(negotiationId), rootOfferId, roundNo, amount: input.amount, quantity: offer.quantity,
        ...(input.note ? { note: input.note } : {}), listingRevision: listing.revision, claimedAt: ctx.clock.iso(), expiresAt, prev: row?.data.lastRoundCid ?? offer.offerCid };
      const recipient = offer.localRole === 'buyer' ? offer.sellerId : offer.buyerId;
      const sent = publish(ctx.tx, negotiationId, ROUND_STATEMENT, body, offer.streamId, { did: recipient, mailboxes: offer.peerMailboxes });
      if (!sent.ok) return sent;
      const { rootOfferId: _root, ...fields } = body;
      const stored = await storeRound(ctx, sent.value, { ...fields, proposerId: me() });
      if (!stored.ok) return stored;
      const change = { awaiting: recipient, lastRoundNo: roundNo, lastRoundCid: sent.value.cid, listingRevision: listing.revision, listingChangedSinceRound: false, expiresAt };
      let saved;
      if (row) saved = save(ctx, row, change);
      else {
        const closed = options.closeRootOffer(ctx, rootOfferId);
        if (!closed.ok) return closed;
        const at = ctx.clock.iso();
        saved = ctx.tx.repo(negotiationRepo).put(negotiationId, {
          localRole: 'seller', listingId: offer.listingId, buyerId: offer.buyerId, sellerId: offer.sellerId, rootOfferId: body.rootOfferId,
          streamId: offer.streamId, currency: offer.amount.currency, quantity: offer.quantity, status: 'open', ...change, hardDeadline, createdAt: at, updatedAt: at,
        }, { expectedRevision: 0 });
      }
      if (!saved.ok) return saved;
      countered(ctx, saved.value, stored.value.data);
      return ok({ negotiationId: saved.value.id, roundNo, revision: saved.value.revision, statementCid: sent.value.cid, syncState: 'prepared' as const });
    } });

  /**
   * Seller-vault acceptance: Deal-linked hold, Deal, reservation and signed confirmation in the caller's transaction.
   * Any failure returns an error so the kernel discards every write.
   */
  async function commit(ctx: CommandContext, row: StoredRecord<Negotiation>, round: NegotiationRound, consentId: string): Promise<Result<StoredRecord<Negotiation>, AppError>> {
    const chain = row.data;
    const offer = rootOffer(ctx.tx, chain);
    const holdId = ctx.ids.next();
    const holdUntil = new Date(ctx.clock.now() + DEAL_DAYS * DAY_MS).toISOString();
    const held = placeSaleHold(ctx, { listingId: chain.listingId, holdId, subjectId: row.id, revisionHash: round.subjectHash, expiresAt: holdUntil });
    if (!held.ok) return err(negotiationErrors.make('BAZAAR_NEGOTIATION_HOLD_FAILED'));
    let dealId: string;
    try {
      const opened = await options.contextTerms.within(ctx.tx, () => options.deals.open(ctx, {
        contextRef: { type: 'offer', id: chain.rootOfferId }, contextCid: round.statementCid, ...offerDealTerms(offer, round.amount),
        recipients: offer.peerMailboxes.map((mailbox) => ({ did: chain.buyerId, mailboxId: mailbox.mailboxId })), expiresInDays: DEAL_DAYS,
      }));
      if (!opened.ok) return opened;
      dealId = opened.value.dealId;
    } catch { return err(appError('DEPENDENCY_UNAVAILABLE')); }
    const to = peer(ctx.tx, chain);
    const reserved = publish(ctx.tx, row.id, RESERVATION_STATEMENT,
      { subjectId: row.id, revisionHash: round.subjectHash, giverId: chain.sellerId, itemId: chain.listingId, expiresAt: holdUntil, holdId }, chain.streamId, to);
    if (!reserved.ok) return reserved;
    const confirmed = publish(ctx.tx, row.id, CONFIRM_STATEMENT, { negotiationId: row.id, roundCid: round.statementCid, acceptanceConsentCid: consentId, dealId }, chain.streamId, to);
    if (!confirmed.ok) return confirmed;
    const saved = save(ctx, row, { status: 'accepted', closeOutcome: 'accepted', acceptanceConsentCid: consentId, dealId, holdId, confirmationCid: confirmed.value.cid });
    if (saved.ok) emitClosed(ctx, saved.value, 'accepted');
    return saved;
  }

  const accept = defineCommand({ name: 'bazaar.negotiation.accept', module: 'F01.S04.M02', capability: 'bazaar.negotiation.decide', idempotent: true,
    input: z.strictObject({ negotiationId: uuidv7(), expectedRevision: z.int().min(1), roundNo: z.int().min(1).max(MAX_ROUNDS), roundCid: cidSchema,
      listingRevision: z.int().min(1), readConfirmed: z.literal(true) }),
    async handler(ctx, input) {
      const found = own(ctx, input.negotiationId, input.expectedRevision, ['open']);
      if (!found.ok) return found;
      const row = found.value;
      const chain = row.data;
      const round = ctx.tx.repo(roundRepo).get(chain.lastRoundCid)?.data;
      if (chain.awaiting !== me() || !round || input.roundNo !== chain.lastRoundNo || input.roundCid !== chain.lastRoundCid) return err(appError('CONFLICT_STATE'));
      if (ctx.clock.now() >= Date.parse(chain.expiresAt)) return err(appError('EXPIRED'));
      const clear = guard(ctx.tx, subject(row.id));
      if (!clear.ok) return clear;
      if (options.blocks.isBlockedEither(chain.buyerId, chain.sellerId)) return err(appError('BLOCKED_PARTY'));
      const listing = current(ctx, chain.localRole, chain);
      if (!listing || listing.revision !== chain.listingRevision || input.listingRevision !== chain.listingRevision) {
        return err(negotiationErrors.make('BAZAAR_NEGOTIATION_LISTING_CHANGED'));
      }
      const textHash = options.consentTextHash(NEGOTIATION_CONSENT_KEY);
      if (!textHash) return err(appError('DEPENDENCY_UNAVAILABLE'));
      let consentId: string;
      try {
        const signed = await options.consent.sign(ctx, { subjectType: 'bazaar_negotiation', subjectRef: uuidv7().parse(row.id), subjectRevision: chain.lastRoundNo,
          subjectRevisionHash: round.subjectHash, statementKey: NEGOTIATION_CONSENT_KEY, statementTextHash: textHash, kind: 'consent', readConfirmed: true });
        if (!signed.ok) return signed;
        consentId = signed.value.consentId;
      } catch { return err(appError('DEPENDENCY_UNAVAILABLE')); }
      const sent = kit.sendConsent(ctx, row.id, consentId, chain.streamId, peer(ctx.tx, chain));
      if (!sent.ok) return sent;
      const saved = chain.localRole === 'seller' ? await commit(ctx, row, round, consentId)
        : save(ctx, row, { status: 'accept_sent', acceptanceConsentCid: consentId, graceUntil: new Date(Date.parse(chain.expiresAt) + GRACE_MS).toISOString() });
      if (!saved.ok) return saved;
      const { dealId, holdId, status, revision } = { ...saved.value.data, revision: saved.value.revision };
      return ok({ negotiationId: row.id, revision, status, consentCid: consentId, ...(dealId ? { dealId } : {}), ...(holdId ? { holdId } : {}) });
    } });

  const actInput = z.strictObject({ negotiationId: uuidv7(), expectedRevision: z.int().min(1) });
  function act(ctx: CommandContext, input: { negotiationId: string; expectedRevision: number }, mustAwaitMe: boolean, status: 'rejected' | 'withdrawn') {
    const found = own(ctx, input.negotiationId, input.expectedRevision, ['open']);
    if (!found.ok) return found;
    if (mustAwaitMe && found.value.data.awaiting !== me()) return err(appError('CONFLICT_STATE'));
    const clear = guard(ctx.tx, subject(found.value.id));
    if (!clear.ok) return clear;
    const saved = closeWithStatement(ctx, found.value, status, status);
    return saved.ok ? ok({ negotiationId: saved.value.id, revision: saved.value.revision }) : saved;
  }
  const reject = defineCommand({ name: 'bazaar.negotiation.reject', module: 'F01.S04.M02', capability: 'bazaar.negotiation.decide', idempotent: true, input: actInput,
    handler: (ctx, input) => act(ctx, input, true, 'rejected') });
  const withdraw = defineCommand({ name: 'bazaar.negotiation.withdraw', module: 'F01.S04.M02', capability: 'bazaar.negotiation.withdraw', idempotent: true, input: actInput,
    handler: (ctx, input) => act(ctx, input, false, 'withdrawn') });

  const discardFrozen = defineCommand({ name: 'bazaar.negotiation.discard_frozen', module: 'F01.S04.M02', capability: 'bazaar.negotiation.decide', idempotent: true, input: actInput,
    handler(ctx, input) {
      const found = own(ctx, input.negotiationId, input.expectedRevision, ['frozen']);
      if (!found.ok) return found;
      const row = found.value;
      const chain = row.data;
      const reachable = answers(ctx.tx, subject(row.id));
      if (!reachable.ok) return reachable;
      let cancelledDealId: string | undefined;
      if (chain.localRole === 'seller' && chain.frozenReason === 'hold_fork' && chain.dealId) {
        const voided = kit.voidDeal(ctx, row.id, chain.dealId, 'conflict_resolved', { holdId: chain.holdId, listingId: chain.listingId, streamId: chain.streamId, to: peer(ctx.tx, chain) });
        if (!voided.ok) return voided;
        cancelledDealId = chain.dealId;
      }
      const saved = closeWithStatement(ctx, row, 'rejected', 'frozen_discarded');
      return saved.ok ? ok({ negotiationId: row.id, revision: saved.value.revision, ...(cancelledDealId ? { cancelledDealId } : {}) }) : saved;
    } });

  const keepFrozen = defineCommand({ name: 'bazaar.negotiation.keep_frozen', module: 'F01.S04.M02', capability: 'bazaar.negotiation.decide', idempotent: true, input: actInput,
    handler(ctx, input) {
      const found = own(ctx, input.negotiationId, input.expectedRevision, ['frozen']);
      if (!found.ok) return found;
      const chain = found.value.data;
      if (chain.localRole !== 'seller' || chain.frozenReason !== 'hold_fork') return err(appError('CONFLICT_STATE'));
      const reachable = answers(ctx.tx, subject(found.value.id));
      if (!reachable.ok) return reachable;
      const hold = chain.holdId ? ctx.tx.repo(inventoryHoldRepo).get(chain.holdId) : undefined;
      if (!hold || hold.data.state !== 'active' || Date.parse(hold.data.expiresAt) <= ctx.clock.now()) return err(negotiationErrors.make('BAZAAR_NEGOTIATION_HOLD_FAILED'));
      if (chain.dealId && options.deals.unfreeze) {
        const thawed = options.contextTerms.within(ctx.tx, () => options.deals.unfreeze!(ctx, chain.dealId!));
        if (!thawed.ok) return thawed;
      }
      const { frozenReason: _reason, ...rest } = chain;
      const saved = ctx.tx.repo(negotiationRepo).put(found.value.id, { ...rest, status: 'accepted', updatedAt: ctx.clock.iso() }, { expectedRevision: found.value.revision });
      return saved.ok ? ok({ negotiationId: saved.value.id, revision: saved.value.revision, status: 'accepted' as const }) : saved;
    } });

  function freeze(ctx: CommandContext, row: StoredRecord<Negotiation>, frozenReason: 'conflicting_rounds' | 'hold_fork') {
    return save(ctx, row, { status: 'frozen', frozenReason });
  }

  async function receiveRound(ctx: CommandContext, envelope: StoredStatementEnvelope): Promise<Result<Inbound, AppError>> {
    const parsed = roundStatementSchema.safeParse(envelope.payload);
    if (!parsed.success) return err(appError('VALIDATION_FAILED'));
    const statement = parsed.data;
    const offer = ctx.tx.repo(offerRepo).get(statement.rootOfferId)?.data;
    if (!offer || offer.hiddenFromSeller) return quarantine(ctx, 'unknown_offer', envelope.cid);
    const other = offer.localRole === 'buyer' ? offer.sellerId : offer.buyerId;
    if (envelope.author !== other) return quarantine(ctx, 'role_mismatch', envelope.cid);
    if (options.blocks.isBlockedEither(me(), other)) return ok({ accepted: false });
    const clear = guard(ctx.tx, subject(statement.negotiationId));
    if (!clear.ok) return clear;
    let row = ctx.tx.repo(negotiationRepo).get(statement.negotiationId);
    const history = row ? roundsOf(ctx.tx, row.id) : [];
    if (statement.amount.currency !== offer.amount.currency || statement.quantity !== offer.quantity || !kit.withinLimit(statement.amount)) return err(appError('VALIDATION_FAILED'));
    // V07 on the signer's own timestamps, with a minute of tolerance; expiry itself is judged on the local clock.
    const lifetime = Date.parse(statement.expiresAt) - Date.parse(statement.claimedAt);
    if (!(lifetime >= HOUR_MS - 60_000 && lifetime <= 7 * DAY_MS + 60_000) || Date.parse(statement.expiresAt) > ctx.clock.now() + 7 * DAY_MS + 600_000) {
      return err(appError('VALIDATION_FAILED'));
    }
    const fork = !!row && history.some((round) => round.data.roundNo === statement.roundNo);
    if (row && row.data.rootOfferId !== statement.rootOfferId) return quarantine(ctx, 'binding_mismatch', envelope.cid);
    if (!fork) {
      if (statement.roundNo !== (row?.data.lastRoundNo ?? 0) + 1) return err(negotiationErrors.make('BAZAAR_NEGOTIATION_ROUND_LIMIT'));
      if (row && (row.data.status !== 'open' || row.data.awaiting !== envelope.author)) return err(appError('CONFLICT_STATE'));
      // A chain can only be opened by the seller answering the buyer's own offer.
      if (!row && (offer.localRole !== 'buyer' || (offer.status !== 'made' && offer.status !== 'withdrawn'))) return err(appError('CONFLICT_STATE'));
      if (statement.prev !== (row?.data.lastRoundCid ?? offer.offerCid)) return quarantine(ctx, 'binding_mismatch', envelope.cid);
      const asking = offer.localRole === 'buyer' ? options.listingView(ctx.tx, offer.listingId, { sellerId: offer.sellerId })?.value : published(ctx, offer.listingId)?.projection.value;
      if (!converges(history, offer, asking, statement.amount.amount)) return err(negotiationErrors.make('BAZAAR_NEGOTIATION_NOT_CONVERGING'));
    }
    const kept = remember(ctx.tx, statement.negotiationId, envelope);
    if (!kept.ok) return kept;
    const { rootOfferId, ...fields } = statement;
    const view = offer.localRole === 'buyer' ? options.listingView(ctx.tx, offer.listingId, { sellerId: offer.sellerId }) : undefined;
    const stored = await storeRound(ctx, envelope, { ...fields, proposerId: envelope.author, receiptAt: ctx.clock.iso() });
    if (!stored.ok) return stored;
    if (fork && row) {
      // Two signed rounds with one number: keep both as evidence and never pick a winner by time.
      if (!LIVE.has(row.data.status)) return err(appError('CONFLICT_STATE'));
      const frozen = freeze(ctx, row, 'conflicting_rounds');
      return frozen.ok ? ok({ negotiationId: row.id, accepted: true, status: 'frozen' }) : frozen;
    }
    const listingRevision = offer.localRole === 'buyer' ? view?.revision : published(ctx, offer.listingId)?.projection.revision;
    const change = { awaiting: me(), lastRoundNo: statement.roundNo, lastRoundCid: envelope.cid, listingRevision: statement.listingRevision,
      listingChangedSinceRound: listingRevision !== statement.listingRevision, expiresAt: statement.expiresAt };
    if (row) {
      const saved = save(ctx, row, change);
      if (!saved.ok) return saved;
      row = saved.value;
    } else {
      const withdrawnRoot = offer.status === 'withdrawn';
      if (!withdrawnRoot) {
        const closed = options.closeRootOffer(ctx, rootOfferId);
        if (!closed.ok) return closed;
      }
      const at = ctx.clock.iso();
      const saved = ctx.tx.repo(negotiationRepo).put(statement.negotiationId, {
        localRole: 'buyer', listingId: offer.listingId, buyerId: offer.buyerId, sellerId: offer.sellerId, rootOfferId,
        streamId: offer.streamId, currency: offer.amount.currency, quantity: offer.quantity, status: 'open', ...change,
        hardDeadline: new Date(ctx.clock.now() + HARD_MS).toISOString(), createdAt: at, updatedAt: at,
      }, { expectedRevision: 0 });
      if (!saved.ok) return saved;
      row = saved.value;
      // The buyer withdrew the root offer while the first counter was in transit.
      if (withdrawnRoot) {
        const closed = closeWithStatement(ctx, row, 'withdrawn', 'withdrawn');
        return closed.ok ? ok({ negotiationId: row.id, accepted: true, status: 'withdrawn' }) : closed;
      }
    }
    countered(ctx, row, stored.value.data);
    return ok({ negotiationId: row.id, accepted: true, status: row.data.status });
  }

  function receiveClose(ctx: CommandContext, envelope: StoredStatementEnvelope): Result<Inbound, AppError> {
    const parsed = closeStatementSchema.safeParse(envelope.payload);
    if (!parsed.success) return err(appError('VALIDATION_FAILED'));
    const statement = parsed.data;
    const row = ctx.tx.repo(negotiationRepo).get(statement.negotiationId);
    if (!row) return quarantine(ctx, 'unknown_offer', envelope.cid);
    const chain = row.data;
    if (envelope.author !== counterparty(chain)) return quarantine(ctx, 'role_mismatch', envelope.cid);
    if (ctx.tx.repo(roundRepo).get(statement.answersCid)?.data.negotiationId !== row.id) return quarantine(ctx, 'binding_mismatch', envelope.cid);
    if (options.blocks.isBlockedEither(me(), envelope.author)) return ok({ accepted: false });
    const clear = statement.outcome === 'frozen_discarded' ? answers(ctx.tx, subject(row.id)) : guard(ctx.tx, subject(row.id));
    if (!clear.ok) return clear;
    // Each side expires on its own clock, so a timeout close for an already expired chain is expected and changes nothing.
    if (statement.outcome === 'timeout' && chain.status === 'expired') return ok({ negotiationId: row.id, accepted: true, status: 'expired' });
    const lateTimeout = chain.status === 'accepted' && chain.localRole === 'seller' && statement.outcome === 'timeout' && statement.answersCid === chain.lastRoundCid;
    // Only the seller can unwind an accepted chain: a buyer must not be able to drop the seller's agreement by statement.
    const discarded = statement.outcome === 'frozen_discarded' && (chain.status === 'frozen' || (chain.status === 'accepted' && chain.localRole === 'buyer'));
    if (chain.status !== 'open' && chain.status !== 'accept_sent' && !lateTimeout && !discarded) return err(appError('CONFLICT_STATE'));
    const kept = remember(ctx.tx, row.id, envelope);
    if (!kept.ok) return kept;
    if (lateTimeout && chain.dealId) {
      const voided = kit.voidDeal(ctx, row.id, chain.dealId, 'buyer_timeout', { holdId: chain.holdId, listingId: chain.listingId, streamId: chain.streamId, to: peer(ctx.tx, chain) });
      if (!voided.ok) return voided;
    }
    const status = statement.outcome === 'withdrawn' ? 'withdrawn' : statement.outcome === 'expired' || statement.outcome === 'timeout' ? 'expired' : 'rejected';
    const saved = end(ctx, row, status, statement.outcome);
    return saved.ok ? ok({ negotiationId: row.id, accepted: true, status }) : saved;
  }

  async function receiveConfirm(ctx: CommandContext, envelope: StoredStatementEnvelope): Promise<Result<Inbound, AppError>> {
    const parsed = confirmStatementSchema.safeParse(envelope.payload);
    if (!parsed.success) return err(appError('VALIDATION_FAILED'));
    const statement = parsed.data;
    const row = ctx.tx.repo(negotiationRepo).get(statement.negotiationId);
    if (!row || row.data.localRole !== 'buyer') return quarantine(ctx, 'unknown_offer', envelope.cid);
    const chain = row.data;
    if (envelope.author !== chain.sellerId) return quarantine(ctx, 'role_mismatch', envelope.cid);
    if (options.blocks.isBlockedEither(me(), chain.sellerId)) return ok({ accepted: false });
    if (statement.roundCid !== chain.lastRoundCid || statement.dealId !== deriveDealId({ type: 'offer', id: chain.rootOfferId }, statement.roundCid)) {
      return quarantine(ctx, 'binding_mismatch', envelope.cid);
    }
    const clear = guard(ctx.tx, subject(row.id));
    if (!clear.ok) return clear;
    if (chain.status !== 'open' && chain.status !== 'accept_sent') return err(appError('CONFLICT_STATE'));
    const round = ctx.tx.repo(roundRepo).get(chain.lastRoundCid)?.data;
    if (!round) return err(appError('CONFLICT_STATE'));
    // When the seller accepted the buyer's round, the seller's consent over that round must verify first.
    if (chain.status === 'open') {
      if (round.proposerId !== chain.buyerId) return err(appError('CONFLICT_STATE'));
      const verified = await options.consent.verify(ctx, { subjectType: 'bazaar_negotiation', subjectRef: uuidv7().parse(row.id),
        subjectRevisionHash: round.subjectHash, signerDid: chain.sellerId, statementKey: NEGOTIATION_CONSENT_KEY });
      if (!verified.ok) return verified;
      if (verified.value.result !== 'valid' || verified.value.consentId !== statement.acceptanceConsentCid) return err(appError('DEPENDENCY_UNAVAILABLE'));
    } else if (statement.acceptanceConsentCid !== chain.acceptanceConsentCid) return quarantine(ctx, 'binding_mismatch', envelope.cid);
    const kept = remember(ctx.tx, row.id, envelope);
    if (!kept.ok) return kept;
    const deadline = chain.graceUntil ? Date.parse(chain.graceUntil) : Date.parse(chain.expiresAt) + GRACE_MS;
    if (ctx.clock.now() > deadline) {
      const closed = closeWithStatement(ctx, row, 'expired', 'timeout');
      return closed.ok ? ok({ negotiationId: row.id, accepted: true, status: 'expired' }) : closed;
    }
    const saved = save(ctx, row, { status: 'accepted', closeOutcome: 'accepted', dealId: statement.dealId, confirmationCid: envelope.cid, acceptanceConsentCid: statement.acceptanceConsentCid });
    if (!saved.ok) return saved;
    emitClosed(ctx, saved.value, 'accepted');
    return ok({ negotiationId: row.id, accepted: true, status: 'accepted' });
  }

  const receive = defineCommand({ name: 'bazaar.negotiation.receive', module: 'F01.S04.M02', capability: 'bazaar.negotiation.receive', idempotent: true,
    input: z.strictObject({ envelope: z.unknown(), provenance: z.unknown().optional() }),
    async handler(ctx, input): Promise<Result<Inbound, AppError>> {
      if (!isLocal(ctx)) return err(appError('FORBIDDEN'));
      const checked = await kit.inbound(ctx, input.envelope);
      if (!checked.ok) return checked;
      if ('done' in checked.value) return ok(checked.value.done);
      const { envelope } = checked.value;
      // EVT-9: what follows results from the other party's verified statement.
      const received = receivedFrom(ctx, envelope, me());
      if (envelope.type === ROUND_STATEMENT) return receiveRound(received, envelope);
      if (envelope.type === CLOSE_STATEMENT) return receiveClose(received, envelope);
      if (envelope.type === CONFIRM_STATEMENT) return receiveConfirm(received, envelope);
      return err(appError('UNSUPPORTED_SCHEMA_VERSION'));
    } });

  /** Round expiry (the proposer keeps 24 h grace), accept_sent grace and the 14-day hard deadline. */
  const sweep = defineCommand({ name: 'bazaar.negotiation.sweep', module: 'F01.S04.M02', capability: 'bazaar.negotiation.sweep', idempotent: true,
    input: z.strictObject({ limit: z.int().min(1).max(500).default(500) }),
    handler(ctx, input) {
      if (!isLocal(ctx)) return err(appError('FORBIDDEN'));
      const now = ctx.clock.now();
      // Renewal comes first: a kept hold fork ends below only if its hold really lapses.
      let renewed = 0;
      for (const row of [...chainsWhere(ctx, { status: 'accepted' }), ...chainsWhere(ctx, { status: 'frozen' })]) {
        if (row.data.localRole !== 'seller') continue;
        const held = kit.renewHold(ctx, { subjectId: row.id, listingId: row.data.listingId, dealId: row.data.dealId });
        if (!held.ok) return held;
        renewed += held.value;
      }
      let expired = 0;
      for (const row of [...chainsWhere(ctx, { status: 'open' }), ...chainsWhere(ctx, { status: 'accept_sent' }), ...chainsWhere(ctx, { status: 'frozen' })]) {
        if (expired >= input.limit) break;
        const chain = row.data;
        const hard = Date.parse(chain.hardDeadline) <= now;
        const proposer = chain.status === 'open' && chain.awaiting !== me();
        // A hold fork also ends when the contested hold does: there is nothing left to keep.
        const forked = chain.frozenReason === 'hold_fork' && chain.holdId ? ctx.tx.repo(inventoryHoldRepo).get(chain.holdId)?.data.expiresAt : undefined;
        const deadline = chain.status === 'frozen' ? Math.min(Date.parse(chain.hardDeadline), forked ? Date.parse(forked) : Infinity)
          : chain.status === 'accept_sent' ? Date.parse(chain.graceUntil ?? chain.expiresAt)
            : Date.parse(chain.expiresAt) + (proposer ? GRACE_MS : 0);
        if (!hard && deadline > now) continue;
        if (chain.status !== 'frozen' && !guard(ctx.tx, subject(row.id)).ok) continue;
        // The side that was waiting for an answer tells the other with a signed timeout close.
        const closed = chain.status === 'accept_sent' || proposer ? closeWithStatement(ctx, row, 'expired', 'timeout') : end(ctx, row, 'expired', 'expired');
        if (!closed.ok) return closed;
        expired++;
      }
      return ok({ expired, ...(renewed ? { renewed } : {}) });
    } });

  const get = defineQuery({ name: 'bazaar.negotiation.get', module: 'F01.S04.M02', capability: 'bazaar.negotiation.read',
    input: z.strictObject({ negotiationId: uuidv7() }),
    handler(ctx, input) {
      const row = ctx.tx.repo(negotiationRepo).get(input.negotiationId);
      if (!row || !isLocal(ctx) || (row.data.localRole === 'buyer' ? row.data.buyerId : row.data.sellerId) !== me()) return err(appError('NOT_FOUND'));
      return ok({ negotiation: row, rounds: roundsOf(ctx.tx, row.id) });
    } });
  const listMine = defineQuery({ name: 'bazaar.negotiation.list_mine', module: 'F01.S04.M02', capability: 'bazaar.negotiation.read',
    input: z.strictObject({ status: negotiationStatusSchema.optional(), listingId: uuidv7().optional(), cursor: z.string().max(2000).optional(), limit: z.int().min(1).max(50).default(50) }),
    handler(ctx, input) {
      if (!isLocal(ctx)) return err(appError('FORBIDDEN'));
      if (input.cursor !== undefined && !/^\d{1,9}$/.test(input.cursor)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'cursor', code: 'INVALID_CURSOR' }] }));
      }
      const where = { ...(input.status ? { status: input.status } : {}), ...(input.listingId ? { listing: input.listingId } : {}) };
      const rows = allRows((cursor) => ctx.tx.repo(negotiationRepo).query({ where, dir: 'desc', limit: 500, ...(cursor ? { cursor } : {}) }))
        .filter((row) => (row.data.localRole === 'buyer' ? row.data.buyerId : row.data.sellerId) === me());
      const from = Number(input.cursor ?? 0);
      const items = rows.slice(from, from + input.limit);
      return ok({ items, ...(from + input.limit < rows.length ? { nextCursor: String(from + input.limit) } : {}) });
    } });

  function closeSellerChains(ctx: CommandContext, listingId: string, outcome: 'listing_unavailable' | 'superseded', exceptId?: string): Result<void, AppError> {
    for (const row of chainsWhere(ctx, { listing: listingId })) {
      if (row.data.localRole !== 'seller' || row.id === exceptId || (row.data.status !== 'open' && row.data.status !== 'accept_sent')) continue;
      const closed = closeWithStatement(ctx, row, 'rejected', outcome);
      if (!closed.ok) return closed;
    }
    return ok(undefined);
  }
  function flagChanged(ctx: CommandContext, rows: readonly StoredRecord<Negotiation>[]): Result<void, AppError> {
    for (const row of rows) {
      if (row.data.listingChangedSinceRound) continue;
      const saved = save(ctx, row, { listingChangedSinceRound: true });
      if (!saved.ok) return saved;
    }
    return ok(undefined);
  }

  const onListingEdited = defineSubscriber({ name: 'bazaar.negotiation.listing_edited', module: 'F01.S04.M02', events: [listingEditedView],
    handler(ctx, event) {
      if (!event.payload.material) return ok(undefined);
      const local = asLocal(ctx);
      return flagChanged(local, chainsWhere(local, { listing: event.payload.listingId }).filter((row) => row.data.localRole === 'seller' && LIVE.has(row.data.status)));
    } });
  const onListingEnded = defineSubscriber({ name: 'bazaar.negotiation.listing_ended', module: 'F01.S04.M02', events: [listingChangedView],
    handler(ctx, event) {
      if (!['unpublished', 'closed', 'archived', 'expired', 'sold'].includes(event.payload.action)) return ok(undefined);
      return closeSellerChains(asLocal(ctx), event.payload.listingId, 'listing_unavailable');
    } });
  const onInventoryHeld = defineSubscriber({ name: 'bazaar.negotiation.inventory_held', module: 'F01.S04.M02', events: [inventoryChangedView],
    handler(ctx, event) {
      const hold = event.payload.state === 'active' ? ctx.tx.repo(inventoryHoldRepo).get(event.aggregate.id) : undefined;
      return hold && hold.data.state === 'active' ? closeSellerChains(asLocal(ctx), hold.data.listingId, 'superseded', hold.data.subjectId) : ok(undefined);
    } });
  const onInventoryConflict = defineSubscriber({ name: 'bazaar.negotiation.inventory_conflict', module: 'F01.S04.M02', events: [inventoryConflictView],
    handler(ctx, event) {
      const holds = new Set(event.payload.holdIds ?? []);
      const local = asLocal(ctx);
      for (const row of chainsWhere(local, { status: 'accepted' })) {
        if (!row.data.holdId || !holds.has(row.data.holdId)) continue;
        const frozen = freeze(local, row, 'hold_fork');
        if (!frozen.ok) return frozen;
      }
      return ok(undefined);
    } });
  const onBlock = defineSubscriber({ name: 'bazaar.negotiation.block_added', module: 'F01.S04.M02', events: [blockAddedView],
    handler(ctx, event) {
      const { blockerDid, blockedDid } = event.payload;
      if (blockerDid !== me()) return ok(undefined);
      const local = asLocal(ctx);
      for (const row of [...chainsWhere(local, { status: 'open' }), ...chainsWhere(local, { status: 'accept_sent' })]) {
        if (counterparty(row.data) !== blockedDid) continue;
        // The statement reads as an ordinary rejection so the block is never revealed.
        const closed = closeWithStatement(local, row, 'rejected', 'rejected', 'blocked');
        if (!closed.ok) return closed;
      }
      return ok(undefined);
    } });
  const onMirrorUpdate = defineSubscriber({ name: 'bazaar.negotiation.record_accepted', module: 'F01.S04.M02', events: [recordAcceptedView],
    handler(ctx, event) {
      if (event.payload.type !== 'classrup.bazaar.listing/v1') return ok(undefined);
      const local = asLocal(ctx);
      return flagChanged(local, [...chainsWhere(local, { status: 'open' }), ...chainsWhere(local, { status: 'accept_sent' })].filter((row) => {
        if (row.data.localRole !== 'buyer' || row.data.sellerId !== event.payload.author) return false;
        const view = options.listingView(local.tx, row.data.listingId, { sellerId: row.data.sellerId });
        return !!view && view.revision > row.data.listingRevision && termsDiffer(rootOffer(local.tx, row.data).listingTerms, listingTerms(view));
      }));
    } });

  const onConsent = defineSubscriber({ name: 'bazaar.negotiation.consent_received', module: 'F01.S04.M02', events: [consentReceivedView],
    async handler(ctx, event) {
      if (event.payload.subjectType !== 'bazaar_negotiation') return ok(undefined);
      const row = ctx.tx.repo(negotiationRepo).get(event.payload.subjectRef);
      if (!row || !LIVE.has(row.data.status) || row.data.status === 'frozen') return ok(undefined);
      const chain = row.data;
      const local = asLocal(ctx);
      if (!guard(ctx.tx, subject(row.id)).ok) return err(appError('DEPENDENCY_UNAVAILABLE'));
      const record = ctx.tx.repo(consentRepo).get(event.payload.consentId);
      const signer = counterparty(chain);
      if (!record || record.data.statement.payload.signerDid !== signer) return ok(undefined);
      // N13: echo the received statement before committing on it.
      const echoed = kit.sendConsent(local, row.id, event.payload.consentId, chain.streamId, peer(ctx.tx, chain));
      if (!echoed.ok) return echoed;
      const round = ctx.tx.repo(roundRepo).get(chain.lastRoundCid)?.data;
      if (!round) return ok(undefined);
      const verified = await options.consent.verify(local, { subjectType: 'bazaar_negotiation', subjectRef: uuidv7().parse(row.id),
        subjectRevisionHash: round.subjectHash, signerDid: signer, statementKey: NEGOTIATION_CONSENT_KEY });
      if (!verified.ok) return verified;
      if (verified.value.result === 'conflicted') {
        const frozen = freeze(local, row, 'conflicting_rounds');
        return frozen.ok ? ok(undefined) : frozen;
      }
      // The buyer only records the seller's consent; it commits on the signed confirmation.
      if (verified.value.result !== 'valid' || chain.localRole !== 'seller' || chain.status !== 'open' || round.proposerId !== chain.sellerId) return ok(undefined);
      if (ctx.clock.now() >= Date.parse(chain.expiresAt)) {
        const closed = closeWithStatement(local, row, 'expired', 'expired');
        return closed.ok ? ok(undefined) : closed;
      }
      const listing = current(local, 'seller', chain);
      // A stale acceptance leaves the chain open and flagged until a new round is sent on the current revision.
      if (!listing || listing.revision !== chain.listingRevision) return flagChanged(local, [row]);
      const held = allRows((cursor) => ctx.tx.repo(inventoryHoldRepo).query({ where: { listing: chain.listingId, state: 'active' }, limit: 500, ...(cursor ? { cursor } : {}) }))
        .some((hold) => Date.parse(hold.data.expiresAt) > ctx.clock.now());
      if (held) {
        const closed = closeWithStatement(local, row, 'rejected', 'superseded');
        return closed.ok ? ok(undefined) : closed;
      }
      const saved = await commit(local, row, round, event.payload.consentId);
      return saved.ok ? ok(undefined) : saved;
    } });

  const onConflictDetected = defineSubscriber({ name: 'bazaar.negotiation.conflict_detected', module: 'F01.S04.M02', events: [conflictDetectedView],
    handler(ctx, event) {
      const local = asLocal(ctx);
      for (const id of frozenIds(event.payload.freezeScope, 'bazaar_negotiation')) {
        const row = ctx.tx.repo(negotiationRepo).get(id);
        if (!row || !['open', 'accept_sent', 'accepted'].includes(row.data.status)) continue;
        const frozen = freeze(local, row, 'conflicting_rounds');
        if (!frozen.ok) return frozen;
      }
      return ok(undefined);
    } });
  const onConflictResolved = defineSubscriber({ name: 'bazaar.negotiation.conflict_resolved', module: 'F01.S04.M02', events: [conflictResolvedView],
    handler(ctx, event) {
      if (event.payload.decision !== 'drop_all') return ok(undefined);
      const local = asLocal(ctx);
      for (const id of frozenIds(event.payload.freezeScope, 'bazaar_negotiation')) {
        const row = ctx.tx.repo(negotiationRepo).get(id);
        if (!row || row.data.status !== 'frozen') continue;
        const chain = row.data;
        if (chain.localRole === 'seller' && chain.dealId) {
          const voided = kit.voidDeal(local, row.id, chain.dealId, 'conflict_resolved', { holdId: chain.holdId, listingId: chain.listingId, streamId: chain.streamId, to: peer(ctx.tx, chain) });
          if (!voided.ok) return voided;
        }
        const closed = end(local, row, 'rejected', 'frozen_discarded');
        if (!closed.ok) return closed;
      }
      return ok(undefined);
    } });
  const onDealCompleted = defineSubscriber({ name: 'bazaar.negotiation.deal_completed', module: 'F01.S04.M02', events: [dealCompletedView],
    handler(ctx, event) {
      const local = asLocal(ctx);
      const found = ctx.tx.repo(negotiationRepo).query({ where: { deal: event.payload.dealId }, limit: 10 });
      if (!found.ok) return found;
      for (const row of found.value.items) {
        if (row.data.localRole !== 'seller') continue;
        const sold = completeSale(local, { listingId: row.data.listingId, subjectId: row.id });
        if (!sold.ok) return sold;
      }
      return ok(undefined);
    } });
  const onDealCancelled = defineSubscriber({ name: 'bazaar.negotiation.deal_cancelled', module: 'F01.S04.M02', events: [dealCancelledView],
    handler(ctx, event) {
      const local = asLocal(ctx);
      const found = ctx.tx.repo(negotiationRepo).query({ where: { deal: event.payload.dealId }, limit: 10 });
      if (!found.ok) return found;
      for (const row of found.value.items) {
        if (row.data.localRole !== 'seller') continue;
        const released = releaseSubjectReservations(local, row.id);
        if (!released.ok) return released;
        if (row.data.status !== 'frozen' || row.data.frozenReason !== 'hold_fork') continue;
        const closed = end(local, row, 'expired', 'expired');
        if (!closed.ok) return closed;
      }
      return ok(undefined);
    } });

  const subscribers = [onListingEdited, onListingEnded, onInventoryHeld, onInventoryConflict, onBlock, onMirrorUpdate, onConsent,
    onConflictDetected, onConflictResolved, onDealCancelled, onDealCompleted] as const;
  return {
    counter, accept, reject, withdraw, discardFrozen, keepFrozen, receive, sweep, get, listMine,
    all: [counter, accept, reject, withdraw, discardFrozen, keepFrozen, receive, sweep, get, listMine, ...subscribers] as const,
  };
}
