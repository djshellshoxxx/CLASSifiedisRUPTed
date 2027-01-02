// Port interfaces and relay-side operational counter/checkpoint/retention helpers for F18.S02.M02 (PS-148).
import {
  appError,
  err,
  ok,
  type AppError,
  type ReadScope,
  type Result,
  type SignedEnvelope,
  type WriteScope,
} from '@classrup/kernel';
import { collectAll } from '../../policy/goods/index.ts';
import {
  COUNTER_MAX_RETENTION_MS,
  COUNTER_PURGE_AFTER_PUBLISH_MS,
  HOUR_MS,
  MAX_COUNTER_COUNT,
  MAX_LAST_EVENT_IDS,
  OVERDUE_ALERT_MS,
  OVERDUE_REPEAT_MS,
  TRANSPARENCY_MODULE,
  isValidMetricDimension,
  parsePeriodKey,
  periodKeyForTimestamp,
  transparencyCheckpointRepo,
  transparencyCounterRepo,
  transparencyReportRepo,
  type PeriodGranularity,
  type TransparencyMetric,
  type TransparencyRelayReceipt,
} from './model.ts';

export interface VerifiedTransparencyStatement {
  readonly type: string;
  readonly author: string;
  readonly cid: string;
  readonly payload: unknown;
  readonly signerKey?: string;
}

export type TransparencyTrustStatus = 'trusted' | 'paused' | 'untrusted';

export interface TransparencyOptions {
  /** Local vault principal did:key (operator or reader). */
  readonly localPrincipalId: () => string | undefined;
  /** Canonical relay identifier when running on a relay. */
  readonly relayId?: () => string;
  /** Relay's current signing key DID (and optional previous key during 7-day rotation overlap). */
  readonly relaySigningKeys?: (relayId: string) => readonly string[] | Promise<readonly string[]>;
  /** Verified operator keys of `relayId` from F15.S04.M03 tenant_config. */
  readonly relayOperatorKeys: (relayId: string) => readonly string[] | Promise<readonly string[]>;
  /** Default granularity for a relay before its first published report (defaults to 'quarter'). */
  readonly defaultGranularity?: () => PeriodGranularity;
  /** Hosting scope statement key for this relay. */
  readonly scopeKey?: (relayId: string) => string;
  /** Signs a statement with the local vault or relay key (Ed25519 over JCS). */
  readonly signStatement: (type: string, payload: unknown, version: number, previousCid: string | null) => Promise<SignedEnvelope>;
  /** Verifies signature and envelope integrity; throws when invalid. */
  readonly verifyStatement: (envelope: unknown) => Promise<VerifiedTransparencyStatement>;
  /** Optional relay receipt signer on relay_upload. */
  readonly signRelayReceipt?: (cid: string, receivedAt: string) => Promise<TransparencyRelayReceipt>;
  /** Optional sealing for counter snapshots to the requesting operator key. */
  readonly sealToOperator?: (envelope: SignedEnvelope, recipientDid: string) => unknown | Promise<unknown>;
  /** Optional unsealing of a sealed snapshot in import_snapshot. */
  readonly unsealSnapshot?: (sealed: unknown, recipientDid: string) => unknown | Promise<unknown>;
  /** Port to F18.S02.M01 trusted-publisher check for scope `transparency`. */
  readonly trustStatus?: (publisherId: string, scope: 'transparency') => TransparencyTrustStatus | Promise<TransparencyTrustStatus>;
  /** Optional hook to hold untrusted reports in F18.S02.M01 PendingStatement inbox. */
  readonly holdPending?: (input: {
    readonly envelope: { readonly cid: string; readonly type: string; readonly [k: string]: unknown };
    readonly publisherDid: string;
    readonly reason: 'untrusted_publisher' | 'paused_publisher';
  }) => string | Promise<string>;
}

/** Relay-side event types counted into TransparencyCounter (bound to F12 producer enums, V04). */
export type RelayCountableEvent =
  | { readonly type: 'moderation.report.received'; readonly eventId: string; readonly relayReceivedAt: string; readonly reasonCode: string }
  | { readonly type: 'moderation.report.filed'; readonly eventId: string; readonly reasonCode: string }
  | { readonly type: 'moderation.action.applied'; readonly eventId: string; readonly occurredAt: string; readonly origin: 'relay' | 'vault'; readonly kind: string }
  | { readonly type: 'moderation.appeal.filed'; readonly eventId: string; readonly occurredAt: string }
  | { readonly type: 'moderation.appeal.decided'; readonly eventId: string; readonly occurredAt: string; readonly origin: 'relay' | 'vault'; readonly outcome: string }
  | { readonly type: 'moderation.spam.detected'; readonly eventId: string; readonly occurredAt: string; readonly mode: 'relay_intake' | 'vault_filter'; readonly throttled: boolean }
  | {
      readonly type: 'governance.policy_proposal.decided';
      readonly eventId: string;
      readonly occurredAt: string;
      readonly scope: 'vault' | 'relay';
      readonly publisherId: string;
      readonly proposalId: string;
      readonly statementCid: string;
      readonly outcome: string;
    };

/**
 * Relay-side idempotent counter consumer (V04, T07, T22).
 * Ignores vault-local events (`moderation.report.filed`, origin `vault`, mode `vault_filter`, non-operator decisions),
 * deduplicates by `eventId` (and `(proposalId, statementCid)` for policy decisions), and refuses writes to frozen periods.
 */
export function ingestRelayCounterEvent(
  tx: WriteScope,
  params: {
    readonly tenantId: string;
    readonly relayId: string;
    readonly granularity: PeriodGranularity;
    readonly operatorKeys: readonly string[];
    readonly nowMs: number;
  },
  event: RelayCountableEvent,
): Result<{ readonly counted: boolean; readonly metric?: TransparencyMetric; readonly dimension?: string }, AppError> {
  let metric: TransparencyMetric;
  let dimension: string;
  let occurredAt: string;
  let dedupeId = event.eventId;

  switch (event.type) {
    case 'moderation.report.filed':
      return ok({ counted: false });
    case 'moderation.report.received':
      metric = 'reports_received';
      dimension = event.reasonCode;
      occurredAt = event.relayReceivedAt;
      break;
    case 'moderation.action.applied':
      if (event.origin !== 'relay') return ok({ counted: false });
      metric = 'actions_applied';
      dimension = event.kind;
      occurredAt = event.occurredAt;
      break;
    case 'moderation.appeal.filed':
      metric = 'appeals_filed';
      dimension = 'filed';
      occurredAt = event.occurredAt;
      break;
    case 'moderation.appeal.decided':
      if (event.origin !== 'relay') return ok({ counted: false });
      metric = 'appeals_decided';
      dimension = event.outcome;
      occurredAt = event.occurredAt;
      break;
    case 'moderation.spam.detected':
      if (event.mode !== 'relay_intake') return ok({ counted: false });
      metric = 'spam_detected';
      dimension = event.throttled ? 'throttled' : 'flagged';
      occurredAt = event.occurredAt;
      break;
    case 'governance.policy_proposal.decided':
      if (event.scope !== 'relay' || !params.operatorKeys.includes(event.publisherId)) {
        return ok({ counted: false });
      }
      metric = 'policy_decisions';
      dimension = event.outcome;
      occurredAt = event.occurredAt;
      dedupeId = `${event.proposalId}:${event.statementCid}`;
      break;
  }

  if (!isValidMetricDimension(metric, dimension)) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'dimension', code: 'INVALID_DIMENSION' }] }));
  }

  const periodKey = periodKeyForTimestamp(occurredAt, params.granularity);
  const parsed = parsePeriodKey(periodKey);
  if (!parsed) return err(appError('VALIDATION_FAILED'));

  // Do not mutate counters of frozen periods without explicit correction recount.
  if (params.nowMs >= parsed.frozenAtMs) {
    return ok({ counted: false });
  }

  const repo = tx.repo(transparencyCounterRepo);
  const key = `${params.relayId}|${periodKey}|${metric}|${dimension}`;
  const existing = collectAll(repo, { key })[0];
  if (existing && existing.data.lastEventIds.includes(dedupeId)) {
    return ok({ counted: false, metric, dimension });
  }

  const nextCount = Math.min(MAX_COUNTER_COUNT, (existing?.data.count ?? 0) + 1);
  const nextIds = [...(existing?.data.lastEventIds ?? []), dedupeId].slice(-MAX_LAST_EVENT_IDS);
  const id = existing?.id ?? key;
  const saved = repo.put(
    id,
    {
      tenantId: params.tenantId,
      relayId: params.relayId,
      periodKey,
      metric,
      dimension,
      count: nextCount,
      lastEventIds: nextIds,
      updatedAt: new Date(params.nowMs).toISOString(),
    },
    { expectedRevision: existing?.revision ?? 0 },
  );
  if (!saved.ok) return saved;
  return ok({ counted: true, metric, dimension });
}

/** Records a relay hourly processing heartbeat checkpoint used to measure coveragePercent. */
export function recordProcessingCheckpoint(
  tx: WriteScope,
  params: { readonly tenantId: string; readonly relayId: string; readonly timestampMs: number },
): Result<void, AppError> {
  const hourStartMs = Math.floor(params.timestampMs / HOUR_MS) * HOUR_MS;
  const hourBucket = new Date(hourStartMs).toISOString();
  const id = `${params.relayId}|${hourBucket}`;
  const repo = tx.repo(transparencyCheckpointRepo);
  if (repo.get(id)) return ok(undefined);
  const saved = repo.put(id, { tenantId: params.tenantId, relayId: params.relayId, hourBucket }, { expectedRevision: 0 });
  return saved.ok ? ok(undefined) : saved;
}

/** Evaluates overdue publication alert (30 days past periodEnd, repeated weekly). */
export function checkOverdueTransparencyAlert(
  tx: ReadScope,
  params: { readonly relayId: string; readonly periodKey: string; readonly nowMs: number },
): { readonly overdue: boolean; readonly daysOverdue: number; readonly reminderCount: number } {
  const parsed = parsePeriodKey(params.periodKey);
  if (!parsed) return { overdue: false, daysOverdue: 0, reminderCount: 0 };
  const hasPublished = collectAll(tx.repo(transparencyReportRepo), {
    relayPeriod: `${params.relayId}|${params.periodKey}`,
  }).some((r) => r.data.status === 'published' || r.data.status === 'superseded');
  if (hasPublished) return { overdue: false, daysOverdue: 0, reminderCount: 0 };

  const elapsed = params.nowMs - parsed.endMs;
  if (elapsed < OVERDUE_ALERT_MS) return { overdue: false, daysOverdue: 0, reminderCount: 0 };
  const daysOverdue = Math.floor(elapsed / 86_400_000);
  const reminderCount = 1 + Math.floor((elapsed - OVERDUE_ALERT_MS) / OVERDUE_REPEAT_MS);
  return { overdue: true, daysOverdue, reminderCount };
}

/**
 * Relay-scope RetentionPurgePort for TransparencyCounter (RET-AUDIT):
 * purges counters 90 days after the period's report is published, and never later than 1 year after periodEnd.
 */
export function transparencyRetentionPurgePort() {
  return {
    module: TRANSPARENCY_MODULE,
    purge(tx: WriteScope, nowMs: number): { readonly purgedCount: number } {
      const cRepo = tx.repo(transparencyCounterRepo);
      const rRepo = tx.repo(transparencyReportRepo);
      const publishedAtByPeriod = new Map<string, number>();

      for (const r of collectAll(rRepo)) {
        if ((r.data.status === 'published' || r.data.status === 'superseded') && r.data.publishedAt) {
          const key = `${r.data.relayId}|${r.data.periodKey}`;
          const ms = Date.parse(r.data.publishedAt);
          const cur = publishedAtByPeriod.get(key);
          if (cur === undefined || ms < cur) publishedAtByPeriod.set(key, ms);
        }
      }

      let purgedCount = 0;
      for (const c of collectAll(cRepo)) {
        const key = `${c.data.relayId}|${c.data.periodKey}`;
        const pubMs = publishedAtByPeriod.get(key);
        const parsed = parsePeriodKey(c.data.periodKey);
        const pastPublishRetention = pubMs !== undefined && nowMs >= pubMs + COUNTER_PURGE_AFTER_PUBLISH_MS;
        const pastMaxRetention = parsed !== undefined && nowMs >= parsed.endMs + COUNTER_MAX_RETENTION_MS;
        if (pastPublishRetention || pastMaxRetention) {
          if (cRepo.remove(c.id, { expectedRevision: c.revision }).ok) {
            purgedCount += 1;
          }
        }
      }
      return { purgedCount };
    },
  };
}
