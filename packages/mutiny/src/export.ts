// F10.S01.M03 export section of mutiny (CTR-IOX-001 IOX-5): barter coordinations and the owner's wants.
import { dataExport } from '@classrup/privacy';
import { barterQuarantineRepo, coordinationRepo, wantRepo } from './trade_proposals/repository.ts';

export const mutinyExportSections = [
  // A coordination is the owner's copy of a shared proposal, its consents and reservations.
  dataExport.recordSection({ name: 'mutiny.proposals', moduleId: 'F02.S01.M01', records: [
    { repo: coordinationRepo, schema: 'classrup.mutiny.coordination/v1', class: 'P2', mine: (data, { ownerDid }) => data['ownerId'] === ownerDid },
    { repo: barterQuarantineRepo, schema: 'classrup.mutiny.intake_quarantine/v1', class: 'P2' }] }),
  // Peers' wants stay out: they are another user's content.
  dataExport.recordSection({ name: 'mutiny.wants', moduleId: 'F02.S01.M01', records: [
    { repo: wantRepo, schema: 'classrup.mutiny.want/v1', class: 'P2',
      mine: (data, { ownerDid }) => (data['envelope'] as Record<string, unknown>)['author'] === ownerDid }] }),
];

mutinyExportSections.forEach(dataExport.registerExportSection);
