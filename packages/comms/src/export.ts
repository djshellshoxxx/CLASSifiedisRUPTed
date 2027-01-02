// F10.S01.M03 export sections of comms (CTR-IOX-001 IOX-5): consents, private messaging, threads,
// attachments, offer cards, safe spots, meetups, and handoff check-ins/shares.
import { dataExport } from '@classrup/privacy';
import { consentRepo } from './negotiation/consent/index.ts';
import { offerCardRepo } from './negotiation/offers/index.ts';
import { messageReceiptRepo, messageRepo, ownMailboxRepo } from './messaging/private/index.ts';
import { threadRepo } from './messaging/threads/index.ts';
import { attachmentRepo } from './messaging/attachments/index.ts';
import { publishedSpotRepo, reportRepo, spotDraftRepo, trustRepo } from './meetups/safe/index.ts';
import { meetupRepo } from './meetups/coordination/index.ts';
import { meetupCheckinRepo, meetupShareRepo } from './meetups/handoff/index.ts';

export const messagesExportSection = dataExport.recordSection({
  name: 'comms.messages',
  moduleId: 'F08.S01.M01',
  records: [
    { repo: messageRepo, schema: 'classrup.comms.message/v1', class: 'P2' },
    { repo: messageReceiptRepo, schema: 'classrup.comms.message_receipt/v1', class: 'P2' },
    { repo: ownMailboxRepo, schema: 'classrup.comms.own_mailbox/v1', class: 'P2' },
  ],
  excluded: {
    'comms.message_rate': 'UX rate counter',
    'comms.mailbox': 'relay mailbox configuration',
    'comms.mailbox_envelope': 'relay ephemeral sealed wrappers',
    'comms.mailbox_writer': 'relay new-recipient bookkeeping',
    'comms.mailbox_nonce': 'relay RFC 9421 replay nonce store',
  },
});

export const threadsExportSection = dataExport.recordSection({
  name: 'comms.threads',
  moduleId: 'F08.S01.M02',
  records: [
    {
      repo: threadRepo,
      schema: 'classrup.comms.thread/v1',
      class: 'P2',
      classes: {
        'participants[].mutedUntil': 'P3',
        'participants[].muteForever': 'P3',
        'participants[].hiddenByLocalBlock': 'P3',
      },
    },
  ],
  excluded: { 'comms.thread_rate': 'UX rate counter' },
});

export const attachmentsExportSection = dataExport.recordSection({
  name: 'comms.attachments',
  moduleId: 'F08.S01.M03',
  records: [{ repo: attachmentRepo, schema: 'classrup.comms.attachment/v1', class: 'P2' }],
  excluded: {
    'comms.attachment_slot': 'relay upload slot',
    'comms.attachment_chunk': 'relay transient upload chunks',
  },
});

export const offerCardsExportSection = dataExport.recordSection({
  name: 'comms.offer_cards',
  moduleId: 'F08.S02.M01',
  records: [{ repo: offerCardRepo, schema: 'classrup.comms.offer_card/v1', class: 'P2' }],
  excluded: { 'comms.offer_card_rate': 'UX rate counter' },
});

export const meetupsExportSection = dataExport.recordSection({
  name: 'comms.meetups',
  moduleId: 'F08.S03.M03',
  records: [{ repo: meetupRepo, schema: 'classrup.comms.meetup/v1', class: 'P2' }],
  excluded: { 'comms.meetup_rate': 'UX rate counter' },
});

export const checkinsExportSection = dataExport.recordSection({
  name: 'comms.checkins',
  moduleId: 'F08.S03.M02',
  records: [
    { repo: meetupCheckinRepo, schema: 'classrup.comms.meetup_checkin/v1', class: 'P2' },
    { repo: meetupShareRepo, schema: 'classrup.comms.meetup_share/v1', class: 'P3' },
  ],
  excluded: {
    'comms.meetup_share_blob': 'relay ephemeral opaque share ciphertext',
    'comms.handoff_rate': 'UX rate counter',
  },
});

export const consentExportSection = dataExport.recordSection({
  name: 'comms.consents',
  moduleId: 'F08.S02.M02',
  // Every stored consent and messaging/thread/attachment/offer-card row is the owner's vault copy (IOX-1).
  records: [
    { repo: consentRepo, schema: 'classrup.comms.consent/v1', class: 'P2' },
    { repo: messageRepo, schema: 'classrup.comms.message/v1', class: 'P2' },
    { repo: messageReceiptRepo, schema: 'classrup.comms.message_receipt/v1', class: 'P2' },
    { repo: ownMailboxRepo, schema: 'classrup.comms.own_mailbox/v1', class: 'P2' },
    {
      repo: threadRepo,
      schema: 'classrup.comms.thread/v1',
      class: 'P2',
      classes: {
        'participants[].mutedUntil': 'P3',
        'participants[].muteForever': 'P3',
        'participants[].hiddenByLocalBlock': 'P3',
      },
    },
    { repo: attachmentRepo, schema: 'classrup.comms.attachment/v1', class: 'P2' },
    { repo: offerCardRepo, schema: 'classrup.comms.offer_card/v1', class: 'P2' },
  ],
  excluded: {
    'comms.consent_counter': 'rate counter',
    'comms.message_rate': 'UX rate counter',
    'comms.mailbox': 'relay mailbox configuration',
    'comms.mailbox_envelope': 'relay ephemeral sealed wrappers',
    'comms.mailbox_writer': 'relay new-recipient bookkeeping',
    'comms.mailbox_nonce': 'relay RFC 9421 replay nonce store',
    'comms.thread_rate': 'UX rate counter',
    'comms.attachment_slot': 'relay upload slot',
    'comms.attachment_chunk': 'relay transient upload chunks',
    'comms.offer_card_rate': 'UX rate counter',
  },
});

export const meetupExportSection = dataExport.recordSection({
  name: 'comms.safe_spots',
  moduleId: 'F08.S03.M01',
  records: [
    { repo: spotDraftRepo, schema: 'classrup.comms.safe_spot_draft/v1', class: 'P3', mine: (data, { ownerDid }) => data['curatorDid'] === ownerDid },
    { repo: publishedSpotRepo, schema: 'classrup.comms.safe_spot/v1', class: 'P0', mine: (data, { ownerDid }) => data['curatorDid'] === ownerDid },
    { repo: reportRepo, schema: 'classrup.comms.safe_spot_report/v1', class: 'P3', mine: (data, { ownerDid }) => data['reporterDid'] === ownerDid },
    { repo: trustRepo, schema: 'classrup.comms.safe_spot_trust/v1', class: 'P3' },
    { repo: meetupRepo, schema: 'classrup.comms.meetup/v1', class: 'P2' },
    { repo: meetupCheckinRepo, schema: 'classrup.comms.meetup_checkin/v1', class: 'P2' },
    { repo: meetupShareRepo, schema: 'classrup.comms.meetup_share/v1', class: 'P3' },
  ],
  excluded: {
    'comms.curator_list': 'public list published by a relay',
    'comms.meetup_rate': 'UX rate counter',
    'comms.meetup_share_blob': 'relay ephemeral opaque share ciphertext',
    'comms.handoff_rate': 'UX rate counter',
  },
});

dataExport.registerExportSection(consentExportSection);
dataExport.registerExportSection(meetupExportSection);
