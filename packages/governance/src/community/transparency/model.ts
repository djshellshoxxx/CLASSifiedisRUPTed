// Transparency reports (F18.S02.M02 / PS-148): schemas, closed dimension vocabularies, period parsing,
// repos, errors, events and state machine.
import {
  boundedString,
  canonicalJson,
  canonicalUtf8Length,
  decodableDid,
  defineErrors,
  defineEvent,
  defineMachine,
  defineRepo,
  sha256Hex,
  timestamp,
  uuidv7String,
  z,
  type AppError,
} from '@classrup/kernel';

export const TRANSPARENCY_MODULE = 'F18.S02.M02';

export const TRANSPARENCY_COUNTS_TYPE = 'classrup.governance.transparency_counts/v1';
export const TRANSPARENCY_DRAFT_TYPE = 'classrup.governance.transparency_draft/v1';
export const TRANSPARENCY_REPORT_TYPE = 'classrup.governance.transparency_report/v1';
export const TRANSPARENCY_RELAY_RECEIPT_SCHEMA = 'classrup.platform.relay_receipt/v1';

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
export const FREEZE_DELAY_MS = 24 * HOUR_MS;
export const DRAFT_TTL_MS = 14 * DAY_MS;
export const OVERDUE_ALERT_MS = 30 * DAY_MS;
export const OVERDUE_REPEAT_MS = 7 * DAY_MS;
export const COUNTER_PURGE_AFTER_PUBLISH_MS = 90 * DAY_MS;
export const COUNTER_MAX_RETENTION_MS = 365 * DAY_MS;
export const K_ANONYMITY_THRESHOLD = 10;
export const MAX_REPORT_BYTES = 64 * 1024;
export const MAX_SNAPSHOT_BYTES = 256 * 1024;
export const MAX_LEGAL_REQUESTS_PER_DAY = 100;
export const MAX_RELAY_UPLOADS_PER_DAY = 5;
export const MAX_SNAPSHOTS_PER_DAY = 20;
export const MAX_COUNTER_COUNT = 100_000_000;
export const MAX_LEGAL_INCREMENT = 1_000;
export const MAX_LAST_EVENT_IDS = 100;

export const TRANSPARENCY_UI_STRINGS = Object.freeze({
  dualKeyNotice: 'two different keys, not proof of two people',
  defaultScopeKey: 'governance.transparency.scope.relay_hosted',
  relayTimeClaimNotice: 'period boundaries reflect this relay clock claims',
});

export const transparencyErrors = defineErrors({
  GOVERNANCE_TRANSPARENCY_PERIOD_INVALID: { status: 422, retryable: false },
  GOVERNANCE_TRANSPARENCY_SUPPRESSION: { status: 422, retryable: false },
  GOVERNANCE_TRANSPARENCY_SELF_REVIEW: { status: 403, retryable: false },
});
export type TransparencyErrorCode = keyof typeof transparencyErrors.codes;
export const transparencyError = (
  code: TransparencyErrorCode,
  params?: Readonly<Record<string, unknown>>,
): AppError => transparencyErrors.make(code, params ? { params } : undefined);

// Closed dimension vocabularies bound to F12 producer enums (V04, T22).
export const REPORT_REASON_DIMENSIONS = [
  'spam',
  'scam_fraud',
  'prohibited_item',
  'harassment',
  'hate',
  'sexual_content',
  'violence',
  'counterfeit',
  'privacy_leak',
  'impersonation',
  'minor_safety',
  'other',
] as const;

export const ACTION_KIND_DIMENSIONS = [
  'warn',
  'remove_from_index',
  'restrict_feature',
  'suspend_relay_access',
] as const;

export const APPEAL_FILED_DIMENSIONS = ['filed'] as const;

export const APPEAL_DECIDED_DIMENSIONS = ['upheld', 'overturned', 'reduced'] as const;

export const SPAM_DETECTED_DIMENSIONS = ['throttled', 'flagged'] as const;

export const POLICY_DECISION_DIMENSIONS = ['approved', 'rejected', 'conflicted'] as const;

export const LEGAL_REQUEST_TYPES = ['court_order', 'law_enforcement', 'data_subject', 'other'] as const;
export const LEGAL_REQUEST_OUTCOMES = ['complied', 'partial', 'rejected'] as const;

export const LEGAL_REQUEST_DIMENSIONS = [
  'court_order:complied',
  'court_order:partial',
  'court_order:rejected',
  'law_enforcement:complied',
  'law_enforcement:partial',
  'law_enforcement:rejected',
  'data_subject:complied',
  'data_subject:partial',
  'data_subject:rejected',
  'other:complied',
  'other:partial',
  'other:rejected',
] as const;

export const TRANSPARENCY_METRICS = [
  'reports_received',
  'actions_applied',
  'appeals_filed',
  'appeals_decided',
  'spam_detected',
  'policy_decisions',
  'legal_requests',
] as const;
export type TransparencyMetric = (typeof TRANSPARENCY_METRICS)[number];

export const DIMENSION_VOCABULARY: Readonly<Record<TransparencyMetric, readonly string[]>> = Object.freeze({
  reports_received: REPORT_REASON_DIMENSIONS,
  actions_applied: ACTION_KIND_DIMENSIONS,
  appeals_filed: APPEAL_FILED_DIMENSIONS,
  appeals_decided: APPEAL_DECIDED_DIMENSIONS,
  spam_detected: SPAM_DETECTED_DIMENSIONS,
  policy_decisions: POLICY_DECISION_DIMENSIONS,
  legal_requests: LEGAL_REQUEST_DIMENSIONS,
});

export function isValidMetricDimension(metric: TransparencyMetric, dimension: string): boolean {
  return DIMENSION_VOCABULARY[metric].includes(dimension);
}

export const transparencyMetricSchema = z.enum(TRANSPARENCY_METRICS);
export const legalRequestTypeSchema = z.enum(LEGAL_REQUEST_TYPES);
export const legalRequestOutcomeSchema = z.enum(LEGAL_REQUEST_OUTCOMES);
export const granularitySchema = z.enum(['month', 'quarter']);
export type PeriodGranularity = z.output<typeof granularitySchema>;

export const reportStatusSchema = z.enum([
  'computed',
  'awaiting_review',
  'published',
  'superseded',
  'discarded',
  'conflicted',
]);
export type ReportStatus = z.output<typeof reportStatusSchema>;

export const uuid = uuidv7String;
export const operatorDidSchema = decodableDid();
export const relayIdSchema = z.string().min(1).max(200);
export const periodKeySchema = z.string().regex(/^\d{4}-(Q[1-4]|(0[1-9]|1[0-2]))$/);

export interface ParsedPeriod {
  readonly periodKey: string;
  readonly granularity: PeriodGranularity;
  readonly startMs: number;
  readonly endMs: number;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly periodHours: number;
  readonly frozenAtMs: number;
  readonly frozenAt: string;
}

/** Parses YYYY-Qn or YYYY-MM into UTC period bounds; returns undefined if malformed. */
export function parsePeriodKey(periodKey: string): ParsedPeriod | undefined {
  const qMatch = /^(\d{4})-Q([1-4])$/.exec(periodKey);
  if (qMatch) {
    const year = Number(qMatch[1]);
    const quarter = Number(qMatch[2]);
    const startMonth = (quarter - 1) * 3;
    const startMs = Date.UTC(year, startMonth, 1, 0, 0, 0, 0);
    const endMs = Date.UTC(year, startMonth + 3, 1, 0, 0, 0, 0);
    const frozenAtMs = endMs + FREEZE_DELAY_MS;
    return {
      periodKey,
      granularity: 'quarter',
      startMs,
      endMs,
      periodStart: new Date(startMs).toISOString(),
      periodEnd: new Date(endMs).toISOString(),
      periodHours: Math.round((endMs - startMs) / HOUR_MS),
      frozenAtMs,
      frozenAt: new Date(frozenAtMs).toISOString(),
    };
  }
  const mMatch = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(periodKey);
  if (mMatch) {
    const year = Number(mMatch[1]);
    const month = Number(mMatch[2]) - 1;
    const startMs = Date.UTC(year, month, 1, 0, 0, 0, 0);
    const endMs = Date.UTC(year, month + 1, 1, 0, 0, 0, 0);
    const frozenAtMs = endMs + FREEZE_DELAY_MS;
    return {
      periodKey,
      granularity: 'month',
      startMs,
      endMs,
      periodStart: new Date(startMs).toISOString(),
      periodEnd: new Date(endMs).toISOString(),
      periodHours: Math.round((endMs - startMs) / HOUR_MS),
      frozenAtMs,
      frozenAt: new Date(frozenAtMs).toISOString(),
    };
  }
  return undefined;
}

export function periodsOverlap(a: ParsedPeriod, b: ParsedPeriod): boolean {
  return a.startMs < b.endMs && b.startMs < a.endMs;
}

/** Derives periodKey for a UTC timestamp given relay granularity. */
export function periodKeyForTimestamp(isoOrMs: string | number, granularity: PeriodGranularity): string {
  const d = new Date(typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs));
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth();
  if (granularity === 'quarter') {
    const q = Math.floor(month / 3) + 1;
    return `${year}-Q${q}`;
  }
  return `${year}-${String(month + 1).padStart(2, '0')}`;
}

export const suppressedCellSchema = z.union([
  z.int().min(0).max(MAX_COUNTER_COUNT),
  z.literal('under_10'),
  z.literal('suppressed'),
]);
export type SuppressedCell = z.output<typeof suppressedCellSchema>;

export const metricTableSchema = z.strictObject({
  cells: z.record(z.string().min(1).max(40), suppressedCellSchema),
  total: z.int().min(0).max(MAX_COUNTER_COUNT * 100).optional(),
});
export type MetricTable = z.output<typeof metricTableSchema>;

export const transparencyTablesSchema = z.strictObject({
  reports_received: metricTableSchema.optional(),
  actions_applied: metricTableSchema.optional(),
  appeals_filed: metricTableSchema.optional(),
  appeals_decided: metricTableSchema.optional(),
  spam_detected: metricTableSchema.optional(),
  policy_decisions: metricTableSchema.optional(),
  legal_requests: metricTableSchema.optional(),
});
export type TransparencyTables = z.output<typeof transparencyTablesSchema>;

export const counterEntrySchema = z.strictObject({
  metric: transparencyMetricSchema,
  dimension: z.string().min(1).max(40),
  count: z.int().min(0).max(MAX_COUNTER_COUNT),
});
export type CounterEntry = z.output<typeof counterEntrySchema>;

export const coverageGapSchema = z.strictObject({
  from: timestamp(),
  to: timestamp(),
});

export const coverageSchema = z.strictObject({
  processedHours: z.int().min(0),
  periodHours: z.int().min(1),
  coveragePercent: z.int().min(0).max(100),
  gaps: z.array(coverageGapSchema).max(2500),
});
export type SnapshotCoverage = z.output<typeof coverageSchema>;

export const transparencyCountsPayloadSchema = z.strictObject({
  relayId: relayIdSchema,
  periodKey: periodKeySchema,
  periodStart: timestamp(),
  periodEnd: timestamp(),
  frozenAt: timestamp(),
  frozen: z.boolean(),
  counters: z.array(counterEntrySchema).max(500),
  coverage: coverageSchema,
});
export type TransparencyCountsPayload = z.output<typeof transparencyCountsPayloadSchema>;

export const reportBodySchema = z.strictObject({
  relayId: relayIdSchema,
  periodKey: periodKeySchema,
  granularity: granularitySchema,
  periodStart: timestamp(),
  periodEnd: timestamp(),
  version: z.int().min(1),
  scope: z.string().min(1).max(160),
  snapshotCid: z.string().min(1).max(200),
  coveragePercent: z.int().min(0).max(100),
  tables: transparencyTablesSchema,
  suppressedCellCount: z.int().min(0).max(500),
  totalsVisible: z.boolean(),
  supersedes: uuid().optional(),
  correctionNote: boundedString({ min: 10, max: 500 }).optional(),
});
export type TransparencyReportBody = z.output<typeof reportBodySchema>;

export const looseEnvelopeSchema = z.looseObject({
  cid: z.string().min(1).max(200),
  type: z.string().min(1).max(200),
});

export const transparencyDraftPayloadSchema = z.strictObject({
  reportId: uuid(),
  relayId: relayIdSchema,
  periodKey: periodKeySchema,
  version: z.int().min(1),
  compilerId: operatorDidSchema,
  reviewerId: operatorDidSchema,
  reportBody: reportBodySchema,
  contentCid: z.string().min(1).max(200),
  snapshotCid: z.string().min(1).max(200),
});
export type TransparencyDraftPayload = z.output<typeof transparencyDraftPayloadSchema>;

export const transparencyReportPayloadSchema = z.strictObject({
  reportId: uuid(),
  relayId: relayIdSchema,
  periodKey: periodKeySchema,
  version: z.int().min(1),
  draftEnvelope: looseEnvelopeSchema,
  contentCid: z.string().min(1).max(200),
  compilerId: operatorDidSchema,
  reviewerId: operatorDidSchema,
  publishedAt: timestamp(),
});
export type TransparencyReportPayload = z.output<typeof transparencyReportPayloadSchema>;

export const transparencyRelayReceiptSchema = z.strictObject({
  schema: z.literal(TRANSPARENCY_RELAY_RECEIPT_SCHEMA),
  relayId: relayIdSchema,
  receivedAt: timestamp(),
  cid: z.string().min(1).max(200),
  keyId: z.string().min(1).max(200),
  sig: z.string().min(1).max(500),
});
export type TransparencyRelayReceipt = z.output<typeof transparencyRelayReceiptSchema>;

export const transparencyReportRecordSchema = z.strictObject({
  tenantId: z.string().max(512),
  relayId: relayIdSchema,
  compilerId: operatorDidSchema,
  reviewerId: operatorDidSchema.optional(),
  periodKey: periodKeySchema,
  granularity: granularitySchema,
  periodStart: timestamp(),
  periodEnd: timestamp(),
  version: z.int().min(1),
  scope: z.string().min(1).max(160),
  snapshotCid: z.string().min(1).max(200),
  coveragePercent: z.int().min(0).max(100),
  tables: transparencyTablesSchema,
  suppressedCellCount: z.int().min(0).max(500),
  totalsVisible: z.boolean(),
  contentCid: z.string().min(1).max(200),
  draftCid: z.string().min(1).max(200).optional(),
  draftEnvelope: looseEnvelopeSchema.optional(),
  supersedes: uuid().optional(),
  correctionNote: boundedString({ min: 10, max: 500 }).optional(),
  status: reportStatusSchema,
  publishedAt: timestamp().optional(),
  statementCid: z.string().min(1).max(200).optional(),
  reportEnvelope: looseEnvelopeSchema.optional(),
  relayReceipt: transparencyRelayReceiptSchema.optional(),
  conflictCids: z.array(z.string().min(1).max(200)).max(100).optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type TransparencyReportData = z.output<typeof transparencyReportRecordSchema>;
export type TransparencyReport = TransparencyReportData & { readonly id: string; readonly revision: number };

export const transparencyReportRepo = defineRepo({
  type: 'governance.transparency_report',
  schema: transparencyReportRecordSchema,
  indexes: {
    relayPeriod: (d) => `${d.relayId}|${d.periodKey}`,
    relay: (d) => d.relayId,
    status: (d) => d.status,
    cid: (d) => d.statementCid ?? '',
  },
});

export const transparencyCounterRecordSchema = z.strictObject({
  tenantId: z.string().max(512),
  relayId: relayIdSchema,
  periodKey: periodKeySchema,
  metric: transparencyMetricSchema,
  dimension: z.string().min(1).max(40),
  count: z.int().min(0).max(MAX_COUNTER_COUNT),
  lastEventIds: z.array(z.string().min(1).max(200)).max(MAX_LAST_EVENT_IDS),
  frozenAt: timestamp().optional(),
  updatedAt: timestamp(),
});
export type TransparencyCounterData = z.output<typeof transparencyCounterRecordSchema>;

export const transparencyCounterRepo = defineRepo({
  type: 'governance.transparency_counter',
  schema: transparencyCounterRecordSchema,
  indexes: {
    relayPeriod: (d) => `${d.relayId}|${d.periodKey}`,
    key: (d) => `${d.relayId}|${d.periodKey}|${d.metric}|${d.dimension}`,
  },
});

export const transparencyCheckpointRepo = defineRepo({
  type: 'governance.transparency_checkpoint',
  schema: z.strictObject({
    tenantId: z.string().max(512),
    relayId: relayIdSchema,
    hourBucket: timestamp(),
  }),
  indexes: {
    relay: (d) => d.relayId,
    relayHour: (d) => `${d.relayId}|${d.hourBucket}`,
  },
});

export const transparencySnapshotRecordSchema = z.strictObject({
  snapshotCid: z.string().min(1).max(200),
  relayId: relayIdSchema,
  periodKey: periodKeySchema,
  payload: transparencyCountsPayloadSchema,
  envelope: looseEnvelopeSchema,
  importedAt: timestamp(),
});
export type TransparencySnapshotData = z.output<typeof transparencySnapshotRecordSchema>;

export const transparencySnapshotRepo = defineRepo({
  type: 'governance.transparency_snapshot',
  schema: transparencySnapshotRecordSchema,
  indexes: {
    relayPeriod: (d) => `${d.relayId}|${d.periodKey}`,
    cid: (d) => d.snapshotCid,
  },
});

export const transparencyRelayLogRepo = defineRepo({
  type: 'governance.transparency_relay_log',
  schema: z.strictObject({
    timestamps: z.array(timestamp()).max(100000),
  }),
  indexes: {},
});

// Events
export const transparencyPublished = defineEvent(
  'governance.transparency.published',
  1,
  'P0',
  z.strictObject({
    reportId: z.string().max(512),
    relayId: z.string().max(200),
    periodKey: periodKeySchema,
    version: z.int().min(1),
    contentCid: z.string().max(200),
    statementCid: z.string().max(200),
    compilerId: z.string().max(200),
    reviewerId: z.string().max(200),
    supersedes: z.string().max(512).optional(),
  }),
);

// State machine (PS-148-03)
export const reportMachine = defineMachine({
  initial: 'computed',
  terminal: ['superseded', 'discarded', 'conflicted'],
  transitions: [
    { from: 'computed', to: 'awaiting_review', on: 'request_review' },
    { from: 'computed', to: 'discarded', on: 'discard' },
    { from: 'awaiting_review', to: 'published', on: 'publish' },
    { from: 'awaiting_review', to: 'discarded', on: 'discard' },
    { from: 'published', to: 'superseded', on: 'supersede' },
    { from: 'published', to: 'conflicted', on: 'conflict' },
  ],
});

/** Deterministic digest of a report body or snapshot payload (`sha256-<hex>`). */
export async function computeReportContentCid(body: unknown): Promise<string> {
  return `sha256-${await sha256Hex(canonicalJson(body))}`;
}

export function utf8PayloadLength(value: unknown): number {
  return canonicalUtf8Length(value);
}

export const TRANSPARENCY_STATEMENT_REGISTRY = Object.freeze([
  { type: TRANSPARENCY_COUNTS_TYPE, audience: 'participants' as const, signerRole: 'relay' as const, maxAgeMs: 30 * DAY_MS },
  { type: TRANSPARENCY_DRAFT_TYPE, audience: 'participants' as const, signerRole: 'compiler_operator' as const, maxAgeMs: 30 * DAY_MS },
  { type: TRANSPARENCY_REPORT_TYPE, audience: 'public' as const, signerRole: 'reviewer_operator' as const, maxAgeMs: null },
]);
