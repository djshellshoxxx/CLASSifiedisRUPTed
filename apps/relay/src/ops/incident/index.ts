// Commands, queries, events, subscribers, and runtime bundle for F16.S03.M02 (PS-131) Incident Records.
// Every defineCommand / defineQuery places literal `name` and `module: 'F16.S03.M02'` at the top
// within the first 800 characters for static recognition by tools/status/status.mjs.
import {
  defineCommand,
  defineEvent,
  defineQuery,
  defineSubscriber,
  ok,
  z,
} from '@classrup/kernel';
import { securityIncidentErrors, type SecurityIncidentErrorCode } from './errors.ts';
import {
  createIncidentService,
  type AnnotateIncidentOutput,
  type CloseIncidentOutput,
  type ContainIncidentOutput,
  type IncidentMutationResult,
  type IncidentService,
  type IncidentServiceOptions,
  type IncidentWithTimeline,
  type NotifyIncidentOutput,
  type OpenIncidentOutput,
  type RedactIncidentEntryOutput,
  type ResolveIncidentOutput,
  type TriageIncidentOutput,
} from './service.ts';
import {
  AFFECTED_USERS_ESTIMATES,
  ANNOTATE_KINDS,
  DEFAULT_BREACH_NOTIFICATION_HOURS,
  HOOK_LOW_SEV_HOURLY_CAP,
  INCIDENT_CATEGORIES,
  INCIDENT_CLOSE_REASONS,
  INCIDENT_DATA_CLASSES,
  INCIDENT_LIST_MAX_LIMIT,
  INCIDENT_NOTICE_SCHEMA_ID,
  INCIDENT_RECORDS_MODULE_ID,
  INCIDENT_SCHEMA_ID,
  INCIDENT_SEVERITIES,
  INCIDENT_SQL_MIGRATION,
  INCIDENT_STATUSES,
  MAX_BREACH_NOTIFICATION_HOURS,
  MAX_RELATED_REFS,
  MAX_SEVERITY_HISTORY,
  MAX_TIMELINE_ROWS,
  MIN_BREACH_NOTIFICATION_HOURS,
  NOTIFICATION_DECISIONS,
  NOTIFICATION_DECISION_DUE_MS,
  OPERATOR_COMMANDS_PER_HOUR_LIMIT,
  REASON_MAX_CP,
  REASON_MIN_CP,
  SLA_TARGETS_MS,
  TIMELINE_KINDS,
  TIMELINE_TEXT_MAX_CP,
  TITLE_MAX_CP,
  TITLE_MIN_CP,
  annotateIncidentInputSchema,
  breachNoticeBasisSchema,
  breachNoticeSourceSchema,
  closeIncidentInputSchema,
  computeRedactionHash,
  containIncidentInputSchema,
  containsSecretPattern,
  getIncidentInputSchema,
  incidentMachine,
  incidentMetaRepo,
  incidentNoticeStatementSchema,
  incidentRecordSchema,
  incidentRepo,
  incidentRuntimeMetaSchema,
  incidentTimelineRepo,
  incidentTimelineRowSchema,
  listIncidentsInputSchema,
  notifyIncidentInputSchema,
  openIncidentInputSchema,
  redactIncidentEntryInputSchema,
  resolveIncidentInputSchema,
  severityHistoryEntrySchema,
  signIncidentNoticeStatement,
  triageIncidentInputSchema,
  verifyIncidentNoticeStatement,
  type AffectedUsersEstimate,
  type AnnotateKind,
  type AnnotateIncidentInput,
  type BreachNoticeBasis,
  type CloseIncidentInput,
  type ContainIncidentInput,
  type GetIncidentInput,
  type IncidentCategory,
  type IncidentCloseReason,
  type IncidentClosedEventPayload,
  type IncidentDataClass,
  type IncidentNoticeDeliveryPort,
  type IncidentNoticeSigner,
  type IncidentNoticeStatement,
  type IncidentOpenedEventPayload,
  type IncidentRecord,
  type IncidentSeverity,
  type IncidentStatus,
  type IncidentTimelineRow,
  type JurisdictionProfileResolverPort,
  type ListIncidentsInput,
  type NotificationDecision,
  type NotifyIncidentInput,
  type OpenIncidentInput,
  type RedactIncidentEntryInput,
  type ResolveIncidentInput,
  type SeverityHistoryEntry,
  type TimelineKind,
  type TriageIncidentInput,
} from './types.ts';

export {
  securityIncidentErrors,
  type SecurityIncidentErrorCode,
  createIncidentService,
  type AnnotateIncidentOutput,
  type CloseIncidentOutput,
  type ContainIncidentOutput,
  type IncidentMutationResult,
  type IncidentService,
  type IncidentServiceOptions,
  type IncidentWithTimeline,
  type NotifyIncidentOutput,
  type OpenIncidentOutput,
  type RedactIncidentEntryOutput,
  type ResolveIncidentOutput,
  type TriageIncidentOutput,
  AFFECTED_USERS_ESTIMATES,
  ANNOTATE_KINDS,
  DEFAULT_BREACH_NOTIFICATION_HOURS,
  HOOK_LOW_SEV_HOURLY_CAP,
  INCIDENT_CATEGORIES,
  INCIDENT_CLOSE_REASONS,
  INCIDENT_DATA_CLASSES,
  INCIDENT_LIST_MAX_LIMIT,
  INCIDENT_NOTICE_SCHEMA_ID,
  INCIDENT_RECORDS_MODULE_ID,
  INCIDENT_SCHEMA_ID,
  INCIDENT_SEVERITIES,
  INCIDENT_SQL_MIGRATION,
  INCIDENT_STATUSES,
  MAX_BREACH_NOTIFICATION_HOURS,
  MAX_RELATED_REFS,
  MAX_SEVERITY_HISTORY,
  MAX_TIMELINE_ROWS,
  MIN_BREACH_NOTIFICATION_HOURS,
  NOTIFICATION_DECISIONS,
  NOTIFICATION_DECISION_DUE_MS,
  OPERATOR_COMMANDS_PER_HOUR_LIMIT,
  REASON_MAX_CP,
  REASON_MIN_CP,
  SLA_TARGETS_MS,
  TIMELINE_KINDS,
  TIMELINE_TEXT_MAX_CP,
  TITLE_MAX_CP,
  TITLE_MIN_CP,
  annotateIncidentInputSchema,
  breachNoticeBasisSchema,
  breachNoticeSourceSchema,
  closeIncidentInputSchema,
  computeRedactionHash,
  containIncidentInputSchema,
  containsSecretPattern,
  getIncidentInputSchema,
  incidentMachine,
  incidentMetaRepo,
  incidentNoticeStatementSchema,
  incidentRecordSchema,
  incidentRepo,
  incidentRuntimeMetaSchema,
  incidentTimelineRepo,
  incidentTimelineRowSchema,
  listIncidentsInputSchema,
  notifyIncidentInputSchema,
  openIncidentInputSchema,
  redactIncidentEntryInputSchema,
  resolveIncidentInputSchema,
  severityHistoryEntrySchema,
  signIncidentNoticeStatement,
  triageIncidentInputSchema,
  verifyIncidentNoticeStatement,
  type AffectedUsersEstimate,
  type AnnotateKind,
  type AnnotateIncidentInput,
  type BreachNoticeBasis,
  type CloseIncidentInput,
  type ContainIncidentInput,
  type GetIncidentInput,
  type IncidentCategory,
  type IncidentCloseReason,
  type IncidentClosedEventPayload,
  type IncidentDataClass,
  type IncidentNoticeDeliveryPort,
  type IncidentNoticeSigner,
  type IncidentNoticeStatement,
  type IncidentOpenedEventPayload,
  type IncidentRecord,
  type IncidentSeverity,
  type IncidentStatus,
  type IncidentTimelineRow,
  type JurisdictionProfileResolverPort,
  type ListIncidentsInput,
  type NotificationDecision,
  type NotifyIncidentInput,
  type OpenIncidentInput,
  type RedactIncidentEntryInput,
  type ResolveIncidentInput,
  type SeverityHistoryEntry,
  type TimelineKind,
  type TriageIncidentInput,
};

export const incidentOpenedEventSchema = z.strictObject({
  incidentId: z.string().min(1).max(128),
  category: z.enum(INCIDENT_CATEGORIES),
  severity: z.enum(INCIDENT_SEVERITIES),
  scope: z.string().min(1).max(256),
  source: z.enum(['manual', 'hook']),
  notificationDueAt: z.string().max(64).nullable(),
});

export const incidentClosedEventSchema = z.strictObject({
  incidentId: z.string().min(1).max(128),
  category: z.enum(INCIDENT_CATEGORIES),
  severity: z.enum(INCIDENT_SEVERITIES),
  closeReason: z.enum(INCIDENT_CLOSE_REASONS),
  durations: z.strictObject({
    acknowledgeMs: z.int().min(0).nullable(),
    containMs: z.int().min(0).nullable(),
    resolveMs: z.int().min(0).nullable(),
  }),
});

/** Relay-local P3 events — never federated and never used for user notifications. */
export const securityIncidentOpenedEvent = defineEvent(
  'security.incident.opened',
  1,
  'P3',
  incidentOpenedEventSchema,
);

export const securityIncidentClosedEvent = defineEvent(
  'security.incident.closed',
  1,
  'P3',
  incidentClosedEventSchema,
);

// Consumed event declarations for the 8 detection hooks
const hookRelayIdentityRotated = defineEvent(
  'platform.relay_identity.rotated',
  1,
  'P0',
  z.object({ relayId: z.string(), change: z.enum(['rotated', 'revoked']), reason: z.string().optional() }),
);
const hookKeyRevoked = defineEvent(
  'security.key.revoked',
  1,
  'P1',
  z.object({ keyId: z.string(), reason: z.string(), relationship: z.string() }),
);
const hookRateExceeded = defineEvent(
  'moderation.rate.exceeded',
  1,
  'P2',
  z.object({ rateClass: z.string(), prefixHash: z.string() }),
);
const hookFedRejected = defineEvent(
  'federation.record.rejected',
  1,
  'P1',
  z.object({ peerId: z.string() }),
);
const hookPeerSuspended = defineEvent(
  'federation.peer.suspended',
  1,
  'P1',
  z.object({ peerId: z.string(), reason: z.string().optional() }),
);
const hookSessionRevoked = defineEvent(
  'identity.session.revoked',
  1,
  'P1',
  z.object({ sessionId: z.string().optional() }),
);
const hookRoleAssigned = defineEvent(
  'security.role.assigned',
  1,
  'P1',
  z.object({ role: z.string(), breakGlass: z.boolean().optional() }),
);
const hookRoleRevoked = defineEvent(
  'security.role.revoked',
  1,
  'P1',
  z.object({ role: z.string(), lastAdmin: z.boolean().optional() }),
);

export interface IncidentRecordsBundle {
  readonly service: IncidentService;
  readonly commands: readonly [
    ReturnType<typeof defineCommand>,
    ReturnType<typeof defineCommand>,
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
  ];
  readonly events: readonly [typeof securityIncidentOpenedEvent, typeof securityIncidentClosedEvent];
  readonly subscribers: readonly ReturnType<typeof defineSubscriber>[];
}

export function createIncidentRecordsBundle(options: IncidentServiceOptions = {}): IncidentRecordsBundle {
  const service = createIncidentService(options);

  const openCmd = defineCommand({
    name: 'security.incident.open',
    module: 'F16.S03.M02',
    capability: 'security.incident.open',
    input: openIncidentInputSchema,
    idempotent: true,
    surface: 'relay',
    handler: async (ctx, input) => {
      const res = await service.open(ctx.tx, ctx.tenantId, ctx.actor, input);
      if (!res.ok) return res;
      if (res.value.openedEvent) {
        ctx.emit(securityIncidentOpenedEvent, {
          aggregate: { type: 'security.incident', id: res.value.openedEvent.incidentId },
          revision: 1,
          payload: res.value.openedEvent,
        });
      }
      return ok(res.value.data);
    },
  });

  const triageCmd = defineCommand({
    name: 'security.incident.triage',
    module: 'F16.S03.M02',
    capability: 'security.incident.triage',
    input: triageIncidentInputSchema,
    idempotent: true,
    surface: 'relay',
    handler: async (ctx, input) => service.triage(ctx.tx, ctx.actor, input),
  });

  const annotateCmd = defineCommand({
    name: 'security.incident.annotate',
    module: 'F16.S03.M02',
    capability: 'security.incident.annotate',
    input: annotateIncidentInputSchema,
    idempotent: true,
    surface: 'relay',
    handler: async (ctx, input) => service.annotate(ctx.tx, ctx.actor, input),
  });

  const containCmd = defineCommand({
    name: 'security.incident.contain',
    module: 'F16.S03.M02',
    capability: 'security.incident.contain',
    input: containIncidentInputSchema,
    idempotent: true,
    surface: 'relay',
    handler: async (ctx, input) => service.contain(ctx.tx, ctx.actor, input),
  });

  const resolveCmd = defineCommand({
    name: 'security.incident.resolve',
    module: 'F16.S03.M02',
    capability: 'security.incident.resolve',
    input: resolveIncidentInputSchema,
    idempotent: true,
    surface: 'relay',
    handler: async (ctx, input) => service.resolve(ctx.tx, ctx.actor, input),
  });

  const notifyCmd = defineCommand({
    name: 'security.incident.notify',
    module: 'F16.S03.M02',
    capability: 'security.incident.notify',
    input: notifyIncidentInputSchema,
    idempotent: true,
    surface: 'relay',
    handler: async (ctx, input) => service.notify(ctx.tx, ctx.actor, input),
  });

  const redactEntryCmd = defineCommand({
    name: 'security.incident.redact_entry',
    module: 'F16.S03.M02',
    capability: 'security.incident.redact',
    input: redactIncidentEntryInputSchema,
    idempotent: true,
    surface: 'relay',
    handler: async (ctx, input) => service.redactEntry(ctx.tx, ctx.actor, input),
  });

  const closeCmd = defineCommand({
    name: 'security.incident.close',
    module: 'F16.S03.M02',
    capability: 'security.incident.close',
    input: closeIncidentInputSchema,
    idempotent: true,
    surface: 'relay',
    handler: async (ctx, input) => {
      const res = service.close(ctx.tx, ctx.actor, input);
      if (!res.ok) return res;
      if (res.value.closedEvent) {
        ctx.emit(securityIncidentClosedEvent, {
          aggregate: { type: 'security.incident', id: res.value.closedEvent.incidentId },
          revision: res.value.data.revision,
          payload: res.value.closedEvent,
        });
      }
      return ok(res.value.data);
    },
  });

  const listQuery = defineQuery({
    name: 'security.incident.list',
    module: 'F16.S03.M02',
    capability: 'security.incident.read',
    input: listIncidentsInputSchema,
    surface: 'relay',
    handler: async (ctx, input) => service.list(ctx.tx, ctx.actor, input),
  });

  const getQuery = defineQuery({
    name: 'security.incident.get',
    module: 'F16.S03.M02',
    capability: 'security.incident.read',
    input: getIncidentInputSchema,
    surface: 'relay',
    handler: async (ctx, input) => service.get(ctx.tx, ctx.actor, input),
  });

  const makeHookSub = <D extends typeof hookRelayIdentityRotated | typeof hookKeyRevoked | typeof hookRateExceeded | typeof hookFedRejected | typeof hookPeerSuspended | typeof hookSessionRevoked | typeof hookRoleAssigned | typeof hookRoleRevoked>(
    name: string,
    evDef: D,
  ) =>
    defineSubscriber({
      name,
      module: 'F16.S03.M02',
      events: [evDef],
      handler: async (ctx, envelope) => {
        const res = await service.handleDetectionSignal(
          ctx.tx,
          ctx.tenantId,
          { type: evDef.type, ...(envelope.payload as Record<string, unknown>) } as Parameters<IncidentService['handleDetectionSignal']>[2],
        );
        if (!res.ok) return res;
        if (res.value.openedEvent) {
          ctx.emit(securityIncidentOpenedEvent, {
            aggregate: { type: 'security.incident', id: res.value.openedEvent.incidentId },
            revision: 1,
            payload: res.value.openedEvent,
          });
        }
        return ok(undefined);
      },
    });

  const subscribers = [
    makeHookSub('security.incident_relay_identity', hookRelayIdentityRotated),
    makeHookSub('security.incident_key_revoked', hookKeyRevoked),
    makeHookSub('security.incident_rate_exceeded', hookRateExceeded),
    makeHookSub('security.incident_fed_rejected', hookFedRejected),
    makeHookSub('security.incident_peer_suspended', hookPeerSuspended),
    makeHookSub('security.incident_session_revoked', hookSessionRevoked),
    makeHookSub('security.incident_role_assigned', hookRoleAssigned),
    makeHookSub('security.incident_role_revoked', hookRoleRevoked),
  ];

  return {
    service,
    commands: [openCmd, triageCmd, annotateCmd, containCmd, resolveCmd, notifyCmd, redactEntryCmd, closeCmd],
    queries: [listQuery, getQuery],
    events: [securityIncidentOpenedEvent, securityIncidentClosedEvent],
    subscribers,
  };
}
