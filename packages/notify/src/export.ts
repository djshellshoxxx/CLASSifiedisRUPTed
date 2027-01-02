// F10.S01.M03 export sections of notify (CTR-IOX-001 IOX-5): the inbox, preferences and channel consents. Also registers
// the F15 flag settings port: platform shares a layer with privacy and cannot register itself.
import { createFlagExportSectionPort } from '@classrup/platform/flags';
import { dataExport } from '@classrup/privacy';
import { notificationRepo } from './delivery/inapp/index.ts';
import { channelRepo, mirrorRepo, preferenceRepo } from './preferences/in/index.ts';
import { consentRepo, identifierRepo } from './preferences/opt/index.ts';

const owned = (data: Record<string, unknown>, { ownerDid }: { ownerDid: string }): boolean => data['userDid'] === ownerDid;

export const notificationExportSection = dataExport.recordSection({
  name: 'notify.notifications', moduleId: 'F13.S01.M03',
  records: [{ repo: notificationRepo, schema: 'classrup.notify.notification/v1', class: 'P2', mine: owned }],
  excluded: {
    'notify.notification_seen': 'event deduplication',
    'notify.notification_day': 'daily counter',
    'notify.notification_diag': 'local counters',
    'notify.deferred': 'ephemeral quiet-hours deferral queue',
    'notify.deferred_relay': 'relay operational deferral queue',
    'notify.dispatch_dedupe': 'dispatch idempotency window',
    'notify.dispatch_counter': 'dispatch rate counter',
  },
});

export const preferenceExportSection = dataExport.recordSection({
  name: 'notify.preferences', moduleId: 'F13.S02.M04', records: [
    { repo: preferenceRepo, schema: 'classrup.notify.preference/v1', class: 'P2', mine: owned },
    { repo: channelRepo, schema: 'classrup.notify.preference_channel/v1', class: 'P2' },
    { repo: mirrorRepo, schema: 'classrup.notify.preference_relay/v1', class: 'P2', mine: owned },
  ],
  excluded: {
    'notify.pref_state': 'sync sequence',
    'notify.pref_counter': 'rate counter',
    'notify.quiet_hours': 'quiet-hours schedule (separate opt-in export section)',
    'notify.quiet_hours_relay': 'relay quiet-hours mirror',
    'notify.quiet_hours_counter': 'quiet-hours rate counter',
  },
});

export const channelConsentExportSection = dataExport.recordSection({
  name: 'notify.channel_consents', moduleId: 'F13.S02.M03', records: [
    // The unsubscribe token hash and the sealed addresses are secrets.
    { repo: consentRepo, schema: 'classrup.notify.channel_consent/v1', class: 'P2', classes: { unsubscribeTokenHash: 'P4' }, mine: owned },
    { repo: identifierRepo, schema: 'classrup.notify.channel_identifier/v1', class: 'P3', classes: { sealed: 'P4' }, mine: owned },
  ],
  excluded: {
    'notify.consent_change': 'rate counter',
    'notify.channel_change': 'relay withdrawal receipt feed',
    'notify.channel_change_seq': 'relay withdrawal change sequence',
    'notify.push_target': 'local browser push target',
    'notify.push_subscription': 'relay P3 push service copy (PRV-10)',
    'notify.push_origin_pause': 'relay VAPID origin pause tracker',
    'notify.push_counter': 'push rate counter',
    'notify.push_dedupe': 'push send deduplication',
    'notify.email_target': 'local email delivery target',
    'notify.email_address': 'relay P3 email service copy (PRV-10)',
    'notify.email_delivery': 'relay email delivery log',
    'notify.email_counter': 'email rate counter',
  },
});

dataExport.registerExportSection(notificationExportSection);
dataExport.registerExportSection(preferenceExportSection);
dataExport.registerExportSection(channelConsentExportSection);
dataExport.registerExportSection({
  name: 'platform.flags', moduleId: 'F15.S04.M02', recordTypes: ['platform.flag_setting'],
  port: (storage) => {
    const flags = createFlagExportSectionPort({ storage });
    return {
      // The flag port hands out whole classification maps; the composer wants their field tables.
      section: () => {
        const info = flags.section();
        return { ...info, classifications: Object.fromEntries(Object.entries(info.classifications).map(([schema, map]) => [schema, map.fields])) };
      },
      lines: (snapshot, ctx) => flags.lines(snapshot, ctx),
    };
  },
});
