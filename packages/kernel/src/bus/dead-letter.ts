// Operator replay of dead-lettered deliveries (CTR-EVT-001 EVT-6). Who may replay is the AuthzPort's decision; the
// relay composition registers these definitions next to relayAccessDefinitions.
import { ok } from '../errors/result.ts';
import { strictObject, uuidv7String, z } from '../validation/schemas.ts';
import { defineCommand } from './define.ts';

export function deadLetterDefinitions() {
  const replay = defineCommand({
    name: 'platform.deadletter.replay',
    module: 'F15.S03.M03',
    capability: 'platform.deadletter.replay',
    input: strictObject({ consumer: z.string().min(1).max(128), eventId: uuidv7String() }),
    idempotent: true,
    surface: 'relay',
    resource: (i) => ({ type: 'dead_letter', id: `${i.consumer}/${i.eventId}` }),
    handler: (ctx, input) => {
      const r = ctx.tx.deadLetters.requeue(input.consumer, input.eventId);
      return r.ok ? ok({ requeued: true }) : r;
    },
  });
  return { replay, all: [replay] as const };
}
