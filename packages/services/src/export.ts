// F10.S01.M03 export sections for @classrup/services (CTR-IOX-001 IOX-5).
// Covers all 22 services.* repositories across all 5 F03 modules.
import { dataExport } from '@classrup/privacy';
import {
  offeringProjectionRepo,
  offeringRepo,
} from './service_catalog/skills/index.ts';
import {
  availabilitySummaryRepo,
  calendarRepo,
  slotHoldRepo,
} from './service_catalog/availability/index.ts';
import {
  bookingRepo,
  bookingStatementRepo,
  quoteRequestRepo,
  serviceQuoteRepo,
} from './service_booking/quotes/index.ts';
import {
  milestoneRepo,
  milestoneStatementRepo,
} from './service_booking/milestones/index.ts';
import {
  disputeLinkRepo,
  disputeStatementRepo,
} from './service_booking/disputes/index.ts';

type Data = Record<string, unknown>;
const isProvider = (data: Data, { ownerDid }: { ownerDid: string }): boolean => data['providerId'] === ownerDid;
const isParty = (data: Data | undefined, did: string): boolean =>
  data?.['clientId'] === did || data?.['providerId'] === did;

const section = dataExport.recordSection;

export const servicesExportSections = [
  section({
    name: 'services.offerings',
    moduleId: 'F03.S01.M01',
    records: [
      {
        repo: offeringRepo,
        schema: 'classrup.services.offering/v1',
        class: 'P3',
        opaque: ['syncState'],
        mine: isProvider,
      },
      {
        repo: offeringProjectionRepo,
        schema: 'classrup.services.offering_projection/v1',
        class: 'P0',
        opaque: ['envelope'],
        mine: isProvider,
      },
    ],
    excluded: {
      'services.offering_quarantine': 'operational log of rejected foreign offering projections',
      'services.offering_rate': 'operational local rate-limit window',
    },
  }),
  section({
    name: 'services.calendars',
    moduleId: 'F03.S01.M02',
    records: [
      {
        repo: calendarRepo,
        schema: 'classrup.services.calendar/v1',
        class: 'P3',
        opaque: ['syncState'],
        mine: isProvider,
      },
      {
        repo: slotHoldRepo,
        schema: 'classrup.services.slot_hold/v1',
        class: 'P2',
        mine: (data, { ownerDid, get }) =>
          get(calendarRepo.type, String(data['calendarId']))?.['providerId'] === ownerDid,
      },
      {
        repo: availabilitySummaryRepo,
        schema: 'classrup.services.availability_summary/v1',
        class: 'P0',
        opaque: ['envelope'],
        mine: isProvider,
      },
    ],
    excluded: {
      'services.availability_quarantine': 'operational log of rejected availability summaries',
    },
  }),
  section({
    name: 'services.bookings',
    moduleId: 'F03.S02.M01',
    records: [
      {
        repo: quoteRequestRepo,
        schema: 'classrup.services.quote_request/v1',
        class: 'P2',
        opaque: ['syncState'],
        mine: (data, { ownerDid }) => isParty(data, ownerDid),
      },
      {
        repo: serviceQuoteRepo,
        schema: 'classrup.services.quote/v1',
        class: 'P2',
        opaque: ['syncState'],
        mine: (data, { ownerDid }) => isParty(data, ownerDid),
      },
      {
        repo: bookingRepo,
        schema: 'classrup.services.booking/v1',
        class: 'P2',
        opaque: ['syncState'],
        mine: (data, { ownerDid }) => isParty(data, ownerDid),
      },
      {
        repo: bookingStatementRepo,
        schema: 'classrup.services.booking_statement/v1',
        class: 'P2',
        opaque: ['payload', 'envelope'],
        mine: (data, { ownerDid, get }) =>
          data['author'] === ownerDid ||
          isParty(get(bookingRepo.type, String(data['subjectId'])), ownerDid) ||
          isParty(get(serviceQuoteRepo.type, String(data['subjectId'])), ownerDid) ||
          isParty(get(quoteRequestRepo.type, String(data['subjectId'])), ownerDid),
      },
    ],
    excluded: {
      'services.booking_quarantine': 'operational log of rejected inbound quote/booking statements',
      'services.booking_inbox_rate': 'operational inbound request rate-limit window',
    },
  }),
  section({
    name: 'services.milestones',
    moduleId: 'F03.S02.M02',
    records: [
      {
        repo: milestoneRepo,
        schema: 'classrup.services.milestone/v1',
        class: 'P2',
        opaque: ['syncState'],
        mine: (data, { ownerDid }) => isParty(data, ownerDid),
      },
      {
        repo: milestoneStatementRepo,
        schema: 'classrup.services.milestone_statement/v1',
        class: 'P2',
        opaque: ['payload', 'envelope'],
        mine: (data, { ownerDid, get }) =>
          data['author'] === ownerDid || isParty(get(bookingRepo.type, String(data['bookingId'])), ownerDid),
      },
    ],
    excluded: {
      'services.milestone_quarantine': 'operational log of rejected inbound milestone statements',
      'services.milestone_inbox_rate': 'operational inbound milestone statement rate-limit window',
    },
  }),
  section({
    name: 'services.disputes',
    moduleId: 'F03.S02.M03',
    records: [
      {
        repo: disputeLinkRepo,
        schema: 'classrup.services.dispute_link/v1',
        class: 'P2',
        opaque: ['syncState'],
        mine: (data, { ownerDid }) => isParty(data, ownerDid),
      },
      {
        repo: disputeStatementRepo,
        schema: 'classrup.services.dispute_statement/v1',
        class: 'P2',
        opaque: ['payload', 'envelope'],
        mine: (data, { ownerDid, get }) =>
          data['author'] === ownerDid || isParty(get(bookingRepo.type, String(data['bookingId'])), ownerDid),
      },
    ],
    excluded: {
      'services.dispute_quarantine': 'operational log of rejected or held dispute notices',
      'services.dispute_rate': 'operational local/inbound dispute rate-limit window',
    },
  }),
];

servicesExportSections.forEach(dataExport.registerExportSection);
