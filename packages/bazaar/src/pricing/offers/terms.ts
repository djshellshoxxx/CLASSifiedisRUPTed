import { appError, canonicalJson, err, ok, type ReadScope } from '@classrup/kernel';
import type { ContextTermsPort, DealContextRef, DealObligation, DealParty } from '@classrup/commerce';
import type { consent } from '@classrup/comms';
import { OFFER_CONSENT_KEY, offerRepo, type Offer } from './schema.ts';

/** Registered by F01.S04.M02 so a Deal on an accepted round verifies without a reverse dependency. */
export interface NegotiationTermsPort {
  /** `agreeable` is false once the chain can no longer support opening a Deal on this round. */
  terms(tx: ReadScope, rootOfferId: string, roundCid: string): { readonly amount: Offer['amount']; readonly agreeable: boolean } | undefined;
}

export function offerDealTerms(offer: Offer, amount: Offer['amount'] = offer.amount): { parties: DealParty[]; obligations: DealObligation[] } {
  return {
    parties: [{ did: offer.buyerId, role: 'payer' }, { did: offer.sellerId, role: 'payee' }],
    obligations: [{ obligationId: 'o1', payerId: offer.buyerId, payeeId: offer.sellerId, amount,
      ...(offer.asset ? { asset: offer.asset } : {}), purpose: 'goods', allowedMethods: [...offer.paymentMethods] }],
  };
}

const byDid = (parties: readonly DealParty[]) => canonicalJson([...parties].sort((a, b) => a.did.localeCompare(b.did)));

/**
 * F09.S01.M01 ContextTermsPort for context type offer. Commerce passes its transaction; a caller without one binds it
 * with `within`. With neither, every context is unknown (fails closed).
 */
export function createOfferContextTerms() {
  let scope: ReadScope | undefined;
  let negotiation: NegotiationTermsPort | undefined;
  function resolve(ref: DealContextRef, contextCid: string, tx: ReadScope | undefined = scope) {
    if (ref.type !== 'offer' || !tx) return undefined;
    const offer = tx.repo(offerRepo).get(ref.id)?.data;
    if (!offer) return undefined;
    if (contextCid === offer.offerCid) return { offer, amount: offer.amount, agreeable: ['made', 'accepted', 'frozen'].includes(offer.status) };
    const round = negotiation?.terms(tx, ref.id, contextCid);
    return round ? { offer, ...round } : undefined;
  }
  const port: ContextTermsPort = {
    registeredTypes: () => ['offer'],
    openerRole: () => 'listing_author',
    ownerRole: () => 'listing_author',
    resolveContext(ref, contextCid, tx) {
      const found = resolve(ref, contextCid, tx);
      return found ? ok({ openerDid: found.offer.sellerId, ownerDid: found.offer.sellerId }) : err(appError('NOT_FOUND'));
    },
    verify(ref, contextCid, parties, obligations, tx) {
      const found = resolve(ref, contextCid, tx);
      // Identity (resolveContext) outlives the negotiation; only opening terms require a live agreement.
      if (!found?.agreeable) return err(appError('NOT_FOUND'));
      const expected = offerDealTerms(found.offer, found.amount);
      return byDid(parties) === byDid(expected.parties) && canonicalJson(obligations) === canonicalJson(expected.obligations)
        ? ok(undefined) : err(appError('CONFLICT_STATE'));
    },
  };
  return {
    port,
    registerNegotiationTerms(next: NegotiationTermsPort) { negotiation = next; },
    within<T>(tx: ReadScope, run: () => T): T {
      const previous = scope;
      scope = tx;
      try { return run(); } finally { scope = previous; }
    },
  };
}
export type OfferContextTerms = ReturnType<typeof createOfferContextTerms>;

/** F08.S02.M02 ConsentSubjectPort for bazaar_offer. */
export function offerConsentSubject(tx: ReadScope, ref: string, revision?: number): consent.ConsentSubject | undefined {
  if (revision !== undefined && revision !== 1) return undefined;
  const offer = tx.repo(offerRepo).get(ref)?.data;
  if (!offer) return undefined;
  return { revision: 1, currentRevision: 1, hash: offer.subjectHash, committed: offer.status === 'accepted',
    participants: [{ did: offer.buyerId, roles: ['buyer'] }, { did: offer.sellerId, roles: ['seller'] }] };
}

export const offerConsentWording = (textHash: string): consent.ConsentWording => ({ key: OFFER_CONSENT_KEY, subjectType: 'bazaar_offer', textHash, roles: ['seller'] });
