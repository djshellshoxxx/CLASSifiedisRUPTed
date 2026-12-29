// F10.S01.M03 export section of identity (CTR-IOX-001 IOX-5): the public device key only. Private keys are never
// exported; this module stores no records in the owner's tenant.
import { dataExport } from '@classrup/privacy';
import { encodeBase64url, publicKeyFromDid } from './identity.ts';

const SCHEMA = 'classrup.identity.device_key/v1';

export const deviceKeyExportSection: dataExport.ExportSectionDefinition = {
  name: 'identity.device_keys', moduleId: 'F07.S01.M01', recordTypes: [],
  excluded: {
    'identity.account': 'vault account metadata (exported via dedicated identity bundle when composed)',
    'identity.attestation': 'trust evidence attestation (exported via verify/exportEvidenceBundle)',
    'identity.block_entry': 'private local blocklist (P3; opt-in local export)',
    'identity.device_key': 'device key registry metadata (public keys exported via identity.device_keys)',
    'identity.handle_registration': 'relay handle registry entry',
    'identity.handle_statement': 'signed handle statement cache',
    'identity.link_nonce': 'ephemeral device-link possession nonce',
    'identity.login_challenge': 'ephemeral login challenge nonce',
    'identity.no_show_claim': 'derived meetup no-show review eligibility record',
    'identity.portable_doc': 'root-signed portable identity document cache',
    'identity.profile': 'profile statement record (exported via profile export when composed)',
    'identity.recovery_kit': 'secret recovery kit metadata (P4, never exported automatically)',
    'identity.reputation_summary': 'derived local rep-1 reputation cache',
    'identity.review': 'signed counterparty review cache',
    'identity.review_window': 'derived review eligibility window',
    'identity.session': 'ephemeral session state (never exported)',
  },
  port: () => ({
    section: () => ({ name: 'identity.device_keys', moduleId: 'F07.S01.M01', schemas: [SCHEMA], media: false,
      classifications: { [SCHEMA]: { did: { class: 'P3' }, publicKey: { class: 'P3' } } } }),
    async *lines(_snapshot, { ownerDid }) {
      // A signer that is not a did:key throws, which fails the export.
      yield { schema: SCHEMA, record: { did: ownerDid, publicKey: encodeBase64url(publicKeyFromDid(ownerDid)) } };
    },
  }),
};

dataExport.registerExportSection(deviceKeyExportSection);
