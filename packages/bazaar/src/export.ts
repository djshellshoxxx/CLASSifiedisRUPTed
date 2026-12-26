// F10.S01.M03 export sections of bazaar (CTR-IOX-001 IOX-5): listings with their history, offers and negotiations.
import { dataExport } from '@classrup/privacy';
import { archiveRecordRepo, inventoryHoldRepo, listingRepo, listingRevisionRepo, publicationRepo } from './listings/index.ts';
import { offerIntakeQuarantineRepo, offerRepo, pricingStatementRepo } from './pricing/offers/index.ts';
import { negotiationRepo, roundRepo } from './pricing/negotiation/index.ts';

type Data = Record<string, unknown>;
const owned = (data: Data, { ownerDid }: { ownerDid: string }): boolean => data['ownerId'] === ownerDid;
const party = (data: Data | undefined, did: string): boolean => data?.['buyerId'] === did || data?.['sellerId'] === did;
const author = (data: Data): unknown => (data['envelope'] as Data | undefined)?.['author'];

const section = dataExport.recordSection;

export const bazaarExportSections = [
  section({ name: 'bazaar.listings', moduleId: 'F01.S01.M01', records: [{ repo: listingRepo, schema: 'classrup.bazaar.listing_record/v1', class: 'P3', mine: owned }] }),
  section({ name: 'bazaar.listing_revisions', moduleId: 'F01.S01.M02', records: [{ repo: listingRevisionRepo, schema: 'classrup.bazaar.listing_revision/v1', class: 'P1', mine: owned }] }),
  section({ name: 'bazaar.publications', moduleId: 'F01.S01.M03',
    records: [{ repo: publicationRepo, schema: 'classrup.bazaar.publication/v1', class: 'P1', mine: (data, { ownerDid }) => author(data) === ownerDid }] }),
  section({ name: 'bazaar.archive_records', moduleId: 'F01.S01.M04', records: [{ repo: archiveRecordRepo, schema: 'classrup.bazaar.archive_record/v1', class: 'P1', mine: owned }] }),
  section({ name: 'bazaar.inventory_holds', moduleId: 'F01.S03.M01', records: [{ repo: inventoryHoldRepo, schema: 'classrup.bazaar.inventory_hold/v1', class: 'P2', mine: owned }] }),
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
