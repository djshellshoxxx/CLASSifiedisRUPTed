// Operator actions on the relay database. They run beside a live relay (same SQLite file) and apply to the next
// request: suspend or unsuspend a member on this relay (CAP-5, CAP-9), set a member's role, replay a dead-lettered
// delivery (EVT-6), and run, drill or restore a backup (IOX-3).
import { didKeyDecode } from '@classrup/federation';
import { createUuidV7Generator, isUuidV7, noopLogger, type Clock, type Logger } from '@classrup/kernel';
import type { RelayConfig } from './config.ts';
import { createBackupRuntime } from './ops/backups/runtime.ts';
import { createRelaySignals, type RelaySignals } from './signals.ts';
import { RELAY_ROLES, openRelayDatabase, type RelayDatabase, type RelayRole } from './store.ts';

export const ADMIN_USAGE = [
  `suspend <did> | unsuspend <did> | role <did> <${RELAY_ROLES.join('|')}>`,
  'replay <consumer> <eventId> | backup | drill [backupId] | restore <backupId> <newFile>',
].join(' | ');

function isValid([action, first, second]: readonly string[]): boolean {
  const did = first !== undefined && didKeyDecode(first).ok;
  switch (action) {
    case 'suspend':
    case 'unsuspend':
      return did;
    case 'role':
      return did && RELAY_ROLES.includes(second as RelayRole);
    case 'replay':
      return first !== undefined && second !== undefined && isUuidV7(second);
    case 'backup':
      return first === undefined;
    case 'drill':
      return first === undefined || isUuidV7(first);
    case 'restore':
      return first !== undefined && isUuidV7(first) && second !== undefined;
    default:
      return false;
  }
}

async function runBackupAction(
  config: RelayConfig,
  db: RelayDatabase | undefined,
  [action, first, second]: readonly string[],
  clock: Clock,
  logger: Logger,
): Promise<void> {
  if (config.backupDirectory === undefined) throw new Error('backups are not configured: set "backups.directory"');
  const backups = await createBackupRuntime({
    directory: config.backupDirectory,
    databasePath: config.databasePath,
    ...(db ? { db } : {}),
    clock,
    relayId: config.tenantScope,
    logger,
  });
  if (action === 'backup') {
    const record = await backups.snapshot();
    logger.info('backup.completed', { backupId: record.id });
  } else if (action === 'drill') {
    const report = await backups.drill(first);
    if (!report.ok) throw new Error(`restore drill failed: ${report.error.code}`);
    logger.info('backup.drill_passed', { backupId: report.value.backupId, durationMs: report.value.durationMs });
  } else {
    const { walSegments } = await backups.restore(first as string, second as string);
    logger.info('backup.restored', { backupId: first, walSegments });
  }
}

export async function runAdminCommand(
  config: RelayConfig,
  args: readonly string[],
  clock: Clock,
  logger: Logger = noopLogger,
): Promise<void> {
  if (!isValid(args)) throw new Error(`usage: ${ADMIN_USAGE}`);
  const [action, first, second] = args as [string, string, string];
  const walArchived = config.backupDirectory !== undefined;
  // A restore must not create or touch the live database: the operator may be restoring into its place.
  if (action === 'restore') return runBackupAction(config, undefined, args, clock, logger);
  const db = openRelayDatabase(config.databasePath, { walArchived });
  try {
    if (action === 'backup' || action === 'drill') return await runBackupAction(config, db, args, clock, logger);
    const open = (): RelaySignals =>
      createRelaySignals({ databasePath: config.databasePath, tenantId: config.tenantScope, clock, logger, walArchived });
    const withSignals = async (run: (signals: RelaySignals) => Promise<void>): Promise<void> => {
      const signals = open();
      try {
        await run(signals);
      } finally {
        await signals.close();
      }
    };
    if (action === 'replay') return await withSignals((signals) => signals.replayDeadLetter(first, second));
    // Audited before it is applied: a change that cannot be audited is not made (CAP-7).
    if (action === 'role') {
      return await withSignals(async (signals) => {
        await signals.auditRoleChange(first, second as RelayRole);
        await db.directory.setRole(first, config.tenantScope, second as RelayRole);
      });
    }
    if (action === 'unsuspend') {
      return await withSignals(async (signals) => {
        await signals.auditUnsuspend(first, await db.directory.suspensionOf(first, config.tenantScope));
        await db.directory.unsuspend(first, config.tenantScope);
      });
    }
    // Suspension first: it must hold even if recording the signal fails. Running the command again records it.
    const actionId = await db.directory.suspend(first, config.tenantScope, createUuidV7Generator({ now: () => clock.now() }).next());
    await withSignals((signals) => signals.recordSuspension(first, actionId));
  } finally {
    await db.close();
  }
}
