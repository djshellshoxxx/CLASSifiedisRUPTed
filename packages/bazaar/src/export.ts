// F10.S01.M03 export sections of bazaar (CTR-IOX-001 IOX-5): listings with their history, terms, variants, inventory, offers and negotiations.
import { dataExport } from '@classrup/privacy';
import { archiveRecordRepo, inventoryHoldRepo, listingRepo, listingRevisionRepo, publicationRepo } from './listings/index.ts';
import { publicationRecordRepo } from './listings/publish/index.ts';
import { sellTermsRepo } from './listing_types/sell/index.ts';
import { wantSpecRepo } from './listing_types/wanted/index.ts';
import { giveawayRequestRepo, giveawayStatementRepo, giveawayTermsRepo } from './listing_types/giveaway/index.ts';
import { inventoryItemRepo, inventoryLeaseRepo, peerReservationRepo } from './inventory/availability/index.ts';
import { variantRepo } from './inventory/variants/index.ts';
import { offerIntakeQuarantineRepo, offerRepo, pricingStatementRepo } from './pricing/offers/index.ts';
import { negotiationRepo, roundRepo } from './pricing/negotiation/index.ts';

type Data = Record<string, unknown>;
const owned = (data: Data, { ownerDid }: { ownerDid: string }): boolean => data['ownerId'] === ownerDid;
const party = (data: Data | undefined, did: string): boolean => data?.['buyerId'] === did || data?.['sellerId'] === did;
const giveawayParty = (data: Data | undefined, did: string): boolean => data?.['giverId'] === did || data?.['requesterId'] === did;
const author = (data: Data): unknown => (data['envelope'] as Data | undefined)?.['author'];

const section = dataExport.recordSection;

export const bazaarExportSections = [
  section({ name: 'bazaar.listings', moduleId: 'F01.S01.M01', records: [
    { repo: listingRepo, schema: 'classrup.bazaar.listing_record/v1', class: 'P3', mine: owned },
    { repo: sellTermsRepo, schema: 'classrup.bazaar.sell_terms/v1', class: 'P3', mine: owned },
    { repo: wantSpecRepo, schema: 'classrup.bazaar.want_spec/v1', class: 'P3', mine: owned },
    { repo: giveawayTermsRepo, schema: 'classrup.bazaar.giveaway_terms/v1', class: 'P3', mine: owned },
    { repo: giveawayRequestRepo, schema: 'classrup.bazaar.giveaway_request_record/v1', class: 'P2', mine: (data, { ownerDid }) => giveawayParty(data, ownerDid) },
    { repo: giveawayStatementRepo, schema: 'classrup.bazaar.giveaway_statement/v1', class: 'P2',
      mine: (data, { ownerDid, get }) => author(data) === ownerDid || giveawayParty(get(giveawayRequestRepo.type, String(data['requestId'])), ownerDid) },
    { repo: variantRepo, schema: 'classrup.bazaar.variant/v1', class: 'P3', mine: owned },
  ], excluded: { 'bazaar.giveaway_quarantine': 'log of rejected inbound giveaway statements' } }),
  section({ name: 'bazaar.listing_revisions', moduleId: 'F01.S01.M02', records: [{ repo: listingRevisionRepo, schema: 'classrup.bazaar.listing_revision/v1', class: 'P1', mine: owned }] }),
  section({ name: 'bazaar.publications', moduleId: 'F01.S01.M03',
    records: [
      { repo: publicationRepo, schema: 'classrup.bazaar.publication/v1', class: 'P1', mine: (data, { ownerDid }) => author(data) === ownerDid },
      { repo: publicationRecordRepo, schema: 'classrup.bazaar.publication_record/v1', class: 'P1', mine: owned },
    ],
    excluded: {
      'bazaar.relay_notice_quarantine': 'log of rejected inbound relay notices',
      'bazaar.relay_notice_seen': 'replay-deduplication index of accepted relay notices',
    } }),
  section({ name: 'bazaar.archive_records', moduleId: 'F01.S01.M04', records: [{ repo: archiveRecordRepo, schema: 'classrup.bazaar.archive_record/v1', class: 'P1', mine: owned }] }),
  section({ name: 'bazaar.inventory_holds', moduleId: 'F01.S03.M01', records: [
    { repo: inventoryHoldRepo, schema: 'classrup.bazaar.inventory_hold/v1', class: 'P2', mine: owned },
    { repo: inventoryItemRepo, schema: 'classrup.bazaar.inventory_item/v1', class: 'P2', mine: owned },
    { repo: inventoryLeaseRepo, schema: 'classrup.bazaar.inventory_lease/v1', class: 'P2', mine: owned },
    { repo: peerReservationRepo, schema: 'classrup.bazaar.peer_reservation/v1', class: 'P2',
      mine: (data, { ownerDid }) => data['ownerId'] === ownerDid || data['issuerDid'] === ownerDid },
  ], excluded: { 'bazaar.inventory_quarantine': 'log of rejected inbound peer reservation statements' } }),
  section({ name: 'bazaar.offers', moduleId: 'F01.S04.M01', records: [
    { repo: offerRepo, schema: 'classrup.bazaar.offer_record/v1', class: 'P2', mine: (data, { ownerDid }) => party(data, ownerDid) },
    { repo: pricingStatementRepo, schema: 'classrup.bazaar.pricing_statement_record/v1', class: 'P2',
      mine: (data, { ownerDid, get }) => author(data) === ownerDid
        || [offerRepo.type, negotiationRepo.type].some((type) => party(get(type, String(data['subjectId'])), ownerDid)) },
    { repo: offerIntakeQuarantineRepo, schema: 'classrup.bazaar.intake_quarantine/v1', class: 'P2' },
  ], excluded: { 'bazaar.pricing_quarantine': 'log of rejected inbound statements' } }),
  section({ name: 'bazaar.negotiations', moduleId: 'F01.S04.M02', records: [
    { repo: negotiationRepo, schema: 'classrup.bazaar.negotiation/v1', class: 'P2', mine: (data, { ownerDid }) => party(data, ownerDid) }] }),
  section({ name: 'bazaar.negotiation_rounds', moduleId: 'F01.S04.M02', records: [
    { repo: roundRepo, schema: 'classrup.bazaar.negotiation_round_record/v1', class: 'P2',
      mine: (data, { ownerDid, get }) => party(get(negotiationRepo.type, String(data['negotiationId'])), ownerDid) }] }),
];

bazaarExportSections.forEach(dataExport.registerExportSection);
