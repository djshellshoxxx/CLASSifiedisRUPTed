// F12.S03.M02 fraud signals on the relay, on kernel SQLite storage in the relay database file. The one signal
// source this relay has is its operator's own moderation action (suspension): the command emits
// moderation.action.applied and the signals module records it. The RET-SIGNAL sweeper (CTR-PRV-001 PRV-8) runs
// on the maintenance timer.
import {
  createBus,
  createOutboxDispatcher,
  createRegistry,
  createUuidV7Generator,
  defineCommand,
  defineEvent,
  ok,
  runRetentionSweep,
  type Clock,
  type Logger,
} from '@classrup/kernel';
import { openSqliteStorage } from '@classrup/kernel/node';
import { signalsDefinitions } from '@classrup/moderation/antifraud/signals';
import {
  kernelSignalSweepStore,
  runSignalSweepTick,
  signalSweepDue,
  type SweepScheduleState,
  type SweepTickResult,
} from '@classrup/moderation/antifraud/signals/sweep';
import * as z from 'zod';

const SWEEP = 'relay.signals.sweep';
const APPLY = 'relay.moderation.apply';
const MAX_BATCHES_PER_TICK = 10;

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
   * Delivers pending moderation events, then sweeps when the daily slot is due or a backlog is open (else null).
   * Throws when the sweep fails; the next call retries.
   */
  tick(): Promise<SweepTickResult | null>;
  close(): Promise<void>;
}

export function createRelaySignals(options: {
  readonly databasePath: string;
  readonly tenantId: string;
  readonly clock: Clock;
  readonly logger: Logger;
}): RelaySignals {
  const storage = openSqliteStorage({ path: options.databasePath });
  // Kept in memory: after a restart the first tick sweeps, which is harmless because sweeping is idempotent.
  let state: SweepScheduleState = {};
  const registry = createRegistry();
  registry.add(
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
      handler: (ctx, input) => {
        ctx.emit(actionApplied, {
          aggregate: { type: 'moderation_action', id: input.actionId },
          revision: 1,
          payload: { ...input, kind: 'suspend_relay_access' },
        });
        return ok({});
      },
    }),
    ...signalsDefinitions({ mode: 'relay' }).subscribers,
  );
  const ids = createUuidV7Generator();
  const bus = createBus({
    registry,
    storage,
    clock: options.clock,
    ids,
    logger: options.logger,
    authz: {
      authorize: (actor, capability) =>
        actor.kind === 'system' && (capability === SWEEP || capability === APPLY)
          ? { allow: true }
          : { allow: false, code: 'FORBIDDEN' },
    },
  });
  const outbox = createOutboxDispatcher({ registry, storage, clock: options.clock, ids, logger: options.logger });
  const dispatch = async (command: string, input: unknown): Promise<unknown> => {
    const dispatched = await bus.dispatch(
      { actor: { kind: 'system', id: 'relay-maintenance', roles: [] }, tenantId: options.tenantId },
      command,
      input,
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
      if (!signalSweepDue({ ...state, nowMs: options.clock.now() })) return null;
      const result = (await dispatch(SWEEP, {})) as SweepTickResult;
      state = result.state;
      return result;
    },
    close: () => storage.close(),
  };
}
