// F10.S01.M03 export sections of rentals (CTR-IOX-001 IOX-5): reservations, noncustodial deposits,
// handoff reports, return reports, and damage claims.
import { dataExport } from '@classrup/privacy';
import {
  rentalAvailabilityQuarantineRepo,
  rentalBusySummaryRepo,
  rentalOfferingRepo,
  rentalReservationRepo,
  rentalStatementRepo,
} from './rental_catalog/availability/index.ts';
import {
  rentalDepositQuarantineRepo,
  rentalDepositRepo,
} from './rental_catalog/deposits/index.ts';
import {
  rentalHandoffQuarantineRepo,
  rentalHandoffRepo,
} from './rental_lifecycle/handoff/index.ts';
import {
  rentalReturnQuarantineRepo,
  rentalReturnRepo,
} from './rental_lifecycle/return/index.ts';
import {
  rentalDamageClaimRepo,
  rentalDamageQuarantineRepo,
} from './rental_lifecycle/damage/index.ts';

type Data = Record<string, unknown>;
const ownerOrRenter = (data: Data | undefined, did: string): boolean =>
  data?.['ownerId'] === did || data?.['renterId'] === did;

const section = dataExport.recordSection;

export const rentalsExportSections = [
  section({
    name: 'rentals.reservations',
    moduleId: 'F05.S01.M01',
    records: [
      {
        repo: rentalOfferingRepo,
        schema: 'classrup.rentals.offering/v1',
        class: 'P3',
        mine: (data, { ownerDid }) => data['ownerId'] === ownerDid,
      },
      {
        repo: rentalReservationRepo,
        schema: 'classrup.rentals.reservation/v1',
        class: 'P2',
        mine: (data, { ownerDid }) => ownerOrRenter(data, ownerDid),
      },
      {
        repo: rentalBusySummaryRepo,
        schema: 'classrup.rentals.busy_blocks/v1',
        class: 'P0',
        mine: (data, { ownerDid }) => data['ownerId'] === ownerDid,
      },
      {
        repo: rentalStatementRepo,
        schema: 'classrup.rentals.statement_envelope/v1',
        class: 'P2',
        mine: (data, { ownerDid }) => data['author'] === ownerDid,
      },
      {
        repo: rentalAvailabilityQuarantineRepo,
        schema: 'classrup.rentals.availability_quarantine/v1',
        class: 'P2',
      },
    ],
  }),
  section({
    name: 'rentals.deposits',
    moduleId: 'F05.S01.M02',
    records: [
      {
        repo: rentalDepositRepo,
        schema: 'classrup.rentals.deposit_terms/v1',
        class: 'P2',
        mine: (data, { ownerDid }) => ownerOrRenter(data, ownerDid),
      },
      {
        repo: rentalDepositQuarantineRepo,
        schema: 'classrup.rentals.deposit_quarantine/v1',
        class: 'P2',
      },
    ],
  }),
  section({
    name: 'rentals.handoffs',
    moduleId: 'F05.S02.M01',
    records: [
      {
        repo: rentalHandoffRepo,
        schema: 'classrup.rentals.handoff/v1',
        class: 'P2',
        mine: (data, { ownerDid }) => ownerOrRenter(data, ownerDid),
      },
      {
        repo: rentalHandoffQuarantineRepo,
        schema: 'classrup.rentals.handoff_quarantine/v1',
        class: 'P2',
      },
    ],
  }),
  section({
    name: 'rentals.returns',
    moduleId: 'F05.S02.M02',
    records: [
      {
        repo: rentalReturnRepo,
        schema: 'classrup.rentals.return/v1',
        class: 'P2',
        mine: (data, { ownerDid }) => ownerOrRenter(data, ownerDid),
      },
      {
        repo: rentalReturnQuarantineRepo,
        schema: 'classrup.rentals.return_quarantine/v1',
        class: 'P2',
      },
    ],
  }),
  section({
    name: 'rentals.damage',
    moduleId: 'F05.S02.M03',
    records: [
      {
        repo: rentalDamageClaimRepo,
        schema: 'classrup.rentals.damage_claim/v1',
        class: 'P2',
        mine: (data, { ownerDid }) => ownerOrRenter(data, ownerDid),
      },
      {
        repo: rentalDamageQuarantineRepo,
        schema: 'classrup.rentals.damage_quarantine/v1',
        class: 'P2',
      },
    ],
  }),
];

rentalsExportSections.forEach(dataExport.registerExportSection);
