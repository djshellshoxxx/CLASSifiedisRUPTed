// F10.S01.M03 export sections of comms (CTR-IOX-001 IOX-5): shared consents and the owner's safe-spot records.
import { dataExport } from '@classrup/privacy';
import { consentRepo } from './negotiation/consent/index.ts';
import { publishedSpotRepo, reportRepo, spotDraftRepo, trustRepo } from './meetups/safe/index.ts';

export const consentExportSection = dataExport.recordSection({
  name: 'comms.consents', moduleId: 'F08.S02.M02',
  // Every stored consent is the owner's own copy of a shared one (IOX-1).
  records: [{ repo: consentRepo, schema: 'classrup.comms.consent/v1', class: 'P2' }],
  excluded: { 'comms.consent_counter': 'rate counter' },
});

export const meetupExportSection = dataExport.recordSection({
  name: 'comms.safe_spots', moduleId: 'F08.S03.M01', records: [
    { repo: spotDraftRepo, schema: 'classrup.comms.safe_spot_draft/v1', class: 'P3', mine: (data, { ownerDid }) => data['curatorDid'] === ownerDid },
    { repo: publishedSpotRepo, schema: 'classrup.comms.safe_spot/v1', class: 'P0', mine: (data, { ownerDid }) => data['curatorDid'] === ownerDid },
    { repo: reportRepo, schema: 'classrup.comms.safe_spot_report/v1', class: 'P3', mine: (data, { ownerDid }) => data['reporterDid'] === ownerDid },
    { repo: trustRepo, schema: 'classrup.comms.safe_spot_trust/v1', class: 'P3' },
  ],
  excluded: { 'comms.curator_list': 'public list published by a relay' },
});

dataExport.registerExportSection(consentExportSection);
dataExport.registerExportSection(meetupExportSection);
