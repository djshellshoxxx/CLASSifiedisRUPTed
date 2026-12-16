import { retainedListingId, retainedListingRepo, validateRetainedRecord } from '../../../packages/discovery/src/index.ts';
import { backupCodec, type BackupCodec } from '../../../packages/vault/src/index.ts';
import { appProtocol } from './protocol.ts';

/** Admit retained evidence under the same record key used by normal retention. */
export const retainedBackupCodec: BackupCodec = {
  ...backupCodec(retainedListingRepo),
  recordId(input) {
    const data = retainedListingRepo.schema.parse(input);
    return retainedListingId(data.ownerId, data.listingId);
  },
  validate: (input: unknown) => validateRetainedRecord(input, appProtocol.verifyEnvelope),
};
