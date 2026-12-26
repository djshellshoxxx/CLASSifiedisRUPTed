// Commands, queries, events, subscribers, and runtime bundle for F16.S01.M01 (PS-126).
// Every defineCommand / defineQuery places literal `name` and `module: 'F16.S01.M01'` at the top
// within the first 800 characters for static recognition by tools/status/status.mjs.
import {
  actorKey,
  createSystemClock,
  defineCommand,
  defineEvent,
  defineQuery,
  defineSubscriber,
  ok,
  z,
  type Clock,
  type Emit,
  type Logger,
  type MetricsRegistry,
  type Storage,
} from '@classrup/kernel';
import {
  createAuditService,
  type AuditService,
  type AuditSigner,
  type PepperInput,
} from './audit.ts';
import {
  createCapabilityRegistry,
  createRelayAuthzPort,
  createVaultAuthzPort,
  DEFAULT_CAPABILITY_ENTRIES,
  type CapabilityRegistry,
  type RelayAuthzPort,
} from './policy.ts';
import {
  createRoleService,
  type RoleAssignedEventPayload,
  type RoleRevokedEventPayload,
  type RoleService,
} from './roles.ts';
import {
  activateImportInputSchema,
  approveRoleInputSchema,
  assignRoleInputSchema,
  bootstrapRoleInputSchema,
  DID_KEY_RE,
  listAnchorsInputSchema,
  listAuditEntriesInputSchema,
  listRoleAssignmentsInputSchema,
  proposeRoleInputSchema,
  revokeRoleInputSchema,
  ROLES,
  TENANT_SCOPE_RE,
  verifyChainInputSchema,
  type SuspensionResolverPort,
} from './types.ts';

export const roleAssignedEventSchema = z.strictObject({
  assignmentId: z.string().max(512).min(1),
  subjectDid: z.string().regex(DID_KEY_RE),
  tenantScope: z.string().max(512).regex(TENANT_SCOPE_RE),
  role: z.enum(ROLES),
  via: z.enum(['bootstrap', 'break_glass', 'propose', 'approve', 'assign', 'import', 'system']),
  breakGlass: z.boolean(),
  grantedAt: z.string().max(64).min(20),
  expiresAt: z.string().max(64).min(20).optional(),
  statementCid: z.string().max(512).min(1).optional(),
});

export const roleRevokedEventSchema = z.strictObject({
  assignmentId: z.string().max(512).min(1),
  subjectDid: z.string().max(512),
  tenantScope: z.string().max(512).regex(TENANT_SCOPE_RE),
  role: z.enum(ROLES),
  reason: z.string().max(4096).min(1),
  revokedAt: z.string().max(64).min(20),
  lastAdmin: z.boolean(),
  lastOperator: z.boolean(),
  statementCid: z.string().max(512).min(1).optional(),
});

export const securityRoleAssignedEvent = defineEvent(
  'security.role.assigned',
  1,
  'P1',
  roleAssignedEventSchema,
);

export const securityRoleRevokedEvent = defineEvent(
  'security.role.revoked',
  1,
  'P1',
  roleRevokedEventSchema,
);

// Consumed cross-module event definitions (mod_authorization/commands_queries_events.md).
const sessionRevokedEventSchema = z.strictObject({
  subjectDid: z.string().max(512).min(1).optional(),
  did: z.string().max(512).min(1).optional(),
  sessionId: z.string().max(512).min(1).optional(),
});

const portableDocPublishedSchema = z.strictObject({
  did: z.string().max(512).min(1),
  status: z.enum(['active', 'contested', 'erased']).optional(),
  revokedKeyIds: z.array(z.string().max(512)).max(100000).optional(),
  activeKeyId: z.string().max(512).optional(),
});

const moderationActionEventSchema = z.object({
  subjectDid: z.string().max(512).min(1).optional(),
  did: z.string().max(512).min(1).optional(),
  subjectKey: z.string().max(512).min(1).optional(),
  tenantScope: z.string().max(512).min(1).optional(),
  tenantId: z.string().max(512).min(1).optional(),
});

const legalHoldEventSchema = z.strictObject({
  subjectDid: z.string().max(512).min(1).optional(),
  subjectId: z.string().max(512).min(1).optional(),
  holdId: z.string().max(512).min(1).optional(),
});

export const externalSessionRevokedEvent = defineEvent(
  'identity.session.revoked',
  1,
  'P1',
  sessionRevokedEventSchema,
);

export const externalPortableDocPublishedEvent = defineEvent(
  'identity.portable_doc.published',
  1,
  'P1',
  portableDocPublishedSchema,
);

export const externalModerationActionAppliedEvent = defineEvent(
  'moderation.action.applied',
  1,
  'P1',
  moderationActionEventSchema,
);

export const externalModerationActionRevertedEvent = defineEvent(
  'moderation.action.reverted',
  1,
  'P1',
  moderationActionEventSchema,
);

export const externalLegalHoldPlacedEvent = defineEvent(
  'privacy.legal_hold.placed',
  1,
  'P1',
  legalHoldEventSchema,
);

export const externalLegalHoldReleasedEvent = defineEvent(
  'privacy.legal_hold.released',
  1,
  'P1',
  legalHoldEventSchema,
);

export interface SecurityAuthzBundleOptions {
  readonly storage: Storage;
  readonly pepper: PepperInput;
  readonly tenantId?: string;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly metrics?: MetricsRegistry;
  readonly anchorSigner?: AuditSigner;
  readonly previousAnchorSigners?: readonly string[];
  readonly statementSigner?: {
    readonly signerDid: string;
    readonly privateKey: Uint8Array;
  };
  readonly relayCacheTtlMs?: number;
  readonly nextId?: () => string;
  readonly capabilityRegistry?: CapabilityRegistry;
  readonly isKnownTenant?: (tenantId: string) => boolean;
  readonly suspensionResolver?: SuspensionResolverPort;
}

export interface SecurityAuthzBundle {
  readonly audit: AuditService;
  readonly roles: RoleService;
  readonly capabilityRegistry: CapabilityRegistry;
  readonly vaultAuthz: ReturnType<typeof createVaultAuthzPort>;
  readonly relayAuthz: RelayAuthzPort;
  readonly commands: readonly [
    ReturnType<typeof defineCommand>,
    ReturnType<typeof defineCommand>,
    ReturnType<typeof defineCommand>,
    ReturnType<typeof defineCommand>,
    ReturnType<typeof defineCommand>,
    ReturnType<typeof defineCommand>,
  ];
  readonly queries: readonly [
    ReturnType<typeof defineQuery>,
    ReturnType<typeof defineQuery>,
    ReturnType<typeof defineQuery>,
    ReturnType<typeof defineQuery>,
  ];
  readonly events: readonly [typeof securityRoleAssignedEvent, typeof securityRoleRevokedEvent];
  readonly subscribers: readonly [
    ReturnType<typeof defineSubscriber>,
    ReturnType<typeof defineSubscriber>,
    ReturnType<typeof defineSubscriber>,
    ReturnType<typeof defineSubscriber>,
    ReturnType<typeof defineSubscriber>,
    ReturnType<typeof defineSubscriber>,
  ];
}

export function createSecurityAuthzBundle(options: SecurityAuthzBundleOptions): SecurityAuthzBundle {
  const clock = options.clock ?? createSystemClock();
  const capabilityRegistry = options.capabilityRegistry ?? createCapabilityRegistry(DEFAULT_CAPABILITY_ENTRIES);

  const audit = createAuditService({
    pepper: options.pepper,
    clock,
    logger: options.logger,
    metrics: options.metrics,
    anchorSigner: options.anchorSigner,
    previousAnchorSigners: options.previousAnchorSigners,
    nextId: options.nextId,
  });

  let relayAuthzRef: RelayAuthzPort | undefined;
  const roles = createRoleService({
    audit,
    clock,
    logger: options.logger,
    metrics: options.metrics,
    nextId: options.nextId,
    isKnownTenant: options.isKnownTenant,
    statementSigner: options.statementSigner,
    onInvalidateSubject: (subjectDid, tenantScope) => {
      relayAuthzRef?.invalidate(subjectDid, tenantScope, { beforeCommit: true });
    },
  });

  const roleResolver = roles.createRoleResolverPort(options.storage, options.tenantId);
  const keyStatusPort = roles.createKeyStatusPort(options.storage, options.tenantId);

  const vaultAuthz = createVaultAuthzPort({
    registry: capabilityRegistry,
    logger: options.logger,
    metrics: options.metrics,
  });

  const relayAuthz = createRelayAuthzPort({
    roleResolver,
    keyStatusPort,
    suspensionResolver: options.suspensionResolver,
    registry: capabilityRegistry,
    clock,
    cacheTtlMs: options.relayCacheTtlMs,
    logger: options.logger,
    metrics: options.metrics,
  });
  relayAuthzRef = relayAuthz;

  const emitAssigned = (emit: Emit, list: readonly RoleAssignedEventPayload[]): void => {
    for (const ev of list) {
      emit(securityRoleAssignedEvent, {
        aggregate: { type: 'security.role_assignment', id: ev.assignmentId },
        revision: 1,
        payload: ev,
      });
    }
  };

  const emitRevoked = (emit: Emit, list: readonly RoleRevokedEventPayload[]): void => {
    for (const ev of list) {
      emit(securityRoleRevokedEvent, {
        aggregate: { type: 'security.role_assignment', id: ev.assignmentId },
        revision: 2,
        payload: ev,
      });
    }
  };

  const assignCmd = defineCommand({
    name: 'security.roleassignment.assign',
    module: 'F16.S01.M01',
    capability: 'security.roleassignment.assign',
    input: assignRoleInputSchema,
    idempotent: true,
    surface: 'both',
    handler: async (ctx, input) => {
      const res = await roles.assignRole(ctx.tx, ctx.actor, input);
      if (!res.ok) return res;
      emitAssigned(ctx.emit, res.value.assignedEvents);
      audit.maybePublishAnchor(ctx.tx);
      return ok(res.value.data);
    },
  });

  const proposeCmd = defineCommand({
    name: 'security.roleassignment.propose',
    module: 'F16.S01.M01',
    capability: 'security.roleassignment.propose',
    input: proposeRoleInputSchema,
    idempotent: true,
    surface: 'both',
    handler: async (ctx, input) => {
      const res = await roles.proposeRole(ctx.tx, ctx.actor, input);
      if (!res.ok) return res;
      emitAssigned(ctx.emit, res.value.assignedEvents);
      audit.maybePublishAnchor(ctx.tx);
      return ok(res.value.data);
    },
  });

  const approveCmd = defineCommand({
    name: 'security.roleassignment.approve',
    module: 'F16.S01.M01',
    capability: 'security.roleassignment.approve',
    input: approveRoleInputSchema,
    idempotent: true,
    surface: 'both',
    handler: async (ctx, input) => {
      const res = await roles.approveRole(ctx.tx, ctx.actor, input);
      if (!res.ok) return res;
      emitAssigned(ctx.emit, res.value.assignedEvents);
      audit.maybePublishAnchor(ctx.tx);
      return ok(res.value.data);
    },
  });

  const activateImportCmd = defineCommand({
    name: 'security.roleassignment.activate_import',
    module: 'F16.S01.M01',
    capability: 'security.roleassignment.activate_import',
    input: activateImportInputSchema,
    idempotent: true,
    surface: 'both',
    handler: async (ctx, input) => {
      const res = await roles.activateImport(ctx.tx, ctx.actor, input);
      if (!res.ok) return res;
      emitAssigned(ctx.emit, res.value.assignedEvents);
      audit.maybePublishAnchor(ctx.tx);
      return ok(res.value.data);
    },
  });

  const bootstrapCmd = defineCommand({
    name: 'security.roleassignment.bootstrap',
    module: 'F16.S01.M01',
    capability: 'security.roleassignment.bootstrap',
    input: bootstrapRoleInputSchema,
    idempotent: true,
    surface: 'vault',
    handler: async (ctx, input) => {
      const res = await roles.bootstrap(ctx.tx, input, {
        origin: 'local',
        surface: 'vault',
        actorIdentifier: input.osUser ?? actorKey(ctx.actor),
      });
      if (!res.ok) return res;
      emitAssigned(ctx.emit, res.value.assignedEvents);
      audit.maybePublishAnchor(ctx.tx);
      return ok(res.value.data);
    },
  });

  const revokeCmd = defineCommand({
    name: 'security.roleassignment.revoke',
    module: 'F16.S01.M01',
    capability: 'security.roleassignment.revoke',
    input: revokeRoleInputSchema,
    idempotent: true,
    surface: 'both',
    handler: async (ctx, input) => {
      const res = await roles.revokeRole(ctx.tx, ctx.actor, input);
      if (!res.ok) return res;
      emitRevoked(ctx.emit, res.value.revokedEvents);
      audit.maybePublishAnchor(ctx.tx);
      return ok(res.value.data);
    },
  });

  const listRolesQuery = defineQuery({
    name: 'security.roleassignment.list',
    module: 'F16.S01.M01',
    capability: 'security.roleassignment.list',
    input: listRoleAssignmentsInputSchema,
    surface: 'both',
    handler: async (ctx, input) => roles.listAssignments(ctx.tx, input),
  });

  const listAuditQuery = defineQuery({
    name: 'security.auditentry.list',
    module: 'F16.S01.M01',
    capability: 'security.auditentry.list',
    input: listAuditEntriesInputSchema,
    surface: 'both',
    handler: async (ctx, input) => audit.listEntries(ctx.tx, input),
  });

  const verifyChainQuery = defineQuery({
    name: 'security.auditentry.verify_chain',
    module: 'F16.S01.M01',
    capability: 'security.auditentry.verify_chain',
    input: verifyChainInputSchema,
    surface: 'both',
    handler: async (ctx, input) => audit.verifyStoredChain(ctx.tx, input),
  });

  const listAnchorsQuery = defineQuery({
    name: 'security.auditentry.list_anchors',
    module: 'F16.S01.M01',
    capability: 'security.auditentry.list_anchors',
    input: listAnchorsInputSchema,
    surface: 'both',
    handler: async (ctx, input) => audit.listAnchors(ctx.tx, input),
  });

  const subSessionRevoked = defineSubscriber({
    name: 'security.session_revoked',
    module: 'F16.S01.M01',
    events: [externalSessionRevokedEvent],
    handler: async (_ctx, envelope) => {
      const payload = envelope.payload as z.infer<typeof sessionRevokedEventSchema>;
      const target = payload.subjectDid ?? payload.did;
      if (target) relayAuthz.invalidate(target);
      return ok(undefined);
    },
  });

  const subPortableDoc = defineSubscriber({
    name: 'security.portable_doc_published',
    module: 'F16.S01.M01',
    events: [externalPortableDocPublishedEvent],
    handler: async (ctx, envelope) => {
      const payload = envelope.payload as z.infer<typeof portableDocPublishedSchema>;
      relayAuthz.invalidate(payload.did);
      if (payload.revokedKeyIds) {
        for (const kid of payload.revokedKeyIds) {
          const kRes = roles.handleKeyStatusEvent(ctx.tx, {
            keyId: kid,
            status: 'revoked',
            subjectDid: payload.did,
            reason: 'portable_doc_key_revoked',
          });
          if (!kRes.ok) return kRes;
        }
      }
      if (payload.activeKeyId) {
        const aRes = roles.handleKeyStatusEvent(ctx.tx, {
          keyId: payload.activeKeyId,
          status: 'active',
          subjectDid: payload.did,
        });
        if (!aRes.ok) return aRes;
      }
      if (payload.status === 'contested') {
        const res = roles.handleSubjectContested(ctx.tx, {
          subjectDid: payload.did,
          reason: 'subject_contested',
        });
        if (!res.ok) return res;
        emitRevoked(ctx.emit, res.value.revokedEvents);
      } else if (payload.status === 'erased') {
        const res = roles.handleSubjectErased(ctx.tx, { subjectDid: payload.did });
        if (!res.ok) return res;
        emitRevoked(ctx.emit, res.value.revokedEvents);
      }
      return ok(undefined);
    },
  });

  const subModerationApplied = defineSubscriber({
    name: 'security.moderation_applied',
    module: 'F16.S01.M01',
    events: [externalModerationActionAppliedEvent],
    handler: async (_ctx, envelope) => {
      const payload = envelope.payload as z.infer<typeof moderationActionEventSchema>;
      const target = payload.subjectDid ?? payload.did ?? payload.subjectKey;
      const scope =
        payload.tenantScope ??
        payload.tenantId ??
        (typeof envelope.tenantId === 'string' && envelope.tenantId.length > 0 ? envelope.tenantId : undefined);
      if (target) relayAuthz.invalidate(target, scope);
      return ok(undefined);
    },
  });

  const subModerationReverted = defineSubscriber({
    name: 'security.moderation_reverted',
    module: 'F16.S01.M01',
    events: [externalModerationActionRevertedEvent],
    handler: async (_ctx, envelope) => {
      const payload = envelope.payload as z.infer<typeof moderationActionEventSchema>;
      const target = payload.subjectDid ?? payload.did ?? payload.subjectKey;
      const scope =
        payload.tenantScope ??
        payload.tenantId ??
        (typeof envelope.tenantId === 'string' && envelope.tenantId.length > 0 ? envelope.tenantId : undefined);
      if (target) relayAuthz.invalidate(target, scope);
      return ok(undefined);
    },
  });

  const subLegalHoldPlaced = defineSubscriber({
    name: 'security.legal_hold_placed',
    module: 'F16.S01.M01',
    events: [externalLegalHoldPlacedEvent],
    handler: async (ctx, envelope) => {
      const payload = envelope.payload as z.infer<typeof legalHoldEventSchema>;
      const target = payload.subjectDid ?? payload.subjectId;
      if (!target) return ok(undefined);
      return audit.placeLegalHold(ctx.tx, target, payload.holdId);
    },
  });

  const subLegalHoldReleased = defineSubscriber({
    name: 'security.legal_hold_released',
    module: 'F16.S01.M01',
    events: [externalLegalHoldReleasedEvent],
    handler: async (ctx, envelope) => {
      const payload = envelope.payload as z.infer<typeof legalHoldEventSchema>;
      const target = payload.subjectDid ?? payload.subjectId;
      if (!target) return ok(undefined);
      return audit.releaseLegalHold(ctx.tx, target);
    },
  });

  return {
    audit,
    roles,
    capabilityRegistry,
    vaultAuthz,
    relayAuthz,
    commands: [assignCmd, proposeCmd, approveCmd, activateImportCmd, bootstrapCmd, revokeCmd],
    queries: [listRolesQuery, listAuditQuery, verifyChainQuery, listAnchorsQuery],
    events: [securityRoleAssignedEvent, securityRoleRevokedEvent],
    subscribers: [
      subSessionRevoked,
      subPortableDoc,
      subModerationApplied,
      subModerationReverted,
      subLegalHoldPlaced,
      subLegalHoldReleased,
    ],
  };
}
