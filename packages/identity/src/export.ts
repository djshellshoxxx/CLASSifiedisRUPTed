// F10.S01.M03 export section of identity (CTR-IOX-001 IOX-5): the public device key only. Private keys are never
// exported; this module stores no records in the owner's tenant.
import { dataExport } from '@classrup/privacy';
import { encodeBase64url, publicKeyFromDid } from './identity.ts';

const SCHEMA = 'classrup.identity.device_key/v1';

export const deviceKeyExportSection: dataExport.ExportSectionDefinition = {
  name: 'identity.device_keys', moduleId: 'F07.S01.M01', recordTypes: [],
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
