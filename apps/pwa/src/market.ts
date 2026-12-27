// Offers, counter-offers and payment records between two people. Everything leaves as a signed file the user sends.
import { minorAmountPattern, uuidv7, createUuidV7Generator, z } from '../../../packages/kernel/src/index.ts';
import type { ListingTerms, Negotiation, NegotiationRound, Offer } from '../../../packages/bazaar/src/index.ts';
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
export interface ReconfirmContext {
  readonly listingCid: string;
  readonly listingRevision: number;
  readonly currentTerms: ListingTerms;
  readonly available: boolean;
}
interface Overview {
  readonly listings: readonly { listingId: string; listingCid: string; title: string; currency: string }[];
  readonly offers: readonly (Row<Offer> & { readonly title: string; readonly reconfirm?: ReconfirmContext; readonly sellerTermsChanged?: boolean })[];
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
const exactAmount = (value: { readonly amount: string; readonly currency: string }): string => {
  const spec = isoSpecOf(value.currency);
  const locale = typeof navigator === 'object' && navigator.language ? navigator.language : 'en';
  const formatted = spec ? formatMoney(value, spec, locale, { display: 'code' }) : undefined;
  return formatted?.ok ? formatted.value : t('money.minor_units', { amount: value.amount, currency: value.currency });
};
const money = (value: { readonly amount: string; readonly currency: string }): string =>
  // UX-4: these are the exact figures both people sign, never a quote or a conversion.
  t('money.signed_exact', { amount: exactAmount(value) });
const conditionLabel = (value: string | undefined): string => {
  if (!value) return t('market.term_none');
  const key = `shell.condition_${value}`;
  return hasShellKey(key) ? t(key) : value;
};
/** Summarizes every material listing term difference between the offer snapshot and the updated listing. */
export function describeListingTermChanges(before: ListingTerms, after: ListingTerms): string[] {
  const changes: string[] = [];
  if ((before.condition ?? '') !== (after.condition ?? '')) {
    changes.push(t('market.term_condition', { before: conditionLabel(before.condition), after: conditionLabel(after.condition) }));
  }
  if ((before.value?.amount ?? '') !== (after.value?.amount ?? '') || (before.value?.currency ?? '') !== (after.value?.currency ?? '')) {
    changes.push(t('market.term_value', {
      before: before.value ? exactAmount(before.value) : t('market.term_none'),
      after: after.value ? exactAmount(after.value) : t('market.term_none'),
    }));
  }
  if (before.categoryId !== after.categoryId) {
    changes.push(t('market.term_category', { before: before.categoryId, after: after.categoryId }));
  }
  return changes;
}
const streamsOfOffer = (data: Pick<Overview, 'deals'>, offer: Row<Offer>) => new Set([offer.data.streamId,
  ...data.deals.filter((deal) => deal.data.contextRef.id === offer.id).map((deal) => deriveDealStream(deal.id))]);
/**
 * Orders every signed statement needed for one offer. When a buyer reconfirmed after a material listing change,
 * the prior withdrawn offer's stream is placed strictly before the replacement offer so the seller always processes
 * the withdrawal before the new offer even when both were signed within the same millisecond.
 */
export function exportStatementsForOffer(
  data: Pick<Overview, 'offers' | 'deals' | 'statements'>,
  offerId: string,
  priorOfferId?: string,
  now = Date.now(),
): StoredStatementEnvelope[] {
  const offer = data.offers.find((row) => row.id === offerId);
  if (!offer) return [];
  const priorStreams = new Set<string>();
  if (offer.data.localRole === 'buyer') {
    for (const prior of data.offers) {
      if (prior.id === offer.id || prior.data.localRole !== 'buyer') continue;
      if (prior.data.listingId !== offer.data.listingId || prior.data.sellerId !== offer.data.sellerId) continue;
      if (prior.data.status !== 'withdrawn' || !prior.data.withdrawalCid) continue;
      if (prior.id === priorOfferId || Date.parse(prior.data.expiresAt) > now) priorStreams.add(prior.data.streamId);
    }
  }
  const currentStreams = streamsOfOffer(data, offer);
  const prior = data.statements
    .filter((item) => priorStreams.has(item.stream))
    .sort((a, b) => a.stream.localeCompare(b.stream) || a.envelope.seq - b.envelope.seq);
  const current = data.statements.filter((item) => currentStreams.has(item.stream));
  const seen = new Set<string>();
  const ordered: StoredStatementEnvelope[] = [];
  for (const item of [...prior, ...current]) {
    if (seen.has(item.envelope.cid)) continue;
    seen.add(item.envelope.cid);
    ordered.push(item.envelope);
  }
  return ordered;
}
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
  const button = (text: string, fn: (trigger: HTMLButtonElement) => void, secondary = false): HTMLButtonElement => {
    const element = node('button', text); element.type = 'button'; if (secondary) element.className = 'secondary';
    element.addEventListener('click', () => fn(element)); return element;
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
  const actionRow = (...elements: HTMLElement[]): HTMLDivElement => {
    const row = node('div'); row.className = 'actions'; row.append(...elements); return row;
  };
  const copyAddress = async (value: string, source: HTMLElement): Promise<void> => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
        if (!destroyed) options.message(t('market.address_copied'));
        return;
      }
    } catch { /* fall through to manual selection fallback */ }
    try {
      const selection = window.getSelection?.();
      if (selection && document.createRange) {
        const range = document.createRange();
        range.selectNodeContents(source);
        selection.removeAllRanges();
        selection.addRange(range);
      }
    } catch { /* selection fallback is best-effort */ }
    if (!destroyed) options.message(t('market.copy_fallback'));
  };

  const root = node('section');
  root.append(node('h2', t('market.title')), node('p', t('market.intro')));
  const file = node('input'); file.type = 'file'; file.accept = '.json,application/json';
  root.append(labelled(t('market.import'), file).label);
  const form = node('form');
  const listing = labelled(t('market.listing'), node('select'));
  const amount = labelled(t('market.amount'), amountInput());
  const currency = labelled(t('market.currency'), node('select'));
  currency.control.required = true;
  for (const code of CURRENCY_CODES) { const option = node('option', code); option.value = code; currency.control.append(option); }
  currency.control.value = '';
  // Start with the selected listing's currency; a buyer can still explicitly choose a different one.
  listing.control.addEventListener('change', () => {
    currency.control.value = listing.control.selectedOptions[0]?.dataset['currency'] ?? '';
  });
  const submit = node('button', t('market.make')); submit.type = 'submit';
  form.append(listing.label, amount.label, currency.label, submit);
  const offers = node('div'); offers.className = 'cards';
  root.append(form, node('p', t('market.make_note')), offers);
  container.replaceChildren(root);

  async function load(): Promise<Overview> { return await options.query('market.pwa.overview', {}) as Overview; }
  const focusOffer = (offerId: string): void => {
    if (destroyed) return;
    const heading = offers.querySelector<HTMLElement>(`article[data-offer-id="${offerId}"] h3`);
    if (heading?.isConnected) heading.focus();
  };

  /** Everything this vault has signed for one offer, so a single file always brings the other side up to date. */
  async function exportFile(offerId: string, priorOfferId?: string): Promise<void> {
    const data = await load();
    if (destroyed) return;
    const statements = exportStatementsForOffer(data, offerId, priorOfferId);
    if (statements.length) options.download(`classrup-offer-${offerId.slice(-12)}.json`, { format: EXCHANGE_FORMAT, statements });
  }
  /** Runs one change, shows it, and hands the user the file to send. */
  const change = (offerId: string, fn: () => Promise<unknown>) => run(async () => {
    await fn(); await refresh(); await exportFile(offerId); focusOffer(offerId); options.message(t('market.send_file'));
  });
  const confirmed = (id: string, title: string, body: string, confirmLabel: string, fn: () => void, cancelLabel?: string, trigger?: HTMLElement | null) => {
    void confirmDestructive({ id, title, body, confirmLabel, ...(cancelLabel ? { cancelLabel } : {}), ...(trigger ? { trigger } : {}) })
      .then((yes) => { if (yes && !destroyed) fn(); });
  };
  /** UX-2: offline-pending and conflict states are spelled out on the record they belong to. */
  const notice = (card: HTMLElement, text: string, warning = false, id?: string): HTMLParagraphElement => {
    const line = node('p', text);
    line.className = warning ? 'note warning' : 'note';
    line.setAttribute('role', 'status');
    if (id) line.id = id;
    card.append(line);
    return line;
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
      form.reset(); await refresh(); await exportFile(made.offerId); focusOffer(made.offerId); options.message(t('market.send_file'));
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
          const streams = streamsOfOffer(data, offer);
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
    if (current.awaiting !== me) notice(card, t('market.pending'));
    const actions = node('div'); actions.className = 'actions';
    const base = { negotiationId: chain.id, expectedRevision: chain.revision };
    if (current.awaiting === me) {
      const latest = chain.rounds.find((round) => round.statementCid === current.lastRoundCid);
      if (latest) actions.append(button(t('market.accept_round'), (trigger) => confirmed(`market-round-${chain.id}`, t('market.accept_round_title'),
        t('market.confirm_amount', { wording: consentWording('negotiation'), amount: money(latest.amount) }), t('market.accept_round'),
        () => change(offer.id, () => command('bazaar.negotiation.accept', { ...base, roundNo: current.lastRoundNo,
          roundCid: current.lastRoundCid, listingRevision: current.listingRevision, readConfirmed: true })), undefined, trigger)));
      const counter = labelled(t('market.counter_amount'), amountInput());
      card.append(counter.label);
      actions.append(button(t('market.counter'), () => change(offer.id, () => command('bazaar.negotiation.counter',
        { ...base, amount: amountOf(counter.control, current.currency) }))));
      actions.append(button(t('market.reject_round'), () => change(offer.id, () => command('bazaar.negotiation.reject', base)), true));
    } else {
      actions.append(button(t('market.withdraw_round'), () => change(offer.id, () => command('bazaar.negotiation.withdraw', base)), true));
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
      const requestActions = actionRow(button(t('market.copy_address'), () => { void copyAddress(request.data.address, address); }, true));
      if (open && request.data.status === 'open' && request.data.payeeId === me && request.data.origin === 'local') {
        requestActions.append(button(t('market.cancel_request'), (trigger) => confirmed(`market-request-${request.id}`, t('market.cancel_request_title'),
          t('market.cancel_request_body'), t('market.cancel_request'),
          () => change(offer.id, () => command('commerce.crypto_request.cancel', { requestId: request.id, expectedRevision: request.revision })),
          t('market.keep'), trigger)));
      }
      card.append(requestActions);
    }
    for (const claim of claims) {
      card.append(node('p', t('market.claim_line', { method: methodName(claim.data.method), amount: money(claim.data.amount), state: claimState(claim.data, me) })));
      if (claim.data.txRef) {
        const ref = node('p', t('market.claim_ref', { ref: claim.data.txRef })); ref.className = 'mono';
        card.append(ref);
      }
      if (claim.data.forkDetected) notice(card, t('market.conflict'), true);
      else if (claim.data.status === 'claimed' && claim.data.payerId === me && open) notice(card, t('market.pending'));
      if (claim.data.payeeId === me && open && claim.data.method !== 'crypto' && claim.data.status === 'claimed') {
        card.append(actionRow(button(t('market.acknowledge'), (trigger) => confirmed(`market-ack-${claim.id}`, t('market.acknowledge_title'),
          t('market.acknowledge_body', { amount: money(claim.data.amount) }), t('market.acknowledge'),
          () => change(offer.id, () => command('commerce.payment.acknowledge', { claimId: claim.id, expectedRevision: claim.revision })), undefined, trigger))));
      }
      if (claim.data.payeeId === me && open && claim.data.status === 'claimed' && !claim.data.forkDetected && !claim.data.sendHold) {
        const reason = labelled(t('market.dispute_reason'), node('select'));
        for (const value of ['not_received', 'amount_wrong', 'other'] as const) {
          const option = node('option', t(`market.dispute_${value}`)); option.value = value; reason.control.append(option);
        }
        card.append(reason.label, actionRow(button(t('market.dispute'), (trigger) => {
          const chosen = reason.control.value;
          confirmed(`market-dispute-${claim.id}`, t('market.dispute_title'), t('market.dispute_body', { amount: money(claim.data.amount) }), t('market.dispute'),
            () => change(offer.id, () => command('commerce.payment.dispute', { claimId: claim.id, expectedRevision: claim.revision, reason: chosen })), undefined, trigger);
        })));
      }
    }
    if (!open) return;
    // A mutual cancellation needs both signatures, and no payment record may still be live.
    const asked = deal.data.cancelSigners.includes(me);
    if (asked) { notice(card, t('market.cancel_waiting')); notice(card, t('market.pending')); }
    else {
      const theyAsked = deal.data.cancelSigners.length > 0;
      if (theyAsked) notice(card, t('market.cancel_asked'));
      if (claims.every((claim) => claim.data.status === 'failed' || claim.data.status === 'expired')) {
        const text = t(theyAsked ? 'market.agree_cancel' : 'market.cancel_deal');
        card.append(actionRow(button(text, (trigger) => confirmed(`market-deal-${deal.id}`, t('market.cancel_deal_title'), t('market.cancel_deal_body'), text,
          () => change(offer.id, () => command('commerce.deal.cancel', { dealId: deal.id, expectedRevision: deal.revision })), t('market.keep'), trigger))));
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
      if (crypto) { const label = node('label'); label.className = 'check'; label.append(attested, ` ${t('market.txid_attest')}`); card.append(label); }
      card.append(node('p', t('market.record_note')), actionRow(button(t('market.record_sent'), () => {
        const chosen = method.control.value; const txRef = reference.control.value.trim(); const txidAttested = attested.checked;
        change(offer.id, () => command('commerce.payment.claim', { dealId: deal.id, obligationId: obligation.obligationId,
          method: chosen, amount: obligation.amount, ...(txRef ? { txRef } : {}), ...(crypto ? { txidAttested } : {}) }));
      })));
    }
    const asset = obligation.asset;
    if (!payer && crypto && asset?.chainId && !requests.some((request) => request.data.status === 'open' || request.data.status === 'claimed')) {
      const address = labelled(t('market.address'), node('input')); address.control.maxLength = 400; address.control.autocomplete = 'off';
      card.append(address.label, actionRow(button(t('market.create_request'), () => {
        const value = address.control.value.trim();
        change(offer.id, () => command('commerce.crypto_request.create', { dealId: deal.id, obligationId: obligation.obligationId,
          chainId: asset.chainId, asset: asset.code, address: value, amount: obligation.amount }));
      })));
    }
  }

  function render(data: Overview): void {
    const chosen = listing.control.value;
    const placeholder = node('option', t('market.choose_listing')); placeholder.value = '';
    listing.control.replaceChildren(placeholder, ...data.listings.map((item) => {
      const option = node('option', item.title); option.value = item.listingCid; option.dataset['currency'] = item.currency; return option;
    }));
    listing.control.value = data.listings.some((item) => item.listingCid === chosen) ? chosen : '';
    // Keep a deliberate alternative across refreshes of the same listing; clear it if the listing disappears.
    if (!listing.control.value) currency.control.value = '';
    const cards: HTMLElement[] = [];
    for (const offer of data.offers) {
      const current = offer.data;
      const seller = current.localRole === 'seller';
      const card = node('article'); card.className = 'card'; card.dataset.offerId = offer.id;
      const heading = node('h3', offer.title); heading.tabIndex = -1;
      card.append(heading,
        node('p', t(seller ? 'market.role_seller' : 'market.role_buyer', { other: short(seller ? current.buyerId : current.sellerId) })),
        node('p', t('market.offer_line', { amount: money(current.amount), state: state('state', current.decisionReason === 'countered' ? 'countered' : current.status) })));
      if (current.status === 'made') {
        const actions = node('div'); actions.className = 'actions';
        const base = { offerId: offer.id, expectedRevision: offer.revision };
        if (seller) {
          const changedNotice = current.listingChangedSinceOffer || offer.sellerTermsChanged
            ? notice(card, t('market.listing_changed'), true, `market-changed-${offer.id}`) : undefined;
          const acceptButton = button(t('market.accept'), (trigger) => confirmed(`market-offer-${offer.id}`, t('market.accept_title'),
            t('market.confirm_amount', { wording: consentWording('offer'), amount: money(current.amount) }), t('market.accept'),
            () => change(offer.id, () => command('bazaar.offer.accept', { ...base, readConfirmed: true })), undefined, trigger));
          if (offer.sellerTermsChanged) {
            acceptButton.disabled = true;
            if (changedNotice) acceptButton.setAttribute('aria-describedby', changedNotice.id);
          }
          actions.append(acceptButton);
          actions.append(button(t('market.decline'), () => change(offer.id, () => command('bazaar.offer.reject', base)), true));
          const counter = labelled(t('market.counter_amount'), amountInput());
          card.append(counter.label);
          actions.append(button(t('market.counter'), () => change(offer.id, () => command('bazaar.negotiation.counter',
            { offerId: offer.id, expectedRevision: offer.revision, amount: amountOf(counter.control, current.amount.currency) }))));
        } else {
          const reconfirm = offer.reconfirm;
          if (reconfirm) {
            const changes = describeListingTermChanges(current.listingTerms, reconfirm.currentTerms);
            notice(card, reconfirm.available
              ? t('market.listing_changed_buyer', { from: current.listingRevisionAtOffer, to: reconfirm.listingRevision })
              : t('market.listing_changed_unavailable'), true);
            if (changes.length) {
              card.append(node('p', t('market.changed_terms_heading')));
              const diffList = node('ul'); diffList.className = 'terms-diff';
              for (const item of changes) diffList.append(node('li', item));
              card.append(diffList);
            }
            if (reconfirm.available) {
              const reconfirmAmount = labelled(t('market.reconfirm_amount', { currency: current.amount.currency }), amountInput());
              reconfirmAmount.control.value = current.amount.amount;
              card.append(reconfirmAmount.label);
              actions.append(button(t('market.reconfirm'), (trigger) => {
                let nextAmount: { amount: string; currency: string };
                try { nextAmount = amountOf(reconfirmAmount.control, current.amount.currency); }
                catch (error) { run(async () => { throw error; }); return; }
                confirmed(`market-reconfirm-${offer.id}`, t('market.reconfirm_title'),
                  t('market.reconfirm_body', { amount: money(nextAmount), changes: changes.join('; ') }), t('market.reconfirm'),
                  () => run(async () => {
                    const made = z.object({ offerId: uuidv7() }).parse(await command('bazaar.offer.reconfirm', {
                      offerId: offer.id, expectedRevision: offer.revision, listingCid: reconfirm.listingCid, amount: nextAmount,
                    }));
                    await refresh();
                    await exportFile(made.offerId, offer.id);
                    focusOffer(made.offerId);
                    options.message(t('market.reconfirmed'));
                  }), undefined, trigger);
              }));
            }
          } else if (current.listingChangedSinceOffer) {
            notice(card, t('market.listing_changed'), true);
          } else {
            notice(card, t('market.pending'));
          }
          actions.append(button(t('market.withdraw'), () => change(offer.id, () => command('bazaar.offer.withdraw', base)), true));
        }
        card.append(actions);
      }
      for (const chain of data.negotiations.filter((item) => item.data.rootOfferId === offer.id)) negotiationBlock(card, offer, chain);
      for (const deal of data.deals.filter((item) => item.data.contextRef.id === offer.id)) dealBlock(card, data, offer, deal);
      if (exportStatementsForOffer(data, offer.id).length) {
        card.append(actionRow(button(t('market.download'), () => run(() => exportFile(offer.id), { retry: true }), true)));
      }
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
