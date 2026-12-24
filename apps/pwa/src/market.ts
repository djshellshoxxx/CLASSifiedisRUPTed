// Offers, counter-offers and payment records between two people. Everything leaves as a signed file the user sends.
import { minorAmountPattern, uuidv7, createUuidV7Generator, z } from '../../../packages/kernel/src/index.ts';
import type { Negotiation, NegotiationRound, Offer } from '../../../packages/bazaar/src/index.ts';
import {
  deriveDealStream, storedStatementEnvelopeSchema, verifyStatementSignature,
  type CryptoPaymentRequest, type Deal, type PaymentClaim, type StoredStatementEnvelope,
} from '../../../packages/commerce/src/index.ts';
import { formatMoney } from '../../../packages/i18n/src/index.ts';
import type { ActionOptions } from './action-queue.ts';
import { confirmDestructive } from './confirm-dialog.ts';
import { parseImportJson } from './import-json.ts';
import { whileLoading } from './loading.ts';
import type { MaintenanceDue } from './maintenance.ts';
import { CURRENCY_CODES, isoSpecOf } from './market-currency.ts';
import { consentWording } from './market-runtime.ts';
import { UiError } from './ui-error.ts';
import { hasShellKey, t, type ShellKey } from './ui-text.ts';

export const EXCHANGE_FORMAT = 'classrup.pwa.exchange/v1';
const MAX_FILE_BYTES = 2 * 1024 * 1024;
/** DIV-07: the shared grammar, positive and at most 30 digits. */
const OFFER_AMOUNT = minorAmountPattern({ sign: 'positive', maxDigits: 30 });
const exchangeSchema = z.strictObject({ format: z.literal(EXCHANGE_FORMAT), statements: z.array(z.unknown()).min(1).max(500) });
const REJECTIONS: Readonly<Record<string, ShellKey>> = {
  BAZAAR_OFFER_DUPLICATE: 'error.market_duplicate', BAZAAR_LISTING_NOT_OFFERABLE: 'error.market_not_offerable',
  BAZAAR_NEGOTIATION_NOT_CONVERGING: 'error.market_not_converging', COMMERCE_CRYPTO_ADDRESS_INVALID: 'error.market_address',
  COMMERCE_CRYPTO_SECRET_REJECTED: 'error.market_secret', COMMERCE_CRYPTO_ADDRESS_REUSED: 'error.market_reused',
  // The crypto payment method rule's refusals.
  COMMERCE_CRYPTO_REQUEST_NOT_OPEN: 'error.market_request_closed', COMMERCE_CRYPTO_TXID_INVALID: 'error.market_txid_invalid',
  COMMERCE_CRYPTO_TX_REUSED: 'error.market_txid_reused', COMMERCE_CLAIM_METHOD_RULE: 'error.market_txid_unconfirmed',
};

interface Row<T> { readonly id: string; readonly revision: number; readonly data: T }
interface Overview {
  readonly listings: readonly { listingId: string; listingCid: string; title: string; currency: string }[];
  readonly offers: readonly (Row<Offer> & { title: string })[];
  readonly negotiations: readonly (Row<Negotiation> & { rounds: readonly NegotiationRound[] })[];
  readonly deals: readonly Row<Deal>[];
  readonly claims: readonly Row<PaymentClaim>[];
  readonly requests: readonly Row<CryptoPaymentRequest>[];
  readonly statements: readonly { stream: string; envelope: StoredStatementEnvelope }[];
}
export interface MarketMountOptions {
  readonly container: HTMLElement;
  /** The unlocked vault's principal. */
  readonly me: string;
  readonly command: (name: string, input: unknown) => Promise<unknown>;
  readonly query: (name: string, input: unknown) => Promise<unknown>;
  readonly action: (fn: () => Promise<void>, options?: ActionOptions) => Promise<void>;
  readonly message: (text: string) => void;
  readonly download: (name: string, content: unknown) => void;
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  return element;
}
const short = (did: string) => `…${did.slice(-8)}`;
const money = (value: { readonly amount: string; readonly currency: string }): string => {
  const spec = isoSpecOf(value.currency);
  const formatted = spec ? formatMoney(value, spec, navigator.language, { display: 'code' }) : undefined;
  const amount = formatted?.ok ? formatted.value : t('money.minor_units', { amount: value.amount, currency: value.currency });
  // UX-4: these are the exact figures both people sign, never a quote or a conversion.
  return t('money.signed_exact', { amount });
};
const state = (prefix: 'state' | 'claim' | 'deal' | 'request', value: string): string => {
  const key = `market.${prefix}_${value}`;
  return hasShellKey(key) ? t(key) : value;
};

/**
 * COM-4 and COM-8: chain states are named by whose verifier saw them. A claim the payee acknowledged (ackCid) with a
 * chain result that reached the payer is the payee's observation; everything else is this vault's own check.
 */
export function claimState(claim: PaymentClaim, me: string): string {
  const { status, verification } = claim;
  if (status !== 'pending_confirmation' && status !== 'confirmed' && status !== 'final') return state('claim', status);
  const whose = claim.ackCid && verification.source === 'chain' && claim.payeeId !== me ? 'payee' : 'own';
  const count = verification.confirmations !== undefined && verification.requiredConfirmations !== undefined;
  if (status === 'final') return t(`market.claim_final_${whose}`);
  return count ? t(`market.claim_confirmed_${whose}`, { count: verification.confirmations!, required: verification.requiredConfirmations! })
    : t(`market.claim_waiting_${whose}`);
}

const methodName = (method: string): string => {
  const key = `market.method_${method}`;
  return hasShellKey(key) ? t(key) : method;
};

function route(envelope: StoredStatementEnvelope): { name: string; input: unknown } | undefined {
  if (/^classrup\.bazaar\.offer(_withdrawal|_decision)?\/v1$/.test(envelope.type)) return { name: 'bazaar.offer.receive', input: { envelope } };
  if (/^classrup\.bazaar\.negotiation_(round|close|confirm)\/v1$/.test(envelope.type)) return { name: 'bazaar.negotiation.receive', input: { envelope } };
  if (envelope.type === 'classrup.comms.consent/v1') return { name: 'comms.consent.accept', input: { statement: envelope.payload, provenance: {} } };
  if (envelope.type.startsWith('classrup.commerce.')) return { name: 'commerce.statement.ingest', input: { envelope } };
  // Reservation notices are evidence only; nothing in this app consumes them yet.
  return undefined;
}

export function mountMarket(options: MarketMountOptions) {
  const { container, me } = options;
  const ids = createUuidV7Generator();
  let destroyed = false;
  let rendered = '';

  const rejected = (error: unknown): unknown => {
    const key = error instanceof UiError ? REJECTIONS[String(error.params?.['code'])] : undefined;
    return key ? new UiError(key) : error;
  };
  const command = async (name: string, input: unknown): Promise<unknown> => {
    try { return await options.command(name, input); } catch (error) { throw rejected(error); }
  };
  const run = (fn: () => Promise<void>, actionOptions?: ActionOptions) => { void options.action(async () => { if (!destroyed) await fn(); }, actionOptions); };
  const button = (text: string, fn: () => void): HTMLButtonElement => {
    const element = node('button', text); element.type = 'button'; element.addEventListener('click', fn); return element;
  };
  const labelled = <E extends HTMLElement>(text: string, control: E): { label: HTMLLabelElement; control: E } => {
    const label = node('label', text); label.append(control); return { label, control };
  };
  const amountInput = () => { const input = node('input'); input.inputMode = 'numeric'; input.pattern = '[0-9]+'; return input; };
  const amountOf = (input: HTMLInputElement, currency: string) => {
    const amount = input.value.trim();
    if (!OFFER_AMOUNT.test(amount)) throw new UiError('error.market_amount');
    return { amount, currency };
  };

  const root = node('section');
  root.append(node('h2', t('market.title')), node('p', t('market.intro')));
  const file = node('input'); file.type = 'file'; file.accept = '.json,application/json';
  root.append(labelled(t('market.import'), file).label);
  const form = node('form');
  const listing = labelled(t('market.listing'), node('select'));
  const amount = labelled(t('market.amount'), amountInput());
  const currency = labelled(t('market.currency'), node('select'));
  for (const code of CURRENCY_CODES) { const option = node('option', code); option.value = code; currency.control.append(option); }
  const submit = node('button', t('market.make')); submit.type = 'submit';
  form.append(listing.label, amount.label, currency.label, submit);
  const offers = node('div'); offers.className = 'cards';
  root.append(form, node('p', t('market.make_note')), offers);
  container.replaceChildren(root);

  async function load(): Promise<Overview> { return await options.query('market.pwa.overview', {}) as Overview; }
  const streamsOf = (data: Overview, offer: Row<Offer>) => new Set([offer.data.streamId,
    ...data.deals.filter((deal) => deal.data.contextRef.id === offer.id).map((deal) => deriveDealStream(deal.id))]);

  /** Everything this vault has signed for one offer, so a single file always brings the other side up to date. */
  async function exportFile(offerId: string): Promise<void> {
    const data = await load();
    const offer = data.offers.find((row) => row.id === offerId);
    if (!offer || destroyed) return;
    const streams = streamsOf(data, offer);
    const statements = data.statements.filter((item) => streams.has(item.stream)).map((item) => item.envelope);
    if (statements.length) options.download(`classrup-offer-${offerId.slice(-12)}.json`, { format: EXCHANGE_FORMAT, statements });
  }
  /** Runs one change, shows it, and hands the user the file to send. */
  const change = (offerId: string, fn: () => Promise<unknown>) => run(async () => {
    await fn(); await refresh(); await exportFile(offerId); options.message(t('market.send_file'));
  });
  const confirmed = (id: string, title: string, body: string, confirmLabel: string, fn: () => void, cancelLabel?: string) => {
    void confirmDestructive({ id, title, body, confirmLabel, ...(cancelLabel ? { cancelLabel } : {}) }).then((yes) => { if (yes && !destroyed) fn(); });
  };
  /** UX-2: offline-pending and conflict states are spelled out on the record they belong to. */
  const notice = (card: HTMLElement, key: ShellKey) => {
    const line = node('p', t(key)); line.className = 'note'; line.setAttribute('role', 'status'); card.append(line);
  };

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const chosen = listing.control.value; const value = amount.control.value; const code = currency.control.value;
    run(async () => {
      const target = (await load()).listings.find((item) => item.listingCid === chosen);
      if (!target) throw new UiError('error.market_choose');
      const input = amountInput(); input.value = value;
      const made = z.object({ offerId: uuidv7() }).parse(await command('bazaar.offer.make', {
        listingId: target.listingId, listingCid: target.listingCid, amount: amountOf(input, code) }));
      form.reset(); await refresh(); await exportFile(made.offerId); options.message(t('market.send_file'));
    });
  });

  file.addEventListener('change', () => {
    const selected = file.files?.[0];
    run(async () => {
      try {
        if (!selected) throw new UiError('error.choose_file');
        if (selected.size > MAX_FILE_BYTES) throw new UiError('error.import_too_large');
        const parsed = exchangeSchema.safeParse(parseImportJson(await selected.text(), MAX_FILE_BYTES));
        if (!parsed.success) throw new UiError('error.market_file');
        // Every signature is checked before anything is applied.
        const envelopes = parsed.data.statements.map((item) => {
          const envelope = storedStatementEnvelopeSchema.safeParse(item);
          if (!envelope.success || !verifyStatementSignature(envelope.data)) throw new UiError('error.signed_file');
          return envelope.data;
        });
        const known = new Set((await load()).statements.map((item) => item.envelope.cid));
        let applied = 0; let failed = 0; let failure: unknown;
        for (const envelope of envelopes) {
          const target = envelope.author === me || destroyed ? undefined : route(envelope);
          if (!target) continue;
          try {
            const result = await command(target.name, target.input) as { outcome?: string; quarantineReason?: string };
            if (result.outcome === 'quarantined' || result.outcome === 'dropped' || (result.quarantineReason && result.quarantineReason !== 'duplicate')) failed++;
            else applied++;
          } catch (error) {
            if (destroyed) throw error;
            failed++; failure ??= error;
          }
        }
        await refresh();
        const data = await load();
        const replies = data.statements.filter((item) => !known.has(item.envelope.cid));
        for (const offer of data.offers) {
          const streams = streamsOf(data, offer);
          if (replies.some((item) => streams.has(item.stream))) await exportFile(offer.id);
        }
        if (!applied && failure) throw failure;
        const summary = t(replies.length ? 'market.imported_reply' : 'market.imported');
        options.message(failed ? `${summary} ${t('market.imported_partial', { count: failed })}` : summary);
      } finally { if (file.files?.[0] === selected) file.value = ''; }
    });
  });

  function negotiationBlock(card: HTMLElement, offer: Row<Offer>, chain: Overview['negotiations'][number]): void {
    const current = chain.data;
    card.append(node('p', t('market.negotiation_line', { state: state('state', current.status) })));
    const rounds = node('ol');
    for (const round of chain.rounds) rounds.append(node('li', t(round.proposerId === me ? 'market.round_yours' : 'market.round_theirs',
      { round: round.roundNo, amount: money(round.amount) })));
    card.append(rounds);
    if (current.status === 'accept_sent') card.append(node('p', t('market.waiting_confirm')));
    if (current.status !== 'open') return;
    if (current.awaiting !== me) notice(card, 'market.pending');
    const actions = node('div'); actions.className = 'actions';
    const base = { negotiationId: chain.id, expectedRevision: chain.revision };
    if (current.awaiting === me) {
      const latest = chain.rounds.find((round) => round.statementCid === current.lastRoundCid);
      if (latest) actions.append(button(t('market.accept_round'), () => confirmed(`market-round-${chain.id}`, t('market.accept_round_title'),
        t('market.confirm_amount', { wording: consentWording('negotiation'), amount: money(latest.amount) }), t('market.accept_round'),
        () => change(offer.id, () => command('bazaar.negotiation.accept', { ...base, roundNo: current.lastRoundNo,
          roundCid: current.lastRoundCid, listingRevision: current.listingRevision, readConfirmed: true })))));
      const counter = labelled(t('market.counter_amount'), amountInput());
      card.append(counter.label);
      actions.append(button(t('market.counter'), () => change(offer.id, () => command('bazaar.negotiation.counter',
        { ...base, amount: amountOf(counter.control, current.currency) }))));
      actions.append(button(t('market.reject_round'), () => change(offer.id, () => command('bazaar.negotiation.reject', base))));
    } else {
      actions.append(button(t('market.withdraw_round'), () => change(offer.id, () => command('bazaar.negotiation.withdraw', base))));
    }
    card.append(actions);
  }

  function dealBlock(card: HTMLElement, data: Overview, offer: Row<Offer>, deal: Row<Deal>): void {
    const obligation = deal.data.obligations[0];
    if (!obligation) return;
    const payer = obligation.payerId === me;
    const crypto = obligation.asset?.kind === 'crypto';
    const open = deal.data.status === 'open';
    card.append(node('p', t('market.deal_line', { amount: money(obligation.amount), state: state('deal', deal.data.status) })));
    const claims = data.claims.filter((claim) => claim.data.dealId === deal.id);
    const requests = data.requests.filter((request) => request.data.dealId === deal.id);
    for (const request of requests) {
      card.append(node('p', t('market.request_line', { chain: request.data.chainId, amount: money(request.data.amount), state: state('request', request.data.status) })));
      const address = node('p', t('market.request_address', { address: request.data.address })); address.className = 'mono';
      card.append(address, node('p', t('market.unverified')));
      if (open && request.data.status === 'open' && request.data.payeeId === me && request.data.origin === 'local') {
        card.append(button(t('market.cancel_request'), () => confirmed(`market-request-${request.id}`, t('market.cancel_request_title'),
          t('market.cancel_request_body'), t('market.cancel_request'),
          () => change(offer.id, () => command('commerce.crypto_request.cancel', { requestId: request.id, expectedRevision: request.revision })),
          t('market.keep'))));
      }
    }
    for (const claim of claims) {
      card.append(node('p', t('market.claim_line', { method: methodName(claim.data.method), amount: money(claim.data.amount), state: claimState(claim.data, me) })));
      if (claim.data.txRef) card.append(node('p', t('market.claim_ref', { ref: claim.data.txRef })));
      if (claim.data.forkDetected) notice(card, 'market.conflict');
      else if (claim.data.status === 'claimed' && claim.data.payerId === me && open) notice(card, 'market.pending');
      if (claim.data.payeeId === me && open && claim.data.method !== 'crypto' && claim.data.status === 'claimed') {
        card.append(button(t('market.acknowledge'), () => confirmed(`market-ack-${claim.id}`, t('market.acknowledge_title'),
          t('market.acknowledge_body', { amount: money(claim.data.amount) }), t('market.acknowledge'),
          () => change(offer.id, () => command('commerce.payment.acknowledge', { claimId: claim.id, expectedRevision: claim.revision })))));
      }
      if (claim.data.payeeId === me && open && claim.data.status === 'claimed' && !claim.data.forkDetected && !claim.data.sendHold) {
        const reason = labelled(t('market.dispute_reason'), node('select'));
        for (const value of ['not_received', 'amount_wrong', 'other'] as const) {
          const option = node('option', t(`market.dispute_${value}`)); option.value = value; reason.control.append(option);
        }
        card.append(reason.label, button(t('market.dispute'), () => {
          const chosen = reason.control.value;
          confirmed(`market-dispute-${claim.id}`, t('market.dispute_title'), t('market.dispute_body', { amount: money(claim.data.amount) }), t('market.dispute'),
            () => change(offer.id, () => command('commerce.payment.dispute', { claimId: claim.id, expectedRevision: claim.revision, reason: chosen })));
        }));
      }
    }
    if (!open) return;
    // A mutual cancellation needs both signatures, and no payment record may still be live.
    const asked = deal.data.cancelSigners.includes(me);
    if (asked) { notice(card, 'market.cancel_waiting'); notice(card, 'market.pending'); }
    else {
      const theyAsked = deal.data.cancelSigners.length > 0;
      if (theyAsked) notice(card, 'market.cancel_asked');
      if (claims.every((claim) => claim.data.status === 'failed' || claim.data.status === 'expired')) {
        const text = t(theyAsked ? 'market.agree_cancel' : 'market.cancel_deal');
        card.append(button(text, () => confirmed(`market-deal-${deal.id}`, t('market.cancel_deal_title'), t('market.cancel_deal_body'), text,
          () => change(offer.id, () => command('commerce.deal.cancel', { dealId: deal.id, expectedRevision: deal.revision })), t('market.keep'))));
      }
    }
    const active = claims.some((claim) => !['failed', 'expired', 'disputed'].includes(claim.data.status));
    if (payer && !active) {
      if (crypto && !requests.some((request) => request.data.status === 'open')) card.append(node('p', t('market.no_request')));
      const method = labelled(t('market.method'), node('select'));
      for (const value of obligation.allowedMethods.filter((item) => (item === 'crypto') === crypto)) {
        const option = node('option', methodName(value)); option.value = value; method.control.append(option);
      }
      const reference = labelled(t('market.reference'), node('input')); reference.control.maxLength = 140;
      card.append(method.label, reference.label);
      const attested = node('input'); attested.type = 'checkbox';
      if (crypto) { const label = node('label'); label.append(attested, ` ${t('market.txid_attest')}`); card.append(label); }
      card.append(node('p', t('market.record_note')), button(t('market.record_sent'), () => {
        const chosen = method.control.value; const txRef = reference.control.value.trim(); const txidAttested = attested.checked;
        change(offer.id, () => command('commerce.payment.claim', { dealId: deal.id, obligationId: obligation.obligationId,
          method: chosen, amount: obligation.amount, ...(txRef ? { txRef } : {}), ...(crypto ? { txidAttested } : {}) }));
      }));
    }
    const asset = obligation.asset;
    if (!payer && crypto && asset?.chainId && !requests.some((request) => request.data.status === 'open' || request.data.status === 'claimed')) {
      const address = labelled(t('market.address'), node('input')); address.control.maxLength = 400; address.control.autocomplete = 'off';
      card.append(address.label, button(t('market.create_request'), () => {
        const value = address.control.value.trim();
        change(offer.id, () => command('commerce.crypto_request.create', { dealId: deal.id, obligationId: obligation.obligationId,
          chainId: asset.chainId, asset: asset.code, address: value, amount: obligation.amount }));
      }));
    }
  }

  function render(data: Overview): void {
    const chosen = listing.control.value;
    const placeholder = node('option', t('market.choose_listing')); placeholder.value = '';
    listing.control.replaceChildren(placeholder, ...data.listings.map((item) => {
      const option = node('option', item.title); option.value = item.listingCid; return option;
    }));
    listing.control.value = data.listings.some((item) => item.listingCid === chosen) ? chosen : '';
    const cards: HTMLElement[] = [];
    for (const offer of data.offers) {
      const current = offer.data;
      const seller = current.localRole === 'seller';
      const card = node('article'); card.className = 'card';
      card.append(node('h3', offer.title),
        node('p', t(seller ? 'market.role_seller' : 'market.role_buyer', { other: short(seller ? current.buyerId : current.sellerId) })),
        node('p', t('market.offer_line', { amount: money(current.amount), state: state('state', current.decisionReason === 'countered' ? 'countered' : current.status) })));
      if (current.status === 'made') {
        if (current.listingChangedSinceOffer) card.append(node('p', t('market.listing_changed')));
        const actions = node('div'); actions.className = 'actions';
        const base = { offerId: offer.id, expectedRevision: offer.revision };
        if (seller) {
          actions.append(button(t('market.accept'), () => confirmed(`market-offer-${offer.id}`, t('market.accept_title'),
            t('market.confirm_amount', { wording: consentWording('offer'), amount: money(current.amount) }), t('market.accept'),
            () => change(offer.id, () => command('bazaar.offer.accept', { ...base, readConfirmed: true })))));
          actions.append(button(t('market.decline'), () => change(offer.id, () => command('bazaar.offer.reject', base))));
          const counter = labelled(t('market.counter_amount'), amountInput());
          card.append(counter.label);
          actions.append(button(t('market.counter'), () => change(offer.id, () => command('bazaar.negotiation.counter',
            { offerId: offer.id, expectedRevision: offer.revision, amount: amountOf(counter.control, current.amount.currency) }))));
        } else {
          notice(card, 'market.pending');
          actions.append(button(t('market.withdraw'), () => change(offer.id, () => command('bazaar.offer.withdraw', base))));
        }
        card.append(actions);
      }
      for (const chain of data.negotiations.filter((item) => item.data.rootOfferId === offer.id)) negotiationBlock(card, offer, chain);
      for (const deal of data.deals.filter((item) => item.data.contextRef.id === offer.id)) dealBlock(card, data, offer, deal);
      const streams = streamsOf(data, offer);
      if (data.statements.some((item) => streams.has(item.stream))) card.append(button(t('market.download'), () => run(() => exportFile(offer.id), { retry: true })));
      cards.push(card);
    }
    offers.replaceChildren(...(cards.length ? cards : [node('p', t('market.none'))]));
  }

  /** Expiry runs while the vault is open, and only when a record is due: every dispatched sweep is audited. */
  async function sweep(): Promise<void> {
    const due = await options.query('pwa.maintenance.due', {}) as MaintenanceDue;
    if (destroyed) return;
    if (due.offers) await command('bazaar.offer.sweep', {});
    if (due.negotiations) await command('bazaar.negotiation.sweep', {});
    if (due.payments) await command('market.pwa.sweep_payments', {});
  }

  async function refresh(): Promise<void> {
    if (destroyed) return;
    await whileLoading(offers, async () => {
      await sweep();
      const data = await load();
      const next = JSON.stringify(data);
      if (destroyed || next === rendered) return;
      render(data); rendered = next;
    });
  }
  return { refresh, destroy() { destroyed = true; container.replaceChildren(); } };
}
