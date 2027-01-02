// Domain schemas, constants, state machine, SQLite migration with append-only triggers, repos, and ports
// for F16.S03.M02 (PS-131) Incident Records.
import {
  defineMachine,
  defineRepo,
  strictObject,
  timestamp,
  z,
} from '@classrup/kernel';
import {
  canonicalizeBytes,
  ed25519Sign,
  ed25519VerifyStrict,
  decodeBase64url,
  encodeBase64url,
  scanLine,
  sha256Base64url,
} from '@classrup/security';

export const INCIDENT_RECORDS_MODULE_ID = 'F16.S03.M02' as const;
export const INCIDENT_SCHEMA_ID = 'classrup.security.incident/v1' as const;
export const INCIDENT_NOTICE_SCHEMA_ID = 'classrup.security.incident_notice/v1' as const;

export const INCIDENT_CATEGORIES = [
  'key_compromise',
  'relay_breach',
  'data_leak',
  'auth_anomaly',
  'federation_abuse',
  'privilege_change',
  'availability',
  'supply_chain',
  'detection_overflow',
  'other',
] as const;
export type IncidentCategory = (typeof INCIDENT_CATEGORIES)[number];

export const INCIDENT_SEVERITIES = ['SEV1', 'SEV2', 'SEV3', 'SEV4'] as const;
export type IncidentSeverity = (typeof INCIDENT_SEVERITIES)[number];

export const INCIDENT_STATUSES = ['detected', 'triaged', 'contained', 'resolved', 'closed'] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];

export const INCIDENT_CLOSE_REASONS = ['resolved', 'false_positive', 'duplicate'] as const;
export type IncidentCloseReason = (typeof INCIDENT_CLOSE_REASONS)[number];

export const INCIDENT_DATA_CLASSES = ['P0', 'P1', 'P2', 'P3', 'P4'] as const;
export type IncidentDataClass = (typeof INCIDENT_DATA_CLASSES)[number];

export const AFFECTED_USERS_ESTIMATES = ['none', 'under_10', 'under_100', 'under_1000', 'over_1000'] as const;
export type AffectedUsersEstimate = (typeof AFFECTED_USERS_ESTIMATES)[number];

export const NOTIFICATION_DECISIONS = ['notify_users', 'not_required', 'pending'] as const;
export type NotificationDecision = (typeof NOTIFICATION_DECISIONS)[number];

export const ANNOTATE_KINDS = ['note', 'containment', 'evidence', 'decision'] as const;
export type AnnotateKind = (typeof ANNOTATE_KINDS)[number];

export const TIMELINE_KINDS = [
  'note',
  'containment',
  'evidence',
  'decision',
  'detection',
  'triage',
  'resolution',
  'close',
  'sla_breach',
] as const;
export type TimelineKind = (typeof TIMELINE_KINDS)[number];

export const TITLE_MIN_CP = 5;
export const TITLE_MAX_CP = 140;
export const TIMELINE_TEXT_MAX_CP = 1000;
export const MAX_TIMELINE_ROWS = 500;
export const MAX_RELATED_REFS = 50;
export const MAX_SEVERITY_HISTORY = 20;
export const REASON_MIN_CP = 10;
export const REASON_MAX_CP = 500;
export const DEFAULT_BREACH_NOTIFICATION_HOURS = 72;
export const MIN_BREACH_NOTIFICATION_HOURS = 24;
export const MAX_BREACH_NOTIFICATION_HOURS = 720;
export const OPERATOR_COMMANDS_PER_HOUR_LIMIT = 200;
export const HOOK_LOW_SEV_HOURLY_CAP = 20;
export const INCIDENT_LIST_MAX_LIMIT = 50;

export const SLA_TARGETS_MS: Readonly<Record<IncidentSeverity, { readonly ackMs: number; readonly containMs?: number }>> =
  Object.freeze({
    SEV1: { ackMs: 15 * 60_000, containMs: 60 * 60_000 },
    SEV2: { ackMs: 60 * 60_000, containMs: 4 * 3_600_000 },
    SEV3: { ackMs: 24 * 3_600_000 },
    SEV4: { ackMs: 5 * 24 * 3_600_000 },
  });

export const NOTIFICATION_DECISION_DUE_MS = 24 * 3_600_000;

/** Incident lifecycle state machine (F16.S03.M02 workflow_state_machine). closed is terminal. */
export const incidentMachine = defineMachine<
  IncidentStatus,
  'triage' | 'contain' | 'resolve' | 'reopen' | 'close'
>({
  initial: 'detected',
  terminal: ['closed'],
  transitions: [
    { from: 'detected', on: 'triage', to: 'triaged' },
    { from: 'detected', on: 'close', to: 'closed' },
    { from: 'triaged', on: 'contain', to: 'contained' },
    { from: 'triaged', on: 'resolve', to: 'resolved' },
    { from: 'contained', on: 'resolve', to: 'resolved' },
    { from: 'resolved', on: 'reopen', to: 'triaged' },
    { from: 'resolved', on: 'close', to: 'closed' },
  ],
});

/** Canonical SQLite schema with append-only / single-redaction triggers (F16.S03.M02 domain_schema). */
export const INCIDENT_SQL_MIGRATION = {
  id: 'security_incident:0001_tables',
  sql: `
CREATE TABLE IF NOT EXISTS security_incident (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, category TEXT NOT NULL, severity TEXT NOT NULL, status TEXT NOT NULL,
  scope TEXT NOT NULL, detected_at TEXT NOT NULL, notification_due_at TEXT, closed_at TEXT, revision INTEGER NOT NULL, data TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS security_incident_open ON security_incident(tenant_id, category, scope) WHERE status != 'closed';
CREATE INDEX IF NOT EXISTS security_incident_status ON security_incident(tenant_id, status, severity);
CREATE TABLE IF NOT EXISTS security_incident_timeline (
  incident_id TEXT NOT NULL, seq INTEGER NOT NULL, at TEXT NOT NULL, actor_key_hash TEXT NOT NULL, kind TEXT NOT NULL,
  text TEXT, redacted_hash TEXT, PRIMARY KEY (incident_id, seq));
CREATE TRIGGER IF NOT EXISTS security_incident_timeline_update BEFORE UPDATE ON security_incident_timeline
  WHEN NOT (old.redacted_hash IS NULL AND new.text IS NULL AND new.redacted_hash IS NOT NULL
    AND new.incident_id = old.incident_id AND new.seq = old.seq AND new.at = old.at
    AND new.actor_key_hash = old.actor_key_hash AND new.kind = old.kind)
  BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER IF NOT EXISTS security_incident_timeline_delete BEFORE DELETE ON security_incident_timeline
  WHEN EXISTS (SELECT 1 FROM security_incident WHERE id = old.incident_id)
  BEGIN SELECT RAISE(ABORT, 'append-only'); END;
`,
} as const;

const TEXT_ENCODER = new TextEncoder();

/** Scans text using the F16.S01.M02 secret scanner library (V01). Returns true when any secret pattern is found. */
export function containsSecretPattern(text: string): boolean {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const res = scanLine({ path: 'incident-text', lineNumber: i + 1, lineText: lines[i]! });
    if (res.findings.length > 0) return true;
  }
  return false;
}

/** Hash-preserving redaction digest (`sha256-<base64url>`) computed over original timeline text. */
export function computeRedactionHash(text: string): string {
  return `sha256-${sha256Base64url(TEXT_ENCODER.encode(text))}`;
}

export const severityHistoryEntrySchema = strictObject({
  severity: z.enum(INCIDENT_SEVERITIES),
  reason: z.string().min(1).max(600),
  actorKeyHash: z.string().min(1).max(128),
  at: timestamp(),
});

export type SeverityHistoryEntry = z.output<typeof severityHistoryEntrySchema>;

export const breachNoticeSourceSchema = strictObject({
  profileRef: strictObject({
    publisherId: z.string().min(1).max(256),
    code: z.string().min(1).max(128),
  }),
  version: z.int().min(1),
});

export const breachNoticeBasisSchema = strictObject({
  sources: z.array(breachNoticeSourceSchema).max(3),
  breachNotificationHours: z.int().min(MIN_BREACH_NOTIFICATION_HOURS).max(MAX_BREACH_NOTIFICATION_HOURS),
  fallback: z.boolean(),
});

export type BreachNoticeBasis = z.output<typeof breachNoticeBasisSchema>;

export const incidentRecordSchema = strictObject({
  id: z.string().min(1).max(128),
  tenantId: z.string().min(1).max(128),
  title: z.string().min(1).max(280),
  category: z.enum(INCIDENT_CATEGORIES),
  severity: z.enum(INCIDENT_SEVERITIES),
  severityHistory: z.array(severityHistoryEntrySchema).max(MAX_SEVERITY_HISTORY),
  status: z.enum(INCIDENT_STATUSES),
  closeReason: z.enum(INCIDENT_CLOSE_REASONS).optional(),
  closeOverrideReason: z.string().min(1).max(600).optional(),
  scope: z.string().min(1).max(256),
  affectedDataClasses: z.array(z.enum(INCIDENT_DATA_CLASSES)).max(5),
  affectedUsersEstimate: z.enum(AFFECTED_USERS_ESTIMATES).optional(),
  commanderKeyHash: z.string().min(1).max(128).optional(),
  containmentSteps: z.array(z.string().min(1).max(1000)).max(50),
  timelineLength: z.int().min(0).max(MAX_TIMELINE_ROWS),
  detectedAt: timestamp(),
  triagedAt: timestamp().optional(),
  containedAt: timestamp().optional(),
  resolvedAt: timestamp().optional(),
  closedAt: timestamp().optional(),
  notificationDecision: z.enum(NOTIFICATION_DECISIONS).optional(),
  notificationDueAt: timestamp().nullable(),
  breachNoticeBasis: breachNoticeBasisSchema.optional(),
  noticeStatementCid: z.string().min(1).max(128).optional(),
  noticeDelivered: z.int().min(0),
  noticePending: z.int().min(0),
  postmortemRef: z.string().min(1).max(512).optional(),
  relatedRefs: z.array(z.string().min(1).max(256)).max(MAX_RELATED_REFS),
  source: z.enum(['manual', 'hook']),
  slaBreachesRecorded: z.array(z.string().min(1).max(64)).max(16),
  revision: z.int().min(1),
});

export type IncidentRecord = z.output<typeof incidentRecordSchema>;

export const incidentTimelineRowSchema = strictObject({
  incidentId: z.string().min(1).max(128),
  seq: z.int().min(1),
  seqKey: z.string().min(1).max(32),
  at: timestamp(),
  actorKeyHash: z.string().min(1).max(128),
  kind: z.enum(TIMELINE_KINDS),
  text: z.string().max(2000).nullable(),
  redactedHash: z.string().min(1).max(128).nullable(),
  redactedAt: timestamp().optional(),
  redactedBy: z.string().min(1).max(128).optional(),
  redactedReason: z.string().min(1).max(600).optional(),
});

export type IncidentTimelineRow = z.output<typeof incidentTimelineRowSchema>;

export const incidentRuntimeMetaSchema = strictObject({
  id: z.string().min(1).max(256),
  timestamps: z.array(z.int().min(0)).max(500).optional(),
  events: z.array(strictObject({ atMs: z.int().min(0), key: z.string().max(256).optional() })).max(1000).optional(),
});

export const incidentRepo = defineRepo({
  type: 'relay.incident',
  schema: incidentRecordSchema,
  indexes: {
    status: (r) => r.status,
    severity: (r) => r.severity,
    category: (r) => r.category,
    openKey: (r) => (r.status === 'closed' ? null : `${r.category}|${r.scope}`),
  },
});

export const incidentTimelineRepo = defineRepo({
  type: 'relay.incident_timeline',
  schema: incidentTimelineRowSchema,
  indexes: {
    incidentId: (r) => r.incidentId,
    seqKey: (r) => r.seqKey,
  },
});

export const incidentMetaRepo = defineRepo({
  type: 'relay.incident_meta',
  schema: incidentRuntimeMetaSchema,
  indexes: {},
});

/** Signed statement classrup.security.incident_notice/v1 (CTR-FED-001 envelope payload). */
export const incidentNoticeStatementSchema = strictObject({
  schema: z.literal(INCIDENT_NOTICE_SCHEMA_ID),
  relayId: z.string().min(1).max(128),
  incidentId: z.string().min(1).max(128),
  issuedAt: timestamp(),
  category: z.enum(INCIDENT_CATEGORIES),
  dataClasses: z.array(z.enum(INCIDENT_DATA_CLASSES)).max(5),
  userActions: z.array(z.string().min(1).max(500)).min(1).max(20),
  contact: z.string().min(1).max(256),
  evidenceRefs: z.array(z.string().min(1).max(256)).max(50),
  summary: z.string().min(1).max(2000).optional(),
  successorOf: z.string().min(1).max(128).optional(),
  sig: z.string().min(1).max(128),
});

export type IncidentNoticeStatement = z.output<typeof incidentNoticeStatementSchema>;

export function signIncidentNoticeStatement(
  body: Omit<IncidentNoticeStatement, 'sig'>,
  relayPrivateKey: Uint8Array,
): { readonly statement: IncidentNoticeStatement; readonly cid: string } {
  const sig = encodeBase64url(ed25519Sign(canonicalizeBytes(body), relayPrivateKey));
  const statement: IncidentNoticeStatement = { ...body, sig };
  const cid = `sha256-${sha256Base64url(canonicalizeBytes(statement))}`;
  return { statement, cid };
}

export function verifyIncidentNoticeStatement(
  statement: IncidentNoticeStatement,
  relayPublicKey: Uint8Array,
): boolean {
  try {
    const { sig, ...body } = statement;
    return ed25519VerifyStrict(decodeBase64url(sig, 64), canonicalizeBytes(body), relayPublicKey);
  } catch {
    return false;
  }
}

/** Injected F18.S01.M01 jurisdiction profile resolver for breachNotificationHours. */
export interface JurisdictionProfileResolverPort {
  resolve(): Promise<{
    readonly sources: readonly {
      readonly profileRef: { readonly publisherId: string; readonly code: string };
      readonly version: number;
    }[];
    readonly effective: { readonly breachNotificationHours?: number };
    readonly fallback: boolean;
  }>;
}

/** Injected F08.S01.M01 mailbox delivery port for incident notices. */
export interface IncidentNoticeDeliveryPort {
  deliver(params: {
    readonly statement: IncidentNoticeStatement;
    readonly cid: string;
    readonly audience: readonly string[];
  }): Promise<{ readonly delivered: number; readonly pending: number }>;
}

/** Optional relay signer for incident notices. */
export interface IncidentNoticeSigner {
  readonly relayId: string;
  readonly contact: string;
  readonly successorOf?: string;
  sign(bytes: Uint8Array): Uint8Array | Promise<Uint8Array>;
}

// Command & query input schemas
export const openIncidentInputSchema = strictObject({
  title: z.string(),
  category: z.enum(INCIDENT_CATEGORIES),
  severity: z.enum(INCIDENT_SEVERITIES),
  scope: z.string().min(1).max(256),
  affectedDataClasses: z.array(z.enum(INCIDENT_DATA_CLASSES)).max(5).optional(),
  affectedUsersEstimate: z.enum(AFFECTED_USERS_ESTIMATES).optional(),
  source: z.enum(['manual', 'hook']),
  relatedRefs: z.array(z.string().min(1).max(256)).max(100).optional(),
});
export type OpenIncidentInput = z.output<typeof openIncidentInputSchema>;

export const triageIncidentInputSchema = strictObject({
  incidentId: z.string().min(1).max(128),
  expectedRevision: z.int().min(1),
  severity: z.enum(INCIDENT_SEVERITIES),
  commanderKeyHash: z.string().min(1).max(128).optional(),
  reason: z.string().min(1).max(1000),
});
export type TriageIncidentInput = z.output<typeof triageIncidentInputSchema>;

export const annotateIncidentInputSchema = strictObject({
  incidentId: z.string().min(1).max(128),
  expectedRevision: z.int().min(1),
  kind: z.enum(ANNOTATE_KINDS),
  text: z.string().min(1),
});
export type AnnotateIncidentInput = z.output<typeof annotateIncidentInputSchema>;

export const containIncidentInputSchema = strictObject({
  incidentId: z.string().min(1).max(128),
  expectedRevision: z.int().min(1),
  steps: z.union([z.string().min(1), z.array(z.string().min(1)).min(1).max(25)]),
});
export type ContainIncidentInput = z.output<typeof containIncidentInputSchema>;

export const resolveIncidentInputSchema = strictObject({
  incidentId: z.string().min(1).max(128),
  expectedRevision: z.int().min(1),
  summary: z.string().min(1),
});
export type ResolveIncidentInput = z.output<typeof resolveIncidentInputSchema>;

export const notifyIncidentInputSchema = strictObject({
  incidentId: z.string().min(1).max(128),
  expectedRevision: z.int().min(1),
  decision: z.enum(['notify_users', 'not_required']),
  reason: z.string().min(1).max(1000),
  noticeText: z.string().max(2000).optional(),
  userActions: z.array(z.string().min(1).max(500)).max(20).optional(),
  evidenceRefs: z.array(z.string().min(1).max(256)).max(50).optional(),
  audience: z.array(z.string().min(1).max(256)).max(10_000).optional(),
});
export type NotifyIncidentInput = z.output<typeof notifyIncidentInputSchema>;

export const redactIncidentEntryInputSchema = strictObject({
  incidentId: z.string().min(1).max(128),
  entrySeq: z.int().min(1),
  expectedRevision: z.int().min(1),
  reason: z.string(),
});
export type RedactIncidentEntryInput = z.output<typeof redactIncidentEntryInputSchema>;

export const closeIncidentInputSchema = strictObject({
  incidentId: z.string().min(1).max(128),
  expectedRevision: z.int().min(1),
  closeReason: z.enum(INCIDENT_CLOSE_REASONS),
  postmortemRef: z.string().min(1).max(512).optional(),
  closeOverrideReason: z.string().optional(),
});
export type CloseIncidentInput = z.output<typeof closeIncidentInputSchema>;

export const listIncidentsInputSchema = strictObject({
  status: z.enum(INCIDENT_STATUSES).optional(),
  severity: z.enum(INCIDENT_SEVERITIES).optional(),
  category: z.enum(INCIDENT_CATEGORIES).optional(),
  cursor: z.string().min(1).max(256).optional(),
  limit: z.int().min(1).max(INCIDENT_LIST_MAX_LIMIT).optional(),
});
export type ListIncidentsInput = z.output<typeof listIncidentsInputSchema>;

export const getIncidentInputSchema = strictObject({
  incidentId: z.string().min(1).max(128),
});
export type GetIncidentInput = z.output<typeof getIncidentInputSchema>;

export interface IncidentOpenedEventPayload {
  readonly incidentId: string;
  readonly category: IncidentCategory;
  readonly severity: IncidentSeverity;
  readonly scope: string;
  readonly source: 'manual' | 'hook';
  readonly notificationDueAt: string | null;
}

export interface IncidentClosedEventPayload {
  readonly incidentId: string;
  readonly category: IncidentCategory;
  readonly severity: IncidentSeverity;
  readonly closeReason: IncidentCloseReason;
  readonly durations: {
    readonly acknowledgeMs: number | null;
    readonly containMs: number | null;
    readonly resolveMs: number | null;
  };
}
