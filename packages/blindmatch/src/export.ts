// F10.S01.M03 export section of BlindMatch (CTR-IOX-001 IOX-5): the owner's private intents.
import { dataExport } from '@classrup/privacy';
import { privateIntentRepo } from './intents/local/index.ts';

export const intentExportSection = dataExport.recordSection({
  name: 'blindmatch.intents', moduleId: 'F19.S01.M01',
  records: [{ repo: privateIntentRepo, schema: 'classrup.blindmatch.private_intent/v1', class: 'P3', mine: (data, { ownerDid }) => data['ownerId'] === ownerDid }],
});

dataExport.registerExportSection(intentExportSection);
