// CTR-IOX-001 IOX-6: when this device last downloaded an encrypted backup. Kept in its own tenant, so it is part of
// neither backups nor exports, and a restored vault does not claim a backup that this device never made.
import { ok, type Storage } from '../../../packages/kernel/src/index.ts';

export const BACKUP_WARNING_DAYS = 30;
const TYPE = 'pwa.backup_status';
const tenantOf = (principal: string) => `device:${principal}`;

export async function recordBackup(storage: Storage, principal: string, now = Date.now()): Promise<void> {
  const saved = await storage.transaction(async (tx) => {
    const tenant = tenantOf(principal);
    const prior = tx.records.get(tenant, TYPE, 'last');
    return tx.records.put({ tenant, type: TYPE, id: 'last', data: { at: new Date(now).toISOString() }, idx: [null, null, null, null],
      expectedRevision: prior?.revision ?? 0, now });
  });
  if (!saved.ok) throw new Error('The backup time could not be saved');
}

/** The last backup time and whether it is old enough, or missing, to warn about. */
export async function readBackupAge(storage: Storage, principal: string, now = Date.now()): Promise<{ readonly at?: string; readonly days?: number; readonly overdue: boolean }> {
  const found = await storage.transaction(async (tx) => ok(tx.records.get<{ at: string }>(tenantOf(principal), TYPE, 'last')?.data.at));
  const at = found.ok ? found.value : undefined;
  if (!at) return { overdue: true };
  const days = Math.max(0, Math.floor((now - Date.parse(at)) / 86_400_000));
  return { at, days, overdue: days >= BACKUP_WARNING_DAYS };
}
