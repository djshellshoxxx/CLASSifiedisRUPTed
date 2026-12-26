// The relay's command bus, on kernel SQLite storage in the relay database file. Fraud signals (F12.S03.M02): the one
// source this relay has is its operator's own moderation action (suspension): the command emits
// moderation.action.applied and the signals module records it. The RET-SIGNAL sweeper (CTR-PRV-001 PRV-8) and the
// channel identifier purge (PRV-10) run on the maintenance timer. Commands are checked against the capability
// registry at startup (CTR-CAP-001 CAP-1) and every decision is written to the audit log (CAP-7).
import {
  createBus,
  createOutboxDispatcher,
  createRegistry,
  createUuidV7Generator,
  deadLetterDefinitions,
  defineCommand,
  defineEvent,
  ok,
  runRetentionSweep,
  type Clock,
  type Logger,
  type MetricsRegistry,
  type Storage,
} from '@classrup/kernel';
import { createNodeSecretEnvFsPort, openSqliteStorage } from '@classrup/kernel/node';
import { signalsDefinitions } from '@classrup/moderation/antifraud/signals';
import {
  kernelSignalSweepStore,
  runSignalSweepTick,
  signalSweepDue,
  type SweepScheduleState,
  type SweepTickResult,
} from '@classrup/moderation/antifraud/signals/sweep';
import { channels } from '@classrup/notify';
import {
  createAuditService,
  createBusAudit,
  createRelayAuthzPort,
  loadCapabilitiesFromDefinitions,
  loadSecretSync,
  type Secret,
} from '@classrup/security';
import * as z from 'zod';
import { RELAY_ROLES, type RelayRole } from './store.ts';

const SWEEP = 'relay.signals.sweep';
const APPLY = 'relay.moderation.apply';
const PURGE = 'relay.channel_identifier.purge';
const SET_ROLE = 'relay.member.set_role';
/** The registry's role assignment capability, which the system actor holds like any operator command here. */
const ASSIGN_ROLE_CAPABILITY = 'security.roleassignment.assign';
const LIFT = 'relay.moderation.lift';
const REPLAY = 'platform.deadletter.replay';
const MAX_BATCHES_PER_TICK = 10;
/** PRV-10 allows 24 h between identifier purges; hourly keeps a wide margin without an audit entry on every tick. */
const PURGE_INTERVAL_MS = 3_600_000;

/** The audit log pepper, from RELAY_SECRET_AUDIT_PEPPER or RELAY_SECRET_AUDIT_PEPPER_FILE. Never part of the config. */
export function loadAuditPepper(): Secret {
  const loaded = loadSecretSync('AUDIT_PEPPER', createNodeSecretEnvFsPort());
  if (!loaded.ok) throw new Error(`RELAY_SECRET_AUDIT_PEPPER (or _FILE) is missing or unusable: ${loaded.error.code}`);
  return loaded.value;
}

const actionApplied = defineEvent(
  'moderation.action.applied',
  1,
  'P2',
  z.strictObject({ actionId: z.string(), kind: z.literal('suspend_relay_access'), subjectKey: z.string() }),
);

export interface RelaySignals {
  /** Records the signal for a suspension; repeating it with the same action id records nothing more. */
  recordSuspension(subjectKey: string, actionId: string): Promise<void>;
  /**
   * Delivers pending moderation events, purges channel identifiers when due, then sweeps when the daily slot is due
   * or a backlog is open (else `sweep` is null). Throws when a step fails; the next call retries.
   */
  tick(): Promise<{ readonly sweep: SweepTickResult | null; readonly identifiersPurged: number }>;
  /**
   * CAP-7: writes the audit entry of an operator change to a member's standing; the caller applies it afterwards.
   * The member appears only as the audit log's pseudonym.
   */
  auditRoleChange(subjectDid: string, role: RelayRole): Promise<void>;
  auditUnsuspend(subjectDid: string, actionId: string | undefined): Promise<void>;
  /** EVT-6: queues a dead-lettered delivery again and delivers it. NOT_FOUND when there is none. */
  replayDeadLetter(consumer: string, eventId: string): Promise<void>;
  /** The kernel storage of this relay, for the readiness probe. */
  readonly storage: Storage;
  outboxLagMs(): Promise<number>;
  close(): Promise<void>;
}

export function createRelaySignals(options: {
  readonly databasePath: string;
  readonly tenantId: string;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly auditPepper?: Secret;
  readonly metrics?: MetricsRegistry;
  /** Checkpoints are left to the WAL archiver. */
  readonly walArchived?: boolean;
}): RelaySignals {
  const auditPepper = options.auditPepper ?? loadAuditPepper();
  const storage = openSqliteStorage({ path: options.databasePath, ...(options.walArchived ? { walAutocheckpoint: 0 } : {}) });
  // Kept in memory: after a restart the first tick sweeps, which is harmless because sweeping is idempotent.
  let state: SweepScheduleState = {};
  let lastPurgeMs: number | undefined;
  const audit = createAuditService({ pepper: auditPepper, clock: options.clock, logger: options.logger });
  const busAudit = createBusAudit(audit, () => bus);
  const commands = [
    busAudit.command,
    ...deadLetterDefinitions().all,
    defineCommand({
      name: SET_ROLE,
      module: 'F16.S01.M01',
      capability: ASSIGN_ROLE_CAPABILITY,
      idempotent: false,
      input: z.strictObject({ member: z.string(), role: z.enum(RELAY_ROLES) }),
      resource: (input) => ({ type: 'relay_member', id: `${input.role}:${input.member}` }),
      handler: () => ok({}),
    }),
    defineCommand({
      name: LIFT,
      module: 'F12.S02.M01',
      // Lifting is the same operator power as applying; the audit entry names this command.
      capability: APPLY,
      idempotent: false,
      input: z.strictObject({ actionId: z.string() }),
      resource: (input) => ({ type: 'moderation_action', id: input.actionId }),
      handler: () => ok({}),
    }),
    defineCommand({
      name: PURGE,
      module: 'F13.S02.M03',
      capability: PURGE,
      idempotent: false,
      input: z.strictObject({}),
      handler: (ctx) => ok({ purged: channels.purgeChannelIdentifiers(ctx) }),
    }),
    defineCommand({
      name: SWEEP,
      module: 'F12.S03.M02',
      capability: SWEEP,
      idempotent: false,
      input: z.strictObject({}),
      handler: (ctx) =>
        runSignalSweepTick(kernelSignalSweepStore(ctx.tx), ctx.clock, state, { maxBatches: MAX_BATCHES_PER_TICK }),
    }),
    defineCommand({
      name: APPLY,
      module: 'F12.S02.M01',
      capability: APPLY,
      idempotent: false,
      input: z.strictObject({ actionId: z.string(), subjectKey: z.string() }),
      // The audit entry names the action, never the subject's key.
      resource: (input) => ({ type: 'moderation_action', id: input.actionId }),
      handler: (ctx, input) => {
        ctx.emit(actionApplied, {
          aggregate: { type: 'moderation_action', id: input.actionId },
          revision: 1,
          payload: { ...input, kind: 'suspend_relay_access' },
        });
        return ok({});
      },
    }),
  ];
  const capabilities = loadCapabilitiesFromDefinitions(commands);
  if (!capabilities.ok) throw new Error('relay commands fail the capability startup check');
  const registry = createRegistry();
  registry.add(...commands, ...signalsDefinitions({ mode: 'relay' }).subscribers);
  const ids = createUuidV7Generator({ now: () => options.clock.now() });
  const bus = createBus({
    registry,
    storage,
    clock: options.clock,
    ids,
    logger: options.logger,
    ...(options.metrics ? { metrics: options.metrics } : {}),
    // Only the system actor dispatches here, and these capabilities admit no role.
    authz: createRelayAuthzPort({ registry: capabilities.value, clock: options.clock, roleResolver: { roleFor: () => null } }),
    audit: busAudit.port,
  });
  const outbox = createOutboxDispatcher({
    registry,
    storage,
    clock: options.clock,
    ids,
    logger: options.logger,
    ...(options.metrics ? { metrics: options.metrics } : {}),
  });
  const dispatch = async (command: string, input: unknown, actorId = 'relay-maintenance', idempotencyKey?: string): Promise<unknown> => {
    const dispatched = await bus.dispatch(
      { actor: { kind: 'system', id: actorId, roles: [] }, tenantId: options.tenantId, correlationId: ids.next() },
      command,
      input,
      idempotencyKey === undefined ? {} : { idempotencyKey },
    );
    if (!dispatched.ok) throw Object.assign(new Error(`${command} failed`), { code: dispatched.error.code });
    return dispatched.value.value;
  };
  return {
    async recordSuspension(subjectKey, actionId) {
      await dispatch(APPLY, { actionId, subjectKey });
      await outbox.drain();
    },
    async tick() {
      await outbox.drain();
      // These events name their subject, so they must not outlive the kernel's outbox retention.
      const swept = await runRetentionSweep(storage, options.clock);
      if (!swept.ok) throw Object.assign(new Error('event retention sweep failed'), { code: swept.error.code });
      const now = options.clock.now();
      let identifiersPurged = 0;
      // A clock stepped backwards must not postpone the purge.
      if (lastPurgeMs === undefined || now < lastPurgeMs || now - lastPurgeMs >= PURGE_INTERVAL_MS) {
        identifiersPurged = ((await dispatch(PURGE, {})) as { purged: number }).purged;
        lastPurgeMs = now;
      }
      if (!signalSweepDue({ ...state, nowMs: now })) return { sweep: null, identifiersPurged };
      const sweep = (await dispatch(SWEEP, {})) as SweepTickResult;
      state = sweep.state;
      return { sweep, identifiersPurged };
    },
    async auditRoleChange(subjectDid, role) {
      await dispatch(SET_ROLE, { member: audit.actorKeyFor(subjectDid), role }, 'relay-operator');
    },
    async auditUnsuspend(subjectDid, actionId) {
      await dispatch(LIFT, { actionId: actionId ?? `none:${audit.actorKeyFor(subjectDid)}` }, 'relay-operator');
    },
    async replayDeadLetter(consumer, eventId) {
      await dispatch(REPLAY, { consumer, eventId }, 'relay-operator', ids.next());
      await outbox.drain();
    },
    storage,
    outboxLagMs: () => outbox.lagMs(),
    close: () => storage.close(),
  };
}
