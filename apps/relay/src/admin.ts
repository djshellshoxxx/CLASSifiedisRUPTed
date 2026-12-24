// Operator actions on the relay database. They run beside a live relay (same SQLite file) and apply to the next
// request: suspend or unsuspend a member on this relay (CAP-5, CAP-9), or set a member's role.
import { didKeyDecode } from '@classrup/federation';
import { createUuidV7Generator, noopLogger, type Clock, type Logger } from '@classrup/kernel';
import type { RelayConfig } from './config.ts';
import { createRelaySignals } from './signals.ts';
import { RELAY_ROLES, openRelayDatabase, type RelayRole } from './store.ts';

export const ADMIN_USAGE = `suspend <did> | unsuspend <did> | role <did> <${RELAY_ROLES.join('|')}>`;

export async function runAdminCommand(
  config: RelayConfig,
  [action, did, role]: readonly string[],
  clock: Clock,
  logger: Logger = noopLogger,
): Promise<void> {
  const valid =
    did !== undefined &&
    didKeyDecode(did).ok &&
    (action === 'suspend' || action === 'unsuspend' || (action === 'role' && RELAY_ROLES.includes(role as RelayRole)));
  if (!valid) throw new Error(`usage: ${ADMIN_USAGE}`);
  const db = openRelayDatabase(config.databasePath);
  try {
    if (action === 'role') return await db.directory.setRole(did, config.tenantScope, role as RelayRole);
    if (action === 'unsuspend') return await db.directory.unsuspend(did, config.tenantScope);
    // Suspension first: it must hold even if recording the signal fails. Running the command again records it.
    const actionId = await db.directory.suspend(did, config.tenantScope, createUuidV7Generator().next());
    const signals = createRelaySignals({ databasePath: config.databasePath, tenantId: config.tenantScope, clock, logger });
    try {
      await signals.recordSuspension(did, actionId);
    } finally {
      await signals.close();
    }
  } finally {
    await db.close();
  }
}
