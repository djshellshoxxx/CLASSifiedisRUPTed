import { archiveRecordRepo } from '../../../packages/bazaar/src/index.ts';
import { backupCodec, type BackupCodec } from '../../../packages/vault/src/index.ts';

/** Restore only structurally valid archive evidence belonging to this backup's identity. */
export const archiveBackupCodec: BackupCodec = {
  ...backupCodec(archiveRecordRepo),
  async restoreData(input, principal) {
    const data = archiveRecordRepo.schema.parse(input);
    // This one codec hook serves both restore and export and cannot tell which is running, so the message names each.
    if (data.ownerId !== principal) throw new Error('Backup archive belongs to another principal (a different identity). Nothing was restored, exported or changed. If you were restoring, choose a backup made with your own identity. If you were exporting, this vault holds an archive record from a different identity, so no backup was made.');
    return data;
  },
};
