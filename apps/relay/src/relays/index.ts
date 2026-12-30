// Commands, queries, events, and runtime bundle for F15.S02.M01 (PS-118) Relay Service.
// Every defineCommand / defineQuery places literal `name` and `module: 'F15.S02.M01'` at the top
// within the first 800 characters for static recognition by tools/status/status.mjs.
import {
  defineCommand,
  defineEvent,
  defineQuery,
  ok,
  z,
} from '@classrup/kernel';
import { platformRelayErrors, type PlatformRelayErrorCode } from './errors.ts';
import {
  createRelayService,
  type DispatcherStatusSnapshot,
  type RelayService,
  type RelayServiceMutation,
  type RelayServiceOptions,
} from './service.ts';
import {
  MAX_RESTORE_ANNOUNCEMENTS_SERVED,
  MAX_ROTATE_REASON_CHARS,
  MAX_WELL_KNOWN_SECTION_BYTES,
  RELAY_IDENTITY_SCHEMA_ID,
  RELAY_IDENTITY_STATUSES,
  RELAY_PROCESS_STATES,
  RELAY_RECEIPT_CONTEXT,
  RELAY_RECEIPT_SCHEMA_ID,
  RELAY_RESTORE_SCHEMA_ID,
  RELAY_REVOCATION_SCHEMA_ID,
  RELAY_REVOKE_CONTEXT,
  RELAY_REVOKE_REASONS,
  RELAY_ROTATE_CONTEXT,
  RELAY_ROTATION_SCHEMA_ID,
  RELAY_SERVICE_MODULE_ID,
  ROTATION_COOLDOWN_MS,
  createMemoryRelayKeyMaterialPort,
  deriveRelayId,
  formatRelayDestination,
  formatRelayKeyId,
  getRelayIdentityInputSchema,
  getRelayStatusInputSchema,
  relayIdentityFingerprint,
  relayIdentityMachine,
  relayIdentityMetaRepo,
  relayIdentityMetaSchema,
  relayIdentityRecordSchema,
  relayIdentityRepo,
  relayProcessMachine,
  relayReceiptSchema,
  relayRestoreAnnouncementSchema,
  relayRevocationStatementSchema,
  relayRotationStatementSchema,
  revokeRelayIdentityInputSchema,
  rotateRelayIdentityInputSchema,
  signRelayReceipt,
  signRelayRevocationStatement,
  signRelayRotationStatement,
  statementCidOf,
  verifyRelayReceipt,
  verifyRelayRevocationStatement,
  verifyRelayRotationStatement,
  type GetRelayIdentityInput,
  type GetRelayStatusInput,
  type NewIdentityHook,
  type ReceiptPort,
  type RelayIdentityDocument,
  type RelayIdentityMeta,
  type RelayIdentityRecord,
  type RelayIdentityRotatedEventPayload,
  type RelayIdentityStatus,
  type RelayKeyMaterialPort,
  type RelayProcessState,
  type RelayReceipt,
  type RelayRestoreAnnouncement,
  type RelayRevocationStatement,
  type RelayRevokeReason,
  type RelayRotationStatement,
  type RelaySignerPort,
  type RelayStatusOutput,
  type RevokeRelayIdentityInput,
  type RevokeRelayIdentityOutput,
  type RotateRelayIdentityInput,
  type RotateRelayIdentityOutput,
  type WellKnownSectionPort,
} from './types.ts';

export {
  platformRelayErrors,
  type PlatformRelayErrorCode,
  createRelayService,
  type DispatcherStatusSnapshot,
  type RelayService,
  type RelayServiceMutation,
  type RelayServiceOptions,
  MAX_RESTORE_ANNOUNCEMENTS_SERVED,
  MAX_ROTATE_REASON_CHARS,
  MAX_WELL_KNOWN_SECTION_BYTES,
  RELAY_IDENTITY_SCHEMA_ID,
  RELAY_IDENTITY_STATUSES,
  RELAY_PROCESS_STATES,
  RELAY_RECEIPT_CONTEXT,
  RELAY_RECEIPT_SCHEMA_ID,
  RELAY_RESTORE_SCHEMA_ID,
  RELAY_REVOCATION_SCHEMA_ID,
  RELAY_REVOKE_CONTEXT,
  RELAY_REVOKE_REASONS,
  RELAY_ROTATE_CONTEXT,
  RELAY_ROTATION_SCHEMA_ID,
  RELAY_SERVICE_MODULE_ID,
  ROTATION_COOLDOWN_MS,
  createMemoryRelayKeyMaterialPort,
  deriveRelayId,
  formatRelayDestination,
  formatRelayKeyId,
  getRelayIdentityInputSchema,
  getRelayStatusInputSchema,
  relayIdentityFingerprint,
  relayIdentityMachine,
  relayIdentityMetaRepo,
  relayIdentityMetaSchema,
  relayIdentityRecordSchema,
  relayIdentityRepo,
  relayProcessMachine,
  relayReceiptSchema,
  relayRestoreAnnouncementSchema,
  relayRevocationStatementSchema,
  relayRotationStatementSchema,
  revokeRelayIdentityInputSchema,
  rotateRelayIdentityInputSchema,
  signRelayReceipt,
  signRelayRevocationStatement,
  signRelayRotationStatement,
  statementCidOf,
  verifyRelayReceipt,
  verifyRelayRevocationStatement,
  verifyRelayRotationStatement,
  type GetRelayIdentityInput,
  type GetRelayStatusInput,
  type NewIdentityHook,
  type ReceiptPort,
  type RelayIdentityDocument,
  type RelayIdentityMeta,
  type RelayIdentityRecord,
  type RelayIdentityRotatedEventPayload,
  type RelayIdentityStatus,
  type RelayKeyMaterialPort,
  type RelayProcessState,
  type RelayReceipt,
  type RelayRestoreAnnouncement,
  type RelayRevocationStatement,
  type RelayRevokeReason,
  type RelayRotationStatement,
  type RelaySignerPort,
  type RelayStatusOutput,
  type RevokeRelayIdentityInput,
  type RevokeRelayIdentityOutput,
  type RotateRelayIdentityInput,
  type RotateRelayIdentityOutput,
  type WellKnownSectionPort,
};

export const relayIdentityRotatedEventSchema = z.strictObject({
  relayId: z.string().min(1).max(128),
  change: z.enum(['rotated', 'revoked']),
  newKeyId: z.string().min(1).max(160).optional(),
  retiredKeyId: z.string().min(1).max(160).optional(),
  revokedKeyId: z.string().min(1).max(160).optional(),
  reason: z.string().max(MAX_ROTATE_REASON_CHARS).optional(),
  at: z.string().min(10).max(64),
});

export const platformRelayIdentityRotatedEvent = defineEvent(
  'platform.relay_identity.rotated',
  1,
  'P0',
  relayIdentityRotatedEventSchema,
);

export interface RelayServiceBundle {
  readonly service: RelayService;
  readonly commands: readonly [
    ReturnType<typeof defineCommand>,
    ReturnType<typeof defineCommand>,
  ];
  readonly queries: readonly [
    ReturnType<typeof defineQuery>,
    ReturnType<typeof defineQuery>,
  ];
  readonly events: readonly [typeof platformRelayIdentityRotatedEvent];
}

export function createRelayServiceBundle(options: RelayServiceOptions = {}): RelayServiceBundle {
  const service = createRelayService(options);

  const rotateCmd = defineCommand({
    name: 'platform.relay_identity.rotate',
    module: 'F15.S02.M01',
    capability: 'platform.relay_identity.rotate',
    input: rotateRelayIdentityInputSchema,
    idempotent: true,
    surface: 'relay',
    handler: async (ctx, input) => {
      const res = service.rotate(ctx.tx, ctx.actor, input);
      if (!res.ok) return res;
      if (res.value.rotatedEvent) {
        ctx.emit(platformRelayIdentityRotatedEvent, {
          aggregate: { type: 'platform.relay_identity', id: res.value.rotatedEvent.relayId },
          revision: input.expectedRevision + 1,
          payload: res.value.rotatedEvent,
        });
      }
      return ok(res.value.data);
    },
  });

  const revokeCmd = defineCommand({
    name: 'platform.relay_identity.revoke',
    module: 'F15.S02.M01',
    capability: 'platform.relay_identity.revoke',
    input: revokeRelayIdentityInputSchema,
    idempotent: true,
    surface: 'relay',
    handler: async (ctx, input) => {
      const res = service.revoke(ctx.tx, ctx.actor, input, 'local');
      if (!res.ok) return res;
      if (res.value.rotatedEvent) {
        ctx.emit(platformRelayIdentityRotatedEvent, {
          aggregate: { type: 'platform.relay_identity', id: res.value.rotatedEvent.relayId },
          revision: input.expectedRevision + 1,
          payload: res.value.rotatedEvent,
        });
      }
      return ok(res.value.data);
    },
  });

  const getIdentityQuery = defineQuery({
    name: 'platform.relay_identity.get',
    module: 'F15.S02.M01',
    capability: 'platform.relay_identity.read_public',
    input: getRelayIdentityInputSchema,
    surface: 'relay',
    auth: 'public',
    handler: async (ctx, input) => service.getIdentity(ctx.tx, input),
  });

  const getStatusQuery = defineQuery({
    name: 'platform.relay.get_status',
    module: 'F15.S02.M01',
    capability: 'platform.relay.read_status',
    input: getRelayStatusInputSchema,
    surface: 'relay',
    handler: async (ctx) => service.getStatus(ctx.tx, ctx.actor),
  });

  return {
    service,
    commands: [rotateCmd, revokeCmd],
    queries: [getIdentityQuery, getStatusQuery],
    events: [platformRelayIdentityRotatedEvent],
  };
}
