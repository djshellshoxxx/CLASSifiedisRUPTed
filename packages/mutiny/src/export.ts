// F10.S01.M03 export section of mutiny (CTR-IOX-001 IOX-5): barter coordinations and the owner's wants.
import { dataExport } from '@classrup/privacy';
import { barterQuarantineRepo, coordinationRepo, wantRepo } from './trade_proposals/repository.ts';

export const mutinyExportSections = [
  // A coordination is the owner's copy of a shared proposal, its consents and reservations.
  dataExport.recordSection({
    name: 'mutiny.proposals',
    moduleId: 'F02.S01.M01',
    records: [
      { repo: coordinationRepo, schema: 'classrup.mutiny.coordination/v1', class: 'P2', mine: (data, { ownerDid }) => data['ownerId'] === ownerDid },
      { repo: barterQuarantineRepo, schema: 'classrup.mutiny.intake_quarantine/v1', class: 'P2' },
    ],
    excluded: {
      'mutiny.trade_proposal': 'F02.S01.M01 local two-party proposal state (covered per-module export)',
      'mutiny.proposal_party': 'F02.S01.M02 local proposal party roster',
      'mutiny.trade_leg': 'F02.S01.M03 local trade legs',
      'mutiny.proposal_revision': 'F02.S01.M04 immutable proposal revisions',
      'mutiny.revision_subject_meta': 'F02.S01.M04 derived revision subject state',
      'mutiny.revision_gap_buffer': 'F02.S01.M04 ephemeral 24h out-of-order revision buffer',
      'mutiny.cycle_suggestion': 'F02.S02.M03 derived short-lived cycle suggestions (RET-SHORT)',
      'mutiny.compatibility_graph': 'F02.S02.M03 ephemeral derived matching graph cache (RET-EPHEMERAL)',
      'mutiny.dismissed_cycle': 'F02.S02.M03 local 30d dismissed cycleKey suppression cache',
      'mutiny.matching_profile': 'F02.S02.M04 local matching profile & peer mirrors (contains P3 exclusions)',
      'mutiny.feasibility_report': 'F02.S02.M05 derived regenerable feasibility reports (excluded per spec)',
      'mutiny.cycle': 'F02.S03.M01 local cycle aggregate',
      'mutiny.cycle_consent': 'F02.S03.M01 local cycle consent evidence',
      'mutiny.cycle_lock': 'F02.S03.M02 local cycle reservation locks (contains local holdIds)',
      'mutiny.dropout_record': 'F02.S03.M03 local cycle dropout evidence (contains P3 privateReason)',
      'mutiny.handover_attestation': 'F02.S03.M04 local handover attestation evidence',
      'mutiny.recovery_case': 'F02.S03.M04 local partial-execution recovery case',
      'mutiny.compensation_leg': 'F02.S04.M01 local mixed-value compensation legs',
      'mutiny.normalization_record': 'F02.S04.M02 local FX normalization records',
      'mutiny.item_valuation': 'F02.S04.M03 local participant valuations & peer flags',
    },
  }),
  // Peers' wants stay out: they are another user's content.
  dataExport.recordSection({ name: 'mutiny.wants', moduleId: 'F02.S01.M01', records: [
    { repo: wantRepo, schema: 'classrup.mutiny.want/v1', class: 'P2',
      mine: (data, { ownerDid }) => (data['envelope'] as Record<string, unknown>)['author'] === ownerDid }] }),
];

mutinyExportSections.forEach(dataExport.registerExportSection);
