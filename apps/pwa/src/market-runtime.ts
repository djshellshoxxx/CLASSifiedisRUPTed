// Composes offers, negotiation and noncustodial payments for one unlocked vault. No network and no chain
// verifier: claims stay unverified, and every statement for the other party is a signed file.
import { defineCommand, defineQuery, ok, z, type CommandContext, type ReadScope, type RepoDef, type StoredRecord, type WriteScope } from '../../../packages/kernel/src/index.ts';
import {
  allRows, inventoryHoldRepo, listingRepo, listingTerms, negotiationConsentSubject, negotiationConsentWording, negotiationDefinitions, negotiationRepo,
  offerConsentSubject, offerConsentWording, offerDefinitions, offerRepo, createOfferContextTerms, consentPortFrom, roundRepo, termsDiffer,
  NEGOTIATION_CONSENT_KEY, OFFER_CONSENT_KEY, type ListingView, type PricingPorts,
} from '../../../packages/bazaar/src/index.ts';
import {
  cryptoMethodRule, cryptoRequestDefinitions, cryptoRequestRepo, cryptoRequestStatementHandler, currencyDefinitions, currencyRepo, currencySeedRepo, dealLiveUntil, dealRepo,
  noncustodialDefinitions, paymentClaimRepo, storedStatementEnvelopeSchema, verifyCurrencySnapshot, verifyStatementSignature,
  type DealPort, type VerifiedCurrencySnapshot,
} from '../../../packages/commerce/src/index.ts';
import { consentDefinitions } from '../../../packages/comms/src/index.ts';
import { retainedListingRepo } from '../../../packages/discovery/src/index.ts';
import { sha256 } from '../../../packages/security/src/index.ts';
import { loadShellCatalog, PSEUDO_LOCALES, SHIPPED_LOCALES } from '../../../packages/i18n/src/index.ts';
import type { UnlockedVault } from '../../../packages/vault/src/index.ts';
import { CRYPTO_ASSETS, CURRENCY_CODES, CURRENCY_SNAPSHOT, decimalsOf, PAYMENT_METHODS } from './market-currency.ts';
import { createStatementSigning, outboundRepo } from './market-statements.ts';
import { allTableRows } from './maintenance.ts';
import { bytesToHex } from './ui-dom.ts';
import { t, type ShellKey } from './ui-text.ts';

const WORDING: Readonly<Record<string, ShellKey>> = {
  [OFFER_CONSENT_KEY]: 'market.consent_offer', [NEGOTIATION_CONSENT_KEY]: 'market.consent_negotiation',
};
const textHash = (text: string) => bytesToHex(sha256(new TextEncoder().encode(text)));
/** The consent text the user reads before accepting, in their language. */
export const consentWording = (key: 'offer' | 'negotiation'): string => t(`market.consent_${key}`);

/** A stable canonical UUID for this vault's payment records; the storage tenant stays the principal. */
function vaultScopeId(principal: string): string {
  const bytes = sha256(new TextEncoder().encode(`classrup.pwa.vault-scope/v1\0${principal}`)).slice(0, 16);
  bytes[6] = 0x70 | (bytes[6]! & 0x0f);
  bytes[8] = 0x80 | (bytes[8]! & 0x3f);
  const text = bytesToHex(bytes);
  return `${text.slice(0, 8)}-${text.slice(8, 12)}-${text.slice(12, 16)}-${text.slice(16, 20)}-${text.slice(20)}`;
}

/** The currency module reads the vault id off the storage tenant, which here is the principal. */
function vaultCurrencyRows<S extends ReadScope>(scope: S, vaultId: string): S {
  const move = <T>(row: StoredRecord<T>): StoredRecord<T> => ({ ...row, tenantId: vaultId });
  return { ...scope, repo<T, K extends string>(def: RepoDef<T, K>) {
    const repo = scope.repo(def);
    if (def.type !== currencyRepo.type) return repo;
    return { ...repo,
      get(id: string) { const row = repo.get(id); return row && move(row); },
      query(query: Parameters<typeof repo.query>[0]) {
        const page = repo.query(query);
        return page.ok ? ok({ ...page.value, items: page.value.items.map(move) }) : page;
      } };
  } };
}

const mailbox = (did: string) => ({ relayId: 'signed-file', mailboxId: did });

const rowsOf = allTableRows;

/**
 * MNY-2: a vault seeded by an earlier release gains the currencies added since. seed() refuses a second snapshot, so the
 * missing rows are added here. A definition already stored (kind and decimals) is never changed.
 */
export function upgradeCurrencies(ctx: Pick<CommandContext, 'tx' | 'ids'>, snapshot: VerifiedCurrencySnapshot) {
  const seeds = ctx.tx.repo(currencySeedRepo);
  const state = seeds.get('seed');
  const { version, sourceUrl, assets } = snapshot.payload;
  if (!state || state.data.digest === snapshot.digest || state.data.version > version) return ok(undefined);
  const repo = ctx.tx.repo(currencyRepo);
  for (const asset of assets) {
    const page = repo.query({ where: { code: asset.code }, limit: 1 });
    if (!page.ok) return page;
    const row = page.value.items[0];
    const dated = asset.kind === 'fiat' ? { snapshotVersion: version } : {};
    if (row && (asset.kind !== 'fiat' || row.data.kind !== asset.kind || row.data.decimals !== asset.decimals)) continue;
    const saved = row ? repo.put(row.id, { ...row.data, ...dated }, { expectedRevision: row.revision })
      : repo.put(ctx.ids.next(), { ...asset, status: 'active', ...dated }, { expectedRevision: 0 });
    if (!saved.ok) return saved;
  }
  const moved = seeds.put('seed', { version, digest: snapshot.digest, signerDid: snapshot.signerDid, sourceUrl }, { expectedRevision: state.revision });
  return moved.ok ? ok(undefined) : moved;
}

export async function createMarketRuntime(session: Pick<UnlockedVault, 'principal' | 'identity'>, isBlocked: (did: string) => boolean) {
  const me = session.principal;
  const localPrincipal = () => me;
  const vaultId = vaultScopeId(me);
  const inVault = <C extends { readonly tenantId: string }>(ctx: C): C => ({ ...ctx, tenantId: vaultId });
  const signing = createStatementSigning(session.identity, (scope) => vaultCurrencyRows(scope, vaultId));
  const terms = createOfferContextTerms();
  const blocks = { isBlockedEither: (a: string, b: string) => isBlocked(a) || isBlocked(b) };

  const wording: ReturnType<typeof offerConsentWording>[] = [];
  for (const locale of [...SHIPPED_LOCALES, ...PSEUDO_LOCALES]) {
    const catalog = await loadShellCatalog(locale);
    const offerText = catalog['market.consent_offer'];
    const negotiationText = catalog['market.consent_negotiation'];
    if (typeof offerText !== 'string' || typeof negotiationText !== 'string') throw new Error('Missing consent wording');
    wording.push(offerConsentWording(textHash(offerText)), negotiationConsentWording(textHash(negotiationText)));
  }

  const snapshot = await verifyCurrencySnapshot(CURRENCY_SNAPSHOT, CURRENCY_SNAPSHOT.signerDid);
  if (!snapshot.ok) throw new Error('Bundled currency definitions failed verification');
  const commerce = noncustodialDefinitions({ localPrincipal, vaultId, statementPublisher: signing.publisher,
    contextTerms: terms.port, blockPort: blocks, statementHandlers: [cryptoRequestStatementHandler(vaultId)],
    // No chain verifier is configured here, so a crypto claim needs an open request and a transaction ID the payer vouches for.
    methodRule: cryptoMethodRule({ verifierConfigured: () => false }) });
  const requests = cryptoRequestDefinitions({ localPrincipal, vaultId, statementPublisher: signing.publisher, claims: commerce,
    clock: { now: () => Date.now() } });
  const currencies = currencyDefinitions({ localPrincipal, vaultId, snapshot: snapshot.value,
    configuredChains: ['bitcoin-mainnet', 'ethereum-mainnet'], allowedCurrencies: CURRENCY_CODES, cryptoEnabled: () => false });

  const consent = consentDefinitions({ localPrincipal, signer: session.identity, wording,
    subject: (tx, type, ref, revision) => type === 'bazaar_offer' ? offerConsentSubject(tx, ref, revision)
      : type === 'bazaar_negotiation' ? negotiationConsentSubject(tx, ref, revision) : undefined });

  /** The buyer's view of a verified peer listing. Listings carry no sell terms yet, so the alpha terms apply. */
  function listingView(tx: ReadScope, listingId: string, of: Parameters<PricingPorts['listingView']>[2]): ListingView | undefined {
    // Retained rows are per owner: another peer may publish the same listingId and must not stand in for the seller.
    const row = rowsOf(tx, retainedListingRepo).find((item) => item.data.listingId === listingId && item.data.ownerId !== me
      && ('sellerId' in of ? item.data.ownerId === of.sellerId : item.data.cid === of.listingCid));
    if (!row) return undefined;
    const listing = row.data.projection;
    return { sellerId: row.data.ownerId, listingCid: row.data.cid, revision: row.data.remoteRevision, kind: listing?.kind ?? 'sell',
      categoryId: listing?.categoryId ?? '', ...(listing?.condition ? { condition: listing.condition } : {}),
      ...(listing?.value ? { value: listing.value } : {}), acceptedCurrencies: CURRENCY_CODES, negotiable: true,
      paymentMethods: PAYMENT_METHODS, assets: CRYPTO_ASSETS, inStock: listing?.availability === 'available',
      expiresAt: listing?.expiresAt ?? new Date(0).toISOString(), tombstoned: !listing || row.data.conflicted,
      mailboxes: [mailbox(row.data.ownerId)] };
  }

  const deals: PricingPorts['deals'] & Pick<DealPort, 'unfreeze'> = {
    liveUntil: (ctx, dealId) => dealLiveUntil(ctx.tx, dealId, ctx.clock.now()),
    open: (ctx, input) => commerce.dealPort.open(inVault(ctx), input),
    cancel: (ctx, dealId, reason) => commerce.dealPort.cancel(inVault(ctx), dealId, reason),
    unfreeze: (ctx, dealId) => commerce.dealPort.unfreeze(inVault(ctx), dealId),
  };
  const ports: PricingPorts = {
    localPrincipal, publisher: signing.publisher, blocks, deals, consent: consentPortFrom(consent),
    async verifyStatement(input) {
      const envelope = storedStatementEnvelopeSchema.parse(input);
      if (!verifyStatementSignature(envelope)) throw new Error('Invalid signature');
      return envelope;
    },
    // No conflict detector is composed in this app, so nothing can be reported as frozen.
    conflicts: { isFrozen: () => ok({ frozen: false }) },
    maxAmount(currency) { const decimals = decimalsOf(currency); return decimals === undefined ? undefined : 10n ** BigInt(decimals + 12); },
    sellTerms: () => ({ acceptedCurrencies: CURRENCY_CODES, negotiable: true, paymentMethods: PAYMENT_METHODS, assets: CRYPTO_ASSETS }),
    listingView,
    ownMailboxes: () => [mailbox(me)],
    consentTextHash(key) { const text = WORDING[key]; return text ? textHash(t(text)) : undefined; },
  };
  const offers = offerDefinitions({ ...ports, contextTerms: terms });
  const negotiation = negotiationDefinitions({ ...ports, contextTerms: terms, closeRootOffer: offers.closeAsCountered });

  /** Payment definitions see the vault scope id; storage stays scoped to the principal. */
  function compose<D extends { readonly kind: string; readonly handler: (...args: never[]) => unknown }>(definition: D, payments: boolean): D {
    if (definition.kind === 'query' && !payments) return definition;
    const run = definition.handler as unknown as (ctx: { readonly tenantId: string; readonly tx: ReadScope }, input: unknown) => unknown;
    const handler = (ctx: { readonly tenantId: string; readonly tx: WriteScope }, input: unknown) => {
      const scoped = payments ? inVault(ctx) : ctx;
      if (definition.kind === 'query') return run({ ...scoped, tx: vaultCurrencyRows(ctx.tx, vaultId) }, input);
      return signing.signed(ctx.tx, (tx) => run({ ...scoped, tx } as typeof scoped, input) as Promise<{ ok: boolean }>);
    };
    return Object.freeze({ ...definition, handler }) as unknown as D;
  }

  /** Seeds the bundled currencies and rebuilds the in-memory statement chain positions. */
  const prepare = defineCommand({ name: 'market.pwa.prepare', module: 'F09.S03.M01', capability: 'market.pwa.prepare', idempotent: true,
    input: z.strictObject({}),
    handler(ctx: CommandContext) {
      const upgraded = upgradeCurrencies(ctx, snapshot.value);
      if (!upgraded.ok) return upgraded;
      const seeded = currencies.seed(inVault(ctx));
      // A newer snapshot than this release's stays readable; it must not stop the vault from opening.
      if (!seeded.ok && seeded.error.code !== 'PRECONDITION_FAILED') return seeded;
      for (const { data: deal } of rowsOf(ctx.tx, dealRepo)) {
        for (const envelope of [deal.dealEnvelope, ...Object.values(deal.cancelEnvelopes ?? {}), ...Object.values(deal.completionEnvelopes ?? {})]) {
          if (envelope) commerce.restoreChainPosition(storedStatementEnvelopeSchema.parse(envelope), deal.id);
        }
      }
      for (const { data: claim } of rowsOf(ctx.tx, paymentClaimRepo)) {
        for (const envelope of [claim.claimEnvelope, claim.ackEnvelope, claim.disputeEnvelope]) {
          if (envelope) commerce.restoreChainPosition(storedStatementEnvelopeSchema.parse(envelope), claim.dealId);
        }
      }
      for (const { data: request } of rowsOf(ctx.tx, cryptoRequestRepo)) {
        for (const envelope of [request.requestEnvelope, request.cancelEnvelope]) {
          if (envelope) commerce.restoreChainPosition(storedStatementEnvelopeSchema.parse(envelope), request.dealId);
        }
      }
      return ok({});
    } });
  const sweepPayments = defineCommand({ name: 'market.pwa.sweep_payments', module: 'F09.S01.M01', capability: 'market.pwa.sweep', idempotent: true,
    input: z.strictObject({}),
    handler(ctx) {
      const swept = commerce.sweepExpired(inVault(ctx));
      if (!swept.ok) return swept;
      // A payment request left open past its expiry would refuse a new one for the same obligation.
      const requested = requests.sweepExpired(inVault(ctx));
      return requested.ok ? ok({ ...swept.value, expiredRequests: requested.value.expired }) : requested;
    } });

  const overview = defineQuery({ name: 'market.pwa.overview', module: 'F01.S04.M01', capability: 'market.pwa.read', input: z.strictObject({}),
    handler(ctx) {
      const now = ctx.clock.now();
      const retained = rowsOf(ctx.tx, retainedListingRepo);
      const title = (listingId: string, sellerId: string) => (sellerId === me ? ctx.tx.repo(listingRepo).get(listingId)?.data.title
        : retained.find((row) => row.data.ownerId === sellerId && row.data.listingId === listingId)?.data.projection?.title) ?? listingId;
      const numbered = <T>(row: StoredRecord<T>) => ({ id: row.id, revision: row.revision, data: row.data });
      const offerRows = rowsOf(ctx.tx, offerRepo).filter((row) => !row.data.hiddenFromSeller)
        .sort((a, b) => b.data.createdAt.localeCompare(a.data.createdAt) || b.id.localeCompare(a.id));
      return ok({
        listings: retained.flatMap(({ data }) => {
          const listing = data.projection;
          return listing && !data.conflicted && data.ownerId !== me && !isBlocked(data.ownerId) && listing.kind === 'sell'
            && listing.availability === 'available' && Date.parse(listing.expiresAt) > now
            ? [{ listingId: data.listingId, listingCid: data.cid, title: listing.title, currency: listing.value?.currency ?? 'CAD' }] : [];
        }),
        offers: offerRows.map((row) => {
          const offer = row.data;
          let reconfirm: { listingCid: string; listingRevision: number; currentTerms: ReturnType<typeof listingTerms>; available: boolean } | undefined;
          let sellerTermsChanged = false;
          if (offer.status === 'made' && offer.localRole === 'buyer') {
            const view = listingView(ctx.tx, offer.listingId, { sellerId: offer.sellerId });
            if (view) {
              const currentTerms = listingTerms(view);
              if (view.revision > offer.listingRevisionAtOffer && termsDiffer(offer.listingTerms, currentTerms)) {
                const available = view.kind === 'sell' && !view.tombstoned && view.inStock
                  && Date.parse(view.expiresAt) > now && view.acceptedCurrencies.includes(offer.amount.currency);
                reconfirm = { listingCid: view.listingCid, listingRevision: view.revision, currentTerms, available };
              }
            }
          } else if (offer.status === 'made' && offer.localRole === 'seller') {
            const owned = ctx.tx.repo(listingRepo).get(offer.listingId);
            sellerTermsChanged = !!owned && termsDiffer(offer.listingTerms, listingTerms(owned.data));
          }
          return {
            ...numbered(row),
            title: title(offer.listingId, offer.sellerId),
            ...(reconfirm ? { reconfirm } : {}),
            ...(sellerTermsChanged ? { sellerTermsChanged } : {}),
          };
        }),
        negotiations: rowsOf(ctx.tx, negotiationRepo).map((row) => {
          const hold = row.data.holdId ? ctx.tx.repo(inventoryHoldRepo).get(row.data.holdId) : undefined;
          const holdActive = !!hold && hold.data.state === 'active' && Date.parse(hold.data.expiresAt) > now;
          return { ...numbered(row), holdActive,
            rounds: allRows((cursor) => ctx.tx.repo(roundRepo).query({ where: { negotiation: row.id }, limit: 500, ...(cursor ? { cursor } : {}) }))
              .map((round) => round.data).sort((a, b) => a.roundNo - b.roundNo) };
        }),
        deals: rowsOf(ctx.tx, dealRepo).map(numbered),
        claims: rowsOf(ctx.tx, paymentClaimRepo).map(numbered),
        requests: rowsOf(ctx.tx, cryptoRequestRepo).map(numbered),
        statements: rowsOf(ctx.tx, outboundRepo).map((row) => row.data)
          .sort((a, b) => a.envelope.createdAt.localeCompare(b.envelope.createdAt) || a.envelope.seq - b.envelope.seq),
      });
    } });

  return {
    definitions: [
      ...consent.all.map((definition) => compose(definition, false)),
      ...offers.all.map((definition) => compose(definition, false)),
      ...negotiation.all.map((definition) => compose(definition, false)),
      ...commerce.all.map((definition) => compose(definition, true)),
      ...requests.all.map((definition) => compose(definition, true)),
      ...currencies.all.map((definition) => compose(definition, true)),
      prepare, compose(sweepPayments, true), overview,
    ],
  };
}
