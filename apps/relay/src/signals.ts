// F12.S03.M02 RET-SIGNAL sweeper (CTR-PRV-001 PRV-8) on the relay: one internal command on kernel SQLite storage
// in the relay database file. Nothing on this relay records signals yet; this is the retention side only.
import {
  createBus,
  createRegistry,
  createUuidV7Generator,
  defineCommand,
  type Clock,
  type Logger,
} from '@classrup/kernel';
import { openSqliteStorage } from '@classrup/kernel/node';
import {
  kernelSignalSweepStore,
  runSignalSweepTick,
  signalSweepDue,
  type SweepScheduleState,
  type SweepTickResult,
} from '@classrup/moderation/antifraud/signals/sweep';
import * as z from 'zod';

const SWEEP = 'relay.signals.sweep';
const MAX_BATCHES_PER_TICK = 10;

export interface SignalSweeper {
  /** Null until the daily slot is due or a backlog is open. Throws when the sweep fails; the next call retries. */
  tick(): Promise<SweepTickResult | null>;
  close(): Promise<void>;
}

export function createSignalSweeper(options: {
  readonly databasePath: string;
  readonly tenantId: string;
  readonly clock: Clock;
  readonly logger: Logger;
}): SignalSweeper {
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
  );
  const bus = createBus({
    registry,
    storage,
    clock: options.clock,
    ids: createUuidV7Generator(),
    logger: options.logger,
    authz: {
      authorize: (actor, capability) =>
        actor.kind === 'system' && capability === SWEEP ? { allow: true } : { allow: false, code: 'FORBIDDEN' },
    },
  });
  return {
    async tick() {
      if (!signalSweepDue({ ...state, nowMs: options.clock.now() })) return null;
      const dispatched = await bus.dispatch(
        { actor: { kind: 'system', id: 'relay-maintenance', roles: [] }, tenantId: options.tenantId },
        SWEEP,
        {},
      );
      if (!dispatched.ok) throw Object.assign(new Error('signal sweep failed'), { code: dispatched.error.code });
      const result = dispatched.value.value as SweepTickResult;
      state = result.state;
      return result;
    },
    close: () => storage.close(),
  };
}
