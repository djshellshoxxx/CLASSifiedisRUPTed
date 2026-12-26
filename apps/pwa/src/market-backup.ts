// Backup coverage for offer, agreement and payment records. Without it, a vault holding them could not be exported.
import {
  negotiationRepo, offerIntakeQuarantineRepo, offerRepo, pricingQuarantineRepo, pricingStatementRepo, roundRepo,
} from '../../../packages/bazaar/src/index.ts';
import {
  chainObservationRepo, cryptoRequestRepo, currencyRepo, currencySeedRepo, dealRepo, paymentClaimRepo, verifyStatementSignature,
  type StoredStatementEnvelope,
} from '../../../packages/commerce/src/index.ts';
import { consent, consentCounterRepo, consentRepo } from '../../../packages/comms/src/index.ts';
import { listingQuarantineRepo } from '../../../packages/discovery/src/index.ts';
import { barterQuarantineRepo } from '../../../packages/mutiny/src/index.ts';
import type { RepoDef } from '../../../packages/kernel/src/index.ts';
import { backupCodec, type BackupCodec } from '../../../packages/vault/src/index.ts';
import { outboundRepo, statementChainRepo } from './market-statements.ts';

/** Restores a record only into the vault of a principal who is a party to it. */
function owned<T, K extends string>(repo: RepoDef<T, K>, parties: (data: T) => readonly string[]): BackupCodec {
  return { ...backupCodec(repo), async restoreData(input: unknown, principal: string) {
    const data = repo.schema.parse(input);
    if (!parties(data).includes(principal)) throw new Error('Backup record belongs to another principal');
    return data;
  } };
}
const signed = (envelope: StoredStatementEnvelope) => {
  if (!verifyStatementSignature(envelope)) throw new Error('Invalid signature');
};
const signedAll = (envelopes: readonly (StoredStatementEnvelope | undefined)[]) => {
  for (const envelope of envelopes) if (envelope) signed(envelope);
};

export const marketBackupCodecs: readonly BackupCodec[] = [
  owned(offerRepo, (offer) => [offer.localRole === 'buyer' ? offer.buyerId : offer.sellerId]),
  owned(negotiationRepo, (chain) => [chain.localRole === 'buyer' ? chain.buyerId : chain.sellerId]),
  { ...backupCodec(roundRepo), recordId: (input: unknown) => roundRepo.schema.parse(input).statementCid },
  { ...backupCodec(pricingStatementRepo),
    recordId: (input: unknown) => pricingStatementRepo.schema.parse(input).envelope.cid,
    async validate(input: unknown) { signed(pricingStatementRepo.schema.parse(input).envelope); } },
  backupCodec(pricingQuarantineRepo),
  backupCodec(offerIntakeQuarantineRepo),
  // One refused peer intake must not block the whole vault backup, so every quarantine type needs a codec.
  backupCodec(listingQuarantineRepo),
  backupCodec(barterQuarantineRepo),
  { ...owned(dealRepo, (deal) => deal.parties.map((party) => party.did)),
    recordId: (input: unknown) => dealRepo.schema.parse(input).id,
    async validate(input: unknown) {
      const deal = dealRepo.schema.parse(input);
      if (deal.signatureUnverifiableAfterPseudonymization) return;
      signedAll([deal.dealEnvelope, ...Object.values(deal.cancelEnvelopes ?? {}), ...Object.values(deal.completionEnvelopes ?? {})]);
    } },
  { ...owned(paymentClaimRepo, (claim) => [claim.payerId, claim.payeeId]),
    recordId: (input: unknown) => paymentClaimRepo.schema.parse(input).id,
    async validate(input: unknown) {
      const claim = paymentClaimRepo.schema.parse(input);
      if (claim.signatureUnverifiableAfterPseudonymization) return;
      signedAll([claim.claimEnvelope, claim.ackEnvelope, claim.disputeEnvelope]);
    } },
  { ...owned(cryptoRequestRepo, (request) => [request.payerId, request.payeeId]),
    recordId: (input: unknown) => cryptoRequestRepo.schema.parse(input).id,
    async validate(input: unknown) {
      const request = cryptoRequestRepo.schema.parse(input);
      signedAll([request.requestEnvelope, request.cancelEnvelope]);
    } },
  { ...backupCodec(chainObservationRepo), recordId: (input: unknown) => chainObservationRepo.schema.parse(input).id },
  backupCodec(currencyRepo),
  { ...backupCodec(currencySeedRepo), recordId: () => 'seed' },
  { ...backupCodec(consentRepo),
    recordId: (input: unknown) => consentRepo.schema.parse(input).statement.cid,
    async validate(input: unknown) {
      try { await consent.verifyConsentStatement(consentRepo.schema.parse(input).statement); }
      catch { throw new Error('Invalid signature'); }
    } },
  backupCodec(consentCounterRepo),
  { ...owned(outboundRepo, (row) => [row.envelope.author]),
    recordId: (input: unknown) => outboundRepo.schema.parse(input).envelope.cid,
    async validate(input: unknown) { signed(outboundRepo.schema.parse(input).envelope); } },
  { ...backupCodec(statementChainRepo), recordId: (input: unknown) => statementChainRepo.schema.parse(input).stream },
];
