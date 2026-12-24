// CTR-CAP-001:CAP-7: connects the command bus AuditPort to the tamper-evident audit log. The bus reports every
// Allow/Deny of a state-changing command; only identifiers and the decision are copied, never input or output.
import {
  appError,
  defineCommand,
  err,
  ok,
  z,
  type AuditPort,
  type Bus,
  type CommandDef,
} from '@classrup/kernel';
import type { AuditService } from './audit.ts';

export const BUS_AUDIT_OPERATION = 'security.auditentry.record';
const SYSTEM_ACTOR = Object.freeze({ kind: 'system' as const, id: 'security.audit', roles: Object.freeze([] as string[]) });

const busAuditInputSchema = z.strictObject({
  at: z.string().min(20).max(64),
  tenantId: z.string().max(512).min(1),
  actorId: z.string().max(512).min(1),
  capability: z.string().max(256).min(1),
  operation: z.string().max(256).min(1),
  resourceType: z.string().max(4096).optional(),
  resourceId: z.string().max(4096).optional(),
  outcome: z.enum(['allow', 'deny', 'error']),
  code: z.string().max(256).optional(),
});

export interface BusAudit {
  /** Register in the same registry as the audited commands. System actor only. */
  readonly command: CommandDef;
  /** Pass as `createBus({ audit })`. Rejects when the entry cannot be written, so the bus reports the failure. */
  readonly port: AuditPort;
}

/** `bus` is read lazily because the bus needs the port before it exists. */
export function createBusAudit(audit: AuditService, bus: () => Bus): BusAudit {
  const command = defineCommand({
    name: BUS_AUDIT_OPERATION,
    module: 'F16.S01.M01',
    capability: BUS_AUDIT_OPERATION,
    input: busAuditInputSchema,
    idempotent: false,
    handler(ctx, input) {
      if (ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));
      const written = audit.appendEntry(ctx.tx, {
        actorIdentifier: input.actorId,
        capability: input.capability,
        ...(input.resourceType !== undefined ? { resourceType: input.resourceType } : {}),
        ...(input.resourceId !== undefined ? { resourceId: input.resourceId } : {}),
        outcome: input.outcome,
        ...(input.code !== undefined ? { errorCode: input.code } : {}),
        reason: input.operation,
        tenantId: input.tenantId,
        occurredAt: input.at,
      });
      if (!written.ok) return written;
      const anchored = audit.maybePublishAnchor(ctx.tx);
      return anchored.ok ? ok({ seq: written.value.seq }) : anchored;
    },
  });

  return {
    command,
    port: {
      async record(entry) {
        // The append is itself a command; auditing it would recurse.
        if (entry.operation === BUS_AUDIT_OPERATION) return;
        const result = await bus().dispatch(
          { actor: SYSTEM_ACTOR, tenantId: entry.tenantId, correlationId: entry.correlationId },
          BUS_AUDIT_OPERATION,
          {
            at: entry.at,
            tenantId: entry.tenantId,
            actorId: entry.actor.id,
            capability: entry.capability,
            operation: entry.operation,
            ...(entry.resource ? { resourceType: entry.resource.type, resourceId: entry.resource.id } : {}),
            outcome: entry.decision === 'deny' ? 'deny' : entry.outcome === 'error' ? 'error' : 'allow',
            ...(entry.code !== undefined ? { code: entry.code } : {}),
          },
        );
        if (!result.ok) throw new Error(`audit append failed: ${result.error.code}`);
      },
    },
  };
}
